import asyncio
import json
import socket
import zipfile
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

try:
    import nanobot.channels.dingtalk.runtime as dingtalk_module

    DINGTALK_AVAILABLE = dingtalk_module.DINGTALK_AVAILABLE
except ImportError:
    DINGTALK_AVAILABLE = False

if not DINGTALK_AVAILABLE:
    pytest.skip("DingTalk dependencies not installed (dingtalk-stream)", allow_module_level=True)

from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.dingtalk.runtime import (
    DingTalkChannel,
    DingTalkConfig,
    NanobotDingTalkHandler,
)


class _FakeResponse:
    def __init__(
        self,
        status_code: int = 200,
        json_body: dict | None = None,
        *,
        content: bytes = b"",
        headers: dict[str, str] | None = None,
        url: str = "https://example.com/file",
    ) -> None:
        self.status_code = status_code
        self._json_body = json_body or {}
        self.text = content.decode("utf-8", errors="replace") if content else "{}"
        self.content = content
        self.headers = headers or {"content-type": "application/json"}
        self.url = httpx.URL(url)

    async def aiter_bytes(self):
        yield self.content

    def json(self) -> dict:
        return self._json_body


class _FakeHttp:
    def __init__(self, responses: list[_FakeResponse] | None = None) -> None:
        self.calls: list[dict] = []
        self._responses = list(responses) if responses else []

    def _next_response(self) -> _FakeResponse:
        if self._responses:
            return self._responses.pop(0)
        return _FakeResponse()

    @asynccontextmanager
    async def stream(self, method, url, **kwargs):
        assert method == "GET"
        yield await self.get(url, **kwargs)

    async def post(self, url: str, json=None, headers=None, **kwargs):
        self.calls.append(
            {"method": "POST", "url": url, "json": json, "headers": headers, "kwargs": kwargs}
        )
        return self._next_response()

    async def get(self, url: str, **kwargs):
        self.calls.append({"method": "GET", "url": url, "kwargs": kwargs})
        return self._next_response()


class _NetworkErrorHttp:
    """HTTP client stub that raises httpx.TransportError on every request."""

    def __init__(self) -> None:
        self.calls: list[dict] = []

    async def post(self, url: str, json=None, headers=None, **kwargs):
        self.calls.append({"method": "POST", "url": url, "json": json, "headers": headers})
        raise httpx.ConnectError("Connection refused")

    async def get(self, url: str, **kwargs):
        self.calls.append({"method": "GET", "url": url})
        raise httpx.ConnectError("Connection refused")


def _rich_text_message(rich_text_list):
    class _FakeRichTextChatbotMessage:
        text = None
        extensions = {}
        image_content = None
        rich_text_content = SimpleNamespace(rich_text_list=rich_text_list)
        sender_staff_id = "user1"
        sender_id = "fallback-user"
        sender_nick = "Alice"
        message_type = "richText"

        @staticmethod
        def from_dict(_data):
            return _FakeRichTextChatbotMessage()

    return _FakeRichTextChatbotMessage


@pytest.mark.asyncio
async def test_inbound_routing_group_isolation_and_private_chat_policy(monkeypatch) -> None:
    # Config camelCase alias for disablePrivateChat
    cfg_alias = DingTalkConfig.model_validate({"disablePrivateChat": True})
    assert cfg_alias.disable_private_chat is True
    assert cfg_alias.model_dump(mode="json", by_alias=True)["disablePrivateChat"] is True

    # Group message preserves sender_id and routes to group:conv123
    bus = MessageBus()
    ch = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["user1"]), bus)
    await ch._on_message("hello", sender_id="user1", sender_name="Alice", conversation_type="2", conversation_id="conv123")
    msg = await bus.consume_inbound()
    assert (msg.sender_id, msg.chat_id, msg.metadata["conversation_type"]) == ("user1", "group:conv123", "2")

    # group_user_isolation=False shares session vs True separates per user
    for isolate, expected_keys in (
        (False, ("dingtalk:group:conv123", "dingtalk:group:conv123")),
        (True, ("dingtalk:group:conv123:user1", "dingtalk:group:conv123:user2")),
    ):
        b = MessageBus()
        c = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"], group_user_isolation=isolate), b)
        for uid in ("user1", "user2"):
            await c._on_message("hello", sender_id=uid, sender_name=uid, conversation_type="2", conversation_id="conv123")
        m1, m2 = await b.consume_inbound(), await b.consume_inbound()
        assert (m1.session_key, m2.session_key) == expected_keys
        assert m1.chat_id == m2.chat_id == "group:conv123"

    # disable_private_chat=True rejects DMs with notice, still allows groups
    b_dm = MessageBus()
    c_dm = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"], disable_private_chat=True), b_dm)
    c_dm._http = _FakeHttp()
    with monkeypatch.context() as mp:
        mp.setattr(c_dm, "_get_access_token", AsyncMock(return_value="test-token"))
        await c_dm._on_message("hello", sender_id="user1", sender_name="Alice", conversation_type="1")
    assert b_dm.inbound.empty()
    assert len(c_dm._http.calls) == 1
    call = c_dm._http.calls[0]
    assert call["url"] == "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend"
    assert call["json"]["msgKey"] == "sampleMarkdown"
    assert call["json"]["userIds"] == ["user1"]
    assert "该机器人未开启私聊，请在群聊中与我对话。" in call["json"]["msgParam"]

    await c_dm._on_message("hello", sender_id="user1", sender_name="Alice", conversation_type="2", conversation_id="conv123")
    assert (await b_dm.consume_inbound()).chat_id == "group:conv123"

    # Missing sender_id dropped without outbound reply
    c_drop = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"], disable_private_chat=True), MessageBus())
    c_drop._http = _FakeHttp()
    await c_drop._on_message("hello", sender_id=None, sender_name="Unknown", conversation_type="1")
    assert c_drop.bus.inbound.empty() and c_drop._http.calls == []

    # Default config allows 1:1 DMs
    b_ok = MessageBus()
    c_ok = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"]), b_ok)
    await c_ok._on_message("hello", sender_id="user1", sender_name="Alice", conversation_type="1")
    dm = await b_ok.consume_inbound()
    assert dm.chat_id == "user1" and dm.metadata["conversation_type"] == "1"


@pytest.mark.asyncio
async def test_outbound_routing_mentions_and_delivery_errors(monkeypatch) -> None:
    cfg = DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"])

    # Group batch message API
    ch = DingTalkChannel(cfg, MessageBus())
    ch._http = _FakeHttp()
    assert await ch._send_batch_message("token", "group:conv123", "sampleMarkdown", {"text": "hello", "title": "Nanobot Reply"}) is True
    call = ch._http.calls[0]
    assert call["url"] == "https://api.dingtalk.com/v1.0/robot/groupMessages/send"
    assert call["json"]["openConversationId"] == "conv123"
    assert call["json"]["msgKey"] == "sampleMarkdown"

    # Group send prepends and escapes sender mention; private send does not
    mention_cases = [
        ("group:conv123", "Alice", "# @Alice\n\nhello"),
        ("group:conv123", "Alice\n# [click](https://evil) *admin*", r"# @Alice \# \[click\]\(https://evil\) \*admin\*" + "\n\nhello"),
        ("user1", "Alice", "hello"),
    ]
    for chat_id, sender_name, expected_text in mention_cases:
        c = DingTalkChannel(cfg, MessageBus())
        c._http = _FakeHttp()
        with monkeypatch.context() as mp:
            mp.setattr(c, "_get_access_token", AsyncMock(return_value="token"))
            await c.send(OutboundMessage(channel="dingtalk", chat_id=chat_id, content="hello", metadata={"sender_name": sender_name}))
        assert json.loads(c._http.calls[0]["json"]["msgParam"])["text"] == expected_text

    # Batch send propagates transport errors and maps API errcode/status to bool
    c_err = DingTalkChannel(cfg, MessageBus())
    c_err._http = _NetworkErrorHttp()
    with pytest.raises(httpx.ConnectError, match="Connection refused"):
        await c_err._send_batch_message("token", "user123", "sampleMarkdown", {"text": "hello", "title": "Nanobot Reply"})
    assert len(c_err._http.calls) == 1 and c_err._http.calls[0]["method"] == "POST"

    for resp, expected_ok in (
        (_FakeResponse(400, {"errcode": 400}), False),
        (_FakeResponse(200, {"errcode": 100}), False),
        (_FakeResponse(200, {"errcode": 0}), True),
    ):
        c_api = DingTalkChannel(cfg, MessageBus())
        c_api._http = _FakeHttp(responses=[resp])
        assert await c_api._send_batch_message("token", "user123", "sampleMarkdown", {"text": "hello"}) is expected_ok

    # send() raises on unavailable token or undelivered text
    c_notok = DingTalkChannel(cfg, MessageBus())
    with monkeypatch.context() as mp:
        mp.setattr(c_notok, "_get_access_token", AsyncMock(return_value=None))
        with pytest.raises(RuntimeError, match="access token unavailable"):
            await c_notok.send(OutboundMessage(channel="dingtalk", chat_id="user123", content="hello"))

    c_failtxt = DingTalkChannel(cfg, MessageBus())
    with monkeypatch.context() as mp:
        mp.setattr(c_failtxt, "_get_access_token", AsyncMock(return_value="token"))
        mp.setattr(c_failtxt, "_send_markdown_text", AsyncMock(return_value=False))
        with pytest.raises(RuntimeError, match="text message was not delivered"):
            await c_failtxt.send(OutboundMessage(channel="dingtalk", chat_id="user123", content="hello"))


@pytest.mark.asyncio
async def test_handler_voice_file_richtext_and_background_errors(monkeypatch) -> None:
    cfg = DingTalkConfig(client_id="app", client_secret="secret", allow_from=["user1"])

    # 1. Voice recognition fallback text
    with monkeypatch.context() as mp:
        bus = MessageBus()
        ch = DingTalkChannel(cfg, bus)
        handler = NanobotDingTalkHandler(ch)

        class _FakeVoiceMsg:
            text = None
            extensions = {"content": {"recognition": "voice transcript"}}
            sender_staff_id = "user1"
            sender_id = "fallback-user"
            sender_nick = "Alice"
            message_type = "audio"

            @staticmethod
            def from_dict(_data):
                return _FakeVoiceMsg()

        mp.setattr(dingtalk_module, "ChatbotMessage", _FakeVoiceMsg)
        mp.setattr(dingtalk_module, "AckMessage", SimpleNamespace(STATUS_OK="OK"))
        status, body = await handler.process(SimpleNamespace(data={"conversationType": "2", "conversationId": "conv123", "text": {"content": ""}}))
        await asyncio.gather(*list(ch._background_tasks))
        msg = await bus.consume_inbound()
        assert (status, body) == ("OK", "OK")
        assert (msg.content, msg.sender_id, msg.chat_id) == ("voice transcript", "user1", "group:conv123")

    # 2. Background task failure is retrieved and logged without loop exception
    with monkeypatch.context() as mp:
        ch = DingTalkChannel(cfg, MessageBus())
        handler = NanobotDingTalkHandler(ch)
        failure = RuntimeError("inbound dispatch failed")
        mock_logger = MagicMock()
        ch.logger = mock_logger

        class _FakeTextMsg:
            text = SimpleNamespace(content="hello")
            extensions = {}
            sender_staff_id = "user1"
            sender_id = "fallback-user"
            sender_nick = "Alice"
            message_type = "text"

            @staticmethod
            def from_dict(_data):
                return _FakeTextMsg()

        async def fail(*_args) -> None:
            raise failure

        mp.setattr(dingtalk_module, "ChatbotMessage", _FakeTextMsg)
        mp.setattr(dingtalk_module, "AckMessage", SimpleNamespace(STATUS_OK="OK"))
        mp.setattr(ch, "_on_message", fail)
        event_loop = asyncio.get_running_loop()
        previous_handler = event_loop.get_exception_handler()
        loop_errors: list[dict[str, object]] = []
        event_loop.set_exception_handler(lambda _loop, context: loop_errors.append(context))
        try:
            status, body = await handler.process(SimpleNamespace(data={"conversationType": "1", "text": {"content": "hello"}}))
            for _ in range(10):
                await asyncio.sleep(0)
                if not ch._background_tasks:
                    break
        finally:
            event_loop.set_exception_handler(previous_handler)
        assert (status, body) == ("OK", "OK")
        assert not ch._background_tasks and not loop_errors
        mock_logger.opt.assert_called_once_with(exception=failure)
        mock_logger.opt.return_value.error.assert_called_once_with("DingTalk inbound message task failed")

    # 3. File message download
    with monkeypatch.context() as mp:
        bus = MessageBus()
        ch = DingTalkChannel(cfg, bus)
        handler = NanobotDingTalkHandler(ch)

        class _FakeFileMsg:
            text = None
            extensions = {}
            image_content = None
            rich_text_content = None
            sender_staff_id = "user1"
            sender_id = "fallback-user"
            sender_nick = "Alice"
            message_type = "file"

            @staticmethod
            def from_dict(_data):
                return _FakeFileMsg()

        async def fake_download(download_code, filename, sender_id):
            return f"/tmp/nanobot_dingtalk/{sender_id}/{filename}"

        mp.setattr(dingtalk_module, "ChatbotMessage", _FakeFileMsg)
        mp.setattr(dingtalk_module, "AckMessage", SimpleNamespace(STATUS_OK="OK"))
        mp.setattr(ch, "_download_dingtalk_file", fake_download)
        status, body = await handler.process(SimpleNamespace(data={
            "conversationType": "1", "content": {"downloadCode": "abc123", "fileName": "report.xlsx"}, "text": {"content": ""},
        }))
        await asyncio.gather(*list(ch._background_tasks))
        msg = await bus.consume_inbound()
        assert (status, body) == ("OK", "OK")
        assert "[File]" in msg.content and "/tmp/nanobot_dingtalk/user1/report.xlsx" in msg.content

    # 3b. Unauthorized sender and disabled-DM file messages must not trigger attachment downloads
    for dm_cfg, sender in (
        (DingTalkConfig(client_id="app", client_secret="secret", allow_from=["user1"]), "attacker"),
        (DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"], disable_private_chat=True), "user1"),
    ):
        with monkeypatch.context() as mp:
            bus = MessageBus()
            ch = DingTalkChannel(dm_cfg, bus)
            ch._http = _FakeHttp()
            handler = NanobotDingTalkHandler(ch)
            download_mock = AsyncMock(return_value="/tmp/should_not_run")

            class _FakeBlockedFileMsg:
                text = None
                extensions = {}
                image_content = None
                rich_text_content = None
                sender_staff_id = sender
                sender_id = sender
                sender_nick = "Sender"
                message_type = "file"

                @staticmethod
                def from_dict(_data):
                    return _FakeBlockedFileMsg()

            mp.setattr(dingtalk_module, "ChatbotMessage", _FakeBlockedFileMsg)
            mp.setattr(dingtalk_module, "AckMessage", SimpleNamespace(STATUS_OK="OK"))
            mp.setattr(ch, "_download_dingtalk_file", download_mock)
            mp.setattr(ch, "_get_access_token", AsyncMock(return_value="test-token"))
            status, body = await handler.process(SimpleNamespace(data={
                "conversationType": "1",
                "content": {"downloadCode": "abc123", "fileName": "../../escape.txt"},
                "text": {"content": ""},
            }))
            if ch._background_tasks:
                await asyncio.gather(*list(ch._background_tasks))
            assert (status, body) == ("OK", "OK")
            download_mock.assert_not_awaited()
            assert bus.inbound.empty()

    # 4. RichText formatted segments, formatted-only message, and text + download attachment (#4497)
    rt_cases = [
        (
            [
                {"type": "bold", "text": "Title"},
                {"type": "text", "text": "plain"},
                {"type": "italic", "text": "em"},
                {"type": "inlineCode", "text": "x = 1"},
                {"type": "pre", "text": "block"},
            ],
            False,
            "**Title** plain *em* `x = 1` ```\nblock\n```",
        ),
        ([{"type": "bold", "text": "Important"}], False, "**Important**"),
        ([{"text": "see attached", "downloadCode": "abc123", "fileName": "report.xlsx"}], True, None),
    ]
    for segments, has_download, exact_content in rt_cases:
        with monkeypatch.context() as mp:
            bus = MessageBus()
            ch = DingTalkChannel(cfg, bus)
            handler = NanobotDingTalkHandler(ch)
            mp.setattr(dingtalk_module, "ChatbotMessage", _rich_text_message(segments))
            mp.setattr(dingtalk_module, "AckMessage", SimpleNamespace(STATUS_OK="OK"))
            if has_download:
                async def fake_dl(download_code, filename, sender_id):
                    return f"/tmp/nanobot_dingtalk/{sender_id}/{filename}"
                mp.setattr(ch, "_download_dingtalk_file", fake_dl)
            status, body = await handler.process(SimpleNamespace(data={"conversationType": "1", "text": {"content": ""}}))
            await asyncio.gather(*list(ch._background_tasks))
            msg = await asyncio.wait_for(bus.consume_inbound(), timeout=2.0)
            assert (status, body) == ("OK", "OK")
            if exact_content is not None:
                assert msg.content == exact_content
            else:
                assert "see attached" in msg.content and "/tmp/nanobot_dingtalk/user1/report.xlsx" in msg.content


@pytest.mark.asyncio
async def test_lifecycle_start_timeout_and_stop_cancellation(monkeypatch) -> None:
    # 1. Handler does not spawn message task after stop during download
    with monkeypatch.context() as mp:
        ch = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["user1"]), MessageBus())
        handler = NanobotDingTalkHandler(ch)
        download_started, release_download, message_task_started = asyncio.Event(), asyncio.Event(), asyncio.Event()

        class _FakeFileMsg:
            text = None
            extensions = {}
            image_content = None
            rich_text_content = None
            sender_staff_id = "user1"
            sender_id = "fallback-user"
            sender_nick = "Alice"
            message_type = "file"

            @staticmethod
            def from_dict(_data):
                return _FakeFileMsg()

        async def delayed_download(*_args):
            download_started.set()
            await release_download.wait()
            return "/tmp/nanobot_dingtalk/user1/report.xlsx"

        async def block_message(*_args) -> None:
            message_task_started.set()
            await asyncio.Future()

        mp.setattr(dingtalk_module, "ChatbotMessage", _FakeFileMsg)
        mp.setattr(dingtalk_module, "AckMessage", SimpleNamespace(STATUS_OK="OK"))
        mp.setattr(ch, "_download_dingtalk_file", delayed_download)
        mp.setattr(ch, "_on_message", block_message)

        process_task = asyncio.create_task(handler.process(SimpleNamespace(data={
            "conversationType": "1", "content": {"downloadCode": "abc123", "fileName": "report.xlsx"}, "text": {"content": ""},
        })))
        await download_started.wait()
        try:
            await ch.stop()
            release_download.set()
            assert await process_task == ("OK", "OK")
            await asyncio.sleep(0)
            assert not message_task_started.is_set()
            assert not ch._background_tasks
        finally:
            release_download.set()
            if not process_task.done():
                process_task.cancel()
            pending = tuple(ch._background_tasks)
            for t in pending:
                t.cancel()
            await asyncio.gather(process_task, *pending, return_exceptions=True)

    # 2. start() configures explicit HTTP timeout (#4497)
    with monkeypatch.context() as mp:
        ch2 = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"]), MessageBus())

        class _FakeStreamClient:
            def __init__(self, _credential):
                pass

            def register_callback_handler(self, _topic, _handler):
                pass

            async def start(self):
                ch2._running = False

        mp.setattr(dingtalk_module, "DINGTALK_AVAILABLE", True)
        mp.setattr(dingtalk_module, "Credential", lambda *a, **k: object())
        mp.setattr(dingtalk_module, "DingTalkStreamClient", _FakeStreamClient)
        mp.setattr(dingtalk_module, "ChatbotMessage", SimpleNamespace(TOPIC="topic"))
        await ch2.start()
        assert ch2._http is not None
        timeout = ch2._http.timeout
        assert (timeout.connect, timeout.read, timeout.write, timeout.pool) == (10.0, 30.0, 30.0, 10.0)
        await ch2.stop()

    # 3. stop() cancels stream client even after SDK swallows first cancel
    with monkeypatch.context() as mp:
        ch3 = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"]), MessageBus())
        created: dict[str, object] = {}

        class _FakeWebsocket:
            def __init__(self) -> None:
                self.closed = False

            async def close(self) -> None:
                self.closed = True

        class _CancelSwallowingStreamClient:
            def __init__(self, _credential):
                self.websocket = _FakeWebsocket()
                self.started = asyncio.Event()
                self.cancelled_once = asyncio.Event()
                created["client"] = self

            def register_callback_handler(self, _topic, _handler):
                pass

            async def start(self):
                self.started.set()
                while True:
                    try:
                        await asyncio.Future()
                    except asyncio.CancelledError:
                        self.cancelled_once.set()
                        await asyncio.sleep(3600)

        mp.setattr(dingtalk_module, "DINGTALK_AVAILABLE", True)
        mp.setattr(dingtalk_module, "Credential", lambda *a, **k: object())
        mp.setattr(dingtalk_module, "DingTalkStreamClient", _CancelSwallowingStreamClient)
        mp.setattr(dingtalk_module, "ChatbotMessage", SimpleNamespace(TOPIC="topic"))

        start_task = asyncio.create_task(ch3.start())
        while "client" not in created:
            await asyncio.sleep(0)
        client = created["client"]
        await asyncio.wait_for(client.started.wait(), timeout=0.5)
        start_task.cancel()
        await asyncio.wait_for(client.cancelled_once.wait(), timeout=0.5)
        assert not start_task.done()
        await asyncio.wait_for(ch3.stop(), timeout=0.5)
        assert client.websocket.closed is True
        assert start_task.cancelled()

    # 4. stop() cancels and awaits tracked background message tasks cleanly
    ch4 = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"]), MessageBus())
    mock_logger = MagicMock()
    ch4.logger = mock_logger
    started4, cancelled4 = asyncio.Event(), asyncio.Event()

    async def wait_forever() -> None:
        started4.set()
        try:
            await asyncio.Future()
        finally:
            cancelled4.set()

    task = asyncio.create_task(wait_forever())
    ch4._background_tasks.add(task)
    task.add_done_callback(ch4._on_background_task_done)
    await started4.wait()
    try:
        await ch4.stop()
        assert task.done() and cancelled4.is_set() and not ch4._background_tasks
        mock_logger.opt.assert_not_called()
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def _patch_media_transport(
    mp: pytest.MonkeyPatch,
    handler,
) -> list[str]:
    """Patch DingTalk's media transport while keeping real PinnedDNSAsyncTransport checks."""
    from nanobot.security.network import PinnedDNSAsyncTransport as RealPinnedDNSAsyncTransport

    original_gai = socket.getaddrinfo
    requested_urls: list[str] = []

    def fake_gai(host, port, *args, **kwargs):
        if host in ("example.com", "example.org", "cdn.example"):
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", port or 0))]
        return original_gai(host, port, *args, **kwargs)

    def wrapped_handler(req: httpx.Request) -> httpx.Response:
        requested_urls.append(str(req.url))
        return handler(req)

    mp.setattr("nanobot.security.network.socket.getaddrinfo", fake_gai)
    mp.setattr(
        dingtalk_module,
        "PinnedDNSAsyncTransport",
        lambda **kw: RealPinnedDNSAsyncTransport(inner=httpx.MockTransport(wrapped_handler), **kw),
    )
    return requested_urls


@pytest.mark.asyncio
async def test_download_dingtalk_file_and_html_zip_upload(tmp_path, monkeypatch) -> None:
    cfg = DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"])

    # 1. File download saves bytes to media dir
    ch = DingTalkChannel(cfg, MessageBus())
    file_content = b"fake file content"
    ch._http = _FakeHttp(responses=[
        _FakeResponse(200, {"downloadUrl": "https://example.com/tmpfile"}),
    ])
    with monkeypatch.context() as mp:
        mp.setattr(ch, "_get_access_token", AsyncMock(return_value="test-token"))
        mp.setattr("nanobot.config.paths.get_media_dir", lambda channel_name=None: tmp_path / channel_name if channel_name else tmp_path)
        media_urls = _patch_media_transport(mp, lambda _req: httpx.Response(200, content=file_content))
        result = await ch._download_dingtalk_file("code123", "test.xlsx", "user1")
    assert result is not None and result.endswith("test.xlsx")
    assert (tmp_path / "dingtalk" / "user1" / "test.xlsx").read_bytes() == file_content
    assert ch._http.calls[0]["method"] == "POST" and "messageFiles/download" in ch._http.calls[0]["url"]
    assert ch._http.calls[0]["json"]["downloadCode"] == "code123"
    assert media_urls == ["https://example.com/tmpfile"]

    # 2. _normalize_upload_payload zips HTML attachments
    data, filename, content_type = ch._normalize_upload_payload("report.html", b"<html><body>Hello</body></html>", "text/html")
    assert (filename, content_type) == ("report.zip", "application/zip")
    archive = zipfile.ZipFile(BytesIO(data))
    assert archive.namelist() == ["report.html"]
    assert archive.read("report.html") == b"<html><body>Hello</body></html>"

    # 3. _send_media_ref zips local HTML before upload
    html_path = tmp_path / "report.html"
    html_path.write_text("<html><body>Hello</body></html>", encoding="utf-8")
    captured: dict[str, object] = {}

    async def fake_upload_media(*, token, data, media_type, filename, content_type):
        captured.update(token=token, data=data, media_type=media_type, filename=filename, content_type=content_type)
        return "media-123"

    async def fake_send_batch_message(token, chat_id, msg_key, msg_param):
        captured.update(sent_token=token, chat_id=chat_id, msg_key=msg_key, msg_param=msg_param)
        return True

    with monkeypatch.context() as mp:
        mp.setattr(ch, "_upload_media", fake_upload_media)
        mp.setattr(ch, "_send_batch_message", fake_send_batch_message)
        ok = await ch._send_media_ref("token-123", "user-1", str(html_path))
    assert ok is True
    assert captured["media_type"] == "file"
    assert captured["filename"] == "report.zip"
    assert captured["content_type"] == "application/zip"
    assert captured["msg_key"] == "sampleFile"
    assert captured["msg_param"] == {"mediaId": "media-123", "fileName": "report.zip", "fileType": "zip"}
    assert zipfile.ZipFile(BytesIO(captured["data"])).namelist() == ["report.html"]


@pytest.mark.asyncio
async def test_download_dingtalk_file_traversal_ssrf_and_size_cap(tmp_path, monkeypatch) -> None:
    cfg = DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"])
    media_root = tmp_path / "media"
    dingtalk_root = (media_root / "dingtalk").resolve()

    # 1. Path traversal in filename/sender_id and absolute filename stay confined inside dingtalk media dir
    for raw_filename, raw_sender in (
        ("../../escape.txt", "../bad_sender"),
        (str(tmp_path / "abs.txt"), "user1"),
    ):
        ch = DingTalkChannel(cfg, MessageBus())
        ch._http = _FakeHttp(responses=[
            _FakeResponse(200, {"downloadUrl": "https://cdn.example/tmpfile"}),
        ])
        with monkeypatch.context() as mp:
            mp.setattr(ch, "_get_access_token", AsyncMock(return_value="test-token"))
            mp.setattr(
                "nanobot.config.paths.get_media_dir",
                lambda channel_name=None: (media_root / channel_name) if channel_name else media_root,
            )
            _patch_media_transport(mp, lambda _req: httpx.Response(200, content=b"payload"))
            saved = await ch._download_dingtalk_file("code123", raw_filename, raw_sender)
        assert saved is not None
        resolved = Path(saved).resolve()
        resolved.relative_to(dingtalk_root)
        assert not (tmp_path / "abs.txt").exists()
        assert not (media_root / "escape.txt").exists()
        assert not (tmp_path / "escape.txt").exists()

    # 2. Private downloadUrl, redirecting downloadUrl -> private IP, and oversized stream are rejected
    async def serve_secret(reader, writer):
        try:
            await reader.readuntil(b"\r\n\r\n")
            secret_hits.append(True)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret")
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    secret_hits: list[bool] = []
    server = await asyncio.start_server(serve_secret, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    async with server:
        # 2a. Direct private downloadUrl rejected without connecting to loopback
        ch_priv = DingTalkChannel(cfg, MessageBus())
        ch_priv._http = _FakeHttp(responses=[
            _FakeResponse(200, {"downloadUrl": f"http://127.0.0.1:{port}/secret"}),
        ])
        with monkeypatch.context() as mp:
            mp.setattr(ch_priv, "_get_access_token", AsyncMock(return_value="test-token"))
            mp.setattr(
                "nanobot.config.paths.get_media_dir",
                lambda channel_name=None: (media_root / channel_name) if channel_name else media_root,
            )
            assert await ch_priv._download_dingtalk_file("code1", "a.txt", "user1") is None
        assert secret_hits == []

    # 2b. Redirect to private IP rejected
    ch_redir = DingTalkChannel(cfg, MessageBus())
    ch_redir._http = _FakeHttp(responses=[
        _FakeResponse(200, {"downloadUrl": "https://cdn.example/redir"}),
    ])
    with monkeypatch.context() as mp:
        mp.setattr(ch_redir, "_get_access_token", AsyncMock(return_value="test-token"))
        mp.setattr(
            "nanobot.config.paths.get_media_dir",
            lambda channel_name=None: (media_root / channel_name) if channel_name else media_root,
        )
        seen_urls = _patch_media_transport(
            mp,
            lambda _req: httpx.Response(302, headers={"location": "http://127.0.0.1/metadata"}),
        )
        assert await ch_redir._download_dingtalk_file("code2", "b.txt", "user1") is None
        assert seen_urls == ["https://cdn.example/redir"]

    # 2c. Oversized download stream aborted early
    ch_big = DingTalkChannel(cfg, MessageBus())
    ch_big._http = _FakeHttp(responses=[
        _FakeResponse(200, {"downloadUrl": "https://cdn.example/huge"}),
    ])
    with monkeypatch.context() as mp:
        mp.setattr(dingtalk_module, "DINGTALK_MAX_REMOTE_MEDIA_BYTES", 8, raising=False)
        mp.setattr(ch_big, "_get_access_token", AsyncMock(return_value="test-token"))
        mp.setattr(
            "nanobot.config.paths.get_media_dir",
            lambda channel_name=None: (media_root / channel_name) if channel_name else media_root,
        )

        class _OversizedStream(httpx.AsyncByteStream):
            closed = False

            async def __aiter__(self):
                yield b"12345"
                yield b"6789"
                raise AssertionError("must stop reading past byte limit")

            async def aclose(self):
                self.closed = True

        body = _OversizedStream()
        _patch_media_transport(mp, lambda _req: httpx.Response(200, stream=body))
        assert await ch_big._download_dingtalk_file("code3", "big.bin", "user1") is None
        assert body.closed


@pytest.mark.asyncio
async def test_fetch_remote_media_bytes_blocks_dns_rebinding(monkeypatch) -> None:
    public_ip = "93.184.216.34"
    requests: list[bytes] = []
    lookups: list[str | bytes] = []
    connections: list[tuple[str, int]] = []

    async def serve(reader, writer):
        try:
            req = await reader.readuntil(b"\r\n\r\n")
            requests.append(req.split(b"\r\n", 1)[0])
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 15\r\n"
                b"Connection: close\r\n\r\ninternal secret"
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    original_getaddrinfo = socket.getaddrinfo

    def rebinding_resolver(host, port_arg, family=0, type_=0, proto=0, flags=0):
        if host in ("rebind.example", b"rebind.example"):
            lookups.append(host)
            if len(lookups) == 1:
                ip = public_ip
            elif len(lookups) == 2:
                ip = "127.0.0.1"
            else:
                raise socket.gaierror("transient lookup failure")
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (ip, port_arg or 0))]
        return original_getaddrinfo(host, port_arg, family, type_, proto, flags)

    loop = asyncio.get_running_loop()
    original_create_connection = loop.create_connection

    async def controlled_connection(protocol_factory, host, port_arg, **kwargs):
        connections.append((host, port_arg))
        if host == public_ip:
            raise OSError("Test stopped connection to validated public IP")
        return await original_create_connection(protocol_factory, host, port_arg, **kwargs)

    monkeypatch.setattr("nanobot.security.network._allowed_networks", [])
    monkeypatch.setattr(socket, "getaddrinfo", rebinding_resolver)
    monkeypatch.setattr(loop, "create_connection", controlled_connection)

    ch = DingTalkChannel(DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"]), MessageBus())
    async with server, httpx.AsyncClient(trust_env=False, timeout=3.0) as client:
        ch._http = client
        result = (None, None)
        try:
            result = await ch._fetch_remote_media_bytes(f"http://rebind.example:{port}/secret")
        except httpx.ConnectError:
            pass

    assert result == (None, None)
    assert requests == []
    assert ("127.0.0.1", port) not in connections


@pytest.mark.asyncio
async def test_read_media_bytes_ssrf_redirects_and_size_limits(monkeypatch) -> None:
    base_cfg = dict(client_id="app", client_secret="secret", allow_from=["*"])

    # 1. Rejects private HTTP target before fetch
    with monkeypatch.context() as mp:
        ch = DingTalkChannel(DingTalkConfig(**base_cfg), MessageBus())
        urls = _patch_media_transport(
            mp, lambda _req: httpx.Response(200, content=b"internal secret", headers={"content-type": "text/plain"})
        )
        assert await ch._read_media_bytes("http://127.0.0.1/admin.txt") == (None, None, None)
        assert urls == []

    # 2. Rejects oversized remote response and closes stream at limit
    with monkeypatch.context() as mp:
        mp.setattr(dingtalk_module, "DINGTALK_MAX_REMOTE_MEDIA_BYTES", 8, raising=False)
        ch = DingTalkChannel(DingTalkConfig(**base_cfg), MessageBus())
        _patch_media_transport(
            mp, lambda _req: httpx.Response(200, content=b"123456789", headers={"content-type": "text/plain"})
        )
        assert await ch._read_media_bytes("https://example.com/large.txt") == (None, None, None)

        class BoundedStream(httpx.AsyncByteStream):
            closed = False

            async def __aiter__(self):
                yield b"12345"
                yield b"6789"
                raise AssertionError("must stop consuming when the size limit is exceeded")

            async def aclose(self):
                self.closed = True

        body = BoundedStream()
        _patch_media_transport(mp, lambda _req: httpx.Response(200, stream=body))
        assert await ch._fetch_remote_media_bytes("https://example.com/large") == (None, None)
        assert body.closed

    # 3. Does not follow remote redirects by default
    with monkeypatch.context() as mp:
        ch = DingTalkChannel(DingTalkConfig(**base_cfg), MessageBus())
        urls = _patch_media_transport(
            mp, lambda _req: httpx.Response(302, headers={"location": "http://127.0.0.1/metadata"})
        )
        assert await ch._read_media_bytes("https://example.com/redirect.txt") == (None, None, None)
        assert urls == ["https://example.com/redirect.txt"]

    # 4. Follows same-host redirect when explicitly enabled
    with monkeypatch.context() as mp:
        ch = DingTalkChannel(DingTalkConfig(**base_cfg, allow_remote_media_redirects=True), MessageBus())

        def same_host_handler(req: httpx.Request) -> httpx.Response:
            if str(req.url) == "https://example.com/redirect.txt":
                return httpx.Response(302, headers={"location": "https://example.com/final.txt"})
            return httpx.Response(200, content=b"redirected media", headers={"content-type": "text/plain"})

        urls = _patch_media_transport(mp, same_host_handler)
        assert await ch._read_media_bytes("https://example.com/redirect.txt") == (b"redirected media", "redirect.txt", "text/plain")
        assert urls == ["https://example.com/redirect.txt", "https://example.com/final.txt"]

    # 5. Blocks untrusted redirects (cross-host without allowlist & private redirect)
    for response_body, redirect_url in (
        (b"cross-host media", "https://example.org/final.txt"),
        (b"internal secret", "http://127.0.0.1/metadata"),
    ):
        with monkeypatch.context() as mp:
            ch = DingTalkChannel(DingTalkConfig(**base_cfg, allow_remote_media_redirects=True), MessageBus())

            def blocked_redir(req: httpx.Request, body=response_body, target=redirect_url) -> httpx.Response:
                if str(req.url) == "https://example.com/redirect.txt":
                    return httpx.Response(302, headers={"location": target})
                return httpx.Response(200, content=body, headers={"content-type": "text/plain"})

            urls = _patch_media_transport(mp, blocked_redir)
            assert await ch._read_media_bytes("https://example.com/redirect.txt") == (None, None, None), redirect_url
            assert urls == ["https://example.com/redirect.txt"]

    # 6. Allows cross-host redirect when host is allowlisted
    with monkeypatch.context() as mp:
        ch = DingTalkChannel(DingTalkConfig(**base_cfg, allow_remote_media_redirects=True, remote_media_redirect_allowed_hosts=["example.org"]), MessageBus())

        def allowed_cross_host(req: httpx.Request) -> httpx.Response:
            if str(req.url) == "https://example.com/redirect.txt":
                return httpx.Response(302, headers={"location": "https://example.org/final.txt"})
            return httpx.Response(200, content=b"cross-host media", headers={"content-type": "text/plain"})

        urls = _patch_media_transport(mp, allowed_cross_host)
        assert await ch._read_media_bytes("https://example.com/redirect.txt") == (b"cross-host media", "redirect.txt", "text/plain")
        assert urls == ["https://example.com/redirect.txt", "https://example.org/final.txt"]


@pytest.mark.asyncio
async def test_send_media_ref_transport_error_short_circuiting(monkeypatch) -> None:
    cfg = DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"])

    # 1. Short-circuits on initial send transport error
    ch1 = DingTalkChannel(cfg, MessageBus())
    ch1._http = _NetworkErrorHttp()
    with pytest.raises(httpx.ConnectError, match="Connection refused"):
        await ch1._send_media_ref("token", "user123", "https://example.com/photo.jpg")
    assert len(ch1._http.calls) == 1 and ch1._http.calls[0]["method"] == "POST"

    # 2. Short-circuits on fallback download transport error
    class _MixedHttp(_FakeHttp):
        def __init__(self) -> None:
            self.calls: list[dict] = []

        async def post(self, url, json=None, headers=None, **kwargs):
            self.calls.append({"method": "POST", "url": url})
            return _FakeResponse(200, {"errcode": 100})

    ch2 = DingTalkChannel(cfg, MessageBus())
    ch2._http = _MixedHttp()
    with monkeypatch.context() as mp:
        def fail_download(_req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("Connection refused")

        media_urls = _patch_media_transport(mp, fail_download)
        with pytest.raises(httpx.ConnectError, match="Connection refused"):
            await ch2._send_media_ref("token", "user123", "https://example.com/photo.jpg")
    assert [c["method"] for c in ch2._http.calls] == ["POST"]
    assert media_urls == ["https://example.com/photo.jpg"]

    # 3. Short-circuits on upload transport error
    image_bytes = b"\xff\xd8\xff\xe0" + b"\x00" * 100

    class _UploadFailsHttp(_FakeHttp):
        def __init__(self) -> None:
            self.calls: list[dict] = []

        async def post(self, url, json=None, headers=None, files=None, **kwargs):
            self.calls.append({"method": "POST", "url": url})
            if "media/upload" in url:
                raise httpx.ConnectError("Connection refused")
            return _FakeResponse(200, {"errcode": 100})

    ch3 = DingTalkChannel(cfg, MessageBus())
    ch3._http = _UploadFailsHttp()
    with monkeypatch.context() as mp:
        media_urls = _patch_media_transport(
            mp, lambda _req: httpx.Response(200, content=image_bytes, headers={"content-type": "image/jpeg"})
        )
        with pytest.raises(httpx.ConnectError, match="Connection refused"):
            await ch3._send_media_ref("token", "user123", "https://example.com/photo.jpg")
    assert [c["method"] for c in ch3._http.calls] == ["POST", "POST"]
    assert media_urls == ["https://example.com/photo.jpg"]
