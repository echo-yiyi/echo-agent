# 流式片段不逐条成记录，结束时汇总；后台判断不挂此刻的 run

> 状态:implemented · 提出并落地 2026-12-08 · 来源:用户 2026-12-08 用真实模型跑了五个 trace,看完后说「把你看到的地方都优化一下」。

## 导读

**给谁看。** 读观测账本的人(面板、`observe` 命令、接账本的产品),与改观测代码的 agent。假设已读 [观测](../../design/observability.md) §4、§7。

**解决什么。** 真实 trace(DeepSeek,`content` 档,派一个子 agent 数行数)里:
- **流式片段占了账本的九成以上。** 主 run 986 条记录、1.5 MiB,其中 453 条是模型的流式增量(`model.generate.delta`),472 条是子 agent 的流式事件被当成父 run 的工具进展(`tool.execute.progress`)转记了一遍。子 agent 自己的 run 里还有它自己那 715 条增量。
- **每秒一拍的收件轮询判断混进了每个用户 run 的时间线。** 面板上出现一行「收件轮询 · 跳过 · 正忙」。

**最终形态。**
- **流式片段任何档都不逐条成记录。** 模型生成结束那条(`model.generate` 的 span_end)带汇总:`streamChunks` 片段数、`firstChunkAt` 第一个片段到达的时刻、`streamPhases`(思考 / 回答 / 工具参数三类片段各自首末到达的时刻)。工具结束那条带 `progressUpdates`,即中间进展回报了几次。
- **完整正文另存。** `content` 档下,摘要按预算截过时(回答、思考、块没扫完、工具参数放不下),整份内容块另存成 JSON 正文 blob(body 的 `fullContent`),序列化在观测线程里做。此前完整正文靠逐条的片段保住。
- **思考的回放判据进摘要。** 思考块的 `signature`(来自哪个字段)去重写进摘要(`thinkingSignatures`,两档都记)。此前它只在片段里看得到。
- **后台事实走身份 scope。** descriptor 可以声明某条事实是后台判出来的([`background`](../../../packages/core/src/observability/fact-sink.ts#symbol=CapabilityFactDescriptor)),它就改走只有「哪个 agent、哪段会话」的 scope,记成 run 之外的活动。声明为后台的有:
  - 按拍反复判的决定点:`inbox.poll`、`inbox.refresh`、`schedule.tick`([`isBackgroundDecision`](../../../packages/core/src/observability/decision.ts#symbol=isBackgroundDecision));
  - 定时器的到期判断(`schedule.fire`)与按点投递、投递后记账失败;
  - 收件刷新时扫进来的记录。

**Non-Goals(不做)。**
- 不迁移旧账本。之前写下的片段记录照常读得出,面板与 `observe` 文本当普通记录逐条显示,不再折叠。
- 不改给壳的事件。`message_update` / `tool_execution_update` 照常逐个发,界面的流式显示不受影响。
- 不改 `agent.request` 那类「在 run 里被拒就挂那个 run」的归属。

**验收。**
- 同一个 t3 任务,`content` 档、真实 DeepSeek:
  - 主 run 从 986 条 / 1.5 MiB 降到 48 条 / 60 KiB;
  - 子 agent 的 run 从 788 条 / 644 KiB 降到 88 条 / 101 KiB;
  - 记忆提取的 run 从 258 条 / 215 KiB 降到 19 条 / 29 KiB;
  - `inbox.poll` 只出现在 run 之外的活动里。
- 测试见 §1 与 §2;每条都做过反证:去掉汇总或去掉后台判定,对应的测试变红。

## 1. 流式片段

| 之前 | 之后 |
|---|---|
| 循环每个片段调一次探针(`generation_delta` / `tool_progress`),`content` 档各成一条记录 | 循环只计数:片段数、首个片段时刻、三类片段首末时刻、进展次数,随生成结束 / 工具结束那条事实交出去 |
| 完整正文靠片段保住,摘要可以截断 | 摘要截过时整份内容块进 `fullContent`(JSON 正文 blob) |
| 思考的 `signature` / `redacted` 只在片段里 | `thinkingSignatures` 与 `thinkingRedacted` 都在摘要里 |
| 面板「时间拆分」靠 `content` 档的片段时刻推,metadata 档拆不出 | 两档都由汇总算 |

主线程上做的事比之前少:每个片段从「造一条事实、调一次探针、投影」变成一次计数和一次比较。

测试:
- 投影层:[汇总两档都带](../../../packages/core/test/observability-projection.test.ts#test=off-档一律不生成流式片段不逐条成记录生成-工具结束那条带汇总2026-12-08两档都带)、[回放判据](../../../packages/core/test/observability-projection.test.ts#test=思考的回放判据不丢2026-12-08signature-去重进摘要两档都记被抹掉的块计数)、[截断时另存整份](../../../packages/core/test/observability-projection.test.ts#test=摘要被截断时整份内容块另存成-json-正文-blob2026-12-08完整正文不再靠逐条的流式片段保住)。
- 端到端:[content 档](../../../packages/core/test/observability-capture.test.ts#test=content工具-params结果正文报错正文与模型回复都在记录里流式片段不逐条成记录生成结束带块数2026-12-08)。

## 2. 后台判出来的事实

Agent 自身、收件、定时的探针缺省用 Agent 的 scope 供给:有 run 在跑就补上它的 runId / turnId。定时器与轮询那一拍判出来的事与那个 run 无关,于是 `inbox.poll` 出现在每个用户 run 的时间线里;定时器按点投递恰好碰上一个用户 run,也会被记进那个 run。

改法:runtime 绑定第二份供给,只有身份,没有 run / turn。descriptor 的 `background(fact)` 判为真的事实走它。判断只读事实已有的判别字段。

测试:
- [闸门与轮询](../../../packages/core/test/observability-decisions.test.ts#test=收件2026-12-02生命周期闸拒掉的投递记-inboxingress-的拒绝轮询每拍都交-inboxpoll忙着的那几拍只记头一条放行不记),断言轮询判断不在用户 run 的记录里;
- [收件与定时的分类](../../../packages/core/test/observability-decisions.test.ts#test=后台判出来的事实不挂此刻的-run2026-12-08收件刷新扫进来的定时器自己判的走只有身份的-scope本进程投递在工具里建定时任务照旧跟着-run)。
