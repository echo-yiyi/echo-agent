// skill 正文只进对话一次（2026-12-24，docs/decisions/implemented/2026-12-24-skill-body-once.md）。
//
//   进对话：正文 = `skill_activate` 的工具结果；之后每次请求只在后面接，前缀逐字不变；没变的不给第二份。
//   压缩：清旧工具结果不清它；折进段里的重新附上，有预算、最近的优先；应急省略时不附。
//   从对话现算：恢复会话、/clear、子 agent 都不用另管。

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentOptions } from "../src/agent.ts";
import { idleClearDue } from "../src/compaction/pipeline.ts";
import { DEFAULT_IDLE_CLEAR_MIN_TOKENS, DEFAULT_IDLE_CLEAR_MS, EMPTY_COMPACTION, type CompactionState } from "../src/compaction/types.ts";
import { toolResultsStage } from "../src/compaction/builtin.ts";
import { buildWorkingMessages, estimateTokens, visibleSkills } from "../src/compaction/view.ts";
import { createAgent } from "../src/create-agent.ts";
import { mountBuiltinTools } from "../src/extension/builtin.ts";
import { assistantMessage, toolResultMessage, userMessage, type AgentMessage, type Context } from "../src/messages.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { createProvider } from "../src/provider/models.ts";
import type { StreamFn } from "../src/provider/types.ts";
import { SessionService } from "../src/session/service.ts";
import { SKILL_CARRY_TOKENS } from "../src/skill/compose.ts";
import type { Skill } from "../src/skill/types.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { InMemoryStateLock } from "../src/storage/lock.ts";
import { FAKE_MODEL, scriptedDialect, scriptedStreamFn, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import { estimateOutputTokens, headByTokens } from "../src/tools/output.ts";

/* ─────────────── 夹具 ─────────────── */

const skill = (name: string, content: string): Skill => ({ name, description: `${name} 的描述`, content, files: [], requiredTools: [], modelInvocable: true, frontmatter: {} });

function capturing(turns: ScriptedTurn[]): { fn: StreamFn; requests: Context[] } {
  const inner = scriptedStreamFn(turns);
  const requests: Context[] = [];
  return { requests, fn: (m, c, o) => (requests.push(structuredClone(c)), inner(m, c, o)) };
}

async function agentWith(streamFunction: StreamFn, opts: Partial<AgentOptions> = {}): Promise<Agent> {
  const agent = new Agent({ model: FAKE_MODEL, streamFunction, ...opts });
  await mountBuiltinTools(agent);
  if (opts.sessionService !== undefined) await agent.start();
  return agent;
}

const PROVIDER = createProvider({
  id: "t",
  auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
  models: [{ id: "only", api: "scripted" }],
  api: createProviderStreams(scriptedDialect([textTurn("ok")])),
});

const activateTurn = (id: string, name: string): ScriptedTurn => toolTurn(id, "skill_activate", { name });
const results = (agent: Agent): string[] => agent.messages.flatMap((m) => (m.role === "toolResult" ? [m.content] : []));
const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** transcript 里的一次激活：assistant(tool_use) + 正文那条结果。 */
function activation(id: string, name: string, body: string): AgentMessage[] {
  return [
    assistantMessage([{ type: "tool_use", id, name: "skill_activate", input: { name } }], "tool_use"),
    toolResultMessage(id, "skill_activate", body, false, { skill: name }),
  ];
}
const summarized = (from: number, to: number): CompactionState => ({ spans: [{ from, to, summary: "SUM" }], clearedBefore: 0 });
const textOf = (m: AgentMessage): string => (m.role === "toolResult" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""));

/* ─────────────── 进对话 ─────────────── */

test("正文进对话一次：之后每次请求都以上一次的消息开头、逐字不变，正文在里面只有一份", async () => {
  const { fn, requests } = capturing([activateTurn("c1", "h5"), textTurn("ok"), textTurn("two"), textTurn("three")]);
  const agent = await agentWith(fn, { skills: [skill("h5", "BODY-MARK 用单文件写")] });
  await agent.prompt("做个 H5");
  await agent.prompt("再改改");
  await agent.prompt("好");
  expect(requests).toHaveLength(4);
  for (let i = 1; i < requests.length; i++) {
    expect(requests[i]!.messages.slice(0, requests[i - 1]!.messages.length)).toEqual(requests[i - 1]!.messages);
    expect(requests[i]!.systemPrompt).toBe(requests[i - 1]!.systemPrompt!);
    expect(count(JSON.stringify(requests[i]!.messages), "BODY-MARK")).toBe(1);
  }
  await agent.dispose();
});

test("重复激活：正文没变只回一句；作者改过正文就给新的全文，激活中的以最后一次为准", async () => {
  const { fn } = capturing([activateTurn("c1", "h5"), activateTurn("c2", "h5"), textTurn("ok"), activateTurn("c3", "h5"), textTurn("ok")]);
  const agent = await agentWith(fn, { skills: [skill("h5", "OLD")] });
  await agent.prompt("go");
  expect(results(agent)[0]).toContain("OLD");
  expect(results(agent)[1]).toBe("Skill 'h5' is already active: its instructions are earlier in this conversation, unchanged.");
  agent.skills.set("h5", skill("h5", "NEW"));
  await agent.prompt("again");
  expect(results(agent)[2]).toContain("NEW");
  expect(agent.state.activeSkills.map((s) => s.name)).toEqual(["h5"]);
  expect(visibleSkills(agent.messages, agent.state.compaction)[0]!.body).toContain("NEW");
  await agent.dispose();
});

test("中文长 skill（一万字）整份进对话，不落成头尾预览；超过上限才按大结果处理", async () => {
  const { fn } = capturing([activateTurn("c1", "long"), activateTurn("c2", "huge"), textTurn("ok")]);
  const store = new InMemoryDir();
  const agent = await agentWith(fn, { skills: [skill("long", "字".repeat(10_000)), skill("huge", "字".repeat(30_000))], toolOutputStore: store });
  await agent.prompt("go");
  expect(count(results(agent)[0]!, "字")).toBe(10_000);
  expect(results(agent)[1]).toContain("tool_output_read");
  expect(count(results(agent)[1]!, "字")).toBeLessThan(5_000);
  await agent.dispose();
});

/* ─────────────── 压缩 ─────────────── */

test("清旧工具结果不动 skill 正文：旁边的普通结果换成占位，它原样还在；只剩它时这一段不报「清过」", () => {
  const messages: AgentMessage[] = [
    userMessage("q"),
    ...activation("s1", "h5", "SKILL-BODY"),
    assistantMessage([{ type: "tool_use", id: "c1", name: "echo", input: {} }], "tool_use"),
    toolResultMessage("c1", "echo", "PLAIN-RESULT", false),
    userMessage("next"),
  ];
  const view = buildWorkingMessages(messages, { spans: [], clearedBefore: 5 });
  expect(view[2]).toBe(messages[2]!); // 同一个对象，没换副本
  expect(textOf(view[4]!)).not.toContain("PLAIN-RESULT");
  expect(visibleSkills(messages, { spans: [], clearedBefore: 5 }).map((s) => s.name)).toEqual(["h5"]);
  // 清理阶段用同一个判据：可清的只有 skill 正文就不动，免得白换一次状态、白打一次缓存
  const run = (list: AgentMessage[]) =>
    toolResultsStage(1).run(
      { messages: list, state: EMPTY_COMPACTION, budget: { window: 400, used: 500, target: 300, goal: 260 }, reason: "auto", callModel: () => Promise.reject(new Error("不该调模型")), estimate: estimateTokens },
      new AbortController().signal,
    );
  const tail = [assistantMessage([{ type: "tool_use", id: "c9", name: "echo", input: {} }], "tool_use"), toolResultMessage("c9", "echo", "last", false)];
  expect(run([...messages.slice(0, 3), ...tail])).toBeNull();
  expect(run([...messages, ...tail])).toEqual({ spans: [], clearedBefore: 6 });
});

test("折进摘要的正文紧跟摘要重新附上；同名只附最后一次；段后面又激活过也不改这条消息（字节稳定）", () => {
  const head = [userMessage("q"), ...activation("a1", "h5", "H5-OLD"), ...activation("a2", "pdf", "PDF-BODY"), ...activation("a3", "h5", "H5-NEW")];
  (head[0] as { at: number }).at = 12_345;
  const messages = [...head, userMessage("recent")];
  const state = summarized(0, head.length);
  const view = buildWorkingMessages(messages, state);
  expect(view).toHaveLength(3); // 摘要 · 重新附上的 · recent
  expect(view[1]!.role).toBe("environment");
  expect(view[1]!.at).toBe(12_345); // 被折那段首条的时刻，不是渲染那一刻：每次重算都得一样
  const carried = textOf(view[1]!);
  expect(carried).toContain("their instructions are repeated here and still apply");
  expect(carried).toContain("H5-NEW");
  expect(carried).not.toContain("H5-OLD");
  expect(carried.indexOf("PDF-BODY")).toBeLessThan(carried.indexOf("H5-NEW")); // 按激活先后
  expect(visibleSkills(messages, state).map((s) => s.name)).toEqual(["pdf", "h5"]);
  // 之后又激活了一次：前面那几条逐字不变（含时间戳），只在后面接
  const later = [...messages, ...activation("a4", "pdf", "PDF-V2")];
  expect(buildWorkingMessages(later, state).slice(0, 3)).toEqual(view);
  expect(visibleSkills(later, state).map((s) => s.body)).toEqual(["H5-NEW", "PDF-V2"]);
  // 没有 skill 就不多发一条
  expect(buildWorkingMessages([userMessage("a"), userMessage("b")], summarized(0, 1))).toHaveLength(2);
});

test("多段：只在最后一段后面附一次；最后一段是应急省略时不附，激活中的也就没有它", () => {
  const messages = [userMessage("q1"), ...activation("a1", "h5", "H5-BODY"), userMessage("q2"), ...activation("a2", "pdf", "PDF-BODY"), userMessage("q3")];
  const two: CompactionState = { spans: [{ from: 0, to: 3, summary: "S1" }, { from: 3, to: 6, summary: "S2" }], clearedBefore: 0 };
  const view = buildWorkingMessages(messages, two);
  expect(view.map((m) => m.role)).toEqual(["user", "user", "environment", "user"]);
  expect(textOf(view[2]!)).toContain("H5-BODY");
  expect(textOf(view[2]!)).toContain("PDF-BODY");
  const snipped: CompactionState = { spans: [{ from: 0, to: 6, summary: null }], clearedBefore: 0 };
  expect(buildWorkingMessages(messages, snipped).map((m) => m.role)).toEqual(["user", "user"]);
  expect(visibleSkills(messages, snipped)).toEqual([]);
});

test("重新附上有预算：单份截到 5,000 token 并说明怎么取全文；合计 25,000，放不下的从最早的开始只留名字", () => {
  const big = "字".repeat(6_000);
  const head = [userMessage("q"), ...["s1", "s2", "s3", "s4", "s5", "s6"].flatMap((n, i) => activation(`a${i}`, n, `<${n}>${big}`)), ...activation("a9", "tiny", "TINY")];
  const messages = [...head, userMessage("recent")];
  const carried = textOf(buildWorkingMessages(messages, summarized(0, head.length))[1]!);
  expect(carried).toContain("TINY");
  expect(count(carried, "…[truncated; activate the skill again for the full text]")).toBe(4); // s3–s6：4 × 5,000 + 小的，第五份放不下
  expect(carried).not.toContain("<s1>");
  expect(carried).not.toContain("<s2>");
  expect(carried).toContain("no longer in this conversation: s1, s2. Activate one again if you need it.");
  const s6 = carried.slice(carried.indexOf("<s6>"), carried.indexOf("…[truncated", carried.indexOf("<s6>")));
  expect(estimateOutputTokens(s6)).toBe(SKILL_CARRY_TOKENS);
  expect(visibleSkills(messages, summarized(0, head.length)).map((s) => s.name)).toEqual(["s3", "s4", "s5", "s6", "tiny"]);
});

test("真的压一次：摘要之后的下一次请求里正文还在、只有一份；被折掉的 skill 再激活一次，正文没变就只回一句", async () => {
  const { fn, requests } = capturing([
    activateTurn("c1", "h5"),
    textTurn("x".repeat(4_000)),
    textTurn("mid"),
    textTurn("<summary>SUM</summary>"),
    activateTurn("c2", "h5"),
    textTurn("done"),
  ]);
  const agent = await agentWith(fn, { skills: [skill("h5", "BODY-MARK")], compaction: { reserveTokens: 100, keepRecentTokens: 20 }, model: { ...FAKE_MODEL, capabilities: { contextWindow: 1_000_000 } } });
  await agent.prompt("go");
  await agent.prompt("second");
  const r = await agent.compact();
  expect(r.kind === "done" && r.stages).toContain("summary");
  expect(agent.state.activeSkills.map((s) => s.name)).toEqual(["h5"]);
  await agent.prompt("third");
  const next = requests[4]!;
  expect(JSON.stringify(next.messages)).toContain("SUM");
  expect(JSON.stringify(next.messages)).not.toContain("x".repeat(4_000));
  expect(count(JSON.stringify(next.messages), "BODY-MARK")).toBe(1);
  expect(results(agent).at(-1)).toContain("already active");
  await agent.dispose();
});

test("空闲清理：够不够量不算 skill 正文——只有它时不触发，免得报「没有任何阶段压得动」", () => {
  const big = "x".repeat(DEFAULT_IDLE_CLEAR_MIN_TOKENS * 5); // 压缩这边四个字符估一个 token
  const recent = ["r1", "r2", "r3"].flatMap((id) => [
    assistantMessage([{ type: "tool_use", id, name: "echo", input: {} }], "tool_use"),
    toolResultMessage(id, "echo", "small", false),
  ]);
  const later = Date.now() + DEFAULT_IDLE_CLEAR_MS + 60_000;
  expect(idleClearDue([userMessage("q"), ...activation("a1", "h5", big), ...recent], EMPTY_COMPACTION, later)).toBe(false);
  // 同样大小的普通结果会触发：上面那条是因为它是 skill 正文，不是因为条件没凑齐
  const plain = [assistantMessage([{ type: "tool_use", id: "c1", name: "echo", input: {} }], "tool_use"), toolResultMessage("c1", "echo", big, false)];
  expect(idleClearDue([userMessage("q"), ...plain, ...recent], EMPTY_COMPACTION, later)).toBe(true);
});

test("headByTokens 与 estimateOutputTokens 同一把尺子：给的是不超上限的最长一截；不切开一对 surrogate", () => {
  for (const text of ["", "abc", "字".repeat(9), "ab字cd字efgh ij", "x".repeat(41), `字ab${"字c".repeat(10)}`]) {
    for (let limit = 0; limit <= 12; limit++) {
      const head = headByTokens(text, limit);
      expect(estimateOutputTokens(head.text)).toBe(head.tokens);
      expect(head.tokens).toBeLessThanOrEqual(limit);
      if (head.text.length < text.length) expect(estimateOutputTokens(text.slice(0, head.text.length + 1))).toBeGreaterThan(limit);
    }
  }
  expect(headByTokens("abc😀", 1).text).toBe("abc"); // 第 5 个单元放不下：连同前一半一起让出来
});

/* ─────────────── 从对话现算 ─────────────── */

test("恢复会话：激活中的 skill 跟着对话回来，不用再激活；/clear 之后就没有了", async () => {
  const store = new InMemoryDir();
  const opts = { skills: [skill("h5", "BODY-MARK")], sessionId: "s1" };
  const a = await agentWith(scriptedStreamFn([activateTurn("c1", "h5"), textTurn("ok")]), { ...opts, sessionService: new SessionService(store) });
  await a.prompt("go");
  await a.stop();
  const { fn, requests } = capturing([activateTurn("c2", "h5"), textTurn("ok")]);
  const b = await agentWith(fn, { ...opts, sessionService: new SessionService(store) });
  expect(b.state.activeSkills.map((s) => s.name)).toEqual(["h5"]);
  await b.prompt("next");
  expect(count(JSON.stringify(requests[0]!.messages), "BODY-MARK")).toBe(1);
  expect(results(b).at(-1)).toContain("already active");
  b.reset();
  expect(b.state.activeSkills).toEqual([]);
  await b.stop();
});

test("子 agent 激活同一个 skill：它看不到主对话，照给全文；主对话的激活不受影响", async () => {
  const childSeen: string[] = [];
  const parent = scriptedStreamFn([activateTurn("c1", "h5"), toolTurn("c2", "subagent", { prompt: "CHILD-TASK do it", tools: ["skill_activate"] }), textTurn("done")]);
  const child = scriptedStreamFn([activateTurn("k1", "h5"), activateTurn("k2", "pdf"), toolTurn("k3", "report", { status: "done", summary: "ok" }), textTurn("bye")]);
  const fn: StreamFn = (m, c, o) => {
    const isChild = c.messages.some((x) => x.role === "user" && JSON.stringify(x).includes("CHILD-TASK"));
    if (isChild) childSeen.push(JSON.stringify(c.messages));
    return (isChild ? child : parent)(m, c, o);
  };
  const agent = await agentWith(fn, { skills: [skill("h5", "BODY-MARK"), skill("pdf", "PDF-MARK")] });
  await agent.prompt("go");
  expect(childSeen[1]).toContain("BODY-MARK");
  expect(childSeen[2]).toContain("PDF-MARK");
  expect(agent.state.activeSkills.map((s) => s.name)).toEqual(["h5"]);
  await agent.dispose();
});

/* ─────────────── 目录与附件 ─────────────── */

test("状态根里发现的 skill：真盘给出目录与附件清单，附件真的在那；内存存储不给", async () => {
  const root = await mkdtemp(join(tmpdir(), "echo-skill-"));
  const before = process.env["ECHO_HOME"];
  process.env["ECHO_HOME"] = root;
  try {
    await mkdir(join(root, "skills", "pdf", "refs"), { recursive: true });
    await writeFile(join(root, "skills", "pdf", "SKILL.md"), "---\ndescription: 处理 PDF\n---\n详见 refs/form.md");
    await writeFile(join(root, "skills", "pdf", "refs", "form.md"), "表单");
    const agent = await createAgent({ provider: PROVIDER, allowNetwork: false, withoutMemory: true });
    await mountBuiltinTools(agent);
    await agent.start();
    const pdf = agent.skills.get("pdf")!;
    expect([pdf.dir, pdf.files]).toEqual([join(root, "skills", "pdf"), ["refs/form.md"]]);
    expect(await Bun.file(join(pdf.dir!, pdf.files[0]!)).text()).toBe("表单");
    await agent.stop();
  } finally {
    if (before === undefined) delete process.env["ECHO_HOME"];
    else process.env["ECHO_HOME"] = before;
    await rm(root, { recursive: true, force: true });
  }
  const store = new InMemoryDir();
  await store.write("skills/pdf/SKILL.md", "---\ndescription: 处理 PDF\n---\n正文");
  await store.write("skills/pdf/refs/form.md", "表单");
  const mem = await createAgent({ provider: PROVIDER, store, lock: new InMemoryStateLock(), allowNetwork: false, withoutMemory: true });
  await mountBuiltinTools(mem);
  await mem.start();
  expect([mem.skills.get("pdf")!.dir, mem.skills.get("pdf")!.files]).toEqual([undefined, []]);
  await mem.stop();
});
