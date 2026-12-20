// 运行时核心（设计 §6.1、§7）：输入卡片和产品端口，输出一棵已求值的节点树，并替渲染器应用用户操作产生的动作。
//
// - 状态：来源读取结果与界面状态。任一变化后重算整张卡片再通知渲染器（解释器有步数上限，一次全量求值是毫秒级；
//   设计 §7 写的「只重算受影响的表达式」留作以后的优化，接口不用变）。
// - 来源：按种类交给产品的读取端口，用当前用户的凭据。某个来源读失败，只有引用它的组件换成产品给的占位文字。
// - 动作：按事件处理里的顺序应用。`invoke` 走 §6.1 的流程：按能力的 `input` 校验 → 产品 `prepare`、`describe`
//   → 按确认级别交给产品的确认界面 → 生成 `operationId` 交给 `execute` → 成功后按 `refresh` 重读来源。
//   同一次确认里的重试复用这个 `operationId`；结果未知时不自动重试，交给用户决定。一个 `invoke` 没成功，
//   它后面的动作不再应用（后面的动作往往以它成功为前提）。
//
// 纯 TS、不碰平台全局：没有定时器、没有随机数（`operationId` 由端口生成）、没有 URL 对象。

import { validateValue, type CardDeclarations } from "../declarations.ts";
import type { CardOrigin, JsonValue, PresentedCard } from "../ir.ts";
import { checkCard } from "./check.ts";
import { evaluateCard, initialState, resolveHandler, type BoundHandler, type CardNode } from "./interpreter.ts";

/** 读一个来源时交给端口的上下文：卡片里的名字与来源种类。 */
export interface SourceReadContext {
  readonly name: string;
  readonly kind: string;
}

/** 产品为一个来源种类实现的读取函数（设计 §5.1 的 `resolve`）。用当前用户的凭据读；读不到就 reject。 */
export type SourcePort = (params: JsonValue, context: SourceReadContext) => Promise<unknown>;

/** 确认界面上的一行。 */
export interface DescriptionRow {
  readonly label: string;
  readonly value: string;
}

/** 产品 `describe` 由能力和输入生成的确认界面标题与字段行；回执也用它（设计 §6.2）。不用模型写的按钮文字。 */
export interface Description {
  readonly title: string;
  readonly rows: readonly DescriptionRow[];
}

/** 交给 `execute` 的上下文：产品随写入请求带给服务端，服务端写入成功后据此发回执（设计 §6.2）。 */
export interface ExecuteContext {
  /** 这次确认的操作号：同一次确认里的重试是同一个，服务端据此去重。 */
  readonly operationId: string;
  readonly origin: CardOrigin;
  readonly cardId: string;
  readonly capability: string;
  readonly description: Description;
  /** `prepare` 读到的现状（如被更正的旧记录，可带并发版本）；能力没有 `prepare` 时为 undefined。 */
  readonly current: unknown;
}

/** `execute` 的结果。`unknown`：不知道写没写成（如断网），运行时不自动重试。 */
export type ExecuteOutcome =
  | { readonly status: "ok" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "unknown"; readonly message: string };

/** 产品为一个能力实现的渲染端部分（设计 §6.1）。 */
export interface CapabilityPort {
  /** 可选：确认前读取现状，供确认界面对比，也交给 `execute`。 */
  prepare?(input: JsonValue): Promise<unknown>;
  describe(input: JsonValue, current: unknown): Description;
  /** 以当前用户身份执行写入。抛出按结果未知处理。 */
  execute(input: JsonValue, context: ExecuteContext): Promise<ExecuteOutcome>;
  /** 可选：写入成功后要重读的来源种类。 */
  readonly refresh?: readonly string[];
}

/** 交给产品确认界面的请求。`light` 显示字段与前后变化；`strong` 醒目说明后果，按钮写清动作。 */
export interface ConfirmRequest {
  readonly capability: string;
  readonly level: "light" | "strong";
  readonly description: Description;
  readonly current: unknown;
}

/** 产品实现的端口（设计 §7）。 */
export interface RuntimePorts {
  /** 来源读取，按来源种类。 */
  readonly sources: { readonly [kind: string]: SourcePort };
  /** 能力执行，按能力名。 */
  readonly capabilities: { readonly [name: string]: CapabilityPort };
  /** 确认界面：返回用户是否确认。 */
  confirm(request: ConfirmRequest): Promise<boolean>;
  /** 打开链接（只会收到 https 地址）；平台打开前显示目标域名。 */
  openUrl(url: string): void;
  /** 把文字放进用户输入框的草稿，不直接发出。 */
  draft(text: string): void;
  /** 生成一个全局唯一的操作号（如 UUID）。 */
  newOperationId(): string;
}

export interface CardRuntimeOptions {
  /** 来源读失败时，引用它的组件换成这段文字。 */
  readonly placeholder: string;
}

/** 渲染器看到的卡片。`fallback`：复核或求值没过，只显示 altText；`reason` 给开发者看。 */
export type CardView =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly nodes: readonly CardNode[] }
  | { readonly status: "fallback"; readonly altText: string; readonly reason: string };

/** 一次 `invoke` 的结果。 */
export type InvokeResult =
  | { readonly status: "ok"; readonly operationId: string }
  /** 用户在确认界面取消了。 */
  | { readonly status: "cancelled" }
  /** 没弹确认就不能做：能力不存在、本端没实现、输入不合 `input`。`message` 可直接显示给用户。 */
  | { readonly status: "rejected"; readonly message: string }
  | { readonly status: "failed"; readonly operationId: string; readonly message: string }
  /** 不知道写没写成。要不要重试由用户决定；`retry()` 复用同一个 `operationId`，不再确认。 */
  | { readonly status: "unknown"; readonly operationId: string; readonly message: string; retry(): Promise<InvokeResult> };

/** 一次用户操作的结果。`stopped`：某个动作没成，它后面的动作没应用。 */
export type DispatchResult =
  | { readonly status: "done" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "stopped"; readonly result: Exclude<InvokeResult, { readonly status: "ok" }> };

export interface CardRuntime {
  /** 当前的卡片。 */
  readonly view: CardView;
  /** 卡片变了就通知；返回取消订阅的函数。 */
  subscribe(listener: (view: CardView) => void): () => void;
  /** 读全部来源，求出第一棵节点树。复核没过时不读来源。 */
  start(): Promise<void>;
  /** 用户触发了一个事件：`handler` 是节点上的事件属性，`args` 是事件参数（如 onChange 的新值）。 */
  dispatch(handler: BoundHandler, args?: readonly unknown[]): Promise<DispatchResult>;
  /** 不再通知；之后到达的来源结果丢弃。 */
  dispose(): void;
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const HTTPS = /^https:\/\/[^\s/?#@]+(?:[/?#]\S*)?$/i;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isJsonValue(v: unknown, depth = 0): v is JsonValue {
  if (depth > 64) return false;
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isJsonValue(x, depth + 1));
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) return Object.values(v as object).every((x) => isJsonValue(x, depth + 1));
  return false;
}

function isOutcome(v: unknown): v is ExecuteOutcome {
  if (typeof v !== "object" || v === null) return false;
  const o = v as { status?: unknown; message?: unknown };
  return o.status === "ok" || ((o.status === "failed" || o.status === "unknown") && typeof o.message === "string");
}

/**
 * 为一张卡片造运行时核心。先复核卡片（`checkCard`）：没过就停在 `fallback`，`start()` 不读来源。
 * 渲染器订阅 `view`，把节点逐个映射成平台组件；节点上的事件属性交回 `dispatch()`。
 */
export function createCardRuntime(card: unknown, declarations: CardDeclarations, ports: RuntimePorts, options: CardRuntimeOptions): CardRuntime {
  const checked = checkCard(card, declarations);
  const altText = typeof (card as { altText?: unknown } | null)?.altText === "string" ? (card as { altText: string }).altText : "";
  const listeners = new Set<(view: CardView) => void>();
  let view: CardView = checked.ok ? { status: "loading" } : { status: "fallback", altText, reason: checked.problem };
  let disposed = false;
  let sources: Record<string, unknown> = {};
  let state: Record<string, unknown> = {};
  let started = false;

  const publish = (next: CardView): void => {
    view = next;
    if (disposed) return;
    for (const l of [...listeners]) l(next);
  };

  if (!checked.ok) {
    return {
      get view() {
        return view;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async start() {},
      async dispatch() {
        return { status: "error", message: "The card is not shown." };
      },
      dispose() {
        disposed = true;
        listeners.clear();
      },
    };
  }
  const program: PresentedCard = checked.card;
  const input = () => ({ sources, state, placeholder: options.placeholder });

  const render = (): void => {
    const r = evaluateCard(program, input());
    publish(r.ok ? { status: "ready", nodes: r.value } : { status: "fallback", altText, reason: `${r.error.code}: ${r.error.message}` });
  };

  /** 读这些名字的来源；读失败的从结果里拿掉（引用它的组件显示占位文字）。 */
  const read = async (names: readonly string[]): Promise<void> => {
    const results = await Promise.all(
      names.map(async (name) => {
        const { kind, params } = program.sources[name]!;
        const port = ports.sources[kind];
        if (port === undefined) return [name, undefined, false] as const;
        try {
          return [name, await port(params, { name, kind }), true] as const;
        } catch {
          return [name, undefined, false] as const;
        }
      }),
    );
    if (disposed) return;
    const next = { ...sources };
    for (const [name, value, ok] of results) {
      if (ok) next[name] = value;
      else delete next[name];
    }
    sources = next;
  };

  const execute = async (port: CapabilityPort, value: JsonValue, context: ExecuteContext): Promise<InvokeResult> => {
    let outcome: ExecuteOutcome;
    try {
      const raw: unknown = await port.execute(value, context);
      outcome = isOutcome(raw) ? raw : { status: "unknown", message: "The app did not report whether the change was saved." };
    } catch (e) {
      outcome = { status: "unknown", message: errorText(e) };
    }
    const { operationId } = context;
    if (outcome.status === "failed") return { status: "failed", operationId, message: outcome.message };
    if (outcome.status === "unknown") return { status: "unknown", operationId, message: outcome.message, retry: () => execute(port, value, context) };
    const kinds = port.refresh ?? [];
    const stale = Object.keys(program.sources).filter((name) => kinds.includes(program.sources[name]!.kind));
    if (stale.length > 0) {
      await read(stale);
      render();
    }
    return { status: "ok", operationId };
  };

  const invoke = async (capability: string, value: unknown): Promise<InvokeResult> => {
    const declared = declarations.capabilities.find((c) => c.name === capability);
    if (declared === undefined) return { status: "rejected", message: `"${capability}" is not an available action.` };
    const port = hasOwn(ports.capabilities, capability) ? ports.capabilities[capability] : undefined;
    if (port === undefined) return { status: "rejected", message: `"${capability}" is not available here.` };
    if (!isJsonValue(value)) return { status: "rejected", message: "The action's input must be plain data." };
    const problems = validateValue(value, declared.input, "");
    if (problems.length > 0) return { status: "rejected", message: problems.join(" ") };
    let current: unknown;
    let description: Description;
    try {
      current = port.prepare === undefined ? undefined : await port.prepare(value);
      description = port.describe(value, current);
    } catch (e) {
      return { status: "rejected", message: errorText(e) };
    }
    if (declared.confirm !== "none") {
      const confirmed = await ports.confirm({ capability, level: declared.confirm, description, current });
      if (confirmed !== true) return { status: "cancelled" };
    }
    const context: ExecuteContext = { operationId: ports.newOperationId(), origin: program.origin, cardId: program.cardId, capability, description, current };
    return execute(port, value, context);
  };

  return {
    get view() {
      return view;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async start() {
      if (started) return;
      started = true;
      await read(Object.keys(program.sources));
      if (disposed) return;
      // 初值可以引用来源（如 state(feed.volumeMl)）：来源读完后定下来，之后来源重读不改它
      const initial = initialState(program, sources);
      if (initial.ok) state = initial.value;
      render();
    },
    async dispatch(handler, args = []) {
      const resolved = resolveHandler(program, input(), handler, args);
      if (!resolved.ok) return { status: "error", message: `${resolved.error.code}: ${resolved.error.message}` };
      for (const effect of resolved.value) {
        switch (effect.do) {
          case "set":
            if (!hasOwn(program.state, effect.state)) return { status: "error", message: `"${effect.state}" is not card state.` };
            state = { ...state, [effect.state]: effect.value };
            render();
            break;
          case "reply":
            ports.draft(effect.text);
            break;
          case "openUrl":
            if (!HTTPS.test(effect.url)) return { status: "stopped", result: { status: "rejected", message: "Only https links can be opened." } };
            ports.openUrl(effect.url);
            break;
          case "invoke": {
            const result = await invoke(effect.capability, effect.input);
            if (result.status !== "ok") return { status: "stopped", result };
            break;
          }
        }
      }
      return { status: "done" };
    },
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}
