// 表达式解释器（设计 §7「求值」）：按卡片程序求出节点树，或求出一次事件处理产生的动作。
//
// 只解释 IR 里白名单的运算，不碰 eval、Function 或任何全局对象；同样的程序与输入总是得到
// 同样的结果。类型规则比 JS 严：算术只收数字，`+` 只在有一边是字符串时拼接，
// 比较两边须同为数字或同为字符串，读 null 的属性要写 `?.`——模型写错时报出来，
// 不悄悄算出 "NaN" 或 "[object Object]" 显示给用户。
//
// 这里只求值，不应用动作、不读来源、不做重算：那些在运行时核心（card-runtime.ts）。

import { FORBIDDEN_PROPERTIES, type CardProgram, type EffectExpr, type Expr, type Handler } from "../ir.ts";
import { LIMITS } from "../limits.ts";

/** 求值报错码。 */
export const EVAL_ERROR_CODES = [
  /** 超出单次求值步数（`LIMITS.steps`）。 */
  "E_LIMIT_STEPS",
  /** 运算对象的类型不对：如数字加布尔、对非数组调用 .map、把对象当文字显示。 */
  "E_TYPE",
  /** 不带 `?.` 读 null 或 undefined 的属性。 */
  "E_NULL_ACCESS",
  /** 读写 `__proto__`、`constructor`、`prototype`。 */
  "E_FORBIDDEN_PROPERTY",
  /** 引用了输入里没有的数据来源。 */
  "E_SOURCE_UNAVAILABLE",
  /** 卡片程序本身不成形：未知的表达式种类、未声明的名字、循环引用。编译器的产物不会这样。 */
  "E_INVALID_PROGRAM",
] as const;

export type EvalErrorCode = (typeof EVAL_ERROR_CODES)[number];

export interface EvalError {
  readonly code: EvalErrorCode;
  readonly message: string;
}

export type Evaluation<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: EvalError };

/** 求值得到的组件节点。用类而不是普通对象：来源数据（JSON）造不出它，数据里的对象就不会被当成界面。 */
export class CardElement {
  constructor(
    readonly name: string,
    readonly props: { readonly [prop: string]: unknown },
    readonly children: readonly CardNode[],
  ) {
    Object.freeze(this);
  }
}

/** 节点树里的一项：组件，或一段文字。 */
export type CardNode = CardElement | string;

/** 事件属性求值后的样子：事件处理本身，加上它所在回调的参数（如 `.map` 里的 item）。交给 `resolveHandler()`。 */
export class BoundHandler {
  constructor(
    readonly handler: Handler,
    readonly locals: ReadonlyMap<string, unknown>,
  ) {
    Object.freeze(this);
  }
}

/** 一次事件处理产生的动作，参数都已求值。应用它们是运行时核心的事。 */
export type Effect =
  | { readonly do: "set"; readonly state: string; readonly value: unknown }
  | { readonly do: "invoke"; readonly capability: string; readonly input: unknown }
  | { readonly do: "reply"; readonly text: string }
  | { readonly do: "openUrl"; readonly url: string };

export interface CardInput {
  /** 数据来源的读取结果，按名字。缺了的来源只在被引用时报 `E_SOURCE_UNAVAILABLE`。 */
  readonly sources: { readonly [name: string]: unknown };
  /** 界面状态的当前值，按名字；缺的用初值。 */
  readonly state?: { readonly [name: string]: unknown };
  /**
   * 给了它，引用了缺失来源的组件换成这段文字，其余照常（设计 §5.1「只影响引用它的节点」）；
   * 不给，缺失来源让整次求值报 `E_SOURCE_UNAVAILABLE`。
   */
  readonly placeholder?: string;
}

/** 每产生这么多个字符的字符串算一步：不然几十次自我拼接就能造出上 GB 的字符串，而步数没涨几步。 */
const CHARS_PER_STEP = 100;

const hasOwn = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

class Halt {
  constructor(readonly error: EvalError) {}
}

function halt(code: EvalErrorCode, message: string): never {
  throw new Halt({ code, message });
}

/** `?.` 短路的标记：沿着一条成员访问链往外传，到链的最外层变成 undefined。 */
const SHORT: unique symbol = Symbol("short-circuit");

type Locals = ReadonlyMap<string, unknown>;
const NO_LOCALS: Locals = new Map();

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  if (v instanceof CardElement) return "a component";
  if (v instanceof BoundHandler) return "an event handler";
  return typeof v === "object" ? "an object" : typeof v === "string" ? "a string" : `${typeof v} ${String(v)}`;
}

function isChainLink(e: Expr): e is Extract<Expr, { k: "prop" | "index" | "method" | "iter" }> {
  return e.k === "prop" || e.k === "index" || e.k === "method" || e.k === "iter";
}

class Evaluator {
  private steps = 0;
  /** 顶层 const 与界面状态初值的求值结果：每次求值内只算一次。 */
  private readonly memo = new Map<string, { readonly value: unknown } | { readonly error: EvalError } | "pending">();

  constructor(
    private readonly program: CardProgram,
    private readonly input: CardInput,
  ) {}

  tick(n = 1): void {
    this.steps += n;
    if (this.steps > LIMITS.steps) halt("E_LIMIT_STEPS", `The card needs more than ${LIMITS.steps} evaluation steps. Show fewer items or compute less.`);
  }

  private text(s: string): string {
    this.tick(Math.floor(s.length / CHARS_PER_STEP));
    return s;
  }

  /* ───────── 名字 ───────── */

  private memoized(key: string, run: () => unknown): unknown {
    const hit = this.memo.get(key);
    if (hit === "pending") halt("E_INVALID_PROGRAM", `"${key}" refers to itself.`);
    if (hit !== undefined) {
      if ("error" in hit) throw new Halt(hit.error);
      return hit.value;
    }
    this.memo.set(key, "pending");
    try {
      const value = run();
      this.memo.set(key, { value });
      return value;
    } catch (e) {
      if (e instanceof Halt) this.memo.set(key, { error: e.error });
      else this.memo.delete(key);
      throw e;
    }
  }

  stateValue(name: string): unknown {
    const current = this.input.state;
    if (current !== undefined && hasOwn(current, name)) return checkValue(current[name]);
    const declaration = this.program.state[name]!;
    return this.memoized(`state:${name}`, () => this.value(declaration.initial, NO_LOCALS));
  }

  private ref(name: string, locals: Locals): unknown {
    if (locals.has(name)) return locals.get(name);
    const p = this.program;
    if (hasOwn(p.state, name)) return this.stateValue(name);
    if (hasOwn(p.sources, name)) {
      if (!hasOwn(this.input.sources, name)) halt("E_SOURCE_UNAVAILABLE", `The data source "${name}" is not available.`);
      return checkValue(this.input.sources[name]);
    }
    if (hasOwn(p.bindings, name)) {
      const e = p.bindings[name]!;
      return this.memoized(`const:${name}`, () => this.value(e, NO_LOCALS));
    }
    return halt("E_INVALID_PROGRAM", `"${name}" is not declared.`);
  }

  /* ───────── 表达式 ───────── */

  value(e: Expr, locals: Locals): unknown {
    if (isChainLink(e)) {
      const v = this.link(e, locals);
      return v === SHORT ? undefined : v;
    }
    this.tick();
    switch (e.k) {
      case "lit":
        return e.v;
      case "tpl": {
        let out = e.quasis[0] ?? "";
        e.exprs.forEach((x, i) => {
          out += toText(this.value(x, locals)) + (e.quasis[i + 1] ?? "");
        });
        return this.text(out);
      }
      case "ref":
        return this.ref(e.name, locals);
      case "arr":
        return e.items.map((x) => this.value(x, locals));
      case "obj": {
        const out: Record<string, unknown> = {};
        for (const [key, x] of e.entries) {
          if (FORBIDDEN_PROPERTIES.has(key)) halt("E_FORBIDDEN_PROPERTY", `"${key}" cannot be used as a key.`);
          out[key] = this.value(x, locals);
        }
        return out;
      }
      case "unary": {
        const v = this.value(e.arg, locals);
        if (e.op === "!") return !v;
        if (typeof v !== "number") halt("E_TYPE", `Unary ${e.op} needs a number but got ${describe(v)}.`);
        return e.op === "-" ? -v : v;
      }
      case "bin":
        return this.binary(e.op, this.value(e.left, locals), this.value(e.right, locals));
      case "logic": {
        const left = this.value(e.left, locals);
        if (e.op === "&&") return left ? this.value(e.right, locals) : left;
        if (e.op === "||") return left ? left : this.value(e.right, locals);
        return left === null || left === undefined ? this.value(e.right, locals) : left;
      }
      case "cond":
        return this.value(e.test, locals) ? this.value(e.then, locals) : this.value(e.else, locals);
      case "math": {
        const args = e.args.map((x) => {
          const v = this.value(x, locals);
          if (typeof v !== "number") halt("E_TYPE", `Math.${e.fn} needs numbers but got ${describe(v)}.`);
          return v;
        });
        switch (e.fn) {
          case "round":
            return Math.round(args[0]!);
          case "floor":
            return Math.floor(args[0]!);
          case "ceil":
            return Math.ceil(args[0]!);
          case "abs":
            return Math.abs(args[0]!);
          case "min":
            return Math.min(...args);
          case "max":
            return Math.max(...args);
          default:
            return halt("E_INVALID_PROGRAM", `Unknown Math function "${String(e.fn)}".`);
        }
      }
      case "el": {
        const placeholder = this.input.placeholder;
        if (placeholder === undefined) return this.element(e, locals);
        try {
          return this.element(e, locals);
        } catch (x) {
          if (x instanceof Halt && x.error.code === "E_SOURCE_UNAVAILABLE") return placeholder;
          throw x;
        }
      }
      case "frag":
        return this.children(e.children, locals);
      default:
        return halt("E_INVALID_PROGRAM", `Unknown expression kind "${String((e as { k: unknown }).k)}".`);
    }
  }

  private element(e: Extract<Expr, { k: "el" }>, locals: Locals): CardElement {
    const props: Record<string, unknown> = {};
    for (const key of Object.keys(e.props)) {
      if (FORBIDDEN_PROPERTIES.has(key)) halt("E_INVALID_PROGRAM", `"${key}" cannot be a prop name.`);
      const v = e.props[key]!;
      props[key] = v.k === "handler" ? new BoundHandler(v, locals) : this.value(v, locals);
    }
    return new CardElement(e.name, Object.freeze(props), this.children(e.children, locals));
  }

  /** 成员访问链上的一环。接收者本身也是链上的一环时接着往里求，短路标记才能一路传出来。 */
  private link(e: Extract<Expr, { k: "prop" | "index" | "method" | "iter" }>, locals: Locals): unknown {
    this.tick();
    const obj = isChainLink(e.obj) ? this.link(e.obj, locals) : this.value(e.obj, locals);
    if (obj === SHORT) return SHORT;
    if (e.opt && (obj === null || obj === undefined)) return SHORT;
    switch (e.k) {
      case "prop":
        return readProperty(obj, e.name);
      case "index": {
        const key = this.value(e.index, locals);
        if (typeof key !== "string" && typeof key !== "number") halt("E_TYPE", `An index must be a number or a string but got ${describe(key)}.`);
        return readProperty(obj, key);
      }
      case "iter": {
        if (!Array.isArray(obj)) halt("E_TYPE", `.${e.name}() needs an array but got ${describe(obj)}.`);
        const out: unknown[] = [];
        obj.forEach((item, i) => {
          this.tick();
          const scope = new Map(locals);
          if (e.params[0] !== undefined) scope.set(e.params[0], checkValue(item));
          if (e.params[1] !== undefined) scope.set(e.params[1], i);
          const v = this.value(e.body, scope);
          if (e.name === "map") out.push(v);
          else if (v) out.push(item);
        });
        return out;
      }
      case "method": {
        if (!Array.isArray(obj)) halt("E_TYPE", `.${e.name}() needs an array but got ${describe(obj)}.`);
        const args = e.args.map((x) => this.value(x, locals));
        if (e.name === "slice") {
          for (const a of args) if (a !== undefined && typeof a !== "number") halt("E_TYPE", `.slice() needs numbers but got ${describe(a)}.`);
          const out = obj.slice(args[0] as number | undefined, args[1] as number | undefined);
          this.tick(out.length);
          return out;
        }
        const sep = args[0] === undefined ? "," : args[0];
        if (typeof sep !== "string") halt("E_TYPE", `.join() needs a string separator but got ${describe(sep)}.`);
        this.tick(obj.length);
        const parts = obj.map((item) => {
          if (item === null || item === undefined) return "";
          if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") return String(item);
          return halt("E_TYPE", `.join() can only join strings, numbers and booleans but found ${describe(item)}. Map to a field first, such as items.map(i => i.name).join(", ").`);
        });
        return this.text(parts.join(sep));
      }
    }
  }

  private binary(op: string, left: unknown, right: unknown): unknown {
    switch (op) {
      case "===":
        return left === right;
      case "!==":
        return left !== right;
      case "+":
        if (typeof left === "number" && typeof right === "number") return left + right;
        if (typeof left === "string" || typeof right === "string") return this.text(toText(left) + toText(right));
        return halt("E_TYPE", `+ needs two numbers, or a string on one side, but got ${describe(left)} and ${describe(right)}.`);
      case "-":
      case "*":
      case "/":
      case "%": {
        if (typeof left !== "number" || typeof right !== "number") halt("E_TYPE", `${op} needs two numbers but got ${describe(left)} and ${describe(right)}.`);
        if (op === "-") return left - right;
        if (op === "*") return left * right;
        return op === "/" ? left / right : left % right;
      }
      case "<":
      case "<=":
      case ">":
      case ">=": {
        const comparable = (typeof left === "number" && typeof right === "number") || (typeof left === "string" && typeof right === "string");
        if (!comparable) halt("E_TYPE", `${op} compares two numbers or two strings but got ${describe(left)} and ${describe(right)}.`);
        const l = left as number | string;
        const r = right as number | string;
        if (op === "<") return l < r;
        if (op === "<=") return l <= r;
        return op === ">" ? l > r : l >= r;
      }
      default:
        return halt("E_INVALID_PROGRAM", `Unknown operator "${op}".`);
    }
  }

  /** JSX 子节点：文字与数字成为文字；true、false、null、undefined 不显示（与 React 相同）；数组摊平。 */
  private children(exprs: readonly Expr[], locals: Locals): CardNode[] {
    const out: CardNode[] = [];
    const add = (v: unknown): void => {
      if (v === null || v === undefined || typeof v === "boolean") return;
      if (typeof v === "string") out.push(v);
      else if (typeof v === "number") out.push(String(v));
      else if (v instanceof CardElement) out.push(v);
      else if (Array.isArray(v)) v.forEach(add);
      else halt("E_TYPE", `${describe(v)} cannot be shown as a child. Show one of its fields instead, such as {item.name}.`);
    };
    for (const x of exprs) add(this.value(x, locals));
    return out;
  }

  effect(e: EffectExpr, locals: Locals): Effect {
    switch (e.do) {
      case "set":
        if (!hasOwn(this.program.state, e.state)) halt("E_INVALID_PROGRAM", `"${e.state}" is not a state.`);
        return { do: "set", state: e.state, value: this.value(e.value, locals) };
      case "invoke":
        return { do: "invoke", capability: e.capability, input: this.value(e.input, locals) };
      case "reply": {
        const text = this.value(e.text, locals);
        if (typeof text !== "string") halt("E_TYPE", `reply() needs text but got ${describe(text)}.`);
        return { do: "reply", text };
      }
      case "openUrl": {
        const url = this.value(e.url, locals);
        if (typeof url !== "string") halt("E_TYPE", `openUrl() needs an address string but got ${describe(url)}.`);
        return { do: "openUrl", url };
      }
      default:
        return halt("E_INVALID_PROGRAM", `Unknown action "${String((e as { do: unknown }).do)}".`);
    }
  }
}

/** 读属性：只读自有属性。字符串与数组只有下标和 `length`；数字、布尔没有属性。 */
function readProperty(obj: unknown, key: string | number): unknown {
  if (typeof key === "string" && FORBIDDEN_PROPERTIES.has(key)) halt("E_FORBIDDEN_PROPERTY", `Reading "${key}" is not allowed.`);
  if (obj === null || obj === undefined) halt("E_NULL_ACCESS", `Cannot read "${key}" of ${String(obj)}. If it may be missing, write ?. instead of a dot.`);
  if (obj instanceof CardElement || obj instanceof BoundHandler) halt("E_TYPE", `Cannot read "${key}" of ${describe(obj)}.`);
  if (typeof obj === "string" || Array.isArray(obj)) {
    if (key === "length") return obj.length;
    const index = typeof key === "number" ? key : ARRAY_INDEX.test(key) ? Number(key) : -1;
    if (!Number.isInteger(index) || index < 0 || index >= obj.length) return undefined;
    return checkValue(obj[index]);
  }
  if (typeof obj !== "object") return undefined;
  const k = String(key);
  return hasOwn(obj, k) ? checkValue((obj as Record<string, unknown>)[k]) : undefined;
}

/** 来源数据与界面状态里不该有函数之类的东西；有就当类型错，不把它交给表达式。 */
function checkValue(v: unknown): unknown {
  if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") halt("E_TYPE", `A ${typeof v} is not a card value.`);
  return v;
}

/** 拼进字符串的值：原始值按 JS 转；对象、数组、组件不转，报类型错。 */
function toText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") return String(v);
  return halt("E_TYPE", `${describe(v)} cannot be turned into text. Use one of its fields, or .join() for an array.`);
}

function run<T>(evaluate: () => T): Evaluation<T> {
  try {
    return { ok: true, value: evaluate() };
  } catch (e) {
    if (e instanceof Halt) return { ok: false, error: e.error };
    throw e;
  }
}

/** 按声明顺序求出全部界面状态的初值。 */
export function initialState(program: CardProgram, sources: CardInput["sources"]): Evaluation<Record<string, unknown>> {
  const evaluator = new Evaluator(program, { sources });
  return run(() => {
    const out: Record<string, unknown> = {};
    for (const name of Object.keys(program.state)) out[name] = evaluator.stateValue(name);
    return out;
  });
}

/** 求出整张卡片的节点树。根是 Fragment 时得到多个节点。任何一处出错，整次求值报错。 */
export function evaluateCard(program: CardProgram, input: CardInput): Evaluation<CardNode[]> {
  const evaluator = new Evaluator(program, input);
  return run(() => {
    const root = evaluator.value(program.root, NO_LOCALS);
    if (root instanceof CardElement || typeof root === "string") return [root];
    if (Array.isArray(root)) return root as CardNode[];
    return halt("E_INVALID_PROGRAM", "The card root must be a component or a fragment.");
  });
}

/** 用户触发事件时：按事件参数求出这次事件处理产生的动作，依次排好。不应用它们。 */
export function resolveHandler(program: CardProgram, input: CardInput, bound: BoundHandler, args: readonly unknown[]): Evaluation<Effect[]> {
  const evaluator = new Evaluator(program, input);
  return run(() => {
    const locals = new Map(bound.locals);
    bound.handler.params.forEach((p, i) => locals.set(p, checkValue(args[i])));
    return bound.handler.effects.map((e) => evaluator.effect(e, locals));
  });
}
