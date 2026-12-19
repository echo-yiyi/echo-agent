// `@echo-agent/genui/runtime`：在渲染端解释卡片程序（设计 docs/design/generative-ui.md §7）。
// 纯 TS、零依赖、不碰平台全局，要能进 React Native 与浏览器。本批只有表达式解释器；
// 状态、来源读取、能力执行与确认随运行时核心（G3）加。

export { BoundHandler, CardElement, EVAL_ERROR_CODES, evaluateCard, initialState, resolveHandler } from "./interpreter.ts";
export type { CardInput, CardNode, Effect, EvalError, EvalErrorCode, Evaluation } from "./interpreter.ts";
export { LIMITS } from "../limits.ts";
export { IR_FORMAT, IR_VERSION } from "../ir.ts";
export type { CardProgram, EffectExpr, ElementExpr, Expr, Handler, JsonValue } from "../ir.ts";
