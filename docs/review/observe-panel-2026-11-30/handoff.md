# Echo observe 面板重做：交接说明

给在 echo-agent 仓库里实现这件事的人（或 Claude Code）。目标是把 `packages/base/src/observe/page.html` 这张只读面板，换成下面描述的结构和视觉。

## 0. 先读这一段

- **这是设计说明，不是成品。** 原型画在一张设计画布上，数据全部是编的示例，只有一条点击路径接了链接。不要照抄原型里的数据、run id、数字。
- **原型没有经过渲染验证。** 设计者每一版都是写完直接发布，没有看过实际渲染结果。以本文的文字描述为准；原型源码（随附的 `prototype-source.zip`）只作参考。
- **后端不动。** 观测的领域模型、记录形状、读面都按现状使用。需要改的只有面板自己：`page.html`、`server.ts`、`sessions.ts`、`lexicon.ts`。
- **有几件事需要仓库主人拍板**，集中在第 9 节。动手前先把那一节过一遍。

## 1. 范围

要做的：

- 把面板从“run 列表 + run 详情”的单页，改成三级结构：Agent 实例列表 → 实例（会话 / 活动 / 健康）→ run 详情。
- run 详情改成全宽的拉平瀑布图，详情就地展开。
- 换一套视觉（第 8 节）。

不做的：

- 不改 core 的观测写入、记录形状、公开读面（`EchoObservations` / `EchoObservationReader`）。
- 不做跨实例的 run 列表和全局活动页（设计过，后来去掉了）。
- 不做第 10 节列出的那些还没设计的状态；实现时遇到要有兜底，但不在本次设计范围内。

## 2. 信息架构

```
Agent 实例列表
└─ 实例（一段 session + 它自己的状态）
   ├─ 会话：这个实例的每一次 run
   │  └─ run 详情：瀑布图 + 就地展开的记录详情
   ├─ 活动：这个实例在 run 之外的记录
   └─ 健康：这个实例的账本读面状态
```

用词对应：

| 界面上的词 | 仓库里的概念 | 说明 |
|---|---|---|
| Agent 实例 | session | `CONTEXT.md`：session 是“某个 agent 的一次运行实例” |
| agent | `SessionInfo.agent` / `SessionBrief.agent` | 角色（身份），不是产品 |
| 产品 | `SessionBrief.product` | echo-coding、echo-agent…… |
| 会话（分页名） | 这段 session 的 run 列表 | 不是 transcript |
| run / 轮 / 尝试 | run / turn / attempt | 见 `docs/design/run-loop-layers.md` |

导航：没有全局左侧导航。顶栏只有产品名、搜索、刷新状态。层级之间靠面包屑往回走。

## 3. 各页规格

### 3.1 Agent 实例列表

一行一个实例，最近活动的在上。行内信息分五个区，次要信息叠在主信息下面，不要全部并排成列。

| 区 | 内容 | 数据来源 |
|---|---|---|
| 实例 | 第一行：实例名（放大、可点）；第二行：agent · 产品；第三行（等宽、灰）：工作目录 · 实例 id | `SessionBrief`（name / agent / product / workspace），sessionId |
| 最近一条 run | 状态标签 + 时间；下面一行：实例状态（可续 / 已关闭） | `SessionHealth.last`（header），`SessionBrief.status` |
| run 数 | 数字 | `SessionHealth.counts.runs` |
| 异常 | 这个实例所有 run 的异常合计（定义见 4.4），0 显示为“—” | 面板服务算（第 7 节） |
| 健康 | 可读 / 读不了 | reader 是否打开成功；`readers.unreadable` |

- 读不了的实例也占一行：没有名字时显示“没有名字”，中间写原因（`unreadable[id]` 的原文），健康标“读不了”。
- 筛选：产品、agent、工作目录、健康；一个“显示已关闭的”勾选。
- `SessionBrief` 里没有 `main` 和 `messageCount`，所以列表不区分“人开的”和“被 `session_create` 派出的”。要显示就得让 `SessionBrief` 多带字段。

### 3.2 实例框架（三个分页共用）

- 顶部：面包屑（Agent 实例 / 实例名）、实例名大标题、三个分页标签（会话 · N 条 run / 活动 · 今天 N 条 / 健康）。
- 左侧一张固定的“实例信息”卡片，竖排六项：agent、产品、工作目录、状态、实例 id、最近活动。
- 右侧是分页内容。

### 3.3 会话页

这个实例的每一次 run，新的在上。一行一条 run：

| 区 | 内容 | 数据来源 |
|---|---|---|
| 开始 | 时刻 | `header.acceptedAt` |
| 任务与步骤 | 第一行：任务标题（可点，进 run 详情）；第二行：来源 + 提醒标记；第三行：步骤序列缩略条 | 见下 |
| 状态 | 状态标签 | `header.status` + outcome，经 `lexicon.ts` 的 `RUN_STATUS`（含派生的“已截停”） |
| 异常 | 计数 | 4.4 |
| 耗时 | | `endedAt - acceptedAt`；未封口显示“—” |
| Tokens 入 / 出 | | `summary.model.inputTokens / outputTokens` |

- **任务标题**：引出这个 run 的那条用户输入的正文（`agent.message.appended`，role 为 user、带 `inputId` 的那条的 `body.text`）。只有 content 档有正文；metadata 档显示“（metadata 档：没有记下输入正文）”。子循环 run 没有用户输入，标题用它的用途（子 agent 的 description、“记忆提取”“记忆整理”）。
- **来源**：`header.source.kind` 经 `RUN_SOURCE`。
- **提醒标记**（只在有的时候出现）：有缺口 N 条（`integrity === "partial"`）、metadata 档、截停原因、未收尾时的“最后记录 HH:MM:SS”。
- **步骤序列缩略条**：按时间顺序每个模型生成一个紫色小块、每个工具调用一个青绿小块、失败的红色、等待的斜纹。
- **子循环**：`source.parentRunId` 等于某条 run 的，缩进挂在那条 run 下面，底色略深、行高略矮。可用勾选关掉。
- **未收尾的 run 只说“未收尾”**，不说“运行中”（观测不判断进程死活，见 `observability.md` 的 Non-Goals）。

### 3.4 活动页

这个实例在 run 之外的记录，新的在上。一行一条：时间、类别、事件、关联的 run。

- **事件**两行：第一行是 `lexicon.ts` 里的中文名（颜色跟 `tone`：critical 红、caution 琥珀、positive 绿、其余默认）加灰色的原始记录名；第二行是一句说明，由 attributes 拼出（例如 `memory.extract.skipped` 的 reason、`memory.dream.evaluated` 的 decision）。
- **类别**由记录名前缀决定：`memory.` → 记忆，`inbox.` → 收件，`schedule.` → 闹钟，`extension.` → 扩展，`agent.` → Agent。
- **连着的同一事件折成一行**并标 ×N（现有面板已有这个做法）。
- **关联的 run**：记录 attributes 里的 `runId`，可点。
- 筛选：按类别分段。

### 3.5 健康页

回答“这个实例的账本读得到什么”。

- 顶部四格：账本（可读 / 读不了）、run 数、记录数、最近一条 run（状态 + 时间）。来源：`SessionHealth`。
- “最近一条 run 的记录情况”：采集档（`capturePolicy`）、完整性（`integrity`，有缺口时写条数和原因）、状态、观测目录路径（`SessionHealth.path`）。
- “写入进度 · 每个进程一份”：`SessionHealth.heads` 的每一项，runtimeId 和 `committedPrefix`。
- 页面底部固定一句说明：只读面板读的是盘上已提交的账本，写入端是否封口、内存里还有多少没写下去读不到。**不要在这页暗示“观测没有丢数据”**，它只能说明读面正常。

### 3.6 run 详情

这是最重要的一页。原则：**屏幕主要留给过程**，其余都压缩。

**顶部固定区，三条细栏，合计约 150px：**

1. 导航栏：产品名、面包屑（Agent 实例 / 实例名 / run 短 id）、上一条 / 下一条 / 复制 run id。
2. 标题栏：左边任务标题 + 一行灰色环境信息（来源 · 产品 · 模型 · 开始时间 · 采集档）；右边六个“字段名 值”：状态、耗时、轮、工具（次数与出错数）、Tokens、记录（完整 / 缺 N 条）。
3. 异常栏：左边按类型汇总的异常按钮，各带计数，点击定位到该类第一处；右边图例。

**瀑布图，占满剩余高度：**

- 拉平：每一步一行，不折叠、不嵌套。工具行比模型行缩进一小格。
- 列：轮号（只在每轮第一行显示）、步骤、耗时、时间条。没有“开始”列，位置由时间条表达。
- 时间条区域有每 30 秒一条的竖向刻度线贯穿所有行；刻度间隔应按 run 总时长自适应。
- 表头滚动时固定。
- 轮与轮之间一条细线。
- 行的种类和内容见第 4 节。

**就地展开的详情：**

- 点一行，详情在这一行正下方展开；再点收起；同一时间只展开一条。
- 展开块里四个分页：概览 / 输入与输出 / 关联 / 原始记录。内容按宽度自动分成多列（CSS 多列，列宽约 340px）。
- 每类记录各分页放什么，见 4.5。

## 4. 从记录到界面的映射

### 4.1 哪些记录成为瀑布图的一行

| 行 | 来源记录 | 行内显示 |
|---|---|---|
| run 开始 | `prompt.assembled`、`agent.state`、`run.accepted/started` 合成一行 | “开始：prompt 组装 N 段，工具菜单 N 个” |
| 模型 | `model.generate` span（每个 turn 一行，见 4.2） | 标签“模型”；标题由内容块组成拼出（“思考 + 回答 + N 个工具调用”）；后面跟一句思考或回答的开头 |
| 工具 | `tool.execute` span | 标签“工具”；`TOOL_VERBS` 的动词 + 对象 + 结果摘要 |
| 被拦的工具 | `tool.rejected` | 标签“工具”，没有时间条，行尾标谁拦的 |
| 缺口 | `observation.gap` | 标签“缺口”，原因和 seq |
| run 结束 | `run.closed` | “结束：outcome，N 轮，N 条回应” |

不单独成行的：`context.built`（并进模型行的详情）、`attempt.execute`、`model.retry.scheduled`、`permission.wait`（见 4.2）、`model.usage`、`agent.message.appended`、`context.compact.evaluated`、`model.generate.delta`、`tool.execute.progress`。

`reply.execute` 在一个 run 只有一条回应时不显示。**多条回应时怎么显示没有设计**（第 10 节）。

### 4.2 把重试和等待画进时间条

- **模型重试**：一个 turn 有多个 attempt 时，仍然只画一行。时间条分段：失败的 attempt 用红色，`model.retry.scheduled` 的等待用斜纹，落地的 attempt 用紫色。行尾标“重试 N 次”。
- **等人审批**：`permission.wait` span 并进它对应的工具行（按 `toolCallId`）。时间条是斜纹（等待）接青绿（执行），行尾标“等人 Ns”。
- 行的耗时是这几段的合计；各段的时长在详情的概览里分开写。

### 4.3 同时在跑的工具

账本没有批次字段。判断方法：同一个 turn 里，`tool.execute` 的 span 在时间上重叠的，视为同时在跑，行上标 `∥ k/n`。详情里要写明“由起止时间推出”。

### 4.4 异常的定义

以下各算一处异常，用于列表计数和 run 详情的异常栏：

- 模型重试：`model.retry.scheduled`
- 工具出错：`tool.execute` 的 `isError === true`
- 工具被拦：`tool.rejected`；`tool.call.dropped` 也归这里
- 记录缺口：`observation.gap`

### 4.5 详情四个分页放什么

每条记录的“概览”都以同一个“基本信息”块开头：类型（中文名 · 原始记录名）、状态、位置（回应 › 轮）、开始、耗时。

| 记录 | 概览 | 输入与输出 | 关联 |
|---|---|---|---|
| 模型 | stopReason、尝试次数与重试经过、时间拆分、思考、回答、发起的工具调用（可跳转） | 送模上下文构成（条形表）、相比上一次新增的消息、送模视图的消息清单、用量（含缓存命中）、投影统计 | turn 的 cause、inputs、所属位置 |
| 工具 | 工具名、审批情况、是否同时在跑、载荷字节数与截断标记；“可能是重试”（4.6）；子 agent 则列出子 run 的过程 | 参数、与上一次同名调用的参数对比（4.6）、结果 | 发起它的生成、`toolCallId`、结果进入哪一轮；发起方的思考 |
| 被拦的工具 | stage、cause、decidedBy、拦截原因 | 调用参数 | 同工具 |
| 缺口 | reason、seq 范围、影响说明 | （无内容） | 所在的轮 |
| run 开始 | prompt 段数与载体、记忆正文是否沿用、开始时的状态快照 | 各段大小（条形表） | 各段的注册方 |
| run 结束 | outcome、回应数与轮数、缺口数、压缩判断汇总 | 结尾状态快照 | 最后一轮、队列与 stop hook |

“原始记录”分页直接显示这条的 `RunObservationTimelineItem` JSON。

送模上下文的构成直接用 `context.built` body 的 `system` / `tools` / `parts`；原文走现有的 `/api/runs/<id>/records/<seq>/content`，点开才读，410 时显示“原文已不在”。

### 4.6 “可能是重试”

账本没有“这次工具调用是上一次的重试”这种字段。界面只在同时满足下面两条时给出提示：同一个工具名；上一次同名调用 `isError`。提示里要写明这是推算以及依据。参数对比是对两次的 `params` 逐键比较，相同的写“相同”，不同的列出前后值。

## 5. 前端推算项汇总

这些都不是账本里的事实，界面上必须带“推算”字样或说明依据：

- 工具调用同时在跑（4.3）
- 工具调用可能是重试、参数对比（4.6）
- 相比上一次送模新增的消息：对比相邻两次 `context.built` 的视图得出。**发生压缩时视图不是只增的，这个对比会失真**，需要处理
- 模型调用的时间拆分（首个增量、思考、输出）：由 `model.generate.delta` 的时刻和 `deltaType` 推出，只有 content 档有
- 任务标题、步骤序列缩略条、异常计数

## 6. 采集档与缺数据时怎么显示

| 情况 | 显示 |
|---|---|
| metadata 档 | 所有正文位置换成一句说明：“metadata 档不记正文，这里只有形状与计数”。模型行显示“思考 N 字、回答 N 字”，工具行显示“工具名 · 参数 N B”。时间拆分写明拆不出来 |
| 正文被截断 | `textTruncated` / `thinkingTruncated` / `resultTruncated` / `paramsOmitted` 等标记要在对应位置写出来，不能让人以为是全量 |
| 原文已被清扫 | 内容接口返回 410 时写“原文已不在” |
| 有缺口 | run 的“记录”字段写缺 N 条；缺口本身是瀑布里的一行 |
| run 未收尾 | 状态写“未收尾”，耗时写“—”，另注“最后记录”的时刻 |
| `usage` 没上报 | 写“未上报”，不写 0（现有面板已是这样） |

## 7. 面板服务要加的东西

都在 `packages/base/src/observe/` 里，不涉及 core 的公开面。`startObserveServer` 和这些路由目前没有从 `@echo-agent/base` 导出。

- **实例列表的数据**：合并 `readers.sessions`（brief）、`readers.health()`、`readers.unreadable`。再加每个实例的异常合计。
- **按实例取 run**：现在 `/api/runs` 是跨实例合并的一页 header。需要按 sessionId 过滤，并且每条 run 附带摘要：任务标题、步骤序列、tokens、异常数。
- **run 摘要要缓存**：已封口的 run 不再变化，摘要按 runId 算一次存下来；未收尾的每次重算。不做缓存的话，每次轮询都要把所有 run 的记录读一遍。
- **按实例取活动**：`reader.recentActivity()` 本来就是按实例的，是 `SessionObservationReaders.activity()` 把它们合并了。加一个按 sessionId 返回的路由即可。注意 `recentActivity` 内部上限是 500 条。
- **run 详情**：继续用现有的 `/api/runs/<id>`（ViewModel）和内容接口。
- **子 run 的反查**：从父 run 的工具调用找到子 run，需要在这个实例的 run 里找 `source.parentToolCallId` 相等的那条。

## 8. 视觉

仓库主人明确要求：**用下面这套配色，不沿用现有面板的设计系统配色。**

取向：冷调浅灰底、白色面板、细线分隔。交互色只有一个（蓝），类型色两个且与交互色分开（模型紫、工具青绿），状态色三个（绿、琥珀、红），等待用灰色斜纹。

```css
:root {
  --bg: #F3F4F7; --surface: #FFFFFF; --raised: #F8F9FB; --inset: #F1F3F6;
  --line: #E2E5EB; --line-soft: #ECEEF2; --line-strong: #C9CFD8;
  --ink: #14171C; --ink-2: #434C5A; --ink-3: #5E6775;
  --accent: #2F5BEA; --accent-ink: #2148C7; --accent-soft: #E9EFFE;
  --model: #6A3FD0; --model-soft: #F0EBFD;
  --tool: #0B7570; --tool-soft: #E1F3F1; --tool-line: #A9D8D4;
  --ok: #1A7A48; --ok-soft: #E4F4EA; --ok-line: #B4DCC3;
  --bad: #BC2C1D; --bad-soft: #FCEAE7; --bad-line: #F0B9B1;
  --warn: #8A5800; --warn-soft: #FBF0D6; --warn-line: #EBD08C;
  --font-sans: Inter, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
  --font-display: "Space Grotesk", Inter, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace;
  --size-caption: 11px; --size-ui: 12px; --size-content: 13px; --size-h3: 15px; --size-h2: 19px;
  --r-sm: 6px; --r-md: 10px; --r-full: 9999px;
}
```

用法：

- 选中的行：`--accent-soft` 底 + 左侧 2px `--accent`。链接、按下的筛选项用 `--accent-ink`。
- 类型标签：浅底深字（`--model-soft` / `--model`，`--tool-soft` / `--tool`）；时间条用实色。
- 等待的时间条：`repeating-linear-gradient(45deg, var(--line-strong) 0 3px, var(--inset) 3px 6px)`。
- 状态标签：圆角胶囊，soft 底 + 同色字。
- 页面标题和大数字用 `--font-display`，路径、id、参数用 `--font-mono`。
- 间距：列表行内边距约 18px 24px；瀑布行高 38px；页面左右留白 32px。
- 对比度：正文和灰色小字相对白底都在 4.5:1 以上，换色时保持这一点。区分类型不能只靠色相，标签上都有文字。

## 9. 需要仓库主人拍板的事

1. **配色自检门。** `packages/base/test/observe-serve.test.ts` 有页面自检门，现有页面要求颜色只来自 `vendor/echo-tokens` 的 token、不写裸色值。新色板要么并进设计系统产物再 vendor 进来，要么面板自带这组变量并相应调整那道门。
2. **外部资源。** 现有页面零外部资源（注释写明“运行时不碰网络”）。Inter、Space Grotesk、JetBrains Mono 要么随包内置，要么退回系统字体栈。不要从 Google Fonts 加载。
3. **新旧并存还是直接替换。** 建议新页面先挂在另一个路径下，与旧页面并存，确认可用后再替换并删除旧页面。删除文件前按 CLAUDE.md 的要求先问。
4. **术语表。** 界面上新增的词（Agent 实例、异常、各分页名、“可能是重试”等）要登记进 `lexicon.ts`，并让“术语表覆盖”那条测试继续通过。
5. **`SessionBrief` 要不要带 `main`。** 带了，实例列表才能区分人开的和被派出的。
6. **“改参数再试”要不要成为账本里的事实。** 现在只能推算。如果这个关系重要，需要另起一条决策去动 core，不在本次范围内。

改这一层时必须保持通过的门，见 `docs/design/observability.md` 导读里的“验收判据”；直接相关的是 `packages/base/test/observe-serve.test.ts`。

## 10. 还没设计的状态

实现时会遇到，本次没有画面，需要兜底或另行设计：

- 一个 run 里有多条回应（follow-up、stop hook 续跑）
- 中途插话（steer）、输入被交还或被拦（`agent.input.*`）
- 发生压缩（`context.compact` span、压缩失败）
- 撞窗应急压缩后的 attempt
- 子 agent 在后台跑、父 run 已封口
- 加载中、空列表、接口报错、reader 抛 corruption
- 瀑布图里的搜索和筛选
- 复制参数、结果、原文
- 窄屏

## 11. 建议的实施顺序

1. 面板服务：实例列表数据、按实例取 run（带摘要和缓存）、按实例取活动。
2. 实例列表页和实例框架（会话 / 活动 / 健康），先接真实数据，不追求视觉完全一致。
3. run 详情：瀑布图的行映射（第 4 节），再做就地展开的四个分页。
4. 采集档和缺数据的各种显示（第 6 节）。
5. 视觉收尾，处理第 9 节的 1、2。
6. 替换旧页面。

每一步都用真实的观测数据看一遍，不要只对着原型比。

## 附：随附文件

`prototype-source.zip` 里是画布上五个页面的源码（`Sessions`、`Session`、`Activity`、`Health`、`Main`）。它们是设计画布的专用格式，不能直接运行，但内联样式和 `Main` 里的示例数据结构可以对照着读。其中 `Main` 的脚本部分演示了第 4 节的行映射和各分页内容的拼法。
