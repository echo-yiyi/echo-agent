// Anthropic Messages 方言 + anthropic 内建 provider（Claude）。
//
// 第二个方言：`POST {baseUrl}/v1/messages` 的 SSE。fetch 直写，**零依赖**；`fetchFn` 可注入（测试喂假的 SSE，不碰网络）。
// 与 `openai.ts` 同一套纪律（DO / DON'T 见 dialect.ts 头注）：只做翻译，不重试、不累积观测 partial、不编造 usage，
// 预期失败编码成 `error` 事件；`done.message` 是定稿权威，所以这里自己攒最终消息。
// 空闲计时、SSE 行读取、HTTP 状态 / 抛错 / 等待头的归类、思考块的同源判据、从环境变量取 key 用的是 `openai.ts` 里那一份。
//
// 这家与 OpenAI 兼容那一片不同的地方，都在本文件里：
//   · system 在请求顶层，不是一条消息；工具结果是 user 消息里的 `tool_result` 块，带 `is_error`。
//   · 工具调用之间的进度说明也是 thinking 块；能单独要它的型号上，翻成标了 `commentary` 的正文（见 `Turn.thinking`）。
//   · 思考块带**签名**：原样带回才续得上，而且签名绑着产它的模型和它之前的整段对话（见 `ADAPTIVE_THINKING`）。
//   · prompt 缓存要自己打断点（见 `markCacheBreakpoints`）；usage 的输入分三个数报（见 `Turn.usage`）。
//   · 拒答是 HTTP 200 + `stop_reason: "refusal"`，不是错误码（见 `mapStop`）。
//
// 线上形状的依据：Anthropic 官方文档（Messages API、streaming、prompt caching、errors、各模型的迁移指南），2026-11 的版本。
// **只零星用真 key 实跑过**（见决策记录 2026-11-26-anthropic-provider 的「后续」）：其余全靠假 fetch，
// 它只能证明请求体长什么样、流翻译得对不对，证明不了端点接受它；决策记录「没验证的」各条仍没有逐条确认。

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
  Usage,
} from "../messages.ts";
import { createProviderStreams, notifyPayload, notifyResponse, toRequestJson, type Dialect } from "./dialect.ts";
import { createProvider } from "./models.ts";
import {
  ANTHROPIC_KEY_ENV,
  IdleWatch,
  STREAM_IDLE_TIMEOUT_MS,
  classifyHttp,
  classifyThrown,
  envApiKey,
  isAbort,
  isContextOverflowText,
  isSameOrigin,
  parseArgs,
  sseLines,
  toolCallId,
  type BuiltinProviderOptions,
} from "./openai.ts";
import type { Model, Provider, StreamOptions, ThinkingLevel } from "./types.ts";

/** 本方言的 id：`Model.api` 写它，这个模型的请求就由 `anthropicDialect` 翻译。 */
export const ANTHROPIC_MESSAGES_API = "anthropic-messages";

/**
 * `anthropic-version` 头。取官方文档现行的版本；本方言发的请求体在它和上一个版本（`2023-06-01`）上形状相同
 * ——新版本去掉的是采样参数、assistant 消息里的 document 块、user 消息里带 citations 的 text 块，这里一样都不发。
 */
const ANTHROPIC_VERSION = "2026-10-21";

/** `thinking.block_binding` 要带的 beta 头（见 `ADAPTIVE_THINKING`）。 */
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/** `thinking.display: "updates"` 要带的 beta 头：没有它，这个值会被当成不认识的值拒掉（400）。 */
const PROGRESS_UPDATES_BETA = "thinking-display-updates-2026-08-18";

/**
 * 目录没给输出上限的模型用它：`max_tokens` 是这个接口的必填项，不能像 OpenAI 兼容方言那样留空不发。
 * 取官方对流式请求的建议值；内建目录里的三款都填了自己的上限，走不到这里。
 */
const DEFAULT_MAX_TOKENS = 64_000;

/**
 * 有思考通道的模型缺省发的 `thinking`。
 *   · `adaptive`：现役模型唯一的开法（给预算的 `enabled` 已被拒），想多想少由 `output_config.effort` 定（目录的档位表）。
 *   · `display: "summarized"`：不带它，思考块回来时正文是空的（只有签名），壳上就是一段没字的停顿。
 *     能单独交出进度说明的型号（`capabilities.progressUpdates`）发的是 `ADAPTIVE_WITH_UPDATES`：`summarized` 下进度说明
 *     也有字，但官方写明没有任何东西能把它和推理摘要区分开。
 *   · `block_binding.prefix_mismatch_behavior: "drop_block"`：思考块的签名绑着它之前的整段对话（system、tools、更早的消息）；
 *     本仓会压缩历史、会换 system 里的段落，改过之后再把旧思考块带回去，新账号上是一个 400，重试也是同一个 400。
 *     带上这一项，服务端把对不上的块丢掉、请求照常进行，丢了哪些报在 `message_start` 的 `input_transformations` 里
 *     （`Turn.feed` 转成一条 warning）。它要 `THINKING_BINDING_BETA` 那个头，而且只在 `adaptive` 下被接受。
 */
const ADAPTIVE_THINKING = Object.freeze({
  type: "adaptive",
  display: "summarized",
  block_binding: Object.freeze({ prefix_mismatch_behavior: "drop_block" }),
});

/** 同上，但推理块留空、只有进度说明有字（见 `Turn.thinking`）。 */
const ADAPTIVE_WITH_UPDATES = Object.freeze({ ...ADAPTIVE_THINKING, display: "updates" });

/** prompt 缓存断点。缺省 TTL（5 分钟）：每次命中都会续期，连着跑的 agent 循环用不着 1 小时那档的双倍写入价。 */
const CACHE_BREAKPOINT = Object.freeze({ type: "ephemeral" });

/** 不收图的模型上，一张用户贴图换成的那句话（模型面，英文；与 OpenAI 兼容方言同一句）。 */
const USER_IMAGE_OMITTED = "[image omitted: model does not accept image input]";

/** `anthropicDialect` 的选项：端点在哪、方言 id 叫什么、用哪个 fetch。 */
export type AnthropicDialectOptions = {
  /** 形如 `https://api.anthropic.com`（不带 `/v1/messages`）。 */
  baseUrl: string;
  /** 方言 id，缺省 "anthropic-messages"。 */
  api?: string;
  /** 测试注入：喂一段假 SSE，零网络。 */
  fetchFn?: typeof fetch;
};

/* ═══════════════════ 方言 ═══════════════════ */

/**
 * Anthropic Messages 方言：把 `Context` 发成 `POST /v1/messages`（流式），把 SSE 翻成 `ProviderEvent`。
 * 过 `createProviderStreams` 变成 `ProviderStreams`；内建的 `anthropicProvider()` 就是这么装的。
 */
export function anthropicDialect(opts: AnthropicDialectOptions): Dialect {
  const doFetch = opts.fetchFn ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/v1/messages`;

  return {
    api: opts.api ?? ANTHROPIC_MESSAGES_API,

    async *request(model: Model, context: Context, options?: StreamOptions): AsyncIterable<ProviderEvent> {
      // 请求体在 fetch 之前成形：构造失败是本地的确定性错误，不是传输故障——不可重试
      let request: Record<string, unknown>;
      let body: string;
      let betas: string[];
      try {
        request = buildRequest(model, context, options?.thinkingLevel);
        betas = [
          ...(hasBlockBinding(request.thinking) ? [THINKING_BINDING_BETA] : []),
          ...(displayOf(request.thinking) === "updates" ? [PROGRESS_UPDATES_BETA] : []),
        ];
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
              "anthropic-version": ANTHROPIC_VERSION,
              ...(betas.length > 0 ? { "anthropic-beta": betas.join(",") } : {}),
              ...(options?.apiKey !== undefined ? { "x-api-key": options.apiKey } : {}),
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
        // 状态码的含义照官方错误表，与共用的那份一致（529 过载落在 ≥ 500 里、404 是模型不存在或这个组织用不了）；
        // 这家多一种：月度消费上限也是 429，但没有 retry-after，等多久都不会好——不重试
        yield { type: "error", error: await classifyHttp(res, isSpendLimit) };
        return;
      }
      if (res.body === null) {
        yield { type: "error", error: agentError("provider", "protocol", "响应没有 body(不是流)", false) };
        return;
      }

      yield { type: "start" };
      const turn = new Turn(model, thinkingTextIsProgress(request.thinking));

      try {
        for await (const data of sseLines(res.body, idle)) {
          let event: StreamEvent;
          try {
            event = JSON.parse(data) as StreamEvent;
          } catch {
            yield { type: "warning", code: "bad_chunk", message: `不可解析的 SSE 段(已跳过):${data.slice(0, 120)}` };
            continue;
          }
          // 流开始之后的故障（过载最常见）是流里的一个 `error` 事件，HTTP 状态已经是 200 了
          if (event.type === "error") {
            yield { type: "error", error: classifyStreamError(event.error) };
            return;
          }
          yield* turn.feed(event);
          if (turn.stopped) break;
        }
      } catch (e) {
        yield { type: "error", error: classifyThrown(e, options?.signal, idle) };
        return;
      }

      // 连接干净关掉不等于回复完整：`stop_reason` 与 `message_stop` 都没见到，就是流在半路断了。
      // 当成 done 会把半截回复按 end_turn 提交；与读流抛错同属传输故障，按 network 可重试。
      if (!turn.finished) {
        yield { type: "error", error: agentError("provider", "network", "流在终结事件之前断开：没有 stop_reason，也没有 message_stop") };
        return;
      }

      yield* turn.finish();
    },

    classifyError: (e) => (isAbort(e) || e instanceof TypeError ? classifyThrown(e) : null),
  };
}

/* ─────────────── 请求体：Context → /v1/messages ─────────────── */

type WireBlock = Record<string, unknown> & { type: string };
type WireMessage = { role: "user" | "assistant"; content: WireBlock[] };

function buildRequest(model: Model, context: Context, thinkingLevel?: ThinkingLevel): Record<string, unknown> {
  const base: Record<string, unknown> = {
    model: model.id,
    max_tokens: model.capabilities?.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
  };
  if (model.capabilities?.reasoning === true) base.thinking = model.capabilities.progressUpdates === true ? ADAPTIVE_WITH_UPDATES : ADAPTIVE_THINKING;
  // 档位 → 参数：与 OpenAI 兼容方言同一个合并顺序（缺省 < 档位 < `params`）。这家的档位表发的是 `output_config.effort`；
  // `off` 那一档（能关的型号才有）发的是另一个 `thinking`，整个换掉上面的缺省——关掉的形状里不许再带 display / block_binding。
  const levelParams = thinkingLevel === undefined ? undefined : model.thinkingLevelMap?.[thinkingLevel];
  const body: Record<string, unknown> = { ...base, ...(levelParams ?? {}), ...model.params };

  if (context.systemPrompt !== null && context.systemPrompt !== "") {
    body.system = [{ type: "text", text: context.systemPrompt }];
  }
  if (context.tools.length > 0) {
    body.tools = context.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  }
  // 思考没开着（关掉的档、没有思考通道的模型）就不回放旧思考块：`block_binding` 这时发不了，
  // 而历史一旦改过，带回去的旧块在新账号上就是 400。整段对话的思考块全不带是允许的（只去掉中间几块才不行）。
  body.messages = convertMessages(context.messages, model, isAdaptive(body.thinking));
  markCacheBreakpoints(body);
  return body;
}

function isAdaptive(thinking: unknown): thinking is { type: "adaptive" } & Record<string, unknown> {
  return typeof thinking === "object" && thinking !== null && (thinking as { type?: unknown }).type === "adaptive";
}

function hasBlockBinding(thinking: unknown): boolean {
  return isAdaptive(thinking) && thinking.block_binding !== undefined;
}

function displayOf(thinking: unknown): unknown {
  return isAdaptive(thinking) ? thinking.display : undefined;
}

/**
 * 按这次发出去的 `thinking`，思考块里的字是不是进度说明。官方写明的两种情形：`display: "updates"`（推理块一律是空的），
 * 与 `between_tools`（根本没有推理块）。`summarized` 下两者混在一起，分不出来，一律当思考。
 */
function thinkingTextIsProgress(thinking: unknown): boolean {
  return displayOf(thinking) === "updates" || (typeof thinking === "object" && thinking !== null && (thinking as { type?: unknown }).type === "between_tools");
}

/**
 * prompt 缓存断点（最多 4 个，这里用 3 个）。缓存是**前缀匹配**，渲染顺序是 tools → system → messages：
 *   · 最后一个工具：工具清单单独一段，system 变了它还能命中；
 *   · system：工具加 system 这一整段稳定前缀；
 *   · 最后一条消息的最后一块：整段对话。下一次请求只在后面追加，就读得到这一次写下的。
 * 断点本身不算进前缀（挪动它不使缓存失效，也不动思考块的签名）。前缀里任何一个字节变了，后面全部失效——
 * 这是上游装配 `Context` 时要守的事，方言只负责把断点打在对的地方。
 */
function markCacheBreakpoints(body: Record<string, unknown>): void {
  const mark = (block: WireBlock | undefined): void => {
    if (block !== undefined) block.cache_control = CACHE_BREAKPOINT;
  };
  mark((body.tools as WireBlock[] | undefined)?.at(-1));
  mark((body.system as WireBlock[] | undefined)?.at(-1));
  // 思考块上不能打断点：从最后一块往前找第一个能打的
  const last = (body.messages as WireMessage[]).at(-1);
  mark(last?.content.findLast((b) => b.type !== "thinking" && b.type !== "redacted_thinking"));
}

function imageBlock(img: ImageBlock): WireBlock {
  return { type: "image", source: { type: "base64", media_type: img.mimeType, data: img.data } };
}

function convertMessages(messages: readonly ProviderMessage[], model: Model, replayThinking: boolean): WireMessage[] {
  const vision = model.capabilities?.vision === true;
  const out: WireMessage[] = [];
  for (const m of messages) {
    const content = m.role === "assistant" ? assistantBlocks(m.content, model, replayThinking) : userBlocks(m.content, vision);
    // 没有内容的消息不发：这家拒收空 content。相邻的同角色消息服务端会并成一轮，丢一条不会破坏交替。
    if (content.length > 0) out.push({ role: m.role, content });
  }
  return out;
}

function assistantBlocks(blocks: readonly ProviderBlock[], model: Model, replayThinking: boolean): WireBlock[] {
  const out: WireBlock[] = [];
  let spoke = false;
  for (const b of blocks) {
    if (b.type === "text") {
      // 进度说明在这家是带签名的 thinking 块：回放条件与思考相同，还原成原样（位置不变）。
      // 不可回放时落到下面、当普通正文带回去，不丢——与思考不同，这句话用户看过
      if (replayThinking && b.signature !== undefined && b.signature !== "" && isSameOrigin(b.origin, model)) {
        out.push({ type: "thinking", thinking: b.text, signature: b.signature });
        continue;
      }
      // 空的 text 块这家拒收
      if (b.text.trim() === "") continue;
      out.push({ type: "text", text: b.text });
      spoke = true;
    } else if (b.type === "tool_use") {
      out.push({ type: "tool_use", id: toolCallId(b.id), name: b.name, input: b.input ?? {} });
      spoke = true;
    } else if (b.type === "thinking") {
      // 回放要三个条件：思考开着、同源、有签名。签名是这家续上思考的唯一凭据，没有它的块（流到一半就断的半截思考）
      // 带回去会被拒；别家的思考既没有这家的签名，也不该当成这家说过的话。不可回放就丢掉，不并进正文。
      if (!replayThinking || !isSameOrigin(b.origin, model) || b.signature === undefined || b.signature === "") continue;
      // 正文为空也照带：`display` 取 omitted 时思考块本来就只有签名，丢了它等于丢了这段思考
      out.push(b.redacted === true ? { type: "redacted_thinking", data: b.signature } : { type: "thinking", thinking: b.thinking, signature: b.signature });
    }
  }
  // 只剩思考的 assistant 消息整条不发：思考是挂在一条有内容的消息上带回去的（与 OpenAI 兼容方言同一取舍）。
  // 只有进度说明的（模型报了进度就停了）也没有能挂的内容：把那几句当普通正文带回去
  if (spoke) return out;
  return blocks.filter((b) => b.type === "text" && b.text.trim() !== "").map((b) => ({ type: "text", text: (b as { text: string }).text }));
}

function userBlocks(blocks: readonly ProviderBlock[], vision: boolean): WireBlock[] {
  const out: WireBlock[] = [];
  for (const b of blocks) {
    if (b.type === "tool_result") {
      out.push(toolResultBlock(b, vision));
    } else if (b.type === "text") {
      if (b.text.trim() !== "") out.push({ type: "text", text: b.text });
    } else if (b.type === "image") {
      // **目录说这款不收图，图就省掉、换一句话告诉模型，不抛**（理由见 OpenAI 兼容方言同一处：图已经入账，抛一次就每次都抛）
      out.push(vision ? imageBlock(b) : { type: "text", text: USER_IMAGE_OMITTED });
    }
  }
  return out;
}

/** 工具结果：这家有 `is_error` 位，失败不用在正文前加标记；工具带回的图就放在结果块自己的 content 里。 */
function toolResultBlock(b: ProviderToolResultBlock, vision: boolean): WireBlock {
  const block: WireBlock = { type: "tool_result", tool_use_id: toolCallId(b.tool_use_id) };
  const images = b.images ?? [];
  if (images.length === 0) {
    if (b.content !== "") block.content = b.content;
  } else if (!vision) {
    const note = `[${images.length} image${images.length === 1 ? "" : "s"} returned by this tool call omitted: model does not accept image input]`;
    block.content = b.content === "" ? note : `${b.content}\n${note}`;
  } else {
    block.content = [...(b.content === "" ? [] : [{ type: "text", text: b.content }]), ...images.map(imageBlock)];
  }
  if (b.is_error) block.is_error = true;
  return block;
}

/* ─────────────── 响应流：SSE 事件 → ProviderEvent（块三拍） ─────────────── */

type WireUsage = {
  /** 没走缓存、按原价算的那部分输入。**不是**整个 prompt。 */
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
};

type StopDetails = { category?: string | null; explanation?: string | null };

type StreamError = { type?: string | null; message?: string | null };

type StreamEvent = {
  type?: string;
  message?: {
    usage?: WireUsage | null;
    /** 带了 `THINKING_BINDING_BETA` 才有：服务端对这次请求的输入做了什么（丢了哪些思考块）。 */
    input_transformations?: { type?: string; path?: string; reason?: string }[] | null;
  };
  content_block?: { type?: string; text?: string; thinking?: string; signature?: string; data?: string; id?: string; name?: string };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    stop_reason?: string | null;
    stop_details?: StopDetails | null;
  };
  usage?: WireUsage | null;
  error?: StreamError | null;
};

type OpenBlock =
  | { kind: "text"; buf: string }
  | { kind: "thinking"; buf: string; signature: string; redacted: boolean }
  /** 线上是 thinking 块、里面有字，而这次请求下有字的就是进度说明：对外是一段标了 `commentary` 的正文。 */
  | { kind: "progress"; buf: string; signature: string }
  | { kind: "tool"; id: string; name: string; args: string }
  /** 不认识的块（服务端工具之类，本方言不发它们）：它的 delta 一律跳过。 */
  | { kind: "other" };

/**
 * 一轮响应的状态机 + 定稿累积。
 * 这家的流本来就是串行的块（`content_block_start` → delta × N → `content_block_stop`），与 `ProviderEvent` 的块不变量一一对应，
 * 所以工具调用也是边收边发，不像 OpenAI 兼容方言那样攒到流结束。
 */
class Turn {
  private open: OpenBlock | null = null;
  private blocks: ContentBlock[] = [];
  private usageSeen = false;
  private uncachedInput = 0;
  private cacheRead: number | undefined;
  private cacheCreation = 0;
  private output = 0;
  /** 参数不可解析、被丢掉的工具调用数（`finish` 判「要工具却一个都没有」时报出来）。 */
  private dropped = 0;
  private stop: StopReason = "end_turn";
  /** stop_reason 说这一轮不是正常收尾（拒答、撞上下文窗口）：`finish` 交这个错误，不交定稿。 */
  private stopError: AgentError | null = null;
  /** 见到过 `stop_reason`（内容已经完整）或 `message_stop`。 */
  finished = false;
  /** 见到过 `message_stop`：后面不会再有事件，不必等连接关。 */
  stopped = false;

  /** `progress`：这次请求下，思考块里的字是进度说明（`thinkingTextIsProgress`）。 */
  constructor(private readonly model: Model, private readonly progress: boolean) {}

  *feed(event: StreamEvent): Generator<ProviderEvent> {
    switch (event.type) {
      case "message_start": {
        this.takeUsage(event.message?.usage);
        const dropped = (event.message?.input_transformations ?? []).filter((t) => t.type === "thinking_dropped");
        if (dropped.length > 0) {
          const reasons = [...new Set(dropped.map((t) => t.reason ?? "?"))].join(", ");
          yield {
            type: "warning",
            code: "thinking_dropped",
            message: `服务端丢掉了 ${dropped.length} 个带回去的思考块（${reasons}）：这一轮模型看不到它们。prefix_binding_mismatch = 它们之前的对话被改过（压缩、换 system 或工具）`,
          };
        }
        return;
      }
      case "content_block_start": {
        yield* this.close(); // 上一块没等到 stop 就开了下一块：先收口，守住「至多一个块打开」
        const cb = event.content_block ?? {};
        if (cb.type === "text") {
          this.open = { kind: "text", buf: "" };
          yield { type: "text_start" };
          if (typeof cb.text === "string" && cb.text !== "") yield* this.text(cb.text);
        } else if (cb.type === "thinking") {
          this.open = { kind: "thinking", buf: "", signature: typeof cb.signature === "string" ? cb.signature : "", redacted: false };
          yield { type: "thinking_start" };
          if (typeof cb.thinking === "string" && cb.thinking !== "") yield* this.thinking(cb.thinking);
        } else if (cb.type === "redacted_thinking") {
          // 被安全过滤抹掉的思考：没有正文，只有一段不透明数据，要原样带回
          this.open = { kind: "thinking", buf: "", signature: typeof cb.data === "string" ? cb.data : "", redacted: true };
          yield { type: "thinking_start" };
        } else if (cb.type === "tool_use" && typeof cb.name === "string" && cb.name !== "") {
          const id = typeof cb.id === "string" && cb.id !== "" ? cb.id : `call_${crypto.randomUUID()}`;
          this.open = { kind: "tool", id, name: cb.name, args: "" };
          yield { type: "toolcall_start", toolCallId: id, name: cb.name };
        } else {
          if (cb.type === "tool_use") {
            this.dropped += 1;
            yield { type: "warning", code: "tool_call_dropped", message: "工具调用没有名字，已丢弃（未执行）", toolCall: { ...(typeof cb.id === "string" ? { id: cb.id } : {}), args: "" } };
          }
          this.open = { kind: "other" };
        }
        return;
      }
      case "content_block_delta": {
        const d = event.delta ?? {};
        if (d.type === "text_delta" && typeof d.text === "string") {
          // 容忍裸 delta（没有 start 就来）：补一个 start，不因对方不规范丢掉正文
          if (this.open === null) {
            this.open = { kind: "text", buf: "" };
            yield { type: "text_start" };
          }
          if (this.open.kind === "text" && d.text !== "") yield* this.text(d.text);
        } else if (d.type === "thinking_delta" && typeof d.thinking === "string") {
          if (this.open === null) {
            this.open = { kind: "thinking", buf: "", signature: "", redacted: false };
            yield { type: "thinking_start" };
          }
          // 空的 `thinking_delta` 是保活，不算有字
          if ((this.open.kind === "thinking" || this.open.kind === "progress") && d.thinking !== "") yield* this.thinking(d.thinking);
        } else if (d.type === "signature_delta" && typeof d.signature === "string") {
          if (this.open?.kind === "thinking" || this.open?.kind === "progress") this.open.signature += d.signature;
        } else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
          if (this.open?.kind === "tool" && d.partial_json !== "") {
            this.open.args += d.partial_json;
            yield { type: "toolcall_delta", argsText: d.partial_json };
          }
        }
        return;
      }
      case "content_block_stop":
        yield* this.close();
        return;
      case "message_delta": {
        this.takeUsage(event.usage);
        const reason = event.delta?.stop_reason;
        if (typeof reason === "string") {
          const mapped = mapStop(reason, event.delta?.stop_details);
          if (typeof mapped === "string") this.stop = mapped;
          else this.stopError = mapped.error;
          this.finished = true;
        }
        return;
      }
      case "message_stop":
        this.finished = true;
        this.stopped = true;
        return;
      default:
        return; // ping 与将来新增的事件类型
    }
  }

  /** 收尾：关掉未收口的块，交定稿（或 stop_reason 判出来的那个错误）。 */
  *finish(): Generator<ProviderEvent> {
    yield* this.close();
    // 上游以异常原因收尾：已流出的正文由壳留进失败消息，工具调用不交出去（这一轮不算数，不该执行）
    if (this.stopError !== null) {
      yield { type: "error", error: this.stopError };
      return;
    }
    const hasToolUse = this.blocks.some((b) => b.type === "tool_use");
    // 与 OpenAI 兼容方言同一对兜底：有能执行的调用就按 tool_use 交；说要调工具却一个能执行的都没有，按可重试的协议错误交
    if (this.stop === "end_turn" && hasToolUse) this.stop = "tool_use";
    if (this.stop === "tool_use" && !hasToolUse) {
      const why = this.dropped > 0 ? `${this.dropped} 个工具调用无效（参数不可解析或没有名字），已丢弃` : "响应里没有工具调用";
      yield { type: "error", error: agentError("provider", "protocol", `上游说要调用工具（stop_reason: tool_use），但${why}`, true) };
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

  private *text(chunk: string): Generator<ProviderEvent> {
    (this.open as { buf: string }).buf += chunk;
    yield { type: "text_delta", text: chunk };
  }

  /**
   * 思考块里来了字。要的是进度说明时，见到第一个字才知道这一块是进度：先把开着的思考收掉（它是空的，壳不留它），
   * 再当正文开。在那之前对外一直是「在想」，进度说明前停几秒是正常的。
   */
  private *thinking(chunk: string): Generator<ProviderEvent> {
    const open = this.open;
    if (this.progress && open?.kind === "thinking" && !open.redacted) {
      this.open = { kind: "progress", buf: "", signature: open.signature };
      yield { type: "thinking_end" };
      yield { type: "text_start", phase: "commentary" };
    }
    if (this.open?.kind === "progress") {
      yield* this.text(chunk);
      return;
    }
    (this.open as { buf: string }).buf += chunk;
    yield { type: "thinking_delta", text: chunk };
  }

  private *close(): Generator<ProviderEvent> {
    const open = this.open;
    this.open = null;
    if (open === null || open.kind === "other") return;
    if (open.kind === "text") {
      if (open.buf.length > 0) this.blocks.push({ type: "text", text: open.buf });
      yield { type: "text_end" };
      return;
    }
    if (open.kind === "progress") {
      // 签名与来源一起存：带回同一个模型时要还原成原样的 thinking 块（`assistantBlocks`）
      this.blocks.push({
        type: "text",
        text: open.buf,
        phase: "commentary",
        ...(open.signature !== "" ? { signature: open.signature, origin: { provider: this.model.provider, api: this.model.api, model: this.model.id } } : {}),
      });
      yield { type: "text_end" };
      return;
    }
    if (open.kind === "thinking") {
      // 思考进 content。**正文为空、只有签名的也留**：`display` 取 omitted 时就是这个样子，签名才是下一轮续上的东西。
      // `origin` 在这里盖（回放判同源看它）。
      const meta = { ...(open.signature !== "" ? { signature: open.signature } : {}), ...(open.redacted ? { redacted: true } : {}) };
      if (open.buf.length > 0 || open.signature !== "") {
        this.blocks.push({
          type: "thinking",
          thinking: open.buf,
          ...meta,
          origin: { provider: this.model.provider, api: this.model.api, model: this.model.id },
        });
      }
      yield { type: "thinking_end", ...meta };
      return;
    }
    // 工具调用：参数严格按 JSON 解。解不开的（输出在 max_tokens 处被截在参数中间、或模型吐了坏 JSON）不进定稿、不执行；
    // 告警由壳发（它在 `toolcall_end` 上用同一个判据，带着原样参数），这里只记数。
    const parsed = parseArgs(open.args);
    if (parsed === null) this.dropped += 1;
    else this.blocks.push({ type: "tool_use", id: open.id, name: open.name, input: parsed });
    yield { type: "toolcall_end" };
  }

  /** `message_start` 报输入三个数和起始的输出数，`message_delta` 报累计的输出数（有的也重报输入）。只收报了的字段。 */
  private takeUsage(u: WireUsage | null | undefined): void {
    if (u == null) return;
    this.usageSeen = true;
    if (typeof u.input_tokens === "number") this.uncachedInput = u.input_tokens;
    if (typeof u.cache_read_input_tokens === "number") this.cacheRead = u.cache_read_input_tokens;
    if (typeof u.cache_creation_input_tokens === "number") this.cacheCreation = u.cache_creation_input_tokens;
    if (typeof u.output_tokens === "number") this.output = u.output_tokens;
  }

  /**
   * 这家的 `input_tokens` 只是**没走缓存**的那部分；整个 prompt = 它 + 缓存读 + 缓存写。
   * `Usage.inputTokens` 的口径是整个输入、`cachedInputTokens` 是其中命中缓存的部分（≤ inputTokens），所以三个数加起来填。
   * 缓存写的那部分 `Usage` 没有单独的位置，并在 `inputTokens` 里。上游一个 usage 都没报 → null，不填 0 冒充报了账。
   */
  private usage(): Usage | null {
    if (!this.usageSeen) return null;
    return {
      inputTokens: this.uncachedInput + (this.cacheRead ?? 0) + this.cacheCreation,
      outputTokens: this.output,
      ...(this.cacheRead !== undefined ? { cachedInputTokens: this.cacheRead } : {}),
    };
  }
}

/**
 * stop_reason → 收尾方式。
 *   · `refusal`：安全分类器或模型自己拒了，HTTP 仍是 200，可能发生在出字之前，也可能在半路。不当正常结束——
 *     已流出的半截不算一条完整回复，这一轮的工具调用不执行。同样的输入多半还会被拒，不可重试。
 *   · `model_context_window_exceeded`：生成中途撞上了上下文窗口（不是 `max_tokens` 那个输出上限）→ 撞窗，走应急压缩。
 *   · `pause_turn` 只在用了服务端工具时出现，本方言不发它们；与 `stop_sequence`、将来新增的值一样按 `end_turn`：
 *     新出现的「正常收尾」叫法比新出现的故障常见，判成错误会把能用的回复丢掉。
 */
function mapStop(reason: string, details: StopDetails | null | undefined): StopReason | { error: AgentError } {
  switch (reason) {
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "refusal": {
      const category = typeof details?.category === "string" ? `（类别：${details.category}）` : "";
      const explanation = typeof details?.explanation === "string" && details.explanation !== "" ? `：${details.explanation}` : "";
      return { error: agentError("provider", "content_filter", `上游以 stop_reason: refusal 收尾${category}：请求被拒答${explanation}`, false) };
    }
    case "model_context_window_exceeded":
      return { error: agentError("provider", "context_overflow", "上游以 stop_reason: model_context_window_exceeded 收尾：生成中途撞上了上下文窗口", false) };
    default:
      return "end_turn";
  }
}

/* ─────────────── 错误归类 ─────────────── */

/** 429 的正文是不是月度消费上限（`error.details.error_code`）：交给共用的 `classifyHttp` 判「这个 429 不重试」。 */
function isSpendLimit(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { error?: { details?: { error_code?: unknown } | null } | null };
    return parsed.error?.details?.error_code === "enforced_spend_limit_reached";
  } catch {
    return false;
  }
}

/** 流里的 `error` 事件：按 `error.type` 分（官方错误表里的类型名），不看 message 的措辞猜可不可重试。 */
function classifyStreamError(err: StreamError | null | undefined): AgentError {
  const msg = err?.message ?? "上游在流中报错";
  switch (err?.type) {
    case "overloaded_error":
    case "api_error":
      return agentError("provider", "server", msg);
    case "rate_limit_error":
      return agentError("provider", "rate_limit", msg);
    case "authentication_error":
    case "permission_error":
      return agentError("provider", "auth", msg, false);
    case "request_too_large":
      return agentError("provider", "context_overflow", msg, false);
    case "invalid_request_error":
      return agentError("provider", isContextOverflowText(msg) ? "context_overflow" : "protocol", msg, false);
    default:
      return agentError("provider", "protocol", msg, false);
  }
}

/* ═══════════════════ 内建 provider：anthropic ═══════════════════ */

/**
 * 七档 `ThinkingLevel` → `output_config.effort`（官方五档 low / medium / high / xhigh / max；`minimal` 没有对应，按最低档发 low）。
 * 不选档位就不发 effort，由服务端按各款的缺省跑（Opus 5.5 与 Haiku 5.5 是 medium，Sonnet 5.5 是 high）。
 */
const effort = (level: "low" | "medium" | "high" | "xhigh" | "max"): Readonly<Record<string, unknown>> =>
  Object.freeze({ output_config: Object.freeze({ effort: level }) });
const EFFORT_LEVELS = Object.freeze({
  minimal: effort("low"), low: effort("low"), medium: effort("medium"), high: effort("high"), xhigh: effort("xhigh"), max: effort("max"),
});
/** Sonnet 5.5 关思考的写法：`disabled` 被拒，官方给的是 `between_tools`（不带任何别的字段；effort 要在 high 及以下，缺省正好是 high）。 */
const SONNET_LEVELS = Object.freeze({ off: Object.freeze({ thinking: Object.freeze({ type: "between_tools" }) }), ...EFFORT_LEVELS });
/** Haiku 5.5 能关：`disabled` 在 effort 为 high 及以下时被接受（缺省是 medium）。 */
const HAIKU_LEVELS = Object.freeze({ off: Object.freeze({ thinking: Object.freeze({ type: "disabled" }) }), ...EFFORT_LEVELS });

/**
 * Anthropic（Claude）。key：`ANTHROPIC_API_KEY`，其次凭据文件；只有 api key 一种凭据（请求头 `x-api-key`）。
 *
 * 目录按 2026-11 的官方模型表，三款现役型号各一：`claude-opus-5-5`（缺省）、`claude-sonnet-5-5`、`claude-haiku-5-5`。
 * id 就是官方给的别名，不带日期后缀。三款都是 1M 上下文、128K 输出上限、收图、有思考通道（自适应，缺省开着）。
 *
 * 思考的档位（`thinkingLevelMap`）：深度走 `output_config.effort`，三款都是五档。能不能关各不相同——
 * **Opus 5.5 关不掉**（`disabled` 在任何 effort 下都是 400），所以没有 `off`；Sonnet 5.5 与 Haiku 5.5 各有各的关法（见上面两张表）。
 *
 * 这三款都不收采样参数、不收 assistant 预填、不收强制的 `tool_choice`，方言一样都不发。
 *
 * **只零星用真 key 实跑过**（文件头同一句）。`baseUrl` 可覆盖，但别的端点不一定认 `anthropic-beta` 里那个值。
 */
export function anthropicProvider(opts: BuiltinProviderOptions = {}): Provider {
  const baseUrl = opts.baseUrl ?? "https://api.anthropic.com";
  const capabilities = { reasoning: true, vision: true, contextWindow: 1_000_000, maxOutputTokens: 128_000 } as const;
  // 官方支持名单里有 Opus 5.5 与 Sonnet 5.5，没有 Haiku 5.5
  const withUpdates = { ...capabilities, progressUpdates: true } as const;
  return createProvider({
    id: "anthropic",
    name: "Anthropic (Claude)",
    baseUrl,
    auth: envApiKey(ANTHROPIC_KEY_ENV),
    // 官方口径：Opus 5.5 是缺省的起点；Sonnet 5.5 便宜一半、更快，Haiku 5.5 给量大的轻活
    defaultModelId: "claude-opus-5-5",
    models: [
      { id: "claude-opus-5-5", api: ANTHROPIC_MESSAGES_API, name: "Claude Opus 5.5", capabilities: withUpdates, thinkingLevelMap: EFFORT_LEVELS },
      { id: "claude-sonnet-5-5", api: ANTHROPIC_MESSAGES_API, name: "Claude Sonnet 5.5", capabilities: withUpdates, thinkingLevelMap: SONNET_LEVELS },
      { id: "claude-haiku-5-5", api: ANTHROPIC_MESSAGES_API, name: "Claude Haiku 5.5", capabilities, thinkingLevelMap: HAIKU_LEVELS },
    ],
    api: createProviderStreams(anthropicDialect({ baseUrl, ...(opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}) })),
  });
}
