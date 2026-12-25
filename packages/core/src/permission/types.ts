// Permission stage 的公共词汇。
//
// 授权不是普通 preToolUse hook：它是工具流水线里**固定位置的一道 stage**——
//   transform hooks → 对最终参数重新校验 → freeze → authorization（只能决定，不能改参数）→ execute。
// 三条不变量：
//   - authorization 永远看到最终冻结参数；ask 里的 `params`、Inspector 看到的、Tool `execute()` 收到的是**同一份**对象；
//   - 只有真正进入 ask 才生成 `permissionId`；policy 直接 allow/deny 没有 ask，也就没有 ID；
//   - Hook 对 permission 生命周期事件只能观察，回答只能来自可信宿主的 `answerPermission()`。

/** 进入 ask 时向宿主公开的形状：宿主要展示的就是这一份（含冻结后的最终参数）。 */
export type PermissionAsk = Readonly<{
  permissionId: string;
  runId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  params: unknown;
  reason: string;
}>;

/** 可信宿主的回答。只引用 ID——不能携带另一份参数把已批准内容换掉。 */
export type PermissionAnswer = Readonly<{
  permissionId: string;
  decision: "allow" | "deny";
  reason?: string;
}>;

export type PermissionAnswerResult =
  | Readonly<{
      kind: "accepted";
      permissionId: string;
      runId: string;
      toolCallId: string;
      decision: "allow" | "deny";
    }>
  | Readonly<{
      kind: "stale";
      permissionId: string;
      reason: "unknown" | "superseded";
      currentPermissionId?: string;
    }>
  | Readonly<{
      kind: "closed";
      permissionId: string;
      reason: "answered" | "timed-out" | "run-aborted" | "runtime-disposed";
    }>;

/** ask 超时的唯一 owner 是 policy：`null` = 等人，不超时。 */
export type PermissionPolicyConfig = Readonly<{
  askTimeoutMs: number | null;
}>;

/** authorization 看到的现场：`params` 已是冻结后的最终参数。 */
export type PermissionAuthorizeInput = Readonly<{
  runId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  params: unknown;
}>;

/**
 * 拒绝不是策略本身说的、而是 Agent 的授权 stage 替它定的那几种（2026-12-02，观测白盒化 §5「工具」）：
 * `no_responder` = 策略要问人，但声明了没有应答方（`responder: "none"`），问即拒；
 * `no_subscriber` = 声明了宿主会答、又不超时，可此刻没有任何订阅者，开了 ask 就永远等不到，当场拒；
 * `safety_classifier` = 安全分类器判拦；`no_gesture` = 策略要问人，可这次调用不是用户点出来的（`AgentRuntime.callTool()`
 * 的 `gesture: false`，例如界面定时刷新），不去打扰人，当场拒（2026-12-22）。只给观测分类用（决定点 `tool.permission` 的原因），给模型的仍是 `reason` 那句话。
 */
export type PermissionDenyCause = "no_responder" | "no_subscriber" | "safety_classifier" | "no_gesture";

/** authorization 的裁决。**只能决定，不能改参数**——这里没有 patch 位。 */
export type PermissionVerdict =
  | Readonly<{ kind: "allow" }>
  | Readonly<{ kind: "deny"; reason: string; cause?: PermissionDenyCause }>
  | Readonly<{ kind: "ask"; reason: string }>;

/**
 * 策略看到的现场（2026-11-15）：stage 的输入，加上 Agent 补的两样。loop 不碰它们——`PermissionStage` 的输入仍是
 * `PermissionAuthorizeInput`，由 Agent 在交给策略之前补上。
 */
export type PermissionPolicyInput = PermissionAuthorizeInput &
  Readonly<{
    /**
     * 本会话里**用户本人说的话**：`human` / `steer` 用户消息的正文，旧的在前。只读快照。
     * 不含工具结果、模型正文、环境消息（别的会话、提醒、后台任务）——那些可能是别人写来引导 agent 的，
     * 审「这一步是不是用户要的」时只能拿用户亲口说的比。会话由别的会话或定时器开起来时可能是空的。
     */
    userIntent: readonly string[];
    /**
     * 用本会话的模型做一次不带工具的调用，返回它的文本（不含 thinking）。给「让模型审一审」的策略用。
     * 受 run 的 signal 管；模型出错或被中止时 reject——策略该把 reject 当成「审不了」，不当成放行。
     */
    askModel: (request: Readonly<{ system: string; prompt: string }>) => Promise<string>;
  }>;

export type PermissionAuthorizer = (input: PermissionPolicyInput) => PermissionVerdict | Promise<PermissionVerdict>;

/**
 * Agent 构造期收的策略（`AgentOptions.permission`）。
 *
 * `askTimeoutMs: null` 意味着 ask 要等人——那就必须有人：`responder:"host"` 是宿主的显式声明
 * （并且首个 run 前必须已经 `subscribeLifecycle()`，否则 run 入口 fail-loud，不能等到 Tool 已暂停才发现无人回答）；
 * `responder:"none"` 是诚实缺席：策略仍可返回 ask，但 Agent 把它当作 policy deny 封口，不生成 ask。
 * 两者都没给、又不超时 → 构造期 fail-loud。有限 `askTimeoutMs` 时 responder 可省：宿主答就答，不答到点拒。
 */
export type PermissionPolicy = PermissionPolicyConfig &
  Readonly<{
    authorize: PermissionAuthorizer;
    responder?: "host" | "none";
  }>;

/** 一次 ask 的最终结算——loop 据此发 granted/denied/cancelled 事件并决定执行与否。 */
export type PermissionSettlement =
  | Readonly<{ kind: "allow"; decidedBy: "human" }>
  | Readonly<{ kind: "deny"; decidedBy: "human" | "timeout"; reason: string }>
  | Readonly<{ kind: "cancelled"; reason: "run-aborted" | "runtime-disposed" }>;

export type PermissionAskHandle = Readonly<{
  permissionId: string;
  settled: Promise<PermissionSettlement>;
}>;

/**
 * loop 看到的 stage 接口（`AgentLoopConfig.permission`）。Agent 用自己的 ledger + policy 实现它；
 * `ask()` 同步登记并返回 ID——`permissionRequest` 事件要带着这个 ID 恰好发一次，所以 ID 必须先于等待拿到。
 */
export interface PermissionStage {
  authorize(input: PermissionAuthorizeInput): PermissionVerdict | Promise<PermissionVerdict>;
  ask(input: PermissionAuthorizeInput & Readonly<{ reason: string }>, signal: AbortSignal): PermissionAskHandle;
  /**
   * 这条消息里接下来要跑的几个调用，先告诉 stage 一声（2026-12-25）：要问模型的判断可以一起发出去，不必等前一个工具跑完。
   * 只是预告——裁决仍由轮到它时的 `authorize()` 给，参数被 hook 改过的以那时为准。绝不抛、不等。不给 = 不预告。
   */
  announce?(inputs: readonly PermissionAuthorizeInput[]): void;
}
