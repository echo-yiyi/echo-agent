// Agent 类：状态的唯一所有者。
//
// 为什么是类不是函数（三条，函数形态给不出）：
//   ① 生命周期跨越多次调用——`streamingMessage` / `pendingToolCalls` 这些「正在发生什么」
//      在函数里无处安放，UI 也就永远拿不到逐字流。
//   ② 状态需要唯一所有者——存储字段只在私有 `processEvents()` 里归约：装备面 setter / reset / 恢复 /
//      setWorkspace / run 开合也各发一个事件，由它的归约改状态（例外见 `events.ts` 文件头）。
//   ③ 决策点需要具名外露——convertToLlm / transformContext / streamFunction / hooks
//      是公共可替换字段：上层换行为不改内核，评测塞假 streamFn 就能跑。

import { ABORT_REASON, AbortReason, agentError, errText, type AgentError } from "./errors.ts";
import type { AgentEvent, AgentEventInput, AgentListener, AgentOutcome } from "./events.ts";
import { observationHostOf } from "./observability/host-wiring.ts";
import type { RunStartedBy } from "./observability/draft.ts";
import { AGENT_ENTRY_ID, builtinOwner, MEMORY_ENTRY_ID, SCHEDULER_ENTRY_ID, TASKS_ENTRY_ID, type ObservationRuntime } from "./observability/runtime.ts";
import {
  MEMORY_DREAM,
  MEMORY_EXTRACT,
  memoryFactDescriptor,
  type DreamDecision,
  type ExtractAttemptOutcome,
  type ExtractSkipReason,
  type MemoryFact,
  type MemorySettleResult,
} from "./memory/observe.ts";
import { decide, type Decision } from "./observability/decision.ts";
import type { CapabilityFactSink } from "./observability/fact-sink.ts";
import { memoryHostOf } from "./memory/host-wiring.ts";
import { MemoryChannel } from "./memory/channel.ts";
import { MEMORY_TOOL_NAME } from "./memory/tool.ts";
import { agentMemory, notesMemory, userMemory } from "./memory/types.ts";
import {
  DEFAULT_EXTRACT_DRAIN_MS,
  DEFAULT_EXTRACT_UNFINISHED_LIMIT,
  defaultExtractPrompt,
  firstUserText,
  humanTurns,
  userProseWords,
  type ExtractPass,
  type ExtractRange,
} from "./memory/extract.ts";
import { attachTaskObserver, taskFactDescriptor } from "./task/observe.ts";
import { scheduleFactDescriptor } from "./schedule/observe.ts";
import { loopFactDescriptor, loopProbeFor } from "./loop/observe.ts";
import { compactionFactDescriptor } from "./compaction/observe.ts";
import { AGENT_REQUEST, agentFactDescriptor, INPUT_USER_PROMPT_SUBMIT, probeAgent, RUN_ADMISSION, toolCallLink, type AgentProbe, type PhaseCause, type RequestRefusalReason } from "./agent-observe.ts";

/** 接不接新工作的那份判据拒了：原因码与给调用方的那句话（`Agent.refuseWorkReason`）。 */
type WorkRefusal = Readonly<{ reason: "busy" | "inbox_pending" | "inbox_failed" | "lease_lost" | "stopping" | "stopped" | "not_running" | "no_responder"; text: string }>;
import { hookFailuresOf } from "./hooks/runtime.ts";
import { INBOX_INGRESS, INBOX_POLL } from "./inbox/observe.ts";
import type { ObservationLink, ObservationValue, RuntimePhase, SubloopRunSource } from "./observability/types.ts";
import type { ObservableStateInput } from "./observability/worker-protocol.ts";
import { HookRuntime, type HookContext, type HookOrigin, type LifecycleEventListener } from "./hooks/runtime.ts";
import { PermissionLedger, normalizeVerdict } from "./permission/ledger.ts";
import { createSafetyClassifier, type SafetyClassifier, type SafetyClassifierOptions, type SafetyReview } from "./permission/classifier.ts";
import type { PermissionAuthorizeInput, PermissionPolicyInput, PermissionAnswer, PermissionAnswerResult, PermissionPolicy, PermissionStage } from "./permission/types.ts";
import { AgentPolicySlots, type AgentPolicyValues } from "./policies.ts";
import { QuestionLedger } from "./question/ledger.ts";
import type { QuestionAnswer, QuestionAnswerResult, QuestionAsk, QuestionPolicy, QuestionSettlement } from "./question/types.ts";
import { defaultConvertToLlm, textWithoutCommentary, userMessage, type AgentMessage, type ContentBlock, type ConvertToLlm, type ImageBlock, type ToolCallRef, type Usage, environmentMessage } from "./messages.ts";
import { DEFAULT_RETRY_POLICY, type RetryPolicy } from "./provider/dialect.ts";
import type { Model, StreamFn, ThinkingLevel } from "./provider/types.ts";
import { abortedOutcome, runAgentLoop, runAgentLoopContinue } from "./loop/run-loop.ts";
import { turnNumberOf } from "./loop/ids.ts";
import { RunIntakeGate, type FollowUpResult, type IntakeLeftovers, type SteerResult } from "./loop/intake.ts";
import { StandaloneRunAdmission } from "./admission/standalone.ts";
import { normalizeModelSnapshot, THINKING_LEVELS } from "./admission/model-snapshot.ts";
import type { AgentAdmissionExecuteScope, AgentAdmissionResult, AgentAdmissionTicket, RunModelBinding, RunSource, RunTrigger } from "./admission/types.ts";
import type { AgentContext, AgentLoopConfig, AttemptResult, LoopProbes, LoopResult, TransformContext, Emit } from "./loop/types.ts";
import { EMPTY_COMPACTION, type CompactionFloor, type CompactionOptions, type CompactionStage, type CompactionState } from "./compaction/types.ts";
import { defaultCompactionPack } from "./compaction/builtin.ts";
import { calibrationFrom, fixedOverhead, runCompaction, type CompactionOutcome } from "./compaction/pipeline.ts";
import { buildWorkingMessages, estimateTokens, prefixEstimate, projectRange, visibleSkills } from "./compaction/view.ts";
import type { CompactResult, HostToolCall } from "./extension/runtime.ts";
import { createAskGate, runHostTool } from "./loop/run-turn.ts";
import type { SessionEntryInput, SessionService } from "./session/service.ts";
import type { SessionPhase } from "./session/status.ts";
import type { Lease, StateLock } from "./storage/lock.ts";
import { InboxAckError, InboxStore } from "./inbox/store.ts";
import type { InboxWatchOptions, InboxWatchResult } from "./inbox/watch.ts";
import { inboxFactDescriptor } from "./inbox/observe.ts";
import { systemClock, type Clock } from "./schedule/clock.ts";
import { environmentDedupeKey, scheduleDedupeKey } from "./inbox/records.ts";
import { stateHostOf } from "./state/host-wiring.ts";
import { DurableDeliveryDeferred, type DurableDeliveryRequest, type DurableDeliveryResult, type DurableIngressPort } from "./inbox/ingress.ts";
import {
  claimDreamPass,
  disposeMemory,
  memoryStoredSince,
  dreamScopes,
  dreamTask,
  markDreamed,
  markDreamPartial,
  listMemories,
  memoryObserver,
  memoryScopeTableOf,
  memoryPromptSections,
  memoryTool,
  memoryUpdateMessage,
  dreamGate,
  shownResidentContents,
  type AgentMemories,
  type MemoryFreeze,
  type MemoryReads,
} from "./memory/harness.ts";
import {
  disposeSchedule,
  loadSchedule,
  settleTick,
  startSchedule,
  stopSchedule,
  type AgentSchedule,
  type ScheduleProbe,
} from "./schedule/harness.ts";
import { createScheduleProbe, externalSchedule, inProcessSchedule } from "./schedule/backend.ts";
import type { AgentSchedulePort } from "./schedule/port.ts";
import type { ScheduleCallFields, ScheduleFields } from "./schedule/fields.ts";
import { makeScheduleTools } from "./schedule/tools.ts";
import { assemblePrompt as assembleSections, type AssembleReport } from "./prompt/assemble.ts";
import { promptSectionOwners } from "./extension/registries.ts";
import { ContextMirror } from "./observability/context-mirror.ts";
import { PROMPT_ORDER, type AssembleContext, type PromptSection, type PromptVariable } from "./prompt/types.ts";
import { newSessionId, type ExtractOutcome } from "./session/types.ts";
import { DEFAULT_AGENT_REF, type AgentRef } from "./agent-def/types.ts";
import { isModelVisible, toolError, type AgentTool, type AgentToolResult, type ModelTool } from "./tools/types.ts";
import { activeTools, effectiveRestriction, registerTool, registerTools, resolveTool, toolSchemasOf, visibleTools, type ToolMap, type ToolRestrictions } from "./tools/harness.ts";
import { loadedToolsIn, makeToolSearchTool, TOOL_SEARCH_NAME } from "./tools/tool-search.ts";
import { makeAskUserTool } from "./question/tool.ts";
import type { ScheduleResult } from "./extension/reload.ts";
import { makeSubagentTool, makeReceiptBook, renderReceiptLine, finalStatusOf, SUBAGENT_DEFAULT_MAX_ITERATIONS, SUBAGENT_NAME, REPORT_NAME, type Receipt, type SubagentOutcome, type SubagentSpec } from "./subagent/tool.ts";
import type { Diagnostic } from "./errors.ts";
import type { StorageDir } from "./storage/types.ts";
import { InMemoryDir } from "./storage/in-memory-dir.ts";
import { makeToolOutputReadTool } from "./tools/output.ts";
import type { ResourceChange } from "./events.ts";
import { addSkills, type SkillMap } from "./skill/harness.ts";
import { makeSkillTools } from "./skill/tools.ts";
import { renderSkillCatalog, renderSkillRules } from "./skill/compose.ts";
import type { ActiveSkill, Skill } from "./skill/types.ts";
import { parseSkillText, roundTripError, serializeSkill, skillEntryPath, skillNameOfEntry } from "./skill/format.ts";
import type { AgentMcpPort, McpServerSnapshot } from "./mcp/port.ts";
import { killAllBackground, killBackgroundOfRun, startBackground, BACKGROUND_KIND } from "./background/harness.ts";
import type { AgentBackground, BackgroundLimits } from "./background/types.ts";
import { createTasks, loadTasks, saveTasks, taskSnapshot, type TaskMap } from "./task/harness.ts";
import { makeTaskTools, taskNote } from "./task/tools.ts";
import type { BuiltinToolGroups } from "./extension/builtin.ts";
import type { TaskItem, TaskSnapshot, TaskSpec, TaskStore } from "./task/types.ts";

export type AgentStatus = "idle" | "generating" | "acting" | "compacting";

/**
 * 多久重扫一次自己的 inbox 目录（毫秒）。**不做成参数**：它是「别的进程写进来的消息多快被看见」的
 * 下限，不是要按部署调的旋钮。一秒对「另一段 session 发来一句话」这个场景足够快，
 * 对盘的负担也只是一次目录列举。要更快就由宿主装 watcher 主动调 `consumeInbox()`。
 */
const INBOX_POLL_MS = 1_000;

/**
 * 请人让位最多等多久。上限存在的理由是**不要把人挂住**：等不到就退回今天那句
 * 「已被另一个写者持有」，人自己决定怎么办。
 */
const HANDOFF_TIMEOUT_MS = 10_000;

/**
 * 被请让位的一方最多花多久把手上的活做完（`watchHandoff`）。到点还没做完就中止它再交出去。
 * 比 `HANDOFF_TIMEOUT_MS` 短，留出收摊与释放 lease 的时间——等锁的人在上限之内拿得到（人优先）。
 */
export const HANDOFF_DRAIN_MS = 7_000;

/** Agent 实例的生命周期相位（状态图见 `Agent.phase` 的注释）。只有 `setPhase()` 改它。 */
export type AgentLifecyclePhase = "new" | "starting" | "restored" | "running" | "pausing" | "stopping" | "stopped" | "lost";

/** `restored` 是怎么来的：启动恢复完、等 `activate()`，还是 handoff 暂停完。 */
export type RestoredReason = "deferred-start" | "paused";

export type AgentState = {
  /* 装备（慢变；仅 idle 可换） */
  readonly model: Model;
  /** **工作集**：本轮摆给模型的工具。池在 `agent.tools.list()`——读取时从 harness 算出的派生视图。 */
  readonly tools: readonly AgentTool[];
  readonly thinkingLevel: ThinkingLevel;
  /* 对话：唯一真源，只 push */
  readonly messages: readonly AgentMessage[];
  /**
   * 激活中的 skill：正文此刻在模型看得到的对话里的那些（含压缩后重新附上的），不是池（池在 `agent.skills`）。
   * 读取时从 `messages` 与 `compaction` 现算，没有第二份存储；它跟着那两项变，不另发 `view_changed`。
   */
  readonly activeSkills: readonly ActiveSkill[];
  /** 接了哪些 MCP 服务器、各自什么状态、给了哪些工具。派生视图；未装端口时恒空。 */
  readonly mcp: readonly McpServerSnapshot[];
  /**
   * 任务清单的投影：总数、按状态计数、当前可做的、正在做的。派生视图。
   * 全图在 `agent.tasks.graph()`——与 `tools` 只给工作集同一个口径。
   */
  readonly tasks: TaskSnapshot;
  /* 运行态（易失；idle 时归零） */
  readonly status: AgentStatus;
  readonly startedAt: number | null;
  readonly iteration: number;
  readonly streamingMessage?: AgentMessage;
  readonly pendingToolCalls: ReadonlySet<string>;
  readonly retryCount: number;
  /**
   * 压缩状态（`compaction/types.ts`）：作用在 `messages` 上的视图——messages 永远全量原文，送模时按它投影。
   * 运行时与盘上同一个形状、同一套下标；只有压缩流水线（compaction_end）会改它。
   */
  readonly compaction: CompactionState;
  /**
   * 当前送模上下文大约多大（token）：每轮以 provider 报的 usage 刷新，压缩后以估算刷新；null = 还没有过任何依据。
   * 状态栏的「上下文占用」读它配 `model.capabilities.contextWindow`。
   */
  readonly contextTokens: number | null;
  readonly lastError: AgentError | null;
  readonly usage: Usage;
  /**
   * 状态已经吸收到第几号事件（`AgentEvent.seq`）。构造出来是 -1（一个事件都还没有）。
   *
   * 它是**快照与订阅的衔接点**：同一拍里先读 `state` 再 `subscribe()`，`seq > lastSeq` 的才是快照之后
   * 发生的；`seq <= lastSeq` 的那些已经归约进快照了，收到也要丢掉——归约在派发之前完成
   * （`processEvents()` 三步），订阅赶在这中间挂上就会两头都看见同一条。
   */
  readonly lastSeq: number;
  /* 会话指针：指向盘上那段；null = 未落盘的临时对话 */
  readonly sessionId: string | null;
  /**
   * 这个 session 在哪个目录里干活：文件工具的边界与起点、`{{workspace}}`。
   * **session 级事实**（2026-09-01）：新建 session 时由宿主给，resume 时以盘上为准。
   */
  readonly workspace: string;
};

type MutableAgentState = { -readonly [K in keyof AgentState]: AgentState[K] };

export type AgentOptions = {
  model: Model;
  streamFunction: StreamFn;
  tools?: AgentTool[];
  thinkingLevel?: ThinkingLevel;
  /** 每条 reply 的 turn 上限。 */
  maxIterations?: number;
  /** 每个 run 的 reply 上限。 */
  maxReplies?: number;
  timeoutMs?: number;
  retryPolicy?: RetryPolicy;
  maxRetryDelayMs?: number;
  /** 压缩：触发阈值、内建阶梯的参数、要不要内建那组（`compaction/types.ts`）。策略本身经 `AgentCompaction` registry 注册。 */
  compaction?: CompactionOptions;
  convertToLlm?: ConvertToLlm;
  transformContext?: TransformContext;
  hooks?: HookRuntime;
  /**
   * 授权策略（固定 stage）。不给 = 全部放行（低层 Agent 的默认）。
   * `askTimeoutMs:null` 时必须显式声明 `responder`（"host" = 宿主会 `subscribeLifecycle()` 后回答；
   * "none" = 诚实缺席，ask 当 policy deny）——两者都不给，构造期 fail-loud。
   */
  permission?: PermissionPolicy;
  /**
   * 提问策略（`ask_user`，2026-09-05）：有没有人会答模型的问题。不给 = `none`（库用法的常态，工具当场回「没人能答」）；
   * 壳子坐着人就给 `responder:"host"`。与 `permission` 是两条平行的通道，各答各的。
   */
  questions?: QuestionPolicy;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  sessionId?: string;
  /**
   * 工作目录的**缺省值**：纯内存 agent 直接用它；有 session 时它只在**新建** session 那一刻写进
   * `SessionInfo.workspace`，resume 以盘上为准。宿主给绝对路径；不给就是 "/"——
   * **不用 process.cwd()**：core 是纯 JS（零 `node:` import），要能在浏览器 / Worker / 边缘运行时里跑，
   * 工作目录是宿主知识，core 自己从不解释它，只透传给工具与 prompt。
   */
  workspace?: string;
  /** 初始 skill（加载器扫盘产出的那些）。装进来只是「可用」，**不激活**。 */
  skills?: Skill[];
  /**
   * skill 的持久化端口（D3：端口收窄成与 `StorageDir` 同形的**字节面**，语义进 core）。
   * 它是 `skills/` 这一层目录的视图：Agent 在里面按生态的目录式布局读写 `<name>/SKILL.md`
   *（格式在 `skill/format.ts`），**发现**在 `start()`，
   * **落盘**在 `skill_create` 工具路径上、经单写者租约门。
   *
   * 给了它，Agent 就自己装 `skill_activate` + `skill_create` 两件（池随时会长出来，
   * 「零 skill 别装」的教训针对的是没有 create 的 agent）；不给 = 不支持创建，
   * 构造期池非空时只装 activate（老规矩）。
   *
   * `createAgent` 用状态根的 `skills/` 前缀视图接它；要自己的存法走低层 `new Agent()`。
   * 撞名先到先得 + 诊断（构造期 `skills` 先进池，显式传的赢过发现的）。
   */
  skillStore?: StorageDir;
  /**
   * `skillStore` 对应的真实目录（绝对路径）。给了，发现的 skill 才带 `dir` 与附件清单，激活时告诉模型附件在哪；
   * 存储不是真实目录（内存、远端）就别给——给一个打不开的路径比不给更糟。
   */
  skillDir?: string;
  /** 初始任务清单。 */
  tasks?: TaskSpec[];
  /**
   * 任务清单的落盘端口。不传 = 纯内存（清单仍在，只是不跨进程）。
   * 文件实现走 `@echo-agent/core/task/fs`。**`loadTasks()` 不自动调**——与 MCP 端口的 `connectAll()`（实现在 `@echo-agent/mcp`）同款仪式。
   */
  taskStore?: TaskStore;
  /**
   * 大工具结果的外存目录（2026-11-02）：结果超过内联上限时全文写进这里，对话里只留头尾预览，
   * 模型经 `tool_output_read` 读回。`createAgent` 给的是会话目录下的 `tool-outputs/`。
   * 不传 = 进程内存（外存与读回照常，只是不跨进程）。
   */
  toolOutputStore?: StorageDir;
  /**
   * MCP 端口。不传 = 本 agent 不认识 MCP（`agent.mcp` 为 `undefined`，`state.mcp` 恒空）。
   * 实现在适配器一侧（`@echo-agent/mcp` 的 `createMcpPort`）——服务器配置、传输、超时都是**它**的词汇，core 不认识。
   * **装配 ≠ 连接**：`await agent.mcp?.connectAll()` 才连。
   */
  mcp?: AgentMcpPort;
  /** 后台任务的闸（并发 8 / 总量 64 / 每任务 64k）。 */
  backgroundLimits?: BackgroundLimits;
  /**
   * 持久记忆。**不传 = 没有记忆**，agent 照跑——记忆是「跨任务变好」，不是「本次任务能完成」。
   * 传了 = 三件自动接线：memory 工具与记忆段交给 `echo:memory` builtin 注册、每次 run 把记忆段拼进
   * system 快照（冻结快照：run 内写盘立即可读，system 下个 run 才刷新）、dispose 链。
   */
  memory?: AgentMemories;
  /**
   * 定时任务。不传 = 没有闹钟能力。传了 = attach + 注册四个内核工具
   * （schedule_create/update/list/cancel）+ dispose 链（内含 stop，不留野定时器）。
   * **不自动 start**——「agent 会自己醒」是强行为，`agent.schedule.start()` 显式开。
   */
  schedule?: AgentSchedule;
  /**
   * 外部调度系统（2026-12-23）。与 `schedule` 二选一：给了它，四个工具改走它，本 agent 没有定时器、不写 `schedules.json`，
   * 到点由外部经 `openSessionIngress()` 投回来。
   */
  schedulePort?: AgentSchedulePort;
  /**
   * 用这个 agent 的人在哪个时区（IANA 名，2026-12-25）：定时任务的「每天 9 点」、没带时差的时刻都按它算，显示也用它。
   * 不给 = 本进程的时区；容器里常是 UTC，一个进程服务几个时区的人时要给。认不出的名字装配时就抛。
   */
  scheduleTimeZone?: string;
  /**
   * 给建和改两个工具加的、**跟着任务存**的参数（2026-12-25）。值存在 `Schedule.extra`，交给调度系统、列表和到点的那句话都带着它；
   * core 不解释它的意思，也不能靠它加新的触发方式。`on: ["create"]` 就只在建的时候出现。与内建参数重名、声明不对，装配时就抛。
   */
  scheduleFields?: ScheduleFields;
  /**
   * 给四个工具加的、**只属于这一次调用**的参数（2026-12-27）：哪条消息引起的、按什么筛、为什么取消。放在 `ScheduleCall.extra`
   * 交给外部调度系统，不存、列表里也不出现。只有接了外部调度系统（`schedulePort`）才能给，进程内那套没人收，装配时就抛。
   */
  scheduleCallFields?: ScheduleCallFields;
  /**
   * 回到 idle 时自动消费 inbox（外面发生的事 → 自动开一轮）。
   *
   * **缺省关**：「agent 会自己醒来」是很强的行为，应当显式打开。
   * 评测与一次性跑天然是关的；常驻 agent 显式开——**这就是「常驻」在机制上的全部区别**。
   */
  autoConsumeInbox?: boolean;
  /**
   * 回到 idle 时自动跑 Dream（记忆整理）。**缺省关**，理由同 `autoConsumeInbox`——
   * 「agent 会自己整理记忆」是很强的行为。`createAgent` + `start()` 会打开它（D4/C6）。
   *
   * 门控本身在 `shouldDream()`：间隔、写入数、轮数、文件数四道，全满足才跑。
   */
  autoDream?: boolean;
  /**
   * 会话的语义所有者（D3）。传了 `start()` 才会 create-or-resume；不传 = 不做会话持久化。
   * 注入的 store 就是**这一段 session 的目录**（2026-09-03：状态根 = session 目录）。
   */
  sessionService?: SessionService;
  /**
   * 状态根的单写者资格（D6）。传了 `start()` 会取 lease，**拿不到就 fail-loud**；
   * 丢锁时按四步收场。不传 = 不做互斥（评测与一次性跑天然如此）。
   */
  stateLock?: StateLock;
  /**
   * 时间与定时器（`schedule/clock.ts` 的端口）。不给用真时钟；测试给 `FakeClock` 才能零 sleep 地驱动
   * inbox 轮询。**Agent 自己只用它做一件事**：定期重扫 inbox 目录（见 `INBOX_POLL_MS`）。
   */
  clock?: Clock;
  /**
   * 本实例可不可以被请走（2026-09-07 用户拍板：人优先，后台让位）。缺省 `false`。
   *
   * `true` 只该给「为了处理一条消息被叫醒」的那种临时宿主：别人（人开的那种会话）来拿同一段的
   * lease 时，它会把手上的活 drain 完、`stop()` 让开。人开的会话一律留 `false`——
   * 不然一次后台唤醒就能把你正在用的界面顶下去。
   */
  preemptible?: boolean;
  /**
   * 显式续会话时**一定续得上**（2026-11-15 用户拍板）：拿不到锁、请让位也没让成，就强行接管
   * （`StateLock.takeOver`）。缺省 `false`。
   *
   * 给**显式续会话**的那一方：人 `--resume` / `--continue`、沙箱异常退出后重新拉起。盘上的持有者多半已经
   * 随旧进程一起没了、只是判不出来（机器名变了、pid 被复用）；万一它还活着，它那边丢锁、停手。
   * 被叫醒的临时宿主（`preemptible`）一律不抢——给了也不生效。
   */
  takeover?: boolean;
  /**
   * 安全分类器（2026-11-15，`permission/classifier.ts`）：给了就开。权限策略放行之后、工具执行之前，名单之外的工具再让本会话的模型
   * 判一次；判拦的不跑、理由交回模型，判不了或连着判拦就改问人。不给 = 不判（低层 `new Agent()` 不替产品做决定）。
   */
  safetyClassifier?: SafetyClassifierOptions;
  /**
   * 哪个产品（2026-09-07，替代 `agentId` / `agentName`）。写进每个新建会话的
   * `SessionInfo.product`；产品（`echo-agent` / `echo-coding`）各给各的名字，同一目录里就各有各的
   * 对话（`--continue` 按 workspace + product 挑）。缺省 `"default"`。
   *
   * 另外两处用它：lease 的 holder 标识（`${product}:${sessionId}`）与观测记录的 `agentId` scope。
   */
  product?: string;
  /**
   * 这一段挂的 agent 定义（角色，2026-09-07）。写进 `SessionInfo.agent`，`--resume` 时以盘上为准。
   * 不给 = 产品原样（`DEFAULT_AGENT_REF`）。**挂载**是装配层的事（`echo:inline-agent`），
   * 这里只管把它记进 meta。
   */
  agent?: AgentRef;
  /**
   * inbox 的持久面。传了 = 投进来的入站事实先落盘，
   * run 结束后才删；**崩在半路的会在 `start()` 时重放**。不传 = 纯内存（崩了就丢）。
   */
  inboxStore?: InboxStore;
  /** 跟 agent 一起收摊的东西。agent 只在 dispose 时调它们，**不解释它们干什么**。 */
  disposables?: readonly { dispose(): Promise<void> }[];
  /**
   * **最后才收的**：`disposables` 全部 settle 之后，逐个串行跑。
   *
   * 为共享资源准备的。装配层（`createAgent`）把一个 `StorageDir` 同时交给
   * Memory / Schedule / Tasks / Inbox / Session，那它就该由**装配层唯一持有并关闭一次**：
   * 放进 `disposables` 会和 `saveTasks()` 并发（可能写还没完就关了），
   * 让各个 harness 自己关则会**并发关两次**（`StorageDir.close()` 的契约没要求幂等，
   * 注入一个第二次关闭就报错的合法实现，默认 `agent.stop()` 当场失败——实测）。
   */
  finalDisposables?: readonly { dispose(): Promise<void> }[];
};

type ActiveRun = { promise: Promise<void>; resolve: () => void; abortController: AbortController };
/** 拿到 permit 之后真正跑循环的那段：scope 给 runId / binding，signal 是本 Agent 的（scope 的 abort 会级联进来）。 */
type RunExecutor = (scope: AgentAdmissionExecuteScope, signal: AbortSignal) => Promise<LoopResult>;

/** 命令派生的 run 由谁引起（`RunSource` user 支的可选字段）：手动压缩、热部署；热部署由模型在某个 run 里登记时带 `triggeredBy`。 */
export type RunOrigin = Readonly<{ trigger?: RunTrigger; triggeredBy?: string }>;

/**
 * `prompt()` / `continue()` 的返回：LoopResult 加上 admission 分配的 `runId`——完整 Runtime 的 `send()` 靠它把
 * outcome 与 RunObservation 关联（`EchoRunResult`）。纯增量：期望 `LoopResult` 的调用方照旧可用。
 */
export type AgentRunResult = LoopResult & Readonly<{ runId: string }>;

/** `_state.tasks` 只是占位——真值在 `get state()` 里从 harness 现算（派生视图，不存第二份）。 */
const EMPTY_TASK_SNAPSHOT: TaskSnapshot = { total: 0, counts: {}, ready: [], active: [] };

export const DEFAULT_MAX_ITERATIONS = 20;
/**
 * 每个 run 的 reply 上限（docs/decisions/implemented/2026-09-05-iteration-budget-per-reply.md）。
 * 保险丝量级：stop hook 最多贡献 3 条，其余留给一次 run 里 host 的 followUp。常量还是配置项，随 stop hook 三次那条记录同拍。
 */
export const DEFAULT_MAX_REPLIES = 10;

/** 子循环的压缩配置：主会话那份去掉「压完仍在线上」的冷却状态（`floor` / `onFloor`）——子循环的上下文是另一份。 */
function subloopCompaction(main: AgentLoopConfig["compaction"]): AgentLoopConfig["compaction"] {
  const { floor: _floor, onFloor: _onFloor, ...rest } = main;
  return rest;
}

/**
 * `deliver()` 与 schedule adapter 的 dedupeKey 派生：有稳定事实身份（environment 的 source + ref，比如
 * schedule incarnation、background 任务 id）就用它；**没有自然身份的每次都生成唯一 UUID**——那等价于
 * 主动关闭跨调用去重，比复用一个固定常量诚实（后者会让互不相干的事实互相吞掉）。
 */
function dedupeKeyOf(message: AgentMessage): string {
  if (message.role === "environment" && typeof message.ref === "string" && message.ref !== "") {
    return environmentDedupeKey(message.source, message.ref);
  }
  return `delivery:${crypto.randomUUID()}`;
}

/** 模型面（工具返回文本），按 2026-09-01「模型面全英文」写英文。 */
const NO_LEASE_MESSAGE =
  "This agent does not hold the single-writer lease on its state root (start() has not run, or the lease was lost).";

/**
 * 一笔任务落盘的结局。**「取消」不是「成功」**——盘上什么都没有，调用方不许把它当写完了
 * （2026-08-24 第三轮 review：上一版两者都是 resolve，于是丢锁之后工具照样回执成功）。
 * 真正的写失败走 rejection，不在这个联合里。
 */
type TaskWriteOutcome = "written" | "cancelled";

/**
 * 会通知的 `TaskMap`。**唯一目的**：让「谁改了任务清单」这件事有一个统一的出口，
 * 而不是只有那四个内核工具被包了一层。
 *
 * 它是 `Map` 的子类而不是新接口——`TaskMap` 就是 `Map<string, TaskItem>`，
 * `createTasks()` / `updateTask()` / `removeTask()` / `loadTasks()` 全都直接对它 `set`/`delete`，
 * 换个子类它们一行都不用改，也不会有第二种「任务清单」的类型在公共面上。
 */
class ObservedMap<K, V> extends Map<K, V> {
  /** 由 Agent 在构造期接上；在此之前（字段初始化顺序）改动不通知，那时也还没有 store。 */
  onChange: () => void = () => {};

  override set(key: K, value: V): this {
    super.set(key, value);
    this.onChange();
    return this;
  }

  override delete(key: K): boolean {
    const removed = super.delete(key);
    if (removed) this.onChange();
    return removed;
  }

  override clear(): void {
    const had = this.size > 0;
    super.clear();
    if (had) this.onChange();
  }
}

/**
 * 工作集收紧那一叠（`ToolRestrictions`）的同款：`restrictTools()` 只 `push` / `splice`，换成子类它一行不用改。
 * `splice` 等内部造数组时用普通 `Array`（species），不让结果也带上通知。
 */
class ObservedList<T> extends Array<T> {
  static override get [Symbol.species](): ArrayConstructor {
    return Array;
  }
  onChange: () => void = () => {};

  override push(...items: T[]): number {
    const n = super.push(...items);
    if (items.length > 0) this.onChange();
    return n;
  }

  override splice(start: number, deleteCount?: number, ...items: T[]): T[] {
    const removed = deleteCount === undefined ? super.splice(start) : super.splice(start, deleteCount, ...items);
    if (removed.length > 0 || items.length > 0) this.onChange();
    return removed;
  }
}

export class Agent {
  private _state: MutableAgentState;

  /* ── agent 拥有的东西。**就是数据本身**，没有包装类型、没有 store 中间层
        （2026-08-05 用户拍定）。操作它们的方法在各自的 `xxx/harness.ts` 里，
        都是纯函数：`registerTool(agent.tools, t)`、`addSkills(agent.skills, list)`。 ── */
  /** 工具池。「能用 / 禁用」是工具自己的状态（`tool.disabled`），不外挂。 */
  readonly tools: ToolMap = new ObservedMap<string, AgentTool>();
  /**
   * 收紧工作集的那一叠（2026-09-07，角色定义）：`AgentTools.restrict()` 往里压，卸载时摘。
   * **池与它分开**——池是「装了什么」，这里是「这一段露出什么」，角色卸掉之后池原样还在。
   * 三个读点（`state.tools` / `getTools()` / `resolveTool()`）都要过 `restriction()`，
   * 漏一个就是「菜单上没有但点得动」。
   */
  readonly toolRestrictions: ToolRestrictions = new ObservedList<ReadonlySet<string>>();
  /**
   * 内建能力**造好但尚未注册**的工具，按生命周期 owner 分四组。
   *
   * **Host-internal**：装配层（`createEcho`）拿它去 mount `echo:*` builtin Extension，
   * 由那条路经 `AgentTools.register` 注册。低层 `new Agent()` 的用户看到它是空注册状态——
   * 要工具就自己 `registerTool()`，或者走 `createEcho()`。
   * 不进 `AgentState`：它是装配期的一次性交接，不是运行态。
   */
  readonly builtinTools: BuiltinToolGroups;
  /** skill 池：装进来的全部。 */
  readonly skills: SkillMap = new Map();
  private readonly skillStore?: StorageDir;
  private readonly skillDir?: string;
  /** 后台活动的一整包（任务表 + 回调 + 闸）——传给 `startBackground(agent.background, spec)`。 */
  readonly background: AgentBackground;
  /**
   * 任务清单。**改它就会落盘**——`ObservedTaskMap` 把每一次 `set`/`delete`/`clear` 挂到
   * `schedulePersistTasks()` 上。此前只有那四个内核工具被包了一层，于是公开的
   * `createTasks()` / `updateTask()` 直接改 map 时要一直等到 `stop()` 才写回去，
   * 与「Task 变化由 Agent 自动持久化」这句话不符（2026-08-24 review 的第 1 条）。
   */
  readonly tasks: TaskMap = new ObservedMap<string, TaskItem>();
  private readonly listeners = new Set<AgentListener>();
  private seq = 0;

  /* 三条队列，消费时机各不相同：
     steering —— 人/hook 放，**内层轮末**消费：「顺便注意一下 X」，不打断，并入当前任务
     followUp —— 人/hook 放，**内层收尾后、同一次 run 内**：「这件做完接着做下一件」
     inbox    —— **环境**放（后台结束、定时到点、webhook），**回 idle 后开新的 run**：「外面发生了一件事」
     前两条是「同一个任务里的追加」，inbox 是「一个新任务的由头」。
     定时投递不单设队列——它就是「延时往 inbox 塞一条」，定时器归产品。 */
  /** steering / followUp 两条队列住在 RunIntakeGate 里：裁决与入队同一同步步。 */
  private readonly intake: RunIntakeGate;
  /** run admission：prompt / continue / Inbox / Dream 都经它取 permit；单 permit、前台高于 Dream。 */
  private readonly admission: StandaloneRunAdmission;
  /** `afterRun()` 登记、`finishRun()` 收尾时 drain 的那几件事。 */
  private readonly afterRunQueue: (() => Promise<void>)[] = [];
  /** 用户 run 从 enqueue 到 settle 之间：prompt() 的重入检查要看它（permit 落位之前 activeRun 还是空）。 */
  private userRunPending = false;
  /**
   * run 的终态：在 processEvents 应用 agent_end 那一刻锁存（**早于任何可能抛错的 listener / 持久化**），
   * callback 之后再抛，normalizer 复用它、不发第二个 agent_end。只在 executor 返回后才写会漏掉「agent_end 已应用、
   * listener 随后抛、executor 因此 reject」这条路（实测 ends === 2）。
   */
  private readonly terminalByRun = new Map<string, LoopResult>();
  /** 本 run 开始时 transcript 的长度：锁存终态时据此切出「本次新增的消息」。 */
  private runMessagesBefore = 0;
  private inboxTicketOutstanding = false;
  private dreamTicketOutstanding = false;
  /**
   * Inbox 账本裁决为 indeterminate 之后的**可见失败**（「进入可见 FAILED」）：
   * 账本已 seal，状态根处于无法裁决的状态——不再接新工作、不再消费 inbox，也不假装健康。
   * 只有重启（restore 重新裁决 marker）能解封，本进程不得自行重试。
   */
  private inboxFailure: Error | null = null;
  /** 正在让位（`watchHandoff` 收到请求之后）：被中止的 inbox run 不 ack，整批放回待接手的一方重投。 */
  private handingOff = false;
  /** 装配层的收摊已经开始（`quiesce()`）：不接新工作，相位与 lease 照旧，直到 `stop()`。 */
  private quiescing = false;
  /** 一次 `consumeInbox()` 从 reserve 到 ack 裁决的整段；让位排空要等它（run 结束之后还有一次 ack 写）。 */
  private inboxConsumeInFlight: Promise<void> | undefined;
  /** standalone 没有 catalog：model 换一次 revision +1，binding 固定到它。 */
  private catalogRevision = 0;
  /**
   * Inbox 账本：pending records、dedupe index、reservation ledger、batch-ack marker 的**唯一 owner**。
   * 装了持久 inbox 就是那一份；没装则是同一个类的纯内存模式——语义一致，只差写不写盘。
   */
  private readonly inbox: InboxStore;
  /**
   * Host-internal canonical writer（`attachObservationHost`，只有 `createAgent()` 会挂）：首次用到时从 WeakMap 解析，
   * 顺手把它的诊断接到本 Agent 的诊断通道。低层 `new Agent()` 没有它——那条路没有 journal，也没有观测面。
   */
  private observation: ObservationRuntime | undefined;
  private observationResolved = false;
  /** 循环与压缩的探针（`loop/observe.ts`、`compaction/observe.ts`），与 `observation` 同时解析；run 时交给循环。 */
  private loopProbes: LoopProbes | undefined;
  /** Agent 自身节点（队列、资源）的探针（`agent-observe.ts`），与 `observation` 同时解析。 */
  private agentProbe: AgentProbe | undefined;
  /**
   * 记忆后台两件事的门（提取没跑、整理每层判了什么）的探针：scope 只给「哪个 agent、哪段会话」，不挂 run——
   * 判的那一刻触发它的 run 可能已经封口，挂上去会被丢；事实里的 `triggeredBy` 链回那个 run（`memory/observe.ts`）。
   */
  private memoryActivity: CapabilityFactSink<MemoryFact> | undefined;

  /** 持久记忆的操作面：`agent.memory?.shouldDream()`。undefined = 本 agent 没有记忆。 */
  readonly memory?: AgentMemories;
  /** 定时任务的操作面：`agent.schedule?.start()`。undefined = 本 agent 没有闹钟。 */
  readonly schedule?: AgentSchedule;
  /** 接了外部调度系统时的观测出口（进程内那套用 `this.schedule` 自己的）。 */
  private readonly scheduleProbe?: ScheduleProbe;
  /** MCP 端口：`agent.mcp?.connectAll()`。undefined = 本 agent 没接 MCP。 */
  readonly mcp?: AgentMcpPort;
  /** 任务清单的落盘端口。不传 = 纯内存。 */
  readonly taskStore?: TaskStore;
  /** D3 的会话语义所有者。一个 Agent 实例 = 一段 session。 */
  private readonly sessionService?: SessionService;
  private readonly stateLock?: StateLock;
  private readonly clock: Clock;
  /** 见 `AgentOptions.preemptible`。 */
  private readonly preemptible: boolean;
  /** 见 `AgentOptions.takeover`。可让位的实例恒为 false。 */
  private readonly takeover: boolean;
  /** 见 `AgentOptions.safetyClassifier`。`null` = 没开。判拦计数跟着它，一个实例一份。 */
  private readonly safetyClassifier: SafetyClassifier | null;
  /**
   * 名字在免判名单上的一步，要不要照样过安全分类器（`permission/review-anyway.ts`）。要看文件系统，所以由装配层
   * （`createEcho`）接上；低层 `new Agent()` 没接 = 只看名单。
   */
  reviewAnyway?: (action: Readonly<{ toolName: string; params: unknown }>) => Promise<boolean>;
  /**
   * 要在下一轮开头停下的 run → 停下的理由（`AgentLoopConfig.halt` 取走即删）。安全分类器判拦到上限、又没人可问时
   * 由 `permissionStage` 记下（2026-11-16）。
   */
  private readonly safetyHalts = new Map<string, AgentError>();
  /** inbox 轮询的取消函数。非 undefined = 正在轮询（只有 running 才轮）。 */
  private inboxPollCancel?: () => void;
  /** 哪个产品（`AgentOptions.product`）。写进新建会话的 `SessionInfo.product`，也是 holder 与观测 scope 的那一半。 */
  private readonly product: string;
  /** 这一段挂的 agent 定义（角色）。新建会话时写进 `SessionInfo.agent`。 */
  private readonly agentRef: AgentRef;
  /** 经 `tool_search` 取过 schema 的延迟工具名（`ToolBase.deferred`）。按 agent 进程记；只有 `tool_search` 会写。 */
  private readonly loadedTools = new Set<string>();
  /** 本代 Agent 的进程内身份：写入格与 RunIntakeGate 共用同一个。 */
  private readonly agentInstanceId: string;
  /**
   * 状态根写入总闸与 lease lifecycle port（**Host-internal**）：由同包的 composition root 经
   * `attachStateHost()` 挂上，不进公共 `AgentOptions`。低层 `new Agent()` 没挂 = 不设闸。
   */
  private get gate(): import("./state/write-gate.ts").StateWriteGate | undefined {
    return stateHostOf(this)?.gate;
  }
  /**
   * 装配现场转过来的所有权账本。**`stop()` 是排空它的唯一触发点**——
   * provider 侧只撤 slot metadata，不许再 dispose 同一个值。低层 `new Agent()` 没挂 = 没有账本要排。
   */
  private get adoption(): import("./assembly/ledger.ts").AdoptionLedger | undefined {
    return stateHostOf(this)?.adoption;
  }
  /** install 之后启动失败：写入格已 revoke，本实例作废（不能清空复用）。 */
  private startFencedError: Error | null = null;
  /** 跨进程可确认的入站口：`deliver()` 是它的 fire-and-forget 便捷面。 */
  readonly ingress: DurableIngressPort;
  /**
   * **在飞的 durable write**（inbox 落盘、任务清单落盘）。`stop()` 要等它们 settle，
   * 否则释放 lease 之后还在写状态根。
   */
  private readonly pendingWrites = new Set<Promise<unknown>>();
  /**
   * 任务落盘的**写链尾**。`enqueueTaskWrite()` 一律串在它后面——**single writer**。
   *
   * 上一版是「标脏 → microtask 里写一次」，而 `tasksDirty = false` 排在 `await` **之前**：
   * 于是第二次改动能立刻排出第二笔并发写，慢 Store 下新快照先落、旧快照后落，
   * 旧的把新的盖掉（2026-08-24 review 的第 2 条，用「第一笔阻塞、第二笔立刻完成」的
   * Store 确定性复现过）。串行之后这个窗口不存在。
   */
  private taskWriteTail: Promise<void> = Promise.resolve();
  /** 同一拍里排着、还没开始写的那一笔。自动挂钩与工具路径**共用**它——各排各的就是双写。 */
  private taskPending?: Promise<TaskWriteOutcome>;
  /** 最近一笔落盘的**真实结局**（失败会 reject）。`flushTasks()` 在没有排队时等它。 */
  private taskLastWrite?: Promise<TaskWriteOutcome>;
  /** 恢复期与收摊之后**不许**自动落盘：前者会把刚读进来的东西原样写回，后者 store 已经关了。 */
  private taskPersistSuppressed = false;
  /**
   * 丢锁后**永久**封死任务写面（`watchLease` 的第 ① 步「停止一切持久化」）。
   *
   * 与 `taskPersistSuppressed` 分开是因为语义不同：那个是「这一段先别写」（会复位），
   * 这个是「这个 Agent 再也不许写」——租约归了别人，新 holder 可能已经在写同一份文件。
   */
  private persistSealed = false;
  /**
   * 正在落盘、还没入队的 `(source, ref)` → **那次投递的结果**。去重的另一半（见 `deliverDurable()`）。
   *
   * 存 promise 不是存 key：撞上在飞的那次时要**跟着它一起等**，成败一并继承。
   * 只存 key、命中就 return 的话，第二个调用方会提前拿到「已接受」，
   * 而首个落盘随后失败时盘上其实什么都没有。
   */

  /** `start()` 取到的租约。`stop()` 释放它；丢锁时它已经不作数。 */
  private lease?: Lease;
  /** 丢锁后置真：拒绝一切新工作。 */
  private leaseLostError: Error | null = null;
  /**
   * 生命周期状态。**只有带持久化装配的 Agent 才受它约束**——低层 `new Agent()`
   * 不取锁、不恢复，`phase` 恒为 `"new"`，行为与从前一致。
   *
   * `stopped` 是**终态**：`stop()` 之后不能再 start，也不能再接受工作。
   * 没有这条时实测过：旧 Agent `stop()`、另一个 holder 拿到锁之后，
   * 旧 Agent 仍能写进两条 session message——**单写者当场破**。
   */
  /**
   * 生命周期相位。相位名沿用既有词、不另造。O2d-2 新增两个：
   *   - `restored`：持有租约、durable 恢复做完了，但 timer / Dream / Inbox consumer **还没自己动**；
   *   - `pausing`：`pauseManagedWork()` 正在把受管工作 drain 干净（handoff 专用的接缝）。
   *
   *   new → starting → restored(deferred-start) → activate → running
   *                                     running → pausing → restored(paused) → resumeManagedWork → running
   *          restored / running → stopping → stopped
   *          restored / running ── 丢锁 ──→ lost
   */
  private phase: AgentLifecyclePhase = "new";
  /** `restored` 是怎么来的：两种 reason 各有各的消费者，调错必须 fail-loud。 */
  private restoredReason: RestoredReason | null = null;
  /**
   * **唯一的 lifecycle actor**：start / activate / pauseManagedWork / resumeManagedWork / stop 与丢锁善后
   * 全排在这一条链上。上一版只串行了中间三个，于是 `activate()` 卡在 catch-up 时 `stop()` 能插进来先
   * release Lease，随后 activation 接着起 timer、把已经停掉的 Agent 写回 running（实测）。
   */
  private lifecycleChain: Promise<unknown> = Promise.resolve();
  /**
   * lifecycle 入队票号。**in-flight 共享只在「自己仍是最后入队的那一个」时成立**——
   * 上一版只看 `startInFlight !== undefined`，于是 `start()`（卡在 acquire）→ `stop()` → `start()` 时
   * 第二次 start 复用了第一次的 promise，成功返回之后 stop 才把 Agent 停掉：调用方拿到一个
   * 「start 成功但已经 stopped」的 Agent（实测）。
   */
  private lifecycleSeq = 0;
  private lastQueuedTicket = 0;
  /** 在飞的 `start()` 用的是哪种 activation：并发调用参数不同必须 fail-loud，不能静默采用先到者。 */

  /** 进行中的 `start()`。并发调用共享它——那才叫幂等（见 `start()` 的注释）。 */
  private startInFlight?: { readonly ticket: number; readonly activation: "immediate" | "deferred"; readonly promise: Promise<void> };
  /** 进行中的 `stop()`。同上；另外 `stop()` 要靠 `startInFlight` 等启动收完再动手。 */
  private stopInFlight?: { readonly ticket: number; readonly promise: Promise<void> };
  /** `dispose()` 幂等的落点：第二次调用等第一次，不再跑一遍收摊。 */
  private disposeInFlight?: Promise<void>;
  public autoConsumeInbox: boolean;
  public autoDream: boolean;
  /** 正在跑的整理。**与 activeRun 分开**——它可被前台抢占，不占并发闸。 */
  private readonly disposables: readonly { dispose(): Promise<void> }[];
  private readonly finalDisposables: readonly { dispose(): Promise<void> }[];
  private activeRun?: ActiveRun;

  /* 闸与策略 */
  /**
   * 一次 reply 的迭代预算。**读的是 `policySlots` 的当前值**（2026-09-09）：产品给初值，
   * 扩展经 `AgentPolicies` registry 覆盖，卸载回到初值。
   */
  get maxIterations(): number {
    return this.policySlots.values.maxIterations;
  }
  public maxReplies: number;
  public timeoutMs?: number;
  public retryPolicy: RetryPolicy;
  public maxRetryDelayMs?: number;
  public compaction: CompactionOptions;
  /**
   * 压缩阶段表（按名）。**只经 `AgentCompaction` registry 写**（`extension/registries.ts`），内建的
   * `echo:compaction` 与产品 / 第三方的策略走同一条路；流水线每次跑之前从这里重取（热插拔在轮边界生效）。
   */
  readonly compactionStages: Map<string, CompactionStage> = new Map();
  /**
   * 上一次 usage 算出的校准比（真 token / 字符估）与当时 system prompt 加 prompt 消息的字符估。手动压缩发生在 run 之外、
   * 新 run 的首轮还没有 usage——这两处没有基准，裸字符估对中文会低 2–4 倍，就沿用这份。`reset()` 归 1。
   */
  private lastCalibration = 1;
  private lastPrefixEstimate = 0;
  /**
   * 上一次压缩压完仍在线上的那一刻（`CompactionFloor`，2026-11-13）：跨 run 记着，下一个 run 的自动压缩照它冷却——
   * 不记的话，不可压的部分过线时每条新消息的首轮都白压一次。transcript 清空或换掉时归 null。
   */
  private compactionFloor: CompactionFloor | null = null;
  /**
   * 记忆正文段，会话内冻结（`MemoryFreeze`）。压缩落地、transcript 清空或从盘上换掉时
   * 置回 null（`processEvents` 里），下一次组装重取。
   */
  private readonly memoryFreeze: MemoryFreeze = { text: null, files: null, shown: null };
  /**
   * messages 载体的段上一次装配出的消息（段名 → 那条消息）。文本没变就复用同一个对象：每个 run、每次分叉
   * （提取、fork、压缩）拿到的是同一条，前缀逐字相同；观测镜像按对象身份记编号，也只交一次值。
   */
  private readonly promptMessageCache = new Map<string, AgentMessage>();
  /** 大工具结果的外存目录（`AgentOptions.toolOutputStore`，不给就是进程内存）。 */
  private readonly toolOutputs: StorageDir;

  /* 可替换的决策点 */
  public convertToLlm: ConvertToLlm;
  public transformContext?: TransformContext;
  public streamFunction: StreamFn;
  public hooks: HookRuntime;
  /** permission ask 账本：只有 `answerPermission()` 与 loop 的 ask 路径碰它。 */
  private readonly permissions = new PermissionLedger();
  /**
   * 扩展可声明的那三项（权限策略、迭代预算、提问策略）的持有者。**Agent 用时现读**，
   * 不在构造期冻死——`AgentPolicies` registry 就是它的一层皮（`policies.ts`）。
   */
  readonly policySlots: AgentPolicySlots;
  /** 提问账本：只有 `answerQuestion()` 与 `ask_user` 工具碰它。 */
  private readonly questions = new QuestionLedger();
  /** 替界面调着的工具（`callTool`，2026-12-22）：收摊、让位、丢锁时逐个叫停并等它们收完。 */
  private readonly hostCalls = new Set<{ readonly abort: AbortController; readonly settled: Promise<void> }>();
  /** 可能改东西的宿主调用排在这条链上，一次一个。 */
  private hostCallTail: Promise<void> = Promise.resolve();
  /** 宿主调用共用的授权闸：同一时刻最多挂一个问。 */
  private readonly hostAskGate = createAskGate();
  /** 正在跑的那次 run 的 scope（模型绑定、runId）：工具里派子 agent 要复用父的绑定，从这里拿。run 之外为空。 */
  private activeScope?: AgentAdmissionExecuteScope;
  /**
   * 最近一次 run 的 scope。记忆的两条后台通道用它拿模型绑定——它们**不进 admission**,
   * 所以没有自己的 permit(与后台委派 `spawnSubagentBackground` 捕获 scope 同一个做法)。
   */
  private lastScope?: AgentAdmissionExecuteScope;
  /** 记忆的两条后台通道:提取与整理,各跑各的,都不与前台抢执行许可(memory/channel.ts 头注)。 */
  private readonly extractChannel = new MemoryChannel("extract", (d) => this.reportDiagnostic(d));
  private readonly dreamChannel = new MemoryChannel("dream", (d) => this.reportDiagnostic(d));
  /**
   * 这条 reply 里前台自己**改过**记忆没有（只读的 `view` 不算，2026-11-03）。**提取的重叠保护**：改过，这条 reply
   * 就不单独起提取——不然前台刚记完一条，提取回头看见"这轮有值得记的"，又写一条几乎一样的。
   */
  private memoryWrittenThisReply = false;
  /**
   * 前台那把记忆工具的「读到过的版本」账（2026-11-03 从工具内部提到这里）：提取从主对话分叉时克隆一份交给提取那把——
   * 上文里前台 view 过的，提取也算看过（参照物的 fork 同样克隆父的已读状态）。reset / 续会话清空：那段对话没了。
   */
  private readonly foregroundReads: MemoryReads = new Map();
  /**
   * 本进程里后台改记忆的一次只一个（2026-11-03，`oneBackgroundWriter`）：提取与整理各走各的通道、谁也不挡前台，
   * 但彼此会撞——同一次空闲里一个刚改完 user.md，另一个拿着旧版本覆写，就是一次 stale_read。排成一条，谁先来谁先跑。
   */
  private backgroundWriterTail: Promise<void> = Promise.resolve();
  /**
   * 提取的**游标**（2026-10-30）：transcript 里 `[0, extractCursor)` 已经被提取看过。
   * 下标是原始 transcript 的——压缩只改视图、不动 transcript，所以压缩后照样有效。
   * 这段**算看过**才推进（2026-11-12，见 `ExtractPass`）：跑完，或者没跑完但已写成至少一条；一条没写成就停了不推、下次重看，
   * 连续 `DEFAULT_EXTRACT_UNFINISHED_LIMIT` 次就放弃那段、照推；被中止不推。推的同时落一条 `memory_reviewed` 进会话（2026-11-03）。
   * `reset` 归零；续会话取盘上最后一条 `memory_reviewed`——没提取过的那截跨重启接着攒，进程被杀也不丢。
   */
  private extractCursor = 0;
  /**
   * 提取连续几次没看完那段（`ExtractPass` 的 `failed` 与 `partial`，2026-11-17 起部分完成也算）。到 `DEFAULT_EXTRACT_UNFINISHED_LIMIT`
   * 就放弃那段；推一次游标就归零。只在内存：重启归零，最坏是续会话后那段再重试这么多次。
   */
  private extractUnfinished = 0;
  /** 这一串没看完的提取一共写成了几条：放弃那段时据它记成「部分完成」（写过）还是「放弃」（一条没写成）。与上面同生同灭。 */
  private extractUnfinishedWritten = 0;
  /**
   * 内存 transcript 前面还有几条**已落盘、却不在内存里**的消息：`reset`（`/clear`）只清内存、不写会话，
   * 续会话时那些会一起回来。`memory_reviewed` 记的是落盘消息的下标 = 内存下标 + 这个数。续会话归零。
   */
  private persistedOffset = 0;
  /** transcript 被清空或换掉的代数：在飞的提取认出自己看的是旧的那份，就不推游标（推了会对不上新的下标）。 */
  private extractEpoch = 0;
  /** 当前 run 的稳定身份；permission ask 与事件关联引用它。 */
  private currentRunId: string | null = null;
  /**
   * 事件流里此刻还开着的层（reply / turn / attempt）：只从事件归约，不另写。
   * 用途只有一个——循环违约抛出、终态还没发时，`normalizeAdmittedCallbackFailure` 据此把开着的层按序收掉，不缺一拍也不多补。
   */
  private openLayers: { replyId: string | null; turnId: string | null; attempt: number | null } = { replyId: null, turnId: null, attempt: null };
  public getApiKey?: AgentOptions["getApiKey"];
  /**
   * system prompt 的两张表：段（按名）与变量（按名）。**只经 `AgentPrompt` registry 写**
   * （`extension/registries.ts`），内建的 `echo:*` 与产品的 extension 走同一条路；
   * `assemblePrompt()` 每次 run 读一次。Agent 自己一行都不往里塞。
   */
  readonly promptSections: Map<string, PromptSection> = new Map();
  readonly promptVariables: Map<string, PromptVariable> = new Map();

  constructor(opts: AgentOptions) {
    this._state = {
      model: opts.model,
      tools: [],
      thinkingLevel: opts.thinkingLevel ?? "off",
      messages: [],
      status: "idle",
      startedAt: null,
      iteration: 0,
      streamingMessage: undefined,
      pendingToolCalls: new Set(),
      retryCount: 0,
      compaction: EMPTY_COMPACTION,
      contextTokens: null,
      lastError: null,
      usage: { inputTokens: 0, outputTokens: 0 },
      lastSeq: -1,
      sessionId: opts.sessionId ?? null,
      workspace: opts.workspace ?? "/",
      activeSkills: [],
      mcp: [],
      tasks: EMPTY_TASK_SNAPSHOT,
    };
    this.autoConsumeInbox = opts.autoConsumeInbox ?? false;
    this.autoDream = opts.autoDream ?? false;
    this.disposables = opts.disposables ?? [];
    this.finalDisposables = opts.finalDisposables ?? [];
    this.taskStore = opts.taskStore;
    this.toolOutputs = opts.toolOutputStore ?? new InMemoryDir();

    // **回调逐个显式给,不打包**（2026-08-05 拆掉 HarnessHost 之后的形态；
    // 全局约定：优先显式依赖注入,不用全局 holder）。
    const onChanged = (c: ResourceChange): void => {
      // 后台任务的增删链回起它的那次工具调用（因果，2026-12-02）：任务表里现成的 startedBy，一次 Map 查找
      const startedBy = c.kind === BACKGROUND_KIND ? (this.background.tasks.get(c.name)?.startedBy ?? undefined) : undefined;
      probeAgent(this.agentProbeNow(), { kind: "resource_changed", change: c, ...(startedBy === undefined ? {} : { startedBy }) });
      this.emitDetached({ type: "resource_changed", ...c });
    };
    const report = (d: Diagnostic): void => void this.reportDiagnostic(d);
    const deliver = (m: AgentMessage): void => this.deliver(m);

    this.background = {
      tasks: new Map(),
      onChanged,
      deliver,
      report,
      // 任务记下起它的 run：`abort()` 停整个任务时一起停（`killBackgroundOfRun`）
      currentRunId: () => this.admittedRunId(),
      ...(opts.backgroundLimits !== undefined ? { limits: opts.backgroundLimits } : {}),
    };


    // 初始数据直接进集合。**都是数据,不是实现**。
    if (opts.tools !== undefined) registerTools(this.tools, opts.tools);
    if (opts.skills !== undefined) addSkills(this.skills, opts.skills);
    this.skillStore = opts.skillStore;
    this.skillDir = opts.skillDir;
    if (opts.tasks !== undefined) createTasks(this.tasks, opts.tasks);

    // **Task 与 Skill 是 Agent 自己的能力，不是产品层的挂件**（2026-08-23 用户拍板）。
    // 此前它们的工具只有 `echo-coding` 注册，于是默认装配出来的 agent
    // 工具面只有 memory + schedule 四件，「由 Agent 创建 Task / 激活 Skill」
    // 根本走不通。现在与 memory / schedule 同一个模式：能力在，工具就在。
    //
    // 两者的装法不同，理由不同：
    //   · **task 恒装**——`this.tasks` 总是存在，没有「能力不在」这个状态；
    //   · **skill 池非空才装**——空可选集的工具每轮白占 token，严格 provider 还会拒收
    //     （v1 的教训，`skill/tools.ts` 的注释里记着）。构造之后才 `addSkills` 的用法
    //     仍由装配方自己注册，`echo-coding` 走的就是那条。
    // **改完就落盘，不等到 stop()。** 此前 `saveTasks` 只在 `dispose()` 里调一次：
    // 模型 `TaskCreate` 拿到「已建 1 条任务」的成功回执之后进程崩掉，那条任务就没了——
    // 工具说成功、盘上没有，是最坏的一种谎。resident 测试此前用干净 stop 掩盖了这个缺口。
    // 任何人改 `tasks`（工具、公开的 `createTasks()`、甚至直接 `map.set`）都会落盘
    // 现算视图的权威是这几个集合：接在集合上，不接在调用点——改它们的入口（扩展注册、角色收紧、
    // 热部署卸载、任务工具……）散在各处，接调用点必然漏。构造期的初始数据在这之前装，不通知。
    (this.tools as ObservedMap<string, AgentTool>).onChange = (): void => this.noteViewChanged("tools");
    (this.toolRestrictions as ObservedList<ReadonlySet<string>>).onChange = (): void => this.noteViewChanged("tools");
    (this.tasks as ObservedMap<string, TaskItem>).onChange = (): void => {
      this.noteViewChanged("tasks");
      // **取消也要说出来。** 工具路径有回执可以承载这件事，这条路径（公开的 `createTasks()`
      // 之类直接改 map）没有返回值——上一版只 `.catch()`，而 `"cancelled"` 是**正常返回值
      // 不是异常**，于是「改动进了内存、盘上什么都没有」是完全静默的。
      // 这正是「绝不静默降级」要拦的那种：调用方以为存下了。
      void this.schedulePersistTasks().then(
        (outcome) => {
          if (outcome !== "cancelled") return;
          this.reportDiagnostic({
            code: "tasks_persist_skipped",
            message:
              "任务清单的改动没有落盘：本 agent 没有持有状态根的单写者租约" +
              "（还没 start()，或者租约已经丢失）。改动只在当前进程内有效，重启会丢失",
          });
        },
        (e: unknown) => this.reportDiagnostic({ code: "tasks_persist_failed", message: errText(e) }),
      );
    };
    // **造在这里，注册不在这里**（2026-08-31 用户拍板：「用构造函数在 core 构造，
    // 但机制必须同一份，都要走 extension」）。工具连同持久化 / 租约包装都在构造期造好，
    // 交给 `builtinTools`；由装配层经 `echo:*` builtin Extension 走 `AgentTools.register` 注册。
    // 低层 `new Agent()` 因此**工具面为空**——那正是「两个使用高度」的低那一头：自己给端口、自己注册。
    const taskTools = makeTaskTools(this.tasks).map((t) => this.persistingTaskTool(t));
    const skillDeps = {
      skills: this.skills,
      hasTool: (n: string) => this.tools.has(n),
      // 只替主循环判：子 agent 点它时看不到主对话，照给全文
      inConversation: (skill: { name: string; body: string }, runId: string) =>
        runId === this.activeScope?.runId &&
        visibleSkills(this._state.messages, this._state.compaction).some((s) => s.name === skill.name && s.body === skill.body),
    };
    const skillTools =
      this.skillStore !== undefined
        ? // 有持久化端口 = 支持创建 → 两件都装，create 套单写者租约门（同 Task 工具的形状）
          makeSkillTools({ ...skillDeps, onCreate: (name) => this.saveSkill(name) }).map((t) => this.guardedSkillCreate(t))
        : this.skills.size > 0
          ? makeSkillTools(skillDeps)
          : []; // 池空 = 能力在、零工具（skill 池是 Agent 恒有的），所以是空数组不是 undefined

    // `undefined` = **这个能力不在**（与「在但零工具」的空数组是两件事，见 `builtinEntries()`）：
    // `withoutMemory` 装出来的 agent 不该在能力清单里出现 `echo:memory`——那是报告一个不存在的能力。
    let memoryTools: readonly AgentTool[] | undefined;
    let scheduleTools: readonly AgentTool[] | undefined;
    this.memory = opts.memory;
    if (this.memory !== undefined) {
      this.memory.report = report;
      // 无特权通道：与第三方扩展同一条注册路（见 `extension/builtin.ts`）。
      // 前台这把**只有改了东西才置重叠保护的标志**（2026-11-03 用户报：读记忆被当成写，那一轮的提取被跳过）——
      // 此前看的是「memory 工具成功结束」事件，`view` 也算。判法与 `runExtract` 数写入条数同一条：非 view 且没报错
      const foreground = memoryTool(this.memory, { reads: this.foregroundReads });
      const markWritten = (): void => {
        this.memoryWrittenThisReply = true;
      };
      memoryTools = [
        {
          ...foreground,
          async execute(params, ctx) {
            const r = await foreground.execute(params, ctx);
            if (params.command !== "view" && r.isError !== true) markWritten();
            return r;
          },
        },
      ];
      // **轮次门的唯一进料口**。没有这一行时 `turnsSinceDream` 恒为 0，
      // `minTurnsSinceLast` 这道门永远不满足，而且**静默**——看起来配了，实际从没起过作用。
      // 装配方「记得订阅」不是契约，装了记忆就该自动接上。
      this.subscribe(memoryObserver(this.memory));
      // **提取挂在 reply 收尾**(2026-09-07):reply 是"agent 对一条输入的完整回应",
      // 是"这轮有结论了"的自然边界。不按 turn——那会在工具执行到一半时插进来,提出来的是半截。
      this.subscribe((event) => {
        if (event.type === "reply_end") this.enqueueExtract();
      });
    }
    if (opts.schedule !== undefined && opts.schedulePort !== undefined) throw new Error("schedule 与 schedulePort 只能给一个：两边都触发，同一条提醒会响两次");
    this.schedule = opts.schedule;
    const scheduleToolOptions = {
      ...(opts.scheduleTimeZone === undefined ? {} : { timeZone: opts.scheduleTimeZone }),
      ...(opts.scheduleFields === undefined ? {} : { fields: opts.scheduleFields }),
      ...(opts.scheduleCallFields === undefined ? {} : { callFields: opts.scheduleCallFields }),
    };
    if (opts.schedulePort === undefined && Object.keys(opts.scheduleCallFields ?? {}).length > 0) {
      throw new Error("scheduleCallFields 要接外部调度系统才能用：它的值只交给外部，进程内那套没有人收。跟着任务存的参数写在 scheduleFields 里");
    }
    if (opts.schedulePort !== undefined) {
      this.scheduleProbe = createScheduleProbe(opts.clock ?? systemClock);
      scheduleTools = makeScheduleTools(externalSchedule(opts.schedulePort, { sessionId: () => this._state.sessionId, probe: this.scheduleProbe }), scheduleToolOptions);
    }
    if (this.schedule !== undefined) {
      // 触发 = 投递进 inbox，不是执行。
      // **接的是有确认语义的那条**：schedule 要等 inbox 真的接受了才敢记 fired
      // （删一次性任务 / 刷 lastFiredAt），否则落盘失败时两边都不剩那个事实。
      this.schedule.deliver = (m: AgentMessage): Promise<string> => this.deliverForSchedule(m);
      this.schedule.report = report;
      scheduleTools = makeScheduleTools(inProcessSchedule(this.schedule), scheduleToolOptions);
    }
    // 每组带上它自己的 prompt 段（谁拥有工具，谁拥有讲它怎么用的段）：
    //   · skills：两段（格式归 skill/compose.ts）——规则段进 system；目录段是 `carrier: "messages"`，不进 system
    //     （目录里的描述是各个 SKILL.md 的作者写的）。池增删只换目录那条消息，system 不变；激活两段都不动。
    //     门控按真实状态：skill_activate 不在工具面，两段都不出（否则是教模型用它没有的工具）。
    //   · memory：两段（格式归 memory/compose.ts）——规则段进 system；正文段是 `carrier: "messages"`，不进 system。
    //   · tasks / scheduler：不出段——description 已经装下契约。
    const skillsSections: PromptSection[] = [
      { name: "skills", order: PROMPT_ORDER.skills, render: () => (this.tools.has("skill_activate") ? renderSkillRules(this.skills) : "") },
      {
        name: "skills-catalog",
        order: PROMPT_ORDER.skills,
        carrier: "messages",
        render: () => (this.tools.has("skill_activate") ? renderSkillCatalog(this.skills) : ""),
      },
    ];
    // 三项的初值在这里定形（验形与从前同一套函数），之后由 `AgentPolicies` 声明覆盖
    const initialPolicies: AgentPolicyValues = {
      permission: validatePermissionPolicy(opts.permission),
      maxIterations: opts.maxIterations ?? DEFAULT_MAX_ITERATIONS,
      questions: validateQuestionPolicy(opts.questions),
    };
    this.policySlots = new AgentPolicySlots(initialPolicies, {
      permission: (p) => validatePermissionPolicy(p),
      questions: (q) => validateQuestionPolicy(q),
    });

    this.builtinTools = {
      tasks: { tools: taskTools },
      skills: { tools: skillTools, sections: skillsSections },
      // 内建三个模块与工具、段同一组：整组一起装、一起撤，与第三方模块走同一条 `AgentMemory.module()`。
      // 传了自定义 `memories` = 完全接管，那时 `builtinModules` 为 false、这里一个模块都不给。
      memory:
        memoryTools === undefined || this.memory === undefined
          ? undefined
          : {
              tools: memoryTools,
              sections: memoryPromptSections(this.memory, this.memoryFreeze),
              modules: this.memory.builtinModules ? [agentMemory, userMemory, notesMemory] : [],
            },
      scheduler: scheduleTools === undefined ? undefined : { tools: scheduleTools },
      // 渐进式披露的入口，恒装：延迟工具是标记、随时可能被 extension / MCP 注册进来；
      // 池里没有待取的延迟工具时它自己不上菜单（`visibleTools`），不多占一格
      toolSearch: { tools: [makeToolSearchTool({ tools: this.tools, loaded: this.loadedTools })] },
      // 大工具结果的读回 `tool_output_read`（2026-11-02），恒装、常驻菜单：外存一直开着，读回不能跟着别的开关消失；
      // 常驻而不延迟，菜单不随它变、缓存不断（多约 150 token）
      toolOutput: {
        tools: [makeToolOutputReadTool({ read: (file) => this.toolOutputs.read(file), transcript: () => this._state.messages })],
      },
      // 提问 `ask_user`（2026-09-05）。**没有人能答就不装**（2026-09-09 用户拍板）：
      // 与「能力不在就不出条目」同一口径（memory / scheduler 早就这么做）。此前它无条件上菜单，
      // 于是 Docker 里跑评测的模型看得见一件必然失败的工具，白花一轮去问一个不存在的人。
      // 判据只看策略声明的 `responder`：装配期还没有任何 `subscribeLifecycle()` 订阅者，
      // 「声明了 host 却没人订阅」那一档由调用时的 `askQuestion()` 兜住，如实回话。
      // **已知边界**：extension 在 mount 期把 `questions` 声明成 host，不会把这件工具补回来——
      // 那样的 extension 自己就是壳，自己注册一件提问工具即可。
      askUser:
        initialPolicies.questions.responder === "host"
          ? { tools: [makeAskUserTool({ ask: (input, signal) => this.askQuestion(input, signal) })] }
          : undefined,
      // 模型触发的热部署 `extension_reload`（2026-09-14）：**由装配层补**（`builtinEntriesFor` 的第二个参数）——
      // Agent 自己没有扩展目录可扫，这里恒 undefined；低层 `mountBuiltinTools()` 路径因此没有这件工具（能力不在就不出条目）
      reload: undefined,
      // 委派 `subagent`（2026-09-06）：常驻；子 agent 的 prompt / system / 工具集由模型在调用时决定，
      // 机制是 `runSubagent`（与 Dream 同一段隔离循环）。fresh / fork 两种模式与回执工具见 `subagent/tool.ts`（2026-09-14）
      subagent: {
        tools: [
          makeSubagentTool({
            availableTools: () => this.delegableTools().map((t) => t.name),
            runForeground: (spec, ctx) => this.spawnSubagentForeground(spec, ctx),
            runBackground: (spec, label, startedBy) => this.spawnSubagentBackground(spec, label, startedBy),
          }),
        ],
      },
      // 压缩阶梯 + transcript_read + 习惯段：与 memory 同款——`builtin: false` 就是「这组不在」，
      // 流水线与 registry 仍在，等别的扩展注册阶段。`transcript_read` 读的是活的 transcript。
      compaction: opts.compaction?.builtin === false ? undefined : defaultCompactionPack(opts.compaction ?? {}, () => this._state.messages),
    };
    this.maxReplies = opts.maxReplies ?? DEFAULT_MAX_REPLIES;
    this.timeoutMs = opts.timeoutMs;
    this.retryPolicy = opts.retryPolicy ?? DEFAULT_RETRY_POLICY;
    this.maxRetryDelayMs = opts.maxRetryDelayMs;
    this.compaction = opts.compaction ?? {};
    this.convertToLlm = opts.convertToLlm ?? defaultConvertToLlm;
    this.transformContext = opts.transformContext;
    this.streamFunction = opts.streamFunction;
    this.hooks = opts.hooks ?? new HookRuntime();
    this.getApiKey = opts.getApiKey;
    // **放在最后**：attach 可能触发 report → hookContext() → this.hooks，
    // 而 hooks 是上面几行才赋的值（实测踩到：放在前面直接 TypeError）。
    this.mcp = opts.mcp;
    this.mcp?.attach({ tools: this.tools, onChanged, deliver, report });

    this.sessionService = opts.sessionService;
    this.sessionService?.attachDiagnostics((d) => this.reportDiagnostic(d));
    this.clock = opts.clock ?? systemClock;
    this.preemptible = opts.preemptible === true;
    this.takeover = opts.takeover === true && !this.preemptible;
    this.safetyClassifier = opts.safetyClassifier === undefined ? null : createSafetyClassifier(opts.safetyClassifier);
    this.stateLock = opts.stateLock;
    this.product = opts.product ?? "default";
    this.agentRef = opts.agent ?? DEFAULT_AGENT_REF;
    this.agentInstanceId = `${this.product}@${crypto.randomUUID()}`;
    this.intake = new RunIntakeGate(this.agentInstanceId);
    normalizeModelSnapshot(opts.model); // 装备期就验：binding 在 admission 时冻结 model，不能等到那时才发现它不是 JSON-like
    this.admission = new StandaloneRunAdmission({
      binding: (input) => this.modelBinding(input),
      normalizeFailure: (input) => this.normalizeAdmittedCallbackFailure(input),
      assertReserved: (id, ids) => this.inbox.assertReserved(id, ids),
      // run.accepted / run.closed 的唯一 emission owner 是 admission。accepted 只预留不等、永不拒 run；closed 有界等 COMMIT
      observe: {
        accepted: (input) => this.observeRunAccepted(input),
        closed: (input) => this.observeRunClosed(input),
      },
    });
    this.inbox = opts.inboxStore ?? new InboxStore(null);
    this.inbox.attachDiagnostics((d) => this.reportDiagnostic(d));
    // 公开面走严格闸（受生命周期管的 Agent 只有 running 才开放）；schedule 补跑走 internal（见 deliverForSchedule）
    this.ingress = { deliverDurable: (request) => this.acceptInboxRecord(request, { internal: false }) };
  }

  /* ───────────── 读面 ───────────── */

  /**
   * 运行时状态快照。`activeSkills` 是**读取时从对话算出来的派生视图**，state 里不存第二份（与 `isStreaming` 同款）。
   */
  /**
   * 当前有效的工作集收紧（`toolRestrictions` 的交集）。一条都没有 = `undefined` = 不收紧。
   * **每次现算**，不缓存——角色可以在 agent 边界装卸，缓存就是又一份会漂的真相。
   */
  private restriction(): ReadonlySet<string> | undefined {
    return effectiveRestriction(this.toolRestrictions);
  }

  get state(): Readonly<AgentState> {
    return {
      ...this._state,
      tools: activeTools(this.tools, this.restriction()),
      activeSkills: visibleSkills(this._state.messages, this._state.compaction).map((s) => ({ name: s.name, activatedAt: s.at })),
      mcp: this.mcp?.list() ?? [],
      tasks: taskSnapshot(this.tasks),
    };
  }
  get messages(): readonly AgentMessage[] {
    return this._state.messages;
  }
  get status(): AgentStatus {
    return this._state.status;
  }
  /** 派生，不单独存。 */
  get isStreaming(): boolean {
    return this._state.status !== "idle";
  }
  get sessionId(): string | null {
    return this._state.sessionId;
  }
  get signal(): AbortSignal | undefined {
    return this.activeRun?.abortController.signal;
  }

  /**
   * 现在起一轮新 run 会不会被拒。**壳子（TUI / Runner / UI）预判「能不能提交」只能读它。**
   *
   * 与 `prompt()` 同一份判据（`refuseWorkReason()`），不是另写一份近似条件——所以不会漂。
   * 从外面拼不出等价物：五组条件里 `inboxTicketOutstanding` / `inboxFailure` / `leaseLostError` /
   * `phase` 一个都不在公共面上，而 `status` 覆盖不到 Inbox 的 ack 窗口（`closeRun()` 已经把它置回
   * `"idle"`，`ackBatch()` 的裁决还没出来）。
   *
   * **它是即时快照，不是承诺**：读完之后 Agent 可能因为别的 run 落位而变忙。同一个同步段里
   * 「读它 → 调 `prompt()`」是可靠的（中间没有 await，别的 JS 跑不进来）；跨 await 就要重读。
   */
  get acceptsWork(): boolean {
    return this.refuseWorkReason() === null;
  }

  /** 见 `AgentRuntime.hasPendingWork`。 */
  get hasPendingWork(): boolean {
    if (this.activeRun !== undefined || this._state.status !== "idle" || this.inboxConsumeInFlight !== undefined) return true;
    for (const t of this.background.tasks.values()) if (t.kind === "subagent" && t.status === "running") return true;
    if (this.hostCalls.size > 0) return true; // 替界面调着的工具（2026-12-22）
    // 记忆提取在跑或排着（2026-11-17）：它看的是这段对话，收摊前不等它，这段就可能没提取过。整理不算——它推迟到下次不丢东西
    if (this.extractChannel.busy) return true;
    // 投进 inbox 的消息只有在会被自动消费时才算：自动消费停了（失败、让位），等它也等不到
    return this.autoConsumeInbox && (this.pendingWrites.size > 0 || this.inbox.pendingCount > 0);
  }

  /**
   * 订阅 LifecycleEvent 实时通道：与 hook 走同一个 emission point、同一顺序，但只观察、不参与折叠。
   * 壳用它收 `permissionRequest`，再单独调 `answerPermission()`。
   */
  subscribeLifecycle(listener: LifecycleEventListener): () => void {
    const off = this.hooks.subscribe(listener);
    this.syncAvailability(); // 有没有订阅者是 acceptsWork 的判据之一
    return () => {
      off();
      this.syncAvailability();
    };
  }

  /**
   * 壳回答一次 ask。accepted / stale / closed 都是正常结果、都 fulfill；
   * 只有 JS 边界的坏 shape 才以 TypeError reject。Extension/Tool 拿不到这个入口。
   */
  async answerPermission(input: PermissionAnswer): Promise<PermissionAnswerResult> {
    if (
      typeof input !== "object" ||
      input === null ||
      typeof input.permissionId !== "string" ||
      input.permissionId === "" ||
      (input.decision !== "allow" && input.decision !== "deny") ||
      (input.reason !== undefined && typeof input.reason !== "string")
    ) {
      throw new TypeError("answerPermission：需要 { permissionId: string, decision: \"allow\" | \"deny\", reason?: string }");
    }
    return this.permissions.answer(input);
  }

  /** Inspector 用：还在等人的 ask。 */
  get pendingPermissions(): readonly import("./permission/types.ts").PermissionAsk[] {
    return this.permissions.pending;
  }

  /**
   * 壳回答一次提问（模型调了 `ask_user`）。accepted / stale / closed 都是正常结果、都 fulfill；
   * 只有 JS 边界的坏 shape 才以 TypeError reject。**至少给一样**：选项或文字——空回答不是回答。
   */
  async answerQuestion(input: QuestionAnswer): Promise<QuestionAnswerResult> {
    if (
      typeof input !== "object" ||
      input === null ||
      typeof input.questionId !== "string" ||
      input.questionId === "" ||
      !Array.isArray(input.selected) ||
      !input.selected.every((s) => typeof s === "string" && s !== "") ||
      (input.text !== undefined && typeof input.text !== "string") ||
      (input.selected.length === 0 && (input.text === undefined || input.text.trim() === ""))
    ) {
      throw new TypeError("answerQuestion：需要 { questionId: string, selected: string[], text?: string }，且选项与文字至少给一样");
    }
    // 文字在这道 JS 边界上归一：去首尾空白，空的不带——账本与工具都不再各判一次
    const text = input.text?.trim();
    return this.questions.answer({ questionId: input.questionId, selected: input.selected, ...(text !== undefined && text !== "" ? { text } : {}) });
  }

  /** 壳子重挂时补摆：还在等人的提问。 */
  get pendingQuestions(): readonly QuestionAsk[] {
    return this.questions.pending;
  }

  /**
   * `ask_user` 的落点。策略说没人（`responder:"none"`），或声明了宿主却没人订阅 lifecycle，都当场回 no-responder——
   * 不生成 ask、不等人（与权限那边「诚实缺席」同一口径）。有人就登记、发 `question` 事件、等结算；
   * 没等到（超时 / 中止 / 收摊）再发 `questionCancelled`，壳子据此撤掉屏幕上的问题。
   */
  private async askQuestion(input: Omit<QuestionAsk, "questionId">, signal: AbortSignal | undefined): Promise<QuestionSettlement> {
    const policy = this.policySlots.values.questions;
    // 与权限那边同一口径：等人不超时（null）却没人订阅 → 不开 ask；有超时的可以开着等到点
    if (policy.responder === "none" || (policy.askTimeoutMs === null && !this.hooks.hasSubscribers())) {
      return { kind: "unanswered", reason: "no-responder" };
    }
    const handle = this.questions.openAsk(input, { timeoutMs: policy.askTimeoutMs ?? null, signal: signal ?? this.signal ?? new AbortController().signal });
    // 进 ask 那一刻 run 已在中止 / Agent 已收摊：句柄是预结算的、没登记过——不发事件，壳子不该摆出一个从没 pending 过的问题
    if (!this.questions.isOpen(handle.questionId)) return handle.settled;
    await this.hooks.notify({ type: "question", ...handle.ask }, this.hookContext());
    const settlement = await handle.settled;
    if (settlement.kind === "answered") {
      await this.hooks.notify({ type: "questionAnswered", questionId: handle.questionId, toolCallId: handle.ask.toolCallId }, this.hookContext());
    } else if (settlement.reason !== "no-responder") {
      await this.hooks.notify(
        { type: "questionCancelled", questionId: handle.questionId, toolCallId: handle.ask.toolCallId, reason: settlement.reason },
        this.hookContext(),
      );
    }
    return settlement;
  }

  subscribe(listener: AgentListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /* ───────── 装备面：setter 一律先守 idle ─────────
     跑的中途换装备 = 上下文与工具面撕裂，所以这不是洁癖。 */

  get model(): Model {
    return this._state.model;
  }
  set model(value: Model) {
    this.assertIdle("model");
    try {
      normalizeModelSnapshot(value); // fail-loud 在这里：admission 时冻结 binding 不能再抛
    } catch (e) {
      this.noteRequestRefused("equip", "bad_model", errText(e), { field: "model" });
      throw e;
    }
    const from = this._state.model;
    this.emitDetached({ type: "equipment_changed", field: "model", model: value });
    this.catalogRevision += 1;
    probeAgent(this.agentProbeNow(), { kind: "equipment_changed", field: "model", from: `${from.provider}/${from.id}`, to: `${value.provider}/${value.id}` });
  }

  get thinkingLevel(): ThinkingLevel {
    return this._state.thinkingLevel;
  }
  set thinkingLevel(value: ThinkingLevel) {
    this.assertIdle("thinkingLevel");
    const from = this._state.thinkingLevel;
    this.emitDetached({ type: "equipment_changed", field: "thinkingLevel", thinkingLevel: value });
    probeAgent(this.agentProbeNow(), { kind: "equipment_changed", field: "thinkingLevel", from, to: value });
  }

  private assertIdle(what: string): void {
    // 已经 enqueue、还没拿到 permit 的 run 也算「正在运行」：permit 在微任务里落位，prompt() 返回那一刻 activeRun 还是空
    if (this.activeRun !== undefined || this.userRunPending || this.inboxTicketOutstanding) {
      const text = `Agent 正在运行，不能更换 ${what}；请先 abort 或等待完成`;
      // 受理的拒绝：清 transcript 是 reset，其余是换装备（哪一项记在 field）
      if (what === "transcript") this.noteRequestRefused("reset", "busy", text);
      else this.noteRequestRefused("equip", "busy", text, { field: what });
      throw new Error(text);
    }
  }

  /* ───────────── 命令面 ───────────── */

  /**
   * 开一轮新任务。重入直接 throw；「一次只跑一个」由 admission 的单 permit 保证，
   * 这里的重入检查只是给调用方一个即时的答复。
   */
  async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageBlock[]): Promise<AgentRunResult> {
    // 同步段：拒绝新工作的检查全在 enqueue 之前，之间不许有 await——让出微任务，两个并发 prompt 就都穿过去了（实测踩到过）。
    // 重入那条以前在这里单独写一遍，现在并进 `refuseWorkReason()`（顺序不变，报文不变）：
    // 判据只有一份，外面的 `acceptsWork` 才可能与它永远一致。
    this.assertAcceptsWork("prompt");
    return this.runPromptMessages(normalizePrompt(input, images).map(withInputId));
  }

  /** 从现有 transcript 续跑：末条是 user / toolResult 才有得续。 */
  async continue(): Promise<AgentRunResult> {
    // 每种拒绝都先记一条受理的拒绝（`AGENT_REQUEST`），再把那句话抛给调用方
    const refuse = (reason: RequestRefusalReason, text: string): never => {
      this.noteRequestRefused("continue", reason, text);
      throw new Error(text);
    };
    if (this.activeRun !== undefined || this.userRunPending) refuse("busy", "Agent 正在处理；等它跑完再 continue");
    const last = this._state.messages[this._state.messages.length - 1];
    if (last === undefined) refuse("transcript_empty", "没有可续跑的消息");
    if (last!.role === "assistant") {
      // steer / followUp 只在 run 里 accepted（RunIntakeGate），idle 时两条队列必空——
      // 上一版「末条是 assistant 就捞队列当新一轮」这条路已不存在。
      refuse("ends_with_assistant", "末条是 assistant，无从续跑；要接着说请用 prompt()");
    }
    this.assertAcceptsWork("continue");
    return this.runContinuation();
  }

  /**
   * 跑的中途插话：只进**当前活动 turn**，轮末并入。裁决与入队在 RunIntakeGate 同一同步步里
   * 完成——方法是 async 只为了与 EchoRuntime 同形，返回前没有 await。没有活动 turn 返回
   * `rejected(no-active-turn)`：不抛、不入队等下一个 run。
   *
   * **它是改方向**（2026-11-05）：收下的那一刻，本 turn 还没启动的工具不再启动（各记一条「没执行」），
   * 等授权的问一并撤掉；已经在跑的照常跑完，然后带着这句话开下一轮。只是补充、不想打断的用 `followUp()`。
   */
  async steer(message: AgentMessage | string): Promise<SteerResult> {
    const result = this.intake.steer(withInputId(typeof message === "string" ? userMessage(message, "steer") : message));
    if (result.kind === "accepted") {
      if (result.inputId !== undefined) {
        probeAgent(this.agentProbeNow(), { kind: "input_accepted", inputId: result.inputId, channel: "steer", runId: result.runId, turnId: result.turnId });
      }
      probeAgent(this.agentProbeNow(), { kind: "queue_updated", queue: "steering", size: this.intake.steeringSize });
      this.emitDetached({ type: "queue_update", queue: "steering", size: this.intake.steeringSize });
    } else this.noteIntakeRefused("steer", result.reason);
    return result;
  }

  /**
   * steer / followUp 被 intake 拒（今天已是封闭码）：换成受理那道门的原因记一条，原码进 note。
   * `stale-agent` / `agent-not-active` / `runtime-failed` 在类型里声明了、今天没有产生方，归到 not_running。
   */
  private noteIntakeRefused(method: "steer" | "followUp", code: Extract<SteerResult | FollowUpResult, { kind: "rejected" }>["reason"]): void {
    const reason: RequestRefusalReason =
      code === "runtime-disposed" ? "stopped" : code === "reconfiguring" ? "reconfiguring" : code === "no-active-turn" ? "no_active_turn" : code === "no-active-run" ? "no_active_run" : "not_running";
    this.noteRequestRefused(method, reason, code);
  }

  /**
   * 这件做完接着做下一件：只进**当前 run**。没有 run 返回 `rejected(no-active-run)`，
   * 不退化成 prompt()。不打断正在做的（要改方向用 `steer()`）。
   */
  async followUp(message: AgentMessage | string): Promise<FollowUpResult> {
    const result = this.intake.followUp(withInputId(typeof message === "string" ? userMessage(message, "human") : message));
    if (result.kind === "accepted") {
      if (result.inputId !== undefined) {
        probeAgent(this.agentProbeNow(), { kind: "input_accepted", inputId: result.inputId, channel: "followUp", runId: result.runId });
      }
      probeAgent(this.agentProbeNow(), { kind: "queue_updated", queue: "followUp", size: this.intake.followUpSize });
      this.emitDetached({ type: "queue_update", queue: "followUp", size: this.intake.followUpSize });
    } else this.noteIntakeRefused("followUp", result.reason);
    return result;
  }

  /**
   * 往 inbox 投一条「外面发生的事」。**不打断正在跑的任务**——只入队。
   * 回到 idle 后：`autoConsumeInbox` 开着就自动消费，否则等调用方自己 `consumeInbox()`。
   */
  deliver(message: AgentMessage): void {
    // 同步命令面：投完就走，失败报诊断。**要「投成功了吗」的答复走 `agent.ingress.deliverDurable()`。**
    void this.acceptInboxRecord({ message, dedupeKey: dedupeKeyOf(message) }, { internal: false }).then(
      (r) => {
        if (r.kind === "rejected") this.reportDiagnostic({ code: "inbox_persist_failed", message: `投递未被接受（${r.reason}）${r.errorDigest === undefined ? "" : `：${r.errorDigest}`}` });
      },
      (e: unknown) => this.reportDiagnostic({ code: "inbox_persist_failed", message: errText(e) }),
    );
  }

  /**
   * Schedule 领域端口的适配：`ScheduleDeps.deliver` 的签名不改——accepted（含 deduplicated）映射成
   * resolve，schedule 才按既有逻辑推进 `lastFiredAt` / 删一次性任务；任何 structured rejected 映射成
   * `DurableDeliveryDeferred` rejection，于是现有 tick/catch-up 的 catch 路径保留 entry / due occurrence 并报告原因。
   * adapter 不重写 schedule 状态机，也不把 rejected 当已投递。
   */
  private async deliverForSchedule(message: AgentMessage): Promise<string> {
    // **内部通道**：补跑发生在 `start()` 内、restore 之后、phase 还是 starting 的那一段；公开 ingress 那时还没开放，
    // 但补跑必须能投进来。两者的区别只有这一条闸，账本侧完全同路。
    const result = await this.acceptInboxRecord({ message, dedupeKey: await this.scheduleDedupeKeyOf(message) }, { internal: true });
    if (result.kind === "rejected") throw new DurableDeliveryDeferred(result);
    // 收件记录的 id 交回定时：`schedule.delivered` 带上它，投递与那条 `inbox.accepted` 对得上（因果，2026-12-02）
    return result.recordId;
  }

  /**
   * Schedule 的 dedupeKey 用 **incarnation**（`hash(agentId, id, createdAt)`）：删掉后以同一 ID 重建的
   * schedule 是另一个事实。只按 `(source, ref)` 时，旧事实还 pending 就会把新 schedule 的那次吞掉——
   * 新 schedule 被记 fired、Inbox 里却只有旧 prompt（实测）。登记表里找不到（已被删）才退回普通派生。
   */
  private async scheduleDedupeKeyOf(message: AgentMessage): Promise<string> {
    const ref = message.role === "environment" ? message.ref : undefined;
    const entry = ref === undefined ? undefined : this.schedule?.entries.get(ref);
    if (entry === undefined) return dedupeKeyOf(message);
    return scheduleDedupeKey(this.product, entry.schedule.id, entry.schedule.createdAt);
  }

  /**
   * 真正的接受流程（Host-internal，**不是公开面**：公开的是 `agent.ingress.deliverDurable()`）。
   * 生命周期闸在前、账本在后：闸决定「这一代 Agent 现在收不收」，账本决定「这条事实进不进盘」。
   */
  private async acceptInboxRecord(request: DurableDeliveryRequest, opts: { internal: boolean }): Promise<DurableDeliveryResult> {
    const gate = this.ingressGate(opts.internal);
    if (gate !== null) {
      // 生命周期闸拒了这条投递（`INBOX_INGRESS`）：原码换成决定点的原因；给调用方的结果不变
      const reason = gate.reason === "lease-lost" ? "lease_lost" : gate.reason === "stopping" ? "stopping" : gate.reason === "runtime-disposed" ? "stopped" : "not_ready";
      probeAgent(this.agentProbeNow(), { kind: "decision", decision: decide({ point: INBOX_INGRESS, outcome: "reject", reason, attrs: { via: "deliver" } }) });
      return gate;
    }
    let accepted: Promise<DurableDeliveryResult>;
    try {
      accepted = this.inbox.accept(request) as Promise<DurableDeliveryResult>;
    } catch (e) {
      // 账本的不变量破坏（序号没恢复就发号）——不是可重试的 I/O 失败，如实报出
      // 原文只进本地诊断：`errorDigest` 是公共协议字段，不放本地路径这类东西
      this.reportDiagnostic({ code: "inbox_invariant_broken", message: errText(e) });
      return { kind: "rejected", reason: "store-error", errorDigest: "ledger-invariant" };
    }
    // stop() 要等在飞的写 settle：不追踪的话，release lease 之后还可能在写
    const tracked = accepted.finally(() => this.pendingWrites.delete(tracked));
    this.pendingWrites.add(tracked);
    const result = await tracked;
    if (result.kind === "accepted" && !result.deduplicated) {
      probeAgent(this.agentProbeNow(), { kind: "queue_updated", queue: "inbox", size: this.inbox.pendingCount });
      this.emitDetached({ type: "queue_update", queue: "inbox", size: this.inbox.pendingCount });
      if (this.autoConsumeInbox && this.activeRun === undefined) void this.consumeInbox();
    }
    return result;
  }

  /**
   * 本代 Agent 现在收不收 durable delivery。standalone 只产生这四种理由；`lease-gap` / `runtime-failed` 属于
   * 完整 Runtime 的 handoff 与 FAILED 语义（O3/O5），standalone 没有可发的场景，不伪造。
   */
  private ingressGate(internal: boolean): Extract<DurableDeliveryResult, { kind: "rejected" }> | null {
    if (this.leaseLostError !== null) return { kind: "rejected", reason: "lease-lost" };
    // **stopping 先判**：`stop()` 内部一定会调 `dispose()`，先判 disposeInFlight 就会把整个收摊过程报成
    // runtime-disposed（实测）。完全 stopped / 直接 dispose 才是 runtime-disposed。
    // `quiescing`：装配层的收摊已经开始（`quiesce()`），与 stopping 同口径——与 `refuseWorkReason` 一致
    if (this.quiescing || this.stopInFlight !== undefined || this.phase === "stopping") return { kind: "rejected", reason: "stopping" };
    if (this.disposeInFlight !== undefined || this.phase === "stopped") return { kind: "rejected", reason: "runtime-disposed" };
    // 账本没恢复就发号会盖掉盘上已有的 record；restore 后半段失败时 `ready` 仍为 false，这里照样挡住
    if (!this.inbox.ready) return { kind: "rejected", reason: "runtime-not-ready" };
    // **公开 ingress 在「持有租约且恢复完了」之后开放**（restored 方法矩阵）：
    //   - `new` / `starting`：Lease 可能还没拿到、也可能随后失败回退，那时对外承诺「已持久接受」不诚实 → 拒；
    //   - `restored`（deferred-start 与 paused 都算）与 `pausing`：**仍持合法 Lease，target 开着 → accepted 并持久化**，
    //     只是不自动 consume（`autoConsumeInbox` 那时是关的）——handoff 期间外面发生的事一件都不该丢。
    // schedule 的 catch-up 走 internal 通道（见 deliverForSchedule）。
    if (!internal && this.lifecycleManaged && (this.phase === "new" || this.phase === "starting")) {
      return { kind: "rejected", reason: "runtime-not-ready" };
    }
    return null;
  }

    /**
   * 等 barrier 之前已登记的 Background 任务各自 settle。**不 abort**：pause 是 handoff 的 drain 接缝，
   * 不是 shutdown（那条在 `dispose()` 里 `killAllBackground`）。新任务进不来——intake 已经关了。
   */
  private async settleBackground(): Promise<void> {
    const settled = [...this.background.tasks.values()].map((t) => t.settled).filter((p): p is Promise<void> => p !== undefined);
    if (settled.length > 0) await Promise.allSettled(settled);
  }

  /** 等所有在飞的 durable write settle。`stop()` 用它——不等就可能在释放 lease 之后还在写。 */
  private async settleWrites(): Promise<void> {
    // 排着队还没轮到的自动落盘也算在飞的——`pendingWrites` 里同时有它们与写链本身，
    // 所以循环等到集合真空为止（一笔写可能在 settle 时又排出下一笔）。
    for (let i = 0; i < 100 && this.pendingWrites.size > 0; i++) {
      await Promise.allSettled([...this.pendingWrites]);
    }
    // 收尾等的是**同一条写链**，不是另起一个并发写
    await this.taskWriteTail;
  }

  /**
   * 把 inbox 里攒着的**一次性全部取出**跑一轮。
   * 攒批不是优化：三个后台任务同时结束就跑一轮，不是三轮。
   * 正在跑 / 队列空 → 返回 null，不做任何事。
   */
  /**
   * 把运行状态写进 `status.json`（2026-09-03，sessions.md §6）。**只有持有 lease 的进程该写。**
   *
   * 它是给别人看的提示：`session_list` 里「这段能不能马上答话」就读它。失败不影响本段对话——
   * 读方永远还要再看一眼 lease，`alive` 为假时这份 `phase` 一律作废（进程崩在 working 的那种）。
   */
  /**
   * 给这一段会话起个名字（2026-09-07，sessions.md §3）。名字是**给人看的**：
   * `session_list` 与会话列表里认哪一段靠它，缺省是会话 id——那对人毫无信息量。
   *
   * 只改自己那一段：别人那一段正开着时，它自己的 meta 由它自己的 `SessionService` 拥有，
   * 从外面改下一次入账就被覆写回去了。空名字忽略；没有会话面（纯内存 agent）时是空操作。
   *
   * **谁来叫它是装配层的事**——`createEcho()` 挂了一个缺省钩子，拿第一句人话的首行命名；
   * 产品想让模型起名就自己挂一个更早的钩子，先改了名字，缺省那个就不再动它。
   */
  /** 这一段会话现在叫什么。`null` = 没有会话面，或还没打开。缺省名就是会话 id。 */
  get sessionName(): string | null {
    const id = this._state.sessionId;
    return id === null ? null : (this.sessionService?.nameOf(id) ?? null);
  }

  renameSession(name: string): void {
    const id = this._state.sessionId;
    if (id === null) return;
    this.sessionService?.rename(id, name);
  }

  private publishPhase(phase: SessionPhase): void {
    const id = this._state.sessionId;
    if (id === null || this.phase !== "running") return;
    this.sessionService?.setPhase(id, phase);
  }

  /**
   * inbox 轮询：**别的进程写进来的消息，靠它才看得见**（2026-09-03，sessions.md §5）。
   *
   * 会话之间发消息 = 往对方的 `inbox/` 目录写一条 record，写者可能是另一个进程。`InboxStore`
   * 只在 `restore()` 那一刻读过盘，所以不重扫就等于「要等对方重启才收到」——「A 发 B，B 不重启
   * 就在下一轮看到」这条判据直接不成立。
   *
   * 为什么是轮询而不是 `fs.watch`：core 不 import 任何 `node:`（浏览器 / Worker / 边缘运行时都要能跑），
   * 而 `Clock` 是已有的端口、测试拿 `FakeClock` 就能零 sleep 驱动。真要事件驱动，宿主可以自己在
   * 目录上装 watcher 再调 `agent.consumeInbox()`——那是加速，不是另一套语义。
   */
  private startInboxPoll(): void {
    if (this.inboxPollCancel !== undefined) return; // 幂等：activate 可能被走到两次
    this.inboxPollCancel = this.clock.setInterval(() => void this.pollInbox(), INBOX_POLL_MS);
  }

  private stopInboxPoll(): void {
    this.inboxPollCancel?.();
    this.inboxPollCancel = undefined;
  }

  /**
   * 一拍轮询。**只在真的空着时扫**：有 run 在跑就跳过——那时扫了也不能消费，白读一遍盘。
   * 失败只报诊断：一次读盘失败不该把一个健康的 agent 掀翻，下一拍还会再来。
   */
  private async pollInbox(): Promise<void> {
    // 这一拍扫不扫（`INBOX_POLL`）：每拍都交一个决定，跳过或放行；点声明了只记变化，所以忙着的那几十秒只有头一条
    const skip = (reason: "not_running" | "busy" | "inbox_pending" | "inbox_failed"): void =>
      probeAgent(this.agentProbeNow(), { kind: "decision", decision: decide({ point: INBOX_POLL, outcome: "skip", reason }) });
    if (this.phase !== "running") return skip("not_running");
    if (this.activeRun !== undefined || this.userRunPending) return skip("busy");
    if (this.inboxTicketOutstanding) return skip("inbox_pending");
    if (this.inboxFailure !== null) return skip("inbox_failed");
    probeAgent(this.agentProbeNow(), { kind: "decision", decision: decide({ point: INBOX_POLL, outcome: "pass" }) });
    try {
      const found = await this.inbox.refresh();
      if (found > 0 && this.autoConsumeInbox) await this.consumeInbox();
    } catch (e) {
      this.reportDiagnostic({ code: "inbox_refresh_failed", message: errText(e) });
    }
  }

  async consumeInbox(): Promise<LoopResult | null> {
    if (this.activeRun !== undefined || this.userRunPending || this.inboxTicketOutstanding) return null;
    if (this.inboxFailure !== null) return null; // 账本已封：不再消费，也不假装健康
    if (this.inbox.pendingCount === 0) return null;
    try {
      this.assertAcceptsWork();
    } catch (e) {
      // finishRun 里是 void 调用：拒绝新工作不能变成 unhandled rejection，记诊断、这批留在队列里
      this.reportDiagnostic({ code: "inbox_consume_refused", message: errText(e) });
      return null;
    }
    // 一次 reserve 一批：reservationId + 有序 recordIds 随 request 进 admission；新到的 delivery 进下一批
    // **从 reserve 一直立到 ack 裁决结束**：这段时间外部 prompt()/continue() 一律被 assertAcceptsWork 拒。
    // 上一版在 ack 之前就清了标记，于是 marker 还卡着、裁决没出来时新 run 已经拿到 permit——
    // 它可能跑在「这批要重放」或「账本要 seal」之前（实测 agent_start 从 1 变成 2）。
    this.inboxTicketOutstanding = true;
    this.syncAvailability();
    const batch = this.inbox.reserveBatch();
    if (batch === null) {
      this.inboxTicketOutstanding = false;
      this.syncAvailability();
      return null;
    }
    let consumeSettled!: () => void;
    this.inboxConsumeInFlight = new Promise<void>((r) => (consumeSettled = r));
    try {
      let ticket: AgentAdmissionTicket<LoopResult>;
      try {
        ticket = this.admission.enqueue(
          {
            source: { kind: "inbox" },
            priority: "foreground",
            purpose: "foreground",
            reservationId: batch.reservationId,
            reservedRecordIds: batch.recordIds,
          },
          (scope) =>
            this.executeAdmitted(scope, async (s, signal) => {
              // 观测：这批交给了这条 run（此刻 scope 供给已带 runId，事实落在 run 里），再进 loop
              this.inbox.noteConsumed(batch.reservationId, s.runId);
              return this.foregroundExecutor(batch.messages, "human")(s, signal);
            }),
        );
      } catch (e) {
        this.inbox.releaseBatch(batch.reservationId, "enqueue-failed"); // reserve 之后 enqueue 同步抛：整批放回，不能 drain 了又不还
        throw e;
      }
      const settled = await ticket.settled;
      if (settled.kind === "rejected") {
        // 任一正常 rejected：整批放回（durable facts 一个不丢），不 ack 半批
        this.noteAdmissionRejected("inbox", settled.reason);
        this.inbox.releaseBatch(batch.reservationId, "run-rejected");
        return null;
      }
      // executed / callback-error 都是封口：先归 idle，再整批 ack。
      // **at-least-once**：崩在 ack 之前 → 重启时那批还在，会重放；ack 了 → 删掉，不会变成死循环。
      // **只归 idle，不排下一轮、也不清 outstanding 标记**：裁决还没出来，可能是 indeterminate（那时一轮都不该再起）。
      this.closeRun();
      // 让位时没做完、被中止的那批：不 ack，整批放回——盘上留着，接手的一方恢复时重投（`watchHandoff`）
      if (this.handingOff && settled.kind === "executed" && settled.result.outcome.kind === "aborted") {
        this.inbox.releaseBatch(batch.reservationId, "released");
        this.reportDiagnostic({ code: "inbox_handoff_released", message: "让位时这批 inbox 消息没处理完，未 ack，交给接手的一方重投" });
        return settled.result;
      }
      // **transcript 先落定再 ack**（与 `ackWatched` 同一条）：这批消息写不进会话账本，就不能说它被消费了——
      // 整批放回、盘上留着，重启后照常重投。同时停掉自动消费：会话写坏之后每次消费都会再写失败，
      // 不停就是一轮轮白跑模型；人开的 prompt 不受影响。
      try {
        await this.sessionService?.settle();
      } catch (e) {
        this.inbox.releaseBatch(batch.reservationId, "released");
        this.autoConsumeInbox = false;
        this.reportDiagnostic({
          code: "inbox_transcript_unsettled",
          message: `这批 inbox 消息没能写进会话账本，未 ack、留待重启后重投，已停止自动消费 inbox：${errText(e)}`,
        });
        // run 里登记的收尾活（`afterRun`）照样排空（2026-11-13）：此前这里直接返回，模型触发的热部署要等下一个人开的 run
        // 收尾才做，其间一直 reloadPending。先放票据再排空，与下面正常收尾同一个顺序；不排自主工作（自动消费已停）
        this.inboxTicketOutstanding = false;
        this.syncAvailability();
        if (this.afterRunQueue.length > 0) void this.drainAfterRun();
        return settled.result;
      }
      // ack 的三态由账本裁决：pre-commit（整批仍 pending，下次重投）与 indeterminate（账本已 seal，后续 intake
      // 一律 fail-loud）都以 reject 报出。run 本身确实发生过，所以这里如实记诊断、照样交出 LoopResult——
      // 不假装 ack 成功，也不把已经跑完的 run 说成没跑。
      let indeterminate = false;
      try {
        await this.inbox.ackBatch(batch.reservationId, { runId: settled.runId });
      } catch (e) {
        if (e instanceof InboxAckError && e.verdict === "indeterminate") {
          this.enterInboxFailure(e); // 先进失败态，再清标记——中间不给任何新 run 可乘之机
          indeterminate = true;
        } else {
          // pre-commit：整批仍 pending、盘上留着，重启后照常重投。同时停掉自动消费（2026-11-13）：不停的话下一轮又领到
          // 同一批、再跑一遍模型、再 ack 失败——ack 写不进时就是一轮轮白跑模型，transcript 里同一条消息越堆越多。
          // 与上面 transcript 写失败那一支同一条；人开的 prompt 不受影响
          this.autoConsumeInbox = false;
          this.reportDiagnostic({ code: "inbox_ack_failed", message: `这批 inbox 消息处理完了但 ack 没写成，留待重启后重投，已停止自动消费 inbox：${errText(e)}` });
        }
      }
      // 裁决出来了才放行：committed / pre-commit 先清标记再排下一轮；indeterminate 只清标记，一轮都不排
      this.inboxTicketOutstanding = false;
      this.syncAvailability();
      // 与用户 run 的收尾（`finishRun`）同一条：run 里登记的收尾活（`afterRun`）先排空，再排自主工作。
      // 此前这里不排空——被叫醒的会话跑的全是 inbox run，它们登记的活（模型触发的热部署、`wait` 命中后的 ack）
      // 要等到下一个用户 run 收尾才执行，而 `--serve` 宿主上根本没有用户 run。
      // indeterminate 时活照样排空（它们自己不抛），只是一轮都不排。
      if (this.afterRunQueue.length > 0) {
        void this.drainAfterRun().then(() => {
          if (!indeterminate) this.scheduleAutonomousWork();
        });
      } else if (!indeterminate) {
        this.scheduleAutonomousWork();
      }
      return settled.result;
    } finally {
      this.inboxTicketOutstanding = false;
      this.syncAvailability();
      this.inboxConsumeInFlight = undefined;
      consumeSettled();
    }
  }

  clearSteeringQueue(): void {
    this.intake.clearSteering();
  }
  clearFollowUpQueue(): void {
    this.intake.clearFollowUps();
  }
  clearInbox(): void {
    this.inbox.clear();
  }
  clearAllQueues(): void {
    this.intake.clearSteering();
    this.intake.clearFollowUps();
    this.inbox.clear();
  }

  /**
   * **停整个任务**：这个 run 关门（在流的生成、在跑的工具收 signal，没启动的记「没执行」），
   * 没来得及消费的输入连正文交还（`input_returned`），**这个 run 起的后台任务一起停**（2026-11-05）。
   * 只停当前这一步、run 留着，用 `interrupt()`。
   */
  abort(reason?: string): void {
    void this.hooks.notify({ type: "abortRequested", reason }, this.hookContext());
    const runId = this.admittedRunId();
    // reason 装进 signal 一路带到 outcome（`abortedOutcome`）；裹成 AbortError 形状，provider 才认得出是中止
    this.activeRun?.abortController.abort(reason === undefined ? undefined : new AbortReason(reason));
    if (runId !== null) void killBackgroundOfRun(this.background.tasks, runId, { report: (d) => this.reportDiagnostic(d) });
  }

  /**
   * **只停当前这一步**（2026-11-05）：在流的生成、在跑的工具收 signal，还没启动的记「没执行」；run 留着——
   * 这一步里收下过插话就带着它接着跑，没有就收掉当前这条 reply（outcome `aborted{理由}`），排队的 followUp 照常做。
   * 后台任务不动。没有 run 时什么都不做。缺省理由 `ABORT_REASON.interrupted`。
   */
  interrupt(reason?: string): void {
    this.intake.interrupt(reason ?? ABORT_REASON.interrupted);
  }

  /** 清 transcript + 运行态 + 队列；**装备与决策点不动**。 */
  reset(): void {
    this.assertIdle("transcript");
    // idle 时 steer / followUp 恒空；inbox 可能攒着（没开自动消费），清掉要让订阅方的计数跟上
    const inboxHad = this.inbox.pendingCount > 0;
    this.clearAllQueues();
    this.lastCalibration = 1;
    this.compactionFloor = null;
    this.emitDetached({ type: "reset" });
    if (inboxHad) this.emitDetached({ type: "queue_update", queue: "inbox", size: 0 });
  }

  /**
   * 手动压缩（TUI 的 `/compact [指令]`，2026-09-02）：跑与自动压缩**同一条**流水线（`compaction/pipeline.ts`），
   * reason 为 manual、无视阈值，`instructions` 交给摘要阶段。走 admission 拿 permit——忙时 rejected、
   * 模型 binding 冻结——但**不是一个 run**：不发 agent_start / agent_end，只有 compaction_start / compaction_end。
   * 不抛：忙、没注册任何阶段、admission 拒绝，都以 rejected 带原因返回。
   */
  async compact(instructions?: string): Promise<CompactResult> {
    const refuse = this.refuseWorkReason();
    if (refuse !== null) {
      this.noteRequestRefused("compact", refuse.reason, refuse.text);
      return { kind: "rejected", reason: refuse.text };
    }
    if (this.compactionStages.size === 0) {
      const text = "没有注册任何压缩阶段（echo:compaction 未装，也没有别的策略）";
      this.noteRequestRefused("compact", "no_stage", text);
      return { kind: "rejected", reason: text };
    }
    const box: { outcome: CompactionOutcome | null } = { outcome: null };
    try {
      await this.admitUserRun(async (scope, signal) => {
        const context = await this.createContextSnapshot(scope);
        const config = this.createLoopConfig(scope);
        const observe = this.loopProbesNow();
        box.outcome = await runCompaction(
          { context, config, emit: (e) => this.processEvents(e), ...(observe !== undefined ? { observe } : {}), signal, streamFn: scope.modelBinding.streamFunction },
          { reason: "manual", ...(instructions !== undefined ? { instructions } : {}), anchor: null, calibration: this.lastCalibration },
        );
        return { outcome: { kind: "completed" }, messages: [] };
      }, { trigger: "compact" }); // run 头说明这条 run 是手动压缩派生的（因果，2026-12-02）
    } catch (e) {
      return { kind: "rejected", reason: errText(e) };
    }
    const outcome = box.outcome;
    if (outcome === null) return { kind: "done", stages: [], contextTokens: this._state.contextTokens };
    this.compactionFloor = outcome.floor; // 手动压完落到线下，自动压缩的冷却随之解除；仍在线上就从这里起算
    return { kind: "done", stages: outcome.stages, contextTokens: outcome.contextTokens };
  }

  /**
   * 在两次 run 之间**独占地**做一件事（热部署的安全时机，2026-09-14）。与 `compact()` 同一条路：经 admission 拿
   * permit——忙时 rejected 不排队，期间 `state.status` 为 generating、新工作一律拒、Inbox / Dream 排不进来。
   * **不是一个 run**：不发 agent_start / agent_end。`work` 收到的 signal 在收摊 / 丢锁时 abort。
   *
   * Agent 自己不知道要做什么，也不该知道（重扫目录、动 Host 都是装配层的事）——它只出让「此刻没有 run」这个事实。
   * `work` 抛了原样抛回给调用方，**不走 admission 的失败合成**：那条路会往对话里塞一条失败的 assistant 消息，
   * 而这里根本没有对话发生。
   */
  async betweenRuns<T>(
    work: (signal: AbortSignal) => Promise<T>,
    method = "betweenRuns",
    origin?: RunOrigin,
  ): Promise<Readonly<{ kind: "done"; value: T }> | Readonly<{ kind: "rejected"; reason: string }>> {
    // `method`：调用方是哪个请求（热部署传 "reload"），被拒时记在受理的拒绝里
    // `origin`：这段独占时间在 run 头里说是哪条命令、由哪个 run 引起（因果，2026-12-02）
    const refuse = this.refuseWorkReason();
    if (refuse !== null) {
      this.noteRequestRefused(method, refuse.reason, refuse.text);
      return { kind: "rejected", reason: refuse.text };
    }
    const box: { value?: T; failure?: { error: unknown } } = {};
    try {
      await this.admitUserRun(async (_scope, signal) => {
        try {
          box.value = await work(signal);
        } catch (error) {
          box.failure = { error };
        }
        return { outcome: { kind: "completed" }, messages: [] };
      }, origin);
    } catch (e) {
      return { kind: "rejected", reason: errText(e) };
    }
    if (box.failure !== undefined) throw box.failure.error;
    return { kind: "done", value: box.value as T };
  }

  /**
   * 登记一件「本 run 收尾之后、自主工作（inbox 消费 / dream）之前」做的事（2026-09-14，模型触发的热部署是第一个用户）。
   * 只在 run 进行中可登记——工具就是在 run 里调的；没有 run 就没有「收尾」可等。登记的活按顺序跑、**绝不抛**
   * （失败进诊断）；它跑的时候 permit 已经放了，所以里面可以 `betweenRuns()`。
   * Host-internal：不在 `AgentRuntime` 协议上（壳不该碰），装配层经闭包交给工具。
   * `work` 收到登记它的那个 run 的 id（因果，2026-12-02）：它派生的 run 用它说「由谁引起」。
   */
  afterRun(work: (after: Readonly<{ runId: string }>) => Promise<void>): ScheduleResult {
    const runId = this.admittedRunId();
    if (this.activeRun === undefined || runId === null) return { kind: "rejected", reason: "没有进行中的 run，没有「收尾」可等" };
    this.afterRunQueue.push(() => work({ runId }));
    return { kind: "scheduled" };
  }

  /**
   * 等在自己的 inbox 上，直到出现第一条 `match` 为真的消息——**命中即消费**（2026-09-16，
   * `docs/decisions/implemented/2026-09-03-sessions-are-peers.md` 的 `wait`）。
   *
   * **只能在 run 里等**：命中的那条从待投递里摘走（`InboxStore.reserveMatching`），作为结果交回去，
   * 真正的 ack 挂在本轮 run 的收尾上（`afterRun`），而且要等 transcript 落定之后——工具结果入账了，
   * 才能说这封信被消费了。收尾之前崩溃，它还在盘上，重启照普通消息重放：at-least-once 不破。
   *
   * **自己刷盘**：`pollInbox` 在有 run 时一拍不扫（扫了也不能消费），而 `wait` 恰恰是在 run 的工具调用里挂着，
   * 靠它的话别的进程写进来的回信永远看不见。所以这里按同一个节拍、用同一个时钟自己 `refresh()`。
   *
   * 超时 / 叫停什么都不消费：之后到的信照普通路径进来，恰好一次。
   */
  async watchInbox(match: (message: AgentMessage) => boolean, opts: InboxWatchOptions): Promise<InboxWatchResult> {
    // 每种拒绝都记一条受理的拒绝（`AGENT_REQUEST`），返回的那句话不变
    const refused = (reason: RequestRefusalReason, text: string): InboxWatchResult => {
      this.noteRequestRefused("watchInbox", reason, text);
      return { kind: "rejected", reason: text };
    };
    if (this.activeRun === undefined) return refused("no_active_run", "没有进行中的 run：命中之后的 ack 要跟 run 的收尾绑在一起，run 外等不了");
    if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) return refused("bad_timeout", `timeoutMs 必须是正数，收到 ${String(opts.timeoutMs)}`);

    const take = (): InboxWatchResult | null => {
      if (this.inboxFailure !== null || this.inbox.sealed !== null) return refused("inbox_sealed", "inbox 账本已封，不再消费");
      // run 已经收尾（被打断之类）就不再摘：摘出来的那条没有收尾可挂，只会卡在预留里
      if (this.activeRun === undefined) return refused("run_closed", "等的时候 run 已经收尾");
      const hit = this.inbox.reserveMatching(match);
      if (hit === null) return null;
      const runId = this.currentRunId;
      if (runId !== null) this.inbox.noteConsumed(hit.reservationId, runId);
      this.afterRunQueue.push(() => this.ackWatched(hit.reservationId, runId));
      return { kind: "matched", message: hit.messages[0]! };
    };

    return await new Promise<InboxWatchResult>((resolve) => {
      const deadline = this.clock.now() + opts.timeoutMs;
      let done = false;
      let busy = false;
      let cancel: () => void = () => {};
      const finish = (result: InboxWatchResult): void => {
        if (done) return;
        done = true;
        cancel();
        opts.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const onAbort = (): void => finish({ kind: "aborted" });
      const tick = async (): Promise<void> => {
        if (done || busy) return;
        busy = true;
        try {
          try {
            await this.inbox.refresh();
          } catch (e) {
            this.reportDiagnostic({ code: "inbox_refresh_failed", message: errText(e) });
          }
          if (done) return; // refresh 那个 await 里被叫停了：不许再摘
          const r = take();
          if (r !== null) return finish(r);
          if (this.clock.now() >= deadline) finish({ kind: "timeout" });
        } finally {
          busy = false;
        }
      };

      if (opts.signal?.aborted === true) return finish({ kind: "aborted" });
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      // 已经在内存里的（同进程投进来的、之前刷到的）不必等一拍
      const first = take();
      if (first !== null) return finish(first);
      cancel = this.clock.setInterval(() => void tick(), INBOX_POLL_MS);
      void tick();
    });
  }

  /** `watchInbox` 命中那条的 ack：transcript 先落定，再按整批同一套账本 ack。 */
  private async ackWatched(reservationId: string, runId: string | null): Promise<void> {
    try {
      await this.sessionService?.settle();
    } catch (e) {
      // 工具结果没写进账本：那就不能说它被消费了——放回待投递，照普通消息再来一次
      this.inbox.releaseBatch(reservationId, "released");
      throw e;
    }
    try {
      await this.inbox.ackBatch(reservationId, runId === null ? {} : { runId });
    } catch (e) {
      if (e instanceof InboxAckError && e.verdict === "indeterminate") {
        this.enterInboxFailure(e);
        return;
      }
      throw e; // pre-commit：账本已把它放回待投递，下次照普通消息投；诊断由 drainAfterRun 记
    }
  }

  /** `afterRun` 登记的活：顺序执行，一件失败不影响下一件，错误进诊断。 */
  private async drainAfterRun(): Promise<void> {
    while (this.afterRunQueue.length > 0) {
      const work = this.afterRunQueue.shift()!;
      try {
        await work();
      } catch (e) {
        this.reportDiagnostic({ code: "after_run_work_failed", message: errText(e) });
      }
    }
  }

  /* ───────────── 生命周期（D4） ───────────── */

  /**
   * 一次做完所有恢复与启动。**幂等**：重复调直接返回。
   *
   * 顺序是契约的一部分：取 lease → create-or-resume 默认 Session
   * →（M4/M5 起）恢复 Memory / Skills / Tasks / Schedules / Inbox → 启动后台 → 发 ready。
   *
   * **不变量：中途任何一步失败，必须释放已取得的 lease 再抛**——否则状态根会被一个
   * 起不来、却还活着的进程一直占住（锁只在持有者确认已死时才会被接管）。
   */
  /**
   * 受生命周期管的 Agent = 装配了持久化或单写锁的那种。
   * **两者任一即算**：只给 `sessionService`（单进程用法）同样必须遵守 stop 之后不再写。
   */
  /** 人读的相位（错误信息里用）：`restored` 带上 reason，否则光看 "restored" 分不清是哪一种。 */
  private get phaseLabel(): string {
    return this.phase === "restored" ? `restored(${this.restoredReason ?? "?"})` : this.phase;
  }

  /**
   * 相位只在这里改，改的同时在这个节点上记一条事实（`agent-observe.ts`）。
   * 进 `restored` 之前先把 `restoredReason` 赋好：记下的事实里要带上是哪一种 restored。
   *
   * **`stopping → stopped` 进不了账本**：观测写入端本身就是 stop 流程要关掉的东西之一（`createAgent` 的
   * `finalDisposables`，排在 root store 关闭与空会话目录清理之前，这个顺序不能动），`stopped` 在它关闭之后才成立。
   * 所以一次正常收摊在账本里的最后一拍相位是 `running → stopping`。
   */
  private setPhase(to: AgentLifecyclePhase, why?: Readonly<{ cause: PhaseCause; error?: string }>): void {
    const from = this.phase;
    this.phase = to;
    this.syncAvailability();
    probeAgent(this.agentProbeNow(), {
      kind: "phase_changed",
      from,
      to,
      ...(to === "restored" && this.restoredReason !== null ? { restoredReason: this.restoredReason } : {}),
      ...(why === undefined ? {} : why),
    });
  }

  private get lifecycleManaged(): boolean {
    return this.stateLock !== undefined || this.sessionService !== undefined;
  }

  /**
   * 起来。缺省 = durable 恢复 + 立刻开始自己动（保持既有语义）。
   * `activation: "deferred"` 只做恢复，停在 `restored(deferred-start)`：timer / Dream / Inbox consumer 都不启动，
   * 等 composition/handoff 在 atomic swap 之后调 `activate()`（窄接缝，不是重写恢复逻辑）。
   */
  async start(options: { activation?: "immediate" | "deferred" } = {}): Promise<void> {
    // canonical writer 在 start 入口就接上：恢复期的 Schedule 补跑（catchUp）已经会发领域事实，不能等到第一个 run 才挂 sink
    this.observationRuntime();
    const activation = options.activation ?? "immediate";
    // **外层只做同操作的 in-flight 共享**——一切 phase 判断都在 actor 内（见 `startInActor`）。
    // 在外层判相位等于「读的是入队那一刻的旧相位」：`stop()` 之后同一 tick 调 `start()`，
    // 它读到还没被改写的 running 就直接成功返回，随后 stop 才把 Agent 停掉（实测）。
    //
    // 共享还有第二个前提：**那次 start 仍是队尾**。中间要是插进了 stop / pause / activate / resume / 丢锁，
    // 复用它的 promise 就等于跨过了那些命令——`start()`（卡在 acquire）→ `stop()` → `start()` 时，
    // 第二次 start 会随第一次一起成功，而 Agent 随后被停掉（实测）。这时必须独立入队，让它排在 stop 之后。
    const sharable = this.startInFlight !== undefined && this.startInFlight.ticket === this.lastQueuedTicket;
    if (sharable) {
      const inFlight = this.startInFlight!;
      // 并发 start 共享同一次启动；但**参数不同不能静默采用先到者**——两个调用方要的是不同的东西
      if (inFlight.activation !== activation) {
        throw new Error(`已有一次 start({activation:"${inFlight.activation}"}) 在飞，不能同时按 "${activation}" 启动`);
      }
      return inFlight.promise;
    }

    const { ticket, promise } = this.enqueueLifecycle(() => this.startInActor(activation));
    this.startInFlight = { ticket, activation, promise };
    try {
      await promise;
    } finally {
      if (this.startInFlight?.ticket === ticket) this.startInFlight = undefined;
    }
  }

  /** `start()` 的**全部相位判断与写入**——它整个跑在 lifecycle actor 里，读到的相位一定是轮到自己那一刻的。 */
  private async startInActor(activation: "immediate" | "deferred"): Promise<void> {
    if (this.phase === "running") return; // 幂等
    // 已经恢复完停在 restored(deferred-start)：immediate 语义就是「把它激活」，deferred 则是幂等返回。
    // **直接走内层 transition**，不能回头调 `this.activate()`——那会把自己再排进同一条 actor，当场死锁。
    if (this.phase === "restored" && this.restoredReason === "deferred-start") {
      if (activation === "deferred") return;
      return this.transitionInActor("activate", "deferred-start");
    }
    // **paused 不归 start() 管**：它已经持有租约，再走一遍 acquire 只会拿不到自己的锁、然后把 phase 打回 new，
    // 连 `resumeManagedWork()` 都救不回来（实测）。这里 fail-loud 且**一个字段都不改**。
    if (this.phase === "restored" && this.restoredReason === "paused") {
      throw new Error("Agent 正处于 restored(paused)：handoff 的恢复口是 resumeManagedWork()，不是 start()");
    }
    if (this.phase === "stopping") throw new Error("stop() 正在进行中，不能同时 start()");
    // **终态**：停过就不能再起。要新的实例就重新 createAgent——允许复活会让「谁持有状态根」变成一笔糊涂账。
    if (this.phase === "stopped") throw new Error("这个 Agent 已经 stop() 过了：请新建一个");
    if (this.phase === "lost") throw new Error("这个 Agent 已丢失 single-writer 租约：请新建一个");
    // **install 之后失败是终态**：写入格已 revoke 且不可复用（「fresh rollback 必须重建一整套」）。
    // 拿锁**之前**失败仍可重试（换状态根、修坏档再来）——这两种失败的契约不一样，不能混成一句「可重试」。
    if (this.startFencedError !== null) {
      throw new Error(`这个 Agent 在取得租约之后启动失败过，写入格已作废：请新建一个（原因：${this.startFencedError.message}）`);
    }
    this.setPhase("starting");
    await this.doStart(activation);
  }

  private async doStart(activation: "immediate" | "deferred"): Promise<void> {
    let acquired: Lease | undefined;
    try {
      if (this.stateLock !== undefined) {
        // holder 只是给人看的标识——**不要在这里取 pid**，那是 node 全局，
        // agent.ts 不拖 `node:`。进程身份由 Lock 的实现自己记。
        // `${产品}:${会话 id}`（2026-09-07）：锁文件旁边看一眼就知道是谁占着哪一段。
        // 裸 `new Agent()` 可能还没有 session（`createAgent` 那条路装配期就定了 id）。
        const holder = `${this.product}:${this._state.sessionId ?? "unassigned"}`;
        let lease = await this.stateLock.acquire({ holder, preemptible: this.preemptible });
        if (lease === null && !this.preemptible) {
          // **人优先，后台让位**（2026-09-07 用户拍板）：拿不到时先问一句「能让吗」。
          // 只有自称可让位的持有者会让——那种「为了处理一条消息被叫醒」的临时容器。
          // 人开的会话不会被顶掉，锁也不会被从谁手里夺走：让不让是持有者自己决定的，
          // 所以「core 不抢占」那条一个字没变。
          //
          // **只有不可让位的启动方才问**：两个后台宿主互相请来请去没有意义。
          if ((await this.stateLock.requestHandoff?.({ by: holder, timeoutMs: HANDOFF_TIMEOUT_MS })) === true) {
            lease = await this.stateLock.acquire({ holder, preemptible: this.preemptible });
          }
          // **显式续会话一定续得上**（2026-11-15）：请过让位还拿不到，就强行接管。原持有者多半已经随旧进程
          // （沙箱）一起没了、只是判不出来；还活着的话它那边 `lost` 触发、停手。
          if (lease === null && this.takeover && this.stateLock.takeOver !== undefined) {
            const was = (await this.stateLock.describeHolder?.()) ?? "持有者不明";
            lease = await this.stateLock.takeOver({ holder, preemptible: this.preemptible });
            this.reportDiagnostic({ code: "lease_takeover", message: `接管了这一段的写入权；原持有者：${was}` });
          }
        }
        if (lease === null) {
          // 拿不到就是拿不到（持有者已经不在的锁，实现在 acquire 里就接管了；显式续会话会走上面的接管）。
          // 但**必须说清是谁占着**：对面还活着就该去找它；锁坏了，人得先看得见对面是谁才能清。
          const who = (await this.stateLock.describeHolder?.()) ?? null;
          throw new Error(
            `状态根已被另一个写者持有（${holder}）：拒绝启动` +
              (who !== null ? `。当前持有者：${who}` : "。锁的实现报不出持有者信息"),
          );
        }
        acquired = lease;
        this.lease = lease;
        void this.watchLease(lease);
        void this.watchHandoff(lease);
        // acquire 成功后才有写入身份：**cell 与根闸同一步装上**，随后才打开 restore-migration。
        // 装之前任何写都 fail-closed——PREPARE / 尚未 start 的 view 就是这个状态。
        this.gate?.install({ agentInstanceId: this.agentInstanceId, acquisitionId: crypto.randomUUID() });
      }
      // 恢复期的写（session 建档、legacy migration、任务回写）走 restore-migration；durable ingress 从
      // 持有租约起就可写（lane 表），两者到 revoke fence 才关。
      this.gate?.openLane("restore-migration");
      this.gate?.openLane("durable-ingress");

      if (this.sessionService !== undefined) {
        // **缺省每次启动新建会话**（2026-09-01 用户拍板）：续上次是显式动作——给了 `sessionId` 才
        // create-or-resume 那一段。之前缺省按 workspace 派生、启动即 resume，同一目录里起的任何产品
        // 都落进同一段对话（见 `session/types.ts` 的 `newSessionId`）。
        const sessionId = this._state.sessionId ?? newSessionId();
        const data = await this.sessionService.createOrResume(sessionId, {
          workspace: this._state.workspace,
          product: this.product,
          agent: this.agentRef,
        });
        // resume 以盘上为准：workspace 是最后一条 workspace entry，没切过 = 开会话的目录
        await this.processEvents({
          type: "session_restored",
          sessionId: data.info.id,
          messages: [...data.messages],
          compaction: data.compaction,
          workspace: data.workspace,
        });
        // 记忆提取从上次复盘到的地方接着看（2026-11-03）：上个进程没提取的那截跨重启接着攒——
        // 它没走 `stop()`（被杀）、或退出前那次补跑没跑完，都不丢。下标与这份 messages 同一套（`project()` 已截到条数）
        this.extractCursor = data.memoryReviewedThrough;
        // **记忆的作用域在这里第一次解析并绑定**（2026-09-07）：workspace、角色、产品都是
        // session 级事实，权威值就是上面刚从盘上读回来的那几个——`--resume` 一段在别的目录、
        // 别的角色下建的会话时，装配期知道的那些是错的。位置卡在这里：恢复刚落定、任何自主
        // 活动（skill 发现、闹钟、inbox 重放）之前，且早于 `sessionStart` 钩子——宿主在钩子里
        // 碰记忆时看到的已经是对的那几层。绑定之前记忆的任何读写都抛（fail-closed）。
        //
        // **只这一次**：之后 `setWorkspace()` 换目录不重新解析（2026-09-07 用户拍板）——同一个
        // 仓库换个 worktree 路径就换一套项目记忆，不是想要的行为。这条不靠调用点自觉：
        // `lateBoundMemoryDir` 只认第一次绑定，**运行期根本没有第二个解析入口**。
        // `stamp` 的层里 `workspace.json` 对不上（48 位哈希撞了）就在这里抛，`start()` 判红。
        //
        // 没挂 host 接线（低层 `new Agent({ memory })` 自己装）或关了记忆 = 空操作。
        await memoryHostOf(this)?.bindScopes?.({
          workspace: this._state.workspace,
          ...(this.agentRef.name === undefined ? {} : { role: this.agentRef.name }),
          product: this.product,
          sessionId: data.info.id,
        });
        await this.hooks.notify(
          {
            type: "sessionStart",
            sessionId: data.info.id,
            resumed: data.messages.length > 0,
            // 壳要把「续了多少」说出来：无声恢复 = 用户以为全新开始、模型脑子里却带着上一场
            messageCount: data.messages.length,
          },
          this.hookContext(),
        );
      }

      // 发现 Skills：从 `skillStore` 读 `<name>/SKILL.md`，撞名先到先得 + 诊断
      //（构造期显式传的赢）。**逐文件容错**：一个 SKILL.md 读失败 / 内容坏 → 诊断 + 跳过，
      // 不拖垮启动——`skills/` 与扫盘目录是同类东西（人也会手放文件），姿态与 loader 一致；
      // 不学 `loadTasks` 的坏档判红（tasks.json 是机器专属档案，坏了就是状态根坏了）。
      if (this.skillStore !== undefined) await this.discoverSkills(this.skillStore);

      // 任务清单：盘上的是权威，覆盖内存里的（`loadTasks` 自己保证坏档判红）。
      // **恢复期抑制自动落盘**：否则每 `set` 一条就排一笔写，把刚读进来的东西原样写回去。
      if (this.taskStore !== undefined) {
        this.taskPersistSuppressed = true;
        try {
          await loadTasks(this.tasks, this.taskStore);
        } finally {
          this.taskPersistSuppressed = false;
        }
      }

      // **相位单调**：进了 lost 就不许再回 running。
      // 没有这条时实测过：启动途中 lease 丢失，`watchLease` 已把 phase 置成 lost、
      // 已 seal、已 abort，而下面那行随后把它盖回 running，`start()` 返回成功——
      // 调用方拿到一个「自以为持有状态根」的 Agent。
      //
      // **位置有讲究**：读盘恢复之后、任何「开始自己动」之前。丢了锁就不该把闹钟启起来，
      // 也不该打开 dream / inbox——那些都会写盘。
      if (this.phase !== "starting") {
        throw new Error(`启动途中状态变成了 ${this.phaseLabel}（多半是丢了 single-writer 租约）：启动失败`);
      }

      // 闹钟：**只读数据，先不补跑**。补跑会 deliver，而 deliver 要往 inbox 写——
      // 必须等 inbox 把序号从盘上初始化之后才行（见下一段）。
      if (this.schedule !== undefined) await loadSchedule(this.schedule);

      // 未消费的入站事实：崩溃前投进来、还没跑完的，在这里重放。
      // `restore()` 顺带把序号排到盘上最大之后——**它必须发生在任何投递之前**，否则新投递会从 000001
      // 重新开始，**盖掉盘上原有的那条**（实测：两条最后只剩一条）。它同时重建 dedupe index、
      // 迁移 legacy record，并按 ack marker 跳过已经逻辑 ack 的那批。
      await this.inbox.restore();

      // 恢复结束：关掉 restore-migration。**active business 先不开**——
      // 判据是 OR（lane 开 或 business 开），先把 business 打开就等于 managed-activation 形同虚设：
      // 那条 lane 关着的时候 Schedule 照样写得进去（实测）。
      this.gate?.closeLane("restore-migration");

      // **恢复到此为止**：规则、会话、任务、skill、inbox 都回来了，但一件自己动的事都还没做。
      // deferred 停在这儿等 `activate()`；immediate 直接往下走（保持既有 `start()` 语义）。
      this.assertTransitionAlive("start"); // 恢复途中可能已经丢锁：吸收态不许被写回
      this.restoredReason = "deferred-start";
      this.setPhase("restored");
      if (activation === "immediate") await this.beginManagedWork();
    } catch (e) {
      // **把已经起来的东西收干净，再把原错误抛出去。**
      // 顺序上 startSchedule 目前是最后一步、之后不会再抛，但依赖这一点是脆弱的：
      // 以后在它后面加一步，就会漏一个野定时器出去——那种污染跨测试、跨进程都难查。
      this.stopInboxPoll();
      if (this.schedule !== undefined) stopSchedule(this.schedule);
      if (acquired !== undefined) {
        // **revoke 排在 release 之前**：只 release 的话，锁已经还回去了而本代 view 还写得进去——
        // 公开的 `addSchedule(agent.schedule, …)` 就能往已经不归自己的状态根里写（实测）。
        this.gate?.revoke();
        this.startFencedError = e instanceof Error ? e : new Error(String(e));
        this.lease = undefined;
        try {
          await acquired.release();
        } catch {
          /* 释放失败不该盖掉真正的启动错误 */
        }
      }
      // 回到 new：**拿锁之前**失败是可重试的（换个状态根、修好坏档再来），不是终态。
      // install 之后失败则由 `startFencedError` 挡住重试；**lost 也是终态**，不能被这一行打回可重试。
      if (this.phase === "starting" || this.phase === "restored") {
        this.restoredReason = null;
        this.setPhase("new", { cause: "start_failed", error: errText(e) });
      }
      throw e;
    }
  }

  /**
   * 从 `restored(deferred-start)` 切到 `running`：**只消费这一种 reason**，调错 fail-loud。
   * 与 `resumeManagedWork()` 复用同一段原子 transition——只有 phase 真的切了才启动 producer。
   */
  async activate(): Promise<void> {
    return this.transitionManaged("activate", "deferred-start");
  }

  /**
   * handoff 专用的 drain 接缝：`running → pausing → restored(paused)`。
   * 停新的 Schedule / Inbox / Background producer，abort 并 settle 低优先级 Dream，drain 已 accepted 的
   * foreground permit；business gate 在此期间 open→draining，全部 settle 之后 closed。
   * **它不关 durable-ingress target、不 seal、不 flush、不 release Lease**——那些是 `stop()` 的事。
   */
  async pauseManagedWork(input: { reason: "handoff" }): Promise<void> {
    // 参数校验是同步的、与相位无关，留在外层；**相位判断一律在 actor 内**（见 P0 的两条反例）。
    if (input?.reason !== "handoff") throw new Error(`pauseManagedWork 只服务 handoff，收到 reason=${String(input?.reason)}`);
    return this.runLifecycle(async () => {
      this.assertTransitionAlive("pauseManagedWork");
      if (this.phase === "restored" && this.restoredReason === "paused") return;
      if (this.phase !== "running") throw new Error(`pauseManagedWork 只允许从 running 进入，当前是 ${this.phaseLabel}`);
      this.setPhase("pausing");
      // ① 关新的 producer intake：Schedule timer、Inbox consumer、Dream，**以及 RunIntakeGate 的
      //    reconfiguration barrier**——不立那道闸的话，drain 期间源源不断的 followUp 能把前台 run 无限延长，
      //    handoff 永远等不到头（实测饥饿）。business gate 同时 open → draining：不接新 permit / operation，
      //    但让 barrier 之前已经在跑的把既有业务写做完。
      this.intake.closeForReconfiguration();
      this.autoConsumeInbox = false;
      this.autoDream = false;
      this.gate?.setActiveBusinessMode("draining");
      this.stopInboxPoll();
      if (this.schedule !== undefined) stopSchedule(this.schedule);

      // ② 等已经登记的受管工作真的做完：
      //    - schedule：`stopSchedule()` 只取消后续 timer，**挡不住已经开始的那一拍**，而那一拍还在写
      //      schedules.json——必须 `settleTick()`；
      //    - 记忆的提取与整理（各自的通道，不经 admission）：abort 并等它们真停；foreground **不 abort**，正常 drain 到 permit closure；
      //    - Background：等 barrier 之前已登记任务各自的 `settled`（新的进不来，intake 已关）。
      if (this.schedule !== undefined) await settleTick(this.schedule);
      await this.settleDream();
      await this.settleHostCalls(ABORT_REASON.handoff);
      await this.activeRun?.promise;
      // inbox run 结束之后还有一次 ack 写（先等 transcript 落定再写 marker）：等它裁决完，再关 business gate
      await this.inboxConsumeInFlight;
      await this.settleBackground();
      await this.settleWrites();

      // ③ 全部 settle 之后才 closed，再进 restored(paused)——
      //    禁止出现 `restored(paused) + draining/open` 的可观察组合。
      //    **提交之前重问一遍**：这段里可能已经 stop() 或丢锁了，那两个是吸收态。
      this.assertTransitionAlive("pauseManagedWork");
      this.gate?.setActiveBusinessMode("closed");
      this.restoredReason = "paused";
      this.setPhase("restored");
    });
  }

  /** 从 `restored(paused)` 回到 `running`：**只消费这一种 reason**。 */
  async resumeManagedWork(): Promise<void> {
    return this.transitionManaged("resumeManagedWork", "paused");
  }

  /** `activate()` / `resumeManagedWork()` 的共同实现：同一段原子 transition，只有 reason 对得上才走。 */
  private async transitionManaged(who: string, expected: "deferred-start" | "paused"): Promise<void> {
    // **不在外层读相位**：`pauseManagedWork()` 之后同一 tick 调 `resumeManagedWork()`，外层读到的还是旧的
    // running，于是它「幂等」地提前返回，Agent 最终停在 restored(paused)（实测）。
    return this.runLifecycle(() => this.transitionInActor(who, expected));
  }

  /** actor 内的 transition：相位判断、幂等判断、相位写入全在这儿。 */
  private async transitionInActor(who: string, expected: "deferred-start" | "paused"): Promise<void> {
    this.assertTransitionAlive(who);
    if (this.phase === "running") return; // 幂等（轮到自己时才判）
    if (this.phase !== "restored") throw new Error(`${who} 只能从 restored 进入，当前是 ${this.phaseLabel}`);
    if (this.restoredReason !== expected) {
      throw new Error(`${who} 只消费 restored(${expected})，当前是 ${this.phaseLabel}——调错了接缝`);
    }
    await this.beginManagedWork();
  }

  /**
   * 排进 lifecycle actor。**幂等串行**：并发调用排队，不各跑一半；前一个失败也不阻塞后面的
   * （链上两支都接住，失败由各自的调用方拿到）。
   */
  private runLifecycle<T>(work: () => Promise<T>): Promise<T> {
    return this.enqueueLifecycle(work).promise;
  }

  /** 入队并**发一张票**：调用方据此判断「我还是不是队尾」，决定能不能让后来者共享自己的 promise。 */
  private enqueueLifecycle<T>(work: () => Promise<T>): { ticket: number; promise: Promise<T> } {
    const ticket = ++this.lifecycleSeq;
    this.lastQueuedTicket = ticket;
    const promise = this.lifecycleChain.then(work, work);
    this.lifecycleChain = promise.then(
      () => undefined,
      () => undefined,
    );
    return { ticket, promise };
  }

  /**
   * **每个 await 之后、提交任何相位之前都要重问一遍**：`stopping` / `stopped` / `lost` 是吸收态，
   * 进去了就不许被一个还在飞的 transition 写回 running。写入格不再是 installed 时同理——那说明
   * 租约已经交还或丢失，这一代 Agent 不该再自己动。
   */
  private assertTransitionAlive(who: string): void {
    if (this.leaseLostError !== null || this.phase === "lost") {
      throw new Error(`${who}：已丢失 single-writer 租约，拒绝继续（${this.leaseLostError?.message ?? "lost"}）`);
    }
    if (this.phase === "stopping" || this.phase === "stopped") throw new Error(`${who}：Agent 正在收摊或已停（${this.phaseLabel}）`);
    if (this.gate !== undefined && this.gate.cell.state() !== "installed") {
      throw new Error(`${who}：写入格不是 installed（${this.gate.cell.state()}）——租约已交还或丢失`);
    }
  }

  /**
   * 「开始自己动」：Schedule 补跑 + timer、Dream 与 Inbox consumer 的开关、business gate 打开。
   * `start()`（immediate）、`activate()`、`resumeManagedWork()` 三条路共用这一段——**只有 phase 切成 running
   * 之后才算真的在跑**，producer 也才在那之后启动。
   */
  private async beginManagedWork(): Promise<void> {
    // 补跑的写只走 managed-activation（lane 表）：Schedule catch-up 的 delivery / cursor / expired 都在
    // 这条 lane 上，timer 不用它。**business 仍关着**——判据是 OR，先开 business 这条 lane 就形同虚设。
    // inbox 已封账（`enterInboxFailure`）就不起：提醒经 inbox 投递，起来也只是每拍被拒（暂停后恢复走的是这里）
    if (this.schedule !== undefined && this.inboxFailure === null) {
      const closeActivation = this.gate?.openLane("managed-activation");
      try {
        await startSchedule(this.schedule);
      } finally {
        closeActivation?.();
      }
    }

    // **catch-up 是异步的，这中间可能已经 stop() 或丢锁**——上一版无条件往下写 running，
    // 于是一个已经释放了 Lease 的 Agent 被写回 running、timer 也起来了（实测）。提交之前重问一遍。
    this.assertTransitionAlive("beginManagedWork");

    // 补跑做完、lane 关上，才进入「正常在跑」的写
    this.gate?.setActiveBusinessMode("open");
    this.intake.reopenAfterReconfiguration();

    // 常驻行为：**「常驻」在机制上的全部区别就是这两条**——会自己醒（消费 inbox）、会自己整理（dream）。
    // 打开必须在恢复之后：先开的话，dream 可能在 session 还没灌进来时就跑起来。
    if (this.memory !== undefined) this.autoDream = true;
    this.autoConsumeInbox = true;
    this.startInboxPoll();

    this.restoredReason = null;
    this.setPhase("running");
    // 起来了、还没活干：别人现在问它，它能马上答。**必须在 phase 变 running 之后**——
    // publishPhase 的守卫只在 running 时写盘，此前这句排在前面等于没写（review 2026-09-07）
    this.publishPhase("idle");

    // **恢复出来的那批要真的被吃掉。** 只把开关拨到 true 是不够的：它只在「下一次有事投进来」时才生效，
    // 没有后续事件的话，恢复的事实会永远躺在队列里（实测；此前的测试是手动调 `consumeInbox()` 才绿的）。
    // 不 await：`start()` 的语义是「起来了」，不是「把积压都跑完了」。
    if (this.inbox.pendingCount > 0) void this.consumeInbox();
  }

  /**
   * 收摊：把还没看过的那段记忆材料补提取一次（最多 `DEFAULT_EXTRACT_DRAIN_MS`）→ drain/abort 受管活动 →
   * 等 pending durable write settle → 释放 lease。
   *
   * **Store 面上没有 flush**：`write()` resolve 即持久，所以这里等的是
   * 那些还没 settle 的 write，不是「调一个 flush 方法」。
   */
  async stop(): Promise<void> {
    return this.stopWith("requested");
  }

  /**
   * `cause` 进相位记录（`→ stopping` 的 cause）。宿主要停（requested）先补提取一次；handoff 让位不补——有人在等这把锁（`watchHandoff`）。
   */
  private async stopWith(cause: "requested" | "handoff"): Promise<void> {
    const drainMemory = cause === "requested";
    // 外层只做同操作的 in-flight 共享；**幂等（phase === "stopped"）由 `doStop()` 在 actor 内判**——
    // 在外层判等于读入队那一刻的旧相位。共享同样要求「那次 stop 仍是队尾」（理由同 `start()`）。
    if (this.stopInFlight !== undefined && this.stopInFlight.ticket === this.lastQueuedTicket) {
      return this.stopInFlight.promise;
    }
    const { ticket, promise } = this.enqueueLifecycle(() => this.doStop(drainMemory, cause));
    this.stopInFlight = { ticket, promise };
    this.syncAvailability();
    try {
      await promise;
    } finally {
      if (this.stopInFlight?.ticket === ticket) this.stopInFlight = undefined;
      this.syncAvailability();
    }
  }

  private async doStop(drainMemory: boolean, cause: "requested" | "handoff"): Promise<void> {
    // **启动一定已经收干净了**：start / activate / pause / resume / stop 排在同一条 lifecycle actor 上，
    // 轮到 stop 时前面那个 transition 必然已经 settle。上一版靠 `await this.startInFlight` 自己等，
    // 那在「stop 先入队、start 后入队」时会死等一个还没轮到的 promise。
    if (this.phase === "stopped") return; // 等的过程中被别人停掉了
    // 退出前补提取一次（2026-11-03）：**必须排在改相位之前**——理由见 `drainExtract`。
    // 不补的话，最后一句答完就退出，那一轮永远不会被提取（续会话时游标直接设到末尾）。
    if (drainMemory) await this.drainExtract();
    this.setPhase("stopping", { cause }); // 吸收态：从这里起任何在飞的 transition 都不许再写回 running

    // **收摊期间租约还在手上，`this.lease` 就不能提前清掉。**
    // 上一版在这里就置 undefined，于是 `watchLease` 的过期判据（`this.lease !== lease`）
    // 把「收摊途中真的丢了锁」误判成「已经正常还回去了」而直接 return——不 seal、不 abort，
    // 于是 `dispose()` 的最终写（tasks / session / inbox）照样写进已经归别人的状态根。
    // 这是 single-writer 那条不变量在收摊路径上的最后一块（2026-08-24 第四轮 review）。
    // 清空挪到 `release()` 之前那一刻：从那时起这把租约才真的不属于本 Agent。
    const lease = this.lease;

    // **释放与状态复位必须发生，无论收摊是否抛错**：lease 若不还回去，状态根会被一个
    // 已经停了的进程永久占住——实测过（注入一个抛错的 disposable，`stop()` reject，
    // 之后第二次 acquire 一直拿不到）。所以这里先各自捕获，最后再决定抛哪个。
    // shutdown 不走 `draining`（那是 handoff 的接缝）：同一段里直接把 active business 关掉、
    // 打开 lifecycle-finalization——abort terminal、session settle/seal、尾写都只走这条 lane。
    // **只有写入格还 installed 时才开这条 lane**：启动失败或丢锁之后格子已 revoke，那时 stop() 仍要把资源关干净，
    // 但一个字节都不该再写状态根。
    const gateUsable = this.gate !== undefined && this.gate.cell.state() === "installed";
    if (gateUsable) {
      this.gate?.setActiveBusinessMode("closed");
      this.gate?.openLane("lifecycle-finalization");
    }

    // **三类错误各收各的**：收摊、lifecycle fence、释放。上一版 fence 失败在 `shutdownError !== null` 时被直接丢弃，
    // 最终只看得到 dispose 那条（实测）。全部执行完之后：一个原样抛，多个 AggregateError。
    const errors: unknown[] = [];
    let shutdownError: { readonly e: unknown } | null = null;
    try {
      // **收摊的全部顺序在 `dispose()` 里**：停新活动 → 等全部落盘 settle → 关一次存储。
      // 这里不再另外补 `settleWrites()` / `sessionService.settle()`——它们排在 `dispose()`
      // 之后就等于排在 `close()` 之后，那正是上一版的 P0。
      await this.dispose();
    } catch (e) {
      shutdownError = { e };
    }
    this.setPhase("stopped");

    let releaseError: { readonly e: unknown } | null = null;
    if (shutdownError !== null) errors.push(shutdownError.e);
    try {
      // **固定顺序**：revoke cell + 关根闸 → 再 release。这三步之间禁止任何 state-root I/O，
      // 所以 revoke 必须排在 release 之前——反过来的话，锁已经归别人而本进程的 view 还写得进去。
      this.gate?.revoke();
      this.lease = undefined; // 从这一刻起才不再持有：`watchLease` 之后收到的信号确实过期了
      await lease?.release();
    } catch (e) {
      releaseError = { e };
    }

    // **释放失败绝不能吞**：吞了的话调用方以为安全收摊，而 `.lock` 可能还躺在状态根里，
    // 下一个进程永远起不来（实测过 stop() 照样 resolved）。
    if (releaseError !== null) {
      const e = releaseError.e;
      errors.push(
        new Error(
          `收摊完成但 single-writer 锁没释放掉：${e instanceof Error ? e.message : String(e)}` +
            `——状态根可能仍被占着，需人工确认`,
          { cause: e },
        ),
      );
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `stop() 收摊有 ${errors.length} 处失败（收摊 / 释放）`);
  }

  /**
   * 丢锁善后。顺序不可调换：
   * ① 停止一切持久化 → ② abort 当前工作 → ③ 拒绝新工作 → ④ 发错误事件。
   *
   * **不能 drain**：drain 的定义是「做完手上的事」，而做完必然要写盘——那正是 ① 禁止的。
   */
  /**
   * **有人在等这把锁就让开**（2026-09-07 用户拍板：人优先，后台让位）。
   *
   * 只有 `preemptible` 的实例会收到这个信号（锁的实现只给它们一个会 settle 的 Promise）。
   * 收到之后：① `pauseManagedWork()` 排空——不接新活、做完手上那条（含它那批 inbox 的 ack）、等后台与写入落定；
   * ② `stop()` 收摊、release。**不是丢锁**：丢锁（`watchLease`）是「已经不归我了，一个字都不许再写」，
   * 让位是「我还在，做完手上的事再交出去」。
   *
   * 排空有时限 `HANDOFF_DRAIN_MS`：等锁的人最多等 `HANDOFF_TIMEOUT_MS`，人优先。到点还没做完就中止
   * 在跑的 run 与后台任务（outcome 的理由是 `handoff`）；被中止的那批 inbox 消息不 ack，盘上留着，
   * 接手的一方恢复时重投——那条消息在 transcript 里会出现两次（一次被中止、一次做完），不会丢。
   *
   * 让出去之后本实例就完了：它本来就是为了处理一条消息被叫醒的，交出去也就没事可干。
   */
  private async watchHandoff(lease: Lease): Promise<void> {
    const requested = lease.handoffRequested;
    if (requested === undefined) return;
    const by = await requested;
    if (this.lease !== lease) return; // 已经正常 release 过了，这条信号过期
    this.reportDiagnostic({ code: "lease_handoff", message: `${by.by} 要这一段的写入权，做完手上的活就让给它` });
    this.handingOff = true;
    const cancelDeadline = this.clock.setInterval(() => {
      cancelDeadline();
      this.reportDiagnostic({ code: "lease_handoff_deadline", message: `${HANDOFF_DRAIN_MS}ms 内没做完手上的活：中止它，交出写入权` });
      this.activeRun?.abortController.abort(new AbortReason(ABORT_REASON.handoff));
      void killAllBackground(this.background.tasks);
    }, HANDOFF_DRAIN_MS);
    try {
      await this.pauseManagedWork({ reason: "handoff" });
    } catch (e) {
      // 相位已经不是 running（正在收摊 / 已丢锁）：交给下面的 stop 判幂等
      this.reportDiagnostic({ code: "lease_handoff_drain_failed", message: errText(e) });
    } finally {
      cancelDeadline();
    }
    // 不补提取：人优先，后台让位（2026-09-07）——不为记忆让等锁的人多等。被叫醒的会话处理的是 inbox 消息，
    // 没有用户亲口说的话，本来也过不了提取的门槛
    await this.stopWith("handoff");
  }

  private async watchLease(lease: Lease): Promise<void> {
    const error = await lease.lost;
    if (this.lease !== lease) return; // 已经正常 release 过了，这条信号过期
    // **同步立吸收态**：不排队、不等在飞的 transition——它们会在自己的下一个 await 之后看到 lost 而拒绝提交。
    // ① 的第一刀是 revoke：状态根已经不归本进程，loss fence **不得补 flush**（比只 seal session 硬：
    // 任务清单、skill、inbox 也一起封）。
    this.gate?.revoke();
    this.sessionService?.seal(); // ①
    this.persistSealed = true; // ① 的另一半：任务清单与 skill 落盘也是持久化，此前它们没被封
    this.leaseLostError = error; // ③ 的开关，先置上免得 abort 触发的收尾又开新活
    this.syncAvailability();
    this.setPhase("lost", { cause: "lease_lost" });
    this.intake.closeForReconfiguration(); // 新的 steer / followUp 不再 accepted
    this.abort(ABORT_REASON.leaseLost); // ②
    // admission 关门：排队的 rejected(lease-lost)，在跑的（含整理）abort 并**等它真停**——
    // 不等的话，租约已经归别人、旧 dream 还在往 memory 里写。
    // 剩下的善后**整段**排进同一次 actor work：与 stop / transition 不交错，中间也不给别的 transition 插空
    await this.runLifecycle(async () => {
      // 自己动的东西先停：轮询与闹钟不能在失权之后继续读盘、写 schedules.json（review 2026-09-07：此前善后链没停它们；
      // 与 dispose 的写法同形——stopSchedule 只挡后续，还要等在飞的那一拍）
      this.stopInboxPoll();
      if (this.schedule !== undefined) {
        stopSchedule(this.schedule);
        await settleTick(this.schedule);
      }
      await this.admission.close("lease-lost");
      await this.settleHostCalls(ABORT_REASON.leaseLost);
      await this.settleDream();
      this.reportDiagnostic({ code: "lease_lost", message: `single-writer 租约丢失：${error.message}` }); // ④
    });
  }

  /**
   * 给任务工具套一层「改完排一次落盘」。**包在工具上而不是在 `TaskMap` 上**：
   * Map 是裸数据（2026-08-05 拍定的形态），没有改动通知；而工具是 Agent 自己注册的，
   * 这里正好是它知道「刚才可能改了」的唯一确定点。
   *
   * 无论成败都标脏：失败的 `TaskUpdate` 也可能已经改了一半，多写一次盘不亏。
   */
  /** `start()` 的「发现 Skills」：读 `skillStore` 里每个 `<name>/SKILL.md`。逐文件容错，见调用处注释。 */
  private async discoverSkills(store: StorageDir): Promise<void> {
    let keys: string[];
    try {
      keys = await store.list("");
    } catch (e) {
      // 整个目录列不出来才是启动级的问题——那不是「一个坏 skill」，是端口坏了
      throw new Error(`skill 目录列不出来：${errText(e)}`, { cause: e });
    }
    for (const key of keys) {
      const name = skillNameOfEntry(key);
      if (name === null) continue; // 附件或无关文件
      const diagnostics: Diagnostic[] = [];
      let skill: Skill | null = null;
      try {
        const raw = await store.read(key);
        if (raw === null) continue; // list 与 read 之间被删了——不是错误
        skill = parseSkillText(name, raw, diagnostics, key);
      } catch (e) {
        diagnostics.push({ code: "skill_load_failed", message: errText(e), path: key });
      }
      for (const d of diagnostics) this.reportDiagnostic(d);
      if (skill === null) continue;
      if (this.skills.has(skill.name)) {
        this.reportDiagnostic({ code: "skill_name_clash", message: `skill '${skill.name}' 已在池中，忽略发现的同名`, path: key });
        continue;
      }
      // 附件清单与真实目录一起给：有目录才打得开附件（`skillDir`）
      const prefix = `${name}/`;
      this.skills.set(
        skill.name,
        this.skillDir === undefined
          ? skill
          : { ...skill, dir: `${this.skillDir}/${name}`, files: keys.filter((k) => k.startsWith(prefix) && k !== key).map((k) => k.slice(prefix.length)).sort() },
      );
    }
  }

  /**
   * `skill_create` 的落盘（`onCreate`）：进池之后写 `<name>/SKILL.md`。
   * 保真兜底——写出去读回来必须逐字相等，否则**宁可不写**（校验本该已挡住，
   * 这里红了是校验漏了一种情况，也要报出来）。
   *
   * **租约门只在 `guardedSkillCreate` 入口查一次，这里不重查**：从入口到 `store.write`
   * 之间（`createSkill` → `onCreate` → 本函数）没有任何 await，重查永远看到同一个状态——
   * 第一版在这里放了一道「写前重检」，证伪时摘掉零红，那就是死代码，还在注释里声称一个
   * 不存在的窗口。Task 落盘需要执行点重检是因为它**排队**（写链尾），这里不排队。
   * 将来若有人在 `onCreate` 之前插了 await，这条注释就是要回来重新审视的地方。
   */
  private async saveSkill(name: string): Promise<void> {
    const store = this.skillStore;
    const skill = this.skills.get(name);
    if (store === undefined || skill === undefined) throw new Error(`skill '${name}' 刚创建却不在池里`);
    const unfaithful = roundTripError(skill);
    if (unfaithful !== null) throw new Error(`拒绝落盘：${unfaithful}`);
    await store.write(skillEntryPath(name), serializeSkill(skill));
  }

  /**
   * 给 `skill_create` 套单写者租约门：**没有租约就不许进池**，在 `inner` 之前拦——
   * 这里能做到「零副作用地拒绝」（Task 工具做不到，它的 inner 先改 map），就不留局部生效。
   * 别的 skill 工具原样返回。
   */
  private guardedSkillCreate(tool: AgentTool): AgentTool {
    if (tool.kind !== "model" || tool.name !== "skill_create") return tool;
    const inner = tool.execute.bind(tool);
    return {
      ...tool,
      execute: async (params: never, ctx: never) => {
        if (!this.persistAllowed) {
          return toolError(`${NO_LEASE_MESSAGE} The creation was **not** performed (nothing was added to the pool). Do not retry; tell the user.`);
        }
        return inner(params, ctx);
      },
    } as AgentTool;
  }

  /**
   * 给四个内核 Task 工具套一层：**返回成功之前先把改动写到盘上**。
   *
   * 上一版只在 `finally` 里排一个 microtask 就返回成功，于是慢 Store 下模型收到
   * 「已建 N 条」而盘上什么都没有（review 第 1 条实测 `persisted:false`）。
   * 现在 `await flushTasks()`——**写失败就不能再说成功**，改成 toolError 让模型看见。
   *
   * `inner` 抛错时也要落盘：它可能已经改了一部分（比如批量建任务建到一半），
   * 那些改动不该因为这次调用失败就留在内存里。
   */
  private persistingTaskTool(tool: AgentTool): AgentTool {
    if (tool.kind !== "model" || this.taskStore === undefined) return tool;
    const inner = tool.execute.bind(tool);
    return {
      ...tool,
      execute: async (params: never, ctx: never) => {
        let result: AgentToolResult;
        try {
          result = await inner(params, ctx);
        } catch (e) {
          // 已发生的改动仍要落盘；这次调用的失败照原样往上抛
          void this.flushTasks().catch((err: unknown) =>
            this.reportDiagnostic({ code: "tasks_persist_failed", message: errText(err) }),
          );
          throw e;
        }
        try {
          if ((await this.flushTasks()) === "cancelled") {
            // **取消不是成功**：没拿到单写者租约（还没 `start()`）或已经丢了它，
            // 这一笔根本没写出去。回执必须说出来，否则模型以为清单已经存下了。
            return toolError(
              `The task list **was changed in this process** (the list shows it) but was not written to disk: ` +
                `this agent does not hold the single-writer lease on its state root (it has not started, or the lease was lost). ` +
                `The change will be lost on restart. **Do not retry**: a retry would only create duplicate tasks. Tell the user.`,
            );
          }
        } catch (e) {
          // **措辞必须与真实状态一致**：`inner` 已经把清单改了，回执却说「没有生效」，
          // 而清单里那条任务明明在——模型据此重试就会建出重复任务
          // （2026-08-24 第二轮 review 的第 2 条，实测 `isError:true` 而 `total:1`）。
          // 这里选的是**如实说明局部生效**，不是回滚：回滚要给并行工具调用做序列化，
          // 而且 `inner` 的副作用不止 Map 一处（id 计数器等），假装能整个撤销才是更大的谎。
          return toolError(
            `The task list **was changed in this process** (the list shows it) but could not be written to disk: ${errText(e)}. ` +
              `The change will be lost when this process restarts. **Do not retry**: a retry would only create duplicate tasks. ` +
              `Tell the user.`,
          );
        }
        return result;
      },
    } as AgentTool;
  }

  /**
   * 现在允不允许**自动**落盘任务（`ObservedTaskMap` 的挂钩与工具路径都问它）。
   *
   * 三条，缺一不可（2026-08-24 第二轮 review 的第 1 条，两条复现都是真的）：
   *   · 丢锁 → **永久**不许。租约归了别人，新 holder 可能已经在写同一份文件。
   *   · 受生命周期管 → **只有 running**。`createAgent()` 之后、`start()` 之前根本还没拿锁，
   *     那时写 `tasks.json` 就是在没有单写者资格的情况下动状态根；`stop()` 之后锁已经还了，
   *     同理。
   *   · 不受管的裸 `new Agent()`（没锁也没 session）→ 一直允许：它本来就不在单写者语义里。
   *
   * **收摊那一笔不走这里**——`dispose()` 直接调 `enqueueTaskWrite()`，它只看 seal。
   * 那时 phase 已经是 `stopping`，但 lease **还在手上**（`stop()` 先 dispose 再 release），
   * 所以那一笔是合法的，也是必须的（不写就丢清单）。
   */
  private get taskAutoWriteAllowed(): boolean {
    return !this.taskPersistSuppressed && this.persistAllowed;
  }

  /**
   * **运行期**的持久化许可——任何「工具跑着跑着要写状态根」的路径都问它
   *（任务的自动写、`skill_create` 的落盘）。三条：丢锁后永久不许；受生命周期管时只有
   * `running`；配了 `stateLock` 就必须真的持有租约（从没 `start()` 过的 Agent 拿不到）。
   * 不受管的裸 `new Agent()` 一直允许——它本就不在单写者语义里。
   */
  private get persistAllowed(): boolean {
    if (this.persistSealed) return false;
    if (this.lifecycleManaged && this.phase !== "running") return false;
    return this.stateLock === undefined || this.lease !== undefined;
  }

  /**
   * **收摊那一笔**（`dispose()` 直接调 `enqueueTaskWrite()`）允不允许写。
   *
   * 比 `taskAutoWriteAllowed` 宽一档——它必须允许 `stopping`，那时 phase 已经不是 running
   * 而租约还在手上，不写就丢清单。但**宽的只有 phase 这一项**：
   *
   * · 配了 `stateLock` → **必须真的持有租约**。上一版只看 seal，于是从没 `start()` 过的
   *   Agent（压根没拿过锁）一 `dispose()` / `stop()` 就往状态根写一次——越权，实测复现。
   *   seal 只在「拿到过又丢了」时才置上，拦不住「从没拿到过」。
   * · 没配 `stateLock` → 本来就没有单写者语义，照写。
   */
  private get taskFinalWriteAllowed(): boolean {
    if (this.persistSealed || this.taskPersistSuppressed) return false;
    if (this.stateLock === undefined) return true;
    return this.lease !== undefined;
  }

  /**
   * 把当前快照写到盘上——**串在写链尾**，前一笔 settle 之前不会开始下一笔。
   *
   * 并发地写全量快照会乱序覆盖：慢 Store 下新快照先落、旧快照后落，旧的把新的盖掉
   * （2026-08-24 review 第 2 条，用「第一笔阻塞、第二笔立刻完成」的 Store 复现过）。
   * 快照在**执行那一刻**取，所以排队期间的后续改动会被这一笔顺带写掉——那是合并，不是丢失。
   */
  private enqueueTaskWrite(): Promise<TaskWriteOutcome> {
    const store = this.taskStore;
    if (store === undefined || !this.taskFinalWriteAllowed) return Promise.resolve("cancelled");
    // **执行前再查一次**：排队时还持有租约、轮到自己时已经丢了，是完全可能的时序。
    // 只在排队时查等于「查了个过期的事实」——这一笔就会写进别人正在写的文件。
    const doWrite = async (): Promise<TaskWriteOutcome> => {
      if (!this.taskFinalWriteAllowed) return "cancelled";
      await saveTasks(this.tasks, store);
      return "written";
    };
    // 前一笔失败**不许断链**：断了之后所有后续写都不会发生，而且是静默的
    const write = this.taskWriteTail.then(doWrite, doWrite);
    this.taskWriteTail = write.then(
      () => undefined,
      () => undefined,
    );
    // **留一份没被吞掉错误的**给 `flushTasks()`。`taskWriteTail` 两支都转成 resolve
    // （断链会让后续写全部静默消失），拿它当「上一笔的结果」就等于永远说成功——
    // 实测过：写抛错而工具照样回执 isError:false。
    // 这里先挂一个空 handler 只为**标记 handled**（防 unhandled rejection 报警），
    // 原 promise 仍然可以被 await 并抛出。
    void write.catch(() => undefined);
    this.taskLastWrite = write;
    return write;
  }

  /**
   * 排一笔落盘并返回它。**同一拍里的多次改动合并成一笔**——重复调用拿到的是同一个 promise，
   * 所以「map 改动的自动挂钩」与「工具等落盘」走的是同一笔写，不会各排各的。
   */
  private schedulePersistTasks(): Promise<TaskWriteOutcome> {
    if (this.taskStore === undefined || !this.taskAutoWriteAllowed) return Promise.resolve("cancelled");
    if (this.taskPending !== undefined) return this.taskPending;
    const queued = Promise.resolve().then((): TaskWriteOutcome | Promise<TaskWriteOutcome> => {
      this.taskPending = undefined;
      // **排队与执行之间状态会变**：这一拍里可能刚 `stop()` 完、或刚丢了锁。
      // 排队时那次检查只说明「当时可以」。
      if (!this.taskAutoWriteAllowed) return "cancelled";
      return this.enqueueTaskWrite();
    });
    this.taskPending = queued;
    // 收摊要等它：`pendingWrites` 收的是**已处理过 rejection 的**那份，
    // 否则 `stop()` 里的 allSettled 之外还会多出一个 unhandled rejection。
    const tracked: Promise<void> = queued
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => this.pendingWrites.delete(tracked));
    this.pendingWrites.add(tracked);
    return queued;
  }

  /**
   * 等「此刻为止的全部改动」都落盘，并**如实说出结果**。**工具返回成功之前走这一步。**
   *
   * 返回 `"cancelled"` 而不是 resolve 掉，是 2026-08-24 第三轮 review 的那条：
   * 上一版把「成功写完」与「因为丢锁/没拿锁而取消」都表示成 resolve，
   * 于是工具照样回执成功——**取消不是成功**，盘上什么都没有。
   *
   * 顺序有讲究：
   *   · 有排队的那笔 → 等它（它自己会在执行点重查一次 seal）；
   *   · 没有排队但**此刻不允许写** → 就是被取消了，别拿上一笔的成功冒充这一次；
   *   · 都不是 → 等上一笔的真实结果；连上一笔都没有 = 没有欠账，算写完。
   */
  private flushTasks(): Promise<TaskWriteOutcome> {
    if (this.taskPending !== undefined) return this.taskPending;
    if (!this.taskAutoWriteAllowed) return Promise.resolve("cancelled");
    return this.taskLastWrite ?? Promise.resolve("written");
  }

  /* ───────────── 会话面 ───────────── */

  /**
   * 切工作目录（2026-09-03 用户拍板：worktree 隔离走 core 的口，**会话不断**）。
   * 只换 `AgentState.workspace` 并入账一条 `workspace` entry——resume 以最后一条为准；`SessionInfo.workspace`
   * （会话开在哪）不动，那是会话身份的一维（`--continue` 按它找）。
   * **不守 idle**：调用方通常是工具（`worktree_enter`），它就在轮中途。生效点是下一次工具执行
   * （loop 每次执行都现读 `workspace`，见 `createLoopConfig`）与下一轮的 prompt 装配（本轮 system 已冻结）。
   * core 不解释路径：是不是目录、存不存在由调用方先看；这里只拒空串。
   *
   * **记忆的 project 层不跟着换**（2026-09-07 用户拍板）：同一个仓库换个 worktree 路径就换一套
   * 项目记忆，不是想要的行为。那一层在 `start()` 里按盘上权威的 workspace 定死一次，此后不动。
   */
  async setWorkspace(workspace: string): Promise<void> {
    if (typeof workspace !== "string" || workspace === "") {
      const text = "workspace 必须是非空字符串（宿主给绝对路径）";
      this.noteRequestRefused("equip", "empty_workspace", text, { field: "workspace" });
      throw new Error(text);
    }
    if (workspace === this._state.workspace) return;
    // 入账（`workspace` entry）在 `persist()` 里，与消息同一条路：先归约、再落盘、再告诉订阅方
    await this.processEvents({ type: "workspace_changed", workspace });
  }

  /* ───────────── 私有：运行 ───────────── */

  /**
   * 用户输入进 transcript 的**唯一准入口**：初始 prompt、steering、followUp 三条路都从这里过
   * `userPromptSubmit` 拦截，事件的 `source` 由入口如实标（human / steer / followUp），不从消息上猜。
   * patch → 改写正文后的消息才进 transcript；block → 不进 transcript，记一条 `user_prompt_blocked` 诊断
   * ——队列里那条消息就此结清，不会静默消失也不会偷偷转成别的入口。
   * 上一版只在初始 prompt 拦、steer/followUp 直接进 transcript，而且把 followUp 记成了 "human"。
   */
  private async admitUserMessages(
    messages: readonly AgentMessage[],
    source: "human" | "steer" | "followUp",
  ): Promise<{ admitted: AgentMessage[]; blocked: number }> {
    const admitted: AgentMessage[] = [];
    let blocked = 0;
    for (const m of messages) {
      if (m.role !== "user") {
        admitted.push(m);
        continue;
      }
      const text = textOf(m);
      const r = await this.hooks.intercept({ type: "userPromptSubmit", text, source }, this.hookContext("user"));
      // 这道门（`INPUT_USER_PROMPT_SUBMIT`）每条输入交一个决定：拦下 / 改了这句话 / hook 出错当它没说话 / 放行（不记）。
      // 输入是哪条、走哪个口是标识进 attrs；hook 给的理由与出错原文进 note（只在 content 档）；改动前后的话是正文，不进决定
      const inputId = inputIdOf(m);
      const failed = hookFailuresOf(r);
      const attrs = { channel: source, ...(inputId !== undefined ? { inputId } : {}), ...failed?.attrs };
      const decided = (decision: Decision): void => probeAgent(this.agentProbeNow(), { kind: "decision", decision });
      if (r.decision === "block") {
        blocked += 1;
        decided(decide({ point: INPUT_USER_PROMPT_SUBMIT, outcome: "reject", reason: "blocked", by: "hook", attrs, ...(r.reason !== undefined ? { note: r.reason } : {}) }));
        this.reportDiagnostic({
          code: "user_prompt_blocked",
          message: `userPromptSubmit（${source}）被 hook 拦下，未进 transcript：${r.reason ?? "无理由"}`,
        });
        continue;
      }
      if (r.event.text !== text) decided(decide({ point: INPUT_USER_PROMPT_SUBMIT, outcome: "rewrite", reason: "patched", by: "hook", attrs, ...(failed !== null ? { note: failed.note } : {}) }));
      else if (failed !== null) decided(decide({ point: INPUT_USER_PROMPT_SUBMIT, outcome: "degrade", reason: "hook_failed", by: "hook", attrs, note: failed.note }));
      else decided(decide({ point: INPUT_USER_PROMPT_SUBMIT, outcome: "pass", attrs }));
      admitted.push(r.event.text === text ? m : withUserText(m, r.event.text));
    }
    return { admitted, blocked };
  }

  private async runPromptMessages(
    messages: AgentMessage[],
    options: { source?: "human" | "steer" | "followUp" } = {},
  ): Promise<AgentRunResult> {
    return this.admitUserRun(this.foregroundExecutor(messages, options.source ?? "human"));
  }

  private async runContinuation(): Promise<AgentRunResult> {
    return this.admitUserRun(async (scope, signal) =>
      runAgentLoopContinue(
        await this.createContextSnapshot(scope),
        this.createLoopConfig(scope),
        (e) => this.processEvents(e),
        signal,
        scope.modelBinding.streamFunction,
        this.loopProbesNow(),
      ),
    );
  }

  /** 前台 run 的执行体：准入（userPromptSubmit）→ 起循环。prompt 与 Inbox 共用，只有 source 不同。 */
  private foregroundExecutor(messages: readonly AgentMessage[], source: "human" | "steer" | "followUp"): RunExecutor {
    return async (scope, signal) => {
      const { admitted, blocked } = await this.admitUserMessages([...messages], source);
      if (admitted.length === 0 && blocked > 0) {
        // 全部被拦下：**不进 transcript、不起循环**——没有 agent_start，也就没有半截 run。
        return { outcome: { kind: "aborted", reason: `userPromptSubmit（${source}）被 hook 拦下` }, messages: [] };
      }
      // 先组装（记忆正文段此刻冻结或复用），再看记忆是否已变：变了就在本 run 的输入前追加一条，
      // system 与 prompt 消息都不动——请求只在末尾长，缓存不断。续跑（`runContinuation`）不追加：它接的是被打断的那个 run。
      const context = await this.createContextSnapshot(scope);
      const update = await this.memoryUpdate();
      return runAgentLoop(
        update === null ? admitted : [update, ...admitted],
        context,
        this.createLoopConfig(scope),
        (e) => this.processEvents(e),
        signal,
        scope.modelBinding.streamFunction,
        this.loopProbesNow(),
      );
    };
  }

  /**
   * 拒绝新工作的三道检查——prompt / continue / consumeInbox 在 enqueue 之前**同步**调。
   * 它们是**所有 run 入口的必经处**；挂在某一个入口上就会漏掉别的路。
   */
  /**
   * Inbox 的 ack 无法裁决（indeterminate）：状态根处于不确定状态，**本进程不得自行解封**。
   * 关掉 inbox 消费与自动整理、拒绝新工作，并把失败落进 `state.lastError`——它是可见的，不是一条会被刷掉的通知。
   */
  private enterInboxFailure(error: InboxAckError): void {
    if (this.inboxFailure !== null) return;
    this.inboxFailure = error;
    this.autoConsumeInbox = false;
    this.autoDream = false;
    // 闹钟也停（2026-11-13）：到期的提醒要经 inbox 投递，封账之后每一拍都必然被拒——此前每秒一条 schedule_fire_failed，
    // 直到重启。在飞的那一拍照常收尾；重启重新裁决时 schedule 随 managed work 一起起来
    if (this.schedule !== undefined) stopSchedule(this.schedule);
    // 直写 lastError 是 `events.ts` 文件头登记的例外：此刻 ticket 仍在，清掉它的那一拍发 availability_changed，
    // reason 带的就是这条消息
    this._state.lastError = { source: "internal", code: "internal", retryable: false, message: error.message };
    this.reportDiagnostic({ code: "inbox_indeterminate", message: `${error.message}——已停止接受新工作，需重启重新裁决` });
    this.syncAvailability();
  }

  /**
   * **接不接新工作，只有这一份判据**（`acceptsWork` / `assertAcceptsWork()` / `prompt()` 共用）。
   *
   * 拆出来的理由是它曾经散成三份：`prompt()` 自己查一遍重入、`assertAcceptsWork()` 查其余四组、
   * 而外面的壳子（TUI）只能从 `status` 之类的公共读**猜**——猜到第四轮还差一个 Inbox ack 窗口
   *（`closeRun()` 已置 `status = "idle"`，`inboxTicketOutstanding` 要等 `ackBatch()` 裁决才清，
   * 这中间 `prompt()` 照拒）。判据散着就必然有人对不齐，所以收成一处、并开一个只读面出去。
   *
   * @returns 拒绝：原因码（`AGENT_REQUEST` 的前八个）与给调用方的那句话（从原因派生）；`null` = 现在可以起一轮新 run。
   * 顺序即优先级，与拆分前逐条一致。
   *
   * **判据的每个输入，写它的地方都要紧跟一句 `syncAvailability()`**，订阅方才收得到 `availability_changed`。
   * 这是纪律不是门：`processEvents()` 每次归约后也核对一次兜底，漏掉的写点最迟在下一个事件时被发现。
   */
  private refuseWorkReason(): WorkRefusal | null {
    if (this.activeRun !== undefined || this.userRunPending) {
      return { reason: "busy", text: "Agent 正在处理上一个 prompt；用 steer() 或 followUp() 入队，或等它跑完" };
    }
    if (this.inboxTicketOutstanding) {
      // Inbox 的一批从 reserve 到 ack 裁决之间不接新工作：裁决可能是「整批重放」或「封账本」，
      // 新 run 抢在那之前执行会把运行顺序弄坏。
      return { reason: "inbox_pending", text: "Inbox 的一批还在等 ack 裁决，暂不接受新工作——裁决出来之后再试" };
    }
    return this.unavailableReason();
  }

  /**
   * `refuseWorkReason()` 去掉「正忙」的两条：agent 还在不在、能不能干活。只读的宿主调用（`callTool`）忙的时候也收，
   * 但收摊、丢锁、没激活时一样不收——判据只有这一份，分成两段。
   */
  private unavailableReason(): WorkRefusal | null {
    if (this.inboxFailure !== null) {
      return { reason: "inbox_failed", text: `Inbox 账本无法裁决，拒绝新工作：${this.inboxFailure.message}` };
    }
    // 丢锁后拒绝新工作
    if (this.leaseLostError !== null) {
      return { reason: "lease_lost", text: `已丢失 single-writer 租约，拒绝新工作：${this.leaseLostError.message}` };
    }
    // **收摊一开始就不接活，受不受生命周期管都一样。**
    // 上一版把这一整段挂在 `lifecycleManaged` 下面，于是低层 `new Agent()` 停掉之后
    // `acceptsWork` 仍报 true，而 `prompt()` 早已被 admission 拒（`run 被 admission 拒绝：stopping`）——
    // 这正好破了这个 API 自己承诺的「与 `prompt()` 同真同假」（review 六轮 P1 实测）。
    // 顺序与 `ingressGate()` 一致：**stopping 先判**，因为 `stop()` 内部一定会调 `dispose()`，
    // 先判 disposeInFlight 会把整个收摊过程报成 runtime-disposed。
    if (this.quiescing || this.stopInFlight !== undefined || this.phase === "stopping") {
      return { reason: "stopping", text: "Agent 正在停止（stopping），不接受新工作" };
    }
    if (this.disposeInFlight !== undefined || this.phase === "stopped") {
      return { reason: "stopped", text: "Agent 已收摊（runtime-disposed），不接受新工作：要新的实例请重新装配" };
    }
    // 同理，这几个相位也与「有没有锁」无关：pausing 是 handoff 的 drain 接缝、restored 持锁但还没激活、
    // lost 是租约已经归别人。低层 Agent 走到这几个相位一样不能起 run。
    if (this.phase === "pausing" || this.phase === "restored" || this.phase === "lost") {
      return { reason: "not_running", text: `Agent 当前状态是 ${this.phaseLabel}，不接受新工作` };
    }
    // **带持久化装配的 Agent 还要求恰好 running**：`new` / `starting` 时锁可能还没拿到、也可能随后回退。
    // 没有这条时实测过：旧 Agent stop() 之后、另一个 holder 已经拿到锁，旧 Agent 仍能写进两条 session message——单写者当场破。
    // 低层 `new Agent()` 不取锁也不恢复，`new` 阶段就能干活——**这是既有语义，唯一保留的那条**。
    if (this.lifecycleManaged && this.phase !== "running") {
      return { reason: "not_running", text: `Agent 当前状态是 ${this.phaseLabel}，不接受新工作（只有 running 才接）` };
    }
    // 声明了「宿主会回答 ask」却没人订阅——在 run 入口就 fail-loud，不能等到 Tool 已经暂停才发现无人回答。
    const permission = this.policySlots.values.permission;
    if (permission.responder === "host" && permission.askTimeoutMs === null && !this.hooks.hasSubscribers()) {
      return { reason: "no_responder", text: 'permission 策略声明了 responder:"host" 且 ask 不超时，但没有任何 subscribeLifecycle() 订阅者——无人回答，拒绝开始 run' };
    }
    return null;
  }

  /** 请求的入口拒了它：抛出给调用方的那句话（不变）。给了 `method` 就同时记一条受理的拒绝（`AGENT_REQUEST`）。 */
  private assertAcceptsWork(method?: string): void {
    const refusal = this.refuseWorkReason();
    if (refusal === null) return;
    if (method !== undefined) this.noteRequestRefused(method, refusal.reason, refusal.text);
    throw new Error(refusal.text);
  }

  /**
   * 一个请求被拒（受理，`AGENT_REQUEST`）：入口是哪个（`method`）、原因码；给调用方的那句话照旧，它进 note（content 档）。
   * Host-internal：装配层（热部署的 reload / requestReload）也经它记，因为那几种拒绝在 `createEcho` 里判。
   */
  noteRequestRefused(method: string, reason: RequestRefusalReason, text: string, attrs: Readonly<Record<string, string>> = {}): void {
    this.noteDecision(decide({ point: AGENT_REQUEST, outcome: "reject", reason, attrs: { ...attrs, method }, note: text }));
  }

  /**
   * 装配层的部件判出的决定（会话面的 `SESSION_SEND`）交到 Agent 的探针上：记成 run 之外的活动。
   * Host-internal：那些部件没有自己的探针，`createEcho` 把它们的 `decided` 出口接到这里。同步、不抛。
   */
  noteDecision(decision: Decision): void {
    probeAgent(this.agentProbeNow(), { kind: "decision", decision });
  }

  /**
   * 一条诊断入账（`agent.diagnostic`，观测白盒化 §7）：Agent 自己的诊断出口经它，装配层（`createEcho`）往 `Echo.diagnostics`
   * 里加的那些也经它（`source: "host"`）。Host-internal。同步、不抛；还没挂观测（构造期）就不记。
   */
  noteDiagnostic(d: Diagnostic, source: "agent" | "host"): void {
    probeAgent(this.agentProbeNow(), { kind: "diagnostic", source, code: d.code, message: d.message, ...(d.path === undefined ? {} : { path: d.path }) });
  }

  /**
   * admission 拒了一个 run（`RUN_ADMISSION`）：关门（收摊 / 丢锁）之后提交的、或排着队被清掉的。admission 自己没有探针，
   * 拒绝都回到这里与 `consumeInbox`，所以在这两处记；`source` 是哪种 run（用户的、还是收件消费的）。
   */
  private noteAdmissionRejected(source: "user" | "inbox", reason: Extract<AgentAdmissionResult, { kind: "rejected" }>["reason"]): void {
    const why = reason === "lease-lost" ? "lease_lost" : reason;
    probeAgent(this.agentProbeNow(), { kind: "decision", decision: decide({ point: RUN_ADMISSION, outcome: "reject", reason: why, attrs: { source } }) });
  }

  /**
   * 用户 run：经 admission 取 permit、等 ticket 结算。rejected 只来自关门（stopping / lease-lost），抛出来。
   * `origin`：命令派生的 run 说是哪条命令、由哪个 run 引起（因果，2026-12-02），进 run 头的 source。
   */
  private async admitUserRun(executor: RunExecutor, origin?: RunOrigin): Promise<AgentRunResult> {
    this.userRunPending = true;
    this.syncAvailability();
    try {
      const ticket = this.admission.admitUser((scope) => this.executeAdmitted(scope, executor), origin);
      const settled = await ticket.settled;
      if (settled.kind === "rejected") {
        this.noteAdmissionRejected("user", settled.reason);
        throw new Error(`run 被 admission 拒绝：${settled.reason}`);
      }
      // permit 已 close、ticket 已结算——这时才归 idle、才排 Inbox / Dream。
      // 先清 pending 标记再 finishRun：它里面的 consumeInbox() 看到 userRunPending 还是 true 就会直接返回（实测漏消费）。
      this.userRunPending = false;
      this.finishRun(); // 里面的 closeRun() 核对 acceptsWork
      return { ...settled.result, runId: settled.runId };
    } finally {
      this.userRunPending = false;
      this.syncAvailability();
    }
  }

  /**
   * 拿到 permit 之后的生命周期外壳：占位 + AbortController（级联 scope 的 abort）+ 运行态置位 + intake 开关门 +
   * 终态暂存。**所有 run 入口共用**（prompt / continue / Inbox）；「一次只跑一个」归 admission 的单 permit，这里只做簿记。
   * 抛错原样往上：admission 捕获后交 `normalizeAdmittedCallbackFailure` 合成配对的终结事件。
   */
  private async executeAdmitted(scope: AgentAdmissionExecuteScope, executor: RunExecutor): Promise<LoopResult> {
    const runId = scope.runId;
    this.currentRunId = runId;
    this.runMessagesBefore = this._state.messages.length;
    // run intake 开门（RunIntakeGate）：与 activeRun 落位同一同步段——从这一刻起 followUp() 才 accepted
    this.intake.openRun(runId);
    const abortController = new AbortController();
    // admission 侧的中止（抢占 / 收摊）连 reason 一起转过来：有理由就带理由，没有就是裸的 AbortError
    const onScopeAbort = (): void => abortController.abort(scope.signal.reason);
    if (scope.signal.aborted) abortController.abort(scope.signal.reason);
    else scope.signal.addEventListener("abort", onScopeAbort, { once: true });
    let resolvePromise = (): void => {};
    const promise = new Promise<void>((resolve) => {
      resolvePromise = resolve;
    });
    this.activeRun = { promise, resolve: resolvePromise, abortController };
    this.activeScope = scope;
    this.lastScope = scope;
    // 不 await：订阅方抛错不能打断 run 的簿记（activeRun 已落位，必须走到 finally 里的 closeRun）
    this.emitDetached({ type: "status_changed", status: "generating", startedAt: Date.now() });
    try {
      // permit executor 进入 loop 的那一拍发 `run.started`——只预留不等，落不下去只降级
      this.observeRunStarted(runId, "permit-executor");
      const result = await executor(scope, abortController.signal);
      this.terminalByRun.set(runId, result); // 终态已出：之后 callback 再抛，normalizer 复用它
      return result;
    } finally {
      scope.signal.removeEventListener("abort", onScopeAbort);
      // run 关门的兜底（RunIntakeGate）：循环在 agent_end 之前关过了，这里通常 no-op；
      // 只有「全部被准入拦下、没起循环」或抛错的 run 从这里关。accepted 未消费的显式报出——不留给下一个 run。
      this.reportUnconsumed(this.intake.closeRun(), "run 结束");
      // run 封口：本 run 的 permission tombstone 从「一条不丢」转进有界池（retention 至少到 run closure）
      this.permissions.closeRun(runId);
      this.activeScope = undefined;
    }
  }

  /**
   * execute 抛了（循环违约或 bug）也要合成完整的事件序列——**订阅方永远看不到「缺一拍」的事件流**。
   * Host-internal、non-throwing：该 run 已有终态 → 复用暂存的 LoopResult，只记 contract failure，不发第二个 agent_end；
   * 尚无终态 → 合成 message/turn/agent 终结事件；sink 自身失败 → non-retryable internal fallback（Observation partial 归 O2f）。
   */
  private async normalizeAdmittedCallbackFailure(input: { runId: string; source: RunSource; error: unknown; aborted: boolean }): Promise<LoopResult> {
    const { runId, error, aborted } = input;
    const stored = this.terminalByRun.get(runId);
    if (stored !== undefined) {
      this.reportDiagnostic({
        code: "run_callback_contract_failure",
        message: `run ${runId} 已有终态，callback 之后又抛错：${errText(error)}——复用原终态，不发第二个 agent_end`,
      });
      return stored;
    }
    const err: AgentError = {
      source: "internal",
      code: aborted ? "aborted" : "internal",
      retryable: false,
      message: errText(error),
    };
    const failure: AgentMessage = {
      role: "assistant",
      content: [],
      stopReason: aborted ? "aborted" : "error",
      usage: null,
      at: Date.now(),
      ...(aborted ? {} : { error: err }),
    };
    const outcome: AgentOutcome = aborted ? abortedOutcome(this.activeRun?.abortController.signal) : { kind: "error", error: err };
    try {
      // 循环没来得及自己关层就抛了：这里是收尾的执行节点，合成的每一拍都与探针并列记——
      // 循环里没走到的那几个关层节点，观测同样没记过，所以这里补的正好是缺的那几拍
      // 探针按这个 run 钉住；还开着的 turn 先读下来——失败消息那两拍也属于它（中间的消息事件不改层状态）
      const probe = loopProbeFor(this.loopProbes?.loop, runId);
      const open = this.openLayers;
      const inTurn = open.turnId ?? undefined;
      // 开着的 attempt 也带上：生成 span 的开头与结尾据此拼出同一个 span id（没开过就不带）
      const inAttempt = open.attempt === null ? {} : { attempt: open.attempt };
      probe({ kind: "generation_started", ...inAttempt }, inTurn);
      await this.processEvents({ type: "message_start", role: "assistant" });
      probe({ kind: "message_committed", message: failure, ...inAttempt }, inTurn);
      await this.processEvents({ type: "message_end", message: failure });
      // 收还开着的层（attempt → turn → reply），配对不缺一拍；没开的不补
      const result: AttemptResult = aborted ? { kind: "aborted" } : { kind: "failed", error: err };
      if (open.turnId !== null && open.attempt !== null) {
        probe({ kind: "attempt_ended", turnId: open.turnId, attempt: open.attempt, result }, open.turnId);
        await this.processEvents({ type: "attempt_end", turnId: open.turnId, attempt: open.attempt, result });
      }
      if (open.turnId !== null) {
        probe({ kind: "turn_ended", turnId: open.turnId, result, toolResultCount: 0 }, open.turnId);
        await this.processEvents({ type: "turn_end", turnId: open.turnId, result, toolResults: [] });
      }
      if (open.replyId !== null) {
        probe({ kind: "reply_ended", replyId: open.replyId, outcome, hasFinal: false, turns: this._state.iteration });
        await this.processEvents({ type: "reply_end", replyId: open.replyId, outcome, final: null, turns: this._state.iteration });
      }
      probe({ kind: "loop_ended", outcome });
      await this.processEvents({ type: "agent_end", outcome });
      return { outcome, messages: [failure] };
    } catch (sinkError) {
      this.reportDiagnostic({
        code: "run_failure_sink_failed",
        message: `run ${runId} 合成终结事件时 sink 失败：${errText(sinkError)}（原错误：${errText(error)}）`,
      });
      return {
        outcome: { kind: "error", error: { source: "internal", code: "internal", retryable: false, message: `终结事件落不下去：${errText(sinkError)}` } },
        messages: [],
      };
    }
  }

  /** 每次 admission 冻结的 model seam。standalone 没有 catalog：provider 身份固定为 echo:standalone。 */
  private modelBinding(input: { source: RunSource; purpose: "foreground" }): RunModelBinding {
    const model = this._state.model;
    return Object.freeze({
      bindingId: `binding:${crypto.randomUUID()}`,
      source: Object.freeze({ ...input.source }),
      purpose: input.purpose,
      catalogRevision: `standalone:${this.catalogRevision}`,
      provider: Object.freeze({ id: model.provider, entryId: "echo:standalone", generation: "0" }),
      model: normalizeModelSnapshot(model),
      streamFunction: this.streamFunction,
      ...(this.getApiKey === undefined ? {} : { getApiKey: this.getApiKey }),
      thinkingLevel: this._state.thinkingLevel ?? "off",
      retryPolicy: Object.freeze({ maxAttempts: this.retryPolicy.maxAttempts, backoffMs: this.retryPolicy.backoffMs }),
      ...(this.maxRetryDelayMs === undefined ? {} : { maxRetryDelayMs: this.maxRetryDelayMs }),
    });
  }

  /** finally 段。注意 agent_end 只表示「不会再有循环事件」，**idle 比它晚一步**。 */
  private finishRun(): void {
    this.closeRun();
    // run 收尾后登记的活（`afterRun`）先做，再排自主工作：热部署要在 inbox 消费与 dream 之前完成，
    // 它投进 inbox 的报告才会被紧接着的那次消费拿到，而不是排在 dream 后面
    if (this.afterRunQueue.length === 0) {
      this.scheduleAutonomousWork();
      return;
    }
    void this.drainAfterRun().then(() => this.scheduleAutonomousWork());
  }

  /**
   * 归 idle / 关闭当前 run。**不调度下一轮**——那一步拆出去了：Inbox 的一轮在整批 ack 裁决**之后**才允许排下一批，
   * 否则裁决为 indeterminate 时下一轮已经拿到 admission 了（实测两次 agent_start）。
   */
  private closeRun(): void {
    this.emitDetached({ type: "status_changed", status: "idle" });
    this.publishPhase("idle");
    this.activeRun?.resolve();
    this.activeRun = undefined;
    if (this.currentRunId !== null) this.terminalByRun.delete(this.currentRunId);
    this.syncAvailability();
  }

  /**
   * 回到 idle 之后排自主工作。**放在 activeRun 清空之后**——否则 consumeInbox 会被自己的并发闸挡掉；
   * 账本已封（indeterminate）时一轮都不排。
   */
  private scheduleAutonomousWork(): void {
    if (this.inboxFailure !== null) return;
    // inbox 攒着的事先消费（开着才消费）。**inbox 优先于 dream**：外面发生的事比整理旧记忆急，
    // 反过来会让 agent 看起来「在忙自己的事」。
    if (this.autoConsumeInbox && this.inbox.pendingCount > 0) void this.consumeInbox();
    else if (this.autoDream) this.enqueueDream();
  }

  /**
   * 记忆的后台活还允许跑吗。**每个 await 之后都要重问一次**——`stop()` / 丢锁可能就发生在那当中。
   *
   * 判据与前台一致（`lifecycleManaged` 时只有 running 才算数）：整理与提取都是纯写操作，
   * 没有任何理由比前台宽松。上一版只看 `leaseLostError`，于是 `stop()` 返回、新 holder 已经
   * 拿到锁之后，旧 Agent 的 dream 仍能往 memory 里写——单写者当场破。
   *
   * 还要 `bound()`：作用域要等 session 加载完才解析，在那之前记忆一个字节都读不了。
   */
  private get memoryWorkAllowed(): boolean {
    if (this.memory === undefined) return false;
    if (this.leaseLostError !== null) return false;
    if (!this.memory.binding.bound()) return false;
    return !this.lifecycleManaged || this.phase === "running";
  }

  /**
   * 中断两条记忆通道并**等它们真的收完**。`stop()` / 丢锁共用。
   *
   * 为什么必须等：lease 是跨进程的单写者保证，它不区分写者是主循环还是后台通道——只要这个
   * 进程还在往记忆里写，锁就不能交出去。这个坑 dream 踩过（不等的话租约已经归了别人、
   * 旧 dream 还在写，实测复现）。不能只等 dream 不等提取：「提取短」是概率不是保证，
   * `maxTurns` 限的是轮数，一轮可以卡在一次很慢的模型请求上。
   */
  private async settleDream(): Promise<void> {
    await Promise.all([this.extractChannel.settle(), this.dreamChannel.settle()]);
  }

  /**
   * 回 idle 后排一次整理：**同步标记 + 不 await**，通道自己保证同时最多一个在跑。
   * 门控（`shouldDream`，按层各判各的）在通道里查，不在这里。
   */
  private enqueueDream(): void {
    const scope = this.lastScope;
    if (!this.memoryWorkAllowed || scope === undefined) return;
    this.dreamChannel.schedule((signal) => this.oneBackgroundWriter(() => this.runDreamPass(scope, signal)));
  }

  /**
   * reply 收尾时把材料定格、排进提取通道。真跑时两道门（2026-10-30 / 2026-11-03）：游标之后用户说的话攒够
   * `memory.extract.minUserWords`，且攒满 `memory.extract.everyTurns` 轮（产品可配，缺省 `DEFAULT_EXTRACT_SETTINGS`）——
   * 任一没过就不起模型调用、游标不动。
   * `force` = 宿主要现在就提取（`settleMemory`，退出前那次补跑 `drainExtract` 也是它）：不看攒了几轮。
   * `onSettled` 收这一次的结局（每个出口报一次）：门没过、被中止、跑完了怎么结束的。
   * **不进 admission**，走自己的通道——为什么见 `memory/channel.ts` 头注。
   */
  private enqueueExtract(opts: { force?: boolean; onSettled?: (result: MemorySettleResult) => void } = {}): void {
    // 这一次的结局只报一次（`settleMemory()` 用，2026-11-17）：每个出口都报，先到的算
    let reported = false;
    const settle = (result: MemorySettleResult): void => {
      if (reported) return;
      reported = true;
      opts.onSettled?.(result);
    };
    const memory = this.memory;
    if (memory === undefined) return settle({ kind: "skipped", reason: "not_allowed" }); // 没装记忆：是配置，不是一道门，不记
    const scope = this.activeScope ?? this.lastScope;
    const force = opts.force === true;
    // 这道门（`MEMORY_EXTRACT`）每次判都交一个决定：没过带原因；放行也交，点声明了不记——跑起来的提取自己是一个子循环 run
    const triggeredBy = scope?.runId;
    const links = triggeredBy === undefined ? {} : { links: { triggeredBy } };
    const skipped = (reason: ExtractSkipReason): void => {
      this.memoryActivity?.offer({ kind: "decision", decision: decide({ point: MEMORY_EXTRACT, outcome: "skip", reason, attrs: { force }, ...links }), occurredAt: Date.now() });
      settle({ kind: "skipped", reason });
    };
    if (!this.memoryWorkAllowed) return skipped("not_allowed");
    if (scope === undefined) return skipped("no_scope");
    // 一个模块都没有（`memory.builtin: false` 且没有扩展注册）：没有地方可写，不为此起一次模型调用。
    // 退出前补跑（force）时模块为空不记：`createEcho()` 的 `stop()` 卸完 extension 之后 `doStop()` 还会兜底再补一次，
    // 那时模块已经卸了——是收摊顺序，不是这段会话没有记忆模块，每次收摊都记一条只会误导
    if (memory.memories.size === 0) return force ? settle({ kind: "skipped", reason: "no_modules" }) : skipped("no_modules");
    // **重叠保护**：这条 reply 里前台自己已经写过记忆，这条 reply 就不单独起一次提取——不然刚写完一条，
    // 提取回头看见"这轮有值得记的"，又写一条几乎一样的。**游标不动**（2026-11-03）：攒着的前几轮前台没看过，
    // 下一次提取连同这一条一起看；分叉出来的那次在上文里看得见前台这次写入，prompt 里也有「此刻存着什么」。
    if (this.memoryWrittenThisReply) {
      this.memoryWrittenThisReply = false;
      if (!force) return skipped("overlap");
    }
    // 材料在 reply 边界上定格（不取跑的那一刻：那时前台可能正在下一条 reply 的半路上）。
    // `_state.messages` 每次追加都换新数组，所以这两个引用就是此刻的快照。菜单同样此刻取：与主循环最后一次请求同一份。
    const epoch = this.extractEpoch;
    const offset = this.persistedOffset;
    const messages = this._state.messages;
    const compaction = this._state.compaction;
    const menu = visibleTools(this.tools, this.loadedTools, this.restriction());
    const end = messages.length;
    this.extractChannel.schedule(async (signal) => {
      if (epoch !== this.extractEpoch) return skipped("epoch_changed"); // transcript 已被清空或换掉
      // 起点在跑的那一刻读：排队期间前一次提取可能已经看过一截
      const from = this.extractCursor;
      if (from >= end) return skipped("empty_range");
      const fresh = messages.slice(from, end);
      // **两道门**：用户亲口说的话没攒够、轮数没攒满就不跑、游标不动——攒着，等下一次一并看
      if (userProseWords(fresh) < memory.extract.minUserWords) return skipped("too_short");
      if (!force && humanTurns(fresh) < memory.extract.everyTurns) return skipped("too_few_turns");
      // 要看的那一段在视图里的样子（被压掉的部分以摘要 / 占位出现）：只用来告诉模型看最后几条、从哪句开始
      const span = projectRange(messages, compaction, from, end);
      // 起止记会话记录里的下标（2026-11-17）：与 `memory_reviewed.through` 同一套，观测与会话记录拿它说清看的是哪一段
      const range: ExtractRange = { messages: span.length, firstUserText: firstUserText(span), fromStart: from === 0, retry: this.extractUnfinished > 0, from: from + offset, to: end + offset };
      // 与整理排成一条：等的这段里被中止（stop / 丢锁）或 transcript 换了代，就不跑。
      // 后两道是 `runExtract` 自己开头那道判断（它在任何副作用之前返回 not_run），在这里先判只为记下原因
      const pass = await this.oneBackgroundWriter(async (): Promise<ExtractPass> => {
        const why: ExtractSkipReason | null = signal.aborted ? "aborted" : epoch !== this.extractEpoch ? "epoch_changed" : range.messages === 0 ? "empty_range" : !this.memoryWorkAllowed ? "not_allowed" : null;
        if (why !== null) {
          skipped(why);
          return { kind: "not_run" };
        }
        this.memoryActivity?.offer({ kind: "decision", decision: decide({ point: MEMORY_EXTRACT, outcome: "pass", attrs: { force }, ...links }), occurredAt: Date.now() });
        return this.runExtract(memory, scope, { seed: buildWorkingMessages(messages, compaction), menu, range }, signal);
      });
      if (pass.kind === "not_run") return settle({ kind: "aborted" }); // 跳过的原因上面已经报过（先到的算），没报过的就是被中止了
      if (epoch !== this.extractEpoch) return settle({ kind: "skipped", reason: "epoch_changed" });
      // 每一次跑了的提取都留一条结局（2026-11-16）：正常结束 / 部分完成 / 失败（下次重看） / 失败后放弃
      const finished = (outcome: ExtractAttemptOutcome, written: number, reasonCode?: string): void => {
        this.memoryActivity?.offer({
          kind: "extract_finished",
          outcome,
          written,
          ...(reasonCode === undefined ? {} : { reasonCode }),
          extractRunId: pass.runId,
          from: range.from,
          to: range.to,
          ...(triggeredBy === undefined ? {} : { triggeredBy }),
          occurredAt: Date.now(),
        });
        const reason = reasonCode ?? "unknown";
        settle(
          outcome === "completed"
            ? { kind: "completed", written }
            : outcome === "failed"
              ? { kind: "failed", reason }
              : { kind: outcome, written, reason },
        );
      };
      let reviewed: { outcome: ExtractOutcome; written: number; reason?: string };
      if (pass.kind === "completed") {
        finished("completed", pass.written);
        // 这段之前没看完的几次写成的也算这段的（2026-11-17）：会话记录里的 written 是这一段一共写成几条
        reviewed = { outcome: "completed", written: pass.written + this.extractUnfinishedWritten };
      } else {
        // **没看完：游标不动、下次重看这段**——一条没写成就停了（failed），或写了几条就停了（partial，2026-11-17 起也算：
        // 此前写成过就推游标，没写到的那部分再没人看）。写过的那几条在下次的「Stored now」里，提示词也说清上次看到一半
        // （`ExtractRange.retry`），模型接着补、不重写。连续几次都没看完就放弃这段、游标照推——卡住的那段本身已攒够轮数，
        // 不放弃的话之后每条 reply 都重跑一次、范围一次比一次大（`DEFAULT_EXTRACT_UNFINISHED_LIMIT`）
        const written = pass.kind === "partial" ? pass.written : 0;
        this.extractUnfinished += 1;
        this.extractUnfinishedWritten += written;
        if (this.extractUnfinished < DEFAULT_EXTRACT_UNFINISHED_LIMIT) {
          finished(pass.kind, written, pass.reason);
          return;
        }
        this.reportDiagnostic({
          code: "memory_extract_gave_up",
          message: `记忆提取连续 ${this.extractUnfinished} 次没看完这段对话：不再重看，下次从之后的内容看起`,
        });
        finished("abandoned", written, pass.reason);
        // 放弃时记成哪种看这一串写没写过：写过是部分完成，一条没写成是放弃
        const total = this.extractUnfinishedWritten;
        reviewed = total > 0 ? { outcome: "partial", written: total, reason: pass.reason } : { outcome: "abandoned", written: 0, reason: pass.reason };
      }
      this.extractUnfinished = 0;
      this.extractUnfinishedWritten = 0;
      this.extractCursor = Math.max(this.extractCursor, end);
      await this.recordReviewed(range, reviewed);
    });
  }

  /**
   * 游标落盘（2026-11-03）：会话里记一条 `memory_reviewed`，续会话从这里接着看。在提取通道里 await——
   * `settleDream()` 等通道收完，所以收摊不会抢在这笔写之前交出 lease。落盘失败只留诊断：
   * 这次提取写的记忆已经在盘上了，最坏是续会话后把这段再看一遍。
   */
  private async recordReviewed(range: ExtractRange, how: { outcome: ExtractOutcome; written: number; reason?: string }): Promise<void> {
    const id = this._state.sessionId;
    if (id === null || this.sessionService === undefined) return;
    try {
      await this.sessionService.append(id, [{ kind: "memory_reviewed", at: this.clock.now(), through: range.to, from: range.from, ...how }]);
    } catch (e) {
      this.reportDiagnostic({ code: "memory_extract_cursor_persist_failed", message: errText(e) });
    }
  }

  /**
   * 后台改记忆排成一条（`backgroundWriterTail`）：等前一个跑完再跑 `fn`。永不卡死——前一个无论成败都会放手；
   * 被中止的那个也一样（`settle()` 中止它，它收尾时放手，排在后面的看见自己的 signal 已中止就不跑）。
   */
  private async oneBackgroundWriter<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.backgroundWriterTail;
    let release = (): void => {};
    this.backgroundWriterTail = new Promise<void>((r) => {
      release = r;
    });
    await before;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * 收摊的第一步（Host-internal：`createEcho` 的 `stop()` 在卸 extension 之前调）：从此不接新工作——prompt、
   * inbox、闹钟一律拒；中止在跑的前台 run（理由 `dispose`）并等它与它那批 inbox 的 ack 收尾。
   * 不改相位、不释放 lease、不关存储，那些仍是 `stop()` 的事；它只保证卸 extension 的这段时间里不会冒出
   * 一个跑在「产品的工具与身份段已经卸掉」的 agent 上的新 run。记忆补提取不受影响（不经 admission）。
   */
  async quiesce(): Promise<void> {
    this.quiescing = true;
    this.autoConsumeInbox = false;
    this.autoDream = false;
    this.stopInboxPoll();
    this.syncAvailability();
    this.activeRun?.abortController.abort(new AbortReason(ABORT_REASON.dispose));
    await this.activeRun?.promise;
    await this.settleHostCalls(ABORT_REASON.dispose);
    await this.inboxConsumeInFlight;
  }

  /**
   * 还在跑的后台子 agent 有几个（Host-internal：热部署用）。它们在派出那一刻拿走了父池里的工具实例，
   * 不占 admission——热部署此时换掉那件工具所属的扩展，它们接着调的就是已经 dispose 的旧代。
   */
  get runningBackgroundSubagents(): number {
    let n = 0;
    for (const t of this.background.tasks.values()) if (t.kind === "subagent" && t.status === "running") n++;
    return n;
  }

  /** 替界面调着的工具有几次（Host-internal：热部署用，理由同上——它们也拿着这一代的工具实例）。 */
  get hostCallsInFlight(): number {
    return this.hostCalls.size;
  }

  /**
   * 替界面调一次工具（2026-12-22，`AgentRuntime.callTool` 的实现，语义见那里）。
   *
   * **不经 admission**：它不是一轮对话，不置 `activeRun`、不动运行态。与主循环并行跑工具这件事后台子 agent 早就有；
   * 这里更保守——没标 `refreshable` 的（可能改东西）要等 agent 空闲才收，并且一次一个。
   */
  async callTool(call: HostToolCall): Promise<AgentToolResult> {
    if (
      typeof call !== "object" || call === null ||
      typeof call.name !== "string" || call.name === "" ||
      typeof call.gesture !== "boolean" ||
      typeof call.ref !== "string" || call.ref === ""
    ) {
      return toolError("Invalid tool call: expected { name: string, input, gesture: boolean, ref: string }.");
    }
    const refused = (reason: RequestRefusalReason, text: string, model: string): AgentToolResult => {
      this.noteRequestRefused("callTool", reason, text, { toolName: call.name });
      return toolError(model);
    };
    const tool = this.delegableTools().find((t) => t.name === call.name);
    // 菜单上没有这个名字的不等空闲、不排队：流水线会说清是没有这件工具，回「正忙」会让人以为等等就行
    const readOnly = tool === undefined || tool.refreshable === true;
    if (!call.gesture && !readOnly) {
      return refused("needs_gesture", `工具 '${call.name}' 没有标 refreshable，只能由用户的动作触发`, `Tool '${call.name}' can only be called from a user action such as onPress.`);
    }
    // 只读的查询在 agent 忙时也能调；别的要等空闲
    const gate = (): AgentToolResult | null => {
      const refusal = readOnly ? this.unavailableReason() : this.refuseWorkReason();
      if (refusal === null) return null;
      const busy = refusal.reason === "busy" || refusal.reason === "inbox_pending";
      return refused(refusal.reason, refusal.text, busy ? `The agent is busy: tool '${call.name}' can be called once it has finished.` : `The agent is not available, so tool '${call.name}' was not called.`);
    };
    const refusedNow = gate();
    if (refusedNow !== null) return refusedNow;
    const abort = new AbortController();
    // 排着队的，轮到时再看一次：等的这段里 agent 可能又忙起来、或者已经在收摊
    const run = async (): Promise<AgentToolResult> => (abort.signal.aborted ? null : gate()) ?? this.runHostCall(call, abort.signal);
    // 可能改东西的排队，一次一个；只读的各跑各的
    const work = readOnly ? run() : this.hostCallTail.then(run);
    if (!readOnly) this.hostCallTail = work.then(() => undefined, () => undefined);
    const entry = { abort, settled: work.then(() => undefined, () => undefined) };
    this.hostCalls.add(entry);
    try {
      return await work;
    } catch (e) {
      this.reportDiagnostic({ code: "host_tool_call_failed", message: `${call.name}：${errText(e)}` });
      return toolError(`Tool '${call.name}' could not run: ${errText(e)}`);
    } finally {
      this.hostCalls.delete(entry);
    }
  }

  /** 一次宿主调用本身：自己的 runId 与模型绑定（安全分类器要用），走 `runHostTool`，在观测里是一个完整的 run。 */
  private async runHostCall(call: HostToolCall, signal: AbortSignal): Promise<AgentToolResult> {
    if (signal.aborted) return toolError(`Tool '${call.name}' was not called: the agent is stopping.`);
    const runId = `host-${crypto.randomUUID()}`;
    const modelBinding = this.modelBinding({ source: { kind: "user" }, purpose: "foreground" });
    const scope: AgentAdmissionExecuteScope = { runId, signal, modelBinding };
    const base = this.createLoopConfig(scope);
    const tools = this.delegableTools();
    const config: AgentLoopConfig = {
      ...base,
      getTools: () => tools,
      // 交不出去的那几件（`delegableTools`）对界面来说就是不存在：不留在「已知名字」里，免得报成「已卸载」
      knownToolNames: () => base.knownToolNames().filter((n) => { const t = this.tools.get(n); return t === undefined || delegable(t); }),
      permission: this.hostPermissionStage(scope, call.gesture),
      saveToolOutput: undefined,
      hookContext: { ...this.hookContext("host"), signal },
    };
    const rt = this.observationRuntime();
    rt?.acceptRun({ runId, source: { kind: "host", ref: call.ref, gesture: call.gesture }, ...this.observationIdentity(), modelBinding });
    this.observeRunStarted(runId, "host-call");
    let outcome: AgentOutcome = { kind: "completed" };
    try {
      return await runHostTool(
        { type: "tool_use", id: runId, name: call.name, input: (call.input ?? {}) as Record<string, unknown> },
        { config, probe: loopProbeFor(this.loopProbesNow()?.loop, runId), signal, askGate: this.hostAskGate },
      );
    } catch (e) {
      outcome = { kind: "error", error: { source: "internal", code: "internal", retryable: false, message: errText(e) } };
      throw e;
    } finally {
      if (signal.aborted) outcome = abortedOutcome(signal);
      this.permissions.closeRun(runId);
      this.safetyHalts.delete(runId); // 判拦到上限要停的是循环；这里没有循环，记号不留给别人
      if (rt !== undefined) rt.closeRun({ runId, outcome, finalState: this.observableState(rt, this.admittedRunId()) }, this.observationIdentity());
    }
  }

  /** 宿主调用的授权 stage：与模型的同一份；只多一条——不是用户点出来的，策略要问人就当场拒（界面定时刷新不该每分钟弹一次确认）。 */
  private hostPermissionStage(scope: AgentAdmissionExecuteScope, gesture: boolean): PermissionStage {
    const stage = this.permissionStage(scope, scope.signal);
    if (gesture) return stage;
    return {
      authorize: async (input) => {
        const verdict = await stage.authorize(input);
        if (verdict.kind !== "ask") return verdict;
        return { kind: "deny", reason: `${verdict.reason} (this call was not triggered by a user action, so nobody was asked: ask counts as deny)`, cause: "no_gesture" };
      },
      ask: (input, signal) => stage.ask(input, signal),
    };
  }

  /** 叫停所有替界面调着的工具并等它们真的收完：收摊、让位、丢锁共用——它们也可能在写状态根。 */
  private async settleHostCalls(reason: string): Promise<void> {
    const entries = [...this.hostCalls];
    for (const e of entries) e.abort.abort(new AbortReason(reason));
    await Promise.all(entries.map((e) => e.settled));
  }

  /**
   * 现在就把这段对话还没提取的部分提取完，等它结束，返回结局（2026-11-17，`AgentRuntime.settleMemory`）。
   * 不看攒了几轮（仍过词数门槛）；在跑的整理先中止——提取排在整理后面，整理被中止只是推迟到下次。
   * `timeoutMs` 不给就等到结束；给了到点就中止提取与整理、等它们收完，结局 `aborted`（游标不动，下次再看）。永不 reject（参数不对除外）。
   */
  async settleMemory(opts: { timeoutMs?: number } = {}): Promise<MemorySettleResult> {
    const { timeoutMs } = opts;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      throw new TypeError(`settleMemory 的 timeoutMs 要是不小于 0 的有限数，收到 ${String(timeoutMs)}`);
    }
    if (this.memory === undefined || !this.memoryWorkAllowed) return { kind: "skipped", reason: "not_allowed" };
    let result: MemorySettleResult | undefined;
    // 到点了（2026-11-18）：在计时器回调里同步置位，工作协程每次排之前看它——到点之后一次都不许再排
    let timedOut = false;
    const work = (async (): Promise<void> => {
      await this.dreamChannel.settle();
      // 通道只记「下一个」：排进去的这次在等的时候可能被随后排进来的一次顶掉（那一次照常跑，但不报给这里）——顶掉了就再排。
      // **到点了就不再排**（2026-11-18，0.12.0 的缺陷）：到点时中止会清掉通道里排着的这次，它没有结局，此前这里
      // 当成「被顶掉」又排一次——`settleMemory` 已经返回、`stop()` 接着卸 builtin，新排的这次往卸掉的记忆模块里写，全被拒
      for (let attempt = 0; attempt < 3 && result === undefined && !timedOut; attempt++) {
        if (!this.memoryWorkAllowed) {
          result = { kind: "skipped", reason: "not_allowed" };
          return;
        }
        this.enqueueExtract({ force: true, onSettled: (r) => (result ??= r) });
        await this.extractChannel.idle();
      }
    })();
    if (timeoutMs === undefined) {
      await work;
      return result ?? { kind: "aborted" };
    }
    let cancel = (): void => {};
    const deadline = new Promise<void>((resolve) => {
      cancel = this.clock.setInterval(() => {
        cancel();
        timedOut = true;
        resolve();
      }, timeoutMs);
    });
    try {
      await Promise.race([work, deadline]);
    } finally {
      cancel();
    }
    // **到点要中止并等它真的停下**（2026-11-17）：只是不再等的话，`createEcho()` 的 `stop()` 接着就卸 builtin 那一代——
    // 记忆模块与记忆工具都在里面——还在跑的提取随后写记忆，全被拒。中止的那次游标不动，续会话时这段再看。
    // **再等工作协程本身收完**（2026-11-18）：它看见 `timedOut` 就不再排，通道此刻已空，所以这一等是有界的；
    // 返回之后不会再有这次排出来的提取——卸载与补提取之间的先后由这里定死。provider 不理会中止也拖不住：
    // 循环等模型时与中止信号赛跑（`loop/run-turn.ts`）
    if (timedOut) {
      await this.settleDream();
      await work;
    }
    return result ?? { kind: "aborted" };
  }

  /** 记忆的提取或整理在跑或排着（Host-internal：热部署用——它们写的是此刻这一代扩展注册的记忆模块）。 */
  get memoryWorkInFlight(): boolean {
    return this.extractChannel.busy || this.dreamChannel.busy;
  }

  /**
   * 退出前把还没看过的那段补看一次（2026-11-03）：不论攒了几轮（`force`），等它跑完，最多 `DEFAULT_EXTRACT_DRAIN_MS`；
   * 到点就中止两条记忆通道并等它们收完再返回（2026-11-17），返回时不会有提取还在写。永不抛。
   *
   * 两个调用点：`createEcho()` 的 `stop()` **在卸 Extension 之前**调——记忆模块、记忆工具、prompt 段都是 builtin Extension
   * 挂上来的，卸完再补，模块表是空的（提取直接不跑），菜单与 system 也不再是主循环那一份（前缀缓存对不上）；
   * `doStop()` 在改相位之前再调一次，给不经 `createEcho()` 的低层用法兜底，前面补过了它就是空转（游标已在末尾）。
   * **必须在改相位之前**：收摊一开始 `memoryWorkAllowed` 就是 false、业务写入随即关闸，提取起不来，起来了也写不进去。
   * 到点没跑完就中止提取与整理、等它们收完再返回（`settleMemory`），游标不动；结局交给 `createEcho()` 的 `stop()` 返回给宿主（2026-11-17）。
   * 丢锁不走这里（一个字都不许再写）；handoff 让位也不走（有人在等这把锁，见 `watchHandoff`）。
   */
  async drainExtract(): Promise<MemorySettleResult> {
    return this.settleMemory({ timeoutMs: DEFAULT_EXTRACT_DRAIN_MS });
  }

  /**
   * 一次提取：**从主对话分叉**（2026-11-03）——主循环那份 system、那份菜单、那段 working context，末尾接一条提取指令。
   * 前缀与主循环最后一次请求逐字相同，厂商的前缀缓存接着用（此前另起一套没有 system 的 prompt、把对话拍平成文本重发，
   * 一分缓存都吃不到：2026-11-03 三方对比，读过一个 35KB 文件之后的那次提取原价重发了约 1 万 token）。
   * 菜单照原样摆（换掉一件，前缀就在工具那段断开），执行时只放行记忆工具，`maxTurns` 限死。
   * **绝不抛**（通道自己也兜一层）：后台活失败不该影响前台，结果体现在记忆文件上。
   * 返回这次的结局（`ExtractPass`），游标推不推由它定：跑完，或者没跑完但已写成至少一条，是 `reviewed`；
   * 一条没写成就停了（出错、轮数用完）是 `unfinished`；没起来、被中止是 `not_run`。
   */
  private async runExtract(
    memory: AgentMemories,
    scope: AgentAdmissionExecuteScope,
    fork: { seed: readonly AgentMessage[]; menu: readonly AgentTool[]; range: ExtractRange },
    signal: AbortSignal,
  ): Promise<ExtractPass> {
    if (fork.range.messages === 0 || !this.memoryWorkAllowed || signal.aborted) return { kind: "not_run" };
    const table = memoryScopeTableOf(memory);
    const runId = `extract-${crypto.randomUUID()}`;
    // 主循环每个 run 装一次的那份 prompt（system 与 prompt 消息；记忆正文是冻结的那一版）：与主循环最后一次请求逐字相同。
    // **先装配再写指令**（2026-11-17）：正文刚作废的话，这一下才重新冻结，「Stored now」要对着这次装进去的那一版比
    const assembled = await this.assemble(scope.modelBinding.model);
    // 此刻存着什么由 prompt 自带：上文开头那条记忆正文是冻结那一刻的版本，之后写的看不到。常驻模块照给全文，
    // indexed 模块只补之后变过的索引（`memoryStoredSince`，2026-11-17；此前每次重发整个记忆库）。这次装配里没有那条正文（没挂记忆段）就给全部。
    // 指令怎么写由产品定（`memory.extract.prompt`，2026-11-17，缺省 `defaultExtractPrompt`）：它抛错或给空串就按这一次没跑成算
    let prompt: string;
    try {
      const shown = this.promptSections.has("memory") && this.memoryFreeze.text !== null ? this.memoryFreeze.shown : null;
      const { stored, indexesChangedOnly } = await memoryStoredSince(memory, shown);
      prompt = memory.extract.prompt({ memories: listMemories(memory), scopes: table, range: fork.range, stored, indexesChangedOnly });
      if (typeof prompt !== "string" || prompt.trim() === "") throw new Error(`返回了 ${JSON.stringify(prompt)}`);
    } catch (e) {
      this.reportDiagnostic({ code: "memory_extract_prompt_failed", message: `记忆提取的指令写不出来（memory.extract.prompt）：${errText(e)}` });
      return { kind: "failed", reason: "prompt_failed", runId };
    }
    const observe = this.memoryFactsFor(runId);
    // 账（2026-11-03）：前台看过的克隆过来——上文里有那些 view 的结果；再记上指令里全文展示过的常驻文件。
    // 空账起步时，模型以为看过（上文、指令里都有），一覆写就被拒成 not_read，5 轮白花一轮
    const reads: MemoryReads = new Map(this.foregroundReads);
    for (const [path, text] of await shownResidentContents(memory)) reads.set(path, text);
    const tool = memoryTool(memory, { ...(observe === undefined ? {} : { observe }), reads });
    // 数这次写成了几条：没跑完时诊断要说清已经落盘几条——那几条是真的写进去了，不是失败
    let written = 0;
    const counted: typeof tool = {
      ...tool,
      async execute(params, ctx) {
        const r = await tool.execute(params, ctx);
        if (params.command !== "view" && r.isError !== true) written += 1;
        return r;
      },
    };
    // 菜单照主循环那份摆，只换执行：记忆工具换成这次的（同一个工厂、同一份 schema，事实记到这次 run 上、顺带数写了几条），
    // 其余换成同名同 schema、一调就拒的替身（`refusedDuringExtract`）——循环按冻结菜单里的实例执行，
    // 光在 `resolveTool` 上拦挡不住。主菜单上没有记忆工具（角色收紧掉了、低层装法没挂）就补在末尾：
    // 前缀在工具那段断开，但提取照样写得了
    const menu: AgentTool[] = fork.menu.flatMap((t) => {
      if (t.name === MEMORY_TOOL_NAME) return [counted];
      const stub = refusedDuringExtract(t);
      return stub === null ? [] : [stub];
    });
    if (!menu.some((t) => t.name === MEMORY_TOOL_NAME)) menu.push(counted);
    const result = await this.runSubagent(
      {
        prompt,
        ...assembled,
        tools: menu,
        seed: fork.seed,
        runId,
        source: { kind: "extract", parentRunId: scope.runId },
        maxIterations: memory.extract.maxTurns,
        missingNotes: "none", // 任务清单是前台这场对话的，提取只管记忆
        compaction: "none",
      },
      scope,
      signal,
      async () => {},
    );
    if (result.outcome.kind === "completed") return { kind: "completed", written, runId };
    if (result.outcome.kind === "aborted") {
      // signal 中止了：stop() / 丢锁在收摊——不报、不算没跑完
      if (signal.aborted) return { kind: "not_run" };
      // signal 没动却以 aborted 收场：送模前被 `contextBeforeBuild` hook 拦下了（子循环与主循环同一套 hooks）。
      // 这不是收摊，照没跑完算——这段已攒够轮数，当成没跑的话之后每条 reply 都重装一次 prompt、再被拦一次，
      // 没有诊断、也永远到不了放弃
      this.reportDiagnostic({
        code: "memory_extract_failed",
        message: `记忆提取被 hook 拦下（${result.outcome.reason ?? "没给原因"}）；${written > 0 ? `此前已写入 ${written} 条，这段算部分完成` : "没有写入"}`,
      });
      return written > 0 ? { kind: "partial", written, reason: "hook_blocked", runId } : { kind: "failed", reason: "hook_blocked", runId };
    }
    // `runAgentLoop` 对失败不抛，结果在 outcome 里：没跑完（provider 错、轮数用完）要报出来，与通道兜住的抛错同一个 code。
    // 写成过的那几条是真的落了盘：这段按看过算（与整理撞上限按「做了一部分」记同一个口径）
    this.reportDiagnostic({
      code: "memory_extract_failed",
      message: `记忆提取没跑完（${result.outcome.error.code}）：${result.outcome.error.message}；${written > 0 ? `此前已写入 ${written} 条，这段算部分完成` : "没有写入"}`,
    });
    const reason = result.outcome.error.code;
    return written > 0 ? { kind: "partial", written, reason, runId } : { kind: "failed", reason, runId };
  }

  /**
   * 一次整理：**按层各整理各的**（2026-09-07）。整理哪些模块由模块自己声明 `dream`，
   * 整理哪几层就是那些模块声明的层；计数、锁、上次时间都是每层一份。
   * 每层之间重问一次 `memoryWorkAllowed`——`stop()` / 丢锁可能就发生在两层之间。
   */
  private async runDreamPass(scope: AgentAdmissionExecuteScope, signal: AbortSignal): Promise<void> {
    const memory = this.memory;
    if (memory === undefined || !this.memoryWorkAllowed) return;
    // 每层判出来的结论各交一个决定（`MEMORY_DREAM`）：开整是放行、链到那次整理的 run；没开是跳过、带原因
    const evaluated = (layer: string, decision: DreamDecision, dreamRunId?: string): void => {
      const attrs = { layer };
      const d =
        decision === "due"
          ? decide({ point: MEMORY_DREAM, outcome: "pass", attrs, links: { triggeredBy: scope.runId, ...(dreamRunId === undefined ? {} : { startedRunId: dreamRunId }) } })
          : decide({ point: MEMORY_DREAM, outcome: "skip", reason: decision, attrs, links: { triggeredBy: scope.runId } });
      this.memoryActivity?.offer({ kind: "decision", decision: d, occurredAt: Date.now() });
    };
    for (const layer of dreamScopes(memory)) {
      if (signal.aborted || !this.memoryWorkAllowed) return;
      try {
        // 门控：配了的门全满足才跑
        const gate = await dreamGate(memory, layer);
        if (!gate.run) {
          evaluated(layer, gate.decision);
          continue;
        }
        if (signal.aborted || !this.memoryWorkAllowed) return;
        // 这一层的整理独占（2026-09-11）：试拿一次、不等。拿不到 = 别的 session 正在整理这一层，这轮跳过
        const release = await claimDreamPass(memory, layer);
        if (release === null) {
          evaluated(layer, "locked");
          continue;
        }
        try {
          // 拿到之后再判一次：刚放手的那个 session 可能已经整理完、把计数清零了
          const again = await dreamGate(memory, layer);
          if (!again.run) {
            evaluated(layer, again.decision);
            continue;
          }
          // 门过了才上锁：dreamTask 有副作用（写 startedAt），不能放在判断之前
          const runId = `dream-${crypto.randomUUID()}`;
          evaluated(layer, again.decision, runId);
          const observe = this.memoryFactsFor(runId);
          const task = await dreamTask(memory, layer, observe === undefined ? undefined : { observe });
          // 只给这一层的那把记忆工具。不是「过滤掉危险的」，是**只给这一件**，而且够不到别的层。
          // **事件不外发**：整理的中间过程不该混进对外事件流。
          // 任务清单不补（2026-11-03）：那是前台这场对话的，整理只看已有记忆
          const result = await this.runSubagent(
            { prompt: task.prompt, systemPrompt: null, tools: task.tools, runId, source: { kind: "dream", parentRunId: scope.runId }, missingNotes: "none", compaction: "none" },
            scope,
            signal,
            async () => {},
          );
          // **只有真的跑完才算数。** `runAgentLoop` 对失败不抛，它把结果放在 outcome 里；
          // 无条件 `markDreamed()` 会让一次失败的整理被记成成功、下一次要等满 24 小时（实测过）。
          // 被中断同理不提交：startedAt 会在 DREAM_LOCK_STALE_MS 后过期，下次重来。
          if (signal.aborted) return;
          // **轮数用完 = 做了一部分**（2026-11-03）：已提交的改动是真的，按「做了一部分」记——放锁、记时间、计数不清，
          // 下次按正常节流接着做。当失败记的话，锁 1 小时后过期、门还满着，层大到一次做不完就每小时整套重跑一次
          if (result.outcome.kind === "error" && result.outcome.error.code === "max_iterations") {
            this.reportDiagnostic({ code: "dream_partial", message: `记忆整理轮数用完（${layer}/）：已提交的改动保留，下次按正常间隔接着整理` });
            await markDreamPartial(memory, layer);
            continue;
          }
          if (result.outcome.kind !== "completed") {
            this.reportDiagnostic({ code: "dream_failed", message: `记忆整理没跑完（${layer}/：${result.outcome.kind}）：不记成成功，锁留给下次` });
            continue;
          }
          await markDreamed(memory, layer);
        } finally {
          await release();
        }
      } catch (e) {
        // 实测破坏路径：`shouldDream()` / `dreamTask()` 读写状态文件失败——一层坏了不该拖垮别的层
        this.reportDiagnostic({ code: "dream_failed", message: `记忆整理失败（${layer}/）：${errText(e)}` });
      }
    }
  }

  /**
   * 隔离的子循环（2026-09-06 从 Dream 抽出，Dream 与 `subagent` 工具都走这里）：**独立 context**（主 transcript
   * 一字不动）、只给指定的工具、同一份模型绑定、不吃前台的 steer / followUp。事件去向由调用方给的 `emit` 决定。
   * `missingNotes`：不在对话里的任务清单要不要补一条。fresh 的子 agent、提取与整理不要——那是前台这场对话的；
   * fork 的子 agent 照父的来。`seed`：任务之前先摆的消息（fork 用它带父的 working context），缺省空白。
   *
   * **每次调用是 journal 里的一个 run**（不经 admission）：自己的 runId、`source` 链回派出它的 run，边界三拍与主循环同一套；
   * 循环里的每条事实自带这个 runId（`loop/observe.ts`），所以与主循环共用同一组探针、不需要任何专门的观测代码。
   * 权限 ask 的 tombstone 按这个 runId 留到循环跑完。
   */
  private async runSubagent(
    spec: {
      prompt: string;
      systemPrompt: string | null;
      tools: readonly AgentTool[];
      source: SubloopRunSource;
      /**
       * `run.accepted` 指回派出它的那次工具调用的 link（2026-12-08）：只有子 agent 给——它知道父 run 里那次工具调用的
       * turnId，拼得出 `tool.execute` 的 spanId。不给时观测线程照 `source.parentRunId` 只指到父 run。
       */
      links?: readonly ObservationLink[];
      /** 调用方先定好 runId（要让这次循环里的能力事实挂到这个 run 上时）；不给就这里生成。 */
      runId?: string;
      maxIterations?: number;
      missingNotes: "inherit" | "none";
      /**
       * `"none"` = 这条子循环不压缩（不注册阶段：auto、撞窗应急都不跑）。提取与整理用——提取接在主对话后面，
       * 自己压一遍会把指令折进摘要、主循环下一轮还要再压一遍；整理只看记忆。subagent 用 `"inherit"`：跑得长，要能压。
       * 两种都不经主循环的 hooks 发压缩通知（`LoopCompactionConfig.notifyHooks`）。
       */
      compaction: "inherit" | "none";
      seed?: readonly AgentMessage[];
      /** messages 载体的段（`AgentContext.promptMessages`）：沿用主循环那份 prompt 的（提取、fork）一起带上；自带 system 的不给。 */
      promptMessages?: readonly AgentMessage[];
    },
    scope: AgentAdmissionExecuteScope,
    signal: AbortSignal,
    emit: Emit,
  ): Promise<LoopResult> {
    const runId = spec.runId ?? `${spec.source.kind}-${crypto.randomUUID()}`;
    const base = this.createLoopConfig(scope);
    const tools = [...spec.tools];
    const rt = this.observationRuntime();
    rt?.acceptRun({ runId, source: spec.source, ...this.observationIdentity(), modelBinding: scope.modelBinding, ...(spec.links === undefined ? {} : { links: spec.links }) });
    this.observeRunStarted(runId, "subloop");
    let outcome: AgentOutcome | undefined;
    try {
      const result = await runAgentLoop(
        [userMessage(spec.prompt)],
        { systemPrompt: spec.systemPrompt, promptMessages: spec.promptMessages ?? [], messages: [...(spec.seed ?? [])], compaction: EMPTY_COMPACTION },
        {
          ...base,
          runId,
          maxIterations: spec.maxIterations ?? base.maxIterations,
          getTools: () => tools,
          knownToolNames: () => tools.map((t) => t.name),
          resolveTool: (name) => {
            const tool = tools.find((t) => t.name === name);
            return tool === undefined ? { ok: false as const, reason: "not_found" as const } : { ok: true as const, tool };
          },
          ...(spec.missingNotes === "none" ? { missingNotes: undefined } : {}),
          // 主会话那份「压完仍在线上」不带进来：子循环的上下文是另一份，也不往回写
          compaction: { ...subloopCompaction(base.compaction), ...(spec.compaction === "none" ? { getStages: () => [] } : {}), notifyHooks: false },
          // 不吃 steering / followUp：那些是给前台 run 的（gate 只认前台 run）
          intake: undefined,
        },
        emit,
        signal,
        scope.modelBinding.streamFunction,
        this.loopProbesNow(),
      );
      outcome = result.outcome;
      return result;
    } catch (e) {
      outcome = { kind: "error", error: { source: "internal", code: "internal", retryable: false, message: errText(e) } };
      throw e;
    } finally {
      this.permissions.closeRun(runId);
      // 封口交给观测线程，不等
      if (rt !== undefined && outcome !== undefined) rt.closeRun({ runId, outcome, finalState: this.observableState(rt, this.admittedRunId()) }, this.observationIdentity());
    }
  }

  /**
   * 父此刻能交给子 agent 的工具 = 菜单上的（没被禁用、过了角色收紧、延迟的已取过 schema），去掉三类不能交出去的：
   * `subagent`（只扇一层）；`tool_search`（它闭包着父的 loadedTools，子调它等于替父取 schema——正是「没取过的延迟工具
   * 不许委派」要挡的事；review 2026-09-09）；标了 `delegable: false` 的（子拿的是父池里同一个实例，调一次就改父的常驻状态；
   * 2026-09-14 拍板）。fresh 模式从这里点名；fork 模式用 `forkMenu()`。
   */
  private delegableTools(): AgentTool[] {
    return visibleTools(this.tools, this.loadedTools, this.restriction()).filter((t) => delegable(t));
  }

  /**
   * fork 的工具菜单（2026-11-03）：父此刻的菜单**逐项照摆**，交不出去的那几件（见 `delegableTools`）换成同名同 schema、
   * 一点名就拒的替身——菜单字节与父最后一次请求相同，厂商的前缀缓存接得上。一件都不许多加：
   * 工具排在请求最前面，菜单一变，后面的 system 与整段对话都得按未命中重付（2026-12-25 起 fork 不带 `report`）。
   * 只摆不交：替身在修参那一步就拒，早于 hook 与权限，原工具一次都不会跑。
   */
  private forkMenu(): AgentTool[] {
    return visibleTools(this.tools, this.loadedTools, this.restriction()).flatMap((t) => {
      if (delegable(t)) return [t];
      const stub = refusingStub(t, `Tool '${t.name}' is not available to a forked subagent`);
      return stub === null ? [] : [stub];
    });
  }

  /** 模型点名的工具 → 父池里的实例。不认识的名字整组判红（不静默少给）；不可委派的同一句话里报明原因。 */
  private subagentTools(names: readonly string[]): AgentTool[] | string {
    const out: AgentTool[] = [];
    const missing: string[] = [];
    for (const n of names) {
      // 与父自己执行时同一份判据（禁用、角色收紧、延迟未取）：父没 `tool_search` 过的延迟工具也不能委派——
      // 父自己都不知道它的 schema，子拿到的就是一件父没见过的工具（2026-09-09 拍板）。`report` 由子循环自己造，不从父池拿
      const r = n === SUBAGENT_NAME || n === TOOL_SEARCH_NAME || n === REPORT_NAME ? undefined : resolveTool(this.tools, n, this.loadedTools, this.restriction());
      if (r === undefined || !r.ok) missing.push(r !== undefined && !r.ok && r.reason !== "not_found" ? `${n} (${r.message})` : n);
      else if (r.tool.delegable === false) missing.push(`${n} (not delegable: it changes this agent's own state)`);
      else out.push(r.tool);
    }
    return missing.length > 0 ? `Unknown tools: ${missing.join(", ")}` : out;
  }

  /**
   * 模型给的 spec → 子循环的入参（同步的那部分）。fresh：点名的工具、模型给的 system、空白种子、不补任务清单。
   * fork：父此刻的菜单（交不出去的换成替身，见 `forkMenu`）、父的 prompt（system 与 prompt 消息，跑之前再装配，见 `subagentPrompt`）、父的 working context 截到最后一条
   * assistant 之前（那条正是派出它的这一轮：tool_use 还没有结果，不该让子看见半截；同批的兄弟结果也一并截掉）、任务清单照父的规则补。
   * 种子在派出那一刻定格：后台子 agent 跑起来之后父的 transcript 还在长，子看到的是派它时的那份。
   */
  private prepareSubagent(spec: SubagentSpec): { ok: true; system: SubagentSystem; tools: AgentTool[]; seed: AgentMessage[]; missingNotes: "inherit" | "none" } | { ok: false; message: string } {
    if (spec.mode === "fresh") {
      const tools = this.subagentTools(spec.tools);
      if (typeof tools === "string") return { ok: false, message: tools };
      return { ok: true, system: { kind: "given", prompt: spec.systemPrompt }, tools, seed: [], missingNotes: "none" };
    }
    const view = buildWorkingMessages(this._state.messages, this._state.compaction);
    let cut = view.length;
    for (let i = view.length - 1; i >= 0; i--) {
      if (view[i]!.role === "assistant") {
        cut = i;
        break;
      }
    }
    return { ok: true, system: { kind: "parent" }, tools: this.forkMenu(), seed: view.slice(0, cut), missingNotes: "inherit" };
  }

  /**
   * fork 的 prompt = 父这次 run 的那份装配（同一批段、同一个冻结的模型）：system 连同 messages 载体的段（记忆正文、项目指令）；
   * 再加逐项照摆的菜单，前缀与父一样，厂商缓存能接着用。fresh 的 system 是模型给的，不带父的任何段。
   */
  private subagentPrompt(system: SubagentSystem, scope: AgentAdmissionExecuteScope): Promise<{ systemPrompt: string | null; promptMessages: readonly AgentMessage[] }> {
    return system.kind === "given" ? Promise.resolve({ systemPrompt: system.prompt, promptMessages: [] }) : this.assemble(scope.modelBinding.model);
  }

  /** 前台委派：嵌在父 run 的这次工具执行里跑到完；父的 abort 一路级联进来（用的是工具拿到的 signal）。回执逐条推进度。 */
  private async spawnSubagentForeground(spec: SubagentSpec, ctx: { runId: string; turnId: string; toolCallId: string; signal?: AbortSignal; onProgress?: (text: string) => void }): Promise<SubagentOutcome> {
    const scope = this.activeScope;
    if (scope === undefined) return { kind: "error", message: "a subagent can only be spawned from inside a run", receipts: [] };
    const prepared = this.prepareSubagent(spec);
    if (!prepared.ok) return { kind: "error", message: prepared.message, receipts: [] };
    const progress = subagentProgress(ctx.onProgress);
    const book = makeReceiptBook((r) => progress.note(`\n[report ${renderReceiptLine(r)}]\n`));
    const result = await this.runSubagent(
      {
        prompt: spec.prompt,
        ...(await this.subagentPrompt(prepared.system, scope)),
        tools: spec.mode === "fork" ? prepared.tools : [...prepared.tools, book.tool],
        seed: prepared.seed,
        source: { kind: "subagent", parentRunId: scope.runId, parentToolCallId: ctx.toolCallId, background: false, ...subagentShape(spec, prepared) },
        // 指回父 run 里派出它的那次 tool.execute（2026-12-08）
        links: [toolCallLink(ctx)],
        missingNotes: prepared.missingNotes,
        compaction: "inherit",
        maxIterations: spec.maxIterations ?? SUBAGENT_DEFAULT_MAX_ITERATIONS,
      },
      scope,
      ctx.signal ?? scope.signal,
      progress.emit,
    );
    return subagentOutcome(result, [...book.receipts]);
  }

  /**
   * 后台委派：后台队列上 kind "subagent" 的任务（`BackgroundTask.kind` 预留的那个）。模型绑定在派出那一刻捕获，
   * 父 run 结束后子 agent 照跑；随 agent 收摊（`killAllBackground` 抹 signal）。
   * 每条回执当场投一条环境消息进 inbox（2026-09-14 拍板：允许多次提交，父空闲时每条都会唤醒一轮，不另加节流），
   * 结束再投一条收尾（终态与条数；没交过回执才带末条正文——fork 没有回执，恒带）。
   */
  private spawnSubagentBackground(spec: SubagentSpec, label: string, startedBy: ToolCallRef): { ok: true; id: string } | { ok: false; message: string } {
    const scope = this.activeScope;
    if (scope === undefined) return { ok: false, message: "a subagent can only be spawned from inside a run" };
    const prepared = this.prepareSubagent(spec);
    if (!prepared.ok) return { ok: false, message: prepared.message };
    let final: SubagentOutcome = { kind: "aborted", receipts: [] };
    let taskId = "";
    let write: (chunk: string) => void = () => {};
    const book = makeReceiptBook((r) => {
      write(`\n[report ${renderReceiptLine(r)}]\n`);
      // ref 带 seq：inbox 按 source + ref 去重，每条回执各是一条；收尾那条用裸 task id。回执与收尾一样挂回派它的那次工具调用（2026-11-17）
      this.deliver({ ...environmentMessage(`Subagent ${taskId} (${label}) receipt ${renderReceiptLine(r)}`, BACKGROUND_KIND, `${taskId}#${r.seq}`), startedBy } as AgentMessage);
    });
    const started = startBackground(this.background, {
      kind: "subagent",
      label,
      startedBy,
      run: async (bg) => {
        write = (chunk) => bg.write(chunk);
        const result = await this.runSubagent(
          {
            prompt: spec.prompt,
            ...(await this.subagentPrompt(prepared.system, scope)),
            tools: spec.mode === "fork" ? prepared.tools : [...prepared.tools, book.tool],
            seed: prepared.seed,
            // taskId 此刻已赋上：source 在上面那次 await（subagentPrompt）之后才求值，startBackground 那时早已返回
            source: { kind: "subagent", parentRunId: scope.runId, parentToolCallId: startedBy.toolCallId, background: true, ...subagentShape(spec, prepared), ...(taskId === "" ? {} : { backgroundId: taskId }) },
            // 指回父 run 里派出它的那次 tool.execute（2026-12-08）
            links: [toolCallLink(startedBy)],
            missingNotes: prepared.missingNotes,
            compaction: "inherit",
            maxIterations: spec.maxIterations ?? SUBAGENT_DEFAULT_MAX_ITERATIONS,
          },
          scope,
          bg.signal,
          subagentProgress((text) => bg.write(text), true).emit,
        );
        final = subagentOutcome(result, [...book.receipts]);
        if (final.kind === "error") throw new Error(final.message);
        if (final.kind === "aborted") throw new Error("aborted");
      },
      onEnd: (task) => environmentMessage(subagentEndNotice(task, label, final, spec.mode), BACKGROUND_KIND, task.id),
    });
    if (!started.ok) {
      return {
        ok: false,
        message:
          started.reason === "too_many_running"
            ? `${started.running}/${started.max} background jobs are already running; collect some first`
            : `The background queue is full (${started.tasks}/${started.max})`,
      };
    }
    // run 在 startBackground 里同步起步，但第一条回执最早也在第一次模型回复之后：那时这个 id 早就赋上了
    taskId = started.task.id;
    return { ok: true, id: started.task.id };
  }

  private async createContextSnapshot(scope: AgentAdmissionExecuteScope): Promise<AgentContext> {
    // 用 admission 冻结的模型装配——{{model}} 说的必须是这次 run 真用的那个。
    // 装配循环逐段走的那一遍顺手交出段清单（观测的 prompt.assembled，O(段数)；没接观测就不收）
    const probe = this.agentProbeNow();
    let report: AssembleReport | undefined;
    const { systemPrompt, promptMessages } = await this.assemble(scope.modelBinding.model, probe === undefined ? undefined : (r) => (report = r));
    if (probe !== undefined && report !== undefined) {
      const owners = promptSectionOwners(this.promptSections);
      probeAgent(probe, {
        kind: "prompt_assembled",
        sections: report.sections.map(({ section, status, chars }) => ({ name: section.name, order: section.order, carrier: section.carrier ?? "system", owner: owners.get(section) ?? null, status, chars })),
        variables: report.variables,
        chars: systemPrompt?.length ?? 0,
        text: systemPrompt ?? null,
      });
    }
    this.lastPrefixEstimate = prefixEstimate({ systemPrompt, promptMessages }); // usage 到达时算校准比要用同一份 system 与 prompt 消息的字符估
    return {
      systemPrompt,
      promptMessages,
      messages: [...this._state.messages], // 快照：循环拿的是那一刻的副本
      compaction: this._state.compaction, // 视图状态随快照走；流水线改了它会经 compaction_end 写回 _state
      // 工具**不进快照**：它是装备，每轮经 config.getTools() 重取
    };
  }

  /** 冻结的记忆正文作废：正文、通知基线与冻结时的版本一起清，下一次组装重取（`MemoryFreeze`）。 */
  private invalidateMemoryFreeze(): void {
    this.memoryFreeze.text = null;
    this.memoryFreeze.files = null;
    this.memoryFreeze.shown = null;
  }

  /**
   * 两次 run 之间记忆变了：给本 run 追加的那条变化通知（`memoryUpdateMessage`，只列路径）。没变 / 没装记忆 = null。
   * 与段 `render()` 抛错同一个档位：失败只留诊断、不挡这个 run——模型仍可用 `view` 读到新内容。
   */
  private async memoryUpdate(): Promise<AgentMessage | null> {
    if (this.memory === undefined || !this.promptSections.has("memory")) return null;
    try {
      return await memoryUpdateMessage(this.memory, this.memoryFreeze);
    } catch (e) {
      this.reportDiagnostic({ code: "memory_update_failed", message: errText(e) });
      return null;
    }
  }

  /**
   * prompt 组装（2026-09-01 改为 extension 出段）：把 `AgentPrompt` registry 里的段按 order 装起来，
   * `{{变量}}` 从同一 registry 的变量表取值。每次 run 调一次 = **冻结的是时刻,不是内容**：
   * run 内 system 逐字节不变，记忆写盘、skill 激活都动不了它。
   * 两种失败两种档位：段 `render()` 抛错 = 该段隐形 + 诊断留痕；**变量引用错 = 抛**
   * （`PromptVariableError`，作者错误，让这次 run 以 error 收场，不静默）。
   * `model` 缺省取当前装备——外部（测试、诊断）直接调时用；run 内传 admission 冻结的那份。
   *
   * 这个方法只交 **system 那一份**（system 载体的段拼成的字符串）；连 messages 载体的段一起要的走 `assemble()`。
   */
  async assemblePrompt(
    model: Readonly<{ provider: string; id: string }> = this._state.model,
    /** 装配循环的逐段结论（观测用，`createContextSnapshot` 给）。 */
    onReport?: (report: AssembleReport) => void,
  ): Promise<string | null> {
    return (await this.assemble(model, onReport)).systemPrompt;
  }

  /**
   * 一次装配的两份（`PromptSection.carrier`，2026-11-16）：`systemPrompt` 是 system 载体的段拼成的字符串；
   * `promptMessages` 是 messages 载体的段，一段一条环境消息（`source` 是段名）、按 order，送模时排在 transcript 视图之前，
   * 不进 transcript。主循环每个 run 装一次；沿用主循环 prompt 的调用（记忆提取、fork 的子 agent）也从这里取——
   * 段的文本没变，拿到的就是同一个消息对象（`promptMessageCache`），前缀与主循环逐字相同。
   * 消息的 `at` 固定为 0：它不进 transcript，重装时不该只因时间不同而换字节。
   */
  private async assemble(
    model: Readonly<{ provider: string; id: string }> = this._state.model,
    onReport?: (report: AssembleReport) => void,
  ): Promise<{ systemPrompt: string | null; promptMessages: readonly AgentMessage[] }> {
    const ctx: AssembleContext = {
      workspace: this._state.workspace,
      model: { provider: model.provider, id: model.id },
      agentId: this.product,
      sessionId: this._state.sessionId,
    };
    const assembled = await assembleSections(
      [...this.promptSections.values()],
      this.promptVariables,
      ctx,
      ({ section, error }) => {
        void this.hooks.notify(
          { type: "notification", kind: "error", message: `[prompt_section_failed] ${section}: ${errText(error)}` },
          this.hookContext(),
        );
      },
      onReport,
    );
    const cache = this.promptMessageCache;
    const promptMessages = assembled.messages.map(({ name, text }) => {
      const cached = cache.get(name);
      if (cached !== undefined && cached.role === "environment" && cached.content.length === 1 && cached.content[0]!.type === "text" && cached.content[0]!.text === text) return cached;
      const fresh = environmentMessage(text, name, undefined, 0);
      cache.set(name, fresh);
      return fresh;
    });
    // 这次没出消息的段（卸掉了、渲染为空、失败）不留旧的那条
    if (cache.size > promptMessages.length) {
      const live = new Set(assembled.messages.map((m) => m.name));
      for (const name of cache.keys()) if (!live.has(name)) cache.delete(name);
    }
    return { systemPrompt: assembled.system, promptMessages };
  }

  /** 循环的入参：装备来自这次 admission 冻结的 binding（model seam），不再读 Agent 的活字段。 */
  private createLoopConfig(scope: AgentAdmissionExecuteScope): AgentLoopConfig {
    const binding = scope.modelBinding;
    const state = this._state; // 给下面 workspace 的 getter 用：切目录在轮中途发生，要现读
    return {
      model: binding.model as Model, // RunModelSnapshot 与 Model 同形——JSON-like 的冻结副本
      runId: scope.runId,
      saveToolOutput: (file, text) => this.toolOutputs.write(file, text),
      permission: this.permissionStage(scope),
      halt: (runId) => {
        const halted = this.safetyHalts.get(runId);
        if (halted !== undefined) this.safetyHalts.delete(runId);
        return halted;
      },
      sessionId: this._state.sessionId,
      thinkingLevel: binding.thinkingLevel,
      maxRetryDelayMs: binding.maxRetryDelayMs,
      convertToLlm: this.convertToLlm,
      transformContext: this.transformContext,
      getApiKey: binding.getApiKey,
      getTools: () => visibleTools(this.tools, this.loadedTools, this.restriction()), // 菜单 = 常驻 + 已加载的延迟工具，再交上角色收紧的那一份
      // 被角色收紧挡住的名字**这里也要不见**：`knownToolNames` 与 `resolveTool` 是同一个口径的两半
      // （`explainMissingTool` 先问前者、再问后者）。只在后者挡住的话，模型点它会收到
      // 「Tool 'x' has been unloaded」——它从没装过、更没卸过，这句话是假的。
      knownToolNames: () => {
        const only = this.restriction();
        return [...this.tools.keys()].filter((n) => only === undefined || only.has(n));
      },
      resolveTool: (name) => resolveTool(this.tools, name, this.loadedTools, this.restriction()),
      // 任务清单不在模型看得到的对话里了就补一条（`taskNote`）。门控读本轮菜单：没有 TaskList 可调就不提清单
      missingNotes: (visibleTools, view) => {
        if (this.tasks.size === 0 || !visibleTools.has("TaskList")) return [];
        const note = taskNote(this.tasks, view());
        return note === null ? [] : [note];
      },
      // RunIntakeGate 的循环侧。两条队列出来的消息同样要过 userPromptSubmit 准入，source 如实标；
      // 开关门本身是 gate 里的同步步，准入在 drain 之后才 await。
      intake: {
        openTurn: (turnId) => this.intake.openTurn(turnId),
        closeTurn: async () => (await this.admitUserMessages(this.intake.closeTurn(), "steer")).admitted,
        drainFollowUps: async () => (await this.admitUserMessages(this.intake.drainFollowUps(), "followUp")).admitted,
        tryCloseRun: async () => {
          // 关不上 = 有货：准入后若全被拦下，门还开着，再试关——直到关上或有可消费的
          for (;;) {
            const drained = this.intake.tryCloseRun();
            if (drained === null) return null;
            const { admitted } = await this.admitUserMessages(drained, "followUp");
            if (admitted.length > 0) return admitted;
          }
        },
        // 中断与插话（2026-11-05）：中断只停 reply 的当前这一步；插话让本 turn 还没启动的工具不再启动
        beginStep: () => this.intake.beginStep(),
        takeInterrupt: () => this.intake.takeInterrupt(),
        steered: () => this.intake.steered,
        // 门里剩的 + loop 已 drain 却没吸收的（turn 交出的 steer、达 reply 上限时 drain 出的 followUp）一起报
        closeRun: (extra) => {
          const left = this.intake.closeRun();
          this.reportUnconsumed(
            { steers: [...left.steers, ...(extra?.steers ?? [])], followUps: [...left.followUps, ...(extra?.followUps ?? [])] },
            "run 结束",
          );
        },
      },
      hooks: this.hooks,
      hookContext: this.hookContext(),
      maxIterations: this.maxIterations,
      maxReplies: this.maxReplies,
      timeoutMs: this.timeoutMs,
      retryPolicy: binding.retryPolicy,
      // 阶段每次流水线跑之前重取——registry 里装卸的策略在轮边界生效
      compaction: {
        ...(this.compaction.reserveTokens !== undefined ? { reserveTokens: this.compaction.reserveTokens } : {}),
        getStages: () => [...this.compactionStages.values()],
        calibration: this.lastCalibration,
        floor: this.compactionFloor,
        onFloor: (floor) => {
          this.compactionFloor = floor;
        },
        now: () => this.clock.now(),
      },
      // **现读**：`setWorkspace()`（worktree 隔离）在轮中途改它，下一次工具执行就要看到新目录
      get workspace() {
        return state.workspace;
      },
    };
  }

  /** 交给各 harness 的宿主口。**没有 assertMutable**——生效时机靠 ResourceStatus 在轮边界解决，
   *  异步源（MCP 回调、文件监听）没法「先问再改」。 */
  /** harness 的诊断出口：变成一条 notification，同时入账（`agent.diagnostic`）。**不上报就是静默失败**。 */
  private reportDiagnostic(d: Diagnostic): void {
    this.noteDiagnostic(d, "agent");
    void this.hooks.notify(
      { type: "notification", kind: "error", message: `[${d.code}] ${d.message}${d.path !== undefined ? ` (${d.path})` : ""}` },
      this.hookContext(),
    );
  }

  /**
   * 关掉这个 agent。语义定死为一句话:**等一切静默,然后资产归零**。
   *
   * 分工:harness 的 `dispose()` 只负责**收活物**（杀后台任务、关 MCP 连接），
   * 且契约是「返回时真的干净了」；**清空资产是 agent 自己的事**——资产本来就是它的，
   * 不该由 harness 代清（这一条是 2026-08-05 归属拍板的直接推论）。
   */
  async dispose(): Promise<void> {
    // 幂等：第二次调用拿到同一个结果，不再跑一遍收摊——
    // 再跑一遍会把已经关掉的存储再关一次、把已经归零的资产再清一次，两者都可能抛。
    if (this.disposeInFlight === undefined) {
      this.disposeInFlight = this.doDispose();
      this.syncAvailability();
    }
    return this.disposeInFlight;
  }

  private async doDispose(): Promise<void> {
    // 顺序是契约的一部分，三段，**不许调换**：
    //   ① 停止新活动（含等在飞的那些真的停下来）
    //   ② 等**全部落盘**settle —— 循环、dream、定时器那一拍、inbox、session、任务清单
    //   ③ 关一次存储
    // 上一版把 ③ 排在了 ② 前面（`settleWrites()` / `sessionService.settle()` 在
    // `dispose()` **之后**才跑），于是 store 关掉之后 inbox 与 schedule 还在往里写（实测）。
    //
    // **每一档、每一项都要发生**（「全尝试」）：一个 disposer reject 不能让
    // 其余清理和资产归零被跳过。上一版 ② 用 `Promise.all`，第一个 reject 之后剩下的错误全丢、
    // 也不等它们真的做完；③ 用 `for…await`，第一个抛出后后面的存储根本没关。
    // 这里全部 all-settled，最后把收到的错误**聚合**抛出，一个都不吞。
    const errors: unknown[] = [];
    const attempt = async (work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (e) {
        errors.push(e);
      }
    };
    // **每一项都包成 thunk**：`d.dispose()` 若在返回 Promise 之前就同步 throw，直接写在数组字面量里
    // 会让数组构造当场中断——后面的 disposer 和 ③ 段全部跳过，all-settled 形同虚设。
    const job = (work: () => Promise<unknown>): Promise<unknown> => Promise.resolve().then(work);
    const allSettled = async (jobs: readonly Promise<unknown>[]): Promise<void> => {
      for (const r of await Promise.allSettled(jobs)) {
        if (r.status === "rejected") errors.push(r.reason);
      }
    };

    /* ① 停止新活动 */
    // 先关 steer / followUp intake：之后一律 rejected(runtime-disposed)；accepted 未消费的显式报出。
    this.reportUnconsumed(this.intake.dispose(), "dispose");
    // 再封 ask 账本：还在等人的 ask 以 runtime-disposed 封口（早于下面的 abort，否则会被记成 run-aborted）。
    this.permissions.dispose();
    this.questions.dispose();
    // 关 admission：排队的 rejected(stopping)、在跑的 abort 并等它 close；之后的 enqueue 一律 rejected
    await this.admission.close("stopping");
    if (this.activeRun !== undefined) {
      this.abort(ABORT_REASON.dispose);
      await this.activeRun.promise;
    }
    // **整理也得收干净，而且要等它真停。** 上一版只在 `abort()` 里发了个信号就往下走，
    // 于是 `stop()` 返回、lease 已释放、新 holder 已经拿到锁之后，旧 Agent 的 dream
    // 仍在往 memory 里写——单写者当场破（实测复现）。
    await this.settleDream();
    await this.settleHostCalls(ABORT_REASON.dispose);
    this.stopInboxPoll(); // 轮询只读盘、不写，所以取消即可，没有「在飞的那一拍」要等
    if (this.schedule !== undefined) {
      // 取消 timer **并等在飞的那一拍**：`stopSchedule()` 只挡后续，挡不住已经开始的那次，
      // 而它还会写 `schedules.json`。
      stopSchedule(this.schedule);
      await settleTick(this.schedule);
    }

    /* ② 收活物 + 等全部落盘 settle */
    // 并发收活物——它们互不依赖，逐个 await 只是白等
    const memory = this.memory;
    const schedule = this.schedule;
    await allSettled([
      job(() => killAllBackground(this.background.tasks, { report: (d) => this.reportDiagnostic(d) })),
      job(() => this.mcp?.dispose() ?? Promise.resolve()),
      // 别把清单丢了：有落盘端口就先写回去。**走写链**不裸调 `saveTasks`——
      // 裸调会与 `pendingWrites` 里在飞的那笔并发，正是 review 第 2 条点的第二处。
      job(() => this.enqueueTaskWrite()),
      ...(memory !== undefined ? [job(() => disposeMemory(memory))] : []),
      ...(schedule !== undefined ? [job(() => disposeSchedule(schedule))] : []),
      ...this.disposables.map((d) => job(() => d.dispose())),
      // adopt 过来的 agent 域值：**本 Agent 是唯一 dispose owner**，这里排空账本。
      // 排在 ③ 之前：agent 域先收、进程域（borrow 的 root store）后关，方向是 consumer → provider。
      job(() => this.adoption?.drain() ?? Promise.resolve()),
    ]);
    // 在飞的 inbox 落盘、会话的未 settle 写——**都必须在关存储之前**
    await attempt(() => this.settleWrites());
    await attempt(async () => await this.sessionService?.settle());
    // **一句话都没说过的那段，收摊时把 meta 撤掉**（2026-09-04，sessions.md §3）：
    // 起来就退出的会话不该留在别人的清单里、也不该被 `--continue` 挑中。
    //
    // 两道闸都必须过：本段没有任何 entry（`discardIfUnused` 自己判），以及
    // **inbox 里没有待消费的记录**——有人给它留过话就不能撤，撤了那条留言就成了孤儿。
    // 撤在 settle 之后：先把该落的落完，再决定这一段算不算数。
    //
    // inbox 这道闸**按盘上判，不按内存计数**（review 2026-09-07）：别的进程可能刚往 `inbox/` 投了一条，
    // `pendingCount` 看不见它。`refresh()` 只读盘、只加不减，settle 之后调是安全的；读不出盘就不裁决。
    // refresh 与撤 meta 之间仍有一个微秒级窗口（那一格里投进来的会成孤儿），登记为已知。
    let inboxReadable = false;
    await attempt(async () => {
      await this.inbox.refresh();
      inboxReadable = true;
    });
    if (inboxReadable && this.inbox.pendingCount === 0) {
      const id = this._state.sessionId;
      if (id !== null) await attempt(async () => void (await this.sessionService?.discardIfUnused(id)));
    }

    /* ③ 关一次。顺序保持（关存储有先后），但每一条都要试到。 */
    for (const d of this.finalDisposables) await attempt(() => d.dispose());

    // 活物收完了，东西归零。**先停掉自动落盘**：下面的 `tasks.clear()` 会触发 onChange，
    // 而那时 store 已经在 ③ 里关掉了——写进去只会是一次必然失败的空快照。
    this.taskPersistSuppressed = true;
    this.tools.clear();
    this.skills.clear();
    this.background.tasks.clear();
    this.tasks.clear();

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `dispose 期间 ${errors.length} 处失败（已全部尝试）：${errors.map(errText).join("；")}`);
    }
  }

  /**
   * loop 看到的授权 stage：policy 只裁决，ask 的登记/超时/中止/回答全在本 Agent 的 ledger。
   * `responder:"none"` 的策略若返回 ask，这里把它折成 policy deny——诚实缺席，不生成 ask、不等人。
   */
  private permissionStage(scope: AgentAdmissionExecuteScope, askSignal?: AbortSignal): PermissionStage {
    // 每次建 stage 时现读：扩展在 mount 期换掉策略之后，下一次 run 就该用新的那份
    const policy = this.policySlots.values.permission;
    const binding = scope.modelBinding;
    // 策略多看两样（2026-11-15）：用户本人说的话、一次用本会话模型的调用。params 仍是 loop 冻结的同一份对象
    const forPolicy = (input: PermissionAuthorizeInput): PermissionPolicyInput =>
      Object.freeze({ ...input, userIntent: this.userIntent(), askModel: (r: { system: string; prompt: string }) => this.askModel(binding, r, askSignal) });
    /** 预告过的那几步提前发出去的判断：工具调用 id → 判的是哪一步（工具名 + 参数）、判断。只留最近一条消息的。 */
    const ahead = new Map<string, { step: string; review: SafetyReview }>();
    const stepOf = (input: PermissionAuthorizeInput): string => JSON.stringify([input.toolName, input.params]);
    const classifier = this.safetyClassifier;
    return {
      ...(classifier === null
        ? {}
        : {
            announce: (inputs: readonly PermissionAuthorizeInput[]): void => {
              ahead.clear();
              const due = inputs.filter((i) => classifier.covers(i.toolName));
              if (due.length < 2) return; // 只有一个要判：轮到它时再判，不会更慢
              for (const input of due) {
                const review = classifier.review(forPolicy(input));
                if (review === null) continue;
                review.catch(() => {}); // 可能没有人来取（hook 拦下了、中途停了）
                ahead.set(input.toolCallId, { step: stepOf(input), review });
              }
            },
          }),
      authorize: async (input) => {
        const policyInput = forPolicy(input);
        // 先验形再看 kind：策略返回 null/"bogus" 时，这里要给出「非法裁决」而不是 TypeError
        let verdict = normalizeVerdict(await policy.authorize(policyInput));
        // 安全分类器排在策略之后：策略拒或问照它的；放行的、又不在免判名单上的，再判一次（扩展换了策略也照样判）。
        // 名单只看工具名，写进扩展目录之类要看参数才知道的那几步，名字在名单上也判（`permission/review-anyway.ts`）
        if (
          verdict.kind === "allow" &&
          this.safetyClassifier !== null &&
          (this.safetyClassifier.covers(input.toolName) || (await this.reviewAnyway?.(input)) === true)
        ) {
          // 提前判过、参数没被 hook 改过的，用那次的结果
          const early = ahead.get(input.toolCallId);
          const judged = await this.safetyClassifier.judge(policyInput, early !== undefined && early.step === stepOf(input) ? early.review : null);
          verdict = normalizeVerdict(judged.verdict);
          // 分类器判拦：拒绝的分类标成 safety_classifier（观测用，给模型的话不变）
          if (verdict.kind === "deny") verdict = { ...verdict, cause: "safety_classifier" };
          // 判拦到上限、又没人能答「问人」（全自动）：这一步拒掉，这个 run 在下一轮开头停下，结局 `error{safety_stopped}`——
          // 不让模型对着一路被拒的工具接着跑，调用方拿到的是明确的安全终止原因（2026-11-16）。有人能答时照旧：余下的动作改问人
          const unanswerable = policy.responder === "none" || (policy.responder === "host" && policy.askTimeoutMs === null && !this.hooks.hasSubscribers());
          if (judged.limit !== undefined && unanswerable && verdict.kind !== "allow") {
            const times = judged.limit.kind === "in_a_row" ? `连着判拦了 ${judged.limit.blocks} 次` : `一共判拦了 ${judged.limit.blocks} 次`;
            this.safetyHalts.set(
              input.runId,
              agentError("internal", "safety_stopped", `安全分类器在这次请求里${times}，没有人能确认，请求停在这里。最后一次是 ${input.toolName}：${verdict.reason}`, false),
            );
            verdict = { kind: "deny", reason: verdict.reason, cause: "safety_classifier" };
          }
        }
        if (verdict.kind === "ask" && policy.responder === "none") {
          return { kind: "deny", reason: `${verdict.reason} (the policy asks for approval, but no responder is configured: ask counts as deny)`, cause: "no_responder" };
        }
        // 「宿主会回答」但此刻没有任何订阅者——不开 ask（开了就是永久 pending），当场拒。
        // 放在 stage 里而不只在 run 入口：Dream 等不经 runWithLifecycle 的路径也走这条 stage。
        if (verdict.kind === "ask" && policy.responder === "host" && policy.askTimeoutMs === null && !this.hooks.hasSubscribers()) {
          return { kind: "deny", reason: `${verdict.reason}（声明了 responder:"host" 但没有 subscribeLifecycle 订阅者：无人回答，拒绝）`, cause: "no_subscriber" };
        }
        return verdict;
      },
      ask: (input, signal) => this.permissions.openAsk(input, { timeoutMs: policy.askTimeoutMs, signal }),
    };
  }

  /**
   * 本会话里用户本人说的话（`PermissionPolicyInput.userIntent`）：transcript 里 `human` / `steer` 用户消息的文字，旧的在前。
   * harness 插的话、工具结果、模型正文、环境消息都不算——它们不是用户写的。
   */
  private userIntent(): readonly string[] {
    const out: string[] = [];
    for (const m of this._state.messages) {
      if (m.role !== "user" || (m.source !== "human" && m.source !== "steer")) continue;
      const text = m.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
      if (text !== "") out.push(text);
    }
    return Object.freeze(out);
  }

  /**
   * 一次不带工具的模型调用（`PermissionPolicyInput.askModel`）：用这个 run 冻结的模型装备，受 run 的 signal 管。
   * 出错或被中止 → reject，不返回半截文字。不进 transcript、不记观测——它是授权的一部分，不是对话。
   * 思考用这个模型最低的一档：有的模型关不掉（目录里没有 `off`），给它 `off` 会被忽略、按服务端缺省去想，一个词的回答也要等很久。
   * `own`：不属于当前 run 的调用（宿主发起的工具调用）自己的 signal；不给就用当前 run 的。
   */
  private async askModel(binding: RunModelBinding, request: { system: string; prompt: string }, own?: AbortSignal): Promise<string> {
    const signal = own ?? this.signal;
    const model = binding.model as Model;
    const apiKey = await binding.getApiKey?.(model.provider);
    const stream = await binding.streamFunction(
      model,
      { systemPrompt: request.system, messages: [{ role: "user", content: [{ type: "text", text: request.prompt }] }], tools: [] },
      { ...(signal !== undefined ? { signal } : {}), ...(apiKey !== undefined ? { apiKey } : {}), thinkingLevel: leastThinking(model) },
    );
    const final = await stream.result();
    if (final.stopReason === "error" || final.stopReason === "aborted") {
      throw new Error(final.error?.message ?? `the model call ended with ${final.stopReason}`);
    }
    // 只要正文，不要中途说明：判断按行找结论，进度粘在前面会让「ALLOW」不再独占一行，读成答不清
    return textWithoutCommentary(final);
  }

  /**
   * hook 拿到的现场。**只有现场，没有命令面**（2026-08-25 决策记录）：
   * 上一版这里给了 steer/followUp/abort 和「直调 InternalTool」——后者绕开循环流水线
   * （preToolUse 拦截、事件、结果入账），是一条不受拦截的后门，与 `HookEffect[]` 一并删除。
   */
  private hookContext(origin: HookOrigin = "model"): HookContext {
    return {
      origin,
      hookId: "", // 占位：HookRuntime 调每条 hook 时填成它的注册 id
      signal: this.signal,
    };
  }

  /* ───────────── 私有：事件 → 状态的归约路径 ───────────── */

  private async emit(event: AgentEventInput): Promise<void> {
    await this.processEvents(event);
  }

  /**
   * 同步调用点（setter、run 开合、集合回调）发事件用：归约在 `processEvents()` 的第一个 await 之前就做完，
   * 所以状态照样当场生效；落盘抛的错记成诊断，不成 unhandled rejection、也不打断调用方（订阅方抛的在派发时就接住了）。
   */
  private emitDetached(event: AgentEventInput): void {
    this.processEvents(event).catch((e: unknown) => this.reportDiagnostic({ code: "event_delivery_failed", message: errText(e) }));
  }

  /** 同一拍里对同一视图的多次改动合成一条 `view_changed`（恢复任务清单、热部署卸一批工具时会连着改几十次）。 */
  private readonly viewsPending = new Set<"tools" | "tasks">();
  private noteViewChanged(view: "tools" | "tasks"): void {
    if (this.viewsPending.has(view)) return;
    this.viewsPending.add(view);
    queueMicrotask(() => {
      this.viewsPending.delete(view);
      this.emitDetached({ type: "view_changed", view });
    });
  }

  /** 上一次发出去的接活判据；null = 还没发过（第一次核对必发）。 */
  private lastAvailability: string | null | undefined = undefined;
  /** `acceptsWork` 的判据变了就发 `availability_changed`。调用点见 `refuseWorkReason()` 的说明。 */
  private syncAvailability(): void {
    // 对外的 `availability_changed` 带的是那句话（公开事件不变），比较也按那句话
    const reason = this.refuseWorkReason()?.text ?? null;
    if (reason === this.lastAvailability) return;
    this.lastAvailability = reason;
    this.emitDetached({ type: "availability_changed", acceptsWork: reason === null, reason });
  }

  /**
   * 三步顺序**不可换**：
   *   ① 归约状态 ② 增量交给 SessionService ③ 逐个 await listener
   * 监听器看到的必须是已经生效的状态——反过来就会读到旧值。
   */
  private async processEvents(input: AgentEventInput): Promise<void> {
    const event = { ...input, seq: this.seq++, at: Date.now() } as AgentEvent;
    // 水位先落：这一拍之后读到的 state 就该说「我已经吸收到这号了」（见 `AgentState.lastSeq`）
    this._state.lastSeq = event.seq;

    switch (input.type) {
      case "agent_start":
        this._state.status = "generating";
        this.openLayers = { replyId: null, turnId: null, attempt: null };
        // 运行状态落盘（2026-09-03）：只在 idle ↔ working 这条边上写，generating / acting / compacting
        // 是 working 的子态——别人只关心「现在问它，它能马上答吗」。
        this.publishPhase("working");
        break;
      case "reply_start":
        this.openLayers.replyId = input.replyId;
        break;
      case "reply_end":
        this.openLayers.replyId = null;
        break;
      case "turn_start":
        // iteration = turnId 的 n（该 turn 在它的 reply 里的序号）
        this._state.iteration = turnNumberOf(input.turnId);
        this.openLayers.turnId = input.turnId;
        break;
      case "turn_end":
        this.openLayers.turnId = null;
        break;
      case "attempt_start":
        this.openLayers.attempt = input.attempt;
        break;
      case "attempt_end":
        this.openLayers.attempt = null;
        break;
      case "message_start":
        this._state.status = "generating";
        break;
      case "message_update":
        this._state.streamingMessage = { ...input.message, at: Date.now() };
        break;
      case "message_end":
        this._state.streamingMessage = undefined;
        this._state.messages = [...this._state.messages, input.message];
        break;
      case "tool_execution_start": {
        this._state.status = "acting";
        const next = new Set(this._state.pendingToolCalls);
        next.add(input.toolCallId);
        this._state.pendingToolCalls = next;
        break;
      }
      case "tool_execution_end": {
        const next = new Set(this._state.pendingToolCalls);
        next.delete(input.toolCallId);
        this._state.pendingToolCalls = next;
        if (next.size === 0) this._state.status = "generating";
        break;
      }
      case "compaction_start":
        this._state.status = "compacting";
        break;
      case "compaction_end":
        this._state.status = "generating";
        if (input.stages.length > 0) {
          this._state.compaction = input.compaction;
          // 历史被改写，缓存本来就断了：顺势让记忆正文段重取一次——完整的现行内容随之回来，之前的变化通知不再需要
          this.invalidateMemoryFreeze();
        }
        this._state.contextTokens = input.contextTokens;
        break;
      case "retry_scheduled":
        this._state.retryCount = input.attempt;
        break;
      case "usage": {
        // 这一轮送模的上下文有多大，provider 说了算（输入 + 它自己的输出 = 下一轮至少这么大）
        const tokens = input.usage.inputTokens + input.usage.outputTokens;
        this._state.contextTokens = tokens;
        // 校准比：真值扣掉固定开销（工具 schema），与同一份视图（system + prompt 消息 + 到这条 assistant 为止的投影；
        // usage 事件紧跟它的 message_end）的字符估之比——与压缩流水线同一个算法（`calibrationFrom`）。
        // 记下来给手动压缩与下一个 run 的首轮用——那两处没有 usage 基准
        const raw = this.lastPrefixEstimate + estimateTokens(buildWorkingMessages(this._state.messages, this._state.compaction));
        if (raw > 0) {
          const menu = visibleTools(this.tools, this.loadedTools, this.restriction());
          this.lastCalibration = calibrationFrom(tokens, raw, fixedOverhead(menu));
        }
        this._state.usage = {
          inputTokens: this._state.usage.inputTokens + input.usage.inputTokens,
          outputTokens: this._state.usage.outputTokens + input.usage.outputTokens,
          // 只要有一边报过缓存就带着累计值；两边都没报过则字段保持缺席（没报≠0）
          ...(this._state.usage.cachedInputTokens !== undefined || input.usage.cachedInputTokens !== undefined
            ? { cachedInputTokens: (this._state.usage.cachedInputTokens ?? 0) + (input.usage.cachedInputTokens ?? 0) }
            : {}),
        };
        break;
      }
      case "equipment_changed":
        if (input.field === "model") this._state.model = input.model;
        else this._state.thinkingLevel = input.thinkingLevel;
        break;
      case "workspace_changed":
        this._state.workspace = input.workspace;
        break;
      case "reset":
        this.loadedTools.clear(); // 「取过 schema」是这段对话里的事实，对话清空它就跟着没了（与 transcript 同步）
        this.invalidateMemoryFreeze(); // 之前追加的变化通知随 transcript 一起没了
        this.foregroundReads.clear(); // 前台「看过」的那些随对话一起没了：账不能替一段已经清掉的对话作保
        this.extractCursor = 0;
        this.extractUnfinished = 0;
        this.extractUnfinishedWritten = 0;
        this.extractEpoch += 1;
        this.persistedOffset += this._state.messages.length; // 这些还在会话里（reset 不写会话），之后的落盘下标要越过它们
        this._state.messages = [];
        this._state.streamingMessage = undefined;
        this._state.pendingToolCalls = new Set();
        this._state.lastError = null;
        this._state.compaction = EMPTY_COMPACTION;
        this._state.contextTokens = null;
        this._state.iteration = 0;
        this._state.retryCount = 0;
        this._state.usage = { inputTokens: 0, outputTokens: 0 };
        break;
      case "session_restored":
        // 已加载的延迟工具从 transcript 里收回来（2026-11-03）：菜单与上个进程最后一次请求的相同，缓存不断
        this.loadedTools.clear();
        for (const name of loadedToolsIn(input.messages)) this.loadedTools.add(name);
        this.compactionFloor = null; // 换了一份 transcript：上一份的「压完仍在线上」不作数
        this.invalidateMemoryFreeze(); // 换了一份 transcript：记忆正文段按此刻的记忆重取（完整内容），基线跟着重记
        this.foregroundReads.clear();
        // 游标先设到末尾（这个事件不带复盘下标）；经会话恢复时 `start()` 紧接着按盘上的 `memory_reviewed` 改回去
        this.extractCursor = input.messages.length;
        this.extractUnfinished = 0;
        this.extractUnfinishedWritten = 0;
        this.extractEpoch += 1;
        this.persistedOffset = 0;
        this._state.messages = [...input.messages];
        this._state.compaction = input.compaction;
        this._state.sessionId = input.sessionId;
        this._state.workspace = input.workspace;
        break;
      case "status_changed":
        if (input.status === "generating") {
          this._state.status = "generating";
          this._state.startedAt = input.startedAt;
          this._state.lastError = null;
        } else {
          this._state.status = "idle";
          this._state.startedAt = null;
          this._state.streamingMessage = undefined;
          this._state.pendingToolCalls = new Set();
          this._state.iteration = 0;
          this._state.retryCount = 0;
        }
        break;
      case "agent_end":
        this._state.streamingMessage = undefined;
        this._state.lastError = input.outcome.kind === "error" ? input.outcome.error : null;
        // 终态锁存：状态已应用、listener / 持久化还没跑——它们之后抛错，normalizer 复用这份，不发第二个 agent_end
        if (this.currentRunId !== null && !this.terminalByRun.has(this.currentRunId)) {
          this.terminalByRun.set(this.currentRunId, { outcome: input.outcome, messages: this._state.messages.slice(this.runMessagesBefore) });
        }
        break;
      default:
        break;
    }

    // 兜底：漏在写点外的判据变化，最迟在这里被发现（见 `refuseWorkReason()`）
    if (input.type !== "availability_changed") this.syncAvailability();

    // 观测**不在这条链上**：AgentEvent 是给壳的事件协议，观测的事实由各执行节点上的探针记（`loop/observe.ts`）
    await this.persist(input);

    // 订阅方抛的错归它自己：记一条诊断，接着给下一个。它往已经断开的客户端里写而抛错时，正在跑的活、
    // 工具已经做完的事、排队的消息都不该跟着没。落盘失败不一样（上面那一行）：那是账本没记上，照抛。
    const signal = this.activeRun?.abortController.signal ?? new AbortController().signal;
    for (const listener of this.listeners) {
      try {
        await listener(event, signal);
      } catch (e) {
        this.noteListenerFailure(listener, event.type, e);
      }
    }
  }

  /** 每个订阅方每个 run 只记第一次：坏掉的订阅方每个事件都抛，一个 run 有成百上千个事件。 */
  private readonly listenerFailedIn = new WeakMap<AgentListener, string | null>();
  private noteListenerFailure(listener: AgentListener, eventType: string, e: unknown): void {
    if (this.listenerFailedIn.has(listener) && this.listenerFailedIn.get(listener) === this.currentRunId) return;
    this.listenerFailedIn.set(listener, this.currentRunId);
    this.reportDiagnostic({ code: "event_delivery_failed", message: `订阅方处理 ${eventType} 时抛错：${errText(e)}` });
  }

  /* ───────────── canonical writer 接线（Host-internal） ───────────── */

  /** 循环与压缩的探针。先解析一次运行时，保证探针在 run 跑起来之前就位；没挂观测（低层 `new Agent()`）就是 undefined。 */
  private loopProbesNow(): LoopProbes | undefined {
    this.observationRuntime();
    return this.loopProbes;
  }

  /**
   * Agent 自身节点的探针，同样先解析运行时：资源变更在 boot 那一代 extension 装载时就会发生，
   * 那时 `start()` 还没跑——不在这里懒解析，这批装载事实就丢了。
   */
  private agentProbeNow(): AgentProbe | undefined {
    this.observationRuntime();
    return this.agentProbe;
  }

  /**
   * 首次调用解析 `attachObservationHost` 挂上的 runtime，并把各执行节点的探针接上；没挂就永远 undefined。
   * **观测是插桩，不是事件协议**：这里不订阅、不转发 AgentEvent，每个发口在自己的节点上记（`docs/design/observability.md`）。
   */
  private observationRuntime(): ObservationRuntime | undefined {
    if (this.observationResolved) return this.observation;
    const wiring = observationHostOf(this);
    if (wiring === undefined) return undefined; // 还没挂（构造期）或根本不会挂（低层 `new Agent()`）：不记忆，下次再看
    this.observationResolved = true;
    this.observation = wiring.runtime;
    const rt = wiring.runtime;
    rt.bindScope(() => this.observationScope(), () => this.observationIdentityScope());
    this.loopProbes = {
      // 循环与压缩的事实自带 run / turn：scope 供给只给「是哪个 agent、哪段会话」，不从 Agent 身上补
      loop: rt.capabilitySink(loopFactDescriptor, builtinOwner(AGENT_ENTRY_ID), () => this.observationIdentityScope()),
      compaction: rt.capabilitySink(compactionFactDescriptor, builtinOwner(AGENT_ENTRY_ID), () => this.observationIdentityScope()),
      // 上下文镜像（观测白盒化 §2.2）：每个 runtime 一份，主循环、子 agent、提取、整理共用——同一条消息只交一次。`off` 档不要
      ...(rt.capturePolicy === "off" ? {} : { mirror: new ContextMirror() }),
    };
    this.agentProbe = rt.capabilitySink(agentFactDescriptor, builtinOwner(AGENT_ENTRY_ID));
    // 三条 O3a 领域行：sink 挂在各 Capability 自己的 module-local 位置，descriptor 归语义 owner
    if (this.memory !== undefined) {
      this.memory.observe = rt.capabilitySink(memoryFactDescriptor, builtinOwner(MEMORY_ENTRY_ID));
      this.memoryActivity = rt.capabilitySink(memoryFactDescriptor, builtinOwner(MEMORY_ENTRY_ID), () => this.observationIdentityScope());
    }
    attachTaskObserver(this.tasks, rt.capabilitySink(taskFactDescriptor, builtinOwner(TASKS_ENTRY_ID)));
    const scheduleProbe = this.schedule ?? this.scheduleProbe;
    if (scheduleProbe !== undefined) scheduleProbe.observe = rt.capabilitySink(scheduleFactDescriptor, builtinOwner(SCHEDULER_ENTRY_ID));
    // inbox 没有自己的 tool pack，账本是 Agent 自己的一部分：owner 记 echo:agent，instrumentation（echo.inbox）区分它和 agent 事件
    this.inbox.observe = rt.capabilitySink(inboxFactDescriptor, builtinOwner(AGENT_ENTRY_ID));
    return this.observation;
  }

  /**
   * 探针被调用那一刻的 scope（fact-sink 的 scope 供给）：run 归属只在 permit 期间有效（`activeRun` 落位到 `closeRun()`），
   * turn 归属跟 gate 里开着的 turnId——loop 产的那一个，与 `projectLoopFact` 里 turn span 的 scope 同一份。**必须返回对象**：
   * 供给返回 undefined 会被 sink 判成「run 归属不可知」而开 gap。
   */
  /**
   * 子循环里那把记忆工具的写入事实往哪发：挂在那个循环实例自己的 run 上（2026-09-14）。
   * 记忆面上挂的 sink 取的是 Agent 此刻开着的 admission run——提取 / 整理跑在它之后或与它并行，那样记出来的 run 是空的或是错的。
   * 没有观测运行时（低层 `new Agent()`）就不给，工具退回记忆面上的那个。
   */
  private memoryFactsFor(runId: string): CapabilityFactSink<MemoryFact> | undefined {
    const rt = this.observationRuntime();
    if (rt === undefined) return undefined;
    return rt.capabilitySink(memoryFactDescriptor, builtinOwner(MEMORY_ENTRY_ID), () => ({ ...this.observationIdentityScope(), runId }));
  }

  private observationScope(): Readonly<Record<string, string>> {
    const runId = this.activeRun !== undefined && this.currentRunId !== null ? this.currentRunId : undefined;
    const turnId = this.intake.activeTurnId;
    return {
      ...this.observationIdentityScope(),
      ...(runId === undefined ? {} : { runId }),
      // turn 归属只在 turn 开着时补：agent_end 这类 turn 之外的事实不能被记成「最后一个 turn 里的」
      ...(runId !== undefined && turnId !== null ? { turnId } : {}),
    };
  }

  /**
   * 只有「是哪个 agent、哪段会话」的 scope：循环与压缩探针用它。它们的 run / turn 由事实自带——
   * 同一个 Agent 里可能同时跑着几个循环实例，Agent 的当前 run / 开着的 turn 只对主循环成立。
   */
  private observationIdentityScope(): Readonly<Record<string, string>> {
    return {
      agentId: this.product,
      agentInstanceId: this.agentInstanceId,
      ...(this._state.sessionId === null ? {} : { sessionId: this._state.sessionId }),
    };
  }

  private observationIdentity(): Readonly<{ agentId: string; agentInstanceId: string; sessionId: string | null }> {
    // 观测的 `agentId` scope **字段名不动、来源换成 product**（2026-09-07）：记录格式不变,
    // 值从 `"default"` 变成产品名——比原来那个几乎恒为 "default" 的 id 有信息量。
    return { agentId: this.product, agentInstanceId: this.agentInstanceId, sessionId: this._state.sessionId };
  }

  /** admission 颁发 permit 时：交给观测线程就返回——观测层永远拦不住也拖不住 run。 */
  private observeRunAccepted(input: { runId: string; source: RunSource; modelBinding: RunModelBinding; waitedMs: number }): void {
    this.observationRuntime()?.acceptRun({ runId: input.runId, source: input.source, ...this.observationIdentity(), modelBinding: input.modelBinding, waitedMs: input.waitedMs });
  }

  /**
   * 进入 loop 的那一拍（permit executor，或派出隔离子循环的 Agent）：同样交出去就返回，带上 run 开头的状态——
   * 与结尾的 finalSnapshot 同形，一比就知道这个 run 改了什么。状态里的 `activeRunId` 是 Agent 此刻开着的 admission run：
   * 主循环就是它自己，隔离子循环是派出它的那个（或者没有）。
   */
  private observeRunStarted(runId: string, startedBy: RunStartedBy): void {
    const rt = this.observationRuntime();
    if (rt === undefined) return;
    rt.startRun(runId, this.observationIdentity(), startedBy, this.observableState(rt, this.admittedRunId()));
  }

  /** Agent 此刻开着的 admission run（permit 期间），没有就是 null。 */
  private admittedRunId(): string | null {
    return this.activeRun !== undefined ? this.currentRunId : null;
  }

  /**
   * permit finalizer：业务 outcome 已冻结（executed / callback-error 都是）；finalSnapshot 由本 Agent 此刻的状态投影。交出去就返回。
   *
   * **状态一项记 `idle`**（2026-12-09，用户拍板）：这一拍在 ticket 结算**之前**，而状态要等结算之后 `closeRun()` 才翻回 idle
   * （idle 的意思是「可以接新活了」，所以必须晚于结算）——照实取会写成 run 里最后那个子态（generating / acting），读的人以为没结束。
   * 只改这一项：其余字段（iteration、消息数、重试次数……）照旧取这一刻的，翻回 idle 时它们会被清零，挪快照时机就丢了；
   * 给壳的状态事件时序不动。
   */
  private observeRunClosed(input: { runId: string; result: AgentAdmissionResult }): void {
    const rt = this.observationRuntime();
    if (rt === undefined || input.result.kind === "rejected") return;
    const state = this.observableState(rt, input.runId);
    const finalState = state === null ? null : { ...state, agent: { ...state.agent, status: "idle" as const } };
    rt.closeRun({ runId: input.runId, outcome: input.result.result.outcome, finalState }, this.observationIdentity());
  }

  /**
   * run 开头（`observeRunStarted`）与结尾（`observeRunClosed`）两个节点各拍一份，同形。
   * 只放低基数的事实：状态、装备（思考档、工具 / skill 名单）、上下文占用、工作目录、各能力的计数。
   * 工具 / skill 名单取 `state` getter 的派生视图——与模型菜单、`agent.state` 同一个口径，不另算一份。
   * 摘要、`runtime.status` 与 persistence 由观测线程补（thread-host.ts 的 `completeObservableState`）。
   * **`off` 档返回 null、什么都不算**：那一档不记状态快照，在主线程上算了再交给观测线程丢掉，就是让主循环多算。
   */
  private observableState(rt: ObservationRuntime, activeRunId: string | null): ObservableStateInput | null {
    if (rt.capturePolicy === "off") return null;
    const phase = this.observationPhase();
    const s = this.state;
    return {
      runtime: {
        phase,
        generation: rt.runtimeGeneration,
      },
      agent: {
        status: s.status,
        activeRunId,
        activeTurnId: this.intake.activeTurnId,
        iteration: s.iteration,
        messageCount: s.messages.length,
        thinkingLevel: s.thinkingLevel,
        contextTokens: s.contextTokens,
        retryCount: s.retryCount,
        workspace: s.workspace,
        tools: s.tools.map((t) => t.name),
        activeSkills: s.activeSkills.map((k) => k.name),
      },
      capabilities: this.capabilityStates(s.tasks),
    };
  }

  /**
   * 各内建能力此刻的计数与状态的最小表示，挂在**真实装上的 Entry id** 下（`echo:tasks` / `echo:scheduler`；收件箱没有独立 extension，
   * 是 `echo:agent` 的一部分）。**只放同步可读的**：记忆的状态在盘上、外部调度系统的任务在别处，都要异步读，不接——不给它一个假的 0。
   * 状态表示取「能判断状态变没变」的最小形状（计数相同但哪件任务做完了变了，也看得出）；它的摘要在观测线程里算。
   */
  private capabilityStates(tasks: TaskSnapshot): ObservableStateInput["capabilities"] {
    const out: ObservableStateInput["capabilities"][number][] = [];
    const add = (id: string, counters: Record<string, number>, state: ObservationValue): void => {
      out.push({ id, counters, state });
    };
    add(AGENT_ENTRY_ID, { inboxPending: this.inbox.pendingCount }, { inboxPending: this.inbox.pendingCount });
    add(
      TASKS_ENTRY_ID,
      { total: tasks.total, ...tasks.counts },
      [...this.tasks.values()].map((t) => [t.id, t.status] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    );
    if (this.schedule !== undefined) add(SCHEDULER_ENTRY_ID, { entries: this.schedule.entries.size }, [...this.schedule.entries.keys()].sort());
    return out;
  }

  /** Agent 生命周期 phase → RuntimePhase 的固定投影。 */
  private observationPhase(): RuntimePhase {
    switch (this.phase) {
      case "running":
        return "ready";
      case "pausing":
        return "reconfiguring";
      case "stopping":
        return "disposing";
      case "stopped":
        return "disposed";
      case "lost":
        return "failed";
      default:
        return "bootstrapping";
    }
  }

  /**
   * run 关门时 accepted 却没消费的 steer / followUp（只在 abort / error / 超时 / 轮数用尽 / dispose 时非空）：
   * **显式报出、当场清空**——不留给下一个 run 捡走（不偷偷转成下一 run），也不静默丢。
   */
  /**
   * run 关门时还没进 transcript 的输入：**连正文交还**（`input_returned`，壳把字放回输入行），逐条记一笔去向，
   * 再报一条诊断（没人接事件的宿主也看得见）。不转入下一个 run（2026-11-05；此前只报条数，正文丢了）。
   */
  private reportUnconsumed(left: IntakeLeftovers, when: string): void {
    if (left.steers.length === 0 && left.followUps.length === 0) return;
    const returned = [...left.steers, ...left.followUps];
    for (const [channel, list] of [["steer", left.steers], ["followUp", left.followUps]] as const) {
      for (const m of list) {
        const inputId = inputIdOf(m);
        probeAgent(this.agentProbeNow(), { kind: "input_returned", channel, reason: when, ...(inputId !== undefined ? { inputId } : {}) });
      }
    }
    this.emitDetached({ type: "input_returned", messages: returned, reason: when });
    this.reportDiagnostic({
      code: "queue_returned",
      message: `${when}：收下了但没来得及处理的消息已交还——steer ${left.steers.length} 条 / followUp ${left.followUps.length} 条（run 已关门，不会转入下一个 run）`,
    });
    if (left.steers.length > 0) {
      probeAgent(this.agentProbeNow(), { kind: "queue_updated", queue: "steering", size: 0 });
      this.emitDetached({ type: "queue_update", queue: "steering", size: 0 });
    }
    if (left.followUps.length > 0) {
      probeAgent(this.agentProbeNow(), { kind: "queue_updated", queue: "followUp", size: 0 });
      this.emitDetached({ type: "queue_update", queue: "followUp", size: 0 });
    }
  }

  /**
   * 增量入账。**「哪些事件进 session」这条语义在这里，不在 Store**——
   * 三种：定稿消息、压缩、以 error 结束的 run。
   *
   * 只交内容，**id / parentId 由 `SessionService` 生成**。身份归 core 的理由见
   * `session/service.ts`——它是恢复期才会炸的那类不变量。
   */
  private async persist(input: AgentEventInput): Promise<void> {
    const id = this._state.sessionId;
    if (id === null) return;

    const parts: SessionEntryInput[] = [];
    if (input.type === "message_end") {
      parts.push({ kind: "message", message: input.message });
    } else if (input.type === "compaction_end") {
      // 没压动的不入账：账本只记事实，一条「什么都没变」的 entry 只会让恢复多验一次同样的状态。
      // 记**盘上下标**（与 `recordReviewed` 同一个偏移）：`reset` 之后内存从 0 数起，会话里前面还有那几条
      if (input.stages.length > 0) {
        parts.push({ kind: "compaction", at: Date.now(), reason: input.reason, compaction: persistedCompaction(input.compaction, this.persistedOffset) });
      }
    } else if (input.type === "agent_end" && input.outcome.kind === "error") {
      parts.push({ kind: "error", at: Date.now(), error: input.outcome.error });
    } else if (input.type === "workspace_changed") {
      parts.push({ kind: "workspace", at: Date.now(), workspace: input.workspace });
    }
    if (parts.length === 0) return;
    await this.sessionService?.append(id, parts);
  }
}

/** `AgentOptions.questions` 验形：不给 = 没人答（库用法的常态）；给了就得说清有没有人、等多久。 */
function validateQuestionPolicy(p: QuestionPolicy | undefined): QuestionPolicy {
  if (p === undefined) return { responder: "none", askTimeoutMs: null };
  if (p.responder !== "host" && p.responder !== "none") throw new Error('questions.responder 必须是 "host" 或 "none"');
  const t = p.askTimeoutMs ?? null;
  assertAskTimeoutMs(t, "questions.askTimeoutMs");
  return { responder: p.responder, askTimeoutMs: t };
}

/** ask 超时的**唯一**验形：权限与提问同一条规则（正整数毫秒或 null），两边不各写各的。 */
function assertAskTimeoutMs(t: unknown, label: string): void {
  if (t !== null && (!Number.isInteger(t) || (t as number) <= 0)) throw new Error(`${label} 必须是正整数毫秒或 null，收到 ${String(t)}`);
}

function normalizePrompt(input: string | AgentMessage | AgentMessage[], images?: ImageBlock[]): AgentMessage[] {
  if (Array.isArray(input)) return input;
  if (typeof input !== "string") return [input];
  return [userMessage(input, "human", images)];
}

/**
 * 收下的那一刻给输入发身份（`UserMessage.inputId`，2026-11-05）：只盖人说的 user 消息（harness 插的不算输入），
 * 复制一份、不改调用方的对象；每次收下都是新的一个。
 */
function withInputId(m: AgentMessage): AgentMessage {
  if (m.role !== "user" || m.source === "harness") return m;
  return { ...m, inputId: `in-${crypto.randomUUID()}` };
}

/** 消息上的 inputId（没有就 undefined）。 */
function inputIdOf(m: AgentMessage): string | undefined {
  const id = (m as { inputId?: unknown }).inputId;
  return typeof id === "string" ? id : undefined;
}

/** 低层 Agent 的默认：全部放行——授权是产品策略，`new Agent()` 不替产品做决定。 */
const ALLOW_ALL_PERMISSION: PermissionPolicy = Object.freeze({
  authorize: () => ({ kind: "allow" as const }),
  askTimeoutMs: null,
  responder: "none",
});

/**
 * 构造期校验：能进 ask 又不超时，就必须有人回答或明确说没人——不能等 Tool 暂停了才发现。
 * 有限超时必须是正整数。
 */
function validatePermissionPolicy(policy: PermissionPolicy | undefined): PermissionPolicy {
  if (policy === undefined) return ALLOW_ALL_PERMISSION;
  const t = policy.askTimeoutMs;
  assertAskTimeoutMs(t, "permission.askTimeoutMs");
  // responder 运行时穷举：TS 的字面量联合挡不住 JS 调用方；"bogus" 既不走 host 检查也不走 none 折叠，
  // 最后就是一个永远等不到人的 ask（实测）。
  if (policy.responder !== undefined && policy.responder !== "host" && policy.responder !== "none") {
    throw new Error(`permission.responder 只能是 "host" | "none"，收到 ${JSON.stringify(policy.responder)}`);
  }
  if (t === null && policy.responder === undefined) {
    throw new Error(
      "permission.askTimeoutMs 为 null（ask 等人不超时）时必须显式声明 responder：\"host\"（宿主会 subscribeLifecycle 后回答）或 \"none\"（ask 视为拒绝）",
    );
  }
  if (typeof policy.authorize !== "function") throw new Error("permission.authorize 必须是函数");
  return policy;
}

/**
 * 内存里的压缩状态 → 盘上的：下标整体越过 `offset`（`reset` 之后仍在会话里、却不在内存里的那几条）。
 * `clearedBefore` 为 0 = 没清过，照旧是 0（不替那几条做主）。
 */
function persistedCompaction(state: CompactionState, offset: number): CompactionState {
  if (offset === 0) return state;
  return {
    spans: state.spans.map((s) => ({ from: s.from + offset, to: s.to + offset, summary: s.summary })),
    clearedBefore: state.clearedBefore === 0 ? 0 : state.clearedBefore + offset,
  };
}

/** 子 agent 的 system 从哪来：fresh 是模型给的那段（可为 null）；fork 是父这次 run 的装配（跑之前现装）。 */
type SubagentSystem = { kind: "given"; prompt: string | null } | { kind: "parent" };

/** 子 agent 这次是怎么派的（run 头 source 的可选字段，白盒化 §5，2026-12-02）：都是现成的值，不另算。 */
function subagentShape(spec: SubagentSpec, prepared: Readonly<{ system: SubagentSystem; seed: readonly AgentMessage[] }>) {
  return {
    mode: spec.mode,
    maxIterations: spec.maxIterations ?? SUBAGENT_DEFAULT_MAX_ITERATIONS,
    seedMessages: prepared.seed.length,
    systemFrom: prepared.system.kind === "given" ? "given" : "parent",
  } as const;
}

/** 这个模型想得最少的一档：目录里第一档有映射的。没有档位表的照发 `off`（方言没有可发的，等于不发）。 */
function leastThinking(model: Model): ThinkingLevel {
  const map = model.thinkingLevelMap;
  return ([...THINKING_LEVELS] as ThinkingLevel[]).find((level) => map?.[level] != null) ?? "off";
}

/** 子循环的结果 → 工具看到的结果：完成时带最后一条回复的正文；三种结局都带上已交的回执。 */
function subagentOutcome(result: LoopResult, receipts: readonly Receipt[]): SubagentOutcome {
  if (result.outcome.kind === "aborted") return { kind: "aborted", receipts };
  if (result.outcome.kind === "error") return { kind: "error", message: result.outcome.error.message, receipts };
  const assistant = result.messages.filter((m) => m.role === "assistant");
  const last = assistant[assistant.length - 1];
  const text = last === undefined ? "" : textWithoutCommentary(last).trim();
  // 只报了进度就停了：不拿进度冒充结论，单独交回去，由工具写明
  const commentary = last === undefined || text !== "" ? "" : textOf(last).trim();
  return { kind: "completed", text, ...(commentary !== "" ? { commentary } : {}), assistantMessages: assistant.length, receipts };
}

/** 后台子 agent 的收尾通知：回执已经逐条投过，这里只报终态与条数；没交过回执（fork 恒没有）才带末条正文。 */
function subagentEndNotice(task: { id: string; status: string; error: string | null }, label: string, final: SubagentOutcome, mode: SubagentSpec["mode"]): string {
  const head = `Subagent ${task.id} (${label})`;
  const n = final.receipts.length;
  const status = finalStatusOf(final.receipts);
  if (final.kind === "completed") {
    // 只报了进度就停了：与前台同一个说法，写明没有最终回答、附上那段进度，不丢掉也不拿它冒充结论
    const progress = final.commentary === undefined ? "" : `\nIts last progress note:\n${final.commentary}`;
    if (n === 0) {
      if (final.text === "" && progress !== "") return `${head} stopped without a final answer.${progress}`;
      return `${head} finished${mode === "fork" ? "" : " without a receipt"}. Its reply:\n${final.text === "" ? "(no reply)" : final.text}`;
    }
    let text = `${head} finished: ${n} receipt(s), final status ${status}.`;
    if (status === "working") text += `\nIt ended without a closing receipt.${final.text === "" ? progress : `\nIts last reply:\n${final.text}`}`;
    return text;
  }
  const tail = n === 0 ? "" : ` (${n} receipt(s) were delivered before it stopped; last status ${status})`;
  return `${head} ${task.status}${task.error === null ? "" : `: ${task.error}`}${tail}`;
}

/**
 * 子循环的事件 → 一条文字进度：文字增量原样、工具调用一行标记；`note()` 让调用方自己塞一行（回执）。
 * `delta` 为真时每次只给增量（后台缓冲自己累加），否则给累计的尾巴（前台 `onUpdate` 要的是「现在看到的样子」）。
 */
function subagentProgress(sink: ((text: string) => void) | undefined, delta = false): { emit: Emit; note(text: string): void } {
  if (sink === undefined) return { emit: async () => {}, note: () => {} };
  let acc = "";
  const push = (chunk: string): void => {
    if (delta) {
      sink(chunk);
      return;
    }
    acc = (acc + chunk).slice(-2000);
    sink(acc);
  };
  return {
    note: push,
    emit: async (e) => {
      if (e.type === "message_update" && e.delta.type === "text_delta") push(e.delta.text);
      else if (e.type === "tool_execution_start") push(`\n[${e.toolName}]\n`);
    },
  };
}

function textOf(m: AgentMessage): string {
  if (!("content" in m) || !Array.isArray(m.content)) return "";
  return m.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/**
 * hook 改写了正文：新文本放在**第一个原文本块的位置**，其余文本块删掉（patch 的是 `textOf()` 拼出来的整段），
 * 图片等非文本块**原位、原相对顺序**——块序会原样进 provider，把文本挪到最前会改变图片与指令的对应关系
 * （实测 `[image, text]` 曾被改成 `[text, image]`）。原消息没有文本块（纯图片）时，文本插在最前，
 * 与 `userMessage()` 的 `[text, ...images]` 构造序一致。
 */
function withUserText(m: AgentMessage, text: string): AgentMessage {
  if (!("content" in m) || !Array.isArray(m.content)) return m;
  const blocks = m.content as ContentBlock[];
  const firstText = blocks.findIndex((b) => b.type === "text");
  if (firstText < 0) return { ...m, content: [{ type: "text", text }, ...blocks] } as AgentMessage;
  const content: ContentBlock[] = [];
  blocks.forEach((b, i) => {
    if (i === firstText) content.push({ type: "text", text });
    else if (b.type !== "text") content.push(b);
  });
  return { ...m, content } as AgentMessage;
}

/** 能不能交给子 agent：`subagent`、`tool_search`、标了 `delegable: false` 的不能（理由见 `Agent.delegableTools`）。 */
function delegable(t: AgentTool): boolean {
  return t.name !== SUBAGENT_NAME && t.name !== TOOL_SEARCH_NAME && t.delegable !== false;
}

/** 提取从主对话分叉时，菜单上一件非记忆工具的替身（2026-11-03），见 `refusingStub`。 */
function refusedDuringExtract(tool: AgentTool): ModelTool | null {
  return refusingStub(tool, `Tool '${tool.name}' is not available while reviewing memory: only ${MEMORY_TOOL_NAME} can run here`);
}

/**
 * 分叉的子循环（提取、fork 子 agent）菜单上一件不许它执行的工具的替身：**同名、同 schema**（`toolSchemas` 只投影
 * name / description / parameters），所以前缀与父循环逐字一致；一点名就在修参那一步拒掉——早于 preToolUse 与权限，
 * 不会因为模型试了一下就去问人、也不惊动 hook。internal 工具本来不上 schema，不摆（返回 null）。
 */
function refusingStub(tool: AgentTool, reason: string): ModelTool | null {
  if (!isModelVisible(tool)) return null;
  return {
    kind: "model",
    name: tool.name,
    label: tool.label,
    description: tool.description ?? "",
    parameters: tool.parameters,
    prepareArguments: () => {
      throw new Error(reason);
    },
    execute: async () => toolError(reason),
  };
}

