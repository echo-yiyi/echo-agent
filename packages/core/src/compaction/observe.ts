// 压缩流水线的观测探针：一次压缩的起止，在流水线的执行节点上记。
//
// 与 `loop/observe.ts` 同一条规矩：**观测是插桩，不是事件协议**——这里不转发 `compaction_start / compaction_end`
// 这两个给壳的事件，流水线在同一个节点上与 emit 并列调探针。
//
// 纯 Web-standard（不碰 `node:`）。

import type { CompactionReason, CompactionState } from "./types.ts";
import type { CapabilityFactDescriptor, CapabilityFactSink, ObservationFactProjection } from "../observability/fact-sink.ts";
import type { ObservationCapturePolicy } from "../observability/types.ts";
import { projectDecision, type Decision, type DecisionMemo, type DecisionPoint } from "../observability/decision.ts";
import { compactionSpanIdOf } from "../loop/ids.ts";

export const COMPACTION_INSTRUMENTATION = { name: "echo.compaction", version: "2" } as const;

export const SPAN_CONTEXT_COMPACT = "context.compact";

/**
 * 判过一次要不要压（决定点，docs/decisions/implemented/2026-11-30-decision-points-one-record.md）：每次流水线被调就判一次，
 * 自动压缩每轮都判，判的结果本身就是要看的数据（「为什么一直没压」「压之前多大、目标多大」），所以放行也记。
 *   · 放行：没到触发线；
 *   · 跳过：没注册阶段 / 目录没标窗口 / 上次压完仍在线上、上下文还没再涨一截（`cooldown`，2026-11-13）/ preCompact 拦下；
 *   · 改写：开压（`run`）。
 * 数是压缩自己本来就算的那几个（没算到那一步的不带），观测不为它多算一拍。
 */
export const CONTEXT_COMPACT = {
  id: "context.compact",
  reasons: ["no_stage", "no_window", "cooldown", "hook_blocked", "run"],
  pass: "record",
} as const satisfies DecisionPoint;

/** 压缩声明的全部决定点（公开读面 `DECISION_POINTS` 从这里汇总）。 */
export const COMPACTION_DECISION_POINTS: readonly DecisionPoint[] = [CONTEXT_COMPACT];

/** 一次判断带的数：压缩本来就算的那几个；没算到、或窗口未知（null）的不带。 */
export type CompactionNumbers = Readonly<{ used?: number; window?: number | null; target?: number; goal?: number; calibration?: number; overhead?: number }>;

/** 判断的 attrs：起因（`auto` / `overflow` / `manual` / `idle`）加上算过的数。 */
export function compactionAttrs(reason: CompactionReason, numbers: CompactionNumbers = {}): Record<string, string | number> {
  const attrs: Record<string, string | number> = { compactionReason: reason };
  for (const key of ["used", "window", "target", "goal", "calibration", "overhead"] as const) {
    const v = numbers[key];
    if (typeof v === "number") attrs[key] = v;
  }
  return attrs;
}

/**
 * 一次压缩里每个阶段的结局（2026-12-02，`context.compact` span 结束时带）：`applied`（采纳，上下文变了）/ `no_change`（阶段没改动）/
 * `not_smaller`（自动或空闲压缩时改出来的不比原来小，没采纳）/ `failed`（阶段抛错，跳过它接着走）/
 * `skipped_goal_met`（自动压缩已压到目标，后面的没轮到）/ `skipped_aborted`（被中止，后面的没轮到）。阶段名是标识，metadata 档就记。
 */
export type CompactionStageResult = Readonly<{
  stage: string;
  result: "applied" | "no_change" | "not_smaller" | "failed" | "skipped_goal_met" | "skipped_aborted";
}>;

export type CompactionFactBody =
  /** `startedAt`：开压那一刻（2026-12-08），开始与结束两条都带，拼出同一个 span id（`compactionSpanIdOf`）。 */
  | { kind: "compaction_started"; reason: CompactionReason; startedAt: number }
  | { kind: "compaction_ended"; reason: CompactionReason; startedAt: number; compaction: CompactionState; stages: readonly string[]; results: readonly CompactionStageResult[]; contextTokens: number }
  /**
   * 带 `stage`：那个阶段抛错（流水线跳过它继续）；不带：整条跑完没有任何一段改动上下文。
   * 此前给壳的 `compactionFailed` 没人收（TUI 的 default 分支丢掉），观测也不记——压缩失败完全不可见。
   */
  | { kind: "compaction_failed"; reason: CompactionReason; stage?: string; message: string }
  /** 判过一次要不要压（`CONTEXT_COMPACT`）。投影是观测的唯一一份（`projectDecision`）。 */
  | { kind: "decision"; decision: Decision };

/**
 * 带发生时刻与所在循环身份的事实：`runId` 是跑这次压缩的循环的 run，`turnId` 只在 turn 里撞窗应急时才有
 * （轮首的自动压缩发生在两轮之间）。与循环事实同一条规矩：身份自带，不从外面那个 Agent 补。
 */
export type CompactionFact = CompactionFactBody & Readonly<{ at: number; runId: string; turnId?: string }>;

export type CompactionProbe = CapabilityFactSink<CompactionFact>;

/** 节点上调它：补发生时刻与身份，交给探针。没给探针就什么都不做。 */
export function probeCompaction(sink: CompactionProbe | undefined, where: Readonly<{ runId: string; turnId?: string }>, fact: CompactionFactBody): void {
  sink?.offer({ ...fact, at: Date.now(), runId: where.runId, ...(where.turnId !== undefined ? { turnId: where.turnId } : {}) } as CompactionFact);
}

function scopeOf(fact: CompactionFact): Readonly<Record<string, string>> {
  return { runId: fact.runId, ...(fact.turnId !== undefined ? { turnId: fact.turnId } : {}) };
}

/** `context.compact` span 的位置（2026-12-08）：挂在所在的 turn，不在 turn 里就挂 run。 */
function compactionCorrelation(fact: CompactionFact, startedAt: number): { spanId: string; parentSpanId: string } {
  const parent = fact.turnId ?? fact.runId;
  return { spanId: compactionSpanIdOf(parent, startedAt), parentSpanId: parent };
}

export function projectCompactionFact(fact: CompactionFact, policy: ObservationCapturePolicy, memo?: DecisionMemo): ObservationFactProjection | null {
  if (policy === "off") return null;
  const base = { occurredAt: fact.at } as const;
  const content = policy === "content";
  switch (fact.kind) {
    case "compaction_started":
      return {
        ...base,
        kind: "span_start",
        name: SPAN_CONTEXT_COMPACT,
        scope: scopeOf(fact),
        correlation: compactionCorrelation(fact, fact.startedAt),
        attributes: { reason: fact.reason },
        body: { reason: fact.reason },
      };
    case "compaction_ended": {
      // metadata 档：只有形状（段数、清到哪、哪些阶段动了、压完多大）；content 档才带各段摘要正文
      const body: Record<string, unknown> = {
        reason: fact.reason,
        stages: [...fact.stages],
        stageResults: fact.results.map((r) => ({ stage: r.stage, result: r.result })),
        spans: fact.compaction.spans.map((s) => (content ? { from: s.from, to: s.to, summary: s.summary } : { from: s.from, to: s.to, summaryChars: s.summary?.length ?? 0 })),
        clearedBefore: fact.compaction.clearedBefore,
        contextTokens: fact.contextTokens,
      };
      return {
        ...base,
        kind: "span_end",
        name: SPAN_CONTEXT_COMPACT,
        scope: scopeOf(fact),
        correlation: compactionCorrelation(fact, fact.startedAt),
        attributes: { reason: fact.reason, changed: fact.stages.length > 0 },
        body,
      };
    }
    case "compaction_failed": {
      // 阶段名是标识，metadata 档就记；错误消息来自第三方阶段，可能带上下文正文，只在 content 档记
      const attrs: Record<string, string> = { reason: fact.reason };
      if (fact.stage !== undefined) attrs.stage = fact.stage;
      const body: Record<string, unknown> = { ...attrs };
      if (content) body.message = fact.message;
      return { ...base, kind: "event", name: "context.compact.failed", scope: scopeOf(fact), attributes: attrs, body };
    }
    case "decision":
      return projectDecision(fact.decision, { occurredAt: base.occurredAt, scope: scopeOf(fact) }, policy, memo);
  }
}

export const compactionFactDescriptor: CapabilityFactDescriptor<CompactionFact> = {
  instrumentation: COMPACTION_INSTRUMENTATION,
  project: projectCompactionFact,
};
