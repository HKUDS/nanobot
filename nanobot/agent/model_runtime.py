from __future__ import annotations

import asyncio
import math
from collections.abc import Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass, replace
from types import MappingProxyType
from typing import cast

from nanobot.agent import model_presets as preset_helpers
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.base import LLMProvider
from nanobot.providers.factory import (
    ProviderSnapshot,
    build_isolated_provider_snapshot,
    build_provider_snapshot,
    provider_override_declarations,
    provider_signature,
    validate_provider_setup,
)
from nanobot.providers.request_overrides import isolate_request_overrides
from nanobot.utils.llm_runtime import LLMRuntime, runtime_from_provider_snapshot


def _override_key(value: object, active: set[int] | None = None) -> tuple[object, ...] | None:
    if value is None or type(value) in (str, bool, int):
        return (type(value), value)
    if type(value) is float:
        return (float, value) if math.isfinite(value) else None
    if type(value) not in (tuple, list, dict):
        return None
    active = active if active is not None else set()
    identity = id(value)
    if identity in active:
        return None
    active.add(identity)
    try:
        if isinstance(value, dict):
            mapping = cast(dict[object, object], value)
            if any(type(key) is not str for key in mapping):
                return None
            items: list[object] = []
            for name, item in mapping.items():
                key = _override_key(item, active)
                if key is None:
                    return None
                items.append((name, key))
            return (dict, tuple(items))
        items = []
        for item in cast(tuple[object, ...] | list[object], value):
            key = _override_key(item, active)
            if key is None:
                return None
            items.append(key)
        return (type(value), tuple(items))
    finally:
        active.remove(identity)


@dataclass(frozen=True, slots=True, repr=False)
class _RecentOverride:
    key: tuple[object, ...]
    runtime: LLMRuntime

    def borrow(self) -> LLMRuntime:
        return replace(self.runtime, snapshot_signature=deepcopy(self.runtime.snapshot_signature))


class ModelRuntimeResolver:
    """Own model selection and resolve it to immutable execution values.

    The resolver is deliberately independent of ``AgentLoop``.  Command, SDK,
    and tool admission layers can depend on this public service without reading
    or mutating private loop state.
    """

    def __init__(
        self,
        initial_runtime: LLMRuntime,
        *,
        model_presets: Mapping[str, ModelPresetConfig] | None = None,
        preset_catalog_loader: preset_helpers.PresetCatalogLoader | None = None,
        configured_default_preset: str | None = None,
        provider_snapshot_loader: Callable[[], ProviderSnapshot] | None = None,
        preset_snapshot_loader: preset_helpers.PresetSnapshotLoader | None = None,
    ) -> None:
        self._runtime = initial_runtime
        self._providers: set[LLMProvider] = {initial_runtime.provider}
        self._model_presets = dict(model_presets or {})
        self._preset_catalog_loader = preset_catalog_loader
        self._preset_catalog_refresh_required = False
        self._provider_snapshot_loader = provider_snapshot_loader
        self._preset_snapshot_loader = preset_snapshot_loader
        self._refresh_required = False
        self._resolved_presets: dict[str, LLMRuntime] = {}
        self._recent_override: _RecentOverride | None = None
        self._tracks_provider_generation = initial_runtime.model_preset is None
        self._default_selection_signature = preset_helpers.default_selection_signature(
            initial_runtime.snapshot_signature,
            configured_default_preset,
        )

    @classmethod
    def from_config(
        cls, config: Config, *, provider: LLMProvider | ProviderSnapshot | None = None,
        provider_snapshot_loader: Callable[..., ProviderSnapshot] | None = None,
        preset_catalog_loader: preset_helpers.PresetCatalogLoader | None = None,
    ) -> ModelRuntimeResolver:
        from nanobot.providers.factory import make_provider

        if isinstance(provider, ProviderSnapshot):
            selected = provider
            backend = provider.provider
            signature = provider.signature
        else:
            selected = config.resolve_preset()
            backend = provider if provider is not None else make_provider(config)
            # Only a backend we built from this config is identified by it.
            signature = provider_signature(config, preset=selected) if provider is None else None
        return cls.from_provider(
            backend, model=selected.model, context_window_tokens=selected.context_window_tokens,
            provider_signature=signature, model_presets=preset_helpers.configured_model_presets(config),
            model_preset=config.agents.defaults.model_preset, preset_catalog_loader=preset_catalog_loader,
            provider_snapshot_loader=provider_snapshot_loader,
            preset_snapshot_loader=preset_helpers.make_preset_snapshot_loader(config, provider_snapshot_loader),
        )

    @classmethod
    def from_provider(
        cls, provider: LLMProvider, *, model: str | None = None, context_window_tokens: int,
        provider_signature: tuple[object, ...] | None = None,
        model_presets: Mapping[str, ModelPresetConfig] | None = None,
        model_preset: str | None = None,
        preset_catalog_loader: preset_helpers.PresetCatalogLoader | None = None,
        provider_snapshot_loader: Callable[[], ProviderSnapshot] | None = None,
        preset_snapshot_loader: preset_helpers.PresetSnapshotLoader | None = None,
    ) -> ModelRuntimeResolver:
        initial = LLMRuntime.capture(
            provider, model or provider.get_default_model(), context_window_tokens=context_window_tokens,
            snapshot_signature=provider_signature,
        )
        resolver = cls(
            initial, model_presets=model_presets, configured_default_preset=model_preset,
            preset_catalog_loader=preset_catalog_loader, provider_snapshot_loader=provider_snapshot_loader,
            preset_snapshot_loader=preset_snapshot_loader,
        )
        if model_preset:
            resolver.select_preset(model_preset)
        return resolver

    @property
    def runtime(self) -> LLMRuntime:
        """Return the current immutable default without refreshing configuration."""
        return self._runtime

    @property
    def model_presets(self) -> Mapping[str, ModelPresetConfig]:
        self._refresh_preset_catalog()
        return MappingProxyType({
            name: preset.model_copy(deep=True)
            for name, preset in self._model_presets.items()
        })

    @property
    def model_preset(self) -> str | None:
        return self._runtime.model_preset

    @property
    def provider_signature(self) -> tuple[object, ...] | None:
        return self._runtime.snapshot_signature

    def current(self, *, refresh: bool = False) -> LLMRuntime:
        """Return the selected runtime, optionally refreshing the default source."""
        if refresh:
            self.refresh()
            self._refresh_provider_generation()
        return self._runtime

    def admit(self) -> LLMRuntime:
        """Resolve the immutable runtime for the next turn admission."""
        if self._refresh_required:
            self.refresh()
        self._refresh_provider_generation()
        return self._runtime

    def invalidate(self) -> None:
        """Refresh configured runtime state on the next admission."""
        self._refresh_required = True
        self._preset_catalog_refresh_required = True
        self._resolved_presets.clear()
        self._recent_override = None

    def _refresh_preset_catalog(self) -> None:
        if not self._preset_catalog_refresh_required:
            return
        if self._preset_catalog_loader is not None:
            self._model_presets = dict(self._preset_catalog_loader())
        self._preset_catalog_refresh_required = False

    def resolve_snapshot(
        self,
        snapshot: ProviderSnapshot,
    ) -> LLMRuntime:
        """Resolve a factory snapshot without changing the selected default."""
        self._providers.add(snapshot.provider)
        return runtime_from_provider_snapshot(snapshot)

    async def aclose(self) -> None:
        """Close all admitted providers, including runtimes replaced by configuration reloads."""
        self._recent_override = None
        providers, self._providers = self._providers, set()
        results = await asyncio.gather(*(provider.aclose() for provider in providers), return_exceptions=True)
        errors = [result for result in results if isinstance(result, BaseException)]
        if errors:
            raise BaseExceptionGroup("failed to close model providers", errors)

    def adopt_snapshot(
        self,
        snapshot: ProviderSnapshot,
    ) -> LLMRuntime:
        """Select a snapshot as the default for future turns."""
        self._recent_override = None
        runtime = self.resolve_snapshot(snapshot)
        self._runtime = runtime
        self._tracks_provider_generation = runtime.model_preset is None
        self._default_selection_signature = preset_helpers.default_selection_signature(
            runtime.snapshot_signature,
            runtime.model_preset,
        )
        return runtime

    def resolve_preset(self, name: str | None) -> LLMRuntime:
        """Resolve a named preset without changing the selected default."""
        self._refresh_preset_catalog()
        normalized = preset_helpers.normalize_preset_name(name, self._model_presets)
        cached = self._resolved_presets.get(normalized)
        if cached is not None:
            return cached
        snapshot = preset_helpers.build_runtime_preset_snapshot(
            name=normalized,
            presets=self._model_presets,
            provider=self._runtime.provider,
            loader=self._preset_snapshot_loader,
        )
        runtime = self.resolve_snapshot(snapshot)
        self._resolved_presets[normalized] = runtime
        return runtime

    def select_preset(self, name: str | None) -> LLMRuntime:
        """Select a named preset as the default for future turns."""
        runtime = self.resolve_preset(name)
        self._runtime = runtime
        self._tracks_provider_generation = False
        return runtime

    def select_model(self, model: str) -> LLMRuntime:
        """Change the default model without reconstructing downstream consumers."""
        if not isinstance(cast(object, model), str) or not model.strip():
            raise ValueError("model must be a non-empty string")
        self._runtime = replace(
            self._runtime,
            model=model.strip(),
            model_preset=None,
        )
        return self._runtime

    def select_context_window(self, context_window_tokens: int) -> LLMRuntime:
        """Change the default context limit for future admissions."""
        raw_context_window = cast(object, context_window_tokens)
        if not isinstance(raw_context_window, int) or isinstance(
            raw_context_window,
            bool,
        ):
            raise TypeError("context_window_tokens must be an integer")
        self._runtime = replace(
            self._runtime,
            context_window_tokens=context_window_tokens,
        )
        return self._runtime

    def _refresh_provider_generation(self) -> LLMRuntime | None:
        if not self._tracks_provider_generation:
            return None
        runtime = self._runtime
        captured = LLMRuntime.capture(
            runtime.provider,
            runtime.model,
            context_window_tokens=runtime.context_window_tokens,
            model_preset=runtime.model_preset,
            snapshot_signature=runtime.snapshot_signature,
        )
        if captured.generation == runtime.generation:
            return None
        self._runtime = replace(runtime, generation=captured.generation)
        return self._runtime

    def refresh(self) -> LLMRuntime | None:
        """Refresh configured defaults and return the replacement when changed."""
        self._recent_override = None
        if self._provider_snapshot_loader is None:
            self._refresh_required = False
            return None

        self._resolved_presets.clear()
        snapshot = self._provider_snapshot_loader()
        default_selection = preset_helpers.default_selection_signature(
            snapshot.signature,
            snapshot.model_preset,
        )
        active_preset = self._runtime.model_preset
        if active_preset and self._default_selection_signature in (None, default_selection):
            runtime = self.resolve_preset(active_preset)
        else:
            runtime = self.resolve_snapshot(snapshot)

        unchanged = (
            runtime.snapshot_signature == self._runtime.snapshot_signature
            and runtime.model_preset == self._runtime.model_preset
        )
        self._refresh_required = False
        if unchanged:
            self._default_selection_signature = default_selection
            return None
        (
            self._runtime,
            self._tracks_provider_generation,
            self._default_selection_signature,
        ) = (
            runtime,
            runtime.model_preset is None,
            default_selection,
        )
        return runtime

    def resolve_override(
        self,
        *,
        model: str | None,
        model_preset: str | None,
        config: Config | None = None,
    ) -> LLMRuntime | None:
        """Resolve an SDK-style per-run override without mutating the default."""
        if model is not None and model_preset is not None:
            raise ValueError("model and model_preset are mutually exclusive")
        if model_preset is not None:
            return self.resolve_preset(model_preset)
        if model is None:
            return None
        if config is None:
            return LLMRuntime(
                provider=self._runtime.provider,
                model=model,
                generation=self._runtime.generation,
                context_window_tokens=self._runtime.context_window_tokens,
                snapshot_signature=("model_override", model),
            )

        base = config.resolve_preset(self.model_preset)
        preset = base.model_copy(update={"model": model, "provider": "auto"})
        preset = isolate_request_overrides(
            preset, previous_provider=config.get_provider_name(preset=base),
            provider=config.get_provider_name(preset=preset),
        )
        declarations = provider_override_declarations(config, preset=preset)
        key = _override_key((provider_signature(config, preset=preset), declarations))
        if key is None:
            return self.resolve_snapshot(build_provider_snapshot(config, preset=preset))
        if self._recent_override is not None and self._recent_override.key == key:
            # Equivalent wire settings can still contain an unsupported preset override.
            validate_provider_setup(config, preset=preset)
            return self._recent_override.borrow()

        snapshot = build_isolated_provider_snapshot(config, preset=preset)
        runtime = self.resolve_snapshot(snapshot)
        key = _override_key((snapshot.signature, declarations))
        if key is None:
            return runtime
        # Replacing lookup eligibility must not close providers still used by active turns.
        self._recent_override = _RecentOverride(key, runtime)
        return self._recent_override.borrow()
