# echo-agent

English | [中文](README.zh.md)

An agent runtime and two products built on it: `echo-agent`, the general agent, and `echo-coding`, the coding agent. Assemble a runtime, extend one with your own tools and prompt, or put a different shell in front of it; the same agent runs interactively and through a Unix pipe.

> **Status: `0.x`, published on npm.** Until `1.0`, a minor version may contain breaking changes; pin an exact version if you depend on the runtime API.

## Quick start

The two commands run on [Bun](https://bun.sh/); install it first. The default provider is Kimi.

```bash
bun add -g echo-agent
MOONSHOT_API_KEY=sk-... echo-agent
```

In a terminal, the command opens the interactive UI. With redirected stdin, the whole of stdin is one prompt and the command makes one run, so `cat task.md | echo-agent` hands over the task in one piece; model text goes to stdout and operational output goes to stderr. Empty stdin is an error and exits with 1.

```bash
printf 'Introduce yourself in one sentence.\n' |
  MOONSHOT_API_KEY=sk-... echo-agent
```

To try it without installing, run `bunx echo-agent`. `npm install -g echo-agent` also works as long as Bun is on your `PATH`: the executable is TypeScript with a Bun shebang. The shebang turns off Bun's own loading of `.env` and `bunfig.toml` from the current directory, so starting it inside a repository does not by itself run that repository's code or take its settings; put credentials in the environment or in `$ECHO_HOME/credentials.json`, not in a project's `.env`. Where `env` has no `-S` option (BusyBox, as on Alpine), start it with `bun --no-env-file --config=/dev/null <path to echo-agent.ts>`.

Each session is its own state root: `$ECHO_HOME/sessions/<session-id>`, or `~/.echo/sessions/<session-id>` when `ECHO_HOME` is unset. Its conversation log, inbox, task list, schedules and lock all live there, so two sessions run side by side without fighting over a lock. Memory and skills are shared across sessions and live one level up, at `$ECHO_HOME`. Use `--state-dir <path>` to put session directories somewhere else.

## Two products

The repository ships two commands on the same runtime. They are siblings: neither depends on the other. `echo-agent` is the general agent; `echo-coding` has the same tools and adds a coding identity, coding conduct and git worktree isolation. Both are assembled from `@echo-agent/base` and pick the same terminal shell, `@echo-agent/tui`.

| | `echo-agent` | `echo-coding` |
|---|---|---|
| Capabilities | Memory, tasks, schedule, and skills (built into core), plus file read/write, search, shell and web | All of the above, plus coding conduct and git worktree isolation |
| Tools | Core's `echo:*` builtins plus `echo:workspace`, `echo:shell` and `echo:web` | The same, plus `echo:worktree` |
| Command | `echo-agent` | `echo-coding` |

The file, search, shell and web tools live in `@echo-agent/tools` and belong to no product; both commands mount them. A product owns its identity section, its conduct section, its own extensions and its executable; the launcher parts, the host capabilities and the pipe shell come from `@echo-agent/base`, and the interactive form is whichever `Shell` implementation its executable hands in. A third-party product builds on this runtime the same way — and one that draws its own interface depends on `@echo-agent/base` alone, without installing a terminal library.

```bash
bun add -g @echo-agent/coding
MOONSHOT_API_KEY=sk-... echo-coding
```

Both commands accept the same options (`--help`). In the interactive UI, the runtime's safety classifier has the model check every tool call not known to be safe against what you asked for before it runs, and asks you only when it keeps blocking or cannot run; turn it on or off with `"safetyClassifier"` in `$ECHO_HOME/settings.json`. With `"sandbox": true` in the same file, both commands run shell commands in an OS sandbox that can write only inside the working directory, temporary directories and package caches; it is off by default, because the usual setup already runs the whole agent inside a container. Through a pipe nothing is checked by default and both commands run every tool without asking — treat either one there as a script that may run commands and change files in the current directory.

## Use the CLI

See every option with:

```bash
echo-agent --help
```

Select a provider with `--provider`; override its default model with `--model`.

| Provider | Credential environment variable |
|---|---|
| `kimi` | `MOONSHOT_API_KEY` or `ECHO_LLM_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `openai` | `OPENAI_API_KEY` or `ECHO_LLM_API_KEY` |
| `zai` | `ZAI_CODING_CN_API_KEY`, `ZHIPU_API_KEY`, or `ECHO_LLM_API_KEY` |
| `minimax` | `MINIMAX_API_KEY` or `ECHO_LLM_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |

The MiniMax adapter is covered by fixtures but has not yet been exercised against the live service. The `anthropic` provider (Claude, over the Anthropic Messages API) is covered by fixtures and has only been run against the live service a handful of times.

Use repeatable `--extensions <directory>` flags to choose the extension search directories; with no flag, the CLI searches `./extensions` but loads what it finds only in a trusted workspace, because loading an extension runs its code. The first time the interactive UI meets extensions in an untrusted directory it lists the files and asks once, and remembers a yes in `$ECHO_HOME/settings.json`; piped and `--serve` runs skip them and say so on stderr. Naming the directory with `--extensions` counts as trusting it. Pass `--no-memory` to omit Memory and Dream, or `--observe content` to record model text and tool payloads in the observation database (it defaults to `metadata`: shapes and counts only).

Every launch starts a new session. `--continue` resumes the latest session of this command in the current directory; `--resume <id>` resumes a specific one. A session belongs to a directory and a command, so `echo-agent` and `echo-coding` never share a conversation even in the same directory, and a resumed session announces how many messages it brought back.

To give both commands the tools of MCP servers, list the servers under `"mcpServers"` in `$ECHO_HOME/settings.json`. An entry with `command` (and optional `args`, `env` and `cwd`) starts the server as a child process and talks to it over stdio; an entry with `url` (and optional `headers`, for example a fixed `Authorization` token) connects over Streamable HTTP. Each tool appears as `mcp__<server>__<tool>`, with characters outside `[a-zA-Z0-9_-]` replaced by `_`; the command refuses to start if, after that replacement, two server names are the same (`my.server` and `my_server`) or a server name contains `__` or ends in `_`. These tools are deferred: the model sees their names in `tool_search` and loads one before calling it. The interactive UI connects in the background after start-up. A piped run first connects to all of them (in parallel, giving each server at most 20 seconds), reports on stderr any server it could not connect to, and only then sends the prompt; `--serve` likewise finishes connecting before it reads its inbox. Only tools are supported: no OAuth, no SSE transport, and no MCP resources or prompts.

```json
{
  "mcpServers": {
    "everything": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"] },
    "docs": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer <token>" } }
  }
}
```

## See what a run did

Every run writes a record of itself as documents under `observability/` in the session state root: run boundaries, the reply / turn / attempt nesting, each model generation and tool call, and the capability facts behind them (memory, tasks, schedules, inbox). `--observe <policy>` chooses how much is kept. Both `echo-agent` and `echo-coding` delete records older than 30 days, across all sessions, each time they start; copy out what you want to keep longer. The runtime itself deletes nothing unless you call `expireObservations()`.

| Policy | What is written |
|---|---|
| `off` | Only that the run happened: its start and end, how it ended, and what it was assembled from |
| `metadata` (default) | Shapes and counts only — no model text, tool arguments, or results |
| `content` | The above plus model text, thinking, tool arguments and results, **in plaintext on disk** |

The `observe` subcommand reads what is already on disk. It never starts an agent and never takes the session lock, so it can read a session that is currently running — it sees the part that has been committed:

```bash
echo-agent observe last          # the most recent run, as text
echo-agent observe show <run-id>
echo-agent observe health        # where the observation store is, and how much is in it
echo-agent observe serve         # local read-only panel, Ctrl+C to stop
```

`observe serve` opens a panel that polls the database while the agent runs. With no `--session <id>` every subcommand covers all sessions at once, so one panel watches the whole cluster. In piped mode the run ends by printing `[run] <run-id>` to stderr; that is the id to pass to `observe show`.

Observation never blocks a run: if its records cannot be written the run still completes, and the result does not mention it; use `observe show <run-id>` to see whether a run was recorded. [`docs/design/observability.md`](docs/design/observability.md) covers the record format, the two lanes, the failure semantics, and what is not built yet.

## Use the runtime

Install the runtime into your project. It ships compiled JavaScript and runs on Bun or Node:

```bash
bun add @echo-agent/core    # or: npm install @echo-agent/core
```

`createEcho()` is the high-level composition root. It wires persistence, memory, tasks, and extensions, while lifecycle remains explicit:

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

Answer text can carry a label from the provider. A text block marked `phase: "commentary"` is a note written while the work is still going on, and `phase: "final_answer"` marks the answer itself. The `text_start` event carries the same label, and a label that arrives late or changes comes on `text_end`, so a client can show notes as temporary status. The labels come from OpenAI's Responses API and from the Claude models that report progress updates. When a provider gives no label, `phase` is absent and Echo does not guess one. `textWithoutCommentary(message)` returns a message's text without the blocks marked as commentary.

`createEcho()` is the one place a runtime is put together, so a host starts there. An extension is how you add tools, prompt sections, compaction stages, or hooks to a running agent: it declares what it injects and what it provides, and the host owns its lifetime, so it can be unmounted without leaving anything behind. A shell is an extension too, one that injects the `AgentRuntime` service and renders it. The `Agent` class stays inside core: `echo.agent` is the `AgentRuntime` protocol, the same object a shell extension receives, and `start()` / `stop()` live on `echo`. Much of the class exists to carry host-only wiring; everything a third party needs is on the extension API.

`echo.send()` returns the run id alongside the outcome, and `echo.observations` reads the same journal the `observe` subcommand reads — `getRun()`, `lastRun()`, `listRuns()`, `snapshot()` and `subscribe()`. Set the capture policy with `createEcho({ observation: { capture: "content" } })`. To read a state root without starting a runtime, `openObservationReader({ stateRoot })` opens a read-only connection that takes no lock; close it when done. Observation never holds up the agent: records are encoded and written on a separate observation thread, so `send()` and `stop()` return without waiting for them, and a run whose records cannot be written still completes. Before moving or deleting a state root after `stop()`, await `echo.observations.flush()`. How long records are kept is up to the product: call `expireObservations({ stateRoot, rule })` whenever it decides to.

## Packages

| Package | Role |
|---|---|
| `@echo-agent/core` | Runtime, engine, provider adapters, persistence, memory, tasks, and the extension API |
| `@echo-agent/mcp` | MCP client: connects MCP servers over stdio or Streamable HTTP and registers their tools on the agent, as the implementation of core's `AgentMcpPort`. Depends on core and the official MCP SDK only |
| `@echo-agent/genui` | Generative UI: the model writes JSX and JavaScript in ```ui blocks inside its answer; they are compiled as they stream, run in a QuickJS sandbox, and drawn natively by a renderer. Includes the agent-side extension, a web reference renderer, and the QuickJS engine; the terminal renderer is in `@echo-agent/tui`. Its compiler and runtime do not depend on core |
| `@echo-agent/base` | Assembly layer: the product contract, launcher parts, host capabilities (credentials, settings, project instructions, the observe panel) and the pipe shell. No terminal dependency |
| `@echo-agent/tools` | Standard tool packs any product can mount: `echo:workspace` (files and search), `echo:shell` (bash, background jobs and the OS sandbox) and `echo:web` (fetch and search). Depends on core and base only |
| `@echo-agent/tui` | Terminal shell: the interactive TUI and first-run setup, packaged as the terminal implementation of the shell port |
| `echo-agent` | General agent product: its identity and conduct sections, its `Product`, and the `echo-agent` command. It mounts the three tool packs from `@echo-agent/tools` |
| `@echo-agent/coding` | Coding agent product: its identity and conduct sections, its permission policy, the `echo:worktree` extension, and the `echo-coding` command. It mounts the three tool packs from `@echo-agent/tools` |

Runnable consumers live in [`examples/`](examples/): a real-provider hello world, a credential-free scripted agent, and extension auto-discovery. The distribution test packs the workspaces, installs the tarballs in clean projects, type-checks all three examples, and runs the two credential-free ones with Bun; Node runs a generated smoke script against the installed package instead (the hello example needs a real key, so it is only type-checked).

## Repository layout

| Path | Contents |
|---|---|
| [`packages/core/`](packages/core/) | `@echo-agent/core` runtime and SDK |
| [`packages/mcp/`](packages/mcp/) | `@echo-agent/mcp` MCP client |
| [`packages/genui/`](packages/genui/) | `@echo-agent/genui` generative UI |
| [`packages/base/`](packages/base/) | `@echo-agent/base` assembly layer |
| [`packages/tools/`](packages/tools/) | `@echo-agent/tools` standard tool packs |
| [`packages/tui/`](packages/tui/) | `@echo-agent/tui` terminal shell |
| [`packages/cli/`](packages/cli/) | `echo-agent`: the general agent product |
| [`packages/coding/`](packages/coding/) | `echo-coding`: the coding agent product, its prompt pack, its worktree extension and the command |
| [`examples/`](examples/) | Executable package consumers |
| [`test/`](test/) | Repository-level distribution and documentation checks |

## Development

```bash
bun install
bun run typecheck
bun test
bun packages/cli/bin/echo-agent.ts       # run echo-agent from source
bun packages/coding/bin/echo-coding.ts   # run echo-coding from source
```

## Acknowledgements

- [Pi](https://github.com/earendil-works/pi), whose `pi-tui` package provides the terminal UI foundation used by the official CLI.
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), whose open architecture and documentation informed this project's design and documentation work.

## License

Copyright © 2026 echo-yiyi.

echo-agent is released under the [MIT License](LICENSE). You may use it privately or commercially, copy it, modify it, distribute it, and sublicense it. If you distribute the software or a substantial portion of it, you must retain the original copyright and license notice.

The software is provided as-is, without warranty. Third-party components remain subject to their own licenses. If this summary differs from the license text, the [`LICENSE`](LICENSE) file controls.
