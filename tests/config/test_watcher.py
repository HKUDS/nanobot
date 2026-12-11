import asyncio
from contextlib import suppress
from pathlib import Path

import pytest
from watchfiles import Change

import nanobot.config.watcher as config_watcher


@pytest.mark.asyncio
async def test_watch_config_file_filters_directory_events(
    tmp_path: Path,
    monkeypatch,
) -> None:
    config_path = tmp_path / "config.json"
    other_path = tmp_path / "other.json"
    seen: dict[str, object] = {}

    async def fake_awatch(*paths, **kwargs):
        seen["paths"] = paths
        seen["recursive"] = kwargs["recursive"]
        watch_filter = kwargs["watch_filter"]
        assert watch_filter(Change.modified, str(config_path)) is True
        assert watch_filter(Change.added, str(config_path)) is True
        assert watch_filter(Change.deleted, str(config_path)) is False
        assert watch_filter(Change.modified, str(other_path)) is False
        yield {(Change.modified, str(config_path))}

    monkeypatch.setattr(config_watcher, "awatch", fake_awatch)
    changes: list[None] = []

    await config_watcher.watch_config_file(config_path, lambda: changes.append(None))

    assert seen == {"paths": (tmp_path,), "recursive": False}
    assert changes == [None]


@pytest.mark.asyncio
async def test_watch_config_file_observes_atomic_replace(tmp_path: Path) -> None:
    config_path = tmp_path / "config.json"
    config_path.write_text("{}", encoding="utf-8")
    changed = asyncio.Event()
    task = asyncio.create_task(
        config_watcher.watch_config_file(config_path, changed.set)
    )

    try:
        for attempt in range(10):
            replacement = tmp_path / "config.tmp"
            replacement.write_text(f'{{"attempt": {attempt}}}', encoding="utf-8")
            replacement.replace(config_path)
            try:
                await asyncio.wait_for(changed.wait(), timeout=0.2)
                break
            except TimeoutError:
                continue
        assert changed.is_set()
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_transient_config_unlink_preserves_overrides_and_ssrf_whitelist(
    tmp_path: Path,
) -> None:
    from functools import partial
    from unittest.mock import AsyncMock, MagicMock

    import nanobot.security.network as security_network
    from nanobot.cli.gateway_runtime import _reload_gateway_config_file
    from nanobot.config.live_settings import SettingsStore
    from nanobot.config.loader import load_config, load_existing_config, save_config
    from nanobot.config.schema import Config
    from nanobot.webui.settings_apply import SettingsApplyState

    config_path = tmp_path / "config.json"
    initial = Config()
    initial.tools.ssrf_whitelist = ["10.0.0.0/8"]
    initial.agents.defaults.max_tool_iterations = 30
    save_config(initial, config_path)

    previous_allowed = list(security_network._allowed_networks)
    try:
        loaded = load_config(config_path)
        store = SettingsStore.from_defaults(loaded.agents.defaults)
        apply_state = SettingsApplyState(loaded, store.apply_config)
        # Apply an in-memory runtime-only override.
        store.update(max_tool_iterations=99)
        assert store.current.max_tool_iterations == 99
        assert any(str(net) == "10.0.0.0/8" for net in security_network._allowed_networks)

        reload_image = AsyncMock(return_value={"ok": True, "requires_restart": False})
        invalidate = MagicMock()
        load_existing = partial(load_existing_config, config_path)

        # Simulate an editor unlinking config.json before writing the replacement.
        config_path.unlink()
        applied = await _reload_gateway_config_file(
            load_existing=load_existing,
            apply_state=apply_state,
            reload_image=reload_image,
            invalidate_runtime_config=invalidate,
        )
        assert applied is False
        assert store.current.max_tool_iterations == 99
        assert any(str(net) == "10.0.0.0/8" for net in security_network._allowed_networks)
        invalidate.assert_not_called()

        # Recreate config.json with an unrelated change; the runtime override must survive.
        updated = initial.model_copy(deep=True)
        updated.tools.exec.timeout = 120
        save_config(updated, config_path)
        applied_after = await _reload_gateway_config_file(
            load_existing=load_existing,
            apply_state=apply_state,
            reload_image=reload_image,
            invalidate_runtime_config=invalidate,
        )
        assert applied_after is True
        assert store.current.max_tool_iterations == 99
        assert any(str(net) == "10.0.0.0/8" for net in security_network._allowed_networks)
        invalidate.assert_called_once_with()
    finally:
        security_network._allowed_networks = previous_allowed
