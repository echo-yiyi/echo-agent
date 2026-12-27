# 定时任务开一个端口：使用方可以接任何分布式调度系统

> 状态:implemented · 提出 2026-12-23（有使用者要求部署时能接分布式 schedule）· 方向拍板 2026-12-23（用户：「把规则和工具存储剥离」「目标就是可配置，使用方可以接任何的分布式 schedule，只要满足，提供工具入口就行」「我要的就是接任何分布式系统」）· 接口形状、外部五条规则与条数上限归实现方，2026-12-23 用户同意并让开始实现 · 实现 2026-12-23 · 2026-12-24 加第四个方法 `update`（[记录](2026-12-24-schedule-update.md)，下文已按四个方法改写）· 2026-12-27 建和改可以交回确认、`update` 带 `changed`、调用带附加参数（[记录](2026-12-27-schedule-call-fields.md)，下文的接口还是当时的）· 2026-12-25 产品可给时区与附加参数（[记录](2026-12-25-schedule-extras.md)）· 落地 `packages/core/src/schedule/port.ts` / `backend.ts` / `delivery.ts`、`packages/core/src/session/ingress.ts`

**给谁看**：要把 agent 的定时任务接到自己调度系统上的部署方，和实现这个端口的 agent。假设已知 [会话](../../design/sessions.md) 的 inbox 与 lease，以及 [会话投递口](2026-11-16-session-ingress.md)。

**解决什么**：现在的定时任务只能存在会话目录里、由会话自己的进程触发，进程退了就不响，部署方也没有地方换掉它。

**最终形态**：core 出四个工具和建、改任务时的校验，后面接一个端口 `AgentSchedulePort`，只有建、改、列、取消四个方法。存在哪、谁来触发、错过怎么补，都归端口的实现方。不传端口就是今天的行为。

**接入方先看**：[外部要保证什么](#外部要保证什么)。**怎么算做完**：见 [验收](#验收)。

## Non-Goals

- **core 不做分布式调度**：没有选主、分片、跨机协调，也不带 Temporal、EventBridge 之类的现成适配器。
- **不管会话怎么被启动**：到点时会话没在跑，由部署方启动它。core 不起进程（[会话](../../design/sessions.md)）。
- **不公开到期判断**（五段 cron 的下一次、补跑窗口）：外部系统有自己的一套。真有人要自己写触发循环时再开。
- **不从 `settings.json` 配**：端口是代码对象，由产品或嵌入程序传入。
- **不改 `--serve`**：会话已在跑时再起一个，照旧退出码 1。
- **不加时区参数给模型**：cron 用建任务时进程的时区，部署方用 `TZ` 定。（2026-12-25 起产品可以给 `scheduleTimeZone`，仍不给模型参数，[记录](2026-12-25-schedule-extras.md)。）

## 现状（拍板前）

- 闹钟表、落盘、定时器和投递都在 [`AgentSchedule`](../../../packages/core/src/schedule/harness.ts#symbol=AgentSchedule) 一个对象里，三个工具直接拿它用（[`makeScheduleTools`](../../../packages/core/src/schedule/tools.ts#symbol=makeScheduleTools)）。
- `createEcho()` 不收定时任务的实现：[`EchoAgentOptions`](../../../packages/core/src/create-agent.ts#symbol=EchoAgentOptions) 把 `schedule` 排除在外。
- 内存里的表才是准的：启动时读一次 `schedules.json`，之后整份覆盖。所以只把存储换到远程不够，外部的改动会被下一次写盖掉。
- cron 按**进程所在机器**的时区算，条目里没有时区。
- MCP 已经是这个分法：core 只有端口 [`AgentMcpPort`](../../../packages/core/src/mcp/port.ts#symbol=AgentMcpPort)，怎么连归实现方，产品经 `agent.mcp` 传入。

## 决定

### 1. 端口只有四个方法

```ts
type ScheduleBase = { readonly id: string; readonly prompt: string; readonly createdAt: number };
type Schedule =
  | (ScheduleBase & { readonly kind: "at"; readonly at: number })
  | (ScheduleBase & { readonly kind: "every"; readonly everyMs: number })
  | (ScheduleBase & { readonly kind: "cron"; readonly cron: string; readonly timeZone: string });

/** 这次调用是哪段会话发起的；`signal` 在用户中止时触发。 */
type ScheduleCall = Readonly<{ sessionId: string; signal?: AbortSignal }>;

/** 列表里的一条。实现方不知道的字段就不给，工具不显示它，不猜。 */
type ScheduleListing = Readonly<{
  schedule: Schedule;
  status?: "waiting" | "due" | "missed";
  nextFireAt?: number | null; // null = 不会再触发
  lastFiredAt?: number | null; // null = 还没触发过
}>;

interface AgentSchedulePort {
  /** resolve = 已持久登记、到点会触发。建不了就 reject，错误文字原样给模型看。 */
  create(schedule: Schedule, call: ScheduleCall): Promise<void>;
  /** 按 id 整条替换；没有这一条返回 false。改不了就 reject，旧的那条要还在。 */
  update(schedule: Schedule, call: ScheduleCall): Promise<boolean>;
  /** 这段会话还有效的全部条目。 */
  list(call: ScheduleCall): Promise<readonly ScheduleListing[]>;
  /** 没有这一条返回 false。 */
  cancel(id: string, call: ScheduleCall): Promise<boolean>;
}
```

实现方要守的规则集中在 [外部要保证什么](#外部要保证什么)。

### 2. 从 `agent.schedule` 传入

`createEcho({ agent: { schedule: port } })`，与 `agent.mcp` 并列。[`Product`](../../../packages/base/src/product.ts#symbol=Product) 的 `preset` 本来就能交 `agent` 这一组，所以产品不用等 base 改就能接。

- **不传**：用内建的进程内实现，工具后面接的是登记表的建、改、列、取消四个函数。触发、补跑、落盘的代码不动。
- **传了**：不造内建那套，会话里没有定时器，也不写 `schedules.json`。于是触发方只有一个，不需要开关来声明由谁触发。

### 3. 校验留在 core，端口之前做

触发方式三选一、时间能解析、间隔至少 60 秒、一次性时刻没过、cron 合法、prompt 非空：这些对所有实现都一样，建和改都查，不通过就不调端口的 `create` / `update`。撞 id 与条数上限要看已有条目，归实现方（2026-12-23 用户拍板）：core 要查上限就得每次建任务先远程列一遍，而且 50 这个数对外部系统没有依据。代价是实现方不设上限时，模型可以一直建。内建实现照旧拒绝第 51 条。

观测上，建、改被拒的决定与 `schedule.created` / `schedule.updated` / `schedule.cancelled` 在两种实现下都照记。触发在外部时 core 看不到它，没有 `schedule.delivered`，从收件的 `inbox.accepted` 看。

### 4. 到点投递：给一个函数，投递口补上自定义存储

- core 加一个纯函数 `scheduleDelivery(schedule, { now? })`，返回投递口要的 `{ message, dedupeKey }`。消息与内建触发的一模一样：来源是 `schedule`、带任务 id，一次性任务迟到会说明迟了多久。
- [`openSessionIngress`](../../../packages/core/src/session/ingress.ts#symbol=openSessionIngress) 加可选的 `store`：这段会话的存储，与传给 `createEcho({ store })` 的是同一个。不传照旧读本地会话目录；与 `sessionsRoot` 同时给就抛错。现在它写死了本地文件，会话放在数据库或对象存储里的部署投不进去；收件一侧本来就只认存储接口，不用改（2026-12-23 用内存存储实测收得到）。

### 5. cron 条目带时区

`CronSchedule` 加必填的 `timeZone`（IANA 名，例如 `America/New_York`），由 `schedule_create` 填建任务时进程的时区。外部系统按它触发，内建实现也按它算，两边不再各看各的机器。

盘上没有 `timeZone` 的旧 cron 条目，读入时补成当前进程的时区，与它们今天的行为相同，下次写盘时落下来。

## 外部要保证什么

对调度系统的要求只有五条，守住就能接：

1. **说建好了、改好了，就真的存住了。** `create` / `update` resolve 之前把整个 `Schedule` 和 `sessionId` 持久存下（纯 JSON）。存不住就 reject：新建的之后不许响，改的那条照旧按原来的响；结果不明时，让它能在 `list` 里看到。
2. **按条目里的规则和时区触发。** 表达不了的在 `create` / `update` 时 reject，不要存一个近似的。`update` 时 `createdAt` 变了就从它重新算，没变就保持节奏。各家 cron 写法不同（例如 EventBridge 是六段），翻译归实现方。
3. **触发了就至少投成功一次。** 用 `openSessionIngress` 投 `scheduleDelivery(schedule)`，返回 `accepted` 才算投到；`rejected` 或抛错就重试。一次性任务停机错过了也要补投，不能因为过点就丢；周期任务错过的可以不补。例外：`runtime-disposed` 表示会话已关或已删，停止重试并删掉这条任务。
4. **投完让会话跑起来。** 先投递、再启动。会话已经在跑时启动会失败、提示锁被占，这不算错；隔几秒再试一次，防止占着锁的那个刚好在退出。
5. **按会话隔离，改和取消要生效。** `update`、`list` 和 `cancel` 只碰这个 `sessionId` 的任务；`update` 返回 true 之后只按新的那条安排触发，`cancel` 返回 true 之后不再安排新的触发，已经在路上的那一次可以到。

错误文字会原样进模型上下文，不要带凭据或内部地址。请求超时由实现方自己设；用户中止这一轮时工具不再等，会告诉模型结果不明、去 `schedule_list` 看。

不要求：

- **恰好一次。** 同一条任务上一次的消息还没处理完时，重复投会合并；已经处理完的再投会再跑一次。
- **准点到秒、任务之间有序。**
- **照搬内建的补跑规则**（cron 只补 2 小时内的那一套）。
- **把触发结果告诉 core。**

会话存储另有一条要求，与用哪家调度系统无关：会话可能在另一台机器上被启动，所以每台机器要读得到同一份会话存储，锁也要跨机器有效，同一段会话同时只有一个进程在跑。`createEcho` 已经要求自定义 `store` 与 `lock` 成对给出。

## 为什么不是另外两种

- **core 只报「下次几点叫醒我」**（用户否决）：任务仍留在会话目录里，部署方查不到有哪些任务，也换不掉存储。
- **只把存储做成接口，外加公开的到期判断与记账方法**：等于要求对方是「一张表加我们的规则」。Temporal、EventBridge 这类自带存储与触发的系统接不进来，还要一个开关声明由谁触发。

## 已知限制

- 命令行的 `--serve --resume` 只认本地会话目录。用自定义 `store` 的部署要用自己的程序启动会话：`createEcho({ store, lock, sessionId })` 再 `start()`。
- 自定义 `store` 的会话重新打开时，`createEcho` 不会从 `store` 里读出它的角色（那一步直接读本地文件），带角色的会话要由调用方再传一次 `agentDef`。
- 共享盘上文件锁是否可靠没有验证过。
- 容器的时区常常是 UTC，用户说的「9 点」会按 UTC 算。部署方要给容器设 `TZ`，或由产品给 `scheduleTimeZone`（2026-12-25，[记录](2026-12-25-schedule-extras.md)）。

## 验收

除最后一条，去掉对应实现都实测会红：

- [传了端口](../../../packages/core/test/schedule-port.test.ts#test=传了端口工具都走它带会话-idagent-里没有定时器到点什么都不投也不写-schedulesjson)：工具都走它、带会话 id；没有定时器，不写 `schedules.json`。
- 走完整条路：[本地会话目录](../../../packages/core/test/schedule-port.test.ts#test=走完整条路模型建任务-会话退出-外部到点投两次-会话重新打开模型只处理一次)与[自定义 `store`](../../../packages/core/test/schedule-port.test.ts#test=走完整条路会话放在自定义-store-里同上)各一遍，到点投两次也只处理一次；[投递口的 `store`](../../../packages/core/test/schedule-port.test.ts#test=opensessioningress-的-store里面没有这段会话会话关了与-sessionsroot-同时给打开就抛打开之后关的拒成-runtime-disposed) 在会话不存在、已关、参数冲突时怎么拒。
- [端口建不了](../../../packages/core/test/schedule-port.test.ts#test=端口建不了工具返回错误文字原样不记-schedulecreated建成与取消各记一次挂在那次调用上)：错误文字原样给模型，不记 `schedule.created`。
- [不合法的任务](../../../packages/core/test/schedule-port.test.ts#test=不合法的任务在调端口之前就拒拒绝的决定照记坏-cron间隔过短时刻已过空-prompt触发方式不止一种)在调端口之前就拒。
- [列表不猜](../../../packages/core/test/schedule-port.test.ts#test=列表只写端口给了的项没给状态与时刻就不出现不猜别的时区写时区名)：端口没给的项不出现。
- [用户中止](../../../packages/core/test/schedule-port.test.ts#test=端口不回话也不理中止信号用户中止后工具当场返回并说结果不明)：实现方不回话、不理 `signal`，工具也当场返回。
- 时区：[按条目上的算](../../../packages/core/test/schedule-port.test.ts#test=cron-按条目上的时区算不看进程设的是哪个上海与纽约两个进程算出同样的时刻且等于纽约进程按本地时区算的)，[旧条目补成进程的时区](../../../packages/core/test/schedule-port.test.ts#test=盘上没有时区的旧-cron-条目读入时补成进程的时区时区认不出的丢弃并报告)。
- 不传端口：`packages/core/test/schedule.test.ts` 里触发、补跑、落盘失败的既有断言没改，照旧通过。
