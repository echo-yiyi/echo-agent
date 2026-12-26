// OpenAI Responses 方言：`POST {baseUrl}/responses` 的 SSE。
//
// 第三个方言。为的是 OpenAI 的推理模型能**一边想一边用工具**：Chat Completions 上带工具时 GPT-5.x 的 `reasoning_effort`
// 只许 `none`（见 `openai.ts` 的 `openaiProvider`），Responses 没有这条限制。
// fetch 直写，**零依赖**；`fetchFn` 可注入（测试喂假的 SSE，不碰网络）。与另两个方言同一套纪律（DO / DON'T 见 dialect.ts 头注）：
// 只做翻译，不重试、不累积观测 partial、不编造 usage，预期失败编码成 `error` 事件；`done.message` 是定稿权威，所以这里自己攒最终消息。
// 空闲计时、SSE 行读取、HTTP 状态与抛错的归类、思考块的同源判据、参数解析用的是 `openai.ts` 里那一份。
//
// **与 `openai.ts` 互相引用**：这里用它的公用件，它的 `openaiProvider` 装这个方言。两边模块顶层都不碰对方的 const / class
// （只在函数体里用），所以谁先被加载都一样——往顶层加引用对方的常量之前先想清楚这一点。
//
// 这家与 Chat Completions 不同的地方，都在本文件里：
//   · 请求不是消息数组，是**条目**（item）的序列：消息、`reasoning`、`function_call`、`function_call_output` 平铺在 `input` 里。
//   · 不存服务端状态（`store: false`），每轮把整段历史重发一遍（本仓一贯的做法）；推理条目要带回去才续得上，
//     它的密文（`encrypted_content`）存在 `ThinkingBlock.signature` 里（见 `reasoningSignature`）。
//   · 没有 finish_reason：收尾看终结事件（`response.completed` / `response.incomplete` / `response.failed`，见 `Turn.feed`）。
//
// 线上形状的依据：OpenAI 官方文档（developers.openai.com：Responses 的 create 与 streaming events 参考、function calling、
// reasoning 指南、各模型页），2026-12 的版本；2026-12-08 用真 key 跑过一轮，验过的与没验到的见决策记录
// 2026-12-07-openai-responses-dialect 的「真 key 实测」。实测与文档不符的两处已按实测改：流里 `error` 事件的字段位置、`call_id` 的 64 字符上限。

import { agentError, errText, type AgentError } from "../errors.ts";
import type { ProviderEvent } from "../events.ts";
import type {
  AssistantMessage,
  ContentBlock,
  Context,
  ImageBlock,
  ProviderBlock,
  ProviderMessage,
  ProviderToolResultBlock,
  StopReason,
  TextPhase,
  Usage,
} from "../messages.ts";
import { notifyPayload, notifyResponse, toRequestJson, type Dialect } from "./dialect.ts";
import {
  IdleWatch,
  STREAM_IDLE_TIMEOUT_MS,
  classifyHttp,
  classifyStreamError,
  classifyThrown,
  isAbort,
  isSameOrigin,
  parseArgs,
  sseLines,
  toolCallId,
} from "./openai.ts";
import type { Model, StreamOptions, ThinkingLevel } from "./types.ts";

/** 本方言的 id：`Model.api` 写它，这个模型的请求就由 `openaiResponsesDialect` 翻译。 */
export const OPENAI_RESPONSES_API = "openai-responses";

/**
 * 有思考通道的模型缺省发的 `reasoning`：只要摘要（`auto` = 这个模型最详细的那档）。不带它，推理条目回来时没有可读的字，
 * 壳上就是一段没字的停顿。深度（`effort`）由目录的档位表发——**档位表的每一档要自己带上 `summary`**：
 * 合并是浅的（缺省 < 档位 < `params`，与另两个方言同一个顺序），档位那一项会把这里的 `reasoning` 整个换掉。
 */
const REASONING_DEFAULT = Object.freeze({ summary: "auto" });

/**
 * 要推理条目带上密文。`store: false` 时服务端不留推理，下一轮只能靠这段密文续上。
 * 官方现在说无状态时缺省就带、这个值只为兼容才收；仍然发，因为它在各版本与兼容网关上都是被认的写法。
 */
const INCLUDE_ENCRYPTED_REASONING = Object.freeze(["reasoning.encrypted_content"]);

/** 不收图的模型上，一张用户贴图换成的那句话（模型面，英文；与另两个方言同一句）。 */
const USER_IMAGE_OMITTED = "[image omitted: model does not accept image input]";

/** 失败的工具结果在正文前加的标记：这家的 `function_call_output` 没有 is_error 位（模型面，英文；与 OpenAI 兼容方言同一句）。 */
const TOOL_FAILED_MARK = "[tool execution failed]";

/** `response.failed` 里明说「过不了审核」的错误码（官方 Response.error.code 的取值）；其余码按流里错误的同一套规则归类。 */
const POLICY_ERROR_CODES: ReadonlySet<string> = new Set(["bio_policy", "misalignment_policy_violation"]);

/** `openaiResponsesDialect` 的选项：端点在哪、方言 id 叫什么、用哪个 fetch。 */
export type OpenAiResponsesDialectOptions = {
  /** 形如 `https://api.openai.com/v1`（不带 `/responses`；与 OpenAI 兼容方言同一个 baseUrl）。 */
  baseUrl: string;
  /** 方言 id，缺省 "openai-responses"。 */
  api?: string;
  /** 测试注入：喂一段假 SSE，零网络。 */
  fetchFn?: typeof fetch;
};

/* ═══════════════════ 方言 ═══════════════════ */

/**
 * OpenAI Responses 方言：把 `Context` 发成 `POST /responses`（流式、`store: false`），把 SSE 翻成 `ProviderEvent`。
 * 过 `createProviderStreams` 变成 `ProviderStreams`；内建的 `openaiProvider()` 把 GPT-5.6 三款交给它。
 * 2026-12-08 用真 key 跑过一轮（文件头同一句）。
 */
export function openaiResponsesDialect(opts: OpenAiResponsesDialectOptions): Dialect {
  const doFetch = opts.fetchFn ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/responses`;

  return {
    api: opts.api ?? OPENAI_RESPONSES_API,

    async *request(model: Model, context: Context, options?: StreamOptions): AsyncIterable<ProviderEvent> {
      // 请求体在 fetch 之前成形：构造失败是本地的确定性错误，不是传输故障——不可重试
      let request: Record<string, unknown>;
      let body: string;
      try {
        request = buildRequest(model, context, options?.thinkingLevel);
        body = toRequestJson(request);
      } catch (e) {
        yield { type: "error", error: agentError("provider", "internal", `构造请求体失败：${errText(e)}`, false) };
        return;
      }
      notifyPayload(options, request);

      const idle = new IdleWatch(STREAM_IDLE_TIMEOUT_MS, options?.signal);
      let res: Response;
      try {
        res = await idle.wait(
          doFetch(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(options?.apiKey !== undefined ? { authorization: `Bearer ${options.apiKey}` } : {}),
              ...options?.headers,
            },
            body,
            signal: idle.signal,
          }),
        );
      } catch (e) {
        yield { type: "error", error: classifyThrown(e, options?.signal, idle) };
        return;
      }

      notifyResponse(options, res);
      if (!res.ok) {
        yield { type: "error", error: await classifyHttp(res) };
        return;
      }
      if (res.body === null) {
        yield { type: "error", error: agentError("provider", "protocol", "响应没有 body(不是流)", false) };
        return;
      }

      yield { type: "start" };
      const turn = new Turn(model);

      try {
        for await (const data of sseLines(res.body, idle)) {
          // 这家不发 `[DONE]`；兼容网关发了就当流结束，有没有终结事件由下面那道判据管
          if (data === "[DONE]") break;
          let event: StreamEvent;
          try {
            event = JSON.parse(data) as StreamEvent;
          } catch {
            yield { type: "warning", code: "bad_chunk", message: `不可解析的 SSE 段(已跳过):${data.slice(0, 120)}` };
            continue;
          }
          // 流开始之后的故障是流里的事件，HTTP 状态已经是 200 了：`error` 是传输层的，`response.failed` 是这次生成失败
          if (event.type === "error") {
            yield { type: "error", error: classifyErrorEvent(event) };
            return;
          }
          if (event.type === "response.failed") {
            yield { type: "error", error: classifyFailed(event.response) };
            return;
          }
          yield* turn.feed(event);
          if (turn.finished) break;
        }
      } catch (e) {
        yield { type: "error", error: classifyThrown(e, options?.signal, idle) };
        return;
      }

      // 连接干净关掉不等于回复完整：没见到终结事件，就是流在半路断了。
      // 当成 done 会把半截回复按 end_turn 提交；与读流抛错同属传输故障，按 network 可重试。
      if (!turn.finished) {
        yield { type: "error", error: agentError("provider", "network", "流在终结事件之前断开：没有 response.completed，也没有 response.incomplete") };
        return;
      }

      yield* turn.finish();
    },

    classifyError: (e) => (isAbort(e) || e instanceof TypeError ? classifyThrown(e) : null),
  };
}

/* ─────────────── 请求体：Context → /responses ─────────────── */

type WireItem = Record<string, unknown>;

function buildRequest(model: Model, context: Context, thinkingLevel?: ThinkingLevel): Record<string, unknown> {
  const base: Record<string, unknown> = { model: model.id, stream: true, store: false };
  if (model.capabilities?.reasoning === true) {
    base.reasoning = REASONING_DEFAULT;
    base.include = INCLUDE_ENCRYPTED_REASONING;
  }
  // 输出上限（含推理 token）：与另两个方言一样发目录里的数；目录没给就不发，由服务端按模型的上限
  if (model.capabilities?.maxOutputTokens !== undefined) base.max_output_tokens = model.capabilities.maxOutputTokens;
  // 档位 → 参数：缺省 < 档位 < `params`，浅合并（见 `REASONING_DEFAULT`）
  const levelParams = thinkingLevel === undefined ? undefined : model.thinkingLevelMap?.[thinkingLevel];
  const body: Record<string, unknown> = { ...base, ...(levelParams ?? {}), ...model.params };

  if (context.systemPrompt !== null && context.systemPrompt !== "") body.instructions = context.systemPrompt;
  if (context.tools.length > 0) {
    // `strict: false` 要显式写：不写的话这家会试着把 schema 规整成严格模式（所有字段必填、不许多余字段），
    // 本仓的工具 schema 有可选参数，规整之后模型被迫给每个参数都填值。
    body.tools = context.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.input_schema, strict: false }));
  }
  body.input = convertInput(context.messages, model);
  return body;
}

function imageUrl(img: ImageBlock): string {
  return `data:${img.mimeType};base64,${img.data}`;
}

function convertInput(messages: readonly ProviderMessage[], model: Model): WireItem[] {
  const vision = model.capabilities?.vision === true;
  const out: WireItem[] = [];
  for (const m of messages) out.push(...(m.role === "assistant" ? assistantItems(m.content, model) : userItems(m.content, vision)));
  return out;
}

/**
 * assistant 的一条消息 → 按块的原顺序平铺成条目：思考 → `reasoning`，正文 → 一条 assistant 消息，工具调用 → `function_call`。
 * 官方要求带回的条目保持原来的顺序，块的顺序就是流里条目的顺序（`Turn` 按 output_index 依次收口）。
 */
function assistantItems(blocks: readonly ProviderBlock[], model: Model): WireItem[] {
  const out: WireItem[] = [];
  // 最后一个正文或工具调用之后的位置：推理条目要跟着它引出的东西一起回去，排在它们后面的不带（见下）
  let lastSpoken = -1;
  for (const b of blocks) {
    if (b.type === "text") {
      if (b.text === "") continue;
      // `phase` 原样带回：官方要求手动重放历史时保留它，丢了模型会把开场白当成已经给过的最终回答
      out.push({ role: "assistant", content: b.text, ...(b.phase !== undefined ? { phase: b.phase } : {}) });
      lastSpoken = out.length;
    } else if (b.type === "tool_use") {
      // `id` 存的就是 `call_id`（别家的 id 过 `toolCallId` 收成这家认的样子）。条目自己的 `fc_…` id 不存也不发：不发 id 时服务端不拿它去配对推理条目
      out.push({ type: "function_call", call_id: toolCallId(b.id), name: b.name, arguments: toRequestJson(b.input ?? {}) });
      lastSpoken = out.length;
    } else if (b.type === "thinking") {
      // 回放要两个条件：同源（三元组全等，没有 origin 的老会话按跨源）、签名是本方言存下的推理条目。
      // 别家的思考既没有这家的密文，也不该当成这家说过的话；半截的（流断在推理中间，没有签名）带回去会被拒。不可回放就丢掉，不并进正文。
      if (!isSameOrigin(b.origin, model)) continue;
      const item = replayableReasoning(b.signature);
      if (item !== null) out.push(item);
    }
  }
  // 推断（官方文档没有明说）：推理条目后面跟着的不是它引出的东西时，服务端可能拒收整个请求——而这条消息留在 transcript 里，之后每次都带着它。
  // 只剩思考的整条（模型只出了推理就被截断）一个都不带，正文与工具调用之后的推理也不带——与另两个方言「思考挂在有内容的消息上带回去」同一取舍。
  return out.slice(0, Math.max(lastSpoken, 0));
}

/** 存下的签名能不能当推理条目带回去：是本方言 `reasoningSignature` 写的那种 JSON 才算。 */
function replayableReasoning(signature: string | undefined): WireItem | null {
  if (signature === undefined || signature === "") return null;
  try {
    const parsed: unknown = JSON.parse(signature);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const item = parsed as WireItem;
    return item.type === "reasoning" && typeof item.id === "string" && typeof item.encrypted_content === "string" ? item : null;
  } catch {
    return null;
  }
}

function userItems(blocks: readonly ProviderBlock[], vision: boolean): WireItem[] {
  const out: WireItem[] = [];
  const parts: WireItem[] = [];
  for (const b of blocks) {
    if (b.type === "tool_result") {
      out.push({ type: "function_call_output", call_id: toolCallId(b.tool_use_id), output: toolOutput(b, vision) });
    } else if (b.type === "text") {
      if (b.text !== "") parts.push({ type: "input_text", text: b.text });
    } else if (b.type === "image") {
      // **目录说这款不收图，图就省掉、换一句话告诉模型，不抛**（理由见 OpenAI 兼容方言同一处：图已经入账，抛一次就每次都抛）
      parts.push(vision ? { type: "input_image", image_url: imageUrl(b) } : { type: "input_text", text: USER_IMAGE_OMITTED });
    }
  }
  // 工具结果在前、其余合成一条 user 消息（与 OpenAI 兼容方言同一个排法）；什么都没有就不发
  if (parts.length > 0) out.push({ role: "user", content: parts });
  return out;
}

/** 工具结果的 `output`：没有图是一个字符串；带图且模型收图时是 `input_text` + `input_image` 的数组（官方：output 可以是图或文件的数组）。 */
function toolOutput(b: ProviderToolResultBlock, vision: boolean): string | WireItem[] {
  const text = b.is_error ? `${TOOL_FAILED_MARK}\n${b.content}` : b.content;
  const images = b.images ?? [];
  if (images.length === 0) return text;
  if (!vision) {
    const note = `[${images.length} image${images.length === 1 ? "" : "s"} returned by this tool call omitted: model does not accept image input]`;
    return text === "" ? note : `${text}\n${note}`;
  }
  return [...(text === "" ? [] : [{ type: "input_text", text }]), ...images.map((img) => ({ type: "input_image", image_url: imageUrl(img) }))];
}

/* ─────────────── 响应流：SSE 事件 → ProviderEvent（块三拍） ─────────────── */

type WireOutputItem = {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  summary?: { type?: string; text?: string }[] | null;
  encrypted_content?: string | null;
  content?: { type?: string; text?: string; refusal?: string }[] | null;
  /** 消息条目才有：中途说明还是最终回答（见 `phaseOf`）。 */
  phase?: string | null;
};

type WireUsage = {
  /** 整个输入，**已经含**缓存命中的那部分。 */
  input_tokens?: number | null;
  output_tokens?: number | null;
  input_tokens_details?: { cached_tokens?: number | null } | null;
};

type WireResponse = {
  status?: string | null;
  error?: { code?: string | null; message?: string | null } | null;
  incomplete_details?: { reason?: string | null } | null;
  usage?: WireUsage | null;
};

type StreamEvent = {
  type?: string;
  output_index?: number;
  summary_index?: number;
  item?: WireOutputItem;
  delta?: string;
  arguments?: string;
  response?: WireResponse | null;
  /** `error` 事件：实测（2026-12-08）字段包在 `error` 里；参考文档写在顶层（`code` / `message`）。两种都认，见 `classifyErrorEvent`。 */
  error?: WireError | null;
  code?: string | null;
  message?: string | null;
};

type WireError = { type?: string | null; code?: string | null; message?: string | null };

type OpenBlock =
  /** `phase` 是目前知道的标记，`announced` 是 `text_start` 上带出去的那个：收口时两者不同就在 `text_end` 上更正。 */
  | { kind: "text"; index: number | undefined; buf: string; phase: TextPhase | undefined; announced: TextPhase | undefined }
  /** `part`：正在收的是第几段摘要（换段时补一个空行）；`signature`：收口时写进块里的推理条目。 */
  | { kind: "thinking"; index: number | undefined; buf: string; part: number | undefined; signature: string }
  /** `final`：`function_call_arguments.done` / `output_item.done` 给的完整参数，收口时以它为准。 */
  | { kind: "tool"; index: number | undefined; id: string; name: string; args: string; final: string | undefined }
  /** 不认识的条目（服务端工具之类，本方言不发它们）：它的增量一律跳过。 */
  | { kind: "other"; index: number | undefined };

/** 条目上的 `phase` → 我们的标记。只收认识的两个值：别的（将来新增的）当没给，写进消息会让会话恢复时验不过。 */
function phaseOf(item: WireOutputItem): TextPhase | undefined {
  return item.phase === "commentary" || item.phase === "final_answer" ? item.phase : undefined;
}

/** 条目的种类 → 块的种类。 */
function kindOf(item: WireOutputItem): OpenBlock["kind"] {
  if (item.type === "reasoning") return "thinking";
  if (item.type === "message") return "text";
  if (item.type === "function_call") return "tool";
  return "other";
}

/**
 * 推理条目 → 签名。只存回放要的四个字段（官方的 reasoning 输入条目：`id`、`summary` 必填，`encrypted_content` 是续上推理的东西）。
 * 取 `output_item.done` 里那份：官方说 `added` 时的密文可能还不完整。没有密文的不存——`store: false` 下光有 id 服务端找不到它，
 * 带回去只会被拒；这一段思考仍以正文留在块里给人看，只是不回放。
 */
function reasoningSignature(item: WireOutputItem): string {
  if (typeof item.id !== "string" || item.id === "" || typeof item.encrypted_content !== "string" || item.encrypted_content === "") return "";
  const summary = (item.summary ?? []).filter((s) => typeof s?.text === "string").map((s) => ({ type: "summary_text", text: s.text }));
  return JSON.stringify({ type: "reasoning", id: item.id, summary, encrypted_content: item.encrypted_content });
}

/**
 * 一轮响应的状态机 + 定稿累积。
 * 这家的流按条目串行（`output_item.added` → 增量 × N → `output_item.done`），条目用 `output_index` 标；同一时刻只开一个块，
 * 增量对不上当前块的 output_index 就跳过（收口时以 `done` 里的完整条目为准），所以工具调用也是边收边发。
 */
class Turn {
  private open: OpenBlock | null = null;
  private blocks: ContentBlock[] = [];
  private usageData: WireUsage | null = null;
  /** 见过 `function_call` 条目（不论能不能执行）：上游想调工具。 */
  private wantedTools = false;
  /** 参数不可解析、没有名字而被丢掉的工具调用数（`finish` 判「要工具却一个都没有」时报出来）。 */
  private dropped = 0;
  /** 模型的拒答文字（消息里的 `refusal` 部分）：有就不交定稿，按内容过滤交错误。 */
  private refusal = "";
  private stop: StopReason = "end_turn";
  /** 终结事件说这一轮不是正常收尾（内容过滤、认不出的 incomplete）：`finish` 交这个错误，不交定稿。 */
  private stopError: AgentError | null = null;
  /** 见到过终结事件（`response.completed` / `response.incomplete`）：内容已完整，后面不会再有事件。 */
  finished = false;

  constructor(private readonly model: Model) {}

  *feed(event: StreamEvent): Generator<ProviderEvent> {
    const index = typeof event.output_index === "number" ? event.output_index : undefined;
    switch (event.type) {
      case "response.output_item.added": {
        yield* this.close(); // 上一个条目没等到 done 就开了下一个：先收口，守住「至多一个块打开」
        yield* this.openItem(event.item ?? {}, index);
        return;
      }
      case "response.output_text.delta": {
        const open = yield* this.ensure("text", index);
        if (open?.kind === "text" && typeof event.delta === "string" && event.delta !== "") yield* this.text(open, event.delta);
        return;
      }
      case "response.reasoning_summary_text.delta": {
        const open = yield* this.ensure("thinking", index);
        if (open?.kind !== "thinking" || typeof event.delta !== "string" || event.delta === "") return;
        // 一个推理条目的摘要可以分好几段：段与段之间隔一个空行，不首尾相粘
        const part = typeof event.summary_index === "number" ? event.summary_index : undefined;
        if (part !== open.part && open.buf !== "") yield* this.thinking(open, "\n\n");
        open.part = part;
        yield* this.thinking(open, event.delta);
        return;
      }
      case "response.refusal.delta":
        if (typeof event.delta === "string") this.refusal += event.delta;
        return;
      case "response.function_call_arguments.delta": {
        const open = this.open;
        if (open?.kind === "tool" && open.index === index && typeof event.delta === "string" && event.delta !== "") {
          open.args += event.delta;
          yield { type: "toolcall_delta", argsText: event.delta };
        }
        return;
      }
      case "response.function_call_arguments.done":
        if (this.open?.kind === "tool" && this.open.index === index && typeof event.arguments === "string") this.open.final = event.arguments;
        return;
      case "response.output_item.done": {
        const item = event.item ?? {};
        // 没见过 `added` 的条目（或对不上当前块的）：现开一个，再按 done 里的完整条目收口。
        // 当前块是跳过的那种（不认识的条目、开块时就丢掉的无名调用）也算对上：它在开块时已经处理过，不再开第二次
        const open = this.open;
        if (open === null || open.index !== index || (open.kind !== "other" && open.kind !== kindOf(item))) {
          yield* this.close();
          yield* this.openItem(item, index);
        }
        yield* this.settle(item);
        yield* this.close();
        return;
      }
      case "response.completed":
        this.usageData = event.response?.usage ?? null;
        this.finished = true;
        return;
      case "response.incomplete": {
        this.usageData = event.response?.usage ?? null;
        const reason = event.response?.incomplete_details?.reason;
        if (reason === "max_output_tokens") this.stop = "max_tokens";
        else this.stopError = incompleteError(reason);
        this.finished = true;
        return;
      }
      default:
        return; // response.created / in_progress、content_part、*.done 里没用到的那些，与将来新增的事件类型
    }
  }

  /** 收尾：关掉未收口的块，交定稿（或终结事件、拒答判出来的那个错误）。 */
  *finish(): Generator<ProviderEvent> {
    yield* this.close();
    // 上游以异常原因收尾：已流出的正文由壳留进失败消息，工具调用不交出去（这一轮不算数，不该执行）
    if (this.refusal !== "") {
      yield { type: "error", error: agentError("provider", "content_filter", `上游拒答（消息里是 refusal）：${this.refusal.slice(0, 500)}`, false) };
      return;
    }
    if (this.stopError !== null) {
      yield { type: "error", error: this.stopError };
      return;
    }
    const hasToolUse = this.blocks.some((b) => b.type === "tool_use");
    // 这家没有「为什么停」的字段：正常收尾时出过工具调用条目就是要调工具。
    // 与另两个方言同一对兜底：有能执行的调用就按 tool_use 交；要调工具却一个能执行的都没有，按可重试的协议错误交
    if (this.stop === "end_turn" && this.wantedTools) this.stop = "tool_use";
    if (this.stop === "tool_use" && !hasToolUse) {
      yield { type: "error", error: agentError("provider", "protocol", `上游的工具调用条目全部无效：${this.dropped} 个参数不可解析或没有名字，已丢弃`, true) };
      return;
    }
    const message: AssistantMessage = {
      role: "assistant",
      content: this.blocks,
      stopReason: this.stop,
      usage: this.usage(),
      model: { provider: this.model.provider, id: this.model.id },
    };
    yield { type: "done", message };
  }

  /** 按条目的种类开一个块，发对应的 start。 */
  private *openItem(item: WireOutputItem, index: number | undefined): Generator<ProviderEvent> {
    const kind = kindOf(item);
    if (kind === "text") {
      const phase = phaseOf(item);
      this.open = { kind, index, buf: "", phase, announced: phase };
      yield { type: "text_start", ...(phase !== undefined ? { phase } : {}) };
    } else if (kind === "thinking") {
      this.open = { kind, index, buf: "", part: undefined, signature: "" };
      yield { type: "thinking_start" };
    } else if (kind === "tool") {
      this.wantedTools = true;
      if (typeof item.name !== "string" || item.name === "") {
        this.dropped += 1;
        yield { type: "warning", code: "tool_call_dropped", message: "工具调用没有名字，已丢弃（未执行）", toolCall: { ...(typeof item.call_id === "string" ? { id: item.call_id } : {}), args: item.arguments ?? "" } };
        this.open = { kind: "other", index };
        return;
      }
      const id = typeof item.call_id === "string" && item.call_id !== "" ? item.call_id : `call_${crypto.randomUUID()}`;
      this.open = { kind, index, id, name: item.name, args: "", final: undefined };
      yield { type: "toolcall_start", toolCallId: id, name: item.name };
      if (typeof item.arguments === "string" && item.arguments !== "") {
        this.open.args = item.arguments;
        yield { type: "toolcall_delta", argsText: item.arguments };
      }
    } else {
      this.open = { kind: "other", index };
    }
  }

  /**
   * 拿当前块写增量。没有打开的块时容忍裸增量（没有 `added` 就来）：补一个 start，不因对方不规范丢掉内容。
   * 打开的块种类或 output_index 对不上就返回 undefined——那一段跳过。
   */
  private *ensure(kind: "text" | "thinking", index: number | undefined): Generator<ProviderEvent, OpenBlock | undefined> {
    if (this.open === null) yield* this.openItem({ type: kind === "text" ? "message" : "reasoning" }, index);
    const open = this.open;
    if (open === null || open.kind !== kind) return undefined;
    return open.index === undefined || index === undefined || open.index === index ? open : undefined;
  }

  /** 用 `output_item.done` 的完整条目补齐当前块：流里没给（或给少了）的字以它为准，推理条目在这时成为签名。 */
  private *settle(item: WireOutputItem): Generator<ProviderEvent> {
    const open = this.open;
    if (open === null) return;
    if (open.kind === "thinking") {
      const summary = (item.summary ?? []).map((s) => s?.text).filter((t): t is string => typeof t === "string" && t !== "").join("\n\n");
      if (open.buf === "" && summary !== "") yield* this.thinking(open, summary);
      open.signature = reasoningSignature(item);
    } else if (open.kind === "text") {
      open.phase = phaseOf(item) ?? open.phase;
      const parts = item.content ?? [];
      const text = parts.filter((p) => p?.type === "output_text" && typeof p.text === "string").map((p) => p.text).join("");
      if (open.buf === "" && text !== "") yield* this.text(open, text);
      if (this.refusal === "") this.refusal = parts.filter((p) => p?.type === "refusal" && typeof p.refusal === "string").map((p) => p.refusal).join("");
    } else if (open.kind === "tool") {
      if (typeof item.arguments === "string") open.final = item.arguments;
    }
  }

  private *text(open: { buf: string }, chunk: string): Generator<ProviderEvent> {
    open.buf += chunk;
    yield { type: "text_delta", text: chunk };
  }

  private *thinking(open: { buf: string }, chunk: string): Generator<ProviderEvent> {
    open.buf += chunk;
    yield { type: "thinking_delta", text: chunk };
  }

  private *close(): Generator<ProviderEvent> {
    const open = this.open;
    this.open = null;
    if (open === null || open.kind === "other") return;
    if (open.kind === "text") {
      const { phase } = open;
      if (open.buf.length > 0) this.blocks.push({ type: "text", text: open.buf, ...(phase !== undefined ? { phase } : {}) });
      yield { type: "text_end", ...(phase !== undefined && phase !== open.announced ? { phase } : {}) };
      return;
    }
    if (open.kind === "thinking") {
      // 思考进 content。**正文为空、只有签名的也留**：没开摘要（或组织没通过摘要的验证）时推理条目就是这个样子，
      // 签名才是下一轮续上的东西。`origin` 在这里盖（回放判同源看它）。
      const meta = open.signature !== "" ? { signature: open.signature } : {};
      if (open.buf.length > 0 || open.signature !== "") {
        this.blocks.push({ type: "thinking", thinking: open.buf, ...meta, origin: { provider: this.model.provider, api: this.model.api, model: this.model.id } });
      }
      yield { type: "thinking_end", ...meta };
      return;
    }
    // 工具调用：完整参数以 done 给的为准。流里收到的是它的前缀，就把差的那截补发出去（壳的 partial 与定稿一致）。
    // 参数严格按 JSON 解，解不开的（输出在上限处被截在参数中间、或模型吐了坏 JSON）不进定稿、不执行；
    // 告警由壳发（它在 `toolcall_end` 上用同一个判据，带着原样参数），这里只记数。
    const args = open.final ?? open.args;
    if (args !== open.args && args.startsWith(open.args)) yield { type: "toolcall_delta", argsText: args.slice(open.args.length) };
    const parsed = parseArgs(args);
    if (parsed === null) this.dropped += 1;
    else this.blocks.push({ type: "tool_use", id: open.id, name: open.name, input: parsed });
    yield { type: "toolcall_end" };
  }

  /**
   * 这家的 `input_tokens` 是**整个**输入、已经含缓存命中的那部分（与 Anthropic 那家相反），所以原样填 `inputTokens`；
   * `input_tokens_details.cached_tokens` 填 `cachedInputTokens`。推理 token 算在 `output_tokens` 里，`Usage` 不单列。
   * 终结事件没带 usage → null，不填 0 冒充报了账；没报缓存命中 → 字段缺席。
   */
  private usage(): Usage | null {
    const u = this.usageData;
    if (u === null) return null;
    const cached = u.input_tokens_details?.cached_tokens;
    return {
      inputTokens: typeof u.input_tokens === "number" ? u.input_tokens : 0,
      outputTokens: typeof u.output_tokens === "number" ? u.output_tokens : 0,
      ...(typeof cached === "number" ? { cachedInputTokens: cached } : {}),
    };
  }
}

/**
 * `response.incomplete` 的原因（`max_output_tokens` 在调用处按 `max_tokens` 收尾，不走这里）：
 *   · `content_filter`：输出被内容安全过滤拦下 → 不可重试的 content_filter，这一轮的工具不执行；
 *   · 其余（`max_messages`、只在 WebSocket 上出现的 `steered`、没给原因、将来新增的）：回复不完整却不知道为什么，
 *     不当正常结束提交半截；同样的输入多半还是这样，不可重试。
 */
function incompleteError(reason: string | null | undefined): AgentError {
  if (reason === "content_filter") return agentError("provider", "content_filter", "上游以 response.incomplete 收尾（content_filter）：输出被内容安全过滤拦下", false);
  return agentError("provider", "protocol", `上游以 response.incomplete 收尾（${reason ?? "没给原因"}）：回复不完整`, false);
}

/**
 * 流里的 `error` 事件。真端点把 `type` / `code` / `message` 包在 `error` 里（实测，2026-12-08：余额用完时是
 * `{"type":"error","error":{"type":"insufficient_quota","code":"credit_balance_exhausted","message":"You have no credits remaining…"}}`），
 * 参考文档写在事件顶层——先认里面那层，没有再退到顶层。只读顶层时原因整个丢掉，用户只看到一句没有内容的「上游在流中报错」。
 * 归类与 OpenAI 兼容方言流里的错误同一套规则（`classifyStreamError`）。
 */
function classifyErrorEvent(event: StreamEvent): AgentError {
  const inner = event.error ?? null;
  const type = inner?.type ?? null;
  const code = inner?.code ?? event.code ?? null;
  const detail = inner?.message ?? event.message ?? null;
  const label = code ?? type ?? "没有错误码";
  return classifyStreamError({ type, code, message: `上游在流中报错（${label}）：${detail ?? "没有说明"}` });
}

/** `response.failed`：明说过不了审核的码 → content_filter；其余按流里 `error` 段的同一套规则（`server_error` 可重试、限流、撞窗……）。 */
function classifyFailed(response: WireResponse | null | undefined): AgentError {
  const code = response?.error?.code ?? null;
  const message = `上游以 response.failed 收尾（${code ?? "没有错误码"}）：${response?.error?.message ?? "没有说明"}`;
  if (code !== null && POLICY_ERROR_CODES.has(code)) return agentError("provider", "content_filter", message, false);
  return classifyStreamError({ code, message });
}
