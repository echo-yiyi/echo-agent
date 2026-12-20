// 渲染前复核（设计 §7「复核」）：卡片经 transcript、网络才到渲染端，不能假定它就是编译器的原样产物。
// 查形状（每个表达式的种类与字段）、组件目录的 id 与版本、来源种类与参数、能力是否声明、组件与属性是否在目录里，
// 以及出处——按 IR 重算，不读卡片自带的标注（IR 里不存出处）。不通过时渲染端只显示 altText。
//
// 产品 `check` 不在这里重跑：需要在渲染端复核的（如引文与原文对不对得上）由产品在渲染器里做。

import { provenanceMask, provenanceNames, provenanceOf, INPUT, LITERAL, SOURCE } from "../compiler/provenance.ts";
import { validateValue, type CardDeclarations, type ComponentDeclaration } from "../declarations.ts";
import { FORBIDDEN_PROPERTIES, IR_FORMAT, IR_VERSION, type ElementExpr, type Expr, type PresentedCard } from "../ir.ts";

export type CardCheck = { readonly ok: true; readonly card: PresentedCard } | { readonly ok: false; readonly problem: string };

/** 防一张被改坏的卡片用超深的嵌套把渲染端的栈打穿：编译器产出的远浅于此（`LIMITS.depth` 是 32）。 */
const MAX_IR_DEPTH = 256;

class Invalid {
  constructor(readonly problem: string) {}
}

function fail(problem: string): never {
  throw new Invalid(problem);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function str(v: unknown, what: string): string {
  if (typeof v !== "string") fail(`${what} must be a string.`);
  return v;
}

function bool(v: unknown, what: string): void {
  if (typeof v !== "boolean") fail(`${what} must be a boolean.`);
}

function list(v: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(v)) fail(`${what} must be an array.`);
  return v;
}

function record(v: unknown, what: string): Record<string, unknown> {
  if (!isObject(v)) fail(`${what} must be an object.`);
  for (const k of Object.keys(v)) if (FORBIDDEN_PROPERTIES.has(k)) fail(`${what} has the forbidden key "${k}".`);
  return v;
}

function isJson(v: unknown, depth = 0): boolean {
  if (depth > MAX_IR_DEPTH) return false;
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isJson(x, depth + 1));
  if (isObject(v)) return Object.keys(v).every((k) => !FORBIDDEN_PROPERTIES.has(k)) && Object.values(v).every((x) => isJson(x, depth + 1));
  return false;
}

const BINARY = new Set(["+", "-", "*", "/", "%", "===", "!==", "<", "<=", ">", ">="]);
const LOGICAL = new Set(["&&", "||", "??"]);
const UNARY = new Set(["!", "-", "+"]);
const MATH = new Set(["round", "floor", "ceil", "min", "max", "abs"]);

/** 一个表达式的形状。不查名字解析（解释器求值时报 `E_INVALID_PROGRAM`）。 */
function shape(e: unknown, depth: number, elements: ElementExpr[]): void {
  if (depth > MAX_IR_DEPTH) fail("The card is nested too deeply.");
  const x = record(e, "An expression");
  const d = depth + 1;
  const sub = (v: unknown): void => shape(v, d, elements);
  switch (x.k) {
    case "lit":
      if (!(x.v === null || typeof x.v === "string" || typeof x.v === "boolean" || (typeof x.v === "number" && Number.isFinite(x.v)))) fail("A literal must be a string, a finite number, a boolean or null.");
      return;
    case "tpl": {
      const quasis = list(x.quasis, "Template text");
      const exprs = list(x.exprs, "Template expressions");
      quasis.forEach((q) => str(q, "Template text"));
      if (quasis.length !== exprs.length + 1) fail("A template needs one more text part than expressions.");
      exprs.forEach(sub);
      return;
    }
    case "ref":
      str(x.name, "A name");
      return;
    case "arr":
      list(x.items, "Array items").forEach(sub);
      return;
    case "obj":
      for (const entry of list(x.entries, "Object entries")) {
        const pair = list(entry, "An object entry");
        if (pair.length !== 2) fail("An object entry must be a key and a value.");
        if (FORBIDDEN_PROPERTIES.has(str(pair[0], "An object key"))) fail(`"${String(pair[0])}" cannot be used as a key.`);
        sub(pair[1]);
      }
      return;
    case "prop":
      sub(x.obj);
      if (FORBIDDEN_PROPERTIES.has(str(x.name, "A property name"))) fail(`"${String(x.name)}" cannot be read.`);
      bool(x.opt, "opt");
      return;
    case "index":
      sub(x.obj);
      sub(x.index);
      bool(x.opt, "opt");
      return;
    case "unary":
      if (!UNARY.has(x.op as string)) fail(`Unknown unary operator ${String(x.op)}.`);
      sub(x.arg);
      return;
    case "bin":
    case "logic":
      if (!(x.k === "bin" ? BINARY : LOGICAL).has(x.op as string)) fail(`Unknown operator ${String(x.op)}.`);
      sub(x.left);
      sub(x.right);
      return;
    case "cond":
      sub(x.test);
      sub(x.then);
      sub(x.else);
      return;
    case "math":
      if (!MATH.has(x.fn as string)) fail(`Unknown Math function ${String(x.fn)}.`);
      list(x.args, "Math arguments").forEach(sub);
      return;
    case "method":
      if (x.name !== "slice" && x.name !== "join") fail(`Unknown method ${String(x.name)}.`);
      sub(x.obj);
      list(x.args, "Method arguments").forEach(sub);
      bool(x.opt, "opt");
      return;
    case "iter":
      if (x.name !== "map" && x.name !== "filter") fail(`Unknown array method ${String(x.name)}.`);
      sub(x.obj);
      list(x.params, "Callback parameters").forEach((p) => str(p, "A callback parameter"));
      sub(x.body);
      bool(x.opt, "opt");
      return;
    case "el": {
      str(x.name, "A component name");
      for (const [, v] of Object.entries(record(x.props, "Component props"))) {
        if (isObject(v) && v.k === "handler") {
          list(v.params, "Handler parameters").forEach((p) => str(p, "A handler parameter"));
          for (const effect of list(v.effects, "Handler effects")) {
            const f = record(effect, "An effect");
            if (f.do === "set") str(f.state, "The state an effect sets"), sub(f.value);
            else if (f.do === "invoke") str(f.capability, "A capability name"), sub(f.input);
            else if (f.do === "reply") sub(f.text);
            else if (f.do === "openUrl") sub(f.url);
            else fail(`Unknown effect ${String(f.do)}.`);
          }
        } else sub(v);
      }
      list(x.children, "Component children").forEach(sub);
      elements.push(x as unknown as ElementExpr);
      return;
    }
    case "frag":
      list(x.children, "Fragment children").forEach(sub);
      return;
    default:
      fail(`Unknown expression kind ${String(x.k)}.`);
  }
}

/**
 * 复核一张卡片：形状对、按的是这份目录的这个版本、用到的来源种类、能力、组件与属性都声明过、出处在属性接受的范围里。
 * 问题文字给开发者看（英文，与报错码一样稳定性不承诺），用户只会看到 altText。
 */
export function checkCard(input: unknown, declarations: CardDeclarations): CardCheck {
  try {
    return { ok: true, card: check(input, declarations) };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, problem: e.problem };
    throw e;
  }
}

function check(input: unknown, d: CardDeclarations): PresentedCard {
  const card = record(input, "The card");
  if (card.format !== IR_FORMAT || card.version !== IR_VERSION) fail(`The card is not an ${IR_FORMAT} version ${IR_VERSION} program.`);
  const catalog = record(card.catalog, "The card's catalog");
  if (catalog.id !== d.catalog.id || catalog.version !== d.catalog.version) {
    fail(`The card was made for catalog ${String(catalog.id)} version ${String(catalog.version)}, but this client has ${d.catalog.id} version ${d.catalog.version}.`);
  }
  str(card.cardId, "cardId");
  str(card.altText, "altText");
  const origin = record(card.origin, "origin");
  if (origin.sessionId !== null) str(origin.sessionId, "origin.sessionId");
  str(origin.toolCallId, "origin.toolCallId");

  const kinds = new Map(d.sources.map((s) => [s.kind, s]));
  const sources = record(card.sources, "Sources");
  for (const [name, raw] of Object.entries(sources)) {
    const s = record(raw, `Source ${name}`);
    const kind = kinds.get(str(s.kind, `The kind of source ${name}`));
    if (kind === undefined) fail(`Source ${name} uses the undeclared kind "${String(s.kind)}".`);
    if (!isJson(s.params)) fail(`The parameters of source ${name} are not JSON.`);
    const problems = validateValue(s.params, kind.params, "");
    if (problems.length > 0) fail(`Source ${name}: ${problems[0]}`);
  }
  const elements: ElementExpr[] = [];
  const state = record(card.state, "State");
  for (const [name, raw] of Object.entries(state)) {
    const s = record(raw, `State ${name}`);
    str(s.setter, `The setter of state ${name}`);
    shape(s.initial, 0, elements);
  }
  const bindings = record(card.bindings, "Bindings");
  for (const e of Object.values(bindings)) shape(e, 0, elements);
  shape(card.root, 0, elements);
  if (elements.length === 0 && (card.root as { k?: unknown }).k !== "frag") fail("The card root must be a component or a fragment.");

  const typed = card as unknown as PresentedCard;
  const components = new Map(d.catalog.components.map((c) => [c.name, c]));
  const capabilities = new Set(d.capabilities.map((c) => c.name));
  const resolve = topProvenance(typed);
  for (const el of elements) {
    const c = components.get(el.name);
    if (c === undefined) fail(`<${el.name}> is not in the catalog.`);
    elementProps(el, c);
    for (const v of Object.values(el.props)) {
      if (v.k !== "handler") continue;
      for (const f of v.effects) {
        if (f.do === "invoke" && !capabilities.has(f.capability)) fail(`The card invokes the undeclared capability "${f.capability}".`);
        if (f.do === "set" && !hasOwn(typed.state, f.state)) fail(`The card sets the undeclared state "${f.state}".`);
      }
    }
  }
  for (const s of Object.values(typed.state)) provenance(s.initial, resolve, new Map(), components);
  for (const e of Object.values(typed.bindings)) provenance(e, resolve, new Map(), components);
  provenance(typed.root, resolve, new Map(), components);
  return typed;
}

/** 属性与事件都在组件的声明里。 */
function elementProps(el: ElementExpr, c: ComponentDeclaration): void {
  for (const [name, v] of Object.entries(el.props)) {
    const isEvent = hasOwn(c.events ?? {}, name);
    if (v.k === "handler" ? !isEvent : !hasOwn(c.props ?? {}, name)) fail(`<${el.name}> has no ${v.k === "handler" ? "event" : "prop"} "${name}".`);
  }
}

/** 顶层名字的出处：来源是 source，界面状态是 input，其余 const 按它的表达式算（成环就是坏卡片）。 */
function topProvenance(card: PresentedCard): (name: string) => number {
  const memo = new Map<string, number | "pending">();
  const resolve = (name: string): number => {
    if (hasOwn(card.sources, name)) return SOURCE;
    if (hasOwn(card.state, name)) return INPUT;
    if (!hasOwn(card.bindings, name)) return LITERAL;
    const hit = memo.get(name);
    if (hit === "pending") fail(`"${name}" refers to itself.`);
    if (hit !== undefined) return hit;
    memo.set(name, "pending");
    const p = provenanceOf(card.bindings[name]!, resolve);
    memo.set(name, p);
    return p;
  };
  return resolve;
}

/** 沿节点树往下查出处：进 `.map` / `.filter` 的回调时，参数取数组的出处（同编译器）。 */
function provenance(e: Expr, top: (name: string) => number, locals: ReadonlyMap<string, number>, components: ReadonlyMap<string, ComponentDeclaration>): void {
  const resolve = (name: string): number => locals.get(name) ?? top(name);
  const walk = (x: Expr, inner: ReadonlyMap<string, number> = locals): void => provenance(x, top, inner, components);
  switch (e.k) {
    case "iter": {
      walk(e.obj);
      const receiver = provenanceOf(e.obj, resolve);
      const inner = new Map(locals);
      for (const p of e.params) inner.set(p, receiver);
      walk(e.body, inner);
      return;
    }
    case "el": {
      const c = components.get(e.name)!;
      for (const [name, v] of Object.entries(e.props)) {
        if (v.k === "handler") continue;
        const accepts = c.props?.[name]?.accepts;
        if (accepts !== undefined) {
          const extra = provenanceOf(v, resolve) & ~provenanceMask(accepts);
          if (extra !== 0) fail(`<${e.name} ${name}> only accepts ${accepts.join(" or ")}, but its value also uses ${provenanceNames(extra).join(" and ")}.`);
        }
        walk(v);
      }
      e.children.forEach((x) => walk(x));
      return;
    }
    case "frag":
      e.children.forEach((x) => walk(x));
      return;
    case "tpl":
      e.exprs.forEach((x) => walk(x));
      return;
    case "arr":
      e.items.forEach((x) => walk(x));
      return;
    case "obj":
      e.entries.forEach(([, x]) => walk(x));
      return;
    case "prop":
    case "unary":
      walk(e.k === "prop" ? e.obj : e.arg);
      return;
    case "index":
      walk(e.obj);
      walk(e.index);
      return;
    case "bin":
    case "logic":
      walk(e.left);
      walk(e.right);
      return;
    case "cond":
      walk(e.test);
      walk(e.then);
      walk(e.else);
      return;
    case "math":
      e.args.forEach((x) => walk(x));
      return;
    case "method":
      walk(e.obj);
      e.args.forEach((x) => walk(x));
      return;
    case "lit":
    case "ref":
      return;
  }
}
