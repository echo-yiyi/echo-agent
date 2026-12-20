// 出处（设计 §5.2）：每个表达式静态可知的来路。字面量是 literal，数据来源是 source，界面状态与事件参数是 input；
// 运算结果的出处是各操作数出处的并集——按字面实现，下标、三元的条件、filter 的条件、slice 的参数也算操作数，
// 所以 `items[0].x` 与 `cond ? a : b`（cond 是界面状态）会带上 literal / input。

import type { Provenance } from "../declarations.ts";
import type { Expr } from "../ir.ts";

/** 出处用位表示，三位之并即并集。 */
export const SOURCE = 1;
export const INPUT = 2;
export const LITERAL = 4;

export function provenanceNames(mask: number): Provenance[] {
  const out: Provenance[] = [];
  if (mask & SOURCE) out.push("source");
  if (mask & INPUT) out.push("input");
  if (mask & LITERAL) out.push("literal");
  return out;
}

export function provenanceMask(names: readonly Provenance[]): number {
  return names.reduce((m, n) => m | (n === "source" ? SOURCE : n === "input" ? INPUT : LITERAL), 0);
}

/**
 * 表达式的出处。`resolve` 给出外层名字的出处（回调参数、顶层 const、界面状态、数据来源）；
 * 表达式内部的 `.map` / `.filter` 回调参数在这里自己绑定：取接收者数组的出处。
 */
export function provenanceOf(e: Expr, resolve: (name: string) => number): number {
  const of = (x: Expr): number => provenanceOf(x, resolve);
  const all = (xs: readonly Expr[]): number => xs.reduce((m, x) => m | of(x), 0);
  switch (e.k) {
    case "lit":
      return LITERAL;
    case "tpl":
      return all(e.exprs) | (e.quasis.some((q) => q !== "") ? LITERAL : 0);
    case "ref":
      return resolve(e.name);
    case "arr":
      return e.items.length === 0 ? LITERAL : all(e.items);
    case "obj":
      return e.entries.length === 0 ? LITERAL : all(e.entries.map(([, x]) => x));
    case "prop":
      return of(e.obj);
    case "index":
      return of(e.obj) | of(e.index);
    case "unary":
      return of(e.arg);
    case "bin":
    case "logic":
      return of(e.left) | of(e.right);
    case "cond":
      return of(e.test) | of(e.then) | of(e.else);
    case "math":
      return all(e.args);
    case "method":
      return of(e.obj) | all(e.args);
    case "iter": {
      const receiver = of(e.obj);
      const inner = (name: string): number => (e.params.includes(name) ? receiver : resolve(name));
      return receiver | provenanceOf(e.body, inner);
    }
    case "el":
    case "frag":
      // 组件本身是模型写的结构
      return LITERAL;
  }
}
