// `scripts/eval.ts`（单次模型调用的重放脚本）：
//   · save：从 content 档的账本取出一次调用，存下的 case 与 provider 当时收到的那一份逐项深相等；
//   · 还原不忠实就报错（metadata 档、正文被清扫），目录配置变了给警告；
//   · --section：按存下的段边界换一段，与组装同一套规矩（trim、空段丢掉、`\n\n` 接）；
//   · run：基线与候选各跑 N 次，送出去的是 case 里那一份，check.ts 判通过率。
// 全程脚本化 provider，不联网。

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEcho,
  createProvider,
  createProviderStreams,
  InMemoryCredentialStore,
  Models,
  observationStorePath,
  resolveStateDir,
  toolOk,
  type Context,
  type Dialect,
  type ModelTool,
  type Provider,
  type StreamOptions,
} from "@echo-agent/core";
import { definePromptPack } from "@echo-agent/core/extension";
import { scriptedDialect, textTurn, toolTurn, type ScriptedTurn } from "@echo-agent/core/testing";
import { contextWithSections, extractCase, listCalls, loadCases, replaceSection, runCases, writeCase, type EvalCase } from "../scripts/eval.ts";

const REPO = join(import.meta.dir, "..");
const IDENTITY = "You are a test agent.";
const RULES = "Answer briefly.\nNever guess.";

type Sent = { model: string; context: Context; options: StreamOptions | undefined };

/** 脚本化 provider：一家、两个模型；截下每次请求真正送到 provider 的上下文。 */
function scriptedProvider(turns: ScriptedTurn[], sent: Sent[], capabilities: { contextWindow: number } = { contextWindow: 1_000_000 }): Provider {
  const inner = scriptedDialect(turns);
  const dialect: Dialect = {
    api: inner.api,
    request(model, context, options) {
      sent.push({ model: `${model.provider}/${model.id}`, context: structuredClone(context), options });
      return inner.request(model, context, options);
    },
  };
  return createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [
      { id: "only", api: "fake", capabilities },
      { id: "other", api: "fake", capabilities },
    ],
    api: createProviderStreams(dialect),
  });
}

const ping: ModelTool = { kind: "model", name: "ping", label: "ping", description: "Reply with pong.", parameters: { type: "object", properties: {} }, execute: async () => toolOk("pong") };
const PACK = definePromptPack("test:eval-prompt");

/** 跑一个 run 落盘：两段自己的 prompt + 一个工具，两次模型调用（工具调用一次、收尾一次）。 */
async function record(root: string, capture: "content" | "metadata"): Promise<{ sessionsRoot: string; sessionId: string; runId: string; sent: Sent[] }> {
  const sessionsRoot = join(root, "sessions");
  const sent: Sent[] = [];
  const echo = await createEcho({
    provider: scriptedProvider([toolTurn("c1", "ping", {}), textTurn("pong received")], sent),
    allowNetwork: false,
    sessionsRoot,
    extensionDirs: [],
    withoutMemory: true,
    agent: { tools: [ping] },
    observation: { capture },
    extensions: [
      {
        entryId: "test:eval-prompt",
        definition: PACK as never,
        config: {
          sections: [
            { name: "identity", order: 0, render: () => IDENTITY },
            { name: "rules", order: 10, render: () => RULES },
          ],
        },
      },
    ],
  });
  try {
    await echo.start();
    const r = await echo.send("please ping");
    await echo.observations.flush();
    return { sessionsRoot, sessionId: echo.agent.state.sessionId!, runId: r.runId, sent };
  } finally {
    await echo.stop();
  }
}

let root: string;
let rec: Awaited<ReturnType<typeof record>>;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "echo-eval-"));
  rec = await record(root, "content");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("save 不给 --call：列出这个 run 的每次模型调用（编号、用途、模型、估算 token、有没有正文）", async () => {
  const r = await listCalls(rec);
  expect(r.capturePolicy).toBe("content");
  expect(r.calls.map((c) => [c.index, c.model, c.content])).toEqual([
    [1, "scripted/only", true],
    [2, "scripted/only", true],
  ]);
  expect(r.calls.every((c) => c.purpose.startsWith("turn ") && c.estimatedTokens > 0)).toBe(true);
});

test("save --call：存下的 case 与 provider 当时收到的那一份深相等（写盘再读回也一样），带段边界与来历", async () => {
  expect(rec.sent).toHaveLength(2);
  for (const call of [1, 2]) {
    const { case: c, warnings } = await extractCase({ ...rec, call, name: `call-${call}` });
    expect(c.context).toEqual(rec.sent[call - 1]!.context);
    // `toEqual` 不计键序；方言按字段序列化，消息与工具逐字节相同，重放的请求才与原来那次一样
    expect(JSON.stringify(c.context.messages)).toBe(JSON.stringify(rec.sent[call - 1]!.context.messages));
    expect(JSON.stringify(c.context.tools)).toBe(JSON.stringify(rec.sent[call - 1]!.context.tools));
    expect(c.request).toEqual({ model: "scripted/only", thinkingLevel: "off" });
    expect(c.from).toMatchObject({ sessionId: rec.sessionId, runId: rec.runId });
    expect(typeof c.from!.seq).toBe("number");
    const names = c.sections!.map((s) => s.name);
    expect(names.indexOf("identity")).toBe(0);
    expect(names).toContain("rules");
    // 内建目录里没有 scripted/only：提示 run 时要 --model
    expect(warnings.some((w) => w.includes("现在的目录里没有 scripted/only"))).toBe(true);

    const casesDir = join(root, "cases");
    const file = writeCase(casesDir, c);
    expect(file).toBe(join(casesDir, `call-${call}`, "case.json"));
    expect((JSON.parse(readFileSync(file, "utf8")) as EvalCase).context).toEqual(rec.sent[call - 1]!.context);
    expect(() => writeCase(casesDir, c)).toThrow("已经有了");
  }
  expect(() => writeCase(join(root, "cases"), { ...(JSON.parse("{}") as EvalCase), name: "../escape" })).toThrow("一段目录名");
});

test("save：录下之后目录里这个模型的配置变了，警告 catalog changed；没变不警告", async () => {
  const same = new Models(new InMemoryCredentialStore());
  same.setProvider(scriptedProvider([], []));
  expect((await extractCase({ ...rec, call: 1, name: "x", models: same })).warnings).toEqual([]);

  const changed = new Models(new InMemoryCredentialStore());
  changed.setProvider(scriptedProvider([], [], { contextWindow: 8_000 }));
  const { warnings } = await extractCase({ ...rec, call: 1, name: "x", models: changed });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("catalog changed since recording");
});

test("save：metadata 档没有正文、调用编号越界、正文被清扫——都报错，不存半份 case", async () => {
  const metaRoot = mkdtempSync(join(tmpdir(), "echo-eval-meta-"));
  try {
    const meta = await record(metaRoot, "metadata");
    expect((await listCalls(meta)).calls).toHaveLength(2);
    expect(extractCase({ ...meta, call: 1, name: "x" })).rejects.toThrow("metadata 档");
  } finally {
    rmSync(metaRoot, { recursive: true, force: true });
  }

  expect(extractCase({ ...rec, call: 3, name: "x" })).rejects.toThrow("没有 #3");

  const sweptRoot = mkdtempSync(join(tmpdir(), "echo-eval-swept-"));
  try {
    const swept = await record(sweptRoot, "content");
    rmSync(join(observationStorePath(resolveStateDir({ sessionsRoot: swept.sessionsRoot, sessionId: swept.sessionId })), "blobs"), { recursive: true, force: true });
    expect(extractCase({ ...swept, call: 1, name: "x" })).rejects.toThrow("正文已不在");
  } finally {
    rmSync(sweptRoot, { recursive: true, force: true });
  }
});

test("--section：按段边界换一段——trim、空段丢掉、其余原样；不认识的段名与没有段边界的 case 报错", async () => {
  const { case: c } = await extractCase({ ...rec, call: 1, name: "sec" });
  const system = c.context.systemPrompt!;
  expect(system).toContain(`${IDENTITY}\n\n${RULES}`);

  const swapped = contextWithSections(c, new Map([["rules", "  Be thorough.\n"]]));
  expect(swapped.systemPrompt).toBe(system.replace(RULES, "Be thorough."));
  expect(swapped.messages).toEqual(c.context.messages);
  expect(swapped.tools).toEqual(c.context.tools);

  const dropped = replaceSection(system, c.sections, "rules", "   ");
  expect(dropped.systemPrompt).toBe(system.replace(`\n\n${RULES}`, ""));
  expect(dropped.sections.map((s) => s.name)).not.toContain("rules");

  // 连换两段：第二次用第一次换完的段边界
  const twice = contextWithSections(c, new Map([["identity", "I am new."], ["rules", "Short."]]));
  expect(twice.systemPrompt).toBe(system.replace(IDENTITY, "I am new.").replace(RULES, "Short."));

  expect(() => replaceSection(system, c.sections, "nope", "x")).toThrow("没有名为 'nope' 的段");
  expect(() => replaceSection(system, undefined, "rules", "x")).toThrow("没有段边界");
  expect(() => replaceSection(`${system}!`, c.sections, "rules", "x")).toThrow("对不上");
});

test("run：基线是 case 录下的模型、--vs 加候选，各跑 N 次；送出去的是 case 那一份（换过段）、思考档照录下的；check.ts 判通过率", async () => {
  const casesDir = join(root, "run-cases");
  const { case: c } = await extractCase({ ...rec, call: 2, name: "final-answer" });
  const file = writeCase(casesDir, c);
  writeFileSync(
    join(casesDir, "final-answer", "check.ts"),
    `export default (out: { content: { type: string; text?: string }[] }) => ({ pass: out.content.some((b) => b.type === "text" && (b.text ?? "").includes("yes")) });\n`,
  );

  const sent: Sent[] = [];
  const models = new Models(new InMemoryCredentialStore());
  models.setProvider(scriptedProvider([textTurn("yes, done"), textTurn("no"), toolTurn("t9", "ping", {}), textTurn("yes")], sent));
  let printed = "";
  const cases = await loadCases(casesDir);
  expect(cases.map((x) => x.file)).toEqual([file]);
  expect(cases[0]!.check).not.toBeNull();

  const results = await runCases(cases, { models, vs: "scripted/other", runs: 2, sections: new Map([["rules", "Be thorough."]]), write: (s) => (printed += s) });

  expect(sent.map((s) => s.model)).toEqual(["scripted/only", "scripted/only", "scripted/other", "scripted/other"]);
  const expected = { ...c.context, systemPrompt: c.context.systemPrompt!.replace(RULES, "Be thorough.") };
  for (const s of sent) {
    expect(s.context).toEqual(expected);
    expect(s.options?.thinkingLevel).toBe("off");
  }
  const r = results[0]!.results;
  expect(r.map((m) => [m.model, m.role, m.runs.map((x) => x.check?.pass)])).toEqual([
    ["scripted/only", "baseline", [true, false]],
    ["scripted/other", "candidate", [false, true]],
  ]);
  expect(printed).toContain("基线 scripted/only");
  expect(printed).toContain("候选 scripted/other");
  expect(printed).toContain("→ ping {}");
  expect(printed).toContain("scripted/only：end_turn×2 · 通过 1/2");
  expect(printed).toContain("scripted/other：tool_use×1 end_turn×1 · 通过 1/2");

  // --model 换掉基线；目录里没有的模型报错并列候选
  sent.length = 0;
  models.setProvider(scriptedProvider([textTurn("yes")], sent));
  await runCases(await loadCases(file), { models, model: "scripted/other", runs: 1, write: () => {} });
  expect(sent.map((s) => [s.model, s.context])).toEqual([["scripted/other", c.context]]);
  expect(runCases(cases, { models, model: "nope/x", runs: 1, write: () => {} })).rejects.toThrow("目录里没有模型 'nope/x'");
});

test("命令行：会话根与缺省 case 目录都按 $ECHO_HOME 找；save 列调用、存到 $ECHO_HOME/evals/<名字>/case.json", async () => {
  const run = (args: string[]) => {
    const p = Bun.spawnSync(["bun", "scripts/eval.ts", ...args], { cwd: REPO, env: { ...process.env, ECHO_HOME: root } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const list = run(["save", rec.sessionId, rec.runId]);
  expect(list.code).toBe(0);
  expect(list.out).toContain("#1  turn");
  expect(list.out).toContain("#2  turn");

  const saved = run(["save", rec.sessionId, rec.runId, "--call", "1", "--as", "via-cli"]);
  expect(saved.code).toBe(0);
  const file = join(root, "evals", "via-cli", "case.json");
  expect(existsSync(file)).toBe(true);
  expect((JSON.parse(readFileSync(file, "utf8")) as EvalCase).context).toEqual(rec.sent[0]!.context);
  expect(saved.err).toContain("现在的目录里没有 scripted/only");

  const bad = run(["run", file, "--runs", "0"]);
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("--runs 要一个正整数");
});
