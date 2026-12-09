from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop, run_session
from nanobot.agent.turn_events import session_event_sink
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import ContextCompactionEvent
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.bus.session_events import (
    SessionNotificationEvent,
    TurnOutputEvent,
    TurnReplyEvent,
)
from nanobot.providers.base import GenerationSettings, LLMResponse


@pytest.mark.asyncio
async def test_agent_core_emits_pure_session_events_without_delivery_router(tmp_path: Path) -> None:
    """When no SessionDeliveryRouter is attached, core emits only session events and zero outbound."""
    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=0)
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Pure reply"))

    loop = make_agent_loop(
        bus=bus,
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        attach_delivery_router_to_bus=False,
    )

    replies: list[TurnReplyEvent] = []
    completions: list[TurnCompleted] = []
    outputs: list[TurnOutputEvent] = []
    notifications: list[SessionNotificationEvent] = []
    bus.subscribe(replies.append, TurnReplyEvent)
    bus.subscribe(completions.append, TurnCompleted)
    bus.subscribe(outputs.append, TurnOutputEvent)
    bus.subscribe(notifications.append, SessionNotificationEvent)

    msg = InboundMessage(channel="telegram", sender_id="alice", chat_id="42", content="hello")
    try:
        await run_session(loop, msg)
        assert bus.outbound.empty()
        assert len(replies) == 1
        assert replies[0].context.session_key == "telegram:42"
        assert replies[0].content == "Pure reply"
        assert len(completions) == 1
        assert completions[0].outcome == "completed"

        # Session metadata stays free of channel delivery snapshots.
        saved = await loop.sessions.state.read_header("telegram:42")
        assert saved is not None
        assert "_compaction_route" not in saved.metadata

        # Idle session notifications also emit purely on the event bus.
        sink = session_event_sink(bus, "telegram:42", generation=saved.generation)
        await sink.emit(ContextCompactionEvent("cmp-1", "succeeded"))
        assert bus.outbound.empty()
        assert len(notifications) == 1
        assert notifications[0].session_key == "telegram:42"
        assert notifications[0].event == ContextCompactionEvent("cmp-1", "succeeded")
    finally:
        await loop.aclose()
