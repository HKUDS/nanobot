from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace
from functools import cache
from typing import Any, cast

from loguru import logger

from nanobot.agent.hook import AgentHook, AgentHookContext
from nanobot.agent.tools.base import ToolResult
from nanobot.agent.tools.context import tool_log_content_allowed
from nanobot.agent.tools.file_state import file_read_context
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result, with_tool_error_hint
from nanobot.agent.tools.tool_search import discovery_target
from nanobot.providers.base import ToolCallRequest
from nanobot.utils.runtime import repeated_external_lookup_error, repeated_workspace_violation_error

_SSRF_MARKERS: tuple[str, ...] = ("internal/private url detected", "private/internal address", "private address")
_SSRF_BOUNDARY_NOTE = ("The URL safety check blocked this request. Do not retry via another tool or route. "
    "Ask for a local file, log, screenshot, or safe public URL instead. "
    "If the user confirms this is a trusted private target, ask them to add "
    "its exact IP/CIDR to tools.ssrfWhitelist.")
_WORKSPACE_VIOLATION_MARKERS: tuple[str, ...] = ("outside the configured workspace",
    "outside allowed directory", "working_dir is outside", "working_dir could not be resolved",
    "path outside working dir", "path traversal detected")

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
        return {message["tool_call_id"]: message["content"] for message in model_messages or [] if message.get("role") == "tool" and isinstance(message.get("tool_call_id"),
            str) and isinstance(message.get("content"),
            str) and message["tool_call_id"] not in (compacted_tool_results or ())}
    tool_results: list[ToolCallResult | None] = [None] * len(tool_calls)
    async def execute_inner(wire_call: ToolCallRequest) -> tuple[Any, dict[str, str]]:
        target_tools, tc = discovery_target(tools, wire_call)
        if lookup_error := repeated_external_lookup_error(tc.name, tc.arguments, external_lookup_counts):
            return with_tool_error_hint(lookup_error), {"name": tc.name, "status": "error", "detail": "repeated external lookup blocked"}
        prepare_call = cast(Callable[[str, Any], object] | None, getattr(target_tools, "prepare_call", None))
        tool, params, prep_error = None, tc.arguments, None
        if callable(prepare_call) and isinstance((prepared := prepare_call(tc.name, tc.arguments)), tuple) and len(prepared_t := cast(tuple[object, ...], prepared)) == 3:
            tool, params, prep_error = cast(tuple[Any, Any, str | None], prepared_t)
        if prep_error:
            payload = with_tool_error_hint(prep_error)
            event = {"name": tc.name, "status": "error", "detail": prep_error.split(": ", 1)[-1][:120]}
            return _classify_violation(raw_text=prep_error, soft_payload=payload, event=event,
                tool_call=tc, workspace_violation_counts=workspace_violation_counts) or (payload, event)
        binding = target_tools.get(tc.name) if target_tools is not tools else None
        await hook.before_execute_tool(context, tc, tool, params)
        try:
            with file_read_context(tc.id, read_results):
                # A reconnect during the hook can put a different tool under the approved name.
                current, _ = discovery_target(tools, wire_call)
                if current is not target_tools or (binding is not None and target_tools.get(tc.name) is not binding):
                    result: Any = ToolResult.error("Tool availability changed before execution. Check the available tools again.")
                elif tool is not None:
                    result = await tool.execute(**params)
                else:
                    result = await target_tools.execute(tc.name, params)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await hook.on_execute_tool_error(context, tc, tool, params, exc)
            event = {"name": tc.name, "status": "error", "detail": str(exc)}
            payload = with_tool_error_hint(f"Error: {type(exc).__name__}: {exc}")
            return _classify_violation(raw_text=str(exc), soft_payload=payload, event=event,
                tool_call=tc, workspace_violation_counts=workspace_violation_counts) or (payload, event)
        if is_tool_error_result(result):
            await hook.on_execute_tool_error(context, tc, tool, params, result)
            payload = with_tool_error_hint(result)
            event = {"name": tc.name, "status": "error", "detail": result.replace("\n", " ").strip()[:120]}
            if result.error_code:
                event["error_code"] = result.error_code
            return _classify_violation(raw_text=result, soft_payload=payload, event=event,
                tool_call=tc, workspace_violation_counts=workspace_violation_counts) or (payload, event)
        await hook.after_execute_tool(context, tc, tool, params, result)
        detail = ("" if result is None else str(result)).replace("\n", " ").strip()
        detail = "(empty)" if not detail else (detail[:120] + "..." if len(detail) > 120 else detail)
        return result, {"name": tc.name, "status": "ok", "detail": detail}
    async def execute(index: int, tool_call: ToolCallRequest, *, batch_id: str | None = None) -> None:
        _, event_call = discovery_target(tools, tool_call)
        call_context = replace(context, tool_calls=[event_call], tool_results=[], tool_events=[], tool_batch_id=batch_id)
        try:
            await hook.on_tool_execution_event(call_context)
            result, event = await execute_inner(tool_call)
        except asyncio.CancelledError:
            cancelled = replace(call_context, tool_results=["Tool execution cancelled"],
                tool_events=[{"name": event_call.name, "status": "error", "detail": "cancelled"}])
            notification = asyncio.create_task(hook.on_tool_execution_event(cancelled))
            try:
                await asyncio.sleep(0)
            finally:
                notification.cancel()
                await asyncio.gather(notification, return_exceptions=True)
            raise
        tool_results[index] = ToolCallResult(tool_call, result, event)
        await hook.on_tool_execution_event(replace(call_context, tool_results=[result], tool_events=[event]))
    batches: list[list[ToolCallRequest]] = []
    if not concurrent:
        batches = [[tc] for tc in tool_calls]
    else:
        current_batch: list[ToolCallRequest] = []
        for tc in tool_calls:
            eff_tools, eff_call = discovery_target(tools, tc)
            if (found := eff_tools.get(eff_call.name)) and found.concurrency_safe:
                current_batch.append(tc)
                continue
            if current_batch:
                batches.append(current_batch)
                current_batch = []
            batches.append([tc])
        if current_batch:
            batches.append(current_batch)
    try:
        offset = 0
        for batch_index, batch in enumerate(batches):
            if concurrent and len(batch) > 1:
                batch_id = f"i{context.iteration}:b{batch_index}"
                tasks = [asyncio.create_task(execute(offset + index, tc, batch_id=batch_id)) for index, tc in enumerate(batch)]
                try:
                    await asyncio.gather(*tasks)
                except BaseException:
                    # gather propagates the first error while sibling tools can still act.
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
                    raise
            else:
                for index, tc in enumerate(batch):
                    await execute(offset + index, tc)
            offset += len(batch)
    finally:
        settled = [result for result in tool_results if result is not None]
        if settled and on_settled is not None:
            await on_settled(settled)

def is_ssrf_violation(text: str) -> bool:
    return bool(text) and any(marker in text.lower() for marker in _SSRF_MARKERS)

def _classify_violation(*, raw_text: str, soft_payload: str, event: dict[str, str], tool_call: ToolCallRequest,
    workspace_violation_counts: dict[str, int]) -> tuple[Any, dict[str, str]] | None:
    if is_ssrf_violation(raw_text):
        logger.warning("Tool {} blocked by SSRF guard; returning non-retryable tool error: {}", tool_call.name,
            raw_text.replace("\n", " ").strip()[:200] if tool_log_content_allowed() else "[content hidden]")
        event["detail"] = _event_detail("ssrf_violation: ", raw_text)
        return f"{raw_text.strip() or 'Error: request blocked by SSRF guard'}\n\n{_SSRF_BOUNDARY_NOTE}", event
    if raw_text and any(marker in raw_text.lower() for marker in _WORKSPACE_VIOLATION_MARKERS):
        escalation = repeated_workspace_violation_error(tool_call.name, tool_call.arguments, workspace_violation_counts)
        if escalation is not None:
            logger.warning("Tool {} hit workspace boundary repeatedly; escalating hint", tool_call.name)
            event["detail"] = _event_detail("workspace_violation_escalated: ", raw_text)
            return escalation, event
        event["detail"] = _event_detail("workspace_violation: ", raw_text)
        return soft_payload, event
    return None

def _event_detail(prefix: str, text: str) -> str: return (prefix + text.replace("\n", " ").strip())[:160]
