// 会话面的决定点（docs/decisions/implemented/2026-11-30-decision-points-one-record.md §7 第 3 步第 4 小步，2026-12-02）。
// 单独一个纯模块：`sessions.ts` 碰盘，公开读面（`DECISION_POINTS`）汇总决定点时只 import 这里。
//
// 纯 Web-standard（不碰 `node:`）。

import type { DecisionPoint } from "../observability/decision.ts";

/**
 * 发给另一段会话的一条消息收不收（`EchoSessions.send`，`session_send` 工具调它，所以在 run 里）：拒绝 · invalid（收件人 /
 * replyTo / 会话 id 不合法）/ not_found / closed / unreachable（叫不起来）。写不进对方的 inbox 是执行的结果，不在这里。
 * attrs 的 `to` 是校验过的收件会话 id（invalid 没有）；给工具的那句话进 note。从工具里发的链回那次调用（`toolCallId`）。
 * **放行也记**（因果，2026-12-02）：attrs 带 `to` / `ref` / `recordId`——都是标识，metadata 档就记；`tool.execute` 的结果
 * 在 metadata 档只有计数，接收方 `inbox.accepted` 的 `ref` 要靠这一条才对得上发送方。
 */
export const SESSION_SEND = { id: "session.send", reasons: ["invalid", "not_found", "closed", "unreachable"], pass: "record" } as const satisfies DecisionPoint;

/** 会话面声明的全部决定点（公开读面 `DECISION_POINTS` 从这里汇总）。 */
export const SESSION_DECISION_POINTS: readonly DecisionPoint[] = [SESSION_SEND];
