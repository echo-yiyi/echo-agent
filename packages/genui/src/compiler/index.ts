/**
 * `@echo-agent/genui/compiler`：界面块的流式编译器（设计 §4）。纯 TS，不依赖 `@echo-agent/core`，
 * 也不用 Node、Bun 或 DOM 的全局对象，可以进浏览器和 React Native。
 */
export { splitAnswer, stripUiBlocks, type AnswerSegment, type SplitOptions } from "./fence.ts";
export {
  AnswerCompiler,
  blockIdOf,
  compileAnswer,
  compileBlock,
  type CompileAnswerOptions,
  type CompileBlockOptions,
  type CompiledAnswer,
  type CompiledBlock,
} from "./compile.ts";
export { isFatal, transformBlock, type TransformResult, type UiProblem, type UiProblemCode } from "./transform.ts";
export { ECHO_BASE_CATALOG } from "../catalog/base.ts";
export {
  checkSchema,
  mergeCatalogs,
  type CapabilitySpec,
  type ComponentSpec,
  type EventSpec,
  type PropSpec,
  type UiCatalog,
  type UiSchema,
} from "../catalog/types.ts";
