/**
 * 把真实模型评测的结果做成一个单文件画廊页：数据、浏览器端代码、QuickJS 的 wasm 全部内嵌，
 * 打开就能在浏览器里现场编译、执行、交互，四种主题切换或并排。
 *
 *   bun packages/genui/eval/gallery.ts --results <评测输出目录> --out <gallery.html>
 *
 * 同时在终端打印每个模型的汇总指标。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { summarize, type ScenarioResult } from "./summarize.ts";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const RESULTS = opt("results");
const OUT = opt("out");
if (RESULTS === undefined || OUT === undefined) throw new Error("usage: gallery.ts --results <dir> --out <file.html>");

const files = readdirSync(RESULTS).filter((f) => /^results-.*\.json$/.test(f)).sort();
const all: ScenarioResult[][] = files.map((f) => JSON.parse(readFileSync(join(RESULTS, f), "utf8")) as ScenarioResult[]);

const summary = all.map((rs) => summarize(rs));
for (const s of summary) {
  console.log(`\n## ${s.model}`);
  for (const l of s.lines) console.log(`- ${l}`);
}

const cases = all.flatMap((rs) =>
  rs
    .filter((r) => r.ok)
    .map((r) => {
      const t0 = r.turns[0]!;
      return {
        id: r.scenario.id,
        model: r.model,
        prompt: r.scenario.prompt,
        ...(r.scenario.probe !== undefined ? { probe: r.scenario.probe } : {}),
        turns: r.turns.map((t, i) => ({ answer: t.answer, at: 1_000 + i })),
        sent: r.interaction?.sent ?? [],
        toolResults: r.toolResults ?? {},
        stats: {
          blocks: t0.blocks.length,
          compiled: t0.blocks.filter((b) => b.compiled).length,
          failed: t0.blocks.filter((b) => b.runtimeFailure !== null).length,
          firstPatchMs: t0.blocks.map((b) => b.firstPatchMs).filter((x): x is number => x !== null).sort((a, b) => a - b)[0] ?? null,
          endMs: t0.endMs,
        },
      };
    }),
);

// 浏览器端打包（另起进程，见 compiler.test.ts 的说明）。
const outdir = mkdtempSync(join(tmpdir(), "genui-gallery-"));
const build = Bun.spawnSync(["bun", "build", join(import.meta.dir, "gallery-app.ts"), "--target", "browser", "--minify", "--outdir", outdir]);
if (build.exitCode !== 0) throw new Error(`bundle failed: ${build.stderr.toString()}`);
const js = readFileSync(join(outdir, "gallery-app.js"), "utf8");
rmSync(outdir, { recursive: true, force: true });

const require = createRequire(join(import.meta.dir, "..", "package.json"));
const qjsDir = dirname(require.resolve("quickjs-emscripten"));
const variantPkg = createRequire(join(qjsDir, "index.js")).resolve("@jitl/quickjs-wasmfile-release-sync");
const wasm = readFileSync(join(dirname(variantPkg), "emscripten-module.wasm")).toString("base64");

const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Echo 生成式 UI · 真实模型效果</title>
<style>
:root { --g-bg: #F4F5F8; --g-ink: #14171C; --g-ink-2: #4A5261; --g-line: #E1E4EA; --g-accent: #2F5BEA; }
* { box-sizing: border-box; }
body { margin: 0; font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; color: var(--g-ink); background: var(--g-bg); }
header { padding: 22px 28px 14px; border-bottom: 1px solid var(--g-line); background: #fff; }
header h1 { margin: 0 0 4px; font-size: 20px; letter-spacing: -0.01em; }
header p { margin: 0; color: var(--g-ink-2); font-size: 13px; max-width: 980px; }
#summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 12px; margin-top: 14px; }
.g-sum { border: 1px solid var(--g-line); border-radius: 10px; padding: 10px 14px; background: #FAFBFC; font-size: 12.5px; }
.g-sum-model { font-weight: 700; margin-bottom: 4px; font-size: 13px; }
.g-sum-line { color: var(--g-ink-2); line-height: 1.6; }
.g-layout { display: grid; grid-template-columns: 230px 1fr; min-height: calc(100vh - 180px); }
#cases { border-right: 1px solid var(--g-line); background: #fff; padding: 10px 8px; overflow-y: auto; max-height: calc(100vh - 60px); position: sticky; top: 0; }
.g-side-group { font-size: 11px; text-transform: uppercase; letter-spacing: .08em; color: var(--g-ink-2); margin: 12px 8px 6px; }
.g-case { display: flex; justify-content: space-between; align-items: center; width: 100%; border: 0; background: none; font: inherit; font-size: 13px; padding: 6px 8px; border-radius: 6px; cursor: pointer; color: var(--g-ink); text-align: left; }
.g-case:hover { background: #F1F3F6; }
.g-case[aria-current="true"] { background: #E9EFFE; color: #2148C7; font-weight: 600; }
.g-dot { width: 7px; height: 7px; border-radius: 50%; background: #C9CFD8; flex: none; }
.g-dot--ok { background: #1A7A48; } .g-dot--bad { background: #BC2C1D; } .g-dot--adv { background: #8A5800; }
main { padding: 18px 26px 40px; min-width: 0; }
.g-toolbar { display: flex; gap: 10px; align-items: center; margin-bottom: 14px; flex-wrap: wrap; }
#modes { display: inline-flex; background: #fff; border: 1px solid var(--g-line); border-radius: 8px; padding: 2px; }
.g-mode { border: 0; background: none; font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; cursor: pointer; color: var(--g-ink-2); }
.g-mode[aria-checked="true"] { background: var(--g-ink); color: #fff; }
.g-stage-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.g-stage-head h2 { margin: 0; font-size: 17px; }
.g-pill { font-size: 11.5px; padding: 2px 8px; border-radius: 99px; background: #E9EFFE; color: #2148C7; }
.g-pill--warn { background: #FBF0D6; color: #8A5800; }
.g-meta { font-size: 12px; color: var(--g-ink-2); }
.g-replay { margin-left: auto; border: 1px solid var(--g-line); background: #fff; font: inherit; font-size: 12.5px; padding: 5px 12px; border-radius: 6px; cursor: pointer; }
.g-single .g-cell { max-width: 760px; }
.g-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.g-cell-label { font-size: 11px; text-transform: uppercase; letter-spacing: .1em; color: var(--g-ink-2); margin: 0 0 6px 2px; }
.g-frame, .g-phone { border-radius: 14px; overflow: hidden; }
.g-cell--panel .g-frame { background: #F3F4F7; border: 1px solid var(--g-line); }
.g-cell--paper .g-frame { background: #EFE8DA; }
.g-cell--midnight .g-frame { background: #0B0E14; }
.g-phone { background: #F2F2F7; max-width: 400px; border: 10px solid #1C1C1E; border-radius: 44px; box-shadow: 0 20px 50px -24px rgba(0,0,0,.45); }
.g-convo { padding: 18px; }
.g-phone .g-convo { padding: 26px 14px 20px; }
.g-user { margin: 0 0 12px auto; max-width: 82%; width: fit-content; background: var(--gx-accent); color: #fff; padding: 9px 13px; border-radius: 16px 16px 4px 16px; font-size: 0.95em; line-height: 1.45; }
.gx--paper .g-user { background: #2B2620; color: #FBF7EF; border-radius: 2px; font-family: system-ui, -apple-system, "PingFang SC", sans-serif; font-size: 13.5px; }
.gx--midnight .g-user { background: #1E2A3B; color: #E7ECF4; border: 1px solid #3A4660; }
.gx--mobile .g-user { background: #007AFF; border-radius: 18px 18px 6px 18px; }
.g-user--ui { margin-top: 12px; }
.g-from { display: block; font-size: 10.5px; opacity: .75; margin-bottom: 2px; letter-spacing: .04em; }
.g-answer { font-size: 1em; }
.g-note { font-size: 12px; color: var(--gx-ink-3); margin: 10px 0 4px; font-style: italic; }
.g-log { margin-top: 16px; background: #fff; border: 1px solid var(--g-line); border-radius: 10px; padding: 8px 12px; font-size: 12.5px; max-width: 980px; }
.g-log-row { display: flex; gap: 10px; padding: 4px 0; border-bottom: 1px dashed var(--g-line); }
.g-log-row:last-child { border-bottom: 0; }
.g-log-kind { font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: #fff; background: #434C5A; border-radius: 4px; padding: 1px 6px; height: fit-content; }
.g-log-row--send .g-log-kind { background: #2F5BEA; } .g-log-row--note .g-log-kind { background: #0B7570; }
body:not([data-ready]) main::before { content: "正在加载 QuickJS…"; color: var(--g-ink-2); }
</style>
</head>
<body>
<header>
  <h1>Echo 生成式 UI · 真实模型效果</h1>
  <p>下面每个回答都是真实模型（DeepSeek 两个模型；Anthropic 的 Claude Sonnet 经本机 claude 命令行调用，要它自己先调 Echo 工具的场景对它跳过）在 Echo 里写出的原文：Markdown 加 <code>\`\`\`ui</code> 界面块。打开这一页时，界面块在你的浏览器里由 QuickJS（wasm）沙箱现场编译、执行，再由网页参考渲染器画出来——滑块能拖、按钮能点，同一棵组件树可以切成四种长相。生成于 ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC。</p>
  <div id="summary"></div>
</header>
<div class="g-layout">
  <nav id="cases" aria-label="场景"></nav>
  <main>
    <div class="g-toolbar"><div id="modes" role="radiogroup" aria-label="主题"></div></div>
    <div id="stage"></div>
  </main>
</div>
<script>window.__GALLERY__ = ${json({ generatedAt: new Date().toISOString(), cases, summary: summary.map((s) => ({ model: s.model, lines: s.lines })) })};
window.__QJS_WASM__ = "${wasm}";</script>
<script type="module">${js.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>
`;
writeFileSync(OUT, html);
writeFileSync(OUT.replace(/\.html$/, "") + "-summary.json", JSON.stringify(summary, null, 2));
console.log(`\ngallery → ${OUT} (${Math.round(html.length / 1024)} KB)`);
