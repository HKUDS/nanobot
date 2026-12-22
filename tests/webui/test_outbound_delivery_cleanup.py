from __future__ import annotations

import json
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

from websockets.asyncio.server import ServerConnection

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import StreamDeltaEvent, StreamEndEvent, TurnEndEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.reply_images import (
    _MAX_REPLY_IMAGE_STREAMS,
    ReplyImageStream,
    prepare_reply_images,
)
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.context_sources import PromptSource, PromptSourcesEvent
from nanobot.events import ModelRequestEvent
from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY
from nanobot.session.manager import SessionManager
from nanobot.webui.context_observer import _MAX_CONTEXT_STATES, ContextGraphObserver
from nanobot.webui.gateway_services import GatewayServices, build_gateway_services
from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY
from nanobot.webui.outbound_delivery import WebUIOutboundDelivery
from nanobot.webui.session_identity import (
    channel_session_chat_id,
    channel_session_key,
    webui_session_key,
)
from nanobot.webui.transcript import _MAX_TURN_SEQUENCES, WebUITranscriptRecorder


class _RecordingTransport:
    def __init__(self) -> None:
        self.connection = MagicMock(spec=ServerConnection)
        self.frames: list[dict[str, Any]] = []

    def webui_recipients(self, audience: object) -> tuple[ServerConnection, ...]:
        return (self.connection,)

    async def webui_send_raw(
        self,
        connection: ServerConnection,
        raw: str,
        *,
        label: str = "",
        on_sent: Callable[[], None] | None = None,
    ) -> None:
        self.frames.append(json.loads(raw))
        if on_sent:
            on_sent()


def _build_outbound(
    tmp_path: Path,
    sessions: SessionManager | None,
) -> tuple[WebUIOutboundDelivery, GatewayServices, _RecordingTransport]:
    gateway = build_gateway_services(
        config=WebSocketConfig(allow_from=["*"], websocket_requires_token=False),
        bus=MessageBus(),
        session_manager=sessions,
        static_dist_path=None,
        workspace_path=tmp_path,
        default_restrict_to_workspace=False,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    transport = _RecordingTransport()
    outbound = WebUIOutboundDelivery(
        transport,
        media=gateway.media,
        transcripts=gateway.transcripts,
        temporary_chats=gateway.temporary_chats,
        session_projection=gateway.session_projection,
    )
    return outbound, gateway, transport


async def test_external_channel_turn_completion_discards_context_graph(tmp_path: Path) -> None:
    outbound, gateway, transport = _build_outbound(tmp_path, sessions=None)
    chat_id = channel_session_chat_id("telegram:42")
    assert chat_id is not None
    assert channel_session_key(chat_id) == "telegram:42"
    metadata = {WEBUI_TURN_METADATA_KEY: "turn-ext-1"}
    source = PromptSource(tmp_path / "SOUL.md", "Be concise. [Guide](guide.md)")

    await outbound.deliver((OutboundMessage(
        "websocket", chat_id, "", metadata=metadata, event=PromptSourcesEvent(sources=(source,)),
    ),))
    await outbound.deliver((OutboundMessage(
        "websocket", chat_id, "partial", metadata=metadata, event=StreamDeltaEvent("partial", "s-1"),
    ),))
    await outbound.deliver((OutboundMessage(
        "websocket", chat_id, "", metadata=metadata,
        event=ModelRequestEvent("req-1", "run-1", 1, "started"),
    ),))

    assert any(key[0] == chat_id for key in outbound._context_graph._states)
    request_frame = next(frame for frame in transport.frames if frame["event"] == "model_request")
    assert {node["name"] for node in request_frame["context_graph"]["nodes"]} == {"SOUL.md", "guide.md"}

    await outbound.deliver((OutboundMessage(
        "websocket", chat_id, "", metadata=metadata, event=TurnEndEvent(),
    ),))

    assert not any(key[0] == chat_id for key in outbound._context_graph._states)
    assert not any(key[0] == chat_id for key in outbound._stream_text_buffers)
    assert not any(key[0] == chat_id for key in gateway.transcripts._turn_sequences)


async def test_temporary_webui_chat_retains_context_graph_until_discarded(tmp_path: Path) -> None:
    sessions = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "sessions")
    try:
        outbound, gateway, transport = _build_outbound(tmp_path, sessions=sessions)
        owner = object()
        chat_id = await gateway.temporary_chats.create(owner, trusted_webui=True)
        identity = sessions.state.peek_identity(webui_session_key(chat_id))
        assert identity is not None
        assert channel_session_key(chat_id) is None
        assert not gateway.temporary_chats.should_persist_transcript(chat_id)

        turn1_meta = {
            WEBUI_TURN_METADATA_KEY: "turn-1",
            HISTORY_GENERATION_METADATA_KEY: identity.generation,
        }
        source = PromptSource(tmp_path / "NOTES.md", "Temporary context [Ref](ref.md)")

        await outbound.deliver((OutboundMessage(
            "websocket", chat_id, "", metadata=turn1_meta, event=PromptSourcesEvent(sources=(source,)),
        ),))
        await outbound.deliver((OutboundMessage(
            "websocket", chat_id, "draft", metadata=turn1_meta, event=StreamDeltaEvent("draft", "s-1"),
        ),))
        await outbound.deliver((OutboundMessage(
            "websocket", chat_id, "", metadata=turn1_meta, event=TurnEndEvent(),
        ),))

        # Temporary WebUI chats retain in-memory context graph across completed turns until closed.
        assert any(key[0] == chat_id for key in outbound._context_graph._states)
        assert not any(key[0] == chat_id for key in outbound._stream_text_buffers)

        turn2_meta = {
            WEBUI_TURN_METADATA_KEY: "turn-2",
            HISTORY_GENERATION_METADATA_KEY: identity.generation,
        }
        await outbound.deliver((OutboundMessage(
            "websocket", chat_id, "", metadata=turn2_meta,
            event=ModelRequestEvent("req-2", "run-2", 1, "started"),
        ),))
        request_frames = [frame for frame in transport.frames if frame["event"] == "model_request"]
        assert {node["name"] for node in request_frames[-1]["context_graph"]["nodes"]} == {"NOTES.md", "ref.md"}

        gateway.transcripts.prepare_event(
            chat_id, {"event": "delta"}, metadata={WEBUI_TURN_METADATA_KEY: "aborted-turn"}, phase="answer",
        )
        gateway.transcripts.prepare_event(
            "other-chat", {"event": "delta"}, metadata={WEBUI_TURN_METADATA_KEY: "other-turn"}, phase="answer",
        )
        assert (chat_id, "aborted-turn") in gateway.transcripts._turn_sequences

        outbound.discard(chat_id)

        assert not any(key[0] == chat_id for key in outbound._context_graph._states)
        assert not any(key[0] == chat_id for key in gateway.transcripts._turn_sequences)
        assert ("other-chat", "other-turn") in gateway.transcripts._turn_sequences
    finally:
        await sessions.state.aclose()


async def test_context_graph_observer_lru_cap_evicts_oldest_entry(tmp_path: Path) -> None:
    observer = ContextGraphObserver(None)
    source = PromptSource(tmp_path / "SOUL.md", "Be concise.")

    for index in range(_MAX_CONTEXT_STATES):
        await observer.observe_prompt(f"chat-{index}", (source,), {}, persistent=False)

    assert len(observer._states) == _MAX_CONTEXT_STATES
    # Accessing chat-0 promotes it to MRU so chat-1 becomes the eviction victim.
    await observer.snapshot("chat-0", {}, persistent=False)
    await observer.observe_prompt("chat-overflow", (source,), {}, persistent=False)

    assert len(observer._states) == _MAX_CONTEXT_STATES
    assert ("chat-0", None) in observer._states
    assert ("chat-1", None) not in observer._states
    assert ("chat-overflow", None) in observer._states


def test_transcript_recorder_turn_sequences_lru_cap_and_discard() -> None:
    recorder = WebUITranscriptRecorder(None)

    for index in range(_MAX_TURN_SEQUENCES):
        event: dict[str, Any] = {"event": "delta"}
        recorder.prepare_event(
            f"chat-{index}", event, metadata={WEBUI_TURN_METADATA_KEY: "turn-0"}, phase="answer",
        )
        assert event["turn_seq"] == 1

    assert len(recorder._turn_sequences) == _MAX_TURN_SEQUENCES

    # Touching chat-0 refreshes its recency; inserting one more evicts chat-1.
    promoted: dict[str, Any] = {"event": "delta"}
    recorder.prepare_event(
        "chat-0", promoted, metadata={WEBUI_TURN_METADATA_KEY: "turn-0"}, phase="answer",
    )
    assert promoted["turn_seq"] == 2

    overflow: dict[str, Any] = {"event": "delta"}
    recorder.prepare_event(
        "chat-overflow", overflow, metadata={WEBUI_TURN_METADATA_KEY: "turn-0"}, phase="answer",
    )

    assert len(recorder._turn_sequences) == _MAX_TURN_SEQUENCES
    assert ("chat-0", "turn-0") in recorder._turn_sequences
    assert ("chat-1", "turn-0") not in recorder._turn_sequences
    assert ("chat-overflow", "turn-0") in recorder._turn_sequences

    recorder.prepare_event(
        "chat-0", {"event": "delta"}, metadata={WEBUI_TURN_METADATA_KEY: "turn-1"}, phase="answer",
    )
    recorder.discard("chat-0")

    assert ("chat-0", "turn-0") not in recorder._turn_sequences
    assert ("chat-0", "turn-1") not in recorder._turn_sequences
    assert ("chat-overflow", "turn-0") in recorder._turn_sequences


async def test_prepare_reply_images_caps_abandoned_streams_and_preserves_active(tmp_path: Path) -> None:
    streams: defaultdict[tuple[str, str | None], ReplyImageStream] = defaultdict(ReplyImageStream)

    for index in range(_MAX_REPLY_IMAGE_STREAMS):
        msg = OutboundMessage(
            "telegram", f"chat-{index}", "chunk ", event=StreamDeltaEvent("chunk ", f"s-{index}"),
        )
        await prepare_reply_images(msg, streams, tmp_path, tmp_path)

    assert len(streams) == _MAX_REPLY_IMAGE_STREAMS

    # Refresh chat-0 so it is preserved when an overflow stream arrives.
    await prepare_reply_images(
        OutboundMessage("telegram", "chat-0", "more", event=StreamDeltaEvent("more", "s-0")),
        streams, tmp_path, tmp_path,
    )
    await prepare_reply_images(
        OutboundMessage("telegram", "chat-overflow", "new", event=StreamDeltaEvent("new", "s-overflow")),
        streams, tmp_path, tmp_path,
    )

    assert len(streams) == _MAX_REPLY_IMAGE_STREAMS
    assert ("chat-0", "s-0") in streams
    assert ("chat-1", "s-1") not in streams
    assert ("chat-overflow", "s-overflow") in streams

    # A lone StreamEndEvent for an unknown key should not evict an active stream or leak.
    await prepare_reply_images(
        OutboundMessage("telegram", "chat-oneshot", "done", event=StreamEndEvent(stream_id="s-end")),
        streams, tmp_path, tmp_path,
    )
    assert ("chat-oneshot", "s-end") not in streams
    assert len(streams) == _MAX_REPLY_IMAGE_STREAMS

    # Ending an active stream removes it cleanly.
    await prepare_reply_images(
        OutboundMessage("telegram", "chat-0", "", event=StreamEndEvent(stream_id="s-0")),
        streams, tmp_path, tmp_path,
    )
    assert ("chat-0", "s-0") not in streams
    assert len(streams) == _MAX_REPLY_IMAGE_STREAMS - 1
