from dataclasses import FrozenInstanceError
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.agent.model_presets import UnknownModelPresetError
from nanobot.agent.model_runtime import ModelRuntimeResolver
from nanobot.config.schema import ModelPresetConfig
from nanobot.providers.base import GenerationSettings
from nanobot.providers.factory import ProviderSnapshot
from nanobot.utils.llm_runtime import LLMRuntime, runtime_from_provider_snapshot


def _provider(
    *,
    temperature: float = 0.1,
    max_tokens: int = 1024,
    reasoning_effort: str | None = None,
) -> MagicMock:
    provider = MagicMock()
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
    # Captures generation settings immutably
    provider = _provider(temperature=0.2, max_tokens=2048, reasoning_effort="low")
    runtime = _runtime(provider)
    provider.generation = GenerationSettings(temperature=0.9, max_tokens=99)

    assert runtime.generation == GenerationSettings(0.2, 2048, "low")
    with pytest.raises(FrozenInstanceError):
        runtime.model = "changed"  # type: ignore[misc]

    # Canonical provider snapshot -> runtime conversion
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

    # Model override derives without mutating default runtime
    initial = _runtime()
    resolver = ModelRuntimeResolver(initial)
    override = resolver.resolve_override(model="override-model", model_preset=None)
    assert override is not None
    assert override.model == "override-model"
    assert override.provider is initial.provider
    assert override.generation is initial.generation
    assert resolver.runtime is initial

    # select_model / select_context_window mutates only resolver's default selection
    selected_model = resolver.select_model("next-model")
    selected_window = resolver.select_context_window(65_536)
    assert selected_model.model == "next-model"
    assert selected_window.model == "next-model"
    assert selected_window.context_window_tokens == 65_536
    assert resolver.runtime is selected_window
    assert resolver.model_preset is None
    assert initial.model == "base-model"
    assert initial.context_window_tokens == 10_000


def test_resolver_preset_resolution_caching_catalog_and_readonly() -> None:
    # Resolves preset without mutating selected runtime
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

    # Reuses cached preset until invalidated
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

    # Refreshes preset catalog after invalidation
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

    # Exposed model_presets mapping and entries are isolated from mutation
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

    # Case-insensitive selection preserves canonical preset name
    ci_resolver = ModelRuntimeResolver(
        _runtime(),
        model_presets={"Deep Research": ModelPresetConfig(model="deep-model")},
    )
    selected = ci_resolver.select_preset("deep research")
    assert selected.model == "deep-model"
    assert selected.model_preset == "Deep Research"


def test_resolver_refresh_and_active_preset_transitions() -> None:
    # Refresh preserves unchanged active preset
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

    # Refresh clears active preset when new default matches snapshot signature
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

    # Selected preset generation does not fall back to mutated provider defaults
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
    # Default turn admission picks up updated provider generation settings
    provider = _provider(temperature=0.2, max_tokens=2048)
    gen_resolver = ModelRuntimeResolver(_runtime(provider))
    admitted = gen_resolver.current()
    provider.generation = GenerationSettings(temperature=0.8, max_tokens=512)
    refreshed = gen_resolver.admit()
    assert admitted.generation == GenerationSettings(0.2, 2048, None)
    assert refreshed.generation == GenerationSettings(0.8, 512, None)

    # Admission reloads provider snapshot only after invalidation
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

    # current(refresh=True) forces config reload immediately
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


@pytest.mark.asyncio
async def test_resolver_refresh_tracks_discarded_default_provider_for_aclose() -> None:
    # 1. Retained active preset closes the discarded default provider on aclose().
    initial_provider = _provider()
    initial_provider.aclose = AsyncMock()
    default_provider = _provider()
    default_provider.aclose = AsyncMock()
    preset_provider = _provider()
    preset_provider.aclose = AsyncMock()

    resolver = ModelRuntimeResolver(
        _runtime(initial_provider),
        model_presets={"fast": ModelPresetConfig(model="fast-model")},
        provider_snapshot_loader=lambda: ProviderSnapshot(
            provider=default_provider,
            model="base-model",
            context_window_tokens=10_000,
            signature=("base-model", "auto", "reloaded"),
        ),
        preset_snapshot_loader=lambda _name: ProviderSnapshot(
            provider=preset_provider,
            model="fast-model",
            context_window_tokens=20_000,
            signature=("fast-model", "auto"),
        ),
    )
    resolver.select_preset("fast")
    assert resolver.refresh() is None
    await resolver.aclose()

    initial_provider.aclose.assert_awaited_once()
    preset_provider.aclose.assert_awaited_once()
    default_provider.aclose.assert_awaited_once()

    # 2. Failed resolve_preset() during refresh (removed preset) still closes the loaded default provider.
    initial_provider2 = _provider()
    initial_provider2.aclose = AsyncMock()
    default_provider2 = _provider()
    default_provider2.aclose = AsyncMock()
    preset_provider2 = _provider()
    preset_provider2.aclose = AsyncMock()
    catalog: dict[str, ModelPresetConfig] = {"fast": ModelPresetConfig(model="fast-model")}

    resolver2 = ModelRuntimeResolver(
        _runtime(initial_provider2),
        model_presets=catalog,
        preset_catalog_loader=lambda: catalog,
        provider_snapshot_loader=lambda: ProviderSnapshot(
            provider=default_provider2,
            model="base-model",
            context_window_tokens=10_000,
            signature=("base-model", "auto", "reloaded"),
        ),
        preset_snapshot_loader=lambda _name: ProviderSnapshot(
            provider=preset_provider2,
            model="fast-model",
            context_window_tokens=20_000,
            signature=("fast-model", "auto"),
        ),
    )
    resolver2.select_preset("fast")
    del catalog["fast"]
    resolver2.invalidate()
    with pytest.raises(UnknownModelPresetError):
        resolver2.refresh()
    await resolver2.aclose()

    initial_provider2.aclose.assert_awaited_once()
    preset_provider2.aclose.assert_awaited_once()
    default_provider2.aclose.assert_awaited_once()
