import asyncio
from dataclasses import FrozenInstanceError
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.context import ContextBuilder
from nanobot.agent.loop import AgentLoop
from nanobot.agent.model_runtime import ModelRuntimeResolver
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeModelChanged
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.nanobot import Nanobot
from nanobot.providers import factory
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse
from nanobot.providers.factory import ProviderSnapshot
from nanobot.sdk.types import SessionSnapshot
from nanobot.session.model_selection import (
    SESSION_LOCAL_PRESET_KEY,
    SessionModelPreset,
)
from nanobot.utils.llm_runtime import LLMRuntime, runtime_from_provider_snapshot


def _provider(
    *,
    temperature: float = 0.1,
    max_tokens: int = 1024,
    reasoning_effort: str | None = None,
) -> MagicMock:
    provider = MagicMock(provider_name="custom")
    provider.generation = GenerationSettings(
        temperature=temperature,
        max_tokens=max_tokens,
        reasoning_effort=reasoning_effort,
    )
    return provider


def _runtime(provider: MagicMock | None = None) -> LLMRuntime:
    return LLMRuntime.capture(
        provider or _provider(),
        "base-model",
        context_window_tokens=10_000,
        snapshot_signature=("base-model", "auto"),
    )


def test_runtime_snapshot_and_default_selection_immutability() -> None:
    provider = _provider(temperature=0.2, max_tokens=2048, reasoning_effort="low")
    runtime = _runtime(provider)
    provider.generation = GenerationSettings(temperature=0.9, max_tokens=99)

    assert runtime.generation == GenerationSettings(0.2, 2048, "low")
    with pytest.raises(FrozenInstanceError):
        runtime.model = "changed"  # type: ignore[misc]

    snap_provider = _provider(temperature=0.3, max_tokens=4096)
    snapshot = ProviderSnapshot(
        provider=snap_provider,
        model="snapshot-model",
        context_window_tokens=32_768,
        signature=("snapshot-model", "openai"),
        model_preset="fast",
    )
    converted = runtime_from_provider_snapshot(snapshot)
    assert converted.provider is snap_provider
    assert converted.model == "snapshot-model"
    assert converted.generation == GenerationSettings(0.3, 4096, None)
    assert converted.context_window_tokens == 32_768
    assert converted.model_preset == "fast"
    assert converted.snapshot_signature == snapshot.signature

    initial = _runtime()
    resolver = ModelRuntimeResolver(initial)
    override = resolver.resolve_override(model="override-model", model_preset=None)
    assert override is not None
    assert override.model == "override-model"
    assert override.provider is initial.provider
    assert override.generation is initial.generation
    assert resolver.runtime is initial


def test_resolver_preset_resolution_caching_catalog_and_readonly() -> None:
    initial = _runtime()
    preset_provider = _provider(temperature=0.5, max_tokens=512)
    preset = ModelPresetConfig(
        model="fast-model",
        temperature=0.5,
        max_tokens=512,
        context_window_tokens=8192,
    )
    resolver = ModelRuntimeResolver(
        initial,
        model_presets={"fast": preset},
        preset_snapshot_loader=lambda name: ProviderSnapshot(
            provider=preset_provider,
            model=preset.model,
            context_window_tokens=preset.context_window_tokens,
            signature=(name, preset.model),
        ),
    )
    resolved = resolver.resolve_preset("fast")
    assert resolved.model == "fast-model"
    assert resolved.model_preset == "fast"
    assert resolver.runtime is initial
    assert resolver.model_preset is None
    assert initial.provider.generation == GenerationSettings(0.1, 1024, None)
    assert resolved.generation == GenerationSettings(0.5, 512, None)

    load_count = 0
    preset_signature = ("fast-model", "auto", "initial")

    def load_cached(_name: str) -> ProviderSnapshot:
        nonlocal load_count
        load_count += 1
        return ProviderSnapshot(
            provider=_provider(),
            model="fast-model",
            context_window_tokens=20_000,
            signature=preset_signature,
        )

    cached_resolver = ModelRuntimeResolver(
        _runtime(),
        model_presets={"fast": ModelPresetConfig(model="fast-model")},
        preset_snapshot_loader=load_cached,
    )
    first = cached_resolver.resolve_preset("fast")
    second = cached_resolver.resolve_preset("fast")
    assert first is second
    assert load_count == 1

    preset_signature = ("fast-model", "auto", "new-credential")
    cached_resolver.invalidate()
    refreshed = cached_resolver.resolve_preset("fast")
    assert refreshed is not first
    assert load_count == 2

    catalog_provider = _provider()
    catalog = {"old": ModelPresetConfig(model="old-model", provider="openai")}
    default_name = "old"

    def load_catalog_preset(name: str) -> ProviderSnapshot:
        entry = catalog[name]
        return ProviderSnapshot(
            provider=catalog_provider,
            model=entry.model,
            context_window_tokens=entry.context_window_tokens,
            signature=(entry.model, entry.provider),
            model_preset=name,
        )

    catalog_resolver = ModelRuntimeResolver(
        runtime_from_provider_snapshot(load_catalog_preset("old")),
        model_presets=catalog,
        preset_catalog_loader=lambda: catalog,
        configured_default_preset="old",
        provider_snapshot_loader=lambda: load_catalog_preset(default_name),
        preset_snapshot_loader=load_catalog_preset,
    )
    catalog["new"] = ModelPresetConfig(model="new-model", provider="openai")
    default_name = "new"
    catalog_resolver.invalidate()
    assert catalog_resolver.admit().model_preset == "new"
    assert set(catalog_resolver.model_presets) == {"old", "new"}

    del catalog["old"]
    catalog_resolver.invalidate()
    assert catalog_resolver.admit().model_preset == "new"
    assert set(catalog_resolver.model_presets) == {"new"}

    ro_resolver = ModelRuntimeResolver(
        _runtime(),
        model_presets={"fast": ModelPresetConfig(model="fast-model")},
    )
    exposed = ro_resolver.model_presets
    with pytest.raises(TypeError):
        exposed["other"] = ModelPresetConfig(model="other-model")  # type: ignore[index]
    exposed["fast"].model = "mutated-model"
    assert set(ro_resolver.model_presets) == {"fast"}
    assert ro_resolver.model_presets["fast"].model == "fast-model"
    assert ro_resolver.resolve_preset("fast").model == "fast-model"

    ci_resolver = ModelRuntimeResolver(
        _runtime(),
        model_presets={"Deep Research": ModelPresetConfig(model="deep-model")},
    )
    selected = ci_resolver.select_preset("deep research")
    assert selected.model == "deep-model"
    assert selected.model_preset == "Deep Research"


def test_resolver_refresh_and_active_preset_transitions() -> None:
    preset_provider = _provider()
    resolver = ModelRuntimeResolver(
        _runtime(),
        model_presets={"fast": ModelPresetConfig(model="fast-model")},
        provider_snapshot_loader=lambda: ProviderSnapshot(
            provider=_provider(),
            model="base-model",
            context_window_tokens=10_000,
            signature=("base-model", "auto", "refreshed"),
        ),
        preset_snapshot_loader=lambda _name: ProviderSnapshot(
            provider=preset_provider,
            model="fast-model",
            context_window_tokens=20_000,
            signature=("fast-model", "auto", "refreshed"),
        ),
    )
    resolver.select_preset("fast")
    assert resolver.refresh() is None
    assert resolver.runtime.provider is preset_provider
    assert resolver.model_preset == "fast"

    same_provider = _provider()
    preset_snapshot = ProviderSnapshot(
        provider=same_provider,
        model="fast-model",
        context_window_tokens=20_000,
        signature=("fast-model", "auto", "same-runtime"),
    )
    default_snapshot = ProviderSnapshot(
        provider=same_provider,
        model="fast-model",
        context_window_tokens=20_000,
        signature=preset_snapshot.signature,
    )
    same_sig_resolver = ModelRuntimeResolver(
        _runtime(),
        model_presets={"fast": ModelPresetConfig(model="fast-model")},
        provider_snapshot_loader=lambda: default_snapshot,
        preset_snapshot_loader=lambda _name: preset_snapshot,
    )
    same_sig_resolver.select_preset("fast")
    refreshed = same_sig_resolver.refresh()
    assert refreshed is same_sig_resolver.runtime
    assert refreshed is not None
    assert same_sig_resolver.model_preset is None
    assert same_sig_resolver.runtime.model_preset is None

    gen_provider = _provider(temperature=0.1, max_tokens=1024)
    gen_resolver = ModelRuntimeResolver(
        _runtime(gen_provider),
        model_presets={
            "creative": ModelPresetConfig(
                model="creative-model",
                temperature=0.7,
                max_tokens=4096,
            )
        },
    )
    selected = gen_resolver.select_preset("creative")
    gen_provider.generation = GenerationSettings(temperature=0.9, max_tokens=64)
    admitted = gen_resolver.admit()
    assert admitted is selected
    assert admitted.generation == GenerationSettings(0.7, 4096, None)


def test_resolver_admission_generation_refresh_and_invalidation() -> None:
    provider = _provider(temperature=0.2, max_tokens=2048)
    gen_resolver = ModelRuntimeResolver(_runtime(provider))
    admitted = gen_resolver.current()
    provider.generation = GenerationSettings(temperature=0.8, max_tokens=512)
    refreshed = gen_resolver.admit()
    assert admitted.generation == GenerationSettings(0.2, 2048, None)
    assert refreshed.generation == GenerationSettings(0.8, 512, None)

    initial = _runtime()
    refreshed_provider = _provider()
    load_count = 0

    def load_snapshot() -> ProviderSnapshot:
        nonlocal load_count
        load_count += 1
        return ProviderSnapshot(
            provider=refreshed_provider,
            model="refreshed-model",
            context_window_tokens=20_000,
            signature=("refreshed-model", "auto"),
        )

    inv_resolver = ModelRuntimeResolver(initial, provider_snapshot_loader=load_snapshot)
    assert inv_resolver.admit() is initial
    assert load_count == 0
    inv_resolver.invalidate()
    reloaded = inv_resolver.admit()
    assert reloaded.provider is refreshed_provider
    assert reloaded.model == "refreshed-model"
    assert inv_resolver.admit() is reloaded
    assert load_count == 1

    forced_loader = MagicMock(
        return_value=ProviderSnapshot(
            provider=_provider(),
            model="refreshed-model",
            context_window_tokens=20_000,
            signature=("refreshed-model", "auto"),
        )
    )
    forced_resolver = ModelRuntimeResolver(_runtime(), provider_snapshot_loader=forced_loader)
    assert forced_resolver.current(refresh=True).model == "refreshed-model"
    forced_loader.assert_called_once_with()


@pytest.fixture
def configured_override(monkeypatch):
    config = Config.model_validate({
        "agents": {"defaults": {"provider": "tenant", "model": "tenant/base"}},
        "providers": {
            "tenant": {"apiKey": "primary-fixture", "apiBase": "https://primary.test/v1",
                       "extraBody": {"nested": {"value": True}}},
            "backup": {"apiKey": "backup-fixture", "apiBase": "https://backup.test/v1"},
        },
        "modelPresets": {"backup": {"provider": "backup", "model": "backup/model"}},
    })
    created = []

    def construct(owned, *, preset, model=None):
        factory.validate_provider_setup(owned, preset=preset, model=model)
        provider = MagicMock(spec=LLMProvider)
        provider._image_input_error.return_value = None
        provider.generation = preset.to_generation_settings()
        provider.supports_images = preset.supports_images
        provider.provider_name = owned.get_provider_name(preset=preset)
        provider.get_default_model.return_value = model or preset.model
        provider.chat = AsyncMock(return_value=LLMResponse(content="ok"))
        provider.aclose = AsyncMock()
        provider.factory_config = owned
        provider.factory_preset = preset
        created.append(provider)
        return provider

    monkeypatch.setattr(factory, "_make_provider_core", construct)
    resolver = ModelRuntimeResolver(runtime_from_provider_snapshot(factory.build_provider_snapshot(config)))
    return config, resolver, created


def _resolve_override(config, resolver, model="tenant/override"):
    runtime = resolver.resolve_override(model=model, model_preset=None, config=config)
    assert runtime is not None
    return runtime


@pytest.mark.asyncio
async def test_repeated_override_reuses_provider_and_keeps_default(configured_override):
    config, resolver, created = configured_override
    initial = resolver.runtime
    first = _resolve_override(config, resolver)
    for _ in range(1000):
        current = _resolve_override(config, resolver)
        assert current.provider is first.provider
        assert current.generation == first.generation
    assert _resolve_override(config.model_copy(deep=True), resolver).provider is first.provider
    assert len(created) == 2
    assert resolver.runtime is initial
    assert all(provider.aclose.await_count == 0 for provider in created)
    await resolver.aclose()
    assert all(provider.aclose.await_count == 1 for provider in created)


@pytest.mark.parametrize(("section", "field", "value"), [
    ("primary", "api_key", "rotated-fixture"),
    ("primary", "api_base", "https://new.test/v1"),
    ("primary", "extra_headers", {"X-Tenant": "new"}),
    ("primary", "extra_query", {"tenant": "new"}),
    ("defaults", "temperature", 0.2),
    ("defaults", "context_window_tokens", 32_768),
    ("backup", "api_key", "backup-rotated"),
    ("backup-preset", "max_tokens", 1024),
])
@pytest.mark.asyncio
async def test_override_identity_tracks_effective_chain_changes(
    configured_override, section, field, value,
):
    config, resolver, created = configured_override
    config.agents.defaults.fallback_models = ["backup"]
    first = _resolve_override(config, resolver)
    target = {
        "primary": config.get_provider("tenant/model"),
        "backup": config.get_provider(preset=config.model_presets["backup"]),
        "defaults": config.agents.defaults,
        "backup-preset": config.model_presets["backup"],
    }[section]
    setattr(target, field, value)
    second = _resolve_override(config, resolver)
    assert second.provider is not first.provider
    assert _resolve_override(config, resolver).provider is second.provider
    assert len(created) == 3
    await resolver.aclose()
    assert all(provider.aclose.await_count == 1 for provider in created)


@pytest.mark.asyncio
async def test_nested_signature_changes_are_typed_and_borrowers_are_detached(configured_override):
    config, resolver, created = configured_override
    first = _resolve_override(config, resolver)
    second = _resolve_override(config, resolver)
    assert first.snapshot_signature is not None
    body = next(item for item in first.snapshot_signature if isinstance(item, dict) and "nested" in item)
    body["nested"]["value"] = "borrower edit"
    assert first.provider is second.provider
    for borrower in (second, _resolve_override(config, resolver)):
        assert borrower.snapshot_signature is not None
        untouched = next(item for item in borrower.snapshot_signature if isinstance(item, dict) and "nested" in item)
        assert untouched["nested"]["value"] is True
    assert config.get_provider("tenant/model").extra_body == {"nested": {"value": True}}
    primary = config.get_provider("tenant/model")
    for value in (1, 1.0):
        primary.extra_body["nested"]["value"] = value
        current = _resolve_override(config, resolver)
        assert current.provider is not second.provider
        second = current
    assert len(created) == 4
    await resolver.aclose()


@pytest.mark.asyncio
async def test_replacement_and_invalidation_do_not_close_active_borrowers(configured_override):
    config, resolver, created = configured_override
    first = _resolve_override(config, resolver)
    _resolve_override(config, resolver, "tenant/other")
    before_invalidate = _resolve_override(config, resolver)
    assert before_invalidate.provider is not first.provider
    resolver.invalidate()
    after_invalidate = _resolve_override(config, resolver)
    assert after_invalidate.provider is not before_invalidate.provider
    assert _resolve_override(config, resolver).provider is after_invalidate.provider
    resolver.refresh()
    after_refresh = _resolve_override(config, resolver)
    assert after_refresh.provider is not after_invalidate.provider
    assert all(provider.aclose.await_count == 0 for provider in created)
    assert (await first.provider.chat(messages=[])).content == "ok"
    await resolver.aclose()
    await resolver.aclose()
    assert all(provider.aclose.await_count == 1 for provider in created)


@pytest.mark.asyncio
async def test_late_fallback_keeps_captured_credentials_body_and_proxy(configured_override, monkeypatch):
    config, resolver, created = configured_override
    config.agents.defaults.fallback_models = ["backup"]
    backup = config.get_provider(preset=config.model_presets["backup"])
    backup.use_proxy = True
    backup.extra_body = {"metadata": {"token": "old-body"}}
    config.network.proxy = "${NANOBOT_REUSE_TEST_PROXY}"
    monkeypatch.setenv("NANOBOT_REUSE_TEST_PROXY", "http://old-proxy.test:9000")
    first = _resolve_override(config, resolver)
    entered, release = asyncio.Event(), asyncio.Event()

    async def fail_primary(**_kwargs):
        entered.set()
        await release.wait()
        return LLMResponse(content="temporarily unavailable", finish_reason="error", error_kind="server_error")

    created[-1].chat = fail_primary
    pending = asyncio.create_task(first.provider.chat(messages=[], model=first.model))
    try:
        await asyncio.wait_for(entered.wait(), timeout=2)
        backup.api_key = "new-backup"
        backup.extra_body["metadata"]["token"] = "new-body"
        monkeypatch.setenv("NANOBOT_REUSE_TEST_PROXY", "http://new-proxy.test:9000")
        second = _resolve_override(config, resolver)
        assert second.provider is not first.provider
        resolver.invalidate()
        release.set()
        assert (await asyncio.wait_for(pending, timeout=2)).content == "ok"
        late = created[-1]
        owned, preset = late.factory_config, late.factory_preset
        assert owned.get_api_key(preset=preset) == "backup-fixture"
        assert owned.get_provider(preset=preset).extra_body == {"metadata": {"token": "old-body"}}
        assert owned.network.resolve_proxy(True) == "http://old-proxy.test:9000"
        late.aclose.assert_awaited_once()
        assert all(provider.aclose.await_count == 0 for provider in created[:-1])
    finally:
        release.set()
        if not pending.done():
            await pending
        await resolver.aclose()
    assert all(provider.aclose.await_count == 1 for provider in created)


@pytest.mark.asyncio
async def test_non_json_override_keeps_existing_construction_contract(configured_override):
    config, resolver, created = configured_override
    first = _resolve_override(config, resolver)

    class OpaqueValue:
        def __eq__(self, other):
            raise AssertionError("cache must not compare application objects")

    config.get_provider("tenant/model").extra_body = {"value": OpaqueValue()}
    for _ in range(2):
        assert (await _resolve_override(config, resolver).provider.chat(messages=[])).content == "ok"
    config.get_provider("tenant/model").extra_body = {"nested": {"value": True}}
    assert _resolve_override(config, resolver).provider is first.provider
    assert len(created) == 4
    await resolver.aclose()


@pytest.mark.asyncio
async def test_sdk_stream_survives_reuse_replacement_and_invalidation(configured_override, tmp_path):
    from nanobot.bus.events import OutboundMessage

    config, fixture_resolver, created = configured_override
    path = tmp_path / "config.json"
    path.write_text(config.model_dump_json(), encoding="utf-8")
    bot = Nanobot.from_config(path, workspace=tmp_path / "workspace")
    initial = bot._loop.runtime_resolver.runtime
    entered, release = asyncio.Event(), asyncio.Event()
    admitted = []

    async def process(message, *, session_key, hooks, runtime, **_kwargs):
        admitted.append(runtime)
        if message == "stream":
            entered.set()
            await release.wait()
        assert runtime.provider.aclose.await_count == 0
        return OutboundMessage(channel="cli", chat_id="direct", content=message)

    bot._loop.process_direct = process
    try:
        stream = await bot.run_streamed("stream", model="tenant/override", session_key="sdk:stream")
        await asyncio.wait_for(entered.wait(), timeout=2)
        assert (await bot.run("same", model="tenant/override", session_key="sdk:same")).content == "same"
        assert admitted[0].provider is admitted[1].provider
        await bot.run("different", model="tenant/other", session_key="sdk:other")
        bot._loop.runtime_resolver.invalidate()
        assert not stream.done
        assert bot._loop.runtime_resolver.runtime is initial
        release.set()
        assert (await stream.wait()).content == "stream"
    finally:
        release.set()
        await bot.aclose()
    assert all(provider.aclose.await_count == 1 for provider in created[1:])
    await fixture_resolver.aclose()


@pytest.mark.asyncio
async def test_same_effective_signature_still_validates_preset_input(configured_override):
    config, resolver, created = configured_override
    config.agents.defaults.model_preset = "codex"
    config.model_presets["codex"] = ModelPresetConfig(
        model="openai_codex/base", provider="openai_codex",
    )
    config.providers.openai_codex.extra_headers = {"X-Route": "fixture"}
    first = _resolve_override(config, resolver, "openai_codex/override")
    config.model_presets["codex"].extra_headers = {"X-Route": "fixture"}
    with pytest.raises(ValueError, match="extra_headers is not supported"):
        _resolve_override(config, resolver, "openai_codex/override")
    config.model_presets["codex"].extra_headers = None
    assert _resolve_override(config, resolver, "openai_codex/override").provider is first.provider
    assert len(created) == 2
    await resolver.aclose()


@pytest.mark.asyncio
async def test_equivalent_invalid_fallback_is_not_hidden_by_reuse(configured_override):
    config, resolver, created = configured_override
    config.agents.defaults.fallback_models = ["backup"]
    fallback = config.model_presets["backup"]
    fallback.provider = "openai_codex"
    fallback.model = "openai_codex/backup"
    config.providers.openai_codex.extra_headers = {"X-Route": "fixture"}
    error = LLMResponse(content="temporarily unavailable", finish_reason="error", error_kind="server_error")
    first = _resolve_override(config, resolver)
    first.provider._primary.chat = AsyncMock(return_value=error)
    assert (await first.provider.chat(messages=[], model=first.model)).content == "ok"

    fallback.extra_headers = {"X-Route": "fixture"}
    second = _resolve_override(config, resolver)
    second.provider._primary.chat = AsyncMock(return_value=error)
    result = await second.provider.chat(messages=[], model=second.model)
    assert result.finish_reason == "error"
    assert second.provider is not first.provider
    await resolver.aclose()
    assert all(provider.aclose.await_count == 1 for provider in created)


def _preset_provider(default_model: str, max_tokens: int = 123) -> MagicMock:
    provider = MagicMock()
    provider.get_default_model.return_value = default_model
    provider.generation = SimpleNamespace(
        max_tokens=max_tokens, temperature=0.1, reasoning_effort=None,
    )
    return provider


def _make_preset_loop(case_dir, presets=None, active_preset=None):
    case_dir.mkdir(parents=True, exist_ok=True)
    provider = _preset_provider("base-model")
    return make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=case_dir,
        model="base-model",
        context_window_tokens=1000,
        model_presets=presets or {},
        model_preset=active_preset,
    )


@pytest.mark.asyncio
async def test_model_preset_resolver_selection_events_and_no_legacy_loop_shims(tmp_path) -> None:
    validation_loop = _make_preset_loop(tmp_path / "validation")
    for attr in (
        "provider",
        "model",
        "context_window_tokens",
        "model_presets",
        "model_preset",
        "set_model_preset",
        "invalidate_runtime_config",
    ):
        assert not hasattr(validation_loop, attr)
    assert validation_loop.runtime_resolver.model_preset is None
    with pytest.raises(KeyError, match="model_preset 'missing' not found"):
        validation_loop.runtime_resolver.select_preset("missing")
    with pytest.raises(ValueError, match="model_preset must be a non-empty string"):
        validation_loop.runtime_resolver.select_preset("")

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
    state_loop = _make_preset_loop(tmp_path / "state", presets=presets)
    state_loop.runtime_resolver.select_preset("fast")
    assert state_loop.runtime_resolver.model_preset == "fast"
    assert state_loop.runtime_resolver.runtime.model == "openai/gpt-4.1"
    assert state_loop.runtime_resolver.runtime.context_window_tokens == 32_768
    runtime = state_loop.llm_runtime()
    assert runtime.generation.temperature == 0.5
    assert runtime.generation.max_tokens == 4096
    assert runtime.generation.reasoning_effort == "low"
    assert state_loop.llm_runtime().model == "openai/gpt-4.1"
    assert state_loop.llm_runtime().context_window_tokens == 32_768
    assert state_loop.llm_runtime().generation.max_tokens == 4096

    published: list[RuntimeModelChanged] = []
    pub_dir = tmp_path / "publisher"
    pub_dir.mkdir()
    fast_provider = _preset_provider("openai/gpt-4.1", max_tokens=123)
    fast_snapshot = ProviderSnapshot(
        provider=fast_provider,
        model="openai/gpt-4.1",
        context_window_tokens=32_768,
        signature=("fast", "openai/gpt-4.1"),
        model_preset="fast",
    )
    pub_loop = make_agent_loop(
        bus=MessageBus(),
        provider=_preset_provider("base-model", max_tokens=123),
        workspace=pub_dir,
        model="base-model",
        context_window_tokens=1000,
        provider_snapshot_loader=lambda: fast_snapshot,
        model_presets={"fast": ModelPresetConfig(model="openai/gpt-4.1")},
    )
    pub_loop.bus.subscribe(published.append, RuntimeModelChanged)
    pub_loop.refresh_runtime_config()
    await asyncio.sleep(0)
    assert [(event.model, event.model_preset) for event in published] == [("openai/gpt-4.1", "fast")]


def test_model_preset_provider_snapshot_replacement_and_rollback(tmp_path) -> None:
    replace_dir = tmp_path / "replace"
    replace_dir.mkdir()
    old_provider = _preset_provider("base-model", max_tokens=123)
    new_provider = _preset_provider("anthropic/claude-opus-4-5", max_tokens=2048)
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
    replace_loop.runtime_resolver.select_preset("deep")
    assert replace_loop.runtime_resolver.runtime.provider is new_provider
    assert replace_loop.runtime_resolver.runtime.model == "anthropic/claude-opus-4-5"
    assert replace_loop.runtime_resolver.runtime.context_window_tokens == 200_000
    assert replace_loop.llm_runtime().generation.max_tokens == 2048

    fail_dir = tmp_path / "rollback"
    fail_dir.mkdir()
    fast_preset = ModelPresetConfig(model="openai/gpt-4.1", max_tokens=4096)
    fail_loop = make_agent_loop(
        bus=MessageBus(),
        provider=_preset_provider("base-model", max_tokens=123),
        workspace=fail_dir,
        model="base-model",
        context_window_tokens=1000,
        model_presets={"fast": fast_preset},
        preset_snapshot_loader=lambda _name: (_ for _ in ()).throw(
            RuntimeError("provider unavailable")
        ),
    )
    with pytest.raises(RuntimeError, match="provider unavailable"):
        fail_loop.runtime_resolver.select_preset("fast")
    assert fail_loop.runtime_resolver.model_preset is None
    assert fail_loop.runtime_resolver.runtime.model == "base-model"
    assert fail_loop.runtime_resolver.runtime.context_window_tokens == 1000
    assert fail_loop.llm_runtime().generation.max_tokens == 123


def test_model_preset_behavior_across_config_refresh(tmp_path) -> None:
    keep_dir = tmp_path / "unchanged_refresh"
    keep_dir.mkdir()
    base_provider = _preset_provider("base-model", max_tokens=123)
    fast_provider = _preset_provider("openai/gpt-4.1", max_tokens=4096)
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
    keep_loop.runtime_resolver.select_preset("fast")
    keep_loop.runtime_resolver.invalidate()
    keep_loop.llm_runtime()
    assert keep_loop.runtime_resolver.model_preset == "fast"
    assert keep_loop.runtime_resolver.runtime.provider is fast_provider
    assert keep_loop.runtime_resolver.runtime.model == "openai/gpt-4.1"

    clear_dir = tmp_path / "changed_refresh"
    clear_dir.mkdir()
    webui_provider = _preset_provider("anthropic/claude-opus-4-5", max_tokens=2048)
    webui_snapshot = ProviderSnapshot(
        provider=webui_provider,
        model="anthropic/claude-opus-4-5",
        context_window_tokens=200_000,
        signature=("anthropic/claude-opus-4-5", "anthropic", "anthropic", "sk-old"),
    )
    clear_loop = make_agent_loop(
        bus=MessageBus(),
        provider=_preset_provider("base-model", max_tokens=123),
        workspace=clear_dir,
        model="base-model",
        context_window_tokens=1000,
        provider_snapshot_loader=lambda: webui_snapshot,
        provider_signature=("base-model", "auto", "openai", "sk-old"),
        model_presets={"fast": ModelPresetConfig(model="openai/gpt-4.1")},
        preset_snapshot_loader=lambda _name: fast_snapshot,
    )
    clear_loop.runtime_resolver.select_preset("fast")
    clear_loop.runtime_resolver.invalidate()
    clear_loop.llm_runtime()
    assert clear_loop.runtime_resolver.model_preset is None
    assert clear_loop.runtime_resolver.runtime.provider is webui_provider
    assert clear_loop.runtime_resolver.runtime.model == "anthropic/claude-opus-4-5"
    assert clear_loop.runtime_resolver.runtime.context_window_tokens == 200_000


def test_from_config_default_preset_and_static_loader(tmp_path) -> None:
    default_dir = tmp_path / "default_preset"
    default_dir.mkdir()
    default_config = Config.model_validate({
        "agents": {"defaults": {"model": "openai/gpt-4.1", "workspace": str(default_dir)}},
    })
    with patch("nanobot.providers.factory.make_provider", return_value=_preset_provider("openai/gpt-4.1")):
        default_loop = AgentLoop.from_config(
            default_config,
            context_builder=ContextBuilder(default_config.workspace_path),
            tool_registry=ToolRegistry(),
        )
    assert default_loop.runtime_resolver.runtime.model == "openai/gpt-4.1"
    assert default_loop.runtime_resolver.model_preset is None
    assert "default" in default_loop.runtime_resolver.model_presets
    assert default_loop.runtime_resolver.model_presets["default"].model == "openai/gpt-4.1"

    static_dir = tmp_path / "static_loader"
    static_dir.mkdir()
    static_config = Config.model_validate({
        "agents": {"defaults": {"model": "openai/gpt-4.1", "workspace": str(static_dir)}},
        "model_presets": {"fast": {"model": "openai/gpt-4.1-mini"}},
    })
    with patch("nanobot.providers.factory.make_provider", return_value=_preset_provider("openai/gpt-4.1")):
        static_loop = AgentLoop.from_config(
            static_config,
            context_builder=ContextBuilder(static_config.workspace_path),
            tool_registry=ToolRegistry(),
        )
        default_runtime = static_loop.runtime_resolver.runtime
        resolved = static_loop.runtime_resolver.resolve_preset("fast")
    assert resolved.model == "openai/gpt-4.1-mini"
    assert static_loop.runtime_resolver.runtime is default_runtime


class RecordingProvider(LLMProvider):
    def __init__(self, name: str) -> None:
        super().__init__(provider_name=name)
        self.name = name
        self.generation = GenerationSettings(max_tokens=256, temperature=0.1)
        self.calls: list[str | None] = []

    async def chat(self, messages, tools=None, model=None, **kwargs):
        await asyncio.sleep(0)
        self.calls.append(model)
        return LLMResponse(content=f"reply from {self.name}", finish_reason="stop")

    def get_default_model(self) -> str:
        return self.name

    def estimate_prompt_tokens(self, messages, tools=None, model=None) -> tuple[int, str]:
        return 100, "test"


@pytest.mark.asyncio
async def test_sessions_run_concurrently_with_isolated_model_presets(tmp_path) -> None:
    base = RecordingProvider("base-model")
    fast = RecordingProvider("fast-model")
    deep = RecordingProvider("deep-model")
    providers = {"fast": fast, "deep": deep}
    load_counts = {"fast": 0, "deep": 0}
    presets = {
        "default": ModelPresetConfig(model="base-model", context_window_tokens=8_000),
        "fast": ModelPresetConfig(model="fast-model", context_window_tokens=16_000),
        "deep": ModelPresetConfig(model="deep-model", context_window_tokens=32_000),
    }

    def load_preset(name: str) -> ProviderSnapshot:
        load_counts[name] += 1
        preset = presets[name]
        provider = base if name == "default" else providers[name]
        return ProviderSnapshot(
            provider=provider,
            model=preset.model,
            context_window_tokens=preset.context_window_tokens,
            signature=(name, preset.model),
        )

    loop = make_agent_loop(
        bus=MessageBus(),
        provider=base,
        workspace=tmp_path,
        model="base-model",
        context_window_tokens=8_000,
        model_presets=presets,
        preset_snapshot_loader=load_preset,
    )
    loop.schedule_background = lambda coro: coro.close()  # type: ignore[method-assign]
    try:
        await loop.set_session_model_preset("sdk:fast", "fast")
        await loop.set_session_model_preset("sdk:deep", "deep")

        fast_reply, deep_reply = await asyncio.gather(
            loop.process_direct("hello", session_key="sdk:fast"),
            loop.process_direct("hello", session_key="sdk:deep"),
        )

        assert fast_reply is not None and fast_reply.content == "reply from fast-model"
        assert deep_reply is not None and deep_reply.content == "reply from deep-model"
        assert fast.calls == ["fast-model"]
        assert deep.calls == ["deep-model"]
        assert base.calls == []
        assert loop.runtime_resolver.runtime.provider is base
        assert loop.runtime_resolver.runtime.model == "base-model"
        assert load_counts == {"fast": 1, "deep": 1}

        loop.sessions.state.forget_transient("sdk:fast")
        restored = loop.sessions.get_or_create("sdk:fast")
        assert SessionModelPreset.from_metadata(restored.metadata).base_preset == "fast"

        override = RecordingProvider("override-model")
        override_runtime = LLMRuntime.capture(
            override,
            "override-model",
            context_window_tokens=24_000,
        )
        override_reply = await loop.process_direct(
            "hello",
            session_key="sdk:fast",
            runtime=override_runtime,
        )

        assert override_reply is not None
        assert override_reply.content == "reply from override-model"
        assert override.calls == ["override-model"]
        assert fast.calls == ["fast-model"]
        assert load_counts == {"fast": 1, "deep": 1}
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_removed_session_model_preset_falls_back_and_clears_metadata(tmp_path) -> None:
    base = RecordingProvider("base-model")
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=base,
        workspace=tmp_path,
        model="base-model",
        context_window_tokens=16_000,
    )
    loop.schedule_background = lambda coro: coro.close()  # type: ignore[method-assign]
    try:
        session_key = "sdk:removed-preset"
        session = loop.sessions.get_or_create(session_key)
        session.metadata.update(SessionModelPreset("removed").metadata_update())
        loop.sessions.save(session)

        reply = await loop.process_direct("hello", session_key=session_key)

        assert reply is not None
        assert reply.content == "reply from base-model"
        assert base.calls == ["base-model"]
        loop.sessions.state.forget_transient(session_key)
        restored = loop.sessions.get_or_create(session_key)
        assert SessionModelPreset.from_metadata(restored.metadata).base_preset is None
    finally:
        await loop.aclose()


async def test_async_runtime_resolution_publishes_model_refresh_on_event_loop(
    tmp_path,
    monkeypatch,
) -> None:
    provider = RecordingProvider("base-model")
    loop = make_agent_loop(bus=MessageBus(), provider=provider, workspace=tmp_path, model="base-model")
    try:
        session = loop.sessions.get_or_create("sdk:runtime-refresh")
        refreshed = LLMRuntime.capture(provider, "updated-model", context_window_tokens=16_000)
        monkeypatch.setattr(loop.runtime_resolver, "admit", lambda: refreshed)
        published = asyncio.Event()
        events: list[RuntimeModelChanged] = []

        def on_changed(event: RuntimeModelChanged) -> None:
            events.append(event)
            published.set()

        unsubscribe = loop.bus.subscribe(on_changed, RuntimeModelChanged)
        try:
            assert await loop.runtime_for_session(session) is refreshed
            await asyncio.wait_for(published.wait(), timeout=1)
        finally:
            unsubscribe()
        assert events[0].model == "updated-model"
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_streamed_sdk_resolves_session_runtime_after_lock_admission(tmp_path) -> None:
    base = RecordingProvider("base-model")
    fast = RecordingProvider("fast-model")
    deep = RecordingProvider("deep-model")
    providers = {"fast": fast, "deep": deep}
    presets = {
        "fast": ModelPresetConfig(model="fast-model", context_window_tokens=16_000),
        "deep": ModelPresetConfig(model="deep-model", context_window_tokens=32_000),
    }

    def load_preset(name: str) -> ProviderSnapshot:
        preset = presets[name]
        return ProviderSnapshot(
            provider=providers[name],
            model=preset.model,
            context_window_tokens=preset.context_window_tokens,
            signature=(name, preset.model),
        )

    loop = make_agent_loop(
        bus=MessageBus(),
        provider=base,
        workspace=tmp_path,
        model="base-model",
        context_window_tokens=8_000,
        model_presets=presets,
        preset_snapshot_loader=load_preset,
    )
    loop.schedule_background = lambda coro: coro.close()  # type: ignore[method-assign]
    try:
        session_key = "sdk:queued"
        await loop.set_session_model_preset(session_key, "fast")

        lock = loop._session_locks.setdefault(session_key, asyncio.Lock())
        await lock.acquire()
        try:
            run = await Nanobot(loop).run_streamed("hello", session_key=session_key)
            await loop.set_session_model_preset(session_key, "deep")
        finally:
            lock.release()

        events = [event async for event in run.stream_events()]
        result = await run.wait()

        assert result.content == "reply from deep-model"
        assert fast.calls == []
        assert deep.calls == ["deep-model"]
        assert events[0].type == "run.started"
        assert events[0].metadata["model"] == "deep-model"
        assert events[0].metadata["model_preset"] == "deep"
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_sdk_custom_and_invalid_model_preset_metadata(tmp_path) -> None:
    base = RecordingProvider("base-model")
    loop = make_agent_loop(
        bus=MessageBus(),
        provider=base,
        workspace=tmp_path,
        model="base-model",
        context_window_tokens=16_000,
    )
    loop.schedule_background = lambda coro: coro.close()  # type: ignore[method-assign]
    bot = Nanobot(loop)
    try:
        for idx, custom_value in enumerate(("legacy-tag", 7)):
            base.calls.clear()
            ingested_key = f"sdk:custom-metadata-{idx}"
            restored_key = f"sdk:restored-metadata-{idx}"
            await bot.sessions.ingest(
                ingested_key,
                [],
                metadata={"model_preset": custom_value},
            )
            ingested_result = await bot.run("hello", session_key=ingested_key)
            exported = await bot.sessions.export(ingested_key)
            restored = await bot.sessions.restore(
                SessionSnapshot(
                    key=restored_key,
                    messages=[],
                    metadata={"model_preset": custom_value},
                )
            )
            restored_result = await bot.run("hello", session_key=restored.key)

            assert ingested_result.content == "reply from base-model"
            assert restored_result.content == "reply from base-model"
            assert base.calls == ["base-model", "base-model"]
            assert exported is not None
            assert exported.metadata["model_preset"] == custom_value
            assert restored.metadata["model_preset"] == custom_value

        for idx, invalid_value in enumerate(({"invalid": True}, "  ")):
            base.calls.clear()
            invalid_key = f"sdk:invalid-internal-metadata-{idx}"
            await bot.sessions.ingest(
                invalid_key,
                [],
                metadata={SESSION_LOCAL_PRESET_KEY: {"base_preset": invalid_value}},
            )
            with pytest.raises(ValueError, match="session model preset must be a non-empty string"):
                await bot.run("hello", session_key=invalid_key)
            assert base.calls == []
    finally:
        await bot.aclose()
