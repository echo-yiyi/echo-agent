// Session Service —— **语义在 core**（D3）。
//
// 这个文件存在的理由：`SessionManager` 把 create/load/append 的语义交给了注入方，
// 于是「坏档 fail-loud、不给半截 session」只是注释里的一句自觉——换一个实现就可以返回半截、
// 可以静默吞掉 append，`Agent` 无从保证。而 core 里其实已经拥有另一半语义
// （`agent.ts` 的 persist 决定哪些事件入账、loadSession 决定恢复顺序），**语义被劈成了两半**。
// 本 Service 把那半截收回来；注入的 `SessionStore` 只剩字节面。
//
// **纯的**：只依赖 `StorageDir`，不碰 `node:`。
//
// 盘上布局（属于本 Service，不是端口契约的一部分，可改）。**注入的 store 就是那一段 session 的
// 目录**（2026-09-03：状态根 = session 目录，sessions.md §3），所以 meta 与 entries 在根上，
// 和 inbox / tasks / schedule / lease 平级：
//
//   meta.json            SessionInfo
//   entries/000001.json  一条 entry 一个文件
//
// 清单不在这里：那要扫**上一层**（全部 session 目录），是另一个 store，见本文件末尾的 `listSessions()`。
//
// 为什么一条一文件而不是单个 append 文件：`StorageDir` 只有全量 `write`，
// 单文件追加要「读全量 → 拼接 → 写全量」，长会话下是 O(n²)，而且中途崩溃会毁掉整份。
// 一条一文件时 append 就是写一个新文件——**天然满足「一次 write 要么整份生效」**，
// 且 `list(prefix)` 正好把它们读得回来。

import { DEFAULT_AGENT_REF, type AgentRef } from "../agent-def/types.ts";
import type { AgentError } from "../errors.ts";
import type { AgentMessage } from "../messages.ts";
import { assertMessageShape } from "../message-shape.ts";
import { EMPTY_COMPACTION, type CompactionReason, type CompactionState } from "../compaction/types.ts";
import { assertCompactionFits } from "../compaction/view.ts";
import { assertSafePathSegment } from "../storage/path-safety.ts";
import type { ExtractOutcome, SessionData, SessionEntry, SessionInfo, SessionStore } from "./types.ts";

/** `memory_reviewed.outcome` 认得的三种（验形用；类型的出处是 `ExtractOutcome`）。 */
const EXTRACT_OUTCOMES: readonly unknown[] = ["completed", "partial", "abandoned"] satisfies readonly ExtractOutcome[];
import { STATUS_FILE, writeSessionPhase, type SessionPhase } from "./status.ts";
import type { Diagnostic } from "../errors.ts";

/** entry 文件名的序号宽度。定长才能让字典序 = 时间序，`list()` 拿回来直接排序即可。 */
const SEQ_WIDTH = 6;
const SEQ_MAX = 10 ** SEQ_WIDTH - 1;
const META_FILE = "meta.json";
const ENTRIES_DIR = "entries";

function seqName(seq: number): string {
  if (seq > SEQ_MAX) {
    // 定长序号溢出会让字典序失效（1000000 会排到 999999 前面）。不静默换格式，先判红。
    throw new Error(`会话 entry 超过 ${SEQ_MAX} 条，定长序号溢出——需先扩宽 SEQ_WIDTH 并迁移存量`);
  }
  return `${String(seq).padStart(SEQ_WIDTH, "0")}.json`;
}

/**
 * 会话 id 的合法字符集。**id 会被直接拼进路径**，不校验的话
 * `sessionId="../../escaped"` 会写到状态根外面（实测过）。
 * 判据与 `agentId` 共用一份（`storage/path-safety.ts`）——两处各写一份就会各漏各的。
 */
export function assertSafeSessionId(sessionId: string): void {
  assertSafePathSegment("会话 id ", sessionId);
}

/** entries 目录在 store 里的前缀。**没有 `sessions/<id>/` 那一层**——store 本身就是那一段的目录。 */
const ENTRIES_PREFIX = `${ENTRIES_DIR}/`;

type Loaded = {
  readonly info: SessionInfo;
  readonly entries: readonly SessionEntry[];
};

/** 调用方给的内容——**没有 id / parentId**，那两个由 Service 生成。 */
export type SessionEntryInput =
  | { kind: "message"; message: AgentMessage }
  | { kind: "compaction"; at: number; reason: CompactionReason; compaction: CompactionState }
  | { kind: "error"; at: number; error: AgentError }
  | { kind: "workspace"; at: number; workspace: string }
  | { kind: "memory_reviewed"; at: number; through: number; from?: number; outcome?: ExtractOutcome; written?: number; reason?: string };

/**
 * 会话的语义所有者。**一个实例管一段 session**（2026-09-03）：注入的 store 就是那一段的目录，
 * meta 与 entries 在它的根上。在同一个 store 上开第二个 id 会撞同一批文件，所以判红。
 *
 * 清单、删除、重命名不在这里：清单要扫上一层（`listSessions()`），后两件是会话管理界面的事。
 */
export class SessionService {
  /** 本实例已经打开的那一段。开第二个不同的 id = 调用方拿错了 store，判红而不是覆盖。 */
  private openedId: string | null = null;
  /**
   * 每个会话的游标：下一个序号、末条 id，以及**当前的 SessionInfo**。
   *
   * `info` 在这里，是因为 meta 是 entries 的**派生缓存**，不是第二份真相。此前 `bumpMeta`
   * 走「读盘 meta → 加一 → 写回」，两个后果：① meta 丢了就静默 return，写照样继续；
   * ② 崩溃留下的落后计数会**永远落后**（读到旧值再加一）。现在计数只从内存里这份走，
   * 打开会话时由 entries 现算，盘上的 meta 只是快照。
   */
  private readonly cursors = new Map<
    string,
    { nextSeq: number; lastEntryId: string | null; info: SessionInfo; metaWritten: boolean }
  >();
  /** 未 settle 的写。`stop()` 等的就是它（Store 面上没有 flush）。 */
  private readonly pending = new Set<Promise<unknown>>();
  /** 封存后拒绝一切写入。丢锁时置真。 */
  private sealed = false;
  /**
   * 每个会话一条**串行写链**。两个理由：
   *   ① meta 是读改写（在旧 `messageCount` 上加），并发跑会丢更新——
   *      实测 10 次并发 append 之后计数只剩 1。
   *   ② 并发写同一路径会撞 `FileDir` 的临时文件名，那一次写静默丢失。
   * 串行之后两个问题都不存在，代价是同一会话的写不再并行——它本来也不该并行。
   */
  private readonly chain = new Map<string, Promise<unknown>>();
  /**
   * **中毒的会话** → 它遇到的第一个持久化错误。这是错误状态的**唯一真相源**：
   * `settle()` / `hasPendingError` 都读它，没有第二个「报过就清掉」的标志位。
   *
   * 记住而不是吞掉：此前 `track()` 造 rejected promise、`settle()` 用 `allSettled` 丢结果——
   * Store 返回「盘挂了」之后 `settle()` 照样 resolve，还会甩出 unhandled rejection。
   *
   * 中毒之后一律拒绝再写。
   *
   * 没有这条时实测过：e1 写失败之后 e2/e3 照样往下落盘，而它们的 `parentId` 指向一条
   * **盘上并不存在**的 e1——恢复时会撞「序号断链」，也就是说**失败之后的每一次写都在
   * 制造坏档**。更糟的是第二次 `settle()` 还会返回绿（错误报过一次就被清掉了），
   * 调用方据此以为已经存下了。
   *
   * 恢复方式只有一种：**重新 `createOrResume` 或换新实例**——即让人显式确认盘上是什么状态，
   * 而不是由 Service 自己猜「上次那次失败也许不要紧」。
   */
  private readonly poisoned = new Map<string, unknown>();
  private onDiagnostic?: (d: Diagnostic) => void;

  constructor(private readonly store: SessionStore) {}

  /**
   * create-or-resume（D5）：存在就恢复，不存在就新建。**启动时自动完成，不是用户的仪式。**
   *
   * 恢复顺序由本方法定：读 meta → 按序号读全部 entry → 投影出 messages 与 checkpoint。
   * 任何一条 entry 解不出来都**抛错，不返回半截**——半截 session 比没有 session 更危险，
   * 因为它看起来能用。
   */
  async createOrResume(
    sessionId: string,
    opts?: { name?: string; workspace?: string; product?: string; agent?: AgentRef; main?: boolean; createdBy?: string },
  ): Promise<SessionData> {
    assertSafeSessionId(sessionId);
    if (this.openedId !== null && this.openedId !== sessionId) {
      throw new Error(
        `本 SessionService 已经在管 '${this.openedId}'，不能再开 '${sessionId}'——` +
          `一个 store 就是一段 session 的目录，两段会撞同一批 meta / entries 文件`,
      );
    }
    // 封存之后连打开都不许：新建会写 meta，恢复则会给出一份**写不进去**的 session——
    // 后者看起来能用，比拿不到更危险。实测过启动期丢锁时这里仍会把 meta 写出去。
    if (this.sealed) throw new Error(`会话已封存（多半是丢了 single-writer lease）：拒绝打开 ${sessionId}`);
    // **解毒放在最后**：此前是先 `poisoned.delete` 再 `tryLoad`，于是恢复失败（比如
    // entry 断链）也照样解毒——实测抛错之后 `append` 仍被接受、`settle()` 还返回成功，
    // 继续往一个**已经确认损坏**的会话里写。解毒的前提是「确实恢复成功了」。
    const existing = await this.tryLoad(sessionId);
    if (existing !== null) {
      const projected = project(existing);
      this.cursors.set(sessionId, {
        nextSeq: existing.entries.length + 1,
        lastEntryId: existing.entries[existing.entries.length - 1]?.id ?? null,
        metaWritten: true,
        // **计数现算**：entries 是日志、是真相；meta 只是它的快照。崩在「写完 entry、
        // 还没刷 meta」之间是正常的崩溃形态，不该让会话打不开，但也不能让落后的计数
        // 一直落后下去（读旧值再加一 = 永远差那么多）。
        info: { ...projected.info, messageCount: projected.messages.length },
      });
      // 恢复完整成功、游标就位之后才解毒
      this.openedId = sessionId;
      this.poisoned.delete(sessionId);
      return { ...projected, info: { ...projected.info, messageCount: projected.messages.length } };
    }

    const now = Date.now();
    const info: SessionInfo = {
      id: sessionId,
      name: opts?.name ?? sessionId,
      // 只在新建这一刻定；resume 走上面那条路，以盘上为准。缺省 "/" 与 AgentOptions.workspace 同一个缺省
      workspace: opts?.workspace ?? "/",
      // 哪个产品开的：会话身份的第二维（2026-09-01 拍板，2026-09-07 从 `agent` 挪到这个字段）
      product: opts?.product ?? "default",
      // 挂的哪份 agent 定义（角色，2026-09-07）。不给 = 产品原样
      agent: opts?.agent ?? DEFAULT_AGENT_REF,
      // 谁建的（2026-09-03）：缺省 true——不经 `session_create` 工具的路径都是容器自己建的
      main: opts?.main ?? true,
      // 派它的那段（2026-12-09）：只有派出的段带，id 先过一遍安全形状
      ...(opts?.createdBy === undefined ? {} : { createdBy: checkedCreatedBy(opts.createdBy) }),
      status: "active",
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    };
    // **新会话立刻写 meta**（2026-09-04 改回）：一段正开着的 session 必须马上**被别人找得到**——
    // 清单与 `session_send` 都按 meta 认人。此前把 meta 推迟到第一次入账，于是「刚打开的第二个终端」
    // 在别人眼里根本不存在：`session_list` 里没有它，`send` 给它是 `not-found`（实测）。
    // 那正好把「会话之间能互发消息」这条打掉了一半。
    //
    // 「不留空段」改由收摊时兜底：`discardIfUnused()`——一句话没说过就把 meta 撤掉，
    // 它便不再进任何清单。目标没变，换了个不会误伤活人的做法。
    await this.writeMeta(info);
    this.cursors.set(sessionId, { nextSeq: 1, lastEntryId: null, info, metaWritten: true });
    this.openedId = sessionId;
    this.poisoned.delete(sessionId);
    return { info, messages: [], compaction: EMPTY_COMPACTION, workspace: info.workspace, memoryReviewedThrough: 0 };
  }

  /**
   * 入账。**id 与 parentId 由本 Service 生成**——调用方给的是内容，不是身份。
   *
   * 身份归 core 的理由：entry id 要在恢复后仍然唯一且有序，那是持久化语义的一部分；
   * 交给调用方就会出现「两条 entry 同 id」这类只在恢复期才炸的问题。
   */
  async append(sessionId: string, parts: readonly SessionEntryInput[]): Promise<SessionEntry[]> {
    if (this.sealed) throw new Error("会话已封存（多半是丢了 single-writer lease）：拒绝写入");
    if (this.poisoned.has(sessionId)) {
      const why = this.poisoned.get(sessionId);
      throw new Error(
        `会话 ${sessionId} 已因持久化失败封存，拒绝写入：${why instanceof Error ? why.message : String(why)}` +
          `——盘上状态需人工确认，确认后重新 createOrResume 才继续`,
      );
    }
    if (parts.length === 0) return [];
    const cursor = this.cursors.get(sessionId);
    if (cursor === undefined) throw new Error(`会话未打开：${sessionId}——先 createOrResume`);

    const written: SessionEntry[] = [];
    for (const part of parts) {
      const seq = cursor.nextSeq++;
      const entry = { ...part, id: `${sessionId}-e${seq}`, parentId: cursor.lastEntryId } as SessionEntry;
      cursor.lastEntryId = entry.id;
      written.push(entry);
    }
    // **一条串行链**：entry 逐条写，末尾合并一次 meta。顺序有保证，也不会撞同名临时文件。
    this.enqueue(sessionId, async () => {
      for (const entry of written) {
        const seq = Number(entry.id.slice(entry.id.lastIndexOf("e") + 1));
        await this.store.write(`${ENTRIES_PREFIX}${seqName(seq)}`, JSON.stringify(entry));
      }
      await this.bumpMeta(cursor, written);
    });
    return written;
  }

  /** 这一段现在叫什么。没打开过就是 `null`——用来判「还没起过名字」（缺省名等于会话 id）。 */
  nameOf(sessionId: string): string | null {
    return this.cursors.get(sessionId)?.info.name ?? null;
  }

  /**
   * 给这一段起个名字（2026-09-07，sessions.md §3）。**只改自己那一段**——别人那一段正开着时，
   * 它自己的 `bumpMeta` 会用内存里的 `info` 覆写 meta，从外面改名字下一次入账就没了。
   *
   * 名字是给人看的：`session_list` 与 `/sessions` 里认哪一段靠它。缺省是会话 id，
   * 那对人毫无信息量，所以装配层挂了一个钩子拿第一句话的首行来命名（见 `createEcho`）。
   *
   * 与入账走同一条串行链，所以它与 entry 的先后是确定的。空名字忽略——不给「名字是空的」这种状态。
   */
  rename(sessionId: string, name: string): void {
    const cursor = this.cursors.get(sessionId);
    if (cursor === undefined || this.sealed || this.poisoned.has(sessionId)) return;
    const trimmed = name.trim();
    if (trimmed === "" || trimmed === cursor.info.name) return;
    cursor.info = { ...cursor.info, name: trimmed, updatedAt: Date.now() };
    const info = cursor.info;
    const prev = this.chain.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        if (this.poisoned.has(sessionId)) return;
        const written = await this.writeMeta(info);
        if (written !== info && cursor.info.status !== written.status) cursor.info = { ...cursor.info, status: written.status }; // 同 bumpMeta：只补 status
      })
      .catch((e: unknown) => {
        this.onDiagnostic?.({ code: "session_rename_failed", message: `改名失败：${e instanceof Error ? e.message : String(e)}` });
      });
    this.chain.set(sessionId, next);
    this.track(next);
    cursor.metaWritten = true;
  }

  /**
   * 收摊时的兜底：**这一段一句话都没说过就把 meta 撤掉**（2026-09-04）。
   *
   * 撤掉之后它不再进任何清单（`listSessions` 认 meta），`--resume` 它也等于「没有这一段」——
   * 与从前「空会话不落盘」是同一个结果，区别只在**它活着的时候是看得见的**：
   * 别人能列到它、能给它带话，那是会话之间互发消息的前提。
   *
   * 只在**本实例一条 entry 都没写过**时动手，而且只删我们自己写出去的那两个文件
   * （`meta.json` / `status.json`）——目录里别的东西（观测库）不归这里管。
   * 未消费的 inbox 记录是另一道闸，由调用方（`Agent`）判：有人给它留了话就不该撤，
   * 撤了那条留言就成了没人认领的孤儿。**那道闸必须按盘上判**（先 `InboxStore.refresh()` 再看
   * pendingCount）：别的进程可能刚投进来一条，内存计数看不见它。
   *
   * 封存之后一个字都不撤（review 2026-09-07）：丢锁时 `seal()` 已把 `append` / `rename` / `setPhase`
   * 都封了，这里是同一条不变量——状态根已经不归本进程，撤掉的会是接班者的 meta。
   *
   * @returns 撤了没有。
   */
  async discardIfUnused(sessionId: string): Promise<boolean> {
    const cursor = this.cursors.get(sessionId);
    if (cursor === undefined || cursor.nextSeq !== 1 || !cursor.metaWritten) return false;
    if (this.sealed || this.poisoned.has(sessionId)) return false; // 封存 / 盘上状态没法裁决时不动它
    await this.store.remove(META_FILE);
    await this.store.remove(STATUS_FILE);
    cursor.metaWritten = false;
    return true;
  }

  /**
   * 记下这一段此刻在忙没忙（`status.json`，2026-09-03）。**只有持有 lease 的进程该调它。**
   *
   * 与入账走同一条串行链，所以它与 entry 的先后是确定的；但**失败不毒化会话**：
   * 运行状态是给别人看的提示（「现在问它，它能马上答吗」），读方永远还要再看一眼 lease
   * （`sessionRow()` 里 `alive === false` 时 `phase` 一律作废）。让一次 status 写失败
   * 把一段本来健康的对话封存，代价和收益完全不成比例——所以这里只报诊断。
   */
  setPhase(sessionId: string, phase: SessionPhase): void {
    if (this.sealed || this.poisoned.has(sessionId)) return;
    const prev = this.chain.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        if (this.poisoned.has(sessionId)) return;
        await writeSessionPhase(this.store, phase);
      })
      .catch((e: unknown) => {
        this.onDiagnostic?.({ code: "session_status_failed", message: `写 ${phase} 状态失败：${e instanceof Error ? e.message : String(e)}` });
      });
    this.chain.set(sessionId, next);
    this.track(next);
  }

  /** 装配方（Agent）接诊断出口。只有「报告了也改变不了裁决」的事从这里出去。 */
  attachDiagnostics(sink: (d: Diagnostic) => void): void {
    this.onDiagnostic = sink;
  }

  /**
   * `stop()` 用：等所有未完成的 `write()` settle。**不是 flush**——Store 面上没有那个方法。
   *
   * **写失败会在这里抛**（fail-loud）。吞掉它等于「以为存下来了、其实没有」，
   * 那比崩溃更坏：崩溃至少看得见。
   */
  async settle(): Promise<void> {
    // 链上的 promise 本身不会 reject（enqueue 里已经捕获并记进 firstError），
    // 所以这里 await 完就能拿到确定的结论；上限防「settle 期间又冒出新写」的极端情形。
    for (let i = 0; i < 100 && this.pending.size > 0; i++) {
      await Promise.allSettled([...this.pending]);
    }
    // **settle() 自己从不清错**。曾经清过（「报过一次就别重复抛」），于是第二次 `settle()`
    // 返回绿——调用方（`stop()`）据此认为已经安全收摊，而盘上少了一条 entry。
    // 唯一的解毒点是显式 `createOrResume`：那是人确认过盘上状态之后才做的事。
    for (const e of this.poisoned.values()) {
      throw e instanceof Error ? e : new Error(String(e));
    }
  }

  /** 有没有攒着未报的持久化错误。`stop()` 之外的地方想探一眼时用。 */
  get hasPendingError(): boolean {
    return this.poisoned.size > 0;
  }

  /**
   * 封存：此后拒绝一切写入。丢锁时调。
   * **不等 pending**——丢锁后连已经在飞的写都不该再指望，等它只会拖长双写窗口。
   */
  seal(): void {
    this.sealed = true;
  }

  get isSealed(): boolean {
    return this.sealed;
  }

  /**
   * 把一段写排到该会话的串行链尾。**错误记下来而不是往外扔**——
   * 扔出去没人接就是 unhandled rejection，接住又会让 `deliver`/`persist` 这种
   * 同步命令面被迫处理 IO 错误。统一由 `settle()` 报。
   */
  private enqueue(sessionId: string, work: () => Promise<void>): void {
    const prev = this.chain.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        // 前面已经失败过就**不再执行**。此前是 `prev.then(work, work)`——失败之后照样跑，
        // 于是每一次后续写都在往盘上加一条 parent 指向不存在 entry 的坏档。
        if (this.poisoned.has(sessionId)) return;
        await work();
      })
      .catch((e: unknown) => {
        if (!this.poisoned.has(sessionId)) this.poisoned.set(sessionId, e);
      });
    this.chain.set(sessionId, next);
    this.track(next);
  }

  private track(p: Promise<unknown>): void {
    const wrapped: Promise<unknown> = p.finally(() => {
      this.pending.delete(wrapped);
    });
    this.pending.add(wrapped);
  }

  /**
   * 整份覆写 meta；返回真正写下去的那份。
   *
   * **`status` 是别人也会改的字段**：`setSessionStatus()` 从外面把这一段置 `closed`（`session_close` / 会话列表），
   * 而这里按内存里的 `info` 整份覆写——不看盘就会把 closed 盖回 active，关掉的段被自己的一次入账悄悄复活。
   * 止血版（2026-09-09 拍板，review 2026-09-07 #57）：写之前看一眼盘上的 status，closed 就保住、报一条诊断；
   * 根治（status 独立成文件）是盘格式变更，另拍。盘上读不出来（没有 / 坏档）时不拦——那是别的路径的事。
   */
  private async writeMeta(info: SessionInfo): Promise<SessionInfo> {
    let next = info;
    if (info.status !== "closed" && (await this.peekStatus()) === "closed") {
      next = { ...info, status: "closed" };
      this.onDiagnostic?.({ code: "session_closed_underneath", message: `会话 ${info.id} 已被别处置 closed；本段的入账不再把它改回 active` });
    }
    await this.store.write(META_FILE, JSON.stringify(next));
    return next;
  }

  /** 盘上 meta 的 status。没有 / 解不开 → `undefined`；**读失败往上抛**（EMFILE 之类不是「没有」，吞掉就等于跳过上面那道保护）。 */
  private async peekStatus(): Promise<SessionInfo["status"] | undefined> {
    const raw = await this.store.read(META_FILE);
    if (raw === null) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined; // 坏档由 createOrResume / setSessionStatus 那些路径判红，这里不重复
    }
    const status = typeof parsed === "object" && parsed !== null ? (parsed as { status?: unknown }).status : undefined;
    return status === "active" || status === "closed" ? status : undefined;
  }

  /**
   * 刷 meta 快照。**不读盘**——计数与身份都从内存游标走。
   *
   * 此前是「读盘 meta → 加一 → 写回」，两条坏路径：
   *   ① `raw === null` 时静默 `return`，注释里写着「恢复时会因缺 meta 判红」，
   *      而 `tryLoad` 实际把缺 meta 当成**新会话**——于是 entries 全成孤儿，
   *      下一次 append 从 000001.json 重新开始，**直接覆盖历史**（实测）。
   *   ② 读到的是崩溃时落后的计数，加一之后照样落后，差值永远补不回来。
   * 现在 meta 是 entries 的派生快照：写它不需要先问它。
   */
  private async bumpMeta(
    cursor: { info: SessionInfo; metaWritten: boolean },
    added: readonly SessionEntry[],
  ): Promise<void> {
    cursor.info = {
      ...cursor.info,
      updatedAt: Date.now(),
      messageCount: cursor.info.messageCount + added.filter((e) => e.kind === "message").length,
    };
    const info = cursor.info;
    const written = await this.writeMeta(info);
    // 盘上已 closed 时写下去的是 closed 那份：游标跟着走，下次不再报。**只补 status、不整份赋回**——await 期间
    // `rename()` 可能已经换上带新名字的对象，整份赋回会把名字丢掉（review 2026-09-09 复现）
    if (written !== info) cursor.info = { ...cursor.info, status: written.status };
    cursor.metaWritten = true;
  }

  /** 不存在返回 `null`；存在但坏 → 抛。 */
  private async tryLoad(sessionId: string): Promise<Loaded | null> {
    const raw = await this.store.read(META_FILE);
    if (raw === null) {
      // **缺 meta ≠ 新会话**。entries 还在就说明这是一份**丢了目录的旧会话**——
      // 当成新会话会让恢复出 0 条消息，下一次 append 从 000001.json 重新开始，
      // 直接盖掉历史（实测：删掉 meta.json 之后重启，原有消息全部消失）。
      const orphans = [...(await this.store.list(ENTRIES_PREFIX))];
      if (orphans.length > 0) {
        throw new Error(
          `会话 ${sessionId} 缺 ${META_FILE}，但盘上还有 ${orphans.length} 条 entry——` +
            `这是坏档不是新会话，拒绝打开（接着写会覆盖历史）`,
        );
      }
      return null;
    }

    let info: SessionInfo;
    try {
      info = JSON.parse(raw) as SessionInfo;
    } catch (e) {
      throw new Error(`会话 ${sessionId} 的 meta.json 解不开：${(e as Error).message}`);
    }
    // **整份 SessionInfo 都验**：只验 id 的话，`name`/`createdAt` 缺了照样恢复成功，
    // 那份缺字段的 info 会直接进 `SessionData` 交给上层用。
    assertSessionInfoShape(info, `会话 ${sessionId} 的 ${META_FILE}`);

    const prefix = ENTRIES_PREFIX;
    const paths = [...(await this.store.list(prefix))].sort();
    const entries: SessionEntry[] = [];
    const seen = new Set<string>();
    for (const p of paths) {
      const full = p.startsWith(prefix) ? p : `${prefix}${p}`;
      // 点开头的文件不是 entry：Finder 的 `.DS_Store`、编辑器的交换文件。只放过这一种——别的认不出的文件照旧判红，
      // 坏档不能靠「跳过」变成静默少一条
      if (full.slice(full.lastIndexOf("/") + 1).startsWith(".")) continue;
      const text = await this.store.read(full);
      // list 报告了它、read 却说没有——store 自相矛盾，判红而不是跳过
      if (text === null) throw new Error(`会话 ${sessionId} 的 ${full} 在 list 里有、read 却为空`);
      let entry: SessionEntry;
      try {
        entry = JSON.parse(text) as SessionEntry;
      } catch (e) {
        throw new Error(`会话 ${sessionId} 的 ${full} 解不开：${(e as Error).message}`);
      }
      assertEntryShape(entry, `会话 ${sessionId} 的 ${full}`);
      if (seen.has(entry.id)) throw new Error(`会话 ${sessionId} 出现重复 entry id：${entry.id}`);
      seen.add(entry.id);

      // **文件名序号必须连续且与 entry id 对上**。
      // 没有这条时实测过：删掉中间的 000002.json 之后恢复，续号会从 e3 开始，
      // 于是下一次 append **直接覆盖原来的 000003.json**——静默毁掉一条历史。
      const expectedSeq = entries.length + 1;
      const nameSeq = Number(full.slice(full.lastIndexOf("/") + 1, full.lastIndexOf(".json")));
      if (nameSeq !== expectedSeq) {
        throw new Error(`会话 ${sessionId} 的 entry 序号断链：期望 ${expectedSeq}，实际文件是 ${full}`);
      }
      if (entry.id !== `${sessionId}-e${expectedSeq}`) {
        throw new Error(`会话 ${sessionId} 的 ${full} 里 id 是 ${entry.id}，与序号 ${expectedSeq} 对不上`);
      }
      // parent 链：第一条无 parent，其余必须指向前一条
      const expectedParent = entries[entries.length - 1]?.id ?? null;
      if (entry.parentId !== expectedParent) {
        throw new Error(
          `会话 ${sessionId} 的 ${entry.id} 的 parentId 是 ${String(entry.parentId)}，期望 ${String(expectedParent)}`,
        );
      }
      entries.push(entry);
    }

    // meta 的 id 必须与目录名一致——对不上说明状态根被人挪过或拼错，别接着往里写
    if (info.id !== sessionId) {
      throw new Error(`会话 ${sessionId} 的 meta.json 里 id 是 '${info.id}'，与目录名对不上`);
    }
    return { info, entries };
  }
}

/** 判别联合逐 kind 验形——**光有 id/kind 不够**，payload 缺了照样是半截 session。 */
function assertEntryShape(entry: SessionEntry, where: string): void {
  if (typeof entry?.id !== "string" || typeof entry?.kind !== "string") {
    throw new Error(`${where} 不是合法 entry（缺 id 或 kind）`);
  }
  if (entry.parentId !== null && typeof entry.parentId !== "string") {
    throw new Error(`${where} 的 parentId 形状不对`);
  }
  switch (entry.kind) {
    case "message":
      assertMessageShape((entry as { message?: unknown }).message, where);
      return;
    case "compaction": {
      if (typeof entry.at !== "number") throw new Error(`${where} 是 compaction 但缺 at`);
      if (!COMPACTION_REASONS.has(entry.reason)) throw new Error(`${where} 是 compaction 但 reason 不认识：${String(entry.reason)}`);
      const c = entry.compaction as { spans?: unknown; clearedBefore?: unknown } | undefined;
      if (typeof c !== "object" || c === null || !Array.isArray(c.spans) || typeof c.clearedBefore !== "number") {
        throw new Error(`${where} 是 compaction 但缺 compaction.spans / clearedBefore`);
      }
      for (const s of c.spans as { from?: unknown; to?: unknown; summary?: unknown }[]) {
        if (typeof s?.from !== "number" || typeof s?.to !== "number" || (s.summary !== null && typeof s.summary !== "string")) {
          throw new Error(`${where} 的 compaction span 形状不对（要 { from, to, summary: string | null }）`);
        }
      }
      return;
    }
    case "error":
      if (entry.error === undefined) throw new Error(`${where} 是 error 但缺 error`);
      if (typeof entry.at !== "number") throw new Error(`${where} 是 error 但缺 at`);
      return;
    case "workspace":
      if (typeof entry.workspace !== "string" || entry.workspace === "") throw new Error(`${where} 是 workspace 但缺 workspace`);
      if (typeof entry.at !== "number") throw new Error(`${where} 是 workspace 但缺 at`);
      return;
    case "memory_reviewed":
      if (!Number.isSafeInteger(entry.through) || entry.through < 0) throw new Error(`${where} 是 memory_reviewed 但 through 不是非负整数`);
      if (typeof entry.at !== "number") throw new Error(`${where} 是 memory_reviewed 但缺 at`);
      // 起点可缺（2026-11-17 之前的旧记录没有），有就得是不超过终点的非负整数
      if (entry.from !== undefined && (!Number.isSafeInteger(entry.from) || entry.from < 0 || entry.from > entry.through)) {
        throw new Error(`${where} 是 memory_reviewed 但 from 不是不超过 through 的非负整数`);
      }
      // 结局三项可缺（2026-11-16 之前的旧记录没有），有就得认得出
      if (entry.outcome !== undefined && !EXTRACT_OUTCOMES.includes(entry.outcome)) throw new Error(`${where} 是 memory_reviewed 但 outcome 不认识：${String(entry.outcome)}`);
      if (entry.written !== undefined && (!Number.isSafeInteger(entry.written) || entry.written < 0)) throw new Error(`${where} 是 memory_reviewed 但 written 不是非负整数`);
      if (entry.reason !== undefined && typeof entry.reason !== "string") throw new Error(`${where} 是 memory_reviewed 但 reason 不是字符串`);
      return;
    default:
      // 未知 kind：不猜、不跳过。多半是版本不匹配，接着写会写出更乱的东西。
      throw new Error(`${where} 的 kind 不认识：${String((entry as { kind?: unknown }).kind)}`);
  }
}

/**
 * `SessionInfo` 全字段验形。它会原样进 `SessionData` 交给上层，缺字段的 info
 * 不该以「恢复成功」的身份流出去。
 */
function assertSessionInfoShape(info: unknown, where: string): void {
  const i = info as Record<string, unknown> | null | undefined;
  if (i === null || i === undefined || typeof i !== "object") throw new Error(`${where} 不是对象`);
  for (const k of ["id", "name", "workspace", "product"]) {
    if (typeof i[k] !== "string") {
      throw new Error(
        k === "workspace" || k === "product"
          ? `${where} 缺 ${k}——2026-09-01 之前建的 session 没有这个字段；删掉旧的 session 目录或手工补上再启动`
          : `${where} 缺 ${k}（或不是字符串）`,
      );
    }
  }
  // agent 从产品名字符串变成 `AgentRef`（2026-09-07，角色定义）。**旧档判红**：
  // 那个字段以前存的是产品名，现在读它会把产品名当成一份角色定义——静默走错比读不出更坏。
  const ref = i["agent"] as Record<string, unknown> | null | undefined;
  if (ref === null || ref === undefined || typeof ref !== "object" || typeof ref["definition"] !== "object" || ref["definition"] === null) {
    throw new Error(
      `${where} 的 agent 不是 AgentRef（{ name?, definition }）——2026-09-07 之前建的 session 这里存的是产品名；删掉旧的 session 目录再启动`,
    );
  }
  if (ref["name"] !== undefined && typeof ref["name"] !== "string") throw new Error(`${where} 的 agent.name 不是字符串`);
  for (const k of ["createdAt", "updatedAt", "messageCount"]) {
    if (typeof i[k] !== "number") throw new Error(`${where} 缺 ${k}（或不是数字）`);
  }
  // main / status 是 2026-09-03 加的两维。**不给缺省**：少了 main 的 meta 会让 `--continue` 把
  // 别人派的活当成「上次那段对话」，少了 status 会让已关的段照样收信——两件都是静默走错，
  // 不是少一个字段。pre-release，旧档判红、删掉重来。
  if (typeof i["main"] !== "boolean") {
    throw new Error(`${where} 缺 main（或不是布尔）——2026-09-03 之前建的 session 没有这个字段；删掉旧的 session 目录再启动`);
  }
  if (i["status"] !== "active" && i["status"] !== "closed") {
    throw new Error(`${where} 的 status 不认识：${String(i["status"])}——只许 active / closed`);
  }
  // createdBy（2026-12-09）可选：之前建的会话没有它。给了就得是安全的会话 id——面板拿它拼链接、按它找那段的目录
  if (i["createdBy"] !== undefined) {
    if (typeof i["createdBy"] !== "string") throw new Error(`${where} 的 createdBy 不是字符串`);
    try {
      assertSafeSessionId(i["createdBy"]);
    } catch (e) {
      throw new Error(`${where} 的 createdBy 不是合法的会话 id：${(e as Error).message}`);
    }
  }
}

/** 新建时给的 createdBy 先验形：不是合法会话 id 的不许落盘（读回来时会被判红）。 */
function checkedCreatedBy(id: string): string {
  assertSafeSessionId(id);
  return id;
}



/**
 * entries → 运行时视图。**恢复顺序在这里定死**：messages 按入账序，compaction 取最后一次压缩的状态，
 * workspace 取最后一次切换（没切过 = 开会话的目录），记忆复盘到哪取最后一条（没有 = 0）。
 * 状态的下标必须在这份 messages 上成立（切点合法、不越界）——不成立就是坏档，判红不修。
 * 复盘下标例外：它只决定「从哪看起」，多出来的截到消息条数（写它的那一刻消息已经入账，越界只可能是档被手改过）。
 */
function project(loaded: Loaded): SessionData {
  const messages: AgentMessage[] = [];
  let compaction: CompactionState = EMPTY_COMPACTION;
  let workspace = loaded.info.workspace;
  let reviewed = 0;
  for (const e of loaded.entries) {
    if (e.kind === "message") messages.push(e.message);
    else if (e.kind === "compaction") compaction = e.compaction;
    else if (e.kind === "workspace") workspace = e.workspace;
    else if (e.kind === "memory_reviewed") reviewed = e.through;
  }
  assertCompactionFits(messages, compaction, `会话 ${loaded.info.id} 的 compaction`);
  return { info: loaded.info, messages, compaction, workspace, memoryReviewedThrough: Math.min(reviewed, messages.length) };
}

const COMPACTION_REASONS: ReadonlySet<unknown> = new Set<CompactionReason>(["auto", "overflow", "manual", "idle"]);

/**
 * 改一段 session 的持久状态（`active` ↔ `closed`，2026-09-03）。
 *
 * **不经 `SessionService` 实例**：`close` 的调用方常常没有打开那一段（会话管理界面关的是**别人**），
 * 硬要先 `createOrResume` 等于为了改一个字段把整份 entries 读一遍。这里只读改写 meta 一个文件。
 *
 * meta 不存在 = 那一段一句话没说过（空会话不落盘），**判红**——静默建一份 meta 出来
 * 会把「没有这段」变成「有一段关掉的」，两件事不一样。
 */
export async function setSessionStatus(store: SessionStore, sessionId: string, status: SessionInfo["status"]): Promise<void> {
  assertSafeSessionId(sessionId);
  const raw = await store.read(META_FILE);
  if (raw === null) throw new Error(`会话 ${sessionId} 没有 ${META_FILE}：改不了状态（它可能一句话都没说过）`);
  let info: SessionInfo;
  try {
    info = JSON.parse(raw) as SessionInfo;
  } catch (e) {
    throw new Error(`会话 ${sessionId} 的 ${META_FILE} 解不开：${(e as Error).message}`);
  }
  assertSessionInfoShape(info, `会话 ${sessionId} 的 ${META_FILE}`);
  if (info.status === status) return;
  await store.write(META_FILE, JSON.stringify({ ...info, status, updatedAt: Date.now() }));
}

/**
 * 盘上全部会话的清单（只读 meta，不读 entries），按 `updatedAt` 降序。
 *
 * **`root` 是 session 目录的上一层**（`<ECHO_HOME>/sessions/`），不是某一段的目录——一段 session
 * 就是一个状态根，它自己看不见别的段。所以这是个自由函数而不是 `SessionService` 的方法：
 * 装配前挑「续哪一段」（`--continue`）、会话列表工具、宿主的 `sessions.list()` 都从这里读，
 * 三个消费者共用一份实现。
 *
 * **一句话没说过的段不在清单里**：新建时不落 meta（见 `createOrResume`），所以启动即退出不留痕。
 *
 * 坏 meta **判红**，与恢复同一姿态——清单里静默少一条比整个报错更危险：少的那条正好可能是用户要续的。
 * **列出来之后、读之前 meta 没了的那一段跳过**（与 `InboxStore.restore` 同口径）：那是别的进程里一段空会话正好收摊、
 * 撤掉了 meta，不是坏档。零长 / 解不开的 meta 仍是坏档。
 */
export async function listSessions(root: SessionStore): Promise<SessionInfo[]> {
  const out: SessionInfo[] = [];
  for (const id of await sessionIds(root)) {
    const info = await readSessionInfo(root, id);
    if (info !== null) out.push(info);
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * `root` 下可能是一段会话的目录名。有浅层列举（`StorageDir.children`）就只看这一层：成本随会话**段数**涨，
 * 不随所有会话的 entry 总数涨（entry 一条一文件）。没有的字节面退回递归 `list`、认 `<id>/meta.json`。
 * 两条路交出的 id 不必相同（浅层那条会带上没有 meta 的目录），读 meta 那一步把没有的滤掉，清单相同。
 */
async function sessionIds(root: SessionStore): Promise<string[]> {
  if (root.children !== undefined) {
    return (await root.children("")).filter((name) => name.endsWith("/")).map((name) => name.slice(0, -1));
  }
  const ids: string[] = [];
  for (const p of await root.list("")) {
    if (!p.endsWith(`/${META_FILE}`)) continue;
    const id = p.slice(0, -(META_FILE.length + 1));
    if (!id.includes("/")) ids.push(id); // 只认 <id>/meta.json 这一层
  }
  return ids;
}

/**
 * 读 `root`（session 目录的上一层）里 `<id>/meta.json` 这一段的 meta。没有 = null（一句话没说过、或已撤掉）；
 * 解不开、形状不对、id 与目录名对不上都判红。只读这一个文件——给一段发消息不用列全部会话。
 */
export async function readSessionInfo(root: SessionStore, id: string): Promise<SessionInfo | null> {
  return parseSessionInfo(await root.read(`${id}/${META_FILE}`), id);
}

/** 同上，但 `store` 就是这一段自己的存储（`createEcho({ store })` 的那个），不是上一层（2026-12-23）。 */
export async function readOwnSessionInfo(store: SessionStore, id: string): Promise<SessionInfo | null> {
  return parseSessionInfo(await store.read(META_FILE), id);
}

function parseSessionInfo(raw: string | null, id: string): SessionInfo | null {
  if (raw === null) return null;
  let info: SessionInfo;
  try {
    info = JSON.parse(raw) as SessionInfo;
  } catch (e) {
    throw new Error(`会话 ${id} 的 ${META_FILE} 解不开：${(e as Error).message}`);
  }
  assertSessionInfoShape(info, `会话 ${id} 的 ${META_FILE}`);
  if (info.id !== id) throw new Error(`会话目录 ${id} 的 ${META_FILE} 里 id 是 '${info.id}'，与目录名对不上`);
  return info;
}
