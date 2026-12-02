// 诊断入账（2026-12-02，观测白盒化 §7）：Agent 的诊断出口与装配层的 `Echo.diagnostics` 各自照旧，同时记一条 `agent.diagnostic`。
//   code 与来源是标识，metadata 档就记；消息与路径可能带本地路径与原文，只在 content 档，metadata 档只留摘要。

import { test, expect, afterEach } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, agentOf, type Echo } from "../src/create-echo.ts";
import { openObservationReader } from "../src/index.ts";
import { createProvider } from "../src/provider/models.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { scriptedDialect, textTurn, type ScriptedTurn } from "../src/testing.ts";
import type { Provider } from "../src/provider/types.ts";
import type { Diagnostic } from "../src/errors.ts";
import { createAgent } from "../src/create-agent.ts";
import { InMemoryStateLock } from "../src/storage/lock.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { projectAgentFact, type AgentFact, type AgentProbe } from "../src/agent-observe.ts";
import { projectExtensionFact } from "../src/extension/observe.ts";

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

/** 一个装坏的盘上扩展（没有默认导出）+ 一条 Agent 自己报的诊断；返回落盘的 `agent.diagnostic`，按来源排好。 */
async function diagnosticsAt(capture: "metadata" | "content"): Promise<{ records: { attributes: Record<string, unknown>; body: Record<string, unknown> }[]; brokenFile: string }> {
  const root = await mkdtemp(join(tmpdir(), "echo-obs-diag-"));
  temps.push(root);
  const extDir = join(root, "extensions");
  await mkdir(extDir, { recursive: true });
  const brokenFile = join(extDir, "broken.ts");
  await writeFile(brokenFile, "export const x = 1;\n");
  const stateDir = join(root, "state");
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir,
    extensionDirs: [extDir],
    withoutMemory: true,
    observation: { capture },
  });
  running.push(echo);
  await echo.start();
  expect(echo.diagnostics.map((d) => d.code)).toEqual(["extension_load_failed"]); // 原来那条路照旧
  // Agent 的诊断出口（harness、账本、会话都经它报）
  const report = (agentOf(echo) as unknown as { reportDiagnostic(d: Diagnostic): void }).reportDiagnostic.bind(agentOf(echo));
  report({ code: "inbox_refresh_skipped", message: "record 0001 读不出来：/Users/someone/secret.json" });

  await echo.observations.flush();
  const reader = await openObservationReader({ stateRoot: stateDir });
  try {
    const records = [...(await reader.recentActivity({ limit: 500 }))]
      .filter((e) => e.name === "agent.diagnostic")
      .map((e) => ({ attributes: e.attributes as Record<string, unknown>, body: e.body as Record<string, unknown> }))
      .sort((a, b) => String(a.attributes.source).localeCompare(String(b.attributes.source)));
    return { records, brokenFile };
  } finally {
    await reader.close();
  }
}

test("诊断入账（2026-12-02）：装配层的诊断（盘上扩展装坏）与 Agent 的诊断出口各记一条 agent.diagnostic；metadata 档只有 code、来源与摘要", async () => {
  const { records } = await diagnosticsAt("metadata");
  expect(records.map((r) => r.attributes)).toEqual([
    { code: "inbox_refresh_skipped", source: "agent" },
    { code: "extension_load_failed", source: "host" },
  ]);
  for (const r of records) {
    expect(r.body.message).toBeUndefined();
    expect(r.body.path).toBeUndefined();
    expect(typeof r.body.messageDigest).toBe("string");
  }
});

test("诊断入账（2026-12-02）：content 档带消息原文与路径", async () => {
  const { records, brokenFile } = await diagnosticsAt("content");
  expect(records.map((r) => [r.attributes.code, r.body.path ?? null])).toEqual([
    ["inbox_refresh_skipped", null],
    ["extension_load_failed", brokenFile],
  ]);
  expect(records[0]!.body.message).toBe("record 0001 读不出来：/Users/someone/secret.json");
  expect(String(records[1]!.body.message)).toContain(brokenFile); // 装载器的原话，带是哪个文件
});

/** 在 Agent 的探针上换一个收集器，只看相位迁移。先让它把挂着的观测解析一次（之后不再解析），再换——否则首次解析会覆盖掉。 */
function phasesOf(agent: unknown): { phases: () => string[] } {
  const facts: AgentFact[] = [];
  const internals = agent as { agentProbe: AgentProbe | undefined; observationRuntime(): unknown };
  internals.observationRuntime();
  internals.agentProbe = { offer: (f: AgentFact) => void facts.push(f) };
  return {
    phases: () =>
      facts.flatMap((f) => (f.kind === "phase_changed" ? [`${f.from}→${f.to}${f.cause === undefined ? "" : `:${f.cause}`}`] : [])),
  };
}

function lockedAgents() {
  const lock = new InMemoryStateLock();
  const common = { provider: scripted([textTurn("ok"), textTurn("ok")]), allowNetwork: false, store: new InMemoryDir(), sharedStore: new InMemoryDir(), lock, sessionId: "s1", withoutMemory: true } as const;
  return { common };
}

test("相位带原因（2026-12-02）：宿主 stop() 是 requested；有人等锁让位是 handoff；被接管丢锁是 lease_lost；锁被占着启动失败退回 new 是 start_failed", async () => {
  // 正常收摊
  {
    const { common } = lockedAgents();
    const a = await createAgent(common);
    const p = phasesOf(a);
    await a.start();
    await a.stop();
    // 节点也交了 stopping→stopped；落盘那一侧此前已关，账本里最后一拍是 →stopping（见 `Agent.setPhase`）
    expect(p.phases()).toEqual(["new→starting", "starting→restored", "restored→running", "running→stopping:requested", "stopping→stopped"]);
  }
  // 让位：可让位的后台实例，人来了
  {
    const { common } = lockedAgents();
    const background = await createAgent({ ...common, preemptible: true });
    const p = phasesOf(background);
    await background.start();
    const human = await createAgent(common);
    await human.start();
    // 让位先排空（running → pausing → restored），再收摊
    expect(p.phases().filter((s) => s.includes("→stopping"))).toEqual(["restored→stopping:handoff"]);
    await human.stop();
  }
  // 丢锁：不可让位的持有者，被显式续会话的一方接管
  {
    const { common } = lockedAgents();
    const holder = await createAgent(common);
    const p = phasesOf(holder);
    await holder.start();
    const resumer = await createAgent({ ...common, takeover: true });
    await resumer.start();
    await holder.stop().catch(() => {});
    expect(p.phases()).toContain("running→lost:lease_lost");
    await resumer.stop();
  }
  // 启动失败：锁被别人占着、又不接管
  {
    const { common } = lockedAgents();
    const holder = await createAgent(common);
    await holder.start();
    const late = await createAgent(common);
    const p = phasesOf(late);
    await expect(late.start()).rejects.toThrow();
    expect(p.phases()).toEqual(["new→starting", "starting→new:start_failed"]);
    await holder.stop();
  }
});

test("相位带原因（2026-12-02）：投影把 cause 放进 attributes；启动失败的错误原文只在 content 档", () => {
  const fact: AgentFact = { kind: "phase_changed", from: "starting", to: "new", cause: "start_failed", error: "锁被 host-a 占着：/Users/someone/state", at: 1 };
  const meta = projectAgentFact(fact, "metadata")!;
  expect(meta.attributes).toEqual({ from: "starting", to: "new", cause: "start_failed" });
  expect((meta.body as Record<string, unknown>).error).toBeUndefined();
  const content = projectAgentFact(fact, "content")!;
  expect((content.body as Record<string, unknown>).error).toBe("锁被 host-a 占着：/Users/someone/state");
});

const ABI_PATH = join(import.meta.dir, "..", "src", "extension", "public.ts");
const okExtension = (name: string): string =>
  `import { defineExtension } from ${JSON.stringify(ABI_PATH)};\nexport default defineExtension({ name: ${JSON.stringify(name)}, hostAbiVersion: 1, reload: "run", apply() {} });\n`;

test("热部署的总结论（2026-12-02）：一次 reload 记一条 extension.reload.completed，每个盘上扩展一条变化；没换成的原因只在 content 档", async () => {
  const root = await mkdtemp(join(tmpdir(), "echo-obs-reload-"));
  temps.push(root);
  const extDir = join(root, "extensions");
  await mkdir(extDir, { recursive: true });
  const a = join(extDir, "a.ts");
  const b = join(extDir, "b.ts");
  await writeFile(a, okExtension("a"));
  const stateDir = join(root, "state");
  const echo = await createEcho({ provider: scripted([textTurn("ok")]), allowNetwork: false, stateDir, extensionDirs: [extDir], withoutMemory: true, observation: { capture: "content" } });
  running.push(echo);
  await echo.start();

  await writeFile(a, "export default {{{ 写坏了\n"); // 新版装不上：旧版留着
  await writeFile(b, okExtension("b")); // 新加的
  const r = await echo.reloadExtensions();
  expect(r.kind).toBe("done");

  await echo.observations.flush();
  const reader = await openObservationReader({ stateRoot: stateDir });
  try {
    // 热部署在 `betweenRuns` 开的那个 run 里做：总结论与这次的装载、诊断记在同一个 run 里
    const done: { attributes: unknown; body: unknown }[] = [];
    for (const h of (await reader.listRuns({ limit: 10 })).items) {
      const got = await reader.getRun(h.runId);
      if (got.kind === "found") done.push(...got.observation.records.filter((e) => e.name === "extension.reload.completed"));
    }
    expect(done).toHaveLength(1);
    const { reloadId, ...counts } = done[0]!.attributes as Record<string, unknown>;
    expect(typeof reloadId).toBe("string");
    expect(counts).toEqual({ changes: 2, problems: 1 });
    const changes = (done[0]!.body as { changes: { kind: string; file: string; reason?: string }[] }).changes;
    expect(changes.map((c) => [c.kind, c.file])).toEqual([
      ["rolled_back", a],
      ["added", b],
    ]);
    expect(typeof changes[0]!.reason).toBe("string"); // content 档：没换成的那句原因
  } finally {
    await reader.close();
  }
});

test("热部署的总结论（2026-12-02）：metadata 档不带原因原文", () => {
  const fact = { kind: "reload_completed" as const, reloadId: "r1", changes: [{ kind: "lost" as const, file: "/x/a.ts", reason: "新版：/Users/someone/a.ts 语法错" }], at: 1 };
  const meta = projectExtensionFact(fact, "metadata")!;
  expect(meta.attributes).toEqual({ reloadId: "r1", changes: 1, problems: 1 });
  expect((meta.body as { changes: unknown[] }).changes).toEqual([{ kind: "lost", file: "/x/a.ts" }]);
});
