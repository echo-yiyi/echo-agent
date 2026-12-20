// 产品的声明：组件目录、来源种类、能力（设计 §3、§5.1、§6.1）。编译器按它检查卡片，工具说明按它生成。
//
// 这里只放编译期（agent 侧）要的部分：都是数据，外加组件可选的 `check`。来源的读取（`resolve`）、
// 能力的执行与确认界面属于渲染端，随运行时核心（G3）加；那时渲染端按 `kind` / `name` 对上这里的声明。
// 不依赖 core、不碰平台全局：渲染端也会读同一份声明。

import { FORBIDDEN_PROPERTIES, type ElementExpr, type Expr, type JsonValue, type SourceDeclaration } from "./ir.ts";

/** 值的出处（设计 §5.2）：来自数据来源、来自用户操作的界面状态、模型写的字面量。 */
export type Provenance = "source" | "input" | "literal";

export const PROVENANCES: readonly Provenance[] = ["source", "input", "literal"];

/**
 * 值的类型：JSON Schema 的一个子集，语义与 JSON Schema 相同（对象缺省允许未列出的键，
 * 要严格就写 `additionalProperties: false`）。
 */
export interface ValueSchema {
  readonly type?: "string" | "number" | "integer" | "boolean" | "array" | "object" | "null";
  readonly enum?: readonly JsonValue[];
  readonly items?: ValueSchema;
  readonly properties?: { readonly [key: string]: ValueSchema };
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  /** 给模型看的说明，进工具说明。 */
  readonly description?: string;
}

/** 组件的一个属性。 */
export interface PropDeclaration {
  /** 缺省不限类型。字面量与由字面量组成的值在编译期按它查，其余在渲染端查（G3）。 */
  readonly schema?: ValueSchema;
  readonly required?: boolean;
  /** 接受哪些出处，缺省不限。例如奶量、体温只接受 `["source"]`：模型不能自己写数。 */
  readonly accepts?: readonly Provenance[];
  readonly description?: string;
}

/** 组件的一个事件：回调参数只用于工具说明（如 `onChange(value: number)`）。 */
export interface EventDeclaration {
  readonly description?: string;
  readonly params?: readonly { readonly name: string; readonly schema?: ValueSchema }[];
}

/** 产品 `check` 拿到的上下文：截至这个组件已声明的数据来源与其余 const。 */
export interface CheckContext {
  readonly sources: { readonly [name: string]: SourceDeclaration };
  readonly bindings: { readonly [name: string]: Expr };
}

export interface ComponentDeclaration {
  /** 卡片源码里的标签名：首字母大写的标识符。 */
  readonly name: string;
  /** 给模型看的用途说明。 */
  readonly description: string;
  readonly props?: { readonly [prop: string]: PropDeclaration };
  /** `none`：不收子节点；`any`：都收；名单：只收这些组件（不收文字）。 */
  readonly children: "none" | "any" | readonly string[];
  readonly events?: { readonly [event: string]: EventDeclaration };
  /**
   * 产品自定义的编译期检查，返回英文问题（交给模型改）。例如一一对比卡的引文核对。
   * 拿到的是这个组件编译后的节点；抛出的异常不算模型的错，由调用方当内部错误处理。
   */
  readonly check?: (element: ElementExpr, context: CheckContext) => readonly string[];
}

/** 组件目录。`id` 与 `version` 写进 IR，渲染端不认识就只显示 `altText`。 */
export interface Catalog {
  readonly id: string;
  /** 正整数：目录有不兼容的改动就加一。 */
  readonly version: number;
  readonly components: readonly ComponentDeclaration[];
}

/** 来源种类（设计 §5.1）。 */
export interface SourceKindDeclaration {
  readonly kind: string;
  readonly description: string;
  readonly params: ValueSchema;
}

/** 能力（设计 §6.1）：`invoke(name, input)` 的 name。确认级别决定渲染端怎么确认。 */
export interface CapabilityDeclaration {
  readonly name: string;
  readonly description: string;
  readonly input: ValueSchema;
  readonly confirm: "none" | "light" | "strong";
}

/** 一个产品给卡片的全部声明。 */
export interface CardDeclarations {
  readonly catalog: Catalog;
  readonly sources: readonly SourceKindDeclaration[];
  readonly capabilities: readonly CapabilityDeclaration[];
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const COMPONENT_NAME = /^[A-Z][A-Za-z0-9_$]*$/;

/** 声明本身对不对：重名、名字不合法、名单指向不存在的组件。给产品作者看，用中文（同 core 的配置报错）。 */
export function checkDeclarations(d: CardDeclarations): string[] {
  const out: string[] = [];
  const { catalog } = d;
  if (typeof catalog.id !== "string" || catalog.id === "") out.push("组件目录的 id 不能为空");
  if (!Number.isInteger(catalog.version) || catalog.version < 1) out.push(`组件目录的 version 必须是正整数，现在是 ${String(catalog.version)}`);
  const names = new Set<string>();
  for (const c of catalog.components) {
    if (!COMPONENT_NAME.test(c.name)) out.push(`组件名 "${c.name}" 不合法：要首字母大写的标识符`);
    if (names.has(c.name)) out.push(`组件 "${c.name}" 声明了两次`);
    names.add(c.name);
    const props = Object.keys(c.props ?? {});
    const events = Object.keys(c.events ?? {});
    for (const p of [...props, ...events]) {
      if (!IDENTIFIER.test(p) || FORBIDDEN_PROPERTIES.has(p)) out.push(`组件 "${c.name}" 的属性或事件名 "${p}" 不合法`);
    }
    for (const p of props) if (events.includes(p)) out.push(`组件 "${c.name}" 的 "${p}" 既是属性又是事件`);
    for (const p of props) {
      for (const a of c.props![p]!.accepts ?? []) if (!PROVENANCES.includes(a)) out.push(`组件 "${c.name}" 属性 "${p}" 的 accepts 里有未知出处 "${String(a)}"`);
    }
  }
  for (const c of catalog.components) {
    if (Array.isArray(c.children)) {
      for (const child of c.children) if (!names.has(child)) out.push(`组件 "${c.name}" 的子节点名单里有未声明的组件 "${child}"`);
    } else if (c.children !== "none" && c.children !== "any") {
      out.push(`组件 "${c.name}" 的 children 必须是 "none"、"any" 或组件名单`);
    }
  }
  const kinds = new Set<string>();
  for (const s of d.sources) {
    if (typeof s.kind !== "string" || s.kind === "") out.push("来源种类的 kind 不能为空");
    if (kinds.has(s.kind)) out.push(`来源种类 "${s.kind}" 声明了两次`);
    kinds.add(s.kind);
  }
  const caps = new Set<string>();
  for (const c of d.capabilities) {
    if (typeof c.name !== "string" || c.name === "") out.push("能力的 name 不能为空");
    if (caps.has(c.name)) out.push(`能力 "${c.name}" 声明了两次`);
    if (c.confirm !== "none" && c.confirm !== "light" && c.confirm !== "strong") out.push(`能力 "${c.name}" 的 confirm 必须是 none、light 或 strong`);
    caps.add(c.name);
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJson(a[k], b[k]));
  }
  return false;
}

/**
 * 按 schema 查一个值，返回英文问题（给模型看）。`path` 是这个值在报错里的名字，如 `limit` 或 `items[0].id`。
 */
export function validateValue(value: unknown, schema: ValueSchema, path: string): string[] {
  const where = path === "" ? "The value" : `\`${path}\``;
  if (schema.enum !== undefined && !schema.enum.some((e) => sameJson(e, value))) {
    return [`${where} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}.`];
  }
  switch (schema.type) {
    case undefined:
      return [];
    case "string":
    case "boolean":
      return typeof value === schema.type ? [] : [`${where} must be a ${schema.type}.`];
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? [] : [`${where} must be a number.`];
    case "integer":
      return Number.isInteger(value) ? [] : [`${where} must be an integer.`];
    case "null":
      return value === null ? [] : [`${where} must be null.`];
    case "array": {
      if (!Array.isArray(value)) return [`${where} must be an array.`];
      const items = schema.items;
      return items === undefined ? [] : value.flatMap((v, i) => validateValue(v, items, `${path}[${i}]`));
    }
    case "object": {
      if (!isPlainObject(value)) return [`${where} must be an object.`];
      const out: string[] = [];
      const props = schema.properties ?? {};
      const at = (k: string): string => (path === "" ? k : `${path}.${k}`);
      for (const k of schema.required ?? []) if (!Object.prototype.hasOwnProperty.call(value, k)) out.push(`\`${at(k)}\` is required.`);
      for (const [k, v] of Object.entries(value)) {
        const sub = props[k];
        if (sub !== undefined) out.push(...validateValue(v, sub, at(k)));
        else if (schema.additionalProperties === false) out.push(`\`${at(k)}\` is not a known field. Known fields: ${Object.keys(props).join(", ") || "none"}.`);
      }
      return out;
    }
  }
}
