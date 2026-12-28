// 定时任务端口（2026-12-23，docs/decisions/implemented/2026-12-23-schedule-port.md）：使用方可以接任何分布式调度系统。
// **这个文件只有类型**，不 import 任何实现。
//
// 边界一句话：**core 出四个工具与建、改任务时的校验；存在哪、谁来触发、错过怎么补，都归实现方**。
// 与 `AgentMcpPort` 同一个分法。不传端口就是进程内那一套（`harness.ts`），它也是这个端口背后的一种实现。

import type { ScheduleExtra } from "./fields.ts";
import type { Schedule } from "./types.ts";

/** 这次调用是哪段会话发起的。 */
export type ScheduleCall = Readonly<{
  sessionId: string;
  /** 用户中止这一轮时触发。中止之后工具不再等，实现方据此停掉在途的请求。 */
  signal?: AbortSignal;
  /**
   * 产品声明的、只属于这一次调用的参数（`scheduleCallFields`，2026-12-27）。一个都没给就不出现。
   * **是模型填的**：可能填错，也可能被会话里的人引导着填；拿它判断谁有权做什么之前，实现方要自己核对。
   */
  extra?: ScheduleExtra;
}>;

/** `update` 这一次改了哪几样（2026-12-27）：模型给了的才算，值可能与原来相同。 */
export type ScheduleChanged = Readonly<{
  prompt: boolean;
  /** 换了触发方式或时刻；这时 `createdAt` 也变了。 */
  trigger: boolean;
  /** 改了 `extra` 里的哪几个名字。 */
  extra: readonly string[];
}>;

/** 列表里的一条。实现方不知道的字段就不给——工具不显示它，也不猜。 */
export type ScheduleListing = Readonly<{
  schedule: Schedule;
  /** waiting 还没到点；due 到点了、还没投进会话；missed 错过了，不再补。 */
  status?: "waiting" | "due" | "missed";
  /** 毫秒时间戳；null = 不会再触发。 */
  nextFireAt?: number | null;
  /** 毫秒时间戳；null = 还没触发过。 */
  lastFiredAt?: number | null;
}>;

/**
 * 把定时任务接到自己的调度系统上：实现这四个方法，经 `createEcho({ agent: { schedule: port } })` 传进来。
 * 传了它，agent 里就没有定时器，也不写 `schedules.json`——触发的只有实现方。
 *
 * 实现方要保证五条：
 *   1. `create` / `update` resolve 之前把整个 `Schedule`（纯 JSON）和 `sessionId` 持久存下；存不住就 reject：
 *      新建的之后不许响，改的那条照旧按原来的响。
 *      `extra`（产品加的参数，2026-12-25）是条目的一部分，一起存、原样还，不必懂它的意思。
 *   2. 按条目里的规则和时区触发；表达不了的在 `create` / `update` 时 reject，不存一个近似的。
 *   3. 触发了就至少投成功一次：`openSessionIngress()` 投 `scheduleDelivery(schedule)`，返回 `accepted` 才算投到，
 *      否则重试（`runtime-disposed` = 会话已关，停止重试并删掉任务）。一次性任务错过了也要补投。
 *   4. 投完让那段会话跑起来（core 不起进程）。
 *   5. `update` / `list` / `cancel` 只碰这个 `sessionId` 的任务；改完只按新的那条安排触发，取消之后不再安排。
 *
 * `create` / `update` 可以把服务端确认后的那一条交回来（2026-12-27）：编号换了、去重命中了旧的一条、回填了字段时用它，
 * 模型看到的就是交回的这一条，之后改和取消也用它的编号。实现方不知道的时刻不给，工具就不写。
 *
 * 不要求恰好一次、准点到秒，也不用把触发结果告诉 core。每段会话的条数上限与请求超时由实现方自己定。
 * core 不设时限（2026-12-25 拍板）：四个方法一直不回话，这一轮就一直等到用户中止，没人盯着的会话会卡在这里。
 */
export interface AgentSchedulePort {
  /** resolve = 已持久登记、到点会触发。建不了就 reject：错误文字原样进模型上下文，别带凭据或内部地址。 */
  create(schedule: Schedule, call: ScheduleCall): Promise<void | ScheduleListing>;
  /**
   * 按 `schedule.id` 整条替换（2026-12-24）；没有这一条返回 false。改不了就 reject，旧的那条原样留着。
   * `createdAt` 变了 = 触发规则改过，从它重新算，之前欠着的作废；没变 = 只改了内容（`prompt` / `extra`），触发节奏照旧。
   *
   * 没改的那几样是从 `list` 的结果里抄来的。`list` 给的不是原样（文案脱敏过、回填了字段）时，**只写 `call.changed` 里的**，
   * 整条存下会把原来的盖掉。
   */
  update(schedule: Schedule, call: ScheduleCall & Readonly<{ changed: ScheduleChanged }>): Promise<boolean | ScheduleListing>;
  /** 这段会话还有效的全部条目。`schedule_update` 也会先调它一次，`call.extra` 是那次 update 的。 */
  list(call: ScheduleCall): Promise<readonly ScheduleListing[]>;
  /** 没有这一条返回 false。 */
  cancel(id: string, call: ScheduleCall): Promise<boolean>;
}
