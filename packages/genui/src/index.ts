// `@echo-agent/genui`：模型工具 `present_ui`（设计 docs/design/generative-ui.md §9）与写入回执（§6.2）。
// 产品把工具挂进装配，传入组件目录、来源种类、能力、设计要求与示例；服务端在卡片写入成功后用回执函数造消息投回会话。
// 这是包里唯一依赖 `@echo-agent/core` 的入口；
// 编译器（`/compiler`）与运行时（`/runtime`）不依赖 core，能进浏览器与 React Native。

export { ECHO_GENUI, genuiEntry, presentUiTool } from "./tool/present-ui.ts";
export type { PresentUiMetadata, PresentUiOptions, PresentUiParams } from "./tool/present-ui.ts";
export { PRESENT_UI, presentUiDescription } from "./tool/description.ts";
export type { PresentUiGuide } from "./tool/description.ts";
export { cardReceiptMessage, RECEIPT_SOURCE } from "./receipt.ts";
export type { CardReceipt } from "./receipt.ts";
