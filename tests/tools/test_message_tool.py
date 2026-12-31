import asyncio
import os
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop

from nanobot.agent.context import TranscriptInput
from nanobot.agent.hook import SDKCaptureHook
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.message import MessageTool
from nanobot.bus.events import INBOUND_META_TURN_ID, InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import StreamDeltaEvent, TurnEndEvent, TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import TurnCompleted
from nanobot.config.paths import get_workspace_path
from nanobot.providers.base import LLMResponse, ToolCallRequest
from nanobot.sdk.types import result_from_response
from nanobot.session.webui_turns import WebuiTurnCoordinator
from nanobot.utils.progress_events import output_events


def _make_tool(**kwargs) -> tuple[MessageTool, list[OutboundMessage]]:
    sent: list[OutboundMessage] = []

    async def _send(msg: OutboundMessage) -> None:
        sent.append(msg)

    return MessageTool(send_callback=_send, **kwargs), sent


@pytest.mark.asyncio
async def test_message_tool_input_validation() -> None:
    result = await MessageTool().execute(content="test")
    assert result == "Error: No target channel/chat specified"

    for bad in (
        "not a list",
        [["ok"], "row-not-a-list"],
        [["ok", 42]],
        [[None]],
    ):
        result = await MessageTool().execute(
            content="hi",
            channel="telegram",
            chat_id="1",
            buttons=bad,
        )
        assert result == "Error: buttons must be a list of list of strings", f"buttons={bad!r}"


@pytest.mark.asyncio
async def test_message_tool_metadata_inheritance_and_media_delivery_flag() -> None:
    tool, sent = _make_tool()
    await tool.execute(
        content="image",
        channel="websocket",
        chat_id="chat-1",
        media=["/tmp/generated.png"],
    )
    assert sent[0].metadata == {"_record_channel_delivery": True}

    tool, sent = _make_tool()
    slack_meta = {"slack": {"thread_ts": "111.222", "channel_type": "channel"}}
    with request_context(RequestContext(channel="slack", chat_id="C123", metadata=slack_meta)):
        await tool.execute(content="thread reply")
    assert sent[0].metadata == slack_meta

    sent.clear()
    with request_context(RequestContext(channel="slack", chat_id="C123", metadata={})):
        await tool.execute(content="plain reply")
    assert sent[0].metadata == {}

    tool, sent = _make_tool()
    with request_context(RequestContext(channel="slack", chat_id="C123", metadata=slack_meta)):
        await tool.execute(content="channel reply", channel="slack", chat_id="C999")
    assert sent[0].metadata == {}


@pytest.mark.asyncio
async def test_message_tool_resolves_media_paths(tmp_path) -> None:
    tool, sent = _make_tool()
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=["output/image.png"],
    )
    assert sent[0].media == [str(get_workspace_path() / "output/image.png")]

    workspace = tmp_path / "workspace"
    tool, sent = _make_tool(workspace=workspace)
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=["output/image.png"],
    )
    assert sent[0].media == [str(workspace / "output/image.png")]

    tool, sent = _make_tool()
    abs_path = os.path.abspath(os.path.join(os.sep, "tmp", "abs_image.png"))
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[abs_path],
    )
    assert sent[0].media == [abs_path]

    tool, sent = _make_tool()
    url = "https://example.com/image.png"
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[url],
    )
    assert sent[0].media == [url]

    tool, sent = _make_tool()
    mixed_abs = os.path.abspath(os.path.join(os.sep, "tmp", "absolute.png"))
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[
            "output/relative.png",
            mixed_abs,
            "https://example.com/url.png",
            "http://example.com/http.png",
        ],
    )
    assert sent[0].media == [
        str(get_workspace_path() / "output/relative.png"),
        mixed_abs,
        "https://example.com/url.png",
        "http://example.com/http.png",
    ]


@pytest.mark.asyncio
async def test_message_tool_workspace_media_restriction(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("secret", encoding="utf-8")
    image = workspace / "image.png"
    image.write_text("image", encoding="utf-8")

    tool, sent = _make_tool(workspace=workspace, restrict_to_workspace=True)
    result = await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[str(outside)],
    )
    assert result.startswith("Error: media path is not allowed:")
    assert "outside allowed directory" in result
    assert sent == []

    tool, sent = _make_tool(workspace=workspace, restrict_to_workspace=True)
    result = await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[str(image)],
    )
    assert result == "Message sent to telegram:1 with 1 attachments"
    assert sent[0].media == [str(image.resolve())]


@pytest.mark.asyncio
async def test_message_tool_websocket_target_isolation(tmp_path) -> None:
    conv = "550e8400-e29b-41d4-a716-446655440000"
    f = tmp_path / "doc.md"
    f.write_text("hello", encoding="utf-8")

    tool, sent = _make_tool()
    with request_context(RequestContext(channel="websocket", chat_id=conv, metadata={})):
        result = await tool.execute(
            content="see file",
            channel="websocket",
            chat_id="anon-deadbeefcafe",
            media=[str(f)],
        )
    assert result.startswith("Error: chat_id does not match")
    assert sent == []

    tool, sent = _make_tool()
    with request_context(RequestContext(channel="websocket", chat_id=conv, metadata={})):
        result = await tool.execute(
            content="see file",
            channel="websocket",
            chat_id=conv,
            media=[str(f)],
        )
    assert result.startswith("Message sent")
    assert sent[0].chat_id == conv

    tool, sent = _make_tool()
    with request_context(RequestContext(channel="cli", chat_id="direct", metadata={})):
        result = await tool.execute(
            content="ping",
            channel="websocket",
            chat_id=conv,
            media=[str(f)],
        )
    assert result.startswith("Message sent")
    assert sent[0].channel == "websocket"
    assert sent[0].chat_id == conv


def _make_loop(tmp_path: Path) -> AgentLoop:
    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    return make_agent_loop(bus=bus, provider=provider, workspace=tmp_path, model="test-model")


class TestMessageToolSuppressLogic:

    @pytest.mark.asyncio
    async def test_same_target_send_can_finish_without_more_text(self, tmp_path: Path) -> None:
        loop = _make_loop(tmp_path)
        loop.tools.get_definitions = MagicMock(return_value=[])
        try:
            for idx, (ephemeral, max_iterations) in enumerate([(False, 2), (True, 2), (False, 1)]):
                chat_id = f"chat123-{idx}"
                loop.settings_store.update(max_tool_iterations=max_iterations)
                tool_call = ToolCallRequest(
                    id="call1", name="message",
                    arguments={"content": "Hello", "channel": "feishu", "chat_id": chat_id},
                )
                calls = iter([
                    LLMResponse(content="", tool_calls=[tool_call]),
                    LLMResponse(content="", tool_calls=[]),
                ])
                mock_chat = AsyncMock(side_effect=lambda *a, _c=calls, **kw: next(_c))
                loop.runtime_resolver.runtime.provider.chat_stream_with_retry = mock_chat

                sent: list[OutboundMessage] = []
                mt = loop.tools.get("message")
                if isinstance(mt, MessageTool):
                    mt.set_send_callback(AsyncMock(side_effect=lambda m, _s=sent: _s.append(m)))

                msg = InboundMessage(channel="feishu", sender_id="user1", chat_id=chat_id, content="Send")
                capture = SDKCaptureHook()
                result = await loop._process_message(
                    msg, ephemeral=ephemeral, hooks=[capture], run_extra_hooks_for_ephemeral=True,
                )

                assert capture.stop_reason == "completed", (ephemeral, max_iterations)
                assert len(sent) == 1, (ephemeral, max_iterations)
                assert result is None, (ephemeral, max_iterations)
                assert mock_chat.await_count == max_iterations, (ephemeral, max_iterations)
                if not ephemeral:
                    session = await loop.sessions.state.read(msg.session_key)
                    assert session is not None
                    assert not session.metadata.get("_stopped_at_iteration_limit")
                    assert all(m.get("role") != "assistant" or m.get("tool_calls") for m in session.messages)
        finally:
            await loop.aclose()

    async def test_progress_does_not_skip_budget_finalization(self, tmp_path):
        loop = _make_loop(tmp_path)
        (tmp_path / "sales.txt").write_text("Sales fell 20%.")
        try:
            for idx, same_batch in enumerate((False, True)):
                send = AsyncMock()
                loop.tools.get("message").set_send_callback(send)
                progress = ToolCallRequest(id="p", name="message", arguments={"content": "Working"})
                read = ToolCallRequest(id="r", name="read_file", arguments={"path": "sales.txt"})
                batches = [[progress, read]] if same_batch else [[progress], [read]]
                loop.settings_store.update(max_tool_iterations=len(batches))
                loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
                    *(LLMResponse(content=None, tool_calls=batch) for batch in batches),
                    LLMResponse(content="Sales fell 20%."),
                ])
                result = await loop._process_message(InboundMessage("telegram", "user", f"123-{idx}", "Analyze"))
                send.assert_awaited_once()
                assert result is not None and result.content == "Sales fell 20%.", same_batch
        finally:
            await loop.aclose()

    async def test_only_exact_echo_is_suppressed(self, tmp_path):
        loop = _make_loop(tmp_path)
        try:
            cases = [
                (streaming, answer)
                for streaming in (False, True)
                for answer in ("Report", "Repo", "Report ready. Sales fell 20%.", "Sales fell 20%.")
            ]
            for idx, (streaming, answer) in enumerate(cases):
                call = ToolCallRequest(id="send", name="message", arguments={"content": "Report"})

                async def reply(*, messages, on_content_delta=None, _call=call, _answer=answer, **kwargs):
                    if messages[-1]["role"] == "user":
                        return LLMResponse(content=None, tool_calls=[_call])
                    if on_content_delta:
                        for chunk in (_answer[:3], _answer[3:6], _answer[6:]):
                            await on_content_delta(chunk)
                    return LLMResponse(content=_answer)

                loop.runtime_resolver.runtime.provider.chat_stream_with_retry = reply
                msg = InboundMessage("telegram", "user", f"echo-{idx}", "Analyze", metadata={"_wants_stream": streaming})
                await loop._dispatch_one(msg, asyncio.Queue())
                out = [loop.bus.outbound.get_nowait() for _ in range(loop.bus.outbound_size)]
                texts = [m.content for m in out if m.event is None]
                streamed = "".join(m.content for m in out if isinstance(m.event, StreamDeltaEvent))
                if streamed:
                    texts.append(streamed)
                assert texts == (["Report"] if answer == "Report" else ["Report", answer]), (streaming, answer)
        finally:
            await loop.aclose()

    @pytest.mark.asyncio
    async def test_non_suppressed_targets_and_background_checks(self, tmp_path: Path) -> None:
        loop = _make_loop(tmp_path)
        loop.tools.get_definitions = MagicMock(return_value=[])
        try:
            tool_call = ToolCallRequest(
                id="call1", name="message",
                arguments={"content": "Email content", "channel": "email", "chat_id": "user@example.com"},
            )
            calls = iter([
                LLMResponse(content="", tool_calls=[tool_call]),
                LLMResponse(content="I've sent the email.", tool_calls=[]),
            ])
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
                side_effect=lambda *a, **kw: next(calls),
            )
            sent: list[OutboundMessage] = []
            mt = loop.tools.get("message")
            assert isinstance(mt, MessageTool)
            mt.set_send_callback(AsyncMock(side_effect=sent.append))

            msg = InboundMessage(channel="feishu", sender_id="user1", chat_id="chat-diff", content="Send email")
            result = await loop._process_message(msg)
            assert len(sent) == 1
            assert sent[0].channel == "email"
            assert result is not None and result.channel == "feishu"

            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
                return_value=LLMResponse(content="Hello!", tool_calls=[]),
            )
            plain_msg = InboundMessage(channel="feishu", sender_id="user1", chat_id="chat-plain", content="Hi")
            plain_res = await loop._process_message(plain_msg)
            assert plain_res is not None and "Hello" in plain_res.content

            check_call = ToolCallRequest(
                id="call1", name="message",
                arguments={"content": "all clear", "channel": "feishu", "chat_id": "chat-bg"},
            )
            check_calls = iter([
                LLMResponse(content="", tool_calls=[check_call]),
                LLMResponse(content="Check summary", tool_calls=[]),
            ])
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
                side_effect=lambda *a, **kw: next(check_calls),
            )
            mt.set_send_callback(loop.bus.publish_outbound)
            bg_msg = InboundMessage(
                channel="feishu", sender_id="user1", chat_id="chat-bg", content="Check",
                metadata={"_background_check": True},
            )
            bg_res = await loop._process_message(bg_msg)
            assert bg_res is not None and bg_res.content == "Check summary"
            while loop.bus.outbound_size:
                assert (await loop.bus.consume_outbound()).content != "all clear"
        finally:
            await loop.aclose()

    async def test_goal_milestone_and_progress_reasoning_hiding(self, tmp_path):
        loop = _make_loop(tmp_path)
        try:
            original_policy = loop.execution_policy
            loop.execution_policy = MagicMock()
            scope = loop.execution_policy.scope.return_value.__enter__.return_value
            scope.continuation_prompt = AsyncMock(side_effect=["Continue the goal", None])
            send = AsyncMock()
            loop.tools.get("message").set_send_callback(send)
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
                LLMResponse(content=None, tool_calls=[ToolCallRequest(
                    id="milestone", name="message", arguments={"content": "First milestone"},
                )]),
                LLMResponse(content="Milestone sent"),
                LLMResponse(content="Final goal report"),
            ])

            response = await loop._process_message(InboundMessage("feishu", "user", "chat-goal", "Start"))
            send.assert_awaited_once()
            assert send.await_args.args[0].content == "First milestone"
            assert response is not None and response.content == "Final goal report"

            loop.execution_policy = original_policy
            tool_call = ToolCallRequest(id="call1", name="read_file", arguments={"path": "foo.txt"})
            calls = iter([
                LLMResponse(
                    content="Visible<think>hidden</think>",
                    tool_calls=[tool_call],
                    reasoning_content="secret reasoning",
                    thinking_blocks=[{"signature": "sig", "thought": "secret thought"}],
                ),
                LLMResponse(content="Done", tool_calls=[]),
            ])
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
                side_effect=lambda *a, **kw: next(calls),
            )
            loop.tools.get_definitions = MagicMock(return_value=[])
            loop.tools.execute = AsyncMock(return_value="ok")

            progress: list[tuple[str, bool]] = []

            async def on_progress(content: str, *, tool_hint: bool = False) -> None:
                progress.append((content, tool_hint))

            result = await loop._run_agent_loop(
                TranscriptInput(history=[], current_message=None),
                runtime=loop.llm_runtime(),
                events=output_events(on_progress=on_progress),
            )
            assert result.final_content == "Done"
            assert progress == [("Visible", False), ("", True)]
        finally:
            await loop.aclose()

    async def test_only_sends_for_the_current_input_suppress_the_final_reply(self, tmp_path):
        loop = _make_loop(tmp_path)
        tool = loop.tools.get("message")
        assert isinstance(tool, MessageTool)
        try:
            for idx, (followup_reply, ack) in enumerate([
                ("tool", ""), ("tool", "second"), ("tool", "Sent."), ("text", ""), ("empty", ""),
            ]):
                chat_id = f"chat-fu-{idx}"
                pending: asyncio.Queue[InboundMessage] = asyncio.Queue()
                sent: list[OutboundMessage] = []

                async def send(message, _sent=sent, _pending=pending, _fr=followup_reply, _cid=chat_id):
                    _sent.append(message)
                    if len(_sent) == 1:
                        metadata = {INBOUND_META_TURN_ID: "follow-up"} if _fr == "tool" else {}
                        _pending.put_nowait(InboundMessage("feishu", "user", _cid, "Next?", metadata=metadata))

                tool.set_send_callback(send)

                def tool_reply(call_id):
                    call = ToolCallRequest(id=call_id, name="message", arguments={"content": call_id})
                    return LLMResponse(content=None, tool_calls=[call])

                second = tool_reply("second") if followup_reply == "tool" else LLMResponse(
                    content="Second answer" if followup_reply == "text" else "",
                )
                replies = iter([tool_reply("first"), second, LLMResponse(content=ack)])
                loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
                    side_effect=lambda _r=replies, **_: next(_r, LLMResponse(content="")),
                )
                capture = SDKCaptureHook()
                result = await loop._process_message(
                    InboundMessage("feishu", "user", chat_id, "Start"), pending_queue=pending, hooks=[capture],
                )
                sdk = result_from_response(result, capture)
                assert [m.content for m in sent] == (["first", "second"] if followup_reply == "tool" else ["first"])
                if followup_reply == "tool":
                    assert sent[-1].metadata["response_input_ids"] == ["user:follow-up"]
                    assert (sdk.stop_reason, sdk.error) == ("completed", None)
                    if ack == "Sent.":
                        assert result is not None and result.content == ack
                    else:
                        assert result is None
                elif followup_reply == "text":
                    assert (sdk.content, sdk.stop_reason) == ("Second answer", "completed")
                else:
                    assert (sdk.content, sdk.stop_reason, sdk.error) == (
                        "", "empty_final_response", "empty_final_response",
                    )
        finally:
            await loop.aclose()

    async def test_model_failure_reaches_channel(self, tmp_path: Path) -> None:
        loop = _make_loop(tmp_path)
        cases = [
            (channel, provider_result, error_kind)
            for channel in ("websocket", "feishu")
            for provider_result, error_kind in (
                (LLMResponse(content="", finish_reason="length"), "empty_final_response_length"),
                (LLMResponse(content="private provider diagnostic", finish_reason="error", error_status_code=402), "billing"),
            )
        ]
        try:
            with WebuiTurnCoordinator(loop.bus, loop.sessions).connected():
                for idx, (channel, provider_result, error_kind) in enumerate(cases):
                    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
                        return_value=provider_result,
                    )
                    msg = InboundMessage(channel=channel, sender_id="user", chat_id=f"chat-fail-{idx}", content="Start")
                    completed: list[TurnCompleted] = []
                    sub = loop.bus.subscribe(completed.append, TurnCompleted)
                    try:
                        delivery = loop.turn_delivery_factory.create(msg, msg.session_key)
                        result = await loop._process_message(msg, delivery=delivery)
                        await delivery.complete(result, publish_completion=True)
                    finally:
                        sub()

                    assert result is not None and result.content == ""
                    assert result.event == TurnFailureNotice("model", error_kind)
                    assert [(e.outcome, e.failure_kind, e.failure_error_kind) for e in completed] == [
                        ("failed", "model", error_kind),
                    ]
                    routed = [loop.bus.outbound.get_nowait() for _ in range(loop.bus.outbound_size)]
                    terminal = [m.event for m in routed if isinstance(m.event, TurnFailureNotice | TurnEndEvent)]
                    if channel == "websocket":
                        [end] = terminal
                        assert isinstance(end, TurnEndEvent)
                        assert (end.outcome, end.failure_error_kind, end.failure_message) == (
                            "failed", error_kind, None,
                        )
                    else:
                        assert terminal == [result.event]
        finally:
            await loop.aclose()


class TestMessageToolSchema:

    def test_schema_discourages_current_chat_replies(self) -> None:
        tool = MessageTool()

        assert "For normal replies, including scheduled reminders and reports, answer directly" in tool.description
        assert "the final reply is delivered to the current chat automatically" in tool.description
        assert "separate message" in tool.parameters["properties"]["media"]["description"]
