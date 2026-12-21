import { expect, test } from "bun:test";
import { loadGenuiBrowserAssets } from "../src/assets.ts";

test("browser assets: an ES module exporting preview(), and the QuickJS wasm", () => {
  const a = loadGenuiBrowserAssets();
  expect(a.script).toMatch(/export\s*\{[^}]*\bpreview\b/);
  // 打包产物里没有 Node / Bun 的模块：它要在浏览器里跑
  expect(a.script).not.toMatch(/from\s*["'](node:|bun)/);
  expect([...a.wasm.slice(0, 4)]).toEqual([0x00, 0x61, 0x73, 0x6d]);
  expect(loadGenuiBrowserAssets()).toBe(a);
}, 60_000);
