# echo-agent

[English](README.md) | 中文

一个自主 agent 的运行时，以及基于它的两个产品：通用 agent `echo-agent` 与 coding agent `echo-coding`。可以装配一个 runtime、用自己的工具与 prompt 扩展它，或者给它换一个壳；同一个 agent 既能交互运行，也能接入 Unix 管道。

> **状态：`0.x`，已发布到 npm。** `1.0` 之前，次版本号也可能包含破坏性变更；依赖 runtime API 时请锁定精确版本。

## 快速开始

两个命令运行在 [Bun](https://bun.sh/) 上，请先安装它。默认 provider 是 Kimi。

```bash
bun add -g echo-agent
MOONSHOT_API_KEY=sk-... echo-agent
```

在终端中运行会打开交互界面。stdin 被重定向时，整段 stdin 是一条 prompt，只跑一个 run，所以 `cat task.md | echo-agent` 是把任务整份交过去；模型正文写入 stdout，运行信息写入 stderr。stdin 为空时报错，以 1 退出。

```bash
printf 'Introduce yourself in one sentence.\n' |
  MOONSHOT_API_KEY=sk-... echo-agent
```

不想安装的话可以直接 `bunx echo-agent`。只要 `PATH` 里有 Bun，`npm install -g echo-agent` 也能用：可执行文件是带 Bun shebang 的 TypeScript。shebang 关掉了 Bun 自己对当前目录 `.env` 与 `bunfig.toml` 的加载，所以在一个仓库里启动它，本身不会执行那个仓库的代码、也不会采用那个仓库的设置；凭据放在环境变量或 `$ECHO_HOME/credentials.json` 里，不要放在项目的 `.env` 里。`env` 没有 `-S` 选项的地方（BusyBox，比如 Alpine），用 `bun --no-env-file --config=/dev/null <echo-agent.ts 的路径>` 启动。

每一段会话就是一个独立的状态根：`$ECHO_HOME/sessions/<session-id>`；未设置 `ECHO_HOME` 时是 `~/.echo/sessions/<session-id>`。它的对话账本、inbox、任务清单、闹钟与锁都在那儿，所以两段会话可以并排跑、不抢同一把锁。记忆与技能是跨会话共享的，放在上一层的 `$ECHO_HOME`。用 `--state-dir <path>` 可以把会话目录挪到别处。

## 两个产品

本仓库在同一个 runtime 上提供两个命令。两者平级，互不依赖：`echo-agent` 是通用 agent；`echo-coding` 的工具与它相同，另加编码身份、编码纪律与 git worktree 隔离。两者都由 `@echo-agent/base` 装配起来，并选用同一个终端壳 `@echo-agent/tui`。

| | `echo-agent` | `echo-coding` |
|---|---|---|
| 能力 | 记忆、任务、schedule、skill（core 内建），加文件读写、搜索、shell 与 web | 上述全部，加编码纪律与 git worktree 隔离 |
| 工具 | core 的 `echo:*` builtin，加 `echo:workspace`、`echo:shell` 与 `echo:web` | 同左，再加 `echo:worktree` |
| 命令 | `echo-agent` | `echo-coding` |

文件、搜索、shell 与 web 工具住在 `@echo-agent/tools` 里，不属于任何产品；两个命令都挂了它们。一个产品自己拥有身份段、纪律段、自带的 extension 与可执行文件；启动器部件、宿主能力与管道壳来自 `@echo-agent/base`，交互形态则由它的可执行文件交进来的那个 `Shell` 实现决定。第三方基于这个 runtime 做产品走的是同一条路——自己画界面的产品只依赖 `@echo-agent/base`，不必装一个终端库。

```bash
bun add -g @echo-agent/coding
MOONSHOT_API_KEY=sk-... echo-coding
```

两个命令接受同一套选项（`--help`）。在交互界面里，凡是不确定安全的工具调用，执行前都先由 runtime 的安全分类器让模型对照你的要求判一遍，只有它一再判拦或判不了时才问你；用 `$ECHO_HOME/settings.json` 里的 `"safetyClassifier"` 开关它。在同一个文件里写 `"sandbox": true`，两个命令就把 shell 命令放进操作系统沙箱里跑，只能写当前工作目录、临时目录和包管理器缓存；它缺省不开，因为常见的用法是整个 agent 本来就放在容器里跑。管道形态下缺省什么都不判，两个命令的所有工具都不询问、直接执行——在那里把任何一个都当作会跑命令、会改当前目录文件的脚本来用。

## 使用 CLI

查看全部选项：

```bash
echo-agent --help
```

用 `--provider` 选择 provider；用 `--model` 覆盖该 provider 的默认模型。

| Provider | 凭据环境变量 |
|---|---|
| `kimi` | `MOONSHOT_API_KEY` 或 `ECHO_LLM_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `openai` | `OPENAI_API_KEY` 或 `ECHO_LLM_API_KEY` |
| `zai` | `ZAI_CODING_CN_API_KEY`、`ZHIPU_API_KEY` 或 `ECHO_LLM_API_KEY` |
| `minimax` | `MINIMAX_API_KEY` 或 `ECHO_LLM_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |

MiniMax adapter 目前有 fixture 覆盖，但还没有用真实服务验证。`anthropic` provider（Claude，走 Anthropic Messages API）有 fixture 覆盖，用真实服务只零星跑过几次。

重复传入 `--extensions <directory>` 可以指定 extension 搜索目录；未传时默认搜索 `./extensions`，但只在受信的工作区里加载，因为加载 extension 就是执行它的代码。交互界面第一次在不受信的目录里遇到 extension 时会列出文件问一次，答信任就记进 `$ECHO_HOME/settings.json`；管道与 `--serve` 跳过它们，并在 stderr 说明。用 `--extensions` 点名这个目录即视为信任。用 `--no-memory` 关闭 Memory 与 Dream，或用 `--observe content` 把模型文本与工具参数结果也记进观测库（缺省是 `metadata`：只记形状与计数）。

每次启动都是新的一段会话。`--continue` 续本命令在当前目录的最近一段；`--resume <id>` 续指定的那一段。会话归属于「目录 + 命令」，所以 `echo-agent` 与 `echo-coding` 即使在同一目录里也不会共用一段对话；续上的会话会说明带回了多少条消息。

要让两个命令用上 MCP 服务器的工具，在 `$ECHO_HOME/settings.json` 的 `"mcpServers"` 下列出这些服务器。带 `command`（可选 `args`、`env` 与 `cwd`）的条目把服务器作为子进程启动、经 stdio 与它通信；带 `url`（可选 `headers`，比如一个固定的 `Authorization` token）的条目经 Streamable HTTP 连接。每件工具以 `mcp__<server>__<tool>` 的名字出现，`[a-zA-Z0-9_-]` 以外的字符换成 `_`；换完之后如果两台服务器名相同（`my.server` 与 `my_server`），或某个服务器名含 `__`、以 `_` 结尾，命令拒绝启动。这些工具是延迟工具：模型在 `tool_search` 里看到它们的名字，调用前先加载。交互界面在启动后于后台连接。管道形态先把它们全部连上（并发连，每台服务器最多等 20 秒），在 stderr 报告没连上的服务器，然后才发出 prompt；`--serve` 同样先连完，再读自己的 inbox。只支持工具：不支持 OAuth，不支持 SSE 传输，也不支持 MCP 的 resources 与 prompts。

```json
{
  "mcpServers": {
    "everything": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"] },
    "docs": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer <token>" } }
  }
}
```

## 看一次 run 做了什么

每次 run 都会把自己以文档的形式记进会话状态根下的 `observability/`：run 的起止、回应 / 轮 / 尝试的嵌套、每一次模型生成与工具调用，以及它们背后的能力事实（记忆、任务、闹钟、收件）。记多少由 `--observe <档>` 决定。`echo-agent` 与 `echo-coding` 每次启动都会删掉所有会话里超过 30 天的记录；想留得更久就先复制出来。runtime 本身不删任何东西，除非你调用 `expireObservations()`。

| 档位 | 落盘的内容 |
|---|---|
| `off` | 只记这次 run 发生过：起止、怎么结束的、用什么装配的 |
| `metadata`（缺省） | 只有形状与计数——不含模型文本、工具参数与结果 |
| `content` | 在上面之外，再加模型文本、思考、工具参数与结果，**明文写在盘上** |

`observe` 子命令只读已落盘的记录。它不启动 agent、也不取会话锁，所以正在跑的会话它也能看——看到的是已经提交的那部分：

```bash
echo-agent observe last          # the most recent run, as text
echo-agent observe show <run-id>
echo-agent observe health        # where the observation store is, and how much is in it
echo-agent observe serve         # local read-only panel, Ctrl+C to stop
```

`observe serve` 会开一个面板，在 agent 跑着的时候轮询数据库。不给 `--session <id>` 时每个子命令都覆盖全部会话，所以一个面板就能看整个集群。管道形态跑完会在 stderr 打一行 `[run] <run-id>`，那个 id 就是拿去 `observe show` 的。

观测永远拦不住 run：记录写不进去时 run 照样完成，结果里不会提；用 `observe show <run-id>` 看某次 run 记没记下来。记录格式、两条 lane、失败语义与尚未做的部分，详见 [`docs/design/observability.md`](docs/design/observability.md)。

## 使用 runtime

把 runtime 装进你的项目。它发布的是编译后的 JavaScript，Bun 与 Node 都能运行：

```bash
bun add @echo-agent/core    # or: npm install @echo-agent/core
```

`createEcho()` 是高层 composition root。它装配持久化、记忆、任务和 extensions，但生命周期仍由调用方显式控制：

```ts
import { createEcho, kimiProvider } from "@echo-agent/core";

const echo = await createEcho({ provider: kimiProvider() });

echo.agent.subscribe((event) => {
  if (event.type === "message_update" && event.delta.type === "text_delta") {
    process.stdout.write(event.delta.text);
  }
});

await echo.start();
try {
  await echo.send("Introduce yourself in one sentence.");
} finally {
  await echo.stop();
}
```

回答的正文可以带 provider 给的标记。标了 `phase: "commentary"` 的正文块是活还在进行时写的说明，`phase: "final_answer"` 标的是回答本身。`text_start` 事件带同样的标记，到得晚或者变了的标记在 `text_end` 上给出，所以客户端可以把说明当临时状态显示。这些标记来自 OpenAI 的 Responses API，以及会报告进度更新的 Claude 模型。provider 没给标记时，`phase` 缺席，Echo 不去猜。`textWithoutCommentary(message)` 返回一条消息里除去标了 commentary 的块之后的正文。

`createEcho()` 是装配 runtime 的唯一一处，所以自定义 host 从这里起步。要给运行中的 agent 加工具、prompt 段、压缩阶段或 hook，就写一条 extension：它声明自己注入什么、提供什么，生命周期归 host 管，卸载时不留残骸。壳也是一条 extension，只是它注入的是 `AgentRuntime` 这个 service 并把它渲染出来。`Agent` 类留在 core 内部：`echo.agent` 就是 `AgentRuntime` 协议，和壳 extension 拿到的是同一个对象，`start()` / `stop()` 在 `echo` 上。这个类有相当一部分是为承载 host 专用接线而存在的；第三方需要的一切都在 extension API 上。

`echo.send()` 在返回结果的同时给出 run id，`echo.observations` 读的是 `observe` 子命令读的同一份账本——`getRun()`、`lastRun()`、`listRuns()`、`snapshot()` 与 `subscribe()`。采集档用 `createEcho({ observation: { capture: "content" } })` 设。想在不起 runtime 的情况下读一个状态根，用 `openObservationReader({ stateRoot })` 开一个不取锁的只读连接，用完关掉。观测永远不拖住 agent：记录在单独的观测线程上编码、写盘，所以 `send()` 与 `stop()` 不等它们就返回，记录写不进去的 run 也照样完成。`stop()` 之后要搬走或删掉状态根，先 await `echo.observations.flush()`。记录留多久由产品决定：想清理时调用 `expireObservations({ stateRoot, rule })`。

## Packages

| Package | 职责 |
|---|---|
| `@echo-agent/core` | Runtime、engine、provider adapters、持久化、记忆、任务与 extension API |
| `@echo-agent/mcp` | MCP 客户端：经 stdio 或 Streamable HTTP 连 MCP 服务器，把它们的工具注册到 agent 上，是 core 的 `AgentMcpPort` 的实现。只依赖 core 与官方 MCP SDK |
| `@echo-agent/genui` | 生成式 UI：模型在回答里的 ```ui 块中写 JSX 与 JavaScript，边流式输出边编译，在 QuickJS 沙箱里运行，由渲染端原生绘制。含 agent 侧 extension、网页参考渲染器与 QuickJS 引擎；终端渲染端在 `@echo-agent/tui`。编译器与运行时不依赖 core |
| `@echo-agent/base` | 装配层：产品契约、启动器部件、宿主能力（凭据、设置、项目指令、observe 面板）与管道壳。不依赖任何终端库 |
| `@echo-agent/tools` | 任何产品都能挂的标准工具包：`echo:workspace`（文件与搜索）、`echo:shell`（bash、后台作业与操作系统沙箱）、`echo:web`（取网页与搜索）。只依赖 core 与 base |
| `@echo-agent/tui` | 终端壳：交互 TUI 与首次运行引导，作为壳端口的终端实现打包 |
| `echo-agent` | 通用 agent 产品：身份段与纪律段、它的 `Product`、以及 `echo-agent` 命令。它挂上 `@echo-agent/tools` 的三个工具包 |
| `@echo-agent/coding` | coding agent 产品：身份段与纪律段、它的权限策略、`echo:worktree` 这条 extension，以及 `echo-coding` 命令。它挂上 `@echo-agent/tools` 的三个工具包 |

可运行的消费者在 [`examples/`](examples/) 中：真实 provider 的 hello world、无需凭据的 scripted agent，以及 extension 自动发现示例。分发测试会打包各 workspace，在干净项目中安装 tarball，三个样例都做类型检查，用 Bun 跑其中两个无需凭据的；Node 则另跑一段生成的冒烟脚本验证装好的包（hello 要真 key，只做类型检查）。

## 仓库目录

| 路径 | 内容 |
|---|---|
| [`packages/core/`](packages/core/) | `@echo-agent/core` runtime 与 SDK |
| [`packages/mcp/`](packages/mcp/) | `@echo-agent/mcp` MCP 客户端 |
| [`packages/genui/`](packages/genui/) | `@echo-agent/genui` 生成式 UI |
| [`packages/base/`](packages/base/) | `@echo-agent/base` 装配层 |
| [`packages/tools/`](packages/tools/) | `@echo-agent/tools` 标准工具包 |
| [`packages/tui/`](packages/tui/) | `@echo-agent/tui` 终端壳 |
| [`packages/cli/`](packages/cli/) | `echo-agent`：通用 agent 产品 |
| [`packages/coding/`](packages/coding/) | `echo-coding`：coding agent 产品、它的 prompt pack、它的 worktree extension 与命令 |
| [`examples/`](examples/) | 可执行的 package consumers |
| [`test/`](test/) | 仓库级分发门与文档检查 |

## 开发

```bash
bun install
bun run typecheck
bun test
bun packages/cli/bin/echo-agent.ts       # run echo-agent from source
bun packages/coding/bin/echo-coding.ts   # run echo-coding from source
```

## 致谢

- [Pi](https://github.com/earendil-works/pi)：其 `pi-tui` package 为官方 CLI 提供了终端 UI 基础。
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：其开放的架构与文档为本项目的设计和文档工作提供了参考。

## 许可

Copyright © 2026 echo-yiyi。

echo-agent 使用 [MIT 许可证](LICENSE)。你可以将它用于个人或商业项目，也可以复制、修改、分发或再许可。分发本软件或其实质部分时，必须保留原始版权与许可声明。

本软件按现状提供，不附带任何担保。第三方组件分别适用其自身的许可证。如果本段说明与许可证原文存在差异，以 [`LICENSE`](LICENSE) 文件为准。
