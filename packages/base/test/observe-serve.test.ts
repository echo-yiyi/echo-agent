// `echo-agent observe serve`：本地只读面板。判据：页面自足（术语表内联、零外部资源、配色只在 :root 定义）、
// JSON 路由出的是 reader 的真数据（session 列表、按 session 的 run / 活动 / 健康、run 详情与摘要、原文）、
// 异常的定义只有一处（`digestRun`）、服务停得下来、`runObserve serve` 打 URL 并在 signal 之后以 0 退出。
// 版面的取舍见 docs/decisions/implemented/2026-11-30-observe-panel-redesign.md。

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, createProvider, createProviderStreams, observationStorePath, toolError, toolOk, type Echo, type ModelTool, type Provider } from "@echo-agent/core";
import { errorTurn, scriptedDialect, textTurn, toolTurn, type ScriptedTurn } from "@echo-agent/core/testing";
import { ANOMALOUS_OUTCOMES, DECISION_POINTS, type DecisionOutcome } from "@echo-agent/core/observability";
import { OBSERVE_DEFAULT_PORT, parseObserveArgs, runObserve } from "../src/observe.ts";
import { anomalyCount, digestRun, type RunDigest } from "../src/observe/digest.ts";
import type { RunObservation } from "@echo-agent/core";
import { observePageHtml, startObserveServer } from "../src/observe/server.ts";
import { SessionObservationReaders, type SessionRow, type SessionRunsPage } from "../src/observe/sessions.ts";
import { lexicon } from "../src/observe/lexicon.ts";
import type { Sink } from "@echo-agent/base";

let dir: string;
let home: string;
let savedHome: string | undefined;
const running: Echo[] = [];
// 用户层（记忆、技能、角色）都在 ECHO_HOME 下：每条测试换到临时目录，绝不读开发机上真的 ~/.echo——
// 此前只有一条测试这么做，别的测试会把本机装的 skill 目录读进送模视图（2026-11-16：视图里多出一条开头消息）
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "echo-observe-serve-"));
  home = mkdtempSync(join(tmpdir(), "echo-home-serve-"));
  savedHome = process.env["ECHO_HOME"];
  process.env["ECHO_HOME"] = home;
});
afterEach(async () => {
  for (const e of running.splice(0)) await e.stop().catch(() => {});
  if (savedHome === undefined) delete process.env["ECHO_HOME"];
  else process.env["ECHO_HOME"] = savedHome;
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function sink(): Sink & { text: string } {
  const box = {
    text: "",
    write(s: string) {
      box.text += s;
    },
  };
  return box;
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

async function echoAt(turns: ScriptedTurn[], extra: Partial<Parameters<typeof createEcho>[0]> = {}): Promise<Echo> {
  // `dir` 是**会话目录的上一层**（2026-09-03）：每段 session 一个状态根，观测库也跟着一段一份。
  const echo = await createEcho({ provider: scripted(turns), sessionsRoot: dir, allowNetwork: false, withoutMemory: true, extensionDirs: [], ...extra });
  running.push(echo);
  await echo.start();
  return echo;
}

test("/api/sessions：每段 session 一行（产品、agent、workspace、main、计数、最近一条 run），最近的在上；--session 只列那一段", async () => {
  // **观测库一段一份**（2026-09-03：状态根 = session 目录）。session 的摘要从 session 目录的**上一层**扫。
  const coding = await echoAt([textTurn("coding 说")], { product: "echo-coding", workspace: "/tmp/ws-coding" });
  const a = await coding.send("x");
  const codingId = coding.agent.state.sessionId!;
  await coding.stop();
  await coding.observations.flush(); // 观测在观测线程里写，send / stop 都不等它
  const general = await echoAt([textTurn("agent 说")], { product: "echo-agent", workspace: "/tmp/ws-general" });
  const g = await general.send("y");
  await general.observations.flush();
  const generalId = general.agent.state.sessionId!;

  const all = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers: all, port: 0 });
  try {
    const page = (await (await fetch(`${server.url}/api/sessions`)).json()) as { sessionsRoot: string; items: SessionRow[] };
    expect(page.sessionsRoot).toBe(dir);
    // 最近有 run 的在上
    expect(page.items.map((s) => s.sessionId)).toEqual([generalId, codingId]);
    const row = page.items.find((s) => s.sessionId === codingId)!;
    expect(row.readable).toBe(true);
    // 产品与角色是两维（2026-09-07）：这一段是 echo-coding 开的，没挂角色所以 `agent` 是 default；容器自己开的段 main 为 true
    expect(row.brief).toMatchObject({ product: "echo-coding", agent: "default", workspace: "/tmp/ws-coding", main: true, status: "active" });
    if (!row.readable) throw new Error("unreachable");
    expect(row.runs).toBe(1);
    expect(row.last?.runId).toBe(a.runId);
    expect(row.anomalies).toBe(0);
    expect(page.items.find((s) => s.sessionId === generalId)!).toMatchObject({ readable: true, last: { runId: g.runId } });
  } finally {
    await server.stop();
    await all.close();
  }
  const one = new SessionObservationReaders({ sessionsRoot: dir, sessionId: codingId });
  try {
    expect((await one.sessionRows()).map((s) => s.sessionId)).toEqual([codingId]);
    // 没有这段的观测：null（路由回 404），不是空页
    expect(await one.sessionRuns(generalId, { limit: 10 })).toBeNull();
  } finally {
    await one.close();
  }
});

test("/api/sessions（2026-12-09）：每行带 live（有进程持有这段的锁，不看账本里没收尾的 run）与派出段的 createdBy；页面首页是项目、有项目页路由", async () => {
  // 没有这条时：面板分不出「正在跑」与「进程早没了、只是 run 没封口」；派出的 session 挂不回派它的那段下面
  const boss = await echoAt([textTurn("拆好了"), textTurn("收到")], { product: "echo-coding", workspace: "/tmp/ws-shop" });
  await boss.send("拆订单模块");
  const bossId = boss.agent.state.sessionId!;
  const kid = await boss.sessions.create({ message: "去补测试", main: false });
  const child = await echoAt([textTurn("补完了")], { product: "echo-coding", workspace: "/tmp/ws-shop", sessionId: kid.id });
  // 起来就去消费收件箱里那条派活消息：等它那条 run 封口
  for (let i = 0; i < 100; i++) {
    const runs = await child.observations.listRuns({ limit: 5 });
    if (runs.items.some((h) => h.status !== "running")) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await child.stop(); // 子段收摊：锁还回去
  await child.observations.flush();
  await boss.observations.flush(); // boss 还开着：它持有锁

  const readers = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers, port: 0 });
  try {
    const items = ((await (await fetch(`${server.url}/api/sessions`)).json()) as { items: SessionRow[] }).items;
    const byId = new Map(items.map((s) => [s.sessionId, s]));
    expect(byId.get(bossId)).toMatchObject({ live: true, brief: { main: true } });
    expect(byId.get(bossId)!.brief?.createdBy).toBeUndefined();
    expect(byId.get(kid.id)).toMatchObject({ live: false, brief: { main: false, createdBy: bossId } });
  } finally {
    await server.stop();
    await readers.close();
  }
  // 页面：首页是项目，项目页走 ?project=<目录>，会话页能跳回派它的那段
  const html = observePageHtml();
  expect(html).toContain('if (p.has("project")) return { view: "project"');
  expect(html).toContain("function viewProjects()");
  expect(html).toContain("派出它的 session");
});

test("run 摘要与异常：重试、工具出错、工具被拦各记 seq；session 列表的合计、run 列表的计数、/api/runs/<id>/digest 是同一份", async () => {
  // 一个 run 里把能造的异常凑齐（缺口造不出来）：限流重试一次、工具出错一次、策略拦下一次——前后两个是决定点
  let calls = 0;
  const flaky: ModelTool = {
    kind: "model", name: "flaky", label: "flaky", description: "第一次出错", parameters: { type: "object", properties: {} },
    execute: async () => (++calls === 1 ? toolError("第一次出错") : toolOk("好了")),
  };
  const echo = await echoAt(
    [
      errorTurn("rate_limit", "429", true),
      toolTurn("c1", "flaky", { n: 1 }),
      toolTurn("c2", "flaky", { n: 2 }),
      toolTurn("c3", "danger", {}),
      textTurn("完事"),
    ],
    {
      observation: { capture: "content" },
      agent: {
        tools: [flaky, { ...flaky, name: "danger", label: "danger" }],
        maxRetryDelayMs: 1,
        permission: { askTimeoutMs: 1000, authorize: (input: { toolName: string }) => (input.toolName === "danger" ? { kind: "deny", reason: "不许" } : { kind: "allow" }) },
      },
    },
  );
  const r = await echo.send("跑一下 flaky");
  await echo.observations.flush();
  const sessionId = echo.agent.state.sessionId!;

  const readers = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers, port: 0 });
  try {
    const digest = (await (await fetch(`${server.url}/api/runs/${encodeURIComponent(r.runId)}/digest`)).json()) as RunDigest;
    const vm = (await (await fetch(`${server.url}/api/runs/${encodeURIComponent(r.runId)}`)).json()) as { timeline: { seq: number; kind: string; name: string; attributes: Record<string, unknown> }[] };
    const seqOf = (pred: (t: (typeof vm.timeline)[number]) => boolean) => vm.timeline.filter(pred).map((t) => t.seq);
    // 决定点的异常只按结局判（重试、拒绝），带点名；压缩判断（模型没标窗口，每轮跳过）也是决定记录，但跳过不算异常
    const decisions = vm.timeline.filter((t) => t.name === "decision");
    const anomalous = decisions.filter((t) => ANOMALOUS_OUTCOMES.has(t.attributes.outcome as DecisionOutcome));
    expect(anomalous.map((t) => `${t.attributes.point}:${t.attributes.outcome}`)).toEqual(["model.retry:retry", "tool.permission:reject"]);
    expect(digest.anomalies.decision).toEqual(anomalous.map((t) => ({ seq: t.seq, point: String(t.attributes.point), outcome: String(t.attributes.outcome) })));
    expect(decisions.filter((t) => !anomalous.includes(t)).every((t) => t.attributes.point === "context.compact" && t.attributes.outcome === "skip")).toBe(true);
    // 工具的几道门声明了放行不记：两次 flaky 都放行，账本里没有一条 tool.* 的放行
    expect(decisions.filter((t) => String(t.attributes.point).startsWith("tool.") && t.attributes.outcome === "pass")).toEqual([]);
    expect(digest.anomalies.toolError).toEqual(seqOf((t) => t.name === "tool.execute" && t.kind === "span_end" && t.attributes.isError === true));
    expect(digest.anomalies.toolError).toHaveLength(1);
    expect(digest.anomalies.gap).toEqual([]);
    // 任务标题来自引出这个 run 的那条输入（content 档有正文）
    expect(digest.input).toEqual({ text: "跑一下 flaky", truncated: false });
    // 步骤序列按时间：失败的生成、等待（退避）、生成、工具出错、生成、工具、生成、被拦、生成
    expect(digest.steps).toEqual(["fail", "wait", "model", "fail", "model", "tool", "model", "fail", "model"]);
    expect(digest.tools).toEqual({ calls: 2, errors: 1 });
    // 调过模型、provider 一个数都没报：未上报，不是 0
    expect(digest.tokens).toBeNull();

    const runs = (await (await fetch(`${server.url}/api/sessions/${sessionId}/runs`)).json()) as SessionRunsPage;
    expect(runs.items.map((x) => x.header.runId)).toEqual([r.runId]);
    expect(runs.items[0]!.digest).toEqual(digest);
    const rows = (await (await fetch(`${server.url}/api/sessions`)).json()) as { items: SessionRow[] };
    expect(rows.items[0]).toMatchObject({ sessionId, readable: true, anomalies: 3 });
    // 已封口的摘要只算一次：同一个对象
    expect(await readers.runDigest(r.runId)).toBe(await readers.runDigest(r.runId));
    expect((await fetch(`${server.url}/api/runs/run:nope/digest`)).status).toBe(404);
  } finally {
    await server.stop();
    await readers.close();
  }

  // metadata 档：知道有那条输入，但没有正文
  const plain = await echoAt([textTurn("嗯")]);
  const p = await plain.send("metadata 档的一句话");
  await plain.observations.flush();
  const again = new SessionObservationReaders({ sessionsRoot: dir });
  try {
    expect((await again.runDigest(p.runId))?.input).toBe("uncaptured");
  } finally {
    await again.close();
  }
});

test("界面发起的工具调用（来源 host）：摘要带工具名（被拦下的也有）；不占列表的条数、不当最近一条 run；页面缺省收起、有开关", async () => {
  const lookup: ModelTool = {
    kind: "model", name: "lookup", label: "lookup", description: "查", parameters: { type: "object", properties: {} }, refreshable: true,
    execute: async () => toolOk("ok"),
  };
  const echo = await echoAt([textTurn("一"), textTurn("二")], {
    agent: {
      tools: [lookup, { ...lookup, name: "danger", label: "danger" }],
      permission: { askTimeoutMs: 1000, authorize: (input: { toolName: string }) => (input.toolName === "danger" ? { kind: "deny", reason: "不许" } : { kind: "allow" }) },
    },
  });
  const first = await echo.send("第一句");
  const second = await echo.send("第二句");
  for (let i = 0; i < 3; i++) expect((await echo.agent.callTool({ name: "lookup", input: {}, gesture: false, ref: "1-0" })).isError).toBe(false);
  expect((await echo.agent.callTool({ name: "danger", input: {}, gesture: true, ref: "1-0" })).isError).toBe(true);
  await echo.observations.flush();
  const sessionId = echo.agent.state.sessionId!;
  const readers = new SessionObservationReaders({ sessionsRoot: dir });
  try {
    // 只要 2 条：四次界面调用排在最前面，两条真正的 run 仍然都在
    const page = (await readers.sessionRuns(sessionId, { limit: 2 }))!;
    const hosts = page.items.filter((x) => x.header.source.kind === "host");
    expect(page.items.filter((x) => x.header.source.kind !== "host").map((x) => x.header.runId)).toEqual([second.runId, first.runId]);
    expect(hosts.map((x) => x.digest?.hostTool)).toEqual(["danger", "lookup", "lookup", "lookup"]);
    expect(hosts.map((x) => (x.header.source.kind === "host" ? [x.header.source.ref, x.header.source.gesture] : []))).toEqual([["1-0", true], ["1-0", false], ["1-0", false], ["1-0", false]]);
    expect((await readers.runDigest(first.runId))?.hostTool).toBeNull();
    const [row] = await readers.sessionRows();
    expect(row?.readable === true ? row.last?.runId : null).toBe(second.runId);
  } finally {
    await readers.close();
  }
  const html = observePageHtml();
  for (const marker of ["showHost: false", "显示界面调用（"]) expect(html).toContain(marker);
});

test("content 档：/api/runs/<id> 的时间线带工具 params 与结果正文，页面有对应的分段渲染", async () => {
  const grep: ModelTool = {
    kind: "model",
    name: "grep",
    label: "grep",
    description: "搜",
    parameters: { type: "object", properties: { pattern: { type: "string" } } },
    execute: async () => toolError("grep: no matches for observationTap"),
  };
  const echo = await echoAt([toolTurn("c1", "grep", { pattern: "observationTap" }), textTurn("没搜到。")], { observation: { capture: "content" }, agent: { tools: [grep] } });
  const r = await echo.send("搜一下");
  await echo.observations.flush();
  const reader = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers: reader, port: 0 });
  try {
    const vm = (await (await fetch(`${server.url}/api/runs/${r.runId}`)).json()) as {
      header: { capturePolicy: string };
      timeline: { kind: string; name: string; body?: Record<string, unknown> }[];
    };
    expect(vm.header.capturePolicy).toBe("content");
    const start = vm.timeline.find((t) => t.kind === "span_start" && t.name === "tool.execute");
    const end = vm.timeline.find((t) => t.kind === "span_end" && t.name === "tool.execute");
    expect(start?.body?.params).toEqual({ pattern: "observationTap" });
    expect(end?.body).toMatchObject({ isError: true, content: "grep: no matches for observationTap" });
    expect(vm.timeline.some((t) => t.name === "model.generate.delta")).toBe(false); // 流式片段不逐条成记录（2026-12-08）
  } finally {
    await server.stop();
    await reader.close();
  }
  // 页面侧：参数预览、结果正文、思考、metadata 档的那句说明都在（渲染逻辑在浏览器里跑，这里只验它们没被删）。
  // 思考一并钉住：投影已经把思考记进 body，面板是按字段取的——不取它，事实就只剩原始 JSON，等于记了读不到。
  const html = observePageHtml();
  for (const marker of ["argPreview", "eb.content", "b.thinking", "--observe content", "streamChunks"]) expect(html).toContain(marker);
});

test("content 档：回答里有 ```ui 界面块时 run 详情带界面预览；渲染器与 QuickJS 由本服务同源给出（/genui/web.js、/genui/quickjs.wasm）", async () => {
  const answer = "Here you go.\n\n```ui\nconst [n, setN] = useState(2);\n<Slider label=\"People\" value={n} min={1} max={8} onChange={setN} />\n```\n";
  const echo = await echoAt([textTurn(answer)], { observation: { capture: "content" } });
  const r = await echo.send("make a slider");
  await echo.observations.flush();
  const reader = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers: reader, port: 0 });
  try {
    const vm = (await (await fetch(`${server.url}/api/runs/${r.runId}`)).json()) as { timeline: { kind: string; name: string; body?: Record<string, unknown> }[] };
    const end = vm.timeline.find((t) => t.kind === "span_end" && t.name === "model.generate");
    expect(String(end?.body?.text)).toContain("```ui");
    const js = await fetch(`${server.url}/genui/web.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(await js.text()).toMatch(/export\s*\{[^}]*\bpreview\b/);
    const wasm = await fetch(`${server.url}/genui/quickjs.wasm`);
    expect(wasm.status).toBe(200);
    expect(wasm.headers.get("content-type")).toBe("application/wasm");
    expect([...new Uint8Array(await wasm.arrayBuffer()).slice(0, 4)]).toEqual([0x00, 0x61, 0x73, 0x6d]);
  } finally {
    await server.stop();
    await reader.close();
  }
  // 页面侧：认得出界面块、按需加载同源的渲染器（渲染在浏览器里跑，这里只验接线没被删）
  const html = observePageHtml();
  for (const marker of ["UI_FENCE", "uiPreviewBlk", "/genui/web.js", "/genui/quickjs.wasm"]) expect(html).toContain(marker);
}, 60_000);

test("页面读的术语表分区都在：LEX.<分区> 每一个都是 lexicon() 的键", () => {
  // 2026-11-09 实测：页面读 LEX.persistence[vm.health.persistence]，术语表早没了这个分区、ViewModel 也没这个字段——
  // undefined[undefined] 抛错，面板任何一条 run 的详情都打不开。页面逻辑在浏览器里跑，这里只能按名字对表
  const used = new Set([...observePageHtml().matchAll(/\bLEX\.([A-Za-z]+)/g)].map((m) => m[1]!));
  expect(used.size).toBeGreaterThan(3);
  const known = new Set(Object.keys(lexicon()));
  expect([...used].filter((k) => !known.has(k))).toEqual([]);
});

/* ── 送进模型的是什么（观测白盒化 A3）：面板的原文路由与 `observe show --context` ── */

const pingTool: ModelTool = { kind: "model", name: "ping", label: "ping", description: "回一个 pong", parameters: { type: "object", properties: {} }, execute: async () => toolError("pong 不在") };

type Timeline = { seq: number; name: string; body?: Record<string, unknown> }[];

test("面板：/api/runs/<id>/records/<seq>/content 给出那次送模的原文（system、投影之前的视图、工具 schema）与拼好的 system；metadata 档 404；正文被删 410", async () => {
  const echo = await echoAt([toolTurn("c1", "ping", {}), textTurn("好了")], { observation: { capture: "content" }, agent: { tools: [pingTool] } });
  const r = await echo.send("帮我 ping 一下");
  await echo.observations.flush();
  const plain = await echoAt([textTurn("嗯")]);
  const p = await plain.send("metadata 档");
  await plain.observations.flush();
  const reader = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers: reader, port: 0 });
  try {
    const vm = (await (await fetch(`${server.url}/api/runs/${r.runId}`)).json()) as { timeline: Timeline };
    const built = vm.timeline.filter((t) => t.name === "context.built");
    expect(built).toHaveLength(2);
    const second = (await (await fetch(`${server.url}/api/runs/${r.runId}/records/${built[1]!.seq}/content`)).json()) as {
      kind: string;
      systemPrompt: string;
      view: { role: string }[];
      tools: { name: string }[];
    };
    expect(second.kind).toBe("context");
    expect(second.view.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
    expect(second.view.length).toBe(built[1]!.body!.messages as number);
    expect(second.tools.map((t) => t.name)).toContain("ping");

    const assembled = vm.timeline.find((t) => t.name === "prompt.assembled")!;
    const prompt = (await (await fetch(`${server.url}/api/runs/${r.runId}/records/${assembled.seq}/content`)).json()) as { kind: string; texts: { text: string } };
    expect(prompt.kind).toBe("texts");
    expect(prompt.texts.text).toBe(second.systemPrompt);
    expect(prompt.texts.text.length).toBe(assembled.body!.chars as number);

    // metadata 档：构成照有，原文没有
    const pvm = (await (await fetch(`${server.url}/api/runs/${p.runId}`)).json()) as { timeline: Timeline };
    const pBuilt = pvm.timeline.find((t) => t.name === "context.built")!;
    expect(pBuilt.body!.parts).toBeDefined();
    expect((await fetch(`${server.url}/api/runs/${p.runId}/records/${pBuilt.seq}/content`)).status).toBe(404);
    expect((await fetch(`${server.url}/api/runs/run:nope/records/1/content`)).status).toBe(404);

    // 正文没了（过期清扫 / 手动删）：410，不是 500
    const blobs = join(observationStorePath(join(dir, echo.agent.state.sessionId!)), "blobs");
    rmSync(blobs, { recursive: true, force: true });
    expect((await fetch(`${server.url}/api/runs/${r.runId}/records/${built[1]!.seq}/content`)).status).toBe(410);
  } finally {
    await server.stop();
    await reader.close();
  }
  // 页面侧：模型行与 run 开始行「输入与输出」里的两块视图、原文路由都在（渲染在浏览器里跑，这里只验它们没被删）
  const html = observePageHtml();
  for (const marker of ["...contextBuiltView(vm, cur)", "...promptAssembledView(vm, prompt)", "/records/", "splitPrompt", "keptDetails"]) expect(html).toContain(marker);
});

test("旧账本（2026-11-30 之前的六种决定记录，不迁移）：摘要读得出、不计入异常，页面没有它们的专门画法、当通用行", () => {
  const OLD = ["model.retry.scheduled", "tool.rejected", "tool.call.dropped", "memory.extract.skipped", "memory.dream.evaluated", "context.compact.evaluated"];
  const attrs: Record<string, Record<string, unknown>> = {
    "model.retry.scheduled": { attempt: 2, maxAttempts: 3, cause: "rate_limit" },
    "tool.rejected": { toolName: "danger", toolCallId: "c1", stage: "permission", cause: "denied", decidedBy: "policy" },
    "tool.call.dropped": { code: "tool_call_dropped", argsChars: 3 },
    "memory.extract.skipped": { reason: "too_short", force: false },
    "memory.dream.evaluated": { layer: "user", decision: "too_soon" },
    "context.compact.evaluated": { reason: "auto", decision: "below_target" },
  };
  const records = OLD.map((name, i) => ({ seq: i + 1, name, kind: "event", attributes: attrs[name], body: {}, occurredAt: 1000 + i }));
  const old = { runId: "r-old", source: { kind: "user" }, acceptedAt: 1000, outcome: null, gaps: [], records, summary: { model: { calls: 0, inputTokens: 0, outputTokens: 0 }, tools: [] } } as unknown as RunObservation;
  const d = digestRun(old);
  expect(anomalyCount(d)).toBe(0);
  expect(d.steps).toEqual([]);
  expect(d.lastRecordAt).toBe(1005);
  const html = observePageHtml();
  for (const n of OLD) expect(html).not.toContain(`case "${n}"`);
  expect(Object.keys(lexicon().records).filter((n) => OLD.includes(n))).toEqual([]);
});

test("面板：记忆写入的正文（content 档）——/records/<seq>/content 给写成的整份与写之前的那份；页面有逐行改动视图", async () => {
  // 记忆的用户层在 ECHO_HOME 下：文件级的 beforeEach 已经换到临时目录
  {
    const create = { command: "create", path: "user/memory/panel-style.md", file_text: "---\ndescription: 回答风格\n---\n\n回答尽量简短。" };
    const replace = { command: "str_replace", path: "user/memory/panel-style.md", old_str: "尽量简短", new_str: "简短、先给结论" };
    const echo = await echoAt([toolTurn("m1", "memory", create), toolTurn("m2", "memory", replace), textTurn("改好了")], { withoutMemory: false, observation: { capture: "content" } });
    const r = await echo.send("记一下回答风格");
    await echo.observations.flush();
    const reader = new SessionObservationReaders({ sessionsRoot: dir });
    const server = startObserveServer({ readers: reader, port: 0 });
    try {
      const vm = (await (await fetch(`${server.url}/api/runs/${r.runId}`)).json()) as { timeline: Timeline };
      const writes = vm.timeline.filter((t) => t.name === "memory.mutation.committed");
      expect(writes).toHaveLength(2);
      const got = (await (await fetch(`${server.url}/api/runs/${r.runId}/records/${writes[1]!.seq}/content`)).json()) as { kind: string; texts: { content: string; before: string } };
      expect(got.kind).toBe("texts");
      expect(got.texts.before).toBe(create.file_text);
      expect(got.texts.content).toBe(create.file_text.replace("尽量简短", "简短、先给结论"));
    } finally {
      await server.stop();
      await reader.close();
    }
  }
  const html = observePageHtml();
  // 记忆后台的两道门是决定记录：活动列表按点名归类、念「结局 · 原因」，链回开了的整理 run 或触发它的 run
  for (const marker of ["...memoryWriteView(vm, t)", "lineDiff(before, after)", "categoryOf(nameOf(t))", "decisionText({ attributes: attrs })", "attrs.startedRunId ?? t.correlation?.links?.[0]?.traceId"]) expect(html).toContain(marker);
});

test("observe show --context：system 由哪些段拼成、每次调模型的构成；content 档带原文（system 只印一次、每条消息、工具名单），metadata 档说原文在哪一档", async () => {
  const echo = await echoAt([toolTurn("c1", "ping", {}), textTurn("好了")], { observation: { capture: "content" }, agent: { tools: [pingTool] } });
  const r = await echo.send("帮我 ping 一下");
  await echo.observations.flush();
  const out = sink();
  const err = sink();
  expect(await runObserve(["show", r.runId, "--context", "--state-dir", dir], "echo-agent", { out, err })).toBe(0);
  const text = out.text;
  expect(text).toContain("prompt 组装");
  expect(text).toContain("── 调模型 #1");
  expect(text).toContain("── 调模型 #2");
  expect(text).toContain("历史 · 工具结果");
  expect(text).toContain("帮我 ping 一下"); // 用户那句原文
  expect(text).toContain("〔调用 ping〕"); // 模型的工具调用
  expect(text).toMatch(/工具：.*\bping\b/);
  expect(text).toContain("system：同上面拼好的那一份"); // system 只印一次
  expect(text).not.toContain("原文只在 content 档记");

  const plain = await echoAt([textTurn("嗯")]);
  const p = await plain.send("metadata 档");
  await plain.observations.flush();
  const out2 = sink();
  expect(await runObserve(["show", p.runId, "--context", "--state-dir", dir], "echo-agent", { out: out2, err: sink() })).toBe(0);
  expect(out2.text).toContain("── 调模型 #1");
  expect(out2.text).toContain("原文只在 content 档记");
  expect(out2.text).not.toContain("metadata 档\n"); // 没有原文
});

/** 等 inbox 触发的那条 run 封口（listRuns 只见已 COMMIT 的 header）。 */
async function waitForInboxRun(echo: Echo): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const page = await echo.observations.listRuns({ limit: 10 });
    const run = page.items.find((h) => h.source.kind === "inbox" && h.status !== "running");
    if (run !== undefined) return run.runId;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("inbox 触发的 run 5s 内没有封口");
}

test("跨 session：run 按段列、/api/runs/<id> 不必知道在哪一段、/api/health 每段一块、收件与 ack 在收件那一段的活动里", async () => {
  const a = await echoAt([textTurn("A 说")], { product: "echo-coding", workspace: "/tmp/ws-a" });
  const ra = await a.send("a");
  await a.observations.flush();
  const aId = a.agent.state.sessionId!;
  const b = await echoAt([textTurn("B 说"), textTurn("B 收到")], { product: "echo-agent", workspace: "/tmp/ws-b" });
  const rb = await b.send("b");
  await b.observations.flush();
  const bId = b.agent.state.sessionId!;
  // A 给 B 发一句：走会话面（`session_send` 工具背后就是它），进 B 的 inbox 账本，B 轮询到后消费成一条 inbox run
  const sent = await a.sessions.send(bId, "A 找你");
  expect(sent.kind).toBe("accepted");
  const inboxRun = await waitForInboxRun(b);
  // ack 在 run 封口之后才裁决（那次落盘还在飞）：等 B 重新能接活——裁决出来了、`inbox.acked` 才交给观测——再让观测写完。
  // 只等封口就 flush 的话，慢机器上读到的只有 `inbox.accepted`（CI 上两个平台都红过）
  for (let i = 0; i < 250 && !b.agent.acceptsWork; i++) await new Promise((r) => setTimeout(r, 20));
  await b.observations.flush();

  const readers = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers, port: 0 });
  try {
    const runsOf = async (id: string) => (await (await fetch(`${server.url}/api/sessions/${id}/runs?limit=10`)).json()) as SessionRunsPage;
    expect((await runsOf(aId)).items.map((x) => x.header.runId)).toEqual([ra.runId]);
    const bRuns = await runsOf(bId);
    expect(bRuns.items.map((x) => x.header.runId)).toEqual([inboxRun, rb.runId]); // 新的在前
    expect(bRuns.items[0]!.header.source.kind).toBe("inbox");
    expect(bRuns.nextCursor).toBeNull();
    expect((await fetch(`${server.url}/api/sessions/s-nope/runs`)).status).toBe(404);
    const rows = (await (await fetch(`${server.url}/api/sessions`)).json()) as { items: SessionRow[] };
    expect(rows.items.find((s) => s.sessionId === aId)!.brief!.product).toBe("echo-coding");
    expect(rows.items.find((s) => s.sessionId === bId)!.brief!.product).toBe("echo-agent");
    for (const id of [ra.runId, rb.runId, inboxRun]) {
      const vm = (await (await fetch(`${server.url}/api/runs/${encodeURIComponent(id)}`)).json()) as { header: { runId: string } };
      expect(vm.header.runId).toBe(id);
    }
    const health = (await (await fetch(`${server.url}/api/health`)).json()) as { sessionsRoot: string; sessions: { sessionId: string; counts: { runs: number } }[] };
    expect(health.sessionsRoot).toBe(dir);
    expect(health.sessions.map((s) => s.sessionId).sort()).toEqual([aId, bId].sort());
    expect(health.sessions.find((s) => s.sessionId === bId)!.counts.runs).toBe(2);
    type Act = { items: { name: string; scope: { runId?: string }; attributes: Record<string, unknown> }[] };
    const activityOf = async (id: string) => (await (await fetch(`${server.url}/api/sessions/${id}/activity?limit=50`)).json()) as Act;
    const inbox = (await activityOf(bId)).items.filter((r) => r.name.startsWith("inbox."));
    expect(inbox.map((r) => r.name)).toEqual(expect.arrayContaining(["inbox.accepted", "inbox.acked"]));
    for (const r of inbox) expect(r.scope.runId).toBeUndefined(); // run 之外的记录
    // 发件那一段的活动里没有收件
    expect((await activityOf(aId)).items.filter((r) => r.name.startsWith("inbox."))).toEqual([]);
    // ref 由发送方落款：`<发送方 sessionId>:<消息 id>`，消息 id 是写者自己发的号
    expect(inbox.find((r) => r.name === "inbox.accepted")!.attributes).toMatchObject({ source: "session", ref: expect.stringMatching(new RegExp(`^${aId}:`)) });
    expect(inbox.find((r) => r.name === "inbox.acked")!.attributes).toMatchObject({ runId: inboxRun });
    const bHealth = (await (await fetch(`${server.url}/api/sessions/${bId}/health`)).json()) as { sessionId: string; counts: { runs: number } };
    expect(bHealth).toMatchObject({ sessionId: bId, counts: { runs: 2 } });
  } finally {
    await server.stop();
    await readers.close();
  }
});

test("parseObserveArgs：serve 缺省端口与地址；--port 校验；--port / --host 只对 serve 有意义", () => {
  expect(parseObserveArgs(["serve"], "x")).toEqual({ command: { kind: "serve", port: OBSERVE_DEFAULT_PORT, host: "127.0.0.1" } });
  expect(parseObserveArgs(["serve", "--port", "0", "--host", "0.0.0.0", "--state-dir", "/s"], "x")).toEqual({ stateDir: "/s", command: { kind: "serve", port: 0, host: "0.0.0.0" } });
  expect(() => parseObserveArgs(["serve", "--port", "abc"], "x")).toThrow("--port 要");
  expect(() => parseObserveArgs(["serve", "--port", "70000"], "x")).toThrow("--port 要");
  expect(() => parseObserveArgs(["last", "--port", "1"], "x")).toThrow("只对 serve 有意义");
  expect(() => parseObserveArgs(["serve", "--format", "json"], "x")).toThrow("serve 没有");
});

/**
 * 2026-09-08 逐个数过的两份清单：core 会落盘的全部记录名，与全部模型可见工具。
 * **这两份是手抄的快照，不是从源码算出来的**——它证明的是「那次核对的结论没被改回去」，
 * 不是「以后新增的也一定登记了」。core 加了新记录名 / 产品加了新工具，这里不会自动变红，
 * 要靠人再核一次（真要立那道门是另一件活，用户还没拍板）。
 */
const EMITTED_RECORD_NAMES = [
  "run.accepted", "run.started", "run.closed", "run.assembly", "observation.gap",
  "agent.loop.started", "agent.loop.ended", "agent.message.appended", "agent.queue.updated", "agent.phase.changed", "agent.diagnostic", "agent.equipment.changed", "agent.state",
  "decision", "permission.wait", "context.compact.failed",
  "context.built", "prompt.assembled",
  "agent.input.accepted", "agent.input.returned",
  "agent.resource.changed",
  "reply.execute", "turn.execute", "attempt.execute", "context.compact",
  "model.generate", "model.usage",
  "tool.execute",
  "memory.compose", "memory.mutation.committed", "memory.mutation.rejected", "memory.mutation.failed", "memory.mutation.partial",
  "memory.extract.finished",
  "task.state.committed", "task.store.saved", "task.store.failed",
  "schedule.created", "schedule.updated", "schedule.cancelled", "schedule.delivered", "schedule.bookkeeping-failed",
  "inbox.accepted", "inbox.rejected", "inbox.restored", "inbox.consumed", "inbox.acked", "inbox.released", "inbox.sealed",
  "extension.generation.mounted", "extension.generation.mount_failed", "extension.generation.unmounted", "extension.generation.unmount_refused", "extension.reload.completed",
];
/**
 * core 已经不再发出、但用户盘上的旧库里还有的记录名。观测改成在执行节点插探针之后（2026-09-13），
 * 循环不再转发 AgentEvent，未知事件类型兜底成 `agent.custom_event` 那条路也就没了；
 * 术语表仍登记它，是因为面板读的是历史数据——那不是兼容别名，是在渲染已经落盘的记录。
 */
const NO_LONGER_EMITTED_RECORD_NAMES = ["agent.custom_event"];
const MODEL_VISIBLE_TOOLS = [
  "bash", "edit_file", "glob", "grep", "job_output", "job_stop", "list_dir", "read_file", "write_file",
  "schedule_cancel", "schedule_create", "schedule_list", "schedule_update",
  "session_close", "session_create", "session_list", "session_send",
  "skill_activate", "skill_create", "tool_search", "memory", "ask_user",
  "TaskCreate", "TaskGet", "TaskList", "TaskUpdate",
  "web_fetch", "web_search", "worktree_enter", "worktree_exit",
];

test("术语表覆盖：每个会落盘的记录名都念得出，每个模型可见工具都有人话动词", () => {
  const lex = lexicon();
  const missingRecords = EMITTED_RECORD_NAMES.filter((n) => lex.records[n] === undefined);
  expect(missingRecords, "core 会发但术语表没登记——时间线会念成原始英文名").toEqual([]);
  // `agent-behavior.md` §2.3：不允许只显示「正在使用工具」而不说是哪个工具、对什么对象。动词是那条要求的一半
  const missingVerbs = MODEL_VISIBLE_TOOLS.filter((t) => lex.toolVerbs[t] === undefined);
  expect(missingVerbs, "工具没登记动词——那一行会念成「调用 xxx」").toEqual([]);
  // 反向：术语表里不该留 core 已经不发的名字（会变成永远不出现的死条目）——旧库里仍会读到的除外
  expect(Object.keys(lex.records).filter((n) => !EMITTED_RECORD_NAMES.includes(n) && !NO_LONGER_EMITTED_RECORD_NAMES.includes(n))).toEqual([]);
});

test("术语表覆盖决定点（2026-11-30）：core 声明的每个点、每个原因都念得出，七种结局都有词；术语表里没有 core 不声明的点", () => {
  const lex = lexicon();
  const missing: string[] = [];
  for (const p of DECISION_POINTS) {
    if (lex.decision.points[p.id] === undefined) missing.push(p.id);
    for (const r of p.reasons) if (lex.decision.reasons[p.id]?.[r] === undefined) missing.push(`${p.id}.${r}`);
  }
  expect(missing, "core 声明了、术语表没有——界面会念成原始英文").toEqual([]);
  const declared = new Set(DECISION_POINTS.map((p) => p.id));
  expect(Object.keys(lex.decision.points).filter((id) => !declared.has(id)), "术语表里有 core 不再声明的点").toEqual([]);
  for (const [id, reasons] of Object.entries(lex.decision.reasons)) {
    const own = DECISION_POINTS.find((p) => p.id === id)?.reasons ?? [];
    expect(Object.keys(reasons).filter((r) => !own.includes(r)), `${id} 的原因里有 core 不声明的`).toEqual([]);
  }
  const outcomes: readonly DecisionOutcome[] = ["pass", "reject", "skip", "rewrite", "retry", "give_up", "degrade"];
  expect(Object.keys(lex.decision.outcomes).sort()).toEqual([...outcomes].sort());
  // 偏离的那几支算不算异常写在 hint 末尾，与 core 的 ANOMALOUS_OUTCOMES 一致
  for (const o of outcomes) {
    if (o === "pass") continue;
    const tail = ANOMALOUS_OUTCOMES.has(o) ? "；算异常" : "；不算异常";
    expect(lex.decision.outcomes[o]!.hint.endsWith(tail), o).toBe(true);
  }
});

test("术语表：每条四字段齐全，hint 不是同义反复", () => {
  const lex = lexicon();
  const groups = [
    lex.runStatus, lex.runSource, lex.replySource, lex.integrity, lex.records,
    lex.pages, lex.sessionStatus, lex.readability, lex.anomaly, lex.rowKinds, lex.detailTabs, lex.inferred, lex.activityCategories,
    lex.decision.outcomes, lex.decision.points, ...Object.values(lex.decision.reasons),
  ];
  for (const group of groups) {
    for (const [key, term] of Object.entries(group)) {
      expect(term.zh.length, key).toBeGreaterThan(0);
      expect(term.en.length, key).toBeGreaterThan(0);
      expect(["neutral", "accent", "positive", "caution", "critical", "info"], key).toContain(term.tone);
      expect(term.hint.length, key).toBeGreaterThan(6);
      expect(term.hint, key).not.toBe(term.zh);
    }
  }
  // 终态五值 + running 都有；截停与完成是两个词
  expect(lex.runStatus.completed!.zh).not.toBe(lex.runStatus.truncated!.zh);
  // 「running」只是没封口，不是「进行中」：agent 停没停不由观测判断（2026-09-06 用户定）
  expect(lex.runStatus.running!.zh).toBe("未收尾");
  const html = observePageHtml();
  expect(html).not.toContain("进行中 · 已");
  // 「界面文案只在术语表这一处翻译」的机器判据（review 2026-09-07）：读**未注入术语表的源文件**的脚本部分，
  // 不许再硬编码 running 的字面与工具动词兜底（注入后的 LEX JSON 里出现它们是应该的）
  const rawScript = readFileSync(new URL("../src/observe/page.html", import.meta.url), "utf8").split("</style>")[1] ?? "";
  expect(rawScript.length).toBeGreaterThan(1000);
  expect(rawScript).not.toContain('"未收尾"');
  expect(rawScript).not.toContain('?? "调用"');
  expect(lex.toolVerbFallback).toBe("调用");
  // 四层循环的两层已是一等 span，不再是 agent.custom_event
  expect(lex.records["reply.execute"]).toBeDefined();
  expect(lex.records["attempt.execute"]).toBeDefined();
  expect(Object.keys(lex.runStatus).sort()).toEqual(["aborted", "completed", "error", "running", "truncated"]);
  // 用词（2026-11-30）：页面上 session 就叫 session，不另起「Agent 实例」（术语表里那个词指进程里的 Agent 对象，另一回事）
  expect(rawScript).not.toContain("Agent 实例");
  // 首页是「项目」（2026-12-09）：按 session 开在哪个目录分组，下面是「产品 · agent」
  expect(lex.pages.projects.zh).toBe("项目");
  expect(Object.keys(lex.sessionStatus).sort()).toEqual(["active", "closed", "live"]);
  // 异常三类与摘要（digest.ts）的键一一对应：页面按这三个键取计数（决定点那一类再按点分组）
  expect(Object.keys(lex.anomaly).sort()).toEqual(["decision", "gap", "toolError"]);
  // 推算出来的东西都带「推算」字样与依据（hint 以「推算：」开头）
  for (const t of Object.values(lex.inferred)) expect(t.hint.startsWith("推算：")).toBe(true);
});

test("版面（2026-11-30 推翻 9 月三条）：详情就地展开、同一时间一条；瀑布图拉平不折叠；状态是胶囊", () => {
  const html = observePageHtml();
  // 就地展开：展开的那一行后面紧跟它的详情块，四个分页
  expect(html).toContain("if (STATE.expanded === row.key) wf.append(detailEl(row));");
  for (const k of ["overview", "io", "links", "raw"]) expect(html).toContain(`"${k}"`);
  // 同一时间只开一条：展开状态是一个 key，不是集合
  expect(html).toContain("expanded: null");
  expect(html).not.toContain("expanded: new Set");
  // 拉平：没有折叠箭头与每层导轨
  expect(html).not.toMatch(/class: "(caret|rail)"/);
  // 状态是胶囊，正常状态也上色（「已完成」绿）
  expect(html).toContain(".pill--positive { background: var(--ok-soft); color: var(--ok); }");
});

test("页面的内联脚本能解析：语法错会让整页空白，而 HTML 本身照样 200", () => {
  // 实测教训（2026-09-07）：改版时留下一个重复的 `const m`，服务照常返回页面、Chrome 里一片空白，
  // 直到截图才发现。`new Function` 只编译不执行，正好把语法错挡在渲染之前。
  const script = observePageHtml().split("<script>")[1]?.split("</script>")[0] ?? "";
  expect(script.length).toBeGreaterThan(1000);
  expect(() => new Function(script)).not.toThrow();
});

/** 页面自己的样式：`<style>` 里、注释剥掉（规则本身写在注释里，不剥会把自己判红），`:root` 块单独拿出来。 */
function pageCss(): { root: string; rest: string } {
  const raw = readFileSync(new URL("../src/observe/page.html", import.meta.url), "utf8");
  const css = (raw.split("<style>")[1]?.split("</style>")[0] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
  const m = /:root\s*\{([\s\S]*?)\n\}/.exec(css);
  return { root: m?.[1] ?? "", rest: m ? css.replace(m[0], "") : css };
}
/** WCAG 2 相对亮度与对比度。 */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const n = Number.parseInt(hex.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

test("配色规则可判（2026-11-30）：裸色值只在 :root；交互蓝只给交互态；文字色相对底色 ≥ 4.5:1", () => {
  const { root, rest } = pageCss();
  expect(rest.length).toBeGreaterThan(2000);
  // ① 色板只有一处：:root 之外不写裸色值，只用变量
  expect(rest).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(/);
  // ② 交互色只有一个（蓝，--accent*），只表示「能操作 / 选中了」：用到它的每条规则，选择器是链接、聚焦、按下、选中、展开
  const interaction = /(^|[\s,}])a\b|:focus-visible|\[aria-(pressed|selected|expanded)="true"\]|\.linkbtn\b/;
  const offenders = rest.split("\n").filter((line) => line.includes("var(--accent") && !interaction.test(line));
  expect(offenders).toEqual([]);
  // ③ 对比度：正文、灰色小字、链接相对白底；类型色与状态色相对它们自己的浅底（标签、胶囊就是这么配的）
  const vars = Object.fromEntries([...root.matchAll(/--([a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1]!, m[2]!]));
  const pairs: [string, string][] = [
    ["ink", "surface"], ["ink-2", "surface"], ["ink-3", "surface"], ["ink-3", "raised"], ["accent-ink", "surface"], ["accent-ink", "accent-soft"],
    ["model", "model-soft"], ["tool", "tool-soft"], ["ok", "ok-soft"], ["bad", "bad-soft"], ["warn", "warn-soft"], ["ink-2", "inset"],
  ];
  for (const [fg, bg] of pairs) {
    expect(vars[fg], fg).toBeDefined();
    expect(vars[bg], bg).toBeDefined();
    expect(contrast(vars[fg]!, vars[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  }
});

test("页面自足：术语表内联，不引外部资源（脚本、样式表、字体）", () => {
  const html = observePageHtml();
  expect(html).toContain("<title>Echo · observe</title>");
  expect(html).toContain('"runStatus"'); // 术语表已注入
  expect(html).not.toContain("/*__LEXICON__*/");
  expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
  expect(html).not.toMatch(/@import|url\(\s*["']?https?:|fonts\.googleapis/);
});

test("serve：Host / Origin 不是自己绑的地址 → 403（DNS rebinding 防线，review 2026-09-07）；本机请求与同源 Origin 照旧 200", async () => {
  const reader = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers: reader, port: 0 });
  try {
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
    expect((await fetch(`${server.url}/api/health`, { headers: { host: "evil.example:4321" } })).status).toBe(403);
    expect((await fetch(`${server.url}/api/health`, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await fetch(`${server.url}/api/health`, { headers: { origin: server.url } })).status).toBe(200);
  } finally {
    await server.stop();
    await reader.close();
  }
});

test("serve：/ 出页面，/api/sessions、/api/sessions/<id>/runs、/api/runs/<id>、/api/health 出 reader 的真数据；跨 session 的旧列表路由没了；未知 run 404；能停", async () => {
  const echo = await echoAt([textTurn("你好")]);
  const r = await echo.send("hi");
  await echo.observations.flush();
  const stateRoot = join(dir, echo.agent.state.sessionId!); // 观测库一段一份
  const reader = new SessionObservationReaders({ sessionsRoot: dir });
  const server = startObserveServer({ readers: reader, port: 0 });
  try {
    expect(server.url.startsWith("http://127.0.0.1:")).toBe(true);
    const page = await fetch(`${server.url}/`);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("Echo · observe");

    const sessions = (await (await fetch(`${server.url}/api/sessions`)).json()) as { items: SessionRow[] };
    expect(sessions.items.map((s) => s.sessionId)).toEqual([echo.agent.state.sessionId!]);
    const runs = (await (await fetch(`${server.url}/api/sessions/${echo.agent.state.sessionId!}/runs?limit=5`)).json()) as SessionRunsPage;
    expect(runs.items.map((x) => x.header.runId)).toEqual([r.runId]);
    expect(runs.items[0]!.header.status).toBe("completed");
    // 不做跨 session 的 run 列表与全局活动（2026-11-30）：旧路由不留
    expect((await fetch(`${server.url}/api/runs`)).status).toBe(404);
    expect((await fetch(`${server.url}/api/activity`)).status).toBe(404);

    const vm = (await (await fetch(`${server.url}/api/runs/${encodeURIComponent(r.runId)}`)).json()) as { header: { runId: string }; timeline: unknown[]; rendererVersion: number };
    expect(vm.header.runId).toBe(r.runId);
    expect(vm.rendererVersion).toBe(1);
    expect(vm.timeline.length).toBeGreaterThan(3);

    expect((await fetch(`${server.url}/api/runs/run:nope`)).status).toBe(404);
    expect((await fetch(`${server.url}/nope`)).status).toBe(404);
    expect((await fetch(`${server.url}/api/sessions`, { method: "POST" })).status).toBe(405);

    const health = (await (await fetch(`${server.url}/api/health`)).json()) as { sessionsRoot: string; sessions: { sessionId: string; path: string; counts: { runs: number }; heads: unknown[] }[] };
    expect(health.sessionsRoot).toBe(dir);
    expect(health.sessions.map((s) => s.sessionId)).toEqual([echo.agent.state.sessionId!]);
    expect(health.sessions[0]!.path).toBe(observationStorePath(stateRoot));
    expect(health.sessions[0]!.counts.runs).toBe(1);
    expect(health.sessions[0]!.heads.length).toBe(1);
  } finally {
    await server.stop();
    await reader.close();
  }
  // 停了就连不上
  await expect(fetch(`${server.url}/api/health`)).rejects.toThrow();
});

test("runObserve serve：打印 URL；signal abort 后关服务、关 reader，退出码 0", async () => {
  const echo = await echoAt([textTurn("一句")]);
  await echo.send("x");
  await echo.observations.flush();
  const controller = new AbortController();
  const out = sink();
  const err = sink();
  const exit = runObserve(["serve", "--port", "0", "--state-dir", dir], "echo-agent", { out, err, signal: controller.signal });
  for (let i = 0; i < 200 && !out.text.includes("observe 面板"); i++) await new Promise((r) => setTimeout(r, 10));
  const url = /http:\/\/[^\s（]+/.exec(out.text)?.[0];
  expect(url).toBeDefined();
  expect((await fetch(`${url}/api/health`)).status).toBe(200);
  controller.abort();
  expect(await exit).toBe(0);
  expect(err.text).toBe("");
  await expect(fetch(`${url}/api/health`)).rejects.toThrow();
});
