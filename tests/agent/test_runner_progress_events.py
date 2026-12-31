import asyncio
from pathlib import Path
from unittest.mock import ANY, AsyncMock, MagicMock

import pytest

from agent.runner_helpers import make_run_spec
from nanobot.agent.hooks import FileEditActivityHook
from nanobot.agent.progress_hook import AgentProgressHook
from nanobot.agent.runner import AgentRunner
from nanobot.agent.tools.apply_patch import ApplyPatchTool
from nanobot.agent.tools.base import ToolResult
from nanobot.agent.tools.filesystem import WriteFileTool
from nanobot.agent.tools.registry import with_tool_error_hint
from nanobot.bus.outbound_events import ProgressEvent, StreamDeltaEvent, StreamEndEvent
from nanobot.config.schema import AgentDefaults
from nanobot.events import EventSink
from nanobot.providers.base import LLMResponse, ToolCallRequest
from nanobot.utils.file_edit_events import Indel
from nanobot.utils.progress_events import output_events

_DEFAULTS = AgentDefaults()
_MAX_TOOL_RESULT_CHARS = _DEFAULTS.max_tool_result_chars


@pytest.mark.asyncio
async def test_tool_error_code_is_display_metadata_not_model_content() -> None:
    provider, tools = MagicMock(), MagicMock()
    tool_call = ToolCallRequest(id="sandbox-call", name="exec", arguments={"command": "printf test"})
    responses = iter([
        LLMResponse(content="", tool_calls=[tool_call]),
        LLMResponse(content="Please check the installation.", tool_calls=[]),
    ])
    provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(responses))
    tools.get_definitions.return_value = []
    tools.prepare_call.return_value = (None, tool_call.arguments, None)
    text = "Error: sandbox launcher not found: bwrap"
    tools.execute = AsyncMock(return_value=ToolResult.error(text, error_code="sandbox_launcher_missing"))
    events: list[dict] = []

    async def on_progress(content: str, *, tool_hint: bool = False, tool_events: list[dict] | None = None) -> None:
        events.extend(tool_events or [])

    await AgentRunner().run(make_run_spec(
        provider, tools=tools, model="test", initial_messages=[{"role": "user", "content": "Run a command"}],
        max_iterations=3, max_tool_result_chars=_DEFAULTS.max_tool_result_chars,
        hook=AgentProgressHook(output_events(on_progress=on_progress)),
    ))

    finished = events[-1]
    assert finished["phase"] == "error"
    assert finished["error_code"] == "sandbox_launcher_missing"
    assert finished["error"] == with_tool_error_hint(text)
    request = provider.chat_stream_with_retry.call_args.kwargs
    tool_message = next(message for message in request["messages"] if message["role"] == "tool")
    assert tool_message["content"] == with_tool_error_hint(text)
    assert "error_code" not in tool_message


@pytest.mark.asyncio
async def test_start_and_finish_events_emitted() -> None:
    provider = MagicMock()
    tools = MagicMock()
    tool_call = ToolCallRequest(id="call1", name="custom_tool", arguments={"path": "foo.txt"})
    calls = iter([
        LLMResponse(content="Visible", tool_calls=[tool_call]),
        LLMResponse(content="Done", tool_calls=[]),
    ])
    provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(calls))
    tools.get_definitions.return_value = []
    tools.prepare_call.return_value = (None, {"path": "foo.txt"}, None)
    tools.execute = AsyncMock(return_value="ok")

    progress: list[tuple[str, bool, list[dict] | None]] = []

    async def on_progress(
        content: str,
        *,
        tool_hint: bool = False,
        tool_events: list[dict] | None = None,
    ) -> None:
        progress.append((content, tool_hint, tool_events))

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[],
        tools=tools,
        model="test-model",
        max_iterations=_DEFAULTS.max_tool_iterations,
        max_tool_result_chars=_DEFAULTS.max_tool_result_chars,
        concurrent_tools=True,
        hook=AgentProgressHook(output_events(on_progress=on_progress)),
    ))

    assert result.final_content == "Done"
    assert progress == [
        ("Visible", False, None),
        (
            "",
            True,
            [{
                "version": 1,
                "phase": "start",
                "call_id": "call1",
                "name": "custom_tool",
                "arguments": {"path": "foo.txt"},
                "result": None,
                "error": None,
                "files": [],
                "embeds": [],
                "working_directory": str(Path.cwd()),
                "started_at_ms": ANY,
            }],
        ),
        (
            "",
            False,
            [{
                "version": 1,
                "phase": "end",
                "call_id": "call1",
                "name": "custom_tool",
                "arguments": {"path": "foo.txt"},
                "result": "ok",
                "error": None,
                "files": [],
                "embeds": [],
                "working_directory": str(Path.cwd()),
                "started_at_ms": ANY,
                "elapsed_ms": ANY,
            }],
        ),
    ]
    start_event = progress[1][2][0]
    end_event = progress[2][2][0]
    assert isinstance(start_event["started_at_ms"], int)
    assert end_event["started_at_ms"] == start_event["started_at_ms"]
    assert isinstance(end_event["elapsed_ms"], int) and end_event["elapsed_ms"] >= 0


@pytest.mark.asyncio
async def test_streamed_content_is_not_repeated_before_tool_execution() -> None:
    provider = MagicMock()
    tools = MagicMock()
    tool_call = ToolCallRequest(id="call1", name="custom_tool", arguments={"path": "foo.txt"})
    calls = iter([
        LLMResponse(content="I will inspect it.", tool_calls=[tool_call]),
        LLMResponse(content="Done", tool_calls=[]),
    ])

    async def chat_stream_with_retry(*, on_content_delta, **kwargs):
        response = next(calls)
        if response.tool_calls:
            await on_content_delta("I will ")
            await on_content_delta("inspect it.")
        return response

    provider.chat_stream_with_retry = chat_stream_with_retry
    provider.chat_with_retry = AsyncMock()
    tools.get_definitions.return_value = []
    tools.prepare_call.return_value = (None, {"path": "foo.txt"}, None)
    tools.execute = AsyncMock(return_value="ok")

    streamed: list[str] = []
    progress: list[tuple[str, bool, list[dict] | None]] = []

    async def on_stream(delta: str) -> None:
        streamed.append(delta)

    async def on_progress(
        content: str,
        *,
        tool_hint: bool = False,
        tool_events: list[dict] | None = None,
    ) -> None:
        progress.append((content, tool_hint, tool_events))

    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[],
        tools=tools,
        model="test-model",
        max_iterations=_DEFAULTS.max_tool_iterations,
        max_tool_result_chars=_DEFAULTS.max_tool_result_chars,
        concurrent_tools=True,
        hook=AgentProgressHook(
            output_events(on_progress=on_progress, on_stream=on_stream),
            streaming=True,
        ),
    ))

    assert result.final_content == "Done"
    assert streamed == ["I will", " inspect it."]
    assert progress[0] == ("", True, [{
        "version": 1, "phase": "start", "call_id": "call1", "name": "custom_tool",
        "arguments": {"path": "foo.txt"}, "result": None, "error": None,
        "files": [], "embeds": [], "working_directory": str(Path.cwd()),
        "started_at_ms": ANY,
    }])
    assert all(item[0] != "I will inspect it." for item in progress)


@pytest.mark.asyncio
async def test_batched_file_reads_keep_each_call_and_complete_arguments() -> None:
    provider = MagicMock()
    calls = [
        ToolCallRequest(
            id=f"read-{offset}", name="read_file",
            arguments={"path": "src/" + "very-long-directory/" * 8 + "说明.md", "offset": offset},
        )
        for offset in (1, 200)
    ]
    responses = iter([
        LLMResponse(content="", tool_calls=calls),
        LLMResponse(content="Done", tool_calls=[]),
    ])
    provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(responses))
    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.prepare_call.side_effect = lambda _name, args: (None, args, None)
    tools.execute = AsyncMock(return_value="file contents")
    progress = []

    async def on_progress(content, *, tool_hint=False, tool_events=None):
        progress.append((content, tool_hint, tool_events))

    result = await AgentRunner().run(make_run_spec(
        provider, initial_messages=[], tools=tools, model="test-model",
        max_iterations=2, max_tool_result_chars=_DEFAULTS.max_tool_result_chars,
        concurrent_tools=True, hook=AgentProgressHook(output_events(on_progress=on_progress)),
    ))

    assert result.final_content == "Done"
    assert len(progress) == 4
    for phase, hint in (("start", True), ("end", False)):
        events = [item for content, is_hint, items in progress if is_hint == hint for item in items]
        assert [(item["call_id"], item["name"], item["arguments"]) for item in events] == [
            (call.id, call.name, call.arguments) for call in calls
        ]
        assert [item["phase"] for item in events] == [phase, phase]
        if phase == "end":
            assert [item["result"] for item in events] == ["file contents", "file contents"]


def _notification_run_spec(execute, on_progress, calls, checkpoints):
    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=calls),
        LLMResponse(content="Done"),
    ])
    tools = MagicMock()
    tools.get_definitions.return_value = []
    tools.prepare_call.return_value = (None, {}, None)
    tools.execute = execute

    async def checkpoint(payload):
        checkpoints.append(payload)

    return make_run_spec(
        provider, initial_messages=[], tools=tools, model="test-model",
        max_iterations=2, max_tool_result_chars=_DEFAULTS.max_tool_result_chars,
        concurrent_tools=True, hook=AgentProgressHook(output_events(on_progress=on_progress)),
        checkpoint_callback=checkpoint,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_phase", ["start", "end"])
async def test_tool_notification_failure_settles_results_and_cancels_siblings(failure_phase):
    entered = asyncio.Event()
    release = asyncio.Event()
    stopped = asyncio.Event()
    effects = []
    checkpoints = []
    error = BrokenPipeError("progress consumer closed")

    async def execute(name, arguments):
        if name == "slow":
            entered.set()
            try:
                await release.wait()
                effects.append("slow")
                return "slow result"
            finally:
                stopped.set()
        effects.append("fast")
        return "fast result"

    async def progress(content, *, tool_events=None, **kwargs):
        if any(event["call_id"] == "fast" and event["phase"] == failure_phase
               for event in tool_events or []):
            await entered.wait()
            raise error

    task = asyncio.create_task(AgentRunner().run(_notification_run_spec(
        execute, progress,
        [ToolCallRequest("slow", "slow", {}), ToolCallRequest("fast", "fast", {})],
        checkpoints,
    )))
    try:
        with pytest.raises(BrokenPipeError) as raised:
            await asyncio.wait_for(task, 2)
        assert raised.value is error
        assert stopped.is_set()
        assert effects == (["fast"] if failure_phase == "end" else [])
        if failure_phase == "end":
            checkpoint = checkpoints[-1]
            assert checkpoint["phase"] == "tools_completed"
            slow, fast = checkpoint["completed_tool_results"]
            assert (fast["tool_call_id"], fast["content"]) == ("fast", "fast result")
            assert slow["tool_call_id"] == "slow"
            assert slow["_recovery_interrupted"] is True
            assert "outcome is unknown" in slow["content"]
            assert checkpoint["pending_tool_calls"] == []
            from nanobot.session.recovery import runtime_checkpoint_is_well_formed

            assert runtime_checkpoint_is_well_formed(checkpoint)
        else:
            assert [checkpoint["phase"] for checkpoint in checkpoints] == ["awaiting_tools"]
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await asyncio.wait_for(stopped.wait(), 2)


@pytest.mark.asyncio
async def test_tool_completion_notification_error_preserves_completed_checkpoint():
    checkpoints = []
    error = BrokenPipeError("progress consumer closed")

    async def progress(content, *, tool_events=None, **kwargs):
        if any(event["phase"] == "end" for event in tool_events or []):
            raise error

    with pytest.raises(BrokenPipeError) as raised:
        await AgentRunner().run(_notification_run_spec(
            AsyncMock(return_value="completed effect"), progress,
            [ToolCallRequest("fast", "fast", {})], checkpoints,
        ))
    assert raised.value is error
    assert [checkpoint["phase"] for checkpoint in checkpoints] == ["awaiting_tools", "tools_completed"]
    assert checkpoints[-1]["completed_tool_results"][0]["content"] == "completed effect"
    assert checkpoints[-1]["pending_tool_calls"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_during", ["start", "execution", "end"])
async def test_tool_cancellation_does_not_wait_for_blocked_progress(cancel_during):
    queue = asyncio.Queue(maxsize=1)
    if cancel_during == "start":
        queue.put_nowait([])
    entered = asyncio.Event()
    release = asyncio.Event()
    stopped = asyncio.Event()
    checkpoints = []
    effects = []
    notifications = set()

    async def execute(name, arguments):
        if cancel_during == "execution":
            entered.set()
            try:
                await release.wait()
            finally:
                stopped.set()
        effects.append(name)
        return "completed effect"

    async def progress(content, *, tool_events=None, **kwargs):
        if tool_events:
            notification = asyncio.current_task()
            notifications.add(notification)
            try:
                if any(event["phase"] == cancel_during for event in tool_events):
                    entered.set()
                await queue.put(tool_events)
            finally:
                notifications.remove(notification)

    task = asyncio.create_task(AgentRunner().run(_notification_run_spec(
        execute, progress, [ToolCallRequest("tool", "tool", {})], checkpoints,
    )))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        task.cancel()
        done, _ = await asyncio.wait({task}, timeout=1)
        assert done, "cancellation must settle without a second cancel or queue consumer"
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not notifications
        assert effects == (["tool"] if cancel_during == "end" else [])
        if cancel_during == "end":
            assert checkpoints[-1]["phase"] == "tools_completed"
            assert checkpoints[-1]["completed_tool_results"][0]["content"] == "completed effect"
        elif cancel_during == "execution":
            assert stopped.is_set()
    finally:
        if not queue.empty():
            queue.get_nowait()
        release.set()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_concurrent_tool_batch_emits_shared_batch_id_while_serial_calls_omit_it() -> None:
    from nanobot.agent.tools.base import Tool
    from nanobot.agent.tools.registry import ToolRegistry

    class _BatchProbeTool(Tool):
        def __init__(self, name: str, *, read_only: bool) -> None:
            self._name = name
            self._read_only = read_only

        @property
        def name(self) -> str:
            return self._name

        @property
        def description(self) -> str:
            return self._name

        @property
        def parameters(self) -> dict:
            return {"type": "object", "properties": {}}

        @property
        def read_only(self) -> bool:
            return self._read_only

        async def execute(self, **kwargs) -> str:
            return f"ok:{self._name}"

    tools = ToolRegistry()
    tools.register(_BatchProbeTool("read_one", read_only=True))
    tools.register(_BatchProbeTool("read_two", read_only=True))
    tools.register(_BatchProbeTool("write_one", read_only=False))

    provider = MagicMock()
    responses = iter([
        LLMResponse(
            content="",
            tool_calls=[
                ToolCallRequest(id="c1", name="read_one", arguments={}),
                ToolCallRequest(id="c2", name="read_two", arguments={}),
                ToolCallRequest(id="c3", name="write_one", arguments={}),
            ],
        ),
        LLMResponse(content="Done", tool_calls=[]),
    ])
    provider.chat_stream_with_retry = AsyncMock(side_effect=lambda *a, **kw: next(responses))

    captured: list[dict] = []

    async def on_progress(
        content: str,
        *,
        tool_hint: bool = False,
        tool_events: list[dict] | None = None,
    ) -> None:
        captured.extend(tool_events or [])

    await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "Inspect and edit"}],
        tools=tools,
        model="test-model",
        max_iterations=3,
        max_tool_result_chars=_DEFAULTS.max_tool_result_chars,
        concurrent_tools=True,
        hook=AgentProgressHook(output_events(on_progress=on_progress)),
    ))

    by_call: dict[str, list[dict]] = {}
    for event in captured:
        by_call.setdefault(event["call_id"], []).append(event)

    assert len(by_call["c1"]) == 2
    assert len(by_call["c2"]) == 2
    assert len(by_call["c3"]) == 2
    batch_c1 = {e.get("batch_id") for e in by_call["c1"]}
    batch_c2 = {e.get("batch_id") for e in by_call["c2"]}
    assert batch_c1 == batch_c2 == {"i0:b0"}
    assert all("batch_id" not in e for e in by_call["c3"])


@pytest.mark.asyncio
@pytest.mark.parametrize("segments, expected", [
    (("line 61\n", "line 62"), "line 61\nline 62"),
    (("line 61", "\n  line 62"), "line 61\n  line 62"),
    (("cont", "inuation"), "continuation"),
])
async def test_length_continuation_keeps_stream_whitespace(segments, expected):
    provider = MagicMock()
    responses = iter(segments)
    events = []

    async def publish(event):
        events.append(event)

    async def respond(*, on_content_delta, **kwargs):
        segment = next(responses)
        first = segment == segments[0]
        content = "<think>plan</think>" + segment if first else segment
        await on_content_delta(content)
        return LLMResponse(content=content, finish_reason="length" if first else "stop")

    provider.chat_stream_with_retry = respond
    tools = MagicMock()
    tools.get_definitions.return_value = []
    result = await AgentRunner().run(make_run_spec(
        provider, initial_messages=[{"role": "user", "content": "continue exactly"}],
        tools=tools, model="test-model", max_iterations=3,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=AgentProgressHook(EventSink(publish=publish), streaming=True),
    ))

    assert "".join(event.content for event in events if isinstance(event, StreamDeltaEvent)) == expected
    assert result.final_content == expected
    assert [event.merge_next for event in events if isinstance(event, StreamEndEvent)] == [True, False]
    assert "".join(
        event.content for event in events if isinstance(event, ProgressEvent) and event.reasoning_delta
    ) == "plan"


@pytest.mark.asyncio
async def test_runner_routes_hosted_tool_events_to_structured_progress():
    provider = MagicMock()

    async def chat_stream_with_retry(*, on_content_delta, on_tool_call_delta, **kwargs):
        await on_tool_call_delta({
            "call_id": "local-call",
            "name": "read_file",
            "arguments_delta": "",
        })
        await on_content_delta("Before search.")
        await on_tool_call_delta({
            "kind": "hosted_tool",
            "phase": "start",
            "call_id": "x-search-1",
            "name": "x_search",
            "arguments": {"query": "nanobot oauth"},
            "result": None,
        })
        await on_tool_call_delta({
            "kind": "hosted_tool",
            "phase": "end",
            "call_id": "x-search-1",
            "name": "x_search",
            "arguments": {"query": "nanobot oauth"},
            "result": {"name": "x_semantic_search"},
        })
        await on_content_delta("done")
        return LLMResponse(content="Before search.done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    provider.chat_with_retry = AsyncMock()
    tools = MagicMock()
    tools.get_definitions.return_value = []
    progress_events: list[dict] = []
    progress_text: list[str] = []
    timeline: list[str] = []

    async def progress_cb(content, *, tool_events=None, **kwargs):
        progress_text.append(content)
        if tool_events:
            progress_events.extend(tool_events)
            timeline.extend(f"tool:{event['phase']}" for event in tool_events)

    async def stream_cb(content: str) -> None:
        timeline.append(f"delta:{content}")

    async def end_cb(*, resuming: bool) -> None:
        timeline.append(f"end:{resuming}")

    hook = AgentProgressHook(output_events(
        on_progress=progress_cb, on_stream=stream_cb, on_stream_end=end_cb,
    ), streaming=True)
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "search X"}],
        tools=tools,
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=hook,
    ))

    assert result.final_content == "Before search.done"
    assert result.tools_used == []
    assert result.tool_events == []
    assert progress_events == [
        {
            "version": 1,
            "phase": "start",
            "call_id": "x-search-1",
            "name": "x_search",
            "arguments": {"query": "nanobot oauth"},
            "result": None,
            "error": None,
            "files": [],
            "embeds": [],
        },
        {
            "version": 1,
            "phase": "end",
            "call_id": "x-search-1",
            "name": "x_search",
            "arguments": {"query": "nanobot oauth"},
            "result": {"name": "x_semantic_search"},
            "error": None,
            "files": [],
            "embeds": [],
        },
    ]
    assert progress_text == ["", ""]
    assert timeline == [
        "delta:Before search.", "end:True", "tool:start", "tool:end", "delta:done", "end:False",
    ]
    provider.chat_with_retry.assert_not_awaited()


@pytest.mark.asyncio
async def test_runner_fails_pending_hosted_tool_when_model_request_fails():
    provider = MagicMock()

    async def chat_stream_with_retry(*, on_tool_call_delta, **kwargs):
        await on_tool_call_delta({
            "kind": "hosted_tool",
            "phase": "start",
            "call_id": "x-search-failed",
            "name": "x_search",
            "arguments": {"query": "nanobot oauth"},
            "result": None,
        })
        return LLMResponse(
            content="hosted search backend failed",
            finish_reason="error",
        )

    provider.chat_stream_with_retry = chat_stream_with_retry
    provider.chat_with_retry = AsyncMock()
    tools = MagicMock()
    tools.get_definitions.return_value = []
    progress_events: list[dict] = []

    async def progress_cb(content, *, tool_events=None, **kwargs):
        if tool_events:
            progress_events.extend(tool_events)

    async def stream_cb(_content: str) -> None:
        pass

    hook = AgentProgressHook(output_events(on_progress=progress_cb, on_stream=stream_cb), streaming=True)
    result = await AgentRunner().run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "search X"}],
        tools=tools,
        model="test-model",
        max_iterations=1,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        hook=hook,
    ))

    assert result.stop_reason == "error"
    assert [(event["phase"], event["call_id"]) for event in progress_events] == [
        ("start", "x-search-failed"),
        ("error", "x-search-failed"),
    ]
    assert progress_events[-1] == {
        "version": 1,
        "phase": "error",
        "call_id": "x-search-failed",
        "name": "x_search",
        "arguments": {"query": "nanobot oauth"},
        "result": None,
        "error": "hosted search backend failed",
        "files": [],
        "embeds": [],
    }
    provider.chat_with_retry.assert_not_awaited()


@pytest.mark.asyncio
async def test_runner_emits_write_file_diff_from_tool_execution_snapshots(tmp_path, monkeypatch):
    provider = MagicMock()
    call_count = 0
    progress_events: list[dict] = []
    (tmp_path / "big.txt").write_text("old\n", encoding="utf-8")

    async def progress_cb(content, *, file_edit_events=None, **kwargs):
        if file_edit_events:
            progress_events.extend(file_edit_events)

    tool = WriteFileTool(workspace=tmp_path)
    align = MagicMock(wraps=Indel.opcodes)
    monkeypatch.setattr(Indel, "opcodes", align)

    class Tools:
        def get_definitions(self):
            return [{"type": "function", "function": {"name": "write_file"}}]

        def prepare_call(self, name, params):
            return tool, params, None

    async def chat_stream_with_retry(**kwargs):
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="call-write",
                        name="write_file",
                        arguments={"path": "big.txt", "content": "line\n" * 24},
                    )
                ],
                usage=None,
            )
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = Tools()

    runner = AgentRunner()
    result = await runner.run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "write a large file"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        workspace=tmp_path,
        hook=FileEditActivityHook(events=output_events(on_progress=progress_cb), workspace=tmp_path),
    ))

    assert result.final_content == "done"
    assert align.call_count == 1
    assert progress_events[0]["phase"] == "start"
    assert progress_events[0]["added"] == 0
    assert progress_events[0]["deleted"] == 0
    assert any(
        not event["approximate"]
        and event["phase"] == "end"
        and event["added"] == 24
        and event["deleted"] == 1
        and event["diff"]["format"] == "unified"
        for event in progress_events
    )


@pytest.mark.asyncio
async def test_runner_reuses_edit_diff_for_summary_and_progress(tmp_path, monkeypatch):
    provider = MagicMock()
    call_count = 0
    progress_events: list[dict] = []
    target = tmp_path / "notes.txt"
    target.write_text("old\nkeep\n", encoding="utf-8")

    async def progress_cb(content, *, file_edit_events=None, **kwargs):
        if file_edit_events:
            progress_events.extend(file_edit_events)

    tool = ApplyPatchTool(workspace=tmp_path)
    arguments = {"edits": [
        {"path": str(target), "action": "replace", "old_text": "old", "new_text": "new"},
        {"path": str(target), "action": "add", "new_text": "extra"},
    ]}
    align = MagicMock(wraps=Indel.opcodes)
    monkeypatch.setattr(Indel, "opcodes", align)

    class Tools:
        def get_definitions(self):
            return [tool.to_schema()]

        def prepare_call(self, name, params):
            return tool, params, None

    async def chat_stream_with_retry(**kwargs):
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="call-edit",
                        name="apply_patch",
                        arguments=arguments,
                    )
                ],
                usage=None,
            )
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = Tools()

    runner = AgentRunner()
    result = await runner.run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "edit a file"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        workspace=tmp_path,
        hook=FileEditActivityHook(events=output_events(on_progress=progress_cb), workspace=tmp_path),
    ))

    assert result.final_content == "done"
    assert align.call_count == 1
    assert target.read_text() == "new\nkeep\nextra\n"
    observation = next(m["content"] for m in result.messages if m["role"] == "tool")
    assert observation == "Patch applied:\n- update notes.txt (+2/-1)"
    assert any(
        event["tool"] == "apply_patch"
        and not event["approximate"]
        and event["phase"] == "end"
        and event["added"] == 2
        and event["deleted"] == 1
        and event["diff"]["format"] == "unified"
        for event in progress_events
    )


@pytest.mark.asyncio
async def test_runner_marks_file_edit_activity_failed_when_tool_errors(tmp_path):
    provider = MagicMock()
    call_count = 0
    progress_events: list[dict] = []

    async def progress_cb(content, *, file_edit_events=None, **kwargs):
        if file_edit_events:
            progress_events.extend(file_edit_events)

    tool = WriteFileTool(workspace=tmp_path)

    class Tools:
        def get_definitions(self):
            return [{"type": "function", "function": {"name": "write_file"}}]

        def prepare_call(self, name, params):
            return tool, params, None

    async def chat_stream_with_retry(**kwargs):
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="call-write",
                        name="write_file",
                        arguments={"path": "aborted.txt"},
                    )
                ],
                usage=None,
            )
        return LLMResponse(content="done", tool_calls=[], usage=None)

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = Tools()

    runner = AgentRunner()
    result = await runner.run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "write a file"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        workspace=tmp_path,
        hook=FileEditActivityHook(events=output_events(on_progress=progress_cb), workspace=tmp_path),
    ))

    assert result.stop_reason == "completed"
    assert progress_events[-1]["path"] == "aborted.txt"
    assert progress_events[-1]["phase"] == "error"
    assert progress_events[-1]["status"] == "error"


@pytest.mark.asyncio
async def test_runner_marks_file_edit_activity_failed_when_cancelled(tmp_path):
    provider = MagicMock()
    progress_events: list[dict] = []
    executing = asyncio.Event()
    target = tmp_path / "cancelled.txt"
    target.write_text("old\n", encoding="utf-8")

    async def progress_cb(content, *, file_edit_events=None, **kwargs):
        if file_edit_events:
            progress_events.extend(file_edit_events)

    class SlowWriteTool(WriteFileTool):
        async def execute(self, path=None, content=None, **kwargs):
            executing.set()
            await asyncio.sleep(60)
            return "ok"

    tool = SlowWriteTool(workspace=tmp_path)

    class Tools:
        def get_definitions(self):
            return [{"type": "function", "function": {"name": "write_file"}}]

        def prepare_call(self, name, params):
            return tool, params, None

    async def chat_stream_with_retry(**kwargs):
        return LLMResponse(
            content=None,
            tool_calls=[
                ToolCallRequest(
                    id="call-write",
                    name="write_file",
                    arguments={"path": "cancelled.txt", "content": "new\n"},
                )
            ],
            usage=None,
        )

    provider.chat_stream_with_retry = chat_stream_with_retry
    tools = Tools()

    runner = AgentRunner()
    task = asyncio.create_task(runner.run(make_run_spec(
        provider,
        initial_messages=[{"role": "user", "content": "write a file"}],
        tools=tools,
        model="test-model",
        max_iterations=2,
        max_tool_result_chars=_MAX_TOOL_RESULT_CHARS,
        workspace=tmp_path,
        hook=FileEditActivityHook(events=output_events(on_progress=progress_cb), workspace=tmp_path),
    )))
    await asyncio.wait_for(executing.wait(), timeout=1)

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert [event["phase"] for event in progress_events] == ["start", "error"]
    assert progress_events[-1]["path"] == "cancelled.txt"
    assert progress_events[-1]["status"] == "error"
    assert progress_events[-1]["error"] == "Task interrupted before this tool finished."


