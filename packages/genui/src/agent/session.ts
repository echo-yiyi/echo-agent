import { environmentMessage, userMessage, type AgentMessage, type ImageBlock } from "@echo-agent/core";
import type { AgentRuntime, RuntimeTurnResult } from "@echo-agent/core/extension";
import type { UiHostHandlers } from "../runtime/block-runtime.ts";
import { UI_MESSAGE_SOURCE } from "./extension.ts";

/**
 * 壳子一侧把用户操作送回会话（设计 §7.1）：
 *
 * - `send`：开一轮。空闲时 `prompt()`，正在跑时 `followUp()`；消息是 `source: "human"` 的用户消息。
 * - `note`：只进上下文。按块 id 攒着，同一块只留最新一份；下次用户说话（或下次 `send`）时放在用户消息前面一起交给 `prompt()`。
 *
 * 壳子自己的输入框也要走 {@link UiSession.prompt}，攒着的 note 才会跟着用户的话一起进去。
 */
export interface UiSession {
  /** 交给 `createBlockRuntime({ host })` 的宿主实现（send / note / toolResult）。 */
  readonly handlers: Required<Pick<UiHostHandlers, "send" | "note" | "toolResult">>;
  /** 用户在输入框里说话：攒着的 note 在前，用户消息在后，一起开一轮。 */
  prompt(text: string, images?: ImageBlock[]): Promise<RuntimeTurnResult>;
  /** 还没交出去的 note（按块 id）。 */
  pendingNotes(): readonly AgentMessage[];
}

/** note 正文：英文抬头加数据的 JSON。 */
export function noteText(blockId: string, data: unknown): string {
  return `The user interacted with ui block ${blockId}. Its latest state:\n${JSON.stringify(data, null, 2)}`;
}

export function createUiSession(runtime: AgentRuntime): UiSession {
  const notes = new Map<string, AgentMessage>();

  const takeNotes = (): AgentMessage[] => {
    const out = [...notes.values()];
    notes.clear();
    return out;
  };

  const prompt = (text: string, images?: ImageBlock[]): Promise<RuntimeTurnResult> => {
    const pending = takeNotes();
    // 没有攒着的 note：与壳子直接 `prompt(text, images)` 完全一样，不改调用形状。
    if (pending.length === 0) return runtime.prompt(text, images);
    return runtime.prompt([...pending, userMessage(text, "human", images)]);
  };

  return {
    handlers: {
      send(text) {
        if (runtime.acceptsWork) {
          void prompt(text).catch(() => {});
        } else {
          void runtime.followUp(userMessage(text, "human")).catch(() => {});
        }
      },
      note(data, blockId) {
        // 先删后放：Map 按插入序，最新改过的块排最后。
        notes.delete(blockId);
        notes.set(blockId, environmentMessage(noteText(blockId, data), UI_MESSAGE_SOURCE, blockId));
      },
      toolResult(toolCallId) {
        const msgs = runtime.state.messages;
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]!;
          if (m.role === "toolResult" && m.toolCallId === toolCallId) {
            const meta = m.metadata as { structuredContent?: unknown } | null | undefined;
            const structured = meta !== null && typeof meta === "object" ? meta.structuredContent : undefined;
            return structured !== undefined ? { content: m.content, structured } : { content: m.content };
          }
        }
        return null;
      },
    },
    prompt,
    pendingNotes: () => [...notes.values()],
  };
}
