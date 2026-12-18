from __future__ import annotations

import shlex
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from nanobot.bus.events import INBOUND_META_TRIGGER_CONTROL, InboundMessage
from nanobot.command.application import build_help_text, register_builtin_commands
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext, CommandRouter
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META, RuntimeContextBlock
from nanobot.triggers.local_store import LocalTriggerStore


@pytest.mark.asyncio
async def test_trigger_command_creates_session_bound_local_trigger(tmp_path: Path) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    store = LocalTriggerStore(tmp_path)
    loop = SimpleNamespace(workspace=tmp_path, local_trigger_store=store)
    msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-1",
        content="/trigger@nanobot_bot PR review",
        metadata={
            "webui": True,
            INBOUND_META_TRIGGER_CONTROL: True,
            RUNTIME_CONTEXT_INPUT_META: [
                RuntimeContextBlock(source="webui_automation_creation", content="Create a trigger")
            ],
            "webui_turn_id": "creation-turn",
            "remote": "client-address",
        },
    )
    ctx = CommandContext(
        msg=msg,
        session=None,
        key="websocket:chat-1",
        raw="/trigger@nanobot_bot PR review",
        loop=loop,
    )

    assert router.is_dispatchable_command("/trigger@nanobot_bot PR review") is True
    response = await router.dispatch(ctx)

    assert response is not None
    assert "Trigger created: PR review" in message_text(response)
    trigger = store.list_for_session("websocket:chat-1")[0]
    assert trigger.name == "PR review"
    assert trigger.origin_metadata == {"webui": True}
    assert trigger.channel == "websocket"
    assert trigger.chat_id == "chat-1"
    assert trigger.session_key == "websocket:chat-1"
    invocation = shlex.split(message_text(response).splitlines()[-1])
    assert invocation[:2] == ["nanobot", "trigger"]
    assert invocation[invocation.index("--workspace") + 1] == str(tmp_path)
    assert invocation[-2:] == [trigger.id, "message"]


@pytest.mark.parametrize(("channel", "metadata", "expected"), [
    ("telegram", {"message_thread_id": 5, "message_id": 17, "sender_name": "creator"}, {"message_thread_id": 5}),
    ("slack", {"slack": {"thread_ts": "5", "event": {"text": "private"}}}, {"slack": {"thread_ts": "5"}}),
    ("linear", {"linear": {"organization_id": "org", "oauth_client_id": "app"}}, {"linear": {"organization_id": "org"}}),
    ("matrix", {"thread_root_event_id": {"unexpected": "object"}, "thread_reply_to_event_id": "5"}, {"thread_reply_to_event_id": "5"}),
])
@pytest.mark.asyncio
async def test_trigger_command_binds_explicit_topic_session(
    tmp_path: Path, channel: str, metadata: dict[str, Any], expected: dict[str, Any],
) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    store = LocalTriggerStore(tmp_path)
    loop = SimpleNamespace(workspace=tmp_path, local_trigger_store=store)
    msg = InboundMessage(
        channel=channel, sender_id="user", chat_id="chat-1", content="/trigger PR review",
        session_key_override=f"{channel}:chat-1:topic:5", metadata=metadata,
    )
    ctx = CommandContext(
        msg=msg,
        session=None,
        key=msg.session_key,
        raw="/trigger PR review",
        loop=loop,
    )

    response = await router.dispatch(ctx)

    assert response is not None
    trigger = store.list_for_session(msg.session_key)[0]
    assert trigger.session_key == msg.session_key
    assert trigger.origin_metadata == expected
    assert trigger.id in message_text(response)
    assert store.list_for_session(f"{channel}:chat-1") == []


@pytest.mark.asyncio
async def test_trigger_create_storage_failure_returns_actionable_reply(tmp_path: Path) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    store = LocalTriggerStore(tmp_path)
    store.root.touch()  # The trigger directory cannot be created.
    msg = InboundMessage(
        channel="websocket", sender_id="user", chat_id="chat-1", content="/trigger Review",
        metadata={"webui": True, INBOUND_META_TRIGGER_CONTROL: True},
    )
    ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw=msg.content,
                         loop=SimpleNamespace(workspace=tmp_path, local_trigger_store=store))

    response = await router.dispatch(ctx)

    assert response is not None
    assert "could not save" in message_text(response).lower()
    assert "gateway log" in message_text(response).lower()
    assert not store.store_path.exists()


@pytest.mark.asyncio
async def test_trigger_command_without_name_returns_usage_only(tmp_path: Path) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    store = LocalTriggerStore(tmp_path)
    loop = SimpleNamespace(workspace=tmp_path, local_trigger_store=store)
    msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-1",
        content="/trigger@nanobot_bot",
        metadata={"webui": True},
    )
    ctx = CommandContext(
        msg=msg,
        session=None,
        key="websocket:chat-1",
        raw="/trigger@nanobot_bot",
        loop=loop,
    )

    response = await router.dispatch(ctx)

    assert response is not None
    assert "Usage: /trigger <name>" in message_text(response)
    assert store.list_for_session("websocket:chat-1") == []


def test_trigger_command_is_in_help_text() -> None:
    assert "/trigger <name>" in build_help_text()
