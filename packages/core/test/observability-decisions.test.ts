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
import { defaultConvertToLlm, userMessage } from "../src/messages.ts";
import { runTurn, type RunDeps } from "../src/loop/run-turn.ts";
import type { AgentLoopConfig } from "../src/loop/types.ts";
import { toolOk, type ModelTool } from "../src/tools/types.ts";
import type { Provider } from "../src/provider/types.ts";
import type { PermissionPolicy } from "../src/permission/types.ts";
import type { ObservationEnvelope } from "../src/observability/types.ts";
import { factSinkToThread, type ObservationFactProjection } from "../src/observability/fact-sink.ts";
import { decide, type Decision } from "../src/observability/decision.ts";
import { loopFactDescriptor, loopProbeFor, TOOL_ARGUMENTS, TOOL_LOOKUP, TOOL_PERMISSION, TOOL_POST_TOOL_USE, TOOL_PRE_TOOL_USE, TOOL_START, type LoopFact } from "../src/loop/observe.ts";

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

test("模型点了一个不存在的工具：记 tool.lookup 的拒绝（not_found），不发 tool.execute", async () => {
  const { echo } = await echoWith({ turns: [toolTurn("c1", "nope", {}), textTurn("ok")], tools: [ping({ n: 0 })] });
  const r = await echo.send("go");
  const records = await recordsOf(echo, r.runId);
  const rejected = toolDecisions(records);
  expect(rejected.map((e) => e.attributes)).toEqual([{ toolName: "nope", point: "tool.lookup", outcome: "reject", reason: "not_found", toolCallId: "c1" }]);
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
  offer(decide({ point: TOOL_LOOKUP, outcome: "reject", reason: "not_found", attrs: { toolName: "nope" }, links: { toolCallId: "c1" }, note: "Unknown tool 'nope'" }));
  expect(handed.map((p) => [p.name, p.attributes, p.scope])).toEqual([
    ["decision", { toolName: "nope", point: "tool.lookup", outcome: "reject", reason: "not_found", toolCallId: "c1" }, { runId: "r1", turnId: "r1/1/1", toolCallId: "c1" }],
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
    expect(rejected.map((e) => e.attributes)).toEqual([{ toolName: "ping", point: "tool.permission", outcome: "reject", reason: "denied", by: "policy", toolCallId: "c1" }]);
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
    { toolName: "ping", point: "tool.permission", outcome: "reject", reason: "denied", by: "human", toolCallId: "c1" },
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
  expect(skipped.map((e) => [e.attributes, e.scope.turnId])).toEqual([[{ toolName: "b", point: "tool.start", outcome: "skip", reason: "superseded", toolCallId: "c2" }, turnStarts[0]!.scope.turnId]]);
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
      [{ code: "tool_call_dropped", argsChars: 29, toolName: "write", point: "tool.parse", outcome: "reject", reason: "bad_json", toolCallId: "c9" }, "c9"],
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
  expect(toolDecisions(await recordsOf(echo, r.runId)).map((e) => [e.attributes.point, e.attributes.outcome, e.attributes.reason, e.attributes.toolCallId])).toEqual([
    ["tool.start", "skip", "interrupted", "c2"],
  ]);
});

/* ── 模型调用失败之后（model.retry，2026-12-01）：每个出口各交一个决定，reason 是为什么走这一支，错误码在 errorCode ── */

/** 直接跑一个 turn：compactor 是假的，`recover` 返回什么由用例定。 */
async function retryTurn(opts: { turns: ScriptedTurn[]; maxAttempts?: number; backoffMs?: number; recover?: boolean; abortAfterMs?: number }) {
  const facts: LoopFact[] = [];
  const controller = new AbortController();
  if (opts.abortAfterMs !== undefined) setTimeout(() => controller.abort(), opts.abortAfterMs);
  const config: AgentLoopConfig = {
    model: FAKE_MODEL,
    runId: "run:r",
    convertToLlm: defaultConvertToLlm,
    getTools: () => [],
    knownToolNames: () => [],
    resolveTool: () => ({ ok: false, reason: "not_found" }),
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
  const decisions = facts.flatMap((f) => (f.kind === "decision" && f.decision.point.id === "model.retry" ? [f.decision] : []));
  return { result, decisions };
}
const brief = (d: Decision) => [`${d.outcome}:${d.reason}`, d.attrs ?? {}];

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
