# @echo-agent/genui

Echo's generative UI. The model writes JSX and JavaScript in ```` ```ui ```` blocks inside its
normal Markdown answer. A client compiles each block while the answer streams, runs it in a
QuickJS sandbox, and receives component-tree patches that a renderer draws with its own native
components. Buttons and inputs in that UI can send a message or a note back into the session, and
the UI can call the agent's tools directly and refresh itself on a timer.

The answer is ordinary text in the transcript, and the UI is rebuilt from that text whenever a
client shows it.

> **Runs on Bun or Node; the compiler and runtime also run in browsers.** The package ships
> compiled JavaScript with type declarations, and Bun resolves the TypeScript source.

> **Status: `0.x`.** Until `1.0`, a minor version may contain breaking changes.

## Entry points

| Import | What it is | Depends on |
|---|---|---|
| `@echo-agent/genui` | The agent-side extension (`genuiEntry()`): the prompt section that teaches the model the block format and the component catalog, and the hooks that report a broken block back to the model on the next turn. Also `createUiSession()`, which turns `ui.send()` / `ui.note()` into `prompt()` / `followUp()` on the session and `ui.tool()` into `callTool()` | core |
| `@echo-agent/genui/compiler` | Splits an answer into Markdown and ui blocks, auto-closes a half-written block so it can show while streaming, rewrites JSX with acorn, and checks it against a component catalog (`compileBlock`, `AnswerCompiler`, `stripUiBlocks`, `ECHO_BASE_CATALOG`) | acorn, acorn-jsx |
| `@echo-agent/genui/runtime` | The host side of the sandbox: one controller per block that keeps state across streamed versions, emits patches, dispatches events, and enforces limits (`createBlockRuntime`, `createAnswerView`, `createSourcePolicy`). Engine-agnostic | nothing |
| `@echo-agent/genui/quickjs` | The QuickJS engine for the runtime (`createQuickJSEngine`), built on `quickjs-emscripten` | quickjs-emscripten |
| `@echo-agent/genui/web` | A DOM reference renderer with four themes (`mountAnswer`, `GENUI_CSS`, `themeClass`) | nothing |
| `@echo-agent/genui/assets` | For a server that hands pages a ready-made renderer: `loadGenuiBrowserAssets()` returns the browser bundle (an ES module exporting `preview(container, text, options)`) and the QuickJS wasm. The observe panel serves them to show a UI preview next to an answer. Node or Bun only | Node built-ins |

`/compiler` and `/runtime` use no Node, Bun or DOM globals; `tsconfig.portable.json` type-checks
them with the ES library only. The terminal renderer is part of `@echo-agent/tui`.

## Use it

Agent side — mount the extension, and the model learns to write ui blocks:

```text
import { createEcho } from "@echo-agent/core";
import { genuiEntry } from "@echo-agent/genui";

const echo = await createEcho({ provider, extensions: [genuiEntry()] });
```

Client side — one answer view per assistant message, fed from the agent's events:

```text
import { ECHO_BASE_CATALOG } from "@echo-agent/genui/compiler";
import { createAnswerView } from "@echo-agent/genui/runtime";
import { createQuickJSEngine } from "@echo-agent/genui/quickjs";
import { createUiSession } from "@echo-agent/genui";

const engine = await createQuickJSEngine();
const session = createUiSession(echo.agent);
const view = createAnswerView({ engine, catalog: ECHO_BASE_CATALOG, host: session.handlers });
// message_update: view.update(text, false)
// message_end:    view.update(text, true, message.at)
// view.segments   → Markdown text and ui blocks in order
// view.blocks[i]  → subscribe(patch => draw(patch)), dispatch(nodeId, "onPress", []),
//                   onProblem(message => ...), setVisible(isOnScreen)
```

Send the user's own typed messages through `session.prompt(text)` so pending notes go in with them.

## What a ui block can do

- **Components.** Only the catalog's components (`echo.base`), plus function components the
  block defines itself. Layout: `Stack`, `Card`, `Grid`, `Tabs`, `Collapse`, `Divider`. Display:
  `Text`, `Stat`, `Badge`, `Progress`, `List`, `Timeline`, `Callout`, `Icon`, `Table`, `Chart` (bar,
  line, area, pie), `Image`. Input: `Button`, `Slider`, `Input`, `TextArea`, `DatePicker`,
  `Checkbox`, `Toggle`, `Select`. HTML tags and unknown components are compile errors.
- **Style.** Every component takes `style`, written as in React. Theme colors are `$accent`, `$ink`,
  `$muted`, `$surface`, `$line`, `$positive` and `$negative`. Properties outside the allow-list,
  `url()` and `position: fixed` / `sticky` are dropped before they reach a renderer.
- **State and logic.** `useState`, `useMemo`, `useEffect`, ordinary JavaScript, and `format.number` /
  `currency` / `percent` / `date`.
- **Time.** `setInterval` and `setTimeout`, at least one second apart and at most eight per block.
  They pause while the renderer reports the block as not visible.
- **Tools.** `await ui.tool(name, input)` calls one of the agent's tools through the same permission
  checks as a model call and resolves to `{ content, structured }`. Without a user press only tools
  marked `refreshable` can be called, and a call that would need to ask the user fails instead.
- **Back to the session.** `ui.send(text)` starts a turn as a user message, only from an event
  handler the user triggered and once per press (a call made while rendering sends nothing);
  `ui.note(data)` is delivered as context with the user's next message; `ui.toolResult(id)` reads a
  real tool result from the transcript; `ui.openUrl(url)` asks the renderer to open an https link
  after the user confirms, also only from an event handler; `ui.call(name, input)` calls a capability
  the renderer registered.
- **Nothing else.** No `fetch`, `require`, `process`, DOM, or `Intl`. Each block runs in its
  own QuickJS context with a memory limit (16 MB), a per-call deadline (50 ms) and a node limit
  (500) by default. A block that fails to compile or exceeds a limit shows one fallback line; the
  rest of the answer is unaffected. A handler that throws leaves the UI as it was, with a short
  notice under it, and the model is told why with the user's next message.

The design, trust boundary and acceptance criteria are in
[docs/design/generative-ui.md](../../docs/design/generative-ui.md).
