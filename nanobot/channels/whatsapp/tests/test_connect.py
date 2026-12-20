from __future__ import annotations

import asyncio
import os
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from nanobot.channels.whatsapp.connect import WhatsAppConnectStore
from nanobot.config.schema import Config


class _FakeClient:
    def __init__(
        self,
        channel: "_FakeChannel",
        *,
        complete: bool,
        stop_gate: asyncio.Event | None = None,
        linger_until_stopped: bool = False,
    ) -> None:
        self.channel = channel
        self.complete = complete
        self.result: asyncio.Future[None] | None = None
        self.qr_handler: Any = None
        self.stopped = False
        self.stop_gate = stop_gate
        self.linger_until_stopped = linger_until_stopped
        self.native_stop = asyncio.Event()
        self.native_released = False
        self.connect_task: asyncio.Task[None] | None = None

    async def connect(self) -> None:
        await self.qr_handler(b"whatsapp-qr-payload")
        if self.complete:
            Path(self.channel.config.database_path).write_bytes(b"new-session")
            assert self.result is not None
            self.result.set_result(None)
            if self.linger_until_stopped:
                await self.native_stop.wait()
                self.native_released = True
            return
        await self.native_stop.wait()
        self.native_released = True

    async def stop(self) -> None:
        if self.stop_gate is not None:
            await self.stop_gate.wait()
        self.native_stop.set()
        self.stopped = True


class _FakeChannel:
    def __init__(
        self,
        *,
        complete: bool,
        stop_gate: asyncio.Event | None = None,
        linger_until_stopped: bool = False,
    ) -> None:
        self.config = SimpleNamespace(database_path="")
        self.client = _FakeClient(
            self,
            complete=complete,
            stop_gate=stop_gate,
            linger_until_stopped=linger_until_stopped,
        )

    def connect_open_client(
        self,
        qr_handler: Any,
    ) -> tuple[_FakeClient, asyncio.Future[None]]:
        result = asyncio.get_running_loop().create_future()
        self.client.result = result
        self.client.qr_handler = qr_handler
        return self.client, result

    async def connect_start_client(
        self,
        client: _FakeClient,
        _result: asyncio.Future[None],
    ) -> asyncio.Task[None] | None:
        if client.linger_until_stopped:
            client.connect_task = asyncio.create_task(client.connect())
            await asyncio.sleep(0)
            return client.connect_task
        await client.connect()
        return None


async def _poll_until_finished(store: WhatsAppConnectStore, session_id: str) -> dict[str, Any]:
    async with asyncio.timeout(5):
        while True:
            result = await store.poll(session_id)
            if result["status"] != "pending":
                return result
            await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_whatsapp_connect_login_commit_and_qr_lifecycle(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # Commits new session after scan
    scan_dir = tmp_path / "scan_commit"
    scan_dir.mkdir()
    target = scan_dir / "neonize.db"
    target.write_bytes(b"old-session")
    channel = _FakeChannel(complete=True)
    store = WhatsAppConnectStore()
    with monkeypatch.context() as mp:
        mp.setattr(store, "_build_channel", lambda: (channel, target))
        started = await store.start(force=True)
        completed = await _poll_until_finished(store, started["session_id"])
    assert started["status"] == "pending"
    assert started["qr_url"] == "whatsapp-qr-payload"
    assert completed["status"] == "succeeded"
    assert target.read_bytes() == b"new-session"
    assert channel.client.stopped is True
    assert store.has_pending_work is False

    # Clears QR while finishing login
    qr_dir = tmp_path / "clear_qr"
    qr_dir.mkdir()
    target = qr_dir / "neonize.db"
    stop_gate = asyncio.Event()
    channel = _FakeChannel(complete=True, stop_gate=stop_gate)
    store = WhatsAppConnectStore()
    with monkeypatch.context() as mp:
        mp.setattr(store, "_build_channel", lambda: (channel, target))
        started = await store.start(force=True)
        finishing = await store.poll(started["session_id"])
        assert finishing["status"] == "pending"
        assert finishing["qr_url"] == ""
        assert store.has_pending_work is True
        stop_gate.set()
        completed = await _poll_until_finished(store, started["session_id"])
    assert completed["status"] == "succeeded"
    assert target.read_bytes() == b"new-session"

    # Waits for native client release before committing
    native_dir = tmp_path / "wait_native"
    native_dir.mkdir()
    target = native_dir / "neonize.db"
    channel = _FakeChannel(complete=True, linger_until_stopped=True)
    store = WhatsAppConnectStore()
    with monkeypatch.context() as mp:
        mp.setattr(store, "_build_channel", lambda: (channel, target))
        started = await store.start(force=True)
        completed = await _poll_until_finished(store, started["session_id"])
    assert completed["status"] == "succeeded"
    assert channel.client.native_released is True
    assert target.read_bytes() == b"new-session"

    # Retries transient Windows database lock on commit
    lock_dir = tmp_path / "retry_lock"
    lock_dir.mkdir()
    pending = lock_dir / ".neonize.db.connect"
    target = lock_dir / "neonize.db"
    pending.write_bytes(b"new-session")
    replace = os.replace
    attempts = 0

    def replace_after_release(source: Path, destination: Path) -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise PermissionError(32, "file is in use", str(source), str(destination))
        replace(source, destination)

    with monkeypatch.context() as mp:
        mp.setattr(os, "replace", replace_after_release)
        await WhatsAppConnectStore._commit_database(pending, target)
    assert attempts == 2
    assert target.read_bytes() == b"new-session"


@pytest.mark.asyncio
async def test_whatsapp_connect_cancel_close_and_finalize_race(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # Cancel preserves existing session and deletes pending db
    cancel_dir = tmp_path / "cancel_preserves"
    cancel_dir.mkdir()
    target = cancel_dir / "neonize.db"
    target.write_bytes(b"working-session")
    channel = _FakeChannel(complete=False)
    store = WhatsAppConnectStore()
    with monkeypatch.context() as mp:
        mp.setattr(store, "_build_channel", lambda: (channel, target))
        started = await store.start(force=True)
        assert store.has_pending_work is True
        pending_path = Path(channel.config.database_path)
        pending_path.write_bytes(b"partial-session")
        cancelled = await store.cancel(started["session_id"])
    assert cancelled["status"] == "cancelled"
    assert target.read_bytes() == b"working-session"
    assert not pending_path.exists()
    assert channel.client.stopped is True
    assert store.has_pending_work is False

    # Close cleans up pending login
    close_dir = tmp_path / "close_pending"
    close_dir.mkdir()
    target = close_dir / "neonize.db"
    channel = _FakeChannel(complete=False)
    store = WhatsAppConnectStore()
    with monkeypatch.context() as mp:
        mp.setattr(store, "_build_channel", lambda: (channel, target))
        started = await store.start(force=True)
        pending_path = Path(channel.config.database_path)
        pending_path.write_bytes(b"partial-session")
        await store.close()
    assert started["status"] == "pending"
    assert not pending_path.exists()
    assert channel.client.stopped is True
    assert store.has_pending_work is False

    # Cancelling cleanup waiter keeps owned shutdown until released
    waiter_dir = tmp_path / "cancel_waiter"
    waiter_dir.mkdir()
    target = waiter_dir / "neonize.db"
    stop_gate = asyncio.Event()
    channel = _FakeChannel(complete=False, stop_gate=stop_gate)
    store = WhatsAppConnectStore()
    with monkeypatch.context() as mp:
        mp.setattr(store, "_build_channel", lambda: (channel, target))
        started = await store.start(force=True)
        pending = Path(channel.config.database_path)
        pending.write_bytes(b"partial-session")
        waiter = asyncio.create_task(store.cancel(started["session_id"]))
        await asyncio.sleep(0)
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        assert store.has_pending_work is True
        assert pending.exists()
        stop_gate.set()
        await store.close()
    assert store.has_pending_work is False
    assert channel.client.native_released is True
    assert not pending.exists()

    # Cancel racing finalize does not promote login database
    race_dir = tmp_path / "cancel_during_finalize"
    race_dir.mkdir()
    target = race_dir / "neonize.db"
    target.write_bytes(b"working-session")
    stop_gate = asyncio.Event()
    channel = _FakeChannel(complete=True, stop_gate=stop_gate)
    store = WhatsAppConnectStore()
    with monkeypatch.context() as mp:
        mp.setattr(store, "_build_channel", lambda: (channel, target))
        started = await store.start(force=True)
        assert (await store.poll(started["session_id"]))["status"] == "pending"
        cancelling = asyncio.create_task(store.cancel(started["session_id"]))
        await asyncio.sleep(0)
        polling = asyncio.create_task(store.poll(started["session_id"]))
        try:
            assert store.has_pending_work is True
        finally:
            stop_gate.set()
            cancelled, polled = await asyncio.gather(cancelling, polling)
    assert cancelled["status"] == polled["status"] == "cancelled"
    assert target.read_bytes() == b"working-session"
    assert not Path(channel.config.database_path).exists()
    assert store.has_pending_work is False


@pytest.mark.asyncio
async def test_whatsapp_connect_native_timeout_and_abandoned_expiry(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # Native thread timeout during cancel and finalize keeps database and allows cleanup retry
    for action in ("cancel", "finalize"):
        case_dir = tmp_path / f"timeout_{action}"
        case_dir.mkdir()
        target = case_dir / "neonize.db"
        target.write_bytes(b"working-session")
        native_entered, native_release, native_exited = (
            threading.Event(),
            threading.Event(),
            threading.Event(),
        )
        channel = _FakeChannel(complete=action == "finalize", linger_until_stopped=True)
        store = WhatsAppConnectStore()

        def native_writer(
            entered: threading.Event = native_entered,
            release: threading.Event = native_release,
            exited: threading.Event = native_exited,
        ) -> None:
            entered.set()
            assert release.wait(3)
            exited.set()

        async def connect(
            ch: _FakeChannel = channel,
            writer: Any = native_writer,
        ) -> None:
            await ch.client.qr_handler(b"whatsapp-qr-payload")
            Path(ch.config.database_path).write_bytes(b"new-session")
            if ch.client.complete:
                assert ch.client.result is not None
                ch.client.result.set_result(None)
            await asyncio.to_thread(writer)

        with monkeypatch.context() as mp:
            mp.setattr(store, "_build_channel", lambda ch=channel, tgt=target: (ch, tgt))
            mp.setattr("nanobot.channels.whatsapp.connect._NATIVE_STOP_TIMEOUT_SECONDS", 0.03)
            mp.setattr(channel.client, "connect", connect)
            started = await store.start(force=True)
            pending = Path(channel.config.database_path)
            try:
                assert await asyncio.to_thread(native_entered.wait, 1), f"action={action}"
                if action == "cancel":
                    with pytest.raises(RuntimeError, match="still stopping"):
                        await store.cancel(started["session_id"])
                else:
                    result = await _poll_until_finished(store, started["session_id"])
                    assert result["status"] == "failed", f"action={action}"
                    assert "still stopping" in result["message"], f"action={action}"
                assert store.has_pending_work is True, f"action={action}"
                assert channel.client.connect_task is not None, f"action={action}"
                assert not channel.client.connect_task.done(), f"action={action}"
                assert not native_exited.is_set(), f"action={action}"
                assert pending.read_bytes() == b"new-session", f"action={action}"
                assert target.read_bytes() == b"working-session", f"action={action}"
            finally:
                native_release.set()
                await store.cancel(started["session_id"])
        assert native_exited.is_set(), f"action={action}"
        assert store.has_pending_work is False, f"action={action}"
        assert not pending.exists(), f"action={action}"
        assert target.read_bytes() == b"working-session", f"action={action}"

    # Abandoned login expires without another browser poll
    abandoned_dir = tmp_path / "abandoned"
    abandoned_dir.mkdir()
    target = abandoned_dir / "neonize.db"
    channel = _FakeChannel(complete=False)
    store = WhatsAppConnectStore()
    with monkeypatch.context() as mp:
        mp.setattr(store, "_build_channel", lambda: (channel, target))
        mp.setattr("nanobot.channels.whatsapp.connect._CONNECT_TTL_SECONDS", 0.02)
        started = await store.start(force=True)
        session = store._sessions[started["session_id"]]
        try:
            await asyncio.wait_for(channel.client.native_stop.wait(), timeout=1)
            assert session.discard_task is not None
            await asyncio.wait_for(asyncio.shield(session.discard_task), timeout=1)
            assert store.has_pending_work is False
            assert channel.client.native_released is True
        finally:
            await store.close()


def test_connect_builds_channel_with_shared_network_settings(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    database = tmp_path / "neonize.db"
    config = Config.model_validate({
        "network": {"proxy": "http://127.0.0.1:7890"},
        "channels": {"whatsapp": {"useProxy": True, "databasePath": str(database)}},
    })
    monkeypatch.setattr("nanobot.channels.whatsapp.connect.load_config", lambda: config)

    channel, target = WhatsAppConnectStore._build_channel()

    assert channel.network is config.network
    assert channel.config.use_proxy is True
    assert target == database
