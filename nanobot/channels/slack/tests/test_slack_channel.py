from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

try:
    import slack_sdk  # noqa: F401
except ImportError:
    pytest.skip("Slack dependencies not installed (slack-sdk)", allow_module_level=True)

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.channels.slack.runtime import (
    SLACK_MAX_MESSAGE_LEN,
    SlackChannel,
    SlackConfig,
    SlackDMConfig,
)
from nanobot.config.live_settings import SettingsStore
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import AgentDefaults


class _FakeAsyncWebClient:
    def __init__(self) -> None:
        self.chat_post_calls: list[dict[str, object | None]] = []
        self.file_upload_calls: list[dict[str, object | None]] = []
        self.reactions_add_calls: list[dict[str, object | None]] = []
        self.reactions_remove_calls: list[dict[str, object | None]] = []
        self.conversations_list_calls: list[dict[str, object | None]] = []
        self.conversations_replies_calls: list[dict[str, object | None]] = []
        self.users_list_calls: list[dict[str, object | None]] = []
        self.conversations_open_calls: list[dict[str, object | None]] = []
        self._conversations_pages: list[dict[str, object]] = []
        self._conversations_replies_response: dict[str, object] = {"messages": []}
        self._users_pages: list[dict[str, object]] = []
        self._open_dm_response: dict[str, object] = {"channel": {"id": "D_OPENED"}}

    async def chat_postMessage(  # noqa: N802 - mirrors Slack SDK method name
        self,
        *,
        channel: str,
        text: str,
        thread_ts: str | None = None,
        blocks: list[dict[str, object]] | None = None,
    ) -> None:
        call: dict[str, object | None] = {
            "channel": channel,
            "text": text,
            "thread_ts": thread_ts,
        }
        if blocks is not None:
            call["blocks"] = blocks
        self.chat_post_calls.append(call)

    async def files_upload_v2(
        self,
        *,
        channel: str,
        file: str,
        thread_ts: str | None = None,
    ) -> None:
        self.file_upload_calls.append(
            {
                "channel": channel,
                "file": file,
                "thread_ts": thread_ts,
            }
        )

    async def reactions_add(
        self,
        *,
        channel: str,
        name: str,
        timestamp: str,
    ) -> None:
        self.reactions_add_calls.append(
            {
                "channel": channel,
                "name": name,
                "timestamp": timestamp,
            }
        )

    async def reactions_remove(
        self,
        *,
        channel: str,
        name: str,
        timestamp: str,
    ) -> None:
        self.reactions_remove_calls.append(
            {
                "channel": channel,
                "name": name,
                "timestamp": timestamp,
            }
        )

    async def conversations_list(self, **kwargs):
        self.conversations_list_calls.append(kwargs)
        if self._conversations_pages:
            return self._conversations_pages.pop(0)
        return {"channels": [], "response_metadata": {"next_cursor": ""}}

    async def conversations_replies(self, **kwargs):
        self.conversations_replies_calls.append(kwargs)
        return self._conversations_replies_response

    async def users_list(self, **kwargs):
        self.users_list_calls.append(kwargs)
        if self._users_pages:
            return self._users_pages.pop(0)
        return {"members": [], "response_metadata": {"next_cursor": ""}}

    async def conversations_open(self, **kwargs):
        self.conversations_open_calls.append(kwargs)
        return self._open_dm_response


def _channel_mention_request(envelope_id: str, ts: str) -> SimpleNamespace:
    return SimpleNamespace(
        type="events_api",
        envelope_id=envelope_id,
        payload={
            "event": {
                "type": "app_mention",
                "user": "U1",
                "channel": "C123",
                "text": "<@UBOT> hello",
                "ts": ts,
            }
        },
    )


def _patch_download_transport(
    monkeypatch: pytest.MonkeyPatch,
    handler: Callable[[httpx.Request], httpx.Response],
) -> None:
    monkeypatch.setattr(
        "nanobot.channels.slack.runtime.PinnedDNSAsyncTransport",
        lambda: httpx.MockTransport(handler),
    )
    monkeypatch.setattr("nanobot.channels.slack.runtime.httpx_env_proxy_mounts", lambda: {})


def _patch_download_validation(
    monkeypatch: pytest.MonkeyPatch,
    validated: list[str],
) -> None:
    def validate(url: str) -> tuple[bool, str]:
        validated.append(url)
        if "169.254.169.254" in url:
            return False, "blocked metadata address"
        return True, ""

    monkeypatch.setattr("nanobot.channels.slack.runtime.validate_url_target", validate)


@pytest.mark.asyncio
async def test_send_threading_and_tool_events() -> None:
    # Channel message, DM root message, and DM thread message threading rules
    thread_cases = [
        (
            "channel-thread",
            "C123",
            {"slack": {"thread_ts": "1700000000.000100", "channel_type": "channel"}},
            "1700000000.000100",
        ),
        (
            "dm-root",
            "D123",
            {"slack": {"thread_ts": None, "channel_type": "im"}},
            None,
        ),
        (
            "dm-thread",
            "D123",
            {
                "slack": {
                    "thread_ts": "1700000000.000100",
                    "channel_type": "im",
                    "event": {"channel": "D123"},
                }
            },
            "1700000000.000100",
        ),
    ]
    for label, chat_id, metadata, expected_thread_ts in thread_cases:
        channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
        fake_web = _FakeAsyncWebClient()
        channel._web_client = fake_web

        await channel.send(
            OutboundMessage(
                channel="slack",
                chat_id=chat_id,
                content="hello",
                media=["/tmp/demo.txt"],
                metadata=metadata,
            )
        )

        assert len(fake_web.chat_post_calls) == 1, label
        assert fake_web.chat_post_calls[0]["text"] == "hello", label
        assert fake_web.chat_post_calls[0]["thread_ts"] == expected_thread_ts, label
        assert len(fake_web.file_upload_calls) == 1, label
        assert fake_web.file_upload_calls[0]["thread_ts"] == expected_thread_ts, label

    # Structured tool start event sends truncated text in thread without mutating original event
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    channel._web_client = fake_web
    channel.bind_settings(SettingsStore.from_defaults(AgentDefaults(tool_hint_max_length=20)))
    msg = outbound_message_for_event(
        channel="slack",
        chat_id="C123",
        event=ProgressEvent(
            tool_hint=True,
            tool_events=[
                {
                    "phase": "start",
                    "call_id": "call-1",
                    "name": "web_search",
                    "arguments": {"query": "abcdefghijklmnopqrstuvwxyz"},
                }
            ],
        ),
        metadata={"slack": {"thread_ts": "1700000000.000100", "channel_type": "channel"}},
    )

    await ChannelManager._send_once(channel, channel.prepare_tool_events(msg))

    assert fake_web.chat_post_calls == [
        {
            "channel": "C123",
            "text": 'search "abcdefghijklmnopqrs…"',
            "thread_ts": "1700000000.000100",
        }
    ]
    assert msg.content == ""
    assert msg.event.content == ""


@pytest.mark.asyncio
async def test_send_chunking_and_buttons() -> None:
    # Splits long messages to SLACK_MAX_MESSAGE_LEN
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    channel._web_client = fake_web

    await channel.send(
        OutboundMessage(
            channel="slack",
            chat_id="C123",
            content="x" * (SLACK_MAX_MESSAGE_LEN + 10),
        )
    )

    assert len(fake_web.chat_post_calls) == 2
    assert all(len(str(call["text"])) <= SLACK_MAX_MESSAGE_LEN for call in fake_web.chat_post_calls)

    # Renders action buttons on the last message chunk
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    channel._web_client = fake_web

    await channel.send(
        OutboundMessage(
            channel="slack",
            chat_id="C123",
            content="Choose one",
            buttons=[["Yes", "No"]],
        )
    )

    assert len(fake_web.chat_post_calls) == 1
    blocks = fake_web.chat_post_calls[0]["blocks"]
    assert isinstance(blocks, list)
    assert blocks[-1] == {
        "type": "actions",
        "elements": [
            {
                "type": "button",
                "text": {"type": "plain_text", "text": "Yes"},
                "value": "Yes",
                "action_id": "btn_Yes",
            },
            {
                "type": "button",
                "text": {"type": "plain_text", "text": "No"},
                "value": "No",
                "action_id": "btn_No",
            },
        ],
    }

    # Keeps text beyond single section limit across multiple section blocks with trailing buttons
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    channel._web_client = fake_web
    lines = [f"line {i:04d} " + "x" * 40 for i in range(200)]

    await channel.send(
        OutboundMessage(
            channel="slack",
            chat_id="C123",
            content="\n".join(lines),
            buttons=[["Yes", "No"]],
        )
    )

    assert len(fake_web.chat_post_calls) == 1
    blocks = fake_web.chat_post_calls[0]["blocks"]
    assert isinstance(blocks, list)
    sections = [block for block in blocks if block["type"] == "section"]
    assert len(sections) > 1
    assert all(len(section["text"]["text"]) <= 3000 for section in sections)
    rendered = "\n".join(section["text"]["text"] for section in sections)
    assert rendered == "\n".join(lines)
    assert blocks[-1]["type"] == "actions"


@pytest.mark.asyncio
async def test_send_target_resolution_reactions_and_cross_channel_behavior() -> None:
    # Final response updates reaction on origin message
    channel = SlackChannel(SlackConfig(enabled=True, react_emoji="eyes"), MessageBus())
    fake_web = _FakeAsyncWebClient()
    channel._web_client = fake_web

    await channel.send(
        OutboundMessage(
            channel="slack",
            chat_id="C123",
            content="done",
            metadata={
                "slack": {"event": {"ts": "1700000000.000100"}, "channel_type": "channel"},
            },
        )
    )

    assert fake_web.reactions_remove_calls == [
        {"channel": "C123", "name": "eyes", "timestamp": "1700000000.000100"}
    ]
    assert fake_web.reactions_add_calls == [
        {"channel": "C123", "name": "white_check_mark", "timestamp": "1700000000.000100"}
    ]

    # Resolves #channel_name to channel ID
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    fake_web._conversations_pages = [
        {
            "channels": [{"id": "C999", "name": "channel_x"}],
            "response_metadata": {"next_cursor": ""},
        }
    ]
    channel._web_client = fake_web

    await channel.send(OutboundMessage(channel="slack", chat_id="#channel_x", content="hello"))

    assert fake_web.chat_post_calls == [{"channel": "C999", "text": "hello", "thread_ts": None}]
    assert len(fake_web.conversations_list_calls) == 1

    # A username wins over another member's display name, including on cached sends.
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    fake_web._users_pages = [
        {
            "members": [
                {"id": "U123", "name": "alice_team", "profile": {"display_name": "Alice"}},
                {"id": "U234", "name": "alice", "profile": {"display_name": "Alice Smith"}},
            ],
            "response_metadata": {"next_cursor": ""},
        }
    ]
    fake_web._open_dm_response = {"channel": {"id": "D234"}}
    channel._web_client = fake_web

    for target in ("@alice", "@Alice"):
        await channel.send(OutboundMessage(channel="slack", chat_id=target, content="hello"))

    assert fake_web.conversations_open_calls == [{"users": "U234"}]
    assert len(fake_web.users_list_calls) == 1
    assert fake_web.chat_post_calls == [{"channel": "D234", "text": "hello", "thread_ts": None}] * 2

    # Cross-channel send updates reaction on origin channel
    channel = SlackChannel(SlackConfig(enabled=True, react_emoji="eyes"), MessageBus())
    fake_web = _FakeAsyncWebClient()
    fake_web._conversations_pages = [
        {
            "channels": [{"id": "C999", "name": "channel_x"}],
            "response_metadata": {"next_cursor": ""},
        }
    ]
    channel._web_client = fake_web

    await channel.send(
        OutboundMessage(
            channel="slack",
            chat_id="channel_x",
            content="done",
            metadata={
                "slack": {
                    "event": {"ts": "1700000000.000100", "channel": "D_ORIGIN"},
                    "channel_type": "im",
                },
            },
        )
    )

    assert fake_web.chat_post_calls == [{"channel": "C999", "text": "done", "thread_ts": None}]
    assert fake_web.reactions_remove_calls == [
        {"channel": "D_ORIGIN", "name": "eyes", "timestamp": "1700000000.000100"}
    ]
    assert fake_web.reactions_add_calls == [
        {"channel": "D_ORIGIN", "name": "white_check_mark", "timestamp": "1700000000.000100"}
    ]

    # Cross-channel send does not reuse origin thread_ts
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    fake_web._conversations_pages = [
        {
            "channels": [{"id": "C999", "name": "channel_x"}],
            "response_metadata": {"next_cursor": ""},
        }
    ]
    channel._web_client = fake_web

    await channel.send(
        OutboundMessage(
            channel="slack",
            chat_id="channel_x",
            content="done",
            metadata={
                "slack": {
                    "event": {"ts": "1700000000.000100", "channel": "C_ORIGIN"},
                    "thread_ts": "1700000000.000200",
                    "channel_type": "channel",
                },
            },
        )
    )

    assert fake_web.chat_post_calls == [{"channel": "C999", "text": "done", "thread_ts": None}]

    # Unresolvable named target raises ValueError
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    channel._web_client = _FakeAsyncWebClient()

    with pytest.raises(ValueError, match="was not found"):
        await channel.send(
            OutboundMessage(channel="slack", chat_id="#missing-channel", content="hello")
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("username_first", [False, True])
async def test_send_target_resolution_prefers_username_across_pages(username_first: bool) -> None:
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    channel._web_client = fake_web
    username = [{"id": "U234", "name": "alice"}]
    aliases = [
        {"id": "U123", "profile": {"display_name": "Alice"}},
        {"id": "U345", "profile": {"real_name": "Alice"}},
    ]
    first, second = (username, aliases) if username_first else (aliases, username)
    fake_web._users_pages = [
        {"members": first, "response_metadata": {"next_cursor": "next"}},
        {"members": second},
    ]

    await channel.send(OutboundMessage(channel="slack", chat_id="@Alice", content="hello"))

    assert [call["cursor"] for call in fake_web.users_list_calls] == [None, "next"]
    assert fake_web.conversations_open_calls == [{"users": "U234"}]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "first, second",
    [
        ({"profile": {"display_name": "Alice"}}, {"profile": {"real_name_normalized": "alice"}}),
        ({"name": "Alice"}, {"name": "alice"}),
    ],
)
async def test_send_target_resolution_rejects_ambiguous_users(first: dict, second: dict) -> None:
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    fake_web = _FakeAsyncWebClient()
    channel._web_client = fake_web
    fake_web._users_pages = [
        {"members": [{"id": "U123", **first}], "response_metadata": {"next_cursor": "next"}},
        {"members": [{"id": "U234", **second}]},
    ]
    msg = OutboundMessage(channel="slack", chat_id="@alice", content="hello")

    with pytest.raises(ValueError, match="ambiguous"):
        await channel.send(msg)
    assert fake_web.conversations_open_calls == []
    assert fake_web.chat_post_calls == []

    # Retry after the ambiguity clears. Repeated records for one user are not ambiguous.
    member = {"id": "U345", "profile": {"display_name_normalized": "alice"}}
    fake_web._users_pages = [{"members": [member, member]}]
    await channel.send(msg)
    assert fake_web.conversations_open_calls == [{"users": "U345"}]
    assert len(fake_web.chat_post_calls) == 1


@pytest.mark.asyncio
async def test_with_thread_context_fetches_channel_and_dm_threads() -> None:
    # Channel thread context fetches root once and formats speakers
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    channel._bot_user_id = "UBOT"
    fake_web = _FakeAsyncWebClient()
    fake_web._conversations_replies_response = {
        "messages": [
            {"ts": "111.000", "user": "UROOT", "text": "drink water"},
            {"ts": "112.000", "user": "U2", "text": "good idea"},
            {"ts": "112.500", "user": "UBOT", "text": "I'll remind you."},
            {"ts": "113.000", "user": "U3", "text": "<@UBOT> what did you see?"},
        ]
    }
    channel._web_client = fake_web

    content = await channel._with_thread_context(
        "what did you see?",
        chat_id="C123",
        thread_ts="111.000",
        raw_thread_ts="111.000",
        current_ts="113.000",
    )

    assert fake_web.conversations_replies_calls == [
        {"channel": "C123", "ts": "111.000", "limit": 20}
    ]
    assert "Slack thread context before this mention:" in content
    assert "- <@UROOT>: drink water" in content
    assert "- <@U2>: good idea" in content
    assert "- bot: I'll remind you." in content
    assert "U3" not in content
    assert content.endswith("Current message:\nwhat did you see?")

    second = await channel._with_thread_context(
        "again",
        chat_id="C123",
        thread_ts="111.000",
        raw_thread_ts="111.000",
        current_ts="114.000",
    )
    assert second == "again"
    assert len(fake_web.conversations_replies_calls) == 1

    # DM thread context fetches replies in DM thread
    dm_channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    dm_channel._bot_user_id = "UBOT"
    dm_web = _FakeAsyncWebClient()
    dm_web._conversations_replies_response = {
        "messages": [
            {"ts": "211.000", "user": "UA", "text": "here is the file"},
            {"ts": "212.000", "user": "UA", "text": "please read it"},
        ]
    }
    dm_channel._web_client = dm_web

    dm_content = await dm_channel._with_thread_context(
        "what did you see?",
        chat_id="D123",
        thread_ts="211.000",
        raw_thread_ts="211.000",
        current_ts="213.000",
    )

    assert dm_web.conversations_replies_calls == [
        {"channel": "D123", "ts": "211.000", "limit": 20}
    ]
    assert "Slack thread context before this mention:" in dm_content
    assert "- <@UA>: here is the file" in dm_content


@pytest.mark.asyncio
async def test_dm_socket_events_session_and_threading() -> None:
    # DM root message has no thread_ts and no thread session
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    channel._bot_user_id = "UBOT"
    channel._web_client = _FakeAsyncWebClient()
    channel._handle_message = AsyncMock()  # type: ignore[method-assign]
    client = SimpleNamespace(send_socket_mode_response=AsyncMock())
    root_req = SimpleNamespace(
        type="events_api",
        envelope_id="env-dm-root",
        payload={
            "event": {
                "type": "message",
                "user": "U1",
                "channel": "D123",
                "channel_type": "im",
                "text": "hello",
                "ts": "1700000000.000100",
            }
        },
    )

    await channel._on_socket_request(client, root_req)

    channel._handle_message.assert_awaited_once()
    kwargs = channel._handle_message.await_args.kwargs
    assert kwargs["session_key"] is None
    assert kwargs["metadata"]["slack"]["thread_ts"] is None

    # DM thread message keeps thread_ts and threaded session
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    channel._bot_user_id = "UBOT"
    channel._web_client = _FakeAsyncWebClient()
    channel._handle_message = AsyncMock()  # type: ignore[method-assign]
    channel._with_thread_context = AsyncMock(return_value="hello")  # type: ignore[method-assign]
    client = SimpleNamespace(send_socket_mode_response=AsyncMock())
    thread_req = SimpleNamespace(
        type="events_api",
        envelope_id="env-dm-thread",
        payload={
            "event": {
                "type": "message",
                "user": "U1",
                "channel": "D123",
                "channel_type": "im",
                "text": "hello",
                "ts": "1700000000.000200",
                "thread_ts": "1700000000.000100",
            }
        },
    )

    await channel._on_socket_request(client, thread_req)

    channel._handle_message.assert_awaited_once()
    kwargs = channel._handle_message.await_args.kwargs
    assert kwargs["session_key"] == "slack:D123:1700000000.000100"
    assert kwargs["metadata"]["slack"]["thread_ts"] == "1700000000.000100"


@pytest.mark.asyncio
async def test_dm_allowlist_denies_unapproved_sender_and_sends_pairing_reply() -> None:
    bus = MessageBus()
    published: list[object] = []
    original_publish = bus.publish_inbound

    async def record_publish(msg):
        published.append(msg)
        await original_publish(msg)

    bus.publish_inbound = record_publish  # type: ignore[method-assign]

    channel = SlackChannel(
        SlackConfig(
            enabled=True,
            dm=SlackDMConfig(enabled=True, policy="allowlist", allow_from=["U_OK"]),
        ),
        bus,
    )
    channel._bot_user_id = "UBOT"
    fake_web = _FakeAsyncWebClient()
    channel._web_client = fake_web
    client = SimpleNamespace(send_socket_mode_response=AsyncMock())
    req = SimpleNamespace(
        type="events_api",
        envelope_id="env-dm-denied",
        payload={
            "event": {
                "type": "message",
                "user": "U_UNAPPROVED",
                "channel": "D999",
                "channel_type": "im",
                "text": "secret command",
                "ts": "1700000000.000300",
            }
        },
    )

    await channel._on_socket_request(client, req)

    assert published == []
    assert len(fake_web.chat_post_calls) == 1
    assert fake_web.chat_post_calls[0]["channel"] == "D999"
    sent_text = str(fake_web.chat_post_calls[0]["text"] or "")
    assert "pairing" in sent_text.lower() or "pair" in sent_text.lower()


@pytest.mark.asyncio
async def test_channel_socket_events_session_and_threading() -> None:
    # Channel root message uses thread-scoped session and separate roots do not share one session
    channel = SlackChannel(SlackConfig(enabled=True), MessageBus())
    channel._bot_user_id = "UBOT"
    channel._web_client = _FakeAsyncWebClient()
    channel._handle_message = AsyncMock()  # type: ignore[method-assign]
    client = SimpleNamespace(send_socket_mode_response=AsyncMock())

    first = _channel_mention_request("env-c1", "1700000000.000100")
    second = _channel_mention_request("env-c2", "1700000000.000200")

    await channel._on_socket_request(client, first)
    first_kwargs = channel._handle_message.await_args.kwargs
    assert first_kwargs["session_key"] == "slack:C123:1700000000.000100"
    assert first_kwargs["metadata"]["slack"]["thread_ts"] == "1700000000.000100"

    await channel._on_socket_request(client, second)
    session_keys = [call.kwargs["session_key"] for call in channel._handle_message.await_args_list]
    assert session_keys == [
        "slack:C123:1700000000.000100",
        "slack:C123:1700000000.000200",
    ]

    # Channel root message without reply_in_thread uses channel session
    no_thread_channel = SlackChannel(SlackConfig(enabled=True, reply_in_thread=False), MessageBus())
    no_thread_channel._bot_user_id = "UBOT"
    no_thread_channel._web_client = _FakeAsyncWebClient()
    no_thread_channel._handle_message = AsyncMock()  # type: ignore[method-assign]
    client = SimpleNamespace(send_socket_mode_response=AsyncMock())

    await no_thread_channel._on_socket_request(
        client, _channel_mention_request("env-c3", "1700000000.000300")
    )

    no_thread_channel._handle_message.assert_awaited_once()
    kwargs = no_thread_channel._handle_message.await_args.kwargs
    assert kwargs["session_key"] is None
    assert kwargs["metadata"]["slack"]["thread_ts"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("policy", ["open", "mention"])
async def test_first_reply_after_channel_root(policy) -> None:
    channel = SlackChannel(SlackConfig(enabled=True, group_policy=policy), MessageBus())
    channel._bot_user_id = "UBOT"
    web = _FakeAsyncWebClient()
    web._conversations_replies_response = {"messages": [
        {"ts": "111.000", "user": "U1", "text": "hello"},
        {"ts": "111.500", "user": "U2", "text": "one more detail"},
    ]}
    channel._web_client = web
    channel._handle_message = AsyncMock()  # type: ignore[method-assign]
    client = SimpleNamespace(send_socket_mode_response=AsyncMock())
    root = _channel_mention_request("root", "111.000")
    reply = _channel_mention_request("reply", "112.000")
    reply.payload["event"].update(thread_ts="111.000", text="<@UBOT> follow up")
    if policy == "open":
        root.payload["event"].update(type="message", text="hello")
        reply.payload["event"].update(type="message", text="follow up")
    await channel._on_socket_request(client, root)
    await channel._on_socket_request(client, reply)

    first, second = channel._handle_message.await_args_list
    assert first.kwargs["session_key"] == second.kwargs["session_key"] == "slack:C123:111.000"
    if policy == "open":
        assert second.kwargs["content"] == "follow up"
        assert not web.conversations_replies_calls
    else:
        # Other participants can have spoken without mentioning the bot.
        assert "- <@U2>: one more detail" in second.kwargs["content"]


@pytest.mark.asyncio
async def test_socket_events_slash_command_and_file_share() -> None:
    # Slash command skips thread context
    channel = SlackChannel(SlackConfig(enabled=True, allow_from=[]), MessageBus())
    channel._bot_user_id = "UBOT"
    channel._with_thread_context = AsyncMock(return_value="wrapped")  # type: ignore[method-assign]
    channel._handle_message = AsyncMock()  # type: ignore[method-assign]
    client = SimpleNamespace(send_socket_mode_response=AsyncMock())
    slash_req = SimpleNamespace(
        type="events_api",
        envelope_id="env-1",
        payload={
            "event": {
                "type": "app_mention",
                "user": "U1",
                "channel": "C123",
                "text": "<@UBOT> /restart",
                "thread_ts": "111.000",
                "ts": "112.000",
            }
        },
    )

    await channel._on_socket_request(client, slash_req)

    channel._with_thread_context.assert_not_awaited()
    channel._handle_message.assert_awaited_once()
    assert channel._handle_message.await_args.kwargs["content"] == "/restart"

    # File share downloads media and forwards it to agent
    file_channel = SlackChannel(SlackConfig(enabled=True, bot_token="xoxb-test"), MessageBus())
    file_channel._bot_user_id = "UBOT"
    file_channel._web_client = _FakeAsyncWebClient()
    file_channel._handle_message = AsyncMock()  # type: ignore[method-assign]
    file_channel._download_slack_file = AsyncMock(  # type: ignore[method-assign]
        return_value=("/tmp/report.pdf", "[file: report.pdf]")
    )
    client = SimpleNamespace(send_socket_mode_response=AsyncMock())
    file_req = SimpleNamespace(
        type="events_api",
        envelope_id="env-file",
        payload={
            "event": {
                "type": "message",
                "subtype": "file_share",
                "user": "U1",
                "channel": "D123",
                "channel_type": "im",
                "text": "please read this",
                "ts": "1700000000.000100",
                "files": [
                    {
                        "id": "F123",
                        "name": "report.pdf",
                        "mimetype": "application/pdf",
                        "url_private_download": "https://files.slack.com/report.pdf",
                    }
                ],
            }
        },
    )

    await file_channel._on_socket_request(client, file_req)

    file_channel._download_slack_file.assert_awaited_once()
    file_channel._handle_message.assert_awaited_once()
    kwargs = file_channel._handle_message.await_args.kwargs
    assert kwargs["content"] == "please read this\n[file: report.pdf]"
    assert kwargs["media"] == ["/tmp/report.pdf"]


def test_download_helpers_html_detection_and_failure_marker() -> None:
    html_response = httpx.Response(
        200,
        headers={"content-type": "text/html; charset=utf-8"},
        content=b"<!doctype html><html><title>Sign in to Slack</title>",
    )
    markdown_response = httpx.Response(
        200,
        headers={"content-type": "text/markdown"},
        content=b"# PR Extraction Guide\n",
    )

    assert SlackChannel._looks_like_html_download(html_response) is True
    assert SlackChannel._looks_like_html_download(markdown_response) is False

    marker = SlackChannel._download_failure_marker("image", "screenshot.png", "download failed")
    assert "not available to nanobot" in marker
    assert "files:read" in marker
    assert "reinstall the Slack app" in marker


def test_channel_access_and_group_policies() -> None:
    # Channel-aware allow policy
    allow_channel = SlackChannel(SlackConfig(enabled=True, allow_from=[]), MessageBus())
    assert allow_channel.is_allowed("U1") is True
    assert allow_channel._is_allowed("U1", "C123", "channel") is True

    # Mention policy responds to mentions in any channel
    mention_channel = SlackChannel(SlackConfig(enabled=True, group_policy="mention"), MessageBus())
    mention_channel._bot_user_id = "UBOT"
    assert mention_channel._should_respond_in_channel("app_mention", "<@UBOT> hi", "C123") is True
    assert mention_channel._should_respond_in_channel("message", "<@UBOT> hi", "C999") is True
    assert mention_channel._should_respond_in_channel("message", "no mention here", "C123") is False

    # Allowlist policy restricts to approved channels
    allowlist_channel = SlackChannel(
        SlackConfig(enabled=True, group_policy="allowlist", group_allow_from=["C_OK"]),
        MessageBus(),
    )
    allowlist_channel._bot_user_id = "UBOT"
    assert allowlist_channel._should_respond_in_channel("message", "anything", "C_OK") is True
    assert (
        allowlist_channel._should_respond_in_channel("app_mention", "<@UBOT> hi", "C_NOPE")
        is False
    )
    assert allowlist_channel._is_allowed("U1", "C_OK", "channel") is True
    assert allowlist_channel._is_allowed("U1", "C_NOPE", "channel") is False

    # Allowlist with group_require_mention needs both channel and mention
    strict_channel = SlackChannel(
        SlackConfig(
            enabled=True,
            group_policy="allowlist",
            group_allow_from=["C_OK"],
            group_require_mention=True,
        ),
        MessageBus(),
    )
    strict_channel._bot_user_id = "UBOT"
    assert strict_channel._should_respond_in_channel("app_mention", "<@UBOT> hi", "C_OK") is True
    assert strict_channel._should_respond_in_channel("message", "<@UBOT> hi", "C_OK") is True
    assert strict_channel._should_respond_in_channel("message", "just chatting", "C_OK") is False
    assert (
        strict_channel._should_respond_in_channel("app_mention", "<@UBOT> hi", "C_NOPE") is False
    )

    # CamelCase aliases for group policy settings
    config = SlackConfig.model_validate(
        {
            "enabled": True,
            "groupPolicy": "allowlist",
            "groupAllowFrom": ["C_OK"],
            "groupRequireMention": True,
        }
    )
    assert config.group_require_mention is True
    assert config.group_allow_from == ["C_OK"]


def test_to_mrkdwn_handles_fenced_and_unfenced_tables() -> None:
    fenced = "Intro\n\n```\n| a | b |\n| - | - |\n| 1 | 2 |\n```\n\nOutro"
    fenced_out = SlackChannel._to_mrkdwn(fenced)
    assert "```\n| a | b |\n| - | - |\n| 1 | 2 |\n```" in fenced_out
    assert "**a**: 1" not in fenced_out
    assert "*a*: 1" not in fenced_out

    unfenced_out = SlackChannel._to_mrkdwn("| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |")
    assert "| a | b |" not in unfenced_out
    assert unfenced_out.splitlines() == ["*a*: 1", "*b*: 2", "", "*a*: 3", "*b*: 4"]


@pytest.mark.asyncio
async def test_download_ssrf_and_redirect_validation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # Blocks direct SSRF target before sending any HTTP request
    with monkeypatch.context() as mp:
        requests: list[httpx.Request] = []
        validated: list[str] = []

        def ssrf_handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(200, content=b"should not be fetched")

        _patch_download_transport(mp, ssrf_handler)
        _patch_download_validation(mp, validated)
        channel = SlackChannel(SlackConfig(enabled=True, bot_token="xoxb-test"), MessageBus())
        url = "http://169.254.169.254/latest/meta-data/"

        path, _marker = await channel._download_slack_file(
            {"id": "F1", "name": "x.bin", "url_private_download": url}
        )

        assert path is None
        assert requests == []
        assert validated == [url]

    # Blocks unsafe redirect to metadata IP
    with monkeypatch.context() as mp:
        requests = []
        validated = []

        def unsafe_redirect_handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(
                302,
                headers={"location": "http://169.254.169.254/latest/meta-data/"},
            )

        _patch_download_transport(mp, unsafe_redirect_handler)
        _patch_download_validation(mp, validated)
        channel = SlackChannel(SlackConfig(enabled=True, bot_token="xoxb-test"), MessageBus())
        url = "https://files.slack.com/files-pri/x"

        path, _marker = await channel._download_slack_file(
            {"id": "F1", "name": "x.bin", "url_private_download": url}
        )

        assert path is None
        assert len(requests) == 1
        assert validated == [url, "http://169.254.169.254/latest/meta-data/"]

    # Follows safe redirect and strips Authorization on cross-host hop
    with monkeypatch.context() as mp:
        requests = []
        validated = []
        media_dir = tmp_path / "safe_redirect"
        media_dir.mkdir()

        def safe_redirect_handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            if request.url.host == "files.slack.com":
                return httpx.Response(302, headers={"location": "https://cdn.example/file.bin"})
            return httpx.Response(
                200,
                content=b"filedata",
                headers={"content-type": "application/octet-stream"},
            )

        _patch_download_transport(mp, safe_redirect_handler)
        _patch_download_validation(mp, validated)
        mp.setattr(
            "nanobot.channels.slack.runtime.get_media_dir", lambda _channel=None: str(media_dir)
        )
        channel = SlackChannel(SlackConfig(enabled=True, bot_token="xoxb-test"), MessageBus())
        url = "https://files.slack.com/files-pri/x"

        path, marker = await channel._download_slack_file(
            {"id": "F1", "name": "x.bin", "url_private_download": url}
        )

        assert path is not None
        assert Path(path).read_bytes() == b"filedata"
        assert marker == "[file: x.bin]"
        assert validated == [url, "https://cdn.example/file.bin"]
        assert requests[0].headers["Authorization"] == "Bearer xoxb-test"
        assert "Authorization" not in requests[1].headers


@pytest.mark.asyncio
async def test_shared_proxy_for_start_and_download(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # start() passes shared proxy (or None) to both Web API and Socket Mode clients
    for use_proxy in (True, False):
        with monkeypatch.context() as mp:
            network = NetworkConfig(proxy="http://127.0.0.1:7890")
            channel = SlackChannel(
                SlackConfig(bot_token="xoxb-test", app_token="xapp-test", use_proxy=use_proxy),
                MessageBus(),
                network=network,
            )
            captured = {}

            def web_client(**kwargs):
                captured["web"] = kwargs
                return SimpleNamespace(auth_test=AsyncMock(return_value={"user_id": "U42"}))

            async def connect():
                channel._running = False

            def socket_client(**kwargs):
                captured["socket"] = kwargs
                return SimpleNamespace(socket_mode_request_listeners=[], connect=connect)

            mp.setattr("nanobot.channels.slack.runtime.AsyncWebClient", web_client)
            mp.setattr("nanobot.channels.slack.runtime.SocketModeClient", socket_client)

            await channel.start()

            expected = network.proxy if use_proxy else None
            assert captured["web"] == {"token": "xoxb-test", "proxy": expected}, use_proxy
            assert captured["socket"]["proxy"] == expected, use_proxy
            assert captured["socket"]["web_client"] is channel._web_client, use_proxy
            assert channel._bot_user_id == "U42", use_proxy

    # _download_slack_file uses shared proxy while retaining redirect SSRF validation
    with monkeypatch.context() as mp:
        proxies = []
        requests = []
        validated = []
        media_dir = tmp_path / "proxy_download"
        media_dir.mkdir()
        network = NetworkConfig(proxy="http://user:pass@127.0.0.1:7890")

        def handler(request):
            requests.append(request)
            return httpx.Response(302, headers={"location": "http://169.254.169.254/secret"})

        def proxy_transport(*, proxy):
            proxies.append(proxy)
            return httpx.MockTransport(handler)

        mp.setattr("nanobot.channels.slack.runtime.httpx.AsyncHTTPTransport", proxy_transport)
        mp.setattr(
            "nanobot.channels.slack.runtime.PinnedDNSAsyncTransport",
            lambda: httpx.MockTransport(handler),
        )
        mp.setattr("nanobot.channels.slack.runtime.get_media_dir", lambda _name: media_dir)
        _patch_download_validation(mp, validated)
        channel = SlackChannel(
            SlackConfig(bot_token="xoxb-test", use_proxy=True),
            MessageBus(),
            network=network,
        )
        url = "https://files.slack.com/file.bin"

        path, _marker = await channel._download_slack_file(
            {"id": "F1", "name": "file.bin", "url_private_download": url}
        )

        assert path is None
        assert len(proxies) == 1
        assert proxies[0].url == httpx.URL("http://127.0.0.1:7890")
        assert proxies[0].raw_auth == (b"user", b"pass")
        assert len(requests) == 1
        assert validated == [url, "http://169.254.169.254/secret"]
        assert requests[0].headers["Authorization"] == "Bearer xoxb-test"
