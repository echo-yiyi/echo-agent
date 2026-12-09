// span 树不变量（docs/decisions/implemented/2026-12-08-correlation-one-home.md §6）：一个 run 的全部记录
//   · 带 runId 的记录 traceId === runId；
//   · 每个 span_start 有 spanId，span_end 的 spanId 有对应的 start；
//   · span 的 parentSpanId 是这个 run 本身（traceId）或同一 trace 里出现过的 span；只有 run 本身没有 parent（它没有 span 记录）；
//   · 非 span 记录的 spanId 是这个 run 本身或同一 trace 里出现过的 span。
// 返回违例描述，空数组 = 成立。

import type { ObservationEnvelope } from "../../src/observability/types.ts";

export function spanTreeViolations(records: readonly ObservationEnvelope[]): string[] {
  const out: string[] = [];
  const spans = new Map<string, string | undefined>();
  for (const r of records) {
    const c = r.correlation;
    if (r.scope.runId !== undefined && c.traceId !== r.scope.runId) out.push(`#${r.seq} ${r.name}: traceId ${String(c.traceId)} ≠ runId ${r.scope.runId}`);
    if (r.kind === "span_start") {
      if (c.spanId === undefined) out.push(`#${r.seq} ${r.name} span_start 没有 spanId`);
      else spans.set(c.spanId, c.parentSpanId);
    }
  }
  for (const r of records) {
    const c = r.correlation;
    const trace = c.traceId;
    if (trace === undefined) continue;
    const known = (id: string | undefined): boolean => id === trace || (id !== undefined && spans.has(id));
    if (r.kind === "span_end") {
      if (c.spanId === undefined || !spans.has(c.spanId)) out.push(`#${r.seq} ${r.name} span_end 的 spanId ${String(c.spanId)} 没有对应的 start`);
    }
    if (r.kind === "span_start" || r.kind === "span_end") {
      if (c.parentSpanId === undefined) out.push(`#${r.seq} ${r.name} 没有 parentSpanId`);
      else if (!known(c.parentSpanId)) out.push(`#${r.seq} ${r.name} 的 parentSpanId ${c.parentSpanId} 不在这个 trace 里`);
    } else if (!known(c.spanId)) {
      out.push(`#${r.seq} ${r.name} 所在的 span ${String(c.spanId)} 不在这个 trace 里`);
    }
  }
  return out;
}
