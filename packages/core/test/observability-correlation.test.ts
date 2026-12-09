// correlation 按 trace / span / link 填上（docs/decisions/implemented/2026-12-08-correlation-one-home.md §6）。
// 走真实的 createEcho → send → 观测文档 → reader，每个场景读回这个会话里的**全部** run，逐本账验 span 树不变量
// （fixtures/span-tree.ts）：traceId = runId、span 成对、parentSpanId 与事件所在的 span 都在同一 trace 里出现过。
// 场景：工具调用 + 等人审批（批准 / 拒绝）+ 找不到的工具、前台与后台子 agent、手动压缩、热部署、记忆提取。
// 外加：派生 run 的 run.accepted 链回触发者；「由谁引起」不双写进 attributes；反证——树被改坏，判据会红。

import { test, expect, afterEach } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentOf, createEcho, type Echo } from "../src/create-echo.ts";
import { createProvider } from "../src/provider/models.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { scriptedDialect, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import { toolOk, type ModelTool } from "../src/tools/types.ts";
import type { Provider } from "../src/provider/types.ts";
import type { PermissionPolicy } from "../src/permission/types.ts";
import type { ObservationEnvelope, RunObservationHeader } from "../src/observability/types.ts";
import { EXTENSION_RELOAD_NAME } from "../src/extension/reload-tool.ts";
import { SUBAGENT_NAME } from "../src/subagent/tool.ts";
import { FakeClock } from "../src/schedule/clock.ts";
import { loopFactDescriptor, type LoopFact, type LoopFactBody } from "../src/loop/observe.ts";
import { factSinkToThread } from "../src/observability/fact-sink.ts";
import { freezeSinkIdentity, ingestFact, ingestFactFailure } from "../src/observability/thread-host.ts";
import { InMemoryCanonicalObservationStore } from "../src/observability/store.ts";
import { ObservationSequencer } from "../src/observability/sequencer.ts";
import { spanTreeViolations } from "./fixtures/span-tree.ts";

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

const ping = (ran: { n: number }): ModelTool => ({
  kind: "model",
  name: "ping",
  label: "ping",
  description: "回一个 pong",
  parameters: { type: "object", properties: {} },
  execute: async () => (ran.n++, toolOk("pong")),
});

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "echo-obs-correlation-"));
  temps.push(dir);
  return dir;
}

async function echoWith(opts: {
  turns: ScriptedTurn[];
  tools?: ModelTool[];
  permission?: PermissionPolicy;
  extensionDirs?: string[];
  withMemory?: boolean;
}): Promise<Echo> {
  const stateDir = join(await tmp(), "state");
  const echo = await createEcho({
    provider: scripted(opts.turns),
    allowNetwork: false,
    stateDir,
    extensionDirs: opts.extensionDirs ?? [],
    withoutMemory: opts.withMemory !== true,
    agent: { tools: opts.tools ?? [], ...(opts.permission === undefined ? {} : { permission: opts.permission }) },
  });
  running.push(echo);
  await echo.start();
  return echo;
}

async function headers(echo: Echo): Promise<readonly RunObservationHeader[]> {
  return (await echo.observations.listRuns({ limit: 50 })).items;
}

async function recordsOf(echo: Echo, runId: string): Promise<readonly ObservationEnvelope[]> {
  const lookup = await echo.observations.getRun(runId);
  if (lookup.kind !== "found") throw new Error(`run 没读回来：${lookup.kind}`);
  return lookup.observation.records;
}

/** 等一个条件成立（自主起的 run，`send()` 返回时它还没开始）。 */
async function waitFor(check: () => Promise<boolean>, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`等了 ${ms}ms 还没等到：${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * 这个会话里每个已封口的 run 都满足 span 树不变量；返回各 run 的记录供场景再看具体的边。
 * 违例按 run 收齐了一起断言，红的时候一眼看到是哪本账、哪条记录。
 */
async function everyRunHolds(echo: Echo): Promise<Map<string, readonly ObservationEnvelope[]>> {
  await echo.observations.flush();
  const byRun = new Map<string, readonly ObservationEnvelope[]>();
  const violations: string[] = [];
  for (const h of await headers(echo)) {
    const records = await recordsOf(echo, h.runId);
    byRun.set(h.runId, records);
    for (const v of spanTreeViolations(records)) violations.push(`${h.runId} ${v}`);
  }
  expect(violations).toEqual([]);
  expect(byRun.size).toBeGreaterThan(0);
  return byRun;
}

const spanStart = (records: readonly ObservationEnvelope[], name: string, toolCallId?: string) =>
  records.find((e) => e.kind === "span_start" && e.name === name && (toolCallId === undefined || e.scope.toolCallId === toolCallId));

/** 「由谁引起」只在 correlation.links：决定点与后台任务的增删，attributes 里不再有指向（§6 第 3 条）。 */
function noDoubleWrite(byRun: Map<string, readonly ObservationEnvelope[]>): void {
  for (const records of byRun.values()) {
    for (const e of records) {
      if (e.name !== "decision" && e.name !== "agent.resource.changed") continue;
      expect([e.name, e.attributes.toolCallId, e.attributes.triggeredBy]).toEqual([e.name, undefined, undefined]);
    }
  }
}

test("工具调用：批准的那次 permission.wait 挂在 turn 下、tool.execute 在它之后开；找不到的工具与人拒绝的调用没有工具 span，它们的决定落在所在的 turn", async () => {
  const ran = { n: 0 };
  const ask: PermissionPolicy = { authorize: () => ({ kind: "ask", reason: "要人看一眼" }), askTimeoutMs: null, responder: "host" };
  const echo = await echoWith({
    turns: [toolTurn("c1", "ping", {}), toolTurn("c2", "nope", {}), toolTurn("c3", "ping", {}), textTurn("ok")],
    tools: [ping(ran)],
    permission: ask,
  });
  // 测试扮演宿主：第一次批准、第二次拒绝
  const answers = ["allow", "deny"] as const;
  echo.agent.subscribeLifecycle((e) => {
    if (e.type !== "permissionRequest") return;
    const decision = answers[Math.min(ran.n === 0 ? 0 : 1, 1)]!;
    void echo.agent.answerPermission({ permissionId: e.permissionId, decision, ...(decision === "deny" ? { reason: "不行" } : {}) });
  });
  const r = await echo.send("go");
  expect(ran.n).toBe(1);

  const byRun = await everyRunHolds(echo);
  const records = byRun.get(r.runId)!;
  // 各层 span 都在：reply → turn → attempt → model.generate；turn → tool.execute / permission.wait
  const started = new Set(records.filter((e) => e.kind === "span_start").map((e) => e.name));
  for (const name of ["reply.execute", "turn.execute", "attempt.execute", "model.generate", "tool.execute", "permission.wait"]) expect(started.has(name)).toBe(true);

  const turnOf = (callId: string) => records.find((e) => e.scope.toolCallId === callId)!.scope.turnId!;
  // 批准的那次：等审批挂在 turn 下，工具调用的 span 也挂在 turn 下
  const waits = records.filter((e) => e.kind === "span_start" && e.name === "permission.wait");
  expect(waits.map((e) => [e.scope.toolCallId, e.correlation.parentSpanId])).toEqual([["c1", turnOf("c1")], ["c3", turnOf("c3")]]);
  const tool = spanStart(records, "tool.execute", "c1")!;
  expect(tool.correlation.parentSpanId).toBe(turnOf("c1"));
  // 执行开始之后落在这次调用上的记录挂在它的 span 下
  const insideTool = records.filter((e) => e.scope.toolCallId === "c1" && e.seq > tool.seq && e.kind !== "span_start" && e.kind !== "span_end");
  for (const e of insideTool) expect([e.name, e.correlation.spanId]).toEqual([e.name, tool.correlation.spanId]);
  // 没开始执行的两次：没有工具 span，它们的决定落在所在的 turn
  expect(spanStart(records, "tool.execute", "c2")).toBeUndefined();
  expect(spanStart(records, "tool.execute", "c3")).toBeUndefined();
  const blocked = records.filter((e) => e.name === "decision" && (e.scope.toolCallId === "c2" || e.scope.toolCallId === "c3"));
  expect(blocked.map((e) => [e.attributes.point, e.scope.toolCallId, e.correlation.spanId])).toEqual([
    ["tool.lookup", "c2", turnOf("c2")],
    ["tool.permission", "c3", turnOf("c3")],
  ]);
  noDoubleWrite(byRun);

  // 反证：判据会红。去掉一种 span 的 parent、或把被拦的调用的决定挂回从没开过的工具 span，都要报出来
  const toolSpanOfC2 = `${turnOf("c2")}:c2`;
  const orphanParent = records.map((e) => (e === tool ? { ...e, correlation: { ...e.correlation, parentSpanId: undefined } } : e));
  expect(spanTreeViolations(orphanParent).length).toBeGreaterThan(0);
  const orphanEvent = records.map((e) => (e === blocked[0] ? { ...e, correlation: { ...e.correlation, spanId: toolSpanOfC2 } } : e));
  expect(spanTreeViolations(orphanEvent)).toEqual([`#${blocked[0]!.seq} decision 所在的 span ${toolSpanOfC2} 不在这个 trace 里`]);
});

test("子 agent：前台与后台各是自己的 trace，run.accepted 的 link 指回父 run 里派出它的那次 tool.execute；后台任务的增删也链到那次调用", async () => {
  const echo = await echoWith({
    turns: [
      toolTurn("s1", SUBAGENT_NAME, { prompt: "前台看一眼", mode: "fresh", system: "你是帮手", tools: [] }),
      textTurn("前台做完了"),
      toolTurn("s2", SUBAGENT_NAME, { prompt: "后台去查", mode: "fresh", system: "你是帮手", tools: [], background: true }),
      // 父的下一轮与后台子 agent 的第一轮谁先拿脚本不定：都是同样的文本，谁拿都一样
      textTurn("好"),
      textTurn("好"),
      textTurn("好"),
      textTurn("好"),
    ],
  });
  const r = await echo.send("派活");
  await waitFor(async () => (await headers(echo)).filter((h) => h.source.kind === "subagent" && h.status !== "running").length === 2, "两个子 agent 都封口");

  const byRun = await everyRunHolds(echo);
  const parent = byRun.get(r.runId)!;
  const subs = (await headers(echo)).filter((h) => h.source.kind === "subagent");
  expect(subs).toHaveLength(2);
  for (const h of subs) {
    const callId = h.source.kind === "subagent" ? h.source.parentToolCallId : "";
    const toolSpan = spanStart(parent, "tool.execute", callId)!.correlation.spanId;
    expect(typeof toolSpan).toBe("string");
    const accepted = byRun.get(h.runId)!.find((e) => e.name === "run.accepted")!;
    expect([accepted.correlation.traceId, accepted.correlation.links]).toEqual([h.runId, [{ traceId: r.runId, spanId: toolSpan }]]);
  }
  noDoubleWrite(byRun);
});

test("手动压缩：派生 run 里 context.compact 挂在 run 下；run 头没有 triggeredBy，run.accepted 也就没有 link", async () => {
  const echo = await echoWith({ turns: [textTurn("hi")] });
  await echo.send("hello");
  const before = new Set((await headers(echo)).map((h) => h.runId));
  expect((await agentOf(echo).compact()).kind).toBe("done");

  const byRun = await everyRunHolds(echo);
  const derived = [...byRun.keys()].filter((id) => !before.has(id));
  expect(derived).toHaveLength(1);
  const records = byRun.get(derived[0]!)!;
  expect(spanStart(records, "context.compact")?.correlation.parentSpanId).toBe(derived[0]);
  expect(records.find((e) => e.name === "run.accepted")?.correlation.links).toBeUndefined();
});

test("热部署：独占时间的那个 run 的 run.accepted 链回登记它的 run", async () => {
  const dir = join(await tmp(), "extensions");
  await mkdir(dir);
  const echo = await echoWith({ turns: [toolTurn("c1", EXTENSION_RELOAD_NAME, {}), textTurn("scheduled"), textTurn("saw the report")], extensionDirs: [dir] });
  const r1 = await echo.send("重载一下");
  await waitFor(async () => (await headers(echo)).some((h) => h.source.kind === "inbox" && h.status !== "running"), "收件起的那个 run 封口");

  const byRun = await everyRunHolds(echo);
  const reload = (await headers(echo)).find((h) => h.source.kind === "user" && h.source.trigger === "reload")!;
  expect(byRun.get(reload.runId)!.find((e) => e.name === "run.accepted")?.correlation.links).toEqual([{ traceId: r1.runId }]);
  noDoubleWrite(byRun);
});

test("记忆提取：提取 run 的 run.accepted 链回触发它的那个前台 run", async () => {
  const echo = await echoWith({
    withMemory: true,
    // 前台三轮各取一条，攒满三轮之后提取取后两条（2026-11-03 起提取攒满三轮才跑）
    turns: [
      textTurn("好"),
      textTurn("好"),
      textTurn("好，记住了"),
      toolTurn("m1", "memory", { command: "create", path: "user/memory/obs-pref.md", file_text: "---\ndescription: 观测判据用的一条\n---\n\n内容" }),
      textTurn("记下了"),
    ],
  });
  const users = [await echo.send("第一句：我们的测试一律用 bun 跑"), await echo.send("第二句：提交信息一律写中文"), await echo.send("以后回答简短一点")];
  await waitFor(async () => (await headers(echo)).some((h) => h.source.kind === "extract" && h.status !== "running"), "提取 run 封口");

  const byRun = await everyRunHolds(echo);
  const extract = (await headers(echo)).find((h) => h.source.kind === "extract")!;
  const parentRunId = extract.source.kind === "extract" ? extract.source.parentRunId : "";
  expect(users.map((u) => u.runId)).toContain(parentRunId);
  expect(byRun.get(extract.runId)!.find((e) => e.name === "run.accepted")?.correlation.links).toEqual([{ traceId: parentRunId }]);
  noDoubleWrite(byRun);
});


/**
 * run 没来得及自己关层就抛了，Agent 在收尾节点补发缺的那几拍（`Agent` 的失败收尾）：补的 `model.generate` 可能没有 attempt
 * （还没开过），甚至没有 turn。它仍要挂在开着的那一层下，不能拿 turn / run 自己的 id 当 span id。
 * 端到端难以稳定地造出「循环外抛」，这里把补发的那串事实原样交给真的 Sequencer（探针两半直连，同 projection 测试）。
 */
test("Agent 补发的生成 span：没开过 attempt 时挂在开着的 turn 下，turn 也没开就挂在 run 下，span 树照样成立", async () => {
  const runId = "run:t";
  const failure = { role: "assistant", content: [], stopReason: "error", usage: null, at: 1 };
  const at = (n: number, body: { kind: LoopFactBody["kind"] } & Record<string, unknown>, turnId?: string): LoopFact =>
    ({ runId, ...(turnId === undefined ? {} : { turnId }), ...body, at: 1_000 + n }) as unknown as LoopFact;
  const cases: Record<string, LoopFact[]> = {
    "开着 turn、没开 attempt": [
      at(1, { kind: "reply_started", replyId: `${runId}/1`, source: "prompt" }),
      at(2, { kind: "turn_started", turnId: `${runId}/1#1`, replyId: `${runId}/1`, cause: "input", tools: [], inputs: [] }, `${runId}/1#1`),
      at(3, { kind: "generation_started" }, `${runId}/1#1`),
      at(4, { kind: "message_committed", message: failure }, `${runId}/1#1`),
      at(5, { kind: "turn_ended", turnId: `${runId}/1#1`, result: { kind: "failed", error: { source: "internal", code: "internal", retryable: false, message: "x" } }, toolResultCount: 0 }, `${runId}/1#1`),
      at(6, { kind: "reply_ended", replyId: `${runId}/1`, outcome: { kind: "error" }, hasFinal: false, turns: 1 }),
    ],
    "只开着 reply": [
      at(1, { kind: "reply_started", replyId: `${runId}/1`, source: "prompt" }),
      at(2, { kind: "generation_started" }),
      at(3, { kind: "message_committed", message: failure }),
      at(4, { kind: "reply_ended", replyId: `${runId}/1`, outcome: { kind: "error" }, hasFinal: false, turns: 0 }),
    ],
  };
  for (const [what, facts] of Object.entries(cases)) {
    const clock = new FakeClock(0);
    const seq = new ObservationSequencer({ runtimeId: "rt", runtimeGeneration: "g", capturePolicy: "metadata", store: new InMemoryCanonicalObservationStore(), clock });
    await seq.appendBoundary({
      lane: "boundary",
      occurredAt: 1_000,
      kind: "event",
      name: "run.accepted",
      scope: { runtimeId: "rt", runId },
      correlation: {},
      generation: { runtime: "g" },
      owner: { status: "not-applicable" },
      instrumentation: { name: "t", version: "1" },
      attributes: {},
      body: { header: { runId, source: { kind: "user" }, runtimeId: "rt", agentId: "a", agentInstanceId: "a#1", sessionId: "main", runtimeGeneration: "g", capturePolicy: "metadata", acceptedAt: 1_000 } },
    } as never);
    const ctx = { runtimeId: "rt", runtimeGeneration: "g", sink: freezeSinkIdentity({ status: "not-applicable" }, loopFactDescriptor.instrumentation) };
    const sink = factSinkToThread(loopFactDescriptor, {
      capturePolicy: "metadata",
      now: () => 0,
      handoff: { fact: (_at, scope, projection) => ingestFact(seq, ctx, { scope, projection }), failed: (_at, r) => ingestFactFailure(seq, r) },
    });
    for (const f of facts) sink.offer(f);
    clock.advance(1_000);
    await seq.idle();
    const records = seq.committedRecords();
    const generate = records.filter((e) => e.name === "model.generate");
    expect([what, generate.map((e) => e.kind)]).toEqual([what, ["span_start", "span_end"]]);
    expect([what, spanTreeViolations(records)]).toEqual([what, []]);
  }
});
