// 编译器：受限 JSX → 卡片程序（设计 §2、§4）。
//
// 解析器拒掉子集之外的写法；这里查名字与位置：未声明的名字、动作只在事件处理里调用、
// 函数调用白名单、声明形状、禁用属性名，以及预算（长度、组件数、嵌套深度）。
// 一处问题不中断检查，最多攒 MAX_PROBLEMS 条一起交给模型改。
//
// 给了产品的声明（G2）时，再按组件目录查组件、属性、事件、子节点、出处与产品的 `check`，按来源种类查
// `source()` 的参数，按能力清单查 `invoke`。没给声明时只查语法与名字：组件名首字母大写即可，
// 事件属性按 React 的习惯认（`on` 加大写字母）。

import { validateValue, type CapabilityDeclaration, type CardDeclarations, type ComponentDeclaration, type SourceKindDeclaration } from "../declarations.ts";
import { FORBIDDEN_PROPERTIES, IR_FORMAT, IR_VERSION, type CardProgram, type EffectExpr, type ElementExpr, type Expr, type Handler, type JsonValue, type MathFunction, type SourceDeclaration, type StateDeclaration } from "../ir.ts";
import { LIMITS } from "../limits.ts";
import type * as Ast from "./ast.ts";
import { CompileFailure, positionOf, type Problem, type ProblemCode } from "./errors.ts";
import { parse } from "./parser.ts";
import { INPUT, LITERAL, provenanceMask, provenanceNames, provenanceOf, SOURCE } from "./provenance.ts";

export type CompileResult = { readonly ok: true; readonly program: CardProgram } | { readonly ok: false; readonly problems: readonly Problem[] };

/** 一次最多报这么多条：再多模型也改不过来，先改前面的。 */
export const MAX_PROBLEMS = 10;

const MATH_FUNCTIONS: ReadonlySet<string> = new Set<MathFunction>(["round", "floor", "ceil", "min", "max", "abs"]);
const ACTIONS: ReadonlySet<string> = new Set(["invoke", "reply", "openUrl"]);
/** 卡片源码里的内建名字：不能声明，也不能当回调或事件处理的参数名。 */
const BUILTIN_NAMES: ReadonlySet<string> = new Set(["source", "state", "Math", ...ACTIONS]);
/** 事件属性：React 的写法，`on` 加大写字母。 */
const EVENT_PROP = /^on[A-Z]/;
/** 只把设值函数直接交给事件属性时（onChange={setValue}），事件参数在 IR 里的名字。 */
const SETTER_PARAM = "value";

const PLACEHOLDER: Expr = { k: "lit", v: null };

const ALLOWED_CALLS = "Only Math.round, Math.floor, Math.ceil, Math.min, Math.max, Math.abs and the array methods .map, .filter, .slice and .join can be called.";

/** 顶层名字。`prov` 是它的出处（位表示，见 provenance.ts）。 */
type TopName =
  | { readonly kind: "source" | "binding" | "state"; readonly chain: number; readonly prov: number }
  | { readonly kind: "setter"; readonly state: string };

/** 产品声明按名字建好索引。 */
interface Index {
  readonly declarations: CardDeclarations;
  readonly components: ReadonlyMap<string, ComponentDeclaration>;
  readonly sources: ReadonlyMap<string, SourceKindDeclaration>;
  readonly capabilities: ReadonlyMap<string, CapabilityDeclaration>;
}

function indexOf(d: CardDeclarations): Index {
  return {
    declarations: d,
    components: new Map(d.catalog.components.map((c) => [c.name, c])),
    sources: new Map(d.sources.map((s) => [s.kind, s])),
    capabilities: new Map(d.capabilities.map((c) => [c.name, c])),
  };
}

/** 列名字给模型看：太多时只列前面一些。 */
function listNames(names: Iterable<string>): string {
  const all = [...names];
  if (all.length === 0) return "none";
  return all.length <= 30 ? all.join(", ") : `${all.slice(0, 30).join(", ")} and ${all.length - 30} more`;
}

/** 字面量与由字面量组成的数组、对象：编译期就知道值，能按 schema 查。 */
function staticValue(e: Expr): { readonly value: JsonValue } | undefined {
  switch (e.k) {
    case "lit":
      return { value: e.v };
    case "unary":
      if ((e.op === "-" || e.op === "+") && e.arg.k === "lit" && typeof e.arg.v === "number") return { value: e.op === "-" ? -e.arg.v : e.arg.v };
      return undefined;
    case "arr": {
      const items: JsonValue[] = [];
      for (const x of e.items) {
        const v = staticValue(x);
        if (v === undefined) return undefined;
        items.push(v.value);
      }
      return { value: items };
    }
    case "obj": {
      const out: Record<string, JsonValue> = {};
      for (const [k, x] of e.entries) {
        const v = staticValue(x);
        if (v === undefined) return undefined;
        out[k] = v.value;
      }
      return { value: out };
    }
    default:
      return undefined;
  }
}

/** 子节点里的文字（与组件名区分）。 */
const TEXT = Symbol("text");

const PROVENANCE_WORDS: Readonly<Record<string, string>> = {
  source: "data read from a source",
  input: "UI state the user changes",
  literal: "values written in the card",
};

class Compiler {
  readonly problems: Problem[] = [];
  private readonly seen = new Set<string>();
  private readonly top = new Map<string, TopName>();
  /** 回调与事件处理的参数及其出处，内层在后。 */
  private readonly locals: ReadonlyMap<string, number>[] = [];
  /** 正在编译的那条声明引用到的顶层 const 与界面状态，用来算引用链深度。 */
  private deps = new Set<string>();
  private nodes = 0;
  private readonly sources: Record<string, SourceDeclaration> = {};
  private readonly bindings: Record<string, Expr> = {};
  private readonly index: Index | undefined;

  constructor(
    private readonly src: string,
    declarations?: CardDeclarations,
  ) {
    this.index = declarations === undefined ? undefined : indexOf(declarations);
  }

  report(code: ProblemCode, message: string, at: number): void {
    const key = `${code}\u0000${message}`;
    if (this.seen.has(key) || this.problems.length >= MAX_PROBLEMS) return;
    this.seen.add(key);
    this.problems.push({ code, message, ...positionOf(this.src, at) });
  }

  /* ───────── 名字 ───────── */

  private isLocal(name: string): boolean {
    return this.locals.some((frame) => frame.has(name));
  }

  /** 顶层名字；被回调或事件处理的参数遮住时不算。 */
  private topName(name: string): TopName | undefined {
    return this.isLocal(name) ? undefined : this.top.get(name);
  }

  private isBuiltin(name: string): boolean {
    return BUILTIN_NAMES.has(name) && !this.isLocal(name);
  }

  private declarable(name: string, at: number): boolean {
    if (BUILTIN_NAMES.has(name)) {
      this.report("E_DECLARATION", `\`${name}\` is a built-in name and cannot be declared. Pick another name.`, at);
      return false;
    }
    if (FORBIDDEN_PROPERTIES.has(name)) {
      this.report("E_DECLARATION", `\`${name}\` cannot be used as a name. Pick another name.`, at);
      return false;
    }
    if (this.top.has(name)) {
      this.report("E_DECLARATION", `\`${name}\` is already declared. Each const needs its own name.`, at);
      return false;
    }
    return true;
  }

  private params(params: readonly Ast.Name[], max: number, what: string, at: number): string[] {
    if (params.length > max) this.report("E_CALL_NOT_ALLOWED", `${what} takes at most ${max} parameter${max === 1 ? "" : "s"}.`, at);
    const names: string[] = [];
    for (const p of params) {
      if (BUILTIN_NAMES.has(p.name) || FORBIDDEN_PROPERTIES.has(p.name)) {
        this.report("E_DECLARATION", `\`${p.name}\` cannot be used as a parameter name.`, p.at);
      } else if (names.includes(p.name)) {
        this.report("E_DECLARATION", `The parameter \`${p.name}\` appears twice.`, p.at);
      }
      names.push(p.name);
    }
    return names;
  }

  private withLocals<T>(frame: ReadonlyMap<string, number>, run: () => T): T {
    this.locals.push(frame);
    try {
      return run();
    } finally {
      this.locals.pop();
    }
  }

  /** 名字的出处：先找回调与事件处理的参数，再找顶层。 */
  private readonly resolveProv = (name: string): number => {
    for (let i = this.locals.length - 1; i >= 0; i--) {
      const p = this.locals[i]!.get(name);
      if (p !== undefined) return p;
    }
    const t = this.top.get(name);
    return t !== undefined && t.kind !== "setter" ? t.prov : LITERAL;
  };

  private undeclared(name: string, at: number): void {
    const hint = name === "undefined" ? " Use null for a missing value." : "";
    this.report(
      "E_UNDECLARED",
      `\`${name}\` is not defined.${hint} Declare it with const before using it; cards cannot use JavaScript globals such as window, fetch, Date or JSON.`,
      at,
    );
  }

  private actionOutsideHandler(name: string, at: number): void {
    const setter = this.top.get(name)?.kind === "setter";
    this.report(
      "E_ACTION_OUTSIDE_HANDLER",
      setter
        ? `\`${name}\` is a state setter: call it only inside an event handler, such as onPress={() => ${name}(...)}, or pass it directly as an event prop, such as onChange={${name}}.`
        : `\`${name}(...)\` can only be called inside an event handler, such as onPress={() => ${name}(...)}.`,
      at,
    );
  }

  private isAction(name: string): boolean {
    return this.isBuiltin(name) ? ACTIONS.has(name) : this.topName(name)?.kind === "setter";
  }

  /* ───────── 顶层 ───────── */

  program(ast: Ast.Program): CardProgram {
    const { sources, bindings } = this;
    const state: Record<string, StateDeclaration> = {};
    let root: Expr | undefined;
    const last = ast.body.length - 1;

    ast.body.forEach((stmt, i) => {
      if (stmt.type === "ExportDefault") {
        if (root !== undefined) this.report("E_EXPORT", "Only one export default is allowed.", stmt.at);
        else if (i !== last) this.report("E_EXPORT", "export default must be the last statement of the card.", stmt.at);
        const e = stmt.expression;
        if (e.type !== "JSXElement" && e.type !== "JSXFragment") {
          this.report("E_EXPORT", "export default must be JSX, such as export default (<Card>...</Card>).", e.at);
          root = PLACEHOLDER;
        } else {
          this.deps = new Set();
          root = this.jsx(e, 1);
        }
        return;
      }
      if (stmt.type === "ExpressionStatement") {
        const e = stmt.expression;
        if (e.type === "Call" && e.callee.type === "Identifier" && this.isAction(e.callee.name)) this.actionOutsideHandler(e.callee.name, e.at);
        else this.report("E_UNSUPPORTED_SYNTAX", "Only const declarations and one final export default are allowed at the top level of a card.", stmt.at);
        return;
      }
      this.declaration(stmt, sources, state, bindings);
    });

    if (root === undefined) this.report("E_EXPORT", "The card must end with export default and its JSX, such as export default (<Card>...</Card>).", this.src.length);
    const program: CardProgram = { format: IR_FORMAT, version: IR_VERSION, sources, state, bindings, root: root ?? PLACEHOLDER };
    if (this.index === undefined) return program;
    const { id, version } = this.index.declarations.catalog;
    return { ...program, catalog: { id, version } };
  }

  /** 引用链深度：本条声明 1 层，加上它引用的顶层 const / 界面状态里最深的那条。 */
  private chainDepth(at: number): number {
    let deepest = 0;
    for (const name of this.deps) {
      const t = this.top.get(name);
      if (t && t.kind !== "setter") deepest = Math.max(deepest, t.chain);
    }
    const chain = deepest + 1;
    if (chain > LIMITS.depth) {
      this.report("E_LIMIT_DEPTH", `const declarations refer to each other more than ${LIMITS.depth} levels deep. Compute less in a chain.`, at);
    }
    return chain;
  }

  private declaration(
    stmt: Extract<Ast.Statement, { type: "Const" }>,
    sources: Record<string, SourceDeclaration>,
    state: Record<string, StateDeclaration>,
    bindings: Record<string, Expr>,
  ): void {
    const { target, init } = stmt;
    const callee = init.type === "Call" && init.callee.type === "Identifier" && !init.optional ? init.callee.name : undefined;
    const call = init.type === "Call" ? init : undefined;
    this.deps = new Set();

    if (target.kind === "pair") {
      if (callee !== "state" || call === undefined) {
        this.report("E_DECLARATION", "Array destructuring is only for state(): const [value, setValue] = state(initial).", target.at);
        return;
      }
      if (target.names.length !== 2) {
        this.report("E_DECLARATION", "state() is destructured into exactly two names: const [value, setValue] = state(initial).", target.at);
        return;
      }
      if (call.args.length !== 1) {
        this.report("E_DECLARATION", "state() takes exactly one initial value, such as state(0) or state(\"\").", call.at);
        return;
      }
      const initial = this.expr(call.args[0]!, 1);
      const chain = this.chainDepth(stmt.at);
      const [value, setter] = target.names as [Ast.Name, Ast.Name];
      if (value.name === setter.name) {
        this.report("E_DECLARATION", "The state value and its setter need different names.", setter.at);
        return;
      }
      if (!this.declarable(value.name, value.at) || !this.declarable(setter.name, setter.at)) return;
      this.top.set(value.name, { kind: "state", chain, prov: INPUT });
      this.top.set(setter.name, { kind: "setter", state: value.name });
      state[value.name] = { setter: setter.name, initial };
      return;
    }

    const name = target.name;
    if (callee === "source" && call !== undefined) {
      const declaration = this.source(call);
      if (declaration && this.declarable(name, target.at)) {
        this.top.set(name, { kind: "source", chain: 0, prov: SOURCE });
        sources[name] = declaration;
      }
      return;
    }
    if (callee === "state") {
      this.report("E_DECLARATION", "Destructure state() into a value and its setter: const [value, setValue] = state(initial).", target.at);
      return;
    }
    const value = this.expr(init, 1);
    const chain = this.chainDepth(stmt.at);
    if (this.declarable(name, target.at)) {
      this.top.set(name, { kind: "binding", chain, prov: provenanceOf(value, this.resolveProv) });
      bindings[name] = value;
    }
  }

  private source(call: Extract<Ast.Expression, { type: "Call" }>): SourceDeclaration | undefined {
    const usage = 'Declare data as const name = source("kind", { ...params }).';
    if (call.args.length !== 2) {
      this.report("E_SOURCE", `source() takes exactly two arguments: the source kind and an object of parameters. ${usage}`, call.at);
      return undefined;
    }
    const [kindArg, paramsArg] = call.args as [Ast.Expression, Ast.Expression];
    const kind = kindArg.type === "Literal" ? kindArg.value : kindArg.type === "Template" && kindArg.expressions.length === 0 ? kindArg.quasis[0] : undefined;
    if (typeof kind !== "string" || kind === "") {
      this.report("E_SOURCE", `The first argument of source() must be the source kind as a string literal. ${usage}`, kindArg.at);
      return undefined;
    }
    if (paramsArg.type !== "Object") {
      this.report("E_SOURCE", `The second argument of source() must be an object literal of parameters. ${usage}`, paramsArg.at);
      return undefined;
    }
    const params = this.json(paramsArg);
    if (params === undefined) return undefined;
    if (this.index !== undefined) {
      const declared = this.index.sources.get(kind);
      if (declared === undefined) {
        this.report("E_SOURCE", `Unknown source kind "${kind}". Declared kinds: ${listNames(this.index.sources.keys())}.`, kindArg.at);
        return undefined;
      }
      const problems = validateValue(params, declared.params, "");
      for (const p of problems) this.report("E_SOURCE", `source("${kind}") parameters: ${p}`, paramsArg.at);
      if (problems.length > 0) return undefined;
    }
    return { kind, params };
  }

  /** `source()` 的参数只能是字面量：字符串、数字、布尔、null，以及由它们组成的数组和对象。 */
  private json(e: Ast.Expression): JsonValue | undefined {
    switch (e.type) {
      case "Literal":
        return e.value;
      case "Template":
        if (e.expressions.length === 0) return e.quasis[0]!;
        break;
      case "Unary":
        if ((e.operator === "-" || e.operator === "+") && e.argument.type === "Literal" && typeof e.argument.value === "number") {
          return e.operator === "-" ? -e.argument.value : e.argument.value;
        }
        break;
      case "Array": {
        const items: JsonValue[] = [];
        for (const item of e.elements) {
          const v = this.json(item);
          if (v === undefined) return undefined;
          items.push(v);
        }
        return items;
      }
      case "Object": {
        const out: Record<string, JsonValue> = {};
        for (const p of e.properties) {
          if (FORBIDDEN_PROPERTIES.has(p.key)) {
            this.report("E_FORBIDDEN_PROPERTY", `"${p.key}" cannot be used as a key.`, p.at);
            return undefined;
          }
          const v = this.json(p.value);
          if (v === undefined) return undefined;
          out[p.key] = v;
        }
        return out;
      }
      default:
        break;
    }
    this.report(
      "E_SOURCE",
      "source() parameters must be literal values: strings, numbers, booleans, null, and arrays or objects of them. They cannot use names or expressions.",
      e.at,
    );
    return undefined;
  }

  /* ───────── 表达式 ───────── */

  private tooDeep(at: number): Expr {
    this.report("E_LIMIT_DEPTH", `The card nests more than ${LIMITS.depth} levels deep. Move parts into separate const declarations or simplify the layout.`, at);
    return PLACEHOLDER;
  }

  expr(e: Ast.Expression, depth: number): Expr {
    if (depth > LIMITS.depth) return this.tooDeep(e.at);
    const d = depth + 1;
    switch (e.type) {
      case "Literal":
        return { k: "lit", v: e.value };
      case "Template":
        if (e.expressions.length === 0) return { k: "lit", v: e.quasis[0]! };
        return { k: "tpl", quasis: e.quasis, exprs: e.expressions.map((x) => this.expr(x, d)) };
      case "Identifier":
        return this.identifier(e.name, e.at);
      case "Array":
        return { k: "arr", items: e.elements.map((x) => this.expr(x, d)) };
      case "Object":
        return {
          k: "obj",
          entries: e.properties.map((p) => {
            if (FORBIDDEN_PROPERTIES.has(p.key)) this.report("E_FORBIDDEN_PROPERTY", `"${p.key}" cannot be used as a key.`, p.at);
            return [p.key, this.expr(p.value, d)] as const;
          }),
        };
      case "Member":
        if (FORBIDDEN_PROPERTIES.has(e.property)) {
          this.report("E_FORBIDDEN_PROPERTY", `Reading "${e.property}" is not allowed.`, e.propertyAt);
          return PLACEHOLDER;
        }
        if (e.object.type === "Identifier" && e.object.name === "Math" && this.isBuiltin("Math")) {
          this.report("E_CALL_NOT_ALLOWED", `Math.${e.property} is not available. ${ALLOWED_CALLS}`, e.at);
          return PLACEHOLDER;
        }
        return { k: "prop", obj: this.expr(e.object, d), name: e.property, opt: e.optional };
      case "Index":
        if (e.index.type === "Literal" && typeof e.index.value === "string" && FORBIDDEN_PROPERTIES.has(e.index.value)) {
          this.report("E_FORBIDDEN_PROPERTY", `Reading "${e.index.value}" is not allowed.`, e.index.at);
          return PLACEHOLDER;
        }
        return { k: "index", obj: this.expr(e.object, d), index: this.expr(e.index, d), opt: e.optional };
      case "Call":
        return this.call(e, depth);
      case "Unary":
        return { k: "unary", op: e.operator, arg: this.expr(e.argument, d) };
      case "Binary":
        return { k: "bin", op: e.operator, left: this.expr(e.left, d), right: this.expr(e.right, d) };
      case "Logical":
        return { k: "logic", op: e.operator, left: this.expr(e.left, d), right: this.expr(e.right, d) };
      case "Conditional":
        return { k: "cond", test: this.expr(e.test, d), then: this.expr(e.consequent, d), else: this.expr(e.alternate, d) };
      case "Arrow":
        this.report("E_FUNCTION_PLACEMENT", "Arrow functions are only allowed as event handlers, such as onPress={() => ...}, and as .map or .filter callbacks.", e.at);
        return PLACEHOLDER;
      case "JSXElement":
      case "JSXFragment":
        return this.jsx(e, depth);
    }
  }

  private identifier(name: string, at: number): Expr {
    if (this.isLocal(name)) return { k: "ref", name };
    const t = this.top.get(name);
    if (t !== undefined) {
      if (t.kind === "setter") {
        this.actionOutsideHandler(name, at);
        return PLACEHOLDER;
      }
      if (t.kind !== "source") this.deps.add(name);
      return { k: "ref", name };
    }
    if (ACTIONS.has(name)) this.actionOutsideHandler(name, at);
    else if (name === "source" || name === "state") this.report("E_DECLARATION", `${name}() can only be the whole value of a top-level const.`, at);
    else if (name === "Math") this.report("E_CALL_NOT_ALLOWED", `Math can only be used as a call, such as Math.round(x). ${ALLOWED_CALLS}`, at);
    else this.undeclared(name, at);
    return PLACEHOLDER;
  }

  private call(e: Extract<Ast.Expression, { type: "Call" }>, depth: number): Expr {
    const d = depth + 1;
    if (e.optional) {
      this.report("E_UNSUPPORTED_SYNTAX", "Optional calls such as f?.() are not supported.", e.at);
      return PLACEHOLDER;
    }
    const callee = e.callee;
    if (callee.type === "Identifier") {
      const name = callee.name;
      if (this.isAction(name)) this.actionOutsideHandler(name, e.at);
      else if (this.isBuiltin(name) && (name === "source" || name === "state")) {
        this.report("E_DECLARATION", `${name}() can only be the whole value of a top-level const, such as const data = ${name === "source" ? 'source("kind", { ... })' : "..."}.`, e.at);
      } else if (this.isLocal(name) || this.top.has(name)) this.report("E_CALL_NOT_ALLOWED", `\`${name}\` is not a function. ${ALLOWED_CALLS}`, e.at);
      else if (name === "Math") this.report("E_CALL_NOT_ALLOWED", `Math is not a function. ${ALLOWED_CALLS}`, e.at);
      else this.undeclared(name, callee.at);
      return PLACEHOLDER;
    }
    if (callee.type !== "Member") {
      this.report("E_CALL_NOT_ALLOWED", `This call is not allowed. ${ALLOWED_CALLS}`, e.at);
      return PLACEHOLDER;
    }
    const method = callee.property;
    if (callee.object.type === "Identifier" && callee.object.name === "Math" && this.isBuiltin("Math")) {
      if (!MATH_FUNCTIONS.has(method) || callee.optional) {
        this.report("E_CALL_NOT_ALLOWED", `Math.${method} is not available. ${ALLOWED_CALLS}`, e.at);
        return PLACEHOLDER;
      }
      const variadic = method === "min" || method === "max";
      if (variadic ? e.args.length === 0 : e.args.length !== 1) {
        this.report("E_CALL_NOT_ALLOWED", variadic ? `Math.${method} needs at least one number.` : `Math.${method} takes exactly one number.`, e.at);
        return PLACEHOLDER;
      }
      return { k: "math", fn: method as MathFunction, args: e.args.map((a) => this.expr(a, d)) };
    }
    if (method === "map" || method === "filter") {
      const fn = e.args[0];
      if (e.args.length !== 1 || fn === undefined || fn.type !== "Arrow" || fn.body.type === "Block") {
        this.report("E_CALL_NOT_ALLOWED", `.${method}() takes one single-expression arrow function, such as items.${method}(item => ${method === "map" ? "item.name" : "item.done"}).`, e.at);
        return PLACEHOLDER;
      }
      const params = this.params(fn.params, 2, `The .${method} callback`, fn.at);
      const obj = this.expr(callee.object, d);
      // 回调参数（元素与下标）的出处取数组的出处
      const receiver = provenanceOf(obj, this.resolveProv);
      const body = this.withLocals(new Map(params.map((p) => [p, receiver])), () => this.expr(fn.body as Ast.Expression, d + 1));
      return { k: "iter", name: method, obj, params, body, opt: callee.optional };
    }
    if (method === "slice" || method === "join") {
      const max = method === "slice" ? 2 : 1;
      if (e.args.length > max) {
        this.report("E_CALL_NOT_ALLOWED", `.${method}() takes at most ${max} argument${max === 1 ? "" : "s"}.`, e.at);
        return PLACEHOLDER;
      }
      return { k: "method", name: method, obj: this.expr(callee.object, d), args: e.args.map((a) => this.expr(a, d)), opt: callee.optional };
    }
    this.report("E_CALL_NOT_ALLOWED", `.${method}() is not available. ${ALLOWED_CALLS}`, e.at);
    return PLACEHOLDER;
  }

  /* ───────── JSX ───────── */

  private jsx(e: Ast.JSXElement | Ast.JSXFragment, depth: number): Expr {
    if (depth > LIMITS.depth) return this.tooDeep(e.at);
    if (++this.nodes === LIMITS.nodes + 1) {
      this.report("E_LIMIT_NODES", `The card has more than ${LIMITS.nodes} components. Show less, or render repeated rows with .map.`, e.at);
    }
    const d = depth + 1;
    const children = e.children.map((c): Expr => {
      switch (c.type) {
        case "JSXText":
          return { k: "lit", v: c.value };
        case "JSXExpression":
          return this.expr(c.expression, d);
        default:
          return this.jsx(c, d);
      }
    });
    if (e.type === "JSXFragment") return { k: "frag", children };

    const component = this.index?.components.get(e.name);
    if (this.index !== undefined && component === undefined) {
      this.report("E_COMPONENT", `<${e.name}> is not an available component. Available components: ${listNames(this.index.components.keys())}.`, e.at);
    }
    const props: Record<string, Expr | Handler> = {};
    for (const a of e.attributes) {
      if (FORBIDDEN_PROPERTIES.has(a.name)) {
        this.report("E_JSX", `"${a.name}" cannot be used as an attribute name.`, a.at);
        continue;
      }
      const isEvent = component !== undefined ? Object.prototype.hasOwnProperty.call(component.events ?? {}, a.name) : EVENT_PROP.test(a.name);
      if (isEvent) props[a.name] = this.handler(a, d);
      else if (a.value.type === "Arrow") {
        this.report("E_FUNCTION_PLACEMENT", `Arrow functions are only allowed in event props such as onPress; "${a.name}" is not an event${component === undefined ? "" : ` of <${e.name}>`}.`, a.value.at);
      } else {
        const value = this.expr(a.value, d);
        props[a.name] = value;
        if (component !== undefined) this.prop(component, a.name, value, a.at);
      }
    }
    const element: ElementExpr = { k: "el", name: e.name, props, children };
    if (component !== undefined) this.component(component, element, e.at);
    return element;
  }

  /** 属性对不对得上组件的声明：在不在、字面量的类型、出处。 */
  private prop(component: ComponentDeclaration, name: string, value: Expr, at: number): void {
    const declared = component.props?.[name];
    if (declared === undefined || !Object.prototype.hasOwnProperty.call(component.props, name)) {
      const props = Object.keys(component.props ?? {});
      const events = Object.keys(component.events ?? {});
      this.report(
        "E_PROP",
        `<${component.name}> has no prop "${name}". Props: ${listNames(props)}${events.length > 0 ? `; events: ${listNames(events)}` : ""}.`,
        at,
      );
      return;
    }
    const fixed = declared.schema === undefined ? undefined : staticValue(value);
    if (fixed !== undefined) {
      for (const p of validateValue(fixed.value, declared.schema!, name)) this.report("E_PROP", `<${component.name}>: ${p}`, at);
    }
    if (declared.accepts === undefined) return;
    const extra = provenanceOf(value, this.resolveProv) & ~provenanceMask(declared.accepts);
    if (extra !== 0) {
      const accepted = declared.accepts.map((x) => PROVENANCE_WORDS[x]).join(" or ");
      const got = provenanceNames(extra).map((x) => PROVENANCE_WORDS[x]).join(" and ");
      this.report(
        "E_PROVENANCE",
        `<${component.name} ${name}> only accepts ${accepted || "nothing"}, but this value also uses ${got}.${declared.accepts.includes("source") ? " Read the value from a source declared with source(...) instead of writing it yourself." : ""}`,
        at,
      );
    }
  }

  /** 必填属性、子节点、产品的 `check`。 */
  private component(component: ComponentDeclaration, element: ElementExpr, at: number): void {
    for (const [name, p] of Object.entries(component.props ?? {})) {
      if (p.required === true && !Object.prototype.hasOwnProperty.call(element.props, name)) {
        this.report("E_PROP", `<${component.name}> needs the prop "${name}".`, at);
      }
    }
    const rule = component.children;
    if (rule !== "any") {
      for (const child of this.childShapes(element.children)) {
        if (rule === "none") {
          this.report("E_COMPONENT", `<${component.name}> takes no children.`, at);
          break;
        }
        if (child === TEXT) this.report("E_COMPONENT", `<${component.name}> cannot contain text; its children can only be ${listNames(rule)}.`, at);
        else if (!rule.includes(child)) this.report("E_COMPONENT", `<${component.name}> cannot contain <${child}>; its children can only be ${listNames(rule)}.`, at);
      }
    }
    if (component.check !== undefined) {
      for (const message of component.check(element, { sources: this.sources, bindings: this.bindings })) this.report("E_CHECK", message, at);
    }
  }

  /**
   * 子节点里编译期看得出的组件名与文字：直接写的标签与文字，以及 map 回调、条件两支、`&&` / `||` / `??` 能显示的一边、
   * 片段与引用的 const 里的。看不出的（比如引用一个算出来的值）留给渲染端查（G3）。
   */
  private childShapes(children: readonly Expr[], seen: ReadonlySet<string> = new Set()): (string | typeof TEXT)[] {
    const out: (string | typeof TEXT)[] = [];
    const visit = (e: Expr, seen: ReadonlySet<string>): void => {
      switch (e.k) {
        case "el":
          out.push(e.name);
          return;
        case "frag":
          for (const c of e.children) visit(c, seen);
          return;
        case "lit":
          // 纯空白不算文字：标签之间的空格不该让「只收某些组件」的容器报错
          if ((typeof e.v === "string" && e.v.trim() !== "") || typeof e.v === "number") out.push(TEXT);
          return;
        case "tpl":
          out.push(TEXT);
          return;
        case "iter":
          if (e.name === "map") visit(e.body, seen);
          return;
        case "cond":
          visit(e.then, seen);
          visit(e.else, seen);
          return;
        case "logic":
          // `a && <X />` 的左边是条件；`||` 与 `??` 的左边也可能显示
          if (e.op !== "&&") visit(e.left, seen);
          visit(e.right, seen);
          return;
        case "ref": {
          const bound = this.isLocal(e.name) || seen.has(e.name) ? undefined : this.bindings[e.name];
          if (bound !== undefined) visit(bound, new Set([...seen, e.name]));
          return;
        }
        default:
          return;
      }
    };
    for (const c of children) visit(c, seen);
    return out;
  }

  private handler(a: Ast.JSXAttribute, depth: number): Handler {
    const v = a.value;
    const empty: Handler = { k: "handler", params: [], effects: [] };
    if (v.type === "Identifier") {
      const t = this.topName(v.name);
      if (t?.kind === "setter") {
        return { k: "handler", params: [SETTER_PARAM], effects: [{ do: "set", state: t.state, value: { k: "ref", name: SETTER_PARAM } }] };
      }
    }
    if (v.type !== "Arrow") {
      this.report(
        "E_HANDLER",
        `"${a.name}" is an event: give it an arrow function, such as ${a.name}={() => invoke("capability", { ... })}, or a state setter, such as ${a.name}={setValue}.`,
        v.at,
      );
      return empty;
    }
    if (depth > LIMITS.depth) {
      this.tooDeep(v.at);
      return empty;
    }
    const params = this.params(v.params, Number.POSITIVE_INFINITY, "An event handler", v.at);
    const statements = v.body.type === "Block" ? v.body.body : [v.body];
    const effects = this.withLocals(new Map(params.map((p) => [p, INPUT])), () =>
      statements.map((s) => this.effect(s, depth + 1)).filter((x): x is EffectExpr => x !== undefined),
    );
    return { k: "handler", params, effects };
  }

  private effect(e: Ast.Expression, depth: number): EffectExpr | undefined {
    const usage = 'Each statement in an event handler must be one action call: a state setter such as setCount(count + 1), invoke("capability", { ... }), reply("text") or openUrl("https://...").';
    if (depth > LIMITS.depth) {
      this.tooDeep(e.at);
      return undefined;
    }
    if (e.type !== "Call" || e.optional || e.callee.type !== "Identifier" || !this.isAction(e.callee.name)) {
      this.report("E_HANDLER", usage, e.at);
      return undefined;
    }
    const name = e.callee.name;
    const d = depth + 1;
    const t = this.topName(name);
    if (t?.kind === "setter") {
      if (e.args.length !== 1) {
        this.report("E_HANDLER", `\`${name}\` takes exactly one value, such as ${name}(newValue).`, e.at);
        return undefined;
      }
      return { do: "set", state: t.state, value: this.expr(e.args[0]!, d) };
    }
    if (name === "invoke") {
      const [cap, input] = e.args;
      const capability = cap?.type === "Literal" ? cap.value : cap?.type === "Template" && cap.expressions.length === 0 ? cap.quasis[0] : undefined;
      if (e.args.length !== 2 || typeof capability !== "string" || capability === "") {
        this.report("E_HANDLER", 'invoke takes the capability name as a string literal and its input, such as invoke("record.open", { id: item.id }).', e.at);
        return undefined;
      }
      if (this.index !== undefined && !this.index.capabilities.has(capability)) {
        this.report("E_CAPABILITY", `Unknown capability "${capability}". Declared capabilities: ${listNames(this.index.capabilities.keys())}.`, cap!.at);
      }
      return { do: "invoke", capability, input: this.expr(input!, d) };
    }
    if (e.args.length !== 1) {
      this.report("E_HANDLER", name === "reply" ? 'reply takes exactly one text, such as reply("Show me last week").' : 'openUrl takes exactly one address, such as openUrl("https://example.com").', e.at);
      return undefined;
    }
    const arg = this.expr(e.args[0]!, d);
    return name === "reply" ? { do: "reply", text: arg } : { do: "openUrl", url: arg };
  }
}

/**
 * 编译卡片源码。成功给出卡片程序；失败给出问题列表（英文、带行列，直接交给模型改）。
 * 不执行源码里的任何部分。
 */
/**
 * 把卡片源码编译成卡片程序。给了 `declarations`（产品的组件目录、来源种类、能力）时按它们检查，
 * 并把目录的 id 与版本写进程序；不给时只查语法与名字。
 * 产品 `check` 抛出的异常原样抛出：那是产品的错，不是模型的。
 */
export function compile(source: string, declarations?: CardDeclarations): CompileResult {
  if (source.length > LIMITS.sourceLength) {
    return {
      ok: false,
      problems: [
        {
          code: "E_LIMIT_LENGTH",
          message: `The card source is ${source.length} characters; the limit is ${LIMITS.sourceLength}. Make the card simpler.`,
          line: 1,
          column: 1,
        },
      ],
    };
  }
  let ast: Ast.Program;
  try {
    ast = parse(source);
  } catch (error) {
    if (!(error instanceof CompileFailure)) throw error;
    return { ok: false, problems: [{ code: error.code, message: error.message, ...positionOf(source, error.offset) }] };
  }
  const compiler = new Compiler(source, declarations);
  const program = compiler.program(ast);
  return compiler.problems.length > 0 ? { ok: false, problems: compiler.problems } : { ok: true, program };
}
