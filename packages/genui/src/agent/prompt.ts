import type { ComponentSpec, UiCatalog, UiSchema } from "../catalog/types.ts";

function schemaText(s: UiSchema | undefined): string {
  if (s === undefined) return "any";
  if (s.enum !== undefined) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.type === "array") return `${schemaText(s.items)}[]`;
  if (s.type === "object" && s.properties !== undefined) {
    const fields = Object.entries(s.properties).map(([k, v]) => `${k}${s.required?.includes(k) === true ? "" : "?"}: ${schemaText(v)}`);
    return `{ ${fields.join(", ")} }`;
  }
  return s.type ?? "any";
}

function componentLine(name: string, spec: ComponentSpec): string {
  const props = Object.entries(spec.props ?? {}).map(([k, p]) => `${k}${p.required === true ? "" : "?"}: ${schemaText(p.schema)}`);
  const events = Object.entries(spec.events ?? {}).map(([k, e]) => `${k}(${(e.params ?? []).map(schemaText).join(", ")})`);
  const children = spec.children === "none" ? "no children" : spec.children === "text" ? "children: text" : "children: any";
  const sig = [...props, ...events].join(", ");
  return `- <${name}${sig.length > 0 ? ` ${sig}` : ""}> (${children}) — ${spec.description}`;
}

/** 从组件目录生成给模型看的 prompt 段正文（设计 §3、§8）。英文。 */
export function genuiInstructions(catalog: UiCatalog): string {
  const lines: string[] = [];
  lines.push(
    "# Generative UI",
    "",
    "The user's screen can show interactive UI that you write inside your answer. When a visual or interactive element would help more than prose — a calculator or converter the user can adjust, a comparison table, a chart, a set of choices to pick from, a small form — add a ```ui fenced block to your Markdown answer. Plain questions get plain answers; do not add UI for its own sake.",
    "",
    "A ui block is part of your reply text, not a tool call. There is no `ui` tool: never call a tool to show UI; just write the fenced block in your reply.",
    "",
    "A ui block is JavaScript plus JSX. Write statements first (state and calculations), then end the block with one JSX expression: the UI to show. Do not wrap it in a function, do not `export`, do not import anything.",
    "",
    "```ui",
    "const [people, setPeople] = useState(2)",
    "const flour = Math.round(people * 62.5)",
    "",
    '<Stack gap="m">',
    '  <Slider label="People" value={people} min={1} max={8} onChange={setPeople} />',
    "  <Text>Flour {flour} g · Eggs {people}</Text>",
    "  <Button onPress={() => ui.send(`Make a shopping list for ${people} people`)}>Shopping list</Button>",
    "</Stack>",
    "```",
    "",
    "What a ui block can use:",
    "- Modern JavaScript: functions, closures, loops, destructuring, optional chaining, template strings, array methods, Math, JSON, Date.",
    "- `useState(initial)` and `useMemo(fn, deps)`, with React's rules: call them at the top level of the block or of a component function you define in the block, in a fixed order.",
    "- Your own component functions, e.g. `function Row({ label, value }) { return <Stack direction=\"row\">...</Stack> }`, used as `<Row label=\"...\" value={...} />`.",
    "- `format.number(n, { digits })`, `format.currency(n, \"USD\")`, `format.percent(ratio, digits)`, `format.date(dateOrMs, \"date\" | \"time\" | \"datetime\")`. There is no `Intl` and no `toLocaleString` formatting.",
    "- `ui.send(text)`: send `text` as the user's next message, which starts a new turn with you. Write it in the user's voice and language. Use it for buttons that ask you to do something next. It works only from an event handler such as `onPress={() => ui.send(...)}`; called while rendering, it does nothing.",
    "- `ui.note(data)`: tell you about the user's choices without starting a turn; you receive the latest note from each block with the user's next message. Use it for selections you will need later.",
    "- `ui.toolResult(id)`: the result of one of your earlier tool calls, as `{ content, structured }` or null. Tool results that carry data end with a line naming the exact call, e.g. `ui.toolResult(\"call_1\")`; use that and read `.structured` instead of retyping the numbers.",
    "- `ui.openUrl(url)`: open an https link after the user confirms. Like `ui.send`, only from an event handler.",
    "",
    "Nothing else exists: no HTML tags (<div>, <span>, <button>…), no CSS or style props, no `fetch`, no timers, no `window` or `document`, no `useEffect`. Only the components below.",
    "",
    "Components:",
  );
  for (const [name, spec] of Object.entries(catalog.components)) lines.push(componentLine(name, spec));
  const caps = Object.entries(catalog.capabilities ?? {});
  if (caps.length > 0) {
    lines.push("", "Capabilities, called with `await ui.call(name, input)` (returns a Promise):");
    for (const [name, c] of caps) {
      lines.push(`- ${name}(${schemaText(c.input)})${c.requiresGesture ? " — only inside a user action such as onPress" : ""} — ${c.description}`);
    }
  }
  lines.push(
    "",
    "Rules:",
    "- Also state the key facts and numbers in Markdown text. Some screens cannot show UI and drop the ui blocks; your text must stand on its own.",
    "- Numbers you show must come from the conversation, a tool result, or a calculation in the block. Never invent data.",
    "- Keep a block focused: usually under 60 lines, at most two blocks per answer. Text children go inside <Text> or <Button>.",
    "- If a block of yours fails to show, you will be told why at the start of the next turn; fix it if it still matters.",
  );
  if (catalog.instructions !== undefined) lines.push("", catalog.instructions);
  return lines.join("\n");
}
