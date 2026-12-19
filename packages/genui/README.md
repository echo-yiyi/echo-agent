# @echo-agent/genui

Echo's generative UI. A model writes a card as restricted JSX, a JavaScript subset plus JSX. This
package compiles it into a platform-neutral card program and evaluates that program with its own
interpreter. The model's code is never run as JavaScript: there is no `eval`, no `Function` and no
JavaScript sandbox.

> **Runs anywhere.** Both entry points are plain TypeScript with no dependencies and no use of Node,
> Bun or DOM globals. They are meant to run on the agent side, in a browser and in React Native.
> The package ships compiled JavaScript with type declarations, and Bun resolves the TypeScript
> source.

> **Status: `0.x`, first batch.** The package has the parser, the compiler, the card program
> format and the expression interpreter. Component catalogs, data source kinds, capabilities, the
> model tool and the runtime core that applies actions come in later releases. Until `1.0`, a
> minor version may contain breaking changes.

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
