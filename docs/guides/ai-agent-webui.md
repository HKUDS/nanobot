# How to Use an AI Agent WebUI with nanobot

nanobot includes a browser WebUI for persistent chat sessions, visible agent activity, workspace controls, Apps, MCP presets, Skills, settings, and Automations.

## What you will build

- a local browser workbench
- one persistent chat session
- a visible timeline of agent messages, tool calls, and file edit diffs
- a gateway-backed WebSocket connection

## When to use this

Use the WebUI when you want a local AI agent interface that is easier to operate than a terminal, especially for project work, file attachments, model switching, workspace selection, Apps, Skills, and scheduled automations.

## Before you start

Complete [Quick Start](../quick-start.md) if nanobot is not installed or cannot reply yet. If you already have a working WebUI or CLI session, continue here using that instance; no reinstall or second gateway is needed.

The published wheel already includes the WebUI bundle. You only need the `webui/` source directory when changing the frontend.

## Minimal working example

```bash
nanobot webui
```

The launcher checks setup, enables the local WebSocket channel after confirmation, starts the gateway, and opens the browser.

Each edited file has one row per turn. The green and red numbers compare the file before its first edit with the latest successful edit. Choose a summary, show the changes inline, or keep them collapsed until you need them. If the combined diff is unavailable, the row says so instead of showing only the last edit. File previews use the chat's current workspace access mode: restricted access stays inside the selected workspace, while Full Access can preview files outside the workspace when the gateway allows it.

## Task notifications

When nanobot is in the background, notifications tell you when a task finishes, fails, or needs attention. Click a notification to return to the chat.

1. Open **Settings → Notifications**.
2. Turn on **System notifications** in a supported desktop window or **Browser notifications** in a browser. Allow notifications when prompted. The two settings are independent. A browser needs HTTPS or localhost. On iPhone or iPad, open the web app from the Home Screen.
3. Select **Test notification**. If nothing appears, check system notification settings and Do Not Disturb. In a browser, also check site permissions. A test notification takes you back to Settings.
4. **Show reply preview** is off by default. If you enable it, your lock screen can show the topic title and a short excerpt from a completed reply. The desktop app uses your custom title or the saved topic title. If neither exists, it shows **nanobot**, not your first message. The browser uses your question instead. Temporary chats, failures, interruptions and incomplete desktop replies show only the task status. Your system controls grouping and appearance.
5. Enable **Completion sound** separately if you want a chime.

If the app cannot confirm that you turned off notifications or previews, it pauses notifications in that window. Select **Check again** and turn the switch off again if necessary. Confirm the change before you reload or quit.

Keep the WebUI connected. Desktop notifications require a running app with a window that can still receive task updates. The gateway alone cannot send them. If the desktop app cannot send system notifications, it does not switch to browser notifications.

## Production notes

- Use `nanobot gateway --background` when you do not want to keep a terminal open, then open the configured WebUI URL in a browser.
- Use `nanobot gateway status`, `logs`, `restart`, and `stop` to manage a background gateway.
- If you expose the WebUI beyond localhost, set a token issue secret and review workspace/tool access.

## Security notes

- The first-run WebUI path binds to `127.0.0.1` by default.
- Do not expose the WebUI on a LAN or public host without an intentional access model.
- Keep file and shell tools scoped to the workspace before inviting other users.

## Troubleshooting

- The WebUI is served by the WebSocket channel on port `8765` by default.
- The gateway health endpoint is separate from the browser UI.
- If the page opens but messages fail, check provider setup with `nanobot agent -m "Hello!"`.

## Related nanobot docs

- [Nanobot WebUI](../webui.md)
- [Quick Start](../quick-start.md)
- [WebSocket protocol](../websocket.md)
- [Configuration](../configuration.md)
