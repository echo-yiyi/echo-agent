// `@echo-agent/core` —— **唯一入口**。
//
// 边界一句话：**Agent 管机制，用户换策略与基础设施**。
// 状态机、恢复与提交顺序归 core 自己拥有；用户注入的是 Store / Strategy / Source / Clock / Executor / Lock，
// 它们只换介质与策略，换不掉语义。
//
// **一个 composition root、三条正门，都在这条入口上**：
//   - `createEcho()` —— **唯一**的装配现场，端口与内建能力都已备好；
//   - 写 extension（`./extension`）—— 加工具、prompt 段、压缩阶段、hook；
//   - 换壳 —— 也是一条 extension，注入 `AgentRuntime` 这个 service 并把它渲染出来。
// **`Agent` 类在 core 内部**（2026-09-17，`docs/decisions/implemented/2026-09-07-agent-class-internal.md`）：
// 仓外拿到的是 `Echo.agent`——壳注入的同一份 `AgentRuntime`——不是类本身。`AgentState` / `AgentStatus`
// 仍导出，因为它们在 `AgentRuntime.state` 的签名里。
//
// **能力的构造器与操作面下沉子路径**。判据是那句：「普通用户不 import 这些子路径
// 也已经得到工作的默认能力，**只有替换默认件或开发扩展时才进入子路径**」。
// 现在真的存在的是：`./tools` · `./task` · `./task/fs` · `./background` · `./extension` · `./mcp`
// （以 `package.json#exports` 为准，那才是外部开发者能 import 的东西）。
// `memory` / `schedule` / `storage` / `session` / `inbox` 五类**目前不在公共面**——
// 子路径建了又撤：「exports 表不留没有消费者的死条目」是**纪律**（没有门守它；api 快照只锁已导出的），
// 它们眼下没有任何消费者。
// 别在这里写成「已经下沉」——那是**承诺一个不存在的扩展面**，外部开发者照着文档 import
// 会直接失败（2026-08-24 review 点出）。
//
// 留在本文件的能力**类型**（`AgentMemories` / `AgentSchedule` / `TaskSnapshot` …）不是例外：
// 它们出现在 `EchoAgentOptions` 与 `AgentState` 的签名里，**读状态就得念得出它们的名字**。
// 值（怎么造、怎么改）才是子路径的事。
//
// 测试替身不在这条面上——它走 `@echo-agent/core/testing`。

export { DEFAULT_MAX_ITERATIONS, DEFAULT_MAX_REPLIES } from "./agent.ts";
export type { AgentState, AgentStatus } from "./agent.ts";

export * from "./messages.ts";
export * from "./events.ts";
export * from "./errors.ts";

/* 给远端客户端的投影：JSON 化、洗掉 provider 回放数据；快照与订阅的衔接点是 `state.lastSeq` */
export { clientSnapshot, clientState, clientEvent, MESSAGE_CARRYING_EVENTS } from "./client-view.ts";
export type { ClientSnapshot, ClientState, ClientEvent, ClientTool } from "./client-view.ts";

export { EventStream, AssistantMessageEventStream, finalizeError, emptyAssistant, withPartial } from "./event-stream.ts";

/* ───────────── 配 provider：`createAgent({ provider })` 的唯一必填项 ───────────── */

export { createProvider, Models, InMemoryCredentialStore } from "./provider/models.ts";
export type { CreateProviderOptions } from "./provider/models.ts";
export { createProviderStreams, DEFAULT_RETRY_POLICY } from "./provider/dialect.ts";
export type { Dialect, RetryPolicy } from "./provider/dialect.ts";
export { lazyApi, lazyStream } from "./provider/lazy.ts";
export {
  openAiDialect,
  kimiProvider,
  deepseekProvider,
  openaiProvider,
  zaiCodingProvider,
  minimaxProvider,
  OPENAI_COMPLETIONS_API,
  BUILTIN_PROVIDER_KEY_ENV,
} from "./provider/openai.ts";
export type { OpenAiDialectOptions, BuiltinProviderOptions } from "./provider/openai.ts";
export { anthropicDialect, anthropicProvider, ANTHROPIC_MESSAGES_API } from "./provider/anthropic.ts";
export type { AnthropicDialectOptions } from "./provider/anthropic.ts";
export { openaiResponsesDialect, OPENAI_RESPONSES_API } from "./provider/openai-responses.ts";
export type { OpenAiResponsesDialectOptions } from "./provider/openai-responses.ts";
export type {
  Credential,
  CredentialStore,
  Model,
  ModelCapabilities,
  ModelCost,
  Provider,
  ProviderAuth,
  ProviderStreams,
  StreamFn,
  StreamOptions,
  ThinkingLevel,
} from "./provider/types.ts";

/* ───────────── 写工具：最常见的扩展，留在门口 ───────────── */

export { toolOk, toolError, isModelTool, isModelVisible, toolSchemas } from "./tools/types.ts";
export type {
  AgentTool,
  AgentToolResult,
  InternalTool,
  McpTool,
  ModelTool,
  ToolExecutionContext,
} from "./tools/types.ts";
// 大工具结果的外存（2026-11-02）：工具用 `maxInlineTokens` 声明自己的上限；产品要点名读回工具时用这两个常量
export { TOOL_OUTPUT_INLINE_TOKENS, TOOL_OUTPUT_READ } from "./tools/output.ts";

/* ───────────── 图片：读文件、贴图、工具返回图片都走它（2026-11-02） ───────────── */

export { imageFromBytes, imageTokens, sniffImage, MAX_IMAGE_BYTES, MAX_IMAGE_EDGE } from "./image.ts";
export type { ImageFormat, ImageFromBytes, ImageInfo } from "./image.ts";

/* ───────────── hooks：`EchoAgentOptions.hooks` 收的就是它 ───────────── */

export { HookRuntime, INTERCEPTABLE, isInterceptable } from "./hooks/runtime.ts";
export type {
  ExternalHookConfig,
  ExternalRunner,
  HookContext,
  HookHandler,
  HookHandlerReturn,
  HookResult,
  HookRuntimeOptions,
  HookWorkset,
  InterceptableType,
  Interception,
  LifecycleEventListener,
  NotifyOnlyType,
  Patchable,
} from "./hooks/runtime.ts";

/* ───────────── permission：固定 stage 的公共词汇（`EchoAgentOptions.permission` 收的就是 PermissionPolicy） ───────────── */

export type {
  PermissionAnswer,
  PermissionAnswerResult,
  PermissionAsk,
  PermissionAskHandle,
  PermissionAuthorizeInput,
  PermissionPolicyInput,
  PermissionAuthorizer,
  PermissionPolicy,
  PermissionPolicyConfig,
  PermissionDenyCause,
  PermissionSettlement,
  PermissionStage,
  PermissionVerdict,
} from "./permission/types.ts";
export type { SafetyClassifierOptions } from "./permission/classifier.ts";
export { permissionPolicyFromRules } from "./permission/rules.ts";
export type { PermissionRule, PermissionRules } from "./permission/rules.ts";
export type {
  QuestionAnswer,
  QuestionAnswerResult,
  QuestionAsk,
  QuestionAskHandle,
  QuestionOption,
  QuestionPolicy,
  QuestionSettlement,
} from "./question/types.ts";

/* ───────────── 状态与 options 的词汇：**类型在这里，值在子路径** ───────────── */

// 端口：调用方自己实现或从子路径拿默认件
export type { StorageDir } from "./storage/types.ts";
export type { Lease, StateLock } from "./storage/lock.ts";
export type { AgentMcpPort, McpConnectOutcome, McpServerSnapshot } from "./mcp/port.ts";
export { PROMPT_ORDER, type AssembleContext, type PromptCarrier, type PromptSection, type PromptVariable } from "./prompt/types.ts";
export { PromptVariableError } from "./prompt/assemble.ts";
export { sectionFromMarkdown } from "./prompt/import.ts";
export { fenceSafe, neutralizeClosingTag, truncateMarked } from "./prompt/sanitize.ts";

// 各能力的容器类型——它们出现在 `EchoAgentOptions` / `AgentState` 的签名里
export type { AgentMemories } from "./memory/harness.ts";
// 记忆后台活的可调取值：产品经 `CreateEchoOptions.memory.extract` / `.dream` 配（2026-11-12）；
// 2026-11-17 起两边各能换指令（`prompt`），缺省写法一并导出——产品在缺省上加几句，或者整份换掉
export type { MemoryExtractOptions, ExtractPrompt, ExtractPromptInput, ExtractRange } from "./memory/extract.ts";
export type { DreamGates, MemoryDreamOptions, DreamPrompt, DreamPromptInput } from "./memory/dream.ts";
export type { MemoryScopeTable } from "./memory/scope.ts";
/** 提取指令的缺省写法（`MemoryExtractOptions.prompt` 不给时用它）：产品要在缺省上加几句就 `(i) => defaultExtractPrompt(i) + "…"`。 */
export { defaultExtractPrompt } from "./memory/extract.ts";
/** 整理指令的缺省写法（`MemoryDreamOptions.prompt` 不给时用它）。 */
export { defaultDreamPrompt } from "./memory/dream.ts";
export type { AgentSchedule } from "./schedule/harness.ts";
// 定时任务端口（2026-12-23）：使用方实现它就能接自己的调度系统，经 `createEcho({ agent: { schedule } })` 传入；
// 到点时用 `scheduleDelivery()` 拼出要投的消息，经 `openSessionIngress()` 投回会话
export type { AgentSchedulePort, ScheduleCall, ScheduleChanged, ScheduleListing } from "./schedule/port.ts";
export type { CronSchedule, IntervalSchedule, OneShotSchedule, Schedule } from "./schedule/types.ts";
// 产品给定时工具加的参数：跟着任务存的经 `createEcho({ agent: { scheduleFields } })` 声明，值在 `Schedule.extra`（2026-12-25）；
// 只属于一次调用的经 `scheduleCallFields` 声明，值在 `ScheduleCall.extra`（2026-12-27）
export type { ScheduleCallField, ScheduleCallFields, ScheduleExtra, ScheduleField, ScheduleFields, ScheduleOperation } from "./schedule/fields.ts";
export { scheduleDelivery } from "./schedule/delivery.ts";
export type { InboxStore } from "./inbox/store.ts";
// durable ingress 的公共协议（`agent.ingress` 的类型）与两份持久 schema。
// `DurableDeliveryDeferred` 是 Host-internal 的 adapter 转接口，**不出**。
export type { DurableDeliveryRequest, DurableDeliveryResult, DurableIngressPort } from "./inbox/ingress.ts";
export type { InboxBatchAckCommitV1, InboxRecordV1 } from "./inbox/records.ts";
/**
 * 会话的语义所有者。**值导出**（2026-09-01）：产品要在装配前挑「续哪一段」（`--continue`），
 * 得自己在状态根的 `FileDir` 上开一个实例调 `list()`——列表归 core，不让产品各自扫 meta 文件。
 */
export { SessionService, listSessions, readSessionInfo, setSessionStatus } from "./session/service.ts";
/**
 * 从进程外往一段会话的 inbox 投递（2026-11-16）：同一台机器上别的进程（运维后台、脚本）让常驻的 agent 做事。
 * 协议与 `agent.ingress` 同一份（`DurableIngressPort`）。
 */
export { openSessionIngress } from "./session/ingress.ts";
export type { SessionIngressOptions } from "./session/ingress.ts";
export { EchoSessions, NO_SESSION_FACE, SESSION_SOURCE, DEFAULT_RUN_TIMEOUT_MS } from "./session/sessions.ts";
export type { CreateSessionInput, EchoSessionsDeps, SendOptions, SendResult, SessionFace, SessionListFilter, SessionRow, SessionRunner } from "./session/sessions.ts";
// status.json 的读写与文件形状在 core 内部（2026-09-17）：第三方经 `Echo.sessions` 拿合成好的 `SessionRow`，
// `SessionPhase` 只因为是那一行的字段类型才出来
export type { SessionPhase } from "./session/status.ts";
export type { AgentBackground, BackgroundLimits } from "./background/types.ts";
export type { ActiveSkill, Skill, SkillCreation } from "./skill/types.ts";
export type { SessionData, SessionEntry, SessionInfo, SessionStatus, SessionStore } from "./session/types.ts";
export { newSessionId } from "./session/types.ts";

/* agent 定义（角色，2026-09-07）：产品内的一个角色——identity 段、工具子集、模型缺省。
   设计见 docs/design/sessions.md §4。挂载走 `echo:inline-agent`，那条是装配层的事，不出公共面。 */
export type { AgentDefinition, AgentRef } from "./agent-def/types.ts";
export { DEFAULT_AGENT_REF, describeAgentRef, isEmptyDefinition } from "./agent-def/types.ts";
export { AGENT_DEF_DIR, loadAgentDefs, loadAgentDefsFromDir } from "./agent-def/loader.ts";
export type { LoadedAgentDefs } from "./agent-def/loader.ts";
export { parseAgentFile, parseNameList } from "./agent-def/parse.ts";
export type { ParsedAgentFile } from "./agent-def/parse.ts";
export type {
  TaskBrief,
  TaskCreateResult,
  TaskDerived,
  TaskFilter,
  TaskGraph,
  TaskItem,
  TaskLink,
  TaskLinkResult,
  TaskPatch,
  TaskSnapshot,
  TaskSpec,
  TaskStatus,
  TaskStore,
  TaskView,
  TaskWriteResult,
} from "./task/types.ts";

// `prompt()` 的返回值与它认的几个配置形状
export type { AgentContext, AttemptResult, LoopCompactionConfig, LoopResult, ReplySource, TransformContext, TurnCause, TurnResult } from "./loop/types.ts";
/* 压缩（2026-09-02）：状态与阶段契约给写策略的人；视图与估算给他们算字节；缺省阶梯与 prompt 给想改一段的人 */
export {
  COMPACTION_GOAL_MAX_TOKENS,
  COMPACTION_SLACK_RATIO,
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_KEEP_RECENT_TOOL_RESULTS,
  DEFAULT_RESERVE_TOKENS,
  DEFAULT_SECTION_TOKENS,
  EMPTY_COMPACTION,
  isEmptyCompaction,
} from "./compaction/types.ts";
export type {
  CompactionBudget,
  CompactionInput,
  CompactionModelCall,
  CompactionOptions,
  CompactionReason,
  CompactionSpan,
  CompactionStage,
  CompactionState,
} from "./compaction/types.ts";
export {
  IMAGE_TOKEN_ESTIMATE,
  assertCompactionFits,
  buildWorkingMessages,
  clearedNotice,
  estimateMessage,
  estimateText,
  estimateTokens,
  isLegalCut,
  isTurnStart,
  measureContext,
  normalizeCompaction,
  omissionNotice,
  projectRange,
  sameCompaction,
  snapBack,
  snapForward,
} from "./compaction/view.ts";
export type { ContextAnchor } from "./compaction/view.ts";
export {
  COLLAPSE_INSTRUCTION,
  COLLAPSE_MAX_SECTIONS,
  COLLAPSE_PROMPT_OPENING,
  OVERFLOW_KEEP_TOKENS,
  SUMMARY_INSTRUCTION,
  SUMMARY_PROMPT_OPENING,
  chooseTailStart,
  collapseStage,
  defaultCompactionStages,
  extractSummary,
  frameFull,
  frameSection,
  snipStage,
  summaryStage,
  toolResultsStage,
} from "./compaction/builtin.ts";
export type { CompactionPackConfig } from "./compaction/builtin.ts";
export { TRANSCRIPT_READ_TOOL, renderTranscript, transcriptReadTool } from "./compaction/tool.ts";
export type { TranscriptReadParams } from "./compaction/tool.ts";
// steer / followUp 的显式结果（accepted 或带原因的 rejected；不抛、不静默入队）
export type { FollowUpResult, SteerResult } from "./loop/intake.ts";
// run admission 的 host port 面——request / ticket / result / execute scope，与每次 admission 冻结的 model seam。
// RunPermit、StandaloneRunAdmission、失败规范化是 Host 私有，不出。
export type {
  AgentAdmissionExecuteScope,
  AgentAdmissionPort,
  AgentAdmissionResult,
  AgentAdmissionTicket,
  AgentInternalRunRequest,
  ModelSnapshotValue,
  RunModelBinding,
  RunModelSnapshot,
  RunSource,
} from "./admission/types.ts";
export { normalizeModelSnapshot, ModelSnapshotError } from "./admission/model-snapshot.ts";

/**
 * 完整 Runtime 的观测公共面（O3a）：`createEcho()` 出来的 `echo.send()` / `echo.observations`，
 * 以及 observe CLI 的唯一离线入口 `openObservationReader()`（只读状态根里的观测文档，不取 StateLock、不起 Runtime）。
 * 类型与纯函数 renderer 从 `@echo-agent/core/observability` 子路径拿；这里只放会碰盘的入口与其错误类。
 */
export { openObservationReader, DocumentEchoObservationReader, ObservationCursorError, ObservationNotPersistedError } from "./observability/query.ts";
export { ObservationStoreMissingError, observationStorePath } from "./observability/document-store.ts";
export { expireObservations } from "./observability/expiry.ts";
export type { ExpireObservationsOptions, ObservationExpiryDecision, ObservationExpiryResult, ObservationExpiryRule } from "./observability/expiry.ts";
export { ObservationCorruptionError } from "./observability/store.ts";
export type { EchoRunResult, EchoObservations, EchoObservationReader, RunLookupResult, RunObservation, RunObservationHeader, ObservedRunSource, SubloopRunSource, ListRunsOptions, RunObservationPage, ObservationCapturePolicy } from "./observability/types.ts";
export type { AgentRunResult } from "./agent.ts";

/* ───────────── 落盘：node-only 的 first-party 默认件 ───────────── */

/** 真盘的 `StorageDir` 实现（`node:fs` / `node:os` / `node:path`）。`expandHome` 是 `ECHO_HOME=~/x` 的展开——凭据与设置文件共用同一条根解析规则。 */
export { FileDir, echoHome, expandHome } from "./storage/file-dir.ts";

/**
 * 落盘的 `CredentialStore`：`$ECHO_HOME/credentials.json`（0600，跨 agent 共享）。
 * 端口 `CredentialStore` 与内存实现 `InMemoryCredentialStore` 在上半段。
 */
export { FileCredentialStore, CREDENTIALS_FILE } from "./provider/file-credentials.ts";

/** first-party 的 single-writer 文件锁（`node:fs`）。端口 `StateLock` 本身是纯的，在上半段。 */
export { fileStateLock, inspectStateLock } from "./storage/file-lock.ts";
export type { PeekedLockRecord, StateLockInspection } from "./storage/file-lock.ts";

/**
 * **一个 composition root、三条正门**（`createEcho()` / 写 extension / 换壳），见文件头；
 * `Agent` 类在 core 内部。
 *
 * `createAgent` **不在公共面上**（2026-08-31 收）：它曾经是第二个 composition root，
 * 与「一个包、**一个** composition root」直接冲突。
 * 现在它降为 `create-agent.ts` 里的内部装配函数，只有 `createEcho()` 调它。
 * 模型解析与状态根解析这两个纯函数仍然导出——它们是**判据**不是装配现场，
 * 消费方（Runner / 测试）要先算出 `stateDir` 或校验模型 id 时用得上。
 */
export { resolveModel, resolveSessionsRoot, resolveSharedDir, resolveStateDir } from "./create-agent.ts";
export type { EchoAgentOptions } from "./create-agent.ts";
// 扩展的加载（`loadExtensionFile` / `resolveExtensionDirs` / `ExtensionLoadError`）是 `createEcho()` 内部的步骤，不在这里
// （2026-11-03）：坏扩展在装配里记成诊断，不往外抛。**发现**留着：产品做工作区信任时要先列出约定目录里将被加载的文件给人看
// （`@echo-agent/base` 的 `trustConventionDir`），只列不加载、不执行。
export { createEcho, discoverExtensionFiles, EXTENSIONS_DIR } from "./create-echo.ts";
export type { CreateEchoOptions, Echo, EchoStopResult, LoadedExtension } from "./create-echo.ts";
/** 记忆提取的结局（2026-11-17）：`AgentRuntime.settleMemory()` 与 `Echo.stop()` 交给宿主的，沿用提取的结局与跳过原因。 */
export type { MemorySettleResult, ExtractSkipReason } from "./memory/observe.ts";
/** 热部署的结果形状（2026-09-14）：`Echo.reloadExtensions()` 返回的就是它。 */
export type { ReloadChange, ReloadReport, ReloadResult } from "./extension/reload.ts";

/** skill 加载器：扫目录读文件（`node:fs/promises`）。skill 的形状与操作是纯的，在上半段。 */
export { loadSkills, loadSkillsFromDir, SKILL_ENTRY_FILE } from "./skill/loader.ts";
export type { LoadedSkills } from "./skill/loader.ts";
