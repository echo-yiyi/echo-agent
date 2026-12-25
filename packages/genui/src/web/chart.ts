/**
 * 网页渲染器的图：柱、折线、面积、饼。颜色只用主题的 `--gx-series-1` 到 `-8`，按序列的先后固定分配；文字一律用文字色。
 * 多条序列一定带图例。浅色主题里有几个颜色和底色反差不大，所以图例或柱顶同时写出数值，不只靠颜色认。
 */
const SVG = "http://www.w3.org/2000/svg";
/** 分类色只有这么多；更多的序列不画，饼图多出来的合成一块。 */
const MAX_SERIES = 8;

function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}
function div(cls: string, text?: string): HTMLElement {
  const el = document.createElement("div");
  el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

function fmt(v: number): string {
  const r = Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
  return r.toLocaleString("en-US");
}

interface Series {
  readonly label: string;
  /** 和 `labels` 一一对应；没有数的是 NaN，画成断开。 */
  readonly values: readonly number[];
}
interface ChartData {
  readonly labels: readonly string[];
  readonly series: readonly Series[];
}

function chartData(p: Readonly<Record<string, unknown>>): ChartData {
  const data = (Array.isArray(p["data"]) ? p["data"] : []).filter((d): d is Record<string, unknown> => typeof d === "object" && d !== null);
  const given = (Array.isArray(p["series"]) ? p["series"] : []).filter((d): d is Record<string, unknown> => typeof d === "object" && d !== null);
  const defs = given.length > 0 ? given.slice(0, MAX_SERIES).map((d) => ({ key: str(d["key"]), label: str(d["label"]) || str(d["key"]) })) : [{ key: "value", label: "" }];
  const at = (d: Record<string, unknown>, key: string) => (typeof d[key] === "number" && Number.isFinite(d[key]) ? (d[key] as number) : Number.NaN);
  const rows = data.filter((d) => defs.some((f) => !Number.isNaN(at(d, f.key))));
  return { labels: rows.map((d) => str(d["label"])), series: defs.map((f) => ({ label: f.label, values: rows.map((d) => at(d, f.key)) })) };
}

/** 浮在图上的说明：标题一行，每条序列一行。 */
function tooltip(): { el: HTMLElement; show(xPct: number, yPct: number, title: string, rows: { cls: string; text: string }[]): void; hide(): void } {
  const el = div("gx-tip");
  el.hidden = true;
  return {
    el,
    show(x, y, title, rows) {
      el.replaceChildren(document.createTextNode(title));
      for (const r of rows) el.append(div(`gx-tip-row ${r.cls}`, r.text));
      el.hidden = false;
      el.style.left = `${x}%`;
      el.style.top = `${y}%`;
    },
    hide() {
      el.hidden = true;
    },
  };
}

function legend(items: { cls: string; label: string; value: string }[]): HTMLElement {
  const el = div("gx-legend");
  for (const i of items) {
    const row = div(`gx-legend-item ${i.cls}`);
    row.append(div("gx-legend-key"), div("gx-legend-label", i.label));
    if (i.value !== "") row.append(div("gx-legend-value", i.value));
    el.append(row);
  }
  return el;
}

/** 按宽度 `W` 画一张图。没有可画的数时只有一个空的画布。 */
export function drawChart(p: Readonly<Record<string, unknown>>, W: number): DocumentFragment {
  const frag = document.createDocumentFragment();
  const unit = str(p["unit"]);
  const { labels, series } = chartData(p);
  const kind = p["kind"] === "line" || p["kind"] === "area" || p["kind"] === "pie" ? p["kind"] : "bar";
  if (labels.length === 0) frag.append(s("svg", { viewBox: `0 0 ${W} 180`, class: "gx-chart-svg", role: "img", "aria-label": "" }));
  else if (kind === "pie") drawPie(frag, labels, series[0]!.values, unit);
  else drawPlot(frag, labels, series, kind, unit, W);
  return frag;
}

function drawPlot(frag: DocumentFragment, labels: readonly string[], series: readonly Series[], kind: "bar" | "line" | "area", unit: string, W: number): void {
  const H = 180;
  const padL = 8;
  const padR = 8;
  const padT = 22;
  const padB = 26;
  const many = series.length > 1;
  const text = (v: number) => (Number.isNaN(v) ? "–" : `${fmt(v)}${unit}`);
  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, class: "gx-chart-svg", role: "img" });
  svg.setAttribute("aria-label", series.map((r) => (many ? `${r.label}: ` : "") + labels.map((l, i) => `${l} ${text(r.values[i]!)}`).join(", ")).join("; "));
  const tip = tooltip();

  // 柱子和面积从 0 长出，纵轴必须含 0；折线看的是走势，纵轴跟着数据范围走（上下各留一成），底线画在最低处。
  const all = series.flatMap((r) => r.values).filter((v) => !Number.isNaN(v));
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const pad = kind === "line" ? (hi - lo || Math.abs(hi) || 1) * 0.1 : 0;
  const max = kind === "line" ? hi + pad : Math.max(0, hi);
  const min = kind === "line" ? lo - pad : Math.min(0, lo);
  const span = max - min || 1;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const y = (v: number) => padT + ((max - v) / span) * plotH;
  const base = kind === "line" ? y(min) : y(0);
  const band = plotW / labels.length;
  const cx = (i: number) => padL + band * i + band / 2;
  const label = (x: number, yy: number, v: number) => {
    const t = s("text", { x, y: yy, class: "gx-chart-value", "text-anchor": "middle" });
    t.textContent = text(v);
    svg.append(t);
  };

  // 隐退的网格：中线一条，基线一条。
  svg.append(s("line", { x1: padL, x2: W - padR, y1: y((max + min) / 2), y2: y((max + min) / 2), class: "gx-grid" }));

  /** 每个类目上要跟着悬停亮起来的点。 */
  const dots: SVGElement[][] = labels.map(() => []);
  if (kind === "bar") {
    const gapW = 2;
    const bw = Math.min(24, (band * (many ? 0.76 : 0.6) - gapW * (series.length - 1)) / series.length);
    const groupW = bw * series.length + gapW * (series.length - 1);
    const peak = hi;
    // 一条序列只标最大的；几条序列而且柱子不多、放得下时每根都标
    const labelAll = many && bw >= 22 && labels.length * series.length <= 8;
    let peaked = false;
    labels.forEach((_l, i) => {
      series.forEach((r, k) => {
        const v = r.values[i]!;
        if (Number.isNaN(v)) return;
        const x = cx(i) - groupW / 2 + k * (bw + gapW);
        const top = y(Math.max(v, 0));
        const bottom = y(Math.min(v, 0));
        const hgt = Math.max(bottom - top, 1);
        const c = Math.min(4, hgt, bw / 2);
        const d =
          v >= 0
            ? `M${x},${bottom} V${top + c} Q${x},${top} ${x + c},${top} H${x + bw - c} Q${x + bw},${top} ${x + bw},${top + c} V${bottom} Z`
            : `M${x},${top} V${bottom - c} Q${x},${bottom} ${x + c},${bottom} H${x + bw - c} Q${x + bw},${bottom} ${x + bw},${bottom - c} V${top} Z`;
        svg.append(s("path", { d, class: `gx-mark gx-s${k + 1}` }));
        if (labelAll || (!many && v === peak && !peaked)) {
          peaked = true;
          label(x + bw / 2, top - 6, v);
        }
      });
    });
  } else {
    series.forEach((r, k) => {
      // 中间缺数的地方断开
      const runs: number[][] = [];
      r.values.forEach((v, i) => {
        if (Number.isNaN(v)) return;
        const last = runs[runs.length - 1];
        if (last !== undefined && last[last.length - 1] === i - 1) last.push(i);
        else runs.push([i]);
      });
      const pathOf = (run: number[]) => run.map((i, j) => `${j === 0 ? "M" : "L"}${cx(i)},${y(r.values[i]!)}`).join(" ");
      if (kind === "area") for (const run of runs) svg.append(s("path", { d: `${pathOf(run)} L${cx(run[run.length - 1]!)},${base} L${cx(run[0]!)},${base} Z`, class: `gx-area gx-s${k + 1}` }));
      svg.append(s("path", { d: runs.map(pathOf).join(" "), class: `gx-line gx-s${k + 1}` }));
      const end = runs[runs.length - 1]?.at(-1);
      r.values.forEach((v, i) => {
        if (Number.isNaN(v)) return;
        // 前后都缺数的点画不出线，把点一直亮着
        const alone = runs.some((run) => run.length === 1 && run[0] === i);
        const dot = s("circle", { cx: cx(i), cy: y(v), r: 4, class: `gx-dot gx-s${k + 1}${i === end || alone ? " gx-dot--end" : ""}` });
        svg.append(dot);
        dots[i]!.push(dot);
      });
      if (!many && end !== undefined) label(cx(end), y(r.values[end]!) - 10, r.values[end]!);
    });
  }

  labels.forEach((l, i) => {
    const top = Math.min(...series.map((r) => r.values[i]!).filter((v) => !Number.isNaN(v)).map((v) => y(Math.max(v, kind === "bar" ? 0 : v))));
    const hit = s("rect", { x: padL + band * i, y: padT, width: band, height: plotH, class: "gx-hit" });
    hit.addEventListener("mouseenter", () => {
      for (const d of dots[i]!) d.classList.add("gx-dot--on");
      if (many) tip.show((cx(i) / W) * 100, (top / H) * 100, l, series.map((r, k) => ({ cls: `gx-s${k + 1}`, text: `${r.label} ${text(r.values[i]!)}` })));
      else tip.show((cx(i) / W) * 100, (top / H) * 100, `${l}: ${text(series[0]!.values[i]!)}`, []);
    });
    hit.addEventListener("mouseleave", () => {
      for (const d of dots[i]!) d.classList.remove("gx-dot--on");
      tip.hide();
    });
    svg.append(hit);
  });

  svg.append(s("line", { x1: padL, x2: W - padR, y1: base, y2: base, class: "gx-axis" }));
  // 类目标签：多了就隔几个标一个，窄屏上隔得更开。
  const every = Math.max(1, Math.ceil(labels.length / Math.max(2, Math.min(12, Math.floor(plotW / 42)))));
  labels.forEach((l, i) => {
    if (i % every !== 0) return;
    const t = s("text", { x: cx(i), y: H - 8, class: "gx-chart-label", "text-anchor": "middle" });
    t.textContent = l;
    svg.append(t);
  });
  const wrap = div("gx-chart-plot");
  wrap.append(svg, tip.el);
  frag.append(wrap);
  if (many) {
    // 线和面积的图例带上最后一个数；柱子没有「最后」这回事
    const last = (r: Series) => (kind === "bar" ? "" : text(r.values.filter((v) => !Number.isNaN(v)).at(-1) ?? Number.NaN));
    frag.append(legend(series.map((r, k) => ({ cls: `gx-s${k + 1}`, label: r.label, value: last(r) }))));
  }
}

function drawPie(frag: DocumentFragment, labels: readonly string[], values: readonly number[], unit: string): void {
  const all = labels.map((label, i) => ({ label, value: values[i]! })).filter((d) => d.value > 0);
  const slices = all.length <= MAX_SERIES ? all : [...all.slice(0, MAX_SERIES - 1), { label: `+${all.length - MAX_SERIES + 1}`, value: all.slice(MAX_SERIES - 1).reduce((a, d) => a + d.value, 0) }];
  const total = slices.reduce((a, d) => a + d.value, 0) || 1;
  const pct = (v: number) => `${Math.round((v / total) * 1000) / 10}%`;
  const svg = s("svg", { viewBox: "0 0 160 160", class: "gx-pie-svg", role: "img", "aria-label": slices.map((d) => `${d.label} ${fmt(d.value)}${unit} (${pct(d.value)})`).join(", ") });
  const tip = tooltip();
  const R = 76;
  const r = 44;
  const at = (rad: number, a: number) => `${80 + rad * Math.sin(a)},${80 - rad * Math.cos(a)}`;
  let from = 0;
  slices.forEach((d, i) => {
    const sweep = (d.value / total) * Math.PI * 2;
    // 整圈的弧起点和终点重合，画不出来：少画一点点
    const to = from + Math.min(sweep, Math.PI * 2 - 1e-4);
    const big = to - from > Math.PI ? 1 : 0;
    const path = s("path", { d: `M${at(R, from)} A${R},${R} 0 ${big} 1 ${at(R, to)} L${at(r, to)} A${r},${r} 0 ${big} 0 ${at(r, from)} Z`, class: `gx-slice gx-s${i + 1}` });
    const mid = (from + to) / 2;
    path.addEventListener("mouseenter", () => tip.show(50 + (R / 1.6) * Math.sin(mid) * 0.8, 50 - (R / 1.6) * Math.cos(mid) * 0.8, `${d.label}: ${fmt(d.value)}${unit} (${pct(d.value)})`, []));
    path.addEventListener("mouseleave", () => tip.hide());
    svg.append(path);
    from += sweep;
  });
  const plot = div("gx-pie-plot");
  plot.append(svg, tip.el);
  const wrap = div("gx-pie");
  wrap.append(plot, legend(slices.map((d, i) => ({ cls: `gx-s${i + 1}`, label: d.label, value: `${fmt(d.value)}${unit} · ${pct(d.value)}` }))));
  frag.append(wrap);
}
