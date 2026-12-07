// 装配层接 MCP（2026-12-07，决策 docs/decisions/implemented/2026-12-07-mcp-package.md）：
// 设置里配了服务器才造端口（没配不加载 `@echo-agent/mcp`）；端口经 `echoOptions` 进 `agent.mcp`，与产品 preset 的 agent 选项合在一起；
// 产品自带端口又配了服务器 → fail-loud。管道形态先连后跑的端到端在 `packages/cli/test/cli.test.ts`（bin 级）。

import { expect, test } from "bun:test";
import { kimiProvider, InMemoryCredentialStore, type AgentMcpPort } from "@echo-agent/core";
import { afterMcpConnected, echoOptions, mcpPort } from "../src/cli.ts";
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

test("mcpPort：服务器名进工具名前缀后撞名 → 拒，说清是哪两台（命令行随之启动失败）", async () => {
  await expect(mcpPort({ mcpServers: { "my.server": { command: "x" }, my_server: { command: "y" } } })).rejects.toThrow(/'my\.server' 与 'my_server'.*撞名/);
});

// 2026-12-07 review 第 3 条：管道形态等连接时不看中止信号，Ctrl-C 要等到连接落定（最坏一个连接超时）才停。
test("管道形态等 MCP 连接时 Ctrl-C：等待当场结束、不交出 prompt", async () => {
  const hung = { connectAll: () => new Promise<never>(() => {}) } as unknown as AgentMcpPort;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const started = Date.now();
  const got: string[] = [];
  for await (const p of afterMcpConnected(hung, "hi", controller.signal)) got.push(p);
  expect(got).toEqual([]);
  expect(Date.now() - started).toBeLessThan(1_000);

  // 起来之前就已经中止了：一样不交
  const already = new AbortController();
  already.abort();
  const got2: string[] = [];
  for await (const p of afterMcpConnected(hung, "hi", already.signal)) got2.push(p);
  expect(got2).toEqual([]);
}, 3_000);

test("管道形态等 MCP 连接：没中止就照常等连完再交 prompt", async () => {
  const port = { connectAll: async () => [{ ok: true, name: "fs", tools: 1 }] } as unknown as AgentMcpPort;
  const got: string[] = [];
  for await (const p of afterMcpConnected(port, "hi", new AbortController().signal)) got.push(p);
  expect(got).toEqual(["hi"]);
});
