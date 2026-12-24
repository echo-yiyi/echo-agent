import { checkSchema, type UiCatalog } from "../catalog/types.ts";
import type { CompiledBlock } from "../compiler/compile.ts";
import { DEFAULT_UI_LIMITS, type UiEngine, type UiIsolate, type UiLimits } from "./engine.ts";
import { PRELUDE } from "./prelude.ts";

/** 一个节点。文字是 `type: "#text"` 的节点，内容在 `props.value`（设计 §5.2）。 */
export interface UiNode {
  readonly id: string;
  readonly type: string;
  readonly props: { readonly [name: string]: unknown };
  /** 这个节点挂了哪些事件，如 `onPress`。处理函数留在沙箱里，渲染端只回报「哪个节点、哪个事件、什么参数」。 */
  readonly events: readonly string[];
  readonly children: readonly string[];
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

/** 沙箱唯一的出口在宿主一侧的实现（设计 §7）。每一项放不放由渲染端决定。 */
export interface UiHostHandlers {
  /** 开一轮：以用户身份发一条消息。只在用户操作触发的代码里调得到。 */
  send(text: string, blockId: string): void;
  /** 只进上下文：宿主按块 id 攒着，同一块只留最新一份。 */
  note(data: unknown, blockId: string): void;
  /** 渲染端登记的能力；不提供时所有 `ui.call()` 都被拒绝。 */
  call?(capability: string, input: unknown, blockId: string): Promise<unknown>;
  /** 已经检查过只接受 https、而且是用户操作触发的。渲染端先显示目标域名再打开。 */
  openUrl?(url: string, blockId: string): void;
  /** 本会话里某次工具调用的结果；没有这次调用时返回 null。 */
  toolResult?(toolCallId: string): { readonly content: string; readonly structured?: unknown } | null;
}

export interface CreateBlockRuntimeOptions {
  readonly engine: UiEngine;
  readonly blockId: string;
  readonly host: UiHostHandlers;
  /** 用来检查 `ui.call()` 的能力名与 input；不给时没有任何能力。 */
  readonly catalog?: UiCatalog;
  readonly limits?: Partial<UiLimits>;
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
  /** 当前完整界面。 */
  snapshot(): UiTree;
  /** 失败原因；正常时为 null。 */
  readonly failure: string | null;
  dispose(): void;
}

const HTTPS_URL = /^https:\/\/[^\s/?#]+[^\s]*$/;

/** 建一个界面块的宿主控制器。沙箱在第一次拿到可执行的程序时才建。 */
export function createBlockRuntime(options: CreateBlockRuntimeOptions): UiBlockRuntime {
  const { engine, host, catalog } = options;
  let blockId = options.blockId;
  const limits: UiLimits = { ...DEFAULT_UI_LIMITS, ...options.limits };
  const listeners = new Set<(patch: UiPatch) => void>();
  const failureListeners = new Set<(message: string) => void>();
  const nodes = new Map<string, UiNode>();
  let root: string | null = null;
  let isolate: UiIsolate | null = null;
  let lastProgram: string | null = null;
  /** 最近一版程序在沙箱里出的错。流式中途的错先记着，定稿时还是这一版就算失败。 */
  let lastError: string | null = null;
  let failure: string | null = null;
  let disposed = false;
  /** 正在跑用户操作触发的代码：事件处理函数本身，和它发起的能力调用回来之后接着跑的那一段。 */
  let inGesture = false;
  /** 用户操作里发起、还没回来的能力调用：回来时接着跑的代码仍算同一次操作（`await ui.call()` 之后再 `ui.send()`）。 */
  const gestureCalls = new Set<number>();
  /** 一次 evaluate 期间宿主函数排下的后续动作（投递 send/note、结算能力调用），evaluate 结束后再做，不重入沙箱。 */
  let deferred: (() => void)[] = [];

  const apply = (patch: UiPatch) => {
    for (const id of patch.remove) nodes.delete(id);
    for (const n of patch.upsert) nodes.set(n.id, n);
    root = patch.root;
    for (const l of listeners) l(patch);
  };

  const fail = (message: string) => {
    if (failure !== null) return;
    failure = message;
    for (const l of failureListeners) l(message);
  };

  const runDeferred = () => {
    while (deferred.length > 0) {
      const batch = deferred;
      deferred = [];
      for (const f of batch) f();
    }
  };

  /** 在沙箱里求值；返回补丁（没有变化时 null）。出错返回字符串。 */
  const evalPatch = (code: string): UiPatch | null | { error: string } => {
    if (isolate === null) return null;
    const r = isolate.evaluate(code);
    if (!r.ok) return { error: r.error };
    return (r.value as UiPatch | null) ?? null;
  };

  const settle = (id: number, ok: boolean, value: unknown) => {
    if (disposed || isolate === null) return;
    const payload = JSON.stringify(value === undefined ? null : value);
    inGesture = gestureCalls.delete(id);
    try {
      evalPatch(`__echo.settle(${id}, ${ok}, ${payload})`);
    } finally {
      inGesture = false;
    }
    // `.then` / `.catch` 在上一次求值之后的微任务里才跑：另起一次求值把它们改的状态渲染出来。
    afterEval(evalPatch(`__echo.flush()`), false);
  };

  const afterEval = (r: UiPatch | null | { error: string }, final: boolean) => {
    if (r !== null && "error" in r) {
      if (final) fail(r.error);
    } else if (r !== null) {
      apply(r);
    }
    void Promise.resolve().then(runDeferred);
  };

  const ensureIsolate = (): UiIsolate => {
    if (isolate !== null) return isolate;
    const iso = engine.createIsolate(limits);
    /**
     * 这次调用算不算用户的操作。`rendering` 由沙箱一侧报上来：画界面时跑到的不算，哪怕这次重画是用户操作引起的——
     * `onPress={ui.send("…")}` 少写一个箭头就是这种，不拦的话每画一次发一条。
     */
    const byUser = (rendering: unknown): boolean => inGesture && rendering !== true;
    // 以用户身份发话、打开链接都要用户真的操作过：界面块一显示就能发的话，会话里就分不出哪句是用户说的
    iso.expose("__host_send", (text, rendering) => {
      if (!byUser(rendering)) return;
      deferred.push(() => host.send(String(text), blockId));
    });
    iso.expose("__host_note", (data) => {
      deferred.push(() => host.note(data, blockId));
    });
    iso.expose("__host_openUrl", (url, rendering) => {
      const u = String(url);
      if (!byUser(rendering) || !HTTPS_URL.test(u)) return;
      deferred.push(() => host.openUrl?.(u, blockId));
    });
    iso.expose("__host_toolResult", (id) => host.toolResult?.(String(id)) ?? null);
    iso.expose("__host_call", (id, name, input, rendering) => {
      const callId = Number(id);
      const gesture = byUser(rendering);
      if (gesture) gestureCalls.add(callId);
      const capName = String(name);
      const spec = catalog?.capabilities?.[capName];
      const reject = (message: string) => deferred.push(() => settle(callId, false, message));
      if (spec === undefined) return void reject(`Unknown capability ${capName}.`);
      const problem = checkSchema(input, spec.input, "input");
      if (problem !== null) return void reject(`${capName}: ${problem}.`);
      if (spec.requiresGesture && !gesture) return void reject(`${capName} can only be called from a user action such as onPress.`);
      if (host.call === undefined) return void reject(`${capName} is not available here.`);
      const run = host.call.bind(host);
      deferred.push(() => {
        run(capName, input, blockId).then(
          (v) => settle(callId, true, v),
          (e: unknown) => settle(callId, false, e instanceof Error ? e.message : String(e)),
        );
      });
    });
    const init = iso.evaluate(`globalThis.__echo_maxNodes = ${Math.floor(limits.maxNodes)};`);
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
    update(block) {
      if (disposed) return;
      blockId = block.blockId;
      if (failure !== null) return;
      if (block.program === null) {
        if (block.final) {
          const first = block.problems[0];
          fail(first !== undefined ? `${first.code}: ${first.message}` : "The ui block has no program.");
        }
        return;
      }
      if (block.program === lastProgram) {
        if (block.final && lastError !== null) fail(lastError);
        return;
      }
      lastProgram = block.program;
      try {
        ensureIsolate();
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
        return;
      }
      const r = evalPatch(`__echo.setBlock(${block.program})`);
      lastError = r !== null && "error" in r ? r.error : null;
      afterEval(r, block.final);
    },
    async dispatch(nodeId, event, args) {
      if (disposed || isolate === null || failure !== null) return;
      inGesture = true;
      let r: UiPatch | null | { error: string };
      try {
        r = evalPatch(`__echo.dispatch(${JSON.stringify(nodeId)}, ${JSON.stringify(event)}, ${JSON.stringify(args)})`);
      } finally {
        inGesture = false;
      }
      // 事件处理里的错误不让整块失败：界面保持上一版。
      if (r !== null && !("error" in r)) apply(r);
      // 异步处理函数在微任务里改了状态：补渲染一次。
      const f = evalPatch(`__echo.flush()`);
      if (f !== null && !("error" in f)) apply(f);
      runDeferred();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onFailure(listener) {
      failureListeners.add(listener);
      return () => failureListeners.delete(listener);
    },
    snapshot() {
      return { root, nodes: new Map(nodes) };
    },
    dispose() {
      disposed = true;
      listeners.clear();
      failureListeners.clear();
      isolate?.dispose();
      isolate = null;
    },
  };
}
