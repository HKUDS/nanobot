# nanobot WebUI (`app`)

Svelte 5 + SvelteKit 3 + Vite 8 + TypeScript 7.1 web application for the
nanobot gateway.

## Commands

```sh
bun install
bun run dev
bun run build
bun run check
bun run lint
bun run fmt
```

Production builds output static assets to `../nanobot/web/dist`. In
development, `/api`, `/auth`, and `/webui` proxy to `NANOBOT_API_URL`
(defaulting to `http://127.0.0.1:8765`).
