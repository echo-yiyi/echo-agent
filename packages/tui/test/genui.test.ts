// 终端渲染端（生成式 UI 设计 §11 R3 的验收 ①②③）：
// ① 流式输出带界面块的回答，终端在回答结束前就画出第一个组件；
// ② 按编号点按钮后，下一轮输入是 `source: "human"` 的用户消息，正文等于 `ui.send()` 的参数；
// ③ `ui.note()` 之后用户再说话，只开一轮，transcript 里环境消息在用户消息之前。
//
// 走真装配（`createEcho` + `genuiEntry()`）与真沙箱（QuickJS），只有 provider 是脚本。

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, createProvider, createProviderStreams, type AgentMessage, type Dialect, type Echo, type Provider, type ProviderEvent } from "@echo-agent/core";
import { textTurn, type ScriptedTurn } from "@echo-agent/core/testing";
import { answerText, genuiEntry, UI_MESSAGE_SOURCE } from "@echo-agent/genui";
import { runTui } from "../src/app.ts";
import { fakeTui } from "../src/testing.ts";

process.env["ECHO_HOME"] = mkdtempSync(join(tmpdir(), "echo-tui-genui-home-"));

const echos: Echo[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const e of echos.splice(0)) await e.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 一段回答切成多个 text_delta；`pauseAfter` 处停下，等 `gate` 放行再接着吐。 */
function chunkedTurn(text: string, pauseAfter?: string): { turn: ScriptedTurn; pauseAt: number } {
  const evs: ProviderEvent[] = [{ type: "start" }, { type: "text_start" }];
  const cut = pauseAfter === undefined ? -1 : text.indexOf(pauseAfter) + pauseAfter.length;
  let pauseAt = -1;
  const pieces = cut > 0 ? [text.slice(0, cut), text.slice(cut)] : [text];
  for (const [pi, piece] of pieces.entries()) {
    for (let i = 0; i < piece.length; i += 20) evs.push({ type: "text_delta", text: piece.slice(i, i + 20) });
    if (pi === 0 && pieces.length > 1) pauseAt = evs.length;
  }
  evs.push({ type: "text_end" });
  evs.push({ type: "done", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "end_turn", usage: null } });
  return { turn: evs, pauseAt };
}

function scriptedProvider(script: { turn: ScriptedTurn; pauseAt: number }[], gate: Promise<void>, calls: { n: number }): Provider {
  const dialect: Dialect = {
    api: "fake",
    async *request() {
      const t = script[calls.n++] ?? { turn: textTurn("ok"), pauseAt: -1 };
      for (const [i, ev] of t.turn.entries()) {
        if (i === t.pauseAt) await gate;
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

async function start(script: { turn: ScriptedTurn; pauseAt: number }[], gate: Promise<void> = Promise.resolve()) {
  const dir = mkdtempSync(join(tmpdir(), "tui-genui-"));
  dirs.push(dir);
  const calls = { n: 0 };
  const echo = await createEcho({
    provider: scriptedProvider(script, gate, calls),
    allowNetwork: false,
    withoutMemory: true,
    extensionDirs: [],
    stateDir: dir,
    workspace: dir,
    extensions: [genuiEntry()],
  });
  echos.push(echo);
  await echo.start();
  return { echo, calls };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ui?: { screen: () => string }, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out; screen:\n${ui?.screen() ?? ""}`);
    await sleep(5);
  }
}
const idle = (echo: Echo) => echo.agent.acceptsWork;
function quit(ui: ReturnType<typeof fakeTui>): void {
  ui.feed(String.fromCharCode(3));
  ui.feed(String.fromCharCode(4));
}

const RIGHT = "\x1b[C";
const TAB = "\t";

const CALCULATOR = [
  "Here is a calculator.",
  "",
  "```ui",
  "const [people, setPeople] = useState(2)",
  '<Stack gap="m">',
  '  <Slider label="People" value={people} min={1} max={8} onChange={setPeople} />',
  "  <Text>Flour {people * 100} g</Text>",
  "  <Button onPress={() => ui.send(`Make a shopping list for ${people} people`)}>Shopping list</Button>",
  "</Stack>",
  "```",
  "",
  "Flour is 100 g per person.",
].join("\n");

test("流式时组件在回答写完前就画出来；按编号点按钮，下一轮是用户消息", async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const { echo, calls } = await start([chunkedTurn(CALCULATOR, "onChange={setPeople} />\n"), { turn: textTurn("Here is the list."), pauseAt: -1 }], gate);
  const ui = fakeTui();
  const done = runTui({ agent: echo.agent, ui });
  await sleep(10);
  ui.feed("make a calculator");
  ui.feed("\r");

  // ① 停在 Slider 那一行之后：滑块已经在屏幕上，回答的结尾还没到。
  await until(() => ui.screen().includes("People"), ui);
  expect(ui.screen()).not.toContain("Flour is 100 g per person.");
  expect(ui.screen()).not.toContain("```");
  open();
  await until(() => ui.screen().includes("Flour is 100 g per person.") && ui.screen().includes("Shopping list") && idle(echo), ui);
  expect(ui.screen()).toContain("Flour 200 g");
  expect(ui.screen()).toContain("按 Tab 操作上面的界面");

  // 进入界面，滑块右移一档，界面跟着变。
  ui.feed(TAB);
  ui.feed(RIGHT);
  await until(() => ui.screen().includes("Flour 300 g"), ui);

  // ② 数字 2 = 第二个可操作的控件（按钮）：直接按下，发出一句用户的话。
  ui.feed("2");
  await until(() => calls.n === 2 && idle(echo) && ui.screen().includes("Here is the list."), ui);
  const users = echo.agent.state.messages.filter((m): m is Extract<AgentMessage, { role: "user" }> => m.role === "user");
  const last = users.at(-1)!;
  expect(last.source).toBe("human");
  expect(last.content.map((b) => (b.type === "text" ? b.text : "")).join("")).toBe("Make a shopping list for 3 people");
  expect(ui.screen()).toContain("Make a shopping list for 3 people"); // 也显示成用户行

  quit(ui);
  expect(await done).toBe(0);
});

test("中途说明后面紧跟界面块：两段不粘在一起，组件照样画出来", async () => {
  const answer = CALCULATOR.slice(CALCULATOR.indexOf("```ui"));
  const turn: ScriptedTurn = [
    { type: "start" },
    { type: "text_start", phase: "commentary" }, { type: "text_delta", text: "Checking the recipe first." }, { type: "text_end" },
    { type: "text_start", phase: "final_answer" }, { type: "text_delta", text: answer }, { type: "text_end" },
    { type: "done", message: { role: "assistant", content: [{ type: "text", text: "Checking the recipe first.", phase: "commentary" }, { type: "text", text: answer, phase: "final_answer" }], stopReason: "end_turn", usage: null } },
  ];
  const { echo } = await start([{ turn, pauseAt: -1 }]);
  const ui = fakeTui();
  const done = runTui({ agent: echo.agent, ui });
  await sleep(10);
  ui.feed("make a calculator");
  ui.feed("\r");
  await until(() => ui.screen().includes("Flour 200 g") && idle(echo), ui);
  expect(ui.screen()).toContain("Checking the recipe first.");
  expect(ui.screen()).not.toContain("```");
  // 报编译问题用的那一份文字与终端画的是同一个
  const reply = echo.agent.state.messages.at(-1)!;
  expect(answerText(reply)).toBe(`Checking the recipe first.\n\n${answer}`);

  quit(ui);
  expect(await done).toBe(0);
});

const PICKER = [
  "Pick one.",
  "",
  "```ui",
  'const [pick, setPick] = useState("a")',
  "<Select",
  '  label="Size"',
  "  value={pick}",
  '  options={[{ value: "a", label: "Small" }, { value: "b", label: "Large" }]}',
  "  onChange={(v) => { setPick(v); ui.note({ size: v }) }}",
  "/>",
  "```",
].join("\n");

test("note 之后用户再说话：只开一轮，环境消息在用户消息之前", async () => {
  const { echo, calls } = await start([chunkedTurn(PICKER), { turn: textTurn("Large it is."), pauseAt: -1 }]);
  const ui = fakeTui();
  const done = runTui({ agent: echo.agent, ui });
  await sleep(10);
  ui.feed("pick a size");
  ui.feed("\r");
  await until(() => ui.screen().includes("Small") && idle(echo));

  ui.feed(TAB);
  ui.feed(RIGHT); // Small → Large，同时 ui.note
  await until(() => /◉ Large/.test(ui.screen()));
  ui.feed("\x1b"); // Esc 回到输入行
  await sleep(10);
  expect(calls.n).toBe(1); // note 不开轮

  ui.feed("go with that");
  ui.feed("\r");
  await until(() => calls.n === 2 && idle(echo) && ui.screen().includes("Large it is."));
  const msgs = echo.agent.state.messages;
  const userIdx = msgs.findIndex((m) => m.role === "user" && m.content.some((b) => b.type === "text" && b.text === "go with that"));
  const env = msgs[userIdx - 1]!;
  expect(env.role).toBe("environment");
  expect(env.role === "environment" ? env.source : "").toBe(UI_MESSAGE_SOURCE);
  expect(calls.n).toBe(2);

  quit(ui);
  expect(await done).toBe(0);
});

test("界面块写进去的终端控制序列不会到达屏幕", async () => {
  const evil = ["```ui", '<Text>{"safe\\u001b[2Jtext\\u001b]0;pwned\\u0007"}</Text>', "```"].join("\n");
  const { echo } = await start([chunkedTurn(evil)]);
  const ui = fakeTui();
  const done = runTui({ agent: echo.agent, ui });
  await sleep(10);
  ui.feed("hi");
  ui.feed("\r");
  await until(() => ui.screen().includes("safe") && idle(echo));
  expect(ui.screen()).not.toContain("\x1b[2J");
  expect(ui.screen()).not.toContain("pwned\x07");
  quit(ui);
  expect(await done).toBe(0);
});
