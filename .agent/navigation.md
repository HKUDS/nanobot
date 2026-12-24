# Code and test map

[Gateway and agent](#gateway-and-agent) · [WebUI](#webui) · [TUI](#tui)

## Gateway and agent

| Behavior | Source | Tests |
| --- | --- | --- |
| Chat channels and setup | [Channel packages](../nanobot/channels/) | Each package's `tests/` and [shared channel tests](../tests/channels/) |
| Provider selection and requests | [Routing](../nanobot/providers/routing.py), [adapters](../nanobot/providers/) | [Providers](../tests/providers/) |
| Configuration and live settings | [Schema](../nanobot/config/schema.py), [loader](../nanobot/config/loader.py), [live settings](../nanobot/config/live_settings.py) | [Config](../tests/config/), [settings runtime](../tests/webui/test_settings_runtime.py) |
| Tool arguments and execution | [Tools](../nanobot/agent/tools/), [shared contract](../nanobot/agent/tools/base.py) | [Tools](../tests/tools/), [runtime tools](../tests/agent/tools/) |
| Shell processes and output | [Process trees](../nanobot/execution/processes.py), [exec sessions](../nanobot/agent/tools/exec_session.py) | [Platforms](../tests/tools/test_exec_platform.py), [cleanup](../tests/tools/test_shell_reap.py), [budgets](../tests/tools/test_shell_execution_budgets.py) |
| HTTP redirects and DNS | [HTTP](../nanobot/execution/http.py), [network policy](../nanobot/security/network.py) | [Web fetch](../tests/tools/test_web_fetch_security.py), [image generation](../tests/providers/test_image_generation_security.py) |
| MCP | [Servers](../nanobot/agent/tools/mcp.py), [OAuth](../nanobot/webui/mcp_oauth_api.py), [presets](../nanobot/webui/mcp_presets_api.py) | [Tools](../tests/tools/test_mcp_tool.py), [connections](../tests/agent/test_mcp_connection.py), [presets](../tests/webui/test_mcp_presets_api.py) |
| Slash commands | [Router](../nanobot/command/router.py), [built-ins](../nanobot/command/builtin.py) | [Commands](../tests/command/) |
| Turn scheduling, cancellation and delivery | [Agent loop](../nanobot/agent/loop.py), [delivery](../nanobot/agent/turn_delivery.py) | [Concurrency](../tests/agent/test_loop_concurrency.py), [cancellation](../tests/agent/test_task_cancel.py), [delivery](../tests/agent/test_turn_delivery.py) |
| Model iterations, retries and injected input | [Runner](../nanobot/agent/runner.py), [pending inputs](../nanobot/agent/pending_inputs.py) | [Runner](../tests/agent/test_runner_core.py), [fallback](../tests/agent/test_runner_fallback.py), [injections](../tests/agent/test_runner_injections.py) |
| Subagents and background sessions | [Subagents](../nanobot/agent/subagent.py), [tool](../nanobot/agent/tools/subagent.py), [client tasks](../packages/client-core/client-subagent-tasks.ts) | [Sessions](../tests/agent/test_subagent_sessions.py), [API](../tests/webui/test_subagent_api.py) |
| Multi-turn goals | [Goals](../nanobot/goal/), [state](../nanobot/session/goal_state.py) | [State](../tests/session/test_goal_state.py), [continuation](../tests/agent/test_runner_goal_continue.py), [WebUI](../tests/webui/test_goal_state.py) |
| Prompts, skills and context limits | [Context](../nanobot/agent/context.py), [skills](../nanobot/agent/skill_sources.py), [limits](../nanobot/agent/context_governance.py) | [Context builder](../tests/agent/test_context_builder.py), [skills loader](../tests/agent/test_skills_loader.py), [limits](../tests/agent/test_context_governance.py) |
| Memory, Dream and compaction | [Memory](../nanobot/agent/memory.py), [Dream](../nanobot/agent/dream.py), [compaction](../nanobot/agent/autocompact.py), [summaries](../nanobot/session/summary.py) | [Memory store](../tests/agent/test_memory_store.py), [Dream](../tests/agent/test_dream.py), [compaction](../tests/agent/test_autocompact_unit.py) |
| Automations | [Cron](../nanobot/cron/), [triggers](../nanobot/triggers/), [routes](../nanobot/webui/automation_routes.py) | [Cron](../tests/cron/), [triggers](../tests/triggers/), [chat binding](../tests/webui/test_automation_chat_binding.py) |
| Apps and plugins | [Plugins](../nanobot/agent/plugins.py), [apps](../nanobot/apps/), [CLI apps API](../nanobot/webui/cli_apps_api.py) | [Plugins](../tests/agent/test_agent_plugins.py), [apps](../tests/apps/), [CLI apps](../tests/cli_apps/) |
| Session persistence and recovery | [State](../nanobot/session/state.py), [SQLite](../nanobot/session/sqlite_store.py), [recovery](../nanobot/session/recovery.py) | [Sessions](../tests/session/), [loop recovery](../tests/agent/test_loop_recovery.py) |
| Client events and displayed history | [Delivery](../nanobot/webui/outbound_delivery.py), [transcript](../nanobot/webui/transcript.py) | [WebUI](../tests/webui/), [WebSocket](../nanobot/channels/websocket/tests/) |
| Workspace access and sandboxing | [Policy](../nanobot/security/workspace_access.py), [files](../nanobot/execution/files.py), [sandbox](../nanobot/execution/sandbox.py) | [Security](../tests/security/), [workspace scope](../tests/agent/test_workspace_scope.py), [sandbox](../tests/tools/test_sandbox.py) |
| Gateway lifecycle and launchers | [Gateway](../nanobot/gateway/), [CLI runtime](../nanobot/cli/gateway_runtime.py) | [Gateway](../tests/gateway/), [CLI](../tests/cli/) |
| Updates and installation locks | [Service](../nanobot/update_service.py), [plans](../nanobot/update_plan.py), [jobs](../nanobot/update_jobs.py), [locks](../nanobot/installation_lock.py) | [Updates](../tests/test_update.py), [plans](../tests/test_update_plan.py), [jobs](../tests/test_update_jobs.py), [locks](../tests/test_installation_lock.py) |
| Usage and ACP | [Token usage](../nanobot/llm_usage/), [ACP](../nanobot/acp/) | [Usage](../tests/llm_usage/), [ACP](../tests/acp/) |

## WebUI

The client has no test suite of its own yet. Check it with `bun run lint`, `bun run check` and `bun run build` in `app/`.

| Behavior | Source |
| --- | --- |
| Gateway connection, requests and signals | [Client](../app/src/lib/api/gateway.ts), [shared core](../packages/client-core/), [HTTP](../app/src/lib/api/http.ts) |
| What one gateway holds | [Host](../app/src/lib/state/host.svelte.ts), [topics](../app/src/lib/state/topics.svelte.ts), [catalog](../app/src/lib/state/catalog.svelte.ts) |
| Shell, navigation, palette and sign-in | [Shell](../app/src/lib/components/shell/), [routes](../app/src/routes/) |
| Live thread, history and scrolling | [Thread](../app/src/lib/state/thread.svelte.ts), [turn](../app/src/lib/state/turn.svelte.ts), [view](../app/src/lib/components/thread/), [scrolling](../app/src/lib/utils/follow-end.ts) |
| Markdown, code, math and diagrams | [Renderer](../app/src/lib/components/markdown/), [pacing](../app/src/lib/state/pacer.svelte.ts) |
| Composer, drafts, queue and retries | [Composer](../app/src/lib/components/composer/), [sending](../app/src/lib/state/post.svelte.ts), [draft](../app/src/lib/state/draft.svelte.ts) |
| Files, subagents and context beside a thread | [Panels](../app/src/lib/components/aside/), [subagents](../app/src/lib/state/crew.svelte.ts) |
| Settings and models | [Pages](../app/src/routes/%28app%29/settings/), [fields](../app/src/lib/components/settings/), [models](../app/src/lib/components/models/) |
| Channel setup | [Forms](../app/src/lib/components/channels/), [package data](../app/src/lib/utils/channel-pack.ts), [channels](../nanobot/channels/) |
| Connections, apps and skills | [Components](../app/src/lib/components/tools/) |
| Automations and usage | [Automations](../app/src/lib/components/automations/), [usage](../app/src/lib/components/usage/) |
| Other computers and updates | [Computers](../app/src/lib/state/hosts.svelte.ts), [updates](../app/src/lib/state/updates.svelte.ts) |
| Copy and locales | [Messages](../app/messages/), [commands](../nanobot/command/locales/) |
| Tokens and shared controls | [Styles](../app/src/lib/styles/), [controls](../app/src/lib/components/ui/), [gallery](../app/src/routes/preview/) |

## TUI

| Behavior | Source | Tests |
| --- | --- | --- |
| Lifecycle, layout and host integration | [App](../tui/src/app/app.ts), [layout](../tui/src/app/layout.ts), [host](../tui/src/platform/host.ts), [resume](../tui/src/platform/program-resume.ts) | [Lifecycle](../tui/src/app/lifecycle.test.ts), [layout](../tui/src/app/layout.test.ts), [host](../tui/src/platform/host.test.ts) |
| Gateway and payloads | [Connection](../tui/src/client/connection.ts), [client](../tui/src/client/nanobot-client.ts), [API](../tui/src/client/api.ts), [validation](../tui/src/client/validation.ts) | [Client](../tui/src/client/client.test.ts), [history](../tui/src/client/history.test.ts), [attachments](../tui/src/client/attachments.test.ts) |
| Composer, paste and queue | [Input](../tui/src/composer/textarea.ts), [draft](../tui/src/composer/composer-draft.ts), [clipboard](../tui/src/composer/clipboard-image.ts), [queue](../tui/src/composer/prompt-queue.ts) | [Composer](../tui/src/app/composer.test.ts), [clipboard](../tui/src/composer/clipboard-image.test.ts), [queue](../tui/src/composer/prompt-queue.test.ts) |
| Commands, mentions and session pickers | [Commands](../tui/src/app/commands.ts), [menus](../tui/src/menus/) | [Commands](../tui/src/menus/command-menu.test.ts), [mentions](../tui/src/menus/mention-menu.test.ts), [sessions](../tui/src/app/sessions.test.ts) |
| Message editing | [History editor](../tui/src/app/history-editor.ts) | [Editor](../tui/src/app/history-editor.test.ts) |
| Transcript, tools, math and diagrams | [Transcript](../tui/src/rendering/transcript.ts), [tools](../tui/src/rendering/tool-renderers.ts), [math](../tui/src/rendering/latex.ts), [diagrams](../tui/src/rendering/mermaid/) | [Transcript](../tui/src/app/transcript.test.ts), [tools](../tui/src/rendering/tool-renderers.test.ts), [math](../tui/src/rendering/latex.test.ts), [diagrams](../tui/src/app/diagrams.test.ts) |
| Setup and settings | [Editor](../tui/src/views/config/config-editor.ts), [pages](../tui/src/views/config/pages/), [providers](../tui/src/views/config/provider-catalog.ts) | [Editor](../tui/src/views/config/config-editor.test.ts), [config](../tui/src/app/config.test.ts) |
| Context, usage and diffs | [Context](../tui/src/views/context-panel.ts), [usage](../tui/src/views/usage-panel.ts), [diff](../tui/src/views/diff-viewer.ts), [footer](../tui/src/views/footer-hints.ts) | [Context](../tui/src/views/context-panel.test.ts), [usage](../tui/src/views/usage-panel.test.ts), [diff](../tui/src/views/diff-viewer.test.ts), [footer](../tui/src/views/footer-hints.test.ts) |
