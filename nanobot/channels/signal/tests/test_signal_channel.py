from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.input_buffer import InputBuffer
from nanobot.channels.signal.runtime import (
    SignalChannel,
    SignalConfig,
    SignalDMConfig,
    SignalGroupConfig,
)


class _FakeResponse:
    def __init__(self, status_code: int = 200, body: dict | None = None) -> None:
        self.status_code = status_code
        self._body = body or {}

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def json(self) -> dict:
        return self._body


class _FakeHTTPClient:
    """Minimal httpx.AsyncClient stand-in that records requests."""

    def __init__(self, *, default_response: dict | None = None) -> None:
        self.posts: list[dict] = []
        self.gets: list[str] = []
        self._response = _FakeResponse(body=default_response or {"result": {"timestamp": 123}})
        self.closed = False

    async def get(self, path: str) -> _FakeResponse:
        self.gets.append(path)
        return self._response

    async def post(self, path: str, *, json: dict) -> _FakeResponse:
        self.posts.append({"path": path, "json": json})
        return self._response

    async def aclose(self) -> None:
        self.closed = True


class _FakeSSEResponse:
    """Minimal stand-in for httpx Response under stream()."""

    def __init__(self, lines: list[str], status_code: int = 200) -> None:
        self.status_code = status_code
        self._lines = lines

    async def aiter_lines(self):
        for line in self._lines:
            yield line


def _fake_streaming_client(lines: list[str], *, status_code: int = 200) -> MagicMock:
    response = _FakeSSEResponse(lines, status_code=status_code)

    @asynccontextmanager
    async def _ctx(*_args, **_kwargs):
        yield response

    http = MagicMock()
    http.stream = lambda *a, **kw: _ctx(*a, **kw)
    return http


def _make_channel(
    *,
    phone_number: str = "+10000000000",
    dm_enabled: bool = True,
    dm_policy: str = "open",
    dm_allow_from: list[str] | None = None,
    group_enabled: bool = False,
    group_policy: str = "open",
    group_allow_from: list[str] | None = None,
    require_mention: bool = True,
    group_buffer_size: int = 20,
    attachments_dir: str | None = None,
) -> SignalChannel:
    config = SignalConfig(
        enabled=True,
        phone_number=phone_number,
        dm=SignalDMConfig(
            enabled=dm_enabled,
            policy=dm_policy,
            allow_from=dm_allow_from or [],
        ),
        group=SignalGroupConfig(
            enabled=group_enabled,
            policy=group_policy,
            allow_from=group_allow_from or [],
            require_mention=require_mention,
        ),
        group_message_buffer_size=group_buffer_size,
        attachments_dir=attachments_dir,
    )
    return SignalChannel(config, MessageBus())


def _make_channel_with_capture(**overrides) -> tuple[SignalChannel, list[dict]]:
    ch = _make_channel(**overrides)
    handled: list[dict] = []

    async def capture(**kwargs):
        handled.append(kwargs)

    async def noop_typing(chat_id):
        pass

    ch._publish_policy_checked_message = capture  # type: ignore[method-assign]
    ch._start_typing = noop_typing  # type: ignore[method-assign]
    return ch, handled


def _dm_envelope(
    *,
    source_number: str = "+19995550001",
    source_uuid: str | None = None,
    source_name: str | None = "Alice",
    message: str = "hello",
    attachments: list | None = None,
    reaction: dict | None = None,
    timestamp: int = 1000,
) -> dict:
    data_message: dict = {"message": message, "timestamp": timestamp}
    if attachments is not None:
        data_message["attachments"] = attachments
    if reaction is not None:
        data_message["reaction"] = reaction
    envelope: dict = {
        "sourceNumber": source_number,
        "sourceName": source_name,
        "dataMessage": data_message,
    }
    if source_uuid:
        envelope["sourceUuid"] = source_uuid
    return {"envelope": envelope}


def _group_envelope(
    *,
    source_number: str = "+19995550001",
    source_name: str = "Bob",
    group_id: str = "group123==",
    message: str = "hey group",
    mentions: list | None = None,
    timestamp: int = 2000,
    use_v2: bool = False,
) -> dict:
    group_obj = {"groupId": group_id}
    key = "groupV2" if use_v2 else "groupInfo"
    data_message: dict = {
        "message": message,
        "timestamp": timestamp,
        key: group_obj,
        "mentions": mentions or [],
    }
    return {
        "envelope": {
            "sourceNumber": source_number,
            "sourceName": source_name,
            "dataMessage": data_message,
        }
    }


def test_signal_id_normalization_and_sender_id_extraction() -> None:
    # _normalize_signal_id
    phone = SignalChannel._normalize_signal_id("+12345678901")
    assert "+12345678901" in phone and "12345678901" in phone
    assert "+12345678901" in SignalChannel._normalize_signal_id("12345678901")
    assert "some-uuid" in SignalChannel._normalize_signal_id("SOME-UUID")
    assert SignalChannel._normalize_signal_id("") == []
    assert "+1234" in SignalChannel._normalize_signal_id("  +1234  ")

    # _collect_sender_id_parts
    parts = SignalChannel._collect_sender_id_parts({"sourceNumber": "+15551234567", "sourceUuid": "uuid-abc"})
    assert "+15551234567" in parts and "uuid-abc" in parts
    deduped = SignalChannel._collect_sender_id_parts({"sourceNumber": "+15551234567", "source": "+15551234567"})
    assert deduped.count("+15551234567") == 1
    assert SignalChannel._collect_sender_id_parts({"sourceNumber": 12345, "sourceUuid": None}) == []
    assert SignalChannel._collect_sender_id_parts({}) == []

    # _primary_sender_id
    assert SignalChannel._primary_sender_id(["+1234", "uuid-abc"]) == "+1234"
    assert SignalChannel._primary_sender_id(["1234567890", "uuid-abc"]) == "1234567890"
    assert SignalChannel._primary_sender_id(["uuid-abc", "other"]) == "uuid-abc"


def test_group_id_extraction_detection_and_recipient_params() -> None:
    # _extract_group_id
    assert SignalChannel._extract_group_id({"groupId": "abc=="}, None) == "abc=="
    assert SignalChannel._extract_group_id(None, {"id": "xyz=="}) == "xyz=="
    assert SignalChannel._extract_group_id({"groupId": "first"}, {"groupId": "second"}) == "first"
    assert SignalChannel._extract_group_id(None, None) is None
    assert SignalChannel._extract_group_id("bad", 123) is None

    # _is_group_chat_id
    assert SignalChannel._is_group_chat_id("abc==") is True
    assert SignalChannel._is_group_chat_id("a" * 41) is True
    assert SignalChannel._is_group_chat_id("+12345678901") is False
    assert SignalChannel._is_group_chat_id("550e8400-e29b-41d4-a716-446655440000") is False

    # _recipient_params
    ch = _make_channel()
    assert ch._recipient_params("abc==") == {"groupId": "abc=="}
    assert ch._recipient_params("+12345678901") == {"recipient": ["+12345678901"]}


def test_mention_helpers_and_account_id_aliases() -> None:
    # _mention_id_candidates, _mention_span, _leading_placeholder_span
    assert "+1234567890" in SignalChannel._mention_id_candidates({"number": "+1234567890"})
    assert "some-uuid" in SignalChannel._mention_id_candidates({"uuid": "some-uuid"})
    assert SignalChannel._mention_span({"start": 0, "length": 5}) == (0, 5)
    assert SignalChannel._mention_span({"start": -1, "length": 5}) is None
    assert SignalChannel._mention_span({"start": 0, "length": 0}) is None
    assert SignalChannel._mention_span({}) is None
    assert SignalChannel._leading_placeholder_span("\ufffc hello") == (0, 1)
    assert SignalChannel._leading_placeholder_span("hello \ufffc") is None
    assert SignalChannel._leading_placeholder_span("") is None
    assert SignalChannel._leading_placeholder_span("hello") is None

    # Account ID aliases
    ch = _make_channel(phone_number="+10000000000")
    assert ch._id_matches_account("+10000000000")
    assert ch._id_matches_account("10000000000")
    ch._remember_account_id_alias("some-uuid-abc")
    assert ch._id_matches_account("some-uuid-abc")
    assert not ch._id_matches_account("+19999999999")
    assert not ch._id_matches_account(None)


def test_group_mention_detection_and_stripping() -> None:
    # _should_respond_in_group
    ch_no_req = _make_channel(phone_number="+10000000000", group_enabled=True, require_mention=False)
    assert ch_no_req._should_respond_in_group("anything", []) is True

    ch = _make_channel(phone_number="+10000000000", group_enabled=True, require_mention=True)
    assert ch._should_respond_in_group("hello", []) is False
    assert ch._should_respond_in_group("\ufffc hello", [{"number": "+10000000000", "start": 0, "length": 12}]) is True
    ch._remember_account_id_alias("bot-uuid-123")
    assert ch._should_respond_in_group("\ufffc hello", [{"uuid": "bot-uuid-123", "start": 0, "length": 8}]) is True
    assert ch._should_respond_in_group("\ufffc hello", [{"start": 0, "length": 1}]) is True
    assert ch._should_respond_in_group("hello \ufffc", [{"start": 5, "length": 1}]) is False
    assert ch._should_respond_in_group("\ufffc hello", []) is True
    assert ch._should_respond_in_group("hey +10000000000 help", []) is True

    # _strip_bot_mention
    assert ch._strip_bot_mention("\ufffc hello", [{"number": "+10000000000", "start": 0, "length": 1}]) == "hello"
    assert ch._strip_bot_mention("\ufffc hello", [{"start": 0, "length": 1}]) == "hello"
    assert ch._strip_bot_mention("\ufffc hello", []) == "hello"
    assert "\ufffc" in ch._strip_bot_mention("hello \ufffc world", [{"number": "+19999999999", "start": 6, "length": 1}])
    assert ch._strip_bot_mention("", []) == ""


def test_group_buffer_context_size_validation_and_truncation() -> None:
    ch = _make_channel(group_buffer_size=5)
    assert ch._get_group_buffer_context("unknown") == ""

    ch._add_to_group_buffer("g1", "Alice", "+1111", "first msg", 1000)
    assert ch._get_group_buffer_context("g1") == ""
    ch._add_to_group_buffer("g1", "Bob", "+2222", "second msg", 2000)
    ctx = ch._get_group_buffer_context("g1")
    assert "first msg" in ctx and "second msg" not in ctx

    ch_small = _make_channel(group_buffer_size=3)
    for i in range(10):
        ch_small._add_to_group_buffer("g1", "Alice", "+1111", f"msg{i}", i)
    assert len(ch_small._group_buffers["g1"]) == 3

    for bad_size in (0, -1):
        with pytest.raises(ValueError, match="group_message_buffer_size"):
            _make_channel(group_buffer_size=bad_size)

    ch_trunc = _make_channel(group_buffer_size=5)
    ch_trunc._add_to_group_buffer("g1", "Alice", "+1111", "x" * 500, 1000)
    ch_trunc._add_to_group_buffer("g1", "Bob", "+2222", "short", 2000)
    assert len(ch_trunc._get_group_buffer_context("g1").split("Alice: ", 1)[1]) <= 200


def test_allowlist_config_defaults_and_attachments_dir(tmp_path: Path) -> None:
    # is_allowed matrix
    assert _make_channel(dm_enabled=True, dm_policy="allowlist").is_allowed("+19995550001") is False
    assert _make_channel(dm_enabled=False, group_enabled=False).is_allowed("+19995550001") is False
    for expected, sender_id, allowed_id in [
        (True, "+19995550001|some-uuid", "*"),
        (True, "+19995550001|1872ba20-uuid", "+19995550001"),
        (True, "+19995550001|1872ba20-uuid", "1872ba20-uuid"),
        (False, "+19995550001|1872ba20-uuid", "+12223334444"),
    ]:
        ch = _make_channel(dm_policy="allowlist", dm_allow_from=[allowed_id])
        assert ch.is_allowed(sender_id) is expected

    composite = "+19995550001|1872ba20-uuid"
    assert _make_channel(dm_policy="allowlist", dm_allow_from=[composite]).is_allowed(composite) is True

    ch_grp = _make_channel(group_enabled=True, group_policy="allowlist", group_allow_from=["group-id-base64=="])
    assert "group-id-base64==" in ch_grp.config.allow_from

    # Config defaults and allow_from aggregation
    default_cfg = SignalConfig(phone_number="+10000000000")
    assert default_cfg.dm.enabled is True
    assert default_cfg.dm.policy == "allowlist"
    assert default_cfg.dm.allow_from == []
    assert default_cfg.group.enabled is False

    agg_cfg = SignalConfig(
        enabled=True,
        phone_number="+10000000000",
        dm=SignalDMConfig(enabled=True, policy="allowlist", allow_from=["+1111", "+2222"]),
        group=SignalGroupConfig(enabled=True, policy="allowlist", allow_from=["+3333", "+1111"]),
    )
    assert set(agg_cfg.allow_from) >= {"+1111", "+2222", "+3333"}
    assert agg_cfg.allow_from.count("+1111") == 1

    wildcard_cfg = SignalConfig(
        enabled=True,
        phone_number="+10000000000",
        dm=SignalDMConfig(enabled=True, policy="open", allow_from=["*"]),
        group=SignalGroupConfig(enabled=True, policy="open", allow_from=[]),
    )
    assert "*" in wildcard_cfg.allow_from

    # Attachments directory resolution
    assert _make_channel()._signal_attachments_dir() == Path.home() / ".local/share/signal-cli/attachments"
    assert _make_channel(attachments_dir=str(tmp_path / "custom"))._signal_attachments_dir() == tmp_path / "custom"
    assert _make_channel(attachments_dir="~/signal-attachments")._signal_attachments_dir() == Path.home() / "signal-attachments"


@pytest.mark.asyncio
async def test_end_to_end_dm_and_group_bus_routing() -> None:
    async def noop_typing(chat_id):
        pass

    # 1. Open DM policy publishes to bus
    ch1 = _make_channel(dm_enabled=True, dm_policy="open")
    ch1._start_typing = noop_typing  # type: ignore[method-assign]
    pub1: list[InboundMessage] = []
    ch1.bus.publish_inbound = AsyncMock(side_effect=pub1.append)  # type: ignore[method-assign]
    await ch1._handle_receive_notification(_dm_envelope(source_number="+19995550001", message="hello"))
    assert len(pub1) == 1 and pub1[0].content == "hello" and pub1[0].sender_id == "+19995550001"

    # 2. Denied allowlist DM triggers pairing (both alone and with group_policy="open")
    for group_open in (False, True):
        ch2 = _make_channel(
            dm_enabled=True, dm_policy="allowlist", dm_allow_from=[],
            group_enabled=group_open, group_policy="open",
        )
        ch2._http = _FakeHTTPClient()  # type: ignore[assignment]
        ch2._start_typing = noop_typing  # type: ignore[method-assign]
        pub2: list[InboundMessage] = []
        ch2.bus.publish_inbound = AsyncMock(side_effect=pub2.append)  # type: ignore[method-assign]
        await ch2._handle_receive_notification(_dm_envelope(source_number="+19995550002", message="hello"))
        assert pub2 == []
        assert len(ch2._http.posts) == 1  # type: ignore[attr-defined]
        sent_text = ch2._http.posts[0]["json"]["params"]["message"]  # type: ignore[attr-defined]
        assert "pairing" in sent_text.lower() or "pair" in sent_text.lower()

    # 3. Open group policy publishes to bus
    ch3 = _make_channel(group_enabled=True, group_policy="open", require_mention=False)
    ch3._start_typing = noop_typing  # type: ignore[method-assign]
    pub3: list[InboundMessage] = []
    ch3.bus.publish_inbound = AsyncMock(side_effect=pub3.append)  # type: ignore[method-assign]
    await ch3._handle_receive_notification(_group_envelope(group_id="grp==", message="hello group"))
    assert len(pub3) == 1 and "hello group" in pub3[0].content


def test_inbound_policy_dm_group_mention_and_buffer() -> None:
    def call(
        ch: SignalChannel,
        *,
        sender_id: str = "+19995550001",
        sender_number: str = "+19995550001",
        group_id: str | None = None,
        is_group_message: bool = False,
        message_text: str = "hi",
        mentions: list | None = None,
        sender_name: str | None = "Alice",
        timestamp: int | None = 1000,
    ) -> tuple[bool, str]:
        return ch._check_inbound_policy(
            sender_id=sender_id, sender_number=sender_number, group_id=group_id,
            is_group_message=is_group_message, message_text=message_text,
            mentions=mentions or [], sender_name=sender_name, timestamp=timestamp,
        )

    assert call(_make_channel(dm_enabled=True, dm_policy="open")) == (True, "+19995550001")
    assert call(_make_channel(dm_enabled=False))[0] is False
    assert call(_make_channel(dm_policy="allowlist", dm_allow_from=["+12223334444"]), sender_id="+19995550001")[0] is False
    assert call(_make_channel(dm_policy="allowlist", dm_allow_from=["+19995550001"]), sender_id="+19995550001")[0] is True

    ch_dis_grp = _make_channel(group_enabled=False)
    assert call(ch_dis_grp, is_group_message=True, group_id="g1")[0] is False
    assert "g1" not in ch_dis_grp._group_buffers

    ch_grp = _make_channel(group_enabled=True, group_policy="open", phone_number="+10000000000", require_mention=True)
    allowed, chat_id = call(
        ch_grp, is_group_message=True, group_id="g1",
        message_text="hello @bot", mentions=[{"number": "+10000000000", "start": 6, "length": 4}],
    )
    assert allowed is True and chat_id == "g1"
    assert call(ch_grp, is_group_message=True, group_id="g1", message_text="plain talk")[0] is False
    assert call(ch_grp, is_group_message=True, group_id="g1", message_text="/help")[0] is True

    ch_buf = _make_channel(group_enabled=True, group_policy="open", require_mention=False)
    call(ch_buf, is_group_message=True, group_id="g1", message_text="first")
    call(ch_buf, is_group_message=True, group_id="g1", message_text="second")
    assert len(ch_buf._group_buffers["g1"]) == 2


@pytest.mark.asyncio
async def test_dm_receive_policies_allowlist_variants_and_pairing(monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. Open DM accepted
    ch, handled = _make_channel_with_capture(dm_enabled=True, dm_policy="open")
    await ch._handle_receive_notification(_dm_envelope(source_number="+19995550001", message="hi"))
    assert len(handled) == 1 and handled[0]["chat_id"] == "+19995550001" and handled[0]["content"] == "hi"

    # 2. Allowlist exact, wildcard, without-plus, with-plus, case-insensitive UUID, composite phone|uuid
    ch_exact, h_exact = _make_channel_with_capture(dm_enabled=True, dm_policy="allowlist", dm_allow_from=["+19995550001"])
    await ch_exact._handle_receive_notification(_dm_envelope(source_number="+19995550001"))
    assert len(h_exact) == 1

    ch_wild, h_wild = _make_channel_with_capture(dm_enabled=True, dm_policy="allowlist", dm_allow_from=["*"])
    await ch_wild._handle_receive_notification(_dm_envelope(source_number="+19995550001", message="wildcard DM"))
    assert len(h_wild) == 1 and h_wild[0]["content"] == "wildcard DM"

    ch_noplus, h_noplus = _make_channel_with_capture(dm_enabled=True, dm_policy="allowlist", dm_allow_from=["19995550001"])
    await ch_noplus._handle_receive_notification(_dm_envelope(source_number="+19995550001"))
    assert len(h_noplus) == 1

    ch_plus, h_plus = _make_channel_with_capture(dm_enabled=True, dm_policy="allowlist", dm_allow_from=["+19995550001"])
    no_plus_env = _dm_envelope(source_number="+19995550001", source_uuid=None)
    no_plus_env["envelope"]["sourceNumber"] = "19995550001"
    await ch_plus._handle_receive_notification(no_plus_env)
    assert len(h_plus) == 1

    uuid = "ABCDEF12-3456-7890-ABCD-EF1234567890"
    ch_uuid, h_uuid = _make_channel_with_capture(dm_enabled=True, dm_policy="allowlist", dm_allow_from=[uuid.lower()])
    await ch_uuid._handle_receive_notification(_dm_envelope(source_number="+19995550001", source_uuid=uuid))
    assert len(h_uuid) == 1

    composite = "+19995550001|1872ba20-f52a-4bad-b434-bf7f808c8b22"
    ch_comp, h_comp = _make_channel_with_capture(dm_enabled=True, dm_policy="allowlist", dm_allow_from=[composite])
    await ch_comp._handle_receive_notification(_dm_envelope(
        source_number="+19995550001", source_uuid="1872ba20-f52a-4bad-b434-bf7f808c8b22",
    ))
    assert len(h_comp) == 1

    # 3. Rejected DM triggers pairing; approved paired sender allowed without allowlist entry
    ch_rej, h_rej = _make_channel_with_capture(dm_enabled=True, dm_policy="allowlist", dm_allow_from=["+10000000001"])
    ch_rej._http = _FakeHTTPClient()  # type: ignore[assignment]
    await ch_rej._handle_receive_notification(_dm_envelope(source_number="+19995550002"))
    assert h_rej == [] and len(ch_rej._http.posts) == 1  # type: ignore[attr-defined]
    sent_text = ch_rej._http.posts[0]["json"]["params"]["message"]  # type: ignore[attr-defined]
    assert "pairing" in sent_text.lower() or "pair" in sent_text.lower()

    approved = {"+19995550002"}
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.signal.runtime.is_approved", lambda channel, sender_id: sender_id in approved)
        ch_paired = _make_channel(dm_enabled=True, dm_policy="allowlist", dm_allow_from=[])
        assert ch_paired.is_allowed("+19995550002") is True
        assert ch_paired.is_allowed("19995550002") is True
        assert ch_paired.is_allowed("+19995559999") is False

        # End-to-end paired DM delivers real message content through the bus
        bus_paired = MessageBus()
        published_paired: list[InboundMessage] = []

        async def record_paired(msg: InboundMessage) -> None:
            published_paired.append(msg)

        bus_paired.publish_inbound = record_paired  # type: ignore[method-assign]
        ch_paired_e2e = SignalChannel(
            SignalConfig(
                enabled=True,
                phone_number="+10000000000",
                dm=SignalDMConfig(enabled=True, policy="allowlist", allow_from=[]),
            ),
            bus_paired,
        )
        ch_paired_e2e._http = _FakeHTTPClient()  # type: ignore[assignment]
        await ch_paired_e2e._handle_receive_notification(
            _dm_envelope(source_number="+19995550002", message="hello paired")
        )
        assert len(published_paired) == 1
        assert published_paired[0].content == "hello paired"
        assert published_paired[0].chat_id == "+19995550002"

    # 4. group.allow_from=['*'] must not bypass DM allowlist or suppress DM pairing reply
    bus_denied = MessageBus()
    published_denied: list[InboundMessage] = []

    async def record_denied(msg: InboundMessage) -> None:
        published_denied.append(msg)

    bus_denied.publish_inbound = record_denied  # type: ignore[method-assign]
    ch_dm_denied = SignalChannel(
        SignalConfig(
            enabled=True,
            phone_number="+10000000000",
            dm=SignalDMConfig(enabled=True, policy="allowlist", allow_from=["+1111"]),
            group=SignalGroupConfig(enabled=True, policy="allowlist", allow_from=["*"]),
        ),
        bus_denied,
    )
    ch_dm_denied._http = _FakeHTTPClient()  # type: ignore[assignment]
    await ch_dm_denied._handle_receive_notification(
        _dm_envelope(source_number="+1888", message="unauthorized dm")
    )
    assert published_denied == []
    assert len(ch_dm_denied._http.posts) == 1  # type: ignore[attr-defined]
    sent_dm_text = ch_dm_denied._http.posts[0]["json"]["params"]["message"]  # type: ignore[attr-defined]
    assert "pairing" in sent_dm_text.lower() or "pair" in sent_dm_text.lower()


@pytest.mark.asyncio
async def test_dm_receive_ignored_envelopes_metadata_and_error_cleanup() -> None:
    # 1. Disabled DM and ignored notification types produce no messages
    ch_dis, h_dis = _make_channel_with_capture(dm_enabled=False)
    await ch_dis._handle_receive_notification(_dm_envelope(source_number="+19995550001"))
    assert h_dis == []

    ch, handled = _make_channel_with_capture(dm_enabled=True, dm_policy="open")
    for ignored in (
        _dm_envelope(reaction={"emoji": "👍", "targetTimestamp": 999}),
        _dm_envelope(message=""),
        {"envelope": {"sourceNumber": "+19995550001", "receiptMessage": {"when": 1234}}},
        {"envelope": {"sourceNumber": "+19995550001", "typingMessage": {"action": "STARTED"}}},
        {},
        {"envelope": {
            "sourceNumber": "+19995550001",
            "syncMessage": {"sentMessage": {"destination": "+19990000000", "message": "sent from other device"}},
        }},
        {"envelope": {"dataMessage": {"message": "ghost"}}},
    ):
        await ch._handle_receive_notification(ignored)
    assert handled == []

    # 2. Metadata and UUID sender_id variant forwarded
    await ch._handle_receive_notification(_dm_envelope(
        source_number="+19995550001", source_uuid="uuid-abc", source_name="Alice", timestamp=9999,
    ))
    assert len(handled) == 1
    meta = handled[0]["metadata"]
    assert meta["sender_name"] == "Alice" and meta["timestamp"] == 9999 and meta["is_group"] is False
    assert "+19995550001" in handled[0]["sender_id"] and "uuid-abc" in handled[0]["sender_id"]

    # 3. _stop_typing called when message handler raises
    ch_err = _make_channel(dm_enabled=True, dm_policy="open")
    typing_stopped: list[str] = []

    async def fail_handle(**kwargs):
        raise RuntimeError("boom")

    async def noop_typing(chat_id):
        pass

    async def record_stop(chat_id, **kwargs):
        typing_stopped.append(chat_id)

    ch_err._publish_policy_checked_message = fail_handle  # type: ignore[method-assign]
    ch_err._start_typing = noop_typing  # type: ignore[method-assign]
    ch_err._stop_typing = record_stop  # type: ignore[method-assign]
    await ch_err._handle_receive_notification(_dm_envelope(source_number="+19995550001"))
    assert "+19995550001" in typing_stopped


@pytest.mark.asyncio
async def test_group_receive_policies_context_metadata_and_commands() -> None:
    # 1. Disabled group and missing mention rejected
    ch_dis, h_dis = _make_channel_with_capture(group_enabled=False)
    await ch_dis._handle_receive_notification(_group_envelope(group_id="grp==", message="hi"))
    assert h_dis == []

    ch_req, h_req = _make_channel_with_capture(group_enabled=True, group_policy="open", require_mention=True)
    await ch_req._handle_receive_notification(_group_envelope(group_id="grp==", message="hey everyone"))
    assert h_req == []

    # Mention triggers response
    ch_req._remember_account_id_alias("+10000000000")
    await ch_req._handle_receive_notification(_group_envelope(
        group_id="grp==", message="\ufffc hello",
        mentions=[{"number": "+10000000000", "start": 0, "length": 1}],
    ))
    assert len(h_req) == 1

    # 2. Allowlist exact, wildcard, and rejected
    ch_allow, h_allow = _make_channel_with_capture(
        group_enabled=True, group_policy="allowlist", group_allow_from=["grp=="], require_mention=False,
    )
    await ch_allow._handle_receive_notification(_group_envelope(group_id="grp==", message="hi"))
    assert len(h_allow) == 1

    ch_wild, h_wild = _make_channel_with_capture(
        group_enabled=True, group_policy="allowlist", group_allow_from=["*"], require_mention=False,
    )
    await ch_wild._handle_receive_notification(_group_envelope(group_id="grp==", source_name="Alice", message="wildcard group"))
    assert len(h_wild) == 1 and "[Alice]: wildcard group" in h_wild[0]["content"]

    ch_deny, h_deny = _make_channel_with_capture(
        group_enabled=True, group_policy="allowlist", group_allow_from=["other=="], require_mention=True,
    )
    await ch_deny._handle_receive_notification(_group_envelope(group_id="grp==", message="hi"))
    assert h_deny == []

    # 3. Group v2 ID, sender prefix, context prepending, metadata, and bot alias learning
    ch_open, h_open = _make_channel_with_capture(group_enabled=True, group_policy="open", require_mention=False)
    await ch_open._handle_receive_notification(_group_envelope(group_id="grpV2==", message="hi", use_v2=True))
    assert len(h_open) == 1 and h_open[0]["chat_id"] == "grpV2=="
    assert h_open[0]["metadata"]["is_group"] is True and h_open[0]["metadata"]["group_id"] == "grpV2=="

    await ch_open._handle_receive_notification(_group_envelope(group_id="grp==", source_name="Alice", message="msg1"))
    await ch_open._handle_receive_notification(_group_envelope(group_id="grp==", source_name="Bob", message="msg2"))
    assert "[Alice]:" in h_open[1]["content"]
    assert "[Recent group messages for context:]" in h_open[2]["content"]
    assert "msg1" in h_open[2]["content"] and "[Bob]:" in h_open[2]["content"]

    await ch_open._handle_receive_notification(_dm_envelope(source_number="+10000000000", source_uuid="new-bot-uuid"))
    assert ch_open._id_matches_account("new-bot-uuid")

    # 4. Command forwarding in DM, group (bypasses mention requirement), and denied DM
    ch_cmd_dm, h_cmd_dm = _make_channel_with_capture(dm_enabled=True, dm_policy="open")
    await ch_cmd_dm._handle_receive_notification(_dm_envelope(source_number="+19995550001", message="/reset"))
    assert len(h_cmd_dm) == 1 and h_cmd_dm[0]["content"].strip() == "/reset"

    ch_cmd_grp, h_cmd_grp = _make_channel_with_capture(group_enabled=True, group_policy="open", require_mention=True)
    await ch_cmd_grp._handle_receive_notification(_group_envelope(
        source_number="+19995550001", group_id="grp==", message="/reset",
    ))
    assert len(h_cmd_grp) == 1 and "/reset" in h_cmd_grp[0]["content"]

    ch_cmd_deny, h_cmd_deny = _make_channel_with_capture(dm_enabled=False)
    await ch_cmd_deny._handle_receive_notification(_dm_envelope(source_number="+19995550001", message="/reset"))
    assert h_cmd_deny == []


@pytest.mark.asyncio
async def test_debounce_only_buffers_plain_signal_dms() -> None:
    channel = _make_channel(dm_enabled=True, dm_policy="open", group_enabled=True, require_mention=False)
    channel._start_typing = AsyncMock()
    channel.input_buffer = InputBuffer(channel.bus)
    channel.debounce_ms = 5000
    await channel._handle_receive_notification(_dm_envelope(message="draft a report"))
    assert channel.input_buffer.pending
    await channel._handle_receive_notification(_dm_envelope(message="/stop"))
    assert not channel.input_buffer.pending
    assert channel.bus.inbound.get_nowait().content == "/stop"
    for text in ("draft a report", "/stop"):
        await channel._handle_receive_notification(_group_envelope(source_name="Alice", message=text))
        assert channel.bus.inbound.get_nowait().content.endswith(f"[Alice]: {text}")


@pytest.mark.asyncio
async def test_lifecycle_start_stop_and_sse_receive_loop() -> None:
    # 1. start returns early when phone_number missing
    ch_missing = _make_channel(phone_number="")
    await ch_missing.start()
    assert ch_missing._running is False and ch_missing._http is None and ch_missing._sse_task is None

    # 2. SSE dispatches valid envelope, skips invalid JSON frames, errors on non-200 or missing client
    ch_sse = _make_channel()
    ch_sse._running = True
    captured: list[dict] = []

    async def capture(params):
        captured.append(params)

    ch_sse._handle_receive_notification = capture  # type: ignore[method-assign]
    ch_sse._http = _fake_streaming_client(['data: {"envelope":{"sourceNumber":"+19995550001"}}', ""])
    with pytest.raises(ConnectionError):
        await ch_sse._sse_receive_loop()
    assert captured == [{"envelope": {"sourceNumber": "+19995550001"}}]

    captured.clear()
    ch_sse._http = _fake_streaming_client([
        "data: this-is-not-json", "",
        'data: {"envelope":{"sourceNumber":"+1"}}', "",
    ])
    with pytest.raises(ConnectionError):
        await ch_sse._sse_receive_loop()
    assert captured == [{"envelope": {"sourceNumber": "+1"}}]

    ch_sse._http = _fake_streaming_client([], status_code=503)
    with pytest.raises(ConnectionError, match="status 503"):
        await ch_sse._sse_receive_loop()

    ch_sse._http = None
    with pytest.raises(RuntimeError, match="HTTP client not initialized"):
        await ch_sse._sse_receive_loop()

    # 3. stop cancels SSE task, closes HTTP client, and is safe without SSE task
    ch_stop = _make_channel()
    cancelled = False

    async def long_running():
        nonlocal cancelled
        try:
            await asyncio.sleep(9999)
        except asyncio.CancelledError:
            cancelled = True
            raise

    ch_stop._sse_task = asyncio.create_task(long_running())
    await asyncio.sleep(0)
    client = _FakeHTTPClient()
    ch_stop._http = client  # type: ignore[assignment]
    ch_stop._running = True
    await ch_stop.stop()
    assert cancelled and ch_stop._running is False and client.closed

    ch_safe = _make_channel()
    ch_safe._running = True
    await ch_safe.stop()
    assert ch_safe._running is False


@pytest.mark.asyncio
async def test_send_rpc_formatting_splitting_typing_and_errors() -> None:
    def make_send():
        ch = _make_channel()
        client = _FakeHTTPClient()
        ch._http = client  # type: ignore[assignment]
        return ch, client

    # 1. Plain text, DM recipient, group recipient, media attachments, empty skip
    ch, client = make_send()
    await ch.send(OutboundMessage(channel="signal", chat_id="+19995550001", content="hello"))
    assert len(client.posts) == 1
    assert client.posts[0]["json"]["method"] == "send"
    assert client.posts[0]["json"]["params"]["message"] == "hello"
    assert "recipient" in client.posts[0]["json"]["params"]

    await ch.send(OutboundMessage(channel="signal", chat_id="grp==", content="hi group"))
    assert "groupId" in client.posts[1]["json"]["params"]
    assert "recipient" not in client.posts[1]["json"]["params"]

    await ch.send(OutboundMessage(
        channel="signal", chat_id="+19995550001", content="see attachment", media=["/tmp/file.jpg"],
    ))
    assert client.posts[2]["json"]["params"].get("attachments") == ["/tmp/file.jpg"]

    before = len(client.posts)
    await ch.send(OutboundMessage(channel="signal", chat_id="+19995550001", content=""))
    assert len(client.posts) == before

    # 2. Markdown textStyle and split-message style rebasing
    ch_md, client_md = make_send()
    await ch_md.send(OutboundMessage(channel="signal", chat_id="+19995550001", content="**bold**"))
    assert any("BOLD" in s for s in client_md.posts[0]["json"]["params"].get("textStyle", []))

    ch_split, client_split = make_send()
    ch_split._MAX_MESSAGE_LEN = 12  # type: ignore[attr-defined]
    await ch_split.send(OutboundMessage(
        channel="signal", chat_id="+19995550001", content="**head** middle and **tail**",
    ))
    assert len(client_split.posts) >= 2
    bold_chunks = [
        p["json"]["params"] for p in client_split.posts
        if any("BOLD" in s for s in p["json"]["params"].get("textStyle", []))
    ]
    assert len(bold_chunks) >= 2
    for params in bold_chunks:
        chunk_text = params["message"]
        for entry in params["textStyle"]:
            s, ln, _ = entry.split(":", 2)
            assert int(s) + int(ln) <= len(chunk_text.encode("utf-16-le")) // 2

    # 3. Progress message preserves typing; final message stops typing
    ch_type, _ = make_send()
    stopped: list[str] = []

    async def record_stop(chat_id, **kwargs):
        stopped.append(chat_id)

    ch_type._stop_typing = record_stop  # type: ignore[method-assign]
    await ch_type.send(OutboundMessage(
        channel="signal", chat_id="+19995550001", content="working...",
        event=ProgressEvent(content="working..."),
    ))
    assert stopped == []
    await ch_type.send(OutboundMessage(channel="signal", chat_id="+19995550001", content="done"))
    assert "+19995550001" in stopped

    # 4. Daemon error raises, _send_request increments ID, disconnected raises
    ch_err = _make_channel()
    ch_err._http = _FakeHTTPClient(default_response={"error": {"message": "fail"}})  # type: ignore[assignment]
    with pytest.raises(RuntimeError, match="signal-cli send failed"):
        await ch_err.send(OutboundMessage(channel="signal", chat_id="+19995550001", content="hello"))

    ch_id, client_id = make_send()
    await ch_id._send_request("testMethod", {"key": "val"})
    await ch_id._send_request("testMethod", {"key": "val"})
    assert [p["json"]["id"] for p in client_id.posts] == [1, 2]

    with pytest.raises(RuntimeError, match="Not connected"):
        await _make_channel()._send_request("testMethod")
