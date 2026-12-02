// Memory 的领域观测（Memory 行）：module-local fact union + descriptor，与语义 owner 共址。
//
// 事实只在**唯一 emission point** 产生——五种公开 mutation 的最外层 `finishMemoryMutation()`（harness.ts），
// 在 semantic reject、primary storage settle 与 index refresh outcome 都已知之后恰发一次；compose 在
// `renderMemoryContent()` 出数据的那一刻（或沿用冻结那份的那一刻）发一次。这里不 import Sequencer，也不知道 tap 长什么样。
//
// 后台两件事的**门**是两个决定点（docs/decisions/implemented/2026-11-30-decision-points-one-record.md）：提取（`MEMORY_EXTRACT`）、
// 整理的每一层（`MEMORY_DREAM`），各带一个封闭的原因集；放行的提取不记（它自己是一个子循环 run）。这两种决定是 run 之外的活动：
// 判的那一刻触发它的 run 可能已经封口（封口后的 run 不再收记录），所以不挂 run，`triggeredBy` / `startedRunId` 只是链回 run 的引用。
//
// 隐私（OR9）：metadata 档只留 partition / mode / operation / stage / outcome 与 **pathDigest**
// （`HMAC-SHA256(observationPathKey, normalizedPath)`，跨 run 可关联、不可枚举明文）；错误原文只投 reasonCode + digest。
// content 档才带 normalized path 与原文。**digest 放 body 不放 attributes**——它是高基数值。
// 摘要由观测线程算（投影只声明 `digests`，fact-sink.ts）：key 在观测线程里，节点上不算哈希。

import type { CapabilityFactDescriptor, ObservationFactProjection } from "../observability/fact-sink.ts";
import type { ObservationCapturePolicy } from "../observability/types.ts";
import { projectDecision, type Decision, type DecisionMemo, type DecisionPoint } from "../observability/decision.ts";

export type MemoryOperation = "create" | "replace" | "insert" | "delete" | "rename";

export type MemoryMutationOutcome = "committed" | "rejected" | "failed" | "partial";

/** 失败 / 半提交发生在哪一段：read（读现有内容）/ check（写入校验）/ write（主存储写）/ remove（删）/ remove-source（rename 的第二段） */
export type MemoryMutationStage = "read" | "check" | "write" | "remove" | "remove-source";

/** `refreshIndex()` 的结果：非 indexed 模块 not-applicable；重建失败仍 report 不抛，但要让 outcome 可见。 */
export type MemoryIndexOutcome = "not-applicable" | "ok" | "failed";

/** 提取这道门的原因集（`MEMORY_EXTRACT` 的 reasons；`ExtractSkipReason` 由它推出，原因只在这一处列）。 */
const EXTRACT_SKIP_REASONS = ["not_allowed", "no_scope", "no_modules", "overlap", "epoch_changed", "empty_range", "too_short", "too_few_turns", "aborted"] as const;

/**
 * 提取这次没跑的原因（封闭集）：
 *   · `not_allowed`：收摊中或丢了锁，后台改记忆已关闸；
 *   · `no_scope`：作用域还没绑（还没跑过 run）；
 *   · `no_modules`：一个记忆模块都没有，没地方可写；
 *   · `overlap`：这条 reply 前台自己写过记忆（游标不动，下次连同这段一起看）；
 *   · `epoch_changed`：transcript 被清空或换掉了；
 *   · `empty_range`：游标之后没有新消息（前一次提取已经看过）；
 *   · `too_short`：游标之后用户亲口说的话没攒够；
 *   · `too_few_turns`：轮数没攒满；
 *   · `aborted`：排队等的时候被中止（stop / 丢锁）。
 */
export type ExtractSkipReason = (typeof EXTRACT_SKIP_REASONS)[number];

/** 整理这道门跳过的原因集（`MEMORY_DREAM` 的 reasons；`DreamDecision` 由它加上 `due` 推出）。 */
const DREAM_SKIP_REASONS = ["in_progress", "too_soon", "few_writes", "few_turns", "few_files", "locked"] as const;

/**
 * 整理对一层判了什么（封闭集）。`due` 是开整，其余是跳过：
 *   · `due`：配了的门全满足；
 *   · `in_progress`：这一层有一次整理还在进行（锁没过期）；
 *   · `too_soon`：距上次整理不够间隔；
 *   · `few_writes` / `few_turns` / `few_files`：写入次数 / 轮数 / 文件数没攒够；
 *   · `locked`：别的会话正在整理这一层（试拿锁没拿到）。
 */
export type DreamDecision = "due" | (typeof DREAM_SKIP_REASONS)[number];

/** 回复收尾后要不要起一次记忆提取。放行不记：跑起来的提取自己是一个子循环 run，跑完有 `memory.extract.finished`。 */
export const MEMORY_EXTRACT = { id: "memory.extract", reasons: EXTRACT_SKIP_REASONS, pass: "drop" } as const satisfies DecisionPoint;
/** 回到 idle 后对每一层判要不要整理。放行（`due`）也记，`startedRunId` 链到那次整理。 */
export const MEMORY_DREAM = { id: "memory.dream", reasons: DREAM_SKIP_REASONS, pass: "record" } as const satisfies DecisionPoint;

/** 记忆声明的全部决定点（公开读面 `DECISION_POINTS` 从这里汇总）。 */
export const MEMORY_DECISION_POINTS: readonly DecisionPoint[] = [MEMORY_EXTRACT, MEMORY_DREAM];
/**
 * 提取跑了的那一次是怎么结束的（2026-11-16，封闭集）：
 *   · `completed`：模型自己收尾；
 *   · `partial`：中途停了但写成过——游标不动、下次重看（2026-11-17 起；此前推过去）；
 *   · `failed`：一条没写成就停了——游标不动，下次重看；
 *   · `abandoned`：连续没看完到了上限——放弃这段，游标推过去。
 */
export type ExtractAttemptOutcome = "completed" | "partial" | "failed" | "abandoned";

/**
 * `settleMemory()` 与 `Echo.stop()` 交给宿主的提取结局（2026-11-17）。沿用提取的四种结局与跳过原因，只多一种：
 *   · `aborted`：到了时限（或收摊）被中止，游标不动、下次再看；
 *   · `skipped`：门没过，原因见 `ExtractSkipReason`（没装记忆、丢锁这类也记成 `not_allowed`；没有新内容是 `empty_range`）。
 */
export type MemorySettleResult =
  | Readonly<{ kind: "completed"; written: number }>
  | Readonly<{ kind: "partial" | "abandoned"; written: number; reason: string }>
  | Readonly<{ kind: "failed"; reason: string }>
  | Readonly<{ kind: "aborted" }>
  | Readonly<{ kind: "skipped"; reason: ExtractSkipReason }>;

export type MemoryFact =
  | Readonly<{
      kind: "mutation";
      operation: MemoryOperation;
      outcome: MemoryMutationOutcome;
      /** normalized memory path（rename 是 from）。只进 digest / content。 */
      path: string;
      /** rename 的目标。 */
      toPath?: string;
      partition?: string;
      mode?: string;
      /** committed 时写入后的字符数。 */
      chars?: number;
      stage?: MemoryMutationStage;
      indexOutcome?: MemoryIndexOutcome;
      /** rejected / failed / partial 的低基数分类；原文只在 content 档出现。 */
      reasonCode?: string;
      message?: string;
      /** committed 的写入（create / replace / insert）：写成的整份内容与写之前的那份。只是引用，`content` 档才存成 blob。 */
      content?: string;
      before?: string;
      /** 在工具里写的：那次调用（因果，2026-12-02）。投影进 scope，记录挂在那次调用上。 */
      toolCallId?: string;
      occurredAt: number;
    }>
  | Readonly<{
      kind: "compose";
      /**
       * true = 沿用会话里冻结的那份（`MemoryFreeze`），没重读盘——这时没有组装，模块数 / 块数 / 字数都没有
       * （那条记忆正文多大，看同一个 run 的 `context.built` 构成里 `prompt` · `memory-contents` 那一块）。
       */
      reused: boolean;
      regions?: number;
      blocks?: number;
      /** 组装出的各块正文的字符数合计（不含段标题与说明）。 */
      chars?: number;
      occurredAt: number;
    }>
  /**
   * 后台的两道门（`MEMORY_EXTRACT` / `MEMORY_DREAM`）。投影是观测的唯一一份（`projectDecision`），scope 为空：run 之外的活动。
   * 提取的 attrs 带 `force`（退出前那次补跑，不看攒了几轮），整理的带 `layer`；`triggeredBy` 是触发它的 run。
   */
  | Readonly<{ kind: "decision"; decision: Decision; occurredAt: number }>
  | Readonly<{
      kind: "extract_finished";
      outcome: ExtractAttemptOutcome;
      /** 这一次写成了几条。 */
      written: number;
      /** 中途停下的原因码（部分完成、失败、放弃才有）：循环的错误码，被 hook 拦下是 `hook_blocked`。 */
      reasonCode?: string;
      /** 那次提取子循环的 runId。 */
      extractRunId: string;
      /** 这次看的那一段在会话记录里的消息下标，左闭右开（2026-11-17，`ExtractRange.from` / `to`）。 */
      from: number;
      to: number;
      triggeredBy?: string;
      occurredAt: number;
    }>;

export const MEMORY_INSTRUMENTATION = { name: "echo.memory", version: "2" } as const;

/** Memory 的 descriptor：project 是纯函数。 */
export const memoryFactDescriptor: CapabilityFactDescriptor<MemoryFact> = {
  instrumentation: MEMORY_INSTRUMENTATION,
  project(fact: MemoryFact, policy: ObservationCapturePolicy, memo?: DecisionMemo): ObservationFactProjection | null {
    if (policy === "off") return null;
    const content = policy === "content";
    if (fact.kind === "compose") {
      const counts = { ...(fact.regions === undefined ? {} : { regions: fact.regions }), ...(fact.blocks === undefined ? {} : { blocks: fact.blocks }) };
      return {
        occurredAt: fact.occurredAt,
        kind: "event",
        name: "memory.compose",
        scope: {},
        attributes: { reused: fact.reused, ...counts },
        body: { reused: fact.reused, ...counts, ...(fact.chars === undefined ? {} : { chars: fact.chars }) },
      };
    }
    // run 之外的活动：空 scope，链回 run 靠决定里的 triggeredBy / startedRunId
    if (fact.kind === "decision") return projectDecision(fact.decision, { occurredAt: fact.occurredAt, scope: {} }, policy, memo);
    if (fact.kind === "extract_finished") {
      const reason: Record<string, string> = fact.reasonCode === undefined ? {} : { reasonCode: fact.reasonCode };
      const attributes: Record<string, string | number | boolean> = { outcome: fact.outcome, written: fact.written, runId: fact.extractRunId, from: fact.from, to: fact.to, ...reason };
      return {
        occurredAt: fact.occurredAt,
        kind: "event",
        name: "memory.extract.finished",
        scope: {},
        attributes,
        body: {
          outcome: fact.outcome,
          written: fact.written,
          extractRunId: fact.extractRunId,
          from: fact.from,
          to: fact.to,
          ...reason,
          ...(fact.triggeredBy === undefined ? {} : { triggeredBy: fact.triggeredBy }),
        },
      };
    }
    const attributes: Record<string, string | number | boolean> = { operation: fact.operation, outcome: fact.outcome };
    if (fact.partition !== undefined) attributes.partition = fact.partition;
    if (fact.mode !== undefined) attributes.mode = fact.mode;
    if (fact.stage !== undefined) attributes.stage = fact.stage;
    if (fact.indexOutcome !== undefined) attributes.indexOutcome = fact.indexOutcome;
    if (fact.reasonCode !== undefined) attributes.reasonCode = fact.reasonCode;
    const body: Record<string, unknown> = {
      operation: fact.operation,
      outcome: fact.outcome,
      ...(fact.partition === undefined ? {} : { partition: fact.partition }),
      ...(fact.mode === undefined ? {} : { mode: fact.mode }),
      ...(fact.chars === undefined ? {} : { chars: fact.chars }),
      ...(fact.stage === undefined ? {} : { stage: fact.stage }),
      ...(fact.indexOutcome === undefined ? {} : { indexOutcome: fact.indexOutcome }),
      ...(fact.reasonCode === undefined ? {} : { reasonCode: fact.reasonCode }),
    };
    // metadata 只投 digest：`AgentToolResult` 的错误原文常内嵌明文 path，不能借 rejected / failed body 带回来
    const digests: Record<string, { text: string; keyed?: true }> =
      fact.operation === "rename" ? { fromPathDigest: { text: fact.path, keyed: true }, toPathDigest: { text: fact.toPath ?? "", keyed: true } } : { pathDigest: { text: fact.path, keyed: true } };
    if (fact.message !== undefined) digests.reasonDigest = { text: fact.message };
    if (content) {
      body.path = fact.path;
      if (fact.toPath !== undefined) body.toPath = fact.toPath;
      if (fact.message !== undefined) body.message = fact.message;
    }
    // content 档：写成的整份与写之前的那份存成 blob（记录里只放引用，正文可能比一条记录的上限大）
    const blobs: Record<string, string> = {};
    if (content && fact.content !== undefined) blobs.content = fact.content;
    if (content && fact.before !== undefined) blobs.before = fact.before;
    return {
      occurredAt: fact.occurredAt,
      kind: "event",
      name: `memory.mutation.${fact.outcome}`,
      scope: fact.toolCallId === undefined ? {} : { toolCallId: fact.toolCallId },
      attributes,
      body,
      digests,
      ...(Object.keys(blobs).length === 0 ? {} : { blobs }),
    };
  },
};
