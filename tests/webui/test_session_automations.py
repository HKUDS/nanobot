from pathlib import Path
from typing import Any

import pytest

from nanobot.cron.types import CronJob, CronPayload
from nanobot.session.display_history import HistoryFact, HistoryKind
from nanobot.session.manager import SessionManager
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.triggers.local_types import LocalTrigger
from nanobot.webui.session_automations import serialize_automation_jobs


@pytest.mark.parametrize(
    ("metadata", "title"),
    [
        ({"title": "推特大战场"}, "推特大战场"),
        ({"title": "<think>internal</think>Release planning"}, "Release planning"),
        ({"title": "<think>literal</think>", "title_user_edited": True}, "<think>literal</think>"),
        ({"title": 42}, ""),
        ({}, ""),
    ],
)
def test_linked_chat_title_reads_current_session_metadata(
    tmp_path: Path, metadata: dict[str, Any], title: str,
) -> None:
    manager = SessionManager(tmp_path)
    key = "websocket:linked-chat"
    session = manager.get_or_create(key)
    session.metadata.update(metadata)
    session.add_message("user", "Original message preview")
    manager.save(session)
    cron = CronJob(
        id="reminder", name="Drink water",
        payload=CronPayload(
            message="Take a break", session_key=key,
            origin_channel="websocket", origin_chat_id="linked-chat",
        ),
    )
    trigger = LocalTrigger(
        id="trigger", name="Build finished", enabled=True,
        channel="websocket", chat_id="linked-chat", session_key=key,
    )

    for expected in (title, "Updated title"):
        rows = serialize_automation_jobs(
            [cron, trigger], trigger_command=LocalTriggerStore(tmp_path).command_for, include_details=True, session_manager=manager,
        )
        for row in rows:
            assert row["origin"] == {
                "session_key": key,
                "channel": "websocket",
                "chat_id": "linked-chat",
                "title": expected,
                "preview": "Original message preview",
            }
        manager.update_session_metadata(key, {"title": "Updated title"})

    assert cron.payload.session_key == key
    assert cron.payload.message == "Take a break"
    assert trigger.session_key == key


def test_origin_preview_finds_user_prompt_after_201_tool_messages(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    key = "websocket:tool-heavy-chat"
    session = manager.get_or_create(key)
    for i in range(201):
        session.messages.append({"role": "tool", "content": f"tool output {i}", "tool_call_id": f"call_{i}"})
    session.add_message("user", "User prompt after 201 tools")
    manager.save(session)

    cron = CronJob(
        id="after-tools",
        name="Check build",
        payload=CronPayload(
            message="Check status",
            session_key=key,
            origin_channel="websocket",
            origin_chat_id="tool-heavy-chat",
        ),
    )
    rows = serialize_automation_jobs([cron], include_details=True, session_manager=manager)
    assert rows[0]["origin"]["preview"] == "User prompt after 201 tools"


def test_origin_preview_prefers_canonical_model_prompt_over_display_history(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path)
    key = "websocket:divergent-preview-chat"
    session = manager.get_or_create(key)
    session.add_message("user", "Canonical model prompt")
    manager.save(session)
    manager.append_history(
        key,
        [
            HistoryFact(
                kind=HistoryKind.INPUT,
                content={"text": "Different display prompt", "input_id": "in-1"},
                turn_id="turn-1",
            )
        ],
    )

    cron = CronJob(
        id="divergent",
        name="Check status",
        payload=CronPayload(
            message="Ping",
            session_key=key,
            origin_channel="websocket",
            origin_chat_id="divergent-preview-chat",
        ),
    )
    rows = serialize_automation_jobs([cron], include_details=True, session_manager=manager)
    assert rows[0]["origin"]["preview"] == "Canonical model prompt"
