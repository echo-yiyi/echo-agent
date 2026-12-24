// 因果：链回去（白盒化 §6，2026-12-02）。每条链一个测试，从派生出来的那条记录走回引起它的那一个：
//   ① 工具里改的任务清单 / 定时登记 / 记忆写入 → 那次工具调用（scope.toolCallId）；
//   ② 命令派生的 run（热部署、手动压缩）→ run 头 source 的 trigger / triggeredBy；
//   ③ 收件 run → 它消费的那几条收件记录（source.recordIds ↔ inbox.accepted）；
//   ④ 后台子 agent → run 头的 backgroundId，与 agent.resource.changed 链回起它的那次调用；子 agent 怎么派的（mode 等）；
//   ⑤ 跨会话发送 → 接收方的 inbox.accepted（session.send 放行带 ref / recordId）；
//   ⑥ 定时投递 → 那条收件记录（schedule.delivered 带 recordId）。

import { test, expect, afterEach } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentOf, createEcho, type Echo } from "../src/create-echo.ts";
import { openObservationReader } from "../src/index.ts";
import { createProvider } from "../src/provider/models.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { scriptedDialect, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import type { Provider } from "../src/provider/types.ts";
import type { ObservationEnvelope, RunObservationHeader } from "../src/observability/types.ts";
import { factSinkToThread, type ObservationFactProjection } from "../src/observability/fact-sink.ts";
import type { Decision } from "../src/observability/decision.ts";
import { environmentMessage } from "../src/messages.ts";
import { EXTENSION_RELOAD_NAME } from "../src/extension/reload-tool.ts";
import { SUBAGENT_NAME } from "../src/subagent/tool.ts";
import { createAgentMemories, bindMemoryScopes } from "../src/memory/harness.ts";
import { createMemoryTool } from "../src/memory/tool.ts";
import { memoryFactDescriptor, type MemoryFact } from "../src/memory/observe.ts";
import { memoryScopeTable, type MemoryScopeDef } from "../src/memory/scope.ts";
import { residentMemory } from "../src/memory/types.ts";
import { InMemoryDir } from "../src/memory/in-memory-dir.ts";
import { InMemoryDir as InMemoryStore } from "../src/storage/in-memory-dir.ts";
import { FakeClock } from "../src/schedule/clock.ts";
import { addSchedule, createAgentSchedule, tickSchedule } from "../src/schedule/harness.ts";
import { inProcessSchedule } from "../src/schedule/backend.ts";
import { makeScheduleTools } from "../src/schedule/tools.ts";
import { scheduleFactDescriptor, type ScheduleFact } from "../src/schedule/observe.ts";
import { EchoSessions } from "../src/session/sessions.ts";
import { SessionService } from "../src/session/service.ts";
import { InboxStore } from "../src/inbox/store.ts";
import type { InboxFact } from "../src/inbox/observe.ts";
import { userMessage } from "../src/messages.ts";
import type { StorageDir } from "../src/storage/types.ts";

const temps: string[] = [];
const running: Echo[] = [];
afterEach(async () => {
  for (const e of running.splice(0)) await e.stop().catch(() => {});
  for (const d of temps.splice(0)) await rm(d, { recursive: true, force: true });
});

function scripted(turns: ScriptedTurn[]): Provider {
  return createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(scriptedDialect(turns)),
  });
}

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "echo-obs-causation-"));
  temps.push(dir);
  return dir;
}

async function echoWith(turns: ScriptedTurn[], extensionDirs: string[] = []): Promise<{ echo: Echo; stateDir: string }> {
  const stateDir = join(await tmp(), "state");
  const echo = await createEcho({ provider: scripted(turns), allowNetwork: false, stateDir, extensionDirs, withoutMemory: true });
  running.push(echo);
  await echo.start();
  return { echo, stateDir };
}

/** 等一个条件成立（自主起的 run，`send()` 返回时它还没开始）。 */
async function waitFor(check: () => Promise<boolean>, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`等了 ${ms}ms 还没等到：${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function headers(echo: Echo): Promise<readonly RunObservationHeader[]> {
  return (await echo.observations.listRuns({ limit: 50 })).items;
}

async function recordsOf(echo: Echo, runId: string): Promise<readonly ObservationEnvelope[]> {
  const lookup = await echo.observations.getRun(runId);
  if (lookup.kind !== "found") throw new Error(`run 没读回来：${lookup.kind}`);
  return lookup.observation.records;
}

/** run 之外的活动（新的在前）。 */
async function activityOf(stateDir: string): Promise<readonly ObservationEnvelope[]> {
  const reader = await openObservationReader({ stateRoot: stateDir });
  try {
    return [...(await reader.recentActivity({ limit: 500 }))];
  } finally {
    await reader.close();
  }
}

/** 抓投影：sink 接到真的 descriptor 上，交给观测线程的那份投影收下来。 */
function projections<T>(descriptor: Parameters<typeof factSinkToThread<T>>[0]): { sink: ReturnType<typeof factSinkToThread<T>>; handed: ObservationFactProjection[] } {
  const handed: ObservationFactProjection[] = [];
  const sink = factSinkToThread(descriptor, {
    capturePolicy: "metadata",
    now: () => 1,
    scope: () => ({}),
    handoff: { fact: (_at, _scope, p) => void handed.push(p), failed: () => { throw new Error("不该失败"); } },
  });
  return { sink, handed };
}

test("① 工具里改的任务清单挂在那次工具调用上（scope.toolCallId），走得回同一个 run 里那条 tool.execute", async () => {
  const { echo } = await echoWith([toolTurn("t1", "TaskCreate", { tasks: [{ title: "写测试" }] }), textTurn("ok")]);
  const r = await echo.send("记一下");
  const records = await recordsOf(echo, r.runId);
  const committed = records.find((e) => e.name === "task.state.committed")!;
  expect(committed.scope.toolCallId).toBe("t1");
  // 走回去：同一个 run 里有那次工具调用
  expect(records.some((e) => e.name === "tool.execute" && e.scope.toolCallId === "t1")).toBe(true);
});

test("① 定时工具的登记、改动、取消与建不成、改不成的决定都挂在那次调用上；宿主直接登记的不带", async () => {
  const clock = new FakeClock(Date.UTC(2026, 0, 1, 12, 0, 0));
  const ctx = createAgentSchedule(new InMemoryStore(), { clock });
  const { sink, handed } = projections<ScheduleFact>(scheduleFactDescriptor);
  ctx.observe = sink;
  const tools = makeScheduleTools(inProcessSchedule(ctx));
  const create = tools.find((t) => t.name === "schedule_create")!;
  const update = tools.find((t) => t.name === "schedule_update")!;
  const cancel = tools.find((t) => t.name === "schedule_cancel")!;
  const made = await create.execute({ prompt: "看一眼", every_seconds: 3600 } as never, { toolCallId: "k1" } as never);
  expect(made.isError).toBe(false);
  const id = (made.metadata as { schedule: { id: string } }).schedule.id;
  expect((await update.execute({ id, prompt: "再看一眼" } as never, { toolCallId: "u1" } as never)).isError).toBe(false);
  expect((await update.execute({ id } as never, { toolCallId: "u2" } as never)).isError).toBe(true);
  expect((await cancel.execute({ id } as never, { toolCallId: "k2" } as never)).isError).toBe(false);
  expect((await create.execute({ prompt: "p" } as never, { toolCallId: "k3" } as never)).isError).toBe(true);
  await addSchedule(ctx, { id: "host", kind: "every", everyMs: 3_600_000, prompt: "p", createdAt: clock.now() });

  const created = handed.filter((p) => p.name === "schedule.created");
  expect(created.map((p) => p.scope.toolCallId)).toEqual(["k1", undefined]);
  expect(handed.find((p) => p.name === "schedule.updated")).toMatchObject({ scope: { toolCallId: "u1" }, attributes: { scheduleId: id, scheduleKind: "every" } });
  const unchanged = handed.find((p) => p.name === "decision" && p.attributes.point === "schedule.update")!;
  expect([unchanged.attributes.outcome, unchanged.attributes.reason, unchanged.scope.toolCallId]).toEqual(["reject", "no_change", "u2"]);
  expect(handed.find((p) => p.name === "schedule.cancelled")?.scope.toolCallId).toBe("k2");
  // 决定属于哪次工具调用：只在 scope（2026-12-08，attributes 不再带 toolCallId）
  const refused = handed.find((p) => p.name === "decision" && p.attributes.point === "schedule.add")!;
  expect([refused.attributes.outcome, refused.attributes.reason, refused.scope.toolCallId, refused.attributes.toolCallId]).toEqual(["reject", "bad_trigger", "k3", undefined]);
});

test("① 记忆工具的写入挂在那次调用上：MemoryCaller 按调用带 toolCallId，投影进 scope；宿主直接写不带", async () => {
  const oneLayer: MemoryScopeDef = { name: "project", order: 1, describe: "project", anchor: { kind: "home" }, prefix: "" };
  const memories = createAgentMemories({ memories: [residentMemory("note")] });
  bindMemoryScopes(memories, memoryScopeTable([{ def: oneLayer, dir: new InMemoryDir() }]));
  const { sink, handed } = projections<MemoryFact>(memoryFactDescriptor);
  const tool = createMemoryTool(memories, { observe: sink });
  const r = await tool.execute({ command: "create", path: "project/note.md", file_text: "记下了" }, { toolCallId: "m1" } as never);
  expect(r.isError).toBe(false);
  expect(handed.filter((p) => p.name === "memory.mutation.committed").map((p) => p.scope)).toEqual([{ toolCallId: "m1" }]);
});

test("②③ 模型登记的热部署：那段独占时间的 run 头记 trigger=reload、triggeredBy=登记它的 run；报告投进收件后起的 run 头带消费的 recordIds，对得上 inbox.accepted", async () => {
  const dir = join(await tmp(), "extensions");
  await mkdir(dir);
  const { echo, stateDir } = await echoWith([toolTurn("c1", EXTENSION_RELOAD_NAME, {}), textTurn("scheduled"), textTurn("saw the report")], [dir]);
  const r1 = await echo.send("重载一下");
  await waitFor(async () => (await headers(echo)).some((h) => h.source.kind === "inbox" && h.status !== "running"), "收件起的那个 run 封口");

  const all = await headers(echo);
  const reload = all.find((h) => h.source.kind === "user" && h.source.trigger === "reload")!;
  expect(reload.source).toEqual({ kind: "user", trigger: "reload", triggeredBy: r1.runId });
  // 走回去：triggeredBy 那个 run 里有那次 extension_reload 调用
  expect((await recordsOf(echo, r1.runId)).some((e) => e.name === "tool.execute" && e.attributes.toolName === EXTENSION_RELOAD_NAME)).toBe(true);

  const consumer = all.find((h) => h.source.kind === "inbox")!;
  const source = consumer.source as Extract<RunObservationHeader["source"], { kind: "inbox" }>;
  expect(typeof source.reservationId).toBe("string");
  expect(source.recordIds?.length).toBe(1);
  // 走回去：那条收件记录是热部署的报告（run 之外的活动里的 inbox.accepted）
  await echo.observations.flush();
  const accepted = (await activityOf(stateDir)).find((e) => e.name === "inbox.accepted" && e.attributes.recordId === source.recordIds![0]);
  expect(accepted?.attributes.source).toBe("echo:reload");
});

test("② 手动压缩派生的 run：run 头记 trigger=compact，没有 triggeredBy（宿主直接下的命令）", async () => {
  const { echo } = await echoWith([textTurn("hi")]);
  await echo.send("hello");
  const before = new Set((await headers(echo)).map((h) => h.runId));
  const result = await agentOf(echo).compact();
  expect(result.kind).toBe("done");
  const derived = (await headers(echo)).filter((h) => !before.has(h.runId));
  expect(derived.map((h) => h.source)).toEqual([{ kind: "user", trigger: "compact" }]);
});

test("④ 子 agent 的 run 头说清怎么派的（mode / systemFrom / seedMessages / maxIterations）；后台的带 backgroundId，任务增删的 agent.resource.changed 链回起它的那次调用", async () => {
  const { echo, stateDir } = await echoWith([
    toolTurn("s1", SUBAGENT_NAME, { prompt: "前台看一眼", mode: "fresh", system: "你是帮手", tools: [] }),
    textTurn("前台做完了"),
    toolTurn("s2", SUBAGENT_NAME, { prompt: "后台去查", mode: "fresh", system: "你是帮手", tools: [], background: true, max_iterations: 7 }),
    // 父的下一轮与后台子 agent 的第一轮谁先拿脚本不定：两条都是同样的文本，谁拿都一样
    textTurn("好"),
    textTurn("好"),
    textTurn("好"),
    textTurn("好"),
  ]);
  const r = await echo.send("派活");
  await waitFor(async () => (await headers(echo)).filter((h) => h.source.kind === "subagent" && h.status !== "running").length === 2, "两个子 agent 都封口");

  const subs = (await headers(echo)).filter((h) => h.source.kind === "subagent");
  const fg = subs.find((h) => h.source.kind === "subagent" && !h.source.background)!.source;
  const bg = subs.find((h) => h.source.kind === "subagent" && h.source.background)!.source;
  expect(fg).toEqual({ kind: "subagent", parentRunId: r.runId, parentToolCallId: "s1", background: false, mode: "fresh", maxIterations: 100, seedMessages: 0, systemFrom: "given" });
  expect(bg).toEqual({ kind: "subagent", parentRunId: r.runId, parentToolCallId: "s2", background: true, mode: "fresh", maxIterations: 7, seedMessages: 0, systemFrom: "given", backgroundId: "bg-1" });

  // 走回去：后台任务的增删记录带起它的那次调用与那个 run。增删发生在某个 run 里就随那个 run 落账，否则在活动里——两处一起找
  await echo.observations.flush();
  const everywhere = [...(await activityOf(stateDir))];
  for (const h of await headers(echo)) everywhere.push(...(await recordsOf(echo, h.runId)));
  const changes = everywhere.filter((e) => e.name === "agent.resource.changed" && (e.body as { name?: string } | null)?.name === "bg-1");
  expect(changes.map((c) => c.attributes.action).sort()).toEqual(["added", "removed"]);
  // 子 agent 的 run.accepted 与后台任务的增删都指回父 run 里派出它的那次 tool.execute（span 精确到那次调用）
  const parent = await recordsOf(echo, r.runId);
  const toolSpan = (callId: string) => parent.find((e) => e.name === "tool.execute" && e.kind === "span_start" && e.attributes.toolCallId === callId)!.correlation.spanId;
  // 由谁引起只在 correlation.links（2026-12-08）：ToolCallRef 带了 turnId（2026-12-09），link 精确到那次调用的 span
  // （toEqual 把缺字段与 undefined 当一样，先确认 span id 真有）
  for (const callId of ["s1", "s2"]) expect(typeof toolSpan(callId)).toBe("string");
  for (const c of changes) {
    expect([c.correlation.links, c.attributes.toolCallId, c.attributes.triggeredBy]).toEqual([[{ traceId: r.runId, spanId: toolSpan("s2") }], undefined, undefined]);
  }

  for (const h of subs) {
    const accepted = (await recordsOf(echo, h.runId)).find((e) => e.name === "run.accepted")!;
    const callId = h.source.kind === "subagent" ? h.source.parentToolCallId : "";
    expect(accepted.correlation.links).toEqual([{ traceId: r.runId, spanId: toolSpan(callId) }]);
  }
});

/** 前缀视图：会话目录的上一层是一个 store，每段各占一个子目录（sessions-face.test.ts 同款）。 */
function scoped(base: StorageDir, prefix: string): StorageDir {
  return {
    read: (path) => base.read(prefix + path),
    write: (path, content) => base.write(prefix + path, content),
    remove: (path) => base.remove(prefix + path),
    list: async (sub) => (await base.list(prefix + sub)).map((k) => k.slice(prefix.length)),
  };
}

test("⑤ 跨会话发送：发出去的那次记 session.send 放行，带 ref / recordId、链回那次工具调用；接收方扫盘收下的 inbox.accepted 带同一个 ref 与 recordId", async () => {
  const root = new InMemoryStore();
  const svc = new SessionService(scoped(root, "s-peer/"));
  await svc.createOrResume("s-peer", { workspace: "/repo", product: "echo-agent" });
  await svc.append("s-peer", [{ kind: "message", message: userMessage("开场") }]);
  await svc.settle();
  // 接收方先起来（restore），之后别人写进来的才走扫盘
  const inbox = new InboxStore(scoped(root, "s-peer/"));
  await inbox.restore();
  const facts: InboxFact[] = [];
  inbox.observe = { offer: (f) => void facts.push(f) };
  const decided: Decision[] = [];
  const sessions = new EchoSessions({
    root,
    storeFor: (id) => scoped(root, `${id}/`),
    isAlive: async () => true,
    self: () => ({ sessionId: "s-self", product: "echo-agent", workspace: "/repo", tools: [] }),
    decided: (d) => void decided.push(d),
  });
  const sent = await sessions.send("s-peer", "你那边好了吗", { toolCallId: "c9" });
  expect(sent.kind).toBe("accepted");
  const pass = decided.find((d) => d.point.id === "session.send" && d.outcome === "pass")!;
  expect(pass.links).toEqual({ toolCallId: "c9" });

  // 接收方：扫盘收下
  expect(await inbox.refresh()).toBe(1);
  const accepted = facts.find((f) => f.kind === "accepted")!;
  expect(accepted.kind === "accepted" ? accepted.records[0] : undefined).toMatchObject({ recordId: pass.attrs?.recordId, ref: pass.attrs?.ref });
});

test("⑥ 定时投递：schedule.delivered 带收件记录的 id；Agent 的投递口交回的就是 inbox.accepted 的那个 recordId", async () => {
  // 定时这一侧：deliver 交回什么，delivered 就带什么
  const clock = new FakeClock(Date.UTC(2026, 0, 1, 12, 0, 0));
  const ctx = createAgentSchedule(new InMemoryStore(), { clock });
  const { sink, handed } = projections<ScheduleFact>(scheduleFactDescriptor);
  ctx.observe = sink;
  ctx.deliver = async () => "rec-1";
  await addSchedule(ctx, { id: "s1", kind: "at", at: clock.now() + 1_000, prompt: "p", createdAt: clock.now() });
  clock.advance(1_000);
  await tickSchedule(ctx);
  expect(handed.find((p) => p.name === "schedule.delivered")?.attributes).toMatchObject({ scheduleId: "s1", via: "tick", recordId: "rec-1" });

  // Agent 那一侧：投递口交回的 recordId 与收件账本里那条一致
  const { echo, stateDir } = await echoWith([]);
  const agent = agentOf(echo) as unknown as { schedule: { deliver(m: unknown): Promise<string> } };
  const recordId = await agent.schedule.deliver(environmentMessage("[Schedule fired: s9]\n看一眼", "schedule", "s9"));
  await echo.observations.flush();
  const accepted = (await activityOf(stateDir)).find((e) => e.name === "inbox.accepted" && e.attributes.ref === "s9");
  expect(accepted?.attributes.recordId).toBe(recordId);
});
