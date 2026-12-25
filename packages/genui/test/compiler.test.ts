import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnswerCompiler,
  compileBlock,
  ECHO_BASE_CATALOG,
  splitAnswer,
  stripUiBlocks,
  type UiProblemCode,
} from "../src/compiler/index.ts";
import { FIXTURES } from "./fixtures.ts";

const catalog = ECHO_BASE_CATALOG;
const final = (src: string) => compileBlock(src, { blockId: "t-0", final: true, catalog });
const partial = (src: string) => compileBlock(src, { blockId: "t-0", final: false, catalog });

describe("splitAnswer", () => {
  test("cuts markdown and ui blocks apart, numbering the blocks", () => {
    const segs = splitAnswer("Intro\n```ui\n<Text>a</Text>\n```\nMiddle\n```ui\n<Divider />\n```\nEnd");
    expect(segs.map((s) => s.kind)).toEqual(["markdown", "ui", "markdown", "ui", "markdown"]);
    expect(segs[1]).toEqual({ kind: "ui", index: 0, source: "<Text>a</Text>", closed: true });
    expect(segs[3]).toEqual({ kind: "ui", index: 1, source: "<Divider />", closed: true });
  });

  test("a ```ui fence inside another code fence stays markdown", () => {
    const text = "````text\n```ui\n<Text>a</Text>\n```\n````\n";
    expect(splitAnswer(text)).toEqual([{ kind: "markdown", text }]);
  });

  test("streaming holds back a half-written fence line and an unclosed block is open", () => {
    expect(splitAnswer("Hi\n``", { streaming: true })).toEqual([{ kind: "markdown", text: "Hi\n" }]);
    expect(splitAnswer("Hi\n```ui\n<Text>a</Text>\n``", { streaming: true })).toEqual([
      { kind: "markdown", text: "Hi\n" },
      { kind: "ui", index: 0, source: "<Text>a</Text>", closed: false },
    ]);
  });

  test("a finished answer ending in a closing fence without a newline closes the block", () => {
    expect(splitAnswer("```ui\n<Text>a</Text>\n```")).toEqual([{ kind: "ui", index: 0, source: "<Text>a</Text>", closed: true }]);
  });

  test("stripUiBlocks keeps only the text", () => {
    expect(stripUiBlocks("Total is 12.\n\n```ui\n<Text>12</Text>\n```\n\nDone.")).toBe("Total is 12.\n\nDone.");
  });
});

describe("compileBlock on fixtures", () => {
  for (const [name, src] of Object.entries(FIXTURES)) {
    test(`${name}: the full block compiles with no problems`, () => {
      const r = final(src);
      expect(r.problems).toEqual([]);
      expect(r.program).not.toBeNull();
    });

    test(`${name}: every truncation point compiles or yields null, never throws`, () => {
      let versions = 0;
      let last: string | null = null;
      for (let i = 0; i <= src.length; i++) {
        const r = partial(src.slice(0, i));
        if (r.program !== null && r.program !== last) {
          versions++;
          last = r.program;
        }
      }
      expect(versions).toBeGreaterThan(0);
    });

    test(`${name}: completed elements show up after auto-closing`, () => {
      // 每个关闭位置（`/>` 或 `</X>` 之后）：已写完的元素个数 ≤ 程序里的工厂调用（__echo_jsx(）数。
      const re = /\/>|<\/[A-Za-z]*>/g;
      let m: RegExpExecArray | null;
      let closed = 0;
      while ((m = re.exec(src)) !== null) {
        closed++;
        const r = partial(src.slice(0, m.index + m[0].length));
        if (r.program === null) continue; // 元素在尚未写完的语句里（例如组件函数体）：这一版还没有可显示的根。
        expect((r.program.match(/__echo_jsx\(/g) ?? []).length).toBeGreaterThanOrEqual(closed);
      }
      expect(closed).toBeGreaterThan(0);
    });
  }

  test("streaming the recipe yields one version per completed element", () => {
    const src = FIXTURES["recipe"]!;
    const programs = new Set<string>();
    for (let i = 0; i <= src.length; i++) {
      const r = partial(src.slice(0, i));
      if (r.program !== null) programs.add(r.program);
    }
    // Slider、Text、Button 各写完一次。
    expect(programs.size).toBe(3);
  });

  test("a top-level JSX line after a value gets a semicolon, so it is not read as less-than", () => {
    const r = final("const x = Math.max(1, 2)\n<Text>{x}</Text>");
    expect(r.problems).toEqual([]);
    expect(r.program).toContain("Math.max(1, 2);");
  });

  test("JSX text whitespace follows React's rules", () => {
    const r = final("<Text>\n  Hello   world\n  again\n</Text>");
    expect(r.program).toContain('"Hello   world again"');
  });
});

describe("problems", () => {
  const cases: [string, string, UiProblemCode][] = [
    ["unknown component", "<Panel />", "unknown_component"],
    ["html tag", "<div>hi</div>", "html_tag"],
    ["member name", "<UI.Stack />", "unsupported_jsx"],
    ["unknown prop", '<Text color="red">a</Text>', "unknown_prop"],
    ["unknown event", "<Text onPress={() => {}}>a</Text>", "unknown_event"],
    ["enum value", '<Stack gap="xl" />', "invalid_prop_value"],
    ["number as string", '<Slider value={1} min="0" max={2} />', "invalid_prop_value"],
    ["missing prop", "<Slider value={1} max={2} />", "missing_prop"],
    ["children on a leaf", "<Slider value={1} min={0} max={2}>x</Slider>", "invalid_children"],
    ["component inside text", "<Text><Button>x</Button></Text>", "invalid_children"],
    ["syntax", "<Stack>\n  <Text>a</Text\n</Stack>", "syntax_error"],
    ["no jsx", "const a = 1", "no_jsx"],
  ];
  for (const [name, src, code] of cases) {
    test(`${name} → ${code}`, () => {
      const r = final(src);
      expect(r.problems.map((p) => p.code)).toContain(code);
      expect(r.problems[0]!.line).toBeGreaterThan(0);
      expect(r.problems[0]!.message.length).toBeGreaterThan(10);
    });
  }

  test("fatal problems leave no program; prop-level problems keep it", () => {
    expect(final("<Panel />").program).toBeNull();
    expect(final('<Text color="red">a</Text>').program).not.toBeNull();
  });

  test("a component defined in the block wins over a catalog component of the same name", () => {
    const b = compileBlock(`const Badge = ({ text }) => <Text>{text}</Text>
function Card({ heading }) { return <Badge text={heading} /> }
<Card heading="x" />`, { blockId: "b", final: true, catalog });
    expect(b.problems).toEqual([]);
    expect(b.program).toContain("__echo_jsx(Card,");
  });

  test("a component defined in the block is not unknown", () => {
    const r = final("function Card({ t }) { return <Text>{t}</Text> }\n<Card t=\"x\" />");
    expect(r.problems).toEqual([]);
  });
});

describe("AnswerCompiler", () => {
  test("reuses the previous block object when the safe position did not move", () => {
    const c = new AnswerCompiler(catalog, 1000);
    const head = "Here:\n```ui\n<Stack>\n  <Text>a</Text>\n";
    const a = c.update(head, false).blocks[0]!;
    const b = c.update(head + "  <Te", false).blocks[0]!;
    expect(b).toBe(a);
    expect(a.blockId).toBe("1000-0");
    const done = c.update(head + "</Stack>\n```\n", false).blocks[0]!;
    expect(done.final).toBe(true);
  });
});

describe("portability", () => {
  // 另起一个 `bun build` 进程打包：在 bun test 进程里连续调 Bun.build 偶发读文件失败（与被测代码无关）。
  for (const entry of ["compiler", "runtime"]) {
    test(`/${entry} bundles for the browser without @echo-agent/core or node:`, () => {
      const outdir = mkdtempSync(join(tmpdir(), "genui-bundle-"));
      try {
        const r = Bun.spawnSync(["bun", "build", new URL(`../src/${entry}/index.ts`, import.meta.url).pathname, "--target", "browser", "--outdir", outdir]);
        expect(r.exitCode).toBe(0);
        const code = readFileSync(join(outdir, "index.js"), "utf8");
        expect(code).not.toContain("@echo-agent/core");
        expect(code).not.toMatch(/\bnode:/);
      } finally {
        rmSync(outdir, { recursive: true, force: true });
      }
    });
  }
});
