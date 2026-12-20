// `present_ui` 的工具说明（设计 §9）：语法速查、组件目录、来源种类、能力清单、产品的设计要求、一个示例。
// 模型逐字读，所以是英文的 prompt 资产；产品给的说明文字原样放进去，语言由产品定。
// 改这里的文字要过快照测试（test/tool.test.ts）。

import type { CapabilityDeclaration, CardDeclarations, ComponentDeclaration, PropDeclaration, SourceKindDeclaration, ValueSchema } from "../declarations.ts";
import { LIMITS } from "../limits.ts";

export const PRESENT_UI = "present_ui";

/** 一行写下一个值的类型，如 `string`、`"a" | "b"`、`{ id: string, note?: string }[]`。 */
function typeText(schema: ValueSchema | undefined): string {
  if (schema === undefined) return "any";
  if (schema.enum !== undefined) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  switch (schema.type) {
    case undefined:
      return "any";
    case "array":
      return schema.items === undefined ? "array" : `${typeText(schema.items)}[]`;
    case "object": {
      const props = Object.entries(schema.properties ?? {});
      if (props.length === 0) return "object";
      const required = schema.required ?? [];
      return `{ ${props.map(([k, v]) => `${k}${required.includes(k) ? "" : "?"}: ${typeText(v)}`).join(", ")} }`;
    }
    default:
      return schema.type;
  }
}

const describe = (text: string | undefined): string => (text === undefined || text === "" ? "" : ` — ${text}`);

/** 对象的每个字段一行；不是带字段的对象就写一行 `名字: 类型`。 */
function fieldLines(name: string, schema: ValueSchema): string[] {
  const props = Object.entries(schema.properties ?? {});
  if (schema.type !== "object" || props.length === 0) return [`  ${name}: ${typeText(schema)}`];
  const required = schema.required ?? [];
  return props.map(([k, v]) => `  ${k}: ${typeText(v)}${required.includes(k) ? ", required" : ""}${describe(v.description)}`);
}

function propLine(name: string, p: PropDeclaration): string {
  const parts = [p.schema === undefined ? "any" : typeText(p.schema)];
  if (p.required === true) parts.push("required");
  if (p.accepts !== undefined) parts.push(`${p.accepts.join(" or ")} only`);
  return `  ${name}: ${parts.join(", ")}${describe(p.description ?? p.schema?.description)}`;
}

function componentLines(c: ComponentDeclaration): string[] {
  const children = c.children === "none" ? "No children." : c.children === "any" ? "Children: any." : `Children: ${c.children.map((n) => `<${n}>`).join(", ")}.`;
  const lines = [`<${c.name}> — ${c.description} ${children}`];
  for (const [name, p] of Object.entries(c.props ?? {})) lines.push(propLine(name, p));
  for (const [name, e] of Object.entries(c.events ?? {})) {
    const params = (e.params ?? []).map((p) => (p.schema === undefined ? p.name : `${p.name}: ${typeText(p.schema)}`)).join(", ");
    lines.push(`  ${name}(${params})${describe(e.description)}`);
  }
  return lines;
}

function sourceLines(s: SourceKindDeclaration): string[] {
  return [`source(${JSON.stringify(s.kind)}, params) — ${s.description}`, ...fieldLines("params", s.params)];
}

const CONFIRM: Readonly<Record<CapabilityDeclaration["confirm"], string>> = {
  none: "Runs when the user taps.",
  light: "The user confirms before it runs.",
  strong: "The user confirms a clear warning before it runs.",
};

function capabilityLines(c: CapabilityDeclaration): string[] {
  return [`invoke(${JSON.stringify(c.name)}, input) — ${c.description} ${CONFIRM[c.confirm]}`, ...fieldLines("input", c.input)];
}

const SYNTAX = `# Card syntax

- Top level: only const declarations, then one final export default with the JSX.
  - Data: const name = source("kind", { ...params }). Use only the source kinds listed below, with literal parameters. The client reads the data with the user's own access; refer to it by name, such as name.field.
  - UI state: const [value, setValue] = state(initial).
  - Anything else: const name = expression.
- Expressions: literals, template strings, arrays, objects, names, member access (\`.\`, \`?.\`, \`[i]\`), \`! - +\`, \`+ - * / %\`, \`=== !== < <= > >=\`, \`&& || ??\` and \`?:\`.
- Calls: only Math.round, Math.floor, Math.ceil, Math.min, Math.max and Math.abs, and the array methods .map, .filter, .slice and .join (and .length). A .map or .filter callback is a single-expression arrow function.
- Events: an event prop takes an arrow function whose body is one or more action calls, or a state setter directly, such as onChange={setValue}. The actions are a state setter, invoke("capability", input), reply("text"), which puts the text in the user's message box as a draft, and openUrl("https://..."). Actions can only be called inside an event handler.
- Capabilities that need confirmation get it from the client. Do not add your own confirmation step, and do not say in the card that an action is done.
- Not allowed: function, class, this, new, import, assignment, ++ and --, == and !=, loops, try, async and await, regular expressions, JavaScript globals such as window, fetch, Date or JSON, and __proto__, constructor and prototype.
- Limits: ${LIMITS.sourceLength} characters, ${LIMITS.nodes} components, nesting ${LIMITS.depth} levels deep.
- Provenance: every value comes from a source, from UI state or an event (input), or from what you write in the card (literal). A computed value carries the provenance of all its operands. A prop marked "source only" takes only values read from a source: never write such a number yourself.`;

/** 产品的设计要求与示例卡片源码：同组件目录一起进工具说明。 */
export interface PresentUiGuide {
  /** 产品的设计要求，原样放进工具说明。 */
  readonly design: string;
  /** 一张示例卡片的源码，按产品的声明能编译通过。 */
  readonly example: string;
}

/** 生成 `present_ui` 的工具说明。 */
export function presentUiDescription(declarations: CardDeclarations, guide: PresentUiGuide): string {
  const section = (title: string, lines: readonly string[]): string => `# ${title}\n\n${lines.length === 0 ? "None." : lines.join("\n")}`;
  return [
    `Show the user a card: a small native UI that the client renders from card source you write in restricted JSX. Use it when a card shows something better than text does, such as data to take in at a glance or an action to take with one tap.

Parameters:
- source: the card source, in the syntax below.
- cardId: a short name for the card, such as "feeds-today". A later card with the same cardId in this session replaces the earlier one.
- altText: plain text saying what the card shows, used wherever the card cannot be displayed.

The card is checked before it is delivered. If it has problems, the result lists them with line and column: fix them and call ${PRESENT_UI} again with the whole corrected source. On success the result only says the card was delivered to the client; it does not confirm that the user has seen it.`,
    SYNTAX,
    section("Components", declarations.catalog.components.flatMap(componentLines)),
    section("Data sources", declarations.sources.flatMap(sourceLines)),
    section("Capabilities", declarations.capabilities.flatMap(capabilityLines)),
    `# Design requirements\n\n${guide.design.trim()}`,
    `# Example\n\n\`\`\`jsx\n${guide.example.trim()}\n\`\`\``,
  ].join("\n\n");
}
