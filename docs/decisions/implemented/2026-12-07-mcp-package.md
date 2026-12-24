# MCP 客户端独立成包：`@echo-agent/mcp` 实现 core 的 `AgentMcpPort`，命令行从设置文件接服务器

> 状态:implemented · 提出 2026-12-07 · 拍板 2026-12-07（用户批准实现方案，经主会话转达；实现时补的三条细化见「实现时补的细化」，2026-12-07 用户拍板）· 实现 2026-12-07 · 2026-12-09 补第 10 条（Node 能用，用户拍板）· 落地 `packages/mcp/`、`packages/base/src/settings.ts` / `cli.ts`、`scripts/release.ts`、`test/distribution-gate.test.ts`

**给谁看**：要让 agent 用上 MCP 服务器工具的人（产品方、命令行使用者），和改 MCP 接线的人。假设已知 core 的 MCP 端口（[`AgentMcpPort`](../../../packages/core/src/mcp/port.ts#symbol=AgentMcpPort)）与 [工具独立成包](2026-11-15-tools-package.md) 定下的依赖方向。

**一句话**：core 只定义 MCP 端口；连服务器的实现住新包 `@echo-agent/mcp`，只依赖 core 与官方 v2 客户端 SDK。命令行读 `$ECHO_HOME/settings.json` 的 `mcpServers`，配了才造端口交给 `createEcho`；服务器的工具注册成 `mcp__<服务器>__<工具>`，缺省是延迟工具。

## 现状（拍板前）

- core 有端口没实现：`Agent` 构造时调 `mcp.attach()`、收摊时调 `mcp.dispose()`、`state.mcp` 取 `mcp.list()`，但本仓没有任何 `AgentMcpPort` 的实现，产品与命令行都接不了 MCP 服务器。core 里两处注释还指向不存在的东西（`connectAllMcp()`、`mcp/stdio`）。
- 前身仓库有一份基于 v1 SDK（`@modelcontextprotocol/sdk`）的实现。它只当可复用的代码看，不是设计依据。

## 决定

1. **独立成包**：`packages/mcp`（`@echo-agent/mcp`），依赖恰好是 `@echo-agent/core` 与 `@modelcontextprotocol/client`。
   - 不进 core：core 零运行时依赖是一道门（[三字段恒空](../../../packages/core/test/zero-runtime-deps.test.ts#test=echo-agentcore-的运行时依赖三字段恒空)）。
   - 不进 tools：tools 的隔离消费门断言它的依赖恰好是 core 与 base；挂一个协议 SDK 进去，只想要文件和 shell 工具的产品也得装上整套 MCP 协议栈。
   - 依赖方向变成 `core ← mcp ← base ← tools / tui ← 产品`。base 依赖它，但只在设置里配了服务器时才动态 import（[`mcpPort`](../../../packages/base/src/cli.ts#symbol=mcpPort)）。
2. **用 v2 的 `@modelcontextprotocol/client`，钉死 `2.4.0`**。版本协商用 SDK 的缺省。不用 v1 的 `@modelcontextprotocol/sdk`：1.32.2 有 17 个直接运行时依赖，其中 express、hono、cors 这些是服务端才用的；v2 拆出来的客户端包是 7 个。
3. **工具名 `mcp__<服务器>__<工具>`**：字符集外的换成 `_`，超过 64 个字符的截断并缀哈希（[`mcpToolName`](../../../packages/mcp/src/adapter.ts#symbol=mcpToolName)）。64 与字符集是 Anthropic 和 OpenAI 两家 API 对工具名的共同上限。
   - 服务器名换完字符后不许撞名（`my.server` 与 `my_server`），不许含 `__`、不许以 `_` 结尾：这几种情况下工具名分不清是哪台的，后连上的那台工具会被逐件跳过、服务器却报 ready。造端口时就拒（[`serverNamesProblem`](../../../packages/mcp/src/adapter.ts#symbol=serverNamesProblem)），命令行随之启动失败、退出码 1。
4. **缺省注册成延迟工具**（`deferred: true`）：不上模型菜单，名字列在 `tool_search` 里，模型取过 schema 再调。接几台服务器、几十件工具时，schema 全塞进每轮请求会先把上下文吃掉。`createMcpPort(servers, { deferred: false })` 可关。
5. **v1 范围**：只接工具；传输只有 stdio 与 Streamable HTTP；鉴权只有配置里写死的请求头。客户端不声明任何能力，服务器反过来要 sampling、elicitation、roots 一律拒。
6. **设置键 `mcpServers`**：`$ECHO_HOME/settings.json` 里 `名字 → { command, args?, env?, cwd? }`（stdio）或 `{ url, headers? }`（Streamable HTTP）。
   - 可带 `type: "stdio" | "http"`，好让别处现成的配置直接粘过来。`type: "sse"` 明确拒，说 SSE 不支持。
   - 条目里认不出的键照留，写回时不抹。
   - 形状不对的处理与其余设置键相同：口信点名哪一台、哪里不对，整份设置按没有处理，不挡启动。
7. **三种形态什么时候连**：交互形态在 `echo.start()` 之后 `void mcp.connectAll()`，后台连，不挡第一屏。管道形态先连完再交 prompt，连不上的在 stderr 说一行（`[mcp] <名字> 没连上：…`），退出码不受影响；等待中 Ctrl-C 就不等了、不交 prompt。`--serve` 先连完再吃 inbox：`echo.start({ activation: "deferred" })` 只恢复、拿锁（叫醒方等的是锁，不被这段等待拖住），连完再 `echo.start()` 激活，那一下才开始消费 inbox。
8. **连接上限管整段**：`connectTimeoutMs`（缺省 20 秒）从起进程、握手一直管到拉完工具清单。只管握手的话，握手成功、卡在 `tools/list` 的服务器会落到 SDK 的缺省 60 秒上。
9. **stdio 服务器的 stderr 不直通终端**：直通会把服务器的日志打进 TUI 的画面。末尾 2000 个字符留着，连接失败与意外断开时拼进诊断与返回的错误里。
10. **Bun 与 Node 都能用**（2026-12-09 补）：照 core 的做法发编译产物——`exports` 的 `bun` 支指源码，`types` / `import` / `default` 指 `dist/`，`prepack` 用 `tsconfig.build.json` 编出来。本包是 core 端口的实现，core 能在 Node 上用，接 MCP 的人也该能；源码里没有任何 Bun API。
   - 0.14.0 发出时只给了 Bun：照 tools 的包模板写了「Requires Bun」（tools 用 `Bun.Glob` / `Bun.spawn`，是真约束；本包不是），Node 装上 import 不了。用户 2026-12-09 指出后改。
   - 构建读 core 的 dist 类型（`customConditions: []`，不把 core 源码拉进编译），所以 core 得先 build。发布脚本的 `ORDER` 与分发门都先打 core 的包。

## Non-Goals

- 不做 OAuth、SSE 传输、resources、prompts、sampling、elicitation、经 MCP 发 skill。
- 不读项目级配置文件（例如工作区里的 `.mcp.json`）：只认 `$ECHO_HOME/settings.json`。
- 不做断线自动重连：断开后工具禁用，等宿主再 `connect()`。
- 不给命令行加管理 MCP 的子命令或界面：改设置文件、重开会话。
- 不改 core 的端口形状，core 这边只改了注释。

## 实现时补的细化

方案原文没写、实现时补的。前两条原列「待拍板」，2026-12-07 用户说「按推荐来」接受现状；第三条是代码审查后用户当天拍板改的。

- **管道形态与 `--serve` 先连后跑**（决定第 7 条后半）：方案原文只说三处都 `connectAll()`。管道只跑一轮，后台连的话那一轮模型多半看不到 MCP 工具，所以实现成等连完再交 prompt。`--serve` 被叫醒就是为了处理 inbox 里那条消息，理由相同，代码审查后也改成先连完再吃 inbox。两者最坏都多等一个 `connectTimeoutMs`（各台并发连）；等的时候 Ctrl-C 当场不等。
- **产品自带端口又配了服务器 → 启动失败**：产品 preset 已经给了 `agent.mcp`，设置文件里又有 `mcpServers` 时，[`echoOptions`](../../../packages/base/src/cli.ts#symbol=echoOptions) 抛错说清楚，不静默丢掉哪一边。目前没有产品自带端口。
- **收摊不等在途连接耗到上限**（[`disposeMcp`](../../../packages/mcp/src/harness.ts#symbol=disposeMcp)）：原来收摊先等在途连接自己落定，管道形态卡在一台不回话的服务器上时 Ctrl-C 要等约 20 秒才退。现在每次连接带一个取消开关，握手与拉清单都跟它赛跑；收摊拉下全部开关（含被顶替的旧代），各连接当场作废、关掉自己的 client 与 transport，收摊等它们关完再返回——「不留孤儿子进程」照旧成立。实测（真实进程，`sleep 777` 当服务器）：SIGINT 到退出 20.7 秒 → 2.07 秒，子进程已结束。

## 已知代价

- 多一个发布包：发布顺序、分发门、版本锁步各多一项。它在 npm 上还不存在，第一次发版前要先发 `0.0.0` 占位、再配 trusted publishing（见 release skill）。
- base 静态依赖它，所以装任何产品都会装上 MCP SDK 与它的 7 个依赖，哪怕没配服务器。只是不配就不加载。
- 设置文件里 `mcpServers` 写错时，整份设置按没有处理；之后命令行自己写一次设置（切模型、记住信任的工作区），会只写回读得懂的那份，手写的 `mcpServers` 跟着丢。这是既有的整份取舍，没为这个键开例外。
- 收摊时关 stdio 服务器走 SDK 的关法：先关它的 stdin、等约 2 秒，还没退再发 SIGTERM。读到 stdin 结束也不退的服务器会让退出多等这 2 秒；正常的 MCP 服务器读到 stdin 结束就退。

## 验收

- [mcp 隔离消费](../../../test/distribution-gate.test.ts#test=mcp-隔离消费把-workspace-链接换成-tarball-之后它的-typecheck-与全套单测仍绿)：依赖恰好是 core 与 `@modelcontextprotocol/client`，换成 tarball 后 typecheck 与全套单测仍绿。
- [Node 下真跑](../../../test/distribution-gate.test.ts#test=node装-core-mcp-的-tarball-走-exports-表-import-mcp-真-stdio-连一台-mcp-服务器调一次工具收摊)（决定第 10 条）：装 core 与 mcp 的 tarball，exports 表每条 `dist/` 路径都在，Node 经 exports 表 import、真 stdio 连一台服务器、调一次工具、收摊后进程自己退出。
- [64 字符上限](../../../packages/mcp/test/mcp.test.ts#test=工具名夹在-64-个字符以内两家-api-的上限截断的缀哈希彼此仍不同)、[服务器名有歧义就拒](../../../packages/mcp/test/mcp.test.ts#test=服务器名换成工具名前缀后撞名含-或以-结尾创建端口时就拒说清是哪几台)与[缺省延迟](../../../packages/mcp/test/mcp.test.ts#test=连上工具注册成-mcptool缺省是延迟工具不上菜单toolsearch-取过才上状态-ready带-serverinfo)。
- [经 `createEcho` 的整条路](../../../packages/mcp/test/mcp.test.ts#test=createecho-agent-mcp-statemcp-跟着连接变延迟工具经-toolsearch-取到后真被调用echostop-关掉连接)：`state.mcp` 跟着连接变，延迟工具经 `tool_search` 取到后真被调用，`echo.stop()` 关掉连接。
- 设置：[读回与写回不丢](../../../packages/base/test/settings.test.ts#test=mcp-服务器2026-12-07stdio-与-http-两种可带-type手写进文件读得回切模型写回时整条不丢条目里认不出的键也留着)、[形状不对给口信](../../../packages/base/test/settings.test.ts#test=mcp-服务器形状不对口信点名哪一台哪里不对不抛别的设置照用)。
- 命令行：[没配不造端口](../../../packages/base/test/mcp-wiring.test.ts#test=mcpport没配或配了个空表-不造端口)；[管道形态先连后跑](../../../packages/cli/test/cli.test.ts#test=bin管道形态-settingsjson-里配了-mcpservers-连完才交-prompt第一次模型请求里-toolsearch-已列出-mcp-工具连不上的在-stderr-说一行不改退出码2026-12-07)——把等待去掉，这条就红（实现时实测过）；[`--serve` 先连后吃 inbox](../../../packages/cli/test/cli.test.ts#test=bin--serve-配了-mcpservers-先连完才吃-inbox被叫醒处理的那条消息第一次模型请求里-toolsearch-已列出-mcp-工具)——改之前这条红（实测）。
- 收摊不等在途连接：[服务器不回握手](../../../packages/mcp/test/mcp.test.ts#test=收摊不等在途连接耗到超时服务器不回握手也当场作废关掉-transport不报连接失败)与[旧代卡在起进程上](../../../packages/mcp/test/mcp.test.ts#test=收摊也收被顶替的旧代连接它卡在起进程上也当场作废关掉不等它不留孤儿子进程)都在 1 秒内返回且 transport 已关——改之前两条都等满连接上限（实测）。
- 发布脚本的 `ORDER` 与 `packages/` 下的包一一对应（`scripts/release.ts` 的 `checkComplete`）。
