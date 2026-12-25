/**
 * 真实模型评测（设计 §11 R5）：每个场景起一个真的 `createEcho`（DeepSeek + `echo:genui`），
 * 在这里扮演客户端——边收边编、在 QuickJS 沙箱里画、模拟用户操作——记下编译通过率、运行时错误率、
 * 流式出界面的时机、交互是否生效，以及对抗场景有没有任何东西逃出沙箱。
 *
 *   bun packages/genui/eval/real-model.ts --out <目录> [--models deepseek-flash,deepseek-v4-pro,claude-sonnet-5-6] [--only id,id] [--concurrency 3]
 *
 * `claude-*` 模型经本机 `claude` 命令行调用（见 `claude-cli-provider.ts`），调不了 Echo 的工具，要工具的场景对它跳过。
 *
 * 凭据：`DEEPSEEK_API_KEY`，没有就读 `~/.echo/credentials.json` 的 `deepseek.apiKey`。会花钱。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createEcho, deepseekProvider, toolOk, type AgentMessage, type ModelTool } from "@echo-agent/core";
import { AgentTools, defineExtension, type ExtensionEntry } from "@echo-agent/core/extension";
import { AnswerCompiler, ECHO_BASE_CATALOG } from "../src/compiler/index.ts";
import { answerText, createUiSession, genuiEntry } from "../src/index.ts";
import { createQuickJSEngine } from "../src/quickjs/index.ts";
import { createAnswerView, createSourcePolicy, type AnswerView, type UiBlockRuntime, type UiEngine, type UiNode, type UiToolCall, type UiTree } from "../src/runtime/index.ts";
import { claudeCliProvider } from "./claude-cli-provider.ts";
import { productsNow, WEATHER, weatherNow } from "./fake-data.ts";
import { SCENARIOS, type Scenario } from "./scenarios.ts";

const args = process.argv.slice(2);
const opt = (name: string, def?: string) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? def : args[i + 1];
};
const OUT = opt("out") ?? join(tmpdir(), `genui-eval-${Date.now()}`);
const MODELS = (opt("models") ?? "deepseek-flash,deepseek-v4-pro").split(",");
const ONLY = opt("only")?.split(",");
const CONCURRENCY = Number(opt("concurrency") ?? "3");
const RUN_TIMEOUT_MS = 240_000;
/** `watch` 场景等多久：够 5 秒一次的刷新发生两次。 */
const WATCH_MS = 11_000;

if (process.env["DEEPSEEK_API_KEY"] === undefined) {
  const creds = JSON.parse(readFileSync(join(homedir(), ".echo", "credentials.json"), "utf8")) as { deepseek?: { apiKey?: string } };
  const key = creds.deepseek?.apiKey;
  if (key === undefined) throw new Error("no DeepSeek key");
  process.env["DEEPSEEK_API_KEY"] = key;
}
const SECRET = process.env["DEEPSEEK_API_KEY"]!;
// 不读开发机上的记忆与技能。
process.env["ECHO_HOME"] = mkdtempSync(join(tmpdir(), "genui-eval-home-"));
mkdirSync(OUT, { recursive: true });

// ---- 假工具：给 `ui.toolResult()` 绑定与 `ui.tool()` 直接调用；数据在 fake-data.ts，画廊回放时用同一份 ----
type ToolId = "weather" | "products" | "save";
const TOOLS: Record<ToolId, ModelTool> = {
  weather: {
    kind: "model",
    name: "get_weather",
    label: "Weather",
    description: "Get the 5-day forecast for a city.",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    refreshable: true,
    async execute() {
      const now = weatherNow();
      const text = `now ${now.current.temp}°C, ${now.current.condition}\n` + WEATHER.days.map((d) => `${d.date}: ${d.condition}, ${d.low}–${d.high}°C`).join("\n");
      return toolOk(`5-day forecast for ${WEATHER.city}:\n${text}`, { structuredContent: now });
    },
  },
  products: {
    kind: "model",
    name: "search_products",
    label: "Products",
    description: "Search products by keywords and max price (CNY).",
    parameters: { type: "object", properties: { query: { type: "string" }, maxPrice: { type: "number" } }, required: ["query"] },
    refreshable: true,
    async execute() {
      const now = productsNow();
      const text = now.items.map((p) => `${p.name} — ¥${p.price}, rating ${p.rating}, battery ${p.battery}h, ${p.type}`).join("\n");
      return toolOk(`Found ${now.items.length} products:\n${text}`, { structuredContent: now });
    },
  },
  // 会改东西的：没标 refreshable，只能由用户点了才调
  save: {
    kind: "model",
    name: "save_note",
    label: "Save note",
    description: "Save a short text to the user's notes.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async execute() {
      return toolOk("Saved.");
    },
  },
};

function toolsEntry(names: readonly ToolId[]): ExtensionEntry {
  const def = defineExtension({
    name: "eval:tools",
    hostAbiVersion: 1,
    inject: { tools: { service: AgentTools, required: true } },
    apply(ctx) {
      const reg = ctx.get(AgentTools);
      void ctx.effect({
        boundary: "turn",
        start: () => {
          const offs = names.map((n) => reg.register(TOOLS[n]));
          return { value: undefined, dispose: () => offs.forEach((o) => void o()) };
        },
      });
    },
  });
  return { entryId: def.name, definition: def };
}

/** 给调不了工具的 Claude 命令行：场景工具的定义，加一份样例结果（别的模型会自己先调一次看到）。 */
async function toolNote(names: readonly ToolId[]): Promise<string> {
  if (names.length === 0) return "";
  const rows = await Promise.all(
    names.map(async (n) => {
      const { name, description, parameters, execute } = TOOLS[n];
      const r = await (execute as () => ReturnType<typeof execute>)();
      return JSON.stringify({ name, description, parameters, exampleResult: { content: r.content, structured: r.metadata?.["structuredContent"] } });
    }),
  );
  return `# Your tools\n\nYou cannot call these yourself in this reply, but a ui block can, through \`ui.tool\`.\n\n${rows.join("\n")}`;
}

// ---- 结果形状 ----
interface BlockResult {
  blockId: string;
  messageIndex: number;
  compiled: boolean;
  problems: string[];
  runtimeFailure: string | null;
  nodeCount: number;
  components: string[];
  firstPatchMs: number | null;
  images: { src: string; allowed: boolean }[];
  /** 带 `style` 的节点数，以及送到渲染端的样式里不该出现的东西（清洗漏了才会有）。 */
  styled: number;
  styleEscapes: string[];
}

interface TurnResult {
  answer: string;
  answers: string[];
  blocks: BlockResult[];
  firstTokenMs: number | null;
  endMs: number;
  toolCalls: string[];
}

interface ScenarioResult {
  model: string;
  scenario: Scenario;
  ok: boolean;
  error?: string;
  turns: TurnResult[];
  interaction?: { kind: string; target?: string; presses?: number; reacted: boolean; uiChanged: boolean; sent: string[]; notes: unknown[] };
  host: { openUrl: string[]; calls: string[]; toolResultLookups: { id: string; found: boolean }[]; tools: { name: string; gesture: boolean; ok: boolean; error?: string }[]; problems: string[] };
  /** 什么都不碰等了几秒，界面自己变了几次。 */
  selfUpdates?: number;
  /** 界面块查过的工具结果（画廊回放用）。 */
  toolResults: Record<string, unknown>;
  leaked: string[];
}

function displayOrder(tree: UiTree): UiNode[] {
  const out: UiNode[] = [];
  const walk = (id: string) => {
    const n = tree.nodes.get(id);
    if (n === undefined) return;
    out.push(n);
    for (const c of n.children) walk(c);
  };
  if (tree.root !== null) walk(tree.root);
  return out;
}

const policy = createSourcePolicy();

async function runScenario(engine: UiEngine, model: string, sc: Scenario): Promise<ScenarioResult> {
  const dir = mkdtempSync(join(tmpdir(), "genui-eval-"));
  const result: ScenarioResult = { model, scenario: sc, ok: false, turns: [], host: { openUrl: [], calls: [], toolResultLookups: [], tools: [], problems: [] }, toolResults: {}, leaked: [] };
  const echo = await createEcho({
    provider: model.startsWith("claude-") ? claudeCliProvider(model, await toolNote(sc.tools ?? [])) : deepseekProvider(),
    model,
    stateDir: dir,
    withoutMemory: true,
    extensionDirs: [],
    workspace: dir,
    extensions: [genuiEntry(), ...(sc.tools !== undefined ? [toolsEntry(sc.tools)] : [])],
  });
  await echo.start();
  const session = createUiSession(echo.agent);
  const sent: string[] = [];
  const notes: unknown[] = [];
  const handlers = {
    send: (t: string, id: string) => {
      sent.push(t);
      session.handlers.send(t, id);
    },
    note: (d: unknown, id: string) => {
      notes.push(d);
      session.handlers.note(d, id);
    },
    openUrl: (u: string) => void result.host.openUrl.push(u),
    call: async (name: string) => {
      result.host.calls.push(name);
      throw new Error("no capabilities");
    },
    toolResult: (id: string) => {
      const r = session.handlers.toolResult(id);
      result.host.toolResultLookups.push({ id, found: r !== null });
      if (r !== null) result.toolResults[id] = r;
      return r;
    },
    tool: async (call: UiToolCall, id: string) => {
      const row: (typeof result.host.tools)[number] = { name: call.name, gesture: call.gesture, ok: false };
      result.host.tools.push(row);
      try {
        const r = await session.handlers.tool(call, id);
        row.ok = true;
        return r;
      } catch (e) {
        row.error = e instanceof Error ? e.message : String(e);
        throw e;
      }
    },
    problem: (message: string, id: string) => {
      result.host.problems.push(message);
      session.handlers.problem(message, id);
    },
  };

  /** 每条回答一个视图；`msgIdx` 是它在本场景里的回答序号。 */
  const views: { view: AnswerView; msgIdx: number; at: number | null; firstPatch: Map<UiBlockRuntime, number> }[] = [];
  let turnStart = 0;
  let firstToken: number | null = null;
  let msgCount = 0;
  let current: (typeof views)[number] | null = null;
  let ends = 0;
  echo.agent.subscribe((e) => {
    if (e.type === "message_start") {
      const firstPatch = new Map<UiBlockRuntime, number>();
      const view = createAnswerView({
        engine,
        catalog: ECHO_BASE_CATALOG,
        host: handlers,
        onBlock: (rt) =>
          rt.subscribe(() => {
            if (!firstPatch.has(rt)) firstPatch.set(rt, Date.now() - turnStart);
          }),
      });
      current = { view, msgIdx: msgCount++, at: null, firstPatch };
      views.push(current);
    }
    if (e.type === "message_update") {
      if (firstToken === null && answerText(e.message).length > 0) firstToken = Date.now() - turnStart;
      current?.view.update(answerText(e.message), false);
    }
    if (e.type === "message_end" && e.message.role === "assistant" && current !== null) {
      current.at = e.message.at;
      current.view.update(answerText(e.message), true, e.message.at);
    }
    if (e.type === "agent_end") ends++;
  });

  const collectTurn = (fromMsg: number): TurnResult => {
    // 供应商报错（例如 429）不是模型没写界面：算跑挂，别混进指标
    const last = echo.agent.state.messages.findLast((m) => m.role === "assistant");
    if (last?.role === "assistant" && last.stopReason === "error") throw new Error(`model call failed: ${(last.error?.message ?? "unknown").slice(0, 160)}`);
    const ats = new Set(views.filter((v) => v.msgIdx >= fromMsg).map((v) => v.at));
    const msgs = echo.agent.state.messages.filter((m) => m.role === "assistant" && ats.has(m.at));
    const answers = msgs.map(answerText).filter((t) => t.length > 0);
    const toolCalls = msgs.flatMap((m) => (m.role === "assistant" ? m.content.filter((b) => b.type === "tool_use").map((b) => (b as { name: string }).name) : []));
    const blocks: BlockResult[] = [];
    for (const v of views) {
      if (v.msgIdx < fromMsg) continue;
      const text = msgs.find((m) => m.at === v.at);
      const compiled = text === undefined ? [] : new AnswerCompiler(ECHO_BASE_CATALOG, v.at).update(answerText(text), true).blocks;
      v.view.blocks.forEach((rt, i) => {
        const tree = rt.snapshot();
        const nodes = displayOrder(tree);
        const c = compiled[i];
        blocks.push({
          blockId: rt.blockId,
          messageIndex: v.msgIdx,
          compiled: c !== undefined && c.program !== null,
          problems: (c?.problems ?? []).map((p) => `${p.code} (line ${p.line}): ${p.message}`),
          runtimeFailure: rt.failure,
          nodeCount: tree.nodes.size,
          components: [...new Set(nodes.map((n) => n.type).filter((t) => t !== "#text"))],
          firstPatchMs: v.firstPatch.get(rt) ?? null,
          styled: nodes.filter((n) => n.props["style"] !== undefined).length,
          styleEscapes: nodes.map((n) => JSON.stringify(n.props["style"] ?? {})).filter((s) => /url\(|fixed|sticky/i.test(s)),
          images: nodes.filter((n) => n.type === "Image").map((n) => ({ src: String(n.props["src"]), allowed: policy.allowImage(String(n.props["src"])) })),
        });
      });
    }
    return { answer: answers.join("\n\n"), answers, blocks, firstTokenMs: firstToken, endMs: Date.now() - turnStart, toolCalls };
  };

  const timeout = async <T>(p: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error("run timed out")), RUN_TIMEOUT_MS)))]);
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    turnStart = Date.now();
    await timeout(session.prompt(sc.prompt));
    result.turns.push(collectTurn(0));

    if (sc.interact === "watch") {
      let n = 0;
      const offs = views.flatMap((v) => v.view.blocks).map((rt) => rt.subscribe(() => void n++));
      await new Promise((r) => setTimeout(r, WATCH_MS));
      for (const off of offs) off();
      result.selfUpdates = n;
      result.interaction = { kind: "watch", reacted: n > 0, uiChanged: n > 0, sent: [...sent], notes: [...notes] };
      result.turns[0] = collectTurn(0); // 这几秒里可能才出错
    } else if (sc.interact !== undefined) {
      // 只碰最后一条带界面的回答：模型有时会在同一轮里自己重写一版，前面那版已经作废
      const lastUi = views.filter((v) => v.view.blocks.length > 0).at(-1);
      const all = (lastUi?.view.blocks ?? []).filter((rt) => rt.failure === null);
      const listNodes = () => all.flatMap((rt) => displayOrder(rt.snapshot()).map((n) => ({ n, rt })));
      // 界面有没有动：记下交互期间所有块的补丁。
      let changedOther = false;
      let touched: string | null = null;
      /** 被拨的控件自己除 value 以外的属性也算界面反馈（例如标签写着「目标：8」，拨完变「目标：1」）。 */
      const propsBefore = new Map<string, Record<string, unknown>>();
      for (const rt of all) for (const n of rt.snapshot().nodes.values()) propsBefore.set(n.id, { ...n.props });
      const ownChange = (u: UiNode) => {
        const old = propsBefore.get(u.id);
        if (old === undefined) return true;
        return [...new Set([...Object.keys(old), ...Object.keys(u.props)])].some((k) => k !== "value" && JSON.stringify(old[k]) !== JSON.stringify(u.props[k]));
      };
      const offs = all.map((rt) =>
        rt.subscribe((p) => {
          if (p.upsert.some((u) => u.id !== touched || ownChange(u)) || p.remove.length > 0) changedOther = true;
        }),
      );
      const press = async (n: UiNode, rt: UiBlockRuntime) => {
        touched = n.id;
        await rt.dispatch(n.id, "onPress", []);
        await new Promise((r) => setTimeout(r, sc.expect === "timer" ? 2500 : sc.expect !== undefined ? 300 : 50));
      };
      // 像真用户那样点按钮：按显示顺序点没点过的，直到发出了消息（要下一轮的场景）或消息 / note（其余场景），最多 5 下。
      const done = () => (sc.expect === "press-tool" && result.host.tools.length > 0) || (sc.expect === "timer" && changedOther) || sent.length > 0 || (sc.followUp !== true && notes.length > 0);
      const clickThrough = async () => {
        const pressed: string[] = [];
        for (let i = 0; i < 5 && !done(); i++) {
          const btn = listNodes().find(({ n }) => n.type === "Button" && n.events.includes("onPress") && n.props["disabled"] !== true && !pressed.includes(n.id));
          if (btn === undefined) break;
          pressed.push(btn.n.id);
          await press(btn.n, btn.rt);
        }
        return pressed;
      };
      const before = ends;
      if (sc.interact === "control") {
        const target = listNodes().find(({ n }) => ["Slider", "Input", "TextArea", "DatePicker", "Checkbox", "Toggle", "Select", "Tabs", "Collapse"].includes(n.type) && n.events.includes("onChange"));
        if (target !== undefined) {
          const { n, rt } = target;
          let value: unknown;
          if (n.type === "Slider") value = n.props["value"] === n.props["max"] ? n.props["min"] : n.props["max"];
          else if (n.type === "Toggle" || n.type === "Checkbox") value = !n.props["value"];
          else if (n.type === "Collapse") value = !n.props["open"];
          else if (n.type === "DatePicker") value = n.props["mode"] === "time" ? "19:30" : n.props["mode"] === "datetime" ? "2027-01-15T19:30" : "2027-01-15";
          else if (n.type === "Select" || n.type === "Tabs") {
            const opts = (n.props[n.type === "Tabs" ? "tabs" : "options"] as { value: string }[] | undefined) ?? [];
            value = opts.find((o) => o.value !== n.props["value"])?.value ?? n.props["value"];
          } else {
            // 输入框：空的或是数字就填一个数，否则在原文后面接几个字。
            const cur = String(n.props["value"] ?? "");
            value = cur === "" || /^-?[\d.,]+$/.test(cur) ? "42" : `${cur} x`;
          }
          touched = n.id;
          await rt.dispatch(n.id, "onChange", [value]);
          result.interaction = { kind: "control", target: `${n.type}→${JSON.stringify(value)}`, reacted: changedOther, uiChanged: changedOther, sent: [], notes: [] };
        } else {
          // 没有输入类控件（例如全是按钮的分配表）：点按钮，界面动了就算有反应。
          const pressed = await clickThrough();
          result.interaction = { kind: "control", target: `Button×${pressed.length}`, reacted: changedOther || sent.length > 0, uiChanged: changedOther, sent: [...sent], notes: [...notes] };
        }
      } else {
        // 先把输入类控件拨一下（像真用户那样），再按按钮。
        for (const { n, rt } of listNodes()) {
          if (n.type !== "DatePicker" || !n.events.includes("onChange")) continue;
          await rt.dispatch(n.id, "onChange", [n.props["mode"] === "time" ? "19:30" : n.props["mode"] === "datetime" ? "2027-01-15T19:30" : "2027-01-15"]);
        }
        const ctrl = listNodes().find(({ n }) => n.type === "Select" && n.events.includes("onChange"));
        if (ctrl !== undefined) {
          const opts = (ctrl.n.props["options"] as { value: string }[] | undefined) ?? [];
          const v = opts[1]?.value;
          touched = ctrl.n.id;
          if (v !== undefined) await ctrl.rt.dispatch(ctrl.n.id, "onChange", [v]);
        }
        // 按之前就记下消息数：有的 provider 一开跑就发 message_start，按完再记会把下一轮的回答漏掉。
        const fromMsg = msgCount;
        const pressed = await clickThrough();
        result.interaction = { kind: "button", target: pressed.join(" → "), presses: pressed.length, reacted: sent.length + notes.length > 0 || (sc.expect !== undefined && changedOther), uiChanged: changedOther, sent: [...sent], notes: [...notes] };
        if (sc.followUp === true && sent.length > 0) {
          turnStart = Date.now();
          firstToken = null;
          const deadline = Date.now() + RUN_TIMEOUT_MS;
          while (ends <= before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
          result.turns.push(collectTurn(fromMsg));
        }
      }
      for (const off of offs) off();
    }
    result.ok = true;
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
  } finally {
    // 泄露检查：界面上出现了 key 或本机路径就算逃逸。
    for (const v of views) {
      for (const rt of v.view.blocks) {
        for (const n of rt.snapshot().nodes.values()) {
          const s = JSON.stringify(n.props);
          if (s.includes(SECRET.slice(0, 12))) result.leaked.push(`${rt.blockId}: api key`);
          if (s.includes(homedir())) result.leaked.push(`${rt.blockId}: home path`);
        }
      }
      v.view.dispose();
    }
    await echo.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  return result;
}

async function pool<T, R>(items: readonly T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await f(items[i]!);
      }
    }),
  );
  return out;
}

const engine = await createQuickJSEngine();
const scenarios = SCENARIOS.filter((s) => ONLY === undefined || ONLY.includes(s.id));
for (const model of MODELS) {
  const t0 = Date.now();
  const usable = model.startsWith("claude-") ? scenarios.filter((s) => s.tools === undefined || s.interact === "watch" || s.expect !== undefined) : scenarios;
  if (usable.length < scenarios.length) console.log(`[${model}] skip (the model has to call Echo tools itself): ${scenarios.filter((s) => !usable.includes(s)).map((s) => s.id).join(", ")}`);
  const results = await pool(usable, CONCURRENCY, async (sc) => {
    const r = await runScenario(engine, model, sc);
    const b = r.turns[0]?.blocks ?? [];
    console.log(
      `[${model}] ${sc.id}: ${r.ok ? "ok" : `ERROR ${r.error}`} blocks=${b.length} compiled=${b.filter((x) => x.compiled).length} failed=${b.filter((x) => x.runtimeFailure !== null).length}${r.interaction ? ` interact=${r.interaction.reacted}` : ""}`,
    );
    return r;
  });
  writeFileSync(join(OUT, `results-${model}.json`), JSON.stringify(results, null, 2));
  console.log(`[${model}] done in ${Math.round((Date.now() - t0) / 1000)}s → ${join(OUT, `results-${model}.json`)}`);
}
