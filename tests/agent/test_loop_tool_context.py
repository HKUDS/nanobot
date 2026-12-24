import asyncio
import inspect
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import ContextBuilder, TranscriptInput
from nanobot.agent.loop import AgentLoop
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.context import (
    RequestContext,
    bind_request_context,
    current_request_context,
    request_context,
    reset_request_context,
)
from nanobot.agent.tools.cron import CronTool
from nanobot.agent.tools.image_generation import (
    ImageGenerationTool,
    register_image_generation_tool,
    reload_image_generation_tool,
)
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.web import WebSearchTool
from nanobot.agent.web_runtime import apply_web_fields
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.loader import load_config, save_config, set_config_path
from nanobot.config.schema import Config
from nanobot.cron.service import CronService
from nanobot.providers.base import LLMResponse, ToolCallRequest
from nanobot.providers.image_generation import GeneratedImageResponse
from nanobot.session.turn_continuation import INTERNAL_CONTINUATION_META
from nanobot.webui.settings_apply import SettingsApplyState
from nanobot.webui.settings_models import create_provider_settings


class _ContextRecordingTool(Tool):
    name = "cron"
    description = "Record the active request context."
    parameters = {"type": "object", "properties": {"action": {"type": "string"}}}

    def __init__(self) -> None:
        self.contexts: list[dict] = []
        self.runtimes: list[object] = []

    async def execute(self, **_kwargs) -> str:
        ctx = current_request_context()
        assert ctx is not None
        self.runtimes.append(ctx.runtime)
        self.contexts.append({
            "channel": ctx.channel,
            "chat_id": ctx.chat_id,
            "metadata": ctx.metadata,
            "session_key": ctx.session_key,
        })
        return "created"


def test_loop_registers_default_tools_in_injected_registry(tmp_path: Path) -> None:
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    registry = ToolRegistry()

    loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        tool_registry=registry,
    )

    assert loop.tools is registry
    assert registry.has("read_file")
    assert registry.has("clock")


async def test_builtin_clock_only_wakes_for_its_own_inbox(tmp_path: Path) -> None:
    provider = _provider_for_loop()
    provider.aclose = AsyncMock()
    loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=tmp_path)
    tools = loop.tools
    clock = tools.get("clock")
    assert clock is not None
    assert not tools.excluding(frozenset({"clock"})).has("clock")
    assert clock.validate_params({"sleep_seconds": -1})
    assert clock.validate_params({"sleep_seconds": 3601})
    pending = asyncio.Queue()
    other = asyncio.Queue()
    with request_context(RequestContext("cli", "a", inbox_empty=pending.empty)):
        wait = asyncio.create_task(tools.execute("clock", {"sleep_seconds": 600}))
    with request_context(RequestContext("cli", "b", inbox_empty=other.empty)):
        unrelated = asyncio.create_task(tools.execute("clock", {"sleep_seconds": 600}))
    try:
        await asyncio.sleep(0)
        pending.put_nowait("change direction")
        assert "Interrupted" in await asyncio.wait_for(wait, 3)
        assert pending.get_nowait() == "change direction"
        assert not unrelated.done()
        unrelated.cancel()
        with pytest.raises(asyncio.CancelledError):
            await unrelated
    finally:
        wait.cancel()
        unrelated.cancel()
        await loop.aclose()


def _config_for_loop(tmp_path: Path) -> Config:
    return Config.model_validate({"agents": {"defaults": {"workspace": str(tmp_path)}}})


def _provider_for_loop() -> MagicMock:
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    return provider


def test_loop_from_config_requires_caller_owned_registry(tmp_path: Path) -> None:
    signature = inspect.signature(AgentLoop.from_config)

    with pytest.raises(TypeError, match="tool_registry"):
        signature.bind(_config_for_loop(tmp_path), context_builder=ContextBuilder(tmp_path))


def test_loop_from_config_uses_caller_owned_context_and_registry(tmp_path: Path) -> None:
    registry = ToolRegistry()
    context = ContextBuilder(tmp_path)
    loop = AgentLoop.from_config(
        _config_for_loop(tmp_path),
        context_builder=context,
        tool_registry=registry,
        provider=_provider_for_loop(),
    )

    assert loop.context is context
    assert loop.tools is registry
    assert loop.tools.has("read_file")


@pytest.mark.parametrize("provider_name", ["openrouter", "aihubmix"])
def test_loop_uses_pre_registered_image_tool(
    tmp_path: Path,
    provider_name: str,
) -> None:
    config = _config_for_loop(tmp_path)
    config.tools.image_generation.enabled = True
    config.tools.image_generation.provider = provider_name
    getattr(config.providers, provider_name).api_key = "configured-image-key"
    registry = ToolRegistry()
    register_image_generation_tool(config, registry, workspace=config.workspace_path)
    configured_tool = registry.get("generate_image")
    loop = AgentLoop.from_config(
        config, context_builder=ContextBuilder(tmp_path), tool_registry=registry, provider=_provider_for_loop(),
    )

    tool = registry.get("generate_image")
    assert loop.tools is registry
    assert isinstance(tool, ImageGenerationTool)
    assert tool is configured_tool
    assert tool.provider_configs[provider_name].api_key == "configured-image-key"
    assert registry.has("read_file")


@pytest.mark.asyncio
async def test_loop_binds_request_context_for_tool_execution(tmp_path: Path) -> None:
    provider = MagicMock()
    calls = {"n": 0}

    async def chat_stream_with_retry(**_kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            return LLMResponse(
                content=None,
                tool_calls=[ToolCallRequest(id="call_1", name="cron", arguments={"action": "add"})],
            )
        return LLMResponse(content="done", tool_calls=[])

    provider.chat_stream_with_retry = chat_stream_with_retry
    provider.get_default_model.return_value = "test-model"

    loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
    )
    cron = _ContextRecordingTool()
    loop.tools.register(cron)

    metadata = {"slack": {"thread_ts": "111.222", "channel_type": "channel"}}
    runtime = loop.llm_runtime()
    await loop._run_agent_loop(
        TranscriptInput(history=[], current_message=None),
        runtime=runtime,
        request_context=RequestContext(
            channel="slack",
            chat_id="C123",
            session_key="slack:C123:111.222",
            runtime=runtime,
            metadata=metadata,
        ),
    )

    assert cron.contexts[-1] == {
        "channel": "slack",
        "chat_id": "C123",
        "metadata": metadata,
        "session_key": "slack:C123:111.222",
    }
    assert cron.runtimes[-1] is runtime


def test_request_context_nested_bind_restores_outer_context() -> None:
    outer = RequestContext(channel="slack", chat_id="outer", session_key="slack:outer")
    inner = RequestContext(channel="email", chat_id="inner", session_key="email:inner")

    outer_token = bind_request_context(outer)
    try:
        assert current_request_context() is outer
        inner_token = bind_request_context(inner)
        try:
            assert current_request_context() is inner
        finally:
            reset_request_context(inner_token)
        assert current_request_context() is outer
    finally:
        reset_request_context(outer_token)

    assert current_request_context() is None


@pytest.mark.asyncio
async def test_request_context_bindings_are_isolated_between_concurrent_tasks() -> None:
    entered = asyncio.Event()
    release = asyncio.Event()

    async def observe(ctx: RequestContext, *, wait_first: bool) -> RequestContext | None:
        token = bind_request_context(ctx)
        try:
            if wait_first:
                entered.set()
                await release.wait()
            else:
                await entered.wait()
                release.set()
            await asyncio.sleep(0)
            return current_request_context()
        finally:
            reset_request_context(token)

    first = RequestContext(channel="feishu", chat_id="first", session_key="feishu:first")
    second = RequestContext(channel="telegram", chat_id="second", session_key="telegram:second")

    observed = await asyncio.gather(
        observe(first, wait_first=True),
        observe(second, wait_first=False),
    )

    assert observed == [first, second]
    assert current_request_context() is None


@pytest.mark.asyncio
async def test_agent_loop_restores_outer_request_context_after_runner_exception(
    tmp_path: Path,
) -> None:
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
    )
    outer = RequestContext(channel="test", chat_id="outer", session_key="test:outer")
    runtime = loop.llm_runtime()

    async def fail_run(spec):
        current = current_request_context()
        assert current is not None
        assert spec.runtime is runtime
        assert current.runtime is runtime
        assert current.channel == "slack"
        assert current.chat_id == "C123"
        assert current.session_key == "slack:C123:111.222"
        assert current.original_user_text == "  unchanged user text  "
        raise RuntimeError("runner failed")

    loop.runner.run = AsyncMock(side_effect=fail_run)
    outer_token = bind_request_context(outer)
    try:
        with pytest.raises(RuntimeError, match="runner failed"):
            await loop._run_agent_loop(
                TranscriptInput(history=[], current_message=None),
                runtime=runtime,
                request_context=RequestContext(
                    channel="slack",
                    chat_id="C123",
                    session_key="slack:C123:111.222",
                    original_user_text="  unchanged user text  ",
                    runtime=runtime,
                ),
            )
        assert current_request_context() is outer
    finally:
        reset_request_context(outer_token)

    assert current_request_context() is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("metadata", "expected"),
    [
        ({}, "  original user text  "),
        ({INTERNAL_CONTINUATION_META: True}, None),
    ],
)
async def test_process_message_captures_original_text_before_restore(
    tmp_path: Path,
    metadata: dict,
    expected: str | None,
) -> None:
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
    )
    runtime = loop.llm_runtime()
    seen: list[tuple[str | None, object]] = []

    async def stop_after_capture(ctx) -> str:
        seen.append((ctx.original_user_text, ctx.runtime))
        raise RuntimeError("captured before restore")

    loop._restore_turn = stop_after_capture  # type: ignore[method-assign]

    with pytest.raises(RuntimeError, match="captured before restore"):
        await loop._process_message(
            InboundMessage(
                channel="slack",
                sender_id="user",
                chat_id="C123",
                content="  original user text  ",
                metadata=metadata,
            ),
            runtime=runtime,
        )

    assert seen == [(expected, runtime)]


def test_agent_loop_registers_cron_tool_with_configured_timezone(tmp_path: Path) -> None:
    bus = MessageBus()
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"

    loop = make_agent_loop(
        bus=bus,
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        cron_service=CronService(tmp_path / "cron" / "jobs.json"),
        timezone="Asia/Shanghai",
    )

    cron_tool = loop.tools.get("cron")

    assert isinstance(cron_tool, CronTool)
    assert cron_tool._default_timezone == "Asia/Shanghai"


def test_agent_loops_do_not_share_exec_session_managers(tmp_path):
    def _prov() -> MagicMock:
        provider = MagicMock()
        provider.get_default_model.return_value = "test-model"
        provider.generation = SimpleNamespace(max_tokens=4096, temperature=0.1, reasoning_effort=None)
        return provider

    loop_a = make_agent_loop(
        bus=MessageBus(), provider=_prov(), workspace=tmp_path / "a",
        model="test-model", context_window_tokens=4096,
    )
    loop_b = make_agent_loop(
        bus=MessageBus(), provider=_prov(), workspace=tmp_path / "b",
        model="test-model", context_window_tokens=4096,
    )

    exec_a = loop_a.tools.get("exec")
    stdin_a = loop_a.tools.get("exec_session")
    list_a = loop_a.tools.get("list_exec_sessions")
    exec_b = loop_b.tools.get("exec")

    assert exec_a._session_manager is loop_a._exec_session_manager
    assert stdin_a._manager is loop_a._exec_session_manager
    assert list_a._manager is loop_a._exec_session_manager
    assert exec_b._session_manager is loop_b._exec_session_manager
    assert loop_a._exec_session_manager is not loop_b._exec_session_manager


@pytest.mark.asyncio
async def test_gateway_settings_reach_main_runs_without_retroactive_limits(loop_factory):
    agent = loop_factory()
    saved = Config()
    settings = SettingsApplyState(saved, agent.settings_store.apply_config)
    apply = partial(settings.file_changed, lambda: saved, AsyncMock())
    runtime = agent.llm_runtime()
    result = AgentRunResult(messages=[], final_content="completed work")
    started, release = asyncio.Event(), asyncio.Event()
    specs = []

    async def controlled_run(spec):
        specs.append(spec)
        if len(specs) == 1:
            started.set()
            await release.wait()
        return result

    other = loop_factory()
    original_limit = other.settings_store.current.max_tool_iterations
    agent.settings_store.update(max_tool_iterations=17)
    saved.agents.defaults.tool_hint_max_length = 12
    await apply()
    agent.runner.run = AsyncMock(side_effect=controlled_run)
    first_run = asyncio.create_task(
        agent._run_agent_loop(TranscriptInput(history=[], current_message=None), runtime=runtime)
    )
    try:
        await asyncio.wait_for(started.wait(), timeout=10)
        saved.agents.defaults.max_tool_iterations = 3
        saved.agents.defaults.max_tool_result_chars = 8
        saved.agents.defaults.provider_retry_mode = "persistent"
        saved.gateway.port += 1
        await apply()
        assert settings.reasons() == ["gateway.port"]
        release.set()
        await first_run
        await agent._run_agent_loop(TranscriptInput(history=[], current_message=None), runtime=runtime)
        old, new = specs
        assert old.max_iterations == 17
        assert other.settings_store.current.max_tool_iterations == original_limit
        assert old.provider_retry_mode == "standard"
        assert (new.max_iterations, new.max_tool_result_chars, new.provider_retry_mode) == (3, 8, "persistent")
    finally:
        release.set()
        await agent.aclose()
        await other.aclose()


@pytest.mark.asyncio
async def test_web_changes_replace_selected_tools_and_defer_pending_proxy(loop_factory, tmp_path, monkeypatch):
    active = Config()
    agent = loop_factory(tools_config=active.tools, network_config=active.network)
    path = tmp_path / "custom.json"
    active.network.proxy = "http://active.invalid:2345"
    settings = SettingsApplyState(active, partial(apply_web_fields, active=active, registry=agent.tools, config_path=path))
    saved = active.model_copy(deep=True)
    apply = partial(settings.file_changed, lambda: saved, AsyncMock())
    saved.tools.web.search.max_results = 2
    saved.network.proxy = "http://pending.invalid:1234"
    saved.tools.web.use_proxy = True
    old_search = agent.tools.get("web_search")
    old_fetch = agent.tools.get("web_fetch")
    file_tool = agent.tools.get("read_file")
    observed = []

    async def search(self, query, n):
        observed.append((query, n, self.proxy))
        return "results"

    monkeypatch.setattr(WebSearchTool, "_search_duckduckgo", search)
    await apply()
    assert settings.reasons() == ["network.proxy", "tools.web.use_proxy"]
    assert agent.tools.get("web_fetch") is old_fetch
    await old_search.execute(query="old")
    await agent.tools.execute("web_search", {"query": "current"})
    saved.network.proxy = active.network.proxy
    await apply()
    assert settings.reasons() == []
    await agent.tools.execute("web_search", {"query": "synced"})
    assert observed == [("old", 5, None), ("current", 2, None), ("synced", 2, "http://active.invalid:2345")]
    assert agent.tools.get("web_fetch").proxy == "http://active.invalid:2345"
    saved.tools.web.enable = False
    await apply()
    assert not agent.tools.has("web_search") and not agent.tools.has("web_fetch")
    assert agent.tools.get("read_file") is file_tool
    await agent.aclose()


_PNG_DATA_URL = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


class _FakeImageClient:
    def __init__(self, **kwargs: Any) -> None:
        pass

    async def generate(self, **kwargs: Any) -> GeneratedImageResponse:
        return GeneratedImageResponse(images=[_PNG_DATA_URL], content="", raw={})


@pytest.mark.asyncio
async def test_generate_image_does_not_attach_media_to_final_response(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    set_config_path(tmp_path / "config.json")
    monkeypatch.setattr(
        "nanobot.agent.tools.image_generation.get_image_gen_provider",
        lambda name: _FakeImageClient if name == "openrouter" else None,
    )
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    provider.generation.max_tokens = 4096
    provider.chat_stream_with_retry = AsyncMock(
        side_effect=[
            LLMResponse(
                content="",
                finish_reason="tool_calls",
                tool_calls=[
                    ToolCallRequest(
                        id="call_img",
                        name="generate_image",
                        arguments={"prompt": "draw a tiny icon"},
                    )
                ],
            ),
            LLMResponse(content="Done", finish_reason="stop"),
        ]
    )
    config = Config()
    config.tools.image_generation.enabled = True
    config.providers.openrouter.api_key = "sk-or-test"
    tools = ToolRegistry()
    register_image_generation_tool(config, tools, workspace=tmp_path)
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        tools_config=config.tools,
        tool_registry=tools,
    )

    result = await loop._process_message(
        InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="chat-image",
            content="draw an icon",
        )
    )

    assert result is not None
    assert result.content == "Done"
    assert result.media == []


async def test_dynamic_image_overrides_reload_without_changing_inflight_client(tmp_path, monkeypatch):
    config_path = tmp_path / "config.json"
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "other-instance.json")
    config = load_config(config_path)
    name = create_provider_settings(config, {"name": ["Image gateway"], "apiBase": ["https://images.test/v1"]})
    connection = getattr(config.providers, name)
    connection.api_key = "named-image-key"
    connection.extra_headers = {"X-Connection": "image"}
    connection.extra_body = {"quality": "low"}
    config.tools.image_generation.enabled = True
    config.tools.image_generation.provider = name
    config.tools.image_generation.extra_headers = {"X-Route": "before"}
    config.tools.image_generation.extra_body = {"watermark": True}
    save_config(config, config_path)
    registry = ToolRegistry()
    register_image_generation_tool(config, registry, workspace=tmp_path)
    first_tool = registry.get("generate_image")
    assert isinstance(first_tool, ImageGenerationTool)
    first = first_tool._provider_client()
    assert first is not None
    definitions = registry.get_definitions()
    config.tools.image_generation.extra_headers = {"X-Route": "after"}
    config.tools.image_generation.extra_body = {"watermark": False}
    save_config(config, config_path)
    result = await reload_image_generation_tool(config_path=config_path, workspace=tmp_path, registry=registry)
    assert result["requires_restart"] is False
    second_tool = registry.get("generate_image")
    assert isinstance(second_tool, ImageGenerationTool)
    second = second_tool._provider_client()
    assert second is not None
    assert first.api_key == second.api_key == "named-image-key"
    assert first.api_base == second.api_base == "https://images.test/v1"
    assert first.extra_headers == {"X-Connection": "image", "X-Route": "before"}
    assert second.extra_headers == {"X-Connection": "image", "X-Route": "after"}
    assert first.extra_body == {"quality": "low", "watermark": True}
    assert second.extra_body == {"quality": "low", "watermark": False}
    assert registry.get_definitions() == definitions


@pytest.mark.asyncio
async def test_image_generation_reload_replaces_and_removes_live_tool(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "config.json"
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "other-instance.json")
    config = load_config(config_path)
    config.providers.openrouter.api_key = "first-key"
    config.tools.image_generation.enabled = True
    config.tools.image_generation.provider = "openrouter"
    config.tools.image_generation.model = "openai/first-image-model"
    save_config(config, config_path)

    registry = ToolRegistry()
    assert registry.get_definitions() == []
    result = await reload_image_generation_tool(config_path=config_path, workspace=tmp_path, registry=registry)

    first_tool = registry.get("generate_image")
    assert result["requires_restart"] is False
    assert isinstance(first_tool, ImageGenerationTool)
    assert first_tool.config.model == "openai/first-image-model"
    assert first_tool.provider_configs["openrouter"].api_key == "first-key"
    assert [definition["function"]["name"] for definition in registry.get_definitions()] == [
        "generate_image"
    ]

    config = load_config(config_path)
    config.providers.openrouter.api_key = "second-key"
    config.tools.image_generation.model = "openai/second-image-model"
    save_config(config, config_path)

    result = await reload_image_generation_tool(config_path=config_path, workspace=tmp_path, registry=registry)
    second_tool = registry.get("generate_image")
    assert result["requires_restart"] is False
    assert isinstance(second_tool, ImageGenerationTool)
    assert second_tool is not first_tool
    assert second_tool.config.model == "openai/second-image-model"
    assert second_tool.provider_configs["openrouter"].api_key == "second-key"

    config = load_config(config_path)
    config.tools.image_generation.enabled = False
    save_config(config, config_path)

    result = await reload_image_generation_tool(config_path=config_path, workspace=tmp_path, registry=registry)
    assert result["requires_restart"] is False
    assert not registry.has("generate_image")
    assert registry.get_definitions() == []


@pytest.mark.asyncio
async def test_image_generation_reload_failure_preserves_live_tool(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "config.json"
    config = load_config(config_path)
    config.tools.image_generation.enabled = True
    config.providers.openrouter.api_key = "working-key"
    save_config(config, config_path)
    registry = ToolRegistry()
    await reload_image_generation_tool(config_path=config_path, workspace=tmp_path, registry=registry)
    working_tool = registry.get("generate_image")
    definitions = registry.get_definitions()

    missing_env = "NANOBOT_TEST_IMAGE_RELOAD_KEY"
    monkeypatch.delenv(missing_env, raising=False)
    config.providers.openrouter.api_key = f"${{{missing_env}}}"
    save_config(config, config_path)
    result = await reload_image_generation_tool(config_path=config_path, workspace=tmp_path, registry=registry)

    assert result["ok"] is False
    assert result["requires_restart"] is True
    assert registry.get("generate_image") is working_tool
    assert registry.get_definitions() == definitions
