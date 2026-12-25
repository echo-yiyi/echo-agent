// 定时任务的操作方法:agent 的闹钟。
//
// **这个文件里全是方法,没有 interface、没有类**（2026-08-05 用户拍定）:
// 登记表是 agent 的（`agent.schedule.entries` 是 `Map<string, ScheduleEntry>`,
// 装的是**登记条目本体**）。落盘口、闸、回调、活的定时器一起装在一个上下文里——
// 跟 background / mcp 同一个理由:**它需要 agent 侧的回调**,裸 Map 表达不了。
//
// 触发是**投递不是执行**:tick 到期 → deliver(environment 消息, source "schedule")
// → inbox → 回 idle 后 autoConsumeInbox 开新 run。永不直接开 run、不打断正在跑的。
// 要认的账:**进程死,定时器死**——落盘(schedules.json)+ 重启后 startSchedule() 的补跑窗口
// 是机制的另一半。

import { errText, type Diagnostic } from "../errors.ts";
import type { AgentMessage } from "../messages.ts";
import { systemClock, type Clock } from "./clock.ts";
import type { StorageDir } from "../storage/types.ts";
import type { CapabilityFactSink } from "../observability/fact-sink.ts";
import { SCHEDULE_ADD, SCHEDULE_FIRE, SCHEDULE_TICK, SCHEDULE_UPDATE, type ScheduleFact, type ScheduleLedgerFact } from "./observe.ts";
import { decide, type Decision } from "../observability/decision.ts";
import { latestMatchBefore, nextMatchAfter, processTimeZone, validateCron, validateTimeZone } from "./cron.ts";
import { scheduleMessage } from "./delivery.ts";
import {
  CRON_GRACE_MS,
  DEFAULT_SCHEDULE_LIMITS,
  ONESHOT_GRACE_MS,
  graceMs,
  type CronSchedule,
  type Schedule,
  type ScheduleEntry,
} from "./types.ts";

export const SCHEDULE_FILE = "schedules.json";

/**
 * 定时任务要 agent 给的两件：到期投递（**投递不是执行**）、异常上报。
 *
 * `deliver` **可以是异步的，且它 resolve 才算「接受」**——簿记（删掉一次性任务、
 * 刷新 `lastFiredAt`）必须等在它后面。此前是同步 fire-and-forget：
 * inbox 落盘失败时 schedule 这边已经把条目删了，那个事实**两边都不剩**（实测）。
 * 返回收件记录的 id（可选，2026-12-02）：`schedule.delivered` 带上它，与那条 `inbox.accepted` 对得上。
 */
export type ScheduleDeps = {
  deliver?: (m: AgentMessage) => Promise<string | void> | string | void;
  report?: (d: Diagnostic) => void;
  /** 领域观测 sink（module-local、永不抛）：created / updated / cancelled / delivered / bookkeeping-failed 各在唯一 settle 点发一次，决定点在各自的判断处交。 */
  observe?: CapabilityFactSink<ScheduleFact>;
};

/** 记观测要的两件：时钟与出口。`AgentSchedule` 就是一个；接了外部调度系统时由 Agent 单独造一份。 */
export type ScheduleProbe = Pick<ScheduleDeps, "observe"> & { readonly clock: Clock };

/** sink 按契约永不抛；这里再兜一层，观测层的异常不进 schedule 状态机。 */
export function observeSchedule(ctx: Pick<ScheduleDeps, "observe">, fact: Omit<ScheduleLedgerFact, "occurredAt">, at: number): void {
  try {
    ctx.observe?.offer({ ...fact, occurredAt: at });
  } catch {
    // 见上
  }
}

/** deliver 交回的收件记录 id（给了才带）。 */
function recordOf(recordId: string | void): { recordId?: string } {
  return typeof recordId === "string" && recordId !== "" ? { recordId } : {};
}

/** 一个决定点的判断交给同一个观测出口（同样再兜一层）。 */
function decided(ctx: Pick<ScheduleDeps, "observe">, decision: Decision, at: number): void {
  try {
    ctx.observe?.offer({ kind: "decision", decision, occurredAt: at });
  } catch {
    // 见上
  }
}

/**
 * 建定时任务被拒（`SCHEDULE_ADD`）：记一条决定，返回要抛的错误。错误文字是给模型的那句英文、一字不变，它也进决定的 note。
 * `schedule_create` 工具的前置校验也经它（在工具的 try 里抛，照旧变成 error 结果）。
 * `toolCallId`：在工具里建的，那次调用（因果，2026-12-02），决定链回它。
 */
export function refuseSchedule(
  ctx: ScheduleProbe,
  reason: (typeof SCHEDULE_ADD.reasons)[number],
  text: string,
  attrs: Readonly<{ scheduleKind?: Schedule["kind"] }> = {},
  toolCallId?: string,
): Error {
  const links = toolCallId === undefined ? {} : { links: { toolCallId } };
  decided(ctx, decide({ point: SCHEDULE_ADD, outcome: "reject", reason, attrs, note: text, ...links }), ctx.clock.now());
  return new Error(text);
}

/** 改定时任务被拒（`SCHEDULE_UPDATE`）：同上，记在改的那个决定点上。 */
export function refuseUpdate(
  ctx: ScheduleProbe,
  reason: (typeof SCHEDULE_UPDATE.reasons)[number],
  text: string,
  attrs: Readonly<{ scheduleKind?: Schedule["kind"] }> = {},
  toolCallId?: string,
): Error {
  const links = toolCallId === undefined ? {} : { links: { toolCallId } };
  decided(ctx, decide({ point: SCHEDULE_UPDATE, outcome: "reject", reason, attrs, note: text, ...links }), ctx.clock.now());
  return new Error(text);
}

export type ScheduleOptions = {
  maxSchedules?: number;
  minIntervalMs?: number;
  /** tick 间隔,缺省 1000ms。测试给小值,不是产品扩展位。 */
  tickMs?: number;
};

/** 闹钟的一整包:登记表 + 落盘口 + 闸 + 回调 + 活的定时器。 */
export type AgentSchedule = ScheduleDeps &
  ScheduleOptions & {
    entries: Map<string, ScheduleEntry>;
    /** 不传 = 真盘,落 `~/.echo/schedule/schedules.json`;评测/单测显式传 InMemoryDir。 */
    dir: StorageDir;
    /**
     * 时间与定时器来源。缺省真时钟；测试给 `FakeClock` 才能确定性地断言「到点投了一次」。
     */
    clock: Clock;
    /**
     * 活的定时器的**取消函数**。它是这个上下文的一部分——收摊时要调,不留野定时器。
     * 存取消函数而不是 handle：`setInterval` 的返回类型在 node 与浏览器不同,
     * 写进类型就把宿主类型拖进了公共面。
     */
    cancelTick?: (() => void) | null;
    /** 盘上内容是否已读进来。 */
    loaded?: boolean;
  };

/** `dir` 必给，理由同 `createAgentMemories`——默认落盘归装配层，能力层不拖 node:。 */
export function createAgentSchedule(dir: StorageDir, opts?: ScheduleOptions & { clock?: Clock }): AgentSchedule {
  const { clock, ...rest } = opts ?? {};
  return { entries: new Map(), dir, cancelTick: null, clock: clock ?? systemClock, ...rest };
}

/* ───────────── 登记表 ───────────── */

/**
 * 不看登记表就能判的那几条（2026-12-23 从 `addSchedule` 拆出来）：对进程内与外部调度系统都一样，工具在调后端之前先过它。
 * 合法返回 null；不合法返回决定的原因与给模型的那句英文。
 */
export function checkSchedule(
  schedule: Schedule,
  now: number,
  minInterval: number = DEFAULT_SCHEDULE_LIMITS.minIntervalMs,
): { reason: "empty_prompt" | "interval_too_short" | "in_past" | "bad_cron"; text: string } | null {
  if (schedule.prompt.trim() === "") return { reason: "empty_prompt", text: "prompt must not be empty" };
  // fail-closed 的写法：`!(x >= min)` 让 NaN / undefined 一并被拒（`x < min` 对 NaN 为 false，会放过去），
  // `addSchedule` 是公共入口，宿主直接调时形状不经工具那道验（review 2026-09-07）
  if (schedule.kind === "every" && !(Number.isFinite(schedule.everyMs) && schedule.everyMs >= minInterval)) {
    return { reason: "interval_too_short", text: `Interval must be at least ${Math.floor(minInterval / 1000)} seconds (prevents busy loops)` };
  }
  if (schedule.kind === "at" && schedule.at < now - ONESHOT_GRACE_MS) return { reason: "in_past", text: "The trigger time is already in the past" };
  if (schedule.kind === "cron") {
    const err = validateCron(schedule.cron) ?? validateTimeZone(schedule.timeZone);
    if (err !== null) return { reason: "bad_cron", text: err };
  }
  return null;
}

/**
 * 创建闸:坏任务在**创建时**拿到明确拒绝,不排一个注定炸的。fail-loud,工具层转 error 结果。
 * `toolCallId`：在工具里建的，那次调用（因果，2026-12-02）：`schedule.created` 与拒绝的决定都挂到它上面。宿主直接调时不给。
 */
export async function addSchedule(ctx: AgentSchedule, schedule: Schedule, at?: number, toolCallId?: string): Promise<void> {
  const now = at ?? ctx.clock.now();
  await ensureLoaded(ctx);
  const max = ctx.maxSchedules ?? DEFAULT_SCHEDULE_LIMITS.maxSchedules;
  const minInterval = ctx.minIntervalMs ?? DEFAULT_SCHEDULE_LIMITS.minIntervalMs;
  // 这几条经 `toolError(errText(e))` 原样交给模型，是模型面——英文（2026-09-01「模型面全英文」）；
  // 每条拒绝同时是决定点 `SCHEDULE_ADD` 的一个原因（2026-12-02）
  const kind = { scheduleKind: schedule.kind };
  if (ctx.entries.has(schedule.id)) throw refuseSchedule(ctx, "duplicate_id", `Schedule '${schedule.id}' already exists`, kind, toolCallId);
  if (ctx.entries.size >= max) throw refuseSchedule(ctx, "limit_reached", `Schedule limit reached (${max}); cancel some with schedule_cancel first`, kind, toolCallId);
  const bad = checkSchedule(schedule, now, minInterval);
  if (bad !== null) throw refuseSchedule(ctx, bad.reason, bad.text, kind, toolCallId);
  ctx.entries.set(schedule.id, { schedule, lastFiredAt: null });
  await save(ctx);
  observeSchedule(ctx, { kind: "created", id: schedule.id, scheduleKind: schedule.kind, ...(toolCallId === undefined ? {} : { toolCallId }) }, now);
}

/**
 * 按 id 整条替换（2026-12-24）。没有这一条返回 false，投过、只是还没从盘上删掉的一次性任务也算没有。
 * 语义与 `AgentSchedulePort.update` 同一份：`createdAt` 变了就从它重新算、之前的游标作废，没变就保留游标。
 * 内容合不合法由工具先判（`checkSchedule`）。落盘失败退回旧的那条再抛：说了没改成，到点响的就得是旧的。
 */
export async function updateSchedule(ctx: AgentSchedule, schedule: Schedule, toolCallId?: string): Promise<boolean> {
  await ensureLoaded(ctx);
  const old = ctx.entries.get(schedule.id);
  if (old === undefined || isSpentAt(old)) return false;
  const next: ScheduleEntry = { schedule, lastFiredAt: schedule.createdAt === old.schedule.createdAt ? old.lastFiredAt : null };
  ctx.entries.set(schedule.id, next);
  try {
    await save(ctx);
  } catch (e) {
    if (ctx.entries.get(schedule.id) === next) ctx.entries.set(schedule.id, old);
    throw e;
  }
  observeSchedule(ctx, { kind: "updated", id: schedule.id, scheduleKind: schedule.kind, ...(toolCallId === undefined ? {} : { toolCallId }) }, ctx.clock.now());
  return true;
}

/** `toolCallId`：在工具里取消的，那次调用（因果，2026-12-02），`schedule.cancelled` 挂到它上面。 */
export async function cancelSchedule(ctx: AgentSchedule, id: string, toolCallId?: string): Promise<boolean> {
  await ensureLoaded(ctx);
  const kind = ctx.entries.get(id)?.schedule.kind;
  const removed = ctx.entries.delete(id);
  if (removed) {
    await save(ctx);
    observeSchedule(ctx, { kind: "cancelled", id, ...(kind === undefined ? {} : { scheduleKind: kind }), ...(toolCallId === undefined ? {} : { toolCallId }) }, ctx.clock.now());
  }
  return removed;
}

export async function listSchedules(ctx: AgentSchedule): Promise<readonly ScheduleEntry[]> {
  await ensureLoaded(ctx);
  return [...ctx.entries.values()].filter((e) => !isSpentAt(e));
}

/**
 * 一条定时任务此刻的状态（2026-11-17，`schedule_list` 与它的 metadata 用）。与 tick 判到期是同一份判断（`dueMark`）：
 *   · `waiting`：还没到点，等 `nextFireAt`；
 *   · `due`：已到点、还没投进 inbox——下一拍投；投递一直失败就一直停在这里；
 *   · `missed`：cron 欠着的那次已超过宽限（`CRON_GRACE_MS`），下一拍跳过、不补投。
 * 投过的一次性任务不在列表里（投出即删，见 `isSpentAt`），所以没有「已触发」这一态。
 */
export type ScheduleStatus = "waiting" | "due" | "missed";

export function scheduleStatus(entry: ScheduleEntry, now: number): ScheduleStatus {
  const due = dueMark(entry, now);
  return due === null ? "waiting" : due === "missed" ? "missed" : "due";
}

/**
 * 下一次应触发的时刻（2026-11-17）：已到点还没投的，就是欠着的那一次（不晚于此刻）。一次性 = `at`；周期 = 上次投递
 * （没投过就是创建时刻）加一个周期；cron = 游标之后第一个匹配，五年内匹配不上为 null。
 */
export function nextFireAt(entry: ScheduleEntry): number | null {
  const s = entry.schedule;
  switch (s.kind) {
    case "at":
      return s.at;
    case "every":
      return (entry.lastFiredAt ?? s.createdAt) + s.everyMs;
    case "cron":
      return nextMatchAfter(s.cron, entry.lastFiredAt ?? s.createdAt - 1, s.timeZone);
  }
}

/**
 * 投过、还没从盘上删掉的一次性任务（2026-11-13）：内存里 `lastFiredAt` 已记上——`dueMark` 不再判它到期，
 * 列表里也不出现；`save` 写盘时不带它，写成之后才从表里删。落盘一直失败也只重试写盘，不再投第二次。
 */
function isSpentAt(entry: ScheduleEntry): boolean {
  return entry.schedule.kind === "at" && entry.lastFiredAt !== null;
}

/* ───────────── 触发 ───────────── */

/**
 * 步进一次:逐条判到期 → 投递 → 簿记落盘。
 * 单条异常不杀整个 tick(逐条 try + report);cron 同一次匹配只投一次(游标,见 cronDue)。
 */
export async function tickSchedule(ctx: AgentSchedule, at?: number): Promise<void> {
  // **不许重入**：`deliver` 变成可等之后，一拍还没走完（还卡在投递上）时下一拍就来了，
  // 那时 `lastFiredAt` 还没更新，`dueMark` 又判到期——同一条会投两次（实测 FakeClock 下必现）。
  // 跳过本拍是对的：条目还在，簿记也没动，下一拍照样判到期。
  // 每拍都交一个决定（`SCHEDULE_TICK`）：跳过或放行；点声明了只记变化，卡在投递上的那一段只有头一条
  const inFlight = ticking.get(ctx);
  if (inFlight !== undefined) {
    decided(ctx, decide({ point: SCHEDULE_TICK, outcome: "skip", reason: "in_flight" }), at ?? ctx.clock.now());
    return;
  }
  decided(ctx, decide({ point: SCHEDULE_TICK, outcome: "pass" }), at ?? ctx.clock.now());
  const run = tickOnce(ctx, at).finally(() => {
    if (ticking.get(ctx) === run) ticking.delete(ctx);
  });
  ticking.set(ctx, run);
  await run;
}

/**
 * 在飞的那一拍。**存 promise 不是布尔**——它既是重入守卫，也是收摊时的等待对象：
 * `stopSchedule()` 只取消后续 timer，挡不住**已经开始**的这一拍，而那一拍还会写
 * `schedules.json`。不等它，收摊就可能在 store 关掉之后还有写落下去（实测）。
 */
const ticking = new WeakMap<AgentSchedule, Promise<void>>();

/** 等在飞的那一拍收完。**不吞它的错**由调用方决定——这里只负责「等到静默」。 */
export async function settleTick(ctx: AgentSchedule): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const p = ticking.get(ctx);
    if (p === undefined) return;
    await p.catch(() => undefined);
  }
}

async function tickOnce(ctx: AgentSchedule, at?: number): Promise<void> {
  const now = at ?? ctx.clock.now();
  requireDeliver(ctx);
  await ensureLoaded(ctx);
  let dirty = false;
  const fired: Schedule[] = [];
  for (const entry of [...ctx.entries.values()]) {
    try {
      const due = dueMark(entry, now);
      if (due === null) continue;
      if (due === "missed") {
        skipMissedCron(ctx, entry, now, "tick");
        dirty = true;
        continue;
      }
      // **等接受成功再簿记**：投递抛错时下面几行不执行，条目原样留着，下一 tick 重来。
      fireDecision(ctx, entry.schedule, "pass", "tick", now);
      const recordId = await ctx.deliver?.(scheduleMessage(entry.schedule, now));
      // deliver 返回 = 投递被接受：这是 delivered 的唯一 emission point
      observeSchedule(ctx, { kind: "delivered", id: entry.schedule.id, scheduleKind: entry.schedule.kind, via: "tick", ...recordOf(recordId) }, now);
      fired.push(entry.schedule);
      // **await 回来之后重新校验**（review 2026-09-07）：投递期间这条可能已被 schedule_cancel 取消、或同 id 重建
      //（`createdAt` 不同 = 另一个事实，与 agent.ts 的 incarnation 判据同一条）。按快照簿记会把取消的那条写回盘上复活。
      const current = ctx.entries.get(entry.schedule.id);
      if (current === undefined || current.schedule.createdAt !== entry.schedule.createdAt) continue;
      // 一次性的也记上 `lastFiredAt`：从此不再到期（`isSpentAt`），等落盘写成才从表里删
      ctx.entries.set(entry.schedule.id, { ...current, lastFiredAt: due });
      dirty = true;
    } catch (e) {
      ctx.report?.({ code: "schedule_fire_failed", message: `${entry.schedule.id}: ${errText(e)}` });
    }
  }
  // 上一拍落盘失败、还没从盘上删掉的一次性任务：这一拍只重试写盘
  if (dirty || [...ctx.entries.values()].some(isSpentAt)) await saveAfterFire(ctx, fired, now);
}

/**
 * 投递之后的簿记落盘：失败 = 每条已投递的都记一次 bookkeeping-failed，错照抛。
 * 投过的一次性任务写进盘时不带它们，**写成之后**才从表里删（`save`）：写失败时它们还在表里、但已记上
 * `lastFiredAt`，下次 tick 不再投、只重试写盘（2026-11-13；此前再投一次——提醒被消费之后去重键没了，
 * 落盘持续失败期间每一拍都重新响一次、多跑一轮模型）。重启时盘上那份还在，照常再提醒一次。
 * 周期任务的游标已在内存里前进，下次 tick 不再投，等下一次落盘一起写。
 */
async function saveAfterFire(ctx: AgentSchedule, fired: readonly Schedule[], now: number): Promise<void> {
  try {
    await save(ctx);
  } catch (e) {
    for (const s of fired) observeSchedule(ctx, { kind: "bookkeeping-failed", id: s.id, scheduleKind: s.kind, message: errText(e) }, now);
    throw e;
  }
}

/**
 * 开闸:① 补跑(重启期间错过、且还在补跑窗口内的,各补一次;窗口外的对齐到下次)
 * ② setInterval 每 tickMs 步进。幂等。**缺省不自动开**——「agent 会自己醒」是强行为,
 * 显式打开;评测永不开 = 零不确定性。
 */
export async function startSchedule(ctx: AgentSchedule, at?: number): Promise<void> {
  const now = at ?? ctx.clock.now();
  requireDeliver(ctx);
  if (ctx.cancelTick != null) return;
  await catchUp(ctx, now);
  ctx.cancelTick = ctx.clock.setInterval(() => {
    void tickSchedule(ctx).catch(() => {}); // tick 内部已逐条兜底,这里只防万一
  }, ctx.tickMs ?? 1000);
}

/**
 * 只把盘上的条目读进来，**不补跑也不起定时器**。
 *
 * `start()` 的恢复顺序需要它：schedule 数据要先在内存里，而**补跑必须晚于 inbox 恢复**
 * ——补跑会 deliver，而 deliver 要往 inbox 写；inbox 的序号还没从盘上初始化的话，
 * 补跑写出的 `000001` 会**盖掉盘上原有的 000001**（实测：两条最后只剩一条）。
 */
export async function loadSchedule(ctx: AgentSchedule): Promise<void> {
  await ensureLoaded(ctx);
}

export function stopSchedule(ctx: AgentSchedule): void {
  if (ctx.cancelTick != null) {
    ctx.cancelTick();
    ctx.cancelTick = null;
  }
}

/** 收摊:**不留野定时器**;变更即落盘,无脏数据要写。 */
export async function disposeSchedule(ctx: AgentSchedule): Promise<void> {
  stopSchedule(ctx);
  await ctx.dir.close?.();
}

/* ───────────── 私有 ───────────── */

/** 补跑:错过不超过窗口的补一次;超过的不补,every 的基线对齐到 now(否则 tick 会立即触发追欠账),cron 的游标跳到 now。 */
async function catchUp(ctx: AgentSchedule, now: number): Promise<void> {
  await ensureLoaded(ctx);
  let dirty = false;
  const fired: Schedule[] = [];
  for (const entry of [...ctx.entries.values()]) {
    const s = entry.schedule;
    try {
      // 一次性任务在补跑里不裁决:**迟到也照投**(2026-09-15 拍板),交给首次 tick。
      // 「错过窗口就删」删的是提醒本身——周期任务错过一次还有下一次,提醒错过就永远没有了。
      if (s.kind === "at") continue;
      if (s.kind === "every") {
        const due = (entry.lastFiredAt ?? s.createdAt) + s.everyMs;
        if (due <= now && now - due > graceMs(s.everyMs)) {
          ctx.entries.set(s.id, { ...entry, lastFiredAt: now }); // 超窗:跳过欠账,对齐下次
          fireDecision(ctx, s, "missed", "catch-up", now);
          dirty = true;
        }
        continue; // 窗口内的交给首次 tick(dueMark 判到期)正常触发
      }
      // cron:与 tick 同一个判据(游标之后欠着的那次),见 cronDue
      const due = cronDue(entry, s, now);
      if (due === "missed") {
        skipMissedCron(ctx, entry, now, "catch-up");
        dirty = true;
      } else if (due !== null) {
        // 补跑同样：接受成功才记 fired，否则下次启动还会补
        fireDecision(ctx, s, "pass", "catch-up", now);
        const recordId = await ctx.deliver?.(scheduleMessage(s, now));
        observeSchedule(ctx, { kind: "delivered", id: s.id, scheduleKind: s.kind, via: "catch-up", ...recordOf(recordId) }, now);
        fired.push(s);
        ctx.entries.set(s.id, { ...entry, lastFiredAt: due });
        dirty = true;
      }
    } catch (e) {
      ctx.report?.({ code: "schedule_catchup_failed", message: `${s.id}: ${errText(e)}` });
    }
  }
  if (dirty) await saveAfterFire(ctx, fired, now);
}

async function ensureLoaded(ctx: AgentSchedule): Promise<void> {
  // 读成函数：await 前后各判一次，TS 会把第二次收窄成恒假，而运行时它恰恰会变（并发的另一个调用者）
  const loaded = (): boolean => ctx.loaded === true;
  if (loaded()) return;
  // **读到了才算已加载**：读盘失败照抛、`loaded` 不动，下次重读——先置 true 的话，读失败之后表被当成「已加载的空表」，
  // 下一次写就把盘上原有的定时任务整份盖掉
  const raw = await ctx.dir.read(SCHEDULE_FILE);
  if (loaded()) return; // 等读盘的这段里别的调用者已经装好了
  ctx.loaded = true;
  if (raw === null) return;
  try {
    const parsed = JSON.parse(raw) as ScheduleEntry[];
    for (const entry of parsed) {
      // 逐条校验,坏条目丢弃留痕——单个坏任务不拖垮启动
      let s = entry?.schedule;
      if (s === undefined || typeof s.id !== "string" || typeof s.prompt !== "string") continue;
      if (s.kind === "cron") {
        // 2026-12-23 之前写下的 cron 条目没有时区，一直按进程的时区算：补成它，下次写盘时落下来
        if (s.timeZone === undefined) s = { ...s, timeZone: processTimeZone() };
        if (validateCron(s.cron) !== null || validateTimeZone(s.timeZone) !== null) {
          ctx.report?.({ code: "schedule_bad_entry", message: `'${s.id}' cron 或时区非法,已丢弃` });
          continue;
        }
      }
      ctx.entries.set(s.id, { schedule: s, lastFiredAt: entry.lastFiredAt ?? null });
    }
  } catch {
    ctx.report?.({
      code: "schedule_bad_file",
      message: `${SCHEDULE_FILE} 解析失败,按空表启动(原文件将在下次写入时被覆盖)`,
    });
  }
}

/** 全量写 `schedules.json`；投过的一次性任务（`isSpentAt`）不写，写成之后从表里删。 */
async function save(ctx: AgentSchedule): Promise<void> {
  const spent = [...ctx.entries.values()].filter(isSpentAt);
  const entries = [...ctx.entries.values()].filter((e) => !isSpentAt(e));
  await ctx.dir.write(SCHEDULE_FILE, JSON.stringify(entries, null, 2));
  // 写盘期间被取消或同 id 重建的不动：只删写盘之前就是「投过」的那一条
  for (const entry of spent) if (ctx.entries.get(entry.schedule.id) === entry) ctx.entries.delete(entry.schedule.id);
}

/** 没有 deliver 就 start/tick = 到期了没人收——**fail-loud**,不许静默空转。 */
function requireDeliver(ctx: AgentSchedule): void {
  if (ctx.deliver === undefined) {
    throw new Error("定时任务没有 deliver:先把 AgentSchedule 交给 Agent(opts.schedule)再 start/tick");
  }
}

/* ───────────── 到期判定(纯逻辑) ───────────── */

/**
 * 这一拍要不要投。null = 没到期;"missed" = cron 欠着的那次已超宽限;数字 = 该投,且投递被接受后
 * `lastFiredAt` 记成这个值(cron 是应发生时刻,every 是投递时刻,at 触发即删不用它)。
 */
function dueMark(entry: ScheduleEntry, now: number): number | "missed" | null {
  const s = entry.schedule;
  switch (s.kind) {
    case "at":
      return entry.lastFiredAt === null && now >= s.at ? now : null;
    case "every":
      return now >= (entry.lastFiredAt ?? s.createdAt) + s.everyMs ? now : null;
    case "cron":
      return cronDue(entry, s, now);
  }
}

/** 每条条目游标之后的下一次匹配。条目对象每次簿记都整条替换,所以按对象缓存读不到旧游标;每拍只做一次 Map 查找。 */
const nextCronOccurrence = new WeakMap<ScheduleEntry, number | null>();

/**
 * cron 欠不欠一次、投哪一次。
 *
 * 游标 = `lastFiredAt`(上次被接受的那次应发生时刻);从没投过就是 `createdAt`,诞生那一分钟本身算数,之前的不算。
 * 游标之后第一个匹配已经到点 = 欠着一次:
 *   - 宽限窗(CRON_GRACE_MS)内有匹配 → 投窗内最近的那次;更早的并进这一次(与 inbox 按 incarnation 去重同一口径)。
 *   - 窗内一次都没有 → "missed"。
 * **不看「现在是不是匹配的那一分钟」**:投递失败撑过那一分钟,这次仍然欠着,下一拍接着投,直到接受或超宽限。
 */
function cronDue(entry: ScheduleEntry, s: CronSchedule, now: number): number | "missed" | null {
  let next = nextCronOccurrence.get(entry);
  if (next === undefined) {
    next = nextMatchAfter(s.cron, entry.lastFiredAt ?? s.createdAt - 1, s.timeZone);
    nextCronOccurrence.set(entry, next);
  }
  if (next === null || next > now) return null;
  return latestMatchBefore(s.cron, now, CRON_GRACE_MS / 60_000, s.timeZone) ?? "missed";
}

/** cron 超宽限:不投,游标跳到 now(之前的匹配全部作废),记 `SCHEDULE_FIRE` 的跳过 · missed。调用方负责落盘。 */
function skipMissedCron(ctx: AgentSchedule, entry: ScheduleEntry, now: number, via: "tick" | "catch-up"): void {
  ctx.entries.set(entry.schedule.id, { ...entry, lastFiredAt: now });
  fireDecision(ctx, entry.schedule, "missed", via, now);
}

/** 到期的这条投不投（`SCHEDULE_FIRE`）：放行（接着投递；投进去的另有 `schedule.delivered`），或跳过 · missed（欠账超了窗）。 */
function fireDecision(ctx: AgentSchedule, s: Schedule, outcome: "pass" | "missed", via: "tick" | "catch-up", now: number): void {
  const attrs = { scheduleId: s.id, scheduleKind: s.kind, via };
  decided(ctx, outcome === "pass" ? decide({ point: SCHEDULE_FIRE, outcome: "pass", attrs }) : decide({ point: SCHEDULE_FIRE, outcome: "skip", reason: "missed", attrs }), now);
}
