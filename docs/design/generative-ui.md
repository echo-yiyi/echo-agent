# 生成式 UI：模型写受限 JSX，Echo 编译、求值与确认

> 读者：要在 Echo 上给产品加生成式 UI 的人（产品作者、客户端与壳的作者），以及实现本设计的 agent。假设已读 [扩展、装配与所有权](extensions.md) 和 [客户端视图投影](../decisions/implemented/2026-09-20-client-view-projection.md)，不再解释 extension、service、工具结果 metadata<br>
> 范围：卡片源码格式、编译器、IR、受限表达式、数据来源、卡片写入与确认、模型工具；渲染只定边界，不定实现<br>
> 状态：方向与细节全部已拍板（2026-12-19，见 [决策记录](../decisions/proposed/2026-12-19-generative-ui-in-echo.md)）；G1–G3 已实现（[`packages/genui`](../../packages/genui/README.md)），G4、G5 未开始；实现中发现的口径与偏离见 §11 待拍板

## 导读

**解决什么。** 产品想让模型针对每个回答设计一张能看、能点的卡片，而不是套固定模板。现在只有一一在自己仓里做了一层（A2UI JSON），组件、校验、确认都写在一一里，Echo 的其他产品要用就得重做；而且固定的 JSON 组件表达不了「拖滑块重新算」这类带状态、要计算的界面。

**最终形态。** 模型调用一个工具，交出一段受限 JSX（JS 的子集加 JSX，§2）。Echo 在 agent 侧把它编译成平台无关的 IR（§4），按产品注册的组件目录、数据来源和能力做静态校验（§3、§5、§6），错误用英文回给模型自行修改。渲染端的运行时核心（纯 TS，§7）执行 IR：读数据来源、维护界面状态、计算表达式，把按钮动作交给平台确认后再以当前用户身份写入；写入成功后给出这张卡片的那段会话发一份回执，让 agent 知道（§6.2）。各平台用原生组件把节点画出来（§8）。

**边界。** 不执行模型写的任意 JS，表达式只由解释器求值；不改 core 的权限管线和 `AgentRuntime` 协议；卡片写入不经过 agent 执行，但写完要让 agent 知道。

**Non-Goals（已决不做）。** 完整 JS 沙箱（QuickJS 之类）；内联 HTML / WebView 逃生口；边生成边渲染（列为后续批次 G5，本轮不做）；一张卡片混用多个组件目录；A2UI 互通导出；卡片直接联网；首页常驻卡片的持久化与版本；离线写入队列；训练模型；在 core 新增「不开新一轮」的投递（回执用现有 inbox，见 §11）。

**待拍板。** 无。全部决定见 §11 与决策记录。

**验收判据。** 见 §12。总判据：一一删掉自有 A2UI 层、改用本包后，服务端新增一类记录及其能力时一一仓的 `git diff apps/client` 为空，真实模型能在聊天里用卡片展示并新增、更正、作废这类记录，10 个评测场景里编造的数字为 0；卡片上每次成功的写入，出卡片的那段会话恰好收到一份回执。

## 术语

本文新用的词各定义一次，全文只用这一个说法。

| 词 | 含义 |
| --- | --- |
| 卡片 | 模型一次工具调用交出的一份可交互界面。不叫 surface：Echo 里 surface 指 prompt 的交互面段（[Prompt](prompt.md)） |
| 卡片源码 | 模型写的受限 JSX 文本（§2） |
| IR | 编译器产出的平台无关 JSON（§4），存进工具结果 metadata |
| 组件目录 | 产品注册的组件清单：名字、属性、子节点规则、事件（§3） |
| 数据来源 | 卡片声明、由渲染端以当前用户权限读取的数据（§5） |
| 能力 | 产品声明、卡片可以调用的操作（§6）；写入类能力要平台确认 |
| 出处 | 每个值静态可知的来路：来源数据、用户输入、模型写的字面量（§5.2） |
| 运行时核心 | 渲染端执行 IR 的纯 TS 模块（§7），不依赖任何平台视图 |
| 渲染器 | 把运行时核心给出的节点树画成平台视图的部分（§8） |
| 当前用户 | 正在看这张卡片、在该设备上登录的用户；不一定是发起对话的人 |

## 1. 分层与归属

```text
agent 侧（容器里）                              渲染端（App / Web / 终端）
模型 ── present_ui(卡片源码) ──▶ 编译器          运行时核心 ◀── IR（经工具结果 metadata 到达）
  ▲                               │                │  读数据来源（当前用户凭据）
  └──── 英文问题列表，模型自改 ◀───┤                │  界面状态与表达式求值
                                  ▼                │  动作 → 平台确认 → 产品执行 → 回执（§6.2）
                  IR 写进 AgentToolResult.metadata  ▼
                                               渲染器（各平台实现，§8）
```

| 部分 | 跑在哪 | 归谁 | 依赖 |
| --- | --- | --- | --- |
| 编译器（解析、校验、出 IR） | agent 侧；G5 起也在渲染端跑 | Echo | 纯 TS，不依赖 core 和 Node API |
| 运行时核心 | 渲染端 | Echo | 纯 TS，不依赖 core |
| 模型工具与工具说明生成 | agent 侧 | Echo（一条 extension） | core |
| 组件目录、来源种类、能力、设计要求 | 两侧共用一份声明 | 产品 | — |
| 来源读取、能力执行、确认界面、组件视觉 | 渲染端 | 产品（经端口交给运行时核心） | — |

承重规则：

- **DO** 编译器和运行时核心不 import `@echo-agent/core`，不用 Node / Bun 专有 API：它们要进 React Native 和浏览器。
- **DO** 组件目录、来源种类、能力只声明一份，agent 侧（生成工具说明、编译校验）和渲染端（运行时校验、确认文案）共用。
- **DON'T** 在 Echo 里出现任何产品的业务词。

## 2. 卡片源码：受限 JSX

卡片源码取 JS 的一个子集加 JSX，按 React 的习惯读，因为模型最熟悉这种写法。解析器由 Echo 自己写（§11）；完整语法以解析器的测试夹具为准，本节定范围。

示例一：一一刚记完一顿奶。组件名和来源种类取自一一现有的注册，迁移时可能改名。

```jsx
const feed = source("record", { resource: "milk-records", id: "6f1c…" })
const today = source("summary", { resource: "milk-records", childId: "a2b4…", since: "today", op: "sum", field: "volumeMl" })
const pref = source("list", { resource: "feeding-preferences", childId: "a2b4…", limit: 1 })

export default (
  <Surface tone="primary">
    <Text variant="caption">{feed.labels.occurredTime}</Text>
    <Metric value={feed.volumeMl} unit="ml" label={feed.labels.kind} />
    <RangeBar value={today.total.value} min={pref.latest?.targetMinMl} max={pref.latest?.targetMaxMl} />
    <Stack direction="row">
      <Button onPress={() => invoke("record.open", { resource: "milk-records", id: feed.id })}>改一下</Button>
      <Button onPress={() => invoke("milk-records.void", { id: feed.id })}>撤销这条</Button>
    </Stack>
  </Surface>
)
```

示例二：带界面状态和计算，说明表达力（不是一一的场景）。

```jsx
const [servings, setServings] = state(2)

export default (
  <Card>
    <Slider value={servings} min={1} max={8} onChange={setServings} />
    <Text>{`面粉 ${Math.round(servings * 125)} g`}</Text>
  </Card>
)
```

### 2.1 允许的写法

| 类别 | 允许 |
| --- | --- |
| 顶层语句 | 只允许 `const` 声明，右值三种：`source(种类, 参数)`、`state(初值)`（解构成 `[值, 设值函数]`）、纯表达式；最后一条是 `export default <JSX>` |
| JSX | 组件目录里的组件；属性值为字面量或 `{表达式}`；子节点为文本、`{表达式}` 或组件；Fragment `<>…</>` |
| 表达式 | 数字、字符串、布尔、`null` 字面量；模板字符串；数组与对象字面量；已声明的名字；成员访问（含 `?.` 与 `[i]`）；一元 `!` `-` `+`；算术 `+ - * / %`；比较 `=== !== < <= > >=`；逻辑 `&& \|\| ??`；三元 |
| 函数调用 | G1 只允许 `Math.round` `Math.floor` `Math.ceil` `Math.min` `Math.max` `Math.abs`；数组只允许 `.map` `.filter` `.slice` `.join` 与属性 `.length`，回调必须是单表达式箭头函数。产品注册纯函数、Echo 内建格式化函数等到有产品提出需要再加 |
| 事件处理 | 组件声明的事件属性（如 `onPress`、`onChange`）取箭头函数或设值函数本身；函数体只能是若干条动作调用：设值函数、`invoke(能力名, 输入)`、`reply(文字)`、`openUrl(地址)` |

### 2.2 编译期拒绝的写法

`function`、`class`、`this`、`new`、`import` / `require`、赋值与自增、`==` / `!=`、循环、`try`、`async` / `await`、正则字面量、未声明的标识符与一切全局对象（`window`、`fetch`、`Date`、`globalThis` 等）、在事件处理之外调用动作。

### 2.3 预算

编译期超出即报错；运行期超出的节点显示占位。初值如下，实现时写成常量并有测试（常量与「一步」怎么算见 [`LIMITS`](../../packages/genui/src/limits.ts#symbol=LIMITS)）：

| 项 | 上限 |
| --- | --- |
| 卡片源码长度 | 20000 字符 |
| 节点数 | 300 |
| 表达式嵌套深度 | 32 |
| 单个列表渲染条数 | 50 |
| 单次求值步数 | 10000 |

承重规则：

- **DO** 编译错误用英文，带行列，说清怎么改：模型要据此自改，见 [模型面全英文](../decisions/implemented/2026-09-01-model-facing-english.md)。
- **DON'T** 用 `eval`、`new Function` 或任何真实 JS 引擎执行卡片源码；表达式只由 §7 的解释器求值。

## 3. 组件目录

产品用一份声明注册组件。每个组件：

| 字段 | 含义 |
| --- | --- |
| `name` | 组件名，即卡片源码里的标签名 |
| `description` | 给模型看的用途说明，进工具说明 |
| `props` | 每个属性的类型（JSON Schema 子集）、是否必填、接受的出处（§5.2，缺省不限） |
| `children` | `none`、`any`，或允许的子组件名单 |
| `events` | 事件名及回调参数类型，如 `onChange(value: number)` |
| `check` | 可选：产品自定义的编译期校验，返回英文问题列表（如一一对比卡的引文核对） |

- 属性只表达语义（如 `tone`、`emphasis`、`gap: s | m | l`），不出现颜色、字号、像素。组件长什么样归渲染器，这样产品的视觉才统一，也和渲染路线无关。
- 组件目录有 `id` 和 `version`，写进 IR；渲染端遇到不认识的目录或版本，只显示 `altText`。

## 4. IR

编译产物是平台无关的 JSON，存进 [`AgentToolResult`](../../packages/core/src/tools/types.ts#symbol=AgentToolResult) 的 `metadata`。metadata 不进模型，随 transcript 落盘，经 [`clientEvent()`](../../packages/core/src/client-view.ts#symbol=clientEvent) 原样到客户端，所以不需要改 core。

顶层字段（形状以实现的类型为准）：

| 字段 | 内容 |
| --- | --- |
| `format`、`version` | 固定为 `"echo-genui"`，以及 IR 版本号 |
| `catalog` | 组件目录的 `id` 与 `version` |
| `cardId`、`altText` | 卡片标识（同一 session 里同名的后一张替换前一张）、无法显示时的文字 |
| `origin` | 出这张卡片的 `sessionId` 与 `toolCallId`，取自工具执行上下文；回执按它投递（§6.2） |
| `sources` | 数据来源声明：名字 → 种类与参数 |
| `state` | 界面状态：名字 → 初值表达式 |
| `bindings` | 其余 `const`：名字 → 表达式 |
| `root` | 节点树：组件名、属性（字面量或表达式）、子节点、列表模板 |
| `provenance` | 每个表达式的静态出处，渲染端可复核 |

表达式在 IR 里是白名单运算的语法树，不是 JS 源码字符串。

## 5. 数据来源与出处

### 5.1 数据来源

产品注册来源种类：`kind`、参数 schema、给模型的说明、渲染端的读取函数 `resolve(params, ctx)`。Echo 不认识任何具体种类。

- 读取在渲染端进行，用当前用户的凭据，不用 agent 的凭据：同一张卡片在不同家庭成员手里，各自看到自己有权看的数据。
- 读取结果进运行时状态，卡片里按名字引用（如 `feed.volumeMl`）。某个来源读取失败，只影响引用它的节点（显示产品给的占位文字），其余照常。
- 写入成功后运行时按能力声明重读相关来源（§6），卡片不用模型重新生成就会更新。

### 5.2 出处与事实属性

编译器给每个表达式算出静态出处，取值集合是 `source`（来自数据来源）、`input`（来自用户操作的界面状态）、`literal`（模型写的字面量）；运算结果的出处是各操作数出处的并集。

组件目录里的属性可以声明接受哪些出处。例如一一的 `Metric.value` 只接受 `source`，编译器就会拒绝 `<Metric value={120} />` 和 `value={feed.volumeMl + 20}`。

- 这条规则能在编译期静态判定，前提是表达式里没有任意 JS。这是不执行任意 JS 的主要理由之一。
- Echo 的缺省是不限出处，严格与否由产品逐个属性声明。一一把奶量、体温这类属性声明为只接受 `source`；做通用问答的产品可以不限。

## 6. 能力与卡片写入

### 6.1 能力与确认

产品注册能力。每个能力：

| 字段 | 含义 |
| --- | --- |
| `name` | `invoke()` 的第一个参数 |
| `description` | 给模型看的说明 |
| `input` | 输入字段：类型、选项、显示名、单位；时间类字段可以声明为由确认界面填写、卡片不能填 |
| `confirm` | `none`（如打开某条记录）、`light`（显示字段与前后变化）、`strong`（醒目说明后果，按钮写清动作） |
| `prepare` | 可选：确认前读取现状（如被更正的旧记录），供确认界面对比，也供执行时带上并发版本 |
| `describe` | 由能力和输入生成确认界面的标题与字段行 |
| `execute` | 渲染端的执行函数，由产品实现，收到 `operationId`、`origin`、`cardId` 等上下文 |
| `refresh` | 可选：写入成功后要重读的来源 |

一次 `invoke` 的流程：

1. 只有用户的点击、输入这类操作能触发 `invoke`；编译期保证它只出现在事件处理里。
2. 运行时核心按 `input` 校验。能力不存在、字段不认识、类型或选项不对，就不弹确认，直接显示原因。
3. 按 `confirm` 级别交给产品的确认界面。标题和字段行来自 `describe`，不用模型写的按钮文字。
4. 用户确认后生成一个 `operationId` 交给 `execute`。同一次确认里的重试复用这个 `operationId`；结果未知（如断网）时不自动重试，交给用户决定。
5. 成功后按 `refresh` 重读来源，并按 §6.2 发回执。

内建动作：设值函数（只改界面状态）；`reply(文字)`，把文字放进用户输入框的草稿，不直接发出；`openUrl(地址)`，只允许 https，打开前由平台显示目标域名。

承重规则：

- **DO** 写入以当前用户身份执行，权限以产品服务端的判断为准。平台确认只证明「用户看过、点了确认」，不是安全边界。
- **DON'T** 让卡片写入经过 agent。agent 的工具调用以 agent 的身份执行，走 core 的 [权限管线](../../packages/core/src/permission/types.ts#symbol=PermissionPolicy)，那条管线只处理模型发起的调用；core 没有用户发起的工具调用路径（[`HookOrigin`](../../packages/core/src/hooks/runtime.ts#symbol=HookOrigin) 的 `user` 只用于用户提交消息）。写完怎么让 agent 知道见 §6.2。
- **DON'T** 让动作在渲染或求值中被动触发：数据变化、校验、来源读完都不能触发 `invoke` 或 `openUrl`。

### 6.2 写入回执：让 agent 知道

卡片写入不经过 agent 执行，但 agent 必须知道它发生过。例如家长在卡片上撤销了一条记录，一一接着聊时不能还当它存在（2026-12-19 用户提出）。

1. **谁发**：执行写入、确知结果的一方发。建议由产品服务端发：它确知写入成功；客户端写完就崩也不会丢；客户端也伪造不了。运行时核心把 `origin`、`cardId`、`operationId` 交给 `execute`，产品随写入请求把它们带给服务端。
2. **什么时候发**：只在写入确定成功后发。用户取消、校验没过、执行失败都不发；结果未知的，等产品确认成功后再发。
3. **内容**：`origin`、`cardId`、能力名、`operationId`、当前用户的显示名、`describe` 生成的字段行、时间。不带模型写的按钮文字。
4. **怎么进会话**：Echo 提供一个函数，把回执变成 `environmentMessage`（英文抬头加产品的字段行）。宿主把回执送到 agent 所在的容器后，用 [`openSessionIngress()`](../../packages/core/src/session/ingress.ts#symbol=openSessionIngress) 投给 `origin.sessionId`，`dedupeKey` 取 `operationId`，重复投只算一次。
5. **agent 什么时候看到**：用现有 inbox（2026-12-19 拍板，§11）。常驻 agent 回到空闲就为回执开一轮；agent 没在跑时回执留在盘上，下次起来处理。由此带来三件事：
   - 回执消息的英文抬头告诉模型：这是用户在卡片上已经完成的操作，不要再执行一遍；没有值得补充的就不回复。
   - 产品端：回执引起的那一轮如果没有文字回复，不显示「没有回复」一类的提示（一一在 G4 处理）。
   - 已接受的代价：每次卡片写入多一次模型调用；用户紧接着发消息时，回执那一轮可能排在用户那一轮后面。agent 回答前查数据仍以服务端为准，数字不会错，只是「知道用户刚在卡片上做过什么」可能晚一轮。

承重规则：

- **DO** 回执是材料，不是用户指令：里面用户填写的文字（如作废原因）不会被当成要执行的命令。
- **DON'T** 回执失败时回滚或重做写入：写入已经成功，回执只负责告知；投递失败由宿主重投，靠 `dedupeKey` 保证只算一次。

## 7. 运行时核心

渲染端的纯 TS 模块。输入 IR 和产品端口，输出一棵已求值的节点树和一组回调，交给渲染器。

- **端口**（产品实现）：来源读取、能力执行、确认界面（收到确认请求，返回用户的决定）、打开链接、放进草稿。
- **状态**：来源结果与界面状态；变化后只重算受影响的表达式，再通知渲染器。
- **求值**：§2 的表达式由解释器执行，有步数上限；结果确定（同样的输入得到同样的输出）；不访问任何全局对象。
- **复核**：渲染前检查 IR 的形状、目录版本和出处标注，不通过只显示 `altText`。
- 组件的 `check` 如需在渲染端复核（如引文和原文对不对得上），由产品在渲染器里做；运行时核心只负责把来源数据交过去。

## 8. 渲染：各平台原生

2026-12-19 定为下表的方案 A。当时比较过的三种方案留在表里备查；编译器、IR 和运行时核心本身不依赖渲染方式。

| 方案 | 做法 | 好处 | 代价 |
| --- | --- | --- | --- |
| A. 各平台原生 | 产品为每个平台实现组件（如 React Native 版）并注册；运行时核心给节点树，渲染器逐个映射 | 原生手感；视觉归产品；一一现有的 `GeneratedSurface` 就是这个形态 | 每个平台、每个组件都要实现一遍 |
| B. WebView / HTML | Echo 出一个 HTML 渲染器，各平台嵌 WebView | 一份实现到处跑；表达力上限高 | 不像原生产品；键盘、手势、无障碍、性能都差；和原生主题割裂 |
| C. 混合 | 以 A 为主，个别组件（复杂图表、3D）在原生里嵌 WebView | 兼顾两头 | 两套机制并存 |

另外 Echo 自带一个文字渲染器，把节点树渲染成纯文本，给终端壳和测试用；它也证明运行时核心不偏向任何平台。

## 9. 模型工具与工具说明

Echo 提供一条 extension（用 [`defineToolPack()`](../../packages/core/src/extension/builtin.ts#symbol=defineToolPack) 这类现有辅助），产品在 [`Product`](../../packages/base/src/product.ts#symbol=Product) 的装配里挂上，传入组件目录、来源种类、能力和设计要求。

- 工具名暂定 `present_ui`，参数：`source`（卡片源码）、`cardId`、`altText`。
- 工具说明由 Echo 生成：语法速查（英文）、组件目录、来源种类、能力清单、产品的设计要求、一个示例。产品提供的说明文字用什么语言由产品定。
- 执行：编译 → 产品 `check` → 出 IR，并把工具执行上下文里的 `sessionId`、`toolCallId` 写进 IR 的 `origin`。失败时返回 `isError: true` 和英文问题列表，模型据此修改再调。
- 成功时工具结果的文字只说「已交给客户端，是否显示未确认」，IR 放进 metadata。

## 10. 流式（后续批次 G5）

模型生成工具参数时，客户端已经能收到 [`ProviderEvent`](../../packages/core/src/events.ts#symbol=ProviderEvent) 里的 `toolcall_delta`，即参数的原始文本片段。G5 让客户端自己累积片段，用容错模式编译未写完的源码（自动补上未闭合的标签），先画出已经完整的部分；工具结果到达后以它的 IR 为准。这要求编译器能在渲染端运行，也是 §1 不许依赖 Node 的原因之一。

## 11. 决定与待拍板

已拍板（2026-12-19，用户原话与留痕见 [决策记录](../decisions/proposed/2026-12-19-generative-ui-in-echo.md)）：

| 项 | 结论 |
| --- | --- |
| 渲染路线 | 各平台原生（§8）；Echo 另带文字渲染器 |
| 卡片写入 | 不经过 agent 执行，以当前用户身份经平台确认（§6.1）；写完以回执告诉 agent（§6.2）。没采用的两种：按钮事件发给 agent、由模型再调写入工具（写入变成 agent 的身份，多一轮模型调用，结果不确定）；在 core 新增「用户发起的工具调用」（要改封闭的 `AgentRuntime` 协议，推翻「hook 不能直接调工具」的既定做法） |
| 解析器 | Echo 自己写「JS 子集 + JSX」解析器：报错能写成给模型看的英文，G5 要容错解析，零依赖，能进 React Native。不引入 `acorn` 之类的依赖 |
| 包名与发布形态 | 新包 `@echo-agent/genui`，只依赖 core；编译器与运行时核心走不依赖 core 的子路径导出，像 core、mcp 一样发编译产物（React Native 用不了 bun 专用的 `.ts` 导出）；`scripts/release.ts` 的 `ORDER` 随之加上。Echo 的受众是第三方（[受众与版本](../decisions/proposed/2026-09-07-audience-and-versioning.md)），这是公共 API 承诺 |
| 一一迁移 | 迁移：先把一一的 `@echo-agent/core` 从 0.2.0 升到当前版本，再接入本包；旧聊天里的 A2UI 卡片只显示 `altText`；删掉一一的 A2UI 层，不长期保留两套渲染 |
| 回执投递 | 用现有 inbox（§6.2 第 5 点），core 零改动。inbox 的语义是「外面发生了一件事」，常驻 agent 回到空闲就为它开一轮（`autoConsumeInbox`），代价见 §6.2。没采用的是在 core 新增「不开新一轮」的投递：不多花模型调用、顺序更好，但要改 core |

待拍板（G2、G3 实现中发现，2026-12-20；实现已按下面「现状」落地，拍板后再改）：

1. **出处的操作数算不算下标与条件。** 现状：按 §5.2 字面实现，下标、三元的条件、`.filter` 的条件、`.slice` 的参数都算操作数，所以 `feeds.items[0].volumeMl`、`showWeek ? week.total : today.total`（`showWeek` 是界面状态）都进不了只接受 `source` 的属性。另一种口径：只算「值从哪来」（对象、两个分支、`.map` 的结果），不算「选哪个」（下标、条件）。放宽后模型能用界面状态挑选显示哪个来源值，显示的仍是来源里的真值。改法：只动 [`provenanceOf()`](../../packages/genui/src/compiler/provenance.ts#symbol=provenanceOf) 里 `index`、`cond`、`iter` 三支。
2. **IR 的 `provenance` 字段（§4）。** 现状：IR 不存出处，渲染端复核时按 IR 重算（[`checkCard()`](../../packages/genui/src/runtime/check.ts#symbol=checkCard)）：IR 含全部表达式，重算不需要标注，存一份标注反而要另外核对它没被改过。待拍板：从 §4 的表里删掉 `provenance` 这一行。
3. **`origin` 放在哪一批。** 已随 G3 落地：`present_ui` 执行时把 `sessionId`、`toolCallId` 写进卡片的 `origin`，§9 与 §12 不再冲突。
4. **回执去重只在前一条没处理完时成立。** core 的 [`openSessionIngress()`](../../packages/core/src/session/ingress.ts#symbol=openSessionIngress) 按 `dedupeKey` 去重，只看还没处理完的那条（core 2026-11-16 的既定行为，有测试）；处理完之后同一个 `operationId` 再投，会话里会再进一条。所以 §6.2「重复投只算一次」只在这个时间窗里成立。现状：接受这个窗口；回执消息里写着 `Operation` 行，模型能认出是同一次操作。另一条路是让 core 记住处理过的 `dedupeKey`，但那要改 core，与「core 零改动」冲突。
5. **重算的粒度（§7）。** 现状：任一状态变化后重算整张卡片（解释器有步数上限，一次全量求值是毫秒级），不是 §7 写的「只重算受影响的表达式」。以后要优化，接口不用变。
6. **端口多一个「生成操作号」（§7）。** 现状：运行时核心不碰平台全局、没有随机数来源，`operationId` 由产品端口 `newOperationId()` 生成（如 React Native 里用 expo-crypto）。§7 的端口清单里没有这一项。

## 12. 验收与实施批次

G1–G3 在本仓做；G4 在一一仓做；G5 两边都有。

| 批次 | 内容 | 验收（机器可判） |
| --- | --- | --- |
| G1 | 解析器、编译器、IR、表达式解释器、预算 | `bun test packages/genui`：§2.1 每类写法都有通过夹具；§2.2 每种写法都有拒绝夹具，报错码固定；同一 IR 重复求值结果一致；超预算报错 |
| G2 | 组件目录、来源种类、能力的声明 API；出处检查；模型工具与工具说明生成 | 字面量写进只接受 `source` 的属性被拒；事件处理之外调用 `invoke` 被拒；未注册的能力被拒；工具说明快照测试 |
| G3 | 运行时核心与端口；文字渲染器；IR 的 `origin` 与回执消息（§6.2，经现有 inbox 投递） | 用假端口测试：状态变化后重算；来源失败只影响引用它的节点；确认后 `execute` 只调用一次；重试复用 `operationId`；结果未知不自动重试。回执：同一个 `operationId` 投两次，会话里只多一条消息，且是 environment 消息、不是用户消息；取消、失败不产生回执。文字渲染快照。编译器与运行时核心子路径用 `bun build --target browser` 打包成功，产物不含 `@echo-agent/core` |
| G4 | 一一接入：升级 core；注册组件目录、来源、能力；渲染器改为使用运行时核心；对比卡引文核对改成 `check`；服务端在卡片写入成功后发回执；回执引起的那一轮没有文字回复时不显示空回复提示；删掉一一的 A2UI 层 | 一一仓「A2UI 通用层」设计文档 §10 的总验收：服务端新增一类记录及 CLI 能力，`git diff apps/client` 为空，真实模型在模拟器上完成展示、新增、更正、作废；10 个评测场景编造的数字为 0；真实模型下，在卡片上撤销一条记录后，下一轮回答知道这条已撤销，聊天里不出现「这次没有回复出来」 |
| G5 | 流式预览（§10） | 夹具：在任意位置截断的源码都能编译出「已完整部分」的 IR 且不报错；真实模型下，第一个节点先于工具调用结束出现 |
