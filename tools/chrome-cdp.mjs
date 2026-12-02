import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const chromeBin = process.env.CHROME_BIN ?? (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  : "google-chrome");

export async function withChrome(run) {
  const profile = await mkdtemp(join(tmpdir(), "model-test-chrome-"));
  const chrome = spawn(chromeBin, [
    "--headless", `--user-data-dir=${profile}`, "--remote-debugging-pipe",
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-component-update", "about:blank",
  ], { stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"] });
  const closed = new Promise((resolve) => chrome.once("close", resolve));
  const input = chrome.stdio[3];
  const output = chrome.stdio[4];
  const pending = new Map();
  let nextId = 0;
  let onEvent;
  let fatal;

  function disconnect(error) {
    fatal ??= error;
    for (const { reject } of pending.values()) reject(fatal);
  }

  chrome.on("error", disconnect);
  input.on("error", disconnect);
  output.on("error", disconnect);
  output.on("end", () => disconnect(new Error("Chrome closed its CDP pipe")));
  output.setEncoding("utf8");
  let buffer = "";
  output.on("data", (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const reply = pending.get(message.id);
      if (reply) {
        if (message.error) reply.reject(new Error(message.error.message));
        else reply.resolve(message.result);
      } else {
        onEvent?.(message);
      }
    }
  });

  async function send(method, params = {}, sessionId) {
    if (fatal) throw fatal;
    const id = ++nextId;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 30_000);
        input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  try {
    return await run({
      async newPage({ width, height }) {
        const { targetId } = await send("Target.createTarget", { url: "about:blank" });
        const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
        const call = (method, params) => send(method, params, sessionId);
        await call("Page.enable");
        await call("Page.setLifecycleEventsEnabled", { enabled: true });
        await call("Emulation.setDeviceMetricsOverride", {
          width, height, deviceScaleFactor: 1, mobile: false,
        });
        return {
          async navigate(url) {
            const loaded = new Set();
            let resolveLoad;
            let loaderId;
            const load = new Promise((resolve) => { resolveLoad = resolve; });
            const timer = new AbortController();
            onEvent = (event) => {
              if (event.sessionId !== sessionId || event.method !== "Page.lifecycleEvent" ||
                  event.params.name !== "load") return;
              loaded.add(event.params.loaderId);
              if (event.params.loaderId === loaderId) resolveLoad();
            };
            try {
              const navigation = await call("Page.navigate", { url });
              if (navigation.errorText) throw new Error(`${url}: ${navigation.errorText}`);
              loaderId = navigation.loaderId;
              if (!loaderId || loaded.has(loaderId)) return;
              await Promise.race([
                load,
                closed.then(() => { throw new Error("Chrome closed during navigation"); }),
                delay(30_000, undefined, { signal: timer.signal }).then(() => {
                  throw new Error(`Timed out loading ${url}`);
                }),
              ]);
            } finally {
              timer.abort();
              onEvent = undefined;
            }
          },
          async screenshot() {
            const { data } = await call("Page.captureScreenshot", { format: "png" });
            return Buffer.from(data, "base64");
          },
        };
      },
    });
  } finally {
    if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill("SIGTERM");
      await Promise.race([closed, delay(3000, undefined, { ref: false })]);
      if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill("SIGKILL");
    }
    await closed;
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
