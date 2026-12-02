// 为每个有 src 的样例生成 1200×800 静态封面（WebP），并补齐 data/previews.js 缺失映射。
// 用法：
//   1. python3 -m http.server 8777 --bind 127.0.0.1   （仓库根目录）
//   2. node tools/make-previews.mjs [--all | --sample ID] （默认只补缺失的）
// 依赖：已安装的 Google Chrome、ImageMagick。
// 封面是原始作品的真实截图；动画类作品截的是加载约 2.5s 后的一帧。
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { withChrome } from "./chrome-cdp.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = "http://127.0.0.1:8777";
const W = 1200;
const H = 800;
const [mode, sampleId, ...extra] = process.argv.slice(2);
if (extra.length || (mode === "--sample" ? !sampleId : sampleId || (mode && mode !== "--all"))) {
  throw new Error("Usage: node tools/make-previews.mjs [--all | --sample ID]");
}

function loadGlobal(file, key) {
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(`${ROOT}/${file}`, "utf8"), ctx, { filename: file });
  return ctx.window[key];
}

const samples = loadGlobal("data/samples.js", "SAMPLES");
const previewsPath = `${ROOT}/data/previews.js`;
const previews = loadGlobal("data/previews.js", "SAMPLE_PREVIEWS");

const targets = samples.filter(({ id, src }) =>
  src && (mode === "--sample" ? id === sampleId : mode === "--all" || !previews[id]));
if (mode === "--sample" && !targets.length) throw new Error(`No sample with a source: ${sampleId}`);
if (!targets.length) {
  console.log("all samples already have previews, nothing to do");
  process.exit(0);
}
const temporary = await mkdtemp(join(tmpdir(), "model-test-previews-"));
try {
  await withChrome(async ({ newPage }) => {
    const page = await newPage({ width: W, height: H });
    const png = join(temporary, "preview.png");
    for (const sample of targets) {
      const file = previews[sample.id] || `assets/previews/${sample.id}.webp`;
      const url = new URL(sample.src, BASE);
      const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
      await page.navigate(url.href);
      await delay(2500);
      await writeFile(png, await page.screenshot());
      execFileSync(process.env.IMAGEMAGICK_BIN || "magick", [
        png, "-colorspace", "sRGB", "-strip", "-quality", "86",
        "-define", "webp:method=6", `${ROOT}/${file}`,
      ]);
      previews[sample.id] = file;
      console.log(`ok ${sample.id} -> ${file}`);
    }
  });
} finally {
  await rm(temporary, { recursive: true, force: true });
}

const entries = Object.entries(previews)
  .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`)
  .join(",\n");
writeFileSync(previewsPath,
  `// 静态封面来自对应原始作品的 1200×800 浏览器截图；不是重新绘制的示意图。\n` +
  `// 没有封面的新样例仍可直接运行。题库、样例与原始作品的数据契约不变。\n` +
  `window.SAMPLE_PREVIEWS = {\n${entries}\n};\n`);
console.log(`previews.js updated (${Object.keys(previews).length} entries)`);
