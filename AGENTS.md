# AGENTS.md

本文件适用于整个仓库。echo-agent 只有一个 composition root、三条正门：产品与 CLI 通过 `createEcho()` 装配；加工具、prompt 段、压缩阶段或 hook 就写一条 extension；换壳也是一条 extension，注入 `AgentRuntime` 这个 service。`Agent` 类在 core 内部；`echo.agent` 就是 `AgentRuntime` 协议，见 `docs/decisions/implemented/2026-09-07-agent-class-internal.md`。不要在其他入口复制装配逻辑。

## Pre-release：先把地基做对

**首次 tagged release 后重新审查并删除或改写本节。** 当前没有需要兼容的已发布版本；发现公共 API、package 边界或落盘格式设计错误时，优先修正根因并一次更新所有引用、测试与文档，不加兼容别名或静默 fallback 掩盖问题。

这不代表可以擅自扩大改动：公共 API、持久化格式、跨 package 边界或整体架构要变化时，先列出影响和迁移方式，得到用户确认后再改。

## Repository map

| 路径 | 职责 |
|---|---|
| `packages/core/` | Runtime、engine、provider adapters、状态、记忆、任务与 extension API |
| `packages/cli/` | `echo-agent`：通用 agent 产品，官方 CLI 与交互式 TUI；高层装配的消费者，不认识任何具体产品；挂上 `packages/tools` 的三条工具 extension |
| `packages/mcp/` | `@echo-agent/mcp`：MCP 客户端，实现 core 的 `AgentMcpPort`——经 stdio 或 Streamable HTTP 连 MCP 服务器，把它们的工具注册到 agent 上。只依赖 `packages/core` 与 MCP SDK |
| `packages/genui/` | `@echo-agent/genui`：生成式 UI——模型在回答里写 ```ui 块（JSX + JS），边收边编、在 QuickJS 沙箱里跑、把组件树补丁交给渲染端原生绘制；根入口是 agent 侧 extension（prompt 段、问题回传）与把用户操作送回会话的 `createUiSession`；`/compiler`、`/runtime` 不依赖 core、不碰平台全局，要能进浏览器与 React Native；`/quickjs` 是 QuickJS 引擎，`/web` 是网页参考渲染器。终端渲染端在 `packages/tui`。设计见 `docs/design/generative-ui.md` |
| `packages/tools/` | `@echo-agent/tools`：对外部世界动手的标准工具包——`echo:workspace`（文件与搜索）、`echo:shell`（bash、后台作业、操作系统沙箱）、`echo:web`。不属于任何产品，产品按需挂；只依赖 `packages/core` 与 `packages/base` |
| `packages/coding/` | `echo-coding`：coding agent 产品，与 `echo-agent` 平级、不依赖别的产品。自己拥有 prompt pack `echo:coding`、`echo:worktree` 与权限缺省，挂上 `packages/tools` 的 `echo:workspace` / `echo:shell` / `echo:web` |
| `examples/` | 从 tarball 消费公共 API 的可运行示例 |
| `test/` | 仓库级分发门与文档门 |
| `scripts/` | inventory、文档检查与仓库工具 |

使用 Bun 管理 workspace、运行脚本和测试；不要引入另一套包管理器或 lockfile。

## Tests are evidence, not design authority

- 测试描述当前行为，不自动证明行为正确。设计决定改变时，应同时修改过时实现和测试，并说明为什么。
- 描述“现在做什么”时，以公共类型、实现和可复现行为为证据；描述“应该做什么”时，以用户确认的设计决定为准。
- 设计权威只在本仓：`docs/design/` 是当前设计，`docs/decisions/` 是留痕。本机上的兄弟仓是另外的编辑线——设计问题一律以本仓的文档与代码作答，不取它们的。
- 文档写不通可能是代码问题。如果同一概念存在两个真源、边界无法定义或失败语义冲突，用源码符号链接、具名测试与复现命令列出双方证据，不要替代码编一个自洽故事。
- 只有精确机器判据才能称为“有门守着”；注释、局部测试和 review 习惯只能称为“纪律”。
- 一条事实只保留一个权威归属；其他地方链接它，不复制一份会独立腐烂的说明。

## Writing documentation from source

1. 从读者要完成的动作或要理解的设计问题开始。
2. 从公共入口沿类型、实现、错误路径和测试追踪；不要只读 facade 或注释。
3. 实测命令、环境变量、默认值、生命周期与失败行为。fixture 只能证明 fixture 覆盖的部分，不能冒充真实服务验证。
4. 写清当前行为、设计理由、取舍和失败模式；不要把源码目录换成自然语言复述一遍。
5. 注释和文档写稳定的语义、时序、所有权与安全用法，不保留推理过程或 review 历史。

文档登记与双语规则：

- `docs/docs.manifest.json` 只登记已经存在并明确纳入维护的文档；登记表示受门约束，不表示内容已经批准。计划中的文件放 issue，不放死链占位。
- manifest 标为 bilingual 时，英文 `.md` 与中文 `.zh.md` 的章节、列表、表格和代码块保持同构，代码块逐字一致。
- 两侧语义一致得到确认后才能更新 `.i18n.yaml`：要么人确认过，要么 [`.claude/skills/bilingual-docs/SKILL.md`](.claude/skills/bilingual-docs/SKILL.md) 里的独立回译核对通过、没有未解决的出入。哈希只证明确认后未改动，不证明翻译正确。
- TypeScript 示例必须能独立编译；相对 Markdown 链接必须指向已经存在的目标。
- 源码链接不用行号：声明写 `file.ts#symbol=Qualified.name`，测试写 `file.test.ts#test=<测试标题-slug>`。门只证明锚仍存在，不证明同一符号内部语义没有变化。

## Commands and evidence

```bash
bun install
bun run typecheck
bun test <relevant-test-files>
bun test
bun scripts/docs-lint.ts
bun test test/docs.test.ts test/export-jsdoc.test.ts
```

- 行为改动先跑最小相关测试；不要默认用全仓测试代替定位。
- 公共导出变化跑 API snapshot；package/export/Node-Bun 消费面变化跑 distribution gate。
- provider 请求形状可用 mock/fixture 证明；声称真实 provider 可用必须有真实 API 证据。
- 文档变化跑 docs lint 与文档测试，但门绿不证明技术叙事或翻译语义正确，仍需人工 review。
- 全仓测试用于跨模块改动或最终集成验证，不必在同一状态下重复运行已经通过的检查。

如果基线已红，单独证明本次改动没有新增失败，并报告仍存在的失败；不要修改无关范围换取全绿，也不要把红说成绿。

## Editing and handoff

先读相关实现、测试和当前 diff。保留用户已有改动；删除文件、跨模块重构、改变公共 API / 架构、增删依赖或修改 CI / 构建配置前先征求同意。除非用户明确要求，不 commit、不 push、不发布 package。

交付时说明：改了什么、关键设计判断、实际运行的验证、仍存在的问题。
