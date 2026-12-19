"""Explicit, bounded model reply probe for configuration verification."""

from __future__ import annotations

import asyncio
import time
from contextlib import suppress
from typing import Any

import httpx

from nanobot.config.loader import resolve_config_env_vars
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.base import LLMResponse
from nanobot.providers.factory import make_provider


async def probe_model_reply(config: Config, payload: dict[str, Any]) -> dict[str, Any]:
    """Send one short tool-free prompt to a saved preset or explicit provider+model."""
    preset_name = payload.get("preset_name")
    if preset_name is not None:
        if not isinstance(preset_name, str) or preset_name not in config.model_presets:
            return {"status": "error", "message": "Save a valid preset before testing."}
        preset = config.model_presets[preset_name].model_copy(deep=True)
        model = preset.model
    else:
        provider_name = payload.get("provider")
        model = payload.get("model")
        if not isinstance(provider_name, str) or not provider_name.strip() or provider_name == "auto":
            return {"status": "error", "message": "Choose a provider before testing."}
        if not isinstance(model, str) or not model.strip() or len(model) > 512:
            return {"status": "error", "message": "Choose a valid model ID before testing."}
        preset = ModelPresetConfig(provider=provider_name.strip(), model=model.strip())
        model = preset.model

    started = time.monotonic()
    provider = None
    try:
        probe_config = config.model_copy(deep=True)
        probe_config.agents.defaults.fallback_models = []
        provider = make_provider(resolve_config_env_vars(probe_config), preset=preset)
        async with asyncio.timeout(15):
            response = await provider.chat(
                [{"role": "user", "content": "Reply with a short hello."}],
                model=model,
                max_tokens=min(preset.to_generation_settings().max_tokens, 256),
                temperature=preset.temperature,
                reasoning_effort=preset.reasoning_effort,
            )
    except Exception as exc:
        # Provider exceptions can contain request headers or response bodies. Return
        # only structured categories, never raw upstream errors to the client.
        status = getattr(exc, "status_code", None)
        if isinstance(exc, httpx.HTTPStatusError):
            status = exc.response.status_code
        kind = (
            "timeout"
            if isinstance(exc, (TimeoutError, httpx.TimeoutException))
            else "connection"
            if isinstance(exc, (ConnectionError, httpx.RequestError))
            else None
        )
        response = LLMResponse(
            content=None,
            finish_reason="error",
            error_kind=kind,
            error_status_code=status if isinstance(status, int) else None,
        )
    finally:
        if provider is not None:
            with suppress(Exception):
                await provider.aclose()

    elapsed = round(time.monotonic() - started, 1)
    if response.finish_reason not in {"error", "cancelled"} and response.content:
        return {"status": "ok", "message": response.content[:500], "elapsed_seconds": elapsed}

    status = response.error_status_code
    kind = response.error_kind
    if status in {401, 403} or kind == "authentication":
        message = "Access denied. Change connection to update credentials or sign in again."
    elif status == 404:
        message = "Model or endpoint not found. Check the endpoint or choose a different model."
    elif status == 429 or kind == "rate_limit":
        message = "Provider limit reached. Check your quota or wait before retrying."
    elif kind in {"timeout", "connection"}:
        message = "Could not reach the model. Check the endpoint and network, then retry."
    else:
        message = "No model reply received. Check connection and model access, then retry."
    return {"status": "error", "message": message, "elapsed_seconds": elapsed}
