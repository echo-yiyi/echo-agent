// 定时任务端口（2026-12-23，docs/decisions/implemented/2026-12-23-schedule-port.md）：使用方把自己的调度系统接在四个工具后面。
//
// 这里的 `FakeScheduler` 演的是外部调度系统：自己存、自己触发，只守 `AgentSchedulePort` 头注的五条。

import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, type CreateEchoOptions, type Echo } from "../src/create-echo.ts";
import { userMessage, type AgentMessage } from "../src/messages.ts";
import type { Decision } from "../src/observability/decision.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { createProvider } from "../src/provider/models.ts";
import type { Provider } from "../src/provider/types.ts";
import { externalSchedule } from "../src/schedule/backend.ts";
import { FakeClock, systemClock } from "../src/schedule/clock.ts";
import { processTimeZone } from "../src/schedule/cron.ts";
import { scheduleDelivery } from "../src/schedule/delivery.ts";
import { createAgentSchedule, listSchedules, type ScheduleProbe } from "../src/schedule/harness.ts";
import type { ScheduleFact } from "../src/schedule/observe.ts";
import type { AgentSchedulePort, ScheduleCall, ScheduleListing } from "../src/schedule/port.ts";
import { makeScheduleTools } from "../src/schedule/tools.ts";
import type { Schedule } from "../src/schedule/types.ts";
import { openSessionIngress } from "../src/session/ingress.ts";
import { SessionService, setSessionStatus } from "../src/session/service.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { InMemoryStateLock } from "../src/storage/lock.ts";
import { scriptedDialect, textTurn, toolTurn } from "../src/testing.ts";

type ScriptedTurn = ReturnType<typeof textTurn>;

const temps: string[] = [];
const running: Echo[] = [];
afterEach(async () => {
  for (const echo of running.splice(0)) await echo.stop().catch(() => {});
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

class FakeScheduler implements AgentSchedulePort {
  readonly calls: string[] = [];
  readonly jobs: { sessionId: string; schedule: Schedule }[] = [];

  async create(schedule: Schedule, call: ScheduleCall): Promise<void> {
    this.calls.push(`create@${call.sessionId}`);
    // 真的外部系统存的是 JSON：这里也过一遍，验「整个 Schedule 是纯 JSON、原样传回就能投」
    this.jobs.push({ sessionId: call.sessionId, schedule: JSON.parse(JSON.stringify(schedule)) as Schedule });
  }
  async update(schedule: Schedule, call: ScheduleCall): Promise<boolean> {
    this.calls.push(`update@${call.sessionId}`);
    const job = this.jobs.find((j) => j.sessionId === call.sessionId && j.schedule.id === schedule.id);
    if (job === undefined) return false;
    job.schedule = JSON.parse(JSON.stringify(schedule)) as Schedule;
    return true;
  }
  async list(call: ScheduleCall): Promise<readonly ScheduleListing[]> {
    this.calls.push(`list@${call.sessionId}`);
    return this.jobs.filter((j) => j.sessionId === call.sessionId).map(({ schedule }) => ({ schedule }));
  }
  async cancel(id: string, call: ScheduleCall): Promise<boolean> {
    this.calls.push(`cancel@${call.sessionId}`);
    const i = this.jobs.findIndex((j) => j.sessionId === call.sessionId && j.schedule.id === id);
    if (i === -1) return false;
    this.jobs.splice(i, 1);
    return true;
  }
}

function scripted(turns: ScriptedTurn[]): Provider {
  return createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(scriptedDialect(turns)),
  });
}

async function open(turns: ScriptedTurn[], opts: Partial<CreateEchoOptions>): Promise<Echo> {
  const echo = await createEcho({ provider: scripted(turns), allowNetwork: false, withoutMemory: true, extensionDirs: [], ...opts });
  running.push(echo);
  return echo;
}

/** 这几个都是延迟工具：模型先经 tool_search 取过，下一轮才能调。 */
const load = (id: string): ScriptedTurn => toolTurn(id, "tool_search", { names: ["schedule_create", "schedule_update", "schedule_list", "schedule_cancel"] });

const fired = (echo: Echo): AgentMessage[] => echo.agent.state.messages.filter((m) => m.role === "environment" && m.source === "schedule");

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等超时：${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** 直接拿四个工具：不经模型，断言工具怎么对待后端。 */
function toolsOn(port: AgentSchedulePort, probe: ScheduleProbe = { clock: systemClock }) {
  const [create, update, list, cancel] = makeScheduleTools(externalSchedule(port, { sessionId: () => "s-1", probe }));
  const ctx = { runId: "r1", turnId: "t1", toolCallId: "c1", workspace: "/", sessionId: null, iteration: 0 };
  return { create: create!, update: update!, list: list!, cancel: cancel!, ctx };
}

test("传了端口：工具都走它、带会话 id；agent 里没有定时器，到点什么都不投，也不写 schedules.json", async () => {
  const scheduler = new FakeScheduler();
  const store = new InMemoryDir();
  const clock = new FakeClock(Date.now());
  const echo = await open([load("t0"), toolTurn("t1", "schedule_create", { prompt: "检查 CI", every_seconds: 60 }), toolTurn("t2", "schedule_list", {}), textTurn("排好了")], {
    sessionId: "s-port",
    store,
    lock: new InMemoryStateLock(),
    clock,
    agent: { schedule: scheduler },
  });
  await echo.start();
  await echo.agent.prompt("每分钟看一下 CI");
  expect(scheduler.calls).toEqual(["create@s-port", "list@s-port"]);
  expect(scheduler.jobs[0]!.schedule).toMatchObject({ kind: "every", everyMs: 60_000, prompt: "检查 CI" });

  clock.advance(10 * 60_000);
  await new Promise((r) => setTimeout(r, 50));
  expect(await store.read("schedules.json")).toBeNull();
  expect((await store.list("inbox/")).filter((p) => !p.includes("ack"))).toEqual([]);
  expect(fired(echo)).toEqual([]);
});

/** 建任务 → 会话退出 → 外部到点投两次 → 会话重新打开。`custom` 不给就用本地会话目录。 */
async function wholeWay(custom?: InMemoryDir): Promise<void> {
  const scheduler = new FakeScheduler();
  const sessionId = "s-e2e";
  const root = await mkdtemp(join(tmpdir(), "echo-schedule-port-"));
  temps.push(root);
  const place = (): Partial<CreateEchoOptions> =>
    custom === undefined ? { sessionsRoot: root, sessionId } : { store: custom, lock: new InMemoryStateLock(), sessionId };

  const first = await open([load("t0"), toolTurn("t1", "schedule_create", { prompt: "看 PR", cron: "0 9 * * *" }), textTurn("排好了")], { ...place(), agent: { schedule: scheduler } });
  await first.start();
  await first.agent.prompt("每天 9 点看 PR");
  await first.stop();
  if (custom === undefined) expect(existsSync(join(root, sessionId, "schedules.json"))).toBe(false);

  // 外部系统到点：会话没在跑，投进去就落盘；重复触发合并成一条
  const { schedule } = scheduler.jobs[0]!;
  expect(schedule).toMatchObject({ kind: "cron", timeZone: processTimeZone() });
  const ingress = await openSessionIngress(custom === undefined ? { sessionsRoot: root, sessionId } : { store: custom, sessionId });
  expect(await ingress.deliverDurable(scheduleDelivery(schedule))).toMatchObject({ kind: "accepted", deduplicated: false });
  expect(await ingress.deliverDurable(scheduleDelivery(schedule))).toMatchObject({ kind: "accepted", deduplicated: true });

  const second = await open([textTurn("PR 看完了"), textTurn("不该有第二轮")], { ...place(), agent: { schedule: scheduler } });
  await second.start();
  await until(() => !second.agent.hasPendingWork && fired(second).length > 0, "到点的消息没被处理");
  expect(fired(second)).toHaveLength(1);
  expect(fired(second)[0]).toMatchObject({ ref: schedule.id });
  const text = JSON.stringify(second.agent.state.messages);
  expect(text).toContain("看 PR");
  expect(text).toContain("PR 看完了");
  expect(text).not.toContain("不该有第二轮");
}

test("走完整条路：模型建任务 → 会话退出 → 外部到点投两次 → 会话重新打开，模型只处理一次", () => wholeWay(), 30_000);
test("走完整条路，会话放在自定义 store 里：同上", () => wholeWay(new InMemoryDir()), 30_000);

test("openSessionIngress 的 store：里面没有这段会话、会话关了、与 sessionsRoot 同时给，打开就抛；打开之后关的拒成 runtime-disposed", async () => {
  await expect(openSessionIngress({ store: new InMemoryDir(), sessionId: "s-none" })).rejects.toThrow("没有会话 s-none");
  await expect(openSessionIngress({ store: new InMemoryDir(), sessionsRoot: "/tmp", sessionId: "s-none" })).rejects.toThrow("只能给一个");

  const store = new InMemoryDir();
  const svc = new SessionService(store);
  await svc.createOrResume("s-1", { workspace: "/", product: "p" });
  await svc.append("s-1", [{ kind: "message", message: userMessage("开场") }]);
  await svc.settle();
  const inbox = await openSessionIngress({ store, sessionId: "s-1" });
  await setSessionStatus(store, "s-1", "closed");
  await expect(openSessionIngress({ store, sessionId: "s-1" })).rejects.toThrow("会话 s-1 已经关了");
  expect(await inbox.deliverDurable({ message: userMessage("晚了"), dedupeKey: "k" })).toEqual({ kind: "rejected", reason: "runtime-disposed", errorDigest: "session-closed" });
});

test("端口建不了：工具返回错误、文字原样，不记 schedule.created；建成与取消各记一次、挂在那次调用上", async () => {
  const facts: ScheduleFact[] = [];
  const probe: ScheduleProbe = { clock: systemClock, observe: { offer: (f) => void facts.push(f) } as NonNullable<ScheduleProbe["observe"]> };
  const scheduler = new FakeScheduler();
  const broken: AgentSchedulePort = { create: async () => Promise.reject(new Error("quota exceeded")), update: async () => Promise.reject(new Error("read-only")), list: async () => Promise.reject(new Error("unreachable")), cancel: async () => Promise.reject(new Error("unreachable")) };

  const bad = toolsOn(broken, probe);
  expect(await bad.create.execute({ prompt: "p", every_seconds: 60 }, bad.ctx)).toMatchObject({ isError: true, content: "quota exceeded" });
  expect(await bad.list.execute({}, bad.ctx)).toMatchObject({ isError: true, content: "unreachable" });
  expect(await bad.cancel.execute({ id: "x" }, bad.ctx)).toMatchObject({ isError: true, content: "unreachable" });
  expect(facts).toEqual([]);

  const good = toolsOn(scheduler, probe);
  expect((await good.create.execute({ prompt: "p", every_seconds: 60 }, good.ctx)).isError).toBe(false);
  const { id } = scheduler.jobs[0]!.schedule;
  expect((await good.cancel.execute({ id }, good.ctx)).isError).toBe(false);
  expect((await good.cancel.execute({ id }, good.ctx)).content).toBe(`No schedule '${id}'`);
  expect(facts.map((f) => (f.kind === "decision" ? "decision" : `${f.kind}:${f.id}:${f.toolCallId}`))).toEqual([`created:${id}:c1`, `cancelled:${id}:c1`]);
});

test("不合法的任务在调端口之前就拒，拒绝的决定照记：坏 cron、间隔过短、时刻已过、空 prompt、触发方式不止一种", async () => {
  const refused: Decision[] = [];
  const probe: ScheduleProbe = {
    clock: systemClock,
    observe: { offer: (f: ScheduleFact) => void (f.kind === "decision" && refused.push(f.decision)) } as NonNullable<ScheduleProbe["observe"]>,
  };
  const scheduler = new FakeScheduler();
  const { create, ctx } = toolsOn(scheduler, probe);
  for (const params of [
    { prompt: "p", cron: "nope" },
    { prompt: "p", every_seconds: 5 },
    { prompt: "p", at: "2020-01-01T00:00:00Z" },
    { prompt: " ", every_seconds: 60 },
    { prompt: "p", every_seconds: 60, cron: "* * * * *" },
  ]) {
    expect((await create.execute(params, ctx)).isError).toBe(true);
  }
  expect(scheduler.calls).toEqual([]);
  expect(refused.map((d) => d.reason)).toEqual(["bad_cron", "interval_too_short", "in_past", "empty_prompt", "bad_trigger"]);
});

test("schedule_update 走端口：先列出旧的那条、并好校验好，再整条交过去；只改 prompt 时 createdAt 不变，换触发方式时是此刻；没给的项保持原样", async () => {
  const facts: ScheduleFact[] = [];
  const clock = new FakeClock(Date.parse("2026-08-05T09:00:00Z"));
  const probe: ScheduleProbe = { clock, observe: { offer: (f) => void facts.push(f) } as NonNullable<ScheduleProbe["observe"]> };
  const scheduler = new FakeScheduler();
  const { create, update, ctx } = toolsOn(scheduler, probe);
  await create.execute({ prompt: "日报", cron: "0 9 * * *" }, ctx);
  const first = scheduler.jobs[0]!.schedule;
  scheduler.calls.length = 0;

  clock.advance(60_000);
  const words = await update.execute({ id: first.id, prompt: "周报" }, ctx);
  expect(scheduler.calls).toEqual(["list@s-1", "update@s-1"]);
  expect(scheduler.jobs[0]!.schedule).toEqual({ ...first, prompt: "周报" });
  expect(words.content).toBe(`Updated schedule ${first.id}: cron '0 9 * * *' (local time).`); // 端口没说下次什么时候响，就不说

  const time = await update.execute({ id: first.id, every_seconds: 3600 }, ctx);
  expect(scheduler.jobs[0]!.schedule).toEqual({ id: first.id, prompt: "周报", createdAt: clock.now(), kind: "every", everyMs: 3_600_000 });
  expect(time.content).toStartWith(`Updated schedule ${first.id}: every 3600s; next fire `);
  expect(facts.map((f) => (f.kind === "decision" ? "decision" : `${f.kind}:${f.id}:${f.toolCallId}`))).toEqual([`created:${first.id}:c1`, `updated:${first.id}:c1`, `updated:${first.id}:c1`]);
});

test("schedule_update 改不了：没有这一条、列出来之后刚没了、端口报错、用户中止——各说各的，端口报错的文字原样", async () => {
  const s: Schedule = { id: "a", prompt: "p", createdAt: 0, kind: "every", everyMs: 60_000 };
  const base: AgentSchedulePort = { create: async () => {}, update: async () => true, list: async () => [{ schedule: s }], cancel: async () => false };
  const run = async (port: Partial<AgentSchedulePort>, id = "a", signal?: AbortSignal) => {
    const { update, ctx } = toolsOn({ ...base, ...port });
    return await update.execute({ id, prompt: "新的" }, { ...ctx, ...(signal === undefined ? {} : { signal }) });
  };
  let asked = 0;
  expect(await run({ update: async () => (asked++, true) }, "nope")).toMatchObject({ isError: true, content: "No schedule 'nope'" });
  expect(asked).toBe(0); // 列表里没有就不去改
  expect(await run({ update: async () => false })).toMatchObject({ isError: true, content: "No schedule 'a'" });
  expect(await run({ update: async () => Promise.reject(new Error("read-only")) })).toMatchObject({ isError: true, content: "read-only" });
  const stop = new AbortController();
  const pending = run({ update: () => (stop.abort(), new Promise<never>(() => {})) }, "a", stop.signal);
  expect((await pending).content).toContain("may already have been changed");
}, 5_000);

test("列表只写端口给了的项：没给状态与时刻就不出现，不猜；别的时区写时区名", async () => {
  const at = Date.parse("2026-08-06T13:00:00Z");
  const zone = processTimeZone() === "Asia/Tokyo" ? "Asia/Shanghai" : "Asia/Tokyo";
  const cron: Schedule = { id: "a", prompt: "日报", createdAt: 0, kind: "cron", cron: "0 9 * * *", timeZone: zone };
  const every: Schedule = { id: "b", prompt: "巡检", createdAt: 0, kind: "every", everyMs: 60_000 };
  const { list, ctx } = toolsOn({ create: async () => {}, update: async () => false, cancel: async () => false, list: async () => [{ schedule: cron }, { schedule: every, nextFireAt: at }] });
  const r = await list.execute({}, ctx);
  const [, first, second] = r.content.split("\n"); // 第一行是现在几点
  expect(first).toBe(`- a [cron '0 9 * * *' (${zone})]: 日报`);
  expect(second).toStartWith("- b [every 60s] next 2026-08-06T");
  expect((r.metadata as { schedules: unknown[] }).schedules).toEqual([
    { id: "a", kind: "cron", rule: "0 9 * * *", prompt: "日报", timeZone: zone },
    { id: "b", kind: "every", rule: "60", prompt: "巡检", nextFireAt: at },
  ]);
});

test("端口不回话、也不理中止信号：用户中止后工具当场返回，并说结果不明", async () => {
  const never = new Promise<never>(() => {});
  const { create, ctx } = toolsOn({ create: () => never, update: () => never, list: () => never, cancel: () => never });
  const stop = new AbortController();
  const pending = create.execute({ prompt: "p", every_seconds: 60 }, { ...ctx, signal: stop.signal });
  stop.abort();
  const r = await pending;
  expect(r.isError).toBe(true);
  expect(r.content).toContain("may still have been created");
}, 5_000);

test("cron 按条目上的时区算，不看进程设的是哪个：上海与纽约两个进程算出同样的时刻，且等于纽约进程按本地时区算的", async () => {
  const run = async (TZ: string): Promise<{ named: (number | null)[]; process: (number | null)[] }> => {
    const child = Bun.spawn(["bun", join(import.meta.dir, "fixtures/cron-zone.ts")], { env: { ...process.env, TZ }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    return JSON.parse(out) as { named: (number | null)[]; process: (number | null)[] };
  };
  const [shanghai, newYork] = await Promise.all([run("Asia/Shanghai"), run("America/New_York")]);
  expect(shanghai.named).toEqual(newYork.process);
  expect(newYork.named).toEqual(newYork.process);
  expect(shanghai.process).not.toEqual(newYork.process); // 进程时区确实不同，上面两条才算数
}, 30_000);

test("盘上没有时区的旧 cron 条目：读入时补成进程的时区；时区认不出的丢弃并报告", async () => {
  const dir = new InMemoryDir();
  await dir.write(
    "schedules.json",
    JSON.stringify([
      { schedule: { id: "old", kind: "cron", cron: "0 9 * * *", prompt: "p", createdAt: 0 }, lastFiredAt: null },
      { schedule: { id: "bad", kind: "cron", cron: "0 9 * * *", timeZone: "Mars/Base", prompt: "p", createdAt: 0 }, lastFiredAt: null },
    ]),
  );
  const ctx = createAgentSchedule(dir);
  const reports: string[] = [];
  ctx.report = (d) => void reports.push(d.message);
  expect((await listSchedules(ctx)).map((e) => e.schedule)).toEqual([{ id: "old", kind: "cron", cron: "0 9 * * *", prompt: "p", createdAt: 0, timeZone: processTimeZone() }]);
  expect(reports.join("\n")).toContain("'bad'");
});
