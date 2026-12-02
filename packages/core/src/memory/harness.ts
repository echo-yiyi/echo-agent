// MemoryHarness:记忆的操作面(与 SkillHarness / ToolHarness 平级的资源宿主)。
//
// 结构(2026-08-05 用户拍定):
//   **方法是唯一写路径,工具是薄壳**——view/create/strReplace/insert/delete/rename 是
//   harness 上的真方法;六动词工具逐个调它们。上层复写工具(比如自己的 remember),
//   里面调我们的 create 即可——计数、索引重建都在方法里,换工具断不了。
//   **给模型看的格式不归这里**——MemoryHarness 只管操作与数据;规则与正文怎么写见 compose.ts 的
//   renderMemoryRules(system 的规则段)与 renderMemoryContent(messages 载体的正文段)。
//
// 一致性(继承 Hermes 的取舍):盘上 read-after-write,给模型看的那份正文会话内冻结——
// run 中途写盘,工具立刻读得到;开头那条记忆正文到作废重取时才变,不破 prompt cache。

import { errText } from "../errors.ts";
import type { AgentEvent, AgentListener } from "../events.ts";
import { environmentMessage, type AgentMessage } from "../messages.ts";
import type { Diagnostic } from "../errors.ts";
import type { CapabilityFactSink } from "../observability/fact-sink.ts";
import type { DreamDecision, MemoryFact, MemoryIndexOutcome, MemoryMutationStage, MemoryOperation } from "./observe.ts";

/** MemoryHarness 要 agent 给的**只有一件**：索引重建、写盘失败要能说出来。 */
export type MemoryDeps = { report?: (d: Diagnostic) => void };
import { PROMPT_ORDER, type PromptSection } from "../prompt/types.ts";
import { toolError, toolOk, type AgentToolResult, type ModelTool } from "../tools/types.ts";
import { defaultCheckWrite, defaultComposeMemory, hasDotSegment, indexEntries, renderIndex, renderMemoryContent, renderMemoryRules } from "./compose.ts";
import {
  DEFAULT_DREAM_GATES,
  DREAM_LOCK_STALE_MS,
  defaultDreamPrompt,
  dreamStatePath,
  readDreamState,
  writeDreamState,
  DREAM_RESIDENT_FLOOR,
  type DreamGates,
  type DreamPrompt,
  type DreamState,
} from "./dream.ts";
import { DEFAULT_EXTRACT_SETTINGS, type ExtractSettings } from "./extract.ts";
import { createMemoryTool, hasHiddenSegment, normalizeMemoryPath, TASK_MEMORY_TOOL_DESCRIPTION, TASK_MEMORY_TOOL_PARAMETERS, type CreateMemoryToolOptions, type MemoryToolParams } from "./tool.ts";
import { lateBoundMemoryDir, safeScopeSegment, splitScopePath, type LateBoundMemoryDir, type MemoryScopeTable } from "./scope.ts";
import { acquireMemoryLock, assertFresh, withMemoryRegionLock } from "./lock.ts";
import { StorageLockBusy } from "../storage/name-lock.ts";
import { memoryOps, type MemoryCommand } from "./tool-commands.ts";
import {
  declaredScopes,
  MEMORY_INDEX_FILE,
  memoryOwns,
  memoryPaths,
  type AnyMemory,
  type CheckWrite,
  type ComposeMemory,
  type IndexedMemory,
  type MemoryDir,
} from "./types.ts";

export const MEMORY_KIND = "memory";

export type MemoryHarnessOptions = {
  /**
   * **传了 = 完全接管**:这些直接装上,`echo:memory` 那组内建模块不出场。
   * 不传 = 内建三个由 `echo:memory` 经 `AgentMemory.module()` 注册——与第三方同一条路
   * (2026-09-08,对齐压缩的 `builtin` 分法)。
   */
  memories?: readonly AnyMemory[];
  /** 整理的门，**整份替换** `DEFAULT_DREAM_GATES`（产品配的那份在装配层已与缺省合好，见 `resolveDreamOptions`）。 */
  dream?: DreamGates;
  /** 整理指令怎么写（2026-11-17）。缺省 `defaultDreamPrompt`。 */
  dreamPrompt?: DreamPrompt;
  /** 提取的节奏与上限，已补齐缺省的那份（装配层由 `resolveExtractOptions` 给）。缺省 `DEFAULT_EXTRACT_SETTINGS`。 */
  extract?: ExtractSettings;
  /** 替换组装分发(支持自定义 mode 时用)。 */
  composeMemory?: ComposeMemory;
  /** 替换写入校验分发。 */
  checkWrite?: CheckWrite;
  /** 透传给缺省工具工厂(description / 逐命令 handlers)。 */
  tool?: CreateMemoryToolOptions;
  /** 一次提交等锁最多多久（缺省 `DEFAULT_LOCK_TIMEOUT_MS`）。测试用它把「等不到」压到毫秒级。 */
  lockTimeoutMs?: number;
};

/**
 * 记忆的一整包:模块表 + 落盘口 + 组装/校验分发 + 闸 + 计数 + 回调。
 *
 * **为什么是复数 `AgentMemories`**:单数 `AgentMemory` 在领域模型里有主——
 * 它是「agent 自己那份记忆」(agentMemory 模块,与 userMemory / CustomMemories 并列,
 * 判别联合与 message 同构,见 types.ts)。容器不许抢模块的词(2026-08-05 用户指出)。
 *
 * **跟 background / mcp / schedule 同一个理由做成上下文而不是裸 Map**:它需要
 * 落盘口与 agent 侧回调,单靠一个 `Map<string, AnyMemory>` 表达不了（2026-08-05 用户拍定）。
 */
export type AgentMemories = MemoryDeps & {
  /** 模块表:装的是 `AnyMemory` 本体。 */
  memories: Map<string, AnyMemory>;
  /**
   * 记忆的字节面。**它是延迟绑定的**——作用域的根要等 session 从盘上加载完
   * (workspace / 角色 / 产品都是 session 级事实)才解析,绑定前任何读写都抛。
   */
  dir: MemoryDir;
  /** 作用域表的来源。`binding.bind(table)` 由装配层在 `start()` 里调一次。 */
  binding: LateBoundMemoryDir;
  composeFn: ComposeMemory;
  checkFn: CheckWrite;
  gates: DreamGates;
  /** 整理指令怎么写（`dreamTask` 读）。 */
  dreamPromptFn: DreamPrompt;
  /** 提取的节奏与上限（`Agent` 排提取、起提取子循环时读）。 */
  extract: ExtractSettings;
  toolOpts?: CreateMemoryToolOptions;
  /**
   * 内建那三个模块该不该由 `echo:memory` 注册。传了 `memories` = 完全接管 → false。
   * 放在这里而不是让装配方自己记:它是 `createAgentMemories` 那一刻就定了的事实。
   */
  builtinModules: boolean;
  /** 一次提交等锁最多多久；不给用字节面的缺省。 */
  lockTimeoutMs?: number;
  /** 距上次 dream 的写次数 / 轮次——闸靠它判。 */
  writesSinceDream: number;
  turnsSinceDream: number;
  /**
   * 领域观测 sink（module-local、永不抛）：五种 mutation 的最外层与 compose 各发一次事实。
   * 没挂 = 不发。由 composition root / Agent 挂；工具与上层复写看不见它，也不该碰它。
   */
  observe?: CapabilityFactSink<MemoryFact>;
};

/**
 * 一个读写方读到过的版本：路径 → 它上次看到的全文（2026-09-11）。
 *
 * 提交锁只罩住一次工具调用，而模型「读完 → 思考 → 写回」横跨好几次调用：中间别的 session 写过一笔，
 * 它凭旧内容整份写回，就把那一笔吃掉了（两次写入没有同时发生，锁拦不住）。所以**整份覆写已有文件、
 * insert、delete** 先核对「你上次看到的还是不是现在这一版」，不是就拒，让它重看。
 * `str_replace` 不核对——old_str 在最新内容上找得到本身就是核对；`rename` 搬的就是最新内容。
 *
 * **每个读写方一份**：前台那把工具、每次提取、每次整理各自一份（`createMemoryTool` 里建）。
 * 共用一份的话，提取看过的版本会替前台作保。程序直接调写方法、不给它，就不核对。
 */
export type MemoryReads = Map<string, string>;

/**
 * 一把记忆工具自己的那份调用方状态（2026-09-14 由 `MemoryReads` 扩成）：读到过的版本，以及这把工具的写入事实往哪发。
 * 子循环里那把工具带自己的 `observe`——写入事实挂在那个循环实例的 run 上；记忆面上挂的那个取的是 Agent 此刻开着的
 * admission run，提取 / 整理跑在它之后或与它并行，记出来的 run 是空的或是错的（2026-09-14 实测）。
 */
export type MemoryCaller = {
  readonly reads: MemoryReads;
  readonly observe?: CapabilityFactSink<MemoryFact>;
  /**
   * 这次写入所在的那次工具调用（因果，2026-12-02）：工具从执行上下文显式交进来，写入的事实带上它，观测据此挂到那次调用上。
   * 宿主直接调这几个函数时不给。
   */
  readonly toolCallId?: string;
  /**
   * 这把工具写这些文件时不许低于的长度（2026-11-17，整理那把用）：路径 → 整理开始时的长度与下限。
   * 写之后的全文短于下限就拒；删整个文件也拒。见 `DREAM_RESIDENT_FLOOR`。
   */
  readonly floor?: ReadonlyMap<string, Readonly<{ from: number; min: number }>>;
};

/** `dir` 必给（2026-08-17 起）：能力层不自带落盘默认件，理由见下方 doc comment。评测/单测传 InMemoryDir。 */
/**
 * **`dir` 必给，本层不自带落盘默认件**（2026-08-17，C12/D16）。
 *
 * 从前这里写 `dir ?? new FileDir(join(echoHome(), "memory"))`——一个「顺手带的默认实现」，
 * 代价是把 `node:fs`/`node:os` 拖进 `Agent` 的依赖闭包：能力层只该定义语义与端口，
 * 默认件属于装配层（「Agent 拥有 Service，外部注入 Store」）。
 *
 * 「默认落盘」不是没有了，是**上移**：M3 的 `await createAgent()`（async，D17）负责注入 FileDir。
 */
export function createAgentMemories(opts?: MemoryHarnessOptions): AgentMemories {
  const binding = lateBoundMemoryDir();
  const ctx: AgentMemories = {
    memories: new Map(),
    dir: binding.dir,
    binding,
    composeFn: opts?.composeMemory ?? defaultComposeMemory,
    checkFn: opts?.checkWrite ?? defaultCheckWrite,
    gates: opts?.dream ?? DEFAULT_DREAM_GATES,
    dreamPromptFn: opts?.dreamPrompt ?? defaultDreamPrompt,
    extract: opts?.extract ?? DEFAULT_EXTRACT_SETTINGS,
    ...(opts?.tool !== undefined ? { toolOpts: opts.tool } : {}),
    builtinModules: opts?.memories === undefined,
    ...(opts?.lockTimeoutMs !== undefined ? { lockTimeoutMs: opts.lockTimeoutMs } : {}),
    writesSinceDream: 0,
    turnsSinceDream: 0,
  };
  for (const m of opts?.memories ?? []) addMemory(ctx, m);
  return ctx;
}

/**
 * 作用域表就位:装配层在 `start()` 里 session 加载完之后调**一次**。
 * 这一刻才谈得上"这个模块点的层存不存在""两个模块的路径重不重叠"——绑定前没有层可查。
 */
export function bindMemoryScopes(ctx: AgentMemories, table: MemoryScopeTable): void {
  if (ctx.binding.bound()) return;
  ctx.binding.bind(table);
  for (const m of ctx.memories.values()) assertScopesResolve(ctx, m);
  const seen: AnyMemory[] = [];
  for (const m of ctx.memories.values()) {
    assertNoPathOverlap(ctx, m, seen);
    seen.push(m);
  }
}

/** 当前的作用域表;绑定前抛(那说明有人在 session 加载完之前碰记忆)。 */
export function memoryScopeTableOf(ctx: AgentMemories): MemoryScopeTable {
  return ctx.binding.table();
}

/* ───────────── 模块注册表(开的地方) ───────────── */

/**
 * 撞名 fail-loud。**路径重叠与层名合法性要等作用域表就位**——绑定之前没有层可查,
 * 所以那两项校验:绑定前注册的攒到 `bindMemoryScopes()` 一起做,绑定后注册的当场做。
 */
export function addMemory(ctx: AgentMemories, memory: AnyMemory): void {
  if (ctx.memories.has(memory.name)) {
    throw new Error(`记忆模块 '${memory.name}' 已存在;先 remove 再 add`);
  }
  if (ctx.binding.bound()) {
    assertScopesResolve(ctx, memory);
    assertNoPathOverlap(ctx, memory, [...ctx.memories.values()]);
  }
  ctx.memories.set(memory.name, memory);
}

/** 模块点名的层必须在本次装配里存在。点到不存在的 = 那部分记忆无声消失,所以 fail-loud。 */
function assertScopesResolve(ctx: AgentMemories, memory: AnyMemory): void {
  const declared = declaredScopes(memory);
  if (declared === undefined) return;
  const table = ctx.binding.table();
  const missing = declared.filter((s) => !table.byName.has(s));
  if (missing.length > 0) {
    const known = table.entries.map((e) => e.def.name).join(" / ") || "(本次装配没有任何记忆作用域)";
    throw new Error(`记忆模块 '${memory.name}' 点了本次装配里没有的作用域:${missing.join(", ")}(可用:${known})`);
  }
}

/** 路径重叠会让写入路由二义(一个 path 两个预算域)。比的是**带作用域的全路径**。 */
function assertNoPathOverlap(ctx: AgentMemories, memory: AnyMemory, against: readonly AnyMemory[]): void {
  const table = ctx.binding.table();
  for (const mine of memoryPaths(table, memory)) {
    for (const existing of against) {
      if (existing.name === memory.name) continue;
      for (const theirs of memoryPaths(table, existing)) {
        if (covers(theirs.path, mine.path) || covers(mine.path, theirs.path)) {
          throw new Error(`记忆模块路径重叠:'${memory.name}'(${mine.path}) 与 '${existing.name}'(${theirs.path})`);
        }
      }
    }
  }
}

export function removeMemoryRegion(ctx: AgentMemories, name: string): boolean {
  return ctx.memories.delete(name);
}

export function listMemories(ctx: AgentMemories): readonly AnyMemory[] {
  return [...ctx.memories.values()];
}

export function getMemory(ctx: AgentMemories, name: string): AnyMemory | undefined {
  return ctx.memories.get(name);
}

/** 写入路由:path 归哪个模块管。 */
export function memoryFor(ctx: AgentMemories, path: string): AnyMemory | undefined {
  const table = ctx.binding.table();
  for (const m of ctx.memories.values()) if (memoryOwns(table, m, path)) return m;
  return undefined;
}

/* ───────────── 操作方法:唯一写路径(工具与上层复写共用) ─────────────
   全部收相对路径(也认 /memories/ 前缀),内部统一 jail;绝不 throw,失败 = error 结果。 */

/** 看目录("" = 全部模块概览,目录以 / 结尾)或文件(带行号)。 */
export async function memoryView(ctx: AgentMemories, rawPath: string, caller?: MemoryCaller): Promise<AgentToolResult> {
  try {
    const path = normalizeMemoryPath(rawPath);
    if (path === "" || path.endsWith("/")) {
      // 点开头的段是内部状态(.dream/):jail 不许读写,列目录时也不许露出来
      const files = (await ctx.dir.list(path)).filter((f) => !hasHiddenSegment(f));
      if (path !== "") return toolOk(files.length > 0 ? files.join("\n") : `${path} (empty directory)`);
      // 概览:一个模块在每一层各一行,层的顺序就是作用域表的 order
      const lines: string[] = [];
      const table = ctx.binding.table();
      for (const m of ctx.memories.values()) {
        for (const { path: full } of memoryPaths(table, m)) {
          if (full.endsWith("/")) {
            const inside = files.filter((f) => f.startsWith(full));
            lines.push(`${full} (${inside.length} files)`);
            for (const f of inside) lines.push(`  ${f}`);
          } else {
            lines.push(`${full}${files.includes(full) ? "" : " (empty)"}`);
          }
        }
      }
      return toolOk(lines.length > 0 ? lines.join("\n") : "(no memories yet)");
    }
    const content = await ctx.dir.read(path);
    if (content === null) return toolError(`'${path}' does not exist`);
    caller?.reads.set(path, content);
    return toolOk(content.split("\n").map((l, i) => `${i + 1}\t${l}`).join("\n"));
  } catch (e) {
    return toolError(errText(e));
  }
}

/**
 * 建/整文件覆写。上层自己的写入工具(remember 之类)最终都该落到这里。
 * 给了 `reads`：覆写已有文件前核对它读到的就是现在这一版（见 `MemoryReads`）；新建不用先看。
 */
export async function memoryCreate(ctx: AgentMemories, rawPath: string, text: string, caller?: MemoryCaller): Promise<AgentToolResult> {
  return writeMemory(
    ctx,
    "create",
    rawPath,
    async (path) => {
      const current = await ctx.dir.read(path);
      const unread = checkRead(caller?.reads, path, current);
      if (unread !== null) return unread;
      return current === null ? { ok: true, content: text } : { ok: true, content: text, basedOn: current };
    },
    (path, n) => `Wrote ${path} (${n} characters)`,
    caller,
  );
}

/** 把唯一出现的 oldStr 换成 newStr。零命中/多义都拒(为 LLM 设计的寻址协议)。 */
export async function memoryStrReplace(ctx: AgentMemories, rawPath: string, oldStr: string, newStr: string, caller?: MemoryCaller): Promise<AgentToolResult> {
  if (oldStr === "") {
    return finishMemoryMutation(ctx, caller, { operation: "replace", path: pathForFact(rawPath), at: Date.now() }, rejected("empty_old_str", "str_replace needs old_str"));
  }
  return writeMemory(
    ctx,
    "replace",
    rawPath,
    async (path) => {
      const content = await ctx.dir.read(path);
      if (content === null) return reject("not_found", `'${path}' does not exist`);
      const hits = content.split(oldStr).length - 1;
      if (hits === 0) return reject("old_str_not_found", `old_str not found (view '${path}' first and copy the exact text)`);
      if (hits > 1) return reject("old_str_ambiguous", `old_str occurs ${hits} times; it must be unique, include more context`);
      // 函数替换：new_str 里的 `$$` / `$&` / `$'` 原样写进去，不当替换模式
      return { ok: true, content: content.replace(oldStr, () => newStr), basedOn: content };
    },
    (path, n) => `Replaced one occurrence in ${path} (now ${n} characters)`,
    caller,
  );
}

/** 在第 line 行之后插入(0 = 文件开头)。 */
export async function memoryInsert(ctx: AgentMemories, rawPath: string, line: number, text: string, caller?: MemoryCaller): Promise<AgentToolResult> {
  if (!Number.isInteger(line) || line < 0) {
    return finishMemoryMutation(ctx, caller, { operation: "insert", path: pathForFact(rawPath), at: Date.now() }, rejected("bad_line", "insert_line must be an integer ≥ 0 (0 = start of file)"));
  }
  return writeMemory(
    ctx,
    "insert",
    rawPath,
    async (path) => {
      const content = await ctx.dir.read(path);
      if (content === null) return reject("not_found", `'${path}' does not exist (use create for a new file)`);
      // 按行号插：文件在你看过之后变了，行号就对不上了
      const unread = checkRead(caller?.reads, path, content);
      if (unread !== null) return unread;
      const lines = content.split("\n");
      if (line > lines.length) return reject("line_out_of_range", `insert_line out of range: the file has only ${lines.length} lines`);
      lines.splice(line, 0, text);
      return { ok: true, content: lines.join("\n"), basedOn: content };
    },
    (path, n) => `Inserted after line ${line} of ${path} (now ${n} characters)`,
    caller,
  );
}

export async function memoryDelete(ctx: AgentMemories, rawPath: string, caller?: MemoryCaller): Promise<AgentToolResult> {
  const at = Date.now();
  const norm = normalizeOrReject(rawPath);
  if (!norm.ok) return finishMemoryMutation(ctx, caller, { operation: "delete", path: pathForFact(rawPath), at }, norm.verdict);
  const path = norm.path;
  const frame: MutationFrame = { operation: "delete", path, owner: memoryFor(ctx, path), at };
  if (path === "" || path.endsWith("/")) return finishMemoryMutation(ctx, caller, frame, rejected("not_a_file", "delete needs a file path, not a directory"));
  const guard = guardIndexFile(path);
  if (guard !== null) return finishMemoryMutation(ctx, caller, frame, rejected("index_file_protected", guard));
  // 与 writeMemory 同一道闸（review 2026-09-07）：此前 delete 不查模块归属，模型能删掉自己建不出来的文件。
  // **放在锁外**：它是纯判断，注定被拒的请求不必先去排一次队。
  if (frame.owner === undefined) {
    return finishMemoryMutation(ctx, caller, frame, rejected("outside_regions", `Path '${path}' is not inside any memory module. Modules: ${describeModules(ctx)}`));
  }
  const deleteDenied = opsGate(frame.owner, "delete");
  if (deleteDenied !== null) return finishMemoryMutation(ctx, caller, frame, rejected("op_not_supported", deleteDenied));
  const shrunk = belowFloor(caller, path, 0);
  if (shrunk !== null) return finishMemoryMutation(ctx, caller, frame, rejected("below_floor", shrunk));
  // 删也是「读改写」的一种（存在性检查 + 删 + 重建索引），进与 writeMemory 同一把提交锁
  return commitUnderLock(ctx, caller, frame.owner, path, frame, async () => {
    // 删掉的是你看过的那一版吗：看过之后别人往里写了一笔，删掉就把那一笔一起删了
    if (caller !== undefined) {
      let current: string | null;
      try {
        current = await ctx.dir.read(path);
      } catch (e) {
        return finishMemoryMutation(ctx, caller, frame, failed("read", errText(e)));
      }
      if (current === null) return finishMemoryMutation(ctx, caller, frame, rejected("not_found", `'${path}' does not exist`));
      const unread = checkRead(caller?.reads, path, current);
      if (unread !== null && !unread.ok) return finishMemoryMutation(ctx, caller, frame, rejected(unread.reasonCode, unread.message));
    }
    let removed: boolean;
    try {
      removed = await ctx.dir.remove(path);
    } catch (e) {
      return finishMemoryMutation(ctx, caller, frame, failed("remove", errText(e)));
    }
    if (!removed) return finishMemoryMutation(ctx, caller, frame, rejected("not_found", `'${path}' does not exist`));
    caller?.reads.delete(path);
    await bumpWriteCounter(ctx, path);
    const indexOutcome = await refreshIndex(ctx, frame.owner, path);
    return finishMemoryMutation(ctx, caller, frame, committed(undefined, indexOutcome, `Deleted ${path}`));
  });
}

/**
 * 同模块内改名。跨模块 = 换预算域,不许静默发生——读出来在目标模块重新 create。
 *
 * **不复用公开的 `memoryCreate()`**：那会在 rename 之外再发一条 create 事实（「rename 内部不得双发」）。
 * 目标写成功、源删失败是 **partial**（带 stage），不能谎报 committed，也不能像从前那样报成整体失败。
 */
export async function memoryRename(ctx: AgentMemories, rawFrom: string, rawTo: string, caller?: MemoryCaller): Promise<AgentToolResult> {
  const at = Date.now();
  const normFrom = normalizeOrReject(rawFrom);
  if (!normFrom.ok) return finishMemoryMutation(ctx, caller, { operation: "rename", path: pathForFact(rawFrom), toPath: pathForFact(rawTo), at }, normFrom.verdict);
  const normTo = normalizeOrReject(rawTo);
  if (!normTo.ok) return finishMemoryMutation(ctx, caller, { operation: "rename", path: normFrom.path, toPath: pathForFact(rawTo), at }, normTo.verdict);
  const from = normFrom.path;
  const to = normTo.path;
  const fromOwner = memoryFor(ctx, from);
  const frame: MutationFrame = { operation: "rename", path: from, toPath: to, owner: fromOwner, at };
  if (to === "" || to.endsWith("/")) return finishMemoryMutation(ctx, caller, frame, rejected("not_a_file", "new_path needs a file path"));
  const toOwner = memoryFor(ctx, to);
  if (fromOwner === undefined || toOwner === undefined || fromOwner.name !== toOwner.name) {
    return finishMemoryMutation(ctx, caller, frame, rejected("cross_region", `rename must stay within one region (${String(fromOwner?.name)} → ${String(toOwner?.name)})`));
  }
  // 换层 = 换「谁看得见」,也换预算域:同样不许靠 rename 静默发生——读出来在目标层重新 create
  const fromScope = splitScopePath(from)?.scope;
  const toScope = splitScopePath(to)?.scope;
  if (fromScope !== toScope) {
    return finishMemoryMutation(
      ctx,
      caller,
      frame,
      rejected("cross_scope", `rename must stay within one scope (${String(fromScope)} → ${String(toScope)}); create it in the other layer instead`),
    );
  }
  const renameDenied = opsGate(fromOwner, "rename");
  if (renameDenied !== null) return finishMemoryMutation(ctx, caller, frame, rejected("op_not_supported", renameDenied));
  const guard = guardIndexFile(from) ?? guardIndexFile(to);
  if (guard !== null) return finishMemoryMutation(ctx, caller, frame, rejected("index_file_protected", guard));
  // rename 只在同一层同一个模块内（跨层跨模块在前面已拒），所以一把「层 × 模块」的提交锁就罩住了源与目标
  return commitUnderLock(ctx, caller, fromOwner, to, frame, async () => {
  let content: string | null;
  let existing: string | null;
  try {
    content = await ctx.dir.read(from);
    existing = content === null ? null : await ctx.dir.read(to);
  } catch (e) {
    return finishMemoryMutation(ctx, caller, frame, failed("read", errText(e)));
  }
  if (content === null) return finishMemoryMutation(ctx, caller, frame, rejected("not_found", `'${from}' does not exist`));
  if (existing !== null) return finishMemoryMutation(ctx, caller, frame, rejected("target_exists", `Target '${to}' already exists`));
  let verdict: Awaited<ReturnType<CheckWrite>>;
  try {
    verdict = await ctx.checkFn(fromOwner, ctx.dir, to, content);
  } catch (e) {
    return finishMemoryMutation(ctx, caller, frame, failed("check", errText(e)));
  }
  if (!verdict.ok) return finishMemoryMutation(ctx, caller, frame, rejected("budget_exceeded", verdict.reason));
  try {
    await ctx.dir.write(to, content);
  } catch (e) {
    return finishMemoryMutation(ctx, caller, frame, failed("write", errText(e)));
  }
  await bumpWriteCounter(ctx, to);
  try {
    await ctx.dir.remove(from);
  } catch (e) {
    if (caller?.reads.get(from) === content) caller.reads.set(to, content);
    const indexOutcome = await refreshIndex(ctx, fromOwner, to);
    return finishMemoryMutation(ctx, caller, frame, partial("remove-source", indexOutcome, `Renamed ${from} to ${to} but failed to remove the source: ${errText(e)}`));
  }
  // 账跟着文件搬：看过的是哪一版，搬过去还是那一版；没看过（或看的是旧版）就两头都不记
  if (caller !== undefined) {
    const knew = caller.reads.get(from) === content;
    caller.reads.delete(from);
    if (knew) caller.reads.set(to, content);
  }
  const indexOutcome = await refreshIndex(ctx, fromOwner, to);
  return finishMemoryMutation(ctx, caller, frame, committed(content.length, indexOutcome, `Renamed ${from} to ${to}`));
  });
}

/* ───────────── 记忆给模型看的两段(格式在 compose.ts):规则段进 system,正文段是 messages 载体 ───────────── */

/** 记忆正文段的名字（也是那条环境消息出门时的 `source`）。规则段叫 `memory`。 */
export const MEMORY_CONTENTS_SECTION = "memory-contents";

/**
 * 记忆的两段 prompt（由 `echo:memory` builtin 注册）：
 *   · `memory`（system）：规则——模块、层、怎么写、正文的地位。不读盘、会话内逐字不变。
 *   · `memory-contents`（`carrier: "messages"`）：各模块存着的内容。内容是模型写的，不进 system，
 *     是对话最前面的一条消息（`docs/decisions/implemented/2026-11-13-memory-content-out-of-system.md`）；会话内冻结，见 `MemoryFreeze`。
 */
export function memoryPromptSections(ctx: AgentMemories, frozen: MemoryFreeze): readonly PromptSection[] {
  return [
    { name: "memory", order: PROMPT_ORDER.memory, render: () => renderMemoryRules(ctx) },
    { name: MEMORY_CONTENTS_SECTION, order: PROMPT_ORDER.memory, carrier: "messages", render: () => memoryContents(ctx, frozen) },
  ];
}

/**
 * 记忆正文段：**会话内冻结**（2026-10-29 用户拍板，决策见
 * `docs/decisions/implemented/2026-10-29-memory-frozen-in-system.md`；2026-11-13 起它不在 system 里，冻结照旧）。
 *
 * 为什么不每个 run 重组：provider 的缓存按前缀命中，这条消息之后是整段对话——两次 run
 * 之间记忆一变，下一次请求就丢掉这一大截缓存（实测 98% → 38%，对话越长越低）。所以第一次组装时
 * 取一次，之后原样复用；记忆的变化由 `memoryUpdateMessage` 在下一个 run 开头追加一条**通知**——
 * 只列哪些文件变了，不带内容（2026-11-03；此前每次都追加整段新记忆，长会话里堆着几十份几乎一样的全量快照）。
 *
 * `text`：冻结的那份正文——`null` = 没冻结（会话里还没装过，或刚作废）；`""` = 冻结那一刻没有可展示的内容。
 * `files`：冻结那一刻每个记忆文件的内容，通知按它比出变化；发过一次通知就换成那一刻的。
 *
 * 由 Agent 持有：只有它知道何时作废——压缩改写了历史、transcript 被清空或换掉，两样都置回 null，
 * 下一次组装重取（完整的现行内容随之回到正文段）。
 */
/**
 * 冻结的记忆正文与两份文件版本：`files` 是变化通知的基线（每发一条通知换成此刻的）；`shown` 是正文冻结那一刻的版本，
 * 即上文开头那条正文展示的内容（2026-11-17，提取的「Stored now」据它只给之后变过的模块）。作废时三项一起清。
 */
export type MemoryFreeze = { text: string | null; files: ReadonlyMap<string, string> | null; shown: ReadonlyMap<string, string> | null };

/** 记忆变化通知的 `source`（环境消息的开放来源字符串）。 */
export const MEMORY_SOURCE = "memory";

/** 记忆正文段这次渲染出的文本：冻结过就原样给，没冻结就读盘、组装、冻结。没有可展示的内容 = ""（不出消息）。 */
export async function memoryContents(ctx: AgentMemories, frozen: MemoryFreeze): Promise<string> {
  if (frozen.text !== null) {
    // 沿用冻结那份：记一笔「这次没重读盘」（sink 永不抛，兜一层不让观测影响组装）
    try {
      ctx.observe?.offer({ kind: "compose", reused: true, occurredAt: Date.now() });
    } catch {
      // 观测层的异常不进组装
    }
    return frozen.text;
  }
  // 作用域没绑之前组装出来的没有内容（读不到盘），不能冻结——否则整段会话都看不到记忆
  if (!ctx.binding.bound()) return await renderMemoryContent(ctx);
  // 正文与变化基线出自**同一份读**：每个文件只读一次，基线先读、组装复用同一份内容。分两次读盘的话，
  // 后台写入恰好落在两次之间，基线已是新版、正文还是旧版，这次变化就永远不通知
  const once = readOnce(ctx.dir);
  const files = await memoryFileVersions(ctx, once);
  const text = await renderMemoryContent(ctx, once);
  frozen.text = text;
  frozen.files = files;
  frozen.shown = files;
  return text;
}

/**
 * 本 run 开头要不要追加一条记忆变化**通知**（2026-11-03）：此刻的记忆文件与上次的基线（冻结那一刻，或上一条通知那一刻）
 * 不同，就返回一条环境消息，**只列路径**——哪些改了、新增了、删掉了，不带内容；模型要用就 view。发完基线换成此刻的。
 *
 * 为什么不带内容（参照物也只列路径）：提取写的东西本来就出自这场对话，再贴一遍是重复；此前整段重贴，
 * 每变一次就在 transcript 里多一份全量快照，长会话里堆着几十份。完整内容在下一次作废（压缩 / reset / 续会话）后
 * 随重新冻结的正文段回来。
 *
 * `frozen.files === null` = 这一轮没有冻结的记忆正文（没装 `echo:memory`、或刚作废），不发。
 */
export async function memoryUpdateMessage(ctx: AgentMemories, frozen: MemoryFreeze): Promise<AgentMessage | null> {
  if (frozen.text === null || frozen.files === null) return null;
  const current = await memoryFileVersions(ctx);
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [path, text] of current) {
    const before = frozen.files.get(path);
    if (before === undefined) added.push(path);
    else if (before !== text) changed.push(path);
  }
  for (const path of frozen.files.keys()) if (!current.has(path)) removed.push(path);
  if (changed.length + added.length + removed.length === 0) return null;
  frozen.files = current;
  return environmentMessage(memoryChangeNotice(changed, added, removed), MEMORY_SOURCE);
}

/** 一类最多列几条路径：再多就只说还有几条——通知要短，模型要细看自己去 view 目录。 */
const NOTICE_PATHS_MAX = 20;

function memoryChangeNotice(changed: readonly string[], added: readonly string[], removed: readonly string[]): string {
  const line = (label: string, paths: readonly string[]): string[] => {
    if (paths.length === 0) return [];
    const shown = paths.slice(0, NOTICE_PATHS_MAX).join(", ");
    return [`- ${label}: ${shown}${paths.length > NOTICE_PATHS_MAX ? ` (and ${paths.length - NOTICE_PATHS_MAX} more)` : ""}`];
  };
  return [
    "Memory files changed since the memory snapshot at the start of this conversation was taken (by you, a background memory review, or another session):",
    ...line("changed", changed),
    ...line("added", added),
    ...line("removed", removed),
    "That snapshot still shows the earlier version. View a file to read its current content.",
  ].join("\n");
}

/**
 * 此刻每个记忆文件的内容：路径 → 原文。常驻模块是那一个文件；indexed 模块是目录下的每个文件（`INDEX.md` 与点开头的
 * 簿记文件除外——索引是派生物，变化已经体现在文件的增删改上）。通知的基线与比对都用它。
 */
async function memoryFileVersions(ctx: AgentMemories, dir: MemoryDir = ctx.dir): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const table = ctx.binding.table();
  for (const m of ctx.memories.values()) {
    for (const { path } of memoryPaths(table, m)) {
      if (!path.endsWith("/")) {
        const text = await dir.read(path);
        if (text !== null) out.set(path, text);
        continue;
      }
      for (const file of await dir.list(path)) {
        if (file.endsWith(`/${MEMORY_INDEX_FILE}`) || file.slice(path.length).split("/").some((seg) => seg.startsWith("."))) continue;
        const text = await dir.read(file);
        if (text !== null) out.set(file, text);
      }
    }
  }
  return out;
}

/**
 * 只读一次的视图：同一路径的 read / list 第一次落到底下、之后复用那次的结果。冻结记忆段用它让正文与基线出自同一份读。
 * 索引文件只有组装读、基线不读，它在基线之后才读——中途落下的写入至多让下一次通知多报一条，不会漏报。
 */
function readOnce(dir: MemoryDir): MemoryDir {
  const reads = new Map<string, Promise<string | null>>();
  const lists = new Map<string, Promise<string[]>>();
  return {
    read(path) {
      let r = reads.get(path);
      if (r === undefined) {
        r = dir.read(path);
        reads.set(path, r);
      }
      return r;
    },
    async list(prefix) {
      let r = lists.get(prefix);
      if (r === undefined) {
        r = dir.list(prefix);
        lists.set(prefix, r);
      }
      return [...(await r)];
    },
    // 写穿透到底下，并作废这条路径的读与所有列举（组装函数可替换，不假设它只读）
    write(path, content) {
      reads.delete(path);
      lists.clear();
      return dir.write(path, content);
    },
    remove(path) {
      reads.delete(path);
      lists.clear();
      return dir.remove(path);
    },
  };
}

/* ───────────── 给 prompt 组装层的数据面(只读) ───────────── */

/** 一个模块怎么呈现,走可替换的组装分发。绝不 throw:坏模块隐形 + report 留痕。 */
export async function composeMemoryRegion(ctx: AgentMemories, memory: AnyMemory, dir: MemoryDir = ctx.dir): Promise<string> {
  try {
    return await ctx.composeFn(memory, dir, ctx.binding.table());
  } catch (e) {
    ctx.report?.({
      code: "memory_compose_failed",
      message: errText(e),
      ...(typeof memory.path === "string" ? { path: memory.path } : {}),
    });
    return "";
  }
}

/**
 * 缺省 memory 工具(六动词薄壳,逐个调上面的方法)。Agent 构造时注册(source "memory")。
 * `reads`：这把工具起步时的已读账（见 `CreateMemoryToolOptions.reads`），不给 = 空账。
 */
export function memoryTool(ctx: AgentMemories, opts?: { observe?: CapabilityFactSink<MemoryFact>; reads?: MemoryReads }): ModelTool<MemoryToolParams> {
  return createMemoryTool(ctx, {
    ...ctx.toolOpts,
    ...(opts?.observe === undefined ? {} : { observe: opts.observe }),
    ...(opts?.reads === undefined ? {} : { reads: opts.reads }),
  });
}

/**
 * 记忆段里**全文展示过**的常驻文件：路径 → 原文（2026-11-03）。提取从主对话分叉时拿它给自己那把工具的账预记上——
 * 它在指令的「此刻存着什么」里看过全文，再要它 view 一遍是白花一轮（提取只有 5 轮）。
 * 只认缺省组装（`defaultComposeMemory` 整份展示常驻文件）：产品换了组装，展示的是什么这里不知道，不预记。
 * 超了预算的会被截尾展示，也不预记——它没看到全文。
 */
export async function shownResidentContents(ctx: AgentMemories): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (ctx.composeFn !== defaultComposeMemory) return out;
  const table = ctx.binding.table();
  for (const m of ctx.memories.values()) {
    if (m.mode !== "resident") continue;
    for (const { path } of memoryPaths(table, m)) {
      const text = await ctx.dir.read(path);
      if (text !== null && text.trim().length <= m.budget) out.set(path, text);
    }
  }
  return out;
}

/**
 * 此刻存着什么：每个模块每一层一段，与前台记忆段同一种呈现（常驻模块全文，indexed 模块是它的索引）。
 * 提取子循环没有 system prompt、拿不到前台那段——不给它的话，它只能一个个 view 去摸，5 轮不够（2026-09-14 实测：
 * 前三轮全在 view，第四轮才写，第五轮去写 INDEX.md，轮数用完）。
 */
export async function memoryManifest(ctx: AgentMemories): Promise<string> {
  const blocks: string[] = [];
  for (const m of listMemories(ctx)) {
    const block = await composeMemoryRegion(ctx, m);
    if (block !== "") blocks.push(block);
  }
  return blocks.join("\n\n");
}

/**
 * 提取指令的「Stored now」（2026-11-17）：常驻模块照给全文；indexed 模块只给冻结之后变过的（与 `memoryManifest()`
 * 同一种呈现），没变过的索引在上文开头那条记忆正文里（冻结那一刻的版本，`MemoryFreeze.shown`），不重发。
 *
 * 为什么常驻照给：它们有上限、成本有界，而快满时加一条要整份重写——全文得紧挨着指令。真模型上只给变化的话，
 * 8 次里 2 次常驻被重写得更短、丢了内容；索引随文件数增长、没有上限，「每次重发整个记忆库」的成本在它身上。
 * 一个 indexed 模块任何一个文件改了、新增了、删掉了都算变过。`shown` 为 null（这次装配里没有冻结的记忆正文）就是全部。
 */
export async function memoryStoredSince(ctx: AgentMemories, shown: ReadonlyMap<string, string> | null): Promise<{ stored: string; indexesChangedOnly: boolean }> {
  if (shown === null) return { stored: await memoryManifest(ctx), indexesChangedOnly: false };
  const table = ctx.binding.table();
  const current = await memoryFileVersions(ctx);
  const blocks: string[] = [];
  for (const m of listMemories(ctx)) {
    let changed = false;
    for (const [path, text] of current) if (memoryOwns(table, m, path) && shown.get(path) !== text) changed = true;
    for (const path of shown.keys()) if (memoryOwns(table, m, path) && !current.has(path)) changed = true;
    if (!changed && m.mode !== "resident") continue;
    const block = await composeMemoryRegion(ctx, m);
    if (block !== "") blocks.push(block);
  }
  return { stored: blocks.join("\n\n"), indexesChangedOnly: true };
}

/* ───────────── Dream:判断归 harness,触发与执行归 core(Agent 的独立通道) ───────────── */

/**
 * 每个 (`AgentMemories`, 层) 一条**状态更新串行链**。
 *
 * 为什么需要:`.dream/state.json` 的每次更新都是读改写,而**「单写者」防的是跨进程,
 * 防不了同一个 Agent 里的并发**——两个 `memoryCreate()` 并发时会双双读到 `writes = 0`、
 * 双双写回 1,最终少计一次(实测用 barrier 确定性复现)。计数少了,
 * `minWritesSinceLast` 就迟迟不满足,整理被推迟甚至不触发。
 *
 * 放在 `WeakMap` 而不是 `AgentMemories` 的字段上:它是实现细节,不该进公共类型。
 * 按层分链:两层的状态是两个文件,没有互相串行的理由。
 */
const dreamStateChain = new WeakMap<AgentMemories, Map<string, Promise<unknown>>>();

/**
 * 原子地读改写某一层的 dream 状态:**同一个 ctx 的同一层上,更新彼此串行**。
 * `mutate` 拿到的一定是上一次更新之后的盘上值。
 */
async function updateDreamState(
  ctx: AgentMemories,
  scope: string,
  mutate: (current: DreamState) => DreamState,
): Promise<DreamState> {
  let chains = dreamStateChain.get(ctx);
  if (chains === undefined) {
    chains = new Map();
    dreamStateChain.set(ctx, chains);
  }
  const prev = chains.get(scope) ?? Promise.resolve();
  // 前一次失败不该堵死后面的更新,所以两个分支都接上 work
  const run = prev.then(doUpdate, doUpdate);
  // 链上留一份吞掉错误的,免得别人 await 到一个 rejected 的前驱
  chains.set(scope, run.catch(() => undefined));
  return run;

  async function doUpdate(): Promise<DreamState> {
    const update = async (): Promise<DreamState> => {
      const next = mutate(await readDreamState(ctx.dir, scope));
      await writeDreamState(ctx.dir, scope, next);
      return next;
    };
    // 上面的串行链只管同一个 ctx；共享层是多个 session 一起记数的，读改写还得进这一层的短锁（跨进程也不丢增量）
    const entry = ctx.binding.table().byName.get(scope);
    return entry === undefined ? update() : withMemoryRegionLock(entry.dir, DREAM_STATE_LOCK, update, ctx.lockTimeoutMs);
  }
}

/**
 * 哪几层要整理:声明了 `dream` 的模块所覆盖的层,按表的 order。
 * 没有任何模块声明 dream = 空,整理这件事就不发生。
 */
export function dreamScopes(ctx: AgentMemories): readonly string[] {
  const table = ctx.binding.table();
  const want = new Set<string>();
  for (const m of ctx.memories.values()) {
    if (m.dream !== true) continue;
    for (const { scope } of memoryPaths(table, m)) want.add(scope);
  }
  return table.entries.map((e) => e.def.name).filter((n) => want.has(n));
}

/**
 * 轮次计数的入口。**`Agent` 装了记忆就自动订阅**(构造期),不需要装配方记得这一步——
 * 忘了订阅的后果是 `minTurnsSinceLast` 这道门永远不满足,而且**静默**:
 * 看起来配了轮次门,实际它从来没起过作用(实测过)。
 *
 * 轮数是全局事实(一次 `turn_end` 就是一轮),所以**每个要整理的层各记一次**。
 * 计数落盘,所以这是个 async listener(`AgentListener` 允许返回 Promise,emit 会 await)。
 * 落盘失败只报诊断——整理是 best-effort,不该让前台那一轮跟着失败。
 */
export function memoryObserver(ctx: AgentMemories): AgentListener {
  return async (event: AgentEvent) => {
    if (event.type !== "turn_end") return;
    if (!ctx.binding.bound()) return; // session 还没加载完,没有层可记
    try {
      for (const scope of dreamScopes(ctx)) {
        await updateDreamState(ctx, scope, (s) => ({ ...s, turns: s.turns + 1 }));
      }
      ctx.turnsSinceDream += 1;
    } catch (e) {
      ctx.report?.({ code: "dream_counter_persist_failed", message: errText(e) });
    }
  };
}

/** 某一层的写入计数 +1。**必须走串行链**——并发读改写会丢更新(见 `updateDreamState` 的注释)。 */
async function bumpWriteCount(ctx: AgentMemories, scope: string): Promise<void> {
  await updateDreamState(ctx, scope, (s) => ({ ...s, writes: s.writes + 1 }));
}

/** 纯判断,无副作用:配了的门全满足才跑(见 `DreamGates`)。 */
export async function shouldDream(ctx: AgentMemories, scope: string): Promise<boolean> {
  return (await dreamGate(ctx, scope)).run;
}

/**
 * 整理这一层的门，连同判出来的原因（`DreamDecision`，观测记成 `memory.dream` 决定点）。与 `shouldDream` 同一份判断：
 * 进行中的锁没过期 → 不跑；其余几道逐道看，第一道没过的就是原因。
 */
export async function dreamGate(ctx: AgentMemories, scope: string): Promise<Readonly<{ run: boolean; decision: DreamDecision }>> {
  const state = await readDreamState(ctx.dir, scope);
  // 盘上那份是真相源；顺手把内存镜像刷成**刚查的这一层**的值（新进程起来时它是 0）。
  // 按层之后这两个字段就只是"最近查过的那层"的快照，诊断用，不参与判断。
  ctx.writesSinceDream = state.writes;
  ctx.turnsSinceDream = state.turns;
  const now = Date.now();
  if (state.startedAt !== null && now - state.startedAt < DREAM_LOCK_STALE_MS) return { run: false, decision: "in_progress" }; // 这一层有一次整理进行中
  const g = ctx.gates;
  if (g.minIntervalMs !== undefined && state.lastAt !== null && now - state.lastAt < g.minIntervalMs) return { run: false, decision: "too_soon" };
  if (g.minWritesSinceLast !== undefined && state.writes < g.minWritesSinceLast) return { run: false, decision: "few_writes" };
  if (g.minTurnsSinceLast !== undefined && state.turns < g.minTurnsSinceLast) return { run: false, decision: "few_turns" };
  if (g.minFiles !== undefined) {
    // **只数这一层**:整理的范围就这一层,拿别的层的文件数来开这道门是把门开在别人身上
    const table = ctx.binding.table();
    let files = 0;
    for (const m of ctx.memories.values()) {
      if (m.dream !== true) continue;
      for (const { scope: s, path } of memoryPaths(table, m)) {
        if (s !== scope || !path.endsWith("/")) continue;
        const found = await ctx.dir.list(path);
        files += found.filter((f) => !f.endsWith(`/${MEMORY_INDEX_FILE}`) && !hasDotSegment(f.slice(path.length))).length; // 索引与点开头的文件不是一条记忆
      }
    }
    if (files < g.minFiles) return { run: false, decision: "few_files" };
  }
  return { run: true, decision: "due" };
}

/**
 * 备某一层整理任务的料并上锁。拿去派一个**只带这套工具**的子循环;跑完调 markDreamed()。
 *
 * 工具是**限定在这一层**的那一把(不是前台那把):别的层不在这次整理的范围里。
 * 限定在工具上而不是只写进 prompt 里——后者是纪律,前者才是门。
 */
export async function dreamTask(
  ctx: AgentMemories,
  scope: string,
  opts?: { observe?: CapabilityFactSink<MemoryFact> },
): Promise<{ prompt: string; tools: ModelTool[] }> {
  // 指令先写好再上锁（2026-11-17）：产品给的写法抛错时这一层不该留下一把要等一小时才过期的锁
  const prompt = ctx.dreamPromptFn({ memories: listMemories(ctx), scopes: ctx.binding.table(), scope });
  if (typeof prompt !== "string" || prompt.trim() === "") throw new Error(`整理指令是空的（memory.dream.prompt 返回了 ${JSON.stringify(prompt)}）`);
  // 整理开始时没超上限的常驻模块：记下长度，这次整理写不到一半以下（`DREAM_RESIDENT_FLOOR`，2026-11-17）
  const floor = new Map<string, { from: number; min: number }>();
  for (const m of listMemories(ctx)) {
    if (m.mode !== "resident" || m.dream !== true) continue;
    for (const { scope: s, path } of memoryPaths(ctx.binding.table(), m)) {
      if (s !== scope) continue;
      const text = await ctx.dir.read(path);
      if (text !== null && text.length > 0 && text.length <= (m as { budget: number }).budget) {
        floor.set(path, { from: text.length, min: Math.ceil(text.length * DREAM_RESIDENT_FLOOR) });
      }
    }
  }
  // 上锁也走串行链:它是同一份状态的读改写,和计数并发时会互相盖掉
  await updateDreamState(ctx, scope, (s) => ({ ...s, startedAt: Date.now() }));
  return {
    prompt,
    // 整理跑在 `systemPrompt: null` 下：描述与参数说明不指向 system 的记忆段（产品自己给了描述就用它的）
    tools: [
      {
        ...dreamOnlyTool(ctx, createMemoryTool(ctx, { ...ctx.toolOpts, description: ctx.toolOpts?.description ?? TASK_MEMORY_TOOL_DESCRIPTION, scope, floor, ...(opts?.observe === undefined ? {} : { observe: opts.observe }) })),
        parameters: TASK_MEMORY_TOOL_PARAMETERS,
      },
    ],
  };
}

/**
 * 整理那把工具的第二道门：层之外（`scope`）挡过了，这里挡**同层里声明了 `dream: false` 的模块**——
 * 模块说"别整理我"，prompt 里不列它只是纪律，工具碰不到它才是门。读不拦（整理要看全貌才判断得了归位）。
 */
function dreamOnlyTool(ctx: AgentMemories, tool: ModelTool<MemoryToolParams>): ModelTool<MemoryToolParams> {
  return {
    ...tool,
    async execute(params, tctx) {
      if (params.command !== "view") {
        for (const raw of [params.path, params.new_path]) {
          if (raw === undefined) continue;
          let path: string;
          try {
            path = normalizeMemoryPath(raw);
          } catch {
            continue; // 越狱路径交给 jail 出那条更准的报错
          }
          const owner = memoryFor(ctx, path);
          if (owner !== undefined && owner.dream !== true) {
            return toolError(`'${path}' belongs to module '${owner.name}', which opted out of consolidation (dream: false); leave it as it is.`);
          }
        }
      }
      return tool.execute(params, tctx);
    },
  };
}

/** 某一层整理成功后:记时间、放锁、清计数。整理失败不调它——锁 1 小时后自动过期。 */
export async function markDreamed(ctx: AgentMemories, scope: string): Promise<void> {
  // 清零同样走串行链:不然「读到 5 → markDreamed 清 0 → 写回 6」会把计数复活
  await updateDreamState(ctx, scope, () => ({ lastAt: Date.now(), startedAt: null, writes: 0, turns: 0 }));
}

/**
 * 某一层整理**做了一部分**（轮数用完，2026-11-03）：记时间、放锁，**计数不清**。
 *
 * 为什么不当失败：失败不记时间、锁 1 小时后过期，门还满着，于是每小时整套重跑一次——层大到一次做不完时，
 * 这就是一个按小时花钱的循环。而撞上限时已提交的改动是真的（合并、删掉的都已落盘），下一次是接着做、不是重来。
 * 为什么计数不清：还有没整理完的，下一次照常节流（间隔）就该再来，不必等攒够新的写入。
 */
export async function markDreamPartial(ctx: AgentMemories, scope: string): Promise<void> {
  await updateDreamState(ctx, scope, (s) => ({ ...s, lastAt: Date.now(), startedAt: null }));
}

/** 一层的整理状态（计数、startedAt）读改写用的短锁；与模块的提交锁同在那一层的字节面上。 */
const DREAM_STATE_LOCK = ".dream/state";
/** 一层「正在整理」的独占，整理跑多久就拿多久。 */
const DREAM_PASS_LOCK = ".dream/pass";

/**
 * 这一层这一轮整理的独占（2026-09-11）：**试拿一次、不等**，返回释放函数；拿不到返回 `null`——
 * 别的 session 正在整理这一层，这一轮跳过（同一层两份整理同时跑不会写坏，但活白干一份，还会互相撞 stale）。
 * 锁在那一层的字节面上，跨进程算数；持有者崩了，下一个来拿的人接管（`storage/generation-lock.ts`）。
 */
export async function claimDreamPass(ctx: AgentMemories, scope: string): Promise<(() => Promise<void>) | null> {
  const entry = ctx.binding.table().byName.get(scope);
  if (entry === undefined) return null;
  try {
    return await acquireMemoryLock(entry.dir, DREAM_PASS_LOCK, 0);
  } catch (e) {
    if (e instanceof StorageLockBusy) return null;
    throw e;
  }
}

/* ───────────── AgentHarness 基座 ───────────── */


export async function disposeMemory(ctx: AgentMemories): Promise<void> {
  await ctx.dir.close?.();
}

/* ───────────── 私有：mutation 骨架（typed outcome → 观测事实 → AgentToolResult） ─────────────
   先形成 typed outcome，再投影成现有 AgentToolResult；不能靠解析成功 / 错误字符串猜阶段。
   semantic guard / not-found = rejected；primary I/O 抛错且未改数据 = failed；改了一半 = partial（带 stage）。 */

type MutationFrame = {
  operation: MemoryOperation;
  path: string;
  toPath?: string;
  owner?: AnyMemory;
  at: number;
};

type MutationVerdict =
  | { outcome: "committed"; chars: number | undefined; indexOutcome: MemoryIndexOutcome; text: string; written?: Readonly<{ content: string; before?: string }> }
  | { outcome: "rejected"; reasonCode: string; message: string }
  | { outcome: "failed"; stage: MemoryMutationStage; message: string }
  | { outcome: "partial"; stage: MemoryMutationStage; indexOutcome: MemoryIndexOutcome; message: string };

type Prepared =
  /** `basedOn` = 这次写基于的那份旧内容;不给 = 整文件覆写 / 新建,没什么可校验的。 */
  | { ok: true; content: string; basedOn?: string }
  | { ok: false; reasonCode: string; message: string };

function reject(reasonCode: string, message: string): Prepared {
  return { ok: false, reasonCode, message };
}
function rejected(reasonCode: string, message: string): MutationVerdict {
  return { outcome: "rejected", reasonCode, message };
}
function failed(stage: MemoryMutationStage, message: string): MutationVerdict {
  return { outcome: "failed", stage, message };
}
function partial(stage: MemoryMutationStage, indexOutcome: MemoryIndexOutcome, message: string): MutationVerdict {
  return { outcome: "partial", stage, indexOutcome, message };
}
/** `written`：create / replace / insert 写成的整份与写之前的那份（观测 content 档存原文用；只是引用）。 */
function committed(chars: number | undefined, indexOutcome: MemoryIndexOutcome, text: string, written?: Readonly<{ content: string; before?: string }>): MutationVerdict {
  return { outcome: "committed", chars, indexOutcome, text, ...(written === undefined ? {} : { written }) };
}

/**
 * 拒的时候顺带交出的现行内容最多多长。记忆文件本来受预算约束（常驻几千字符、indexed 单文件 4096），
 * 超过的只可能是人手放进来的——那种不带正文、也不记成看过，让模型自己 view。
 */
const REFUSAL_CONTENT_MAX = 8_000;

/** 写这一版的除了别的 session，还可能是本 session 自己的后台复盘（提取 / 整理）——文案别只说一种。 */
const OTHER_WRITER = "another writer changed it (a background memory review in this session, or another session)";

/**
 * 覆写前核对：这个读写方上次看到的，是不是现在这一版（见 `MemoryReads`）。不给 `reads` 不核对。
 * `current === null` = 文件现在不存在：没看过 = 新建，放行；看过 = 看完之后被别人删了，拒——
 * 凭旧内容重建，会把别人整理掉的东西复活。
 *
 * **拒的时候把现行内容一起交出去，并记成看过**（2026-11-03）：模型拿着这一版直接重做，不必再单独 view 一轮——
 * 拒本来就是让它看最新的，这一步合进拒绝里。提取只有 5 轮，多一轮 view 就可能撞上限。太长的不交、不记。
 */
function checkRead(reads: MemoryReads | undefined, path: string, current: string | null): Prepared | null {
  if (reads === undefined) return null;
  const seen = reads.get(path);
  if (current === null) {
    if (seen === undefined) return null;
    reads.delete(path);
    return reject("stale_read", `'${path}' was deleted after you viewed it — ${OTHER_WRITER}; nothing was written. View the directory again before recreating it.`);
  }
  if (seen !== undefined && seen === current) return null;
  const why = seen === undefined ? `'${path}' already exists and you have not viewed it; nothing was written.` : `'${path}' changed since you viewed it — ${OTHER_WRITER}; nothing was written.`;
  const code = seen === undefined ? "not_read" : "stale_read";
  if (current.length > REFUSAL_CONTENT_MAX) return reject(code, `${why} View it, then redo the change.`);
  reads.set(path, current);
  return reject(code, `${why} Its current content follows and now counts as viewed — redo the change against it.\n\n${current}`);
}

/**
 * 写成之后记账。这次写之前那一版就是它看着的（或文件是它新建的）→ 记下新内容，接着写不用重看；
 * 否则（比如凭过期的账做了一次 str_replace，结果里有它没看过的别人那一笔）→ 作废这一条，下次覆写前得重看。
 */
function noteWrite(reads: MemoryReads | undefined, path: string, before: string | null, after: string): void {
  if (reads === undefined) return;
  if (before === null || reads.get(path) === before) reads.set(path, after);
  else reads.delete(path);
}

/** jail 校验：非法路径是 semantic reject，不是 I/O failure。 */
function normalizeOrReject(raw: string): { ok: true; path: string } | { ok: false; verdict: MutationVerdict } {
  try {
    return { ok: true, path: normalizeMemoryPath(raw) };
  } catch (e) {
    return { ok: false, verdict: rejected("invalid_path", errText(e)) };
  }
}

/** 还没走到 jail 就拒了的 mutation：事实里的 path 尽力 normalize，normalize 不了就原样（只进 digest / content）。 */
function pathForFact(raw: string): string {
  try {
    return normalizeMemoryPath(raw);
  } catch {
    return raw;
  }
}

/**
 * **唯一 emission point**：五种 mutation 在 semantic reject、primary storage settle、index refresh outcome
 * 都已知之后到这里，恰发一次事实，再投影成 `AgentToolResult`。sink 按契约永不抛，这里再兜一层。
 */
function finishMemoryMutation(ctx: AgentMemories, caller: MemoryCaller | undefined, frame: MutationFrame, verdict: MutationVerdict): AgentToolResult {
  const fact: MemoryFact = {
    kind: "mutation",
    operation: frame.operation,
    outcome: verdict.outcome,
    path: frame.path,
    ...(frame.toPath === undefined ? {} : { toPath: frame.toPath }),
    ...(frame.owner === undefined ? {} : { partition: frame.owner.name, mode: String(frame.owner.mode) }),
    ...(verdict.outcome === "committed" && verdict.chars !== undefined ? { chars: verdict.chars } : {}),
    ...(verdict.outcome === "failed" || verdict.outcome === "partial" ? { stage: verdict.stage } : {}),
    ...(verdict.outcome === "committed" || verdict.outcome === "partial" ? { indexOutcome: verdict.indexOutcome } : {}),
    ...(verdict.outcome === "rejected" ? { reasonCode: verdict.reasonCode } : {}),
    ...(verdict.outcome === "committed" ? {} : { message: verdict.message }),
    ...(verdict.outcome === "committed" && verdict.written !== undefined ? verdict.written : {}),
    ...(caller?.toolCallId === undefined ? {} : { toolCallId: caller.toolCallId }),
    occurredAt: frame.at,
  };
  try {
    // 这把工具自己带了 sink（子循环里那把）就发到它那里——事实挂在那个循环实例的 run 上
    (caller?.observe ?? ctx.observe)?.offer(fact);
  } catch {
    // sink 契约是 never-throw；真抛了也不能改变 mutation 的结果
  }
  return verdict.outcome === "committed" ? toolOk(verdict.text) : toolError(verdict.message);
}

/**
 * 写入计数落盘,**记在被写的那一层**(与轮次同一个理由:只在内存的话重启就归零)。
 * 整理是按层各整理各的,计数自然也按层——写 user 层不该把 project 层的门往前推。
 * 落盘失败不该把已经成功的写变成失败,只报诊断。
 */
async function bumpWriteCounter(ctx: AgentMemories, path: string): Promise<void> {
  const scope = splitScopePath(path)?.scope;
  if (scope === undefined) return;
  try {
    await bumpWriteCount(ctx, scope);
    ctx.writesSinceDream += 1;
  } catch (e) {
    ctx.report?.({ code: "dream_counter_persist_failed", message: errText(e) });
  }
}

/** 写入的公共骨架:jail → 索引文件保护 → 路由模块 → 备内容 → checkWrite → 落盘 → 计数 + 重建索引 → 发事实。 */
async function writeMemory(
  ctx: AgentMemories,
  operation: MemoryOperation,
  rawPath: string,
  prepare: (path: string) => Promise<Prepared>,
  okText: (path: string, chars: number) => string,
  caller?: MemoryCaller,
): Promise<AgentToolResult> {
  const at = Date.now();
  const norm = normalizeOrReject(rawPath);
  if (!norm.ok) return finishMemoryMutation(ctx, caller, { operation, path: pathForFact(rawPath), at }, norm.verdict);
  const path = norm.path;
  const frame: MutationFrame = { operation, path, at };
  if (path === "" || path.endsWith("/")) return finishMemoryMutation(ctx, caller, frame, rejected("not_a_file", "a file path is required, not a directory"));
  const guard = guardIndexFile(path);
  if (guard !== null) return finishMemoryMutation(ctx, caller, frame, rejected("index_file_protected", guard));
  const owner = memoryFor(ctx, path);
  if (owner === undefined) {
    return finishMemoryMutation(ctx, caller, frame, rejected("outside_regions", `Path '${path}' is not inside any memory module. Modules: ${describeModules(ctx)}`));
  }
  frame.owner = owner;
  const command = OPERATION_COMMAND[operation as keyof typeof OPERATION_COMMAND];
  const denied = command === undefined ? null : opsGate(owner, command);
  if (denied !== null) return finishMemoryMutation(ctx, caller, frame, rejected("op_not_supported", denied));
  // **「读—改—写」整段进提交锁**（层 × 模块，跨实例跨进程都互斥，见 `commitUnderLock`）。
  // `assertFresh` 留着挡不守这套协议的写者（人手改文件）。
  return commitUnderLock(ctx, caller, owner, path, frame, async () => {
    let prepared: Prepared;
    try {
      prepared = await prepare(path);
    } catch (e) {
      return finishMemoryMutation(ctx, caller, frame, failed("read", errText(e)));
    }
    if (!prepared.ok) return finishMemoryMutation(ctx, caller, frame, rejected(prepared.reasonCode, prepared.message));
    let verdict: Awaited<ReturnType<CheckWrite>>;
    try {
      verdict = await ctx.checkFn(owner, ctx.dir, path, prepared.content);
    } catch (e) {
      return finishMemoryMutation(ctx, caller, frame, failed("check", errText(e)));
    }
    if (!verdict.ok) return finishMemoryMutation(ctx, caller, frame, rejected("budget_exceeded", verdict.reason));
    const shrunk = belowFloor(caller, path, prepared.content.length);
    if (shrunk !== null) return finishMemoryMutation(ctx, caller, frame, rejected("below_floor", shrunk));
    // 别的进程在这几毫秒里改过同一个文件 → **拒绝而不是覆盖**:无声吃掉别人一条记忆
    // 是查不出来的丢失,让模型重看一次再改便宜得多。
    let fresh: Awaited<ReturnType<typeof assertFresh>>;
    try {
      fresh = await assertFresh(ctx.dir, path, prepared.basedOn);
    } catch (e) {
      return finishMemoryMutation(ctx, caller, frame, failed("read", errText(e)));
    }
    if (!fresh.fresh) return finishMemoryMutation(ctx, caller, frame, rejected("stale_read", fresh.reason));
    try {
      await ctx.dir.write(path, prepared.content);
    } catch (e) {
      return finishMemoryMutation(ctx, caller, frame, failed("write", errText(e)));
    }
    noteWrite(caller?.reads, path, prepared.basedOn ?? null, prepared.content);
    await bumpWriteCounter(ctx, path);
    const indexOutcome = await refreshIndex(ctx, owner, path);
    const written = { content: prepared.content, ...(prepared.basedOn === undefined ? {} : { before: prepared.basedOn }) };
    return finishMemoryMutation(ctx, caller, frame, committed(prepared.content.length, indexOutcome, withNote(okText(path, prepared.content.length), verdict), written));
  });
}

/** 写之后的长度低于这把工具给这个文件定的下限（`MemoryCaller.floor`）：返回拒因；没定或没低于就是 null。 */
function belowFloor(caller: MemoryCaller | undefined, path: string, next: number): string | null {
  const floor = caller?.floor?.get(path);
  if (floor === undefined || next >= floor.min) return null;
  return (
    `This would cut '${path}' from ${floor.from} to ${next} characters. The module was within its limit when this pass started, ` +
    `so it may shrink to no less than ${floor.min}: merge duplicates and drop only what later entries replaced — keep every other fact.`
  );
}

/** 校验放行时给的那句（快写满的提醒，2026-11-17）接在成功回执后面；没有就原样。 */
function withNote(text: string, verdict: Awaited<ReturnType<CheckWrite>>): string {
  return verdict.ok && verdict.note !== undefined ? `${text}\n${verdict.note}` : text;
}

/**
 * **动词闸**（2026-09-10 接线）：模块声明的 `ops` 在**唯一写路径**上生效，不在工具 schema 上——
 * 一把工具服务所有模块，它的动词枚举是全局的，按模块删枚举做不到；落在方法上则无论谁调
 * （缺省工具、复写的 handlers、模块自带工具）都挡得住。返回拒绝原文；null = 允许。
 */
function opsGate(owner: AnyMemory, command: MemoryCommand): string | null {
  const allowed = memoryOps(owner);
  if (allowed.includes(command)) return null;
  return `Module '${owner.name}' does not support '${command}' (supported: ${allowed.join(", ") || "none"})`;
}

const OPERATION_COMMAND: Readonly<Record<"create" | "replace" | "insert", MemoryCommand>> = {
  create: "create",
  replace: "str_replace",
  insert: "insert",
};

/**
 * 一次提交的互斥范围：**层 × 模块**（2026-09-10）。锁挂在那一层的**字节面**上，名字 `.locks/<模块>`——
 * 同一层同一个模块的读改写、预算校验、落盘、索引重建整段独占，跨 harness 实例、跨进程都算数。
 * 点开头的 `.locks/` 模型够不到（jail），也不进索引与目录概览。
 * 等不到锁 = 有别的写者正在提交这个模块：**明确报冲突**，一个字节都不写（不静默覆盖、不自动抢）。
 */
async function commitUnderLock(
  ctx: AgentMemories,
  caller: MemoryCaller | undefined,
  owner: AnyMemory,
  path: string,
  frame: MutationFrame,
  run: () => Promise<AgentToolResult>,
): Promise<AgentToolResult> {
  const scope = splitScopePath(path)?.scope;
  const entry = scope === undefined ? undefined : ctx.binding.table().byName.get(scope);
  if (entry === undefined) return run(); // 路由在前面已判过；这里只是类型上的兜底
  try {
    return await withMemoryRegionLock(entry.dir, `.locks/${safeScopeSegment(owner.name)}`, run, ctx.lockTimeoutMs);
  } catch (e) {
    if (!(e instanceof StorageLockBusy)) throw e;
    return finishMemoryMutation(
      ctx,
      caller,
      frame,
      rejected(
        "busy",
        `Module '${owner.name}' in ${scope}/ is being written by another session right now; nothing was written. Try again.` +
          (e.holder === null ? "" : ` (lock held by ${e.holder})`),
      ),
    );
  }
}

/** INDEX.md 由系统维护(写方法重建),不许直接写——直接改会被下一次重建覆盖,等于白改。返回拒绝原文。 */
function guardIndexFile(path: string): string | null {
  if (path.endsWith(`/${MEMORY_INDEX_FILE}`)) {
    return `${MEMORY_INDEX_FILE} is the system-maintained index and cannot be edited directly; edit the memory files and the index is rebuilt`;
  }
  return null;
}

/**
 * indexed 模块的落盘索引:每次写方法成功后重建(CC 的 MEMORY.md 同款)。
 * **只重建被写的那一层**——索引一层一份,别的层是别的 session 在写的,不该被这次写入顺手覆盖。
 * 保持 no-throw + report，但把结果交出去：主 mutation 仍 committed，`indexOutcome:"failed"` 必须可见。
 */
async function refreshIndex(ctx: AgentMemories, owner: AnyMemory | undefined, path: string): Promise<MemoryIndexOutcome> {
  if (owner === undefined || owner.mode !== "indexed") return "not-applicable";
  const im = owner as IndexedMemory;
  const scope = splitScopePath(path)?.scope;
  if (scope === undefined) return "not-applicable";
  const dirPath = `${scope}/${im.path}`;
  try {
    const entries = await indexEntries(im, ctx.dir, scope);
    await ctx.dir.write(`${dirPath}${MEMORY_INDEX_FILE}`, renderIndex(entries));
    return "ok";
  } catch (e) {
    ctx.report?.({ code: "memory_index_rebuild_failed", message: errText(e), path: dirPath });
    return "failed";
  }
}

function describeModules(ctx: AgentMemories): string {
  const table = ctx.binding.table();
  return [...ctx.memories.values()]
    .map((m) => ({ m, paths: memoryPaths(table, m).map((p) => p.path) }))
    .filter((r) => r.paths.length > 0)
    .map((r) => `${r.m.name} (${r.paths.join(", ")})`)
    .join(", ");
}

/** a 覆盖 b:a 是目录且 b 落在其下,或两者同路径。 */
function covers(a: string, b: string): boolean {
  if (a === b) return true;
  return a.endsWith("/") && b.startsWith(a);
}
