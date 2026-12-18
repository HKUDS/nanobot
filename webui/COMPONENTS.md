# WebUI components

## Browse the internal gallery

From `webui/`, run:

```sh
bun install --frozen-lockfile
bun run gallery
```

Open `http://127.0.0.1:5173/gallery.html`. The gallery uses the existing Vite development server and the actual application components. It needs no gateway, model provider, or API key. If another Vite server occupies the default port, use `bun run gallery --port 5174`.

The gallery opens in **Previews**, which lists components with working examples. **All source** includes the complete source inventory and marks entries as **Preview** or **Source only**. Source-only entries link to related previews when their direct imports or callers have examples. A bookmarked source-only entry opens the source index automatically.

Search by module name, exported name, path, or the example title in the selected language. Categories separate foundation controls, shared views, conversation, settings, hosts, workbench, icons, and channel-owned interfaces. Each entry shows its source, exports, and direct references. The selected entry is kept in the URL, so it can be bookmarked or reloaded.

The inventory is read from the current checkout. **Refresh inventory** picks up added, removed, and changed source files. Counts are source-module counts: a module can export several components, and several modules can belong to one example family. Direct references include imports, literal dynamic imports, and re-exports, including type references; they exclude tests and the gallery. Indirect plugin registration is not a direct reference, so an empty reference list does not prove that a component is unused.

All foundation controls have live examples. Shared examples cover Markdown, code, math, messages, media, thinking/tool activity, file edits, and file references. Settings examples include the provider management dialog with its search and configuration flow, model controls, capability forms, channel credentials, usage charts, and automation controls. Conversation examples include the composer, prompt navigation, activity and error states. Shell examples include conversation dialogs, mentions, host status, icons, and pane layouts. These examples mount the product components with local data and caller-owned actions.

Change state selectors to inspect streaming, completion, disabled, missing-media, or error states where applicable. Dialog and disclosure examples preserve local drafts; their actions affect only the preview. Use the header to change theme and language throughout the gallery, including navigation, usage notes, and preview controls. Language changes preserve the current preview and its drafts. Component names, API values, source examples, and simulated user content keep their original text.

Feature screens that own gateway requests, session state, or host connections are indexed with their source and callers. Exercise their complete workflows in the running WebUI. The gallery does not emulate those services.

Runtime adapters and presentation views have separate responsibilities. Adapters subscribe to clients, load data, enforce browser restrictions, and perform service actions. Their views receive display data and operation callbacks. Production screens and gallery examples mount the same views, including host menus, pairing, file previews, session tasks, automation results, version information, and notification preferences. Connected source entries link to the corresponding view examples.

Every channel registration has a preview. Channels with shared configuration forms use their production setup view; Linear, Feishu, Weixin, and WhatsApp use their channel-owned views, including authorization, verification, assistant management, and connection reset. The source inventory includes channel `webui/index.ts` registrations as well as `.tsx` components. Connected adapters link to the views they own.

Channel fixture fields, defaults, and requirements come from the Python channel setup contracts. Regenerate `src/dev/gallery/channel-fixtures.ts` with `python webui/src/dev/gallery/generate_channel_fixtures.py` from the repository root after changing those contracts; add `--check` to verify the snapshot. This developer command loads channel descriptors without starting a gateway. Running the gallery uses the committed snapshot and requires no Python process.

Bundled channel marks in `public/brand/channels/` use the SVG paths and brand colors from [Simple Icons v16.38.0](https://github.com/simple-icons/simple-icons/tree/16.38.0) ([CC0](https://github.com/simple-icons/simple-icons/blob/16.38.0/LICENSE.md); trademarks belong to their respective owners). Channel packages select a bundled mark or keep their built-in icon or initials. Channel branding does not fetch remote favicons; account avatars supplied by a connected service are separate.

For channels without a brand mark, set `presentation.icon` to an icon from `src/icons/` or keep the initials. Feishu and its Lark alias share the bot icon. NapCat uses the plug icon for its OneBot bridge.

## Where components belong

| Location | Ownership | Examples |
| --- | --- | --- |
| `src/components/ui/` | Foundation controls and small presentation primitives shared across features | `Button`, `Input`, `ToggleButton`, dialog/menu/tooltip primitives, `StreamingLabelSheen` |
| `src/components/` | Shared content renderers and application-shell compositions | `MarkdownText`, `CodeBlock`, `ImageGallery`, `MessageBubble`, `UpdateNotice` |
| `src/components/shell/` | Application-wide navigation and session actions | Sign-in, routing, temporary chats, restart, rename and deletion |
| `src/components/thread/` | Conversation UI and its display models | Composer, viewport, prompt navigation, activity rows |
| `src/components/settings/shared/` | Reusable settings-specific compositions | Settings rows/groups, feature editors, provider controls |
| `src/components/settings/` | Settings feature screens and their controllers | Models, capabilities, channels, automations |
| `src/components/remote/` | Host selection and connection interfaces | Host switcher, pairing and remote connections |
| `src/components/pairing/` | Chat-channel pairing requests, approval lifecycle, and code input | `ChannelPairingProvider`, `PairingCodePopup` |
| `src/components/workbench/` | Pane layout and its interaction model | `PaneWorkbench` |
| `src/icons/` | Bespoke nanobot icon system (`16×16` and `24×24` SVGs and React components; see [ICONS.md](../ICONS.md)) | `index.tsx`, `factory.tsx`, `svg/*.svg` |
| `src/components/icons/` | Stateful animated icon wrappers | `ThemeToggleIcon.tsx` |
| `nanobot/channels/<channel>/webui/` | Channel-owned screens, components, and translations | Feishu assistants, Linear setup, Weixin connection |

Supporting hooks and display-model helpers stay near the feature that owns them. Keep a component’s styles next to its owner, including responsive, reduced-motion, and forced-color variants. Import standalone CSS from the component. For Tailwind 3 `@layer` rules and overrides that must follow generated utilities, import the owner stylesheet once from [`src/globals.css`](src/globals.css) so the app, gallery, and browser fixtures compile the same cascade. Shared theme tokens live in [`styles/tokens.css`](src/styles/tokens.css); document defaults stay in the entry. The component inventory lists `.tsx` modules; pure `.ts` helpers remain discoverable through their callers and source imports.

`NanobotClient` adapts WebSocket frames into observations for its `ClientRunLedger`. The ledger owns each chat's message delivery, run identities, clocks, and completion records, and returns effects for the client to apply to its queues and subscribers. A dropped connection makes unconfirmed delivery unknown while durable runs remain unresolved. Wire completion still permits late final messages; canonical completion records suppress matching top-level turn events. `useNanobotStream` owns message projection and render batching, while `ThreadShell` adopts canonical history and confirms completion after the messages commit.

`onChat` provides live events to task and model observers. `useNanobotStream` uses `onTranscript` as the single transcript owner, receiving queued events once followed by live events.

## History-boundary motion

History hooks own content preparation, pagination and errors. One older/newer operation may consume several cursor pages: bookkeeping-only pages and unadmitted fragments keep it pending until display content changes, the boundary is exhausted, or a read fails. Content comparison surrounds history admission so live updates, replay identities and usage metadata cannot complete an unrelated pull. Completion publishes the prepared messages and status together; deferred Markdown, images and highlighting remain layout work, not extra loading gates. `usePromptHistory.operation` keeps jump/newer feedback separate from an older-page slot, including failed reads and retry; index errors have no page operation. `ThreadHistorySpring` owns input resistance, gesture thresholds and transient/rest/held targets; Motion owns spring integration, frame scheduling and interruption velocity. The reduced-motion preference removes transient travel while preserving request and committed-slot behavior. The spring never writes `scrollTop`. `ThreadViewport` hands a triggered reveal to a fixed-height slot before the original boundary display unit through `ThreadMessages.beforeUnit`, subtracting that slot from the remaining transform. `ThreadMessages.topInset` remains the single normal gutter at the start of the currently rendered list and does not travel into the middle of the timeline with a loading slot; the header paints inside its own slot, not above it over earlier text. The leading content (including unlinked tasks) has its own stable keyed prelude alongside the display units, preserving identity and disclosure state across remote and local cached prepends. The scroller's `scroll-padding-top` remains the prompt-navigation inset. The preceding message margin belongs before the slot, and reading-anchor measurements exclude the slot only for following units. This keeps the handoff and later prepends continuous without a second scroll writer. The temporary loading slot stays in the message flow while content preparation is pending and on failure, so native scrolling carries feedback out of view; successful content admission, including an exhausted result, removes the slot and its old-boundary gutter, restoring normal message spacing. `ThreadViewport` measures and compensates the active reading anchor through the existing camera when scroll bounds permit; explicit navigation and conversation changes take priority, and at a scroll bound the camera clamps and rebases the reading offset rather than preserving space artificially or restoring an obsolete offset on the next prepend. The leading top inset remains a single normal gutter when the historical boundary is no longer first. Explicit navigation and conversation changes reset the reveal. Boundary feedback without a real request remains transient.

Prompt navigation keeps a three-page raw window. Fragmented turns also retain their single terminal record so the event projector can preserve completion metadata when bookkeeping pages or the terminal page leave that window; skipped raw pages are not accumulated. Accepted metadata survives exhaustion and failed continuation without counting as new display content. Crossed fork boundaries survive skipped pages too; a marker before all visible rows keeps the pull pending until earlier content arrives or history is exhausted. Static ready Blocks appear only during an uncommitted boundary pull; a completed header is hidden and offers no second pagination entry point. Loading continues at the new boundary, where the header binds to the current first display unit for wheel, touch and keyboard alike; page eviction therefore does not remove the header or the message being read. A failure animates the same Blocks in red without visible error text; hovering shows details, and selecting the red Blocks or a fresh boundary gesture retries the failed cursor rather than rereading successful intermediate pages. Failed reads suppress scroll-triggered automatic requests, not explicit user input.

## Theme artwork and surface motion

The application theme remains the single owner for paired day/night artwork. The workspace top bar keeps the original daytime mark and uses a sleeping-cap variant in dark mode; the Star invitation pairs matching day/night illustrations. Both layers reserve the same geometry. `.theme-art` blends opacity for System changes and browsers without native snapshots; a native root View Transition owns the whole-frame fade instead. Reduced motion switches artwork directly. Entry and conversation surfaces keep their normal theme colors without decorative ambient glow.

Dropdowns, popovers, and tooltips use Radix's resolved transform origin so scaling stays on the trigger-facing edge after collision handling. The file context menu uses the pointer location or the focused file as its anchor. Surfaces with slide motion use the resolved side. Radix owns their presence and focus. `SidebarPanel` retains its content until the slot and surface finish their actual exit animations, ignores descendant activity, and cancels teardown when reopened. Closing content is inert and hidden from assistive navigation; callers still own focus restoration. Disclosures keep their existing in-flow height transition and draft retention.

## Typography

Use the text roles in `tailwind.config.js` for shared metrics: `text-ui` for navigation, `text-control-label` for controls, `text-ui-label` for compact labels, `text-caption` for auxiliary text, and `text-title` / `text-ui-heading` for interface headings. These roles stay independent of reading preferences. Register new size utilities in `src/lib/utils.ts` so `cn()` distinguishes them from text colors.

`text-reading` and `.markdown-content` own reading typography; Markdown headings retain relative sizes, and tables, inline code and fenced code preserve their own hierarchy. Browser preferences select small / standard / large body sizes of 16 / 18 / 20px on desktop and 15 / 16 / 18px below 640px. Custom reading sizes use a persisted integer from 14 to 28px on both viewport sizes; switching presets preserves the custom value. The `.reading-typography` scope lets the Appearance live preview use the same tokens with its caller-owned preferences. Latin body line height is 1.625; Chinese, Japanese and Korean retain 1.8. `text-code` and `text-code-dense` share the mono stack and scale to 0.875 and 0.75 of body size. Avoid local font-size or line-height overrides for these roles.

The Composer shares `text-composer` between its textarea and mention overlay, with a 16px minimum and 1.5 line height. Preserve identical text metrics, padding and literal CJK/Latin spacing in both layers. Reading preferences are projected by `useReadingTypography` through document tokens, without changing the root font size, the rem spacing grid or browser zoom.

## Choose an existing component

- Control labels should not be selectable. Native controls, labels, menus, and navigation get `user-select: none` from the base stylesheet; use `select-none` on standalone UI labels. Keep message text, code, and editable values selectable, and use `select-text` for copyable content inside a control.
- Gate focus rings on keyboard modality (`focus-visible`, `group-focus-visible`, `peer-focus-visible`, `has-focus-visible`, or `hasKeyboardFocusIntent`) rather than ungated `focus:` / `:focus` outlines outside `forced-colors` or `contrast-more`; [`eslint.config.js`](eslint.config.js) and [`check-focus-modality.mjs`](scripts/check-focus-modality.mjs) enforce this in CI.
- Check the gallery and current callers before creating a control. Different labels, colors, or sizes usually call for an existing component's options. `Button` already has appearance and size variants; `Input` and `SearchInput` share the input implementation.
- Compose controls for a larger interaction. A settings row owns its layout, while the switch or text field supplies its own focus, disabled, and keyboard behavior.
- Extract a shared component when current callers need the same behavior. Keep feature-specific state and actions in the owning screen. A reusable animation should not import an entire message renderer, and a foundation control should not depend on a settings screen.
- Preserve meaningful differences. A one-shot action and an on/off switch have different interaction contracts even when their silhouettes look similar. Use `className` for local placement; put a shared appearance change in the component or token that owns it.
- For reversible changes (names, membership in a list, preferences), show the user's choice in every affected view immediately. Reconcile it with the gateway in the background. On rejection, restore only that operation's change and retain the input for retry. Test with the request still pending, not only after a fast success.
- For actions with external effects (execution, permissions, installation, connection), immediately show what is being requested; show the result only once confirmed. Keep confirmation and undo boundaries for destructive changes.
- Keep agent execution, sessions, tools, memory, and security policy in the Python gateway. UI components receive display data and caller-owned actions.

### Feedback surfaces

Choose one shared feedback surface for each scenario; do not add custom inline alert banners or floating status bars in feature components:

| Scenario | Canonical component | Notes |
| --- | --- | --- |
| Blocked action, disconnection, failure, or recoverable error | `useToast`, `useToastAttempt`, or `PersistentToast` (`src/components/ui/toast.tsx`) | Put commands or extended diagnostics in the `details` popover and recovery or navigation in `action`. |
| Single-field form validation | Inline `<p role="alert" className="text-destructive">` | Render directly adjacent to the input control and link it via `aria-describedby`. |
| Multi-step guidance or static help | `Dialog` (`src/components/ui/dialog.tsx`) | Keep copy concise per [`.agent/copywriting.md`](../.agent/copywriting.md). |

For example, a caller controls a shared switch:

```tsx
import { ToggleButton } from "@/components/ui/toggle-button";

<ToggleButton
  checked={enabled}
  onChange={setEnabled}
  label="Enable feature"
/>
```

The caller decides how to persist `enabled`; the switch implements the interaction and appearance.

## Maintain the gallery

The development entry is `gallery.html`; its UI and examples live in `src/dev/gallery/`. The Vite `componentGallery` plugin serves the source inventory only during development. The normal production build starts at `index.html` and excludes the gallery entry, inventory endpoint, and source-view data.

Add examples to the appropriate feature file in `src/dev/gallery/`. Gallery translations live in `src/dev/gallery/locales/` under a development-only `gallery` namespace. Keep each locale's keys and interpolation variables aligned. Example `title`, `description`, and `options` fields are translation keys; `code` remains literal source. Use `useGalleryTranslation()` for preview interface copy and the product's existing translations for product controls. Each example names the source modules it actually renders, describes the useful options, and contains a small usage snippet. Mount the actual component and use local state for interactions. Supply fixture data through the component's existing props. When a reusable interface owns client subscriptions or service requests, separate its presentation view from the owning adapter and use that view in production and the gallery. Combine related modules into one example rather than exposing every implementation detail as a separate control. A coverage test checks that every foundation module has an example and that all example source paths exist.

Run the focused gallery and affected component tests, lint, and `bun run build`. The build type-checks the gallery source even though it does not bundle it. Inspect examples in light/dark themes and at narrow widths, exercise keyboard interaction, and verify the affected production screens through the gateway.
