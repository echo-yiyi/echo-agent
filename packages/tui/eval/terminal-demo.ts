/**
 * 终端渲染端的真实模型演示：真 DeepSeek、真 `runTui`（假终端只负责收屏幕行），按脚本敲键，
 * 每一步把屏幕（带 SGR 颜色）存成一帧，最后转成一页 HTML，方便截图对照。
 *
 *   bun packages/tui/eval/terminal-demo.ts --out <目录> [--scenario recipe|pick] [--model deepseek-flash] [--width 100]
 *
 * 凭据：`DEEPSEEK_API_KEY`，没有就读 `~/.echo/credentials.json` 的 `deepseek.apiKey`。会花钱。
 * 状态与 ECHO_HOME 都放临时目录，不碰本机的 `~/.echo` 会话。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, deepseekProvider } from "@echo-agent/core";
import { genuiEntry } from "@echo-agent/genui";
import { runTui } from "../src/app.ts";
import { fakeTui } from "../src/testing.ts";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
const OUT = opt("out");
if (OUT === undefined) throw new Error("usage: terminal-demo.ts --out <dir> [--model id] [--width n]");
const MODEL = opt("model") ?? "deepseek-flash";
const WIDTH = Number(opt("width") ?? "100");

if (process.env["DEEPSEEK_API_KEY"] === undefined) {
  const creds = JSON.parse(readFileSync(join(homedir(), ".echo", "credentials.json"), "utf8")) as { deepseek?: { apiKey?: string } };
  const key = creds.deepseek?.apiKey;
  if (key === undefined) throw new Error("no DeepSeek key");
  process.env["DEEPSEEK_API_KEY"] = key;
}
const home = mkdtempSync(join(tmpdir(), "genui-term-home-"));
process.env["ECHO_HOME"] = home;
const state = mkdtempSync(join(tmpdir(), "genui-term-state-"));

const echo = await createEcho({
  provider: deepseekProvider(),
  model: MODEL,
  stateDir: state,
  withoutMemory: true,
  extensionDirs: [],
  workspace: state,
  extensions: [genuiEntry()],
});
await echo.start();

const ui = fakeTui();
(ui.terminal as unknown as { columns: number; rows: number }).columns = WIDTH;
(ui.terminal as unknown as { columns: number; rows: number }).rows = 40;
const done = runTui({ agent: echo.agent, ui });

const frames: { title: string; lines: string[] }[] = [];
const snap = (title: string) => {
  frames.push({ title, lines: ui.lines(WIDTH) });
  console.log(`frame: ${title}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 120_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out; screen:\n${ui.screen().replace(/\x1b\[[0-9;]*m/g, "")}`);
    await sleep(20);
  }
};
const screen = () => ui.screen();
const idle = () => echo.agent.acceptsWork;
const typeLine = (text: string) => {
  ui.feed(text);
  ui.feed("\r");
};

const SCENARIOS: Record<string, { prompt: string; adjust: boolean }> = {
  recipe: {
    prompt: "我要做松饼，基础配方是 2 人份：面粉 125 克、鸡蛋 2 个、牛奶 120 毫升。帮我做个能按人数调整用量的工具，再给我一个生成购物清单的按钮。",
    adjust: true,
  },
  pick: {
    prompt: "今晚吃什么？在川菜、日料、意大利菜里帮我选。做个界面让我点选，选定后让你给我推荐三道具体的菜。",
    adjust: false,
  },
};
const SC = SCENARIOS[opt("scenario") ?? "recipe"];
if (SC === undefined) throw new Error(`unknown scenario; one of ${Object.keys(SCENARIOS).join(", ")}`);
const plain = () => screen().replace(/\x1b\[[0-9;]*m/g, "");
const userCount = () => echo.agent.state.messages.filter((m) => m.role === "user").length;
/** 屏幕上有已经画出来的组件（界面行里不是占位字）。 */
const drawn = () => plain().split("\n").some((l) => l.startsWith("▎ ") && !l.includes("正在生成界面") && l.trim() !== "▎");

try {
  await sleep(50);
  typeLine(SC.prompt);
  // 刚回车时 run 还没开始，acceptsWork 仍是 true；先等它真的跑起来，再等组件画出或回答写完。
  await until(() => !idle());
  await until(() => drawn() || idle());
  snap(idle() ? "回答已经写完（这次流得太快，没抓到中途）" : "流式中：组件已经画出来，回答还在写");
  await until(() => idle() && screen().includes("Tab"));
  snap("回答写完：Markdown + 终端里的界面");
  ui.feed("\t");
  await sleep(30);
  snap("按 Tab 进入界面：控件带编号，焦点在第一个控件");
  if (SC.adjust) {
    for (let i = 0; i < 3; i++) {
      ui.feed("\x1b[C");
      await sleep(30);
    }
    await sleep(60);
    snap("→ 三下：滑块加三档，数字跟着重算（沙箱里算的）");
  }
  // 按钮：按编号逐个按，直到有一个把话发了出去（开下一轮）。
  const before = userCount();
  const tried: string[] = [];
  for (let k = 0; k < 4 && userCount() === before; k++) {
    if (!screen().includes("Esc 回到输入行")) {
      ui.feed("\t");
      await sleep(30);
    }
    let buttons = [...plain().matchAll(/(\d) \[ /g)].map((x) => x[1]!).filter((d) => !tried.includes(d));
    if (buttons.length === 0 && k === 0) {
      // 按钮还不能按（常见：先选一项才放行）：在第一个控件上按 → 选一项。
      ui.feed("\x1b[C");
      await sleep(80);
      snap("→：在第一个控件上选了一项，按钮变成可按");
      buttons = [...plain().matchAll(/(\d) \[ /g)].map((x) => x[1]!).filter((d) => !tried.includes(d));
    }
    const digit = buttons[0];
    if (digit === undefined) break;
    tried.push(digit);
    ui.feed(digit);
    await sleep(250);
    snap(userCount() > before ? `按数字 ${digit}：按钮把一句话当用户的话发出去，开了下一轮` : `按数字 ${digit}：按钮只改了界面里的状态，没有发消息`);
  }
  if (userCount() > before) {
    await until(() => idle(), 180_000);
    await sleep(100);
    snap("下一轮回答（输入就是按钮发出的那句话）");
  }
} finally {
  ui.feed(String.fromCharCode(3));
  ui.feed(String.fromCharCode(4));
  await done;
  await echo.stop();
  rmSync(home, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
}

// ---- 帧 → HTML（SGR 转成 span；其它控制序列去掉） ----
const BASIC = ["#1d2027", "#e5534b", "#57ab5a", "#c69026", "#539bf5", "#b083f0", "#39c5cf", "#d1d7e0"];
const BRIGHT = ["#636e7b", "#ff938a", "#6bc46d", "#daaa3f", "#6cb6ff", "#dcbdfb", "#56d4dd", "#f0f3f6"];
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function ansiToHtml(line: string): string {
  const clean = line.replace(/\x1b_[^\x07]*\x07/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
  let out = "";
  let st = { bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false, fg: null as string | null, bg: null as string | null };
  const open = () => {
    const css: string[] = [];
    let fg = st.fg;
    let bg = st.bg;
    if (st.inverse) [fg, bg] = [bg ?? "#1d2027", fg ?? "#d1d7e0"];
    if (fg) css.push(`color:${fg}`);
    if (bg) css.push(`background:${bg}`);
    if (st.bold) css.push("font-weight:700");
    if (st.dim) css.push("opacity:.55");
    if (st.italic) css.push("font-style:italic");
    if (st.underline || st.strike) css.push(`text-decoration:${st.underline ? "underline" : ""} ${st.strike ? "line-through" : ""}`);
    return css.length > 0 ? `<span style="${css.join(";")}">` : "<span>";
  };
  let spanOpen = false;
  const re = /\x1b\[([0-9;]*)([A-Za-z])/g;
  let last = 0;
  let mm: RegExpExecArray | null;
  const emit = (text: string) => {
    if (text === "") return;
    if (!spanOpen) {
      out += open();
      spanOpen = true;
    }
    out += esc(text);
  };
  while ((mm = re.exec(clean)) !== null) {
    emit(clean.slice(last, mm.index));
    last = mm.index + mm[0].length;
    if (mm[2] !== "m") continue;
    if (spanOpen) {
      out += "</span>";
      spanOpen = false;
    }
    const codes = (mm[1] === "" ? "0" : mm[1]!).split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!;
      if (c === 0) st = { bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false, fg: null, bg: null };
      else if (c === 1) st.bold = true;
      else if (c === 2) st.dim = true;
      else if (c === 22) st.bold = st.dim = false;
      else if (c === 3) st.italic = true;
      else if (c === 23) st.italic = false;
      else if (c === 4) st.underline = true;
      else if (c === 24) st.underline = false;
      else if (c === 7) st.inverse = true;
      else if (c === 27) st.inverse = false;
      else if (c === 9) st.strike = true;
      else if (c === 29) st.strike = false;
      else if (c >= 30 && c <= 37) st.fg = BASIC[c - 30]!;
      else if (c >= 90 && c <= 97) st.fg = BRIGHT[c - 90]!;
      else if (c === 39) st.fg = null;
      else if (c >= 40 && c <= 47) st.bg = BASIC[c - 40]!;
      else if (c === 49) st.bg = null;
      else if ((c === 38 || c === 48) && codes[i + 1] === 2) {
        const col = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`;
        if (c === 38) st.fg = col;
        else st.bg = col;
        i += 4;
      } else if ((c === 38 || c === 48) && codes[i + 1] === 5) {
        const n = codes[i + 2]!;
        const col = n < 8 ? BASIC[n]! : n < 16 ? BRIGHT[n - 8]! : `hsl(${(n * 37) % 360},50%,60%)`;
        if (c === 38) st.fg = col;
        else st.bg = col;
        i += 2;
      }
    }
  }
  emit(clean.slice(last));
  if (spanOpen) out += "</span>";
  return out;
}

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "frames.json"), JSON.stringify(frames, null, 2));
const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>Echo 终端里的生成式 UI</title>
<style>
body { margin: 0; background: #e9ebef; font-family: system-ui, -apple-system, "PingFang SC", sans-serif; padding: 24px; }
h1 { font-size: 18px; margin: 0 0 4px; } p.sub { margin: 0 0 18px; color: #4a5261; font-size: 13px; }
.frame { margin: 0 0 22px; }
.frame h2 { font-size: 13px; font-weight: 600; color: #2b3240; margin: 0 0 6px; }
.term { background: #1d2027; color: #d1d7e0; border-radius: 10px; padding: 14px 16px; box-shadow: 0 10px 30px -18px rgba(0,0,0,.6); width: fit-content; }
.term pre { margin: 0; font: 13px/1.45 "SF Mono", Menlo, "PingFang SC", monospace; white-space: pre; }
.bar { display: flex; gap: 6px; margin-bottom: 10px; } .bar i { width: 11px; height: 11px; border-radius: 50%; display: block; }
</style></head><body>
<h1>Echo 终端里的生成式 UI · 真实模型（${esc(MODEL)}）· 场景 ${esc(opt("scenario") ?? "recipe")}</h1>
<p class="sub">每一帧都是 <code>runTui</code> 真实输出的屏幕行（宽 ${WIDTH} 列），模型是真的 DeepSeek；按键由脚本敲：Tab、→、数字。</p>
${frames
  .map(
    (f) =>
      `<div class="frame"><h2>${esc(f.title)}</h2><div class="term"><div class="bar"><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i></div><pre>${f.lines.map(ansiToHtml).join("\n")}</pre></div></div>`,
  )
  .join("\n")}
</body></html>`;
writeFileSync(join(OUT, "terminal.html"), html);
console.log(`→ ${join(OUT, "terminal.html")}`);
