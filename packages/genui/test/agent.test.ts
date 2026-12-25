import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, createProvider, createProviderStreams, toolOk, type AgentMessage, type Dialect, type Echo, type ModelTool, type Provider } from "@echo-agent/core";
import type { ProviderEvent } from "@echo-agent/core";
import { textTurn, type ScriptedTurn } from "@echo-agent/core/testing";
import { ECHO_BASE_CATALOG } from "../src/compiler/index.ts";
import { answerText, createUiSession, genuiEntry, UI_MESSAGE_SOURCE } from "../src/index.ts";
import { createQuickJSEngine } from "../src/quickjs/index.ts";
import { createAnswerView, type AnswerView, type UiBlockRuntime, type UiEngine, type UiNode } from "../src/runtime/index.ts";
import { FIXTURES } from "./fixtures.ts";

process.env["ECHO_HOME"] = mkdtempSync(join(tmpdir(), "echo-home-"));

type ModelInput = Parameters<Dialect["request"]>[1];

/** 假 provider：记下每次送模的输入，按顺序吐脚本，吐完说 "ok"。 */
function scriptedProvider(script: ScriptedTurn[], seen: ModelInput[]): Provider {
  let next = 0;
  const dialect: Dialect = {
    api: "fake",
    async *request(_model, context) {
      seen.push({ systemPrompt: context.systemPrompt, messages: [...context.messages], tools: [] });
      const turn = next < script.length ? script[next++]! : textTurn("ok");
      for (const ev of turn) {
        // 让流式真的分几拍到达。
        await new Promise((r) => setTimeout(r, 1));
        yield structuredClone(ev);
      }
    },
  };
  return createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(dialect),
  });
}

/** 一段回答切成多个 text_delta 发出。 */
function chunkedTurn(text: string, size = 24): ScriptedTurn {
  const evs: ProviderEvent[] = [{ type: "start" }, { type: "text_start" }];
  for (let i = 0; i < text.length; i += size) evs.push({ type: "text_delta", text: text.slice(i, i + size) });
  evs.push({ type: "text_end" });
  evs.push({ type: "done", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "end_turn", usage: null } });
  return evs;
}

let engine: UiEngine;
beforeAll(async () => {
  engine = await createQuickJSEngine();
});

const echos: Echo[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const e of echos.splice(0)) await e.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function start(script: ScriptedTurn[], tools: ModelTool[] = []) {
  const seen: ModelInput[] = [];
  const dir = mkdtempSync(join(tmpdir(), "genui-agent-"));
  dirs.push(dir);
  const echo = await createEcho({
    provider: scriptedProvider(script, seen),
    allowNetwork: false,
    stateDir: dir,
    withoutMemory: true,
    extensionDirs: [],
    workspace: dir,
    extensions: [genuiEntry()],
    agent: { tools },
  });
  echos.push(echo);
  await echo.start();
  return { echo, seen, dir };
}

const ANSWER = `Two people need 125 g of flour.\n\n\`\`\`ui\n${FIXTURES["recipe"]}\n\`\`\`\n\nDrag the slider to change it.`;

/** 客户端：订阅流式事件，边收边编、边画。每条回答一个 AnswerView。 */
function client(echo: Echo) {
  const session = createUiSession(echo.agent);
  const views: AnswerView[] = [];
  const log: string[] = [];
  let current: AnswerView | null = null;
  let final = false;
  echo.agent.subscribe((e) => {
    if (e.type === "message_start") {
      final = false;
      current = createAnswerView({
        engine,
        catalog: ECHO_BASE_CATALOG,
        host: session.handlers,
        onBlock: (rt) => rt.subscribe((p) => log.push(`${final ? "final" : "stream"}:${p.upsert.map((n) => n.type).join(",")}`)),
      });
      views.push(current);
    }
    if (e.type === "message_update") current?.update(answerText(e.message), false);
    if (e.type === "message_end" && e.message.role === "assistant") {
      final = true;
      current?.update(answerText(e.message), true, e.message.at);
    }
  });
  const runtimes = () => views.flatMap((v) => v.blocks);
  const nodes = (type: string): UiNode[] => runtimes().flatMap((rt) => [...rt.snapshot().nodes.values()].filter((n) => n.type === type));
  return { session, runtimes, log, nodes };
}

const lastUser = (input: ModelInput) => {
  const users = input.messages.filter((m) => m.role === "user");
  return users[users.length - 1];
};
const textOf = (m: { content: unknown } | undefined) =>
  m === undefined ? "" : typeof m.content === "string" ? m.content : (m.content as { type: string; text?: string }[]).map((b) => b.text ?? "").join("");

describe("echo:genui with a scripted model", () => {
  test("the system prompt teaches ui blocks with the catalog's components", async () => {
    const { echo, seen } = await start([textTurn("hi")]);
    await echo.send("hello");
    expect(seen[0]!.systemPrompt).toContain("# Generative UI");
    expect(seen[0]!.systemPrompt).toContain("<Slider label?: string, value: number, min: number, max: number");
  });

  test("the UI draws while the answer streams, and a button press becomes the next user message", async () => {
    const { echo, seen } = await start([chunkedTurn(ANSWER), textTurn("Here is the list.")]);
    const c = client(echo);
    await echo.send("How much flour for pancakes?");
    expect(c.log[0]!.startsWith("stream:")).toBe(true);
    expect(c.log[0]).toContain("Slider");

    const rt = c.runtimes()[0]!;
    expect(c.runtimes().length).toBe(1);
    expect(rt.blockId).toMatch(/^\d+-0$/);
    await rt.dispatch(c.nodes("Slider")[0]!.id, "onChange", [4]);
    await rt.dispatch(c.nodes("Button")[0]!.id, "onPress", []);
    for (let i = 0; i < 200 && (seen.length < 2 || !echo.agent.acceptsWork); i++) await new Promise((r) => setTimeout(r, 10));
    expect(seen.length).toBe(2);
    const user = echo.agent.state.messages.filter((m) => m.role === "user").at(-1)!;
    expect(user.role === "user" && user.source).toBe("human");
    expect(textOf(user)).toBe("Make a shopping list for 4 people");
  });

  test("a note waits for the next user message and goes in front of it in one run", async () => {
    const { echo, seen } = await start([chunkedTurn(`\`\`\`ui\n${FIXTURES["flights"]}\n\`\`\``), textTurn("Booked.")]);
    const c = client(echo);
    await echo.send("Flights?");
    await c.runtimes()[0]!.dispatch(c.nodes("Button")[0]!.id, "onPress", []);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen.length).toBe(1);
    expect(c.session.pendingNotes().length).toBe(1);
    await c.session.prompt("Book the one I picked");
    expect(seen.length).toBe(2);
    const msgs = echo.agent.state.messages;
    const iEnv = msgs.findIndex((m) => m.role === "environment" && m.source === UI_MESSAGE_SOURCE);
    const iUser = msgs.findIndex((m) => m.role === "user" && textOf(m) === "Book the one I picked");
    expect(iEnv).toBeGreaterThan(-1);
    expect(iEnv).toBe(iUser - 1);
    expect(textOf(msgs[iEnv])).toContain('"picked": "b"');
  });

  test("a block that does not compile is explained to the model in the next run, not in the transcript", async () => {
    const broken = "Here:\n```ui\n<Stack>\n  <Panel title=\"x\" />\n</Stack>\n```";
    const { echo, seen } = await start([textTurn(broken), textTurn("fixed"), textTurn("again")]);
    await echo.send("show me");
    await echo.send("thanks");
    const second = seen[1]!;
    const tail = second.messages[second.messages.length - 1]!;
    expect(textOf(tail)).toContain("Unknown component <Panel>");
    expect(echo.agent.state.messages.some((m) => textOf(m).includes("Unknown component"))).toBe(false);
    // 只跟一个 run：再下一个 run 不再带。
    await echo.send("ok");
    expect(seen[2]!.messages.some((m) => textOf(m).includes("Unknown component"))).toBe(false);
  });

  test("ui.tool runs the agent's tools: a press is told to the model with the user's next message, a refresh is not", async () => {
    const calls: unknown[] = [];
    const tool = (name: string, extra: Partial<ModelTool>): ModelTool => ({
      kind: "model",
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: async (p) => (calls.push([name, p]), toolOk(`${name} done`, { structuredContent: { rows: [1, 2, 3] } })),
      ...extra,
    });
    const block = `\`\`\`ui
const [n, setN] = useState(0)
const [err, setErr] = useState("")
useEffect(() => { ui.tool("lookup", { q: "tides" }).then((r) => setN(r.structured.rows.length)); ui.tool("save", {}).catch((e) => setErr(e.message)) }, [])
<Stack><Text>{n} rows {err}</Text><Button onPress={async () => { await ui.tool("save", { n }) }}>Save</Button><Button onPress={() => { null.x }}>Break</Button></Stack>
\`\`\``;
    const { echo, seen } = await start([chunkedTurn(block), textTurn("ok")], [tool("lookup", { refreshable: true }), tool("save", {})]);
    const c = client(echo);
    await echo.send("tides?");
    for (let i = 0; i < 100 && !c.nodes("#text").some((n) => String(n.props["value"]).includes("user action")); i++) await new Promise((r) => setTimeout(r, 5));
    const rt = c.runtimes()[0]!;
    // 自动那次：只读的调到了，要点了才行的一次都没跑，原因回到了界面里
    expect(calls).toEqual([["lookup", { q: "tides" }]]);
    expect(c.nodes("#text").map((n) => n.props["value"])).toContain("3 rows Tool 'save' can only be called from a user action such as onPress.");
    expect(c.session.pendingNotes()).toEqual([]);

    const [save, bad] = c.nodes("Button");
    await rt.dispatch(save!.id, "onPress", []);
    for (let i = 0; i < 100 && c.session.pendingNotes().length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    await rt.dispatch(bad!.id, "onPress", []);
    await rt.dispatch(bad!.id, "onPress", []);
    expect(calls.at(-1)).toEqual(["save", { n: 3 }]);
    // 结果没进对话，也没给它加「怎么在界面块里取」那一行
    expect(echo.agent.state.messages.some((m) => textOf(m).includes("save done"))).toBe(false);
    await c.session.prompt("what did I just do?");
    const told = seen.at(-1)!.messages.map((m) => textOf(m)).join("\n---\n");
    expect(told).toContain('- save {"n":3} → ok: save done');
    expect(told).not.toContain("ui.toolResult(\"host-");
    expect(told).not.toContain("- lookup");
    expect(told.match(/- onPress: /g)?.length).toBe(1); // 同一个原因只说一次
    expect(c.session.pendingNotes()).toEqual([]);
  });

  test("after the session is resumed from disk, the stored answer rebuilds the same UI", async () => {
    const { echo, dir } = await start([chunkedTurn(ANSWER)]);
    const c = client(echo);
    await echo.send("flour?");
    const live = c.runtimes()[0]!;
    const sessionId = echo.agent.state.sessionId!;
    const tree = (rt: UiBlockRuntime) =>
      [...rt.snapshot().nodes.values()].map((n) => JSON.stringify([n.id, n.type, n.props, n.events, n.children])).sort();
    const before = tree(live);
    await echo.stop();
    echos.splice(echos.indexOf(echo), 1);

    // 新进程那一侧：同一个状态目录、同一个会话 id，从盘上读回 transcript。
    const resumed = await createEcho({
      provider: scriptedProvider([], []),
      allowNetwork: false,
      stateDir: dir,
      sessionId,
      withoutMemory: true,
      extensionDirs: [],
      workspace: dir,
      extensions: [genuiEntry()],
    });
    echos.push(resumed);
    await resumed.start();
    expect(resumed.agent.state.sessionId).toBe(sessionId);
    const stored = resumed.agent.state.messages.find((m) => m.role === "assistant")!;
    const view = createAnswerView({ engine, catalog: ECHO_BASE_CATALOG, host: createUiSession(resumed.agent).handlers, messageAt: stored.at });
    view.update(answerText(stored), true, stored.at);
    const again = view.blocks[0]!;
    expect(again.blockId).toBe(live.blockId);
    expect(again.failure).toBeNull();
    expect(tree(again)).toEqual(before);
    expect(before.length).toBeGreaterThan(3);
  });
});
