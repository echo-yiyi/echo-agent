// 循环的观测探针：四层（run ⊃ reply ⊃ turn ⊃ attempt）、模型生成、工具执行，各在**执行节点**上记一条事实。
//
// **观测是插桩，不是事件协议**（docs/design/observability.md）。`AgentEvent` 是给壳实时展示的功能契约，形状由
// 前端要什么决定；这里的事实由事后复盘与评估要什么决定。所以循环在每个节点**与 emit 并列**调一次探针，两条输出
// 互不依赖：观测不订阅、不转发 AgentEvent，AgentEvent 为前端改形状也不改变观测记下什么。
//
// 探针放在 emit **之前**：它同步、永不抛，emit 自己坏了，「到过这个节点」也已经记下；各层的 `ended` 标记照样
// 挡住 catch 分支里的重复关层。循环是纯方法（评测直接打它），探针可选——不给照跑。
//
// 每条事实自带发出它的循环实例的 runId（turn 里的再带 turnId），由 `loopProbeFor` 在节点上补：同一个 Agent 里可能同时跑着
// 几个循环实例（主循环、子 agent、记忆整理 / 提取），Agent 的当前 run 只对主循环成立。
//
// run 边界（run.accepted / started / closed）不在这里，唯一 emission owner 是 `ObservationRuntime`：admission 颁发的 run
// 由 permit 的 executor / finalizer 调，隔离子循环由派出它的 `Agent.runSubagent` 调。
// 压缩的事实在 `compaction/observe.ts`，Agent 自身的（队列、资源）在 `agent-observe.ts`。
//
// 纯 Web-standard（不碰 `node:`）。

import type { AgentOutcome, ProviderEvent } from "../events.ts";
import type { AgentMessage, ContentBlock, Usage } from "../messages.ts";
import type { AgentToolResult } from "../tools/types.ts";
import type { CapabilityFactDescriptor, CapabilityFactSink, ObservationFactProjection } from "../observability/fact-sink.ts";
import { MAX_PROJECTED_TEXT_BYTES, estimatePayloadBytes, fitPayload, takePrefix } from "../observability/projection.ts";
import type { ObservationCapturePolicy } from "../observability/types.ts";
import type { ContextHandoff } from "../observability/context-mirror.ts";
import type { ContextBuiltMeta } from "../observability/context-mirror-host.ts";
import { projectDecision, type DecidedBy, type Decision, type DecisionMemo, type DecisionPoint } from "../observability/decision.ts";
import { attemptSpanIdOf, generationSpanIdOf, permissionSpanIdOf, replyIdOfTurn, toolSpanIdOf, turnNumberOf } from "./ids.ts";
import type { AttemptResult, ReplySource, TurnCause } from "./types.ts";

export const LOOP_INSTRUMENTATION = { name: "echo.loop", version: "2" } as const;

/* ─────────────────── 决定点（docs/decisions/implemented/2026-11-30-decision-points-one-record.md） ─────────────────── */

/**
 * 工具调用在执行前后的几道门，按经过的顺序。放行都填 `drop`：放行的调用后面有 `tool.execute`。
 * 执行前被拦的调用**不发 tool_started / tool_ended**——拦在哪、为什么，只看这几条决定。
 */
/**
 * 本轮快照里找这个名字。找不到分五种（2026-12-01 起，此前都记 `not_found`）：`unknown`（开头的名字表里就没有）、
 * `unloaded`（开头有、池里没了）、`disabled` / `deferred`（来源禁用 / 还没取 schema）、`not_yet_available`（中途才可用，下一轮有）；
 * 找到了但模型不该点（InternalTool）是 `not_visible`。
 */
export const TOOL_LOOKUP = {
  id: "tool.lookup",
  reasons: ["unknown", "unloaded", "disabled", "deferred", "not_yet_available", "not_visible"],
  pass: "drop",
} as const satisfies DecisionPoint;
/** 修参归一并冻结：模型给的参数不合法。 */
export const TOOL_ARGUMENTS = { id: "tool.arguments", reasons: ["bad_params"], pass: "drop" } as const satisfies DecisionPoint;
/**
 * preToolUse hook（fail-closed）：拒绝 · `blocked`（hook 拦下）/ `bad_params`（改出来的参数不合法）/ `hook_failed`（hook 出错，
 * 按拦下处理）；改写 · `patched`（改了参数且合法，2026-12-01）。改动前后的参数是正文，不进决定。
 */
export const TOOL_PRE_TOOL_USE = { id: "tool.preToolUse", reasons: ["blocked", "bad_params", "hook_failed", "patched"], pass: "drop" } as const satisfies DecisionPoint;
/**
 * 授权：拒绝 · `denied`（策略 / 人 / 超时说拒，`by` 是谁）/ `invalid_verdict`（裁决形状不对，fail-closed，2026-12-02）/
 * `authorize_threw`（authorize 抛了，fail-closed，2026-12-02）/ `cancelled`（等人时被撤掉）/ `aborted`（等授权时 run 被中止）/
 * `no_responder` / `no_subscriber` / `safety_classifier` / `no_gesture`（Agent 的 stage 替策略定的拒绝，裁决的 `cause` 带过来，
 * by policy；2026-12-02 用户拍板「按推荐」给公开的 `PermissionVerdict` 加可选的 `cause`，`no_gesture` 2026-12-22 加）。
 */
export const TOOL_PERMISSION = {
  id: "tool.permission",
  reasons: ["denied", "invalid_verdict", "authorize_threw", "no_responder", "no_subscriber", "safety_classifier", "no_gesture", "cancelled", "aborted"],
  pass: "drop",
} as const satisfies DecisionPoint;
/** 启动前：run 停了、被中断、插话改了方向——系统没去跑它，记 `skip`。 */
export const TOOL_START = { id: "tool.start", reasons: ["aborted", "interrupted", "superseded"], pass: "drop" } as const satisfies DecisionPoint;
/**
 * postToolUse hook（fail-open），工具已经跑过：拒绝 · `blocked`（结果被拦下换成拦截原因）；改写 · `patched`（改了结果）；
 * 降级 · `bad_patch`（改出来的结果写坏了，退回工具自己的那份）/ `hook_failed`（hook 出错，当它没说话，2026-12-01）。
 */
export const TOOL_POST_TOOL_USE = { id: "tool.postToolUse", reasons: ["blocked", "patched", "bad_patch", "hook_failed"], pass: "drop" } as const satisfies DecisionPoint;
/** 方言把模型要的一个调用丢了：参数 JSON 不可解析、到最后都没有名字、无主的片段。它不进定稿、也就不进 transcript。 */
export const TOOL_PARSE = { id: "tool.parse", reasons: ["bad_json", "no_name", "orphan_fragment"], pass: "drop" } as const satisfies DecisionPoint;
/**
 * contextBeforeBuild hook（fail-open）对这次送模前的上下文判了什么（2026-12-02）：拒绝 · `blocked`（这个 attempt 不发，
 * run 以中止收场）；改写 · `patched`（改了要送的消息）；降级 · `hook_failed`（hook 出错，当它没说话）。放行不记——
 * 送出去的有 `context.built`。attrs 带 `attempt`；出错的 hookId 在 `failedHooks`，hook 给的理由与出错原文进 note。
 */
export const TURN_CONTEXT_BEFORE_BUILD = { id: "turn.contextBeforeBuild", reasons: ["blocked", "patched", "hook_failed"], pass: "drop" } as const satisfies DecisionPoint;
/**
 * stop hook（fail-open）在 run 要收尾时判了什么（2026-12-02）：拒绝 · `blocked`（hook 说还没做完，run 开一条 `stop_hook`
 * 回应接着干；attrs 的 `continuation` 是第几次）；放弃 · `max_continuations`（hook 还想拦，但接着干的次数已到上限，照常收尾）；
 * 降级 · `hook_failed`（hook 出错，当它没说话）。放行不记——收尾有 `run.closed`。hook 给的理由与出错原文进 note。
 */
export const REPLY_STOP = { id: "reply.stop", reasons: ["blocked", "max_continuations", "hook_failed"], pass: "drop" } as const satisfies DecisionPoint;

/**
 * 一次模型调用失败之后怎么办（只在失败后才判，没有放行这一支）。reason 是**为什么走这一支**，失败那次的错误码在
 * attrs 的 `errorCode`（2026-12-01 拍板；此前 reason 装的是错误码）：
 *   · 重试 · `retryable`：错误可重试、次数没到，退避后再来（attrs 带即将开始的 `attempt` 与 `delayMs`）；
 *   · 改写 · `recover`：撞窗，应急压缩压成了，换了上下文再来一次——不算重试；
 *   · 放弃 · `max_attempts` / `not_retryable` / `recover_failed`：次数到顶 / 错误不可重试 / 撞窗却压不动（或这一轮已应急过）；
 *   · 跳过 · `aborted`：失败那一刻、或退避等着的时候 run 被停了，按中止收场——是谁停的，不是这道门放弃，不算异常。
 */
export const MODEL_RETRY = {
  id: "model.retry",
  reasons: ["retryable", "max_attempts", "not_retryable", "recover", "recover_failed", "aborted"],
  pass: "drop",
} as const satisfies DecisionPoint;

/** 循环声明的全部决定点（公开读面 `DECISION_POINTS` 从这里汇总）。 */
export const LOOP_DECISION_POINTS: readonly DecisionPoint[] = [TOOL_LOOKUP, TOOL_ARGUMENTS, TOOL_PRE_TOOL_USE, TOOL_PERMISSION, TOOL_START, TOOL_POST_TOOL_USE, TOOL_PARSE, MODEL_RETRY, TURN_CONTEXT_BEFORE_BUILD, REPLY_STOP];

/** 固定 span 名。四层里 run 是边界（`ObservationRuntime` 发），其余三层各是一对 span；模型生成与工具执行各一对。 */
export const SPAN_REPLY_EXECUTE = "reply.execute";
export const SPAN_ATTEMPT_EXECUTE = "attempt.execute";
export const SPAN_TURN_EXECUTE = "turn.execute";
export const SPAN_MODEL_GENERATE = "model.generate";
export const SPAN_TOOL_EXECUTE = "tool.execute";

/**
 * 一次生成的流式片段汇总（2026-12-08）：片段任何档都不逐条成记录，生成结束那条带这几个数。
 * `chunks` 是收到的流式片段数（不含开头那个 start）；`firstChunkAt` 是第一个片段到达的时刻（epoch ms），一个都没到就没有。
 * `phases`：思考 / 回答 / 工具参数三类片段各自第一个与最后一个到达的时刻（epoch ms），没出现的那类没有——面板的「时间拆分」由它算。
 */
export type StreamSummary = Readonly<{
  chunks: number;
  firstChunkAt?: number;
  phases?: Readonly<Partial<Record<StreamPhase, readonly [number, number]>>>;
}>;

/** 流式片段的三类：按片段类型的前缀分（`thinking_*` / `text_*` / `toolcall_*`）。 */
export type StreamPhase = "thinking" | "text" | "toolcall";

/**
 * 循环在节点上交给探针的事实。**归观测所有**：它长什么样由复盘与评估要什么决定，与 `AgentEvent` 各自演化。
 * 用到的 `AgentMessage` / `AttemptResult` / `ProviderEvent` 是循环本来就吃进吐出的领域数据，不是前端协议。
 */
export type LoopFactBody =
  | { kind: "loop_started" }
  | { kind: "loop_ended"; outcome: AgentOutcome }
  | { kind: "reply_started"; replyId: string; source: ReplySource }
  | { kind: "reply_ended"; replyId: string; outcome: AgentOutcome; hasFinal: boolean; turns: number }
  /**
   * `tools`：本轮冻结的工作集——模型这一轮**能看见**的工具名（`turn_start` 之前定格，与模型菜单同一份快照）。
   * `inputs`：上一轮之后、这一轮之前吸收进上下文的输入的 `inputId`（reply 的输入、轮末吸收的 steer）——
   * 「这句话引出了哪一轮」就看它；那一轮的工具调用都挂在同一个 turnId 下。
   */
  | { kind: "turn_started"; turnId: string; replyId: string; cause: TurnCause; tools: readonly string[]; inputs: readonly string[] }
  | { kind: "turn_ended"; turnId: string; result: AttemptResult; toolResultCount: number }
  | { kind: "attempt_started"; turnId: string; attempt: number }
  | { kind: "attempt_ended"; turnId: string; attempt: number; result: AttemptResult }
  /**
   * `attempt`：这次生成属于 turn 里第几次请求（2026-12-08），span 挂在那次 attempt 下（`generationSpanIdOf`）。
   * 只有 Agent 替没来得及关层的 run 补发、而那时还没开过 attempt 时才没有，那时挂在开着的 turn（或 run）下。
   */
  | { kind: "generation_started"; attempt?: number }
  /**
   * 一条消息入账：assistant 的定稿收 `model.generate` span；输入 / 工具结果是 `agent.message.appended`。
   * `stream`（assistant 才有，2026-12-08）：这次生成流式片段的汇总——片段不逐条成记录，只在这里带块数与第一个片段到达的时刻。
   * `attempt`：收 span 的那条（attempt 里的定稿）带上，与开头那条拼出同一个 span id。
   */
  | { kind: "message_committed"; message: AgentMessage; stream?: StreamSummary; attempt?: number }
  | { kind: "usage"; usage: Usage }
  | { kind: "tool_started"; toolCallId: string; toolName: string; params: unknown }
  /**
   * `crashed`：工具违约（抛了、或交回来的不是一份结果），result 是循环替它写的那条错误——与工具自己交回 error 结果分开；
   * `spilled`：结果超了上限，进对话的只有说明加头尾预览、全文另存（存不下也算）。两者都只在为真时给（2026-12-02）。
   * `progressUpdates`：执行中回报了几次中间进展（2026-12-08）。进展不逐条成记录（子 agent 的流式事件也走这条路，它自己的 run 里另有记录）。
   */
  | { kind: "tool_ended"; toolCallId: string; toolName: string; result: AgentToolResult; crashed?: true; spilled?: true; progressUpdates?: number }
  /**
   * 一个决定点的判断（工具的几道门、方言丢调用、排重试；点在本文件上方声明）。放行也交，记不记由点声明的 `pass` 定，
   * 投影是观测的唯一一份（`projectDecision`）。
   */
  | { kind: "decision"; decision: Decision }
  /**
   * 一次模型调用送进去的上下文（观测白盒化 §3.3，每个 attempt 一条、压缩阶段的每次模型调用一条）：主线程只交编号与
   * 第一次见到的对象（`ContextMirror`），构成、token、投影的增删都在观测线程里算（`ContextMirrorStore`）。
   */
  | { kind: "context_built"; handoff: ContextHandoff; meta: ContextBuiltMeta }
  /** 进入等人审批：只有真正进了 ask 才有；策略直接放行 / 拒绝没有这一拍。与 `permission_settled` 配成一个 span，时长就是等人的时间。 */
  | { kind: "permission_asked"; toolCallId: string; toolName: string; permissionId: string; reason: string }
  | { kind: "permission_settled"; toolCallId: string; toolName: string; permissionId: string; decision: "granted" | "denied" | "cancelled"; decidedBy?: DecidedBy; reason?: string };

export const SPAN_PERMISSION_WAIT = "permission.wait";

/** 一次模型调用的上下文构成（`context_built` 投成的记录名）。 */
export const CONTEXT_BUILT = "context.built";
/** `context.built` 的投影 body 里交接物的键：观测线程认它，换成按镜像算出的 body。 */
export const CONTEXT_HANDOFF = "contextHandoff";

/**
 * 带发生时刻与**本循环实例身份**的事实：`runId` 是发出它的这个循环的 run（`config.runId`），`turnId` 只在 turn 里的节点才有。
 * 投影直接用它们填 scope，**不从外面那个 Agent 补 run / turn**：同一个 Agent 里可能同时跑着好几个循环实例
 * （主循环、子 agent、Dream、记忆提取），Agent 的「当前 run / 开着的 turn」只对主循环成立——从那里补，
 * 子循环的事实就会挂到别人的 run 与 turn 上。
 */
export type LoopFact = LoopFactBody & Readonly<{ at: number; runId: string; turnId?: string }>;

/** 循环拿到的探针。 */
export type LoopProbe = CapabilityFactSink<LoopFact>;

/** 一个循环实例的探针函数：节点上调它，给 turn 里的节点再带上 turnId。时刻与 runId 由它补。 */
export type LoopProbeFn = (fact: LoopFactBody, turnId?: string) => void;

/**
 * 为一个循环实例造探针函数：`runId` 在循环开始时钉住。探针自身同步、永不抛（`fact-sink.ts`）；
 * 没给探针（纯循环、评测直打）就是空函数。
 */
export function loopProbeFor(sink: LoopProbe | undefined, runId: string): LoopProbeFn {
  if (sink === undefined) return () => {};
  return (fact, turnId) => sink.offer({ ...fact, at: Date.now(), runId, ...(turnId !== undefined ? { turnId } : {}) } as LoopFact);
}

/** 事实自带的身份 → scope。`extra` 是某些事实另有的维度（工具调用的 toolCallId）。 */
function scopeOf(fact: LoopFact, extra: Readonly<{ toolCallId?: string }> = {}): Readonly<Record<string, string>> {
  return { runId: fact.runId, ...(fact.turnId !== undefined ? { turnId: fact.turnId } : {}), ...extra };
}

/**
 * `model.generate` span 的位置：挂在那次 attempt 下。Agent 替没来得及关层的 run 补发、那时还没开过 attempt 的，
 * 挂在开着的 turn 下，turn 也没开就挂在 run 下（`generationSpanIdOf`）。
 */
function generationCorrelation(fact: LoopFact & { attempt?: number }): { correlation: { spanId: string; parentSpanId: string } } {
  const parent = fact.turnId === undefined ? fact.runId : fact.attempt === undefined ? fact.turnId : attemptSpanIdOf(fact.turnId, fact.attempt);
  return { correlation: { spanId: generationSpanIdOf(parent), parentSpanId: parent } };
}

/** `tool.execute` span 的位置：挂在那个 turn 下。 */
function toolCorrelation(turnId: string | undefined, toolCallId: string): { correlation?: { spanId: string; parentSpanId: string } } {
  if (turnId === undefined) return {};
  return { correlation: { spanId: toolSpanIdOf(turnId, toolCallId), parentSpanId: turnId } };
}

/**
 * `permission.wait` span 的位置：挂在所在的 turn 下（2026-12-09 用户拍板）。等人审批发生在 `tool.execute` 开 span **之前**——
 * 授权是执行前的一道门，被人拒绝的调用根本没有工具调用的 span，挂到它下面就成了孤儿。id 仍按那次调用拼，同一个 trace 里不撞。
 */
function permissionCorrelation(turnId: string | undefined, toolCallId: string): { correlation?: { spanId: string; parentSpanId: string } } {
  if (turnId === undefined) return {};
  return { correlation: { spanId: permissionSpanIdOf(toolSpanIdOf(turnId, toolCallId)), parentSpanId: turnId } };
}

type Attrs = Record<string, string | number | boolean>;

/**
 * 单次投影愿意走过的 ContentBlock 上限。
 *
 * 起因（2026-08-27 review 实测）：`message_end` 在进 `encodeCanonical()` **之前**就把整条 content
 * 遍历、拼接、物化了一遍——metadata 档也照跑 `textOf()` 与 `toolUsesOf()`，后者建完整数组只为取
 * `.length`；content 档还把这两件事各做第二遍。50 万个普通 tool_use block 额外分配约 35 MB，
 * 最后只产出一个几百字节的 metadata body。**这是当前 Provider 数据路径上就会发生的事**，
 * 不属于「未来敌意 Proxy」那类风险，不能挂在那条待拍板下面拖。
 *
 * 所以 projector 自己也进同步预算：**一次扫描**同时算 metadata 计数与 content 正文，
 * 扫描条数有上限，计数不建中间数组，正文不做无界拼接；被截断一律显式标出来
 * （`contentTruncated` + `contentBlocksScanned` / `textTruncated`），不假装聚合是全量的。
 */
const MAX_CONTENT_BLOCK_SCAN = 1_024;

/**
 * 正文预算里划给**思考**的那一份。**是划分，不是再加一份。**
 *
 * 为什么不另开一份等量预算：上面那份是从整条 fact 的 64 KiB 里扣出来的，body 有机会翻倍就会
 * 回到 `MAX_PROJECTED_TEXT_BYTES` 注释里记的那个坑——整条记录穿不过 Sequencer 被丢掉，
 * 于是**一个事实都不剩**。为省一半正文而丢掉全部事实，方向反了。
 *
 * 怎么分：**思考封顶在这一份，回答拿池子里剩下的**，两边合计不超总预算。thinking 块在消息里
 * 排在回答前面，封顶就是为了不让一段长思考把回答挤成空串；反过来没有思考的消息，回答仍拿整份
 * ——不为不存在的块预留额度。这样只需**一遍扫描**，不必先数一遍有没有思考（那会让下标读翻倍，
 * 踩到「content 档只扫一遍」那道既有的门）。
 *
 * 代价说清楚：一条既有长思考又有长回答的消息，两边都会被截，各自带 `thinkingTruncated` /
 * `textTruncated`。content 档下摘要截过时，整份内容块另存成 JSON 正文 blob（`fullContent`，2026-12-08 起；
 * 此前靠逐条的流式片段保住），这里是摘要不是唯一副本；metadata 档本来就只记计数。
 */
export const MAX_PROJECTED_THINKING_BYTES = Math.floor(MAX_PROJECTED_TEXT_BYTES / 2);

type ContentSummary = {
  /** 已扫描块内的 text 字符数；`blocksTruncated` 为 true 时不是全量。 */
  textChars: number;
  /** 已扫描块内的 tool_use 条数；同上。 */
  toolUses: number;
  /** 已扫描块内的 thinking 条数；同上。 */
  thinkingBlocks: number;
  /** 已扫描块内的思考字符数。被抹掉的块贡献 0——它本来就没有正文。 */
  thinkingChars: number;
  /** 其中被安全过滤器抹掉的块数。它没有正文却仍要原样回传，只看 `thinkingChars` 看不出它存在过。 */
  thinkingRedacted: number;
  /** 思考块带的 `signature`（来自哪个字段），去重、按出现顺序。 */
  thinkingSignatures: string[];
  scanned: number;
  blocksTruncated: boolean;
  text: string;
  textTruncated: boolean;
  thinking: string;
  thinkingTruncated: boolean;
  toolUseBlocks: ({ id: string; name: string; input: unknown } | { id: string; name: string; inputOmitted: true })[];
};

function emptySummary(): ContentSummary {
  return {
    textChars: 0,
    toolUses: 0,
    thinkingBlocks: 0,
    thinkingChars: 0,
    thinkingRedacted: 0,
    thinkingSignatures: [],
    scanned: 0,
    blocksTruncated: false,
    text: "",
    textTruncated: false,
    thinking: "",
    thinkingTruncated: false,
    toolUseBlocks: [],
  };
}

function summarizeString(text: string, collect: boolean): ContentSummary {
  const out = emptySummary();
  out.textChars = text.length;
  if (collect) {
    const r = takePrefix(text, MAX_PROJECTED_TEXT_BYTES);
    out.text = r.text;
    out.textTruncated = r.truncated;
  }
  return out;
}

/** `collect=false`（metadata 档）时只累加计数：零字符串拼接、零数组分配。 */
function summarizeContent(blocks: readonly ContentBlock[] | undefined, collect: boolean): ContentSummary {
  const out = emptySummary();
  if (blocks === undefined) return out;
  const total = blocks.length;
  const scan = total > MAX_CONTENT_BLOCK_SCAN ? MAX_CONTENT_BLOCK_SCAN : total;
  out.scanned = scan;
  out.blocksTruncated = scan < total;
  const parts: string[] = [];
  const thinkingParts: string[] = [];
  const toolUses: Extract<ContentBlock, { type: "tool_use" }>[] = [];
  let taken = 0;
  let thinkingTaken = 0;
  for (let i = 0; i < scan; i++) {
    const b = blocks[i]!;
    if (b.type === "text") {
      out.textChars += b.text.length;
      if (!collect) continue;
      const room = MAX_PROJECTED_TEXT_BYTES - taken - thinkingTaken; // taken 记的是 canonical 字节，不是 code unit
      if (room <= 0) {
        out.textTruncated = true;
        continue;
      }
      const r = takePrefix(b.text, room);
      if (r.text.length > 0) parts.push(r.text);
      taken += r.used;
      if (r.truncated) out.textTruncated = true;
    } else if (b.type === "thinking") {
      // **计数无条件记，两档都记。** metadata 档没有 delta 记录，这条摘要是「模型这一轮想过、
      // 想了多少、其中几块被抹」的唯一痕迹；上一版连扫描都没进，于是 contentBlocks 算着它、
      // 别的字段一个都不提它——读者看不出少了什么，也看不出少的是思考。
      out.thinkingBlocks += 1;
      if (b.redacted === true) out.thinkingRedacted += 1;
      out.thinkingChars += b.thinking.length;
      // 回放判据「这段思考来自哪个字段」（`reasoning_content` / `reasoning` / `reasoning_text`）：是字段名、不是正文，两档都记。
      // 此前只在逐条的流式片段里看得到，片段不记之后由这里记（2026-12-08）
      if (typeof b.signature === "string" && !out.thinkingSignatures.includes(b.signature)) out.thinkingSignatures.push(b.signature);
      if (!collect) continue;
      // 两个上限取小的：① 思考自己封顶在半份——它排在回答前面，不封顶就把回答挤成空串；
      // ② 池子里真正剩下的——两边合起来不许超总预算，否则整条记录穿不过 Sequencer，一个事实都不剩。
      const cap = MAX_PROJECTED_THINKING_BYTES - thinkingTaken;
      const left = MAX_PROJECTED_TEXT_BYTES - taken - thinkingTaken;
      const room = cap < left ? cap : left;
      if (room <= 0) {
        out.thinkingTruncated = true;
        continue;
      }
      const r = takePrefix(b.thinking, room);
      if (r.text.length > 0) thinkingParts.push(r.text);
      thinkingTaken += r.used;
      if (r.truncated) out.thinkingTruncated = true;
    } else if (b.type === "tool_use") {
      out.toolUses += 1;
      if (collect) toolUses.push(b);
    }
  }
  if (collect) {
    out.text = parts.join("");
    out.thinking = thinkingParts.join("");
    // tool_use 的 input 分正文剩下的预算：放得进才带；第一个放不进之后的一律不带（不为每一块都试一遍编码）
    let room = MAX_PROJECTED_TEXT_BYTES - taken - thinkingTaken;
    for (const b of toolUses) {
      const fit = room > 0 ? fitPayload(b.input, room) : { fits: false, bytes: 0 };
      if (fit.fits) {
        out.toolUseBlocks.push({ id: b.id, name: b.name, input: b.input });
        room -= fit.bytes;
      } else {
        out.toolUseBlocks.push({ id: b.id, name: b.name, inputOmitted: true });
        room = 0;
      }
    }
  }
  return out;
}

/** 被截断时把「聚合只覆盖前 N 条」写进 body：省略了什么必须看得见，不能让读者以为是全量。 */
function noteTruncation(body: Record<string, unknown>, s: ContentSummary): void {
  if (s.blocksTruncated) {
    body.contentTruncated = true;
    body.contentBlocksScanned = s.scanned;
  }
}

function outcomeAttrs(outcome: AgentOutcome): Attrs {
  return outcome.kind === "error" ? { status: "error", errorCode: outcome.error.code, errorSource: outcome.error.source } : { status: outcome.kind };
}

function messageBody(message: AgentMessage, policy: ObservationCapturePolicy): Record<string, unknown> {
  const m = message as AgentMessage & { content?: unknown; toolName?: string; isError?: boolean; source?: string };
  const collect = policy === "content";
  const s =
    typeof m.content === "string"
      ? summarizeString(m.content, collect)
      : summarizeContent(Array.isArray(m.content) ? (m.content as ContentBlock[]) : undefined, collect);
  const body: Record<string, unknown> = { role: m.role, chars: s.textChars };
  noteTruncation(body, s);
  // 这里的消息可能是 user / toolResult，思考只在 assistant 上出现——有才写，别给没有思考的角色
  // 挂三个恒零字段。`message_end` 那头不一样：那是 assistant 生成的摘要，「想没想」是一等问题。
  if (s.thinkingBlocks > 0) {
    body.thinkingBlocks = s.thinkingBlocks;
    body.thinkingChars = s.thinkingChars;
    if (s.thinkingRedacted > 0) body.thinkingRedacted = s.thinkingRedacted;
  }
  if (typeof m.source === "string") body.source = m.source;
  // 输入的身份是标识，metadata 档就记：与 `turn_started.inputs`、`agent.input.*` 对得上
  const inputId = (message as { inputId?: unknown }).inputId;
  if (typeof inputId === "string") body.inputId = inputId;
  if (typeof m.toolName === "string") body.toolName = m.toolName;
  if (typeof m.isError === "boolean") body.isError = m.isError;
  if (collect) {
    body.text = s.text;
    if (s.textTruncated) body.textTruncated = true;
    if (s.thinking.length > 0) body.thinking = s.thinking;
    if (s.thinkingTruncated) body.thinkingTruncated = true;
  }
  return body;
}

/** `LoopFact` 逐 kind 的固定投影；`policy:"off"` 下一律不生成。 */
export function projectLoopFact(fact: LoopFact, policy: ObservationCapturePolicy, memo?: DecisionMemo): ObservationFactProjection | null {
  if (policy === "off") return null;
  const base = { occurredAt: fact.at } as const;
  const content = policy === "content";
  switch (fact.kind) {
    case "loop_started":
      return { ...base, kind: "event", name: "agent.loop.started", scope: scopeOf(fact), attributes: {}, body: {} };
    case "loop_ended": {
      const attrs = outcomeAttrs(fact.outcome);
      const body: Record<string, unknown> = { ...attrs };
      if (fact.outcome.kind === "aborted" && fact.outcome.reason !== undefined) body.reason = fact.outcome.reason;
      if (fact.outcome.kind === "error") {
        body.retryable = fact.outcome.error.retryable;
        if (content) body.errorMessage = fact.outcome.error.message;
      }
      return { ...base, kind: "event", name: "agent.loop.ended", scope: scopeOf(fact), attributes: attrs, body };
    }
    // reply：对一条输入的完整回应。replyId 由 loop 产（`${runId}/${k}`）；scope 没有 replyId 这一维，进 attributes
    // span 树（2026-12-08，`loop/ids.ts`）：reply 挂 run，turn 挂 reply，attempt 挂 turn，生成挂 attempt，工具调用挂 turn
    case "reply_started":
      return {
        ...base,
        kind: "span_start",
        name: SPAN_REPLY_EXECUTE,
        scope: scopeOf(fact),
        correlation: { spanId: fact.replyId, parentSpanId: fact.runId },
        attributes: { replyId: fact.replyId, source: fact.source },
        body: { replyId: fact.replyId, source: fact.source },
      };
    case "reply_ended": {
      const attrs: Attrs = { replyId: fact.replyId, ...outcomeAttrs(fact.outcome), turns: fact.turns };
      const body: Record<string, unknown> = { ...attrs, hasFinal: fact.hasFinal };
      if (fact.outcome.kind === "error" && content) body.errorMessage = fact.outcome.error.message;
      return { ...base, kind: "span_end", name: SPAN_REPLY_EXECUTE, scope: scopeOf(fact), correlation: { spanId: fact.replyId, parentSpanId: fact.runId }, attributes: attrs, body };
    }
    // attempt：turn 里的一次模型请求。重试 = 同一 turn 的下一个 attempt，靠 `(turnId, attempt)` 配对
    case "attempt_started":
      return {
        ...base,
        kind: "span_start",
        name: SPAN_ATTEMPT_EXECUTE,
        scope: scopeOf(fact),
        correlation: { spanId: attemptSpanIdOf(fact.turnId, fact.attempt), parentSpanId: fact.turnId },
        attributes: { turnId: fact.turnId, attempt: fact.attempt },
        body: { attempt: fact.attempt },
      };
    case "attempt_ended": {
      const attrs: Attrs = { turnId: fact.turnId, attempt: fact.attempt, result: fact.result.kind };
      const body: Record<string, unknown> = { attempt: fact.attempt, result: fact.result.kind };
      if (fact.result.kind === "failed") {
        body.errorCode = fact.result.error.code;
        attrs.errorCode = fact.result.error.code;
        attrs.retryable = fact.result.error.retryable;
        if (content) body.errorMessage = fact.result.error.message;
      }
      return {
        ...base,
        kind: "span_end",
        name: SPAN_ATTEMPT_EXECUTE,
        scope: scopeOf(fact),
        correlation: { spanId: attemptSpanIdOf(fact.turnId, fact.attempt), parentSpanId: fact.turnId },
        attributes: attrs,
        body,
      };
    }
    // turn span 的 scope.turnId 就是 loop 产的 turnId（与 Agent 的观测 scope 供给、permission 引用的同一份）；
    // iteration 从它的 n 取（`loop/ids.ts`），不另外算
    case "turn_started": {
      const iteration = turnNumberOf(fact.turnId);
      // 工具名是标识不是正文，metadata 档就记：「这一轮模型为什么没用那个工具」往往答案就是它根本不在工作集里
      // inputId 是标识不是正文，metadata 档就记：输入 → 这一轮 → 这一轮的工具调用，靠它接上
      return {
        ...base,
        kind: "span_start",
        name: SPAN_TURN_EXECUTE,
        scope: scopeOf(fact),
        correlation: { spanId: fact.turnId, parentSpanId: fact.replyId },
        attributes: { iteration, replyId: fact.replyId, cause: fact.cause, toolCount: fact.tools.length, inputCount: fact.inputs.length },
        body: { iteration, replyId: fact.replyId, cause: fact.cause, tools: [...fact.tools], inputs: [...fact.inputs] },
      };
    }
    case "turn_ended": {
      const iteration = turnNumberOf(fact.turnId);
      const landed = fact.result.kind === "landed" ? fact.result.message : null;
      const stopReason = landed === null ? fact.result.kind : landed.stopReason;
      const body: Record<string, unknown> = {
        iteration,
        result: fact.result.kind,
        stopReason,
        toolResultCount: fact.toolResultCount,
        contentBlocks: landed === null ? 0 : landed.content.length,
        usage: landed === null ? null : landed.usage,
      };
      if (fact.result.kind === "failed") body.errorCode = fact.result.error.code;
      return {
        ...base,
        kind: "span_end",
        name: SPAN_TURN_EXECUTE,
        scope: scopeOf(fact),
        correlation: { spanId: fact.turnId, parentSpanId: replyIdOfTurn(fact.turnId) },
        attributes: { iteration, result: fact.result.kind, stopReason, toolResultCount: fact.toolResultCount },
        body,
      };
    }
    case "decision": {
      // 唯一一份投影在 projectDecision；这里只给身份：发出它的循环实例的 run / turn，链到哪次工具调用就再挂上它
      const call = fact.decision.links?.toolCallId;
      return projectDecision(fact.decision, { occurredAt: fact.at, scope: scopeOf(fact, call === undefined ? {} : { toolCallId: call }) }, policy, memo);
    }
    case "generation_started":
      return { ...base, kind: "span_start", name: SPAN_MODEL_GENERATE, scope: scopeOf(fact), ...generationCorrelation(fact), attributes: { role: "assistant" }, body: {} };
    case "message_committed": {
      const m = fact.message;
      if (m.role === "assistant") {
        // metadata 与 content 共用**同一次**有界扫描：计数与正文一遍算完
        const s = summarizeContent(m.content, content);
        const body: Record<string, unknown> = {
          stopReason: m.stopReason,
          contentBlocks: m.content.length,
          textChars: s.textChars,
          // 与 textChars / toolUses 同一性质的事实，恒写：读者要能从一条记录里回答
          // 「这一轮模型想了没有、想了多少」，而不是从 contentBlocks 减出来猜。
          thinkingBlocks: s.thinkingBlocks,
          thinkingChars: s.thinkingChars,
          toolUses: s.toolUses,
          usage: m.usage,
        };
        if (s.thinkingRedacted > 0) body.thinkingRedacted = s.thinkingRedacted;
        if (s.thinkingSignatures.length > 0) body.thinkingSignatures = s.thinkingSignatures;
        noteTruncation(body, s);
        if (m.model !== undefined) body.model = { provider: m.model.provider, id: m.model.id };
        if (m.error !== undefined) body.errorCode = m.error.code;
        // 流式片段的汇总（任何档）：片段本身不成记录（2026-12-08）
        if (fact.stream !== undefined) {
          body.streamChunks = fact.stream.chunks;
          if (fact.stream.firstChunkAt !== undefined) body.firstChunkAt = fact.stream.firstChunkAt;
          if (fact.stream.phases !== undefined && Object.keys(fact.stream.phases).length > 0) body.streamPhases = fact.stream.phases;
        }
        let jsonBlobs: Record<string, unknown> | undefined;
        if (content) {
          body.text = s.text;
          if (s.textTruncated) body.textTruncated = true;
          if (s.thinking.length > 0) body.thinking = s.thinking;
          if (s.thinkingTruncated) body.thinkingTruncated = true;
          body.toolUseBlocks = s.toolUseBlocks;
          if (m.error !== undefined) body.errorMessage = m.error.message;
          // 摘要按预算截过（正文 / 思考 / 块没扫完 / 工具参数放不下）：整份内容块另存成 JSON 正文 blob（`fullContent`），
          // 由观测线程序列化。此前完整正文靠逐条的流式片段保住，片段不记之后由它保住
          const truncated = s.blocksTruncated || s.textTruncated || s.thinkingTruncated || s.toolUseBlocks.some((b) => "inputOmitted" in b);
          if (truncated) jsonBlobs = { fullContent: m.content };
        }
        return {
          ...base,
          kind: "span_end",
          name: SPAN_MODEL_GENERATE,
          scope: scopeOf(fact),
          ...generationCorrelation(fact),
          attributes: { role: "assistant", stopReason: m.stopReason, hasError: m.error !== undefined },
          body,
          ...(jsonBlobs === undefined ? {} : { jsonBlobs }),
        };
      }
      return { ...base, kind: "event", name: "agent.message.appended", scope: scopeOf(fact), attributes: { role: m.role }, body: messageBody(m, policy) };
    }
    case "usage": {
      // 缓存命中的输入（provider 报了才有）：此前被丢，前缀缓存省没省钱从账本里看不出来
      const body: Record<string, number> = { inputTokens: fact.usage.inputTokens, outputTokens: fact.usage.outputTokens };
      if (fact.usage.cachedInputTokens !== undefined) body.cachedInputTokens = fact.usage.cachedInputTokens;
      return { ...base, kind: "event", name: "model.usage", scope: scopeOf(fact), attributes: {}, body };
    }
    case "tool_started": {
      const est = estimatePayloadBytes(fact.params);
      const body: Record<string, unknown> = { toolName: fact.toolName, argsBytes: est.payloadBytes, argsTruncated: est.payloadTruncated };
      // 参数截不了半个：整份放得进正文预算才带，放不进只留上面的字节数
      if (content) {
        if (!est.payloadTruncated && est.payloadBytes <= MAX_PROJECTED_TEXT_BYTES) body.params = fact.params;
        else body.paramsOmitted = true;
      }
      return {
        ...base,
        kind: "span_start",
        name: SPAN_TOOL_EXECUTE,
        scope: scopeOf(fact, { toolCallId: fact.toolCallId }),
        ...toolCorrelation(fact.turnId, fact.toolCallId),
        attributes: { toolName: fact.toolName, toolCallId: fact.toolCallId },
        body,
      };
    }
    case "tool_ended": {
      const r = fact.result;
      const body: Record<string, unknown> = {
        toolName: fact.toolName,
        isError: r.isError,
        resultChars: r.content.length,
        images: r.images?.length ?? 0,
        hasMetadata: r.metadata !== null,
      };
      if (content) {
        // 结果正文按正文预算截断；metadata 截不了半个，分剩下的预算，放不进就不带
        const t = takePrefix(r.content, MAX_PROJECTED_TEXT_BYTES);
        body.content = t.text;
        if (t.truncated) body.resultTruncated = true;
        if (r.metadata === null || fitPayload(r.metadata, MAX_PROJECTED_TEXT_BYTES - t.used).fits) body.metadata = r.metadata;
        else body.metadataOmitted = true;
      }
      // 执行中回报的中间进展只计次数（2026-12-08）：进展不逐条成记录
      if (fact.progressUpdates !== undefined && fact.progressUpdates > 0) body.progressUpdates = fact.progressUpdates;
      return {
        ...base,
        kind: "span_end",
        name: SPAN_TOOL_EXECUTE,
        scope: scopeOf(fact, { toolCallId: fact.toolCallId }),
        ...toolCorrelation(fact.turnId, fact.toolCallId),
        attributes: {
          toolName: fact.toolName,
          toolCallId: fact.toolCallId,
          isError: r.isError,
          ...(fact.crashed === true ? { crashed: true } : {}),
          ...(fact.spilled === true ? { spilled: true } : {}),
        },
        body,
      };
    }
    case "context_built":
      // body 在这里只是交接物（编号 + 第一次见到的对象）：观测线程按镜像算出真正的 body 与 attributes 再落账
      // （`ContextMirrorStore.resolve`，thread-host 的 onFact）。两档都交新对象的值——token 要用同一个估算器在那边算
      return {
        ...base,
        kind: "event",
        name: CONTEXT_BUILT,
        scope: scopeOf(fact),
        attributes: { purpose: fact.meta.purpose },
        body: { [CONTEXT_HANDOFF]: { handoff: fact.handoff, meta: fact.meta } },
      };
    case "permission_asked": {
      const attrs: Attrs = { toolName: fact.toolName, toolCallId: fact.toolCallId, permissionId: fact.permissionId };
      const body: Record<string, unknown> = { ...attrs };
      if (content) body.reason = fact.reason;
      return { ...base, kind: "span_start", name: SPAN_PERMISSION_WAIT, scope: scopeOf(fact, { toolCallId: fact.toolCallId }), ...permissionCorrelation(fact.turnId, fact.toolCallId), attributes: attrs, body };
    }
    case "permission_settled": {
      const attrs: Attrs = { toolName: fact.toolName, toolCallId: fact.toolCallId, permissionId: fact.permissionId, decision: fact.decision };
      if (fact.decidedBy !== undefined) attrs.decidedBy = fact.decidedBy;
      const body: Record<string, unknown> = { ...attrs };
      if (content && fact.reason !== undefined) body.reason = fact.reason;
      return { ...base, kind: "span_end", name: SPAN_PERMISSION_WAIT, scope: scopeOf(fact, { toolCallId: fact.toolCallId }), ...permissionCorrelation(fact.turnId, fact.toolCallId), attributes: attrs, body };
    }
  }
}

export const loopFactDescriptor: CapabilityFactDescriptor<LoopFact> = {
  instrumentation: LOOP_INSTRUMENTATION,
  project: projectLoopFact,
};
