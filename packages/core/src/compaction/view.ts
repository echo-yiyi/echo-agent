// 压缩视图：状态 × transcript → 送模消息。纯函数，不碰事件、不碰盘。设计见 docs/design/compaction.md §3。
//
// 三件事都在这一个文件里，因为它们共用同一条切点规则：
//   · 估算（`estimateTokens` / `measureContext`）
//   · 切点合法性与吸附（`isLegalCut` / `snapBack` / `normalizeCompaction` / `assertCompactionFits`）
//   · 投影（`projectRange` / `buildWorkingMessages`），连同「哪些 skill 正文还看得见」（`visibleSkills`）
//
// **skill 正文压不丢**（2026-12-24）：它是模型接下来一直要照做的指令，不是过了就没用的工具输出。
// 所以清旧工具结果时不清它；折进段里的，紧跟在最后一段后面重新附上（`carriedSkills`）。
//
// **配对保证只在这里**：切点永远不落在 tool_use 与它的 toolResult 之间；清理只换 `content` 不删消息。
// 策略（阶段）产出的状态无论多离谱，经 `normalizeCompaction` 之后送模的消息都不会撕裂配对。

import { environmentMessage, userMessage, type AgentMessage, type ToolResultMessage } from "../messages.ts";
import { imageTokens } from "../image.ts";
import { pickCarriedSkills, renderCarriedSkills, skillOfResult, type SkillBody } from "../skill/compose.ts";
import type { CompactionSpan, CompactionState } from "./types.ts";

/* ───────────────────────── 估算 ───────────────────────── */

// 图片按尺寸估（2026-11-02，`image.ts` 的 `imageTokens`）；认不出尺寸时的估值就是这个常量，真源在 `image.ts`。
export { IMAGE_TOKEN_ESTIMATE } from "../image.ts";

/** 一段文本的粗估：4 字符 ≈ 1 token（对 CJK 偏低——所以真跑时要乘 usage 校准比，见 `pipeline.ts`）。 */
export function estimateText(text: string | null | undefined): number {
  return text === null || text === undefined ? 0 : Math.ceil(text.length / 4);
}

/**
 * 一条消息的粗估，**按块**：文本 / 思考按字符，图片按尺寸（`imageTokens`），tool_use 按名字加参数 JSON，
 * toolResult 的正文按字符、`images` 逐张按尺寸（它们挂在 `.images` 不在 `.content`，按 JSON 估会一张都不算）。
 */
export function estimateMessage(m: AgentMessage): number {
  switch (m.role) {
    case "toolResult":
      return estimateText(m.content) + (m.images ?? []).reduce((n, img) => n + imageTokens(img), 0);
    case "user":
    case "assistant":
    case "environment": {
      let tokens = 0;
      for (const b of m.content) {
        if (b.type === "text") tokens += estimateText(b.text);
        else if (b.type === "thinking") tokens += estimateText(b.thinking);
        else if (b.type === "image") tokens += imageTokens(b);
        else if (b.type === "tool_use") tokens += estimateText(b.name) + estimateText(JSON.stringify(b.input));
      }
      return tokens;
    }
    default:
      // 自定义种类：缺省不送模（投影隐形），但还是给个数——按 JSON 估，图片按字符算就算了，它本来就不该塞图
      return estimateText(JSON.stringify(m));
  }
}

/** 一批消息的粗估 = 逐条 `estimateMessage` 求和。只用于尾巴与无 usage 的兜底；有 provider usage 时以它为基准。 */
export function estimateTokens(messages: readonly AgentMessage[]): number {
  let tokens = 0;
  for (const m of messages) tokens += estimateMessage(m);
  return tokens;
}

/** provider 报过的账：`index` 之前的视图折算成 `tokens`（含那条 assistant 自己的输出）。之后的按字符估。 */
export type ContextAnchor = { readonly index: number; readonly tokens: number };

/**
 * 当前送模上下文的估算。有基准（本 run 最近一次 usage）就用基准 + 基准之后新入账消息的字符估；
 * 没有（run 刚开始、或刚压缩过）就按 system + prompt 消息 + 整个视图的字符估（`prefixEstimate`）。
 * `calibration` 是「真 token / 字符估」的校准比（`pipeline.ts` 从 usage 算出来），字符估的部分都乘它——
 * 不乘的话中文会话低估 2–4 倍，阶段循环的「够了就停」会在第一段就停。
 */
export function measureContext(input: {
  readonly messages: readonly AgentMessage[];
  readonly state: CompactionState;
  readonly systemPrompt: string | null;
  /** messages 载体的 prompt 段装配出的消息（`AgentContext.promptMessages`）：每次请求都带、压缩不动，与 system 同样算进字符估。 */
  readonly promptMessages: readonly AgentMessage[];
  readonly anchor: ContextAnchor | null;
  readonly calibration?: number;
}): number {
  const { messages, state, anchor } = input;
  const calibration = input.calibration ?? 1;
  if (anchor !== null && anchor.index <= messages.length) {
    return anchor.tokens + Math.ceil(estimateTokens(messages.slice(anchor.index)) * calibration);
  }
  return Math.ceil((prefixEstimate(input) + estimateTokens(buildWorkingMessages(messages, state))) * calibration);
}

/** transcript 视图之前那一截的字符估：两种载体的 prompt 段——system 加 prompt 消息。每次请求都原样带上，压缩动不了它。 */
export function prefixEstimate(context: { readonly systemPrompt: string | null; readonly promptMessages: readonly AgentMessage[] }): number {
  return estimateText(context.systemPrompt) + estimateTokens(context.promptMessages);
}

/* ───────────────────────── 切点 ───────────────────────── */

/**
 * `i` 能不能当切点（`[.., i)` 与 `[i, ..)` 分开）。**唯一的禁区**：`messages[i]` 是 toolResult——
 * 切在那里会把它和前面那条带 tool_use 的 assistant 分到两边。0 与 n 恒合法。
 */
export function isLegalCut(messages: readonly AgentMessage[], i: number): boolean {
  if (i <= 0 || i >= messages.length) return true;
  return messages[i]!.role !== "toolResult";
}

/** 一轮的开头：人 / harness / 环境说话的那条。摘要与折叠优先切在这里，留下的尾巴才是完整的轮。 */
export function isTurnStart(messages: readonly AgentMessage[], i: number): boolean {
  if (i < 0 || i >= messages.length) return false;
  const role = messages[i]!.role;
  return role === "user" || role === "environment";
}

/**
 * 从 `i` 向前找切点，结果落在 `[min, i]`：`prefer === "turn"` 先找轮起点，找不到再找合法切点；
 * 都没有返回 `min`（调用方保证 `min` 自身是合法的：0、n 或上一段的末尾）。
 */
export function snapBack(messages: readonly AgentMessage[], i: number, min: number, prefer: "turn" | "legal"): number {
  const hi = Math.min(i, messages.length);
  if (prefer === "turn") {
    for (let j = hi; j > min; j--) if (isTurnStart(messages, j)) return j;
  }
  for (let j = hi; j > min; j--) if (isLegalCut(messages, j)) return j;
  return min;
}

/** 从 `i` 向后找合法切点，结果落在 `[i, max]`；没有就返回 `max`。 */
export function snapForward(messages: readonly AgentMessage[], i: number, max: number): number {
  const hi = Math.min(max, messages.length);
  for (let j = Math.max(0, i); j < hi; j++) if (isLegalCut(messages, j)) return j;
  return hi;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, Math.trunc(v)));
}

/**
 * 阶段产出的状态 → 可用的状态：越界截断、空段丢弃、按 from 排序、边界吸到合法切点。
 * **重叠是阶段的 bug，抛**（流水线把它记成该阶段的失败，跳过）；其余都能修，修了就用。
 */
export function normalizeCompaction(messages: readonly AgentMessage[], state: CompactionState): CompactionState {
  const n = messages.length;
  const clearedBefore = clamp(state.clearedBefore, 0, n);
  const spans = state.spans
    .map((s) => ({ from: clamp(s.from, 0, n), to: clamp(s.to, 0, n), summary: s.summary }))
    .filter((s) => s.to > s.from)
    .sort((a, b) => a.from - b.from);
  const out: CompactionSpan[] = [];
  for (const s of spans) {
    const prevEnd = out.length > 0 ? out[out.length - 1]!.to : 0;
    if (s.from < prevEnd) throw new Error(`compaction spans overlap: [${s.from}, ${s.to}) starts before ${prevEnd}`);
    const from = isLegalCut(messages, s.from) ? s.from : snapBack(messages, s.from, prevEnd, "legal");
    const to = isLegalCut(messages, s.to) ? s.to : snapBack(messages, s.to, from, "legal");
    if (to <= from) continue;
    out.push({ from, to, summary: s.summary });
  }
  const normalized: CompactionState = { spans: out, clearedBefore };
  // 上面的吸附靠 `snapBack` 的 min 契约成立；这里对自己的产物再跑一次严格验形，把「靠人守」变成「不可能」
  assertCompactionFits(messages, normalized, "normalizeCompaction");
  return normalized;
}

/**
 * 恢复期的**严格**验形：盘上的状态必须原样成立（下标在界内、不重叠、切点合法）。
 * 不吸附、不修——transcript 只增不改，写下去时合法的状态永远合法；不合法就是坏档，判红。
 */
export function assertCompactionFits(messages: readonly AgentMessage[], state: CompactionState, where = "compaction"): void {
  const n = messages.length;
  if (!Number.isInteger(state.clearedBefore) || state.clearedBefore < 0 || state.clearedBefore > n) {
    throw new Error(`${where}: clearedBefore ${String(state.clearedBefore)} 越界（transcript 共 ${n} 条）`);
  }
  let prevEnd = 0;
  for (const s of state.spans) {
    if (!Number.isInteger(s.from) || !Number.isInteger(s.to) || s.from < 0 || s.to > n || s.to <= s.from) {
      throw new Error(`${where}: span [${String(s.from)}, ${String(s.to)}) 不合法（transcript 共 ${n} 条）`);
    }
    if (s.from < prevEnd) throw new Error(`${where}: span [${s.from}, ${s.to}) 与前一段重叠`);
    if (!isLegalCut(messages, s.from) || !isLegalCut(messages, s.to)) {
      throw new Error(`${where}: span [${s.from}, ${s.to}) 的边界切在 tool_use 与 tool_result 之间`);
    }
    if (s.summary !== null && typeof s.summary !== "string") throw new Error(`${where}: span 的 summary 必须是字符串或 null`);
    prevEnd = s.to;
  }
}

/** 两个状态逐字段相等（段的 from / to / summary 与 clearedBefore）。流水线用它判「这一段有没有真的改了什么」。 */
export function sameCompaction(a: CompactionState, b: CompactionState): boolean {
  if (a.clearedBefore !== b.clearedBefore || a.spans.length !== b.spans.length) return false;
  for (let i = 0; i < a.spans.length; i++) {
    const x = a.spans[i]!;
    const y = b.spans[i]!;
    if (x.from !== y.from || x.to !== y.to || x.summary !== y.summary) return false;
  }
  return true;
}

/* ───────────────────────── 投影 ───────────────────────── */

/** `summary === null` 的段在送模时长这样。core 的固定文案不提任何工具——怎么取回原文由拥有工具的 extension 出段说明。 */
export function omissionNotice(from: number, to: number): string {
  return `[Messages #${from}–#${to - 1} were omitted to save context.]`;
}

/**
 * 被清掉的工具结果在送模时的占位正文：说明省了多少字符、几张图、是第几条、哪次工具调用，同样不提任何工具
 * ——占位一直留在视图里，而读回工具可能不在这段会话的菜单上；怎么读回由压缩的 prompt 段讲。
 * 带上工具调用 id（2026-11-02）：读回工具按它找原文。
 */
export function clearedNotice(index: number, chars: number, images: number, toolCallId: string): string {
  const what = images > 0 ? `${chars} characters and ${images} image${images === 1 ? "" : "s"}` : `${chars} characters`;
  return `[Tool result cleared to save context: ${what} omitted (message #${index}, tool call "${toolCallId}").]`;
}

function spanMessage(span: CompactionSpan, messages: readonly AgentMessage[]): AgentMessage {
  const at = messages[span.from]?.at ?? 0;
  return userMessage(span.summary ?? omissionNotice(span.from, span.to), "harness", undefined, at);
}

function clearedCopy(m: ToolResultMessage & { readonly at: number }, index: number): AgentMessage {
  // 新对象：transcript 里那条一个字都不动（所有权边界）；images 一并去掉——清的就是体积，占位里要说有几张
  const { images, ...rest } = m;
  return { ...rest, content: clearedNotice(index, m.content.length, images?.length ?? 0, m.toolCallId) };
}

/** 这条工具结果清不清得掉：skill 正文不清（见头注）。清理阶段与投影读同一个判据。 */
export function isClearable(m: AgentMessage): boolean {
  return m.role === "toolResult" && skillOfResult(m) === null;
}

/**
 * 折进各段里的 skill 正文，同名只留最后一次、按激活先后。只看段里的：段后面又激活过同一个也不改这份名单——
 * 这条消息排在摘要后面、近期对话前面，它一变后面整段缓存就要重付。
 */
function foldedSkills(messages: readonly AgentMessage[], state: CompactionState): SkillBody[] {
  const latest = new Map<string, SkillBody>();
  for (const span of state.spans) {
    for (let i = span.from; i < span.to; i++) {
      const m = messages[i]!;
      const name = skillOfResult(m);
      if (name === null) continue;
      latest.delete(name); // 重新插到末尾：顺序跟最后一次激活走
      latest.set(name, { name, body: (m as ToolResultMessage).content, at: m.at });
    }
  }
  return [...latest.values()];
}

/**
 * 紧跟最后一段重新附上的那条消息；段里没有 skill 正文就没有。
 * **最后一段是「直接省略」时不附**：那是应急阶梯的最后一级，摘要都没做成，先保证能发出去——
 * 目录还在对话最前面，模型要用再激活一次。
 */
function carriedSkills(messages: readonly AgentMessage[], state: CompactionState): AgentMessage | null {
  const last = state.spans[state.spans.length - 1];
  if (last === undefined || last.summary === null) return null;
  const folded = foldedSkills(messages, state);
  if (folded.length === 0) return null;
  return environmentMessage(renderCarriedSkills(pickCarriedSkills(folded)), "skill", undefined, messages[last.from]?.at ?? 0);
}

/** 此刻视图里看得见的 skill 正文，同名只留最后一次：没被折的那些，加上重新附上的。「激活中的 skill」就是它。 */
export function visibleSkills(messages: readonly AgentMessage[], state: CompactionState): SkillBody[] {
  const out = new Map<string, SkillBody>();
  const put = (s: SkillBody): void => {
    out.delete(s.name);
    out.set(s.name, s);
  };
  if (state.spans.length > 0 && state.spans[state.spans.length - 1]!.summary !== null) {
    for (const s of pickCarriedSkills(foldedSkills(messages, state)).kept) put(s);
  }
  let si = 0;
  for (let i = 0; i < messages.length; i++) {
    const span = state.spans[si];
    if (span !== undefined && i >= span.from) {
      i = span.to - 1;
      si++;
      continue;
    }
    const m = messages[i]!;
    const name = skillOfResult(m);
    if (name !== null) put({ name, body: (m as ToolResultMessage).content, at: m.at });
  }
  return [...out.values()];
}

/**
 * transcript 的 `[from, to)` 在 `state` 下长什么样。段 → 一条 user/harness 消息（摘要或省略说明），
 * 最后一段后面接着重新附上的 skill 正文；被清的 toolResult → 占位副本；其余原样（同一个对象，不复制）。
 */
export function projectRange(messages: readonly AgentMessage[], state: CompactionState, from: number, to: number): AgentMessage[] {
  const out: AgentMessage[] = [];
  const spans = state.spans;
  let si = 0;
  let i = Math.max(0, from);
  const end = Math.min(to, messages.length);
  while (i < end) {
    while (si < spans.length && spans[si]!.to <= i) si++;
    const span = spans[si];
    if (span !== undefined && span.from <= i) {
      out.push(spanMessage(span, messages));
      if (si === spans.length - 1) {
        const skills = carriedSkills(messages, state);
        if (skills !== null) out.push(skills);
      }
      i = span.to;
      continue;
    }
    const m = messages[i]!;
    if (m.role === "toolResult" && i < state.clearedBefore && isClearable(m)) out.push(clearedCopy(m, i));
    else out.push(m);
    i++;
  }
  return out;
}

/** 单条在视图里的样子（估算用）。 */
export function viewAt(messages: readonly AgentMessage[], state: CompactionState, i: number): AgentMessage[] {
  return projectRange(messages, state, i, i + 1);
}

/** 送模前的工作副本起点：整个 transcript 经压缩状态投影。之后再拼每轮注入、过 transform 与 hook。 */
export function buildWorkingMessages(messages: readonly AgentMessage[], state: CompactionState): AgentMessage[] {
  return projectRange(messages, state, 0, messages.length);
}
