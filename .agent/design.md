# Design Constraints

Consult this document when changing ownership boundaries, extension points, abstractions, or dynamic types. These constraints apply to implementation choices on those paths.

## Core stays small; extend at the edges

New capabilities should be added via `channels/`, `tools/`, skills, or MCP servers. The files `agent/loop.py` and `agent/runner.py` form the critical core path; changes there should be minimal and justified. If a feature can live in a channel adapter, a tool, or an external MCP server, it should not be inlined into the agent loop.

Runtime state fan-out follows the same boundary. `MessageBus.publish` awaits local subscribers for turn/run/model/goal state changes and session-centric delivery events (`TurnOutputEvent`, `TurnReplyEvent`, `SessionNotificationEvent`); `MessageBus.publish_event` queues routed channel delivery without waiting for network sends. Both carry `AgentEvent` values. Core execution (`agent/loop.py`, `agent/turn_events.py`, `command/builtin.py`) works on `session_key`, `session_generation`, `InputKind`, `SessionCapabilities`, and `CommandReply` without importing channel adapters or publishing `OutboundMessage` directly. `nanobot.channels.delivery_router.SessionDeliveryRouter` and `nanobot.channels.route_store.SessionRouteStore` (`delivery/routes.sqlite3`) own route resolution, 1:N session fan-out, and per-channel delivery policies (`ChannelDeliveryPolicy`). Runner hooks publish typed output through the turn's scoped `EventSink`; direct-call callbacks are adapted at the execution boundary. WebUI/WebSocket wire details, title refreshes, and goal-state sync belong in `nanobot.session.webui_turns.WebuiTurnCoordinator` / `WebuiTurnRoutePolicy` or the relevant channel adapter. `nanobot.webui.outbound_delivery.WebUIOutboundDelivery` owns WebUI outbound projection, stream buffers, transcript policy and delivery-turn completion; the WebSocket transport only snapshots recipients and queues its public frames, retaining connection ordering, backpressure and drain accounting.

Tools and channels own their configuration, metadata, and activation behavior. Tool configuration models live beside their implementations in `agent/tools/*_config.py`; channel descriptors and configuration stay in their channel packages. The root schema in `config/schema.py` assembles these contracts without importing their runtime implementations. Tool classes expose their configuration through `config_key` and `config_cls()`.

Live scalar settings belong to one `SettingsStore` per gateway, shared by reference. A run captures its immutable snapshot at admission; publishing new values does not change admitted work. Both WebUI saves and file edits publish only changed fields, so unrelated saves preserve runtime-only overrides. Resource settings (such as a listener address or tool connection) are applied only when the resource owner can adopt them; saving the configuration is not an acknowledgement.

Generic recovery checkpoints belong in `session/recovery.py`; WebUI recovery and turn coordination belong in `webui/recovery.py` and `session/webui_turns.py`. Gateway startup wires `SessionDeliveryRouter` with `WebuiTurnRoutePolicy`, `CliDeliveryPolicy`, and `DefaultChannelDeliveryPolicy` behind the narrow `TurnDeliveryPort` protocol (`bus/session_events.py`). Channels own the pure address contract in `channels/notification_routes.py`, which `SessionRouteStore` and `SessionDeliveryRouter` consume without leaking channel adapter dependencies into the agent core.

## Executable import boundaries

The [Python](../scripts/check_import_boundaries.py) and [client](../scripts/check_client_import_boundaries.mjs) checks enforce selected direct imports and client initialization dependencies, not the full runtime dependency graph. Keep core independent of adapter implementations and shared client contracts independent of UI code even where no import rule applies. Verify execution, state ownership, and security behavior on the affected path.

## Keep a change locally understandable

Group code by the behavior it owns, not a target file length. A useful extraction owns its state, subscriptions, and cleanup behind a narrow typed interface; moving helpers while exposing the original component's entire state does not create a boundary. Keep collaborating logic together when separating it would require more context to understand the same change. Preserve cross-owner tests and point task navigation at the new owner when one moves.

## Prefer duplication over premature abstraction

Channels and providers are allowed to repeat similar logic (send retries, media handling, message splitting). Do not introduce complex base classes or shared helpers just to eliminate duplication across channel files. Each channel file should remain self-contained and readable on its own. The same applies to provider implementations.

## Type dynamic boundaries at the edge

Wire payloads, persisted records, and third-party SDK objects are untrusted dynamic boundaries. Prefer a parser or small normalizer at the owning edge, and use `TypedDict` for stable dictionary shapes, so validation happens once and internal code receives a concrete type. Do not spread raw dynamic dictionaries or SDK objects through the core.

Stable first-party dependencies must be typed where they are stored or passed. Do not declare an internal service, context field, or callback result as `Any` and then recover its real type with consumer-side casts. Use the concrete type or a narrow `Protocol`; reserve `Any` for genuinely dynamic boundaries.

Every new cast must be supported by a boundary check or an invariant established by construction and control flow. Do not add redundant checks inside a validated path or use `cast` only to silence BasedPyright.

## Explicit over magical

Provider auto-detection must remain traceable from the factory to the concrete provider class.
