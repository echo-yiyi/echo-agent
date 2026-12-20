// 编译器的判据（设计 docs/design/generative-ui.md §12 G1、G2）：§2.1 每类写法都有通过夹具，§2.2 每种写法
// 都有拒绝夹具且报错码固定，超预算报错；给了产品声明时按 §3、§5、§6.1 查组件、属性、出处、来源种类与能力。
// 报错码是契约；报错文字给模型看，只断言关键词。

import { describe, expect, test } from "bun:test";
import { compile, LIMITS, PROBLEM_CODES, type CardProgram, type Expr, type Problem, type ProblemCode } from "../src/compiler/index.ts";
import { checkDeclarations, validateValue, type CardDeclarations } from "../src/declarations.ts";

function ok(source: string, declarations?: CardDeclarations): CardProgram {
  const r = compile(source, declarations);
  if (!r.ok) throw new Error(`应编译通过，却报了：${JSON.stringify(r.problems, null, 2)}`);
  return r.program;
}

function problems(source: string, declarations?: CardDeclarations): readonly Problem[] {
  const r = compile(source, declarations);
  if (r.ok) throw new Error("应编译失败，却通过了");
  return r.problems;
}

/** 拒绝夹具出现过的报错码：最后核对每个码都有夹具。 */
const covered = new Set<ProblemCode>();

function rejects(source: string, code: ProblemCode, declarations?: CardDeclarations): Problem {
  const all = problems(source, declarations);
  covered.add(code);
  expect(all.map((p) => p.code)).toContain(code);
  return all.find((p) => p.code === code)!;
}

const card = (body: string, declarations = ""): string => `${declarations}\nexport default (<Card>${body}</Card>)`;

describe("§2.1 允许的写法", () => {
  test("顶层：source、state 解构、纯表达式三种 const，最后是 export default", () => {
    const p = ok(`
      const feed = source("record", { resource: "milk-records", id: "6f1c" })
      const [servings, setServings] = state(2)
      const total = servings * 125
      export default (<Card><Text>{total}</Text></Card>)
    `);
    expect(p.format).toBe("echo-genui");
    expect(p.version).toBe(1);
    expect(p.sources).toEqual({ feed: { kind: "record", params: { resource: "milk-records", id: "6f1c" } } });
    expect(p.state).toEqual({ servings: { setter: "setServings", initial: { k: "lit", v: 2 } } });
    expect(p.bindings.total).toEqual({ k: "bin", op: "*", left: { k: "ref", name: "servings" }, right: { k: "lit", v: 125 } });
    expect(p.root).toMatchObject({ k: "el", name: "Card" });
  });

  test("source 参数：嵌套对象、数组、负数、无插值模板都算字面量", () => {
    const p = ok(`const s = source("list", { a: [1, -2, true, null], b: { c: \`x\` }, "quoted-key": 0.5 })\nexport default <Card />`);
    expect(p.sources.s!.params).toEqual({ a: [1, -2, true, null], b: { c: "x" }, "quoted-key": 0.5 });
  });

  test("分号、注释、export default 不带括号都行", () => {
    ok(`// 头注释\nconst a = 1; /* 块注释 */ const b = a + 1;\nexport default <Card>{b}</Card>;`);
  });

  test("JSX：属性取字面量或表达式，布尔属性，子节点取文本、表达式、组件，Fragment", () => {
    const p = ok(`
      const n = 3
      export default (
        <>
          <Card tone="primary" count={n} wide>
            你好 {n} 个
            <Text variant='caption'>说明</Text>
          </Card>
          <Divider />
        </>
      )
    `);
    expect(p.root.k).toBe("frag");
    const root = p.root as Extract<Expr, { k: "frag" }>;
    expect(root.children).toHaveLength(2);
    expect(root.children[0]).toEqual({
      k: "el",
      name: "Card",
      props: { tone: { k: "lit", v: "primary" }, count: { k: "ref", name: "n" }, wide: { k: "lit", v: true } },
      children: [
        { k: "lit", v: "你好 " },
        { k: "ref", name: "n" },
        { k: "lit", v: " 个" },
        { k: "el", name: "Text", props: { variant: { k: "lit", v: "caption" } }, children: [{ k: "lit", v: "说明" }] },
      ],
    });
  });

  test("JSX 文本：跨行缩进按 React 规则收成一个空格，实体解码，空的 {} 和注释不进树", () => {
    const p = ok(`export default (
      <Text>
        第一行
        第二行 &amp; &lt;tag&gt; &#x4e00;
        {/* 注释 */}
        {}
      </Text>
    )`);
    expect((p.root as Extract<Expr, { k: "el" }>).children).toEqual([{ k: "lit", v: "第一行 第二行 & <tag> 一" }]);
  });

  test("表达式：字面量、模板、数组、对象（含简写）、成员访问（. ?. [i]）、一元、算术、比较、逻辑、三元", () => {
    const p = ok(`
      const d = source("record", { id: "1" })
      const items = [1, 2.5, "s", true, false, null]
      const label = \`共 \${items.length} 项\`
      const id = d.id
      const o = { id, name: d?.name, first: items[0], nested: { x: d.a?.b } }
      const math = -1 + +2 - 3 * 4 / 5 % 6
      const cmp = 1 === 1 && 1 !== 2 && 1 < 2 && 2 <= 2 && 3 > 2 && 3 >= 3
      const logic = (!cmp || d.x) ?? "fallback"
      const pick = cmp ? "yes" : "no"
      export default <Card label={label} o={o} m={math} l={logic} p={pick} />
    `);
    expect(p.bindings.label).toEqual({ k: "tpl", quasis: ["共 ", " 项"], exprs: [{ k: "prop", obj: { k: "ref", name: "items" }, name: "length", opt: false }] });
    expect(p.bindings.o).toMatchObject({ k: "obj", entries: [["id", { k: "ref", name: "id" }], ["name", { k: "prop", opt: true }], ["first", { k: "index" }], ["nested", { k: "obj" }]] });
    expect(p.bindings.logic).toMatchObject({ k: "logic", op: "??", left: { k: "logic", op: "||" } });
  });

  test("函数调用：Math 六个函数；数组 .map .filter .slice .join 与 .length；回调是单表达式箭头函数", () => {
    const p = ok(`
      const list = source("list", { resource: "milk-records", limit: 20 })
      const r = Math.round(1.5) + Math.floor(1.5) + Math.ceil(1.5) + Math.abs(-1) + Math.min(1, 2) + Math.max(1, 2, 3)
      const top = list.items.filter(x => x.volumeMl > 0).slice(0, 5)
      const names = top.map((x, i) => \`\${i + 1}. \${x.name}\`).join("、")
      export default (
        <Card>
          <Text>{names}</Text>
          {top.map(x => <Row key={x.id} title={x.name} />)}
          <Text>{list.items?.length}</Text>
        </Card>
      )
    `);
    expect(p.bindings.r).toMatchObject({ k: "bin", op: "+" });
    expect(p.bindings.top).toMatchObject({ k: "method", name: "slice", obj: { k: "iter", name: "filter", params: ["x"] } });
    expect(p.bindings.names).toMatchObject({ k: "method", name: "join", obj: { k: "iter", name: "map", params: ["x", "i"] } });
  });

  test("事件处理：箭头函数调动作，或直接给设值函数；块体里可以有多条动作；回调里的事件处理能用回调参数", () => {
    const p = ok(`
      const list = source("list", { resource: "milk-records" })
      const [open, setOpen] = state(false)
      const [n, setN] = state(1)
      export default (
        <Card>
          <Button onPress={() => setOpen(!open)}>展开</Button>
          <Slider value={n} onChange={setN} />
          <Input onSubmit={(text) => { setN(n + 1); reply(text); openUrl("https://example.com") }} />
          {list.items.map(item => <Button onPress={() => invoke("record.open", { resource: "milk-records", id: item.id })}>{item.name}</Button>)}
        </Card>
      )
    `);
    const root = p.root as Extract<Expr, { k: "el" }>;
    const [button, slider, input, rows] = root.children as [Extract<Expr, { k: "el" }>, Extract<Expr, { k: "el" }>, Extract<Expr, { k: "el" }>, Extract<Expr, { k: "iter" }>];
    expect(button.props.onPress).toEqual({ k: "handler", params: [], effects: [{ do: "set", state: "open", value: { k: "unary", op: "!", arg: { k: "ref", name: "open" } } }] });
    expect(slider.props.onChange).toEqual({ k: "handler", params: ["value"], effects: [{ do: "set", state: "n", value: { k: "ref", name: "value" } }] });
    expect(input.props.onSubmit).toMatchObject({ k: "handler", params: ["text"], effects: [{ do: "set" }, { do: "reply" }, { do: "openUrl" }] });
    expect((rows.body as Extract<Expr, { k: "el" }>).props.onPress).toMatchObject({
      effects: [{ do: "invoke", capability: "record.open", input: { k: "obj", entries: [["resource", { k: "lit" }], ["id", { k: "prop", obj: { k: "ref", name: "item" } }]] } }],
    });
  });

  test("回调参数可以遮住顶层名字", () => {
    ok(`const item = 1\nconst xs = [1, 2]\nexport default <Card>{xs.map(item => <Text>{item}</Text>)}</Card>`);
  });

  test("设计稿 §2 的两个示例都能编译", () => {
    ok(`
const feed = source("record", { resource: "milk-records", id: "6f1c…" })
const today = source("summary", { resource: "milk-records", childId: "a2b4…", since: "today", op: "sum", field: "volumeMl" })
const pref = source("list", { resource: "feeding-preferences", childId: "a2b4…", limit: 1 })

export default (
  <Surface tone="primary">
    <Text variant="caption">{feed.labels.occurredTime}</Text>
    <Metric value={feed.volumeMl} unit="ml" label={feed.labels.kind} />
    <RangeBar value={today.total.value} min={pref.latest?.targetMinMl} max={pref.latest?.targetMaxMl} />
    <Stack direction="row">
      <Button onPress={() => invoke("record.open", { resource: "milk-records", id: feed.id })}>改一下</Button>
      <Button onPress={() => invoke("milk-records.void", { id: feed.id })}>撤销这条</Button>
    </Stack>
  </Surface>
)`);
    ok(`
const [servings, setServings] = state(2)

export default (
  <Card>
    <Slider value={servings} min={1} max={8} onChange={setServings} />
    <Text>{\`面粉 \${Math.round(servings * 125)} g\`}</Text>
  </Card>
)`);
  });

  test("产物是纯 JSON：序列化再解析不变", () => {
    const p = ok(card(`<Button onPress={() => invoke("a.b", { x: [1, { y: n }] })}>{n}</Button>`, "const n = 1"));
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
  });
});

describe("§2.2 编译期拒绝的写法（报错码固定）", () => {
  test("function、class、this、new", () => {
    rejects(`function f() {}\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`const f = function () { return 1 }\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`class A {}\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(card("{this.x}"), "E_UNSUPPORTED_SYNTAX");
    rejects(`const d = new Date()\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
  });

  test("import 是语法拒绝；require 是未声明的名字", () => {
    rejects(`import x from "y"\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`const fs = require("fs")\nexport default <Card />`, "E_UNDECLARED");
  });

  test("赋值、复合赋值与自增自减", () => {
    rejects(`const a = 1\na = 2\nexport default <Card />`, "E_ASSIGNMENT");
    rejects(`const [n, setN] = state(0)\nexport default <Button onPress={() => n += 1} />`, "E_ASSIGNMENT");
    rejects(card("{n++}", "const n = 0"), "E_ASSIGNMENT");
    rejects(card("{--n}", "const n = 0"), "E_ASSIGNMENT");
    rejects(card("{(o.x = 1)}", "const o = {}"), "E_ASSIGNMENT");
  });

  test("== 与 !=，报错指向 === / !==", () => {
    expect(rejects(card("{n == 1}", "const n = 0"), "E_LOOSE_EQUALITY").message).toContain("===");
    expect(rejects(card("{n != 1}", "const n = 0"), "E_LOOSE_EQUALITY").message).toContain("!==");
  });

  test("循环、条件语句、let / var", () => {
    rejects(`for (const x of []) {}\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`while (true) {}\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`do {} while (false)\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`if (true) {}\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`let a = 1\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`const [n, setN] = state(0)\nexport default <Button onPress={() => { for (;;) {} }} />`, "E_UNSUPPORTED_SYNTAX");
  });

  test("try、async / await", () => {
    rejects(`try {} catch (e) {}\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`const f = async () => 1\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
    rejects(card("{await x}", "const x = 1"), "E_UNSUPPORTED_SYNTAX");
  });

  test("?? 与 || / && 混写不加括号（JS 本身也不允许）", () => {
    rejects(card("{a || b ?? c}", "const a = 1\nconst b = 2\nconst c = 3"), "E_SYNTAX");
    rejects(card("{a ?? b && c}", "const a = 1\nconst b = 2\nconst c = 3"), "E_SYNTAX");
    ok(card("{(a || b) ?? c}", "const a = 1\nconst b = 2\nconst c = 3"));
  });

  test("正则字面量", () => {
    rejects(`const r = /ab+c/\nexport default <Card />`, "E_UNSUPPORTED_SYNTAX");
  });

  test("未声明的名字与一切全局对象", () => {
    for (const global of ["window", "fetch", "Date", "globalThis", "JSON", "console", "undefined", "missing"]) {
      const p = rejects(card(`{${global}}`), "E_UNDECLARED");
      expect(p.message).toContain(`\`${global}\``);
    }
    rejects(card(`{fetch("https://x")}`), "E_UNDECLARED");
    rejects(card(`{later}`, "const a = later\nconst later = 1"), "E_UNDECLARED");
  });

  test("在事件处理之外调用动作：子节点里、普通属性里、顶层、动作的参数里", () => {
    rejects(card(`{invoke("a.b", {})}`), "E_ACTION_OUTSIDE_HANDLER");
    rejects(`const [n, setN] = state(0)\nexport default <Card value={setN(1)} />`, "E_ACTION_OUTSIDE_HANDLER");
    rejects(`const [n, setN] = state(0)\nconst f = setN\nexport default <Card />`, "E_ACTION_OUTSIDE_HANDLER");
    rejects(`invoke("a.b", {})\nexport default <Card />`, "E_ACTION_OUTSIDE_HANDLER");
    rejects(card(`{reply}`), "E_ACTION_OUTSIDE_HANDLER");
    rejects(`const [n, setN] = state(0)\nexport default <Button onPress={() => invoke("a.b", { v: setN(1) })} />`, "E_ACTION_OUTSIDE_HANDLER");
  });
});

describe("其余规则", () => {
  test("语法错误带行列", () => {
    const p = rejects(`const a = 1\nexport default (\n  <Card>\n    <Text>hi</Card>\n)`, "E_SYNTAX");
    expect(p.line).toBe(4);
    expect(p.column).toBe(13);
    expect(p.message).toContain("</Text>");
    rejects(`export default <Card>`, "E_SYNTAX");
    rejects(`const s = "unterminated\nexport default <Card />`, "E_SYNTAX");
  });

  test("JSX：小写标签、带点的名字、重复属性、展开属性", () => {
    rejects(`export default <div />`, "E_JSX");
    rejects(`export default <UI.Card />`, "E_JSX");
    rejects(`export default <Card a="1" a="2" />`, "E_JSX");
    rejects(`const p = {}\nexport default <Card {...p} />`, "E_UNSUPPORTED_SYNTAX");
    rejects(`export default <Card constructor="x" />`, "E_JSX");
  });

  test("声明：重名、用内建名、state 不解构、解构不是 state、source 用在别处", () => {
    rejects(`const a = 1\nconst a = 2\nexport default <Card />`, "E_DECLARATION");
    rejects(`const Math = 1\nexport default <Card />`, "E_DECLARATION");
    rejects(`const invoke = 1\nexport default <Card />`, "E_DECLARATION");
    rejects(`const s = state(0)\nexport default <Card />`, "E_DECLARATION");
    rejects(`const [a, b] = [1, 2]\nexport default <Card />`, "E_DECLARATION");
    rejects(`const [a, setA, extra] = state(0)\nexport default <Card />`, "E_DECLARATION");
    rejects(card(`{source("list", {})}`), "E_DECLARATION");
    rejects(`const xs = [1]\nexport default <Card>{xs.map(state => state)}</Card>`, "E_DECLARATION");
  });

  test("调用白名单之外的函数或方法、参数个数不对", () => {
    rejects(card(`{"a".toUpperCase()}`), "E_CALL_NOT_ALLOWED");
    rejects(card(`{Math.random()}`), "E_CALL_NOT_ALLOWED");
    rejects(card(`{Math.PI}`), "E_CALL_NOT_ALLOWED");
    rejects(card(`{Math.round(1, 2)}`), "E_CALL_NOT_ALLOWED");
    rejects(card(`{f(1)}`, "const f = 1"), "E_CALL_NOT_ALLOWED");
    rejects(card(`{xs.map(x => { x })}`, "const xs = [1]"), "E_CALL_NOT_ALLOWED");
    rejects(card(`{xs.map(x => { return x })}`, "const xs = [1]"), "E_UNSUPPORTED_SYNTAX");
    rejects(card(`{xs.reduce((a, b) => a + b)}`, "const xs = [1]"), "E_CALL_NOT_ALLOWED");
    rejects(card(`{xs.map((a, b, c) => a)}`, "const xs = [1]"), "E_CALL_NOT_ALLOWED");
  });

  test("箭头函数只能在事件属性与 map / filter 回调里", () => {
    rejects(`const f = () => 1\nexport default <Card />`, "E_FUNCTION_PLACEMENT");
    rejects(`export default <Card render={() => 1} />`, "E_FUNCTION_PLACEMENT");
    rejects(card(`{() => 1}`), "E_FUNCTION_PLACEMENT");
  });

  test("事件处理：值不是函数或设值函数、函数体不是动作调用、invoke 的能力名不是字面量", () => {
    rejects(`const n = 1\nexport default <Button onPress={n} />`, "E_HANDLER");
    rejects(`export default <Button onPress={() => 1 + 1} />`, "E_HANDLER");
    rejects(`const cap = "a.b"\nexport default <Button onPress={() => invoke(cap, {})} />`, "E_HANDLER");
    rejects(`export default <Button onPress={() => invoke("a.b")} />`, "E_HANDLER");
    rejects(`const [n, setN] = state(0)\nexport default <Button onPress={() => setN()} />`, "E_HANDLER");
  });

  test("source 的参数：引用名字、不是对象、种类不是字面量", () => {
    rejects(`const id = "1"\nconst s = source("record", { id })\nexport default <Card />`, "E_SOURCE");
    rejects(`const s = source("record", { id: 1 + 1 })\nexport default <Card />`, "E_SOURCE");
    rejects(`const s = source("record", "id")\nexport default <Card />`, "E_SOURCE");
    rejects(`const k = "record"\nconst s = source(k, {})\nexport default <Card />`, "E_SOURCE");
    rejects(`const s = source("record")\nexport default <Card />`, "E_SOURCE");
  });

  test("export default：缺、多、不在最后、不是 JSX", () => {
    rejects(`const a = 1`, "E_EXPORT");
    rejects(`export default <Card />\nexport default <Card />`, "E_EXPORT");
    rejects(`export default <Card />\nconst a = 1`, "E_EXPORT");
    rejects(`const a = 1\nexport default a`, "E_EXPORT");
  });

  test("__proto__、constructor、prototype：读、写、做键都拒", () => {
    rejects(card(`{o.constructor}`, "const o = {}"), "E_FORBIDDEN_PROPERTY");
    rejects(card(`{o["__proto__"]}`, "const o = {}"), "E_FORBIDDEN_PROPERTY");
    rejects(card(`{o.prototype}`, "const o = {}"), "E_FORBIDDEN_PROPERTY");
    rejects(`const o = { __proto__: 1 }\nexport default <Card />`, "E_FORBIDDEN_PROPERTY");
    rejects(`const s = source("x", { constructor: 1 })\nexport default <Card />`, "E_FORBIDDEN_PROPERTY");
  });

  test("一次报多处问题，同样的问题只报一次，最多 10 条", () => {
    const all = problems(`const a = window\nconst b = window\nconst c = fetch\nexport default <Card>{d}</Card>`);
    expect(all.map((p) => p.code)).toEqual(["E_UNDECLARED", "E_UNDECLARED", "E_UNDECLARED"]);
    const many = Array.from({ length: 30 }, (_, i) => `const v${i} = g${i}`).join("\n");
    expect(problems(`${many}\nexport default <Card />`)).toHaveLength(10);
  });
});

describe("§2.3 预算", () => {
  test("源码长度：上限内通过，超一个字符就拒", () => {
    const head = "export default <Card>";
    const tail = "</Card>";
    const filler = (n: number): string => "x".repeat(n - head.length - tail.length);
    ok(head + filler(LIMITS.sourceLength) + tail);
    rejects(head + filler(LIMITS.sourceLength + 1) + tail, "E_LIMIT_LENGTH");
  });

  test("组件数：恰好 300 个通过，301 个拒；map 的模板只算一份", () => {
    const flat = (n: number): string => `export default <>${"<A />".repeat(n)}</>`;
    ok(flat(LIMITS.nodes - 1)); // 加上 Fragment 本身恰好 300
    rejects(flat(LIMITS.nodes), "E_LIMIT_NODES");
    ok(card(`{xs.map(x => <Row><A /><B /></Row>)}`, `const xs = ${JSON.stringify(Array.from({ length: 1000 }, (_, i) => i))}`));
  });

  test("嵌套深度：32 层通过，33 层拒", () => {
    const nested = (n: number): string => `export default ${"<A>".repeat(n)}${"</A>".repeat(n)}`;
    ok(nested(LIMITS.depth));
    rejects(nested(LIMITS.depth + 1), "E_LIMIT_DEPTH");
    const nots = (n: number): string => `const a = ${"!".repeat(n - 1)}1\nexport default <Card />`;
    ok(nots(LIMITS.depth));
    rejects(nots(LIMITS.depth + 1), "E_LIMIT_DEPTH");
  });

  test("嵌套深度：const 之间的引用链也算", () => {
    const chain = (n: number): string => ["const v0 = 0", ...Array.from({ length: n - 1 }, (_, i) => `const v${i + 1} = v${i}`), "export default <Card />"].join("\n");
    ok(chain(LIMITS.depth));
    rejects(chain(LIMITS.depth + 1), "E_LIMIT_DEPTH");
  });

  test("病态输入不压垮编译器：长串运算、长成员链、深括号都在预算内报错而不是爆栈", () => {
    const longSum = `const a = ${Array.from({ length: 5000 }, () => "1").join("+")}\nexport default <Card />`;
    rejects(longSum, "E_LIMIT_DEPTH");
    const longChain = `const o = {}\nconst a = o${".x".repeat(5000)}\nexport default <Card />`;
    rejects(longChain, "E_LIMIT_DEPTH");
    const deepParens = `const a = ${"(".repeat(5000)}1${")".repeat(5000)}\nexport default <Card />`;
    rejects(deepParens, "E_LIMIT_DEPTH");
  });
});


/** 一一式的小目录：读数只接受数据来源，列表只收行，按钮有 onPress，步进器有 onChange(value)。 */
const DECLARATIONS: CardDeclarations = {
  catalog: {
    id: "test.cards",
    version: 2,
    components: [
      { name: "Card", description: "A card.", props: { title: { schema: { type: "string" } } }, children: "any" },
      { name: "Text", description: "Text.", props: { tone: { schema: { enum: ["plain", "muted"] } } }, children: "any" },
      {
        name: "Metric",
        description: "A measured number.",
        props: { label: { schema: { type: "string" }, required: true }, value: { required: true, accepts: ["source"] }, unit: { schema: { type: "string" } } },
        children: "none",
      },
      { name: "List", description: "Rows.", children: ["Row"] },
      { name: "Row", description: "A row.", props: { label: { schema: { type: "string" } } }, children: "any" },
      { name: "Button", description: "A button.", props: { label: { schema: { type: "string" }, required: true } }, children: "none", events: { onPress: {} } },
      {
        name: "Stepper",
        description: "A number stepper.",
        props: { value: { schema: { type: "number" }, accepts: ["input", "literal"] }, max: { schema: { type: "integer" } } },
        children: "none",
        events: { onChange: { params: [{ name: "value", schema: { type: "number" } }] } },
      },
      {
        name: "Compare",
        description: "Compares two things; every row cites a source.",
        props: { rows: { schema: { type: "array" } } },
        children: "none",
        check: (el, ctx) => (el.props.rows?.k === "ref" && ctx.sources[(el.props.rows as { name: string }).name] !== undefined ? [] : ["<Compare rows> must be a source so every row has a citation."]),
      },
    ],
  },
  sources: [
    { kind: "record", description: "One record.", params: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } },
    { kind: "list", description: "Records.", params: { type: "object", properties: { limit: { type: "integer" } } } },
  ],
  capabilities: [{ name: "record.open", description: "Open a record.", input: { type: "object" }, confirm: "none" }],
};

const FEED = `const feed = source("record", { id: "6f1c" })\nconst feeds = source("list", { limit: 5 })\nconst [servings, setServings] = state(2)\n`;
const okD = (body: string, declarations = ""): CardProgram => ok(card(body, FEED + declarations), DECLARATIONS);
const rejectsD = (body: string, code: ProblemCode, declarations = ""): Problem => rejects(card(body, FEED + declarations), code, DECLARATIONS);

describe("§3、§5、§6.1 按产品声明检查（G2）", () => {
  test("通过：目录里的组件与属性、数据来源进只接受来源的属性、目录里的事件、注册过的能力", () => {
    const p = okD(
      `<Metric label="Last feed" value={feed.volumeMl} unit="ml" />
       <List>{feeds.items.map(f => <Row label="Feed"><Metric label="Amount" value={f.volumeMl} /></Row>)}</List>
       <Stepper value={servings} max={6} onChange={setServings} />
       <Button label="Open" onPress={() => invoke("record.open", { id: feed.id })} />
       <Compare rows={feeds} />`,
      "const latest = feed.volumeMl\n",
    );
    expect(p.catalog).toEqual({ id: "test.cards", version: 2 });
  });

  test("不给声明时只查语法：没有 catalog 字段，未知组件照样通过", () => {
    const p = ok(card("<Anything foo={1} />"));
    expect(p.catalog).toBeUndefined();
  });

  test("E_COMPONENT：目录里没有的组件，报错里列出可用组件", () => {
    expect(rejectsD("<Chart />", "E_COMPONENT").message).toContain("Available components: Card, Text, Metric");
  });

  test("E_COMPONENT：子节点不合要求——不收子节点、名单外的组件、文字；map 回调里的组件也查", () => {
    expect(rejectsD(`<Metric label="a" value={feed.v}>x</Metric>`, "E_COMPONENT").message).toContain("takes no children");
    expect(rejectsD(`<List><Text>hi</Text></List>`, "E_COMPONENT").message).toContain("cannot contain <Text>");
    expect(rejectsD(`<List>hi</List>`, "E_COMPONENT").message).toContain("cannot contain text");
    expect(rejectsD(`<List>{feeds.items.map(f => <Text>{f.v}</Text>)}</List>`, "E_COMPONENT").message).toContain("cannot contain <Text>");
    rejectsD(`<List>{row}</List>`, "E_COMPONENT", "const row = <Text>x</Text>\n");
    okD(`<List>{row}{servings > 1 ? <Row /> : null}</List>`, "const row = <Row />\n");
    okD(`<List> <Row /> </List>`);
    rejectsD(`<List>{null ?? <Text>x</Text>}</List>`, "E_COMPONENT");
  });

  test("E_PROP：未知属性、缺必填属性、字面量不合类型或枚举", () => {
    expect(rejectsD(`<Metric label="a" value={feed.v} color="red" />`, "E_PROP").message).toContain('no prop "color"');
    expect(rejectsD(`<Metric value={feed.v} />`, "E_PROP").message).toContain('needs the prop "label"');
    expect(rejectsD(`<Metric label={3} value={feed.v} />`, "E_PROP").message).toContain("`label` must be a string");
    expect(rejectsD(`<Stepper max={2.5} />`, "E_PROP").message).toContain("must be an integer");
    expect(rejectsD(`<Text tone="loud">x</Text>`, "E_PROP").message).toContain('must be one of "plain", "muted"');
    okD(`<Stepper max={-1} />`);
  });

  test("事件按目录认：目录外的 on 开头属性不是事件，给箭头函数报位置错", () => {
    expect(rejectsD(`<Button label="a" onLongPress={() => reply("x")} />`, "E_FUNCTION_PLACEMENT").message).toContain("not an event of <Button>");
  });

  test("E_PROVENANCE：字面量写进只接受来源的属性（G2 判据），界面状态、混入字面量的运算也拒", () => {
    expect(rejectsD(`<Metric label="a" value={120} />`, "E_PROVENANCE").message).toContain("Read the value from a source");
    rejectsD(`<Metric label="a" value={servings} />`, "E_PROVENANCE");
    rejectsD(`<Metric label="a" value={feed.volumeMl * 2} />`, "E_PROVENANCE");
    rejectsD(`<Metric label="a" value={\`\${feed.volumeMl} ml\`} />`, "E_PROVENANCE");
    rejectsD(`<Metric label="a" value={fake} />`, "E_PROVENANCE", "const fake = 120\n");
    rejectsD(`<Button label="a" onPress={() => reply("x")} />{[1, 2].map(n => <Metric label="a" value={n} />)}`, "E_PROVENANCE");
    // 字面实现 §5.2「运算结果取各操作数的并集」：下标与三元的条件也算操作数
    rejectsD(`<Metric label="a" value={feeds.items[0].volumeMl} />`, "E_PROVENANCE");
    rejectsD(`<Metric label="a" value={servings > 1 ? feed.a : feed.b} />`, "E_PROVENANCE");
    okD(`<Metric label="a" value={feed.a ?? feed.b} />`);
  });

  test("E_SOURCE：来源种类没声明、参数不合它的 schema", () => {
    expect(rejects(card("", `const x = source("weather", {})`), "E_SOURCE", DECLARATIONS).message).toContain("Declared kinds: record, list");
    expect(rejects(card("", `const x = source("record", {})`), "E_SOURCE", DECLARATIONS).message).toContain("`id` is required");
    expect(rejects(card("", `const x = source("record", { id: 1, extra: true })`), "E_SOURCE", DECLARATIONS).message).toContain("`id` must be a string");
  });

  test("E_CAPABILITY：invoke 了没注册的能力（G2 判据）", () => {
    expect(rejectsD(`<Button label="a" onPress={() => invoke("record.delete", { id: feed.id })} />`, "E_CAPABILITY").message).toContain("Declared capabilities: record.open");
  });

  test("E_CHECK：产品的 check 拿到编译后的节点与已声明的来源，报的问题原样交给模型", () => {
    expect(rejectsD(`<Compare rows={[1, 2]} />`, "E_CHECK").message).toBe("<Compare rows> must be a source so every row has a citation.");
  });

  test("产品 check 抛出的异常不算模型的错：原样抛给调用方", () => {
    const broken: CardDeclarations = {
      ...DECLARATIONS,
      catalog: { ...DECLARATIONS.catalog, components: [{ name: "Card", description: "", children: "any", check: () => { throw new Error("bug"); } }] },
    };
    expect(() => compile(card(""), broken)).toThrow("bug");
  });
});

describe("声明本身的检查与值校验", () => {
  test("checkDeclarations：合法的声明没有问题", () => {
    expect(checkDeclarations(DECLARATIONS)).toEqual([]);
  });

  test("checkDeclarations：重名、名字不合法、名单指向未声明组件、未知出处、确认级别不对", () => {
    const out = checkDeclarations({
      catalog: {
        id: "",
        version: 0,
        components: [
          { name: "card", description: "", children: "any" },
          { name: "A", description: "", children: ["Nope"], props: { x: { accepts: ["model" as "literal"] } } },
          { name: "A", description: "", children: "none", props: { onTap: {} }, events: { onTap: {} } },
        ],
      },
      sources: [{ kind: "k", description: "", params: {} }, { kind: "k", description: "", params: {} }],
      capabilities: [{ name: "c", description: "", input: {}, confirm: "maybe" as "none" }],
    });
    expect(out.join("\n")).toContain("id 不能为空");
    expect(out.join("\n")).toContain("version 必须是正整数");
    expect(out.join("\n")).toContain('组件名 "card" 不合法');
    expect(out.join("\n")).toContain('组件 "A" 声明了两次');
    expect(out.join("\n")).toContain('未声明的组件 "Nope"');
    expect(out.join("\n")).toContain('未知出处 "model"');
    expect(out.join("\n")).toContain('"onTap" 既是属性又是事件');
    expect(out.join("\n")).toContain('来源种类 "k" 声明了两次');
    expect(out.join("\n")).toContain("confirm 必须是");
  });

  test("validateValue：类型、枚举、数组元素、必填与未知字段，报错带路径", () => {
    expect(validateValue({ a: [1, "x"] }, { type: "object", properties: { a: { type: "array", items: { type: "number" } } } }, "")).toEqual(["`a[1]` must be a number."]);
    expect(validateValue({ b: 1 }, { type: "object", required: ["a"], additionalProperties: false }, "p")).toEqual(["`p.a` is required.", "`p.b` is not a known field. Known fields: none."]);
    expect(validateValue(null, { type: "null" }, "x")).toEqual([]);
    expect(validateValue(Number.NaN, { type: "number" }, "x")).toEqual(["`x` must be a number."]);
    expect(validateValue({ k: [1] }, { enum: [{ k: [1] }] }, "x")).toEqual([]);
  });
});

test("每个报错码都有拒绝夹具", () => {
  expect([...covered].sort()).toEqual([...PROBLEM_CODES].sort());
});
