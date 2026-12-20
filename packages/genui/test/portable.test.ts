// 编译器与解释器要进浏览器和 React Native（设计 §1、§7、§11）：从 `/compiler`、`/runtime` 两个入口沿 import
// 走到的源码只做相对 import——不引用 Node、Bun 或 Echo 的其他包（包括 core）。根入口的模型工具依赖 core，
// 不在此列。整个 src 都不用 eval / Function。平台全局由 tsconfig.build.json 的 `types: []` + `lib: ["ES2022"]`
// 在 build 时守住；这里守 import 与动态执行，两者合起来才算「纯 TS」。

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const SRC = join(import.meta.dir, "..", "src");
const PORTABLE_ENTRIES = [join(SRC, "compiler", "index.ts"), join(SRC, "runtime", "index.ts")];
const IMPORT = /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/g;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".ts") ? [join(dir, d.name)] : []));
}

test("编译器与运行时入口走到的源码只做相对 import", () => {
  const seen = new Set<string>();
  const offenders: string[] = [];
  const queue = [...PORTABLE_ENTRIES];
  while (queue.length > 0) {
    const f = queue.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(IMPORT)) {
      if (m[1]!.startsWith(".")) queue.push(resolve(dirname(f), m[1]!));
      else offenders.push(`${relative(SRC, f)} imports ${m[1]}`);
    }
    if (/\bimport\s*\(/.test(text)) offenders.push(`${relative(SRC, f)} uses dynamic import`);
  }
  // 入口真的走到了声明、IR 与预算，不是只扫了两个 index
  expect([...seen].map((f) => relative(SRC, f))).toEqual(expect.arrayContaining(["declarations.ts", "ir.ts", "limits.ts", "compiler/compile.ts", "runtime/interpreter.ts"]));
  expect(offenders).toEqual([]);
});

test("src 不用 eval / Function", () => {
  const all = files(SRC);
  expect(all.length).toBeGreaterThan(5);
  const offenders = all.filter((f) => /\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(/.test(readFileSync(f, "utf8"))).map((f) => relative(SRC, f));
  expect(offenders).toEqual([]);
});
