// Inbox 的领域观测（Inbox 行）：唯一 emission point 在 store.ts——
//   · accepted：一条投递进了账本。via 说是本进程 `deliver` 投的，还是别的进程写进目录、`refresh` 轮询发现的
//     （跨 session 发来的就是后者）；
//   · rejected：落盘失败（写不进去、序号溢出）——执行的结果。收不收的判断是决定点 `inbox.ingress`（见下）；
//   · restored：重启从盘上恢复的 pending 那批；
//   · consumed：一批被 reserve 并交给某条 run——**发在那条 run 里**（consumeInbox 的 executor 进 loop 之前），
//     所以 run 的时间线能回答「这次是谁的哪几条消息触发的」；
//   · acked：run 之后整批 ack 落盘；released：整批放回（run 被拒 / enqueue 抛 / ack 未提交）；
//   · sealed：账本进了无法裁决的状态，之后 intake 一律 fail-loud。
// 除 consumed 外都发生在 run 之外：没有 runId 就是 runtime activity，离线经 `reader.recentActivity()` 取。
// 发送方那一侧不另发事实：跨 session 发消息是 `session_send` 工具调用，tool.execute 与决定点 `session.send` 记了它。
//
// 决定点（docs/decisions/implemented/2026-11-30-decision-points-one-record.md §7 第 3 步第 4 小步，2026-12-02）：
//   · `inbox.ingress`：一条投递收不收。Agent 的生命周期闸（丢锁 / 收摊 / 已收摊 / 没就绪）与账本的校验（空 key / 形状 / 已封）
//     是拒绝；撞上没处理完的同一个 dedupeKey 是跳过 · duplicate（此前记成 `inbox.accepted{deduplicated:true}`）；
//   · `inbox.poll`：轮询这一拍扫不扫（每秒一拍，`repeat: "on_change"`）；
//   · `inbox.refresh`：刷新时跳过的记录（坏档 / 旧格式 / 撞上 ack 栅栏，按记录 `repeat: "on_change"`）。

import type { AgentMessage } from "../messages.ts";
import type { CapabilityFactDescriptor, ObservationFactProjection } from "../observability/fact-sink.ts";
import { takePrefix } from "../observability/projection.ts";
import { projectionEncodingLimits } from "../observability/normalize.ts";
import type { ObservationCapturePolicy } from "../observability/types.ts";
import { isBackgroundDecision, projectDecision, type Decision, type DecisionMemo, type DecisionPoint } from "../observability/decision.ts";

/**
 * 一条投递收不收：拒绝 · lease_lost / stopping / stopped / not_ready（Agent 的生命周期闸，`Agent.ingressGate`）、
 * empty_dedupe_key / message_shape / inbox_sealed（账本的校验）；跳过 · duplicate（同一个 dedupeKey 还有没处理完的）。
 * 放行不记——收下的有 `inbox.accepted`。落盘失败是执行的结果，仍记 `inbox.rejected`。
 */
export const INBOX_INGRESS = {
  id: "inbox.ingress",
  reasons: ["lease_lost", "stopping", "stopped", "not_ready", "empty_dedupe_key", "message_shape", "inbox_sealed", "duplicate"],
  pass: "drop",
} as const satisfies DecisionPoint;

/** 轮询这一拍扫不扫（`Agent.pollInbox`，每秒一拍）：跳过 · not_running / busy / inbox_pending / inbox_failed。只记变化。 */
export const INBOX_POLL = { id: "inbox.poll", reasons: ["not_running", "busy", "inbox_pending", "inbox_failed"], pass: "drop", repeat: "on_change" } as const satisfies DecisionPoint;

/**
 * 刷新（`InboxStore.refresh`）时没收进来的记录：跳过 · bad_record（读不出来，本进程不再收）/ legacy_record（旧格式，restore 才迁）/
 * ack_barrier（同一个 dedupeKey 的一批正在 ack，下一拍再判）。attrs 只有 `recordId`，按记录只记变化。
 */
export const INBOX_REFRESH = { id: "inbox.refresh", reasons: ["bad_record", "legacy_record", "ack_barrier"], pass: "drop", repeat: "on_change" } as const satisfies DecisionPoint;

/** 收件声明的全部决定点（公开读面 `DECISION_POINTS` 从这里汇总）。 */
export const INBOX_DECISION_POINTS: readonly DecisionPoint[] = [INBOX_INGRESS, INBOX_POLL, INBOX_REFRESH];

export type InboxFactKind = "accepted" | "rejected" | "restored" | "consumed" | "acked" | "released" | "sealed";

/** 一条 inbox record 的可观测摘要：id 与来源是结构信息（metadata 档也带），正文只在 content 档。 */
export type InboxRecordBrief = Readonly<{
  /** rejected 没有 id（账本没收就没发号）。 */
  recordId?: string;
  role: AgentMessage["role"];
  /** environment 消息的 source：`session` = 别的会话发来的；schedule / 后台任务等由投递方定。 */
  source?: string;
  /** environment 消息的 ref：会话间消息是 `<发送方 session id>:<发送方消息 id>`。 */
  ref?: string;
  text?: string;
  textTruncated?: boolean;
}>;

/** 账本上发生的事（accepted / rejected / restored / consumed / acked / released / sealed）。 */
export type InboxLedgerFact = Readonly<{
  kind: InboxFactKind;
  /** accepted / rejected 是这一条；restored / consumed / acked / released 是这一批。 */
  records: readonly InboxRecordBrief[];
  via?: "deliver" | "refresh";
  /** rejected：store-error（落盘失败）；released：run-rejected | enqueue-failed | ack-pre-commit。 */
  reason?: string;
  errorDigest?: string;
  reservationId?: string;
  /** consumed / acked / released：消费这批的 run。 */
  runId?: string;
  /** sealed 的理由 / rejected 的错误原文：content 直出，metadata 只留 digest。 */
  message?: string;
  occurredAt: number;
}>;

/** 收件的事实：账本上发生的事，或一个决定点的判断（`INBOX_INGRESS` / `INBOX_REFRESH`；投影是观测的唯一一份 `projectDecision`）。 */
export type InboxFact = InboxLedgerFact | Readonly<{ kind: "decision"; decision: Decision; occurredAt: number }>;

export const INBOX_INSTRUMENTATION = { name: "echo.inbox", version: "2" } as const;

/** 每条正文摘要的**预切**上限（store 侧，不知道采集档）。整条 fact 不变 gap 的保障不在这里——在 `budgetTexts`。 */
const TEXT_LIMIT = 4_000;
/** content 档整条 fact 的正文字节预算：投影上限减一点余量给结构字段。 */
const FACT_TEXT_BUDGET_RESERVE = 8 * 1024;

/**
 * content 档：一批记录的正文共享一个字节预算，按顺序取前缀，预算用完的只留结构、计入 `textOmitted`——
 * 单条 4000 字符的预切挡不住一批几十条把整条 fact 顶过 64 KiB 变 gap（review 2026-09-07 实测：6 × 4000 个 CJK 就超）。
 */
function budgetTexts(records: readonly InboxRecordBrief[]): { records: InboxRecordBrief[]; omitted: number } {
  let room = projectionEncodingLimits().maxBytes - FACT_TEXT_BUDGET_RESERVE;
  let omitted = 0;
  const out = records.map((r) => {
    if (r.text === undefined) return r;
    if (room <= 0) {
      omitted += 1;
      return withoutText(r);
    }
    const prefix = takePrefix(r.text, room);
    room -= prefix.used;
    return prefix.truncated ? { ...r, text: prefix.text, textTruncated: true } : r;
  });
  return { records: out, omitted };
}

/** 从 record 的消息取摘要。正文总是取（store 不知道采集档），descriptor 投影时按档去留。 */
export function inboxRecordBrief(message: AgentMessage, recordId?: string): InboxRecordBrief {
  const m = message as AgentMessage & { source?: string; ref?: string; content?: unknown };
  const brief: { -readonly [K in keyof InboxRecordBrief]: InboxRecordBrief[K] } = { role: message.role };
  if (recordId !== undefined) brief.recordId = recordId;
  if (typeof m.source === "string") brief.source = m.source;
  if (typeof m.ref === "string") brief.ref = m.ref;
  const text = textOf(m.content);
  if (text !== undefined) {
    if (text.length > TEXT_LIMIT) {
      brief.text = text.slice(0, TEXT_LIMIT);
      brief.textTruncated = true;
    } else {
      brief.text = text;
    }
  }
  return brief;
}

function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const b = block as { type?: unknown; text?: unknown };
    if (typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.length === 0 ? undefined : parts.join("\n");
}

function withoutText(r: InboxRecordBrief): InboxRecordBrief {
  const { text: _text, textTruncated: _truncated, ...rest } = r;
  return rest;
}

/**
 * 后台判出来的收件事实（2026-12-08）：轮询刷新那一拍扫进来的（`via: "refresh"` 的收下、刷新时的重复与跳过）与按拍判的点。
 * 它们与此刻在跑的 run 无关，记成 run 之外的活动；本进程投递的、消费 / ack / 放回那一批照旧跟着当时的 run。
 */
function isBackgroundInboxFact(fact: InboxFact): boolean {
  if (fact.kind === "decision") return isBackgroundDecision(fact.decision) || fact.decision.attrs?.via === "refresh";
  return fact.kind === "accepted" && fact.via === "refresh";
}

export const inboxFactDescriptor: CapabilityFactDescriptor<InboxFact> = {
  instrumentation: INBOX_INSTRUMENTATION,
  background: isBackgroundInboxFact,
  project(fact: InboxFact, policy: ObservationCapturePolicy, memo?: DecisionMemo): ObservationFactProjection | null {
    if (policy === "off") return null;
    // 决定点：run 之外的活动，空 scope；按拍反复判的点靠这个 sink 的 memo 只记变化
    if (fact.kind === "decision") return projectDecision(fact.decision, { occurredAt: fact.occurredAt, scope: {} }, policy, memo);
    const content = policy === "content";
    const attributes: Record<string, string | number | boolean> = { count: fact.records.length };
    const first = fact.records[0];
    if (fact.records.length === 1 && first !== undefined) {
      if (first.recordId !== undefined) attributes.recordId = first.recordId;
      if (first.source !== undefined) attributes.source = first.source;
      if (first.ref !== undefined) attributes.ref = first.ref;
    }
    if (fact.via !== undefined) attributes.via = fact.via;
    if (fact.reason !== undefined) attributes.reason = fact.reason;
    if (fact.runId !== undefined) attributes.runId = fact.runId;
    const activityId = fact.reservationId !== undefined ? `inbox:${fact.reservationId}` : first?.recordId !== undefined ? `inbox:${first.recordId}` : "inbox";
    const budgeted = content ? budgetTexts(fact.records) : { records: fact.records.map(withoutText), omitted: 0 };
    return {
      occurredAt: fact.occurredAt,
      kind: "event",
      name: `inbox.${fact.kind}`,
      scope: { activityId },
      attributes,
      body: {
        records: budgeted.records,
        ...(budgeted.omitted === 0 ? {} : { textOmitted: budgeted.omitted }),
        ...(fact.via === undefined ? {} : { via: fact.via }),
        ...(fact.reason === undefined ? {} : { reason: fact.reason }),
        ...(fact.errorDigest === undefined ? {} : { errorDigest: fact.errorDigest }),
        ...(fact.reservationId === undefined ? {} : { reservationId: fact.reservationId }),
        ...(fact.runId === undefined ? {} : { runId: fact.runId }),
        ...(fact.message !== undefined && content ? { message: fact.message } : {}),
      },
      ...(fact.message !== undefined && !content ? { digests: { messageDigest: { text: fact.message } } } : {}),
    };
  },
};
