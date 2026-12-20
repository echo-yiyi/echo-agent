// 模型工具 present_ui 的判据（设计 §9、§12 G2）：工具说明快照；装配时查声明与示例；执行时编译、跑产品 check，
// 通过把卡片放进 metadata、文字只说已交给客户端，不通过返回英文问题；经 createEcho 装进 agent 后真被模型调用。

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, createProvider, createProviderStreams, type AgentMessage, type Echo, type Provider, type ToolExecutionContext } from "@echo-agent/core";
import { scriptedDialect, textTurn, toolTurn, type ScriptedTurn } from "@echo-agent/core/testing";
import { genuiEntry, PRESENT_UI, presentUiTool, type PresentUiOptions } from "../src/index.ts";
import type { PresentedCard } from "../src/ir.ts";
import { DECLARATIONS } from "./declarations.fixture.ts";

const EXAMPLE = `const feed = source("record", { id: "6f1c" })

export default (
  <Card title="Last feed">
    <Metric label="Amount" value={feed.volumeMl} unit="ml" />
    <Button label="Open" onPress={() => invoke("record.open", { id: feed.id })} />
  </Card>
)`;

const OPTIONS: PresentUiOptions = {
  declarations: DECLARATIONS,
  design: "Keep a card to one focus and one action. Write labels in the user's language.",
  example: EXAMPLE,
};

const CTX: ToolExecutionContext = { runId: "r1", turnId: "t1", toolCallId: "c1", workspace: tmpdir(), sessionId: "s1", iteration: 0 };

const GOOD = `const feed = source("record", { id: "6f1c" })\nexport default (<Card><Metric label="Amount" value={feed.volumeMl} /></Card>)`;
const LITERAL = `export default (<Card><Metric label="Amount" value={120} /></Card>)`;

describe("工具说明", () => {
  test("快照：语法速查、组件目录、来源种类、能力、设计要求、示例", () => {
    expect(presentUiTool(OPTIONS).description).toMatchSnapshot();
  });

  test("参数：source、cardId、altText 都必填", () => {
    const tool = presentUiTool(OPTIONS);
    expect(tool.name).toBe(PRESENT_UI);
    expect(tool.parameters).toMatchObject({ required: ["source", "cardId", "altText"], additionalProperties: false });
  });
});

describe("装配时的检查", () => {
  test("声明自相矛盾就抛", () => {
    const bad = { ...OPTIONS, declarations: { ...DECLARATIONS, capabilities: [...DECLARATIONS.capabilities, ...DECLARATIONS.capabilities] } };
    expect(() => presentUiTool(bad)).toThrow('能力 "record.open" 声明了两次');
  });

  test("示例卡片按声明编译不过就抛", () => {
    expect(() => presentUiTool({ ...OPTIONS, example: LITERAL })).toThrow("示例卡片编译不过");
  });
});

describe("执行", () => {
  const tool = presentUiTool(OPTIONS);

  test("通过：metadata 是卡片（带目录、cardId、altText、取自执行上下文的 origin），文字只说已交给客户端", async () => {
    const r = await tool.execute({ source: GOOD, cardId: "feed", altText: "Last feed: 120 ml" }, CTX);
    expect(r.isError).toBe(false);
    expect(r.content).toBe("The card was delivered to the client. Whether it is displayed is not confirmed.");
    const card = r.metadata as PresentedCard;
    expect(card).toMatchObject({ format: "echo-genui", version: 1, catalog: { id: "test.cards", version: 2 }, cardId: "feed", altText: "Last feed: 120 ml", origin: { sessionId: "s1", toolCallId: "c1" } });
    expect(card.sources).toEqual({ feed: { kind: "record", params: { id: "6f1c" } } });
    expect(JSON.parse(JSON.stringify(card))).toEqual(card);
  });

  test("字面量写进只接受来源的属性：isError，问题带行列与报错码", async () => {
    const r = await tool.execute({ source: LITERAL, cardId: "feed", altText: "x" }, CTX);
    expect(r.isError).toBe(true);
    expect(r.metadata).toBeNull();
    expect(r.content).toStartWith("The card has problems. Fix them and call present_ui again");
    expect(r.content).toContain("- line 1, column 46 [E_PROVENANCE] <Metric value> only accepts data read from a source");
  });

  test("未注册的能力：isError", async () => {
    const r = await tool.execute({ source: `export default (<Button label="x" onPress={() => invoke("record.delete", {})} />)`, cardId: "a", altText: "x" }, CTX);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("[E_CAPABILITY]");
  });

  test("参数缺失或为空：isError，指出是哪几个", async () => {
    const r = await tool.execute({ source: GOOD } as never, CTX);
    expect(r).toMatchObject({ isError: true, content: "cardId, altText must be non-empty strings." });
  });

  test("产品 check 抛异常：不怪卡片、不让模型重试，原因只进 metadata", async () => {
    const throwing = presentUiTool({
      ...OPTIONS,
      declarations: {
        ...DECLARATIONS,
        catalog: {
          ...DECLARATIONS.catalog,
          components: DECLARATIONS.catalog.components.map((c) => (c.name === "Compare" ? { ...c, check: () => { throw new Error("citation index offline"); } } : c)),
        },
      },
    });
    const r = await throwing.execute({ source: `export default (<Card><Compare rows={[]} /></Card>)`, cardId: "a", altText: "x" }, CTX);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("error in the app, not in your card");
    expect(r.content).not.toContain("citation index offline");
    expect(r.metadata).toEqual({ checkError: "citation index offline" });
  });
});

/* ══════════ 经 createEcho 装进 agent：模型写错、按问题改、再交 ══════════ */

let sessionsRoot: string | undefined;
let home: string | undefined;
let savedHome: string | undefined;
const running: Echo[] = [];
afterEach(async () => {
  for (const e of running.splice(0)) await e.stop().catch(() => {});
  if (home !== undefined) {
    if (savedHome === undefined) delete process.env["ECHO_HOME"];
    else process.env["ECHO_HOME"] = savedHome;
    rmSync(home, { recursive: true, force: true });
    home = undefined;
  }
  if (sessionsRoot !== undefined) rmSync(sessionsRoot, { recursive: true, force: true });
  sessionsRoot = undefined;
});

function scripted(turns: ScriptedTurn[]): Provider {
  return createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(scriptedDialect(turns)),
  });
}

test("createEcho({ extensions: [genuiEntry()] })：模型调 present_ui，第一次被拒，按问题改后通过，卡片进 transcript 的 metadata", async () => {
  sessionsRoot = mkdtempSync(join(tmpdir(), "echo-genui-sessions-"));
  home = mkdtempSync(join(tmpdir(), "echo-genui-home-"));
  savedHome = process.env["ECHO_HOME"];
  process.env["ECHO_HOME"] = home;

  const echo = await createEcho({
    provider: scripted([
      toolTurn("c1", PRESENT_UI, { source: LITERAL, cardId: "feed", altText: "Last feed" }),
      toolTurn("c2", PRESENT_UI, { source: GOOD, cardId: "feed", altText: "Last feed" }),
      textTurn("Here is the last feed."),
    ]),
    sessionsRoot,
    allowNetwork: false,
    withoutMemory: true,
    extensionDirs: [],
    extensions: [genuiEntry(OPTIONS)],
  });
  running.push(echo);
  await echo.start();

  const result = await echo.send("How much was the last feed?");
  expect(result.outcome.kind).toBe("completed");
  const toolResults = echo.agent.state.messages.filter((m): m is Extract<AgentMessage, { role: "toolResult" }> => m.role === "toolResult");
  expect(toolResults.map((m) => [m.toolName, m.isError])).toEqual([
    [PRESENT_UI, true],
    [PRESENT_UI, false],
  ]);
  expect(toolResults[0]!.content).toContain("[E_PROVENANCE]");
  expect(toolResults[1]!.metadata).toMatchObject({ format: "echo-genui", cardId: "feed", catalog: { id: "test.cards" }, origin: { sessionId: echo.agent.state.sessionId, toolCallId: "c2" } });
  expect(echo.agent.state.sessionId).toEqual(expect.any(String));
});
