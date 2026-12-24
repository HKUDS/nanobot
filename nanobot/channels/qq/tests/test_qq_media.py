from __future__ import annotations

import asyncio
import socket
import threading
from collections.abc import AsyncIterator
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.qq import runtime as qq
from nanobot.channels.qq.runtime import (
    QQ_FILE_TYPE_FILE,
    QQ_FILE_TYPE_IMAGE,
    QQ_QUOTED_CONTEXT_MAX_CHARS,
    QQChannel,
    QQConfig,
    _flatten_scene_ext,
    _guess_send_file_type,
    _is_image_name,
    _quoted_content_for,
    _sanitize_filename,
    extract_quoted_content,
)

requires_botpy = pytest.mark.skipif(
    not getattr(qq, "QQ_AVAILABLE", False),
    reason="QQ dependencies not installed (qq-botpy)",
)


class _FakeApi:
    def __init__(self) -> None:
        self.c2c_calls: list[dict] = []
        self.group_calls: list[dict] = []

    async def post_c2c_message(self, **kwargs) -> None:
        self.c2c_calls.append(kwargs)

    async def post_group_message(self, **kwargs) -> None:
        self.group_calls.append(kwargs)


class _FakeHttp:
    def __init__(self, return_value: dict | None = None) -> None:
        self.return_value = return_value or {}
        self.calls: list[tuple] = []

    async def request(self, route, **kwargs):
        self.calls.append((route, kwargs))
        return self.return_value


class _FakeClient:
    def __init__(self, http_return: dict | None = None) -> None:
        self.api = _FakeApi()
        self.api._http = _FakeHttp(http_return)


@requires_botpy
def test_sanitize_filename_and_media_type_helpers() -> None:
    assert _sanitize_filename("../../etc/passwd") == "passwd"
    assert _sanitize_filename("文件（1）.jpg") == "文件（1）.jpg"
    assert _sanitize_filename("") == ""

    sanitized = _sanitize_filename('file<>:"|?*.txt')
    assert sanitized.startswith("file")
    assert sanitized.endswith(".txt")
    for forbidden in ("<", ">", '"', "|", "?"):
        assert forbidden not in sanitized

    for ext in (".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tif", ".tiff", ".ico", ".svg"):
        assert _is_image_name(f"photo{ext}") is True
    for ext in (".pdf", ".txt", ".mp3", ".mp4"):
        assert _is_image_name(f"doc{ext}") is False

    assert _guess_send_file_type("photo.png") == QQ_FILE_TYPE_IMAGE
    assert _guess_send_file_type("pic.jpg") == QQ_FILE_TYPE_IMAGE
    assert _guess_send_file_type("doc.pdf") == QQ_FILE_TYPE_FILE

    filename = "photo.xyz_image_test"
    assert not _is_image_name(filename)
    with patch.object(qq.mimetypes, "guess_type", return_value=("image/png", None)) as guess_type:
        assert _guess_send_file_type(filename) == QQ_FILE_TYPE_IMAGE
    guess_type.assert_called_once_with(filename)


@pytest.mark.asyncio
@requires_botpy
async def test_qq_upload_client_allows_slow_requests() -> None:
    channel = QQChannel(QQConfig(), MessageBus())
    client = qq._make_bot_class(channel)()
    assert client.api._http.timeout == 120


@pytest.mark.asyncio
@requires_botpy
async def test_send_outbound_media_text_fallback_and_retry_propagation(tmp_path) -> None:
    retry_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    retry_channel._client = _FakeClient()
    with patch.object(
        retry_channel, "_send_text_only", new_callable=AsyncMock, side_effect=RuntimeError("boom")
    ) as send_text:
        with pytest.raises(RuntimeError, match="boom"):
            await retry_channel.send(OutboundMessage(channel="qq", chat_id="user1", content="hello"))
    send_text.assert_awaited_once()

    media_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    media_channel._client = _FakeClient()
    sample = tmp_path / "sample.png"
    sample.write_bytes(b"\x89PNG\r\n")
    with patch.object(
        media_channel, "_post_base64file", new_callable=AsyncMock, return_value={"file_info": "1"}
    ) as mock_upload:
        await media_channel.send(
            OutboundMessage(
                channel="qq",
                chat_id="user1",
                content="text after image",
                media=[str(sample)],
                metadata={"message_id": "m1"},
            )
        )
        assert mock_upload.called
    text_calls = [c for c in media_channel._client.api.c2c_calls if c.get("msg_type") == 0]
    assert len(text_calls) >= 1
    assert text_calls[-1]["content"] == "text after image"

    fallback_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    fallback_channel._client = _FakeClient()
    with patch.object(fallback_channel, "_send_media", new_callable=AsyncMock, return_value=False):
        await fallback_channel.send(
            OutboundMessage(
                channel="qq",
                chat_id="user1",
                content="hello",
                media=["https://example.com/bad.png"],
                metadata={"message_id": "m1"},
            )
        )
    failure_calls = [
        c for c in fallback_channel._client.api.c2c_calls if "Attachment send failed" in c.get("content", "")
    ]
    assert len(failure_calls) == 1
    assert "bad.png" in failure_calls[0]["content"]


@pytest.mark.asyncio
@requires_botpy
async def test_on_message_authorization_gates_c2c_and_group_before_attachments() -> None:
    c2c_channel = QQChannel(
        QQConfig(
            app_id="app",
            secret="secret",
            allow_from=["allowed-user"],
            ack_message="Processing...",
        ),
        MessageBus(),
    )
    c2c_channel._client = _FakeClient()
    c2c_channel._handle_attachments = AsyncMock(return_value=(["/tmp/a.png"], ["file"], []))
    c2c_channel._handle_message = AsyncMock()
    c2c_data = SimpleNamespace(
        id="msg-blocked",
        content="hello",
        author=SimpleNamespace(user_openid="blocked-user"),
        attachments=[SimpleNamespace(filename="a.png")],
    )
    await c2c_channel._on_message(c2c_data, is_group=False)
    c2c_channel._handle_attachments.assert_not_awaited()
    c2c_channel._handle_message.assert_awaited_once_with(
        sender_id="blocked-user",
        chat_id="blocked-user",
        content="",
        is_dm=True,
    )
    assert c2c_channel._client.api.c2c_calls == []

    group_channel = QQChannel(
        QQConfig(
            app_id="app",
            secret="secret",
            allow_from=["allowed-user"],
            ack_message="Processing...",
        ),
        MessageBus(),
    )
    group_channel._client = _FakeClient()
    group_channel._handle_attachments = AsyncMock(return_value=(["/tmp/a.png"], ["file"], []))
    group_channel._handle_message = AsyncMock()
    group_data = SimpleNamespace(
        id="msg-blocked-group",
        content="hello",
        group_openid="group123",
        author=SimpleNamespace(member_openid="blocked-user"),
        attachments=[SimpleNamespace(filename="a.png")],
    )
    await group_channel._on_message(group_data, is_group=True)
    group_channel._handle_attachments.assert_not_awaited()
    group_channel._handle_message.assert_not_awaited()
    assert group_channel._client.api.c2c_calls == []
    assert group_channel._client.api.group_calls == []


@pytest.mark.asyncio
@requires_botpy
async def test_on_message_handles_errors_and_downloads_attachments(tmp_path) -> None:
    error_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    error_channel._client = _FakeClient()
    await error_channel._on_message(SimpleNamespace(id="x1", content="hi"), is_group=False)
    assert error_channel._client.api.c2c_calls == []
    assert error_channel._client.api.group_calls == []

    att_channel = QQChannel(QQConfig(app_id="app", secret="secret", allow_from=["*"]), MessageBus())
    att_channel._client = _FakeClient()
    saved_file = tmp_path / "screenshot.png"
    saved_file.write_bytes(b"\x89PNG\r\n")
    saved_path = str(saved_file)
    att = SimpleNamespace(url="", filename="screenshot.png", content_type="image/png")

    async def fake_download(url, filename_hint=""):
        return saved_path

    with patch.object(att_channel, "_download_to_media_dir_chunked", side_effect=fake_download):
        data = SimpleNamespace(
            id="att1",
            content="look at this",
            author=SimpleNamespace(user_openid="u1"),
            attachments=[att],
        )
        await att_channel._on_message(data, is_group=False)

    msg = await att_channel.bus.consume_inbound()
    assert "look at this" in msg.content
    assert "screenshot.png" in msg.content
    assert "Received files:" in msg.content
    assert len(msg.media) == 1
    assert msg.media[0] == saved_path


@pytest.mark.asyncio
@requires_botpy
async def test_post_base64file_payload_and_response_filtering() -> None:
    img_channel = QQChannel(QQConfig(app_id="app", secret="secret"), MessageBus())
    img_channel._client = _FakeClient(http_return={"file_info": "img_abc"})
    await img_channel._post_base64file(
        chat_id="user1",
        is_group=False,
        file_type=QQ_FILE_TYPE_IMAGE,
        file_data="ZmFrZQ==",
        file_name="photo.png",
    )
    img_http = img_channel._client.api._http
    assert len(img_http.calls) == 1
    img_payload = img_http.calls[0][1]["json"]
    assert "file_name" not in img_payload
    assert img_payload["file_type"] == QQ_FILE_TYPE_IMAGE

    file_channel = QQChannel(QQConfig(app_id="app", secret="secret"), MessageBus())
    file_channel._client = _FakeClient(http_return={"file_info": "file_abc"})
    await file_channel._post_base64file(
        chat_id="user1",
        is_group=False,
        file_type=QQ_FILE_TYPE_FILE,
        file_data="ZmFrZQ==",
        file_name="report.pdf",
    )
    file_http = file_channel._client.api._http
    assert len(file_http.calls) == 1
    file_payload = file_http.calls[0][1]["json"]
    assert file_payload["file_name"] == "report.pdf"
    assert file_payload["file_type"] == QQ_FILE_TYPE_FILE

    filter_channel = QQChannel(QQConfig(app_id="app", secret="secret"), MessageBus())
    filter_channel._client = _FakeClient(http_return={
        "file_info": "fi_123",
        "file_uuid": "uuid_xxx",
        "ttl": 3600,
    })
    result = await filter_channel._post_base64file(
        chat_id="user1",
        is_group=False,
        file_type=QQ_FILE_TYPE_FILE,
        file_data="ZmFrZQ==",
        file_name="doc.pdf",
    )
    assert result == {"file_info": "fi_123"}
    assert "file_uuid" not in result
    assert "ttl" not in result


# These quote shapes come from QQ gateway captures, before botpy drops the extra fields.
C2C_QUOTING_BOT = {
    "id": "ROBOT1.0_DBiKWe9lNhRwiQwghzMwQg3fHOmxJ90S.B57.sHfcrAMcKMJhlJ4wk5MgsMmqcYidhSYdP-5IbsrfZQ6pOu0mf9OC35zpbTlRPq8A8ILhi0!",
    "content": "test reference agent",
    "message_scene": {
        "ext": [
            "ref_msg_idx=REFIDX_uBOgqP76jtuIYTCmDNJGthZK49O4ei6cIos3sHgdtfubgjFV4RVX2AD1URlzskeW",
            "msg_idx=REFIDX_+sv65NCtgisKm7eB0fzltmMfoKf14gEtdgeLHxxNuP3t1pc1n2JSZfwgAS8W12E0INOltlnT1lPyL6yrJZbYWQ",
        ],
        "source": "default",
    },
    "msg_elements": [
        {
            "content": "查完了，两处都没有叫 reference 的东西。",
            "message_type": 103,
            "msg_idx": "REFIDX_uBOgqP76jtuIYTCmDNJGthZK49O4ei6cIos3sHgdtfubgjFV4RVX2AD1URlzskeW",
        }
    ],
}

GROUP_QUOTING_USER = {
    "id": "ROBOT1.0_uZIDPkWlheMbQUYJKntzLfHJEMIGUOnTsFp74wy65spVBJWKV4-TxT7wTHV9biFHC82a05rtkXGkQqRfQFWGypBMNmwvGII5silxxRb-AK4NIqrVm3QhC6-bhktADRFg",
    "content": "  test reference user",
    "message_scene": {
        "ext": [
            "ref_msg_idx=REFIDX_9xpTdjgG3080nj0v1YGMwHdZWBXeRChx7OORXdh2Xc9VHvNpgceQ0PgIx6/LBhbdd3VXksZNcPQOxLTl1He34rbmIMmRJhq3rxXmKV+9mqxQvHemngO5h/ijdsYPFAbE",
            "msg_idx=REFIDX_QHGqkOiPA6mM2Zu45iSXLndZWBXeRChx7OORXdh2Xc9VHvNpgceQ0PgIx6/LBhbdd3VXksZNcPQOxLTl1He34rbmIMmRJhq3rxXmKV+9mqxQvHemngO5h/ijdsYPFAbE",
            "auth_token=N-JqY9nnTNRjjnyC6WLN7xyd7gHuhtiEfDrwWB7WF82c_5_go-2Y-l13UYmbD9yGgQUK8MVjimVtCPrhORwWsDQC4VlWMgC6B0wrSXBWHCcBwKQpHSbLbpH9Dq6n",
        ],
        "source": "default",
    },
    "msg_elements": [
        {
            "content": " test",
            "message_type": 103,
            "msg_idx": "REFIDX_9xpTdjgG3080nj0v1YGMwHdZWBXeRChx7OORXdh2Xc9VHvNpgceQ0PgIx6/LBhbdd3VXksZNcPQOxLTl1He34rbmIMmRJhq3rxXmKV+9mqxQvHemngO5h/ijdsYPFAbE",
        }
    ],
}

PLAIN_MESSAGE = {
    "id": "ROBOT1.0_DBiKWe9lNhRwiQwghzMwQssT-SFcYlBDrD9xdX4A1hFupGIiqoLgkdtaAy.MKGwqGdR9Jb8mCS5DnjCudEwIjP9OC35zpbTlRPq8A8ILhi0!",
    "content": "接下来我要发几条测试消息，你忽略就行",
    "message_scene": {
        "ext": [
            "msg_idx=REFIDX_vZ+qxc1KXcODuYUzB/x9XGMfoKf14gEtdgeLHxxNuP3t1pc1n2JSZfwgAS8W12E0INOltlnT1lPyL6yrJZbYWQ",
        ],
        "source": "default",
    },
    "msg_elements": None,
}


class _FakeMessage:
    def __init__(self, message_id: str, **attrs):
        self.id = message_id
        for key, value in attrs.items():
            setattr(self, key, value)


def _c2c_message(data: dict) -> SimpleNamespace:
    return SimpleNamespace(
        id=data["id"],
        content=data.get("content") or "",
        author=SimpleNamespace(user_openid="user1"),
        attachments=[],
    )


def _group_message(data: dict) -> SimpleNamespace:
    return SimpleNamespace(
        id=data["id"],
        content=data.get("content") or "",
        group_openid="group123",
        author=SimpleNamespace(member_openid="user1"),
        attachments=[],
    )


@pytest.fixture
def captured():
    qq._qq_raw_payloads.clear()
    yield qq._qq_raw_payloads
    qq._qq_raw_payloads.clear()


def test_extract_quoted_content_matches_c2c_group_ref_idx_and_truncates():
    assert extract_quoted_content(C2C_QUOTING_BOT) == "查完了，两处都没有叫 reference 的东西。"
    assert extract_quoted_content(GROUP_QUOTING_USER) == "test"

    multi_element = {
        "message_scene": {"ext": ["ref_msg_idx=wanted"]},
        "msg_elements": [
            {"content": "unrelated", "msg_idx": "other"},
            {"content": "the quoted text", "msg_idx": "wanted"},
        ],
    }
    assert extract_quoted_content(multi_element) == "the quoted text"

    long_payload = {
        "message_scene": {"ext": ["ref_msg_idx=x"]},
        "msg_elements": [{"content": "大" * (QQ_QUOTED_CONTEXT_MAX_CHARS + 50), "msg_idx": "x"}],
    }
    truncated = extract_quoted_content(long_payload)
    assert truncated is not None
    assert len(truncated) == QQ_QUOTED_CONTEXT_MAX_CHARS + len("...")
    assert truncated.endswith("...")


def test_extract_quoted_content_returns_none_for_plain_unmatched_and_malformed_payloads():
    for payload in (
        PLAIN_MESSAGE,
        {
            "message_scene": {"ext": ["ref_msg_idx=missing"]},
            "msg_elements": [{"content": "something", "msg_idx": "other"}],
        },
        {"message_scene": {"ext": ["ref_msg_idx=x"]}, "msg_elements": None},
        {
            "message_scene": {"ext": ["ref_msg_idx=x"]},
            "msg_elements": [{"content": "   ", "msg_idx": "x"}],
        },
        None,
        {},
        {"message_scene": None},
        {"message_scene": {}},
        {"message_scene": {"ext": "ref_msg_idx=x"}},
        {"message_scene": {"ext": ["ref_msg_idx=x"]}, "msg_elements": "not-a-list"},
        {"message_scene": {"ext": ["ref_msg_idx=x"]}, "msg_elements": ["not-a-mapping"]},
    ):
        assert extract_quoted_content(payload) is None, payload


def test_flatten_scene_ext_splits_on_first_equals_and_ignores_non_strings():
    assert _flatten_scene_ext({"ext": ["a=b=c", "plain", "k=v"]}) == {"a": "b=c", "k": "v"}
    assert _flatten_scene_ext({"ext": [123, None, "k=v"]}) == {"k": "v"}


def test_quoted_content_for_prefers_message_fields_and_falls_back_to_cache(captured):
    direct_message = _FakeMessage(
        "whatever",
        message_scene=C2C_QUOTING_BOT["message_scene"],
        msg_elements=C2C_QUOTING_BOT["msg_elements"],
    )
    assert _quoted_content_for(direct_message) == "查完了，两处都没有叫 reference 的东西。"

    captured[C2C_QUOTING_BOT["id"]] = C2C_QUOTING_BOT
    assert _quoted_content_for(_FakeMessage(C2C_QUOTING_BOT["id"])) == (
        "查完了，两处都没有叫 reference 的东西。"
    )

    captured.clear()
    assert _quoted_content_for(_FakeMessage("never-seen")) is None


@requires_botpy
def test_capture_hook_keeps_payload_from_real_botpy_class(captured):
    from botpy import message as botpy_message

    qq._install_qq_payload_capture()
    message = botpy_message.C2CMessage(api=None, event_id="ev1", data=C2C_QUOTING_BOT)

    assert captured[C2C_QUOTING_BOT["id"]] == C2C_QUOTING_BOT
    assert getattr(message, "msg_elements", None) is None, "botpy never parses these"
    assert _quoted_content_for(message) == "查完了，两处都没有叫 reference 的东西。"


@pytest.mark.asyncio
@requires_botpy
async def test_on_message_formats_c2c_group_plain_and_empty_text_quotes(captured):
    def make_channel() -> QQChannel:
        channel = QQChannel(
            QQConfig(app_id="app", secret="secret", allow_from=["user1"]), MessageBus()
        )
        channel._handle_message = AsyncMock()
        return channel

    captured.clear()
    c2c_channel = make_channel()
    captured[C2C_QUOTING_BOT["id"]] = C2C_QUOTING_BOT
    await c2c_channel._on_message(_c2c_message(C2C_QUOTING_BOT), is_group=False)
    c2c_content = c2c_channel._handle_message.await_args.kwargs["content"]
    assert c2c_content.startswith("[Reply to: 查完了，两处都没有叫 reference 的东西。]")
    assert c2c_content.endswith("test reference agent")

    captured.clear()
    group_channel = make_channel()
    captured[GROUP_QUOTING_USER["id"]] = GROUP_QUOTING_USER
    await group_channel._on_message(_group_message(GROUP_QUOTING_USER), is_group=True)
    group_content = group_channel._handle_message.await_args.kwargs["content"]
    assert group_content.startswith("[Reply to: test]")
    assert group_content.endswith("test reference user")

    captured.clear()
    plain_channel = make_channel()
    captured[PLAIN_MESSAGE["id"]] = PLAIN_MESSAGE
    await plain_channel._on_message(_c2c_message(PLAIN_MESSAGE), is_group=False)
    assert plain_channel._handle_message.await_args.kwargs["content"] == PLAIN_MESSAGE["content"]

    captured.clear()
    quote_only_channel = make_channel()
    quote_only_payload = dict(C2C_QUOTING_BOT, content="")
    captured[quote_only_payload["id"]] = quote_only_payload
    await quote_only_channel._on_message(_c2c_message(quote_only_payload), is_group=False)
    assert quote_only_channel._handle_message.await_args.kwargs["content"] == (
        "[Reply to: 查完了，两处都没有叫 reference 的东西。]"
    )


@pytest.mark.asyncio
@requires_botpy
async def test_quote_survives_payload_eviction_during_attachment_download(captured, monkeypatch):
    from botpy.message import C2CMessage

    channel = QQChannel(
        QQConfig(app_id="app", secret="secret", allow_from=["user1"], ack_message=""),
        MessageBus(),
    )
    channel._handle_message = AsyncMock()
    payload = dict(
        C2C_QUOTING_BOT,
        author={"user_openid": "user1"},
        attachments=[{"url": "https://example.com/image.png", "filename": "image.png"}],
    )
    message = C2CMessage(api=None, event_id="quoted", data=payload)

    async def download_with_new_messages(url, filename_hint=""):
        for index in range(qq.QQ_RAW_PAYLOAD_CACHE):
            C2CMessage(
                api=None,
                event_id=f"plain-{index}",
                data={"id": f"plain-{index}", "content": "plain message"},
            )
        return None

    monkeypatch.setattr(channel, "_download_to_media_dir_chunked", download_with_new_messages)

    await channel._on_message(message, is_group=False)

    content = channel._handle_message.await_args.kwargs["content"]
    assert content.startswith("[Reply to: 查完了，两处都没有叫 reference 的东西。]\n")
    assert "test reference agent" in content
    assert "Received files:\n- image.png\n  saved: [download failed]" in content


@pytest.fixture
def _isolated_media_root(tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.channels.qq.runtime.get_media_dir", lambda *_: tmp_path)


def _make_ssrf_channel():
    bus = MessageBus()
    config = QQConfig(app_id="test_app", secret="test_secret", allow_from=["*"])
    return QQChannel(config, bus)


class _FakeDownloadResp:
    def __init__(self, status: int = 200, body: bytes = b"", content_type: str = "") -> None:
        self.status = status
        self.headers: dict[str, str] = {"Content-Type": content_type} if content_type else {}
        self.content = _FakeDownloadContent(body)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


class _FakeDownloadContent:
    def __init__(self, body: bytes) -> None:
        self._body = body

    async def iter_chunked(self, _chunk_size: int) -> AsyncIterator[bytes]:
        if self._body:
            yield self._body


class _FakeDownloadHttp:
    def __init__(self, status: int = 200, body: bytes = b"", content_type: str = "") -> None:
        self.get_calls: list[tuple[str, dict[str, object]]] = []
        self._status = status
        self._body = body
        self._content_type = content_type

    def get(self, url: str, **kwargs: object) -> _FakeDownloadResp:
        self.get_calls.append((url, kwargs))
        return _FakeDownloadResp(self._status, self._body, self._content_type)


@pytest.mark.asyncio
@requires_botpy
@pytest.mark.usefixtures("_isolated_media_root")
@pytest.mark.parametrize("url", [
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1/attachment",
    "http://10.0.0.1/attachment",
    "http://[::1]/attachment",
    "//127.0.0.1/attachment",
    "http://[::ffff:127.0.0.1]/attachment",
    "file:///etc/passwd",
    "ftp://example.com/attachment",
    "https:///missing-host",
])
async def test_inbound_download_blocks_ssrf_target(url: str) -> None:
    channel = _make_ssrf_channel()
    fake_http = _FakeDownloadHttp()
    channel._http = fake_http

    result = await channel._download_to_media_dir_chunked(
        url, filename_hint="x.bin"
    )

    assert result is None
    assert fake_http.get_calls == []


@pytest.mark.asyncio
@requires_botpy
@pytest.mark.usefixtures("_isolated_media_root")
async def test_inbound_validation_does_not_run_dns_on_the_event_loop(monkeypatch):
    loop_thread = threading.get_ident()
    validation_threads = []

    def validate(_url):
        validation_threads.append(threading.get_ident())
        return False, "blocked"

    monkeypatch.setattr("nanobot.channels.qq.runtime.validate_url_target", validate)
    channel = _make_ssrf_channel()
    fake_http = _FakeDownloadHttp()
    channel._http = fake_http

    assert await channel._download_to_media_dir_chunked("https://example.com/file") is None
    assert validation_threads and validation_threads != [loop_thread]
    assert fake_http.get_calls == []


@pytest.mark.asyncio
@requires_botpy
@pytest.mark.usefixtures("_isolated_media_root")
@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
async def test_inbound_download_does_not_follow_redirects(
    monkeypatch: pytest.MonkeyPatch,
    status: int,
) -> None:
    monkeypatch.setattr("nanobot.channels.qq.runtime.validate_url_target", lambda _url: (True, ""))
    channel = _make_ssrf_channel()
    fake_http = _FakeDownloadHttp(status=status)
    channel._http = fake_http

    result = await channel._download_to_media_dir_chunked(
        "https://example.com/attachment.bin", filename_hint="x.bin"
    )

    assert result is None
    assert len(fake_http.get_calls) == 1
    assert fake_http.get_calls[0][1]["allow_redirects"] is False


@pytest.mark.asyncio
@requires_botpy
@pytest.mark.usefixtures("_isolated_media_root")
@pytest.mark.parametrize("url", [
    "https://example.com/attachment",
    "//example.com/attachment",
])
async def test_inbound_download_saves_successful_attachment(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
    url: str,
) -> None:
    validated_urls: list[str] = []

    def validate(target: str) -> tuple[bool, str]:
        validated_urls.append(target)
        return True, ""

    monkeypatch.setattr("nanobot.channels.qq.runtime.validate_url_target", validate)
    channel = _make_ssrf_channel()
    channel._media_root = tmp_path
    fake_http = _FakeDownloadHttp(body=b"qq attachment", content_type="application/pdf")
    channel._http = fake_http

    result = await channel._download_to_media_dir_chunked(
        url, filename_hint="report"
    )

    assert result is not None
    saved_path = tmp_path / "report.pdf"
    assert result == str(saved_path)
    assert saved_path.read_bytes() == b"qq attachment"
    assert validated_urls == ["https://example.com/attachment"]
    assert fake_http.get_calls[0][0] == validated_urls[0]
    assert fake_http.get_calls[0][1]["allow_redirects"] is False


@pytest.mark.asyncio
@requires_botpy
@pytest.mark.usefixtures("_isolated_media_root")
async def test_inbound_download_blocks_hostname_with_mixed_dns_answers(monkeypatch):
    monkeypatch.setattr("nanobot.security.network.socket.getaddrinfo", lambda *_: [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0)),
    ])
    channel = _make_ssrf_channel()
    fake_http = _FakeDownloadHttp()
    channel._http = fake_http
    assert await channel._download_to_media_dir_chunked("https://cdn.example/file") is None
    assert fake_http.get_calls == []


@pytest.mark.asyncio
@requires_botpy
@pytest.mark.usefixtures("_isolated_media_root")
@pytest.mark.parametrize("failure", ["size", "stream", "cancel"])
async def test_inbound_download_cleans_partial_files(tmp_path, monkeypatch, failure):
    monkeypatch.setattr("nanobot.channels.qq.runtime.validate_url_target", lambda _: (True, ""))

    async def chunks(_self, _chunk_size):
        yield b"partial content"
        if failure == "size":
            yield b"x" * (1024 * 1024)
        elif failure == "stream":
            raise OSError("stream disconnected")
        else:
            raise asyncio.CancelledError

    monkeypatch.setattr(_FakeDownloadContent, "iter_chunked", chunks)
    channel = _make_ssrf_channel()
    channel.config.download_max_bytes = 1024 * 1024
    channel._http = _FakeDownloadHttp()
    download = channel._download_to_media_dir_chunked("https://example.com/file.bin")
    if failure == "cancel":
        with pytest.raises(asyncio.CancelledError):
            await download
    else:
        assert await download is None
    assert list(tmp_path.iterdir()) == []
