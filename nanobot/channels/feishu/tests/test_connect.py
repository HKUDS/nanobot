from __future__ import annotations

import asyncio
import threading
from typing import Any

import pytest

from nanobot.channels.feishu import runtime as feishu
from nanobot.channels.feishu.connect import FeishuConnectStore


@pytest.mark.asyncio
@pytest.mark.parametrize("shutdown", [False, True])
async def test_feishu_cancel_wins_over_inflight_confirmation(
    monkeypatch: pytest.MonkeyPatch,
    shutdown: bool,
) -> None:
    poll_started = threading.Event()
    release_poll = threading.Event()
    saved_results: list[dict[str, Any]] = []

    monkeypatch.setattr(feishu, "_init_registration", lambda _domain: None)
    monkeypatch.setattr(
        feishu,
        "_begin_registration",
        lambda _domain: {
            "device_code": "device-cancel",
            "qr_url": "https://qr.example/cancel",
            "expire_in": 600,
            "interval": 2,
        },
    )

    def fake_poll_registration_once(**_kwargs: Any) -> dict[str, str]:
        poll_started.set()
        assert release_poll.wait(timeout=5)
        return {
            "status": "succeeded",
            "domain": "feishu",
            "app_id": "late-app",
            "app_secret": "late-secret",
        }

    def fake_save_registration_result(
        result: dict[str, Any],
        **_kwargs: Any,
    ) -> str:
        saved_results.append(result)
        return "default"

    monkeypatch.setattr(feishu, "poll_registration_once", fake_poll_registration_once)
    monkeypatch.setattr(feishu, "save_registration_result", fake_save_registration_result)

    store = FeishuConnectStore()
    started = await store.handle("start", {})
    assert store.has_pending_work is True
    query = {"session_id": [started["session_id"]]}
    poll_task = asyncio.create_task(store.handle("poll", query))
    assert await asyncio.to_thread(poll_started.wait, 5)

    if shutdown:
        await store.close()
    else:
        cancelled = await store.handle("cancel", query)
        assert cancelled["status"] == "cancelled"
    release_poll.set()
    completed = await poll_task

    assert store.has_pending_work is False
    assert completed["status"] == "cancelled"
    assert saved_results == []


@pytest.mark.asyncio
async def test_feishu_cancel_does_not_interleave_with_registration_save(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    save_started = threading.Event()
    release_save = threading.Event()

    monkeypatch.setattr(feishu, "_init_registration", lambda _domain: None)
    monkeypatch.setattr(
        feishu,
        "_begin_registration",
        lambda _domain: {
            "device_code": "device-lock",
            "qr_url": "https://qr.example/lock",
            "expire_in": 600,
            "interval": 2,
        },
    )
    monkeypatch.setattr(
        feishu,
        "poll_registration_once",
        lambda **_kwargs: {
            "status": "succeeded",
            "domain": "feishu",
            "app_id": "saved-app",
            "app_secret": "saved-secret",
        },
    )

    def fake_save_registration_result(
        _result: dict[str, Any],
        **_kwargs: Any,
    ) -> str:
        save_started.set()
        assert release_save.wait(timeout=5)
        return "default"

    monkeypatch.setattr(feishu, "save_registration_result", fake_save_registration_result)

    store = FeishuConnectStore()
    started = await store.handle("start", {})
    query = {"session_id": [started["session_id"]]}
    poll_task = asyncio.create_task(store.handle("poll", query))
    assert await asyncio.to_thread(save_started.wait, 5)

    cancel_task = asyncio.create_task(store.handle("cancel", query))
    await asyncio.sleep(0)
    assert not cancel_task.done()

    release_save.set()
    completed = await poll_task
    cancelled = await cancel_task

    assert completed["status"] == "succeeded"
    assert cancelled["status"] == "cancelled"


@pytest.mark.asyncio
async def test_feishu_remove_assistant_updates_config_and_clears_pairing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from nanobot import pairing
    from nanobot.channels.feishu.config import feishu_default_config
    from nanobot.channels.feishu.instances import remove_feishu_instance
    from nanobot.config import loader as config_loader

    defaults = feishu_default_config()
    two_instances = {
        "instances": [
            {"id": "default", "name": "First", "enabled": True, "appId": "cli_1", "appSecret": "sec_1"},
            {"id": "support", "name": "Support", "enabled": False, "appId": "cli_2", "appSecret": "sec_2"},
        ],
    }
    after_second = remove_feishu_instance(two_instances, defaults, "support")
    assert [item["id"] for item in after_second["instances"]] == ["default"]

    after_last = remove_feishu_instance(after_second, defaults, "default")
    assert len(after_last["instances"]) == 1
    assert after_last["instances"][0]["id"] == "default"
    assert after_last["instances"][0]["enabled"] is False
    assert after_last["instances"][0]["appId"] == ""

    with pytest.raises(ValueError, match="unknown Feishu instance id"):
        remove_feishu_instance(two_instances, defaults, "missing")

    fake_config = SimpleNamespace(channels=SimpleNamespace(feishu=two_instances))
    saved_configs: list[Any] = []
    cleared_channels: list[str] = []
    monkeypatch.setattr(config_loader, "load_config", lambda: fake_config)
    monkeypatch.setattr(config_loader, "save_config", lambda cfg: saved_configs.append(cfg.channels.feishu))
    monkeypatch.setattr(pairing, "clear_channel", lambda ch: cleared_channels.append(ch))

    store = FeishuConnectStore()
    removed = await store.handle("start", {"operation": ["remove"], "instance_id": ["support"]})
    assert removed["status"] == "removed"
    assert removed["instance_id"] == "support"
    assert [item["id"] for item in saved_configs[-1]["instances"]] == ["default"]
    assert cleared_channels == ["feishu.support"]
