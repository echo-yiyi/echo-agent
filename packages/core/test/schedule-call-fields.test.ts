// 定时工具的参数分两类、外部交回确认、只改哪几样说清楚（2026-12-27，docs/decisions/implemented/2026-12-27-schedule-call-fields.md）。

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, type CreateEchoOptions, type Echo } from "../src/create-echo.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { createProvider } from "../src/provider/models.ts";
import { externalSchedule, inProcessSchedule } from "../src/schedule/backend.ts";
import { FakeClock } from "../src/schedule/clock.ts";
import type { ScheduleCallFields, ScheduleFields } from "../src/schedule/fields.ts";
import { createAgentSchedule, listSchedules } from "../src/schedule/harness.ts";
import type { ScheduleFact } from "../src/schedule/observe.ts";
import type { AgentSchedulePort, ScheduleCall, ScheduleChanged, ScheduleListing } from "../src/schedule/port.ts";
import { makeScheduleTools, type ScheduleToolOptions, type ScheduleView } from "../src/schedule/tools.ts";
import type { Schedule } from "../src/schedule/types.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { scriptedDialect, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import type { ModelTool } from "../src/tools/types.ts";

/* ─────────────── 夹具 ─────────────── */

const NOW = Date.UTC(2026, 11, 27, 2);
const CTX = { runId: "r1", turnId: "t1", toolCallId: "c1", workspace: "/", sessionId: null, iteration: 0 };
const OPS = ["create", "update", "list", "cancel"] as const;

const TASK: ScheduleFields = {
  purpose: { type: "string", description: "What the reminder is for", enum: ["reminder", "follow_up"], on: ["create"] },
  receivers: { type: "string[]", description: "Who to remind" },
};
const CALL: ScheduleCallFields = {
  message_id: { type: "string", description: "The message that asked for this", required: true },
  assignee: { type: "string", description: "Only reminders for this person", on: ["list"] },
};

type Seen = { op: (typeof OPS)[number]; call: ScheduleCall & { changed?: ScheduleChanged }; schedule?: Schedule };

/** 演外部调度系统：存原样，记下每次收到什么；`answer` 决定建和改交回什么，`shown` 决定列表给什么样子。 */
function scheduler(opts: { answer?: (s: Schedule) => unknown; shown?: (s: Schedule) => Schedule } = {}) {
  const seen: Seen[] = [];
  const jobs = new Map<string, Schedule>();
  const note = (op: Seen["op"], call: ScheduleCall, schedule?: Schedule): void => void seen.push({ op, call, ...(schedule === undefined ? {} : { schedule }) });
  const port: AgentSchedulePort = {
    create: async (s, call) => (note("create", call, s), jobs.set(s.id, s), opts.answer?.(s) as ScheduleListing | undefined),
    update: async (s, call) => (note("update", call, s), jobs.has(s.id) ? ((opts.answer?.(s) as ScheduleListing | undefined) ?? true) : false),
    list: async (call) => (note("list", call), [...jobs.values()].map((s) => ({ schedule: opts.shown?.(s) ?? s }))),
    cancel: async (id, call) => (note("cancel", call), jobs.delete(id)),
  };
  return { port, seen, jobs };
}

function toolsOn(port: AgentSchedulePort, opts: ScheduleToolOptions = {}) {
  const facts: ScheduleFact[] = [];
  const probe = { clock: new FakeClock(NOW), observe: { offer: (f: ScheduleFact) => void facts.push(f) } };
  const tools = makeScheduleTools(externalSchedule(port, { sessionId: () => "s-1", probe }), opts);
  return { tools, facts, run: runner(tools) };
}
function runner(tools: readonly ModelTool[]) {
  return async (name: (typeof OPS)[number], params: Record<string, unknown> = {}) => {
    const r = await tools.find((t) => t.name === `schedule_${name}`)!.execute(params, CTX);
    return { isError: r.isError, text: r.content, view: (r.metadata as { schedule?: ScheduleView } | null)?.schedule };
  };
}
const paramsOf = (tools: readonly ModelTool[], op: string) => tools.find((t) => t.name === `schedule_${op}`)!.parameters as { type: string; properties: Record<string, unknown>; required?: string[] };

const temps: string[] = [];
const running: Echo[] = [];
afterEach(async () => {
  for (const echo of running.splice(0)) await echo.stop().catch(() => {});
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function open(turns: ScriptedTurn[], agent: CreateEchoOptions["agent"]): Promise<Echo> {
  const stateDir = await mkdtemp(join(tmpdir(), "echo-call-fields-"));
  temps.push(stateDir);
  const provider = createProvider({ id: "t", auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } }, models: [{ id: "m", api: "scripted" }], api: createProviderStreams(scriptedDialect(turns)) });
  const echo = await createEcho({ provider, stateDir, withoutMemory: true, extensionDirs: [], ...(agent === undefined ? {} : { agent }) });
  running.push(echo);
  return echo;
}

/* ─────────────── 两类参数 ─────────────── */

describe("跟着任务存的，和只属于这一次调用的", () => {
  test("各自出现在该出现的工具上：调用的缺省四个都有，任务的缺省建和改；on 收窄；必填写进各自的参数表", () => {
    const { tools } = toolsOn(scheduler().port, { fields: TASK, callFields: CALL });
    const extras = (op: string) => ["purpose", "receivers", "message_id", "assignee"].filter((n) => n in paramsOf(tools, op).properties);
    expect(OPS.map(extras)).toEqual([["purpose", "receivers", "message_id"], ["receivers", "message_id"], ["message_id", "assignee"], ["message_id"]]);
    expect(OPS.map((op) => paramsOf(tools, op).required)).toEqual([["prompt", "message_id"], ["id", "message_id"], ["message_id"], ["id", "message_id"]]);
    expect(paramsOf(tools, "create").properties.receivers).toEqual({ type: "array", items: { type: "string" }, description: "Who to remind" });
    // 没声明的产品，列表的参数表与以前一样
    expect(paramsOf(toolsOn(scheduler().port).tools, "list")).toEqual({ type: "object", properties: {} });
  });

  test("调用的参数交给四个方法的 call.extra，不进任务、列表里也没有；改任务时先列的那一次带同一份", async () => {
    const s = scheduler();
    const { run } = toolsOn(s.port, { fields: TASK, callFields: CALL });
    const { id } = (await run("create", { prompt: "吃药", in_seconds: 60, purpose: "reminder", receivers: ["妈妈", "爸爸"], message_id: "m-1" })).view!;
    await run("update", { id, prompt: "吃饭", message_id: "m-2" });
    const listed = await run("list", { message_id: "m-3", assignee: "妈妈" });
    await run("cancel", { id, message_id: "m-4" });
    expect(s.seen.map((x) => [x.op, x.call.extra])).toEqual([
      ["create", { message_id: "m-1" }],
      ["list", { message_id: "m-2" }],
      ["update", { message_id: "m-2" }],
      ["list", { message_id: "m-3", assignee: "妈妈" }],
      ["cancel", { message_id: "m-4" }],
    ]);
    expect(s.seen[0]!.schedule!.extra).toEqual({ purpose: "reminder", receivers: ["妈妈", "爸爸"] });
    expect(listed.text).toContain('{"purpose":"reminder","receivers":["妈妈","爸爸"]}');
    expect(listed.text).not.toContain("m-1");
  });

  test("没给调用的参数，call 里就不出现 extra；没声明的多余参数照旧不管", async () => {
    const s = scheduler();
    await toolsOn(s.port).run("create", { prompt: "p", in_seconds: 60, message_id: "没声明过" });
    expect(Object.keys(s.seen[0]!.call)).toEqual(["sessionId"]);
  });

  test("缺必填、类型不对、不在可选值里、给错了工具：说清哪个参数，一次都不去问外部", async () => {
    const s = scheduler();
    const { run } = toolsOn(s.port, { fields: TASK, callFields: CALL });
    const ok = { prompt: "p", in_seconds: 60, message_id: "m" };
    const says = async (op: (typeof OPS)[number], p: Record<string, unknown>) => (await run(op, p)).text;
    for (const op of ["list", "cancel"] as const) expect(await says(op, { id: "x" })).toBe("Missing required parameter 'message_id': The message that asked for this");
    expect(await says("update", { id: "x", prompt: "q" })).toContain("Missing required parameter 'message_id'");
    expect(await says("create", { ...ok, receivers: "妈妈" })).toBe(`Parameter 'receivers' must be a list of strings, got "妈妈"`);
    expect(await says("create", { ...ok, receivers: ["妈妈", 3] })).toContain("must be a list of strings");
    expect(await says("create", { ...ok, purpose: "other" })).toBe("Parameter 'purpose' must be one of reminder, follow_up, got 'other'");
    // 建好之后不许改的：说出来，不悄悄忽略——不然模型以为改成了
    expect(await says("update", { id: "x", purpose: "follow_up", message_id: "m" })).toBe("Parameter 'purpose' cannot be given to schedule_update");
    expect(await says("cancel", { id: "x", message_id: "m", assignee: "妈妈" })).toBe("Parameter 'assignee' cannot be given to schedule_cancel");
    expect(s.seen).toEqual([]);
  });

  test("字符串列表的可选值逐项查；空列表是一个值，不是没给", async () => {
    const s = scheduler();
    const { run } = toolsOn(s.port, { fields: { days: { type: "string[]", description: "d", enum: ["sat", "sun"] } } });
    expect((await run("create", { prompt: "p", in_seconds: 60, days: ["sat", "mon"] })).text).toBe("Parameter 'days' must be one of sat, sun, got 'mon'");
    const { id } = (await run("create", { prompt: "p", in_seconds: 60, days: ["sat"] })).view!;
    await run("update", { id, days: [] });
    expect(s.seen.at(-1)!.schedule!.extra).toEqual({ days: [] });
  });

  test("声明写错，装配时就抛", async () => {
    const f = { type: "string", description: "d" } as const;
    const port = scheduler().port;
    const cases: [CreateEchoOptions["agent"], string][] = [
      [{ scheduleCallFields: { message_id: f } }, "要接外部调度系统"],
      [{ schedule: port, scheduleFields: { who: f }, scheduleCallFields: { who: f } }, "scheduleCallFields.who：与 scheduleFields 里的重名"],
      [{ schedule: port, scheduleCallFields: { id: f } }, "scheduleCallFields.id：与定时任务自己的参数重名"],
      [{ schedule: port, scheduleFields: { who: { ...f, on: ["list"] as never } } }, "写在 scheduleCallFields 里"],
      [{ schedule: port, scheduleCallFields: { who: { ...f, on: [] } } }, "on 至少给一个"],
      [{ schedule: port, scheduleFields: { who: { ...f, on: ["update"], required: true } } }, "on 里却没有 create"],
      [{ schedule: port, scheduleFields: { n: { type: "number", description: "d", enum: ["1"] } } }, "enum"],
    ];
    for (const [agent, why] of cases) await expect(open([], agent)).rejects.toThrow(why);
    await (await open([], { scheduleCallFields: {} })).stop(); // 空的等于没给
  });

  test("从 createEcho 走一遍：模型填的到了外部手里", async () => {
    const s = scheduler();
    const echo = await open([toolTurn("a", "tool_search", { names: ["schedule_create"] }), toolTurn("b", "schedule_create", { prompt: "p", in_seconds: 60, receivers: ["妈妈"], message_id: "m-9" }), textTurn("ok")], {
      schedule: s.port,
      scheduleFields: TASK,
      scheduleCallFields: CALL,
    });
    await echo.start();
    await echo.agent.prompt("提醒妈妈");
    expect([s.seen[0]!.schedule!.extra, s.seen[0]!.call.extra]).toEqual([{ receivers: ["妈妈"] }, { message_id: "m-9" }]);
  });

  test("进程内那套：字符串列表存得下、重新读回来还在", async () => {
    const dir = new InMemoryDir();
    const run = runner(makeScheduleTools(inProcessSchedule(createAgentSchedule(dir, { clock: new FakeClock(NOW) })), { fields: TASK }));
    await run("create", { prompt: "p", in_seconds: 60, receivers: ["妈妈", "爸爸"] });
    expect((await listSchedules(createAgentSchedule(dir))).map((e) => e.schedule.extra)).toEqual([{ receivers: ["妈妈", "爸爸"] }]);
  });
});

/* ─────────────── 外部交回确认 ─────────────── */

describe("建和改可以交回外部确认后的那一条", () => {
  const confirmed = (s: Schedule): ScheduleListing => ({ schedule: { ...s, id: "srv-1", prompt: "（内容已隐藏）", extra: { ...s.extra, taskId: "T-9", canManage: false } }, status: "waiting", nextFireAt: NOW + 90_000 });

  test("模型看到的、metadata、观测都以它为准：编号、文案、回填的字段、下次触发", async () => {
    const { run, facts } = toolsOn(scheduler({ answer: confirmed }).port, { timeZone: "UTC" });
    const made = await run("create", { prompt: "原文", in_seconds: 60 });
    expect(made.text).toBe('Created. The scheduler recorded it as:\n- srv-1 [once at 2026-12-27T02:01:00+00:00] waiting, next 2026-12-27T02:01:30+00:00 {"taskId":"T-9","canManage":false}: （内容已隐藏）\nCancel with schedule_cancel.');
    expect(made.view).toMatchObject({ id: "srv-1", prompt: "（内容已隐藏）", nextFireAt: NOW + 90_000, extra: { taskId: "T-9", canManage: false } });
    expect(facts.map((f) => [f.kind, (f as { id?: string }).id])).toEqual([["created", "srv-1"]]);
  });

  test("之后用它的编号改和取消；改也可以交回一条；没给的时刻不写、不猜", async () => {
    const s = scheduler({ answer: (x) => ({ schedule: { ...x, id: "srv-1" } }) });
    s.jobs.set("srv-1", { id: "srv-1", prompt: "旧的", createdAt: 0, kind: "every", everyMs: 60_000 });
    const { run } = toolsOn(s.port);
    const r = await run("update", { id: "srv-1", prompt: "新的" });
    expect(r).toMatchObject({ isError: false, text: "Updated. The scheduler recorded it as:\n- srv-1 [every 60s]: 新的" });
    expect((await run("cancel", { id: "srv-1" })).text).toBe("Cancelled srv-1");
  });

  test("什么都不交回，或交回的不是一条确认：与以前一样，用自己的编号和算出来的时刻", async () => {
    for (const answer of [() => undefined, () => ({ ok: true }), () => "queued"]) {
      const { run } = toolsOn(scheduler({ answer }).port);
      const made = await run("create", { prompt: "p", in_seconds: 60 });
      expect(made.text).toStartWith("Created schedule sch-");
      expect((await run("update", { id: made.view!.id, prompt: "q" })).text).toStartWith("Updated schedule sch-");
    }
  });

  test("交回的确认读不懂：说清外部已经收下，让模型先查再说，别当没建成又建一遍", async () => {
    for (const schedule of [null, {}, { id: "a", prompt: "p", kind: "at", at: "2026-12-27" }, { id: "a", prompt: "p", kind: "weekly" }, { prompt: "p", kind: "every", everyMs: 60_000 }]) {
      const { run } = toolsOn(scheduler({ answer: () => ({ schedule }) }).port);
      expect(await run("create", { prompt: "p", in_seconds: 60 })).toMatchObject({ isError: true, text: "The scheduler accepted the request but its confirmation could not be read; check schedule_list before trying again" });
    }
  });
});

/* ─────────────── 只改了哪几样 ─────────────── */

describe("changed：这一次改了哪几样", () => {
  test("模型给了的才算：文案、触发方式、附加参数的名字各说各的", async () => {
    const s = scheduler();
    const { run } = toolsOn(s.port, { fields: TASK, callFields: { message_id: { type: "string", description: "d" } } });
    const { id } = (await run("create", { prompt: "p", in_seconds: 60, receivers: ["妈妈"] })).view!;
    const changedBy = async (p: Record<string, unknown>) => (await run("update", { id, ...p }), s.seen.at(-1)!.call.changed);
    expect(await changedBy({ in_seconds: 90 })).toEqual({ prompt: false, trigger: true, extra: [] });
    expect(await changedBy({ prompt: "q", message_id: "m" })).toEqual({ prompt: true, trigger: false, extra: [] });
    expect(await changedBy({ receivers: ["爸爸"], cron: "0 9 * * *" })).toEqual({ prompt: false, trigger: true, extra: ["receivers"] });
    // 光给一个调用的参数，不算改了什么
    expect((await run("update", { id, message_id: "m" })).text).toBe("Nothing to change: give a new prompt, receivers, or one of in_seconds / at / every_seconds / cron");
  });

  test("列表给的是脱敏文案时只改时间：整条里的文案是脱敏的，靠 changed 才知道原文不能动", async () => {
    const s = scheduler({ shown: (x) => ({ ...x, prompt: "（内容已隐藏）", extra: { ...x.extra, canManage: false } }) });
    const { run } = toolsOn(s.port);
    const { id } = (await run("create", { prompt: "挂号单在抽屉里", in_seconds: 60 })).view!;
    await run("update", { id, in_seconds: 7200 });
    const { schedule, call } = s.seen.at(-1)!;
    expect([schedule!.prompt, schedule!.extra]).toEqual(["（内容已隐藏）", { canManage: false }]);
    expect(call.changed).toEqual({ prompt: false, trigger: true, extra: [] });
    // 只写 changed 里的实现，原文还在
    const kept = { ...schedule!, ...(call.changed!.prompt ? {} : { prompt: s.jobs.get(id)!.prompt }) };
    expect(kept.prompt).toBe("挂号单在抽屉里");
  });
});
