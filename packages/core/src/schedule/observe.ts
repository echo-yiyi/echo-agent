// Schedule 的领域观测（Schedule 行）：唯一 emission point 在 harness.ts——
//   · created / updated / cancelled：`add / update / cancel` 的 `save()` settle 之后；
//   · delivered：`tickSchedule` / `catchUp` 的 deliver callback 返回之后（投递被接受才算）；
//   · bookkeeping-failed：投递之后簿记 `save()` 抛错。
// 这些多发生在 run 之外：没有 runId 就是 runtime activity，经 snapshot → subscribe 取得。
//
// 决定点（docs/decisions/implemented/2026-11-30-decision-points-one-record.md §7 第 3 步第 5 小步，2026-12-02）：
//   · `schedule.add`：建不建（创建闸六条 + `schedule_create` 工具自己的三条前置校验）；
//   · `schedule.update`：改不改（`schedule_update` 工具的校验，2026-12-24）；
//   · `schedule.tick`：这一拍走不走（上一拍还卡在投递上就跳过，每拍一判，`repeat: "on_change"`）；
//   · `schedule.fire`：到期的这条投不投——周期任务的欠账超了窗是跳过 · missed（此前记成 `schedule.missed`）。
//     一次性任务不在此列——迟到也照投，见 harness.ts 的 catchUp。

import type { CapabilityFactDescriptor, ObservationFactProjection } from "../observability/fact-sink.ts";
import type { ObservationCapturePolicy } from "../observability/types.ts";
import { isBackgroundDecision, projectDecision, type Decision, type DecisionMemo, type DecisionPoint } from "../observability/decision.ts";
import type { Schedule } from "./types.ts";

/**
 * 一条定时任务建不建（`addSchedule` 与 `schedule_create` 工具）：拒绝 · duplicate_id / limit_reached / empty_prompt /
 * interval_too_short / in_past / bad_cron（创建闸），bad_trigger（in_seconds / at / every_seconds / cron 没给或给了不止一种）/
 * bad_time（时间解析不了）/ bad_interval（every_seconds 不是有限数）/ bad_field（产品加的参数不合声明，2026-12-25）（工具的前置校验）。给模型的那句英文进 note（content 档）。
 * 放行不记——建成的有 `schedule.created`。
 */
export const SCHEDULE_ADD = {
  id: "schedule.add",
  reasons: ["duplicate_id", "limit_reached", "empty_prompt", "interval_too_short", "in_past", "bad_cron", "bad_trigger", "bad_time", "bad_interval", "bad_field"],
  pass: "drop",
} as const satisfies DecisionPoint;

/**
 * 一条定时任务改不改（`schedule_update` 工具，2026-12-24）：拒绝 · no_change（什么都没给）/ bad_trigger（in_seconds / at / every_seconds / cron
 * 给了不止一种），其余与 `SCHEDULE_ADD` 同义。拒了的旧的那条原样留着。放行不记——改成的有 `schedule.updated`。
 */
export const SCHEDULE_UPDATE = {
  id: "schedule.update",
  reasons: ["no_change", "empty_prompt", "interval_too_short", "in_past", "bad_cron", "bad_trigger", "bad_time", "bad_interval", "bad_field"],
  pass: "drop",
} as const satisfies DecisionPoint;

/** 定时器这一拍走不走（`tickSchedule`）：跳过 · in_flight（上一拍还卡在投递上，不许重入）。每拍一判，只记变化。 */
export const SCHEDULE_TICK = { id: "schedule.tick", reasons: ["in_flight"], pass: "drop", repeat: "on_change" } as const satisfies DecisionPoint;

/**
 * 到期的这条投不投（tick 与重启补跑）：跳过 · missed——周期任务欠着的那次超了窗（every 超窗对齐到下次，cron 超宽限游标跳到现在），
 * 不投、不补。attrs 带 scheduleId / scheduleKind / via（tick 或 catch-up）。放行不记——投进去的有 `schedule.delivered`。
 */
export const SCHEDULE_FIRE = { id: "schedule.fire", reasons: ["missed"], pass: "drop" } as const satisfies DecisionPoint;

/** 定时声明的全部决定点（公开读面 `DECISION_POINTS` 从这里汇总）。 */
export const SCHEDULE_DECISION_POINTS: readonly DecisionPoint[] = [SCHEDULE_ADD, SCHEDULE_UPDATE, SCHEDULE_TICK, SCHEDULE_FIRE];

export type ScheduleFactKind = "created" | "updated" | "cancelled" | "delivered" | "bookkeeping-failed";

/** 登记表上发生的事（created / updated / cancelled / delivered / bookkeeping-failed）。 */
export type ScheduleLedgerFact = Readonly<{
  kind: ScheduleFactKind;
  id: string;
  scheduleKind?: Schedule["kind"];
  /** delivered 是 tick 正常到期还是重启补跑。 */
  via?: "tick" | "catch-up";
  /** delivered：投进去的那条收件记录（因果，2026-12-02），与 `inbox.accepted` 的 `recordId` 对得上。 */
  recordId?: string;
  /** created / updated / cancelled：在工具里做的，那次调用（因果，2026-12-02）。投影进 scope。 */
  toolCallId?: string;
  message?: string;
  occurredAt: number;
}>;

/** 定时的事实：登记表上发生的事，或一个决定点的判断（投影是观测的唯一一份 `projectDecision`）。 */
export type ScheduleFact = ScheduleLedgerFact | Readonly<{ kind: "decision"; decision: Decision; occurredAt: number }>;

export const SCHEDULE_INSTRUMENTATION = { name: "echo.schedule", version: "2" } as const;

/**
 * 定时器自己判出来的事实（2026-12-08）：那一拍走不走（`schedule.tick`）、到期的投不投（`schedule.fire`）、按点投递与投递后记账失败。
 * 它们与此刻在跑的 run 无关，记成 run 之外的活动；在工具里建、改、取消、被拒的那几条照旧跟着当时的 run。
 */
function isBackgroundScheduleFact(fact: ScheduleFact): boolean {
  if (fact.kind === "decision") return isBackgroundDecision(fact.decision) || fact.decision.point.id === SCHEDULE_FIRE.id;
  return fact.kind === "delivered" || fact.kind === "bookkeeping-failed";
}

export const scheduleFactDescriptor: CapabilityFactDescriptor<ScheduleFact> = {
  instrumentation: SCHEDULE_INSTRUMENTATION,
  background: isBackgroundScheduleFact,
  project(fact: ScheduleFact, policy: ObservationCapturePolicy, memo?: DecisionMemo): ObservationFactProjection | null {
    if (policy === "off") return null;
    // 决定点：run 之外的活动，空 scope；按拍反复判的点靠这个 sink 的 memo 只记变化
    if (fact.kind === "decision") return projectDecision(fact.decision, { occurredAt: fact.occurredAt, scope: {} }, policy, memo);
    const attributes: Record<string, string | number | boolean> = { scheduleId: fact.id };
    if (fact.scheduleKind !== undefined) attributes.scheduleKind = fact.scheduleKind;
    if (fact.via !== undefined) attributes.via = fact.via;
    if (fact.recordId !== undefined) attributes.recordId = fact.recordId;
    return {
      occurredAt: fact.occurredAt,
      kind: "event",
      name: `schedule.${fact.kind}`,
      scope: { activityId: `schedule:${fact.id}`, ...(fact.toolCallId === undefined ? {} : { toolCallId: fact.toolCallId }) },
      attributes,
      body: {
        id: fact.id,
        ...(fact.scheduleKind === undefined ? {} : { scheduleKind: fact.scheduleKind }),
        ...(fact.via === undefined ? {} : { via: fact.via }),
        ...(fact.recordId === undefined ? {} : { recordId: fact.recordId }),
        ...(fact.message !== undefined && policy === "content" ? { message: fact.message } : {}),
      },
      ...(fact.message !== undefined && policy !== "content" ? { digests: { reasonDigest: { text: fact.message } } } : {}),
    };
  },
};
