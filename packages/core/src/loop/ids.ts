// run / reply / turn 的 ID（docs/design/run-loop-layers.md §1）：**由 loop 产生、随事件带出**，
// permission 与观测都引用同一份，不各自拼一套。
//
//   replyId = `${runId}/${k}`   k 按 run 从 1 起
//   turnId  = `${replyId}#${n}` n 按 reply 从 1 起、每个 turn 加 1，**重试不消耗**
//
// n 就是 `shouldStopAfterTurn` / `prepareNextTurn` 收到的 `iteration`——不另设计数器。

export function replyIdOf(runId: string, k: number): string {
  return `${runId}/${k}`;
}

export function turnIdOf(replyId: string, n: number): string {
  return `${replyId}#${n}`;
}

/** turnId 里的 n（该 turn 在它的 reply 里的序号）。不是 turnId 形状的字符串返回 0。 */
export function turnNumberOf(turnId: string): number {
  const i = turnId.lastIndexOf("#");
  if (i < 0) return 0;
  const n = Number(turnId.slice(i + 1));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** turnId 所在的 reply（去掉末尾的 `#n`）。不是 turnId 形状的字符串原样返回。 */
export function replyIdOfTurn(turnId: string): string {
  const i = turnId.lastIndexOf("#");
  return i < 0 ? turnId : turnId.slice(0, i);
}

// ── span 的 id（docs/decisions/implemented/2026-12-08-correlation-one-home.md §2）──
// 观测记录的 `correlation.spanId` / `parentSpanId` 用的拼法，全从上面这套分层 id 推出，不另造。
// run 的 span 就是 runId，reply 的是 replyId，turn 的是 turnId。
//
// **拼出来的 id 受观测身份串的上限约束**（128 字节，`OBSERVATION_IDENTITY_LIMITS`）：超了整条记录会被拒成 gap。
// toolCallId 来自 provider，长度不由我们定，所以拼法统一过 `boundedSpanId`——超长时尾部换成确定性摘要，
// 同一个输入永远得到同一个 id（开始与结束两条记录、link 的两端各算一次也对得上）。

/** span id 的字节上限：与观测身份串同一把尺。 */
const MAX_SPAN_ID_BYTES = 128;
const utf8 = new TextEncoder();

/** 超过上限的 span id：保留前缀（可读），尾部换成 FNV-1a 64 位摘要。纯字符串运算，主线程上只是几次乘加。 */
function boundedSpanId(id: string): string {
  if (utf8.encode(id).byteLength <= MAX_SPAN_ID_BYTES) return id;
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < id.length; i++) {
    h ^= BigInt(id.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  const digest = h.toString(16).padStart(16, "0");
  const head = id.slice(0, 80);
  // 前缀里有多字节字符时可能仍超：那就只用摘要
  const bounded = `${head}~${digest}`;
  return utf8.encode(bounded).byteLength <= MAX_SPAN_ID_BYTES ? bounded : `~${digest}`;
}

/** turn 里的第 `attempt` 次模型请求（从 1 起）。 */
export function attemptSpanIdOf(turnId: string, attempt: number): string {
  return boundedSpanId(`${turnId}@${attempt}`);
}

/**
 * 一次模型生成（`model.generate`）：挂在哪个 span 下，id 就是那个 span 的 id 接 `/gen`。平常是那次 attempt
 * （`attemptSpanIdOf`）；Agent 替没来得及关层的 run 补发、那时还没开过 attempt 的，是开着的 turn，turn 也没开就是 run。
 * 一个父 span 下至多一次生成，不撞。
 */
export function generationSpanIdOf(parentSpanId: string): string {
  return boundedSpanId(`${parentSpanId}/gen`);
}

/** turn 里的一次工具调用（`tool.execute`）。带上 turnId：循环不保证 toolCallId 在一个 run 里不重复。 */
export function toolSpanIdOf(turnId: string, toolCallId: string): string {
  return boundedSpanId(`${turnId}:${toolCallId}`);
}

/**
 * 那次工具调用里的等人审批（`permission.wait`）。一次工具调用最多问一次人（授权只走一遍），所以不带 permissionId——
 * 带上 36 字符的 UUID 会让子 agent 里的 id 越过身份串上限。
 */
export function permissionSpanIdOf(toolSpanId: string): string {
  return boundedSpanId(`${toolSpanId}/permission`);
}

/** 一次压缩（`context.compact`）：挂在所在的 turn，不在 turn 里就挂 run；`startedAt` 是开压那一刻，同一个 turn 里两次压缩据此区分。 */
export function compactionSpanIdOf(parentSpanId: string, startedAt: number): string {
  return boundedSpanId(`${parentSpanId}/compact:${startedAt}`);
}

/**
 * 没声明自己 span 的记录（事件、快照、gap……）落在哪个 span：scope 里最具体的那一层——
 * 有 turnId 与 toolCallId 是那次工具调用，只有 turnId 是那个 turn，只有 runId 是 run。没有 runId 返回 undefined。
 *
 * **工具调用的 span 只有真开始执行才有**（`tool.execute` 在几道门都过了之后才开）：被拦在执行之前的调用——找不到工具、
 * 参数不对、hook 拦下、授权拒绝、没启动——没有这个 span。`toolSpanStarted` 说那次调用的 span 开过没有，
 * 没开过的落到所在的 turn（2026-12-09 用户拍板）。不给就当开过（只有观测线程知道，它给）。
 */
export function enclosingSpanIdOf(
  scope: Readonly<{ runId?: string; turnId?: string; toolCallId?: string }>,
  toolSpanStarted?: (spanId: string) => boolean,
): string | undefined {
  if (scope.runId === undefined) return undefined;
  if (scope.turnId !== undefined && scope.toolCallId !== undefined) {
    const tool = toolSpanIdOf(scope.turnId, scope.toolCallId);
    if (toolSpanStarted === undefined || toolSpanStarted(tool)) return tool;
    return scope.turnId;
  }
  if (scope.turnId !== undefined) return scope.turnId;
  return scope.runId;
}
