"""Own one stored OpenAI background Response for the lifetime of the calling turn."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from typing import Any

from loguru import logger

from nanobot.providers.base import LLMResponse
from nanobot.providers.images import prepare_inline_images
from nanobot.providers.openai_responses import parse_response_output
from nanobot.utils.cancellation import shield_and_drain

_DEADLINE_S = 24 * 60 * 60
_ACK_S = 30
_CANCEL_S = 10
_POLL_S = 5
_TERMINAL = {"completed", "incomplete", "failed", "cancelled"}


def _error(message: str) -> LLMResponse:
    # No transport retry, compaction retry, fallback or agent length-recovery
    # is safe here: even a failed create may already have incurred charges.
    return LLMResponse(content=f"OpenAI background response: {message}", finish_reason="error", error_should_retry=False)


async def run_background_response(
    client: Any, body: dict[str, Any], *, provider: str,
    on_content_delta: Callable[[str], Awaitable[None]] | None = None,
) -> LLMResponse:
    if body.get("background") is not True or body.get("store") is not True:
        return _error("explicit background: true and store: true are required.")

    responses = client.with_options(max_retries=0).responses
    response: Any = None
    job_id: str | None = None
    terminal = False

    async def submit(wire: dict[str, Any]) -> None:
        nonlocal response, job_id, terminal
        async with asyncio.timeout(_ACK_S):
            # Send arbitrary preset fields as JSON, not SDK options. In
            # particular, never enter the foreground compaction resubmit path.
            extra = {k: v for k, v in wire.items() if k not in {"model", "input", "stream"}}
            response = await responses.create(model=wire["model"], input=wire["input"], stream=False, extra_body=extra)
            candidate = getattr(response, "id", None)
            if isinstance(candidate, str) and re.fullmatch(r"[A-Za-z0-9_-]+", candidate):
                job_id = candidate
            terminal = response.status in _TERMINAL

    async def cancel() -> None:
        nonlocal terminal
        try:
            async with asyncio.timeout(_CANCEL_S):
                stopped = await responses.cancel(job_id)
                terminal = stopped.id == job_id and stopped.status in _TERMINAL
        except Exception as exc:
            logger.warning("Cancel for OpenAI background response {} failed ({})", job_id, type(exc).__name__)
        if not terminal:
            logger.warning("OpenAI background response {} may still be running", job_id)

    phase = "create"
    try:
        async with asyncio.timeout(_DEADLINE_S):
            wire = await prepare_inline_images(body)
            # If stop races POST, acquire the id before unwinding to cancel it.
            await shield_and_drain(submit(wire))
            if not job_id:
                return _error("missing or invalid response id; cannot track or cancel this submission.")
            phase = "poll"
            options = {"include": wire["include"]} if "include" in wire else {}
            while response.status in {"queued", "in_progress"} and not getattr(response, "error", None):
                await asyncio.sleep(_POLL_S)
                response = await responses.retrieve(job_id, **options)
                if response.id != job_id:
                    break
                terminal = response.status in _TERMINAL
            if not terminal:
                result = _error("invalid poll response id, status or error.")
            elif response.status != "completed" or getattr(response, "error", None) is not None:
                # Incomplete output may contain partial function calls; never
                # execute them or trigger the agent's length-recovery request.
                reason = getattr(getattr(response, "incomplete_details", None), "reason", None)
                detail = f" ({reason})" if reason in {"max_output_tokens", "content_filter"} else ""
                status = "provider reported an error" if response.status == "completed" else response.status
                result = _error(f"{status}{detail}.")
            else:
                phase = "read result"
                result = parse_response_output(response, state_provider=provider, state_model=wire["model"],
                                               state_input_items=wire["input"])
                if on_content_delta and result.content:
                    await on_content_delta(result.content)
    except TimeoutError:
        result = _error(f"{phase} timed out.")
    except Exception as exc:
        # Raw upstream text (including auth/billing markers) can trigger
        # higher-level fallback independent of the ordinary retry flag.
        status = getattr(exc, "status_code", None)
        detail = f" (HTTP {status})" if isinstance(status, int) else ""
        result = _error(f"{phase} failed{detail}.")
    finally:
        if job_id and not terminal:
            await shield_and_drain(cancel())
        elif not job_id:
            logger.warning("No usable OpenAI background response id; cannot confirm or cancel submission")

    if not terminal:
        result.content = (result.content or "") + " Cancellation was not confirmed."
    return result
