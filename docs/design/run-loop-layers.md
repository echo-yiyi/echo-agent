# Run Loop 的四层：run / reply / turn / attempt

> 读者：修改循环、消费事件流或编写运行评测的人<br>
> 范围：循环层级、ID、预算、事件顺序、重试与结果传播<br>
> 状态：当前实现说明；实例的启动与停止见 [Lifecycle](lifecycle-and-run-loop.md)

## 导读

**解决什么。** 一条输入可能触发多次模型调用，一次调用可能重试，一次执行又可能继续处理追加输入。分层让计数、事件和错误归属保持一致。

**设计主线。** run 包含 reply，reply 包含 turn，turn 包含 attempt；工具批在 attempt 落地后、turn 结束前执行。每层负责自己的起止事件，重试只增加 attempt，不增加 turn。预算分别限制 reply 内迭代、run 内回复及 turn 内请求次数。

**边界。** 本文不定义 provider 的线协议或 TUI 展示（§6 只列 OpenAI 兼容方言怎么标 `retryable`——它决定 loop 重不重试）。命名与取舍见 [reply](../decisions/implemented/2026-09-05-reply-layer.md)、[重试](../decisions/implemented/2026-09-05-retry-owned-by-loop.md)、[失败消息](../decisions/implemented/2026-09-05-failed-attempt-in-transcript.md)、[迭代预算](../decisions/implemented/2026-09-05-iteration-budget-per-reply.md)、[截断续写](../decisions/implemented/2026-11-03-max-tokens-continuation.md)、[流空闲超时](../decisions/implemented/2026-11-03-stream-idle-timeout.md)。

## 1. 术语

> 规范词表在仓库根 [CONTEXT.md](../../CONTEXT.md)；本表只列本文用到的，定义以那里为准。

| 层 | 定义 | 不表示什么 |
|---|---|---|
| **run** | 一次 admission 到 `agent_end`。可含多条 reply | 进程存活期；一次用户输入 |
| **reply** | agent 对**一条输入**的完整回应。输入来自 prompt、followUp、stop hook 注入之一，或从 transcript 续跑；steer **不**开新 reply，它并入正在进行的这条 | 一条 assistant 消息；一次模型请求 |
| **turn** | reply 里的一次迭代：调一次模型、处理它落地的响应及其工具批。一个 turn **至多一条落地的** assistant 消息 | 一条消息（Messages API 的 turn）；一整个回答 |
| **attempt** | turn 里的**一次模型请求**：一次完整的上下文构建 + 一次 `streamFn`。重试 = 同一 turn 的下一个 attempt | dialect 内部的 HTTP 重试（本仓不在 dialect 内重试，见 §6） |
| **tool call** | 落地消息里一个 toolUse 块从被识别到 toolResult 入账，含找工具、修参、hook、授权等待、执行 | 只是 `tool_execution_start / end` 那一段 |
| **落地（landed）** | 一个 attempt 的定稿被采纳：进 transcript 并交给 reply 判决。失败 / block / abort 的 attempt 不落地 | — |

**ID 与计数。** `runId`；`replyId = ${runId}/${k}`，k 按 run 从 1 起；`turnId = ${replyId}#${n}`，n 按 **reply** 从 1 起、每个 turn 加 1，**重试不消耗**；`shouldStopAfterTurn` / `prepareNextTurn` 收到的 `iteration` 就是这个 n，不另设计数器；attempt 用 `(turnId, attempt)` 二元组，attempt 按 turn 从 1 起。turnId 由 loop 产生、随事件带出，permission 与观测都引用它，由同一套 ID 函数生成。

**预算。** `maxIterations` 是每条 reply 的 turn 上限；`maxReplies` 是每个 run 的 reply 上限。两者都是硬闸，命中都以 `error` 收场（`max_iterations` / `max_replies`）。`timeoutMs` 仍是可选的墙钟，不承担总闸。另有一道由 Agent 给的轮首硬闸 `halt`：安全分类器在这个 run 里判拦到上限、又没人可问时，下一轮开头以 `error{safety_stopped}` 收场（[决策](../decisions/implemented/2026-11-15-security-hardening.md)）。

### 1.1 术语边界

本仓的 run、reply、turn、attempt 以本节和 [术语表](../../CONTEXT.md) 为准，不根据其他 SDK 的同名字段推断。尤其不要用“一条消息”代替 turn，或用“一次 HTTP 请求”代替整条 reply。

## 2. 边界

每层只管自己的开与关；外层不替内层补事件，内层不替外层判断。异常路径同样如此：emit / hook / intake 自身坏了，attempt / turn / reply 各自补发自己的 `*_end`（result / outcome 记 `internal` 错误）再上抛，run 的 `finally` 关门——配对由结构成立。attempt 内部（上下文构建、`streamFn`、投影）抛出的不算异常路径，`runAttempt` 折成 `failed`。

### 2.1 run

- **开**：admission 通过，[`RunIntakeGate.openRun`](../../packages/core/src/loop/intake.ts#symbol=RunIntakeGate.openRun) 与 `agent_start`。
- **关**：intake 关门（[`tryCloseRun`](../../packages/core/src/loop/intake.ts#symbol=RunIntakeGate.tryCloseRun) 或 [`closeRun`](../../packages/core/src/loop/intake.ts#symbol=RunIntakeGate.closeRun)）→ `agent_end`。**`agent_end` 是 run 事件流的封口，不是 idle barrier**：它发出时 admission ticket 还没 settle，监听器里读到的 `status` 仍是 `generating`；要等空闲，等 `prompt()` / `continue()` 的 resolve（那就是 barrier），或订阅事件看 `status_changed{idle}`（空闲）与 `availability_changed`（接不接活，两者是不同维度）。不另设 barrier API（[决策](../decisions/implemented/2026-09-01-agent-end-barrier.md)）。**关门三件事（清 deadline timer、`closeRun`、`agent_end`）在 `finally` 里**，任何异常路径都走（验证见 §8）。
- **reply 之间**，按序：
  1. 上一条 reply 是被 `shouldStopAfterTurn` 叫停的 → 直接关门（不 drain、不问 stop hook）。上一条以 `completed` 之外的 outcome 结束 → 以它收场；**例外是被 `interrupt()` 叫停的**（outcome `aborted{理由}`）：它只停它自己，照常往下走第 2、3 步，只是不问 stop hook，没有待办就以它的 outcome 收场。
  2. reply 数 < `maxReplies`：drain followUp 有货 → 新 reply（`follow_up`）；没货 → 问 stop hook，block 且注入次数未到上限 → 新 reply（`stop_hook`）。**stop hook 最多把 agent 拉回来 3 次**（[`MAX_STOP_CONTINUATIONS`](../../packages/core/src/loop/run-loop.ts#symbol=MAX_STOP_CONTINUATIONS)），第 4 次 block 被忽略、run 照常关门。这是防死循环的保险丝，不是产品契约、不进配置（[决策](../decisions/implemented/2026-09-01-stop-continuation-limit.md)）。
  3. `tryCloseRun`：队列空 → 关门，`completed`；非空且 reply 数 < `maxReplies` → 新 reply（`follow_up`）；非空且已达上限 → `closeRun`，`error{max_replies}`。
- **未吸收的消息**：drain 出来但没吸收进 transcript 的（turn 交出的 steer、达上限时 drain 出的 followUp）随关门作为 leftovers **连正文交还**——事件 `input_returned` 带原消息（壳据此把字放回输入行），诊断 `queue_returned`；不转入下一个 run（[决策](../decisions/implemented/2026-11-05-input-lifecycle.md)）。

### 2.2 reply

- **开**：`reply_start{source}`，随后把这条输入吸收进 transcript（每条 `message_end`）。续跑（`resume`）没有新输入，只发 `reply_start`。
- **每个 turn 之前**：三道硬闸（abort / `maxIterations` / deadline）与 `maybeCompact()`。硬闸命中 → 不开 turn，reply 以该 outcome 结束。
- **一步 = 轮首的边界工作 + 那一个 turn**：每一步 [`beginStep()`](../../packages/core/src/loop/intake.ts#symbol=RunIntakeGate.beginStep) 换一个只属于这一步的中断信号，与 run 的信号合并后交给 `maybeCompact()` 与 `runTurn`；[`interrupt()`](../../packages/core/src/loop/intake.ts#symbol=RunIntakeGate.interrupt) 只 abort 它，理由留到 turn 之后 `takeInterrupt()` 取走——落在两步之间也不丢，下一步一开始就是 aborted。
- **turn 之后**（顺序即 [`runReply`](../../packages/core/src/loop/run-loop.ts#symbol=runReply) 里的顺序）：先过**空转闸**——落地消息说 `tool_use` 却一个工具调用都没有 → 结束（`error{protocol}`，下一轮没有任何新输入，只会原样再来）；连续 [`INVALID_TOOL_TURNS_LIMIT`](../../packages/core/src/loop/run-loop.ts#symbol=INVALID_TOOL_TURNS_LIMIT)（3）轮工具调用**全部无效**（[`TurnResult.invalidToolCalls`](../../packages/core/src/loop/types.ts#symbol=TurnResult)：工具不存在 / 不可调、参数没过工具自己的校验；hook 拦、授权拒、执行失败不算；这几轮的 stopReason 不论）→ 结束（这几轮全是工具不存在为 `error{tool_not_found}`，否则 `error{tool_bad_params}`），有一个调用有效或这轮没执行工具就重新数。然后**这一轮执行了工具**（`toolResults` 非空，不论 stopReason——与 turn 执行工具的判据同一条：落地消息里有 `tool_use` 就执行，结果入了账就得回给模型）或落地消息 `tool_use` / `max_tokens` → 直接下一 turn（**先短路**：工具链的每一轮都不问下面两个钩）。`max_tokens` 先追加一条 harness 来源的 user 消息 [`MAX_TOKENS_CONTINUATION`](../../packages/core/src/loop/run-loop.ts#symbol=MAX_TOKENS_CONTINUATION)（从断点接着写、不要重复；截在工具调用里的那个调用参数不完整已被丢弃，重发并缩小参数），再吸收 steer；有 steer 时 cause 记 `steer`（是它引出的那一轮），否则 `max_tokens` 记 `max_tokens`、其余记 `tool_use`（[决策](../decisions/implemented/2026-11-03-max-tokens-continuation.md)）。否则 `shouldStopAfterTurn` → 结束（`completed`）；`prepareNextTurn` 换装；turn 交出的 steer 有货 → 吸收、下一 turn（`steer`）；否则 settle，结束（`completed`）。turn 未落地 → 以 turn 的结果结束。
- **被中断的这一步**（调用方没 abort、run 没超时，[决策](../decisions/implemented/2026-11-05-input-lifecycle.md)）：turn 以 `aborted` 收场、或本来要接着下一 turn 时——这一步里收下过 steer 就吸收它、下一 turn（`steer`，不追加截断续写提示）；没有就以 `aborted{理由}` 结束这条 reply（工具结果已入账）。真失败、被 hook 拦下的按它们自己的结果；这一轮本来就要 settle 时中断不改变什么。
- **关**：`reply_end{outcome, final, turns}`；`final` 是最后一条落地消息，未落地时为 `null`。

### 2.3 turn

- **开**：冻结工作集（工具、已知名、hooks）→ [`openTurn`](../../packages/core/src/loop/intake.ts#symbol=RunIntakeGate.openTurn)（同时换一个本 turn 的 `steered` 信号）→ `turn_start{cause}`。**一个 turn 只开一次**，重试不重开。
- **attempt 循环**：落地 → 出循环；失败时 run 的 signal 已中止 → 不排重试、不发 `retry_scheduled`，turn 以 `aborted` 收场（provider 没认出中止、报成可重试错误时也是这样）；失败且 `error.retryable` 且 `attempt < maxAttempts` → `retry_scheduled` → 等待 → 下一个 attempt；失败且 `code === "context_overflow"` 且应急压缩成功 → 下一个 attempt（不发 `retry_scheduled`，压缩事件已说明原因）；其余失败 / block / abort → 出循环。**一个 turn 最多 `maxAttempts` 个 attempt，不分原因。** 等待时长 = max(`backoffMs(attempt)`, 服务端要求的 [`AgentError.retryAfterMs`](../../packages/core/src/errors.ts#symbol=AgentError)，后者封顶 [`MAX_SERVER_RETRY_DELAY_MS`](../../packages/core/src/loop/run-turn.ts#symbol=MAX_SERVER_RETRY_DELAY_MS) 60 s)，再经 `maxRetryDelayMs` 封顶。退避受 run 的 signal 管：abort / deadline 一到就提前结束等待，不再发起 attempt，turn 以 `aborted` 收场（reply 据 deadline 折成 `error{timeout}`）。
- **工具批**：只在落地后。响应里**连续的**可并行调用（工具自己声明 `concurrent`）切成一批同跑，碰到没标的就断批、它自己一批；批与批之间仍是顺序的。批内每个工具走各自的 [`runOneTool`](../../packages/core/src/loop/run-turn.ts#symbol=runOneTool)，`tool_execution_*` 交错、按 `toolCallId` 配对，**toolResult 入账按 tool_use 出现顺序**（不按完成顺序），授权询问批内串行。**没启动的不再启动**：批与批之间、`runOneTool` 入口、进授权闸之前、发 `tool_started` 之前各查一次——这一步的 signal 中止了（run 停了 / 被中断）或本 turn 收下了 steer（插话改了方向），就不启动，当场入账一条「没执行」的 error 结果（[`NOT_EXECUTED`](../../packages/core/src/loop/run-turn.ts#symbol=NOT_EXECUTED)，`metadata.notExecuted` 标 aborted / interrupted / superseded），等授权的问也被 steer 撤掉。已起跑的各自收 signal 结束、结果照样入账；steer 不打断已起跑的。批内某个调用没能交出结果（`runOneTool` 只在 emit / hook / intake 自身违约时抛）：同批其余交出了结果的**照样按序入账**，再补抛第一个违约、turn 由本层关成 failed——它们已经执行过，丢掉结果会让投影给它们补「没有结果」、模型把有副作用的工具再跑一遍；没入账的那个，投影补的说法是「没有结果入账、可能跑过」，不是「没执行」。为什么是声明制、为什么询问要串行，见 [并行工具](../decisions/implemented/2026-09-07-parallel-tools.md)。
- **工具拿到所在的 run 与那一轮**（2026-11-17，决策见 [工具执行时拿到所在的 run](../decisions/implemented/2026-11-17-tool-run-ref.md)）：`runOneTool` 交给工具的 [`ToolExecutionContext`](../../packages/core/src/tools/types.ts#symbol=ToolExecutionContext) 带 `runId`（子循环里是子循环自己的 run）与 `turnId`，与观测里这次调用的记录对得上；工具起的后台任务记下 `startedBy`（`runId` + `toolCallId`），回执与收尾带同一对值。
- **关**：`closeTurn` 交出 steer → `turn_end{result, toolResults}`。gate 的 turn 边界与事件的 turn 边界重合。

### 2.4 attempt

- **开**：`attempt_start`。
- **内容**：压缩投影 → attempt 注入 → `transformContext` → `contextBeforeBuild`（block 则结果 `blocked`，不调模型）→ `convertToLlm` → 取 key → `streamFn` → 消费流（`message_start / message_update`）→ 定稿入 transcript（`message_end`、`usage`）。正文块上厂商给的 `phase`（中途说明 / 最终回答）随 `message_update.delta` 与定稿原样带出，循环不补、不推断（[决策](../decisions/implemented/2026-12-24-commentary-phase.md)）。
- **每个 attempt 完整重建。** 同一 turn 内重试时，`getTurnInjections`、`transformContext`、`contextBeforeBuild`、`convertToLlm`、`getApiKey` **每个 attempt 各调一次**。这是有意的：两次 attempt 之间上下文可能已被应急压缩改过，短命 key 可能已过期。代价是这些回调的契约要补一句「同一 turn 内可能被多次调用，有副作用的实现自己去重」。方言层不再执行重试（`packages/core/src/provider/dialect.ts` 只保留 `RetryPolicy` 的定义与缺省值 `DEFAULT_RETRY_POLICY`，供 loop 与压缩摘要器读）。
- **等模型时与中止信号赛跑**（2026-11-18，[决策](../decisions/implemented/2026-11-18-stop-extract-race.md)）：等 `streamFn` 拿到流、等流的每一块都与 run 的 signal 赛跑。provider 不理会中止时不再等它：已经流出来的半截合成一条 aborted 定稿照常入账（与 provider 自己报 aborted 时同一个 `finalizeError`）。收摊等记忆通道停下、等前台 run 收尾，都因此不依赖 provider 配合。
- **关**：`attempt_end{result}`。定稿的 `stopReason` 决定 `result.kind`：`end_turn / tool_use / max_tokens` → `landed`；`error` → `failed`；`aborted` → `aborted`。

### 2.5 tool call

[`runOneTool`](../../packages/core/src/loop/run-turn.ts#symbol=runOneTool) 的跨度从落地消息的 `message_end` 到 toolResult 的 `message_end`；`tool_execution_start` 只标记执行阶段开始，它前面的找不到 / 修参失败 / hook 拦 / 授权拒等出口只走 hook notify；对应观测事实见 [Observability](observability.md) §7。

## 3. 类型与事件

循环层的类型住在 `loop/types.ts`（`AgentLoopConfig.maxReplies` 与 `maxIterations` 同形，Agent 给缺省）；四层事件是 `events.ts` 里 `AgentEventInput` 的变体。下面是它们的形状——`LoopLayerEvent` 只是本文为摘录起的名字，不是导出：

```ts
import type { AgentError, AgentMessage, AgentOutcome, AssistantMessage, ToolResultMessage } from "@echo-agent/core";

/** 这条 reply 在回应谁。 */
export type ReplySource = "prompt" | "follow_up" | "stop_hook" | "resume";

/** 为什么开这一 turn：input 是 reply 的第一轮；其余三个是「上一轮没干完」。 */
export type TurnCause = "input" | "tool_use" | "max_tokens" | "steer";

export type AttemptResult =
  | { kind: "landed"; message: Extract<AgentMessage, { role: "assistant" }> } // 定稿被采纳：就是 transcript 里那条（带 at），交给 reply 判决
  | { kind: "failed"; error: AgentError } // 重不重试看 error.retryable 与预算
  | { kind: "blocked"; reason?: string } // contextBeforeBuild 说别发
  | { kind: "aborted" };

export type TurnResult = {
  turnId: string;
  result: AttemptResult; // 最后一个 attempt 的结果
  toolResults: ToolResultMessage[]; // 只有 landed 才非空
  steers: AgentMessage[]; // closeTurn 交出的插话，由 reply 决定吸收
};

/** turn 事件不带 iteration：turnId 的 n 就是它。 */
export type LoopLayerEvent =
  | { type: "reply_start"; replyId: string; source: ReplySource }
  | { type: "reply_end"; replyId: string; outcome: AgentOutcome; final: AssistantMessage | null; turns: number }
  | { type: "turn_start"; turnId: string; replyId: string; cause: TurnCause }
  | { type: "turn_end"; turnId: string; result: AttemptResult; toolResults: ToolResultMessage[] }
  | { type: "attempt_start"; turnId: string; attempt: number }
  | { type: "attempt_end"; turnId: string; attempt: number; result: AttemptResult }
  /** 只出现在同一 turn 的 attempt_end{failed} 之后；attempt 是即将开始的那个。退避被 abort / deadline 打断时其后是 turn_end{aborted}，那个 attempt 不会开始。 */
  | { type: "retry_scheduled"; turnId: string; attempt: number; maxAttempts: number; delayMs: number; cause: string };
```

其他事件包括：`agent_start / agent_end`、`message_*`、`tool_execution_*`、`compaction_*`、`usage`、`queue_update`、`resource_changed`，以及状态变化的那一族（`status_changed`、`availability_changed`、`equipment_changed`、`workspace_changed`、`reset`、`session_restored`、`view_changed`，见[决策](../decisions/implemented/2026-09-18-state-changes-emit-events.md)）。provider 不另外发一套重试事件；reply 上限错误码是 max_replies。

## 4. 函数与归属

```text
ids.ts
  replyIdOf(runId, k) / turnIdOf(replyId, n) / turnNumberOf(turnId)   三个 ID 只在这里拼与拆
run-loop.ts
  runLoop(deps, first)                           run：agent_start → reply+ → finally{清 timer, closeRun, agent_end}
  runReply(deps, replyId, source, input)         reply：reply_start → 吸收 input → { 硬闸 → maybeCompact → runTurn → 判决 }* → reply_end
run-turn.ts
  runTurn(deps, replyId, n, cause)               turn：冻工作集 → openTurn → turn_start → { runAttempt → 重试 / 应急压缩 }* → 工具批 → closeTurn → turn_end
  runAttempt(deps, turnId, attempt, workset)     attempt：attempt_start → 投影 … streamFn → 定稿 → attempt_end
```

| 谁 | 发什么事件 | 开关哪扇门 | 判什么 |
|---|---|---|---|
| `runLoop` | `agent_start / agent_end` | `closeRun` / `tryCloseRun` | reply 之间：`maxReplies`、followUp、stop hook |
| `runReply` | `reply_start / reply_end`、输入、截断提示与 steer 的 `message_end` | — | 硬闸、`maybeCompact`、空转闸、执行了工具 / `tool_use` / `max_tokens` 短路、`shouldStopAfterTurn`、`prepareNextTurn`、下一 turn 的 cause |
| `runTurn` | `turn_start / turn_end`、`retry_scheduled`、toolResult 的 `message_end`、`tool_execution_*` | `openTurn` / `closeTurn` | 重试预算、中止后不重试、服务端要求的等待、撞窗应急 |
| `runAttempt` | `attempt_start / attempt_end`、assistant 的 `message_*`、`usage` | — | `contextBeforeBuild` 的 block |

reply 内的继续判决归 [`runReply`](../../packages/core/src/loop/run-loop.ts#symbol=runReply)；context block 由 [`runAttempt`](../../packages/core/src/loop/run-turn.ts#symbol=runAttempt) 返回的 `AttemptResult.blocked`。压缩器仍由 `runLoop` 建一次，经 deps 传给下面两层。

## 5. 事件排序

规则三条：

1. **四层成对且严格嵌套；允许空层。** run 内至少一条 reply；reply 内**可以零 turn**——输入吸收之后轮首硬闸就命中（abort / deadline / `halt` / `max_iterations`，§6 那一行）；turn 内**可以零 attempt**——`turn_start` 之后、发请求之前被 abort。消费者按栈配对消费永远成立；「取 turn 的最后一个 attempt」「按 attempt 数算重试率」这类非空假设不成立。
2. **输入消息的 `message_end` 在它引发的 `turn_start` 之前，中间只允许 `compaction_start / compaction_end`**（轮首 `maybeCompact()` 触发时插在这里）；轮首硬闸在吸收之后就命中时没有 `turn_start`，紧接着是 `reply_end`（规则 1 的零 turn reply）。prompt / followUp / stop hook 的在 `reply_start` 之后；steer 的在上一个 `turn_end` 之后。
3. **失败不破配对。** 失败 attempt 的 assistant 消息照常 `message_start … message_end`，随后 `attempt_end{failed}`；只是不落地。

run 外面还有一层：admission 放行时先 `availability_changed`（不接活）、再 `status_changed{generating}`，都在 `agent_start` 之前；收尾时 `agent_end` 之后先 `status_changed{idle}`、再 `availability_changed`（Inbox 那批要等 ack 裁决出来才发接活）。其余非 loop 事件（`queue_update`、`resource_changed`、`view_changed` 等）可以出现在任何位置，排序规则不管它们。

一条要工具、第一次请求 529 的 reply（runId 记作 `R`）：

```text
agent_start
reply_start{R/1, prompt}
  message_end(user)
  turn_start{R/1#1, R/1, input}
    attempt_start{R/1#1, 1}
      message_start … message_end(assistant, stopReason=error)
    attempt_end{R/1#1, 1, failed 529}
    retry_scheduled{R/1#1, 2, 1000ms}
    attempt_start{R/1#1, 2}
      message_start … message_end(assistant, tool_use)  usage
    attempt_end{R/1#1, 2, landed}
    tool_execution_start / tool_execution_end  message_end(toolResult)
  turn_end{R/1#1, landed}
  turn_start{R/1#2, R/1, tool_use}
    attempt_start{R/1#2, 1}
      message_start … message_end(assistant, end_turn)  usage
    attempt_end{R/1#2, 1, landed}
  turn_end{R/1#2, landed}
reply_end{R/1, completed, final = 那条 end_turn, turns = 2}
reply_start{R/2, follow_up} …            ← 有 followUp 才有；它的第一个 turn 是 R/2#1
agent_end{completed}
```

`contextBeforeBuild` block：`attempt_start → attempt_end{blocked} → turn_end{blocked} → reply_end{aborted, reason} → agent_end{aborted, reason}`，配对由结构成立，不用另补。

## 6. 重试与失败

**attempt 是唯一的重试单位。** dialect 只做协议翻译：一次请求、一条流、流断了就以 `error` 收场并标 `retryable`；它自己不重试，也没有 `retry` 一类的 provider 事件。压缩摘要器的模型调用（[`modelCallFor`](../../packages/core/src/compaction/pipeline.ts#symbol=modelCallFor)）不是 attempt，但同一份 `retryPolicy`、同一个受 signal 管的退避（[`loop/backoff.ts`](../../packages/core/src/loop/backoff.ts#symbol=sleep)）：retryable 错误重试到 `maxAttempts`，只发 hook 侧的 `modelCallFailed` / `retryScheduled`，不发 loop 事件（它不在任何 turn 里）。重试由 `runTurn` 按 `retryPolicy` 做：`retryable && attempt < maxAttempts` → `retry_scheduled` → `backoffMs(attempt)` → 下一个 attempt（完整重建，§2.4）。撞窗（`context_overflow`）→ 应急压缩一次 → 下一个 attempt；压不动 → `failed`。hook 侧 `modelCallFailed`（每次 `attempt_end{failed}`）与 `retryScheduled`（每次 `retry_scheduled`）由 `runTurn` 在同一位置 notify，attempt 计数与事件一致。

**`retryable` 由方言标。** OpenAI 兼容方言（[`openAiDialect`](../../packages/core/src/provider/openai.ts#symbol=openAiDialect)）的归类：

| 情形 | code | 可重试 |
|---|---|---|
| 401 / 403 | `auth` | 否 |
| 408；流空闲超过 [`STREAM_IDLE_TIMEOUT_MS`](../../packages/core/src/provider/openai.ts#symbol=STREAM_IDLE_TIMEOUT_MS)（5 分钟没收到任何字节，[决策](../decisions/implemented/2026-11-03-stream-idle-timeout.md)） | `timeout` | 是 |
| 429；流内 `error` 段的 code / type 是限流类 | `rate_limit` | 是 |
| 5xx；流内 `error` 段是过载 / 5xx 类；finish_reason 是服务端推理异常（`network_error`、`error`） | `server` | 是 |
| 连接失败；流在 finish_reason 与 `[DONE]` 之前断开 | `network` | 是 |
| 413；400 且正文是明确的上下文超限说法（各家原文的短语表，不认裸的 context / length / token）；流内 `error` 段的 code 是上下文超限 | `context_overflow` | 否（走应急压缩） |
| finish_reason 是内容过滤（`content_filter`、`sensitive`） | `content_filter`（[决策](../decisions/implemented/2026-11-13-content-filter-error-code.md)） | 否 |
| 构造请求体失败（请求没发出去） | `internal` | 否 |
| 外层 signal 已中止（调用方取消、run 超时） | `aborted` | 否 |
| 其余 4xx、其余流内 `error` 段 | `protocol` | 否 |

响应带了 `retry-after-ms` / `Retry-After`（秒或 HTTP 日期），429 还认 OpenAI 系的 `x-ratelimit-reset-*`，方言把它记进 `AgentError.retryAfterMs`，等多久见 §2.3。认不出的 finish_reason 仍按 `end_turn`；`stop` 却带着能执行的工具调用按 `tool_use` 交。

**失败消息的去向。** 失败 attempt 的定稿（`stopReason: "error"`）与中止的半截回复（`stopReason: "aborted"`）都进 transcript 当事实；`convertToLlm` 投影时把 `stopReason` 为 `error | aborted` 的 assistant 消息整条丢掉——它们不是模型说完的话，不该作为上文送回去（范围从 `error` 扩到 `error | aborted` 的修订见[失败消息](../decisions/implemented/2026-09-05-failed-attempt-in-transcript.md)记录的 2026-09-07 一节）。

**outcome 自内向外传，外层不发明内层没报的结果**：

| attempt 结果 | turn | reply | run |
|---|---|---|---|
| landed | 跑工具 → `landed` | 判决：继续 / settle / 叫停 | — |
| landed，但要工具却没有能跑的调用（§2.2 空转闸） | 跑工具 → `landed` | `error{protocol}` / `error{tool_not_found}` / `error{tool_bad_params}` | 同 reply |
| failed，可重试且有预算，signal 未中止 | 下一个 attempt | — | — |
| failed，signal 已中止 | `aborted`（不排重试） | `aborted{reason}` / `error{timeout}` | 同 reply |
| failed，撞窗且应急成功 | 下一个 attempt | — | — |
| failed（终） | `failed` | `error` | `error` |
| blocked | `blocked` | `aborted{reason}` | `aborted{reason}` |
| aborted（调用方 signal） | `aborted` | `aborted{reason}` | `aborted{reason}` |
| aborted（这一步被 `interrupt()`） | `aborted` | 有 steer → 下一 turn；否则 `aborted{reason}`（只收这一条） | 照常走 followUp；没有待办 → `aborted{reason}` |
| aborted（deadline signal） | `aborted` | `error{timeout}`（reply 区分两个 signal） | `error{timeout}` |
| — | — | 轮首硬闸：`aborted` / `error{timeout}` / `error{safety_stopped}` / `error{max_iterations}` | 同 reply |
| — | — | — | reply 之间：达 `maxReplies` 且仍有待办 → `error{max_replies}` |

**abort 的 reason 一路带到 outcome**（[决策](../decisions/implemented/2026-09-01-abort-reason.md)）：`Agent.abort(reason)` 把 reason 装进 `AbortSignal.reason`（[`AbortReason`](../../packages/core/src/errors.ts#symbol=AbortReason)——必须是 `AbortError` 形状的 `DOMException`，provider 靠 `name` 识别「被中止」，裸字符串会被当成别的错误），reply 在收场时从调用方 signal 取回，落在 `agent_end` 与 `LoopResult` 的 `{ kind: "aborted", reason }` 里。宿主传的 reason 是自由字符串原样透传；core 自己发起的中断用 [`ABORT_REASON`](../../packages/core/src/errors.ts#symbol=ABORT_REASON) 里的常量：`lease-lost`（丢锁）、`dispose`（收摊）、`interrupted`（`interrupt()` 没给理由时）。`abort()` 停整个任务——连这个 run 起的后台任务一起停；`interrupt()` 只停当前这一步、run 留着（§2.2）。没给理由的裸 `abort()` 与 admission 的抢占 / 收摊仍是不带 reason 的 `{ kind: "aborted" }`；run 超时不是 aborted，是 `error{timeout}`——deadline 的 signal 里装的是 `AbortReason(run-timeout)`，只为让轮内的等待（fetch、读流、授权）认出「被中止」而不是网络故障，它不进 outcome。

## 7. 使用边界

- start / end 成对不表示各层非空：消费者必须处理零 turn 的 reply 与零 attempt 的 turn。
- agent_end 只封口 run 事件流；调用方要等 prompt/continue 返回，或观察状态变化，再判断能否发起新工作。
- attempt 回调可能在同一 turn 内多次执行，带副作用的 transform、取 key 或注入函数必须自行处理重复调用。
- 主循环的迭代上限不等同于墙钟超时，工具和 provider 还需遵守 signal。
- 存入 transcript 的失败与中止响应（`stopReason` 为 `error` / `aborted`）不参与后续模型上下文；离线分析账本时应读取 stopReason。

## 8. 验证

loop-layers 测试使用栈式校验器检查四层嵌套、输入入账位置、失败配对与重试计数；工具结果的入账顺序（按 tool_use 出现顺序，不按完成顺序）由 `packages/core/test/parallel-tools.test.ts` 守。覆盖正常文本、工具批、重试、block、abort、deadline、followUp、reply 预算、空转闸、截断续写、执行了工具就续、中止后不重试与服务端要求的等待路径；批内违约时其余结果照样入账由 `parallel-tools.test.ts` 守；§6 的归类表由 `packages/core/test/openai.test.ts` 守；插话改方向、中断与停任务、没启动的当场入账由 `packages/core/test/input-lifecycle.test.ts` 守。其断言不扩展到任意第三方工具的副作用。

```bash
bun test packages/core/test/loop-layers.test.ts packages/core/test/invariants.test.ts packages/core/test/intake.test.ts packages/core/test/prompt.test.ts packages/core/test/compaction.test.ts packages/core/test/parallel-tools.test.ts packages/core/test/openai.test.ts
```

历史变更前后的探针见 [复核记录](../code-review/2026-09-15-doc-probes.md)。本文只维护当前事件契约，不保留旧实现对照表。
