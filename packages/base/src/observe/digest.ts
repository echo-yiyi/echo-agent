// 一条 run 的摘要：面板的 run 列表一行要的东西（任务从哪句话来、走了哪些步骤、tokens、异常），session 列表的异常合计
// 也从这里加。纯函数，只读 `RunObservation`，不碰 reader；缓存归调用方（`SessionObservationReaders`）。
//
// **异常的定义只在这里**（2026-11-30，`docs/decisions/implemented/2026-11-30-observe-panel-redesign.md`）：
// session 列表的合计、run 列表的计数、run 详情的异常栏都读 `anomalies`，页面不自己再判一遍。

import type { RunObservation } from "@echo-agent/core";

/** 异常的四类。每一类各列出它在这条 run 里的 seq，页面据此定位到瀑布图里的那一行。 */
export type AnomalyKind = "retry" | "toolError" | "toolRejected" | "gap";

/** 步骤序列里的一格：模型生成 / 工具调用 / 失败（生成出错、工具出错、被拦、被丢）/ 等待（重试退避、等人审批）。 */
export type RunStep = "model" | "tool" | "fail" | "wait";

/** 步骤序列最多列这么多格，其余记进 `moreSteps`：列表里那一条缩略条放不下更多。 */
export const MAX_DIGEST_STEPS = 80;

export type RunDigest = Readonly<{
  runId: string;
  /**
   * 引出这个 run 的那条输入：content 档是它的正文（被截断时 `truncated`）；metadata 档只知道有这条输入、没有正文
   * （`"uncaptured"`）；没有输入（记忆提取 / 整理这类子循环）为 `null`。
   */
  input: Readonly<{ text: string; truncated: boolean }> | "uncaptured" | null;
  steps: readonly RunStep[];
  moreSteps: number;
  /** 落地的模型生成次数。 */
  modelCalls: number;
  /** provider 回报的用量；调过模型却一个数都没报时为 `null`（「未上报」，不写 0）。 */
  tokens: Readonly<{ input: number; output: number }> | null;
  anomalies: Readonly<Record<AnomalyKind, readonly number[]>>;
  turns: number;
  tools: Readonly<{ calls: number; errors: number }>;
  /** 缺口：几处、一共丢了几条、原因（去重）。 */
  gaps: Readonly<{ count: number; dropped: number; reasons: readonly string[] }>;
  /** run 的终态错误码（`max_iterations` = 截停）；没出错或还没封口为 `null`。 */
  errorCode: string | null;
  /** 最后一条记录的时刻（没封口的 run 只能说到这里）。 */
  lastRecordAt: number;
}>;

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

export function anomalyCount(d: RunDigest): number {
  return d.anomalies.retry.length + d.anomalies.toolError.length + d.anomalies.toolRejected.length + d.anomalies.gap.length;
}

export function digestRun(o: RunObservation): RunDigest {
  const anomalies: Record<AnomalyKind, number[]> = { retry: [], toolError: [], toolRejected: [], gap: [] };
  const steps: RunStep[] = [];
  let total = 0;
  const step = (s: RunStep): void => {
    total += 1;
    if (steps.length < MAX_DIGEST_STEPS) steps.push(s);
  };
  let byInputId: Record<string, unknown> | undefined;
  let firstUser: Record<string, unknown> | undefined;
  let turns = 0;
  for (const r of o.records) {
    const attrs = r.attributes as Record<string, unknown>;
    switch (r.name) {
      case "model.generate":
        if (r.kind === "span_end") step(attrs.hasError === true ? "fail" : "model");
        break;
      case "tool.execute":
        if (r.kind !== "span_end") break;
        if (attrs.isError === true) {
          anomalies.toolError.push(r.seq);
          step("fail");
        } else step("tool");
        break;
      case "tool.rejected":
      case "tool.call.dropped":
        anomalies.toolRejected.push(r.seq);
        step("fail");
        break;
      case "permission.wait":
        if (r.kind === "span_start") step("wait");
        break;
      case "model.retry.scheduled":
        anomalies.retry.push(r.seq);
        step("wait");
        break;
      case "observation.gap":
        anomalies.gap.push(r.seq);
        break;
      case "turn.execute":
        if (r.kind === "span_start") turns += 1;
        break;
      case "agent.message.appended": {
        const body = asRecord(r.body);
        if (byInputId === undefined && typeof body.inputId === "string") byInputId = body;
        if (firstUser === undefined && attrs.role === "user") firstUser = body;
        break;
      }
    }
  }
  // 带 inputId 的那条是「引出这个 run 的输入」；子循环（子 agent）的任务没有 inputId，退到第一条 user 消息
  const inputBody = byInputId ?? firstUser;
  const input: RunDigest["input"] =
    inputBody === undefined ? null : typeof inputBody.text === "string" ? { text: inputBody.text, truncated: inputBody.textTruncated === true } : "uncaptured";
  const m = o.summary.model;
  const tokens = m.calls > 0 && m.inputTokens === 0 && m.outputTokens === 0 ? null : { input: m.inputTokens, output: m.outputTokens };
  const last = o.records[o.records.length - 1];
  return {
    runId: o.runId,
    input,
    steps,
    moreSteps: total - steps.length,
    modelCalls: m.calls,
    tokens,
    anomalies,
    turns,
    tools: { calls: o.summary.tools.reduce((n, t) => n + t.calls, 0), errors: o.summary.tools.reduce((n, t) => n + t.errors, 0) },
    gaps: { count: o.gaps.length, dropped: o.gaps.reduce((n, g) => n + g.dropped, 0), reasons: [...new Set(o.gaps.map((g) => g.reason))] },
    errorCode: o.outcome?.error?.code ?? null,
    lastRecordAt: last === undefined ? o.acceptedAt : last.occurredAt,
  };
}
