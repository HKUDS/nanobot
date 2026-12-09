import asyncio
import json
from copy import deepcopy
from dataclasses import asdict
from unittest.mock import AsyncMock, MagicMock

from agent.runner_helpers import failed_test_consolidator
from agent.session_helpers import attach_delivery_router
from nanobot.agent.progress_hook import AgentProgressHook
from nanobot.agent.runner import AgentRunner, AgentRunSpec
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.turn_events import TurnEventEmitter
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import StreamDeltaEvent, StreamEndEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.events import EventSink, ResponseSource, ResponseSourceEvent
from nanobot.providers.base import LLMProvider, LLMResponse, ProviderCallContext
from nanobot.providers.factory import make_provider, provider_signature
from nanobot.providers.fallback_provider import FallbackProvider
from nanobot.utils.llm_runtime import LLMRuntime
from nanobot.webui.transcript import WebUITranscriptRecorder


class AnswerProvider(LLMProvider):
    def __init__(self, name, text="answer", *, fail=False, chunks=()):
        super().__init__(provider_name=name)
        self.text, self.fail, self.chunks = text, fail, chunks

    def get_default_model(self):
        return "same-model"

    async def chat(self, **kwargs):
        return LLMResponse(
            content=self.text,
            finish_reason="error" if self.fail else "stop",
            error_status_code=401 if self.fail else None,
        )

    async def chat_stream(self, on_content_delta=None, **kwargs):
        if on_content_delta:
            for text in self.chunks:
                await asyncio.sleep(0)
                await on_content_delta(text)
        return await self.chat(**kwargs)


def delivery(chat="chat", *, streaming=True):
    bus = MessageBus()
    attach_delivery_router(bus)
    turn = TurnEventEmitter.for_turn(
        bus,
        InboundMessage(
            channel="websocket", sender_id="user", chat_id=chat, content="hello",
            metadata={"_wants_stream": streaming, "webui_turn_id": f"turn-{chat}"},
        ),
        f"websocket:{chat}",
        enable_stream=streaming,
    )
    return bus, turn


async def test_fallback_candidate_delivery_replay_and_call_scoping(history, tmp_path, monkeypatch):
    # Actual candidate delivery and replay across streaming modes and failure counts
    for streaming in (False, True):
        for failures in (0, 1, 2, 3):
            case_dir = tmp_path / f"delivery_{int(streaming)}_{failures}"
            case_dir.mkdir()
            chat = f"chat-{int(streaming)}-{failures}"
            session_key = f"websocket:{chat}"
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.config.paths.get_data_dir", lambda d=case_dir: d)
                bus, turn = delivery(chat, streaming=streaming)
                candidates = [AnswerProvider(
                    f"provider-{i}", fail=i < failures,
                    chunks=("answer",) if streaming and i >= failures else (),
                ) for i in range(3)]
                fallback = FallbackProvider(
                    candidates[0], [ModelPresetConfig(model="same-model")] * 2,
                    lambda _: candidates.pop(1), fallback_preset_names=["backup-one", "backup-two"],
                )

                async def delta(text, *, _turn=turn):
                    await _turn.events.emit(StreamDeltaEvent(text))

                result = await fallback.chat_stream_with_retry(
                    messages=[{"role": "user", "content": "hello"}],
                    model="same-model", on_content_delta=delta if streaming else None,
                    provider_context=ProviderCallContext(events=turn.events, response_preset="chosen"),
                )
                if streaming:
                    await turn.events.emit(StreamEndEvent())
                else:
                    turn.record_stop_reason("error" if result.finish_reason == "error" else "completed")
                    await turn.complete(OutboundMessage(
                        channel="websocket", chat_id=chat, content=result.content or "",
                    ), publish_completion=False)
                records = []
                recorder = WebUITranscriptRecorder(None)
                while not bus.outbound.empty():
                    msg = bus.outbound.get_nowait()
                    if msg.event is not None and not isinstance(msg.event, StreamDeltaEvent | StreamEndEvent):
                        continue
                    record = {
                        "event": "stream_end" if isinstance(msg.event, StreamEndEvent) else
                            "delta" if isinstance(msg.event, StreamDeltaEvent) else "message",
                        "text": "answer" if isinstance(msg.event, StreamEndEvent) and failures < 3 else msg.content,
                    }
                    recorder.prepare_event(chat, record, metadata=msg.metadata, phase="answer", include_source=True)
                    records.append(record)
                for record in (r for r in records if r["event"] != "delta"):
                    history.append(session_key, record)
                replay = history.build(session_key)
                ctx = f"streaming={streaming}, failures={failures}"
                if failures == 3:
                    assert all(not r.get("response_sources") for r in records), ctx
                    if replay is not None:
                        replayed_answers = [
                            event for event in replay["events"]
                            if event["event"] in {"message", "stream_end"}
                        ]
                        assert all(not event.get("response_sources") for event in replayed_answers), ctx
                else:
                    assert replay is not None, ctx
                    replayed_answers = [
                        event for event in replay["events"]
                        if event["event"] in {"message", "stream_end"}
                    ]
                    expected = [{"provider": f"provider-{failures}", "model": "same-model",
                                 "preset": ["chosen", "backup-one", "backup-two"][failures],
                                 "fallback": failures > 0}]
                    assert all(r.get("response_sources") == expected for r in records), ctx
                    assert replayed_answers[-1]["response_sources"] == expected, ctx

    # Fallback flag is call-scoped even when provider, model, and preset match
    seen = []

    async def publish_source(event):
        if isinstance(event, ResponseSourceEvent) and event.source is not None:
            seen.append(event.source)

    primary = AnswerProvider("openai", fail=True)
    provider = FallbackProvider(
        primary, [ModelPresetConfig(model="same-model")], lambda _: AnswerProvider("openai"),
        fallback_preset_names=["chosen"],
    )
    context = ProviderCallContext(events=EventSink(publish_source), response_preset="chosen")
    await provider.chat_with_retry(messages=[], provider_context=context)
    primary.fail = False
    await provider.chat_with_retry(messages=[], provider_context=context)
    assert seen == [
        ResponseSource("openai", "same-model", "chosen", fallback=True),
        ResponseSource("openai", "same-model", "chosen", fallback=False),
    ]

    # Auxiliary calls without a response preset do not publish response identity
    aux_seen = []

    async def publish_all(event):
        aux_seen.append(event)

    await AnswerProvider("auxiliary").chat_stream_with_retry(
        messages=[], provider_context=ProviderCallContext(events=EventSink(publish_all)),
    )
    assert not any(isinstance(event, ResponseSourceEvent) for event in aux_seen)

    # Unnamed fallback does not borrow the primary preset
    bus, turn = delivery("unnamed-fallback")
    unnamed_provider = FallbackProvider(
        AnswerProvider("openai", fail=True), [ModelPresetConfig(model="grok")],
        lambda _: AnswerProvider("xai", chunks=("answer",)),
    )

    async def unnamed_delta(text):
        await turn.events.emit(StreamDeltaEvent(text))

    await unnamed_provider.chat_stream_with_retry(
        messages=[], on_content_delta=unnamed_delta,
        provider_context=ProviderCallContext(events=turn.events, response_preset="primary"),
    )
    await turn.events.emit(StreamEndEvent())
    while not bus.outbound.empty():
        assert not bus.outbound.get_nowait().metadata.get("response_sources")

    # Factory captures preset names even when models and settings are identical
    config = Config.model_validate({
        "agents": {"defaults": {"modelPreset": "primary", "fallbackModels": ["backup"]}},
        "modelPresets": {name: {"provider": "openai", "model": "same-model"}
                         for name in ("primary", "backup", "renamed")},
        "providers": {"openai": {"apiKey": "test-only"}},
    })
    before = provider_signature(config)
    built = make_provider(config)
    config.agents.defaults.fallback_models = ["renamed"]
    assert provider_signature(config) != before
    assert built._fallback_preset_names == ("backup",)
    assert make_provider(config)._fallback_preset_names == ("renamed",)


async def test_attribution_does_not_change_provider_requests():
    for with_tools in (False, True):
        for with_images, image_error in ((False, False), (True, False), (True, True)):
            for fallback in (False, True):
                ctx = f"tools={with_tools}, images={with_images}, image_error={image_error}, fallback={fallback}"
                requests = []

                class CapturingProvider(AnswerProvider):
                    async def chat(self, **kwargs):
                        requests.append((self.provider_name, deepcopy({
                            key: value for key, value in kwargs.items() if not key.startswith("on_")
                        })))
                        if image_error and len(requests) == 1:
                            return LLMResponse(content="Images unsupported", finish_reason="error",
                                               error_status_code=400)
                        return await super().chat(**kwargs)

                messages = [{"role": "system", "content": "Stable system prompt"},
                            {"role": "user", "content": "Hello"}]
                if with_images:
                    messages[-1]["content"] = [
                        {"type": "text", "text": "Hello"},
                        {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
                    ]
                tools = [{"type": "function", "function": {"name": "test_tool", "parameters": {
                    "type": "object", "properties": {},
                }}}] if with_tools else None
                original = deepcopy(messages)
                results = []
                for preset in (None, "primary"):
                    requests.clear()
                    provider = FallbackProvider(
                        CapturingProvider("primary", fail=fallback),
                        [ModelPresetConfig(model="same-model")], lambda _: CapturingProvider("backup"),
                        fallback_preset_names=["backup"],
                    )
                    result = await provider.chat_stream_with_retry(
                        messages=deepcopy(messages), tools=tools, model="same-model",
                        provider_context=ProviderCallContext(events=EventSink(AsyncMock()), response_preset=preset),
                    )
                    assert result.content == ("Images unsupported" if image_error else "answer"), ctx
                    assert result.finish_reason == ("error" if image_error else "stop"), ctx
                    assert len(requests) == (1 if image_error else 1 + int(fallback)), ctx
                    assert all(request["messages"] == original for _, request in requests), ctx
                    if image_error:
                        assert result.error_status_code == 400, ctx
                    results.append(deepcopy(requests))
                assert results[0] == results[1], ctx
                assert messages == original, ctx


async def test_turn_segments_concurrency_and_runner_timeout_recovery():
    # Synthetic final text does not inherit an earlier model in streaming or non-streaming mode
    for streaming in (False, True):
        bus, turn = delivery(f"synthetic-{int(streaming)}", streaming=streaming)
        await turn.events.emit(ResponseSourceEvent(ResponseSource("openai", "gpt", "codex"), "Working"))
        if streaming:
            await turn.events.emit(StreamDeltaEvent("Reached the iteration limit"))
            await turn.events.emit(StreamEndEvent())
        else:
            await turn.complete(
                OutboundMessage(channel="websocket", chat_id=f"synthetic-{int(streaming)}", content="Reached the iteration limit"),
                publish_completion=False,
            )
        while not bus.outbound.empty():
            assert not bus.outbound.get_nowait().metadata.get("response_sources"), f"streaming={streaming}"

    # Concurrent calls and segments keep independent snapshots
    async def run(chat, preset):
        bus, turn = delivery(chat)

        async def delta(text):
            await turn.events.emit(StreamDeltaEvent(text))

        await AnswerProvider("openai", chunks=("one", "two")).chat_stream_with_retry(
            messages=[], on_content_delta=delta,
            provider_context=ProviderCallContext(events=turn.events, response_preset=preset),
        )
        await turn.events.emit(StreamEndEvent())
        return [bus.outbound.get_nowait() for _ in range(bus.outbound.qsize())]

    left, right = await asyncio.gather(run("left", "writer"), run("right", "reviewer"))
    assert {m.metadata["response_sources"][0]["preset"] for m in left if isinstance(m.event, StreamDeltaEvent | StreamEndEvent)} == {"writer"}
    assert {m.metadata["response_sources"][0]["preset"] for m in right if isinstance(m.event, StreamDeltaEvent | StreamEndEvent)} == {"reviewer"}

    # Merged segments keep all actual sources and unknown text is not mislabeled
    bus, turn = delivery("merged")
    a = ResponseSource("openai", "a", "writer")
    b = ResponseSource("xai", "b", "reviewer", fallback=True)
    for source in (a, b):
        await turn.events.emit(ResponseSourceEvent(source))
        await turn.events.emit(StreamDeltaEvent("text"))
        await turn.events.emit(StreamEndEvent(resuming=True, merge_next=True))
    assert bus.outbound.get_nowait().metadata["response_sources"] == [asdict(a)]
    bus.outbound.get_nowait()
    assert bus.outbound.get_nowait().metadata["response_sources"] == [asdict(a), asdict(b)]
    bus.outbound.get_nowait()
    await turn.events.emit(ResponseSourceEvent(None))
    await turn.events.emit(StreamDeltaEvent("unattributed text"))
    await turn.events.emit(StreamEndEvent())
    assert bus.outbound.get_nowait().metadata["response_sources"] == []
    assert bus.outbound.get_nowait().metadata["response_sources"] == []
    await turn.events.emit(ResponseSourceEvent(b))
    await turn.events.emit(StreamDeltaEvent("new segment"))
    assert bus.outbound.get_nowait().metadata["response_sources"] == [asdict(b)]

    # Runner records each provider when streaming times out and recovers via fallback
    class StalledProvider(AnswerProvider):
        _CHAT_RETRY_DELAYS = ()

        async def chat(self, **kwargs):
            return LLMResponse(content="stalled", finish_reason="error", error_kind="timeout")

    bus, turn = delivery("timeout-recovery")
    primary = StalledProvider("openai_codex", chunks=("Partial answer",))
    backup = AnswerProvider("xai", text="Recovered answer", chunks=("Recovered answer",))
    provider = FallbackProvider(primary, [ModelPresetConfig(model="grok")], lambda _: backup,
                                fallback_preset_names=["grok"])
    runtime = LLMRuntime.capture(provider, "gpt", context_window_tokens=32_000, model_preset="codex")
    result = await AgentRunner().run(AgentRunSpec(
        initial_messages=[{"role": "user", "content": "hello"}], tools=ToolRegistry(),
        runtime=runtime, max_iterations=2, max_tool_result_chars=4096,
        session_key="websocket:timeout-recovery", events=turn.events,
        hook=AgentProgressHook(turn.events, streaming=True),
        consolidate_history=failed_test_consolidator,
    ))
    assert result.final_content == "Recovered answer"
    outgoing = [bus.outbound.get_nowait() for _ in range(bus.outbound.qsize())]
    ends = [msg for msg in outgoing if isinstance(msg.event, StreamEndEvent)]
    assert [m.metadata["response_sources"][0]["preset"] for m in ends if m.metadata["response_sources"]] == ["codex", "grok"]
    assert [m.metadata["response_sources"][0]["fallback"] for m in ends if m.metadata["response_sources"]] == [False, True]
    assert len({m.event.stream_id for m in ends}) == len(ends)
    assert all("response_sources" not in message for message in result.messages)


async def test_websocket_wire_and_history_replay_preserve_and_sanitize_sources(history, tmp_path, monkeypatch):
    # Legacy history and malformed identity records are sanitized without guessing
    legacy_dir = tmp_path / "legacy"
    legacy_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: legacy_dir)
        records = [
            {"event": "message", "text": "legacy"},
            {"event": "message", "text": "invalid", "response_sources": [{"model": "gpt"}]},
            {"event": "message", "text": "recorded", "response_sources": [
                {"provider": "xai", "model": "grok", "preset": "old name", "api_key": "never expose"},
            ]},
            {"event": "message", "text": "invalid flag", "response_sources": [
                {"provider": "xai", "model": "grok", "preset": "old name", "fallback": "true"},
            ]},
        ]
        for record in records:
            history.append("websocket:source-history", record)
        replay = history.build("websocket:source-history")
        assert replay is not None
        events = replay["events"]
        assert "response_sources" not in events[0]
        assert events[1]["response_sources"] == []
        expected = [{"provider": "xai", "model": "grok", "preset": "old name", "fallback": False}]
        assert events[2]["response_sources"] == expected
        assert events[3]["response_sources"] == expected

    # WebSocket wire frames and disk replay preserve sources across persistent and temporary chats
    for temporary in (False, True):
        case_dir = tmp_path / f"wire_{int(temporary)}"
        case_dir.mkdir()
        chat_id = f"source-chat-{int(temporary)}"
        session_key = f"websocket:{chat_id}"
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.paths.get_data_dir", lambda d=case_dir: d)
            gateway = MagicMock()
            gateway.media.rewrite_local_markdown_images.side_effect = lambda text: text
            gateway.transcripts = WebUITranscriptRecorder(history.sessions)
            gateway.temporary_chats.should_persist_transcript = lambda _, _t=temporary: not _t
            channel = WebSocketChannel({"allowFrom": ["*"]}, MessageBus(), gateway=gateway)
            generation, _ = await history.sessions.state.open_with_metadata(session_key, {})
            channel._safe_send_to = AsyncMock()
            channel._subs[chat_id] = {MagicMock()}
            sources = [{"provider": "xai", "model": "grok", "preset": "snapshot name", "fallback": True}]
            metadata = {"webui_turn_id": "source-turn", "response_sources": sources, "_history_generation": generation}
            await channel.send_delta(chat_id, "Hello", metadata, stream_id="s")
            await channel.send_delta(chat_id, "", metadata, stream_id="s", stream_end=True)
            frames = [json.loads(call.args[1]) for call in channel._safe_send_to.call_args_list]
            assert [frame["event"] for frame in frames] == ["delta", "stream_end"], f"temporary={temporary}"
            assert all(frame["response_sources"] == sources for frame in frames), f"temporary={temporary}"
            if temporary:
                assert history.read(session_key) == []
            else:
                sources[0]["preset"] = "renamed later"
                replay = history.build(session_key)
                assert replay is not None
                end = next(e for e in replay["events"] if e["event"] == "stream_end")
                assert end["response_sources"][0]["preset"] == "snapshot name"
                assert end["response_sources"][0]["fallback"] is True
