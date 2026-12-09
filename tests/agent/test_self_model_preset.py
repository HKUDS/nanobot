from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import ContextBuilder
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.runtime_control import AgentRuntimeControl
from nanobot.agent.tools.self import MyTool
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.factory import ProviderSnapshot
from nanobot.session.model_selection import SessionModelPreset


def _provider(default_model: str, max_tokens: int = 123) -> MagicMock:
    provider = MagicMock()
    provider.get_default_model.return_value = default_model
    provider.generation = SimpleNamespace(
        max_tokens=max_tokens, temperature=0.1, reasoning_effort=None
    )
    return provider


def _make_loop(case_dir, presets=None, active_preset=None):
    case_dir.mkdir(parents=True, exist_ok=True)
    provider = _provider("base-model")
    return make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=case_dir,
        model="base-model",
        context_window_tokens=1000,
        model_presets=presets or {},
        model_preset=active_preset,
    )


def _my_tool(loop: AgentLoop) -> MyTool:
    return MyTool(
        runtime_control=AgentRuntimeControl(loop),
        modify_allowed=True,
    )


def test_model_preset_getter_setter_publisher_and_validation(tmp_path) -> None:
    # Default getter is None and invalid preset names raise.
    validation_loop = _make_loop(tmp_path / "validation")
    assert validation_loop.model_preset is None
    with pytest.raises(KeyError, match="model_preset 'missing' not found"):
        validation_loop.model_preset = "missing"
    with pytest.raises(ValueError, match="model_preset must be a non-empty string"):
        validation_loop.model_preset = ""

    # Setter updates model, context window, and generation settings.
    presets = {
        "fast": ModelPresetConfig(
            model="openai/gpt-4.1",
            provider="openai",
            max_tokens=4096,
            context_window_tokens=32_768,
            temperature=0.5,
            reasoning_effort="low",
        )
    }
    state_loop = _make_loop(tmp_path / "state", presets=presets)
    state_loop.model_preset = "fast"
    assert state_loop.model_preset == "fast"
    assert state_loop.model == "openai/gpt-4.1"
    assert state_loop.context_window_tokens == 32_768
    runtime = state_loop.llm_runtime()
    assert runtime.generation.temperature == 0.5
    assert runtime.generation.max_tokens == 4096
    assert runtime.generation.reasoning_effort == "low"
    assert state_loop.llm_runtime().model == "openai/gpt-4.1"
    assert state_loop.llm_runtime().context_window_tokens == 32_768
    assert state_loop.llm_runtime().generation.max_tokens == 4096

    # Setter notifies runtime_model_publisher.
    published: list[tuple[str, str | None]] = []
    pub_dir = tmp_path / "publisher"
    pub_dir.mkdir()
    pub_loop = make_agent_loop(
        bus=MessageBus(),
        provider=_provider("base-model", max_tokens=123),
        workspace=pub_dir,
        model="base-model",
        context_window_tokens=1000,
        model_presets={"fast": ModelPresetConfig(model="openai/gpt-4.1")},
        runtime_model_publisher=lambda model, preset: published.append((model, preset)),
    )
    pub_loop.set_model_preset("fast")
    assert published == [("openai/gpt-4.1", "fast")]


def test_model_preset_provider_snapshot_replacement_and_rollback(tmp_path) -> None:
    # Preset snapshot loader replaces provider and runtime state.
    replace_dir = tmp_path / "replace"
    replace_dir.mkdir()
    old_provider = _provider("base-model", max_tokens=123)
    new_provider = _provider("anthropic/claude-opus-4-5", max_tokens=2048)
    deep_preset = ModelPresetConfig(
        model="anthropic/claude-opus-4-5",
        provider="anthropic",
        max_tokens=2048,
        context_window_tokens=200_000,
    )
    replace_loop = make_agent_loop(
        bus=MessageBus(),
        provider=old_provider,
        workspace=replace_dir,
        model="base-model",
        context_window_tokens=1000,
        model_presets={"deep": deep_preset},
        preset_snapshot_loader=lambda name: ProviderSnapshot(
            provider=new_provider,
            model=deep_preset.model,
            context_window_tokens=deep_preset.context_window_tokens,
            signature=(name, deep_preset.model),
        ),
    )
    replace_loop.set_model_preset("deep")
    assert replace_loop.provider is new_provider
    assert replace_loop.model == "anthropic/claude-opus-4-5"
    assert replace_loop.context_window_tokens == 200_000
    assert replace_loop.llm_runtime().generation.max_tokens == 2048

    # Failed preset snapshot load leaves previous state untouched.
    fail_dir = tmp_path / "rollback"
    fail_dir.mkdir()
    fast_preset = ModelPresetConfig(model="openai/gpt-4.1", max_tokens=4096)
    fail_loop = make_agent_loop(
        bus=MessageBus(),
        provider=_provider("base-model", max_tokens=123),
        workspace=fail_dir,
        model="base-model",
        context_window_tokens=1000,
        model_presets={"fast": fast_preset},
        preset_snapshot_loader=lambda _name: (_ for _ in ()).throw(
            RuntimeError("provider unavailable")
        ),
    )
    with pytest.raises(RuntimeError, match="provider unavailable"):
        fail_loop.set_model_preset("fast")
    assert fail_loop.model_preset is None
    assert fail_loop.model == "base-model"
    assert fail_loop.context_window_tokens == 1000
    assert fail_loop.llm_runtime().generation.max_tokens == 123


def test_model_preset_behavior_across_config_refresh(tmp_path) -> None:
    # Unchanged config refresh preserves the active model preset.
    keep_dir = tmp_path / "unchanged_refresh"
    keep_dir.mkdir()
    base_provider = _provider("base-model", max_tokens=123)
    fast_provider = _provider("openai/gpt-4.1", max_tokens=4096)
    default_snapshot = ProviderSnapshot(
        provider=base_provider,
        model="base-model",
        context_window_tokens=1000,
        signature=("base-model", "auto", "openai", "sk-old"),
    )
    fast_snapshot = ProviderSnapshot(
        provider=fast_provider,
        model="openai/gpt-4.1",
        context_window_tokens=32_768,
        signature=("openai/gpt-4.1", "auto", "openai", "sk-old"),
    )
    keep_loop = make_agent_loop(
        bus=MessageBus(),
        provider=base_provider,
        workspace=keep_dir,
        model="base-model",
        context_window_tokens=1000,
        provider_signature=default_snapshot.signature,
        model_presets={"fast": ModelPresetConfig(model="openai/gpt-4.1")},
        provider_snapshot_loader=lambda: default_snapshot,
        preset_snapshot_loader=lambda _name: fast_snapshot,
    )
    keep_loop.set_model_preset("fast")
    keep_loop.runtime_resolver.invalidate()
    keep_loop.llm_runtime()
    assert keep_loop.model_preset == "fast"
    assert keep_loop.provider is fast_provider
    assert keep_loop.model == "openai/gpt-4.1"

    # Changed config model refresh clears the active model preset.
    clear_dir = tmp_path / "changed_refresh"
    clear_dir.mkdir()
    webui_provider = _provider("anthropic/claude-opus-4-5", max_tokens=2048)
    webui_snapshot = ProviderSnapshot(
        provider=webui_provider,
        model="anthropic/claude-opus-4-5",
        context_window_tokens=200_000,
        signature=("anthropic/claude-opus-4-5", "anthropic", "anthropic", "sk-old"),
    )
    clear_loop = make_agent_loop(
        bus=MessageBus(),
        provider=_provider("base-model", max_tokens=123),
        workspace=clear_dir,
        model="base-model",
        context_window_tokens=1000,
        provider_snapshot_loader=lambda: webui_snapshot,
        provider_signature=("base-model", "auto", "openai", "sk-old"),
        model_presets={"fast": ModelPresetConfig(model="openai/gpt-4.1")},
        preset_snapshot_loader=lambda _name: fast_snapshot,
    )
    clear_loop.set_model_preset("fast")
    clear_loop.runtime_resolver.invalidate()
    clear_loop.llm_runtime()
    assert clear_loop.model_preset is None
    assert clear_loop.provider is webui_provider
    assert clear_loop.model == "anthropic/claude-opus-4-5"
    assert clear_loop.context_window_tokens == 200_000


async def test_self_tool_inspect_and_instance_model_preset_modifications(tmp_path) -> None:
    # Inspect reports the active model preset.
    inspect_loop = _make_loop(
        tmp_path / "inspect",
        presets={"fast": ModelPresetConfig(model="openai/gpt-4.1")},
        active_preset="fast",
    )
    assert "model_preset: 'fast'" in _my_tool(inspect_loop)._inspect_all()

    # Modifying model_preset selects a preset, rejects unknown presets with available list,
    # switches back to default, and direct model modification clears active preset.
    modify_loop = _make_loop(
        tmp_path / "modify",
        presets={
            "default": ModelPresetConfig(model="base-model", context_window_tokens=1000),
            "fast": ModelPresetConfig(model="openai/gpt-4.1", context_window_tokens=32_768),
        },
    )
    tool = _my_tool(modify_loop)

    unknown_result = await tool._modify("model_preset", "missing")
    assert unknown_result == "Error: model_preset 'missing' not found. Available: default, fast."
    assert modify_loop.model_preset is None
    assert modify_loop.model == "base-model"

    set_result = await tool._modify("model_preset", "fast")
    assert "Error" not in set_result
    assert modify_loop.model_preset == "fast"
    assert modify_loop.model == "openai/gpt-4.1"

    back_result = await tool._modify("model_preset", "default")
    assert "Error" not in back_result
    assert "model is now 'base-model'" in back_result
    assert modify_loop.model_preset == "default"
    assert modify_loop.model == "base-model"
    assert modify_loop.context_window_tokens == 1000

    # Setting model directly clears active preset.
    clear_loop = _make_loop(
        tmp_path / "clear_preset",
        presets={"fast": ModelPresetConfig(model="openai/gpt-4.1")},
        active_preset="fast",
    )
    clear_result = await _my_tool(clear_loop)._modify("model", "anthropic/claude-opus-4-5")
    assert "Error" not in clear_result
    assert clear_loop.model_preset is None
    assert clear_loop.model == "anthropic/claude-opus-4-5"


async def test_self_tool_session_scoped_preset_and_instance_change_guards(tmp_path) -> None:
    # Setting model_preset inside request_context updates only the current session.
    session_loop = _make_loop(
        tmp_path / "session_preset",
        presets={
            "default": ModelPresetConfig(model="base-model"),
            "fast": ModelPresetConfig(model="openai/gpt-4.1"),
        },
    )
    with request_context(RequestContext(
        channel="cli",
        chat_id="one",
        session_key="cli:one",
        metadata={"source": "self-tool"},
    )):
        result = await _my_tool(session_loop)._modify("model_preset", "fast")
    assert "for the next turn" in result
    assert SessionModelPreset.from_metadata(
        session_loop.sessions.get_or_create("cli:one").metadata
    ).base_preset == "fast"
    assert session_loop.model_preset is None
    assert session_loop.model == "base-model"

    # Provider configuration errors during session preset update are surfaced cleanly.
    error_loop = _make_loop(tmp_path / "session_error")
    error_loop.set_session_model_preset = AsyncMock(
        side_effect=ValueError("No API key configured for provider 'openai'.")
    )
    with request_context(RequestContext(
        channel="cli",
        chat_id="one",
        session_key="cli:one",
    )):
        error_result = await _my_tool(error_loop)._modify("model_preset", "broken")
    assert error_result == "Error: No API key configured for provider 'openai'."

    # Instance-wide runtime changes (model, context_window_tokens) are rejected inside a session.
    for key, value in (("model", "other-model"), ("context_window_tokens", 8_192)):
        guard_loop = _make_loop(tmp_path / f"guard_{key}")
        guard_tool = _my_tool(guard_loop)
        session = guard_loop.sessions.get_or_create("cli:one")
        with request_context(RequestContext(
            channel="cli",
            chat_id="one",
            session_key=session.key,
            runtime=(await guard_loop.runtime_for_session(session)),
        )):
            guard_result = await guard_tool._modify(key, value)
        other_runtime = await guard_loop.runtime_for_session(guard_loop.sessions.get_or_create("cli:two"))
        assert "instance-wide and disabled" in guard_result, key
        assert "model_preset" in guard_result, key
        assert other_runtime.model == "base-model", key
        assert other_runtime.context_window_tokens == 1000, key


def test_from_config_default_preset_and_static_loader(tmp_path) -> None:
    # from_config injects a 'default' preset matching defaults.model.
    default_dir = tmp_path / "default_preset"
    default_dir.mkdir()
    default_config = Config.model_validate({
        "agents": {"defaults": {"model": "openai/gpt-4.1", "workspace": str(default_dir)}},
    })
    with patch("nanobot.providers.factory.make_provider", return_value=_provider("openai/gpt-4.1")):
        default_loop = AgentLoop.from_config(
            default_config,
            context_builder=ContextBuilder(default_config.workspace_path),
            tool_registry=ToolRegistry(),
        )
    assert default_loop.model == "openai/gpt-4.1"
    assert default_loop.model_preset is None
    assert "default" in default_loop.model_presets
    assert default_loop.model_presets["default"].model == "openai/gpt-4.1"

    # Static preset resolution does not enable hot-reload or mutate the default runtime.
    static_dir = tmp_path / "static_loader"
    static_dir.mkdir()
    static_config = Config.model_validate({
        "agents": {"defaults": {"model": "openai/gpt-4.1", "workspace": str(static_dir)}},
        "model_presets": {"fast": {"model": "openai/gpt-4.1-mini"}},
    })
    with patch("nanobot.providers.factory.make_provider", return_value=_provider("openai/gpt-4.1")):
        static_loop = AgentLoop.from_config(
            static_config,
            context_builder=ContextBuilder(static_config.workspace_path),
            tool_registry=ToolRegistry(),
        )
        default_runtime = static_loop.runtime_resolver.runtime
        resolved = static_loop.runtime_resolver.resolve_preset("fast")
    assert resolved.model == "openai/gpt-4.1-mini"
    assert static_loop.runtime_resolver.runtime is default_runtime
