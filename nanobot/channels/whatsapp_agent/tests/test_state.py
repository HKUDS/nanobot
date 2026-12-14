from __future__ import annotations

import json
from pathlib import Path

from nanobot.channels.whatsapp_agent.state import (
    WhatsAppAgentState,
    local_state_present,
    token_fingerprint,
)


def test_state_persistence_and_recovery(tmp_path: Path):
    # Cursor round-trips through disk, preserves seen order, and omits raw token.
    round_trip_path = tmp_path / "round_trip" / "state.json"
    state = WhatsAppAgentState()
    state.reset_for_token("super-secret-token")
    state.ignore_before = 100
    state.accept_offset(9007199254740993)
    state.note_message("wamid.1")
    state.note_message("wamid.2")
    state.note_status("wamid.out", "read")
    state.note_creator("user:55")
    state.save(round_trip_path)

    raw_text = round_trip_path.read_text(encoding="utf-8")
    assert "super-secret-token" not in raw_text
    assert state.token_fingerprint == token_fingerprint("super-secret-token")

    reloaded = WhatsAppAgentState.load(round_trip_path)
    # next_offset is a signed 64-bit value replayed unchanged.
    assert reloaded.offset == 9007199254740993
    assert reloaded.initialized is True
    assert reloaded.ignore_before == 100
    assert reloaded.has_message("wamid.1") is True
    assert list(reloaded.seen) == ["wamid.1", "wamid.2"]
    assert reloaded.last_status["wamid.out"] == "read"
    assert reloaded.creator_id == "user:55"

    # Missing or corrupt state file starts a fresh cursor.
    corrupt_path = tmp_path / "corrupt" / "state.json"
    assert WhatsAppAgentState.load(corrupt_path).initialized is False
    corrupt_path.parent.mkdir(parents=True)
    corrupt_path.write_text("{not json", encoding="utf-8")
    recovered = WhatsAppAgentState.load(corrupt_path)
    assert recovered.initialized is False
    assert recovered.offset is None

    # Legacy state without creator_id loads with safe defaults.
    legacy_path = tmp_path / "legacy" / "state.json"
    legacy_path.parent.mkdir(parents=True)
    legacy_path.write_text(
        json.dumps({"offset": 5, "initialized": True, "token_fingerprint": "abc"}),
        encoding="utf-8",
    )
    legacy = WhatsAppAgentState.load(legacy_path)
    assert legacy.offset == 5
    assert legacy.creator_id == ""
    assert legacy.ignore_before is None


def test_token_rotation_and_dedup_window():
    # Restarting with the same token keeps the cursor; rotating discards foreign cursor.
    state = WhatsAppAgentState()
    state.reset_for_token("token-a")
    state.accept_offset(42)
    state.ignore_before = 100
    state.note_message("wamid.1")

    assert state.reset_for_token("token-a") is False
    assert state.offset == 42
    assert state.initialized is True

    # next_offset is only meaningful for the agent that issued it.
    assert state.reset_for_token("token-b") is True
    assert state.offset is None
    assert state.initialized is False
    assert state.ignore_before is None
    assert state.has_message("wamid.1") is False

    # Dedup window is bounded to 2000 entries and drops the oldest.
    dedup = WhatsAppAgentState()
    for index in range(2500):
        dedup.note_message(f"wamid.{index}")
    assert len(dedup.seen) == 2000
    assert dedup.has_message("wamid.2499") is True
    assert dedup.has_message("wamid.0") is False


def test_local_state_present_detection(tmp_path: Path):
    valid_dir = tmp_path / "valid"
    valid_dir.mkdir()
    section = {"stateDir": str(valid_dir)}

    assert local_state_present(section) is False

    state = WhatsAppAgentState()
    state.reset_for_token("token-a")
    state.save(valid_dir / "state.json")
    assert local_state_present(section) is True

    # Unreadable or non-mapping state file reports no local state.
    invalid_dir = tmp_path / "invalid"
    invalid_dir.mkdir()
    (invalid_dir / "state.json").write_text("[]", encoding="utf-8")
    assert local_state_present({"stateDir": str(invalid_dir)}) is False
