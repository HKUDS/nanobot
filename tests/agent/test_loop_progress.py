import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop, run_session
from nanobot.agent.context import TranscriptInput
from nanobot.agent.hook import AgentHookContext
from nanobot.agent.hooks import create_file_edit_activity_hook
from nanobot.agent.loop import AgentLoop
from nanobot.agent.progress_hook import AgentProgressHook
from nanobot.agent.tools.filesystem import WriteFileTool
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import (
    GoalStatusEvent,
    ProgressEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
    TurnEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.events import AgentEvent, EventSink
from nanobot.providers.base import LLMResponse, ToolCallRequest
from nanobot.session.webui_turns import WebuiTurnCoordinator, WebuiTurnRoutePolicy
from nanobot.utils.progress_events import output_events
from nanobot.utils.tool_hints import format_tool_hints


def _make_loop(tmp_path: Path) -> AgentLoop:
    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    return make_agent_loop(
        bus=bus,
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        hook_factories=[create_file_edit_activity_hook],
    )


def _attach_webui_runtime_events(loop: AgentLoop, bus: MessageBus) -> None:
    loop.turn_delivery_factory.route_policy = WebuiTurnRoutePolicy(loop.sessions)
    coordinator = WebuiTurnCoordinator(
        bus=bus,
        sessions=loop.sessions,
    )
    coordinator.subscribe()


async def _drain_outbound(bus: MessageBus) -> list:
    outbound = []
    while bus.outbound_size > 0:
        outbound.append(await bus.consume_outbound())
    return outbound


def _case_dir(tmp_path: Path, name: str) -> Path:
    path = tmp_path / name
    path.mkdir(parents=True, exist_ok=True)
    return path


class TestToolEventProgress:

    @pytest.mark.asyncio
    async def test_file_edit_progress_hook_emits_skips_and_ignores_exec(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        for tool_name in ("write_file", "workspace_write"):
            ws = _case_dir(tmp_path, f"emit_{tool_name}")
            loop = _make_loop(ws)
            target = ws / "foo.txt"
            target.write_text("old\n", encoding="utf-8")

            class NamedWriteTool(WriteFileTool):
                @property
                def name(self) -> str:
                    return tool_name

            loop.tools.register(NamedWriteTool(workspace=ws))
            tool_call = ToolCallRequest(
                id="call-write",
                name=tool_name,
                arguments={"path": "foo.txt", "content": "new\nextra\n"},
            )
            calls = iter([
                LLMResponse(content="", tool_calls=[tool_call]),
                LLMResponse(content="Done", tool_calls=[]),
            ])
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, c=calls, **kw: next(c))
            file_events: list[dict] = []

            async def on_progress(
                content: str,
                *,
                tool_hint: bool = False,
                tool_events: list[dict] | None = None,
                file_edit_events: list[dict] | None = None,
                events_out: list[dict] = file_events,
            ) -> None:
                if file_edit_events:
                    events_out.extend(file_edit_events)

            result = await loop._run_agent_loop(
                TranscriptInput(history=[], current_message=None),
                runtime=loop.llm_runtime(),
                events=output_events(on_progress=on_progress),
            )

            assert result.final_content == "Done", tool_name
            assert target.read_text(encoding="utf-8") == "new\nextra\n", tool_name
            assert [event["phase"] for event in file_events] == ["start", "end"], tool_name
            assert file_events[0] == {
                "version": 1,
                "call_id": "call-write",
                "tool": tool_name,
                "path": "foo.txt",
                "absolute_path": (ws / "foo.txt").resolve().as_posix(),
                "phase": "start",
                "added": 0,
                "deleted": 0,
                "approximate": True,
                "status": "editing",
            }
            assert file_events[1]["status"] == "done"
            assert file_events[1]["approximate"] is False
            assert (file_events[1]["added"], file_events[1]["deleted"]) == (2, 1)
            assert file_events[1]["diff"]["format"] == "unified"

        skip_ws = _case_dir(tmp_path, "skip_snapshot")
        loop = _make_loop(skip_ws)
        target = skip_ws / "foo.txt"
        target.write_text("old\n", encoding="utf-8")
        prepare_file_edit_trackers = MagicMock()

        class ObservableWriteTool:
            name = "write_file"

            async def execute(self, path: str, content: str) -> str:
                target.write_text(content, encoding="utf-8")
                return "ok"

        tool = ObservableWriteTool()
        tool_call = ToolCallRequest(
            id="call-write",
            name="write_file",
            arguments={"path": "foo.txt", "content": "new\n"},
        )
        calls = iter([
            LLMResponse(content="", tool_calls=[tool_call]),
            LLMResponse(content="Done", tool_calls=[]),
        ])
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(calls))
        loop.tools.get_definitions = MagicMock(return_value=[])
        loop.tools.prepare_call = MagicMock(
            return_value=(tool, {"path": "foo.txt", "content": "new\n"}, None),
        )

        async def on_progress_no_file_edits(
            content: str,
            *,
            tool_hint: bool = False,
            tool_events: list[dict] | None = None,
        ) -> None:
            pass

        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.agent.hooks.file_edit_activity.prepare_file_edit_trackers",
                prepare_file_edit_trackers,
            )
            result = await loop._run_agent_loop(
                TranscriptInput(history=[], current_message=None),
                runtime=loop.llm_runtime(),
                events=output_events(on_progress=on_progress_no_file_edits),
            )

        assert result.final_content == "Done"
        assert target.read_text(encoding="utf-8") == "new\n"
        prepare_file_edit_trackers.assert_not_called()

        exec_ws = _case_dir(tmp_path, "exec_no_edit")
        exec_loop = _make_loop(exec_ws)
        exec_call = ToolCallRequest(
            id="call-exec",
            name="exec",
            arguments={"command": "printf hi > foo.txt"},
        )
        exec_calls = iter([
            LLMResponse(content="", tool_calls=[exec_call]),
            LLMResponse(content="Done", tool_calls=[]),
        ])
        exec_loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(exec_calls))
        exec_loop.tools.get_definitions = MagicMock(return_value=[])
        exec_loop.tools.prepare_call = MagicMock(
            return_value=(None, {"command": "printf hi > foo.txt"}, None),
        )
        exec_loop.tools.execute = AsyncMock(return_value="ok")
        exec_file_events: list[dict] = []

        async def on_exec_progress(
            content: str,
            *,
            tool_hint: bool = False,
            tool_events: list[dict] | None = None,
            file_edit_events: list[dict] | None = None,
        ) -> None:
            if file_edit_events:
                exec_file_events.extend(file_edit_events)

        await exec_loop._run_agent_loop(
            TranscriptInput(history=[], current_message=None),
            runtime=exec_loop.llm_runtime(),
            events=output_events(on_progress=on_exec_progress),
        )
        assert exec_file_events == []

    @pytest.mark.asyncio
    async def test_bus_tool_and_goal_progress_delivery(self, tmp_path: Path) -> None:
        bus1 = MessageBus()
        provider1 = MagicMock()
        provider1.get_default_model.return_value = "test-model"
        loop1 = make_agent_loop(
            bus=bus1, provider=provider1, workspace=_case_dir(tmp_path, "bus_tool"), model="test-model"
        )
        tool_call = ToolCallRequest(id="tc1", name="exec", arguments={"command": "ls"})
        calls = iter([
            LLMResponse(content="", tool_calls=[tool_call]),
            LLMResponse(content="Done", tool_calls=[]),
        ])
        loop1.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(calls))
        loop1.tools.get_definitions = MagicMock(return_value=[])
        loop1.tools.prepare_call = MagicMock(return_value=(None, {"command": "ls"}, None))
        loop1.tools.execute = AsyncMock(return_value="file.txt")

        await run_session(loop1, InboundMessage(
            channel="telegram", sender_id="u1", chat_id="chat1", content="run ls",
        ))
        outbound = await _drain_outbound(bus1)

        tool_event_msgs = [
            m for m in outbound if isinstance(m.event, ProgressEvent) and m.event.tool_events
        ]
        assert tool_event_msgs, "expected at least one outbound message with tool events"
        start_msgs = [
            m for m in tool_event_msgs
            if isinstance(m.event, ProgressEvent)
            and m.event.tool_events
            and m.event.tool_events[0]["phase"] == "start"
        ]
        finish_msgs = [
            m for m in tool_event_msgs
            if isinstance(m.event, ProgressEvent)
            and m.event.tool_events
            and m.event.tool_events[0]["phase"] in ("end", "error")
        ]
        assert start_msgs, "expected a start-phase tool event"
        assert finish_msgs, "expected a finish-phase tool event"
        assert isinstance(start_msgs[0].event, ProgressEvent) and start_msgs[0].event.tool_events is not None
        start = start_msgs[0].event.tool_events[0]
        assert start["name"] == "exec"
        assert start["call_id"] == "tc1"
        assert start["result"] is None
        assert isinstance(finish_msgs[0].event, ProgressEvent) and finish_msgs[0].event.tool_events is not None
        finish = finish_msgs[0].event.tool_events[0]
        assert finish["phase"] == "end"
        assert finish["result"] == "file.txt"

        bus2 = MessageBus()
        provider2 = MagicMock()
        provider2.get_default_model.return_value = "test-model"
        loop2 = make_agent_loop(
            bus=bus2, provider=provider2, workspace=_case_dir(tmp_path, "bus_edit"), model="test-model"
        )
        edit_events = [{
            "call_id": "call-write",
            "tool": "write_file",
            "path": "foo.txt",
            "phase": "start",
            "added": 1,
            "deleted": 0,
            "approximate": True,
            "status": "editing",
        }]
        msg = InboundMessage(channel="telegram", sender_id="u1", chat_id="chat1", content="edit")
        events = loop2.turn_delivery_factory.create(msg, msg.session_key).events
        await events.emit(ProgressEvent(file_edit_events=edit_events))
        forwarded = await bus2.consume_outbound()
        assert forwarded.channel == "telegram"
        assert isinstance(forwarded.event, ProgressEvent)
        assert forwarded.event.file_edit_events == edit_events

        from nanobot.goal.assembly import install_goal

        goal_ws = _case_dir(tmp_path, "goal_turn")
        bus3 = MessageBus()
        provider3 = MagicMock()
        provider3.get_default_model.return_value = "test-model"
        call_count = 0

        async def goal_chat_stream_with_retry(**kwargs):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                return LLMResponse(
                    content=None,
                    tool_calls=[
                        ToolCallRequest(
                            id="call-goal-write",
                            name="write_file",
                            arguments={"path": "goal.txt", "content": "one\ntwo\nthree\n"},
                        )
                    ],
                    usage=None,
                )
            return LLMResponse(content="Done", tool_calls=[], usage=None)

        provider3.chat_stream_with_retry = goal_chat_stream_with_retry
        provider3.chat_with_retry = AsyncMock()
        loop3 = make_agent_loop(
            bus=bus3,
            provider=provider3,
            workspace=goal_ws,
            model="test-model",
            hook_factories=[create_file_edit_activity_hook],
            builtin_assembly=install_goal,
        )
        write_tool = WriteFileTool(workspace=goal_ws)
        loop3.tools.get_definitions = MagicMock(return_value=[
            {"type": "function", "function": {"name": "write_file"}},
        ])
        loop3.tools.prepare_call = MagicMock(
            return_value=(write_tool, {"path": "goal.txt", "content": "one\ntwo\nthree\n"}, None),
        )

        await run_session(loop3, InboundMessage(
            channel="websocket",
            sender_id="u1",
            chat_id="chat1",
            content="/goal create goal file",
            metadata={"_wants_stream": True},
        ))
        goal_outbound = await _drain_outbound(bus3)
        goal_edit_events = [
            event
            for m in goal_outbound
            if isinstance(m.event, ProgressEvent)
            for event in m.event.file_edit_events or []
        ]
        assert any(
            event["status"] == "editing" and event["approximate"] and event["added"] == 0
            for event in goal_edit_events
        )
        assert any(
            event["status"] == "done"
            and not event["approximate"]
            and event["added"] == 3
            and event.get("diff", {}).get("format") == "unified"
            for event in goal_edit_events
        )
        provider3.chat_with_retry.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_streaming_channel_deltas_non_streaming_and_timeout_recovery(
        self, tmp_path: Path,
    ) -> None:
        bus1 = MessageBus()
        p1 = MagicMock()
        p1.get_default_model.return_value = "openai-codex/gpt-5.5"
        p1.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Hello", tool_calls=[]))
        p1.chat_with_retry = AsyncMock()
        loop1 = make_agent_loop(
            bus=bus1, provider=p1, workspace=_case_dir(tmp_path, "non_stream"), model="openai-codex/gpt-5.5"
        )
        loop1.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop1, InboundMessage(
            channel="whatsapp", sender_id="u1", chat_id="chat1", content="say hello",
        ))
        out1 = await _drain_outbound(bus1)
        assert [m.content for m in out1] == ["Hello"]
        assert not any(isinstance(m.event, ProgressEvent) for m in out1)
        assert not any(isinstance(m.event, StreamedResponseEvent) for m in out1)
        p1.chat_with_retry.assert_not_awaited()
        p1.chat_stream_with_retry.assert_awaited_once()

        bus2 = MessageBus()
        p2 = MagicMock()
        p2.get_default_model.return_value = "openai-codex/gpt-5.5"

        async def stream_deltas(*, on_content_delta, **kwargs):
            await on_content_delta("Hel")
            await on_content_delta("lo")
            return LLMResponse(content="Hello", tool_calls=[])

        p2.chat_stream_with_retry = stream_deltas
        p2.chat_with_retry = AsyncMock()
        loop2 = make_agent_loop(
            bus=bus2, provider=p2, workspace=_case_dir(tmp_path, "stream_deltas"), model="openai-codex/gpt-5.5"
        )
        _attach_webui_runtime_events(loop2, bus2)
        loop2.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop2, InboundMessage(
            channel="websocket", sender_id="u1", chat_id="chat1", content="say hello",
            metadata={"_wants_stream": True},
        ))
        out2 = await _drain_outbound(bus2)
        deltas = [m for m in out2 if isinstance(m.event, StreamDeltaEvent)]
        stream_end = [m for m in out2 if isinstance(m.event, StreamEndEvent)]
        final = [
            m for m in out2
            if not isinstance(m.event, StreamDeltaEvent | StreamEndEvent)
            and not isinstance(m.event, TurnEndEvent | GoalStatusEvent)
        ]
        assert [m.content for m in deltas] == ["Hel", "lo"]
        assert len(stream_end) == 1
        assert final[-1].content == "Hello"
        assert isinstance(final[-1].event, StreamedResponseEvent)
        turn_end_msgs = [m for m in out2 if isinstance(m.event, TurnEndEvent)]
        assert len(turn_end_msgs) == 1
        assert turn_end_msgs[0].content == ""
        p2.chat_with_retry.assert_not_awaited()

        bus3 = MessageBus()
        p3 = MagicMock()
        p3.get_default_model.return_value = "openai-codex/gpt-5.5"
        p3.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content=None, tool_calls=[]),
            LLMResponse(content=None, tool_calls=[]),
            LLMResponse(content="final answer", tool_calls=[]),
        ])
        loop3 = make_agent_loop(
            bus=bus3, provider=p3, workspace=_case_dir(tmp_path, "non_streamed_final"), model="openai-codex/gpt-5.5"
        )
        _attach_webui_runtime_events(loop3, bus3)
        loop3.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop3, InboundMessage(
            channel="websocket", sender_id="u1", chat_id="chat1", content="say hello",
            metadata={"_wants_stream": True},
        ))
        out3 = await _drain_outbound(bus3)
        assert not any(isinstance(m.event, StreamDeltaEvent) for m in out3)
        assert len([m for m in out3 if isinstance(m.event, StreamEndEvent)]) == 3
        regular_final = [m for m in out3 if m.content == "final answer"]
        assert len(regular_final) == 1
        assert regular_final[0].event is None
        assert p3.chat_stream_with_retry.await_count == 3

        bus4 = MessageBus()
        p4 = MagicMock()
        p4.get_default_model.return_value = "openai-codex/gpt-5.5"

        async def recover_stream(*, on_content_delta, on_stream_recover, **kwargs):
            await on_content_delta("partial")
            await on_stream_recover()
            await on_content_delta("full retry response")
            return LLMResponse(content="full retry response", tool_calls=[])

        p4.chat_stream_with_retry = recover_stream
        p4.chat_with_retry = AsyncMock()
        loop4 = make_agent_loop(
            bus=bus4, provider=p4, workspace=_case_dir(tmp_path, "timeout_recover"), model="openai-codex/gpt-5.5"
        )
        _attach_webui_runtime_events(loop4, bus4)
        loop4.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop4, InboundMessage(
            channel="websocket", sender_id="u1", chat_id="chat1", content="say hello",
            metadata={"_wants_stream": True},
        ))
        out4 = await _drain_outbound(bus4)
        r_deltas = [m for m in out4 if isinstance(m.event, StreamDeltaEvent)]
        r_end = [m for m in out4 if isinstance(m.event, StreamEndEvent)]
        r_final = [
            m for m in out4
            if not isinstance(m.event, StreamDeltaEvent | StreamEndEvent)
            and not isinstance(m.event, TurnEndEvent | GoalStatusEvent)
        ]
        assert [m.content for m in r_deltas] == ["partial", "full retry response"]
        assert [m.event.resuming for m in r_end if isinstance(m.event, StreamEndEvent)] == [True, False]
        assert isinstance(r_deltas[0].event, StreamDeltaEvent)
        assert isinstance(r_deltas[1].event, StreamDeltaEvent)
        assert isinstance(r_end[0].event, StreamEndEvent)
        assert isinstance(r_end[1].event, StreamEndEvent)
        assert r_deltas[0].event.stream_id == r_end[0].event.stream_id
        assert r_deltas[1].event.stream_id == r_end[1].event.stream_id
        assert r_deltas[0].event.stream_id != r_deltas[1].event.stream_id
        assert r_final[-1].content == "full retry response"
        assert isinstance(r_final[-1].event, StreamedResponseEvent)
        p4.chat_with_retry.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_length_recovery_streaming_and_cancellation(self, tmp_path: Path) -> None:
        bus1 = MessageBus()
        p1 = MagicMock()
        p1.get_default_model.return_value = "test-model"
        responses1 = iter([
            LLMResponse(content="first-", finish_reason="length"),
            LLMResponse(content="second", finish_reason="stop"),
        ])

        async def chat_one_stream(*, on_content_delta, **kwargs):
            response = next(responses1)
            await on_content_delta(response.content or "")
            return response

        p1.chat_stream_with_retry = chat_one_stream
        p1.chat_with_retry = AsyncMock()
        loop1 = make_agent_loop(
            bus=bus1, provider=p1, workspace=_case_dir(tmp_path, "length_one_stream"), model="test-model"
        )
        _attach_webui_runtime_events(loop1, bus1)
        loop1.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop1, InboundMessage(
            channel="websocket", sender_id="u1", chat_id="chat1", content="give a long answer",
            metadata={"_wants_stream": True},
        ))
        out1 = await _drain_outbound(bus1)
        deltas1 = [m.event for m in out1 if isinstance(m.event, StreamDeltaEvent)]
        endings1 = [m.event for m in out1 if isinstance(m.event, StreamEndEvent)]
        assert [event.content for event in deltas1] == ["first-", "second"]
        assert [event.resuming for event in endings1] == [True, False]
        assert [event.merge_next for event in endings1] == [True, False]
        assert {event.stream_id for event in [*deltas1, *endings1]} == {deltas1[0].stream_id}

        bus2 = MessageBus()
        p2 = MagicMock()
        p2.get_default_model.return_value = "test-model"
        call_count = 0

        async def chat_non_delta_terminal(*, on_content_delta, **kwargs):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                await on_content_delta("first-")
                return LLMResponse(content="first-", finish_reason="length")
            return LLMResponse(content="second", finish_reason="stop")

        p2.chat_stream_with_retry = chat_non_delta_terminal
        p2.chat_with_retry = AsyncMock()
        loop2 = make_agent_loop(
            bus=bus2, provider=p2, workspace=_case_dir(tmp_path, "length_non_delta"), model="test-model"
        )
        _attach_webui_runtime_events(loop2, bus2)
        loop2.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop2, InboundMessage(
            channel="websocket", sender_id="u1", chat_id="chat1", content="give a long answer",
            metadata={"_wants_stream": True},
        ))
        out2 = await _drain_outbound(bus2)
        deltas2 = [m.event for m in out2 if isinstance(m.event, StreamDeltaEvent)]
        endings2 = [m.event for m in out2 if isinstance(m.event, StreamEndEvent)]
        final2 = [m for m in out2 if m.content == "first-second"]
        assert [event.content for event in deltas2] == ["first-", "second"]
        assert [event.merge_next for event in endings2] == [True, False]
        assert len(final2) == 1
        assert isinstance(final2[0].event, StreamedResponseEvent)

        bus3 = MessageBus()
        p3 = MagicMock()
        p3.get_default_model.return_value = "test-model"

        async def chat_max_iter(*, on_content_delta=None, **kwargs):
            if on_content_delta is None:
                return LLMResponse(content="summary", finish_reason="stop")
            await on_content_delta("partial")
            return LLMResponse(content="partial", finish_reason="length")

        p3.chat_stream_with_retry = chat_max_iter
        loop3 = make_agent_loop(
            bus=bus3, provider=p3, workspace=_case_dir(tmp_path, "length_max_iter"), model="test-model"
        )
        _attach_webui_runtime_events(loop3, bus3)
        loop3.settings_store.update(max_tool_iterations=1)
        loop3.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop3, InboundMessage(
            channel="websocket", sender_id="u1", chat_id="chat1", content="give a long answer",
            metadata={"_wants_stream": True},
        ))
        out3 = await _drain_outbound(bus3)
        deltas3 = [m.event for m in out3 if isinstance(m.event, StreamDeltaEvent)]
        endings3 = [m.event for m in out3 if isinstance(m.event, StreamEndEvent)]
        final3 = [m for m in out3 if isinstance(m.event, StreamedResponseEvent)]
        assert [event.content for event in deltas3] == ["partial", "\n\nsummary"]
        assert [event.merge_next for event in endings3] == [True, False]
        assert {event.stream_id for event in [*deltas3, *endings3]} == {deltas3[0].stream_id}
        assert [message.content for message in final3] == ["partial\n\nsummary"]

        bus4 = MessageBus()
        p4 = MagicMock()
        p4.get_default_model.return_value = "test-model"
        loop4 = make_agent_loop(
            bus=bus4, provider=p4, workspace=_case_dir(tmp_path, "length_cancelled"), model="test-model"
        )

        async def cancel_after_merge(_msg: InboundMessage, *, delivery, **_kwargs):
            assert delivery.streaming
            await delivery.events.emit(StreamDeltaEvent(content="partial"))
            await delivery.events.emit(StreamEndEvent(resuming=True, merge_next=True))
            raise asyncio.CancelledError

        loop4._process_message = cancel_after_merge  # type: ignore[method-assign]
        with pytest.raises(asyncio.CancelledError):
            await run_session(loop4, InboundMessage(
                channel="websocket", sender_id="u1", chat_id="chat1", content="give a long answer",
                metadata={"_wants_stream": True},
            ))
        out4 = await _drain_outbound(bus4)
        endings4 = [m.event for m in out4 if isinstance(m.event, StreamEndEvent)]
        assert [(event.resuming, event.merge_next) for event in endings4] == [
            (True, True),
            (False, False),
        ]
        assert endings4[0].stream_id == endings4[1].stream_id

    @pytest.mark.asyncio
    async def test_followup_after_truncation(self, tmp_path: Path) -> None:
        for max_iterations in (1, 2):
            ws = _case_dir(tmp_path, f"followup_iter_{max_iterations}")
            loop = _make_loop(ws)
            loop.settings_store.update(max_tool_iterations=max_iterations)
            loop.tools.get_definitions = MagicMock(return_value=[])
            _attach_webui_runtime_events(loop, loop.bus)
            calls = 0

            async def chat(*, on_content_delta=None, loop=loop, **kwargs):
                nonlocal calls
                calls += 1
                if calls == 1:
                    await on_content_delta("old partial")
                    await loop._enqueue_session_message(InboundMessage(
                        channel="websocket", sender_id="u", chat_id="test", content="new question",
                        metadata={"_wants_stream": True},
                    ))
                    return LLMResponse(content="old partial", finish_reason="length")
                has_followup = any(
                    "new question" in str(message.get("content", ""))
                    for message in kwargs["messages"]
                )
                answer = "new answer" if has_followup else "old ending"
                if on_content_delta is not None:
                    await on_content_delta(answer)
                return LLMResponse(content=answer, finish_reason="stop")

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = chat
            try:
                await run_session(loop, InboundMessage(
                    channel="websocket", sender_id="u", chat_id="test", content="old question",
                    metadata={"_wants_stream": True},
                ))
                outbound = [loop.bus.outbound.get_nowait() for _ in range(loop.bus.outbound_size)]
                deltas = [
                    message.event for message in outbound if isinstance(message.event, StreamDeltaEvent)
                ]
                endings = [
                    message.event for message in outbound if isinstance(message.event, StreamEndEvent)
                ]
                if max_iterations == 1:
                    assert calls == 3
                    assert [event.content for event in deltas] == [
                        "old partial", "\n\nold ending", "new answer",
                    ]
                    assert [(event.resuming, event.merge_next) for event in endings] == [
                        (True, True), (False, False), (False, False),
                    ]
                else:
                    assert calls == 2
                    assert [event.content for event in deltas] == ["old partial", "new answer"]
                    assert [(event.resuming, event.merge_next) for event in endings] == [
                        (True, False), (False, False),
                    ]
                assert deltas[0].stream_id != deltas[-1].stream_id
                assert [
                    message.content for message in outbound
                    if isinstance(message.event, StreamedResponseEvent)
                ] == (["old partial\n\nold ending", "new answer"] if max_iterations == 1 else ["new answer"])
            finally:
                await loop.aclose()

    @pytest.mark.asyncio
    async def test_turn_end_marker_on_websocket_error_and_other_channels(
        self, tmp_path: Path,
    ) -> None:
        bus1 = MessageBus()
        p1 = MagicMock()
        p1.get_default_model.return_value = "test-model"
        p1.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Done", tool_calls=[]))
        loop1 = make_agent_loop(
            bus=bus1, provider=p1, workspace=_case_dir(tmp_path, "ws_ok"), model="test-model"
        )
        _attach_webui_runtime_events(loop1, bus1)
        loop1.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop1, InboundMessage(
            channel="websocket", sender_id="u1", chat_id="chat1", content="say hello",
        ))
        out1 = await _drain_outbound(bus1)
        done_msgs = [m for m in out1 if m.content == "Done"]
        assert len(done_msgs) == 1
        assert not isinstance(done_msgs[0].event, TurnEndEvent)
        turn_end_msgs = [m for m in out1 if isinstance(m.event, TurnEndEvent)]
        assert len(turn_end_msgs) == 1
        assert turn_end_msgs[0].content == ""
        assert turn_end_msgs[0].chat_id == "chat1"
        assert out1.index(done_msgs[0]) < out1.index(turn_end_msgs[0])

        bus2 = MessageBus()
        p2 = MagicMock()
        p2.get_default_model.return_value = "test-model"
        loop2 = make_agent_loop(
            bus=bus2, provider=p2, workspace=_case_dir(tmp_path, "ws_err"), model="test-model"
        )
        _attach_webui_runtime_events(loop2, bus2)

        async def raise_from_turn(*_args, **_kwargs):
            raise RuntimeError("boom")

        loop2._process_message = raise_from_turn  # type: ignore[method-assign]
        await run_session(loop2, InboundMessage(
            channel="websocket", sender_id="u1", chat_id="chat1", content="say hello",
        ))
        out2 = await _drain_outbound(bus2)
        assert all(m.event is not None for m in out2)
        err_turn_ends = [m for m in out2 if isinstance(m.event, TurnEndEvent)]
        statuses = [m for m in out2 if isinstance(m.event, GoalStatusEvent)]
        assert len(err_turn_ends) == 1
        end = err_turn_ends[0].event
        assert isinstance(end, TurnEndEvent) and (end.outcome, end.failure_kind) == ("failed", "internal")
        assert err_turn_ends[0].content == ""
        assert err_turn_ends[0].chat_id == "chat1"
        assert [m.event.status for m in statuses if isinstance(m.event, GoalStatusEvent)] == ["idle"]
        assert out2.index(err_turn_ends[0]) < out2.index(statuses[-1])

        bus3 = MessageBus()
        p3 = MagicMock()
        p3.get_default_model.return_value = "test-model"
        p3.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Done", tool_calls=[]))
        loop3 = make_agent_loop(
            bus=bus3, provider=p3, workspace=_case_dir(tmp_path, "slack"), model="test-model"
        )
        loop3.tools.get_definitions = MagicMock(return_value=[])
        await run_session(loop3, InboundMessage(
            channel="slack", sender_id="u1", chat_id="chat1", content="say hello",
        ))
        out3 = await _drain_outbound(bus3)
        assert len(out3) == 1
        assert out3[0].content == "Done"
        assert not isinstance(out3[0].event, TurnEndEvent)


@pytest.mark.parametrize("chunks, expected", [
    (["<think>first paragraph</think><thought>second paragraph</thought>"],
     "first paragraph\n\nsecond paragraph"),
    (["<think>first paragraph</think>", "<thought>second paragraph</thought>"],
     "first paragraph\n\nsecond paragraph"),
    (["<think>first paragraph</think><think></think><thought>second paragraph</thought>"],
     "first paragraph\n\n\n\nsecond paragraph"),
    (["<think>first paragraph</think>", "<think></think>", "<thought>second paragraph</thought>"],
     "first paragraph\n\n\n\nsecond paragraph"),
])
async def test_inline_reasoning_preserves_paragraph_separators(chunks: list[str], expected: str) -> None:
    events: list[AgentEvent] = []

    async def publish(event: AgentEvent) -> None:
        events.append(event)

    hook = AgentProgressHook(EventSink(publish=publish), streaming=True)
    context = AgentHookContext(iteration=0, messages=[])

    for chunk in chunks:
        await hook.on_stream(context, chunk)

    reasoning = "".join(
        event.content for event in events
        if isinstance(event, ProgressEvent) and event.reasoning_delta
    )
    assert reasoning == expected
    assert context.streamed_reasoning is True


def _tc(name: str, args) -> ToolCallRequest:
    return ToolCallRequest(id="c1", name=name, arguments=args)


def _hint(calls, max_length=40):
    return format_tool_hints(calls, max_length=max_length)


class TestToolHintKnownTools:
    def test_rg_file_grep_and_web_hints(self):
        assert _hint([_tc("rg", {"args": ["-n", "hello world", "src"]})]) == 'rg -n "hello world" src'
        assert _hint([_tc("rg", {"args": [r"resolve\(", ""]})]) == 'rg resolve\\( ""'
        long_rg = _hint([_tc("rg", {"args": ["x" * 100]})])
        assert long_rg.endswith("…")
        assert len(long_rg) == 43

        assert _hint([_tc("read_file", {"path": "foo.txt"})]) == "read foo.txt"
        long_read = _hint([
            _tc("read_file", {"path": "/home/user/.local/share/uv/tools/nanobot/agent/loop.py"}),
        ])
        assert "loop.py" in long_read
        assert "read " in long_read

        assert _hint([
            _tc("write_file", {"path": "docs/api.md", "content": "# API Reference\n\nLong content..."}),
        ]) == "write docs/api.md"

        edit_res = _hint([_tc("edit", {"file_path": "src/main.py", "old_string": "x", "new_string": "y"})])
        assert "main.py" in edit_res
        assert "edit " in edit_res

        assert _hint([_tc("grep", {"pattern": "TODO|FIXME", "path": "src"})]) == 'grep "TODO|FIXME"'
        assert _hint([_tc("web_search", {"query": "Claude 4 vs GPT-4"})]) == 'search "Claude 4 vs GPT-4"'
        assert _hint([_tc("web_fetch", {"url": "https://example.com/page"})]) == "fetch https://example.com/page"
        assert _hint([_tc("list_dir", {"path": "/tmp"})]) == "ls /tmp"

    def test_exec_command_and_path_abbreviation_hints(self):
        assert _hint([_tc("exec", {"command": "npm install typescript"})]) == "$ npm install typescript"

        long_cmd = _hint([
            _tc("exec", {"command": "cd /very/long/path && cat file && echo done && sleep 1 && ls -la"}),
        ])
        assert long_cmd.startswith("$ ")
        assert len(long_cmd) <= 50

        win_res = _hint([_tc(
            "exec",
            {"command": "cd D:\\Documents\\GitHub\\nanobot\\.worktree\\tomain\\nanobot && git diff origin/main...pr-2706 --name-only 2>&1"},
        )])
        assert "\u2026/" in win_res
        assert "worktree" not in win_res

        linux_res = _hint([_tc("exec", {"command": "cd /home/user/projects/nanobot/.worktree/tomain && make build"})])
        assert "\u2026/" in linux_res
        assert "projects" not in linux_res

        home_res = _hint([_tc("exec", {"command": "cd ~/projects/nanobot/workspace && pytest tests/"})])
        assert "\u2026/" in home_res

        quoted_linux = _hint([_tc("exec", {"command": 'cd "/home/user/My Documents/project" && pytest tests/'})])
        assert "\u2026/" in quoted_linux
        assert '"/home/user/My Documents/project"' not in quoted_linux
        assert '"' in quoted_linux

        quoted_win = _hint([_tc("exec", {"command": 'cd "C:/Program Files/Git/project" && git status'})])
        assert "\u2026/" in quoted_win
        assert '"C:/Program Files/Git/project"' not in quoted_win
        assert '"' in quoted_win

        chained = _hint([_tc("exec", {"command": "cd D:\\Documents\\GitHub\\project && npm run build && npm test"})])
        assert "\u2026/" in chained
        assert "npm" in chained


class TestToolHintMCPAndFallback:
    def test_mcp_and_fallback_hints(self):
        mcp_std = _hint([_tc("mcp_4_5v_mcp__analyze_image", {"imageSource": "https://img.jpg", "prompt": "describe"})])
        assert "4_5v" in mcp_std
        assert "analyze_image" in mcp_std

        mcp_simple = _hint([_tc("mcp_github__create_issue", {"title": "Bug fix"})])
        assert "github" in mcp_simple
        assert "create_issue" in mcp_simple

        assert _hint([_tc("custom_tool", {"data": "hello world"})]) == 'custom_tool("hello world")'

        long_unknown = _hint([_tc("custom_tool", {"data": "a" * 60})])
        assert len(long_unknown) < 80
        assert "\u2026" in long_unknown

        assert _hint([_tc("custom_tool", {"count": 42})]) == "custom_tool"
        assert _hint([]) == ""


class TestToolHintFoldingAndMultipleCalls:
    def test_folding_multiple_calls_and_separated_repeats(self):
        folded = _hint([_tc("grep", {"pattern": "TODO"}), _tc("grep", {"pattern": "TODO"})])
        assert "\u00d7 2" in folded

        multi = _hint([_tc("grep", {"pattern": "TODO"}), _tc("read_file", {"path": "main.py"})])
        assert 'grep "TODO"' in multi
        assert "read main.py" in multi
        assert ", " in multi

        mixed = _hint([
            _tc("read_file", {"path": "a.py"}),
            _tc("read_file", {"path": "b.py"}),
            _tc("read_file", {"path": "c.py"}),
            _tc("grep", {"pattern": "x"}),
            _tc("grep", {"pattern": "y"}),
            _tc("read_file", {"path": "a.py"}),
        ])
        assert "\u00d7" not in mixed
        assert len(mixed.split(", ")) == 6


class TestToolHintEdgeAndMalformedCalls:
    def test_non_dict_args_and_malformed_names(self):
        assert _hint([_tc("read_file", [])]) == "read_file"
        assert _hint([_tc("read_file", None)]) == "read_file"
        assert _hint([_tc("custom_tool", [])]) == "custom_tool"
        assert _hint([_tc("custom_tool", None)]) == "custom_tool"

        assert _hint([_tc(None, None)]) == ""
        assert _hint([_tc("", {"path": "foo.txt"})]) == ""
        assert _hint([_tc(None, None), _tc("read_file", {"path": "foo.txt"})]) == "read foo.txt"


class TestToolHintMaxLength:
    def test_command_path_mcp_and_fallback_max_length(self):
        cmd = "cd /very/long/path/to/some/project && npm run build && npm test"
        short_cmd = _hint([_tc("exec", {"command": cmd})], max_length=40)
        long_cmd = _hint([_tc("exec", {"command": cmd})], max_length=120)
        assert len(short_cmd) <= 50
        assert "\u2026" in short_cmd
        assert len(long_cmd) > len(short_cmd)
        assert "npm test" in long_cmd

        long_val = "a" * 100
        fb_60 = _hint([_tc("custom_tool", {"data": long_val})], max_length=60)
        fb_40 = _hint([_tc("custom_tool", {"data": long_val})], max_length=40)
        assert "\u2026" in fb_60
        assert len(fb_60) > len(fb_40)

        long_url = "https://example.com/very/long/path/to/resource"
        mcp_80 = _hint([_tc("mcp_github__fetch", {"url": long_url})], max_length=80)
        mcp_40 = _hint([_tc("mcp_github__fetch", {"url": long_url})], max_length=40)
        assert len(mcp_80) >= len(mcp_40)

        for name, key, long_path in (
            ("read_file", "path", "/home/user/.local/share/uv/tools/nanobot/agent/loop.py"),
            ("edit", "file_path", "/home/user/projects/nanobot/src/agent/loop.py"),
            ("list_dir", "path", "/home/user/.local/share/uv/tools/nanobot/"),
        ):
            short = _hint([_tc(name, {key: long_path})], max_length=40)
            long = _hint([_tc(name, {key: long_path})], max_length=120)
            assert len(long) > len(short), name

    def test_plain_value_tools_max_length_boundaries(self):
        for name, key in (
            ("grep", "pattern"),
            ("web_search", "query"),
            ("x_search", "query"),
            ("find_files", "query"),
        ):
            short = _hint([_tc(name, {key: "x" * 400})], max_length=40)
            long = _hint([_tc(name, {key: "x" * 400})], max_length=120)
            assert len(long) > len(short), name
            assert len(short) <= 40 + 12, name
            assert "\u2026" in short, name

        assert _hint([_tc("grep", {"pattern": "TODO|FIXME"})], max_length=40) == 'grep "TODO|FIXME"'

        exact_query = "a" * 40
        exact_res = _hint([_tc("web_search", {"query": exact_query})], max_length=40)
        assert exact_res == f'search "{exact_query}"'
        assert "\u2026" not in exact_res

        assert _hint([_tc("grep", {"pattern": "a" * 41})], max_length=40) == (
            'grep "' + "a" * 39 + "\u2026" + '"'
        )
