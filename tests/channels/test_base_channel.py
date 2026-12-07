import builtins
from pathlib import Path
from types import SimpleNamespace

import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel


class _DummyChannel(BaseChannel):
    name = "dummy"
    _sent: list[OutboundMessage]

    def __init__(self, config, bus):
        super().__init__(config, bus)
        self._sent = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def send(self, msg: OutboundMessage) -> None:
        self._sent.append(msg)


def test_is_allowed_policy_and_pairing_fallback(monkeypatch) -> None:
    # Exact match required
    exact = _DummyChannel(SimpleNamespace(allow_from=["allow@email.com"]), MessageBus())
    assert exact.is_allowed("allow@email.com") is True
    assert exact.is_allowed("attacker|allow@email.com") is False

    # Dict allowFrom alias, empty list, None values, and wildcard
    for config, sender, expected in [
        ({"allowFrom": ["alice"]}, "alice", True),
        ({"allow_from": []}, "alice", False),
        ({"allow_from": None}, "alice", False),
        ({"allowFrom": None}, "alice", False),
        ({"allowFrom": ["*"]}, "anyone", True),
    ]:
        channel = _DummyChannel(config, MessageBus())
        assert channel.is_allowed(sender) is expected, (config, sender)

    # Pairing approval fallback
    pairing_channel = _DummyChannel({"allowFrom": []}, MessageBus())
    monkeypatch.setattr(
        "nanobot.channels.base.is_approved", lambda _ch, sid: sid == "paired"
    )
    assert pairing_channel.is_allowed("paired") is True
    assert pairing_channel.is_allowed("unknown") is False


@pytest.mark.asyncio
async def test_handle_message_authorization_and_bus_delivery(monkeypatch) -> None:
    # Group messages from unknown senders are ignored without sending pairing codes
    group_channel = _DummyChannel({"allowFrom": []}, MessageBus())
    await group_channel._handle_message(
        sender_id="stranger", chat_id="chat1", content="hello", is_dm=False
    )
    assert group_channel._sent == []

    # authorization_id allows without rewriting sender_id
    bus_allow = MessageBus()
    allow_channel = _DummyChannel({"allowFrom": ["group@g.us"]}, bus_allow)
    await allow_channel._handle_message(
        sender_id="member-lid",
        authorization_id="group@g.us",
        chat_id="group@g.us",
        content="hello",
    )
    msg = await bus_allow.consume_inbound()
    assert msg.sender_id == "member-lid"
    assert msg.chat_id == "group@g.us"

    # Disallowed authorization_id is rejected even if sender_id is allowed
    bus_deny = MessageBus()
    deny_channel = _DummyChannel({"allowFrom": ["member-lid"]}, bus_deny)
    await deny_channel._handle_message(
        sender_id="member-lid",
        authorization_id="other-group@g.us",
        chat_id="other-group@g.us",
        content="hello",
    )
    assert bus_deny.inbound_size == 0

    # Reports bus acceptance/denial and propagates publish_inbound failures
    bus_status = MessageBus()
    status_channel = _DummyChannel({"allowFrom": ["alice"]}, bus_status)
    monkeypatch.setattr("nanobot.channels.base.is_approved", lambda *_: False)
    assert await status_channel._handle_message("alice", "chat", "hello") is True
    assert await status_channel._handle_message("stranger", "chat", "hello") is False
    assert bus_status.inbound_size == 1

    async def fail(_message):
        raise RuntimeError("bus unavailable")

    monkeypatch.setattr(bus_status, "publish_inbound", fail)
    with pytest.raises(RuntimeError, match="bus unavailable"):
        await status_channel._handle_message("alice", "chat", "hello")


@pytest.mark.asyncio
async def test_handle_message_dm_pairing_events_and_transient_store_failure(
    tmp_path, monkeypatch
) -> None:
    from nanobot.pairing import store
    from nanobot.pairing.events import PairingChanged

    # 1. DM from unknown sender sends pairing code with metadata
    with monkeypatch.context() as mp:
        channel = _DummyChannel({"allowFrom": []}, MessageBus())
        mp.setattr(
            "nanobot.channels.base.generate_code", lambda _ch, sid, **_kwargs: "ABCD-EFGH"
        )
        delivered = await channel._handle_message(
            sender_id="stranger", chat_id="chat1", content="hello", is_dm=True
        )
        assert delivered is False
        assert len(channel._sent) == 1
        msg = channel._sent[0]
        assert "ABCD-EFGH" in msg.content
        assert msg.metadata.get("_pairing_code") == "ABCD-EFGH"

    # 2. DM publishes PairingChanged event without a file watcher
    with monkeypatch.context() as mp:
        mp.setattr(store, "_store_path", lambda: tmp_path / "events" / "pairing.json")
        bus = MessageBus()
        observed = []
        bus.subscribe(lambda _event: observed.append(store.list_pending()), PairingChanged)
        channel = _DummyChannel({"allowFrom": []}, bus)
        await channel._handle_message("alice", "dm", "hello", is_dm=True)
        await bus.drain()
        assert observed and observed[-1][0]["delivery_status"] == "sent"
        assert observed[-1][0]["code"] in channel._sent[0].content
        assert not store.is_approved("dummy", "alice")

    # 3. Unapproved DM during transient pairing.json read error must not wipe approvals
    with monkeypatch.context() as mp:
        path = tmp_path / "transient" / "pairing.json"
        mp.setattr(store, "_store_path", lambda: path)
        code = store.generate_code("dummy", "friend")
        store.approve_code(code)

        channel = _DummyChannel({"allowFrom": []}, MessageBus())
        real_open = builtins.open

        def flaky_open(file, mode="r", *args, **kwargs):
            try:
                same = Path(file) == path
            except TypeError:
                same = False
            if same and "r" in mode and "+" not in mode:
                raise PermissionError(13, "temporarily locked", str(path))
            return real_open(file, mode, *args, **kwargs)

        with mp.context() as m:
            m.setattr(builtins, "open", flaky_open)
            await channel._handle_message(
                sender_id="stranger", chat_id="chat1", content="hello", is_dm=True
            )

        assert channel._sent == []
        assert store.is_approved("dummy", "friend") is True
