// 模型工具 `present_ui`（设计 §9）：模型交卡片源码，工具按产品的声明编译、跑产品 check，
// 通过就把卡片（卡片程序加 cardId、altText，以及取自执行上下文的 origin）放进结果的 metadata，
// 经 transcript 与 clientEvent() 原样到客户端。
// metadata 不进模型；给模型的文字只说「已交给客户端，是否显示未确认」。
//
// 这是包里唯一依赖 core 的部分，从根入口导出；编译器与运行时核心的子路径不碰 core（设计 §11）。

import { toolError, toolOk, type AgentToolResult, type ModelTool } from "@echo-agent/core";
import { defineToolPack, type ExtensionEntry } from "@echo-agent/core/extension";
import { compile } from "../compiler/compile.ts";
import { checkDeclarations, type CardDeclarations } from "../declarations.ts";
import type { PresentedCard } from "../ir.ts";
import { PRESENT_UI, presentUiDescription, type PresentUiGuide } from "./description.ts";

/** 产品挂 `present_ui` 时交的东西：卡片能用的声明，加上进工具说明的设计要求与示例。 */
export interface PresentUiOptions extends PresentUiGuide {
  readonly declarations: CardDeclarations;
}

/** 模型给 `present_ui` 的参数。 */
export interface PresentUiParams {
  readonly source: string;
  readonly cardId: string;
  readonly altText: string;
}

const PARAMETERS = {
  type: "object",
  properties: {
    source: { type: "string", description: "The card source in restricted JSX." },
    cardId: { type: "string", description: "A short name for the card. A later card with the same cardId in this session replaces the earlier one." },
    altText: { type: "string", description: "Plain text saying what the card shows, used wherever the card cannot be displayed." },
  },
  required: ["source", "cardId", "altText"],
  additionalProperties: false,
} as const;

/**
 * `present_ui` 结果的 metadata：成功时是卡片；产品 check 抛异常时是异常文字（只进观测，模型看不到）；
 * 其余失败为 null。客户端先看 `isError`，再读卡片。
 */
export type PresentUiMetadata = PresentedCard | { readonly checkError: string };

const DELIVERED = "The card was delivered to the client. Whether it is displayed is not confirmed.";

/** 「注册 `present_ui`」的 Extension 定义。产品一般用 {@link genuiEntry}，不直接用它。 */
export const ECHO_GENUI = defineToolPack("echo:genui");

/**
 * 造 `present_ui` 工具。装配时就查声明本身、并按声明编译示例：任一不过就抛（中文，给产品作者看），
 * 免得模型照着一个过不了检查的示例写卡片。
 */
export function presentUiTool(options: PresentUiOptions): ModelTool<PresentUiParams, PresentUiMetadata> {
  const { declarations } = options;
  const declarationProblems = checkDeclarations(declarations);
  if (declarationProblems.length > 0) throw new Error(`present_ui 的声明有问题：\n${declarationProblems.join("\n")}`);
  const example = compile(options.example, declarations);
  if (!example.ok) {
    throw new Error(`present_ui 的示例卡片编译不过：\n${example.problems.map((p) => `${p.line}:${p.column} ${p.code} ${p.message}`).join("\n")}`);
  }

  return {
    kind: "model",
    name: PRESENT_UI,
    label: "Show card",
    description: presentUiDescription(declarations, options),
    parameters: PARAMETERS,
    async execute(params, ctx): Promise<AgentToolResult<PresentUiMetadata>> {
      const bad = (["source", "cardId", "altText"] as const).filter((k) => typeof params[k] !== "string" || params[k].trim() === "");
      if (bad.length > 0) return toolError(`${bad.join(", ")} must be ${bad.length === 1 ? "a non-empty string" : "non-empty strings"}.`);
      let result: ReturnType<typeof compile>;
      try {
        result = compile(params.source, declarations);
      } catch (e) {
        // 产品 check 抛了：不是卡片的错，模型改不了。原因放 metadata，只进观测
        return toolError("The card could not be checked because of an error in the app, not in your card. Do not retry it; answer in text instead.", {
          checkError: e instanceof Error ? e.message : String(e),
        });
      }
      if (!result.ok) {
        const lines = result.problems.map((p) => `- line ${p.line}, column ${p.column} [${p.code}] ${p.message}`);
        return toolError(`The card has problems. Fix them and call ${PRESENT_UI} again with the whole corrected source.\n${lines.join("\n")}`);
      }
      return toolOk(DELIVERED, { ...result.program, cardId: params.cardId, altText: params.altText, origin: { sessionId: ctx.sessionId, toolCallId: ctx.toolCallId } });
    },
  };
}

/**
 * 产品装配里挂的那一条：`present_ui` 装在 `echo:genui` 下。展开进 `createEcho({ extensions })`，
 * 或放进 `Product` 的 preset 返回的 `extensions`。
 */
export function genuiEntry(options: PresentUiOptions): ExtensionEntry {
  return { entryId: "echo:genui", definition: ECHO_GENUI, config: { tools: [presentUiTool(options)] } };
}
