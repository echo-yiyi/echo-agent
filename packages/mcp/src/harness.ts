// MCP 的操作方法：连接管理 + 工具注入。
//
// **这个文件里全是方法，没有类**：服务器表、宿主面、选项都显式传进来（`McpContext`），
// 配置、状态、活的 client、generation、在途 promise 都在**服务器本体**（`McpServer`）上。
//
// 三条防线（都是真实的坏序列逼出来的）：
//   ① **在途去重**：同名并发 connect 会起两个进程，第二个撞名抛错、把第一个已 ready 的连接标成 disconnected——
//      而它的进程还活着。去重靠 `server.connecting`。
//   ② **收摊收在途**：connect 到一半 dispose，client 还没进表，子进程就活过了 agent。所以收摊先让在途连接当场作废、
//      各自关掉 transport（stdio 子进程随之结束），等它们关完再返回——不干等它们握手到连接上限。
//   ③ **generation 计数**：resync 拿结果期间 disconnect 完成 → 给死服务器重新注册一批工具。

import type { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/client";
import { environmentMessage, errText, type McpTool } from "@echo-agent/core";
import { MCP_KIND, type McpHost } from "@echo-agent/core/mcp";
import { disableTools, registerTool, unregisterTools } from "@echo-agent/core/tools";
import { wrapMcpTool, type McpToolDef } from "./adapter.ts";
import {
  DEFAULT_MCP_OPTIONS,
  MCP_CLIENT_INFO,
  type McpConnectResult,
  type McpMap,
  type McpPortOptions,
  type McpServer,
  type McpServerSpec,
  type McpStatus,
  type McpTransportLike,
} from "./types.ts";

/** 每个操作要的东西：服务器表 + core 给的宿主面（工具面 + 三条回调）+ 选项。显式传，不藏在对象里。 */
export type McpContext = McpHost & {
  servers: McpMap;
  options?: McpPortOptions;
};

type Opts = Required<Omit<McpPortOptions, "clientInfo">> & { clientInfo: { name: string; version: string } };

function optionsOf(ctx: McpContext): Opts {
  return { ...DEFAULT_MCP_OPTIONS, clientInfo: MCP_CLIENT_INFO, ...ctx.options };
}

/** stdio 子进程 stderr 最多留多少字符（只留末尾）。 */
const STDERR_TAIL_CHARS = 2_000;

/* ─────────────── 声明 ─────────────── */

/** 声明一台服务器。**声明 ≠ 连接**——`connectMcp()` 才连。撞名 fail-loud。 */
export function addMcpServer(servers: McpMap, name: string, config: McpServerSpec): McpServer {
  if (servers.has(name)) throw new Error(`MCP 服务器 '${name}' 已声明`);
  const server: McpServer = { name, config, status: "idle", tools: [], generation: 0 };
  servers.set(name, server);
  return server;
}

/* ─────────────── 连接 ─────────────── */

/** 连接：握手 → 拉工具 → 注册。**不抛，返回结果**。已 ready 再调 = 无操作。 */
export function connectMcp(ctx: McpContext, name: string): Promise<McpConnectResult> {
  const server = ctx.servers.get(name);
  if (server === undefined) return Promise.resolve({ ok: false, name, error: `未声明的 MCP 服务器：${name}` });
  // 防线①：同名并发返回同一个 promise——但只认**同一代**的。期间 disconnect 过的那次在途连接
  // 会在下一个检查点作废（「连接期间被取消」），拿它当这次的结果就等于没重连。
  if (server.connecting !== undefined) {
    if (server.connectingGeneration === server.generation) return server.connecting;
    // 旧代的那次另起一次顶掉；它自己作废、关掉自己的 client，收摊会拉下它的取消开关并等它关完（`disposeMcp`）
    const old = server.connecting;
    const before = server.superseded;
    server.superseded = Promise.allSettled([old, before]);
  }
  const p: Promise<McpConnectResult> = doConnect(ctx, server).finally(() => {
    if (server.connecting === p) {
      delete server.connecting;
      delete server.connectingGeneration;
    }
  });
  server.connecting = p;
  // `doConnect` 在第一个 await 之前就把 generation 加过了，此刻的值就是这次连接的那一代
  server.connectingGeneration = server.generation;
  return p;
}

/** 全连，**并发且互不影响**（一个失败或超时不拖累其他——allSettled，不是 all）。 */
export async function connectAllMcp(ctx: McpContext): Promise<McpConnectResult[]> {
  const names = [...ctx.servers.keys()];
  const settled = await Promise.allSettled(names.map((n) => connectMcp(ctx, n)));
  return settled.map((s, i) =>
    s.status === "fulfilled" ? s.value : { ok: false as const, name: names[i] ?? "?", error: errText(s.reason) },
  );
}

async function doConnect(ctx: McpContext, server: McpServer): Promise<McpConnectResult> {
  const name = server.name;
  const opts = optionsOf(ctx);
  if (server.status === "ready") return { ok: true, name, tools: server.tools.length };

  server.status = "connecting";
  delete server.error;
  const generation = ++server.generation;
  announce(ctx, name, "connecting");

  let client: Client | undefined;
  /** 收摊拉下它：握手、拉清单两处等待当场让位（见 `disposeMcp`）。 */
  const abort = new AbortController();
  (server.connectAborts ??= new Set()).add(abort);
  /** 期间 disconnect / dispose 过、或被另起的连接顶替：这次作废。`stderrTail` 与状态都已归新的那一代，一样不碰。 */
  const cancelled = (): boolean => abort.signal.aborted || server.generation !== generation || !ctx.servers.has(name);
  try {
    const created = await createTransport(server.config);
    if (cancelled()) {
      await created.transport.close().catch(() => {});
      return { ok: false, name, error: "连接期间被取消" };
    }
    if (created.stderrTail !== undefined) server.stderrTail = created.stderrTail;
    else delete server.stderrTail;
    // **capabilities 留空 = 拒绝 sampling / elicitation / roots**。不注册任何请求处理器，
    // 服务器反过来发这些请求时 SDK 自动回 method-not-found。
    client = new Client(opts.clientInfo, { capabilities: {} });

    // `connectTimeoutMs` 管的是「握手 + 拉清单」整段：只管握手的话，握手成功却卡在 `tools/list` 的服务器
    // 会落到 SDK 的缺省请求超时（60 s）上，管道形态先连后跑就等不到上限说的那么短
    const deadline = Date.now() + opts.connectTimeoutMs;
    await withTimeout(
      client.connect(created.transport as never, { timeout: opts.connectTimeoutMs }),
      opts.connectTimeoutMs,
      `连接超时（${opts.connectTimeoutMs}ms）`,
      abort.signal,
    );

    // 防线②：await 之后重查——期间可能已被 disconnect / dispose
    if (cancelled()) {
      await client.close().catch(() => {});
      return { ok: false, name, error: "连接期间被取消" };
    }

    // **先拿到完整清单，再卸旧注新**——顺序是承重的，两头都踩过：
    // ① 不卸就撞名：旧工具的 callTool 闭包绑着上一个（已关闭的）client，registerTool 抛错被吞成诊断，
    //    server.tools 随即被覆盖成空、连接却报 ok——重连后工具面永久空（「假成功」）。
    // ② 卸得太早也不行：握手成功但 `tools/list` 失败时，旧工具已经删了，模型再点名只会得到「未知工具」，
    //    而不是准确的「服务已断开」。所以 listAllTools 抛错时走 catch，旧工具原样保持禁用（原因仍准确）。
    const defs = await listAllTools(ctx, server, client, opts, Math.max(1, deadline - Date.now()), abort.signal);
    // 拉清单也是一次 await：期间 disconnect 的话，往下走就会以 ready 复活、把工具注册回去，
    // 而 onclose / onerror / resync 的闭包拿的还是这一代的 generation
    if (cancelled()) {
      await client.close().catch(() => {});
      return { ok: false, name, error: "连接期间被取消" };
    }
    if (server.tools.length > 0) {
      unregisterOwnTools(ctx, server);
      server.tools = [];
    }
    const registered = injectTools(ctx, server, defs, client, opts);

    server.client = client;
    server.status = "ready";
    server.connectedAt = Date.now();
    const info = client.getServerVersion();
    if (info !== undefined) server.serverInfo = { name: info.name, ...(info.version !== undefined ? { version: info.version } : {}) };
    else delete server.serverInfo;
    subscribeToolChanges(ctx, server, client, generation);
    // 连接**意外**掉了要被看见——不装 onclose，服务器死了 state 还显示 ready。
    client.onclose = () => onUnexpectedClose(ctx, server, generation, "连接意外关闭");
    // **onerror ≠ 连接结束**：SDK 里它是传输层错误通知，Streamable HTTP 甚至会在 onerror 之后自己重连。
    // 把它当终态会坏两件事：删掉 `server.client` 却没关那个 client（重连后两个 transport 活着、dispose 只收新的）；
    // resync 在途时出现 status=disconnected 而工具又被注册回来。所以这里**只报诊断**。
    client.onerror = (e: Error) => {
      // 迟到的错误按身份丢弃：旧 transport 断开后仍可能回调，那时报出来会污染**当前这条**连接的诊断
      if (server.generation !== generation || server.client !== client || server.status !== "ready") return;
      ctx.report?.({ code: "mcp_transport_error", message: `MCP 服务器 '${server.name}' 传输报错（连接未必结束）：${errText(e)}` });
    };
    announce(ctx, name, "ready");
    return { ok: true, name, tools: registered };
  } catch (e) {
    // 已被顶替的旧代失败了：状态归新的那一代，不改、不报
    if (cancelled()) {
      await client?.close().catch(() => {});
      return { ok: false, name, error: "连接期间被取消" };
    }
    const error = errText(e);
    server.status = "disconnected";
    server.error = error;
    await client?.close().catch(() => {});
    // 失败必须**可见**：调用方可能 `void connectAll()`，只靠返回值就等于静默失败。
    // stderr 末尾进诊断与返回值（管道形态把返回值打到 stderr），不进快照的 `error`（那里只放一句）
    const detail = `${error}${stderrNote(server)}`;
    ctx.report?.({ code: "mcp_connect_failed", message: `MCP 服务器 '${name}' 连接失败：${detail}` });
    announce(ctx, name, "disconnected");
    return { ok: false, name, error: detail };
  } finally {
    server.connectAborts?.delete(abort);
  }
}

/**
 * 断开：**工具禁用而不是卸掉**——模型这一轮若已点名，`resolveTool()` 给出「服务已断开」，而不是「未知工具」。
 * 禁用不是为了重连时原样放回：重连拿到的是新 client，旧工具的闭包绑着旧的，所以 doConnect 会把这批整个换掉。
 */
export function disconnectMcp(ctx: McpContext, name: string): Promise<void> {
  return disconnect(ctx, name, true);
}

/**
 * `tellModel`：要不要给模型投「工具暂时不可用」。主动断开要投（模型还在跑）；收摊不投——
 * 那时 agent 已在收摊、拒收投递，投了只会被拒成一条假的 `inbox_persist_failed` 诊断。
 */
async function disconnect(ctx: McpContext, name: string, tellModel: boolean): Promise<void> {
  const server = ctx.servers.get(name);
  if (server === undefined || server.status === "idle") return;
  const generation = ++server.generation; // 让在途的 resync / connect 结果作废
  const client = server.client as Client | undefined;
  delete server.client;
  server.status = "disconnected";

  const n = disableOwnTools(ctx, server, disconnectedReason(name));
  await client?.close().catch(() => {});
  // **await 期间可能已经重连上了**：那时再 announce("disconnected") / 投递「工具不可用」
  // 就是拿旧连接的结局去污染新连接的状态。
  if (server.generation !== generation) return;
  announce(ctx, name, "disconnected");
  if (tellModel && n > 0) deliverUnavailable(ctx, name, n);
}

/**
 * 收摊：在途连接（含被顶替掉的旧代）**当场作废**——拉下各自的取消开关，它们不再等握手 / 拉清单，
 * 关掉自己的 client 与 transport（stdio 子进程随之结束）就落定；等它们落定（否则会给已收摊的 agent 留下孤儿子进程），
 * 再逐个断开。断开不给模型投消息（见 `disconnect`）。不干等到连接上限：管道形态卡在一台不回话的服务器上时，
 * Ctrl-C 之后的收摊原来要多等一个 `connectTimeoutMs`（2026-12-07 用户拍板改）。
 */
export async function disposeMcp(ctx: McpContext): Promise<void> {
  for (const s of ctx.servers.values()) for (const a of s.connectAborts ?? []) a.abort();
  const inFlight = [...ctx.servers.values()].flatMap((s) => [s.connecting, s.superseded]).filter((p) => p !== undefined);
  await Promise.allSettled(inFlight);
  await Promise.allSettled([...ctx.servers.keys()].map((n) => disconnect(ctx, n, false)));
}

/* ─────────────── 内部 ─────────────── */

/**
 * 拉全量工具清单。SDK 的 `listTools()` 不带游标时自己走完所有分页（上限 64 页，防游标不收敛），
 * 并把结果写进它的响应缓存——`callTool()` 校验结构化输出读的就是那份。超出单台上限的丢掉并报一条诊断。
 * `timeoutMs` 管整次拉取（含翻页）：连接时是握手剩下的那段，resync 时是一整个连接上限。
 */
async function listAllTools(ctx: McpContext, server: McpServer, client: Client, opts: Opts, timeoutMs: number, signal?: AbortSignal): Promise<McpToolDef[]> {
  const { tools } = await withTimeout(client.listTools(undefined, { timeout: timeoutMs }), timeoutMs, `拉工具清单超时（连接上限 ${opts.connectTimeoutMs}ms）`, signal);
  const defs = tools as unknown as McpToolDef[];
  if (defs.length > opts.maxToolsPerServer) {
    ctx.report?.({
      code: "mcp_tools_truncated",
      message: `MCP 服务器 '${server.name}' 给了 ${defs.length} 件工具，只接前 ${opts.maxToolsPerServer} 件`,
    });
  }
  return defs.slice(0, opts.maxToolsPerServer);
}

function injectTools(ctx: McpContext, server: McpServer, defs: readonly McpToolDef[], client: Client, opts: Opts): number {
  const names: string[] = [];
  for (const def of defs) {
    const tool = wrapMcpTool({
      server: server.name,
      def,
      maxDescriptionChars: opts.maxDescriptionChars,
      deferred: opts.deferred,
      callTool: (remoteName, args, signal) =>
        client.callTool({ name: remoteName, arguments: args }, { ...(signal !== undefined ? { signal } : {}), timeout: opts.callTimeoutMs }),
    });
    try {
      registerTool(ctx.tools, tool);
      names.push(tool.name);
      ctx.onChanged?.({ kind: MCP_KIND, action: "added", name: tool.name, source: `mcp:${server.name}` });
    } catch (e) {
      // **撞名跳过这一件，不中断整场 connect**——否则一台服务器起个已存在的名字就能让整个连接失败
      ctx.report?.({ code: "mcp_tool_skipped", message: `MCP 工具 '${tool.name}'（${server.name}）未注册：${errText(e)}` });
    }
  }
  server.tools = names;
  return names.length;
}

/**
 * 订阅工具清单变更：`notifications/tools/list_changed` → 串行 resync。
 * SDK 在派发给这个处理器之前已经把响应缓存里的旧 `tools/list` 作废，所以 resync 拉到的是新清单。
 */
function subscribeToolChanges(ctx: McpContext, server: McpServer, client: Client, generation: number): void {
  client.setNotificationHandler("notifications/tools/list_changed", () => {
    scheduleResync(ctx, server, generation);
  });
}

/**
 * 连接**意外**断开（进程退出、对端关闭）。不监听的话服务器死了、状态还显示 ready、工具还摆在菜单里，
 * 再 `connect()` 会撞上「已 ready 就无操作」直接假成功。
 *
 * 主动 `disconnectMcp` 也会触发 client.onclose，但那时 generation 已经 ++、status 也已改，下面的判断让它自然返回。
 */
function onUnexpectedClose(ctx: McpContext, server: McpServer, generation: number, reason: string): void {
  if (server.generation !== generation || server.status !== "ready") return;
  delete server.client;
  server.status = "disconnected";
  server.error = reason;
  const n = disableOwnTools(ctx, server, disconnectedReason(server.name));
  // 没人在 await 的断开，只能靠诊断让人知道
  ctx.report?.({ code: "mcp_disconnected", message: `MCP 服务器 '${server.name}' 连接断开：${reason}${stderrNote(server)}` });
  announce(ctx, server.name, "disconnected");
  if (n > 0) deliverUnavailable(ctx, server.name, n);
}

/** 工具禁用原因：模型点到它时看到的就是这句（经 `resolveTool()`），所以用英文。 */
function disconnectedReason(name: string): string {
  return `MCP server '${name}' is disconnected`;
}

/**
 * 补充通道：告诉模型这台服务器的工具暂时不可用。inbox 在 run 进行中不消费，所以它不是主路径——
 * 主路径是工具调用时 `resolveTool()` 给出的准确原因。
 */
function deliverUnavailable(ctx: McpContext, name: string, n: number): void {
  ctx.deliver?.(environmentMessage(`[MCP server ${name} disconnected; its ${n} tool(s) are unavailable for now]`, MCP_KIND, name));
}

/** stdio 子进程 stderr 的末尾，附在诊断后面；没有就是空串。 */
function stderrNote(server: McpServer): string {
  const tail = server.stderrTail?.().trim() ?? "";
  return tail === "" ? "" : `\n服务器 stderr 末尾：\n${tail}`;
}

/**
 * 只认**这台服务器自己的**工具。不能按名字一刀切：断线期间宿主可以用 `registerTool(tools, x, { replace: true })`
 * 顶掉同名工具，那之后这个名字下坐着的是宿主的东西，重连 / 断开时连它一起处理就是越权。
 * 判据是工具自己说它属于谁（`kind === "mcp"` 且 `server` 对得上）。
 */
function ownToolNames(ctx: McpContext, server: McpServer): string[] {
  return server.tools.filter((name) => {
    const t = ctx.tools.get(name);
    return t !== undefined && t.kind === "mcp" && (t as McpTool).server === server.name;
  });
}

function unregisterOwnTools(ctx: McpContext, server: McpServer): void {
  const own = ownToolNames(ctx, server);
  if (own.length > 0) unregisterTools(ctx.tools, own);
}

/** 禁用这台服务器自己的工具，返回禁掉几个。所有权判据与卸载共用一条。 */
function disableOwnTools(ctx: McpContext, server: McpServer, reason: string): number {
  const own = ownToolNames(ctx, server);
  return own.length === 0 ? 0 : disableTools(ctx.tools, own, reason);
}

/**
 * 串行 + 合并地跑 resync。直接 `void resync()` 会让多次通知并发拉清单，而 JSON-RPC 响应允许乱序：
 * 先回来的可能是后发那次，旧结果覆盖新结果。这里保证同一台服务器同一时刻只有一次在途；
 * 期间再来通知只记脏，跑完补一次——中间的 N 次合并成一次，最终落地的一定是最后一次拉到的清单。
 */
function scheduleResync(ctx: McpContext, server: McpServer, generation: number): void {
  // 在途的是**同一代** → 合并：记脏，让那一轮收尾时补拉一次。
  if (server.resyncing !== undefined && server.resyncGeneration === generation) {
    server.resyncDirty = true;
    return;
  }
  // 在途的是**旧代**（disconnect 的 close 期间已经重连上了）：不能把新连接的通知记进它的 dirty 位——
  // 它收尾时会因 generation 不符把 dirty 一并清掉。排在它后面另起一轮，属于自己这一代。
  const prev = server.resyncing;
  server.resyncGeneration = generation;
  server.resyncDirty = false;
  const mine: Promise<void> = (async () => {
    if (prev !== undefined) await prev.catch(() => {});
    do {
      await resync(ctx, server, generation);
      // 读 + 清一起做：期间来的通知在这里被消费掉，合并成下一轮的一次
    } while (takeDirty(server) && server.generation === generation);
  })();
  server.resyncing = mine;
  void mine.finally(() => {
    // 只有「我还是当前那个」才清理——否则会把后来者的在途状态抹掉
    if (server.resyncing === mine) {
      delete server.resyncing;
      delete server.resyncDirty;
      delete server.resyncGeneration;
    }
  });
}

/** 取走脏位（读的同时清零）。写成函数是为了不让 TS 把 `resyncDirty` 窄化成赋值时的字面量。 */
function takeDirty(server: McpServer): boolean {
  const dirty = server.resyncDirty === true;
  server.resyncDirty = false;
  return dirty;
}

/** 防线③：拿到结果时 generation 变了（期间断开或重连过）→ 整批丢弃。 */
async function resync(ctx: McpContext, server: McpServer, generation: number): Promise<void> {
  const client = server.client as Client | undefined;
  if (client === undefined || server.generation !== generation) return;
  try {
    const opts = optionsOf(ctx);
    const defs = await listAllTools(ctx, server, client, opts, opts.connectTimeoutMs);
    if (server.generation !== generation) return;
    unregisterOwnTools(ctx, server);
    injectTools(ctx, server, defs, client, opts);
  } catch (e) {
    ctx.report?.({ code: "mcp_resync_failed", message: `MCP 服务器 '${server.name}' 工具清单同步失败：${errText(e)}` });
  }
}

type CreatedTransport = { transport: McpTransportLike; stderrTail?: () => string };

async function createTransport(config: McpServerSpec): Promise<CreatedTransport> {
  if ("create" in config) return { transport: config.create() };
  if ("url" in config) {
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
    // SDK 没有扁平的 headers 字段——塞进 requestInit
    const transport = new StreamableHTTPClientTransport(
      new URL(config.url),
      config.headers === undefined ? undefined : { requestInit: { headers: { ...config.headers } } },
    );
    return { transport: transport as unknown as McpTransportLike };
  }
  // stdio：动态 import，只用 HTTP 的人不加载 `node:child_process`。`env` 由 SDK 与它的安全缺省环境合并。
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const transport = new StdioClientTransport({
    command: config.command,
    ...(config.args !== undefined ? { args: [...config.args] } : {}),
    ...(config.env !== undefined ? { env: { ...config.env } } : {}),
    ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    // **stderr 不继承**：继承的话服务器的日志直接写到终端上，交互界面会被冲花。
    // 接过来只留末尾一段，连接失败或意外断开时附进诊断——服务器起不来的原因多半在这里。
    stderr: "pipe",
  });
  let tail = "";
  // 按 UTF-8 流式解码：逐块 `toString()` 会把跨块的多字节字符切成乱码。
  // SDK 把它标成 `Stream`，`stderr: "pipe"` 时实际是一个可读流（PassThrough）
  const stderr = transport.stderr as Readable | null;
  stderr?.setEncoding("utf8");
  stderr?.on("data", (chunk: string) => {
    tail = (tail + chunk).slice(-STDERR_TAIL_CHARS);
  });
  return { transport: transport as unknown as McpTransportLike, stderrTail: () => tail };
}

/** 服务器级状态变化在事件流上可见——否则 UI 只看到一串工具级变更，看不到「fs 挂了」。 */
function announce(ctx: McpContext, name: string, status: McpStatus): void {
  ctx.onChanged?.({
    kind: MCP_KIND,
    action: status === "ready" ? "added" : status === "disconnected" ? "removed" : "activated",
    name,
    source: MCP_KIND,
  });
}

/** 等 `p`，最多 `ms`；`signal` 拉下时当场让位（被等的那件事由调用方自己收拾，比如关掉 transport）。 */
function withTimeout<T>(p: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const settle = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  };
  return Promise.race([
    p.finally(settle),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        settle();
        reject(new Error(message));
      }, ms);
      if (signal === undefined) return;
      onAbort = () => {
        settle();
        reject(new Error("连接期间被取消"));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]);
}
