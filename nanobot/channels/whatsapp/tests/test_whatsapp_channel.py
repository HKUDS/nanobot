from __future__ import annotations

import asyncio
import builtins
import mimetypes
import sys
import types
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

import nanobot.channels.whatsapp.runtime as whatsapp_module
from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.whatsapp.runtime import (
    WhatsAppChannel,
    _legacy_bridge_config_fields,
    _NeonizeAPI,
)
from nanobot.config.network import NetworkConfig


class _Proto:
    def __init__(self, **kwargs):
        self.__dict__.update(kwargs)

    def HasField(self, name: str) -> bool:  # noqa: N802 - protobuf compatibility
        return _is_set(getattr(self, name, None))

    def ListFields(self):  # noqa: N802 - protobuf compatibility
        return [
            (SimpleNamespace(name=name), value)
            for name, value in self.__dict__.items()
            if _is_set(value)
        ]


def _is_set(value) -> bool:
    if value is None:
        return False
    if isinstance(value, (str, bytes, list, tuple, dict, set)):
        return bool(value)
    return True


def _jid(user: str, server: str) -> _Proto:
    return _Proto(User=user, Server=server, IsEmpty=False)


def _event(
    *,
    message: _Proto,
    message_id: str = "m1",
    chat: _Proto | None = None,
    sender: _Proto | None = None,
    sender_alt: _Proto | None = None,
    is_group: bool = False,
    timestamp: int = 1,
    is_from_me: bool = False,
) -> _Proto:
    source = _Proto(
        Chat=chat or _jid("15551234567", "s.whatsapp.net"),
        Sender=sender,
        SenderAlt=sender_alt,
        IsGroup=is_group,
        IsFromMe=is_from_me,
    )
    return _Proto(
        Info=_Proto(ID=message_id, Timestamp=timestamp, MessageSource=source),
        Message=message,
    )


def _make_channel(config: dict | None = None) -> WhatsAppChannel:
    merged = {"enabled": True, "allowFrom": ["*"]}
    if config:
        merged.update(config)
    ch = WhatsAppChannel(merged, MagicMock())
    ch._started_at = 0
    return ch


def _make_send_client() -> SimpleNamespace:
    return SimpleNamespace(
        send_message=AsyncMock(),
        send_image=AsyncMock(),
        send_video=AsyncMock(),
        send_audio=AsyncMock(),
        send_document=AsyncMock(),
    )


def _patch_neonize_api(monkeypatch, detect_mime=None, detect_buffer=None) -> None:
    detect_mime = detect_mime or (
        lambda path, *, mime: mimetypes.guess_type(path)[0] or "application/octet-stream"
    )
    detect_buffer = detect_buffer or (lambda data, *, mime: "application/octet-stream")
    monkeypatch.setattr(
        whatsapp_module,
        "_NEONIZE_API",
        _NeonizeAPI(
            NewAClient=object,
            ConnectedEv=object(),
            DisconnectedEv=object(),
            MessageEv=object(),
            PairStatusEv=object(),
            build_jid=lambda user, server="s.whatsapp.net": (user, server),
            detect_mime=detect_mime,
            detect_buffer=detect_buffer,
        ),
    )


def _patch_receipt_type(monkeypatch):
    neonize = types.ModuleType("neonize")
    utils = types.ModuleType("neonize.utils")
    enum = types.ModuleType("neonize.utils.enum")

    class ReceiptType:
        READ = "read"

    enum.ReceiptType = ReceiptType
    neonize.utils = utils
    utils.enum = enum
    monkeypatch.setitem(sys.modules, "neonize", neonize)
    monkeypatch.setitem(sys.modules, "neonize.utils", utils)
    monkeypatch.setitem(sys.modules, "neonize.utils.enum", enum)
    return ReceiptType


class _FakeLoginClient:
    def __init__(self) -> None:
        self.handlers = {}
        self.me = _Proto(JID=_jid("bot", "s.whatsapp.net"), LID=_jid("BOTLID", "lid"))
        self.stop = AsyncMock()

    def event(self, event_type):
        def register(func):
            self.handlers[event_type] = func
            return func

        return register

    def qr(self, func):
        self.qr_handler = func
        return func

    async def connect(self) -> None:
        await self.handlers[whatsapp_module._NEONIZE_API.ConnectedEv](self, _Proto())


class _FailingConnectLoginClient(_FakeLoginClient):
    async def connect(self) -> asyncio.Task[None]:
        async def fail() -> None:
            raise RuntimeError("dial failed")

        return asyncio.create_task(fail())


def test_whatsapp_config_dependencies_and_database_reset(monkeypatch, tmp_path) -> None:
    from nanobot import optional_features
    from nanobot.channels.whatsapp.manifest import PLUGIN

    for installed_version, needs_upgrade in [
        ("0.4.3.post0", True),
        ("0.5.2", False),
        ("0.10.0", False),
    ]:
        versions = {
            "neonize": installed_version,
            "python-magic": "0.4.27",
            "python-magic-bin": "0.4.14",
            "segno": "1.6.1",
        }
        installs: list[tuple[str, list[str]]] = []

        def install_extra(name, dependencies, *, runner, _versions=versions, _installs=installs):
            _installs.append((name, dependencies))
            _versions["neonize"] = "0.5.2"
            return optional_features.InstallResult(True, name, ["pip"])

        with monkeypatch.context() as mp:
            mp.setattr(
                optional_features,
                "distribution",
                lambda name, _versions=versions: SimpleNamespace(version=_versions[name]),
            )
            mp.setattr(optional_features, "install_extra", install_extra)
            failures = optional_features.ensure_enabled_channel_dependencies(
                {"whatsapp"}, {"whatsapp": PLUGIN},
            )

        assert failures == {}, installed_version
        assert installs == ([("whatsapp", list(PLUGIN.dependencies))] if needs_upgrade else [])

    assert WhatsAppChannel.default_config()["databasePath"] == ""
    assert _legacy_bridge_config_fields({"bridgeUrl": "ws://localhost:3001"}) == ["bridgeUrl"]
    assert _legacy_bridge_config_fields({"bridgeToken": "secret"}) == ["bridgeToken"]

    ch = WhatsAppChannel(
        {"enabled": True, "lidMappings": {"123456789012345": "15551234567"}},
        MagicMock(),
    )
    assert ch._lid_to_phone == {"123456789012345": "15551234567"}

    db = tmp_path / "neonize.db"
    wal = tmp_path / "neonize.db-wal"
    shm = tmp_path / "neonize.db-shm"
    for path in (db, wal, shm):
        path.write_text("x", encoding="utf-8")
    WhatsAppChannel._reset_database(db)
    assert not db.exists()
    assert not wal.exists()
    assert not shm.exists()


@pytest.mark.asyncio
async def test_whatsapp_connection_proxy_and_login(monkeypatch) -> None:
    class ProxySettings:
        def __init__(self, *, proxy_address: str) -> None:
            self.proxy_address = proxy_address

    with monkeypatch.context() as mp:
        mp.setitem(
            sys.modules,
            "neonize._binder",
            SimpleNamespace(ProxySettings=ProxySettings),
        )
        channel = WhatsAppChannel(
            {"useProxy": True}, MessageBus(), network=NetworkConfig(proxy="127.0.0.1:23458"),
        )
        client = SimpleNamespace(connect=AsyncMock(return_value=None))
        await channel._connect_client(client)
    settings = client.connect.await_args.args[0]
    assert settings.proxy_address == "http://127.0.0.1:23458"

    direct_channel = WhatsAppChannel(
        {"useProxy": False}, MessageBus(), network=NetworkConfig(proxy="127.0.0.1:23458"),
    )
    direct_client = SimpleNamespace(connect=AsyncMock(return_value=None))
    await direct_channel._connect_client(direct_client)
    direct_client.connect.assert_awaited_once_with()

    with monkeypatch.context() as mp:
        _patch_neonize_api(mp)
        ok_client = _FakeLoginClient()
        ok_ch = _make_channel()
        ok_ch._new_client = MagicMock(return_value=ok_client)
        assert await ok_ch.login() is True
        assert ok_ch._self_jids == {"bot@s.whatsapp.net", "bot", "BOTLID@lid", "BOTLID"}
        ok_client.stop.assert_awaited_once()

        fail_client = _FailingConnectLoginClient()
        fail_ch = _make_channel()
        fail_ch._new_client = MagicMock(return_value=fail_client)
        assert await fail_ch.login() is False
        fail_client.stop.assert_awaited_once()


@pytest.mark.asyncio
async def test_whatsapp_outbound_text_and_local_media_dispatch(monkeypatch) -> None:
    jid = ("12345", "s.whatsapp.net")

    with monkeypatch.context() as mp:
        _patch_neonize_api(mp)
        text_client = _make_send_client()
        text_ch = _make_channel()
        text_ch._client = text_client
        text_ch._connected = True
        await text_ch.send(OutboundMessage(channel="whatsapp", chat_id="12345@s.whatsapp.net", content="hi"))
        text_client.send_message.assert_awaited_once_with(jid, "hi")

        media_client = _make_send_client()
        media_ch = _make_channel()
        media_ch._client = media_client
        media_ch._connected = True
        await media_ch.send(
            OutboundMessage(
                channel="whatsapp",
                chat_id="12345@s.whatsapp.net",
                content="",
                media=["photo.jpg", "clip.mp4", "voice.mp3", "report.pdf"],
            )
        )
        media_client.send_image.assert_awaited_once_with(jid, "photo.jpg")
        media_client.send_video.assert_awaited_once_with(jid, "clip.mp4")
        media_client.send_audio.assert_awaited_once_with(jid, "voice.mp3")
        media_client.send_document.assert_awaited_once_with(
            jid,
            "report.pdf",
            filename="report.pdf",
            mimetype="application/pdf",
        )

    for filename, detected_mime, unexpected_method in [
        ("recording.mpeg", "audio/x-wav", "send_video"),
        ("voice.ogg", "audio/ogg", "send_audio"),
    ]:
        with monkeypatch.context() as mp:
            _patch_neonize_api(mp, detect_mime=lambda path, *, mime, _m=detected_mime: _m)
            client = _make_send_client()
            ch = _make_channel()
            ch._client = client
            ch._connected = True
            await ch.send(
                OutboundMessage(
                    channel="whatsapp",
                    chat_id="12345@s.whatsapp.net",
                    content="",
                    media=[filename],
                )
            )
        client.send_document.assert_awaited_once_with(
            jid,
            filename,
            filename=filename,
            mimetype=detected_mime,
        )
        getattr(client, unexpected_method).assert_not_awaited()

    for detected_mimetype, filename in [
        ("audio/x-m4a", "recording.m4a"),
        ("audio/x-hx-aac-adts", "recording.aac"),
    ]:
        with monkeypatch.context() as mp:
            _patch_neonize_api(mp, detect_mime=lambda path, *, mime, _m=detected_mimetype: _m)
            client = _make_send_client()
            ch = _make_channel()
            ch._client = client
            ch._connected = True
            await ch.send(
                OutboundMessage(
                    channel="whatsapp",
                    chat_id="12345@s.whatsapp.net",
                    content="",
                    media=[filename],
                )
            )
        client.send_audio.assert_awaited_once_with(jid, filename)
        client.send_document.assert_not_awaited()

    disconnected = _make_channel()
    with pytest.raises(RuntimeError, match="not connected"):
        await disconnected.send(OutboundMessage(channel="whatsapp", chat_id="123", content="hi"))


@pytest.mark.asyncio
async def test_whatsapp_outbound_remote_media_fetch_and_security_guards(monkeypatch) -> None:
    jid = ("12345", "s.whatsapp.net")

    payload = b"remote wav payload"
    media_url = "https://cdn.example/recording.mpeg?token=secret"

    def handle_request(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == media_url
        return httpx.Response(200, content=payload)

    def detect_buffer(data: bytes, *, mime: bool) -> str:
        assert data == payload
        assert mime is True
        return "audio/x-wav"

    with monkeypatch.context() as mp:
        mp.setattr(
            whatsapp_module,
            "PinnedDNSAsyncTransport",
            lambda: httpx.MockTransport(handle_request),
        )
        _patch_neonize_api(mp, detect_buffer=detect_buffer)
        client = _make_send_client()
        ch = _make_channel()
        ch._client = client
        ch._connected = True
        await ch.send(
            OutboundMessage(
                channel="whatsapp",
                chat_id="12345@s.whatsapp.net",
                content="",
                media=[media_url],
            )
        )
    client.send_document.assert_awaited_once_with(
        jid,
        payload,
        filename="recording.mpeg",
        mimetype="audio/x-wav",
    )
    client.send_video.assert_not_awaited()

    with monkeypatch.context() as mp:
        _patch_neonize_api(mp)
        client = _make_send_client()
        ch = _make_channel()
        ch._client = client
        ch._connected = True
        with pytest.raises(httpx.RequestError, match="private/internal"):
            await ch.send(
                OutboundMessage(
                    channel="whatsapp",
                    chat_id="12345@s.whatsapp.net",
                    content="",
                    media=["http://127.0.0.1/recording.mpeg"],
                )
            )
    client.send_video.assert_not_awaited()
    client.send_document.assert_not_awaited()

    with monkeypatch.context() as mp:
        mp.setattr(whatsapp_module, "_REMOTE_MEDIA_MAX_BYTES", 3)
        mp.setattr(
            whatsapp_module,
            "PinnedDNSAsyncTransport",
            lambda: httpx.MockTransport(lambda request: httpx.Response(200, content=b"1234")),
        )
        _patch_neonize_api(mp)
        client = _make_send_client()
        ch = _make_channel()
        ch._client = client
        ch._connected = True
        with pytest.raises(ValueError, match="exceeds the 3-byte limit"):
            await ch.send(
                OutboundMessage(
                    channel="whatsapp",
                    chat_id="12345@s.whatsapp.net",
                    content="",
                    media=["https://cdn.example/recording.mpeg"],
                )
            )
    client.send_video.assert_not_awaited()
    client.send_document.assert_not_awaited()

    network = NetworkConfig(proxy="http://user:pass@127.0.0.1:7890")
    proxies = []
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, content=b"remote media")

    def proxy_transport(*, proxy):
        proxies.append(proxy)
        return httpx.MockTransport(handler)

    with monkeypatch.context() as mp:
        mp.setattr(whatsapp_module.httpx, "AsyncHTTPTransport", proxy_transport)
        proxy_ch = WhatsAppChannel({"useProxy": True}, MessageBus(), network=network)
        with pytest.raises(httpx.RequestError, match="private/internal"):
            await proxy_ch._fetch_remote_media("http://127.0.0.1/media.wav")
        assert proxies == [network.proxy]
        assert requests == []

        public_url = "https://93.184.216.34/media.wav"
        assert await proxy_ch._fetch_remote_media(public_url) == b"remote media"
        assert proxies == [network.proxy, network.proxy]
        assert [str(request.url) for request in requests] == [public_url]


@pytest.mark.asyncio
async def test_whatsapp_group_policy_and_allow_from() -> None:
    skip_ch = _make_channel({"groupPolicy": "mention"})
    skip_ch._self_jids = {"bot@s.whatsapp.net", "bot"}
    skip_ch._handle_message = AsyncMock()
    await skip_ch._handle_neonize_message(
        SimpleNamespace(download_any=AsyncMock()),
        _event(
            message=_Proto(conversation="hello group"),
            chat=_jid("120363000", "g.us"),
            sender=_jid("SENDERLID", "lid"),
            is_group=True,
        ),
    )
    skip_ch._handle_message.assert_not_called()

    mention_ch = _make_channel({"groupPolicy": "mention"})
    mention_ch._self_jids = {"bot@s.whatsapp.net", "bot"}
    mention_ch._handle_message = AsyncMock()
    mention_msg = _Proto(
        extendedTextMessage=_Proto(
            text="hello @bot",
            contextInfo=_Proto(mentionedJID=["bot@s.whatsapp.net"]),
        )
    )
    await mention_ch._handle_neonize_message(
        SimpleNamespace(download_any=AsyncMock()),
        _event(
            message=mention_msg,
            chat=_jid("120363000", "g.us"),
            sender=_jid("LID99", "lid"),
            sender_alt=_jid("15559998888", "s.whatsapp.net"),
            is_group=True,
        ),
    )
    kwargs = mention_ch._handle_message.await_args.kwargs
    assert kwargs["sender_id"] == "15559998888"
    assert kwargs["chat_id"] == "120363000@g.us"
    assert kwargs["metadata"]["lid"] == "LID99"
    assert kwargs["metadata"]["phone"] == "15559998888"

    reply_ch = _make_channel({"groupPolicy": "mention"})
    reply_ch._self_jids = {"bot@s.whatsapp.net", "bot"}
    reply_ch._handle_message = AsyncMock()
    reply_msg = _Proto(
        extendedTextMessage=_Proto(
            text="reply",
            contextInfo=_Proto(participant="bot@s.whatsapp.net"),
        )
    )
    await reply_ch._handle_neonize_message(
        SimpleNamespace(download_any=AsyncMock()),
        _event(
            message=reply_msg,
            chat=_jid("120363000", "g.us"),
            sender=_jid("SENDERLID", "lid"),
            is_group=True,
        ),
    )
    assert reply_ch._handle_message.await_args.kwargs["metadata"]["is_reply_to_bot"] is True

    part_ch = WhatsAppChannel({"enabled": True, "allowFrom": ["SENDERLID"]}, MagicMock())
    part_ch._started_at = 0
    part_ch._handle_message = AsyncMock()
    await part_ch._handle_neonize_message(
        SimpleNamespace(download_any=AsyncMock()),
        _event(
            message=_Proto(conversation="hi"),
            chat=_jid("120363000", "g.us"),
            sender=_jid("SENDERLID", "lid"),
            is_group=True,
        ),
    )
    part_kwargs = part_ch._handle_message.await_args.kwargs
    assert part_kwargs["sender_id"] == "SENDERLID"
    assert part_kwargs["metadata"]["participant"] == "SENDERLID@lid"

    for allowed_group in ["120363000@g.us", "120363000"]:
        bus = MessageBus()
        ch = WhatsAppChannel({"enabled": True, "allowFrom": [allowed_group]}, bus)
        ch._started_at = 0
        await ch._handle_neonize_message(
            SimpleNamespace(download_any=AsyncMock()),
            _event(
                message=_Proto(conversation="hi"),
                chat=_jid("120363000", "g.us"),
                sender=_jid("SENDERLID", "lid"),
                is_group=True,
            ),
        )
        assert bus.inbound_size == 1, allowed_group
        msg = await bus.consume_inbound()
        assert msg.sender_id == "SENDERLID"
        assert msg.chat_id == "120363000@g.us"
        assert msg.content == "hi"
        assert msg.metadata["participant"] == "SENDERLID@lid"

    other_bus = MessageBus()
    other_ch = WhatsAppChannel({"enabled": True, "allowFrom": ["120363000"]}, other_bus)
    other_ch._started_at = 0
    await other_ch._handle_neonize_message(
        SimpleNamespace(download_any=AsyncMock()),
        _event(
            message=_Proto(conversation="hi"),
            chat=_jid("120363999", "g.us"),
            sender=_jid("SENDERLID", "lid"),
            is_group=True,
        ),
    )
    assert other_bus.inbound_size == 0


@pytest.mark.asyncio
async def test_whatsapp_startup_timestamp_filter_and_lid_cache() -> None:
    old_bus = MessageBus()
    old_ch = WhatsAppChannel({"enabled": True, "allowFrom": ["*"]}, old_bus)
    old_ch._started_at = 1_700_000_000.250
    old_ch._send_read_receipt = AsyncMock()
    await old_ch._handle_neonize_message(
        SimpleNamespace(download_any=AsyncMock()),
        _event(message=_Proto(conversation="old message"), timestamp=1_700_000_000_249),
    )
    assert old_bus.inbound_size == 0
    old_ch._send_read_receipt.assert_not_awaited()

    for timestamp in [1_700_000_000_251, 1_700_000_001_987]:
        bus = MessageBus()
        ch = WhatsAppChannel({"enabled": True, "allowFrom": ["*"]}, bus)
        ch._started_at = 1_700_000_000.250
        await ch._handle_neonize_message(
            SimpleNamespace(download_any=AsyncMock()),
            _event(message=_Proto(conversation="new message"), timestamp=timestamp),
        )
        assert bus.inbound_size == 1, timestamp
        msg = await bus.consume_inbound()
        assert msg.content == "new message"
        assert msg.metadata["timestamp"] == timestamp // 1000

    lid_ch = _make_channel()
    lid_ch._handle_message = AsyncMock()
    await lid_ch._handle_neonize_message(
        SimpleNamespace(download_any=AsyncMock()),
        _event(
            message=_Proto(conversation="first"),
            message_id="c1",
            chat=_jid("LID99", "lid"),
            sender=_jid("LID99", "lid"),
            sender_alt=_jid("5559999", "s.whatsapp.net"),
        ),
    )
    await lid_ch._handle_neonize_message(
        SimpleNamespace(download_any=AsyncMock()),
        _event(
            message=_Proto(conversation="second"),
            message_id="c2",
            chat=_jid("LID99", "lid"),
            sender=_jid("LID99", "lid"),
        ),
    )
    assert lid_ch._handle_message.await_args_list[1].kwargs["sender_id"] == "5559999"


@pytest.mark.asyncio
async def test_whatsapp_dedup_and_read_receipts(monkeypatch) -> None:
    ch = _make_channel()
    ch._send_read_receipt = AsyncMock()
    ch._handle_message = AsyncMock()
    client = SimpleNamespace(download_any=AsyncMock())
    event = _event(
        message=_Proto(conversation="hi"),
        sender=_jid("15551234567", "s.whatsapp.net"),
    )
    await ch._handle_neonize_message(client, event)
    await ch._handle_neonize_message(client, event)
    ch._send_read_receipt.assert_awaited_once_with(client, event.Info.MessageSource, "m1")
    ch._handle_message.assert_awaited_once()

    with monkeypatch.context() as mp:
        receipt_type = _patch_receipt_type(mp)
        receipt_ch = _make_channel()
        source = event.Info.MessageSource
        ok_client = SimpleNamespace(mark_read=AsyncMock(), download_any=AsyncMock())
        await receipt_ch._send_read_receipt(ok_client, source, "m1")
        ok_client.mark_read.assert_awaited_once_with(
            "m1",
            chat=source.Chat,
            sender=source.Sender,
            receipt=receipt_type.READ,
        )

        failing_client = SimpleNamespace(
            mark_read=AsyncMock(side_effect=RuntimeError("boom")),
            download_any=AsyncMock(),
        )
        await receipt_ch._send_read_receipt(failing_client, source, "m2")
        failing_client.mark_read.assert_awaited_once()


@pytest.mark.asyncio
async def test_whatsapp_inbound_media_and_voice_transcription(monkeypatch, tmp_path) -> None:
    img_dir = tmp_path / "image"
    img_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(whatsapp_module, "get_media_dir", lambda channel: img_dir / channel)
        img_ch = _make_channel()
        img_ch._handle_message = AsyncMock()
        img_client = SimpleNamespace(download_any=AsyncMock())
        img_message = _Proto(imageMessage=_Proto(caption="look", mimetype="image/jpeg"))
        await img_ch._handle_neonize_message(
            img_client,
            _event(message=img_message, sender_alt=_jid("15551234567", "s.whatsapp.net")),
        )
    img_client.download_any.assert_awaited_once()
    img_kwargs = img_ch._handle_message.await_args.kwargs
    assert img_kwargs["content"].startswith("look\n[image: ")
    assert len(img_kwargs["media"]) == 1
    assert img_kwargs["media"][0].endswith(".jpg")

    voice_dir = tmp_path / "voice"
    voice_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(whatsapp_module, "get_media_dir", lambda channel: voice_dir / channel)
        voice_ch = _make_channel()
        voice_ch._handle_message = AsyncMock()
        voice_ch.transcribe_audio = AsyncMock(return_value="Hello from audio")
        voice_client = SimpleNamespace(download_any=AsyncMock())
        voice_message = _Proto(audioMessage=_Proto(mimetype="audio/ogg", PTT=True))
        await voice_ch._handle_neonize_message(
            voice_client,
            _event(message=voice_message, sender_alt=_jid("15551234567", "s.whatsapp.net")),
        )
    voice_ch.transcribe_audio.assert_awaited_once()
    voice_kwargs = voice_ch._handle_message.await_args.kwargs
    assert voice_kwargs["content"] == "Hello from audio"
    assert voice_kwargs["media"] == []


@pytest.mark.asyncio
async def test_whatsapp_unauthorized_dm_guards_and_pairing(monkeypatch, tmp_path) -> None:
    unauth_dir = tmp_path / "unauth_voice"
    unauth_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(whatsapp_module, "get_media_dir", lambda channel: unauth_dir / channel)
        ch = WhatsAppChannel({"enabled": True, "allowFrom": ["allowed"]}, MagicMock())
        ch._started_at = 0
        ch._handle_message = AsyncMock()
        ch.transcribe_audio = AsyncMock(return_value="blocked audio")
        client = SimpleNamespace(download_any=AsyncMock())
        await ch._handle_neonize_message(
            client,
            _event(
                message=_Proto(audioMessage=_Proto(mimetype="audio/ogg", PTT=True)),
                chat=_jid("blocked", "s.whatsapp.net"),
                sender=_jid("blocked", "s.whatsapp.net"),
            ),
        )
    client.download_any.assert_not_awaited()
    ch.transcribe_audio.assert_not_awaited()
    ch._handle_message.assert_awaited_once()
    kwargs = ch._handle_message.await_args.kwargs
    assert kwargs["sender_id"] == "blocked"
    assert kwargs["content"] == ""
    assert kwargs["media"] == []
    assert kwargs["is_dm"] is True

    with monkeypatch.context() as mp:
        _patch_neonize_api(mp)
        mp.setattr("nanobot.channels.base.generate_code", lambda _ch, _sid, *, on_change=None: "ABCD-EFGH")
        mp.setattr("nanobot.channels.base.is_approved", lambda _ch, _sid: False)
        pair_client = SimpleNamespace(send_message=AsyncMock(), download_any=AsyncMock())
        pair_ch = WhatsAppChannel({"enabled": True, "allowFrom": []}, MagicMock())
        pair_ch._client = pair_client
        pair_ch._connected = True
        pair_ch._started_at = 0
        await pair_ch._handle_neonize_message(
            pair_client,
            _event(
                message=_Proto(conversation="hello"),
                chat=_jid("blocked", "s.whatsapp.net"),
                sender=_jid("blocked", "s.whatsapp.net"),
            ),
        )
    pair_client.download_any.assert_not_awaited()
    pair_client.send_message.assert_awaited_once()
    assert pair_client.send_message.await_args.args[0] == ("blocked", "s.whatsapp.net")
    assert "ABCD-EFGH" in pair_client.send_message.await_args.args[1]


def _fail_import(monkeypatch, module, error):
    original = builtins.__import__

    def import_with_failure(name, *args, **kwargs):
        if name == module:
            raise error
        return original(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", import_with_failure)
    monkeypatch.setattr(whatsapp_module, "_NEONIZE_API", None)


@pytest.mark.parametrize(
    ("module", "error", "expected", "platform", "hint"),
    [
        (
            "magic", ModuleNotFoundError("No module named 'magic'", name="magic"),
            "python-magic", "linux", "nanobot plugins enable whatsapp",
        ),
        (
            "magic", ImportError("failed to find libmagic. Check your installation"),
            "libmagic", "darwin", "brew install libmagic",
        ),
        (
            "magic", ImportError("failed to find libmagic. Check your installation"),
            "libmagic", "linux", "apt install libmagic1",
        ),
        (
            "magic", OSError("Could not load libmagic.dll"),
            "libmagic", "win32", "python-magic-bin",
        ),
        (
            "neonize.aioze.client",
            ModuleNotFoundError("No module named 'neonize'", name="neonize"),
            "Neonize", "linux", "nanobot plugins enable whatsapp",
        ),
    ],
)
def test_dependency_failure_reports_the_actual_dependency(
    monkeypatch, module, error, expected, platform, hint,
):
    monkeypatch.setattr(whatsapp_module, "sys", types.SimpleNamespace(platform=platform))
    if module != "magic":
        magic = types.ModuleType("magic")
        magic.from_file = lambda *args, **kwargs: "text/plain"
        magic.from_buffer = lambda *args, **kwargs: "text/plain"
        monkeypatch.setitem(sys.modules, "magic", magic)
    _fail_import(monkeypatch, module, error)

    with pytest.raises(RuntimeError, match=expected) as caught:
        whatsapp_module._load_neonize()

    assert caught.value.__cause__ is error
    assert hint in str(caught.value)


def test_incompatible_magic_module_has_an_actionable_error(monkeypatch):
    monkeypatch.setitem(sys.modules, "magic", types.ModuleType("magic"))
    monkeypatch.setattr(whatsapp_module, "_NEONIZE_API", None)

    with pytest.raises(RuntimeError, match="magic.*python-magic"):
        whatsapp_module._load_neonize()


@pytest.mark.parametrize(
    "error",
    [
        ModuleNotFoundError("No module named 'magic_dependency'", name="magic_dependency"),
        ImportError("cannot import name 'libmagic' from 'magic'"),
    ],
)
def test_unrelated_magic_import_failure_is_not_misreported(monkeypatch, error):
    _fail_import(monkeypatch, "magic", error)

    with pytest.raises(type(error)) as caught:
        whatsapp_module._load_neonize()

    assert caught.value is error


@pytest.mark.asyncio
async def test_missing_libmagic_is_visible_in_gateway_status(monkeypatch, tmp_path):
    from nanobot.channels import registry
    from nanobot.channels.manager import ChannelManager
    from nanobot.channels.whatsapp.manifest import PLUGIN
    from nanobot.config.schema import Config

    monkeypatch.setattr(registry, "discover_plugins", lambda: {"whatsapp": PLUGIN})
    monkeypatch.setattr(
        "nanobot.optional_features.ensure_enabled_channel_dependencies", lambda *_: {},
    )
    bus = MessageBus()
    config = Config.model_validate({"channels": {"whatsapp": {"enabled": True}}})
    manager = ChannelManager(config, bus, config_path=tmp_path / "config.json")
    channel = manager.channels["whatsapp"]
    _fail_import(
        monkeypatch, "magic", ImportError("failed to find libmagic. Check your installation"),
    )

    await manager._start_channel("whatsapp", channel)
    assert "libmagic" in manager.get_status()["whatsapp"]["error"]
