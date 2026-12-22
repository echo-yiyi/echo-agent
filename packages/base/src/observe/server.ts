// `echo-agent observe serve`：本地只读面板。`Bun.serve` 起一个 HTTP 服务，页面轮询 JSON。
//
// 数据面路由，全部走 `SessionObservationReaders`（每段会话一个 read-only reader，不取锁、不起 agent）。
// 页面是三级（2026-11-30）：session 列表 → 一段 session（run / 活动 / 健康）→ run 详情，路由跟着分：
//   GET /                                 页面（术语表内联，零外部资源）
//   GET /api/sessions                     session 列表：每段一行（摘要、计数、最近一条 run、整段的异常合计；读不了的带原因）
//   GET /api/sessions/<id>/runs?limit&cursor
//                                         这一段的一页 run，新的在前，每条带摘要（`RunDigest`：任务、步骤、tokens、异常）
//   GET /api/sessions/<id>/activity?limit 这一段 run 之外的记录（收件 / ack、闹钟、记忆后台……），新的在前
//   GET /api/sessions/<id>/health         这一段的观测目录 / runtime heads / 计数 / 最近 run
//   GET /api/runs/<run-id>                `getRun()` → `RunObservationViewModel`（renderer 的 json 格式，UI 消费同一份 ViewModel）
//   GET /api/runs/<run-id>/digest         这条 run 的摘要（run 详情的异常栏用，与列表同一份定义）
//   GET /api/runs/<run-id>/records/<seq>/content
//                                         那条记录引用的正文（`content` 档的 blob，`RecordContentResponse`）：点开时才读，不进 ViewModel
//   GET /api/health                       会话根、每段的健康、会话清单读不出来的原因、读不了的会话
//   GET /genui/web.js · /genui/quickjs.wasm
//                                         回答里有界面块时，run 详情的「界面预览」按需加载的渲染器与 QuickJS（`@echo-agent/genui/assets`），
//                                         同源、不出网；第一次请求时才加载 genui
// reader 只读 rename 完成的观测文档，页面轮询与正在写的 agent 互不干扰。
//
// 观测库归 session（状态根 = session 目录，2026-09-03），agent 集群里几段并行——面板缺省列出会话根下**全部**有观测的段，
// `--session` 才收窄到一段。`echo-agent` 与 `echo-coding` 缺省共用一个会话根，产品名与 workspace 是把它们分开看的依据。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readContextContent, renderRunObservation, type ContextBuiltContent, type ContextContent, type ObservationBlobRef } from "@echo-agent/core/observability";
import { lexicon } from "./lexicon.ts";
import type { SessionObservationReaders } from "./sessions.ts";

export type ObserveServerOptions = Readonly<{
  readers: SessionObservationReaders;
  /**
   * 缺省只绑 127.0.0.1：这是本机面板，不做鉴权，不能暴露到局域网。
   * 只绑回环挡不住浏览器里的页面：DNS rebinding 能让别的站点的脚本打到 127.0.0.1——所以请求还要过 Host / Origin 白名单
   * （review 2026-09-07），只认自己绑的那个地址与端口。
   */
  hostname?: string;
  /** 0 = 随机端口（测试用）。 */
  port?: number;
}>;

export type ObserveServer = Readonly<{
  url: string;
  port: number;
  /** 只停 HTTP；readers 归调用方关。 */
  stop(): Promise<void>;
}>;

let pageCache: string | undefined;

type GenuiAssets = { script: string; wasm: Uint8Array<ArrayBuffer> };
let genuiAssets: Promise<GenuiAssets | { error: string }> | undefined;
/** 界面预览的渲染器与 wasm：第一次有页面要时才加载 genui，之后进程内复用。加载失败如实回报，不影响面板其余部分。 */
function loadGenuiAssets(): Promise<GenuiAssets | { error: string }> {
  genuiAssets ??= import("@echo-agent/genui/assets")
    .then((m) => m.loadGenuiBrowserAssets())
    .catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
  return genuiAssets;
}

/**
 * 页面 = page.html + 术语表 JSON。配色是页面自带的一组变量（2026-11-30 起不再注入设计系统的 token），
 * 两样都在本包内，运行时不碰网络。
 */
export function observePageHtml(): string {
  if (pageCache !== undefined) return pageCache;
  const html = readFileSync(fileURLToPath(new URL("./page.html", import.meta.url)), "utf8");
  // `</script>` 不会出现在术语表里，但 JSON 里的 `<` 一律转义，页面不因为文案里的字符断掉
  const lex = JSON.stringify(lexicon()).replace(/</g, "\\u003c");
  pageCache = html.replace("/*__LEXICON__*/ null", lex);
  return pageCache;
}

/**
 * `/api/runs/<run-id>/records/<seq>/content` 的回答：
 *   · `context`：`context.built` 还原出的那次送模（system 原文、投影之前的视图、工具 schema）；
 *   · `texts`：body 顶层每个正文引用字段的原文（`prompt.assembled` 的 `text`……）；
 *   · `gone`（410）：引用还在、正文已经不在了（过期清扫或手动删了）；
 *   · `none`（404）：这条记录没有正文（不是 `content` 档，或这种记录不带正文）。
 */
export type RecordContentResponse =
  | ({ kind: "context" } & ContextContent)
  | { kind: "texts"; texts: Record<string, string> }
  | { kind: "gone" }
  | { kind: "none" };

function isBlobRef(v: unknown): v is ObservationBlobRef {
  const r = v as { digest?: unknown; size?: unknown } | null;
  return typeof r === "object" && r !== null && typeof r.digest === "string" && typeof r.size === "number";
}

/** 一条记录引用的正文：`context.built` 的 `content` 整份还原；其余记录 body 顶层的引用字段逐个读原文。 */
async function recordContent(readers: SessionObservationReaders, runId: string, record: Readonly<{ name: string; body: unknown }>): Promise<RecordContentResponse> {
  const read = (ref: ObservationBlobRef): Promise<string | null> => readers.readBlob(runId, ref);
  const body = (typeof record.body === "object" && record.body !== null ? record.body : {}) as Record<string, unknown>;
  if (record.name === "context.built") {
    const content = body.content as ContextBuiltContent | undefined;
    if (content === undefined || !isBlobRef(content.view)) return { kind: "none" };
    const restored = await readContextContent(read, content);
    return restored === null ? { kind: "gone" } : { kind: "context", ...restored };
  }
  const texts: Record<string, string> = {};
  let refs = 0;
  for (const [field, v] of Object.entries(body)) {
    if (!isBlobRef(v)) continue;
    refs += 1;
    const text = await read(v);
    if (text !== null) texts[field] = text;
  }
  if (refs === 0) return { kind: "none" };
  return Object.keys(texts).length === 0 ? { kind: "gone" } : { kind: "texts", texts };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

/** `limit` 查询参数：缺省 / 非法给 `fallback`，最多 `max`（run 一页 200 是 reader 的上限，活动 500 也是）。 */
function clampLimit(raw: string | null, fallback: number, max: number): number {
  const n = Number(raw ?? "");
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.floor(n));
}

export function startObserveServer(opts: ObserveServerOptions): ObserveServer {
  const readers = opts.readers;
  const hostname = opts.hostname ?? "127.0.0.1";
  /** 允许的 `Host` / `Origin` 主机部分：绑回环时三种写法都认；绑到别的地址就只认那一个。端口要等 serve 起来才知道，按需算。 */
  let allowedHosts: ReadonlySet<string> | null = null;
  const hostAllowed = (host: string | null): boolean => {
    if (host === null) return false;
    if (allowedHosts === null) {
      const port = server.port;
      const loopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
      allowedHosts = new Set(loopback ? [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`] : [`${hostname}:${port}`]);
    }
    return allowedHosts.has(host);
  };
  const server = Bun.serve({
    hostname,
    port: opts.port ?? 4321,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
      // DNS rebinding 防线：Host 必须是自己绑的地址；带 Origin 的（浏览器跨站 fetch）Origin 也得是
      if (!hostAllowed(req.headers.get("host"))) return json({ error: "forbidden host" }, 403);
      const origin = req.headers.get("origin");
      if (origin !== null) {
        let originHost: string | null = null;
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = null;
        }
        if (!hostAllowed(originHost)) return json({ error: "forbidden origin" }, 403);
      }
      try {
        if (url.pathname === "/") {
          return new Response(observePageHtml(), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        }
        if (url.pathname === "/genui/web.js" || url.pathname === "/genui/quickjs.wasm") {
          const assets = await loadGenuiAssets();
          if ("error" in assets) return new Response(`generative UI preview unavailable: ${assets.error}`, { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
          return url.pathname.endsWith(".js")
            ? new Response(assets.script, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } })
            : new Response(assets.wasm, { headers: { "content-type": "application/wasm", "cache-control": "no-store" } });
        }
        if (url.pathname === "/api/health") {
          return json({
            sessionsRoot: readers.opts.sessionsRoot,
            ...(readers.opts.sessionId === undefined ? {} : { sessionId: readers.opts.sessionId }),
            sessions: await readers.health(),
            // 会话清单读不出来时 run 照看，但产品名 / 工作目录会缺——原因如实报出，不让页面自己猜
            ...(readers.sessionsProblem === undefined ? {} : { sessionsProblem: readers.sessionsProblem }),
            // 有库但打不开的会话：跳过了它们，原因在这里
            ...(Object.keys(readers.unreadable).length === 0 ? {} : { unreadable: readers.unreadable }),
            now: Date.now(),
          });
        }
        if (url.pathname === "/api/sessions") {
          return json({
            sessionsRoot: readers.opts.sessionsRoot,
            items: await readers.sessionRows(),
            ...(readers.sessionsProblem === undefined ? {} : { sessionsProblem: readers.sessionsProblem }),
            now: Date.now(),
          });
        }
        const s = /^\/api\/sessions\/([^/]+)\/(runs|activity|health)$/.exec(url.pathname);
        if (s !== null) {
          const sessionId = decodeURIComponent(s[1]!);
          const what = s[2]!;
          const got =
            what === "runs"
              ? await readers.sessionRuns(sessionId, { limit: clampLimit(url.searchParams.get("limit"), 200, 200), ...(url.searchParams.get("cursor") === null ? {} : { cursor: url.searchParams.get("cursor")! }) })
              : what === "activity"
                ? await readers.sessionActivity(sessionId, clampLimit(url.searchParams.get("limit"), 200, 500)).then((items) => (items === null ? null : { items }))
                : await readers.sessionHealth(sessionId);
          // 这段没有观测（还没跑过、读不了、或根本没有这段）：404，读不了的原因在 /api/sessions 那一行
          return got === null ? json({ kind: "unknown" }, 404) : json(got);
        }
        const d = /^\/api\/runs\/([^/]+)\/digest$/.exec(url.pathname);
        if (d !== null) {
          const digest = await readers.runDigest(decodeURIComponent(d[1]!));
          return digest === null ? json({ kind: "unknown" }, 404) : json(digest);
        }
        const c = /^\/api\/runs\/([^/]+)\/records\/(\d+)\/content$/.exec(url.pathname);
        if (c !== null) {
          const runId = decodeURIComponent(c[1]!);
          const lookup = await readers.getRun(runId);
          if (lookup.kind === "unknown") return json({ kind: "unknown" }, 404);
          const record = lookup.observation.records.find((r) => r.seq === Number(c[2]));
          if (record === undefined) return json({ kind: "none" }, 404);
          const content = await recordContent(readers, runId, record);
          return json(content, content.kind === "gone" ? 410 : content.kind === "none" ? 404 : 200);
        }
        const m = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
        if (m !== null) {
          const lookup = await readers.getRun(decodeURIComponent(m[1]!));
          if (lookup.kind === "unknown") return json({ kind: "unknown" }, 404);
          const rendered = renderRunObservation(lookup.observation, { format: "json" });
          return new Response(rendered.content, { headers: { "content-type": rendered.mediaType, "cache-control": "no-store" } });
        }
        return json({ error: "not found" }, 404);
      } catch (e) {
        // reader 抛错（corruption / 库被删）原样进响应：页面显示，不吞
        return json({ error: e instanceof Error ? e.message : String(e) }, 500);
      }
    },
  });
  // TCP 监听一定有端口；Bun 的类型把 unix socket 也算进去了，这里 fail-loud 而不是塞个 0
  const port = server.port;
  if (port === undefined) throw new Error("observe server 没拿到端口");
  return {
    url: `http://${hostname}:${port}`,
    port,
    stop: async () => {
      await server.stop(true);
    },
  };
}
