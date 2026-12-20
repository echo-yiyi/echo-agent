// `@echo-agent/genui/runtime`：在渲染端解释并运行卡片（设计 docs/design/generative-ui.md §6.1、§7、§8）。
// 纯 TS、零依赖、不碰平台全局，要能进 React Native 与浏览器。
// 运行时核心（`createCardRuntime`）复核卡片、读来源、求值、应用用户操作产生的动作；渲染器只负责把节点映射成平台组件。

export { createCardRuntime } from "./card-runtime.ts";
export type {
  CapabilityPort,
  CardRuntime,
  CardRuntimeOptions,
  CardView,
  ConfirmRequest,
  Description,
  DescriptionRow,
  DispatchResult,
  ExecuteContext,
  ExecuteOutcome,
  InvokeResult,
  RuntimePorts,
  SourcePort,
  SourceReadContext,
} from "./card-runtime.ts";
export { checkCard } from "./check.ts";
export type { CardCheck } from "./check.ts";
export { renderText, renderViewText } from "./text.ts";
export { BoundHandler, CardElement, EVAL_ERROR_CODES, evaluateCard, initialState, resolveHandler } from "./interpreter.ts";
export type { CardInput, CardNode, Effect, EvalError, EvalErrorCode, Evaluation } from "./interpreter.ts";
export { LIMITS } from "../limits.ts";
export { IR_FORMAT, IR_VERSION } from "../ir.ts";
export type { CardOrigin, CardProgram, EffectExpr, ElementExpr, Expr, Handler, JsonValue, PresentedCard } from "../ir.ts";
export type { CapabilityDeclaration, CardDeclarations, Catalog, ComponentDeclaration, SourceKindDeclaration, ValueSchema } from "../declarations.ts";
