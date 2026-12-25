import { environmentMessage, textFromMessage, type AgentMessage, type AssistantMessage } from "@echo-agent/core";
import {
  AgentHooks,
  AgentPrompt,
  AgentRuntimeService,
  defineExtension,
  type ExtensionEntry,
} from "@echo-agent/core/extension";
import { ECHO_BASE_CATALOG } from "../catalog/base.ts";
import type { UiCatalog } from "../catalog/types.ts";
import { compileAnswer } from "../compiler/compile.ts";
import { genuiInstructions } from "./prompt.ts";

/** 界面消息的 `source`：`ui.note()`、用户点出来的工具调用、出错原因与编译问题都用它（设计 §7.1、§7.4、§5.5、§4.2）。 */
export const UI_MESSAGE_SOURCE = "echo:ui";

/** 交互面带（20–29）里的位置：生成式 UI 是「模型面对的界面」的一部分。 */
export const GENUI_PROMPT_ORDER = 25;

export interface GenuiConfig {
  /** 渲染端承诺支持的组件目录；不给就是 `echo.base`。 */
  readonly catalog?: UiCatalog;
}

/**
 * 一条回答的文字：只取 text 块，按顺序拼起来（中途说明后面隔一个空行，见 `textFromMessage`）。
 * 渲染端要用同一个函数取文字，界面块的位置才对得上。
 */
export function answerText(message: AgentMessage | AssistantMessage): string {
  return message.role === "assistant" ? textFromMessage(message) : "";
}

/** 一个 JSON 值的形状，写给模型看：`{ items: { name: string, price: number }[5] }`。只展开两层，超长截断。 */
export function shapeOf(value: unknown, depth = 0): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `${value.length > 0 ? shapeOf(value[0], depth) : "unknown"}[${value.length}]`;
  if (typeof value === "object") {
    if (depth >= 2) return "object";
    const fields = Object.entries(value as Record<string, unknown>).map(([k, v]) => `${k}: ${shapeOf(v, depth + 1)}`);
    const body = fields.join(", ");
    return `{ ${body.length > 240 ? `${body.slice(0, 240)}…` : body} }`;
  }
  return typeof value;
}

/** 附在带结构化数据的工具结果末尾的一行：告诉模型在界面块里用哪个 id、取到的数据长什么样。 */
export function toolResultHint(toolCallId: string, structured: unknown): string {
  return `[In a ui block, ui.toolResult(${JSON.stringify(toolCallId)}).structured is ${shapeOf(structured)}.]`;
}

/**
 * 把一条回答里没显示出来的界面块写成给模型看的英文说明；全都编得过时返回 null。
 * 只报致命问题（这一块没有程序）——属性级问题渲染端会忽略，不值得多占一次上下文。
 */
export function blockProblemsReport(message: AgentMessage, catalog: UiCatalog): string | null {
  const text = answerText(message);
  if (!text.includes("```ui") && !text.includes("~~~ui")) return null;
  const { blocks } = compileAnswer(text, { messageAt: message.at, catalog, final: true });
  const failed = blocks.map((b, i) => ({ b, i })).filter(({ b }) => b.program === null);
  if (failed.length === 0) return null;
  const lines = ["Some ui blocks in your previous answer could not be shown to the user:"];
  for (const { b, i } of failed) {
    lines.push(`- ui block #${i + 1}:`);
    for (const p of b.problems.slice(0, 5)) lines.push(`  - line ${p.line}, column ${p.column} [${p.code}]: ${p.message}`);
  }
  lines.push("The user saw only your text for those blocks. If the UI still matters for this conversation, write a corrected block in your next answer.");
  return lines.join("\n");
}

/**
 * `echo:genui`：agent 侧的生成式 UI（设计 §2、§4.2、§8）。
 *
 * - 按组件目录出一段 system prompt（`genui`，order 25）。
 * - 每条回答结束时编一遍；有块没编过，就在下一个 run 送模前经 `contextBeforeBuild` 把说明拼到送模内容末尾。
 *   这条说明只影响那几次送模，不写 transcript、不多开一轮；那个 run 结束就丢。
 * - 带结构化数据（`metadata.structuredContent`）的工具结果，经 `postToolUse` 在正文末尾注明它的调用 id，
 *   模型才能在界面块里写 `ui.toolResult(id)`——模型自己看不到工具调用的 id。
 *
 * 不在这里的：编译结果不随事件另发（界面块的源码就是回答文字，客户端自己编），`ui.send` / `ui.note` 的投递在
 * {@link createUiSession}（壳子那一侧）。
 */
export const ECHO_GENUI = defineExtension<GenuiConfig>({
  name: "echo:genui",
  hostAbiVersion: 1,
  inject: {
    prompt: { service: AgentPrompt, required: true },
    hooks: { service: AgentHooks, required: true },
    runtime: { service: AgentRuntimeService, required: true },
  },
  apply(ctx, config) {
    const catalog = config?.catalog ?? ECHO_BASE_CATALOG;
    const instructions = genuiInstructions(catalog);
    const prompt = ctx.get(AgentPrompt);
    const hooks = ctx.get(AgentHooks);
    const runtime = ctx.get(AgentRuntimeService);
    void ctx.effect({
      boundary: "turn",
      start: () => {
        const off = prompt.section({ name: "genui", order: GENUI_PROMPT_ORDER, render: () => instructions });
        return { value: undefined, dispose: () => void off() };
      },
    });
    void ctx.effect({
      start: () => {
        /** 本 run 里写出、编不过的回答：run 结束时转成 armed。 */
        let produced: { at: number; report: string } | null = null;
        /** 下一个 run 要带上的说明。 */
        let armed: { at: number; report: string } | null = null;
        let usedThisRun = false;
        const offEvents = runtime.subscribe((e) => {
          if (e.type === "message_end" && e.message.role === "assistant") {
            const report = blockProblemsReport(e.message, catalog);
            produced = report === null ? null : { at: e.message.at, report };
          } else if (e.type === "agent_end") {
            if (usedThisRun) armed = null;
            if (produced !== null) armed = produced;
            produced = null;
            usedThisRun = false;
          }
        });
        const offHook = hooks.on(
          "contextBeforeBuild",
          (e) => {
            const a = armed;
            if (a === null) return;
            // 只拼进带着那条回答、且回答之后已经有新输入的送模内容：子循环或别的上下文不受影响。
            const idx = e.messages.findIndex((m) => m.role === "assistant" && m.at === a.at);
            if (idx === -1 || idx === e.messages.length - 1) return;
            usedThisRun = true;
            return { patch: { messages: [...e.messages, environmentMessage(a.report, UI_MESSAGE_SOURCE)] } };
          },
          { id: "echo:genui/problems" },
        );
        // 模型看不到工具调用的 id：带结构化数据的工具结果末尾注明怎么在界面块里取它（设计 §7.3）。
        const offTag = hooks.on(
          "postToolUse",
          (e, hookCtx) => {
            // 界面自己发起的调用（设计 §7.4）：结果不进对话，模型看不到，不注明
            if (hookCtx.origin === "host") return;
            const meta = e.result.metadata as { structuredContent?: unknown } | null;
            if (e.result.isError || meta === null || typeof meta !== "object" || meta.structuredContent === undefined) return;
            return { patch: { result: { ...e.result, content: `${e.result.content}\n\n${toolResultHint(e.toolCallId, meta.structuredContent)}` } } };
          },
          { id: "echo:genui/tool-result-id" },
        );
        return {
          value: undefined,
          dispose: () => {
            offEvents();
            offHook();
            offTag();
          },
        };
      },
    });
  },
});

/** 装进 `createEcho({ extensions })` 或产品 preset 的条目。 */
export function genuiEntry(config?: GenuiConfig): ExtensionEntry {
  return { entryId: ECHO_GENUI.name, definition: ECHO_GENUI, ...(config !== undefined ? { config } : {}) };
}
