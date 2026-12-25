/**
 * `@echo-agent/genui/runtime`：宿主控制器、界面补丁、引擎接口（设计 §5）。纯 TS，不依赖 `@echo-agent/core`，
 * 也不用 Node、Bun 或 DOM 的全局对象。引擎由平台适配器提供，例如 `@echo-agent/genui/quickjs`。
 */
export { DEFAULT_UI_LIMITS, type UiEngine, type UiEvalResult, type UiIsolate, type UiLimits } from "./engine.ts";
export {
  createBlockRuntime,
  MAX_AUTO_TOOL_CALLS_PER_MINUTE,
  MAX_TOOL_CALLS_PER_GESTURE,
  slotNodes,
  type CreateBlockRuntimeOptions,
  type UiBlockRuntime,
  type UiHostHandlers,
  type UiNode,
  type UiPatch,
  type UiToolCall,
  type UiTree,
} from "./block-runtime.ts";
export { STYLE_COLORS, STYLE_PROPERTIES, UNITLESS_STYLE_PROPERTIES, type StyleColor, type UiStyle } from "../catalog/style.ts";
export { ICON_NAMES, type IconName } from "../catalog/icons.ts";
export { PRELUDE } from "./prelude.ts";
export { createSourcePolicy, urlsIn, type SourcePolicy, type SourcePolicyOptions } from "./policy.ts";
export { createAnswerView, type AnswerView, type CreateAnswerViewOptions } from "./answer-view.ts";
