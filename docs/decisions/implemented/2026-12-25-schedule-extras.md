# 定时任务五处补充：多久以后、现在几点、产品给时区、产品加参数、外部不回话的时限

> 状态:implemented · 提出 2026-12-25（用户：「我们的 schedule 这些需要加其他参数吗？」「我们在外部去扩展我们 schedule 的工具的时候不能添加参数吗？」「如果我完全让外部实现 schedule，会有什么影响吗？」）· 拍板 2026-12-25（用户：「改吧，把时限和可加参数那几处一起做了」）· 落地 `packages/core/src/schedule/`，判据见「验收」· 修改 [定时任务端口](2026-12-23-schedule-port.md)（时区不再只能靠 `TZ`；请求超时 core 也有上限）

**给谁看**：用 `createEcho()` 装产品、接了 [`AgentSchedulePort`](../../../packages/core/src/schedule/port.ts#symbol=AgentSchedulePort) 的人，和改 `schedule/` 的人。假设已读过 [定时任务端口](2026-12-23-schedule-port.md)。

**一句话**：模型多一个参数 `in_seconds`，`schedule_list` 开头说现在几点；产品可以给时区（`scheduleTimeZone`）、加自己的参数（`scheduleFields`）；外部调度系统 30 秒不回话就不再等。外部调度系统一行都不用改。

**Non-Goals**：

- **不加截止时间与次数**（`until` / `max_times`）：Hermes、dsh 有，但每个外部调度系统都得跟着实现；模型可以在到点的话里写「到某天就取消」。
- **产品加的参数不能带来新的触发方式**（「等付款成功再提醒」）：core 不解释它们的意思。
- **不许扩展用同名工具整个换掉内建工具**：那影响全部内建工具，另行拍板。
- **不给模型时区参数**：漏填一次就悄悄差几个小时。模型要指定别的时区，`at` 可以带时差。
- **时限不做成配置项**：外部有自己更短的超时就按它的来。

## 现状（拍板前）

1. **说不出「二十分钟后」。** 一次性任务只收具体时刻，而 prompt 里故意没有时间（分钟级时间戳会让缓存次次作废），要模型自己用 bash 查。没有 bash 的产品，真模型两次都没设上，说不知道现在几点。
2. **时区只能是进程的。** 容器里常是 UTC；一个进程服务几个时区的人时，设 `TZ` 也不行。
3. **产品加不了参数。** 注册同名工具装不上；模型多传的参数工具照样回「成功」，外部却收不到。
4. **外部不回话，这一轮就一直挂着。** 有人在能中止，群聊、`--serve` 没人盯着就卡死，后面的消息也处理不了。

## 决定

1. **`in_seconds`**（建与改都有）：当场换算成时刻，存成 `kind: "at"`。存储与端口不多一种规则。
2. **`schedule_list` 第一行是现在几点**：带时差与时区名，一条任务都没有也有。`at` 的参数说明告诉模型不知道今天几号就先调它。
3. **`scheduleTimeZone`**：cron、没带时差的 `at` 按它算，回显与列表也用它。写进 cron 条目的就是这个名字，外部照旧按条目上的触发。没带时差的时刻落在夏令时缝隙里时，与 cron 的固定时刻同一条规则。顺带：只有日期的 `at`（`2026-12-26`）按那天 0 点算，此前被 `Date.parse` 当成 UTC。
4. **`scheduleFields`**：产品声明参数名、类型（`string` / `number` / `boolean`）、说明，可选 `enum` 与 `required`。
   - 进 `schedule_create` / `schedule_update` 的参数表，按声明校验，不合格的在问外部之前就拒，说清是哪个参数。
   - 值存在 [`Schedule.extra`](../../../packages/core/src/schedule/types.ts#symbol=Schedule)：随任务存、随任务交给外部，列表与到点的那句话都带着。一个都没有就不出现，没用到它的产品形状不变。
   - 改的时候没给的留着；只改它不动触发节奏（`createdAt` 不变）。
   - `type` 只有三种，是有意封闭的：任务要当纯 JSON 存进别人的系统。
5. **外部最多等 [`SCHEDULE_PORT_TIMEOUT_MS`](../../../packages/core/src/schedule/backend.ts#symbol=SCHEDULE_PORT_TIMEOUT_MS)（30 秒）**：到点工具报错，说清结果不明、去 `schedule_list` 看；`ScheduleCall.signal` 同时触发。`schedule_update` 先列后改，两次各算各的，最多等 60 秒。

时区写错、参数声明不对（重名、名字不合法、没说明、`enum` 配错类型），`createEcho()` 当场就抛。

## 用法

```ts
import { createEcho, type AgentSchedulePort, type CreateEchoOptions } from "@echo-agent/core";

export function open(provider: CreateEchoOptions["provider"], scheduler: AgentSchedulePort) {
  return createEcho({
    provider,
    agent: {
      schedule: scheduler,
      scheduleTimeZone: "Asia/Shanghai",
      scheduleFields: {
        assignee: { type: "string", description: "Which family member the reminder is for", required: true },
      },
    },
  });
}
```

`scheduleTimeZone` 与 `scheduleFields` 不接外部调度系统也能用。

## 实测

真模型（Claude Sonnet 5.6），没有 bash、prompt 里没有时间，时钟拨到 2031 年（模型凭自己以为的日期填会露馅）：

- 四句连着说（二十分钟后提醒妈妈关火、明天九点提醒爸爸、每晚八点提醒小明、改成提醒爸爸时间不变）：4 次全对。
- 第一句就是「明天早上 9 点」：10 次全对（工具直接在菜单上 6 次，照产品那样要先 `tool_search` 取 4 次）。9 次先调 `schedule_list` 问日期；1 次先自己猜了一个，被「时刻已过」拒掉后才去查——猜的日期恰好在将来时，拒绝帮不上忙，这种没遇到。

## 验收

- 判据都在 `packages/core/test/schedule-extras.test.ts`，例如 [当场换算成时刻](../../../packages/core/test/schedule-extras.test.ts#test=当场换算成时刻存成-at后端不用多认一种规则到点投一次就删改的时候从现在起算)、[按产品的时区算](../../../packages/core/test/schedule-extras.test.ts#test=cron没带时差的时刻只有日期的都按它算带了时差的照自己的回显也用它与进程设的时区无关)、[值随任务存下](../../../packages/core/test/schedule-extras.test.ts#test=值随任务存下重新读回来还在列表metadata到点的那句话都带着)、[30 秒后自己往下走](../../../packages/core/test/schedule-extras.test.ts#test=装进-agent-里外部一直不回话这一轮-30-秒后自己往下走不用人来中止)。
