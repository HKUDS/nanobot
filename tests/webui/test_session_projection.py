from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.providers.base import LLMUsage
from nanobot.session import Session
from nanobot.session.model_selection import SESSION_LOCAL_PRESET_KEY, SessionModelPreset
from nanobot.session.recovery import RECOVERY_METADATA_KEY
from nanobot.utils.helpers import estimate_message_tokens
from nanobot.webui.session_context import session_context_payload
from nanobot.webui.session_identity import (
    WEBUI_SESSION_STORAGE_PREFIX,
    channel_session_chat_id,
    channel_session_key,
    channel_session_title,
    is_valid_webui_chat_id,
    is_webui_session_key,
    webui_chat_id,
    webui_session_key,
)
from nanobot.webui.session_projection import WebUISessionProjection


async def test_attach_fields_restore_session_runtime_metadata() -> None:
    usage = LLMUsage.reported(input_tokens=120, output_tokens=8, total_tokens=175)
    sessions = MagicMock()
    sessions.state.read_metadata = AsyncMock(side_effect=lambda key: sessions.read_session_metadata(key))
    sessions.read_session_metadata.return_value = {
        "metadata": {
            **SessionModelPreset("Deep Research").metadata_update(),
            RECOVERY_METADATA_KEY: {
                "status": "recovered",
                "recovery_id": "recovery-1",
                "reason": "answer_restored",
            },
            "_last_usage": usage.to_dict(),
        }
    }

    projection = WebUISessionProjection(sessions)

    assert await projection.attach_fields("websocket:chat-1") == {
        "model_preset": "Deep Research",
        "model_options": {"reasoning_effort": None, "codex_fast_mode": None},
        "recovery_state": {
            "status": "recovered",
            "recovery_id": "recovery-1",
            "reason": "answer_restored",
        },
        "usage": usage.to_turn_dict(),
    }
    sessions.read_session_metadata.assert_called_once_with("websocket:chat-1")


async def test_attach_fields_tolerate_missing_or_invalid_session_metadata() -> None:
    sessions = MagicMock()
    sessions.state.read_metadata = AsyncMock(side_effect=lambda key: sessions.read_session_metadata(key))
    sessions.read_session_metadata.return_value = {
        "metadata": {SESSION_LOCAL_PRESET_KEY: {"base_preset": 42}}
    }
    log = MagicMock()
    projection = WebUISessionProjection(sessions, log=log)

    assert await projection.attach_fields("websocket:invalid") == {
        "model_preset": None,
        "model_options": {"reasoning_effort": None, "codex_fast_mode": None},
    }
    log.warning.assert_called_once()
    assert await WebUISessionProjection(None).attach_fields("websocket:missing") == {}


async def test_hydration_events_restore_goal_and_running_turn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions = MagicMock()
    sessions.state.read_metadata = AsyncMock(side_effect=lambda key: sessions.read_session_metadata(key))
    sessions.read_session_metadata.return_value = {
        "metadata": {
            "goal_state": {
                "status": "active",
                "objective": "finish boundary split",
                "ui_summary": "Refactoring",
            }
        }
    }
    monkeypatch.setattr(
        "nanobot.webui.session_projection.latest_live_websocket_turn",
        lambda _chat_id: (42.5, "turn-1"),
    )

    events = await WebUISessionProjection(sessions).hydration_events(
        "websocket:chat-1",
        "chat-1",
    )

    assert events == (
        {
            "event": "goal_state",
            "chat_id": "chat-1",
            "goal_state": {
                "active": True,
                "status": "active",
                "ui_summary": "Refactoring",
                "objective": "finish boundary split",
            },
        },
        {
            "event": "goal_status",
            "chat_id": "chat-1",
            "status": "running",
            "started_at": 42.5,
            "turn_id": "turn-1",
        },
    )


async def test_hydration_clears_stale_goal_without_an_active_goal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions = MagicMock()
    sessions.state.read_metadata = AsyncMock(side_effect=lambda key: sessions.read_session_metadata(key))
    sessions.read_session_metadata.return_value = {"metadata": {}}
    monkeypatch.setattr(
        "nanobot.webui.session_projection.latest_live_websocket_turn",
        lambda _chat_id: None,
    )

    assert await WebUISessionProjection(sessions).hydration_events(
        "websocket:chat-1",
        "chat-1",
    ) == ({"event": "goal_state", "chat_id": "chat-1", "goal_state": {"active": False}},)


async def test_hydration_yields_during_metadata_read_and_reads_live_turn_on_loop(
    tmp_path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio
    import threading

    loop_thread = threading.get_ident()
    entered = threading.Event()
    release = threading.Event()
    from nanobot.session.manager import SessionManager
    sessions = SessionManager(tmp_path)

    def read_metadata(_key):
        assert threading.get_ident() != loop_thread
        entered.set()
        assert release.wait(timeout=3)
        return {"metadata": {}}

    def active_turn(_chat_id):
        assert threading.get_ident() == loop_thread
        return (42.5, None)

    monkeypatch.setattr(sessions._store, "read_metadata", read_metadata)
    monkeypatch.setattr(
        "nanobot.webui.session_projection.latest_live_websocket_turn", active_turn,
    )
    projection = WebUISessionProjection(sessions)
    task = asyncio.create_task(projection.hydration_events("websocket:chat-io", "chat-io"))
    try:
        async with asyncio.timeout(2):
            while not entered.is_set() and not task.done():
                await asyncio.sleep(0)
        assert entered.is_set()
        for _ in range(5):
            await asyncio.sleep(0)
            assert not task.done()
    finally:
        release.set()
        events = await task
    assert events[0]["goal_state"] == {"active": False}
    assert events[1]["status"] == "running"


def test_webui_session_identity_preserves_persisted_wire_compatibility() -> None:
    assert WEBUI_SESSION_STORAGE_PREFIX == "websocket:"
    assert webui_session_key("chat-1") == "websocket:chat-1"
    assert is_webui_session_key("websocket:chat-1")
    assert webui_chat_id("websocket:chat-1") == "chat-1"
    assert webui_chat_id("websocket: chat-1") == " chat-1"
    assert webui_chat_id("websocket:") is None
    assert webui_chat_id("telegram:chat-1") is None


def test_webui_chat_id_validation_is_protocol_scoped() -> None:
    assert is_valid_webui_chat_id("chat:branch-2")
    assert is_valid_webui_chat_id("x" * 64)
    assert not is_valid_webui_chat_id("x" * 65)
    assert not is_valid_webui_chat_id("../escape")


def test_channel_alias_preserves_distinct_topics_and_named_instances() -> None:
    keys = (
        "telegram:-100123:topic:17",
        "telegram:-100123:topic:18",
        "discord:-100123:thread:17",
        "feishu.bot-2:g:研发/一组",
        "feishu:g:研发/一组",
    )
    aliases = {channel_session_chat_id(key) for key in keys}
    assert None not in aliases and len(aliases) == len(keys)
    for key in keys:
        alias = channel_session_chat_id(key)
        assert alias is not None and not is_valid_webui_chat_id(alias)
        assert channel_session_key(alias) == key
    assert channel_session_title(keys[-2]) == channel_session_title(keys[-1]) == "Feishu"
    assert channel_session_chat_id("websocket:default") is None
    assert channel_session_chat_id("telegram.unknown:-100123") is None


def test_session_context_separates_archive_progress_from_replay() -> None:
    messages = [
        {"role": "user", "content": "old question"},
        {"role": "assistant", "content": "old answer"},
        {"role": "user", "content": "recent question"},
        {"role": "assistant", "content": "recent answer"},
    ]
    session = Session(
        key="websocket:context",
        messages=messages,
        metadata={
            "_last_summary": {
                "text": "The archived conversation settled the old question.",
                "last_active": "2026-08-13T10:00:00Z",
            }
        },
    )

    session.last_archived = 2
    replay = session.get_history(max_messages=0, include_runtime_context=False)
    replay_tokens = sum(estimate_message_tokens(message) for message in replay)
    summary_tokens = estimate_message_tokens(
        {"role": "system", "content": "The archived conversation settled the old question."}
    )
    payload = session_context_payload(session)

    assert payload == {
        "schema_version": 1,
        "session_key": "websocket:context",
        "total_messages": 4,
        "archived_messages": 2,
        "replay_messages": len(replay),
        "estimated_replay_tokens": replay_tokens,
        "estimated_summary_tokens": summary_tokens,
        "estimated_session_tokens": replay_tokens + summary_tokens,
        "archived_summary": "The archived conversation settled the old question.",
        "archived_summary_at": "2026-08-13T10:00:00Z",
        "last_usage": None,
    }


def test_session_context_tolerates_untrusted_summary_metadata() -> None:
    session = Session(
        key="websocket:context",
        messages=[{"role": "user", "content": "hello"}],
        metadata={"_last_summary": "invalid"},
    )

    payload = session_context_payload(session)

    assert payload["archived_summary"] is None
    assert payload["archived_summary_at"] is None


def test_session_context_sanitizes_usage_metadata() -> None:
    usage = LLMUsage.reported(
        input_tokens=120,
        output_tokens=8,
        total_tokens=175,
        cache_read_tokens=48,
    ).with_timing(generation_ms=400, ttft_ms=75)
    session = Session(
        key="websocket:context",
        metadata={"_last_usage": usage.to_dict()},
    )

    payload = session_context_payload(session)

    assert payload["last_usage"] == {
        "prompt_tokens": 120,
        "completion_tokens": 8,
        "total_tokens": 175,
        "context_tokens": 120,
        "cached_tokens": 48,
        "request_count": 1,
        "estimated_tokens": 0,
        "generation_ms": 400,
        "measured_completion_tokens": 8,
        "ttft_ms": 75,
        "timed_requests": 1,
    }
