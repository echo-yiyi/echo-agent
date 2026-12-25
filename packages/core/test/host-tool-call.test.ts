// 替界面调一次工具（`AgentRuntime.callTool()`，2026-12-22，docs/decisions/implemented/2026-12-22-generative-ui-tools-refresh-style.md）。
// 与模型的调用同一份菜单、同一条流水线；差别只有四条：没标 `refreshable` 的要用户点了才收、且要等 agent 空闲；
// 不是用户点的不去问人；结果交回调用方、不进对话；在观测里是一个 `source.kind: "host"` 的 run。

import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent.ts";
import { agentOf, createEcho, type Echo } from "../src/create-echo.ts";
import { createProvider } from "../src/provider/models.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { FAKE_MODEL, scriptedDialect, scriptedStreamFn, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import { SAFETY_CLASSIFIER_SYSTEM } from "../src/permission/classifier.ts";
import { toolOk, type AgentToolResult, type ModelTool } from "../src/tools/types.ts";
import type { PermissionPolicy } from "../src/permission/types.ts";
import type { StreamFn } from "../src/provider/types.ts";
import type { HookContext } from "../src/hooks/runtime.ts";
import { spanTreeViolations } from "./fixtures/span-tree.ts";

function tool(name: string, execute: (params: unknown, signal?: AbortSignal) => Promise<AgentToolResult>, extra: Partial<ModelTool> = {}): ModelTool {
  return {
    kind: "model",
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: { q: { type: "string" } } },
    execute: (params, ctx) => execute(params, ctx.signal),
    ...extra,
  };
}

/** 一扇手动开的门：让工具停在执行中。 */
function latch(): { readonly open: () => void; readonly wait: Promise<void> } {
  let open = (): void => {};
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
}

const click = { gesture: true, ref: "1-0" } as const;
const auto = { gesture: false, ref: "1-0" } as const;

test("调用成功：结果（正文与 metadata）原样交回，不进对话、不发壳的工具事件，agent 仍是空闲", async () => {
  const seen: unknown[] = [];
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([]),
    tools: [tool("lookup", async (p) => (seen.push(p), toolOk("found 2", { structuredContent: { rows: [1, 2] } })), { refreshable: true })],
  });
  const events: string[] = [];
  agent.subscribe((e) => void events.push(e.type));
  const r = await agent.callTool({ name: "lookup", input: { q: "x" }, ...auto });
  expect([r.isError, r.content, r.metadata]).toEqual([false, "found 2", { structuredContent: { rows: [1, 2] } }]);
  expect(seen).toEqual([{ q: "x" }]);
  expect(agent.state.messages).toEqual([]);
  expect(events).toEqual([]);
  expect(agent.hasPendingWork).toBe(false);
});

test("没标 refreshable 的工具：不是用户点的不收，一次都没跑；用户点的就跑", async () => {
  let ran = 0;
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([]), tools: [tool("write", async () => (ran++, toolOk("ok")))] });
  const refused = await agent.callTool({ name: "write", input: {}, ...auto });
  expect([refused.isError, refused.content, ran]).toEqual([true, "Tool 'write' can only be called from a user action such as onPress.", 0]);
  expect((await agent.callTool({ name: "write", input: {}, ...click })).isError).toBe(false);
  expect(ran).toBe(1);
});

test("agent 忙的时候：只读的照样能调，别的当场拒；空闲下来又能调", async () => {
  const gate = latch();
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([toolTurn("c1", "slow", {}), textTurn("done")]),
    tools: [
      tool("slow", async () => (await gate.wait, toolOk("ok"))),
      tool("write", async () => toolOk("wrote")),
      tool("lookup", async () => toolOk("found"), { refreshable: true }),
    ],
  });
  const started = latch();
  agent.subscribe((e) => {
    if (e.type === "tool_execution_start") started.open();
  });
  const run = agent.prompt("go");
  await started.wait;
  expect((await agent.callTool({ name: "lookup", input: {}, ...auto })).content).toBe("found");
  const busy = await agent.callTool({ name: "write", input: {}, ...click });
  expect([busy.isError, busy.content]).toEqual([true, "The agent is busy: tool 'write' can be called once it has finished."]);
  // 根本没有的工具不说「正忙」：等 agent 空闲也不会有
  const missing = await agent.callTool({ name: "nope", input: {}, ...click });
  expect([missing.isError, missing.content]).toEqual([true, "Unknown tool 'nope'"]);
  gate.open();
  await run;
  expect((await agent.callTool({ name: "write", input: {}, ...click })).content).toBe("wrote");
});

test("可能改东西的调用一次一个、按先后排；排队时 agent 又忙起来，轮到了也不跑", async () => {
  const gates = [latch(), latch()];
  const order: string[] = [];
  let n = 0;
  const hold = latch();
  const started = latch();
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([toolTurn("c1", "slow", {}), textTurn("done")]),
    tools: [
      tool("write", async () => {
        const i = n++;
        order.push(`start${i}`);
        await gates[i]!.wait;
        order.push(`end${i}`);
        return toolOk(String(i));
      }),
      tool("slow", async () => (started.open(), await hold.wait, toolOk("ok"))),
    ],
  });
  const first = agent.callTool({ name: "write", input: {}, ...click });
  const second = agent.callTool({ name: "write", input: {}, ...click });
  const third = agent.callTool({ name: "write", input: {}, ...click });
  await Bun.sleep(5);
  expect(order).toEqual(["start0"]);
  expect(agent.hasPendingWork).toBe(true);
  gates[0]!.open();
  await first;
  await Bun.sleep(5);
  expect(order).toEqual(["start0", "end0", "start1"]);
  const run = agent.prompt("go"); // 第三个还排着
  await started.wait;
  gates[1]!.open();
  await second;
  expect([(await third).isError, (await third).content.startsWith("The agent is busy"), n]).toEqual([true, true, 2]);
  hold.open();
  await run;
});

test("策略要问人：用户点的照常问、答了才跑；不是用户点的当场拒，没有发问", async () => {
  let ran = 0;
  const ask: PermissionPolicy = { authorize: () => ({ kind: "ask", reason: "leaves the sandbox" }), askTimeoutMs: null, responder: "host" };
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([]),
    permission: ask,
    tools: [tool("lookup", async () => (ran++, toolOk("found")), { refreshable: true })],
  });
  let asked = 0;
  agent.subscribeLifecycle((e) => {
    if (e.type !== "permissionRequest") return;
    asked++;
    void agent.answerPermission({ permissionId: e.permissionId, decision: "allow" });
  });
  const denied = await agent.callTool({ name: "lookup", input: {}, ...auto });
  expect([denied.isError, denied.content.includes("leaves the sandbox"), asked, ran]).toEqual([true, true, 0, 0]);
  expect((await agent.callTool({ name: "lookup", input: {}, ...click })).content).toBe("found");
  expect([asked, ran, agent.pendingPermissions.length]).toEqual([1, 1, 0]);
});

test("流水线一步不少：preToolUse 能拦、能改参数，postToolUse 能改结果；hook 现场的 origin 是 host", async () => {
  const seen: unknown[] = [];
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([]), tools: [tool("lookup", async (p) => (seen.push(p), toolOk("raw")), { refreshable: true })] });
  const origins: HookContext["origin"][] = [];
  agent.hooks.on("preToolUse", (e, ctx) => {
    origins.push(ctx.origin);
    return (e.params as { q?: string }).q === "secret" ? { decision: "block", reason: "not this one" } : { patch: { params: { q: "patched" } } };
  });
  agent.hooks.on("postToolUse", (e, ctx) => {
    origins.push(ctx.origin);
    return { patch: { result: { ...e.result, content: `${e.result.content}!` } } };
  });
  const blocked = await agent.callTool({ name: "lookup", input: { q: "secret" }, ...auto });
  expect([blocked.isError, blocked.content.includes("not this one"), seen]).toEqual([true, true, []]);
  expect((await agent.callTool({ name: "lookup", input: { q: "x" }, ...auto })).content).toBe("raw!");
  expect(seen).toEqual([{ q: "patched" }]);
  expect(new Set(origins)).toEqual(new Set(["host"]));
});

test("安全分类器照判：判拦就不跑；连着判拦到上限只拒这几次，不会停掉下一轮对话", async () => {
  let ran = 0;
  const inner = scriptedStreamFn([...Array.from({ length: 4 }, () => [textTurn("BLOCK"), textTurn("BLOCK: deploys")]).flat(), textTurn("hello")]);
  const systems: (string | null | undefined)[] = [];
  const fn: StreamFn = (m, c, o) => (systems.push(c.systemPrompt), inner(m, c, o));
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, tools: [tool("deploy", async () => (ran++, toolOk("ok")))], safetyClassifier: {} });
  for (let i = 0; i < 4; i++) {
    const r = await agent.callTool({ name: "deploy", input: {}, ...click });
    expect([r.isError, r.content.includes("deploys")]).toEqual([true, true]);
  }
  expect([ran, systems.filter((s) => s === SAFETY_CLASSIFIER_SYSTEM).length]).toEqual([0, 8]);
  expect((await agent.prompt("hi")).outcome.kind).toBe("completed");
});

test("收摊时安全分类器还没答：它的模型调用收到这次调用自己的中止信号，收摊不等它，工具没跑（2026-12-25）", async () => {
  let ran = 0;
  let signal: AbortSignal | undefined;
  const asking = latch();
  // 分类器的模型一直不答，只有被中止才收场。run 之外 agent 没有「当前 run 的信号」，漏传的话这里会一直挂着
  const fn: StreamFn = async (m, c, o) => {
    signal = o?.signal;
    asking.open();
    await new Promise<void>((_, reject) => o?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    return scriptedStreamFn([textTurn("ALLOW")])(m, c, o);
  };
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, tools: [tool("deploy", async () => (ran++, toolOk("ok")))], safetyClassifier: {} });
  const call = agent.callTool({ name: "deploy", input: {}, ...click });
  await asking.wait;
  await agent.dispose();
  expect(signal?.aborted).toBe(true);
  expect([(await call).isError, ran]).toEqual([true, 0]);
});

test("能调的就是能交给子 agent 的那些：delegable: false 的、没有的名字、参数不对的都是一份错误结果，不抛", async () => {
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([]),
    tools: [tool("move", async () => toolOk("moved"), { delegable: false, refreshable: true }), tool("boom", async () => Promise.reject(new Error("disk gone")), { refreshable: true })],
  });
  for (const name of ["move", "nope", "subagent"]) {
    const r = await agent.callTool({ name, input: {}, ...click });
    expect([name, r.isError, r.content.includes(name)]).toEqual([name, true, true]);
  }
  const boom = await agent.callTool({ name: "boom", input: {}, ...auto });
  expect([boom.isError, boom.content.includes("disk gone")]).toEqual([true, true]);
  for (const bad of [null, {}, { name: "boom", input: {}, ref: "1-0" }, { name: "boom", input: {}, gesture: true, ref: "" }]) {
    expect((await agent.callTool(bad as never)).isError).toBe(true);
  }
});

/* ══════════ 真的装配出来的 Echo：观测与收摊 ══════════ */

const temps: string[] = [];
const running: Echo[] = [];
afterEach(async () => {
  for (const e of running.splice(0)) await e.stop().catch(() => {});
  for (const d of temps.splice(0)) await rm(d, { recursive: true, force: true });
});

async function echoWith(turns: ScriptedTurn[], tools: ModelTool[], permission?: PermissionPolicy): Promise<Echo> {
  const dir = await mkdtemp(join(tmpdir(), "echo-host-call-"));
  temps.push(dir);
  const echo = await createEcho({
    provider: createProvider({
      id: "scripted",
      auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
      defaultModelId: "only",
      models: [{ id: "only", api: "fake" }],
      api: createProviderStreams(scriptedDialect(turns)),
    }),
    allowNetwork: false,
    stateDir: join(dir, "state"),
    extensionDirs: [],
    withoutMemory: true,
    agent: { tools, ...(permission === undefined ? {} : { permission }) },
  });
  running.push(echo);
  await echo.start();
  return echo;
}

test("观测：每次调用是一个 host run（带来处与是不是用户点的），span 树成立；拒掉的原因是 no_gesture；「最近一次对话」不会指到它", async () => {
  const policy: PermissionPolicy = { authorize: (i) => (i.toolName === "guarded" ? { kind: "ask", reason: "needs a look" } : { kind: "allow" }), askTimeoutMs: null, responder: "host" };
  const echo = await echoWith([textTurn("hi")], [tool("lookup", async () => toolOk("found"), { refreshable: true }), tool("guarded", async () => toolOk("x"), { refreshable: true })], policy);
  echo.agent.subscribeLifecycle(() => {}); // 有宿主在：没人答不是这里要测的那种拒绝
  const answer = await echo.send("hello");
  await echo.agent.callTool({ name: "lookup", input: {}, gesture: true, ref: "77-1" });
  await echo.agent.callTool({ name: "guarded", input: {}, gesture: false, ref: "77-1" });
  await echo.observations.flush();
  const runs = (await echo.observations.listRuns({ limit: 10 })).items;
  const host = runs.filter((h) => h.source.kind === "host");
  expect(host.map((h) => [h.source, h.status]).reverse()).toEqual([
    [{ kind: "host", ref: "77-1", gesture: true }, "completed"],
    [{ kind: "host", ref: "77-1", gesture: false }, "completed"],
  ]);
  for (const h of host) {
    const found = await echo.observations.getRun(h.runId);
    if (found.kind !== "found") throw new Error(found.kind);
    const records = found.observation.records;
    expect(spanTreeViolations(records)).toEqual([]);
    const names = records.map((r) => r.name);
    if (h.source.kind === "host" && h.source.gesture) expect(names).toContain("tool.execute");
    else expect(records.filter((r) => r.name === "decision").map((r) => [r.attributes.point, r.attributes.reason])).toEqual([["tool.permission", "no_gesture"]]);
  }
  const last = await echo.observations.lastRun();
  expect(last.kind === "found" && last.observation.runId).toBe(answer.runId);
});

test("收摊：在跑的调用被叫停并等它收完，之后不再收；热部署在调用跑着时推迟", async () => {
  const started = latch();
  let stopped = false;
  const echo = await echoWith([], [
    tool("watch", async (_p, signal) => {
      started.open();
      await new Promise<void>((r) => signal!.addEventListener("abort", () => r(), { once: true }));
      await Bun.sleep(20);
      stopped = true;
      return toolOk("late");
    }, { refreshable: true }),
  ]);
  const call = echo.agent.callTool({ name: "watch", input: {}, ...auto });
  await started.wait;
  expect(agentOf(echo).hostCallsInFlight).toBe(1);
  const reload = await echo.reloadExtensions();
  expect([reload.kind, reload.kind === "rejected" && reload.reason.includes("界面发起的工具调用")]).toEqual(["rejected", true]);
  await echo.stop();
  expect(stopped).toBe(true); // stop() 返回时它已经收完，不是撂下不管
  expect((await call).content).toBe("late");
  const after = await echo.agent.callTool({ name: "watch", input: {}, ...auto });
  expect([after.isError, after.content]).toEqual([true, "The agent is not available, so tool 'watch' was not called."]);
});
