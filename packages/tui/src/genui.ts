/**
 * 终端渲染端（生成式 UI 设计 §2 R3）：回答里的 ```ui 块在终端里画成文字界面，可以操作。
 *
 * - 编译、沙箱、补丁都是 `@echo-agent/genui` 的；这里只做「节点 → 终端行」与按键。
 * - 组件只认 `echo.base`；图片在终端里只显示说明文字，从不去取。模型写出来的字符串一律先过 `clean()`，
 *   界面块里写进去的终端控制序列不会到达终端。
 * - 样式（设计 §6.1）：模型写的 `style` 只认文字的颜色、粗体、斜体、下划线；布局和背景在终端里没有对应的东西。
 * - 计时（设计 §5.4）：整块都在屏幕里才算看得见。滚到屏幕上方的内容一变，pi-tui 只能清屏、清回滚区再整篇重画，
 *   定时刷新的界面会让终端每秒闪一次、把用户往回翻的位置冲掉。
 * - 操作：输入行为空时按 Tab 进入最近一个可操作的界面；↑↓ / Tab 换控件，←→ 调滑块与选项，
 *   回车 / 空格按下，数字键直达第 N 个控件（按钮直接按下），Esc 回到输入行。
 *   标签页用 ←→ 切；日期时间用 ←→ 调当前这一段、回车换到下一段；多行输入里回车是换行。
 */
import { ECHO_BASE_CATALOG, stripUiBlocks } from "@echo-agent/genui/compiler";
import { createQuickJSEngine } from "@echo-agent/genui/quickjs";
import { createAnswerView, slotNodes, type AnswerView, type IconName, type UiBlockRuntime, type UiEngine, type UiNode, type UiStyle } from "@echo-agent/genui/runtime";
import type { UiSession } from "@echo-agent/genui";
import { decodeKittyPrintable, Markdown, truncateToWidth, visibleWidth, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import { clean } from "./text.ts";
import { bold, cyan, dim, green, italic, magenta, MARKDOWN_THEME, red, underline, yellow } from "./theme.ts";

/** 壳子交给终端界面的出口。 */
export interface TerminalUiHost {
  /** 界面里的 `ui.send(text)`：壳子按用户说话处理（显示成用户行，空闲开一轮、在跑排队）。 */
  send(text: string): void;
  /** 一行提示（例如界面请求打开链接）。 */
  notice(text: string): void;
  rerender(): void;
}

export interface TerminalUiOptions {
  readonly session: UiSession;
  readonly host: TerminalUiHost;
  readonly keys: KeybindingsManager;
  /** 换引擎（测试用）；缺省按需加载 QuickJS。 */
  readonly engine?: () => Promise<UiEngine>;
}

const FALLBACK = "（这部分界面没能显示）";
const PROBLEM = "（这个操作没能执行）";
const INTERACTIVE = new Set(["Button", "Slider", "Input", "TextArea", "DatePicker", "Checkbox", "Toggle", "Select", "Tabs", "Collapse"]);
const SEGMENTED_MAX = 4;

/** 可打印的输入（含输入法一次送来的多个字）；控制键、转义序列返回 undefined。Kitty 编码走 pi-tui 的解码。 */
const printableOf = (data: string): string | undefined => {
  const kitty = decodeKittyPrintable(data);
  if (kitty !== undefined) return kitty;
  return data !== "" && !/[\u0000-\u001f\u007f]/.test(data) ? data : undefined;
};

const inverse = (s: string) => `\x1b[7m${s}\x1b[27m`;
const str = (v: unknown, d = ""): string => (typeof v === "string" ? clean(v) : typeof v === "number" ? String(v) : d);
const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const pad = (s: string, w: number, right = false): string => {
  const t = truncateToWidth(s, w, "…");
  const gap = Math.max(0, w - visibleWidth(t));
  return right ? " ".repeat(gap) + t : t + " ".repeat(gap);
};
const numericLike = (v: unknown): boolean =>
  typeof v === "number" || (typeof v === "string" && /^[-+]?[¥$€£]?\s?\d[\d,.]*\s?(%|[A-Za-z°\u4e00-\u9fa5]{0,4})$/.test(v.trim()));

const objects = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null) : []);

/** 图标在终端里的样子。都是缺省就按表情或符号显示的字符，不带变体选择符——各家终端算宽度的办法不一样。 */
const ICONS: Readonly<Record<IconName, string>> = {
  check: "✓", x: "✕", plus: "+", minus: "−", search: "🔍", star: "★", heart: "♥", info: "ℹ", warning: "⚠", help: "?",
  clock: "⏰", calendar: "📅", bell: "🔔", pin: "📍", home: "🏠", user: "👤", users: "👥", mail: "📧", phone: "📞", link: "🔗",
  file: "📄", folder: "📁", image: "🎨", music: "🎵", play: "▶", pause: "‖", settings: "🔧", lock: "🔒", cart: "🛒", gift: "🎁",
  card: "💳", money: "💰", chart: "📊", sun: "☀", cloud: "☁", rain: "☔", snow: "❄", plane: "✈", train: "🚆", car: "🚗",
  bed: "🏨", food: "🍴", coffee: "☕", book: "📖", edit: "✎", trash: "✗", download: "⇩", refresh: "↻", "arrow-up": "↑", "arrow-down": "↓",
  "arrow-left": "←", "arrow-right": "→", fire: "🔥", bolt: "⚡", flag: "⚑", trophy: "🏆",
};
const iconOf = (name: unknown): string => (typeof name === "string" && Object.hasOwn(ICONS, name) ? ICONS[name as IconName] : "•");

const TONES: Readonly<Record<string, Paint>> = { accent: cyan, info: cyan, positive: green, warning: yellow, negative: red };

/** 日期时间拆成的几段，和每段在文字里的位置。 */
const DATE_SEGMENTS = [
  { name: "year", from: 0, to: 4 },
  { name: "month", from: 5, to: 7 },
  { name: "day", from: 8, to: 10 },
] as const;
const segmentsOf = (mode: unknown): { name: "year" | "month" | "day" | "hour" | "minute"; from: number; to: number }[] => {
  const time = (at: number) => [{ name: "hour" as const, from: at, to: at + 2 }, { name: "minute" as const, from: at + 3, to: at + 5 }];
  return mode === "time" ? time(0) : mode === "datetime" ? [...DATE_SEGMENTS, ...time(11)] : [...DATE_SEGMENTS];
};
const two = (n: number) => String(n).padStart(2, "0");
const DATE_SHAPES: Readonly<Record<string, RegExp>> = { date: /^\d{4}-\d{2}-\d{2}$/, time: /^\d{2}:\d{2}$/, datetime: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/ };

/** 把日期时间的一段加减一步（分钟一步 5 分），进位照日历走，夹在 min / max 之间。还没选的时候先落在现在。 */
export function stepDate(value: string, mode: "date" | "time" | "datetime", segment: number, dir: number, limits: { min?: string; max?: string } = {}, now: Date = new Date()): string {
  const fresh = !DATE_SHAPES[mode]!.test(value);
  const d = fresh ? new Date(now) : new Date(mode === "time" ? `2000-01-01T${value}` : mode === "date" ? `${value}T00:00` : value);
  if (Number.isNaN(d.getTime())) return stepDate("", mode, segment, dir, limits, now);
  if (fresh) d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5);
  else {
    const seg = segmentsOf(mode)[segment]?.name;
    if (seg === "year" || seg === "month") {
      // 1 月 31 日加一个月是 2 月的最后一天，不是 3 月
      const day = d.getDate();
      d.setDate(1);
      d.setMonth(d.getMonth() + dir * (seg === "year" ? 12 : 1));
      d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    } else if (seg === "day") d.setDate(d.getDate() + dir);
    else if (seg === "hour") d.setHours(d.getHours() + dir);
    else d.setMinutes(d.getMinutes() + dir * 5);
  }
  const date = `${String(d.getFullYear()).padStart(4, "0")}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const next = mode === "date" ? date : mode === "time" ? time : `${date}T${time}`;
  // 三种写法都是定长的，按字面比就是按先后比
  if (limits.min !== undefined && limits.min !== "" && next < limits.min) return limits.min;
  if (limits.max !== undefined && limits.max !== "" && next > limits.max) return limits.max;
  return next;
}
const dateMode = (v: unknown): "date" | "time" | "datetime" => (v === "time" || v === "datetime" ? v : "date");

/** 一个块的树，按显示顺序列出可操作的节点。 */
function interactiveNodes(rt: UiBlockRuntime): UiNode[] {
  const tree = rt.snapshot();
  const out: UiNode[] = [];
  const walk = (id: string) => {
    const n = tree.nodes.get(id);
    if (n === undefined) return;
    if (INTERACTIVE.has(n.type) && isEnabled(n)) out.push(n);
    if (n.type === "Collapse" && n.props["open"] !== true) return; // 收着的内容看不见，也就选不到
    for (const c of n.children) walk(c);
  };
  if (tree.root !== null && rt.failure === null) walk(tree.root);
  return out;
}

function isEnabled(n: UiNode): boolean {
  if (n.type === "Button") return n.events.includes("onPress") && n.props["disabled"] !== true;
  return n.events.includes("onChange");
}

type Paint = (s: string) => string;

/** 一段文字的样子。没写的是 undefined，由外层或组件缺省决定。 */
interface TextStyle {
  readonly color?: Paint;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
}

/** 主题色在终端里的样子；`surface` / `line` 是底色与线，用在文字上没有意义，不认。 */
const THEME_PAINT: Readonly<Record<string, Paint>> = { $accent: cyan, $ink: (s) => s, $muted: dim, $positive: green, $negative: red };
/** 常见颜色名的色相；其余颜色名不认。 */
const NAMED_HUES: Readonly<Record<string, number>> = {
  red: 0, crimson: 348, tomato: 9, orange: 39, darkorange: 33, gold: 51, yellow: 60, lime: 120, green: 120, limegreen: 120, seagreen: 146,
  teal: 180, cyan: 180, turquoise: 174, dodgerblue: 210, steelblue: 207, royalblue: 225, blue: 240, navy: 240, indigo: 275, purple: 300, violet: 300, magenta: 300, hotpink: 330, pink: 350,
};

/** 写死的颜色 → 色相（度）。认十六进制、`rgb()`、`hsl()` 与常见颜色名；接近黑白灰的、认不出的返回 null。 */
function hueOf(css: string): number | null {
  const v = css.trim().toLowerCase();
  const hsl = /^hsla?\(\s*(-?[\d.]+)(?:deg)?[\s,]+([\d.]+)%/.exec(v);
  if (hsl !== null) return Number(hsl[2]) < 20 ? null : ((Number(hsl[1]) % 360) + 360) % 360;
  const hex = /^#([0-9a-f]{3,8})$/.exec(v)?.[1];
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(v);
  let c: number[];
  if (hex !== undefined && hex.length <= 4) c = [...hex.slice(0, 3)].map((d) => parseInt(d + d, 16));
  else if (hex !== undefined) c = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  else if (rgb !== null) c = rgb.slice(1, 4).map(Number);
  else return NAMED_HUES[v] ?? null;
  const [r, g, b] = c as [number, number, number];
  const hi = Math.max(r, g, b);
  const span = hi - Math.min(r, g, b);
  if (hi === 0 || span / hi < 0.2 || span < 30) return null;
  const h = hi === r ? ((g - b) / span) % 6 : hi === g ? (b - r) / span + 2 : (r - g) / span + 4;
  return (h * 60 + 360) % 360;
}

/** 色相 → 终端里最接近的颜色（终端自己的配色决定具体深浅，深底浅底都看得清）。蓝归到青：很多终端的蓝在深底上看不清。 */
function paintOf(css: string): Paint | undefined {
  if (css.startsWith("$")) return THEME_PAINT[css];
  const h = hueOf(css);
  if (h === null) return undefined;
  return h < 20 || h >= 345 ? red : h < 75 ? yellow : h < 165 ? green : h < 250 ? cyan : magenta;
}

/** 节点自己的 `style` 叠在外层之上（文字样式往里继承，同 CSS）。 */
function textStyleOf(n: UiNode, outer: TextStyle): TextStyle {
  const s = n.props["style"] as UiStyle | undefined;
  if (s === undefined) return outer;
  const color = typeof s["color"] === "string" ? paintOf(s["color"]) : undefined;
  const weight = s["fontWeight"];
  const deco = s["textDecoration"];
  return {
    ...outer,
    ...(color !== undefined ? { color } : {}),
    ...(weight !== undefined ? { bold: weight === "bold" || weight === "bolder" || Number(weight) >= 600 } : {}),
    ...(s["fontStyle"] !== undefined ? { italic: s["fontStyle"] === "italic" } : {}),
    ...(typeof deco === "string" ? { underline: deco.includes("underline") } : {}),
  };
}

const paintText = (t: TextStyle): Paint => (s) => {
  let out = t.color !== undefined ? t.color(s) : s;
  if (t.underline === true) out = underline(out);
  if (t.italic === true) out = italic(out);
  return t.bold === true ? bold(out) : out;
};

interface RenderCtx {
  readonly focusedId: string | null;
  readonly badges: ReadonlyMap<string, number>;
  /** 外层 `style` 传下来的文字样式。 */
  readonly text: TextStyle;
  /** 焦点所在的日期时间控件，正在调第几段。 */
  readonly segment: number;
}

/** 几行字左右补齐到同一个宽度。 */
const block = (lines: readonly string[], w: number): string[] => lines.map((l) => pad(l, w));

/** 几列并排：每列已经是一组行，宽度各自给定。 */
function columns(cols: readonly (readonly string[])[], widths: readonly number[], sep: string): string[] {
  const height = Math.max(0, ...cols.map((c) => c.length));
  return Array.from({ length: height }, (_, i) => cols.map((c, j) => pad(c[i] ?? "", widths[j]!)).join(sep));
}

/** 一个节点画成若干行（每行可见宽度 ≤ width）。 */
function renderNode(id: string, nodes: ReadonlyMap<string, UiNode>, width: number, ctx: RenderCtx): string[] {
  const n = nodes.get(id);
  if (n === undefined) return [];
  const p = n.props;
  const focused = ctx.focusedId === n.id;
  const badge = ctx.badges.get(n.id);
  const mark = (s: string) => (badge !== undefined ? `${dim(`${badge}`)} ${s}` : s);
  const textOf = () =>
    n.children
      .map((c) => nodes.get(c))
      .filter((c): c is UiNode => c !== undefined && c.type === "#text")
      .map((c) => str(c.props["value"]))
      .join("");
  const label = str(p["label"]);
  /** 子节点竖着排。 */
  const body = (w: number, text: TextStyle = ctx.text) => n.children.flatMap((c) => renderNode(c, nodes, w, { ...ctx, text }));
  switch (n.type) {
    case "#text":
      return wrapTextWithAnsi(str(p["value"]), Math.max(1, width));
    case "Stack": {
      const inner = { ...ctx, text: textStyleOf(n, ctx.text) };
      const kids = n.children.map((c) => renderNode(c, nodes, width, inner));
      if (p["direction"] === "row") {
        const sep = p["gap"] === "s" ? " " : "   ";
        if (kids.every((k) => k.length <= 1)) {
          const line = kids.map((k) => k[0] ?? "").filter((s) => s !== "").join(sep);
          if (visibleWidth(line) <= width) return [line];
        }
      }
      const out: string[] = [];
      kids.forEach((k, i) => {
        if (i > 0 && p["gap"] === "l" && k.length > 0) out.push("");
        out.push(...k);
      });
      return out;
    }
    case "Card": {
      const inner = Math.max(4, width - 4);
      const title = str(p["title"]);
      const sub = str(p["subtitle"]);
      const lines = [...(sub !== "" ? wrapTextWithAnsi(sub, inner).map(dim) : []), ...body(inner, textStyleOf(n, ctx.text))];
      const head = title === "" ? "" : ` ${truncateToWidth(title, inner, "…")} `;
      const top = dim("╭─") + bold(head) + dim(`${"─".repeat(Math.max(0, inner + 1 - visibleWidth(head)))}╮`);
      return [top, ...block(lines, inner).map((l) => `${dim("│")} ${l} ${dim("│")}`), dim(`╰${"─".repeat(inner + 2)}╯`)];
    }
    case "Grid": {
      const kids = n.children.filter((c) => nodes.has(c));
      const inner = { ...ctx, text: textStyleOf(n, ctx.text) };
      const sep = "  ";
      // 每列至少 18 格宽，放不下就少排几列
      const per = Math.max(1, Math.min(Math.round(num(p["columns"], 2)), Math.floor((width + sep.length) / (18 + sep.length)), Math.max(1, kids.length)));
      const w = Math.floor((width - sep.length * (per - 1)) / per);
      const out: string[] = [];
      for (let i = 0; i < kids.length; i += per) {
        const row = kids.slice(i, i + per).map((c) => renderNode(c, nodes, w, inner));
        out.push(...columns(row, row.map(() => w), sep));
      }
      return out;
    }
    case "Tabs": {
      const parts = objects(p["tabs"]).map((t) => {
        const text = ` ${str(t["label"], str(t["value"]))} `;
        return str(t["value"]) !== str(p["value"]) ? dim(text) : focused ? inverse(bold(text)) : cyan(bold(underline(text)));
      });
      return [...wrapTextWithAnsi(mark(parts.join(dim("│"))), Math.max(1, width)), ...body(width, textStyleOf(n, ctx.text))];
    }
    case "Collapse": {
      const open = p["open"] === true;
      const head = `${open ? "▾" : "▸"} ${str(p["title"])}`;
      return [mark(focused ? inverse(bold(head)) : bold(head)), ...(open ? body(Math.max(4, width - 2), textStyleOf(n, ctx.text)).map((l) => `  ${l}`) : [])];
    }
    case "Stat": {
      const delta = str(p["delta"]).trim();
      const dir = /^[-−–]/.test(delta) ? "negative" : delta.startsWith("+") ? "positive" : "";
      const paint = TONES[str(p["tone"], dir)] ?? dim;
      const arrow = dir === "positive" ? "▲ " : dir === "negative" ? "▼ " : "";
      const value = paintText(textStyleOf(n, { ...ctx.text, bold: true }))(str(p["value"], "–"));
      return [...wrapTextWithAnsi(label, Math.max(1, width)).map(dim), ...wrapTextWithAnsi(`${value}${delta !== "" ? `  ${paint(arrow + delta)}` : ""}`, Math.max(1, width))];
    }
    case "Badge":
      return [paintText(textStyleOf(n, { color: TONES[str(p["tone"])] ?? dim }))(`‹${textOf()}›`)];
    case "Progress": {
      const max = num(p["max"], 100);
      const part = max > 0 ? Math.min(1, Math.max(0, num(p["value"], 0) / max)) : 0;
      const pct = `${Math.round(part * 100)}%`;
      const barW = Math.max(6, Math.min(28, width - visibleWidth(label) - 8));
      const full = Math.round(part * barW);
      return [`${label}${label !== "" ? "  " : ""}${cyan("█".repeat(full))}${dim("░".repeat(barW - full))} ${bold(pct)}`];
    }
    case "List": {
      const items = objects(p["items"]);
      const glyph = (it: Record<string, unknown>) => (str(it["icon"]) === "" ? "•" : iconOf(it["icon"]));
      // 图标有的占一格有的占两格，按最宽的补齐，标题才对得上
      const iconW = Math.max(1, ...items.map((it) => visibleWidth(glyph(it))));
      return items.flatMap((it) => {
        const lead = `${pad(glyph(it), iconW)} `;
        const indent = " ".repeat(visibleWidth(lead));
        const end = renderCell(n, it["trailing"], nodes, Math.max(8, Math.floor(width / 2)), ctx);
        const endW = Math.max(0, ...end.map((l) => visibleWidth(l)));
        const mainW = Math.max(6, width - indent.length - (endW > 0 ? endW + 2 : 0));
        const main = [...wrapTextWithAnsi(str(it["title"]), mainW), ...(str(it["subtitle"]) !== "" ? wrapTextWithAnsi(str(it["subtitle"]), mainW).map(dim) : [])];
        // 右边的东西跟在最长一行后面对齐，不推到屏幕最右：终端很宽时离标题太远
        const col = Math.min(mainW, Math.max(24, ...main.map((l) => visibleWidth(l))));
        const rows = endW > 0 ? columns([main, end], [col, endW], "  ") : main;
        return rows.map((l, i) => (i === 0 ? (str(it["icon"]) === "" ? dim(lead) : lead) : indent) + l);
      });
    }
    case "Timeline": {
      const items = objects(p["items"]);
      return items.flatMap((it, i) => {
        const status = it["status"];
        const dot = status === "done" ? green("●") : status === "current" ? cyan(bold("◉")) : dim("○");
        const w = Math.max(4, width - 2);
        const time = str(it["time"]);
        const title = status === "upcoming" ? str(it["title"]) : bold(str(it["title"]));
        const rail = i < items.length - 1 ? dim("│ ") : "  ";
        const lines = [...wrapTextWithAnsi(`${time !== "" ? `${dim(time)}  ` : ""}${title}`, w), ...(str(it["description"]) !== "" ? wrapTextWithAnsi(str(it["description"]), w).map(dim) : [])];
        return lines.map((l, j) => (j === 0 ? `${dot} ` : rail) + l);
      });
    }
    case "Callout": {
      const tone = str(p["tone"], "info");
      const paint = TONES[tone] ?? cyan;
      const title = str(p["title"]);
      const w = Math.max(4, width - 2);
      const lines = [...(title !== "" ? wrapTextWithAnsi(title, w).map((l) => paint(bold(l))) : []), ...body(w, textStyleOf(n, ctx.text))];
      return lines.map((l) => `${paint("┃")} ${l}`);
    }
    case "Icon":
      return [paintText(textStyleOf(n, ctx.text))(iconOf(p["name"]))];
    case "Text": {
      const variant = p["variant"];
      const tone = p["tone"];
      const preset: TextStyle = {
        ...(tone === "positive" ? { color: green } : tone === "negative" ? { color: red } : tone === "muted" || variant === "caption" ? { color: dim } : {}),
        ...(variant === "title" ? { bold: true } : {}),
      };
      // 外层传下来的 < 组件自己的语义（tone / variant）< 自己的 style
      return wrapTextWithAnsi(textOf(), Math.max(1, width)).map(paintText(textStyleOf(n, { ...ctx.text, ...preset })));
    }
    case "Button": {
      const t = `[ ${textOf()} ]`;
      const enabled = isEnabled(n);
      const preset: TextStyle = p["variant"] === "secondary" ? {} : { color: cyan, bold: true };
      const shown = !enabled ? dim(t) : focused ? inverse(bold(t)) : paintText(textStyleOf(n, preset))(t);
      return [mark(shown)];
    }
    case "Slider": {
      const min = num(p["min"], 0);
      const max = num(p["max"], 100);
      const v = num(p["value"], min);
      const value = String(v);
      const barW = Math.max(6, Math.min(28, width - visibleWidth(label) - visibleWidth(value) - 10));
      const pos = max > min ? Math.round(((v - min) / (max - min)) * (barW - 1)) : 0;
      const bar = cyan("━".repeat(pos)) + (focused ? inverse("●") : bold("●")) + dim("─".repeat(Math.max(0, barW - 1 - pos)));
      return [mark(`${label}  ${focused ? "◂ " : ""}${bar}${focused ? " ▸" : ""}  ${bold(value)}`)];
    }
    case "Input": {
      const v = str(p["value"]);
      const shown = v === "" ? dim(str(p["placeholder"], " ")) : v;
      const box = focused ? `[${shown}${inverse(" ")}]` : `[${shown}]`;
      return [mark(`${label}${label !== "" ? "  " : ""}${box}`)];
    }
    case "TextArea": {
      const v = str(p["value"]);
      const w = Math.max(4, Math.min(60, width - 2));
      const lines = v === "" ? [dim(str(p["placeholder"], " "))] : v.split("\n").flatMap((l) => (l === "" ? [""] : wrapTextWithAnsi(l, w - 1)));
      if (focused) lines[lines.length - 1] += inverse(" ");
      while (lines.length < 3) lines.push("");
      return [...(label !== "" || badge !== undefined ? [mark(label)] : []), ...lines.map((l) => `${focused ? cyan("│") : dim("│")} ${l}`)];
    }
    case "DatePicker": {
      const mode = dateMode(p["mode"]);
      const v = str(p["value"]);
      const segs = segmentsOf(mode);
      const seg = segs[Math.min(ctx.segment, segs.length - 1)]!;
      const known = DATE_SHAPES[mode]!.test(v);
      const show = (t: string) => t.replace("T", " ");
      const text = known && focused ? show(v.slice(0, seg.from)) + inverse(bold(v.slice(seg.from, seg.to))) + show(v.slice(seg.to)) : known ? bold(show(v)) : v !== "" ? v : (focused ? inverse : dim)(mode === "time" ? "--:--" : mode === "date" ? "----------" : "---------- --:--");
      return [mark(`${label}${label !== "" ? "  " : ""}‹ ${text} ›`)];
    }
    case "Checkbox": {
      const on = p["value"] === true;
      const box = on ? green("[x]") : "[ ]";
      const lead = mark(`${focused ? inverse(box) : box} `);
      const w = visibleWidth(lead);
      return wrapTextWithAnsi(on ? dim(label) : label, Math.max(4, width - w)).map((l, i) => (i === 0 ? lead : " ".repeat(w)) + l);
    }
    case "Toggle": {
      const on = p["value"] === true;
      const box = on ? green("[✓]") : "[ ]";
      return [mark(`${focused ? inverse(box) : box} ${label}`)];
    }
    case "Select": {
      const opts = Array.isArray(p["options"]) ? (p["options"] as { value?: unknown; label?: unknown }[]) : [];
      const value = str(p["value"]);
      const idx = opts.findIndex((o) => str(o.value) === value);
      if (opts.length <= SEGMENTED_MAX) {
        const parts = opts.map((o) => {
          const on = str(o.value) === value;
          const t = `${on ? "◉" : "○"} ${str(o.label, str(o.value))}`;
          return on ? (focused ? inverse(bold(t)) : bold(t)) : dim(t);
        });
        const line = `${label}${label !== "" ? "  " : ""}${parts.join("  ")}`;
        if (visibleWidth(line) <= width) return [mark(line)];
      }
      const cur = idx >= 0 ? str(opts[idx]!.label, value) : value;
      const box = `‹ ${cur} ›`;
      return [mark(`${label}${label !== "" ? "  " : ""}${focused ? inverse(box) : bold(box)}  ${dim(`${idx + 1}/${opts.length}`)}`)];
    }
    case "Table":
      return renderTable(n, nodes, width, ctx);
    case "Chart":
      return renderChart(p, width);
    case "Image": {
      const src = str(p["src"]);
      const host = /^[a-z]+:\/\/([^/?#]+)/i.exec(src)?.[1];
      return [dim(`[图片] ${str(p["alt"])}${host !== undefined ? ` · ${host}` : ""}`)];
    }
    case "Divider":
      return [dim("─".repeat(Math.max(1, Math.min(width, 48))))];
    default:
      return [dim(`[${clean(n.type)}]`)];
  }
}

/** 属性里的一格内容：组件照画，其余写成一行字。 */
function renderCell(n: UiNode, value: unknown, nodes: ReadonlyMap<string, UiNode>, width: number, ctx: RenderCtx): string[] {
  const ids = slotNodes(n, value);
  if (ids !== null) return ids.flatMap((id) => renderNode(id, nodes, width, ctx));
  return value === undefined || value === null || value === "" ? [] : [typeof value === "object" ? clean(JSON.stringify(value)) : str(value, String(value))];
}

function renderTable(n: UiNode, nodes: ReadonlyMap<string, UiNode>, width: number, ctx: RenderCtx): string[] {
  const cols = objects(n.props["columns"]);
  const rows = objects(n.props["rows"]);
  if (cols.length === 0) return [];
  const heads = cols.map((c) => str(c["label"], str(c["key"])));
  const right = cols.map((c) => rows.length > 0 && rows.every((r) => r[str(c["key"])] === undefined || numericLike(r[str(c["key"])])));
  const draw = (r: Record<string, unknown>, w: (i: number) => number) => cols.map((c, i) => renderCell(n, r[str(c["key"])], nodes, w(i), ctx));
  const sepW = 3 * (cols.length - 1);
  // 组件按给它的宽度画（滑块、进度条会占满）：先给一个够用的宽度量一遍，定下列宽再画
  const roomy = Math.max(12, Math.min(30, width - sepW));
  const natural = rows.map((r) => draw(r, () => roomy));
  let widths = heads.map((h, i) => Math.max(visibleWidth(h), ...natural.flatMap((r) => r[i]!.map((l) => visibleWidth(l)))));
  const total = () => widths.reduce((a, b) => a + b, 0) + sepW;
  // 放不下：从最宽的列开始收窄。
  while (total() > width && Math.max(...widths) > 4) {
    const i = widths.indexOf(Math.max(...widths));
    widths = widths.map((w, j) => (j === i ? w - 1 : w));
  }
  const sep = dim(" │ ");
  const line = (cells: string[], style: Paint = (s) => s) => cells.map((c, i) => style(pad(c, widths[i]!, right[i]))).join(sep);
  return [
    line(heads, bold),
    dim(widths.map((w) => "─".repeat(w)).join("─┼─")),
    ...rows.flatMap((r) => {
      const cells = draw(r, (i) => widths[i]!);
      return Array.from({ length: Math.max(1, ...cells.map((c) => c.length)) }, (_, i) => line(cells.map((c) => c[i] ?? "")));
    }),
  ];
}

const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
const fmt = (v: number) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10).toLocaleString("en-US");
/** 几条序列的颜色，按先后固定；终端里分得清的只有这几种，之后从头再用，名字总写在旁边。 */
const SERIES_PAINT: readonly Paint[] = [cyan, yellow, magenta, green, red];

/**
 * 终端里的图（终端没有悬停，数直接写出来）：柱状图画成横条；饼图也是横条，后面写占比；
 * 折线图和面积图画成迷你折线，加首末与最大值。几条序列就一条一行（柱状图是每个类目下一条一行）。
 */
function renderChart(p: Readonly<Record<string, unknown>>, width: number): string[] {
  const defs = objects(p["series"]).map((d) => ({ key: str(d["key"]), label: str(d["label"], str(d["key"])) }));
  const pie = p["kind"] === "pie";
  const series = defs.length === 0 ? [{ key: "value", label: "" }] : pie ? defs.slice(0, 1) : defs.slice(0, 8);
  const many = series.length > 1;
  const rows = objects(p["data"])
    .map((d) => ({ label: str(d["label"]), values: series.map((f) => num(d[f.key], Number.NaN)) }))
    .filter((d) => d.values.some((v) => Number.isFinite(v)));
  if (rows.length === 0) return [];
  const unit = str(p["unit"]);
  const paint = (k: number): Paint => SERIES_PAINT[k % SERIES_PAINT.length]!;
  if (p["kind"] === "line" || p["kind"] === "area") {
    const ticks = "▁▂▃▄▅▆▇█";
    const all = rows.flatMap((d) => d.values).filter((v) => Number.isFinite(v));
    // 几条线用同一把尺，才比得出高低
    const lo = Math.min(...all);
    const hi = Math.max(...all);
    return series.flatMap((f, k) => {
      const points = rows.map((d) => ({ label: d.label, value: d.values[k]! }));
      const known = points.filter((d) => Number.isFinite(d.value));
      if (known.length === 0) return [];
      const spark = points.map((d) => (!Number.isFinite(d.value) ? " " : ticks[hi > lo ? Math.round(((d.value - lo) / (hi - lo)) * 7) : 3])).join("");
      const first = known[0]!;
      const last = known[known.length - 1]!;
      const top = Math.max(...known.map((d) => d.value));
      return [
        ...(many ? [paint(k)(truncateToWidth(f.label, width, "…"))] : []),
        paint(k)(truncateToWidth(spark, Math.max(1, width), "")),
        dim(truncateToWidth(`${first.label} ${fmt(first.value)}${unit} → ${last.label} ${fmt(last.value)}${unit} · 最高 ${fmt(top)}${unit}`, width, "…")),
      ];
    });
  }
  const sum = rows.reduce((a, d) => a + Math.max(0, d.values[0]!), 0) || 1;
  /** 一条横条一行；`k` 是颜色。 */
  const bars = rows.flatMap((d) =>
    series.map((f, k) => {
      const v = d.values[k]!;
      const text = !Number.isFinite(v) ? "–" : `${fmt(v)}${unit}${pie ? ` · ${Math.round((Math.max(0, v) / sum) * 100)}%` : ""}`;
      return { label: many ? `  ${f.label}` : d.label, head: many && k === 0 ? d.label : null, value: Number.isFinite(v) ? Math.abs(v) : 0, text, k };
    }),
  );
  const labelW = Math.min(16, Math.max(...bars.map((b) => visibleWidth(b.label))));
  const valueW = Math.max(...bars.map((b) => visibleWidth(b.text)));
  const barMax = Math.max(4, width - labelW - valueW - 3);
  const peak = Math.max(...bars.map((b) => b.value)) || 1;
  return bars.flatMap((b) => {
    const len = (b.value / peak) * barMax;
    const full = Math.floor(len);
    const bar = "█".repeat(full) + (EIGHTHS[Math.round((len - full) * 8)] ?? "");
    return [...(b.head !== null ? [bold(b.head)] : []), `${pad(b.label, labelW)} ${paint(b.k)(bar)} ${b.text}`];
  });
}

/** 一条回答（Markdown 段 + 界面块）的正文渲染。 */
export class TerminalAnswer {
  view: AnswerView | null = null;
  text = "";
  final = false;
  at: number | undefined;
  private readonly md = new Map<number, Markdown>();
  /** 正文第一行在文档里的行号，和每个块的内容从正文第几行开始（最近一次重画时）。 */
  private top = 0;
  private blockLines: (number | undefined)[] = [];

  constructor(private readonly ui: TerminalUi) {}

  placed(line: number): void {
    this.top = line;
  }

  /** 每一块的内容从文档第几行开始；这一次没画出来的块不在里面。 */
  layout(): { rt: UiBlockRuntime; line: number }[] {
    return (this.view?.blocks ?? []).flatMap((rt, i) => {
      const at = this.blockLines[i];
      return at === undefined ? [] : [{ rt, line: this.top + at }];
    });
  }

  render(width: number): string[] {
    const lines: string[] = [];
    this.blockLines = [];
    const markdown = (i: number, text: string) => {
      let m = this.md.get(i);
      if (m === undefined) {
        m = new Markdown("", 0, 0, MARKDOWN_THEME);
        this.md.set(i, m);
      }
      m.setText(clean(text));
      if (text.trim() !== "") for (const l of m.render(width)) lines.push(l.trimEnd());
    };
    if (this.view === null) {
      markdown(0, stripUiBlocks(this.text));
      lines.push(dim(this.ui.engineFailed ? FALLBACK : "正在生成界面…"));
      return lines;
    }
    const segs = this.view.segments;
    const focusOwner = this.ui.focusTarget() === this;
    segs.forEach((seg, i) => {
      if (seg.kind === "markdown") return markdown(i, seg.text);
      const rt = this.view!.blocks[seg.index];
      const gutter = focusOwner && this.ui.focused ? cyan("▎ ") : dim("▎ ");
      const inner = Math.max(8, width - 2);
      let body: string[];
      if (rt === undefined || rt.failure !== null) body = [dim(italic(FALLBACK))];
      else {
        const tree = rt.snapshot();
        if (tree.root === null) body = [dim(seg.closed ? FALLBACK : "正在生成界面…")];
        else {
          const ctx: RenderCtx = focusOwner && this.ui.focused ? { focusedId: this.ui.focusedId, badges: this.ui.badges(), text: {}, segment: this.ui.segment } : { focusedId: null, badges: new Map(), text: {}, segment: 0 };
          body = renderNode(tree.root, tree.nodes, inner, ctx);
          if (rt.problem !== null) body.push(dim(italic(PROBLEM)));
        }
      }
      if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
      this.blockLines[seg.index] = lines.length;
      for (const l of body) lines.push(gutter + truncateToWidth(l, inner, "…"));
      lines.push("");
    });
    if (focusOwner) {
      lines.push(
        dim(
          this.ui.focused
            ? "↑↓/Tab 换控件 · ←→ 调整 · 回车/空格 按下 · 数字 直达 · Esc 回到输入行"
            : "输入行为空时按 Tab 操作上面的界面",
        ),
      );
    }
    return lines;
  }

  /** 这条回答里可操作的节点（显示顺序），连同所在的块。 */
  interactive(): { n: UiNode; rt: UiBlockRuntime }[] {
    if (this.view === null) return [];
    return this.view.blocks.flatMap((rt) => interactiveNodes(rt).map((n) => ({ n, rt })));
  }

  dispose(): void {
    this.view?.dispose();
    this.view = null;
  }
}

/** 终端界面的控制器：每条带界面块的回答一个 {@link TerminalAnswer}；焦点与按键也在这里。 */
export class TerminalUi {
  private readonly answers = new Map<number, TerminalAnswer>();
  private enginePromise: Promise<UiEngine> | null = null;
  private engine: UiEngine | null = null;
  engineFailed = false;
  /** 最近一次画完时在屏幕里的块。 */
  private onScreen = new Set<UiBlockRuntime>();
  focused = false;
  private focusId: string | null = null;
  /** 焦点在日期时间上时，正在调第几段；换控件就回到第一段。 */
  segment = 0;

  constructor(private readonly opts: TerminalUiOptions) {}

  get focusedId(): string | null {
    return this.focusId;
  }
  set focusedId(id: string | null) {
    if (id !== this.focusId) this.segment = 0;
    this.focusId = id;
  }

  /**
   * 流式文字到了（`message_update`）。第一次看到界面块时返回这条回答的正文渲染，壳子把它挂到助手条目上；
   * 之后返回 null（已经挂过）。
   */
  stream(entry: number, text: string): TerminalAnswer | null {
    let a = this.answers.get(entry);
    if (a === undefined) {
      if (!text.includes("```ui") && !text.includes("~~~ui")) return null;
      a = new TerminalAnswer(this);
      this.answers.set(entry, a);
      this.update(a, text, false, undefined);
      return a;
    }
    this.update(a, text, false, undefined);
    return null;
  }

  /** 回答定稿（`message_end`）。没有界面块的回答返回 null；第一次在定稿里看到界面块时返回新的正文渲染。 */
  finish(entry: number, text: string, at: number | undefined): TerminalAnswer | null {
    const existing = this.answers.get(entry);
    if (existing !== undefined) {
      this.update(existing, text, true, at);
      return null;
    }
    if (!/(```|~~~)ui/.test(text)) return null;
    const a = new TerminalAnswer(this);
    this.answers.set(entry, a);
    this.update(a, text, true, at);
    return a;
  }

  /** `/clear`：全部卸掉。 */
  reset(): void {
    for (const a of this.answers.values()) a.dispose();
    this.answers.clear();
    this.onScreen.clear();
    this.focused = false;
    this.focusedId = null;
  }

  dispose(): void {
    this.reset();
  }

  /**
   * 整篇画完后调一次：`total` 是总行数，`rows` 是终端高度。终端总是贴着底部显示，所以从最后 `rows` 行里开始的块
   * 就是整块都在屏幕里的。报告放到这次重画之后：重新看得见的块会马上补跑定时器，不能在画到一半时改内容。
   */
  drawn(total: number, rows: number): void {
    const now = new Set<UiBlockRuntime>();
    for (const a of this.answers.values()) for (const { rt, line } of a.layout()) if (line >= total - rows) now.add(rt);
    const before = this.onScreen;
    this.onScreen = now;
    const changed = [...now].filter((rt) => !before.has(rt)).concat([...before].filter((rt) => !now.has(rt)));
    if (changed.length > 0) queueMicrotask(() => changed.forEach((rt) => rt.setVisible(this.onScreen.has(rt))));
  }

  /** 焦点归最近一条有可操作控件的回答。 */
  focusTarget(): TerminalAnswer | null {
    const entries = [...this.answers.keys()].sort((x, y) => y - x);
    for (const k of entries) {
      const a = this.answers.get(k)!;
      if (a.interactive().length > 0) return a;
    }
    return null;
  }

  canFocus(): boolean {
    return this.focusTarget() !== null;
  }

  focus(): void {
    const t = this.focusTarget();
    if (t === null) return;
    this.focused = true;
    this.focusedId = t.interactive()[0]?.n.id ?? null;
  }

  blur(): void {
    this.focused = false;
    this.focusedId = null;
  }

  /** 焦点模式下每个可操作控件的序号（1 起，最多 9 个带序号）。 */
  badges(): Map<string, number> {
    const m = new Map<string, number>();
    this.focusTarget()
      ?.interactive()
      .slice(0, 9)
      .forEach(({ n }, i) => m.set(n.id, i + 1));
    return m;
  }

  /** 焦点模式下的按键；吃掉了返回 true。 */
  handleInput(data: string): boolean {
    if (!this.focused) return false;
    const keys = this.opts.keys;
    const target = this.focusTarget();
    if (target === null) {
      this.blur();
      return false;
    }
    const items = target.interactive();
    let i = items.findIndex(({ n }) => n.id === this.focusedId);
    if (i < 0) {
      i = 0;
      this.focusedId = items[0]?.n.id ?? null;
    }
    const cur = items[i];
    if (keys.matches(data, "app.ui.leave")) {
      this.blur();
      return true;
    }
    if (keys.matches(data, "app.ui.next")) {
      this.focusedId = items[(i + 1) % items.length]?.n.id ?? null;
      return true;
    }
    if (keys.matches(data, "app.ui.prev")) {
      this.focusedId = items[(i - 1 + items.length) % items.length]?.n.id ?? null;
      return true;
    }
    if (cur === undefined) return true;
    const { n, rt } = cur;
    const fire = (event: string, args: unknown[]) => {
      void rt.dispatch(n.id, event, args).then(() => this.opts.host.rerender());
    };
    // 输入框先拿可打印字符与退格（数字、空格都是字）。
    if (n.type === "Input" || n.type === "TextArea") {
      const v = str(n.props["value"]);
      if (n.type === "TextArea" && keys.matches(data, "tui.input.submit")) {
        fire("onChange", [`${v}\n`]);
        return true;
      }
      if (keys.matches(data, "tui.editor.deleteCharBackward")) {
        fire("onChange", [[...v].slice(0, -1).join("")]);
        return true;
      }
      const ch = printableOf(data);
      if (ch !== undefined) {
        fire("onChange", [v + ch]);
        return true;
      }
    }
    const digit = printableOf(data);
    if (digit !== undefined && /^[1-9]$/.test(digit)) {
      const hit = items[Number(digit) - 1];
      if (hit !== undefined) {
        this.focusedId = hit.n.id;
        if (hit.n.type === "Button") void hit.rt.dispatch(hit.n.id, "onPress", []).then(() => this.opts.host.rerender());
        else if (hit.n.type === "Toggle" || hit.n.type === "Checkbox") void hit.rt.dispatch(hit.n.id, "onChange", [hit.n.props["value"] !== true]).then(() => this.opts.host.rerender());
      }
      if (hit?.n.type === "Collapse") void hit.rt.dispatch(hit.n.id, "onChange", [hit.n.props["open"] !== true]).then(() => this.opts.host.rerender());
      return true;
    }
    const dir = keys.matches(data, "app.ui.increase") ? 1 : keys.matches(data, "app.ui.decrease") ? -1 : 0;
    if (dir !== 0) {
      if (n.type === "Slider") {
        const min = num(n.props["min"], 0);
        const max = num(n.props["max"], 100);
        const step = num(n.props["step"], 1) || 1;
        const next = Math.min(max, Math.max(min, num(n.props["value"], min) + dir * step));
        fire("onChange", [Math.round(next * 1e6) / 1e6]);
      } else if (n.type === "Select" || n.type === "Tabs") this.cycle(n, dir, fire);
      else if (n.type === "DatePicker") {
        const mode = dateMode(n.props["mode"]);
        fire("onChange", [stepDate(str(n.props["value"]), mode, this.segment, dir, { min: str(n.props["min"]), max: str(n.props["max"]) })]);
      } else if (n.type === "Collapse") fire("onChange", [dir > 0]);
      return true;
    }
    if (keys.matches(data, "app.ui.activate")) {
      if (n.type === "Button") fire("onPress", []);
      else if (n.type === "Toggle" || n.type === "Checkbox") fire("onChange", [n.props["value"] !== true]);
      else if (n.type === "Collapse") fire("onChange", [n.props["open"] !== true]);
      else if (n.type === "Select" || n.type === "Tabs") this.cycle(n, 1, fire);
      else if (n.type === "DatePicker") this.segment = (this.segment + 1) % segmentsOf(n.props["mode"]).length;
      return true;
    }
    // 其它可打印字符在焦点模式里不往下传（免得打到输入行里去）；控制键（Ctrl+C / Ctrl+D 等）照常归壳子。
    return printableOf(data) !== undefined;
  }

  private cycle(n: UiNode, dir: number, fire: (event: string, args: unknown[]) => void): void {
    const opts = objects(n.props[n.type === "Tabs" ? "tabs" : "options"]);
    if (opts.length === 0) return;
    const idx = opts.findIndex((o) => o["value"] === n.props["value"]);
    const next = opts[(idx + dir + opts.length) % opts.length]!;
    fire("onChange", [next["value"]]);
  }

  private update(a: TerminalAnswer, text: string, final: boolean, at: number | undefined): void {
    a.text = text;
    a.final = final;
    if (at !== undefined) a.at = at;
    if (a.view !== null) {
      a.view.update(text, final, a.at);
      return;
    }
    if (this.engine !== null) {
      this.attach(a);
      return;
    }
    this.loadEngine();
  }

  private attach(a: TerminalAnswer): void {
    const { session, host } = this.opts;
    a.view = createAnswerView({
      engine: this.engine!,
      catalog: ECHO_BASE_CATALOG,
      ...(a.at !== undefined ? { messageAt: a.at } : {}),
      host: {
        send: (text) => host.send(text),
        note: (data, blockId) => session.handlers.note(data, blockId),
        toolResult: (id) => session.handlers.toolResult(id),
        tool: (call, blockId) => session.handlers.tool(call, blockId),
        problem: (message, blockId) => session.handlers.problem(message, blockId),
        openUrl: (url) => host.notice(`[链接] 界面请求打开 ${clean(url)}——终端不自动打开，需要的话自己点开`),
      },
      visible: false, // 画到屏幕上之后由 `drawn()` 报告
      // 每个新块一出现就订阅：补丁与失败都只需要重画（渲染时现读快照）。
      onBlock: (rt) => {
        rt.subscribe(() => host.rerender());
        rt.onFailure(() => host.rerender());
        rt.onProblem(() => host.rerender());
      },
    });
    a.view.update(a.text, a.final, a.at);
    host.rerender();
  }

  private loadEngine(): void {
    if (this.enginePromise !== null) return;
    this.enginePromise = (this.opts.engine ?? (() => createQuickJSEngine()))();
    this.enginePromise.then(
      (engine) => {
        this.engine = engine;
        for (const a of this.answers.values()) if (a.view === null) this.attach(a);
      },
      () => {
        this.engineFailed = true;
        this.opts.host.rerender();
      },
    );
  }
}
