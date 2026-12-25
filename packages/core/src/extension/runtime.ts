// `AgentRuntime` —— **壳子与 Agent 之间的那份协议**：`echo:agent` 构造/恢复低层 Agent，
// 并 **provide AgentRuntime**。
//
// ## 它解决什么
//
// 在它之前，「壳」是 core 外面套的一层：`createEcho()` 交出 `Echo`，`runTui({ echo })` 拿去用。
// 于是「一个壳该处理哪些事」没有任何约束——TUI 只订阅了 `agent.subscribe`（渲染那条），
// `subscribeLifecycle` 一次都没调，结果是：`permissionRequest` 没人回答（`ask` 全被折成 deny，
// 用户看到「工具被拒」不知道为什么）、`notification` 与工具拒绝一个都不显示。**没有任何门发现**，
// 因为没人规定过壳子要做什么。
//
// 2026-08-31 用户拍板：**壳也是 extension**——TUI、Web 都是长在这份协议上的东西，
// 我们只是默认提供了一个 TUI。于是「壳该做什么」变成一件可声明、可检查的事：
// 壳 `inject` 这个 Service，协议里有什么就得处理什么。
//
// ## 为什么是封闭的（2026-08-31 用户拍板）
//
// 开放的话「壳实现了多少全凭自觉」这个病只是换了个地方——它是**穷举**：加一支就是改契约，
// 所有壳都得跟上。这也正是它值得配一套 conformance 的原因：壳恰好有**两个**实现，
// 而共享 suite 的全部价值就是「两个实现跑同一套判据」（2026-08-28 决策记录）。
//
// ## 三样故意不放进来
//
// | 不放 | 理由 |
// |---|---|
// | `start` / `stop` | **进程级启停归装配层**（`createEcho()` / `echo.stop()`）。壳子能停 Agent 就等于两个所有者 |
// | `deliver` / `consumeInbox` | 那是**投递侧**（Schedule / 后台）的入口，不是 UI 的 |
// | `pauseManagedWork` / `activate` | handoff 语义，属 O3 Runtime，壳子不该碰 |

import type { MemorySettleResult } from "../memory/observe.ts";
import type { AgentToolResult } from "../tools/types.ts";
import type { AgentListener, AgentOutcome } from "../events.ts";
import type { LifecycleEventListener } from "../hooks/runtime.ts";
import type { AgentState } from "../agent.ts";
import type { Model, ThinkingLevel } from "../provider/types.ts";
import type { AgentMessage, ImageBlock } from "../messages.ts";
import type { FollowUpResult, SteerResult } from "../loop/intake.ts";
import type { PermissionAnswer, PermissionAnswerResult, PermissionAsk } from "../permission/types.ts";
import type { QuestionAnswer, QuestionAnswerResult, QuestionAsk } from "../question/types.ts";
import { defineService, type ServiceKey } from "./abi.ts";
import type { ReloadResult } from "./reload.ts";

/** 一轮跑完的结果。壳子只关心成没成、错在哪。 */
export type RuntimeTurnResult = { readonly outcome: AgentOutcome };

/**
 * 换装备（P3a，2026-09-01 用户拍板）的显式结果：与 `steer` / `followUp` 同款——**不抛、不静默**。
 * `rejected` 的常态是「正在运行」（装备仅 idle 可换，`agent.ts` 的 `assertIdle`）；
 * 也可能是形状不合格（`normalizeModelSnapshot` 判红）。原因原样带出来，壳子照着显示。
 */
export type EquipResult = Readonly<{ kind: "accepted" }> | Readonly<{ kind: "rejected"; reason: string }>;

/**
 * `/compact` 的结果（2026-09-02）：`done` 带真正改了状态的阶段名（空 = 没什么可压）；
 * `rejected` 的常态是「正在运行」或「没有注册任何压缩阶段」。同 `EquipResult` 一样不抛、不静默。
 */
export type CompactResult =
  | Readonly<{ kind: "done"; stages: readonly string[]; contextTokens: number | null }>
  | Readonly<{ kind: "rejected"; reason: string }>;

/**
 * 宿主替界面发起的一次工具调用（2026-12-22 用户拍板，`AgentRuntime.callTool()`）。
 */
export type HostToolCall = Readonly<{
  /** 工具名：模型此刻菜单上的、且能交给子 agent 的那些（`delegable`）。 */
  name: string;
  /** 模型给参数时的那个形状：同样过工具自己的 `prepareArguments`。 */
  input: unknown;
  /** 是不是用户的一次动作直接引起的。`false`（界面自己定时重查、一画出来就取数）只能调标了 `refreshable` 的工具，也不会去问人。 */
  gesture: boolean;
  /** 来处：哪个界面（界面块的 id）。只进观测。 */
  ref: string;
}>;

/**
 * 壳子（TUI / Web / 任何 UI）看得到的**全部**。封闭：加一支就是改契约。
 *
 * 六组，按壳子实际要做的事分：**看**什么、**说**什么、**调**什么、**答**什么、**换**什么、**停**什么。
 * 「换」那组是 P3a（2026-09-01 拍板）：setModel / setThinkingLevel / reset——机制早在 Agent 上
 * （装备 setter 与 `reset()`），这里只开协议口；开闭仍是**封闭**，理由不变（见上）。
 */
export interface AgentRuntime {
  /* ── 看 ───────────────────────────────────────────────────────────── */

  /**
   * 运行态快照。**给整个 `AgentState`**（2026-08-31 用户拍板），不收窄成「UI 以为要的那几项」：
   * 它本来就是**派生视图、每轮重算**，不是内核内部结构；收窄反而会让壳子想显示新东西时
   * 每次都要改协议。
   */
  readonly state: Readonly<AgentState>;

  /**
   * 渲染那条：text / thinking / tool / turn / agent_* 增量事件。返回退订。
   * 回调**会被 await**：慢的回调拖慢这个 run。回调抛错只影响它自己——记一条 `event_delivery_failed` 诊断，run 照跑、
   * 别的订阅方照收。
   */
  subscribe(listener: AgentListener): () => void;

  /**
   * 要**回答**与要**显示**的那条：`permissionRequest` / `notification` /
   * `toolUseDenied` / 压缩三件…。**壳子必须订阅它**——不订阅的后果不是少显示几行，
   * 而是 `ask` 无人回答被折成 deny（诚实缺席的代价落在用户身上）。
   */
  subscribeLifecycle(listener: LifecycleEventListener): () => void;

  /* ── 说 ───────────────────────────────────────────────────────────── */

  /** 开一轮新任务。忙的时候会抛——先看 `acceptsWork`。 */
  prompt(input: string | AgentMessage | AgentMessage[], images?: ImageBlock[]): Promise<RuntimeTurnResult>;

  /**
   * 跑着的时候用户又说话了，两种语义**都在协议里**（2026-08-31 用户拍板）：
   *   · `steer`：插进当前这一轮，**打断**它的原计划；
   *   · `followUp`：排到这一轮之后。
   * 放进来是因为「跑着的时候只能拒绝」是**缺功能不是设计**——TUI 今天就是那样。
   */
  steer(message: AgentMessage | string): Promise<SteerResult>;
  followUp(message: AgentMessage | string): Promise<FollowUpResult>;

  /* ── 调 ───────────────────────────────────────────────────────────── */

  /**
   * 替界面调一次工具（2026-12-22 用户拍板，生成式 UI 第二期）：结果交回给界面，**不进对话**、不开一轮。
   *
   * **权限与模型一样，不多也不少**：同一份菜单，同一条流水线（修参 → preToolUse → 授权与安全分类器 → 执行 → postToolUse），
   * 每次调用在观测里是一个 `source.kind: "host"` 的 run。能调的是模型此刻菜单上的工具，去掉不能交给子 agent 的那几件。
   *
   *   · `gesture: true`：用户点出来的。策略要问人就照常发 `permissionRequest`。没标 `refreshable` 的工具要等 agent 空闲才调得了，
   *     忙时直接拒；几次这样的调用排队，一次一个。
   *   · `gesture: false`：只收标了 `refreshable` 的工具；策略要问人就当场拒，不打扰人。agent 忙的时候也能调。
   *
   * **永不 reject**：被拒、出错、收摊都是一份 `isError: true` 的结果，正文说明原因（英文，模型写的界面代码会读它）。
   * 它在 `subscribeLifecycle` 的事件里（问权限、被拒）`toolCallId` 以 `host-` 开头，壳子据此分得出不是对话里的调用。
   */
  callTool(call: HostToolCall): Promise<AgentToolResult>;

  /* ── 答 ───────────────────────────────────────────────────────────── */

  /** 回答一次 `permissionRequest`。这是**唯一**入口——hook 只能观察，回答只能来自壳、或显式注入本协议的 extension（没有门守「只有壳」这条，见 registries.ts 能力端口那段）。 */
  answerPermission(answer: PermissionAnswer): Promise<PermissionAnswerResult>;
  /** 还欠着几个答复。壳子重启 / 重绘时靠它把待答的重新摆出来。 */
  readonly pendingPermissions: readonly PermissionAsk[];

  /**
   * 回答一次 `question`（模型调了 `ask_user`，2026-09-05）。与 `answerPermission` 平行的另一条通道：
   * 那边是壳子拦工具的工程机制，这边是模型主动调的工具。壳子两条都得接——不接 `question` 的壳，
   * `ask_user` 只能等到超时或中止。
   */
  answerQuestion(answer: QuestionAnswer): Promise<QuestionAnswerResult>;
  /** 还在等人的提问。壳子重挂时靠它把问题重新摆出来。 */
  readonly pendingQuestions: readonly QuestionAsk[];

  /* ── 停 ───────────────────────────────────────────────────────────── */

  /**
   * **停整个任务**：当前 run 关门，没来得及处理的输入经 `input_returned` 交还，这个 run 起的后台任务一起停。
   * **不是停 Agent**——那是装配层的事。
   */
  abort(reason?: string): void;
  /**
   * **只停当前这一步**（在流的生成、在跑的工具），run 留着：这一步里收下过插话就带着它接着跑，
   * 没有就收掉当前这条回复（outcome `aborted{理由}`），排队的 followUp 照常做；后台任务不动。没有 run 时什么都不做。
   */
  interrupt(reason?: string): void;

  /* ── 换 ───────────────────────────────────────────────────────────── */

  /**
   * 换模型（P3a）。**慢变装备，仅 idle 可换**——core 原有的守卫（`agent.ts` `assertIdle`），
   * 这里只是把它接到协议上。忙时 `rejected` 带原因，**不排队**：排队会让「我换了模型」
   * 在几分钟后某个自主 run 之后突然生效，那是惊吓不是功能。
   * 绿灯 = **下一轮**生效：每次 admission 冻结 model binding（model seam），本轮不撕裂。
   * 目录从哪来是壳子的事（P3a 只在当前 provider 的目录里选；跨 provider 是 P3b 的装配面）。
   */
  setModel(model: Model): Promise<EquipResult>;

  /** 换 thinking 档位（P3a）。语义同 `setModel`：仅 idle，忙时 rejected，不排队。 */
  setThinkingLevel(level: ThinkingLevel): Promise<EquipResult>;

  /**
   * 清对话与运行态，**装备与决策点不动**（core 的 `reset()`，`agent.ts`）。仅 idle。
   * 壳子自己的投影（transcript）要自己清——协议不管渲染。
   */
  reset(): Promise<EquipResult>;

  /**
   * 手动压缩（2026-09-02 用户拍板，TUI 的 `/compact [指令]`）：跑与自动压缩**同一条**流水线，reason 为 manual，
   * 无视阈值；`instructions` 交给摘要阶段作为附加要求。仅 idle；忙时 rejected，不排队。
   */
  compact(instructions?: string): Promise<CompactResult>;

  /**
   * 切工作目录（2026-09-03 用户拍板：worktree 隔离走这个口，**会话不断**）。与其余「换」不同，**跑着也能换**——
   * 调用方通常是轮中途的工具（`worktree_enter`）。改的是 `state.workspace`：下一次工具执行与下一轮 prompt 装配
   * 生效（本轮 system 已冻结）；入账一条 `workspace` entry，resume 以最后一条为准，会话身份（开在哪）不动。
   * core 不解释路径，存不存在调用方先看；`rejected` 只在空串或入账失败。
   */
  setWorkspace(workspace: string): Promise<EquipResult>;

  /**
   * 热部署（2026-09-14 用户拍板）：重扫扩展目录——改过的卸旧装新、新增的装上、删掉的卸下；新版装不上就装回旧版。
   * **只管盘上发现的扩展**：内建、产品自带的（`opts.extensions`）、壳、角色都不动，它们是产品代码，改了就重启。
   * 仅 idle；忙时 rejected，不排队（同 `compact`）。每个扩展怎么了逐条回报（`ReloadReport`），壳照着显示。
   * 低层装配（没有扩展目录可扫）恒 rejected。模型走的是另一条：`extension_reload` 工具登记、run 收尾后由装配层调
   * 同一个函数（2026-09-14，`docs/decisions/implemented/2026-09-14-model-triggered-reload.md`）。
   */
  reloadExtensions(): Promise<ReloadResult>;

  /**
   * 现在能不能收新输入。**壳子必须读它而不是自己猜**：
   * 「忙不忙」的判据牵涉 `activeRun` / permit 落位 / Inbox ack 裁决 / 相位，
   * 全都不在公共面上——壳子自己维护一份必然漂（那是 review 连折腾四轮的东西）。
   */
  readonly acceptsWork: boolean;
  /**
   * 手上还有没收完的活（2026-11-16）：在跑的 run、在跑的后台子 agent、替界面调着的工具（2026-12-22）、在跑或排着的记忆提取（2026-11-17）、
   * inbox 里会被自动消费却还没消费的消息（含正在落盘的投递）。记忆整理不算：它推迟到下次不丢东西。
   *
   * 宿主收摊前看它：管道形态等它变 false 再退出，`--serve` 把它算进「忙」。不看的话，后台子 agent 跑到一半就随收摊被停，
   * 它的回执与收尾通知也没人处理。**不算后台 `bash` 作业**：dev server、watcher 这类不会自己结束，算进来管道形态就永远退不出——
   * 它们照旧随收摊停。inbox 停了自动消费（失败、让位）时也不算 inbox：没人会消费，等也等不到。
   */
  readonly hasPendingWork: boolean;

  /**
   * 现在就把这段对话还没提取的部分提取完，等它结束，返回结局（2026-11-17）。宿主要知道「记忆处理完了没有、成没成」就调它：
   * `hasPendingWork` 只说还有没有活，不说结局；`Echo.stop()` 的补提取有时限。不看攒了几轮（仍过词数门槛）；在跑的整理先中止。
   * `timeoutMs` 不给就等到结束；给了到点就中止，结局 `aborted`（游标不动，下次再看）。永不 reject（`timeoutMs` 不对除外）。
   */
  settleMemory(opts?: { timeoutMs?: number }): Promise<MemorySettleResult>;
}

/**
 * Service 身份。`agent` scope（跟着这一代 Agent 走）、`agent` reload boundary
 * （换代要在 run 之间，不能在轮中途把壳脚下的 Runtime 抽走）。
 */
export const AgentRuntimeService: ServiceKey<AgentRuntime> = defineService<AgentRuntime>({
  id: "echo.agent.runtime",
  version: 1,
  kind: "single",
  scope: "agent",
  reload: "agent",
});
