// 四个工具背后的那一层：进程内的登记表（缺省），或使用方经 `AgentSchedulePort` 接进来的调度系统。
// 工具只认 `ScheduleBackend`，不知道后面是哪一种。

import type { Clock } from "./clock.ts";
import { addSchedule, cancelSchedule, listSchedules, nextFireAt, observeSchedule, scheduleStatus, updateSchedule, type AgentSchedule, type ScheduleProbe } from "./harness.ts";
import type { AgentSchedulePort, ScheduleCall, ScheduleListing } from "./port.ts";
import type { Schedule } from "./types.ts";

/** 工具的一次调用。`toolCallId` 只给观测挂因果用，不出端口。 */
export type ScheduleToolCall = Readonly<{ toolCallId: string; signal?: AbortSignal }>;

export type ScheduleBackend = Readonly<{
  /** 时钟与观测出口：创建时刻、拒绝的决定都走它。 */
  probe: ScheduleProbe;
  minIntervalMs?: number;
  create(schedule: Schedule, call: ScheduleToolCall): Promise<void>;
  /** 按 id 整条替换，语义见 `AgentSchedulePort.update`。 */
  update(schedule: Schedule, call: ScheduleToolCall): Promise<boolean>;
  list(call: ScheduleToolCall): Promise<readonly ScheduleListing[]>;
  cancel(id: string, call: ScheduleToolCall): Promise<boolean>;
}>;

/** 缺省：进程内的登记表。created / updated / cancelled 由 `addSchedule` / `updateSchedule` / `cancelSchedule` 自己记。 */
export function inProcessSchedule(ctx: AgentSchedule): ScheduleBackend {
  return {
    probe: ctx,
    ...(ctx.minIntervalMs === undefined ? {} : { minIntervalMs: ctx.minIntervalMs }),
    create: (schedule, call) => addSchedule(ctx, schedule, undefined, call.toolCallId),
    update: (schedule, call) => updateSchedule(ctx, schedule, call.toolCallId),
    list: async () => {
      const entries = await listSchedules(ctx);
      const now = ctx.clock.now();
      return entries.map((e) => ({ schedule: e.schedule, status: scheduleStatus(e, now), nextFireAt: nextFireAt(e), lastFiredAt: e.lastFiredAt }));
    },
    cancel: (id, call) => cancelSchedule(ctx, id, call.toolCallId),
  };
}

/**
 * 外部调度系统回一次话最多等多久（2026-12-25）。没有它的话，对方不回话这一轮就一直挂着，没人盯着的会话（群聊、`--serve`）
 * 会卡死在这里、后面的消息也处理不了。实现方自己有更短的超时就按它的来。
 */
export const SCHEDULE_PORT_TIMEOUT_MS = 30_000;

/**
 * 使用方接进来的调度系统。会话 id 取 agent 自己的（子 agent 建的也归这段会话）。
 * `timeoutMs` 只给测试；产品用缺省的那个。
 */
export function externalSchedule(port: AgentSchedulePort, deps: { sessionId: () => string | null; probe: ScheduleProbe; timeoutMs?: number }): ScheduleBackend {
  const { probe } = deps;
  const timeoutMs = deps.timeoutMs ?? SCHEDULE_PORT_TIMEOUT_MS;
  /** 问一次外部：用户中止或到点就不等了，实现方从同一个 `signal` 得知。`after` 接在「为什么不等了」后面。 */
  const ask = async <T>(call: ScheduleToolCall, after: string, run: (c: ScheduleCall) => Promise<T>): Promise<T> => {
    const sessionId = deps.sessionId();
    if (sessionId === null) throw new Error("Schedules need a session, and this agent has none");
    const late = new AbortController();
    const signal = call.signal === undefined ? late.signal : AbortSignal.any([call.signal, late.signal]);
    const timer = setTimeout(() => late.abort(), timeoutMs);
    try {
      return await orAborted(run({ sessionId, signal }), signal, () =>
        late.signal.aborted ? `The scheduler did not answer within ${Math.round(timeoutMs / 1000)} seconds${after}` : `Cancelled before the scheduler answered${after}`,
      );
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    probe,
    async create(schedule, call) {
      await ask(call, "; the schedule may still have been created, check schedule_list", (c) => port.create(schedule, c));
      observeSchedule(probe, { kind: "created", id: schedule.id, scheduleKind: schedule.kind, toolCallId: call.toolCallId }, probe.clock.now());
    },
    async update(schedule, call) {
      const updated = await ask(call, "; the schedule may already have been changed, check schedule_list", (c) => port.update(schedule, c));
      if (updated) observeSchedule(probe, { kind: "updated", id: schedule.id, scheduleKind: schedule.kind, toolCallId: call.toolCallId }, probe.clock.now());
      return updated;
    },
    async list(call) {
      return await ask(call, "", (c) => port.list(c));
    },
    async cancel(id, call) {
      const removed = await ask(call, "; the schedule may already be gone, check schedule_list", (c) => port.cancel(id, c));
      if (removed) observeSchedule(probe, { kind: "cancelled", id, toolCallId: call.toolCallId }, probe.clock.now());
      return removed;
    },
  };
}

/** 等实现方回话，但 `signal` 一响就不等了：循环会等工具返回，实现方不理 `signal` 的话这一轮就停不下来。 */
async function orAborted<T>(work: Promise<T>, signal: AbortSignal, message: () => string): Promise<T> {
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = (): void => reject(new Error(message()));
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
