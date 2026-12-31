from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager
from typing import Any

import pytest
from loguru import logger
from websockets.asyncio.server import ServerConnection, serve

from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.simplex import client as client_module
from nanobot.channels.simplex import runtime as runtime_module
from nanobot.channels.simplex.runtime import SimplexChannel, SimplexConfig, split_text

CREATED = "2026-12-29T19:10:00.673133Z"
ALICE = "contact:4:20261229191000673133"
CONTACT = {"contactId": 4, "createdAt": CREATED, "localDisplayName": "alice"}
LINK = {"connFullLink": "simplex:/full", "connShortLink": "https://smp.example/a#1"}


class FakeSimplex:
    def __init__(self) -> None:
        self.commands: list[str] = []
        self.address: dict[str, str] | None = None
        self.before_reply: dict[str, Any] | None = None
        self.silent_on: str | None = None
        self.port = 0
        self._connections: list[ServerConnection] = []
        self.connected = asyncio.Event()

    def reply(self, command: str) -> dict[str, Any]:
        name = command.split()[0]
        if name == "/version":
            return {"type": "versionInfo", "versionInfo": {"version": "6.4.8.0"}}
        if name == "/user":
            return {"type": "activeUser", "user": {"userId": 1}}
        if name == "/_contacts":
            return {"type": "contactsList", "contacts": [CONTACT]}
        if name == "/_connect":
            return {"type": "invitation", "connLinkInvitation": LINK}
        if name == "/_show_address":
            if self.address is None:
                return _error("userContactLinkNotFound")
            return {"type": "userContactLink", "contactLink": {"connLinkContact": self.address}}
        if name == "/_address":
            self.address = LINK
            return {"type": "userContactLinkCreated", "connLinkContact": LINK}
        if name == "/_delete_address":
            self.address = None
            return {"type": "userContactLinkDeleted"}
        if name == "/_send" and command.startswith("/_send @99 "):
            return _error("contactNotFound")
        return {"type": "newChatItems", "chatItems": []}

    async def handle(self, ws: ServerConnection) -> None:
        self._connections.append(ws)
        async for raw in ws:
            request = json.loads(raw)
            self.commands.append(request["cmd"])
            if request["cmd"] == "/user":
                self.connected.set()
            if self.before_reply is not None:
                await ws.send(json.dumps({"resp": self.before_reply}))
            if self.silent_on is None or not request["cmd"].startswith(self.silent_on):
                await ws.send(json.dumps({"corrId": request["corrId"], "resp": self.reply(request["cmd"])}))

    async def emit(self, event: dict[str, Any]) -> None:
        await self._connections[-1].send(json.dumps({"resp": event}))

    async def drop(self) -> None:
        self.connected.clear()
        await self._connections[-1].close()

    def crash(self) -> None:
        self._connections[-1].transport.abort()

    def sent(self, prefix: str) -> list[str]:
        return [command for command in self.commands if command.startswith(prefix)]


def _error(kind: str) -> dict[str, Any]:
    return {"type": "chatCmdError", "chatError": {"type": "errorStore", "storeError": {"type": kind}}}


def _message(
    text: str, *, item_id: int = 10, group: dict[str, Any] | None = None, content: str = "rcvMsgContent",
    contact: dict[str, Any] = CONTACT, **item: Any,
) -> dict[str, Any]:
    meta = {"itemId": item_id, "itemText": text, **item.pop("meta", {})}
    chat = (
        {"type": "group", "groupInfo": {"groupId": 2}} if group is not None
        else {"type": "direct", "contact": contact}
    )
    direction = {"type": "groupRcv", "groupMember": group} if group is not None else {"type": "directRcv"}
    return {"chatInfo": chat, "chatItem": {
        "chatDir": direction, "meta": meta,
        "content": {"type": content, "msgContent": {"type": "text", "text": text}}, **item,
    }}


def _new(*items: dict[str, Any]) -> dict[str, Any]:
    return {"type": "newChatItems", "chatItems": list(items)}


async def _until(ready: Callable[[], object]) -> None:
    async with asyncio.timeout(5):
        while not ready():
            await asyncio.sleep(0.005)


@asynccontextmanager
async def _server() -> AsyncGenerator[FakeSimplex]:
    fake = FakeSimplex()
    async with serve(fake.handle, "127.0.0.1", 0) as server:
        fake.port = next(iter(server.sockets)).getsockname()[1]
        yield fake


@asynccontextmanager
async def _running(**config: Any) -> AsyncGenerator[tuple[SimplexChannel, FakeSimplex]]:
    async with _server() as fake:
        channel = _channel(fake, **{"allow_from": [ALICE], **config})
        task = asyncio.create_task(channel.start())
        try:
            await _until(lambda: channel._client is not None)
            yield channel, fake
        finally:
            await channel.stop()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


def _channel(fake: FakeSimplex, **config: Any) -> SimplexChannel:
    return SimplexChannel(SimplexConfig(ws_url=f"ws://127.0.0.1:{fake.port}", **config), MessageBus())


async def _next(channel: SimplexChannel) -> Any:
    return await asyncio.wait_for(channel.bus.consume_inbound(), 5)


async def test_direct_message_reaches_the_bus_and_system_items_do_not() -> None:
    async with _running() as (channel, fake):
        await fake.emit(_new(
            _message("Voice messages: enabled", item_id=1, content="rcvChatFeature"),
            _message("my own", item_id=2, content="sndMsgContent"),
            _message("hi", item_id=3),
        ))
        message = await _next(channel)
        assert (message.content, message.chat_id, message.sender_id) == ("hi", "@4", ALICE)
        assert message.metadata["message_id"] == "3"
        assert channel.bus.inbound_size == 0


async def test_unknown_contact_gets_a_pairing_code_and_never_reaches_the_agent() -> None:
    async with _running(allow_from=[]) as (channel, fake):
        await fake.emit(_new(_message("hi")))
        await _until(lambda: fake.sent("/_send @4 "))
        assert channel.bus.inbound_size == 0


async def test_recreated_contact_does_not_inherit_an_approval() -> None:
    async with _running() as (channel, fake):
        other = {**CONTACT, "createdAt": "2027-01-01T00:00:00Z"}
        await fake.emit(_new(_message("hi", contact=other)))
        await _until(lambda: fake.sent("/_send @4 "))
        assert channel.bus.inbound_size == 0


async def test_group_policy_and_member_identity() -> None:
    linked = {"groupId": 2, "memberId": "bWVtYmVy", "memberContactId": 4, "localDisplayName": "alice"}
    stranger = {"groupId": 2, "memberId": "c3RyYW5nZXI=", "localDisplayName": "eve"}
    async with _running() as (channel, fake):
        await fake.emit(_new(
            _message("chatter", item_id=1, group=linked),
            _message("@bot hi", item_id=2, group=stranger, meta={"userMention": True}),
            _message("@bot hey", item_id=3, group=linked, meta={"userMention": True}),
            _message("and?", item_id=4, group=linked, quotedItem={"chatDir": {"type": "groupSnd"}}),
        ))
        first, second = await _next(channel), await _next(channel)
        assert (first.content, first.chat_id, first.sender_id) == ("alice: @bot hey", "#2", ALICE)
        assert second.content == "alice: and?"
        assert channel.bus.inbound_size == 0
        assert not fake.sent("/_send")

    async with _running(group_policy="open", allow_from=["member:2:c3RyYW5nZXI="]) as (channel, fake):
        await fake.emit(_new(_message("chatter", group=stranger)))
        assert (await _next(channel)).content == "eve: chatter"


@pytest.mark.parametrize("field", ["chatItem", "chatItemUpdate"])
async def test_live_message_is_delivered_once_when_complete(field: str) -> None:
    def updated(item: dict[str, Any]) -> dict[str, Any]:
        return {"type": "chatItemUpdated", field: item}

    async with _running() as (channel, fake):
        await fake.emit(_new(_message("hel", meta={"itemLive": True})))
        await fake.emit(updated(_message("hello wor", meta={"itemLive": True})))
        await fake.emit(updated(_message("hello world")))
        await fake.emit(updated(_message("hello world, edited")))
        await fake.emit(_new(_message("next", item_id=11)))
        assert [(await _next(channel)).content for _ in range(2)] == ["hello world", "next"]


async def test_attachment_is_reported_instead_of_dropped() -> None:
    async with _running() as (channel, fake):
        await fake.emit(_new(_message("", file={"fileName": "notes.pdf"})))
        assert "notes.pdf" in (await _next(channel)).content


async def test_event_before_a_reply_does_not_block_the_command() -> None:
    async with _running() as (channel, fake):
        fake.before_reply = _new(_message("in between"))
        await channel.send(OutboundMessage("simplex", "@4", "reply"))
        assert (await _next(channel)).content == "in between"


async def test_reconnects_and_receives_replayed_messages() -> None:
    async with _running() as (channel, fake):
        await fake.drop()
        await asyncio.wait_for(fake.connected.wait(), 5)
        await _until(lambda: channel._client is not None)
        await fake.emit(_new(_message("while offline")))
        assert (await _next(channel)).content == "while offline"


async def test_reconnect_delay_resets_after_a_crash(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runtime_module, "_RETRY_DELAYS_S", (0, 60))
    async with _running() as (channel, fake):
        for _ in range(3):
            fake.connected.clear()
            fake.crash()
            await asyncio.wait_for(fake.connected.wait(), 5)
            await _until(lambda: channel._client is not None)


@pytest.mark.parametrize(("link_type", "accepted"), [("address", 1), ("one-time", 0)])
async def test_contact_requests_are_accepted_only_for_an_address(link_type: str, accepted: int) -> None:
    async with _running(link_type=link_type) as (channel, fake):
        await fake.emit({"type": "receivedContactRequest", "contactRequest": {"contactRequestId": 7}})
        await fake.emit(_new(_message("after")))
        await _next(channel)
        assert len(fake.sent("/_accept 7")) == accepted


async def test_only_an_approved_contact_can_add_the_bot_to_a_group() -> None:
    async with _running() as (channel, fake):
        for group_id, contact in ((5, {**CONTACT, "contactId": 9}), (6, CONTACT)):
            await fake.emit({
                "type": "receivedGroupInvitation", "contact": contact, "groupInfo": {"groupId": group_id},
            })
        await _until(lambda: fake.sent("/_join"))
        assert fake.sent("/_join") == ["/_join #6"]


async def test_long_non_ascii_text_is_split_without_loss() -> None:
    text = "Grüße 🙂 " * 4000
    async with _running() as (channel, fake):
        await channel.send(OutboundMessage("simplex", "@4", text))
        bodies = [json.loads(command.split(" json ", 1)[1])[0]["msgContent"]["text"] for command in fake.sent("/_send")]
    assert len(bodies) > 1
    assert "".join("".join(bodies).split()) == "".join(text.split())
    assert all(len(json.dumps(body, ensure_ascii=False).encode()) <= 15_000 for body in bodies)
    assert split_text("short") == ["short"]


async def test_ambiguous_timeout_is_not_retried(monkeypatch: pytest.MonkeyPatch) -> None:
    async with _running() as (channel, fake):
        monkeypatch.setattr(client_module, "_COMMAND_TIMEOUT_S", 0.05)
        fake.silent_on = "/_send"
        with pytest.raises(TimeoutError) as caught:
            await channel.send(OutboundMessage("simplex", "@4", "once"))
        assert not channel.should_retry_send_error(caught.value)


async def test_send_reports_rejected_and_unavailable_destinations() -> None:
    async with _running() as (channel, _fake):
        with pytest.raises(DeliveryRejectedError, match="contactNotFound"):
            await channel.send(OutboundMessage("simplex", "@99", "hi"))
        with pytest.raises(DeliveryRejectedError):
            await channel.send(OutboundMessage("simplex", "@4 json []", "hi"))
    with pytest.raises(ChannelNotReadyError) as caught:
        await channel.send(OutboundMessage("simplex", "@4", "hi"))
    assert channel.should_retry_send_error(caught.value)


async def test_login_creates_one_time_links_and_reuses_or_replaces_an_address(
    capsys: pytest.CaptureFixture[str],
) -> None:
    async with _server() as fake:
        assert await _channel(fake).login()
        assert LINK["connShortLink"] in capsys.readouterr().out
        assert not fake.sent("/_address")

        address = _channel(fake, link_type="address")
        assert await address.login()
        assert await address.login()
        assert len(fake.sent("/_address")) == 1
        assert await address.login(force=True)
        assert len(fake.sent("/_delete_address")) == 1
        assert len(fake.sent("/_address")) == 2


async def test_login_fails_cleanly_when_simplex_chat_is_not_running(unused_tcp_port: int) -> None:
    channel = SimplexChannel(SimplexConfig(ws_url=f"ws://127.0.0.1:{unused_tcp_port}"), MessageBus())
    assert not await channel.login()


async def test_connection_errors_do_not_log_credentials(unused_tcp_port: int) -> None:
    logs: list[str] = []
    sink = logger.add(logs.append, level="DEBUG")
    channel = SimplexChannel(
        SimplexConfig(ws_url=f"ws://bot:hunter2@127.0.0.1:{unused_tcp_port}/?key=hunter2"), MessageBus(),
    )
    task = asyncio.create_task(channel.start())
    try:
        assert not await channel.login()
        await _until(lambda: any("SimpleX connection" in line for line in logs))
    finally:
        await channel.stop()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        logger.remove(sink)
    assert f"127.0.0.1:{unused_tcp_port}" in "".join(logs)
    assert "hunter2" not in "".join(logs)


def test_plaintext_remote_endpoint_requires_opt_in() -> None:
    for url in ("ws://192.168.1.5:5225", "http://127.0.0.1:5225"):
        with pytest.raises(ValueError):
            SimplexConfig(ws_url=url)
    SimplexConfig(ws_url="wss://simplex.example")
    SimplexConfig(ws_url="ws://192.168.1.5:5225", allow_insecure_remote_ws=True)
