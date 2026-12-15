# nanobot Terminal UI

The terminal UI is a TypeScript client for nanobot's existing WebSocket gateway. It owns presentation and input only; the Python gateway remains the single implementation of sessions, the agent loop, tools, memory, and security policy.

```bash
bun install --cwd tui
bun run --cwd tui check
bun run --cwd tui test
bun run --cwd tui build
```

## Source layout

Code under `src/` is grouped by responsibility: `app/` coordinates the retained UI, `client/` owns gateway transport and API projections, `composer/` owns draft and queue state, `menus/` and `views/` own interactive surfaces, `rendering/` owns transcript presentation, and `platform/` contains host-specific integration. Unit and component tests stay beside the feature they cover; cross-module behavior tests live with the owning `app/` or `client/` boundary. The production build still starts from `src/index.ts`, so colocated `*.test.ts` files are not part of the compiled executable.

`nanobot` (or the explicit `nanobot agent` form) launches this client, leases the shared local gateway or starts it on demand, and passes the local bootstrap endpoint through environment variables. The client paints before gateway readiness, retries bootstrap in the background, and obtains fresh WebSocket and REST credentials for each connection. Other terminals and the WebUI keep that gateway alive; the final interactive launcher to exit releases the on-demand process. `/detach` closes the TUI after promoting the gateway to persistent background mode, keeping any active agent turn running without clients; the restored terminal prints the exact stop command for that config and explicit workspace. `nanobot gateway --background` can start or promote it persistently before opening a client. Source checkouts automatically align dependencies with `bun.lock` before launch; released installs use a version-matched, checksum-verified archive that keeps the executable together with its licenses, notices, corresponding application source, source offer, and relinking instructions. Startup fails explicitly if the native client is unavailable. The legacy Python prompt is selected with `nanobot --classic` or `nanobot agent --classic`.

The TUI uses OpenTUI's retained full-screen layout: the transcript reflows with the terminal while the composer stays fixed at the bottom. Mouse and keyboard scrolling operate inside the transcript, and leaving the TUI restores the previous terminal screen.

Assistant math written with `$...$`, `$$...$$`, `\\(...\\)`, or `\\[...\\]` is presented as Unicode plain text so formulas remain readable in terminals without a math renderer. Currency and LaTeX inside inline or fenced code remain literal.

Mermaid diagrams appear after a reply finishes. Press `Ctrl+G` or run `/diagrams` to open the viewer, where you can zoom, pan, switch diagrams, and view or copy the source. Keyboard shortcuts are shown at the bottom. Press `q` or `Esc` to return without losing your draft or reading position. If a diagram cannot be displayed, its source remains available.

On macOS, diagrams use installed Heiti SC Light and Medium fonts. The system resolves their location automatically; no font-path configuration or download is needed. If the font lookup fails, check that Heiti SC is available in Font Book. On Linux, Chinese diagram labels require Noto Sans CJK; Debian and Ubuntu provide it through the `fonts-noto-cjk` package. DejaVu Sans supports diagrams whose labels fit its character set, but does not provide Chinese glyphs. Windows uses Microsoft YaHei. Diagram source remains available while fonts or required glyphs are unavailable.

Automatic theme selection follows the terminal's OSC 10/11 responses. Until a response arrives, the TUI uses the terminal's default foreground and background without semantic colors or color animations. Terminals that do not answer keep this readable fallback. Use `nanobot --theme light` or `nanobot --theme dark` to select a color palette explicitly.

Terminals that support the [Program Status Protocol (OSC 7501)](https://www.superlogical.com/rex/docs/build/program-status) can show which nanobot pane is working, waiting for you, finished, or failed. Status reports contain no chat content or workspace path. Exiting or detaching clears nanobot’s status from the pane.

## Herdr pane titles

When Herdr supplies `HERDR_ENV=1` and `HERDR_PANE_ID`, nanobot keeps the same full-screen layout, controls, and navigation available in any other terminal. Its only host-specific behavior is reporting the latest user task as the Herdr pane title through the supported pane CLI. Creating a new chat, switching to a chat without a task, and exiting the TUI clear that title. The Herdr CLI integration sends no metadata other than the title.

The model preset and workspace access labels above the composer are live controls. Click either label, then click a choice; arrow keys, `Enter`, and `Esc` provide the same flow without a mouse. Changes reuse the gateway's normal model command and workspace policy checks.

When you scroll away from the latest output, the scrollbar and `Ctrl+End` hint appear only until you return to the bottom. Large pastes are represented by a short editable placeholder in the composer; nanobot sends the original text unchanged. Press `Ctrl+V` or `Alt+V` while the composer is focused to attach an image from the system clipboard. Image bytes stay behind removable `[Image #n]` placeholders until the message is sent; each placeholder behaves as one unit, and deleting it removes its image.

Paste a workspace file path by itself to reference that file at the cursor. For example, `Keep [Image #1: before.png]; change [Image #2: after.png].` keeps both references in the message when you send it. Moving a reference within the sentence does not change its number. If you remove an attachment, the editor shows the remaining numbers before you send. Pasting a whole sentence leaves it as text.

While nanobot is working, the composer prompt becomes `Enter send now  Tab send next`; narrow terminals shorten it to `Enter now  Tab next`. The footer shows progress and elapsed time without repeating the latest tool activity already visible in the transcript.

Type `/` to discover slash commands published by the connected gateway. Use the arrow keys to move, `Tab` to complete, and `Esc` to close the menu.

Type `@` to complete installed CLI apps, configured MCP servers, or saved sessions through the same gateway metadata used by the WebUI. While nanobot is working, `Enter` sends immediately, `Tab` waits until the current response is finished, and `Option+Up` on macOS (`Alt+Up` on Windows/Linux) returns the latest waiting message to the composer for editing. Waiting messages stay visible above the composer. `/goal <task>` follows the same keys: `Enter` sends the goal into the running conversation, while `Tab` waits for the current response to finish. Use `Shift+Enter` for a newline; `Ctrl+J` is the universal fallback when a terminal cannot distinguish modified Enter keys. `Alt+Enter` and `Ctrl+Enter` are also accepted when distinguishable. Unsent prompts return to the composer if the turn stops or fails.

Use `/sessions` to search and switch persisted conversations without leaving the terminal. `/new-chat` preserves the current conversation and starts another one; nanobot's existing `/new` command keeps its cross-channel behavior and resets the current chat. Each launch starts a new session using the launch directory as its workspace; `--session` selects an existing session and `--workspace` overrides the launch directory. On exit, the restored terminal prints a ready-to-run `nanobot agent --session ...` command that resumes the current session. In terminals that support [program resume (OSC 7577)](https://www.superlogical.com/rex/docs/build/program-resume), a restored pane can reopen the last attached local chat. Quitting or detaching intentionally clears the request. When earlier transcript pages exist, press `PageUp` at the top to load them in place.

The native client accepts bare WebSocket chat IDs or `websocket:<id>` selectors. Use `nanobot agent --classic --session <channel:id>` to resume a session owned by another channel; the TUI never silently maps one channel's identity into the WebSocket namespace.

Sessions are live across clients: if two terminals or the WebUI attach to the same session, an accepted user message and the resulting agent/tool stream appear on every attached client while the gateway executes the input only once.

With the chat idle and the composer empty, press `Esc` twice to select your latest editable message. Use `↑`/`↓` to choose another, then `Enter` to edit its text. Press `Enter` again to replace the conversation from that message and generate a new reply in the same chat. `Esc` cancels without changing history. Editing a message does not undo earlier tool actions or file changes.

`/branch` creates a new saved conversation from a completed reply without changing the source session. The picker uses durable history indices, so paginated transcripts branch at the selected turn rather than the currently visible row.

`/context` explains the session-owned material available for the next agent turn: the compacted summary, replayable raw suffix, and an estimated token count. It deliberately does not expose private reasoning and does not pretend to be the complete model prompt; workspace instructions, memory, and skills are assembled separately by the Python runtime.

`/usage` shows the latest measured context occupancy and up to eight recent logical model rounds from the latest history page, matching the WebUI usage chart. Bar heights represent input tokens; orange indicates uncached input, teal indicates cached input, and gray means cache usage is unknown. Use `Left`/`Right` to inspect a round's input, output, cache hit rate, generation time, and estimated-usage indicator; `Esc` closes the panel. Details collapse in short terminals. The panel refreshes when a turn ends while open. Missing usage is not treated as zero, and a successful compaction hides the old context meter until a later request reports context usage. Bar heights and cache boundaries are rounded independently to eighths of a character row; positive input always occupies at least one eighth. Mixed full cells use both foreground and background colors. If a partial top cell contains empty space and both token categories, it keeps its height and uses the larger category's color because a terminal cell has only two colors. Use the numeric details for exact token counts; the chart remains a grid approximation.

`/diff` opens the latest turn's file changes in a full-screen unified diff. Use `Left`/`Right` to switch edits, `PageUp`/`PageDown` or `Home`/`End` to navigate, and `Esc` to return to chat. The gateway remains the source of the patch; the TUI never rereads workspace files to rebuild it. The footer reports provider token/cache usage when available, and tool activity uses compact, tool-specific summaries while retaining the full event history behind `Ctrl+O`.

`/config` (or launching with `nanobot agent --open config`, `nanobot onboard --wizard`, or `nanobot agent` on an uninitialized home) opens the full-screen configuration and guided setup surface inside the Agent TUI, talking to the same gateway settings endpoints as the WebUI. It includes a guided 4-step Quick Start (browser OAuth accounts with live catalog verification, API-key providers with read-only connection tests, local servers, and custom OpenAI/Anthropic-compatible endpoints), Models & fallback call-order management (`p` set primary, `[`/`]` reorder, `f` toggle fallback, `t` live 256-token reply probe, `d` delete), Channels (credential validation, dependency installation, live enable/disable), Capabilities (web search, image generation, voice transcription, Dream memory), and Runtime & security (all gateway-validated runtime settings organized across 7 groups with shell sandbox readiness check and global `/` search). Secrets stay masked during entry and paste; edits save live and `Ctrl+C` exits immediately even while waiting for gateway startup or OAuth approval.

For regional or subscription keys, select **API endpoint** with `←` or `→` and check the URL before saving. You can also enter a custom URL. **Test connection** checks the current draft without sending a chat message. A public model list can confirm reachability without verifying the key. If you change the saved endpoint, re-enter the key and any saved secrets for the new destination. Press `Ctrl+S` to save.
