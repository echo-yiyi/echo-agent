import type { UiCatalog } from "../catalog/types.ts";
import { AnswerCompiler } from "../compiler/compile.ts";
import type { AnswerSegment } from "../compiler/fence.ts";
import { createBlockRuntime, type UiBlockRuntime, type UiHostHandlers } from "./block-runtime.ts";
import type { UiEngine, UiLimits } from "./engine.ts";

/**
 * 一条回答在客户端的样子：Markdown 段，加上每个界面块一个宿主控制器（按块在回答里的序号）。
 * 把「边收边编、每块一个沙箱、定稿时换正式 id」这段接线收在一处，终端、网页、评测都用它。
 *
 * 用法：回答开始（`message_start`）时建一个；每次 `message_update` 调 `update(text, false)`；
 * `message_end` 调 `update(text, true, message.at)`。从 transcript 重放时直接 `update(text, true, message.at)`。
 */
export interface AnswerView {
  update(text: string, final: boolean, messageAt?: number): void;
  readonly segments: readonly AnswerSegment[];
  /** 第 i 个界面块的控制器；块还没出现时不在里面。 */
  readonly blocks: readonly UiBlockRuntime[];
  dispose(): void;
}

export interface CreateAnswerViewOptions {
  readonly engine: UiEngine;
  readonly catalog: UiCatalog;
  readonly host: UiHostHandlers;
  readonly limits?: Partial<UiLimits>;
  /** 界面块一开始看不看得见，见 `CreateBlockRuntimeOptions.visible`。 */
  readonly visible?: boolean;
  /** 已知回答的 `at`（重放 transcript 时）。 */
  readonly messageAt?: number;
  /** 新的界面块出现时（建好控制器、还没喂程序之前）调用，渲染端借此先订阅。 */
  readonly onBlock?: (runtime: UiBlockRuntime, index: number) => void;
}

export function createAnswerView(options: CreateAnswerViewOptions): AnswerView {
  const compiler = new AnswerCompiler(options.catalog, options.messageAt ?? null);
  const blocks: UiBlockRuntime[] = [];
  let segments: readonly AnswerSegment[] = [];
  return {
    get segments() {
      return segments;
    },
    get blocks() {
      return blocks;
    },
    update(text, final, messageAt) {
      const r = compiler.update(text, final, messageAt);
      segments = r.segments;
      r.blocks.forEach((b, i) => {
        let rt = blocks[i];
        if (rt === undefined) {
          rt = createBlockRuntime({
            engine: options.engine,
            blockId: b.blockId,
            host: options.host,
            catalog: options.catalog,
            ...(options.limits !== undefined ? { limits: options.limits } : {}),
            ...(options.visible !== undefined ? { visible: options.visible } : {}),
          });
          blocks[i] = rt;
          options.onBlock?.(rt, i);
        }
        rt.update(b);
      });
    },
    dispose() {
      for (const b of blocks) b.dispose();
      blocks.length = 0;
    },
  };
}
