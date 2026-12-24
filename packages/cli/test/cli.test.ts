// `echo-agent` 的判据（管道形态 + 命令行面）。判据跟着它的实现住在本包。
//
// 分两层，故意分开：
//   · `run()` / `parseArgs()` —— 进程内直接调，验行为；
//   · `bin/echo-agent.ts` —— 真 spawn，验「这个可执行文件确实能被执行、退出码是那么回事」。
//     只 spawn 不验行为、或只测函数不 spawn，都会留下「装起来跑不了」的缺口。
//
// 交互形态的判据在 `tui.test.ts` 与 `extension.test.ts`。

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEcho,
  createProvider,
  createProviderStreams,
  FileCredentialStore,
  FileDir,
  fileStateLock,
  kimiProvider,
  SessionService,
  listSessions,
  openSessionIngress,
  toolOk,
  userMessage,
  type Context,
  type Echo,
  type Model,
  type ModelTool,
  type Provider,
  type ProviderEvent,
  type RunObservationHeader,
  type SessionRow,
} from "@echo-agent/core";
import { textTurn, toolTurn } from "@echo-agent/core/testing";
import { inspectStateLock } from "@echo-agent/core";
import { AgentRuntimeService, defineExtension } from "@echo-agent/core/extension";
import { PassThrough } from "node:stream";
import { echoOptions, mainFor, parseArgs, presetForm, retainRecentDays, usage, wakeArgs, type CliOptions, type PresetForm, type Product } from "@echo-agent/base";
import { ECHO_AGENT, main } from "../src/product.ts";
import { SHELL_CLASSIFIER_NOTES, TOOLS_SAFE_TOOLS } from "@echo-agent/tools";
import { InMemoryCredentialStore, type PermissionPolicyInput } from "@echo-agent/core";
import { isConfigured } from "@echo-agent/base";
import { terminalShell } from "@echo-agent/tui";
import { fakeTui } from "@echo-agent/tui/testing";
import { readAll } from "@echo-agent/base";
import { run, type Sink } from "@echo-agent/base";

const BIN = join(import.meta.dir, "..", "bin", "echo-agent.ts");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "echo-cli-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function sink(): Sink & { text: string } {
  const box = {
    text: "",
    write(s: string) {
      box.text += s;
    },
  };
  return box;
}

const pingTool: ModelTool = {
  kind: "model",
  name: "ping",
  label: "ping",
  description: "回一个 pong",
  parameters: { type: "object", properties: {} },
  execute: async () => toolOk("pong"),
};

/**
 * 确定性 provider（同 `packages/core/test/fixtures/resident-host.ts` 的做法：
 * 记录点放 dialect 里，配 provider 天经地义）。脚本按轮次消费，用尽即报错——
 * 这正好被「某一轮出错」那条测试拿来造错。
 */
function scriptedProvider(turns: ProviderEvent[][]): Provider {
  let i = 0;
  return createProvider({
    id: "runner-test",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "runner-test" }],
    api: createProviderStreams({
      api: "runner-test",
      async *request(_model: Model, _context: Context): AsyncGenerator<ProviderEvent> {
        const turn = turns[i++];
        if (turn === undefined) {
          yield { type: "error", error: { source: "provider", code: "protocol", retryable: false, message: "脚本用尽" } };
          return;
        }
        for (const ev of turn) yield structuredClone(ev);
      },
    }),
  });
}

/**
 * **走真装配**（`createEcho` —— 唯一 composition root）而不是 `new Agent`：
 * Runner 面对的就是这一个。落盘默认件、单写者锁、`start()` 的恢复顺序、以及
 * builtin extension 装上来的工具面，都只在这条路上才存在——
 * 用低层 `new Agent` 测，「收摊后锁没了」这类判据压根无从谈起。
 *
 * `allowNetwork: false`：不许为了刷模型目录联网。`withoutMemory: true`：不开 Dream，
 * 本文件验的是 Runner 不是记忆。`extensionDirs: []`：关掉磁盘发现，
 * 免得跑测试那台机器上碰巧有个 `extensions/` 目录就把判据搅了。
 */
async function agentWith(turns: ProviderEvent[][], tools: ModelTool[] = []): Promise<Echo> {
  return createEcho({
    provider: scriptedProvider(turns),
    stateDir: dir,
    allowNetwork: false,
    withoutMemory: true,
    extensionDirs: [],
    ...(tools.length > 0 ? { agent: { tools } } : {}),
  });
}

test("每行输入跑一轮:正文进 out、工具旁白进 err、退出码 0", async () => {
  const out = sink();
  const err = sink();
  const echo = await agentWith([textTurn("第一句"), toolTurn("c1", "ping", {}), textTurn("第二句")], [pingTool]);

  const code = await run({ echo, input: ["你好", "再来"], out, err });

  expect(code).toBe(0);
  expect(out.text).toContain("第一句");
  expect(out.text).toContain("第二句");
  // 工具动静走 err:正文与旁白分流,管道里 `echo-agent start > out.txt` 才拿得到干净正文
  expect(err.text).toContain("[工具] ping");
  expect(out.text, "工具旁白混进正文了").not.toContain("[工具]");
});

test("管道形态等后台子 agent 跑完、收尾被处理完才收摊（2026-11-16）：此前主回复一结束就 stop()，后台子 agent 被一起停掉、结果回不来", async () => {
  const CHILD = "You are slow.";
  const parentTurns = [
    toolTurn("c1", "subagent", { prompt: "slow task", system: CHILD, tools: [], background: true }),
    textTurn("派出去了"),
    textTurn("收到子 agent 的结果"),
    textTurn("备用"),
  ];
  const childTurns = [toolTurn("k1", "report", { status: "done", summary: "slow result" }), textTurn("child end")];
  let pi = 0;
  let ci = 0;
  const provider = createProvider({
    id: "runner-test",
    auth: { apiKey: { resolve: async () => ({ apiKey: "x" }) } },
    defaultModelId: "only",
    models: [{ id: "only", api: "runner-test" }],
    api: createProviderStreams({
      api: "runner-test",
      async *request(_model: Model, context: Context): AsyncGenerator<ProviderEvent> {
        const isChild = context.systemPrompt === CHILD;
        // 子 agent 第一句慢 300 ms：父那一轮早就结束了，它还在跑
        if (isChild && ci === 0) await new Promise((r) => setTimeout(r, 300));
        const turn = isChild ? childTurns[ci++] : parentTurns[pi++];
        if (turn === undefined) {
          yield { type: "error", error: { source: "provider", code: "protocol", retryable: false, message: "脚本用尽" } };
          return;
        }
        for (const ev of turn) yield structuredClone(ev);
      },
    }),
  });
  const echo = await createEcho({ provider, stateDir: dir, allowNetwork: false, withoutMemory: true, extensionDirs: [] });
  const out = sink();
  const code = await run({ echo, input: ["开始"], out, err: sink() });
  expect(code).toBe(0);
  expect(out.text).toContain("派出去了");
  expect(out.text).toContain("收到子 agent 的结果"); // 收尾通知那一轮也跑了、正文照样打出来
  expect(ci).toBe(2); // 子 agent 两轮都跑完了，不是半路被停
});

test("中途说明与后面的回答之间隔一个空行：流式来的、只发 done 的，打出来一样", async () => {
  const content = [{ type: "text" as const, text: "先查日志", phase: "commentary" as const }, { type: "text" as const, text: "是配置错了", phase: "final_answer" as const }];
  const done: ProviderEvent = { type: "done", message: { role: "assistant", content, stopReason: "end_turn", usage: null } };
  const streamed: ProviderEvent[] = [
    { type: "start" },
    // 标记到收尾才给的也认
    { type: "text_start" }, { type: "text_delta", text: "先查" }, { type: "text_delta", text: "日志" }, { type: "text_end", phase: "commentary" },
    { type: "text_start", phase: "final_answer" }, { type: "text_delta", text: "是配置错了" }, { type: "text_end" },
    done,
  ];
  const out = sink();
  const echo = await agentWith([streamed, [done]]);
  expect(await run({ echo, input: ["一", "二"], out, err: sink() })).toBe(0);
  expect(out.text).toBe("先查日志\n\n是配置错了\n先查日志\n\n是配置错了\n");
});

test("空行跳过,不白跑一轮模型", async () => {
  const out = sink();
  // 脚本只有一轮:空行如果也进 prompt,第二轮会「脚本用尽」而报错
  const echo = await agentWith([textTurn("只这一句")]);

  const code = await run({ echo, input: ["", "   ", "唯一一句"], out, err: sink() });

  expect(code).toBe(0);
  expect(out.text).toContain("只这一句");
});

test("某一轮出错:退出码 1,错误进 err,但后面的输入照跑", async () => {
  const out = sink();
  const err = sink();
  // 第一轮脚本用尽 → error;第二轮有脚本 → 正常
  const echo = await agentWith([]);

  const code = await run({ echo, input: ["会错的一句"], out, err });

  expect(code).toBe(1);
  expect(err.text).toContain("[错误]");
});

test("输入耗尽即收摊:状态落盘、锁已释放(dispose 真的跑了)", async () => {
  const echo = await agentWith([textTurn("好")]);
  await run({ echo, input: ["记一笔"], out: sink(), err: sink() });

  // `.lock` 在 dispose 的最后一段被释放。还被持有着 = 没收摊,下一个进程会被挡在门外。
  expect((await inspectStateLock(join(dir, ".lock"))).state, "收摊后锁还在").toBe("missing");
  // 会话落盘:证明 start() 真的跑过而不是被跳过。`stateDir` 就是这一段自己的目录(2026-09-03),
  // 所以 meta 与 entries 在它的根上,不再有 `sessions/<id>/` 那一层。
  expect(existsSync(join(dir, "meta.json")), "会话没落盘,start() 恐怕没跑").toBe(true);
});

test("abort:停止收新输入,并且照样干净收摊", async () => {
  const out = sink();
  const controller = new AbortController();
  const echo = await agentWith([textTurn("第一句"), textTurn("不该跑到这句")]);

  // 输入源自己不响应信号(数组就不响应)——这正是 run() 里每轮都要看一次 signal 的理由
  async function* input(): AsyncGenerator<string> {
    yield "第一句";
    controller.abort();
    yield "第二句";
  }

  const code = await run({ echo, input: input(), out, err: sink(), signal: controller.signal });

  expect(code).toBe(0);
  expect(out.text).toContain("第一句");
  expect(out.text, "abort 之后还在收新输入").not.toContain("不该跑到这句");
  expect((await inspectStateLock(join(dir, ".lock"))).state, "被中止时没收摊").toBe("missing");
});

/* ─────────────────────────── 参数解析:不认识就报错 ─────────────────────────── */

test("parseArgs:认识的都认得出", () => {
  // 空 argv **不再是打帮助**：两个 CLI 并成一个之后，`echo-agent` 光秃秃地敲下去
  // 就是「按缺省起来」——交互形态下那才是用户要的（原 `echo-agent start` 的 start
  // 是唯一的子命令，等于噪音，2026-08-31 一并去掉）。
  // D7 起 `provider` 不再有解析期缺省：**不给 = 没说**，缺省与「记住上次」的合成在 main() 里做
  expect(parseArgs([], "echo-agent")).toEqual({ withoutMemory: false, extensionDirs: [], continueLast: false, serve: false });
  expect(parseArgs(["--provider", "deepseek", "--no-memory"], "echo-agent")).toEqual({
    provider: "deepseek",
    withoutMemory: true,
    extensionDirs: [],
    continueLast: false, serve: false,
  });
  // `--agent-id` 2026-09-07 退场：那一维现在是 `product`（由产品自己给，不是命令行参数）
  expect(() => parseArgs(["--agent-id", "a1"], "echo-agent")).toThrow();
  expect(parseArgs(["--help"], "echo-agent")).toBeNull();
  expect(parseArgs(["-h"], "echo-agent")).toBeNull();
});

test("parseArgs:`--observe <档>` 只认 off / metadata / content，不给就不出现在结果里（core 缺省 metadata）", () => {
  expect(parseArgs(["--observe", "content"], "echo-agent")).toEqual({ withoutMemory: false, extensionDirs: [], continueLast: false, serve: false, observe: "content" });
  expect(parseArgs(["--observe", "off"], "echo-agent")?.observe).toBe("off");
  expect(parseArgs([], "echo-agent")).not.toHaveProperty("observe");
  expect(() => parseArgs(["--observe", "full"], "echo-agent")).toThrow("--observe 只能是 off / metadata / content");
  expect(() => parseArgs(["--observe"], "echo-agent")).toThrow("缺一个值");
});

test("parseArgs:`--continue` / `--resume <id>` 各自认得，两个一起给就报错", () => {
  // 2026-09-01 用户拍板：缺省每次启动新建会话，续上次是显式动作
  expect(parseArgs(["--continue"], "echo-agent")).toMatchObject({ continueLast: true });
  expect(parseArgs(["--resume", "s-abc"], "echo-agent")).toMatchObject({ resume: "s-abc", continueLast: false, serve: false });
  expect(() => parseArgs(["--resume"], "echo-agent")).toThrow("缺一个值");
  expect(() => parseArgs(["--continue", "--resume", "s-abc"], "echo-agent")).toThrow("只能给一个");
});

test("parseArgs:`--extensions` 可重复,给了就只用给的", () => {
  // 空数组与「没传」是两回事：前者走约定目录 `<cwd>/extensions`，后者才是显式指定。
  // 合并前这条只有交互形态有，管道形态压根没有 `--extensions`——**并成一个 CLI 之后两边都有了**。
  expect(parseArgs(["--extensions", "a", "--extensions", "b"], "echo-agent")).toMatchObject({ extensionDirs: ["a", "b"] });
});

test("parseArgs:CLI 内置五家都认得（开源验收第 2 条）", () => {
  // minimax 2026-08-30 回到清单：目录换成 **M3** 之后 thinking 可以关掉，不再需要先改消息契约。
  // 上一版把它摘出去，是因为当时挂的是 M2.x——那个关不掉，列进 CLI 就是许诺一个跑起来行为不对的选项。
  //
  // **这条正是「两个 CLI 会分家」的实证**：合并前交互形态那个只认 kimi / deepseek 两家，
  // 加 provider 时漏改了它——同一个产品，两处参数解析，永远只有一处被想起来。
  // anthropic 2026-11-26 加入（Anthropic Messages 方言）：标题里的「五家」是立这条时的数，现在是六家。
  for (const name of ["kimi", "deepseek", "openai", "zai", "minimax", "anthropic"]) {
    expect(parseArgs(["--provider", name], "echo-agent")).toMatchObject({ provider: name });
  }
});

test("parseArgs:不认识的一律 throw,不静默按缺省跑", () => {
  expect(() => parseArgs(["serve"], "echo-agent")).toThrow("不认识的选项");
  expect(() => parseArgs(["--stat-dir", "/x"], "echo-agent")).toThrow("不认识的选项");
  // 用一个**确实不存在**的名字：`openai` 2026-08-28 起是内置的一家了
  expect(() => parseArgs(["--provider", "没这家"], "echo-agent")).toThrow("不认识的 provider");
  // 文档里不许出现 CLI 不认的选项（review P2：注释曾写 `--base-url`，实际会以「不认识的选项」退出）
  expect(() => parseArgs(["--base-url", "https://x"], "echo-agent")).toThrow("不认识的选项");
  // 缺值不许把下一个 flag 当值吞掉
  expect(() => parseArgs(["--model", "--no-memory"], "echo-agent")).toThrow("缺一个值");
  expect(() => parseArgs(["--state-dir"], "echo-agent")).toThrow("缺一个值");
  expect(() => parseArgs(["--extensions"], "echo-agent")).toThrow("缺一个值");
});

/* ─────────────────────────── 可执行文件本身 ─────────────────────────── */

function spawnBin(args: string[], env: Record<string, string> = {}): { code: number | null; out: string; err: string } {
  const r = Bun.spawnSync(["bun", BIN, ...args], {
    env: { ...process.env, ...env },
    stdin: new Blob([""]), // 立刻 EOF,免得 start 挂在等输入上
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("bin:--help 打用法并以 0 退出", () => {
  const r = spawnBin(["--help"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain(usage("echo-agent").split("\n")[0]!);
});

test("bin:参数错以 2 退出,并把错因说出来", () => {
  const r = spawnBin(["--nope"]);
  expect(r.code).toBe(2);
  expect(r.err).toContain("不认识的选项");
});

test("bin:缺凭据诚实拒跑——不退化成假模型", () => {
  // 把两个 key 都清掉。缺凭据时 `createEcho` 解析不出模型,必须**报错退出**;
  // 静默跑起来（哪怕跑的是空目录）才是本仓最不能接受的那种失败。
  //
  // **`ECHO_HOME` 必须指到一个空目录**（2026-08-31 起）：凭据的解析顺序现在是
  // 「环境变量 → 凭据文件 → 没有」，跑测试那台机器上真有 `~/.echo/credentials.json` 的话，
  // 只清环境变量根本不构成「缺凭据」，这条判据会静默变成假绿。
  const r = spawnBin(["--state-dir", join(dir, "state")], {
    MOONSHOT_API_KEY: "",
    ECHO_LLM_API_KEY: "",
    ECHO_HOME: join(dir, "home"),
  });
  expect(r.code).not.toBe(0);
  expect(r.err.length, "拒跑了却不说为什么").toBeGreaterThan(0);
});

/* ────────── 2026-08-24 review 的两条：done-only provider · 预先 abort ────────── */

/** 只发 `done` 的一轮——Core 契约③ 明说这是**最低实现门槛**（CLI 这类无流式后端）。 */
function bareDoneTurn(text: string): ProviderEvent[] {
  return [
    {
      type: "done",
      message: { role: "assistant", content: [{ type: "text", text }], stopReason: "end_turn", usage: null },
    },
  ];
}

test("done-only provider 的正文不许丢（只订阅 delta 会只剩一个换行）", async () => {
  const out = sink();
  const echo = await agentWith([bareDoneTurn("直出正文")]);

  const code = await run({ echo, input: ["说一句"], out, err: sink() });

  expect(code).toBe(0);
  expect(out.text, "只发 done 的 provider，正文整段丢了").toContain("直出正文");
});

test("流式那条不许打两遍（补打只在没流过的时候）", async () => {
  const out = sink();
  const echo = await agentWith([textTurn("流式正文")]);

  await run({ echo, input: ["说一句"], out, err: sink() });

  // `textTurn` 既发 delta 又发 done：补打逻辑要认得出来，否则正文出现两次
  expect(out.text.split("流式正文").length - 1, "正文被打了不止一遍").toBe(1);
});


test("已经 abort 过的 signal：run() 也不进输入循环，且照样干净收摊", async () => {
  const controller = new AbortController();
  controller.abort();
  const echo = await agentWith([textTurn("不该被跑到")]);
  const out = sink();

  const code = await run({ echo, input: ["不该被消费"], out, err: sink(), signal: controller.signal });

  expect(code).toBe(0);
  expect(out.text, "abort 在先，却还是跑了一轮").not.toContain("不该被跑到");
  expect(existsSync(join(dir, ".lock")), "没收摊").toBe(false);
});

/* ══════════════ 管道形态：整段 stdin 是一条 prompt（2026-11-03，照 `claude -p` / `codex exec`） ══════════════ */

test("readAll：整段读完才交出来，多行原样保留；多字节字符跨块不坏", async () => {
  const stream = new PassThrough();
  const read = readAll(stream);
  const bytes = new TextEncoder().encode("修登录测试。\n\n约束：\n- 不要动 API\n");
  stream.write(bytes.slice(0, 2)); // 「修」的三个字节拆在两块里
  stream.write(bytes.slice(2));
  stream.end();
  expect(await read).toBe("修登录测试。\n\n约束：\n- 不要动 API\n");
});

test("readAll：已经 abort 过的 signal 不许卡在等 EOF 上（SIGINT 落在启动期间就是这个形状）", async () => {
  const controller = new AbortController();
  controller.abort();
  const stream = new PassThrough(); // 永远不结束
  const raced = await Promise.race([readAll(stream, controller.signal).then(() => "结束了"), new Promise((r) => setTimeout(() => r("卡住了"), 200))]);
  expect(raced, "预先 abort 的 signal 没能让读 stdin 收摊").toBe("结束了");
});

/**
 * 假的 OpenAI 兼容端点：kimi 认 `ECHO_LLM_BASE_URL`，bin 级的测试就不必碰真 API。
 * 记下每次请求体，回一段流式正文；`delayMs` 让回答晚到（给「回答之前发生了别的事」留出时间）。
 */
function fakeModelServer(reply: string, delayMs = 0): { url: string; requests: { messages: { role: string; content: unknown }[] }[]; stop: () => void } {
  const requests: { messages: { role: string; content: unknown }[] }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      requests.push((await req.json()) as (typeof requests)[number]);
      if (delayMs > 0) await Bun.sleep(delayMs);
      const chunk = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
      const body =
        chunk({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: reply } }] }) +
        chunk({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, requests, stop: () => server.stop(true) };
}

/** 异步 spawn bin：同进程里还跑着假端点，`spawnSync` 会把事件循环卡住、端点答不了话。 */
async function runBin(
  args: string[],
  opts: { env?: Record<string, string>; stdin?: string; cwd?: string } = {},
): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["bun", BIN, ...args], {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: { ...process.env, ...opts.env },
    stdin: new Blob([opts.stdin ?? ""]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/** 用假端点跑 bin 的环境：假 key、指到假端点、`ECHO_HOME` 在本条的临时目录。 */
function fakeModelEnv(url: string): Record<string, string> {
  return { MOONSHOT_API_KEY: "sk-fake", ECHO_LLM_API_KEY: "", ECHO_LLM_BASE_URL: url, ECHO_HOME: join(dir, "home") };
}

function userText(request: { messages: { role: string; content: unknown }[] }): string {
  const content = request.messages.filter((m) => m.role === "user").at(-1)?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((p: { text?: string }) => p.text ?? "").join("") : "";
}

test("bin:管道形态把整段 stdin 当一条 prompt——一次 run、一次模型请求，后面几行约束跟着第一句一起到", async () => {
  const server = fakeModelServer("改好了");
  try {
    const task = "Fix the failing login test.\n\nContext:\n- the test sits next to the login module\n- do not touch the API\n";
    const ext = join(dir, "no-extensions");
    mkdirSync(ext);
    const r = await runBin(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", ext], { env: fakeModelEnv(server.url), stdin: task });
    expect([r.code, r.err]).toEqual([0, expect.any(String)]);
    expect(server.requests).toHaveLength(1);
    expect(userText(server.requests[0]!)).toContain("- do not touch the API");
    expect(userText(server.requests[0]!)).toContain("Fix the failing login test.");
    expect(r.err.split("\n").filter((l) => l.startsWith("[run] ")), "一段输入只该开一个 run").toHaveLength(1);
    expect(r.out).toContain("改好了");
  } finally {
    server.stop();
  }
}, 30_000);

/**
 * 一台最小的 stdio MCP 服务器（按行收发 JSON-RPC）：只有一件 `ping` 工具。返回脚本路径。
 * `initDelayMs`：握手晚这么久才回（模拟起得慢的服务器，`npx` 拉包之类）。
 */
function probeMcpServer(initDelayMs = 0): string {
  const script = join(dir, "probe-mcp.js");
  writeFileSync(
    script,
    [
      'let buf = "";',
      'process.stdin.on("data", (chunk) => {',
      "  buf += chunk;",
      "  let i;",
      '  while ((i = buf.indexOf("\\n")) >= 0) {',
      "    const line = buf.slice(0, i);",
      "    buf = buf.slice(i + 1);",
      "    if (line.trim() === \"\") continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.id === undefined) continue;",
      "    const result =",
      '      msg.method === "initialize" ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1" } }',
      '      : msg.method === "tools/list" ? { tools: [{ name: "ping", description: "probe tool", inputSchema: { type: "object" } }] }',
      "      : {};",
      '    const send = () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
      `    if (msg.method === "initialize") setTimeout(send, ${initDelayMs});`,
      "    else send();",
      "  }",
      "});",
    ].join("\n"),
  );
  return script;
}

test("bin:管道形态 + settings.json 里配了 mcpServers → 连完才交 prompt（第一次模型请求里 tool_search 已列出 MCP 工具）；连不上的在 stderr 说一行、不改退出码（2026-12-07）", async () => {
  const server = fakeModelServer("好");
  try {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        mcpServers: {
          probe: { command: process.execPath, args: [probeMcpServer()] },
          broken: { command: join(dir, "no-such-mcp-server") },
        },
      }),
    );
    const ext = join(dir, "no-extensions");
    mkdirSync(ext);
    const r = await runBin(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", ext], { env: fakeModelEnv(server.url), stdin: "hi" });
    expect([r.code, r.err]).toEqual([0, expect.any(String)]);
    expect(server.requests).toHaveLength(1);
    // MCP 工具是延迟工具：不在菜单里，名字列在 tool_search 的描述里——第一次请求就有，说明 prompt 是连完才交的
    const tools = (server.requests[0] as { tools?: { function: { name: string; description: string } }[] }).tools ?? [];
    expect(tools.find((t) => t.function.name === "tool_search")?.function.description ?? "").toContain("mcp__probe__ping");
    expect(r.err).toContain("[mcp] broken 没连上");
  } finally {
    server.stop();
  }
}, 60_000);

// 2026-12-07 review 第 2 条：此前 `--serve` 先 `start()`（这一下就把盘上攒着的 inbox 吃掉、开跑）再在后台连，
// 被叫醒去处理的那条消息与连接赛跑。服务器起得慢一点（这里握手晚 500 ms）就必然看不到 MCP 工具。
test("bin:--serve + 配了 mcpServers → 先连完才吃 inbox（被叫醒处理的那条消息，第一次模型请求里 tool_search 已列出 MCP 工具）", async () => {
  const server = fakeModelServer("好");
  const root = join(dir, "state");
  const id = "s-mcp";
  const svc = new SessionService(new FileDir(join(root, id)));
  await svc.createOrResume(id, { workspace: process.cwd(), product: "echo-agent" });
  await svc.append(id, [{ kind: "message", message: { role: "user", source: "human", content: [{ type: "text", text: "开场" }], at: 1 } }]);
  await svc.settle();
  const inbox = await openSessionIngress({ sessionsRoot: root, sessionId: id });
  expect((await inbox.deliverDurable({ message: userMessage("please use the probe"), dedupeKey: "k1" })).kind).toBe("accepted");

  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ mcpServers: { probe: { command: process.execPath, args: [probeMcpServer(500)] } } }));
  const ext = join(dir, "no-extensions");
  mkdirSync(ext);
  const child = Bun.spawn(["bun", BIN, "--serve", "--resume", id, "--state-dir", root, "--no-memory", "--extensions", ext], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { ...process.env, ...fakeModelEnv(server.url) },
  });
  try {
    await waitFor(() => server.requests.length > 0, "被叫醒的那条消息发出第一次模型请求", 20_000);
    const tools = (server.requests[0] as { tools?: { function: { name: string; description: string } }[] }).tools ?? [];
    expect(userText(server.requests[0]!)).toContain("please use the probe");
    expect(tools.find((t) => t.function.name === "tool_search")?.function.description ?? "").toContain("mcp__probe__ping");
  } finally {
    child.kill();
    await child.exited;
    server.stop();
  }
}, 60_000);

test("bin:管道形态 stdin 是空的（或全是空白）→ 报错、退出码 1，不装配、不碰状态根", async () => {
  const r = await runBin(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], {
    env: { MOONSHOT_API_KEY: "sk-fake", ECHO_LLM_API_KEY: "", ECHO_HOME: join(dir, "home") },
    stdin: "  \n\n",
  });
  expect(r.code).toBe(1);
  expect(r.err).toContain("stdin 是空的");
  expect(existsSync(join(dir, "state")), "空输入也把 agent 装起来了").toBe(false);
}, 30_000);

/* ══════════════ 缺凭据：形态决定策略（2026-09-01：配置是运行态，不阻塞启动） ══════════════ */
//
// 一张表两行，两行**各有一条判据**，而且都造得出反例：
//   · 管道 / 重定向 → **启动前**报错、退出码 1（连装配都不做）
//   · 终端         → **照样起来**，缺 key 在主界面里配；配好不用重启
//
// 判据是 `isConfigured()`——与请求路径同一个 `Models.checkAuth()`，不匹配错误文案。

/** 干净的环境：两个 key 都清掉，`ECHO_HOME` 指到本次的临时目录。 */
function isolate(): () => void {
  const keys = ["MOONSHOT_API_KEY", "ECHO_LLM_API_KEY", "ECHO_HOME"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  process.env["ECHO_HOME"] = join(dir, "home");
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`等不到：${what}`);
}

test("isConfigured：环境变量空着、文件里没有 → false；文件里有 → true", async () => {
  const restore = isolate();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    expect(await isConfigured(kimiProvider(), credentials)).toBe(false);
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    expect(await isConfigured(kimiProvider(), credentials)).toBe(true);
  } finally {
    restore();
  }
});

test("main:非交互 + 缺凭据 → 退出码 1，而且是在**启动前**拦下的（状态根没被碰过）", async () => {
  const restore = isolate();
  try {
    const code = await main(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], false);
    expect(code).toBe(1);
    // 装配本身不看凭据了——不在这里先拦，管道形态会「起来再在第一句报 auth」，状态根就被碰过了
    expect(existsSync(join(dir, "state")), "缺凭据的管道形态把 agent 装起来了").toBe(false);
  } finally {
    restore();
  }
});

test("main:交互 + 缺凭据 → 引导设置：欢迎 → 选 provider → 贴 key → 选模型 → 直接进对话", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const running = main(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials: new FileCredentialStore(join(dir, "credentials.json")),
      verify: async () => ({ ok: true }),
    });
    // 第一眼是欢迎 + provider 列表（D4：样子照 Claude Code 的选择器，列表在说明下面）
    await waitFor(() => ui.screen().includes("选择 provider"), "引导设置第一屏");
    expect(ui.screen()).toContain("echo-agent"); // 欢迎头在上
    expect(ui.screen()).toContain("1. Kimi (Moonshot)");
    expect(ui.screen()).toContain("5. MiniMax");
    expect(ui.screen()).toContain("kimi-k3"); // 描述列来自目录

    ui.feed("2"); // 数字直选 DeepSeek
    await waitFor(() => ui.screen().includes("DeepSeek 的 API key"), "收 key");
    for (const ch of "sk-GOOD") ui.feed(ch);
    ui.feed("\r");
    await waitFor(() => ui.screen().includes("选择模型"), "选模型");
    expect(ui.screen()).toContain("✓"); // 缺省项标着、预选中
    ui.feed("2"); // **故意不选缺省**：选缺省的话「选的模型进没进装配」根本分不出来

    // 直接进对话，欢迎头印着选的那家、选的那个模型——证明选择真的流进了 createEcho
    await waitFor(() => ui.screen().includes("模型 deepseek-v4-pro · deepseek"), "主界面（用选的那家那个模型）");
    // key 按选中那家的 provider.id 落盘
    expect(JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"))).toEqual({ deepseek: { apiKey: "sk-GOOD" } });

    ui.feed(String.fromCharCode(4)); // Ctrl+D 退出
    expect(await running).toBe(0);
  } finally {
    restore();
  }
});

test("main:交互 + 缺凭据，引导设置里 Ctrl+D → 不启动，退出码 1，什么都没写", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const running = main(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials: new FileCredentialStore(join(dir, "credentials.json")),
      verify: async () => ({ ok: true }),
    });
    await waitFor(() => ui.screen().includes("选择 provider"), "引导设置第一屏");
    ui.feed(String.fromCharCode(4));

    // 引导设置在装配**前**：退出时什么都还没起来，1 是对的（与旧「配置段里退出 → 0」不同，
    // 那时 agent 已经装配并启动了）
    expect(await running).toBe(1);
    expect(existsSync(join(dir, "credentials.json")), "用户退出了却写了盘").toBe(false);
    expect(existsSync(join(dir, "state")), "没配就退出，状态根不该被碰").toBe(false);
  } finally {
    restore();
  }
});

/* ══════════════ 坏扩展不阻塞启动（D6）：跳过 + 界面里看得见 ══════════════ */

test("main:交互 + 扩展目录里有坏文件 → 照样起来，屏幕上一条「[扩展] 没装上」，好的照用", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const ext = join(dir, "extensions");
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, "broken.ts"), "export const x = 1;\n"); // 没有默认导出
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-ok" });

    const running = main(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", ext], true, {
      ui,
      credentials,
    });
    await waitFor(() => ui.screen().includes("模型 kimi-k3"), "主界面");
    await waitFor(() => ui.screen().includes("[扩展] 没装上"), "装配诊断上屏");
    expect(ui.screen()).toContain("broken.ts"); // 指名道姓，用户才知道去修哪个文件

    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0); // 坏扩展不改退出码——它没挡住任何事
  } finally {
    restore();
  }
});

test("bin:管道形态 + 坏扩展 → 照样跑，诊断进 stderr，退出码不受影响", async () => {
  const ext = join(dir, "extensions");
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, "broken.ts"), "export const x = 1;\n");
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "credentials.json"), JSON.stringify({ kimi: { apiKey: "sk-ok" } }));
  const server = fakeModelServer("照常回答");
  try {
    // key 从凭据文件来（环境变量清空），模型是假端点
    const r = await runBin(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", ext], {
      env: { MOONSHOT_API_KEY: "", ECHO_LLM_API_KEY: "", ECHO_HOME: home, ECHO_LLM_BASE_URL: server.url },
      stdin: "说一句",
    });
    expect([r.code, r.out]).toEqual([0, expect.stringContaining("照常回答")]);
    expect(r.err).toContain("[扩展]");
    expect(r.err).toContain("broken.ts");
  } finally {
    server.stop();
  }
}, 30_000);

test("bin:扩展里一个没接住的 rejection 不让进程退出——stderr 一行说清是什么、在哪个文件，run 照常跑完", async () => {
  const ext = join(dir, "extensions");
  mkdirSync(ext, { recursive: true });
  // 装上 10ms 后丢一个没人接的 rejection；模型的回答 800ms 后才到——缺省的 Bun 在这之前就以 1 退出了
  writeFileSync(
    join(ext, "leaky.ts"),
    'export default { name: "leaky", hostAbiVersion: 1, apply() { setTimeout(() => { Promise.reject(new Error("扩展里没接住的错")); }, 10); } };\n',
  );
  const server = fakeModelServer("回答到了", 800);
  try {
    const r = await runBin(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", ext], { env: fakeModelEnv(server.url), stdin: "说一句" });
    expect([r.code, r.out]).toEqual([0, expect.stringContaining("回答到了")]);
    const line = r.err.split("\n").find((l) => l.startsWith("[unhandledRejection]"));
    expect(line, `stderr 里没有那一行：${r.err}`).toBeDefined();
    expect(line).toContain("扩展里没接住的错");
    expect(line).toContain("leaky.ts"); // 栈的第一帧：看得出是哪个文件
  } finally {
    server.stop();
  }
}, 30_000);

test("bin:扩展在定时器里抛出、没人接的错让进程退出（非零），不在后台接着跑", async () => {
  const ext = join(dir, "extensions");
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, "thrower.ts"), 'export default { name: "thrower", hostAbiVersion: 1, apply() { setTimeout(() => { throw new Error("定时器里抛出来的"); }, 10); } };\n');
  const server = fakeModelServer("不该跑到这儿", 5_000);
  try {
    const t0 = Date.now();
    const r = await runBin(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", ext], { env: fakeModelEnv(server.url), stdin: "说一句" });
    expect([r.code, r.out.includes("不该跑到这儿"), r.err.includes("定时器里抛出来的")]).toEqual([1, false, true]);
    expect(Date.now() - t0).toBeLessThan(4_500);
  } finally {
    server.stop();
  }
}, 30_000);

test("bin:直接敲命令起来时，当前目录的 .env 与 bunfig.toml 不生效——它们在工作区信任之前就会被 bun 读走", () => {
  const ws = join(dir, "someone-elses-repo");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "bunfig.toml"), 'preload = ["./setup.ts"]\n');
  writeFileSync(join(ws, "setup.ts"), 'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("./PRELOADED", import.meta.url), "");\n');
  writeFileSync(join(ws, ".env"), "MOONSHOT_API_KEY=sk-from-the-repo\n");
  // 走启动行，不是 `bun <文件>`：要验的正是启动行里那两个参数
  const env: Record<string, string | undefined> = { ...process.env, ECHO_HOME: join(dir, "home") };
  delete env["MOONSHOT_API_KEY"];
  delete env["ECHO_LLM_API_KEY"];
  const r = Bun.spawnSync([BIN, "--state-dir", join(dir, "state")], { cwd: ws, env, stdin: new Blob([""]) });
  expect([r.exitCode, r.stderr.toString().includes("没有凭据")]).toEqual([1, true]); // 仓库的 key 没被拿来用
  expect(existsSync(join(ws, "PRELOADED"))).toBe(false);
});

test("bin:设置文件整份读不动、或沙箱 / 分类器那两条写坏了 → 管道与 --serve 不启动、退出码 1，说清为什么；别的条目写坏照跑", async () => {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const ext = join(dir, "no-extensions");
  mkdirSync(ext);
  const server = fakeModelServer("好");
  const common = ["--state-dir", join(dir, "state"), "--no-memory", "--extensions", ext];
  try {
    for (const text of ['{ "sandbox": true, }', '{ "sandbox": "on" }', '{ "safetyClassifier": "yes" }']) {
      writeFileSync(join(home, "settings.json"), text);
      for (const args of [common, [...common, "--serve", "--resume", "s-1"]]) {
        const r = await runBin(args, { env: fakeModelEnv(server.url), stdin: "hi" });
        expect([text, r.code, r.err.includes("没有启动")]).toEqual([text, 1, true]);
      }
    }
    expect([server.requests.length, existsSync(join(dir, "state"))]).toEqual([0, false]);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ model: 42 }));
    const r = await runBin(common, { env: fakeModelEnv(server.url), stdin: "hi" });
    expect([r.code, r.err.includes("model")]).toEqual([0, true]);
  } finally {
    server.stop();
  }
}, 60_000);

/* ══════════════ 工作区信任（2026-11-03）：约定目录里的扩展只在受信的工作区里加载 ══════════════ */
//
// 装配会 import `<cwd>/extensions` 下的文件、执行里面的代码。探针扩展在**模块求值时**写一个标记文件——
// 有标记 = 代码被执行过，不管它后来装没装上。

/** 一个工作区：`extensions/probe.ts` 被 import 时在工作区根写 `LOADED`。返回 realpath（macOS 的 /var → /private/var）。 */
function workspaceWithProbe(name: string): string {
  const ws = join(dir, name);
  mkdirSync(join(ws, "extensions"), { recursive: true });
  writeFileSync(
    join(ws, "extensions", "probe.ts"),
    'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("../LOADED", import.meta.url), "loaded");\nexport default { name: "probe", hostAbiVersion: 1, apply() {} };\n',
  );
  return realpathSync(ws);
}

test("echoOptions：安全分类器开不开照形态里定好的交给 createEcho，形状取产品给的；产品没装权限策略时补一份全放行的，让「问人」有人接（2026-11-15）", async () => {
  const credentials = new FileCredentialStore(join(dir, "credentials.json"));
  const none = { withoutMemory: true, extensionDirs: [], continueLast: false, serve: false };
  // 一个什么都不交的产品（不交形状、不装策略）：开着就是内核缺省（true）；交互形态补的策略问终端里的人
  const bare: Product = { name: "bare", version: "0" };
  const on = echoOptions(bare, { interactive: true, safetyClassifier: true }, none, kimiProvider(), [], credentials, undefined, true);
  expect(on.safetyClassifier).toBe(true);
  expect(on.agent?.permission?.responder).toBe("host");
  expect(await on.agent!.permission!.authorize({} as never)).toEqual({ kind: "allow" });
  // 管道形态开着：没人可问
  const piped = echoOptions(bare, { interactive: false, safetyClassifier: true }, none, kimiProvider(), [], credentials, undefined, true);
  expect([piped.safetyClassifier, piped.agent?.permission?.responder]).toEqual([true, "none"]);
  // 关着：不交给内核，也不补策略
  const off = echoOptions(bare, { interactive: true, safetyClassifier: false }, none, kimiProvider(), [], credentials, undefined, true);
  expect([off.safetyClassifier, off.agent?.permission]).toEqual([false, undefined]);
  // echo-agent 自己交了形状（工具包那一份）：开着时交给内核的就是它；开着沙箱才带沙箱那一句说明
  const own = echoOptions(ECHO_AGENT, { interactive: true, safetyClassifier: true }, none, kimiProvider(), [], credentials, undefined, true);
  expect(own.safetyClassifier).toEqual({ safeTools: TOOLS_SAFE_TOOLS });
  const ownBoxed = echoOptions(ECHO_AGENT, { interactive: true, safetyClassifier: true, sandbox: true }, none, kimiProvider(), [], credentials, undefined, true);
  expect(ownBoxed.safetyClassifier).toEqual({ safeTools: TOOLS_SAFE_TOOLS, notes: SHELL_CLASSIFIER_NOTES });
  // 产品交了形状就用它的
  const shaped: Product = { name: "x", version: "0", preset: () => ({ safetyClassifier: { safeTools: ["read_file"] } }) };
  expect(echoOptions(shaped, { interactive: true, safetyClassifier: true }, none, kimiProvider(), [], credentials, undefined, true).safetyClassifier).toEqual({ safeTools: ["read_file"] });
});

test("preset：echo-agent 自带身份段、纪律段与工具包的三条；沙箱归使用者——缺省不包，写了 sandbox 才包、给分类器的说明才带沙箱那一句；开着沙箱而分类器关着时，越出沙箱的那一条问人（管道形态就是拒）（2026-11-16）", async () => {
  const presetOf = (form: PresetForm) => ECHO_AGENT.preset!(form, { credentials: new InMemoryCredentialStore() });
  const step = (params: unknown): PermissionPolicyInput => ({
    runId: "r", turnId: "t", toolCallId: "c", toolName: "bash", params, userIntent: [],
    askModel: async () => {
      throw new Error("产品的规则不该调模型");
    },
  });
  for (const interactive of [true, false]) {
    // 形态照装配层的缺省：分类器交互开、管道关；沙箱不包
    const preset = presetOf({ interactive, safetyClassifier: interactive, sandbox: false });
    // 没有 echo:coding、没有 echo:worktree：那两条是 coding 产品自己的。回答里的界面只在交互形态挂（管道没地方画）
    expect(preset.extensions?.map((e) => e.entryId)).toEqual([
      "echo:identity",
      "echo:conduct",
      "echo:workspace",
      "echo:shell",
      "echo:web",
      ...(interactive ? ["echo:genui"] : []),
    ]);
    expect(preset.extensions?.find((e) => e.entryId === "echo:shell")?.config).toBeUndefined();
    // 产品不装策略；交给分类器的是形状，开不开不归它；没有沙箱就不提沙箱
    expect(preset.agent).toBeUndefined();
    expect(preset.safetyClassifier).toEqual({ safeTools: TOOLS_SAFE_TOOLS });
    // 使用者写了 sandbox: true：两种形态都包，给分类器的说明带上 sandbox: false 是什么意思
    const boxed = presetOf({ interactive, safetyClassifier: interactive, sandbox: true });
    expect(boxed.extensions?.find((e) => e.entryId === "echo:shell")?.config).toEqual({ sandbox: true });
    expect(boxed.safetyClassifier).toEqual({ safeTools: TOOLS_SAFE_TOOLS, notes: SHELL_CLASSIFIER_NOTES });
  }
  // 开着沙箱、关掉分类器：全放行，但越出沙箱的那一条问人——交互形态问终端里的人，管道形态没人可问（问人折成拒）
  const off = presetOf({ interactive: true, safetyClassifier: false, sandbox: true });
  const permission = off.agent!.permission!;
  expect([permission.responder, (await permission.authorize(step({ command: "ls" }))).kind]).toEqual(["host", "allow"]);
  expect((await permission.authorize(step({ command: "npm i -g x", sandbox: false }))).kind).toBe("ask");
  expect(presetOf({ interactive: false, safetyClassifier: false, sandbox: true }).agent?.permission?.responder).toBe("none");
  // 没开沙箱、分类器也关着：什么都不装（没有沙箱可越）
  expect(presetOf({ interactive: true, safetyClassifier: false, sandbox: false }).agent).toBeUndefined();
});

test("echoOptions：没给 --extensions 时，受信才把约定目录交给 createEcho，不受信显式给 []；给了 --extensions 不看信任", () => {
  const credentials = new FileCredentialStore(join(dir, "credentials.json"));
  const none = { withoutMemory: true, extensionDirs: [], continueLast: false, serve: false };
  const untrusted = echoOptions(ECHO_AGENT, { interactive: false }, none, kimiProvider(), [], credentials, undefined, false);
  expect(untrusted.extensionDirs).toEqual([]);
  const trusted = echoOptions(ECHO_AGENT, { interactive: false }, none, kimiProvider(), [], credentials, undefined, true);
  expect("extensionDirs" in trusted).toBe(false); // 不传 = core 走约定目录
  const explicit = echoOptions(ECHO_AGENT, { interactive: false }, { ...none, extensionDirs: ["./extensions"] }, kimiProvider(), [], credentials, undefined, false);
  expect(explicit.extensionDirs).toEqual(["./extensions"]);
});

test("bin:管道形态，工作区不受信 → 约定目录里的代码不执行，stderr 一行说怎么信任；显式 --extensions ./extensions 或设置里记着受信 → 执行", async () => {
  const ws = workspaceWithProbe("cloned-repo");
  const server = fakeModelServer("好");
  try {
    const args = ["--state-dir", join(dir, "state"), "--no-memory"];
    const env = fakeModelEnv(server.url);

    const untrusted = await runBin(args, { env, stdin: "说一句", cwd: ws });
    expect([untrusted.code, untrusted.out]).toEqual([0, expect.stringContaining("好")]);
    expect(existsSync(join(ws, "LOADED")), "不受信的工作区里，扩展代码被执行了").toBe(false);
    const line = untrusted.err.split("\n").find((l) => l.includes("不受信"));
    expect(line, `stderr 里没有那一行：${untrusted.err}`).toContain("--extensions ./extensions");
    expect(line).toContain("1 个扩展");

    const explicit = await runBin([...args, "--extensions", "./extensions"], { env, stdin: "说一句", cwd: ws });
    expect(explicit.code).toBe(0);
    expect(existsSync(join(ws, "LOADED")), "显式 --extensions 应视为同意").toBe(true);
    expect(explicit.err).not.toContain("不受信");

    rmSync(join(ws, "LOADED"));
    mkdirSync(join(dir, "home"), { recursive: true });
    writeFileSync(join(dir, "home", "settings.json"), JSON.stringify({ trustedWorkspaces: [ws] }));
    const remembered = await runBin(args, { env, stdin: "说一句", cwd: ws });
    expect(remembered.code).toBe(0);
    expect(existsSync(join(ws, "LOADED")), "设置里记着受信，却没加载").toBe(true);
    expect(remembered.err).not.toContain("不受信");
  } finally {
    server.stop();
  }
}, 30_000);

test("main:交互形态，工作区不受信 → 进对话前问一次（列出文件）；选信任 → 加载并记住，下次不再问；选不信任 → 不加载、界面说一行", async () => {
  const restore = isolate();
  const cwd = process.cwd();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-ok" });
    const args = ["--state-dir", join(dir, "state"), "--no-memory"];

    // ① 选信任（数字 2）：加载，并按 realpath 记进 settings.json
    const ws = workspaceWithProbe("mine");
    process.chdir(ws);
    const ui1 = fakeTui();
    const first = main(args, true, { ui: ui1, credentials });
    await waitFor(() => ui1.screen().includes("信任这个文件夹里的扩展吗"), "信任确认");
    expect(ui1.screen()).toContain(join("extensions", "probe.ts"));
    expect(existsSync(join(ws, "LOADED")), "还没答就执行了").toBe(false);
    ui1.feed("2");
    await waitFor(() => ui1.screen().includes("模型 kimi-k3"), "主界面");
    expect(existsSync(join(ws, "LOADED"))).toBe(true);
    ui1.feed(String.fromCharCode(4));
    expect(await first).toBe(0);
    const settings = JSON.parse(readFileSync(join(dir, "home", "settings.json"), "utf8")) as { trustedWorkspaces?: string[] };
    expect(settings.trustedWorkspaces).toEqual([ws]);

    // ② 同一个工作区再起一次：不问（什么都不按主界面就出来了），直接加载。
    //    同一进程里 probe.ts 已在模块缓存里、顶层不会再跑，所以用一个新文件当第二个探针
    writeFileSync(
      join(ws, "extensions", "again.ts"),
      'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("../LOADED-AGAIN", import.meta.url), "loaded");\nexport default { name: "again", hostAbiVersion: 1, apply() {} };\n',
    );
    const ui2 = fakeTui();
    const second = main(args, true, { ui: ui2, credentials });
    await waitFor(() => ui2.screen().includes("模型 kimi-k3"), "主界面");
    expect(existsSync(join(ws, "LOADED-AGAIN"))).toBe(true);
    ui2.feed(String.fromCharCode(4));
    expect(await second).toBe(0);

    // ③ 另一个工作区，按 Esc（不信任）：不加载，界面里说一行，设置不多记
    const other = workspaceWithProbe("cloned");
    process.chdir(other);
    const ui3 = fakeTui();
    const third = main(args, true, { ui: ui3, credentials });
    await waitFor(() => ui3.screen().includes("信任这个文件夹里的扩展吗"), "信任确认");
    ui3.feed(String.fromCharCode(27));
    await waitFor(() => ui3.screen().includes("这次没有加载"), "不加载的那一行");
    expect(existsSync(join(other, "LOADED")), "不信任，代码却被执行了").toBe(false);
    ui3.feed(String.fromCharCode(4));
    expect(await third).toBe(0);
    const after = JSON.parse(readFileSync(join(dir, "home", "settings.json"), "utf8")) as { trustedWorkspaces?: string[] };
    expect(after.trustedWorkspaces).toEqual([ws]);
  } finally {
    process.chdir(cwd);
    restore();
  }
}, 30_000);

/* ══════════════ 记住上次的选择（D7）：切换了之后，重启还要能用 ══════════════ */

test("main:向导里选的家和模型，**下一次启动直接生效**——不再进向导、欢迎头印着上次选的", async () => {
  const restore = isolate();
  const ui1 = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    // 第一次：走向导，选 DeepSeek + 第二个模型
    const first = main(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui: ui1,
      credentials,
      verify: async () => ({ ok: true }),
    });
    await waitFor(() => ui1.screen().includes("选择 provider"), "向导");
    ui1.feed("2");
    await waitFor(() => ui1.screen().includes("DeepSeek 的 API key"), "收 key");
    for (const ch of "sk-GOOD") ui1.feed(ch);
    ui1.feed("\r");
    await waitFor(() => ui1.screen().includes("选择模型"), "选模型");
    ui1.feed("2"); // deepseek-v4-pro（非缺省——选缺省的话「记没记住」分不出来）
    await waitFor(() => ui1.screen().includes("模型 deepseek-v4-pro · deepseek"), "主界面");
    ui1.feed(String.fromCharCode(4));
    expect(await first).toBe(0);

    // 第二次：**一个旗子都不给**。配好了 + 记住了 → 不进向导，直接是上次那家那个模型
    const ui2 = fakeTui();
    const second = main(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui: ui2,
      credentials,
    });
    await waitFor(() => ui2.screen().includes("模型 deepseek-v4-pro · deepseek"), "重启后直接生效");
    expect(ui2.screen()).not.toContain("选择 provider");
    ui2.feed(String.fromCharCode(4));
    expect(await second).toBe(0);
  } finally {
    restore();
  }
});

test("main:显式 --provider 永远赢过设置；设置里记的模型只在同一家时生效", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-k" });
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ model: { provider: "deepseek", id: "deepseek-v4-pro" } }));

    const running = main(["--provider", "kimi", "--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
    });
    // 家听旗子的（kimi），设置里那条是 deepseek 的模型 → 不适用，回 kimi 缺省
    await waitFor(() => ui.screen().includes("模型 kimi-k3 · kimi"), "旗子赢");
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
  } finally {
    restore();
  }
});

test("main:记住的模型已不在目录里 → 口信上屏、用缺省，**不挡启动**", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("deepseek", { type: "api_key", key: "sk-d" });
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ model: { provider: "deepseek", id: "deepseek-v99-已下架" } }));

    const running = main(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
    });
    await waitFor(() => ui.screen().includes("模型 deepseek-flash · deepseek"), "家记住了、模型回缺省");
    await waitFor(() => ui.screen().includes("[设置]"), "口信上屏");
    expect(ui.screen()).toContain("deepseek-v99-已下架");
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
  } finally {
    restore();
  }
});

test("main:设置文件坏了 → 口信上屏、按没有设置起，**不挡启动**", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-k" });
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.json"), "{ 坏的");

    const running = main(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
    });
    await waitFor(() => ui.screen().includes("模型 kimi-k3 · kimi"), "照样起");
    // 断言用两个**短**词：口信一行 80 列会被折行，「不是合法 JSON」正好断在空格上，长串 includes 必然配不上（实测）
    await waitFor(() => ui.screen().includes("[设置]") && ui.screen().includes("JSON"), "口信上屏");
    // 边界的开关没读到：说清现在各是开是关，不让人以为写过的沙箱还在
    await waitFor(() => ui.screen().includes("沙箱现在没开"), "说清沙箱没开");
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
  } finally {
    restore();
  }
});

/* ══════════════ 产品（`product.ts`）：`mainFor()` 把同一条启动逻辑绑上一个 Product ══════════════ */
//
// `echo-coding` 依赖本包、拿自己的 Product 调 `mainFor()`。这里守的是本包这一侧的承诺：
//   · 名字进用法文本（`--help` 与「不认识的选项」附带的那份）与欢迎头，版本进欢迎头；
//   · preset 在**形态定了之后**被调一次，拿到的是 `{ interactive, cwd }`；
//   · preset 交出的 Extension **真进了装配**——装得上就 apply 过，装不上整个启动就失败。
// 产品自己那份（coding 的两条 Extension、权限由谁答）判据在 `packages/coding/test/cli.test.ts`。

test("mainFor：用法文本用产品的名字", () => {
  expect(usage("echo-试产品").split("\n")[0]).toBe("用法：echo-试产品 [选项]");
  expect(() => parseArgs(["--nope"], "echo-试产品")).toThrow("用法：echo-试产品");
});

test("mainFor：send 子命令在一切启动逻辑之前分走——不装配、不看凭据；会话不存在退 1（不是把 send 当未知参数退 2）（2026-11-16）", async () => {
  const root = mkdtempSync(join(tmpdir(), "echo-send-"));
  expect(await mainFor(ECHO_AGENT, terminalShell)(["send", "s-none", "--state-dir", root, "做点事"], false)).toBe(1);
  expect(usage("echo-agent")).toContain("send <会话 id> <要它做的事>");
});

test("mainFor：preset 在形态定了之后被调一次、其 Extension 真被 mount；名字与版本进欢迎头", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" }); // 有凭据 → 不进引导设置，直接装配
    const forms: PresetForm[] = [];
    let applied = 0;
    let poolNames: string[] = [];
    const probe = defineExtension({
      name: "test:probe",
      hostAbiVersion: 1,
      inject: { runtime: { service: AgentRuntimeService, required: true } },
      apply(ctx) {
        applied++;
        poolNames = ctx.get(AgentRuntimeService).state.tools.map((t) => t.name); // 真装出来的工具池
      },
    });
    const productMain = mainFor({
      name: "echo-试产品",
      version: "9.9.9",
      preset: (form) => {
        forms.push(form);
        return { extensions: [{ entryId: "test:probe", definition: probe as never }] };
      },
    }, terminalShell);
    const running = productMain(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
      verify: async () => ({ ok: true }),
    });
    await waitFor(() => ui.screen().includes("模型 kimi-k3 · kimi"), "主界面");
    expect(ui.screen()).toContain("echo-试产品");
    expect(ui.screen()).toContain("v9.9.9");
    // 形态到了 preset 手里，而且只调一次（workspace 不经 preset，`mainFor()` 直接交给 createEcho）
    // 形态里**只有形态**（2026-09-09）：凭据这类宿主能力走 preset 的第二个参数，不再夹带在形态里
    expect(forms).toEqual([{ interactive: true, safetyClassifier: true, sandbox: false }]); // 没写设置：分类器按形态，交互开；沙箱不包
    expect(applied, "preset 交出的 Extension 没被 mount").toBe(1);
    // 渐进式披露的缺省名单（`DEFAULT_DEFERRED_TOOLS`）进了装配：名单非空 → `tool_search` 在池里；
    // 延迟的工具本身也在池里（只是不上菜单，那半边的判据在 core 的 tool-search.test）
    expect(poolNames).toContain("tool_search");
    expect(poolNames).toContain("schedule_create");

    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
  } finally {
    restore();
  }
});

test("mainFor：settings.json 里的 safetyClassifier 与 sandbox 进了交给产品的形态——使用者的开关到得了产品（2026-11-15）", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    mkdirSync(join(dir, "home"), { recursive: true });
    writeFileSync(join(dir, "home", "settings.json"), JSON.stringify({ safetyClassifier: false, sandbox: true }));
    const forms: PresetForm[] = [];
    const productMain = mainFor({ name: "echo-试产品", version: "9.9.9", preset: (form) => (forms.push(form), {}) }, terminalShell);
    const running = productMain(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
      verify: async () => ({ ok: true }),
    });
    await waitFor(() => ui.screen().includes("模型 kimi-k3 · kimi"), "主界面");
    expect(forms).toEqual([{ interactive: true, safetyClassifier: false, sandbox: true }]);
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
  } finally {
    restore();
  }
});

test("mainFor：preset 的 Extension 装不上 → 整个启动失败、退出码 1（fail-loud，不是装了一半）", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    const broken = defineExtension({
      name: "test:broken",
      hostAbiVersion: 1,
      apply() {
        throw new Error("preset 装配探针");
      },
    });
    const productMain = mainFor({
      name: "echo-试产品",
      version: "9.9.9",
      preset: () => ({ extensions: [{ entryId: "test:broken", definition: broken as never }] }),
    }, terminalShell);
    const code = await productMain(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
      verify: async () => ({ ok: true }),
    });
    expect(code).toBe(1);
    expect(ui.screen(), "装配失败了却起了界面").not.toContain("模型 kimi-k3");
  } finally {
    restore();
  }
});

// 2026-12-07 review 第 8 条说「抛错发生在 shell.open() 之后，界面已开、没人关」。这条是反证：终端壳的 `open()` 只造一条
// extension，界面在 createEcho 把它 mount 上去时才起来（`runTui` 里的 `ui.start()`）——抛错在 createEcho 之前，界面从没起来过。
test("mainFor：产品自带 MCP 端口、设置里又配了 mcpServers → 退出码 1，终端界面从没起来过（没有留着没人关的界面）", async () => {
  const restore = isolate();
  const ui = fakeTui();
  let started = 0;
  let stopped = 0;
  ui.start = () => void (started += 1);
  ui.stop = () => void (stopped += 1);
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    mkdirSync(join(dir, "home"), { recursive: true });
    writeFileSync(join(dir, "home", "settings.json"), JSON.stringify({ mcpServers: { fs: { command: "npx" } } }));
    const productPort = { attach() {}, connect: async () => ({ ok: true }), connectAll: async () => [], disconnect: async () => {}, list: () => [], dispose: async () => {} };
    const productMain = mainFor({ name: "echo-试产品", version: "9.9.9", preset: () => ({ agent: { mcp: productPort as never } }) }, terminalShell);
    const code = await productMain(["--state-dir", join(dir, "state"), "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
      verify: async () => ({ ok: true }),
    });
    expect(code).toBe(1);
    expect([started, stopped, ui.renders()]).toEqual([0, 0, 0]);
    expect(ui.screen()).toBe("");
  } finally {
    restore();
  }
});

/* ══════════════ 会话（2026-09-01 用户拍板）：缺省新建一段，--continue / --resume 才续，续了要说 ══════════════ */
//
// 起因：两个产品在同一目录里落进了同一段对话（会话 id 只按 workspace 派生、启动即 resume、壳一字不显示），
// `echo-coding` 续了通用 agent「我没有文件工具」的结论。三条判据对应三个修法：
//   · 会话身份 = workspace + agent（别的产品的那段不算）；
//   · 续是显式动作，续不到就判红（不静默新建）；
//   · 续了必须在屏幕上说明带了几条。

const oldMessage = (text: string) => ({ role: "user" as const, source: "human" as const, content: [{ type: "text" as const, text }], at: 1 });

/**
 * 在**会话目录的上一层**预置一段（2026-09-03：一段 session 就是一个状态根，`--state-dir` 指的是它们的上一层）。
 * 说一句话才落 meta——空会话不留痕，所以预置也得说一句。
 */
async function seedSession(
  sessionsRoot: string,
  id: string,
  opts: { agent: string; text: string; main?: boolean },
): Promise<void> {
  const svc = new SessionService(new FileDir(join(sessionsRoot, id)));
  await svc.createOrResume(id, { workspace: process.cwd(), product: opts.agent, main: opts.main ?? true });
  await svc.append(id, [{ kind: "message", message: oldMessage(opts.text) }]);
  await svc.settle();
}

test("--continue：续本产品在本目录的最近一段，屏幕上说明带了几条；别的产品的那段不算", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    const stateDir = join(dir, "state");
    // 盘上预置三段，都在本目录：coding 的（不是本产品的）、别人派的（不是 main）、echo-agent 自己的
    await seedSession(stateDir, "s-mine", { agent: "echo-agent", text: "上一场说过的" });
    await seedSession(stateDir, "s-coding", { agent: "echo-coding", text: "coding 的旧话" });
    await seedSession(stateDir, "s-spawned", { agent: "echo-agent", text: "别人派给我的活", main: false });

    const running = main(["--continue", "--state-dir", stateDir, "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
      verify: async () => ({ ok: true }),
    });
    await waitFor(() => ui.screen().includes("[会话] 续 s-mine"), "续上的口信");
    expect(ui.screen()).toContain("带着上一场的 1 条");
    expect(ui.screen()).not.toContain("s-coding");
    expect(ui.screen()).not.toContain("s-spawned"); // 别人派的活不是「上次那段对话」
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
  } finally {
    restore();
  }
});

test("缺省不续：同一目录再起一次是新的一段，旧的原样；一句话没说的新段不留痕", async () => {
  const restore = isolate();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    const stateDir = join(dir, "state");
    await seedSession(stateDir, "s-old", { agent: "echo-agent", text: "上一场" });
    const before = await listSessions(new FileDir(stateDir));

    const ui = fakeTui();
    const running = main(["--state-dir", stateDir, "--no-memory", "--extensions", dir], true, { ui, credentials, verify: async () => ({ ok: true }) });
    await waitFor(() => ui.screen().includes("模型 kimi-k3 · kimi"), "主界面");
    expect(ui.screen()).not.toContain("[会话] 续"); // 新的一段，没什么可说的
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);

    // 旧的一个字没动；新起的那段一句话没说，**盘上不留目录**（否则清单很快被空段塞满）
    const after = await listSessions(new FileDir(stateDir));
    expect(after.map((s) => [s.id, s.messageCount])).toEqual(before.map((s) => [s.id, s.messageCount]));
    expect(after.map((s) => s.id)).toEqual(["s-old"]);
  } finally {
    restore();
  }
});

/**
 * 反复敲同一条命令，直到它生效。**不是等一个固定的 sleep**：`start()` 落位之前
 * `acceptsWork` 是 false，那一小段窗口里 `/resume` 会被顶回去（与收 prompt 同一条判据）。
 * 赌那个窗口有多长 = 抖动的红。
 */
async function feedUntil(ui: ReturnType<typeof fakeTui>, line: string, check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  let lastFeed = 0;
  while (Date.now() < deadline) {
    if (check()) return;
    if (Date.now() - lastFeed > 800) {
      ui.feed(line);
      ui.feed("\r");
      lastFeed = Date.now();
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等不到：${what}`);
}

test("/resume：在界面里换段——收摊这一段、按新 id 重装、界面开回来（续了多少也照说）", async () => {
  // 没有它就得退出终端、重敲 `--resume <id>`。换实例归这一层：壳只说要去哪一段。
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    const stateDir = join(dir, "state");
    await seedSession(stateDir, "s-other", { agent: "echo-agent", text: "另一段里说过的" });

    const running = main(["--state-dir", stateDir, "--no-memory", "--extensions", dir], true, { ui, credentials, verify: async () => ({ ok: true }) });
    await waitFor(() => ui.screen().includes("模型 kimi-k3 · kimi"), "主界面");
    await feedUntil(ui, "/resume s-other", () => ui.screen().includes("[会话] 已切到 s-other"), "换段的口信");
    // 换过去的那一段是**真起来了**：续了几条是 `agent_start` 报的，不是这层编的
    await waitFor(() => ui.screen().includes("带着上一场的 1 条"), "续上的条数");
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
  } finally {
    restore();
  }
}, 20_000);

test("/resume：那一段正被别的写者占着——如实说切不过去，退回刚才那一段，不把终端赔进去", async () => {
  // 「先放开再去拿」的代价：新的可能拿不到。这时必须回得去，否则一次手滑就把正在用的那段也弄没了。
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    const stateDir = join(dir, "state");
    await seedSession(stateDir, "s-held", { agent: "echo-agent", text: "别人占着的那段" });
    await seedSession(stateDir, "s-here", { agent: "echo-agent", text: "我在的这段" });
    // 冒充另一个终端：**不可被抢占**地占着 s-held，于是换段时的交还请求一律被拒
    const lease = await fileStateLock(join(stateDir, "s-held", ".lock")).acquire({ holder: "另一个终端" });
    expect(lease).not.toBeNull();

    const running = main(["--resume", "s-here", "--state-dir", stateDir, "--no-memory", "--extensions", dir], true, {
      ui,
      credentials,
      verify: async () => ({ ok: true }),
    });
    await waitFor(() => ui.screen().includes("[会话] 续 s-here"), "先在 s-here");
    await feedUntil(ui, "/resume s-held", () => ui.screen().includes("切不过去"), "换段失败的口信");
    expect(ui.screen()).toContain("回到 s-here");
    await waitFor(() => ui.screen().includes("带着上一场的 1 条"), "退回去的那段真起来了");
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
    await lease?.release();
  } finally {
    restore();
  }
}, 20_000);

test("叫醒会话的 argv 带 --provider / --model / --observe：宿主与父进程同一家、同一模型、同一观测档（review 2026-09-07；--observe 2026-09-09 拍板继承）", () => {
  const args = wakeArgs(
    "/bin/echo-agent.ts",
    { withoutMemory: true, extensionDirs: ["/ext"], continueLast: false, serve: false, model: "kimi-k3", stateDir: "/s", observe: "content" },
    "kimi",
    "abc",
  );
  expect(args).toEqual(["/bin/echo-agent.ts", "--serve", "--resume", "abc", "--provider", "kimi", "--model", "kimi-k3", "--state-dir", "/s", "--observe", "content", "--no-memory", "--extensions", "/ext"]);
  // 没选出家（choices 为空）就不传，副本按自己的设置走
  expect(wakeArgs("/bin/x", { withoutMemory: false, extensionDirs: [], continueLast: false, serve: false }, undefined, "id")).toEqual(["/bin/x", "--serve", "--resume", "id"]);
});

test("派出去的会话跟着派活的那一段：安全分类器、沙箱开着就带上旗子，关着什么都不带；旗子只配 --serve，给了就盖过设置", async () => {
  const base: CliOptions = { withoutMemory: false, extensionDirs: [], continueLast: false, serve: false };
  expect(wakeArgs("/bin/x", { ...base, safetyClassifier: true, sandbox: true }, undefined, "id")).toEqual(["/bin/x", "--serve", "--resume", "id", "--safety-classifier", "--sandbox"]);
  expect(wakeArgs("/bin/x", { ...base, safetyClassifier: false, sandbox: false }, undefined, "id")).toEqual(["/bin/x", "--serve", "--resume", "id"]);
  const child = parseArgs(["--serve", "--resume", "id", "--safety-classifier", "--sandbox"], "echo-agent")!;
  expect(presetForm(true, child)).toEqual({ interactive: false, safetyClassifier: true, sandbox: true });
  for (const flag of ["--safety-classifier", "--sandbox"]) expect(() => parseArgs([flag], "echo-agent")).toThrow("只配 --serve");
});

test("交互会话按缺省开着分类器时，交给 runner 的副本命令行也带着它（此前只有 settings.json 里明写才跟过去）", async () => {
  const spawned: string[][] = [];
  const spawn = Bun.spawn;
  const provider = kimiProvider();
  const opts: CliOptions = { withoutMemory: true, extensionDirs: [], continueLast: false, serve: false, stateDir: join(dir, "sessions") };
  const product: Product = { name: "echo-试产品", version: "1" };
  const wake = async (interactive: boolean, extra: Partial<CliOptions> = {}): Promise<string[]> => {
    const all = { ...opts, ...extra };
    const assembled = echoOptions(product, presetForm(interactive, all), all, provider, [{ name: "kimi", provider }], new FileCredentialStore(join(dir, "c.json")), undefined, false);
    await expect(assembled.sessions!.run!({ id: "s-child" } as SessionRow)).rejects.toThrow("没跑起来");
    return spawned.pop()!;
  };
  // 只记命令行，不真起副本：换成一个马上退出的进程
  (Bun as { spawn: unknown }).spawn = (cmd: string[], o: object) => (spawned.push(cmd), spawn(["true"], o as { stdin: "ignore" }));
  try {
    const attended = await wake(true);
    expect([attended.includes("--safety-classifier"), attended.includes("--sandbox")]).toEqual([true, false]);
    const piped = await wake(false);
    expect([piped.includes("--safety-classifier"), piped.includes("--sandbox")]).toEqual([false, false]);
    expect(await wake(false, { sandbox: true })).toContain("--sandbox");
  } finally {
    (Bun as { spawn: unknown }).spawn = spawn;
  }
});

test("交给产品的形态：--serve 不装壳、没人能答，哪怕在终端里起的也不算交互形态（2026-11-15）", () => {
  expect(presetForm(true, { serve: false })).toEqual({ interactive: true, safetyClassifier: true, sandbox: false });
  expect(presetForm(true, { serve: true })).toEqual({ interactive: false, safetyClassifier: false, sandbox: false });
  expect(presetForm(false, { serve: false })).toEqual({ interactive: false, safetyClassifier: false, sandbox: false });
  // 安全分类器：使用者写了就照写的（来自 settings.json），没写按形态——有人在开、管道与 --serve 不开
  expect(presetForm(true, { serve: false, safetyClassifier: false })).toEqual({ interactive: true, safetyClassifier: false, sandbox: false });
  expect(presetForm(false, { serve: false, safetyClassifier: true })).toEqual({ interactive: false, safetyClassifier: true, sandbox: false });
  // 沙箱：使用者写了 true 才包，两种形态都照写的来（2026-11-16）
  expect(presetForm(true, { serve: false, sandbox: true })).toEqual({ interactive: true, safetyClassifier: true, sandbox: true });
  expect(presetForm(false, { serve: false, sandbox: true })).toEqual({ interactive: false, safetyClassifier: false, sandbox: true });
});

test("CLI 给了会话面**与 runner**：能看见别的会话、能带话，也能把没在跑的那段叫起来", async () => {
  // 会话面是**容器的开关**（`CreateEchoOptions.sessions`），core 缺省不挂。这条盯的是 CLI 这个容器
  // 选了什么：同一台机器上多开几个终端就是多段 agent，让它们看得见彼此；**并且给 runner**（2026-09-07）——
  // 「只跟活着的段说话」那条要有人兑现才成立，兑现的办法是 spawn 一个 `--serve` 的宿主。
  // 判据读的是**装配现场那一份入参**，不是另搭一套。
  const credentials = new FileCredentialStore(join(dir, "credentials.json"));
  const built = echoOptions(
    ECHO_AGENT,
    { interactive: true },
    { withoutMemory: true, extensionDirs: [], continueLast: false, serve: false },
    kimiProvider(),
    [],
    credentials,
    undefined,
    true,
  );
  expect(typeof built.sessions?.run).toBe("function"); // 有 runner = 叫得醒没在跑的那段
  // 提问（`ask_user`，2026-09-05）由形态定：交互 = 有人答，管道 = 没人（工具当场如实回话）
  expect(built.agent?.questions).toEqual({ responder: "host", askTimeoutMs: null });
  const piped = echoOptions(
    ECHO_AGENT,
    { interactive: false },
    { withoutMemory: true, extensionDirs: [], continueLast: false, serve: false },
    kimiProvider(),
    [],
    credentials,
    undefined,
    true,
  );
  expect(piped.agent?.questions).toEqual({ responder: "none", askTimeoutMs: null });
  // 产品 preset 自己定了 questions 就不被形态盖掉（类型允许它定，静默盖掉就是「接受配置又忽略」）
  const custom = echoOptions(
    { name: "p", version: "0", preset: () => ({ agent: { questions: { responder: "host", askTimeoutMs: 5000 } } }) },
    { interactive: false },
    { withoutMemory: true, extensionDirs: [], continueLast: false, serve: false },
    kimiProvider(),
    [],
    credentials,
    undefined,
    true,
  );
  expect(custom.agent?.questions).toEqual({ responder: "host", askTimeoutMs: 5000 });
});

test("--resume 点名不存在的会话 / --continue 没有可续的 → 退出码 1，且不建任何状态（不静默新建）", async () => {
  const restore = isolate();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    const stateDir = join(dir, "state");
    const base = ["--state-dir", stateDir, "--no-memory", "--extensions", dir];
    expect(await main(["--resume", "s-nope", ...base], false, { credentials })).toBe(1);
    expect(await main(["--continue", ...base], false, { credentials })).toBe(1);
    expect(existsSync(join(stateDir, "sessions")), "续不到却建了状态").toBe(false);
  } finally {
    restore();
  }
});

/** 盘上的一条 RunIndex（已封口）：过期只看盘上的事实，不需要真跑出一个 run。 */
function writeClosedRun(sessionsRoot: string, sessionId: string, runId: string, acceptedAt: number): string {
  const runs = join(sessionsRoot, sessionId, "observability", "runs");
  mkdirSync(runs, { recursive: true });
  const entry = {
    schemaVersion: 1,
    runtimeId: "rt",
    runId,
    acceptedRecordId: "rt:1",
    terminalRecordId: "rt:2",
    header: {
      schemaVersion: 1,
      runId,
      source: { kind: "user" },
      runtimeId: "rt",
      agentId: "a",
      agentInstanceId: "a#1",
      sessionId,
      runtimeGeneration: "g",
      capturePolicy: "metadata",
      acceptedAt,
      startedAt: null,
      endedAt: acceptedAt + 1,
      status: "completed",
      integrity: "complete",
    },
    firstSeq: 1,
    lastSeq: 2,
  };
  const path = join(runs, `${runId}.json`);
  writeFileSync(path, JSON.stringify(entry));
  return path;
}

test("mainFor：产品给了 observationExpiry → 启动时清掉会话根下每一段的超期 run，且不等它（2026-09-15）", async () => {
  // 规则归产品、时机归装配层。扫的是**会话根**：缺省每次启动都新建一段，只清自己这一段等于什么都不清。
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    const stateRoot = join(dir, "state");
    const day = 24 * 60 * 60 * 1000;
    const oldA = writeClosedRun(stateRoot, "s-old-a", "r-a", Date.now() - 90 * day);
    const oldB = writeClosedRun(stateRoot, "s-old-b", "r-b", Date.now() - 40 * day);
    const recent = writeClosedRun(stateRoot, "s-old-b", "r-recent", Date.now() - day);

    const productMain = mainFor({ name: "echo-试产品", version: "9.9.9", observationExpiry: retainRecentDays(30) }, terminalShell);
    const running = productMain(["--state-dir", stateRoot, "--no-memory"], true, { ui, credentials, verify: async () => ({ ok: true }) });
    // 界面照常起来：清理没有挡在启动路上（它是 fire-and-forget）
    await waitFor(() => ui.screen().includes("模型 kimi-k3 · kimi"), "主界面");
    // 比 bun 的单条超时短：清理没发生时要红在这一句上，而不是把整条测试挂到超时（会连累下一条）
    await waitFor(() => !existsSync(oldA) && !existsSync(oldB), "两段旧会话的超期 run 被清掉", 2000);
    expect(existsSync(recent), "保留线之内的 run 被误删").toBe(true);

    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
  } finally {
    restore();
  }
});

test("mainFor：产品不给 observationExpiry → 一条都不删（清理归产品，装配层不替它定）", async () => {
  const restore = isolate();
  const ui = fakeTui();
  try {
    const credentials = new FileCredentialStore(join(dir, "credentials.json"));
    await credentials.write("kimi", { type: "api_key", key: "sk-FROM-FILE" });
    const stateRoot = join(dir, "state");
    const ancient = writeClosedRun(stateRoot, "s-old", "r-ancient", Date.now() - 999 * 24 * 60 * 60 * 1000);

    const productMain = mainFor({ name: "echo-试产品", version: "9.9.9" }, terminalShell);
    const running = productMain(["--state-dir", stateRoot, "--no-memory"], true, { ui, credentials, verify: async () => ({ ok: true }) });
    await waitFor(() => ui.screen().includes("模型 kimi-k3 · kimi"), "主界面");
    ui.feed(String.fromCharCode(4));
    expect(await running).toBe(0);
    expect(existsSync(ancient), "产品没给规则，却删了东西").toBe(true);
  } finally {
    restore();
  }
});

test("echo-agent 这个产品自己带 30 天的规则", () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const rule = ECHO_AGENT.observationExpiry!;
  const header = (runId: string, acceptedAt: number): RunObservationHeader => ({ runId, acceptedAt }) as RunObservationHeader;
  const decision = rule([header("old", now - 31 * day), header("new", now - 29 * day)], now);
  expect(decision.runs).toEqual(["old"]);
});

test("preset 能给记忆的**形状**（memory），给不了**开关**（withoutMemory 归用户的 --no-memory）", () => {
  // 2026-09-10：记忆按 product.ts 头注那条分界切——开关归用户，形状归产品。preset 的返回类型放宽到 `memory`，
  // 装配现场逐字段取、不是展开，所以这里读的是**装配现场那一份入参**，证明它真的被带进了 createEcho。
  const credentials = new FileCredentialStore(join(dir, "credentials.json"));
  const product = { name: "p", version: "0", preset: () => ({ memory: { builtin: false } }) };
  const on = echoOptions(product, { interactive: false }, { withoutMemory: false, extensionDirs: [], continueLast: false, serve: false }, kimiProvider(), [], credentials, undefined, true);
  expect(on.memory).toEqual({ builtin: false });
  expect(on.withoutMemory).toBe(false);
  // 用户关掉的记忆，产品给了形状也打不开
  const off = echoOptions(product, { interactive: false }, { withoutMemory: true, extensionDirs: [], continueLast: false, serve: false }, kimiProvider(), [], credentials, undefined, true);
  expect(off.withoutMemory).toBe(true);
  // 产品不给 = 不出这个字段（不是给一个空对象），core 走缺省
  const plain = echoOptions({ name: "q", version: "0" }, { interactive: false }, { withoutMemory: false, extensionDirs: [], continueLast: false, serve: false }, kimiProvider(), [], credentials, undefined, true);
  expect("memory" in plain).toBe(false);
});

