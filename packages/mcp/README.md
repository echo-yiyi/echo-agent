# @echo-agent/mcp

Echo's MCP client: it connects Model Context Protocol servers and registers their tools on an
agent. It implements the `AgentMcpPort` that `@echo-agent/core` defines, so core itself carries no
MCP dependency; this package brings the official SDK, `@modelcontextprotocol/client`.

> **Runs on Bun or Node.** Like `@echo-agent/core`, the package ships compiled JavaScript with type
> declarations for Node, and Bun resolves the TypeScript source.

> **Status: `0.x`.** Until `1.0`, a minor version may contain breaking changes.

## What it supports

- **Two transports.** A server with `command` (plus optional `args`, `env`, `cwd`) is started as a
  child process and spoken to over stdio. A server with `url` (plus optional `headers`) is reached
  over Streamable HTTP. Authentication is whatever static headers you give, such as an
  `Authorization` token.
- **Tools only.** Resources, prompts, sampling, elicitation, OAuth and the SSE transport are not
  supported. The client declares no capabilities, so a server that asks it for sampling or
  elicitation is refused.
- **Tool names.** Each tool is registered as `mcp__<server>__<tool>`. Characters outside
  `[a-zA-Z0-9_-]` become `_`, and a name longer than 64 characters is cut and given a hash suffix,
  so two long names stay distinct. Creating the port throws if, after that replacement, two
  server names are the same (`my.server` and `my_server`) or a server name contains `__` or ends
  in `_`: the tool names would no longer say which server a tool belongs to.
- **Deferred tools.** By default the tools are deferred: they are not on the model's menu, their
  names are listed in `tool_search`, and the model loads one before calling it. Pass
  `{ deferred: false }` to put them on the menu directly.

## Use it

```text
import { createEcho } from "@echo-agent/core";
import { createMcpPort } from "@echo-agent/mcp";

const mcp = createMcpPort({
  everything: { command: "npx", args: ["-y", "@modelcontextprotocol/server-everything"] },
  docs: { url: "https://example.com/mcp", headers: { Authorization: "Bearer <token>" } },
});
const echo = await createEcho({ provider, agent: { mcp } });
await echo.start();
for (const r of await mcp.connectAll()) if (!r.ok) console.error(`${r.name}: ${r.error}`);
```

Creating the port only declares the servers; `connectAll()` connects them, in parallel, and one
failing server does not hold up the others. A failure also reaches the agent as a diagnostic, so
`void mcp.connectAll()` does not fail silently. A stdio server's stderr is not printed: its last
2,000 characters are kept and added to the failure message. When a server disconnects, its tools
stay registered but disabled, and a call says the server is disconnected; a server's
`tools/list_changed` notification makes the client fetch the list again. One port serves one
agent, and `echo.stop()` disposes it, which closes every connection and stops the stdio servers.

| Option | Default | Meaning |
|---|---|---|
| `connectTimeoutMs` | `20000` | Starting the process, the handshake and listing the tools, together |
| `callTimeoutMs` | `60000` | One tool call |
| `maxToolsPerServer` | `128` | Tools past this are dropped, with a diagnostic |
| `maxDescriptionChars` | `4096` | Longer tool descriptions are cut |
| `deferred` | `true` | Register the tools as deferred |
| `clientInfo` | `{ name: "echo-agent", version }` | The client identity sent in the handshake |

The `echo-agent` and `echo-coding` commands build this port from `mcpServers` in
`$ECHO_HOME/settings.json`; see the
[repository README](https://github.com/echo-yiyi/echo-agent#readme).

## License

MIT. See [LICENSE](https://github.com/echo-yiyi/echo-agent/blob/main/LICENSE).
