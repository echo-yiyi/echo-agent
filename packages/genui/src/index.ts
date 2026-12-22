/**
 * `@echo-agent/genui`：Echo 的生成式 UI（设计 docs/design/generative-ui.md）。
 *
 * 模型在回答的 Markdown 里写 ```` ```ui ```` 界面块（JSX 加 JS）；客户端边收边编（`/compiler`），
 * 在 QuickJS 沙箱里执行（`/runtime` + `/quickjs`），把组件树的变化以界面补丁交给渲染端原生绘制。
 *
 * 这个入口是 agent 侧与壳子侧的接线：`echo:genui` 扩展（prompt 段、编译问题回给模型）与 `createUiSession`
 * （`ui.send` / `ui.note` 回到会话）。它依赖 `@echo-agent/core`；`/compiler`、`/runtime`、`/quickjs` 不依赖。
 */
export {
  answerText,
  blockProblemsReport,
  ECHO_GENUI,
  genuiEntry,
  GENUI_PROMPT_ORDER,
  toolResultHint,
  UI_MESSAGE_SOURCE,
  type GenuiConfig,
} from "./agent/extension.ts";
export { createUiSession, noteText, type UiSession } from "./agent/session.ts";
export { genuiInstructions } from "./agent/prompt.ts";
export { ECHO_BASE_CATALOG } from "./catalog/base.ts";
export {
  checkSchema,
  mergeCatalogs,
  type CapabilitySpec,
  type ComponentSpec,
  type EventSpec,
  type PropSpec,
  type UiCatalog,
  type UiSchema,
} from "./catalog/types.ts";
