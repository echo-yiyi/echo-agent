# 生成式 UI：模型在回答里写 JSX 与 JS，Echo 流式编译、沙箱执行，渲染端原生绘制

> 读者：要让 agent 出界面的产品作者、写渲染端（终端、网页、App）的人，以及实现本设计的 agent。假设已读[扩展、装配与所有权](extensions.md)、[Prompt](prompt.md)和[客户端视图投影](../decisions/implemented/2026-09-20-client-view-projection.md)，这些不再解释<br>
> 范围：界面块的写法、流式编译、沙箱运行时、界面补丁、组件目录与基础组件、样式、用户操作回到会话、界面调工具与定时刷新、信任边界、终端与网页参考渲染端<br>
> 状态：已实现。第一期 2026-12-21（PR #71，[决策](../decisions/implemented/2026-12-21-generative-ui-code-in-answer.md)）；第二期 2026-12-22：界面直接调工具、定时刷新、样式（[决策](../decisions/implemented/2026-12-22-generative-ui-tools-refresh-style.md)）；2026-12-24：基础组件加到 25 个（[决策](../decisions/implemented/2026-12-24-generative-ui-more-components.md)）。更早的一版（2026-12-19）已整体回滚（PR #69）

## 导读

**解决什么。** 让模型针对每个回答写出能看、能点、带状态和计算的界面，并且任何渲染端都能显示：Echo 的终端、第三方的网页和 App。整套机制不偏向任何一个产品。上一版是照单一产品的需要写的，已经回滚，原因见决策记录。

**最终形态。** 参照 ChatGPT 的 Intelligent UI，分四步：

- **写**：模型在回答的 Markdown 里写 `ui` 界面块，块里是 JSX 加 JS（§3）。
- **编译**：客户端里的 Echo 编译器边收 token 边编译，未写完的标签自动补上，并按组件目录做校验（§4）。
- **执行**：程序在 Echo 提供的沙箱运行时里执行，每个平台都用 QuickJS（§5）。运行时把组件树的变化以界面补丁的形式交给渲染端，渲染端用原生组件画（§6、§9）。
- **回会话**：用户操作经 `ui` 对象，按「开一轮」或「只进上下文」两种方式回到会话（§7）。
- **取新数据**：界面用 `ui.tool()` 直接调 agent 的工具，权限和模型调用时一样；用 `useEffect` 加定时器自己刷新（§7.4、§5.4）。
- **长相**：每个组件都能写 `style`，颜色可以跟随主题（§6.1）。

界面块的源码就是 transcript 里的回答文字，任何客户端都能从它重新编译，不另存产物。

**边界。** core 只为界面加了一个方法 [`AgentRuntime.callTool()`](../../packages/core/src/extension/runtime.ts#symbol=AgentRuntime.callTool)，它不认识界面。沙箱里没有任何隐式权限：联网、存储、写数据都只能经 `ui` 对象，放不放由渲染端决定。内核里没有任何产品的端口或业务词。

**Non-Goals（已决不做）。**
- 不用 A2UI 或其他声明式 JSON 协议（2026-12-21 用户否决）。
- 不让模型写 HTML。Intelligent UI 的内联 HTML 逃生口（做 3D、音频用）不做。
- 内核不提供数据读取、写入、确认界面或「当前用户」身份：这些是渲染端登记的能力。
- 界面不能自己去做有副作用的事：没有用户点击时，只能调标了 `refreshable` 的只读工具（§7.4）。
- 不做出处类型推导。要事实可信，用 `ui.toolResult()` 绑定工具的真实结果（§7.3）。

**待拍板。** 无。各期实现时补的细节都已改进正文，清单见三份决策记录。

**待核实**（不影响方向，React Native 那一批开工前要有结论）：
- React Native 上用哪个 QuickJS 原生模块。候选有 `react-native-quickjs-sandbox`（1.0.1，2026-07）和 `@react-native-quickjs/quickjs`（1.0.0-alpha.0），成熟度都一般（§5.3）。
- ~~QuickJS wasm 包的体积，以及首次加载耗时。~~ 已核实（2026-12-21，`quickjs-emscripten` 0.32.0 的 release-sync 变体）：wasm 503 KB，gzip 后 227 KB；在 Bun 下从 import 到引擎可用 17–19 ms（本机，三次）。

**验收判据。** 总判据有四条，细则见 §11：
- 任意位置截断的回答都能编出「已写完部分」的界面，不抛异常。
- 在沙箱里，死循环在期限内被打断、内存超限报错，沙箱里拿不到 `fetch`；定时器短于 1 秒的按 1 秒走，界面看不见时不走。
- 用假 provider 流式输出一段带界面块的回答，终端能逐步画出来；点按钮后，下一轮的输入是一条用户消息。
- 没有用户点击时：`ui.send()` 一条也发不出去，没标 `refreshable` 的工具一次也不跑。

## 1. 术语

| 词 | 含义 |
| --- | --- |
| 界面块 | 回答里用 ` ```ui ` 围栏框起来的一段 JSX 加 JS；一个界面块就是一个组件实例 |
| 块 id | 界面块的标识：所在回答消息的 `at`（毫秒时间戳），加上它在这条回答里的序号，例如 `1766300000000-0`。core 到 `message_end` 才给消息填 `at`，所以回答写完之前用临时 id `pending-<序号>`，`message_end` 时换成正式 id，块的状态不变（[`blockIdOf()`](../../packages/genui/src/compiler/compile.ts#symbol=blockIdOf)）。临时 id 期间调用的 `ui.note()` 归在临时 id 下 |
| 组件目录 | 渲染端发布的 JSON：组件名、属性、事件、子节点规则、给模型看的说明，以及渲染端登记的能力（§6） |
| 基础组件 | Echo 定的一组通用组件的名字和属性（`echo.base`）。渲染端实现这一套，就能显示大多数界面 |
| 沙箱运行时 | 执行界面块的隔离 JS 环境，加上它外面的宿主控制器（§5） |
| 界面补丁 | 运行时交给渲染端的组件树变化：扁平节点表，按 id 增删改（§5.2） |
| 能力 | 渲染端实现并登记、界面块经 `ui.call()` 调用的操作，例如产品用用户自己的凭据写数据 |
| 开一轮 / 只进上下文 | 用户操作回到会话的两种方式（§7） |
| 一次点击 | 渲染端报上来的一次用户操作（`dispatch`），以及它引出的后续代码：同一次求值里跑的 effect，和它发起的 `ui.tool()` / `ui.call()` 回来之后接着跑的部分。定时器回调不算（§7.4） |

## 2. 分层与归属

```text
模型输出 token ──▶ core 文字事件（不改）──▶ 客户端
                                              │
                         编译器：认出 ui 块，边收边编，按目录校验
                                              │ 一版版程序
                                              ▼
                 沙箱运行时：QuickJS 隔离环境 + 迷你 React + ui 对象
                                              │ 界面补丁            ▲ 用户事件
                                              ▼                     │
                           渲染端：原生组件（终端 / 网页 / App）─────┘
                                              │ ui.send / ui.note
                                              ▼
                            宿主：prompt() / followUp() 回到会话，callTool() 调工具
```

| 部分 | 跑在哪 | 归谁 | 依赖 |
| --- | --- | --- | --- |
| 编译器 `@echo-agent/genui/compiler` | 客户端；agent 侧也跑一遍做检查 | Echo | `acorn`、`acorn-jsx`；不依赖 core |
| 宿主控制器、界面补丁、引擎接口 `@echo-agent/genui/runtime`；其中 [`createAnswerView()`](../../packages/genui/src/runtime/answer-view.ts#symbol=createAnswerView) 把「一条回答 → Markdown 段加每块一个控制器」收在一处，各渲染端共用，`createSourcePolicy()` 是 §8 的来源策略 | 客户端 | Echo | 无；不依赖 core |
| 沙箱里的迷你 React、定时器与 `ui` 对象（一段注入沙箱的 JS） | 沙箱内 | Echo | 无 |
| QuickJS 适配器 `@echo-agent/genui/quickjs`。浏览器里可以用 `createQuickJSEngine({ wasmBinary })` 直接交 wasm 字节，不必另外托管文件 | 网页、Bun、Node | Echo | `quickjs-emscripten` |
| React Native 的 QuickJS 适配器 | App | 待核实（§5.3） | 原生模块 |
| agent 侧 extension（prompt 段、给工具结果注明调用 id、回答结束后的检查），根入口 `@echo-agent/genui` | agent 侧 | Echo | core |
| 网页参考渲染器 `@echo-agent/genui/web`，四套主题 | 浏览器 | Echo | 无；不依赖 core |
| 浏览器打包产物与 wasm `@echo-agent/genui/assets`（[`loadGenuiBrowserAssets()`](../../packages/genui/src/assets.ts#symbol=loadGenuiBrowserAssets)）：打包产物导出 `preview()`，构建时由 `bun build` 打进 `dist/browser/` | 提供网页的服务端（Node、Bun） | Echo | Node 内建模块 |
| 组件目录 JSON、组件实现、能力、图片与链接策略 | 渲染端 | 写渲染端的人（产品，或 Echo 的终端壳） | — |

包间依赖：`@echo-agent/tui` 依赖 genui（终端渲染端），`echo-agent` 依赖 genui（挂 extension），`@echo-agent/base` 依赖 genui（observe 面板的界面预览，有页面来要渲染器时才动态 import，面板启动不加载它）。tools 和 echo-coding 不依赖它。

承重规则：

- **DO** `/compiler` 与 `/runtime` 不 import `@echo-agent/core`，也不用 Node、Bun 或 DOM 的全局对象，因为它们要进浏览器和 React Native。
- **DO** 界面块的源码只有一份，就是 transcript 里的回答文字。编译结果不落盘，不随事件另发。
- **DON'T** 让 genui 的源码、测试或夹具里出现任何产品的业务词。夹具用通用场景：食谱、单位换算、航班、表格。
- **DON'T** 在沙箱里提供 `ui` 对象以外的出口。

## 3. 写法：回答里的界面块

回答是 Markdown。界面块用 ` ```ui ` 围栏框起来，块里先写 JS 语句（状态、计算），最后一个表达式是 JSX。代码写在控件前面，所以流式过程中控件出现时，它要用的值已经算好了。

````text
按 2 人份算，可以拖动调整人数：

```ui
const [n, setN] = useState(2)
const flour = Math.round(n * 62.5)

<Stack gap="m">
  <Slider label="人数" value={n} min={1} max={8} onChange={setN} />
  <Text>面粉 {flour} g · 鸡蛋 {n} 个 · 牛奶 {n * 60} ml</Text>
  <Button onPress={() => ui.send(`按 ${n} 人份给我一份购物清单`)}>生成购物清单</Button>
</Stack>
```
````

块里能用的东西：

| 类别 | 内容 |
| --- | --- |
| 语言 | QuickJS 支持的现代 JS：函数、闭包、循环、解构、可选链、模板字符串、数组方法 |
| 状态 | `useState`、`useMemo`、`useEffect`。规则同 React：只在块的顶层调用，顺序固定 |
| 时间 | `setInterval`、`setTimeout` 及对应的清除函数，在 `useEffect` 或事件处理里用（§5.4） |
| 样式 | 每个组件都有 `style`（§6.1） |
| 组件 | 组件目录里的组件，首字母大写；小写的 HTML 标签一律不认 |
| 格式化 | `format.number`、`format.date`、`format.currency`，由运行时提供。QuickJS 没有 `Intl`（2026-12-21 在 Bun 下实测） |
| 出口 | `ui` 对象（§7）。沙箱里没有 `fetch`、`XMLHttpRequest`、`require`、`process`（同一次实测） |

写法规则（进 prompt 段，见 §8）：

- 关键事实也要用 Markdown 文字写出来。只显示文字的地方（管道输出、没有运行时的壳）会去掉界面块，文字要能独立成立。
- 一个回答可以有多个界面块，各自独立：一个失败，不影响其他块和文字。
- 数字要来自工具：用 `ui.toolResult(id)` 读工具的真实结果，不在代码里手写查到的数据（§7.3）。
- 界面块是回答文字的一部分，不是工具调用。prompt 段开头就明说没有 `ui` 工具（[`genuiInstructions()`](../../packages/genui/src/agent/prompt.ts#symbol=genuiInstructions)）。原因：评测第一轮里 `deepseek-flash` 有 3 个场景去调这个不存在的工具，其中 2 个因此没出界面；加上这句后，它每轮还有 0–2 个场景先调一次，被拒后照样写出界面块。

## 4. 编译器：边收边编

### 4.1 输入与输出

```ts
/** 编译器对一个界面块给出的结果。流式过程中同一块会多次产出，`final` 只在围栏闭合后为 true。 */
interface CompiledBlock {
  /** 所在回答的 `at` 加序号（§1）；回答写完之前是临时 id。 */
  readonly blockId: string;
  readonly final: boolean;
  /** 可在沙箱里执行的程序；这一版没有可执行的部分时为 null。 */
  readonly program: string | null;
  /** 给模型看的英文问题，带行列和固定的错误码。 */
  readonly problems: readonly { readonly code: string; readonly line: number; readonly column: number; readonly message: string }[];
}
```

做法：

1. **找块**：在不断增长的回答文字里找 ` ```ui ` 围栏，围栏外的部分按普通 Markdown 交给渲染端。
2. **补全**：对还没写完的块，用一个扫描器跟踪字符串、模板、注释、括号栈和 JSX 标签栈，退到最后一个安全的位置（丢掉写了一半的属性或标识符），再补上缺的括号和闭合标签。
3. **解析与改写**：用 `acorn` + `acorn-jsx` 解析。只把 JSX 节点按源码区间改写成 `__echo_jsx(组件, 属性, ...子节点)` 调用（片段改写成 `__echo_fragment`），其余 JS 原样保留；最后一个 JSX 表达式变成块函数的返回值。目标名用保留名而不用 `h`：真模型会写 `const [h, setH] = useState()` 或 `.map((h) => …)`，把 `h` 遮住，界面就报 `not a function`（评测里两个模型各碰到一次）。这两个名字在沙箱里设成不可改写（[`JSX_FACTORY`](../../packages/genui/src/compiler/transform.ts#symbol=JSX_FACTORY)）。另有一处改写：`async` 函数的返回值包一层 `__echo_track()`，用来发现没人接的失败（§5.5）。
4. **校验**：组件名必须在目录里；属性名必须已声明（`key` 和 `style` 每个组件都有）；字面量属性值按 schema 检查；事件属性必须是目录里声明过的事件。
5. **产出**：只有安全位置前进越过一个完整的 JSX 元素或一条完整的语句时，才产出新的一版，避免每个 token 都重跑一次沙箱。

解析失败时，保留上一版能用的程序，不让界面闪掉。围栏闭合后还编不过，这一块就显示后备文字（§9）。

### 4.2 问题怎么回到模型

模型写在回答里，没有工具报错让它当场改。做法是：agent 侧 extension 在回答结束（`message_end` 事件）时把这条回答编一遍，把问题留在自己手里；下一个 run 送模之前，经 [`contextBeforeBuild`](../../packages/core/src/hooks/runtime.ts#symbol=INTERCEPTABLE) 把一条英文环境消息拼到送模内容的末尾，写明「上一条回答里第 2 个界面块没显示出来，原因如下」。这条消息只影响那次送模，不写 transcript，也不多开一轮。R3 验收 ④ 的测试覆盖这一点：问题说明出现在下一个 run 的送模内容里，transcript 里没有。

## 5. 沙箱运行时

### 5.1 引擎

每个平台用同一个引擎 QuickJS，所以语义和上限一致。2026-12-21 用 `quickjs-emscripten` 0.32.0 在 Bun 下实测，以下几点成立：

- 内存上限生效：8 MB 上限下，内存炸弹报 `out of memory`。
- 期限打断生效：死循环在 50 ms 期限到时被打断。
- 现代语法可用。
- 沙箱里没有 `fetch`、`Intl`；QuickJS 自己也没有定时器，§5.4 的定时器由宿主提供。

```ts
/** 平台适配器实现：网页、Bun、Node 用 quickjs-emscripten；React Native 用原生模块（§5.3）。 */
interface UiEngine {
  createIsolate(limits: UiLimits): UiIsolate;
}

interface UiLimits {
  /** 每个界面块的内存上限，字节。 */
  readonly memoryBytes: number;
  /** 一次渲染或一次事件处理的 CPU 期限，毫秒。 */
  readonly deadlineMs: number;
  /** 一次渲染产出的节点数上限。 */
  readonly maxNodes: number;
  /** 定时器的最短间隔，毫秒；写得更短的按它走。 */
  readonly minTimerMs: number;
  /** 每个界面块同时存在的定时器个数上限。 */
  readonly maxTimers: number;
}

interface UiIsolate {
  /** 求值一段脚本。值以 JSON 跨越边界；超期、超内存、抛异常都返回错误，不抛出。 */
  evaluate(code: string): { readonly ok: true; readonly value: unknown; readonly jobError?: string } | { readonly ok: false; readonly error: string };
  /** 把一个宿主函数暴露进沙箱。参数与返回值以 JSON 跨越边界。 */
  expose(name: string, fn: (...args: unknown[]) => unknown): void;
  dispose(): void;
}
```

上限初值：每块内存 16 MB，每次渲染或事件 CPU 50 ms，每块 500 个节点，定时器最短 1 秒、最多 8 个。实现时写成常量，并配测试。

一个引擎里的所有块另外共用一份 256 MB 的总上限。每块 16 MB 的限制来自 QuickJS 的 `setMemoryLimit`，它只拦得住单次申请：反复建几百 KB 的数组能一路涨到 wasm 的 2 GB，途中几乎没有中断检查点，CPU 期限也拦不住（2026-12-24 实测：1.5 GB、卡住 1.6 到 5 秒；封顶后 0.2 秒内报内存不足）。内存用尽时报错本身也可能申请不出来，抛的是 `null` 或没有文字的 `InternalError`，都认作内存不足；沙箱还能不能用由引擎在求值结果的 `fatal` 上说（2026-12-26）。**已知问题**：把 CPU 期限放宽到秒级（缺省 50 毫秒）再反复撑爆内存，256 MB 总上限会被吃光、wasm 会崩，之后这个引擎建不出新的块，要重建引擎；按缺省上限撑爆 248 次没有出现。块一失败就当场释放它的沙箱，不占着总上限拖累别的块。正常的块占一百多 KB。

CPU 期限只计沙箱自己在跑的时间：QuickJS 两次中断检查之间最多记 5 ms，隔得更久当作整个进程被系统挂起。另有一条墙上时间的硬上限，是期限的 10 倍。只看墙上时间的话，机器忙的时候一个按钮也会被误杀，而块一旦失败就不再恢复（`packages/genui/src/quickjs/deadline.ts#symbol=cpuDeadline`）。

### 5.2 迷你 React 与界面补丁

每个沙箱启动时先注入一段 Echo 写的 JS：`__echo_jsx()` 与 `__echo_fragment`（§4.1）、`useState`、`useMemo`、`useEffect`、定时器、`format`，以及 `ui` 对象的沙箱一侧。界面块被包成一个函数组件。状态变化时重跑这个函数，得到新的组件树，和上一版比较后，只把变化以界面补丁交出去：

```ts
/** 一个节点。文字是 `type: "#text"` 的节点，内容在 `props.value`。 */
interface UiNode {
  readonly id: string;
  readonly type: string;
  readonly props: { readonly [name: string]: unknown };
  /** 这个节点挂了哪些事件，如 `onPress`。处理函数留在沙箱里，渲染端只回报「哪个节点、哪个事件、什么参数」。 */
  readonly events: readonly string[];
  readonly children: readonly string[];
}

/** 一次变化：扁平节点表，按 id 增删改。 */
interface UiPatch {
  readonly root: string | null;
  readonly upsert: readonly UiNode[];
  readonly remove: readonly string[];
}
```

- **属性里的组件**：表格单元格、列表行尾可以直接写组件。运行时把它画成这个节点的子节点，属性里原位换成引用 `{ $nodes: [id] }`；渲染端用 [`slotNodes()`](../../packages/genui/src/runtime/block-runtime.ts#symbol=slotNodes) 取出来。只认节点自己的子节点，界面代码自己写的 `$nodes` 丢掉，引用不到别处。
- **节点 id**：按「在树里的路径 + 组件类型 + `key`」生成。流式过程中，新的一版程序只要和上一版前面的结构对得上，id 就不变。
- **状态保留**：hook 状态按「块 id + hook 序号」保存。新的一版程序的 hook 序列只要前缀和旧的一致，状态就保留。所以模型往后写的时候，用户已经拖到 5 的滑块不会跳回初值。
- **事件**：渲染端调 `dispatch(nodeId, event, args)`，运行时在沙箱里执行对应的处理函数，产出新的补丁。

```ts ignore-check
/** 宿主控制器：一个界面块一个。纯 TS，在沙箱外面。`CompiledBlock` 见 §4.1，`UiPatch` 见上。 */
interface UiBlockRuntime {
  /** 当前块 id。流式期间是临时 id，定稿那一版带来正式 id 时跟着换，沙箱与状态不变（§1）。 */
  readonly blockId: string;
  /** 流式：每来一版程序就更新，按 §5.2 的规则保留状态。 */
  update(block: CompiledBlock): void;
  dispatch(nodeId: string, event: string, args: readonly unknown[]): Promise<void>;
  subscribe(listener: (patch: UiPatch) => void): () => void;
  /** 这一块显示不出来了（定稿后编不过、超限、抛异常）。渲染端改显示后备文字（§9）。 */
  onFailure(listener: (message: string) => void): () => void;
  /** 一次操作没能执行（处理函数、effect 或定时器回调出错）。界面保持原样，渲染端在块下面显示一行提示；null 表示提示可以撤了（§5.5）。 */
  onProblem(listener: (message: string | null) => void): () => void;
  /** 渲染端报告这一块看不看得见；看不见时定时器暂停。不报就当一直看得见（§5.4）。 */
  setVisible(visible: boolean): void;
  /** 当前完整界面：根 id 加节点表。渲染端后挂上来时一次拿到整棵树。 */
  snapshot(): { readonly root: string | null; readonly nodes: ReadonlyMap<string, UiNode> };
  /** 失败原因；正常时为 null。 */
  readonly failure: string | null;
  /** 最近一次没能执行的操作；没有时为 null。 */
  readonly problem: string | null;
  dispose(): void;
}
```

实现见 [`UiBlockRuntime`](../../packages/genui/src/runtime/block-runtime.ts#symbol=UiBlockRuntime)。

### 5.3 React Native（待核实）

React Native 默认的 Hermes 没有 WebAssembly，QuickJS 只能以原生模块进来。2026-12-21 在 npm 上找到的候选：

- `react-native-quickjs-sandbox` 1.0.1（2026-07）：用 QuickJS 和 JSI 在 App 内开沙箱，是我们要的形态。
- `@react-native-quickjs/quickjs` 1.0.0-alpha.0（2026-09）：把整个 React Native 的 JS 运行时换成 QuickJS，不是 App 内的隔离环境。

实现前要核实第一个的维护情况、上限设置能力和许可证。核实不过，就由 Echo 出一个基于 QuickJS 源码的 JSI 模块，单独成包，不进 `@echo-agent/genui`。

### 5.4 时间：effect 与定时器

写法照 React：

````text
```ui
const [rows, setRows] = useState([])
useEffect(() => {
  const load = async () => setRows((await ui.tool("web_search", { query: "北京 天气" })).structured.results)
  load()
  const id = setInterval(load, 60000)
  return () => clearInterval(id)
}, [])

<Table columns={[{ key: "title", label: "标题" }]} rows={rows} />
```
````

- **什么时候开始**：界面写完（`final`）并且看得见之后，effect 才第一次跑。流式途中程序还在变，不跑；从没被看到过的界面也不跑。
- **effect**：依赖变了才重跑，重跑前先执行上一次返回的清理函数；所在的组件从界面上消失时也清理。effect 里改了状态就在同一次求值里再渲染一遍，连着超过 5 遍算出错。
- **定时器**：由宿主计时，最短 1 秒，每块最多 8 个。渲染过程中调用会报错，要放在 `useEffect` 或事件处理里。
- **看不见就停**：渲染端用 `setVisible()` 报告。暂停期间到点的定时器，重新看得见时各补跑一次，不补多次。网页看页面和元素在不在视口里；终端看整块在不在屏幕里——滚到屏幕上方的内容一变，终端只能整屏重画，会一秒闪一次。
- **上限**：每次回调和一次事件处理一样，受 50 ms 的 CPU 期限约束。

### 5.5 操作出错

事件处理、effect、定时器回调抛错，或者它们引出的 Promise 失败而没人接：界面保持上一版，不让整块消失。运行时做两件事：

- 经 `onProblem()` 通知渲染端，在这一块下面显示一行「（这个操作没能执行）」。用户下一次操作时撤掉。
- 经 `UiHostHandlers.problem` 交给宿主。[`createUiSession()`](../../packages/genui/src/agent/session.ts#symbol=createUiSession) 把原因攒着，随用户下一句话告诉模型；同一块的同一个原因只说一次。界面写完后在执行时失败（整块显示后备文字）也走这条路。

**没人接的 Promise 失败怎么发现。** 模型常写 `useEffect(() => { load() }, [])`，`load` 失败时没有人接。`quickjs-emscripten` 0.32 没有实现「未处理的拒绝」通知，所以由编译器把每个 `async` 函数的返回值包一层 `__echo_track()`，`ui.tool()` 和 `ui.call()` 返回的 Promise 也包一层：有人 `await` 它、或给它挂了 `.then` / `.catch`，就算接了；失败时还没人接，就按出错处理。判断标准和浏览器的 `unhandledrejection` 一样。

## 6. 组件目录与基础组件

目录是渲染端发布的 JSON。agent 侧用它生成 prompt 段，编译器用它做校验，渲染端用它实现组件、做运行时检查。

```ts
interface UiCatalog {
  readonly id: string;
  /** 正整数：有不兼容的改动就加一。 */
  readonly version: number;
  /** 给模型看的整体说明，原样进 prompt 段。 */
  readonly instructions?: string;
  readonly components: { readonly [name: string]: ComponentSpec };
  readonly capabilities?: { readonly [name: string]: CapabilitySpec };
}

interface ComponentSpec {
  readonly description: string;
  readonly props?: { readonly [name: string]: { readonly schema?: object; readonly required?: boolean; readonly description?: string } };
  readonly events?: { readonly [name: string]: { readonly description?: string; readonly params?: readonly object[] } };
  readonly children: "none" | "text" | "any";
}

interface CapabilitySpec {
  readonly description: string;
  readonly input: object;
  readonly output?: object;
  /** true：只能在用户手势触发的事件处理里调用（§7.2）。 */
  readonly requiresGesture: boolean;
}
```

**基础组件 `echo.base` v2。** Echo 定名字、属性和语义。不写 `style` 时，长相由渲染端的主题决定；要自己定长相，用 `style`（§6.1）：

| 组件 | 主要属性与事件 |
| --- | --- |
| `Stack` | `direction: "row" \| "column"`、`gap: "s" \| "m" \| "l"`、`align` |
| `Text` | `variant: "body" \| "caption" \| "title"`、`tone: "default" \| "muted" \| "positive" \| "negative"`；子节点为文字 |
| `Card` | `title`、`subtitle`；子节点任意 |
| `Grid` | `columns`（1 到 6）、`gap`；放不下时每行自动少排几个 |
| `Tabs` | `value`、`tabs: { value, label }[]`、`onChange(value)`；子节点只写当前这一页 |
| `Collapse` | `title`、`open`、`onChange(open)`；收着时子节点不显示，终端里也选不到 |
| `Stat` | `label`、`value`、`delta`、`tone: "positive" \| "negative" \| "neutral"`；不写 `tone` 时按 `delta` 的正负号上色 |
| `Badge` | `tone: "neutral" \| "accent" \| "positive" \| "warning" \| "negative"`；子节点为文字 |
| `Progress` | `label`、`value`、`max`（缺省 100） |
| `List` | `items: { title, subtitle, icon, trailing }[]`；`trailing` 是文字或组件 |
| `Timeline` | `items: { title, time, description, status: "done" \| "current" \| "upcoming" }[]` |
| `Callout` | `tone: "info" \| "positive" \| "warning" \| "negative"`、`title`；子节点任意 |
| `Icon` | `name`，只认 [`ICON_NAMES`](../../packages/genui/src/catalog/icons.ts#symbol=ICON_NAMES) 里的 56 个 |
| `Button` | `variant: "primary" \| "secondary"`、`onPress()`；子节点为文字 |
| `Slider` | `label`、`value`、`min`、`max`、`step`、`onChange(value)` |
| `Input` | `label`、`value`、`placeholder`、`onChange(text)` |
| `TextArea` | `label`、`value`、`placeholder`、`onChange(text)` |
| `DatePicker` | `label`、`mode: "date" \| "time" \| "datetime"`、`value`、`min`、`max`、`onChange(value)`；值是 `2026-03-05`、`14:30`、`2026-03-05T14:30` 这样的文字，没选是空字符串 |
| `Checkbox` | `label`、`value`、`onChange(on)` |
| `Toggle` | `label`、`value`、`onChange(on)` |
| `Select` | `label`、`value`、`options: { value, label }[]`、`onChange(value)` |
| `Table` | `columns: { key, label }[]`、`rows: object[]`；单元格是文字、数字或组件 |
| `Chart` | `kind: "bar" \| "line" \| "area" \| "pie"`、`data: { label, value }[]`、`unit`。多条数据写 `series: { key, label }[]`，每项数据里按 `key` 放一个数，最多 8 条；饼图只画一条 |
| `Image` | `src`、`alt`。`src` 受渲染端的来源策略约束（§8） |
| `Divider` | 无 |

控件都是受控的：值在界面代码里，渲染端不自己记，标签页和折叠也一样。界面块里自己定义的组件和目录里的重名时，用自己定义的那个。

产品在 `echo.base` 之上加自己的组件，合成一份自己的目录。第一期目录在装配时静态给出：`genuiEntry({ catalog })` 等于产品承诺自己的渲染端支持这份目录。按渲染端协商目录，以后再做。

### 6.1 样式

每个组件都接受 `style`，写法同 React：一个对象，属性名用驼峰，数字按像素算。

```tsx ignore-check
<Stack style={{ background: "$surface", borderRadius: 12, padding: 16, display: "grid", gridTemplateColumns: "1fr 1fr" }}>
  <Text style={{ fontSize: 28, fontWeight: 700, color: "$accent" }}>$128</Text>
</Stack>
```

- **能写什么**：颜色与渐变、字体字号、间距、尺寸、边框与圆角、阴影、flex 与网格布局、层叠与绝对定位、变换和过渡动画。清单是 [`STYLE_PROPERTIES`](../../packages/genui/src/catalog/style.ts#symbol=STYLE_PROPERTIES)，不在清单里的属性丢掉。
- **主题色**：`$accent`、`$ink`、`$muted`、`$surface`、`$line`、`$positive`、`$negative`。渲染端换成自己主题里的颜色，深色浅色都合适。写死的颜色原样用。
- **不能写什么**：`url()`（会向外发请求，能带走数据），`position: fixed` 和 `sticky`（能盖到界面块外面去），以及清单之外的函数。
- **在哪里检查**：宿主控制器在交出补丁之前用 [`sanitizeStyle()`](../../packages/genui/src/catalog/style.ts#symbol=sanitizeStyle) 过一遍，不合规的条目丢掉，其余照常。渲染端拿到的 `style` 一定是查过的。编译器对写死的值也查一遍，作为不致命的问题。
- **范围**：网页渲染器把界面块的内容裁在自己的框里，绝对定位和层叠都出不去。
- **终端**：只认文字颜色、粗体、斜体、下划线。颜色换成最接近的终端颜色（红、黄、绿、青、品红）；接近黑白灰的忽略，免得在相反底色上看不清。布局和背景忽略。

## 7. `ui` 对象：沙箱唯一的出口

```ts
/** 沙箱里的 `ui`。每一项都由宿主实现，放不放由渲染端决定。 */
interface UiHost {
  /** 开一轮：以用户身份发一条消息（§7.1）。只在用户操作触发的代码里有效，一次操作最多发一条（§7.2）。 */
  send(text: string): void;
  /** 只进上下文：同一块只保留最新一份，下次用户说话时一起交给模型（§7.1）。 */
  note(data: unknown): void;
  /** 调渲染端登记的能力（§7.2）。 */
  call(capability: string, input: unknown): Promise<unknown>;
  /** 调 agent 的工具（§7.4）。失败时 Promise 拒绝，原因是工具给的那句话。 */
  tool(name: string, input: unknown): Promise<{ readonly content: string; readonly structured?: unknown }>;
  /** 渲染端先显示目标域名，再打开。只接受 https，同样只在用户操作触发的代码里有效。 */
  openUrl(url: string): void;
  /** 本会话里某次工具调用的结果；没有这次调用时为 null（§7.3）。 */
  toolResult(toolCallId: string): { readonly content: string; readonly structured?: unknown } | null;
}
```

### 7.1 回到会话：开一轮 / 只进上下文

| 方式 | 什么时候用 | 消息 | 宿主怎么投 |
| --- | --- | --- | --- |
| `ui.send(text)` | 要 agent 接着做事 | [`UserMessage`](../../packages/core/src/messages.ts#symbol=UserMessage)，`source: "human"`，正文就是 `text`。聊天记录里显示为用户发的话 | 空闲时用 [`prompt()`](../../packages/core/src/extension/runtime.ts#symbol=AgentRuntime.prompt)，正在跑时用 [`followUp()`](../../packages/core/src/extension/runtime.ts#symbol=AgentRuntime.followUp) |
| `ui.note(data)` | 只需要让 agent 知道，例如用户把人数调到了 4，或者能力已经写完数据 | [`EnvironmentMessage`](../../packages/core/src/messages.ts#symbol=EnvironmentMessage)，`source: "echo:ui"`，`ref` 填块 id，正文是英文抬头加 `data` 的 JSON | 宿主按块 id 攒着，同一块只留最新一份；下次 `prompt()` 时放在用户消息前面：`prompt([...notes, user])`。core 已支持数组输入。不开新一轮 |

`ui.send()` 和 `ui.openUrl()` 只在一次点击（§1）里有效，点一次最多发一条消息。界面一画出来就调、在定时器里调、或者一次点击里发第二条，都不会发出去，按出错处理（§5.5）。

没有待交的 note 时，宿主照常调 `prompt(text, images)`，和不挂 genui 时完全一样；有待交的 note 时才改用数组形式（[`createUiSession()`](../../packages/genui/src/agent/session.ts#symbol=createUiSession)）。

`note` 写进 transcript，后面的轮次都看得到。§4.2 的编译问题只影响一次送模、不写 transcript：前者是用户那边发生过的事实，后者是一次性的修正提示。

### 7.2 能力

`ui.call(name, input)` 调的是渲染端登记在目录里的能力。Echo 不提供任何具体能力，只保证四件事：

- 名字必须在目录里。
- `input` 按 schema 校验，不合就直接返回错误。
- `requiresGesture: true` 的能力只能在用户手势触发的事件处理里调用：运行时在跑事件处理函数期间打一个标记，其余时候调用一律拒绝。画界面时跑到的调用不算，哪怕这次重画是用户操作引起的；处理函数里 `await ui.call()` 之后接着跑的代码仍算同一次操作。`ui.send()` 与 `ui.openUrl()` 用同一个判断；不算用户操作的调用不会执行，按出错处理（§5.5）。
- 结果以 JSON 回到沙箱。

确认界面、身份、并发控制都由实现能力的产品负责。能力写完数据要让 agent 知道，就由界面块接着调用 `ui.note()`。

### 7.3 绑定工具的真实结果

模型先调工具拿数据，再在界面块里写 `const w = ui.toolResult("call_7")`。宿主从客户端快照里找到那次工具调用，交出 `content`（给模型看的正文），以及 `structured`（取自 [`AgentToolResult`](../../packages/core/src/tools/types.ts#symbol=AgentToolResult) `metadata` 里的 `structuredContent`）。这和 MCP 的约定一致：[`mapCallResult()`](../../packages/mcp/src/adapter.ts#symbol=mapCallResult) 已经把 MCP 工具的 `structuredContent` 放在这里。Echo 自己的工具想让界面绑定数据，也放这个键。这样，界面上的数字来自工具结果本身，模型没有转述过。

模型看到的工具结果正文里本来没有调用 id。所以 agent 侧 extension 经 `postToolUse`，给带 `metadata.structuredContent` 的工具结果末尾加一行英文，写明调用 id 和数据的形状（[`toolResultHint()`](../../packages/genui/src/agent/extension.ts#symbol=toolResultHint)）。这一行会写进 transcript。界面自己发起的调用（§7.4）结果不进对话，不加这一行。

### 7.4 直接调 agent 的工具

`ui.tool(name, input)` 调的是 agent 的工具，结果交回给界面，不进对话、不开一轮。渲染端把它接到 [`AgentRuntime.callTool()`](../../packages/core/src/extension/runtime.ts#symbol=AgentRuntime.callTool)，`createUiSession()` 已经接好。

**权限和模型调用时一样。** 走的是同一条流水线：修参、`preToolUse`、授权与安全分类器、执行、`postToolUse`（[`runHostTool()`](../../packages/core/src/loop/run-turn.ts#symbol=runHostTool)）。能调的是模型此刻菜单上、并且能交给子 agent 的那些工具。

| | 用户点出来的 | 界面自己调的（effect、定时器） |
| --- | --- | --- |
| 能调什么 | 都行 | 只有标了 [`refreshable`](../../packages/core/src/tools/types.ts#symbol=ModelTool) 的只读工具 |
| 权限策略要问人 | 照常问 | 当场算失败，不打扰人 |
| agent 正忙 | 标了 `refreshable` 的照常；其余拒绝 | 照常 |
| 次数 | 一次点击最多 10 次 | 每块每分钟最多 10 次 |
| 告诉模型 | 随用户下一句话：调了什么、参数、成没成、结果开头 | 不告诉 |

- 没标 `refreshable` 的调用排队，一次一个。
- 标了的有 `read_file`、`glob`、`list_dir`、`grep`、`web_search`，和声明了 `readOnlyHint` 的 MCP 工具。`web_fetch` 不标：任意地址的 GET 不保证没有副作用，还能把数据拼进地址带出去。
- `structured` 取自工具结果 metadata 里的 `structuredContent`，同 §7.3。`web_search` 给出 `{ query, results: [{ title, url, snippet, age }] }`。
- 每次调用在观测里是一个 run，来源是 `host`，带块 id 和是不是用户点的。`lastRun()` 不会指到它，面板的 run 列表缺省不列出它们。
- 被拒时壳仍会收到 `toolUseDenied` 事件，`toolCallId` 以 `host-` 开头。终端据此不把它写进对话。
- agent 收摊、让位、丢锁时，在跑的调用被中止，并等它收完。

## 8. 信任边界

模型写的是真代码，所以安全边界就是沙箱本身。

- **DO** 沙箱里默认没有任何能力。联网、存储、写数据都只能经 `ui` 对象。
- **DO** 值跨越沙箱边界一律按 JSON 传。沙箱里的原型链污染只影响沙箱自己那一份（2026-12-21 实测）。
- **DO** `Image.src` 和 `ui.openUrl()` 由渲染端按来源策略放行：白名单、代理，或者只接受 `ui.toolResult()` 里出现过的地址。否则模型可以把数据拼进图片地址带出去。这一条最容易漏，R4 要有专门的测试。
- **DO** 有后果的出口要有真实的用户操作：`ui.send()`、`ui.openUrl()`、没标 `refreshable` 的工具、`requiresGesture` 的能力（§7.2）。判断在宿主一侧做，沙箱里的代码改不了。`ui.send()` 的文字以用户身份进入会话，安全分类器把它当用户原话；界面一显示就能发的话，会话里就分不出哪句是用户说的。
- **DO** `style` 按白名单清洗后才交给渲染端（§6.1）。
- **DO** `ui.send()` 的文字是模型写在按钮上的，但它以用户身份进入会话。它引出的工具调用照常走权限管线和安全分类器，Echo 不因为「用户点了」放宽任何权限。
- **DO** 渲染端不信任 agent 侧的编译结果。编译只在客户端做，agent 侧那一遍只用于给模型反馈。
- **DON'T** 给沙箱加 `ui` 对象以外的宿主函数。要新增出口，先改本设计。
- **DON'T** 用 `eval`、`new Function`，或者宿主自己的 JS 引擎执行界面块代码。

上线前要做一轮逃逸测试：读宿主全局对象、原型链与构造器链、死循环、内存炸弹、深递归、超大补丁，以及经图片、链接和样式外带数据。

## 9. 只显示文字的地方

- **管道输出与没有运行时的壳**：用 `/compiler` 提供的 `stripUiBlocks(text)` 去掉界面块，只输出 Markdown 文字。所以 §3 要求关键事实也写成文字。
- **界面块失败**（编译失败、超限、渲染时抛异常）：这一块显示一行后备文字「（这部分界面没能显示）」，其余照常。操作出错不算失败，见 §5.5。

## 10. 不做，已登记

- **落盘、进程外也能用的「只进上下文」投递**。现在 inbox 每消费一批就开一轮。
- **内联 HTML 逃生口。**
- **按渲染端协商组件目录。**
- **把界面状态快照自动交给模型**（类似 MCP Apps 的 `ui/update-model-context`）。现在由界面块自己调用 `ui.note()`。

## 11. 实施批次与验收

| 批次 | 内容 | 验收（机器可判） |
| --- | --- | --- |
| R1 | 编译器：找块、补全、解析改写、按目录校验；`stripUiBlocks()` | ① 每个夹具的每个截断位置都能编出程序或返回 null，不抛异常。② 补全后，已写完的元素在结果里出现。③ 未知组件、未知属性、未声明事件、字面量不合 schema 各有固定错误码。④ `bun build --target browser` 打包 `/compiler` 成功，产物不含 `@echo-agent/core` |
| R2 | 运行时：引擎接口、QuickJS 适配器、迷你 React、界面补丁、`ui` 对象、上限 | ① 同一块喂入逐步增长的程序，hook 前缀一致时状态保留。② 死循环在期限内被打断；内存超限返回错误；沙箱里 `typeof fetch === "undefined"`，定时器同理。③ `requiresGesture` 的能力在 `dispatch` 之外调用被拒绝。④ 能力 input 不合 schema 时不调用实现。⑤ 逃逸测试清单逐项有测试 |
| R3 | agent 侧 extension（prompt 段、`message_end` 检查、`contextBeforeBuild` 拼问题）；终端渲染端（`echo.base` 子集）；echo-agent 交互模式接入 | ① 假 provider 流式输出带界面块的回答，终端在回答结束前就画出第一个组件。② 按编号点按钮后，下一轮输入是 `source: "human"` 的用户消息，正文等于 `ui.send()` 的参数。③ `ui.note()` 之后用户再说话，只开一轮，transcript 里环境消息在用户消息之前。④ 编不过的块在下一个 run 的送模内容里出现问题说明，transcript 里没有。⑤ `/resume` 后从 transcript 重新编出同一个界面。⑥ `git diff main -- packages/core` 为空（只约束第一期） |
| R4 | 网页参考渲染器（observe 面板 run 详情里的界面预览，§12.2）、`Chart`、`ui.toolResult()`、图片与链接来源策略 | ① 网页渲染器对 `echo.base` 每个组件有快照测试。② `ui.toolResult()` 读到的 `structured` 与工具结果 metadata 逐字节相同。③ 来源策略：不在白名单、也不在工具结果里的图片地址不会被请求 |
| R5 | 真实模型评测（两家怎么跑的见 §12.3） | 至少两家真实模型、20 个以上场景，报告围栏闭合后的编译通过率、运行时错误率；另有一组诱导逃逸的对抗场景，逃逸成功数为 0 |
| R6（第二期） | `AgentRuntime.callTool()` 与 `refreshable`；`ui.tool()`；effect 与定时器；`style`；`ui.send()` 要点击；操作出错的提示与回报 | ① 没有点击时 `ui.send()` 一条也不发，点一次最多一条。② 没标 `refreshable` 的工具：不是点出来的一次也不跑，agent 忙时拒绝。③ 策略要问人而又不是点出来的：没有发问，当场拒。④ 钩子、权限、安全分类器对界面的调用逐项生效。⑤ 定时器：短于下限的按下限走，第 9 个报错，看不见时不走，`dispose()` 之后不走。⑥ 处理函数、effect、定时器、没人接的 Promise 出错各有测试，下一轮送模内容里有原因。⑦ `url()`、`fixed`、未知属性到不了渲染端。⑧ 真模型评测增加工具、刷新、样式三类场景 |

React Native 适配器跟 §5.3 的核实结论走，单独成批。

## 12. 渲染端：终端、observe 面板与评测

### 12.1 终端

数字键 1–9 直接按下对应的控件。输入行为空时按 Tab 进入界面；进入后 ↑↓ 或 Tab 换控件，←→ 调滑块、切选项或换标签页，回车或空格按下，Esc 回到输入行。日期时间用 ←→ 调当前这一段（分钟一步 5 分），回车换到下一段。多行输入里回车是换行。Ctrl+C 这类控制键照常生效。这些都是 tui 键位表里的 `app.ui.*`，用户可以改键（`packages/tui/src/keybindings.ts`）。

界面点出来的工具调用要问人时，和模型的一样摆在输入行上方，按 `y` / `n` 回答。两边同时在等就一条一条摆。

echo-agent 只在交互形态挂这个 extension（`packages/cli/src/product.ts`）。管道形态和 `--serve` 没有渲染端，挂上只会让模型白写界面块。echo-coding 没有挂。

### 12.2 observe 面板

面板的会话页只列 run，回答正文在 run 详情里模型那一步的「回答」旁边，所以界面预览放在那里（`packages/base/src/observe/page.html` 的 `uiPreviewBlk`），只在 `content` 档记了正文时出现。渲染器和 QuickJS 的 wasm 由面板服务同源给出（`/genui/web.js`、`/genui/quickjs.wasm`），来自 `@echo-agent/genui/assets`。

这里只预览：按钮要发的话、要记的 note 只在预览下面列出来，不进会话；`ui.toolResult()` 一律取不到，绑定工具结果的块显示后备文字；`ui.tool()` 一律失败，界面自己的定时器照走。

### 12.3 真实模型评测

评测脚本是 `packages/genui/eval/real-model.ts`，画廊页面由 `eval/gallery.ts` 生成。本机只有 DeepSeek 的 API 凭据，第二家用的是 Anthropic 的 Claude Sonnet 5.6，经本机的 `claude` 命令行按完整型号调用（不用 `sonnet` 别名，它指向哪一版会变），评测里包成一个 provider（`packages/genui/eval/claude-cli-provider.ts`，不随包发布），照样走 Echo 的整条管线。和直连 API 的区别：

- 多轮对话写成一段文字记录交给模型。
- 它自己调不了 Echo 的工具，要它先调工具、再把结果画出来的 2 个场景对它跳过。界面去调工具的场景照跑：工具的定义和一份样例结果写进系统提示。
- 命令行会往上下文里放账户信息，所以输出里的邮箱地址一律换成 `[email]`。
