// turn 与 attempt——四层里靠里的两层（run ⊃ reply ⊃ turn ⊃ attempt，docs/design/run-loop-layers.md）。
//
//   turn    = reply 里的一次迭代：调一次模型、处理它落地的响应及其工具批。一个 turn **至多一条落地的** assistant 消息。
//   attempt = turn 里的一次模型请求：一次完整的上下文构建 + 一次 streamFn。**重试 = 同一 turn 的下一个 attempt**。
//
// 每层只管自己的开与关：turn 开一次（openTurn / turn_start）、关一次（closeTurn / turn_end），重试不重开；
// attempt 的 start / end 永远成对——contextBeforeBuild 说 block 也是一个 attempt_end{blocked}，不用异常出去；
// streamFn / 投影 / hook 违约抛了也是一个 attempt_end{failed}。配对由结构保证，不靠外层补。
//
// 一条贯穿全文件的规则:**每条进入 transcript 的消息都发一个 message_end 事件**
// （助手消息之前还有 start/update）——这样 Agent 侧只需要一条 append 路径，
// 「state = apply(state, event)」对每条消息都成立。
//
// 另一条:**本轮的工具与 hook 在开头定格**。模型看到的菜单、执行到的对象、
// 拦截它的 handler，整轮（每个 attempt）是同一份；中途的注册/卸载/替换全部归下一轮。
//
// 第三条:**并不并行由工具自己声明**（`ToolBase.concurrent`，2026-09-07 拍板，
// docs/decisions/implemented/2026-09-07-parallel-tools.md）。落地消息里连续的可并行调用切成一批同跑，
// 碰到没标的就断批、它自己一批。批内的规矩四条，都在下面各自的位置：
//   - preToolUse / postToolUse 每个工具各跑各的，**hook 作者不能假设批内顺序**；
//   - `tool_execution_start / end` 会交错，消费者按 `toolCallId` 配对；
//   - **toolResult 入账按 tool_use 出现顺序**，不按完成顺序；
//   - 授权询问批内串行（同一时刻只挂一个问），不需要问的照常并行。

import { agentError, errText, type AgentError } from "../errors.ts";
import type { createCompactor } from "../compaction/pipeline.ts";
import { hookFailuresOf, type HookWorkset } from "../hooks/runtime.ts";
import { deepFreezePlain, INVALID_VERDICT, normalizeVerdict } from "../permission/ledger.ts";
import type { PermissionVerdict } from "../permission/types.ts";
import type { AgentMessage, AssistantMessage, ToolResultMessage, ToolUseBlock } from "../messages.ts";
import { emptyAssistant, finalizeError } from "../event-stream.ts";
import { usableToolImages } from "../image.ts";
import { defaultConvertToLlm, toolResultMessage, toolUsesFromMessage } from "../messages.ts";
import { isModelVisible, toolSchemas, type AgentTool, type AgentToolResult, type McpTool, type ModelTool } from "../tools/types.ts";
import { exceedsInline, spillOversized, TOOL_OUTPUT_INLINE_TOKENS, TOOL_OUTPUT_READ } from "../tools/output.ts";
import { buildWorkingMessages } from "../compaction/view.ts";
import { clampDelay, sleep } from "./backoff.ts";
import { turnIdOf } from "./ids.ts";
import { decide, type Decision } from "../observability/decision.ts";
import {
  MODEL_RETRY,
  TOOL_ARGUMENTS,
  TOOL_LOOKUP,
  TOOL_PARSE,
  TOOL_PERMISSION,
  TOOL_POST_TOOL_USE,
  TOOL_PRE_TOOL_USE,
  TOOL_START,
  TURN_CONTEXT_BEFORE_BUILD,
  type LoopProbeFn,
  type StreamPhase,
} from "./observe.ts";
import type { AgentLoopConfig, AttemptResult, Emit, LoopDeps, TurnCause, TurnResult } from "./types.ts";

type Compactor = ReturnType<typeof createCompactor>;

/**
 * 服务端要求的等待（`AgentError.retryAfterMs`）最多听多久。再长的要求（配额按小时重置之类）按这个封顶照常重试，
 * 重试预算用完就把错误交给调用方——不让一个响应头把 run 挂上几十分钟。
 */
export const MAX_SERVER_RETRY_DELAY_MS = 60_000;

/** run 内三层共用的依赖：LoopDeps 之外多了 run 级的东西（由 runLoop 建一次）。`signal` 已与 deadline 合并。 */
export type RunDeps = LoopDeps & {
  /** 本循环实例的探针函数：runId 在 runLoop 开头钉住，节点调用时给 turnId。 */
  readonly probe: LoopProbeFn;
  /** 调用方的 signal（未与 deadline 合并）：reply 靠它区分「调用方取消」与「run 超时」。 */
  readonly callerSignal: AbortSignal;
  /** run 的 deadline signal；没配 timeoutMs 就没有。 */
  readonly deadline: AbortSignal | undefined;
  readonly startedAt: number;
  readonly compactor: Compactor;
};

/** 单次工具调用用得到的那几样依赖：模型的调用（`runTurn`）与宿主的调用（`runHostTool`）共用。 */
type ToolDeps = Pick<RunDeps, "config" | "emit" | "signal" | "probe" | "callerSignal" | "deadline">;

/** 本轮工作集：开头冻一次，整轮只看它。 */
type TurnWorkset = {
  /** 摆给模型、也是唯一会被执行的工具对象。 */
  readonly tools: readonly AgentTool[];
  /** 本轮开始时池里的全部名字（含禁用的）——只用来决定「要不要去问原因」。 */
  readonly knownToolNames: ReadonlySet<string>;
  readonly hooks: HookWorkset;
};

/**
 * `deps.signal` 是这一步的信号（run 的 + reply 这一步的中断口）。`inputs`：紧挨着这一轮之前吸收进来的输入的 inputId，
 * 进 `turn_started.inputs`——「这句话引出了哪一轮」。
 */
export async function runTurn(deps: RunDeps, replyId: string, n: number, cause: TurnCause, inputs: readonly string[] = []): Promise<TurnResult> {
  const { context, config, emit, signal } = deps;
  const turnId = turnIdOf(replyId, n);

  /* ⓪ 定格本轮工作集：hook 条目与工具对象在此刻冻结。
     **必须在 turn_start 事件之前**：AgentEvent listener 是被 await 的，订阅者收到 turn_start 就能注册/卸载
     Tool 或 Hook——先发事件再冻结，那些改动就混进了已经宣布开始的这一轮。 */
  const workset: TurnWorkset = {
    tools: config.getTools(),
    knownToolNames: new Set(config.knownToolNames()),
    hooks: config.hooks.snapshot(),
  };
  // turn 开门（RunIntakeGate）：同样在 turn_start 之前——订阅者收到 turn_start 就能 steer()
  config.intake?.openTurn(turnId);
  // 本 turn 收下过 steer 就 abort（gate 在 openTurn 时换新）：还没启动的工具据此不再启动
  const steered = config.intake?.steered?.();
  const { probe } = deps;
  // 工具名单是**模型这一轮的实际菜单**（`isModelVisible` 之后，与送模的 schema 同一个过滤）：不混进不上菜单的内部工具
  probe({ kind: "turn_started", turnId, replyId, cause, tools: workset.tools.filter(isModelVisible).map((t) => t.name), inputs: [...inputs] }, turnId);
  await emit({ type: "turn_start", turnId, replyId, cause });

  const toolResults: ToolResultMessage[] = [];
  const invalidToolCalls: TurnResult["invalidToolCalls"] = [];
  let ended = false;
  try {
    /* ① attempt 循环：落地或放弃。一个 turn 最多 maxAttempts 个 attempt，不分原因 */
    const { maxAttempts } = config.retryPolicy;
    let attempt = 0;
    let result: AttemptResult;
    // 失败之后怎么办是一道门（`MODEL_RETRY`）：下面每个出口各交一个决定，错误码在 attrs 的 errorCode
    const gate = (decision: Decision): void => probe({ kind: "decision", decision }, turnId);
    /** 上一次失败的错误：排了重试（或应急压缩后要再来）却在开圈前被停时，那条跳过要带上它。 */
    let lastError: AgentError | null = null;
    for (;;) {
      // 取消路径：backoff 被 signal 提前结束（或开圈前就已中止）→ 不再发起 attempt，turn 以 aborted 收场
      if (signal.aborted) {
        if (lastError !== null) gate(decide({ point: MODEL_RETRY, outcome: "skip", reason: "aborted", attrs: { errorCode: lastError.code, attempt, maxAttempts } }));
        result = { kind: "aborted" };
        break;
      }
      attempt += 1;
      result = await runAttempt(deps, turnId, attempt, workset);
      if (result.kind !== "failed") break;
      const err = result.error;
      lastError = err;
      const failed = { errorCode: err.code, attempt, maxAttempts };
      await workset.hooks.notify({ type: "modelCallFailed", error: err, attempt }, config.hookContext);
      // signal 已中止（调用方取消或 run 超时）：这次失败多半就是中止本身，只是 provider 没认出来、报成了可重试的错——
      // 不排重试、不发 retry_scheduled，按中止收场（reply 再据 deadline 区分超时）。这道门记跳过：是谁停的，不是它放弃
      if (signal.aborted) {
        gate(decide({ point: MODEL_RETRY, outcome: "skip", reason: "aborted", attrs: failed }));
        result = { kind: "aborted" };
        break;
      }
      if (attempt >= maxAttempts) {
        // 本来就不可重试的错误记 not_retryable：再给次数它也不会重试。撞窗本可以应急压缩，算次数到顶
        gate(decide({ point: MODEL_RETRY, outcome: "give_up", reason: err.retryable || err.code === "context_overflow" ? "max_attempts" : "not_retryable", attrs: failed }));
        break;
      }
      // 撞窗（provider 说上下文超了）：**应急压缩一次**再来一个 attempt。压不动 / 第二次撞 → 按失败收场。
      // 它不是重试（上下文变了），所以记改写、不发 retry_scheduled；压缩自己的判断另有 context.compact 那条
      if (err.code === "context_overflow") {
        if (await deps.compactor.recover(turnId, signal)) {
          gate(decide({ point: MODEL_RETRY, outcome: "rewrite", reason: "recover", attrs: failed }));
          continue;
        }
        gate(decide({ point: MODEL_RETRY, outcome: "give_up", reason: "recover_failed", attrs: failed }));
        break;
      }
      if (!err.retryable) {
        gate(decide({ point: MODEL_RETRY, outcome: "give_up", reason: "not_retryable", attrs: failed }));
        break;
      }
      const next = attempt + 1;
      // 服务端说了至少等多久（Retry-After 一类），就不早于它再试；它那份封顶 MAX_SERVER_RETRY_DELAY_MS
      const serverAsk = Math.min(err.retryAfterMs ?? 0, MAX_SERVER_RETRY_DELAY_MS);
      const delayMs = clampDelay(Math.max(config.retryPolicy.backoffMs(attempt), serverAsk), config.maxRetryDelayMs);
      gate(decide({ point: MODEL_RETRY, outcome: "retry", reason: "retryable", attrs: { errorCode: err.code, attempt: next, maxAttempts, delayMs } }));
      await emit({ type: "retry_scheduled", turnId, attempt: next, maxAttempts, delayMs, cause: err.code });
      await workset.hooks.notify({ type: "retryScheduled", attempt: next, maxAttempts, delayMs, cause: err.code }, config.hookContext);
      await sleep(delayMs, signal);
    }

    /* ② 工具批：只在落地后。切批见 takeBatch——连续的 `concurrent` 工具一批同跑，其余一个一批。 */
    if (result.kind === "landed") {
      const uses = toolUsesFromMessage(result.message);
      const commit = async (msg: AgentMessage): Promise<void> => {
        context.messages.push(msg);
        probe({ kind: "message_committed", message: msg }, turnId);
        await emit({ type: "message_end", message: msg });
        toolResults.push(msg as ToolResultMessage);
      };
      if (skipCauseOf(deps, steered) === null) announceCalls(uses, workset.tools, config, turnId);
      for (let i = 0; i < uses.length; ) {
        // 还没启动的不再启动：run 停了 / 被中断（signal），或用户插话改了方向（steered）。
        // **当场入账一条「没执行」的结果**（2026-11-05；此前留空、送模前由投影补）：系统决定不跑它，这件事本身就发生了
        const skip = skipCauseOf(deps, steered);
        if (skip !== null) {
          for (const use of uses.slice(i)) await commit(skipTool(use, skip, deps, turnId));
          break;
        }
        const batch = takeBatch(uses, i, workset.tools);
        i += batch.length;
        /* 一把只属于这一批的授权闸：同一时刻只挂一个问，其余在批内排队等
           （不需要问的工具不进闸，照常并行跑）。批与批之间不共用，闸随批消失。 */
        const askGate = createAskGate();
        /* **allSettled 而不是 all**：`runOneTool` 只在 emit / hook / intake 自身违约时抛，
           用 `Promise.all` 时第一个 rejection 会让同批其余的 rejection 无人接管（unhandled rejection，
           本文件的 raceAbort 已栽过一次）。这里全部消费掉，再按顺序补抛第一个。 */
        const settled = await Promise.allSettled(batch.map((use) => runOneTool(use, deps, turnId, n, workset, askGate, invalidToolCalls, steered)));
        // **入账顺序 = tool_use 出现顺序，不是完成顺序**（`context.messages` 与 message_end 都按这个序）。
        // 同批其余的调用已经执行完、副作用已经发生：**先把交出了结果的全部入账，再补抛**——
        // 跟着第一个 rejection 一起丢掉的话，投影会给它们补「没有结果」，模型会把有副作用的工具再跑一遍。
        let rejected: { reason: unknown } | null = null;
        for (const one of settled) {
          if (one.status === "rejected") {
            rejected ??= { reason: one.reason };
            continue;
          }
          await commit(one.value);
        }
        if (rejected !== null) throw rejected.reason; // 与逐个 await 时一样：turn 由外层 catch 关成 failed
        // 批中断：**已起跑的这一批各自收 signal 结束、结果照样入账**；剩下的批在下一圈开头记成「没执行」
      }
    }

    /* ③ 关 turn：gate 的 turn 边界与事件的 turn 边界重合。交出的 steer 由 reply 决定吸收 */
    const steers = (await config.intake?.closeTurn()) ?? [];
    ended = true;
    probe({ kind: "turn_ended", turnId, result, toolResultCount: toolResults.length }, turnId);
    await emit({ type: "turn_end", turnId, result, toolResults });
    return { turnId, result, toolResults, invalidToolCalls, steers };
  } catch (e) {
    // emit / hook / intake 自身坏了：turn 仍由本层关——turn_end 不靠外层补。gate 里的 turn 不在这关，
    // 留给 run 关门（closeRun）连同它 accepted 的 steer 一起报出
    if (!ended) {
      ended = true;
      const failed: AttemptResult = { kind: "failed", error: agentError("internal", "internal", errText(e), false) };
      probe({ kind: "turn_ended", turnId, result: failed, toolResultCount: toolResults.length }, turnId);
      await emit({ type: "turn_end", turnId, result: failed, toolResults });
    }
    throw e;
  }
}

/* ─────────────────── attempt ─────────────────── */

/** 一个 attempt 内 assistant 消息事件的进度：抛出时据此补齐 message_start / message_end，保成对。 */
type MessageProgress = { opened: boolean; ended: boolean };

async function runAttempt(deps: RunDeps, turnId: string, attempt: number, workset: TurnWorkset): Promise<AttemptResult> {
  const { context, emit } = deps;
  const { probe } = deps;
  probe({ kind: "attempt_started", turnId, attempt }, turnId);
  await emit({ type: "attempt_start", turnId, attempt });
  const progress: MessageProgress = { opened: false, ended: false };
  let ended = false;
  try {
    let result: AttemptResult;
    try {
      result = await callModel(deps, turnId, attempt, workset, progress);
    } catch (e) {
      // streamFn / 投影 / hook 违约抛出：仍是一次失败的 attempt——不让异常击穿 turn，配对由结构保证。
      // 与 dialect 的「stream 不许 throw」同一态度：throw 只留给 bug，bug 也要有形状。
      const error = agentError("internal", "internal", errText(e), false);
      if (!progress.ended) {
        if (!progress.opened) {
          probe({ kind: "generation_started", attempt }, turnId);
          await emit({ type: "message_start", role: "assistant" });
        }
        const failure: AgentMessage = { role: "assistant", content: [], stopReason: "error", usage: null, error, at: Date.now() };
        context.messages.push(failure);
        probe({ kind: "message_committed", message: failure, attempt }, turnId);
        await emit({ type: "message_end", message: failure });
      }
      result = { kind: "failed", error };
    }
    ended = true;
    probe({ kind: "attempt_ended", turnId, attempt, result }, turnId);
    await emit({ type: "attempt_end", turnId, attempt, result });
    return result;
  } catch (e) {
    // 连补失败消息的 emit 都坏了：attempt 仍由本层关，再上抛
    if (!ended) {
      ended = true;
      const failed: AttemptResult = { kind: "failed", error: agentError("internal", "internal", errText(e), false) };
      probe({ kind: "attempt_ended", turnId, attempt, result: failed }, turnId);
      await emit({ type: "attempt_end", turnId, attempt, result: failed });
    }
    throw e;
  }
}

async function callModel(deps: RunDeps, turnId: string, attempt: number, workset: TurnWorkset, progress: MessageProgress): Promise<AttemptResult> {
  const { context, config, emit, signal, streamFn } = deps;
  const { tools, hooks } = workset;

  /* ① AgentMessage 层变换。messages 载体的 prompt 段（`AgentContext.promptMessages`，本 run 装好的那份）在最前，
     接着按压缩状态投影 transcript（段 → 摘要、旧工具结果 → 占位；transcript 本身不动），
     再过 transformContext 与 contextBeforeBuild——上层看到的是全貌，有最终话语权。
     末尾不临时贴任何东西：贴的那份每次挪位置，会让整段对话的缓存作废。 */
  let working: AgentMessage[] = [...context.promptMessages, ...buildWorkingMessages(context.messages, context.compaction)];
  const hookMarks: { transformContext?: "kept" | "replaced"; contextBeforeBuild?: "kept" | "patched" } = {};
  if (config.transformContext !== undefined) {
    const before = working;
    working = await config.transformContext(working, signal);
    hookMarks.transformContext = working === before ? "kept" : "replaced";
  }
  if (hooks.has("contextBeforeBuild")) {
    const r = await hooks.intercept({ type: "contextBeforeBuild", messages: working }, config.hookContext);
    // 这道门（`TURN_CONTEXT_BEFORE_BUILD`，fail-open）每次交一个决定：拦下 / 改了消息 / hook 出错当它没说话 / 放行（不记）。
    // hook 给的理由与出错原文进 note（只在 content 档）；改动前后的消息是正文，不进决定
    const failed = hookFailuresOf(r);
    const attrs = { attempt, ...failed?.attrs };
    const decided = (decision: Decision): void => deps.probe({ kind: "decision", decision }, turnId);
    // block = 这个 attempt 不发：没有 assistant 消息可挂，什么都没说过账本里就不该有一条
    if (r.decision === "block") {
      decided(decide({ point: TURN_CONTEXT_BEFORE_BUILD, outcome: "reject", reason: "blocked", by: "hook", attrs, ...(r.reason !== undefined ? { note: r.reason } : {}) }));
      return { kind: "blocked", ...(r.reason !== undefined ? { reason: r.reason } : {}) };
    }
    hookMarks.contextBeforeBuild = r.event.messages === working ? "kept" : "patched";
    if (hookMarks.contextBeforeBuild === "patched") decided(decide({ point: TURN_CONTEXT_BEFORE_BUILD, outcome: "rewrite", reason: "patched", by: "hook", attrs, ...(failed !== null ? { note: failed.note } : {}) }));
    else if (failed !== null) decided(decide({ point: TURN_CONTEXT_BEFORE_BUILD, outcome: "degrade", reason: "hook_failed", by: "hook", attrs, note: failed.note }));
    else decided(decide({ point: TURN_CONTEXT_BEFORE_BUILD, outcome: "pass", attrs }));
    working = r.event.messages;
  }

  /* ①b 观测：这次送进去的上下文（`context.built`）。主线程只交编号与第一次见到的对象（`ContextMirror`），
     构成与 token 在观测线程里算——视图没被 hook 改过就交「prompt 消息 + transcript + 压缩状态」，那边用同一个投影函数重建 */
  const mirror = deps.observe?.mirror;
  if (mirror !== undefined) {
    const replaced = hookMarks.transformContext === "replaced" || hookMarks.contextBeforeBuild === "patched";
    deps.probe(
      {
        kind: "context_built",
        handoff: mirror.handoff({
          systemPrompt: context.systemPrompt,
          promptMessages: context.promptMessages,
          transcript: context.messages,
          compaction: context.compaction,
          ...(replaced ? { final: working } : {}),
          tools,
        }),
        meta: {
          purpose: "turn",
          attempt,
          hooks: hookMarks,
          converter: config.convertToLlm === defaultConvertToLlm ? "default" : "custom",
          request: {
            model: `${config.model.provider}/${config.model.id}`,
            thinkingLevel: config.thinkingLevel ?? null,
            maxOutputTokens: config.model.capabilities?.maxOutputTokens ?? null,
          },
        },
      },
      turnId,
    );
  }

  /* ② 投影：AgentMessage → 线上形状（唯一一道翻译） */
  const llmMessages = await config.convertToLlm(working);

  /* ③ 每次重解析 key（短命 token 会在长工具阶段中途过期） */
  const apiKey = await config.getApiKey?.(config.model.provider);

  /* ④ 调模型 + 消费协议（占槽逐字） */
  // **等模型时与中止信号赛跑**（2026-11-18）：signal 会交给 provider，但不能指望它配合——不理会中止的 provider
  // 会把这一轮、连同等它收尾的 `stop()` 一起拖住（退出补提取到点后，收摊一直等那次提取停下）。赛输了就不再等它：
  // 用已经流出来的半截合成一条 aborted 定稿（与 provider 自己报 aborted 时同一个 `finalizeError`），照常入账收尾
  const { probe } = deps;
  let lastPartial: AssistantMessage | null = null;
  // 流式片段只计数（2026-12-08）：片段不逐条交给探针，生成结束那条带块数、第一个片段到达的时刻与三类片段各自的首末时刻
  let streamChunks = 0;
  let firstChunkAt: number | undefined;
  const phases: { -readonly [K in StreamPhase]?: [number, number] } = {};
  const opened = await raceAbort(
    Promise.resolve(
      streamFn(config.model, { systemPrompt: context.systemPrompt, messages: llmMessages, tools: toolSchemas(tools) }, { signal, apiKey, thinkingLevel: config.thinkingLevel }),
    ),
    signal,
  );
  let final: AssistantMessage;
  if (opened.kind === "aborted") {
    final = abortedFinal(lastPartial);
  } else {
    const stream = opened.value;
    const items = stream[Symbol.asyncIterator]();
    let abandoned = false;
    while (true) {
      const step = await raceAbort(items.next(), signal);
      if (step.kind === "aborted") {
        abandoned = true;
        // 不等它：迭代器可能永远不再吐东西。`return()` 只是告诉它可以收了，结果与异常都不要
        void Promise.resolve(items.return?.()).catch(() => undefined);
        break;
      }
      if (step.value.done === true) break;
      const item = step.value.value;
      lastPartial = item.partial;
      if (item.type === "start") {
        progress.opened = true;
        probe({ kind: "generation_started", attempt }, turnId);
        await emit({ type: "message_start", role: "assistant" });
        continue;
      }
      streamChunks += 1;
      const chunkAt = Date.now();
      firstChunkAt ??= chunkAt;
      const phase: StreamPhase | null = item.type.startsWith("thinking") ? "thinking" : item.type.startsWith("text") ? "text" : item.type.startsWith("toolcall") ? "toolcall" : null;
      if (phase !== null) {
        const p = phases[phase];
        if (p === undefined) phases[phase] = [chunkAt, chunkAt];
        else p[1] = chunkAt;
      }
      // 方言丢掉的工具调用不进定稿、也就不进 transcript：记一条 tool.parse 的拒绝，否则账本里一点痕迹都没有。
      // 原因按结构化字段分（不读 message 文字）：无主片段有自己的 code；没有名字的不解析参数、直接丢（openai 方言），先于 JSON 判
      if (item.type === "warning" && item.toolCall !== undefined) {
        const tc = item.toolCall;
        const reason = item.code === "tool_call_fragment_dropped" ? "orphan_fragment" : tc.name === undefined ? "no_name" : "bad_json";
        probe(
          {
            kind: "decision",
            decision: decide({
              point: TOOL_PARSE,
              outcome: "reject",
              reason,
              attrs: { code: item.code, argsChars: tc.args.length, ...(tc.name !== undefined ? { toolName: tc.name } : {}) },
              ...(tc.id !== undefined ? { links: { toolCallId: tc.id } } : {}),
              note: tc.args,
            }),
          },
          turnId,
        );
      }
      await emit({ type: "message_update", delta: item, message: item.partial });
    }
    // **入账取权威定稿，不是槽里自己攒的 partial**——拿槽当定稿会被重放/丢包污染。被中止且不再等的那次除外：
    // 它的定稿可能永远不来
    final = abandoned ? abortedFinal(lastPartial) : await stream.result();
  }
  // 退化路径：违约或无流式后端没发过 start，补一个，保「每个定稿消息必有成对 start/end」。
  if (!progress.opened) {
    progress.opened = true;
    probe({ kind: "generation_started", attempt }, turnId);
    await emit({ type: "message_start", role: "assistant" });
  }

  const finalMsg = { ...final, at: Date.now() };
  context.messages.push(finalMsg);
  progress.ended = true;
  probe({ kind: "message_committed", message: finalMsg, attempt, stream: { chunks: streamChunks, ...(firstChunkAt === undefined ? {} : { firstChunkAt }), phases } }, turnId);
  await emit({ type: "message_end", message: finalMsg });
  if (final.usage !== null) {
    probe({ kind: "usage", usage: final.usage }, turnId);
    await emit({ type: "usage", usage: final.usage });
  }

  if (final.stopReason === "error") return { kind: "failed", error: final.error ?? agentError("provider", "internal", "未标注的失败", false) };
  if (final.stopReason === "aborted") return { kind: "aborted" };
  return { kind: "landed", message: finalMsg };
}

/* ─────────────────── 工具批：切批与批内的授权闸 ─────────────────── */

/**
 * 从 `from` 起切下一批。规则只有一条：**同一条 assistant 消息里连续的可并行调用同批**，
 * 碰到不可并行的就断批、它自己一批（长度 1，与逐个 await 的老行为逐字相同）。
 *
 * 「可并行」= 本轮快照里找得到这个名字、且那个工具自己声明了 `concurrent: true`。找不到的名字
 * （未知 / 已卸载 / 本轮才注册）一律**当不可并行**：它只会立刻拿一个错误结果回去，单独跑没有代价，
 * 而「不认识的东西保守串行」比反过来安全。
 */
function takeBatch(uses: readonly ToolUseBlock[], from: number, tools: readonly AgentTool[]): readonly ToolUseBlock[] {
  const concurrent = (u: ToolUseBlock | undefined): boolean =>
    u !== undefined && tools.find((t) => t.name === u.name)?.concurrent === true;
  if (!concurrent(uses[from])) return uses.slice(from, from + 1);
  let end = from + 1;
  while (end < uses.length && concurrent(uses[end])) end += 1;
  return uses.slice(from, end);
}

/**
 * 把这条消息里能跑的调用预告给授权 stage（`PermissionStage.announce`）。参数按修参之后的样子给；找不到的工具、
 * 参数不合法的不报——它们轮到时自己会拿到错误结果。
 */
function announceCalls(uses: readonly ToolUseBlock[], tools: readonly AgentTool[], config: AgentLoopConfig, turnId: string): void {
  if (uses.length < 2 || config.permission.announce === undefined) return;
  config.permission.announce(
    uses.flatMap((use) => {
      const tool = tools.find((t) => t.name === use.name);
      if (tool === undefined || !isModelVisible(tool)) return [];
      try {
        return [{ runId: config.runId, turnId, toolCallId: use.id, toolName: use.name, params: deepFreezePlain(prepare(tool, use.input)) }];
      } catch {
        return [];
      }
    }),
  );
}

/** 授权闸：进闸的段一次只跑一个。模型的调用一批一个闸；宿主的调用全体共用 Agent 上的一个。 */
export type AskGate = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * 串行闸：把进闸的段接成一条链。**账本本来就装得下多个 pending ask，但壳一次只答得了一个**——
 * 同时挂两个问，人看到的是一个问题被另一个盖住。所以并行的是执行，不是询问。
 * 闸只锁「挂问 + 等答复」这一段：authorize（策略自己裁决，不惊动人）在闸外，不需要问的工具压根不进闸。
 * 链尾吞掉结果与异常（只用来排队，不传播）；等在队里时 run 若中止，前面的 ask 会被 signal 封口，队伍随即排空。
 */
export function createAskGate(): AskGate {
  let tail: Promise<void> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const started = tail.then(fn);
    tail = started.then(
      () => undefined,
      () => undefined,
    );
    return started;
  };
}

/* ─────────────────── 没启动的调用 ─────────────────── */

/** 一个调用为什么没启动：run 停了（abort / 超时）、这一步被中断、或用户插话改了方向。 */
type SkipCause = "aborted" | "interrupted" | "superseded";

/** 「没执行」的结果正文（模型面，英文）：说清没跑过、为什么，模型据此决定要不要重发。 */
export const NOT_EXECUTED: Readonly<Record<SkipCause, string>> = Object.freeze({
  aborted: "Not executed: the run was stopped before this call started.",
  interrupted: "Not executed: the user interrupted before this call started.",
  superseded: "Not executed: the user sent a new message before this call started. Read it first, and issue this call again only if it is still needed.",
});

/**
 * 此刻还该不该启动一个调用；该就 null。`deps.signal` 是这一步的（run 的 + 中断口），所以 run 停了与被中断要再分一下：
 * 调用方的 signal 或 deadline 在场 → aborted，否则是中断。插话只在 run 还在跑时才算。
 */
function skipCauseOf(deps: ToolDeps, steered: AbortSignal | undefined): SkipCause | null {
  if (deps.signal.aborted) return deps.callerSignal.aborted || deps.deadline?.aborted === true ? "aborted" : "interrupted";
  if (steered?.aborted === true) return "superseded";
  return null;
}

/**
 * 没启动的调用当场记一条「没执行」的结果（`metadata.notExecuted` 标原因），观测记 `tool.start` 的跳过。
 * 不经 hook、不发 tool_execution_*：它从没进过执行管线。
 */
function skipTool(use: ToolUseBlock, cause: SkipCause, deps: ToolDeps, turnId: string): AgentMessage {
  const reason = NOT_EXECUTED[cause];
  deps.probe({ kind: "decision", decision: decide({ point: TOOL_START, outcome: "skip", reason: cause, attrs: { toolName: use.name }, links: { toolCallId: use.id }, note: reason }) }, turnId);
  return toolResultMessage(use.id, use.name, reason, true, { notExecuted: cause });
}

/* ─────────────────── 单次工具调用 ─────────────────── */

async function runOneTool(
  use: ToolUseBlock,
  deps: ToolDeps,
  turnId: string,
  iteration: number,
  workset: TurnWorkset,
  askGate: AskGate,
  /** 调用本身无效、执行前被拒时记一项（`TurnResult.invalidToolCalls`）。 */
  invalid: TurnResult["invalidToolCalls"],
  /** 本 turn 收下过 steer 就 abort：没启动的不再启动，等授权的问一并撤掉。 */
  steered: AbortSignal | undefined,
): Promise<AgentMessage> {
  const { config, emit, signal } = deps;
  const { probe } = deps;
  const { tools, hooks } = workset;
  // 同批并行起跑时，前一个被拦的这一刻 run 可能已停、或刚收下插话：没启动就别启动
  const skipAtEntry = skipCauseOf(deps, steered);
  if (skipAtEntry !== null) return skipTool(use, skipAtEntry, deps, turnId);
  // **只在本轮快照里找**。找不到的名字只拿一个准确原因回给模型，绝不从实时池里捞对象来执行。
  const tool = tools.find((t) => t.name === use.name);
  // 本次调用经过的每道门都交一个决定（放行也交，记不记由点声明定）；这几样每道门都一样
  const subject = { attrs: { toolName: use.name }, links: { toolCallId: use.id } } as const;
  if (tool === undefined) {
    // 找不到的五种原因是一个结构化的值，给模型的话从它派生；给壳的事件仍并成 not_found（事件协议不动）
    const miss = explainMissingTool(config, workset.knownToolNames, use.name);
    probe({ kind: "decision", decision: decide({ point: TOOL_LOOKUP, outcome: "reject", reason: miss.reason, ...subject, note: miss.text }) }, turnId);
    await notify(hooks, config, { type: "toolUseFailed", toolCallId: use.id, toolName: use.name, cause: "not_found", message: miss.text });
    invalid.push("not_found");
    return toolResultMessage(use.id, use.name, miss.text, true);
  }
  if (!isModelVisible(tool)) {
    // 存在但不是模型可调的（InternalTool 不上模型菜单，模型不该点它的名）
    const reason = `Tool '${use.name}' is not available to the model`;
    // 给壳的事件把它并进 not_found；观测分开记——「不存在」与「存在但模型不该点」是两件事
    probe({ kind: "decision", decision: decide({ point: TOOL_LOOKUP, outcome: "reject", reason: "not_visible", ...subject, note: reason }) }, turnId);
    await notify(hooks, config, { type: "toolUseFailed", toolCallId: use.id, toolName: use.name, cause: "not_found", message: reason });
    invalid.push("not_found");
    return toolResultMessage(use.id, use.name, reason, true);
  }
  probe({ kind: "decision", decision: decide({ point: TOOL_LOOKUP, outcome: "pass", ...subject }) }, turnId);

  /* 修参归一，随即冻结：交给 hook 的是**不可原地修改的快照**。
     - hook 想改参数只能返回 patch（新对象）；原地改会在严格模式下抛，preToolUse 是 fail-closed 档 → 拦下；
     - 因此不需要「无条件二次 prepare」来防原地改写——prepareArguments 的契约是 raw → TParams，不承诺幂等，
       第二次喂它自己的输出会把合法 normalizer 打坏（实测）。只有 hook 返回了新对象才对那份重跑一次；
     - 冻不住的（class 实例 / Map / Set / Date / 函数 / TypedArray）直接拒——不能原样放行。 */
  let params: Record<string, unknown>;
  try {
    params = deepFreezePlain(prepare(tool, use.input));
  } catch (e) {
    const message = `Invalid arguments: ${errText(e)}`;
    probe({ kind: "decision", decision: decide({ point: TOOL_ARGUMENTS, outcome: "reject", reason: "bad_params", ...subject, note: message }) }, turnId);
    await notify(hooks, config, { type: "toolUseFailed", toolCallId: use.id, toolName: use.name, cause: "bad_params", message });
    invalid.push("bad_params");
    return toolResultMessage(use.id, use.name, message, true);
  }
  probe({ kind: "decision", decision: decide({ point: TOOL_ARGUMENTS, outcome: "pass", ...subject }) }, turnId);

  /* preToolUse 拦截：block 短路；patch（返回了新对象）后**必须重跑修参**（否则等于绕过校验） */
  const pre = await hooks.intercept(
    { type: "preToolUse", toolCallId: use.id, toolName: use.name, params },
    config.hookContext,
  );
  const preFailed = hookFailuresOf(pre);
  const preAttrs = { ...subject.attrs, ...preFailed?.attrs };
  if (pre.decision === "block") {
    const reason = pre.reason ?? "Blocked by a hook";
    // fail-closed：hook 出错也走到这里（运行时按拦下处理）。有 failures 就记 hook_failed，与 hook 主动拦下分开；
    // 给模型的话不变（固定短句），出错原文只进 note
    const why = preFailed === null ? "blocked" : "hook_failed";
    probe({ kind: "decision", decision: decide({ point: TOOL_PRE_TOOL_USE, outcome: "reject", reason: why, by: "hook", attrs: preAttrs, links: subject.links, note: preFailed?.note ?? reason }) }, turnId);
    await notify(hooks, config, { type: "toolUseDenied", toolCallId: use.id, toolName: use.name, by: "hook", reason });
    return toolResultMessage(use.id, use.name, reason, true);
  }
  if (pre.event.params !== params) {
    try {
      params = deepFreezePlain(prepare(tool, pre.event.params));
    } catch (e) {
      const message = `Arguments rewritten by a hook are invalid: ${errText(e)}`;
      // 参数是 hook 改坏的，不是模型给坏的：记在 tool.preToolUse，与模型原始参数不合法（tool.arguments）分开
      probe({ kind: "decision", decision: decide({ point: TOOL_PRE_TOOL_USE, outcome: "reject", reason: "bad_params", by: "hook", ...subject, note: message }) }, turnId);
      await notify(hooks, config, { type: "toolUseFailed", toolCallId: use.id, toolName: use.name, cause: "bad_params", message });
      return toolResultMessage(use.id, use.name, message, true);
    }
    // hook 改了参数、改出来的合法：改写（改动前后的参数是正文，不进决定）
    probe({ kind: "decision", decision: decide({ point: TOOL_PRE_TOOL_USE, outcome: "rewrite", reason: "patched", by: "hook", ...subject }) }, turnId);
  } else {
    probe({ kind: "decision", decision: decide({ point: TOOL_PRE_TOOL_USE, outcome: "pass", ...subject }) }, turnId);
  }

  /* authorization（固定 stage）：参数已冻结，从这里起不可再改；authorization 只能决定。
     ask 里的 params、宿主看到的 params、execute 收到的 params 是**同一份**冻结对象。
     authInput 自身也冻：policy 若 `input.params = 另一份`，在 ESM 严格模式下当场抛 → 下面按 fail-closed 拒。
     turnId 是 loop 产的那一个（`ids.ts`），permission 与观测引用同一份。 */
  const authInput = Object.freeze({
    runId: config.runId,
    turnId,
    toolCallId: use.id,
    toolName: use.name,
    params,
  });
  let verdict: PermissionVerdict;
  // 拒绝是从哪一支来的（决定点 `TOOL_PERMISSION` 的原因）：策略说拒、裁决形状不对、authorize 抛了
  let denial: "denied" | "invalid_verdict" | "authorize_threw" = "denied";
  try {
    // authorizer 也受 run signal 管：永不 resolve 的 authorize() 不能拖住 abort/超时（实测）
    const raw = await raceAbort(Promise.resolve(config.permission.authorize(authInput)), signal);
    if (raw.kind === "aborted") {
      const message = "The run was aborted while waiting for authorization";
      probe({ kind: "decision", decision: decide({ point: TOOL_PERMISSION, outcome: "reject", reason: "aborted", ...subject, note: message }) }, turnId);
      await notify(hooks, config, { type: "toolUseFailed", toolCallId: use.id, toolName: use.name, cause: "aborted", message });
      return toolResultMessage(use.id, use.name, message, true);
    }
    // 循环不信任任何 PermissionStage 实现：这里再验一次形（Agent 的 stage 也验，两道都是 fail-closed）
    verdict = normalizeVerdict(raw.value);
    if (verdict === INVALID_VERDICT) denial = "invalid_verdict";
  } catch (e) {
    verdict = { kind: "deny", reason: `authorization threw (denied, fail-closed): ${errText(e)}` }; // 抛错 = 拒，不放行
    denial = "authorize_threw";
  }
  if (verdict.kind === "ask") {
    const askReason = verdict.reason;
    /* 进闸：批内一次只挂一个问。登记 → 两条通知 → 等答复，整段都在闸内，
       所以 `pendingPermissions` 在批内任一时刻最多一条。 */
    const asked = await askGate(async () => {
      // 在闸外排队的这段里 run 可能已停、或收下了插话：那就不再去问人
      const skip = skipCauseOf(deps, steered);
      if (skip !== null) return { kind: "skip", cause: skip } as const;
      // 只有真正进入 ask 才有 permissionId：先登记 ledger，再恰好发一次带同一 ID 的 permissionRequest。
      // 插话也撤掉这个问（改方向了，这件不跑了）——撤掉之后按「没执行」入账，见下面 cancelled 那支
      const askSignal = steered === undefined ? signal : AbortSignal.any([signal, steered]);
      const handle = config.permission.ask({ ...authInput, reason: askReason }, askSignal);
      probe({ kind: "permission_asked", toolCallId: use.id, toolName: use.name, permissionId: handle.permissionId, reason: askReason }, turnId);
      await notify(hooks, config, { type: "permissionRequest", permissionId: handle.permissionId, ...authInput, reason: askReason });
      await notify(hooks, config, {
        type: "notification",
        kind: "waiting_permission",
        permissionId: handle.permissionId,
        message: `等待授权：${use.name}（${askReason}）`,
      });
      const outcome = await handle.settled;
      // 在裁决落下的那一刻记：与 permission_asked 配成的 span 时长就是真正等人的时间，不含门闩之后的通知
      probe(
        {
        kind: "permission_settled",
        toolCallId: use.id,
        toolName: use.name,
        permissionId: handle.permissionId,
        ...(outcome.kind === "allow"
          ? { decision: "granted", decidedBy: outcome.decidedBy }
          : outcome.kind === "deny"
            ? { decision: "denied", decidedBy: outcome.decidedBy, reason: outcome.reason }
            : { decision: "cancelled", reason: outcome.reason }),
        },
        turnId,
      );
      return { kind: "asked", permissionId: handle.permissionId, settled: outcome } as const;
    });
    if (asked.kind === "skip") return skipTool(use, asked.cause, deps, turnId);
    const { permissionId, settled } = asked;
    if (settled.kind === "cancelled") {
      await notify(hooks, config, { type: "permissionCancelled", permissionId, toolCallId: use.id, reason: settled.reason });
      // 是插话撤掉的（run 还在跑）：不是「中止」，是「改方向，这件不跑了」
      if (skipCauseOf(deps, steered) === "superseded") return skipTool(use, "superseded", deps, turnId);
      const message = `Aborted while waiting for approval (${settled.reason})`;
      probe({ kind: "decision", decision: decide({ point: TOOL_PERMISSION, outcome: "reject", reason: "cancelled", ...subject, note: message }) }, turnId);
      await notify(hooks, config, { type: "toolUseFailed", toolCallId: use.id, toolName: use.name, cause: "aborted", message });
      return toolResultMessage(use.id, use.name, message, true);
    }
    if (settled.kind === "deny") {
      probe({ kind: "decision", decision: decide({ point: TOOL_PERMISSION, outcome: "reject", reason: "denied", by: settled.decidedBy, ...subject, note: settled.reason }) }, turnId);
      await notify(hooks, config, {
        type: "permissionDenied",
        permissionId,
        toolCallId: use.id,
        toolName: use.name,
        reason: settled.reason,
        decidedBy: settled.decidedBy,
      });
      await notify(hooks, config, { type: "toolUseDenied", toolCallId: use.id, toolName: use.name, by: "permission", reason: settled.reason });
      return toolResultMessage(use.id, use.name, settled.reason, true);
    }
    probe({ kind: "decision", decision: decide({ point: TOOL_PERMISSION, outcome: "pass", by: "human", ...subject }) }, turnId);
    await notify(hooks, config, { type: "permissionGranted", permissionId, toolCallId: use.id, decidedBy: "human" });
  } else if (verdict.kind === "deny") {
    // stage 替策略定的那几种拒绝（`PermissionDenyCause`：没有应答方 / 没有订阅者 / 安全分类器）按它的分类记
    const reason = denial === "denied" && verdict.cause !== undefined ? verdict.cause : denial;
    probe({ kind: "decision", decision: decide({ point: TOOL_PERMISSION, outcome: "reject", reason, by: "policy", ...subject, note: verdict.reason }) }, turnId);
    await notify(hooks, config, { type: "permissionDenied", toolCallId: use.id, toolName: use.name, reason: verdict.reason, decidedBy: "policy" });
    await notify(hooks, config, { type: "toolUseDenied", toolCallId: use.id, toolName: use.name, by: "permission", reason: verdict.reason });
    return toolResultMessage(use.id, use.name, verdict.reason, true);
  } else {
    probe({ kind: "decision", decision: decide({ point: TOOL_PERMISSION, outcome: "pass", by: "policy", ...subject }) }, turnId);
    await notify(hooks, config, { type: "permissionGranted", toolCallId: use.id, decidedBy: "policy" });
  }

  // 启动前最后一次：hook 与授权的这段里 run 停了、或收下了插话 → 不启动
  const skipBeforeStart = skipCauseOf(deps, steered);
  if (skipBeforeStart !== null) return skipTool(use, skipBeforeStart, deps, turnId);
  probe({ kind: "decision", decision: decide({ point: TOOL_START, outcome: "pass", ...subject }) }, turnId);

  probe({ kind: "tool_started", toolCallId: use.id, toolName: use.name, params }, turnId);
  await emit({ type: "tool_execution_start", toolCallId: use.id, toolName: use.name, params });

  /* 执行。铁律说 execute 绝不 reject，但工具由调用方提供——仍兜一层，违约不该击穿这一轮 */
  let result: AgentToolResult;
  // update 事件的订阅者违约不能变成 unhandled rejection（review 2026-09-07）：记下第一个，工具返回后按 emit 违约的老路补抛，
  // 由外层 catch 把 turn 关成 failed——与 tool_execution_start 的行为对齐
  let updateFailure: unknown = null;
  const updates: Promise<void>[] = [];
  /** 执行中回报的中间进展次数（2026-12-08）：进展不逐条交给探针，工具结束那条带这个数。 */
  let progressUpdates = 0;
  /** 工具违约（抛了、或交回来的不是一份结果）：记成一条出错的工具结果，这一轮照常往下走。 */
  const crashedWith = async (message: string) => {
    await notify(hooks, config, { type: "toolUseFailed", toolCallId: use.id, toolName: use.name, cause: "crashed", message });
    const crashed: AgentToolResult = { content: message, isError: true, metadata: null };
    // `crashed`：工具违约，与工具自己交回一份 error 结果分开（2026-12-02）
    probe({ kind: "tool_ended", toolCallId: use.id, toolName: use.name, result: crashed, crashed: true, progressUpdates }, turnId);
    await emit({ type: "tool_execution_end", toolCallId: use.id, toolName: use.name, result: crashed });
    return toolResultMessage(use.id, use.name, message, true);
  };
  try {
    result = await tool.execute(params, {
      runId: config.runId,
      turnId,
      toolCallId: use.id,
      workspace: config.workspace,
      sessionId: config.sessionId ?? null,
      iteration,
      signal,
      onUpdate: (partial) => {
        progressUpdates += 1;
        updates.push(
          emit({ type: "tool_execution_update", toolCallId: use.id, partial }).catch((e: unknown) => {
            updateFailure ??= e;
          }),
        );
      },
    });
  } catch (e) {
    return crashedWith(`Tool '${use.name}' threw: ${errText(e)}`);
  }
  await Promise.all(updates); // 都已挂 catch，这里只是等它们 settle、让 updateFailure 定下来（工具返回时 emit 可能还在飞）
  if (updateFailure !== null) throw updateFailure;
  // **返回值也验形**：忘了 return 的工具交回 undefined，后面读 `result.content` 会抛、整个 run 以 internal 收场、
  // tool_use 落单；形状不对的（content 不是字符串）则一路进 transcript，之后每次请求都带着这条坏消息
  const malformed = toolResultProblem(result);
  if (malformed !== null) return crashedWith(`Tool '${use.name}' ${malformed}`);

  /* postToolUse 拦截：可改写结果，也可 block */
  const post = await hooks.intercept(
    { type: "postToolUse", toolCallId: use.id, toolName: use.name, params, result },
    config.hookContext,
  );
  // block 与 preToolUse 同一条语义（review 2026-09-07，#3 拍板）：此前 decision / reason 在这里被整个丢掉，工具结果
  // 照样入账送模，按 ABI 写 block 的 hook 一个字都不生效。patch 在 block 之前已经合并（runtime.ts 先合 patch 再判
  // block），所以同时返回 patch + block 的 hook 脱敏那半仍生效，但入账的只有 block 的 reason。
  // 工具已经跑过（tool_execution_start 发过了），所以这里要补 tool_execution_end 把事件配对收口。
  const postFailed = hookFailuresOf(post);
  const postAttrs = { ...subject.attrs, ...postFailed?.attrs };
  if (post.decision === "block") {
    const reason = post.reason ?? "Blocked by a hook";
    // 工具已经跑过：这条拦截发生在 tool_started 之后、tool_ended 之前，结果被换成了拦截原因。
    // 之前有 hook 出错（fail-open 当它没说话）的，出错的 id 记在 attrs
    probe({ kind: "decision", decision: decide({ point: TOOL_POST_TOOL_USE, outcome: "reject", reason: "blocked", by: "hook", attrs: postAttrs, links: subject.links, note: reason }) }, turnId);
    await notify(hooks, config, { type: "toolUseDenied", toolCallId: use.id, toolName: use.name, by: "hook", reason });
    const denied: AgentToolResult = { content: reason, isError: true, metadata: null };
    probe({ kind: "tool_ended", toolCallId: use.id, toolName: use.name, result: denied, progressUpdates }, turnId);
    await emit({ type: "tool_execution_end", toolCallId: use.id, toolName: use.name, result: denied });
    return toolResultMessage(use.id, use.name, reason, true);
  }
  // hook 改写出来的结果同样验形。写坏的（null、content 不是字符串）当这条 hook 没说话、用工具自己的那份：
  // postToolUse 是 fail-open，一条写坏的 patch 不能打死这个 run，更不能进 transcript
  const accepted = toolResultProblem(post.event.result) === null ? post.event.result : result;
  // 每次调用只交一个决定，先看结果怎么样了：改了且合法是改写；改了但写坏、退回工具自己那份是降级；
  // 没改但有 hook 出错（当它没说话）也是降级；都没有才是放行。出错的 hook 在 attrs / note 里
  if (post.event.result !== result) {
    const patched = accepted !== result;
    probe({ kind: "decision", decision: decide({ point: TOOL_POST_TOOL_USE, outcome: patched ? "rewrite" : "degrade", reason: patched ? "patched" : "bad_patch", by: "hook", attrs: postAttrs, links: subject.links, ...(postFailed !== null ? { note: postFailed.note } : {}) }) }, turnId);
  } else if (postFailed !== null) {
    probe({ kind: "decision", decision: decide({ point: TOOL_POST_TOOL_USE, outcome: "degrade", reason: "hook_failed", by: "hook", attrs: postAttrs, links: subject.links, note: postFailed.note }) }, turnId);
  } else {
    probe({ kind: "decision", decision: decide({ point: TOOL_POST_TOOL_USE, outcome: "pass", ...subject }) }, turnId);
  }

  // 图片入账前再验一遍（`usableToolImages`）：hook 也能改写图片，所以排在它之后
  const finalResult = withUsableImages(accepted);

  // 超不超上限只判这一次：探针的 `spilled` 与下面的外存用同一个结果（2026-12-02，不为观测多数一遍字）
  const save = config.saveToolOutput;
  const spills = save !== undefined && exceedsInline(finalResult.content, tool.maxInlineTokens ?? TOOL_OUTPUT_INLINE_TOKENS);
  probe({ kind: "tool_ended", toolCallId: use.id, toolName: use.name, result: finalResult, ...(spills ? { spilled: true } : {}), progressUpdates }, turnId);
  await emit({ type: "tool_execution_end", toolCallId: use.id, toolName: use.name, result: finalResult });
  // **入账前外存**（2026-11-02）：事件与 hook 拿的是全文，记进对话的超上限就只剩说明加头尾预览、全文进会话目录。
  // 读回工具不在本轮菜单上（比如角色收紧掉了）就不在说明里点它的名——不教模型用它没有的工具
  const recorded = spills && save !== undefined ? await spillOversized(finalResult, use.id, save, { readBack: tools.some((t) => t.name === TOOL_OUTPUT_READ) }) : finalResult;
  return toolResultMessage(
    use.id,
    use.name,
    recorded.content,
    recorded.isError,
    recorded.metadata as Record<string, unknown> | null,
    recorded.images,
  );
}

/** 去掉不能用的图片、把去掉的原因接在正文后面。没有图就原样返回。 */
function withUsableImages(result: AgentToolResult): AgentToolResult {
  if (result.images === undefined || result.images.length === 0) return result;
  const { images, dropped } = usableToolImages(result.images);
  const { images: _all, ...rest } = result;
  return {
    ...rest,
    content: [result.content, ...dropped].filter((s) => s !== "").join("\n"),
    ...(images.length > 0 ? { images } : {}),
  };
}

/**
 * 宿主发起的一次工具调用（`AgentRuntime.callTool()`，2026-12-22）：与模型的调用走**同一个** `runOneTool`——
 * 修参、preToolUse、授权、执行、postToolUse、每道门的决定点一步不少。它曾经有过一条绕开这些的后门（hook 直调
 * InternalTool，2026-08-25 删掉），所以这里只换入口、不另写一条流水线。
 *
 * 与模型的调用只差三样：没有 turn（`turnId` 就用这次调用自己的 runId，span 直接挂在 run 下）；没有插话可吃；
 * 结果交回给宿主、不进 transcript，所以不外存（`config.saveToolOutput` 由调用方去掉）。`config.getTools()` 就是这次能调的那些。
 */
export async function runHostTool(
  use: ToolUseBlock,
  deps: { readonly config: AgentLoopConfig; readonly probe: LoopProbeFn; readonly signal: AbortSignal; readonly askGate: AskGate },
): Promise<AgentToolResult> {
  const { config, probe, signal, askGate } = deps;
  const workset: TurnWorkset = { tools: config.getTools(), knownToolNames: new Set(config.knownToolNames()), hooks: config.hooks.snapshot() };
  // 工具事件（tool_execution_*）不发：那是给壳画对话、归约 Agent 状态用的，这次调用两样都不属于
  const emit: Emit = () => Promise.resolve();
  const m = await runOneTool(use, { config, emit, probe, signal, callerSignal: signal, deadline: undefined }, config.runId, 1, workset, askGate, [], undefined);
  if (m.role !== "toolResult") throw new Error("runOneTool 交回的不是一条工具结果");
  return { content: m.content, isError: m.isError, metadata: m.metadata, ...(m.images === undefined ? {} : { images: m.images }) };
}

/**
 * 本轮快照里没有这个名字时，给模型一个准确原因：
 *   - 本轮开始时池里就没有 → 「未知工具」。**即使此刻池里已经有了也一样**——
 *     它是本轮开始后才注册的，归下一轮；实时池不能成为第二条解析路。
 *   - 本轮开始时已知 → 去问实时池要原因：禁用（带来源给的话）/ 已卸载 /
 *     本轮开始时被禁用、中途又恢复了（下一轮起可用）。**只取原因，不取对象。**
 */
/**
 * 工具（或 postToolUse hook 的 patch）交回来的是不是一份能入账的结果：`content` 是字符串、`isError` 是布尔、
 * `images` 给了就得是数组。是 → null；不是 → 一句接在 `Tool 'x' ` 后面给模型看的话。
 * 类型系统管不到这里：工具来自扩展与 MCP，hook 的 patch 是运行时合并的。
 */
function toolResultProblem(result: unknown): string | null {
  if (typeof result !== "object" || result === null) return `returned ${result === null ? "null" : typeof result} instead of a tool result`;
  const r = result as { content?: unknown; isError?: unknown; images?: unknown };
  if (typeof r.content !== "string") return `returned a result whose content is not a string (${r.content === null ? "null" : typeof r.content})`;
  if (typeof r.isError !== "boolean") return "returned a result without a boolean isError";
  if (r.images !== undefined && !Array.isArray(r.images)) return "returned a result whose images is not an array";
  return null;
}

/**
 * 本轮快照里找不到这个名字时，为什么找不到（`TOOL_LOOKUP` 的原因）与给模型的那句话（从原因派生）：
 *   · `unknown`：这一轮开头的名字表里就没有（编的名字、被角色收紧掉的、本轮中途才注册的）；
 *   · `unloaded`：开头有、现在池里没了；
 *   · `disabled` / `deferred`：来源说禁用了 / 还没经 tool_search 取过 schema，话用来源给的；
 *   · `not_yet_available`：开头不可用、现在可用了（中途装上或启用），下一轮才有。
 */
function explainMissingTool(
  config: AgentLoopConfig,
  known: ReadonlySet<string>,
  name: string,
): Readonly<{ reason: "unknown" | "unloaded" | "disabled" | "deferred" | "not_yet_available"; text: string }> {
  if (!known.has(name)) return { reason: "unknown", text: `Unknown tool '${name}'` };
  const r = config.resolveTool(name);
  if (!r.ok) return r.reason === "not_found" ? { reason: "unloaded", text: `Tool '${name}' has been unloaded` } : { reason: r.reason, text: r.message };
  return { reason: "not_yet_available", text: `Tool '${name}' was unavailable when this turn started; it is available from the next turn` };
}

/**
 * 与 signal 赛跑：signal 先到就不再等 promise。**promise 之后的 rejection 也必须有人接**——
 * 上一版在 rejection 分支里 `resolve(Promise.reject(e))`，signal 先赢之后外层已经完成，新造的
 * rejected promise 无人接管，变成 unhandled rejection（实测）。这里始终用 `.then(_, reject)` 消费：
 * 晚到的 rejection 调 `reject(e)` 是 no-op，但已被 handler 接走。
 */
/** 中止后不再等 provider 时的定稿：已经流出来的半截（一个字都没有就是空的）记成 aborted。 */
function abortedFinal(partial: AssistantMessage | null): AssistantMessage {
  return finalizeError(partial ?? emptyAssistant(), agentError("provider", "aborted", "请求被中止", false));
}

function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<{ kind: "value"; value: T } | { kind: "aborted" }> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve({ kind: "aborted" });
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ kind: "value", value });
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e); // 先赢的是 abort 时这是 no-op，但 rejection 已被消费
      },
    );
  });
}

function prepare(tool: ModelTool | McpTool, raw: unknown): Record<string, unknown> {
  // McpTool 没有 prepareArguments（参数 schema 是服务器给的，模型按它产出）→ 走形状垫片
  if (tool.kind === "model" && tool.prepareArguments !== undefined) {
    return tool.prepareArguments(raw) as Record<string, unknown>;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`Expected an object argument, got ${Array.isArray(raw) ? "an array" : typeof raw}`);
  }
  return raw as Record<string, unknown>;
}

async function notify(
  hooks: HookWorkset,
  config: AgentLoopConfig,
  event: Parameters<HookWorkset["notify"]>[0],
): Promise<void> {
  await hooks.notify(event, config.hookContext);
}

export { agentError, toolSchemas };
export type { Emit };
