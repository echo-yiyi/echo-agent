import { UNITLESS_STYLE_PROPERTIES, type StyleColor, type UiStyle } from "../catalog/style.ts";
import { slotNodes, type UiBlockRuntime, type UiNode, type UiPatch } from "../runtime/block-runtime.ts";
import { createSourcePolicy, type SourcePolicy } from "../runtime/policy.ts";
import { drawChart } from "./chart.ts";
import { drawIcon } from "./icons.ts";

/**
 * 网页参考渲染器（设计 §2、§9、R4）：把一个界面块的节点表画成 DOM，按补丁增量更新。
 * 只认 `echo.base` 的组件；缺省的长相全部交给主题（`theme.ts` 的 CSS 变量与类名），这里不写任何颜色或尺寸。
 * 模型写的 `style` 叠在主题之上（设计 §6.1）：到这里时已经清洗过，直接写成行内样式。
 */
export interface MountOptions {
  /** 图片与链接的来源策略；不给就是最严的缺省（只放 data:image）。 */
  readonly policy?: SourcePolicy;
  /** 后备文字（块显示不出来时）。 */
  readonly fallbackText?: string;
  /** 一次操作没能执行时，块下面那行提示（设计 §5.5）。 */
  readonly problemText?: string;
  /** 还没有可显示的程序时的占位文字。 */
  readonly pendingText?: string;
}

type El = HTMLElement;

const SEGMENTED_MAX = 4;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, attrs: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls !== "") el.className = cls;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : d);
const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** 主题色 → 主题里的 CSS 变量。`surface` 用「高一层」的底色：和卡片底色一样的话，嵌一张卡片就看不出来。 */
const COLOR_VARS: Readonly<Record<StyleColor, string>> = {
  accent: "--gx-accent",
  ink: "--gx-ink",
  muted: "--gx-ink-3",
  surface: "--gx-raised",
  line: "--gx-line",
  positive: "--gx-ok",
  negative: "--gx-bad",
};

/** 清洗过的 `style` → CSS 声明。 */
export function cssDeclarations(style: UiStyle): [property: string, value: string][] {
  return Object.entries(style).map(([k, v]) => [
    k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`),
    typeof v === "number"
      ? UNITLESS_STYLE_PROPERTIES.has(k) || v === 0 ? String(v) : `${v}px`
      : v.replace(/\$(\w+)/g, (_m, name: string) => `var(${COLOR_VARS[name as StyleColor]})`),
  ]);
}

/** 看起来像数的单元格右对齐、等宽数字。 */
function numericLike(v: unknown): boolean {
  if (typeof v === "number") return true;
  return typeof v === "string" && /^[-+]?[¥$€£₩₹]?\s?\d[\d,.]*\s?(%|[A-Za-z°\u4e00-\u9fa5]{0,4})$/.test(v.trim());
}

/**
 * 让 `parent` 里恰好是这几个子节点，已经在位的不动。整批换掉的话，正在输入的框会丢焦点、正在拖的滑块会断。
 */
function place(parent: El, kids: readonly Node[]): void {
  for (const c of [...parent.childNodes]) if (!kids.includes(c)) c.remove();
  kids.forEach((k, i) => {
    const at = parent.childNodes[i];
    if (at !== k) parent.insertBefore(k, at ?? null);
  });
}

/** 让 `parent` 恰好有 `n` 个子元素：多的去掉，少的用 `make` 补。 */
function resize(parent: El, n: number, make: () => El): El[] {
  while (parent.childNodes.length > n) parent.childNodes[parent.childNodes.length - 1]!.remove();
  while (parent.childNodes.length < n) parent.append(make());
  return [...parent.childNodes] as El[];
}

function setText(el: El, text: string): void {
  if (el.textContent !== text) el.textContent = text;
  el.hidden = text === "";
}

const objects = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null) : []);

const CALLOUT_ICONS: Readonly<Record<string, string>> = { info: "info", positive: "check", warning: "warning", negative: "x" };
/** 子节点放在里层的组件，和里层的类名。 */
const INNER: Readonly<Record<string, string>> = { Card: "gx-card-body", Tabs: "gx-tab-panel", Collapse: "gx-collapse-body", Callout: "gx-callout-body" };

/** 把一个界面块挂进容器，返回卸载函数。 */
export function mountBlock(container: El, runtime: UiBlockRuntime, options: MountOptions = {}): () => void {
  const policy = options.policy ?? createSourcePolicy();
  const root = h("div", "gx-block");
  container.replaceChildren(root);
  const els = new Map<string, El>();
  const nodes = new Map<string, UiNode>();
  let rootId: string | null = null;
  /** 每个元素上由 `style` 写进去的属性：下一版没有了就要撤掉。 */
  const styled = new Map<El, string[]>();
  let notice: El | null = null;

  /** 块里的内容：界面本身，加上出错时的那行提示。 */
  const layout = () => {
    const r = rootId !== null ? els.get(rootId) : undefined;
    root.replaceChildren(...(r !== undefined ? [r] : []), ...(notice !== null ? [notice] : []));
  };

  const showProblem = (message: string | null) => {
    if (runtime.failure !== null) return;
    if (message === null) notice = null;
    else {
      notice = h("div", "gx-problem", { role: "status", title: message });
      notice.textContent = options.problemText ?? "（这个操作没能执行）";
    }
    layout();
  };

  const applyStyle = (el: El, style: unknown) => {
    const next = style === undefined ? [] : cssDeclarations(style as UiStyle);
    const names = next.map(([k]) => k);
    for (const k of styled.get(el) ?? []) if (!names.includes(k)) el.style.removeProperty(k);
    for (const [k, v] of next) el.style.setProperty(k, v);
    if (names.length > 0) styled.set(el, names);
    else styled.delete(el);
  };

  const dispatch = (id: string, event: string, args: unknown[]) => {
    void runtime.dispatch(id, event, args).then(() => {
      // 受控控件：处理函数没改状态时，把控件拨回节点上的值。
      const n = nodes.get(id);
      const el = els.get(id);
      if (n !== undefined && el !== undefined) update(el, n);
    });
  };

  /** 新建一个节点的元素（不含子节点）。 */
  const create = (n: UiNode): El => {
    switch (n.type) {
      case "#text": {
        const span = h("span", "gx-t");
        return span;
      }
      case "Stack":
        return h("div", "gx-stack");
      case "Card": {
        const c = h("section", "gx-card");
        const head = h("div", "gx-card-head");
        head.append(h("div", "gx-card-title"), h("div", "gx-card-sub"));
        c.append(head, h("div", "gx-card-body"));
        return c;
      }
      case "Grid":
        return h("div", "gx-grid");
      case "Tabs": {
        const t = h("div", "gx-tabs");
        t.append(h("div", "gx-tablist", { role: "tablist" }), h("div", "gx-tab-panel", { role: "tabpanel" }));
        return t;
      }
      case "Collapse": {
        const c = h("div", "gx-collapse");
        const head = h("button", "gx-collapse-head", { type: "button" });
        head.append(h("span", "gx-collapse-mark"), h("span", "gx-collapse-title"));
        head.addEventListener("click", () => dispatch(n.id, "onChange", [head.getAttribute("aria-expanded") !== "true"]));
        c.append(head, h("div", "gx-collapse-body"));
        return c;
      }
      case "Stat": {
        const t = h("div", "gx-stat");
        t.append(h("div", "gx-stat-label"), h("div", "gx-stat-value"), h("div", "gx-stat-delta"));
        return t;
      }
      case "Badge":
        return h("span", "gx-badge");
      case "Progress": {
        const f = h("div", "gx-progress");
        const head = h("div", "gx-field-head");
        head.append(h("span", "gx-label"), h("span", "gx-value"));
        const bar = h("div", "gx-progress-bar", { role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" });
        bar.append(h("div", "gx-progress-fill"));
        f.append(head, bar);
        return f;
      }
      case "List":
        return h("ul", "gx-list");
      case "Timeline":
        return h("ol", "gx-timeline");
      case "Callout": {
        const c = h("div", "gx-callout", { role: "note" });
        const main = h("div", "gx-callout-main");
        main.append(h("div", "gx-callout-title"), h("div", "gx-callout-body"));
        c.append(h("div", "gx-callout-icon"), main);
        return c;
      }
      case "Icon":
        return h("span", "gx-icon-box");
      case "Text":
        return h("p", "gx-text");
      case "Button": {
        const b = h("button", "gx-btn", { type: "button" });
        b.addEventListener("click", () => dispatch(n.id, "onPress", []));
        return b;
      }
      case "Slider": {
        const f = h("label", "gx-field gx-field--slider");
        const head = h("span", "gx-field-head");
        head.append(h("span", "gx-label"), h("output", "gx-value"));
        const input = h("input", "gx-range", { type: "range" });
        input.addEventListener("input", () => {
          (f.querySelector(".gx-value") as El).textContent = input.value;
          dispatch(n.id, "onChange", [Number(input.value)]);
        });
        f.append(head, input);
        return f;
      }
      case "Input": {
        const f = h("label", "gx-field gx-field--input");
        const input = h("input", "gx-input", { type: "text" });
        input.addEventListener("input", () => dispatch(n.id, "onChange", [input.value]));
        f.append(h("span", "gx-label"), input);
        return f;
      }
      case "TextArea": {
        const f = h("label", "gx-field gx-field--area");
        const input = h("textarea", "gx-input gx-area", { rows: "3" });
        input.addEventListener("input", () => dispatch(n.id, "onChange", [input.value]));
        f.append(h("span", "gx-label"), input);
        return f;
      }
      case "DatePicker": {
        const f = h("label", "gx-field gx-field--date");
        const input = h("input", "gx-input gx-date");
        input.addEventListener("input", () => dispatch(n.id, "onChange", [input.value]));
        f.append(h("span", "gx-label"), input);
        return f;
      }
      case "Checkbox": {
        const f = h("button", "gx-check", { type: "button", role: "checkbox" });
        const box = h("span", "gx-check-box");
        box.append(drawIcon("check"));
        f.append(box, h("span", "gx-check-label"));
        f.addEventListener("click", () => dispatch(n.id, "onChange", [f.getAttribute("aria-checked") !== "true"]));
        return f;
      }
      case "Toggle": {
        const f = h("div", "gx-field gx-field--toggle");
        const sw = h("button", "gx-switch", { type: "button", role: "switch" });
        sw.append(h("span", "gx-switch-knob"));
        sw.addEventListener("click", () => dispatch(n.id, "onChange", [sw.getAttribute("aria-checked") !== "true"]));
        f.append(h("span", "gx-label"), sw);
        return f;
      }
      case "Select": {
        const f = h("div", "gx-field gx-field--select");
        f.append(h("span", "gx-label"), h("div", "gx-select-slot"));
        return f;
      }
      case "Table":
        return h("div", "gx-table-wrap");
      case "Chart":
        return h("figure", "gx-chart");
      case "Image":
        return h("div", "gx-image");
      case "Divider":
        return h("hr", "gx-divider");
      default: {
        const u = h("div", "gx-unknown");
        u.textContent = `[${n.type}]`;
        return u;
      }
    }
  };

  /** 按节点属性刷新元素。 */
  const update = (el: El, n: UiNode) => {
    const p = n.props;
    switch (n.type) {
      case "#text":
        el.textContent = str(p["value"]);
        break;
      case "Stack":
        el.dataset["dir"] = p["direction"] === "row" ? "row" : "column";
        el.dataset["gap"] = str(p["gap"], "m");
        el.dataset["align"] = str(p["align"], "");
        break;
      case "Card":
        setText(el.querySelector(".gx-card-title") as El, str(p["title"]));
        setText(el.querySelector(".gx-card-sub") as El, str(p["subtitle"]));
        (el.querySelector(".gx-card-head") as El).hidden = str(p["title"]) === "" && str(p["subtitle"]) === "";
        break;
      case "Grid":
        el.dataset["gap"] = str(p["gap"], "m");
        el.style.setProperty("--gx-cols", String(Math.min(6, Math.max(1, Math.round(num(p["columns"], 2))))));
        break;
      case "Tabs": {
        const tabs = objects(p["tabs"]);
        const buttons = resize(el.querySelector(".gx-tablist") as El, tabs.length, () => {
          const b = h("button", "gx-tab", { type: "button", role: "tab" });
          b.addEventListener("click", () => dispatch(n.id, "onChange", [b.dataset["value"]]));
          return b;
        });
        tabs.forEach((t, i) => {
          const b = buttons[i] as HTMLButtonElement;
          const v = str(t["value"]);
          b.dataset["value"] = v;
          b.setAttribute("aria-selected", v === str(p["value"]) ? "true" : "false");
          b.textContent = str(t["label"], v);
          b.disabled = !n.events.includes("onChange");
        });
        break;
      }
      case "Collapse": {
        const head = el.querySelector(".gx-collapse-head") as HTMLButtonElement;
        head.setAttribute("aria-expanded", p["open"] === true ? "true" : "false");
        head.disabled = !n.events.includes("onChange");
        (el.querySelector(".gx-collapse-title") as El).textContent = str(p["title"]);
        (el.querySelector(".gx-collapse-body") as El).hidden = p["open"] !== true;
        break;
      }
      case "Stat": {
        const delta = str(p["delta"]);
        const dir = /^\s*[-−–]/.test(delta) ? "down" : /^\s*\+/.test(delta) ? "up" : "";
        setText(el.querySelector(".gx-stat-label") as El, str(p["label"]));
        setText(el.querySelector(".gx-stat-value") as El, str(p["value"], "–"));
        const d = el.querySelector(".gx-stat-delta") as El;
        setText(d, delta);
        d.dataset["dir"] = dir;
        d.dataset["tone"] = str(p["tone"], dir === "up" ? "positive" : dir === "down" ? "negative" : "neutral");
        break;
      }
      case "Badge":
        el.dataset["tone"] = str(p["tone"], "neutral");
        break;
      case "Progress": {
        const max = num(p["max"], 100);
        const pct = max > 0 ? Math.min(100, Math.max(0, (num(p["value"], 0) / max) * 100)) : 0;
        const bar = el.querySelector(".gx-progress-bar") as El;
        bar.setAttribute("aria-valuenow", String(Math.round(pct)));
        bar.setAttribute("aria-label", str(p["label"], "progress"));
        (el.querySelector(".gx-label") as El).textContent = str(p["label"]);
        (el.querySelector(".gx-value") as El).textContent = `${Math.round(pct)}%`;
        (el.querySelector(".gx-progress-fill") as El).style.setProperty("width", `${pct}%`);
        break;
      }
      case "Timeline": {
        const items = objects(p["items"]);
        const rows = resize(el, items.length, () => {
          const li = h("li", "gx-step");
          const main = h("div", "gx-step-main");
          main.append(h("div", "gx-step-time"), h("div", "gx-step-title"), h("div", "gx-step-desc"));
          li.append(h("span", "gx-step-dot"), main);
          return li;
        });
        items.forEach((it, i) => {
          const li = rows[i]!;
          li.dataset["status"] = str(it["status"], "none");
          setText(li.querySelector(".gx-step-time") as El, str(it["time"]));
          setText(li.querySelector(".gx-step-title") as El, str(it["title"]));
          setText(li.querySelector(".gx-step-desc") as El, str(it["description"]));
        });
        break;
      }
      case "Callout": {
        const tone = str(p["tone"], "info");
        el.dataset["tone"] = tone;
        (el.querySelector(".gx-callout-icon") as El).replaceChildren(drawIcon(CALLOUT_ICONS[tone] ?? "info"));
        setText(el.querySelector(".gx-callout-title") as El, str(p["title"]));
        break;
      }
      case "Icon":
        el.replaceChildren(drawIcon(str(p["name"])));
        break;
      case "Text":
        el.dataset["variant"] = str(p["variant"], "body");
        el.dataset["tone"] = str(p["tone"], "default");
        break;
      case "Button": {
        const b = el as HTMLButtonElement;
        b.dataset["variant"] = str(p["variant"], "primary");
        b.disabled = p["disabled"] === true || !n.events.includes("onPress");
        break;
      }
      case "Slider": {
        const input = el.querySelector("input") as HTMLInputElement;
        const min = num(p["min"], 0);
        const max = num(p["max"], 100);
        input.min = String(min);
        input.max = String(max);
        input.step = String(num(p["step"], 1));
        const v = String(num(p["value"], min));
        if (input.value !== v) input.value = v;
        input.disabled = !n.events.includes("onChange");
        input.setAttribute("aria-label", str(p["label"], "value"));
        (el.querySelector(".gx-label") as El).textContent = str(p["label"]);
        (el.querySelector(".gx-value") as El).textContent = v;
        const pct = max > min ? ((Number(v) - min) / (max - min)) * 100 : 0;
        input.style.setProperty("--gx-fill", `${pct}%`);
        break;
      }
      case "Input": {
        const input = el.querySelector("input") as HTMLInputElement;
        const v = str(p["value"]);
        if (input.value !== v) input.value = v;
        input.placeholder = str(p["placeholder"]);
        input.readOnly = !n.events.includes("onChange");
        (el.querySelector(".gx-label") as El).textContent = str(p["label"]);
        break;
      }
      case "TextArea": {
        const input = el.querySelector("textarea") as HTMLTextAreaElement;
        const v = str(p["value"]);
        if (input.value !== v) input.value = v;
        input.placeholder = str(p["placeholder"]);
        input.readOnly = !n.events.includes("onChange");
        (el.querySelector(".gx-label") as El).textContent = str(p["label"]);
        break;
      }
      case "DatePicker": {
        const input = el.querySelector("input") as HTMLInputElement;
        const mode = str(p["mode"], "date");
        const type = mode === "time" ? "time" : mode === "datetime" ? "datetime-local" : "date";
        if (input.getAttribute("type") !== type) input.setAttribute("type", type);
        input.min = str(p["min"]);
        input.max = str(p["max"]);
        const v = str(p["value"]);
        if (input.value !== v) input.value = v;
        input.disabled = !n.events.includes("onChange");
        (el.querySelector(".gx-label") as El).textContent = str(p["label"]);
        break;
      }
      case "Checkbox":
        el.setAttribute("aria-checked", p["value"] === true ? "true" : "false");
        (el as HTMLButtonElement).disabled = !n.events.includes("onChange");
        (el.querySelector(".gx-check-label") as El).textContent = str(p["label"]);
        break;
      case "Toggle": {
        const sw = el.querySelector(".gx-switch") as HTMLButtonElement;
        sw.setAttribute("aria-checked", p["value"] === true ? "true" : "false");
        sw.setAttribute("aria-label", str(p["label"], "toggle"));
        sw.disabled = !n.events.includes("onChange");
        (el.querySelector(".gx-label") as El).textContent = str(p["label"]);
        break;
      }
      case "Select":
        renderSelect(el, n);
        break;
      case "Chart":
        renderChart(el, p);
        break;
      case "Image": {
        const src = str(p["src"]);
        const alt = str(p["alt"]);
        el.replaceChildren();
        if (policy.allowImage(src)) {
          const img = h("img", "gx-img", { src, alt, loading: "lazy", referrerpolicy: "no-referrer" });
          el.append(img);
        } else {
          const b = h("div", "gx-img-blocked");
          const host = /^[a-z]+:\/\/([^/?#]+)/i.exec(src)?.[1] ?? "unknown source";
          b.textContent = `${alt !== "" ? `${alt} · ` : ""}image blocked (${host})`;
          el.append(b);
        }
        break;
      }
    }
  };

  const renderSelect = (el: El, n: UiNode) => {
    const p = n.props;
    (el.querySelector(".gx-label") as El).textContent = str(p["label"]);
    const slot = el.querySelector(".gx-select-slot") as El;
    const opts = Array.isArray(p["options"]) ? (p["options"] as { value?: unknown; label?: unknown }[]) : [];
    const value = str(p["value"]);
    const enabled = n.events.includes("onChange");
    if (opts.length <= SEGMENTED_MAX) {
      const seg = h("div", "gx-seg", { role: "radiogroup", "aria-label": str(p["label"], "options") });
      for (const o of opts) {
        const v = str(o.value);
        const b = h("button", "gx-seg-opt", { type: "button", role: "radio", "aria-checked": v === value ? "true" : "false" });
        b.textContent = str(o.label, v);
        b.disabled = !enabled;
        b.addEventListener("click", () => dispatch(n.id, "onChange", [v]));
        seg.append(b);
      }
      slot.replaceChildren(seg);
    } else {
      const sel = h("select", "gx-select", { "aria-label": str(p["label"], "options") });
      for (const o of opts) {
        const opt = h("option", "");
        opt.value = str(o.value);
        opt.textContent = str(o.label, opt.value);
        sel.append(opt);
      }
      sel.value = value;
      sel.disabled = !enabled;
      sel.addEventListener("change", () => dispatch(n.id, "onChange", [sel.value]));
      slot.replaceChildren(sel);
    }
  };

  /** 一格内容：组件就把它的元素放进来，否则写文字。 */
  const fill = (box: El, n: UiNode, value: unknown) => {
    const ids = slotNodes(n, value);
    if (ids !== null) return place(box, ids.map((id) => els.get(id)).filter((e): e is El => e !== undefined));
    const text = value === undefined || value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    if (box.childNodes.length !== 1 || box.firstChild!.nodeType !== 3 || box.textContent !== text) box.textContent = text;
  };

  const renderTable = (el: El, n: UiNode) => {
    const cols = objects(n.props["columns"]);
    const rows = objects(n.props["rows"]);
    let table = el.querySelector(".gx-table");
    if (table === null) {
      table = h("table", "gx-table");
      const thead = h("thead", "");
      thead.append(h("tr", ""));
      table.append(thead, h("tbody", ""));
      el.replaceChildren(table);
    }
    const numeric = cols.map((c) => rows.length > 0 && rows.every((r) => r[str(c["key"])] === undefined || numericLike(r[str(c["key"])])));
    const heads = resize(table.childNodes[0]!.childNodes[0] as El, cols.length, () => h("th", "", { scope: "col" }));
    cols.forEach((c, i) => {
      heads[i]!.className = numeric[i] ? "gx-num" : "";
      heads[i]!.textContent = str(c["label"], str(c["key"]));
    });
    const trs = resize(table.childNodes[1] as El, rows.length, () => h("tr", ""));
    rows.forEach((r, ri) => {
      const cells = resize(trs[ri]!, cols.length, () => h("td", ""));
      cols.forEach((c, i) => {
        cells[i]!.className = numeric[i] ? "gx-num" : "";
        fill(cells[i]!, n, r[str(c["key"])]);
      });
    });
  };

  const renderList = (el: El, n: UiNode) => {
    const items = objects(n.props["items"]);
    const rows = resize(el, items.length, () => {
      const li = h("li", "gx-row");
      const main = h("div", "gx-row-main");
      main.append(h("div", "gx-row-title"), h("div", "gx-row-sub"));
      li.append(h("span", "gx-row-icon"), main, h("div", "gx-row-end"));
      return li;
    });
    items.forEach((it, i) => {
      const li = rows[i]!;
      const icon = li.querySelector(".gx-row-icon") as El;
      const name = str(it["icon"]);
      icon.hidden = name === "";
      icon.replaceChildren(...(name === "" ? [] : [drawIcon(name)]));
      setText(li.querySelector(".gx-row-title") as El, str(it["title"]));
      setText(li.querySelector(".gx-row-sub") as El, str(it["subtitle"]));
      const end = li.querySelector(".gx-row-end") as El;
      end.hidden = it["trailing"] === undefined || it["trailing"] === null;
      fill(end, n, it["trailing"]);
    });
  };

  const renderChart = (el: El, p: UiNode["props"]) => {
    // 按容器的实际宽度画，字才不会跟着整张图缩小（窄屏上 520 宽的图缩到 300，11px 的字只剩 6px）。
    // 元素刚建出来时还没挂进页面、量不到宽度，先按 520 画，挂上后的下一帧再按实际宽度重画一次。
    const width = el.clientWidth;
    el.replaceChildren(drawChart(p, width > 0 ? Math.min(960, Math.max(240, width)) : 520));
    if (!(width > 0) && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (el.clientWidth > 0 && el.isConnected) renderChart(el, p);
      });
    }
  };

  /** 放好子节点。这时补丁里的元素都建好了；属性里放了组件的（表格、列表）也在这里画。 */
  const syncChildren = (el: El, n: UiNode) => {
    if (n.type === "Table") return renderTable(el, n);
    if (n.type === "List") return renderList(el, n);
    const inner = INNER[n.type];
    if (inner === undefined && !["Stack", "Grid", "Text", "Button", "Badge"].includes(n.type)) return;
    const parent = inner !== undefined ? (el.querySelector(`.${inner}`) as El) : el;
    place(parent, n.children.map((id) => els.get(id)).filter((e): e is El => e !== undefined));
  };

  const apply = (patch: UiPatch) => {
    for (const id of patch.remove) {
      const gone = els.get(id);
      if (gone !== undefined) styled.delete(gone);
      els.delete(id);
      nodes.delete(id);
    }
    for (const n of patch.upsert) {
      const prev = nodes.get(n.id);
      let el = els.get(n.id);
      if (el === undefined || prev === undefined || prev.type !== n.type) {
        el = create(n);
        els.set(n.id, el);
      }
      nodes.set(n.id, n);
      update(el, n);
      applyStyle(el, n.props["style"]);
    }
    for (const n of patch.upsert) syncChildren(els.get(n.id)!, n);
    if (patch.root !== rootId || root.firstChild === null || root.firstChild !== (patch.root !== null ? els.get(patch.root) : null)) {
      rootId = patch.root;
      layout();
    }
    root.classList.remove("gx-block--pending");
  };

  const showFailure = () => {
    root.classList.remove("gx-block--pending");
    const f = h("div", "gx-fallback");
    f.textContent = options.fallbackText ?? "（这部分界面没能显示）";
    root.replaceChildren(f);
  };

  // 初始：已有的界面一次画出；还没有就显示占位。
  const snap = runtime.snapshot();
  if (runtime.failure !== null) {
    showFailure();
  } else if (snap.root !== null) {
    apply({ root: snap.root, upsert: [...snap.nodes.values()], remove: [] });
  } else {
    root.classList.add("gx-block--pending");
    const pend = h("div", "gx-pending");
    pend.textContent = options.pendingText ?? "正在生成界面…";
    root.append(pend);
  }
  const off1 = runtime.subscribe(apply);
  const off2 = runtime.onFailure(showFailure);
  const off3 = runtime.onProblem(showProblem);
  if (runtime.problem !== null) showProblem(runtime.problem);
  const unwatch = watchVisibility(root, (v) => runtime.setVisible(v));
  return () => {
    off1();
    off2();
    off3();
    unwatch();
    runtime.setVisible(false);
    root.remove();
  };
}

/**
 * 这一块此刻看不看得见：元素在视口里，并且页面在前台（设计 §5.4）。没有 `IntersectionObserver` 的环境只看页面。
 * 从页面上摘掉的元素会报「不在视口里」，所以忘了卸载的块也不会一直计时。
 */
function watchVisibility(el: El, report: (visible: boolean) => void): () => void {
  let onScreen = typeof IntersectionObserver === "undefined";
  const tell = () => report(onScreen && document.visibilityState !== "hidden");
  tell();
  const io = onScreen
    ? null
    : new IntersectionObserver((entries) => {
        onScreen = entries[entries.length - 1]!.isIntersecting;
        tell();
      });
  io?.observe(el);
  document.addEventListener("visibilitychange", tell);
  return () => {
    io?.disconnect();
    document.removeEventListener("visibilitychange", tell);
  };
}
