// observe 面板的术语表：后端枚举 → 界面文案只在这一处翻译。
//
// 条目四字段缺一不可：`zh` 主标签、`en` 原词（mono 小字并列显示）、`tone` 色调、`hint` **判定口径**（不是同义反复）。
// 页面通过 `lexiconJson()` 拿到整份，渲染层不再自己猜字面。

export type Tone = "neutral" | "accent" | "positive" | "caution" | "critical" | "info";

export type Term = Readonly<{ zh: string; en: string; tone: Tone; hint: string }>;

/**
 * run 的终态 / 进行态。`RunObservationStatus` 五值加一个派生值 `truncated`：
 * 设计系统要求「跑到上限被截断」与「自行收尾」严格区分，本仓里它是 `error` 且 `outcome.error.code === "max_iterations"`。
 */
export const RUN_STATUS: Readonly<Record<string, Term>> = {
  // 「running」是 RunIndex 里的原值：run.accepted 落了、run.closed 没落。离线读者只知道它没封口，不知道进程还在不在
  // （2026-09-06 用户定：agent 停没停不由观测判断），所以给人看的词是「未收尾」，不说「进行中」；页面仍会持续刷新它。
  running: { zh: "未收尾", en: "running", tone: "neutral", hint: "没有终态记录：可能还在跑，也可能进程没了——账本只知道它没封口" },
  completed: { zh: "已完成", en: "completed", tone: "positive", hint: "agent 自行收尾，run.closed 已 COMMIT" },
  truncated: { zh: "已截停", en: "truncated", tone: "caution", hint: "跑到迭代上限被截断、未自行收尾——产出可能不完整（error code = max_iterations）" },
  aborted: { zh: "已中止", en: "aborted", tone: "neutral", hint: "用户或壳主动 abort；已产出的部分保留" },
  error: { zh: "失败", en: "error", tone: "critical", hint: "provider / 工具 / 内核的不可恢复错误；outcome.error.code 说明是哪一类" },
};

export const RUN_SOURCE: Readonly<Record<string, Term>> = {
  user: { zh: "用户", en: "user", tone: "neutral", hint: "prompt / continue / 管道输入发起" },
  dream: { zh: "整理", en: "dream", tone: "info", hint: "agent 回到空闲后自动排的记忆整理：隔离子循环，不进主对话，链回排它的那次 run" },
  extract: { zh: "提取", en: "extract", tone: "info", hint: "每条回复收尾时排的记忆提取：隔离子循环，不进主对话，链回那次 run" },
  subagent: { zh: "子 agent", en: "subagent", tone: "info", hint: "模型用 subagent 工具派出的隔离子循环：自己的 transcript（fresh 空白、fork 继承父的），链回派出它的那次工具调用" },
  host: { zh: "界面", en: "host", tone: "info", hint: "回答里的界面发起的一次工具调用：没有模型、不进对话；gesture 说明是用户点的还是界面自己定时查的" },
  inbox: { zh: "收件", en: "inbox", tone: "info", hint: "Schedule / 外部投递进 inbox 后由 agent 自行消费的一批" },
  extension: { zh: "扩展", en: "extension", tone: "info", hint: "Extension 提交的 run（O2b）" },
};

/** 一条 reply 是被什么开出来的（四层循环，`docs/design/run-loop-layers.md`）。 */
export const REPLY_SOURCE: Readonly<Record<string, Term>> = {
  prompt: { zh: "用户输入", en: "prompt", tone: "neutral", hint: "run 的第一条 reply：用户那句话" },
  follow_up: { zh: "追加输入", en: "follow_up", tone: "neutral", hint: "上一条 reply 跑完时队列里还有输入，接着开一条" },
  stop_hook: { zh: "钩子续跑", en: "stop_hook", tone: "info", hint: "stop hook 拦下收尾并注入了新输入，于是又开一条" },
  resume: { zh: "续跑", en: "resume", tone: "neutral", hint: "从 transcript 未完的地方接着跑" },
};

export const INTEGRITY: Readonly<Record<string, Term>> = {
  complete: { zh: "完整", en: "complete", tone: "positive", hint: "本 run 没有任何 canonical gap" },
  partial: { zh: "有缺口", en: "partial", tone: "caution", hint: "至少一条 observation.gap：缓冲溢出 / 编码失败 / 采集上限 / 落盘失败；缺的是记录，不是 agent 的产出" },
};

/**
 * 工具名 → 人话动词（设计系统的动词表：读取 / 搜索 / 写入 / 记住 / 回忆 / 运行 / 请求 / 打开 / 修改 / 删除）。
 * 没登记的工具用「调用」+ 原名。`memory` 工具的动作（记住 / 修改 / 删除 / 回忆）在紧随其后的 `memory.mutation.*` 事实里，
 * 工具 span 本身在 metadata 档看不到参数，所以只能是「调用」。
 */
/*
 * 工具名 → 人话动词。**每个模型可见的工具都要在这里登记**：没登记的行会念成「调用 web_search」，
 * 而 `spec/agent-behavior.md` §2.3 明说「不允许只显示『正在使用工具』而不说是哪个工具、对什么对象」，
 * 动词是那条要求的一半。
 *
 * 两档来源，分开列：
 *   ① 上半段用**跨产品统一动词表**（agent-behavior.md §2.3 的十个：读取 / 搜索 / 写入 / 请求 / 修改 /
 *      记住 / 回忆 / 运行 / 打开 / 删除）。语义能对上就用它，不另造词。
 *   ② 下半段是**本产品新增的语义**，统一表里没有对应项（会话集群、工作区隔离、技能、问用户）。
 *      §5.5 允许产品扩展，条件是登记在自己的术语表里——这里就是那份登记。
 */
export const TOOL_VERBS: Readonly<Record<string, string>> = {
  // ① 统一动词表
  read_file: "读取",
  list_dir: "读取",
  job_output: "读取",
  TaskList: "读取",
  TaskGet: "读取",
  schedule_list: "读取",
  session_list: "读取",
  glob: "搜索",
  grep: "搜索",
  tool_search: "搜索",
  web_search: "搜索",
  write_file: "写入",
  TaskCreate: "写入",
  schedule_create: "写入",
  skill_create: "写入",
  edit_file: "修改",
  TaskUpdate: "修改",
  schedule_update: "修改",
  bash: "运行",
  web_fetch: "请求",
  // 写记忆 → 记住；读记忆是自动的那条 `memory.compose`，念「回忆」，两者正好一读一写
  memory: "记住",
  job_stop: "删除",
  schedule_cancel: "删除",

  // ② 本产品新增（统一表里没有这些语义）
  session_create: "新建", // 开一段新会话 = 起一个运行实例，不是写数据，所以不归「写入」
  session_send: "发送",
  session_close: "关闭", // 只把 meta 置 closed，盘上的东西不删，所以不归「删除」
  worktree_enter: "切换",
  worktree_exit: "退出",
  skill_activate: "启用",
  ask_user: "询问",
};

/** canonical record 名 → 时间线一行怎么念。没登记的用原名（设计系统：未知事件用 generic 呈现，不丢）。 */
export const RECORD_TERMS: Readonly<Record<string, Term>> = {
  "run.accepted": { zh: "接受 run", en: "run.accepted", tone: "neutral", hint: "admission 分配 runId、冻结模型绑定" },
  "run.assembly": { zh: "装配快照", en: "run.assembly", tone: "neutral", hint: "本 run 冻结的 builtin 槽与模型绑定 digest" },
  "run.started": { zh: "开始执行", en: "run.started", tone: "neutral", hint: "executor 进入 loop" },
  "run.closed": { zh: "封口", en: "run.closed", tone: "neutral", hint: "业务 outcome 冻结后落的终态记录" },
  "agent.loop.started": { zh: "循环开始", en: "agent.loop.started", tone: "neutral", hint: "agent_start" },
  "agent.loop.ended": { zh: "循环结束", en: "agent.loop.ended", tone: "neutral", hint: "agent_end，attributes.status 是 outcome" },
  "agent.message.appended": { zh: "消息入账", en: "agent.message.appended", tone: "neutral", hint: "非 assistant 消息进 transcript（用户 / 工具结果 / 环境）" },
  "reply.execute": { zh: "回应", en: "reply.execute", tone: "neutral", hint: "对一条输入的完整回应，可含多轮；一个 run 只有一条时不单独占行" },
  "turn.execute": { zh: "轮", en: "turn.execute", tone: "neutral", hint: "一次模型调用 + 其工具调用；iteration 是第几轮" },
  "attempt.execute": { zh: "尝试", en: "attempt.execute", tone: "neutral", hint: "turn 里的一次模型请求；重试就是同一 turn 的下一个 attempt，只跑了一次时不单独占行" },
  "model.generate": { zh: "模型生成", en: "model.generate", tone: "neutral", hint: "一次 provider 调用；span_end 带 stopReason / usage" },
  // content 档才有的逐条流式记录。页面把它们折进所属的 span（行尾 `+N`），正常不单独成行；
  // 登记在这里是因为它们**确实会落盘**，取消折叠或换个消费者就该念得出名字
  "model.usage": { zh: "用量", en: "model.usage", tone: "neutral", hint: "provider 回报的 token 数" },
  "tool.execute": { zh: "工具", en: "tool.execute", tone: "neutral", hint: "一次工具执行；isError 是工具结果的成败，不是 run 的" },
  "context.compact": { zh: "上下文压缩", en: "context.compact", tone: "neutral", hint: "上下文被压缩——agent 忘掉了一部分" },
  "memory.mutation.committed": { zh: "记忆已写", en: "memory.mutation.committed", tone: "positive", hint: "create / replace / insert / delete / rename 成功落盘；indexOutcome 说索引重建结果" },
  "memory.mutation.rejected": { zh: "记忆拒写", en: "memory.mutation.rejected", tone: "caution", hint: "语义拒绝（越界 / 不存在 / 超预算），数据未变" },
  "memory.mutation.failed": { zh: "记忆写失败", en: "memory.mutation.failed", tone: "critical", hint: "主存储 I/O 抛错且数据未变，stage 说在哪一段" },
  "memory.mutation.partial": { zh: "记忆半提交", en: "memory.mutation.partial", tone: "critical", hint: "rename 目标已建、源删失败之类的半提交" },
  "memory.compose": { zh: "记忆正文组装", en: "memory.compose", tone: "neutral", hint: "这次组装出的记忆正文（对话开头那条消息）的模块数 / 块数 / 字符数；reused = 沿用会话里冻结的那份、没重读盘" },
  "memory.extract.finished": { zh: "提取结局", en: "memory.extract.finished", tone: "neutral", hint: "一次跑了的记忆提取怎么结束的：正常结束、部分完成（写成过但中途停了，没写到的不再看）、失败（下次重看）、失败后放弃；写了几条、停下的原因码；点开到那次提取" },
  "task.state.committed": { zh: "任务状态", en: "task.state.committed", tone: "neutral", hint: "内存清单已变（不等于已落盘）" },
  "task.store.saved": { zh: "任务已落盘", en: "task.store.saved", tone: "positive", hint: "真实 TaskStore.save() 成功" },
  "task.store.failed": { zh: "任务落盘失败", en: "task.store.failed", tone: "critical", hint: "真实 TaskStore.save() 抛错" },
  "schedule.created": { zh: "闹钟登记", en: "schedule.created", tone: "neutral", hint: "add 之后 save 成功" },
  "schedule.updated": { zh: "闹钟改动", en: "schedule.updated", tone: "neutral", hint: "update 之后 save 成功：换了触发规则，或只换了到点要投的那句话" },
  "schedule.cancelled": { zh: "闹钟取消", en: "schedule.cancelled", tone: "neutral", hint: "cancel 之后 save 成功" },
  "schedule.delivered": { zh: "闹钟投递", en: "schedule.delivered", tone: "positive", hint: "到期投进 inbox 并被接受" },
  "schedule.bookkeeping-failed": { zh: "闹钟簿记失败", en: "schedule.bookkeeping-failed", tone: "critical", hint: "投递之后落盘失败，下次 tick 会再投" },
  "inbox.accepted": { zh: "收件", en: "inbox.accepted", tone: "neutral", hint: "一条投递进了 inbox 账本；via=refresh 是别的进程（另一段会话）写进来的" },
  "inbox.rejected": { zh: "收件落盘失败", en: "inbox.rejected", tone: "caution", hint: "过了校验、写盘失败（写不进去、序号溢出），这条没进账本；收不收的判断记在决定点「投递受理」" },
  "inbox.restored": { zh: "收件恢复", en: "inbox.restored", tone: "neutral", hint: "重启时从盘上恢复的、还没消费的那批" },
  "inbox.consumed": { zh: "收件消费", en: "inbox.consumed", tone: "info", hint: "这批消息交给了这条 run——它就是这次 run 的由头" },
  "inbox.acked": { zh: "收件已结", en: "inbox.acked", tone: "positive", hint: "run 之后整批 ack 落盘，不会再重投" },
  "inbox.released": { zh: "收件放回", en: "inbox.released", tone: "caution", hint: "整批放回队列：run 被拒、入队抛错或 ack 没提交，下次再投" },
  "inbox.sealed": { zh: "收件账本已封", en: "inbox.sealed", tone: "critical", hint: "ack 无法裁决，账本封了：之后一律拒收，要人来处理" },
  "extension.generation.mounted": { zh: "扩展已装载", en: "extension.generation.mounted", tone: "neutral", hint: "一代 extension 全部装上：各自 inject 连到了谁、provide 了什么" },
  "extension.generation.mount_failed": { zh: "扩展装载失败", en: "extension.generation.mount_failed", tone: "critical", hint: "这一代没装上并已回滚：prepare 是声明 / 依赖图被拒，apply 是某个 Entry 自己抛错" },
  "extension.generation.unmounted": { zh: "扩展已卸载", en: "extension.generation.unmounted", tone: "neutral", hint: "一代 extension 逆序卸下；cleanupErrors 是清理时失败的 disposer 数" },
  "extension.generation.unmount_refused": { zh: "扩展卸载被拒", en: "extension.generation.unmount_refused", tone: "caution", hint: "别的代还有 consumer 绑在它的 provider 上，这一代原样留着" },
  "extension.reload.completed": { zh: "热部署结论", en: "extension.reload.completed", tone: "neutral", hint: "一次热部署换下来的结论：每个盘上扩展一条（新增 / 移除 / 替换 / 没变 / 拒换 / 回滚 / 失败 / 丢失），没换成的原因只在 content 档" },
  "agent.phase.changed": { zh: "相位变化", en: "agent.phase.changed", tone: "neutral", hint: "Agent 实例的生命周期相位：new / starting / restored / running / pausing / stopping / lost；cause 说为什么：宿主停（requested）、让位（handoff）、丢锁（lease_lost）、启动失败（start_failed，错误原文只在 content 档）" },
  "agent.diagnostic": { zh: "诊断", en: "agent.diagnostic", tone: "caution", hint: "一条诊断：Agent 自己报的（source agent），或装配层报的（source host，与 Echo.diagnostics 同一条）；code 说是什么事，原文只在 content 档" },
  "agent.equipment.changed": { zh: "装备变更", en: "agent.equipment.changed", tone: "neutral", hint: "idle 时换了模型或思考档，记变更前后的值" },
  "agent.state": { zh: "整体状态", en: "agent.state", tone: "neutral", hint: "run 开头拍的状态快照：装备、上下文、工作目录、各能力计数；与 run.closed 里的结尾状态同形" },
  "permission.wait": { zh: "等待审批", en: "permission.wait", tone: "neutral", hint: "从发起审批到人给出裁决的时长；策略直接裁决没有这一段" },
  "context.compact.failed": { zh: "压缩失败", en: "context.compact.failed", tone: "caution", hint: "某个压缩阶段抛错被跳过，或整条流水线没有一段改动上下文" },
  "context.built": { zh: "送模上下文", en: "context.built", tone: "info", hint: "这次调模型送进去的构成：system、历史、摘要、清掉的占位、重新附上的 skill 正文、工具菜单各多大（与压缩同一把尺子估 token）" },
  "prompt.assembled": { zh: "prompt 组装", en: "prompt.assembled", tone: "info", hint: "这个 run 的 prompt 由哪些段拼成：每段放在 system 还是消息里、谁注册的、渲染成没成、多少字" },
  "agent.queue.updated": { zh: "队列变化", en: "agent.queue.updated", tone: "neutral", hint: "steering / followUp / inbox 队列长度" },
  "agent.input.accepted": { zh: "收下输入", en: "agent.input.accepted", tone: "neutral", hint: "跑的中途收下一条 steer / followUp；它引出的那一轮的 turn.execute 里 inputs 有同一个 inputId" },
  "agent.input.returned": { zh: "输入交还", en: "agent.input.returned", tone: "caution", hint: "收下了但 run 收尾时还没来得及处理：正文交还给壳，不带进下一个 run" },
  "agent.resource.changed": { zh: "资源变化", en: "agent.resource.changed", tone: "neutral", hint: "工具 / skill / MCP 注册或卸载" },
  "agent.custom_event": { zh: "自定义事件", en: "agent.custom_event", tone: "neutral", hint: "上层 agent 的领域事件，metadata 档 body 恒空" },
  "observation.gap": { zh: "记录缺口", en: "observation.gap", tone: "caution", hint: "这段 seq 的记录没能进账本；reason 说为什么" },
  decision: { zh: "决定", en: "decision", tone: "neutral", hint: "某个决定点判了一次：哪个点（point）、走了哪一支（outcome）、原因（reason）；界面按点的名字显示，见 decision.points" },
};

/*
 * 以下几组是 2026-11-30 面板重做后界面上新出现的词（`docs/decisions/implemented/2026-11-30-observe-panel-redesign.md`）。
 * 页面只从这里取，不在 page.html 里另写一份。
 */

/**
 * 面板的层级与 session 页的三个分页（2026-12-09 改成「项目 → 产品 · agent → session」）。session 就叫 session，
 * 不另起「Agent 实例」（CONTEXT.md 的定义）。
 */
export const PAGES: Readonly<Record<"projects" | "project" | "runs" | "activity" | "health", Term>> = {
  projects: { zh: "项目", en: "projects", tone: "neutral", hint: "按 session 开在哪个目录分组：每个项目列出它用到的产品与 agent，各有几段 session、此刻在跑几段" },
  project: { zh: "项目", en: "project", tone: "neutral", hint: "这个目录里的 session，按「产品 · agent」分组；派出的 session 挂在派它的那段下面" },
  runs: { zh: "run", en: "runs", tone: "neutral", hint: "这段 session 的每一次 run，新的在上；子循环挂在派出它的 run 下面" },
  activity: { zh: "活动", en: "activity", tone: "neutral", hint: "这段 session 在 run 之外的记录：收件、闹钟、记忆后台、扩展装卸、agent 相位" },
  health: { zh: "健康", en: "health", tone: "neutral", hint: "这段 session 的账本读得到什么：目录、计数、每个进程写到了哪里" },
};

/**
 * session 此刻的状态：`live` 看会话目录里的锁（有进程持有、心跳没过期），另两种是持久状态（`SessionInfo.status`）。
 * 账本里没收尾的 run 说明不了「正在跑」——进程可能已经没了，所以不拿它判。
 */
export const SESSION_STATUS: Readonly<Record<string, Term>> = {
  live: { zh: "正在跑", en: "live", tone: "info", hint: "有进程持有这段 session 的锁、心跳没过期：它此刻在跑（忙或空闲都算）" },
  active: { zh: "空闲 · 可续", en: "active", tone: "neutral", hint: "没有进程在跑它，也没被 session_close 关掉；--resume 能续上" },
  closed: { zh: "已关闭", en: "closed", tone: "neutral", hint: "被 session_close 关掉：缺省不列、不收信" },
};

/** 账本读不读得了。只说读面，不说写入端有没有丢东西。 */
export const READABILITY: Readonly<Record<"readable" | "unreadable", Term>> = {
  readable: { zh: "可读", en: "readable", tone: "positive", hint: "观测目录打开成功，run 与记录列得出来；不说明写入端没有丢数据" },
  unreadable: { zh: "读不了", en: "unreadable", tone: "critical", hint: "有观测目录但打不开：写坏了，或只有 2026-09-14 之前的旧格式" },
};

/** 异常的三类。**定义在 `digest.ts`**，这里只管怎么念。决定点那一类在界面上按点分组，组名取 `DECISION_POINTS`。 */
export const ANOMALY: Readonly<Record<"decision" | "toolError" | "gap", Term>> = {
  decision: { zh: "决定点", en: "decision · reject / retry / give_up / degrade", tone: "caution", hint: "某个决定点走了拒绝、重试、放弃或降级那一支（工具被拦、模型重试……）；放行、跳过、改写不算异常" },
  toolError: { zh: "工具出错", en: "tool.execute · isError", tone: "critical", hint: "工具执行完返回了错误结果，错误原样交回了模型" },
  gap: { zh: "记录缺口", en: "observation.gap", tone: "caution", hint: "账本少记了几条（缓冲溢出 / 编码失败 / 采集上限 / 落盘失败）；缺的是记录，不是 agent 的产出" },
};

/**
 * 决定点（docs/decisions/implemented/2026-11-30-decision-points-one-record.md）：所有决定点记成同一种 `decision` 记录，
 * 界面上用点的名字当这条记录的名字。三张表：走了哪一支、哪个点、每个点的每个原因。
 * **覆盖由测试守**：core 的 `DECISION_POINTS` 里每个点、每个原因在这里都得有词。
 */
export const DECISION_OUTCOMES: Readonly<Record<string, Term>> = {
  pass: { zh: "放行", en: "pass", tone: "neutral", hint: "按常规路径往下走" },
  reject: { zh: "拒绝", en: "reject", tone: "caution", hint: "一个请求（模型的工具调用、外来的输入）没被接受，请求方收到拒绝；算异常" },
  skip: { zh: "跳过", en: "skip", tone: "neutral", hint: "系统自己的一件事这次不做（提取、整理、压缩、没启动的工具）；不算异常" },
  rewrite: { zh: "改写", en: "rewrite", tone: "info", hint: "放行，但内容被改了（开压、hook 改参数）；不算异常" },
  retry: { zh: "重试", en: "retry", tone: "caution", hint: "失败之后再来一次；算异常" },
  give_up: { zh: "放弃", en: "give_up", tone: "critical", hint: "失败之后不再试；算异常" },
  degrade: { zh: "降级", en: "degrade", tone: "caution", hint: "决定本身出了错，按缺省继续（hook fail-open 这类）；算异常" },
};

export const DECISION_POINTS: Readonly<Record<string, Term>> = {
  "tool.lookup": { zh: "找工具", en: "tool.lookup", tone: "neutral", hint: "在本轮的工具快照里找模型点的名字：不存在，或存在但模型不该点" },
  "tool.arguments": { zh: "工具参数", en: "tool.arguments", tone: "neutral", hint: "把模型给的参数修参归一并冻结：过不了这个工具的校验就拒绝" },
  "tool.preToolUse": { zh: "preToolUse 钩子", en: "tool.preToolUse", tone: "neutral", hint: "执行前的 hook：拦下这次调用、改了参数，或 hook 自己出错（这个点出错按拦下处理）" },
  "tool.permission": { zh: "工具授权", en: "tool.permission", tone: "neutral", hint: "授权这一步：策略、人或超时拒绝，策略交回的裁决不合法或抛错，没有应答方 / 没人订阅 / 安全分类器拦下，等人时被撤掉，等授权时 run 被中止；by 是谁做的决定" },
  "tool.start": { zh: "工具启动", en: "tool.start", tone: "neutral", hint: "启动前的最后一刻：run 停了、被中断、插话改了方向，系统没去跑它（跳过，不算异常）" },
  "tool.postToolUse": { zh: "postToolUse 钩子", en: "tool.postToolUse", tone: "neutral", hint: "工具跑过之后的 hook：拦下结果、改了结果，或改坏了 / 自己出错而被当作没说话" },
  "tool.parse": { zh: "解析工具调用", en: "tool.parse", tone: "neutral", hint: "方言把模型要的调用丢了：它不进定稿、不执行；参数原文只在 content 档" },
  "model.retry": { zh: "模型重试", en: "model.retry", tone: "neutral", hint: "一次模型调用失败后怎么办：重试、撞窗后应急压缩再来、放弃，或 run 已被停；失败那次的错误码在 errorCode，退避画在同一个模型行上" },
  "context.compact": { zh: "压缩判断", en: "context.compact", tone: "neutral", hint: "判一次要不要压：没到线就放行，几种跳过，或开压；带当时的占用、触发线与目标" },
  "memory.extract": { zh: "记忆提取", en: "memory.extract", tone: "neutral", hint: "回复收尾后要不要起一次记忆提取：只记没起的原因，起了的提取自己是一个 run" },
  "memory.dream": { zh: "记忆整理", en: "memory.dream", tone: "neutral", hint: "回到空闲后对每一层判要不要整理：开整（链到那次整理的 run）或跳过的原因" },
  "run.admission": { zh: "排队受理", en: "run.admission", tone: "neutral", hint: "一个 run 在 admission 被拒：关门之后提交的、或排着队被清掉的（收摊 / 丢锁）；source 是哪种 run" },
  "agent.request": { zh: "受理", en: "agent.request", tone: "neutral", hint: "一个请求（prompt、continue、steer、followUp、compact、reload、换装备、reset、watchInbox、callTool）现在收不收；入口在 method，只记拒绝" },
  "input.userPromptSubmit": { zh: "userPromptSubmit 钩子", en: "input.userPromptSubmit", tone: "neutral", hint: "一条用户输入进 transcript 之前的 hook：拦下、改了这句话，或 hook 自己出错而被当作没说话" },
  "turn.contextBeforeBuild": { zh: "contextBeforeBuild 钩子", en: "turn.contextBeforeBuild", tone: "neutral", hint: "每次送模型之前对上下文的 hook：拦下（这次不发，run 以中止收场）、改了要送的消息，或 hook 自己出错而被当作没说话" },
  "reply.stop": { zh: "stop 钩子", en: "reply.stop", tone: "neutral", hint: "run 要收尾时的 hook：说还没做完、让 run 接着干（continuation 是第几次），想拦但次数到顶照常收尾，或 hook 自己出错而被当作没说话" },
  "inbox.ingress": { zh: "投递受理", en: "inbox.ingress", tone: "neutral", hint: "一条投递收不收：Agent 正在收摊 / 丢了锁 / 还没就绪，或投递本身不合法就拒；同一个 dedupeKey 还没处理完就跳过（不再收一条）。收下的另有「收件」记录" },
  "inbox.poll": { zh: "收件轮询", en: "inbox.poll", tone: "neutral", hint: "每秒一拍看盘上有没有别人写进来的：这一拍为什么没扫。只记变化，忙着的那几十秒只有头一条" },
  "inbox.refresh": { zh: "收件刷新", en: "inbox.refresh", tone: "neutral", hint: "扫盘时没收进来的记录：读不出来、旧格式、或同一个 dedupeKey 正在 ack。按记录只记变化" },
  "session.send": { zh: "发给会话", en: "session.send", tone: "neutral", hint: "发给另一段会话：没发出去是拒绝（收件人不合法、没有这段会话、已经关了、或叫不起来）；发出去了记放行，带 ref / recordId，对方的「收件」记录带的是同一个 ref" },
  "schedule.add": { zh: "建闹钟", en: "schedule.add", tone: "neutral", hint: "一条定时任务没建成：创建闸的六条，或 schedule_create 工具自己的前置校验；给模型的那句英文只在 content 档；只记拒绝" },
  "schedule.update": { zh: "改闹钟", en: "schedule.update", tone: "neutral", hint: "一条定时任务没改成，旧的那条原样留着：schedule_update 工具的校验；给模型的那句英文只在 content 档；只记拒绝" },
  "schedule.tick": { zh: "闹钟这一拍", en: "schedule.tick", tone: "neutral", hint: "定时器每秒一拍：上一拍还卡在投递上就跳过这一拍。只记变化，卡住的那一段只有头一条" },
  "schedule.fire": { zh: "闹钟到期", en: "schedule.fire", tone: "neutral", hint: "到期的这条投不投：周期任务欠着的那次超了窗就跳过欠账、对齐到下次；投进去的另有「闹钟投递」" },
};

export const DECISION_REASONS: Readonly<Record<string, Readonly<Record<string, Term>>>> = {
  "tool.lookup": {
    unknown: { zh: "没有这个工具", en: "unknown", tone: "caution", hint: "这一轮开头的工具名单里就没有：编的名字、被角色收紧掉的，或本轮中途才注册的" },
    unloaded: { zh: "已卸载", en: "unloaded", tone: "caution", hint: "这一轮开头有，现在池里已经没了" },
    disabled: { zh: "被禁用", en: "disabled", tone: "caution", hint: "来源把它禁用了；给模型的话是来源给的那句" },
    deferred: { zh: "还没加载", en: "deferred", tone: "caution", hint: "延迟加载的工具，还没经 tool_search 取过 schema；给模型的话教它先去取" },
    not_yet_available: { zh: "下一轮才有", en: "not_yet_available", tone: "caution", hint: "这一轮开头不可用，中途装上或启用了；下一轮的菜单上就有" },
    not_visible: { zh: "模型不该点", en: "not_visible", tone: "caution", hint: "这个工具存在，但它是内部工具，不在模型的菜单上" },
  },
  "tool.arguments": {
    bad_params: { zh: "参数不合法", en: "bad_params", tone: "caution", hint: "修参归一或冻结时出错：模型给的参数过不了工具的校验，错误原样交回模型" },
  },
  "tool.preToolUse": {
    blocked: { zh: "hook 拦下", en: "blocked", tone: "caution", hint: "preToolUse hook 返回 block，拦截原因交回模型" },
    bad_params: { zh: "hook 改坏了参数", en: "bad_params", tone: "caution", hint: "hook 改出来的参数过不了校验；参数是 hook 改坏的，不是模型给坏的" },
    hook_failed: { zh: "hook 出错", en: "hook_failed", tone: "critical", hint: "preToolUse hook 抛错或超时；这个点是 fail-closed，出错按拦下处理，出错的 hook 在 failedHooks" },
    patched: { zh: "hook 改了参数", en: "patched", tone: "info", hint: "preToolUse hook 改了参数、改出来的合法，按改后的执行；改动前后的参数不进这条记录" },
  },
  "tool.permission": {
    denied: { zh: "不予授权", en: "denied", tone: "caution", hint: "策略、人或超时拒绝了这次调用；谁拒的看 by，理由在说明里" },
    invalid_verdict: { zh: "裁决不合法", en: "invalid_verdict", tone: "critical", hint: "授权策略交回的裁决形状不对（不是 allow / ask / deny，或缺理由），按拒绝处理（fail-closed）" },
    authorize_threw: { zh: "授权出错", en: "authorize_threw", tone: "critical", hint: "授权策略抛了异常，按拒绝处理（fail-closed）；异常原文在说明里" },
    no_responder: { zh: "没有应答方", en: "no_responder", tone: "caution", hint: "策略要问人，但声明了没有应答方（responder none）：问即拒" },
    no_subscriber: { zh: "没人订阅审批", en: "no_subscriber", tone: "critical", hint: "声明了宿主会答、又不超时，可此刻没有任何订阅者：开了 ask 就永远等不到，当场拒" },
    no_gesture: { zh: "不是用户点的，没去问", en: "no_gesture", tone: "caution", hint: "策略要问人，可这次是界面自己定时查的：不打扰人，当场拒" },
    safety_classifier: { zh: "安全分类器拦下", en: "safety_classifier", tone: "caution", hint: "策略放行之后安全分类器判拦；判的理由在说明里" },
    cancelled: { zh: "审批被撤掉", en: "cancelled", tone: "caution", hint: "等人审批的时候问被撤掉了（比如 run 停了）；插话撤掉的记在工具启动那一点" },
    aborted: { zh: "等授权时中止", en: "aborted", tone: "caution", hint: "等策略授权的时候 run 被中止" },
  },
  "tool.start": {
    aborted: { zh: "run 停了", en: "aborted", tone: "neutral", hint: "调用方停了 run 或 run 超时，这个调用没启动" },
    interrupted: { zh: "被中断", en: "interrupted", tone: "neutral", hint: "用户中断了当前这一步，这个调用没启动；run 还在" },
    superseded: { zh: "插话改了方向", en: "superseded", tone: "neutral", hint: "用户发了新消息，这个调用没启动；模型读了新消息再决定要不要重发" },
  },
  "tool.postToolUse": {
    blocked: { zh: "hook 拦下结果", en: "blocked", tone: "caution", hint: "postToolUse hook 返回 block：工具已经跑过，结果换成拦截原因" },
    patched: { zh: "hook 改了结果", en: "patched", tone: "info", hint: "postToolUse hook 改了工具结果，送进对话的是改后的那份" },
    bad_patch: { zh: "hook 改坏了结果", en: "bad_patch", tone: "caution", hint: "hook 改出来的结果形状不对，当它没说话，送进对话的是工具自己的那份" },
    hook_failed: { zh: "hook 出错", en: "hook_failed", tone: "caution", hint: "postToolUse hook 抛错或超时；这个点是 fail-open，当它没说话，出错的 hook 在 failedHooks" },
  },
  "run.admission": {
    stopping: { zh: "正在收摊", en: "stopping", tone: "neutral", hint: "admission 已关门（收摊），这个 run 没拿到 permit" },
    lease_lost: { zh: "丢了锁", en: "lease_lost", tone: "critical", hint: "admission 因为丢锁关门，这个 run 没拿到 permit" },
    paused: { zh: "暂停中", en: "paused", tone: "neutral", hint: "admission 暂停时提交的 run 被拒（类型里声明了，standalone 今天不产生）" },
  },
  "agent.request": {
    busy: { zh: "正忙", en: "busy", tone: "caution", hint: "上一个任务还在跑或已排着；新任务要等它跑完，插话用 steer / followUp" },
    inbox_pending: { zh: "等收件裁决", en: "inbox_pending", tone: "caution", hint: "收件的一批还在等 ack 裁决，裁决出来之前不接新工作" },
    inbox_failed: { zh: "收件账本坏了", en: "inbox_failed", tone: "critical", hint: "收件账本无法裁决，不再接新工作" },
    lease_lost: { zh: "丢了锁", en: "lease_lost", tone: "critical", hint: "单写者租约已经丢了，这段会话不再归本进程" },
    stopping: { zh: "正在停止", en: "stopping", tone: "neutral", hint: "收摊已经开始，不接新工作" },
    stopped: { zh: "已收摊", en: "stopped", tone: "neutral", hint: "这个实例已经收摊，要新的请重新装配" },
    not_running: { zh: "还没在跑", en: "not_running", tone: "caution", hint: "Agent 的状态不是 running（暂停交接、恢复中、刚起来还没激活），不接新工作" },
    no_responder: { zh: "没人回答审批", en: "no_responder", tone: "critical", hint: "权限策略说宿主会回答审批、又不超时，但没有任何订阅者——开工就会卡死，所以先拒" },
    transcript_empty: { zh: "没有可续跑的", en: "transcript_empty", tone: "caution", hint: "continue：对话里一条消息都没有" },
    ends_with_assistant: { zh: "末条是回答", en: "ends_with_assistant", tone: "caution", hint: "continue：最后一条是模型的回答，无从续跑；要接着说用 prompt" },
    reconfiguring: { zh: "正在换装", en: "reconfiguring", tone: "caution", hint: "steer / followUp：run 正在重配，暂时不收" },
    no_active_turn: { zh: "没有进行中的轮", en: "no_active_turn", tone: "caution", hint: "steer：此刻没有正在跑的那一轮可插话" },
    no_active_run: { zh: "没有进行中的 run", en: "no_active_run", tone: "caution", hint: "followUp / requestReload / watchInbox：只在 run 里收" },
    no_stage: { zh: "没有压缩阶段", en: "no_stage", tone: "caution", hint: "compact：一个压缩阶段都没注册" },
    background_running: { zh: "后台有活在跑", en: "background_running", tone: "neutral", hint: "reload：后台子 agent 或界面发起的工具调用用着现在这一代的工具，等它们结束再热部署" },
    needs_gesture: { zh: "要用户点了才行", en: "needs_gesture", tone: "caution", hint: "callTool：界面没等用户点就去调没标 refreshable 的工具（可能改东西），不收" },
    memory_work: { zh: "记忆在写", en: "memory_work", tone: "neutral", hint: "reload：记忆提取或整理在跑，它们写的是这一代的记忆模块，等它们结束再热部署" },
    already_pending: { zh: "已经排过了", en: "already_pending", tone: "neutral", hint: "requestReload：这个 run 里已经登记过一次热部署" },
    bad_model: { zh: "模型不合法", en: "bad_model", tone: "caution", hint: "换模型：给的模型描述形状不对" },
    empty_workspace: { zh: "工作目录为空", en: "empty_workspace", tone: "caution", hint: "换工作目录：给的是空串" },
    bad_timeout: { zh: "超时不合法", en: "bad_timeout", tone: "caution", hint: "watchInbox：timeoutMs 不是正数" },
    inbox_sealed: { zh: "收件账本已封", en: "inbox_sealed", tone: "caution", hint: "watchInbox：收件账本已封，不再消费" },
    run_closed: { zh: "run 已收尾", en: "run_closed", tone: "neutral", hint: "watchInbox：等的时候 run 已经收尾" },
  },
  "inbox.ingress": {
    lease_lost: { zh: "丢了锁", en: "lease_lost", tone: "critical", hint: "单写者租约已经丢了，这段会话不再归本进程，投递不收" },
    stopping: { zh: "正在收摊", en: "stopping", tone: "neutral", hint: "收摊已经开始，投递不收" },
    stopped: { zh: "已收摊", en: "stopped", tone: "neutral", hint: "这个实例已经收摊，投递不收" },
    not_ready: { zh: "还没就绪", en: "not_ready", tone: "caution", hint: "账本还没从盘上恢复完，或 Agent 刚起来还没拿到锁；这时说「收下了」不诚实" },
    empty_dedupe_key: { zh: "没给去重键", en: "empty_dedupe_key", tone: "caution", hint: "投递方没给 dedupeKey（或给了空串）" },
    message_shape: { zh: "消息形状不对", en: "message_shape", tone: "caution", hint: "消息过不了公共的形状校验" },
    inbox_sealed: { zh: "收件账本已封", en: "inbox_sealed", tone: "critical", hint: "账本此前进了无法裁决的状态，之后一律不收" },
    duplicate: { zh: "重复投递", en: "duplicate", tone: "neutral", hint: "同一个 dedupeKey 还有一条没处理完：不再收一条，答复指向已有那条（existingId）；via 说是本进程投的还是扫盘发现的" },
  },
  "inbox.poll": {
    not_running: { zh: "还没在跑", en: "not_running", tone: "neutral", hint: "Agent 的状态不是 running（刚起来、暂停交接或在收摊）" },
    busy: { zh: "正忙", en: "busy", tone: "neutral", hint: "有 run 在跑或已排着；空下来再扫" },
    inbox_pending: { zh: "等收件裁决", en: "inbox_pending", tone: "neutral", hint: "上一批还在等 ack 裁决" },
    inbox_failed: { zh: "收件账本坏了", en: "inbox_failed", tone: "critical", hint: "账本无法裁决，不再扫" },
  },
  "inbox.refresh": {
    bad_record: { zh: "读不出来", en: "bad_record", tone: "caution", hint: "这条记录解不开或不合法；本进程不再读它，重启时按坏档判红" },
    legacy_record: { zh: "旧格式", en: "legacy_record", tone: "neutral", hint: "旧格式的记录，迁移是重启时恢复的事，运行中不改别人写的目录" },
    ack_barrier: { zh: "同键正在 ack", en: "ack_barrier", tone: "neutral", hint: "同一个 dedupeKey 的一批正在 ack，等裁决出来下一拍再判" },
  },
  "session.send": {
    invalid: { zh: "收件人不合法", en: "invalid", tone: "caution", hint: "收件人为空、不是合法的会话 id，或 replyTo 给了空串；模型填的原话只在 content 档的 note 里" },
    not_found: { zh: "没有这段会话", en: "not_found", tone: "caution", hint: "收件人在会话目录里不存在" },
    closed: { zh: "会话已关", en: "closed", tone: "caution", hint: "那段会话已经关了" },
    unreachable: { zh: "叫不起来", en: "unreachable", tone: "critical", hint: "那段会话没在跑，宿主也没能把它叫起来；消息没投，免得躺在没人读的收件箱里" },
  },
  "schedule.add": {
    duplicate_id: { zh: "id 重复", en: "duplicate_id", tone: "caution", hint: "已经有一条同 id 的定时任务" },
    limit_reached: { zh: "数量到顶", en: "limit_reached", tone: "caution", hint: "定时任务数已到上限，要先取消一些" },
    empty_prompt: { zh: "提示词为空", en: "empty_prompt", tone: "caution", hint: "到点要投的那句话是空的" },
    interval_too_short: { zh: "间隔太短", en: "interval_too_short", tone: "caution", hint: "周期任务的间隔低于下限（防空转）" },
    in_past: { zh: "时间已过", en: "in_past", tone: "caution", hint: "一次性任务的触发时刻已经过去了" },
    bad_cron: { zh: "cron 写错", en: "bad_cron", tone: "caution", hint: "cron 表达式不合法，具体哪里错在 note 里" },
    bad_trigger: { zh: "触发方式不对", en: "bad_trigger", tone: "caution", hint: "schedule_create：in_seconds / at / every_seconds / cron 没给，或给了不止一种" },
    bad_time: { zh: "时间解析不了", en: "bad_time", tone: "caution", hint: "schedule_create：at 不是能解析的时间戳，或 in_seconds 不是正数" },
    bad_interval: { zh: "间隔不是数", en: "bad_interval", tone: "caution", hint: "schedule_create：every_seconds 不是有限的秒数" },
    bad_field: { zh: "附加参数不对", en: "bad_field", tone: "caution", hint: "schedule_create：产品加的参数缺了必填的、类型不对或不在可选值里" },
  },
  "schedule.update": {
    no_change: { zh: "什么都没改", en: "no_change", tone: "caution", hint: "prompt、触发方式、产品加的参数一样都没给" },
    empty_prompt: { zh: "提示词为空", en: "empty_prompt", tone: "caution", hint: "到点要投的那句话改成了空的" },
    interval_too_short: { zh: "间隔太短", en: "interval_too_short", tone: "caution", hint: "改成的间隔低于下限（防空转）" },
    in_past: { zh: "时间已过", en: "in_past", tone: "caution", hint: "改成的一次性触发时刻已经过去了" },
    bad_cron: { zh: "cron 写错", en: "bad_cron", tone: "caution", hint: "cron 表达式不合法，具体哪里错在 note 里" },
    bad_trigger: { zh: "触发方式不对", en: "bad_trigger", tone: "caution", hint: "schedule_update：in_seconds / at / every_seconds / cron 给了不止一种" },
    bad_time: { zh: "时间解析不了", en: "bad_time", tone: "caution", hint: "schedule_update：at 不是能解析的时间戳，或 in_seconds 不是正数" },
    bad_interval: { zh: "间隔不是数", en: "bad_interval", tone: "caution", hint: "schedule_update：every_seconds 不是有限的秒数" },
    bad_field: { zh: "附加参数不对", en: "bad_field", tone: "caution", hint: "schedule_update：产品加的参数类型不对或不在可选值里" },
  },
  "schedule.tick": {
    in_flight: { zh: "上一拍没走完", en: "in_flight", tone: "neutral", hint: "上一拍还卡在投递上，这一拍不重入；条目与簿记都没动，下一拍照样判到期" },
  },
  "schedule.fire": {
    missed: { zh: "错过了", en: "missed", tone: "caution", hint: "周期任务欠着的那次超了窗：不投、不补，every 对齐到下次、cron 游标跳到现在；via 说是正常一拍还是重启补跑" },
  },
  "input.userPromptSubmit": {
    blocked: { zh: "hook 拦下", en: "blocked", tone: "caution", hint: "userPromptSubmit hook 拦下了这句话，它没进 transcript；给宿主另有诊断 user_prompt_blocked" },
    patched: { zh: "hook 改了这句话", en: "patched", tone: "info", hint: "userPromptSubmit hook 改了这句话，进 transcript 的是改后的；改动前后的话不进这条记录" },
    hook_failed: { zh: "hook 出错", en: "hook_failed", tone: "caution", hint: "userPromptSubmit hook 抛错或超时；这个点是 fail-open，当它没说话，原话照进 transcript" },
  },
  "turn.contextBeforeBuild": {
    blocked: { zh: "hook 拦下", en: "blocked", tone: "caution", hint: "contextBeforeBuild hook 拦下了这次送模，这一轮没发，run 以中止收场" },
    patched: { zh: "hook 改了上下文", en: "patched", tone: "info", hint: "contextBeforeBuild hook 改了要送的消息，送出去的是改后的；改动前后的消息不进这条记录" },
    hook_failed: { zh: "hook 出错", en: "hook_failed", tone: "caution", hint: "contextBeforeBuild hook 抛错或超时；这个点是 fail-open，当它没说话，照原样送" },
  },
  "reply.stop": {
    blocked: { zh: "hook 要接着干", en: "blocked", tone: "caution", hint: "stop hook 说还没做完，run 开一条 stop_hook 回应接着干；hook 给的理由在 note" },
    max_continuations: { zh: "接着干到顶了", en: "max_continuations", tone: "caution", hint: "stop hook 还想拦，但接着干的次数已到上限，run 照常收尾" },
    hook_failed: { zh: "hook 出错", en: "hook_failed", tone: "caution", hint: "stop hook 抛错或超时；这个点是 fail-open，当它没说话，run 照常收尾" },
  },
  "tool.parse": {
    bad_json: { zh: "参数不可解析", en: "bad_json", tone: "caution", hint: "参数的 JSON 解析不了，这个调用被丢掉" },
    no_name: { zh: "没有名字", en: "no_name", tone: "caution", hint: "到流结束都没有工具名，这个调用被丢掉" },
    orphan_fragment: { zh: "无主片段", en: "orphan_fragment", tone: "caution", hint: "一段没有 index、id、name 的调用片段，前面也没有能接上的调用" },
  },
  "model.retry": {
    retryable: { zh: "可重试", en: "retryable", tone: "caution", hint: "错误可重试、次数没到：退避之后再来一次；有 Retry-After 时退避不早于它" },
    max_attempts: { zh: "次数到顶", en: "max_attempts", tone: "critical", hint: "这一轮的尝试次数用完了，按失败收场" },
    not_retryable: { zh: "不可重试", en: "not_retryable", tone: "critical", hint: "这个错误再试也不会好（凭据、内容过滤这类），按失败收场" },
    recover: { zh: "应急压缩后再来", en: "recover", tone: "info", hint: "撞窗了，应急压缩压成了，换了上下文再来一次——不算重试" },
    recover_failed: { zh: "撞窗压不动", en: "recover_failed", tone: "critical", hint: "撞窗了，应急压缩压不动，或这一轮已经应急过一次，按失败收场" },
    aborted: { zh: "run 已被停", en: "aborted", tone: "neutral", hint: "失败那一刻、或退避等着的时候 run 被停了，按中止收场；是谁停的，不是这道门放弃" },
  },
  "context.compact": {
    no_stage: { zh: "没有压缩阶段", en: "no_stage", tone: "neutral", hint: "没注册任何压缩阶段，压不了" },
    no_window: { zh: "模型没标窗口", en: "no_window", tone: "neutral", hint: "模型目录里没标上下文窗口，自动压缩判不了线" },
    cooldown: { zh: "上次压完仍在线上", en: "cooldown", tone: "neutral", hint: "上次压完还在触发线上，等上下文再涨一截才重试" },
    hook_blocked: { zh: "hook 拦下", en: "hook_blocked", tone: "neutral", hint: "preCompact hook 拦下了这次压缩；preCompact 出错（fail-open，照常判）时出错的 hook 在这次判断的 failedHooks 里" },
    run: { zh: "开压", en: "run", tone: "info", hint: "过了触发线（或是手动 / 撞窗应急），开始压缩" },
  },
  "memory.extract": {
    not_allowed: { zh: "收摊中 / 丢了锁", en: "not_allowed", tone: "neutral", hint: "收摊中或丢了锁，后台改记忆已关闸" },
    no_scope: { zh: "作用域还没绑", en: "no_scope", tone: "neutral", hint: "还没跑过 run，作用域没绑上" },
    no_modules: { zh: "没有记忆模块", en: "no_modules", tone: "neutral", hint: "一个记忆模块都没有，没地方可写" },
    overlap: { zh: "前台这条自己写过记忆", en: "overlap", tone: "neutral", hint: "这条回复前台自己写过记忆；游标不动，下次连同这段一起看" },
    epoch_changed: { zh: "对话被清空或换掉", en: "epoch_changed", tone: "neutral", hint: "transcript 被清空或换掉了，这段不再看" },
    empty_range: { zh: "没有新消息", en: "empty_range", tone: "neutral", hint: "游标之后没有新消息，前一次提取已经看过" },
    too_short: { zh: "话太少", en: "too_short", tone: "neutral", hint: "游标之后用户亲口说的话没攒够" },
    too_few_turns: { zh: "轮数没攒满", en: "too_few_turns", tone: "neutral", hint: "游标之后的轮数没攒够" },
    aborted: { zh: "排队时被中止", en: "aborted", tone: "neutral", hint: "排队等的时候被中止（stop / 丢锁）" },
  },
  "memory.dream": {
    in_progress: { zh: "上一次还在整理", en: "in_progress", tone: "neutral", hint: "这一层有一次整理还在进行，锁没过期" },
    too_soon: { zh: "距上次太近", en: "too_soon", tone: "neutral", hint: "距上次整理不够间隔" },
    few_writes: { zh: "写入不够", en: "few_writes", tone: "neutral", hint: "上次整理之后的写入次数没攒够" },
    few_turns: { zh: "轮数不够", en: "few_turns", tone: "neutral", hint: "上次整理之后的轮数没攒够" },
    few_files: { zh: "文件不够", en: "few_files", tone: "neutral", hint: "这一层的文件数没到整理的门槛" },
    locked: { zh: "别的会话在整理", en: "locked", tone: "neutral", hint: "试拿这一层的整理锁没拿到：别的会话正在整理" },
  },
};

/** run 详情瀑布图里一行是什么。标签上有字，类型不只靠颜色区分。 */
export const ROW_KINDS: Readonly<Record<"run" | "model" | "tool" | "gap" | "reply" | "other", Term>> = {
  run: { zh: "run", en: "run.accepted · run.closed", tone: "neutral", hint: "run 的开始与结束；开始这一行合并了受理、prompt 组装与开头的状态快照" },
  model: { zh: "模型", en: "model.generate", tone: "info", hint: "一轮里的模型调用；重试的几次尝试与中间的退避画在同一行的时间条上" },
  tool: { zh: "工具", en: "tool.execute", tone: "info", hint: "一次工具调用；等人审批的时间画在同一行的时间条上，被拦的没有时间条" },
  gap: { zh: "缺口", en: "observation.gap", tone: "caution", hint: "这段 seq 的记录没能进账本，原因写在行上" },
  reply: { zh: "回应", en: "reply.execute", tone: "neutral", hint: "一个 run 有多条回应时（追加输入、钩子续跑），每条回应开头一条分隔行" },
  other: { zh: "记录", en: "other", tone: "neutral", hint: "瀑布图没有专门画法的记录：名字来自术语表，照样列出来，不丢" },
};

/** 行详情的四个分页。 */
export const DETAIL_TABS: Readonly<Record<"overview" | "io" | "links" | "raw", Term>> = {
  overview: { zh: "概览", en: "overview", tone: "neutral", hint: "这一步的基本信息与结论：状态、位置、耗时、各段时间、思考与回答" },
  io: { zh: "输入与输出", en: "input / output", tone: "neutral", hint: "送进去的与拿回来的：送模上下文的构成、参数、结果、用量" },
  links: { zh: "关联", en: "links", tone: "neutral", hint: "它和别的步骤的关系：谁引出了它、它的结果进了哪一轮、派出的子 run" },
  raw: { zh: "原始记录", en: "raw records", tone: "neutral", hint: "这一行由哪几条账本记录拼成，原样的 JSON" },
};

/** 界面上推算出来的东西：账本里没有这个字段，页面由别的事实推出，出现时都带这个名字与依据。 */
export const INFERRED: Readonly<Record<"parallel" | "maybeRetry" | "viewDelta" | "timeSplit", Term>> = {
  parallel: { zh: "同时在跑", en: "parallel · inferred", tone: "info", hint: "推算：同一轮里起止时间重叠的工具调用。账本没有批次字段" },
  maybeRetry: { zh: "可能是重试", en: "maybe retry · inferred", tone: "caution", hint: "推算：与上一次同名工具调用同名，且上一次出错。账本没有「这是上一次的重试」这个字段" },
  viewDelta: { zh: "相比上一次新增", en: "view delta · inferred", tone: "info", hint: "推算：对比相邻两次送模的视图。压缩会改写视图，那时对比不了" },
  timeSplit: { zh: "时间拆分", en: "stream timing · inferred", tone: "info", hint: "推算：由生成结束那条带的流式汇总算出首个片段、思考、输出、工具参数各占多久（两档都有）；较早的账本没有汇总" },
};

/**
 * 活动页的类别：按记录名前缀归类，`en` 就是那个前缀（页面按它匹配）；`other` 兜底。
 * 记录名的前缀就是它的归属（谁的探针），不另立一张映射表。
 */
export const ACTIVITY_CATEGORIES: Readonly<Record<string, Term>> = {
  memory: { zh: "记忆", en: "memory.", tone: "neutral", hint: "记忆的提取、整理与写入：在 run 之外判、在后台跑" },
  inbox: { zh: "收件", en: "inbox.", tone: "neutral", hint: "inbox 收进、消费、确认的消息，含别的 session 与外部投递" },
  schedule: { zh: "闹钟", en: "schedule.", tone: "neutral", hint: "排程、改动、到点投递、取消" },
  extension: { zh: "扩展", en: "extension.", tone: "neutral", hint: "extension 一代装上、没装上、卸下" },
  agent: { zh: "Agent", en: "agent.", tone: "neutral", hint: "agent 自己的生命周期相位、装备变更、输入的去向" },
  task: { zh: "任务", en: "task.", tone: "neutral", hint: "任务清单的状态变更与落盘" },
  // 兜底：页面先按上面几类的前缀匹配，都不中才归这里（它的 `en` 不是前缀）
  other: { zh: "其他", en: "other", tone: "neutral", hint: "前缀不属于上面几类的记录，按术语表里的名字显示" },
};

/** `TOOL_VERBS` 里没登记的工具，时间线上用的动词。也在这里，不在页面里硬编码（review 2026-09-07：页面曾自带一份）。 */
export const TOOL_VERB_FALLBACK = "调用";

export type Lexicon = Readonly<{
  runStatus: typeof RUN_STATUS;
  runSource: typeof RUN_SOURCE;
  replySource: typeof REPLY_SOURCE;
  integrity: typeof INTEGRITY;
  toolVerbs: typeof TOOL_VERBS;
  toolVerbFallback: string;
  records: typeof RECORD_TERMS;
  pages: typeof PAGES;
  sessionStatus: typeof SESSION_STATUS;
  readability: typeof READABILITY;
  anomaly: typeof ANOMALY;
  decision: Readonly<{ outcomes: typeof DECISION_OUTCOMES; points: typeof DECISION_POINTS; reasons: typeof DECISION_REASONS }>;
  rowKinds: typeof ROW_KINDS;
  detailTabs: typeof DETAIL_TABS;
  inferred: typeof INFERRED;
  activityCategories: typeof ACTIVITY_CATEGORIES;
}>;

export function lexicon(): Lexicon {
  return {
    runStatus: RUN_STATUS,
    runSource: RUN_SOURCE,
    replySource: REPLY_SOURCE,
    integrity: INTEGRITY,
    toolVerbs: TOOL_VERBS,
    toolVerbFallback: TOOL_VERB_FALLBACK,
    records: RECORD_TERMS,
    pages: PAGES,
    sessionStatus: SESSION_STATUS,
    readability: READABILITY,
    anomaly: ANOMALY,
    decision: { outcomes: DECISION_OUTCOMES, points: DECISION_POINTS, reasons: DECISION_REASONS },
    rowKinds: ROW_KINDS,
    detailTabs: DETAIL_TABS,
    inferred: INFERRED,
    activityCategories: ACTIVITY_CATEGORIES,
  };
}
