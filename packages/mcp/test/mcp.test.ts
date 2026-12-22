// MCP 客户端的判据：名字净化、结果映射、连接生命周期、延迟披露，以及经 `createEcho()` 装进 agent 后真被调用。
//
// 连接逻辑只认 core 的 `McpHost`，所以大部分用例拿一个裸 `ToolMap` 当宿主，配手写的假传输（按 JSON-RPC 回
// initialize / tools/list / tools/call）——不起进程、不碰网络。HTTP 那条起一个本机的 Bun.serve。

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEcho,
  createProvider,
  createProviderStreams,
  HookRuntime,
  toolOk,
  type AgentMessage,
  type Diagnostic,
  type Echo,
  type ModelTool,
  type Provider,
  type ResourceChange,
} from "@echo-agent/core";
import type { McpHost } from "@echo-agent/core/mcp";
import { activeTools, registerTool, resolveTool, visibleTools, type ToolMap } from "@echo-agent/core/tools";
import { scriptedDialect, textTurn, toolTurn, type ScriptedTurn } from "@echo-agent/core/testing";
import { clampName, mapCallResult, mcpToolName, sanitizeDescription } from "../src/adapter.ts";
import { createMcpPort, createMcpRuntime } from "../src/runtime.ts";
import type { McpTransportLike } from "../src/types.ts";
import { MCP_TOOL_NAME_MAX } from "../src/index.ts";

const modelTool = (name: string): ModelTool => ({
  kind: "model",
  name,
  label: name,
  description: "d",
  parameters: {},
  execute: async () => toolOk("m"),
});

/** 裸宿主：一个 ToolMap + 三条回调各记一份。 */
function bareHost(): { host: McpHost; tools: ToolMap; changes: ResourceChange[]; reports: Diagnostic[]; delivered: AgentMessage[] } {
  const tools: ToolMap = new Map();
  const changes: ResourceChange[] = [];
  const reports: Diagnostic[] = [];
  const delivered: AgentMessage[] = [];
  return {
    tools,
    changes,
    reports,
    delivered,
    host: { tools, onChanged: (c) => void changes.push(c), report: (d) => void reports.push(d), deliver: (m) => void delivered.push(m) },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const listChanged = (t: McpTransportLike): void => void t.onmessage?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
const ctx = { runId: "r", turnId: "t", toolCallId: "c", workspace: "/", sessionId: null, iteration: 0 };

/* ══════════ 名字净化：一台野服务器不能废掉整个 agent ══════════ */

test("工具名：非法字符换掉、加 mcp__<服务器>__ 前缀", () => {
  expect(mcpToolName("fs", "weather.get")).toBe("mcp__fs__weather_get");
  expect(mcpToolName("f s", "读文件")).toBe("mcp__f_s_____"); // 空格与中文逐字符换成 _（分隔的 __ 之后是三个 _）
  expect(mcpToolName("fs", "")).toBe("mcp__fs__tool");
});

test("工具名夹在 64 个字符以内（两家 API 的上限），截断的缀哈希、彼此仍不同", () => {
  expect(MCP_TOOL_NAME_MAX).toBe(64);
  const a = mcpToolName("a-very-long-server-name-for-testing", `get_${"x".repeat(80)}_alpha`);
  const b = mcpToolName("a-very-long-server-name-for-testing", `get_${"x".repeat(80)}_beta`);
  for (const n of [a, b]) {
    expect(n.length).toBeLessThanOrEqual(64);
    expect(n).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(n.startsWith("mcp__a-very-long-server-name-for-testing__get_")).toBe(true);
  }
  expect(a).not.toBe(b);
  // 恰好 64 的不动，65 的才截
  const exact = `mcp__s__${"y".repeat(64 - "mcp__s__".length)}`;
  expect(clampName(exact)).toBe(exact);
  expect(clampName(`${exact}z`).length).toBe(64);
});

test("描述限长 + 剥控制字符（保留换行）", () => {
  expect(sanitizeDescription(undefined, 100)).toBe("");
  expect(sanitizeDescription("a\u0000b\u001fc\nd", 100)).toBe("abc\nd"); // 用转义写：真实控制字节会让 git 把文件判成二进制
  expect(sanitizeDescription("x".repeat(50), 10)).toContain("truncated");
});

/* ══════════ 结果映射：五种内容一种都不能丢 ══════════ */

test("mapCallResult 覆盖五种内容 + structuredContent", () => {
  const r = mapCallResult({
    content: [
      { type: "text", text: "正文" },
      { type: "image", data: "AAA", mimeType: "image/png" },
      { type: "audio", data: "BBB", mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "file:///a", text: "资源正文" } },
      { type: "resource_link", uri: "file:///b", name: "b" },
    ],
    structuredContent: { ok: 1 },
  });
  expect(r.content).toContain("正文");
  expect(r.content).toContain("audio content"); // 不静默丢
  expect(r.content).toContain("资源正文");
  expect(r.content).toContain("resource link file:///b");
  expect(r.images?.length).toBe(1);
  expect(r.metadata).toEqual({ structuredContent: { ok: 1 } });
});

test("isError 直接对应", () => {
  expect(mapCallResult({ content: [{ type: "text", text: "炸了" }], isError: true }).isError).toBe(true);
});

/* ══════════ 声明与连接 ══════════ */

test("声明 ≠ 连接：attach 前后都能读快照，idle、零工具", () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport() } });
  expect(port.list()).toEqual([{ name: "fs", status: "idle", tools: [] }]);
  const h = bareHost();
  port.attach(h.host);
  expect(port.list().map((s) => s.status)).toEqual(["idle"]);
  expect(h.tools.size).toBe(0);
});

test("连上：工具注册成 McpTool，缺省是延迟工具（不上菜单，tool_search 取过才上）；状态 ready、带 serverInfo", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["read", "write"] }) } });
  const h = bareHost();
  port.attach(h.host);
  expect(await port.connectAll()).toEqual([{ ok: true, name: "fs", tools: 2 }]);

  const t = h.tools.get("mcp__fs__read");
  expect(t?.kind).toBe("mcp");
  expect(t?.deferred).toBe(true);
  expect(t?.kind === "mcp" ? [t.server, t.remoteName] : []).toEqual(["fs", "read"]);
  // 菜单里没有它们（没加载过）；加载过的才上
  expect(visibleTools(h.tools, new Set()).map((x) => x.name)).toEqual([]);
  expect(visibleTools(h.tools, new Set(["mcp__fs__read"])).map((x) => x.name)).toEqual(["mcp__fs__read"]);

  const [snap] = port.list();
  expect(snap?.status).toBe("ready");
  expect(snap?.tools).toEqual(["mcp__fs__read", "mcp__fs__write"]);
  expect(snap?.serverInfo).toEqual({ name: "fake-server", version: "1.0.0" });
  expect(h.changes.filter((c) => c.source === "mcp").map((c) => c.action)).toEqual(["activated", "added"]);
  await port.dispose();
});

test("deferred: false 时注册成常驻工具", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["read"] }) } }, { deferred: false });
  const h = bareHost();
  port.attach(h.host);
  await port.connectAll();
  expect(h.tools.get("mcp__fs__read")?.deferred).toBeUndefined();
  expect(visibleTools(h.tools, new Set()).map((x) => x.name)).toEqual(["mcp__fs__read"]);
  await port.dispose();
});

test("声明 readOnlyHint 的工具标上 refreshable（界面不用点也能调）；没声明的、声明 false 的都不标", async () => {
  const annotations = { read: { readOnlyHint: true }, write: { readOnlyHint: false, destructiveHint: true } };
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["read", "write", "other"], annotations }) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connectAll();
  expect(["read", "write", "other"].map((n) => h.tools.get(`mcp__fs__${n}`)?.refreshable)).toEqual([true, undefined, undefined]);
  await port.dispose();
});

test("调用：经注册的工具调到服务器，结果映射回来；被中断的调用 resolve 成 error 结果而不是 reject", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["echo"], callDelayMs: 200 }) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connectAll();
  const tool = h.tools.get("mcp__fs__echo")!;

  const ok = await tool.execute({ text: "hi" }, ctx);
  expect(ok).toMatchObject({ isError: false, content: "echo:hi" });

  const ac = new AbortController();
  const pending = tool.execute({ text: "slow" }, { ...ctx, signal: ac.signal });
  ac.abort();
  const aborted = await pending;
  expect(aborted.isError).toBe(true);
  expect(aborted.content).toContain("MCP call failed (fs · echo)");
  await port.dispose();
});

test("工具名超长的服务器：注册进来的名字也夹在 64 以内", async () => {
  const long = "server-with-a-rather-long-name";
  const port = createMcpRuntime({ [long]: { create: () => liveTransport({ tools: [`tool_${"q".repeat(60)}`] }) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connectAll();
  const names = [...h.tools.keys()];
  expect(names.length).toBe(1);
  expect(names[0]!.length).toBeLessThanOrEqual(64);
  await port.dispose();
});

test("tools/list 分页：SDK 走完所有页，一页都不漏", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["a", "b", "c", "d", "e"], pageSize: 2 }) } });
  const h = bareHost();
  port.attach(h.host);
  expect(await port.connectAll()).toEqual([{ ok: true, name: "fs", tools: 5 }]);
  expect([...h.tools.keys()].sort()).toEqual(["mcp__fs__a", "mcp__fs__b", "mcp__fs__c", "mcp__fs__d", "mcp__fs__e"]);
  await port.dispose();
});

test("单台工具数超上限：只接前 N 件，并报一条诊断（不静默丢）", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["a", "b", "c"] }) } }, { maxToolsPerServer: 2 });
  const h = bareHost();
  port.attach(h.host);
  expect(await port.connectAll()).toEqual([{ ok: true, name: "fs", tools: 2 }]);
  expect(h.reports.map((d) => d.code)).toContain("mcp_tools_truncated");
  await port.dispose();
});

test("stdio 配置真走连接路径：命令不存在 → 连接失败可见（返回值 + 诊断 + 状态）", async () => {
  const port = createMcpPort({ fs: { command: "no-such-binary-echo-mcp" } });
  const h = bareHost();
  port.attach(h.host);
  const [r] = await port.connectAll();
  expect(r?.ok).toBe(false);
  expect(h.reports.map((d) => d.code)).toContain("mcp_connect_failed");
  expect(port.list()[0]?.status).toBe("disconnected");
  expect(port.list()[0]?.error).toBeDefined();
  await port.dispose();
});

test("连接失败可见：走 host.report（`void connectAll()` 也不会静默），状态带 error", async () => {
  const port = createMcpRuntime({ fs: { create: () => failingTransport() } });
  const h = bareHost();
  port.attach(h.host);
  await port.connectAll();
  expect(h.reports.some((d) => d.code === "mcp_connect_failed" && d.message.includes("连接失败"))).toBe(true);
  expect(port.list()[0]?.status).toBe("disconnected");
  expect(port.list()[0]?.error).toBeDefined();
  expect(h.changes.filter((c) => c.source === "mcp").map((c) => c.action)).toEqual(["activated", "removed"]);
});

test("连接上限管握手 + 拉清单整段：握手成功、卡在 tools/list 的服务器按上限失败，不等 SDK 的 60 s 缺省", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["ping"], listDelayMs: 5_000 }) } }, { connectTimeoutMs: 150 });
  const h = bareHost();
  port.attach(h.host);
  const started = Date.now();
  const [r] = await port.connectAll();
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(r).toMatchObject({ ok: false, name: "fs" });
  expect(r?.ok === false && r.error).toContain("超时");
  expect(port.list()[0]?.status).toBe("disconnected");
  expect(h.tools.size).toBe(0);
  await port.dispose();
});

test("并发 connect 同一台 → 在途去重，只跑一次", async () => {
  let creates = 0;
  const port = createMcpRuntime({
    fs: {
      create: () => {
        creates += 1;
        return failingTransport();
      },
    },
  });
  port.attach(bareHost().host);
  const [a, b] = await Promise.all([port.connect("fs"), port.connect("fs")]);
  expect(a).toEqual(b);
  expect(creates).toBe(1);
});

test("连接一台没声明的服务器：返回失败，不抛", async () => {
  const port = createMcpRuntime({});
  port.attach(bareHost().host);
  expect(await port.connect("nope")).toEqual({ ok: false, name: "nope", error: "未声明的 MCP 服务器：nope" });
});

test("快照不泄漏活物：client / connecting / generation / config 不出端口", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport() } });
  port.attach(bareHost().host);
  await port.connect("fs");
  for (const s of port.list()) {
    for (const k of ["client", "connecting", "generation", "config", "stderrTail"]) expect(Object.keys(s)).not.toContain(k);
  }
  await port.dispose();
});

/* ══════════ 生命周期 ══════════ */

test("重连不是假成功：断开 → 重连后工具面真的恢复", async () => {
  let starts = 0;
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["ping"], onStart: () => void (starts += 1) }) } });
  const h = bareHost();
  port.attach(h.host);

  expect(await port.connect("fs")).toEqual({ ok: true, name: "fs", tools: 1 });
  expect(activeTools(h.tools).length).toBe(1);

  await port.disconnect("fs");
  expect(activeTools(h.tools).length).toBe(0); // 禁用后退出工作集
  const r = resolveTool(h.tools, "mcp__fs__ping");
  expect(r.ok === false && r.reason === "disabled" ? r.message : "").toContain("disconnected");
  // 补充通道：给模型投一条环境消息
  expect(h.delivered.length).toBe(1);

  expect(await port.connect("fs")).toEqual({ ok: true, name: "fs", tools: 1 });
  expect(activeTools(h.tools).length).toBe(1);
  expect(starts).toBe(2); // 真的重连了，不是复用旧连接
  await port.dispose();
});

test("attach 是 one-shot：同一个端口挂第二个宿主直接 fail-loud", () => {
  const port = createMcpRuntime({ fs: { create: () => failingTransport() } });
  port.attach(bareHost().host);
  expect(() => port.attach(bareHost().host)).toThrow(/已经 attach 过/);
});

// 2026-12-07 review 第 5 条：此前是同步抛（箭头函数先求值 `need()`），签名却说返回 Promise——
// 调用方 `void mcp.connectAll()` 接不住，同步抛直接炸穿调用处。错误要走 Promise 通道。
test("没 attach 就连：fail-loud，错误走 Promise 通道（不是同步抛）", async () => {
  const port = createMcpRuntime({ fs: { create: () => failingTransport() } });
  await expect(port.connectAll()).rejects.toThrow(/尚未 attach/);
  await expect(port.connect("fs")).rejects.toThrow(/尚未 attach/);
  await expect(port.disconnect("fs")).rejects.toThrow(/尚未 attach/);
});

test("dispose 是终态：之后 connect 被拒，transport 工厂不再执行；快照仍可读；幂等", async () => {
  let creates = 0;
  const port = createMcpRuntime({
    fs: {
      create: () => {
        creates += 1;
        return liveTransport();
      },
    },
  });
  port.attach(bareHost().host);
  await port.connect("fs");
  expect(creates).toBe(1);

  await port.dispose();
  await expect(port.connect("fs")).rejects.toThrow(/已收摊/);
  await expect(port.connectAll()).rejects.toThrow(/已收摊/);
  await expect(port.disconnect("fs")).rejects.toThrow(/已收摊/);
  expect(creates).toBe(1);
  expect(port.list().length).toBe(1);
  await port.dispose();
});

test("重连时 tools/list 失败：旧工具保持禁用（原因仍准确），不被删成「未知工具」", async () => {
  let failList = false;
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["ping"], failList: () => failList }) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");
  expect(h.tools.has("mcp__fs__ping")).toBe(true);

  await port.disconnect("fs");
  failList = true;
  const again = await port.connect("fs");
  expect(again.ok).toBe(false); // 拉不到清单就是连接失败，不谎报成功
  expect(h.tools.has("mcp__fs__ping")).toBe(true);
  await port.dispose();
});

test("连接意外断开：状态转 disconnected、工具退出菜单、报诊断，再 connect 是真重连", async () => {
  let t!: McpTransportLike;
  let starts = 0;
  const port = createMcpRuntime({ fs: { create: () => (t = liveTransport({ tools: ["ping"], onStart: () => void (starts += 1) })) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");
  expect(port.list()[0]?.status).toBe("ready");

  t.onclose?.(); // 对端死了——没有任何人在 await
  await sleep(20);

  expect(port.list()[0]?.status).toBe("disconnected");
  expect(port.list()[0]?.error).toBeDefined();
  expect(activeTools(h.tools).length).toBe(0);
  expect(h.reports.map((d) => d.code)).toContain("mcp_disconnected");

  expect(await port.connect("fs")).toEqual({ ok: true, name: "fs", tools: 1 });
  expect(starts).toBe(2);
  expect(activeTools(h.tools).length).toBe(1);
  await port.dispose();
});

test("工具清单变更通知真的被行使：list_changed → 重拉清单、整批换掉", async () => {
  let names = ["ping"];
  let t!: McpTransportLike;
  const port = createMcpRuntime({ fs: { create: () => (t = liveTransport({ tools: () => names })) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");
  expect(h.tools.has("mcp__fs__ping")).toBe(true);

  names = ["pong"];
  listChanged(t);
  await sleep(30);

  expect(h.tools.has("mcp__fs__pong")).toBe(true);
  expect(h.tools.has("mcp__fs__ping")).toBe(false);
  expect(port.list()[0]?.tools).toEqual(["mcp__fs__pong"]);
  await port.dispose();
});

test("重连按所有权卸工具：宿主 replace 过的同名工具不被误删", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["ping"] }) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");
  await port.disconnect("fs");

  registerTool(h.tools, modelTool("mcp__fs__ping"), { replace: true });
  await port.connect("fs");
  expect(h.tools.get("mcp__fs__ping")?.kind).toBe("model");
  await port.dispose();
});

test("onerror 不是连接结束：状态仍 ready，且不泄漏 transport", async () => {
  let made = 0;
  const closed: number[] = [];
  let t!: McpTransportLike;
  const port = createMcpRuntime({
    fs: {
      create: () => {
        const id = made++;
        t = liveTransport({ tools: ["ping"], onClose: async () => void closed.push(id) });
        return t;
      },
    },
  });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");

  t.onerror?.(new Error("网络抖动"));
  await sleep(20);

  expect(port.list()[0]?.status).toBe("ready");
  expect(activeTools(h.tools).length).toBe(1);
  expect(h.reports.map((d) => d.code)).toContain("mcp_transport_error");

  await port.dispose();
  expect(made).toBe(1);
  expect(closed).toEqual([0]);
});

test("连续两个清单变更通知：串行 + 合并，不会旧结果盖新结果", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let names = ["v1"];
  let t!: McpTransportLike;
  const port = createMcpRuntime({
    fs: {
      create: () =>
        (t = liveTransport({
          tools: () => names,
          listDelayMs: 30,
          onList: () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
          },
          onListDone: () => {
            inFlight -= 1;
          },
        })),
    },
  });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");

  names = ["v2"];
  listChanged(t);
  names = ["v3"];
  listChanged(t); // 第二条在第一条还在途时到达
  await sleep(300);

  expect(maxInFlight).toBe(1);
  expect(h.tools.has("mcp__fs__v3")).toBe(true);
  expect(h.tools.has("mcp__fs__v2")).toBe(false);
  await port.dispose();
});

test("disconnect 的 await 期间重连：新连接的清单变更仍然生效", async () => {
  let made = 0;
  let names = ["v1"];
  const ts: McpTransportLike[] = [];
  let releaseClose!: () => void;
  const blockedClose = new Promise<void>((r) => {
    releaseClose = r;
  });
  const port = createMcpRuntime({
    fs: {
      create: () => {
        const id = made++;
        const t = liveTransport({
          tools: () => names,
          // 两代的窗口必须错开：旧代 resync 慢到还在途时新代通知就已经到了
          listDelayMs: id === 0 ? 400 : 0,
          ...(id === 0 ? { onClose: async () => void (await blockedClose) } : {}),
        });
        ts.push(t);
        return t;
      },
    },
  });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs"); // 第 1 代

  listChanged(ts[0]!);
  const disconnecting = port.disconnect("fs"); // close 被阻塞住
  names = ["v2"];
  await port.connect("fs"); // 断开还没落定就重连上了
  names = ["v3"];
  listChanged(ts[1]!);

  releaseClose();
  await disconnecting;
  await sleep(900);

  expect(port.list()[0]?.status).toBe("ready");
  expect(h.tools.has("mcp__fs__v3")).toBe(true);
  await port.dispose();
});

test("disconnect 的收尾不污染已经重连好的状态（末尾不补 removed）", async () => {
  let releaseClose!: () => void;
  const blocked = new Promise<void>((r) => {
    releaseClose = r;
  });
  let made = 0;
  const port = createMcpRuntime({
    fs: {
      create: () => {
        const id = made++;
        return liveTransport({ tools: ["ping"], ...(id === 0 ? { onClose: async () => void (await blocked) } : {}) });
      },
    },
  });
  const h = bareHost();
  port.attach(h.host);

  await port.connect("fs");
  const disconnecting = port.disconnect("fs");
  await port.connect("fs");
  h.changes.length = 0;

  releaseClose();
  await disconnecting;
  await sleep(30);

  expect(h.changes.filter((c) => c.source === "mcp").map((c) => c.action)).toEqual([]);
  expect(port.list()[0]?.status).toBe("ready");
  await port.dispose();
});

test("旧 transport 的迟到 onerror 不污染当前连接的诊断", async () => {
  const ts: McpTransportLike[] = [];
  const port = createMcpRuntime({
    fs: {
      create: () => {
        const t = liveTransport({ tools: ["ping"] });
        ts.push(t);
        return t;
      },
    },
  });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");
  await port.disconnect("fs");
  await port.connect("fs");

  h.reports.length = 0;
  ts[0]!.onerror?.(new Error("old transport late error"));
  await sleep(30);

  expect(h.reports.filter((d) => d.code === "mcp_transport_error")).toEqual([]);
  expect(port.list()[0]?.status).toBe("ready");
  await port.dispose();
});

test("断线禁用只碰自己的工具：宿主 replace 进来的 model tool 不被禁", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["ping"] }) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");

  registerTool(h.tools, modelTool("mcp__fs__ping"), { replace: true });
  await port.disconnect("fs");

  const kept = h.tools.get("mcp__fs__ping");
  expect(kept?.kind).toBe("model");
  expect(kept?.disabled).toBeUndefined();
  expect(activeTools(h.tools).map((x) => x.name)).toContain("mcp__fs__ping");
  await port.dispose();
});

test("并发 dispose：两个调用等的是同一次收摊，不许提前返回", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  let closed = false;
  const port = createMcpRuntime({
    fs: {
      create: () =>
        liveTransport({
          onClose: async () => {
            await blocked;
            closed = true;
          },
        }),
    },
  });
  port.attach(bareHost().host);
  await port.connect("fs");

  const first = port.dispose();
  const second = port.dispose();
  let secondDone = false;
  void second.then(() => {
    secondDone = true;
  });
  await sleep(20);
  expect(secondDone).toBe(false);
  expect(closed).toBe(false);

  release();
  await Promise.all([first, second]);
  expect(closed).toBe(true);
});

/* ══════════ 2026-12-07 review：连接与断开交错、收摊、服务器名、stderr ══════════ */

/** 一个 start() 被挡住的活传输：`release()` 之前握手不开始。拿它把一次连接卡在半路。 */
function gatedTransport(opts: Parameters<typeof liveTransport>[0] = {}): { transport: McpTransportLike; release: () => void; started: Promise<void> } {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let markStarted!: () => void;
  const started = new Promise<void>((r) => {
    markStarted = r;
  });
  const t = liveTransport(opts);
  const start = t.start.bind(t);
  t.start = async () => {
    markStarted();
    await gate;
    await start();
  };
  return { transport: t, release, started };
}

test("拉清单期间被 disconnect：这次连接作废，不以 ready 复活、不注册工具、关掉自己的 client", async () => {
  let listing!: () => void;
  const listStarted = new Promise<void>((r) => {
    listing = r;
  });
  let closed = 0;
  const port = createMcpRuntime({
    fs: { create: () => liveTransport({ tools: ["ping"], listDelayMs: 100, onList: () => listing(), onClose: async () => void (closed += 1) }) },
  });
  const h = bareHost();
  port.attach(h.host);

  const connecting = port.connect("fs");
  await listStarted; // 握手已过，卡在 tools/list 上
  await port.disconnect("fs");
  expect(await connecting).toEqual({ ok: false, name: "fs", error: "连接期间被取消" });
  await sleep(150); // 清单回来之后也不许再注册
  expect(port.list()[0]?.status).toBe("disconnected");
  expect(h.tools.size).toBe(0);
  expect(closed).toBe(1);
  await port.dispose();
});

test("连接中途 disconnect、紧接着再 connect：另起一次真连接，不拿回旧代的「连接期间被取消」", async () => {
  let made = 0;
  const port = createMcpRuntime({
    fs: {
      create: () => {
        made += 1;
        return liveTransport({ tools: ["ping"] });
      },
    },
  });
  const h = bareHost();
  port.attach(h.host);

  const first = port.connect("fs");
  const off = port.disconnect("fs");
  const second = port.connect("fs");
  expect(await second).toEqual({ ok: true, name: "fs", tools: 1 });
  expect(await first).toEqual({ ok: false, name: "fs", error: "连接期间被取消" });
  await off;
  expect(made).toBe(2);
  expect(port.list()[0]?.status).toBe("ready");
  expect(activeTools(h.tools).map((t) => t.name)).toEqual(["mcp__fs__ping"]);
  await port.dispose();
});

test("被顶替的旧代连接后来失败了：不把新连接的状态改成 disconnected、不报连接失败", async () => {
  let made = 0;
  let failOld!: (e: Error) => void;
  let markStarted!: () => void;
  const oldStarted = new Promise<void>((r) => {
    markStarted = r;
  });
  const port = createMcpRuntime({
    fs: {
      create: () => {
        if (made++ > 0) return liveTransport({ tools: ["ping"] });
        return {
          start: () =>
            new Promise<void>((_, reject) => {
              failOld = reject;
              markStarted();
            }),
          send: async () => {},
          close: async () => {},
        };
      },
    },
  });
  const h = bareHost();
  port.attach(h.host);

  const first = port.connect("fs");
  await oldStarted; // 旧代已经在起进程了
  void port.disconnect("fs");
  expect(await port.connect("fs")).toEqual({ ok: true, name: "fs", tools: 1 });
  h.reports.length = 0;
  failOld(new Error("旧进程起不来"));
  expect(await first).toEqual({ ok: false, name: "fs", error: "连接期间被取消" });
  expect(port.list()[0]?.status).toBe("ready");
  expect(h.reports.map((d) => d.code)).not.toContain("mcp_connect_failed");
  expect(activeTools(h.tools).map((t) => t.name)).toEqual(["mcp__fs__ping"]);
  await port.dispose();
});

test("收摊也收被顶替的旧代连接：它卡在起进程上也当场作废、关掉，不等它（不留孤儿子进程）", async () => {
  let made = 0;
  let oldClosed = false;
  let oldStarted!: Promise<void>;
  const port = createMcpRuntime({
    fs: {
      create: () => {
        if (made++ > 0) return liveTransport({ tools: ["ping"] });
        // 永不放行：start() 一直挂着，只能靠收摊作废
        const g = gatedTransport({ tools: ["ping"], onClose: async () => void (oldClosed = true) });
        oldStarted = g.started;
        return g.transport;
      },
    },
  }, { connectTimeoutMs: 3_000 });
  port.attach(bareHost().host);

  void port.connect("fs");
  await sleep(0);
  await oldStarted; // 旧代卡在起进程上
  void port.disconnect("fs");
  expect((await port.connect("fs")).ok).toBe(true);

  const started = Date.now();
  await port.dispose();
  expect(Date.now() - started).toBeLessThan(1_000); // 不等到连接上限
  expect(oldClosed).toBe(true);
});

// 2026-12-07 用户拍板：收摊不再干等在途连接到超时（管道形态卡在一台不回话的服务器上时 Ctrl-C 要等约 20 秒）。
// 作废它、当场关掉它的 transport——关 transport 就结束了 stdio 子进程，「不留孤儿」照样成立。
test("收摊不等在途连接耗到超时：服务器不回握手也当场作废、关掉 transport，不报连接失败", async () => {
  let closed = false;
  const silent: McpTransportLike = {
    async start() {},
    async send() {}, // 起来了，但谁也不回
    async close() {
      closed = true;
      silent.onclose?.();
    },
  };
  const port = createMcpRuntime({ fs: { create: () => silent } }, { connectTimeoutMs: 3_000 });
  const h = bareHost();
  port.attach(h.host);

  const connecting = port.connect("fs");
  await sleep(20); // 握手已发出、等不到回音
  const started = Date.now();
  await port.dispose();
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(closed).toBe(true);
  expect(await connecting).toEqual({ ok: false, name: "fs", error: "连接期间被取消" });
  expect(h.reports.map((d) => d.code)).not.toContain("mcp_connect_failed");
  expect(port.list()[0]?.status).toBe("disconnected");
});

test("收摊走的断开不给模型投「工具不可用」：agent 已在收摊，那条投递只会被拒成一条假诊断", async () => {
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["ping"] }) } });
  const h = bareHost();
  port.attach(h.host);
  await port.connect("fs");
  await port.dispose();
  expect(h.delivered).toEqual([]);
  // 主动 disconnect 照投（模型还在跑，要知道工具暂时没了）
  const port2 = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["ping"] }) } });
  const h2 = bareHost();
  port2.attach(h2.host);
  await port2.connect("fs");
  await port2.disconnect("fs");
  expect(h2.delivered.length).toBe(1);
  await port2.dispose();
});

test("服务器名换成工具名前缀后撞名、含 __ 或以 _ 结尾：创建端口时就拒，说清是哪几台", () => {
  const cfg = { create: () => liveTransport() };
  expect(() => createMcpRuntime({ "my.server": cfg, my_server: cfg })).toThrow(/'my\.server'.*'my_server'.*'my_server'/);
  expect(() => createMcpRuntime({ a__b: cfg })).toThrow(/'a__b'/);
  expect(() => createMcpRuntime({ "a..b": cfg })).toThrow(/'a\.\.b'/); // 净化后才出现的 __ 也算
  expect(() => createMcpRuntime({ a_: cfg })).toThrow(/'a_'/); // 「a_」+「__」+「x」= 「a」+「__」+「_x」
  expect(() => createMcpPort({ "my.server": { command: "x" }, my_server: { command: "y" } })).toThrow(/撞名/);
  // 正常的名字照收
  expect(() => createMcpRuntime({ fs: cfg, "github-mcp": cfg, my_server: cfg })).not.toThrow();
});

test("stdio 服务器的 stderr 按 UTF-8 拼：多字节字符跨两块到达也不乱码", async () => {
  const work = mkdtempSync(join(tmpdir(), "echo-mcp-stderr-"));
  try {
    const script = join(work, "split-stderr.js");
    writeFileSync(
      script,
      [
        'const b = Buffer.from("中文错误", "utf8");',
        "process.stderr.write(b.subarray(0, 4)); // 从「文」的中间切开",
        "setTimeout(() => {",
        "  process.stderr.write(b.subarray(4));",
        "  setTimeout(() => process.exit(1), 50);",
        "}, 50);",
      ].join("\n"),
    );
    const port = createMcpPort({ bad: { command: process.execPath, args: [script] } });
    port.attach(bareHost().host);
    const [r] = await port.connectAll();
    expect(r?.ok).toBe(false);
    expect(r?.ok === false ? r.error : "").toContain("中文错误");
    expect(r?.ok === false ? r.error : "").not.toContain("�");
    await port.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

/* ══════════ Streamable HTTP：静态请求头真送到服务器 ══════════ */

test("HTTP 服务器：带着配置里的请求头握手、拉清单、调工具", async () => {
  const seenAuth: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      seenAuth.push(req.headers.get("authorization"));
      const msg = (await req.json()) as { id?: number; method?: string; params?: { protocolVersion?: string; arguments?: { text?: string } } };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const result =
        msg.method === "initialize"
          ? { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http-fake", version: "2.0.0" } }
          : msg.method === "tools/list"
            ? { tools: [{ name: "shout", description: "upper-cases text", inputSchema: { type: "object" } }] }
            : msg.method === "tools/call"
              ? { content: [{ type: "text", text: (msg.params?.arguments?.text ?? "").toUpperCase() }] }
              : {};
      return Response.json({ jsonrpc: "2.0", id: msg.id, result });
    },
  });
  try {
    const port = createMcpPort({ web: { url: `http://localhost:${server.port}/mcp`, headers: { Authorization: "Bearer test-token" } } });
    const h = bareHost();
    port.attach(h.host);
    expect(await port.connectAll()).toEqual([{ ok: true, name: "web", tools: 1 }]);
    expect(port.list()[0]?.serverInfo).toEqual({ name: "http-fake", version: "2.0.0" });
    const r = await h.tools.get("mcp__web__shout")!.execute({ text: "hi" }, ctx);
    expect(r).toMatchObject({ isError: false, content: "HI" });
    expect(seenAuth.length).toBeGreaterThan(0);
    expect(seenAuth.every((a) => a === "Bearer test-token")).toBe(true);
    await port.dispose();
  } finally {
    await server.stop(true);
  }
});

/* ══════════ 经 createEcho 装进 agent：state.mcp、tool_search、调用、收摊 ══════════ */

let sessionsRoot: string | undefined;
let home: string | undefined;
let savedHome: string | undefined;
const running: Echo[] = [];
afterEach(async () => {
  for (const e of running.splice(0)) await e.stop().catch(() => {});
  if (home !== undefined) {
    if (savedHome === undefined) delete process.env["ECHO_HOME"];
    else process.env["ECHO_HOME"] = savedHome;
    rmSync(home, { recursive: true, force: true });
    home = undefined;
  }
  if (sessionsRoot !== undefined) rmSync(sessionsRoot, { recursive: true, force: true });
  sessionsRoot = undefined;
});

function scripted(turns: ScriptedTurn[]): Provider {
  return createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(scriptedDialect(turns)),
  });
}

test("createEcho({ agent: { mcp } })：state.mcp 跟着连接变；延迟工具经 tool_search 取到后真被调用；echo.stop() 关掉连接", async () => {
  sessionsRoot = mkdtempSync(join(tmpdir(), "echo-mcp-sessions-"));
  home = mkdtempSync(join(tmpdir(), "echo-mcp-home-"));
  savedHome = process.env["ECHO_HOME"];
  process.env["ECHO_HOME"] = home;

  let closed = 0;
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["echo"], onClose: async () => void (closed += 1) }) } });
  const echo = await createEcho({
    provider: scripted([
      toolTurn("c1", "tool_search", { names: ["mcp__fs__echo"] }),
      toolTurn("c2", "mcp__fs__echo", { text: "from-model" }),
      textTurn("done"),
    ]),
    sessionsRoot,
    allowNetwork: false,
    withoutMemory: true,
    extensionDirs: [],
    agent: { mcp: port },
  });
  running.push(echo);
  await echo.start();
  expect(echo.agent.state.mcp.map((s) => s.status)).toEqual(["idle"]);

  await port.connectAll();
  expect(echo.agent.state.mcp.map((s) => [s.name, s.status, s.tools])).toEqual([["fs", "ready", ["mcp__fs__echo"]]]);

  const result = await echo.send("use the echo tool");
  expect(result.outcome.kind).toBe("completed");
  const toolResults = echo.agent.state.messages.filter((m): m is Extract<AgentMessage, { role: "toolResult" }> => m.role === "toolResult");
  expect(toolResults.map((m) => [m.toolName, m.isError])).toEqual([
    ["tool_search", false],
    ["mcp__fs__echo", false],
  ]);
  expect(toolResults[1]?.content).toBe("echo:from-model");

  await echo.stop();
  running.length = 0;
  expect(closed).toBe(1);
});

test("正常收摊不留假诊断：echo.stop() 断开 MCP 时不往已在收摊的 agent 投消息（此前每台多一条 inbox_persist_failed）", async () => {
  sessionsRoot = mkdtempSync(join(tmpdir(), "echo-mcp-sessions-"));
  home = mkdtempSync(join(tmpdir(), "echo-mcp-home-"));
  savedHome = process.env["ECHO_HOME"];
  process.env["ECHO_HOME"] = home;

  const notices: string[] = [];
  const hooks = new HookRuntime();
  hooks.on("notification", (e) => {
    notices.push(e.message);
  });
  const port = createMcpRuntime({ fs: { create: () => liveTransport({ tools: ["echo"] }) }, web: { create: () => liveTransport({ tools: ["get"] }) } });
  const echo = await createEcho({
    provider: scripted([]),
    sessionsRoot,
    allowNetwork: false,
    withoutMemory: true,
    extensionDirs: [],
    agent: { mcp: port, hooks },
  });
  running.push(echo);
  await echo.start();
  expect((await port.connectAll()).map((r) => r.ok)).toEqual([true, true]);

  await echo.stop();
  running.length = 0;
  await sleep(50); // 被拒的投递是异步报出来的
  expect(notices.filter((m) => m.includes("inbox_persist_failed"))).toEqual([]);
});

/**
 * 能**成功握手**的假 MCP 服务器：按 JSON-RPC 回 initialize / tools/list（可分页）/ tools/call。
 * 有它才测得了「连上之后」的生命周期——`failingTransport` 只能测失败路径。
 */
function liveTransport(
  opts: {
    tools?: string[] | (() => string[]);
    onStart?: () => void;
    failList?: () => boolean;
    onClose?: () => Promise<void>;
    /** tools/list 的响应延迟（ms）——有延迟才观察得到并发。 */
    listDelayMs?: number;
    onList?: () => void;
    onListDone?: () => void;
    /** 每页几件；不给 = 一页给完。 */
    pageSize?: number;
    /** tools/call 的响应延迟（ms）。 */
    callDelayMs?: number;
    /** 每件工具带的 annotations（按名字）。 */
    annotations?: Record<string, unknown>;
  } = {},
): McpTransportLike {
  const namesOf = (): string[] => (typeof opts.tools === "function" ? opts.tools() : (opts.tools ?? ["ping"]));
  const t: McpTransportLike = {
    async start() {
      opts.onStart?.();
    },
    async send(message: unknown) {
      const msg = message as { id?: number | string; method?: string; params?: { protocolVersion?: string; cursor?: string; arguments?: { text?: string } } };
      if (msg.id === undefined) return; // 通知不回
      const reply = (result: unknown, delay = 0): void => {
        const deliver = (): void => t.onmessage?.({ jsonrpc: "2.0", id: msg.id, result });
        if (delay > 0) setTimeout(deliver, delay);
        else queueMicrotask(deliver);
      };
      if (msg.method === "initialize") {
        // 回客户端发来的那个版本：一定在它的支持列表里
        reply({ protocolVersion: msg.params?.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake-server", version: "1.0.0" } });
      } else if (msg.method === "tools/list") {
        if (opts.failList?.() === true) {
          queueMicrotask(() => t.onmessage?.({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "拉清单失败" } }));
          return;
        }
        opts.onList?.();
        const all = namesOf();
        const start = msg.params?.cursor === undefined ? 0 : Number(msg.params.cursor);
        const end = opts.pageSize === undefined ? all.length : Math.min(all.length, start + opts.pageSize);
        const page = all.slice(start, end).map((n) => ({ name: n, description: "d", inputSchema: { type: "object" }, ...(opts.annotations?.[n] !== undefined ? { annotations: opts.annotations[n] } : {}) }));
        const payload = { tools: page, ...(end < all.length ? { nextCursor: String(end) } : {}) };
        setTimeout(() => {
          opts.onListDone?.();
          t.onmessage?.({ jsonrpc: "2.0", id: msg.id, result: payload });
        }, opts.listDelayMs ?? 0);
      } else if (msg.method === "tools/call") {
        reply({ content: [{ type: "text", text: `echo:${msg.params?.arguments?.text ?? ""}` }] }, opts.callDelayMs ?? 0);
      } else {
        reply({});
      }
    },
    async close() {
      if (opts.onClose !== undefined) await opts.onClose();
      t.onclose?.();
    },
  };
  return t;
}

/** 一个永远握手不成功的假传输：start 立刻失败，验失败路径不必等连接超时。 */
function failingTransport(): McpTransportLike {
  return {
    async start() {
      throw new Error("假传输：不提供真连接");
    },
    async send() {},
    async close() {},
  };
}
