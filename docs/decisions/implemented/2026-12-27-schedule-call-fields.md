# 定时工具的参数分两类，外部可以交回确认，改了哪几样说清楚

> 状态:implemented · 提出 2026-12-26（用户：「我们时间工具里面加参数，为什么只加两个，不加 4 个？」；接入方随后提了三条：四个工具都能加参数、加 `string[]`、建和改能交回服务端确认的结果）· 拍板 2026-12-26（用户：「改吧，三条加上 changed 一起做了，开 PR」）· 落地 `packages/core/src/schedule/`，判据见「验收」· 扩展 [定时任务四处补充](2026-12-25-schedule-extras.md) 第 4 条与 [定时任务端口](2026-12-23-schedule-port.md)

**给谁看**：接了 [`AgentSchedulePort`](../../../packages/core/src/schedule/port.ts#symbol=AgentSchedulePort) 的人，和改 `schedule/` 的人。假设已读过上面两条记录。

**一句话**：产品加的参数分成「跟着任务存的」（`scheduleFields`，已有）和「只属于这一次调用的」（`scheduleCallFields`，新增，四个工具都能有）；类型多一种 `string[]`；`create` / `update` 可以交回外部确认后的那一条；`update` 多带一项 `changed`。0.18.0 的写法和已接好的外部调度系统都不用改。

**Non-Goals**：

- **core 不解释这些参数**：不按它们筛列表、不拿它们判断谁有权改。筛、查权限、去重归实现方。
- **进程内那套不收调用的参数**：没有人用得上，声明了就在装配时报错，不悄悄忽略。
- **不加嵌套对象和别的数组**：四种类型够用，值要当纯 JSON 交给别人的系统。
- **不替实现方做部分更新**：`update` 仍交完整的一条，`changed` 只说明哪几样是新的。

## 现状（拍板前，0.18.0 实测）

1. 附加参数只在建和改上，而且全都写进任务。「哪条消息引起的」这种只属于一次调用的值没地方放，接入方只能改写我们的工具、绕开参数传。
2. 类型只有三种，「提醒哪几个人」表达不了。
3. 外部把任务存成自己的编号（去重命中旧的一条时更是如此），工具告诉模型的却是 core 生成的那个。模型拿它去改，得到 `No schedule`。
4. `schedule_update` 先列出旧的、并好、再整条替换。`list` 给的是脱敏文案时，模型只改时间，交过去的文案也是脱敏的，整条存下就盖掉了原文。

## 决定

1. **两个名字分两类，不靠一个 `on`。** 用哪几个工具（`on`）和值去哪是两件事：只写 `on: ["create", "cancel"]` 看不出存不存。

   | 选项 | 值去哪 | `on` 能写 | 缺省 | `required` |
   |---|---|---|---|---|
   | `scheduleFields` | `Schedule.extra`，跟着任务存 | `create` / `update` | 两个都有 | 只在建的时候查 |
   | `scheduleCallFields` | `ScheduleCall.extra`，不存 | 四个都能 | 四个都有 | 每次调用都查 |

   - `on: ["create"]` = 建好之后不许改。模型硬给就报错说清楚，不悄悄忽略。
   - 两类之间不许重名。`schedule_update` 先调的那次 `list`，带的是这次 update 的参数。
   - **调用的参数是模型填的**，可能填错，也可能被会话里的人引导着填。拿它判断谁有权做什么之前，实现方要自己核对。
2. **类型加 `"string[]"`**：参数表里是字符串数组，`enum` 逐项查。空列表是一个值，不是没给。
3. **`create` 可以返回 `ScheduleListing`，`update` 也可以**：返回了，模型看到的文字、`metadata.schedule`、观测里的编号都以它为准。
   - 回填的字段（任务号、能不能管理）放在 `schedule.extra` 里。实现方没给的时刻不写、不猜，与列表同一条规则。
   - 没返回、或返回的东西里没有 `schedule`，照旧。有 `schedule` 却读不懂，报错并说明外部已经收下、先查列表：这时任务多半已经建成，当成普通失败的话模型会再建一条。
4. **`update` 的 `call.changed`**：`{ prompt, trigger, extra }`，模型这次给了的才算。`list` 给的不是原样的实现，只写 `changed` 里的。

## 用法

```ts
import { createEcho, type AgentSchedulePort, type CreateEchoOptions } from "@echo-agent/core";

export function open(provider: CreateEchoOptions["provider"], scheduler: AgentSchedulePort) {
  return createEcho({
    provider,
    agent: {
      schedule: scheduler,
      scheduleFields: {
        purpose: { type: "string", description: "What the reminder is for", on: ["create"] },
        receivers: { type: "string[]", description: "Which members to remind" },
      },
      scheduleCallFields: {
        message_id: { type: "string", description: "Id of the chat message that asked for this", required: true },
      },
    },
  });
}
```

## 影响面

- 行为：没用到新选项的产品不变。唯一的例外是模型把 `scheduleFields` 里的参数给了列表或取消，以前忽略，现在报错。
- 类型：`ScheduleExtra` 的值多一种 `readonly string[]`，代码里直接读它的要多认一种；`create` / `update` 的返回类型变宽，只影响自己去调端口的代码，不影响实现它的。
- 新增公共类型 `ScheduleCallField(s)`、`ScheduleOperation`、`ScheduleChanged`。

## 实测

真模型（Claude Sonnet 5.6）演家庭群：每条消息带编号，外部换编号、脱敏文案、回填字段。建、加一个人、改时间，4 次全对：`message_id` 每次都是引起它的那条，接收人是列表，改时间后原文还在。单独说取消，3 次全对。小明说「取消吧」而提醒是妈妈建给全家的，模型没有整条取消，这属于它自己的判断。

## 验收

- `packages/core/test/schedule-call-fields.test.ts`，例如 [调用的参数交给四个方法](../../../packages/core/test/schedule-call-fields.test.ts#test=调用的参数交给四个方法的-callextra不进任务列表里也没有改任务时先列的那一次带同一份)、[以确认的那一条为准](../../../packages/core/test/schedule-call-fields.test.ts#test=模型看到的metadata观测都以它为准编号文案回填的字段下次触发)、[只改时间时原文不能动](../../../packages/core/test/schedule-call-fields.test.ts#test=列表给的是脱敏文案时只改时间整条里的文案是脱敏的靠-changed-才知道原文不能动)。
- 0.18.0 的三份定时测试一行没改，照旧通过。
