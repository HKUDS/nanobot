"""Gateway-local record of saved settings not yet adopted by their consumer."""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from hashlib import sha256
from typing import Any

from loguru import logger

from nanobot.config.schema import Config, ProviderConfig
from nanobot.webui.settings_contracts import SettingsRouteResult
from nanobot.webui.settings_runtime import runtime_config_payload

ApplyRuntimeFields = Callable[[Config, frozenset[str]], frozenset[str]]
ReloadImage = Callable[[], Awaitable[dict[str, Any]]]

IMAGE_PREFIX = "tools.image_generation."
JINA_READER = "tools.web.fetch.use_jina_reader"
# These policies are consulted on config load or at the next permission check.
READ_THROUGH = frozenset({"tools.ssrf_whitelist", "tools.webui_allow_remote_package_install"})


def tracked_values(config: Config) -> dict[str, object]:
    values: dict[str, object] = runtime_config_payload(config)
    values["agents.defaults.dream.model_override"] = config.agents.defaults.dream.model_override
    values[JINA_READER] = config.tools.web.fetch.use_jina_reader
    for key, value in config.tools.web.search.model_dump(mode="json").items():
        values["tools.web.search." + key] = sha256(value.encode()).digest() if key == "api_key" else value
    values["tools.webui_allow_local_service_access"] = config.tools.webui_allow_local_service_access
    image = config.tools.image_generation
    for key, value in image.model_dump(mode="json").items():
        values[IMAGE_PREFIX + key] = value
    provider: object = getattr(config.providers, image.provider, None) if image.enabled else None
    # A change that *removes* an image-capable connection must also retire the old tool.
    values[IMAGE_PREFIX + "connection"] = sha256(provider.model_dump_json().encode()).digest() if isinstance(provider, ProviderConfig) else None
    return values


def _image_fields(values: dict[str, object]) -> dict[str, object]:
    return {key: value for key, value in values.items() if key.startswith(IMAGE_PREFIX)}


class SettingsApplyState:
    """Coordinate WebUI saves against the running gateway, independently of the form used."""

    def __init__(self, initial: Config | None = None, *apply_fields: ApplyRuntimeFields) -> None:
        self._active = tracked_values(initial) if initial is not None else None
        self._apply_fields = apply_fields
        self._lock = asyncio.Lock()
        self._pending: dict[str, object] = {}
        self._components: set[str] = set()

    async def save(
        self, load: Callable[[], Config], mutation: Callable[[], Awaitable[SettingsRouteResult]],
        reload_image: ReloadImage, *, retry_image: bool,
    ) -> SettingsRouteResult:
        # Keep the write and consumer acknowledgement ordered across WebUI clients.
        async with self._lock:
            if self._active is None:
                self._active = tracked_values(await asyncio.to_thread(load))
            result = await mutation()
            if result.error is not None:
                return result
            ack = await self._refresh(load, reload_image, retry_image=retry_image)
            if ack is not None and result.payload is not None:
                result.payload["hot_reload"] = {"ok": bool(ack.get("ok")), "message": ack.get("message")}
            return result

    async def file_changed(self, load: Callable[[], Config], reload_image: ReloadImage) -> None:
        async with self._lock:
            await self._refresh(load, reload_image)

    async def _refresh(
        self, load: Callable[[], Config], reload_image: ReloadImage, *, retry_image: bool = False,
    ) -> dict[str, Any] | None:
        config = await asyncio.to_thread(load)
        assert self._active is not None
        pending = {key: value for key, value in tracked_values(config).items() if self._active[key] != value}
        image = _image_fields(pending)
        paths = frozenset(pending).difference(image, READ_THROUGH)
        applied = set(READ_THROUGH)
        if paths:
            for apply in self._apply_fields:
                try:
                    applied.update(apply(config, paths))
                except Exception:
                    logger.exception("Settings saved but runtime apply failed")
        ack = None
        # A watcher must not repeat a failed image save; an explicit image save may retry it.
        if image != _image_fields(self._pending) or (retry_image and image):
            ack = await reload_image()
            if ack.get("ok") and not ack.get("requires_restart"):
                applied.update(image)
        for key in applied.intersection(pending):
            self._active[key] = pending.pop(key)
        self._pending = pending
        return ack

    def component(self, name: str, *, pending: bool) -> None:
        if pending:
            self._components.add(name)
        else:
            self._components.discard(name)

    def reasons(self) -> list[str]:
        return sorted(self._components.union(self._pending))


def restart_section(reason: str) -> str:
    if reason.startswith(IMAGE_PREFIX):
        return "image"
    return "browser" if reason == JINA_READER or reason.startswith("tools.web.search.") else "runtime"
