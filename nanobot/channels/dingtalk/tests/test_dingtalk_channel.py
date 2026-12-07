import asyncio
import json
import zipfile
from contextlib import asynccontextmanager
from io import BytesIO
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


@pytest.mark.asyncio
async def test_download_dingtalk_file_and_html_zip_upload(tmp_path, monkeypatch) -> None:
    cfg = DingTalkConfig(client_id="app", client_secret="secret", allow_from=["*"])

    # 1. File download saves bytes to media dir
    ch = DingTalkChannel(cfg, MessageBus())
    file_content = b"fake file content"
    ch._http = _FakeHttp(responses=[
        _FakeResponse(200, {"downloadUrl": "https://example.com/tmpfile"}),
        _FakeResponse(200, content=file_content),
    ])
    with monkeypatch.context() as mp:
        mp.setattr(ch, "_get_access_token", AsyncMock(return_value="test-token"))
        mp.setattr("nanobot.config.paths.get_media_dir", lambda channel_name=None: tmp_path / channel_name if channel_name else tmp_path)
        result = await ch._download_dingtalk_file("code123", "test.xlsx", "user1")
    assert result is not None and result.endswith("test.xlsx")
    assert (tmp_path / "dingtalk" / "user1" / "test.xlsx").read_bytes() == file_content
    assert ch._http.calls[0]["method"] == "POST" and "messageFiles/download" in ch._http.calls[0]["url"]
    assert ch._http.calls[0]["json"]["downloadCode"] == "code123"
    assert ch._http.calls[1]["method"] == "GET"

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
async def test_read_media_bytes_ssrf_redirects_and_size_limits(monkeypatch) -> None:
    base_cfg = dict(client_id="app", client_secret="secret", allow_from=["*"])

    # 1. Rejects private HTTP target before fetch
    ch = DingTalkChannel(DingTalkConfig(**base_cfg), MessageBus())
    ch._http = _FakeHttp(responses=[_FakeResponse(200, content=b"internal secret", headers={"content-type": "text/plain"}, url="http://127.0.0.1/admin.txt")])
    assert await ch._read_media_bytes("http://127.0.0.1/admin.txt") == (None, None, None)
    assert ch._http.calls == []

    # 2. Rejects private redirect result
    ch = DingTalkChannel(DingTalkConfig(**base_cfg), MessageBus())
    ch._http = _FakeHttp(responses=[_FakeResponse(200, content=b"metadata bytes", headers={"content-type": "text/plain"}, url="http://127.0.0.1/metadata")])
    assert await ch._read_media_bytes("https://example.com/safe.txt") == (None, None, None)
    assert len(ch._http.calls) == 1

    # 3. Rejects oversized remote response and closes stream at limit
    with monkeypatch.context() as mp:
        mp.setattr(dingtalk_module, "DINGTALK_MAX_REMOTE_MEDIA_BYTES", 8, raising=False)
        ch = DingTalkChannel(DingTalkConfig(**base_cfg), MessageBus())
        ch._http = _FakeHttp(responses=[_FakeResponse(200, content=b"123456789", headers={"content-type": "text/plain"}, url="https://example.com/large.txt")])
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
        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda req: httpx.Response(200, stream=body))) as client:
            ch._http = client
            assert await ch._fetch_remote_media_bytes("https://example.com/large") == (None, None)
        assert body.closed

    # 4. Does not follow remote redirects by default
    ch = DingTalkChannel(DingTalkConfig(**base_cfg), MessageBus())
    ch._http = _FakeHttp(responses=[_FakeResponse(302, headers={"location": "http://127.0.0.1/metadata"}, url="https://example.com/redirect.txt")])
    assert await ch._read_media_bytes("https://example.com/redirect.txt") == (None, None, None)
    assert ch._http.calls[0]["kwargs"]["follow_redirects"] is False

    # 5. Follows same-host redirect when explicitly enabled
    ch = DingTalkChannel(DingTalkConfig(**base_cfg, allow_remote_media_redirects=True), MessageBus())
    ch._http = _FakeHttp(responses=[
        _FakeResponse(302, headers={"location": "https://example.com/final.txt"}, url="https://example.com/redirect.txt"),
        _FakeResponse(200, content=b"redirected media", headers={"content-type": "text/plain"}, url="https://example.com/final.txt"),
    ])
    assert await ch._read_media_bytes("https://example.com/redirect.txt") == (b"redirected media", "redirect.txt", "text/plain")
    assert [c["url"] for c in ch._http.calls] == ["https://example.com/redirect.txt", "https://example.com/final.txt"]
    assert all(c["kwargs"]["follow_redirects"] is False for c in ch._http.calls)

    # 6. Blocks untrusted redirects (cross-host without allowlist & private redirect)
    for response_body, redirect_url in (
        (b"cross-host media", "https://example.org/final.txt"),
        (b"internal secret", "http://127.0.0.1/metadata"),
    ):
        ch = DingTalkChannel(DingTalkConfig(**base_cfg, allow_remote_media_redirects=True), MessageBus())
        ch._http = _FakeHttp(responses=[
            _FakeResponse(302, headers={"location": redirect_url}, url="https://example.com/redirect.txt"),
            _FakeResponse(200, content=response_body, headers={"content-type": "text/plain"}, url=redirect_url),
        ])
        assert await ch._read_media_bytes("https://example.com/redirect.txt") == (None, None, None), redirect_url
        assert [c["url"] for c in ch._http.calls] == ["https://example.com/redirect.txt"]

    # 7. Allows cross-host redirect when host is allowlisted
    ch = DingTalkChannel(DingTalkConfig(**base_cfg, allow_remote_media_redirects=True, remote_media_redirect_allowed_hosts=["example.org"]), MessageBus())
    ch._http = _FakeHttp(responses=[
        _FakeResponse(302, headers={"location": "https://example.org/final.txt"}, url="https://example.com/redirect.txt"),
        _FakeResponse(200, content=b"cross-host media", headers={"content-type": "text/plain"}, url="https://example.org/final.txt"),
    ])
    assert await ch._read_media_bytes("https://example.com/redirect.txt") == (b"cross-host media", "redirect.txt", "text/plain")
    assert [c["url"] for c in ch._http.calls] == ["https://example.com/redirect.txt", "https://example.org/final.txt"]


@pytest.mark.asyncio
async def test_send_media_ref_transport_error_short_circuiting() -> None:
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

        async def get(self, url, **kwargs):
            self.calls.append({"method": "GET", "url": url})
            raise httpx.ConnectError("Connection refused")

    ch2 = DingTalkChannel(cfg, MessageBus())
    ch2._http = _MixedHttp()
    with pytest.raises(httpx.ConnectError, match="Connection refused"):
        await ch2._send_media_ref("token", "user123", "https://example.com/photo.jpg")
    assert [c["method"] for c in ch2._http.calls] == ["POST", "GET"]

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

        async def get(self, url, **kwargs):
            self.calls.append({"method": "GET", "url": url})
            return _FakeResponse(200, content=image_bytes, headers={"content-type": "image/jpeg"})

    ch3 = DingTalkChannel(cfg, MessageBus())
    ch3._http = _UploadFailsHttp()
    with pytest.raises(httpx.ConnectError, match="Connection refused"):
        await ch3._send_media_ref("token", "user123", "https://example.com/photo.jpg")
    assert [c["method"] for c in ch3._http.calls] == ["POST", "GET", "POST"]
