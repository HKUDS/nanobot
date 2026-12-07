from __future__ import annotations

import asyncio
import base64
import gc
import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from loguru import logger

from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRequest
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.channels.whatsapp_agent import runtime as runtime_module
from nanobot.channels.whatsapp_agent.protocol import (
    TEXT_MAX_CHARS,
    APIError,
    WhatsAppAgentAPIError,
    WhatsAppAgentAuthError,
)
from nanobot.channels.whatsapp_agent.runtime import (
    CREATOR_CHAT_ID,
    WhatsAppAgentChannel,
    WhatsAppAgentConfig,
)
from nanobot.utils.helpers import split_message


@pytest.fixture(autouse=True)
def _isolate_runtime_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "config.json")


class _Bus(MessageBus):
    def __init__(self) -> None:
        super().__init__()
        self.inbound_messages: list[Any] = []

    async def publish_inbound(self, msg: Any) -> None:
        self.inbound_messages.append(msg)


def _channel(tmp_path: Path, **overrides: Any) -> WhatsAppAgentChannel:
    config = WhatsAppAgentConfig(
        enabled=True,
        token=overrides.pop("token", "test-token"),
        allow_from=["*"],
        state_dir=str(tmp_path),
        **overrides,
    )
    return WhatsAppAgentChannel(config, _Bus())


def _poll_body(messages: list[dict[str, Any]], next_offset: int = 10) -> dict[str, Any]:
    return {
        "object": "whatsapp_agent_platform",
        "entry": [
            {
                "id": "1",
                "changes": [
                    {
                        "field": "messages",
                        "value": {
                            "messaging_product": "whatsapp",
                            "messages": messages,
                            "statuses": [],
                        },
                    }
                ],
            }
        ],
        "next_offset": next_offset,
    }


def _text_message(wamid: str, body: str = "hi", sender: str = "user:55") -> dict[str, Any]:
    return {
        "from": sender,
        "id": wamid,
        "timestamp": "1736844652",
        "type": "text",
        "text": {"body": body},
    }


def _parse(body: dict[str, Any]):
    from nanobot.channels.whatsapp_agent.protocol import parse_poll_batch

    return parse_poll_batch(body)


def _message(raw: dict[str, Any]):
    from nanobot.channels.whatsapp_agent.protocol import parse_message

    parsed = parse_message(raw)
    assert parsed is not None
    return parsed


def test_retry_policy_and_progress_defaults(tmp_path: Path):
    channel = _channel(tmp_path)

    # Confirmed non-delivery and connection errors are retried
    assert channel.should_retry_send_error(
        WhatsAppAgentAPIError(APIError(429, 130429, "", "", ""))
    )
    assert channel.should_retry_send_error(
        WhatsAppAgentAPIError(APIError(503, 131016, "", "", ""))
    )
    assert channel.should_retry_send_error(httpx.ConnectError("refused")) is True

    # Ambiguous 500, plain 4xx, and auth errors are not retried by default
    assert channel.should_retry_send_error(
        WhatsAppAgentAPIError(APIError(500, 2, "", "", ""))
    ) is False
    assert channel.should_retry_send_error(
        WhatsAppAgentAPIError(APIError(400, 131009, "", "", ""))
    ) is False
    assert channel.should_retry_send_error(WhatsAppAgentAuthError("bad token")) is False

    # Progress traffic is off by default
    assert channel.progress_transport_defaults() == (False, False)
    assert channel.config.send_progress is False

    # Ambiguous 500 retry can be opted in
    opt_in = _channel(tmp_path / "opt_in", retryAmbiguousSends=True)
    assert opt_in.should_retry_send_error(
        WhatsAppAgentAPIError(APIError(500, 2, "", "", ""))
    ) is True


def test_empty_poll_offset_reuse_and_no_skipped_traffic(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    # 1. Empty 204 reuses the same offset
    reuse_dir = tmp_path / "reuse"
    reuse_dir.mkdir()
    channel = _channel(reuse_dir)
    channel._load_state()
    channel._state.accept_offset(77)
    seen_params: list[dict[str, Any]] = []

    async def fake_empty_request(method, path, *, method_key, params=None, **kwargs):
        seen_params.append(dict(params or {}))
        return 204, None

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request", fake_empty_request)
        channel._client = object()  # type: ignore[assignment]
        assert asyncio.run(channel._poll_once()) is None
    assert seen_params[0]["offset"] == 77

    # 2. First empty poll does not skip traffic arriving between requests
    for poll_timeout in (0, 25):
        case_dir = tmp_path / f"timeout_{poll_timeout}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr(runtime_module.time, "time", lambda: 1736844652)
            ch = _channel(case_dir, pollTimeout=poll_timeout, markRead=False, typingIndicator=False)
            ch._load_state()
            messages: list[dict[str, Any]] = []

            async def fake_request(
                method, path, *, method_key, params=None, _messages=messages, **kwargs,
            ):
                # Official semantics: omission resolves the head at each request.
                offset = params.get("offset", len(_messages))
                pending = _messages[offset:]
                return (200, _poll_body(pending, len(_messages))) if pending else (204, None)

            mp.setattr(ch, "_request", fake_request)

            async def run(c=ch, msgs=messages):
                assert await c._poll_once() is None
                msgs.append(_text_message("wamid.between"))
                batch = await c._poll_once()
                assert batch is not None
                assert [message.wamid for message in batch.messages] == ["wamid.between"]
                await c._process_batch(batch)
                assert c.bus.inbound_messages[0].content == "hi"

            asyncio.run(run())


def test_bootstrap_history_filtering_and_boundary_retention(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    # 1. Bootstrap filters history across pages and restarts
    pages_dir = tmp_path / "pages"
    pages_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(runtime_module.time, "time", lambda: 100)
        channel = _channel(pages_dir, markRead=False, typingIndicator=False)
        channel._load_state()
        old = dict(_text_message("old"), timestamp="99")
        undated = dict(_text_message("undated"), timestamp=None)
        fresh = dict(_text_message("fresh"), timestamp="100")
        offsets: list[int] = []

        async def request(method, path, *, params, **kwargs):
            offsets.append(params["offset"])
            if params["offset"] == 0:
                return 200, _poll_body([old], 10)
            return 200, _poll_body([undated, fresh], 9007199254740993)

        mp.setattr(channel, "_request", request)

        async def run_pages():
            batch = await channel._poll_once()
            assert batch is not None
            await channel._process_batch(batch)
            assert not channel.bus.inbound_messages
            mp.setattr(runtime_module.time, "time", lambda: 200)
            restarted = _channel(pages_dir, markRead=False, typingIndicator=False)
            restarted._load_state()
            mp.setattr(restarted, "_request", request)
            batch = await restarted._poll_once()
            assert batch is not None
            await restarted._process_batch(batch)
            await restarted._process_batch(batch)
            assert [m.metadata["message_id"] for m in restarted.bus.inbound_messages] == ["fresh"]
            assert restarted._state.offset == 9007199254740993

        asyncio.run(run_pages())
    assert offsets == [0, 10]

    # 2. Empty bootstrap retains boundary after restart and backoff
    empty_dir = tmp_path / "empty_bootstrap"
    empty_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(runtime_module.time, "time", lambda: 100)
        first = _channel(empty_dir)
        first._load_state()
        mp.setattr(first, "_request", AsyncMock(return_value=(204, None)))
        asyncio.run(first._poll_once())

        mp.setattr(runtime_module.time, "time", lambda: 200)
        second = _channel(empty_dir, markRead=False, typingIndicator=False)
        second._load_state()
        req = AsyncMock(side_effect=[
            httpx.ConnectError("offline"),
            (200, _poll_body([dict(_text_message("between"), timestamp="150")], 42)),
        ])
        mp.setattr(second, "_request", req)

        async def run_empty():
            with pytest.raises(httpx.ConnectError):
                await second._poll_once()
            batch = await second._poll_once()
            assert batch is not None
            await second._process_batch(batch)
            assert len(second.bus.inbound_messages) == 1

        asyncio.run(run_empty())
    assert all(call.kwargs["params"]["offset"] == 0 for call in req.await_args_list)
    assert second._state.ignore_before == 100


def test_batch_persistence_deduplication_and_state_write_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    # 1. State write failure stops before poll or acknowledgement
    fail_dir = tmp_path / "write_fail"
    fail_dir.mkdir()
    channel = _channel(fail_dir)
    channel._load_state()
    request = AsyncMock()
    dispatch = AsyncMock()

    def fail_save(path):
        raise OSError("disk full")

    with monkeypatch.context() as mp:
        mp.setattr(channel._state, "save", fail_save)
        mp.setattr(channel, "_request", request)
        mp.setattr(channel, "_dispatch", dispatch)
        with pytest.raises(OSError, match="disk full"):
            asyncio.run(channel._poll_once())
        fresh = dict(_text_message("fresh"), timestamp=str(channel._state.ignore_before))
        with pytest.raises(OSError, match="disk full"):
            asyncio.run(channel._process_batch(_parse(_poll_body([fresh]))))
    request.assert_not_awaited()
    dispatch.assert_not_awaited()

    # 2. Batch advances and persists cursor
    cursor_dir = tmp_path / "cursor"
    cursor_dir.mkdir()
    channel = _channel(cursor_dir)
    channel._load_state()
    dispatched: list[Any] = []

    async def fake_dispatch(message):
        dispatched.append(message)

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_dispatch", fake_dispatch)
        channel._client = object()  # type: ignore[assignment]
        asyncio.run(channel._process_batch(_parse(_poll_body([_text_message("wamid.1")], 4242))))
    assert [m.wamid for m in dispatched] == ["wamid.1"]
    assert channel._state.offset == 4242
    persisted = json.loads((cursor_dir / "state.json").read_text(encoding="utf-8"))
    assert persisted["offset"] == 4242

    # 3. Replayed batch does not dispatch twice even if offset resets
    replay_dir = tmp_path / "replay"
    replay_dir.mkdir()
    channel = _channel(replay_dir)
    channel._load_state()
    replayed_ids: list[str] = []

    async def track_dispatch(message):
        replayed_ids.append(message.wamid)

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_dispatch", track_dispatch)
        channel._client = object()  # type: ignore[assignment]
        batch = _parse(_poll_body([_text_message("wamid.1")], 5))
        asyncio.run(channel._process_batch(batch))
        channel._state.offset = 0
        asyncio.run(channel._process_batch(batch))
    assert replayed_ids == ["wamid.1"]

    # 4. Failed message is not retried as a duplicate on replay
    err_dir = tmp_path / "failed_replay"
    err_dir.mkdir()
    channel = _channel(err_dir)
    channel._load_state()
    calls: list[str] = []

    async def failing_dispatch(message):
        calls.append(message.wamid)
        raise RuntimeError("boom")

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_dispatch", failing_dispatch)
        channel._client = object()  # type: ignore[assignment]
        batch = _parse(_poll_body([_text_message("wamid.1")], 1))
        asyncio.run(channel._process_batch(batch))
        asyncio.run(channel._process_batch(batch))
    assert calls == ["wamid.1"]


def test_inbound_dispatch_quotes_and_non_replyable_filtering(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    # 1. Inbound text reaches bus with quote metadata and records creator
    text_dir = tmp_path / "text"
    text_dir.mkdir()
    bus = _Bus()
    channel = WhatsAppAgentChannel(
        WhatsAppAgentConfig(enabled=True, token="t", allow_from=["*"], state_dir=str(text_dir)),
        bus,
    )
    channel._load_state()

    async def no_ack(wamid: str) -> None:
        return None

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_acknowledge", no_ack)
        asyncio.run(channel._dispatch(_message(_text_message("wamid.1", "hello"))))

    assert len(bus.inbound_messages) == 1
    inbound = bus.inbound_messages[0]
    assert inbound.channel == "whatsapp_agent"
    assert inbound.chat_id == CREATOR_CHAT_ID
    assert inbound.content == "hello"
    assert inbound.metadata["message_id"] == "wamid.1"
    assert channel._state.creator_id == "user:55"

    # 2. Non-replyable messages (reaction, unknown) are not forwarded
    for kind in ("reaction", "unknown"):
        case_dir = tmp_path / f"non_replyable_{kind}"
        case_dir.mkdir()
        case_bus = _Bus()
        ch = WhatsAppAgentChannel(
            WhatsAppAgentConfig(enabled=True, token="t", allow_from=["*"], state_dir=str(case_dir)),
            case_bus,
        )
        ch._load_state()
        raw: dict[str, Any] = {"from": "user:55", "id": "w1", "timestamp": "1", "type": kind}
        if kind == "reaction":
            raw["reaction"] = {"message_id": "x", "emoji": "👍"}
        asyncio.run(ch._dispatch(_message(raw)))
        assert case_bus.inbound_messages == [], f"kind={kind}"


def test_outbound_text_chunking_quoting_receipts_and_missing_creator(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    # 1. Send without known creator fails loudly
    no_creator = _channel(tmp_path / "no_creator")
    with pytest.raises(ChannelNotReadyError):
        asyncio.run(
            no_creator.send(OutboundMessage(channel="whatsapp_agent", chat_id=CREATOR_CHAT_ID, content="hi"))
        )

    # 2. Text is chunked to API limit and sent in order without context
    chunk_dir = tmp_path / "chunk"
    chunk_dir.mkdir()
    channel = _channel(chunk_dir)
    channel._state.note_creator("user:55")
    sent: list[dict[str, Any]] = []

    async def fake_request_ok(method, path, *, method_key, json_body=None, **kwargs):
        sent.append(json_body)
        return {"messages": [{"id": f"wamid.out{len(sent)}"}]}

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", fake_request_ok)
        asyncio.run(
            channel.send(OutboundMessage(channel="whatsapp_agent", chat_id=CREATOR_CHAT_ID, content="x" * 5000))
        )
    assert [len(chunk["text"]["body"]) for chunk in sent] == [4096, 904]
    assert all("context" not in chunk for chunk in sent)
    assert all(chunk["to"] == "user:55" for chunk in sent)

    # 3. Reply quotes the originating message only on the first chunk
    quote_dir = tmp_path / "quote"
    quote_dir.mkdir()
    channel = _channel(quote_dir)
    channel._state.note_creator("user:55")
    quoted: list[dict[str, Any]] = []

    async def fake_quote_ok(method, path, *, method_key, json_body=None, **kwargs):
        quoted.append(json_body)
        return {"messages": [{"id": "wamid.out"}]}

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", fake_quote_ok)
        asyncio.run(
            channel.send(
                OutboundMessage(
                    channel="whatsapp_agent",
                    chat_id=CREATOR_CHAT_ID,
                    content="y" * 5000,
                    metadata={"message_id": "wamid.in"},
                )
            )
        )
    assert quoted[0]["context"] == {"message_id": "wamid.in"}
    assert "context" not in quoted[1]

    # 4. Outbound wamid is remembered for receipts
    receipt_dir = tmp_path / "receipt"
    receipt_dir.mkdir()
    channel = _channel(receipt_dir)
    channel._state.note_creator("user:55")

    async def fake_receipt_ok(method, path, *, method_key, json_body=None, **kwargs):
        return {"messages": [{"id": "wamid.sent"}]}

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", fake_receipt_ok)
        asyncio.run(
            channel.send(OutboundMessage(channel="whatsapp_agent", chat_id=CREATOR_CHAT_ID, content="hi"))
        )
    assert channel._state.last_status["wamid.sent"] == "sent"


async def test_scheduled_delivery_recovers_only_before_any_part_was_sent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    from nanobot.channels import outbox as outbox_module
    from nanobot.config.schema import Config

    for outage in ("offline", "creator_unknown", "after_first_chunk"):
        case_dir = tmp_path / outage
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr(outbox_module, "RETRY_SECONDS", 0)
            config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
            manager = ChannelManager(config, MessageBus(), config_path=case_dir / "config.json")
            channel = _channel(case_dir)
            if outage != "creator_unknown":
                channel._state.note_creator("user:55")
            sent: list[str] = []

            def accept(
                request: httpx.Request,
                _outage: str = outage,
                _channel: WhatsAppAgentChannel = channel,
                _sent: list[str] = sent,
            ) -> httpx.Response:
                _sent.append(json.loads(request.content)["text"]["body"])
                if _outage == "after_first_chunk":
                    _channel._client = None
                return httpx.Response(200, json={"messages": [{"id": "wamid.sent"}]})

            async with httpx.AsyncClient(transport=httpx.MockTransport(accept)) as client:
                if outage != "offline":
                    channel._client = client
                msg = OutboundMessage(
                    channel.name,
                    CREATOR_CHAT_ID,
                    "x" * 5000,
                    delivery=DeliveryRequest("scheduled-run", "whatsapp_agent:creator", None),
                )
                manager._outbox.record(msg)
                await manager._send_scheduled(channel, msg)
                with sqlite3.connect(manager._outbox.path) as db:
                    status, error = db.execute("SELECT status, error FROM deliveries").fetchone()
                if outage == "after_first_chunk":
                    assert status == "unknown", f"outage={outage}"
                    assert error != "channel_not_ready", f"outage={outage}"
                    assert sent == ["x" * 4096], f"outage={outage}"
                    assert manager._outbox.ready() == [], f"outage={outage}"
                else:
                    assert (status, error) == ("pending", "channel_not_ready"), f"outage={outage}"
                    assert sent == [], f"outage={outage}"
                    channel._client = client
                    channel._state.note_creator("user:55")
                    [saved] = manager._outbox.ready()
                    await manager._send_scheduled(channel, saved)
                    assert sent == ["x" * 4096, "x" * 904], f"outage={outage}"
                    assert manager._outbox.ready() == [], f"outage={outage}"


async def test_retry_preserves_partial_progress_on_disconnect_and_api_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    from nanobot.config.schema import Config

    # 1. Normal retry keeps partial progress after disconnect
    disc_dir = tmp_path / "disconnect"
    disc_dir.mkdir()
    channel = _channel(disc_dir)
    channel._state.note_creator("user:55")
    sent: list[str] = []

    def accept(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content)["text"]["body"])
        channel._client = None
        return httpx.Response(200, json={"messages": [{"id": "wamid.sent"}]})

    msg = OutboundMessage(channel.name, CREATOR_CHAT_ID, "x" * 5000)
    async with httpx.AsyncClient(transport=httpx.MockTransport(accept)) as client:
        channel._client = client
        with pytest.raises(RuntimeError, match="after partial delivery") as caught:
            await channel.send(msg)
        assert not isinstance(caught.value, ChannelNotReadyError)
        assert channel.should_retry_send_error(caught.value)
        channel._client = client
        await channel.send(msg)
    assert sent == ["x" * 4096, "x" * 904]
    assert not channel._pending_sends

    # 2. Manager retry resumes after acknowledged parts on 429 and 503 API errors
    for status, code in ((429, 130429), (503, 131016)):
        case_dir = tmp_path / f"api_{status}"
        case_dir.mkdir()
        ch = _channel(case_dir)
        ch._state.note_creator("user:55")
        delivered: list[str] = []
        attempts = 0

        async def request(
            method, path, *, json_body=None, _status=status, _code=code, **kwargs,
        ):
            nonlocal attempts
            attempts += 1
            if attempts == 2:
                raise WhatsAppAgentAPIError(APIError(_status, _code, "not accepted", "", ""))
            delivered.append(json_body["text"]["body"])
            return {"messages": [{"id": str(attempts)}]}

        with monkeypatch.context() as mp:
            mp.setattr(ch, "_request_ok", request)
            mp.setattr("nanobot.channels.manager._SEND_RETRY_DELAYS", (0,))
            manager = object.__new__(ChannelManager)
            manager.config = Config()
            manager._outbound_sends = asyncio.Semaphore(32)
            message = OutboundMessage(channel=ch.name, chat_id="creator", content="A" * 4096 + "B")
            await manager._send_with_retry(ch, message)
        assert delivered == ["A" * 4096, "B"], f"status={status}"
        assert not ch._pending_sends, f"status={status}"


async def test_manager_structured_tool_hint_retry_preserves_multipart_progress(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    from nanobot.config.schema import Config

    config = Config.model_validate({
        "agents": {"defaults": {"toolHintMaxLength": 500}},
        "channels": {
            "websocket": {"enabled": False},
            "whatsapp_agent": {
                "enabled": True, "token": "test-token", "sendToolHints": True,
                "stateDir": str(tmp_path),
            },
        },
    })
    manager = ChannelManager(config, MessageBus(), config_path=tmp_path / "config.json")
    channel = manager.channels["whatsapp_agent"]
    channel._state.note_creator("user:55")
    queries = [f"{index:02d}" + "x" * 498 for index in range(10)]
    msg = outbound_message_for_event(
        channel=channel.name,
        chat_id=CREATOR_CHAT_ID,
        event=ProgressEvent(tool_hint=True, tool_events=[{
            "phase": "start", "call_id": f"call-{index}", "name": "web_search",
            "arguments": {"query": query},
        } for index, query in enumerate(queries)]),
    )
    expected_hint = ", ".join(f'search "{query}"' for query in queries)
    chunks = split_message(expected_hint, TEXT_MAX_CHARS)
    assert len(chunks) == 2
    attempted: list[str] = []
    delivered: list[str] = []

    def accept(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)["text"]["body"]
        attempted.append(body)
        if len(attempted) == 2:
            raise httpx.ConnectError("not submitted", request=request)
        delivered.append(body)
        return httpx.Response(200, json={"messages": [{"id": str(len(attempted))}]})

    send = AsyncMock(wraps=channel.send)
    monkeypatch.setattr(channel, "send", send)
    monkeypatch.setattr("nanobot.channels.manager._SEND_RETRY_DELAYS", (0,))
    async with httpx.AsyncClient(transport=httpx.MockTransport(accept)) as client:
        channel._client = client
        await manager._queue_outbound(channel, msg)
        await asyncio.gather(*manager._outbound_tasks)

    assert delivered == chunks
    assert attempted == [chunks[0], chunks[1], chunks[1]]
    assert send.await_count == 2
    first, retry = [call.args[0] for call in send.await_args_list]
    assert first is retry
    assert first is not msg
    assert first.content == expected_hint
    assert first.event is msg.event
    assert msg.content == msg.event.content == ""
    assert not channel._pending_sends


def test_outbound_media_payload_fallback_and_size_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    # 1. Supported media uses the matching payload object only
    img_dir = tmp_path / "img"
    img_dir.mkdir()
    channel = _channel(img_dir)
    channel._state.note_creator("user:55")
    image = img_dir / "chart.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 32)
    sent: list[dict[str, Any]] = []

    async def fake_request_ok(method, path, *, method_key, json_body=None, data=None, files=None, **kwargs):
        if path == "/media":
            return {"id": "MEDIA1"}
        sent.append(json_body)
        return {"messages": [{"id": "wamid.out"}]}

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", fake_request_ok)
        asyncio.run(
            channel.send(
                OutboundMessage(
                    channel="whatsapp_agent",
                    chat_id=CREATOR_CHAT_ID,
                    content="",
                    media=[str(image)],
                )
            )
        )
    assert sent[0]["type"] == "image"
    assert sent[0]["image"] == {"id": "MEDIA1"}
    assert set(sent[0]) == {"messaging_product", "to", "type", "image"}

    # 2. Unsupported media format is sent as a generic document
    svg_dir = tmp_path / "svg"
    svg_dir.mkdir()
    channel = _channel(svg_dir)
    channel._state.note_creator("user:55")
    attachment = svg_dir / "chart.svg"
    attachment.write_text('<svg xmlns="http://www.w3.org/2000/svg"/>', encoding="utf-8")
    upload = AsyncMock(return_value="MEDIA1")
    request = AsyncMock(return_value={"messages": [{"id": "out"}]})
    with monkeypatch.context() as mp:
        mp.setattr(channel, "_upload_media", upload)
        mp.setattr(channel, "_request_ok", request)
        asyncio.run(channel.send(OutboundMessage(
            channel.name, "creator", "", media=[str(attachment)],
        )))
    upload.assert_awaited_once_with(attachment, "application/octet-stream")
    payload = request.call_args.kwargs["json_body"]
    assert payload["type"] == "document"
    assert payload["document"] == {"id": "MEDIA1", "filename": "chart.svg"}
    assert "image" not in payload

    # 3. Oversized media is skipped before upload (both custom config cap and WhatsApp image cap)
    for max_mb, size_mb in ((1, 2), (16, 6)):
        case_dir = tmp_path / f"oversize_{max_mb}_{size_mb}"
        case_dir.mkdir()
        ch = _channel(case_dir, maxMediaMb=max_mb)
        ch._state.note_creator("user:55")
        big = case_dir / "big.png"
        big.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * (size_mb * 1024 * 1024))
        calls: list[str] = []

        async def track_request(method, path, *, method_key, _calls=calls, **kwargs):
            _calls.append(path)
            return {}

        with monkeypatch.context() as mp:
            mp.setattr(ch, "_request_ok", track_request)
            asyncio.run(
                ch.send(
                    OutboundMessage(
                        channel="whatsapp_agent",
                        chat_id=CREATOR_CHAT_ID,
                        content="",
                        media=[str(big)],
                    )
                )
            )
        assert calls == [], f"max_mb={max_mb}, size_mb={size_mb}"


def test_media_failure_never_replays_and_abandoned_sends_release_progress(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    from nanobot.config.schema import Config

    # 1. Media failure never replays accepted text or attachments
    for retry_ambiguous in (False, True):
        case_dir = tmp_path / f"retry_ambiguous_{retry_ambiguous}"
        case_dir.mkdir()
        channel = _channel(case_dir, retryAmbiguousSends=retry_ambiguous)
        channel._state.note_creator("user:55")
        attachment = case_dir / "document.txt"
        attachment.write_text("test", encoding="utf-8")
        sent: list[str] = []
        media_attempts = 0

        async def request(method, path, *, json_body=None, **kwargs):
            nonlocal media_attempts
            if path == "/media":
                return {"id": "MEDIA1"}
            if json_body["type"] == "document":
                media_attempts += 1
                if media_attempts == 2:
                    raise WhatsAppAgentAPIError(APIError(500, 2, "unknown outcome", "", ""))
            sent.append(json_body["type"])
            return {"messages": [{"id": str(len(sent))}]}

        with monkeypatch.context() as mp:
            mp.setattr(channel, "_request_ok", request)
            mp.setattr("nanobot.channels.manager._SEND_RETRY_DELAYS", (0,))
            manager = object.__new__(ChannelManager)
            manager.config = Config()
            manager._outbound_sends = asyncio.Semaphore(32)
            message = OutboundMessage(
                channel=channel.name, chat_id="creator", content="Files",
                media=[str(attachment), str(attachment)],
            )
            asyncio.run(manager._send_with_retry(channel, message))
        assert sent == ["text", "document"] + (["document"] if retry_ambiguous else [])
        assert media_attempts == (3 if retry_ambiguous else 2)
        assert not channel._pending_sends

    # 2. Abandoned (GC) or cancelled sends release retry progress
    abandon_dir = tmp_path / "abandon"
    abandon_dir.mkdir()
    channel = _channel(abandon_dir)
    channel._state.note_creator("user:55")
    mock_req = AsyncMock(side_effect=WhatsAppAgentAPIError(APIError(429, 130429, "", "", "")))
    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", mock_req)

        async def abandon():
            with pytest.raises(WhatsAppAgentAPIError):
                await channel.send(OutboundMessage(channel.name, "creator", "hello"))

        asyncio.run(abandon())
        mock_req.reset_mock(side_effect=True)
        gc.collect()
        assert not channel._pending_sends

        mock_req.side_effect = asyncio.CancelledError()
        message = OutboundMessage(channel.name, "creator", "hello")
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(channel.send(message))
        assert not channel._pending_sends


async def test_manager_dispatch_respects_progress_opt_ins(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    from nanobot.config.schema import Config

    cases = [
        ({}, []),
        ({"sendProgress": True}, ["Working"]),
        ({"sendToolHints": True}, ["Running tool"]),
        ({"sendProgress": True, "sendToolHints": True}, ["Working", "Running tool"]),
    ]

    for idx, (options, expected) in enumerate(cases):
        case_dir = tmp_path / f"opt_in_{idx}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader._current_config_path", case_dir / "config.json")
            config = Config.model_validate({"channels": {
                "websocket": {"enabled": False},
                "whatsapp_agent": {
                    "enabled": True, "token": "test-token", "stateDir": str(case_dir), **options,
                },
            }})
            manager = ChannelManager(config, MessageBus())
            channel = manager.channels["whatsapp_agent"]
            channel._state.note_creator("user:55")
            delivered: list[str] = []
            finished = asyncio.Event()

            async def request(
                method, path, *, json_body=None, _delivered=delivered, _finished=finished, **kwargs,
            ):
                body = json_body["text"]["body"]
                _delivered.append(body)
                if body == "Done":
                    _finished.set()
                return {"messages": [{"id": str(len(_delivered))}]}

            mp.setattr(channel, "_request_ok", request)
            dispatcher = asyncio.create_task(manager._dispatch_outbound())
            try:
                for content, event in (
                    ("Working", ProgressEvent()),
                    ("Running tool", ProgressEvent(tool_hint=True)),
                    ("Done", None),
                ):
                    await manager.bus.publish_outbound(OutboundMessage(
                        channel.name, "creator", content, event=event,
                    ))
                await asyncio.wait_for(finished.wait(), timeout=2)
                assert delivered == expected + ["Done"], f"options={options}"
            finally:
                dispatcher.cancel()
                await asyncio.gather(dispatcher, return_exceptions=True)


def test_inbound_media_verification_ssrf_guard_and_transcription(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    # 1. Valid inbound media is downloaded and verified against sha256 digest
    valid_dir = tmp_path / "valid"
    valid_dir.mkdir()
    channel = _channel(valid_dir)
    content = b"pdf-bytes"
    digest = base64.b64encode(hashlib.sha256(content).digest()).decode()
    raw_doc = {
        "from": "user:55",
        "id": "wamid.m",
        "timestamp": "1",
        "type": "document",
        "document": {
            "id": "MEDIA1",
            "mime_type": "application/pdf",
            "sha256": digest,
            "filename": "report.pdf",
        },
    }

    async def ok_url(method, path, *, method_key, **kwargs):
        return {"url": "https://lookaside.fbsbx.com/x/content"}

    async def fetch_pdf(url, limit):
        return content

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", ok_url)
        mp.setattr(channel, "_fetch_media_bytes", fetch_pdf)
        paths, text = asyncio.run(channel._materialize(_message(raw_doc)))
    assert len(paths) == 1
    assert Path(paths[0]).read_bytes() == content
    assert "report.pdf" in text

    # 2. Media with mismatched digest is discarded
    bad_dir = tmp_path / "bad_digest"
    bad_dir.mkdir()
    channel = _channel(bad_dir)
    raw_img = {
        "from": "user:55",
        "id": "wamid.m",
        "timestamp": "1",
        "type": "image",
        "image": {"id": "MEDIA1", "mime_type": "image/jpeg", "sha256": "AAAA"},
    }

    async def fetch_tampered(url, limit):
        return b"tampered"

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", ok_url)
        mp.setattr(channel, "_fetch_media_bytes", fetch_tampered)
        paths, text = asyncio.run(channel._materialize(_message(raw_img)))
    assert paths == []
    assert text == "[image]"

    # 3. Internal/metadata media URLs are refused (SSRF protection)
    ssrf_dir = tmp_path / "ssrf"
    ssrf_dir.mkdir()
    channel = _channel(ssrf_dir)
    raw_ssrf = {
        "from": "user:55",
        "id": "wamid.m",
        "timestamp": "1",
        "type": "image",
        "image": {"id": "MEDIA1", "mime_type": "image/jpeg"},
    }

    async def internal_url(method, path, *, method_key, **kwargs):
        return {"url": "http://169.254.169.254/latest/meta-data"}

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", internal_url)
        paths, _ = asyncio.run(channel._materialize(_message(raw_ssrf)))
    assert paths == []

    # 4. Voice note is transcribed when a provider is available
    voice_dir = tmp_path / "voice"
    voice_dir.mkdir()
    channel = _channel(voice_dir)
    raw_voice = {
        "from": "user:55",
        "id": "wamid.v",
        "timestamp": "1",
        "type": "audio",
        "audio": {"id": "MEDIA1", "mime_type": "audio/ogg", "voice": True},
    }

    async def fetch_ogg(url, limit):
        return b"ogg"

    async def fake_transcribe(path):
        return "remember to buy milk"

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_request_ok", ok_url)
        mp.setattr(channel, "_fetch_media_bytes", fetch_ogg)
        mp.setattr(channel, "transcribe_audio", fake_transcribe)
        paths, text = asyncio.run(channel._materialize(_message(raw_voice)))
    assert text == "remember to buy milk"
    assert len(paths) == 1


def test_auth_validation_actionable_error_and_poll_stop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    # 1. Start requires a token
    empty_token = _channel(tmp_path / "empty", token="")
    with pytest.raises(WhatsAppAgentAuthError):
        asyncio.run(empty_token.start())

    # 2. Start error message is actionable
    channel = _channel(tmp_path / "msg")
    message = channel.start_error_message(WhatsAppAgentAuthError("nope"))
    assert message is not None
    assert "API key" in message

    # 3. Invalid token during poll stops the loop
    poll_dir = tmp_path / "poll_stop"
    poll_dir.mkdir()
    channel = _channel(poll_dir)
    entered = asyncio.Event()

    async def fake_poll_once():
        entered.set()
        raise WhatsAppAgentAuthError("bad")

    with monkeypatch.context() as mp:
        mp.setattr(channel, "_poll_once", fake_poll_once)
        mp.setattr(channel, "_new_http_client", lambda: _FakeClient())

        async def run() -> None:
            with pytest.raises(WhatsAppAgentAuthError):
                await channel.start()

        asyncio.run(run())
    assert entered.is_set()
    assert channel._running is False


def test_rolling_window_limiter_pacing_and_per_method_isolation(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(runtime_module, "_RATE_WINDOW_SECONDS", 0.25)

    # 1. Paces calls exceeding window capacity for a single method
    pacing_limiter = runtime_module._RollingWindowLimiter({"messages": 2}, margin=0)

    async def run_pacing() -> float:
        loop = asyncio.get_running_loop()
        start = loop.time()
        for _ in range(3):
            await pacing_limiter.acquire("messages")
        return loop.time() - start

    assert asyncio.run(run_pacing()) >= 0.24

    # 2. Counts each method bucket separately
    isolated_limiter = runtime_module._RollingWindowLimiter({"messages": 1, "updates": 1}, margin=0)

    async def run_isolated() -> None:
        await asyncio.wait_for(isolated_limiter.acquire("messages"), timeout=0.2)
        await asyncio.wait_for(isolated_limiter.acquire("updates"), timeout=0.2)

    asyncio.run(run_isolated())


def test_restart_cursor_token_rotation_redaction_and_plugin_coexistence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
):
    from nanobot.channels.registry import discover_plugins

    # 1. Restart resumes from persisted offset and dedup history
    resume_dir = tmp_path / "resume"
    resume_dir.mkdir()
    first = _channel(resume_dir)
    first._load_state()

    async def ok_dispatch(message):
        return None

    with monkeypatch.context() as mp:
        mp.setattr(first, "_dispatch", ok_dispatch)
        first._client = object()  # type: ignore[assignment]
        asyncio.run(first._process_batch(_parse(_poll_body([_text_message("wamid.1")], 500))))

    second = _channel(resume_dir)
    second._load_state()
    seen: list[dict[str, Any]] = []

    async def capture_request(method, path, *, method_key, params=None, **kwargs):
        seen.append(dict(params or {}))
        return 204, None

    with monkeypatch.context() as mp:
        mp.setattr(second, "_request", capture_request)
        second._client = object()  # type: ignore[assignment]
        asyncio.run(second._poll_once())
    assert seen[0]["offset"] == 500
    assert second._state.has_message("wamid.1") is True

    # 2. Restart with a new token does not reuse the old cursor
    rotate_dir = tmp_path / "rotate"
    rotate_dir.mkdir()
    orig = _channel(rotate_dir)
    orig._load_state()
    orig._state.accept_offset(500)
    orig._persist()

    replacement = _channel(rotate_dir, token="a-different-agent-token")
    replacement._load_state()
    rotated_seen: list[dict[str, Any]] = []

    async def capture_rotated(method, path, *, method_key, params=None, **kwargs):
        rotated_seen.append(dict(params or {}))
        return 204, None

    with monkeypatch.context() as mp:
        mp.setattr(replacement, "_request", capture_rotated)
        replacement._client = object()  # type: ignore[assignment]
        asyncio.run(replacement._poll_once())
    assert rotated_seen[0]["offset"] == 0

    # 3. Secret token never appears in logs or persisted state
    secret_dir = tmp_path / "secret"
    secret_dir.mkdir()
    secret = "EAAG-super-secret-agent-token"
    secret_ch = _channel(secret_dir, token=secret)
    secret_ch._load_state()
    secret_ch._state.accept_offset(9)
    secret_ch._persist()
    records: list[str] = []

    logger_id = logger.add(lambda message: records.append(message), level="DEBUG")
    try:
        async def failing_request(method, path, *, method_key, params=None, **kwargs):
            return 400, {"error": {"code": 100, "message": "(100) invalid"}}

        with monkeypatch.context() as mp:
            mp.setattr(secret_ch, "_request", failing_request)
            secret_ch._client = object()  # type: ignore[assignment]
            with pytest.raises(WhatsAppAgentAuthError):
                asyncio.run(secret_ch._poll_once())
    finally:
        logger.remove(logger_id)

    assert secret not in "".join(records)
    assert secret not in (secret_dir / "state.json").read_text(encoding="utf-8")

    # 4. Does not regress the neonize whatsapp channel plugin
    plugins = discover_plugins()
    assert "whatsapp" in plugins
    assert "whatsapp_agent" in plugins
    assert plugins["whatsapp"].runtime != plugins["whatsapp_agent"].runtime


class _FakeClient:
    async def aclose(self) -> None:
        return None
