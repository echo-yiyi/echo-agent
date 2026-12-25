// Agent 自身的观测探针：不属于循环、也不属于某个能力模块，而是 Agent 这个实例上发生的事——
// 生命周期相位变了、队列长度变了、资源（工具 / skill …）装上或卸下了。在 `agent.ts` 的执行节点上记。
//
// 相位是 Agent **自己**做的状态迁移（start / pause / stop / 丢锁善后），不是观测推断出来的进程死活：
// 丢锁那一拍也在这里当场记下（`setPhase("lost")`），与其余相位同一个节点、同一种事实。
//
// 与 `loop/observe.ts` 同一条规矩：**观测是插桩，不是事件协议**——不转发 `queue_update / resource_changed`
// 这两个给壳的事件，节点上与 emit 并列调探针。
//
// 纯 Web-standard（不碰 `node:`）。

import type { AgentLifecyclePhase, RestoredReason } from "./agent.ts";
import type { ResourceChange } from "./events.ts";
import type { ToolCallRef } from "./messages.ts";
import type { CapabilityFactDescriptor, CapabilityFactSink, ObservationFactProjection } from "./observability/fact-sink.ts";
import type { ObservationCapturePolicy, ObservationLink, ObservationValue } from "./observability/types.ts";
import { toolSpanIdOf } from "./loop/ids.ts";
import { isBackgroundDecision, projectDecision, type Decision, type DecisionMemo, type DecisionPoint } from "./observability/decision.ts";
import { MAX_PROJECTED_TEXT_BYTES, takePrefix } from "./observability/projection.ts";

export const AGENT_INSTRUMENTATION = { name: "echo.agent", version: "2" } as const;

/**
 * userPromptSubmit hook（fail-open）对一条用户输入判了什么（决定点，2026-12-01）：拒绝 · `blocked`（拦下，没进 transcript）；
 * 改写 · `patched`（改了这句话，改后的进 transcript）；降级 · `hook_failed`（hook 出错，当它没说话）。放行不记——
 * 进了 transcript 的输入有 `agent.message.appended`。取代此前的 `agent.input.blocked`。
 */
export const INPUT_USER_PROMPT_SUBMIT = { id: "input.userPromptSubmit", reasons: ["blocked", "patched", "hook_failed"], pass: "drop" } as const satisfies DecisionPoint;

/**
 * 受理（决定点，2026-12-02）：一个请求（prompt / continue / steer / followUp / compact / reload / requestReload / 换装备 /
 * reset / watchInbox / callTool）现在收不收。所有入口共用这道门，入口记在 attrs 的 `method`；只记拒绝——收下的请求后面各有记录
 * （run.accepted、agent.input.accepted、agent.equipment.changed……）。给调用方的拒绝原因仍是那句话（公开 API 不变），
 * 原因码只进观测；那句话进 note（content 档）。
 *   · `refuseWorkReason` 的九支：busy / inbox_pending / inbox_failed / lease_lost / stopping / stopped / not_running / no_responder；
 *   · continue：transcript_empty / ends_with_assistant；steer / followUp：reconfiguring / no_active_turn / no_active_run（disposed 记 stopped）；
 *   · compact：no_stage；reload：background_running / memory_work；requestReload：already_pending / no_active_run；
 *   · 换装备：bad_model / empty_workspace；watchInbox：no_active_run / bad_timeout / inbox_sealed / run_closed；
 *   · callTool：needs_gesture（没标 `refreshable` 的工具，又不是用户点出来的），以及 `refuseWorkReason` 那几支。
 */
export const AGENT_REQUEST = {
  id: "agent.request",
  reasons: [
    "busy", "inbox_pending", "inbox_failed", "lease_lost", "stopping", "stopped", "not_running", "no_responder",
    "transcript_empty", "ends_with_assistant",
    "reconfiguring", "no_active_turn", "no_active_run",
    "no_stage", "background_running", "memory_work", "already_pending",
    "bad_model", "empty_workspace", "bad_timeout", "inbox_sealed", "run_closed",
    "needs_gesture",
  ],
  pass: "drop",
} as const satisfies DecisionPoint;
export type RequestRefusalReason = (typeof AGENT_REQUEST.reasons)[number];

/**
 * admission 拒了一个 run（决定点，2026-12-02）：关门之后提交的、或排着队被清掉的——收摊（`stopping`）或丢锁（`lease_lost`）；
 * `paused` 在 `AgentAdmissionResult` 里声明了、standalone 今天不产生。attrs 的 `source` 是哪种 run（`user` / `inbox`）。
 * 放行不记：拿到 permit 的 run 有 `run.accepted`（body 带 `waitedMs`，排队等了多久）。
 */
export const RUN_ADMISSION = { id: "run.admission", reasons: ["stopping", "lease_lost", "paused"], pass: "drop" } as const satisfies DecisionPoint;

/** Agent 自身声明的决定点（公开读面 `DECISION_POINTS` 从这里汇总）。 */
export const AGENT_DECISION_POINTS: readonly DecisionPoint[] = [INPUT_USER_PROMPT_SUBMIT, AGENT_REQUEST, RUN_ADMISSION];

/**
 * 相位为什么变（2026-12-02，观测白盒化 §5「生命周期」）：`requested` = 宿主调 `stop()` 正常收摊；`handoff` = 有人等锁、做完手上的活让位；
 * `lease_lost` = 锁丢了（→ lost）；`start_failed` = 启动失败退回 new（错误原文只在 content 档）。其余迁移是常规路径，不带。
 */
export type PhaseCause = "requested" | "handoff" | "lease_lost" | "start_failed";

export type AgentFactBody =
  /**
   * 生命周期相位迁移。进 `restored` 时带上是哪一种 restored（启动恢复完 / handoff 暂停完）。
   * 账本里不会出现 `→ stopped`：写入端在 stop 流程里先关了，见 `Agent.setPhase`。
   */
  | { kind: "phase_changed"; from: AgentLifecyclePhase; to: AgentLifecyclePhase; restoredReason?: RestoredReason; cause?: PhaseCause; error?: string }
  /**
   * 装备换了（只能在 idle 时换，setter 先守 idle）：模型记 `provider/id`，思考档记档名。
   * 与事件协议的 `equipment_changed` 同一个节点、各记各的——观测是插桩，不订阅事件。
   */
  | { kind: "equipment_changed"; field: "model" | "thinkingLevel"; from: string; to: string }
  | { kind: "queue_updated"; queue: "steering" | "followUp" | "inbox"; size: number }
  /**
   * 一条输入的终态之外的两拍（2026-11-05，docs/decisions/implemented/2026-11-05-input-lifecycle.md）。每条收下的输入恰好落在三处之一：
   * **进 transcript**（`agent.message.appended` 带 inputId，引出的那一轮的 `turn_started.inputs` 里有它）、
   * **交还**（`input_returned`：run 收尾时还在队列里，正文交回给壳）、**被拦下**（`INPUT_USER_PROMPT_SUBMIT` 的拒绝：userPromptSubmit hook 说不）。
   * `input_accepted` 只给排队的两种（steer / followUp）：prompt 的输入当场就进 transcript。`turnId` 是收下时开着的那个 turn。
   */
  | { kind: "input_accepted"; inputId: string; channel: "steer" | "followUp"; runId: string; turnId?: string }
  | { kind: "input_returned"; inputId?: string; channel: "steer" | "followUp"; reason: string }
  /** Agent 上的决定点（`INPUT_USER_PROMPT_SUBMIT`）。投影是观测的唯一一份（`projectDecision`）。 */
  | { kind: "decision"; decision: Decision }
  /**
   * 这个 run 的 prompt 是怎么拼成的（2026-11-08，观测白盒化 §3.2）：每一段的名字、order、载体、谁注册的、
   * 渲染出来有字 / 空 / 抛错、送出去的字符数，插值用到的变量名，system 拼起来的总长。每个 run 组装一次就记一次。
   * 段名、注册者、字符数都是标识与计数，metadata 档就记；正文在 content 档（正文存储，§4）。
   */
  /** `text`：拼好的 system（只是引用，`content` 档才交给观测线程存成 blob）；没有 system 为 null。 */
  | { kind: "prompt_assembled"; sections: readonly PromptSectionStat[]; variables: readonly string[]; chars: number; text: string | null }
  /** `ResourceChange` 自带一个 `kind`（tool / skill / mcp …），与本联合的判别字段同名，所以整个嵌进 `change`。 */
  /** `startedBy`：后台任务是哪次工具调用起的（因果，2026-12-02）——attrs 的 `toolCallId` 与 `triggeredBy`（那次调用所在的 run）。 */
  | { kind: "resource_changed"; change: ResourceChange; startedBy?: ToolCallRef }
  /**
   * 一条诊断（2026-12-02，观测白盒化 §7「诊断入账」）：Agent 的诊断出口（`reportDiagnostic`，照旧变成一条 hook 通知）与
   * 装配层的诊断（`Echo.diagnostics`，照旧进那个数组）同时记一条。`source` 说是哪一边报的。`code` 是标识，metadata 档就记；
   * 消息与路径可能带本地路径与原文，content 档直出，metadata 档只留摘要。
   */
  | { kind: "diagnostic"; source: "agent" | "host"; code: string; message: string; path?: string };

/**
 * `prompt.assembled` 里的一段。`carrier`：这段放在哪（`PromptSection.carrier`）——`messages` 的不在拼好的 system 里，
 * 是对话最前面的一条消息。`owner`：注册它的 extension entryId（不经 Fiber 直接塞进表的段没有）。
 */
export type PromptSectionStat = Readonly<{ name: string; order: number; carrier: "system" | "messages"; owner: string | null; status: "rendered" | "empty" | "failed"; chars: number }>;

export type AgentFact = AgentFactBody & Readonly<{ at: number }>;

export type AgentProbe = CapabilityFactSink<AgentFact>;

/** 节点上调它：补发生时刻，交给探针。没给探针就什么都不做。 */
export function probeAgent(sink: AgentProbe | undefined, fact: AgentFactBody): void {
  sink?.offer({ ...fact, at: Date.now() } as AgentFact);
}

export function projectAgentFact(fact: AgentFact, policy: ObservationCapturePolicy, memo?: DecisionMemo): ObservationFactProjection | null {
  if (policy === "off") return null;
  const base = { occurredAt: fact.at } as const;
  switch (fact.kind) {
    case "phase_changed": {
      const attrs: Record<string, string> = { from: fact.from, to: fact.to };
      if (fact.restoredReason !== undefined) attrs.restoredReason = fact.restoredReason;
      if (fact.cause !== undefined) attrs.cause = fact.cause;
      // 启动失败的错误原文：content 档才带（取前缀），metadata 档只有 cause
      const body: Record<string, ObservationValue> = { ...attrs };
      if (fact.error !== undefined && policy === "content") body.error = takePrefix(fact.error, MAX_PROJECTED_TEXT_BYTES).text;
      return { ...base, kind: "event", name: "agent.phase.changed", scope: {}, attributes: attrs, body };
    }
    case "diagnostic": {
      // code 与来源是标识，metadata 档就记；消息与路径 content 档直出（取前缀），metadata 档只留摘要
      const attrs = { code: fact.code, source: fact.source };
      if (policy !== "content") {
        const text = fact.path === undefined ? fact.message : `${fact.message} (${fact.path})`;
        return { ...base, kind: "event", name: "agent.diagnostic", scope: {}, attributes: attrs, body: { ...attrs }, digests: { messageDigest: { text } } };
      }
      const message = takePrefix(fact.message, MAX_PROJECTED_TEXT_BYTES);
      const body: Record<string, ObservationValue> = { ...attrs, message: message.text };
      if (message.truncated) body.messageTruncated = true;
      if (fact.path !== undefined) body.path = fact.path;
      return { ...base, kind: "event", name: "agent.diagnostic", scope: {}, attributes: attrs, body };
    }
    case "equipment_changed": {
      const attrs = { field: fact.field, from: fact.from, to: fact.to };
      return { ...base, kind: "event", name: "agent.equipment.changed", scope: {}, attributes: attrs, body: { ...attrs } };
    }
    case "queue_updated":
      return { ...base, kind: "event", name: "agent.queue.updated", scope: {}, attributes: { queue: fact.queue }, body: { queue: fact.queue, size: fact.size } };
    // 输入的身份与去向都是标识，metadata 档就记；正文不在这里（进了 transcript 的看 agent.message.appended）
    case "input_accepted": {
      const attrs: Record<string, string> = { inputId: fact.inputId, channel: fact.channel, runId: fact.runId };
      if (fact.turnId !== undefined) attrs.turnId = fact.turnId;
      return { ...base, kind: "event", name: "agent.input.accepted", scope: {}, attributes: attrs, body: { ...attrs } };
    }
    case "input_returned": {
      const attrs: Record<string, string> = { channel: fact.channel, reason: fact.reason };
      if (fact.inputId !== undefined) attrs.inputId = fact.inputId;
      return { ...base, kind: "event", name: "agent.input.returned", scope: {}, attributes: attrs, body: { ...attrs } };
    }
    case "decision":
      return projectDecision(fact.decision, { occurredAt: fact.at, scope: {} }, policy, memo);
    case "prompt_assembled": {
      const failed = fact.sections.filter((s) => s.status === "failed").length;
      const attributes = { sections: fact.sections.length, chars: fact.chars, failed };
      return {
        ...base,
        kind: "event",
        name: "prompt.assembled",
        scope: {},
        attributes,
        body: { sections: fact.sections.map((s) => ({ ...s })), variables: [...fact.variables], chars: fact.chars },
        // content 档：拼好的 system 原文存成 blob，body.text 是引用（别的档不交原文）
        ...(policy === "content" && fact.text !== null ? { blobs: { text: fact.text } } : {}),
      };
    }
    case "resource_changed": {
      // 后台任务：「由谁引起」只写 correlation.links（2026-12-08，不再写进 attributes）
      return {
        ...base,
        kind: "event",
        name: "agent.resource.changed",
        scope: {},
        ...(fact.startedBy === undefined ? {} : { correlation: { links: [toolCallLink(fact.startedBy)] } }),
        attributes: { kind: fact.change.kind, action: fact.change.action, source: fact.change.source },
        body: { kind: fact.change.kind, action: fact.change.action, name: fact.change.name, source: fact.change.source },
      };
    }
  }
}

export const agentFactDescriptor: CapabilityFactDescriptor<AgentFact> = {
  instrumentation: AGENT_INSTRUMENTATION,
  project: projectAgentFact,
  // 收件轮询那一拍的判断（`inbox.poll`）是后台的：不挂在此刻在跑的用户 run 上（2026-12-08）
  background: (fact) => fact.kind === "decision" && isBackgroundDecision(fact.decision),
};

/**
 * 指向一次工具调用的 link（2026-12-08）：trace 是那次调用所在的 run；`ToolCallRef` 带了 turnId，就拼得出那次
 * `tool.execute` 的 span id 一起带上，没带只指到 run。
 */
export function toolCallLink(ref: ToolCallRef): ObservationLink {
  return ref.turnId === undefined ? { traceId: ref.runId } : { traceId: ref.runId, spanId: toolSpanIdOf(ref.turnId, ref.toolCallId) };
}
