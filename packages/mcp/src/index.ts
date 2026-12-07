// `@echo-agent/mcp` 公共面：MCP 客户端，实现 core 的 `AgentMcpPort`（`@echo-agent/core/mcp`）。
//
// 为什么单独一个包：MCP SDK 是一整套协议栈的运行时依赖，而 core 的运行时依赖恒空
//（`packages/core/test/zero-runtime-deps.test.ts`）；工具包 `@echo-agent/tools` 的依赖又被分发门钉成恰好 core 与 base。
// 记录见 docs/decisions/implemented/2026-12-07-mcp-package.md。
//
// 装配形态：
//   const mcp = createMcpPort({ fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] } });
//   const echo = await createEcho({ provider, agent: { mcp } });
//   await echo.start();
//   await mcp.connectAll();

export { createMcpPort } from "./runtime.ts";
export { DEFAULT_MCP_OPTIONS, MCP_CLIENT_INFO } from "./types.ts";
export type { McpHttpServerConfig, McpPortOptions, McpServerConfig, McpStdioServerConfig } from "./types.ts";
/** 工具名的算法：产品要在权限规则或分类器名单里点名某件 MCP 工具时用。 */
export { MCP_TOOL_NAME_MAX, mcpToolName } from "./adapter.ts";
