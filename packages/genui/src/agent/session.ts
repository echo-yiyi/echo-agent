import { environmentMessage, userMessage, type AgentMessage, type ImageBlock } from "@echo-agent/core";
import type { AgentRuntime, RuntimeTurnResult } from "@echo-agent/core/extension";
import type { UiHostHandlers } from "../runtime/block-runtime.ts";
import { UI_MESSAGE_SOURCE } from "./extension.ts";

/**
 * 壳子一侧把用户操作送回会话（设计 §7.1）：
 *
 * - `send`：开一轮。空闲时 `prompt()`，正在跑时 `followUp()`；消息是 `source: "human"` 的用户消息。
 * - `note`：只进上下文。按块 id 攒着，同一块只留最新一份；下次用户说话（或下次 `send`）时放在用户消息前面一起交给 `prompt()`。
 * - `tool`：调 agent 的工具（设计 §7.4），经 `AgentRuntime.callTool()`，结果只交回界面。用户点出来的那些和 note 一样攒着告诉模型；
 *   界面自己定时查的不说。
 * - `problem`：操作没能执行、界面没显示出来的原因（设计 §5.5），同样攒着，同一块的同一句只说一次。
 *
 * 壳子自己的输入框也要走 {@link UiSession.prompt}，攒着的这些才会跟着用户的话一起进去。
 */
export interface UiSession {
  /** 交给 `createBlockRuntime({ host })` 的宿主实现（send / note / toolResult / tool / problem）。 */
  readonly handlers: Required<Pick<UiHostHandlers, "send" | "note" | "toolResult" | "tool" | "problem">>;
  /** 用户在输入框里说话：攒着的 note 在前，用户消息在后，一起开一轮。 */
  prompt(text: string, images?: ImageBlock[]): Promise<RuntimeTurnResult>;
  /** 还没交出去的那些：note、用户点出来的工具调用、出错原因（按块 id）。 */
  pendingNotes(): readonly AgentMessage[];
}

/** 工具结果 metadata 里的结构化数据（设计 §7.3 的约定键）。 */
function structuredOf(metadata: unknown): unknown {
  return typeof metadata === "object" && metadata !== null ? (metadata as { structuredContent?: unknown }).structuredContent : undefined;
}

/** note 正文：英文抬头加数据的 JSON。 */
export function noteText(blockId: string, data: unknown): string {
  return `The user interacted with ui block ${blockId}. Its latest state:\n${JSON.stringify(data, null, 2)}`;
}

/** 一块界面攒着没交的东西。 */
interface BlockPending {
  note: string | null;
  calls: string[];
  problems: string[];
}

/** 每块最多留多少条工具调用、多少条出错原因：多了只留最近的。 */
const MAX_CALLS_TOLD = 10;
const MAX_PROBLEMS_TOLD = 5;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

function callsText(blockId: string, calls: readonly string[]): string {
  return `In ui block ${blockId} the user's actions called these tools directly. The results went to the block, not to this conversation:\n${calls.join("\n")}`;
}

function problemsText(blockId: string, problems: readonly string[]): string {
  return `Something in ui block ${blockId} did not work, and the user saw a short notice there:\n${problems.map((p) => `- ${p}`).join("\n")}\nIf the UI still matters for this conversation, write a corrected block in your next answer.`;
}

export function createUiSession(runtime: AgentRuntime): UiSession {
  const pending = new Map<string, BlockPending>();

  /** 取这一块攒着的；先删后放：Map 按插入序，最新动过的块排最后。 */
  const touch = (blockId: string): BlockPending => {
    const p = pending.get(blockId) ?? { note: null, calls: [], problems: [] };
    pending.delete(blockId);
    pending.set(blockId, p);
    return p;
  };

  const pendingMessages = (): AgentMessage[] => {
    const out: AgentMessage[] = [];
    for (const [blockId, p] of pending) {
      const texts = [p.note, p.calls.length > 0 ? callsText(blockId, p.calls) : null, p.problems.length > 0 ? problemsText(blockId, p.problems) : null];
      for (const t of texts) if (t !== null) out.push(environmentMessage(t, UI_MESSAGE_SOURCE, blockId));
    }
    return out;
  };

  const prompt = (text: string, images?: ImageBlock[]): Promise<RuntimeTurnResult> => {
    const messages = pendingMessages();
    pending.clear();
    // 没有攒着的：与壳子直接 `prompt(text, images)` 完全一样，不改调用形状。
    if (messages.length === 0) return runtime.prompt(text, images);
    return runtime.prompt([...messages, userMessage(text, "human", images)]);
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
        touch(blockId).note = noteText(blockId, data);
      },
      async tool(call, blockId) {
        const r = await runtime.callTool({ name: call.name, input: call.input, gesture: call.gesture, ref: blockId });
        if (call.gesture) {
          const p = touch(blockId);
          p.calls.push(`- ${call.name} ${clip(JSON.stringify(call.input ?? {}), 300)} → ${r.isError ? "failed" : "ok"}: ${clip(r.content, 400)}`);
          p.calls = p.calls.slice(-MAX_CALLS_TOLD);
        }
        if (r.isError) throw new Error(r.content);
        const structured = structuredOf(r.metadata);
        return structured !== undefined ? { content: r.content, structured } : { content: r.content };
      },
      problem(message, blockId) {
        const p = touch(blockId);
        const text = clip(message, 400);
        if (!p.problems.includes(text)) p.problems = [...p.problems, text].slice(-MAX_PROBLEMS_TOLD);
      },
      toolResult(toolCallId) {
        const msgs = runtime.state.messages;
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]!;
          if (m.role === "toolResult" && m.toolCallId === toolCallId) {
            const structured = structuredOf(m.metadata);
            return structured !== undefined ? { content: m.content, structured } : { content: m.content };
          }
        }
        return null;
      },
    },
    prompt,
    pendingNotes: pendingMessages,
  };
}
