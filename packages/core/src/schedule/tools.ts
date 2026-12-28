// schedule 的模型可见面:四个内核工具(判据与 skill_activate 同一条——对 agent 自己的
// 能力面动手的才是内核工具)。agent 用它们给自己定闹钟;到点经 inbox 醒来。
//
// ⚠️ description 是模型逐字读的 prompt 资产,这里是初版措辞;治理(版本/指纹)归待拍板。

import { errText } from "../errors.ts";
import { toolError, toolOk, type ModelTool } from "../tools/types.ts";
import type { ScheduleBackend, ScheduleToolCall } from "./backend.ts";
import { instantOfWall, processTimeZone, validateTimeZone, zoneOffsetMs } from "./cron.ts";
import { assertScheduleFields, fieldSchemas, readFields, type ScheduleCallFields, type ScheduleExtra, type ScheduleFieldSet, type ScheduleFields } from "./fields.ts";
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
  /** 跟着任务存的参数（`scheduleFields`）的值，外部调度系统回填的也在里面；没有就不出现。 */
  extra?: ScheduleExtra;
  status?: NonNullable<ScheduleListing["status"]>;
  nextFireAt?: number | null;
  lastFiredAt?: number | null;
}>;

/** 四个工具共用的产品设置。 */
export type ScheduleToolOptions = {
  /**
   * 用工具的人在哪个时区（IANA 名）。cron、没带时差的 `at` 都按它算，显示也用它。不给 = 本进程的时区——
   * 容器里常是 UTC，一个进程服务几个时区的人时更不能用它。
   */
  timeZone?: string;
  /** 产品加的、跟着任务存的参数。 */
  fields?: ScheduleFields;
  /** 产品加的、只属于这一次调用的参数：原样交给外部调度系统，不存。 */
  callFields?: ScheduleCallFields;
};

/** 触发时刻怎么解释、怎么显示。`configured` 是产品给的，没给就是 undefined。 */
type Zone = { readonly configured: string | undefined; name(): string };

function viewOf(listing: ScheduleListing, zone: Zone): ScheduleView {
  const s = listing.schedule;
  return {
    id: s.id,
    kind: s.kind,
    rule: s.kind === "at" ? localIso(s.at, zone.configured) : s.kind === "every" ? String(Math.floor(s.everyMs / 1000)) : s.cron,
    prompt: s.prompt,
    ...(s.kind === "cron" ? { timeZone: s.timeZone } : {}),
    ...(s.extra === undefined ? {} : { extra: s.extra }),
    ...(listing.status === undefined ? {} : { status: listing.status }),
    ...(listing.nextFireAt === undefined ? {} : { nextFireAt: listing.nextFireAt }),
    ...(listing.lastFiredAt === undefined ? {} : { lastFiredAt: listing.lastFiredAt }),
  };
}

/** 触发规则的一句话：一次性带时刻，周期带秒数，cron 说明按哪个时区（产品没给时区、又就是本进程的那个时说 local time）。 */
function ruleText(v: ScheduleView, zone: Zone): string {
  const isLocal = zone.configured === undefined && (v.timeZone === undefined || v.timeZone === processTimeZone());
  return v.kind === "at" ? `once at ${v.rule}` : v.kind === "every" ? `every ${v.rule}s` : `cron '${v.rule}' (${isLocal ? "local time" : v.timeZone})`;
}

/**
 * 某个时区、带偏移的 ISO 时刻（2026-11-17），不给时区就是本进程的。cron 与不带偏移的 `at` 都按那个时区解释——
 * 回显 UTC 的话模型对不上它说的「9 点」。
 */
export function localIso(ms: number, timeZone?: string): string {
  const offsetMin = zoneOffsetMs(ms, timeZone) / 60_000;
  const wall = new Date(ms + offsetMin * 60_000).toISOString().slice(0, 19);
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `${wall}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** 四件工具。`backend` 是进程内的登记表（`inProcessSchedule`）或外部调度系统（`externalSchedule`），工具不区分。 */
export function makeScheduleTools(backend: ScheduleBackend, opts: ScheduleToolOptions = {}): ModelTool[] {
  // 时区写错、参数声明不对，在这里就抛（装配时），不留到模型第一次建任务
  if (opts.timeZone !== undefined) {
    const bad = validateTimeZone(opts.timeZone);
    if (bad !== null) throw new Error(`scheduleTimeZone：${bad}`);
  }
  const fields: ScheduleFieldSet = { task: { ...opts.fields }, call: { ...opts.callFields } };
  assertScheduleFields(fields);
  const zone: Zone = { configured: opts.timeZone, name: () => opts.timeZone ?? processTimeZone() };
  return [createTool(backend, zone, fields), updateTool(backend, zone, fields), listTool(backend, zone, fields), cancelTool(backend, fields)];
}

function newId(): string {
  return `sch-${crypto.randomUUID().slice(0, 8)}`;
}

type TriggerParams = { in_seconds?: number; at?: string; every_seconds?: number; cron?: string };

/** 触发方式的几个参数名，给模型的话里用。 */
const TRIGGERS = "in_seconds / at / every_seconds / cron";

/** 参数里给了几种触发方式。 */
const triggersIn = (p: TriggerParams): number => [p.in_seconds, p.at, p.every_seconds, p.cron].filter((v) => v !== undefined).length;

/** `Date` 装得下的最晚一刻。 */
const LATEST = 8_640_000_000_000_000;

/** 没带时差的 ISO 时刻，可以只有日期。 */
const WALL_ISO = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/;

/**
 * `at` → 真实时刻；解析不了是 NaN。没带时差的按 `zone` 的墙上时间读，只有日期就是那天 0 点
 * （`Date.parse` 把只有日期的当 UTC，差出一个时区）。带了时差的照它自己的。
 */
function instantOf(text: string, zone: Zone): number {
  const wall = WALL_ISO.exec(text.trim());
  if (wall === null) return Date.parse(text);
  const iso = `${wall[1]}T${wall[2] ?? "00:00"}`;
  if (zone.configured === undefined) return Date.parse(iso);
  const asUtc = Date.parse(`${iso}Z`);
  return Number.isNaN(asUtc) ? NaN : instantOfWall(asUtc, zone.configured);
}

/**
 * 参数里那一种触发方式 → 条目上的规则；解析不了就抛 `refuse` 造的错。先确认过正好给了一种才调。
 * `in_seconds` 当场换算成时刻存成 `at`（2026-12-25）：模型不知道现在几点也能说「二十分钟后」，后端不用多认一种规则。
 */
function ruleOf(p: TriggerParams, now: number, zone: Zone, refuse: (reason: "bad_time" | "bad_interval", text: string, kind: Schedule["kind"]) => Error) {
  if (p.in_seconds !== undefined) {
    const at = now + Math.floor(Number(p.in_seconds) * 1000);
    if (!(at > now && at <= LATEST)) throw refuse("bad_time", `in_seconds must be a positive number of seconds, got '${String(p.in_seconds)}'`, "at");
    return { kind: "at", at } as const;
  }
  if (p.at !== undefined) {
    const at = instantOf(String(p.at), zone);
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
  return { kind: "cron", cron: p.cron!, timeZone: zone.name() } as const;
}

const nextText = (at: number | null, zone: Zone): string => (at === null ? "none within five years" : localIso(at, zone.configured));

/** 触发方式那几个参数的说明；建与改两个工具同一份。 */
function triggerSchemas(zone: Zone): Record<string, unknown> {
  const where = zone.configured === undefined ? "the local time zone" : zone.configured;
  return {
    in_seconds: { type: "number", description: "Once: this many seconds from now, e.g. 1200 for twenty minutes. Use it for 'in N minutes / hours'" },
    at: { type: "string", description: `Once: ISO timestamp, e.g. 2026-08-06T09:00:00. Without an offset it is read in ${where}. If you do not know today's date or the current time, call schedule_list first: it starts with them` },
    every_seconds: { type: "number", description: "Repeating: interval in seconds, at least 60" },
    cron: { type: "string", description: `Five-field cron: minute hour day month weekday (${zone.configured === undefined ? "local time zone" : zone.configured})` },
  };
}

/** 交给后端的这次调用：谁发起的、能不能中止，加上只属于它的参数。 */
function callWith(call: ScheduleToolCall, extra: ScheduleExtra): ScheduleToolCall {
  return { toolCallId: call.toolCallId, ...(call.signal === undefined ? {} : { signal: call.signal }), ...withExtra(extra) };
}

/** 一条任务的一行：`schedule_list` 与外部确认后的回执共用。 */
function lineOf(v: ScheduleView, zone: Zone): string {
  const facts = [
    ...(v.status === undefined ? [] : [v.status]),
    ...(v.nextFireAt === undefined ? [] : [v.nextFireAt === null ? "next none" : `next ${localIso(v.nextFireAt, zone.configured)}`]),
    ...(v.lastFiredAt === undefined ? [] : [v.lastFiredAt === null ? "never fired" : `last ${localIso(v.lastFiredAt, zone.configured)}`]),
  ];
  // prompt 给全文（2026-12-24，此前截到 60 字）：`schedule_update` 是整句替换，模型只看得到开头时，
  // 「加一条要求」会把后半段丢掉或编一段（真模型实测）
  return `- ${v.id} [${ruleText(v, zone)}]${facts.length === 0 ? "" : ` ${facts.join(", ")}`}${v.extra === undefined ? "" : ` ${JSON.stringify(v.extra)}`}: ${v.prompt}`;
}

function createTool(backend: ScheduleBackend, zone: Zone, fields: ScheduleFieldSet): ModelTool<TriggerParams & { prompt: string }> {
  const added = fieldSchemas(fields, "create");
  return {
    kind: "model",
    name: "schedule_create",
    deferred: true, // 冷门：不上菜单，模型 tool_search 取过再用（2026-09-02，缺省那一批）
    label: "定时任务",
    description:
      "Set an alarm for yourself: when it fires, prompt is delivered to you as a new message. Give exactly one of: " +
      "in_seconds (once, that long from now), at (ISO timestamp, once), every_seconds (repeating, at least 60), cron (five fields, e.g. '0 9 * * 1-5'). " +
      "Use it to check back later or to run periodic checks, not for steps of the current task (just do those).",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The message that wakes you up (written for your future self)" },
        ...triggerSchemas(zone),
        ...added.properties,
      },
      required: ["prompt", ...added.required],
    },
    async execute(params, call) {
      const { probe } = backend;
      try {
        // 这三条前置校验与创建闸同属决定点 `SCHEDULE_ADD`（2026-12-02）：`refuseSchedule` 记决定、返回原样的错误，下面的 catch 照旧转成 error 结果
        if (triggersIn(params) !== 1) throw refuseSchedule(probe, "bad_trigger", `Give exactly one of ${TRIGGERS}`, {}, call.toolCallId);
        const read = readFields(fields, "create", params);
        if ("error" in read) throw refuseSchedule(probe, "bad_field", read.error, {}, call.toolCallId);
        // 创建时刻用调度器自己的时钟：下次触发与状态都按它算，回显的才对得上（2026-11-17）
        const base = { id: newId(), prompt: params.prompt, createdAt: probe.clock.now(), ...withExtra(read.task) };
        const schedule: Schedule = { ...base, ...ruleOf(params, base.createdAt, zone, (reason, text, scheduleKind) => refuseSchedule(probe, reason, text, { scheduleKind }, call.toolCallId)) };
        // 不看登记表就能判的在这里拒，不去问后端：对外部调度系统也是同一套规矩（2026-12-23）
        const bad = checkSchedule(schedule, base.createdAt, backend.minIntervalMs);
        if (bad !== null) throw refuseSchedule(probe, bad.reason, bad.text, { scheduleKind: schedule.kind }, call.toolCallId);
        const confirmed = await backend.create(schedule, callWith(call, read.call));
        if (confirmed !== undefined) {
          const view = viewOf(confirmed, zone);
          return toolOk(`Created. The scheduler recorded it as:\n${lineOf(view, zone)}\nCancel with schedule_cancel.`, { schedule: view });
        }
        // 回显解析出来的规则与下次触发时刻（2026-11-17）：不带偏移的 at 按本地时区解析，模型要看得出是不是它想的那一刻
        const nextAt = nextFireAt({ schedule, lastFiredAt: null });
        const view = viewOf({ schedule, status: "waiting", nextFireAt: nextAt, lastFiredAt: null }, zone);
        return toolOk(`Created schedule ${base.id}: ${ruleText(view, zone)}; next fire ${nextText(nextAt, zone)}. Cancel with schedule_cancel.`, { schedule: view });
      } catch (e) {
        return toolError(errText(e));
      }
    },
  };
}

/** 一个附加参数都没有就不带 `extra`：没声明过的产品，存下来的形状与以前一样。 */
function withExtra(extra: ScheduleExtra): { extra?: ScheduleExtra } {
  return Object.keys(extra).length === 0 ? {} : { extra };
}

/**
 * 改一条（2026-12-24）：只给要改的，没给的保持原样。先从后端列出旧的那条、在这里并好校验好，再整条交过去——
 * 后端（尤其是外部调度系统）不用懂「只改一部分」。给了触发方式就把 `createdAt` 换成此刻，后端据此从现在重新算。
 */
function updateTool(backend: ScheduleBackend, zone: Zone, fields: ScheduleFieldSet): ModelTool<TriggerParams & { id: string; prompt?: string }> {
  const added = fieldSchemas(fields, "update");
  // 「没什么可改」那句里列出来的：只算跟着任务存的，光给一个调用的参数不算改了什么
  const editable = Object.keys(added.properties).filter((name) => Object.hasOwn(fields.task, name));
  return {
    kind: "model",
    name: "schedule_update",
    deferred: true, // 冷门：与其余三件同一批，模型 tool_search 取过再用
    label: "改定时任务",
    description:
      "Change a schedule in place (ids from schedule_list). Give only what changes; what you leave out stays as it is. " +
      "To change when it fires, give exactly one of in_seconds, at, every_seconds, cron: it replaces the old trigger, whatever kind that was, and counts from now.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Schedule id" },
        prompt: { type: "string", description: "New message. It replaces the old one entirely, so repeat the parts to keep" },
        ...triggerSchemas(zone),
        ...added.properties,
      },
      required: ["id", ...added.required],
    },
    async execute(params, call) {
      const { probe } = backend;
      try {
        const triggers = triggersIn(params);
        if (triggers > 1) throw refuseUpdate(probe, "bad_trigger", `Give at most one of ${TRIGGERS}`, {}, call.toolCallId);
        const read = readFields(fields, "update", params);
        if ("error" in read) throw refuseUpdate(probe, "bad_field", read.error, {}, call.toolCallId);
        const changed = { prompt: params.prompt !== undefined, trigger: triggers === 1, extra: Object.keys(read.task) };
        if (!changed.prompt && !changed.trigger && changed.extra.length === 0) {
          throw refuseUpdate(probe, "no_change", `Nothing to change: give a new prompt, ${editable.length === 0 ? "" : `${editable.join(" / ")}, `}or one of ${TRIGGERS}`, {}, call.toolCallId);
        }
        const now = probe.clock.now();
        const rule = triggers === 0 ? null : ruleOf(params, now, zone, (reason, text, scheduleKind) => refuseUpdate(probe, reason, text, { scheduleKind }, call.toolCallId));
        const outgoing = callWith(call, read.call);
        const old = (await backend.list(outgoing)).find((l) => l.schedule.id === params.id);
        if (old === undefined) return toolError(`No schedule '${params.id}'`);
        const prompt = params.prompt ?? old.schedule.prompt;
        const extra = withExtra({ ...old.schedule.extra, ...read.task });
        const schedule: Schedule = rule === null ? { ...old.schedule, prompt, ...extra } : { id: old.schedule.id, prompt, createdAt: now, ...extra, ...rule };
        // 以条目自己的 `createdAt` 为「现在」：换了规则就是此刻；只改 prompt 时是当初建它的时刻，已到点还没投的一次性任务不会被判成时刻已过
        const bad = checkSchedule(schedule, schedule.createdAt, backend.minIntervalMs);
        if (bad !== null) throw refuseUpdate(probe, bad.reason, bad.text, { scheduleKind: schedule.kind }, call.toolCallId);
        const updated = await backend.update(schedule, outgoing, changed);
        if (updated === false) return toolError(`No schedule '${params.id}'`);
        if (updated !== true) {
          const view = viewOf(updated, zone);
          return toolOk(`Updated. The scheduler recorded it as:\n${lineOf(view, zone)}`, { schedule: view });
        }
        // 只改 prompt 时节奏没变，时刻照列出来的说（端口没给就不说）
        const view = viewOf(rule === null ? { ...old, schedule } : { schedule, status: "waiting", nextFireAt: nextFireAt({ schedule, lastFiredAt: null }), lastFiredAt: null }, zone);
        const next = view.nextFireAt === undefined ? "" : `; next fire ${nextText(view.nextFireAt, zone)}`;
        return toolOk(`Updated schedule ${schedule.id}: ${ruleText(view, zone)}${next}.`, { schedule: view });
      } catch (e) {
        return toolError(errText(e));
      }
    },
  };
}

function listTool(backend: ScheduleBackend, zone: Zone, fields: ScheduleFieldSet): ModelTool<Record<string, unknown>> {
  const added = fieldSchemas(fields, "list");
  return {
    kind: "model",
    name: "schedule_list",
    deferred: true, // 冷门：不上菜单，模型 tool_search 取过再用（2026-09-02，缺省那一批）
    label: "定时任务列表",
    description: "The current date and time, then all schedules: id, trigger rule, status (waiting / due: fires on the next tick / missed: past its grace window, will be skipped), next fire time, last fired, prompt.",
    parameters: { type: "object", properties: added.properties, ...(added.required.length === 0 ? {} : { required: added.required }) },
    async execute(params, call) {
      try {
        const read = readFields(fields, "list", params);
        if ("error" in read) return toolError(read.error);
        const views = (await backend.list(callWith(call, read.call))).map((l) => viewOf(l, zone));
        // 现在几点（2026-12-25）：prompt 里故意不放时间（分钟级时间戳会让缓存次次作废），没有 bash 的产品里模型只能从这里知道「明天」是几号
        const now = `Now: ${localIso(backend.probe.clock.now(), zone.configured)} (${zone.name()})`;
        if (views.length === 0) return toolOk(`${now}\n(no schedules)`, { schedules: [] });
        return toolOk([now, ...views.map((v) => lineOf(v, zone))].join("\n"), { schedules: views });
      } catch (e) {
        return toolError(errText(e));
      }
    },
  };
}

function cancelTool(backend: ScheduleBackend, fields: ScheduleFieldSet): ModelTool<{ id: string }> {
  const added = fieldSchemas(fields, "cancel");
  return {
    kind: "model",
    name: "schedule_cancel",
    deferred: true, // 冷门：不上菜单，模型 tool_search 取过再用（2026-09-02，缺省那一批）
    label: "取消定时任务",
    description: "Cancel a schedule (ids from schedule_list).",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Schedule id" }, ...added.properties },
      required: ["id", ...added.required],
    },
    async execute(params, call) {
      try {
        const read = readFields(fields, "cancel", params);
        if ("error" in read) return toolError(read.error);
        const removed = await backend.cancel(params.id, callWith(call, read.call));
        return removed ? toolOk(`Cancelled ${params.id}`) : toolError(`No schedule '${params.id}'`);
      } catch (e) {
        return toolError(errText(e));
      }
    },
  };
}
