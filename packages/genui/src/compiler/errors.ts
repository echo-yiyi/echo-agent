// 编译问题的报错码。码是稳定的契约（测试与调用方按码判断），文字给模型看、用英文，可以改写。

/** 全部编译报错码。 */
export const PROBLEM_CODES = [
  /** 写法不成句：缺括号、标签没闭合、意外的符号。 */
  "E_SYNTAX",
  /** 子集之外的 JS 写法：function、class、new、循环、正则、展开等。 */
  "E_UNSUPPORTED_SYNTAX",
  /** 赋值与自增自减。 */
  "E_ASSIGNMENT",
  /** `==` 与 `!=`。 */
  "E_LOOSE_EQUALITY",
  /** JSX 写法问题：小写标签、带点或连字符的名字、重复属性。 */
  "E_JSX",
  /** 未声明的名字，含一切 JS 全局对象。 */
  "E_UNDECLARED",
  /** 声明不合规：重名、用保留名、`state()` 没解构、`source()` / `state()` 用在别处。 */
  "E_DECLARATION",
  /** 调用了白名单以外的函数或方法，或参数个数不对。 */
  "E_CALL_NOT_ALLOWED",
  /** 箭头函数出现在事件处理与 map / filter 回调之外。 */
  "E_FUNCTION_PLACEMENT",
  /** 在事件处理之外调用动作（设值函数、invoke、reply、openUrl）。 */
  "E_ACTION_OUTSIDE_HANDLER",
  /** 事件处理的函数体不合规。 */
  "E_HANDLER",
  /** `source()` 的参数不合规；给了声明时还有：来源种类未声明、参数不合它的 schema。 */
  "E_SOURCE",
  /** 缺少或多出 `export default`，或它导出的不是 JSX。 */
  "E_EXPORT",
  /** 访问 `__proto__`、`constructor`、`prototype`。 */
  "E_FORBIDDEN_PROPERTY",
  /** 源码超长。 */
  "E_LIMIT_LENGTH",
  /** 组件数超限。 */
  "E_LIMIT_NODES",
  /** 嵌套过深。 */
  "E_LIMIT_DEPTH",
  // 以下只在给了产品的声明时检查（G2）
  /** 组件不在目录里，或子节点不合组件的要求。 */
  "E_COMPONENT",
  /** 属性不在组件的声明里、缺必填属性，或字面量不合属性的类型。 */
  "E_PROP",
  /** 属性值的出处不在它接受的范围里，例如模型把数字直接写进只接受数据来源的属性。 */
  "E_PROVENANCE",
  /** `invoke` 了没声明的能力。 */
  "E_CAPABILITY",
  /** 组件的产品检查（`check`）报的问题。 */
  "E_CHECK",
] as const;

export type ProblemCode = (typeof PROBLEM_CODES)[number];

/** 一条编译问题。行列从 1 起数。 */
export interface Problem {
  readonly code: ProblemCode;
  readonly message: string;
  readonly line: number;
  readonly column: number;
}

/** 解析阶段遇到第一处错误即停：抛这个，由 `compile()` 接住转成 `Problem`。 */
export class CompileFailure extends Error {
  constructor(
    readonly code: ProblemCode,
    message: string,
    readonly offset: number,
  ) {
    super(message);
  }
}

/** 偏移量 → 行列。 */
export function positionOf(source: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  const end = Math.min(offset, source.length);
  for (let i = 0; i < end; i++) {
    const c = source.charCodeAt(i);
    if (c === 10 || (c === 13 && source.charCodeAt(i + 1) !== 10)) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: end - lineStart + 1 };
}
