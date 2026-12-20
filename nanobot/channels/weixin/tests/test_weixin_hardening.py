from __future__ import annotations

import asyncio
import json
import socket
import time
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.channels.weixin.manifest import SETUP_SPEC
from nanobot.channels.weixin.runtime import (
    ITEM_TOOL_CALL_RESULT,
    ITEM_TOOL_CALL_START,
    WEIXIN_MAX_MESSAGE_LEN,
    WeixinAPIError,
    WeixinAuthError,
    WeixinChannel,
    WeixinConfig,
    WeixinQuotaError,
    sanitize_weixin_markdown,
    split_weixin_message,
)
from nanobot.config.schema import Config
from nanobot.security.network import UnsafeURLRequestError


def _channel(**config: object) -> WeixinChannel:
    return WeixinChannel(
        WeixinConfig.model_validate(
            {"enabled": True, "allowFrom": ["*"], **config}
        ),
        MessageBus(),
    )


def _ready_channel(**config: object) -> WeixinChannel:
    channel = _channel(**config)
    channel._client = object()
    channel._token = "bot-token"
    channel._context_tokens["wx-user"] = "ctx-1"
    channel._context_token_at["wx-user"] = time.time()
    channel._typing_tickets["wx-user"] = {
        "ticket": "",
        "next_fetch_at": time.time() + 3600,
    }
    return channel


def test_weixin_config_defaults_manifest_and_manager_build(tmp_path) -> None:
    config = WeixinConfig()
    assert WEIXIN_MAX_MESSAGE_LEN == 1800
    assert config.send_progress is False
    assert config.send_tool_hints is False
    assert config.reply_progress_messages is False
    assert config.context_message_budget == 8
    assert config.block_streaming is False

    runtime_fields = set(config.model_dump(mode="json", by_alias=True))
    assert set(SETUP_SPEC.fields) == runtime_fields - {"enabled"}

    opt_in = WeixinConfig(reply_progress_messages=True)
    assert opt_in.send_progress is True
    assert opt_in.send_tool_hints is True

    manager_cases = [
        ({"enabled": True}, False, False),
        ({"enabled": True, "replyProgressMessages": True}, True, True),
        ({"enabled": True, "sendProgress": True, "sendToolHints": False}, True, False),
    ]
    for idx, (section, send_progress, send_tool_hints) in enumerate(manager_cases):
        case_dir = tmp_path / f"case_{idx}"
        case_dir.mkdir()
        app_config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
        manager = ChannelManager(app_config, MessageBus(), config_path=case_dir / "config.json")
        channel = manager._build_channel(WeixinChannel, section)
        assert channel.send_progress is send_progress, section
        assert channel.send_tool_hints is send_tool_hints, section


def test_weixin_markdown_sanitization_and_splitting() -> None:
    content = "before <tag> `x<y>`\n```python\na<b\n```\n![drop](https://x.test/a.png)"
    sanitized = sanitize_weixin_markdown(content)
    assert "before ＜tag＞" in sanitized
    assert "`x<y>`" in sanitized
    assert "a<b" in sanitized
    assert "![drop]" not in sanitized

    chunks = split_weixin_message("```python\n" + ("x" * 4000) + "\n```")
    assert len(chunks) >= 3
    assert all(len(chunk) <= WEIXIN_MAX_MESSAGE_LEN for chunk in chunks)
    assert all(chunk.count("```") % 2 == 0 for chunk in chunks)


@pytest.mark.asyncio
async def test_weixin_error_classification_and_retry_contracts(monkeypatch) -> None:
    channel = _channel()

    # Business error classification and retry contracts.
    with pytest.raises(WeixinQuotaError) as quota:
        channel._raise_for_api_error("sendmessage", {"ret": -2})
    with pytest.raises(WeixinAuthError) as auth:
        channel._raise_for_api_error("getupdates", {"errcode": -14})
    with pytest.raises(WeixinAPIError) as rejected:
        channel._raise_for_api_error("sendmessage", {"ret": -100})

    assert channel.should_retry_send_error(quota.value) is False
    assert channel.should_retry_send_error(auth.value) is False
    assert channel.should_retry_send_error(rejected.value) is False
    assert channel.should_retry_send_error(httpx.ReadTimeout("slow")) is True

    request = httpx.Request("POST", "https://ilinkai.weixin.qq.com/send")
    for status_code in (408, 425, 429, 503):
        response = httpx.Response(status_code, request=request)
        error = httpx.HTTPStatusError(
            "retryable response",
            request=request,
            response=response,
        )
        assert channel.should_retry_send_error(error) is True, status_code

    rejected_http = httpx.HTTPStatusError(
        "bad request",
        request=request,
        response=httpx.Response(400, request=request),
    )
    assert channel.should_retry_send_error(rejected_http) is False

    # ret and errcode are classified independently.
    with pytest.raises(WeixinQuotaError):
        channel._raise_for_api_error("sendmessage", {"ret": -2, "errcode": -100})
    with pytest.raises(WeixinAuthError):
        channel._raise_for_api_error("getupdates", {"ret": -14, "errcode": -100})

    # ChannelManager does not retry permanent Weixin errors.
    manager = ChannelManager.__new__(ChannelManager)
    manager.config = Config.model_validate({"channels": {"sendMaxRetries": 3}})
    manager.bus = MessageBus()
    manager._outbound_sends = asyncio.Semaphore(32)
    failing_channel = _channel()
    failing_channel.send = AsyncMock(
        side_effect=WeixinAPIError(
            "sendmessage",
            errcode=-1,
            errmsg="business rejection",
            retryable=False,
        )
    )
    sleep = AsyncMock()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.manager.asyncio.sleep", sleep)
        await manager._send_with_retry(
            failing_channel,
            OutboundMessage(channel="weixin", chat_id="wx-user", content="test"),
        )
    failing_channel.send.assert_awaited_once()
    sleep.assert_not_awaited()


@pytest.mark.asyncio
async def test_weixin_lifecycle_polling_and_http_clients(tmp_path, monkeypatch) -> None:
    # start() suppresses httpx polling logs.
    log_channel = _channel(token="bot-token")
    redirect = Mock()

    async def poll_once() -> None:
        log_channel._running = False

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.weixin.runtime.redirect_lib_logging", redirect)
        mp.setattr(log_channel, "_notify_lifecycle", AsyncMock())
        mp.setattr(log_channel, "_poll_once", poll_once)
        await log_channel.start()
    redirect.assert_called_once_with("httpx", level="WARNING")

    # HTTP clients created across connect, login, and start ignore system proxy.
    captured: list[dict[str, object]] = []

    class FakeClient:
        async def aclose(self) -> None:
            return None

    def make_client(**kwargs: object) -> FakeClient:
        captured.append(kwargs)
        return FakeClient()

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.weixin.runtime.httpx.AsyncClient", make_client)

        connect_channel = _channel(stateDir=str(tmp_path / "connect"))
        connect_channel.connect_open_client()
        await connect_channel.connect_close_client()

        login_channel = _channel(stateDir=str(tmp_path / "login"))
        login_channel._qr_login = AsyncMock(return_value=True)
        assert await login_channel.login() is True

        start_channel = _channel(token="configured-token", stateDir=str(tmp_path / "start"))

        async def stop_after_poll() -> None:
            start_channel._running = False

        start_channel._notify_lifecycle = AsyncMock()
        start_channel._poll_once = AsyncMock(side_effect=stop_after_poll)
        await start_channel.start()
        await start_channel.stop()

    assert len(captured) == 3
    assert all(kwargs["trust_env"] is False for kwargs in captured)

    # Lifecycle notifications are best effort on timeout and API rejection.
    lifecycle_channel = _ready_channel()
    lifecycle_channel._api_post = AsyncMock(side_effect=[
        httpx.ReadTimeout("upstream unavailable"),
        {"ret": -100, "errmsg": "upstream rejected notification"},
    ])
    await lifecycle_channel._notify_lifecycle("start")
    await lifecycle_channel._notify_lifecycle("stop")
    assert [call.args[0] for call in lifecycle_channel._api_post.await_args_list] == [
        "ilink/bot/msg/notifystart",
        "ilink/bot/msg/notifystop",
    ]

    # stop() cancels inflight long poll and clears _poll_task.
    cancel_channel = _channel(token="configured-token")
    poll_started = asyncio.Event()
    poll_cancelled = asyncio.Event()

    async def blocking_poll() -> None:
        poll_started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            poll_cancelled.set()
            raise

    cancel_channel._new_http_client = lambda _timeout: FakeClient()  # type: ignore[method-assign]
    cancel_channel._notify_lifecycle = AsyncMock()
    cancel_channel._poll_once = blocking_poll  # type: ignore[method-assign]

    start_task = asyncio.create_task(cancel_channel.start())
    await asyncio.wait_for(poll_started.wait(), timeout=1)
    await asyncio.wait_for(cancel_channel.stop(), timeout=1)
    await asyncio.wait_for(start_task, timeout=1)

    assert poll_cancelled.is_set()
    assert cancel_channel._poll_task is None


@pytest.mark.asyncio
async def test_weixin_qr_fetch_local_token_handling(tmp_path) -> None:
    # Posts known persisted local tokens.
    known_dir = tmp_path / "known"
    known_dir.mkdir()
    (known_dir / "account.json").write_text(
        json.dumps({"token": "persisted-token"}),
        encoding="utf-8",
    )
    known_channel = _channel(stateDir=str(known_dir))
    known_channel._api_post = AsyncMock(
        return_value={"qrcode": "qr-1", "qrcode_img_content": "https://qr.test/1"}
    )
    assert await known_channel._fetch_qr_code() == ("qr-1", "https://qr.test/1")
    known_channel._api_post.assert_awaited_once_with(
        "ilink/bot/get_bot_qrcode?bot_type=3",
        {"local_token_list": ["persisted-token"]},
        auth=False,
        include_base_info=False,
    )

    # Retries without rejected local tokens on ret=-3.
    retry_dir = tmp_path / "retry"
    retry_dir.mkdir()
    (retry_dir / "account.json").write_text(
        json.dumps({"token": "invalid-token"}),
        encoding="utf-8",
    )
    retry_channel = _channel(stateDir=str(retry_dir))
    retry_channel._api_post = AsyncMock(
        side_effect=[
            {"ret": -3},
            {"ret": 0, "qrcode": "qr-1", "qrcode_img_content": "https://qr.test/1"},
        ]
    )
    assert await retry_channel._fetch_qr_code() == ("qr-1", "https://qr.test/1")
    assert [call.args[1] for call in retry_channel._api_post.await_args_list] == [
        {"local_token_list": ["invalid-token"]},
        {"local_token_list": []},
    ]

    # Does not retry invalid request when no local tokens exist.
    empty_channel = _channel(stateDir=str(tmp_path / "empty"))
    empty_channel._api_post = AsyncMock(return_value={"ret": -3})
    with pytest.raises(WeixinAPIError, match="get_bot_qrcode failed.*ret=-3"):
        await empty_channel._fetch_qr_code()
    empty_channel._api_post.assert_awaited_once()


@pytest.mark.asyncio
async def test_weixin_outbound_quota_retry_streaming_and_progress() -> None:
    # Retry reuses client_id and skips already-completed chunks.
    retry_channel = _ready_channel()
    request = httpx.Request("POST", "https://ilinkai.weixin.qq.com/ilink/bot/sendmessage")
    retry_channel._api_post = AsyncMock(
        side_effect=[
            {"ret": 0},
            httpx.ReadTimeout("ambiguous timeout", request=request),
            {"ret": 0},
        ]
    )
    long_msg = OutboundMessage(
        channel="weixin",
        chat_id="wx-user",
        content="x" * (WEIXIN_MAX_MESSAGE_LEN + 200),
    )
    with pytest.raises(httpx.ReadTimeout):
        await retry_channel.send(long_msg)
    await retry_channel.send(long_msg)
    bodies = [call.args[1] for call in retry_channel._api_post.await_args_list]
    client_ids = [body["msg"]["client_id"] for body in bodies]
    assert client_ids[0] != client_ids[1]
    assert client_ids[1] == client_ids[2]
    assert retry_channel._context_send_counts["ctx-1"] == 2

    # Quota rejection defers final answer until a fresh context arrives.
    defer_channel = _ready_channel()
    defer_channel._api_post = AsyncMock(side_effect=[{"ret": -2}, {"ret": 0}])
    deferred_msg = OutboundMessage(
        channel="weixin",
        chat_id="wx-user",
        content="deferred answer",
    )
    with pytest.raises(WeixinQuotaError):
        await defer_channel.send(deferred_msg)
    first_client_id = defer_channel._api_post.await_args_list[0].args[1]["msg"]["client_id"]
    assert "wx-user" in defer_channel._deferred_outbound

    defer_channel._context_tokens["wx-user"] = "ctx-2"
    defer_channel._context_token_at["wx-user"] = time.time()
    await defer_channel._retry_deferred_messages("wx-user")
    second_client_id = defer_channel._api_post.await_args_list[1].args[1]["msg"]["client_id"]
    assert second_client_id == first_client_id
    assert "wx-user" not in defer_channel._deferred_outbound

    # Local context budget stops before an extra API call.
    budget_channel = _ready_channel(contextMessageBudget=1)
    budget_channel._api_post = AsyncMock(return_value={"ret": 0})
    await budget_channel._send_text("wx-user", "one", "ctx-1")
    with pytest.raises(WeixinQuotaError, match="local safety budget"):
        await budget_channel._send_text("wx-user", "two", "ctx-1")
    budget_channel._api_post.assert_awaited_once()

    # Bounded block streaming reserves one final message and cleans up stream state.
    stream_channel = _ready_channel(
        blockStreaming=True,
        blockStreamingMinChars=200,
        blockStreamingMaxMessages=3,
    )
    stream_channel._send_text = AsyncMock()
    await stream_channel.send_delta("wx-user", "a" * 250, stream_id="stream-1")
    await stream_channel.send_delta("wx-user", "b" * 250, stream_id="stream-1")
    await stream_channel.send_delta("wx-user", "c" * 250, stream_id="stream-1")
    await stream_channel.send_delta("wx-user", "done", stream_id="stream-1", stream_end=True)
    assert stream_channel._send_text.await_count == 3
    assert "stream-1" not in stream_channel._stream_buffers
    assert "stream-1" not in stream_channel._stream_sent_counts

    # Structured progress is capped and uses one run_id with reserved budget.
    progress_channel = _ready_channel(
        replyProgressMessages=True,
        replyProgressMaxMessages=2,
    )
    progress_channel._send_message_item = AsyncMock()
    events = [
        {"phase": "start", "call_id": "call-1", "name": "read_file"},
        {"phase": "end", "call_id": "call-1", "name": "read_file"},
        {"phase": "start", "call_id": "call-2", "name": "exec"},
    ]
    send = AsyncMock(wraps=progress_channel.send)
    progress_channel.send = send
    progress_msg = OutboundMessage(
        channel="weixin",
        chat_id="wx-user",
        content="",
        event=ProgressEvent(tool_hint=True, tool_events=events),
    )
    await ChannelManager._send_once(progress_channel, progress_channel.prepare_tool_events(progress_msg))

    send.assert_awaited_once_with(progress_msg)
    assert send.await_args.args[0] is progress_msg
    assert progress_msg.content == ""
    assert progress_channel._send_message_item.await_count == 2
    first = progress_channel._send_message_item.await_args_list[0]
    second = progress_channel._send_message_item.await_args_list[1]
    assert first.args[1]["type"] == ITEM_TOOL_CALL_START
    assert second.args[1]["type"] == ITEM_TOOL_CALL_RESULT
    assert first.args[1]["tool_call_start_item"] == {
        "tool_name": "read_file", "tool_call_id": "call-1",
    }
    assert second.args[1]["tool_call_result_item"] == {
        "tool_name": "read_file", "tool_call_id": "call-1", "status": "completed",
    }
    assert first.args[2] == second.args[2] == "ctx-1"
    assert first.kwargs["run_id"] == second.kwargs["run_id"]
    assert first.kwargs["reserve_budget"] == second.kwargs["reserve_budget"] == 1


@pytest.mark.asyncio
async def test_weixin_media_download_and_upload_ssrf_redirects_and_size_cap(
    tmp_path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import nanobot.channels.weixin.runtime as weixin_runtime

    public_ip = "93.184.216.34"
    secret_hits: list[bytes] = []

    async def serve_secret(reader, writer):
        try:
            req = await reader.readuntil(b"\r\n\r\n")
            secret_hits.append(req.split(b"\r\n", 1)[0])
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n"
                b"x-encrypted-param: leaked\r\nContent-Length: 15\r\n"
                b"Connection: close\r\n\r\ninternal secret"
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    secret_server = await asyncio.start_server(serve_secret, "127.0.0.1", 0)
    secret_port = secret_server.sockets[0].getsockname()[1]

    async def serve_redirect(reader, writer):
        try:
            await reader.readuntil(b"\r\n\r\n")
            writer.write(
                f"HTTP/1.1 307 Temporary Redirect\r\n"
                f"Location: http://127.0.0.1:{secret_port}/latest\r\n"
                f"Content-Length: 0\r\nConnection: close\r\n\r\n".encode("ascii")
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    async def serve_oversized(reader, writer):
        try:
            await reader.readuntil(b"\r\n\r\n")
            payload = b"z" * 65536
            writer.write(
                f"HTTP/1.1 200 OK\r\nContent-Length: {len(payload)}\r\n"
                f"Connection: close\r\n\r\n".encode("ascii")
            )
            for offset in range(0, len(payload), 1024):
                writer.write(payload[offset : offset + 1024])
                await writer.drain()
        except (ConnectionResetError, BrokenPipeError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except OSError:
                pass

    redir_server = await asyncio.start_server(serve_redirect, "127.0.0.1", 0)
    redir_port = redir_server.sockets[0].getsockname()[1]
    big_server = await asyncio.start_server(serve_oversized, "127.0.0.1", 0)
    big_port = big_server.sockets[0].getsockname()[1]

    original_getaddrinfo = socket.getaddrinfo

    def fake_getaddrinfo(host, port_arg, family=0, type_=0, proto=0, flags=0):
        if host in ("public.example", b"public.example"):
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (public_ip, port_arg or 0))]
        return original_getaddrinfo(host, port_arg, family, type_, proto, flags)

    loop = asyncio.get_running_loop()
    original_create_connection = loop.create_connection

    async def routed_connection(protocol_factory, host=None, port_arg=None, **kwargs):
        if host == public_ip and port_arg in (redir_port, big_port):
            return await original_create_connection(protocol_factory, "127.0.0.1", port_arg, **kwargs)
        if host == public_ip:
            raise OSError("Test stopped connection to validated public IP")
        return await original_create_connection(protocol_factory, host, port_arg, **kwargs)

    dl_dir = tmp_path / "dl"
    dl_dir.mkdir()
    media_file = tmp_path / "sample.jpg"
    media_file.write_bytes(b"hello-weixin")

    monkeypatch.setattr("nanobot.security.network._allowed_networks", [])
    monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
    monkeypatch.setattr(loop, "create_connection", routed_connection)
    monkeypatch.setattr(weixin_runtime, "get_media_dir", lambda _name: dl_dir)
    monkeypatch.setattr(weixin_runtime, "WEIXIN_MAX_MEDIA_DOWNLOAD_BYTES", 1024, raising=False)

    ch = _channel(token="bot-token")
    ch._client = ch._new_http_client(httpx.Timeout(10.0, connect=5.0))
    try:
        async with secret_server, redir_server, big_server:
            # 1a. Direct private full_url download is blocked
            res_priv = await ch._download_media_item(
                {"media": {"full_url": f"http://127.0.0.1:{secret_port}/webui/bootstrap"}},
                "image",
            )
            assert res_priv is None
            assert secret_hits == []

            # 1b. Public full_url redirecting to private IP is blocked
            res_redir = await ch._download_media_item(
                {"media": {"full_url": f"http://public.example:{redir_port}/img"}},
                "image",
            )
            assert res_redir is None
            assert secret_hits == []

            # 2. Oversized media download stream aborts without writing payload
            res_big = await ch._download_media_item(
                {"media": {"full_url": f"http://public.example:{big_port}/big.bin"}},
                "image",
            )
            assert res_big is None
            assert list(dl_dir.iterdir()) == []

            # 3a. Private upload_full_url in _send_media_file is rejected
            ch._api_post = AsyncMock(
                return_value={"upload_full_url": f"http://127.0.0.1:{secret_port}/internal"}
            )
            with pytest.raises(UnsafeURLRequestError):
                await ch._send_media_file("wx-user", str(media_file), "ctx-1")
            assert secret_hits == []

            # 3b. Redirecting upload_full_url in _send_media_file is rejected without following
            ch._api_post = AsyncMock(
                return_value={"upload_full_url": f"http://public.example:{redir_port}/upload"}
            )
            with pytest.raises(UnsafeURLRequestError):
                await ch._send_media_file("wx-user", str(media_file), "ctx-1")
            assert secret_hits == []
    finally:
        await ch._client.aclose()
