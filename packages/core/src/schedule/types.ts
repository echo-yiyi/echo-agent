// schedule 的数据形状。
//
// 写法与 messages/memory 同构:纯数据判别联合,JSON-safe,直接落盘(schedules.json 全量读写)。
// 触发是**投递不是执行**:到期 → host.deliver(environment 消息)→ inbox → 回 idle 后
// autoConsumeInbox 开新 run。调度器永远不直接开 run、不打断正在跑的任务。

import type { ScheduleExtra } from "./fields.ts";

type ScheduleBase = {
  /** 寻址键:cancel、inbox 去重的 ref。schedule_create 生成短 id 并返回给模型。 */
  readonly id: string;
  /** 触发时投给 agent 的话——喂给未来的 LLM,不是 shell(所以不做关键词安全匹配)。 */
  readonly prompt: string;
  readonly createdAt: number;
  /** 产品声明的、跟着任务走的参数（`scheduleFields`，2026-12-25）的值。core 不解释，原样存下、交给调度系统，到点随那句话一起给模型。没有就不出现。 */
  readonly extra?: ScheduleExtra;
};

/** 一次性:到时刻触发一次,随即删除。 */
export type OneShotSchedule = ScheduleBase & { readonly kind: "at"; readonly at: number };

/** 周期:每 everyMs 一次(下限 60s,防空转)。 */
export type IntervalSchedule = ScheduleBase & { readonly kind: "every"; readonly everyMs: number };

/**
 * 五段 cron(分 时 日 月 星期),按 `timeZone` 解释（IANA 名，如 `America/New_York`；2026-12-23）。
 * 时区跟着条目走：触发它的可能是另一台机器，不能看那台机器设的是哪个时区。
 */
export type CronSchedule = ScheduleBase & { readonly kind: "cron"; readonly cron: string; readonly timeZone: string };

/** 一条定时任务的定义：三种触发方式按 `kind` 区分。纯 JSON，接外部调度系统时整个存下、到点原样传给 `scheduleDelivery()`。 */
export type Schedule = OneShotSchedule | IntervalSchedule | CronSchedule;

/**
 * 盘上的一条 = 定义 + 触发簿记。lastFiredAt 落盘:重启后的补跑窗口和下次到期都从它算。
 *
 * 含义按 kind 分:
 *   - cron:上次**被 inbox 接受**的那次**应发生时刻**(匹配分钟的起点),不是投递时刻。它是游标:
 *     游标之后还有已到点的匹配 = 欠着一次,投递失败撑过匹配的那一分钟也照样欠着。
 *   - every:上次被接受时的投递时刻,下个周期从它起算。
 *   - at:触发即删,不用它。
 */
export type ScheduleEntry = {
  readonly schedule: Schedule;
  readonly lastFiredAt: number | null;
};

/** 创建闸的缺省值(防自我放大:周期下限防空转、总量上限防囤积)。 */
export const DEFAULT_SCHEDULE_LIMITS = {
  maxSchedules: 50,
  minIntervalMs: 60_000,
} as const;

/** 补跑窗口:错过超过半个周期,「补跑」和「等下一次」语义一样,不补。上下钳位防两端退化。 */
export function graceMs(periodMs: number): number {
  return Math.max(120_000, Math.min(Math.floor(periodMs / 2), 7_200_000));
}

/**
 * cron 的宽限:欠着的那次最近一个匹配已经过去这么久还没投进去,就算错过、游标跳到现在。
 * 与 graceMs 的上钳位同值;cron 的周期不是常数,不按周期推算。
 */
export const CRON_GRACE_MS = 7_200_000;

/**
 * 一次性任务的**创建**宽限:「5 秒后执行」的创建流程本身可能花掉几秒,所以刚过去一点的时刻仍可创建。
 * 只管创建闸——已经排上的一次性任务迟到多久都照投(2026-09-15 拍板),不存在「过期删除」。
 */
export const ONESHOT_GRACE_MS = 120_000;
