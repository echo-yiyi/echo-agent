// 编译器与解释器要进浏览器和 React Native（设计 §1、§7）：源码不引用 Node、Bun 或 Echo 的其他包，
// 不用 eval / Function。平台全局由 tsconfig.build.json 的 `types: []` + `lib: ["ES2022"]` 在 build 时守住；
// 这里守 import 与动态执行，两者合起来才算「纯 TS」。

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
}

test("src 只做相对 import，不用 eval / Function", () => {
  const all = files(SRC);
  expect(all.length).toBeGreaterThan(5);
  const offenders: string[] = [];
  for (const f of all) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/g)) {
      if (!m[1]!.startsWith(".")) offenders.push(`${relative(SRC, f)} imports ${m[1]}`);
    }
    if (/\bimport\s*\(/.test(text)) offenders.push(`${relative(SRC, f)} uses dynamic import`);
    if (/\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(/.test(text)) offenders.push(`${relative(SRC, f)} runs code dynamically`);
  }
  expect(offenders).toEqual([]);
});
