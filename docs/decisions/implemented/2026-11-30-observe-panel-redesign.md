# 观测面板重做：session → run → 瀑布图，换掉 9 月那一版

> 状态:implemented · 提出 2026-11-30（交接说明与原型源码在 `docs/review/observe-panel-2026-11-30/`，未纳入维护）· 拍板 2026-11-30（用户：推翻 9 月三条「这些我都可以同意」；配色「现在的颜色是 ok 的，比之前的要好很多。原来的设计系统说明很不行，我觉得可以干掉过去的观测页面」；异常合计「后续是进入数据库，进入接口，接入方应该是可以决策的！不应该我们现在查询慢，就去否决」；header 的 id「agentid 可以是产品 id，同时会话 id 每次启动不能变，那么 agentInstanceId 可以按照现在的来做」）· 落地 `packages/base/src/observe/`（`page.html`、`server.ts`、`sessions.ts`、`digest.ts`、`lexicon.ts`）· 推翻 2026-09-07 / 08 几轮面板评审的三条结论（当时只写在 `observe-serve.test.ts` 的断言与注释里，没有决策记录）

**给谁看**：改观测面板的人。假设已读 [可观测性](../../design/observability.md) §6（读面）与 [Run Loop 的四层](../../design/run-loop-layers.md)。

**一句话**：面板从「左边 run 列表、中间时间线、右边事件详情」的一页，换成三级——session 列表 → 一段 session（run / 活动 / 健康三个分页）→ run 详情（全宽、拉平的瀑布图，点一行就在这一行下面展开）；配色由面板自带，不再引设计系统的 token。

## 现状（拍板前）

- 一页三栏：左边是**跨 session 合并**的 run 列表（`/api/runs`），中间是按四层缩进、每层一条导轨、可折叠的时间线，右边是选中那一行的详情；run 之外的记录是跨 session 合并的一栏（`/api/activity`）。
- 颜色只来自 `vendor/echo-tokens` 的 token，页面门禁不许写裸色值；另一道门规定紫色只表示交互态、正常状态不用成功色、色块只给失败与警告。
- 9 月几轮评审定下的版面写成了测试里的结构标记（`renderEventDetail`、`class: "rail"`、「不许有行内展开」等），没有一条决策记录说明为什么。

## 决定

1. **三级结构**。session 列表 → session（run / 活动 / 健康）→ run 详情。不做跨 session 的 run 列表与全局活动页：页面不再用它们，`/api/runs`（列表）、`/api/activity` 与 `SessionObservationReaders` 里对应的两个合并方法一起删掉。
2. **用词**。界面上 session 就叫 session（会话），不另起「Agent 实例」；session 页里列 run 的那个分页叫 run。`CONTEXT.md` 里 session 是「某个 agent 的一次运行实例」，再造一个词等于同一个概念两个名字。
3. **推翻 9 月的三条**：
   - **详情就地展开**（2026-09-07 第三轮评审把它挪去了右栏，理由是行内展开会把后面的行推走）。现在点一行，详情在这一行正下方展开，同一时间只开一条；
   - **状态用胶囊，正常状态也上色**（2026-09-07 定的是正常状态不用成功色、色块只给失败与警告）。「已完成」是绿色胶囊；
   - **瀑布图拉平**（2026-09-08 定的是每层一条导轨、轮是分组头、可折叠）。现在每一步一行，不折叠、不嵌套，工具行比模型行缩进一格，轮号只写在每轮第一行，轮与轮之间一条细线。
4. **配色与字体**。面板在 `page.html` 里自带一组变量（冷调浅灰底、白色面板；交互色只有蓝；类型色模型紫、工具青绿；状态色绿 / 琥珀 / 红；等待用灰色斜纹），不再注入 `vendor/echo-tokens`。字体用系统字体栈。零外部资源照旧：不引字体、脚本、样式表。
5. **异常的定义只有一处**：[`digestRun`](../../../packages/base/src/observe/digest.ts#symbol=digestRun)。四类各算一处——模型重试（`model.retry.scheduled`）、工具出错（`tool.execute` 的 `isError`）、工具被拦（`tool.rejected` 与 `tool.call.dropped`）、记录缺口（`observation.gap`）。session 列表的合计、run 列表的计数、run 详情的异常栏都读它。（2026-11-30 同日改成三类：决定点按结局判——拒绝、重试、放弃、降级——并按点分组，另两类是工具出错与记录缺口，见 [决定点交同一种 Decision](2026-11-30-decision-points-one-record.md)。）
6. **session 列表显示整段 session 的异常合计**，代价是第一次打开要把每段 session 的每条 run 读一遍。已封口的 run 摘要按 runId 缓存，之后只重算没封口的。查询代价不是砍展示需求的理由：观测以后进数据库、走接口，由接入方权衡。
7. **header 里的 id 不改**。`agentId` 是产品 id；`agentInstanceId` 照现在每次启动生成；同一段 session 续跑时 `sessionId` 不变，面板上「session id」就是它。
8. **推算的东西写明是推算**：同时在跑的工具（同一轮里起止时间重叠）、可能是重试（同名工具、上一次出错）及参数对比、相比上一次送模新增的消息（视图不是只增时说对比不了）、模型调用的时间拆分（由流式增量的时刻推出，只有 content 档有）。

## DO / DON'T

- DO：界面上新出现的词登记进 [`lexicon.ts`](../../../packages/base/src/observe/lexicon.ts#symbol=lexicon)，页面只从术语表取。
- DO：没封口的 run 说「未收尾」，另注最后一条记录的时刻。
- DO：正文被截断、原文已被清扫、`usage` 没上报，各在对应位置说清，不让人以为是全量或是 0。
- DON'T：说「运行中」——观测不判断进程死活（[可观测性](../../design/observability.md) Non-Goals）。
- DON'T：健康页暗示「观测没有丢数据」；它只能说明读面读得到什么。
- DON'T：从网络加载任何东西（字体、脚本、样式表）。

## Non-Goals

- 不改 core 的观测写入、记录形状、公开读面。
- 交接说明 §10 列的、还没设计画面的状态只做兜底：一个 run 里有多条回应时每条回应一条分隔行；瀑布图不认识的记录显示成通用行（名字来自术语表，不丢）；加载中、空列表、接口报错各一句话。
- 「改参数再试」不进账本，只在界面上推算。
- 不再 vendor 设计系统的产物：`packages/base/vendor/echo-tokens` 只有旧面板在用，随这次删掉，包里不再带 `vendor`（2026-11-30 用户：「没人用了可以删了」）。

## 没有验证的

- 只用脚本化 provider 跑出来的 run 在无头 Chrome 里截图看过；真实模型跑出来的长 run（几十轮、上百次工具调用）在这个版面上读起来怎样，没看过。
- session 很多、run 很多时，第一次打开 session 列表要多久，没测。

## 验收

- session 列表每段一行、最近的在上，`--session` 只列那一段：[session 列表](../../../packages/base/test/observe-serve.test.ts#test=apisessions每段-session-一行产品agentworkspacemain计数最近一条-run最近的在上--session-只列那一段)
- 异常只有一处定义，列表合计、run 列表计数、摘要路由是同一份；已封口的摘要只算一次：[异常与摘要](../../../packages/base/test/observe-serve.test.ts#test=run-摘要与异常重试工具出错工具被拦各记-seqsession-列表的合计run-列表的计数apirunsiddigest-是同一份)
- run 按段列、收件在收件那一段的活动里：[跨 session](../../../packages/base/test/observe-serve.test.ts#test=跨-sessionrun-按段列apirunsid-不必知道在哪一段apihealth-每段一块收件与-ack-在收件那一段的活动里)
- 跨 session 的旧列表路由没了：[serve](../../../packages/base/test/observe-serve.test.ts#test=serve-出页面apisessionsapisessionsidrunsapirunsidapihealth-出-reader-的真数据跨-session-的旧列表路由没了未知-run-404能停)
- 配色只在 `:root` 定义、交互蓝只给交互态、文字色对比度 ≥ 4.5:1（两条都做过反证：加一条裸色值、一条非交互态用蓝，各自变红）：[配色规则](../../../packages/base/test/observe-serve.test.ts#test=配色规则可判2026-11-30裸色值只在-root交互蓝只给交互态文字色相对底色-451)
- 零外部资源：[页面自足](../../../packages/base/test/observe-serve.test.ts#test=页面自足术语表内联不引外部资源脚本样式表字体)
- 新词都在术语表里、推算项的说明以「推算：」开头：[术语表四字段](../../../packages/base/test/observe-serve.test.ts#test=术语表每条四字段齐全hint-不是同义反复)
- 版面的三条反转（就地展开、拉平、胶囊）：[版面](../../../packages/base/test/observe-serve.test.ts#test=版面2026-11-30-推翻-9-月三条详情就地展开同一时间一条瀑布图拉平不折叠状态是胶囊)——这一条只对页面里的结构标记，是纪律不是门；渲染结果靠无头 Chrome 截图看过
