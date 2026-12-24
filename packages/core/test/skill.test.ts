// skill 的契约门。
//
// 池是 `agent.skills`（Map<string, Skill>），操作全是 `skill/harness.ts` 里的函数。激活没有单独的状态：
// 正文就是 `skill_activate` 的工具结果（2026-12-24）——正文进对话一次、压缩后重新附上，见 `skill-body-once.test.ts`。

import { test, expect } from "bun:test";
import { addSkills, createSkill, getSkill, listSkills, removeSkill, validateSkillInput, type SkillMap } from "../src/skill/harness.ts";
import { makeSkillTools } from "../src/skill/tools.ts";
import { Agent } from "../src/agent.ts";
import { mountBuiltinTools } from "../src/extension/builtin.ts";
import { registerTool } from "../src/tools/harness.ts";
import { toolOk, type InternalTool } from "../src/tools/types.ts";
import type { Skill } from "../src/skill/types.ts";
import { roundTripError } from "../src/skill/format.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { FAKE_MODEL, scriptedStreamFn, textTurn, toolTurn } from "../src/testing.ts";

function skill(name: string, over: Partial<Skill> = {}): Skill {
  return {
    name,
    description: `${name} 的用途`,
    content: `${name} 的指令正文`,
    dir: `/skills/${name}`,
    files: [],
    requiredTools: [],
    modelInvocable: true,
    frontmatter: {},
    ...over,
  };
}

/** 一副空家什：池 + 一个假的工具面查询。 */
function fixture(tools: string[] = []): { skills: SkillMap; hasTool: (n: string) => boolean } {
  return { skills: new Map(), hasTool: (n) => tools.includes(n) };
}

const ctx = () => ({ runId: "r1", turnId: "t1", toolCallId: "t1", workspace: "/", sessionId: null, iteration: 0 });

/* ══════════ 池 ══════════ */

test("addSkills 只是「可用」：进池，别的什么都不动", () => {
  const f = fixture();
  addSkills(f.skills, [skill("a"), skill("b")]);
  expect(listSkills(f.skills).map((s) => s.name)).toEqual(["a", "b"]);
});

test("撞名 fail-loud；覆盖须显式（热重载路径必须写 replace）", () => {
  const f = fixture();
  addSkills(f.skills, [skill("a")]);
  expect(() => addSkills(f.skills, [skill("a")])).toThrow(/replace/);
  addSkills(f.skills, [skill("a", { content: "新正文" })], { replace: true });
  expect(getSkill(f.skills, "a")?.content).toBe("新正文");
});

test("批量 add 撞名 → 先查后写，不留半批", () => {
  const f = fixture();
  addSkills(f.skills, [skill("a")]);
  expect(() => addSkills(f.skills, [skill("b"), skill("a")])).toThrow();
  expect(getSkill(f.skills, "b")).toBeUndefined();
});

test("removeSkill：卸掉返回 true，没有返回 false", () => {
  const f = fixture();
  addSkills(f.skills, [skill("a")]);
  expect(removeSkill(f.skills, "a")).toBe(true);
  expect(removeSkill(f.skills, "a")).toBe(false);
});

/* ══════════ 创建 ══════════ */

test("createSkill 只进池，不写盘（core 不认识文件系统）", () => {
  const f = fixture();
  const r = createSkill(f.skills, { name: "my-flow", description: "做某类活", content: "步骤…" });
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.skill.dir).toBeUndefined(); // 没落盘 → 引用不了同目录文件
  expect(getSkill(f.skills, "my-flow")).toBeDefined();
  expect(createSkill(f.skills, { name: "my-flow", description: "x", content: "y" })).toEqual({
    ok: false,
    reason: "exists",
  });
});

test("createSkill 校验不合法的名字，返回错误结果而不是抛", () => {
  const f = fixture();
  const r = createSkill(f.skills, { name: "Bad Name", description: "", content: "x" });
  expect(r.ok).toBe(false);
  if (!r.ok && r.reason === "invalid") expect(r.message).toContain("lowercase letters");
  expect(validateSkillInput("ok-name", "有描述")).toEqual([]);
});

/* ══════════ 模型可见面 ══════════ */

test("skill_activate 对模型不开放的 skill 说不", async () => {
  const f = fixture();
  addSkills(f.skills, [skill("secret", { modelInvocable: false })]);
  const tools = makeSkillTools(f);
  const activate = tools.find((t) => t.name === "skill_activate")!;
  const out = await activate.execute({ name: "secret" }, ctx());
  expect(out.isError).toBe(true);
  expect(out.content).toContain("not available to the model");
});

test("skill_activate 缺工具时把缺哪几个说清楚", async () => {
  const f = fixture([]);
  addSkills(f.skills, [skill("a", { requiredTools: ["bash"] })]);
  const activate = makeSkillTools(f).find((t) => t.name === "skill_activate")!;
  const out = await activate.execute({ name: "a" }, ctx());
  expect(out.isError).toBe(true);
  expect(out.content).toContain("bash");
  // 工具齐了就给正文
  const ok = await makeSkillTools({ ...f, hasTool: () => true }).find((t) => t.name === "skill_activate")!.execute({ name: "a" }, ctx());
  expect(ok.isError).toBe(false);
  expect(ok.content).toContain("a 的指令正文");
});

test("skill_activate 未知名字时把可用清单报出来", async () => {
  const f = fixture();
  addSkills(f.skills, [skill("a")]);
  const activate = makeSkillTools(f).find((t) => t.name === "skill_activate")!;
  const out = await activate.execute({ name: "zzz" }, ctx());
  expect(out.content).toContain("a");
});

/* ══════════ 接到 Agent 上 ══════════ */

test("agent.skills 是池；state.activeSkills 是激活中的那些（池不在 state 里）；收摊清空池", async () => {
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([toolTurn("c1", "skill_activate", { name: "a" }), textTurn("好")]),
    skills: [skill("a"), skill("b")],
  });
  // 不用自己注册工具：构造时给了 skills（池非空），Agent 就把两件装上（2026-08-23 拍板）；池为空时仍然不装
  await mountBuiltinTools(agent);
  expect(agent.skills.size).toBe(2);
  expect(agent.state.activeSkills).toEqual([]);
  await agent.prompt("用一下 a");
  expect(agent.state.activeSkills.map((s) => s.name)).toEqual(["a"]);
  await agent.dispose();
  expect(agent.skills.size).toBe(0);
});

test("requiredTools 查的是 agent 真实的工具面", async () => {
  const bash: InternalTool = { kind: "internal", name: "bash", label: "bash", execute: async () => toolOk("") };
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([]),
    skills: [skill("a", { requiredTools: ["bash"] })],
  });
  await mountBuiltinTools(agent); // 内建工具经 `echo:*` builtin Extension 注册
  const activate = agent.tools.get("skill_activate")!;
  expect((await activate.execute({ name: "a" }, ctx())).isError).toBe(true);
  registerTool(agent.tools, bash);
  expect((await activate.execute({ name: "a" }, ctx())).isError).toBe(false);
  await agent.dispose();
});

test("skill_create：onCreate 没 settle 之前不许回执（工具说成功 = 盘上真有）", async () => {
  // Task 面吃过的亏在这里堵住：只排一个 microtask 就说成功，慢 Store 下模型收到
  // 「已创建」而落盘还没发生。`onCreate` 放宽成可返回 Promise，工具必须等它。
  const skills = new Map<string, Skill>();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const tools = makeSkillTools({
    skills,
    onCreate: () => gate,
  });
  const create = tools.find((t) => t.name === "skill_create")!;

  let settled = false;
  const call = (create.execute as (p: unknown, c: unknown) => Promise<{ isError: boolean }>)(
    { name: "slow", description: "慢落盘", content: "x" },
    ctx(),
  ).then((r) => {
    settled = true;
    return r;
  });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(settled, "onCreate 还没 resolve，工具就回执了").toBe(false);

  release();
  const out = await call;
  expect(out.isError).toBe(false);
});

test("description 的保真约束：换行 / 首尾空白 / 成对引号一律拒绝——落盘再读会变值", () => {
  expect(validateSkillInput("ok-name", "第一行\n第二行").join("; ")).toContain("single line");
  expect(validateSkillInput("ok-name", " 首尾有空白 ").join("; ")).toContain("whitespace");
  expect(validateSkillInput("ok-name", '"整个被引号包着"').join("; ")).toContain("quotes");
  expect(validateSkillInput("ok-name", "中间有 \"引号\" 没关系")).toEqual([]);
  expect(validateSkillInput("ok-name", "单行没问题")).toEqual([]);
});

test("roundTripError：保真的返回 null；不保真的说出会变成什么", () => {
  const base = { name: "x", description: "正常", content: "正文" };
  expect(roundTripError(base)).toBeNull();
  // 校验挡不住的情况（这里绕过校验直接造），落盘前的兜底必须报出来而不是写下去
  expect(roundTripError({ ...base, description: '"被剥引号"' })).toContain("被剥引号");
  expect(roundTripError({ ...base, content: "  首尾空白  " })).toContain("content");
});

test("createSkill 进池时 trim 正文：池里的 == 盘上的 == 读回来的", () => {
  const skills = new Map<string, Skill>();
  const r = createSkill(skills, { name: "t", description: "d", content: "\n正文带尾换行\n\n" });
  expect(r.ok && r.skill.content).toBe("正文带尾换行");
});

test("Agent 自己拥有 skill 机制：给了 skillStore，零池也装两件工具；start() 发现后 activate 直接可用", async () => {
  // review 点的洞：发现了 skill 却没有激活工具，目录段又按「有 activate 才出」门控——
  // 模型完全看不见。有 store = 支持创建 = 池随时会长，所以两件工具构造期就装上。
  const dir = new InMemoryDir();
  await dir.write("h5/SKILL.md", "---\ndescription: 做 H5 页\n---\n用单文件写");
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([]),
    skillStore: dir, // 低层用法：不受生命周期管，没有租约语义
  });
  await mountBuiltinTools(agent); // 内建工具经 `echo:*` builtin Extension 注册
  expect(agent.tools.has("skill_activate"), "零池就没装 activate——发现之后模型看不见 skill").toBe(true);
  expect(agent.tools.has("skill_create")).toBe(true);
  expect(agent.skills.size).toBe(0);

  await agent.start();
  expect(agent.skills.get("h5")?.description).toBe("做 H5 页");
  const activate = [...agent.tools.values()].find((t) => t.name === "skill_activate")!;
  const out = await (activate.execute as (p: unknown, c: unknown) => Promise<{ isError: boolean }>)({ name: "h5" }, ctx());
  expect(out.isError).toBe(false);

  // 落盘也走这个 store：布局是 `<name>/SKILL.md`
  const create = [...agent.tools.values()].find((t) => t.name === "skill_create")!;
  await (create.execute as (p: unknown, c: unknown) => Promise<unknown>)({ name: "made", description: "新建的", content: "x" }, ctx());
  expect(await dir.read("made/SKILL.md")).toContain("新建的");
  await agent.dispose();
});
