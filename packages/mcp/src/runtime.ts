// 把本包的连接逻辑装成 core 认识的 `AgentMcpPort`。
//
// 这是**唯一**跨越 core / 适配器边界的地方——core 只见到端口的六个方法，
// 服务器配置、SDK Client、传输、超时全在这一侧，不进 core 的类型或依赖闭包。

import type { AgentMcpPort, McpConnectOutcome, McpHost, McpServerSnapshot } from "@echo-agent/core/mcp";
import { serverNamesProblem } from "./adapter.ts";
import { addMcpServer, connectAllMcp, connectMcp, disconnectMcp, disposeMcp, type McpContext } from "./harness.ts";
import type { McpMap, McpPortOptions, McpServer, McpServerConfig, McpServerSpec } from "./types.ts";

/**
 * 造一个 MCP 端口，交给 `createEcho({ agent: { mcp } })`。
 *
 * **装配 ≠ 连接**：端口在 agent 构造时 attach，之后由宿主显式 `connectAll()`（交互形态不等它，管道形态等它）。
 * 一个端口只服务一个 agent；agent 收摊时它跟着收（关连接、杀 stdio 子进程）。
 *
 * @param servers 服务器名 → 配置。名字进工具名前缀（`mcp__<名字>__<工具>`）。
 */
export function createMcpPort(servers: Readonly<Record<string, McpServerConfig>>, options?: McpPortOptions): AgentMcpPort {
  return createMcpRuntime(servers, options);
}

/**
 * `createMcpPort` 的实质，多收一种配置：`{ create }` 自造传输。**不从包入口导出**——只给同包的测试注入假服务器。
 */
export function createMcpRuntime(servers: Readonly<Record<string, McpServerSpec>>, options?: McpPortOptions): AgentMcpPort {
  // 服务器名决定工具名前缀：前缀撞了或有歧义，连上之后工具被逐件跳过、服务器却报 ready——在这里就拒
  const nameProblem = serverNamesProblem(Object.keys(servers));
  if (nameProblem !== undefined) throw new Error(nameProblem);
  const table: McpMap = new Map();
  for (const [name, config] of Object.entries(servers)) addMcpServer(table, name, config);
  let ctx: McpContext | undefined;
  let attached = false;
  let disposed = false;
  /**
   * **收摊只做一次，但所有调用者等的是同一次**。只用 `disposed` 布尔量不够：第一个调用把它置 true 后还要等 transport 关闭，
   * 这期间第二个调用会直接拿到一个已 resolve 的 promise——调用方 `await dispose()` 回来时底层连接其实还活着。
   */
  let disposing: Promise<void> | undefined;

  /**
   * 连接类操作的前置闸，两条都 fail-loud：没 attach 就连——工具无处注册，「连上了但没工具」最难查；
   * 收摊后再连——transport 工厂会真的再起一次进程，而没人会再收它。
   */
  const need = (): McpContext => {
    if (disposed) throw new Error("MCP 端口已收摊（dispose 过），不能再连接");
    if (ctx === undefined) throw new Error("MCP 端口尚未 attach 到 agent（把它传给 createEcho({ agent: { mcp } })）");
    return ctx;
  };

  return {
    attach(host: McpHost): void {
      // **one-shot：一个端口只服务一个 agent。** 共享会静默出错：第二次 attach 覆盖 ctx 却沿用同一张服务器表，
      // 于是两个 agent 都显示服务器 ready、工具却只注册进后挂的那个，而任一个收摊都会断掉另一个的连接。
      if (disposed) throw new Error("MCP 端口已收摊（dispose 过），不能再 attach");
      if (attached) throw new Error("这个 MCP 端口已经 attach 过了；一个 createMcpPort() 只服务一个 agent");
      attached = true;
      ctx = { ...host, servers: table, ...(options !== undefined ? { options } : {}) };
    },
    // `async`：闸的错误走 Promise 通道——签名说返回 Promise，调用方 `void mcp.connectAll()` 接不住同步抛
    connect: async (name: string): Promise<McpConnectOutcome> => connectMcp(need(), name),
    connectAll: async (): Promise<McpConnectOutcome[]> => connectAllMcp(need()),
    disconnect: async (name: string): Promise<void> => disconnectMcp(need(), name),
    // attach 之前也能读：`AgentState` 在构造完成前就会被投影一次
    list: (): readonly McpServerSnapshot[] => [...table.values()].map(toSnapshot),
    // 幂等 + 并发安全：重复调用返回同一个 promise，都等到真的收干净为止
    dispose: (): Promise<void> => {
      if (disposing !== undefined) return disposing;
      disposed = true; // 先立终态：收摊过程中不许再 connect
      const target = ctx;
      // **松开 ctx**：它握着宿主的回调与工具面，不放手 agent 就一直被这个端口钉住。快照仍可读（`list()` 走的是 table）。
      ctx = undefined;
      disposing = target === undefined ? Promise.resolve() : disposeMcp(target);
      return disposing;
    },
  };
}

/** 活物 → 只读快照：`client` / `connecting` / `generation` / `config` 不出这一层。 */
function toSnapshot(s: McpServer): McpServerSnapshot {
  return {
    name: s.name,
    status: s.status,
    ...(s.error !== undefined ? { error: s.error } : {}),
    ...(s.connectedAt !== undefined ? { connectedAt: s.connectedAt } : {}),
    tools: [...s.tools],
    ...(s.serverInfo !== undefined ? { serverInfo: { ...s.serverInfo } } : {}),
  };
}
