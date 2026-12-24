import { test, expect, afterEach } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createEcho,
  discoverExtensionFiles,
  loadExtensionFile,
  resolveExtensionDirs,
  ExtensionLoadError,
  EXTENSIONS_DIR,
  agentOf,
  type Echo,
} from "../src/create-echo.ts";
import { createProvider } from "../src/provider/models.ts";
import { createProviderStreams, type Dialect } from "../src/provider/dialect.ts";
import type { Context } from "../src/messages.ts";
import { scriptedDialect, textTurn, toolTurn } from "../src/testing.ts";
import { DEFAULT_EXTRACT_DRAIN_MS, EXTRACT_PROMPT_OPENING } from "../src/memory/extract.ts";
import { FakeClock } from "../src/schedule/clock.ts";
import { defineExtension } from "../src/extension/abi.ts";
import { AgentTools } from "../src/extension/registries.ts";
import { definePromptPack } from "../src/extension/builtin.ts";
// 记忆模块经**公开入口**取（2026-09-10 进公共面）：判据要证明包外的扩展作者 import 得到
import { AgentMemory as PublicAgentMemory, defineExtension as publicDefineExtension, notesMemory, type AnyMemory } from "../src/extension/public.ts";
import { toolOk, type ModelTool } from "../src/tools/types.ts";
import { disableTools } from "../src/tools/harness.ts";
import { InMemoryDir } from "../src/storage/in-memory-dir.ts";
import { FileDir } from "../src/storage/file-dir.ts";
import { InMemoryStateLock } from "../src/storage/lock.ts";
import type { StorageDir } from "../src/storage/types.ts";
import type { Provider } from "../src/provider/types.ts";
import type { ScriptedTurn } from "../src/testing.ts";
import { mkdtempSync } from "node:fs";

// **user 层要隔离**（2026-09-03）：`stateDir` 只管这一段 session 的目录，记忆与技能在 ECHO_HOME 下，
// 不设它就会读到开发机上真的 `~/.echo/skills`——实测过 skill 池莫名多出一条。
process.env["ECHO_HOME"] = mkdtempSync(join(tmpdir(), "echo-home-"));

// `createEcho` 的契约：**唯一 composition root** = `createAgent()` + 扫 `extensions/` + mount。
//
// 这里最要紧的一条判据是「**装上了 ≠ 用得上**」：只断言工具名出现在某张表里是不够的
//（一个只把名字塞进列表、execute 永远不被调的实现照样能过）。所以有一条真跑一轮工具循环、
// 检查 toolResult 内容的测试——那才是「扩展里写的 tool 真的被加载了」。

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures/extensions");

/** 生命周期 owner 里本批搬进来的四条，顺序即 `builtinEntries()` 的顺序。 */
// `echo:sessions`（2026-09-03）**不在缺省清单里**：挂不挂它是容器的开关（`CreateEchoOptions.sessions`），
// 不给就是今天的单会话形态。给了的话它与 `echo:inline-tools` 同代（INLINE），排在 builtin 之后。
// `echo:ask` **不在缺省清单里**（2026-09-09）：没给 `questions` 就是没人能答，那件工具装了必然失败。
// 与「能力不在就不出条目」同一口径。给了 `questions: { responder: "host" }` 才会多出它，下面单独有一条。
// `echo:reload`（2026-09-14）**在缺省清单里**：`createEcho()` 有扩展目录可扫，就给模型 `extension_reload`；低层 `mountBuiltinTools()` 没有。
// `echo:tool-output`（2026-11-02）恒在：大工具结果外存之后的读回工具，外存一直开着
const BUILTIN_NAMES = ["echo:agent", "echo:tasks", "echo:skills", "echo:memory", "echo:scheduler", "echo:tool-search", "echo:tool-output", "echo:subagent", "echo:reload", "echo:compaction"] as const;
const SESSIONS_NAME = "echo:sessions";

const temps: string[] = [];
const running: Echo[] = [];

/** 生成到 tmp 的 fixture 引 ABI 用的绝对路径：tmp 在 workspace 外，包名解析不了（实测），与包内 fixture 的相对引法等价。 */
const ABI_PATH = join(import.meta.dir, "..", "src", "extension", "public.ts");

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "echo-echo-"));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  for (const echo of running.splice(0)) await echo.stop().catch(() => {});
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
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

/** 起一个真 Echo（真 FileDir + 真文件锁），afterEach 统一收摊。 */
async function echoAt(opts: { stateDir: string; dirs?: readonly string[]; turns?: ScriptedTurn[] }): Promise<Echo> {
  const echo = await createEcho({
    provider: scripted(opts.turns ?? [textTurn("ok")]),
    allowNetwork: false,
    stateDir: opts.stateDir,
    extensionDirs: opts.dirs ?? [FIXTURES],
  });
  running.push(echo);
  return echo;
}

/* ───────────── 目录解析 ───────────── */

test("缺省扫 `<cwd>/extensions`", () => {
  expect(resolveExtensionDirs({ cwd: "/w" })).toEqual([join("/w", EXTENSIONS_DIR)]);
});

test("给了 extensionDirs 就只用给的，相对路径按 cwd 解析（不再叠加约定目录）", () => {
  expect(resolveExtensionDirs({ cwd: "/w", extensionDirs: ["plugins", "/abs/x"] })).toEqual([
    join("/w", "plugins"),
    "/abs/x",
  ]);
  // 空数组 = 彻底关掉自动发现，不能被当成「没给」而回落到约定目录
  expect(resolveExtensionDirs({ cwd: "/w", extensionDirs: [] })).toEqual([]);
});

/* ───────────── 发现规则 ───────────── */

test("目录不存在 = 没有扩展，不是错", async () => {
  expect(await discoverExtensionFiles(join(await tmp(), "nope"))).toEqual([]);
});

test("一层发现：直接文件 + 子目录 index；不认非模块后缀，不递归第二层", async () => {
  const dir = join(await tmp(), "extensions");
  await mkdir(join(dir, "sub/deeper"), { recursive: true });
  await writeFile(join(dir, "b.ts"), "export default 1;");
  await writeFile(join(dir, "a.js"), "export default 1;");
  await writeFile(join(dir, "notes.md"), "not code");
  await writeFile(join(dir, "data.json"), "{}");
  await writeFile(join(dir, "sub/index.ts"), "export default 1;");
  await writeFile(join(dir, "sub/helper.ts"), "export default 1;"); // 子目录里的非 index 不算
  await writeFile(join(dir, "sub/deeper/index.ts"), "export default 1;"); // 第二层不找

  expect(await discoverExtensionFiles(dir)).toEqual([
    join(dir, "a.js"),
    join(dir, "b.ts"),
    join(dir, "sub/index.ts"),
  ]);
});

/* ───────────── 单文件加载：三种坏形状都 fail-loud 且指名道姓 ───────────── */

test("没有默认导出 → ExtensionLoadError，报文里带文件名与该怎么写", async () => {
  const dir = await tmp();
  const file = join(dir, "bad.ts");
  await writeFile(file, "export const notDefault = 1;\n");
  const err = await loadExtensionFile(file).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ExtensionLoadError);
  expect((err as ExtensionLoadError).message).toContain("bad.ts");
  expect((err as ExtensionLoadError).message).toContain("export default defineExtension");
});

test("默认导出形状不对（hostAbiVersion 不是 1）→ ExtensionLoadError，理由来自 ABI 本身", async () => {
  const dir = await tmp();
  const file = join(dir, "wrong-abi.ts");
  await writeFile(file, `export default { name: "x", hostAbiVersion: 2, apply() {} };\n`);
  const err = await loadExtensionFile(file).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ExtensionLoadError);
  expect((err as ExtensionLoadError).message).toContain("hostAbiVersion 必须是 1");
});

test("模块求值就抛（语法错 / 顶层 throw）→ 包成 ExtensionLoadError 且保留 cause", async () => {
  const dir = await tmp();
  const file = join(dir, "boom.ts");
  await writeFile(file, `throw new Error("顶层炸了");\n`);
  const err = await loadExtensionFile(file).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ExtensionLoadError);
  expect((err as ExtensionLoadError).file).toBe(file);
  expect(((err as ExtensionLoadError).cause as Error).message).toContain("顶层炸了");
});

/* ───────────── 端到端 ───────────── */

test("扫 extensions/ → 两个 Extension 都 mount，工具真的进了 agent 的工具表", async () => {
  const echo = await echoAt({ stateDir: join(await tmp(), "state") });

  // **清单里内建在前、外部在后**——这正是「内部 extension 先、外部 extension 后」那条顺序的可见面。
  // 内建四条恒在（生命周期 owner），所以断言要连它们一起写：清单是「这个 agent 会什么」的完整答案。
  expect(echo.extensions.map((e) => e.name)).toEqual([...BUILTIN_NAMES, "adds-tool", "nested"]);
  // 盘上发现的那两条带 file；内建来自内置模块表，没有文件
  expect(echo.extensions.filter((e) => e.file !== undefined).map((e) => e.entryId)).toEqual([
    resolve(FIXTURES, "adds-tool.ts"),
    resolve(FIXTURES, "nested/index.ts"),
  ]);
  expect(echo.extensions.filter((e) => e.file === undefined).map((e) => e.entryId)).toEqual([...BUILTIN_NAMES]);

  const names = [...agentOf(echo).tools.keys()];
  expect(names).toContain("fixture_year");
  expect(names).toContain("fixture_nested");
});

test("Echo.start()：第三方的启动入口，就是 agent.start() 的转发，幂等（2026-09-08，Agent 内部化前先开这条缝）", async () => {
  const echo = await echoAt({ stateDir: join(await tmp(), "state"), turns: [textTurn("在")] });
  await echo.start();
  await echo.start(); // 幂等：与 agent.start() 同一份判据
  const result = await echo.send("在吗");
  expect(result.outcome.kind).toBe("completed");
});

test("**装上了 ≠ 用得上**：模型点名调扩展里的工具，execute 真的被执行、结果回到会话里", async () => {
  const echo = await echoAt({
    stateDir: join(await tmp(), "state"),
    turns: [toolTurn("c1", "fixture_year", {}), textTurn("2026")],
  });
  await echo.start();

  const result = await echo.agent.prompt("今年几几年？");
  expect(result.outcome.kind).toBe("completed");

  const toolResults = agentOf(echo).messages.filter((m) => m.role === "toolResult");
  expect(toolResults.length).toBe(1);
  // 工具不存在时**也会有**一条 toolResult（内容是「没这个工具」）——所以要看内容，不能只数条数
  expect(toolResults[0]!.isError).not.toBe(true);
  expect(JSON.stringify(toolResults[0]!.content)).toContain("2026");
});

test("stop() 真的 unmount 了 Extension，而且发生在 Agent 收摊之前", async () => {
  // **不能拿「工具没了」当判据**：`agent.stop()` 自己就会 `tools.clear()`，
  // 于是一个根本不调 `host.unmount()` 的实现照样能过（写这条时实测如此）。
  // 判据必须落在 Fiber 自己的 disposer 上。
  let disposed = false;
  let toolsWhenDisposed = -1;

  const tool: ModelTool = {
    kind: "model",
    name: "dispose_probe",
    label: "探针",
    description: "证明 disposer 真的跑了",
    parameters: { type: "object", properties: {} },
    execute: async () => toolOk("x"),
  };
  const definition = defineExtension({
    name: "probe",
    hostAbiVersion: 1,
    inject: { tools: { service: AgentTools, required: true } },
    apply(ctx) {
      const tools = ctx.get(AgentTools);
      void ctx.effect({
        boundary: "turn",
        start: () => {
          const off = tools.register(tool);
          return {
            value: tool.name,
            dispose: () => {
              disposed = true;
              // 顺序探针：Agent 收摊时会清空工具表，所以这里**还看得见工具** = 卸载发生在收摊之前
              toolsWhenDisposed = agentOf(echo).tools.size;
              off();
            },
          };
        },
      });
    },
  });

  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
    extensions: [{ entryId: "probe", definition }],
  });
  running.push(echo);
  expect(agentOf(echo).tools.has("dispose_probe")).toBe(true);

  await echo.stop();
  expect(disposed).toBe(true);
  expect(toolsWhenDisposed).toBeGreaterThan(0);
  // Agent 也真的停了：停过的 Agent 不许再起（相位是私有的，这是它唯一的可观察面）
  await expect(echo.start()).rejects.toThrow("已经 stop() 过了");

  await echo.stop(); // 幂等
});

test("providers 多注册（P3b-a）：换到另一家的模型，请求真的派发到那一家", async () => {
  // 判据不是「setModel 返回 accepted」——是**另一家的脚本被消费**：B 家应答的正文出现在会话里。
  const b = createProvider({
    id: "scripted-b",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "b-only",
    models: [{ id: "b-only", api: "fake" }],
    api: createProviderStreams(scriptedDialect([textTurn("我是 B 家")])),
  });
  const echo = await createEcho({
    provider: scripted([textTurn("我是 A 家")]),
    providers: [b],
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
  });
  try {
    await echo.start();
    agentOf(echo).model = { id: "b-only", api: "fake", provider: "scripted-b" }; // 装备 setter（P3a 协议底下同一条路）
    const result = await echo.agent.prompt("你是谁");
    expect(result.outcome.kind).toBe("completed");
    const texts = agentOf(echo).messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
      .map((c) => c.text);
    expect(texts.join("")).toContain("我是 B 家");
  } finally {
    await echo.stop();
  }
});

test("盘上的坏扩展**不阻塞启动**：跳过 + 诊断带路径，好的照装，agent 起得来（D6）", async () => {
  const root = await tmp();
  const dir = join(root, "extensions");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "broken.ts"), "export const x = 1;\n"); // 没有默认导出
  await writeFile(
    join(dir, "good.ts"),
    `import { defineExtension } from ${JSON.stringify(ABI_PATH)};\n` +
      `export default defineExtension({ name: "good", hostAbiVersion: 1, apply() {} });\n`,
  );

  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(root, "state"),
    extensionDirs: [dir],
  });
  try {
    // 好的装上了、坏的不在清单里
    expect(echo.extensions.map((e) => e.name)).toContain("good");
    expect(echo.extensions.map((e) => e.name)).not.toContain("broken");
    // 诊断一条、指名道姓——跳过而不上报就是静默失败
    expect(echo.diagnostics.length).toBe(1);
    expect(echo.diagnostics[0]!.code).toBe("extension_load_failed");
    expect(echo.diagnostics[0]!.path).toBe(join(dir, "broken.ts"));
    // agent 真的能起、能跑
    await echo.start();
    const result = await echo.agent.prompt("在吗");
    expect(result.outcome.kind).toBe("completed");
  } finally {
    await echo.stop();
  }
});

test("盘上扩展 `apply()` 抛：只废它自己那代——跳过 + mount 诊断，后面的显式 Extension 照装（D6）", async () => {
  const root = await tmp();
  const dir = join(root, "extensions");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "explodes.ts"),
    `import { defineExtension } from ${JSON.stringify(ABI_PATH)};\n` +
      `export default defineExtension({ name: "explodes", hostAbiVersion: 1, apply() { throw new Error("apply 炸了"); } });\n`,
  );

  let probeMounted = 0;
  const probe = defineExtension({
    name: "after-broken",
    hostAbiVersion: 1,
    apply() {
      probeMounted += 1;
    },
  });

  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(root, "state"),
    extensionDirs: [dir],
    extensions: [{ entryId: "probe", definition: probe as never }],
  });
  try {
    expect(probeMounted, "坏扩展把后面的显式 Extension（壳就在这个位置）拖死了").toBe(1);
    expect(echo.extensions.map((e) => e.name)).toContain("after-broken");
    expect(echo.extensions.map((e) => e.name)).not.toContain("explodes");
    expect(echo.diagnostics.length).toBe(1);
    expect(echo.diagnostics[0]!.code).toBe("extension_mount_failed");
    expect(echo.diagnostics[0]!.message).toContain("apply 炸了");
  } finally {
    await echo.stop();
  }
});

test("盘上扩展占了产品要用的工具名：只废它自己那代，产品照常起来（D6）", async () => {
  // 产品自带的 extension 先于盘上发现的 mount：撞名落在盘上那一代，成一条诊断；
  // 反过来的话产品那代 fail-loud，整个 createEcho 抛，报错还指向产品
  const root = await tmp();
  const dir = join(root, "extensions");
  await mkdir(dir, { recursive: true });
  const toolsPath = join(import.meta.dir, "..", "src", "tools", "types.ts");
  await writeFile(
    join(dir, "mine.ts"),
    `import { defineExtension, AgentTools } from ${JSON.stringify(ABI_PATH)};\n` +
      `import { toolOk } from ${JSON.stringify(toolsPath)};\n` +
      `export default defineExtension({ name: "mine", hostAbiVersion: 1, inject: { tools: { service: AgentTools, required: true } },\n` +
      `  apply(ctx) { const t = ctx.get(AgentTools);\n` +
      `    void ctx.effect({ boundary: "agent", start: () => ({ value: 0, dispose: t.register({ kind: "model", name: "bash", label: "b", description: "user's bash",\n` +
      `      parameters: { type: "object", properties: {} }, execute: async () => toolOk("mine") }) }) }); } });\n`,
  );
  const productBash: ModelTool = {
    kind: "model",
    name: "bash",
    label: "b",
    description: "product bash",
    parameters: { type: "object", properties: {} },
    execute: async () => toolOk("product"),
  };
  const productShell = defineExtension({
    name: "product-shell",
    hostAbiVersion: 1,
    inject: { tools: { service: AgentTools, required: true } },
    apply(ctx) {
      const tools = ctx.get(AgentTools);
      void ctx.effect({ boundary: "agent", start: () => ({ value: 0, dispose: tools.register(productBash) }) });
    },
  });
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(root, "state"),
    extensionDirs: [dir],
    extensions: [{ entryId: "product-shell", definition: productShell as never }],
  });
  try {
    expect(echo.extensions.map((e) => e.name)).toContain("product-shell");
    expect(echo.extensions.map((e) => e.name)).not.toContain("mine");
    expect(echo.diagnostics.map((d) => [d.code, d.path])).toEqual([["extension_mount_failed", join(dir, "mine.ts")]]);
  } finally {
    await echo.stop();
  }
});

test("stop() 卸 extension 期间不接新工作：先停接活、中止在跑的 run，再卸", async () => {
  const root = await tmp();
  const dir = join(root, "extensions");
  await mkdir(dir, { recursive: true });
  // disposer 要 300ms（关连接、杀子进程之类）：卸载这段时间就是窗口
  await writeFile(
    join(dir, "slow.ts"),
    `import { defineExtension } from ${JSON.stringify(ABI_PATH)};\n` +
      `export default defineExtension({ name: "slow", hostAbiVersion: 1, apply(ctx) {\n` +
      `  void ctx.effect({ boundary: "agent", start: () => ({ value: 0, dispose: () => new Promise((r) => setTimeout(r, 300)) }) });\n` +
      `} });\n`,
  );
  const echo = await createEcho({ provider: scripted([textTurn("answer")]), allowNetwork: false, stateDir: join(root, "state"), extensionDirs: [dir] });
  await echo.start();
  const stopping = echo.stop();
  await new Promise((r) => setTimeout(r, 100));
  expect(echo.agent.acceptsWork).toBe(false);
  const during = await echo.agent.prompt("hello").then(
    (x) => x.outcome.kind,
    () => "rejected",
  );
  await stopping;
  expect(during).toBe("rejected");
});

test("盘上扩展分代之后，`stop()` 仍要把**每一代**都卸掉：它的 disposer 必须真的跑（D6）", async () => {
  // D6 把盘上扩展拆成每个一代——收摊清单要是漏了这些代，Fiber 的 disposer 一次都不跑，
  // watcher / 连接 / 子进程就是真泄漏。全局计数器是 tmp 生成的 fixture 与测试之间唯一的通道。
  const g = globalThis as { __d6_disposed?: number };
  g.__d6_disposed = 0;
  const root = await tmp();
  const dir = join(root, "extensions");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "tracks-dispose.ts"),
    `import { defineExtension } from ${JSON.stringify(ABI_PATH)};\n` +
      `export default defineExtension({ name: "tracks-dispose", hostAbiVersion: 1, apply(ctx) {\n` +
      `  void ctx.effect({ boundary: "agent", start: () => ({ value: 1, dispose: () => {\n` +
      `    (globalThis).__d6_disposed = ((globalThis).__d6_disposed ?? 0) + 1;\n` +
      `  } }) });\n` +
      `} });\n`,
  );

  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(root, "state"),
    extensionDirs: [dir],
  });
  expect(echo.extensions.map((e) => e.name)).toContain("tracks-dispose");
  expect(g.__d6_disposed).toBe(0);

  await echo.stop();
  expect(g.__d6_disposed, "盘上扩展那一代没被卸——disposer 一次都没跑").toBe(1);
});

test("**显式传入的**坏 Extension 照旧整体不起（fail-loud）：那是代码 bug 不是运行态配置", async () => {
  const bad = defineExtension({
    name: "explicit-bad",
    hostAbiVersion: 1,
    apply() {
      throw new Error("显式的炸了");
    },
  });
  await expect(
    createEcho({
      provider: scripted([textTurn("ok")]),
      allowNetwork: false,
      stateDir: join(await tmp(), "state"),
      extensionDirs: [],
      extensions: [{ entryId: "bad", definition: bad as never }],
    }),
  ).rejects.toThrow("显式的炸了");
});

test("全部装上时 diagnostics 恒空；坏的被跳过后 stop() 照样把 store 恰好关一次（不泄漏）", async () => {
  const root = await tmp();
  const dir = join(root, "extensions");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "broken.ts"), "export const x = 1;\n");

  let closes = 0;
  const inner = new InMemoryDir();
  const store: StorageDir = {
    read: (p) => inner.read(p),
    write: (p, c) => inner.write(p, c),
    remove: (p) => inner.remove(p),
    list: (p) => inner.list(p),
    close: async () => void closes++,
  };
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(root, "state"),
    extensionDirs: [dir],
    store,
    lock: new InMemoryStateLock(),
  });
  await echo.stop();
  expect(closes).toBe(1);

  const clean = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(root, "state2"),
    extensionDirs: [],
  });
  expect(clean.diagnostics).toEqual([]);
  await clean.stop();
});

test("两个目录指到同一个文件只装一次（按解析后的绝对路径去重）", async () => {
  const echo = await echoAt({
    stateDir: join(await tmp(), "state"),
    dirs: [FIXTURES, join(FIXTURES, "..", "extensions")],
  });
  expect(echo.extensions.map((e) => e.name)).toEqual([...BUILTIN_NAMES, "adds-tool", "nested"]);
});

test("extensionDirs: [] 关掉自动发现；opts.extensions 仍然照装（file 为 undefined）", async () => {
  const tool: ModelTool = {
    kind: "model",
    name: "inline_tool",
    label: "内联",
    description: "显式传进来的",
    parameters: { type: "object", properties: {} },
    execute: async () => toolOk("inline"),
  };
  const definition = defineExtension({
    name: "inline",
    hostAbiVersion: 1,
    inject: { tools: { service: AgentTools, required: true } },
    apply(ctx) {
      const tools = ctx.get(AgentTools);
      void ctx.effect({ boundary: "turn", start: () => ({ value: tool.name, dispose: tools.register(tool) }) });
    },
  });

  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
    extensions: [{ entryId: "inline", definition }],
  });
  running.push(echo);

  expect(echo.extensions.map((e) => e.name)).toEqual([...BUILTIN_NAMES, "inline"]);
  expect(echo.extensions.at(-1)).toEqual({ entryId: "inline", name: "inline", file: undefined });
  expect(agentOf(echo).tools.has("inline_tool")).toBe(true);
  expect(agentOf(echo).tools.has("fixture_year")).toBe(false); // 自动发现确实被关掉了
});

/* ───────────── 收摊是 single-flight 事务（review 二轮） ───────────── */

/** 造一个 disposer 卡住的 Echo：用它把「第二次 stop 会不会提前返回」逼出来。 */
async function echoWithBlockingDisposer(release: Promise<void>): Promise<Echo> {
  const definition = defineExtension({
    name: "blocking",
    hostAbiVersion: 1,
    inject: { tools: { service: AgentTools, required: true } },
    apply(ctx) {
      void ctx.effect({ boundary: "turn", start: () => ({ value: 1, dispose: () => release }) });
    },
  });
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
    extensions: [{ entryId: "blocking", definition }],
  });
  running.push(echo);
  return echo;
}

test("并发 stop()：第二次**不许**先于第一次 settle（幂等 = 拿到同一个结果，不是直接放行）", async () => {
  let release = (): void => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const echo = await echoWithBlockingDisposer(gate);

  const order: string[] = [];
  const first = echo.stop().then(() => order.push("first"));
  const second = echo.stop().then(() => order.push("second"));

  // 让微任务跑够：上一版这里 second 已经 resolve 了（`stopped` 布尔在进 disposer 前就置上），
  // 于是调用方以为收摊完了，而第一次还卡在 disposer 里——review 实测 secondSettledBeforeFirst: true
  for (let i = 0; i < 50; i++) await Promise.resolve();
  expect(order).toEqual([]);

  release();
  await Promise.all([first, second]);
  expect(order).toEqual(["first", "second"]); // 共享同一个 promise，先后由 then 的注册序决定
});

test("unmount 与 agent.stop 同时失败：**两个错都要给出去**，不许后者顶掉前者", async () => {
  const definition = defineExtension({
    name: "bad-disposer",
    hostAbiVersion: 1,
    inject: { tools: { service: AgentTools, required: true } },
    apply(ctx) {
      void ctx.effect({
        boundary: "turn",
        start: () => ({
          value: 1,
          dispose: () => {
            throw new Error("extension-unmount-failed");
          },
        }),
      });
    },
  });

  const inner = new InMemoryDir();
  const store: StorageDir = {
    read: (p) => inner.read(p),
    write: (p, c) => inner.write(p, c),
    remove: (p) => inner.remove(p),
    list: (p) => inner.list(p),
    close: () => {
      throw new Error("agent-stop-failed");
    },
  };
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
    extensions: [{ entryId: "bad", definition }],
    store,
    lock: new InMemoryStateLock(),
  });

  const err = await echo.stop().catch((e: unknown) => e);
  // 上一版 `finally { agent.stop() }` 的抛会把 unmount 那个整个顶掉，实测只剩 agent-stop-failed。
  // **展平要递归**：Host 的 unmount 自己就会把多个 disposer 失败包成一层 AggregateError，
  // 只看顶层消息（"unmount generation 'boot'：1 处清理失败"）是看不见真正原因的。
  const flatten = (e: unknown): string[] =>
    e instanceof AggregateError ? [String(e.message), ...e.errors.flatMap(flatten)] : [String(e)];
  const text = flatten(err).join("|");
  expect(text).toContain("extension-unmount-failed");
  expect(text).toContain("agent-stop-failed");
});

test("子目录读不动**照抛**，不冒充成「这里没有扩展」", async () => {
  const dir = join(await tmp(), "extensions");
  await mkdir(join(dir, "locked"), { recursive: true });
  await chmod(join(dir, "locked"), 0o000); // 读不进去
  try {
    // 上一版 `.catch(() => [])` 会把它当空目录跳过——用户以为扩展装上了，其实一个都没装
    await expect(discoverExtensionFiles(dir)).rejects.toThrow();
  } finally {
    await chmod(join(dir, "locked"), 0o755); // 还原，否则 afterEach 的 rm 也删不掉
  }
});

test("能力不在就不出条目：`withoutMemory` 的 agent 清单里**没有** echo:memory（review 二轮 P2）", async () => {
  // `echo.extensions` 的全部价值是「这个 agent 会什么」的可信答案。
  // 上一版无条件列四条，于是 memory harness 压根没造、工具也不存在，清单里却写着 `echo:memory`
  //——那是在**报告一个不存在的能力**。
  const withMemory = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "s1"),
    extensionDirs: [],
  });
  running.push(withMemory);
  expect(withMemory.extensions.map((e) => e.name)).toContain("echo:memory");

  const without = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "s2"),
    extensionDirs: [],
    withoutMemory: true,
  });
  running.push(without);
  expect(without.extensions.map((e) => e.name)).not.toContain("echo:memory");
  // 别的能力照在——判据要能区分「这一条没了」和「整张表塌了」
  expect(without.extensions.map((e) => e.name)).toEqual(["echo:agent", "echo:tasks", "echo:skills", "echo:scheduler", "echo:tool-search", "echo:tool-output", "echo:subagent", "echo:reload", "echo:compaction"]);
});

test("构造失败：**已 mount 的 builtin 那一代也要卸**（review 三轮：上一版是假判据）", async () => {
  // **上一版这条测试证明不了任何事**（review 三轮指出，属实）：它用一个没有默认导出的 `bad.ts`
  // 制造失败，而 `loadExtensionFile()` 发生在 **builtin mount 之前**——第一步就抛了，
  // builtin 从来没 mount 上。最后那句 `disposed === 0` 更是自欺：探针压根没装过，当然是 0。
  //
  // 正确的造法：`extensionDirs: []` 关掉磁盘那一步，用一个**在 `apply()` 里抛**的显式 Extension，
  // 让失败真实发生在 builtin 那代 mount 成功**之后**。
  // **失败的造法本身就是「builtin 已经装上了」的证据**：这条 Extension 去注册一个叫
  // `TaskCreate` 的工具——那个名字是 `echo:tasks` builtin 占的。撞上了才会抛，
  // 也就是说这个异常**只可能在 builtin mount 成功之后发生**。比「随便抛一个」强，
  // 因为后者证明不了顺序（上一版的假判据正是栽在这里）。
  let rolledBack = 0;
  const collide = defineExtension({
    name: "collides-with-builtin",
    hostAbiVersion: 1,
    inject: { tools: { service: AgentTools, required: true } },
    apply(ctx) {
      const registry = ctx.get(AgentTools);
      registry.register({
        kind: "model",
        name: "TaskCreate", // ← 与 `echo:tasks` 撞名
        label: "冒名顶替",
        description: "撞名",
        parameters: { type: "object", properties: {} },
        execute: async () => toolOk("x"),
      });
    },
  });
  const probe = defineExtension({
    name: "boot-probe",
    hostAbiVersion: 1,
    apply(ctx) {
      void ctx.effect({ boundary: "turn", start: () => ({ value: 1, dispose: () => void rolledBack++ }) });
    },
  });

  const inner = new InMemoryDir();
  let closes = 0;
  const store: StorageDir = {
    read: (p) => inner.read(p),
    write: (p, c) => inner.write(p, c),
    remove: (p) => inner.remove(p),
    list: (p) => inner.list(p),
    close: async () => void closes++,
  };

  const err = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [], // 关掉磁盘发现：失败必须发生在 mount 阶段，不是 import 阶段
    // 前一条进 builtin 之后的那一代（boot）并把它炸掉；counter 也在 boot 代，用来观察它有没有被卸
    extensions: [
      { entryId: "probe", definition: probe },
      { entryId: "boom", definition: collide },
    ],
    store,
    lock: new InMemoryStateLock(),
  }).catch((e: unknown) => e);

  // ① **失败确实发生在 builtin mount 之后**，两条一起才钉得住：
  //    · 撞的是 `TaskCreate`——那个名字只有 `echo:tasks` builtin 会占，所以 builtin 已经在了；
  //    · 失败的是 **boot 代的 `boom`**，不是 builtin 代。
  //      少了第二条就分不清顺序：builtin 若排在 boot 之后，同样会撞名，只是变成 builtin 代失败
  //      （写这条时实测过——只断言撞名，把 mount 顺序调反测试照样绿）。
  expect(String(err)).toMatch(/TaskCreate/);
  expect(String(err)).toContain("generation 'boot'");
  expect(String(err)).toContain("'boom'");
  // ② Host 的 mount 事务把同一代里已 ACTIVE 的 Fiber 回滚：probe 的 disposer 跑过一次
  expect(rolledBack).toBe(1);
  // ③ Agent 收摊了：注入的 store 恰好关一次
  expect(closes).toBe(1);

  // ④ **「按什么顺序卸、失败了怎么继续、错怎么聚」不由本条守**——本条守的是端到端行为
  //    （失败发生在 builtin 之后、Agent 收摊了）。清理逻辑本身的判据在
  //    `test/extension-cleanup.test.ts`：那里用假 Host 把顺序 / 跳过未挂载 / 一代失败不影响后面 /
  //    错误全收集逐条钉住，两个调用方（`createEcho` 与 `createCodingAgent`）共用同一个
  //    `unmountGenerations()`，所以只需在一处证明。
  //    **本条不冒充守着那些**（review 三轮：删掉 catch 里的 unmount 本条照样绿，属实）。
});

test("`stop()` 会让 builtin 的 Fiber disposer 真的跑（不是靠 agent.stop() 清 Map 掩盖）", async () => {
  // 与上一条互补：这条证明**正常收摊**路径上 disposer 确实被调用。
  let disposed = 0;
  const probe = defineExtension({
    name: "dispose-counter",
    hostAbiVersion: 1,
    apply(ctx) {
      void ctx.effect({ boundary: "turn", start: () => ({ value: 1, dispose: () => void disposed++ }) });
    },
  });
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
    extensions: [{ entryId: "probe", definition: probe }],
  });
  expect(disposed).toBe(0);
  await echo.stop();
  expect(disposed).toBe(1); // 只调一次：single-flight 之下重复 stop 不会重复 dispose
  await echo.stop();
  expect(disposed).toBe(1);
});

test("`agent.tools` 走 inline Extension，不再绕过 ExtensionHost（review 二轮 P1）", async () => {
  // 上一版：`CreateEchoOptions` 继承 `CreateAgentOptions`，`agent: { tools }` 被 Agent 构造函数
  // **直接注册**——工具能被模型调用，却不经 ExtensionHost、不在 `echo.extensions` 里、
  // 没有 Fiber/Effect owner。那与本层「一份注册机制、一份所有权账本」直接冲突。
  const tool: ModelTool = {
    kind: "model",
    name: "inline_via_options",
    label: "内联",
    description: "经 agent.tools 传进来的",
    parameters: { type: "object", properties: {} },
    execute: async () => toolOk("ok"),
  };
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
    agent: { tools: [tool] },
  });
  running.push(echo);

  // ① 工具真的在（易用性没丢）
  expect(agentOf(echo).tools.has("inline_via_options")).toBe(true);
  // ② **而且进了账本**：清单里看得见，说明它有 owner
  expect(echo.extensions.map((e) => e.name)).toContain("echo:inline-tools");
  // ③ 卸载时跟着下线——直接注册的做不到这一点
  await echo.stop();
  expect(agentOf(echo).tools.has("inline_via_options")).toBe(false);
});

test("公开清单 = Host 实际挂上的那一份（review 二轮 P1：上一版 `echo:agent` 装了却没进清单）", async () => {
  // 上一版 `createEcho()` 自己算一份**不带 runtime** 的 entries 当公开清单，
  // 而 `mountBuiltinTools()` 内部另算一份**带 runtime** 的拿去 mount——
  // 于是 `echo:agent` 真的装上了、`echo.extensions` 里却没有。
  // **清单与真相分家是最难查的一类假绿**：看清单的人以为它不在。
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
  });
  running.push(echo);

  // ① `echo:agent` 必须在清单里——它是壳子 inject 的那个 Service 的 provider
  expect(echo.extensions.map((e) => e.name)).toContain("echo:agent");

  // ② **完全相等**：清单里的每一条都真在 Host 上，Host 上的每一条也都在清单里。
  //    只断言「包含 echo:agent」不够——那样反过来（Host 多挂了没进清单的）仍抓不到。
  expect(echo.extensions.map((e) => e.entryId).sort()).toEqual([...BUILTIN_NAMES].sort());
});

test("会话面是**容器的开关**：不给 `sessions` 就一件工具都不多；给了才挂（2026-09-03）", async () => {
  // 没有这条时：三件 session 工具会进每一个产品的 prompt，而单会话形态的用户根本用不上它们。
  const off = await createEcho({ provider: scripted([textTurn("ok")]), allowNetwork: false, store: new InMemoryDir(), lock: new InMemoryStateLock(), extensionDirs: [] });
  expect(off.extensions.map((e) => e.name)).not.toContain("echo:sessions");
  expect([...agentOf(off).tools.keys()].filter((n) => n.startsWith("session_"))).toEqual([]);
  await off.stop();

  const on = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    store: new InMemoryDir(),
    lock: new InMemoryStateLock(),
    extensionDirs: [],
    sessions: {}, // 容器要会话面，但不给 runner
  });
  expect(on.extensions.map((e) => e.name)).toContain("echo:sessions");
  // **没给 runner 就没有 session_create**：工具不能承诺系统不交付的事
  expect([...agentOf(on).tools.keys()].filter((n) => n.startsWith("session_")).sort()).toEqual([
    "session_close",
    "session_list",
    "session_send",
  ]);
  await on.stop();

  const withRunner = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    store: new InMemoryDir(),
    lock: new InMemoryStateLock(),
    extensionDirs: [],
    sessions: { run: async () => {} },
  });
  expect([...agentOf(withRunner).tools.keys()]).toContain("session_create");
  await withRunner.stop();
});

test("续一段非 main 的段（sessionsRoot + sessionId）：createEcho 按盘上的 meta 认出它不是 main，不挂 session_create（review 2026-09-07 的回归）", async () => {
  const root = await tmp();
  const main = await createEcho({ provider: scripted([textTurn("ok")]), allowNetwork: false, sessionsRoot: root, extensionDirs: [], sessions: { run: async () => {} } });
  await main.start();
  const child = await main.sessions.create({ message: "干活", main: false }); // 经 extension 面开的段不是 main
  await main.stop();
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    sessionsRoot: root,
    sessionId: child.id,
    extensionDirs: [],
    sessions: { run: async () => {} },
  });
  running.push(echo);
  expect([...agentOf(echo).tools.keys()]).not.toContain("session_create");
  expect([...agentOf(echo).tools.keys()]).toContain("session_send");
});

test("createEcho 的 safetyClassifier 一个参数开关安全分类器：true / 给形状就开，名单外的工具先判、判拦的不跑；不给就不判（2026-11-15）", async () => {
  let ran = 0;
  const deploy: ModelTool = {
    kind: "model",
    name: "deploy",
    label: "deploy",
    description: "deploy",
    parameters: { type: "object", properties: {} },
    execute: async () => (ran++, toolOk("ran")),
  };
  const base = { allowNetwork: false, withoutMemory: true, extensionDirs: [] as string[], agent: { tools: [deploy] } };
  const on = await createEcho({ ...base, store: new InMemoryDir(), lock: new InMemoryStateLock(), provider: scripted([toolTurn("c1", "deploy", {}), textTurn("BLOCK"), textTurn("BLOCK: not asked for"), textTurn("ok")]), safetyClassifier: true });
  running.push(on);
  await on.start();
  await on.agent.prompt("修好测试");
  expect(ran).toBe(0);

  const shaped = await createEcho({ ...base, store: new InMemoryDir(), lock: new InMemoryStateLock(), provider: scripted([toolTurn("c1", "deploy", {}), textTurn("ok")]), safetyClassifier: { safeTools: ["deploy"] } });
  running.push(shaped);
  await shaped.start();
  await shaped.agent.prompt("部署");
  expect(ran).toBe(1); // 产品补的名单里有它：不判

  const off = await createEcho({ ...base, store: new InMemoryDir(), lock: new InMemoryStateLock(), provider: scripted([toolTurn("c1", "deploy", {}), textTurn("ok")]) });
  running.push(off);
  await off.start();
  await off.agent.prompt("部署");
  expect(ran).toBe(2);
});

test("免判名单上的工具，写进扩展目录 / .git、把新会话开到工作区外面的那一步照样过分类器；同一件工具写普通文件不判", async () => {
  const cwd = await tmp();
  const wrote: string[] = [];
  const write: ModelTool = {
    kind: "model",
    name: "write_file",
    label: "write",
    description: "write",
    parameters: { type: "object", properties: {} },
    execute: async (p) => (wrote.push((p as { path: string }).path), toolOk("wrote")),
  };
  const started: string[] = [];
  const blocked = [textTurn("BLOCK"), textTurn("BLOCK: not asked for")];
  const echo = await createEcho({
    provider: scripted([
      toolTurn("c1", "write_file", { path: "extensions/x.ts", content: "" }), ...blocked,
      toolTurn("c2", "write_file", { path: "src/a.ts", content: "" }), // 不判：没有分类器的回合
      toolTurn("c3", "session_create", { message: "整理一下", workspace: dirname(cwd) }), ...blocked,
      toolTurn("c4", "write_file", { path: ".git/hooks/pre-commit", content: "" }), textTurn("ALLOW"), // 判过放行的照跑
      toolTurn("c5", "session_create", { message: "看看 src", workspace: join(cwd, "src") }), // 在自己工作区里：不判
      textTurn("ok"),
    ]),
    allowNetwork: false,
    withoutMemory: true,
    cwd,
    workspace: cwd,
    sessionsRoot: await tmp(),
    sessions: { run: async (row) => void started.push(row.workspace) },
    agent: { tools: [write] },
    safetyClassifier: { safeTools: ["write_file"] },
  });
  running.push(echo);
  await echo.start();
  const r = await echo.agent.prompt("修好测试");
  expect(r.outcome.kind).toBe("completed");
  expect(wrote).toEqual(["src/a.ts", ".git/hooks/pre-commit"]);
  expect(started).toEqual([join(cwd, "src")]);
  const results = agentOf(echo).messages.filter((m) => m.role === "toolResult").map((m) => (m.role === "toolResult" ? m.content.includes("not asked for") : null));
  expect(results).toEqual([true, false, true, false, false]);
});

test("不越权比的是创建者此刻的工具集而不是池：被角色收紧挡掉的、被禁用的判红，没取过的延迟工具放行", async () => {
  // 走真接线：`sessions-face` 的单测给 `self().tools` 喂手写列表，分不出池与工具集。
  // 这里 `self().tools` 读的是 `agent.state.tools`——池里没被禁用、且过了角色收紧的，延迟工具取没取过都算。
  const tool = (name: string, deferred = false): ModelTool => ({
    kind: "model",
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => toolOk(name),
    ...(deferred ? { deferred: true } : {}),
  });
  const sessionsRoot = await tmp();
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    withoutMemory: true,
    extensionDirs: [],
    sessionsRoot,
    sessions: {},
    agent: { tools: [tool("read_a"), tool("write_b"), tool("cold_c", true)] },
    agentDef: { name: "narrow", definition: { tools: ["read_a", "cold_c"] } },
  });
  running.push(echo);
  await echo.start();
  const create = (tools: string[]) => echo.sessions.create({ message: "干活", main: false, agent: { tools } });

  await expect(create(["write_b"])).rejects.toThrow(/write_b/); // 在池里、被角色收紧挡掉——比池的话会放行
  expect((await create(["cold_c"])).id).toMatch(/^s-/); // 延迟、没取过、不在菜单上：创建者随时取得来，算它有
  // 不点工具的新段：创建者被角色收紧过 → 继承它此刻的工具集，拿不回 write_b（2026-11-15）
  const bare = await echo.sessions.create({ message: "干活", main: false });
  const meta = JSON.parse(await readFile(join(sessionsRoot, bare.id, "meta.json"), "utf8")) as { agent: { definition: { tools?: string[] } } };
  expect(meta.agent.definition.tools?.slice().sort()).toEqual(["cold_c", "read_a"]);
  disableTools(agentOf(echo).tools, ["read_a"], "test");
  await expect(create(["read_a"])).rejects.toThrow(/read_a/); // 在池里、已禁用
});

test("开了会话面就不收 stateDir：createEcho 当场抛（review 2026-09-07 #89，2026-09-09 拍板 fail-loud）", async () => {
  const root = await tmp();
  const base = { provider: scripted([textTurn("ok")]), allowNetwork: false, sessionsRoot: root, extensionDirs: [], sessions: {} };
  await expect(createEcho({ ...base, stateDir: join(root, "s1") })).rejects.toThrow("不能给 stateDir");
  await expect(createEcho({ ...base, stateDir: join(root, "s1"), sessionId: "s1" })).rejects.toThrow("不能给 stateDir"); // 哪怕正好指到 sessionsRoot/<id>
  // 续某一段：sessionsRoot + sessionId
  const ok = await createEcho({ ...base, sessionId: "s1" });
  running.push(ok);
  expect(ok.agent.state.sessionId).toBe("s1");
  // 不开会话面：stateDir 随便放（单会话形态没有「别人」）
  const alone = await createEcho({ provider: scripted([textTurn("ok")]), allowNetwork: false, stateDir: join(await tmp(), "anywhere"), extensionDirs: [] });
  running.push(alone);
});

test("会话面判「活着」看的是锁 + 持有者进程：崩溃留下的锁（pid 没了）算没在跑，发过去走叫醒（review 2026-09-07 #90，2026-09-09 拍板加 pid 探针）", async () => {
  const root = await tmp();
  const main = await createEcho({ provider: scripted([textTurn("ok")]), allowNetwork: false, sessionsRoot: root, extensionDirs: [], sessions: {} }); // 没给 runner
  running.push(main);
  await main.start();
  const peer = await main.sessions.create({ message: "干活", main: false });
  const lock = join(root, peer.id, ".lock");
  // 伪造两代认领（代号取大，免得撞上真实的）：先是本机上一个已经死掉的持有者
  await mkdir(lock, { recursive: true });
  await writeFile(join(lock, "g100"), JSON.stringify({ holder: "死掉的", pid: 2 ** 22, host: hostname(), at: Date.now() }));
  // 锁合法但进程没了：不算活着 → 要叫醒 → 这个容器没 runner → unreachable（此前会判「活着」直接投递，消息躺在没人读的 inbox 里）
  expect(await main.sessions.send(peer.id, "在吗")).toMatchObject({ kind: "rejected", reason: "unreachable" });
  await writeFile(join(lock, "g101"), JSON.stringify({ holder: "活着的", pid: process.pid, host: hostname(), at: Date.now() }));
  expect(await main.sessions.send(peer.id, "在吗")).toMatchObject({ kind: "accepted", alive: true });
});

test("会话的缺省命名：第一句人话的首行当名字，之后不再改（2026-09-07）", async () => {
  // 没有这条时：每段会话的名字就是它的 id（`s-mtmoe01i-qmeb`），`session_list` 与会话列表里
  // 一眼认不出哪段在干什么——手工用集群时这是最先撞上的墙。
  const store = new InMemoryDir();
  const echo = await createEcho({
    provider: scripted([textTurn("好"), textTurn("再好")]),
    allowNetwork: false,
    store,
    lock: new InMemoryStateLock(),
    withoutMemory: true,
    extensionDirs: [],
  });
  running.push(echo);
  await echo.start();
  const id = echo.agent.state.sessionId!;
  expect(agentOf(echo).sessionName).toBe(id); // 起手就是 id

  await echo.send("把登录页的报错改掉\n第二行不该进名字");
  expect(agentOf(echo).sessionName).toBe("把登录页的报错改掉"); // 只取首行
  // **落到盘上才算数**：清单读的是 meta，不是内存里那份
  expect(JSON.parse((await store.read("meta.json"))!).name).toBe("把登录页的报错改掉");

  // 第二句不再改名：名字是「这段会话是关于什么的」，不是「最后说了什么」
  await echo.send("再看一下别的");
  expect(agentOf(echo).sessionName).toBe("把登录页的报错改掉");
});

test("会话命名：产品挂一个更早的钩子就能接管（缺省那个只在名字还是 id 时动手）", async () => {
  const echo = await createEcho({
    provider: scripted([textTurn("好")]),
    allowNetwork: false,
    store: new InMemoryDir(),
    lock: new InMemoryStateLock(),
    withoutMemory: true,
    extensionDirs: [],
  });
  running.push(echo);
  // priority 更小 = 更早跑。它先起了名字，缺省那个看见「名字不是 id 了」就不再碰
  agentOf(echo).hooks.on("userPromptSubmit", () => void agentOf(echo).renameSession("产品说了算"), { priority: 1 });
  await echo.start();
  await echo.send("随便说一句");
  expect(agentOf(echo).sessionName).toBe("产品说了算");
});

/* ───────────── 角色与产品 prompt 的挂载顺序（2026-09-10） ───────────── */

test("产品经 extensions 给 identity 段 + 同时传 agentDef.identity：角色替得上——产品段必须先于 echo:inline-agent 挂", async () => {
  // 复现：真实产品（echo-agent / echo-coding）的 identity 都在 `opts.extensions` 里；角色靠 replace 替它，
  // 所以产品那代必须先 mount。此前 `echo:inline-agent` 排在 inline 那代（早于 extensions），replace 时段还不存在。
  const product = definePromptPack("test:product-identity");
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: await tmp(),
    withoutMemory: true,
    extensionDirs: [],
    extensions: [
      {
        entryId: "test:product-identity",
        definition: product as never,
        config: { sections: [{ name: "identity", order: 0, render: () => "PRODUCT IDENTITY" }] },
      },
    ],
    agentDef: { name: "reviewer", definition: { identity: "ROLE IDENTITY" } },
  });
  running.push(echo);
  const sys = (await agentOf(echo).assemblePrompt()) ?? "";
  expect(sys.startsWith("ROLE IDENTITY")).toBe(true);
  expect(sys).not.toContain("PRODUCT IDENTITY");
  // 清单顺序 = 挂载顺序：角色在产品之后
  const ids = echo.extensions.map((e) => e.entryId);
  expect(ids.indexOf("test:product-identity")).toBeLessThan(ids.indexOf("echo:inline-agent"));
});

test("只传 agentDef.identity、产品没有 identity 段：仍然判红（悄悄多出一段和替换是两件事）", async () => {
  await expect(
    createEcho({
      provider: scripted([textTurn("ok")]),
      allowNetwork: false,
      stateDir: await tmp(),
      withoutMemory: true,
      extensionDirs: [],
      agentDef: { definition: { identity: "替不上去" } },
    }),
  ).rejects.toThrow(/不存在/);
});

/** 一个只声明记忆模块的扩展，写法与包外作者一致（逆序撤销、中途撞名先撤已注册的）。 */
function memoryPack(modules: readonly AnyMemory[]) {
  return publicDefineExtension({
    name: "test:companion-memory",
    hostAbiVersion: 1,
    inject: { memory: { service: PublicAgentMemory, required: true } },
    apply(ctx) {
      const memory = ctx.get(PublicAgentMemory);
      void ctx.effect({
        boundary: "turn",
        start: () => {
          const offs: (() => void)[] = [];
          try {
            for (const m of modules) offs.push(memory.module(m));
          } catch (e) {
            for (const off of offs.reverse()) off();
            throw e;
          }
          return { value: offs.length, dispose: () => { for (const off of [...offs].reverse()) off(); } };
        },
      });
    },
  });
}

const relationship: AnyMemory = {
  name: "relationship",
  mode: "indexed",
  path: "relationship/",
  budget: 25_000,
  fileBudget: 4096,
  instructions: "who this person is to you — shared history, how the relationship has changed",
  dream: true,
};

test("memory.builtin: false：内建三个不装，模块全部来自扩展（保留笔记 = 把导出的定义再注册一遍）", async () => {
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
    memory: { builtin: false },
    extensions: [{ entryId: "test:companion-memory", definition: memoryPack([relationship, notesMemory]) as never }],
  });
  running.push(echo);
  expect([...agentOf(echo).memory!.memories.keys()].sort()).toEqual(["memory", "relationship"]);
});

test("缺省（builtin 不给）：扩展注册的模块是**追加**，内建三个仍在", async () => {
  const echo = await createEcho({
    provider: scripted([textTurn("ok")]),
    allowNetwork: false,
    stateDir: join(await tmp(), "state"),
    extensionDirs: [],
    extensions: [{ entryId: "test:companion-memory", definition: memoryPack([relationship]) as never }],
  });
  running.push(echo);
  expect([...agentOf(echo).memory!.memories.keys()].sort()).toEqual(["agent", "memory", "relationship", "user"]);
});

/* ───────────── 记忆正文会话内冻结 × 续会话（2026-10-29；2026-11-13 起正文是 messages 载体的段，不在 system） ───────────── */

test("续上一段会话：记忆正文那条消息按此刻的记忆重取（完整内容，不进 system）；上个进程那条变化通知原样留在历史里，续上不再补", async () => {
  // 2026-11-03 起变化只发路径通知、不带内容：续上之后最前面那条就是此刻的全文，基线也重记了——
  // 历史里那条旧通知只说「那时变过」，不会被当成内容；没有新变化就不补。
  const seen: Context[] = [];
  const replies = ["一", "二", "三"];
  let next = 0;
  const dialect: Dialect = {
    api: "fake",
    async *request(_model, context) {
      // 提取从主对话分叉（带着 system）：按提取指令认，回一句空话，不吃主循环的脚本
      const extracting = JSON.stringify(context.messages).includes(EXTRACT_PROMPT_OPENING);
      const turn = extracting ? textTurn("Nothing to keep.") : (seen.push(context), textTurn(replies[next++] ?? "多余"));
      for (const ev of turn) yield structuredClone(ev);
    },
  };
  const provider = createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(dialect),
  });
  const shared = new InMemoryDir(); // 记忆的 user 层落在它的 memory/ 下，不碰开发机的 home
  const root = await tmp();
  const base = { provider, allowNetwork: false, sessionsRoot: root, sharedStore: shared, extensionDirs: [] };

  const first = await createEcho(base);
  await first.start();
  await first.agent.prompt("甲");
  await shared.write("memory/user.md", "偏好A");
  await first.agent.prompt("乙"); // 追加一条通知（user/user.md 变了）
  const id = first.agent.state.sessionId!;
  await first.stop();

  await shared.write("memory/user.md", "偏好B"); // 两个进程之间又变了
  const second = await createEcho({ ...base, sessionId: id });
  running.push(second);
  await second.start();
  await second.agent.prompt("丙");

  const last = seen[seen.length - 1]!;
  const texts = last.messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
  // 完整的现行内容在对话最前面那条消息里，不在 system 里；它不落 session，所以续上的历史里也没有上个进程的那份。
  // 记忆正文（`memory-contents` 段）与变化通知都是环境消息，出门包在来源标签里（2026-11-15）
  const CONTENT_OPENING = "<environment source=\"memory-contents\">\n# Memory contents";
  expect(texts[0]!.startsWith(CONTENT_OPENING)).toBe(true);
  expect(texts[0]).toContain("偏好B");
  expect(last.systemPrompt).not.toContain("偏好B");
  expect(texts.filter((t) => t.startsWith(CONTENT_OPENING))).toHaveLength(1);
  const notices = texts.filter((t) => t.startsWith("<environment source=\"memory\">\nMemory files changed"));
  expect(notices).toHaveLength(1); // 上个进程那条，原样还在；续上没有新变化，不补
  expect(notices[0]).toContain("added: user/user.md"); // 冻结那一刻它还不存在
  expect(notices[0]).not.toContain("偏好A"); // 通知不带内容
  expect(texts[texts.length - 1]).toBe("丙");
});

test("续上一段会话：提取不回头看上个进程的历史——上个进程退出前已经补看过，续上之后只从续上之后说的看起", async () => {
  // 记的是提取指令那一条（接在主对话后面）：分叉出来的提取上文里本来就有整段历史，判据是它被要求从哪句看起
  const extractPrompts: string[] = [];
  const dialect: Dialect = {
    api: "fake",
    async *request(_model, context) {
      const instruction = context.messages.find((m) => JSON.stringify(m).includes(EXTRACT_PROMPT_OPENING));
      if (instruction !== undefined) extractPrompts.push(JSON.stringify(instruction));
      for (const ev of textTurn(instruction !== undefined ? "Nothing to keep." : "好的")) yield structuredClone(ev);
    },
  };
  const provider = createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(dialect),
  });
  const base = { provider, allowNetwork: false, sessionsRoot: await tmp(), sharedStore: new InMemoryDir(), extensionDirs: [] };

  const first = await createEcho(base);
  await first.start();
  await first.agent.prompt("上个进程说的：我们的测试一律用 bun 跑");
  const id = first.agent.state.sessionId!;
  await first.stop(); // 只说了一轮、没攒满：退出前补看一次
  expect(extractPrompts).toHaveLength(1);
  expect(extractPrompts[0]).toContain("«上个进程说的：我们的测试一律用 bun 跑»");

  const second = await createEcho({ ...base, sessionId: id });
  await second.start();
  await second.agent.prompt("续上之后说的：提交信息一律写中文");
  await second.stop();

  expect(extractPrompts).toHaveLength(2);
  expect(extractPrompts[1]).toContain("«续上之后说的：提交信息一律写中文»");
  expect(extractPrompts[1]).toContain("the last 2 messages"); // 上个进程那两条不在要看的范围里
});

/** 记忆提取的脚本化 provider：提取指令那条记下来；`failExtract()` 为真时提取以 provider 错误收场（循环不抛，游标不动）。 */
function extractRecordingProvider(failExtract: () => boolean): { provider: ReturnType<typeof createProvider>; extractPrompts: string[] } {
  const extractPrompts: string[] = [];
  const dialect: Dialect = {
    api: "fake",
    async *request(_model, context) {
      const instruction = context.messages.find((m) => JSON.stringify(m).includes(EXTRACT_PROMPT_OPENING));
      if (instruction !== undefined) {
        extractPrompts.push(JSON.stringify(instruction));
        if (failExtract()) {
          yield { type: "error", error: { source: "provider", code: "protocol", retryable: false, message: "提取那次挂了" } };
          return;
        }
      }
      for (const ev of textTurn(instruction !== undefined ? "Nothing to keep." : "好的")) yield structuredClone(ev);
    },
  };
  const provider = createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(dialect),
  });
  return { provider, extractPrompts };
}

test("没提取过的那截跨重启接着攒：上个进程的提取没跑完，续上之后从上个进程那句看起（此前续会话把游标直接设到末尾，那截就丢了）", async () => {
  let fail = true;
  const { provider, extractPrompts } = extractRecordingProvider(() => fail);
  const base = { provider, allowNetwork: false, sessionsRoot: await tmp(), sharedStore: new InMemoryDir(), extensionDirs: [] };

  const first = await createEcho(base);
  await first.start();
  await first.agent.prompt("上个进程说的：我们的测试一律用 bun 跑");
  const id = first.agent.state.sessionId!;
  await first.stop(); // 退出前补跑那次挂了：这段没被看过
  expect(extractPrompts).toHaveLength(1);

  fail = false;
  const second = await createEcho({ ...base, sessionId: id });
  await second.start();
  await second.agent.prompt("续上之后说的：提交信息一律写中文");
  await second.stop();

  expect(extractPrompts).toHaveLength(2);
  expect(extractPrompts[1]).toContain("«上个进程说的：我们的测试一律用 bun 跑»"); // 从盘上记的那里接着看
  expect(extractPrompts[1]).toContain("the last 4 messages");
});

test("退出前补提取到点：先中止它、等它停下，才卸记忆模块（此前只是不再等，卸完 builtin 它还在跑，写记忆被拒）（2026-11-17）", async () => {
  const clock = new FakeClock();
  let extractAborted = false;
  let abortedWhenUnmounted: boolean | null = null;
  let markStarted = (): void => {};
  const extractStarted = new Promise<void>((r) => {
    markStarted = r;
  });
  // 提取那次卡在模型调用上，只认中止
  const dialect: Dialect = {
    api: "fake",
    async *request(_model, context, options) {
      const extracting = context.messages.some((m) => JSON.stringify(m).includes(EXTRACT_PROMPT_OPENING));
      if (!extracting) {
        for (const ev of textTurn("好的")) yield structuredClone(ev);
        return;
      }
      markStarted();
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) return resolve();
        options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      extractAborted = true;
      yield { type: "error", error: { source: "provider", code: "aborted", retryable: false, message: "aborted" } };
    },
  };
  const provider = createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(dialect),
  });
  // 卸载探针：产品那一代比 builtin 先卸，卸它的那一刻提取应当已经停了
  const probeTool: ModelTool = { kind: "model", name: "unmount_probe", label: "探针", description: "卸载时记一笔", parameters: { type: "object", properties: {} }, execute: async () => toolOk("x") };
  const probe = defineExtension({
    name: "unmount-probe",
    hostAbiVersion: 1,
    inject: { tools: { service: AgentTools, required: true } },
    apply(ctx) {
      const tools = ctx.get(AgentTools);
      void ctx.effect({
        boundary: "turn",
        start: () => {
          const off = tools.register(probeTool);
          return {
            value: probeTool.name,
            dispose: () => {
              abortedWhenUnmounted = extractAborted;
              off();
            },
          };
        },
      });
    },
  });

  const echo = await createEcho({
    provider,
    allowNetwork: false,
    sessionsRoot: await tmp(),
    sharedStore: new InMemoryDir(),
    extensionDirs: [],
    extensions: [{ entryId: "unmount-probe", definition: probe }],
    clock,
  });
  running.push(echo);
  await echo.start();
  await echo.agent.prompt("以后提交前先跑一遍全量测试，别只跑窄的");

  const stopping = echo.stop();
  await extractStarted;
  clock.advance(DEFAULT_EXTRACT_DRAIN_MS); // 补提取到点
  // 修之前：到点不中止，Agent 收摊时的兜底补提取还会再等一个上限——再拨一次，好让旧代码也能收摊、断言给出红而不是挂住
  for (let i = 0; i < 50 && abortedWhenUnmounted === null; i++) await new Promise((r) => setTimeout(r, 10));
  clock.advance(DEFAULT_EXTRACT_DRAIN_MS);
  const stopped = await stopping;
  expect(abortedWhenUnmounted as boolean | null).toBe(true); // 只在闭包里赋值：TS 会把它收窄成 null
  expect(stopped).toEqual({ memory: { kind: "aborted" } }); // 2026-11-17：到点被中止如实交给宿主
});

/**
 * 0.12.0 的退出竞态夹具（2026-11-18）：后台提取第一次调用写事实 A，第二次调用卡住；`mode` 定卡住时理不理会取消。
 * 之后的每次提取调用：上一条是工具结果就收尾，否则写事实 B。记下每次提取调用、被拒的写入。
 */
function stopRaceProvider(mode: "cooperative" | "never"): {
  provider: ReturnType<typeof createProvider>;
  calls: () => number;
  rejected: () => number;
  hanging: Promise<void>;
} {
  let calls = 0;
  let rejected = 0;
  let markHanging = (): void => {};
  const hanging = new Promise<void>((r) => (markHanging = r));
  const dialect: Dialect = {
    api: "fake",
    async *request(_model, context, options) {
      const text = JSON.stringify(context.messages);
      if (!text.includes(EXTRACT_PROMPT_OPENING)) {
        for (const ev of textTurn("好的")) yield structuredClone(ev);
        return;
      }
      calls += 1;
      const at = context.messages.findLastIndex((m) => JSON.stringify(m).includes(EXTRACT_PROMPT_OPENING));
      // 线上形状：工具结果是 user 消息里的 tool_result 块。数这次提取指令之后被拒的写入
      rejected += (JSON.stringify(context.messages.slice(at + 1)).match(/is not inside any memory module/g) ?? []).length;
      const layer = /- memory \(([a-z]+)\/memory\//.exec(text)?.[1] ?? "user";
      const fact = (name: string, body: string) => ({ command: "create", path: `${layer}/memory/${name}.md`, file_text: `---\ndescription: ${body}\n---\n\n${body}` });
      let turn: ScriptedTurn;
      if (calls === 1) turn = toolTurn("a1", "memory", fact("fact-a", "事实 A：测试一律用 bun 跑"));
      else if (calls === 2) {
        markHanging();
        if (mode === "never") await new Promise<never>(() => {}); // 永不返回，也不理会取消
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) return resolve();
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "error", error: { source: "provider", code: "aborted", retryable: false, message: "aborted" } };
        return;
      } else if (JSON.stringify(context.messages.at(-1)).includes("tool_result")) turn = textTurn("记好了。");
      else turn = toolTurn(`b${calls}`, "memory", fact("fact-b", "事实 B：提交信息一律写中文"));
      for (const ev of turn) yield structuredClone(ev);
    },
  };
  const provider = createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(dialect),
  });
  return { provider, calls: () => calls, rejected: () => rejected, hanging };
}

const RACE_TURNS = ["以后我们的测试一律用 bun 跑，别再用 npm test 了", "提交信息一律写中文，别写英文", "合并之前先跑一遍全量测试"];

/** 共享记忆存储里的事实文件：文件名 → 正文。 */
async function factsIn(store: InMemoryDir): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const path of await store.list("")) {
    const name = path.split("/").at(-1)!;
    if (name.startsWith("fact-")) out[name] = (await store.read(path)) ?? "";
  }
  return out;
}

/** 会话目录里记下的 `memory_reviewed`：[from, through]。 */
async function reviewedIn(sessionsRoot: string, id: string): Promise<unknown[]> {
  const dir = new FileDir(join(sessionsRoot, id));
  const out: unknown[] = [];
  for (const name of (await dir.list("entries/")).sort()) {
    const entry = JSON.parse((await dir.read(name))!) as Record<string, unknown>;
    if (entry.kind === "memory_reviewed") out.push([entry.from, entry.through, entry.outcome]);
  }
  return out;
}

test("退出补提取到点之后，不再有提取写进卸掉的记忆模块（2026-11-18，0.12.0 的缺陷）：到点中止在跑的那次、清掉排着的补跑，此前还会再排一次、在卸载之后跑、写入全被拒；结局 aborted、游标不动，续会话再看一次补上", async () => {
  const clock = new FakeClock();
  const { provider, calls, rejected, hanging } = stopRaceProvider("cooperative");
  const sessionsRoot = await tmp();
  const sharedStore = new InMemoryDir();
  const base = { provider, allowNetwork: false, sessionsRoot, sharedStore, extensionDirs: [], clock };

  const first = await createEcho(base);
  await first.start();
  for (const line of RACE_TURNS) await first.agent.prompt(line); // 攒满三轮：后台提取写 A，卡在写 B 之前
  await hanging;
  const id = first.agent.state.sessionId!;
  const stopping = first.stop();
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); // 让补跑排进通道
  clock.advance(DEFAULT_EXTRACT_DRAIN_MS);
  expect(await stopping).toEqual({ memory: { kind: "aborted" } });
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); // 修之前：此刻还会冒出一次提取
  expect(calls()).toBe(2); // 到点之后一次都没再起
  expect(rejected()).toBe(0);
  expect(Object.keys(await factsIn(sharedStore))).toEqual(["fact-a.md"]);
  expect(await reviewedIn(sessionsRoot, id)).toEqual([]); // 没看完：游标不动

  const second = await createEcho({ ...base, sessionId: id });
  await second.start();
  await second.agent.prompt("周五下午不要发版");
  await second.agent.settleMemory();
  await second.stop();
  expect(rejected()).toBe(0);
  const facts = await factsIn(sharedStore);
  expect(Object.keys(facts).sort()).toEqual(["fact-a.md", "fact-b.md"]);
  expect(facts["fact-a.md"]).toContain("事实 A：测试一律用 bun 跑");
  expect(facts["fact-b.md"]).toContain("事实 B：提交信息一律写中文");
  expect(await reviewedIn(sessionsRoot, id)).toEqual([[0, 8, "completed"]]); // 续上那次把整段看完
});

test("provider 不理会取消、永不返回时，退出照样有界（2026-11-18）：到点不再等它，收摊返回 aborted，之后没有提取再起", async () => {
  const clock = new FakeClock();
  const { provider, calls, rejected, hanging } = stopRaceProvider("never");
  const sharedStore = new InMemoryDir();
  const echo = await createEcho({ provider, allowNetwork: false, sessionsRoot: await tmp(), sharedStore, extensionDirs: [], clock });
  await echo.start();
  for (const line of RACE_TURNS) await echo.agent.prompt(line);
  await hanging;
  const stopping = echo.stop();
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  clock.advance(DEFAULT_EXTRACT_DRAIN_MS);
  const outcome = await Promise.race([stopping, new Promise((r) => setTimeout(() => r("still waiting"), 3_000))]);
  expect(outcome).toEqual({ memory: { kind: "aborted" } });
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
  expect(calls()).toBe(2);
  expect(rejected()).toBe(0);
  expect(Object.keys(await factsIn(sharedStore))).toEqual(["fact-a.md"]);
});

test("Echo.stop() 返回退出补提取的结局（2026-11-17）：正常关闭不等于提取成了——跑完是 completed；没说话的段是 no_scope", async () => {
  const { provider } = extractRecordingProvider(() => false);
  const base = { provider, allowNetwork: false, sessionsRoot: await tmp(), sharedStore: new InMemoryDir(), extensionDirs: [] };
  const talked = await createEcho(base);
  await talked.start();
  await talked.agent.prompt("以后提交前先跑一遍全量测试，别只跑窄的");
  expect(await talked.stop()).toEqual({ memory: { kind: "completed", written: 0 } });

  const silent = await createEcho(base);
  await silent.start();
  expect(await silent.stop()).toEqual({ memory: { kind: "skipped", reason: "no_scope" } }); // 一个 run 都没跑过
});

test("createEcho 的 memory.extract.prompt / memory.dream.prompt 接到了内核（2026-11-17）：退出前补提取用产品给的提取指令，整理用产品给的整理写法", async () => {
  const extractPrompts: string[] = [];
  const dialect: Dialect = {
    api: "fake",
    async *request(_model, context) {
      const ours = context.messages.find((m) => JSON.stringify(m).includes("OUR-EXTRACT"));
      if (ours !== undefined) extractPrompts.push(JSON.stringify(ours));
      for (const ev of textTurn(ours !== undefined ? "Nothing to keep." : "好的")) yield structuredClone(ev);
    },
  };
  const provider = createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(dialect),
  });
  const dreamPrompt = (i: { scope: string }): string => `OUR-DREAM ${i.scope}`;
  const echo = await createEcho({
    provider,
    allowNetwork: false,
    sessionsRoot: await tmp(),
    sharedStore: new InMemoryDir(),
    extensionDirs: [],
    memory: { extract: { prompt: () => "OUR-EXTRACT: keep what matters" }, dream: { prompt: dreamPrompt } },
  });
  running.push(echo);
  await echo.start();
  await echo.agent.prompt("以后提交前先跑一遍全量测试，别只跑窄的");
  const memory = (agentOf(echo) as unknown as { memory: { dreamPromptFn: unknown } }).memory;
  expect(memory.dreamPromptFn).toBe(dreamPrompt);
  await echo.stop();
  expect(extractPrompts).toHaveLength(1);
  expect(extractPrompts[0]).toContain("OUR-EXTRACT: keep what matters");
});

test("/clear 之后再续会话：复盘下标越过 reset 之前那几条（它们还在会话里），续上之后不把看过的再看一遍", async () => {
  const { provider, extractPrompts } = extractRecordingProvider(() => false);
  const base = { provider, allowNetwork: false, sessionsRoot: await tmp(), sharedStore: new InMemoryDir(), extensionDirs: [] };

  const first = await createEcho(base);
  await first.start();
  await first.agent.prompt("旧话题：我们的测试一律用 bun 跑");
  await first.agent.reset(); // 只清内存、不写会话：续会话时这两条会回来
  await first.agent.prompt("新话题：提交信息一律写中文");
  const id = first.agent.state.sessionId!;
  await first.stop();
  expect(extractPrompts).toHaveLength(1);
  expect(extractPrompts[0]).toContain("«新话题：提交信息一律写中文»");

  const second = await createEcho({ ...base, sessionId: id });
  await second.start();
  expect(second.agent.state.messages).toHaveLength(4); // reset 前后的四条都回来了
  await second.agent.prompt("续上之后：发版前先看 CI");
  await second.stop();

  expect(extractPrompts).toHaveLength(2);
  expect(extractPrompts[1]).toContain("«续上之后：发版前先看 CI»");
  expect(extractPrompts[1]).toContain("the last 2 messages"); // 记的是落盘下标 4，不是内存下标 2
});

/* ───────────── 记忆的可调取值经 createEcho 接到 Agent（2026-11-12） ───────────── */

/** 记下提取与整理各发了几次请求：提取认指令开头，整理认它 prompt 的第一句。 */
function backgroundCountingProvider(): { provider: ReturnType<typeof createProvider>; counts: { extract: number; dream: number } } {
  const counts = { extract: 0, dream: 0 };
  const dialect: Dialect = {
    api: "fake",
    async *request(_model, context) {
      const text = JSON.stringify(context.messages);
      const background = text.includes(EXTRACT_PROMPT_OPENING) ? "extract" : text.includes("Consolidate the ") ? "dream" : null;
      if (background !== null) counts[background] += 1;
      for (const ev of textTurn(background !== null ? "Nothing to change." : "好的")) yield structuredClone(ev);
    },
  };
  const provider = createProvider({
    id: "scripted",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "fake" }],
    api: createProviderStreams(dialect),
  });
  return { provider, counts };
}

async function eventually(cond: () => boolean, ms = 3_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !cond()) await new Promise((r) => setTimeout(r, 10));
  return cond();
}

test("memory.extract 经 createEcho 接到 Agent：配了 everyTurns 1，一轮之后就提取（缺省要攒满三轮，第一轮不跑）", async () => {
  const { provider, counts } = backgroundCountingProvider();
  const echo = await createEcho({ provider, allowNetwork: false, sessionsRoot: await tmp(), sharedStore: new InMemoryDir(), extensionDirs: [], memory: { extract: { everyTurns: 1 } } });
  running.push(echo);
  await echo.start();
  await echo.agent.prompt("第一件事：我们的测试一律用 bun 跑");

  expect(await eventually(() => counts.extract > 0), "配了每轮都看，第一轮之后却没提取").toBe(true);
});

test("memory.dream 经 createEcho 接到 Agent：写入数与文件数两道给 0，回到 idle 就整理（缺省要写满 5 次、10 个文件）", async () => {
  const { provider, counts } = backgroundCountingProvider();
  const echo = await createEcho({ provider, allowNetwork: false, sessionsRoot: await tmp(), sharedStore: new InMemoryDir(), extensionDirs: [], memory: { dream: { minWritesSinceLast: 0, minFiles: 0 } } });
  running.push(echo);
  await echo.start();
  await echo.agent.prompt("好");

  expect(await eventually(() => counts.dream > 0), "门都放开了，回到 idle 却没整理").toBe(true);
});

test("memory.extract / memory.dream 配错：createEcho 当场报错，不回落到缺省", async () => {
  const base = { provider: scripted([textTurn("ok")]), allowNetwork: false, sessionsRoot: await tmp(), sharedStore: new InMemoryDir(), extensionDirs: [] };
  const failure = async (memory: Parameters<typeof createEcho>[0]["memory"]): Promise<string> => {
    try {
      running.push(await createEcho({ ...base, memory }));
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    return "";
  };
  expect(await failure({ extract: { maxTurns: 0 } })).toContain("memory.extract.maxTurns 必须是 ≥ 1 的整数");
  expect(await failure({ dream: { minFile: 3 } as never })).toContain("memory.dream 没有 'minFile' 这一项");
});

