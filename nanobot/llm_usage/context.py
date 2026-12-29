from __future__ import annotations

from collections.abc import Generator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar, Token
from typing import Literal

LLMUsageSource = Literal["user", "api", "cron", "dream", "system"]
_CURRENT_SOURCE: ContextVar[LLMUsageSource] = ContextVar("nanobot_llm_usage_source", default="system")

def source_from_session_key(session_key: str | None) -> LLMUsageSource:
    key = session_key or ""
    if key.startswith("dream:"):
        return "dream"
    if key == "heartbeat" or key.startswith("cron:"):
        return "cron"
    return 'api' if key.startswith('api:') else 'system' if key.startswith('system:') else 'user'

def source_from_request(session_key: str | None, *, channel: str | None,
    metadata: Mapping[str, object] | None) -> LLMUsageSource:
    values = metadata or {}
    if values.get('_background_check') is True or (values.get('injected_event') == 'subagent_result' and values.get('_delivery_run_id')):
        return 'cron'
    return 'api' if channel == 'api' else 'system' if channel == 'system' else source_from_session_key(session_key)

def current_llm_usage_source() -> LLMUsageSource: return _CURRENT_SOURCE.get()

def bind_llm_usage_source(source: LLMUsageSource) -> Token[LLMUsageSource]: return _CURRENT_SOURCE.set(source)

def reset_llm_usage_source(token: Token[LLMUsageSource]) -> None: _CURRENT_SOURCE.reset(token)

@contextmanager
def llm_usage_source(source: LLMUsageSource) -> Generator[None]:
    token = bind_llm_usage_source(source)
    try:
        yield
    finally:
        reset_llm_usage_source(token)
