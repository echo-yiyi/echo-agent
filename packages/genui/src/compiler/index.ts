// `@echo-agent/genui/compiler`：把模型写的受限 JSX 编译成卡片程序（设计 docs/design/generative-ui.md §2、§4），
// 给了产品的声明（组件目录、来源种类、能力，§3、§5、§6.1）时按它们检查。
// 纯 TS、零依赖、不碰平台全局：agent 侧编译，渲染端也能复核。

export { compile, MAX_PROBLEMS } from "./compile.ts";
export type { CompileResult } from "./compile.ts";
export { PROBLEM_CODES } from "./errors.ts";
export type { Problem, ProblemCode } from "./errors.ts";
export { LIMITS } from "../limits.ts";
export { checkDeclarations, PROVENANCES, validateValue } from "../declarations.ts";
export type {
  CapabilityDeclaration,
  CardDeclarations,
  Catalog,
  CheckContext,
  ComponentDeclaration,
  EventDeclaration,
  PropDeclaration,
  Provenance,
  SourceKindDeclaration,
  ValueSchema,
} from "../declarations.ts";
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
  CardOrigin,
  MathFunction,
  PresentedCard,
  SourceDeclaration,
  StateDeclaration,
  UnaryOp,
} from "../ir.ts";
