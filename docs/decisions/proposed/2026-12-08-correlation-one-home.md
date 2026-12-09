# 「由谁引起」只放一个家：envelope 的 `correlation` 按 trace / span / link 填上

> 状态:proposed(已拍板、未实现) · 提出 2026-12-08 · 拍板 2026-12-08(用户「按推荐」:三条待拍板都按推荐) · 来源:用户 2026-12-08 问「我们插探针的做法从架构上合不合理」,对我的建议「由谁引起只放一个家」回「可以按照你的来做」。<br>
> 与 [观测白盒化](2026-11-03-observation-white-box.md) 的关系:那份 §6 本来就定了「`correlation.links` 统一写由谁引起的那一条边,读面据此画因果图」;实现时因为 link 要的 `recordId` 主线程拿不到,改成了把链接写进 attrs 和 run 头(§1)。本条回到那份的本意,换一种主线程填得出的 link 形状。

## 导读

**给谁看。** 要拍板的人,与实现它的 agent。假设已读 [观测](../../design/observability.md) §2–§7、[决定点交同一种 Decision](../implemented/2026-11-30-decision-points-one-record.md) 与白盒化 §6。

**解决什么。** 「这条记录挂在哪个 span 下、它是谁引起的」今天散在五处:记录的 scope、决定点投影进 attrs 的 `triggeredBy` / `toolCallId`、`agent.resource.changed` 的 attrs、普通 run 头 `source` 的 `triggeredBy`、子循环 run 头 `source` 的 `parentRunId` / `parentToolCallId`。envelope 上本来留给它的 [`correlation`](../../../packages/core/src/observability/types.ts#symbol=ObservationEnvelope)(`traceId` / `spanId` / `parentSpanId` / `causationId` / `links`)一直是空对象。读的一侧只能逐处认,以后接 OpenTelemetry 要从几处拼父子关系(§1)。

**最终形态。** run 里的每条记录,`correlation.traceId` 是它的 runId。span 记录带自己的 `spanId` 和父 span 的 `parentSpanId`,id 全从现有的分层 id 推出,不另造(§2)。事件记录的 `spanId` 是它发生时所在的那个 span,和 OTel 日志记录同一口径。记录级的「由谁引起」只写进 `correlation.links`,形状改成 OTel 的 link `{ traceId, spanId? }`,不再要 `recordId`(§3)。run 级的「由谁引起」仍以 run 头 `source` 为准,观测线程照着它给 `run.accepted` 补 links。以后接 OTel 是在观测线程里加导出口,逐条映射;探针和节点不用改。

**Non-Goals(已决,不做)。**
- 不做 OTel 导出、OTLP、`gen_ai.*` 属性映射(2026-12-07 定的先不接,GenAI 约定还在改名)。本条只让记录的形状可以直接映射过去。
- 不碰「哪条消息」这类数据身份:`session.send` / `inbox.accepted` 的 `ref` 与 `recordId`、`schedule.delivered` 的 `recordId`、收件 run 头的 `reservationId` / `recordIds`。它们回答的是「是哪一条」,不是 span 树上的边。
- 不改 run 头 `source` 的字段:run 级的由谁引起仍在那里,`listRuns` 与面板的子 agent 树照旧读它。
- 不改记录名、不改 scope、不迁旧数据(旧记录的 `correlation` 本来就是空的)。
- 决定点的 `startedRunId`(这次判断**开出了**哪个 run)留在 attrs:它是往后指的,被开出的那个 run 自己的 run 头已经指回来。

**待拍板。**
1. **span 的 id 由谁算。** 推荐:span 的 owner descriptor 在投影里声明 `spanId` / `parentSpanId`。这与「descriptor 与语义 owner 共址」的规矩一致。代价是每条 span 记录在主线程上多一两次字符串拼接,和投影本来就做的同量级。另一个选择是观测线程按记录名查一张表,主线程一点不多算,但每加一种 span 都要改观测里这张中央表。traceId、以及没声明 span 的事件,都由观测线程按 scope 的通用规则补,不按记录名分支(§2)。**这一条更正我 12-08 对话里说的「主线程一点成本都不多」**:按推荐做,会多这几次拼接。
2. **`correlation.links` 改形状,并成为记录级「由谁引起」的唯一位置。** 公开类型里的 `links` 从 `ObservationRef`(`{ runtimeId, recordId }`)改成 `{ traceId: string; spanId?: string }`。`causationId` 删掉:谁都填不了,links 已经覆盖它。`ObservationRef` 没有别的用处,一并删掉。决定点与 `agent.resource.changed` 的 `triggeredBy`、工具调用指向,从 attrs 挪进 links,不双写。推荐这样改;旧数据里这几个字段本来就是空的,没有迁移成本(§3、§4)。
3. **派生的 run 与子循环算不算同一个 trace。** 推荐:每个 run 自己一个 trace,`run.accepted` 用 link 指回触发者。理由有三:每个 run 本来就是一本独立的账;后台子 agent 可能比父 run 活得久;OTel 对异步派生的工作,建议的就是新 trace 加 link。另一个选择是作为父 trace 里的子 span,好处是一棵树看到底,代价是父 run 封口之后子 run 的记录要回填到已封口的那本账里,和现在的账本模型冲突(§3)。

**验收判据。** 详见 §6。主条可以机器判定:跑一个带工具调用、子 agent、手动压缩、热部署、记忆提取的脚本会话,账本里满足下面三条。
1. 每条带 `scope.runId` 的记录,`correlation.traceId` 都等于 runId。
2. 每个 `span_start` 都有 `spanId`,配对的 `span_end` 的 `spanId` 相同。每个 `parentSpanId` 都指向同一 trace 里出现过的 span;run 本身那个 span 没有 parent。
3. 派生 run、子 agent、提取 / 整理的 `run.accepted` 都带一条指回触发者的 link。

此外,typecheck、全仓测试、docs-lint、API 快照、分发门的退出码都是 0。

## 1. 现状

| 哪一处 | 存了什么 | 谁读 |
|---|---|---|
| envelope `correlation` | 字段都有,值恒为 `{}`(Sequencer 与观测线程造 envelope 时写死);`links` 要 `recordId`,而 recordId 只有观测线程里的 [`ObservationSequencer`](../../../packages/core/src/observability/sequencer.ts#symbol=ObservationSequencer) 才分配 | 没人 |
| 记录的 `scope` | `runId` / `turnId` / `toolCallId` / `activityId` …:这条记录属于谁 | 面板配对 span、按 run 取记录 |
| 决定点的 attrs | [`projectDecision`](../../../packages/core/src/observability/decision.ts#symbol=projectDecision) 把 `links.toolCallId` / `triggeredBy` / `startedRunId` 写进 attributes 的保留键 | 面板活动列表(`triggeredBy` / `startedRunId`) |
| `agent.resource.changed` 的 attrs | 后台任务是哪次工具调用起的:`toolCallId` / `triggeredBy`(2026-12-02) | 没人 |
| 普通 run 头 [`RunSource`](../../../packages/core/src/admission/types.ts#symbol=RunSource) | `triggeredBy`(热部署由哪个 run 登记)、`trigger` | 面板 run 头 |
| 子循环 run 头 [`SubloopRunSource`](../../../packages/core/src/observability/types.ts#symbol=SubloopRunSource) | `parentRunId` / `parentToolCallId` / `backgroundId` | 面板子 agent 树 |

span 现在各用各的字段来认:`reply.execute` 靠 attrs 的 `replyId`;`turn.execute` 靠 scope 的 `turnId`;`attempt.execute` 靠 `turnId` 加 attrs 的 `attempt`;`tool.execute` 靠 `turnId` 加 `toolCallId`。面板按记录名、先后顺序和这些字段配对,从不读 `correlation`。

## 2. span 树

id 全部从 [`replyIdOf`](../../../packages/core/src/loop/ids.ts#symbol=replyIdOf) / [`turnIdOf`](../../../packages/core/src/loop/ids.ts#symbol=turnIdOf) 这一套分层 id 推出(`replyId = runId/k`,`turnId = replyId#n`),新增的拼法也放进 `loop/ids.ts`,与它们同一处定义:

| span(记录名) | `spanId` | `parentSpanId` |
|---|---|---|
| run 本身(`run.accepted` / `run.started` / `run.closed` 这几条边界) | runId | 无 |
| `reply.execute` | replyId | runId |
| `turn.execute` | turnId | replyId |
| `attempt.execute` | `${turnId}@${attempt}` | turnId |
| `model.generate` | `${turnId}@${attempt}/gen` | 那次 attempt |
| `tool.execute` | `${turnId}:${toolCallId}` | turnId |
| `permission.wait` | `${tool 的 spanId}/permission:${permissionId}` | 那次工具调用 |
| `context.compact` | `${turnId 或 runId}/compact:${seq}`(seq 取压缩事实已带的序号;没有就补一个按 run 递增的) | 所在 turn,不在 turn 里就是 run |

- `tool.execute` 的 id 带上 `turnId`,因为循环没有保证 toolCallId 在一个 run 里不重复(`packages/core/test/permission.test.ts` 里同一段脚本就两次用到 `c1`)。
- `model.generate` 开始的那条事实今天不带 attempt(`generation_started` 是空的),要补上 `attempt`,它才挂得到 attempt 下。
- **事件记录**(`event` 与 `snapshot`):descriptor 可以声明它所在的 span;没声明的,由观测线程按 scope 补,取最具体的那一层:有 `turnId` 和 `toolCallId` 就是那次工具调用的 span,只有 `turnId` 就是那个 turn,只有 `runId` 就是 run。这是一条通用规则,不按记录名分支。
- **run 之外的活动**(没有 runId 的记录):没有 trace,也没有 span。「由谁引起」只在 links 里。

## 3. link:「由谁引起」

形状改成 OTel 的 link:`{ traceId: string; spanId?: string }`。`traceId` 是 runId,`spanId` 用 §2 的拼法。主线程在节点上就填得出,不需要 recordId。

| 谁 | link 指向 | 谁来填 |
|---|---|---|
| 热部署 / 手动压缩开出的 run 的 `run.accepted` | run 头 `source.triggeredBy` 那个 run(宿主直接下的命令没有) | 观测线程,照 run 头 |
| 子 agent run 的 `run.accepted` | 父 run,`spanId` 是派出它的那次工具调用 | 派出子 agent 的地方:它知道父的 turnId 与 toolCallId |
| 提取 / 整理 run 的 `run.accepted` | `parentRunId` 那个 run | 观测线程,照 run 头 |
| 决定点(run 之外的,如提取 / 整理的门) | `Decision.links.triggeredBy` 那个 run | `projectDecision` |
| `agent.resource.changed`(后台任务) | 起它的那次工具调用:`{ traceId: runId, spanId: tool span }`,知道 turnId 时才带 `spanId` | agent 的投影 |

决定点的 `links.toolCallId` 不再进 attrs。它说的是「这条决定属于哪次工具调用」,那是 span 树上的位置:scope 里本来就有 `toolCallId`,由 §2 的事件规则放到那次工具调用的 span 下。

## 4. 公开类型与内部接口的改动

- `ObservationEnvelope.correlation`:`links` 改成 `readonly Readonly<{ traceId: string; spanId?: string }>[]`;删掉 `causationId`。`traceId` / `spanId` / `parentSpanId` 的含义按 §2 写进 JSDoc。删掉 `ObservationRef`。API 快照随之重录。
- 投影(`ObservationFactProjection`,内部)加可选的 `correlation: { spanId?, parentSpanId?, links? }`。Sequencer 验形并补 `traceId`,事件的 span 也由它补。`identity.ts` 的键白名单与 link 的验形随之改。
- `Decision` 不变;[`projectDecision`](../../../packages/core/src/observability/decision.ts#symbol=projectDecision) 把 `triggeredBy` 写进 links,`toolCallId` 不再写进 attributes,`startedRunId` 照旧。
- 循环的 `generation_started` 事实加 `attempt`。
- 面板:活动列表的「由哪个 run 触发」改读 `correlation.links`;子 agent 树照旧读 run 头。

## 5. 主线程上多出来的成本

每条 span 记录在投影时多一两次字符串拼接(§2 的 id),决定点与资源变更多组一个 link 对象。不加 await,不加序列化,不为它多查任何状态:用的都是节点上本来就有的 id。traceId 与事件的 span 在观测线程里补。

## 6. 验收

1. **span 树不变量**(新测试,脚本会话:工具调用 + 权限等待 + 子 agent + 手动压缩 + 热部署 + 记忆提取):
   - 每条带 runId 的记录 `traceId === runId`;
   - 每个 `span_start` 有 `spanId`,对应的 `span_end` 同一个 `spanId`;
   - 每个 `parentSpanId` 都是同一 trace 里出现过的某个 `spanId`,只有 run 本身没有 parent;
   - 事件记录的 `spanId` 都指向同一 trace 里出现过的 span。
2. **link**:热部署 run、子 agent run、提取 run 的 `run.accepted` 各有一条 link,`traceId` 是触发者的 runId;子 agent 的那条 `spanId` 等于父 run 里那次 `tool.execute` 的 `spanId`。
3. **不双写**:决定点记录的 attributes 里不再出现 `triggeredBy`、`toolCallId`;`agent.resource.changed` 的 attributes 里不再出现 `triggeredBy`、`toolCallId`。
4. **反证**:把某一种 span 的 `parentSpanId` 去掉,第 1 条变红。
5. **门禁**:typecheck、全仓 `bun test`、`bun scripts/docs-lint.ts`、文档测试、API 快照、分发门的退出码都是 0;面板测试全绿。

## 7. 涉及的文件

- core:`observability/types.ts`、`observability/fact-sink.ts`、`observability/sequencer.ts`、`observability/identity.ts`、`observability/decision.ts`、`observability/thread-host.ts`(run 边界的 link)、`loop/ids.ts`、`loop/observe.ts`、`compaction/observe.ts`、`agent-observe.ts`、`agent.ts`(子 agent 派出时的 link)。
- base:`observe/page.html`(活动链接改读 `correlation.links`)。
- 测试:新增 span 树不变量测试;决定点、因果测试里断言 attrs 的地方随之改。
- 文档:[观测](../../design/observability.md) §2 envelope 的「挂在哪」一行与 §7 因果那段;白盒化 §6 注明以本条为准。
