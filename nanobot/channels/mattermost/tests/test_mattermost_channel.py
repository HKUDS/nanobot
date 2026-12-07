from __future__ import annotations

import asyncio
import json
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.mattermost.manifest import SETUP_SPEC
from nanobot.channels.mattermost.runtime import (
    MATTERMOST_MAX_MESSAGE_LEN,
    MattermostChannel,
    MattermostConfig,
)
from nanobot.pairing import PAIRING_CODE_META_KEY
from nanobot.utils.helpers import split_message


class _FakeHTTPClient:
    """Mock httpx.AsyncClient that records calls and returns canned responses."""

    def __init__(self) -> None:
        self.get_calls: list[dict[str, Any]] = []
        self.post_calls: list[dict[str, Any]] = []
        self.put_calls: list[dict[str, Any]] = []
        self.delete_calls: list[dict[str, Any]] = []
        self._get_responses: dict[str, Any] = {}
        self._post_responses: dict[str, Any] = {}

    def _req(self, method: str, path: str) -> httpx.Request:
        return httpx.Request(method, f"https://chat.example.com{path}")

    def _resp(
        self,
        status: int,
        json_data: Any,
        method: str = "GET",
        path: str = "/",
    ) -> httpx.Response:
        return httpx.Response(status, json=json_data, request=self._req(method, path))

    def set_get_response(self, path: str, data: Any) -> None:
        self._get_responses[path] = data

    def set_post_response(self, path: str, data: Any) -> None:
        self._post_responses[path] = data

    async def get(self, path: str, **kwargs) -> httpx.Response:
        self.get_calls.append({"path": path, **kwargs})
        data = self._get_responses.get(path, {"id": "resp_" + path.split("/")[-1]})
        return self._resp(200, data, "GET", path)

    async def post(
        self,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        data: Any = None,
        files: Any = None,
        **kwargs,
    ) -> httpx.Response:
        call: dict[str, Any] = {"path": path}
        if json is not None:
            call["json"] = json
        if data is not None:
            call["data"] = data
        if files is not None:
            call["files"] = files
        self.post_calls.append(call)
        resp_data = self._post_responses.get(path, {"id": "new_id"})
        return self._resp(201, resp_data, "POST", path)

    async def put(
        self,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        **kwargs,
    ) -> httpx.Response:
        self.put_calls.append({"path": path, "json": json})
        return self._resp(200, {"id": path.split("/")[-1]}, "PUT", path)

    async def delete(self, path: str, **kwargs) -> httpx.Response:
        self.delete_calls.append({"path": path})
        return self._resp(200, {}, "DELETE", path)

    async def aclose(self) -> None:
        pass


def _make_channel(
    overrides: dict[str, Any] | None = None,
    bus: MessageBus | None = None,
) -> tuple[MattermostChannel, _FakeHTTPClient]:
    config_dict: dict[str, Any] = {
        "enabled": True,
        "serverUrl": "https://chat.example.com",
        "token": "test_token",
        **(overrides or {}),
    }
    config = MattermostConfig.model_validate(config_dict)
    if bus is None:
        bus = MessageBus()
    channel = MattermostChannel(config, bus)
    fake = _FakeHTTPClient()
    fake.set_get_response(
        "/api/v4/users/me",
        {
            "id": "botuserid123",
            "username": "nanobot",
            "email": "bot@example.com",
        },
    )
    fake.set_post_response("/api/v4/posts", {"id": "post_new_id"})
    channel._http_client = fake
    return channel, fake


def _posted_event(
    *,
    channel_type: str = "O",
    post_id: str = "p1",
    user_id: str = "u1",
    channel_id: str = "c1",
    message: str = "hi",
    root_id: str = "",
    post_type: str | None = None,
    broadcast: dict[str, Any] | None = None,
) -> dict[str, Any]:
    post: dict[str, Any] = {
        "id": post_id,
        "user_id": user_id,
        "channel_id": channel_id,
        "message": message,
        "root_id": root_id,
    }
    if post_type is not None:
        post["type"] = post_type
    return {
        "event": "posted",
        "data": {"channel_type": channel_type, "post": json.dumps(post)},
        "broadcast": broadcast if broadcast is not None else {},
    }


def test_config_defaults_aliases_and_setup_contract():
    # Defaults
    config = MattermostConfig()
    assert config.enabled is False
    assert config.server_url == ""
    assert config.token == ""
    assert config.streaming is True
    assert config.send_tool_hints is True
    assert config.dm.enabled is True
    assert config.dm.policy == "open"
    assert config.reply_in_thread is True
    assert config.group_policy_in_thread == "mention"

    # groupPolicyInThread inherits groupPolicy when omitted, honors explicit value
    inherited = MattermostConfig.model_validate({"groupPolicy": "open"})
    assert inherited.group_policy_in_thread == "open"
    explicit = MattermostConfig.model_validate({
        "groupPolicy": "open",
        "groupPolicyInThread": "mention",
    })
    assert explicit.group_policy_in_thread == "mention"

    # Setup spec exposes thread policy enum
    field = SETUP_SPEC.fields["groupPolicyInThread"]
    assert field.kind == "enum"
    assert field.choices == {"open", "mention", "allowlist"}
    assert field.default == "mention"

    # CamelCase aliases
    aliased = MattermostConfig.model_validate({
        "serverUrl": "https://mm.example.com",
        "token": "abc123",
        "allowFromMatchMode": "username",
        "replyInThread": False,
        "sendToolHints": False,
    })
    assert aliased.server_url == "https://mm.example.com"
    assert aliased.token == "abc123"
    assert aliased.allow_from_match_mode == "username"
    assert aliased.reply_in_thread is False
    assert aliased.send_tool_hints is False

    # Channel default_config classmethod
    d = MattermostChannel.default_config()
    assert d["enabled"] is False
    assert d["sendToolHints"] is True
    assert d["serverUrl"] == ""
    assert d["token"] == ""


def test_server_url_normalization_and_message_splitting():
    for raw_url in ("https://chat.example.com/", "https://chat.example.com"):
        config = MattermostConfig.model_validate({"serverUrl": raw_url, "token": "tok"})
        channel = MattermostChannel(config, MessageBus())
        assert channel._server_url == "https://chat.example.com"
        assert "/api/v4/websocket" in channel._ws_url
        assert channel._ws_url.startswith("wss://")

    short = "short message"
    assert split_message(short, MATTERMOST_MAX_MESSAGE_LEN) == [short]

    long_text = "A" * (MATTERMOST_MAX_MESSAGE_LEN + 100)
    chunks = split_message(long_text, MATTERMOST_MAX_MESSAGE_LEN)
    assert all(len(c) <= MATTERMOST_MAX_MESSAGE_LEN for c in chunks)
    assert "".join(chunks) == long_text


@pytest.mark.asyncio
async def test_start_lifecycle_identifies_bot_and_handles_missing_or_failed_auth():
    # Successful start identifies bot and runs listen loop until stopped
    channel, fake = _make_channel({"serverUrl": "https://chat.example.com", "token": "tok"})
    calls_before = len(fake.get_calls)

    async def fake_listen_loop():
        while channel._running:
            await asyncio.sleep(0.01)

    with patch.object(channel, "_ws_listen_loop", fake_listen_loop):
        start_task = asyncio.create_task(channel.start())
        for _ in range(50):
            if channel._self_id:
                break
            await asyncio.sleep(0.01)

    assert channel._self_id == "botuserid123"
    assert channel._self_username == "nanobot"
    assert not start_task.done()
    user_me_calls = [c for c in fake.get_calls[calls_before:] if "/api/v4/users/me" in c["path"]]
    assert len(user_me_calls) == 1
    await channel.stop()
    try:
        await start_task
    except asyncio.CancelledError:
        pass

    # Missing config prevents start
    missing_channel, _ = _make_channel({"serverUrl": "", "token": ""})
    await missing_channel.start()
    assert missing_channel._self_id is None

    # Auth failure prevents start
    auth_fail_channel, auth_fail_fake = _make_channel()
    auth_fail_fake.set_get_response("/api/v4/users/me", {"id": "", "username": ""})
    with patch.object(auth_fail_fake, "get", side_effect=Exception("401 Unauthorized")):
        await auth_fail_channel.start()
        assert auth_fail_channel._self_id is None


@pytest.mark.asyncio
async def test_posted_event_routing_self_and_system_filtering():
    # DM posted event routes to _handle_message
    channel, _ = _make_channel()
    channel._self_id = "botuserid123"
    channel._self_username = "nanobot"
    with patch.object(channel, "_handle_message", AsyncMock()) as mock_handle:
        await channel._handle_ws_message(
            _posted_event(
                channel_type="D",
                post_id="post_abc",
                user_id="user_42",
                channel_id="chan_1",
                message="hello",
                broadcast={"channel_id": "chan_1", "team_id": ""},
            )
        )
        mock_handle.assert_awaited_once()
        kwargs = mock_handle.call_args.kwargs
        assert kwargs["sender_id"] == "user_42"
        assert kwargs["chat_id"] == "chan_1"
        assert kwargs["content"] == "hello"
        assert kwargs["is_dm"] is True

    # Self message ignored
    channel._self_id = "bot_id"
    with patch.object(channel, "_handle_message", AsyncMock()) as mock_handle:
        await channel._handle_ws_message(
            _posted_event(channel_type="D", user_id="bot_id", message="ignore me")
        )
        mock_handle.assert_not_awaited()

    # Channel type detection across D/O/P/G
    for code, expected_dm in [("D", True), ("O", False), ("P", False), ("G", False)]:
        with (
            patch.object(channel, "_handle_message", AsyncMock()) as mock_handle,
            patch.object(channel, "_should_respond_in_channel", return_value=True),
            patch.object(channel, "_is_allowed", AsyncMock(return_value=True)),
        ):
            await channel._handle_ws_message(_posted_event(channel_type=code))
            mock_handle.assert_called_once()
            assert mock_handle.call_args.kwargs["is_dm"] == expected_dm, f"channel_type={code}"

    # System posts ignored even when groupPolicy is open
    open_channel, _ = _make_channel({"groupPolicy": "open"})
    open_channel._self_id = "bot_id"
    for post_type in ("system_join_channel", "system_leave_channel"):
        with patch.object(open_channel, "_handle_message", AsyncMock()) as mock_handle:
            await open_channel._handle_ws_message(
                _posted_event(
                    channel_type="O",
                    post_id="system_post_1",
                    user_id="user_1",
                    channel_id="channel_1",
                    message="A user joined or left the channel.",
                    post_type=post_type,
                )
            )
            mock_handle.assert_not_awaited()


@pytest.mark.asyncio
async def test_posted_event_mention_stripping_and_is_mentioned():
    channel, _ = _make_channel({"groupPolicy": "mention"})
    channel._self_id = "bot_id"
    channel._self_username = "nanobot"

    # Strips leading bot mention on incoming channel post
    with (
        patch.object(channel, "_handle_message", AsyncMock()) as mock_handle,
        patch.object(channel, "_is_allowed", AsyncMock(return_value=True)),
        patch.object(channel, "_should_respond_in_channel", return_value=True),
    ):
        await channel._handle_ws_message(
            _posted_event(channel_type="O", message="@nanobot hello there")
        )
        assert mock_handle.call_args.kwargs["content"] == "hello there"

    # Exact mention boundary checks
    assert channel._is_mentioned("hello @nanobot how are you") is True
    assert channel._is_mentioned("hello @nanobotty") is False
    assert channel._is_mentioned("@nanobot_extra") is False
    assert channel._is_mentioned("plain text") is False

    # Missing bot username never matches
    channel._self_username = None
    assert channel._is_mentioned("hello @nanobot") is False


@pytest.mark.asyncio
async def test_thread_policy_and_session_keys():
    # Thread reply uses groupPolicyInThread="open" without requiring mention
    thread_open_channel, _ = _make_channel({
        "groupPolicy": "mention",
        "groupPolicyInThread": "open",
        "includeThreadContext": False,
    })
    thread_open_channel._self_id = "bot_id"
    thread_open_channel._self_username = "nanobot"
    with patch.object(thread_open_channel, "_handle_message", AsyncMock()) as mock_handle:
        await thread_open_channel._handle_ws_message(
            _posted_event(
                channel_type="O",
                post_id="reply_1",
                user_id="user_1",
                channel_id="channel_1",
                message="follow up without a mention",
                root_id="root_1",
            )
        )
    mock_handle.assert_awaited_once()
    assert mock_handle.call_args.kwargs["session_key"] == "mattermost:channel_1:root_1"

    # Thread reply builds mattermost:<channel>:<root_id> session key
    channel, _ = _make_channel()
    channel._self_id = "bot_id"
    with (
        patch.object(channel, "_handle_message", AsyncMock()) as mock_handle,
        patch.object(channel, "_is_allowed", AsyncMock(return_value=True)),
        patch.object(channel, "_should_respond_in_channel", return_value=True),
    ):
        await channel._handle_ws_message(
            _posted_event(
                channel_type="O",
                post_id="post_1",
                message="in thread",
                root_id="root_99",
            )
        )
        assert mock_handle.call_args.kwargs["session_key"] == "mattermost:c1:root_99"

    # Top-level mention with replyInThread starts thread session keyed on post_id
    reply_thread_channel, _ = _make_channel({"replyInThread": True})
    reply_thread_channel._self_id = "bot_id"
    reply_thread_channel._self_username = "nanobot"
    with (
        patch.object(reply_thread_channel, "_handle_message", AsyncMock()) as mock_handle,
        patch.object(reply_thread_channel, "_is_allowed", AsyncMock(return_value=True)),
    ):
        await reply_thread_channel._handle_ws_message(
            _posted_event(
                channel_type="O",
                post_id="post_1",
                message="@nanobot start thread",
                root_id="",
            )
        )
        kwargs = mock_handle.call_args.kwargs
        assert kwargs["session_key"] == "mattermost:c1:post_1"
        assert kwargs["metadata"]["mattermost"]["thread_ts"] == "post_1"


@pytest.mark.asyncio
async def test_dm_policies_pairing_and_denied_dm_flow():
    # Open DM policy
    open_ch, _ = _make_channel({"dm": {"policy": "open"}})
    assert await open_ch._is_allowed("any_user", "dm_chan", "dm") is True

    # Allowlist DM policy (by id)
    allow_ch, _ = _make_channel({"dm": {"policy": "allowlist", "allowFrom": ["user_1", "user_2"]}})
    assert await allow_ch._is_allowed("user_1", "dm_chan", "dm") is True
    assert await allow_ch._is_allowed("user_3", "dm_chan", "dm") is False

    # Disabled DM
    disabled_ch, _ = _make_channel({"dm": {"enabled": False}})
    assert await disabled_ch._is_allowed("u1", "dm_chan", "dm") is False

    # Allowlist DM policy with username match
    user_ch, user_fake = _make_channel({
        "allowFromMatchMode": "username",
        "dm": {"policy": "allowlist", "allowFrom": ["alice"]},
    })
    user_fake.set_get_response("/api/v4/users/u1", {"id": "u1", "username": "alice", "email": ""})
    assert await user_ch._is_allowed("u1", "dm_chan", "dm") is True
    assert await user_ch._is_allowed("u2", "dm_chan", "dm") is False

    # Allowlist DM accepts pairing approval
    paired_ch, _ = _make_channel({"dm": {"policy": "allowlist", "allowFrom": ["u_allowed"]}})
    with patch("nanobot.channels.mattermost.runtime.is_approved", return_value=True):
        assert await paired_ch._is_allowed("u_paired", "dm_chan", "dm") is True

    # Denied DM sends pairing prompt and publishes no inbound event
    denied_ch, _ = _make_channel({"dm": {"policy": "allowlist", "allowFrom": ["u_allowed"]}})
    denied_ch._self_id = "botuserid123"
    denied_ch._self_username = "nanobot"
    inbound_events: list[Any] = []
    denied_ch.bus.publish_inbound = AsyncMock(side_effect=lambda e: inbound_events.append(e))

    with patch.object(denied_ch, "send", AsyncMock()) as mock_send:
        await denied_ch._handle_ws_message(
            _posted_event(
                channel_type="D",
                post_id="p1",
                user_id="u_denied",
                channel_id="dm_chan",
                message="hello",
                broadcast={"channel_id": "dm_chan", "team_id": ""},
            )
        )
        mock_send.assert_awaited_once()
        sent = mock_send.call_args[0][0]
        assert sent.channel == "mattermost"
        assert sent.chat_id == "dm_chan"
        assert "pairing" in sent.content.lower() or "code" in sent.content.lower()
        assert PAIRING_CODE_META_KEY in (sent.metadata or {})

    assert len(inbound_events) == 0


@pytest.mark.asyncio
async def test_group_policies_and_thread_policy_overrides():
    # Mention policy (also verifies groupPolicyInThread defaults to groupPolicy)
    mention_ch, _ = _make_channel({"groupPolicy": "mention"})
    mention_ch._self_username = "nanobot"
    assert mention_ch._should_respond_in_channel("hello", "c1") is False
    assert mention_ch._should_respond_in_channel("@nanobot hello", "c1") is True
    assert mention_ch._should_respond_in_channel("hello", "c1", in_thread=False) is False
    assert mention_ch._should_respond_in_channel("@nanobot hello", "c1", in_thread=False) is True
    assert mention_ch._should_respond_in_channel("hello", "c1", in_thread=True) is False
    assert mention_ch._should_respond_in_channel("@nanobot hello", "c1", in_thread=True) is True

    # Open policy
    open_ch, _ = _make_channel({"groupPolicy": "open"})
    assert open_ch._should_respond_in_channel("anything", "c1") is True

    # Allowlist policy
    allow_ch, _ = _make_channel({"groupPolicy": "allowlist", "groupAllowFrom": ["c1"]})
    assert allow_ch._should_respond_in_channel("msg", "c1") is True
    assert allow_ch._should_respond_in_channel("msg", "c2") is False

    # Explicit groupPolicyInThread="mention"
    thread_mention_ch, _ = _make_channel({
        "groupPolicy": "mention",
        "groupPolicyInThread": "mention",
    })
    thread_mention_ch._self_username = "nanobot"
    assert thread_mention_ch._should_respond_in_channel("hello", "c1", in_thread=True) is False
    assert thread_mention_ch._should_respond_in_channel("@nanobot hello", "c1", in_thread=True) is True

    # Explicit groupPolicyInThread="open"
    thread_open_ch, _ = _make_channel({
        "groupPolicy": "mention",
        "groupPolicyInThread": "open",
    })
    assert thread_open_ch._should_respond_in_channel("hello", "c1", in_thread=True) is True

    # Explicit groupPolicyInThread="allowlist"
    thread_allow_ch, _ = _make_channel({
        "groupPolicy": "mention",
        "groupPolicyInThread": "allowlist",
        "groupAllowFrom": ["c1"],
    })
    assert thread_allow_ch._should_respond_in_channel("msg", "c1", in_thread=True) is True
    assert thread_allow_ch._should_respond_in_channel("msg", "c2", in_thread=True) is False


@pytest.mark.asyncio
async def test_sender_identity_matching_and_cache():
    # Match by id
    id_ch, _ = _make_channel({"allowFromMatchMode": "id", "allowFrom": ["u1", "u2"]})
    assert await id_ch._match_sender("u1", ["u1", "u2"]) is True
    assert await id_ch._match_sender("u3", ["u1", "u2"]) is False

    # Match by username + verify identity cache avoids repeat GET
    user_ch, user_fake = _make_channel({"allowFromMatchMode": "username", "allowFrom": ["alice"]})
    user_fake.set_get_response(
        "/api/v4/users/u1",
        {"id": "u1", "username": "alice", "email": "alice@x.com"},
    )
    calls_before = len(user_fake.get_calls)
    assert await user_ch._match_sender("u1", ["alice"]) is True
    assert len(user_fake.get_calls) == calls_before + 1
    assert await user_ch._match_sender("u1", ["alice"]) is True
    assert len(user_fake.get_calls) == calls_before + 1
    assert await user_ch._match_sender("u2", ["alice"]) is False

    # Match by email
    email_ch, email_fake = _make_channel({
        "allowFromMatchMode": "email",
        "allowFrom": ["alice@x.com"],
    })
    email_fake.set_get_response(
        "/api/v4/users/u1",
        {"id": "u1", "username": "alice", "email": "alice@x.com"},
    )
    assert await email_ch._match_sender("u1", ["alice@x.com"]) is True
    assert await email_ch._match_sender("u2", ["alice@x.com"]) is False


@pytest.mark.asyncio
async def test_team_filtering_for_posted_events():
    # Wrong team in broadcast is rejected
    channel, fake = _make_channel({"teamId": "team_a"})
    channel._self_id = "bot_id"
    with patch.object(channel, "_handle_message", AsyncMock()) as mock_handle:
        await channel._handle_ws_message(
            _posted_event(channel_type="O", broadcast={"channel_id": "c1", "team_id": "team_b"})
        )
        mock_handle.assert_not_awaited()

    # Correct team is allowed
    with (
        patch.object(channel, "_handle_message", AsyncMock()) as mock_handle,
        patch.object(channel, "_is_allowed", AsyncMock(return_value=True)),
        patch.object(channel, "_should_respond_in_channel", return_value=True),
    ):
        await channel._handle_ws_message(
            _posted_event(channel_type="O", broadcast={"channel_id": "c1", "team_id": "team_a"})
        )
        mock_handle.assert_awaited_once()

    # DM bypasses team filter
    with patch.object(channel, "_handle_message", AsyncMock()) as mock_handle:
        await channel._handle_ws_message(
            _posted_event(
                channel_type="D",
                channel_id="dm_chan",
                broadcast={"channel_id": "dm_chan", "team_id": ""},
            )
        )
        mock_handle.assert_awaited_once()

    # Missing broadcast.team_id resolves channel metadata and rejects wrong team
    fake.set_get_response("/api/v4/channels/c1", {"id": "c1", "type": "O", "team_id": "team_b"})
    with patch.object(channel, "_handle_message", AsyncMock()) as mock_handle:
        await channel._handle_ws_message(
            _posted_event(channel_type="O", broadcast={"channel_id": "c1"})
        )
        mock_handle.assert_not_awaited()


@pytest.mark.asyncio
async def test_action_events_routing_dm_and_team_guards():
    action_msg = {
        "event": "action",
        "data": {
            "user_id": "u1",
            "channel_id": "c1",
            "context": {"selected_option": "Approve"},
        },
        "broadcast": {},
    }

    # Allowed public channel action event
    ch, fake = _make_channel()
    ch._self_id = "bot_id"
    fake.set_get_response("/api/v4/channels/c1", {"id": "c1", "type": "O"})
    with patch.object(ch, "_handle_message", AsyncMock()) as mock_handle:
        await ch._handle_ws_message(action_msg)
        mock_handle.assert_awaited_once_with(
            sender_id="u1",
            chat_id="c1",
            content="Approve",
            metadata={"mattermost": {"channel_type": "public", "is_action": True}},
        )

    # Denied DM action event
    dm_ch, dm_fake = _make_channel({"dm": {"policy": "allowlist", "allowFrom": ["u_other"]}})
    dm_ch._self_id = "bot_id"
    dm_fake.set_get_response("/api/v4/channels/c1", {"id": "c1", "type": "D"})
    with patch.object(dm_ch, "_handle_message", AsyncMock()) as mock_handle:
        await dm_ch._handle_ws_message(action_msg)
        mock_handle.assert_not_awaited()

    # Wrong team action event
    team_ch, team_fake = _make_channel({"teamId": "team_a"})
    team_ch._self_id = "bot_id"
    team_fake.set_get_response(
        "/api/v4/channels/c1",
        {"id": "c1", "type": "O", "team_id": "team_b"},
    )
    with patch.object(team_ch, "_handle_message", AsyncMock()) as mock_handle:
        await team_ch._handle_ws_message(action_msg)
        mock_handle.assert_not_awaited()


@pytest.mark.asyncio
async def test_send_post_thread_and_file_upload():
    # Basic post
    ch, fake = _make_channel()
    ch._self_id = "bot_id"
    await ch.send(OutboundMessage(channel="mattermost", chat_id="chan_1", content="hello world"))
    posts = [c for c in fake.post_calls if c["path"] == "/api/v4/posts"]
    assert len(posts) == 1
    assert posts[0]["json"]["channel_id"] == "chan_1"
    assert posts[0]["json"]["message"] == "hello world"

    # Reply in thread sets root_id
    thread_ch, thread_fake = _make_channel({"replyInThread": True})
    thread_ch._self_id = "bot_id"
    await thread_ch.send(
        OutboundMessage(
            channel="mattermost",
            chat_id="chan_1",
            content="reply in thread",
            metadata={"mattermost": {"root_id": "root_42"}},
        )
    )
    thread_posts = [c for c in thread_fake.post_calls if c["path"] == "/api/v4/posts"]
    assert len(thread_posts) == 1
    assert thread_posts[0]["json"]["root_id"] == "root_42"

    # File upload attaches file_ids
    file_ch, file_fake = _make_channel()
    file_ch._self_id = "bot_id"
    file_fake.set_post_response(
        "/api/v4/files",
        {"file_infos": [{"id": "file_abc", "name": "test.txt"}]},
    )
    with (
        patch("nanobot.channels.mattermost.runtime.Path.exists", return_value=True),
        patch("nanobot.channels.mattermost.runtime.Path.read_bytes", return_value=b"data"),
    ):
        await file_ch.send(
            OutboundMessage(
                channel="mattermost",
                chat_id="chan_1",
                content="with file",
                media=["/tmp/test.txt"],
            )
        )
    file_uploads = [c for c in file_fake.post_calls if c["path"] == "/api/v4/files"]
    assert len(file_uploads) == 1
    file_posts = [c for c in file_fake.post_calls if c["path"] == "/api/v4/posts"]
    assert len(file_posts) == 1
    assert file_posts[0]["json"]["file_ids"] == ["file_abc"]


@pytest.mark.asyncio
async def test_upload_failure_propagates_before_any_post(tmp_path):
    for failure in ("missing", "http", "no_id"):
        case_dir = tmp_path / failure
        case_dir.mkdir()
        channel, fake = _make_channel()
        path = case_dir / "file.txt"
        if failure != "missing":
            path.write_text("data")
        if failure == "http":
            fake.post = AsyncMock(side_effect=httpx.ConnectError("offline"))
        elif failure == "no_id":
            fake.set_post_response("/api/v4/files", {"file_infos": [{}]})
        with pytest.raises((OSError, httpx.ConnectError, ValueError)):
            await channel.send(OutboundMessage("mattermost", "chan", "text", media=[str(path)]))
        assert not [c for c in fake.post_calls if c["path"] == "/api/v4/posts"], (
            f"unexpected post created for failure={failure}"
        )


@pytest.mark.asyncio
async def test_reactions_helpers_and_completion_after_final_reply():
    # Direct add/remove reaction helpers
    helper_ch, helper_fake = _make_channel()
    helper_ch._self_id = "bot_id"
    await helper_ch._add_reaction("post_1", "eyes")
    added = [c for c in helper_fake.post_calls if c["path"] == "/api/v4/reactions"]
    assert len(added) >= 1
    assert added[-1]["json"]["emoji_name"] == "eyes"

    await helper_ch._remove_reaction("post_1", "eyes")
    assert len(helper_fake.delete_calls) >= 1
    assert "post_1" in helper_fake.delete_calls[-1]["path"]
    assert "eyes" in helper_fake.delete_calls[-1]["path"]

    # Progress event does not complete reactions; final reply swaps eyes -> white_check_mark
    channel, fake = _make_channel()
    channel._self_id = "bot_id"
    await channel.send(
        OutboundMessage(
            channel="mattermost",
            chat_id="chan_1",
            content="working",
            metadata={"message_id": "orig_post_1"},
            event=ProgressEvent(content="working"),
        )
    )
    posts = [c for c in fake.post_calls if c["path"] == "/api/v4/posts"]
    assert [c["json"]["message"] for c in posts] == ["working"]
    assert fake.delete_calls == []
    assert [c for c in fake.post_calls if c["path"] == "/api/v4/reactions"] == []

    await channel.send(
        OutboundMessage(
            channel="mattermost",
            chat_id="chan_1",
            content="done",
            metadata={"message_id": "orig_post_1"},
        )
    )
    reactions = [c for c in fake.post_calls if c["path"] == "/api/v4/reactions"]
    assert len(reactions) == 1
    assert reactions[0]["json"]["emoji_name"] == "white_check_mark"
    assert reactions[0]["json"]["post_id"] == "orig_post_1"
    assert [c["path"] for c in fake.delete_calls] == [
        "/api/v4/users/bot_id/posts/orig_post_1/reactions/eyes",
    ]


@pytest.mark.asyncio
async def test_stream_buffering_and_completion():
    # First delta buffers without posting; subsequent delta appends without PUT edit; end posts & marks done
    channel, fake = _make_channel()
    channel._self_id = "bot_id"
    fake.set_post_response("/api/v4/posts", {"id": "stream_post_1"})

    await channel.send_delta("chan_1", "Hello", stream_id="s1")
    assert [c for c in fake.post_calls if c["path"] == "/api/v4/posts"] == []
    assert channel._stream_buffers["s1"] == "Hello"
    assert channel._stream_committed["s1"] == "Hello"

    await channel.send_delta("chan_1", " world", stream_id="s1")
    assert [c for c in fake.post_calls if c["path"] == "/api/v4/posts"] == []
    assert [c for c in fake.put_calls if c["path"] == "/api/v4/posts/stream_post_1"] == []
    assert channel._stream_buffers["s1"] == "Hello world"

    await channel.send_delta("chan_1", "", stream_id="s1", stream_end=True)
    reactions = [
        c
        for c in fake.post_calls
        if c["path"] == "/api/v4/reactions" and c["json"]["emoji_name"] == "white_check_mark"
    ]
    assert len(reactions) >= 1
    assert channel._stream_posts.get("s1") is None

    # Coalesced stream_end posts inline content with thread root_id
    coal_ch, coal_fake = _make_channel()
    coal_ch._self_id = "bot_id"
    coal_fake.set_post_response("/api/v4/posts", {"id": "stream_post_1"})
    await coal_ch.send_delta(
        "chan_1",
        "coalesced final",
        {"mattermost": {"root_id": "root_1"}},
        stream_id="s1",
        stream_end=True,
    )
    coal_posts = [c for c in coal_fake.post_calls if c["path"] == "/api/v4/posts"]
    assert len(coal_posts) == 1
    assert coal_posts[0]["json"]["message"] == "coalesced final"
    assert coal_posts[0]["json"]["root_id"] == "root_1"


@pytest.mark.asyncio
async def test_stream_resuming_and_merge_next():
    # resuming=True clears buffer without posting or marking done
    res_ch, res_fake = _make_channel()
    res_ch._self_id = "bot_id"
    await res_ch.send_delta("chan_1", "Working", stream_id="s1")
    await res_ch.send_delta(
        "chan_1",
        "",
        {"message_id": "orig_post_1"},
        stream_id="s1",
        stream_end=True,
        resuming=True,
    )
    assert [c for c in res_fake.post_calls if c["path"] == "/api/v4/posts"] == []
    assert [c for c in res_fake.post_calls if c["path"] == "/api/v4/reactions"] == []
    assert "s1" not in res_ch._stream_buffers

    # merge_next=True preserves buffer across intermediate stream_end until final end
    merge_ch, merge_fake = _make_channel()
    merge_ch._self_id = "bot_id"
    merge_fake.set_post_response("/api/v4/posts", {"id": "stream_post_1"})
    await merge_ch.send_delta("chan_1", "first ", stream_id="s1")
    await merge_ch.send_delta(
        "chan_1",
        "boundary ",
        stream_id="s1",
        stream_end=True,
        resuming=True,
        merge_next=True,
    )
    assert merge_ch._stream_buffers["s1"] == "first boundary "

    await merge_ch.send_delta("chan_1", "second", stream_id="s1")
    await merge_ch.send_delta("chan_1", "", stream_id="s1", stream_end=True)

    posts = [call for call in merge_fake.post_calls if call["path"] == "/api/v4/posts"]
    assert len(posts) == 1
    assert posts[0]["json"]["message"] == "first boundary second"
    assert "s1" not in merge_ch._stream_buffers


@pytest.mark.asyncio
async def test_stream_end_failure_retry_and_post_deleted_cleanup():
    # Failure on stream_end retains buffer and committed text for retry
    channel, _ = _make_channel()
    channel._self_id = "bot_id"
    await channel.send_delta("chan_1", "final answer", stream_id="s1")

    async def fail_create_post(*args, **kwargs):
        raise RuntimeError("network down")

    channel._create_post = fail_create_post
    with pytest.raises(RuntimeError):
        await channel.send_delta("chan_1", "", stream_id="s1", stream_end=True)

    assert channel._stream_buffers["s1"] == "final answer"
    assert channel._stream_committed["s1"] == "final answer"

    # post_deleted cleans only the deleted stream post entry
    del_ch, _ = _make_channel()
    del_ch._stream_posts["s1"] = "del_post_1"
    del_ch._stream_posts["s2"] = "keep_post_2"
    await del_ch._handle_ws_message({
        "event": "post_deleted",
        "data": {
            "channel_id": "c1",
            "post": json.dumps({"id": "del_post_1", "delete_at": 123}),
        },
        "broadcast": {},
    })
    assert "s1" not in del_ch._stream_posts
    assert del_ch._stream_posts["s2"] == "keep_post_2"
