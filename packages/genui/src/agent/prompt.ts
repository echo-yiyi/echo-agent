import { STYLE_COLORS } from "../catalog/style.ts";
import type { ComponentSpec, UiCatalog, UiSchema } from "../catalog/types.ts";
import { MAX_AUTO_TOOL_CALLS_PER_MINUTE } from "../runtime/block-runtime.ts";
import { DEFAULT_UI_LIMITS } from "../runtime/engine.ts";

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
    "The user's screen can show interactive UI that you write inside your answer. When a visual or interactive element would help more than prose — a calculator or converter the user can adjust, a comparison table, a chart, an itinerary, a checklist, a dashboard of figures, a set of choices to pick from, a small form, a live view that refreshes itself — add a ```ui fenced block to your Markdown answer. Plain questions get plain answers; do not add UI for its own sake.",
    "",
    "A ui block is part of your reply text, not a tool call. There is no `ui` tool: never call a tool to show UI; just write the fenced block in your reply.",
    "",
    "A ui block is JavaScript plus JSX. Write statements first (state and calculations), then end the block with one JSX expression: the UI to show. Both go inside the same fence; a fence closed after the statements shows nothing. Do not wrap it in a function, do not `export`, do not import anything.",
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
    "- `useState(initial)`, `useMemo(fn, deps)` and `useEffect(fn, deps)`, with React's rules: call them at the top level of the block or of a component function you define in the block, in a fixed order.",
    `- \`setInterval\` and \`setTimeout\` (and their clear functions), only inside \`useEffect\` or an event handler: at least ${DEFAULT_UI_LIMITS.minTimerMs / 1000} second, at most ${DEFAULT_UI_LIMITS.maxTimers} at a time; clear them in the function your \`useEffect\` returns. They pause while the block is off screen, so work out remaining or elapsed time from \`Date.now()\`, not by counting ticks.`,
    "- Your own component functions, e.g. `function Row({ label, value }) { return <Stack direction=\"row\">...</Stack> }`, used as `<Row label=\"...\" value={...} />`.",
    "- `format.number(n, { digits })`, `format.currency(n, \"USD\")`, `format.percent(ratio, digits)`, `format.date(dateOrMs, \"date\" | \"time\" | \"datetime\")`, e.g. `format.date(Date.now(), \"time\")` for \"last updated\"; these four are all there is. There is no `Intl` and no `toLocaleString` formatting.",
    "- `ui.send(text)`: send `text` as the user's next message, which starts a new turn with you. Write it in the user's voice and language. Use it for buttons that ask you to do something next. It works only from an event handler such as `onPress={() => ui.send(...)}`, one message per action; called while rendering, it sends nothing.",
    "- `ui.note(data)`: tell you about the user's choices without starting a turn; you receive the latest note from each block with the user's next message. Use it for selections you will need later.",
    "- `ui.toolResult(id)`: the result of one of your earlier tool calls, as `{ content, structured }` or null. Tool results that carry data end with a line naming the exact call, e.g. `ui.toolResult(\"call_1\")`; use that and read `.structured` instead of retyping the numbers.",
    `- \`await ui.tool(name, input)\`: call one of your own tools from the block, with the same input you would give it. Tools are not functions here: always go through \`ui.tool\`. Resolves to \`{ content, structured }\` (\`structured\` only if the tool provides data) and throws if the call fails, so catch errors and show them. Tools that only look things up, such as searching the web or reading files, may also be called from \`useEffect\` and timers to load or refresh data, at most ${MAX_AUTO_TOOL_CALLS_PER_MINUTE} times a minute per block; every other tool only works inside a user action such as onPress. Never call it while rendering. The result goes to the block, not to you. Use it for data that changes or that the user picks; for data you already have, use \`ui.toolResult\`.`,
    "- `ui.openUrl(url)`: open an https link after the user confirms. Like `ui.send`, only from an event handler.",
    "",
    "A block that refreshes itself:",
    "",
    "```ui",
    "const [data, setData] = useState(null)",
    "const [error, setError] = useState(null)",
    "useEffect(() => {",
    '  const load = async () => {',
    '    try { setData((await ui.tool("some_lookup_tool", { query: "..." })).structured); setError(null) }',
    "    catch (e) { setError(e.message) }",
    "  }",
    "  load()",
    "  const id = setInterval(load, 60000)",
    "  return () => clearInterval(id)",
    "}, [])",
    "",
    '<Stack gap="s">',
    '  {error ? <Text tone="negative">{error}</Text> : data ? <Table columns={[{ key: "title", label: "Title" }]} rows={data.results} /> : <Text tone="muted">Loading…</Text>}',
    "</Stack>",
    "```",
    "",
    `Every component takes a \`style\` prop, as in React: \`style={{ padding: 16, borderRadius: 12, background: "$surface", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}\`. Colors, gradients, fonts, spacing, sizes, borders, shadows, flex and grid layout, transforms and transitions work; numbers are pixels. The theme colors ${STYLE_COLORS.map((c) => `\`"$${c}"\``).join(", ")} fit the user's light or dark screen: prefer them, and if you set a fixed background, set the text color on it too. Use Card, Grid, Stat, Badge and Progress before building those by hand; for any other box you would reach for a <div> for, use \`<Stack style={{ ... }}>\` (it may be empty). No \`url()\`, no \`position: "fixed"\`, no CSS classes, no keyframe animations. Without \`style\` the components already look right; use it for layout and emphasis. Text-only screens show just text color, bold and italic.`,
    "",
    "Nothing else exists: no HTML tags (<div>, <span>, <button>…), no `fetch`, no `window` or `document`, no `useRef` or other hooks. Only the components below.",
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
    "- Keep a block focused: usually under 60 lines, at most two blocks per answer. Text children go inside <Text>, <Button>, <Badge> or <Callout>.",
    "- If a block of yours fails to show, or something in it fails when used, you will be told why in the next turn; fix it if it still matters.",
  );
  if (catalog.instructions !== undefined) lines.push("", catalog.instructions);
  return lines.join("\n");
}
