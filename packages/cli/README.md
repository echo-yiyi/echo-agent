# echo-agent

Echo's general agent: the official CLI and interactive TUI. The same agent runs interactively
and through a Unix pipe.

> **Requires [Bun](https://bun.sh/).** The executable is TypeScript with a Bun shebang that keeps Bun
> from loading `.env` and `bunfig.toml` from the current directory (it needs an `env` that supports
> `-S`, which BusyBox does not), and the package exports resolve only under Bun. Node is not supported for this
> package. If you want the runtime as a library on Node, use
> [`@echo-agent/core`](https://www.npmjs.com/package/@echo-agent/core) instead — that one ships
> compiled JavaScript and is covered by a distribution test that installs the tarball into a
> clean project and runs it with Node.

> **Status: `0.x`.** Until `1.0`, a minor version may contain breaking changes.

## Run it

```bash
bun add -g echo-agent
MOONSHOT_API_KEY=sk-... echo-agent
```

Or run it once without installing: `bunx echo-agent`.

In a terminal this opens the interactive UI. With redirected stdin, each input line is one turn;
model text goes to stdout and operational output goes to stderr.

```bash
printf 'Introduce yourself in one sentence.\n' |
  MOONSHOT_API_KEY=sk-... echo-agent
```

See every option with `--help`. Select a provider with `--provider` and override its default
model with `--model`; the default provider is Kimi.

| Provider | Credential environment variable |
|---|---|
| `kimi` | `MOONSHOT_API_KEY` or `ECHO_LLM_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `openai` | `OPENAI_API_KEY` or `ECHO_LLM_API_KEY` |
| `zai` | `ZAI_CODING_CN_API_KEY`, `ZHIPU_API_KEY`, or `ECHO_LLM_API_KEY` |
| `minimax` | `MINIMAX_API_KEY` or `ECHO_LLM_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |

The `anthropic` provider (Claude, over the Anthropic Messages API) is covered by fixtures and has
only been run against the live service a handful of times.

## What this package is

This is the **general** agent: it knows no specific product. It mounts the standard file, search,
shell and web tools from `@echo-agent/tools`. Shell commands run in an OS sandbox only if you set
`"sandbox": true` in `$ECHO_HOME/settings.json` (off by default: the usual setup already runs the
whole agent inside a container), and **through a pipe it runs every tool without asking** — treat it
there as a script that may run commands and change files in the current directory.
Its launcher parts come from `@echo-agent/base` and its terminal shell from `@echo-agent/tui`.
[`@echo-agent/coding`](https://www.npmjs.com/package/@echo-agent/coding) is a sibling product built
from the same two packages, not on top of this one.

Full documentation, the runtime API and the two-product layout are in the
[repository README](https://github.com/echo-yiyi/echo-agent#readme).

## License

MIT. See [LICENSE](https://github.com/echo-yiyi/echo-agent/blob/main/LICENSE).
