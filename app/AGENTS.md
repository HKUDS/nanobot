# Working on `app`

## Svelte 5 & SvelteKit 3

- Use modern Svelte 5 and SvelteKit 3 idioms only: runes (`$state`,
  `$derived`, `$effect`, `$props`), snippets (`{@render}`), `@attach`
  attachments, and `svelte/*` built-ins (`svelte/reactivity`,
  `svelte/attachments`, etc.).
- Avoid legacy or deprecated patterns slated for removal (no `export let`,
  `$:`, `<slot>`, `createEventDispatcher`, `on:` directives, or legacy
  actions where attachments apply).
- Keep execution and policy in the Python gateway and shared protocol
  contracts in `packages/client-*` UI-agnostic.

## Styling

- Style components with Svelte `<style>` blocks and plain CSS. Never
  install atomic CSS frameworks (no Tailwind, UnoCSS, etc.).
- Prefer modern, widely supported CSS features (`@layer`, CSS custom
  properties, native nesting, container queries, `:has()`, etc.).

## `src/lib` Structure & Refactoring

- Keep `src/lib/` cleanly split between UI and logic in clear, purposeful
  subfolders (e.g., `components/` for reusable UI primitives and feature
  components; `api/`, `state/`, `utils/`, `types/` for gateway transport,
  reactive state, helpers, and contracts).
- Avoid barrel files (`oxc/no-barrel-file` is enforced); import modules
  directly through `#lib/...`.
- Extract shared logic and reusable components proactively on the fly
  without asking so `src/lib/` stays modular and cohesive.

## Verification

Run from `app/` after edits: `bun run fmt:check`, `bun run lint`,
`bun run check`, and `bun run build`.

## Svelte MCP Server

Use the Svelte MCP server tools for Svelte 5 and SvelteKit work:

- `list-sections`: Call first on Svelte/SvelteKit topics to discover
  documentation sections (`title`, `use_cases`, `path`).
- `get-documentation`: After `list-sections`, analyze `use_cases` and fetch
  all sections relevant to the task.
- `svelte-autofixer`: Mandatory whenever writing Svelte code; keep calling
  it until no issues or suggestions remain before replying.
- `playground-link`: Only after asking and receiving user confirmation, and
  never when code was written to project files.
