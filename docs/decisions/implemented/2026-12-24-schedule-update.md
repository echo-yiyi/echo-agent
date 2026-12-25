# 定时任务能改：加 `schedule_update`，端口加 `update`

> 状态:implemented · 提出 2026-12-24（用户：「我们给时间加一个 update 呀」「我说的是 schedule」）· 方向与接口形状拍板 2026-12-24（用户：「改吧」）· 实现 2026-12-24 · 落地 `packages/core/src/schedule/port.ts` / `tools.ts` / `harness.ts` / `backend.ts`

**给谁看**：接了 [`AgentSchedulePort`](../../../packages/core/src/schedule/port.ts#symbol=AgentSchedulePort) 的部署方，和改 `schedule/` 的人。假设已读过 [定时任务端口](2026-12-23-schedule-port.md)。

**解决什么**：以前改一条定时任务只能取消再重建。模型要凭记忆把 prompt 重写一遍，id 会变，取消之后重建失败的话这条任务就没了。

**最终形态**：模型多一个工具 `schedule_update`，只传要改的；端口多一个必须实现的方法 `update`，按 id 整条替换。

**怎么算做完**：见 [验收](#验收)。

## Non-Goals

- **不做批量改、暂停与恢复**：暂停要给条目加状态，外部系统也要跟着懂。
- **不留改动历史**：只有当次的观测记录 `schedule.updated`。
- **不给没实现 `update` 的端口兜底**（例如 core 先建新的再取消旧的）：id 会变，取消失败时还会留下两条。

## 决定

### 1. 工具只传要改的

`schedule_update({ id, prompt?, at? | every_seconds? | cron? })`。没给的保持原样；触发方式最多给一种，可以换成另一种（周期改成一次性也行）。

| 给了什么 | 触发时间怎么算 |
|---|---|
| 触发方式 | 从现在重新算，旧规则欠着的那次作废。8:30 把每天 9 点改成 8 点，下一次是明天 8 点 |
| 只有 `prompt` | 节奏不变；已到点还没投出去的，投的是新的那句 |

以下情况拒绝，旧的那条不动：什么都没给，触发方式给了不止一种，以及 `schedule_create` 会拒的那些内容。只改 `prompt` 时不重判「时刻已过」，否则迟到、还没投出去的一次性任务就改不了。没有这个 id，或者一次性任务已经响过，回答没有这一条。

### 2. 端口按 id 整条替换

core 先 `list` 出旧的那条，合并、校验完，把完整的 `Schedule` 交给 `update`。实现方不用懂「只改一部分」，只认三条：

- 按 `schedule.id` 整条替换，返回 true；没有这一条返回 false。
- 改不了就 reject，旧的那条照旧按原来的响。
- `createdAt` 变了表示触发规则改过，从它重新算；没变表示只改了 `prompt`（2026-12-25 起也可能是产品加的参数 `extra`，[记录](2026-12-25-schedule-extras.md)）。

`update` 是必须实现的方法。带三个方法的端口随 0.16.0 发出才一天，趁早改影响最小。

### 3. 列表给 prompt 全文

`schedule_list` 此前只给前 60 个字符。`schedule_update` 改 `prompt` 是整句替换，看不全就会改丢：2026-12-24 用 DeepSeek 实测「加一条要求」，截断时 3 次都丢了原来的后半段，给全文后 5 次都保住了。

### 4. 观测

改成记 `schedule.updated`，改不成记决定点 [`schedule.update`](../../../packages/core/src/schedule/observe.ts#symbol=SCHEDULE_UPDATE)，都挂在那次工具调用上。它与 `schedule.add` 分开，因为后果不同：建不成就没有这条任务，改不成旧的还在。

`schedule_update` 与建、列、取消一样在安全分类器的免判名单上：它只动 agent 自己的闹钟。

## 已知限制

- 只改 `prompt` 时，如果上一次响的那条消息会话还没处理完，下一次会并进它，模型那一次看到的仍是旧的那句。
- 换了触发方式之后，列表里显示 `never fired`，指新规则还没响过。

## 验收

拿掉对应实现都实测会红：

- [换触发时间](../../../packages/core/test/schedule.test.ts#test=换触发时间id-与没给的-prompt-都不变从现在重新算新规则今天已过的那次不补)：id 与没给的 `prompt` 不变，今天已过的那次不补。
- [只改 `prompt`](../../../packages/core/test/schedule.test.ts#test=只改-prompt触发节奏不变下一次响的是新的那句已到点还没投出去的一次性任务也改得了)：不提前响，下一次用新的；迟到没投的一次性任务也改得了。
- [周期改成一次性](../../../packages/core/test/schedule.test.ts#test=响过的周期任务改成一次性到点照响一次然后删掉)：照响一次，然后删掉。
- [不合法](../../../packages/core/test/schedule.test.ts#test=改得不合法说清原因旧的那条一个字不动)与[落盘失败](../../../packages/core/test/schedule.test.ts#test=落盘失败工具报错到点响的还是旧的那条)：旧的那条不动，到点响的还是它。
- [正在投递时改](../../../packages/core/test/schedule.test.ts#test=正在投递时把一次性任务改到以后那次照投改后的留着到点再响)：改后的那条留着，到点再响。
- [列表给全文](../../../packages/core/test/schedule.test.ts#test=schedulelist-给-prompt-全文改-prompt-是整句替换看不全就会改丢)。
- 端口：[交过去的是完整的新条目](../../../packages/core/test/schedule-port.test.ts#test=scheduleupdate-走端口先列出旧的那条并好校验好再整条交过去只改-prompt-时-createdat-不变换触发方式时是此刻没给的项保持原样)；[各种改不了](../../../packages/core/test/schedule-port.test.ts#test=scheduleupdate-改不了没有这一条列出来之后刚没了端口报错用户中止各说各的端口报错的文字原样)各说各的。
