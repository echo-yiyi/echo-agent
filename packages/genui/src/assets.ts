/**
 * `@echo-agent/genui/assets`：给提供网页的服务端（例如 observe 面板）用，只在 Node / Bun 里跑。
 * 交出浏览器打包产物（`web/browser.ts` 打成的一个 ES 模块，导出 `preview()`）和 QuickJS 的 wasm，
 * 服务端原样转发给页面即可，不必知道 QuickJS 装在哪里。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface GenuiBrowserAssets {
  /** ES 模块源码，导出 `preview(container, text, options)`，见 `web/browser.ts`。 */
  readonly script: string;
  /** QuickJS 的 wasm（release-sync 变体）。 */
  readonly wasm: Uint8Array<ArrayBuffer>;
}

let cached: GenuiBrowserAssets | null = null;

/**
 * 发布包里打包产物在 `dist/browser/genui-web.js`（构建时产出）；在仓库里直接跑源码时没有这个文件，
 * 就地用 Bun 打一次（只有 Bun 下能这么做）。结果缓存在进程里。
 */
export function loadGenuiBrowserAssets(): GenuiBrowserAssets {
  if (cached !== null) return cached;
  const built = fileURLToPath(new URL("./browser/genui-web.js", import.meta.url));
  let script: string;
  if (existsSync(built)) {
    script = readFileSync(built, "utf8");
  } else {
    const bun = (globalThis as { Bun?: { spawnSync(cmd: string[]): { exitCode: number; stderr: { toString(): string } } } }).Bun;
    if (bun === undefined) throw new Error(`genui browser bundle missing: ${built}`);
    const out = mkdtempSync(join(tmpdir(), "genui-web-"));
    try {
      const entry = fileURLToPath(new URL("./web/browser.ts", import.meta.url));
      const file = join(out, "genui-web.js");
      const r = bun.spawnSync([process.execPath, "build", entry, "--target", "browser", "--format", "esm", "--minify", "--outfile", file]);
      if (r.exitCode !== 0) throw new Error(`genui browser bundle failed: ${r.stderr.toString()}`);
      script = readFileSync(file, "utf8");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }
  const require = createRequire(import.meta.url);
  const qjs = dirname(require.resolve("quickjs-emscripten"));
  const variant = createRequire(join(qjs, "index.js")).resolve("@jitl/quickjs-wasmfile-release-sync");
  const wasm = new Uint8Array(readFileSync(join(dirname(variant), "emscripten-module.wasm")));
  cached = { script, wasm };
  return cached;
}
