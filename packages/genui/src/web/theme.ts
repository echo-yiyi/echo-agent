/**
 * 网页参考渲染器的主题。同一棵组件树、同一套 DOM，换一个类名就换一种长相——
 * 组件目录只定语义（`gap: "s" | "m" | "l"`、`tone: "muted"`），缺省的像素与颜色全在这里。模型写了 `style` 时叠在上面，
 * `$accent` 这类主题色取这里的变量（`renderer.ts` 的 `COLOR_VARS`）。块裁在自己的框里（`overflow: clip` 加
 * `isolation: isolate`），绝对定位和层叠都出不去。
 *
 * - `panel`：观测面板同一家族，浅底、细线、蓝色强调，紧凑。
 * - `paper`：纸本，暖白纸面、衬线标题、发丝线表格、墨色按钮，像一张印出来的卡片。
 * - `midnight`：夜间，深底、薄荷绿强调、玻璃感卡片。
 * - `mobile`：移动原生，分组列表、行内标签、iOS 式开关与分段控件、整宽按钮。
 *
 * 图表的八个分类色按固定顺序用，深浅两套都在各主题的底色上校验过色觉障碍下相邻两色分得开；文字一律用文字色。
 */
export const THEMES = ["panel", "paper", "midnight", "mobile"] as const;
export type ThemeName = (typeof THEMES)[number];

export const THEME_LABELS: Readonly<Record<ThemeName, string>> = {
  panel: "面板",
  paper: "纸本",
  midnight: "夜间",
  mobile: "移动原生",
};

/** 主题类名：加在包住回答的容器上。 */
export function themeClass(theme: ThemeName): string {
  return `gx gx--${theme}`;
}

export const GENUI_CSS = String.raw`
/* ---------- 结构（所有主题共用） ---------- */
.gx { font-family: var(--gx-font); color: var(--gx-ink); font-size: var(--gx-size); line-height: 1.5; -webkit-font-smoothing: antialiased; }
.gx *, .gx *::before, .gx *::after { box-sizing: border-box; }
.gx-block { background: var(--gx-surface); border: var(--gx-card-border); border-radius: var(--gx-radius-card); padding: var(--gx-pad-card); box-shadow: var(--gx-card-shadow); margin: 12px 0; position: relative; isolation: isolate; overflow: hidden; overflow: clip; }
.gx-block--pending { min-height: 72px; }
.gx-pending { color: var(--gx-ink-3); font-size: 0.92em; display: flex; align-items: center; gap: 10px; }
.gx-pending::before { content: ""; width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--gx-line); border-top-color: var(--gx-accent); animation: gx-spin 0.9s linear infinite; }
@keyframes gx-spin { to { transform: rotate(360deg); } }
.gx-problem { color: var(--gx-ink-3); font-style: italic; font-size: 0.92em; margin-top: 8px; }
.gx-fallback { color: var(--gx-ink-3); font-style: italic; font-size: 0.92em; }
.gx-stack { display: flex; flex-direction: column; min-width: 0; }
.gx-stack[data-dir="row"] { flex-direction: row; flex-wrap: wrap; align-items: center; }
.gx-stack[data-gap="s"] { gap: var(--gx-gap-s); } .gx-stack[data-gap="m"] { gap: var(--gx-gap-m); } .gx-stack[data-gap="l"] { gap: var(--gx-gap-l); }
.gx-stack[data-align="start"] { align-items: flex-start; } .gx-stack[data-align="center"] { align-items: center; }
.gx-stack[data-align="end"] { align-items: flex-end; } .gx-stack[data-align="stretch"] { align-items: stretch; }
.gx-stack[data-dir="row"] > .gx-field { flex: 1 1 160px; }
.gx-text { margin: 0; overflow-wrap: anywhere; }
.gx-text[data-variant="title"] { font-family: var(--gx-font-display); font-size: var(--gx-size-title); font-weight: var(--gx-weight-title); letter-spacing: var(--gx-track-title); line-height: 1.25; }
.gx-text[data-variant="caption"] { font-size: var(--gx-size-caption); color: var(--gx-ink-2); }
.gx-text[data-tone="muted"] { color: var(--gx-ink-3); }
.gx-text[data-tone="positive"] { color: var(--gx-ok); }
.gx-text[data-tone="negative"] { color: var(--gx-bad); }
.gx-btn { font: inherit; font-weight: 600; cursor: pointer; border-radius: var(--gx-radius-ctl); padding: var(--gx-pad-btn); border: 1px solid transparent; transition: filter .12s, background .12s, transform .06s; }
.gx-btn:active:not(:disabled) { transform: translateY(1px); }
.gx-btn[data-variant="primary"] { background: var(--gx-btn-bg); color: var(--gx-btn-ink); }
.gx-btn[data-variant="secondary"] { background: var(--gx-btn2-bg); color: var(--gx-btn2-ink); border-color: var(--gx-btn2-line); }
.gx-btn:hover:not(:disabled) { filter: brightness(1.06); }
.gx-btn:disabled { opacity: .45; cursor: default; }
.gx-btn:focus-visible, .gx-seg-opt:focus-visible, .gx-switch:focus-visible, .gx-input:focus-visible, .gx-select:focus-visible, .gx-range:focus-visible { outline: 2px solid var(--gx-accent); outline-offset: 2px; }
.gx-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.gx-label { font-size: var(--gx-size-label); color: var(--gx-ink-2); font-weight: var(--gx-weight-label); }
.gx-field-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.gx-value { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--gx-ink); }
.gx-range { -webkit-appearance: none; appearance: none; width: 100%; height: 22px; background: transparent; margin: 0; cursor: pointer; }
.gx-range::-webkit-slider-runnable-track { height: var(--gx-track); border-radius: 99px; background: linear-gradient(to right, var(--gx-accent) 0 var(--gx-fill, 0%), var(--gx-track-bg) var(--gx-fill, 0%) 100%); }
.gx-range::-moz-range-track { height: var(--gx-track); border-radius: 99px; background: var(--gx-track-bg); }
.gx-range::-moz-range-progress { height: var(--gx-track); border-radius: 99px; background: var(--gx-accent); }
.gx-range::-webkit-slider-thumb { -webkit-appearance: none; width: var(--gx-thumb); height: var(--gx-thumb); border-radius: 50%; background: var(--gx-thumb-bg); border: var(--gx-thumb-border); box-shadow: var(--gx-thumb-shadow); margin-top: calc((var(--gx-track) - var(--gx-thumb)) / 2); }
.gx-range::-moz-range-thumb { width: var(--gx-thumb); height: var(--gx-thumb); border-radius: 50%; background: var(--gx-thumb-bg); border: var(--gx-thumb-border); box-shadow: var(--gx-thumb-shadow); }
.gx-input, .gx-select { font: inherit; color: var(--gx-ink); background: var(--gx-field-bg); border: 1px solid var(--gx-line); border-radius: var(--gx-radius-ctl); padding: 7px 10px; min-width: 0; width: 100%; }
.gx-field--toggle { flex-direction: row; align-items: center; justify-content: space-between; gap: 12px; }
.gx-switch { flex: none; position: relative; width: var(--gx-sw-w); height: var(--gx-sw-h); border-radius: 99px; border: 0; background: var(--gx-track-bg); cursor: pointer; padding: 0; transition: background .15s; }
.gx-switch[aria-checked="true"] { background: var(--gx-switch-on); }
.gx-switch-knob { position: absolute; top: 2px; left: 2px; width: calc(var(--gx-sw-h) - 4px); height: calc(var(--gx-sw-h) - 4px); border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.25); transition: transform .15s; }
.gx-switch[aria-checked="true"] .gx-switch-knob { transform: translateX(calc(var(--gx-sw-w) - var(--gx-sw-h))); }
.gx-seg { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; background: var(--gx-seg-bg); border-radius: var(--gx-radius-ctl); border: var(--gx-seg-border); }
.gx-seg-opt { font: inherit; font-size: 0.94em; border: 0; background: transparent; color: var(--gx-ink-2); padding: 5px 12px; border-radius: calc(var(--gx-radius-ctl) - 2px); cursor: pointer; }
.gx-seg-opt[aria-checked="true"] { background: var(--gx-seg-on); color: var(--gx-seg-on-ink); box-shadow: var(--gx-seg-shadow); font-weight: 600; }
.gx-table-wrap { overflow-x: auto; }
.gx-table { border-collapse: collapse; width: 100%; font-size: 0.95em; }
.gx-table th { text-align: left; font-weight: 600; color: var(--gx-ink-2); font-size: var(--gx-size-label); padding: 8px 10px; border-bottom: 1px solid var(--gx-line-strong); white-space: nowrap; }
.gx-table td { padding: 8px 10px; border-bottom: 1px solid var(--gx-line-soft); }
.gx-table .gx-num { text-align: right; font-variant-numeric: tabular-nums; }
.gx-chart { margin: 0; }
.gx-chart-plot { position: relative; }
.gx-chart-svg { width: 100%; height: auto; display: block; overflow: visible; }
.gx-chart-svg .gx-mark { fill: var(--gx-c); }
.gx-chart-svg .gx-area { fill: var(--gx-c); opacity: .14; }
.gx-chart-svg .gx-line { fill: none; stroke: var(--gx-c); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
.gx-chart-svg .gx-dot { fill: var(--gx-c); stroke: var(--gx-surface); stroke-width: 2; opacity: 0; }
.gx-chart-svg .gx-dot--end, .gx-chart-svg .gx-dot--on { opacity: 1; }
.gx-chart-svg .gx-hit { fill: transparent; }
.gx-chart-svg .gx-hit:hover { fill: var(--gx-hover); }
.gx-chart-svg .gx-grid { stroke: var(--gx-line-soft); stroke-width: 1; }
.gx-chart-svg .gx-axis { stroke: var(--gx-line-strong); stroke-width: 1; }
.gx-chart-svg .gx-chart-label { fill: var(--gx-ink-3); font-size: 11px; font-family: var(--gx-font); }
.gx-chart-svg .gx-chart-value { fill: var(--gx-ink); font-size: 12px; font-weight: 600; font-family: var(--gx-font); }
.gx-tip { position: absolute; transform: translate(-50%, calc(-100% - 8px)); background: var(--gx-tip-bg); color: var(--gx-tip-ink); font-size: 12px; padding: 4px 8px; border-radius: 6px; pointer-events: none; white-space: nowrap; }
.gx-img { max-width: 100%; border-radius: var(--gx-radius-ctl); display: block; }
.gx-img-blocked { font-size: 0.88em; color: var(--gx-ink-3); border: 1px dashed var(--gx-line-strong); border-radius: var(--gx-radius-ctl); padding: 14px; text-align: center; background: var(--gx-raised); }
.gx-divider { border: 0; border-top: 1px solid var(--gx-line); margin: 2px 0; width: 100%; }
.gx-unknown { color: var(--gx-ink-3); font-family: monospace; }

.gx-tip-row { display: flex; align-items: center; gap: 6px; }
.gx-tip-row::before, .gx-legend-key { content: ""; flex: none; width: 9px; height: 9px; border-radius: 3px; background: var(--gx-c); }
.gx-s1 { --gx-c: var(--gx-series-1); } .gx-s2 { --gx-c: var(--gx-series-2); } .gx-s3 { --gx-c: var(--gx-series-3); } .gx-s4 { --gx-c: var(--gx-series-4); }
.gx-s5 { --gx-c: var(--gx-series-5); } .gx-s6 { --gx-c: var(--gx-series-6); } .gx-s7 { --gx-c: var(--gx-series-7); } .gx-s8 { --gx-c: var(--gx-series-8); }
.gx-legend { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; font-size: 12px; }
.gx-legend-item { display: flex; align-items: center; gap: 6px; min-width: 0; }
.gx-legend-label { color: var(--gx-ink-2); overflow-wrap: anywhere; }
.gx-legend-value { color: var(--gx-ink); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.gx-pie { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 24px; }
.gx-pie-plot { position: relative; flex: none; width: 160px; }
.gx-pie-svg { display: block; width: 160px; height: 160px; }
.gx-pie-svg .gx-slice { fill: var(--gx-c); stroke: var(--gx-surface); stroke-width: 2; stroke-linejoin: round; }
.gx-pie .gx-legend { flex: 0 1 280px; flex-direction: column; flex-wrap: nowrap; margin: 0; }
.gx-pie .gx-legend-value { margin-left: auto; }
.gx-card { background: var(--gx-raised); border: 1px solid var(--gx-line); border-radius: var(--gx-radius-ctl); padding: 14px; display: flex; flex-direction: column; gap: var(--gx-gap-m); min-width: 0; }
.gx-card .gx-card { background: var(--gx-surface); }
.gx-card-title { font-family: var(--gx-font-display); font-weight: var(--gx-weight-title); font-size: 1.08em; line-height: 1.3; }
.gx-card-sub { color: var(--gx-ink-3); font-size: var(--gx-size-caption); margin-top: 2px; }
.gx-card-body { display: flex; flex-direction: column; gap: var(--gx-gap-m); min-width: 0; }
.gx-card-head[hidden], .gx-card-title[hidden], .gx-card-body:empty { display: none; }
.gx-grid { --gx-gap: var(--gx-gap-m); display: grid; gap: var(--gx-gap); grid-template-columns: repeat(auto-fit, minmax(max(132px, calc((100% - (var(--gx-cols) - 1) * var(--gx-gap)) / var(--gx-cols))), 1fr)); min-width: 0; }
.gx-grid[data-gap="s"] { --gx-gap: var(--gx-gap-s); } .gx-grid[data-gap="l"] { --gx-gap: var(--gx-gap-l); }
.gx-grid > * { min-width: 0; }
.gx-tablist { display: flex; gap: 4px; box-shadow: inset 0 -1px 0 var(--gx-line); overflow-x: auto; overflow-y: hidden; }
.gx-tab { font: inherit; background: none; border: 0; border-bottom: 2px solid transparent; padding: 7px 12px; color: var(--gx-ink-2); cursor: pointer; white-space: nowrap; }
.gx-tab:hover:not(:disabled) { color: var(--gx-ink); }
.gx-tab[aria-selected="true"] { color: var(--gx-accent); border-bottom-color: var(--gx-accent); font-weight: 600; }
.gx-tab-panel { padding-top: var(--gx-gap-m); display: flex; flex-direction: column; gap: var(--gx-gap-m); }
.gx-collapse { border-bottom: 1px solid var(--gx-line); }
.gx-collapse-head { font: inherit; font-weight: 600; color: var(--gx-ink); background: none; border: 0; width: 100%; padding: 9px 0; display: flex; align-items: center; gap: 9px; text-align: left; cursor: pointer; }
.gx-collapse-mark { flex: none; width: 7px; height: 7px; margin: 0 3px 0 1px; border-right: 2px solid var(--gx-ink-3); border-bottom: 2px solid var(--gx-ink-3); transform: rotate(-45deg); transition: transform .12s; }
.gx-collapse-head[aria-expanded="true"] .gx-collapse-mark { transform: rotate(45deg); }
.gx-collapse-body { padding: 0 0 12px 20px; display: flex; flex-direction: column; gap: var(--gx-gap-m); }
.gx-collapse-body[hidden] { display: none; }
.gx-stat { display: flex; flex-direction: column; min-width: 0; }
.gx-stat-label { color: var(--gx-ink-2); font-size: var(--gx-size-caption); }
.gx-stat-value { font-family: var(--gx-font-display); font-size: 1.85em; font-weight: 650; line-height: 1.25; letter-spacing: -.01em; overflow-wrap: anywhere; }
.gx-stat-delta { font-size: var(--gx-size-caption); font-weight: 600; font-variant-numeric: tabular-nums; color: var(--gx-ink-3); }
.gx-stat-delta[data-dir="up"]::before { content: "▲ "; font-size: .75em; } .gx-stat-delta[data-dir="down"]::before { content: "▼ "; font-size: .75em; }
.gx-stat-delta[data-tone="positive"] { color: var(--gx-ok); } .gx-stat-delta[data-tone="negative"] { color: var(--gx-bad); }
.gx-badge { --gx-t: var(--gx-ink-2); display: inline-block; align-self: flex-start; font-size: 12px; font-weight: 600; line-height: 1.5; padding: 1px 8px; border-radius: 99px; color: var(--gx-t); background: color-mix(in srgb, var(--gx-t) 12%, transparent); white-space: nowrap; }
.gx-stack[data-dir="row"] > .gx-badge, .gx-stack[data-align] > .gx-badge { align-self: auto; }
[data-tone="accent"].gx-badge, .gx-callout { --gx-t: var(--gx-accent); }
[data-tone="positive"]:is(.gx-badge, .gx-callout) { --gx-t: var(--gx-ok); }
[data-tone="warning"]:is(.gx-badge, .gx-callout) { --gx-t: var(--gx-warn); }
[data-tone="negative"]:is(.gx-badge, .gx-callout) { --gx-t: var(--gx-bad); }
.gx-callout { display: flex; gap: 10px; padding: 11px 13px; border-radius: var(--gx-radius-ctl); background: color-mix(in srgb, var(--gx-t) 9%, transparent); border: 1px solid color-mix(in srgb, var(--gx-t) 28%, transparent); }
.gx-callout-icon { color: var(--gx-t); flex: none; line-height: 1.5; }
.gx-callout-main { min-width: 0; flex: 1; }
.gx-callout-title { font-weight: 650; }
.gx-callout-body { display: flex; flex-direction: column; gap: var(--gx-gap-s); }
.gx-icon-box { display: inline-flex; align-items: center; }
.gx-icon { width: 1.25em; height: 1.25em; vertical-align: -.25em; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.gx-progress { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.gx-progress-bar { height: 8px; border-radius: 99px; background: var(--gx-track-bg); overflow: hidden; }
.gx-progress-fill { height: 100%; border-radius: 99px; background: var(--gx-accent); transition: width .2s; }
.gx-stack[data-dir="row"] > :is(.gx-progress, .gx-card, .gx-stat, .gx-callout) { flex: 1 1 140px; }
.gx-list, .gx-timeline { list-style: none; margin: 0; padding: 0; min-width: 0; }
.gx-row { display: flex; align-items: center; gap: 11px; padding: 9px 0; border-bottom: 1px solid var(--gx-line-soft); }
.gx-row:last-child { border-bottom: 0; }
.gx-row-icon { flex: none; color: var(--gx-accent); font-size: 1.1em; }
.gx-row-main { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.gx-row-sub { color: var(--gx-ink-3); font-size: var(--gx-size-caption); }
.gx-row-end { flex: none; max-width: 55%; display: flex; align-items: center; gap: 8px; font-variant-numeric: tabular-nums; }
.gx-row-icon[hidden], .gx-row-end[hidden] { display: none; }
.gx-step { display: flex; gap: 12px; position: relative; padding-bottom: 14px; }
.gx-step:last-child { padding-bottom: 0; }
.gx-step::before { content: ""; position: absolute; left: 5px; top: 16px; bottom: -4px; width: 2px; background: var(--gx-line); }
.gx-step:last-child::before { display: none; }
.gx-step-dot { flex: none; width: 12px; height: 12px; margin-top: .32em; border-radius: 50%; border: 2px solid var(--gx-accent); background: var(--gx-surface); position: relative; }
.gx-step[data-status="done"] .gx-step-dot { background: var(--gx-accent); }
.gx-step[data-status="current"] .gx-step-dot { background: var(--gx-accent); box-shadow: 0 0 0 4px color-mix(in srgb, var(--gx-accent) 22%, transparent); }
.gx-step[data-status="upcoming"] .gx-step-dot { border-color: color-mix(in srgb, var(--gx-ink-3) 55%, transparent); }
.gx-step-main { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.gx-step-time { color: var(--gx-ink-3); font-size: var(--gx-size-caption); font-variant-numeric: tabular-nums; }
.gx-step-title { font-weight: 600; }
.gx-step[data-status="upcoming"] .gx-step-title { color: var(--gx-ink-2); }
.gx-step-desc { color: var(--gx-ink-2); }
.gx-area { resize: vertical; min-height: 4.6em; line-height: 1.5; }
.gx-check { font: inherit; color: var(--gx-ink); background: none; border: 0; padding: 4px 0; display: flex; align-items: flex-start; gap: 9px; text-align: left; cursor: pointer; }
.gx-check:disabled { cursor: default; }
.gx-check-box { flex: none; width: 18px; height: 18px; margin-top: .1em; border: 1.5px solid var(--gx-line-strong); border-radius: 5px; background: var(--gx-field-bg); color: transparent; display: grid; place-items: center; }
.gx-check-box .gx-icon { width: 14px; height: 14px; stroke-width: 3; }
.gx-check[aria-checked="true"] .gx-check-box { background: var(--gx-check-on); border-color: var(--gx-check-on); color: var(--gx-surface); }
.gx-check-label { overflow-wrap: anywhere; }
.gx-tab:focus-visible, .gx-collapse-head:focus-visible, .gx-check:focus-visible { outline: 2px solid var(--gx-accent); outline-offset: -2px; border-radius: 4px; }
.gx-table td > .gx-stack, .gx-table td > .gx-field { min-width: 0; }
.gx-table .gx-btn, .gx-row-end .gx-btn { padding: 4px 11px; font-size: .92em; }

/* Markdown 正文 */
.gx-md { color: var(--gx-ink); }
.gx-md p { margin: 0 0 .7em; }
.gx-md h1, .gx-md h2, .gx-md h3 { font-family: var(--gx-font-display); margin: .9em 0 .4em; line-height: 1.3; }
.gx-md h1 { font-size: 1.3em; } .gx-md h2 { font-size: 1.15em; } .gx-md h3 { font-size: 1.05em; }
.gx-md ul, .gx-md ol { margin: 0 0 .7em; padding-left: 1.3em; }
.gx-md code { font-family: var(--gx-font-mono); font-size: .9em; background: var(--gx-raised); padding: 1px 5px; border-radius: 4px; }
.gx-md pre { background: var(--gx-raised); padding: 10px 12px; border-radius: var(--gx-radius-ctl); overflow-x: auto; }
.gx-md pre code { background: none; padding: 0; }
.gx-md strong { font-weight: 650; }
.gx-md table { border-collapse: collapse; margin: 0 0 .8em; font-size: .95em; display: block; overflow-x: auto; max-width: 100%; }
.gx-md th { font-weight: 600; color: var(--gx-ink-2); border-bottom: 1px solid var(--gx-line-strong); padding: 6px 10px; white-space: nowrap; }
.gx-md td { border-bottom: 1px solid var(--gx-line-soft); padding: 6px 10px; font-variant-numeric: tabular-nums; }
.gx-md blockquote { margin: 0 0 .7em; padding-left: 12px; border-left: 3px solid var(--gx-line-strong); color: var(--gx-ink-2); }

/* ---------- panel：观测面板同一家族 ---------- */
.gx--panel {
  --gx-font: system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --gx-font-display: var(--gx-font); --gx-font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --gx-size: 13px; --gx-size-title: 16px; --gx-size-caption: 12px; --gx-size-label: 12px;
  --gx-weight-title: 650; --gx-weight-label: 500; --gx-track-title: 0;
  --gx-bg: #F3F4F7; --gx-surface: #FFFFFF; --gx-raised: #F8F9FB; --gx-field-bg: #FFFFFF;
  --gx-line: #E2E5EB; --gx-line-soft: #ECEEF2; --gx-line-strong: #C9CFD8; --gx-hover: rgba(47,91,234,.06);
  --gx-ink: #14171C; --gx-ink-2: #434C5A; --gx-ink-3: #5E6775;
  --gx-accent: #2F5BEA; --gx-check-on: #2F5BEA; --gx-warn: #8A5A00; --gx-ok: #1A7A48; --gx-bad: #BC2C1D;
  --gx-btn-bg: #2F5BEA; --gx-btn-ink: #FFFFFF; --gx-btn2-bg: #FFFFFF; --gx-btn2-ink: #2148C7; --gx-btn2-line: #C9CFD8;
  --gx-radius-card: 10px; --gx-radius-ctl: 6px; --gx-pad-card: 16px; --gx-pad-btn: 7px 14px;
  --gx-card-border: 1px solid #E2E5EB; --gx-card-shadow: 0 1px 2px rgba(20,23,28,.04);
  --gx-gap-s: 6px; --gx-gap-m: 12px; --gx-gap-l: 20px;
  --gx-track: 4px; --gx-track-bg: #E2E5EB; --gx-thumb: 16px; --gx-thumb-bg: #FFFFFF; --gx-thumb-border: 2px solid #2F5BEA; --gx-thumb-shadow: none;
  --gx-sw-w: 34px; --gx-sw-h: 20px; --gx-switch-on: #2F5BEA;
  --gx-seg-bg: #F1F3F6; --gx-seg-border: 1px solid #E2E5EB; --gx-seg-on: #FFFFFF; --gx-seg-on-ink: #14171C; --gx-seg-shadow: 0 1px 2px rgba(20,23,28,.12);
  --gx-series-1: #257de0; --gx-series-2: #f47230; --gx-series-3: #00b894; --gx-series-4: #f2a600; --gx-series-5: #ee7fac; --gx-series-6: #008a17; --gx-series-7: #6a4ce2; --gx-series-8: #ec4647; --gx-tip-bg: #14171C; --gx-tip-ink: #FFFFFF;
}

/* ---------- paper：纸本 ---------- */
.gx--paper {
  --gx-font: "Iowan Old Style", "Palatino Linotype", Palatino, "Songti SC", "Noto Serif SC", Georgia, serif;
  --gx-font-display: "Iowan Old Style", "Songti SC", "Noto Serif SC", Georgia, serif; --gx-font-mono: "Courier New", ui-monospace, monospace;
  --gx-size: 15px; --gx-size-title: 22px; --gx-size-caption: 13px; --gx-size-label: 12px;
  --gx-weight-title: 600; --gx-weight-label: 600; --gx-track-title: -0.01em;
  --gx-bg: #EFE8DA; --gx-surface: #FBF7EF; --gx-raised: #F3ECDD; --gx-field-bg: transparent;
  --gx-line: #D9CDB6; --gx-line-soft: #E6DCC8; --gx-line-strong: #2B2620; --gx-hover: rgba(43,38,32,.05);
  --gx-ink: #2B2620; --gx-ink-2: #5A5045; --gx-ink-3: #7A6E5F;
  --gx-accent: #A63D1E; --gx-check-on: #2B2620; --gx-warn: #85590B; --gx-ok: #3F6B2A; --gx-bad: #A63D1E;
  --gx-btn-bg: #2B2620; --gx-btn-ink: #FBF7EF; --gx-btn2-bg: transparent; --gx-btn2-ink: #2B2620; --gx-btn2-line: #2B2620;
  --gx-radius-card: 3px; --gx-radius-ctl: 2px; --gx-pad-card: 26px 28px; --gx-pad-btn: 8px 18px;
  --gx-card-border: 1px solid #D9CDB6; --gx-card-shadow: 0 1px 0 #D9CDB6, 0 10px 24px -14px rgba(60,45,20,.35);
  --gx-gap-s: 8px; --gx-gap-m: 16px; --gx-gap-l: 26px;
  --gx-track: 2px; --gx-track-bg: #D9CDB6; --gx-thumb: 14px; --gx-thumb-bg: #FBF7EF; --gx-thumb-border: 2px solid #2B2620; --gx-thumb-shadow: none;
  --gx-sw-w: 36px; --gx-sw-h: 20px; --gx-switch-on: #A63D1E;
  --gx-seg-bg: transparent; --gx-seg-border: 1px solid #2B2620; --gx-seg-on: #2B2620; --gx-seg-on-ink: #FBF7EF; --gx-seg-shadow: none;
  --gx-series-1: #257de0; --gx-series-2: #f47230; --gx-series-3: #00b894; --gx-series-4: #f2a600; --gx-series-5: #ee7fac; --gx-series-6: #008a17; --gx-series-7: #6a4ce2; --gx-series-8: #ec4647; --gx-tip-bg: #2B2620; --gx-tip-ink: #FBF7EF;
}
.gx--paper .gx-text[data-variant="title"] { border-bottom: 1px solid #2B2620; padding-bottom: 8px; }
.gx--paper .gx-label { text-transform: uppercase; letter-spacing: .12em; font-family: system-ui, -apple-system, "PingFang SC", sans-serif; font-size: 11px; }
.gx--paper .gx-btn { font-family: system-ui, -apple-system, "PingFang SC", sans-serif; letter-spacing: .04em; font-size: 13px; }
.gx--paper .gx-input, .gx--paper .gx-select { border: 0; border-bottom: 1px solid #2B2620; border-radius: 0; padding-left: 0; }
.gx--paper .gx-table { border-top: 2px solid #2B2620; border-bottom: 2px solid #2B2620; }
.gx--paper .gx-table th { border-bottom: 1px solid #2B2620; text-transform: uppercase; letter-spacing: .08em; font-size: 11px; font-family: system-ui, -apple-system, "PingFang SC", sans-serif; }
.gx--paper .gx-table td { border-bottom: 1px dotted #D9CDB6; }
.gx--paper .gx-table tr:last-child td { border-bottom: 0; }
.gx--paper .gx-seg-opt { font-family: system-ui, -apple-system, "PingFang SC", sans-serif; font-size: 12px; }
.gx--paper .gx-card { background: transparent; border: 0; border-top: 2px solid #2B2620; border-radius: 0; padding: 10px 0 0; }
.gx--paper .gx-callout[data-tone="info"] { --gx-t: var(--gx-ink-2); }
.gx--paper .gx-check-box { border-color: #2B2620; border-radius: 0; }
.gx--paper .gx-divider { border-top: 1px solid #2B2620; }

/* ---------- midnight：夜间 ---------- */
.gx--midnight {
  color-scheme: dark;
  --gx-font: "Inter", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
  --gx-font-display: var(--gx-font); --gx-font-mono: "JetBrains Mono", ui-monospace, Menlo, monospace;
  --gx-size: 14px; --gx-size-title: 18px; --gx-size-caption: 12px; --gx-size-label: 12px;
  --gx-weight-title: 650; --gx-weight-label: 500; --gx-track-title: -0.01em;
  --gx-bg: #0B0E14; --gx-surface: #121722; --gx-raised: #1A2130; --gx-field-bg: #0E131C;
  --gx-line: #263042; --gx-line-soft: #1E2635; --gx-line-strong: #3A4660; --gx-hover: rgba(94,234,212,.07);
  --gx-ink: #E7ECF4; --gx-ink-2: #AAB5C7; --gx-ink-3: #8592A8;
  --gx-accent: #5EEAD4; --gx-check-on: #5EEAD4; --gx-warn: #FBBF24; --gx-ok: #4ADE80; --gx-bad: #FB7185;
  --gx-btn-bg: linear-gradient(135deg, #5EEAD4, #38BDF8); --gx-btn-ink: #06201C; --gx-btn2-bg: #1A2130; --gx-btn2-ink: #E7ECF4; --gx-btn2-line: #3A4660;
  --gx-radius-card: 14px; --gx-radius-ctl: 9px; --gx-pad-card: 18px; --gx-pad-btn: 8px 16px;
  --gx-card-border: 1px solid #263042; --gx-card-shadow: 0 0 0 1px rgba(94,234,212,.04), 0 18px 40px -20px rgba(0,0,0,.8), inset 0 1px 0 rgba(255,255,255,.04);
  --gx-gap-s: 6px; --gx-gap-m: 12px; --gx-gap-l: 20px;
  --gx-track: 6px; --gx-track-bg: #263042; --gx-thumb: 18px; --gx-thumb-bg: #E7ECF4; --gx-thumb-border: 0; --gx-thumb-shadow: 0 0 0 4px rgba(94,234,212,.25);
  --gx-sw-w: 38px; --gx-sw-h: 22px; --gx-switch-on: #2DD4BF;
  --gx-seg-bg: #0E131C; --gx-seg-border: 1px solid #263042; --gx-seg-on: #263042; --gx-seg-on-ink: #E7ECF4; --gx-seg-shadow: inset 0 0 0 1px #3A4660;
  --gx-series-1: #338ced; --gx-series-2: #e76624; --gx-series-3: #00a888; --gx-series-4: #d28e05; --gx-series-5: #e24d8b; --gx-series-6: #0aac23; --gx-series-7: #9887ef; --gx-series-8: #eb6263; --gx-tip-bg: #E7ECF4; --gx-tip-ink: #0B0E14;
}
.gx--midnight .gx-label { text-transform: uppercase; letter-spacing: .08em; font-size: 11px; }
.gx--midnight .gx-table th { text-transform: uppercase; letter-spacing: .08em; font-size: 11px; color: #8592A8; }
.gx--midnight .gx-table tbody tr:hover td { background: rgba(94,234,212,.04); }
.gx--midnight .gx-btn[data-variant="primary"] { box-shadow: 0 6px 18px -8px rgba(56,189,248,.6); }
.gx--midnight .gx-value { color: #5EEAD4; }

/* ---------- mobile：移动原生 ---------- */
.gx--mobile {
  --gx-font: -apple-system, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
  --gx-font-display: -apple-system, "SF Pro Display", "PingFang SC", system-ui, sans-serif; --gx-font-mono: ui-monospace, Menlo, monospace;
  --gx-size: 16px; --gx-size-title: 20px; --gx-size-caption: 13px; --gx-size-label: 16px;
  --gx-weight-title: 700; --gx-weight-label: 400; --gx-track-title: -0.02em;
  --gx-bg: #F2F2F7; --gx-surface: #FFFFFF; --gx-raised: #F2F2F7; --gx-field-bg: transparent;
  --gx-line: #E5E5EA; --gx-line-soft: #E5E5EA; --gx-line-strong: #C6C6C8; --gx-hover: rgba(0,122,255,.06);
  --gx-ink: #000000; --gx-ink-2: #3C3C43; --gx-ink-3: #6C6C70;
  --gx-accent: #007AFF; --gx-check-on: #007AFF; --gx-warn: #8F5A00; --gx-ok: #248A3D; --gx-bad: #D70015;
  --gx-btn-bg: #007AFF; --gx-btn-ink: #FFFFFF; --gx-btn2-bg: rgba(0,122,255,.1); --gx-btn2-ink: #007AFF; --gx-btn2-line: transparent;
  --gx-radius-card: 14px; --gx-radius-ctl: 12px; --gx-pad-card: 16px; --gx-pad-btn: 13px 18px;
  --gx-card-border: 0; --gx-card-shadow: none;
  --gx-gap-s: 8px; --gx-gap-m: 14px; --gx-gap-l: 22px;
  --gx-track: 4px; --gx-track-bg: #E5E5EA; --gx-thumb: 28px; --gx-thumb-bg: #FFFFFF; --gx-thumb-border: 0; --gx-thumb-shadow: 0 2px 6px rgba(0,0,0,.2), 0 0 0 .5px rgba(0,0,0,.06);
  --gx-sw-w: 51px; --gx-sw-h: 31px; --gx-switch-on: #34C759;
  --gx-seg-bg: #EEEEF0; --gx-seg-border: 0; --gx-seg-on: #FFFFFF; --gx-seg-on-ink: #000000; --gx-seg-shadow: 0 3px 8px rgba(0,0,0,.12), 0 0 0 .5px rgba(0,0,0,.04);
  --gx-series-1: #257de0; --gx-series-2: #f47230; --gx-series-3: #00b894; --gx-series-4: #f2a600; --gx-series-5: #ee7fac; --gx-series-6: #008a17; --gx-series-7: #6a4ce2; --gx-series-8: #ec4647; --gx-tip-bg: rgba(0,0,0,.82); --gx-tip-ink: #FFFFFF;
}
.gx--mobile .gx-btn { font-size: 17px; }
.gx--mobile .gx-stack[data-dir="column"] > .gx-btn { width: 100%; }
.gx--mobile .gx-field--input, .gx--mobile .gx-field--toggle { flex-direction: row; align-items: center; justify-content: space-between; min-height: 44px; gap: 12px; }
.gx--mobile .gx-field--input .gx-input { text-align: right; border: 0; padding: 0; color: var(--gx-ink-3); flex: 1; }
.gx--mobile .gx-field--input .gx-label, .gx--mobile .gx-field--toggle .gx-label { color: var(--gx-ink); white-space: nowrap; }
.gx--mobile .gx-field + .gx-field { border-top: .5px solid #C6C6C8; padding-top: 10px; }
.gx--mobile .gx-field--slider .gx-label { color: var(--gx-ink); }
.gx--mobile .gx-field--slider .gx-value { color: var(--gx-ink-3); font-weight: 400; }
.gx--mobile .gx-field--date { flex-direction: row; align-items: center; justify-content: space-between; min-height: 44px; gap: 12px; }
.gx--mobile .gx-field--date .gx-label { color: var(--gx-ink); }
.gx--mobile .gx-field--date .gx-input { width: auto; border: 0; background: var(--gx-raised); }
.gx--mobile .gx-area { background: var(--gx-raised); border: 0; }
.gx--mobile .gx-card :is(.gx-area, .gx-date) { background: var(--gx-surface); }
.gx--mobile .gx-check { min-height: 40px; align-items: center; }
.gx--mobile .gx-check-box { border-radius: 50%; width: 22px; height: 22px; margin: 0; }
.gx--mobile .gx-seg { display: flex; width: 100%; border-radius: 9px; }
.gx--mobile .gx-seg-opt { flex: 1; font-size: 13px; padding: 6px 8px; border-radius: 7px; }
.gx--mobile .gx-field--select .gx-label { color: var(--gx-ink-3); font-size: 13px; text-transform: uppercase; }
.gx--mobile .gx-table th { color: var(--gx-ink-3); font-weight: 400; font-size: 13px; border-bottom: .5px solid #C6C6C8; }
.gx--mobile .gx-table td { border-bottom: .5px solid #E5E5EA; padding: 11px 10px; }
.gx--mobile .gx-text[data-variant="caption"] { color: var(--gx-ink-3); }
`;
