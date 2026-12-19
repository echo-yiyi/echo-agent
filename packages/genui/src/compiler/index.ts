// `@echo-agent/genui/compiler`：把模型写的受限 JSX 编译成卡片程序（设计 docs/design/generative-ui.md §2、§4）。
// 纯 TS、零依赖、不碰平台全局：agent 侧编译，渲染端也能复核。

export { compile, MAX_PROBLEMS } from "./compile.ts";
export type { CompileResult } from "./compile.ts";
export { PROBLEM_CODES } from "./errors.ts";
export type { Problem, ProblemCode } from "./errors.ts";
export { LIMITS } from "../limits.ts";
export { FORBIDDEN_PROPERTIES, IR_FORMAT, IR_VERSION } from "../ir.ts";
export type {
  BinaryOp,
  CardProgram,
  EffectExpr,
  ElementExpr,
  Expr,
  Handler,
  JsonValue,
  LogicalOp,
  MathFunction,
  SourceDeclaration,
  StateDeclaration,
  UnaryOp,
} from "../ir.ts";
