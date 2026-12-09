# 「由谁引起」只放一个家：envelope 的 `correlation` 按 trace / span / link 填上

> 状态:implemented · 提出 2026-12-08 · 拍板 2026-12-08(用户「按推荐」:三条待拍板都按推荐) · 实现中发现的缺口 2026-12-09 拍板(用户「按推荐」,§8) · 落地 2026-12-09 · 来源:用户 2026-12-08 问「我们插探针的做法从架构上合不合理」,对我的建议「由谁引起只放一个家」回「可以按照你的来做」。<br>
> 与 [观测白盒化](../proposed/2026-11-03-observation-white-box.md) 的关系:那份 §6 本来就定了「`correlation.links` 统一写由谁引起的那一条边,读面据此画因果图」;实现时因为 link 要的 `recordId` 主线程拿不到,改成了把链接写进 attrs 和 run 头(§1)。本条回到那份的本意,换一种主线程填得出的 link 形状。

## 导读

**给谁看。** 想知道 `correlation` 每个字段怎么填、为什么这样填的人,与改观测的 agent。假设已读 [观测](../../design/observability.md) §2–§7、[决定点交同一种 Decision](../implemented/2026-11-30-decision-points-one-record.md) 与白盒化 §6。

**解决什么。** 「这条记录挂在哪个 span 下、它是谁引起的」落地前散在五处:记录的 scope、决定点投影进 attrs 的 `triggeredBy` / `toolCallId`、`agent.resource.changed` 的 attrs、普通 run 头 `source` 的 `triggeredBy`、子循环 run 头 `source` 的 `parentRunId` / `parentToolCallId`。envelope 上本来留给它的 [`correlation`](../../../packages/core/src/observability/types.ts#symbol=ObservationEnvelope)(`traceId` / `spanId` / `parentSpanId` / `causationId` / `links`)一直是空对象。读的一侧只能逐处认,以后接 OpenTelemetry 要从几处拼父子关系(§1)。

**最终形态(已落地;与提案的出入见 §8)。** run 里的每条记录,`correlation.traceId` 是它的 runId。span 记录带自己的 `spanId` 和父 span 的 `parentSpanId`,id 全从现有的分层 id 推出,不另造(§2)。事件记录的 `spanId` 是它发生时所在的那个 span,和 OTel 日志记录同一口径。记录级的「由谁引起」只写进 `correlation.links`,形状改成 OTel 的 link `{ traceId, spanId? }`,不再要 `recordId`(§3)。run 级的「由谁引起」仍以 run 头 `source` 为准,观测线程照着它给 `run.accepted` 补 links。以后接 OTel 是在观测线程里加导出口,逐条映射;探针和节点不用改。

**Non-Goals(已决,不做)。**
- 不做 OTel 导出、OTLP、`gen_ai.*` 属性映射(2026-12-07 定的先不接,GenAI 约定还在改名)。本条只让记录的形状可以直接映射过去。
- 不碰「哪条消息」这类数据身份:`session.send` / `inbox.accepted` 的 `ref` 与 `recordId`、`schedule.delivered` 的 `recordId`、收件 run 头的 `reservationId` / `recordIds`。它们回答的是「是哪一条」,不是 span 树上的边。
- 不改 run 头 `source` 的字段:run 级的由谁引起仍在那里,`listRuns` 与面板的子 agent 树照旧读它。
- 不改记录名、不改 scope、不迁旧数据(旧记录的 `correlation` 本来就是空的)。
- 决定点的 `startedRunId`(这次判断**开出了**哪个 run)留在 attrs:它是往后指的,被开出的那个 run 自己的 run 头已经指回来。

**已拍板(2026-12-08,用户「按推荐」,三条都按推荐落地)。**
1. **span 的 id 由谁算。** 推荐:span 的 owner descriptor 在投影里声明 `spanId` / `parentSpanId`。这与「descriptor 与语义 owner 共址」的规矩一致。代价是每条 span 记录在主线程上多一两次字符串拼接,和投影本来就做的同量级。另一个选择是观测线程按记录名查一张表,主线程一点不多算,但每加一种 span 都要改观测里这张中央表。traceId、以及没声明 span 的事件,都由观测线程按 scope 的通用规则补,不按记录名分支(§2)。**这一条更正我 12-08 对话里说的「主线程一点成本都不多」**:按推荐做,会多这几次拼接。
2. **`correlation.links` 改形状,并成为记录级「由谁引起」的唯一位置。** 公开类型里的 `links` 从 `ObservationRef`(`{ runtimeId, recordId }`)改成 `{ traceId: string; spanId?: string }`。`causationId` 删掉:谁都填不了,links 已经覆盖它。`ObservationRef` 没有别的用处,一并删掉。决定点与 `agent.resource.changed` 的 `triggeredBy`、工具调用指向,从 attrs 挪进 links,不双写。推荐这样改;旧数据里这几个字段本来就是空的,没有迁移成本(§3、§4)。
3. **派生的 run 与子循环算不算同一个 trace。** 推荐:每个 run 自己一个 trace,`run.accepted` 用 link 指回触发者。理由有三:每个 run 本来就是一本独立的账;后台子 agent 可能比父 run 活得久;OTel 对异步派生的工作,建议的就是新 trace 加 link。另一个选择是作为父 trace 里的子 span,好处是一棵树看到底,代价是父 run 封口之后子 run 的记录要回填到已封口的那本账里,和现在的账本模型冲突(§3)。

**实现中补拍的三条(2026-12-09,用户「按推荐」)。** 执行前被拦下的工具调用没有 `tool.execute`,§2 的事件规则会把它们的记录挂到不存在的 span 上。处理办法、多出来的两处公开类型,见 §8。

**验收判据。** 详见 §6。主条可以机器判定:跑一个带工具调用、子 agent、手动压缩、热部署、记忆提取的脚本会话,账本里满足下面三条。
1. 每条带 `scope.runId` 的记录,`correlation.traceId` 都等于 runId。
2. 每个 `span_start` 都有 `spanId`,配对的 `span_end` 的 `spanId` 相同。每个 `parentSpanId` 都指向同一 trace 里出现过的 span;run 本身那个 span 没有 parent。
3. 派生 run、子 agent、提取 / 整理的 `run.accepted` 都带一条指回触发者的 link。

此外,typecheck、全仓测试、docs-lint、API 快照、分发门的退出码都是 0。

## 1. 落地前的现状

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
| `model.generate` | `${父 spanId}/gen` | 那次 attempt;Agent 补发、还没开过 attempt 的挂在开着的 turn 下,turn 也没开就是 run(§8) |
| `tool.execute` | `${turnId}:${toolCallId}` | turnId |
| `permission.wait` | `${tool 的 spanId}/permission`(§8) | 所在 turn(§8) |
| `context.compact` | `${turnId 或 runId}/compact:${startedAt}`(§8) | 所在 turn,不在 turn 里就是 run |

拼出来超过身份上限(128 字节)的 id 收成前缀加摘要([`boundedSpanId`](../../../packages/core/src/loop/ids.ts#symbol=boundedSpanId),§8)。

- `tool.execute` 的 id 带上 `turnId`,因为循环没有保证 toolCallId 在一个 run 里不重复(`packages/core/test/permission.test.ts` 里同一段脚本就两次用到 `c1`)。
- `model.generate` 开始的那条事实今天不带 attempt(`generation_started` 是空的),要补上 `attempt`,它才挂得到 attempt 下。
- **事件记录**(`event` 与 `snapshot`):descriptor 可以声明它所在的 span;没声明的,由观测线程按 scope 补,取最具体的那一层:有 `turnId` 和 `toolCallId`、且那次调用**真开始执行了**(它的 `tool.execute` 已经开过)就是那次工具调用的 span,否则是那个 turn;只有 `turnId` 就是那个 turn,只有 `runId` 就是 run([`enclosingSpanIdOf`](../../../packages/core/src/loop/ids.ts#symbol=enclosingSpanIdOf))。这是一条通用规则,不按记录名分支。「开过没有」只有观测线程知道,它按 trace 记下开过的 span(§8)。
- **run 之外的活动**(没有 runId 的记录):没有 trace,也没有 span。「由谁引起」只在 links 里。

## 3. link:「由谁引起」

形状改成 OTel 的 link:`{ traceId: string; spanId?: string }`。`traceId` 是 runId,`spanId` 用 §2 的拼法。主线程在节点上就填得出,不需要 recordId。

| 谁 | link 指向 | 谁来填 |
|---|---|---|
| 热部署 / 手动压缩开出的 run 的 `run.accepted` | run 头 `source.triggeredBy` 那个 run(宿主直接下的命令没有) | 观测线程,照 run 头 |
| 子 agent run 的 `run.accepted` | 父 run,`spanId` 是派出它的那次工具调用 | 派出子 agent 的地方:它知道父的 turnId 与 toolCallId |
| 提取 / 整理 run 的 `run.accepted` | `parentRunId` 那个 run | 观测线程,照 run 头 |
| 决定点(run 之外的,如提取 / 整理的门) | `Decision.links.triggeredBy` 那个 run | `projectDecision` |
| `agent.resource.changed`(后台任务) | 起它的那次工具调用:`{ traceId: runId, spanId: tool span }`,知道 turnId 时才带 `spanId`(起任务的工具在 [`ToolCallRef`](../../../packages/core/src/messages.ts#symbol=ToolCallRef) 里带上 `turnId`,§8) | agent 的投影 |

决定点的 `links.toolCallId` 不再进 attrs。它说的是「这条决定属于哪次工具调用」,那是 span 树上的位置:scope 里本来就有 `toolCallId`,由 §2 的事件规则放到那次工具调用的 span 下。

## 4. 公开类型与内部接口的改动

- `ObservationEnvelope.correlation`:`links` 改成 `readonly Readonly<{ traceId: string; spanId?: string }>[]`;删掉 `causationId`。`traceId` / `spanId` / `parentSpanId` 的含义按 §2 写进 JSDoc。删掉 `ObservationRef`。API 快照随之重录。
- 投影(`ObservationFactProjection`,内部)加可选的 `correlation: { spanId?, parentSpanId?, links? }`。Sequencer 验形并补 `traceId`,事件的 span 也由它补。`identity.ts` 的键白名单与 link 的验形随之改。
- `Decision` 不变;[`projectDecision`](../../../packages/core/src/observability/decision.ts#symbol=projectDecision) 把 `triggeredBy` 写进 links,`toolCallId` 不再写进 attributes,`startedRunId` 照旧。
- 循环的 `generation_started` 事实加 `attempt`。
- 面板:活动列表的「由哪个 run 触发」改读 `correlation.links`;子 agent 树照旧读 run 头。
- 实现时多出来的两处公开类型(2026-12-09 拍板,§8):[`RunObservationTimelineItem`](../../../packages/core/src/observability/types.ts#symbol=RunObservationTimelineItem) 加可选的 `scope` 与 `correlation`;[`ToolCallRef`](../../../packages/core/src/messages.ts#symbol=ToolCallRef) 加可选的 `turnId`。

## 5. 主线程上多出来的成本

每条 span 记录在投影时多一两次字符串拼接(§2 的 id),决定点与资源变更多组一个 link 对象。不加 await,不加序列化,不为它多查任何状态:用的都是节点上本来就有的 id。traceId 与事件的 span 在观测线程里补;「哪些 span 开过」也只在观测线程里记(§8)。超长 id 的摘要只在 id 超过 128 字节时才算。

## 6. 验收

判据在 [`spanTreeViolations`](../../../packages/core/test/fixtures/span-tree.ts#symbol=spanTreeViolations),场景在 `packages/core/test/observability-correlation.test.ts`,每个场景读回这个会话里的全部 run、逐本账验。

1. **span 树不变量**(脚本会话:工具调用 + 权限等待 + 子 agent + 手动压缩 + 热部署 + 记忆提取):
   - 每条带 runId 的记录 `traceId === runId`;
   - 每个 `span_start` 有 `spanId`,对应的 `span_end` 同一个 `spanId`;
   - 每个 `parentSpanId` 都是同一 trace 里出现过的某个 `spanId`,只有 run 本身没有 parent;
   - 事件记录的 `spanId` 都指向同一 trace 里出现过的 span。
2. **link**:热部署 run、子 agent run、提取 run 的 `run.accepted` 各有一条 link,`traceId` 是触发者的 runId;子 agent 的那条 `spanId` 等于父 run 里那次 `tool.execute` 的 `spanId`。
3. **不双写**:决定点记录的 attributes 里不再出现 `triggeredBy`、`toolCallId`;`agent.resource.changed` 的 attributes 里不再出现 `triggeredBy`、`toolCallId`。
4. **反证**:把某一种 span 的 `parentSpanId` 去掉,第 1 条变红。2026-12-09 实测两种:去掉 `tool.execute` 的 parent,工具调用与子 agent 两个场景红(报「`tool.execute` 没有 parentSpanId」);让被拦的调用照旧挂到工具 span 下(关掉 §8 的「开过没有」),工具调用场景红(报那两条决定「所在的 span 不在这个 trace 里」)。测试里另留一份不改代码的反证:把读回的记录改坏一条,判据必须报出来([工具调用场景](../../../packages/core/test/observability-correlation.test.ts#test=工具调用批准的那次-permissionwait-挂在-turn-下toolexecute-在它之后开找不到的工具与人拒绝的调用没有工具-span它们的决定落在所在的-turn))。
5. **门禁**:typecheck、全仓 `bun test`、`bun scripts/docs-lint.ts`、文档测试、API 快照、分发门的退出码都是 0;面板测试全绿。

## 7. 涉及的文件

- core:`observability/types.ts`、`observability/fact-sink.ts`、`observability/sequencer.ts`(补 traceId 与事件的 span、按 trace 记开过的 span)、`observability/identity.ts`、`observability/decision.ts`、`observability/thread-host.ts`(run 边界的 link)、`observability/runtime.ts` 与 `observability/worker-protocol.ts`(子循环受理时带 link)、`observability/render.ts`(时间线条目带 scope 与 correlation)、`loop/ids.ts`、`loop/observe.ts`、`loop/run-turn.ts`(生成事实带 attempt)、`compaction/observe.ts` 与 `compaction/pipeline.ts`(压缩事实带 `startedAt`)、`agent-observe.ts`、`agent.ts`(子 agent 派出时的 link)、`subagent/tool.ts`、`messages.ts` 与 `message-shape.ts`(`ToolCallRef.turnId`)。
- tools:`bash.ts`(后台作业的 `startedBy` 带 turnId)。
- base:`observe/page.html`(活动链接改读 `correlation.links`;决定点所属的工具调用改读 scope)。
- 测试:新增 span 树不变量测试;决定点、因果、`startedBy` 测试里断言 attrs 与形状的地方随之改。
- 文档:[观测](../../design/observability.md) §2 envelope 的「挂在哪」一行与 §7 因果那段;白盒化 §6 注明以本条为准。

## 8. 实现与提案的出入

实现时照 §2–§4 做,下面几处与提案写的不一样。前三条是实现细节,后三条是实现中发现的缺口,2026-12-09 报给用户、按推荐拍板。

1. **`permission.wait` 的 id 不带 permissionId。** 提案写的是 `${tool 的 spanId}/permission:${permissionId}`。permissionId 是 36 字节的 UUID,拼上去离身份上限太近;一次工具调用至多问一次人,不带也不撞。落地为 `${tool 的 spanId}/permission`。
2. **超长 id 收成摘要。** 身份字段每个上限 128 字节(`OBSERVATION_IDENTITY_LIMITS.maxIdentifierBytes`),超了整条记录变 gap。runId 加几层拼接可能越线(长 toolCallId 尤其),所以拼出来的 id 超过 128 字节时,保留前 80 字节、接 `~` 与 FNV-1a 64 位摘要([`boundedSpanId`](../../../packages/core/src/loop/ids.ts#symbol=boundedSpanId))。同一个输入永远收成同一个 id,开头与结尾两条照样配得上。
3. **`context.compact` 的 id 用压缩开始的时刻。** 提案写的是压缩事实带的序号,但压缩事实没有序号。落地为 `startedAt`(压缩流水线开始时记的毫秒时刻,开头与结尾两条事实都带);同一个 turn 里同一毫秒开两次压缩才会撞。
4. **执行前被拦下的工具调用(缺口)。** §2 的事件规则默认「有 toolCallId 就有那次调用的 span」,但 `tool.execute` 要几道门都过了才开:找不到工具、参数不对、hook 拦下、授权被拒、一直没启动的调用没有这个 span,它们的决定点记录会挂到不存在的 span 上,等人审批的 `permission.wait` 也一样(它发生在执行之前)。拍板(2026-12-09,「按推荐」):
   - 观测线程按 trace 记下开过的 span(`run.closed` 落下就清);落在工具调用上的记录,只有那次调用真开始执行之后才挂到它的 span 下,否则挂到所在的 turn。只在观测线程里记,主线程不多算。
   - `permission.wait` 的父 span 改成所在的 turn。
5. **Agent 补发的 `model.generate`。** run 没来得及自己关层就抛了时,Agent 在收尾节点补发缺的那几拍,补的生成可能没有 attempt(还没开过),甚至没有 turn,按提案的拼法挂不上。落地:生成 span 的 id 统一成「父 span 的 id 接 `/gen`」,父是那次 attempt,没开过 attempt 是开着的 turn,turn 也没开是 run([测试](../../../packages/core/test/observability-correlation.test.ts#test=agent-补发的生成-span没开过-attempt-时挂在开着的-turn-下turn-也没开就挂在-run-下span-树照样成立))。
6. **多出来的两处公开类型(拍板 2026-12-09)。**
   - [`RunObservationTimelineItem`](../../../packages/core/src/observability/types.ts#symbol=RunObservationTimelineItem) 加可选的 `scope`(`turnId` / `toolCallId` / `activityId` / `permissionId`)与 `correlation`:决定点所属的工具调用不再在 attributes 里,面板要从时间线条目上读到它。
   - [`ToolCallRef`](../../../packages/core/src/messages.ts#symbol=ToolCallRef) 加可选的 `turnId`:没有它拼不出那次 `tool.execute` 的 span id,后台任务的 link 只能指到 run。这推翻了 [2026-11-17 的决定](2026-11-17-tool-run-ref.md)「`turnId` 不进 `ToolCallRef`」(那条的理由是 `toolCallId` 在一个 run 里已经定位得到那次调用,而循环并不保证它不重复,见 §2)。子 agent 的后台派出与 bash 的后台作业填上;`SubagentDeps.runBackground` 随之不再单独传 turnId(内部接口)。环境消息的形状校验接受它,给了就得是字符串。
