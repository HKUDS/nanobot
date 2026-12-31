from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from loguru import logger
from websockets.asyncio.server import ServerConnection, serve

from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, TurnEndEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext, TurnCompleted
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
        if command == "/_info @4":
            return {"type": "contactInfo", "contact": CONTACT}
        if name == "/_info":
            return _error("contactNotFound")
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
        if name == "/_send" and "gone.txt\"}" in command:
            return _error("fileNotFound")
        if name == "/freceive":
            return {"type": "rcvFileAccepted"}
        return {"type": "newChatItems", "chatItems": [{"chatItem": {"meta": {"itemId": 77}}}]}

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
    contact: dict[str, Any] = CONTACT, kind: str = "text", **item: Any,
) -> dict[str, Any]:
    meta = {"itemId": item_id, "itemText": text, **item.pop("meta", {})}
    chat = (
        {"type": "group", "groupInfo": {"groupId": 2, "membership": {"memberProfile": {"displayName": "bot"}}}} if group is not None
        else {"type": "direct", "contact": contact}
    )
    direction = {"type": "groupRcv", "groupMember": group} if group is not None else {"type": "directRcv"}
    return {"chatInfo": chat, "chatItem": {
        "chatDir": direction, "meta": meta,
        "content": {"type": content, "msgContent": {"type": kind, "text": text}}, **item,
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


async def test_events_of_other_profiles_are_ignored() -> None:
    async with _running(allow_from=["*"], link_type="address") as (channel, fake):
        await fake.emit({**_new(_message("private")), "user": {"userId": 2}})
        await fake.emit({
            "type": "receivedContactRequest", "user": {"userId": 2}, "contactRequest": {"contactRequestId": 7},
        })
        await fake.emit({**_new(_message("hi", item_id=11)), "user": {"userId": 1}})
        assert (await _next(channel)).content == "hi"
        assert channel.bus.inbound_size == 0
        assert not fake.sent("/_accept")


async def test_unknown_contact_gets_a_pairing_code_and_never_reaches_the_agent() -> None:
    async with _running(allow_from=[]) as (channel, fake):
        await fake.emit(_new(_message("hi")))
        await _until(lambda: fake.sent("/_send @4 "))
        assert channel.bus.inbound_size == 0


async def test_recreated_contact_does_not_inherit_approval_or_history() -> None:
    async with _running() as (channel, fake):
        await fake.emit(_new(_message("private", item_id=1)))
        original = await _next(channel)
        other = {**CONTACT, "createdAt": "2027-01-01T00:00:00Z"}
        await fake.emit(_new(_message("hi", contact=other)))
        await _until(lambda: fake.sent("/_send @4 "))
        assert channel.bus.inbound_size == 0

        channel.config.allow_from.append("contact:4:20270101000000")
        await fake.emit(_new(
            _message("hello", item_id=11, contact=other),
            _message("again", item_id=12, contact=other),
        ))
        first, second = await _next(channel), await _next(channel)
        assert original.chat_id == first.chat_id == "@4"
        assert original.session_key != first.session_key
        assert first.session_key == second.session_key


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
        assert first.session_key == second.session_key == "simplex:#2"
        assert channel.bus.inbound_size == 0
        assert not fake.sent("/_send")

    async with _running(group_policy="open", allow_from=["member:2:c3RyYW5nZXI="]) as (channel, fake):
        await fake.emit(_new(_message("chatter", group=stranger)))
        assert (await _next(channel)).content == "eve: chatter"


async def test_typed_mention_that_was_not_picked_from_the_list_still_counts() -> None:
    def mention(name: str) -> list[dict[str, Any]]:
        return [{"format": {"type": "mention", "memberName": name}, "text": f"@{name}"}, {"text": " hi"}]

    alice = {"groupId": 2, "memberId": "bWVtYmVy", "memberContactId": 4, "localDisplayName": "alice"}
    async with _running() as (channel, fake):
        await fake.emit(_new(
            _message("@carol hi", item_id=1, group=alice, formattedText=mention("carol")),
            _message("@Bot hi", item_id=2, group=alice, formattedText=mention("Bot")),
        ))
        assert (await _next(channel)).content == "alice: @Bot hi"
        assert channel.bus.inbound_size == 0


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


def _file(path: Path | None = None, **fields: Any) -> dict[str, Any]:
    source = {"fileSource": {"filePath": str(path)}} if path else {}
    status = {"type": "rcvComplete" if path else "rcvInvitation"}
    return {"fileId": 5, "fileName": "a b.pdf", "fileSize": 9, "fileStatus": status, **source, **fields}


async def test_file_is_downloaded_before_the_message_reaches_the_agent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runtime_module, "get_media_dir", lambda _name: tmp_path)
    async with _running() as (channel, fake):
        await fake.emit(_new(_message("read this", kind="file", file=_file())))
        await _until(lambda: fake.sent("/freceive 5 encrypt=off "))
        assert channel.bus.inbound_size == 0
        path = Path(fake.sent("/freceive")[0].split("encrypt=off ")[1])
        assert path.parent == tmp_path and path.name.endswith("_a b.pdf")

        path.write_text("body")
        done = _message("read this", kind="file", file=_file(path))
        await fake.emit({"type": "rcvFileComplete", "chatItem": done})
        message = await _next(channel)
        assert message.content == f"read this\n[file: {path}]"
        assert message.media == [str(path)]


async def test_long_unicode_file_name_fits_the_file_system(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runtime_module, "get_media_dir", lambda _name: tmp_path)
    async with _running() as (_channel, fake):
        await fake.emit(_new(_message("", kind="file", file=_file(fileName="报" * 90 + ".pdf"))))
        await _until(lambda: fake.sent("/freceive 5 "))
        path = Path(fake.sent("/freceive")[0].split("encrypt=off ")[1])
        assert path.suffix == ".pdf"
        assert len(path.name.encode()) <= 255


async def test_voice_message_is_transcribed_only_within_size_limit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = tmp_path / "voice.m4a"
    limit = 20 * 1024 * 1024
    with path.open("wb") as audio:
        audio.truncate(limit)
    transcribed: list[str] = []

    async def transcribe(_self: Any, audio_path: str) -> str:
        transcribed.append(audio_path)
        return "call me"

    monkeypatch.setattr(SimplexChannel, "transcribe_audio", transcribe)
    async with _running() as (channel, fake):
        voice = _file(path, fileName=path.name, fileSize=limit)
        await fake.emit({"type": "rcvFileComplete", "chatItem": _message("", kind="voice", file=voice)})
        message = await _next(channel)
        assert (message.content, message.media) == ("[transcription: call me]", [str(path)])

        # An auto-accepted file can arrive without a download request from nanobot.
        with path.open("ab") as audio:
            audio.write(b"x")
        larger = _message("listen", item_id=11, kind="voice", file=voice)
        await fake.emit({"type": "rcvFileComplete", "chatItem": larger})
        message = await _next(channel)
        assert (message.content, message.media) == ("listen\n[voice: voice.m4a - too large]", [])
        assert transcribed == [str(path)]


async def test_unavailable_files_are_reported_to_the_agent(tmp_path: Path) -> None:
    async with _running() as (channel, fake):
        await fake.emit(_new(_message("", kind="file", file=_file(fileSize=10**9))))
        assert "a b.pdf - too large" in (await _next(channel)).content
        assert not fake.sent("/freceive")
        # A late completion for the rejected file must not start another turn.
        path = tmp_path / "a b.pdf"
        path.touch()
        late = _message("", kind="file", file=_file(path, fileSize=10**9))
        await fake.emit({"type": "rcvFileComplete", "chatItem": late})
        failed = _message("", item_id=11, kind="file", file=_file(fileId=6))
        await fake.emit({"type": "rcvFileError", "chatItem_": failed})
        assert "a b.pdf - download failed" in (await _next(channel)).content


async def test_message_survives_a_disconnect_before_its_download_starts(monkeypatch: pytest.MonkeyPatch) -> None:
    async def disconnected(_command: str) -> dict[str, Any]:
        raise ChannelNotReadyError("simplex-chat is not connected")

    async with _running(react_emoji="") as (channel, fake):
        monkeypatch.setattr(channel._client, "command", disconnected)
        await fake.emit(_new(_message("read this", kind="file", file=_file())))
        assert (await _next(channel)).content == "read this\n[file: a b.pdf - download failed]"


async def test_group_member_whose_contact_was_deleted_is_identified_by_membership() -> None:
    member = {"groupId": 2, "memberId": "bWVtYmVy", "memberContactId": 9, "localDisplayName": "bob"}
    async with _running(group_policy="open", allow_from=["member:2:bWVtYmVy"]) as (channel, fake):
        await fake.emit(_new(_message("hi", group=member)))
        assert (await _next(channel)).sender_id == "member:2:bWVtYmVy"


async def test_files_from_unapproved_senders_are_never_downloaded(tmp_path: Path) -> None:
    path = tmp_path / "x.pdf"
    path.write_text("body")
    async with _running(allow_from=[]) as (channel, fake):
        await fake.emit(_new(_message("", kind="file", file=_file())))
        await _until(lambda: fake.sent("/_send @4 "))
        done = _message("", kind="file", file=_file(path))
        await fake.emit({"type": "rcvFileComplete", "chatItem": done})
        await fake.emit(_new(_message("again", item_id=11)))
        await _until(lambda: len(fake.sent("/_send @4 ")) == 2)
        assert not fake.sent("/freceive")
        assert channel.bus.inbound_size == 0


async def test_images_and_files_are_sent_and_a_missing_file_is_reported(tmp_path: Path) -> None:
    from PIL import Image

    image, document = tmp_path / "photo.png", tmp_path / "notes.txt"
    Image.effect_noise((1200, 900), 90).convert("RGB").save(image)
    document.write_text("notes")
    async with _running() as (channel, fake):
        media = [str(image), str(document), str(tmp_path / "gone.txt")]
        await channel.send(OutboundMessage("simplex", "@4", "here", media=media))
        sent = [json.loads(command.split(" json ")[1])[0] for command in fake.sent("/_send @4 ")]
        text, photo, file, missing, notice = sent
        assert text["msgContent"]["text"] == "here"
        assert photo["msgContent"]["type"] == "image" and photo["fileSource"] == {"filePath": str(image)}
        assert len(json.dumps(photo)) < 15_000
        assert file["msgContent"]["type"] == "file" and file["fileSource"] == {"filePath": str(document)}
        assert missing["fileSource"] and "gone.txt - send failed" in notice["msgContent"]["text"]


async def test_reply_is_streamed_into_one_message(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runtime_module, "_STREAM_EDIT_INTERVAL_S", 0)
    async with _running() as (channel, fake):
        await channel.send_delta("@4", "Hel", stream_id="s")
        await channel.send_delta("@4", "lo", stream_id="s")
        await channel.send_delta("@4", " world", stream_id="s", stream_end=True)
        assert len(fake.sent("/_send @4 live=on json ")) == len(fake.sent("/_send")) == 1
        live, final = fake.sent("/_update item @4 77 ")
        assert " live=on json " in live and "Hello" in live
        assert " live=on " not in final and "Hello world" in final


async def test_finished_stream_survives_a_disconnect(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runtime_module, "_STREAM_EDIT_INTERVAL_S", 0)
    async with _running() as (channel, fake):
        await channel.send_delta("@4", "one ", stream_id="s")
        client, channel._client = channel._client, None
        await channel.send_delta("@4", "two ", stream_id="s")
        with pytest.raises(ChannelNotReadyError):
            await channel.send_delta("@4", "three", stream_id="s", stream_end=True)
        channel._client = client
        await channel.send_delta("@4", "three", stream_id="s", stream_end=True)
        assert '"one two three"' in fake.sent("/_update")[-1]


async def test_long_stream_continues_in_more_messages(monkeypatch: pytest.MonkeyPatch) -> None:
    text = "word " * 6000
    async with _running() as (channel, fake):
        await channel.send_delta("@4", text, stream_id="s")
        await channel.send_delta("@4", "", stream_id="s", stream_end=True)
        commands = [fake.sent("/_update")[-1], *fake.sent("/_send @4 json ")]
        contents = [json.loads(command.split(" json ")[1]) for command in commands]
        texts = [(item[0] if isinstance(item, list) else item)["msgContent"]["text"] for item in contents]
        assert " ".join(texts).split() == text.split()


async def test_reaction_shows_until_the_reply_is_sent() -> None:
    async with _running() as (channel, fake):
        await fake.emit(_new(_message("hi")))
        message = await _next(channel)
        assert fake.sent('/_reaction @4 10 on {"type": "emoji", "emoji": "👍"}')
        assert not fake.sent("/_reaction @4 10 off")
        await channel.send(OutboundMessage("simplex", "@4", "hello", metadata=message.metadata))
        assert len(fake.sent("/_reaction @4 10 off")) == 1


@pytest.mark.parametrize("ending", ["message", "stream", "turn_end"])
async def test_tool_hints_are_grouped_into_one_message_before_the_reply(ending: str) -> None:
    async with _running() as (channel, fake):
        for hint in ("search DXY", "fetch example.com", "fetch example.org"):
            await channel.send(OutboundMessage("simplex", "@4", hint, event=ProgressEvent(tool_hint=True)))
            await channel.send(OutboundMessage("simplex", "@4", "", event=ProgressEvent()))
        assert not fake.sent("/_send")
        if ending == "message":
            await channel.send(OutboundMessage("simplex", "@4", "107"))
        elif ending == "stream":
            await channel.send_delta("@4", "107", stream_id="s")
        else:
            await channel.bus.publish(TurnCompleted(RuntimeEventContext("simplex", "@4", "simplex:@4", {})))
            message = await asyncio.wait_for(channel.bus.consume_outbound(), 5)
            assert isinstance(message.event, TurnEndEvent)
            await channel.send(message)
        texts = [json.loads(command.split(" json ")[1])[0]["msgContent"]["text"] for command in fake.sent("/_send")]
        hints = "search DXY\nfetch example.com\nfetch example.org"
        assert texts == ([hints] if ending == "turn_end" else [hints, "107"])


async def test_replies_carry_quotes_in_both_directions() -> None:
    async with _running(reply_to_message=True) as (channel, fake):
        quoted = {"chatDir": {"type": "directSnd"}, "content": {"type": "text", "text": "42"}}
        await fake.emit(_new(_message("why?", quotedItem=quoted)))
        message = await _next(channel)
        assert message.content == "[Reply to bot: 42]\nwhy?"
        await channel.send(OutboundMessage("simplex", "@4", "because", metadata=message.metadata))
        assert '"quotedItemId": 10' in fake.sent("/_send @4 ")[0]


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
