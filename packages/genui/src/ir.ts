// 卡片程序：编译器的产物、解释器的输入（设计 §4）。平台无关、可 JSON 序列化。
//
// 表达式是白名单运算的语法树，不是 JS 源码字符串。出处不存进 IR：渲染端复核时按表达式重算（runtime/check.ts）。

export const IR_FORMAT = "echo-genui";
export const IR_VERSION = 1;

/** 可 JSON 序列化的值：`source()` 的参数只能是这个。 */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type BinaryOp = "+" | "-" | "*" | "/" | "%" | "===" | "!==" | "<" | "<=" | ">" | ">=";
export type LogicalOp = "&&" | "||" | "??";
export type UnaryOp = "!" | "-" | "+";
export type MathFunction = "round" | "floor" | "ceil" | "min" | "max" | "abs";

/**
 * 表达式。
 *
 * - `ref`：先找回调与事件处理的参数，再找界面状态、数据来源、`bindings`。名字在顶层唯一。
 * - `prop` / `index` / `method` / `iter` 的 `opt` 即 `?.`：接收者是 null 或 undefined 时，
 *   整条链短路成 undefined（与 JS 相同）。
 * - `iter` 是 `.map` / `.filter`，回调体是 `body`，参数 `params`（元素、下标）只在 `body` 里可见。
 */
export type Expr =
  | { readonly k: "lit"; readonly v: string | number | boolean | null }
  | { readonly k: "tpl"; readonly quasis: readonly string[]; readonly exprs: readonly Expr[] }
  | { readonly k: "ref"; readonly name: string }
  | { readonly k: "arr"; readonly items: readonly Expr[] }
  | { readonly k: "obj"; readonly entries: readonly (readonly [string, Expr])[] }
  | { readonly k: "prop"; readonly obj: Expr; readonly name: string; readonly opt: boolean }
  | { readonly k: "index"; readonly obj: Expr; readonly index: Expr; readonly opt: boolean }
  | { readonly k: "unary"; readonly op: UnaryOp; readonly arg: Expr }
  | { readonly k: "bin"; readonly op: BinaryOp; readonly left: Expr; readonly right: Expr }
  | { readonly k: "logic"; readonly op: LogicalOp; readonly left: Expr; readonly right: Expr }
  | { readonly k: "cond"; readonly test: Expr; readonly then: Expr; readonly else: Expr }
  | { readonly k: "math"; readonly fn: MathFunction; readonly args: readonly Expr[] }
  | { readonly k: "method"; readonly name: "slice" | "join"; readonly obj: Expr; readonly args: readonly Expr[]; readonly opt: boolean }
  | { readonly k: "iter"; readonly name: "map" | "filter"; readonly obj: Expr; readonly params: readonly string[]; readonly body: Expr; readonly opt: boolean }
  | ElementExpr
  | { readonly k: "frag"; readonly children: readonly Expr[] };

/** 组件节点。属性值是表达式，事件属性是 `Handler`；子节点里的文本是字符串字面量。 */
export interface ElementExpr {
  readonly k: "el";
  readonly name: string;
  readonly props: { readonly [prop: string]: Expr | Handler };
  readonly children: readonly Expr[];
}

/** 事件处理：被调用时依次产生这些动作。`params` 接收渲染器传来的事件参数。 */
export interface Handler {
  readonly k: "handler";
  readonly params: readonly string[];
  readonly effects: readonly EffectExpr[];
}

/** 事件处理里的一条动作调用。 */
export type EffectExpr =
  | { readonly do: "set"; readonly state: string; readonly value: Expr }
  | { readonly do: "invoke"; readonly capability: string; readonly input: Expr }
  | { readonly do: "reply"; readonly text: Expr }
  | { readonly do: "openUrl"; readonly url: Expr };

export interface SourceDeclaration {
  readonly kind: string;
  readonly params: JsonValue;
}

export interface StateDeclaration {
  /** 设值函数的名字：只在事件处理里出现，编译后成为 `set` 动作。 */
  readonly setter: string;
  readonly initial: Expr;
}

/**
 * 一张卡片的程序。三张表的键按源码里的声明顺序排列，且后声明的只引用先声明的，
 * 所以 `state` 的初值按表的顺序依次求即可。
 */
export interface CardProgram {
  readonly format: typeof IR_FORMAT;
  readonly version: typeof IR_VERSION;
  /** 按哪份组件目录编译的（设计 §3）：渲染端不认识这个 id 或版本就只显示替代文字。只按语法编译时没有。 */
  readonly catalog?: { readonly id: string; readonly version: number };
  readonly sources: { readonly [name: string]: SourceDeclaration };
  readonly state: { readonly [name: string]: StateDeclaration };
  readonly bindings: { readonly [name: string]: Expr };
  /** `export default` 的 JSX：组件节点或 Fragment。 */
  readonly root: Expr;
}

/** 出这张卡片的那次工具调用（设计 §4、§6.2）：回执按它投回那段会话。 */
export interface CardOrigin {
  /** 没有会话的调用（如一次性的管道运行）为 null，这时卡片写入没有回执可投。 */
  readonly sessionId: string | null;
  readonly toolCallId: string;
}

/**
 * 交给客户端的一张卡片（设计 §4、§9）：卡片程序加上模型给的标识与替代文字，以及出处调用。
 * `present_ui` 成功时放进工具结果的 metadata。
 */
export interface PresentedCard extends CardProgram {
  /** 同一 session 里同名的后一张替换前一张。 */
  readonly cardId: string;
  /** 卡片显示不了时显示的文字。 */
  readonly altText: string;
  readonly origin: CardOrigin;
}

/** 对象键与属性名的禁区：读、写、声明都拒（编译期查静态的，解释器查动态的）。 */
export const FORBIDDEN_PROPERTIES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
