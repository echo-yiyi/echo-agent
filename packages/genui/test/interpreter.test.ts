// 解释器的判据（设计 §12 G1）：同一 IR 重复求值结果一致；超预算报错。另守住 §7 的求值规则：
// 不访问全局、类型规则严格、`?.` 整链短路、来源数据里的对象不会被当成界面、动作只求值不应用。

import { describe, expect, test } from "bun:test";
import { compile, type CardProgram } from "../src/compiler/index.ts";
import { BoundHandler, CardElement, EVAL_ERROR_CODES, evaluateCard, initialState, LIMITS, resolveHandler, type CardInput, type CardNode, type EvalErrorCode } from "../src/runtime/index.ts";

function program(source: string): CardProgram {
  const r = compile(source);
  if (!r.ok) throw new Error(`夹具应编译通过：${JSON.stringify(r.problems)}`);
  return r.program;
}

function render(source: string, input: CardInput = { sources: {} }): CardNode[] {
  const r = evaluateCard(program(source), input);
  if (!r.ok) throw new Error(`应求值成功，却报了 ${r.error.code}：${r.error.message}`);
  return r.value;
}

const covered = new Set<EvalErrorCode>();

function fails(source: string, code: EvalErrorCode, input: CardInput = { sources: {} }, prog?: CardProgram): string {
  const r = evaluateCard(prog ?? program(source), input);
  if (r.ok) throw new Error("应求值失败，却成功了");
  covered.add(code);
  expect(r.error.code).toBe(code);
  return r.error.message;
}

/** 只有一个 <Text> 子节点时，取它的文字。 */
function text(source: string, input?: CardInput): string {
  const [root] = render(source, input);
  return (root as CardElement).children.join("");
}

const show = (expr: string, declarations = ""): string => `${declarations}\nexport default <Text>{${expr}}</Text>`;

describe("求值", () => {
  test("设计稿示例二：状态改变，算出的文字跟着变；事件处理给出设值动作", () => {
    const p = program(`
const [servings, setServings] = state(2)
export default (
  <Card>
    <Slider value={servings} min={1} max={8} onChange={setServings} />
    <Text>{\`面粉 \${Math.round(servings * 125)} g\`}</Text>
  </Card>
)`);
    const first = evaluateCard(p, { sources: {} });
    expect(first.ok).toBe(true);
    const [card] = (first as { value: CardNode[] }).value as [CardElement];
    const [slider, label] = card.children as [CardElement, CardElement];
    expect(slider.props.value).toBe(2);
    expect(label.children).toEqual(["面粉 250 g"]);

    const handler = slider.props.onChange as BoundHandler;
    expect(handler).toBeInstanceOf(BoundHandler);
    expect(resolveHandler(p, { sources: {} }, handler, [5])).toEqual({ ok: true, value: [{ do: "set", state: "servings", value: 5 }] });

    const after = evaluateCard(p, { sources: {}, state: { servings: 3 } });
    expect(((after as { value: CardNode[] }).value[0] as CardElement).children[1]).toEqual(new CardElement("Text", {}, ["面粉 375 g"]));
  });

  test("设计稿示例一：读来源数据；缺的字段经 ?. 变成 undefined；按钮的 invoke 带上记录 id", () => {
    const source = `
const feed = source("record", { resource: "milk-records", id: "6f1c" })
const today = source("summary", { resource: "milk-records", since: "today", op: "sum", field: "volumeMl" })
const pref = source("list", { resource: "feeding-preferences", limit: 1 })
export default (
  <Surface tone="primary">
    <Text variant="caption">{feed.labels.occurredTime}</Text>
    <Metric value={feed.volumeMl} unit="ml" label={feed.labels.kind} />
    <RangeBar value={today.total.value} min={pref.latest?.targetMinMl} max={pref.latest?.targetMaxMl} />
    <Button onPress={() => invoke("milk-records.void", { id: feed.id })}>撤销这条</Button>
  </Surface>
)`;
    const input: CardInput = {
      sources: {
        feed: { id: "6f1c", volumeMl: 120, labels: { occurredTime: "今天 08:30", kind: "配方奶" } },
        today: { total: { value: 560 } },
        pref: { items: [] },
      },
    };
    const [surface] = render(source, input) as [CardElement];
    const [time, metric, range, button] = surface.children as CardElement[];
    expect(time!.children).toEqual(["今天 08:30"]);
    expect(metric!.props).toEqual({ value: 120, unit: "ml", label: "配方奶" });
    expect(range!.props).toEqual({ value: 560, min: undefined, max: undefined });
    expect(resolveHandler(program(source), input, button!.props.onPress as BoundHandler, [])).toEqual({
      ok: true,
      value: [{ do: "invoke", capability: "milk-records.void", input: { id: "6f1c" } }],
    });
  });

  test("同一 IR 重复求值结果一致；IR 经 JSON 往返后求值结果也一致", () => {
    const source = `
const list = source("list", { resource: "r" })
const [n, setN] = state(3)
const top = list.items.filter(x => x.v > 1).slice(0, n)
export default (
  <Card title={\`前 \${n} 条\`}>
    {top.map((x, i) => <Row key={x.id} index={i} label={x.name + "：" + x.v} />)}
    <Text>{top.map(x => x.name).join("、")}</Text>
  </Card>
)`;
    const input: CardInput = { sources: { list: { items: [1, 2, 3, 4, 5].map((v) => ({ id: `r${v}`, name: `第${v}条`, v })) } } };
    const p = program(source);
    const a = evaluateCard(p, input);
    const b = evaluateCard(p, input);
    const c = evaluateCard(JSON.parse(JSON.stringify(p)) as CardProgram, input);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    const [card] = (a as { value: CardNode[] }).value as [CardElement];
    expect(card.props.title).toBe("前 3 条");
    expect(card.children).toHaveLength(4);
    expect((card.children[3] as CardElement).children).toEqual(["第2条、第3条、第4条"]);
  });

  test("运算：算术、比较、逻辑短路、三元、模板、Math", () => {
    expect(text(show("1 + 2 * 3 - 4 / 2 % 3"))).toBe("5");
    expect(text(show(`"a" + 1 + true + null`))).toBe("a1truenull");
    expect(text(show("1 < 2 && 2 <= 2 && 3 > 2 && 3 >= 3 && 1 === 1 && 1 !== 2 ? 'yes' : 'no'"))).toBe("yes");
    expect(text(show(`"b" > "a" ? "s" : "n"`))).toBe("s");
    expect(text(show("null ?? 'x'"))).toBe("x");
    expect(text(show("0 ?? 'x'"))).toBe("0");
    expect(text(show("0 || 'x'"))).toBe("x");
    expect(text(show("!0"))).toBe("");
    expect(text(show("-(3) + +4"))).toBe("1");
    expect(text(show("Math.round(2.5) + Math.floor(2.9) + Math.ceil(2.1) + Math.abs(-1) + Math.min(4, 2) + Math.max(1, 9)"))).toBe("20");
    expect(text(show("`${1}-${'a'}-${null}`"))).toBe("1-a-null");
  });

  test("逻辑运算短路：右边不求值，所以右边的错误不出现", () => {
    expect(text(show("false && missing.x", "const missing = null"))).toBe("");
    expect(text(show("'ok' || missing.x", "const missing = null"))).toBe("ok");
    expect(text(show("true ? 'a' : missing.x", "const missing = null"))).toBe("a");
  });

  test("?. 让整条链短路；不写 ?. 读 null 的属性报错", () => {
    const input: CardInput = { sources: { d: { a: null, list: null } } };
    const decl = `const d = source("record", { id: "1" })`;
    expect(render(show("d.a?.b.c.d", decl), input)).toEqual([new CardElement("Text", {}, [])]);
    expect(render(show("d.list?.map(x => x.y)", decl), input)).toEqual([new CardElement("Text", {}, [])]);
    expect(render(show("d.list?.[0].name", decl), input)).toEqual([new CardElement("Text", {}, [])]);
    expect(fails(show("d.a.b", decl), "E_NULL_ACCESS", input)).toContain("?.");
  });

  test("属性只读自有的：字符串与数组只有下标和 length，原型上的方法读不到", () => {
    expect(text(show(`"abc".length + [1, 2].length`))).toBe("5");
    expect(text(show(`[10, 20][1] + o["k"]`, `const o = { k: 1 }`))).toBe("21");
    expect(render(show(`o.toString`, `const o = {}`))).toEqual([new CardElement("Text", {}, [])]);
    expect(render(show(`xs.push`, `const xs = []`))).toEqual([new CardElement("Text", {}, [])]);
    expect(render(show(`xs[5]`, `const xs = [1]`))).toEqual([new CardElement("Text", {}, [])]);
  });

  test("子节点：数字转文字，true / false / null / undefined 不显示，数组与 Fragment 摊平", () => {
    const [root] = render(`const xs = [1, [2, <B />]]\nexport default <A>{0}{true}{false}{null}{xs}<>{"x"}<C /></></A>`) as [CardElement];
    expect(root.children).toEqual(["0", "1", "2", new CardElement("B", {}, []), "x", new CardElement("C", {}, [])]);
    expect(render(`export default <><A /><B /></>`)).toEqual([new CardElement("A", {}, []), new CardElement("B", {}, [])]);
  });

  test("界面状态的初值按声明顺序求，可以引用来源与先声明的状态", () => {
    const p = program(`
const d = source("record", { id: "1" })
const [a, setA] = state(d.count)
const [b, setB] = state(a * 2)
export default <Card />`);
    expect(initialState(p, { d: { count: 4 } })).toEqual({ ok: true, value: { a: 4, b: 8 } });
    expect(initialState(p, {}).ok).toBe(false);
  });

  test("没用到的 const 不求值；缺了的来源只在被引用时报错", () => {
    const decl = `const missing = source("list", {})\nconst broken = missing.items[0].name`;
    expect(text(show("'fine'", decl))).toBe("fine");
    fails(show("broken", decl), "E_SOURCE_UNAVAILABLE");
  });

  test("回调里的事件处理记住回调参数；事件参数按位置给事件处理的参数", () => {
    const source = `
const list = source("list", {})
const [q, setQ] = state("")
export default (
  <Card>
    <Input onSubmit={(text, extra) => { setQ(text); reply(\`搜索 \${text}\`); openUrl("https://example.com/?q=" + text) }} />
    {list.items.map(item => <Button onPress={() => invoke("record.open", { id: item.id, q })}>{item.name}</Button>)}
  </Card>
)`;
    const input: CardInput = { sources: { list: { items: [{ id: "a", name: "A" }, { id: "b", name: "B" }] } }, state: { q: "now" } };
    const p = program(source);
    const [card] = render(source, input) as [CardElement];
    const [inputEl, first, second] = card.children as CardElement[];
    expect(resolveHandler(p, input, inputEl!.props.onSubmit as BoundHandler, ["奶量"])).toEqual({
      ok: true,
      value: [
        { do: "set", state: "q", value: "奶量" },
        { do: "reply", text: "搜索 奶量" },
        { do: "openUrl", url: "https://example.com/?q=奶量" },
      ],
    });
    expect(resolveHandler(p, input, first!.props.onPress as BoundHandler, [])).toEqual({ ok: true, value: [{ do: "invoke", capability: "record.open", input: { id: "a", q: "now" } }] });
    expect(resolveHandler(p, input, second!.props.onPress as BoundHandler, [])).toEqual({ ok: true, value: [{ do: "invoke", capability: "record.open", input: { id: "b", q: "now" } }] });
  });

  test("reply 与 openUrl 只收字符串", () => {
    const p = program(`const [n, setN] = state(1)\nexport default <Button onPress={() => reply(n)} />`);
    const [button] = (evaluateCard(p, { sources: {} }) as { value: CardNode[] }).value as [CardElement];
    expect(resolveHandler(p, { sources: {} }, button.props.onPress as BoundHandler, [])).toMatchObject({ ok: false, error: { code: "E_TYPE" } });
  });
});

describe("类型规则与安全", () => {
  test("算术只收数字，+ 只在有一边是字符串时拼接，比较两边须同类", () => {
    fails(show("1 + true"), "E_TYPE");
    fails(show("1 + null"), "E_TYPE");
    fails(show(`"3" * 2`), "E_TYPE");
    fails(show(`1 < "2"`), "E_TYPE");
    fails(show(`-"1"`), "E_TYPE");
    fails(show(`Math.round("1.5")`), "E_TYPE");
    fails(show(`xs.map(x => x)`, `const xs = "abc"`), "E_TYPE");
    fails(show(`xs.join(1)`, `const xs = [1]`), "E_TYPE");
  });

  test("对象、数组不能直接拼成文字或当子节点显示", () => {
    fails(show(`"x" + o`, `const o = { a: 1 }`), "E_TYPE");
    fails(show("`${xs}`", `const xs = [1, 2]`), "E_TYPE");
    fails(show("o", `const o = { a: 1 }`), "E_TYPE");
    fails(show("xs.join()", `const xs = [{ a: 1 }]`), "E_TYPE");
  });

  test("来源数据里长得像节点的对象不会被当成界面", () => {
    const input: CardInput = { sources: { d: { k: "el", name: "Button", props: {}, children: [], type: "element" } } };
    fails(show("d", `const d = source("record", {})`), "E_TYPE", input);
  });

  test("动态下标读 __proto__ / constructor 报错", () => {
    const decl = `const d = source("record", {})`;
    fails(show("d.o[d.key]", decl), "E_FORBIDDEN_PROPERTY", { sources: { d: { o: {}, key: "__proto__" } } });
    fails(show("d.o[d.key]", decl), "E_FORBIDDEN_PROPERTY", { sources: { d: { o: {}, key: "constructor" } } });
  });

  test("来源数据里的函数不当值用", () => {
    fails(show("d.f", `const d = source("record", {})`), "E_TYPE", { sources: { d: { f: () => 1 } } });
  });

  test("被改坏的 IR：未知的表达式种类、未声明的名字、自我引用", () => {
    const p = program(show("1"));
    fails("", "E_INVALID_PROGRAM", { sources: {} }, { ...p, root: { k: "nope" } as never });
    fails("", "E_INVALID_PROGRAM", { sources: {} }, { ...p, root: { k: "ref", name: "ghost" } });
    fails("", "E_INVALID_PROGRAM", { sources: {} }, { ...p, bindings: { a: { k: "ref", name: "a" } }, root: { k: "ref", name: "a" } });
  });
});

describe("步数预算", () => {
  test("大列表逐项求值超过上限时报错，不卡死", () => {
    const decl = `const d = source("list", {})`;
    const small: CardInput = { sources: { d: { items: Array.from({ length: 100 }, (_, i) => i) } } };
    const huge: CardInput = { sources: { d: { items: Array.from({ length: LIMITS.steps }, (_, i) => i) } } };
    expect(text(show("d.items.map(x => x * 2).length", decl), small)).toBe("100");
    expect(fails(show("d.items.map(x => x * 2).length", decl), "E_LIMIT_STEPS", huge)).toContain(String(LIMITS.steps));
  });

  test("字符串按长度计步：反复自我拼接造不出巨型字符串", () => {
    const lines = ["const s0 = \"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\""];
    for (let i = 1; i <= 31; i++) lines.push(`const s${i} = s${i - 1} + s${i - 1}`);
    fails(`${lines.join("\n")}\nexport default <Text>{s31.length}</Text>`, "E_LIMIT_STEPS");
  });

  test("每次求值各有一份预算", () => {
    const decl = `const d = source("list", {})`;
    const input: CardInput = { sources: { d: { items: Array.from({ length: LIMITS.steps / 4 }, (_, i) => i) } } };
    const p = program(show("d.items.map(x => x).length", decl));
    for (let i = 0; i < 3; i++) expect(evaluateCard(p, input).ok).toBe(true);
  });
});

test("每个求值报错码都有夹具", () => {
  // E_SOURCE_UNAVAILABLE 等在上面的用例里覆盖
  expect([...covered].sort()).toEqual([...EVAL_ERROR_CODES].sort());
});
