// 运行时核心的判据（设计 §6.1、§7、§8、§12 G3）：用假端口测——状态变化后重算；来源失败只影响引用它的节点；
// 确认后 execute 只调用一次；重试复用 operationId；结果未知不自动重试。复核没过只显示 altText。文字渲染快照。
// 编译器与运行时子路径能按浏览器目标打包，产物不含 @echo-agent/core。

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { compile } from "../src/compiler/index.ts";
import type { CardDeclarations } from "../src/declarations.ts";
import type { PresentedCard } from "../src/ir.ts";
import {
  BoundHandler,
  CardElement,
  createCardRuntime,
  renderViewText,
  type CardNode,
  type CardView,
  type ConfirmRequest,
  type ExecuteContext,
  type ExecuteOutcome,
  type RuntimePorts,
} from "../src/runtime/index.ts";
import { DECLARATIONS } from "./declarations.fixture.ts";

const D: CardDeclarations = {
  ...DECLARATIONS,
  capabilities: [
    ...DECLARATIONS.capabilities,
    {
      name: "record.void",
      description: "Void a record.",
      input: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" } }, required: ["id"], additionalProperties: false },
      confirm: "strong",
    },
  ],
};

function card(source: string): PresentedCard {
  const r = compile(source, D);
  if (!r.ok) throw new Error(JSON.stringify(r.problems, null, 2));
  return { ...r.program, cardId: "feed", altText: "Last feed: 120 ml", origin: { sessionId: "s1", toolCallId: "c1" } };
}

/** 记下每次调用的假端口。`outcomes` 依次作为 execute 的结果。 */
function fakePorts(opts: { feeds?: unknown[]; failing?: string[]; confirm?: boolean; outcomes?: (ExecuteOutcome | Error)[] } = {}) {
  const calls = { sources: [] as string[], confirm: [] as ConfirmRequest[], execute: [] as { input: unknown; context: ExecuteContext }[], drafts: [] as string[], urls: [] as string[], ids: 0 };
  const outcomes = [...(opts.outcomes ?? [])];
  let feedVolume = 120;
  const ports: RuntimePorts = {
    sources: {
      record: async (params, ctx) => {
        calls.sources.push(ctx.name);
        if (opts.failing?.includes(ctx.name)) throw new Error("offline");
        return { id: (params as { id: string }).id, volumeMl: feedVolume };
      },
      list: async (_params, ctx) => {
        calls.sources.push(ctx.name);
        if (opts.failing?.includes(ctx.name)) throw new Error("offline");
        return { items: opts.feeds ?? [{ id: "a", volumeMl: 90 }, { id: "b", volumeMl: 110 }] };
      },
    },
    capabilities: {
      "record.open": { describe: () => ({ title: "Open record", rows: [] }), execute: async () => ({ status: "ok" }) },
      "record.void": {
        prepare: async (input) => ({ id: (input as { id: string }).id, version: 7 }),
        describe: (input, current) => ({ title: "Void this feed", rows: [{ label: "Record", value: (input as { id: string }).id }, { label: "Version", value: String((current as { version: number }).version) }] }),
        execute: async (input, context) => {
          calls.execute.push({ input, context });
          const next = outcomes.shift() ?? { status: "ok" };
          if (next instanceof Error) throw next;
          if (next.status === "ok") feedVolume = 0;
          return next;
        },
        refresh: ["record"],
      },
    },
    confirm: async (request) => {
      calls.confirm.push(request);
      return opts.confirm ?? true;
    },
    openUrl: (url) => void calls.urls.push(url),
    draft: (text) => void calls.drafts.push(text),
    newOperationId: () => `op-${++calls.ids}`,
  };
  return { ports, calls };
}

const OPTIONS = { placeholder: "Not available" };

/** 在节点树里按组件名与 label 找第一个节点。 */
function find(nodes: readonly CardNode[], name: string, label?: string): CardElement {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.name === name && (label === undefined || n.props.label === label)) return n;
    try {
      return find(n.children, name, label);
    } catch {}
  }
  throw new Error(`没找到 <${name}${label === undefined ? "" : ` label=${label}`}>`);
}

function ready(view: CardView): readonly CardNode[] {
  if (view.status !== "ready") throw new Error(`应为 ready，实为 ${JSON.stringify(view)}`);
  return view.nodes;
}

function handler(el: CardElement, event: string): BoundHandler {
  const h = el.props[event];
  if (!(h instanceof BoundHandler)) throw new Error(`<${el.name}> 没有 ${event}`);
  return h;
}

const FEED_CARD = `const feed = source("record", { id: "6f1c" })
const feeds = source("list", { limit: 5 })
const [servings, setServings] = state(2)
export default (
  <Card title="Last feed">
    <Metric label="Amount" value={feed.volumeMl} unit="ml" />
    <List>{feeds.items.map(f => <Row label={f.id}><Metric label="Feed" value={f.volumeMl} unit="ml" /></Row>)}</List>
    <Stepper value={servings} max={6} onChange={setServings} />
    <Text>{\`Servings: \${servings}\`}</Text>
    <Button label="Void" onPress={() => invoke("record.void", { id: feed.id, reason: "duplicate" })} />
  </Card>
)`;

describe("读来源、求值、文字渲染", () => {
  test("start 读全部来源再出节点树；文字渲染快照", async () => {
    const { ports, calls } = fakePorts();
    const rt = createCardRuntime(card(FEED_CARD), D, ports, OPTIONS);
    expect(rt.view).toEqual({ status: "loading" });
    expect(renderViewText(rt.view)).toBe("…");
    await rt.start();
    expect(calls.sources.sort()).toEqual(["feed", "feeds"]);
    expect(renderViewText(rt.view)).toMatchSnapshot();
  });

  test("状态变化后重算：onChange 设值 → 订阅者收到新的节点树", async () => {
    const { ports } = fakePorts();
    const rt = createCardRuntime(card(FEED_CARD), D, ports, OPTIONS);
    await rt.start();
    const seen: CardView[] = [];
    rt.subscribe((v) => seen.push(v));
    const result = await rt.dispatch(handler(find(ready(rt.view), "Stepper"), "onChange"), [4]);
    expect(result).toEqual({ status: "done" });
    expect(seen).toHaveLength(1);
    expect(find(ready(rt.view), "Stepper").props.value).toBe(4);
    expect(find(ready(rt.view), "Text").children).toEqual(["Servings: 4"]);
  });

  test("来源失败只影响引用它的节点：那个组件换成占位文字，其余照常", async () => {
    const { ports } = fakePorts({ failing: ["feed"] });
    const rt = createCardRuntime(card(FEED_CARD), D, ports, OPTIONS);
    await rt.start();
    const nodes = ready(rt.view);
    const root = nodes[0] as CardElement;
    expect(root.children[0]).toBe("Not available"); // 引用 feed 的 Metric
    expect(find(nodes, "Metric", "Feed").props.value).toBe(90); // 引用 feeds 的照常
    // 按钮的事件处理渲染时不求值，按钮照常显示；点下去要读 feed.id，这一下报错，不弹确认
    const button = find(nodes, "Button");
    const result = await rt.dispatch(handler(button, "onPress"));
    expect(result).toMatchObject({ status: "error" });
    expect((result as { message: string }).message).toContain("E_SOURCE_UNAVAILABLE");
  });

  test("dispose 之后不再通知", async () => {
    const { ports } = fakePorts();
    const rt = createCardRuntime(card(FEED_CARD), D, ports, OPTIONS);
    await rt.start();
    let count = 0;
    rt.subscribe(() => void (count += 1));
    rt.dispose();
    await rt.dispatch(handler(find(ready(rt.view), "Stepper"), "onChange"), [3]);
    expect(count).toBe(0);
  });
});

describe("复核：没过只显示 altText，不读来源", () => {
  const cases: [string, (c: PresentedCard) => unknown, string][] = [
    ["目录版本对不上", (c) => ({ ...c, catalog: { id: "test.cards", version: 1 } }), "catalog test.cards version 1"],
    ["字面量被改进只接受来源的属性", (c) => JSON.parse(JSON.stringify(c).replace('{"k":"prop","obj":{"k":"ref","name":"feed"},"name":"volumeMl","opt":false}', '{"k":"lit","v":999}')), "<Metric value> only accepts source"],
    ["未知的表达式种类", (c) => ({ ...c, root: { k: "eval", code: "alert(1)" } }), "Unknown expression kind eval"],
    ["没声明的来源种类", (c) => ({ ...c, sources: { ...c.sources, feed: { kind: "weather", params: {} } } }), 'undeclared kind "weather"'],
    ["没声明的能力", (c) => JSON.parse(JSON.stringify(c).replace('"record.void"', '"record.delete"')), 'undeclared capability "record.delete"'],
    ["目录外的组件", (c) => JSON.parse(JSON.stringify(c).replace('"name":"Stepper"', '"name":"WebView"')), "<WebView> is not in the catalog"],
    ["禁用的键", (c) => JSON.parse(JSON.stringify(c).replace('"name":"volumeMl"', '"name":"__proto__"')), '"__proto__" cannot be read'],
    ["缺 origin", (c) => ({ ...c, origin: undefined }), "origin must be an object"],
  ];
  for (const [what, tamper, reason] of cases) {
    test(what, async () => {
      const { ports, calls } = fakePorts();
      const rt = createCardRuntime(tamper(card(FEED_CARD)), D, ports, OPTIONS);
      await rt.start();
      expect(rt.view).toMatchObject({ status: "fallback", altText: "Last feed: 120 ml" });
      expect((rt.view as { reason: string }).reason).toContain(reason);
      expect(renderViewText(rt.view)).toBe("Last feed: 120 ml");
      expect(calls.sources).toEqual([]);
    });
  }

  test("求值出错（如类型错）也只显示 altText", async () => {
    const { ports } = fakePorts({ feeds: "not a list" as never });
    const rt = createCardRuntime(card(FEED_CARD), D, ports, OPTIONS);
    await rt.start();
    expect(rt.view).toMatchObject({ status: "fallback", altText: "Last feed: 120 ml" });
  });
});

describe("invoke：校验 → 确认 → 执行 → 重读", () => {
  const press = async (opts: Parameters<typeof fakePorts>[0] = {}, source = FEED_CARD) => {
    const fake = fakePorts(opts);
    const rt = createCardRuntime(card(source), D, fake.ports, OPTIONS);
    await rt.start();
    const result = await rt.dispatch(handler(find(ready(rt.view), "Button"), "onPress"));
    return { ...fake, rt, result };
  };

  test("确认后 execute 只调用一次：确认界面拿到产品 describe 的标题与字段行，execute 拿到 operationId、origin、cardId、现状", async () => {
    const { calls, result } = await press();
    expect(result).toEqual({ status: "done" });
    expect(calls.confirm).toEqual([
      { capability: "record.void", level: "strong", description: { title: "Void this feed", rows: [{ label: "Record", value: "6f1c" }, { label: "Version", value: "7" }] }, current: { id: "6f1c", version: 7 } },
    ]);
    expect(calls.execute).toHaveLength(1);
    expect(calls.execute[0]).toEqual({
      input: { id: "6f1c", reason: "duplicate" },
      context: { operationId: "op-1", origin: { sessionId: "s1", toolCallId: "c1" }, cardId: "feed", capability: "record.void", description: calls.confirm[0]!.description, current: { id: "6f1c", version: 7 } },
    });
  });

  test("成功后按 refresh 重读那一种来源，卡片随之更新", async () => {
    const { calls, rt } = await press();
    expect(calls.sources.filter((n) => n === "feed")).toHaveLength(2);
    expect(calls.sources.filter((n) => n === "feeds")).toHaveLength(1);
    expect(find(ready(rt.view), "Metric", "Amount").props.value).toBe(0);
  });

  test("取消：不执行，后面的动作不应用", async () => {
    const source = FEED_CARD.replace('onPress={() => invoke("record.void", { id: feed.id, reason: "duplicate" })}', 'onPress={() => { invoke("record.void", { id: feed.id, reason: "duplicate" }); setServings(5) }}');
    const { calls, rt, result } = await press({ confirm: false }, source);
    expect(result).toEqual({ status: "stopped", result: { status: "cancelled" } });
    expect(calls.execute).toHaveLength(0);
    expect(calls.ids).toBe(0);
    expect(find(ready(rt.view), "Stepper").props.value).toBe(2);
  });

  test("输入不合能力的 input：不弹确认，直接给原因", async () => {
    const source = FEED_CARD.replace('reason: "duplicate"', "reason: 3");
    const { calls, result } = await press({}, source);
    expect(result).toEqual({ status: "stopped", result: { status: "rejected", message: "`reason` must be a string." } });
    expect(calls.confirm).toHaveLength(0);
    expect(calls.execute).toHaveLength(0);
  });

  test("确认级别 none：不弹确认，直接执行", async () => {
    const source = FEED_CARD.replace('invoke("record.void", { id: feed.id, reason: "duplicate" })', 'invoke("record.open", { id: feed.id })');
    const { calls, result } = await press({}, source);
    expect(result).toEqual({ status: "done" });
    expect(calls.confirm).toHaveLength(0);
  });

  test("执行失败：给出原因，不重试", async () => {
    const { calls, result } = await press({ outcomes: [{ status: "failed", message: "Already voided." }] });
    expect(result).toEqual({ status: "stopped", result: { status: "failed", operationId: "op-1", message: "Already voided." } });
    expect(calls.execute).toHaveLength(1);
  });

  test("结果未知不自动重试；用户点重试时复用同一个 operationId、不再确认", async () => {
    const { calls, result } = await press({ outcomes: [{ status: "unknown", message: "Network lost." }, { status: "ok" }] });
    expect(result).toMatchObject({ status: "stopped", result: { status: "unknown", operationId: "op-1", message: "Network lost." } });
    expect(calls.execute).toHaveLength(1);
    const retried = await (result as { result: { retry(): Promise<unknown> } }).result.retry();
    expect(retried).toEqual({ status: "ok", operationId: "op-1" });
    expect(calls.execute.map((c) => c.context.operationId)).toEqual(["op-1", "op-1"]);
    expect(calls.confirm).toHaveLength(1);
    expect(calls.ids).toBe(1);
  });

  test("execute 抛出按结果未知处理", async () => {
    const { result } = await press({ outcomes: [new Error("socket hang up")] });
    expect(result).toMatchObject({ status: "stopped", result: { status: "unknown", operationId: "op-1", message: "socket hang up" } });
  });
});

describe("内建动作", () => {
  const LINKS = `const [t, setT] = state("")
export default (
  <Card>
    <Button label="Ask" onPress={() => reply("Show last week")} />
    <Button label="Docs" onPress={() => openUrl("https://example.com/help?x=1")} />
    <Button label="Bad" onPress={() => openUrl("javascript:alert(1)")} />
  </Card>
)`;

  test("reply 放进草稿；openUrl 只开 https", async () => {
    const { ports, calls } = fakePorts();
    const rt = createCardRuntime(card(LINKS), D, ports, OPTIONS);
    await rt.start();
    const nodes = ready(rt.view);
    expect(await rt.dispatch(handler(find(nodes, "Button", "Ask"), "onPress"))).toEqual({ status: "done" });
    expect(await rt.dispatch(handler(find(nodes, "Button", "Docs"), "onPress"))).toEqual({ status: "done" });
    expect(await rt.dispatch(handler(find(nodes, "Button", "Bad"), "onPress"))).toEqual({ status: "stopped", result: { status: "rejected", message: "Only https links can be opened." } });
    expect(calls.drafts).toEqual(["Show last week"]);
    expect(calls.urls).toEqual(["https://example.com/help?x=1"]);
  });
});

test("编译器与运行时子路径按浏览器目标打包成功，产物不含 @echo-agent/core", async () => {
  const src = join(import.meta.dir, "..", "src");
  const built = await Bun.build({ entrypoints: [join(src, "compiler", "index.ts"), join(src, "runtime", "index.ts")], target: "browser" });
  expect(built.success, built.logs.map(String).join("\n")).toBe(true);
  expect(built.outputs).toHaveLength(2);
  for (const out of built.outputs) expect(await out.text()).not.toContain("@echo-agent/core");
});
