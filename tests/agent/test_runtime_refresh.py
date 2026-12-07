import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import ContextBuilder
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeModelChanged
from nanobot.config.errors import ConfigLoadError
from nanobot.config.loader import save_config
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.base import GenerationSettings
from nanobot.providers.factory import ProviderSnapshot, load_provider_snapshot
from nanobot.session.model_selection import (
    SESSION_MODEL_PRESET_METADATA_KEY,
    SessionModelPreset,
)
from nanobot.webui.settings_api import update_agent_settings


def _provider(default_model: str, max_tokens: int = 123) -> MagicMock:
    provider = MagicMock()
    provider.get_default_model.return_value = default_model
    provider.generation = SimpleNamespace(max_tokens=max_tokens)
    return provider


def test_provider_snapshot_refresh_errors_generation_and_settings(
    tmp_path: Path,
    monkeypatch,
) -> None:
    # 1. Invalidated runtime resolver refreshes provider snapshot and loop attributes.
    ws_refresh = tmp_path / "refresh"
    ws_refresh.mkdir()
    old_provider = _provider("old-model")
    new_provider = _provider("new-model", max_tokens=456)
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=old_provider,
        workspace=ws_refresh,
        model="old-model",
        context_window_tokens=1000,
        provider_snapshot_loader=lambda: ProviderSnapshot(
            provider=new_provider,
            model="new-model",
            context_window_tokens=2000,
            signature=("new-model",),
        ),
    )
    loop.runtime_resolver.invalidate()
    runtime = loop.llm_runtime()
    assert runtime is loop.runtime_resolver.runtime
    assert runtime.provider is new_provider
    assert runtime.model == "new-model"
    assert loop.provider is new_provider
    assert loop.model == "new-model"
    assert loop.context_window_tokens == 2000

    # 2. Invalidated config errors surface from llm_runtime().
    ws_err = tmp_path / "err"
    ws_err.mkdir()

    def fail_refresh() -> ProviderSnapshot:
        raise ValueError("invalid config")

    err_loop = make_agent_loop(
        bus=MessageBus(),
        provider=_provider("old-model"),
        workspace=ws_err,
        model="old-model",
        context_window_tokens=1000,
        provider_snapshot_loader=fail_refresh,
    )
    err_loop.runtime_resolver.invalidate()
    with pytest.raises(ValueError, match="invalid config"):
        err_loop.llm_runtime()

    # 3. Missing env var during load_provider_snapshot reports the explicit config path.
    with monkeypatch.context() as mp:
        name = "NANOBOT_TEST_REFRESH_MISSING_KEY"
        mp.delenv(name, raising=False)
        config_path = tmp_path / "custom.json"
        config_path.write_text(
            json.dumps({"providers": {"openrouter": {"apiKey": f"${{{name}}}"}}}),
            encoding="utf-8",
        )
        with pytest.raises(ConfigLoadError) as exc_info:
            load_provider_snapshot(config_path)
        assert exc_info.value.path == config_path

    # 4. Next turn captures generation changes made after previous admission.
    ws_gen = tmp_path / "gen"
    ws_gen.mkdir()
    gen_provider = _provider("test-model")
    gen_provider.generation = GenerationSettings(temperature=0.2, max_tokens=1024)
    gen_loop = make_agent_loop(
        bus=MessageBus(),
        provider=gen_provider,
        workspace=ws_gen,
        model="test-model",
        context_window_tokens=16_384,
    )
    first = gen_loop.llm_runtime()
    gen_provider.generation = GenerationSettings(temperature=0.8, max_tokens=512)
    second = gen_loop.llm_runtime()
    assert first.generation.temperature == 0.2
    assert first.generation.max_tokens == 1024
    assert second.generation.temperature == 0.8
    assert second.generation.max_tokens == 512

    # 5. Updating context_window_tokens via settings API refreshes runtime state without restart.
    with monkeypatch.context() as mp:
        settings_dir = tmp_path / "settings"
        settings_dir.mkdir()
        config_path = settings_dir / "config.json"
        config = Config()
        config.agents.defaults.workspace = str(settings_dir / "workspace")
        config.agents.defaults.model = "openai/gpt-4o"
        config.agents.defaults.provider = "openai"
        config.agents.defaults.context_window_tokens = 65_536
        config.providers.openai.api_key = "sk-test"
        save_config(config, config_path)
        mp.setattr("nanobot.config.loader._current_config_path", config_path)

        def loader(*, preset_name: str | None = None) -> ProviderSnapshot:
            return load_provider_snapshot(config_path, preset_name=preset_name)

        settings_loop = AgentLoop.from_config(
            config,
            context_builder=ContextBuilder(config.workspace_path),
            tool_registry=ToolRegistry(),
            provider_snapshot_loader=loader,
        )
        payload = update_agent_settings({"context_window_tokens": ["262144"]})
        settings_loop.runtime_resolver.invalidate()
        settings_loop.llm_runtime()

        assert payload["requires_restart"] is False
        assert settings_loop.context_window_tokens == 262_144
        assert settings_loop.llm_runtime().context_window_tokens == 262_144


async def test_preset_default_refresh_and_session_inheritance(tmp_path: Path) -> None:
    # 1. Switching to an unnamed default with the same snapshot clears preset and publishes update.
    ws_clear = tmp_path / "clear"
    ws_clear.mkdir()
    base_provider = _provider("base-model")
    fast_provider = _provider("fast-model")
    fast_snapshot = ProviderSnapshot(
        provider=fast_provider,
        model="fast-model",
        context_window_tokens=2000,
        signature=("fast-model", "auto", "same-runtime"),
    )
    published: list[tuple[str, str | None]] = []
    clear_loop = make_agent_loop(
        bus=MessageBus(),
        provider=base_provider,
        workspace=ws_clear,
        model="base-model",
        context_window_tokens=1000,
        provider_signature=("base-model", "auto", "initial"),
        provider_snapshot_loader=lambda: fast_snapshot,
        model_presets={"fast": ModelPresetConfig(model="fast-model")},
        model_preset="fast",
        preset_snapshot_loader=lambda _name: fast_snapshot,
        runtime_model_publisher=lambda model, preset: published.append((model, preset)),
    )
    clear_loop.runtime_resolver.invalidate()
    runtime = clear_loop.llm_runtime()
    assert runtime.model_preset is None
    assert clear_loop.model_preset is None
    assert published == [("fast-model", None)]

    # 2. Named default refresh is picked up by sessions without an override.
    ws_named = tmp_path / "named"
    ws_named.mkdir()
    provider = _provider("shared-model")
    shared_signature = ("shared-model", "auto", "same-settings")
    snapshots = {
        "fast": ProviderSnapshot(
            provider=provider,
            model="shared-model",
            context_window_tokens=16_000,
            signature=shared_signature,
            model_preset="fast",
        ),
        "deep": ProviderSnapshot(
            provider=provider,
            model="shared-model",
            context_window_tokens=16_000,
            signature=shared_signature,
            model_preset="deep",
        ),
    }
    default_snapshot = snapshots["deep"]
    named_loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=ws_named,
        model="shared-model",
        context_window_tokens=16_000,
        provider_signature=shared_signature,
        provider_snapshot_loader=lambda: default_snapshot,
        model_presets={
            name: ModelPresetConfig(model=snapshot.model)
            for name, snapshot in snapshots.items()
        },
        model_preset="fast",
        preset_snapshot_loader=snapshots.__getitem__,
    )
    named_loop.runtime_resolver.invalidate()
    named_runtime = named_loop.llm_runtime()
    session = named_loop.sessions.get_or_create("sdk:new-after-refresh")
    assert named_runtime.model_preset == "deep"
    assert (await named_loop.runtime_for_session(session)).model_preset == "deep"
    assert SessionModelPreset.from_metadata(session.metadata).base_preset is None


@pytest.mark.asyncio
async def test_config_invalidation_and_refresh_publish_canonical_events(
    tmp_path: Path,
) -> None:
    # 1. Config invalidation defers canonical RuntimeModelChanged until default refresh.
    ws_defer = tmp_path / "defer"
    ws_defer.mkdir()
    provider = _provider("model-a")
    catalog = {"fast": ModelPresetConfig(model="model-a")}
    current_model = "model-a"
    published: list[RuntimeModelChanged] = []

    def load_preset(_name: str) -> ProviderSnapshot:
        return ProviderSnapshot(
            provider=provider,
            model=current_model,
            context_window_tokens=16_000,
            signature=(current_model, "auto"),
            model_preset="fast",
        )

    defer_loop = make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=ws_defer,
        model="model-a",
        context_window_tokens=16_000,
        provider_signature=("model-a", "auto"),
        provider_snapshot_loader=lambda: load_preset("fast"),
        model_presets=catalog,
        preset_catalog_loader=lambda: catalog,
        model_preset="fast",
        preset_snapshot_loader=load_preset,
    )
    defer_loop.bus.subscribe(published.append, RuntimeModelChanged)
    session = defer_loop.sessions.get_or_create("websocket:chat")
    session.metadata[SESSION_MODEL_PRESET_METADATA_KEY] = "fast"
    current_model = "model-b"
    catalog["fast"] = ModelPresetConfig(model="model-b")

    defer_loop.invalidate_runtime_config()
    runtime = await defer_loop.runtime_for_session(session)
    await asyncio.sleep(0)
    assert published == []
    assert runtime.model == "model-b"
    assert defer_loop.model_presets["fast"].model == "model-b"

    assert defer_loop.llm_runtime().model == "model-b"
    await asyncio.sleep(0)
    assert [(event.model, event.model_preset) for event in published] == [
        ("model-b", "fast"),
    ]

    # 2. Explicit config refresh publishes renamed canonical preset immediately.
    ws_rename = tmp_path / "rename"
    ws_rename.mkdir()
    rename_provider = _provider("model-a")
    rename_catalog = {"fast": ModelPresetConfig(model="model-a")}
    default_name = "fast"
    rename_published: list[RuntimeModelChanged] = []

    def load_named_preset(name: str) -> ProviderSnapshot:
        return ProviderSnapshot(
            provider=rename_provider,
            model=rename_catalog[name].model,
            context_window_tokens=16_000,
            signature=(name, rename_catalog[name].model),
            model_preset=name,
        )

    rename_loop = make_agent_loop(
        bus=MessageBus(),
        provider=rename_provider,
        workspace=ws_rename,
        model="model-a",
        context_window_tokens=16_000,
        provider_signature=("fast", "model-a"),
        provider_snapshot_loader=lambda: load_named_preset(default_name),
        model_presets=rename_catalog,
        preset_catalog_loader=lambda: rename_catalog,
        model_preset="fast",
        preset_snapshot_loader=load_named_preset,
    )
    rename_loop.bus.subscribe(rename_published.append, RuntimeModelChanged)
    rename_catalog["Codex"] = rename_catalog.pop("fast")
    default_name = "Codex"

    renamed_runtime = rename_loop.refresh_runtime_config()
    await asyncio.sleep(0)
    assert (renamed_runtime.model, renamed_runtime.model_preset) == ("model-a", "Codex")
    assert [(event.model, event.model_preset) for event in rename_published] == [
        ("model-a", "Codex"),
    ]
