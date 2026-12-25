// schedule 的模型可见面:四个内核工具(判据与 skill_activate 同一条——对 agent 自己的
// 能力面动手的才是内核工具)。agent 用它们给自己定闹钟;到点经 inbox 醒来。
//
// ⚠️ description 是模型逐字读的 prompt 资产,这里是初版措辞;治理(版本/指纹)归待拍板。

import { errText } from "../errors.ts";
import { toolError, toolOk, type ModelTool } from "../tools/types.ts";
import type { ScheduleBackend } from "./backend.ts";
import { processTimeZone } from "./cron.ts";
import { checkSchedule, nextFireAt, refuseSchedule, refuseUpdate } from "./harness.ts";
import type { ScheduleListing } from "./port.ts";
import type { Schedule } from "./types.ts";

/**
 * 一条定时任务交给宿主的样子（2026-11-17）：`schedule_create` / `schedule_update` / `schedule_list` 结果的 metadata，时刻是毫秒时间戳。
 * 模型读的是正文里同样的几项（时刻写成本地时区、带偏移的 ISO）。外部调度系统没给的项不出现（2026-12-23）。
 */
export type ScheduleView = Readonly<{
  id: string;
  kind: Schedule["kind"];
  /** 一次性是触发时刻（ISO），周期是秒数，cron 是表达式。 */
  rule: string;
  prompt: string;
  /** 只有 cron 带：按哪个时区解释。 */
  timeZone?: string;
  status?: NonNullable<ScheduleListing["status"]>;
  nextFireAt?: number | null;
  lastFiredAt?: number | null;
}>;

function viewOf(listing: ScheduleListing): ScheduleView {
  const s = listing.schedule;
  return {
    id: s.id,
    kind: s.kind,
    rule: s.kind === "at" ? localIso(s.at) : s.kind === "every" ? String(Math.floor(s.everyMs / 1000)) : s.cron,
    prompt: s.prompt,
    ...(s.kind === "cron" ? { timeZone: s.timeZone } : {}),
    ...(listing.status === undefined ? {} : { status: listing.status }),
    ...(listing.nextFireAt === undefined ? {} : { nextFireAt: listing.nextFireAt }),
    ...(listing.lastFiredAt === undefined ? {} : { lastFiredAt: listing.lastFiredAt }),
  };
}

/** 触发规则的一句话：一次性带时刻，周期带秒数，cron 说明按哪个时区（就是本进程的那个时说 local time）。 */
function ruleText(v: ScheduleView): string {
  return v.kind === "at" ? `once at ${v.rule}` : v.kind === "every" ? `every ${v.rule}s` : `cron '${v.rule}' (${v.timeZone === undefined || v.timeZone === processTimeZone() ? "local time" : v.timeZone})`;
}

/**
 * 本地时区、带偏移的 ISO 时刻（2026-11-17）。cron 按本地时区解释、不带偏移的 `at` 也按本地时区解析——
 * 回显 UTC 的话模型对不上它说的「9 点」。
 */
export function localIso(ms: number): string {
  const offsetMin = -new Date(ms).getTimezoneOffset();
  const wall = new Date(ms + offsetMin * 60_000).toISOString().slice(0, 19);
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `${wall}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** 四件工具。`backend` 是进程内的登记表（`inProcessSchedule`）或外部调度系统（`externalSchedule`），工具不区分。 */
export function makeScheduleTools(backend: ScheduleBackend): ModelTool[] {
  return [createTool(backend), updateTool(backend), listTool(backend), cancelTool(backend)];
}

function newId(): string {
  return `sch-${crypto.randomUUID().slice(0, 8)}`;
}

type TriggerParams = { at?: string; every_seconds?: number; cron?: string };

/** 参数里给了几种触发方式。 */
const triggersIn = (p: TriggerParams): number => [p.at, p.every_seconds, p.cron].filter((v) => v !== undefined).length;

/** 参数里那一种触发方式 → 条目上的规则；解析不了就抛 `refuse` 造的错。先确认过正好给了一种才调。 */
function ruleOf(p: TriggerParams, refuse: (reason: "bad_time" | "bad_interval", text: string, kind: Schedule["kind"]) => Error) {
  if (p.at !== undefined) {
    const at = Date.parse(p.at);
    if (Number.isNaN(at)) throw refuse("bad_time", `Unrecognized timestamp '${p.at}' (use ISO format)`, "at");
    return { kind: "at", at } as const;
  }
  if (p.every_seconds !== undefined) {
    // 非有限数（`"1h"` 这类字符串 → NaN，`1e400` → Infinity）此前绕过 60 秒下限闸、落盘成 `everyMs: null`，
    // 重启后每一拍都到期（review 2026-09-07）。在这里判形，闸那边同样按 fail-closed 写。
    const everyMs = Math.floor(Number(p.every_seconds) * 1000);
    if (!Number.isFinite(everyMs)) throw refuse("bad_interval", `every_seconds must be a finite number of seconds (at least 60), got '${String(p.every_seconds)}'`, "every");
    return { kind: "every", everyMs } as const;
  }
  return { kind: "cron", cron: p.cron!, timeZone: processTimeZone() } as const;
}

const nextText = (at: number | null): string => (at === null ? "none within five years" : localIso(at));

function createTool(backend: ScheduleBackend): ModelTool<TriggerParams & { prompt: string }> {
  return {
    kind: "model",
    name: "schedule_create",
    deferred: true, // 冷门：不上菜单，模型 tool_search 取过再用（2026-09-02，缺省那一批）
    label: "定时任务",
    description:
      "Set an alarm for yourself: when it fires, prompt is delivered to you as a new message. Give exactly one of: " +
      "at (ISO timestamp, once), every_seconds (repeating, at least 60), cron (five fields, e.g. '0 9 * * 1-5'). " +
      "Use it to check back later or to run periodic checks, not for steps of the current task (just do those).",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The message that wakes you up (written for your future self)" },
        at: { type: "string", description: "Once: ISO timestamp, e.g. 2026-08-06T09:00:00" },
        every_seconds: { type: "number", description: "Repeating: interval in seconds, at least 60" },
        cron: { type: "string", description: "Five-field cron: minute hour day month weekday (local time zone)" },
      },
      required: ["prompt"],
    },
    async execute(params, call) {
      const { probe } = backend;
      try {
        // 这三条前置校验与创建闸同属决定点 `SCHEDULE_ADD`（2026-12-02）：`refuseSchedule` 记决定、返回原样的错误，下面的 catch 照旧转成 error 结果
        if (triggersIn(params) !== 1) throw refuseSchedule(probe, "bad_trigger", "Give exactly one of at / every_seconds / cron", {}, call.toolCallId);
        // 创建时刻用调度器自己的时钟：下次触发与状态都按它算，回显的才对得上（2026-11-17）
        const base = { id: newId(), prompt: params.prompt, createdAt: probe.clock.now() };
        const schedule: Schedule = { ...base, ...ruleOf(params, (reason, text, scheduleKind) => refuseSchedule(probe, reason, text, { scheduleKind }, call.toolCallId)) };
        // 不看登记表就能判的在这里拒，不去问后端：对外部调度系统也是同一套规矩（2026-12-23）
        const bad = checkSchedule(schedule, base.createdAt, backend.minIntervalMs);
        if (bad !== null) throw refuseSchedule(probe, bad.reason, bad.text, { scheduleKind: schedule.kind }, call.toolCallId);
        await backend.create(schedule, call);
        // 回显解析出来的规则与下次触发时刻（2026-11-17）：不带偏移的 at 按本地时区解析，模型要看得出是不是它想的那一刻
        const nextAt = nextFireAt({ schedule, lastFiredAt: null });
        const view = viewOf({ schedule, status: "waiting", nextFireAt: nextAt, lastFiredAt: null });
        return toolOk(`Created schedule ${base.id}: ${ruleText(view)}; next fire ${nextText(nextAt)}. Cancel with schedule_cancel.`, { schedule: view });
      } catch (e) {
        return toolError(errText(e));
      }
    },
  };
}

/**
 * 改一条（2026-12-24）：只给要改的，没给的保持原样。先从后端列出旧的那条、在这里并好校验好，再整条交过去——
 * 后端（尤其是外部调度系统）不用懂「只改一部分」。给了触发方式就把 `createdAt` 换成此刻，后端据此从现在重新算。
 */
function updateTool(backend: ScheduleBackend): ModelTool<TriggerParams & { id: string; prompt?: string }> {
  return {
    kind: "model",
    name: "schedule_update",
    deferred: true, // 冷门：与其余三件同一批，模型 tool_search 取过再用
    label: "改定时任务",
    description:
      "Change a schedule in place (ids from schedule_list). Give only what changes; what you leave out stays as it is. " +
      "To change when it fires, give exactly one of at, every_seconds, cron: it replaces the old trigger, whatever kind that was, and counts from now.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Schedule id" },
        prompt: { type: "string", description: "New message. It replaces the old one entirely, so repeat the parts to keep" },
        at: { type: "string", description: "Once: ISO timestamp, e.g. 2026-08-06T09:00:00" },
        every_seconds: { type: "number", description: "Repeating: interval in seconds, at least 60" },
        cron: { type: "string", description: "Five-field cron: minute hour day month weekday (local time zone)" },
      },
      required: ["id"],
    },
    async execute(params, call) {
      const { probe } = backend;
      try {
        const triggers = triggersIn(params);
        if (triggers > 1) throw refuseUpdate(probe, "bad_trigger", "Give at most one of at / every_seconds / cron", {}, call.toolCallId);
        if (triggers === 0 && params.prompt === undefined) {
          throw refuseUpdate(probe, "no_change", "Nothing to change: give a new prompt, or one of at / every_seconds / cron", {}, call.toolCallId);
        }
        const rule = triggers === 0 ? null : ruleOf(params, (reason, text, scheduleKind) => refuseUpdate(probe, reason, text, { scheduleKind }, call.toolCallId));
        const old = (await backend.list(call)).find((l) => l.schedule.id === params.id);
        if (old === undefined) return toolError(`No schedule '${params.id}'`);
        const prompt = params.prompt ?? old.schedule.prompt;
        const schedule: Schedule = rule === null ? { ...old.schedule, prompt } : { id: old.schedule.id, prompt, createdAt: probe.clock.now(), ...rule };
        // 以条目自己的 `createdAt` 为「现在」：换了规则就是此刻；只改 prompt 时是当初建它的时刻，已到点还没投的一次性任务不会被判成时刻已过
        const bad = checkSchedule(schedule, schedule.createdAt, backend.minIntervalMs);
        if (bad !== null) throw refuseUpdate(probe, bad.reason, bad.text, { scheduleKind: schedule.kind }, call.toolCallId);
        if (!(await backend.update(schedule, call))) return toolError(`No schedule '${params.id}'`);
        // 只改 prompt 时节奏没变，时刻照列出来的说（端口没给就不说）
        const view = viewOf(rule === null ? { ...old, schedule } : { schedule, status: "waiting", nextFireAt: nextFireAt({ schedule, lastFiredAt: null }), lastFiredAt: null });
        const next = view.nextFireAt === undefined ? "" : `; next fire ${nextText(view.nextFireAt)}`;
        return toolOk(`Updated schedule ${schedule.id}: ${ruleText(view)}${next}.`, { schedule: view });
      } catch (e) {
        return toolError(errText(e));
      }
    },
  };
}

function listTool(backend: ScheduleBackend): ModelTool<Record<string, never>> {
  return {
    kind: "model",
    name: "schedule_list",
    deferred: true, // 冷门：不上菜单，模型 tool_search 取过再用（2026-09-02，缺省那一批）
    label: "定时任务列表",
    description: "List all schedules: id, trigger rule, status (waiting / due: fires on the next tick / missed: past its grace window, will be skipped), next fire time, last fired, prompt.",
    parameters: { type: "object", properties: {} },
    async execute(_params, call) {
      try {
        const views = (await backend.list(call)).map(viewOf);
        if (views.length === 0) return toolOk("(no schedules)", { schedules: [] });
        const lines = views.map((v) => {
          const facts = [
            ...(v.status === undefined ? [] : [v.status]),
            ...(v.nextFireAt === undefined ? [] : [v.nextFireAt === null ? "next none" : `next ${localIso(v.nextFireAt)}`]),
            ...(v.lastFiredAt === undefined ? [] : [v.lastFiredAt === null ? "never fired" : `last ${localIso(v.lastFiredAt)}`]),
          ];
          // prompt 给全文（2026-12-24，此前截到 60 字）：`schedule_update` 是整句替换，模型只看得到开头时，
          // 「加一条要求」会把后半段丢掉或编一段（真模型实测）
          return `- ${v.id} [${ruleText(v)}]${facts.length === 0 ? "" : ` ${facts.join(", ")}`}: ${v.prompt}`;
        });
        return toolOk(lines.join("\n"), { schedules: views });
      } catch (e) {
        return toolError(errText(e));
      }
    },
  };
}

function cancelTool(backend: ScheduleBackend): ModelTool<{ id: string }> {
  return {
    kind: "model",
    name: "schedule_cancel",
    deferred: true, // 冷门：不上菜单，模型 tool_search 取过再用（2026-09-02，缺省那一批）
    label: "取消定时任务",
    description: "Cancel a schedule (ids from schedule_list).",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Schedule id" } },
      required: ["id"],
    },
    async execute(params, call) {
      try {
        const removed = await backend.cancel(params.id, call);
        return removed ? toolOk(`Cancelled ${params.id}`) : toolError(`No schedule '${params.id}'`);
      } catch (e) {
        return toolError(errText(e));
      }
    },
  };
}
