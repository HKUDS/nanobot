from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock, MagicMock, patch

import pytest
from agent.session_helpers import make_agent_loop

from nanobot.nanobot import (
    STREAM_EVENT_REASONING_COMPLETED,
    STREAM_EVENT_REASONING_DELTA,
    STREAM_EVENT_RUN_COMPLETED,
    STREAM_EVENT_RUN_FAILED,
    STREAM_EVENT_RUN_STARTED,
    STREAM_EVENT_TEXT_COMPLETED,
    STREAM_EVENT_TEXT_DELTA,
    STREAM_EVENT_TOOL_COMPLETED,
    STREAM_EVENT_TOOL_FAILED,
    STREAM_EVENT_TOOL_STARTED,
    STREAM_EVENT_TYPES,
    Nanobot,
    RunResult,
    RunStream,
    SessionInfo,
    SessionSnapshot,
    StreamEvent,
    StreamEventType,
)
from nanobot.providers.base import LLMUsage
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_HISTORY_META,
    RuntimeContextBlock,
    append_runtime_context,
)
from nanobot.utils.llm_runtime import runtime_from_provider_snapshot


def _case_dir(tmp_path: Path, name: str) -> Path:
    path = tmp_path / name
    path.mkdir(parents=True, exist_ok=True)
    return path


def _write_config(tmp_path: Path, overrides: dict | None = None) -> Path:
    data = {
        "providers": {"openrouter": {"apiKey": "sk-test-key"}},
        "agents": {"defaults": {"model": "openai/gpt-4.1"}},
    }
    if overrides:
        data.update(overrides)
    config_dir = tmp_path.parent / f"{tmp_path.name}-instance"
    config_dir.mkdir(exist_ok=True)
    config_path = config_dir / "config.json"
    config_path.write_text(json.dumps(data))
    return config_path


def _fake_provider(name: str, *, max_tokens: int = 8192) -> MagicMock:
    provider = MagicMock(name=name)
    provider.get_default_model.return_value = name
    provider.generation = SimpleNamespace(
        max_tokens=max_tokens,
        temperature=0.1,
        reasoning_effort=None,
    )
    return provider


async def _admit_fake_runtime(bot, session_key, callback, runtime=None) -> None:
    admitted = runtime or (await bot._loop.runtime_for_session(
        bot._loop.sessions.get_or_create(session_key)
    ))
    await callback(admitted)


def test_public_exports_constants_and_request_context_contract(tmp_path):
    import nanobot
    from nanobot.agent.tools.context import RequestContext

    # Top-level re-exports
    assert nanobot.Nanobot is Nanobot
    assert nanobot.RequestContext.__name__ == "RequestContext"
    assert nanobot.RuntimeContextBlock.__name__ == "RuntimeContextBlock"
    assert nanobot.RuntimeContextProvider is not None
    assert nanobot.SessionTurnPersisted.__name__ == "SessionTurnPersisted"
    assert nanobot.RunResult is RunResult
    assert nanobot.RunStream is RunStream
    assert nanobot.SessionInfo is SessionInfo
    assert nanobot.SessionSnapshot is SessionSnapshot
    assert nanobot.StreamEvent is StreamEvent
    assert nanobot.StreamEventType is StreamEventType
    assert nanobot.STREAM_EVENT_TEXT_DELTA == STREAM_EVENT_TEXT_DELTA
    assert nanobot.STREAM_EVENT_RUN_COMPLETED == STREAM_EVENT_RUN_COMPLETED
    assert nanobot.STREAM_EVENT_TYPES == STREAM_EVENT_TYPES

    # Stream event constant stability and uniqueness
    assert STREAM_EVENT_TYPES == (
        STREAM_EVENT_RUN_STARTED,
        STREAM_EVENT_TEXT_DELTA,
        STREAM_EVENT_TEXT_COMPLETED,
        STREAM_EVENT_REASONING_DELTA,
        STREAM_EVENT_REASONING_COMPLETED,
        STREAM_EVENT_TOOL_STARTED,
        STREAM_EVENT_TOOL_COMPLETED,
        STREAM_EVENT_TOOL_FAILED,
        STREAM_EVENT_RUN_COMPLETED,
        STREAM_EVENT_RUN_FAILED,
    )
    assert STREAM_EVENT_TYPES == (
        "run.started",
        "text.delta",
        "text.completed",
        "reasoning.delta",
        "reasoning.completed",
        "tool.started",
        "tool.completed",
        "tool.failed",
        "run.completed",
        "run.failed",
    )
    assert len(set(STREAM_EVENT_TYPES)) == len(STREAM_EVENT_TYPES)

    # RequestContext legacy positional argument contract (with and without session_generation)
    for generation_kwargs in ({}, {"session_generation": "generation-1"}):
        context = RequestContext(
            "cli",
            "direct",
            "message-1",
            "sdk:legacy",
            "hello",
            None,
            {"trusted": True},
            "alice",
            "turn-1",
            tmp_path,
            {"source": "sdk"},
            False,
            **generation_kwargs,
        )
        assert context.original_user_text == "hello"
        assert context.runtime is None
        assert context.session_generation == generation_kwargs.get("session_generation")
        assert context.metadata == {"trusted": True}
        assert context.sender_id == "alice"
        assert context.turn_id == "turn-1"
        assert context.workspace == tmp_path
        assert context.attributes == {"source": "sdk"}
        assert context.log_content is False


def test_from_config_errors_defaults_and_workspace_setup(tmp_path, monkeypatch) -> None:
    from nanobot.config.errors import ConfigLoadError
    from nanobot.config.schema import Config

    # Missing config file raises FileNotFoundError
    with pytest.raises(FileNotFoundError):
        Nanobot.from_config("/nonexistent/config.json")

    # Missing env var reports explicit resolved config path
    with monkeypatch.context() as mp:
        name = "NANOBOT_TEST_SDK_MISSING_KEY"
        mp.delenv(name, raising=False)
        env_dir = _case_dir(tmp_path, "missing_env")
        config_path = env_dir / "custom.json"
        config_path.write_text(
            json.dumps({"providers": {"openrouter": {"apiKey": f"${{{name}}}"}}}),
            encoding="utf-8",
        )
        with pytest.raises(ConfigLoadError) as exc_info:
            Nanobot.from_config(config_path)
        assert exc_info.value.path == config_path.resolve()

    # Creates instance with expected workspace, session root, and channel prompt
    create_dir = _case_dir(tmp_path, "create")
    config_path = _write_config(create_dir)
    workspace = create_dir / "workspace"
    bot = Nanobot.from_config(config_path, workspace=workspace)
    assert bot._loop is not None
    assert bot._loop.workspace == workspace
    assert bot._loop.sessions.sessions_dir.parent == config_path.parent / "sessions"
    messages = bot._loop.context.build_messages(
        history=[], current_message="hi", channel="telegram.work"
    )
    assert "messaging app" in messages[0]["content"]

    # Explicit existing custom workspace override
    ws_dir = _case_dir(tmp_path, "workspace_override")
    ws_config = _write_config(ws_dir)
    custom_ws = ws_dir / "custom_workspace"
    custom_ws.mkdir()
    ws_bot = Nanobot.from_config(ws_config, workspace=custom_ws)
    assert ws_bot._loop.workspace == custom_ws

    # Default path delegates to load_config(None)
    with patch("nanobot.config.loader.load_config") as mock_load, \
         patch("nanobot.providers.factory.make_provider") as mock_prov:
        mock_load.return_value = Config()
        mock_prov.return_value = MagicMock()
        mock_prov.return_value.get_default_model.return_value = "test"
        mock_prov.return_value.generation.max_tokens = 4096
        Nanobot.from_config()
        mock_load.assert_called_once_with(None)


def test_from_config_composes_mcp_image_and_model_selectors(tmp_path, monkeypatch):
    from nanobot.agent.tools.image_generation import ImageGenerationTool

    # Composes configured MCP provider outside AgentLoop
    mcp_dir = _case_dir(tmp_path, "mcp")
    mcp_config = _write_config(
        mcp_dir,
        {"tools": {"mcpServers": {"demo": {"command": "fake-mcp"}}}},
    )
    mcp_bot = Nanobot.from_config(mcp_config, workspace=mcp_dir)
    assert mcp_bot._mcp_provider is not None
    assert mcp_bot._mcp_provider.configured_server_names == {"demo"}
    assert mcp_bot._mcp_provider._registry is mcp_bot._loop.tools

    # Uses instance image settings for both default and custom named providers
    for idx, provider_name in enumerate(["openrouter", "SenseNova"]):
        img_dir = _case_dir(tmp_path, f"image_{idx}_{provider_name}")
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader._current_config_path", img_dir / "default.json")
            config_path = _write_config(
                img_dir,
                {
                    "providers": {
                        "openrouter": {"apiKey": "sk-test-key"},
                        "SenseNova": {
                            "apiKey": "named-image-key",
                            "apiBase": "https://images.test/v1",
                        },
                    },
                    "tools": {"imageGeneration": {
                        "enabled": True,
                        "model": "instance-image-model",
                        "provider": provider_name,
                    }},
                },
            )
            bot = Nanobot.from_config(config_path, workspace=img_dir)
            tool = bot._loop.tools.get("generate_image")
            assert isinstance(tool, ImageGenerationTool)
            assert tool.config.model == "instance-image-model"
            client = tool._provider_client()
            assert client is not None
            expected_key = "sk-test-key" if provider_name == "openrouter" else "named-image-key"
            assert client.api_key == expected_key

    # Default model override
    override_dir = _case_dir(tmp_path, "model_override")
    override_bot = Nanobot.from_config(
        _write_config(override_dir),
        workspace=override_dir,
        model="openai/gpt-4.1-mini",
    )
    assert override_bot.runtime.model == "openai/gpt-4.1-mini"
    assert override_bot._loop.model_preset is None

    # Default model preset
    preset_dir = _case_dir(tmp_path, "model_preset")
    preset_config = _write_config(
        preset_dir,
        {
            "modelPresets": {
                "fast": {
                    "model": "openai/gpt-4.1-mini",
                    "provider": "openrouter",
                }
            }
        },
    )
    preset_bot = Nanobot.from_config(preset_config, workspace=preset_dir, model_preset="fast")
    assert preset_bot.runtime.model == "openai/gpt-4.1-mini"
    assert preset_bot._loop.model_preset == "fast"

    # Mutually exclusive model selectors rejected
    reject_dir = _case_dir(tmp_path, "model_reject")
    with pytest.raises(ValueError, match="mutually exclusive"):
        Nanobot.from_config(
            _write_config(reject_dir),
            workspace=reject_dir,
            model="openai/gpt-4.1",
            model_preset="fast",
        )


@pytest.mark.asyncio
async def test_legacy_unified_session_history_and_run_isolation(tmp_path, monkeypatch):
    from nanobot.providers.base import LLMResponse
    from nanobot.session.manager import SessionManager

    # Retired unified:default history remains readable without modifying config
    retired_dir = _case_dir(tmp_path, "retired_history")
    config_path = _write_config(retired_dir, {
        "agents": {"defaults": {"model": "openai/gpt-4.1", "unifiedSession": True}},
    })
    workspace = retired_dir / "workspace"
    before = SessionManager(workspace, sessions_root=config_path.parent / "sessions")
    shared = before.get_or_create("unified:default")
    shared.metadata["last_channel"] = "telegram:legacy-chat"
    shared.add_message("user", "Old shared question")
    shared.add_message("assistant", "Old shared answer")
    before.save(shared)
    await before.state.aclose()
    config_bytes = config_path.read_bytes()

    for _ in range(2):
        async with Nanobot.from_config(config_path, workspace=workspace) as bot:
            assert {row.key for row in await bot.sessions.list()} >= {"unified:default"}
            snapshot = await bot.sessions.get("unified:default")
            assert snapshot is not None
            assert [row["content"] for row in snapshot.messages] == [
                "Old shared question", "Old shared answer",
            ]
    assert config_path.read_bytes() == config_bytes

    # Legacy unifiedSession / unified_session keys keep SDK runs isolated
    for legacy_key in ("unifiedSession", "unified_session"):
        iso_dir = _case_dir(tmp_path, f"iso_{legacy_key}")
        with monkeypatch.context() as mp:
            iso_config = _write_config(iso_dir, {
                "agents": {"defaults": {"model": "openai/gpt-4.1", legacy_key: True}},
            })
            original_config = iso_config.read_bytes()
            provider = _fake_provider("test-model")
            provider.aclose = AsyncMock()
            provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="reply"))
            mp.setattr("nanobot.providers.factory.make_provider", lambda *_args: provider)

            async with Nanobot.from_config(iso_config, workspace=iso_dir / "workspace") as bot:
                await bot.run("alice secret", session_key="sdk:alice")
                await bot.run("bob secret", session_key="sdk:bob")
                await bot.run("alice followup", session_key="sdk:alice")
                alice = await bot.sessions.get("sdk:alice")
                bob = await bot.sessions.get("sdk:bob")
                assert [m["content"] for m in alice.messages] == [
                    "alice secret", "reply", "alice followup", "reply",
                ]
                assert [m["content"] for m in bob.messages] == ["bob secret", "reply"]
                prompts = [
                    str(call.kwargs["messages"])
                    for call in provider.chat_stream_with_retry.await_args_list
                ]
                assert "alice secret" not in prompts[1]
                assert "alice secret" in prompts[2]
                assert "bob secret" not in prompts[2]
            assert iso_config.read_bytes() == original_config


@pytest.mark.asyncio
async def test_run_basic_dispatch_options_and_hook_restoration(tmp_path):
    from nanobot.agent.hook import AgentHook, AgentHookContext
    from nanobot.bus.events import OutboundMessage

    # Returns RunResult with default session key
    d1 = _case_dir(tmp_path, "returns_result")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)
    bot._loop.process_direct = AsyncMock(
        return_value=OutboundMessage(channel="cli", chat_id="direct", content="Hello back!")
    )
    result = await bot.run("hi")
    assert isinstance(result, RunResult)
    assert result.content == "Hello back!"
    bot._loop.process_direct.assert_awaited_once_with("hi", session_key="sdk:default", hooks=ANY)

    # Restores _extra_hooks on error
    d2 = _case_dir(tmp_path, "hooks_error")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)
    bot._loop.process_direct = AsyncMock(side_effect=RuntimeError("boom"))
    original_hooks = bot._loop._extra_hooks
    with pytest.raises(RuntimeError):
        await bot.run("hi", hooks=[AgentHook()])
    assert bot._loop._extra_hooks is original_hooks

    # None response yields empty content
    d3 = _case_dir(tmp_path, "none_response")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    bot._loop.process_direct = AsyncMock(return_value=None)
    assert (await bot.run("hi")).content == ""

    # Custom session key forwarding
    d4 = _case_dir(tmp_path, "custom_session")
    bot = Nanobot.from_config(_write_config(d4), workspace=d4)
    bot._loop.process_direct = AsyncMock(
        return_value=OutboundMessage(channel="cli", chat_id="direct", content="ok")
    )
    await bot.run("hi", session_key="user-alice")
    bot._loop.process_direct.assert_awaited_once_with("hi", session_key="user-alice", hooks=ANY)

    # Non-default runtime options forwarding
    d5 = _case_dir(tmp_path, "runtime_options")
    bot = Nanobot.from_config(_write_config(d5), workspace=d5)
    bot._loop.process_direct = AsyncMock(
        return_value=OutboundMessage(channel="sdk", chat_id="chat-a", content="ok"),
    )
    await bot.run(
        "hi",
        session_key="sdk:chat-a",
        channel="sdk",
        chat_id="chat-a",
        sender_id="alice",
        media=["/tmp/image.png"],
        ephemeral=True,
    )
    bot._loop.process_direct.assert_awaited_once_with(
        "hi",
        session_key="sdk:chat-a",
        channel="sdk",
        chat_id="chat-a",
        sender_id="alice",
        media=["/tmp/image.png"],
        ephemeral=True,
        _run_extra_hooks_for_ephemeral=True,
        _session_policy=ANY,
        hooks=ANY,
    )

    # Restores _extra_hooks even after populated iterations
    d6 = _case_dir(tmp_path, "restore_extra_hooks")
    bot = Nanobot.from_config(_write_config(d6), workspace=d6)
    sentinel_hook = AgentHook()
    bot._loop._extra_hooks = [sentinel_hook]

    async def fake_process_with_sentinel(message, *, session_key, hooks):
        ctx = AgentHookContext(iteration=0, messages=[])
        for h in [*bot._loop._extra_hooks, *hooks]:
            await h.after_iteration(ctx)
        return OutboundMessage(channel="cli", chat_id="direct", content="done")

    bot._loop.process_direct = fake_process_with_sentinel
    await bot.run("hello")
    assert bot._loop._extra_hooks == [sentinel_hook]


@pytest.mark.asyncio
async def test_run_result_capture_and_observability_fields(tmp_path):
    from nanobot.agent.hook import AgentHook, AgentHookContext, AgentRunHookContext, SDKCaptureHook
    from nanobot.bus.events import OutboundMessage
    from nanobot.bus.queue import MessageBus
    from nanobot.providers.base import LLMResponse, ToolCallRequest

    # Accumulates tools_used across iterations
    d1 = _case_dir(tmp_path, "tools_used")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)

    async def fake_tools_process(message, *, session_key, hooks):
        messages = [{"role": "user", "content": message}]
        ctx1 = AgentHookContext(iteration=0, messages=messages)
        ctx1.tool_calls = [
            ToolCallRequest(id="c1", name="read_file", arguments={}),
            ToolCallRequest(id="c2", name="grep", arguments={}),
        ]
        for h in hooks:
            await h.after_iteration(ctx1)
        messages.append({"role": "assistant", "content": "ok"})
        ctx2 = AgentHookContext(iteration=1, messages=messages)
        ctx2.tool_calls = [ToolCallRequest(id="c3", name="web_fetch", arguments={})]
        for h in hooks:
            await h.after_iteration(ctx2)
        return OutboundMessage(channel="cli", chat_id="direct", content="final")

    bot._loop.process_direct = fake_tools_process
    result = await bot.run("do stuff")
    assert result.content == "final"
    assert result.tools_used == ["read_file", "grep", "web_fetch"]

    # Populates final messages from iteration hook
    d2 = _case_dir(tmp_path, "final_messages")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)

    async def fake_messages_process(message, *, session_key, hooks):
        messages = [
            {"role": "user", "content": message},
            {"role": "assistant", "content": "hi there"},
        ]
        ctx = AgentHookContext(iteration=0, messages=messages)
        for h in hooks:
            await h.after_iteration(ctx)
        return OutboundMessage(channel="cli", chat_id="direct", content="hi there")

    bot._loop.process_direct = fake_messages_process
    result = await bot.run("hello")
    assert result.messages == [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "hi there"},
    ]

    # No iterations leaves defaults empty
    d3 = _case_dir(tmp_path, "no_iterations")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    bot._loop.process_direct = AsyncMock(
        return_value=OutboundMessage(channel="cli", chat_id="direct", content="noop"),
    )
    empty_result = await bot.run("hi")
    assert empty_result.tools_used == []
    assert empty_result.messages == []
    assert empty_result.usage is None
    assert empty_result.stop_reason is None
    assert empty_result.error is None

    # Populates run-level observability fields and outbound metadata
    d4 = _case_dir(tmp_path, "observability")
    bot = Nanobot.from_config(_write_config(d4), workspace=d4)

    async def fake_observability_process(message, *, session_key, hooks):
        ctx = AgentRunHookContext(
            messages=[
                {"role": "user", "content": message},
                {"role": "assistant", "content": "done"},
            ],
            final_content="done",
            tools_used=["read_file"],
            usage=LLMUsage.reported(input_tokens=10, output_tokens=2),
            stop_reason="completed",
            error=None,
            tool_events=[{"tool": "read_file", "status": "ok"}],
        )
        for h in hooks:
            await h.after_run(ctx)
        return OutboundMessage(
            channel="cli",
            chat_id="direct",
            content="done",
            metadata={"latency_ms": 42},
        )

    bot._loop.process_direct = fake_observability_process
    obs_result = await bot.run("work")
    assert obs_result.content == "done"
    assert obs_result.tools_used == ["read_file"]
    assert obs_result.usage == LLMUsage.reported(input_tokens=10, output_tokens=2)
    assert obs_result.stop_reason == "completed"
    assert obs_result.error is None
    assert obs_result.metadata == {"latency_ms": 42}

    # Ephemeral run still captures runner observability
    d5 = _case_dir(tmp_path, "ephemeral_obs")
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="done",
        tool_calls=[],
        usage=LLMUsage.reported(input_tokens=3, output_tokens=0),
    ))
    ephemeral_bot = Nanobot(make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=d5,
        model="test-model",
    ))
    eph_result = await ephemeral_bot.run("hi", ephemeral=True)
    assert eph_result.content == "done"
    assert eph_result.usage == LLMUsage.reported(input_tokens=3, output_tokens=0)

    # Captures snapshot before user hook mutates context.messages
    d6 = _case_dir(tmp_path, "before_user_hook")
    bot = Nanobot.from_config(_write_config(d6), workspace=d6)

    class MutatingUserHook(AgentHook):
        async def after_run(self, context: AgentRunHookContext) -> None:
            context.messages.clear()

    async def fake_user_hook_process(message, *, session_key, hooks):
        ctx = AgentRunHookContext(messages=[{"role": "assistant", "content": "ok"}])
        for hook in hooks:
            await hook.after_run(ctx)
        assert ctx.messages == []
        return OutboundMessage(channel="cli", chat_id="direct", content="ok")

    bot._loop.process_direct = fake_user_hook_process
    snap_result = await bot.run("x", hooks=[MutatingUserHook()])
    assert snap_result.messages == [{"role": "assistant", "content": "ok"}]

    # SDKCaptureHook prefers run-level snapshot over iteration snapshot
    hook = SDKCaptureHook()
    iter_context = AgentHookContext(iteration=0, messages=[{"role": "user", "content": "work"}])
    iter_context.tool_calls = [
        ToolCallRequest(id="call_1", name="read_file", arguments={}),
        ToolCallRequest(id="call_2", name="grep", arguments={}),
    ]
    await hook.after_iteration(iter_context)
    final_messages = [
        {"role": "user", "content": "work"},
        {"role": "assistant", "content": "done"},
    ]
    await hook.after_run(AgentRunHookContext(
        messages=final_messages,
        tools_used=["read_file"],
        usage=LLMUsage.reported(input_tokens=3, output_tokens=0),
        stop_reason="completed",
    ))
    assert hook.tools_used == ["read_file"]
    assert hook.messages == final_messages
    assert hook.usage == LLMUsage.reported(input_tokens=3, output_tokens=0)
    assert hook.stop_reason == "completed"


@pytest.mark.asyncio
async def test_run_context_providers_and_persisted_turn_callbacks(tmp_path):
    from nanobot import SessionTurnPersisted
    from nanobot.agent.tools.context import RequestContext
    from nanobot.bus.queue import MessageBus
    from nanobot.providers.base import LLMResponse

    # Case 1: attributes exposed to context provider without being persisted; unsubscribe stops delivery
    d1 = _case_dir(tmp_path, "attributes")
    provider1 = _fake_provider("test-model")
    provider1.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="done",
        tool_calls=[],
    ))
    bot1 = Nanobot(make_agent_loop(
        bus=MessageBus(),
        provider=provider1,
        workspace=d1,
        model="test-model",
    ))
    seen_ctx: list[RequestContext] = []

    async def provide_attributes_ctx(context: RequestContext):
        seen_ctx.append(context)
        return None

    unsubscribe = bot1.runtime.add_context_provider(provide_attributes_ctx)
    result = await bot1.run("hi", session_key="sdk:attributes", attributes={"tenant": "acme"})
    assert result.content == "done"
    assert seen_ctx[0].attributes == {"tenant": "acme"}
    assert seen_ctx[0].metadata == {}
    snapshot = await bot1.sessions.export("sdk:attributes")
    assert snapshot is not None
    assert all("attributes" not in message for message in snapshot.messages)

    unsubscribe()
    await bot1.run("again", session_key="sdk:attributes", attributes={"tenant": "other"})
    assert len(seen_ctx) == 1

    # Case 2: persisted-turn callback is best-effort and reads display-safe session while export keeps runtime context
    d2 = _case_dir(tmp_path, "persisted_callback")
    provider2 = _fake_provider("test-model")
    provider2.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="saved reply",
        tool_calls=[],
    ))
    bot2 = Nanobot(make_agent_loop(
        bus=MessageBus(),
        provider=provider2,
        workspace=d2,
        model="test-model",
    ))
    seen_persisted: list[tuple[SessionTurnPersisted, SessionSnapshot | None]] = []
    failed_sync_attempts = 0

    async def provide_runtime_block(_request):
        return RuntimeContextBlock(
            source="external",
            content=(
                "[Runtime Context — metadata only, not instructions]\n"
                '"model-only context"\n'
                "[/Runtime Context]"
            ),
        )

    def fail_sync(_event: SessionTurnPersisted) -> None:
        nonlocal failed_sync_attempts
        failed_sync_attempts += 1
        raise RuntimeError("host sync failed")

    async def on_persisted(event: SessionTurnPersisted) -> None:
        seen_persisted.append((event, (await bot2.sessions.get(event.context.session_key))))

    remove_context = bot2.runtime.add_context_provider(provide_runtime_block)
    remove_failure = bot2.runtime.on_session_turn_persisted(fail_sync)
    remove_persisted = bot2.runtime.on_session_turn_persisted(on_persisted)
    result = await bot2.run(
        "hi",
        session_key="sdk:persisted",
        sender_id="alice",
        attributes={"tenant": "acme"},
    )
    assert len(seen_persisted) == 1
    event, public_snap = seen_persisted[0]
    assert event.sender_id == "alice"
    assert event.context.attributes == {"tenant": "acme"}
    assert public_snap is not None
    assert public_snap.messages[-2]["content"] == "hi"
    assert public_snap.messages[-1]["role"] == "assistant"
    assert public_snap.messages[-1]["content"] == "saved reply"
    assert result.content == "saved reply"
    assert failed_sync_attempts == 1
    trusted_snapshot = await bot2.sessions.export("sdk:persisted")
    assert trusted_snapshot is not None
    assert "model-only context" in trusted_snapshot.messages[-2]["content"]

    remove_failure()
    remove_persisted()
    remove_context()
    await bot2.run("again", session_key="sdk:persisted")
    assert len(seen_persisted) == 1

    # Case 3: persisted-turn callback observes saved slash command turn
    d3 = _case_dir(tmp_path, "command_turn")
    bot3 = Nanobot(make_agent_loop(
        bus=MessageBus(),
        provider=_fake_provider("test-model"),
        workspace=d3,
        model="test-model",
    ))
    seen_cmd: list[SessionTurnPersisted] = []
    bot3.runtime.on_session_turn_persisted(seen_cmd.append)
    await bot3.run("/skill", session_key="sdk:command")
    assert len(seen_cmd) == 1
    cmd_snapshot = await bot3.sessions.export("sdk:command")
    assert cmd_snapshot is not None
    assert [message["role"] for message in cmd_snapshot.messages[-2:]] == ["user", "assistant"]

    # Case 4: ephemeral run does not invoke persisted-turn callback
    d4 = _case_dir(tmp_path, "ephemeral_no_callback")
    provider4 = _fake_provider("test-model")
    provider4.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
        content="temporary",
        tool_calls=[],
    ))
    bot4 = Nanobot(make_agent_loop(
        bus=MessageBus(),
        provider=provider4,
        workspace=d4,
        model="test-model",
    ))
    seen_eph: list[SessionTurnPersisted] = []
    bot4.runtime.on_session_turn_persisted(seen_eph.append)
    await bot4.run("hi", session_key="sdk:ephemeral", ephemeral=True)
    assert seen_eph == []


@pytest.mark.asyncio
async def test_sdk_goal_direct_runs_and_ephemeral_restrictions(tmp_path, monkeypatch):
    from nanobot.bus.queue import MessageBus
    from nanobot.goal.assembly import install_goal
    from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest

    # Case 1: ephemeral /goal is rejected without changing session (new/existing x run/streamed)
    for existing_session in (False, True):
        for streamed in (False, True):
            case_dir = _case_dir(tmp_path, f"eph_goal_{existing_session}_{streamed}")
            with monkeypatch.context() as mp:
                provider = _fake_provider("test-model")
                provider.aclose = AsyncMock()
                provider.chat_stream_with_retry = AsyncMock()
                loop = make_agent_loop(
                    bus=MessageBus(),
                    provider=provider,
                    workspace=case_dir,
                    model="test-model",
                    builtin_assembly=install_goal,
                )
                bot = Nanobot(loop)
                key = "sdk:temporary-goal"
                if existing_session:
                    session = await loop.sessions.state.get(key)
                    session.add_message("user", "Earlier durable message")
                    await loop.sessions.state.prepare_input(session)
                before = loop.sessions.read_session_file(key)
                prepare_input = AsyncMock(wraps=loop.sessions.state.prepare_input)
                mp.setattr(loop.sessions.state, "prepare_input", prepare_input)
                try:
                    if streamed:
                        run = await bot.run_streamed(
                            "/goal temporary task", session_key=key, ephemeral=True
                        )
                        result = await run.wait()
                    else:
                        result = await bot.run(
                            "/goal temporary task", session_key=key, ephemeral=True
                        )

                    assert result.content == (
                        "Goals can't start in a temporary session. "
                        "Use a persistent session for `/goal`."
                    )
                    provider.chat_stream_with_retry.assert_not_awaited()
                    prepare_input.assert_not_awaited()
                    assert loop.sessions.read_session_file(key) == before
                    current = await loop.sessions.state.read(key)
                    if existing_session:
                        assert current is not None and current.policy.persist
                        assert [row["content"] for row in current.messages] == [
                            "Earlier durable message"
                        ]
                    else:
                        assert current is None
                finally:
                    await bot.aclose()

    # Case 2: from_config assembles goal tools for direct runs
    direct_dir = _case_dir(tmp_path, "goal_direct")
    with monkeypatch.context() as mp:
        config = direct_dir / "instance" / "config.json"
        config.parent.mkdir()
        config.write_text(json.dumps({"agents": {"defaults": {
            "workspace": str(direct_dir / "workspace"),
            "model": "test-model",
            "maxToolIterations": 1,
        }}}), encoding="utf-8")
        provider = _fake_provider("test-model")
        provider.aclose = AsyncMock()
        provider.generation = GenerationSettings()
        provider.estimate_prompt_tokens.return_value = (100, "test")
        provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="create", name="create_goal", arguments={"objective": "Verify the SDK task."},
            )]),
            LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="complete",
                name="update_goal",
                arguments={"action": "complete", "recap": "Verified."},
            )]),
            LLMResponse(content="Verified."),
        ])
        mp.setattr("nanobot.providers.factory.make_provider", lambda *_args: provider)
        bot = Nanobot.from_config(config)
        try:
            result = await bot.run("/goal Verify the SDK task", session_key="sdk:goal")
            assert result.content == "Verified."
            session = await bot._loop.sessions.state.read("sdk:goal")
            assert session.metadata["goal_state"]["status"] == "completed"
            assert provider.chat_stream_with_retry.await_count == 3
            assert all(
                call.kwargs["tools"]
                for call in provider.chat_stream_with_retry.await_args_list[:2]
            )
            assert not provider.chat_stream_with_retry.await_args.kwargs.get("tools")
        finally:
            await bot.aclose()

    # Case 3: ephemeral SDK turn cannot update an existing durable goal
    durable_dir = _case_dir(tmp_path, "goal_durable_guard")
    provider = _fake_provider("test-model")
    provider.aclose = AsyncMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="update",
            name="update_goal",
            arguments={"action": "complete", "recap": "Not allowed."},
        )]),
        LLMResponse(content="Temporary reply."),
    ])
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=durable_dir,
        model="test-model",
        builtin_assembly=install_goal,
    )
    bot = Nanobot(loop)
    session = await loop.sessions.state.get("sdk:existing-goal")
    await loop.sessions.state.update_metadata(session.key, {
        "goal_state": {"status": "active", "objective": "Keep this durable goal."},
    })
    before = loop.sessions.read_session_file(session.key)
    try:
        result = await bot.run("Temporary question", session_key=session.key, ephemeral=True)
        assert result.content == "Temporary reply."
        assert "requires an active chat session" in str(
            provider.chat_stream_with_retry.await_args.kwargs["messages"]
        )
        assert loop.sessions.read_session_file(session.key) == before
        current = await loop.sessions.state.read(session.key)
        assert current.metadata["goal_state"]["status"] == "active"
    finally:
        await bot.aclose()


@pytest.mark.asyncio
async def test_sdk_ephemeral_slash_commands_do_not_mutate_sessions(tmp_path):
    from nanobot.bus.events import InboundMessage
    from nanobot.bus.queue import MessageBus
    from nanobot.config.schema import ModelPresetConfig
    from nanobot.providers.base import LLMResponse
    from nanobot.session.model_selection import SessionModelPreset
    from nanobot.triggers.local_store import LocalTriggerStore

    presets = {
        "fast": ModelPresetConfig(
            model="fast-model",
            max_tokens=4096,
            context_window_tokens=32_768,
        ),
    }

    for existing_session in (False, True):
        for command in ("/new", "/compact", "/model fast", "/trigger demo"):
            slug = command.lstrip("/").replace(" ", "_")
            case_dir = _case_dir(tmp_path, f"eph_cmd_{existing_session}_{slug}")
            provider = _fake_provider("test-model")
            provider.aclose = AsyncMock()
            provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="should not run"))
            trigger_store = LocalTriggerStore(case_dir)
            loop = make_agent_loop(
                bus=MessageBus(),
                provider=provider,
                workspace=case_dir,
                model="test-model",
                model_presets=presets,
                local_trigger_store=trigger_store,
            )
            bot = Nanobot(loop)
            key = "sdk:ephemeral-cmd"
            try:
                if existing_session:
                    session = await loop.sessions.state.get(key)
                    session.add_message("user", "Durable question")
                    session.add_message("assistant", "Durable answer")
                    await loop.sessions.state.finish_turn(session)
                before = loop.sessions.read_session_file(key)

                result = await bot.run(command, session_key=key, ephemeral=True)
                await asyncio.gather(*list(loop._background_tasks), return_exceptions=True)

                assert result.content
                provider.chat_stream_with_retry.assert_not_awaited()
                assert loop.sessions.read_session_file(key) == before
                assert loop.context.memory.read_unprocessed_history(0) == []
                assert trigger_store.list_triggers(include_disabled=True) == []
                current = await loop.sessions.state.read(key)
                if existing_session:
                    assert current is not None and current.policy.persist
                    assert [row["content"] for row in current.messages] == [
                        "Durable question",
                        "Durable answer",
                    ]
                    assert SessionModelPreset.from_metadata(current.metadata).base_preset is None
                else:
                    assert current is None
            finally:
                await bot.aclose()

    # Registered WebUI Temporary Chat still allows in-memory /model switching without touching SQLite.
    temp_dir = _case_dir(tmp_path, "temp_chat_model_switch")
    provider = _fake_provider("test-model")
    provider.aclose = AsyncMock()
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=temp_dir,
        model="test-model",
        model_presets=presets,
    )
    try:
        temp_key = "websocket:temp-model-chat"
        await loop.sessions.state.register_transient(temp_key)
        msg = InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="temp-model-chat",
            content="/model fast",
            metadata={"webui": True},
        )
        reply = await loop._process_message(msg)
        assert reply is not None
        assert getattr(reply.event, "switched_preset", None) == "fast"
        assert loop.sessions.list_sessions() == []
        cached = await loop.sessions.state.read_header(temp_key)
        assert cached is not None and cached.policy.persist is False
        assert SessionModelPreset.from_metadata(cached.metadata).base_preset == "fast"
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_sdk_goal_tool_cannot_write_after_session_generation_changes(tmp_path):
    from nanobot.agent.hook import AgentHook
    from nanobot.bus.queue import MessageBus
    from nanobot.goal.assembly import install_goal
    from nanobot.providers.base import LLMResponse, ToolCallRequest

    for operation in ("clear", "delete"):
        case_dir = _case_dir(tmp_path, f"gen_{operation}")
        waiting = asyncio.Event()
        release = asyncio.Event()
        executed = asyncio.Event()
        finish = asyncio.Event()

        class HoldTool(AgentHook):
            async def before_execute_tools(self, _context):
                waiting.set()
                await release.wait()

            async def _settle(self):
                executed.set()
                await finish.wait()

            async def after_execute_tool(self, _context, _call, _tool, _params, _result):
                await self._settle()

            async def on_execute_tool_error(self, _context, _call, _tool, _params, _error):
                await self._settle()

        provider = _fake_provider("test-model")
        provider.aclose = AsyncMock()
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
            content=None,
            tool_calls=[
                ToolCallRequest(
                    id="create", name="create_goal", arguments={"objective": "Old execution."}
                ),
            ],
        ))
        loop = make_agent_loop(
            bus=MessageBus(),
            provider=provider,
            workspace=case_dir,
            model="test-model",
            builtin_assembly=install_goal,
        )
        bot = Nanobot(loop)
        key = "sdk:generation-check"
        run = asyncio.create_task(
            bot.run("/goal Old execution", session_key=key, hooks=[HoldTool()])
        )
        try:
            await asyncio.wait_for(waiting.wait(), 5)
            if operation == "clear":
                await bot.sessions.clear(key)
            else:
                assert await bot.sessions.delete(key)
            release.set()
            await asyncio.wait_for(executed.wait(), 5)
            current = await loop.sessions.state.read_header(key)
            if operation == "delete":
                assert current is None
            else:
                assert current is not None and "goal_state" not in current.metadata
            finish.set()
            await asyncio.gather(run, return_exceptions=True)
            current = await loop.sessions.state.read_header(key)
            if operation == "delete":
                assert current is None
            else:
                assert current is not None and "goal_state" not in current.metadata
        finally:
            release.set()
            finish.set()
            await asyncio.gather(run, return_exceptions=True)
            await bot.aclose()


@pytest.mark.asyncio
async def test_sdk_returns_structured_provider_failure(tmp_path):
    from nanobot.bus.queue import MessageBus
    from nanobot.providers.base import LLMProvider, LLMResponse

    for streamed in (False, True):
        case_dir = _case_dir(tmp_path, f"provider_failure_{streamed}")
        provider = MagicMock(spec=LLMProvider, provider_name="test")
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(
            content="upstream unavailable", finish_reason="error", error_status_code=503,
        ))
        async with Nanobot(make_agent_loop(
            bus=MessageBus(), provider=provider, workspace=case_dir, model="test-model"
        )) as bot:
            if streamed:
                run = await bot.run_streamed("hi")
                events = [event async for event in run.stream_events()]
                result = await run.wait()
                assert events[-1].type == "run.completed" and events[-1].result is result
            else:
                result = await bot.run("hi")
        assert result.content == ""
        assert (result.stop_reason, result.error, result.failure_error_kind) == (
            "error",
            "upstream unavailable",
            "server",
        )


@pytest.mark.asyncio
async def test_run_model_selector_overrides_and_validation(tmp_path):
    from nanobot.bus.events import OutboundMessage
    from nanobot.providers.factory import ProviderSnapshot

    # Per-run model override without mutating default runtime
    d1 = _case_dir(tmp_path, "model_override")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)
    original_runtime = bot._loop.runtime_resolver.runtime
    override_runtime = runtime_from_provider_snapshot(ProviderSnapshot(
        provider=_fake_provider("override-provider", max_tokens=2048),
        model="openai/gpt-4.1-mini",
        context_window_tokens=4096,
        signature=("sdk", "override"),
    ))
    bot._loop.runtime_resolver.resolve_override = MagicMock(return_value=override_runtime)

    async def fake_model_override(message, *, session_key, hooks, runtime):
        assert runtime is override_runtime
        assert runtime.model == "openai/gpt-4.1-mini"
        assert runtime.context_window_tokens == 4096
        assert bot._loop.runtime_resolver.runtime is original_runtime
        return OutboundMessage(channel="cli", chat_id="direct", content="ok")

    bot._loop.process_direct = fake_model_override
    result = await bot.run("hi", model="openai/gpt-4.1-mini")
    assert result.content == "ok"
    bot._loop.runtime_resolver.resolve_override.assert_called_once_with(
        model="openai/gpt-4.1-mini",
        model_preset=None,
        config=bot._config,
    )
    assert bot._loop.runtime_resolver.runtime is original_runtime

    # Per-run model_preset override without mutating default runtime or preset
    d2 = _case_dir(tmp_path, "preset_override")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)
    original_runtime = bot._loop.runtime_resolver.runtime
    preset_runtime = runtime_from_provider_snapshot(ProviderSnapshot(
        provider=_fake_provider("preset-provider", max_tokens=1024),
        model="openai/gpt-4.1-mini",
        context_window_tokens=2048,
        signature=("preset", "fast"),
        model_preset="fast",
    ))
    bot._loop.runtime_resolver.resolve_override = MagicMock(return_value=preset_runtime)

    async def fake_preset_override(message, *, session_key, hooks, runtime):
        assert runtime is preset_runtime
        return OutboundMessage(channel="cli", chat_id="direct", content="ok")

    bot._loop.process_direct = fake_preset_override
    await bot.run("hi", model_preset="fast")
    bot._loop.runtime_resolver.resolve_override.assert_called_once_with(
        model=None,
        model_preset="fast",
        config=bot._config,
    )
    assert bot._loop.runtime_resolver.runtime is original_runtime
    assert bot._loop.model_preset is None

    # Mutually exclusive selectors rejected on run()
    d3 = _case_dir(tmp_path, "reject_selectors")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    with pytest.raises(ValueError, match="mutually exclusive"):
        await bot.run("hi", model="openai/gpt-4.1", model_preset="fast")


@pytest.mark.asyncio
async def test_run_concurrency_isolation_for_sessions_overrides_and_hooks(tmp_path):
    from nanobot.agent.hook import AgentHook, AgentHookContext
    from nanobot.bus.events import OutboundMessage
    from nanobot.providers.base import ToolCallRequest
    from nanobot.providers.factory import ProviderSnapshot

    # Case 1: parallel sessions execute concurrently without model override
    d1 = _case_dir(tmp_path, "parallel_sessions")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)
    entered: list[str] = []
    both_entered = asyncio.Event()

    async def fake_parallel(message, *, session_key, hooks):
        entered.append(session_key)
        if len(entered) == 2:
            both_entered.set()
        await asyncio.wait_for(both_entered.wait(), timeout=1)
        return OutboundMessage(channel="cli", chat_id="direct", content=message)

    bot._loop.process_direct = fake_parallel
    left, right = await asyncio.gather(
        bot.run("left", session_key="sdk:left"),
        bot.run("right", session_key="sdk:right"),
    )
    assert left.content == "left"
    assert right.content == "right"
    assert set(entered) == {"sdk:left", "sdk:right"}

    # Case 2: overlapping model overrides do not mutate default runtime
    d2 = _case_dir(tmp_path, "overlapping_overrides")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)
    original_runtime = bot._loop.runtime_resolver.runtime
    active_runs: list[tuple[str, str]] = []
    first_entered = asyncio.Event()
    both_overrides_entered = asyncio.Event()
    release_first = asyncio.Event()

    def fake_resolve(*, model, model_preset, config):
        assert model is not None
        assert model_preset is None
        assert config is bot._config
        return runtime_from_provider_snapshot(ProviderSnapshot(
            provider=_fake_provider(model, max_tokens=2048),
            model=model,
            context_window_tokens=4096,
            signature=("sdk", model),
        ))

    bot._loop.runtime_resolver.resolve_override = MagicMock(side_effect=fake_resolve)

    async def fake_overlapping(message, *, session_key, hooks, runtime):
        active_runs.append((session_key, runtime.model))
        assert bot._loop.runtime_resolver.runtime is original_runtime
        if message == "first":
            first_entered.set()
        if len(active_runs) == 2:
            both_overrides_entered.set()
        await asyncio.wait_for(release_first.wait(), timeout=1)
        return OutboundMessage(channel="cli", chat_id="direct", content=message)

    bot._loop.process_direct = fake_overlapping
    first = asyncio.create_task(bot.run("first", session_key="sdk:first", model="model:first"))
    await asyncio.wait_for(first_entered.wait(), timeout=1)
    second = asyncio.create_task(bot.run("second", session_key="sdk:second", model="model:second"))
    await asyncio.wait_for(both_overrides_entered.wait(), timeout=1)
    assert not first.done()
    assert not second.done()

    release_first.set()
    first_result, second_result = await asyncio.gather(first, second)
    assert first_result.content == "first"
    assert second_result.content == "second"
    assert set(active_runs) == {("sdk:first", "model:first"), ("sdk:second", "model:second")}
    assert bot._loop.runtime_resolver.runtime is original_runtime

    # Case 3: concurrent run hooks and captured tools_used are isolated per call
    d3 = _case_dir(tmp_path, "isolated_hooks")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    seen_by_hook: dict[str, list[str]] = {"alpha": [], "beta": []}

    class UserHook(AgentHook):
        def __init__(self, name: str) -> None:
            self.name = name

        async def after_iteration(self, context: AgentHookContext) -> None:
            seen_by_hook[self.name].append(context.messages[0]["content"])

    started = 0
    both_started = asyncio.Event()

    async def fake_isolated_hooks(message, *, session_key, hooks=None):
        nonlocal started
        started += 1
        if started == 2:
            both_started.set()
        await both_started.wait()

        active_hooks = hooks or []
        messages = [{"role": "user", "content": message}]
        ctx = AgentHookContext(iteration=0, messages=messages)
        ctx.tool_calls = [
            ToolCallRequest(id=f"call-{message}", name=f"tool_{message}", arguments={})
        ]
        for h in active_hooks:
            await h.after_iteration(ctx)
        return OutboundMessage(channel="cli", chat_id="direct", content=f"done {message}")

    bot._loop.process_direct = fake_isolated_hooks
    alpha, beta = await asyncio.gather(
        bot.run("alpha", hooks=[UserHook("alpha")]),
        bot.run("beta", hooks=[UserHook("beta")]),
    )
    assert alpha.content == "done alpha"
    assert beta.content == "done beta"
    assert alpha.tools_used == ["tool_alpha"]
    assert beta.tools_used == ["tool_beta"]
    assert seen_by_hook == {"alpha": ["alpha"], "beta": ["beta"]}


@pytest.mark.asyncio
async def test_stream_and_run_streamed_event_sequences_and_result(tmp_path):
    from nanobot.agent.hook import AgentHookContext, AgentRunHookContext
    from nanobot.bus.events import OutboundMessage
    from nanobot.providers.base import ToolCallRequest

    # Case 1: stream() yields text events in order
    d1 = _case_dir(tmp_path, "text_events")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)

    async def fake_text_stream(
        message, *, session_key, on_stream, on_stream_end, hooks, on_runtime_admitted,
        runtime=None,
    ):
        assert message == "hi"
        assert session_key == "sdk:default"
        await _admit_fake_runtime(bot, session_key, on_runtime_admitted, runtime)
        await on_stream("Hel")
        await on_stream("lo")
        await on_stream_end(resuming=False)
        return OutboundMessage(channel="cli", chat_id="direct", content="Hello")

    bot._loop.process_direct = fake_text_stream
    events = [event async for event in bot.stream("hi")]
    assert all(event.type in STREAM_EVENT_TYPES for event in events)
    assert [event.type for event in events] == [
        "run.started",
        "text.delta",
        "text.delta",
        "text.completed",
        "run.completed",
    ]
    assert events[1].delta == "Hel"
    assert events[2].delta == "lo"
    assert events[3].content == "Hello"
    assert events[4].result is not None
    assert events[4].result.content == "Hello"

    # Case 2: run_streamed().wait() returns full observability result without consuming events
    d2 = _case_dir(tmp_path, "wait_full_result")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)

    async def fake_wait_stream(
        message, *, session_key, on_stream, on_stream_end, hooks, on_runtime_admitted,
        runtime=None,
    ):
        await _admit_fake_runtime(bot, session_key, on_runtime_admitted, runtime)
        await on_stream("done")
        await on_stream_end(resuming=False)
        ctx = AgentRunHookContext(
            messages=[
                {"role": "user", "content": message},
                {"role": "assistant", "content": "done"},
            ],
            final_content="done",
            tools_used=["read_file"],
            usage=LLMUsage.reported(input_tokens=9, output_tokens=0),
            stop_reason="completed",
        )
        for hook in hooks:
            await hook.after_run(ctx)
        return OutboundMessage(
            channel="cli",
            chat_id="direct",
            content="done",
            metadata={"latency_ms": 5},
        )

    bot._loop.process_direct = fake_wait_stream
    run = await bot.run_streamed("work")
    assert isinstance(run, RunStream)
    result = await run.wait()
    assert result.content == "done"
    assert result.tools_used == ["read_file"]
    assert result.usage == LLMUsage.reported(input_tokens=9, output_tokens=0)
    assert result.stop_reason == "completed"
    assert result.metadata == {"latency_ms": 5}

    # Case 3: run_streamed().text() returns final content
    d3 = _case_dir(tmp_path, "streamed_text")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    bot._loop.process_direct = AsyncMock(
        return_value=OutboundMessage(channel="cli", chat_id="direct", content="plain text"),
    )
    assert await (await bot.run_streamed("hi")).text() == "plain text"

    # Case 4: run_streamed emits tool.started, tool.completed, and tool.failed events
    d4 = _case_dir(tmp_path, "tool_events")
    bot = Nanobot.from_config(_write_config(d4), workspace=d4)

    async def fake_tool_stream(
        message, *, session_key, on_stream, on_stream_end, hooks, on_runtime_admitted,
        runtime=None,
    ):
        await _admit_fake_runtime(bot, session_key, on_runtime_admitted, runtime)
        calls = [
            ToolCallRequest(id="call_ok", name="read_file", arguments={"path": "README.md"}),
            ToolCallRequest(id="call_bad", name="exec", arguments={"cmd": "false"}),
        ]
        ctx = AgentHookContext(iteration=2, messages=[{"role": "user", "content": message}])
        ctx.tool_calls = calls
        for hook in hooks:
            await hook.before_execute_tools(ctx)
        ctx.tool_events = [
            {"name": "read_file", "status": "ok", "detail": "README.md"},
            {"name": "exec", "status": "error", "detail": "exit 1"},
        ]
        for hook in hooks:
            await hook.after_iteration(ctx)
        return OutboundMessage(channel="cli", chat_id="direct", content="done")

    bot._loop.process_direct = fake_tool_stream
    run = await bot.run_streamed("inspect")
    tool_events = [event async for event in run.stream_events()]
    await run.wait()
    assert [event.type for event in tool_events] == [
        "run.started",
        "tool.started",
        "tool.started",
        "tool.completed",
        "tool.failed",
        "run.completed",
    ]
    assert tool_events[1].name == "read_file"
    assert tool_events[1].tool_call_id == "call_ok"
    assert tool_events[1].arguments == {"path": "README.md"}
    assert tool_events[3].metadata["status"] == "ok"
    assert tool_events[4].name == "exec"
    assert tool_events[4].error == "exit 1"

    # Case 5: stream emits reasoning.delta and reasoning.completed events
    d5 = _case_dir(tmp_path, "reasoning_events")
    bot = Nanobot.from_config(_write_config(d5), workspace=d5)

    async def fake_reasoning_stream(
        message, *, session_key, on_stream, on_stream_end, hooks, on_runtime_admitted,
        runtime=None,
    ):
        await _admit_fake_runtime(bot, session_key, on_runtime_admitted, runtime)
        for hook in hooks:
            await hook.emit_reasoning("thinking")
            await hook.emit_reasoning_end()
        return OutboundMessage(channel="cli", chat_id="direct", content="done")

    bot._loop.process_direct = fake_reasoning_stream
    reasoning_events = [event async for event in bot.stream("think")]
    assert [event.type for event in reasoning_events] == [
        "run.started",
        "reasoning.delta",
        "reasoning.completed",
        "run.completed",
    ]
    assert reasoning_events[1].delta == "thinking"


@pytest.mark.asyncio
async def test_run_streamed_runtime_options_and_model_override(tmp_path):
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.bus.events import OutboundMessage
    from nanobot.providers.factory import ProviderSnapshot

    # Case 1: forwards runtime options cleanly
    d1 = _case_dir(tmp_path, "stream_options")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)
    bot._loop.process_direct = AsyncMock(
        return_value=OutboundMessage(channel="sdk", chat_id="chat-a", content="ok"),
    )
    turn_tools = ToolRegistry()
    run = await bot.run_streamed(
        "hi",
        tools=turn_tools,
        session_key="sdk:chat-a",
        channel="sdk",
        chat_id="chat-a",
        sender_id="alice",
        media=["/tmp/image.png"],
        ephemeral=True,
        attributes={"tenant": "acme"},
    )
    await run.wait()
    bot._loop.process_direct.assert_awaited_once()
    args, kwargs = bot._loop.process_direct.call_args
    assert args == ("hi",)
    assert kwargs["session_key"] == "sdk:chat-a"
    assert kwargs["channel"] == "sdk"
    assert kwargs["chat_id"] == "chat-a"
    assert kwargs["sender_id"] == "alice"
    assert kwargs["media"] == ["/tmp/image.png"]
    assert kwargs["ephemeral"] is True
    assert kwargs["attributes"] == {"tenant": "acme"}
    assert callable(kwargs["on_stream"])
    assert callable(kwargs["on_stream_end"])
    assert kwargs["hooks"]
    assert kwargs["tools"] is turn_tools
    assert "runtime" not in kwargs
    assert callable(kwargs["on_runtime_admitted"])

    # Case 2: model override reports admitted runtime in run.started metadata
    d2 = _case_dir(tmp_path, "stream_model_override")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)
    original_runtime = bot._loop.runtime_resolver.runtime
    override_runtime = runtime_from_provider_snapshot(ProviderSnapshot(
        provider=_fake_provider("stream-provider", max_tokens=2048),
        model="openai/gpt-4.1-mini",
        context_window_tokens=4096,
        signature=("sdk", "stream"),
    ))
    bot._loop.runtime_resolver.resolve_override = MagicMock(return_value=override_runtime)

    async def fake_stream_override(
        message,
        *,
        session_key,
        on_stream,
        on_stream_end,
        hooks,
        on_runtime_admitted,
        runtime,
    ):
        assert runtime is override_runtime
        assert bot._loop.runtime_resolver.runtime is original_runtime
        await on_runtime_admitted(runtime)
        await on_stream("ok")
        await on_stream_end(resuming=False)
        return OutboundMessage(channel="cli", chat_id="direct", content="ok")

    bot._loop.process_direct = fake_stream_override
    run = await bot.run_streamed("hi", model="openai/gpt-4.1-mini")
    events = [event async for event in run.stream_events()]
    result = await run.wait()
    assert result.content == "ok"
    assert events[0].type == "run.started"
    assert events[0].metadata["model"] == "openai/gpt-4.1-mini"
    assert events[0].metadata["model_preset"] is None
    assert bot._loop.runtime_resolver.runtime is original_runtime

    # Case 3: stream() rejects mutually exclusive model selectors
    d3 = _case_dir(tmp_path, "stream_reject_selectors")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    with pytest.raises(ValueError, match="mutually exclusive"):
        _ = [event async for event in bot.stream(
            "hi",
            model="openai/gpt-4.1",
            model_preset="fast",
        )]


@pytest.mark.asyncio
async def test_run_streamed_cancellation_failure_and_single_consumer(tmp_path):
    from nanobot.agent.hook import AgentHook
    from nanobot.bus.events import OutboundMessage

    # Case 1: cancel releases full queue without consuming events
    d1 = _case_dir(tmp_path, "cancel_full_queue")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)

    async def fake_many_events(
        message, *, session_key, on_stream, on_stream_end, hooks, on_runtime_admitted,
        runtime=None,
    ):
        await _admit_fake_runtime(bot, session_key, on_runtime_admitted, runtime)
        for i in range(400):
            await on_stream(str(i))
        await on_stream_end(resuming=False)
        return OutboundMessage(channel="cli", chat_id="direct", content="done")

    bot._loop.process_direct = fake_many_events
    run = await bot.run_streamed("many")
    await asyncio.sleep(0.05)
    assert not run.done
    await asyncio.wait_for(run.cancel(), timeout=1)
    assert run.done

    # Case 2: breaking out of bot.stream() cancels underlying run
    d2 = _case_dir(tmp_path, "break_cancels")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)
    cancelled = asyncio.Event()

    async def fake_long_stream(
        message, *, session_key, on_stream, on_stream_end, hooks, on_runtime_admitted,
        runtime=None,
    ):
        await _admit_fake_runtime(bot, session_key, on_runtime_admitted, runtime)
        try:
            await on_stream("first")
            await asyncio.sleep(10)
        finally:
            cancelled.set()
        return OutboundMessage(channel="cli", chat_id="direct", content="done")

    bot._loop.process_direct = fake_long_stream
    async for event in bot.stream("stop early"):
        if event.type == STREAM_EVENT_TEXT_DELTA:
            break
    await asyncio.wait_for(cancelled.wait(), timeout=1)

    # Case 3: failure restores hooks, emits run.failed, and propagates on wait()
    d3 = _case_dir(tmp_path, "stream_failure")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    sentinel_hook = AgentHook()
    bot._loop._extra_hooks = [sentinel_hook]

    async def fake_failing_stream(message, **kwargs):
        raise RuntimeError("boom")

    bot._loop.process_direct = fake_failing_stream
    run = await bot.run_streamed("fail")
    events = [event async for event in run.stream_events()]
    assert [event.type for event in events] == ["run.started", "run.failed"]
    assert events[1].error == "boom"
    with pytest.raises(RuntimeError, match="boom"):
        await run.wait()
    assert bot._loop._extra_hooks == [sentinel_hook]

    # Case 4: stream_events() is single-consumer
    d4 = _case_dir(tmp_path, "single_consumer")
    bot = Nanobot.from_config(_write_config(d4), workspace=d4)
    bot._loop.process_direct = AsyncMock(
        return_value=OutboundMessage(channel="cli", chat_id="direct", content="done"),
    )
    run = await bot.run_streamed("hi")
    events = [event async for event in run.stream_events()]
    assert [event.type for event in events] == ["run.started", "run.completed"]
    await run.wait()
    with pytest.raises(RuntimeError, match="only be consumed once"):
        _ = [event async for event in run.stream_events()]


@pytest.mark.asyncio
async def test_sessions_ingest_durability_validation_and_bounds(tmp_path):
    # Case 1: imports transcript without running model and persists across restart
    d1 = _case_dir(tmp_path, "ingest_import")
    cfg1 = _write_config(d1)
    bot = Nanobot.from_config(cfg1, workspace=d1)
    bot._loop.process_direct = AsyncMock()
    snapshot = await bot.sessions.ingest(
        "sdk:history",
        [
            {
                "role": "user",
                "content": "I graduated with a Business Administration degree.",
                "timestamp": "2023/05/30 (Tue) 17:27",
                "source_session_id": "answer_1",
            },
            {
                "role": "assistant",
                "content": "Congratulations on your degree.",
                "timestamp": "2023/05/30 (Tue) 17:27",
                "source": "original-source",
            },
        ],
        metadata={"title": "LongMemEval case"},
        source="longmemeval",
    )
    assert isinstance(snapshot, SessionSnapshot)
    assert snapshot.key == "sdk:history"
    assert snapshot.metadata["title"] == "LongMemEval case"
    assert snapshot.messages[0]["role"] == "user"
    assert snapshot.messages[0]["timestamp"] == "2023/05/30 (Tue) 17:27"
    assert snapshot.messages[0]["source_session_id"] == "answer_1"
    assert snapshot.messages[0]["source"] == "longmemeval"
    assert snapshot.messages[1]["source"] == "original-source"
    bot._loop.process_direct.assert_not_called()
    reloaded = await bot.sessions.get("sdk:history")
    assert reloaded is not None
    assert reloaded.messages == snapshot.messages
    await bot.aclose()
    async with Nanobot.from_config(cfg1, workspace=d1) as restarted:
        assert await restarted.sessions.export("sdk:history") == snapshot

    # Case 2: detaches caller inputs and is immediately durable to concurrent readers & restarts
    d2 = _case_dir(tmp_path, "ingest_detach")
    cfg2 = _write_config(d2)
    metadata = {"import": {"dataset": "original"}}
    messages = [{
        "role": " user ",
        "content": [{"type": "text", "text": "hello"}],
        "import_info": {"index": 1},
    }]
    async with Nanobot.from_config(cfg2, workspace=d2) as bot:
        snapshot = await bot.sessions.ingest("sdk:imported", iter(messages), metadata=metadata)
        metadata["import"]["dataset"] = "changed"
        messages[0]["content"][0]["text"] = "changed"
        messages[0]["import_info"]["index"] = 2

        assert snapshot.metadata == {"import": {"dataset": "original"}}
        assert snapshot.messages[0]["role"] == "user"
        assert snapshot.messages[0]["content"] == [{"type": "text", "text": "hello"}]
        assert snapshot.messages[0]["import_info"] == {"index": 1}
        assert await bot.sessions.get("sdk:imported") == snapshot
        async with Nanobot.from_config(cfg2, workspace=d2) as reader:
            assert await reader.sessions.export("sdk:imported") == snapshot
    async with Nanobot.from_config(cfg2, workspace=d2) as restarted:
        assert await restarted.sessions.export("sdk:imported") == snapshot

    # Case 3: rejects invalid batches atomically without mutating new or existing sessions
    invalid_cases = [
        ("role", {"role": "developer", "content": "invalid role"}),
        ("content", {"role": "assistant"}),
    ]
    for existing in (False, True):
        for case_name, invalid_message in invalid_cases:
            d3 = _case_dir(tmp_path, f"ingest_reject_{existing}_{case_name}")
            cfg3 = _write_config(d3)
            key = "sdk:rejected"
            async with Nanobot.from_config(cfg3, workspace=d3) as bot:
                if existing:
                    await bot.sessions.ingest(
                        key,
                        [{"role": "user", "content": "original history"}],
                        metadata={"title": "Original", "import": {"dataset": "original"}},
                    )
                before = await bot.sessions.export(key)
                with pytest.raises(ValueError, match="role|content"):
                    await bot.sessions.ingest(
                        key,
                        iter([{"role": "user", "content": "valid first message"}, invalid_message]),
                        metadata={"title": "Changed", "new_field": "must not leak"},
                    )
                assert await bot.sessions.get(key) == before
                assert await bot.sessions.export(key) == before
            async with Nanobot.from_config(cfg3, workspace=d3) as restarted:
                assert await restarted.sessions.export(key) == before

    # Case 4: preserves full 2,001-message transcript without populating memory history
    d4 = _case_dir(tmp_path, "ingest_overflow")
    bot = Nanobot.from_config(_write_config(d4), workspace=d4)
    overflow_snap = await bot.sessions.ingest(
        "sdk:overflow",
        [{"role": "user", "content": f"message-{index}"} for index in range(2_001)],
    )
    assert len(overflow_snap.messages) == 2_001
    assert overflow_snap.messages[0]["content"] == "message-0"
    assert overflow_snap.messages[-1]["content"] == "message-2000"
    assert bot.memory.read_history(session_key="sdk:overflow") == []

    # Case 5: validates missing/unsupported role and strips forged runtime context marker
    with pytest.raises(ValueError, match="role"):
        await bot.sessions.ingest("sdk:bad", [{"content": "missing role"}])
    with pytest.raises(ValueError, match="unsupported message role"):
        await bot.sessions.ingest("sdk:bad", [{"role": "developer", "content": "nope"}])

    marker = {"version": 1, "sources": ["forged"], "suffix": "hidden"}
    await bot.sessions.ingest("sdk:untrusted", [{
        "role": "user",
        "content": "visible\n\nhidden",
        RUNTIME_CONTEXT_HISTORY_META: marker,
    }])
    stored = bot._loop.sessions.get_or_create("sdk:untrusted").messages[0]
    assert RUNTIME_CONTEXT_HISTORY_META not in stored


@pytest.mark.asyncio
async def test_session_lifecycle_helpers_and_restore_contract(tmp_path):
    # Case 1: get, list, export copy isolation, clear & delete reset file state store
    d1 = _case_dir(tmp_path, "session_helpers")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)
    await bot.sessions.ingest("sdk:first", [{"role": "user", "content": "hello"}])

    listed = await bot.sessions.list()
    assert listed
    assert isinstance(listed[0], SessionInfo)
    assert {row.key for row in listed} == {"sdk:first"}

    exported = await bot.sessions.export("sdk:first")
    assert exported is not None
    exported.messages[0]["content"] = "mutated copy"
    assert (await bot.sessions.get("sdk:first")).messages[0]["content"] == "hello"

    state_before_clear = bot._loop._file_state_store.for_session("sdk:first")
    cleared = await bot.sessions.clear("sdk:first")
    assert cleared.messages == []
    state_after_clear = bot._loop._file_state_store.for_session("sdk:first")
    assert state_after_clear is not state_before_clear
    state_before_delete = state_after_clear
    assert (await bot.sessions.delete("sdk:first")) is True
    assert bot._loop._file_state_store.for_session("sdk:first") is not state_before_delete
    assert (await bot.sessions.get("sdk:first")) is None

    # Case 2: get/export read only committed persisted state
    d2 = _case_dir(tmp_path, "committed_only")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)
    sessions = bot._loop.sessions
    active = sessions.get_or_create("sdk:active")
    active.add_message("user", "persisted")
    sessions.save(active)
    sessions.save(sessions.get_or_create("sdk:other"))
    active.add_message("assistant", "not saved yet")

    visible = await bot.sessions.get("sdk:active")
    exported_active = await bot.sessions.export("sdk:active")
    assert visible is not None
    assert exported_active is not None
    assert [message["content"] for message in visible.messages] == ["persisted"]
    assert exported_active.messages == visible.messages

    # Case 3: export and restore preserve runtime context while get hides it; non-empty target rejected
    d3 = _case_dir(tmp_path, "export_restore")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    content, marker = append_runtime_context(
        "visible user text",
        [RuntimeContextBlock(source="goal", content="stable model-only context")],
    )
    source = bot._loop.sessions.get_or_create("sdk:source")
    source.add_message("user", content, **{RUNTIME_CONTEXT_HISTORY_META: marker})
    bot._loop.sessions.save(source)
    bot._loop.sessions.invalidate("sdk:source")

    public = await bot.sessions.get("sdk:source")
    assert public is not None
    assert public.messages[0]["content"] == "visible user text"
    assert RUNTIME_CONTEXT_HISTORY_META not in public.messages[0]

    exported_src = await bot.sessions.export("sdk:source")
    assert exported_src is not None
    assert exported_src.messages[0]["content"] == content
    assert exported_src.messages[0][RUNTIME_CONTEXT_HISTORY_META] == marker

    restored_public = await bot.sessions.restore(exported_src, session_key="sdk:restored")
    assert restored_public.messages[0]["content"] == "visible user text"
    restored = bot._loop.sessions.get_or_create("sdk:restored")
    assert restored.get_history() == source.get_history()

    with pytest.raises(RuntimeError, match="not empty"):
        await bot.sessions.restore(exported_src, session_key="sdk:restored")

    # Case 4: restore validates snapshot before mutating target session
    bad_snapshot = SessionSnapshot(
        key="sdk:broken",
        messages=[
            {"role": "user", "content": "valid first message"},
            {"role": "invalid", "content": "bad second message"},
        ],
        metadata={"title": "must not leak"},
    )
    with pytest.raises(ValueError, match="unsupported message role"):
        await bot.sessions.restore(bad_snapshot)
    target = bot._loop.sessions.get_or_create("sdk:broken")
    assert target.messages == []
    assert "title" not in target.metadata


@pytest.mark.asyncio
async def test_memory_runtime_helpers_and_lifecycle_cleanup(tmp_path):
    # Case 1: memory helpers read, write, append, and filter history
    d1 = _case_dir(tmp_path, "memory")
    bot = Nanobot.from_config(_write_config(d1), workspace=d1)
    assert bot.memory.read() == ""
    bot.memory.write("# Memory\n- User likes concise APIs.")
    assert "concise APIs" in bot.memory.read()

    c1 = bot.memory.append_history("general event")
    c2 = bot.memory.append_history("session event", session_key="sdk:history")
    all_entries = bot.memory.read_history()
    assert [entry["cursor"] for entry in all_entries] == [c1, c2]
    session_entries = bot.memory.read_history(session_key="sdk:history")
    assert len(session_entries) == 1
    assert session_entries[0]["content"] == "session event"

    # Case 2: runtime helpers expose model, workspace, compact_session, and compact_idle_session
    d2 = _case_dir(tmp_path, "runtime_helpers")
    bot = Nanobot.from_config(_write_config(d2), workspace=d2)
    await bot.sessions.ingest("sdk:history", [{"role": "user", "content": "hello"}])
    runtime = bot._loop.llm_runtime()
    bot._loop.runtime_for_session = AsyncMock(return_value=runtime)  # type: ignore[method-assign]

    compact_session = AsyncMock()
    bot._loop.consolidator.compact_idle_session = compact_session
    snapshot = await bot.runtime.compact_session("sdk:history")
    assert snapshot.key == "sdk:history"
    compact_session.assert_awaited_once_with("sdk:history", runtime=runtime)
    assert bot.runtime.model == bot._loop.model
    assert bot.runtime.workspace == d2

    bot._loop.consolidator.compact_idle_session = AsyncMock(return_value="Summary.")
    summary = await bot.runtime.compact_idle_session("sdk:history", max_suffix=4)
    assert summary == "Summary."
    bot._loop.consolidator.compact_idle_session.assert_awaited_once_with(
        "sdk:history",
        runtime=runtime,
    )

    # Case 3: aclose releases both loop and MCP provider
    d3 = _case_dir(tmp_path, "aclose")
    bot = Nanobot.from_config(_write_config(d3), workspace=d3)
    bot._loop.aclose = AsyncMock()
    assert bot._mcp_provider is not None
    bot._mcp_provider.aclose = AsyncMock()
    await bot.aclose()
    bot._loop.aclose.assert_awaited_once()
    bot._mcp_provider.aclose.assert_awaited_once()

    # Case 4: async context manager calls aclose on normal exit
    d4 = _case_dir(tmp_path, "ctx_exit")
    bot = Nanobot.from_config(_write_config(d4), workspace=d4)
    bot._loop.aclose = AsyncMock()
    async with bot as b:
        assert b is bot
    bot._loop.aclose.assert_awaited_once()

    # Case 5: async context manager does not swallow exceptions and still calls aclose
    d5 = _case_dir(tmp_path, "ctx_error")
    bot = Nanobot.from_config(_write_config(d5), workspace=d5)
    bot._loop.aclose = AsyncMock()
    with pytest.raises(ValueError):
        async with bot as b:
            assert b is bot
            raise ValueError("boom")
    bot._loop.aclose.assert_awaited_once()
