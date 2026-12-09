# 观测面板按项目分组：项目 → 产品 · agent → session

> 状态:implemented · 提出 2026-12-08(用户看了真实跑出来的面板:「结合我们设计的 agent,会话去看,比如一个项目里面的 agent,会话列表来看呢我觉得这个面板设计好像不太合理」)· 拍板 2026-12-09(用户「按推荐」:三层结构、会话记 `createdBy`)<br>
> 与 [观测面板重做](2026-11-30-observe-panel-redesign.md) 的关系:那份定了 session → run → 瀑布图三级;本条只改最上面一级(session 列表换成项目与项目页)和会话页的头部,run 详情与瀑布图不动。

## 导读

**给谁看。** 改观测面板、改会话面的人。假设已读 [观测](../../design/observability.md) 的读面那几段与 [会话](../../design/sessions.md) §6。

**解决什么。** 一段 session 的身份由三维定:开在哪个目录、哪个产品开的、挂哪个 agent;还有一维是它是容器自己开的(main),还是被主会话用 `session_create` 派出来的。旧首页把所有 session 平铺成一张表,靠四个下拉框(产品、agent、目录、健康)筛。管道形态一次调用就是一段新 session,同一个项目跑几十次就是几十行;「这个项目里有哪些 agent、各在干什么」回答不了,派出的 session 也挂不回派它的那段。

**最终形态。**
- 首页是「项目」,按 session 开在哪个目录分组。每个项目一块,下面列它用到的「产品 · agent」:各几段、此刻在跑几段、最近一次的时间与结局、异常数。
- 项目页(`?project=<目录>`)按「产品 · agent」分组列 session。派出的 session 挂在派它的那段下面;每组缺省展开最近 5 段,更早的折起来。
- 会话页加面包屑「项目 › 产品 · agent › session」;派出的 session 有「派出它的 session」链接。
- 「健康」一列不再每行都显示,只有读不了的那一行标出来。

**Non-Goals(已决,不做)。**
- run 详情、瀑布图、活动列表不动(另两个分支在改)。
- 不加新的 HTTP 接口:分组在页面里用 `/api/sessions` 那一份做。
- 不迁移旧会话:2026-12-09 之前建的派出段没有 `createdBy`,在项目页里单独成组「派出的 session」,写明原因。
- 不按 agent 跨项目汇总:具名 agent 在别的项目里也用到时,各项目里各算各的。

**验收判据。**
- `/api/sessions` 每行带 `live`,并且:有进程持有锁的段为 true,收摊之后为 false;派出的段带 `brief.createdBy`,等于派它的那段的 id。
- `session_create` 建的段 meta 里有 `createdBy`,main 段没有;meta 里的 `createdBy` 不是合法会话 id 时读 meta 判红。
- 截图核对:首页按项目分组;项目页的派出段缩进在派它的那段下面、折叠起效;会话页面包屑与「派出它的 session」链接。
- typecheck、全仓测试、docs-lint、文档测试、API 快照的退出码都是 0。

## 决定

1. **会话记下是谁派的。** [`SessionInfo`](../../../packages/core/src/session/types.ts#symbol=SessionInfo) 加可选 `createdBy`。[`EchoSessions.create`](../../../packages/core/src/session/sessions.ts#symbol=EchoSessions.create) 在 `main: false` 且调用方自己有会话时,把调用方的 sessionId 写进去;main 段没有它。写之前与读 meta 时都验形:给了就必须是安全的会话 id,读到不合法的判红。
2. **「正在跑」看锁,不看账本。** 账本里没收尾的 run 只说明「没有终态记录」,进程可能早就没了(术语表里它叫「未收尾」)。面板服务端用 core 导出的 `inspectStateLock` 读每段会话目录里的 `.lock`:锁合法且持有者还在(心跳没过期,不是本机查无此号的 pid),就是正在跑。与会话面判「活着」是同一个判法。只读锁文件,不取锁。状态三种:正在跑 / 空闲 · 可续 / 已关闭。已关闭的缺省不列,有「显示已关闭的」开关。
3. **派出的段挂在派它的那段下面,哪怕它挂的 agent 不同。** 派出的段那一行写明「派出 · 产品 · agent」。派它的那段不在这一页(已关闭被隐藏、或在别的目录)时,它照自己的「产品 · agent」进组。
4. **四个筛选下拉框去掉。** 产品、agent、目录成了层级本身;健康只在读不了时标在那一行。搜索框照旧搜名字、id、目录、产品、agent。

## 涉及的文件

- core:`session/types.ts`(`createdBy`)、`session/service.ts`(写入与验形)、`session/sessions.ts`(`create` 写入)。
- base:`observe/sessions.ts`(`SessionBrief.createdBy`、行上的 `live`)、`observe/lexicon.ts`(`pages.projects` / `pages.project`、`sessionStatus.live`)、`observe/page.html`(首页、项目页、面包屑、信息卡)。
- 测试:`packages/core/test/sessions-face.test.ts`(派出段的 `createdBy`、非法值判红)、`packages/base/test/observe-serve.test.ts`(`live` 与 `createdBy` 上 `/api/sessions`、页面路由)。
