# 生成式 UI 推倒重来：模型在回答里写 JSX 与 JS，Echo 流式编译、QuickJS 沙箱执行、渲染端原生绘制

> 状态:implemented · 提出并拍板 2026-12-21（用户，设计对话中，原话见下）· 实现 2026-12-21（PR #71）· 实现时补的 12 条细化 2026-12-21 用户拍板，见「实现时补的细化」· 落地 `packages/genui/`、`packages/tui/src/genui.ts`、`packages/cli/src/product.ts`、`packages/base/src/observe/` · 设计见 [生成式 UI](../../design/generative-ui.md) · 取代 2026-12-19 的方案（已由 PR #69 整体回滚；旧设计稿与旧决策记录「生成式 UI 做进 Echo」的全文在 git 提交 `e55d9c1` 里）

## 现状（拍板前）

2026-12-19 的方案已经实现了 G1–G3 并合进 main，`@echo-agent/genui` 0.15.0 已发到 npm。那套方案是：受限 JSX 编译成 Echo 自有的 IR，由解释器求值；组件目录归 agent；客户端用「当前用户」的凭据取数；写入绕过 agent、走产品端口，写完再经 inbox 发回执；外加出处类型。2026-12-21 用户指出，它是另一个产品（一一）的 agent 写进来的，偏向一个产品。

同一天先提过一版改写：让 Echo 做 A2UI v1.0 的 agent 端。用户否决了：「我拒绝 A2UI JSON，必须用最先进的方案去做」。随后要求「把原来做的所有东西，先回滚」，即 PR #69，代码树回到 32186dc。

## 不拍板的代价

旧方案已经回滚，Echo 现在没有生成式 UI。方向不定，就没法重做。

## 选项

- **A. 声明式 JSON 协议（A2UI v1.0）。** 用户否决。
- **B. 受限 JSX，由 Echo 的解释器执行。** 这是旧方案的执行方式。模型只能写一个子集，等于要教模型一套方言；每个渲染端都要背一个 Echo 解释器。
- **C. 照 ChatGPT Intelligent UI 的路子。** 模型在回答里写 JSX 加 JS，Echo 流式编译，用真正的 JS 引擎在沙箱里执行，渲染端原生绘制。

## 决定

**C**（2026-12-21 用户拍板）。设计讲解时提了四项细节，用户回复「没问题」，四项按当时的推荐定：

1. **执行引擎用 QuickJS，所有平台同一个引擎。** 网页和终端用 wasm 版，React Native 用原生模块。要加依赖 `quickjs-emscripten`。
2. **界面块写在回答里，不走工具调用。** 这样能边写边出界面，代码不用塞进 JSON 字符串里转义，文字和界面也能穿插。
3. **第一期不改 core。** 界面直接调用 agent 侧的工具放到第二期，单独提案。
4. **第一批渲染端是终端和网页参考渲染器**，网页这个挂在 observe 面板上。

设计稿写成后又定了一项：

5. **编译器用 `acorn` 加 `acorn-jsx` 解析**（用户 2026-12-21：「用 acorn」）。两者都是 MIT 许可、零依赖，能在浏览器和 React Native 里跑。Echo 只自己写流式补全和 JSX 改写。没有采用的另一条路是自己写完整的 JS + JSX 解析器。

对旧方案的检讨里，有几条原则和格式选择无关，用户没有否决，所以保留：

- 组件归渲染端，目录由渲染端发布。
- 事实来自工具：用 `ui.toolResult()` 绑定工具的真实结果，不做出处类型推导。
- 用户操作分「开一轮」和「只进上下文」两种方式回到会话。
- 内核里没有任何产品的端口或业务词。
- Echo 自己的产品先用上。
- 验收能在本仓判定。

## 实现时补的细化

实现时有 12 处和设计初稿写法不同。2026-12-21 用户分三问作答：第 9 条 base 依赖 genui，「留着」；第 12 条 Claude 经命令行调用，「算」满足 R5；其余 10 条，「全部按实现接受」。都已改进设计正文：

1. 流式中途块 id 是临时的 `pending-<序号>`，`message_end` 时换成 `<at>-<序号>`，状态不变。设计 §1。
2. 模型怎么知道工具调用 id：extension 经 `postToolUse` 给带结构化数据的工具结果末尾加一行英文，写明调用 id 和数据形状，这一行写进 transcript。设计 §7.3。
3. JSX 改写成保留名 `__echo_jsx` / `__echo_fragment`，不用 `h`（真模型会把 `h` 遮住）。设计 §4.1。
4. 控制器多了 `blockId`、`snapshot()`、`failure`、`onFailure()`。设计 §5.2。
5. 初稿没列的公开件：`createAnswerView()`、`createSourcePolicy()`、子路径 `/web` 与 `/assets`、`createQuickJSEngine({ wasmBinary })`。设计 §2。
6. prompt 段开头明说没有 `ui` 工具。设计 §3。
7. 终端键位：数字直达、Tab 进入，都是可改键的 `app.ui.*`。设计 §12.1。
8. echo-agent 只在交互形态挂 extension，echo-coding 不挂。设计 §12.1。
9. 包间依赖：tui、echo-agent、base 依赖 genui。base 是为了 observe 面板的界面预览，有页面来要渲染器时才动态 import。设计 §2。
10. 没有待交的 note 时，`createUiSession()` 照常调 `prompt(text, images)`；有待交的 note 才用数组形式。设计 §7.1。
11. observe 面板的界面预览放在 run 详情，只预览、不进会话。设计 §12.2。
12. 第二家真实模型是 Claude Sonnet 5.5，经本机 `claude` 命令行调用：多轮写成文字记录、不能调 Echo 工具（2 个场景跳过）、输出里的邮箱换成 `[email]`。设计 §12.3。

## 后果

- 包名 `@echo-agent/genui` 沿用，代码重写。npm 上的 0.15.0（旧方案）不撤，以后发新版本覆盖（用户 2026-12-21）。
- 新依赖：`quickjs-emscripten`、`acorn`、`acorn-jsx`，三个都已拍板，实现时加进 `packages/genui`。
- 新的包间依赖：`@echo-agent/tui`、`echo-agent`、`@echo-agent/base` 依赖 `@echo-agent/genui`（细化第 9 条）。
- React Native 的 QuickJS 原生模块还没有选定，见设计稿 §5.3。一一作为第三方接入：渲染端和能力由它自己实现，React Native 适配器跟这条核实的结论走。
