# Nanobot WebUI: Browser Workbench for Self-Hosted AI Agents

<!-- Meta description: Run nanobot from a browser WebUI with persistent and temporary chats, visible tool activity, workspace controls, Apps, skill discovery, settings, and Automations. -->

The WebUI is nanobot's browser workbench. It is included with `nanobot-ai` and shares the same gateway, settings, and saved conversations as the terminal UI (TUI).

The chat interface draws inspiration from [agent-chat-ui](https://github.com/langchain-ai/agent-chat-ui).

## Open the WebUI

```bash
nanobot webui
```

On a fresh install, nanobot creates your config and workspace, starts the local gateway, and opens a signed-in browser window at `http://127.0.0.1:8765` (accessible only from your computer). Before your first chat, add a provider and model in **Settings → Models** (see [Configure Your Model](./quick-start.md#2-configure-your-model)).

You can also open **Set up model** beside the send arrow. If you have already typed a message, your draft stays in the composer when you return from settings. Nothing is sent until you send it yourself.

With the official installer, the gateway stays running in the background after you close the browser or terminal. Manage it with `nanobot gateway status`, `logs`, `restart`, and `stop`. For other install methods (such as `uv` or `pip`), use `nanobot webui --detach` or `nanobot gateway --background` to keep it running in the background.

To sign in from another browser on the same machine, copy the **complete login link** printed in the terminal (shaped like `http://127.0.0.1:8765/#...`, including everything after `#`)—the bare address without the `#...` token will not sign a new browser in. Keep that link private. Use `nanobot webui --no-open` to print the link without launching a browser.

In the nanobot desktop app, the native window signs in to its own gateway for you, so Settings has no **Sign out** action for that connection. A browser tab connected to the same gateway can still sign out. Remote connections and model-provider accounts have their own controls.

<details>
<summary>Manual configuration for the local WebUI</summary>

Localhost access does not require a browser password by default. To require a password or allow access from other devices, set `tokenIssueSecret` in `~/.nanobot/config.json`:

```json
{
  "channels": {
    "websocket": {
      "enabled": true,
      "host": "127.0.0.1",
      "tokenIssueSecret": "your-webui-password",
      "websocketRequiresToken": true
    }
  }
}
```

</details>

### macOS Dock icon

On a local macOS desktop, `nanobot webui` adds a Dock shortcut to your running WebUI (`--no-dock` disables it). Quitting or hiding the Dock icon only hides the shortcut; it does not stop the gateway or running tasks.

## Overview

In a Mac desktop window with the red, yellow, and green buttons next to the toolbar, drag the window by the empty space between controls. The cat opens the overview, and toolbar buttons keep their usual actions. In a browser, use the browser's own title bar to move its window.

| Area | What you can do |
|---|---|
| Topics | Start persistent topics or temporary chats; search, rename, archive, fork, or delete topics |
| Conversation groups | Work in up to four topics side by side with resizable panes |
| Activity & context | Inspect reasoning, tool calls, file diffs, token/cache usage, and the file graph |
| Workspace & Access | Pick a project folder and choose **Workspace only** or **Full access** |
| Composer | Send text, images, files, videos, `!` shell commands, `/` commands, and `@` mentions |
| Channels | Connect Telegram, Discord, Slack, Feishu, WeChat, Linear, and more with guided setup |
| Apps | Manage Agent Plugins, CLI Apps, and MCP servers |
| Skills | Inspect installed skills or discover new ones from skills.sh and SkillHub |
| Automations | Review, run, disable/enable, edit, and delete scheduled tasks and local triggers |
| Settings | Configure models, providers, capabilities, appearance, and updates |

## Topics and Panes

Each topic in **Overview** keeps its own history, title, project folder, and linked automations. Use **New topic** for a fresh context, or **New chat from here** to branch off an existing conversation without changing the original.

The agent can name a saved topic once the task is clear, or rename it when you switch tasks. Follow-up questions usually keep the same name. Rename the topic yourself to keep a fixed label. Until a title is set, **Overview** shows the opening message, shortened to one line.

- **Organize:** Use **Rename** in a topic's menu (or double-click its title) to edit a title inline. Renaming, archiving, and deleting update the list immediately. Use **Undo** on the notice to reverse an archive or cancel a pending deletion. If a topic has linked automations, review them before confirming deletion.
- **Bulk actions:** Use a topic row's selection circle, `Cmd/Ctrl+Click`, or **More actions → Select stale 7d** to archive or delete multiple topics at once (press `Esc` to exit selection mode). Archived topics disappear from the ordinary list in every connected window. To bring one back, open **More actions → Archived** and restore it from its menu. Archiving keeps the conversation history and does not stop running tasks. If you archive a new topic before sending its first message, it disappears without an archived entry. This also works with unsent text or attachments. Choose **Undo** in the notification to get the topic and its draft back. In a split view, archiving a conversation removes just its pane from the group. The remaining panes stay open.
- **Delete with undo:** Deleting a topic hides it with an 8-second **Undo** window. Topics with linked automations pause for confirmation in the toast before starting the undo countdown.
- **Navigate long conversations:** Press `Cmd/Ctrl+F` or open message navigation to search questions and replies in the current conversation, including older messages you haven’t loaded. Select a result to jump to it. Leave the search empty to browse your questions, or use the message rail on wide screens. Scroll past the top (or pull down on touch devices) to load older history. `Cmd/Ctrl+K` searches across conversations.

### Keyboard shortcuts

Press `?` outside a text field, `Cmd/Ctrl+/` while typing, or choose **More → Keyboard shortcuts**. To run an action without remembering the keys, open search with `Cmd/Ctrl+K` and type `>` in the empty field. Only commands available in the current view appear. Use `↑` and `↓` to choose, `Enter` to run, or `Esc` to close.

Use `Alt+↑/↓` to switch topics in the same project. Add `Shift` to switch panes instead. `Cmd/Ctrl+Shift+E` archives only the active topic. `F8` focuses the newest actionable notification. Check the topic name, then press `Enter` on **Undo** to restore it.

These shortcuts for switching and archiving stay inactive while the current pane has a draft, even after you move focus. To switch deliberately, use the command list or select a topic. When editing a sent message, resend or cancel the edit before switching or archiving from the command list.

### Edit a sent message

In a saved topic, wait for the reply to finish, then choose **Edit message** beside one of your messages. On mobile, open **Message actions** to find it. Edit the text directly in the bubble. Below it, **×** cancels without changing the conversation or your composer draft. **✓** resends: it replaces the selected message and everything after it in the same topic, then generates a new reply. It does not undo earlier tool actions such as file changes. To keep the original conversation, use **New chat from here** instead.

Other tabs open to the same topic update automatically. A message sent before the resend is discarded if it follows the edited message; a message sent afterward continues the updated conversation.

Original attachments stay with the message; you can add, change, or clear the caption without uploading them again. You cannot add or remove files while editing. If an attachment is missing or you no longer have access to it, resend leaves both the conversation and your draft unchanged. Messages with quotes, mentions, or commands cannot be edited this way.

### Conversation groups and panes

Open a topic's menu and choose **Open in split** (or select multiple topics in **Overview** and choose **Create group**) to arrange up to four topics side by side. Use **Add pane** in the header to start a new blank pane or add an existing topic alongside it.

Selecting a pane targets the composer at that topic. Grouping only arranges panes—it does not merge topic histories. To pull context from another topic, mention it with `@`.

<a id="active-conversations"></a>
<a id="chats"></a>

### Active topics

Use **Active topics** to return to a recent conversation or one that needs attention, even if it is already visible in a pane. Each row shows why it is there, such as a reply in progress or a new reply waiting. Status changes keep a conversation in place; new entries appear at the bottom. Archiving a conversation removes it from the list. When you archive the conversation you're viewing, you stay in the same split group if another pane remains. Otherwise, nanobot opens the first conversation in panel order from the same project that needs attention or has a new reply. If none needs attention or has a new reply, nanobot opens the first remaining chat in the same project, then looks in other projects. You return to Overview only when no active chats remain.

Use the **Group by** and **Filter** icon controls in the panel header when you need to organize or narrow the list. By default, chats remain ungrouped in the order they were added. Grouping by **Status** or **Project** shows each group with its count—hover or open a group on desktop to pick a chat from its cascading submenu, or tap a group on mobile to drill in and return. When grouping by **Project**, standalone topics appear under **Topics**, marked with a speech bubble rather than a folder. The **Topics** group stays visible even when it is the only group. Choose **No grouping** to list topics directly. Filters work independently on both the flat list and any grouping: multiple selections within Status or Project match any selected option (union), combining Status and Project matches both (intersection), and active filters can be cleared at any time. The browser remembers your grouping choice. A fade at the bottom of the list means there are more chats below.

Opening a saved conversation on your computer also adds it to the list on your phone if both are connected to the same gateway. Refreshing or switching devices preserves the order. Starting a saved topic, opening it, or sending a message in WebUI renews its 8-hour **Recently viewed** window without moving an existing entry. Refreshing the page or leaving a tab open doesn't renew it. Replies and automated updates count toward the separate 30-minute **Recently active** window. Use **Pin topic** on any saved row to lock an ongoing task at the top of the panel across the 8-hour expiry window and gateway restarts until you unpin or archive it. Temporary conversations stay on the device where you started them and cannot be pinned.

On desktop, the panel appears automatically when there are active conversations and disappears when the list is empty. Choose **Unpin panel** to use the count in the top bar instead. Hover over the count to preview the list without leaving your draft, then move down to select a conversation. Click the count or press Enter on it to keep the list open. Use Tab to move through its controls and Escape to return to the count.

If you choose **Pin panel** yourself, the panel stays open even when empty. Drag its header or use the arrow keys on the six-dot handle to move it. The browser remembers your choice and the panel position. On mobile, tap the count to open the list.

### Model options for a topic

Open the model preset menu beside the composer to adjust **Reasoning effort** (and **Fast** / **Ultrafast** speed boosts on supported Codex models) for the current topic without changing the shared preset. Switching presets resets these per-topic overrides.

## Composer

The composer supports text, images, documents, videos, slash commands, and `@` mentions. To dictate text, use your device’s keyboard or system dictation.

- **Sending:** On desktop, `Enter` sends and `Shift+Enter` adds a newline. On touch devices, `Enter` adds a newline and the send button submits.
- **Queuing while busy:** While nanobot is replying on desktop, pressing `Enter` adds to a waiting message that sends automatically when the reply finishes. Use **Send now** (or press `Enter` on an empty box) to send it immediately as guidance—a dashed border shows when a follow-up is waiting for the model, returning to normal once the model picks it up.
- **Attachments:** Drop or select images, PDFs, Office documents, or videos (MP4/WebM/MOV, one per message up to 20 MiB; videos play in the WebUI, though the agent cannot analyze video contents yet).
- **Attach host files by path:** Paste a single path to a file in the topic’s permitted workspace. Its filename stays where you pasted it, even in the middle of a sentence. Select the filename to locate its attachment. Pasting a whole sentence leaves it as text; no file is copied.
- **Direct shell commands:** Start a message with `!` (such as `!git status`) to run a command directly in the topic's workspace without calling the model.
- **Mention other topics:** Type `@` to reference other topics in a message—for example, *"Summarize @luma"* or *"Send this update to @luma."*
- **Image generation:** Enable image generation in Settings to create and edit images in chat (see [Image Generation](./image-generation.md)).

## Workspace and Access

The workspace picker opens at the current project. Use the sidebar to start from your home folder, a saved project, or **Desktop** when available. On Windows, open **This PC** in the sidebar, then choose a drive by name and letter in the main pane. Unnamed fixed disks use **Local Disk**. Other drives remain available by letter without probing disconnected devices for a label. On macOS and Linux, click the computer name to browse from the root. The house icon opens your home folder, labeled with its folder name on macOS and **Home** on Linux. These locations belong to the computer running nanobot, even when you connect from another device. To type a path, click the pencil in the address bar or press `Cmd/Ctrl+L`. Choose a suggested folder with the mouse or ↑/↓, then Tab to continue typing or Enter to browse. Only **Confirm** changes the project. Saved topics keep their project folder fixed; start a new topic to work in a different project.

Selecting a project folder sets the working directory for files and shell commands without changing your agent's identity or memory:

| Selected project provides | Agent workspace continues to provide |
|---|---|
| Project `AGENTS.md` | `SOUL.md` and `USER.md` |
| Relative file paths and shell working directory | Long-term memory (`memory/`) |
| The read/write boundary in **Workspace only** mode | Custom skills (`skills/`) and instance state |

> [!NOTE]
> Starting a new topic or selecting a different project does not create separate long-term memory. If you need strict separation between clients or users, use [Multiple Instances](./multiple-instances.md).

Use the access control in the composer to choose between **Workspace only** (file and shell work stays inside the selected project, with narrow read-only access to skills and agent memory wiki) and **Full access** (when allowed by your gateway config). You can switch access mode while a topic is idle.

## Activity, Previews, and Subtasks

### Activity and context usage

While nanobot works, the live activity header (such as **Working 5s**) shows its current step and timer; click it to view full reasoning and tool calls (or set **Settings → Appearance → Activity details** to **Expanded**). After a turn finishes, expand **Worked** to inspect the full trace.

Tasks in persistent topics keep running even if your browser disconnects; status and completed replies sync when you reconnect.

Click the context indicator beside the model badge to inspect:

- **Context usage & recent rounds:** Estimated token usage, generation time, and cache hits (estimates only, not a billing statement).
- **File graph:** Files read since the last compaction and local Markdown links between them. Click any node to inspect its estimated size or preview the file, and scrub the usage bar to replay earlier rounds.

When a conversation grows long, nanobot summarizes earlier turns while keeping your full chat history visible. You can also run `/compact` anytime (see [Memory](./memory.md)).

### File and diagram previews

In a compatible desktop window, click or right-click a generated document to open the original in its default app or show it in Finder, File Explorer, or your Linux file manager. This works only for an unchanged file in the current local project. The download arrow saves the attached copy, even if the original has changed or disappeared, as long as the copy is still available. Remote hosts and regular browsers keep their download controls.

In a streaming reply, a Mermaid block shows source until its closing fence arrives. The visible diagram then renders while the rest of the reply continues. If the renderer fails to load, a retry icon appears next to Copy. Hover over it or focus it to read the error, or click it to render the diagram again without refreshing the chat.

File edits show the path and changed line counts. Change **Settings → Appearance → Edit preview** between **Summary**, inline **Diff**, and **Collapsed diff**. Click any filename to open a read-only preview tab (text previews up to 384 KiB; PNG/JPEG/GIF/WebP images up to 8 MiB; Markdown renders with a **Source** toggle; Mermaid diagrams render automatically). Right-click a file reference or tab to copy its path.

Click a local video link in a reply to play it in the preview tab (MP4, WebM or MOV, depending on your browser). You can also download the video, other binary files such as ZIP archives, and images above the preview limit. These links use the original file, which must still be readable from the conversation.

### Model failures

If a model call fails after automatic retries stop, any partial reply is preserved and the WebUI shows why it failed. Click **Continue** to resume from the saved conversation, or open model settings to fix credentials or switch models. Review completed tool calls before continuing, as the model may re-run tools if needed.

### Delegated work

When nanobot delegates work to subagents, a **Subtasks** bar appears above the composer while tasks are active. Open it to watch live progress, inspect a subtask's read-only trace, or stop an individual subtask. Finished subtasks appear inline beside the message that started them. See [Subagents](./concepts.md#subagents) for cancellation and restart behavior.

## Temporary Chats

Open a new topic and toggle **Temporary chat** in the header when you want a throwaway conversation that does not use your agent profile or long-term memory and is never saved to history.

- You can keep multiple temporary chats open in **Overview** during one browser session.
- Reloading the page, closing the tab, losing the connection, or restarting the gateway permanently deletes all temporary chats.
- Temporary chats always run in the default workspace in **Workspace only** mode and cannot create goals, automations, or subagents.

> [!WARNING]
> Temporary does not mean consequence-free. Prompts still go to your AI provider, and tools can still edit files, run commands, or call external services. Files created by tools are not automatically deleted when the chat closes.

## Channel Chats

In **Overview**, choose a workspace such as **WeChat**, **Feishu**, or **Telegram** to see that platform’s saved conversations. Private chats, groups, and separately recorded group threads open their own history. Accounts on the same platform share a workspace, not a conversation. Each conversation has its own title and `@handle`. If there’s no saved title, WebUI uses a preview of the conversation, or the channel name when there’s no usable preview. You can also find a conversation by `@handle` in the toolbar search.

Sending a new message in WebUI or a connected chat app brings that conversation back to **Overview**. Stopping a reply or checking `/status` leaves it archived.

If you disable a channel and all its conversations are archived, its tab disappears from the active view. Open **More actions → Archived** to find it again.

Nanobot shares the conversation history across the channel and WebUI, but each reply goes only to the place that started the turn. Replies to messages you send in WebUI stream in the browser. For messages sent from the channel, WebUI shows when the conversation is running and refreshes the history after the turn ends. **Stop** can stop work started from either place.

To see which tools ran, open the reply’s message actions and select **Worked**. If there’s no reply, expand **Worked** directly in the thread. Channel history shows tool names, not arguments or raw results.

Only give trusted people access to this WebUI: channel history can include group messages. Channel chats use the gateway's workspace. Start a new channel conversation in the chat app. When you continue it in WebUI, the agent can update its WebUI title without changing the name in the chat app. WebUI cannot clear or delete the original conversation.

## Channels

Open **Channels** to connect Telegram, Discord, Slack, Feishu, WeChat, Linear, and other platforms with credential forms or QR codes. On a local WebUI, nanobot can install missing channel packages for you and prompt to restart if needed.

Test each new channel with a direct message—if the channel replies with a pairing code, approve it right inside the WebUI. For platform-side setup steps (creating bots, tokens, or permissions), see [Chat Apps](./chat-apps.md).

## Apps

Open **Apps** (optionally toggle **Ready only**) and filter by **Agent Plugins**, **CLI Apps**, or **MCP**:

- **Agent Plugins:** Local packages under `<workspace>/plugins/` that bundle skills, MCP servers, or both. Enable them in **Apps** to activate them.
- **CLI Apps:** Local command-line tool adapters on the nanobot host (run in a limited environment without your provider API keys).
- **MCP:** Add stdio, HTTP, or SSE Model Context Protocol servers, or pick from built-in presets (including OAuth presets like Notion, Linear, and Xmind, and keyless search presets like Firecrawl and Parallel Search).

Once enabled, mention a CLI App or MCP server with `@` in the composer to use it in your next message, or invoke plugin skills with `$skill-name`.

## Skills

- **Skills → Installed:** Search, inspect, enable/disable, or delete built-in and workspace skills.
- **Skills → Marketplace:** Browse and install skills from **skills.sh** (requires Node.js / `npx`) and **SkillHub** (no `npx` needed).

> [!CAUTION]
> Marketplace skills are third-party instructions and may include scripts. Review them before installing, and only enable skills you trust with your workspace and tools.

## Automations

The **Automations** view lets you switch between Tasks and Calendar views, filter by status (**All**, **Active**, **Disabled**, **Needs attention**), and run, disable/enable, edit, or delete scheduled tasks and local triggers. Choosing **Delete** hides the task immediately. Select **Undo** within 8 seconds to keep it; otherwise it is deleted.

Create automations from the topic where you want replies delivered. Local triggers need a message each time they run, so copy their `nanobot trigger ...` command instead of using "Run now". See [Automations](./automations.md) for the complete guide.

## Settings and Updates

In the desktop app, open **Settings → System → Local data → Choose source** to copy data from another local nanobot installation. Only new chats are selected by default. You can also copy model settings and API keys if you have not configured a model yet. The current installation and sources with nothing new are excluded, including when you choose a folder manually. Browser tabs and remote connections do not offer this action.

Saving settings does not restart the gateway or disconnect your chat. Run limits apply to newly started work; web search, fetching, and image generation can pick up changes without restarting nanobot. If a setting still needs a restart (for example, a new gateway port or freshly installed channel dependencies), restart when convenient. You can keep using unrelated channels and settings in the meantime. Reverting a pending configuration change clears its notice. Editing the same runtime fields in the gateway’s configuration file uses the same rules.

- **Appearance:** Choose **System**, **Light**, or **Dark** theme, pick a reading text size (Small, Standard, Large, or custom 14–28 px), or choose how much activity/diff detail to show.
- **Settings → Appearance → Style → Custom** accepts PNG, JPEG or WebP images up to 6 MiB each. **Texture** uses one image for both modes or a different one for each, stored in this browser. Like Paper and Sunset, it fades into the margins during conversations. **Wallpaper** fills the window and shares the image, blur and fade settings across the instance. Switching styles keeps both sets of images.
- **Notifications:** Open **Settings → Notifications** to turn on **Browser notifications** (alerts you when a background task finishes or needs attention; click **Test notification** to verify) and **Completion sound**. Works on localhost or HTTPS (on iPhone/iPad, open from the Home Screen).
- **Check for updates:** Open **Settings → About** to check for updates. nanobot does not run automatic background version checks or auto-install updates without your confirmation. See [Updating nanobot](./updating.md).

## Pair a phone

Open the WebUI at an address your phone can reach. Pairing never changes the listener, restarts the gateway or provides a relay.

- On a trusted LAN, you can connect directly to a private IPv4 or IPv6 unique-local address, for example `http://192.168.1.5:8765`. The gateway must already listen there. HTTP and WS send credentials and chats without encryption.
- For public addresses, hostnames and proxies, use [gateway TLS](./websocket.md#tlsssl) or a local HTTPS reverse proxy such as Tailscale Serve. Preserve the public host and set `X-Forwarded-Proto: https` for HTTP and WebSocket requests. If needed, configure `channels.websocket.publicWsUrl` with the public `wss://` address.

1. In **Settings → Devices**, choose **Connect phone** and scan the single-use code within five minutes.
2. Choose **Allow** only if you just scanned the code yourself. The phone gets access to the WebUI, including chats and settings. Approval expires after 45 seconds or when the code expires, whichever comes first.
3. To disconnect a phone, remove it from **Devices**. It must pair again to reconnect.

You can also run `nanobot mobile pair --host https://your-host` and approve in the terminal. With `--no-wait` or piped output, approve in **Settings → Devices** instead.

## Sharing Access

The WebUI is an admin workbench for one nanobot instance. Everyone signed in to the WebUI shares all topics and administrative controls—there are no per-user accounts or private topics.

- Only share WebUI access with people you trust to administer the same agent.
- To let others chat without admin access, connect a [chat app](./chat-apps.md) and approve them via pairing or allowlists.
- To isolate memory and data between different users or clients, run [separate instances](./multiple-instances.md).

## LAN Access

To access the WebUI from another device on your local network, bind it to `0.0.0.0` and set a password (`tokenIssueSecret`):

```json
{
  "channels": {
    "websocket": {
      "host": "0.0.0.0",
      "port": 8765,
      "tokenIssueSecret": "your-secret-here"
    }
  }
}
```

The gateway refuses to bind to `0.0.0.0` (or `::`) without `token`, `tokenIssueSecret`, or `trustedProxyAuth`. After restarting, open `http://<your-ip>:8765` on the other device and sign in with your secret.

- **Remote installs:** By default, remote browsers cannot install optional packages or marketplace skills. Only enable `tools.webuiAllowRemotePackageInstall: true` on private deployments where every WebUI user is trusted to install packages and scripts on the host.

## Troubleshooting

If the WebUI will not open, check these in order:

1. `nanobot agent -m "Hello!"` works in the same Python environment.
2. `channels.websocket.enabled` is not set to `false` in `~/.nanobot/config.json`.
3. `nanobot gateway` is running.
4. You are opening port `8765` (WebUI), not `18790` (gateway health check).
5. For LAN access, `host` is `"0.0.0.0"` and `tokenIssueSecret` (or `token`) is set.

For more help, see [WebUI Problems](./troubleshooting.md#webui-problems).
