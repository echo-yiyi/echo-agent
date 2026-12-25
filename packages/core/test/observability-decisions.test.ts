// 决定点上的观测探针，走真实的 createEcho → send → 观测文档 → reader：
// 工具在执行前被拦下的每一种原因、等人审批的时长、每轮模型能看见的工具、装备变更。
// 这些此前都不在账本里——执行前被拦的调用连 tool.execute 都不发，只能从后面那条 toolResult 的 isError 猜。
// 决定点都记成同一种 `decision` 记录（docs/decisions/implemented/2026-11-30-decision-points-one-record.md）：
// attributes 是点自己的 attrs + point / outcome / reason / by / toolCallId。

import { test, expect, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentOf, createEcho, type Echo } from "../src/create-echo.ts";
import { openObservationReader } from "../src/index.ts";
import { createProvider } from "../src/provider/models.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { FAKE_MODEL, errorTurn, scriptedDialect, scriptedStreamFn, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import { HookRuntime } from "../src/hooks/runtime.ts";
import { defaultConvertToLlm, environmentMessage, userMessage } from "../src/messages.ts";
import { runTurn, type RunDeps } from "../src/loop/run-turn.ts";
import type { AgentLoopConfig } from "../src/loop/types.ts";
import { toolOk, type ModelTool } from "../src/tools/types.ts";
import type { Provider } from "../src/provider/types.ts";
import type { PermissionPolicy } from "../src/permission/types.ts";
import type { ObservationEnvelope } from "../src/observability/types.ts";
import { factSinkToThread, type ObservationFactProjection } from "../src/observability/fact-sink.ts";
import { decide, type Decision } from "../src/observability/decision.ts";
import { loopFactDescriptor, loopProbeFor, TOOL_ARGUMENTS, TOOL_LOOKUP, TOOL_PERMISSION, TOOL_POST_TOOL_USE, TOOL_PRE_TOOL_USE, TOOL_START, type LoopFact } from "../src/loop/observe.ts";
import { inboxFactDescriptor, INBOX_INGRESS, INBOX_POLL, INBOX_REFRESH } from "../src/inbox/observe.ts";
import { InboxStore } from "../src/inbox/store.ts";
import { createRecordIdSource, recordPath } from "../src/inbox/records.ts";
import { FileDir } from "../src/storage/file-dir.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { FakeClock } from "../src/schedule/clock.ts";
import { addSchedule, createAgentSchedule, startSchedule, stopSchedule, tickSchedule, type AgentSchedule } from "../src/schedule/harness.ts";
import { inProcessSchedule } from "../src/schedule/backend.ts";
import { makeScheduleTools } from "../src/schedule/tools.ts";
import { SCHEDULE_UPDATE, scheduleFactDescriptor } from "../src/schedule/observe.ts";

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

async function echoWith(opts: { turns: ScriptedTurn[]; tools?: ModelTool[]; permission?: PermissionPolicy; capture?: "metadata" | "content" }): Promise<{ echo: Echo; stateDir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "echo-obs-decisions-"));
  temps.push(dir);
  const stateDir = join(dir, "state");
  const echo = await createEcho({
    provider: scripted(opts.turns),
    allowNetwork: false,
    stateDir,
    extensionDirs: [],
    withoutMemory: true,
    agent: { tools: opts.tools ?? [], ...(opts.permission !== undefined ? { permission: opts.permission } : {}) },
    ...(opts.capture !== undefined ? { observation: { capture: opts.capture } } : {}),
  });
  running.push(echo);
  await echo.start();
  return { echo, stateDir };
}

async function recordsOf(echo: Echo, runId: string): Promise<readonly ObservationEnvelope[]> {
  const lookup = await echo.observations.getRun(runId);
  if (lookup.kind !== "found") throw new Error(`run 没读回来：${lookup.kind}`);
  return lookup.observation.records;
}

/** 工具那几道门的决定记录（`tool.*`）。 */
const toolDecisions = (records: readonly ObservationEnvelope[]) => records.filter((e) => e.name === "decision" && String(e.attributes.point).startsWith("tool."));

test("模型点了一个不存在的工具：记 tool.lookup 的拒绝（unknown），不发 tool.execute", async () => {
  const { echo } = await echoWith({ turns: [toolTurn("c1", "nope", {}), textTurn("ok")], tools: [ping({ n: 0 })] });
  const r = await echo.send("go");
  const records = await recordsOf(echo, r.runId);
  const rejected = toolDecisions(records);
  expect(rejected.map((e) => [e.attributes, e.scope.toolCallId])).toEqual([[{ toolName: "nope", point: "tool.lookup", outcome: "reject", reason: "unknown" }, "c1"]]);
  expect(rejected[0]!.scope.toolCallId).toBe("c1");
  expect(records.some((e) => e.name === "tool.execute")).toBe(false);
});

test("一次全部放行的工具调用：几道门都交了放行，点声明了放行不记，账本里一条 tool.* 决定都没有", async () => {
  const ran = { n: 0 };
  const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping(ran)], capture: "content" });
  const r = await echo.send("go");
  expect(ran.n).toBe(1);
  const records = await recordsOf(echo, r.runId);
  expect(records.filter((e) => e.name === "tool.execute")).toHaveLength(2);
  expect(toolDecisions(records)).toEqual([]);
});

test("放行不过线程：投影对点声明了 drop 的放行返回 null，交给观测线程 0 次；拒绝交 1 次", () => {
  const handed: ObservationFactProjection[] = [];
  const sink = factSinkToThread(loopFactDescriptor, {
    capturePolicy: "content",
    now: () => 1,
    scope: () => ({}),
    handoff: { fact: (_at, _scope, p) => void handed.push(p), failed: () => { throw new Error("不该失败"); } },
  });
  const offer = (decision: Decision) => sink.offer({ kind: "decision", decision, at: 1, runId: "r1", turnId: "r1/1/1" });
  for (const point of [TOOL_LOOKUP, TOOL_ARGUMENTS, TOOL_PRE_TOOL_USE, TOOL_PERMISSION, TOOL_START, TOOL_POST_TOOL_USE]) {
    offer(decide({ point, outcome: "pass", attrs: { toolName: "ping" }, links: { toolCallId: "c1" } }));
  }
  expect(handed).toEqual([]);
  offer(decide({ point: TOOL_LOOKUP, outcome: "reject", reason: "unknown", attrs: { toolName: "nope" }, links: { toolCallId: "c1" }, note: "Unknown tool 'nope'" }));
  expect(handed.map((p) => [p.name, p.attributes, p.scope])).toEqual([
    ["decision", { toolName: "nope", point: "tool.lookup", outcome: "reject", reason: "unknown" }, { runId: "r1", turnId: "r1/1/1", toolCallId: "c1" }],
  ]);
  expect((handed[0]!.body as { note?: string }).note).toBe("Unknown tool 'nope'");
});

test("策略直接拒绝：记 tool.permission 的拒绝（denied，by policy）；理由只在 content 档进 body 的 note", async () => {
  const ran = { n: 0 };
  const deny: PermissionPolicy = { authorize: () => ({ kind: "deny", reason: "策略不许：secret-reason" }), askTimeoutMs: 1000 };
  for (const capture of ["metadata", "content"] as const) {
    const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping(ran)], permission: deny, capture });
    const r = await echo.send("go");
    const rejected = toolDecisions(await recordsOf(echo, r.runId));
    expect(rejected.map((e) => [e.attributes, e.scope.toolCallId])).toEqual([[{ toolName: "ping", point: "tool.permission", outcome: "reject", reason: "denied", by: "policy" }, "c1"]]);
    const body = rejected[0]!.body as Record<string, unknown>;
    if (capture === "metadata") expect(JSON.stringify(body)).not.toContain("secret-reason");
    else expect(body.note).toBe("策略不许：secret-reason");
  }
  expect(ran.n).toBe(0);
});

test("要人审批且人批准：permission.wait 是一对 span（decision=granted、decidedBy=human），之后才有 tool.execute", async () => {
  const ran = { n: 0 };
  const ask: PermissionPolicy = { authorize: () => ({ kind: "ask", reason: "要人看一眼" }), askTimeoutMs: null, responder: "host" };
  const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping(ran)], permission: ask });
  // 测试在这里扮演宿主：订阅事件协议去回答审批——那是协议的功能用法，观测不经过它
  echo.agent.subscribeLifecycle((e) => {
    if (e.type === "permissionRequest") void echo.agent.answerPermission({ permissionId: e.permissionId, decision: "allow" });
  });
  const r = await echo.send("go");
  expect(ran.n).toBe(1);
  const records = await recordsOf(echo, r.runId);
  const names = records.map((e) => `${e.kind}:${e.name}`);
  const waitStart = names.indexOf("span_start:permission.wait");
  const waitEnd = names.indexOf("span_end:permission.wait");
  const toolStart = names.indexOf("span_start:tool.execute");
  expect(waitStart).toBeGreaterThanOrEqual(0);
  expect(waitEnd).toBeGreaterThan(waitStart);
  expect(toolStart).toBeGreaterThan(waitEnd);
  const end = records[waitEnd]!;
  expect(end.attributes).toMatchObject({ toolName: "ping", toolCallId: "c1", decision: "granted", decidedBy: "human" });
  expect(end.attributes.permissionId).toBe(records[waitStart]!.attributes.permissionId);
  // 人批准是 tool.permission 的放行（by human），点声明了放行不记
  expect(toolDecisions(records)).toEqual([]);
});

test("要人审批且人拒绝：permission.wait（denied / human）+ tool.permission 的拒绝（by human），工具没跑", async () => {
  const ran = { n: 0 };
  const ask: PermissionPolicy = { authorize: () => ({ kind: "ask", reason: "要人看一眼" }), askTimeoutMs: null, responder: "host" };
  const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping(ran)], permission: ask });
  echo.agent.subscribeLifecycle((e) => {
    if (e.type === "permissionRequest") void echo.agent.answerPermission({ permissionId: e.permissionId, decision: "deny", reason: "不行" });
  });
  const r = await echo.send("go");
  expect(ran.n).toBe(0);
  const records = await recordsOf(echo, r.runId);
  expect(records.find((e) => e.kind === "span_end" && e.name === "permission.wait")?.attributes).toMatchObject({ decision: "denied", decidedBy: "human" });
  expect(toolDecisions(records).map((e) => e.attributes)).toEqual([
    { toolName: "ping", point: "tool.permission", outcome: "reject", reason: "denied", by: "human" },
  ]);
  expect(records.some((e) => e.name === "tool.execute")).toBe(false);
});

test("每轮开头记下模型这一轮能看见的工具（工作集）", async () => {
  const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping({ n: 0 })] });
  const r = await echo.send("go");
  const starts = (await recordsOf(echo, r.runId)).filter((e) => e.kind === "span_start" && e.name === "turn.execute");
  expect(starts).toHaveLength(2);
  for (const s of starts) {
    const tools = (s.body as { tools: string[] }).tools;
    expect(tools).toContain("ping");
    expect(s.attributes.toolCount).toBe(tools.length);
  }
});

test("装备变更在 setter 节点上记（run 之外）：思考档从哪档换到哪档", async () => {
  const { echo, stateDir } = await echoWith({ turns: [textTurn("ok")] });
  const before = agentOf(echo).thinkingLevel;
  const next = before === "high" ? "low" : "high";
  agentOf(echo).thinkingLevel = next;
  await echo.send("go");
  await echo.stop();
  // `stop()` 不等观测写完（2026-09-14：观测不在主流程上），写入端可能还没打开过——
  // 离线读之前必须先 flush，否则这一句是竞态：本机快、CI 上慢，实测 CI 连红三天报 ObservationStoreMissingError。
  await echo.observations.flush();
  const reader = await openObservationReader({ stateRoot: stateDir });
  try {
    const changed = [...(await reader.recentActivity({ limit: 500 }))].filter((e) => e.name === "agent.equipment.changed");
    expect(changed.map((e) => e.attributes)).toEqual([{ field: "thinkingLevel", from: before, to: next }]);
  } finally {
    await reader.close();
  }
});

/* ── 输入与执行对得上（2026-11-05，docs/decisions/implemented/2026-11-05-input-lifecycle.md） ── */

test("输入 → 这一轮 → 这一轮的工具调用：turn.execute 记引出它的 inputId；插话收下有一条 agent.input.accepted；被它撤掉的调用记 tool.start 的跳过（superseded）", async () => {
  const holder: { echo?: Echo } = {};
  const step = (name: string, then?: () => Promise<unknown>): ModelTool => ({
    kind: "model",
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => {
      await then?.();
      return toolOk(`${name} done`);
    },
  });
  let steerId: string | undefined;
  const turns: ScriptedTurn[] = [
    [
      { type: "start" },
      {
        type: "done",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "c1", name: "a", input: {} },
            { type: "tool_use", id: "c2", name: "b", input: {} },
          ],
          stopReason: "tool_use",
          usage: null,
        },
      },
    ],
    textTurn("好，b 不做了"),
  ];
  const { echo } = await echoWith({
    turns,
    tools: [
      step("a", async () => {
        const r = await holder.echo!.agent.steer("别做 b");
        if (r.kind === "accepted") steerId = r.inputId;
      }),
      step("b"),
    ],
  });
  holder.echo = echo;
  const r = await echo.send("go");
  const promptId = (agentOf(echo).messages[0] as { inputId?: string }).inputId ?? "";
  expect(promptId).toMatch(/^in-/);
  expect(steerId).toMatch(/^in-/);
  const steered = steerId ?? "";

  const records = await recordsOf(echo, r.runId);
  const turnStarts = records.filter((e) => e.kind === "span_start" && e.name === "turn.execute");
  expect(turnStarts.map((e) => (e.body as { inputs: string[] }).inputs)).toEqual([[promptId], [steered]]);
  const firstTurn = turnStarts[0]!.scope.turnId ?? "";
  expect(records.filter((e) => e.name === "agent.input.accepted").map((e) => e.attributes)).toEqual([
    { inputId: steered, channel: "steer", runId: r.runId, turnId: firstTurn },
  ]);
  const skipped = toolDecisions(records);
  expect(skipped.map((e) => [e.attributes, e.scope.turnId])).toEqual([[{ toolName: "b", point: "tool.start", outcome: "skip", reason: "superseded" }, turnStarts[0]!.scope.turnId]]);
  // 插话入账那条也带着同一个 inputId
  const appended = records.filter((e) => e.name === "agent.message.appended" && (e.body as { source?: string }).source === "steer");
  expect(appended.map((e) => (e.body as { inputId?: string }).inputId)).toEqual([steered]);
});

test("方言丢掉的工具调用记 tool.parse 的拒绝：哪种丢法、哪个调用、参数多长 metadata 档就记；参数原文只在 content 档", async () => {
  const droppedTurn = (warnings: Extract<ScriptedTurn[number], { type: "warning" }>[]): ScriptedTurn => [
    { type: "start" },
    ...warnings,
    { type: "text_start" },
    { type: "text_delta", text: "写不了" },
    { type: "text_end" },
    { type: "done", message: { role: "assistant", content: [{ type: "text", text: "写不了" }], stopReason: "end_turn", usage: null } },
  ];
  const badJson = { type: "warning", code: "tool_call_dropped", message: "参数不可解析", toolCall: { id: "c9", name: "write", args: '{"path":"a.ts","content":"sec' } } as const;
  for (const capture of ["metadata", "content"] as const) {
    const { echo } = await echoWith({ turns: [droppedTurn([badJson])], capture });
    const r = await echo.send("go");
    const rec = toolDecisions(await recordsOf(echo, r.runId));
    expect(rec.map((e) => [e.attributes, e.scope.toolCallId])).toEqual([
      [{ code: "tool_call_dropped", argsChars: 29, toolName: "write", point: "tool.parse", outcome: "reject", reason: "bad_json" }, "c9"],
    ]);
    expect((rec[0]!.body as { note?: string }).note).toBe(capture === "content" ? '{"path":"a.ts","content":"sec' : undefined);
  }
  // 原因按结构化字段分，不读 message：无主片段有自己的 code；同一个 code 下没有名字的是 no_name
  const { echo } = await echoWith({
    turns: [
      droppedTurn([
        { type: "warning", code: "tool_call_dropped", message: "随便写的说明", toolCall: { id: "c1", args: "{}" } },
        { type: "warning", code: "tool_call_fragment_dropped", message: "随便写的说明", toolCall: { args: '"x"' } },
      ]),
    ],
  });
  const r = await echo.send("go");
  expect(toolDecisions(await recordsOf(echo, r.runId)).map((e) => [e.attributes.reason, e.attributes.code, e.scope.toolCallId])).toEqual([
    ["no_name", "tool_call_dropped", "c1"],
    ["orphan_fragment", "tool_call_fragment_dropped", undefined],
  ]);
});

test("中断落在一批工具中间：没启动的那个记 tool.start 的跳过（interrupted），与 run 被停（aborted）分开记", async () => {
  const holder: { echo?: Echo } = {};
  const step = (name: string, then?: () => unknown): ModelTool => ({
    kind: "model",
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => {
      await then?.();
      return toolOk(`${name} done`);
    },
  });
  const both: ScriptedTurn = [
    { type: "start" },
    {
      type: "done",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "c1", name: "a", input: {} },
          { type: "tool_use", id: "c2", name: "b", input: {} },
        ],
        stopReason: "tool_use",
        usage: null,
      },
    },
  ];
  const { echo } = await echoWith({ turns: [both, textTurn("好")], tools: [step("a", () => holder.echo!.agent.interrupt()), step("b")] });
  holder.echo = echo;
  const r = await echo.send("go");
  expect(toolDecisions(await recordsOf(echo, r.runId)).map((e) => [e.attributes.point, e.attributes.outcome, e.attributes.reason, e.scope.toolCallId])).toEqual([
    ["tool.start", "skip", "interrupted", "c2"],
  ]);
});

/* ── 模型调用失败之后（model.retry，2026-12-01）：每个出口各交一个决定，reason 是为什么走这一支，错误码在 errorCode ── */

/**
 * 直接跑一个 turn：compactor 是假的，`recover` 返回什么由用例定；本轮开头的名字表（`known`）与 `resolveTool` 也由用例给。
 * 收的是 `point` 那个决定点的决定（缺省 model.retry）。
 */
async function retryTurn(opts: {
  turns: ScriptedTurn[];
  maxAttempts?: number;
  backoffMs?: number;
  recover?: boolean;
  abortAfterMs?: number;
  known?: readonly string[];
  resolveTool?: AgentLoopConfig["resolveTool"];
  point?: string;
}) {
  const facts: LoopFact[] = [];
  const controller = new AbortController();
  if (opts.abortAfterMs !== undefined) setTimeout(() => controller.abort(), opts.abortAfterMs);
  const config: AgentLoopConfig = {
    model: FAKE_MODEL,
    runId: "run:r",
    convertToLlm: defaultConvertToLlm,
    getTools: () => [],
    knownToolNames: () => opts.known ?? [],
    resolveTool: opts.resolveTool ?? (() => ({ ok: false, reason: "not_found" })),
    hooks: new HookRuntime(),
    hookContext: { origin: "model", hookId: "test" },
    permission: {
      authorize: () => ({ kind: "allow" }),
      ask: () => {
        throw new Error("不该 ask");
      },
    },
    maxIterations: 5,
    maxReplies: 10,
    retryPolicy: { maxAttempts: opts.maxAttempts ?? 3, backoffMs: () => opts.backoffMs ?? 0 },
    compaction: { getStages: () => [] },
    workspace: process.cwd(),
  };
  const compactor = { recover: async () => opts.recover === true } as unknown as RunDeps["compactor"];
  const deps: RunDeps = {
    context: { systemPrompt: "SYS", promptMessages: [], messages: [userMessage("hi")], compaction: { spans: [], clearedBefore: 0 } },
    config,
    emit: async () => {},
    signal: controller.signal,
    streamFn: scriptedStreamFn(opts.turns),
    probe: loopProbeFor({ offer: (f: LoopFact) => void facts.push(f) }, "run:r"),
    callerSignal: controller.signal,
    deadline: undefined,
    startedAt: 0,
    compactor,
  };
  const result = await runTurn(deps, "run:r/1", 1, "input");
  const point = opts.point ?? "model.retry";
  const decisions = facts.flatMap((f) => (f.kind === "decision" && f.decision.point.id === point ? [f.decision] : []));
  return { result, decisions };
}
const brief = (d: Decision) => [`${d.outcome}:${d.reason}`, d.attrs ?? {}];

test("找不到工具分五种原因（2026-12-01）：开头就没有 / 池里没了 / 禁用 / 还没取 schema / 中途才可用；给模型的话从原因派生、一字不变", async () => {
  const live = { kind: "model", name: "x", label: "x", description: "x", parameters: { type: "object", properties: {} }, execute: async () => toolOk("ok") } as ModelTool;
  const cases: [string, readonly string[], AgentLoopConfig["resolveTool"], string, string][] = [
    ["unknown", [], () => ({ ok: false, reason: "not_found" }), "unknown", "Unknown tool 'x'"],
    ["unloaded", ["x"], () => ({ ok: false, reason: "not_found" }), "unloaded", "Tool 'x' has been unloaded"],
    ["disabled", ["x"], () => ({ ok: false, reason: "disabled", message: "x 被策略禁用" }), "disabled", "x 被策略禁用"],
    ["deferred", ["x"], () => ({ ok: false, reason: "deferred", message: "load x with tool_search first" }), "deferred", "load x with tool_search first"],
    ["not_yet_available", ["x"], () => ({ ok: true, tool: live }), "not_yet_available", "Tool 'x' was unavailable when this turn started; it is available from the next turn"],
  ];
  for (const [name, known, resolveTool, reason, text] of cases) {
    const { decisions, result } = await retryTurn({ turns: [toolTurn("c1", "x", {})], known, resolveTool, point: "tool.lookup" });
    expect(decisions.map((d) => [d.outcome, d.reason, d.note]), name).toEqual([["reject", reason, text]]);
    expect(result.toolResults[0]?.content, name).toBe(text);
  }
});

test("模型调用失败之后每个出口各交一个 model.retry 决定：重试 / 次数到顶 / 不可重试 / 应急压缩后再来 / 压不动 / run 被停", async () => {
  // 不可重试：一次就放弃
  const auth = await retryTurn({ turns: [errorTurn("auth", "401", false)] });
  expect(auth.decisions.map(brief)).toEqual([["give_up:not_retryable", { errorCode: "auth", attempt: 1, maxAttempts: 3 }]]);
  expect(auth.result.result.kind).toBe("failed");

  // 可重试两次用完：先重试（attempt 是即将开始的那次），再次数到顶
  const busy = await retryTurn({ turns: [errorTurn("rate_limit", "429", true), errorTurn("rate_limit", "429", true)], maxAttempts: 2 });
  expect(busy.decisions.map(brief)).toEqual([
    ["retry:retryable", { errorCode: "rate_limit", attempt: 2, maxAttempts: 2, delayMs: 0 }],
    ["give_up:max_attempts", { errorCode: "rate_limit", attempt: 2, maxAttempts: 2 }],
  ]);

  // 最后一次恰好是不可重试的错：记不可重试，不记次数到顶（再给次数也不会重试）
  const last = await retryTurn({ turns: [errorTurn("auth", "401", false)], maxAttempts: 1 });
  expect(last.decisions.map((d) => `${d.outcome}:${d.reason}`)).toEqual(["give_up:not_retryable"]);

  // 撞窗：应急压缩压成了是改写、换了上下文再来；压不动是放弃
  const recovered = await retryTurn({ turns: [errorTurn("context_overflow", "too long", false), textTurn("ok")], recover: true });
  expect(recovered.decisions.map(brief)).toEqual([["rewrite:recover", { errorCode: "context_overflow", attempt: 1, maxAttempts: 3 }]]);
  expect(recovered.result.result.kind).toBe("landed");
  const stuck = await retryTurn({ turns: [errorTurn("context_overflow", "too long", false)], recover: false });
  expect(stuck.decisions.map((d) => `${d.outcome}:${d.reason}`)).toEqual(["give_up:recover_failed"]);

  // 排了重试、退避等着的时候 run 被停：先是重试，再是跳过（是谁停的，不是这道门放弃）
  const stopped = await retryTurn({ turns: [errorTurn("server", "503", true), textTurn("不该到")], backoffMs: 5_000, abortAfterMs: 20 });
  expect(stopped.decisions.map(brief)).toEqual([
    ["retry:retryable", { errorCode: "server", attempt: 2, maxAttempts: 3, delayMs: 5_000 }],
    ["skip:aborted", { errorCode: "server", attempt: 1, maxAttempts: 3 }],
  ]);
  expect(stopped.result.result.kind).toBe("aborted");
});

/* ── hook 一族（2026-12-01）：拦截结果带上出错的 hook；改写、出错各是决定点的一支 ── */

const HOOK_CTX = { origin: "model", hookId: "test" } as const;

test("拦截结果带上出错的 hook：fail-open 出错当它没说话、接着跑后面的；fail-closed 出错即拦下；没出错就没有 failures", async () => {
  const result = { content: "x", isError: false, metadata: null };
  const open = new HookRuntime();
  open.on("postToolUse", () => {
    throw new Error("boom at /secret/path");
  }, { id: "bad" });
  open.on("postToolUse", () => ({ patch: { result: { ...result, content: "patched" } } }), { id: "good" });
  const r1 = await open.intercept({ type: "postToolUse", toolCallId: "c1", toolName: "t", params: {}, result }, HOOK_CTX);
  expect([r1.decision, r1.failures, r1.event.result.content]).toEqual(["continue", [{ hookId: "bad", error: "boom at /secret/path" }], "patched"]);

  const closed = new HookRuntime();
  closed.on("preToolUse", () => {
    throw new Error("guard crashed");
  }, { id: "guard" });
  const r2 = await closed.intercept({ type: "preToolUse", toolCallId: "c1", toolName: "t", params: {} }, HOOK_CTX);
  expect([r2.decision, r2.reason, r2.failures]).toEqual(["block", "Blocked: a fail-closed hook failed to run", [{ hookId: "guard", error: "guard crashed" }]]);

  const fine = new HookRuntime();
  fine.on("preToolUse", () => undefined, { id: "noop" });
  expect("failures" in (await fine.intercept({ type: "preToolUse", toolCallId: "c1", toolName: "t", params: {} }, HOOK_CTX))).toBe(false);
});

test("工具的两道 hook：改了参数 / 结果是改写，preToolUse 出错是拒绝（hook_failed），postToolUse 改坏或出错是降级；出错原文只在 content 档", async () => {
  type Case = Readonly<{ name: string; setup: (hooks: HookRuntime) => void; expected: readonly [string, string, string]; ran: number; failedHooks?: string }>;
  const cases: Case[] = [
    { name: "pre patch", setup: (h) => void h.on("preToolUse", () => ({ patch: { params: { from: "hook" } } }), { id: "p" }), expected: ["tool.preToolUse", "rewrite", "patched"], ran: 1 },
    { name: "pre throws", setup: (h) => void h.on("preToolUse", () => { throw new Error("guard crashed at /secret"); }, { id: "guard" }), expected: ["tool.preToolUse", "reject", "hook_failed"], ran: 0, failedHooks: "guard" },
    { name: "post patch", setup: (h) => void h.on("postToolUse", (e) => ({ patch: { result: { ...e.result, content: "redacted" } } }), { id: "p" }), expected: ["tool.postToolUse", "rewrite", "patched"], ran: 1 },
    { name: "post bad patch", setup: (h) => void h.on("postToolUse", () => ({ patch: { result: { content: 42 } as never } }), { id: "p" }), expected: ["tool.postToolUse", "degrade", "bad_patch"], ran: 1 },
    { name: "post throws", setup: (h) => void h.on("postToolUse", () => { throw new Error("redactor crashed at /secret"); }, { id: "redactor" }), expected: ["tool.postToolUse", "degrade", "hook_failed"], ran: 1, failedHooks: "redactor" },
  ];
  for (const c of cases) {
    for (const capture of ["metadata", "content"] as const) {
      const ran = { n: 0 };
      const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping(ran)], capture });
      c.setup(agentOf(echo).hooks);
      const r = await echo.send("go");
      expect(ran.n, c.name).toBe(c.ran);
      const decided = toolDecisions(await recordsOf(echo, r.runId));
      expect(decided.map((e) => [e.attributes.point, e.attributes.outcome, e.attributes.reason]), c.name).toEqual([[...c.expected]]);
      expect([decided[0]!.attributes.by, decided[0]!.attributes.failedHooks], c.name).toEqual(["hook", c.failedHooks]);
      // 出错原文可能带路径：metadata 档一个字都不带，content 档在 note 里
      const body = JSON.stringify(decided[0]!.body);
      if (c.failedHooks !== undefined) expect(body.includes("/secret"), `${c.name} ${capture}`).toBe(capture === "content");
      else expect(body).not.toContain("/secret");
    }
  }
});

test("userPromptSubmit：拦下是 input.userPromptSubmit 的拒绝（不再有 agent.input.blocked），改了这句话是改写，出错是降级、原话照进 transcript", async () => {
  /** 这道门在受理时判：挂在当时的 run 上，或是 run 之外的活动——两处都找。 */
  const decisionsOf = async (echo: Echo, stateDir: string, runId: string) => {
    await echo.observations.flush();
    const reader = await openObservationReader({ stateRoot: stateDir });
    try {
      const lookup = await reader.getRun(runId);
      const inRun = lookup.kind === "found" ? lookup.observation.records : [];
      const all = [...inRun, ...(await reader.recentActivity({ limit: 500 }))];
      expect(all.some((e) => e.name === "agent.input.blocked")).toBe(false);
      return all.filter((e) => e.name === "decision" && e.attributes.point === "input.userPromptSubmit").map((e) => [e.attributes.outcome, e.attributes.reason, e.attributes.channel, e.attributes.failedHooks]);
    } finally {
      await reader.close();
    }
  };
  const cases: [string, (h: HookRuntime) => void, (string | undefined)[], string][] = [
    ["block", (h) => void h.on("userPromptSubmit", () => ({ decision: "block" as const, reason: "不收这个" }), { id: "gate" }), ["reject", "blocked", "human", undefined], ""],
    ["patch", (h) => void h.on("userPromptSubmit", (e) => ({ patch: { text: `${e.text}（已改）` } }), { id: "gate" }), ["rewrite", "patched", "human", undefined], "go（已改）"],
    ["throw", (h) => void h.on("userPromptSubmit", () => { throw new Error("gate crashed"); }, { id: "gate" }), ["degrade", "hook_failed", "human", "gate"], "go"],
  ];
  for (const [name, setup, expected, inTranscript] of cases) {
    const { echo, stateDir } = await echoWith({ turns: [textTurn("ok")] });
    setup(agentOf(echo).hooks);
    const r = await echo.send("go");
    expect(await decisionsOf(echo, stateDir, r.runId), name).toEqual([expected]);
    const firstUser = agentOf(echo).messages.find((m) => m.role === "user");
    if (inTranscript === "") expect(firstUser, name).toBeUndefined();
    else expect((firstUser?.content as { text: string }[] | undefined)?.[0]?.text, name).toBe(inTranscript);
  }
});

test("其余三种 hook（2026-12-02）：contextBeforeBuild 拦下 / 改写 / 出错，stop 拦下接着干 / 次数到顶 / 出错，各记一个决定；出错原文只在 content 档", async () => {
  type Row = readonly [string, string, string];
  type Case = Readonly<{ name: string; turns: ScriptedTurn[]; setup: (hooks: HookRuntime) => void; expected: readonly Row[]; failedHooks?: string; continuations?: readonly number[] }>;
  const blocked: Row = ["reply.stop", "reject", "blocked"];
  const cases: Case[] = [
    { name: "cbb block", turns: [textTurn("不该到")], setup: (h) => void h.on("contextBeforeBuild", () => ({ decision: "block" as const, reason: "先别发" }), { id: "cbb" }), expected: [["turn.contextBeforeBuild", "reject", "blocked"]] },
    { name: "cbb patch", turns: [textTurn("ok")], setup: (h) => void h.on("contextBeforeBuild", (e) => ({ patch: { messages: [...e.messages] } }), { id: "cbb" }), expected: [["turn.contextBeforeBuild", "rewrite", "patched"]] },
    {
      name: "cbb throws",
      turns: [textTurn("ok")],
      setup: (h) => void h.on("contextBeforeBuild", () => { throw new Error("cbb crashed at /secret"); }, { id: "cbb" }),
      expected: [["turn.contextBeforeBuild", "degrade", "hook_failed"]],
      failedHooks: "cbb",
    },
    {
      name: "stop once",
      turns: [textTurn("ok"), textTurn("ok2")],
      setup: (h) => {
        let n = 0;
        h.on("stop", () => (n++ === 0 ? { decision: "block" as const, reason: "还没做完" } : undefined), { id: "stopper" });
      },
      expected: [blocked],
      continuations: [1],
    },
    {
      name: "stop always",
      turns: [textTurn("1"), textTurn("2"), textTurn("3"), textTurn("4")],
      setup: (h) => void h.on("stop", () => ({ decision: "block" as const, reason: "再来" }), { id: "stopper" }),
      expected: [blocked, blocked, blocked, ["reply.stop", "give_up", "max_continuations"]],
      continuations: [1, 2, 3, 3],
    },
    {
      name: "stop throws",
      turns: [textTurn("ok")],
      setup: (h) => void h.on("stop", () => { throw new Error("stopper crashed at /secret"); }, { id: "stopper" }),
      expected: [["reply.stop", "degrade", "hook_failed"]],
      failedHooks: "stopper",
    },
  ];
  for (const c of cases) {
    for (const capture of ["metadata", "content"] as const) {
      const { echo } = await echoWith({ turns: c.turns, capture });
      c.setup(agentOf(echo).hooks);
      const r = await echo.send("go");
      const decided = (await recordsOf(echo, r.runId)).filter((e) => e.name === "decision" && (e.attributes.point === "turn.contextBeforeBuild" || e.attributes.point === "reply.stop"));
      expect(decided.map((e) => [e.attributes.point, e.attributes.outcome, e.attributes.reason]), c.name).toEqual(c.expected.map((row) => [...row]));
      expect(decided.every((e) => e.attributes.by === "hook"), c.name).toBe(true);
      expect(decided[0]!.attributes.failedHooks, c.name).toBe(c.failedHooks);
      if (c.continuations !== undefined) expect(decided.map((e) => e.attributes.continuation), c.name).toEqual([...c.continuations]);
      // 出错原文可能带路径：metadata 档一个字都不带，content 档在 note 里
      const body = JSON.stringify(decided.map((e) => e.body));
      if (c.failedHooks !== undefined) expect(body.includes("/secret"), `${c.name} ${capture}`).toBe(capture === "content");
    }
  }
});

test("受理（2026-12-02）：请求被拒记 agent.request 的拒绝，入口在 method、原因是封闭码；给调用方的话不变，原话只在 content 档", async () => {
  let release: () => void = () => {};
  let started: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const inTool = new Promise<void>((r) => (started = r));
  const slow: ModelTool = { ...ping({ n: 0 }), name: "slow", label: "slow", execute: async () => (started(), await gate, toolOk("done")) };
  const { echo, stateDir } = await echoWith({ turns: [toolTurn("c1", "slow", {}), textTurn("ok")], tools: [slow], capture: "content" });
  const agent = agentOf(echo);

  // run 外：空对话 continue、没有 run 时 steer / followUp、工作目录给空串、run 外 watchInbox
  await expect(agent.continue()).rejects.toThrow("没有可续跑的消息");
  expect((await agent.steer("x")).kind).toBe("rejected");
  expect((await agent.followUp("x")).kind).toBe("rejected");
  await expect(agent.setWorkspace("")).rejects.toThrow("workspace 必须是非空字符串");
  expect((await agent.watchInbox(() => true, { timeoutMs: 10 })).kind).toBe("rejected");

  // run 里：工具挂着的时候再 prompt 一次，忙
  const running = echo.send("go");
  await inTool;
  await expect(agent.prompt("again")).rejects.toThrow("Agent 正在处理上一个 prompt");
  release();
  const r = await running;

  await echo.observations.flush();
  const reader = await openObservationReader({ stateRoot: stateDir });
  try {
    const lookup = await reader.getRun(r.runId);
    const all = [...(lookup.kind === "found" ? lookup.observation.records : []), ...(await reader.recentActivity({ limit: 500 }))];
    // 好几条落在同一毫秒、活动又是新的在前：按入口排好再比
    const refused = all.filter((e) => e.name === "decision" && e.attributes.point === "agent.request");
    expect(refused.map((e) => `${e.attributes.method}:${e.attributes.outcome}:${e.attributes.reason}`).sort()).toEqual(
      ["continue:reject:transcript_empty", "equip:reject:empty_workspace", "followUp:reject:no_active_run", "prompt:reject:busy", "steer:reject:no_active_turn", "watchInbox:reject:no_active_run"],
    );
    expect(refused.find((e) => e.attributes.method === "equip")?.attributes.field).toBe("workspace");
    const busy = refused.find((e) => e.attributes.method === "prompt")!;
    expect(busy.scope.runId).toBe(r.runId); // run 里被拒的挂在那个 run 上
    expect((busy.body as { note?: string }).note).toContain("Agent 正在处理上一个 prompt");
  } finally {
    await reader.close();
  }
});

test("admission（2026-12-02）：run.accepted 的 body 带排队时长 waitedMs；admission 关门后提交的 run 记 run.admission 的拒绝（lease_lost，source user）", async () => {
  const { echo, stateDir } = await echoWith({ turns: [textTurn("ok"), textTurn("不该到")] });
  const r = await echo.send("go");
  const accepted = (await recordsOf(echo, r.runId)).find((e) => e.name === "run.accepted")!;
  const waited = (accepted.body as { waitedMs?: number }).waitedMs;
  expect(typeof waited).toBe("number");
  expect(waited).toBeGreaterThanOrEqual(0);

  // 丢锁时 admission 以 lease-lost 关门；这里直接关 admission（不走丢锁的整套善后），之后提交的 run 在 admission 被拒
  const agent = agentOf(echo);
  await (agent as unknown as { admission: { close(reason: "stopping" | "lease-lost"): Promise<void> } }).admission.close("lease-lost");
  await expect(agent.prompt("again")).rejects.toThrow("run 被 admission 拒绝：lease-lost");
  await echo.observations.flush();
  const reader = await openObservationReader({ stateRoot: stateDir });
  try {
    const rejected = [...(await reader.recentActivity({ limit: 500 }))].filter((e) => e.name === "decision" && e.attributes.point === "run.admission");
    expect(rejected.map((e) => [e.attributes.outcome, e.attributes.reason, e.attributes.source])).toEqual([["reject", "lease_lost", "user"]]);
  } finally {
    await reader.close();
  }
});

test("按拍反复判的点只记变化（repeat: on_change，2026-12-02）：去重在观测这一侧、每个 sink 一份；同一个点按 attrs 分开记；放行也算一次变化；没声明的点每次都记", () => {
  const handed: ObservationFactProjection[] = [];
  const ctx: Parameters<typeof factSinkToThread>[1] = {
    capturePolicy: "metadata",
    now: () => 1,
    scope: () => ({}),
    handoff: { fact: (_at, _scope, p) => void handed.push(p), failed: () => { throw new Error("不该失败"); } },
  };
  const sink = factSinkToThread(inboxFactDescriptor, ctx);
  const offer = (s: typeof sink, decision: Decision) => s.offer({ kind: "decision", decision, occurredAt: 1 });
  const busy = decide({ point: INBOX_POLL, outcome: "skip", reason: "busy" });
  // 忙了三拍 → 闲下来扫了一拍（放行不记，但记住了）→ 又忙 → 账本封了
  for (let i = 0; i < 3; i++) offer(sink, busy);
  offer(sink, decide({ point: INBOX_POLL, outcome: "pass" }));
  offer(sink, busy);
  offer(sink, decide({ point: INBOX_POLL, outcome: "skip", reason: "inbox_failed" }));
  // 同一条旧格式记录每拍都撞上：按记录只记一次；另一条记录单独记
  offer(sink, decide({ point: INBOX_REFRESH, outcome: "skip", reason: "legacy_record", attrs: { recordId: "a" } }));
  offer(sink, decide({ point: INBOX_REFRESH, outcome: "skip", reason: "legacy_record", attrs: { recordId: "a" } }));
  offer(sink, decide({ point: INBOX_REFRESH, outcome: "skip", reason: "legacy_record", attrs: { recordId: "b" } }));
  // 没声明 on_change 的点：两次重复投递就是两条
  offer(sink, decide({ point: INBOX_INGRESS, outcome: "skip", reason: "duplicate", attrs: { via: "deliver", existingId: "a" } }));
  offer(sink, decide({ point: INBOX_INGRESS, outcome: "skip", reason: "duplicate", attrs: { via: "deliver", existingId: "a" } }));
  // 另一个 sink 有自己的状态
  offer(factSinkToThread(inboxFactDescriptor, ctx), busy);

  expect(handed.map((p) => [p.attributes.point, p.attributes.reason, p.attributes.recordId ?? ""])).toEqual([
    ["inbox.poll", "busy", ""],
    ["inbox.poll", "busy", ""],
    ["inbox.poll", "inbox_failed", ""],
    ["inbox.refresh", "legacy_record", "a"],
    ["inbox.refresh", "legacy_record", "b"],
    ["inbox.ingress", "duplicate", ""],
    ["inbox.ingress", "duplicate", ""],
    ["inbox.poll", "busy", ""],
  ]);
});

test("刷新跳过的记录（2026-12-02）：旧格式每拍都撞上只记一条 inbox.refresh；坏档记一条之后本进程不再读它", async () => {
  const dir = await mkdtemp(join(tmpdir(), "echo-obs-decisions-"));
  temps.push(dir);
  const fs = new FileDir(dir);
  const store = new InboxStore(fs);
  await store.restore();
  const handed: ObservationFactProjection[] = [];
  store.observe = factSinkToThread(inboxFactDescriptor, {
    capturePolicy: "metadata",
    now: () => 1,
    scope: () => ({}),
    handoff: { fact: (_at, _scope, p) => void handed.push(p), failed: () => { throw new Error("不该失败"); } },
  });
  // restore 之后才写进来的：旧格式（restore 才迁，refresh 不碰）与读不出来的
  const newId = createRecordIdSource();
  const legacy = newId();
  const bad = newId();
  await fs.write(recordPath(legacy), JSON.stringify({ id: "old-1", message: environmentMessage("旧的", "session", "s-old:1"), at: 1 }));
  await fs.write(recordPath(bad), "不是 JSON");
  for (let i = 0; i < 3; i++) expect(await store.refresh()).toBe(0);

  expect(handed.map((p) => [p.attributes.point, p.attributes.outcome, p.attributes.reason, p.attributes.recordId])).toEqual([
    ["inbox.refresh", "skip", "legacy_record", legacy],
    ["inbox.refresh", "skip", "bad_record", bad],
  ]);
});

test("收件（2026-12-02）：生命周期闸拒掉的投递记 inbox.ingress 的拒绝；轮询每拍都交 inbox.poll，忙着的那几拍只记头一条、放行不记", async () => {
  let release: () => void = () => {};
  let started: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const inTool = new Promise<void>((r) => (started = r));
  const slow: ModelTool = { ...ping({ n: 0 }), name: "slow", label: "slow", execute: async () => (started(), await gate, toolOk("done")) };
  const { echo, stateDir } = await echoWith({ turns: [toolTurn("c1", "slow", {}), textTurn("ok")], tools: [slow] });
  const agent = agentOf(echo);
  const internals = agent as unknown as { pollInbox(): Promise<void>; quiescing: boolean };

  // 工具挂着：这几拍都是忙（定时器那一拍也可能插进来，一样是忙）
  const running = echo.send("go");
  await inTool;
  for (let i = 0; i < 3; i++) await internals.pollInbox();
  release();
  const r = await running;
  await internals.pollInbox();
  await internals.pollInbox();

  // 收摊已经开始（`quiesce()` 立的那个标记）：投递被生命周期闸拒，给调用方的结果不变
  internals.quiescing = true;
  const refused = await agent.ingress.deliverDurable({ message: environmentMessage("晚了", "session", "s-x:1"), dedupeKey: "s-x:1" });
  internals.quiescing = false;
  expect(refused).toEqual({ kind: "rejected", reason: "stopping" });

  await echo.observations.flush();
  const reader = await openObservationReader({ stateRoot: stateDir });
  try {
    const lookup = await reader.getRun(r.runId);
    const all = [...(lookup.kind === "found" ? lookup.observation.records : []), ...(await reader.recentActivity({ limit: 500 }))];
    const decisions = all.filter((e) => e.name === "decision");
    const polls = decisions.filter((e) => e.attributes.point === "inbox.poll");
    expect(polls.map((e) => `${e.attributes.outcome}:${e.attributes.reason}`)).toEqual(["skip:busy"]);
    // 轮询那一拍是后台的判断（2026-12-08）：记成 run 之外的活动，不挂在恰好在跑的用户 run 上
    const runRecords = lookup.kind === "found" ? lookup.observation.records : [];
    expect(runRecords.some((e) => e.name === "decision" && e.attributes.point === "inbox.poll")).toBe(false);
    expect(polls[0]!.scope.runId).toBeUndefined();
    const ingress = decisions.filter((e) => e.attributes.point === "inbox.ingress");
    expect(ingress.map((e) => [e.attributes.outcome, e.attributes.reason, e.attributes.via])).toEqual([["reject", "stopping", "deliver"]]);
  } finally {
    await reader.close();
  }
});

test("session.send（2026-12-02）：发给另一段会话被拒记 session.send 的拒绝；收件人校验过才进 attrs，给工具的话只在 content 档", async () => {
  const { echo, stateDir } = await echoWith({ turns: [], capture: "content" });
  expect(await echo.sessions.send("s-nobody", "在吗")).toMatchObject({ kind: "rejected", reason: "not-found" });
  expect(await echo.sessions.send("", "在吗")).toMatchObject({ kind: "rejected", reason: "invalid" });

  await echo.observations.flush();
  const reader = await openObservationReader({ stateRoot: stateDir });
  try {
    const sends = [...(await reader.recentActivity({ limit: 500 }))].filter((e) => e.name === "decision" && e.attributes.point === "session.send");
    // 活动是新的在前、又可能同一毫秒：按原因排好再比
    const rows = sends.map((e) => [e.attributes.outcome, e.attributes.reason, e.attributes.to ?? null, (e.body as { note?: string }).note] as const);
    expect([...rows].sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([
      ["reject", "invalid", null, "收件人不能为空"],
      ["reject", "not_found", "s-nobody", "没有会话 s-nobody"],
    ]);
  } finally {
    await reader.close();
  }
});

/** 定时的 sink 接到真的投影上（带去重状态）：交给观测线程的决定记录按 [点, 结局, 原因, 补充] 列出来。 */
function scheduleSink(): { ctx: AgentSchedule; clock: FakeClock; rows: () => (string | undefined)[][]; handed: ObservationFactProjection[] } {
  const clock = new FakeClock(Date.UTC(2026, 0, 1, 12, 0, 0));
  const ctx = createAgentSchedule(new InMemoryDir(), { clock });
  const handed: ObservationFactProjection[] = [];
  ctx.observe = factSinkToThread(scheduleFactDescriptor, {
    capturePolicy: "content",
    now: () => clock.now(),
    scope: () => ({}),
    handoff: { fact: (_at, _scope, p) => void handed.push(p), failed: () => { throw new Error("不该失败"); } },
  });
  const rows = () =>
    handed
      .filter((p) => p.name === "decision")
      .map((p) => [String(p.attributes.point), String(p.attributes.outcome), p.attributes.reason === undefined ? undefined : String(p.attributes.reason), (p.body as { note?: string }).note]);
  return { ctx, clock, rows, handed };
}

test("建定时任务被拒（2026-12-02）：创建闸与 schedule_create 工具的前置校验都记 schedule.add 的拒绝；给模型的那句英文一字不变，也进 note", async () => {
  const { ctx, clock, rows } = scheduleSink();
  ctx.deliver = async () => {};
  const create = makeScheduleTools(inProcessSchedule(ctx)).find((t) => t.name === "schedule_create")!;
  const run = async (params: Record<string, unknown>) => {
    const r = await create.execute(params as never, {} as never);
    return { isError: r.isError === true, text: String(r.content) };
  };
  // 工具自己的三条前置校验
  expect(await run({ prompt: "p" })).toEqual({ isError: true, text: "Give exactly one of in_seconds / at / every_seconds / cron" });
  expect(await run({ prompt: "p", at: "明天早上" })).toEqual({ isError: true, text: "Unrecognized timestamp '明天早上' (use ISO format)" });
  expect(await run({ prompt: "p", every_seconds: "1h" })).toEqual({ isError: true, text: "every_seconds must be a finite number of seconds (at least 60), got '1h'" });
  // 创建闸：经工具，与宿主直接调 addSchedule
  expect(await run({ prompt: "p", every_seconds: 5 })).toEqual({ isError: true, text: "Interval must be at least 60 seconds (prevents busy loops)" });
  await expect(addSchedule(ctx, { id: "s1", kind: "cron", cron: "nope", timeZone: "UTC", prompt: "p", createdAt: clock.now() })).rejects.toThrow();
  await addSchedule(ctx, { id: "s1", kind: "every", everyMs: 60_000, prompt: "p", createdAt: clock.now() });
  await expect(addSchedule(ctx, { id: "s1", kind: "every", everyMs: 60_000, prompt: "p", createdAt: clock.now() })).rejects.toThrow("Schedule 's1' already exists");

  const refused = rows().filter((r) => r[0] === "schedule.add");
  expect(refused.map((r) => r.slice(0, 3))).toEqual([
    ["schedule.add", "reject", "bad_trigger"],
    ["schedule.add", "reject", "bad_time"],
    ["schedule.add", "reject", "bad_interval"],
    ["schedule.add", "reject", "interval_too_short"],
    ["schedule.add", "reject", "bad_cron"],
    ["schedule.add", "reject", "duplicate_id"],
  ]);
  expect(refused[0]![3]).toBe("Give exactly one of in_seconds / at / every_seconds / cron");
  expect(refused[5]![3]).toBe("Schedule 's1' already exists");
});

test("改定时任务被拒（2026-12-24）：每个原因各记一条 schedule.update 的拒绝，不记到 schedule.add 上；给模型的那句英文也进 note", async () => {
  const { ctx, clock, rows } = scheduleSink();
  await addSchedule(ctx, { id: "s1", kind: "every", everyMs: 60_000, prompt: "p", createdAt: clock.now() });
  const update = makeScheduleTools(inProcessSchedule(ctx), { fields: { who: { type: "string", description: "Who it is for" } } }).find((t) => t.name === "schedule_update")!;
  const says: string[] = [];
  for (const params of [{}, { prompt: "" }, { every_seconds: 5 }, { at: "2020-01-01T00:00:00Z" }, { cron: "nope" }, { at: "x", cron: "y" }, { at: "x" }, { every_seconds: "1h" }, { who: 3 }]) {
    says.push(String((await update.execute({ id: "s1", ...params } as never, {} as never)).content));
  }
  const refused = rows();
  expect(refused.map((r) => r.slice(0, 3))).toEqual(SCHEDULE_UPDATE.reasons.map((reason) => ["schedule.update", "reject", reason]));
  expect(refused.map((r) => r[3])).toEqual(says);
});

test("定时器这一拍（2026-12-02）：上一拍卡在投递上时每拍都交 schedule.tick 的跳过，只记头一条；走完一拍之后再卡住照记；到期放行不记", async () => {
  const { ctx, clock, rows } = scheduleSink();
  let release: () => void = () => {};
  let calls = 0;
  ctx.deliver = () => {
    calls++;
    return calls === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve();
  };
  await addSchedule(ctx, { id: "s1", kind: "every", everyMs: 60_000, prompt: "p", createdAt: clock.now() });
  clock.advance(60_000);
  const stuck = tickSchedule(ctx); // 卡在投递上
  for (let i = 0; i < 3; i++) await tickSchedule(ctx); // 这三拍都跳过
  release();
  await stuck;
  // 走完了：下一拍放行（没到期，什么都不投），再卡一次的话又是一条
  await tickSchedule(ctx);
  clock.advance(60_000);
  let releaseAgain: () => void = () => {};
  ctx.deliver = () => new Promise<void>((r) => (releaseAgain = r));
  const stuckAgain = tickSchedule(ctx);
  await tickSchedule(ctx);
  await tickSchedule(ctx);
  releaseAgain();
  await stuckAgain;

  expect(rows().filter((r) => r[0] === "schedule.tick" || r[0] === "schedule.fire")).toEqual([
    ["schedule.tick", "skip", "in_flight", undefined],
    ["schedule.tick", "skip", "in_flight", undefined],
  ]);
});

test("跳过欠账（2026-12-02）：投影成 schedule.fire 的跳过 · missed，带 scheduleId / scheduleKind / via；不再有 schedule.missed 记录", async () => {
  const { ctx, clock, handed } = scheduleSink();
  ctx.deliver = async () => {};
  await addSchedule(ctx, { id: "every-1", kind: "every", everyMs: 60_000, prompt: "p", createdAt: clock.now() - 3_600_000 });
  await startSchedule(ctx, clock.now()); // 重启补跑：欠了一小时，超窗
  stopSchedule(ctx);
  const missed = handed.filter((p) => p.name === "decision" && p.attributes.point === "schedule.fire");
  expect(missed.map((p) => p.attributes)).toEqual([{ scheduleId: "every-1", scheduleKind: "every", via: "catch-up", point: "schedule.fire", outcome: "skip", reason: "missed" }]);
  expect(handed.some((p) => p.name === "schedule.missed")).toBe(false);
});

test("授权拒绝细分（2026-12-02）：策略交回的裁决不合法记 invalid_verdict、authorize 抛了记 authorize_threw，都是 fail-closed、by policy；给模型的话不变", async () => {
  const cases: Array<[string, PermissionPolicy, string]> = [
    ["invalid_verdict", { authorize: () => ({ kind: "bogus" }) as never, askTimeoutMs: 1000 }, "authorization returned an invalid verdict (denied, fail-closed)"],
    ["authorize_threw", { authorize: () => { throw new Error("策略炸了"); }, askTimeoutMs: 1000 }, "authorization threw (denied, fail-closed): 策略炸了"],
  ];
  for (const [reason, permission, text] of cases) {
    const ran = { n: 0 };
    const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping(ran)], permission, capture: "content" });
    const r = await echo.send("go");
    const records = await recordsOf(echo, r.runId);
    const rejected = toolDecisions(records);
    expect(rejected.map((e) => [e.attributes, e.scope.toolCallId]), reason).toEqual([[{ toolName: "ping", point: "tool.permission", outcome: "reject", reason, by: "policy" }, "c1"]]);
    expect((rejected[0]!.body as { note?: string }).note).toBe(text);
    expect(ran.n).toBe(0);
    // 给模型的工具结果就是那句话（与改之前一字不差）
    const result = agentOf(echo).state.messages.find((m) => m.role === "toolResult");
    expect(result?.role === "toolResult" ? result.content : undefined).toBe(text);
  }
});

test("tool.execute 结束的两个标记（2026-12-02）：工具抛了记 crashed（与工具自己交回 error 分开）；结果超上限被外存记 spilled；正常结束两者都没有", async () => {
  const boom: ModelTool = { ...ping({ n: 0 }), name: "boom", label: "boom", execute: async () => { throw new Error("炸了"); } };
  const fails: ModelTool = { ...ping({ n: 0 }), name: "fails", label: "fails", execute: async () => ({ content: "我自己报的错", isError: true, metadata: null }) };
  const big: ModelTool = { ...ping({ n: 0 }), name: "big", label: "big", maxInlineTokens: 100, execute: async () => toolOk("x".repeat(5_000)) };
  const { echo } = await echoWith({
    turns: [toolTurn("c1", "boom", {}), toolTurn("c2", "fails", {}), toolTurn("c3", "big", {}), toolTurn("c4", "ping", {}), textTurn("ok")],
    tools: [boom, fails, big, ping({ n: 0 })],
  });
  const r = await echo.send("go");
  const ends = (await recordsOf(echo, r.runId)).filter((e) => e.name === "tool.execute" && e.kind === "span_end");
  expect(ends.map((e) => [e.attributes.toolName, e.attributes.isError, e.attributes.crashed ?? null, e.attributes.spilled ?? null])).toEqual([
    ["boom", true, true, null],
    ["fails", true, null, null],
    ["big", false, null, true],
    ["ping", false, null, null],
  ]);
});

test("授权拒绝的分类（2026-12-02，PermissionVerdict.cause）：没有应答方记 no_responder、安全分类器拦下记 safety_classifier；裁决带的 cause 只认封闭集", async () => {
  // 没有应答方：策略要问人、声明了 responder none → Agent 的 stage 问即拒
  {
    const ran = { n: 0 };
    const permission: PermissionPolicy = { authorize: () => ({ kind: "ask", reason: "要问人" }), askTimeoutMs: null, responder: "none" };
    const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping(ran)], permission, capture: "content" });
    const r = await echo.send("go");
    const rejected = toolDecisions(await recordsOf(echo, r.runId));
    expect(rejected.map((e) => [e.attributes.reason, e.attributes.by])).toEqual([["no_responder", "policy"]]);
    expect((rejected[0]!.body as { note?: string }).note).toBe("要问人 (the policy asks for approval, but no responder is configured: ask counts as deny)");
    expect(ran.n).toBe(0);
  }
  // 安全分类器拦下（分类器用本会话的模型判：脚本里那两句就是它的回答）
  {
    const ran = { n: 0 };
    const dir = await mkdtemp(join(tmpdir(), "echo-obs-decisions-"));
    temps.push(dir);
    const echo = await createEcho({
      provider: scripted([toolTurn("c1", "ping", {}), textTurn("BLOCK"), textTurn("BLOCK: not asked for"), textTurn("ok")]),
      allowNetwork: false,
      stateDir: join(dir, "state"),
      extensionDirs: [],
      withoutMemory: true,
      agent: { tools: [ping(ran)] },
      safetyClassifier: true,
    });
    running.push(echo);
    await echo.start();
    const r = await echo.send("修好测试");
    const rejected = toolDecisions(await recordsOf(echo, r.runId));
    expect(rejected.map((e) => [e.attributes.point, e.attributes.reason])).toEqual([["tool.permission", "safety_classifier"]]);
    expect(ran.n).toBe(0);
  }
  // 循环照裁决的 cause 记；不认识的 cause 丢掉，照常是 denied
  for (const [cause, expected] of [["no_subscriber", "no_subscriber"], ["made_up", "denied"]] as const) {
    const permission: PermissionPolicy = { authorize: () => ({ kind: "deny", reason: "不行", cause }) as never, askTimeoutMs: 1000 };
    const { echo } = await echoWith({ turns: [toolTurn("c1", "ping", {}), textTurn("ok")], tools: [ping({ n: 0 })], permission });
    const r = await echo.send("go");
    const rejected = toolDecisions(await recordsOf(echo, r.runId));
    expect(rejected.map((e) => e.attributes.reason), cause).toEqual([expected]);
  }
});

test("后台判出来的事实不挂此刻的 run（2026-12-08）：收件刷新扫进来的、定时器自己判的走只有身份的 scope；本进程投递、在工具里建定时任务照旧跟着 run", () => {
  const handed: { name: string; scope: unknown; attrs: Readonly<Record<string, unknown>> }[] = [];
  const ctx = (descriptorName: string): Parameters<typeof factSinkToThread>[1] => ({
    capturePolicy: "metadata",
    now: () => 1,
    scope: () => ({ sessionId: "s1", runId: "run:active", turnId: "run:active/1#1" }),
    backgroundScope: () => ({ sessionId: "s1" }),
    handoff: { fact: (_at, scope, p) => void handed.push({ name: `${descriptorName}:${p.name}`, scope, attrs: p.attributes }), failed: () => { throw new Error("不该失败"); } },
  });
  const inbox = factSinkToThread(inboxFactDescriptor, ctx("inbox"));
  inbox.offer({ kind: "accepted", records: [{ role: "environment", recordId: "r1" }], via: "refresh", occurredAt: 1 });
  inbox.offer({ kind: "accepted", records: [{ role: "environment", recordId: "r2" }], via: "deliver", occurredAt: 1 });
  inbox.offer({ kind: "decision", decision: decide({ point: INBOX_REFRESH, outcome: "skip", reason: "legacy_record", attrs: { recordId: "r3" } }), occurredAt: 1 });
  const schedule = factSinkToThread(scheduleFactDescriptor, ctx("schedule"));
  schedule.offer({ kind: "delivered", id: "s-a", via: "tick", occurredAt: 1 });
  schedule.offer({ kind: "created", id: "s-b", occurredAt: 1 });

  const runOf = (h: (typeof handed)[number]) => (h.scope as { runId?: string }).runId ?? null;
  expect(handed.map((h) => [h.name, runOf(h)])).toEqual([
    ["inbox:inbox.accepted", null], // 刷新扫进来的：后台
    ["inbox:inbox.accepted", "run:active"], // 本进程投递的：跟着当时的 run
    ["inbox:decision", null], // 按拍判的点：后台
    ["schedule:schedule.delivered", null], // 定时器按点投递：后台
    ["schedule:schedule.created", "run:active"], // 在工具里建的：跟着 run
  ]);
});
