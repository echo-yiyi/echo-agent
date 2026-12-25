// 到点之后投给会话的那条消息。进程内的触发（`harness.ts`）与外部调度系统（`scheduleDelivery`）用同一份，
// 模型看到的一模一样。

import type { DurableDeliveryRequest } from "../inbox/ingress.ts";
import { environmentDedupeKey } from "../inbox/records.ts";
import { environmentMessage, type AgentMessage } from "../messages.ts";
import type { Schedule } from "./types.ts";

export const SCHEDULE_KIND = "schedule";

/** 迟到到这个份上才在正文里说一句——正常一拍(1s)内的抖动不值得写进给模型的话。 */
const LATE_NOTE_MS = 60_000;

/** 一条任务此刻触发，投进 inbox 的消息：环境消息，来源 `schedule`，`ref` 是任务 id。 */
export function scheduleMessage(s: Schedule, now: number): AgentMessage {
  return environmentMessage(renderFire(s, now), SCHEDULE_KIND, s.id);
}

/**
 * 外部调度系统到点时要投的东西（2026-12-23）：直接交给投递口，
 * `await (await openSessionIngress({ sessionId })).deliverDurable(scheduleDelivery(schedule))`。
 *
 * `schedule` 是 `AgentSchedulePort.create()` 收到的那一份，原样传回。`now` 是触发的时刻，缺省此刻；
 * 一次性任务晚了一分钟以上，正文会带上本应何时触发、迟了多久。
 *
 * 同一条任务上一次的消息还没处理完时，再投会合并成一条；处理完之后再投是新的一次。
 */
export function scheduleDelivery(schedule: Schedule, opts: { now?: number } = {}): DurableDeliveryRequest {
  return {
    message: scheduleMessage(schedule, opts.now ?? Date.now()),
    // 带上 createdAt：删掉后以同一 id 重建的是另一条任务，不能被旧的那条还没处理完的消息吞掉
    dedupeKey: environmentDedupeKey(SCHEDULE_KIND, `${schedule.id}:${schedule.createdAt}`),
  };
}

/**
 * 给模型看的那句话。一次性任务迟到就带上**本应何时触发、迟了多久**:它照投不删(见 harness.ts 的 catchUp),
 * 迟到与否要由读到的人判断还做不做,而不是由调度器替他决定。
 */
function renderFire(s: Schedule, now: number): string {
  // 产品加的参数也给它：谁的提醒、走哪个渠道，读到的人要用
  const head = `[Schedule fired: ${s.id}]${s.extra === undefined ? "" : ` ${JSON.stringify(s.extra)}`}`;
  if (s.kind !== "at" || now - s.at < LATE_NOTE_MS) return `${head}\n${s.prompt}`;
  return `${head} (scheduled for ${new Date(s.at).toISOString()}, ${formatLate(now - s.at)} late)\n${s.prompt}`;
}

/** 迟到时长的人话:天 / 小时 / 分钟两级,给模型读的,不要毫秒。 */
function formatLate(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}
