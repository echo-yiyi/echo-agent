// 定时任务的五处补充（2026-12-25，docs/decisions/implemented/2026-12-25-schedule-extras.md）：
// 「多久以后」、列表带现在几点、产品给时区、产品加参数、外部调度系统不回话的时限。

import { afterEach, describe, expect, jest, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, type CreateEchoOptions, type Echo } from "../src/create-echo.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { createProvider } from "../src/provider/models.ts";
import { externalSchedule, inProcessSchedule, SCHEDULE_PORT_TIMEOUT_MS } from "../src/schedule/backend.ts";
import { FakeClock, systemClock } from "../src/schedule/clock.ts";
import { scheduleDelivery } from "../src/schedule/delivery.ts";
import type { ScheduleFields } from "../src/schedule/fields.ts";
import { createAgentSchedule, listSchedules, tickSchedule } from "../src/schedule/harness.ts";
import type { AgentSchedulePort, ScheduleCall } from "../src/schedule/port.ts";
import { makeScheduleTools, type ScheduleToolOptions, type ScheduleView } from "../src/schedule/tools.ts";
import type { Schedule } from "../src/schedule/types.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { scriptedDialect, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import type { AgentMessage } from "../src/messages.ts";
import type { ModelTool } from "../src/tools/types.ts";

/* ─────────────── 夹具 ─────────────── */

/** 2026-12-25 02:30:00Z：上海是当天 10:30，纽约还是前一天 21:30——日期不同，时区弄错看得出来。 */
const NOW = Date.UTC(2026, 11, 25, 2, 30);
const CTX = { runId: "r1", turnId: "t1", toolCallId: "c1", workspace: "/", sessionId: null, iteration: 0 };
const FIELDS: ScheduleFields = {
  assignee: { type: "string", description: "Who this reminder is for", required: true },
  channel: { type: "string", description: "Where to send it", enum: ["chat", "sms"] },
  urgent: { type: "boolean", description: "Whether it is urgent" },
  priority: { type: "number", description: "1 is highest" },
};

/** 进程内那套 + 四个工具；`run` 按名字调。 */
function inProcess(opts: ScheduleToolOptions = {}, dir = new InMemoryDir()) {
  const clock = new FakeClock(NOW);
  const ctx = createAgentSchedule(dir, { clock });
  const delivered: AgentMessage[] = [];
  ctx.deliver = (m) => void delivered.push(m);
  const tools = makeScheduleTools(inProcessSchedule(ctx), opts);
  return { clock, ctx, dir, delivered, tools, run: runner(tools) };
}
function runner(tools: readonly ModelTool[]) {
  return async (name: string, params: Record<string, unknown> = {}) => {
    const r = await tools.find((t) => t.name === `schedule_${name}`)!.execute(params, CTX);
    return { isError: r.isError, text: r.content, view: (r.metadata as { schedule?: ScheduleView } | null)?.schedule, meta: r.metadata };
  };
}
const textOf = (m: AgentMessage): string => (m.role === "toolResult" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
const propsOf = (tools: readonly ModelTool[], name: string) => tools.find((t) => t.name === `schedule_${name}`)!.parameters as { properties: Record<string, { type: string; description: string; enum?: string[] }>; required: string[] };

const temps: string[] = [];
const running: Echo[] = [];
afterEach(async () => {
  jest.useRealTimers();
  for (const echo of running.splice(0)) await echo.stop().catch(() => {});
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function open(turns: ScriptedTurn[], opts: Partial<CreateEchoOptions>): Promise<Echo> {
  const stateDir = await mkdtemp(join(tmpdir(), "echo-sched-"));
  temps.push(stateDir);
  const provider = createProvider({ id: "t", auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } }, models: [{ id: "m", api: "scripted" }], api: createProviderStreams(scriptedDialect(turns)) });
  const echo = await createEcho({ provider, stateDir, withoutMemory: true, extensionDirs: [], ...opts });
  running.push(echo);
  return echo;
}

/* ─────────────── 多久以后 ─────────────── */

describe("in_seconds：多久以后", () => {
  test("当场换算成时刻存成 at：后端不用多认一种规则；到点投一次就删；改的时候从现在起算", async () => {
    const { ctx, clock, delivered, run } = inProcess();
    const made = await run("create", { prompt: "关火", in_seconds: 1200 });
    expect(made.isError).toBe(false);
    expect((await listSchedules(ctx)).map((e) => e.schedule)).toMatchObject([{ kind: "at", at: NOW + 1_200_000, prompt: "关火" }]);
    clock.advance(600_000);
    const id = made.view!.id;
    expect((await run("update", { id, in_seconds: 300 })).view).toMatchObject({ id, kind: "at", nextFireAt: NOW + 900_000 });
    await tickSchedule(ctx, NOW + 899_000);
    expect(delivered).toHaveLength(0);
    await tickSchedule(ctx, NOW + 900_000);
    expect(delivered).toHaveLength(1);
    expect(await listSchedules(ctx)).toEqual([]);
  });

  test("不是正数、大得装不进日期、与别的触发方式一起给：都拒，一条也没建", async () => {
    const { ctx, run } = inProcess();
    for (const bad of [0, -5, "soon", 1e300]) expect(await run("create", { prompt: "p", in_seconds: bad })).toMatchObject({ isError: true, text: `in_seconds must be a positive number of seconds, got '${String(bad)}'` });
    expect((await run("create", { prompt: "p", in_seconds: 60, cron: "0 9 * * *" })).text).toBe("Give exactly one of in_seconds / at / every_seconds / cron");
    expect(await listSchedules(ctx)).toEqual([]);
  });
});

/* ─────────────── 时区与现在几点 ─────────────── */

describe("产品给的时区", () => {
  test("cron、没带时差的时刻、只有日期的，都按它算；带了时差的照自己的；回显也用它——与进程设的时区无关", async () => {
    const { run } = inProcess({ timeZone: "Asia/Shanghai" });
    const at = async (text: string): Promise<number> => (await run("create", { prompt: "p", at: text })).view!.nextFireAt!;
    expect(await at("2026-12-26T09:00:00")).toBe(Date.UTC(2026, 11, 26, 1));
    expect(await at("2026-12-26 09:00")).toBe(Date.UTC(2026, 11, 26, 1));
    expect(await at("2026-12-27")).toBe(Date.UTC(2026, 11, 26, 16)); // 那天 0 点，不是 UTC 的 0 点
    expect(await at("2026-12-26T09:00:00-05:00")).toBe(Date.UTC(2026, 11, 26, 14));
    expect(await at("2026-12-26T09:00:00Z")).toBe(Date.UTC(2026, 11, 26, 9));
    const daily = await run("create", { prompt: "p", cron: "0 9 * * *" });
    expect(daily.view).toMatchObject({ timeZone: "Asia/Shanghai", nextFireAt: Date.UTC(2026, 11, 26, 1) });
    expect(daily.text).toContain("cron '0 9 * * *' (Asia/Shanghai); next fire 2026-12-26T09:00:00+08:00");
    expect((await run("create", { prompt: "p", at: "2026-02-30Tnope" })).text).toContain("Unrecognized timestamp");
  });

  test("夏令时：拨快那天不存在的时刻取间隙之后第一刻，回拨那天出现两次的取前一次（与 cron 同一条规则）", async () => {
    const { run } = inProcess({ timeZone: "America/New_York" });
    const at = async (text: string): Promise<number> => (await run("create", { prompt: "p", at: text })).view!.nextFireAt!;
    expect(await at("2027-03-14T02:30:00")).toBe(Date.UTC(2027, 2, 14, 7)); // 03:00 EDT
    expect(await at("2027-11-07T01:30:00")).toBe(Date.UTC(2027, 10, 7, 5, 30)); // 01:30 EDT
  });

  test("不给就是本进程的时区，只有日期的也按它的 0 点", async () => {
    const { run } = inProcess();
    expect((await run("create", { prompt: "p", at: "2027-01-02" })).view!.nextFireAt).toBe(new Date(2027, 0, 2).getTime());
    expect((await run("create", { prompt: "p", cron: "0 9 * * *" })).text).toContain("(local time)");
  });

  test("模型看得到按哪个时区：两个工具的参数说明都写着", () => {
    const { tools } = inProcess({ timeZone: "Asia/Shanghai" });
    for (const name of ["create", "update"]) {
      const { at, cron } = propsOf(tools, name).properties;
      expect([at!.description, cron!.description].every((d) => d.includes("Asia/Shanghai"))).toBe(true);
      expect(JSON.stringify(propsOf(tools, name))).not.toContain("local time zone");
    }
  });

  test("认不出的时区装配时就抛，不留到第一次建任务", async () => {
    await expect(open([], { agent: { scheduleTimeZone: "Mars/Olympus" } })).rejects.toThrow("scheduleTimeZone：unknown time zone 'Mars/Olympus'");
  });
});

test("schedule_list 第一行是现在几点：按产品的时区、带时差与时区名；一条任务都没有也有这行；外部调度系统同样", async () => {
  const mine = inProcess({ timeZone: "Asia/Shanghai" });
  expect((await mine.run("list")).text).toBe("Now: 2026-12-25T10:30:00+08:00 (Asia/Shanghai)\n(no schedules)");
  await mine.run("create", { prompt: "p", in_seconds: 60 });
  expect((await mine.run("list")).text.split("\n")[0]).toBe("Now: 2026-12-25T10:30:00+08:00 (Asia/Shanghai)");
  const port: AgentSchedulePort = { create: async () => {}, update: async () => true, list: async () => [], cancel: async () => true };
  const outside = runner(makeScheduleTools(externalSchedule(port, { sessionId: () => "s", probe: { clock: new FakeClock(NOW) } }), { timeZone: "America/New_York" }));
  expect((await outside("list")).text).toStartWith("Now: 2026-12-24T21:30:00-05:00 (America/New_York)");
});

/* ─────────────── 产品加的参数 ─────────────── */

describe("产品加的参数", () => {
  test("进参数表：类型、说明、可选值都给模型看；必填只在建任务时要求", () => {
    const { tools } = inProcess({ fields: FIELDS });
    const create = propsOf(tools, "create");
    expect(create.properties.channel).toEqual({ type: "string", description: "Where to send it", enum: ["chat", "sms"] });
    expect(create.required).toEqual(["prompt", "assignee"]);
    expect(propsOf(tools, "update").properties.assignee).toEqual(create.properties.assignee!);
    expect(propsOf(tools, "update").required).toEqual(["id"]);
  });

  test("值随任务存下、重新读回来还在；列表、metadata、到点的那句话都带着", async () => {
    const { ctx, dir, delivered, run } = inProcess({ fields: FIELDS });
    const made = await run("create", { prompt: "吃药", in_seconds: 60, assignee: "妈妈", urgent: true, priority: 1, channel: null });
    expect(made.view!.extra).toEqual({ assignee: "妈妈", urgent: true, priority: 1 }); // null 当没给
    expect((await listSchedules(createAgentSchedule(dir))).map((e) => e.schedule.extra)).toEqual([{ assignee: "妈妈", urgent: true, priority: 1 }]);
    expect((await run("list")).text).toContain('{"assignee":"妈妈","urgent":true,"priority":1}: 吃药');
    await tickSchedule(ctx, NOW + 60_000);
    expect(textOf(delivered[0]!)).toBe(`[Schedule fired: ${made.view!.id}] {"assignee":"妈妈","urgent":true,"priority":1}\n吃药`);
  });

  test("交给外部调度系统的那一条里就有，原样传回就能投；没加参数的产品，形状与以前一样", async () => {
    const got: Schedule[] = [];
    const port: AgentSchedulePort = { create: async (s) => void got.push(JSON.parse(JSON.stringify(s)) as Schedule), update: async () => true, list: async () => [], cancel: async () => true };
    const on = (opts: ScheduleToolOptions) => runner(makeScheduleTools(externalSchedule(port, { sessionId: () => "s", probe: { clock: new FakeClock(NOW) } }), opts));
    await on({ fields: FIELDS })("create", { prompt: "p", in_seconds: 60, assignee: "爸爸" });
    await on({})("create", { prompt: "p", in_seconds: 60, assignee: "没声明过的不收" });
    expect(got[0]!.extra).toEqual({ assignee: "爸爸" });
    expect(textOf(scheduleDelivery(got[0]!, { now: NOW + 60_000 }).message as AgentMessage)).toContain('{"assignee":"爸爸"}');
    expect(Object.keys(got[1]!).sort()).toEqual(["at", "createdAt", "id", "kind", "prompt"]);
  });

  test("只改附加参数：没给的几个留着，触发节奏不变；换触发方式时也留着", async () => {
    const { ctx, clock, run } = inProcess({ fields: FIELDS });
    const { id } = (await run("create", { prompt: "p", every_seconds: 3600, assignee: "妈妈", urgent: true })).view!;
    clock.advance(60_000);
    expect(await run("update", { id, assignee: "爸爸" })).toMatchObject({ isError: false });
    expect((await listSchedules(ctx))[0]!.schedule).toMatchObject({ createdAt: NOW, extra: { assignee: "爸爸", urgent: true } });
    await run("update", { id, in_seconds: 60 });
    expect((await listSchedules(ctx))[0]!.schedule).toMatchObject({ kind: "at", createdAt: NOW + 60_000, extra: { assignee: "爸爸", urgent: true } });
    expect((await run("update", { id })).text).toBe("Nothing to change: give a new prompt, assignee / channel / urgent / priority, or one of in_seconds / at / every_seconds / cron");
  });

  test("缺必填、类型不对、不在可选值里：说清哪个参数，不去问外部；旧的那条不动", async () => {
    let asked = 0;
    const port: AgentSchedulePort = { create: async () => void asked++, update: async () => (asked++, true), list: async () => (asked++, []), cancel: async () => true };
    const run = runner(makeScheduleTools(externalSchedule(port, { sessionId: () => "s", probe: { clock: systemClock } }), { fields: FIELDS }));
    const base = { prompt: "p", in_seconds: 60, assignee: "妈妈" };
    expect((await run("create", { prompt: "p", in_seconds: 60 })).text).toBe("Missing required parameter 'assignee': Who this reminder is for");
    expect((await run("create", { ...base, urgent: "yes" })).text).toBe(`Parameter 'urgent' must be a boolean, got "yes"`);
    expect((await run("create", { ...base, priority: Infinity })).isError).toBe(true);
    expect((await run("create", { ...base, channel: "fax" })).text).toBe("Parameter 'channel' must be one of chat, sms, got 'fax'");
    expect((await run("update", { id: "x", channel: "fax" })).isError).toBe(true);
    expect(asked).toBe(0);
  });

  test("声明写错，装配时就抛：重名、名字不合法、没说明、可选值配错类型", async () => {
    const cases: [ScheduleFields, string][] = [
      [{ at: { type: "string", description: "d" } }, "重名"],
      [{ in_seconds: { type: "number", description: "d" } }, "重名"],
      [{ "for-who": { type: "string", description: "d" } }, "参数名"],
      [{ who: { type: "string", description: " " } }, "description"],
      [{ n: { type: "number", description: "d", enum: ["1"] } }, "enum"],
      [{ o: { type: "object" as never, description: "d" } }, "type"],
    ];
    for (const [scheduleFields, why] of cases) await expect(open([], { agent: { scheduleFields } })).rejects.toThrow(why);
  });

  test("从 createEcho 走一遍：产品声明的参数与时区真的到了外部调度系统手里", async () => {
    const got: [Schedule, ScheduleCall][] = [];
    const port: AgentSchedulePort = { create: async (s, c) => void got.push([s, c]), update: async () => true, list: async () => [], cancel: async () => true };
    const echo = await open([toolTurn("a", "tool_search", { names: ["schedule_create"] }), toolTurn("b", "schedule_create", { prompt: "p", cron: "0 9 * * *", assignee: "妈妈" }), textTurn("ok")], {
      agent: { schedule: port, scheduleTimeZone: "Asia/Shanghai", scheduleFields: FIELDS },
    });
    await echo.start();
    await echo.agent.prompt("每天九点提醒妈妈");
    expect(got[0]![0]).toMatchObject({ kind: "cron", timeZone: "Asia/Shanghai", extra: { assignee: "妈妈" } });
  });
});

/* ─────────────── 外部不回话 ─────────────── */

describe("外部调度系统的时限", () => {
  const never = (): Promise<never> => new Promise(() => {});

  test("到点就不等了：工具报错并说清结果不明，端口的 signal 同时触发；四个方法都管", async () => {
    const signals: AbortSignal[] = [];
    const hang = (c: ScheduleCall): Promise<never> => (signals.push(c.signal!), never());
    const port: AgentSchedulePort = { create: (_s, c) => hang(c), update: (_s, c) => hang(c), list: (c) => hang(c), cancel: (_id, c) => hang(c) };
    const run = runner(makeScheduleTools(externalSchedule(port, { sessionId: () => "s", probe: { clock: systemClock }, timeoutMs: 1000 })));
    const started = Date.now();
    const [create, update, list, cancel] = await Promise.all([run("create", { prompt: "p", in_seconds: 60 }), run("update", { id: "x", prompt: "q" }), run("list"), run("cancel", { id: "x" })]);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(create).toMatchObject({ isError: true, text: "The scheduler did not answer within 1 seconds; the schedule may still have been created, check schedule_list" });
    expect(update.text).toBe("The scheduler did not answer within 1 seconds"); // 卡在先列出旧的那一步：什么都还没改
    expect(list).toMatchObject({ isError: true, text: "The scheduler did not answer within 1 seconds" });
    expect(cancel.text).toContain("may already be gone");
    expect(signals.map((s) => s.aborted)).toEqual([true, true, true, true]);
  });

  test("按时回话的不受影响：signal 之后也不会再响，不留定时器", async () => {
    let signal: AbortSignal | undefined;
    const port: AgentSchedulePort = { create: async (_s, c) => void (signal = c.signal), update: async () => true, list: async () => [], cancel: async () => true };
    const run = runner(makeScheduleTools(externalSchedule(port, { sessionId: () => "s", probe: { clock: systemClock }, timeoutMs: 30 })));
    expect((await run("create", { prompt: "p", in_seconds: 60 })).isError).toBe(false);
    await new Promise((r) => setTimeout(r, 80));
    expect(signal!.aborted).toBe(false);
  });

  test("装进 agent 里：外部一直不回话，这一轮 30 秒后自己往下走，不用人来中止", async () => {
    let asked: () => void = () => {};
    const reached = new Promise<void>((r) => (asked = r));
    const port: AgentSchedulePort = { create: () => (asked(), never()), update: async () => true, list: async () => [], cancel: async () => true };
    const echo = await open([toolTurn("a", "tool_search", { names: ["schedule_create"] }), toolTurn("b", "schedule_create", { prompt: "p", in_seconds: 60 }), textTurn("没建成，稍后再试")], { agent: { schedule: port } });
    await echo.start();
    jest.useFakeTimers();
    const run = echo.agent.prompt("提醒我");
    await reached;
    expect(SCHEDULE_PORT_TIMEOUT_MS).toBe(30_000);
    jest.advanceTimersByTime(SCHEDULE_PORT_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(echo.agent.state.status).not.toBe("idle");
    jest.advanceTimersByTime(1);
    jest.useRealTimers();
    expect((await run).outcome.kind).toBe("completed");
    const result = echo.agent.state.messages.find((m) => m.role === "toolResult" && m.toolName === "schedule_create")!;
    expect(textOf(result)).toContain("did not answer within 30 seconds");
  });
});
