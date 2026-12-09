import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import (
    attach_delivery_router,
    make_agent_loop,
    run_session,
    save_completed_subagent,
)
from nanobot.agent.context import TranscriptInput
from nanobot.agent.hooks import create_file_edit_activity_hook
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.context import current_request_context
from nanobot.agent.tools.filesystem import WriteFileTool
from nanobot.agent.turn_events import TurnEventEmitter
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
from nanobot.providers.base import LLMResponse, ToolCallRequest
from nanobot.session.webui_turns import WebuiTurnCoordinator
from nanobot.utils.progress_events import output_events
from nanobot.webui.metadata import (
    WEBSOCKET_TURN_OWNER_METADATA_KEY,
    WEBUI_TURN_METADATA_KEY,
)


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
    attach_delivery_router(bus, sessions=loop.sessions)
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
        # 1. write_file and workspace_write emit start + end file edit events with unified diff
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
            loop.provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, c=calls, **kw: next(c))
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

        # 2. Snapshot preparation is skipped when progress callback cannot emit file edits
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
        loop.provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(calls))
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

        # 3. exec does not emit file edit progress events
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
        exec_loop.provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(exec_calls))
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
        # 1. Bus progress delivers start and end tool activity events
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
        loop1.provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(calls))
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

        # 2. Bus progress forwards file_edit_events without channel-specific branching
        bus2 = MessageBus()
        provider2 = MagicMock()
        provider2.get_default_model.return_value = "test-model"
        make_agent_loop(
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
        events = TurnEventEmitter.for_turn(bus2, msg, msg.session_key).events
        await events.emit(ProgressEvent(file_edit_events=edit_events))
        forwarded = await bus2.consume_outbound()
        assert forwarded.channel == "telegram"
        assert isinstance(forwarded.event, ProgressEvent)
        assert forwarded.event.file_edit_events == edit_events

        # 3. /goal turn keeps file edit progress for WebUI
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
        # 1. Non-streaming channel does not publish codex progress deltas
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

        # 2. Streaming channel streams provider deltas for codex-style provider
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

        # 3. Non-streamed finalization is delivered as regular message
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

        # 4. Stream timeout recovery continues in a new segment with a distinct stream_id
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
        # 1. Length recovery keeps one user-visible stream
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

        # 2. Length recovery streams a non-delta terminal segment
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

        # 3. Length recovery at max_tool_iterations=1 streams only the missing tail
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

        # 4. Cancelled length recovery closes the merged stream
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
    async def test_followup_after_truncation_and_late_subagent_turn(self, tmp_path: Path) -> None:
        # 1. Followup after truncation starts a new stream (max_tool_iterations=1 and 2)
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

            loop.provider.chat_stream_with_retry = chat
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

        # 2. Independent late subagent result with queued websocket followup gets a complete WebUI turn
        sub_ws = _case_dir(tmp_path, "late_subagent")
        bus = MessageBus()
        provider = MagicMock()
        provider.get_default_model.return_value = "openai-codex/gpt-5.5"
        first_request_started = asyncio.Event()
        release_first_request = asyncio.Event()
        requests: list[list[dict]] = []
        request_contexts = []
        tool_call = ToolCallRequest(id="call1", name="custom_tool", arguments={})
        responses = iter([
            LLMResponse(content="Checking", tool_calls=[tool_call]),
            LLMResponse(content="The late result is ready", tool_calls=[]),
        ])

        async def subagent_chat(messages, on_content_delta=None, **kwargs):
            requests.append([dict(message) for message in messages])
            response = next(responses)
            if len(requests) == 1:
                first_request_started.set()
                await release_first_request.wait()
            await on_content_delta(response.content or "")
            return response

        provider.chat_stream_with_retry = subagent_chat
        provider.chat_with_retry = AsyncMock()
        sub_loop = make_agent_loop(
            bus=bus, provider=provider, workspace=sub_ws, model="openai-codex/gpt-5.5",
        )
        _attach_webui_runtime_events(sub_loop, bus)
        sub_loop.tools.get_definitions = MagicMock(return_value=[])
        sub_loop.tools.prepare_call = MagicMock(return_value=(None, {}, None))

        async def execute_tool(*args, **kwargs):
            request_contexts.append(current_request_context())
            return "ok"

        sub_loop.tools.execute = execute_tool

        session_key = "websocket:chat-a"
        session = sub_loop.sessions.get_or_create(session_key)
        session.add_message("user", "Run this in the background")
        session.metadata["webui"] = True
        sub_loop.sessions.save(session)
        await save_completed_subagent(sub_loop, "sub-1", session_key)
        dispatch = asyncio.create_task(run_session(sub_loop, InboundMessage(
            channel="system",
            sender_id="subagent",
            chat_id=session_key,
            content="Background research completed",
            session_key_override=session_key,
            metadata={
                "injected_event": "subagent_result",
                "subagent_task_id": "sub-1",
            },
        )))

        await asyncio.wait_for(first_request_started.wait(), timeout=5)
        await sub_loop._pending_queues[session_key].put(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id="chat-a",
            content="Can you include the key detail?",
            session_key_override=session_key,
            metadata={WEBUI_TURN_METADATA_KEY: "followup"},
        ))
        release_first_request.set()
        await asyncio.wait_for(dispatch, timeout=5)

        outbound = await _drain_outbound(bus)
        assert len(requests) == 2
        assert requests[0][-1]["role"] == "user"
        assert requests[0][-1]["content"].endswith("Background research completed")
        assert any(
            message.get("role") == "user"
            and str(message.get("content")).startswith("Can you include the key detail?\n\n")
            for message in requests[1]
        )
        assert len(request_contexts) == 1
        request_ctx = request_contexts[0]
        assert request_ctx is not None
        assert request_ctx.metadata == {
            "injected_event": "subagent_result",
            "subagent_task_id": "sub-1",
            "_history_generation": request_ctx.session_generation,
        }
        statuses = [
            message.event.status for message in outbound if isinstance(message.event, GoalStatusEvent)
        ]
        assert statuses == ["running", "idle"]
        assert [
            message.content for message in outbound if isinstance(message.event, StreamDeltaEvent)
        ] == ["Checking", "The late result is ready"]
        assert [
            message.metadata["response_input_ids"]
            for message in outbound
            if isinstance(message.event, StreamDeltaEvent)
        ] == [[], ["user:followup"]]
        assert any(isinstance(message.event, ProgressEvent) for message in outbound)
        assert len([m for m in outbound if isinstance(m.event, TurnEndEvent)]) == 1
        assert len([m for m in outbound if isinstance(m.event, StreamedResponseEvent)]) == 1
        visible_events = [
            message
            for message in outbound
            if isinstance(
                message.event,
                GoalStatusEvent
                | ProgressEvent
                | StreamDeltaEvent
                | StreamEndEvent
                | StreamedResponseEvent
                | TurnEndEvent,
            )
        ]
        assert visible_events
        turn_ids = {message.metadata.get(WEBUI_TURN_METADATA_KEY) for message in visible_events}
        assert len(turn_ids) == 1
        turn_id = turn_ids.pop()
        assert isinstance(turn_id, str)
        assert turn_id.startswith("subagent:")
        owners = {message.metadata.get(WEBSOCKET_TURN_OWNER_METADATA_KEY) for message in visible_events}
        assert len(owners) == 1
        assert isinstance(owners.pop(), str)
        assert all(
            (message.channel, message.chat_id) == ("websocket", "chat-a")
            and message.metadata.get("webui") is True
            and message.metadata.get("_wants_stream") is True
            and set(message.metadata) <= {
                "webui",
                "_wants_stream",
                WEBSOCKET_TURN_OWNER_METADATA_KEY,
                WEBUI_TURN_METADATA_KEY,
                "_history_generation",
                "latency_ms",
                "response_input_ids",
            }
            for message in visible_events
        )
        provider.chat_with_retry.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_turn_end_marker_on_websocket_error_and_other_channels(
        self, tmp_path: Path,
    ) -> None:
        # 1. Websocket dispatch publishes final turn end marker after response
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

        # 2. Websocket dispatch publishes failed TurnEndEvent before idle status after error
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

        # 3. Non-websocket dispatch does not publish turn end marker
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
