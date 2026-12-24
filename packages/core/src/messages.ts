// 消息层：我们的账本（AgentMessage）与发出去的电报（ProviderMessage），以及两者之间**唯一**一道翻译。
//
// 三条不变量：
//   ① AgentMessage 是纯数据（JSON-safe）——它会被原样落盘，所以不许挂函数、不许挂类实例。
//   ② 内建只有三种角色：循环自己会产生或消费的才配进内建（产 assistant、消费 user 与 toolResult）。
//      其余一律走 CustomAgentMessages 扩展位。
//   ③ 投影是单向、每轮重算、绝不回写——ProviderMessage 只是临时形态，不存。

import type { AgentError } from "./errors.ts";
import { neutralizeClosingTag } from "./prompt/sanitize.ts";

/* ─────────────────────────── 内容块 ─────────────────────────── */

/** 正文是「干活途中的说明」还是「最终回答」。值照 OpenAI Responses 的 `phase`；Claude 的进度更新记成 `commentary`。 */
export type TextPhase = "commentary" | "final_answer";

/** 不透明回放数据的来源：同 provider + 同 api + 同 model 才带回去（见 `ThinkingBlock.origin`）。 */
export type BlockOrigin = { provider: string; api: string; model: string };

export type TextBlock = {
  type: "text";
  text: string;
  /**
   * 厂商给的标记，方言原样记下。**缺席 = 厂商没给**，不代表是哪一种：Chat Completions 各家都不给，Echo 也不推断
   * （docs/decisions/implemented/2026-12-24-commentary-phase.md）。
   */
  phase?: TextPhase;
  /**
   * 只有 Claude 的进度说明带这两样：它在线上是一个带签名的 thinking 块，带回同一个模型时要还原成原样。
   * 含义与 `ThinkingBlock` 的同名字段相同。
   */
  signature?: string;
  origin?: BlockOrigin;
};
export type ImageBlock = { type: "image"; mimeType: string; data: string };
export type ToolUseBlock = { type: "tool_use"; id: string; name: string; input: unknown };

/**
 * 模型的思考。**它进 content，不只是观测事件**（2026-08-28 订正——原来的取舍是「thinking 不进 convo」，
 * 那条对单轮成立、对**多轮工具循环不成立**）。
 *
 * 为什么必须落进消息：开了 preserved thinking 的 provider（Z.AI Coding Plan、MiniMax M2.x、
 * DeepSeek reasoner 一类）要求工具结果回来时**原样带回上一轮的 reasoning**，否则这一轮的
 * tool loop 在服务端就不闭合。丢掉它等于「能想但不能一边想一边用工具」——
 * 而这正是 agent 最核心的那条路径。
 *
 * `signature` 是 **provider 不透明的回放数据**：OpenAI 兼容侧记的是这段思考来自哪个字段
 * （`reasoning_content` / `reasoning` / `reasoning_text`——各家不统一），回传时原样写回同一个字段。
 * 别在这里解释它的语义，也别跨 provider 复用——它只对发它的那家有意义。
 * （形状对齐 pi 的 `ThinkingContent`：`thinking` + `thinkingSignature` + `redacted`。）
 *
 * `origin` 是**回放边界的判据**（2026-08-31 review P1）：不透明数据只对**同 provider + 同 api +
 * 同 model** 有意义，回放给别家轻则被拒（实测：DeepSeek/GLM 的历史切到 gpt-4.1，请求仍带着
 * `reasoning_content`），重则违反签名不得跨家使用的契约。
 *
 * **为什么标在块上而不是消息上**：pi 是拿 `AssistantMessage` 的 `provider/api/model` 三元组比
 * （`transform-messages.ts`），而本仓的投影**有意剥掉** `AssistantMessage.model`
 * （不变量③：ProviderMessage 是临时形态，不带账本字段）。要么破那条不变量，
 * 要么让来源跟着不透明数据一起走——选后者：**谁不透明，谁自己带身份**。
 */
export type ThinkingBlock = {
  type: "thinking";
  thinking: string;
  signature?: string;
  /** 被安全过滤器抹掉的思考：正文没有，但 `signature` 仍要原样带回，否则多轮续不上。 */
  redacted?: boolean;
  /** 这段思考是谁产的。缺省（老会话、或方言没标）时按**跨源**处理——保守，不冒回放的险。 */
  origin?: BlockOrigin;
};

/** AgentMessage 里能出现的块。tool_result **不在**这里——它在 v2 里是一等消息角色。 */
export type ContentBlock = TextBlock | ThinkingBlock | ImageBlock | ToolUseBlock;

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  /**
   * 输入里由 prompt 缓存命中的那部分（≤ inputTokens）。**provider 没报就没有这个字段**——
   * 不填 0 冒充报了账，与 `usage: null` 同一条纪律。OpenAI 系报在
   * `prompt_tokens_details.cached_tokens`，DeepSeek 报在 `prompt_cache_hit_tokens`。
   */
  cachedInputTokens?: number;
};

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "aborted" | "error";

/* ─────────────────────── 三个内建变体 ─────────────────────── */

export type UserMessage = {
  role: "user";
  /**
   * 谁放进来的。**这个字段修的是「harness 插话伪装成用户说的」**：
   * 恢复轻推、steer、「请继续」在 v1 里全是裸 user 消息，历史里无从分辨谁开的口。
   */
  source: "human" | "steer" | "harness";
  content: ContentBlock[];
  /**
   * 这条输入的身份（2026-11-05）：prompt / steer / followUp 收下的那一刻由 Agent 发，随消息入账落盘。
   * 观测靠它把「这句话」与它引出的那一轮、那一轮里的工具调用对上（`turn_started.inputs`）；
   * 没走到 transcript 的（交还、被 hook 拦下）也按它报。harness 自己插的话没有。不出门（投影时剥掉）。
   */
  inputId?: string;
};

export type AssistantMessage = {
  role: "assistant";
  /** 失败轮里这就是「已经流出来的 partial」——不丢弃。 */
  content: ContentBlock[];
  stopReason: StopReason;
  /** 仅 stopReason === "error" 时在。 */
  error?: AgentError;
  /** 本轮的账。null = provider 没报（≠ 零花费，这个区分是诚实位）。 */
  usage: Usage | null;
  /** 哪个模型说的（provider id / model id），用于多模型会话的回溯。 */
  model?: { provider: string; id: string };
};

export type ToolResultMessage = {
  /**
   * 一等角色。**修的是「工具结果伪装成 user 消息」**：v1 里它是 user 消息里的一个块，
   * transcript 中「工具说的」与「人说的」分不开。出门时再包回线上形状（见 convertToLlm）。
   */
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
  images?: ImageBlock[];
  /** 只观测，**永不进模型**（铁律，继承自 v1 工具层）。 */
  metadata: Record<string, unknown> | null;
};

/**
 * 环境消息：**不是人说的、不是模型说的、也不是工具结果**——是外面发生了一件事。
 * 后台任务结束、定时到点、webhook 进来，都是它。
 *
 * 为什么它够格进内建（判据是「循环自己会产生或消费的角色」）：**循环会消费它**
 * ——inbox 攒的就是它，消费时它进对话、要被投影。
 * 为什么不塞进 `UserMessage.source`：「人说的」与「外面发生的」是两类事实，
 * role 才是第一判别符；塞进 user 只能靠 source 字段去猜，UI 与评测都得多绕一道。
 */
export type EnvironmentMessage = {
  role: "environment";
  /** 谁发生的。**开放字符串**——上层可以有自己的来源，不必改 core。 */
  source: string;
  content: ContentBlock[];
  /** 关联物（后台任务 id 之类）。UI 用它把消息挂回来源。 */
  ref?: string;
  /**
   * 这一条在**回复**哪一条（2026-09-16，会话回信）：填被回复那条的 `ref`。
   * 与 `source` / `ref` 一样**不出门**——模型看不到它，它只给账本匹配用：`session_send` 的 `wait`
   * 靠它从自己的 inbox 里认出那封回信（`Agent.watchInbox`）。可选：绝大多数环境消息不是回信。
   */
  replyTo?: string;
  /**
   * 这条消息报告的那件事是哪次工具调用起的（2026-11-17）：后台任务的回执与收尾通知带上它。
   * 与 `ref` 一样**不出门**，给 UI、观测与宿主把这条消息挂回发起它的那次执行。
   */
  startedBy?: ToolCallRef;
};

/**
 * 一次工具调用在哪（2026-11-17）：它所在的 run 与它的 `toolCallId`，与观测里那个 run 的记录对得上。
 * 子循环（子 agent、提取）里的调用，`runId` 是子循环自己的 run。
 */
export type ToolCallRef = Readonly<{
  runId: string;
  toolCallId: string;
  /**
   * 这次调用所在的 turn（2026-12-09，可选）：给了，观测就拼得出那次 `tool.execute` 的 span id，后台任务的
   * 「由谁引起」能指到那次调用本身，而不只是那个 run。工具里起任务时从 `ctx.turnId` 填。
   */
  turnId?: string;
}>;

/** 内核认识的四种，闭合。 */
export type Message = UserMessage | AssistantMessage | ToolResultMessage | EnvironmentMessage;

/**
 * 扩展位：上层 agent 用 declaration merging 往里填自己的消息种类。
 *
 * 跨包写法（仓库外的上层 agent 必须这么写）：
 * ```ts
 * declare module "@echo-agent/core" {
 *   interface CustomAgentMessages {
 *     planNote: { role: "planNote"; text: string };
 *   }
 * }
 * ```
 * 相对路径式 augment 只在同包编译内有效，示例一律教包说明符。
 */
export interface CustomAgentMessages {}

/** 信封只有 at（入账时盖章，一切变体生效）；id 与树位置归 session 账本，不在消息上。 */
export type AgentMessage = { readonly at: number } & (
  | Message
  | CustomAgentMessages[keyof CustomAgentMessages]
);

/* ───────────────────────── 构造器 ───────────────────────── */

export function userMessage(
  text: string,
  source: UserMessage["source"] = "human",
  images?: ImageBlock[],
  at: number = Date.now(),
): AgentMessage {
  const content: ContentBlock[] = [{ type: "text", text }];
  if (images !== undefined) content.push(...images);
  return { role: "user", source, content, at };
}

export function assistantMessage(
  content: ContentBlock[],
  stopReason: StopReason,
  usage: Usage | null = null,
  at: number = Date.now(),
): AgentMessage {
  return { role: "assistant", content, stopReason, usage, at };
}

export function environmentMessage(
  text: string,
  source: string,
  ref?: string,
  at: number = Date.now(),
): AgentMessage {
  const m: EnvironmentMessage & { at: number } = {
    role: "environment",
    source,
    content: [{ type: "text", text }],
    at,
  };
  if (ref !== undefined) m.ref = ref;
  return m;
}

export function toolResultMessage(
  toolCallId: string,
  toolName: string,
  content: string,
  isError: boolean,
  metadata: Record<string, unknown> | null = null,
  images?: ImageBlock[],
  at: number = Date.now(),
): AgentMessage {
  const m: ToolResultMessage & { at: number } = {
    role: "toolResult",
    toolCallId,
    toolName,
    content,
    isError,
    metadata,
    at,
  };
  if (images !== undefined && images.length > 0) m.images = images;
  return m;
}

/* ───────────────────────── 读取助手 ───────────────────────── */

/**
 * 一条消息的整段正文，给人看的：中途说明也在内，它与后面的正文之间隔一个空行——它们是两段话，直接相接会粘成一句，
 * 后面若以代码围栏开头还会因为不在行首而认不出来。其余相邻的正文块直接相接：那可能是同一句话被思考打断成了两块。
 */
export function textFromMessage(m: AgentMessage | AssistantMessage): string {
  let out = "";
  let afterCommentary = false;
  for (const b of textBlocksOf(m)) {
    if (b.text === "") continue;
    if (afterCommentary) out += "\n\n";
    out += b.text;
    afterCommentary = b.phase === "commentary";
  }
  return out;
}

/**
 * 去掉标了 `commentary` 的块，剩下的正文；一段都不剩就是 `""`（模型只说了进度就停了）。
 * 没有标记的家返回整段正文。**不等于「最终回答」**：没标记的正文是不是最终回答，Echo 不知道。
 */
export function textWithoutCommentary(m: AgentMessage | AssistantMessage): string {
  return textBlocksOf(m)
    .filter((b) => b.phase !== "commentary")
    .map((b) => b.text)
    .join("");
}

function textBlocksOf(m: AgentMessage | AssistantMessage): TextBlock[] {
  if (!("content" in m) || !Array.isArray(m.content)) return [];
  return (m.content as ContentBlock[]).filter((b): b is TextBlock => b.type === "text");
}

export function toolUsesFromMessage(m: AgentMessage): ToolUseBlock[] {
  if (m.role !== "assistant") return [];
  return m.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
}

export function isAssistant(m: AgentMessage): m is AssistantMessage & { at: number } {
  return m.role === "assistant";
}

/* ─────────────────── 线上形状（发给模型的电报） ─────────────────── */

export type ProviderToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error: boolean;
  images?: ImageBlock[];
};

/**
 * 线上块。**thinking 在这里**：assistant 的思考要原样出门（各家怎么写回自己的字段，由方言决定）。
 * 上一版不含它，于是 preserved thinking 的多轮 tool loop 在服务端不闭合。
 */
export type ProviderBlock = TextBlock | ThinkingBlock | ImageBlock | ToolUseBlock | ProviderToolResultBlock;

/** 线上协议只有两个角色；工具结果作为块寄生在 user 消息里。 */
export type ProviderMessage =
  | { role: "user"; content: ProviderBlock[] }
  | { role: "assistant"; content: ProviderBlock[] };

export type ToolSchema = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

/** 一次模型调用的完整输入。**算出来的，不存**（原则 4：context 是投影）。 */
export type Context = {
  systemPrompt: string | null;
  messages: ProviderMessage[];
  tools: ToolSchema[];
};

/* ─────────────────── 投影：AgentMessage → ProviderMessage ─────────────────── */

export type ConvertToLlm = (messages: AgentMessage[]) => ProviderMessage[] | Promise<ProviderMessage[]>;

/**
 * 缺省投影。上层可整体替换（`Agent.convertToLlm`）——它是**唯一**的投影真源，
 * 不再有第二张 projections 表。
 *
 * 契约：**绝不抛**。抛出会打断循环且不产出正常事件序列；认不出的消息种类一律**隐形**
 * （只进 transcript 与 session，不进模型），这是安全缺省——下游忘了处理，
 * 坏结果只是模型看不见那条，而不是模型输入被污染。
 */
export const defaultConvertToLlm: ConvertToLlm = (messages) => {
  const out: ProviderMessage[] = [];
  for (const m of messages) {
    const p = projectOne(m);
    if (p !== null) out.push(p);
  }
  return mergeAdjacentToolResults(healOrphanToolUses(out));
};

function projectOne(m: AgentMessage): ProviderMessage | null {
  switch (m.role) {
    case "user":
      // 剥壳：at、source、inputId 不出门
      return { role: "user", content: [...m.content] };

    case "assistant": {
      // 剥壳：at、stopReason、error、usage、model 不出门。
      // 失败 attempt 的定稿（stopReason=error）与中止的半截回复（stopReason=aborted）留在 transcript 当事实，
      // 但**不是模型说完的话**，不当上文送回去
      // （docs/decisions/implemented/2026-09-05-failed-attempt-in-transcript.md，2026-09-07 修订把范围从 error 扩到 error | aborted）。
      // 丢在 healOrphanToolUses **之前**：被丢的消息压根不登记 tool_use，也就不会被补上工具结果——
      // 否则等于给一句没说完的话补齐工具结果再当上文。
      if (m.stopReason === "error" || m.stopReason === "aborted") return null;
      // 空 content 的 assistant 消息是协议违规 → 整条隐形。
      if (m.content.length === 0) return null;
      return { role: "assistant", content: [...m.content] };
    }

    case "toolResult": {
      // 出门时包回线上形状：user 角色携 tool_result 块。metadata 永不出门。
      const block: ProviderToolResultBlock = {
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
        is_error: m.isError,
      };
      if (m.images !== undefined && m.images.length > 0) block.images = m.images;
      return { role: "user", content: [block] };
    }

    case "environment":
      // 模型只认三种角色，所以它出门时变成一条 user 消息——**包在来源标签里**（`markEnvironment`）。
      // 剥壳：at、ref、replyTo、startedBy 不出门（那些是给 UI 与账本的）；source 只以标签属性的形式出门。
      return { role: "user", content: markEnvironment(m.source, m.content) };

    default:
      return null; // 自定义种类：缺省隐形
  }
}

/**
 * 环境消息出门时的定界标签（2026-11-15）。它投成一条 user 消息，不包的话模型分不出「人说的」与「外面发生的」——
 * 别的会话的来信、到点的提醒、后台任务的输出都会读成用户本人的话。纪律段（`@echo-agent/base` 的 conduct）
 * 按这个标签名讲「标签里的不是用户的话」，所以导出、由那边引用，不各写一份。
 */
export const ENVIRONMENT_TAG = "environment";

/**
 * 一条环境消息的出门形状：`<environment source="…">` 正文 `</environment>`。正文里冒充闭合标签的字样被中和
 * （`neutralizeClosingTag`）——模型读到的闭合标签只可能是这里写的，外来内容提前收不了尾、冒充不了标签外的用户。
 * 确定性：同一条消息每次投出来字节相同（缓存前缀不变）。`source` 是代码里的常量，仍只留安全字符，免得属性被拆开。
 */
function markEnvironment(source: string, content: readonly ContentBlock[]): ContentBlock[] {
  const open = `<${ENVIRONMENT_TAG} source="${source.replace(/[^A-Za-z0-9:._-]/g, "_")}">`;
  const close = `</${ENVIRONMENT_TAG}>`;
  const body = content.map((b) => (b.type === "text" ? { ...b, text: neutralizeClosingTag(b.text, ENVIRONMENT_TAG) } : b));
  const only = body.length === 1 ? body[0] : undefined;
  if (only?.type === "text") return [{ type: "text", text: `${open}\n${only.text}\n${close}` }];
  return [{ type: "text", text: open }, ...body, { type: "text", text: close }];
}

/**
 * 落单 `tool_use` 的补齐正文。**只说账本知道的**：没有结果入账，不等于没跑过——批中途被中止时没轮到的确实没跑，
 * 但同批别的调用违约时，跑完了、副作用发生了、结果却没交出来的也落在这里。说「从没执行」会让模型放心重跑有副作用的工具。
 * 不导出：`index.ts` 是 `export * from "./messages.ts"`，导出就等于进公共面，而它今天没有仓外消费者。
 */
const NO_TOOL_RESULT = "No result was recorded for this tool call; it may or may not have run.";

/**
 * 给没有配对结果的 `tool_use` 补一条 error `tool_result`
 * （docs/decisions/implemented/2026-09-07-orphan-tool-use.md，选项 B；2026-11-05 起退为兜底）。
 *
 * **它现在是兜底**：没启动的调用（run 停了、被中断、插话改了方向）由 `run-turn.ts` 当场入账一条「没执行」的结果
 * （`NOT_EXECUTED`，2026-11-05，docs/decisions/implemented/2026-11-05-input-lifecycle.md）——系统决定不跑它，
 * 这件事本身就发生了，该进账本。这里补的只剩账本里真没有的：同批别的调用违约、它跑完了却没交出结果（所以说「可能跑过」），
 * 进程在一批工具中途崩掉，或那之前写下的老会话。
 * 带着这样一份 transcript 续跑，OpenAI 兼容端点会拒收：`tool_calls` 里的每个 id 都必须有对应的 `tool` 消息。
 *
 * **补的东西不进账本**：账本里没有，就说明那件事没被记下来过；送模前的形状归投影（与
 * [失败 attempt 留 transcript、投影时丢](docs/decisions/implemented/2026-09-05-failed-attempt-in-transcript.md) 同一口径）。
 *
 * **补在哪个位置**：紧跟在那批已有结果之后、下一条 assistant 或真正的 user 消息之前。
 * 补出来的是一条 tool-result-only 的 user 消息，`mergeAdjacentToolResults` 随后把它并进同一条里。
 *
 * `stopReason` 是 `error` / `aborted` 的 assistant 消息在 `projectOne` 里已经整条隐形，所以它的 `tool_use`
 * 压根不会进到这里来登记——与 pi 的「错误 / 中止的 assistant 消息不登记 pending」同一个效果。
 */
function healOrphanToolUses(msgs: ProviderMessage[]): ProviderMessage[] {
  const out: ProviderMessage[] = [];
  /** 上一条 assistant 里还没拿到结果的 tool_use id，按出现顺序。 */
  let pending: string[] = [];
  const flush = (): void => {
    if (pending.length === 0) return;
    out.push({
      role: "user",
      content: pending.map((id) => ({ type: "tool_result", tool_use_id: id, content: NO_TOOL_RESULT, is_error: true })),
    });
    pending = [];
  };

  for (const m of msgs) {
    if (m.role === "assistant") {
      flush(); // 上一条 assistant 的欠账在下一条 assistant 之前结清
      pending = m.content.filter((b): b is ToolUseBlock => b.type === "tool_use").map((b) => b.id);
      out.push(m);
      continue;
    }
    if (isToolResultOnly(m)) {
      const done = new Set(m.content.map((b) => (b as ProviderToolResultBlock).tool_use_id));
      pending = pending.filter((id) => !done.has(id));
      out.push(m);
      continue;
    }
    // 真正的 user / environment 消息：工具阶段到此为止，欠账在它**之前**结清
    flush();
    out.push(m);
  }
  flush(); // 会话末尾还欠着的（最常见的一种：abort 之后就没有下一条了）
  return out;
}

/**
 * 线上协议要求：一批工具的全部 tool_result 必须在**同一条** user 消息里、
 * 紧跟带 tool_use 的 assistant 消息之后。transcript 里它们是逐条的 ToolResultMessage，
 * 投影时把相邻的合并回一条。
 */
function mergeAdjacentToolResults(msgs: ProviderMessage[]): ProviderMessage[] {
  const out: ProviderMessage[] = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (prev !== undefined && isToolResultOnly(prev) && isToolResultOnly(m)) {
      prev.content.push(...m.content);
      continue;
    }
    out.push({ role: m.role, content: [...m.content] } as ProviderMessage);
  }
  return out;
}

function isToolResultOnly(m: ProviderMessage): boolean {
  return m.role === "user" && m.content.length > 0 && m.content.every((b) => b.type === "tool_result");
}
