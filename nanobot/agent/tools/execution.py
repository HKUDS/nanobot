from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from functools import cache
from typing import Any, cast

from loguru import logger

from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import tool_log_content_allowed
from nanobot.agent.tools.file_state import file_read_context
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result, with_tool_error_hint
from nanobot.agent.tools.tool_search import discovery_target
from nanobot.providers.base import ToolCallRequest
from nanobot.utils.runtime import (
    repeated_external_lookup_error,
    repeated_workspace_violation_error,
)

_SSRF_MARKERS: tuple[str, ...] = (
    "internal/private url detected",
    "private/internal address",
    "private address",
)
_SSRF_BOUNDARY_NOTE = (
    "The URL safety check blocked this request. Do not retry via another tool or route. "
    "Ask for a local file, log, screenshot, or safe public URL instead. "
    "If the user confirms this is a trusted private target, ask them to add "
    "its exact IP/CIDR to tools.ssrfWhitelist."
)
_WORKSPACE_VIOLATION_MARKERS: tuple[str, ...] = (
    "outside the configured workspace",
    "outside allowed directory",
    "working_dir is outside",
    "working_dir could not be resolved",
    "path outside working dir",
    "path traversal detected",
)


@dataclass(frozen=True)
class ToolCallResult:
    tool_call: ToolCallRequest
    result: Any
    event: dict[str, str]


async def execute_tool_calls(
    tools: ToolRegistry,
    tool_calls: list[ToolCallRequest],
    *,
    concurrent: bool,
    external_lookup_counts: dict[str, int],
    workspace_violation_counts: dict[str, int],
    hook: AgentHook,
    context: AgentHookContext,
    model_messages: list[dict[str, Any]] | None = None,
    compacted_tool_results: set[str] | None = None,
    on_settled: Callable[[list[ToolCallResult]], Awaitable[None]] | None = None,
) -> None:
    @cache
    def read_results() -> dict[str, str]:
        return {
            message["tool_call_id"]: message["content"]
            for message in model_messages or []
            if message.get("role") == "tool"
            and isinstance(message.get("tool_call_id"), str)
            and isinstance(message.get("content"), str)
            and message["tool_call_id"] not in (compacted_tool_results or ())
        }
    preflight_errors = await _preflight_tool_calls(tools, tool_calls)
    tool_results: list[ToolCallResult | None] = [None] * len(tool_calls)

    async def execute(
        index: int,
        tool_call: ToolCallRequest,
        *,
        batch_id: str | None = None,
    ) -> None:
        _, event_call = discovery_target(tools, tool_call)
        call_context = replace(
            context,
            tool_calls=[event_call],
            tool_results=[],
            tool_events=[],
            tool_batch_id=batch_id,
        )
        try:
            await hook.on_tool_execution_event(call_context)
            result, event = await _execute_tool_call_inner(
                tools, tool_call, external_lookup_counts, workspace_violation_counts,
                hook, context, read_results, preflight_errors,
            )
        except asyncio.CancelledError:
            cancelled = replace(call_context, tool_results=["Tool execution cancelled"], tool_events=[{
                "name": event_call.name, "status": "error", "detail": "cancelled",
            }])
            notification = asyncio.create_task(hook.on_tool_execution_event(cancelled))
            try:
                await asyncio.sleep(0)
            finally:
                notification.cancel()
                await asyncio.gather(notification, return_exceptions=True)
            raise
        tool_results[index] = ToolCallResult(tool_call, result, event)
        await hook.on_tool_execution_event(replace(
            call_context, tool_results=[result], tool_events=[event],
        ))

    try:
        offset = 0
        for batch_index, batch in enumerate(_partition_tool_batches(tools, tool_calls, concurrent=concurrent)):
            if concurrent and len(batch) > 1:
                batch_id = f"i{context.iteration}:b{batch_index}"
                tasks = [
                    asyncio.create_task(execute(offset + index, tool_call, batch_id=batch_id))
                    for index, tool_call in enumerate(batch)
                ]
                try:
                    await asyncio.gather(*tasks)
                except BaseException:
                    # gather propagates the first error while sibling tools can still act.
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
                    raise
            else:
                for index, tool_call in enumerate(batch):
                    await execute(offset + index, tool_call)
            offset += len(batch)
    finally:
        settled = [result for result in tool_results if result is not None]
        if settled and on_settled is not None:
            await on_settled(settled)


async def _preflight_tool_calls(
    run_tools: ToolRegistry,
    tool_calls: list[ToolCallRequest],
) -> dict[str, ToolResult]:
    """Run each tool's batch preflight before any call in the model response executes."""
    if not callable(getattr(run_tools, "get", None)):
        return {}

    grouped: dict[str, list[ToolCallRequest]] = {}
    grouped_tools: dict[str, Tool] = {}
    for wire_call in tool_calls:
        tools, call = discovery_target(run_tools, wire_call)
        tool = tools.get(call.name)
        if not isinstance(tool, Tool) or type(tool).preflight_tool_calls is Tool.preflight_tool_calls:
            continue
        if callable(getattr(tools, "prepare_call", None)):
            tool, params, prep_error = tools.prepare_call(call.name, call.arguments)
            if prep_error or tool is None:
                continue
            call = replace(call, arguments=params)
        grouped.setdefault(call.name, []).append(call)
        grouped_tools[call.name] = tool

    errors: dict[str, ToolResult] = {}
    for name, calls in grouped.items():
        tool = grouped_tools[name]
        try:
            guarded = await tool.preflight_tool_calls(calls)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.opt(exception=exc if tool_log_content_allowed() else False).error(
                "Tool {} batch preflight failed", name,
            )
            failure = ToolResult.error(f"Error: {name} preflight failed ({type(exc).__name__})")
            errors.update({call.id: failure for call in calls})
            continue

        call_ids = {call.id for call in calls}
        for call_id, error in guarded.items():
            if call_id not in call_ids:
                logger.warning("Tool {} preflight returned unknown call ID {}", name, call_id)
                continue
            errors[call_id] = error
    return errors


async def _execute_tool_call_inner(
    run_tools: ToolRegistry,
    wire_call: ToolCallRequest,
    external_lookup_counts: dict[str, int],
    workspace_violation_counts: dict[str, int],
    hook: AgentHook,
    context: AgentHookContext,
    read_results: Callable[[], dict[str, str]],
    preflight_errors: dict[str, ToolResult],
) -> tuple[Any, dict[str, str]]:
    tools, tool_call = discovery_target(run_tools, wire_call)
    if preflight_error := preflight_errors.get(tool_call.id):
        return preflight_error, {
            "name": tool_call.name,
            "status": "error",
            "detail": _event_detail("preflight_blocked: ", preflight_error),
        }

    lookup_error = repeated_external_lookup_error(
        tool_call.name,
        tool_call.arguments,
        external_lookup_counts,
    )
    if lookup_error:
        event = {
            "name": tool_call.name,
            "status": "error",
            "detail": "repeated external lookup blocked",
        }
        return with_tool_error_hint(lookup_error), event

    prepare_call = cast(
        Callable[[str, Any], object] | None,
        getattr(tools, "prepare_call", None),
    )
    tool, params, prep_error = None, tool_call.arguments, None
    if callable(prepare_call):
        prepared = prepare_call(tool_call.name, tool_call.arguments)
        if isinstance(prepared, tuple):
            prepared_tuple = cast(tuple[object, ...], prepared)
            if len(prepared_tuple) == 3:
                tool, params, prep_error = cast(tuple[Any, Any, str | None], prepared_tuple)
    if prep_error:
        payload = with_tool_error_hint(prep_error)
        event = {
            "name": tool_call.name,
            "status": "error",
            "detail": prep_error.split(": ", 1)[-1][:120],
        }
        handled = _classify_violation(
            raw_text=prep_error,
            soft_payload=payload,
            event=event,
            tool_call=tool_call,
            workspace_violation_counts=workspace_violation_counts,
        )
        if handled is not None:
            return handled
        return payload, event

    binding = tools.get(tool_call.name) if tools is not run_tools else None
    await hook.before_execute_tool(context, tool_call, tool, params)
    try:
        with file_read_context(tool_call.id, read_results):
            # A reconnect during the hook can put a different tool under the approved name.
            current, _ = discovery_target(run_tools, wire_call)
            if current is not tools or (binding is not None and tools.get(tool_call.name) is not binding):
                result = ToolResult.error("Tool availability changed before execution. Check the available tools again.")
            elif tool is not None:
                result = await tool.execute(**params)
            else:
                result = await tools.execute(tool_call.name, params)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        await hook.on_execute_tool_error(context, tool_call, tool, params, exc)
        event = {
            "name": tool_call.name,
            "status": "error",
            "detail": str(exc),
        }
        payload = with_tool_error_hint(f"Error: {type(exc).__name__}: {exc}")
        handled = _classify_violation(
            raw_text=str(exc),
            soft_payload=payload,
            event=event,
            tool_call=tool_call,
            workspace_violation_counts=workspace_violation_counts,
        )
        if handled is not None:
            return handled
        return payload, event

    if is_tool_error_result(result):
        await hook.on_execute_tool_error(context, tool_call, tool, params, result)
        payload = with_tool_error_hint(result)
        event = {
            "name": tool_call.name,
            "status": "error",
            "detail": result.replace("\n", " ").strip()[:120],
        }
        if result.error_code:
            event["error_code"] = result.error_code
        handled = _classify_violation(
            raw_text=result,
            soft_payload=payload,
            event=event,
            tool_call=tool_call,
            workspace_violation_counts=workspace_violation_counts,
        )
        if handled is not None:
            return handled
        return payload, event

    await hook.after_execute_tool(context, tool_call, tool, params, result)

    detail = "" if result is None else str(result)
    detail = detail.replace("\n", " ").strip()
    if not detail:
        detail = "(empty)"
    elif len(detail) > 120:
        detail = detail[:120] + "..."
    return result, {"name": tool_call.name, "status": "ok", "detail": detail}


def is_ssrf_violation(text: str) -> bool:
    if not text:
        return False
    lowered = text.lower()
    return any(marker in lowered for marker in _SSRF_MARKERS)


def _is_workspace_violation(text: str) -> bool:
    if not text:
        return False
    lowered = text.lower()
    return any(marker in lowered for marker in _WORKSPACE_VIOLATION_MARKERS)


def _classify_violation(
    *,
    raw_text: str,
    soft_payload: str,
    event: dict[str, str],
    tool_call: ToolCallRequest,
    workspace_violation_counts: dict[str, int],
) -> tuple[Any, dict[str, str]] | None:
    if is_ssrf_violation(raw_text):
        logger.warning(
            "Tool {} blocked by SSRF guard; returning non-retryable tool error: {}",
            tool_call.name,
            raw_text.replace("\n", " ").strip()[:200]
            if tool_log_content_allowed() else "[content hidden]",
        )
        event["detail"] = _event_detail("ssrf_violation: ", raw_text)
        return _ssrf_soft_payload(raw_text), event

    if _is_workspace_violation(raw_text):
        escalation = repeated_workspace_violation_error(
            tool_call.name,
            tool_call.arguments,
            workspace_violation_counts,
        )
        event["detail"] = _event_detail("workspace_violation: ", raw_text)
        if escalation is not None:
            logger.warning(
                "Tool {} hit workspace boundary repeatedly; escalating hint",
                tool_call.name,
            )
            event["detail"] = _event_detail(
                "workspace_violation_escalated: ",
                raw_text,
            )
            return escalation, event
        return soft_payload, event

    return None


def _ssrf_soft_payload(raw_text: str) -> str:
    text = raw_text.strip() or "Error: request blocked by SSRF guard"
    return f"{text}\n\n{_SSRF_BOUNDARY_NOTE}"


def _event_detail(prefix: str, text: str, limit: int = 160) -> str:
    return (prefix + text.replace("\n", " ").strip())[:limit]


def _partition_tool_batches(
    tools: ToolRegistry,
    tool_calls: list[ToolCallRequest],
    *,
    concurrent: bool,
) -> list[list[ToolCallRequest]]:
    if not concurrent:
        return [[tool_call] for tool_call in tool_calls]

    batches: list[list[ToolCallRequest]] = []
    current: list[ToolCallRequest] = []
    for tool_call in tool_calls:
        effective_tools, effective_call = discovery_target(tools, tool_call)
        tool = effective_tools.get(effective_call.name)
        can_batch = bool(tool and tool.concurrency_safe)
        if can_batch:
            current.append(tool_call)
            continue
        if current:
            batches.append(current)
            current = []
        batches.append([tool_call])
    if current:
        batches.append(current)
    return batches
