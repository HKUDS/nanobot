# Code and test map

[Gateway and agent](#gateway-and-agent) · [WebUI](#webui) · [TUI](#tui) · [iOS](#ios)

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
| Subagents and background sessions | [Subagents](../nanobot/agent/subagent.py), [tool](../nanobot/agent/tools/subagent.py), [client tasks](../packages/client-core/client-subagent-tasks.ts) | [Sessions](../tests/agent/test_subagent_sessions.py), [API](../tests/webui/test_subagent_api.py), [dock](../webui/src/tests/subagent-dock.test.tsx) |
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

| Behavior | Source | Tests |
| --- | --- | --- |
| Composer, attachments and mentions | [Composer](../webui/src/components/thread/ThreadComposer.tsx), [attachments](../webui/src/components/thread/ComposerAttachments.tsx), [mentions](../webui/src/components/thread/useComposerMentions.ts) | [Attachments](../webui/src/tests/thread-composer-attach.test.tsx), [mentions](../webui/src/tests/thread-composer-mentions.test.tsx) |
| Slash commands and skills | [Commands](../webui/src/components/thread/useComposerCommands.ts), [palette](../webui/src/components/thread/useComposerPalette.tsx) | [Palette](../webui/src/tests/thread-composer-palette.test.tsx) |
| Waiting prompts | [Queue](../webui/src/components/thread/useQueuedPrompt.ts) | [Queue](../webui/src/tests/thread-composer-queue.test.tsx), [completion](../webui/src/tests/turn-completion.test.tsx), [browser](../webui/browser/queued-guidance.spec.ts) |
| Channel pairing | [Pairing](../webui/src/components/pairing/ChannelPairing.tsx), [code popup](../webui/src/components/pairing/PairingCodePopup.tsx), [gateway](../nanobot/pairing/) | [Pairing](../webui/src/tests/app-layout-pairing.test.tsx), [refresh](../webui/browser/pairing-refresh.spec.ts) |
| Startup and authentication | [App](../webui/src/App.tsx), [auth form](../webui/src/components/shell/AuthForm.tsx), [client](../webui/src/providers/ClientProvider.tsx) | [Layout](../webui/src/tests/app-layout.test.tsx), [authentication](../webui/src/tests/app-layout-auth-refresh.test.tsx) |
| Navigation and panes | [Navigation](../webui/src/components/shell/useShellNavigation.ts), [shortcuts](../webui/src/components/shell/useShellShortcuts.ts), [panes](../webui/src/components/shell/useVisiblePanes.ts) | [Navigation](../webui/src/tests/app-layout-navigation.test.tsx), [panes](../webui/src/tests/app-layout-panes.test.tsx) |
| New and temporary chats | [Creation](../webui/src/components/shell/useChatCreation.ts), [temporary chats](../webui/src/components/shell/useTemporaryChats.ts) | [Creation](../webui/src/tests/app-layout-creation.test.tsx) |
| Restart and settings refresh | [Restart](../webui/src/components/shell/useGatewayRestart.ts), [settings](../webui/src/components/shell/useShellSettings.ts) | [Restart](../webui/src/tests/app-layout-restart.test.tsx) |
| API calls and payloads | [Endpoints](../webui/src/lib/endpoints/), [types](../webui/src/lib/types/) | [API](../webui/src/tests/api.test.ts) |
| Gateway connection and retries | [Connection](../packages/client-core/gateway-connection.ts), [sockets](../webui/src/lib/runtime.ts) | [Connection](../webui/scripts/gateway-connection.test.mjs), [client](../webui/src/tests/nanobot-client.test.ts), [model](../webui/verification/gateway-connection/) |
| Request IDs, timeouts and replay | [Requests](../packages/client-core/gateway-requests.ts) | [Requests](../webui/scripts/gateway-requests.test.mjs), [model](../webui/verification/gateway-requests/) |
| Sessions, drafts and archives | [Catalog](../packages/client-core/client-session-catalog.ts), [sessions](../webui/src/hooks/useSessions.ts) | [Catalog](../webui/scripts/client-session-catalog.test.mjs), [sessions](../webui/src/tests/useSessions.test.tsx) |
| Running chats and goals | [Run ledger](../packages/client-core/client-run-ledger.ts), [stream](../webui/src/hooks/useNanobotStream.ts) | [Ledger](../webui/scripts/client-run-ledger.test.mjs), [activity](../webui/src/tests/app-layout-activity.test.tsx), [model](../webui/verification/turn-sync/) |
| Subagent dock and promotion | [Tasks](../webui/src/components/thread/SubagentTasks.tsx), [dock](../webui/src/components/thread/SubagentTaskDock.tsx) | [Tasks](../webui/scripts/client-subagent-tasks.test.mjs), [dock](../webui/src/tests/subagent-dock.test.tsx) |
| Stop and replay | [Stops](../packages/client-core/client-stops.ts), [replay](../packages/client-core/thread-replay.ts) | [Queue](../webui/scripts/stop-queue.test.mjs), [replay](../webui/scripts/thread-replay.test.mjs), [ownership](../webui/src/tests/chat-replay-ownership.test.tsx) |
| Active dialogues and remote hosts | [Dialogues](../webui/src/components/session/ActiveDialoguesPanel.tsx), [host switcher](../webui/src/components/remote/HostSwitcher.tsx), [connections](../webui/src/components/remote/RemoteConnectionsPage.tsx) | [Dialogues](../webui/browser/active-dialogues.spec.ts), [instances](../webui/src/tests/remote-instances.test.tsx) |
| Live messages and completion | [Client](../webui/src/lib/nanobot-client.ts), [stream](../webui/src/hooks/useNanobotStream.ts), [thread](../webui/src/components/thread/ThreadShell.tsx) | [Stream](../webui/src/tests/useNanobotStream.test.tsx), [thread](../webui/src/tests/thread-shell.test.tsx) |
| First send, retries and drafts | [Delivery](../webui/src/components/thread/useThreadDelivery.ts), [draft](../webui/src/components/thread/useThreadDraft.ts) | [Drafts](../webui/src/tests/thread-shell-drafts.test.tsx), [landing](../webui/src/tests/thread-shell-landing.test.tsx) |
| History, scrolling and motion | [History](../webui/src/hooks/usePromptHistory.ts), [viewport](../webui/src/components/thread/ThreadViewport.tsx) | [Viewport](../webui/src/tests/thread-viewport.test.tsx), [spring](../webui/src/tests/thread-history-spring.test.ts), [loading](../webui/browser/thread-loading.spec.ts) |
| Settings and channel forms | [Settings](../webui/src/components/settings/), [controller](../webui/src/components/settings/useSettingsController.ts), [channels](../nanobot/channels/) | [Settings](../webui/src/tests/), [channels](../webui/src/tests/settings-channels.test.tsx), [gateway](../tests/webui/) |
| UI copy, locales and icons | [Locales](../webui/src/i18n/config.ts), [commands](../nanobot/command/locales/), [icons](../webui/src/icons/) | [i18n](../webui/src/tests/i18n.test.tsx), [channel locales](../webui/src/tests/channel-locale-registry.test.ts), [icons](../webui/browser/product-icons.spec.ts) |
| Shared controls and rendering | [Components](../webui/src/components/), [primitives](../webui/src/components/ui/), [gallery](../webui/src/dev/gallery/) | [Components](../webui/src/tests/), [browser](../webui/browser/) |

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

## iOS

| Behavior | Source | Tests |
| --- | --- | --- |
| Gateway connection and payloads | [Protocol](../ios/Packages/NanobotCore/Sources/NanobotProtocol/), [gateway](../ios/Packages/NanobotCore/Sources/NanobotGateway/) | [Protocol](../ios/Packages/NanobotCore/Tests/NanobotProtocolTests/), [gateway](../ios/Packages/NanobotCore/Tests/NanobotGatewayTests/) |
| Topics, transcript and sending | [Model](../ios/Packages/NanobotCore/Sources/NanobotModel/), [stores](../ios/Packages/NanobotUI/Sources/NanobotFeatures/) | [Model](../ios/Packages/NanobotCore/Tests/NanobotModelTests/), [stores](../ios/Packages/NanobotUI/Tests/NanobotFeaturesTests/) |
| Screens and styling | [Screens](../ios/Packages/NanobotUI/Sources/NanobotFeatures/), [design](../ios/Packages/NanobotUI/Sources/NanobotDesign/) | [UI tests](../ios/NanobotUITests/) |
| Build, signing and install | [Project](../ios/project.yml), [setup](../ios/README.md#connecting), [tailnet install](../ios/scripts/tailnet_install.py), [TestFlight](../ios/scripts/testflight.py) | [Gateway smoke test](../ios/NanobotUITests/GatewaySmokeTests.swift) |
