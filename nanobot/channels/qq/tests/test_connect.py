from __future__ import annotations

import asyncio
import base64
import json
import threading
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from nanobot.channels.qq import connect
from nanobot.channels.qq.connect import QQConnectStore, _decrypt_secret
from nanobot.config.loader import save_config
from nanobot.config.schema import Config


def _encrypt(secret: str, key: str) -> str:
    iv = b"\x01" * 12
    raw = iv + AESGCM(base64.b64decode(key)).encrypt(iv, secret.encode(), None)
    return base64.b64encode(raw).decode()


def _init_config(case_dir: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    case_dir.mkdir(parents=True, exist_ok=True)
    config_path = case_dir / "config.json"
    save_config(Config.model_validate({"channels": {"qq": {"allowFrom": ["42"]}}}), config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    monkeypatch.setattr(connect, "POLL_INTERVAL_MS", 0)
    return config_path


@pytest.fixture(autouse=True)
def _isolated_config(tmp_path, monkeypatch: pytest.MonkeyPatch):
    return _init_config(tmp_path / "default", monkeypatch)


@pytest.mark.asyncio
async def test_qq_connect_store_lifecycle_recovery_and_decrypt(
    monkeypatch: pytest.MonkeyPatch, _isolated_config: Path,
):
    # 1. Start, poll, persist scanned credentials, then report expired on re-poll
    with monkeypatch.context() as mp:
        async def fake_create() -> tuple[str, str]:
            return "task-1", base64.b64encode(b"k" * 32).decode()

        async def fake_poll(task_id: str) -> dict[str, Any]:
            assert task_id == "task-1"
            key = base64.b64encode(b"k" * 32).decode()
            return {"status": 2, "bot_appid": "1024", "bot_encrypt_secret": _encrypt("s3cret", key)}

        mp.setattr(connect, "create_bind_task", fake_create)
        mp.setattr(connect, "poll_bind_task", fake_poll)
        store = QQConnectStore()

        started = await store.start()
        assert started["status"] == "pending"
        assert started["retrying"] is False
        assert started["qr_url"].endswith("task_id=task-1&_wv=2")
        assert store.has_pending_work

        polled = await store.poll(started["session_id"])
        assert polled["status"] == "succeeded"
        assert not store.has_pending_work
        assert polled["retrying"] is False
        assert await store.poll(started["session_id"]) == {
            "session_id": started["session_id"],
            "status": "expired",
            "message": "This QQ login has expired. Start again.",
            "retrying": False,
        }

        saved = json.loads(_isolated_config.read_text(encoding="utf-8"))
        qq = saved["channels"]["qq"]
        assert qq["appId"] == "1024"
        assert qq["secret"] == "s3cret"
        assert qq["allowFrom"] == ["42"]

    # 2. Clears retrying flag after transient portal error recovers, then cancels cleanly
    with monkeypatch.context() as mp:
        async def fake_create_2() -> tuple[str, str]:
            return "task-2", base64.b64encode(b"k" * 32).decode()

        poll_count = 0

        async def fake_poll_2(task_id: str) -> dict[str, Any]:
            nonlocal poll_count
            assert task_id == "task-2"
            poll_count += 1
            if poll_count == 1:
                raise RuntimeError("portal hiccup")
            return {"status": 0}

        mp.setattr(connect, "create_bind_task", fake_create_2)
        mp.setattr(connect, "poll_bind_task", fake_poll_2)
        store = QQConnectStore()

        started = await store.start()
        assert started["retrying"] is False

        retrying = await store.poll(started["session_id"])
        assert retrying["status"] == "pending"
        assert retrying["retrying"] is True
        assert retrying["qr_url"] == started["qr_url"]

        waiting = await store.poll(started["session_id"])
        assert waiting["status"] == "pending"
        assert waiting["retrying"] is False
        assert waiting["qr_url"] == started["qr_url"]

        cancelled = await store.cancel(started["session_id"])
        assert cancelled["status"] == "cancelled"
        assert cancelled["retrying"] is False

    # 3. Closing store during start() does not leave a pending session
    with monkeypatch.context() as mp:
        creating = asyncio.Event()
        release = asyncio.Event()

        async def fake_create_slow() -> tuple[str, str]:
            creating.set()
            await release.wait()
            return "late-task", base64.b64encode(b"k" * 32).decode()

        mp.setattr(connect, "create_bind_task", fake_create_slow)
        store = QQConnectStore()
        start = asyncio.create_task(store.start())
        try:
            await asyncio.wait_for(creating.wait(), timeout=5)
            await store.close()
        finally:
            release.set()
        with pytest.raises(connect.ChannelConnectError, match="closed"):
            await start
        assert not store.has_pending_work

    # 4. Decrypt rejects wrong key
    key = base64.b64encode(b"k" * 32).decode()
    encrypted = _encrypt("s3cret", key)
    with pytest.raises(Exception):
        _decrypt_secret(encrypted, base64.b64encode(b"x" * 32).decode())


@pytest.mark.asyncio
async def test_qq_connect_session_termination_and_writer_drain(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
):
    from nanobot.runtime_admission import RuntimeAdmission, RuntimeBusyError

    key = base64.b64encode(b"k" * 32).decode()

    # 1. Late portal result cannot save after cancel / close / expire
    for stop in ("cancel", "close", "expire"):
        with monkeypatch.context() as mp:
            config_path = _init_config(tmp_path / f"late_{stop}", mp)
            polling = asyncio.Event()
            release = asyncio.Event()

            async def fake_poll(_task_id: str, _p=polling, _r=release) -> dict[str, Any]:
                _p.set()
                await _r.wait()
                return {"status": 2, "bot_appid": "1024", "bot_encrypt_secret": _encrypt("new", key)}

            mp.setattr(connect, "poll_bind_task", fake_poll)
            store = QQConnectStore()
            session = store._new_session("task", key)
            before = config_path.read_bytes()
            poll = asyncio.create_task(store.poll(session.id))
            try:
                await asyncio.wait_for(polling.wait(), timeout=5)
                if stop == "cancel":
                    await store.cancel(session.id)
                elif stop == "close":
                    await store.close()
                else:
                    session.deadline = 0
                assert not store.has_pending_work, stop
            finally:
                release.set()
            assert (await poll)["status"] == "expired", stop
            assert config_path.read_bytes() == before, stop

    # 2. Cleanup waits for active credential writer after poll request is cancelled
    for stop in ("cancel", "close"):
        with monkeypatch.context() as mp:
            config_path = _init_config(tmp_path / f"drain_{stop}", mp)
            saving = threading.Event()
            release = threading.Event()
            original_save = connect.save_credentials

            async def fake_poll_save(_task_id: str) -> dict[str, Any]:
                return {"status": 2, "bot_appid": "1024", "bot_encrypt_secret": _encrypt("new", key)}

            def slow_save(app_id: str, secret: str, _s=saving, _r=release, _orig=original_save) -> None:
                _s.set()
                if not _r.wait(timeout=5):
                    raise TimeoutError("credential writer was not released")
                _orig(app_id, secret)

            mp.setattr(connect, "poll_bind_task", fake_poll_save)
            mp.setattr(connect, "save_credentials", slow_save)
            store = QQConnectStore()
            admission = RuntimeAdmission()
            admission.register_pending_work(lambda _st=store: _st.has_pending_work)
            session = store._new_session("task", key)
            poll = asyncio.create_task(store.poll(session.id))
            cleanup: asyncio.Task[None | dict[str, Any]] | None = None
            try:
                assert await asyncio.to_thread(saving.wait, 5)
                poll.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await poll
                session.deadline = 0
                cleanup = asyncio.create_task(
                    store.close() if stop == "close" else store.cancel(session.id)
                )
                await asyncio.sleep(0)
                assert not cleanup.done(), stop
                assert store.has_pending_work, stop
                with pytest.raises(RuntimeBusyError), admission.pause_if_idle(lambda: False):
                    pytest.fail("an active credential writer must block an update")
            finally:
                release.set()
                await asyncio.gather(poll, return_exceptions=True)
                if cleanup is not None:
                    await cleanup
                await store.close()
            assert not store.has_pending_work, stop
            with admission.pause_if_idle(lambda: False):
                assert admission.paused
            saved = json.loads(config_path.read_text(encoding="utf-8"))["channels"]["qq"]
            assert (saved["appId"], saved["secret"], saved["allowFrom"]) == ("1024", "new", ["42"]), stop


@pytest.mark.asyncio
async def test_qq_login_and_forced_login_flows(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
):
    from nanobot.bus.queue import MessageBus
    from nanobot.channels.qq import runtime

    key = base64.b64encode(b"k" * 32).decode()

    # 1. Store login scans and persists
    with monkeypatch.context() as mp:
        config_path = _init_config(tmp_path / "login_scan", mp)

        async def fake_create() -> tuple[str, str]:
            return "task-3", key

        async def fake_poll(_task_id: str) -> dict[str, Any]:
            return {"status": 2, "bot_appid": "2048", "bot_encrypt_secret": _encrypt("new", key)}

        mp.setattr(connect, "create_bind_task", fake_create)
        mp.setattr(connect, "poll_bind_task", fake_poll)
        mp.setattr(connect, "_print_qr", lambda _url: None)

        assert await asyncio.wait_for(QQConnectStore().login(), timeout=5) == ("2048", "new")
        saved = json.loads(config_path.read_text(encoding="utf-8"))["channels"]["qq"]
        assert (saved["appId"], saved["secret"]) == ("2048", "new")

    # 2. Channel login skips scan when credentials are already configured
    with monkeypatch.context() as mp:
        async def fail_scan(*_args, **_kwargs):
            raise AssertionError("scan should not start")

        mp.setattr(connect, "create_bind_task", fail_scan)
        channel = runtime.QQChannel({"appId": "1024", "secret": "s3cret"}, MessageBus())
        assert await channel.login() is True

    # 3. Forced login commits model only after saving succeeds
    for outcome in ("connected", "expired", "save_failed"):
        with monkeypatch.context() as mp:
            config_path = _init_config(tmp_path / f"forced_{outcome}", mp)

            async def fake_create_force() -> tuple[str, str]:
                return "replacement-task", key

            async def fake_poll_force(_task_id: str, _out=outcome) -> dict[str, Any]:
                if _out == "expired":
                    return {"status": 3}
                return {"status": 2, "bot_appid": "2048", "bot_encrypt_secret": _encrypt("new", key)}

            def fail_save(_app_id: str, _secret: str) -> None:
                raise OSError("config is not writable")

            mp.setattr(connect, "create_bind_task", fake_create_force)
            mp.setattr(connect, "poll_bind_task", fake_poll_force)
            mp.setattr(connect, "_print_qr", lambda _url: None)
            mp.setattr(runtime, "get_media_dir", lambda _name, _cp=config_path: _cp.parent / "media")
            channel = runtime.QQChannel({"appId": "1024", "secret": "old"}, MessageBus())

            if outcome == "save_failed":
                mp.setattr(connect, "save_credentials", fail_save)
                with pytest.raises(OSError, match="config is not writable"):
                    await channel.login(force=True)
            else:
                assert await channel.login(force=True) is (outcome == "connected"), outcome

            expected = ("2048", "new") if outcome == "connected" else ("1024", "old")
            assert (channel.config.app_id, channel.config.secret) == expected, outcome


def test_qq_credentials_serialization_and_onboard_save(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
):
    from filelock import FileLock

    from nanobot.channels.qq import runtime
    from nanobot.cli import onboard
    from nanobot.config import loader
    from nanobot.webui import settings_api
    from nanobot.webui.settings_services import WebUISettingsServices

    # 1. Credential saves serialize cleanly with concurrent WebUI settings mutations
    with monkeypatch.context() as mp:
        config_path = _init_config(tmp_path / "serialize", mp)
        settings = WebUISettingsServices.create(config_path)
        settings_loaded = threading.Event()
        release_settings = threading.Event()
        settings_saved = threading.Event()
        qq_started = threading.Event()
        errors: list[BaseException] = []
        original_settings_load = settings_api._load_settings_config
        original_load = loader.load_config
        original_acquire = FileLock.acquire

        def settings_load(path: Path | None) -> Config:
            config = original_settings_load(path)
            settings_loaded.set()
            if not release_settings.wait(timeout=5):
                raise TimeoutError("settings mutation was not released")
            return config

        def qq_load(path: Path | None = None) -> Config:
            config = original_load(path)
            qq_started.set()
            if not settings_saved.wait(timeout=5):
                raise TimeoutError("settings mutation did not finish")
            return config

        def acquire(lock, *args, **kwargs):
            if threading.current_thread().name == "qq-credentials":
                qq_started.set()
            return original_acquire(lock, *args, **kwargs)

        mp.setattr(settings_api, "_load_settings_config", settings_load)
        mp.setattr(loader, "load_config", qq_load)
        mp.setattr(FileLock, "acquire", acquire)

        def save_settings() -> None:
            try:
                settings.mutate(
                    settings_api.update_runtime_config_settings,
                    {"tools.restrict_to_workspace": True},
                    local_browser=True,
                )
            except BaseException as exc:  # noqa: BLE001 - checked after joining the thread
                errors.append(exc)
            finally:
                settings_saved.set()

        def save_qq() -> None:
            try:
                connect.save_credentials("2048", "new")
            except BaseException as exc:  # noqa: BLE001 - checked after joining the thread
                errors.append(exc)

        settings_thread = threading.Thread(target=save_settings)
        qq_thread = threading.Thread(target=save_qq, name="qq-credentials")
        settings_thread.start()
        try:
            assert settings_loaded.wait(timeout=5)
            qq_thread.start()
            assert qq_started.wait(timeout=5)
        finally:
            release_settings.set()
            settings_thread.join(timeout=5)
            if qq_thread.ident is not None:
                qq_thread.join(timeout=5)

        assert not settings_thread.is_alive()
        assert not qq_thread.is_alive()
        assert not errors
        saved = original_load(config_path)
        assert saved.tools.restrict_to_workspace is True
        assert (saved.channels.qq["appId"], saved.channels.qq["secret"]) == ("2048", "new")
        assert saved.channels.qq["allowFrom"] == ["42"]

    # 2. Onboard wizard preserves scanned credentials on final config save
    with monkeypatch.context() as mp:
        config_path = _init_config(tmp_path / "onboard", mp)
        key = base64.b64encode(b"k" * 32).decode()

        async def fake_create() -> tuple[str, str]:
            return "wizard-task", key

        async def fake_poll(_task_id: str) -> dict[str, Any]:
            return {"status": 2, "bot_appid": "2048", "bot_encrypt_secret": _encrypt("new", key)}

        mp.setattr(connect, "create_bind_task", fake_create)
        mp.setattr(connect, "poll_bind_task", fake_poll)
        mp.setattr(connect, "_print_qr", lambda _url: None)
        mp.setattr(onboard, "_get_channel_class", lambda _name: runtime.QQChannel)
        mp.setattr(runtime, "get_media_dir", lambda _name: config_path.parent / "media")
        config = loader.load_config(config_path)
        model = runtime.QQConfig.model_validate(config.channels.qq)

        assert onboard._run_channel_login(config, "qq", model, "QQ") is True
        save_config(config, config_path)

        saved_qq = loader.load_config(config_path).channels.qq
        assert (saved_qq["appId"], saved_qq["secret"]) == ("2048", "new")
        assert saved_qq["enabled"] is True
        assert saved_qq["allowFrom"] == ["42"]
