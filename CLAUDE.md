# CLAUDE.md

This file applies to the whole repository. echo-agent has one composition root and three front doors: products and the CLI assemble through `createEcho()`; adding tools, prompt sections, compaction stages, or hooks means writing an extension; a new shell is an extension that injects the `AgentRuntime` service. The `Agent` class is internal to core; `echo.agent` is the `AgentRuntime` protocol, see `docs/decisions/implemented/2026-09-07-agent-class-internal.md`. Do not duplicate assembly logic at any other entry point.

## Pre-release: get the foundation right

**Revisit and delete or rewrite this section after the first tagged release.** There is no published version to stay compatible with. When a public API, package boundary, or on-disk format turns out to be wrong, fix the root cause and update every reference, test, and document in the same change — no compatibility aliases, no silent fallbacks papering over the problem.

This is not a license to widen the change: before altering a public API, a persistence format, a cross-package boundary, or the overall architecture, state the impact and the migration, then get confirmation.

## Repository map

| Path | Responsibility |
|---|---|
| `packages/core/` | Runtime, engine, provider adapters, state, memory, tasks, and the extension API |
| `packages/base/` | `@echo-agent/base`: the assembly layer. Launcher parts, the product contract, the shell port, host capabilities (credentials, settings, project instructions, the observe panel) and the pipe form. No terminal dependency |
| `packages/mcp/` | `@echo-agent/mcp`: the MCP client. Implements core's `AgentMcpPort` — connects MCP servers over stdio or Streamable HTTP and registers their tools on the agent. Depends on `packages/core` and the MCP SDK only |
| `packages/genui/` | `@echo-agent/genui`: generative UI. The model writes ```ui blocks (JSX plus JavaScript) inside its answer; they are compiled as they stream, run in a QuickJS sandbox, and handed to a renderer as component-tree patches. The root entry is the agent-side extension (prompt section, problem reports) and `createUiSession`, which carries user actions back into the session. `/compiler` and `/runtime` do not depend on core and use no platform globals, so they run in browsers and React Native; `/quickjs` is the QuickJS engine and `/web` the web reference renderer. The terminal renderer lives in `packages/tui`. Design: `docs/design/generative-ui.md` |
| `packages/tools/` | `@echo-agent/tools`: the standard tool packs for acting on the outside world — `echo:workspace` (files and search), `echo:shell` (bash, background jobs, the OS sandbox) and `echo:web`. They belong to no product; a product mounts the ones it wants. Depends on `packages/core` and `packages/base` only |
| `packages/tui/` | `@echo-agent/tui`: the terminal shell — the interactive TUI and the first-run setup, packaged as the terminal implementation of the shell port |
| `packages/cli/` | `echo-agent`: the general agent product. Its identity section, its `Product`, its executable. It picks the terminal shell and mounts the tool packs from `packages/tools` like any other product would |
| `packages/coding/` | `echo-coding`: the coding agent product, a sibling of `echo-agent`. It depends on `packages/base`, `packages/tools` and `packages/tui`, never on another product. It owns the `echo:coding` prompt pack, `echo:worktree` and its permission defaults, and mounts `echo:workspace` / `echo:shell` / `echo:web` from `packages/tools` |
| `examples/` | Runnable samples that consume the public API from tarballs |
| `test/` | Repository-level distribution and documentation gates |
| `scripts/` | Inventory, documentation checks, and repository tooling |

Use Bun to manage the workspace, run scripts, and run tests. Do not introduce a second package manager or lockfile.

## Tests are evidence, not design authority

- Tests describe current behavior; they do not by themselves prove it is correct. When a design decision changes, change the stale implementation and its tests together, and say why.
- To describe what the code *does*, cite public types, implementations, and reproducible behavior. To describe what it *should* do, cite a design decision the user confirmed.
- Design authority lives in this repository: `docs/design/` holds the current design, `docs/decisions/` the record. Sibling repositories on this machine are separate lineages — answer design questions from this repository's documents and code, never from theirs.
- **A document you cannot write may be a code problem.** If one concept has two sources of truth, a boundary cannot be defined, or failure semantics conflict, report both sides with source symbol links, named tests, and a reproduction command — do not invent a coherent story on the code's behalf.
- Only a precise machine criterion counts as "guarded." Comments, narrow tests, and review habits are "discipline" — say which one you mean.
- Every fact has exactly one authoritative home. Link to it from elsewhere; never copy a second version that will rot on its own.

## Writing documentation from source

1. Start from the action a reader wants to complete, or the design question they need answered.
2. Trace from the public entry point through types, implementations, error paths, and tests. Do not read only the facade or the comments.
3. Verify commands, environment variables, defaults, lifecycles, and failure behavior by running them. A fixture proves only what the fixture covers; it never stands in for a live service.
4. Write the current behavior, the reasoning, the trade-offs, and the failure modes. Do not restate the source tree in prose.
5. Comments and docs carry stable semantics, ordering, ownership, and safe usage — not reasoning history or review archaeology.

Registration and bilingual rules:

- `docs/docs.manifest.json` registers only documents that already exist and are meant to be maintained. Registration means the document is subject to the gates; it does not mean the content has been approved. Planned files belong in issues, not in the manifest as dead placeholders.
- When an entry is marked bilingual, the English `.md` and Chinese `.zh.md` keep the same sections, lists, tables, and code blocks, with code blocks byte-identical.
- Update `.i18n.yaml` only after the two sides have been confirmed to say the same thing: either a human confirmed it, or the independent back-translation check in [`.claude/skills/bilingual-docs/SKILL.md`](.claude/skills/bilingual-docs/SKILL.md) passed with no open discrepancy. The hash proves nothing changed after that confirmation; it does not prove the translation is right.
- TypeScript samples must compile standalone. Relative Markdown links must point at targets that already exist.
- Source links do not use line numbers: write declarations as `file.ts#symbol=Qualified.name` and tests as `file.test.ts#test=<test-title-slug>`. The gate only proves the anchor still exists; it does not prove the semantics inside that symbol are unchanged.

## Commands and evidence

```bash
bun install
bun run typecheck
bun test <relevant-test-files>
bun test
bun scripts/docs-lint.ts
bun test test/docs.test.ts test/export-jsdoc.test.ts
```

- Run the narrowest relevant tests first when changing behavior. Do not reach for the full suite instead of locating the problem.
- Run the API snapshot when public exports change; run the distribution gate when package, export, or Node/Bun consumption surfaces change.
- Provider request shapes can be proven with mocks and fixtures. Claiming a live provider works requires evidence from the real API.
- Run the docs lint and documentation tests after documentation changes — but a green gate does not make the technical narrative or the translation correct. Human review still applies.
- Reserve the full suite for cross-module changes and final integration. Do not re-run checks that already passed in the same state.

If the baseline is already red, show separately that this change adds no new failures, and report the remaining ones. Do not repair unrelated scope to buy a green run, and never report red as green.

## Editing and handoff

Read the relevant implementation, its tests, and the current diff first. Preserve the user's in-flight edits. Ask before deleting files, refactoring across modules, changing a public API or the architecture, adding or removing dependencies, or touching CI and build configuration. Do not commit, push, or publish a package unless explicitly asked.

When handing off, state what changed, the key design judgments, the verification you actually ran, and what is still broken.
