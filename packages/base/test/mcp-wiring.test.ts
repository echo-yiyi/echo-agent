// 装配层接 MCP（2026-12-07，决策 docs/decisions/implemented/2026-12-07-mcp-package.md）：
// 设置里配了服务器才造端口（没配不加载 `@echo-agent/mcp`）；端口经 `echoOptions` 进 `agent.mcp`，与产品 preset 的 agent 选项合在一起；
// 产品自带端口又配了服务器 → fail-loud。管道形态先连后跑的端到端在 `packages/cli/test/cli.test.ts`（bin 级）。

import { expect, test } from "bun:test";
import { kimiProvider, InMemoryCredentialStore, type AgentMcpPort } from "@echo-agent/core";
import { echoOptions, mcpPort } from "../src/cli.ts";
import type { Product } from "../src/product.ts";

const none = { withoutMemory: true, extensionDirs: [], continueLast: false, serve: false };
const credentials = new InMemoryCredentialStore();

test("mcpPort：没配或配了个空表 → 不造端口", async () => {
  expect(await mcpPort({})).toBeUndefined();
  expect(await mcpPort({ mcpServers: {} })).toBeUndefined();
});

test("mcpPort：配了 → 一个端口，服务器已声明、还没连（装配 ≠ 连接）", async () => {
  const port = await mcpPort({ mcpServers: { fs: { command: "npx", args: ["-y", "x"] }, web: { url: "https://example.com/mcp" } } });
  expect(port).toBeDefined();
  expect(port!.list()).toEqual([
    { name: "fs", status: "idle", tools: [] },
    { name: "web", status: "idle", tools: [] },
  ]);
  await port!.dispose();
});

test("echoOptions：端口进 agent.mcp，产品 preset 的 agent 选项照留；不给端口就没有 mcp 这个键", async () => {
  const port = (await mcpPort({ mcpServers: { fs: { command: "npx" } } }))!;
  const authorize = (): { kind: "allow" } => ({ kind: "allow" });
  const product: Product = { name: "p", version: "0", preset: () => ({ agent: { maxIterations: 7, permission: { authorize, askTimeoutMs: null, responder: "none" } } }) };
  const withMcp = echoOptions(product, { interactive: false }, none, kimiProvider(), [], credentials, undefined, true, port);
  expect(withMcp.agent?.mcp).toBe(port);
  expect(withMcp.agent?.maxIterations).toBe(7);
  expect(withMcp.agent?.permission?.authorize).toBe(authorize);

  const without = echoOptions(product, { interactive: false }, none, kimiProvider(), [], credentials, undefined, true);
  expect("mcp" in (without.agent ?? {})).toBe(false);
  await port.dispose();
});

test("echoOptions：产品自带了 MCP 端口、设置里又配了服务器 → 抛错说清楚，不静默丢掉哪一边", async () => {
  const productPort = { attach() {}, connect: async () => ({ ok: true }), connectAll: async () => [], disconnect: async () => {}, list: () => [], dispose: async () => {} } as unknown as AgentMcpPort;
  const product: Product = { name: "has-port", version: "0", preset: () => ({ agent: { mcp: productPort } }) };
  const settingsPort = (await mcpPort({ mcpServers: { fs: { command: "npx" } } }))!;
  expect(() => echoOptions(product, { interactive: false }, none, kimiProvider(), [], credentials, undefined, true, settingsPort)).toThrow(/mcpServers/);
  // 设置里没配：产品的端口照用
  expect(echoOptions(product, { interactive: false }, none, kimiProvider(), [], credentials, undefined, true).agent?.mcp).toBe(productPort);
  await settingsPort.dispose();
});
