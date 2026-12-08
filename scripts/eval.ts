// 开发者脚本：把观测账本里录下的**一次模型调用**取出来存成 case，换模型或换一段 prompt 重放，比较输出。
//
//   bun scripts/eval.ts save <session> <run>                                   # 列这个 run 的每次模型调用
//   bun scripts/eval.ts save <session> <run> --call 3 --as first-step [--dir <casesDir>]
//   bun scripts/eval.ts run <casesDir|caseDir|case.json> [--model p/id] [--vs p/id] [--runs N] [--section <name>=<file>]
//
// 决策记录：docs/decisions/implemented/2026-12-07-eval-replay-script.md。要点：
//   · 只重放单次调用，不跑多轮、不执行工具；
//   · case 自包含（正文从 blob 拷出来，观测 30 天过期），缺省存在 `$ECHO_HOME/evals/`，不进仓库（真会话里有对话原文，仓库是公开的）；
//   · 基线是重跑录下时的模型，不和账本里录的输出比（账本里的输出是截断的，模型输出本来就随机）；
//   · 只用包的公开导出：读账本走无锁的只读 reader，不 `createEcho()`、不取会话锁；调模型直接 `Models.complete()`，不经 Agent。
//
// case 的目录形状：`<casesDir>/<name>/case.json`，旁边可放 `check.ts`（`export default (out: AssistantMessage) => ({ pass, note? })`）。

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  anthropicProvider,
  defaultConvertToLlm,
  deepseekProvider,
  echoHome,
  expandHome,
  FileCredentialStore,
  kimiProvider,
  minimaxProvider,
  Models,
  openaiProvider,
  openObservationReader,
  resolveSessionsRoot,
  resolveStateDir,
  zaiCodingProvider,
  type AssistantMessage,
  type Context,
  type CredentialStore,
  type RunObservation,
  type ThinkingLevel,
  type ToolSchema,
} from "@echo-agent/core";
import { readContextContent, snapshotRunModelBinding, type ContextBuiltContent, type ObservationBlobRef, type ObservationEnvelope } from "@echo-agent/core/observability";

/* ─────────────────────────── case 的形状 ─────────────────────────── */

/** system 里的一段：段名与字数（trim 之后）。按拼接顺序排，段之间一个空行（`\n\n`）。 */
export type EvalSection = { name: string; chars: number };

export type EvalCase = {
  name: string;
  /** 从哪次调用取出来的（`seq` 是那条 `context.built` 记录的序号）；手写的 case 没有。 */
  from?: { sessionId: string; runId: string; seq: number };
  /** 送进模型的那一份：system、投影之后的消息、工具 schema。 */
  context: Context;
  /** `prompt.assembled` 记下的段边界（只含 system 里有字的段）；`--section` 靠它。与这次调用的 system 对不上时不存。 */
  sections?: EvalSection[];
  request: { model: string; thinkingLevel: string | null };
};

export type CheckResult = { pass: boolean; note?: string };
export type Check = (out: AssistantMessage) => CheckResult | Promise<CheckResult>;

/** 一个 case 的文件名；同目录的 `check.ts` 是它的判据。 */
export const CASE_FILE = "case.json";
export const CHECK_FILE = "check.ts";

/** 缺省的 case 目录：`$ECHO_HOME/evals/`（不在仓库里）。 */
export function defaultCasesDir(): string {
  return join(expandHome(echoHome()), "evals");
}

/* ─────────────────────────── 模型目录 ─────────────────────────── */

/** 内建的六家 provider（与 `echo-agent --provider` 那张表同一组工厂）。 */
export function builtinModels(credentials?: CredentialStore): Models {
  const models = new Models(credentials);
  for (const p of [kimiProvider(), deepseekProvider(), openaiProvider(), zaiCodingProvider(), minimaxProvider(), anthropicProvider()]) models.setProvider(p);
  return models;
}

/** `provider/id` → 目录里的模型；provider id 不含 `/`，所以按第一个 `/` 切。 */
function findModel(models: Models, ref: string) {
  const at = ref.indexOf("/");
  if (at <= 0 || at === ref.length - 1) throw new Error(`模型要写成 provider/id：'${ref}'`);
  const model = models.getModel(ref.slice(0, at), ref.slice(at + 1));
  if (model === undefined) {
    const known = models.getModels().map((m) => `${m.provider}/${m.id}`);
    throw new Error(`目录里没有模型 '${ref}'；可选：${known.join("、")}`);
  }
  return model;
}

/* ─────────────────────────── 读账本 ─────────────────────────── */

export type LedgerLocation = { sessionsRoot?: string; sessionId: string; runId: string };

type ContextBuiltBody = {
  purpose: "turn" | "compaction";
  attempt?: number;
  stage?: string;
  messages: number;
  tokens: number;
  converter: { kind: "default" | "custom" };
  request: { model: string; thinkingLevel: string | null; maxOutputTokens: number | null };
  unresolved?: number;
  content?: ContextBuiltContent;
};
type PromptAssembledBody = {
  sections: readonly { name: string; carrier?: string; status: string; chars: number }[];
  text?: ObservationBlobRef;
};

async function readRun(loc: LedgerLocation): Promise<{ observation: RunObservation; read: (ref: ObservationBlobRef) => Promise<string | null> }> {
  const stateRoot = resolveStateDir({ sessionsRoot: expandHome(loc.sessionsRoot ?? resolveSessionsRoot()), sessionId: loc.sessionId });
  const reader = await openObservationReader({ stateRoot });
  const lookup = await reader.getRun(loc.runId);
  if (lookup.kind !== "found") throw new Error(`会话 ${loc.sessionId} 里没有 run ${loc.runId}（没录过，或已被过期清扫删掉）`);
  return { observation: lookup.observation, read: (ref) => reader.readBlob(ref) };
}

const calls = (o: RunObservation): ObservationEnvelope[] => o.records.filter((r) => r.name === "context.built");

/** 列表里的一行：第几次调用、干什么的、哪个模型、多大。 */
export type CallRow = {
  index: number;
  seq: number;
  purpose: string;
  model: string;
  thinkingLevel: string | null;
  messages: number;
  /** 录下时的估算输入（与压缩同一把尺子）。 */
  estimatedTokens: number;
  /** provider 报的用量（只有 turn 的调用能对上；没报为 null）。 */
  usage: { inputTokens: number; outputTokens: number } | null;
  /** 这次调用的正文在不在账本里（`content` 档才有）。 */
  content: boolean;
};

export type RunCalls = { capturePolicy: string; integrity: string; status: string; calls: CallRow[] };

/** 一个 run 里每次模型调用的概况。usage 取同一轮里这次调用之后的第一条 `model.generate` 收尾记录。 */
export async function listCalls(loc: LedgerLocation): Promise<RunCalls> {
  const { observation } = await readRun(loc);
  const rows = calls(observation).map((rec, i): CallRow => {
    const b = rec.body as unknown as ContextBuiltBody;
    let usage: CallRow["usage"] = null;
    if (b.purpose === "turn") {
      const gen = observation.records.find((r) => r.seq > rec.seq && r.name === "model.generate" && r.kind === "span_end" && r.scope.turnId === rec.scope.turnId);
      const u = (gen?.body as { usage?: { inputTokens: number; outputTokens: number } | null } | undefined)?.usage;
      if (u != null) usage = { inputTokens: u.inputTokens, outputTokens: u.outputTokens };
    }
    // turnId 形如 `<runId>/<轮>#<attempt>`：列表里只留 run 之后那截
    const turn = rec.scope.turnId === undefined ? "?" : rec.scope.turnId.startsWith(`${loc.runId}/`) ? rec.scope.turnId.slice(loc.runId.length + 1) : rec.scope.turnId;
    const purpose = b.purpose === "compaction" ? `compaction${b.stage === undefined ? "" : `:${b.stage}`}` : `turn ${turn}`;
    return {
      index: i + 1,
      seq: rec.seq,
      purpose: (b.attempt ?? 1) > 1 ? `${purpose} 第 ${b.attempt} 次` : purpose,
      model: b.request.model,
      thinkingLevel: b.request.thinkingLevel,
      messages: b.messages,
      estimatedTokens: b.tokens,
      usage,
      content: b.content !== undefined,
    };
  });
  return { capturePolicy: observation.capturePolicy, integrity: observation.integrity, status: observation.status, calls: rows };
}

export function formatCalls(loc: LedgerLocation, r: RunCalls): string {
  const out = [`${loc.runId} · 档 ${r.capturePolicy} · ${r.status} · 记录${r.integrity === "complete" ? "完整" : "有缺口"} · ${r.calls.length} 次模型调用`];
  for (const c of r.calls) {
    const usage = c.usage === null ? "" : ` · 实报 ${c.usage.inputTokens}→${c.usage.outputTokens} tok`;
    out.push(`  #${c.index}  ${c.purpose} · ${c.model} · 思考 ${c.thinkingLevel ?? "未设"} · ${c.messages} 条消息 · 估算 ${c.estimatedTokens} tok${usage}${c.content ? "" : " · 无正文"}`);
  }
  if (r.calls.length > 0 && r.capturePolicy !== "content") out.push("这个 run 不是 content 档录的，存不了 case：用 --observe content 重跑一次。");
  else if (r.calls.length > 0) out.push(`存一次：save ${loc.sessionId} ${loc.runId} --call <#> --as <名字>`);
  return `${out.join("\n")}\n`;
}

/** system 按段边界切开（mirror `packages/base/src/observe/context-text.ts#splitPrompt`）；对不上返回 null。 */
function splitSystem(text: string, sections: readonly EvalSection[]): string[] | null {
  const sum = sections.reduce((n, s) => n + s.chars, 0) + Math.max(0, sections.length - 1) * 2;
  if (sum !== text.length) return null;
  let at = 0;
  const parts: string[] = [];
  for (const s of sections) {
    const part = text.slice(at, at + s.chars);
    if (at + s.chars < text.length && text.slice(at + s.chars, at + s.chars + 2) !== "\n\n") return null;
    parts.push(part);
    at += s.chars + 2;
  }
  return parts;
}

/**
 * 从账本取出第 `call` 次调用（1 起，与 `list` / `observe show --context` 的编号一致），还原成 case。
 * 还原不忠实就报错，不存一份「差不多」的 case：不是 content 档、正文被清扫、交接丢了消息、run 有记录缺口、自定义投影。
 * `models` 只用来比目录：录下之后模型配置变了，给一条警告。
 */
export async function extractCase(
  loc: LedgerLocation & { call: number; name: string; models?: Models },
): Promise<{ case: EvalCase; warnings: string[] }> {
  const { observation, read } = await readRun(loc);
  const where = `run ${loc.runId}`;
  if (observation.capturePolicy !== "content") throw new Error(`${where} 是 ${observation.capturePolicy} 档录的，账本里没有正文：用 --observe content 重跑一次`);
  if (observation.integrity !== "complete") throw new Error(`${where} 的记录有缺口（integrity: ${observation.integrity}），还原出来的未必是当时送的那一份`);
  const all = calls(observation);
  const rec = all[loc.call - 1];
  if (rec === undefined) throw new Error(`${where} 只有 ${all.length} 次模型调用，没有 #${loc.call}`);
  const body = rec.body as unknown as ContextBuiltBody;
  if (body.content === undefined) throw new Error(`${where} 的调用 #${loc.call} 没有正文引用（不是 content 档录的）`);
  if (body.unresolved !== undefined) throw new Error(`${where} 的调用 #${loc.call} 交接时丢了 ${body.unresolved} 条，账本里的视图不全`);
  if (body.converter.kind !== "default") throw new Error(`${where} 的调用 #${loc.call} 用的是自定义 convertToLlm，按缺省投影还原出来的不是当时送的那一份`);
  const restored = await readContextContent(read, body.content);
  if (restored === null) throw new Error(`${where} 的调用 #${loc.call} 的正文已不在（被过期清扫或手动删掉了）`);

  const context: Context = {
    systemPrompt: restored.systemPrompt,
    messages: await defaultConvertToLlm(restored.view),
    tools: restored.tools as ToolSchema[],
  };
  const warnings: string[] = [];

  // 段边界：这次调用之前最近的一条 prompt.assembled；拼出来的就是这次的 system 才存（压缩阶段自带 system 时对不上）
  let sections: EvalSection[] | undefined;
  const assembled = observation.records.filter((r) => r.name === "prompt.assembled" && r.seq < rec.seq).at(-1);
  if (assembled !== undefined && context.systemPrompt !== null) {
    const pb = assembled.body as unknown as PromptAssembledBody;
    const candidate = pb.sections.filter((s) => s.status === "rendered" && s.carrier !== "messages").map((s) => ({ name: s.name, chars: s.chars }));
    const sameText = pb.text === undefined || body.content.system === null || pb.text.digest === body.content.system.digest;
    if (sameText && splitSystem(context.systemPrompt, candidate) !== null) sections = candidate;
  }
  if (sections === undefined) warnings.push("这次调用的 system 与 run 的 prompt 组装记录对不上（或没有组装记录），没存段边界：这个 case 用不了 --section");

  // 目录比对：录下时的配置摘要 vs 现在内建目录里的同一个模型
  const binding = observation.modelBinding;
  if (`${binding.providerId}/${binding.modelId}` === body.request.model) {
    const models = loc.models ?? builtinModels();
    const now = models.getModel(binding.providerId, binding.modelId);
    if (now === undefined) warnings.push(`现在的目录里没有 ${body.request.model}：run 时要用 --model 指定一个`);
    else if (snapshotRunModelBinding(now, binding.catalogRevision).configDigest !== binding.configDigest) {
      warnings.push(`catalog changed since recording：${body.request.model} 的目录配置（参数 / 思考档映射 / 能力 / 价格）和录下时不一样`);
    }
  }

  return {
    case: {
      name: loc.name,
      from: { sessionId: loc.sessionId, runId: loc.runId, seq: rec.seq },
      context,
      ...(sections === undefined ? {} : { sections }),
      request: { model: body.request.model, thinkingLevel: body.request.thinkingLevel },
    },
    warnings,
  };
}

/** case 名就是目录名：一段路径，不许带分隔符或 `..`。 */
function assertCaseName(name: string): void {
  if (name === "" || name === "." || name === ".." || /[/\\]/.test(name)) throw new Error(`case 名要是一段目录名：'${name}'`);
}

/** 写成 `<casesDir>/<name>/case.json`。已经有了就报错，不覆盖（旁边可能有为它写的 check.ts）。 */
export function writeCase(casesDir: string, c: EvalCase): string {
  assertCaseName(c.name);
  const dir = join(casesDir, c.name);
  const file = join(dir, CASE_FILE);
  if (existsSync(file)) throw new Error(`${file} 已经有了；换个 --as，或先删掉它`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(c, null, 2)}\n`);
  return file;
}

/* ─────────────────────────── 换一段 prompt ─────────────────────────── */

/**
 * 把 system 里名为 `name` 的那一段换成 `text`。与组装同一套规矩：段文本 trim，空段丢掉，剩下的用 `\n\n` 接起来。
 * 返回新的 system 与新的段边界（连换几段时接着用）。
 */
export function replaceSection(
  systemPrompt: string | null,
  sections: readonly EvalSection[] | undefined,
  name: string,
  text: string,
): { systemPrompt: string | null; sections: EvalSection[] } {
  if (sections === undefined || sections.length === 0) throw new Error("这个 case 没有段边界（sections），换不了段");
  if (!sections.some((s) => s.name === name)) throw new Error(`没有名为 '${name}' 的段；这个 case 的段：${sections.map((s) => s.name).join("、")}`);
  const parts = systemPrompt === null ? null : splitSystem(systemPrompt, sections);
  if (parts === null) throw new Error("段边界与 system 对不上，换不了段（case 被手改过？）");
  const replacement = text.trim();
  const next: { name: string; part: string }[] = [];
  sections.forEach((s, i) => {
    const part = s.name === name ? replacement : parts[i]!;
    if (part !== "") next.push({ name: s.name, part });
  });
  return {
    systemPrompt: next.length === 0 ? null : next.map((p) => p.part).join("\n\n"),
    sections: next.map((p) => ({ name: p.name, chars: p.part.length })),
  };
}

/* ─────────────────────────── 跑 ─────────────────────────── */

export type LoadedCase = { file: string; case: EvalCase; check: Check | null };

/** `path` 是 case.json、一个 case 目录（里面有 case.json），或一个装着若干 case 目录的目录。 */
export async function loadCases(path: string): Promise<LoadedCase[]> {
  const abs = resolve(expandHome(path));
  if (!existsSync(abs)) throw new Error(`没有这个路径：${abs}`);
  let files: string[];
  if (statSync(abs).isFile()) files = [abs];
  else if (existsSync(join(abs, CASE_FILE))) files = [join(abs, CASE_FILE)];
  else {
    files = readdirSync(abs, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(abs, d.name, CASE_FILE)))
      .map((d) => join(abs, d.name, CASE_FILE))
      .sort();
    if (files.length === 0) throw new Error(`${abs} 下没有 case（找的是 <名字>/${CASE_FILE}）`);
  }
  const out: LoadedCase[] = [];
  for (const file of files) {
    const c = JSON.parse(readFileSync(file, "utf8")) as EvalCase;
    if (typeof c.name !== "string" || c.context === undefined || c.request === undefined) throw new Error(`${file} 不是一个 case（缺 name / context / request）`);
    const checkFile = join(dirname(file), CHECK_FILE);
    let check: Check | null = null;
    if (existsSync(checkFile)) {
      const mod = (await import(pathToFileURL(checkFile).href)) as { default?: unknown };
      if (typeof mod.default !== "function") throw new Error(`${checkFile} 要 export default 一个 (out: AssistantMessage) => ({ pass, note? })`);
      check = mod.default as Check;
    }
    out.push({ file, case: c, check });
  }
  return out;
}

export type RunOptions = {
  models: Models;
  /** 基线模型；不给 = 每个 case 录下时的 `request.model`。 */
  model?: string;
  /** 候选模型。 */
  vs?: string;
  runs: number;
  /** 段名 → 换上的文本。 */
  sections?: ReadonlyMap<string, string>;
  write: (text: string) => void;
};

export type RunOutcome = { out: AssistantMessage; ms: number; check: CheckResult | null };
export type ModelResult = { model: string; role: "baseline" | "candidate"; runs: RunOutcome[] };
export type CaseResult = { name: string; results: ModelResult[] };

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 把 `--section` 套到 case 的 system 上。 */
export function contextWithSections(c: EvalCase, replace: ReadonlyMap<string, string> | undefined): Context {
  if (replace === undefined || replace.size === 0) return c.context;
  let systemPrompt = c.context.systemPrompt;
  let sections = c.sections;
  for (const [name, text] of replace) {
    if (sections === undefined) throw new Error(`case ${c.name} 没有段边界（sections），换不了段`);
    ({ systemPrompt, sections } = replaceSection(systemPrompt, sections, name, text));
  }
  return { ...c.context, systemPrompt };
}

async function judge(check: Check | null, out: AssistantMessage): Promise<CheckResult | null> {
  if (check === null) return null;
  if (out.stopReason === "error") return { pass: false, note: `调用出错：${out.error?.code ?? "?"}` };
  try {
    return await check(out);
  } catch (e) {
    return { pass: false, note: `check 抛错：${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 每个 case：基线（与候选）各跑 `runs` 次，逐次打印，最后一行通过率。调用顺序执行；换段、模型、思考档先全部核对完再开始花钱。 */
export async function runCases(cases: readonly LoadedCase[], opts: RunOptions): Promise<CaseResult[]> {
  const prepared = cases.map(({ case: c, check }) => {
    const context = contextWithSections(c, opts.sections);
    const level = c.request.thinkingLevel;
    if (level !== null && !THINKING_LEVELS.includes(level as ThinkingLevel)) throw new Error(`case ${c.name} 的思考档不认识：'${level}'`);
    const plan: { ref: string; role: ModelResult["role"] }[] = [{ ref: opts.model ?? c.request.model, role: "baseline" }];
    if (opts.vs !== undefined) plan.push({ ref: opts.vs, role: "candidate" });
    const resolved = plan.map((p) => ({ ...p, model: findModel(opts.models, p.ref) }));
    return { c, check, context, level, resolved };
  });
  const results: CaseResult[] = [];
  for (const { c, check, context, level, resolved } of prepared) {
    const from = c.from === undefined ? "手写" : `${c.from.sessionId} / ${c.from.runId} / seq ${c.from.seq}`;
    const swapped = opts.sections === undefined || opts.sections.size === 0 ? "" : ` · 换段 ${[...opts.sections.keys()].join("、")}`;
    opts.write(`\n== ${c.name}（${from}）· 思考 ${level ?? "未设"} · ${context.messages.length} 条消息 · ${context.tools.length} 个工具${swapped} ==\n`);

    const caseResult: CaseResult = { name: c.name, results: [] };
    for (const r of resolved) {
      opts.write(`-- ${r.role === "baseline" ? "基线" : "候选"} ${r.ref} --\n`);
      const runs: RunOutcome[] = [];
      for (let i = 1; i <= opts.runs; i++) {
        const started = performance.now();
        const out = await opts.models.complete(r.model, context, level === null ? {} : { thinkingLevel: level as ThinkingLevel });
        const ms = Math.round(performance.now() - started);
        const verdict = await judge(check, out);
        runs.push({ out, ms, check: verdict });
        opts.write(formatOutcome(i, out, ms, verdict));
      }
      caseResult.results.push({ model: r.ref, role: r.role, runs });
    }
    opts.write(summaryLine(caseResult, check !== null));
    results.push(caseResult);
  }
  return results;
}

/* ─────────────────────────── 打印 ─────────────────────────── */

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…（共 ${flat.length} 字）`;
}

/** 一次输出排成几行：停因、用量、耗时、判据；正文压成一行；每个工具调用一行带参数。 */
export function formatOutcome(i: number, out: AssistantMessage, ms: number, verdict: CheckResult | null): string {
  const usage = out.usage === null ? "用量未报" : `${out.usage.inputTokens}→${out.usage.outputTokens} tok`;
  const mark = verdict === null ? "" : verdict.pass ? " · 通过" : " · 不通过";
  const lines = [`  #${i} ${out.stopReason} · ${usage} · ${(ms / 1000).toFixed(1)}s${mark}${verdict?.note === undefined ? "" : ` ${verdict.note}`}`];
  if (out.error !== undefined) lines.push(`     错误 ${out.error.code}：${oneLine(out.error.message, 300)}`);
  const thinking = out.content.filter((b) => b.type === "thinking").reduce((n, b) => n + (b.type === "thinking" ? b.thinking.length : 0), 0);
  if (thinking > 0) lines.push(`     〔思考 ${thinking} 字〕`);
  const text = out.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  if (text.trim() !== "") lines.push(`     ${oneLine(text, 400)}`);
  for (const b of out.content) if (b.type === "tool_use") lines.push(`     → ${b.name} ${oneLine(JSON.stringify(b.input), 300)}`);
  return `${lines.join("\n")}\n`;
}

function summaryLine(r: CaseResult, checked: boolean): string {
  const parts = r.results.map((m) => {
    const stops = new Map<string, number>();
    for (const x of m.runs) stops.set(x.out.stopReason, (stops.get(x.out.stopReason) ?? 0) + 1);
    const stopText = [...stops].map(([k, n]) => `${k}×${n}`).join(" ");
    const pass = checked ? ` · 通过 ${m.runs.filter((x) => x.check?.pass === true).length}/${m.runs.length}` : "";
    return `${m.model}：${stopText}${pass}`;
  });
  return `  小结 ${parts.join(" | ")}\n`;
}

/* ─────────────────────────── 命令行 ─────────────────────────── */

const USAGE = `用法：
  bun scripts/eval.ts save <session> <run>
      列这个 run 的每次模型调用（编号、用途、模型、token 数）
  bun scripts/eval.ts save <session> <run> --call <#> --as <名字> [--dir <casesDir>]
      把第 # 次调用存成 <casesDir>/<名字>/case.json（缺省 casesDir：$ECHO_HOME/evals）
  bun scripts/eval.ts run <casesDir|caseDir|case.json> [--model p/id] [--vs p/id] [--runs N] [--section <段名>=<文件>]
      基线 = case 录下时的模型（--model 换掉它），--vs 加一个候选；各跑 N 次（缺省 3）。
      case 目录里有 check.ts 就按它判、报通过率。--section 可重复。

会话根按 $ECHO_HOME/sessions 找（与 echo-agent 同一条解析）。
`;

type Io = { out: (s: string) => void; err: (s: string) => void };

/** 命令行入口：返回退出码。`models` 不给 = 内建六家 +`$ECHO_HOME/credentials.json`。 */
export async function main(argv: readonly string[], io: Io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }, models?: Models): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === "-h" || cmd === "--help") {
    io.out(USAGE);
    return cmd === undefined ? 1 : 0;
  }
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} 缺值`);
    flags.set(a, [...(flags.get(a) ?? []), v]);
    i++;
  }
  const known = cmd === "save" ? ["--call", "--as", "--dir"] : cmd === "run" ? ["--model", "--vs", "--runs", "--section"] : [];
  if (known.length === 0) throw new Error(`不认识的子命令 '${cmd}'\n${USAGE}`);
  for (const f of flags.keys()) if (!known.includes(f)) throw new Error(`${cmd} 不认识 ${f}\n${USAGE}`);
  const one = (f: string): string | undefined => {
    const v = flags.get(f);
    if (v !== undefined && v.length > 1) throw new Error(`${f} 只能给一次`);
    return v?.[0];
  };

  if (cmd === "save") {
    const [sessionId, runId] = positional;
    if (sessionId === undefined || runId === undefined || positional.length > 2) throw new Error(`save 要 <session> <run> 两个参数\n${USAGE}`);
    const call = one("--call");
    if (call === undefined) {
      io.out(formatCalls({ sessionId, runId }, await listCalls({ sessionId, runId })));
      return 0;
    }
    const index = Number(call);
    if (!Number.isInteger(index) || index < 1) throw new Error(`--call 要一个正整数：'${call}'`);
    const name = one("--as");
    if (name === undefined) throw new Error("存 case 要给 --as <名字>");
    assertCaseName(name);
    const { case: c, warnings } = await extractCase({ sessionId, runId, call: index, name, ...(models === undefined ? {} : { models }) });
    for (const w of warnings) io.err(`警告：${w}\n`);
    const dir = one("--dir");
    const file = writeCase(dir === undefined ? defaultCasesDir() : resolve(expandHome(dir)), c);
    io.out(`存好了：${file}（${c.request.model} · ${c.context.messages.length} 条消息 · ${c.context.tools.length} 个工具${c.sections === undefined ? "" : ` · ${c.sections.length} 段`}）\n`);
    return 0;
  }

  const [target] = positional;
  if (target === undefined || positional.length > 1) throw new Error(`run 要一个 case 路径\n${USAGE}`);
  const runsText = one("--runs") ?? "3";
  const runs = Number(runsText);
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`--runs 要一个正整数：'${runsText}'`);
  const sections = new Map<string, string>();
  for (const spec of flags.get("--section") ?? []) {
    const eq = spec.indexOf("=");
    if (eq <= 0 || eq === spec.length - 1) throw new Error(`--section 要写成 <段名>=<文件>：'${spec}'`);
    const name = spec.slice(0, eq);
    if (sections.has(name)) throw new Error(`--section ${name} 给了两次`);
    sections.set(name, readFileSync(resolve(expandHome(spec.slice(eq + 1))), "utf8"));
  }
  const model = one("--model");
  const vs = one("--vs");
  await runCases(await loadCases(target), {
    models: models ?? builtinModels(new FileCredentialStore()),
    ...(model === undefined ? {} : { model }),
    ...(vs === undefined ? {} : { vs }),
    runs,
    sections,
    write: io.out,
  });
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
