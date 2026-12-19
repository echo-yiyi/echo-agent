// 解析器产出的语法树。只覆盖受限 JSX 的写法（设计 §2.1）；子集之外的写法在解析时就报错，
// 不进这棵树。`at` 是节点起点在源码里的偏移量，编译器报错时换算成行列。

export type BinaryOperator = "+" | "-" | "*" | "/" | "%" | "===" | "!==" | "<" | "<=" | ">" | ">=";
export type LogicalOperator = "&&" | "||" | "??";
export type UnaryOperator = "!" | "-" | "+";

export interface Name {
  readonly name: string;
  readonly at: number;
}

export type Expression =
  | { readonly type: "Literal"; readonly at: number; readonly value: string | number | boolean | null }
  | { readonly type: "Template"; readonly at: number; readonly quasis: readonly string[]; readonly expressions: readonly Expression[] }
  | { readonly type: "Identifier"; readonly at: number; readonly name: string }
  | { readonly type: "Array"; readonly at: number; readonly elements: readonly Expression[] }
  | { readonly type: "Object"; readonly at: number; readonly properties: readonly Property[] }
  | { readonly type: "Member"; readonly at: number; readonly object: Expression; readonly property: string; readonly propertyAt: number; readonly optional: boolean }
  | { readonly type: "Index"; readonly at: number; readonly object: Expression; readonly index: Expression; readonly optional: boolean }
  | { readonly type: "Call"; readonly at: number; readonly callee: Expression; readonly args: readonly Expression[]; readonly optional: boolean }
  | { readonly type: "Unary"; readonly at: number; readonly operator: UnaryOperator; readonly argument: Expression }
  | { readonly type: "Binary"; readonly at: number; readonly operator: BinaryOperator; readonly left: Expression; readonly right: Expression }
  | { readonly type: "Logical"; readonly at: number; readonly operator: LogicalOperator; readonly left: Expression; readonly right: Expression }
  | { readonly type: "Conditional"; readonly at: number; readonly test: Expression; readonly consequent: Expression; readonly alternate: Expression }
  | { readonly type: "Arrow"; readonly at: number; readonly params: readonly Name[]; readonly body: Expression | Block }
  | JSXElement
  | JSXFragment;

/** 箭头函数的块体：只出现在事件处理里，每条语句是一个表达式（应当是动作调用，由编译器检查）。 */
export interface Block {
  readonly type: "Block";
  readonly at: number;
  readonly body: readonly Expression[];
}

export interface Property {
  readonly key: string;
  readonly at: number;
  readonly value: Expression;
}

export interface JSXElement {
  readonly type: "JSXElement";
  readonly at: number;
  readonly name: string;
  readonly attributes: readonly JSXAttribute[];
  readonly children: readonly JSXChild[];
}

export interface JSXFragment {
  readonly type: "JSXFragment";
  readonly at: number;
  readonly children: readonly JSXChild[];
}

/** 不带值的属性（`<Button disabled />`）解析成字面量 `true`。 */
export interface JSXAttribute {
  readonly name: string;
  readonly at: number;
  readonly value: Expression;
}

/** 空的 `{}` 与只含注释的 `{/* … *\/}` 不进树；空白按 JSX 规则清理后为空的文本也不进树。 */
export type JSXChild =
  | JSXElement
  | JSXFragment
  | { readonly type: "JSXText"; readonly at: number; readonly value: string }
  | { readonly type: "JSXExpression"; readonly at: number; readonly expression: Expression };

export type DeclarationTarget =
  | { readonly kind: "name"; readonly name: string; readonly at: number }
  | { readonly kind: "pair"; readonly names: readonly Name[]; readonly at: number };

export type Statement =
  | { readonly type: "Const"; readonly at: number; readonly target: DeclarationTarget; readonly init: Expression }
  | { readonly type: "ExportDefault"; readonly at: number; readonly expression: Expression }
  | { readonly type: "ExpressionStatement"; readonly at: number; readonly expression: Expression };

export interface Program {
  readonly body: readonly Statement[];
}
