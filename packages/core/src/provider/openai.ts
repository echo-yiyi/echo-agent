// OpenAI 兼容方言 + kimi / deepseek 两个内建 provider。
//
// 一个方言覆盖一整片生态:kimi(moonshot)、deepseek、openai 本尊、任何 chat/completions
// 兼容网关——它们只差 baseUrl、模型目录、取 key 的环境变量,方言本体一行不差。
// fetch 直写,**零新依赖**;`fetchFn` 可注入(测试喂假的 SSE,不碰网络)。
// 与协议无关的那几件——空闲计时(`IdleWatch`)、SSE 行(`sseLines`)、HTTP 状态 / 抛错 / 等待头的归类、思考块的同源判据、
// 从环境变量取 key——`anthropic.ts` 与 `openai-responses.ts` 直接用这里的,不另抄一份(带 `export` 的那几个;它们不进包的公共导出)。
// `openaiProvider` 反过来装 `openai-responses.ts` 的方言:两个文件互相引用,顶层都不碰对方的 const / class(只在函数体里用)。
//
// 方言只做翻译(DO/DON'T 见 dialect.ts 头注):重试、partial 累积、错误抢救都在
// `createProviderStreams` 壳里,这里**不重试、不累积观测 partial**;
// 但 `done.message` 是**定稿权威**,所以方言必须自己攒最终消息(与观测 partial 是两回事)。
//
// 用法(产品端三行):
// ```ts
// const models = new Models();
// models.setProvider(kimiProvider());
// new Agent({ model: models.getModel("kimi", "kimi-k3")!, streamFunction: (m, c, o) => models.stream(m, c, o) });
// ```

import { agentError, errText, type AgentError } from "../errors.ts";
import type { ProviderEvent } from "../events.ts";
import type {
  AssistantMessage,
  ContentBlock,
  Context,
  ProviderMessage,
  StopReason,
  ThinkingBlock,
  Usage,
} from "../messages.ts";
import { createProviderStreams, notifyPayload, notifyResponse, toRequestJson, type Dialect } from "./dialect.ts";
import { createProvider } from "./models.ts";
import { OPENAI_RESPONSES_API, openaiResponsesDialect } from "./openai-responses.ts";
import type { Model, Provider, ProviderAuth, StreamOptions, ThinkingLevel } from "./types.ts";

export const OPENAI_COMPLETIONS_API = "openai-completions";

/**
 * 流空闲上限（毫秒）：等字节的那一段——等响应头、每一次读流——超过它就中止这次请求，归成可重试的 timeout
 * （决策 docs/decisions/implemented/2026-11-03-stream-idle-timeout.md）。取 codex 的 stream idle timeout 缺省。
 * 模块常量，不是选项；不进包的公共导出。
 */
export const STREAM_IDLE_TIMEOUT_MS = 300_000;

/** 思考通道的字段名。**顺序即优先级**，与 pi 的 `OPENAI_COMPLETIONS_REASONING_FIELDS` 同一份。 */
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;
type ReasoningField = (typeof REASONING_FIELDS)[number];
const isReasoningField = (v: string | undefined): v is ReasoningField =>
  v !== undefined && (REASONING_FIELDS as readonly string[]).includes(v);

/**
 * Z.AI(GLM) 的 thinking 开关。形状取自 pi 的 `openai-completions.ts`（`thinkingFormat: "zai"` 分支）：
 * `{ type: "enabled", clear_thinking: false }` = 开着且**不要清掉**上一轮的思考——
 * preserved thinking 要的就是这个，配合请求侧把 `reasoning_content` 原样带回，多轮 tool loop 才闭合。
 */
const THINKING_ENABLED = { thinking: { type: "enabled", clear_thinking: false } } as const;

/**
 * GLM 两款的请求参数：开着思考，加 `tool_stream`——这家不带它时工具参数攒到最后一次给，前端在模型写参数的那段时间收不到东西
 * （docs.z.ai 的 chat completion 参考：缺省 false，GLM-5.3 系支持）。
 */
const GLM_PARAMS = { ...THINKING_ENABLED, tool_stream: true } as const;

/**
 * 关掉 thinking。**MiniMax M3 用它**（M3 官方可以关；关不掉的 M2.x 已从目录摘掉）。
 *
 * **两个常量必须并存，不是重复**：GLM 走「开着并回传」，MiniMax 走「关掉」，是两家不同的取舍。
 * 本文件合并 #32 与 #33 两条线时，自动合并一度只留下 `THINKING_ENABLED`，
 * MiniMax 那行于是引用了一个不存在的名字——typecheck 当场判红（review 用 merge-tree 提前预测到）。
 * 形状与 GLM 那个恰好同族（都是 `thinking: { type }`），但各自依据各自厂商文档，不是同一套协议。
 */
const THINKING_DISABLED = { thinking: { type: "disabled" } } as const;

export type OpenAiDialectOptions = {
  /** 形如 `https://api.moonshot.cn/v1`(不带 /chat/completions)。 */
  baseUrl: string;
  /** 方言 id,缺省 "openai-completions"。 */
  api?: string;
  /** 测试注入:喂一段假 SSE,零网络。 */
  fetchFn?: typeof fetch;
  /**
   * **回放的 assistant 消息一律带上 `reasoning_content` 字段**（没有思考就带空串）。
   *
   * 为什么需要这么一条：DeepSeek 在 reasoning 打开时要求每条回放的 assistant 消息都有这个字段，
   * 缺了会被拒（pi 的 `requiresReasoningContentOnAssistantMessages`，探测规则就是 `isDeepSeek`，
   * 是他们对着真端点趟出来的）。
   *
   * 本仓还有第二个用处：**2026-08-28 之前落盘的会话里没有 thinking 块**（那时思考被当观测丢掉了），
   * 恢复后停在工具循环中间的那一格，会把「没有 reasoning 的 assistant + 工具结果」一起发回去。
   * 带上空串就不会因为缺字段被拒——**它补的是字段在不在，不是把思考编出来**：
   * 当初没存下来的思考，谁也变不回来。
   */
  alwaysSendReasoningField?: boolean;
};

/* ═══════════════════ 方言 ═══════════════════ */

export function openAiDialect(opts: OpenAiDialectOptions): Dialect {
  const doFetch = opts.fetchFn ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  return {
    api: opts.api ?? OPENAI_COMPLETIONS_API,

    async *request(model: Model, context: Context, options?: StreamOptions): AsyncIterable<ProviderEvent> {
      // 请求体在 fetch 之前成形：构造失败是本地的确定性错误（同样的输入每次都一样），不是传输故障——不可重试
      let request: Record<string, unknown>;
      let body: string;
      try {
        request = buildRequest(model, context, opts.alwaysSendReasoningField === true, options?.thinkingLevel);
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
        // 预期失败编码成 error 事件,不 throw(throw 只留给 bug)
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
      let sawDone = false;

      try {
        for await (const data of sseLines(res.body, idle)) {
          if (data === "[DONE]") {
            sawDone = true;
            break;
          }
          let chunk: OpenAiChunk;
          try {
            chunk = JSON.parse(data) as OpenAiChunk;
          } catch {
            yield { type: "warning", code: "bad_chunk", message: `不可解析的 SSE 段(已跳过):${data.slice(0, 120)}` };
            continue;
          }
          // 部分网关把错误塞在流里发
          if (chunk.error != null) {
            yield { type: "error", error: classifyStreamError(chunk.error) };
            return;
          }
          yield* turn.feed(chunk);
        }
      } catch (e) {
        yield { type: "error", error: classifyThrown(e, options?.signal, idle) };
        return;
      }

      // 连接干净关掉不等于回复完整：`[DONE]` 与 finish_reason 都没见到，就是流在半路断了。
      // 当成 done 会把半截回复按 end_turn 提交；与读流抛错同属传输故障，按 network 可重试。
      if (!sawDone && !turn.finished) {
        yield { type: "error", error: agentError("provider", "network", "流在终结事件之前断开：没有 finish_reason，也没有 [DONE]") };
        return;
      }

      yield* turn.finish();
    },

    classifyError: (e) => (isAbort(e) || e instanceof TypeError ? classifyThrown(e) : null),
  };
}

/* ─────────────── 请求体:Context → chat/completions ─────────────── */

function buildRequest(model: Model, context: Context, alwaysSendReasoningField: boolean, thinkingLevel?: ThinkingLevel): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];
  if (context.systemPrompt !== null && context.systemPrompt !== "") {
    messages.push({ role: "system", content: context.systemPrompt });
  }
  for (const m of context.messages) messages.push(...convertMessage(m, model, alwaysSendReasoningField));

  const body: Record<string, unknown> = { model: model.id, messages, stream: true, stream_options: { include_usage: true } };
  if (context.tools.length > 0) {
    body.tools = context.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
  }
  if (model.capabilities?.maxOutputTokens !== undefined) body.max_tokens = model.capabilities.maxOutputTokens;
  // 思考档位（review 2026-09-07 接上；2026-09-08 值改成参数对象）：`model.thinkingLevelMap[level]` 是要合并进请求体的参数
  //（`reasoning_effort` / `thinking.type` 之类，**字段名由目录按各家官方文档定，方言不认**）；`null` 或没映射 = 这一档不发参数
  //（服务端缺省）。`off` 有映射 = 这家能关、发的就是关的参数；没有 = 关不掉。`params` 仍最后合并：显式调参赢过档位与缺省。
  const levelParams = thinkingLevel === undefined ? undefined : model.thinkingLevelMap?.[thinkingLevel];
  return { ...body, ...(levelParams ?? {}), ...model.params };
}

/**
 * 这段思考是不是**当前这个模型**产的。三元组全等才算——与 pi 的 `transform-messages.ts` 同一口径。三个方言回放思考都用它。
 *
 * **没有 `origin` 一律判为跨源**（2026-08-28 之前落盘的老会话、或某个方言忘了盖）：
 * 保守方向是「不回放」而不是「赌它同源」——赌错的代价是把别家的不透明数据发出去。
 */
export function isSameOrigin(origin: ThinkingBlock["origin"], model: Model): boolean {
  if (origin === undefined) return false;
  return origin.provider === model.provider && origin.api === model.api && origin.model === model.id;
}

/**
 * 工具调用 id 收成字母、数字、`_`、`-`，至多 64 个字符。Anthropic 与 OpenAI Responses 两个方言发 id 时都过它：
 * 换模型续跑时历史里是别家的 id（带 `.`、`:` 的都有，长度也不一），Responses 实测 65 个字符就整条请求 400（2026-12-08）。
 * 两家自己发的 `toolu_…` / `call_…` 本来就合规，原样不动；调用与结果两头用同一个函数，配对不会散。
 * 做法取自 pi 的 `normalizeToolCallId`。
 */
export function toolCallId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

/** 一条消息里多个 text 块拼成一个字符串时的分隔：块与块之间本来就隔着思考或工具调用，不能首尾相粘。 */
const TEXT_BLOCK_SEPARATOR = "\n\n";

/** 不收图的模型上，一张用户贴图换成的那句话（模型面，英文）。 */
const USER_IMAGE_OMITTED = "[image omitted: model does not accept image input]";

function convertMessage(m: ProviderMessage, model: Model, alwaysSendReasoningField: boolean): Record<string, unknown>[] {
  if (m.role === "assistant") {
    const texts: string[] = [];
    const toolCalls: Record<string, unknown>[] = [];
    // 思考按**来源字段**分组回传：同一轮里理论上只有一个字段，但分组比假设更稳
    const reasoning = new Map<ReasoningField, string[]>();
    for (const b of m.content) {
      if (b.type === "text") {
        if (b.text !== "") texts.push(b.text);
      } else if (b.type === "thinking") {
        // **回放要两个条件同时成立**（review 三轮 P1 + 四轮 P1）：
        //   ① **同源**——`signature` 是 provider 不透明数据，只对同 provider + 同 api + 同 model 有意义。
        //      跨源回放实测会把上一家的 `reasoning_content` 原样发给下一家（DeepSeek/GLM 的历史切到
        //      gpt-4.1 就是这样），轻则 400，重则违反签名不得跨家使用的契约。判据照 pi 的
        //      `transform-messages.ts`：三元组全等才算同源。
        //   ② **有合法签名**——同源而没签名（「未收口就报错」留下的半截思考，签名还没到）不知道该写回哪个字段，
        //      就说明它不是可回放数据；兜底成某个字段名等于把半截思考发出去。
        // 两个条件写在**同一个** if 里而不是先存进 `const replayable`：
        // `isReasoningField` 是类型守卫，存成布尔值之后 TS 的窄化就丢了，
        // 下面那行 `const field = b.signature` 会退回 `string | undefined`（tsc 当场判红）。
        if (!isSameOrigin(b.origin, model) || !isReasoningField(b.signature)) {
          // 不可回放就**丢掉**，也不并进正文（与 pi 的 `transform-messages.ts` 同一取舍）：
          // 可读的思考当正文发过去，下一家会把它当成自己说过的可见回复，往下接着「想出声」。
          continue;
        }
        const field = b.signature;
        const bucket = reasoning.get(field) ?? [];
        bucket.push(b.thinking);
        reasoning.set(field, bucket);
      } else if (b.type === "tool_use") {
        toolCalls.push({ id: b.id, type: "function", function: { name: b.name, arguments: toRequestJson(b.input ?? {}) } });
      }
    }
    // 没有正文也没有工具调用：整条不发——`content: null` 又没有 `tool_calls` 的 assistant 消息各家会拒。
    // 只剩可回放的思考时同样不发（模型某一轮只出了 reasoning，或截在思考里）：思考是挂在一条有内容的消息上带回去的，
    // 单独一条发出去就是那条会被拒的消息，而它留在 transcript 里，之后每次请求都带着它
    if (texts.length === 0 && toolCalls.length === 0) return [];
    const text = texts.join(TEXT_BLOCK_SEPARATOR);
    const out: Record<string, unknown> = { role: "assistant", content: text === "" ? null : text };
    // **原样带回上一轮的思考**：Z.AI Coding Plan、MiniMax M2.x 这类开着 preserved thinking 的家，
    // 工具结果回来时缺了它，服务端的 tool loop 就不闭合（2026-08-28 review P0 的根因）。
    for (const [field, parts] of reasoning) out[field] = parts.join("\n");
    // 没有思考可带、而这家又要求字段在场时，补一个**空串**——补的是字段在不在。
    // 命中这条的两种情形：① DeepSeek 的协议要求；② 2026-08-28 之前落盘的老会话里没有 thinking 块。
    if (alwaysSendReasoningField && model.capabilities?.reasoning === true && out["reasoning_content"] === undefined) {
      out["reasoning_content"] = "";
    }
    if (toolCalls.length > 0) out.tool_calls = toolCalls;
    return [out];
  }

  // user:tool_result 块 → role:"tool" 消息(OpenAI 的格式);其余合成一条 user
  const out: Record<string, unknown>[] = [];
  const parts: Record<string, unknown>[] = [];
  // **目录说这款不收图，图就省掉、换一句话告诉模型，不抛**——用户贴的、工具带回的同一做法。
  // 抛不得：图进来的那一刻已经入账（用户输入在调模型之前就 message_end 落盘了），之后每次请求都带着它，
  // 抛一次就每次都抛，换个不收图的模型会话就卡死，压缩摘要走同一方言也一样。
  const vision = model.capabilities?.vision === true;
  const imagePart = (img: { mimeType: string; data: string }): Record<string, unknown> => ({
    type: "image_url",
    image_url: { url: `data:${img.mimeType};base64,${img.data}` },
  });
  for (const b of m.content) {
    if (b.type === "tool_result") {
      out.push({
        role: "tool",
        tool_call_id: b.tool_use_id,
        // 模型面全英文（review 2026-09-07：此前是中文「[工具执行失败]」，而当时这是唯一方言的必经之路）
        content: b.is_error ? `[tool execution failed]\n${b.content}` : b.content,
      });
      // 工具带回的图（`ProviderToolResultBlock.images`）：OpenAI 的 role:"tool" 只收文本，图走紧随其后的那条 user 消息，
      // 编码与用户贴图同一条路，并标一句它来自哪次调用（2026-09-09 拍板接上；此前静默丢弃）。
      if (b.images !== undefined && b.images.length > 0) {
        const noun = `${b.images.length} image${b.images.length === 1 ? "" : "s"} returned by tool call ${b.tool_use_id}`;
        if (!vision) {
          parts.push({ type: "text", text: `[${noun} omitted: model does not accept image input]` });
        } else {
          parts.push({ type: "text", text: `[${noun}]` });
          for (const img of b.images) parts.push(imagePart(img));
        }
      }
    } else if (b.type === "text") {
      parts.push({ type: "text", text: b.text });
    } else if (b.type === "image") {
      parts.push(vision ? imagePart(b) : { type: "text", text: USER_IMAGE_OMITTED });
    }
  }
  if (parts.length > 0) {
    const textOnly = parts.every((p) => p.type === "text");
    out.push({ role: "user", content: textOnly ? parts.map((p) => p.text as string).join(TEXT_BLOCK_SEPARATOR) : parts });
  }
  return out;
}

/* ─────────────── 响应流:chunk → ProviderEvent(块三拍) ─────────────── */

type OpenAiChunk = {
  choices?: {
    delta?: {
      content?: string | null;
      /**
       * 思考通道。**字段名各家不统一**：`reasoning_content`（deepseek / kimi / zai / 多数国内家）、
       * `reasoning`（openrouter 一系）、`reasoning_text`（llama.cpp 一系）。
       * 收到哪个就记住哪个（进 `ThinkingBlock.signature`），下一轮原样写回同一个字段——
       * 写错字段等于没带回去（字段名单与做法都对齐 pi 的 `openai-completions.ts`）。
       */
      reasoning_content?: string | null;
      reasoning?: string | null;
      reasoning_text?: string | null;
      /** 后续分片里各家会发 `id: null`、`arguments: null`、或者每段都重发同一个 `id`——字段都可能是 null（`Turn.feed`）。 */
      tool_calls?: { index?: number | null; id?: string | null; function?: { name?: string | null; arguments?: string | null } | null }[];
    };
    finish_reason?: string | null;
    /** Kimi（moonshot）把 usage 报在这里，不在顶层。 */
    usage?: OpenAiUsage | null;
  }[];
  usage?: OpenAiUsage | null;
  /** 网关在流里发的错误。形状各家不一：`code` 可能是字符串（`rate_limit_exceeded`）也可能是 HTTP 状态数（`429`）。 */
  error?: OpenAiStreamError | null;
};

type OpenAiUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** OpenAI 系：缓存命中的输入。 */
  prompt_tokens_details?: { cached_tokens?: number } | null;
  /** DeepSeek：缓存命中的输入（miss 那半就是普通输入，不另记）。 */
  prompt_cache_hit_tokens?: number;
};

type OpenAiStreamError = { message?: string | null; type?: string | null; code?: string | number | null };

/**
 * 一轮响应的状态机 + 定稿累积。
 * 块不变量(dialect.ts ①②)由 `ensure`/`close`/`advance` 保证:同一时刻至多一个块打开,end 必配 start。
 *
 * **工具参数边生成边发，但同一时刻只发一个调用**：多个调用的片段可以交错到达，而块必须一个接一个。所以按第一次出现的顺序，
 * 最早还没发完的那个（`live`）来一段发一段，其余的攒在 `calls` 里；`live` 收全了、又有别的东西等着，才收口换下一个。
 */
class Turn {
  private open: "text" | "thinking" | null = null;
  private blocks: ContentBlock[] = [];
  private textBuf = "";
  /** 思考也要**缓冲**：只转发事件而不攒起来，定稿里就没有这一块，下一轮也就带不回去。 */
  private thinkingBuf = "";
  /** 这一轮的思考来自哪个字段。缺省用最通行的那个。 */
  private reasoningField: ReasoningField = "reasoning_content";
  /**
   * 这一轮的工具调用，按**第一次出现**的顺序。片段按归属键累积（`feed`），流结束时才解析（`finish`）——
   * 多个调用的片段可以交错到达（index 0、1、0、1），切到下一个调用时前一个还没收全。
   * `synthetic`：上游没给 id，先用自造的占位；之后的片段带来真 id 就换上（真 id 到之前不开始发事件，所以换得了）。
   * `closed`：它的事件已经发完（发过 `toolcall_end`）。
   */
  private calls: { id: string; synthetic: boolean; index: number | undefined; name: string; args: string; closed: boolean }[] = [];
  /** 正在实时发的那个调用：发过 `toolcall_start`、还没发 `toolcall_end`。 */
  private live: Turn["calls"][number] | null = null;
  /** `live` 还没收全时到的正文与思考：等它收口再发。 */
  private held: { kind: "text" | "thinking"; text: string }[] = [];
  /** 最近一次收到片段的调用：既没 index 也没 id 的片段接在它后面。 */
  private lastCall: Turn["calls"][number] | null = null;
  /** 这一轮无效（参数不可解析、到最后都没有名字）、被丢掉的工具调用数（`finish` 判「要工具却一个都没有」时报出来）。 */
  private dropped = 0;
  private pendingWarnings: ProviderEvent[] = [];
  private usage: Usage | null = null;
  private stop: StopReason = "end_turn";
  /** finish_reason 说这一轮不是正常收尾（内容过滤、服务端推理异常）：`finish` 交这个错误，不交定稿。 */
  private stopError: AgentError | null = null;
  /** 上游报过 finish_reason：内容已经完整，之后即便没等到 `[DONE]` 也算正常收尾。 */
  finished = false;

  constructor(private readonly model: Model) {}

  *feed(chunk: OpenAiChunk): Generator<ProviderEvent> {
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;

    for (const field of REASONING_FIELDS) {
      const chunkText = delta?.[field];
      if (chunkText == null || chunkText === "") continue;
      this.reasoningField = field; // 记住来源字段：回传要写回同一个
      yield* this.speak("thinking", chunkText);
      break; // 有的端点同一段思考在两个字段里各发一份，别累加两遍
    }
    if (delta?.content != null && delta.content !== "") {
      yield* this.speak("text", delta.content);
    }
    for (const tc of delta?.tool_calls ?? []) {
      const id = typeof tc.id === "string" && tc.id !== "" ? tc.id : undefined;
      const index = typeof tc.index === "number" ? tc.index : undefined;
      const name = typeof tc.function?.name === "string" && tc.function.name !== "" ? tc.function.name : undefined;
      // **这一段归哪个调用**。各家服务端的分片形状不一：每段都重发同一个 id、后续段发 `id: null` / `name: null` /
      // `arguments: null`、多个调用的片段交错（index 0、1、0、1）。所以：
      //   · 有 `index` 按 index（OpenAI 流式协议的归属键），找不到再按 id；
      //   · 没有 index 按非空 id；
      //   · 两样都没有：接在最近收到片段的那个调用后面。
      // **新调用只由新的 index、新的非空 id 开**；两样都没有、前面也没有可接的调用时，带名字的片段才开一个，
      // id 与 name 都是 null 的无主片段丢掉并告警。
      const lastCall = index === undefined && id === undefined ? (this.lastCall ?? undefined) : undefined;
      let call =
        (index !== undefined ? this.calls.find((c) => c.index === index) : undefined) ??
        (id !== undefined ? this.calls.find((c) => c.id === id) : undefined) ??
        lastCall;
      if (call === undefined) {
        if (index === undefined && id === undefined && name === undefined) {
          const fragment = typeof tc.function?.arguments === "string" ? tc.function.arguments : "";
          this.pendingWarnings.push({
            type: "warning",
            code: "tool_call_fragment_dropped",
            message: "收到一段没有 index、id、name 的工具调用片段，前面也没有可接的调用：已丢弃",
            toolCall: { args: fragment },
          });
          yield* this.takeWarnings();
          continue;
        }
        call = { id: id ?? `call_${crypto.randomUUID()}`, synthetic: id === undefined, index, name: name ?? "", args: "", closed: false };
        this.calls.push(call);
      } else {
        if (call.name === "" && name !== undefined) call.name = name; // 名字晚一段才到
        if (call.index === undefined && index !== undefined) call.index = index; // 先按 id 认上的，记下 index，后续只带 index 的片段才找得回来
        if (call.synthetic && id !== undefined) {
          call.id = id; // 真 id 晚一段才到
          call.synthetic = false;
        }
      }
      // `arguments: null` 是「这段没有参数」，不是字面量 "null"
      const args = tc.function?.arguments;
      this.lastCall = call;
      if (typeof args === "string" && args !== "") {
        if (!call.closed) {
          call.args += args;
          if (call === this.live) yield { type: "toolcall_delta", argsText: args };
        } else if (args.trim() !== "") {
          // 收口时它已经是一个完整的 JSON 对象，后面再接什么都解不开
          yield {
            type: "warning",
            code: "tool_call_fragment_dropped",
            message: `工具调用 '${call.name}' 的参数已经收全，又来了一段：已丢弃`,
            toolCall: { id: call.id, name: call.name, args },
          };
        }
      }
      yield* this.advance();
    }
    if (choice?.finish_reason != null) {
      const mapped = mapStop(choice.finish_reason);
      if (typeof mapped === "string") this.stop = mapped;
      else this.stopError = mapped.error;
      this.finished = true;
    }
    const usage = chunk.usage ?? choice?.usage; // 顶层没有再看 choice 里（Kimi）
    if (usage != null) {
      // 缓存命中：两种上报形状择一（OpenAI 系 / DeepSeek）。没报就不带字段——不冒充报了账。
      const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens;
      this.usage = {
        inputTokens: usage.prompt_tokens ?? 0,
        outputTokens: usage.completion_tokens ?? 0,
        ...(typeof cached === "number" ? { cachedInputTokens: cached } : {}),
      };
    }
  }

  /**
   * 收尾:关掉未收口的块;工具调用到这时才定稿。还没发过事件的按第一次出现的顺序,每个发一组 start / delta / end(参数已收全),
   * 其中无效的(参数不可解析、到最后都没有名字)只告警、不发事件。实时发过的那些不再发;参数不可解析时告警由壳发
   * (它在 `toolcall_end` 上用同一个判据),这里只记数。无效的都不进定稿;最后发 done。
   */
  *finish(): Generator<ProviderEvent> {
    yield* this.closeLive();
    yield* this.close();
    // 上游以异常原因收尾：已流出的正文由壳留进失败消息，工具调用不交出去（这一轮不算数，不该执行）
    if (this.stopError !== null) {
      yield { type: "error", error: this.stopError };
      return;
    }
    for (const call of this.calls) {
      const parsed = call.name === "" ? null : parseArgs(call.args);
      if (parsed === null) {
        this.dropped += 1;
        if (call.closed) continue;
        yield {
          type: "warning",
          code: "tool_call_dropped",
          message: call.name === "" ? "工具调用到最后都没有名字,已丢弃(未执行)" : `工具调用 '${call.name}' 的参数 JSON 不可解析,已丢弃(未执行)`,
          // 原样带出去：它不进定稿，循环据此记一条观测事实（自造的占位 id 不算上游给的）
          toolCall: { ...(call.synthetic ? {} : { id: call.id }), ...(call.name !== "" ? { name: call.name } : {}), args: call.args },
        };
        continue;
      }
      if (!call.closed) {
        yield { type: "toolcall_start", toolCallId: call.id, name: call.name };
        if (call.args !== "") yield { type: "toolcall_delta", argsText: call.args };
        yield { type: "toolcall_end" };
      }
      this.blocks.push({ type: "tool_use", id: call.id, name: call.name, input: parsed });
    }
    yield* this.takeWarnings();
    // 有能执行的工具调用、上游却说 stop：照 tool_use 交（pi 同样兜底）。工具一定会被执行，
    // 交 end_turn 的话结果入了账却不回给模型，这条 reply 以 completed 收场、模型从没看到结果。
    if (this.stop === "end_turn" && this.blocks.some((b) => b.type === "tool_use")) this.stop = "tool_use";
    // 上游说「要调工具」（finish_reason: tool_calls），却一个能执行的调用都没有（参数全不可解析、或压根没发）：
    // 不能当成 tool_use 交出去——循环会拿着一条空的助手消息再来一轮，模型再要、再丢，空转到迭代上限，用户始终看不到回复。
    // 当成可重试的协议错误：重试大概率拿到完整的调用；重试用完就把错误交给用户。
    if (this.stop === "tool_use" && !this.blocks.some((b) => b.type === "tool_use")) {
      const why = this.dropped > 0 ? `${this.dropped} 个工具调用无效（参数不可解析或没有名字），已丢弃` : "响应里没有工具调用";
      yield { type: "error", error: agentError("provider", "protocol", `上游说要调用工具（finish_reason: tool_calls），但${why}`, true) };
      return;
    }
    const message: AssistantMessage = {
      role: "assistant",
      content: this.blocks,
      stopReason: this.stop,
      usage: this.usage, // null = 上游没报,**不填 0 冒充报了账**
      model: { provider: this.model.provider, id: this.model.id },
    };
    yield { type: "done", message };
  }

  /** 正文或思考来了一段。工具参数正收到一半就先攒着；已经收全就收口，照常发。 */
  private *speak(kind: "text" | "thinking", text: string): Generator<ProviderEvent> {
    if (this.live !== null) {
      if (!isCompleteArgs(this.live.args)) {
        this.held.push({ kind, text });
        return;
      }
      yield* this.closeLive();
    }
    yield* this.ensure(kind);
    if (kind === "text") {
      this.textBuf += text;
      yield { type: "text_delta", text };
    } else {
      this.thinkingBuf += text;
      yield { type: "thinking_delta", text };
    }
  }

  /**
   * 该实时发哪个调用：正在发的收全了、后面又有等着的，就收口；没有正在发的，就开最早还没发完的那个。
   * 名字与真 id 到齐才开——`toolcall_start` 发出去就改不了，而工具结果要按这个 id 回传。始终不齐的留给 `finish`。
   */
  private *advance(): Generator<ProviderEvent> {
    if (this.live !== null) {
      const waiting = this.calls.some((c) => !c.closed && c !== this.live);
      if (!waiting || !isCompleteArgs(this.live.args)) return;
      yield* this.closeLive();
    }
    const next = this.calls.find((c) => !c.closed);
    if (next === undefined || next.synthetic || next.name === "") return;
    yield* this.close();
    this.live = next;
    yield { type: "toolcall_start", toolCallId: next.id, name: next.name };
    if (next.args !== "") yield { type: "toolcall_delta", argsText: next.args };
    yield* this.advance(); // 等着的可能早就收全了：接着看下一个
  }

  private *closeLive(): Generator<ProviderEvent> {
    if (this.live === null) return;
    this.live.closed = true;
    this.live = null;
    yield { type: "toolcall_end" };
    const held = this.held;
    this.held = [];
    for (const h of held) yield* this.speak(h.kind, h.text);
  }

  private *ensure(kind: "text" | "thinking"): Generator<ProviderEvent> {
    if (this.open === kind) return;
    yield* this.close();
    this.open = kind;
    yield kind === "text" ? { type: "text_start" } : { type: "thinking_start" };
  }

  private *close(): Generator<ProviderEvent> {
    const open = this.open;
    this.open = null;
    if (open === "text") {
      if (this.textBuf.length > 0) this.blocks.push({ type: "text", text: this.textBuf });
      this.textBuf = "";
      yield { type: "text_end" };
    } else if (open === "thinking") {
      // 思考**进 content**，并把来源字段名当作不透明签名一起存下（与 MessageAccumulator 同款取舍）。
      // `origin` 也必须在这里盖：**两处构造 thinking 块的地方一个都不能漏**——
      // 漏一处的后果不是「少个字段」，而是同源被误判成跨源、回放被静默降级（写这条时实测判红）。
      if (this.thinkingBuf.length > 0) {
        this.blocks.push({
          type: "thinking",
          thinking: this.thinkingBuf,
          signature: this.reasoningField,
          origin: { provider: this.model.provider, api: this.model.api, model: this.model.id },
        });
      }
      this.thinkingBuf = "";
      yield { type: "thinking_end", signature: this.reasoningField };
    }
    yield* this.takeWarnings();
  }

  private *takeWarnings(): Generator<ProviderEvent> {
    const w = this.pendingWarnings;
    this.pendingWarnings = [];
    yield* w;
  }
}

/** 参数是不是已经收全：一个完整的 JSON 对象。空串不算——可能只是还没开始给。先看末尾是不是 `}`，免得每段都解析一遍。 */
function isCompleteArgs(args: string): boolean {
  return args.trimEnd().endsWith("}") && parseArgs(args) !== null;
}

/**
 * finish_reason → 收尾方式。异常原因不当正常结束（映射照 pi 的 `mapStopReason`）：
 *   · 内容过滤类（`content_filter`；GLM 的 `sensitive`）→ 不可重试的错误——同样的输入多半还会被拦；
 *   · 服务端推理异常类（GLM 的 `network_error`；OpenRouter 的 `error`）→ 可重试的 server 错误。
 * 认不出的值仍按 `end_turn`：新出现的「正常收尾」叫法比新出现的故障常见，判成错误会把能用的回复丢掉。
 */
function mapStop(reason: string): StopReason | { error: AgentError } {
  switch (reason) {
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
    case "sensitive":
      return { error: agentError("provider", "content_filter", `上游以 finish_reason: ${reason} 收尾：输出被内容安全过滤拦下`, false) };
    case "network_error":
    case "error":
      return { error: agentError("provider", "server", `上游以 finish_reason: ${reason} 收尾：服务端推理异常`, true) };
    default:
      return "end_turn"; // "stop"、"end" 与其余未知值
  }
}

export function parseArgs(raw: string): Record<string, unknown> | null {
  const s = raw.trim();
  if (s === "") return {};
  try {
    const v: unknown = JSON.parse(s);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/* ─────────────── SSE 解析(逐行,跨 chunk 缓冲) ─────────────── */

export async function* sseLines(body: ReadableStream<Uint8Array>, idle: IdleWatch): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await idle.wait(reader.read());
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trimEnd();
        buf = buf.slice(nl + 1);
        if (line.startsWith("data:")) yield line.slice(5).trim();
      }
    }
    const tail = buf.trimEnd();
    if (tail.startsWith("data:")) yield tail.slice(5).trim();
  } finally {
    // 被掐掉（空闲到点 / 外层中止）时挂着的那次 read 还没回来：先 cancel 让它收场、放掉连接，再解锁
    if (idle.signal.aborted) await reader.cancel(idle.signal.reason).catch(() => {});
    reader.releaseLock();
  }
}

/**
 * 一次请求的空闲计时（`STREAM_IDLE_TIMEOUT_MS`）。**只在等字节的时候计**——等响应头、每一次 `read()`：
 * 消费方处理事件（emit、渲染）花的时间不算，否则慢的订阅者会让一条好好的流被当成空闲掐掉。
 * 到点就 abort 自己的 controller；`signal` 是它与外层 signal 的合并，交给 fetch，也是 `wait` 赛跑的对手——
 * 假的或不认 signal 的 body 也掐得断。
 */
export class IdleWatch {
  private readonly own = new AbortController();
  readonly signal: AbortSignal;

  constructor(
    private readonly ms: number,
    outer: AbortSignal | undefined,
  ) {
    this.signal = outer === undefined ? this.own.signal : AbortSignal.any([outer, this.own.signal]);
  }

  /** 空闲计时到点过（与外层中止区分：外层中止归 aborted，这个归可重试的 timeout）。 */
  get fired(): boolean {
    return this.own.signal.aborted;
  }

  /** 等 `p`，最多等 `ms`；合并的 signal 先到就以它的 reason 拒绝。 */
  wait<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(this.signal.reason);
      };
      const timer = setTimeout(() => this.own.abort(new DOMException("stream idle timeout", "TimeoutError")), this.ms);
      if (this.signal.aborted) onAbort();
      else this.signal.addEventListener("abort", onAbort, { once: true });
      // 输掉赛跑之后 p 的结局也要有人接（晚到的 rejection 不能变成 unhandled），所以总是挂两个处理
      p.then(
        (v) => {
          clearTimeout(timer);
          this.signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(timer);
          this.signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  }
}

/* ─────────────── 错误归类 ─────────────── */

/**
 * 明确的「上下文超限」说法（照 pi 的 `utils/overflow.ts` 收集的各家原文，只留 OpenAI 兼容生态里会遇到的）。
 * **只认这些短语**：裸的 context / length / token 会把「string too long」「max_tokens is too large」这类参数错误
 * 当成撞窗，触发一次白压缩还照样失败。
 */
const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /prompt (?:is )?too long/i, // Anthropic 系、z.ai
  /prompt exceeds max length/i, // z.ai 国内站（code 1261）
  /exceeds the context window/i, // OpenAI
  /maximum context length/i, // OpenAI 兼容网关、DeepSeek、OpenRouter、Mistral
  /context[_ ]length[_ ]exceeded/i, // OpenAI 的错误码、通用说法
  /context window exceed/i, // MiniMax（exceeds limit）、LiteLLM（exceeded）
  /exceeded model token limit/i, // Kimi
  /input token length too long/i, // Kimi（现行错误码文档的写法，400 invalid_request_error）
  /model_context_window_exceeded/i, // z.ai
  /maximum prompt length is \d+/i, // xAI
  /reduce the length of the messages/i, // Groq
  /exceeds (?:the )?maximum allowed input length/i, // OpenRouter
  /is longer than the model'?s context length/i, // Together
  /exceeds the available context size/i, // llama.cpp
  /greater than the context length/i, // LM Studio
  /range of input length should be/i, // DashScope / Qwen
];

/** 限流的说法偶尔也带 token 字样（「too many tokens per minute」），先排除。 */
const NOT_OVERFLOW = /rate.?limit|too many requests/i;

export function isContextOverflowText(text: string): boolean {
  return !NOT_OVERFLOW.test(text) && CONTEXT_OVERFLOW_PATTERNS.some((p) => p.test(text));
}

/**
 * HTTP 错误（三个方言共用）。401 / 403 凭据；408 超时；413 请求体太大（与撞窗同一种处理）；429 限流；≥ 500 可重试；
 * 400 且正文是明确的超限说法（`isContextOverflowText`）是撞窗。其余 400 / 402 / 404（模型不存在、这个账号用不了）都是改了请求才会好的，不可重试。
 * 可等的几种带上服务端要求的等待（`retryAfterMs`）。
 * `permanentRateLimit`：这家「等多久都不会好」的 429 怎么从正文认出来（Anthropic 的月度消费上限）——认出来就不重试；不给则一律可重试。
 */
export async function classifyHttp(res: Response, permanentRateLimit?: (body: string) => boolean): Promise<AgentError> {
  const text = await res.text().catch(() => "");
  const msg = `HTTP ${res.status}:${text.slice(0, 500)}`;
  const waitHint = (e: AgentError): AgentError => {
    const ms = retryAfterMs(res.headers, res.status === 429);
    return ms === undefined ? e : { ...e, retryAfterMs: ms };
  };
  if (res.status === 401 || res.status === 403) return agentError("provider", "auth", msg, false);
  if (res.status === 408) return waitHint(agentError("provider", "timeout", msg));
  // 413：请求体太大，与上下文超限同一种处理——应急压缩一次再来
  if (res.status === 413) return agentError("provider", "context_overflow", msg, false);
  if (res.status === 429) {
    if (permanentRateLimit?.(text) === true) return agentError("provider", "rate_limit", msg, false);
    return waitHint(agentError("provider", "rate_limit", msg));
  }
  if (res.status >= 500) return waitHint(agentError("provider", "server", msg));
  if (res.status === 400 && isContextOverflowText(text)) return agentError("provider", "context_overflow", msg, false);
  return agentError("provider", "protocol", msg, false);
}

/**
 * 服务端要求的等待（毫秒）。按优先级：`retry-after-ms`（OpenAI 系）、`retry-after`（秒数或 HTTP 日期）；
 * 都没有且是 429 时，取 OpenAI 系限流 reset 头（`x-ratelimit-reset-requests` / `-tokens`，形如 `1s`、`6m0s`、`20ms`）里较晚的那个。
 * 认不出或已过期返回 undefined——不编一个等待时长。封顶归 loop。
 */
export function retryAfterMs(headers: Headers, rateLimited: boolean): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms !== null && /^\s*\d+(?:\.\d+)?\s*$/.test(ms)) return positive(Number.parseFloat(ms));
  const after = headers.get("retry-after");
  if (after !== null) {
    if (/^\s*\d+(?:\.\d+)?\s*$/.test(after)) return positive(Number.parseFloat(after) * 1000);
    const at = Date.parse(after);
    if (!Number.isNaN(at)) return positive(at - Date.now());
  }
  if (!rateLimited) return undefined;
  const resets = ["x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]
    .map((h) => headers.get(h))
    .map((v) => (v === null ? undefined : durationMs(v)))
    .filter((v): v is number => v !== undefined);
  return resets.length === 0 ? undefined : positive(Math.max(...resets));
}

const positive = (ms: number): number | undefined => (Number.isFinite(ms) && ms > 0 ? Math.ceil(ms) : undefined);

/** `1h2m3.5s`、`6m0s`、`20ms` 这类时长串 → 毫秒；不是这个形状返回 undefined。 */
function durationMs(s: string): number | undefined {
  const text = s.trim();
  if (!/^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/.test(text)) return undefined;
  const unit = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 } as const;
  let total = 0;
  for (const [, n, u] of text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) total += Number.parseFloat(n!) * unit[u as keyof typeof unit];
  return total;
}

/**
 * 流里的 `error` 段：按 `code` / `type` 分。限流、过载、5xx 类可重试；上下文超限是撞窗；
 * 余额 / 额度用完（`insufficient_quota`、`credit_balance_exhausted`）是**不重试的**限流——等多久都不会好，
 * 与 Anthropic 月度消费上限同一处理（用户 2026-12-08 拍板；实测 OpenAI 余额用完是 200 之后流里的这个错误，不是 429）；
 * 其余是不可重试的协议错误。
 * 不看 `message` 的措辞猜可不可重试——那是给人看的，各家写法不一。Responses 方言的流内错误也用它（那边的错误码是同一套）。
 */
export function classifyStreamError(err: OpenAiStreamError): AgentError {
  const msg = err.message ?? "上游在流中报错";
  const tag = `${err.type ?? ""} ${typeof err.code === "string" ? err.code : ""}`;
  const status = typeof err.code === "number" ? err.code : undefined;
  if (isContextOverflowText(tag)) return agentError("provider", "context_overflow", msg, false);
  if (/insufficient.?quota|credit.?balance.?exhausted/i.test(tag)) return agentError("provider", "rate_limit", msg, false);
  if (status === 429 || /rate.?limit|too.?many.?requests/i.test(tag)) return agentError("provider", "rate_limit", msg);
  if (status === 408) return agentError("provider", "timeout", msg);
  if ((status !== undefined && status >= 500) || /overload|server.?error|server.?busy|unavailable|internal.?error/i.test(tag)) {
    return agentError("provider", "server", msg);
  }
  return agentError("provider", "protocol", msg, false);
}

/**
 * fetch / 读流抛出的归类。**先看 signal，不看异常长什么样**：被中止时各运行时拒绝的值不一
 * （`signal.reason` 原样、或包一层 AbortError），按异常类型猜会把中止当成网络故障去重试。
 *   · 外层 signal 中止了 → aborted（调用方取消、run 超时都走这条，后者由 loop 折成 `error{timeout}`）；
 *   · 只是空闲计时到点 → 可重试的 timeout（连接当作已断）；
 *   · 其余 → network，可重试（fetch 的连接失败是 TypeError——「再试一次可能就好了」）。
 */
export function classifyThrown(e: unknown, outer?: AbortSignal, idle?: IdleWatch): AgentError {
  if (outer?.aborted === true || isAbort(e)) return agentError("provider", "aborted", "请求被中止", false);
  if (idle?.fired === true) return agentError("provider", "timeout", `流空闲 ${STREAM_IDLE_TIMEOUT_MS / 1000}s 没有收到任何数据，已中止这次请求`);
  return agentError("provider", "network", errText(e));
}

/** AbortError 形状的中止（含 `AbortReason`）。 */
export function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === "AbortError";
}

/* ═══════════════════ 内建 provider:kimi / deepseek ═══════════════════ */

export type BuiltinProviderOptions = {
  /** 覆盖端点(自建网关/代理)。kimi 另认 ECHO_LLM_BASE_URL 环境变量。 */
  baseUrl?: string;
  /** 测试注入。 */
  fetchFn?: typeof fetch;
};

/* 各家认的 key 环境变量,**按声明顺序择一**。名字只在这里写一次:provider 读它,`BUILTIN_PROVIDER_KEY_ENV` 汇总它。 */
const KIMI_KEY_ENV = ["MOONSHOT_API_KEY", "ECHO_LLM_API_KEY"] as const;
const OPENAI_KEY_ENV = ["OPENAI_API_KEY", "ECHO_LLM_API_KEY"] as const;
const ZAI_KEY_ENV = ["ZAI_CODING_CN_API_KEY", "ZHIPU_API_KEY", "ECHO_LLM_API_KEY"] as const;
const MINIMAX_KEY_ENV = ["MINIMAX_API_KEY", "ECHO_LLM_API_KEY"] as const;
const DEEPSEEK_KEY_ENV = ["DEEPSEEK_API_KEY"] as const;
/** Anthropic 那家（`anthropic.ts`）的。名字仍只在这里写一次，下面的汇总才不会漏掉它。 */
export const ANTHROPIC_KEY_ENV = ["ANTHROPIC_API_KEY"] as const;

/**
 * 内建 provider 认的全部 key 环境变量（2026-11-15）。产品起子进程跑模型给的命令时（coding 的 shell 工具）据此剥掉——
 * 模型的 key 不该落到一条被注入的 `curl … $DEEPSEEK_API_KEY` 手里。只列 echo 自己认的：用户别的 token
 * （`GITHUB_TOKEN`、`NPM_TOKEN`）是命令真要用的，不在这里。
 */
export const BUILTIN_PROVIDER_KEY_ENV: readonly string[] = Object.freeze([
  ...new Set([...KIMI_KEY_ENV, ...OPENAI_KEY_ENV, ...ZAI_KEY_ENV, ...MINIMAX_KEY_ENV, ...DEEPSEEK_KEY_ENV, ...ANTHROPIC_KEY_ENV]),
]);

/** 从环境变量取 key,**按声明顺序择一**。resolve 报告「配好了没」——undefined = 未配置,上层诚实拒跑。 */
export function envApiKey(names: readonly string[]): ProviderAuth {
  return {
    apiKey: {
      async resolve() {
        for (const name of names) {
          const v = readEnv(name);
          if (v !== undefined && v !== "") return { apiKey: v, env: name };
        }
        return undefined;
      },
    },
  };
}

function readEnv(name: string): string | undefined {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
}

/**
 * Kimi(moonshot)。key:`MOONSHOT_API_KEY` / `ECHO_LLM_API_KEY` 择一(与 EDD 同口径)。
 *
 * 目录按 2026-12-24 官方文档（platform.kimi.com）：现役三款，K3、K3.1 Pro 与它的高速版。K2.x 全系列
 * （`kimi-k2.7-code`、`kimi-k2.7-code-highspeed`、`kimi-k2.6`）官方写明 2026 年 12 月底全面下线、11-01 之后注册的
 * 账号已经用不了，所以摘掉。
 * 三款都是 1,048,576 上下文，思考走 `reasoning_content`、**关不掉**；深度是请求顶层的 `reasoning_effort` low / high / max，
 * 缺省 `max`，目录映射 `LOW_HIGH_MAX_FOLD`。高速版官方只说「参数相同」，收图没有单独写，按同一款算。
 * `.cn` 与 `.ai` 两站模型 id 相同，key 不通用。
 *
 * **不填 `maxOutputTokens`**：官方给的缺省 131,072 与上限 1,048,576 都是 `max_completion_tokens` 的口径，`max_tokens` 已标
 * deprecated；方言只在该字段有值时才发 `max_tokens`（见 `buildRequest`），留空即不发、由服务端用缺省——与 MiniMax 那条同一规矩。
 */
export function kimiProvider(opts: BuiltinProviderOptions = {}): Provider {
  const baseUrl = opts.baseUrl ?? readEnv("ECHO_LLM_BASE_URL") ?? "https://api.moonshot.cn/v1";
  return createProvider({
    id: "kimi",
    name: "Kimi (Moonshot)",
    baseUrl,
    auth: envApiKey(KIMI_KEY_ENV),
    // 目录里不止一个模型，不声明缺省的话 `await createAgent({ provider })` 会 fail-loud（D17 第 4 级）。
    // 留在 K3：官方把 K3.1 Pro 定位成更强的旗舰，但换缺省等于替所有没选过模型的人换一款；要用就 Ctrl+L 或 `--model`。
    defaultModelId: "kimi-k3",
    models: [
      { id: "kimi-k3", api: OPENAI_COMPLETIONS_API, name: "Kimi K3", capabilities: { reasoning: true, vision: true, contextWindow: 1_048_576 }, thinkingLevelMap: LOW_HIGH_MAX_FOLD },
      { id: "kimi-k3.1-pro", api: OPENAI_COMPLETIONS_API, name: "Kimi K3.1 Pro", capabilities: { reasoning: true, vision: true, contextWindow: 1_048_576 }, thinkingLevelMap: LOW_HIGH_MAX_FOLD },
      { id: "kimi-k3.1-pro-highspeed", api: OPENAI_COMPLETIONS_API, name: "Kimi K3.1 Pro HighSpeed", capabilities: { reasoning: true, vision: true, contextWindow: 1_048_576 }, thinkingLevelMap: LOW_HIGH_MAX_FOLD },
    ],
    api: createProviderStreams(openAiDialect({ baseUrl, ...(opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}) })),
  });
}

/**
 * GPT-5.6 的七档 `ThinkingLevel` → Responses 的 `reasoning`（目录数据，方言只合并）。官方各款模型页：`reasoning.effort`
 * 收 none / low / medium（缺省）/ high / xhigh / max。`off` 发 `none`（真关）；`minimal` 这三款不收，按最低档发 low。
 * 每一档都带上 `summary: "auto"`：浅合并会把方言缺省的 `reasoning`（只有 summary）整个换掉，不带的话选了档位就看不到思考的字。
 * 不选档位就只发 summary，深度由服务端按缺省（medium）跑。
 */
const responsesEffort = (level: "low" | "medium" | "high" | "xhigh" | "max"): Readonly<Record<string, unknown>> =>
  Object.freeze({ reasoning: Object.freeze({ effort: level, summary: "auto" }) });
const GPT_5_6_LEVELS = Object.freeze({
  off: Object.freeze({ reasoning: Object.freeze({ effort: "none" }) }),
  minimal: responsesEffort("low"), low: responsesEffort("low"), medium: responsesEffort("medium"),
  high: responsesEffort("high"), xhigh: responsesEffort("xhigh"), max: responsesEffort("max"),
});

/**
 * OpenAI 本家。key:`OPENAI_API_KEY`。**一个端点、两个方言**：按 `Model.api` 分派（`createProvider` 的 map 形式），baseUrl 同一个。
 *
 * **GPT-5.6 三档（Sol / Terra / Luna）走 Responses 方言**（2026-12-07，`openai-responses.ts`），有思考通道、档位见 `GPT_5_6_LEVELS`。
 * 此前它们在 Chat Completions 上：那里带工具调用时 `reasoning_effort` 只许 `none`（官方迁移指南：「Starting with GPT-5.4,
 * Chat Completions does not support tool calling with `reasoning_effort` values other than `none`」），本仓每个请求都带工具，
 * 只能把推理关掉当非推理模型用。三款的数按官方模型页（2026-12-07 核过）：1,050,000 上下文（其中输入至多 922,000）、
 * 128,000 输出上限（含推理 token，方言发成 `max_output_tokens`），收图。
 * Responses 方言 2026-12-08 用真 key 跑过一轮（三款各档位的请求体都被接受）；验到与没验到的见 `openai-responses.ts` 文件头。
 *
 * `gpt-4.1` / `gpt-4.1-mini` 留在 Chat Completions：原生非推理模型、`max_tokens` 原生可用。
 * `gpt-4o` / `gpt-4o-mini` 摘掉：2024 的一代，已被 4.1-mini / 5.6 Luna 覆盖，且 `gpt-4o-2024-05-13`
 * 快照 2026-10-23 关停。`gpt-5` / `gpt-5-mini` / `gpt-5-nano` 不进：2026-12-11 关停。
 * 只在 Responses 上有的模型这次一个没加（为什么，见决策记录 2026-12-07-openai-responses-dialect）。
 */
export function openaiProvider(opts: BuiltinProviderOptions = {}): Provider {
  const baseUrl = opts.baseUrl ?? "https://api.openai.com/v1";
  const fetchFn = opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {};
  const gpt56 = { reasoning: true, vision: true, contextWindow: 1_050_000, maxOutputTokens: 128_000 } as const;
  return createProvider({
    id: "openai",
    name: "OpenAI",
    baseUrl,
    auth: envApiKey(OPENAI_KEY_ENV),
    // 官方 Codex 模型文档：「If you are unsure, start with Sol」；Terra 给子代理类轻活，Luna 最便宜
    defaultModelId: "gpt-5.6-sol",
    models: [
      { id: "gpt-5.6-sol", api: OPENAI_RESPONSES_API, name: "GPT-5.6 Sol", capabilities: gpt56, thinkingLevelMap: GPT_5_6_LEVELS },
      { id: "gpt-5.6-terra", api: OPENAI_RESPONSES_API, name: "GPT-5.6 Terra", capabilities: gpt56, thinkingLevelMap: GPT_5_6_LEVELS },
      { id: "gpt-5.6-luna", api: OPENAI_RESPONSES_API, name: "GPT-5.6 Luna", capabilities: gpt56, thinkingLevelMap: GPT_5_6_LEVELS },
      { id: "gpt-4.1", api: OPENAI_COMPLETIONS_API, name: "GPT-4.1", capabilities: { contextWindow: 1_047_576, maxOutputTokens: 32_768, vision: true } },
      { id: "gpt-4.1-mini", api: OPENAI_COMPLETIONS_API, name: "GPT-4.1 mini", capabilities: { contextWindow: 1_047_576, maxOutputTokens: 32_768, vision: true } },
    ],
    api: {
      [OPENAI_COMPLETIONS_API]: createProviderStreams(openAiDialect({ baseUrl, ...fetchFn })),
      [OPENAI_RESPONSES_API]: createProviderStreams(openaiResponsesDialect({ baseUrl, ...fetchFn })),
    },
  });
}

/**
 * 七档 `ThinkingLevel` → 请求体参数（目录数据，方言不认字段名，见 `buildRequest`；review 2026-09-07 接上，
 * 2026-09-08 按官方文档刷全、值改成参数对象）。两张表各按各家文档：
 * - `LOW_HIGH_MAX_FOLD`：官方只给 `reasoning_effort` low / high / max、没给折法的（GLM 5.3 系、Kimi K3 系），两两一折。
 *   **没有 `off`**：这两家思考关不掉，不假装能关——那一档不发参数、服务端按缺省跑（壳据此显示「缺省」）。
 * - `DEEPSEEK_THINKING_LEVELS`：DeepSeek 官方自己给了兼容表（thinking_mode 指南：medium / high / **xhigh → high**），照抄；
 *   `minimal` 表里没有，按最低档发 low；服务端也认 medium / xhigh，但请求体只发文档里的三个值。
 *   `off` = `thinking: { type: "disabled" }`（官方能关；2026-09-08 用户拍板 `off` 要真关）。
 * 官方没给档位也没给开关的模型不填表，选了档位请求体一个字节不变；哪款为什么没有，看各家 provider 的 JSDoc。
 */
const effort = (level: "low" | "high" | "max"): Readonly<Record<string, unknown>> => Object.freeze({ reasoning_effort: level });
const THINKING_OFF: Readonly<Record<string, unknown>> = Object.freeze({ thinking: Object.freeze({ type: "disabled" }) });
const LOW_HIGH_MAX_FOLD = Object.freeze({
  minimal: effort("low"), low: effort("low"), medium: effort("high"), high: effort("high"), xhigh: effort("max"), max: effort("max"),
});
const DEEPSEEK_THINKING_LEVELS = Object.freeze({
  off: THINKING_OFF,
  minimal: effort("low"), low: effort("low"), medium: effort("high"), high: effort("high"), xhigh: effort("high"), max: effort("max"),
});

/**
 * 智谱 GLM 的 coding 端点（pi 那边叫 `zai-coding-cn`）。key:`ZAI_CODING_CN_API_KEY`。
 *
 * 目录按 2026-09-01 官方 Coding Plan 文档（docs.bigmodel.cn/cn/coding-plan/overview）：该端点**只真正
 * 服务两个模型** `glm-5.3` / `glm-5.3-flash`；旧 id 服务端静默改路由（`glm-5.1` / `glm-5.2` → 5.3，
 * `glm-4.7` / `glm-5-turbo` → 5.3-flash），`glm-4.5-air` 文档已不提。上一版那四条留着就是
 * 「选的是 A、跑的是 B」，所以整表换掉。该端点按订阅额度计费，不是按 token。
 *
 * **thinking 开着，且 `clear_thinking: false`**（2026-08-28：`ThinkingBlock` 落地之后的正解）。
 * 5.3 系 thinking **关不掉**（`type: "disabled"` 被拒，深度走 `reasoning_effort` low / high / max，缺省 max）；
 * preserved thinking 要求工具结果回来时原样带回上一轮 `reasoning_content`——方言两侧都做到了
 * （收时记来源字段进 `ThinkingBlock.signature`，发时写回同一个字段）。
 * `maxOutputTokens` 官方口径「128K」，沿用上一版（取自 pi 同一端点的目录）的 131_072。
 * 深度映射见上面的 `LOW_HIGH_MAX_FOLD`。
 */
export function zaiCodingProvider(opts: BuiltinProviderOptions = {}): Provider {
  const baseUrl = opts.baseUrl ?? "https://open.bigmodel.cn/api/coding/paas/v4";
  return createProvider({
    id: "zai-coding-cn",
    name: "Z.AI Coding CN (GLM)",
    baseUrl,
    auth: envApiKey(ZAI_KEY_ENV),
    // 官方旗舰；flash 是 1/10 价、唯一收图的那个
    defaultModelId: "glm-5.3",
    models: [
      { id: "glm-5.3", api: OPENAI_COMPLETIONS_API, name: "GLM-5.3", capabilities: { reasoning: true, contextWindow: 1_000_000, maxOutputTokens: 131_072 }, params: GLM_PARAMS, thinkingLevelMap: LOW_HIGH_MAX_FOLD },
      { id: "glm-5.3-flash", api: OPENAI_COMPLETIONS_API, name: "GLM-5.3-Flash", capabilities: { reasoning: true, vision: true, contextWindow: 1_000_000, maxOutputTokens: 131_072 }, params: GLM_PARAMS, thinkingLevelMap: LOW_HIGH_MAX_FOLD },
    ],
    api: createProviderStreams(openAiDialect({ baseUrl, ...(opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}) })),
  });
}

/**
 * MiniMax。key:`MINIMAX_API_KEY`。目录**只有 `MiniMax-M3`**，走 OpenAI 兼容端点。
 *
 * **为什么只有 M3、为什么 M2.x 不进来**（2026-08-30 用户拍板，review 二轮 P1；2026-09-01 按官方文档复核仍成立，
 * 含现役的 `MiniMax-M2.7` / `-highspeed`）：M2.x 的 thinking **关不掉**——不传 `reasoning_split` 时它混在正文的
 * `<think>` 里被当用户可见文本输出，传了则思考走 `reasoning_details` 字段（本方言只认 `REASONING_FIELDS` 那三个）
 * 且要求多轮工具调用时原样回传。留着它就是导出一个已知跑不对的模型。
 * **M3 官方明确可以关 thinking**（`thinking: { type: "disabled" }`；不传 = `adaptive`，开着），所以这一批不必先改
 * 消息契约：`params` 直发 disabled（形状与 GLM 那边**恰好相同**，共用同一个常量只是省一份字面量，
 * 不是在声称两家是同一套协议——各自依据各自厂商文档）。M3 收图（`image_url` / `video_url`），1M 上下文（官方保底 512K）。
 * 没有 `thinkingLevelMap`：chat completions 上 M3 只有 `thinking.type` 开关，没有深度档位（2026-09-08 查官方文档）。
 *
 * **`maxOutputTokens` 故意留空**：官方上限 524,288 是 `max_completion_tokens` 的口径，`max_tokens` 已标 legacy；
 * 而方言只在该字段有值时才发 `max_tokens`（见 `buildRequest`），留空即不发，由服务端用自己的默认值（官方建议 131,072）。
 * 上一版填的 131072 来自 pi 的 **Anthropic 目录**，被「假 fetch 无条件收下请求」的测试测成了绿——
 * **没确认准确上限之前，宁可不发也不发一个抄错的数**。
 *
 * **仍未经真 key 实跑验证**：本仓的 MiniMax 走 OpenAI 兼容方言（pi 那边走 `anthropic-messages`），
 * 假 fetch 只能证明请求体长什么样，证明不了端点接受它。base URL 按账号所在区可能要调
 * （国内站官方文档现在写的是 `https://api.minimax.cn/v1`，传 `minimaxProvider({ baseUrl })`；CLI 没有 `--base-url`）。
 * 不因为进了 CLI 清单就当它验证过。
 */
export function minimaxProvider(opts: BuiltinProviderOptions = {}): Provider {
  const baseUrl = opts.baseUrl ?? "https://api.minimax.io/v1";
  return createProvider({
    id: "minimax",
    name: "MiniMax",
    baseUrl,
    auth: envApiKey(MINIMAX_KEY_ENV),
    defaultModelId: "MiniMax-M3",
    models: [
      // 不标 `reasoning: true`：thinking 是关掉的，标了就是许诺一个本批并不打开的通道。
      // 不填 `maxOutputTokens`：理由见上，宁可不发 `max_tokens`。
      { id: "MiniMax-M3", api: OPENAI_COMPLETIONS_API, name: "MiniMax-M3", capabilities: { vision: true, contextWindow: 1_000_000 }, params: THINKING_DISABLED },
    ],
    api: createProviderStreams(openAiDialect({ baseUrl, ...(opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}) })),
  });
}

/**
 * DeepSeek。key:`DEEPSEEK_API_KEY`。目录按 2026-11-03 官方定价页（api-docs.deepseek.com/quick_start/pricing）+ 实测
 * `GET /models`：只列 `deepseek-flash`（DeepSeek-V4.1-Flash）与 `deepseek-v4-pro` 两款。
 *
 * 旧名不当正式 id：`deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` 官方写明是已退役模型的旧名，现由 V4.1 Flash 服务、
 * 按 Flash 计价；`deepseek-chat` / `deepseek-reasoner` 2026-07-24 退役。2026-11-03 实测旧名 `deepseek-v4-flash` 连续回
 * 503 "Service is too busy"，同一时刻 `deepseek-flash` 正常——旧名还能打通，但不保证跟新名走同一份容量。
 * 两款都是 1M 上下文、思考缺省**开**（`thinking: { type: "enabled" }`，可传 `disabled` 关掉；深度 `reasoning_effort`
 * low / high / max，缺省 high），思考走 `reasoning_content`。**只有 flash 收图**（`/models` 的 input_modalities；
 * 2026-11-03 真 key 实测 chat completions 收 `image_url` 并答对了颜色），pro 给图回 400。
 *
 * **档位表两款都填**（`DEEPSEEK_THINKING_LEVELS`：三档深度 + `off` 真关；`/models` 的 effort 两款都是 low / high / max）。
 *
 * **`alwaysSendReasoningField` 只在这一家开**：官方明文——带 `tools` 的请求，后续每一轮都必须把 `reasoning_content`
 * 原样回传（**包括没发生工具调用的轮次**），缺了回 400。自建网关指向 DeepSeek 的话，调用方要自己传这个选项——**我们不按 URL 猜**。
 *
 * **不填 `maxOutputTokens`**：官方只给上限「384K」、没给精确数字和缺省值，按「没确认的数宁可不发」留空。
 */
export function deepseekProvider(opts: BuiltinProviderOptions = {}): Provider {
  const baseUrl = opts.baseUrl ?? "https://api.deepseek.com";
  return createProvider({
    id: "deepseek",
    name: "DeepSeek",
    baseUrl,
    auth: envApiKey(DEEPSEEK_KEY_ENV),
    // flash 是官方的缺省名、价格是 pro 的四分之一左右；pro 官方自己的 agent 配置把它当主模型、flash 给子代理
    defaultModelId: "deepseek-flash",
    models: [
      { id: "deepseek-flash", api: OPENAI_COMPLETIONS_API, name: "DeepSeek V4.1 Flash", capabilities: { reasoning: true, vision: true, contextWindow: 1_000_000 }, thinkingLevelMap: DEEPSEEK_THINKING_LEVELS },
      { id: "deepseek-v4-pro", api: OPENAI_COMPLETIONS_API, name: "DeepSeek V4 Pro", capabilities: { reasoning: true, contextWindow: 1_000_000 }, thinkingLevelMap: DEEPSEEK_THINKING_LEVELS },
    ],
    api: createProviderStreams(
      openAiDialect({ baseUrl, alwaysSendReasoningField: true, ...(opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}) }),
    ),
  });
}
