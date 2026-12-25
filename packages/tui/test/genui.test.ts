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
import { createEcho, createProvider, createProviderStreams, toolOk, type AgentMessage, type Dialect, type Echo, type ModelTool, type PermissionPolicy, type Provider, type ProviderEvent } from "@echo-agent/core";
import { textTurn, type ScriptedTurn } from "@echo-agent/core/testing";
import { answerText, genuiEntry, UI_MESSAGE_SOURCE } from "@echo-agent/genui";
import { runTui } from "../src/app.ts";
import { stepDate } from "../src/genui.ts";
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

async function start(script: { turn: ScriptedTurn; pauseAt: number }[], gate: Promise<void> = Promise.resolve(), agent: { tools?: ModelTool[]; permission?: PermissionPolicy } = {}) {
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
    agent,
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

/** 开一段对话，让回答带着这个界面块画出来。 */
async function show(block: string, agent: { tools?: ModelTool[]; permission?: PermissionPolicy } = {}) {
  const { echo, calls } = await start([chunkedTurn(["```ui", block, "```"].join("\n")), { turn: textTurn("Noted."), pauseAt: -1 }], undefined, agent);
  const ui = fakeTui();
  const done = runTui({ agent: echo.agent, ui });
  await sleep(10);
  ui.feed("go");
  ui.feed("\r");
  return { echo, calls, ui, close: async () => (quit(ui), expect(await done).toBe(0)) };
}
const lookup = (seen: unknown[], extra: Partial<ModelTool> = {}): ModelTool => ({
  kind: "model",
  name: "lookup",
  label: "lookup",
  description: "look something up",
  parameters: { type: "object", properties: { q: { type: "string" } } },
  execute: async (p) => (seen.push(p), toolOk("2 rows", { structuredContent: { rows: [1, 2] } })),
  ...extra,
});

test("按钮直接调工具：要问人的先摆出来，放行后结果只到界面，不进对话", async () => {
  const seen: unknown[] = [];
  const { echo, calls, ui, close } = await show(
    `const [n, setN] = useState(0)
<Stack><Text>rows: {n}</Text><Button onPress={async () => { const r = await ui.tool("lookup", { q: "tides" }); setN(r.structured.rows.length) }}>Look up</Button></Stack>`,
    { tools: [lookup(seen)], permission: { responder: "host", askTimeoutMs: null, authorize: () => ({ kind: "ask", reason: "check with the user" }) } },
  );
  await until(() => ui.screen().includes("Look up") && idle(echo), ui);
  ui.feed(TAB);
  ui.feed("\r");
  await until(() => ui.screen().includes("允许 lookup？"), ui);
  expect(ui.screen()).toContain("tides"); // 参数看得见
  expect(seen).toEqual([]);
  ui.feed("y");
  await until(() => ui.screen().includes("rows: 2"), ui);
  expect(seen).toEqual([{ q: "tides" }]);
  expect(calls.n).toBe(1); // 没有因此多开一轮
  expect(echo.agent.state.messages.some((m) => m.role === "toolResult")).toBe(false);
  await close();
});

test("界面自己定时调的工具被拒：原因给界面，不往对话里一行行写 [拒绝]", async () => {
  const { echo, ui, close } = await show(
    `const [err, setErr] = useState("")
useEffect(() => { ui.tool("lookup", {}).catch((e) => setErr("failed")) }, [])
<Text>status {err}</Text>`,
    { tools: [lookup([], { refreshable: true })], permission: { responder: "host", askTimeoutMs: null, authorize: () => ({ kind: "deny", reason: "not today" }) } },
  );
  await until(() => ui.screen().includes("status failed") && idle(echo), ui);
  expect(ui.screen()).not.toContain("[拒绝]");
  await close();
});

test("一次操作出错：界面还在，下面多一行提示，下一次操作撤掉", async () => {
  const { echo, ui, close } = await show(`const [n, setN] = useState(0)
<Stack><Button onPress={() => { null.x }}>Broken</Button><Button onPress={() => setN(n + 1)}>Count {n}</Button></Stack>`);
  await until(() => ui.screen().includes("Count 0") && idle(echo), ui);
  ui.feed(TAB);
  ui.feed("1");
  await until(() => ui.screen().includes("（这个操作没能执行）"), ui);
  expect(ui.screen()).toContain("Broken");
  ui.feed("2");
  await until(() => ui.screen().includes("Count 1"), ui);
  expect(ui.screen()).not.toContain("（这个操作没能执行）");
  await close();
});

test("style 在终端里：颜色换成最接近的终端颜色，接近黑白灰的忽略，粗体 / 下划线照画，往里继承", async () => {
  const { echo, ui, close } = await show(`<Stack style={{ padding: 20, background: "#102030", color: "#e11d48" }}>
  <Text>inherits-red</Text>
  <Text style={{ color: "$positive", fontWeight: 700 }}>own-green</Text>
  <Text style={{ color: "#7c3aed", textDecoration: "underline" }}>purple</Text>
  <Text style={{ color: "#f8fafc" }}>near-white</Text>
  <Text tone="muted">tone-wins</Text>
</Stack>`);
  await until(() => ui.screen().includes("tone-wins") && idle(echo), ui);
  const s = ui.screen();
  expect(s).toContain("\x1b[31minherits-red\x1b[39m");
  expect(s).toContain("\x1b[1m\x1b[32mown-green\x1b[39m\x1b[22m");
  expect(s).toContain("\x1b[4m\x1b[35mpurple\x1b[39m\x1b[24m");
  expect(s).toContain("\x1b[31mnear-white\x1b[39m"); // 自己的颜色认不出来，用外层的
  expect(s).toContain("\x1b[2mtone-wins\x1b[22m");
  await close();
});

test("定时器：整块在屏幕里才走；滚出去就停，回来接着走；/clear 之后不再走", async () => {
  const seen: unknown[] = [];
  const { echo, ui, close } = await show(
    `const [n, setN] = useState(0)
useEffect(() => { const id = setInterval(() => { setN((x) => x + 1); ui.tool("lookup", { q: "tick" }) }, 1000); return () => clearInterval(id) }, [])
<Text>tick {n}</Text>`,
    { tools: [lookup(seen, { refreshable: true })] },
  );
  await until(() => ui.screen().includes("tick 0") && idle(echo), ui);
  await until(() => ui.screen().includes("tick 1"), ui);
  // 终端变矮：这一块滚到屏幕上方去了
  const terminal = ui.terminal as unknown as { rows: number };
  const rows = terminal.rows;
  terminal.rows = 3;
  ui.screen();
  await sleep(10);
  const at = seen.length;
  await sleep(1300);
  ui.screen();
  expect(seen.length).toBe(at);
  terminal.rows = rows;
  await until(() => (ui.screen(), seen.length > at), ui);
  ui.feed("\x1b"); // 不在界面焦点里，等于空操作
  ui.feed("/clear");
  ui.feed("\r");
  await until(() => !ui.screen().includes("tick "), ui);
  const cleared = seen.length;
  await sleep(1200);
  expect(seen.length).toBe(cleared);
  await close();
}, 15_000);

/** 屏幕上的字，去掉颜色。 */
const plain = (ui: ReturnType<typeof fakeTui>) => ui.screen().replace(/\x1b\[[0-9;]*m/g, "");

test("展示类组件在终端里都画得出来：卡片有边框，网格并排，列表、时间线、提示框、图表各有样子", async () => {
  const { echo, ui, close } = await show(`<Stack>
  <Card title="Trip" subtitle="3 days"><Text>Lisbon</Text></Card>
  <Grid columns={2}><Stat label="Orders" value={1204} delta="+4%" /><Stat label="Refunds" value={31} delta="-9%" /></Grid>
  <Progress label="Packed" value={1} max={4} />
  <List items={[{ icon: "plane", title: "Flight", subtitle: "9:40", trailing: <Badge tone="warning">Late</Badge> }, { title: "Hotel", trailing: "$120" }]} />
  <Timeline items={[{ title: "Ordered", time: "Mon", status: "done" }, { title: "Shipped", status: "current" }]} />
  <Callout tone="warning" title="Careful">Bring cash</Callout>
  <Chart kind="pie" data={[{ label: "Rent", value: 75 }, { label: "Food", value: 25 }]} />
  <Chart kind="line" series={[{ key: "a", label: "Plan" }, { key: "b", label: "Real" }]} data={[{ label: "Q1", a: 1, b: 8 }, { label: "Q2", a: 2, b: 7 }]} />
  <Table columns={[{ key: "n", label: "Name" }, { key: "s", label: "State" }]} rows={[{ n: "Rent", s: <Badge>Paid</Badge> }]} />
</Stack>`);
  await until(() => plain(ui).includes("Paid") && idle(echo), ui);
  const s = plain(ui);
  expect(s).toMatch(/╭─ Trip ─+╮/);
  expect(s).toMatch(/│ 3 days +│/);
  expect(s).toMatch(/Orders +Refunds/); // 并排
  expect(s).toMatch(/1204 {2}▲ \+4% +31 {2}▼ -9%/);
  expect(s).toMatch(/Packed {2}█+░+ 25%/);
  expect(s).toMatch(/✈ Flight +‹Late›/);
  expect(s).toMatch(/• Hotel +\$120/);
  expect(s).toContain("● Mon  Ordered");
  expect(s).toContain("◉ Shipped");
  expect(s).toMatch(/┃ Careful\s+▎ ┃ Bring cash/);
  expect(s).toMatch(/Rent █+ +75 · 75%/);
  expect(s).toMatch(/Real\s+▎ █▇/); // 两条线同一把尺
  expect(s).toMatch(/Rent +│ ‹Paid›/);
  await close();
});

test("输入类组件在终端里能操作：标签页 ←→，折叠回车，勾选空格，日期分段调，多行输入回车换行", async () => {
  const { echo, ui, close } = await show(`const [tab, setTab] = useState("a"); const [open, setOpen] = useState(false); const [on, setOn] = useState(false)
const [d, setD] = useState("2026-01-31"); const [t, setT] = useState("")
<Stack>
  <Tabs value={tab} tabs={[{ value: "a", label: "One" }, { value: "b", label: "Two" }]} onChange={setTab}><Text>panel-{tab}</Text></Tabs>
  <Collapse title="More" open={open} onChange={setOpen}><Button onPress={() => {}}>Inside</Button></Collapse>
  <Checkbox label="Passport" value={on} onChange={setOn} />
  <DatePicker label="Day" value={d} onChange={setD} />
  <TextArea label="Notes" value={t} onChange={setT} />
</Stack>`);
  await until(() => plain(ui).includes("panel-a") && idle(echo), ui);
  const see = (text: string) => until(() => plain(ui).includes(text), ui);
  expect(plain(ui)).not.toContain("Inside");
  ui.feed(TAB);
  ui.feed(RIGHT);
  await see("panel-b");
  ui.feed(TAB);
  ui.feed("\r");
  await see("[ Inside ]");
  ui.feed(TAB); // 展开后里面的按钮排在后面
  ui.feed(TAB);
  ui.feed(" ");
  await see("[x] Passport");
  ui.feed(TAB);
  ui.feed("\r"); // 年 → 月
  ui.feed(RIGHT);
  await see("2026-02-28");
  ui.feed(TAB);
  for (const k of ["h", "i", "\r", "y"]) {
    ui.feed(k);
    await sleep(20);
  }
  expect(plain(ui)).toMatch(/│ hi\s+▎ │ y/);
  await close();
});

test("日期时间按段加减：进位照日历，夹在 min / max 之间，没选过先落在现在", () => {
  const now = new Date(2026, 11, 24, 9, 41);
  expect(stepDate("2026-12-31", "date", 2, 1)).toBe("2027-01-01");
  expect(stepDate("2024-02-29", "date", 0, 1)).toBe("2025-02-28");
  expect(stepDate("23:55", "time", 1, 1)).toBe("00:00");
  expect(stepDate("2026-03-05T14:30", "datetime", 3, -1)).toBe("2026-03-05T13:30");
  expect(stepDate("2026-03-05", "date", 2, -1, { min: "2026-03-05" })).toBe("2026-03-05");
  expect(stepDate("", "datetime", 0, 1, {}, now)).toBe("2026-12-24T09:45");
  expect(stepDate("2026-99-99", "date", 0, 1, {}, now)).toBe("2026-12-24");
});
