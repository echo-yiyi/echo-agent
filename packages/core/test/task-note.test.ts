// 任务清单不再每次请求临时贴在末尾（2026-12-25，docs/decisions/implemented/2026-12-25-mechanism-review-fixes.md）。
// 建 / 改任务的结果本来就带全量清单；只有它不在模型看得到的对话里了，才补一条**进对话**的消息。

import { describe, expect, test } from "bun:test";
import { Agent, type AgentOptions } from "../src/agent.ts";
import { buildWorkingMessages } from "../src/compaction/view.ts";
import { mountBuiltinTools } from "../src/extension/builtin.ts";
import { toolResultMessage, userMessage, type AgentMessage, type Context } from "../src/messages.ts";
import type { StreamFn } from "../src/provider/types.ts";
import { SessionService } from "../src/session/service.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { createTasks, listTasks, taskSnapshot, updateTask, type TaskMap } from "../src/task/harness.ts";
import { renderList, renderTaskNote, taskNote } from "../src/task/tools.ts";
import { FAKE_MODEL, scriptedStreamFn, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import { registerTool } from "../src/tools/harness.ts";
import { toolOk, type ModelTool } from "../src/tools/types.ts";

/* ─────────────── 夹具 ─────────────── */

function capturing(turns: ScriptedTurn[]): { fn: StreamFn; requests: Context[] } {
  const inner = scriptedStreamFn(turns);
  const requests: Context[] = [];
  return { requests, fn: (m, c, o) => (requests.push(structuredClone(c)), inner(m, c, o)) };
}

async function agentWith(streamFunction: StreamFn, opts: Partial<AgentOptions> = {}): Promise<Agent> {
  const agent = new Agent({ model: { ...FAKE_MODEL, capabilities: { contextWindow: 1_000_000 } }, streamFunction, compaction: { reserveTokens: 100, keepRecentTokens: 20 }, ...opts });
  await mountBuiltinTools(agent);
  if (opts.sessionService !== undefined) await agent.start();
  return agent;
}

const NOTE = "# Task list";
const notesIn = (messages: readonly AgentMessage[]): AgentMessage[] => messages.filter((m) => m.role === "environment" && m.source === "task");
const isPrefix = (a: Context, b: Context): boolean => JSON.stringify(b.messages.slice(0, a.messages.length)) === JSON.stringify(a.messages);

/* ─────────────── 判据本身 ─────────────── */

describe("taskNote", () => {
  const tasks = (): TaskMap => {
    const t: TaskMap = new Map();
    createTasks(t, [{ title: "甲" }, { title: "乙" }]);
    return t;
  };
  const result = (t: TaskMap, name = "TaskUpdate", isError = false): AgentMessage => toolResultMessage("c", name, `#1 → in_progress\n\n${renderList(listTasks(t))}`, isError);

  test("没有待办就不补；视图里没有清单才补", () => {
    expect(taskNote(new Map(), [])).toBeNull();
    const done: TaskMap = new Map();
    createTasks(done, [{ title: "做完了", status: "done" }]);
    expect(taskNote(done, [])).toBeNull();
    const t = tasks();
    const note = taskNote(t, [userMessage("问")]);
    expect(note).toMatchObject({ role: "environment", source: "task" });
    expect(taskNote(t, [note!])).toBeNull(); // 补过的那条在，就不再补
  });

  test("建 / 改任务的结果带着现行清单就不补；看的是最近那份——清单又变了、或只剩占位，就补", () => {
    const t = tasks();
    const first = result(t, "TaskCreate");
    expect(taskNote(t, [first, userMessage("别的")])).toBeNull();
    const id = listTasks(t)[0]!.id;
    updateTask(t, id, { status: "in_progress" }); // 工具之外的人改的：对话里没有这份
    expect(taskNote(t, [first])).not.toBeNull();
    const second = result(t);
    expect(taskNote(t, [first, second])).toBeNull();
    updateTask(t, id, { status: "pending" }); // 改回去：旧的那份恰好对得上，但最近一份说的是另一回事
    expect(taskNote(t, [first, second])).not.toBeNull();
    // 正文被清成占位：看不见了
    expect(taskNote(t, buildWorkingMessages([userMessage("q"), first, userMessage("n")], { spans: [], clearedBefore: 2 }))).not.toBeNull();
  });

  test("失败的改动、带过滤的 TaskList 不算一份清单，接着往前找；全量的 TaskList 算", () => {
    const t = tasks();
    const good = result(t);
    expect(taskNote(t, [good, toolResultMessage("c2", "TaskUpdate", "Unknown task '9'", true)])).toBeNull();
    expect(taskNote(t, [good, toolResultMessage("c3", "TaskList", "○ #1 甲", false)])).toBeNull();
    expect(taskNote(t, [toolResultMessage("c4", "TaskList", renderList(listTasks(t)), false)])).toBeNull();
    expect(taskNote(t, [toolResultMessage("c5", "TaskList", "○ #1 甲", false)])).not.toBeNull();
  });

  test("补的内容：在做的与能开始的，做完的不带；各自截断并报还有几个", () => {
    const t: TaskMap = new Map();
    createTasks(t, [{ title: "做完了", status: "done" }, { title: "在做", status: "in_progress" }, ...Array.from({ length: 12 }, (_, i) => ({ title: `待办${i}` }))]);
    const text = renderTaskNote(taskSnapshot(t));
    expect(text).toContain("在做");
    expect(text).not.toContain("做完了");
    expect(text).toContain("…and 2 more");
  });
});

/* ─────────────── 接到 Agent 上 ─────────────── */

test("挂着清单时每次请求都以上一次的消息开头、逐字不变；清单在建任务的结果里，不另外补", async () => {
  const { fn, requests } = capturing([toolTurn("t1", "TaskCreate", { tasks: [{ title: "把 M6 做完" }] }), textTurn("建好了"), textTurn("two"), textTurn("three")]);
  const agent = await agentWith(fn);
  await agent.prompt("规划一下");
  await agent.prompt("继续");
  await agent.prompt("再继续");
  expect(requests).toHaveLength(4);
  for (let i = 1; i < requests.length; i++) expect(isPrefix(requests[i - 1]!, requests[i]!)).toBe(true);
  expect(JSON.stringify(requests[3]!.messages)).toContain("把 M6 做完");
  expect(notesIn(agent.messages)).toEqual([]);
  await agent.dispose();
});

test("压缩折掉了清单：下一次请求之前补一条进对话，只补一次，之后照样只往后接", async () => {
  const { fn, requests } = capturing([
    toolTurn("t1", "TaskCreate", { tasks: [{ title: "把 M6 做完" }] }),
    textTurn("x".repeat(4_000)),
    textTurn("mid"),
    textTurn("<summary>SUM</summary>"),
    textTurn("three"),
    textTurn("four"),
  ]);
  const agent = await agentWith(fn);
  await agent.prompt("规划一下");
  await agent.prompt("second");
  const r = await agent.compact();
  expect(r.kind === "done" && r.stages).toContain("summary");
  expect(notesIn(agent.messages)).toEqual([]); // 压缩本身不补：等到真要调模型
  await agent.prompt("third");
  await agent.prompt("fourth");
  expect(notesIn(agent.messages)).toHaveLength(1);
  expect(JSON.stringify(requests[4]!.messages.at(-1))).toContain(NOTE);
  expect(JSON.stringify(requests[4]!.messages.at(-1))).toContain("把 M6 做完");
  expect(isPrefix(requests[4]!, requests[5]!)).toBe(true);
  await agent.dispose();
});

test("/clear 之后清单还在、对话里没有：下一句前补上；续会话时对话里有就不补", async () => {
  const store = new InMemoryDir();
  const session = () => ({ sessionService: new SessionService(store), sessionId: "s1" });
  const a = await agentWith(scriptedStreamFn([toolTurn("t1", "TaskCreate", { tasks: [{ title: "把 M6 做完" }] }), textTurn("ok")]), session());
  await a.prompt("go");
  await a.stop();
  const { fn, requests } = capturing([textTurn("one"), textTurn("two")]);
  const b = await agentWith(fn, { ...session(), tasks: [{ title: "把 M6 做完" }] }); // 低层 Agent 没接任务的存储：清单照样给
  await b.prompt("续上");
  expect(notesIn(b.messages)).toEqual([]);
  b.reset();
  await b.prompt("清空之后");
  expect(notesIn(b.messages)).toHaveLength(1);
  expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain(NOTE);
  await b.stop();
});

test("门控读本轮菜单：turn_start 里才注册的 TaskList，本轮不提清单、下一轮一起出现", async () => {
  const { fn, requests } = capturing([toolTurn("t1", "TaskList", {}), textTurn("ok")]);
  const fake: ModelTool = { kind: "model", name: "TaskList", label: "TaskList", description: "d", parameters: { type: "object" }, execute: async () => toolOk("") };
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, tasks: [{ title: "把 M6 做完" }] });
  let registered = false;
  agent.subscribe((e) => {
    if (e.type === "turn_start" && !registered) {
      registered = true;
      registerTool(agent.tools, fake);
    }
  });
  await agent.prompt("go");
  expect(requests[0]!.tools).toEqual([]);
  expect(JSON.stringify(requests[0]!.messages)).not.toContain(NOTE);
  expect(requests[1]!.tools.map((t) => t.name)).toEqual(["TaskList"]);
  expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain(NOTE);
});

test("fresh 子 agent 不补父的清单，哪怕把 TaskList 给了它", async () => {
  const childSeen: string[] = [];
  const parent = scriptedStreamFn([toolTurn("c1", "TaskCreate", { tasks: [{ title: "PARENT-TASK" }] }), toolTurn("c2", "subagent", { prompt: "CHILD do it", tools: ["TaskList"] }), textTurn("done")]);
  const child = scriptedStreamFn([toolTurn("k1", "report", { status: "done", summary: "ok" }), textTurn("bye")]);
  const agent = await agentWith((m, c, o) => {
    const isChild = c.messages.some((x) => x.role === "user" && JSON.stringify(x).includes("CHILD do it"));
    if (isChild) childSeen.push(JSON.stringify(c.messages));
    return (isChild ? child : parent)(m, c, o);
  });
  await agent.prompt("go");
  expect(childSeen.length).toBeGreaterThan(0);
  expect(childSeen.join()).not.toContain("PARENT-TASK");
  await agent.dispose();
});
