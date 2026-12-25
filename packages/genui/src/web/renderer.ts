import { UNITLESS_STYLE_PROPERTIES, type StyleColor, type UiStyle } from "../catalog/style.ts";
import type { UiBlockRuntime, UiNode, UiPatch } from "../runtime/block-runtime.ts";
import { createSourcePolicy, type SourcePolicy } from "../runtime/policy.ts";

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
      case "Table":
        renderTable(el, p);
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

  const renderTable = (el: El, p: UiNode["props"]) => {
    const cols = Array.isArray(p["columns"]) ? (p["columns"] as { key?: unknown; label?: unknown }[]) : [];
    const rows = Array.isArray(p["rows"]) ? (p["rows"] as Record<string, unknown>[]) : [];
    const table = h("table", "gx-table");
    const thead = h("thead", "");
    const tr = h("tr", "");
    const numeric = cols.map((c) => rows.length > 0 && rows.every((r) => r[str(c.key)] === undefined || numericLike(r[str(c.key)])));
    cols.forEach((c, i) => {
      const th = h("th", numeric[i] ? "gx-num" : "", { scope: "col" });
      th.textContent = str(c.label, str(c.key));
      tr.append(th);
    });
    thead.append(tr);
    const tbody = h("tbody", "");
    for (const r of rows) {
      const row = h("tr", "");
      cols.forEach((c, i) => {
        const td = h("td", numeric[i] ? "gx-num" : "");
        const v = r[str(c.key)];
        td.textContent = v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
        row.append(td);
      });
      tbody.append(row);
    }
    table.append(thead, tbody);
    el.replaceChildren(table);
  };

  const renderChart = (el: El, p: UiNode["props"]) => {
    const data = (Array.isArray(p["data"]) ? (p["data"] as { label?: unknown; value?: unknown }[]) : [])
      .map((d) => ({ label: str(d.label), value: num(d.value, Number.NaN) }))
      .filter((d) => Number.isFinite(d.value));
    const unit = str(p["unit"]);
    const kind = p["kind"] === "line" ? "line" : "bar";
    // 按容器的实际宽度画，字才不会跟着整张图缩小（窄屏上 520 宽的图缩到 300，11px 的字只剩 6px）。
    // 元素刚建出来时还没挂进页面、量不到宽度，先按 520 画，挂上后的下一帧再按实际宽度重画一次。
    const width = el.clientWidth;
    el.replaceChildren(drawChart(data, kind, unit, width > 0 ? Math.min(960, Math.max(240, width)) : 520));
    if (!(width > 0) && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (el.clientWidth > 0 && el.isConnected) renderChart(el, p);
      });
    }
  };

  const syncChildren = (parent: El, n: UiNode) => {
    // 文字容器类组件：子节点直接挂在元素里。
    if (!["Stack", "Text", "Button"].includes(n.type)) return;
    const kids = n.children.map((id) => els.get(id)).filter((e): e is El => e !== undefined);
    const current = [...parent.childNodes];
    if (current.length === kids.length && current.every((c, i) => c === kids[i])) return;
    parent.replaceChildren(...kids);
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

const SVG = "http://www.w3.org/2000/svg";
function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function fmt(v: number): string {
  const r = Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
  return r.toLocaleString("en-US");
}

/**
 * 单序列图：柱宽 ≤ 24、顶端 4px 圆角、底端方角，从同一条基线长出；只给最大值直标，其余悬停看。
 * 颜色只用主题的 `--gx-series-1`，文字一律用文字色。
 */
function drawChart(data: { label: string; value: number }[], kind: "bar" | "line", unit: string, W: number): DocumentFragment {
  const frag = document.createDocumentFragment();
  const H = 180;
  const padL = 8;
  const padR = 8;
  const padT = 22;
  const padB = 26;
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "gx-chart-svg", role: "img" });
  const tip = document.createElement("div");
  tip.className = "gx-tip";
  tip.hidden = true;
  const label = data.map((d) => `${d.label} ${fmt(d.value)}${unit}`).join(", ");
  svg.setAttribute("aria-label", label);
  if (data.length === 0) {
    frag.append(svg);
    return frag;
  }
  // 柱子从 0 长出，纵轴必须含 0；折线看的是走势，纵轴跟着数据范围走（上下各留一成），底线画在最低处。
  const lo = Math.min(...data.map((d) => d.value));
  const hi = Math.max(...data.map((d) => d.value));
  const pad = kind === "line" ? (hi - lo || Math.abs(hi) || 1) * 0.1 : 0;
  const max = kind === "line" ? hi + pad : Math.max(0, hi);
  const min = kind === "line" ? lo - pad : Math.min(0, lo);
  const span = max - min || 1;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const y = (v: number) => padT + ((max - v) / span) * plotH;
  const base = kind === "line" ? y(min) : y(0);
  const band = plotW / data.length;
  const cx = (i: number) => padL + band * i + band / 2;

  // 隐退的网格：中线一条，基线一条。
  svg.append(s("line", { x1: padL, x2: W - padR, y1: y((max + min) / 2), y2: y((max + min) / 2), class: "gx-grid" }));
  const maxIdx = data.reduce((bi, d, i) => (d.value > data[bi]!.value ? i : bi), 0);

  const show = (i: number, x: number, yy: number) => {
    const d = data[i]!;
    tip.textContent = `${d.label}: ${fmt(d.value)}${unit}`;
    tip.hidden = false;
    tip.style.left = `${(x / W) * 100}%`;
    tip.style.top = `${(yy / H) * 100}%`;
  };
  const hide = () => {
    tip.hidden = true;
  };

  if (kind === "bar") {
    const bw = Math.min(24, band * 0.6);
    data.forEach((d, i) => {
      const x = cx(i) - bw / 2;
      const top = y(Math.max(d.value, 0));
      const bottom = y(Math.min(d.value, 0));
      const hgt = Math.max(bottom - top, 1);
      const r = Math.min(4, hgt, bw / 2);
      const up = d.value >= 0;
      const path = up
        ? `M${x},${bottom} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${bottom} Z`
        : `M${x},${top} V${bottom - r} Q${x},${bottom} ${x + r},${bottom} H${x + bw - r} Q${x + bw},${bottom} ${x + bw},${bottom - r} V${top} Z`;
      svg.append(s("path", { d: path, class: "gx-mark" }));
      const hit = s("rect", { x: padL + band * i, y: padT, width: band, height: plotH, class: "gx-hit" });
      hit.addEventListener("mouseenter", () => show(i, cx(i), up ? top : bottom));
      hit.addEventListener("mouseleave", hide);
      svg.append(hit);
      if (i === maxIdx) {
        const t = s("text", { x: cx(i), y: top - 6, class: "gx-chart-value", "text-anchor": "middle" });
        t.textContent = `${fmt(d.value)}${unit}`;
        svg.append(t);
      }
    });
  } else {
    const pts = data.map((d, i) => `${cx(i)},${y(d.value)}`).join(" ");
    svg.append(s("polyline", { points: pts, class: "gx-line" }));
    data.forEach((d, i) => {
      const dot = s("circle", { cx: cx(i), cy: y(d.value), r: 4, class: i === data.length - 1 ? "gx-dot gx-dot--end" : "gx-dot" });
      svg.append(dot);
      const hit = s("rect", { x: padL + band * i, y: padT, width: band, height: plotH, class: "gx-hit" });
      hit.addEventListener("mouseenter", () => {
        dot.classList.add("gx-dot--on");
        show(i, cx(i), y(d.value));
      });
      hit.addEventListener("mouseleave", () => {
        dot.classList.remove("gx-dot--on");
        hide();
      });
      svg.append(hit);
    });
    const last = data[data.length - 1]!;
    const t = s("text", { x: cx(data.length - 1), y: y(last.value) - 10, class: "gx-chart-value", "text-anchor": "middle" });
    t.textContent = `${fmt(last.value)}${unit}`;
    svg.append(t);
  }
  svg.append(s("line", { x1: padL, x2: W - padR, y1: base, y2: base, class: "gx-axis" }));
  // 类目标签：多了就隔一个标一个。
  const every = data.length > 12 ? Math.ceil(data.length / 12) : 1;
  data.forEach((d, i) => {
    if (i % every !== 0) return;
    const t = s("text", { x: cx(i), y: H - 8, class: "gx-chart-label", "text-anchor": "middle" });
    t.textContent = d.label;
    svg.append(t);
  });
  const wrap = document.createElement("div");
  wrap.className = "gx-chart-plot";
  wrap.append(svg, tip);
  frag.append(wrap);
  return frag;
}
