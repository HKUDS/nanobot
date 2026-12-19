# ruff: noqa: E402

import asyncio
import sys
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import unquote

import pytest

pytest.importorskip("nio")
pytest.importorskip("nh3")
pytest.importorskip("mistune")
from agent.session_helpers import make_agent_loop
from nio import JoinResponse, RoomSendResponse, SyncError
from pydantic import ValidationError

import nanobot.channels.matrix.runtime as matrix_module
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.matrix.runtime import (
    MATRIX_HTML_FORMAT,
    TYPING_NOTICE_TIMEOUT_MS,
    MatrixChannel,
    MatrixConfig,
    _build_matrix_text_content,
)
from nanobot.config.network import NetworkConfig
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META, RuntimeContextBlock

_ROOM_SEND_UNSET = object()


class _DummyTask:
    def __init__(self) -> None:
        self.cancelled = False

    def cancel(self) -> None:
        self.cancelled = True

    def __await__(self):
        async def _done():
            return None

        return _done().__await__()


class _FakeAsyncClient:
    def __init__(self, homeserver, user, store_path, config, proxy=None) -> None:
        self.homeserver = homeserver
        self.user = user
        self.store_path = store_path
        self.config = config
        self.proxy = proxy
        self.user_id: str | None = None
        self.access_token: str | None = None
        self.device_id: str | None = None
        self.load_store_called = False
        self.stop_sync_forever_called = False
        self.join_calls: list[str] = []
        self.callbacks: list[tuple[object, object]] = []
        self.to_device_callbacks: list[tuple[object, object]] = []
        self.response_callbacks: list[tuple[object, object]] = []
        self.key_verifications: dict[str, object] = {}
        self.operation_calls: list[str] = []
        self.accept_key_verification_calls: list[str] = []
        self.confirm_short_auth_string_calls: list[str] = []
        self.send_to_device_messages_calls = 0
        self.to_device_calls: list[object] = []
        self.accept_key_verification_response: object | None = None
        self.confirm_short_auth_string_response: object | None = None
        self.send_to_device_messages_response: list[object] = []
        self.to_device_response: object | None = None
        self.rooms: dict[str, object] = {}
        self.room_send_calls: list[dict[str, object]] = []
        self.typing_calls: list[tuple[str, bool, int]] = []
        self.download_calls: list[dict[str, object]] = []
        self.upload_calls: list[dict[str, object]] = []
        self.download_response: object | None = None
        self.download_bytes: bytes = b"media"
        self.download_content_type: str = "application/octet-stream"
        self.download_filename: str | None = None
        self.upload_response: object | None = None
        self.content_repository_config_response: object = SimpleNamespace(upload_size=None)
        self.raise_on_send = False
        self.raise_on_typing = False
        self.raise_on_upload = False
        self.room_send_response: RoomSendResponse | None = RoomSendResponse(event_id="", room_id="")

    def add_event_callback(self, callback, event_type) -> None:
        self.callbacks.append((callback, event_type))

    def add_to_device_callback(self, callback, event_type) -> None:
        self.to_device_callbacks.append((callback, event_type))

    def add_response_callback(self, callback, response_type) -> None:
        self.response_callbacks.append((callback, response_type))

    def load_store(self) -> None:
        self.load_store_called = True

    def stop_sync_forever(self) -> None:
        self.stop_sync_forever_called = True

    async def join(self, room_id: str) -> None:
        self.join_calls.append(room_id)

    async def _send(self, response_class, method, path, data=None, **kwargs):
        """Minimal mock for nio's ``_send`` used by ``_join_room_safe``."""
        if response_class is JoinResponse and method == "POST" and "/join/" in path:
            encoded = path.split("/join/")[1].split("?")[0]
            room_id = unquote(encoded)
            self.join_calls.append(room_id)
            return JoinResponse(room_id=room_id)
        return response_class()

    async def accept_key_verification(self, transaction_id: str):
        self.operation_calls.append(f"accept:{transaction_id}")
        self.accept_key_verification_calls.append(transaction_id)
        return self.accept_key_verification_response

    async def confirm_short_auth_string(self, transaction_id: str):
        self.operation_calls.append(f"confirm:{transaction_id}")
        self.confirm_short_auth_string_calls.append(transaction_id)
        return self.confirm_short_auth_string_response

    async def send_to_device_messages(self):
        self.operation_calls.append("send_pending")
        self.send_to_device_messages_calls += 1
        return self.send_to_device_messages_response

    async def to_device(self, message):
        self.operation_calls.append("to_device")
        self.to_device_calls.append(message)
        return self.to_device_response

    async def room_send(
        self,
        room_id: str,
        message_type: str,
        content: dict[str, object],
        ignore_unverified_devices: object = _ROOM_SEND_UNSET,
    ) -> RoomSendResponse:
        call: dict[str, object] = {
            "room_id": room_id,
            "message_type": message_type,
            "content": content,
        }
        if ignore_unverified_devices is not _ROOM_SEND_UNSET:
            call["ignore_unverified_devices"] = ignore_unverified_devices
        self.room_send_calls.append(call)
        if self.raise_on_send:
            raise RuntimeError("send failed")
        return self.room_send_response

    async def room_typing(
        self,
        room_id: str,
        typing_state: bool = True,
        timeout: int = 30_000,
    ) -> None:
        self.typing_calls.append((room_id, typing_state, timeout))
        if self.raise_on_typing:
            raise RuntimeError("typing failed")

    async def download(self, **kwargs):
        self.download_calls.append(kwargs)
        if self.download_response is not None:
            return self.download_response
        return matrix_module.MemoryDownloadResponse(
            body=self.download_bytes,
            content_type=self.download_content_type,
            filename=self.download_filename,
        )

    async def upload(
        self,
        data_provider,
        content_type: str | None = None,
        filename: str | None = None,
        filesize: int | None = None,
        encrypt: bool = False,
    ):
        if self.raise_on_upload:
            raise RuntimeError("upload failed")
        if isinstance(data_provider, (bytes, bytearray)):
            raise TypeError(
                f"data_provider type {type(data_provider)!r} is not of a usable type "
                "(Callable, IOBase)"
            )
        self.upload_calls.append(
            {
                "data_provider": data_provider,
                "content_type": content_type,
                "filename": filename,
                "filesize": filesize,
                "encrypt": encrypt,
            }
        )
        if self.upload_response is not None:
            return self.upload_response
        if encrypt:
            return (
                SimpleNamespace(content_uri="mxc://example.org/uploaded"),
                {
                    "v": "v2",
                    "iv": "iv",
                    "hashes": {"sha256": "hash"},
                    "key": {"alg": "A256CTR", "k": "key"},
                },
            )
        return SimpleNamespace(content_uri="mxc://example.org/uploaded"), None

    async def content_repository_config(self):
        return self.content_repository_config_response

    async def close(self) -> None:
        return None


class _FakeSas:
    def __init__(self, *, verified: bool = False, device_id: str = "ALICEDEVICE") -> None:
        self.share_key_called = False
        self.get_mac_called = False
        self.verified = verified
        self.other_olm_device = SimpleNamespace(id=device_id)

    def share_key(self):
        self.share_key_called = True
        return {"type": "share_key"}

    def get_mac(self):
        self.get_mac_called = True
        return {"type": "mac"}


class _FakeKeyVerificationStart:
    def __init__(
        self,
        *,
        sender: str = "@alice:matrix.org",
        transaction_id: str = "tx1",
        from_device: str = "ALICEDEVICE",
        short_authentication_string: list[str] | None = None,
    ) -> None:
        self.sender = sender
        self.transaction_id = transaction_id
        self.from_device = from_device
        self.short_authentication_string = short_authentication_string or ["emoji"]


class _FakeKeyVerificationKey:
    def __init__(
        self,
        *,
        sender: str = "@alice:matrix.org",
        transaction_id: str = "tx1",
    ) -> None:
        self.sender = sender
        self.transaction_id = transaction_id


class _FakeKeyVerificationMac:
    def __init__(
        self,
        *,
        sender: str = "@alice:matrix.org",
        transaction_id: str = "tx1",
    ) -> None:
        self.sender = sender
        self.transaction_id = transaction_id


class _FakeRoomSendError:
    def __str__(self) -> str:
        return "temporary homeserver failure"


def _patch_key_verification_events(monkeypatch) -> None:
    monkeypatch.setattr(matrix_module, "KeyVerificationStart", _FakeKeyVerificationStart)
    monkeypatch.setattr(matrix_module, "KeyVerificationKey", _FakeKeyVerificationKey)
    monkeypatch.setattr(matrix_module, "KeyVerificationMac", _FakeKeyVerificationMac)


def _unknown_verification_event(
    event_type: str,
    *,
    sender: str = "@alice:matrix.org",
    transaction_id: str = "tx1",
    **content: object,
):
    event_content = {"transaction_id": transaction_id, **content}
    source = {"type": event_type, "sender": sender, "content": event_content}
    return matrix_module.UnknownToDeviceEvent(source, sender, event_type)


def _make_config(**kwargs) -> MatrixConfig:
    kwargs.setdefault("allow_from", ["*"])
    return MatrixConfig(
        enabled=True,
        homeserver="https://matrix.org",
        access_token="token",
        user_id="@bot:matrix.org",
        **kwargs,
    )


def _make_channel(
    *,
    bus: MessageBus | None = None,
    homeserver: str = "",
    **config_kwargs,
) -> tuple[MatrixChannel, _FakeAsyncClient]:
    channel = MatrixChannel(_make_config(**config_kwargs), bus or MessageBus())
    client = _FakeAsyncClient(homeserver, "", "", None)
    channel.client = client
    return channel, client


def _attach_handle_spy(channel: MatrixChannel) -> list[dict[str, object]]:
    handled: list[dict[str, object]] = []

    async def _fake_handle_message(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = _fake_handle_message  # type: ignore[method-assign]
    return handled


def _listen_event(body: str, *, mentioned: bool = False, msgtype: str = "m.text"):
    content: dict[str, object] = {"msgtype": msgtype, "body": body}
    if mentioned:
        content["m.mentions"] = {"user_ids": ["@bot:matrix.org"]}
    if msgtype != "m.text":
        content.update(url="mxc://example.org/payload", info={"size": 8})
    event = matrix_module.RoomMessage.parse_event(
        {
            "type": "m.room.message",
            "sender": "@alice:matrix.org",
            "event_id": "$listen-review",
            "origin_server_ts": 2_000_000_000_000,
            "content": content,
        }
    )
    assert isinstance(event, matrix_module.RoomMessage)
    return event


def test_matrix_config_and_filter_defaults() -> None:
    assert MatrixConfig().e2ee_enabled is (sys.platform != "win32")

    assert MatrixConfig().reply_to_message is True
    assert MatrixChannel.default_config()["replyToMessage"] is True
    reply_cfg = MatrixConfig.model_validate({"replyToMessage": False})
    assert reply_cfg.reply_to_message is False
    assert reply_cfg.model_dump(by_alias=True)["replyToMessage"] is False

    assert not issubclass(matrix_module.RoomMessageText, matrix_module.MATRIX_MEDIA_EVENT_FILTER)

    assert MatrixConfig(group_policy="listen").group_policy == "listen"
    assert MatrixConfig.model_validate({"groupPolicy": "listen"}).group_policy == "listen"
    with pytest.raises(ValidationError):
        MatrixConfig(group_policy="observe")


@pytest.mark.asyncio
async def test_start_and_stop_lifecycle(monkeypatch, tmp_path) -> None:
    def _fake_create_task(coro):
        coro.close()
        return _DummyTask()

    # Start with E2EE + proxy enabled and missing device_id skips load_store.
    case_e2ee = tmp_path / "e2ee"
    case_e2ee.mkdir()
    clients: list[_FakeAsyncClient] = []

    def _fake_client(*args, **kwargs) -> _FakeAsyncClient:
        client = _FakeAsyncClient(*args, **kwargs)
        clients.append(client)
        return client

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.matrix.runtime.get_data_dir", lambda: case_e2ee)
        mp.setattr(
            "nanobot.channels.matrix.runtime.AsyncClientConfig",
            lambda **kwargs: SimpleNamespace(**kwargs),
        )
        mp.setattr("nanobot.channels.matrix.runtime.AsyncClient", _fake_client)
        mp.setattr("nanobot.channels.matrix.runtime.asyncio.create_task", _fake_create_task)

        channel = MatrixChannel(
            _make_config(device_id="", e2ee_enabled=True, use_proxy=True),
            MessageBus(),
            network=NetworkConfig(proxy="127.0.0.1:7890"),
        )
        await channel.start()

        assert len(clients) == 1
        assert clients[0].config.encryption_enabled is True
        assert clients[0].proxy == "http://127.0.0.1:7890"
        assert clients[0].load_store_called is False
        assert len(clients[0].callbacks) == 3
        assert clients[0].to_device_callbacks == []
        assert len(clients[0].response_callbacks) == 4
        await channel.stop()

    # Start with E2EE explicitly disabled.
    case_no_e2ee = tmp_path / "no_e2ee"
    case_no_e2ee.mkdir()
    clients.clear()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.matrix.runtime.get_data_dir", lambda: case_no_e2ee)
        mp.setattr(
            "nanobot.channels.matrix.runtime.AsyncClientConfig",
            lambda **kwargs: SimpleNamespace(**kwargs),
        )
        mp.setattr("nanobot.channels.matrix.runtime.AsyncClient", _fake_client)
        mp.setattr("nanobot.channels.matrix.runtime.asyncio.create_task", _fake_create_task)

        channel = MatrixChannel(_make_config(device_id="", e2ee_enabled=False), MessageBus())
        await channel.start()

        assert len(clients) == 1
        assert clients[0].config.encryption_enabled is False
        await channel.stop()

    # Stop halts sync_forever before closing without cancelling task directly.
    channel, client = _make_channel(device_id="DEVICE")
    task = _DummyTask()
    channel._sync_task = task
    channel._running = True

    await channel.stop()

    assert channel._running is False
    assert client.stop_sync_forever_called is True
    assert task.cancelled is False


def test_callback_registration_filters_and_sas_gating() -> None:
    channel, client = _make_channel()
    channel._register_event_callbacks()
    assert len(client.callbacks) == 3
    assert client.callbacks[1][0] == channel._on_media_message
    assert client.callbacks[1][1] == matrix_module.MATRIX_MEDIA_EVENT_FILTER

    sas_channel, sas_client = _make_channel(e2ee_enabled=True, sas_verification=True)
    sas_channel._register_to_device_callbacks()
    assert sas_client.to_device_callbacks == [
        (
            sas_channel._on_key_verification_event,
            (matrix_module.KeyVerificationEvent, matrix_module.UnknownToDeviceEvent),
        )
    ]

    no_e2ee_channel, no_e2ee_client = _make_channel(e2ee_enabled=False, sas_verification=True)
    no_e2ee_channel._register_to_device_callbacks()
    assert no_e2ee_client.to_device_callbacks == []


@pytest.mark.asyncio
async def test_sync_error_handling_and_loop_backoff(monkeypatch) -> None:
    channel, client = _make_channel()
    channel._running = True
    await channel._on_sync_error(SyncError(message="bad", status_code="M_UNKNOWN_TOKEN"))
    assert channel._running is False
    assert client.stop_sync_forever_called is True

    channel, client = _make_channel()
    channel._running = True
    await channel._on_sync_error(SyncError(message="oops", status_code="M_LIMIT_EXCEEDED"))
    assert channel._running is True
    assert client.stop_sync_forever_called is False

    channel = MatrixChannel(_make_config(), MessageBus())
    sleeps: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(matrix_module.asyncio, "sleep", _fake_sleep)
    call_count = {"n": 0}

    class _BoomClient:
        async def sync_forever(self, **_kwargs) -> None:
            call_count["n"] += 1
            if call_count["n"] > 4:
                channel._running = False
                return
            raise RuntimeError("boom")

    channel.client = _BoomClient()
    channel._running = True
    await channel._sync_loop()
    assert sleeps == [2.0, 4.0, 8.0, 16.0]


@pytest.mark.asyncio
async def test_sas_verification_start_authorization_and_device_binding(monkeypatch) -> None:
    _patch_key_verification_events(monkeypatch)

    # Allowed sender accepted without eagerly sharing key.
    channel, client = _make_channel(
        allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
    )
    sas = _FakeSas()
    client.key_verifications["tx1"] = sas
    await channel._handle_key_verification_event(_FakeKeyVerificationStart())
    assert client.accept_key_verification_calls == ["tx1"]
    assert sas.share_key_called is False
    assert client.to_device_calls == []

    # Denied sender ignored.
    channel, client = _make_channel(
        allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
    )
    client.key_verifications["tx1"] = _FakeSas()
    await channel._handle_key_verification_event(
        _FakeKeyVerificationStart(sender="@mallory:matrix.org")
    )
    assert client.accept_key_verification_calls == []
    assert client.to_device_calls == []

    # Ignored when sas_verification disabled.
    channel, client = _make_channel(allow_from=["@alice:matrix.org"], sas_verification=False)
    client.key_verifications["tx1"] = _FakeSas()
    await channel._handle_key_verification_event(_FakeKeyVerificationStart())
    assert client.accept_key_verification_calls == []
    assert client.to_device_calls == []

    # Start must match requested device_id when preceded by a request.
    monkeypatch.setattr(matrix_module.time, "time", lambda: 1_000.0)
    channel, client = _make_channel(
        allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
    )
    client.device_id = "BOTDEVICE"
    await channel._handle_key_verification_event(
        _unknown_verification_event(
            "m.key.verification.request",
            from_device="ALICEDEVICE",
            methods=["m.sas.v1"],
            timestamp=1_000_000,
        )
    )
    await channel._handle_key_verification_event(
        _FakeKeyVerificationStart(from_device="OTHERDEVICE")
    )
    assert client.accept_key_verification_calls == []
    assert channel._sas_verification_requests["tx1"].device_id == "ALICEDEVICE"


@pytest.mark.asyncio
async def test_sas_verification_request_ready_validation_and_bounds(monkeypatch) -> None:
    monkeypatch.setattr(matrix_module.time, "time", lambda: 1_000.0)

    # Allowed request sends ready to requesting device and records pending entry.
    channel, client = _make_channel(
        allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
    )
    client.device_id = "BOTDEVICE"
    await channel._handle_key_verification_event(
        _unknown_verification_event(
            "m.key.verification.request",
            from_device="ALICEDEVICE",
            methods=["m.sas.v1"],
            timestamp=1_000_000,
        )
    )
    assert len(client.to_device_calls) == 1
    ready = client.to_device_calls[0]
    assert ready.type == "m.key.verification.ready"
    assert ready.recipient == "@alice:matrix.org"
    assert ready.recipient_device == "ALICEDEVICE"
    assert ready.content == {
        "from_device": "BOTDEVICE",
        "methods": ["m.sas.v1"],
        "transaction_id": "tx1",
    }
    assert channel._sas_verification_requests["tx1"].device_id == "ALICEDEVICE"

    # Untrusted sender, unsupported method, stale timestamp, and future timestamp are rejected.
    invalid_cases = [
        ("@mallory:matrix.org", ["m.sas.v1"], 1_000_000),
        ("@alice:matrix.org", ["m.qr_code.scan.v1"], 1_000_000),
        ("@alice:matrix.org", ["m.sas.v1"], 1),
        ("@alice:matrix.org", ["m.sas.v1"], 2_000_000),
    ]
    for sender, methods, timestamp in invalid_cases:
        channel, client = _make_channel(
            allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
        )
        client.device_id = "BOTDEVICE"
        await channel._handle_key_verification_event(
            _unknown_verification_event(
                "m.key.verification.request",
                sender=sender,
                from_device="ALICEDEVICE",
                methods=methods,
                timestamp=timestamp,
            )
        )
        assert client.to_device_calls == [], (sender, methods, timestamp)
        assert channel._sas_verification_requests == {}, (sender, methods, timestamp)

    # Unsolicited ready event without bot-initiated flow is ignored.
    channel, client = _make_channel(allow_from=["@alice:matrix.org"], sas_verification=True)
    await channel._handle_key_verification_event(
        _unknown_verification_event(
            "m.key.verification.ready",
            from_device="ALICEDEVICE",
            methods=["m.sas.v1"],
        )
    )
    assert client.to_device_calls == []
    assert channel._sas_verification_requests == {}

    # Pending requests map is bounded and evicts oldest entry.
    channel, client = _make_channel(
        allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
    )
    client.device_id = "BOTDEVICE"
    for index in range(matrix_module._SAS_REQUEST_MAX_PENDING + 1):
        await channel._handle_key_verification_event(
            _unknown_verification_event(
                "m.key.verification.request",
                transaction_id=f"tx-{index}",
                from_device="ALICEDEVICE",
                methods=["m.sas.v1"],
                timestamp=1_000_000,
            )
        )
    assert len(channel._sas_verification_requests) == matrix_module._SAS_REQUEST_MAX_PENDING
    assert "tx-0" not in channel._sas_verification_requests
    assert f"tx-{matrix_module._SAS_REQUEST_MAX_PENDING}" in channel._sas_verification_requests


@pytest.mark.asyncio
async def test_sas_verification_key_mac_and_done_flow(monkeypatch) -> None:
    _patch_key_verification_events(monkeypatch)
    monkeypatch.setattr(matrix_module.time, "time", lambda: 1_000.0)

    # Key event flushes pending to-device messages then confirms SAS.
    channel, client = _make_channel(
        allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
    )
    await channel._handle_key_verification_event(_FakeKeyVerificationKey())
    assert client.send_to_device_messages_calls == 1
    assert client.confirm_short_auth_string_calls == ["tx1"]
    assert client.operation_calls == ["send_pending", "confirm:tx1"]

    # MAC event without Element request does not resend MAC.
    channel, client = _make_channel(allow_from=["@alice:matrix.org"], sas_verification=True)
    sas = _FakeSas(verified=True)
    client.key_verifications["tx1"] = sas
    await channel._handle_key_verification_event(_FakeKeyVerificationMac())
    assert sas.get_mac_called is False
    assert client.to_device_calls == []

    # MAC event following an Element request sends done and clears pending request.
    channel, client = _make_channel(
        allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
    )
    client.device_id = "BOTDEVICE"
    await channel._handle_key_verification_event(
        _unknown_verification_event(
            "m.key.verification.request",
            from_device="ALICEDEVICE",
            methods=["m.sas.v1"],
            timestamp=1_000_000,
        )
    )
    client.key_verifications["tx1"] = _FakeSas(verified=True)
    await channel._handle_key_verification_event(_FakeKeyVerificationMac())
    assert [message.type for message in client.to_device_calls] == [
        "m.key.verification.ready",
        "m.key.verification.done",
    ]
    done = client.to_device_calls[1]
    assert done.recipient == "@alice:matrix.org"
    assert done.recipient_device == "ALICEDEVICE"
    assert done.content == {"transaction_id": "tx1"}
    assert channel._sas_verification_requests == {}

    # Done event clears matching pending request without sending another message.
    channel, client = _make_channel(
        allow_from=["@alice:matrix.org"], e2ee_enabled=True, sas_verification=True
    )
    client.device_id = "BOTDEVICE"
    await channel._handle_key_verification_event(
        _unknown_verification_event(
            "m.key.verification.request",
            from_device="ALICEDEVICE",
            methods=["m.sas.v1"],
            timestamp=1_000_000,
        )
    )
    await channel._handle_key_verification_event(
        _unknown_verification_event("m.key.verification.done")
    )
    assert channel._sas_verification_requests == {}
    assert len(client.to_device_calls) == 1


@pytest.mark.asyncio
async def test_room_invites_and_sync_fallback_authorization() -> None:
    room = SimpleNamespace(room_id="!room:matrix.org")
    event = SimpleNamespace(sender="@alice:matrix.org")

    for allow_from, expected_joins in [
        ([], []),
        (["@alice:matrix.org"], ["!room:matrix.org"]),
        (["@bob:matrix.org"], []),
    ]:
        channel, client = _make_channel(allow_from=allow_from)
        await channel._on_room_invite(room, event)
        assert client.join_calls == expected_joins, allow_from

    for allow_from, has_invite, expected_joins in [
        (["@alice:matrix.org"], True, ["!room:matrix.org"]),
        (["@alice:matrix.org"], False, []),
        (["@bob:matrix.org"], True, []),
    ]:
        channel, client = _make_channel(allow_from=allow_from)
        invite_map = (
            {"!room:matrix.org": SimpleNamespace(invite_state=[event])} if has_invite else {}
        )
        response = SimpleNamespace(rooms=SimpleNamespace(invite=invite_map))
        await channel._on_sync_invite_fallback(response)
        assert client.join_calls == expected_joins, (allow_from, has_invite)


@pytest.mark.asyncio
async def test_inbound_message_filtering_and_typing_triggers() -> None:
    room = SimpleNamespace(room_id="!room:matrix.org", display_name="Test room")

    # Allowed sender sets typing and dispatches.
    channel, client = _make_channel()
    handled = _attach_handle_spy(channel)
    await channel._on_message(
        room, SimpleNamespace(sender="@alice:matrix.org", body="Hello", source={})
    )
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!room:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    # Self message skipped without typing.
    channel, client = _make_channel()
    await channel._on_message(
        room, SimpleNamespace(sender="@bot:matrix.org", body="Hello", source={})
    )
    assert client.typing_calls == []

    # Denied sender skipped without typing.
    channel, client = _make_channel(allow_from=["@bob:matrix.org"])
    handled = _attach_handle_spy(channel)
    await channel._on_message(
        room, SimpleNamespace(sender="@alice:matrix.org", body="Hello", source={})
    )
    assert handled == []
    assert client.typing_calls == []

    # Pre-startup text event skipped while post-startup event processed.
    channel, client = _make_channel()
    channel._started_at_ms = 1_000_000
    handled = _attach_handle_spy(channel)
    old_event = SimpleNamespace(
        sender="@alice:matrix.org", body="old", source={}, server_timestamp=999_999
    )
    fresh_event = SimpleNamespace(
        sender="@alice:matrix.org", body="fresh", source={}, server_timestamp=1_000_001
    )
    await channel._on_message(room, old_event)
    await channel._on_message(room, fresh_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!room:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    # Pre-startup media event skipped without typing.
    channel, client = _make_channel()
    channel._started_at_ms = 1_000_000
    handled = _attach_handle_spy(channel)
    await channel._on_media_message(room, old_event)
    assert handled == []
    assert client.typing_calls == []


@pytest.mark.asyncio
async def test_typing_keepalive_refreshes_periodically(monkeypatch) -> None:
    channel, client = _make_channel()
    channel._running = True

    monkeypatch.setattr(matrix_module, "TYPING_KEEPALIVE_INTERVAL_MS", 10)
    refreshed = asyncio.Event()
    room_typing = client.room_typing

    async def record_typing(**kwargs):
        response = await room_typing(**kwargs)
        if len([call for call in client.typing_calls if call[1] is True]) >= 2:
            refreshed.set()
        return response

    monkeypatch.setattr(client, "room_typing", record_typing)
    try:
        await channel._start_typing_keepalive("!room:matrix.org")
        task = channel._typing_tasks["!room:matrix.org"]
        await asyncio.wait_for(refreshed.wait(), timeout=5)
    finally:
        channel._running = False
        await channel._stop_typing_keepalive("!room:matrix.org", clear_typing=True)

    true_updates = [call for call in client.typing_calls if call[1] is True]
    assert len(true_updates) >= 2
    assert client.typing_calls[-1] == ("!room:matrix.org", False, TYPING_NOTICE_TIMEOUT_MS)
    assert task.done()
    assert not channel._typing_tasks


@pytest.mark.asyncio
async def test_send_typing_keepalive_and_error_cleanup() -> None:
    # Regular send with E2EE sends ignore_unverified_devices=True and clears typing.
    channel, client = _make_channel(e2ee_enabled=True)
    await channel.send(OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content="Hi"))
    assert len(client.room_send_calls) == 1
    assert client.room_send_calls[0]["content"] == {
        "msgtype": "m.text",
        "body": "Hi",
        "m.mentions": {},
    }
    assert client.room_send_calls[0]["ignore_unverified_devices"] is True
    assert client.typing_calls[-1] == ("!room:matrix.org", False, TYPING_NOTICE_TIMEOUT_MS)

    # Regular send stops an active typing keepalive task.
    channel, client = _make_channel()
    channel._running = True
    await channel._start_typing_keepalive("!room:matrix.org")
    assert "!room:matrix.org" in channel._typing_tasks
    await channel.send(OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content="Hi"))
    assert "!room:matrix.org" not in channel._typing_tasks
    assert client.typing_calls[-1] == ("!room:matrix.org", False, TYPING_NOTICE_TIMEOUT_MS)

    # Progress send keeps typing keepalive running until stop.
    channel, client = _make_channel()
    channel._running = True
    await channel._start_typing_keepalive("!room:matrix.org")
    assert "!room:matrix.org" in channel._typing_tasks
    await channel.send(
        OutboundMessage(
            channel="matrix",
            chat_id="!room:matrix.org",
            content="working...",
            event=ProgressEvent(content="working..."),
        )
    )
    assert "!room:matrix.org" in channel._typing_tasks
    assert client.typing_calls[-1] == ("!room:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)
    await channel.stop()

    # Failed send still clears typing before propagating exception.
    channel, client = _make_channel()
    client.raise_on_send = True
    with pytest.raises(RuntimeError, match="send failed"):
        await channel.send(
            OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content="Hi")
        )
    assert client.typing_calls[-1] == ("!room:matrix.org", False, TYPING_NOTICE_TIMEOUT_MS)


@pytest.mark.asyncio
async def test_group_policies_mention_allowlist_and_room_mentions() -> None:
    group_room = SimpleNamespace(room_id="!room:matrix.org", display_name="Test room", member_count=3)
    dm_room = SimpleNamespace(room_id="!dm:matrix.org", display_name="DM", member_count=2)
    plain_event = SimpleNamespace(sender="@alice:matrix.org", body="Hello", source={"content": {}})
    bot_mention_event = SimpleNamespace(
        sender="@alice:matrix.org",
        body="Hello",
        source={"content": {"m.mentions": {"user_ids": ["@bot:matrix.org"]}}},
    )
    room_mention_event = SimpleNamespace(
        sender="@alice:matrix.org",
        body="Hello everyone",
        source={"content": {"m.mentions": {"room": True}}},
    )

    # Mention policy rejects plain group message, accepts bot mention, allows DMs.
    channel, client = _make_channel(group_policy="mention")
    handled = _attach_handle_spy(channel)
    await channel._on_message(group_room, plain_event)
    assert handled == []
    assert client.typing_calls == []

    await channel._on_message(group_room, bot_mention_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!room:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    channel, client = _make_channel(group_policy="mention")
    handled = _attach_handle_spy(channel)
    await channel._on_message(dm_room, plain_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!dm:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    # Room mention requires allow_room_mentions opt-in.
    channel, client = _make_channel(group_policy="mention")
    handled = _attach_handle_spy(channel)
    channel.config.allow_room_mentions = False
    await channel._on_message(group_room, room_mention_event)
    assert handled == []
    assert client.typing_calls == []

    channel.config.allow_room_mentions = True
    await channel._on_message(group_room, room_mention_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!room:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    # Allowlist policy filters by room_id.
    channel, client = _make_channel(
        group_policy="allowlist", group_allow_from=["!allowed:matrix.org"]
    )
    handled = _attach_handle_spy(channel)
    denied_room = SimpleNamespace(room_id="!denied:matrix.org", display_name="Denied", member_count=3)
    allowed_room = SimpleNamespace(
        room_id="!allowed:matrix.org", display_name="Allowed", member_count=3
    )
    await channel._on_message(denied_room, plain_event)
    await channel._on_message(allowed_room, plain_event)
    assert [entry["chat_id"] for entry in handled] == ["!allowed:matrix.org"]
    assert client.typing_calls == [("!allowed:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]


@pytest.mark.asyncio
async def test_group_policy_room_overrides() -> None:
    plain_event = SimpleNamespace(sender="@alice:matrix.org", body="Hello", source={"content": {}})
    bot_mention_event = SimpleNamespace(
        sender="@alice:matrix.org",
        body="Hello",
        source={"content": {"m.mentions": {"user_ids": ["@bot:matrix.org"]}}},
    )

    # Open default with mention override: quiet room needs mention, open room does not.
    channel, client = _make_channel(
        group_policy="open",
        group_policy_overrides={"!quiet:matrix.org": "mention"},
    )
    handled = _attach_handle_spy(channel)
    quiet_room = SimpleNamespace(room_id="!quiet:matrix.org", display_name="Quiet room", member_count=3)
    open_room = SimpleNamespace(room_id="!room:matrix.org", display_name="Open room", member_count=3)
    await channel._on_message(quiet_room, plain_event)
    assert handled == []
    assert client.typing_calls == []

    await channel._on_message(open_room, plain_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!room:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    # Mention override honors bot mentions.
    channel, client = _make_channel(
        group_policy="open",
        group_policy_overrides={"!quiet:matrix.org": "mention"},
    )
    handled = _attach_handle_spy(channel)
    await channel._on_message(quiet_room, bot_mention_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!quiet:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    # Mention override leaves 2-member direct rooms untouched.
    channel, client = _make_channel(
        group_policy="open",
        group_policy_overrides={"!quiet:matrix.org": "mention"},
    )
    handled = _attach_handle_spy(channel)
    dm_room = SimpleNamespace(room_id="!quiet:matrix.org", display_name="Alice & bot", member_count=2)
    await channel._on_message(dm_room, plain_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!quiet:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    # Mention default with open override opens that room.
    channel, client = _make_channel(
        group_policy="mention",
        group_policy_overrides={"!dev:matrix.org": "open"},
    )
    handled = _attach_handle_spy(channel)
    dev_room = SimpleNamespace(room_id="!dev:matrix.org", display_name="Dev room", member_count=3)
    await channel._on_message(dev_room, plain_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!dev:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    # Allowlist override checks group_allow_from.
    channel, client = _make_channel(
        group_policy="open",
        group_allow_from=["!dev:matrix.org"],
        group_policy_overrides={
            "!dev:matrix.org": "allowlist",
            "!secret:matrix.org": "allowlist",
        },
    )
    handled = _attach_handle_spy(channel)
    await channel._on_message(SimpleNamespace(room_id="!dev:matrix.org", member_count=3), plain_event)
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    await channel._on_message(
        SimpleNamespace(room_id="!secret:matrix.org", member_count=3), plain_event
    )
    assert [entry["sender_id"] for entry in handled] == ["@alice:matrix.org"]
    assert client.typing_calls == [("!dev:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]


@pytest.mark.asyncio
async def test_on_message_thread_and_room_metadata_and_sessions() -> None:
    room = SimpleNamespace(room_id="!room:matrix.org", display_name="Test room", member_count=3)

    def _thread_event(body: str, event_id: str, root_id: str) -> SimpleNamespace:
        return SimpleNamespace(
            sender="@alice:matrix.org",
            body=body,
            event_id=event_id,
            source={
                "content": {
                    "m.relates_to": {
                        "rel_type": "m.thread",
                        "event_id": root_id,
                    }
                }
            },
        )

    # Single threaded event populates thread metadata and thread session key.
    channel, _ = _make_channel()
    handled = _attach_handle_spy(channel)
    await channel._on_message(room, _thread_event("Hello", "$reply1", "$root1"))
    assert len(handled) == 1
    metadata = handled[0]["metadata"]
    assert metadata["thread_root_event_id"] == "$root1"
    assert metadata["thread_reply_to_event_id"] == "$reply1"
    assert metadata["event_id"] == "$reply1"
    assert metadata["message_id"] == "$reply1"
    assert handled[0]["session_key"] == "matrix:!room:matrix.org:thread:$root1"

    # Separate threads in the same room maintain independent session keys.
    channel, _ = _make_channel()
    handled = _attach_handle_spy(channel)
    await channel._on_message(room, _thread_event("Plan the wedding", "$reply1", "$root1"))
    await channel._on_message(room, _thread_event("Pick a gift", "$reply2", "$root1"))
    await channel._on_message(room, _thread_event("/new", "$reply3", "$root2"))
    assert [message["chat_id"] for message in handled] == [
        "!room:matrix.org",
        "!room:matrix.org",
        "!room:matrix.org",
    ]
    assert [message["session_key"] for message in handled] == [
        "matrix:!room:matrix.org:thread:$root1",
        "matrix:!room:matrix.org:thread:$root1",
        "matrix:!room:matrix.org:thread:$root2",
    ]
    assert handled[2]["content"] == "/new"

    # Room-level non-threaded event sets message_id/event_id and leaves session_key None.
    channel, _ = _make_channel()
    handled = _attach_handle_spy(channel)
    await channel._on_message(
        room,
        SimpleNamespace(
            sender="@alice:matrix.org",
            body="Hello",
            event_id="$room1",
            source={"content": {}},
        ),
    )
    assert len(handled) == 1
    assert handled[0]["session_key"] is None
    metadata = handled[0]["metadata"]
    assert metadata["event_id"] == "$room1"
    assert metadata["message_id"] == "$room1"
    assert "thread_root_event_id" not in metadata


@pytest.mark.asyncio
async def test_on_media_message_download_threading_and_decryption(monkeypatch, tmp_path) -> None:
    room = SimpleNamespace(room_id="!room:matrix.org", display_name="Test room", member_count=2)

    # Plain image attachment downloads, writes bytes, sets metadata and typing.
    plain_dir = tmp_path / "plain"
    plain_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.matrix.runtime.get_data_dir", lambda: plain_dir)
        channel, client = _make_channel()
        client.download_bytes = b"image"

        async def _download_media_bytes(mxc_url: str, limit_bytes: int) -> bytes:
            client.download_calls.append(mxc_url)
            assert limit_bytes >= len(client.download_bytes)
            return client.download_bytes

        mp.setattr(channel, "_download_media_bytes", _download_media_bytes)
        handled = _attach_handle_spy(channel)
        event = SimpleNamespace(
            sender="@alice:matrix.org",
            body="photo.png",
            url="mxc://example.org/mediaid",
            event_id="$event1",
            source={
                "content": {
                    "msgtype": "m.image",
                    "info": {"mimetype": "image/png", "size": 5},
                }
            },
        )
        await channel._on_media_message(room, event)

        assert len(client.download_calls) == 1
        assert len(handled) == 1
        assert client.typing_calls == [("!room:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]
        media_paths = handled[0]["media"]
        assert isinstance(media_paths, list) and len(media_paths) == 1
        media_path = Path(media_paths[0])
        assert media_path.is_file()
        assert media_path.read_bytes() == b"image"
        attachments = handled[0]["metadata"]["attachments"]
        assert isinstance(attachments, list) and len(attachments) == 1
        assert attachments[0]["type"] == "image"
        assert attachments[0]["mxc_url"] == "mxc://example.org/mediaid"
        assert attachments[0]["path"] == str(media_path)
        assert "[attachment: " in handled[0]["content"]

    # Threaded media event preserves thread metadata and thread session key.
    thread_dir = tmp_path / "threaded"
    thread_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.matrix.runtime.get_data_dir", lambda: thread_dir)
        channel, _ = _make_channel()
        downloads: list[tuple[str, int]] = []

        async def _download_threaded(mxc_url: str, limit_bytes: int) -> bytes:
            downloads.append((mxc_url, limit_bytes))
            return b"image"

        mp.setattr(channel, "_download_media_bytes", _download_threaded)
        handled = _attach_handle_spy(channel)
        event = SimpleNamespace(
            sender="@alice:matrix.org",
            body="photo.png",
            url="mxc://example.org/mediaid",
            event_id="$event1",
            source={
                "content": {
                    "msgtype": "m.image",
                    "info": {"mimetype": "image/png", "size": 5},
                    "m.relates_to": {
                        "rel_type": "m.thread",
                        "event_id": "$root1",
                    },
                }
            },
        )
        await channel._on_media_message(room, event)

        assert len(downloads) == 1
        assert downloads[0][0] == "mxc://example.org/mediaid"
        assert downloads[0][1] >= len(b"image")
        assert len(handled) == 1
        media_paths = handled[0]["media"]
        assert len(media_paths) == 1
        assert Path(media_paths[0]).read_bytes() == b"image"
        metadata = handled[0]["metadata"]
        assert metadata["attachments"][0]["path"] == media_paths[0]
        assert metadata["thread_root_event_id"] == "$root1"
        assert metadata["thread_reply_to_event_id"] == "$event1"
        assert metadata["event_id"] == "$event1"
        assert handled[0]["session_key"] == "matrix:!room:matrix.org:thread:$root1"

    # Encrypted media attachment is decrypted before writing.
    enc_dir = tmp_path / "encrypted"
    enc_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.matrix.runtime.get_data_dir", lambda: enc_dir)
        mp.setattr(
            matrix_module,
            "decrypt_attachment",
            lambda ciphertext, key, sha256, iv: b"plain",
        )
        channel, client = _make_channel()
        client.download_bytes = b"cipher"

        async def _download_cipher(mxc_url: str, limit_bytes: int) -> bytes:
            client.download_calls.append(mxc_url)
            assert limit_bytes >= len(client.download_bytes)
            return client.download_bytes

        mp.setattr(channel, "_download_media_bytes", _download_cipher)
        handled = _attach_handle_spy(channel)
        event = SimpleNamespace(
            sender="@alice:matrix.org",
            body="secret.txt",
            url="mxc://example.org/encrypted",
            event_id="$event4",
            key={"k": "key"},
            hashes={"sha256": "hash"},
            iv="iv",
            source={"content": {"msgtype": "m.file", "info": {"size": 6}}},
        )
        await channel._on_media_message(room, event)

        assert len(handled) == 1
        assert Path(handled[0]["media"][0]).read_bytes() == b"plain"
        attachment = handled[0]["metadata"]["attachments"][0]
        assert attachment["encrypted"] is True
        assert attachment["size_bytes"] == 5


@pytest.mark.asyncio
async def test_on_media_message_size_limits_and_errors(monkeypatch, tmp_path) -> None:
    room = SimpleNamespace(room_id="!room:matrix.org", display_name="Test room", member_count=2)

    # Local declared size limit and smaller server limit both reject before download.
    for idx, (max_bytes, server_limit, declared_size, event_id) in enumerate(
        [
            (3, None, 10, "$event2"),
            (10, 3, 5, "$event2_server"),
        ]
    ):
        case_dir = tmp_path / f"limit_{idx}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.channels.matrix.runtime.get_data_dir", lambda: case_dir)
            channel, client = _make_channel(max_media_bytes=max_bytes)
            client.content_repository_config_response = SimpleNamespace(upload_size=server_limit)
            handled = _attach_handle_spy(channel)
            event = SimpleNamespace(
                sender="@alice:matrix.org",
                body="large.bin",
                url="mxc://example.org/large",
                event_id=event_id,
                source={"content": {"msgtype": "m.file", "info": {"size": declared_size}}},
            )
            await channel._on_media_message(room, event)

            assert client.download_calls == [], event_id
            assert len(handled) == 1
            assert handled[0]["media"] == []
            assert handled[0]["metadata"]["attachments"] == []
            assert "[attachment: large.bin - too large]" in handled[0]["content"]

    # Download returning None produces download failed marker.
    dl_err_dir = tmp_path / "dl_err"
    dl_err_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.matrix.runtime.get_data_dir", lambda: dl_err_dir)
        channel, client = _make_channel()

        async def _download_none(mxc_url: str, _limit_bytes: int):
            client.download_calls.append(mxc_url)
            return None

        mp.setattr(channel, "_download_media_bytes", _download_none)
        handled = _attach_handle_spy(channel)
        event = SimpleNamespace(
            sender="@alice:matrix.org",
            body="photo.png",
            url="mxc://example.org/mediaid",
            event_id="$event3",
            source={"content": {"msgtype": "m.image", "info": {"size": 5}}},
        )
        await channel._on_media_message(room, event)

        assert len(client.download_calls) == 1
        assert len(handled) == 1
        assert handled[0]["media"] == []
        assert handled[0]["metadata"]["attachments"] == []
        assert "[attachment: photo.png - download failed]" in handled[0]["content"]

    # Decryption failure produces download failed marker.
    dec_err_dir = tmp_path / "dec_err"
    dec_err_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.matrix.runtime.get_data_dir", lambda: dec_err_dir)

        def _raise_decrypt(*args, **kwargs):
            raise matrix_module.EncryptionError("boom")

        mp.setattr(matrix_module, "decrypt_attachment", _raise_decrypt)
        channel, client = _make_channel()
        client.download_bytes = b"cipher"

        async def _download_cipher(mxc_url: str, limit_bytes: int) -> bytes:
            client.download_calls.append(mxc_url)
            assert limit_bytes >= len(client.download_bytes)
            return client.download_bytes

        mp.setattr(channel, "_download_media_bytes", _download_cipher)
        handled = _attach_handle_spy(channel)
        event = SimpleNamespace(
            sender="@alice:matrix.org",
            body="secret.txt",
            url="mxc://example.org/encrypted",
            event_id="$event5",
            key={"k": "key"},
            hashes={"sha256": "hash"},
            iv="iv",
            source={"content": {"msgtype": "m.file", "info": {"size": 6}}},
        )
        await channel._on_media_message(room, event)

        assert len(handled) == 1
        assert handled[0]["media"] == []
        assert handled[0]["metadata"]["attachments"] == []
        assert "[attachment: secret.txt - download failed]" in handled[0]["content"]


@pytest.mark.asyncio
async def test_fetch_media_attachment_size_validation_and_streaming_cap(
    monkeypatch, tmp_path
) -> None:
    # Missing, boolean, or oversized declared sizes are rejected before download.
    invalid_contents = [
        ("missing_size", {"msgtype": "m.file"}),
        ("bool_size", {"msgtype": "m.file", "info": {"size": True}}),
        ("oversized", {"msgtype": "m.file", "info": {"size": 9}}),
    ]
    for label, content in invalid_contents:
        case_dir = tmp_path / label
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            channel, _ = _make_channel(max_media_bytes=8, homeserver="https://matrix.org")
            mp.setattr("nanobot.channels.matrix.runtime.get_media_dir", lambda _name: case_dir)

            async def _download_should_not_run(*_args, **_kwargs):
                raise AssertionError(f"download should be rejected before fetching bytes ({label})")

            mp.setattr(channel, "_download_media_bytes", _download_should_not_run)
            event = SimpleNamespace(
                sender="@alice:matrix.org",
                event_id="$event1",
                body="payload.bin",
                url="mxc://example.org/media",
                source={"content": content},
            )
            attachment, marker = await channel._fetch_media_attachment(event)
            assert attachment is None, label
            assert marker == "[attachment: payload.bin - too large]", label

    # Streaming size overflow maps _MediaTooLargeError to too-large marker.
    stream_dir = tmp_path / "streaming_cap"
    stream_dir.mkdir()
    with monkeypatch.context() as mp:
        channel, client = _make_channel(max_media_bytes=8, homeserver="https://matrix.org")
        mp.setattr("nanobot.channels.matrix.runtime.get_media_dir", lambda _name: stream_dir)

        async def _download_too_large(_mxc_url: str, _limit_bytes: int):
            raise matrix_module._MediaTooLargeError

        mp.setattr(channel, "_download_media_bytes", _download_too_large)
        event = SimpleNamespace(
            sender="@alice:matrix.org",
            event_id="$event1",
            body="payload.bin",
            url="mxc://example.org/media",
            source={"content": {"msgtype": "m.file", "info": {"size": 8}}},
        )
        attachment, marker = await channel._fetch_media_attachment(event)
        assert attachment is None
        assert marker == "[attachment: payload.bin - too large]"
        assert client.room_send_calls == []


@pytest.mark.asyncio
async def test_send_media_upload_encryption_and_plain_options(tmp_path) -> None:
    # Plain upload streams file-like provider and sends file event then text body.
    channel, client = _make_channel()
    plain_file = tmp_path / "test.txt"
    plain_file.write_text("hello", encoding="utf-8")
    await channel.send(
        OutboundMessage(
            channel="matrix",
            chat_id="!room:matrix.org",
            content="Please review.",
            media=[str(plain_file)],
        )
    )
    assert len(client.upload_calls) == 1
    assert not isinstance(client.upload_calls[0]["data_provider"], (bytes, bytearray))
    assert hasattr(client.upload_calls[0]["data_provider"], "read")
    assert client.upload_calls[0]["filename"] == "test.txt"
    assert client.upload_calls[0]["filesize"] == 5
    assert len(client.room_send_calls) == 2
    assert client.room_send_calls[0]["content"]["msgtype"] == "m.file"
    assert client.room_send_calls[0]["content"]["url"] == "mxc://example.org/uploaded"
    assert client.room_send_calls[1]["content"]["body"] == "Please review."

    # Encrypted room uploads encrypted media payload without plaintext url field.
    channel, client = _make_channel(e2ee_enabled=True)
    client.rooms["!encrypted:matrix.org"] = SimpleNamespace(encrypted=True)
    secret_file = tmp_path / "secret.txt"
    secret_file.write_text("topsecret", encoding="utf-8")
    await channel.send(
        OutboundMessage(
            channel="matrix",
            chat_id="!encrypted:matrix.org",
            content="",
            media=[str(secret_file)],
        )
    )
    assert len(client.upload_calls) == 1
    assert client.upload_calls[0]["encrypt"] is True
    assert len(client.room_send_calls) == 1
    enc_content = client.room_send_calls[0]["content"]
    assert enc_content["msgtype"] == "m.file"
    assert "file" in enc_content
    assert "url" not in enc_content
    assert enc_content["file"]["url"] == "mxc://example.org/uploaded"
    assert enc_content["file"]["hashes"]["sha256"] == "hash"

    # Literal [attachment: ...] marker in content without media is sent as plain text.
    channel, client = _make_channel()
    missing_path = tmp_path / "missing.txt"
    await channel.send(
        OutboundMessage(
            channel="matrix",
            chat_id="!room:matrix.org",
            content=f"[attachment: {missing_path}]",
        )
    )
    assert client.upload_calls == []
    assert len(client.room_send_calls) == 1
    assert client.room_send_calls[0]["content"]["body"] == f"[attachment: {missing_path}]"

    # E2EE disabled omits ignore_unverified_devices kwarg on room_send.
    channel, client = _make_channel(e2ee_enabled=False)
    await channel.send(OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content="Hi"))
    assert len(client.room_send_calls) == 1
    assert "ignore_unverified_devices" not in client.room_send_calls[0]


@pytest.mark.asyncio
async def test_send_media_restrictions_limits_and_error_reporting(tmp_path) -> None:
    # Workspace restriction blocks attachment outside workspace.
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    external_file = tmp_path / "external.txt"
    external_file.write_text("outside", encoding="utf-8")
    channel = MatrixChannel(
        _make_config(), MessageBus(), restrict_to_workspace=True, workspace=workspace
    )
    client = _FakeAsyncClient("", "", "", None)
    channel.client = client
    await channel.send(
        OutboundMessage(
            channel="matrix",
            chat_id="!room:matrix.org",
            content="",
            media=[str(external_file)],
        )
    )
    assert client.upload_calls == []
    assert len(client.room_send_calls) == 1
    assert client.room_send_calls[0]["content"]["body"] == "[attachment: external.txt - upload failed]"

    # Upload exception logs error and appends failure notice to body.
    channel, client = _make_channel()
    channel.logger = MagicMock()
    client.raise_on_upload = True
    broken_file = tmp_path / "broken.txt"
    broken_file.write_text("hello", encoding="utf-8")
    await channel.send(
        OutboundMessage(
            channel="matrix",
            chat_id="!room:matrix.org",
            content="Please review.",
            media=[str(broken_file)],
        )
    )
    assert len(client.upload_calls) == 0
    assert len(client.room_send_calls) == 1
    assert (
        client.room_send_calls[0]["content"]["body"]
        == "Please review.\n[attachment: broken.txt - upload failed]"
    )
    channel.logger.opt.assert_called_once_with(exception=True)
    channel.logger.opt.return_value.error.assert_called_once_with(
        "Matrix media upload failed for {}", "broken.txt"
    )

    # Attachment room_send exception logs room_id and returns failure marker.
    channel, client = _make_channel()
    channel.logger = MagicMock()
    client.raise_on_send = True
    report_file = tmp_path / "report.txt"
    report_file.write_text("hello", encoding="utf-8")
    failure = await channel._upload_and_send_attachment(
        room_id="!room:matrix.org", path=report_file, limit_bytes=1024
    )
    assert failure == "[attachment: report.txt - upload failed]"
    channel.logger.opt.assert_called_once_with(exception=True)
    channel.logger.opt.return_value.error.assert_called_once_with(
        "Matrix room content send failed for room_id={}",
        "!room:matrix.org",
    )

    # Server upload limit smaller than local limit blocks upload as too large.
    channel, client = _make_channel(max_media_bytes=10)
    client.content_repository_config_response = SimpleNamespace(upload_size=3)
    tiny_file = tmp_path / "tiny.txt"
    tiny_file.write_text("hello", encoding="utf-8")
    await channel.send(
        OutboundMessage(
            channel="matrix", chat_id="!room:matrix.org", content="", media=[str(tiny_file)]
        )
    )
    assert client.upload_calls == []
    assert len(client.room_send_calls) == 1
    assert client.room_send_calls[0]["content"]["body"] == "[attachment: tiny.txt - too large]"

    # Zero max_media_bytes blocks even empty attachments.
    channel, client = _make_channel(max_media_bytes=0)
    empty_file = tmp_path / "empty.txt"
    empty_file.write_bytes(b"")
    await channel.send(
        OutboundMessage(
            channel="matrix", chat_id="!room:matrix.org", content="", media=[str(empty_file)]
        )
    )
    assert client.upload_calls == []
    assert len(client.room_send_calls) == 1
    assert client.room_send_calls[0]["content"]["body"] == "[attachment: empty.txt - too large]"


@pytest.mark.asyncio
async def test_send_noop_content_and_room_send_responses(monkeypatch) -> None:
    # Empty and whitespace-only progress messages do not invoke room_send.
    for content in ("", "   \n\n  "):
        channel, client = _make_channel()
        await channel.send(
            OutboundMessage(
                channel="matrix",
                chat_id="!room:matrix.org",
                content=content,
                event=ProgressEvent(content=content) if content else ProgressEvent(),
            )
        )
        assert client.room_send_calls == [], repr(content)

    # _send_room_content returns the underlying room_send response.
    channel, client = _make_channel()
    result = await channel._send_room_content(
        "!test_room:matrix.org", {"msgtype": "m.text", "body": "Hello World"}
    )
    assert result is client.room_send_response

    # RoomSendError response raises RuntimeError with server message.
    channel, client = _make_channel()
    client.room_send_response = _FakeRoomSendError()
    monkeypatch.setattr(matrix_module, "RoomSendError", _FakeRoomSendError)
    with pytest.raises(RuntimeError, match="temporary homeserver failure"):
        await channel.send(
            OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content="hello")
        )


@pytest.mark.asyncio
async def test_send_reply_and_thread_relations() -> None:
    expected_thread_rel = {
        "rel_type": "m.thread",
        "event_id": "$root1",
        "m.in_reply_to": {"event_id": "$reply1"},
        "is_falling_back": True,
    }

    # Room-level reply respects reply_to_message across valid metadata shapes.
    for reply_to_message in (True, False):
        for metadata in (
            {"message_id": "$user1", "event_id": "$user1"},
            {"event_id": "$user1"},
            {"message_id": "$user1", "event_id": "$older"},
        ):
            channel, client = _make_channel(reply_to_message=reply_to_message)
            await channel.send(
                OutboundMessage(
                    channel="matrix",
                    chat_id="!room:matrix.org",
                    content="Hi",
                    metadata=metadata,
                )
            )
            content = client.room_send_calls[0]["content"]
            assert content["body"] == "Hi"
            if reply_to_message:
                assert content["m.relates_to"] == {"m.in_reply_to": {"event_id": "$user1"}}, metadata
            else:
                assert "m.relates_to" not in content, metadata

    # Missing/invalid reply target stays top-level.
    for metadata in ({}, {"message_id": ""}, {"event_id": 123}):
        channel, client = _make_channel()
        await channel.send(
            OutboundMessage(
                channel="matrix",
                chat_id="!room:matrix.org",
                content="Hi",
                metadata=metadata,
            )
        )
        assert "m.relates_to" not in client.room_send_calls[0]["content"], metadata

    # Thread metadata sets m.thread relation.
    channel, client = _make_channel()
    await channel.send(
        OutboundMessage(
            channel="matrix",
            chat_id="!room:matrix.org",
            content="Hi",
            metadata={
                "thread_root_event_id": "$root1",
                "thread_reply_to_event_id": "$reply1",
            },
        )
    )
    assert client.room_send_calls[0]["content"]["m.relates_to"] == expected_thread_rel

    # Thread relation takes precedence over plain reply regardless of reply_to_message.
    for reply_to_message in (True, False):
        channel, client = _make_channel(reply_to_message=reply_to_message)
        await channel.send(
            OutboundMessage(
                channel="matrix",
                chat_id="!room:matrix.org",
                content="Hi",
                metadata={
                    "message_id": "$user1",
                    "event_id": "$user1",
                    "thread_root_event_id": "$root1",
                    "thread_reply_to_event_id": "$reply1",
                },
            )
        )
        assert client.room_send_calls[0]["content"]["m.relates_to"] == expected_thread_rel, (
            reply_to_message
        )


@pytest.mark.asyncio
async def test_send_attachment_reply_and_thread_relations(monkeypatch, tmp_path) -> None:
    # Attachment + caption respect reply_to_message in both plain and encrypted rooms.
    for idx, (encrypted, reply_to_message) in enumerate(
        [(False, True), (False, False), (True, True), (True, False)]
    ):
        case_dir = tmp_path / f"case_{idx}"
        case_dir.mkdir()
        channel, client = _make_channel(
            e2ee_enabled=encrypted, reply_to_message=reply_to_message
        )
        client.rooms["!room:matrix.org"] = SimpleNamespace(encrypted=encrypted)
        file_path = case_dir / "result.txt"
        file_path.write_text("result", encoding="utf-8")

        await channel.send(
            OutboundMessage(
                channel="matrix",
                chat_id="!room:matrix.org",
                content="Result",
                media=[str(file_path)],
                metadata={"message_id": "$user"},
            )
        )
        assert client.upload_calls[0]["encrypt"] is encrypted, (encrypted, reply_to_message)
        assert len(client.room_send_calls) == 2
        for call in client.room_send_calls:
            if reply_to_message:
                assert call["content"]["m.relates_to"] == {"m.in_reply_to": {"event_id": "$user"}}
            else:
                assert "m.relates_to" not in call["content"]

    # Thread relation is forwarded to _upload_and_send_attachment regardless of reply_to_message.
    for reply_to_message in (True, False):
        with monkeypatch.context() as mp:
            channel, _ = _make_channel(reply_to_message=reply_to_message)
            channel._server_upload_limit_checked = True
            channel._server_upload_limit_bytes = None
            captured: dict[str, object] = {}

            async def _fake_upload_and_send_attachment(
                *,
                room_id: str,
                path: Path,
                limit_bytes: int,
                relates_to: dict[str, object] | None = None,
            ) -> str | None:
                captured["relates_to"] = relates_to
                return None

            mp.setattr(channel, "_upload_and_send_attachment", _fake_upload_and_send_attachment)
            await channel.send(
                OutboundMessage(
                    channel="matrix",
                    chat_id="!room:matrix.org",
                    content="Hi",
                    media=["/tmp/fake.txt"],
                    metadata={
                        "thread_root_event_id": "$root1",
                        "thread_reply_to_event_id": "$reply1",
                    },
                )
            )
            assert captured["relates_to"] == {
                "rel_type": "m.thread",
                "event_id": "$root1",
                "m.in_reply_to": {"event_id": "$reply1"},
                "is_falling_back": True,
            }, reply_to_message


@pytest.mark.asyncio
async def test_message_tool_scopes_reply_to_source_room(tmp_path) -> None:
    from nanobot.agent.tools.context import RequestContext, request_context
    from nanobot.agent.tools.message import MessageTool

    cases = [
        (False, "!source:example.org"),
        (False, "!other:example.org"),
        (True, "!source:example.org"),
        (True, "!other:example.org"),
    ]
    for idx, (use_request_context, target) in enumerate(cases):
        case_dir = tmp_path / f"case_{idx}"
        case_dir.mkdir()
        channel, client = _make_channel()
        tool = MessageTool(
            channel.send,
            default_channel="matrix",
            default_chat_id="!source:example.org",
            default_message_id="$user",
            workspace=case_dir,
        )
        tool._fallback_metadata = {"message_id": "$user", "event_id": "$user"}
        context = RequestContext(
            channel="matrix",
            chat_id="!source:example.org",
            message_id="$user",
            metadata={"message_id": "$user", "event_id": "$user"},
        )
        with request_context(context) if use_request_context else nullcontext():
            await tool.execute("Result", channel="matrix", chat_id=target)

        assert client.room_send_calls[-1]["room_id"] == target
        content = client.room_send_calls[-1]["content"]
        if target == "!source:example.org":
            assert content["m.relates_to"] == {"m.in_reply_to": {"event_id": "$user"}}, (
                use_request_context,
                target,
            )
        else:
            assert "m.relates_to" not in content, (use_request_context, target)


@pytest.mark.asyncio
async def test_send_markdown_rendering_sanitization_and_fallback(monkeypatch) -> None:
    # Headings, task list, and tables produce Matrix HTML formatted_body.
    channel, client = _make_channel()
    markdown_text = "# Headline\n\n- [x] done\n\n| A | B |\n| - | - |\n| 1 | 2 |"
    await channel.send(
        OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content=markdown_text)
    )
    content = client.room_send_calls[0]["content"]
    assert content["msgtype"] == "m.text"
    assert content["body"] == markdown_text
    assert content["m.mentions"] == {}
    assert content["format"] == MATRIX_HTML_FORMAT
    assert "<h1>Headline</h1>" in str(content["formatted_body"])
    assert "<table>" in str(content["formatted_body"])
    assert "<li>[x] done</li>" in str(content["formatted_body"])

    # Inline URLs, superscript, and subscript render properly.
    channel, client = _make_channel()
    inline_md = "Visit https://example.com and x^2^ plus H~2~O."
    await channel.send(
        OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content=inline_md)
    )
    content = client.room_send_calls[0]["content"]
    assert content["msgtype"] == "m.text"
    assert content["body"] == inline_md
    assert content["m.mentions"] == {}
    assert content["format"] == MATRIX_HTML_FORMAT
    assert '<a href="https://example.com" rel="noopener noreferrer">' in str(
        content["formatted_body"]
    )
    assert "<sup>2</sup>" in str(content["formatted_body"])
    assert "<sub>2</sub>" in str(content["formatted_body"])

    # Disallowed link schemes are stripped.
    channel, client = _make_channel()
    await channel.send(
        OutboundMessage(
            channel="matrix", chat_id="!room:matrix.org", content="[click](javascript:alert(1))"
        )
    )
    formatted_body = str(client.room_send_calls[0]["content"]["formatted_body"])
    assert "javascript:" not in formatted_body
    assert "<a" in formatted_body
    assert "href=" not in formatted_body

    # HTML cleaner strips script tags and inline event handlers.
    dirty_html = '<a href="https://example.com" onclick="evil()">x</a><script>alert(1)</script>'
    cleaned_html = matrix_module.MATRIX_HTML_CLEANER.clean(dirty_html)
    assert "<script" not in cleaned_html
    assert "onclick=" not in cleaned_html
    assert '<a href="https://example.com"' in cleaned_html

    # Only mxc:// image sources are preserved.
    channel, client = _make_channel()
    await channel.send(
        OutboundMessage(
            channel="matrix",
            chat_id="!room:matrix.org",
            content="![ok](mxc://example.org/mediaid) ![no](https://example.com/a.png)",
        )
    )
    formatted_body = str(client.room_send_calls[0]["content"]["formatted_body"])
    assert 'src="mxc://example.org/mediaid"' in formatted_body
    assert 'src="https://example.com/a.png"' not in formatted_body

    # Plain text without markdown stays plaintext only.
    channel, client = _make_channel()
    plain_text = "just a normal sentence without markdown markers"
    await channel.send(
        OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content=plain_text)
    )
    assert client.room_send_calls[0]["content"] == {
        "msgtype": "m.text",
        "body": plain_text,
        "m.mentions": {},
    }

    # Markdown renderer exception falls back to plaintext.
    with monkeypatch.context() as mp:
        channel, client = _make_channel()

        def _raise(text: str) -> str:
            raise RuntimeError("boom")

        mp.setattr(matrix_module, "MATRIX_MARKDOWN", _raise)
        await channel.send(
            OutboundMessage(channel="matrix", chat_id="!room:matrix.org", content="# Headline")
        )
        assert client.room_send_calls[0]["content"] == {
            "msgtype": "m.text",
            "body": "# Headline",
            "m.mentions": {},
        }


def test_build_matrix_text_content_variants() -> None:
    assert _build_matrix_text_content("Hello, World!") == {
        "msgtype": "m.text",
        "body": "Hello, World!",
        "m.mentions": {},
    }

    md_text = "*Hello* **World**"
    md_result = _build_matrix_text_content(md_text)
    assert "msgtype" in md_result
    assert md_result["body"] == md_text
    assert md_result["format"] == "org.matrix.custom.html"
    assert isinstance(md_result["formatted_body"], str)
    assert len(md_result["formatted_body"]) > 0

    event_id = "$8E2XVyINbEhcuAxvxd1d9JhQosNPzkVoU8TrbCAvyHo"
    edit_result = _build_matrix_text_content("Updated message", event_id)
    assert "msgtype" in edit_result
    assert "body" in edit_result
    assert edit_result["m.new_content"]["body"] == "Updated message"
    assert edit_result["m.relates_to"]["rel_type"] == "m.replace"
    assert edit_result["m.relates_to"]["event_id"] == event_id

    relates_to = {
        "rel_type": "m.thread",
        "event_id": "$root1",
        "m.in_reply_to": {"event_id": "$reply1"},
        "is_falling_back": True,
    }
    thread_edit = _build_matrix_text_content("Updated message", "event-1", relates_to)
    assert thread_edit["m.relates_to"] == {
        "rel_type": "m.replace",
        "event_id": "event-1",
    }
    assert thread_edit["m.new_content"]["m.relates_to"] == relates_to


def test_build_matrix_text_content_with_event_id_preserves_html_formatting() -> None:
    """HTML formatting for edits should be repeated inside m.new_content."""
    result = _build_matrix_text_content("**Updated** message", "event-1")

    assert result["m.new_content"] == {
        "body": "**Updated** message",
        "msgtype": "m.text",
        "format": MATRIX_HTML_FORMAT,
        "formatted_body": "<p><strong>Updated</strong> message</p>",
    }


@pytest.mark.asyncio
async def test_send_delta_buffering_editing_merging_and_stream_ids(monkeypatch) -> None:
    event_id = "$8E2XVyINbEhcuAxvxd1d9JhQosNPzkVoU8TrbCAvyHo"

    # Initial delta creates buffer and sends initial message.
    channel, client = _make_channel()
    client.room_send_response.event_id = event_id
    await channel.send_delta("!room:matrix.org", "Hello")
    assert "!room:matrix.org" in channel._stream_bufs
    buf = channel._stream_bufs["!room:matrix.org"]
    assert buf.text == "Hello"
    assert buf.event_id == event_id
    assert len(client.room_send_calls) == 1
    assert client.room_send_calls[0]["content"]["body"] == "Hello"

    # Subsequent delta before edit interval appends without sending.
    with monkeypatch.context() as mp:
        channel, client = _make_channel()
        client.room_send_response.event_id = event_id
        mp.setattr(channel, "monotonic_time", lambda: 100.0)
        await channel.send_delta("!room:matrix.org", "Hello")
        assert len(client.room_send_calls) == 1
        await channel.send_delta("!room:matrix.org", " world")
        assert len(client.room_send_calls) == 1
        buf = channel._stream_bufs["!room:matrix.org"]
        assert buf.text == "Hello world"
        assert buf.event_id == event_id

    # Delta after edit interval sends m.replace edit.
    with monkeypatch.context() as mp:
        channel, client = _make_channel()
        client.room_send_response.event_id = event_id
        times = [108.0, 106.0, 104.0, 102.0, 100.0]
        mp.setattr(channel, "monotonic_time", lambda: times and times.pop())
        await channel.send_delta("!room:matrix.org", "Hello")
        await channel.send_delta("!room:matrix.org", " world")
        assert len(client.room_send_calls) == 2
        first_content = client.room_send_calls[0]["content"]
        second_content = client.room_send_calls[1]["content"]
        assert first_content["body"] == "Hello"
        assert "m.relates_to" not in first_content
        assert second_content["body"] == "Hello world"
        assert second_content["m.relates_to"] == {
            "rel_type": "m.replace",
            "event_id": event_id,
        }

    # stream_end replaces existing message, clears buffer, and clears typing.
    channel, client = _make_channel()
    channel._stream_bufs["!room:matrix.org"] = matrix_module._StreamBuf(
        text="Final text", event_id="event-1", last_edit=100.0
    )
    await channel.send_delta("!room:matrix.org", "", stream_end=True)
    assert "!room:matrix.org" not in channel._stream_bufs
    assert client.typing_calls[-1] == ("!room:matrix.org", False, TYPING_NOTICE_TIMEOUT_MS)
    assert len(client.room_send_calls) == 1
    assert client.room_send_calls[0]["content"]["body"] == "Final text"
    assert client.room_send_calls[0]["content"]["m.relates_to"] == {
        "rel_type": "m.replace",
        "event_id": "event-1",
    }

    # stream_end with merge_next=True appends and keeps buffer open without sending.
    channel, client = _make_channel()
    channel._stream_bufs["!room:matrix.org"] = matrix_module._StreamBuf(
        text="first-", event_id="event-1", last_edit=100.0
    )
    channel.monotonic_time = lambda: 100.1
    await channel.send_delta("!room:matrix.org", "boundary", stream_end=True, merge_next=True)
    assert channel._stream_bufs["!room:matrix.org"].text == "first-boundary"
    assert client.room_send_calls == []

    # Distinct stream_ids in the same room edit independently.
    with monkeypatch.context() as mp:
        channel, client = _make_channel()
        event_ids = ["event-a", "event-b"]

        async def _send_room_content(room_id, content):
            client.room_send_calls.append({"room_id": room_id, "content": content})
            return SimpleNamespace(event_id=event_ids.pop(0) if event_ids else "event-final")

        mp.setattr(channel, "_send_room_content", _send_room_content)
        await channel.send_delta("!room:matrix.org", "A", stream_id="stream-a")
        await channel.send_delta("!room:matrix.org", "B", stream_id="stream-b")
        await channel.send_delta("!room:matrix.org", "1", stream_id="stream-a")
        await channel.send_delta("!room:matrix.org", "2", stream_id="stream-b")
        await channel.send_delta("!room:matrix.org", "", stream_id="stream-a", stream_end=True)
        await channel.send_delta("!room:matrix.org", "", stream_id="stream-b", stream_end=True)

        final_a = client.room_send_calls[-2]["content"]
        final_b = client.room_send_calls[-1]["content"]
        assert final_a["body"] == "A1"
        assert final_a["m.relates_to"]["event_id"] == "event-a"
        assert final_b["body"] == "B2"
        assert final_b["m.relates_to"]["event_id"] == "event-b"


@pytest.mark.asyncio
async def test_send_delta_thread_and_room_reply_relations(monkeypatch) -> None:
    expected_thread_rel = {
        "rel_type": "m.thread",
        "event_id": "$root1",
        "m.in_reply_to": {"event_id": "$reply1"},
        "is_falling_back": True,
    }

    # Threaded stream starts inside thread and keeps replace + thread relation on edits/final.
    for reply_to_message in (True, False):
        with monkeypatch.context() as mp:
            channel, client = _make_channel(reply_to_message=reply_to_message)
            client.room_send_response.event_id = "event-1"
            times = [104.0, 102.0, 100.0]
            mp.setattr(channel, "monotonic_time", lambda: times and times.pop())
            metadata = {
                "thread_root_event_id": "$root1",
                "thread_reply_to_event_id": "$reply1",
            }
            await channel.send_delta("!room:matrix.org", "Hello", metadata)
            assert client.room_send_calls[0]["content"]["m.relates_to"] == expected_thread_rel
            await channel.send_delta("!room:matrix.org", " world", metadata)
            await channel.send_delta("!room:matrix.org", "", metadata, stream_end=True)

            edit_content = client.room_send_calls[1]["content"]
            final_content = client.room_send_calls[2]["content"]
            assert client.room_send_calls[0]["content"]["m.relates_to"] == (
                edit_content["m.new_content"]["m.relates_to"]
            )
            for payload in (edit_content, final_content):
                assert payload["m.relates_to"] == {
                    "rel_type": "m.replace",
                    "event_id": "event-1",
                }, reply_to_message
                assert payload["m.new_content"]["m.relates_to"] == expected_thread_rel, (
                    reply_to_message
                )

    # Room-level reply stream edits the bot event and toggles m.in_reply_to by config.
    for reply_to_message in (True, False):
        with monkeypatch.context() as mp:
            channel, client = _make_channel(reply_to_message=reply_to_message)
            client.room_send_response.event_id = "$bot"
            times = iter([100.0, 102.0])
            mp.setattr(channel, "monotonic_time", lambda: next(times))
            metadata = {"message_id": "$user", "event_id": "$user"}

            await channel.send_delta("!source:example.org", "Hello", metadata)
            await channel.send_delta("!source:example.org", " world", metadata)
            await channel.send_delta("!source:example.org", "", metadata, stream_end=True)

            assert len(client.room_send_calls) == 3
            initial_content = client.room_send_calls[0]["content"]
            assert initial_content["body"] == "Hello"
            if reply_to_message:
                assert initial_content["m.relates_to"] == {"m.in_reply_to": {"event_id": "$user"}}
            else:
                assert "m.relates_to" not in initial_content
            for call in client.room_send_calls[1:]:
                assert call["content"]["m.relates_to"] == {
                    "rel_type": "m.replace",
                    "event_id": "$bot",
                }
                assert call["content"]["m.new_content"]["body"] == "Hello world"
                if reply_to_message:
                    assert call["content"]["m.new_content"]["m.relates_to"] == {
                        "m.in_reply_to": {"event_id": "$user"},
                    }
                else:
                    assert "m.relates_to" not in call["content"]["m.new_content"]


@pytest.mark.asyncio
async def test_send_delta_edge_cases_and_error_recovery(monkeypatch) -> None:
    # stream_end without an active buffer is a noop.
    channel, client = _make_channel()
    await channel.send_delta("!room:matrix.org", "", stream_end=True)
    assert client.room_send_calls == []
    assert client.typing_calls == []

    # Whitespace-only delta is buffered without sending.
    with monkeypatch.context() as mp:
        channel, _ = _make_channel()
        mp.setattr(channel, "monotonic_time", lambda: 100.0)
        await channel.send_delta("!room:matrix.org", "   ")
        assert "!room:matrix.org" in channel._stream_bufs
        assert channel._stream_bufs["!room:matrix.org"].text == "   "

    # Exception on initial send logs, clears buffer, raises, and allows subsequent recovery.
    with monkeypatch.context() as mp:
        channel, client = _make_channel()
        channel.logger = MagicMock()
        client.raise_on_send = True
        mp.setattr(channel, "monotonic_time", lambda: 100.0)
        with pytest.raises(RuntimeError, match="send failed"):
            await channel.send_delta(
                "!room:matrix.org", "Hello", {"room_id": "!room:matrix.org"}
            )
        assert "!room:matrix.org" not in channel._stream_bufs
        assert len(client.room_send_calls) == 1
        assert len(client.typing_calls) == 1
        channel.logger.opt.assert_called_once_with(exception=True)
        channel.logger.opt.return_value.error.assert_called_once_with(
            "Stream send/edit failed for chat_id={}", "!room:matrix.org"
        )
        client.raise_on_send = False
        await channel.send_delta("!room:matrix.org", "Hello")
        assert channel._stream_bufs["!room:matrix.org"].text == "Hello"

    # RoomSendError on initial delta raises without creating buffer.
    with monkeypatch.context() as mp:
        channel, client = _make_channel()
        client.room_send_response = _FakeRoomSendError()
        mp.setattr(matrix_module, "RoomSendError", _FakeRoomSendError)
        with pytest.raises(RuntimeError, match="temporary homeserver failure"):
            await channel.send_delta("!room:matrix.org", "Hello")
        assert "!room:matrix.org" not in channel._stream_bufs

    # RoomSendError on stream_end raises while preserving the existing buffer.
    with monkeypatch.context() as mp:
        channel, client = _make_channel()
        client.room_send_response = _FakeRoomSendError()
        mp.setattr(matrix_module, "RoomSendError", _FakeRoomSendError)
        channel._stream_bufs["!room:matrix.org"] = matrix_module._StreamBuf(
            text="Final text", event_id="event-1", last_edit=100.0
        )
        with pytest.raises(RuntimeError, match="temporary homeserver failure"):
            await channel.send_delta("!room:matrix.org", "", stream_end=True)
        assert channel._stream_bufs["!room:matrix.org"].text == "Final text"


@pytest.mark.asyncio
async def test_listen_buffer_bounds_truncation_and_dropped_notice() -> None:
    channel = MatrixChannel(_make_config(), MessageBus())
    for index in range(40):
        channel._buffer_listen_message("!r:matrix.org", f"@u{index}:matrix.org", f"m{index}")
    buffer = channel._listen_buffers["!r:matrix.org"]
    assert len(buffer) == matrix_module._LISTEN_BUFFER_MAX_MESSAGES
    assert buffer[0] == "@u10:matrix.org: m10"

    channel._buffer_listen_message("!fresh:matrix.org", "@u0:matrix.org", "x" * 2000)
    assert channel._listen_buffers["!fresh:matrix.org"][0] == f"@u0:matrix.org: {'x' * 500}"

    for index in range(20):
        channel._buffer_listen_message("!cap:matrix.org", f"@u{index}:matrix.org", "y" * 400)
    capped = channel._listen_buffers["!cap:matrix.org"]
    assert len(capped) < 20
    assert sum(len(entry) for entry in capped) <= matrix_module._LISTEN_BUFFER_MAX_CHARS

    # Dropped lines are noted once on mention and cleared afterward.
    bus = MessageBus()
    channel = MatrixChannel(_make_config(group_policy="listen"), bus)
    for index in range(34):
        channel._buffer_listen_message("!r:matrix.org", f"@u{index}:matrix.org", f"m{index}")
    room = SimpleNamespace(room_id="!r:matrix.org", member_count=3)
    await channel._on_message(room, _listen_event("what did we decide?", mentioned=True))
    question = await bus.consume_inbound()
    blocks = question.metadata[RUNTIME_CONTEXT_INPUT_META]
    assert len(blocks) == 1
    assert "[4 earlier messages not shown]" in blocks[0].content
    assert "@u0:matrix.org: m0" not in blocks[0].content
    assert "@u4:matrix.org: m4" in blocks[0].content
    await channel._on_message(room, _listen_event("anything else?", mentioned=True))
    assert RUNTIME_CONTEXT_INPUT_META not in (await bus.consume_inbound()).metadata


@pytest.mark.asyncio
async def test_listen_policy_routing_and_media_caption_buffering() -> None:
    room = SimpleNamespace(room_id="!room:matrix.org", display_name="Room", member_count=3)

    # Buffers plain group messages, serves transcript context on mention, then clears buffer.
    channel, client = _make_channel(group_policy="listen")
    calls = _attach_handle_spy(channel)
    plain = SimpleNamespace(
        sender="@alice:matrix.org", body="we were discussing the picnic", source={"content": {}}
    )
    await channel._on_message(room, plain)
    assert calls == []
    assert client.typing_calls == []
    assert channel._listen_buffers["!room:matrix.org"][-1] == (
        "@alice:matrix.org: we were discussing the picnic"
    )

    mention = SimpleNamespace(
        sender="@bob:matrix.org",
        body="what did we decide?",
        source={"content": {"m.mentions": {"user_ids": ["@bot:matrix.org"]}}},
    )
    await channel._on_message(room, mention)
    assert len(calls) == 1
    blocks = calls[0]["metadata"].get(RUNTIME_CONTEXT_INPUT_META)
    assert blocks is not None and len(blocks) == 1
    assert isinstance(blocks[0], RuntimeContextBlock)
    assert blocks[0].source == "matrix_room_transcript"
    assert "we were discussing the picnic" in blocks[0].content
    assert "!room:matrix.org" not in channel._listen_buffers
    assert client.typing_calls == [("!room:matrix.org", True, TYPING_NOTICE_TIMEOUT_MS)]

    await channel._on_message(room, mention)
    assert len(calls) == 2
    assert RUNTIME_CONTEXT_INPUT_META not in calls[1]["metadata"]

    # Denied sender is neither handled nor buffered.
    channel, _ = _make_channel(group_policy="listen", allow_from=[])
    calls = _attach_handle_spy(channel)
    await channel._on_message(
        room, SimpleNamespace(sender="@stranger:matrix.org", body="hello", source={"content": {}})
    )
    assert calls == []
    assert channel._listen_buffers == {}

    # Direct rooms bypass listen buffering.
    channel, _ = _make_channel(group_policy="listen")
    calls = _attach_handle_spy(channel)
    dm = SimpleNamespace(room_id="!dm:matrix.org", display_name="Alice & bot", member_count=2)
    await channel._on_message(
        dm, SimpleNamespace(sender="@alice:matrix.org", body="hi", source={"content": {}})
    )
    assert len(calls) == 1
    assert RUNTIME_CONTEXT_INPUT_META not in calls[0]["metadata"]
    assert channel._listen_buffers == {}

    # Open policy handles directly without buffering.
    channel, _ = _make_channel(group_policy="open")
    calls = _attach_handle_spy(channel)
    await channel._on_message(
        room, SimpleNamespace(sender="@alice:matrix.org", body="hi", source={"content": {}})
    )
    assert [entry["sender_id"] for entry in calls] == ["@alice:matrix.org"]
    assert channel._listen_buffers == {}

    # Media message under listen policy buffers its caption.
    channel = MatrixChannel(_make_config(group_policy="listen"), MessageBus())
    media_event = SimpleNamespace(
        sender="@alice:matrix.org",
        body="venue floor plan",
        event_id="$m1",
        url="mxc://example.org/media",
        source={"content": {"msgtype": "m.image", "info": {"size": 8}}},
    )
    await channel._on_media_message(room, media_event)
    assert channel._listen_buffers["!room:matrix.org"][-1] == (
        "@alice:matrix.org: venue floor plan"
    )


@pytest.mark.asyncio
async def test_listen_policy_command_and_slash_input_handling() -> None:
    room = SimpleNamespace(room_id="!room:matrix.org", member_count=3)

    # Control commands do not consume discussion context; next question receives it.
    for command in ("/status", "/model other", "/help extra", "/goal"):
        bus = MessageBus()
        channel = MatrixChannel(_make_config(group_policy="listen"), bus)
        await channel._on_message(room, _listen_event("the picnic is on Sunday"))

        await channel._on_message(room, _listen_event(command, mentioned=True))
        command_input = await bus.consume_inbound()
        assert command_input.content == command
        assert RUNTIME_CONTEXT_INPUT_META not in command_input.metadata, command

        await channel._on_message(room, _listen_event("what did we decide?", mentioned=True))
        question = await bus.consume_inbound()
        blocks = question.metadata[RUNTIME_CONTEXT_INPUT_META]
        assert "the picnic is on Sunday" in blocks[0].content, command
        assert "!room:matrix.org" not in channel._listen_buffers

    # Goal-with-args and slash-prefixed paths are treated as agent inputs and consume context.
    for content in ("/goal prepare a picnic plan", "/tmp/notes.md"):
        bus = MessageBus()
        channel = MatrixChannel(_make_config(group_policy="listen"), bus)
        await channel._on_message(room, _listen_event("the picnic is on Sunday"))

        await channel._on_message(room, _listen_event(content, mentioned=True))
        question = await bus.consume_inbound()
        assert question.content == content
        assert "the picnic is on Sunday" in question.metadata[RUNTIME_CONTEXT_INPUT_META][0].content
        assert "!room:matrix.org" not in channel._listen_buffers

    # /new clears discussion buffer without attaching it to either message.
    bus = MessageBus()
    channel = MatrixChannel(_make_config(group_policy="listen"), bus)
    await channel._on_message(room, _listen_event("old discussion"))
    await channel._on_message(room, _listen_event("/new", mentioned=True))
    command_input = await bus.consume_inbound()
    assert RUNTIME_CONTEXT_INPUT_META not in command_input.metadata
    await channel._on_message(room, _listen_event("new question", mentioned=True))
    question = await bus.consume_inbound()
    assert RUNTIME_CONTEXT_INPUT_META not in question.metadata


@pytest.mark.asyncio
async def test_listen_help_round_trip_does_not_consume_discussion(monkeypatch, tmp_path) -> None:
    from nanobot.providers.base import LLMProvider

    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")
    bus = MessageBus()
    channel = MatrixChannel(_make_config(group_policy="listen"), bus)
    room = SimpleNamespace(room_id="!room:matrix.org", member_count=3)
    provider = MagicMock(spec=LLMProvider)
    provider.get_default_model.return_value = "test-model"
    provider.generation = SimpleNamespace(max_tokens=4096, temperature=0.1, reasoning_effort=None)
    provider.estimate_prompt_tokens = MagicMock(return_value=(1000, "test"))
    provider.chat_stream_with_retry = AsyncMock()
    provider.aclose = AsyncMock()
    loop = make_agent_loop(
        bus=bus,
        provider=provider,
        workspace=tmp_path / "workspace",
        model="test-model",
        context_window_tokens=128000,
        session_ttl_minutes=0,
    )
    try:
        await channel._on_message(room, _listen_event("bring lunch to the picnic"))
        await channel._on_message(room, _listen_event("/help", mentioned=True))
        command_input = await bus.consume_inbound()
        response = await loop._process_message(command_input)
        assert response is not None
        client = _FakeAsyncClient("", "", "", None)
        channel.client = client
        await channel.send_command_result(response)
        (sent,) = client.room_send_calls
        assert sent["room_id"] == room.room_id
        assert "/help" in sent["content"]["body"]
        provider.chat_stream_with_retry.assert_not_awaited()
        session = await loop.sessions.state.get(command_input.session_key)
        assert session.get_history() == []

        await channel._on_message(room, _listen_event("what should I bring?", mentioned=True))
        question = await bus.consume_inbound()
        blocks = question.metadata[RUNTIME_CONTEXT_INPUT_META]
        assert "bring lunch to the picnic" in blocks[0].content
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_listen_media_error_and_control_command_preserve_context(
    monkeypatch, tmp_path
) -> None:
    room = SimpleNamespace(room_id="!room:matrix.org", member_count=3)

    # Media directory OSError preserves full discussion (including dropped count) for next question.
    err_dir = tmp_path / "media_err"
    err_dir.mkdir()
    media_dir = err_dir / "media"
    media_dir.mkdir()
    (media_dir / "matrix").write_text("blocks the media directory", encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", err_dir / "config.json")
        bus = MessageBus()
        channel, _ = _make_channel(bus=bus, group_policy="listen")
        mp.setattr(channel, "_download_media_bytes", AsyncMock(return_value=b"12345678"))
        for index in range(34):
            await channel._on_message(room, _listen_event(f"discussion {index}"))

        with pytest.raises(OSError):
            await channel._on_media_message(
                room, _listen_event("picnic.png", mentioned=True, msgtype="m.image")
            )
        assert bus.inbound_size == 0

        await channel._on_message(room, _listen_event("what did we decide?", mentioned=True))
        question = await bus.consume_inbound()
        block = question.metadata[RUNTIME_CONTEXT_INPUT_META][0]
        assert "[4 earlier messages not shown]" in block.content
        assert "@alice:matrix.org: discussion 4\n" in block.content
        assert "@alice:matrix.org: discussion 33" in block.content
        assert "!room:matrix.org" not in channel._listen_buffers

    # Media message with control command caption preserves discussion for next question.
    with monkeypatch.context() as mp:
        bus = MessageBus()
        channel = MatrixChannel(_make_config(group_policy="listen"), bus)
        marker = "[attachment: picture.png - download failed]"
        mp.setattr(channel, "_fetch_media_attachment", AsyncMock(return_value=(None, marker)))
        await channel._on_message(room, _listen_event("the picnic is on Sunday"))

        await channel._on_media_message(
            room, _listen_event("/help", mentioned=True, msgtype="m.image")
        )
        command_input = await bus.consume_inbound()
        assert command_input.content == f"/help\n{marker}"
        assert RUNTIME_CONTEXT_INPUT_META not in command_input.metadata

        await channel._on_message(room, _listen_event("what did we decide?", mentioned=True))
        question = await bus.consume_inbound()
        assert "the picnic is on Sunday" in question.metadata[RUNTIME_CONTEXT_INPUT_META][0].content
