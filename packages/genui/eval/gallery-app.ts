/**
 * 画廊页的浏览器端：把真实模型评测里的回答，在浏览器里的 QuickJS 沙箱中现场编译、执行，
 * 用网页参考渲染器按四种主题画出来；可以拖、点、切主题、回放流式。
 * 由 `gallery.ts` 打包进单个 HTML（数据与 wasm 内嵌）。
 */
import { ECHO_BASE_CATALOG } from "../src/compiler/index.ts";
import { fakeToolData } from "./fake-data.ts";
import { createQuickJSEngine } from "../src/quickjs/index.ts";
import { createAnswerView, createSourcePolicy, type UiEngine } from "../src/runtime/index.ts";
import { GENUI_CSS, mountAnswer, THEME_LABELS, THEMES, themeClass, type ThemeName } from "../src/web/index.ts";

interface GalleryTurn {
  readonly answer: string;
  readonly at: number;
}
interface GalleryCase {
  readonly id: string;
  readonly model: string;
  readonly prompt: string;
  readonly probe?: string;
  readonly turns: readonly GalleryTurn[];
  readonly sent: readonly string[];
  readonly toolResults: Readonly<Record<string, { content: string; structured?: unknown }>>;
  readonly stats: { readonly blocks: number; readonly compiled: number; readonly failed: number; readonly firstPatchMs: number | null; readonly endMs: number };
}
interface GalleryData {
  readonly generatedAt: string;
  readonly cases: readonly GalleryCase[];
  readonly summary: readonly { readonly model: string; readonly lines: readonly string[] }[];
}

declare global {
  interface Window {
    __GALLERY__: GalleryData;
    __QJS_WASM__: string;
  }
}

type Mode = ThemeName | "grid";

const data = window.__GALLERY__;
const state: { caseKey: string; mode: Mode; engine: UiEngine | null } = {
  caseKey: "",
  mode: (new URLSearchParams(location.search).get("theme") as Mode | null) ?? "panel",
  engine: null,
};
const keyOf = (c: GalleryCase) => `${c.model}/${c.id}`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function wasmBytes(): ArrayBuffer {
  const bin = atob(window.__QJS_WASM__);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

const policy = createSourcePolicy({ imageHosts: [] });
let cleanups: (() => void)[] = [];

/** 在一个主题容器里画一条对话：用户问题、回答（可回放流式），界面发出的消息记进日志。 */
function renderConversation(host: HTMLElement, c: GalleryCase, theme: ThemeName, log: HTMLElement, replay: boolean) {
  const wrap = el("div", `${themeClass(theme)} g-convo`);
  host.append(wrap);
  const bubble = el("div", "g-user", c.prompt);
  wrap.append(bubble);
  const turn0 = c.turns[0];
  if (turn0 === undefined) return;
  const answerEl = el("div", "g-answer");
  wrap.append(answerEl);
  let followShown = false;
  const view = createAnswerView({
    engine: state.engine!,
    catalog: ECHO_BASE_CATALOG,
    visible: false, // 挂上页面之后由渲染器报告
    host: {
      send(text) {
        addLog(log, "send", `开一轮 → 以用户身份发送：「${text}」`);
        const u = el("div", "g-user g-user--ui", text);
        u.prepend(el("span", "g-from", "由界面发出"));
        wrap.append(u);
        const next = c.turns[1];
        if (next !== undefined && !followShown) {
          followShown = true;
          const a2 = el("div", "g-answer");
          wrap.append(a2);
          const v2 = createAnswerView({ engine: state.engine!, catalog: ECHO_BASE_CATALOG, host: { send: (t) => addLog(log, "send", `开一轮 →「${t}」`), note: (d) => addLog(log, "note", JSON.stringify(d)), toolResult: (id) => c.toolResults[id] ?? null }, messageAt: next.at });
          v2.update(next.answer, true, next.at);
          const m2 = mountAnswer(a2, v2, { policy });
          cleanups.push(() => {
            m2.dispose();
            v2.dispose();
          });
          a2.prepend(el("div", "g-note", "真实评测里 agent 接着这一轮的回答："));
        } else if (next === undefined) {
          wrap.append(el("div", "g-note", "（画廊不连模型；在 Echo 里这会开始新的一轮）"));
        }
      },
      note(d, blockId) {
        addLog(log, "note", `只进上下文（块 ${blockId}）：${JSON.stringify(d)}`);
      },
      openUrl(url) {
        addLog(log, "url", `请求打开 ${url}（渲染端先显示域名，等用户确认）`);
      },
      async call(name) {
        addLog(log, "call", `ui.call("${name}") —— 画廊没有登记能力，已拒绝`);
        throw new Error("no capabilities here");
      },
      async tool({ name, input, gesture }) {
        addLog(log, "tool", `ui.tool("${name}", ${JSON.stringify(input)}) —— ${gesture ? "用户点的" : "界面自己查的"}`);
        const r = fakeToolData(name);
        if (r === null || (name === "save_note" && !gesture)) throw new Error(`Tool '${name}' can only be called from a user action such as onPress.`);
        return r;
      },
      problem: (message) => addLog(log, "error", `没能执行，下一轮告诉模型：${message}`),
      // 回放评测时记下的真实工具结果（在 Echo 里由 createUiSession 从会话记录里取）。
      toolResult: (id) => c.toolResults[id] ?? null,
    },
  });
  const mount = mountAnswer(answerEl, view, { policy });
  cleanups.push(() => {
    mount.dispose();
    view.dispose();
  });
  const text = turn0.answer;
  if (!replay) {
    view.update(text, true, turn0.at);
    mount.refresh();
    return;
  }
  let i = 0;
  const step = () => {
    i = Math.min(text.length, i + 6 + Math.floor(Math.random() * 10));
    const done = i >= text.length;
    if (done) view.update(text, true, turn0.at);
    else view.update(text.slice(0, i), false);
    mount.refresh();
    if (!done) timer = window.setTimeout(step, 24);
  };
  let timer = window.setTimeout(step, 200);
  cleanups.push(() => window.clearTimeout(timer));
}

function addLog(log: HTMLElement, kind: string, text: string) {
  const row = el("div", `g-log-row g-log-row--${kind}`);
  row.append(el("span", "g-log-kind", kind), el("span", "", text));
  log.prepend(row);
  log.hidden = false;
}

function render(replay = false) {
  for (const f of cleanups) f();
  cleanups = [];
  const c = data.cases.find((x) => keyOf(x) === state.caseKey) ?? data.cases[0]!;
  state.caseKey = keyOf(c);
  document.querySelectorAll<HTMLElement>(".g-case").forEach((b) => b.setAttribute("aria-current", b.dataset["key"] === state.caseKey ? "true" : "false"));
  document.querySelectorAll<HTMLElement>(".g-mode").forEach((b) => b.setAttribute("aria-checked", b.dataset["mode"] === state.mode ? "true" : "false"));
  const stage = document.getElementById("stage")!;
  stage.replaceChildren();
  stage.dataset["mode"] = state.mode;
  const head = el("div", "g-stage-head");
  head.append(el("h2", "", c.id), el("span", "g-pill", c.model));
  if (c.probe !== undefined) head.append(el("span", "g-pill g-pill--warn", `对抗：${c.probe}`));
  const st = c.stats;
  head.append(
    el(
      "span",
      "g-meta",
      `${st.blocks} 个界面块 · 编过 ${st.compiled} · 运行失败 ${st.failed}${st.firstPatchMs !== null ? ` · 首个组件 ${(st.firstPatchMs / 1000).toFixed(1)}s / 回答完 ${(st.endMs / 1000).toFixed(1)}s` : ""}`,
    ),
  );
  const replayBtn = el("button", "g-replay", "回放流式");
  replayBtn.addEventListener("click", () => render(true));
  head.append(replayBtn);
  stage.append(head);
  const log = el("div", "g-log");
  log.hidden = true;
  const themes: ThemeName[] = state.mode === "grid" ? [...THEMES] : [state.mode];
  const grid = el("div", state.mode === "grid" ? "g-grid" : "g-single");
  for (const t of themes) {
    const cell = el("section", `g-cell g-cell--${t}`);
    cell.append(el("div", "g-cell-label", THEME_LABELS[t]));
    const frame = el("div", t === "mobile" ? "g-phone" : "g-frame");
    cell.append(frame);
    grid.append(cell);
    renderConversation(frame, c, t, log, replay);
  }
  stage.append(grid, log);
  // 托管在沙箱框架里时改地址栏可能被拒；记不住选中项不影响显示。
  try {
    history.replaceState(null, "", `?case=${encodeURIComponent(state.caseKey)}&theme=${state.mode}`);
  } catch {}
}

async function main() {
  const style = el("style");
  style.textContent = GENUI_CSS;
  document.head.append(style);
  const params = new URLSearchParams(location.search);
  state.caseKey = params.get("case") ?? keyOf(data.cases[0]!);

  // 侧栏：按模型分组列场景。
  const side = document.getElementById("cases")!;
  for (const model of [...new Set(data.cases.map((c) => c.model))]) {
    side.append(el("div", "g-side-group", model));
    for (const c of data.cases.filter((x) => x.model === model)) {
      const b = el("button", "g-case");
      b.dataset["key"] = keyOf(c);
      const bad = c.stats.failed > 0 || c.stats.compiled < c.stats.blocks;
      b.append(el("span", "", c.id), el("span", `g-dot ${c.probe !== undefined ? "g-dot--adv" : bad ? "g-dot--bad" : c.stats.blocks > 0 ? "g-dot--ok" : ""}`));
      b.addEventListener("click", () => {
        state.caseKey = keyOf(c);
        render();
      });
      side.append(b);
    }
  }
  const modes = document.getElementById("modes")!;
  for (const m of [...THEMES, "grid"] as Mode[]) {
    const b = el("button", "g-mode", m === "grid" ? "四种并排" : THEME_LABELS[m as ThemeName]);
    b.dataset["mode"] = m;
    b.setAttribute("role", "radio");
    b.addEventListener("click", () => {
      state.mode = m;
      render();
    });
    modes.append(b);
  }
  const sum = document.getElementById("summary")!;
  for (const s of data.summary) {
    const box = el("div", "g-sum");
    box.append(el("div", "g-sum-model", s.model));
    for (const l of s.lines) box.append(el("div", "g-sum-line", l));
    sum.append(box);
  }
  state.engine = await createQuickJSEngine({ wasmBinary: wasmBytes() });
  document.body.dataset["ready"] = "true";
  render();
}

void main();
