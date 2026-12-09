// 决定点：节点上一次「常规路径走不走、怎么走」的判断，结局在判断的那一刻定下。
//
// 每个决定点都产出同一种值 `Decision`（哪个点、走了哪一支、封闭原因码、谁决定的、链向谁），由所在模块的探针交出；
// 观测只有一个投影 `projectDecision`，写成名为 `decision` 的记录。读的一侧按 `outcome` 判异常、按 `point` 认点。
// 新增一个决定点 = 在产生它的模块里声明一个 `DecisionPoint` + 节点上交 `decide(...)` + 面板术语表加词。
// 决策：docs/decisions/implemented/2026-11-30-decision-points-one-record.md。
//
// 点只在 core 声明（2026-11-30 拍板）；执行的结果、账本状态的变化、时长都不是决定点。
//
// 纯 Web-standard（不碰 `node:`）。

import type { ObservationFactProjection, ObservationFactScope } from "./fact-sink.ts";
import { MAX_PROJECTED_TEXT_BYTES, takePrefix } from "./projection.ts";
import type { ObservationCapturePolicy } from "./types.ts";

/** 决定记录的名字：所有决定点同一个。 */
export const DECISION_RECORD = "decision";

/** 决定点走了哪一支。封闭集，改它要改决策记录。 */
export type DecisionOutcome =
  | "pass" // 放行：按常规路径往下走
  | "reject" // 拒绝：一个请求（模型的工具调用、外来的输入、投递）不被接受，请求方会收到拒绝
  | "skip" // 跳过：系统自己的一件事这次不做（提取、整理、压缩、没启动的工具）
  | "rewrite" // 改写：放行，但内容被改了（开压、hook 改参数 / 改上下文）
  | "retry" // 重试：失败后再来一次
  | "give_up" // 放弃：失败后不再试
  | "degrade"; // 降级：决定本身出了错，按缺省继续（hook fail-open 这类）

/** 算异常的结局。面板的异常只看它，不看点名。 */
export const ANOMALOUS_OUTCOMES: ReadonlySet<DecisionOutcome> = new Set<DecisionOutcome>(["reject", "retry", "give_up", "degrade"]);

/** 一个决定点的声明，与产生它的模块放在一起。 */
export type DecisionPoint<R extends string = string> = Readonly<{
  /** `<领域>.<切点>`，沿用该领域已有的记录名前缀：`tool.lookup`、`model.retry`、`memory.extract`、`context.compact`。 */
  id: string;
  /** 偏离常规那几支的原因，封闭集。放行没有原因。 */
  reasons: readonly R[];
  /** 放行要不要成记录。后面已经有记录能证明放行的填 `"drop"`（放行的工具调用会有 `tool.execute`）。 */
  pass: "record" | "drop";
  /**
   * 按拍反复判的点（收件轮询每秒一拍）填 `"on_change"`（2026-12-02）：观测侧按「点 + attrs」记住上一次的「结局:原因」，
   * 一样就不再成记录，变了才记——放行也算一次变化（跳过 → 放行 → 又跳过，第二次跳过照记）。节点照常每拍交，记不记不归它管。
   * 这类点的 attrs **只放标识**（哪条记录、哪个入口），不放会变的数，否则每拍都算「变了」。
   * 按拍判的点也都是**后台的判断**（2026-12-08，{@link isBackgroundDecision}）：不挂在此刻恰好在跑的那个 run 上。
   */
  repeat?: "on_change";
}>;

/**
 * 这条决定是不是后台判出来的（2026-12-08）：按拍反复判的点（`repeat: "on_change"`，收件轮询、收件刷新、定时器那一拍）
 * 与此刻在跑的 run 无关，只是恰好同时发生——它们记成 run 之外的活动。各 descriptor 的 `background` 用它判决定点那一支。
 */
export function isBackgroundDecision(d: Decision): boolean {
  return d.point.repeat === "on_change";
}

/**
 * `repeat: "on_change"` 的去重状态：每个探针 sink 一份（`factSinkToThread` 建），键是点名加 attrs，值是上一次的「结局:原因」。
 * 跟着 sink 活，runtime 收摊就没了；键只随标识增长，不随拍数增长。
 */
export type DecisionMemo = Map<string, string>;

/** 谁做的决定。 */
export type DecidedBy = "hook" | "policy" | "human" | "timeout";

/**
 * 点自己的 attrs 不许用的键：投影写进 attributes 的固定键，加上已经有自己家的链接（`toolCallId` 在 scope、`triggeredBy` 在
 * `correlation.links`，2026-12-08）——不许从 attrs 再写一份。
 */
type ReservedKey = "point" | "outcome" | "reason" | "by" | "toolCallId" | "triggeredBy" | "startedRunId";

type DecisionCommon<R extends string> = Readonly<{
  point: DecisionPoint<R>;
  by?: DecidedBy;
  /** 这个点自己的标识与数（attempt、delayMs、layer、used / target……）。只放标量，metadata 档就记。 */
  attrs?: Readonly<Record<string, string | number | boolean>> & Readonly<Partial<Record<ReservedKey, never>>>;
  /**
   * 链向谁：白盒化「因为谁」落在决定点上的那一段。投影时 `toolCallId` 进 scope（这条决定属于哪次工具调用）、
   * `triggeredBy` 进 `correlation.links`（由哪个 run 引起）、`startedRunId` 进 attributes（开出了哪个 run）。
   */
  links?: Readonly<{ toolCallId?: string; triggeredBy?: string; startedRunId?: string }>;
  /** 自由文本：hook / 人给的理由、被丢调用的参数原文。只在 content 档投影，按正文预算截断。 */
  note?: string;
}>;

/** 放行不带原因；其余几支必须带一个，且取自 `point.reasons`（`NoInfer` 让原因只从点推断，不反过来放宽）。 */
export type Decision<R extends string = string> = DecisionCommon<R> &
  (Readonly<{ outcome: "pass"; reason?: never }> | Readonly<{ outcome: Exclude<DecisionOutcome, "pass">; reason: NoInfer<R> }>);

/** 节点上造决定都经它：按点推断原因集，做类型检查；运行时原样返回，不拷贝。 */
export function decide<R extends string>(d: Decision<R>): Decision {
  return d;
}

/**
 * 所有决定点的唯一投影。纯函数，在探针所在的线程上同步跑：
 *   · `off` 档、或放行且点声明了 `pass: "drop"` → `null`，不交给观测线程；
 *   · 其余：`event` / `decision`，attributes = 点自己的 attrs + 固定键，body 同 attributes，content 档再加 `note`。
 * 身份（scope）由调用方给：循环与压缩里的决定挂在发出它的循环实例的 run / turn 下，记忆的是 run 之外的活动（空 scope）。
 */
export function projectDecision(
  d: Decision,
  at: Readonly<{ occurredAt: number; scope: ObservationFactScope }>,
  policy: ObservationCapturePolicy,
  memo?: DecisionMemo,
): ObservationFactProjection | null {
  if (policy === "off") return null;
  // 按拍反复判的点：和上一次一样就不成记录（放行也先更新状态，再按 pass 声明决定记不记）
  if (d.point.repeat === "on_change" && memo !== undefined) {
    const key = repeatKey(d);
    const value = `${d.outcome}:${d.reason ?? ""}`;
    if (memo.get(key) === value) return null;
    memo.set(key, value);
  }
  if (d.outcome === "pass" && d.point.pass === "drop") return null;
  // attrs 的类型带着保留键的 `never`（只为在节点上拦住重名）；值本身只有标量
  const own = (d.attrs ?? {}) as Readonly<Record<string, string | number | boolean>>;
  const attributes: Record<string, string | number | boolean> = { ...own, point: d.point.id, outcome: d.outcome };
  if (d.reason !== undefined) attributes.reason = d.reason;
  if (d.by !== undefined) attributes.by = d.by;
  // 「由谁引起」只放一个家（2026-12-08，docs/decisions/implemented/2026-12-08-correlation-one-home.md §3）：
  //   · toolCallId 是 span 树上的位置——进 scope，Sequencer 据此把这条决定放到那次工具调用的 span 下（那次调用真开始执行了才有这个 span，
  //     执行前被拦下的落到所在的 turn，2026-12-09）；
  //   · triggeredBy 是记录级的由谁引起——进 correlation.links；
  //   · startedRunId 往后指（这次判断开出了哪个 run），留在 attributes：被开出的那个 run 自己的 run 头已经指回来。
  const links = d.links;
  if (links?.startedRunId !== undefined) attributes.startedRunId = links.startedRunId;
  const scope = links?.toolCallId === undefined ? at.scope : { ...at.scope, toolCallId: links.toolCallId };
  const body: Record<string, unknown> = { ...attributes };
  if (policy === "content" && d.note !== undefined) {
    const t = takePrefix(d.note, MAX_PROJECTED_TEXT_BYTES);
    body.note = t.text;
    if (t.truncated) body.noteTruncated = true;
  }
  return {
    occurredAt: at.occurredAt,
    kind: "event",
    name: DECISION_RECORD,
    scope,
    ...(links?.triggeredBy === undefined ? {} : { correlation: { links: [{ traceId: links.triggeredBy }] } }),
    attributes,
    body,
  };
}

/** 去重的键：点名加 attrs（按键名排好）。`repeat: "on_change"` 的点 attrs 只放标识，所以同一个东西每拍同一个键。 */
function repeatKey(d: Decision): string {
  const attrs = (d.attrs ?? {}) as Readonly<Record<string, string | number | boolean>>;
  let key = d.point.id;
  for (const k of Object.keys(attrs).sort()) key += `|${k}=${String(attrs[k])}`;
  return key;
}
