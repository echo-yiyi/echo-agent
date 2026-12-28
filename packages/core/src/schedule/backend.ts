// 四个工具背后的那一层：进程内的登记表（缺省），或使用方经 `AgentSchedulePort` 接进来的调度系统。
// 工具只认 `ScheduleBackend`，不知道后面是哪一种。

import type { Clock } from "./clock.ts";
import { addSchedule, cancelSchedule, listSchedules, nextFireAt, observeSchedule, scheduleStatus, updateSchedule, type AgentSchedule, type ScheduleProbe } from "./harness.ts";
import type { ScheduleExtra } from "./fields.ts";
import type { AgentSchedulePort, ScheduleCall, ScheduleChanged, ScheduleListing } from "./port.ts";
import type { Schedule } from "./types.ts";

/** 工具的一次调用。`toolCallId` 只给观测挂因果用，不出端口。`extra` 是只属于这次调用的参数，进程内那套不收（装配时就拦了）。 */
export type ScheduleToolCall = Readonly<{ toolCallId: string; signal?: AbortSignal; extra?: ScheduleExtra }>;

export type ScheduleBackend = Readonly<{
  /** 时钟与观测出口：创建时刻、拒绝的决定都走它。 */
  probe: ScheduleProbe;
  minIntervalMs?: number;
  /** 交回一条 = 以它为准（外部系统确认后的）；没有就是照原样建了。 */
  create(schedule: Schedule, call: ScheduleToolCall): Promise<ScheduleListing | undefined>;
  /** 按 id 整条替换，语义见 `AgentSchedulePort.update`。交回一条同上。 */
  update(schedule: Schedule, call: ScheduleToolCall, changed: ScheduleChanged): Promise<boolean | ScheduleListing>;
  list(call: ScheduleToolCall): Promise<readonly ScheduleListing[]>;
  cancel(id: string, call: ScheduleToolCall): Promise<boolean>;
}>;

/** 缺省：进程内的登记表。created / updated / cancelled 由 `addSchedule` / `updateSchedule` / `cancelSchedule` 自己记。 */
export function inProcessSchedule(ctx: AgentSchedule): ScheduleBackend {
  return {
    probe: ctx,
    ...(ctx.minIntervalMs === undefined ? {} : { minIntervalMs: ctx.minIntervalMs }),
    create: async (schedule, call) => {
      await addSchedule(ctx, schedule, undefined, call.toolCallId);
      return undefined;
    },
    update: (schedule, call) => updateSchedule(ctx, schedule, call.toolCallId),
    list: async () => {
      const entries = await listSchedules(ctx);
      const now = ctx.clock.now();
      return entries.map((e) => ({ schedule: e.schedule, status: scheduleStatus(e, now), nextFireAt: nextFireAt(e), lastFiredAt: e.lastFiredAt }));
    },
    cancel: (id, call) => cancelSchedule(ctx, id, call.toolCallId),
  };
}

/** 使用方接进来的调度系统。会话 id 取 agent 自己的（子 agent 建的也归这段会话）。 */
export function externalSchedule(port: AgentSchedulePort, deps: { sessionId: () => string | null; probe: ScheduleProbe }): ScheduleBackend {
  const { probe } = deps;
  const callOf = (call: ScheduleToolCall): ScheduleCall => {
    const sessionId = deps.sessionId();
    if (sessionId === null) throw new Error("Schedules need a session, and this agent has none");
    return { sessionId, ...(call.signal === undefined ? {} : { signal: call.signal }), ...(call.extra === undefined ? {} : { extra: call.extra }) };
  };
  return {
    probe,
    async create(schedule, call) {
      const answer = await orAborted(port.create(schedule, callOf(call)), call.signal, "Cancelled before the scheduler answered; the schedule may still have been created, check schedule_list");
      const confirmed = confirmedIn(answer);
      const { id, kind } = (confirmed ?? { schedule }).schedule;
      observeSchedule(probe, { kind: "created", id, scheduleKind: kind, toolCallId: call.toolCallId }, probe.clock.now());
      return confirmed;
    },
    async update(schedule, call, changed) {
      const updated = await orAborted(port.update(schedule, { ...callOf(call), changed }), call.signal, "Cancelled before the scheduler answered; the schedule may already have been changed, check schedule_list");
      if (!updated) return false;
      const confirmed = confirmedIn(updated);
      const { id, kind } = (confirmed ?? { schedule }).schedule;
      observeSchedule(probe, { kind: "updated", id, scheduleKind: kind, toolCallId: call.toolCallId }, probe.clock.now());
      return confirmed ?? true;
    },
    async list(call) {
      return await orAborted(port.list(callOf(call)), call.signal, "Cancelled before the scheduler answered");
    },
    async cancel(id, call) {
      const removed = await orAborted(port.cancel(id, callOf(call)), call.signal, "Cancelled before the scheduler answered; the schedule may already be gone, check schedule_list");
      if (removed) observeSchedule(probe, { kind: "cancelled", id, toolCallId: call.toolCallId }, probe.clock.now());
      return removed;
    },
  };
}

/**
 * 实现方交回来的是不是一条确认。没有 `schedule` 的不算（此前 `create` 的返回值没人看，可能随手返回了别的东西）；
 * 有却读不懂的要说出来：这时任务多半已经建成或改成，当成普通失败的话模型会再来一遍。
 */
function confirmedIn(answer: unknown): ScheduleListing | undefined {
  if (typeof answer !== "object" || answer === null || !("schedule" in answer)) return undefined;
  const s = (answer as { schedule: Partial<Record<string, unknown>> | null }).schedule;
  const rule = s === null || typeof s !== "object" ? false : s.kind === "at" ? Number.isFinite(s.at) : s.kind === "every" ? Number.isFinite(s.everyMs) : s.kind === "cron" && typeof s.cron === "string" && typeof s.timeZone === "string";
  if (!rule || typeof s!.id !== "string" || typeof s!.prompt !== "string") {
    throw new Error("The scheduler accepted the request but its confirmation could not be read; check schedule_list before trying again");
  }
  return answer as ScheduleListing;
}

/** 等实现方回话，但用户中止就不等了：循环会等工具返回，实现方不理 `signal` 的话这一轮就停不下来。 */
async function orAborted<T>(work: Promise<T>, signal: AbortSignal | undefined, message: string): Promise<T> {
  if (signal === undefined) return await work;
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = (): void => reject(new Error(message));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** 外部实现用的观测出口：时钟在构造时给，`observe` 等观测接上之后再填。 */
export function createScheduleProbe(clock: Clock): ScheduleProbe {
  return { clock };
}
