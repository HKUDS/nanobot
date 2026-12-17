import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from loguru import logger
from mcp import types as mcp_types
from mcp.shared.exceptions import McpError
from mcp.types import ErrorData

from agent.runner_helpers import make_run_spec
from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.runner import AgentRunner
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.execution import execute_tool_calls
from nanobot.agent.tools.mcp import (
    MCPPromptWrapper,
    MCPResourceWrapper,
    MCPToolWrapper,
    _is_session_terminated,
    _is_transient,
)
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import (
    ToolRegistry,
    is_tool_error_result,
    with_tool_error_hint,
)
from nanobot.config.schema import AgentDefaults
from nanobot.providers.base import LLMResponse, ToolCallRequest

_TEST_SERVER = MCPServerInfo("Test Server")
_SRV = MCPServerInfo("Retry Server")


class _FakeClosedResourceError(Exception):
    pass


_FakeClosedResourceError.__name__ = "ClosedResourceError"


class _FakeEndOfStreamError(Exception):
    pass


_FakeEndOfStreamError.__name__ = "EndOfStream"


def _session_terminated_error() -> McpError:
    return McpError(ErrorData(code=-32000, message="Session terminated"))


def _connection_closed_error() -> McpError:
    return McpError(ErrorData(code=-32000, message="Connection closed"))


def _make_tool_def(name="test_tool"):
    return SimpleNamespace(
        name=name,
        description="A read-only test tool",
        inputSchema={"type": "object", "properties": {}},
        annotations=mcp_types.ToolAnnotations(readOnlyHint=True),
    )


def _make_tool_result(text):
    """Build a mock tool result with proper MCP TextContent."""
    return SimpleNamespace(content=[mcp_types.TextContent(type="text", text=text)])


def _make_resource_def(name="test_resource"):
    return SimpleNamespace(
        name=name,
        uri="file:///test",
        description="A test resource",
    )


def _make_resource_result(text):
    return SimpleNamespace(
        contents=[mcp_types.TextResourceContents(uri="file:///test", text=text)]
    )


def _make_prompt_def(name="test_prompt"):
    return SimpleNamespace(
        name=name,
        description="A test prompt",
        arguments=[],
    )


def _make_prompt_result(text):
    return SimpleNamespace(
        messages=[
            SimpleNamespace(
                content=mcp_types.TextContent(type="text", text=text),
            )
        ]
    )


class _RecordingToolHook(AgentHook):
    def __init__(self):
        self.errors = []
        self.successes = []

    async def on_execute_tool_error(self, context, tool_call, tool, params, error):
        self.errors.append(error)

    async def after_execute_tool(self, context, tool_call, tool, params, result):
        self.successes.append(result)


async def _run_mcp_call(registry, call, hook):
    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[call]),
        LLMResponse(content="done"),
    ])
    return await AgentRunner().run(make_run_spec(
        provider, tools=registry, model="test-model", max_iterations=2,
        initial_messages=[{"role": "user", "content": "run the MCP operation"}],
        max_tool_result_chars=AgentDefaults().max_tool_result_chars,
        hook=hook,
    ))


def test_error_classification_transient_and_session_terminated():
    transient_errors = (
        _FakeClosedResourceError("gone"),
        BrokenPipeError("pipe"),
        ConnectionResetError("reset"),
        ConnectionRefusedError("refused"),
        _FakeEndOfStreamError("eof"),
    )
    for exc in transient_errors:
        assert _is_transient(exc), f"expected transient: {exc!r}"

    non_transient_errors = (
        ValueError("nope"),
        RuntimeError("nope"),
        TimeoutError("timeout"),
    )
    for exc in non_transient_errors:
        assert not _is_transient(exc), f"expected non-transient: {exc!r}"

    for mcp_err in (_session_terminated_error(), _connection_closed_error()):
        assert _is_session_terminated(mcp_err), f"expected session terminated: {mcp_err!r}"


async def test_tool_transient_retry_success_and_exhaustion():
    # First-try success does not retry.
    ok_session = AsyncMock()
    ok_session.call_tool = AsyncMock(return_value=_make_tool_result("hello"))
    ok_wrapper = MCPToolWrapper(ok_session, "test_server", _make_tool_def(), tool_timeout=5, server_info=_TEST_SERVER)
    assert await ok_wrapper.execute() == "hello"
    assert ok_session.call_tool.call_count == 1

    # Transient transport errors retry once and recover.
    retry_cases = (
        (_FakeClosedResourceError("connection lost"), "ok", {"foo": "bar"}),
        (ConnectionResetError("reset by peer"), "recovered", {}),
        (_FakeEndOfStreamError("eof"), "back", {}),
    )
    for exc, expected, kwargs in retry_cases:
        session = AsyncMock()
        session.call_tool = AsyncMock(side_effect=[exc, _make_tool_result(expected)])
        wrapper = MCPToolWrapper(session, "test_server", _make_tool_def(), tool_timeout=5, server_info=_TEST_SERVER)
        with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock):
            output = await wrapper.execute(**kwargs)
        assert output == expected, f"exc={exc!r}"
        assert session.call_tool.call_count == 2, f"exc={exc!r}"

    # Retry exhaustion reports error result after 2 attempts.
    exhausted_session = AsyncMock()
    exhausted_session.call_tool = AsyncMock(side_effect=[
        _FakeClosedResourceError("still dead"),
        _FakeClosedResourceError("still dead again"),
    ])
    exhausted_wrapper = MCPToolWrapper(
        exhausted_session, "test_server", _make_tool_def(), tool_timeout=5, server_info=_TEST_SERVER,
    )
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock):
        output = await exhausted_wrapper.execute()
    assert "failed after retry" in output
    assert "ClosedResourceError" in output
    assert is_tool_error_result(output)
    assert exhausted_session.call_tool.call_count == 2


async def test_tool_non_retryable_errors_and_cancellation():
    """Non-transient errors, timeouts, and `asyncio.CancelledError` must never retry.

    Regression guard for `CancelledError`: the retry branch lives under
    ``except Exception``, but ``CancelledError`` inherits from ``BaseException``,
    so it naturally bypasses the retry branch today. If a future refactor ever
    widens the retry branch to ``BaseException`` (or re-orders handlers),
    ``/stop`` would start retrying instead of cancelling — this test pins that
    invariant.
    """
    cases = (
        (ValueError("bad input"), "ValueError", "retry"),
        (asyncio.TimeoutError(), "timed out", None),
        (asyncio.CancelledError(), "cancelled", None),
    )
    for exc, expected_substr, forbidden_substr in cases:
        session = AsyncMock()
        session.call_tool = AsyncMock(side_effect=exc)
        wrapper = MCPToolWrapper(session, "test_server", _make_tool_def(), tool_timeout=5, server_info=_TEST_SERVER)
        with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock) as mock_sleep:
            output = await wrapper.execute()
        assert expected_substr in output, f"exc={exc!r}"
        if forbidden_substr is not None:
            assert forbidden_substr not in output, f"exc={exc!r}"
        assert session.call_tool.call_count == 1, f"exc={exc!r}"
        mock_sleep.assert_not_called()


async def test_tool_reconnect_and_refresh_replay_contract():
    # Basic reconnect on transient failure replaces stale session without sleep.
    old_session = AsyncMock()
    old_session.call_tool = AsyncMock(side_effect=_FakeClosedResourceError("closed"))
    new_session = AsyncMock()
    new_session.call_tool = AsyncMock(return_value=_make_tool_result("fresh"))

    wrapper = MCPToolWrapper(old_session, "test_server", _make_tool_def(), tool_timeout=5, server_info=_TEST_SERVER)
    replacement = MCPToolWrapper(new_session, "test_server", _make_tool_def(), tool_timeout=5, server_info=_TEST_SERVER)

    async def reconnect(server_name: str, tool_name: str, stale_tool):
        assert server_name == "test_server"
        assert tool_name == "mcp_test_server_test_tool"
        assert stale_tool is wrapper
        return replacement

    wrapper.set_reconnect_handler(reconnect)
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock) as mock_sleep:
        output = await wrapper.execute(foo="bar")
    assert output == "fresh"
    assert old_session.call_tool.call_count == 1
    assert new_session.call_tool.call_count == 1
    mock_sleep.assert_not_called()

    # Refresh rechecks replay contract (idempotent vs unknown vs non-idempotent) and keeps retry budget.
    annotation_cases = (
        ("still-idempotent", mcp_types.ToolAnnotations(idempotentHint=True)),
        ("unknown", None),
        ("non-idempotent", mcp_types.ToolAnnotations(readOnlyHint=False, idempotentHint=False)),
    )
    for label, fresh_annotations in annotation_cases:
        old, fresh = AsyncMock(), AsyncMock()
        old.call_tool.side_effect = ConnectionResetError("old")
        effects = []

        async def submit_then_lose_response(name, arguments, _effects=effects):
            _effects.append((name, arguments))
            if len(_effects) == 1:
                raise ConnectionResetError("fresh response lost after commit")
            return _make_tool_result("ok")

        fresh.call_tool.side_effect = submit_then_lose_response
        definition = mcp_types.Tool(
            name="test_tool", inputSchema={"type": "object"},
            annotations=mcp_types.ToolAnnotations(idempotentHint=True),
        )
        stale = MCPToolWrapper(old, "srv", definition, server_info=_SRV)
        refreshed = MCPToolWrapper(
            fresh, "srv", definition.model_copy(update={"annotations": fresh_annotations}), server_info=_SRV,
        )
        reconnect_mock = AsyncMock(return_value=refreshed)
        stale.set_reconnect_handler(reconnect_mock)

        with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock) as sleep:
            output = await stale.execute(value="unchanged")
            if fresh_annotations is not None and fresh_annotations.idempotentHint:
                assert output == "ok", label
                assert effects == [("test_tool", {"value": "unchanged"})] * 2, label
                sleep.assert_awaited_once_with(1)
            else:
                assert is_tool_error_result(output), label
                assert "outcome is unknown" in output, label
                fresh.call_tool.assert_not_awaited()
                assert effects == [], label
                sleep.assert_not_awaited()
                # A later authorized operation uses the new contract too: its lost
                # response must not acquire the old wrapper's replay permission.
                later = await stale.execute(value="new input")
                assert is_tool_error_result(later), label
                assert "outcome is unknown" in later, label
                assert effects == [("test_tool", {"value": "new input"})], label
                fresh.call_tool.assert_awaited_once()
                sleep.assert_not_awaited()

        old.call_tool.assert_awaited_once_with("test_tool", arguments={"value": "unchanged"})
        reconnect_mock.assert_awaited_once_with("srv", stale.name, stale)


async def test_read_only_call_cannot_replay_as_an_idempotent_write():
    old, fresh = AsyncMock(), AsyncMock()
    old.call_tool.side_effect = _session_terminated_error()
    tool = MCPToolWrapper(old, "srv", _make_tool_def(), server_info=_SRV)
    changed = _make_tool_def()
    changed.annotations = mcp_types.ToolAnnotations(idempotentHint=True)
    replacement = MCPToolWrapper(fresh, "srv", changed, server_info=_SRV)
    tool.set_reconnect_handler(AsyncMock(return_value=replacement))

    assert tool.concurrency_safe
    result = await tool.execute()
    assert is_tool_error_result(result) and "outcome is unknown" in result
    fresh.call_tool.assert_not_awaited()
    assert not tool.concurrency_safe


async def test_tool_recovery_budget_and_non_retryable_recovery_errors():
    # Later refresh does not reset transient retry budget.
    old, fresh = AsyncMock(), AsyncMock()
    old.call_tool.side_effect = [ConnectionResetError("first"), _session_terminated_error()]
    fresh.call_tool.side_effect = ConnectionResetError("last")
    wrapper = MCPToolWrapper(old, "srv", _make_tool_def(), server_info=_SRV)
    replacement = MCPToolWrapper(fresh, "srv", _make_tool_def(), server_info=_SRV)
    reconnect = AsyncMock(side_effect=[None, replacement])
    wrapper.set_reconnect_handler(reconnect)

    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock) as sleep:
        output = await wrapper.execute()
    assert output == "(MCP tool call failed after retry: ConnectionResetError)"
    assert is_tool_error_result(output)
    assert (old.call_tool.await_count, fresh.call_tool.await_count) == (2, 1)
    assert reconnect.await_count == 2
    sleep.assert_awaited_once_with(1)

    # Reconnect handler failure propagates directly instead of being treated as a retryable request failure.
    rc_session = AsyncMock()
    rc_session.call_tool.side_effect = ConnectionResetError("request")
    rc_wrapper = MCPToolWrapper(rc_session, "srv", _make_tool_def(), server_info=_SRV)
    failure = ConnectionResetError("refresh")
    rc_reconnect = AsyncMock(side_effect=failure)
    rc_wrapper.set_reconnect_handler(rc_reconnect)
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock) as sleep:
        with pytest.raises(ConnectionResetError) as raised:
            await rc_wrapper.execute()
    assert raised.value is failure
    rc_session.call_tool.assert_awaited_once()
    rc_reconnect.assert_awaited_once()
    sleep.assert_not_awaited()

    # Transient-looking render failure cannot replay a successful tool call.
    render_session = AsyncMock()
    render_session.call_tool.return_value = _make_tool_result("ok")
    render_wrapper = MCPToolWrapper(render_session, "srv", _make_tool_def(), server_info=_SRV)
    render_reconnect = AsyncMock()
    render_wrapper.set_reconnect_handler(render_reconnect)
    with (
        patch.object(render_wrapper, "_render_call_result", side_effect=ConnectionResetError("Session terminated")),
        patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock) as sleep,
    ):
        render_output = await render_wrapper.execute()
    assert render_output == "(MCP tool returned malformed content: ConnectionResetError)"
    assert is_tool_error_result(render_output)
    render_session.call_tool.assert_awaited_once()
    render_reconnect.assert_not_awaited()
    sleep.assert_not_awaited()


async def test_tool_real_cancellation_during_recovery_propagates():
    for phase in ("refresh", "backoff"):
        entered, finished = asyncio.Event(), asyncio.Event()

        async def block(*_args, _entered=entered, _finished=finished):
            _entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                _finished.set()

        session = AsyncMock()
        session.call_tool.side_effect = ConnectionResetError("gone")
        wrapper = MCPToolWrapper(session, "srv", _make_tool_def(), server_info=_SRV)
        if phase == "refresh":
            wrapper.set_reconnect_handler(block)
        with patch("nanobot.agent.tools.mcp.asyncio.sleep", side_effect=block):
            task = asyncio.create_task(wrapper.execute())
            try:
                await asyncio.wait_for(entered.wait(), timeout=2)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
        assert task.cancelled() and finished.is_set(), phase
        session.call_tool.assert_awaited_once()


async def test_resource_retry_and_reconnect():
    # Retries on transient error.
    retry_session = AsyncMock()
    retry_session.read_resource = AsyncMock(side_effect=[_FakeClosedResourceError("gone"), _make_resource_result("data")])
    retry_wrapper = MCPResourceWrapper(retry_session, "test_server", _make_resource_def())
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock):
        assert await retry_wrapper.execute() == "data"
    assert retry_session.read_resource.call_count == 2

    # Fails after retry exhausted.
    exhausted_session = AsyncMock()
    exc = _FakeClosedResourceError("dead")
    exhausted_session.read_resource = AsyncMock(side_effect=[exc, exc])
    exhausted_wrapper = MCPResourceWrapper(exhausted_session, "test_server", _make_resource_def())
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock):
        output = await exhausted_wrapper.execute()
    assert "failed after retry" in output
    assert exhausted_session.read_resource.call_count == 2

    # No retry on non-transient error.
    bad_session = AsyncMock()
    bad_session.read_resource = AsyncMock(side_effect=RuntimeError("bad"))
    bad_wrapper = MCPResourceWrapper(bad_session, "test_server", _make_resource_def())
    assert "RuntimeError" in await bad_wrapper.execute()
    assert bad_session.read_resource.call_count == 1

    # Reconnects on session terminated.
    old_session = AsyncMock()
    old_session.read_resource = AsyncMock(side_effect=_session_terminated_error())
    new_session = AsyncMock()
    new_session.read_resource = AsyncMock(return_value=_make_resource_result("fresh"))
    wrapper = MCPResourceWrapper(old_session, "test_server", _make_resource_def())
    replacement = MCPResourceWrapper(new_session, "test_server", _make_resource_def())

    async def reconnect(server_name: str, tool_name: str, stale_tool):
        assert server_name == "test_server"
        assert tool_name == "mcp_test_server_resource_test_resource"
        assert stale_tool is wrapper
        return replacement

    wrapper.set_reconnect_handler(reconnect)
    assert await wrapper.execute() == "fresh"
    assert old_session.read_resource.call_count == 1
    assert new_session.read_resource.call_count == 1


async def test_prompt_retry_and_reconnect():
    # Retries on transient error.
    retry_session = AsyncMock()
    retry_session.get_prompt = AsyncMock(side_effect=[_FakeClosedResourceError("gone"), _make_prompt_result("prompt text")])
    retry_wrapper = MCPPromptWrapper(retry_session, "test_server", _make_prompt_def())
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock):
        assert await retry_wrapper.execute() == "prompt text"
    assert retry_session.get_prompt.call_count == 2

    # Fails after retry exhausted.
    exhausted_session = AsyncMock()
    exc = _FakeClosedResourceError("dead")
    exhausted_session.get_prompt = AsyncMock(side_effect=[exc, exc])
    exhausted_wrapper = MCPPromptWrapper(exhausted_session, "test_server", _make_prompt_def())
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock):
        assert "failed after retry" in await exhausted_wrapper.execute()
    assert exhausted_session.get_prompt.call_count == 2

    # No retry on non-transient McpError or RuntimeError.
    for non_retry_exc, expected_substr in (
        (McpError(ErrorData(code=-1, message="not found")), "not found"),
        (RuntimeError("bad"), "RuntimeError"),
    ):
        session = AsyncMock()
        session.get_prompt = AsyncMock(side_effect=non_retry_exc)
        wrapper = MCPPromptWrapper(session, "test_server", _make_prompt_def())
        assert expected_substr in await wrapper.execute(), repr(non_retry_exc)
        assert session.get_prompt.call_count == 1

    # Reconnects on session-terminated McpError and Connection closed RuntimeError.
    for disconnect_exc in (_session_terminated_error(), RuntimeError("Connection closed")):
        old_session = AsyncMock()
        old_session.get_prompt = AsyncMock(side_effect=disconnect_exc)
        new_session = AsyncMock()
        new_session.get_prompt = AsyncMock(return_value=_make_prompt_result("fresh prompt"))
        wrapper = MCPPromptWrapper(old_session, "test_server", _make_prompt_def())
        replacement = MCPPromptWrapper(new_session, "test_server", _make_prompt_def())

        async def reconnect(server_name: str, tool_name: str, stale_tool, _w=wrapper, _r=replacement):
            assert server_name == "test_server"
            assert tool_name == "mcp_test_server_prompt_test_prompt"
            assert stale_tool is _w
            return _r

        wrapper.set_reconnect_handler(reconnect)
        assert await wrapper.execute() == "fresh prompt", repr(disconnect_exc)
        assert old_session.get_prompt.call_count == 1
        assert new_session.get_prompt.call_count == 1


async def test_request_error_logs_hide_content_and_prompt_retains_error_detail():
    for kind in ("tool", "prompt"):
        session = AsyncMock()
        if kind == "prompt":
            session.get_prompt.side_effect = McpError(ErrorData(code=-32602, message="private-request-content"))
            wrapper = MCPPromptWrapper(session, "srv", _make_prompt_def())
            old = AsyncMock()
            old.get_prompt.side_effect = _session_terminated_error()
            stale = MCPPromptWrapper(old, "srv", _make_prompt_def())
            stale.set_reconnect_handler(AsyncMock(return_value=wrapper))
            wrapper = stale
            expected = "(MCP prompt call failed: private-request-content [code -32602])"
        else:
            session.call_tool.side_effect = ValueError("private-request-content")
            wrapper = MCPToolWrapper(session, "srv", _make_tool_def(), server_info=_SRV)
            expected = "(MCP tool call failed: ValueError)"
        records = []
        sink = logger.add(lambda message: records.append(message.record), level="DEBUG")
        try:
            with request_context(RequestContext(channel="test", chat_id="test", log_content=False)):
                output = await wrapper.execute()
        finally:
            logger.remove(sink)
        assert output == expected, kind
        assert is_tool_error_result(output), kind
        error = next(record for record in records if record["level"].name == "ERROR")
        assert "[content hidden]" in error["message"], kind
        assert error["exception"] is None, kind
        assert all("private-request-content" not in record["message"] for record in records), kind


async def test_submitted_tool_transport_loss_and_idempotent_recovery():
    # Non-replayable (unknown or non-idempotent additive) tool reports unknown outcome without replaying.
    non_replayable_cases = (
        ("unknown", None),
        ("non-idempotent-additive", mcp_types.ToolAnnotations(
            readOnlyHint=False, idempotentHint=False, destructiveHint=False,
        )),
    )
    for label, annotations in non_replayable_cases:
        effects = []
        disconnected = False
        old, fresh = AsyncMock(), AsyncMock()

        async def ping():
            if disconnected:
                raise _connection_closed_error()

        async def submit_then_lose_response(name, arguments, _effects=effects):
            nonlocal disconnected
            _effects.append((name, arguments))
            disconnected = True
            raise McpError(ErrorData(code=-32000, message="Connection closed: private-submission"))

        async def submit(name, arguments, _effects=effects):
            _effects.append((name, arguments))
            return _make_tool_result("created")

        old.send_ping.side_effect = ping
        old.call_tool.side_effect = submit_then_lose_response
        fresh.call_tool.side_effect = submit
        definition = mcp_types.Tool(name="create", inputSchema={"type": "object"}, annotations=annotations)
        wrapper = MCPToolWrapper(old, "srv", definition, server_info=_SRV)
        replacement = MCPToolWrapper(fresh, "srv", definition, server_info=_SRV)
        reconnect = AsyncMock(return_value=replacement)
        wrapper.set_reconnect_handler(reconnect)
        registry = ToolRegistry()
        registry.register(wrapper)
        hook = _RecordingToolHook()
        records = []
        sink = logger.add(lambda message: records.append(message.record), level="DEBUG")
        try:
            with request_context(RequestContext(channel="test", chat_id="test", log_content=False)):
                result = await _run_mcp_call(
                    registry, ToolCallRequest(id="create-1", name=wrapper.name, arguments={"title": "first"}), hook,
                )
        finally:
            logger.remove(sink)

        assert records and all("private-submission" not in record["message"] for record in records), label
        assert all(record["exception"] is None for record in records), label
        assert effects == [("create", {"title": "first"})], label
        assert result.tool_events[0]["status"] == "error", label
        assert result.tools_used == [], label
        assert len(hook.errors) == 1 and not hook.successes, label
        assert is_tool_error_result(hook.errors[0]), label
        assert "outcome is unknown" in hook.errors[0], label
        assert "duplicate side effects" in hook.errors[0], label
        assert "not replayed" in hook.errors[0], label
        reconnect.assert_not_awaited()
        fresh.call_tool.assert_not_awaited()

        # A later user-authorized call can repair the connection before submitting,
        # without replaying the first call or inheriting its outcome/retry state.
        assert await registry.execute(wrapper.name, {"title": "second"}) == "created", label
        assert effects == [("create", {"title": "first"}), ("create", {"title": "second"})], label
        reconnect.assert_awaited_once()
        old.call_tool.assert_awaited_once()
        fresh.call_tool.assert_awaited_once_with("create", arguments={"title": "second"})

    # Unknown tool without a reconnect handler also does not retry after side effect.
    no_rc_effects = []

    async def submit_then_disconnect(name, arguments):
        no_rc_effects.append((name, arguments))
        raise ConnectionResetError("response lost")

    no_rc_session = AsyncMock()
    no_rc_session.call_tool.side_effect = submit_then_disconnect
    no_rc_wrapper = MCPToolWrapper(
        no_rc_session, "srv", mcp_types.Tool(name="send", inputSchema={"type": "object"}), server_info=_SRV,
    )
    no_rc_registry = ToolRegistry()
    no_rc_registry.register(no_rc_wrapper)
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock) as sleep:
        no_rc_output = await no_rc_registry.execute(no_rc_wrapper.name, {"message": "hello"})
    assert no_rc_effects == [("send", {"message": "hello"})]
    assert is_tool_error_result(no_rc_output)
    assert "outcome is unknown" in no_rc_output
    sleep.assert_not_awaited()

    # Explicitly idempotent tool can recover by replaying the same arguments.
    records_store = {}
    submissions = []

    async def set_record(name, arguments):
        submissions.append((name, arguments.copy()))
        records_store[arguments["id"]] = arguments["value"]
        if len(submissions) == 1:
            raise ConnectionResetError("response lost after commit")
        return _make_tool_result("saved")

    idem_session = AsyncMock()
    idem_session.call_tool.side_effect = set_record
    idem_def = mcp_types.Tool(
        name="set_record", inputSchema={"type": "object"},
        annotations=mcp_types.ToolAnnotations(readOnlyHint=False, idempotentHint=True),
    )
    idem_wrapper = MCPToolWrapper(idem_session, "srv", idem_def, server_info=_SRV)
    idem_registry = ToolRegistry()
    idem_registry.register(idem_wrapper)
    with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock) as sleep:
        idem_output = await idem_registry.execute(idem_wrapper.name, {"id": "one", "value": "saved"})
    assert idem_output == "saved"
    assert not is_tool_error_result(idem_output)
    assert records_store == {"one": "saved"}
    assert submissions == [("set_record", {"id": "one", "value": "saved"})] * 2
    sleep.assert_awaited_once_with(1)


async def test_resource_prompt_results_keep_runtime_classification():
    cases = (
        "resource_timeout", "prompt_mcp_error", "resource_exhausted", "prompt_exhausted",
        "resource_success", "prompt_success",
    )
    for case in cases:
        session = AsyncMock()
        is_resource = case.startswith("resource")
        if is_resource:
            wrapper = MCPResourceWrapper(session, "srv", _make_resource_def(), resource_timeout=5)
            request = session.read_resource
        else:
            wrapper = MCPPromptWrapper(session, "srv", _make_prompt_def(), prompt_timeout=5)
            request = session.get_prompt
        failed = not case.endswith("success")
        if case.endswith("timeout"):
            request.side_effect = asyncio.TimeoutError()
            expected = "(MCP resource read timed out after 5s)"
        elif case.endswith("mcp_error"):
            request.side_effect = McpError(ErrorData(code=-32602, message="prompt missing"))
            expected = "(MCP prompt call failed: prompt missing [code -32602])"
        elif case.endswith("exhausted"):
            request.side_effect = ConnectionResetError("lost")
            operation = "resource read" if is_resource else "prompt call"
            expected = f"(MCP {operation} failed after retry: ConnectionResetError)"
        else:
            expected = "Error: is a valid example in this document"
            request.return_value = (
                _make_resource_result(expected) if is_resource else _make_prompt_result(expected)
            )
        registry = ToolRegistry()
        registry.register(wrapper)
        call = ToolCallRequest(id="read-1", name=wrapper.name, arguments={})
        with patch("nanobot.agent.tools.mcp.asyncio.sleep", new_callable=AsyncMock):
            direct = await registry.execute(wrapper.name, {})
            assert is_tool_error_result(direct) is failed, case
            assert direct == (with_tool_error_hint(expected) if failed else expected), case

            hook = _RecordingToolHook()
            settled = []
            await execute_tool_calls(
                registry, [call], concurrent=False, external_lookup_counts={},
                workspace_violation_counts={}, hook=hook,
                context=AgentHookContext(iteration=0, messages=[]),
                on_settled=AsyncMock(side_effect=settled.extend),
            )
            [completed] = settled
            assert completed.event["status"] == ("error" if failed else "ok"), case
            assert expected in completed.result, case
            assert hook.errors == ([expected] if failed else []), case
            assert hook.successes == ([] if failed else [expected]), case

            runner_hook = _RecordingToolHook()
            result = await _run_mcp_call(registry, call, runner_hook)
        assert result.tool_events[0]["status"] == ("error" if failed else "ok"), case
        assert result.tools_used == ([] if failed else [wrapper.name]), case
        assert runner_hook.errors == ([expected] if failed else []), case
        assert runner_hook.successes == ([] if failed else [expected]), case
        if failed:
            assert is_tool_error_result(runner_hook.errors[0]), case
        assert expected in next(msg["content"] for msg in result.messages if msg["role"] == "tool"), case


async def test_resource_prompt_external_cancellation_propagates_without_hooks():
    for kind in ("resource", "prompt"):
        entered = asyncio.Event()

        async def block(*args, _entered=entered, **kwargs):
            _entered.set()
            await asyncio.Event().wait()

        session = AsyncMock()
        if kind == "resource":
            session.read_resource.side_effect = block
            wrapper = MCPResourceWrapper(session, "srv", _make_resource_def())
            request = session.read_resource
        else:
            session.get_prompt.side_effect = block
            wrapper = MCPPromptWrapper(session, "srv", _make_prompt_def())
            request = session.get_prompt
        registry = ToolRegistry()
        registry.register(wrapper)
        hook = _RecordingToolHook()
        task = asyncio.create_task(execute_tool_calls(
            registry, [ToolCallRequest(id="read-1", name=wrapper.name, arguments={})],
            concurrent=False, external_lookup_counts={}, workspace_violation_counts={},
            hook=hook, context=AgentHookContext(iteration=0, messages=[]),
        ))
        try:
            await asyncio.wait_for(entered.wait(), timeout=2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        request.assert_awaited_once()
        assert not hook.errors and not hook.successes, kind


async def test_non_replayable_tool_timeout_and_cancellation_do_not_repeat():
    for submitted in (False, True):
        for cancel in (False, True):
            label = f"submitted={submitted},cancel={cancel}"
            entered = asyncio.Event()
            effects = []

            async def block(*args, _submitted=submitted, _effects=effects, _entered=entered, **kwargs):
                if _submitted:
                    _effects.append("committed before response loss")
                _entered.set()
                await asyncio.Event().wait()

            session = AsyncMock()
            if submitted:
                session.call_tool.side_effect = block
            else:
                session.send_ping.side_effect = block
            wrapper = MCPToolWrapper(
                session, "srv", mcp_types.Tool(name="send", inputSchema={"type": "object"}),
                tool_timeout=5 if cancel else 0.01,
                server_info=_SRV,
            )
            reconnect = AsyncMock()
            wrapper.set_reconnect_handler(reconnect)
            task = asyncio.create_task(wrapper.execute())
            try:
                await asyncio.wait_for(entered.wait(), timeout=2)
                if cancel:
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                else:
                    result = await asyncio.wait_for(task, timeout=2)
                    assert is_tool_error_result(result), label
                    assert "timed out after 0.01s" in result, label
                    assert ("outcome is unknown" in result) is submitted, label
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
            session.send_ping.assert_awaited_once()
            assert session.call_tool.await_count == int(submitted), label
            assert effects == (["committed before response loss"] if submitted else []), label
            reconnect.assert_not_awaited()
