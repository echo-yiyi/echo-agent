# @echo-agent/genui

Echo's generative UI. A model writes a card as restricted JSX, a JavaScript subset plus JSX. This
package compiles it into a platform-neutral card program and evaluates that program with its own
interpreter. The model's code is never run as JavaScript: there is no `eval`, no `Function` and no
JavaScript sandbox.

> **Runs anywhere.** The `compiler` and `runtime` entry points are plain TypeScript with no
> dependencies and no use of Node, Bun or DOM globals. They are meant to run on the agent side, in a
> browser and in React Native. The root entry, the `present_ui` model tool, runs on the agent side
> and depends on `@echo-agent/core`. The package ships compiled JavaScript with type declarations,
> and Bun resolves the TypeScript source.

> **Status: `0.x`.** The package has the parser, the compiler, the card program format, the
> expression interpreter, the declarations a product checks cards against (its component catalog,
> data source kinds and capabilities), the `present_ui` model tool, and the runtime core that reads
> sources and applies actions, with a text renderer. Platform renderers belong to products. Until
> `1.0`, a minor version may contain breaking changes.

## Card source

```jsx
const feed = source("record", { resource: "milk-records", id: "6f1c" })
const [servings, setServings] = state(2)

export default (
  <Card>
    <Metric value={feed.volumeMl} unit="ml" />
    <Slider value={servings} min={1} max={8} onChange={setServings} />
    <Text>{`Flour ${Math.round(servings * 125)} g`}</Text>
    <Button onPress={() => invoke("record.open", { id: feed.id })}>Edit</Button>
  </Card>
)
```

- **Top level.** Only `const` declarations, followed by one final `export default` with JSX. A
  `const` is a data source, `source(kind, params)` with literal parameters; UI state,
  `const [value, setValue] = state(initial)`; or a pure expression.
- **Expressions.** Literals, template strings, arrays, objects, names, member access (`.`, `?.`,
  `[i]`), `! - +`, `+ - * / %`, `=== !== < <= > >=`, `&& || ??` and `?:`.
- **Calls.** `Math.round`, `floor`, `ceil`, `min`, `max` and `abs`; arrays support `.map`,
  `.filter`, `.slice`, `.join` and `.length`. A `.map` or `.filter` callback is a single-expression
  arrow function.
- **Event handlers.** An event prop (`on` plus a capital letter, such as `onPress`) takes an arrow
  function whose body is a list of action calls (a state setter, `invoke(capability, input)`,
  `reply(text)` or `openUrl(url)`), or takes a state setter directly. Actions cannot be called
  anywhere else.
- **Rejected.** `function`, `class`, `this`, `new`, `import`, assignment and `++`, `==` and `!=`,
  loops, `try`, `async` and `await`, regular expressions, any name that is not declared (including
  every JavaScript global), and `__proto__`, `constructor` and `prototype`.

## Use it

```text
import { compile } from "@echo-agent/genui/compiler";
import { evaluateCard, resolveHandler } from "@echo-agent/genui/runtime";

const compiled = compile(source);
if (!compiled.ok) {
  // English problems with line and column, written for the model to fix its card
  for (const p of compiled.problems) console.log(`${p.line}:${p.column} ${p.code} ${p.message}`);
} else {
  const input = { sources: { feed: { id: "6f1c", volumeMl: 120 } } };
  const result = evaluateCard(compiled.program, input);
  // result.value: CardElement nodes and strings; event props are BoundHandler values
  // resolveHandler(compiled.program, input, handler, [eventArgs]) gives the actions to apply
}
```

`compile()` returns the program or up to 10 problems, each with a stable `code`. The program is
JSON. `evaluateCard()` returns the evaluated node tree or one error with a stable `code`.
Evaluation is deterministic, reads only the program and its input, and gives the same result for
the same input. `resolveHandler()` evaluates the actions an event produces but does not apply
them.

| Limit | Value | Checked by |
|---|---|---|
| Card source length | 20,000 characters | `compile()` |
| Components in a card | 300 | `compile()` |
| Expression nesting depth, and `const` reference chains | 32 | `compile()` |
| Steps in one evaluation | 10,000 | `evaluateCard()`, `resolveHandler()` |

A step is one expression evaluated, one array item visited, or 100 characters of string built.

## Product declarations

A product declares what its cards may use, and `compile(source, declarations)` checks the card
against it. Without declarations, `compile()` checks syntax and names only.

```text
import { checkDeclarations, compile, type CardDeclarations } from "@echo-agent/genui/compiler";

const declarations: CardDeclarations = {
  catalog: {
    id: "acme.cards",
    version: 1,
    components: [
      { name: "Card", description: "A card.", children: "any" },
      {
        name: "Metric",
        description: "A measured number.",
        props: { value: { required: true, accepts: ["source"] }, unit: { schema: { type: "string" } } },
        children: "none",
      },
      { name: "Button", description: "A button.", props: { label: { schema: { type: "string" } } }, children: "none", events: { onPress: {} } },
    ],
  },
  sources: [{ kind: "record", description: "One record.", params: { type: "object", required: ["id"] } }],
  capabilities: [{ name: "record.open", description: "Open a record.", input: { type: "object" }, confirm: "none" }],
};

checkDeclarations(declarations); // [] when the declarations themselves are consistent
```

- **Components.** A card can use only catalog components and their declared props. With a catalog,
  a component's event props are the ones its `events` lists. `children` is `"none"`, `"any"` or a
  list of component names. A prop's `schema` is a JSON Schema subset (`type`, `enum`, `items`,
  `properties`, `required`, `additionalProperties`); `compile()` checks literal values against it.
- **Provenance.** Every value comes from a data source (`source`), from UI state or an event
  (`input`), or from the card text itself (`literal`). An operation's result carries the provenance
  of all its operands, including an index and a condition. A prop that `accepts: ["source"]`
  rejects `value={120}` and `value={feed.volumeMl + 20}`, so the model cannot write a measured
  number itself.
- **Data sources and capabilities.** `source(kind, params)` must use a declared kind, and its
  parameters must match the kind's schema. `invoke(name, input)` must name a declared capability.
- **Product checks.** A component's optional `check(element, context)` returns English problems for
  the model. If `check` throws, `compile()` throws: that is a product bug, not a card problem.
- The compiled program records the catalog's `id` and `version`.

## Model tool

`genuiEntry()` gives the extension entry that registers the `present_ui` tool. Mount it in a
product's `createEcho({ extensions })`, or return it from a `Product` preset's `extensions`.

```text
import { genuiEntry } from "@echo-agent/genui";

const entry = genuiEntry({
  declarations,                       // the CardDeclarations above
  design: "Keep a card to one focus and one action.",
  example: [
    'const feed = source("record", { id: "6f1c" })',
    'export default (<Card><Metric value={feed.volumeMl} unit="ml" /></Card>)',
  ].join("\n"),
});
```

- **Parameters.** The model passes `source` (the card source), `cardId` (a later card with the same
  id in the session replaces the earlier one) and `altText` (text shown where the card cannot be
  displayed).
- **Description.** The tool description is generated: an English syntax reference, the catalog,
  the data source kinds, the capabilities, the product's design requirements and its example card.
  `genuiEntry()` throws if the declarations are inconsistent or the example does not compile.
- **Result.** The tool compiles the card against the declarations. On success the text only says
  the card was delivered to the client, and the result's `metadata` is the card: the compiled
  program plus `cardId`, `altText` and `origin` (the `sessionId` and `toolCallId` of this call). `metadata` never reaches the model; it is stored in the
  transcript and passed to the client. On failure the result is an error listing the problems with
  line, column and code, so the model can fix the card and call again. If a product `check`
  throws, the model is told the error is not in its card, and the error text goes to `metadata` as
  `checkError`.

## Runtime core

On the client, `createCardRuntime()` runs one card. The product implements the ports, and its
renderer maps each node to a platform component.

```text
import { createCardRuntime, renderViewText } from "@echo-agent/genui/runtime";

const runtime = createCardRuntime(card, declarations, {
  sources: { record: (params) => api.readRecord(params) },          // read with the user's own access
  capabilities: {
    "record.void": {
      prepare: (input) => api.readRecord(input),                     // optional: current state
      describe: (input, current) => ({ title: "Void this feed", rows: [{ label: "Amount", value: "120 ml" }] }),
      execute: (input, ctx) => api.voidRecord(input, ctx),           // ctx.operationId, ctx.origin, ctx.cardId
      refresh: ["record"],                                           // source kinds to read again after success
    },
  },
  confirm: (request) => showConfirmation(request),                   // resolves true when the user confirms
  openUrl: (url) => openLink(url),
  draft: (text) => setComposerDraft(text),
  newOperationId: () => uuid(),
}, { placeholder: "Not available right now" });

runtime.subscribe((view) => render(view));   // view: loading | ready (nodes) | fallback (altText)
await runtime.start();
// a renderer passes an event prop back: runtime.dispatch(node.props.onPress, [eventArgs])
```

- **Check before rendering.** The runtime first checks the card: its shape, the catalog id and
  version, the declared source kinds and capabilities, the components and props, and provenance,
  recomputed from the program. If any check fails, the view is `fallback` and shows only `altText`.
- **Sources.** `start()` reads every source through the product's port for its kind. If one fails,
  only the components that use it are replaced by the placeholder text.
- **State.** A state change re-evaluates the card and notifies subscribers.
- **Actions.** `dispatch()` applies a handler's actions in order. `reply` goes to the draft and
  `openUrl` opens only https links. `invoke` checks the input against the capability's `input`,
  calls `prepare` and `describe`, asks for confirmation unless the capability's `confirm` is
  `none`, then calls `execute` with a new `operationId`. A failed check is reported without asking
  for confirmation. If the result is unknown, nothing is retried automatically; the result's
  `retry()` calls `execute` again with the same `operationId`. After a success, sources of the
  kinds in `refresh` are read again. If an `invoke` does not succeed, the actions after it are not
  applied.
- **Text renderer.** `renderText(nodes)` and `renderViewText(view)` render a card as plain text,
  one component per line with its props, for terminal shells and tests.

## Write receipts

A card write does not go through the agent, but the agent must learn about it. After a write
succeeds, the product's server turns it into an environment message and delivers it to the session
that showed the card, through core's existing inbox:

```text
import { openSessionIngress } from "@echo-agent/core";
import { cardReceiptMessage } from "@echo-agent/genui";

// ctx is the ExecuteContext the runtime gave execute(); the client sends it with the write
const message = cardReceiptMessage({ ...ctx, user: "Mom", at: Date.now() });
const inbox = await openSessionIngress({ sessionId: ctx.origin.sessionId });
await inbox.deliverDurable({ message, dedupeKey: ctx.operationId });
```

- The message tells the model that the user already did this in the app, that it must not do it
  again, and that it should reply only if it has something useful to add. Field values are data,
  not instructions.
- A resident agent runs a turn for the receipt when it is idle; an agent that is not running
  handles it when it next starts.
- Send a receipt only after the write is known to have succeeded. A cancelled or failed write gets
  no receipt.
- Delivering the same `operationId` again while the first receipt is still waiting adds nothing.
  Once the first has been handled, a second delivery adds a second message, so redeliver only when
  the first delivery's result is unknown.
