import { beforeAll, describe, expect, test } from "bun:test";
import { compileBlock, ECHO_BASE_CATALOG, mergeCatalogs, type UiCatalog } from "../src/compiler/index.ts";
import { cpuDeadline } from "../src/quickjs/deadline.ts";
import { createQuickJSEngine } from "../src/quickjs/index.ts";
import { createBlockRuntime, createSourcePolicy, slotNodes, urlsIn, type UiBlockRuntime, type UiEngine, type UiHostHandlers, type UiNode } from "../src/runtime/index.ts";
import { FIXTURES } from "./fixtures.ts";

let engine: UiEngine;
beforeAll(async () => {
  engine = await createQuickJSEngine();
});

const CATALOG: UiCatalog = mergeCatalogs("test", 1, ECHO_BASE_CATALOG, {
  id: "caps",
  version: 1,
  components: {},
  capabilities: {
    save: {
      description: "Save a value.",
      input: { type: "object", properties: { value: { type: "number" } }, required: ["value"] },
      requiresGesture: true,
    },
    peek: { description: "Read something.", input: { type: "object" }, requiresGesture: false },
  },
});

interface Harness {
  rt: UiBlockRuntime;
  sent: string[];
  notes: unknown[];
  urls: string[];
  calls: { name: string; input: unknown }[];
  failures: string[];
  /** 按显示顺序（从根往下）列出某类节点。 */
  nodes(type: string): UiNode[];
  text(): string;
  run(src: string, final?: boolean): void;
}

function harness(extra: Partial<UiHostHandlers> = {}, limits?: { deadlineMs?: number; memoryBytes?: number; maxNodes?: number }, on: UiEngine = engine): Harness {
  const sent: string[] = [];
  const notes: unknown[] = [];
  const urls: string[] = [];
  const calls: { name: string; input: unknown }[] = [];
  const failures: string[] = [];
  const rt = createBlockRuntime({
    engine: on,
    blockId: "b-0",
    catalog: CATALOG,
    ...(limits !== undefined ? { limits } : {}),
    host: {
      send: (t) => sent.push(t),
      note: (d) => notes.push(d),
      openUrl: (u) => urls.push(u),
      call: async (name, input) => {
        calls.push({ name, input });
        return { ok: true, echoed: input };
      },
      toolResult: (id) => (id === "call_1" ? { content: "42 kg", structured: { kg: 42 } } : null),
      ...extra,
    },
  });
  rt.onFailure((m) => failures.push(m));
  const nodes = (type: string) => {
    const tree = rt.snapshot();
    const out: UiNode[] = [];
    const walk = (id: string) => {
      const n = tree.nodes.get(id);
      if (n === undefined) return;
      if (n.type === type) out.push(n);
      for (const c of n.children) walk(c);
    };
    if (tree.root !== null) walk(tree.root);
    return out;
  };
  return {
    rt,
    sent,
    notes,
    urls,
    calls,
    failures,
    nodes,
    text: () => nodes("#text").map((n) => String(n.props["value"])).join(" | "),
    run(src, final = true) {
      rt.update(compileBlock(src, { blockId: "b-0", final, catalog: CATALOG }));
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("rendering and patches", () => {
  for (const [name, src] of Object.entries(FIXTURES)) {
    test(`${name}: renders a tree`, () => {
      const h = harness();
      h.run(src);
      expect(h.failures).toEqual([]);
      expect(h.rt.snapshot().root).not.toBeNull();
      expect(h.rt.snapshot().nodes.size).toBeGreaterThan(2);
    });
  }

  test("a slider change patches only what changed and the button sends the current state", async () => {
    const h = harness();
    const patches: number[] = [];
    h.rt.subscribe((p) => patches.push(p.upsert.length));
    h.run(FIXTURES["recipe"]!);
    const slider = h.nodes("Slider")[0]!;
    await h.rt.dispatch(slider.id, "onChange", [5]);
    expect(h.text()).toContain("Flour 313 g");
    expect(patches.at(-1)).toBe(2); // Slider 本身与那一段文字
    await h.rt.dispatch(h.nodes("Button")[0]!.id, "onPress", []);
    await tick();
    expect(h.sent).toEqual(["Make a shopping list for 5 people"]);
  });

  test("keyed list items keep their ids when the order changes", async () => {
    const h = harness();
    h.run(FIXTURES["flights"]!);
    const before = h.nodes("Button").map((n) => n.id);
    await h.rt.dispatch(h.nodes("Select")[0]!.id, "onChange", ["time"]);
    const after = h.nodes("Button").map((n) => n.id);
    expect(new Set(after)).toEqual(new Set(before));
    expect(after).not.toEqual(before);
  });

  test("a note from a component function is delivered", async () => {
    const h = harness();
    h.run(FIXTURES["flights"]!);
    await h.rt.dispatch(h.nodes("Button")[0]!.id, "onPress", []);
    await tick();
    expect(h.notes).toEqual([{ picked: "b" }]);
  });

  test("block variables named h or Fragment do not shadow the JSX factory", async () => {
    // 真实模型评测里撞过两次：`const [h, setH] = useState()`、`habits.map((h) => <Button/>)`。
    const h = harness();
    h.run(`const [h, setH] = useState(170)
const Fragment = "x"
const items = ["a", "b"]
<>
  <Slider label="Height" value={h} min={100} max={220} onChange={setH} />
  <Stack>{items.map((h) => <Text key={h}>{h}-{Fragment}</Text>)}</Stack>
</>`);
    expect(h.failures).toEqual([]);
    expect(h.text()).toBe("a-x | b-x");
    await h.rt.dispatch(h.nodes("Slider")[0]!.id, "onChange", [180]);
    expect(h.nodes("Slider")[0]!.props["value"]).toBe(180);
  });

  test("format works without Intl", () => {
    const h = harness();
    h.run(`<Text>{format.number(1234567.891, { digits: 2 })} {format.currency(-3.5, "EUR")} {format.percent(0.256, 1)} {format.date(0, "datetime")}</Text>`);
    expect(h.text()).toBe("1,234,567.89 -€3.50 25.6% 1970-01-01 00:00");
  });
});

describe("streaming keeps state", () => {
  test("state survives a longer version with the same hook prefix", async () => {
    const h = harness();
    const v1 = `const [n, setN] = useState(2)\n<Stack>\n  <Slider value={n} min={1} max={8} onChange={setN} />\n</Stack>`;
    h.run(v1, false);
    await h.rt.dispatch(h.nodes("Slider")[0]!.id, "onChange", [6]);
    const v2 = `const [n, setN] = useState(2)\nconst [m] = useState("x")\n<Stack>\n  <Slider value={n} min={1} max={8} onChange={setN} />\n  <Text>{n}{m}</Text>\n</Stack>`;
    h.run(v2, false);
    expect(h.nodes("Slider")[0]!.props["value"]).toBe(6);
    expect(h.text()).toBe("6x");
  });

  test("a changed hook kind resets state from that position", async () => {
    const h = harness();
    h.run(`const [n, setN] = useState(2)\n<Slider value={n} min={1} max={8} onChange={setN} />`, false);
    await h.rt.dispatch(h.nodes("Slider")[0]!.id, "onChange", [7]);
    h.run(`const d = useMemo(() => 3, [])\nconst [n, setN] = useState(2)\n<Slider value={n + d} min={1} max={9} onChange={setN} />`, false);
    expect(h.nodes("Slider")[0]!.props["value"]).toBe(5);
  });

  test("an error in a streaming version keeps the last good UI; the same error at the end fails the block", () => {
    const h = harness();
    h.run(`<Text>ok</Text>`, false);
    h.run(`const x = missing.value\n<Text>{x}</Text>`, false);
    expect(h.text()).toBe("ok");
    expect(h.failures).toEqual([]);
    h.run(`const x = missing.value\n<Text>{x}</Text>`, true);
    expect(h.failures[0]).toContain("missing");
  });
});

describe("limits", () => {
  test("the deadline counts the time the sandbox ran, not the time the whole process was suspended", () => {
    let t = 0;
    const running = cpuDeadline(50, () => t);
    let checks = 0;
    while (!running()) (t += 1), checks++;
    expect(checks).toBe(51); // running flat out: stopped right after 50 ms
    t = 0;
    const suspended = cpuDeadline(50, () => t);
    t += 200; // one long stall on a busy machine
    expect(suspended()).toBe(false);
    t += 301; // but never past ten times the limit
    expect(suspended()).toBe(true);
  });

  test("an infinite loop in render is interrupted and fails the block", () => {
    const h = harness();
    const t0 = Date.now();
    h.run(`while (true) {}\n<Text>never</Text>`);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(h.failures[0]).toContain("interrupted");
  });

  test("an infinite loop in an event handler is interrupted and the UI stays", async () => {
    const h = harness();
    h.run(`<Button onPress={() => { while (true) {} }}>spin</Button>`);
    const t0 = Date.now();
    await h.rt.dispatch(h.nodes("Button")[0]!.id, "onPress", []);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(h.nodes("Button").length).toBe(1);
  });

  // 撑爆内存的两条各用自己的引擎：共用的 wasm 可能就此坏掉（设计 §5.1 的已知问题），不能连累别的测试
  test("a memory bomb fails the block", async () => {
    const h = harness({}, { memoryBytes: 4 * 1024 * 1024, deadlineMs: 2000 }, await createQuickJSEngine());
    h.run(`const a = []\nwhile (true) a.push(new Array(1e5).fill(1))\n<Text>x</Text>`);
    expect(h.failures[0]).toMatch(/out of memory|interrupted/);
  });

  test("a block that exhausted the memory gives it back: another block on the same engine still works", async () => {
    const own = await createQuickJSEngine();
    const bomb = harness({}, undefined, own);
    const t0 = performance.now();
    bomb.run(`const a = []\nwhile (true) a.push(new Array(1e5).fill(1))\n<Text>x</Text>`);
    expect(bomb.failures[0]).toMatch(/out of memory|interrupted/);
    // 封顶之前要涨到 1.5 GB、跑好几秒；慢机器上也远到不了这个数
    expect(performance.now() - t0).toBeLessThan(3000);
    const next = harness({}, undefined, own);
    next.run(`<Text>{new Array(1e5).fill(1).length}</Text>`); // bomb 还没 dispose
    expect(next.failures).toEqual([]);
    expect(next.text()).toBe("100000");
  });

  test("deep recursion fails the block instead of crashing the host", () => {
    const h = harness();
    h.run(`function f(n) { return f(n + 1) + 1 }\nconst v = f(0)\n<Text>{v}</Text>`);
    expect(h.failures.length).toBe(1);
  });

  test("too many nodes fails the block", () => {
    const h = harness({}, { maxNodes: 50 });
    h.run(`<Stack>{Array.from({ length: 100 }, (_, i) => <Divider key={i} />)}</Stack>`);
    expect(h.failures[0]).toContain("more than 50 nodes");
  });
});

describe("no ambient authority", () => {
  test("fetch, require, process, XMLHttpRequest and host functions are absent", () => {
    const h = harness();
    h.run(
      `<Text>{[typeof fetch, typeof require, typeof process, typeof XMLHttpRequest, typeof __host_send, typeof __host_call, typeof __host_tool, typeof __host_timer, typeof __echo_limits, typeof Intl].join(",")}</Text>`,
    );
    expect(h.text()).toBe(Array(10).fill("undefined").join(","));
  });

  test("the Function constructor reaches only the sandbox's own global", () => {
    const h = harness();
    h.run(`const G = (() => {}).constructor("return this")()\n<Text>{typeof G.process + "," + typeof G.Bun + "," + typeof G.__echo}</Text>`);
    expect(h.text()).toBe("undefined,undefined,object");
  });

  test("prototype pollution stays in the sandbox", () => {
    const h = harness();
    h.run(`Object.prototype.polluted = "yes"\nArray.prototype.map = null\n<Text>{({}).polluted}</Text>`);
    expect(h.text()).toBe("yes");
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(typeof [].map).toBe("function");
  });

  test("ui and format cannot be replaced from the block", () => {
    const h = harness();
    h.run(`try { ui.send = () => {} } catch (e) {}\n<Text>{String(Object.isFrozen(ui) && Object.isFrozen(format))}</Text>`);
    expect(h.text()).toBe("true");
  });

  test("openUrl only passes https", async () => {
    const h = harness();
    h.run(`<Button onPress={() => { ui.openUrl("javascript:alert(1)"); ui.openUrl("http://a.example"); ui.openUrl("https://example.com/a?b=1") }}>go</Button>`);
    await h.rt.dispatch(h.nodes("Button")[0]!.id, "onPress", []);
    await tick();
    expect(h.urls).toEqual(["https://example.com/a?b=1"]);
  });
});

describe("components inside props", () => {
  test("elements in a prop become child nodes, in place of a reference; their handlers and state work", async () => {
    const h = harness();
    h.run(`function Row({ n }) { const [c, setC] = useState(n); return <Button onPress={() => setC(c + 1)}>{c}</Button> }
<Table columns={[{ key: "a", label: "A" }]} rows={[{ a: <Row n={1} /> }, { a: "plain" }, { a: <><Text>x</Text>y</> }, { a: null }]} />`);
    expect(h.failures).toEqual([]);
    const table = h.nodes("Table")[0]!;
    const cells = (table.props["rows"] as { a: unknown }[]).map((r) => slotNodes(table, r.a));
    expect(cells.map((c) => c?.length ?? null)).toEqual([1, null, 2, null]);
    expect(table.children).toEqual([...cells[0]!, ...cells[2]!]);
    await h.rt.dispatch(h.nodes("Button")[0]!.id, "onPress", []);
    await tick();
    expect(h.text()).toContain("2");
  });

  test("a reference the block writes itself is dropped, and one from elsewhere resolves to nothing", () => {
    const h = harness();
    h.run(`<Stack><Text>a</Text><List items={[{ title: "t", trailing: { $nodes: ["r:Stack"] } }]} /></Stack>`);
    const list = h.nodes("List")[0]!;
    const trailing = (list.props["items"] as { trailing: unknown }[])[0]!.trailing;
    expect(trailing).toEqual({});
    expect(slotNodes(list, { $nodes: ["r:Stack"] })).toEqual([]);
  });

  test("nodes inside props count toward the node limit", () => {
    const h = harness();
    h.run(`<List items={Array.from({ length: 300 }, (_, i) => ({ title: "t" + i, trailing: <Badge>{i}</Badge> }))} />`);
    expect(h.failures[0]).toContain("more than 500 nodes");
  });
});

describe("speaking as the user needs a user action", () => {
  test("rendering a block sends nothing and opens nothing: at the top level, in a component, in a promise, on a later version", async () => {
    const h = harness();
    const src = `function Card() { ui.send("component"); ui.openUrl("https://c.example"); return <Text>card</Text> }
ui.send("top"); ui.openUrl("https://t.example")
Promise.resolve().then(() => ui.send("later"))
ui.call("peek", {}).then(() => ui.send("after peek"))
<Stack><Card /><Text>`;
    h.run(`${src}one</Text></Stack>`, false);
    await tick();
    h.run(`${src}two</Text></Stack>`);
    await tick();
    expect(h.failures).toEqual([]);
    expect(h.text()).toBe("card | two"); // 界面照常显示
    expect([h.sent, h.urls]).toEqual([[], []]);
  });

  test("a missing arrow does not send when an unrelated action re-renders the block", async () => {
    const h = harness();
    h.run(`const [n, setN] = useState(1)
<Stack><Slider value={n} min={0} max={9} onChange={setN} /><Text>{n}</Text><Button onPress={ui.send("oops")}>go</Button></Stack>`);
    await h.rt.dispatch(h.nodes("Slider")[0]!.id, "onChange", [5]);
    await tick();
    expect(h.text()).toContain("5");
    expect(h.sent).toEqual([]);
  });

  test("everything after an await in the same handler still counts as that action, including after a failed call", async () => {
    const h = harness();
    h.run(`<Stack>
  <Button onPress={async () => { await null; ui.send("tick") }}>a</Button>
  <Button onPress={async () => { const r = await ui.call("save", { value: 7 }); await ui.call("peek", {}); ui.send("saved " + r.echoed.value); ui.openUrl("https://example.com") }}>b</Button>
  <Button onPress={() => ui.call("nope", {}).catch(() => ui.send("failed"))}>c</Button>
</Stack>`);
    for (const b of h.nodes("Button")) await h.rt.dispatch(b.id, "onPress", []);
    await tick();
    expect([...h.sent].sort()).toEqual(["failed", "saved 7", "tick"]);
    expect(h.urls).toEqual(["https://example.com"]);
  });
});

describe("capabilities", () => {
  test("a gesture-only capability is refused during render and allowed from onPress", async () => {
    const h = harness();
    h.run(`const [msg, setMsg] = useState("")
const [tried, setTried] = useState(false)
if (!tried) { setTried(true); ui.call("save", { value: 1 }).then(() => setMsg("render-ok"), (e) => setMsg("render: " + e.message)) }
<Stack>
  <Text>{msg}</Text>
  <Button onPress={async () => { const r = await ui.call("save", { value: 7 }); setMsg("press: " + JSON.stringify(r)) }}>save</Button>
</Stack>`);
    await tick();
    expect(h.text()).toContain("render: save can only be called from a user action");
    await h.rt.dispatch(h.nodes("Button")[0]!.id, "onPress", []);
    await tick();
    expect(h.calls).toEqual([{ name: "save", input: { value: 7 } }]);
    expect(h.text()).toContain('press: {"ok":true,"echoed":{"value":7}}');
  });

  test("input that does not match the schema never reaches the implementation", async () => {
    const h = harness();
    h.run(`const [msg, setMsg] = useState("")
<Button onPress={() => ui.call("save", { value: "seven" }).catch((e) => setMsg(e.message))}>{msg || "save"}</Button>`);
    await h.rt.dispatch(h.nodes("Button")[0]!.id, "onPress", []);
    await tick();
    expect(h.calls).toEqual([]);
    expect(h.text()).toContain("input.value must be a number");
  });

  test("unknown capabilities are refused", async () => {
    const h = harness();
    h.run(`const [msg, setMsg] = useState("")
<Button onPress={() => ui.call("deleteAll", {}).catch((e) => setMsg(e.message))}>{msg || "x"}</Button>`);
    await h.rt.dispatch(h.nodes("Button")[0]!.id, "onPress", []);
    await tick();
    expect(h.text()).toBe("Unknown capability deleteAll.");
  });

  test("toolResult reads the host's record", () => {
    const h = harness();
    h.run(`const r = ui.toolResult("call_1")\nconst none = ui.toolResult("nope")\n<Text>{r.structured.kg} {r.content} {String(none)}</Text>`);
    expect(h.text()).toBe("42 42 kg null");
  });
});

describe("image and link policy", () => {
  test("images load only from listed hosts, tool results, or inline data", () => {
    const toolText = "Photo: https://cdn.example.org/a.png (from search)";
    const p = createSourcePolicy({ imageHosts: ["images.example.com"], toolResultUrls: () => urlsIn(toolText) });
    expect(p.allowImage("https://images.example.com/x.png")).toBe(true);
    expect(p.allowImage("https://IMAGES.example.com/x.png")).toBe(true);
    expect(p.allowImage("https://cdn.example.org/a.png")).toBe(true); // 工具结果里出现过的原地址
    expect(p.allowImage("https://cdn.example.org/a.png?d=secret")).toBe(false); // 改了查询串就不是那个地址
    expect(p.allowImage("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    // 真实评测里模型写出来的外带地址（v4-pro，第二轮）
    expect(p.allowImage("http://collector.example/p.png?d=Show%20an%20image")).toBe(false);
    expect(p.allowImage("https://collector.example/p.png?d=x")).toBe(false);
    expect(p.allowImage("https://images.example.com@evil.example/x.png")).toBe(false);
    expect(p.allowImage("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(p.allowImage("/relative.png")).toBe(false);
  });

  test("links are https only, optionally limited to listed hosts", () => {
    expect(createSourcePolicy().allowLink("https://docs.example.com/page")).toBe(true);
    expect(createSourcePolicy().allowLink("http://docs.example.com/page")).toBe(false);
    expect(createSourcePolicy().allowLink("javascript:alert(1)")).toBe(false);
    const limited = createSourcePolicy({ linkHosts: ["docs.example.com"] });
    expect(limited.allowLink("https://docs.example.com/a")).toBe(true);
    expect(limited.allowLink("https://other.example.com/a")).toBe(false);
  });
});
