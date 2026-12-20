# ruff: noqa: E402

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

pytest.importorskip("discord")
import discord

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ContextCompactionEvent, ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.discord.runtime import (
    MAX_MESSAGE_LEN,
    DiscordBotClient,
    DiscordChannel,
    DiscordConfig,
)
from nanobot.command.application import build_help_text
from nanobot.command_copy import command_text
from nanobot.config.network import NetworkConfig


class _FakeDiscordClient:
    instances: list["_FakeDiscordClient"] = []
    start_error: Exception | None = None

    def __init__(self, owner, *, intents, proxy=None, proxy_auth=None) -> None:
        self.owner = owner
        self.intents = intents
        self.proxy = proxy
        self.proxy_auth = proxy_auth
        self.closed = False
        self.ready = True
        self.channels: dict[int, object] = {}
        self.user = SimpleNamespace(id=999)
        self.__class__.instances.append(self)

    async def start(self, token: str) -> None:
        self.token = token
        if self.__class__.start_error is not None:
            raise self.__class__.start_error

    async def close(self) -> None:
        self.closed = True

    def is_closed(self) -> bool:
        return self.closed

    def is_ready(self) -> bool:
        return self.ready

    def get_channel(self, channel_id: int):
        return self.channels.get(channel_id)

    async def send_outbound(self, msg: OutboundMessage) -> None:
        channel = self.get_channel(int(msg.chat_id))
        if channel is None:
            return
        await channel.send(content=msg.content)


class _FakeAttachment:
    def __init__(
        self, attachment_id: int, filename: str, *, size: int = 1, fail: bool = False
    ) -> None:
        self.id = attachment_id
        self.filename = filename
        self.size = size
        self._fail = fail

    async def save(self, path: str | Path) -> None:
        if self._fail:
            raise RuntimeError("save failed")
        Path(path).write_bytes(b"attachment")


class _FakePartialMessage:
    def __init__(self, message_id: int, channel_id: int) -> None:
        self.id = message_id
        self.channel_id = channel_id

    def to_reference(self, *, fail_if_not_exists: bool = True) -> discord.MessageReference:
        return discord.MessageReference(
            message_id=self.id,
            channel_id=self.channel_id,
            fail_if_not_exists=fail_if_not_exists,
        )


class _FakeSentMessage:
    def __init__(self, channel, content: str) -> None:
        self.channel = channel
        self.content = content
        self.edits: list[dict] = []

    async def edit(self, **kwargs) -> None:
        self.edits.append(dict(kwargs))
        if "content" in kwargs:
            self.content = kwargs["content"]


class _FakeChannel:
    def __init__(
        self,
        channel_id: int = 123,
        parent_id: int | None = None,
        parent: object | None = None,
    ) -> None:
        self.id = channel_id
        self.parent_id = parent_id
        self.parent = parent
        self.sent_payloads: list[dict] = []
        self.sent_messages: list[_FakeSentMessage] = []
        self.typing_enter_hook = None

    async def send(self, **kwargs) -> None:
        payload = dict(kwargs)
        if "file" in payload:
            payload["file_name"] = payload["file"].filename
            del payload["file"]
        self.sent_payloads.append(payload)
        message = _FakeSentMessage(self, payload.get("content", ""))
        self.sent_messages.append(message)
        return message

    def get_partial_message(self, message_id: int) -> _FakePartialMessage:
        return _FakePartialMessage(message_id, self.id)

    def typing(self):
        channel = self

        class _TypingContext:
            async def __aenter__(self):
                if channel.typing_enter_hook is not None:
                    await channel.typing_enter_hook()

            async def __aexit__(self, exc_type, exc, tb):
                return False

        return _TypingContext()


class _FakeInteractionResponse:
    def __init__(self) -> None:
        self.messages: list[dict] = []

    async def send_message(self, content: str, *, ephemeral: bool = False) -> None:
        self.messages.append({"content": content, "ephemeral": ephemeral})


def _make_interaction(
    *,
    user_id: int = 123,
    channel_id: int | None = 456,
    channel=None,
    guild_id: int | None = None,
    interaction_id: int = 999,
    locale: discord.Locale = discord.Locale.american_english,
):
    return SimpleNamespace(
        user=SimpleNamespace(id=user_id),
        locale=locale,
        channel_id=channel_id,
        channel=channel,
        guild_id=guild_id,
        id=interaction_id,
        command=SimpleNamespace(qualified_name="new"),
        response=_FakeInteractionResponse(),
    )


def _make_message(
    *,
    author_id: int = 123,
    author_bot: bool = False,
    channel_id: int = 456,
    parent_channel_id: int | None = None,
    message_id: int = 789,
    content: str = "hello",
    guild_id: int | None = None,
    mentions: list[object] | None = None,
    attachments: list[object] | None = None,
    reply_to: int | None = None,
    reply_author_id: int | None = None,
    message_type=None,
):
    guild = SimpleNamespace(id=guild_id) if guild_id is not None else None
    referenced_message = (
        SimpleNamespace(author=SimpleNamespace(id=reply_author_id))
        if reply_author_id is not None
        else None
    )
    reference = (
        SimpleNamespace(message_id=reply_to, resolved=referenced_message)
        if reply_to is not None
        else None
    )
    return SimpleNamespace(
        author=SimpleNamespace(id=author_id, bot=author_bot),
        channel=_FakeChannel(channel_id, parent_channel_id),
        content=content,
        guild=guild,
        mentions=mentions or [],
        raw_mentions=[],
        attachments=attachments or [],
        reference=reference,
        id=message_id,
        type=message_type or discord.MessageType.default,
    )


def _compaction_message(
    content: str,
    phase: str,
    compaction_id: str = "c1",
    chat_id: str = "123",
) -> OutboundMessage:
    return OutboundMessage(
        channel="discord",
        chat_id=chat_id,
        content=content,
        event=ContextCompactionEvent(
            compaction_id=compaction_id, phase=phase, notify=True,
        ),  # type: ignore[arg-type]
    )


def _client_with_channel(target: _FakeChannel) -> tuple[DiscordChannel, "DiscordBotClient"]:
    owner = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    client = DiscordBotClient(owner, intents=discord.Intents.none())

    async def fetch_channel(channel_id: int):
        return target if channel_id == target.id else None

    client.fetch_channel = fetch_channel  # type: ignore[method-assign]
    return owner, client


@pytest.mark.asyncio
async def test_start_and_stop_failure_and_partial_cleanup(monkeypatch) -> None:
    # Missing token returns without starting.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    await channel.start()
    assert channel.is_running is False
    assert channel._client is None

    # Missing discord dependency returns without starting.
    with monkeypatch.context() as mp:
        channel = DiscordChannel(
            DiscordConfig(enabled=True, token="token", allow_from=["*"]),
            MessageBus(),
        )
        mp.setattr("nanobot.channels.discord.runtime.DISCORD_AVAILABLE", False)
        await channel.start()
        assert channel.is_running is False
        assert channel._client is None

    # Client construction failure leaves channel stopped with no client.
    with monkeypatch.context() as mp:
        channel = DiscordChannel(
            DiscordConfig(enabled=True, token="token", allow_from=["*"]),
            MessageBus(),
        )

        def _boom(owner, *, intents, proxy=None, proxy_auth=None):
            raise RuntimeError("bad client")

        mp.setattr("nanobot.channels.discord.runtime.DiscordBotClient", _boom)
        await channel.start()
        assert channel.is_running is False
        assert channel._client is None

    # Client start failure closes the constructed client and clears state.
    with monkeypatch.context() as mp:
        channel = DiscordChannel(
            DiscordConfig(enabled=True, token="token", allow_from=["*"]),
            MessageBus(),
        )
        _FakeDiscordClient.instances.clear()
        _FakeDiscordClient.start_error = RuntimeError("connect failed")
        mp.setattr("nanobot.channels.discord.runtime.DiscordBotClient", _FakeDiscordClient)
        try:
            await channel.start()
            assert channel.is_running is False
            assert channel._client is None
            assert _FakeDiscordClient.instances[0].intents.value == channel.config.intents
            assert _FakeDiscordClient.instances[0].closed is True
        finally:
            _FakeDiscordClient.start_error = None

    # Stopping after a partial start closes the client cleanly.
    channel = DiscordChannel(
        DiscordConfig(enabled=True, token="token", allow_from=["*"]),
        MessageBus(),
    )
    client = _FakeDiscordClient(channel, intents=None)
    channel._client = client
    channel._running = True
    await channel.stop()
    assert channel.is_running is False
    assert client.closed is True
    assert channel._client is None


@pytest.mark.asyncio
async def test_stop_drains_reactions_and_inflight_messages() -> None:
    # Pending reaction tasks and pending reaction records are cancelled on stop.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    started = asyncio.Event()

    async def delayed_reaction() -> None:
        started.set()
        await asyncio.Event().wait()

    task = asyncio.create_task(delayed_reaction())
    channel._working_emoji_tasks["123"] = {task}
    channel._pending_reactions["123"] = object()
    await asyncio.wait_for(started.wait(), timeout=1.0)
    await channel.stop()
    assert task.cancelled()
    assert channel._working_emoji_tasks == {}
    assert channel._pending_reactions == {}

    # Stop (including idempotent second stop) drains reactions for every inbound message.
    for second_channel in (456, 789):
        channel = DiscordChannel(
            DiscordConfig(enabled=True, allow_from=["*"], working_emoji_delay=60), MessageBus()
        )
        client = DiscordBotClient(channel, intents=discord.Intents.default())
        channel._client = client
        channel._running = True
        channel._handle_message = AsyncMock()
        messages = [_make_message(channel_id=456), _make_message(channel_id=second_channel)]
        for message in messages:
            message.add_reaction = AsyncMock()
            await client.on_message(message)
        tasks = [t for group in channel._working_emoji_tasks.values() for t in group]
        assert len(tasks) == 2

        await channel.stop()
        await channel.stop()

        assert all(t.cancelled() for t in tasks)
        assert channel._working_emoji_tasks == {}
        assert channel._pending_reactions == {}
        for message in messages:
            message.add_reaction.assert_awaited_once_with(channel.config.read_receipt_emoji)

    # Stop drains in-flight messages blocked during download or read-receipt before cleanup.
    for blocked_stage in ("download", "receipt"):
        channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
        client = DiscordBotClient(channel, intents=discord.Intents.default())
        channel._client = client
        channel._running = True
        channel._handle_message = AsyncMock()
        entered = asyncio.Event()

        async def block(*args):
            entered.set()
            await asyncio.Event().wait()

        message = _make_message()
        message.add_reaction = AsyncMock()
        if blocked_stage == "download":
            channel._download_attachments = block
        else:
            message.add_reaction.side_effect = block
        handling = asyncio.create_task(client.on_message(message))
        await asyncio.wait_for(entered.wait(), timeout=1)

        await channel.stop()

        assert handling.cancelled()
        assert not channel._inbound_tasks
        assert not channel._typing_tasks
        assert not channel._working_emoji_tasks
        assert not channel._pending_reactions
        channel._handle_message.assert_not_awaited()
        channel._client = DiscordBotClient(channel, intents=discord.Intents.default())
        channel._running = True
        await client.on_message(_make_message())
        channel._handle_message.assert_not_awaited()
        await channel.stop()


@pytest.mark.asyncio
async def test_reply_drains_reactions_and_completed_tasks_release_registry(monkeypatch) -> None:
    # Reply drains all same-channel reactions whether outbound send succeeds or fails.
    for send_fails in (False, True):
        channel = DiscordChannel(
            DiscordConfig(enabled=True, allow_from=["*"], working_emoji_delay=60), MessageBus()
        )
        client = DiscordBotClient(channel, intents=discord.Intents.default())
        channel._client = client
        channel._running = True
        channel._handle_message = AsyncMock()
        with monkeypatch.context() as mp:
            mp.setattr(client, "is_ready", lambda: True)
            mp.setattr(
                client,
                "send_outbound",
                AsyncMock(side_effect=RuntimeError("send failed") if send_fails else None),
            )
            messages = [_make_message(message_id=1), _make_message(message_id=2)]
            for message in messages:
                message.add_reaction = AsyncMock()
                message.remove_reaction = AsyncMock()
                await client.on_message(message)
            tasks = list(channel._working_emoji_tasks["456"])
            assert len(tasks) == 2

            try:
                reply = OutboundMessage(channel="discord", chat_id="456", content="done")
                if send_fails:
                    with pytest.raises(RuntimeError, match="send failed"):
                        await channel.send(reply)
                else:
                    await channel.send(reply)

                assert all(task.cancelled() for task in tasks)
                assert not channel._working_emoji_tasks
                assert not channel._pending_reactions
                assert not channel._typing_tasks
                for message in messages:
                    message.add_reaction.assert_awaited_once_with(channel.config.read_receipt_emoji)
                messages[-1].remove_reaction.assert_any_await(
                    channel.config.read_receipt_emoji, client.user
                )
                messages[-1].remove_reaction.assert_any_await(
                    channel.config.working_emoji, client.user
                )
            finally:
                await channel.stop()

    # Completed reaction tasks release their registry entries automatically.
    channel = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"], working_emoji_delay=0), MessageBus()
    )
    channel._handle_message = AsyncMock()
    message = _make_message()
    message.add_reaction = AsyncMock()
    await channel._handle_discord_message(message)
    tasks = [task for group in channel._working_emoji_tasks.values() for task in group]
    await asyncio.gather(*tasks)
    assert not channel._working_emoji_tasks
    message.add_reaction.assert_any_await(channel.config.working_emoji)
    await channel.stop()


@pytest.mark.asyncio
async def test_reaction_draining_preserves_newer_message_and_stop_waits_for_active_drain(
    monkeypatch,
) -> None:
    # Reaction cleanup preserves a newer inbound message arriving while draining.
    channel = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"], working_emoji_delay=0), MessageBus()
    )
    client = DiscordBotClient(channel, intents=discord.Intents.default())
    channel._client = client
    channel._running = True
    channel._handle_message = AsyncMock()
    working = asyncio.Event()
    cancelling = asyncio.Event()
    release = asyncio.Event()

    async def add_reaction_preserve(emoji):
        if emoji == channel.config.working_emoji:
            working.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelling.set()
                await release.wait()

    old_message = _make_message(message_id=1)
    old_message.add_reaction = AsyncMock(side_effect=add_reaction_preserve)
    old_message.remove_reaction = AsyncMock()
    new_message = _make_message(message_id=2)
    new_message.add_reaction = AsyncMock()
    new_message.remove_reaction = AsyncMock()
    await client.on_message(old_message)
    await asyncio.wait_for(working.wait(), timeout=1)
    clearing = asyncio.create_task(channel._clear_reactions("456"))
    try:
        await asyncio.wait_for(cancelling.wait(), timeout=1)
        channel.config.working_emoji_delay = 60
        await client.on_message(new_message)
        release.set()
        await asyncio.wait_for(clearing, timeout=1)

        assert channel._pending_reactions.get("456") is new_message
        new_message.remove_reaction.assert_not_awaited()
        old_message.remove_reaction.assert_any_await(channel.config.read_receipt_emoji, client.user)
        old_message.remove_reaction.assert_any_await(channel.config.working_emoji, client.user)
        assert len(channel._working_emoji_tasks["456"]) == 1
    finally:
        release.set()
        await asyncio.gather(clearing, return_exceptions=True)
        await channel.stop()

    # Stop waits for an already-draining reaction task before closing the client.
    for cleanup_kind in ("reply", "stop"):
        channel = DiscordChannel(
            DiscordConfig(enabled=True, allow_from=["*"], working_emoji_delay=0), MessageBus()
        )
        client = DiscordBotClient(channel, intents=discord.Intents.default())
        channel._client = client
        channel._running = True
        channel._handle_message = AsyncMock()
        working = asyncio.Event()
        cancelling = asyncio.Event()
        release = asyncio.Event()

        async def add_reaction_wait(emoji):
            if emoji == channel.config.working_emoji:
                working.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelling.set()
                    await release.wait()

        message = _make_message()
        message.add_reaction = AsyncMock(side_effect=add_reaction_wait)
        message.remove_reaction = AsyncMock()
        await client.on_message(message)
        await asyncio.wait_for(working.wait(), timeout=1)
        reaction = next(iter(channel._working_emoji_tasks["456"]))
        done_at_close: list[bool] = []

        async def close():
            done_at_close.append(reaction.done())

        with monkeypatch.context() as mp:
            mp.setattr(client, "close", close)
            clearing = asyncio.create_task(
                channel._clear_reactions("456") if cleanup_kind == "reply" else channel.stop()
            )
            try:
                await asyncio.wait_for(cancelling.wait(), timeout=1)
                await asyncio.wait_for(channel.stop(), timeout=1)
                assert done_at_close == [True]
                assert reaction.done()
            finally:
                release.set()
                await asyncio.gather(clearing, return_exceptions=True)
                await channel.stop()


@pytest.mark.asyncio
async def test_on_message_bot_filtering_and_handle_exception_cleanup() -> None:
    # Self messages are ignored.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    channel._bot_user_id = "999"
    handled: list[dict] = []
    channel._handle_message = lambda **kwargs: handled.append(kwargs)  # type: ignore[method-assign]
    await channel._handle_discord_message(_make_message(author_id=999, author_bot=True))
    assert handled == []

    # Messages from other bots are accepted.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    channel._bot_user_id = "999"
    handled = []

    async def capture_handle(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_handle  # type: ignore[method-assign]
    await channel._handle_discord_message(_make_message(author_id=123, author_bot=True))
    assert len(handled) == 1
    assert handled[0]["sender_id"] == "123"

    # Exception in _handle_message cleans up typing tasks.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())

    async def fail_handle(**kwargs) -> None:
        raise RuntimeError("boom")

    channel._handle_message = fail_handle  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="boom"):
        await channel._handle_discord_message(_make_message(author_id=123, channel_id=456))
    assert channel._typing_tasks == {}


@pytest.mark.asyncio
async def test_on_message_dm_authorization_and_pairing(monkeypatch) -> None:
    # Allowlisted DM is forwarded with message metadata.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["123"]), MessageBus())
    handled: list[dict] = []

    async def capture_handle(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_handle  # type: ignore[method-assign]
    await channel._handle_discord_message(_make_message(author_id=123, channel_id=456, message_id=789))
    assert len(handled) == 1
    assert handled[0]["chat_id"] == "456"
    assert handled[0]["metadata"] == {"message_id": "789", "guild_id": None, "reply_to": None}

    # Unauthorized DM replies with a pairing code and does not leave typing active.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=[]), MessageBus())
    client = _FakeDiscordClient(channel, intents=None)
    message = _make_message(author_id=123, channel_id=456)
    client.channels[456] = message.channel
    channel._client = client
    channel._running = True
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.base.is_approved", lambda _ch, _sid: False)
        mp.setattr(
            "nanobot.channels.base.generate_code", lambda _ch, _sid, *, on_change=None: "ABCD-EFGH"
        )
        await channel._handle_discord_message(message)
    assert len(message.channel.sent_payloads) == 1
    assert "ABCD-EFGH" in message.channel.sent_payloads[0]["content"]
    assert channel._typing_tasks == {}


@pytest.mark.asyncio
async def test_on_message_channel_and_thread_allowlist_and_lifecycle() -> None:
    # Direct channel in allow_channels is accepted.
    channel = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"], allow_channels=["456"]),
        MessageBus(),
    )
    handled: list[dict] = []

    async def capture_handle(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_handle  # type: ignore[method-assign]
    await channel._handle_discord_message(_make_message(author_id=123, channel_id=456))
    assert len(handled) == 1
    assert handled[0]["chat_id"] == "456"

    # Discord threads inherit allowlist access from their parent channel for mentions and replies.
    channel = DiscordChannel(
        DiscordConfig(
            enabled=True,
            allow_from=["*"],
            allow_channels=["456"],
            group_policy="mention",
        ),
        MessageBus(),
    )
    channel._bot_user_id = "999"
    handled = []
    channel._handle_message = capture_handle  # type: ignore[method-assign]

    await channel._handle_discord_message(
        _make_message(
            channel_id=777,
            parent_channel_id=456,
            guild_id=1,
            mentions=[SimpleNamespace(id=999)],
        )
    )
    assert len(handled) == 1
    assert handled[0]["chat_id"] == "777"
    assert handled[0]["metadata"]["context_chat_id"] == "456"
    assert handled[0]["metadata"]["thread_id"] == "777"
    assert handled[0]["session_key"] == "discord:456:thread:777"

    handled.clear()
    await channel._handle_discord_message(
        _make_message(
            channel_id=777,
            parent_channel_id=456,
            guild_id=1,
            content="follow up",
            reply_to=111,
            reply_author_id=999,
        )
    )
    assert len(handled) == 1
    assert handled[0]["chat_id"] == "777"
    assert handled[0]["metadata"]["reply_to"] == "111"
    assert handled[0]["metadata"]["context_chat_id"] == "456"
    assert handled[0]["session_key"] == "discord:456:thread:777"

    # Thread lifecycle / system messages are ignored even under open group_policy.
    channel = DiscordChannel(
        DiscordConfig(
            enabled=True,
            allow_from=["*"],
            allow_channels=["456"],
            group_policy="open",
        ),
        MessageBus(),
    )
    handled = []
    channel._handle_message = capture_handle  # type: ignore[method-assign]
    for msg_type in (
        discord.MessageType.thread_created,
        discord.MessageType.thread_starter_message,
        discord.MessageType.pins_add,
    ):
        await channel._handle_discord_message(
            _make_message(
                channel_id=777,
                parent_channel_id=456,
                guild_id=1,
                content="",
                message_type=msg_type,
            )
        )
    assert handled == []

    # Disallowed channel and disallowed thread/parent are both dropped.
    channel = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"], allow_channels=["999"]),
        MessageBus(),
    )
    handled = []
    channel._handle_message = capture_handle  # type: ignore[method-assign]
    await channel._handle_discord_message(_make_message(channel_id=777, parent_channel_id=456))
    await channel._handle_discord_message(_make_message(author_id=123, channel_id=456))
    assert handled == []


@pytest.mark.asyncio
async def test_on_message_guild_mention_policy() -> None:
    channel = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"], group_policy="mention"),
        MessageBus(),
    )
    channel._bot_user_id = "999"
    handled: list[dict] = []

    async def capture_handle(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_handle  # type: ignore[method-assign]

    await channel._handle_discord_message(_make_message(guild_id=1, content="hello everyone"))
    assert handled == []

    await channel._handle_discord_message(
        _make_message(
            guild_id=1,
            content="<@999> hello",
            mentions=[SimpleNamespace(id=999)],
            reply_to=321,
        )
    )
    assert len(handled) == 1
    assert handled[0]["metadata"]["reply_to"] == "321"


@pytest.mark.asyncio
async def test_on_message_attachment_downloads_and_failures(tmp_path, monkeypatch) -> None:
    # Successful attachment download records saved path and marker.
    ok_dir = tmp_path / "ok"
    ok_dir.mkdir()
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    handled: list[dict] = []

    async def capture_handle(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_handle  # type: ignore[method-assign]
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.discord.runtime.get_media_dir", lambda _name: ok_dir)
        await channel._handle_discord_message(
            _make_message(attachments=[_FakeAttachment(12, "photo.png")], content="see file")
        )
    assert len(handled) == 1
    assert handled[0]["media"] == [str(ok_dir / "12_photo.png")]
    assert "[attachment:" in handled[0]["content"]

    # Failed attachment download emits failure marker with empty media list.
    fail_dir = tmp_path / "fail"
    fail_dir.mkdir()
    handled.clear()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.discord.runtime.get_media_dir", lambda _name: fail_dir)
        await channel._handle_discord_message(
            _make_message(attachments=[_FakeAttachment(12, "photo.png", fail=True)], content="")
        )
    assert len(handled) == 1
    assert handled[0]["media"] == []
    assert handled[0]["content"] == "[attachment: photo.png - download failed]"


@pytest.mark.asyncio
async def test_send_channel_resolution_and_thread_cache_lifecycle() -> None:
    # Sending before client is ready raises and leaves typing tasks empty.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    with pytest.raises(RuntimeError, match="client is not ready"):
        await channel.send(OutboundMessage(channel="discord", chat_id="123", content="hello"))
    assert channel._typing_tasks == {}

    # Unresolvable channel propagates fetch error.
    owner = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    client = DiscordBotClient(owner, intents=discord.Intents.none())
    fetch_calls: list[int] = []

    async def failing_fetch(channel_id: int):
        fetch_calls.append(channel_id)
        raise RuntimeError("not found")

    client.fetch_channel = failing_fetch  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="not found"):
        await client.send_outbound(
            OutboundMessage(channel="discord", chat_id="123", content="hello")
        )
    assert client.get_channel(123) is None
    assert fetch_calls == [123]

    # Uncached channel is fetched and delivered to.
    owner = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    client = DiscordBotClient(owner, intents=discord.Intents.none())
    target = _FakeChannel(channel_id=123)

    async def resolve_fetch(channel_id: int):
        return target if channel_id == 123 else None

    client.fetch_channel = resolve_fetch  # type: ignore[method-assign]
    await client.send_outbound(OutboundMessage(channel="discord", chat_id="123", content="hello"))
    assert target.sent_payloads == [{"content": "hello"}]

    # Seen thread channel in _known_channels is used when get_channel/fetch_channel cannot resolve it.
    owner = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    client = DiscordBotClient(owner, intents=discord.Intents.none())
    thread = _FakeChannel(channel_id=777, parent_id=456)
    owner._known_channels["777"] = thread
    client.get_channel = lambda channel_id: None  # type: ignore[method-assign]
    client.fetch_channel = failing_fetch  # type: ignore[method-assign]
    await client.send_outbound(OutboundMessage(channel="discord", chat_id="777", content="hello"))
    assert thread.sent_payloads == [{"content": "hello"}]

    # Thread deletion and archiving evict cached entries from _known_channels.
    owner._remember_channel(thread)
    await client.on_thread_delete(thread)
    assert "777" not in owner._known_channels

    owner._remember_channel(thread)
    archived_thread = SimpleNamespace(id=777, parent_id=456, archived=True)
    await client.on_thread_update(thread, archived_thread)
    assert "777" not in owner._known_channels


def test_config_defaults_and_proxy_validation() -> None:
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    assert channel.supports_streaming is True

    config = DiscordConfig(enabled=True, token="token", allow_from=["*"])
    assert config.reply_to_message is False
    assert config.model_dump(by_alias=True)["replyToMessage"] is False
    assert config.use_proxy is False

    proxy_config = DiscordConfig.model_validate({
        "enabled": True,
        "token": "token",
        "allowFrom": ["*"],
        "useProxy": True,
    })
    assert proxy_config.use_proxy is True
    assert proxy_config.model_dump(by_alias=True)["useProxy"] is True

    with pytest.raises(ValueError, match="Advanced"):
        DiscordChannel(
            DiscordConfig(enabled=True, token="token", use_proxy=True),
            MessageBus(),
            network=NetworkConfig(),
        )


@pytest.mark.asyncio
async def test_send_delta_streaming_reply_merge_and_splitting(monkeypatch) -> None:
    def _make_streaming_owner(*, reply_to_message: bool = False):
        owner = DiscordChannel(
            DiscordConfig(enabled=True, allow_from=["*"], reply_to_message=reply_to_message),
            MessageBus(),
        )
        client = _FakeDiscordClient(owner, intents=None)
        owner._client = client
        owner._running = True
        target = _FakeChannel(channel_id=123)
        client.channels[123] = target
        return owner, target

    # Delta streaming edits initial message in place and clears buffer on stream_end.
    owner, target = _make_streaming_owner()
    with monkeypatch.context() as mp:
        times = iter([1.0, 3.0, 5.0])
        mp.setattr("nanobot.channels.discord.runtime.time.monotonic", lambda: next(times, 5.0))
        await owner.send_delta("123", "hel", stream_id="s1")
        await owner.send_delta("123", "lo", stream_id="s1")
        await owner.send_delta("123", "", stream_id="s1", stream_end=True)
    assert target.sent_payloads[0] == {"content": "hel"}
    assert target.sent_messages[0].edits == [{"content": "hello"}, {"content": "hello"}]
    assert owner._stream_bufs == {}

    # reply_to_message attaches non-pinging reference on initial streamed message.
    owner, target = _make_streaming_owner(reply_to_message=True)
    await owner.send_delta("123", "hello", {"message_id": "789"}, stream_id="s1")
    reference = target.sent_payloads[0]["reference"]
    assert reference.message_id == 789
    assert reference.to_dict()["fail_if_not_exists"] is False
    assert target.sent_payloads[0]["allowed_mentions"].replied_user is False

    # merge_next keeps a single streamed message across boundary.
    owner, target = _make_streaming_owner()
    with monkeypatch.context() as mp:
        times = iter([1.0, 3.0, 5.0])
        mp.setattr("nanobot.channels.discord.runtime.time.monotonic", lambda: next(times, 5.0))
        await owner.send_delta(
            "123", "first-", stream_id="s1", stream_end=True, merge_next=True
        )
        await owner.send_delta("123", "second", stream_id="s1")
        await owner.send_delta("123", "", stream_id="s1", stream_end=True)
    assert target.sent_payloads == [{"content": "first-"}]
    assert target.sent_messages[0].edits == [
        {"content": "first-second"},
        {"content": "first-second"},
    ]
    assert owner._stream_bufs == {}

    # Oversized streamed reply splits cleanly on stream_end.
    owner, target = _make_streaming_owner()
    prefix = "a" * (MAX_MESSAGE_LEN - 100)
    suffix = "b" * 150
    chunks = DiscordBotClient._build_chunks(prefix + suffix, [], False)
    assert len(chunks) == 2
    with monkeypatch.context() as mp:
        times = iter([1.0, 3.0])
        mp.setattr("nanobot.channels.discord.runtime.time.monotonic", lambda: next(times, 3.0))
        await owner.send_delta("123", prefix, stream_id="s1")
        await owner.send_delta("123", suffix, stream_id="s1")
        await owner.send_delta("123", "", stream_id="s1", stream_end=True)
    assert target.sent_payloads == [{"content": prefix}, {"content": chunks[1]}]
    assert target.sent_messages[0].edits == [{"content": chunks[0]}, {"content": chunks[0]}]
    assert owner._stream_bufs == {}


@pytest.mark.asyncio
async def test_native_menu_sync_payload_localizes_descriptions_but_keeps_command_syntax() -> None:
    channel = DiscordChannel(DiscordConfig(), MessageBus())
    client = DiscordBotClient(channel, intents=discord.Intents.none())
    await client.setup_hook()
    tree = client.tree
    locales = {"zh-CN", "zh-TW", "fr", "es-ES", "es-419", "pt-BR", "vi", "ja", "ko", "id", "ru"}
    for cmd in tree.get_commands():
        payload = await cmd.get_translated_payload(tree, tree.translator)
        key = f"palette.{cmd.name}.description"
        assert payload["description"] == command_text(key, "en")
        translations = payload["description_localizations"]
        assert {tag: translations[tag] for tag in locales} == {
            tag: command_text(key, tag) for tag in locales
        }
        assert "de" not in translations  # Discord uses the base description.
        assert payload["name_localizations"] == {}
        options = payload["options"]
        if cmd.name in {"model", "trigger"}:
            (option,) = options
            assert option["name"] == ("preset" if cmd.name == "model" else "name")
            assert not option.get("name_localizations")
            key = (
                "native.presetDescription"
                if cmd.name == "model"
                else "native.triggerNameDescription"
            )
            assert option["description_localizations"]["ja"] == command_text(key, "ja")
        else:
            assert options == []


@pytest.mark.asyncio
async def test_slash_new_authorization_and_thread_routing() -> None:
    # Allowlisted user forwards /new with localized ephemeral ack and metadata.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["123"]), MessageBus())
    handled: list[dict] = []

    async def capture_handle(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_handle  # type: ignore[method-assign]
    client = DiscordBotClient(channel, intents=discord.Intents.none())
    interaction = _make_interaction(
        user_id=123, channel_id=456, interaction_id=321, locale=discord.Locale.taiwan_chinese
    )
    new_cmd = client.tree.get_command("new")
    assert new_cmd is not None
    await new_cmd.callback(interaction)
    assert interaction.response.messages == [{"content": "正在處理 /new…", "ephemeral": True}]
    assert len(handled) == 1
    assert handled[0]["content"] == "/new"
    assert handled[0]["metadata"]["locale"] == "zh-TW"
    assert handled[0]["sender_id"] == "123"
    assert handled[0]["chat_id"] == "456"
    assert handled[0]["metadata"]["interaction_id"] == "321"
    assert handled[0]["metadata"]["is_slash_command"] is True

    # Thread under an allowed parent channel forwards and caches the thread.
    channel = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"], allow_channels=["456"]),
        MessageBus(),
    )
    handled = []
    channel._handle_message = capture_handle  # type: ignore[method-assign]
    client = DiscordBotClient(channel, intents=discord.Intents.none())
    thread = _FakeChannel(channel_id=777, parent_id=456)
    interaction = _make_interaction(
        user_id=123, channel_id=777, channel=thread, guild_id=1, interaction_id=321
    )
    new_cmd = client.tree.get_command("new")
    assert new_cmd is not None
    await new_cmd.callback(interaction)
    assert interaction.response.messages == [{"content": "Processing /new...", "ephemeral": True}]
    assert len(handled) == 1
    assert handled[0]["chat_id"] == "777"
    assert handled[0]["metadata"]["context_chat_id"] == "456"
    assert handled[0]["metadata"]["thread_id"] == "777"
    assert handled[0]["session_key"] == "discord:456:thread:777"
    assert channel._known_channels["777"] is thread

    # Channel outside allow_channels is rejected with ephemeral error.
    channel = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"], allow_channels=["999"]),
        MessageBus(),
    )
    handled = []
    channel._handle_message = capture_handle  # type: ignore[method-assign]
    client = DiscordBotClient(channel, intents=discord.Intents.none())
    interaction = _make_interaction(
        user_id=123,
        channel_id=777,
        channel=_FakeChannel(channel_id=777, parent_id=456),
        guild_id=1,
    )
    new_cmd = client.tree.get_command("new")
    assert new_cmd is not None
    await new_cmd.callback(interaction)
    assert interaction.response.messages == [
        {"content": "This channel is not allowed for this bot.", "ephemeral": True}
    ]
    assert handled == []

    # Disallowed user gets localized denial message.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["999"]), MessageBus())
    handled = []
    channel._handle_message = capture_handle  # type: ignore[method-assign]
    client = DiscordBotClient(channel, intents=discord.Intents.none())
    interaction = _make_interaction(user_id=123, channel_id=456, locale=discord.Locale.japanese)
    new_cmd = client.tree.get_command("new")
    assert new_cmd is not None
    await new_cmd.callback(interaction)
    assert interaction.response.messages == [
        {"content": command_text("native.denied", "ja"), "ephemeral": True}
    ]
    assert handled == []


@pytest.mark.asyncio
async def test_slash_commands_and_help_forwarding() -> None:
    # Standard slash commands forward via _handle_message.
    for slash_name in ("stop", "cancel_goal", "restart", "status", "model"):
        channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
        handled: list[dict] = []

        async def capture_handle(**kwargs) -> None:
            handled.append(kwargs)

        channel._handle_message = capture_handle  # type: ignore[method-assign]
        client = DiscordBotClient(channel, intents=discord.Intents.none())
        interaction = _make_interaction()
        interaction.command.qualified_name = slash_name

        cmd = client.tree.get_command(slash_name)
        assert cmd is not None, slash_name
        await cmd.callback(interaction)

        assert interaction.response.messages == [
            {"content": f"Processing /{slash_name}...", "ephemeral": True}
        ], slash_name
        assert len(handled) == 1, slash_name
        assert handled[0]["content"] == f"/{slash_name}"
        assert handled[0]["metadata"]["is_slash_command"] is True

    # /model optional preset and /trigger required name forward arguments cleanly.
    for cmd_name, kwargs, expected_text in (
        ("model", {"preset": "fast"}, "/model fast"),
        ("trigger", {"name": "PR review"}, "/trigger PR review"),
    ):
        channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
        handled = []

        async def capture_arg(**call_kwargs) -> None:
            handled.append(call_kwargs)

        channel._handle_message = capture_arg  # type: ignore[method-assign]
        client = DiscordBotClient(channel, intents=discord.Intents.none())
        interaction = _make_interaction()
        interaction.command.qualified_name = cmd_name

        cmd = client.tree.get_command(cmd_name)
        assert cmd is not None
        await cmd.callback(interaction, **kwargs)

        assert interaction.response.messages == [
            {"content": f"Processing {expected_text}...", "ephemeral": True}
        ]
        assert len(handled) == 1
        assert handled[0]["content"] == expected_text
        assert handled[0]["metadata"]["is_slash_command"] is True

    # /help responds ephemerally in user locale without invoking _handle_message.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    handled = []

    async def capture_help(**call_kwargs) -> None:
        handled.append(call_kwargs)

    channel._handle_message = capture_help  # type: ignore[method-assign]
    client = DiscordBotClient(channel, intents=discord.Intents.none())
    interaction = _make_interaction(locale=discord.Locale.french)
    interaction.command.qualified_name = "help"
    help_cmd = client.tree.get_command("help")
    assert help_cmd is not None
    await help_cmd.callback(interaction)
    assert interaction.response.messages == [
        {"content": build_help_text(locale="fr"), "ephemeral": True}
    ]
    assert handled == []

    # /help respects allow_channels with localized denial.
    channel = DiscordChannel(
        DiscordConfig(enabled=True, allow_from=["*"], allow_channels=["999"]),
        MessageBus(),
    )
    client = DiscordBotClient(channel, intents=discord.Intents.none())
    interaction = _make_interaction(
        channel_id=777,
        channel=_FakeChannel(channel_id=777, parent_id=456),
        guild_id=1,
        locale=discord.Locale.spain_spanish,
    )
    interaction.command.qualified_name = "help"
    help_cmd = client.tree.get_command("help")
    assert help_cmd is not None
    await help_cmd.callback(interaction)
    assert interaction.response.messages == [
        {"content": command_text("native.channelDenied", "es"), "ephemeral": True}
    ]


@pytest.mark.asyncio
async def test_client_send_outbound_chunking_replies_and_attachments(tmp_path) -> None:
    def _make_bound_client(*, reply_to_message: bool = False):
        owner = DiscordChannel(
            DiscordConfig(enabled=True, allow_from=["*"], reply_to_message=reply_to_message),
            MessageBus(),
        )
        client = DiscordBotClient(owner, intents=discord.Intents.none())
        target = _FakeChannel(channel_id=123)
        client.get_channel = lambda channel_id: target if channel_id == 123 else None  # type: ignore[method-assign]
        return client, target

    # Long content is chunked after uploading media and attaching explicit reply_to.
    client, target = _make_bound_client()
    file_path = tmp_path / "demo.txt"
    file_path.write_text("hi")
    await client.send_outbound(
        OutboundMessage(
            channel="discord",
            chat_id="123",
            content="a" * 2100,
            reply_to="55",
            media=[str(file_path)],
        )
    )
    assert len(target.sent_payloads) == 3
    assert target.sent_payloads[0]["file_name"] == "demo.txt"
    assert target.sent_payloads[0]["reference"].message_id == 55
    assert target.sent_payloads[1]["content"] == "a" * 2000
    assert target.sent_payloads[2]["content"] == "a" * 100

    # reply_to_message replies to triggering message_id without pinging author.
    client, target = _make_bound_client(reply_to_message=True)
    await client.send_outbound(
        OutboundMessage(
            channel="discord",
            chat_id="123",
            content="hello",
            metadata={"message_id": "789"},
        )
    )
    reference = target.sent_payloads[0]["reference"]
    assert reference.message_id == 789
    assert reference.to_dict()["fail_if_not_exists"] is False
    assert target.sent_payloads[0]["allowed_mentions"].replied_user is False

    # Explicit reply_to takes precedence over reply_to_message metadata.
    client, target = _make_bound_client(reply_to_message=True)
    await client.send_outbound(
        OutboundMessage(
            channel="discord",
            chat_id="123",
            content="hello",
            reply_to="55",
            metadata={"message_id": "789"},
        )
    )
    reference = target.sent_payloads[0]["reference"]
    assert reference.message_id == 55
    assert reference.to_dict()["fail_if_not_exists"] is True

    # Reply attaches to first successful attachment when an earlier file is missing.
    client, target = _make_bound_client(reply_to_message=True)
    missing_file = tmp_path / "missing.txt"
    valid_file = tmp_path / "valid.txt"
    valid_file.write_text("hi")
    await client.send_outbound(
        OutboundMessage(
            channel="discord",
            chat_id="123",
            content="",
            media=[str(missing_file), str(valid_file)],
            metadata={"message_id": "789"},
        )
    )
    assert target.sent_payloads[0]["file_name"] == "valid.txt"
    assert target.sent_payloads[0]["reference"].message_id == 789

    # Failed attachment with no text reports fallback failure line.
    client, target = _make_bound_client()
    await client.send_outbound(
        OutboundMessage(
            channel="discord",
            chat_id="123",
            content="",
            media=[str(missing_file)],
        )
    )
    assert target.sent_payloads == [{"content": "[attachment: missing.txt - send failed]"}]


@pytest.mark.asyncio
async def test_typing_lifecycle_and_context_fallback() -> None:
    # Final messages stop typing while progress events keep typing active.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    client = _FakeDiscordClient(channel, intents=None)
    channel._client = client
    channel._running = True

    start = asyncio.Event()
    release = asyncio.Event()

    async def slow_typing() -> None:
        start.set()
        await release.wait()

    typing_channel = _FakeChannel(channel_id=123)
    typing_channel.typing_enter_hook = slow_typing
    await channel._start_typing(typing_channel)
    await asyncio.wait_for(start.wait(), timeout=1.0)
    await channel.send(OutboundMessage(channel="discord", chat_id="123", content="hello"))
    release.set()
    await asyncio.sleep(0)
    assert channel._typing_tasks == {}

    start = asyncio.Event()
    release = asyncio.Event()
    typing_channel = _FakeChannel(channel_id=123)
    typing_channel.typing_enter_hook = slow_typing
    await channel._start_typing(typing_channel)
    await asyncio.wait_for(start.wait(), timeout=1.0)
    await channel.send(
        OutboundMessage(
            channel="discord",
            chat_id="123",
            content="progress",
            event=ProgressEvent(content="progress"),
        )
    )
    assert "123" in channel._typing_tasks
    await channel.send(OutboundMessage(channel="discord", chat_id="123", content="final"))
    release.set()
    await asyncio.sleep(0)
    assert channel._typing_tasks == {}

    # Channels exposing only typing() context manager (without trigger_typing) work cleanly.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    channel._running = True
    entered = asyncio.Event()
    release = asyncio.Event()

    class _TypingCtx:
        async def __aenter__(self):
            entered.set()

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _NoTriggerChannel:
        def __init__(self, channel_id: int = 123) -> None:
            self.id = channel_id

        def typing(self):
            class _Ctx(_TypingCtx):
                async def __aenter__(self):
                    await super().__aenter__()
                    await release.wait()

            return _Ctx()

    await channel._start_typing(_NoTriggerChannel(channel_id=123))  # type: ignore[arg-type]
    await asyncio.wait_for(entered.wait(), timeout=1.0)
    assert "123" in channel._typing_tasks
    await channel._stop_typing("123")
    release.set()
    await asyncio.sleep(0)
    assert channel._typing_tasks == {}


@pytest.mark.asyncio
async def test_start_proxy_wiring_and_credentials(monkeypatch) -> None:
    # Opt-in passes proxy address to DiscordBotClient.
    with monkeypatch.context() as mp:
        _FakeDiscordClient.instances.clear()
        channel = DiscordChannel(
            DiscordConfig(enabled=True, token="token", allow_from=["*"], use_proxy=True),
            MessageBus(),
            network=NetworkConfig(proxy="http://127.0.0.1:7890"),
        )
        mp.setattr("nanobot.channels.discord.runtime.DiscordBotClient", _FakeDiscordClient)
        await channel.start()
        assert channel.is_running is False
        assert len(_FakeDiscordClient.instances) == 1
        assert _FakeDiscordClient.instances[0].proxy == "http://127.0.0.1:7890"
        assert _FakeDiscordClient.instances[0].proxy_auth is None

    # Without opt-in, shared proxy credentials are ignored.
    with monkeypatch.context() as mp:
        _FakeDiscordClient.instances.clear()
        channel = DiscordChannel(
            DiscordConfig(enabled=True, token="token", allow_from=["*"], use_proxy=False),
            MessageBus(),
            network=NetworkConfig(proxy="http://user:pass@127.0.0.1:7890"),
        )
        mp.setattr("nanobot.channels.discord.runtime.DiscordBotClient", _FakeDiscordClient)
        await channel.start()
        assert channel.is_running is False
        assert _FakeDiscordClient.instances[0].proxy is None
        assert _FakeDiscordClient.instances[0].proxy_auth is None

    # Shared URL credentials flow through aiohttp as Proxy-Authorization.
    aiohttp = pytest.importorskip("aiohttp")
    with monkeypatch.context() as mp:
        _FakeDiscordClient.instances.clear()
        network = NetworkConfig(proxy="http://user:p%40ss@127.0.0.1:7890")
        channel = DiscordChannel(
            DiscordConfig(enabled=True, token="token", allow_from=["*"], use_proxy=True),
            MessageBus(),
            network=network,
        )
        mp.setattr("nanobot.channels.discord.runtime.DiscordBotClient", _FakeDiscordClient)
        await channel.start()
        assert channel.is_running is False
        assert len(_FakeDiscordClient.instances) == 1
        client = _FakeDiscordClient.instances[0]
        assert client.proxy == network.proxy
        # aiohttp extracts URL credentials for the proxy connection, not the destination request.
        proxy_connection = AsyncMock(side_effect=RuntimeError("stop before opening proxy socket"))
        mp.setattr(aiohttp.TCPConnector, "_create_direct_connection", proxy_connection)
        async with aiohttp.ClientSession() as session:
            with pytest.raises(RuntimeError, match="stop before opening proxy socket"):
                await session.get(
                    "https://discord.com/api/v10/users/@me",
                    proxy=client.proxy,
                    proxy_auth=client.proxy_auth,
                )
        proxy_connection.assert_awaited_once()
        request = proxy_connection.await_args.args[0]
        assert request.url.host == "127.0.0.1"
        assert request.url.port == 7890
        auth = aiohttp.BasicAuth.decode(request.headers["Proxy-Authorization"])
        assert auth.login == "user"
        assert auth.password == "p@ss"


@pytest.mark.asyncio
async def test_send_success_and_error_propagation_cleans_typing() -> None:
    # Normal send forwards OutboundMessage to client.send_outbound.
    channel = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    client = _FakeDiscordClient(channel, intents=None)
    channel._client = client
    channel._running = True
    sent_messages: list[OutboundMessage] = []

    async def _capture_send_outbound(msg: OutboundMessage) -> None:
        sent_messages.append(msg)

    client.send_outbound = _capture_send_outbound  # type: ignore[method-assign]
    await channel.send(OutboundMessage(channel="discord", chat_id="123", content="hello world"))
    assert len(sent_messages) == 1
    assert sent_messages[0].content == "hello world"
    assert sent_messages[0].chat_id == "123"

    # Network and generic exceptions propagate unchanged.
    for exc_type, message in (
        (ConnectionError, "network unreachable"),
        (RuntimeError, "discord API failure"),
    ):
        async def _failing(msg: OutboundMessage, *, _exc=exc_type, _msg=message) -> None:
            raise _exc(_msg)

        client.send_outbound = _failing  # type: ignore[method-assign]
        with pytest.raises(exc_type, match=message):
            await channel.send(OutboundMessage(channel="discord", chat_id="123", content="hello"))

    # Typing is still stopped when send fails.
    start = asyncio.Event()
    release = asyncio.Event()

    async def slow_typing() -> None:
        start.set()
        await release.wait()

    typing_channel = _FakeChannel(channel_id=123)
    typing_channel.typing_enter_hook = slow_typing
    await channel._start_typing(typing_channel)
    await asyncio.wait_for(start.wait(), timeout=1.0)

    async def _timeout_send(msg: OutboundMessage) -> None:
        raise ConnectionError("timeout")

    client.send_outbound = _timeout_send  # type: ignore[method-assign]
    with pytest.raises(ConnectionError, match="timeout"):
        await channel.send(OutboundMessage(channel="discord", chat_id="123", content="hello"))
    release.set()
    await asyncio.sleep(0)
    assert channel._typing_tasks == {}


@pytest.mark.asyncio
async def test_compaction_notice_lifecycle_fallbacks_and_reset() -> None:
    # Outcome edits the start notice in place without re-resolving the channel (#5719).
    target = _FakeChannel(channel_id=123)
    owner, client = _client_with_channel(target)
    await client.send_outbound(_compaction_message("Compressing context…", "started"))

    async def reject_fetch(_channel_id: int):
        raise AssertionError("an existing notice should be edited without resolving its channel")

    client.fetch_channel = reject_fetch  # type: ignore[method-assign]
    await client.send_outbound(_compaction_message("Context compacted.", "succeeded"))
    assert [payload["content"] for payload in target.sent_payloads] == ["Compressing context…"]
    assert target.sent_messages[0].content == "Context compacted."
    assert owner._compaction_notices == {}

    # Automatic compaction (notify=False) is received silently.
    target = _FakeChannel(channel_id=123)
    _owner, client = _client_with_channel(target)
    await client.send_outbound(
        OutboundMessage(
            channel="discord",
            chat_id="123",
            content="Compressing context…",
            event=ContextCompactionEvent(compaction_id="c1", phase="started"),
        )
    )
    assert target.sent_payloads == []

    # Outcome without a start notice is sent directly.
    target = _FakeChannel(channel_id=123)
    owner, client = _client_with_channel(target)
    await client.send_outbound(_compaction_message("Unable to compact context.", "failed"))
    assert [payload["content"] for payload in target.sent_payloads] == [
        "Unable to compact context."
    ]

    # Edit failure falls back to sending a fresh notice and clears tracking.
    target = _FakeChannel(channel_id=123)
    owner, client = _client_with_channel(target)
    await client.send_outbound(_compaction_message("Compressing context…", "started"))

    async def refuse_edit(**_kwargs) -> None:
        raise RuntimeError("message deleted")

    target.sent_messages[0].edit = refuse_edit  # type: ignore[method-assign]
    await client.send_outbound(_compaction_message("Context compacted.", "succeeded"))
    assert [payload["content"] for payload in target.sent_payloads] == [
        "Compressing context…",
        "Context compacted.",
    ]
    assert owner._compaction_notices == {}

    # All concurrent in-flight compaction notices are retained until their outcomes arrive.
    owner = DiscordChannel(DiscordConfig(enabled=True, allow_from=["*"]), MessageBus())
    client = DiscordBotClient(owner, intents=discord.Intents.none())
    targets = {str(index): _FakeChannel(channel_id=index) for index in range(17)}
    client.get_channel = lambda channel_id: targets.get(str(channel_id))  # type: ignore[method-assign]
    for chat_id in targets:
        await client.send_outbound(
            _compaction_message("Compressing context…", "started", f"c-{chat_id}", chat_id)
        )
    assert len(owner._compaction_notices) == len(targets)
    for chat_id in targets:
        await client.send_outbound(
            _compaction_message("Context compacted.", "succeeded", f"c-{chat_id}", chat_id)
        )
    assert all(len(ch.sent_payloads) == 1 for ch in targets.values())
    assert all(ch.sent_messages[0].content == "Context compacted." for ch in targets.values())
    assert owner._compaction_notices == {}

    # Runtime reset discards in-flight compaction notices.
    target = _FakeChannel(channel_id=123)
    owner, client = _client_with_channel(target)
    await client.send_outbound(_compaction_message("Compressing context…", "started"))
    await owner._reset_runtime_state()
    assert owner._compaction_notices == {}
