// MCP 客户端的词汇：服务器怎么配、连接选项、服务器在适配器这一侧的活物。
//
// core 只认识 `AgentMcpPort`（`@echo-agent/core/mcp`）——服务器配置、传输、超时都是这里的词汇，
// 不进 core 的类型与依赖闭包（core 运行时零依赖，`packages/core/test/zero-runtime-deps.test.ts`）。

import { readFileSync } from "node:fs";

/**
 * stdio 服务器：起一个子进程，经它的 stdin / stdout 说 MCP。
 *
 * `env` 是**追加**的：SDK 先放一份安全的缺省环境（`PATH`、`HOME` 等），再盖上这里给的。
 * `type` 可省；写了只能是 `"stdio"`——照抄 Claude Code 的配置时带着它也认。
 */
export type McpStdioServerConfig = {
  readonly type?: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
};

/**
 * Streamable HTTP 服务器。认证只有静态请求头（`headers`，例如 `Authorization: Bearer …`）；没有 OAuth。
 * `type` 可省；写了只能是 `"http"`。
 */
export type McpHttpServerConfig = {
  readonly type?: "http";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
};

/** 一台服务器的配置：与 Claude Code / Cursor 的 `mcpServers` 里每一项同形。按有 `command` 还是有 `url` 区分。 */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

/** SDK `Transport` 的结构性子集：测试里的假传输按它写，不必 import SDK 的类型。 */
export type McpTransportLike = {
  start(): Promise<void>;
  send(message: unknown, options?: unknown): Promise<void>;
  close(): Promise<void>;
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?: ((message: unknown) => void) | undefined;
};

/**
 * 内部用的传输工厂：自己造传输（测试里的假服务器）。**不在公共面上**——`createMcpPort` 只收
 * `McpServerConfig`，这一支只给 `createMcpRuntime`（同包的测试经它注入假传输）。
 */
export type McpCustomServerConfig = { readonly create: () => McpTransportLike };

/** 适配器内部认的配置：公开的两种 + 测试用的自造传输。 */
export type McpServerSpec = McpServerConfig | McpCustomServerConfig;

export type McpStatus =
  /** 已声明，还没连过。 */
  | "idle"
  | "connecting"
  /** 连着，工具可用。 */
  | "ready"
  /**
   * 连过、现在断了（正常关闭或失败，看 `error` 在不在）。
   * 断开时它的工具**只被禁用、不卸掉**——模型这一轮若已点名，`resolveTool()` 给出「服务已断开」而不是「未知工具」。
   * 重连不是把这批放回来：新连接是新 client，旧工具的闭包绑着已关闭的那个，所以重连重新拉清单、整批换掉。
   */
  | "disconnected";

/**
 * 一台 MCP 服务器在适配器这一侧的样子：配置、状态、活的连接都在它身上。
 * 端口的 `list()` 把它投影成 core 的只读快照（`McpServerSnapshot`），活物不出这一层。
 */
export type McpServer = {
  readonly name: string;
  readonly config: McpServerSpec;
  status: McpStatus;
  error?: string;
  connectedAt?: number;
  /** 它注册进来的工具名（已加前缀）：断开时按这份名单禁用，不必反查。 */
  tools: string[];
  serverInfo?: { name: string; version?: string };
  /** 活的连接对象。 */
  client?: unknown;
  /** stdio 子进程 stderr 的末尾：连接失败、意外断开时附进诊断（服务器起不来的原因多半写在这里）。 */
  stderrTail?: () => string;
  /** connect / disconnect 各 ++；异步结果回来时对不上就丢弃（防旧连接的迟到回调）。 */
  generation: number;
  /** 在途的连接：并发 connect 同一台 → 去重。 */
  connecting?: Promise<McpConnectResult>;
  /** 在途连接属于哪一代。期间 disconnect 过（generation 变了）就不再拿它去重——再 connect 要另起一次。 */
  connectingGeneration?: number;
  /** 被另起的新连接顶替掉的旧代连接：它们自己会作废并关掉 client，收摊要等它们落定。 */
  superseded?: Promise<unknown>;
  /** 每次在途连接（含被顶替的旧代）的取消开关：收摊一起拉下，它们当场作废、关掉自己的 transport，不耗到连接上限。 */
  connectAborts?: Set<AbortController>;
  /**
   * 在途的 resync：清单变更通知可能连着来，而 JSON-RPC 响应允许乱序返回——两次 `tools/list` 并发时，
   * 先回的可能是后发那次，旧结果会覆盖新结果。串行跑，配下面的 dirty 位。
   */
  resyncing?: Promise<void>;
  /** 在途期间又来了通知 → 记脏，跑完补拉一次（中间的多次合并成一次，最后一次赢）。 */
  resyncDirty?: boolean;
  /**
   * 在途 resync 属于哪一代连接。没有它，disconnect → reconnect 期间的通知会丢：旧代 resync 还在途时新连接来了通知，
   * 只记进共享的 dirty 位，而旧代收尾时按 generation 不符把 dirty 一并清掉——新连接的那次更新永久消失。
   */
  resyncGeneration?: number;
};

/** 服务器表：名字 → 服务器。 */
export type McpMap = Map<string, McpServer>;

export type McpConnectResult =
  | { ok: true; name: string; tools: number }
  | { ok: false; name: string; error: string };

/** `createMcpPort` 的选项。全部可省，缺省见 `DEFAULT_MCP_OPTIONS`。 */
export type McpPortOptions = {
  /**
   * 连接的超时，管起进程、握手到拉完工具清单整段；工具清单变更后的重拉也用它。
   * 缺省 20 秒——SDK 自己的缺省是 60 秒，一台哑服务器会拖住 `connectAll()`。
   */
  connectTimeoutMs?: number;
  /** 单次工具调用的超时。缺省 60 秒。 */
  callTimeoutMs?: number;
  /** 单台服务器最多注册多少件工具（防一台服务器把上下文撑爆）。缺省 128；超出的丢掉并报一条诊断。 */
  maxToolsPerServer?: number;
  /** 单条工具描述的字符上限（描述是服务器给的半可信文本）。缺省 4096。 */
  maxDescriptionChars?: number;
  /**
   * 注册的工具标不标延迟（`deferred`）。缺省 `true`：不上模型菜单，模型经 `tool_search` 按名或关键词取 schema 后再调——
   * 接几台服务器、几十件工具时，schema 全塞进每轮请求会先把上下文吃掉。
   */
  deferred?: boolean;
  /** 握手时报给服务器的客户端身份。缺省 `{ name: "echo-agent", version: <本包版本> }`。 */
  clientInfo?: { name: string; version: string };
};

/** 选项的缺省值（`clientInfo` 除外，见 `MCP_CLIENT_INFO`）。 */
export const DEFAULT_MCP_OPTIONS: Required<Omit<McpPortOptions, "clientInfo">> = {
  connectTimeoutMs: 20_000,
  callTimeoutMs: 60_000,
  maxToolsPerServer: 128,
  maxDescriptionChars: 4_096,
  deferred: true,
};

const VERSION: string = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** 握手时报给服务器的客户端身份（缺省）。 */
export const MCP_CLIENT_INFO: { readonly name: string; readonly version: string } = { name: "echo-agent", version: VERSION };
