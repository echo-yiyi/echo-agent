// 跨 session 的只读读取。观测**一段 session 一份**（状态根 = session 目录，2026-09-03），agent 集群里几段并行时
// 要一起看，就得扫会话根、每段开一个只读 reader。面板先列 session、再进一段看它的 run（2026-11-30），
// 所以这里给的是「每段一行」和「某一段的 run / 活动 / 健康」；core 的 reader 仍是「一个状态根一个 reader」，不为面板加公共 API。
//
// 会话的出现与消失按 2s 缓存重扫：新出现且已有观测文档的开 reader，目录没了的关掉。`sessionId` 给了就只看那一段——
// 那时不要求它有 meta（点名的是目录），只要求观测文档存在。
//
// 旧格式（2026-09-14 之前的 `observability/observations.sqlite`）**不迁移、不读**：只有它的会话记进打不开的会话，
// 原因写明——`observe` 命令与面板的健康信息都会把它打出来，不静默当成「没有记录」。

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  describeAgentRef,
  FileDir,
  inspectStateLock,
  listSessions,
  ObservationStoreMissingError,
  observationStorePath,
  openObservationReader,
  resolveStateDir,
  type RunLookupResult,
  type RunObservation,
  type RunObservationHeader,
  type SessionInfo,
  type DocumentEchoObservationReader,
} from "@echo-agent/core";
import type { ObservationBlobRef } from "@echo-agent/core/observability";
import { anomalyCount, digestRun, type RunDigest } from "./digest.ts";

/** 2026-09-14 之前观测落在这个 SQLite 文件里；新版本不读它，只认出来告诉人。 */
const LEGACY_OBSERVATION_DATABASE = "observations.sqlite";
const LEGACY_REASON = `旧格式观测（${LEGACY_OBSERVATION_DATABASE}），已不再读取`;
/** 会话目录里的单写者锁（与 `cli.ts` 的 `sessionLockPath` 同一个文件名）。 */
const SESSION_LOCK_FILE = ".lock";
import type { ObservationEnvelope } from "@echo-agent/core/observability";

/** 页面要的会话摘要：产品名、workspace、状态。不带 messageCount 之类会随 agent 写盘变化的东西——那是另一份真相。 */
export type SessionBrief = Readonly<{
  /** 哪个产品开的（2026-09-07：这个字段从前叫 `agent`，那个词现在归角色）。 */
  product: string;
  /** 挂的哪份 agent 定义，人读的那个名字（具名角色的名字 / `inline` / `default`）。 */
  agent: string;
  name: string;
  workspace: string;
  updatedAt: number;
  status: SessionInfo["status"];
  /** 容器自己开的（人起的、常驻程序起的）为 true；经 `session_create` 派出的为 false。 */
  main: boolean;
  /** 派它的那段会话（2026-12-09，`SessionInfo.createdBy`）。只有派出的段有；之前建的派出段没有。 */
  createdBy?: string;
}>;

/**
 * session 列表的一行。读得了的带计数、最近一条 run 与整段的异常合计；读不了的带原因（写坏了、只有旧格式）。
 * `brief` 为 null：会话清单读不出来（坏 / 旧 meta），名字与产品缺着，run 照看。
 */
export type SessionRow =
  | Readonly<{ sessionId: string; brief: SessionBrief | null; readable: true; runs: number; records: number; last: RunObservationHeader | null; anomalies: number; live: boolean }>
  | Readonly<{ sessionId: string; brief: SessionBrief | null; readable: false; reason: string; live: boolean }>;

/** 一段 session 的一页 run：header 加摘要。摘要为 null = 列出来之后、读它之前被过期清扫删掉了。 */
export type SessionRunsPage = Readonly<{
  items: readonly Readonly<{ header: RunObservationHeader; digest: RunDigest | null }>[];
  nextCursor: string | null;
}>;

/** 一段会话的库健康：`observe health` 与 `/api/health` 共用。 */
export type SessionHealth = Readonly<{
  sessionId: string;
  path: string;
  heads: readonly Readonly<{ runtimeId: string; committedPrefix: number }>[];
  counts: Readonly<{ runs: number; records: number }>;
  last: RunObservationHeader | null;
}>;

/** `RunObservation` 是 header 加 records 等大件；health 只要 header，逐字段挑出来，别把整条 run 塞进健康响应。 */
function headerOf(o: RunObservation): RunObservationHeader {
  return {
    schemaVersion: o.schemaVersion,
    runId: o.runId,
    ...(o.submissionId === undefined ? {} : { submissionId: o.submissionId }),
    source: o.source,
    runtimeId: o.runtimeId,
    agentId: o.agentId,
    agentInstanceId: o.agentInstanceId,
    sessionId: o.sessionId,
    runtimeGeneration: o.runtimeGeneration,
    capturePolicy: o.capturePolicy,
    acceptedAt: o.acceptedAt,
    startedAt: o.startedAt,
    endedAt: o.endedAt,
    status: o.status,
    integrity: o.integrity,
  };
}

/** session meta 每次都要扫目录；页面轮询 500ms 一次，缓存 2s 足够新鲜（会话不会秒级增删）。 */
export const SESSION_CACHE_MS = 2_000;

export type SessionObservationReadersOptions = Readonly<{
  /** 会话目录的上一层。 */
  sessionsRoot: string;
  /** 只看这一段。不给 = 全部有库的会话。 */
  sessionId?: string;
}>;

export class SessionObservationReaders {
  private readonly readers = new Map<string, DocumentEchoObservationReader>();
  private briefs: Record<string, SessionBrief> = {};
  /** 非 undefined = 这轮会话清单没读出来（坏 / 旧 meta）：run 照看，只是没有产品名与工作目录。 */
  private briefsError: string | undefined;
  private scannedAt = 0;
  /** runId → sessionId（列 run 时见过的），`getRun` 先查它再挨个库找。 */
  private readonly runOwner = new Map<string, string>();
  /**
   * 已封口的 run 的摘要，按 runId 存：封口之后记录不再变，算一次就够（session 列表每次轮询都要整段 session 的异常合计，
   * 不缓存就得把全部 run 每次读一遍）。没封口的每次重算。过期清扫删掉的 run 不会再被列出，摘要只是留在这里不再被读。
   */
  private readonly digests = new Map<string, RunDigest>();

  constructor(readonly opts: SessionObservationReadersOptions) {}

  /** 会话目录。 */
  stateRoot(sessionId: string): string {
    return resolveStateDir({ sessionsRoot: this.opts.sessionsRoot, sessionId });
  }

  /** 某段会话的观测目录（存不存在都算得出，报错文案用）。 */
  storePath(sessionId: string): string {
    return observationStorePath(this.stateRoot(sessionId));
  }

  /** 已开 reader 的会话数。0 = 一段都还没有观测记录。 */
  get size(): number {
    return this.readers.size;
  }

  private unreadableSessions: Readonly<Record<string, string>> = {};
  /** 有观测目录但读不了的会话（写坏了、或只有旧格式）→ 原因。`/api/health` 与 `observe health` 报它，其余会话照看。 */
  get unreadable(): Readonly<Record<string, string>> {
    return this.unreadableSessions;
  }

  /** 会话根下全部会话的摘要（不只是有库的）。 */
  /** 会话清单为什么没读出来；`undefined` = 读出来了。页面据此说清「为什么没有名字」。 */
  get sessionsProblem(): string | undefined {
    return this.briefsError;
  }

  get sessions(): Readonly<Record<string, SessionBrief>> {
    return this.briefs;
  }

  /** 重扫会话根。`force` 跳过 2s 缓存（命令行一次性用）。 */
  async refresh(force = false): Promise<void> {
    if (!force && Date.now() - this.scannedAt < SESSION_CACHE_MS) return;
    // **会话清单读不出来不该让只读面板起不来**：`listSessions()` 对任何一段坏 / 旧 meta 都整体抛错
    // （那对 `--continue` / `--resume` 是对的：续错一段比不续更糟）。但观测是只读旁路，
    // 一段 2026-09-01 之前建的老 session 缺 `product`，不该连累其余会话的 run 一条都看不了。
    // 接住它，退成「没有会话摘要」——产品名与工作目录显示未上报，run 照看；原因交给 /api/health 与页面说清。
    let infos: SessionInfo[] = [];
    this.briefsError = undefined;
    try {
      infos = await listSessions(new FileDir(this.opts.sessionsRoot));
    } catch (e) {
      this.briefsError = e instanceof Error ? e.message : String(e);
    }
    const briefs: Record<string, SessionBrief> = {};
    for (const s of infos) {
      briefs[s.id] = {
        product: s.product,
        agent: describeAgentRef(s.agent),
        name: s.name,
        workspace: s.workspace,
        updatedAt: s.updatedAt,
        status: s.status,
        main: s.main,
        ...(s.createdBy === undefined ? {} : { createdBy: s.createdBy }),
      };
    }
    // 清单读不出来时，直接扫会话根下有观测目录的子目录——run 仍然全都看得见，只是没有名字
    const discovered = this.briefsError === undefined ? infos.map((s) => s.id) : this.sessionDirsWithStore();
    const wanted = this.opts.sessionId === undefined ? discovered : [this.opts.sessionId];
    const seen = new Set<string>();
    const unreadable: Record<string, string> = {};
    for (const id of wanted) {
      if (!existsSync(this.storePath(id))) continue; // 会话有了、agent 还没起来过：观测目录还没建，不是错
      seen.add(id);
      if (this.readers.has(id)) continue;
      try {
        this.readers.set(id, await openObservationReader({ stateRoot: this.stateRoot(id) }));
      } catch (e) {
        seen.delete(id);
        if (e instanceof ObservationStoreMissingError) {
          // 目录在、新格式不在：只有旧库就说清楚，别的（目录刚建、key 还没写完）不是错
          if (existsSync(join(this.storePath(id), LEGACY_OBSERVATION_DATABASE))) unreadable[id] = LEGACY_REASON;
          continue;
        }
        // 一段的观测读不了（写坏）不该让整个只读面板对全部会话失败（review 2026-09-07）：
        // 记下原因、跳过它；点名 `--session` 看的就是这一段时照旧抛，让命令行如实报错
        if (this.opts.sessionId !== undefined) throw e;
        unreadable[id] = e instanceof Error ? e.message : String(e);
      }
    }
    this.unreadableSessions = unreadable;
    for (const [id, reader] of this.readers) {
      if (seen.has(id)) continue;
      this.readers.delete(id);
      await reader.close();
    }
    this.briefs = briefs;
    this.scannedAt = Date.now();
  }

  /**
   * 此刻有没有进程在跑这段会话（2026-12-09）：会话目录里的锁合法、且持有者还在（心跳没过期，不是本机查无此号的 pid）。
   * 与会话面判「活着」同一个判法（`createEcho` 的 `isAlive`）。**只读锁文件、不取锁**；账本里没收尾的 run 说明不了这件事
   * （进程可能已经没了）。锁的文件名与 `cli.ts` 的 `sessionLockPath` 同一个。
   */
  private async live(sessionId: string): Promise<boolean> {
    const cur = await inspectStateLock(join(this.stateRoot(sessionId), SESSION_LOCK_FILE));
    return cur.state === "valid" && cur.alive;
  }

  /** 会话清单读不出来时的兜底：会话根下每个「有观测目录」的子目录就是一段能看的会话。 */
  private sessionDirsWithStore(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.opts.sessionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
    return names.filter((id) => existsSync(this.storePath(id)));
  }

  /**
   * session 列表：每段有观测目录的 session 一行（读得了的、读不了的都在），最近有动静的在上。
   * 「最近」= 最近一条 run 的受理时刻，没有 run 的退到 session 的更新时刻。
   */
  async sessionRows(): Promise<readonly SessionRow[]> {
    await this.refresh();
    const rows: SessionRow[] = [];
    for (const [sessionId, reader] of this.readers) {
      const counts = await reader.counts();
      let last: RunObservationHeader | null = null;
      let anomalies = 0;
      for (const { header, digest } of await this.allRuns(sessionId, reader)) {
        // reader 按受理顺序倒排给出，第一条就是最近的；界面自己发起的工具调用不算「最近一条 run」
        if (last === null && header.source.kind !== "host") last = header;
        if (digest !== null) anomalies += anomalyCount(digest);
      }
      rows.push({ sessionId, brief: this.briefs[sessionId] ?? null, readable: true, runs: counts.runs, records: counts.records, last, anomalies, live: await this.live(sessionId) });
    }
    for (const [sessionId, reason] of Object.entries(this.unreadableSessions)) {
      rows.push({ sessionId, brief: this.briefs[sessionId] ?? null, readable: false, reason, live: await this.live(sessionId) });
    }
    const recency = (r: SessionRow): number => (r.readable && r.last !== null ? r.last.acceptedAt : (r.brief?.updatedAt ?? 0));
    return rows.sort((a, b) => recency(b) - recency(a) || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  }

  /**
   * 一段 session 的一页 run（新的在前），每条带摘要。这段没有观测（或读不了）返回 null。
   * `limit` 不数界面发起的工具调用（来源 `host`）：一个定时刷新的界面一小时能有几百次，数进去会把真正的 run 挤出这一页。
   * 有这种调用时一页会比 `limit` 长。
   */
  async sessionRuns(sessionId: string, opts: Readonly<{ limit: number; cursor?: string }>): Promise<SessionRunsPage | null> {
    await this.refresh();
    const reader = this.readers.get(sessionId);
    if (reader === undefined) return null;
    const items: { header: RunObservationHeader; digest: RunDigest | null }[] = [];
    let cursor = opts.cursor;
    let room = opts.limit;
    do {
      const page = await reader.listRuns({ limit: opts.limit, ...(cursor === undefined ? {} : { cursor }) });
      for (const header of page.items) items.push({ header, digest: await this.digestOf(sessionId, reader, header) });
      room -= page.items.filter((h) => h.source.kind !== "host").length;
      cursor = page.nextCursor ?? undefined;
    } while (room > 0 && cursor !== undefined);
    return { items, nextCursor: cursor ?? null };
  }

  /** 一条 run 的摘要（run 详情的异常栏用）。找不到返回 null。 */
  async runDigest(runId: string): Promise<RunDigest | null> {
    const cached = this.digests.get(runId);
    if (cached !== undefined) return cached;
    const lookup = await this.getRun(runId);
    if (lookup.kind !== "found") return null;
    return this.remember(lookup.observation);
  }

  /** 一段 session 在 run 之外的记录，新的在前；reader 的上限是 500 条。这段没有观测返回 null。 */
  async sessionActivity(sessionId: string, limit: number): Promise<readonly ObservationEnvelope[] | null> {
    await this.refresh();
    const reader = this.readers.get(sessionId);
    return reader === undefined ? null : reader.recentActivity({ limit });
  }

  /** 一段 session 的账本读面状态。这段没有观测返回 null。 */
  async sessionHealth(sessionId: string): Promise<SessionHealth | null> {
    await this.refresh();
    const reader = this.readers.get(sessionId);
    return reader === undefined ? null : this.healthOf(sessionId, reader);
  }

  /** 一段 session 的全部 run（逐页翻完），session 列表算异常合计用。 */
  private async allRuns(sessionId: string, reader: DocumentEchoObservationReader): Promise<{ header: RunObservationHeader; digest: RunDigest | null }[]> {
    const out: { header: RunObservationHeader; digest: RunDigest | null }[] = [];
    let cursor: string | undefined;
    do {
      const page = await reader.listRuns({ limit: 200, ...(cursor === undefined ? {} : { cursor }) });
      for (const header of page.items) out.push({ header, digest: await this.digestOf(sessionId, reader, header) });
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return out;
  }

  private async digestOf(sessionId: string, reader: DocumentEchoObservationReader, header: RunObservationHeader): Promise<RunDigest | null> {
    this.runOwner.set(header.runId, sessionId);
    const cached = this.digests.get(header.runId);
    if (cached !== undefined) return cached;
    const lookup = await reader.getRun(header.runId);
    return lookup.kind === "found" ? this.remember(lookup.observation) : null;
  }

  /** 算摘要；已封口的存下来（封口之后记录不再变）。 */
  private remember(o: RunObservation): RunDigest {
    const d = digestRun(o);
    if (o.endedAt !== null) this.digests.set(o.runId, d);
    return d;
  }

  /** runId 全局唯一（uuid）：先查 listRuns 记下的归属，没有就挨个库问。 */
  async getRun(runId: string): Promise<RunLookupResult> {
    await this.refresh();
    const owner = this.runOwner.get(runId);
    const first = owner === undefined ? undefined : this.readers.get(owner);
    if (first !== undefined) {
      const r = await first.getRun(runId);
      if (r.kind !== "unknown") return r;
    }
    for (const [sessionId, reader] of this.readers) {
      if (sessionId === owner) continue;
      const r = await reader.getRun(runId);
      if (r.kind !== "unknown") {
        this.runOwner.set(runId, sessionId);
        return r;
      }
    }
    return { kind: "unknown" };
  }

  /**
   * 一条 run 的记录引用的正文（`content` 档的 blob）：正文在 run 所在那一段的库里。run 找不到、或正文已不在都返回 null。
   */
  async readBlob(runId: string, ref: ObservationBlobRef): Promise<string | null> {
    if (!this.runOwner.has(runId) && (await this.getRun(runId)).kind === "unknown") return null;
    const owner = this.runOwner.get(runId);
    const reader = owner === undefined ? undefined : this.readers.get(owner);
    return reader === undefined ? null : reader.readBlob(ref);
  }

  /** 全部会话里 acceptedAt 最大的那条。 */
  async lastRun(): Promise<RunLookupResult> {
    await this.refresh();
    let best: { at: number; lookup: RunLookupResult } | undefined;
    for (const reader of this.readers.values()) {
      const lookup = await reader.lastRun();
      if (lookup.kind !== "found") continue;
      const at = lookup.observation.acceptedAt;
      if (best === undefined || at > best.at) best = { at, lookup };
    }
    return best?.lookup ?? { kind: "unknown" };
  }

  /** 每段一条。 */
  async health(): Promise<readonly SessionHealth[]> {
    await this.refresh();
    const out: SessionHealth[] = [];
    for (const [sessionId, reader] of this.readers) out.push(await this.healthOf(sessionId, reader));
    return out;
  }

  private async healthOf(sessionId: string, reader: DocumentEchoObservationReader): Promise<SessionHealth> {
    const last = await reader.lastRun();
    return {
      sessionId,
      path: reader.path,
      heads: await reader.runtimeHeads(),
      counts: await reader.counts(),
      last: last.kind === "found" ? headerOf(last.observation) : null,
    };
  }

  async close(): Promise<void> {
    for (const reader of this.readers.values()) await reader.close();
    this.readers.clear();
  }
}
