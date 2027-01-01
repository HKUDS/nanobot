from __future__ import annotations

import importlib.util
import io
import json
import posixpath
import shlex
import tarfile
from pathlib import Path

import pytest

from nanobot.bus.outbound_events import (
    ContextCompactionEvent,
    RecoveryStateEvent,
    RetryStatusEvent,
    TurnEndEvent,
)
from nanobot.events import CompactionReason
from nanobot.providers.base import LLMUsage
from nanobot.webui.client_contract import assess_webui_contract, compatibility_error, webui_contract
from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY
from nanobot.webui.outbound_wire import (
    encode_context_compaction,
    encode_recovery_state,
    encode_retry_status,
    encode_turn_end,
    project_notification,
)

_ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("reason", [None, "idle", "context_pressure", "manual", "provider_native"])
def test_encode_context_compaction_projects_the_lifecycle(reason: CompactionReason | None) -> None:
    payload = encode_context_compaction(
        "chat-1",
        ContextCompactionEvent(
            compaction_id="compact-1",
            phase="succeeded",
            reason=reason,
        ),
    )

    assert payload == {
        "event": "context_compaction",
        "chat_id": "chat-1",
        "compaction_id": "compact-1",
        "phase": "succeeded",
        **({"reason": reason} if reason is not None else {}),
    }


def test_encode_recovery_state_omits_absent_optional_fields() -> None:
    payload = encode_recovery_state(
        "chat-1",
        RecoveryStateEvent(
            status="running",
            recovery_id="recovery-1",
            reason="",
            attempts=0,
        ),
    )

    assert payload == {
        "event": "recovery_state",
        "chat_id": "chat-1",
        "status": "running",
        "recovery_id": "recovery-1",
        "attempts": 0,
    }


def test_encode_recovery_state_preserves_false_can_continue() -> None:
    payload = encode_recovery_state(
        "chat-1",
        RecoveryStateEvent(
            status="awaiting_user",
            recovery_id="recovery-1",
            reason="tool_state_unknown",
            attempts=1,
            can_continue=False,
        ),
    )

    assert payload == {
        "event": "recovery_state",
        "chat_id": "chat-1",
        "status": "awaiting_user",
        "recovery_id": "recovery-1",
        "attempts": 1,
        "reason": "tool_state_unknown",
        "can_continue": False,
    }


def test_encode_retry_status_projects_relative_wait_and_turn_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("nanobot.webui.outbound_wire.time.time", lambda: 120.0)

    payload = encode_retry_status(
        "chat-1",
        RetryStatusEvent(
            state="waiting",
            attempt=2,
            max_attempts=4,
            error_kind="connection",
            next_retry_at=123.5,
        ),
        {WEBUI_TURN_METADATA_KEY: "turn-1", "private": "must-not-leak"},
    )

    assert payload == {
        "event": "retry_status",
        "chat_id": "chat-1",
        "turn_id": "turn-1",
        "state": "waiting",
        "attempt": 2,
        "max_attempts": 4,
        "error_kind": "connection",
        "retry_after_s": 3.5,
    }


def test_encode_turn_end_omits_absent_fields_and_private_metadata() -> None:
    payload = encode_turn_end(
        "chat-1",
        TurnEndEvent(),
        {WEBUI_TURN_METADATA_KEY: 42, "private": "must-not-leak"},
    )

    assert payload == {"event": "turn_end", "chat_id": "chat-1"}


def test_encode_turn_end_projects_complete_wire_contract() -> None:
    usage = LLMUsage.reported(
        input_tokens=80,
        output_tokens=20,
        cache_read_tokens=40,
    ).with_timing(generation_ms=500, ttft_ms=125)
    goal_state = {"active": True, "ui_summary": "Explore codebase"}

    payload = encode_turn_end(
        "chat-1",
        TurnEndEvent(
            latency_ms=1500,
            goal_state=goal_state,
            usage=usage,
            round_usages=(usage,),
            context_window_tokens=128_000,
            outcome="error",
            failure_kind="provider",
            failure_error_kind="connection",
            failure_attempts=4,
            failure_message="Connection refused",
        ),
        {WEBUI_TURN_METADATA_KEY: "turn-1", "private": "must-not-leak"},
    )

    assert payload == {
        "event": "turn_end",
        "chat_id": "chat-1",
        "turn_id": "turn-1",
        "latency_ms": 1500,
        "goal_state": goal_state,
        "usage": usage.to_turn_dict(),
        "round_usages": [usage.to_turn_dict()],
        "context_window_tokens": 128_000,
        "outcome": "error",
        "failure_kind": "provider",
        "failure_error_kind": "connection",
        "failure_attempts": 4,
        "failure_message": "Connection refused",
    }


@pytest.mark.parametrize("preserved", [False, True])
def test_encode_recovery_state_reports_reply_preservation(preserved: bool) -> None:
    payload = encode_recovery_state(
        "chat-1",
        RecoveryStateEvent(
            status="awaiting_user", recovery_id="recovery-1",
            reason="model_request_failed", failure_error_kind="connection",
            reply_preserved=preserved,
        ),
    )
    assert payload["reply_preserved"] is preserved
    assert payload["status"] == "awaiting_user"
    assert payload["failure_error_kind"] == "connection"


def test_encode_recovery_state_includes_failure_context_when_present() -> None:
    payload = encode_recovery_state(
        "chat-1",
        RecoveryStateEvent(
            status="awaiting_user",
            recovery_id="recovery-1",
            reason="model_request_failed",
            failure_error_kind="authentication",
            failure_provider="openai",
            failure_model="openai/gpt-4o",
            failure_detail="401 Incorrect API key provided",
        ),
    )
    assert payload == {
        "event": "recovery_state",
        "chat_id": "chat-1",
        "status": "awaiting_user",
        "recovery_id": "recovery-1",
        "attempts": 0,
        "reason": "model_request_failed",
        "failure_error_kind": "authentication",
        "failure_provider": "openai",
        "failure_model": "openai/gpt-4o",
        "failure_detail": "401 Incorrect API key provided",
    }


def test_wire_fixtures_are_real_python_projections(monkeypatch):
    monkeypatch.setattr("nanobot.webui.outbound_wire.time.time", lambda: 100.0)
    fixtures = json.loads((_ROOT / "packages/client-events/fixtures.json").read_text())
    for expected in fixtures:
        fields = {key: value for key, value in expected.items() if key not in {"event", "chat_id"}}
        event_type = {
            "context_compaction": ContextCompactionEvent,
            "recovery_state": RecoveryStateEvent,
            "retry_status": RetryStatusEvent,
        }[expected["event"]]
        if "retry_after_s" in fields:
            fields["next_retry_at"] = 100.0 + fields.pop("retry_after_s")
        projection = project_notification(expected["chat_id"], event_type(**fields))
        assert projection is not None
        assert projection.payload == expected


def test_tui_source_archive_preserves_shared_module_import_path():
    spec = importlib.util.spec_from_file_location("package_release", _ROOT / "tui/scripts/package-release.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with tarfile.open(fileobj=io.BytesIO(module._source_archive(_ROOT / "tui"))) as archive:
        names = set(archive.getnames())
        assert "nanobot-tui-source/tui/src/client/validation.ts" in names
        assert "nanobot-tui-source/packages/client-events/notifications.ts" in names
        assert "nanobot-tui-source/nanobot/command/locales/palette.json" in names
        assert "nanobot-tui-source/tui/bun.lock" in names
        assert "nanobot-tui-source/LICENSE" in names
        package = archive.extractfile("nanobot-tui-source/tui/package.json")
        assert package is not None
        scripts = json.load(package)["scripts"]
        for command in ("check:imports", "test:imports"):
            entrypoint = next(arg for arg in shlex.split(scripts[command]) if arg.endswith(".mjs"))
            archived_path = posixpath.normpath(f"nanobot-tui-source/tui/{entrypoint}")
            assert archived_path in names


def test_initial_host_declaration_is_an_independent_wire_fixture():
    initial_host = {
        "version": "0.3.5",
        "min_protocol": 1,
        "max_protocol": 1,
        "capabilities": ["webui.core.v1"],
    }
    assert assess_webui_contract(initial_host)["status"] == "compatible"


def test_current_producer_remains_acceptable_to_initial_client():
    contract = webui_contract()
    assert contract["min_protocol"] <= 1 <= contract["max_protocol"]
    assert "webui.core.v1" in contract["capabilities"]
    assert "webui.attachments.binary.v1" in contract["capabilities"]
    assert "webui.link-preview.v1" in contract["capabilities"]


@pytest.mark.parametrize("version", ["0.0.1", "9.99.0", "0.3.5.dev17", "custom-build"])
def test_independently_released_hosts_share_a_protocol(version):
    report = assess_webui_contract({**webui_contract(), "version": version})
    assert report["status"] == "compatible"
    assert report["host_version"] == version
    assert compatibility_error(report) == ""


@pytest.mark.parametrize("value", [None, {}, "1",
    {"min_protocol": True, "max_protocol": 1, "capabilities": ["webui.core.v1"]},
    {"min_protocol": 1, "max_protocol": True, "capabilities": ["webui.core.v1"]},
    {"min_protocol": 2, "max_protocol": 1, "capabilities": []},
    {"min_protocol": 1, "max_protocol": 1, "capabilities": "webui.core.v1"},
    {"min_protocol": 1, "max_protocol": 1, "capabilities": [123]},
])
def test_missing_or_malformed_metadata_is_unknown_not_outdated(value):
    report = assess_webui_contract(value)
    assert report["status"] == "unknown"
    assert compatibility_error(report) == "webui_compatibility_unknown"


def test_new_host_can_explicitly_retain_old_protocol_support():
    assert assess_webui_contract({**webui_contract(), "max_protocol": 2})["status"] == "compatible"


def test_recovery_targets_the_correct_machine():
    future = {**webui_contract(), "min_protocol": 2, "max_protocol": 2}
    assert compatibility_error(assess_webui_contract(future)) == "client_update_required"
    missing = {**webui_contract(), "capabilities": []}
    assert compatibility_error(assess_webui_contract(missing)) == "host_update_required"


def test_unknown_optional_capabilities_do_not_break_connection():
    value = webui_contract()
    value["capabilities"] = ["webui.core.v1", "a-future-optional-feature"]
    assert assess_webui_contract(value)["status"] == "compatible"
