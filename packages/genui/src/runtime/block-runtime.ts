import { sanitizeStyle } from "../catalog/style.ts";
import { checkSchema, type UiCatalog } from "../catalog/types.ts";
import type { CompiledBlock } from "../compiler/compile.ts";
import { DEFAULT_UI_LIMITS, type UiEngine, type UiIsolate, type UiLimits } from "./engine.ts";
import { PRELUDE } from "./prelude.ts";

/** 一个节点。文字是 `type: "#text"` 的节点，内容在 `props.value`（设计 §5.2）。 */
export interface UiNode {
  readonly id: string;
  readonly type: string;
  /**
   * `props.style` 若在，一定是清洗过的 {@link UiStyle}（设计 §6.1），渲染端可以直接用。
   * 属性里写了组件的地方（表格单元格、列表行尾）是一个引用，用 {@link slotNodes} 取。
   */
  readonly props: { readonly [name: string]: unknown };
  /** 这个节点挂了哪些事件，如 `onPress`。处理函数留在沙箱里，渲染端只回报「哪个节点、哪个事件、什么参数」。 */
  readonly events: readonly string[];
  /** 先是属性里引用到的节点，再是写在标签中间的。 */
  readonly children: readonly string[];
}

/** 属性里的一个值引用了哪些节点；不是引用时返回 null。只认这个节点自己的子节点，引用不到别处去。 */
export function slotNodes(node: UiNode, value: unknown): readonly string[] | null {
  const ids = typeof value === "object" && value !== null ? (value as { $nodes?: unknown }).$nodes : undefined;
  return Array.isArray(ids) ? ids.filter((id): id is string => node.children.includes(id as string)) : null;
}

/** 一次变化：扁平节点表，按 id 增删改。 */
export interface UiPatch {
  readonly root: string | null;
  readonly upsert: readonly UiNode[];
  readonly remove: readonly string[];
}

/** 某一刻的完整界面：给后加入的渲染端一次性画出来。 */
export interface UiTree {
  readonly root: string | null;
  readonly nodes: ReadonlyMap<string, UiNode>;
}

/** 界面块发起的一次工具调用（设计 §7.4）。`gesture`：是不是用户的一次点击引起的。 */
export interface UiToolCall {
  readonly name: string;
  readonly input: unknown;
  readonly gesture: boolean;
}

/** 沙箱唯一的出口在宿主一侧的实现（设计 §7）。每一项放不放由渲染端决定。 */
export interface UiHostHandlers {
  /** 开一轮：以用户身份发一条消息。只在用户操作触发的代码里调得到，一次操作最多一条。 */
  send(text: string, blockId: string): void;
  /** 只进上下文：宿主按块 id 攒着，同一块只留最新一份。 */
  note(data: unknown, blockId: string): void;
  /** 渲染端登记的能力；不提供时所有 `ui.call()` 都被拒绝。 */
  call?(capability: string, input: unknown, blockId: string): Promise<unknown>;
  /** 已经检查过只接受 https、而且是用户操作触发的。渲染端先显示目标域名再打开。 */
  openUrl?(url: string, blockId: string): void;
  /** 本会话里某次工具调用的结果；没有这次调用时返回 null。 */
  toolResult?(toolCallId: string): { readonly content: string; readonly structured?: unknown } | null;
  /** 调 agent 的工具（设计 §7.4）。失败就 reject，原因原样交给界面块；不提供时所有 `ui.tool()` 都失败。 */
  tool?(call: UiToolCall, blockId: string): Promise<{ readonly content: string; readonly structured?: unknown }>;
  /** 一次操作没能执行，或者定稿的界面执行时失败（设计 §5.5）。英文，给模型看的原因。 */
  problem?(message: string, blockId: string): void;
}

/** 一次点击最多引出多少次工具调用。 */
export const MAX_TOOL_CALLS_PER_GESTURE = 10;
/** 不是点出来的工具调用，每块每分钟最多多少次。 */
export const MAX_AUTO_TOOL_CALLS_PER_MINUTE = 10;
/** 一次工具结果搬进沙箱的上限（JSON 字符数）。 */
const MAX_TOOL_RESULT_CHARS = 512 * 1024;

export interface CreateBlockRuntimeOptions {
  readonly engine: UiEngine;
  readonly blockId: string;
  readonly host: UiHostHandlers;
  /** 用来检查 `ui.call()` 的能力名与 input；不给时没有任何能力。 */
  readonly catalog?: UiCatalog;
  readonly limits?: Partial<UiLimits>;
  /** 一开始看不看得见；缺省 true。渲染端自己报告可见性的（网页）给 false，免得还没挂上页面 effect 就先跑了（设计 §5.4）。 */
  readonly visible?: boolean;
}

/** 宿主控制器：一个界面块一个。纯 TS，在沙箱外面（设计 §5.2）。 */
export interface UiBlockRuntime {
  /** 当前块 id。流式期间是临时 id，定稿那一版带来正式 id 时跟着换（沙箱与状态不变）。 */
  readonly blockId: string;
  /** 流式：每来一版程序就更新，hook 序列前缀一致时保留状态。 */
  update(block: CompiledBlock): void;
  dispatch(nodeId: string, event: string, args: readonly unknown[]): Promise<void>;
  subscribe(listener: (patch: UiPatch) => void): () => void;
  /** 这一块显示不出来了（定稿后编不过、超限、抛异常）。渲染端改显示后备文字。 */
  onFailure(listener: (message: string) => void): () => void;
  /** 一次操作没能执行：界面保持原样，渲染端在块下面显示一行提示；null 表示提示可以撤了（设计 §5.5）。 */
  onProblem(listener: (message: string | null) => void): () => void;
  /** 渲染端报告这一块看不看得见：看不见时定时器暂停，effect 也要看得见才第一次跑。不报就当一直看得见（设计 §5.4）。 */
  setVisible(visible: boolean): void;
  /** 当前完整界面。 */
  snapshot(): UiTree;
  /** 失败原因；正常时为 null。 */
  readonly failure: string | null;
  /** 最近一次没能执行的操作；没有时为 null。 */
  readonly problem: string | null;
  dispose(): void;
}

/** 一次用户点击的额度：定稿的 `ui.send()` 一条，工具调用若干。它引出的调用回来之后接着算这一次。 */
interface Gesture {
  sent: boolean;
  toolCalls: number;
}

interface Timer {
  readonly ms: number;
  readonly repeat: boolean;
  /** 下一次该跑的时刻，毫秒。 */
  due: number;
  handle: unknown;
}

/** 平台的计时器：浏览器、Bun、Node、React Native 都有，但不属于 ECMAScript，这里按用到的形状取。 */
const platform = globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };

const HTTPS_URL = /^https:\/\/[^\s/?#]+[^\s]*$/;

/** 建一个界面块的宿主控制器。沙箱在第一次拿到可执行的程序时才建。 */
export function createBlockRuntime(options: CreateBlockRuntimeOptions): UiBlockRuntime {
  const { engine, host, catalog } = options;
  let blockId = options.blockId;
  const limits: UiLimits = { ...DEFAULT_UI_LIMITS, ...options.limits };
  const listeners = new Set<(patch: UiPatch) => void>();
  const failureListeners = new Set<(message: string) => void>();
  const problemListeners = new Set<(message: string | null) => void>();
  const nodes = new Map<string, UiNode>();
  let root: string | null = null;
  let isolate: UiIsolate | null = null;
  let lastProgram: string | null = null;
  /** 最近一版程序在沙箱里出的错。流式中途的错先记着，定稿时还是这一版就算失败。 */
  let lastError: string | null = null;
  let failure: string | null = null;
  let disposed = false;
  /** 正在求值的这段代码算哪一次点击；null = 不是用户点出来的。 */
  let gesture: Gesture | null = null;
  /** 在等的调用各属于哪一次点击：结果回来时恢复它，`await` 之后的代码才仍算那次点击。 */
  const callGestures = new Map<number, Gesture>();
  /** 最近一分钟里自动工具调用的时刻。 */
  let autoCalls: number[] = [];
  let problem: string | null = null;
  /** 流式途中的程序还在变，出的错先记着；定稿时还是这一版才报。 */
  let heldProblem: string | null = null;
  let finalSeen = false;
  let visible = options.visible ?? true;
  /** effect 已经开始跑了（定稿并且看得见过）。 */
  let started = false;
  const timers = new Map<number, Timer>();
  /** 一次 evaluate 期间宿主函数排下的后续动作（投递 send/note、结算能力调用），evaluate 结束后再做，不重入沙箱。 */
  let deferred: (() => void)[] = [];

  /** 沙箱交出来的 `style` 信不过：在这里清洗一遍，之后快照与补丁里的都是干净的。 */
  const cleaned = (n: UiNode): UiNode => {
    if (n.props["style"] === undefined) return n;
    const { style, ...rest } = n.props;
    const safe = sanitizeStyle(style);
    return { ...n, props: safe === undefined ? rest : { ...rest, style: safe } };
  };

  const apply = (raw: UiPatch) => {
    const patch: UiPatch = { root: raw.root, remove: raw.remove, upsert: raw.upsert.map(cleaned) };
    for (const id of patch.remove) nodes.delete(id);
    for (const n of patch.upsert) nodes.set(n.id, n);
    root = patch.root;
    for (const l of listeners) l(patch);
  };

  /** `atRuntime`：编译没问题、执行时才失败。编译问题由 agent 侧自己编一遍告诉模型，这里不重复报。 */
  const fail = (message: string, atRuntime: boolean) => {
    if (failure !== null) return;
    failure = message;
    stopTimers();
    // 当场还掉内存：几块共用一份上限，炸掉的这块留着，别的块就申请不到了
    isolate?.dispose();
    isolate = null;
    for (const l of failureListeners) l(message);
    if (atRuntime) host.problem?.(`It could not be shown: ${message}`, blockId);
  };

  const setProblem = (message: string | null) => {
    if (message === null && problem === null) return;
    problem = message;
    for (const l of problemListeners) l(message);
  };

  /** 一次操作没能执行。求值途中也会调到，通知排到求值结束之后。 */
  const reportProblem = (message: string) => {
    if (!finalSeen && gesture === null) {
      heldProblem ??= message;
      return;
    }
    const text = /\binterrupted\b/.test(message) ? `it ran longer than ${limits.deadlineMs} ms and was stopped` : message;
    deferred.push(() => {
      if (disposed || failure !== null) return;
      setProblem(text);
      host.problem?.(text, blockId);
    });
  };

  const withGesture = <T>(g: Gesture | null, fn: () => T): T => {
    const saved = gesture;
    gesture = g;
    try {
      return fn();
    } finally {
      gesture = saved;
    }
  };

  const armTimer = (id: number, t: Timer) => {
    const handle = platform.setTimeout(() => fireTimer(id), Math.max(0, t.due - Date.now()));
    // Bun 与 Node：界面的定时器不该拖住进程退出。浏览器里是个数字，没有 unref
    (handle as { unref?: () => void }).unref?.();
    t.handle = handle;
  };

  const fireTimer = (id: number) => {
    const t = timers.get(id);
    if (t === undefined || disposed || failure !== null || !visible) return;
    if (t.repeat) {
      t.due = Date.now() + t.ms;
      armTimer(id, t);
    } else timers.delete(id);
    run(`__echo.timer(${id})`);
  };

  const pauseTimers = () => {
    for (const t of timers.values()) {
      if (t.handle !== null) platform.clearTimeout(t.handle);
      t.handle = null;
    }
  };

  const stopTimers = () => {
    pauseTimers();
    timers.clear();
  };

  /** 跑一段会改界面的代码：出错报成「操作没能执行」，界面保持上一版；微任务里改的状态随后补画。 */
  const run = (code: string) => {
    // `.then` / `await` 之后的代码在第一次求值末尾的微任务里才跑：另起一次求值把它们改的状态画出来。
    for (const c of [code, `__echo.flush()`]) {
      const r = evalPatch(c);
      if (r === null) continue;
      if (!("error" in r)) apply(r);
      // 引擎说这个沙箱不能再用了（内存耗尽、内部出错）：不是一次操作出错，是整块没了
      else if (r.fatal) fail(r.error, true);
      else reportProblem(r.error);
    }
    runDeferred();
  };

  const maybeStart = () => {
    if (started || !finalSeen || !visible || disposed || failure !== null || isolate === null) return;
    started = true;
    run(`__echo.start()`);
  };

  const runDeferred = () => {
    while (deferred.length > 0) {
      const batch = deferred;
      deferred = [];
      for (const f of batch) f();
    }
  };

  /** 在沙箱里求值；返回补丁（没有变化时 null）。出错返回字符串。 */
  const evalPatch = (code: string): UiPatch | null | { error: string; fatal: boolean } => {
    if (isolate === null) return null;
    const r = isolate.evaluate(code);
    if (!r.ok) return { error: r.error, fatal: r.fatal === true };
    if (r.jobError !== undefined) reportProblem(r.jobError);
    return (r.value as UiPatch | null) ?? null;
  };

  const settle = (id: number, ok: boolean, value: unknown) => {
    const g = callGestures.get(id) ?? null;
    callGestures.delete(id);
    if (disposed || isolate === null || failure !== null) return;
    const payload = JSON.stringify(value === undefined ? null : value);
    withGesture(g, () => run(`__echo.settle(${id}, ${ok}, ${payload})`));
  };

  /** 宿主这边做完一次调用，把结局交回沙箱。 */
  const settleWith = (id: number, work: Promise<unknown>) => {
    work.then(
      (v) => settle(id, true, v),
      (e: unknown) => settle(id, false, e instanceof Error ? e.message : String(e)),
    );
  };

  /** 这次工具调用现在能不能发；能就记一次，不能就返回英文原因。 */
  const toolCallRefusal = (): string | null => {
    if (gesture !== null) {
      if (gesture.toolCalls >= MAX_TOOL_CALLS_PER_GESTURE) return `one user action can make at most ${MAX_TOOL_CALLS_PER_GESTURE} tool calls`;
      gesture.toolCalls++;
      return null;
    }
    const now = Date.now();
    autoCalls = autoCalls.filter((t) => now - t < 60_000);
    if (autoCalls.length >= MAX_AUTO_TOOL_CALLS_PER_MINUTE) {
      return `a ui block can make at most ${MAX_AUTO_TOOL_CALLS_PER_MINUTE} tool calls per minute on its own; refresh less often`;
    }
    autoCalls.push(now);
    return null;
  };

  const ensureIsolate = (): UiIsolate => {
    if (isolate !== null) return isolate;
    const iso = engine.createIsolate(limits);
    /**
     * 这次调用算哪一次用户操作。`rendering` 由沙箱一侧报上来：画界面时跑到的不算，哪怕这次重画是用户操作引起的——
     * `onPress={ui.send("…")}` 少写一个箭头就是这种，不拦的话每画一次发一条。
     */
    const gestureOf = (rendering: unknown): Gesture | null => (rendering === true ? null : gesture);
    // 以用户身份发话、打开链接都要用户真的操作过：界面块一显示就能发的话，会话里就分不出哪句是用户说的
    iso.expose("__host_send", (text, rendering) => {
      const by = gestureOf(rendering);
      if (by === null) return void reportProblem("ui.send can only be called from a user action such as onPress; nothing was sent.");
      if (by.sent) return void reportProblem("ui.send can send one message per user action; the second one was not sent.");
      by.sent = true;
      deferred.push(() => host.send(String(text), blockId));
    });
    iso.expose("__host_note", (data) => {
      deferred.push(() => host.note(data, blockId));
    });
    iso.expose("__host_openUrl", (url, rendering) => {
      const u = String(url);
      if (!HTTPS_URL.test(u)) return;
      if (gestureOf(rendering) === null) return void reportProblem("ui.openUrl can only be called from a user action such as onPress; nothing was opened.");
      deferred.push(() => host.openUrl?.(u, blockId));
    });
    iso.expose("__host_toolResult", (id) => host.toolResult?.(String(id)) ?? null);
    iso.expose("__host_call", (id, name, input, rendering) => {
      const callId = Number(id);
      const by = gestureOf(rendering);
      if (by !== null) callGestures.set(callId, by);
      const capName = String(name);
      const spec = catalog?.capabilities?.[capName];
      const reject = (message: string) => deferred.push(() => settle(callId, false, message));
      if (spec === undefined) return void reject(`Unknown capability ${capName}.`);
      const problem = checkSchema(input, spec.input, "input");
      if (problem !== null) return void reject(`${capName}: ${problem}.`);
      if (spec.requiresGesture && by === null) return void reject(`${capName} can only be called from a user action such as onPress.`);
      if (host.call === undefined) return void reject(`${capName} is not available here.`);
      const call = host.call.bind(host);
      deferred.push(() => settleWith(callId, call(capName, input, blockId)));
    });
    iso.expose("__host_tool", (id, name, input) => {
      const callId = Number(id);
      const toolName = String(name);
      const fromGesture = gesture !== null;
      if (gesture !== null) callGestures.set(callId, gesture);
      const reject = (message: string) => deferred.push(() => settle(callId, false, `${toolName}: ${message}`));
      const tool = host.tool?.bind(host);
      if (tool === undefined) return void reject("tools are not available here");
      const refusal = toolCallRefusal();
      if (refusal !== null) return void reject(refusal);
      deferred.push(() =>
        settleWith(
          callId,
          tool({ name: toolName, input, gesture: fromGesture }, blockId).then((r) => {
            const size = JSON.stringify(r).length;
            if (size > MAX_TOOL_RESULT_CHARS) throw new Error(`${toolName}: the result is too large for a ui block (${Math.round(size / 1024)} KB); ask for less`);
            return r;
          }),
        ),
      );
    });
    iso.expose("__host_timer", (id, ms, repeat) => {
      const every = Math.max(limits.minTimerMs, Number(ms) || 0);
      const t: Timer = { ms: every, repeat: repeat === true, due: Date.now() + every, handle: null };
      timers.set(Number(id), t);
      if (visible) armTimer(Number(id), t);
    });
    iso.expose("__host_clearTimer", (id) => {
      const t = timers.get(Number(id));
      if (t !== undefined && t.handle !== null) platform.clearTimeout(t.handle);
      timers.delete(Number(id));
    });
    iso.expose("__host_problem", (message) => reportProblem(String(message)));
    const init = iso.evaluate(`globalThis.__echo_limits = { maxNodes: ${Math.floor(limits.maxNodes)}, maxTimers: ${Math.floor(limits.maxTimers)} };`);
    if (!init.ok) throw new Error(init.error);
    const r = iso.evaluate(PRELUDE);
    if (!r.ok) throw new Error(`genui prelude failed: ${r.error}`);
    isolate = iso;
    return iso;
  };

  return {
    get blockId() {
      return blockId;
    },
    get failure() {
      return failure;
    },
    get problem() {
      return problem;
    },
    update(block) {
      if (disposed) return;
      blockId = block.blockId;
      if (failure !== null) return;
      if (block.program === null) {
        if (block.final) {
          const first = block.problems[0];
          fail(first !== undefined ? `${first.code}: ${first.message}` : "The ui block has no program.", false);
        }
        return;
      }
      if (block.program !== lastProgram) {
        lastProgram = block.program;
        heldProblem = null;
        try {
          ensureIsolate();
        } catch (e) {
          fail(e instanceof Error ? e.message : String(e), true);
          return;
        }
        const r = evalPatch(`__echo.setBlock(${block.program})`);
        lastError = r !== null && "error" in r ? r.error : null;
        if (r !== null && !("error" in r)) apply(r);
      }
      if (block.final) {
        finalSeen = true;
        if (lastError !== null) return fail(lastError, true);
        if (heldProblem !== null) {
          reportProblem(heldProblem);
          heldProblem = null;
        }
        maybeStart();
      }
      void Promise.resolve().then(runDeferred);
    },
    setVisible(v) {
      if (disposed || visible === v) return;
      visible = v;
      if (!v) return pauseTimers();
      for (const [id, t] of timers) armTimer(id, t);
      maybeStart();
    },
    async dispatch(nodeId, event, args) {
      if (disposed || isolate === null || failure !== null) return;
      setProblem(null);
      // 事件处理里的错误不让整块失败：界面保持上一版，原因报出去。
      withGesture({ sent: false, toolCalls: 0 }, () => run(`__echo.dispatch(${JSON.stringify(nodeId)}, ${JSON.stringify(event)}, ${JSON.stringify(args)})`));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onFailure(listener) {
      failureListeners.add(listener);
      return () => failureListeners.delete(listener);
    },
    onProblem(listener) {
      problemListeners.add(listener);
      return () => problemListeners.delete(listener);
    },
    snapshot() {
      return { root, nodes: new Map(nodes) };
    },
    dispose() {
      disposed = true;
      listeners.clear();
      failureListeners.clear();
      problemListeners.clear();
      stopTimers();
      callGestures.clear();
      isolate?.dispose();
      isolate = null;
    },
  };
}
