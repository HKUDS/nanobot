import asyncio
import json
from collections.abc import Coroutine
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.providers.base import ProviderConversationState
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_HISTORY_META,
    RuntimeContextBlock,
    append_runtime_context,
)
from nanobot.session.history_visibility import HIDDEN_HISTORY_META
from nanobot.session.manager import Session, SessionManager
from nanobot.session.summary import SUMMARY_CONTINUATION_TEXT
from nanobot.utils.prompt_templates import render_template

_ARCHIVE_PROMPT = render_template("agent/consolidator_archive.md", strip=True)


def _assert_no_orphans(history: list[dict]) -> None:
    declared = {
        tc["id"]
        for m in history if m.get("role") == "assistant"
        for tc in (m.get("tool_calls") or [])
    }
    orphans = [
        m.get("tool_call_id") for m in history
        if m.get("role") == "tool" and m.get("tool_call_id") not in declared
    ]
    assert orphans == [], f"orphan tool_call_ids: {orphans}"


def _tool_turn(prefix: str, idx: int) -> list[dict]:
    return [
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": f"{prefix}_{idx}_a", "type": "function", "function": {"name": "x", "arguments": "{}"}},
                {"id": f"{prefix}_{idx}_b", "type": "function", "function": {"name": "y", "arguments": "{}"}},
            ],
        },
        {"role": "tool", "tool_call_id": f"{prefix}_{idx}_a", "name": "x", "content": "ok"},
        {"role": "tool", "tool_call_id": f"{prefix}_{idx}_b", "name": "y", "content": "ok"},
    ]


def test_list_sessions_titles_and_previews(tmp_path):
    title_dir = tmp_path / "title"
    title_dir.mkdir()
    manager = SessionManager(title_dir)
    session = manager.get_or_create("websocket:chat-title")
    session.metadata["title"] = "自动生成标题"
    manager.save(session)
    rows = manager.list_sessions()
    assert rows[0]["key"] == "websocket:chat-title"
    assert rows[0]["title"] == "自动生成标题"

    think_dir = tmp_path / "think"
    think_dir.mkdir()
    think_manager = SessionManager(think_dir)
    think_session = think_manager.get_or_create("websocket:chat-think-title")
    think_session.metadata["title"] = "<think> The user said hello and assistant replied"
    think_session.add_message("user", "hello")
    think_manager.save(think_session)
    think_rows = think_manager.list_sessions()
    assert think_rows[0]["key"] == "websocket:chat-think-title"
    assert think_rows[0]["title"] == ""
    assert think_rows[0]["preview"] == "hello"

    preview_dir = tmp_path / "preview"
    preview_dir.mkdir()
    preview_manager = SessionManager(preview_dir)
    preview_session = preview_manager.get_or_create("websocket:chat-preview")
    preview_session.add_message("user", "帮我总结一下 OpenAI 的最新硬件计划")
    preview_session.add_message("assistant", "可以，我会先查最新消息。")
    preview_manager.save(preview_session)
    preview_rows = preview_manager.list_sessions()
    assert preview_rows[0]["key"] == "websocket:chat-preview"
    assert preview_rows[0]["preview"] == "帮我总结一下 OpenAI 的最新硬件计划"

    marker_dir = tmp_path / "image_marker"
    marker_dir.mkdir()
    marker_manager = SessionManager(marker_dir)
    marker_session = marker_manager.get_or_create("websocket:chat-image-marker")
    marker = "[image: /tmp/example.png]"
    marker_session.add_message("user", marker)
    marker_session.add_message("assistant", "That's an image marker.")
    marker_manager.save(marker_session)
    assert marker_manager.list_sessions()[0]["preview"] == marker

    long_dir = tmp_path / "long_preview"
    long_dir.mkdir()
    long_manager = SessionManager(long_dir)
    long_session = long_manager.get_or_create("websocket:chat-long-preview")
    for index in range(220):
        long_session.add_message("assistant", f"assistant trace {index}")
    long_session.add_message("user", "this should not force a full sidebar scan")
    long_manager.save(long_session)
    long_rows = long_manager.list_sessions()
    assert long_rows[0]["key"] == "websocket:chat-long-preview"
    assert long_rows[0]["preview"] == "assistant trace 0"


def test_get_history_trims_orphan_tool_results_and_preserves_valid_pairs():
    assert Session(key="test:empty").get_history(max_messages=500) == []

    plain = Session(key="test:plain")
    for i in range(5):
        plain.messages.append({"role": "user", "content": f"q{i}"})
        plain.messages.append({"role": "assistant", "content": f"a{i}"})
    plain_history = plain.get_history(max_messages=6)
    assert len(plain_history) == 6
    _assert_no_orphans(plain_history)

    positive = Session(key="test:positive")
    positive.messages.append({"role": "user", "content": "hello"})
    for i in range(5):
        positive.messages.extend(_tool_turn("ok", i))
    positive.messages.append({"role": "assistant", "content": "done"})
    pos_history = positive.get_history(max_messages=500)
    _assert_no_orphans(pos_history)
    assert len([m["tool_call_id"] for m in pos_history if m.get("role") == "tool"]) == 10
    assert pos_history[0]["role"] == "user"

    pr2075 = Session(key="telegram:test")
    pr2075.messages.append({"role": "user", "content": "old turn"})
    for i in range(20):
        pr2075.messages.extend(_tool_turn("old", i))
    pr2075.messages.append({"role": "user", "content": "problem turn"})
    for i in range(25):
        pr2075.messages.extend(_tool_turn("cur", i))
    pr2075.messages.append({"role": "user", "content": "new telegram question"})
    pr2075_history = pr2075.get_history(max_messages=100)
    _assert_no_orphans(pr2075_history)
    assert pr2075_history[-1]["content"] == "new telegram question"

    mid_cut = Session(key="test:mid-cut")
    mid_cut.messages.append({"role": "user", "content": "setup"})
    mid_cut.messages.append({
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {"id": "split_a", "type": "function", "function": {"name": "x", "arguments": "{}"}},
            {"id": "split_b", "type": "function", "function": {"name": "y", "arguments": "{}"}},
        ],
    })
    mid_cut.messages.append({"role": "tool", "tool_call_id": "split_a", "name": "x", "content": "ok"})
    mid_cut.messages.append({"role": "tool", "tool_call_id": "split_b", "name": "y", "content": "ok"})
    mid_cut.messages.append({"role": "user", "content": "next"})
    mid_cut.messages.extend(_tool_turn("intact", 0))
    mid_cut.messages.append({"role": "assistant", "content": "final"})
    mid_history = mid_cut.get_history(max_messages=6)
    _assert_no_orphans(mid_history)
    assert mid_history[0]["role"] == "user"

    all_orphan = Session(key="test:all-orphan")
    all_orphan.messages.append({"role": "tool", "tool_call_id": "gone_1", "name": "x", "content": "ok"})
    all_orphan.messages.append({"role": "tool", "tool_call_id": "gone_2", "name": "y", "content": "ok"})
    all_orphan.messages.append({"role": "user", "content": "fresh start"})
    all_orphan.messages.append({"role": "assistant", "content": "hi"})
    orphan_history = all_orphan.get_history(max_messages=500)
    _assert_no_orphans(orphan_history)
    assert orphan_history[0]["role"] == "user"
    assert len(orphan_history) == 2


def test_get_history_respects_archive_boundaries():
    consolidated = Session(key="test:consolidated")
    for i in range(10):
        consolidated.messages.append({"role": "user", "content": f"old {i}"})
        consolidated.messages.extend(_tool_turn("cons", i))
    consolidated.last_archived = 30
    consolidated.messages.append({"role": "user", "content": "recent"})
    for i in range(15):
        consolidated.messages.extend(_tool_turn("new", i))
    consolidated.messages.append({"role": "user", "content": "latest"})
    cons_history = consolidated.get_history(max_messages=20)
    _assert_no_orphans(cons_history)
    assert all(m.get("role") != "tool" or m["tool_call_id"].startswith("new_") for m in cons_history)

    fully_archived = Session(key="test:fully-archived")
    for i in range(10):
        fully_archived.messages.append({"role": "user", "content": f"u{i}"})
        fully_archived.messages.append({"role": "assistant", "content": f"a{i}"})
    fully_archived.last_archived = len(fully_archived.messages)
    assert fully_archived.get_history(max_messages=100) == []

    for key, tool_count, max_messages in (
        ("test:archived-tool-turn", 3, 100),
        ("test:long-archived-tool-turn", 50, 120),
    ):
        archived = Session(key=key)
        archived.messages.extend([
            {"role": "user", "content": "old"},
            {"role": "assistant", "content": "old answer"},
            {"role": "user", "content": "run tools"},
        ])
        for i in range(tool_count):
            archived.messages.extend(_tool_turn("keep", i))
        archived.messages.append({"role": "assistant", "content": "done"})
        archived.last_archived = len(archived.messages)

        assert archived.get_history(max_messages=max_messages) == [], key
        assert len(archived.messages) > 8, key


def test_get_history_summary_checkpoint_and_hidden_messages(tmp_path):
    manager = SessionManager(tmp_path)
    session = manager.get_or_create("cli:compacted")
    session.add_message("user", "finish the task")
    session.add_message("assistant", "done")
    session.commit_summary_checkpoint("The task is complete.")
    manager.save(session)
    manager.state.forget_transient(session.key)

    reloaded = manager.get_or_create(session.key)
    assert reloaded.messages[-1]["content"] == SUMMARY_CONTINUATION_TEXT
    assert reloaded.messages[-1][HIDDEN_HISTORY_META] is True
    assert reloaded.get_history() == []

    reloaded.add_message("user", "hi")
    assert reloaded.get_history() == [{"role": "user", "content": "hi"}]

    followups = Session(key="cli:followups")
    followups.add_message("user", SUMMARY_CONTINUATION_TEXT)
    followups.add_message(
        "user",
        "Subagent finished the requested check.",
        **{HIDDEN_HISTORY_META: {"kind": "subagent_result"}},
    )
    assert [message["content"] for message in followups.get_history()] == [
        SUMMARY_CONTINUATION_TEXT,
        "Subagent finished the requested check.",
    ]


def test_get_history_preserves_reasoning_and_strips_timestamps():
    reasoning = Session(key="test:reasoning")
    reasoning.messages.append({"role": "user", "content": "hi"})
    reasoning.messages.append({
        "role": "assistant",
        "content": "done",
        "reasoning_content": "hidden chain of thought",
        "thinking_blocks": [{"type": "thinking", "thinking": "hidden chain of thought", "signature": "sig"}],
    })
    assert reasoning.get_history(max_messages=500) == [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": "done",
            "reasoning_content": "hidden chain of thought",
            "thinking_blocks": [{
                "type": "thinking",
                "thinking": "hidden chain of thought",
                "signature": "sig",
            }],
        },
    ]

    regular = Session(key="test:timestamps")
    regular.messages.append({
        "role": "user",
        "content": "10 点提醒是昨天发生的",
        "timestamp": "2026-04-26T22:00:00",
    })
    regular.messages.append({
        "role": "assistant",
        "content": "记下来了",
        "timestamp": "2026-04-26T22:00:05",
    })
    regular_history = regular.get_history(max_messages=500)
    assert regular.messages[0]["timestamp"] == "2026-04-26T22:00:00"
    assert regular.messages[1]["timestamp"] == "2026-04-26T22:00:05"
    assert regular_history == [
        {"role": "user", "content": "10 点提醒是昨天发生的"},
        {"role": "assistant", "content": "记下来了"},
    ]

    proactive = Session(key="test:proactive-timestamps")
    proactive.messages.append({
        "role": "assistant",
        "content": "记得喝水",
        "timestamp": "2026-04-26T15:00:00",
        "_channel_delivery": True,
    })
    proactive.messages.append({
        "role": "user",
        "content": "好",
        "timestamp": "2026-04-26T18:00:00",
    })
    proactive_history = proactive.get_history(max_messages=500)
    assert proactive.messages[0]["timestamp"] == "2026-04-26T15:00:00"
    assert proactive.messages[1]["timestamp"] == "2026-04-26T18:00:00"
    assert proactive_history == [
        {"role": "assistant", "content": "记得喝水"},
        {"role": "user", "content": "好"},
    ]

    tool_ts = Session(key="test:tool-timestamps")
    tool_ts.messages.append({"role": "user", "content": "run tool"})
    tool_ts.messages.extend(_tool_turn("ts", 0))
    tool_ts.messages[-1]["timestamp"] = "2026-04-26T22:00:10"
    tool_result = tool_ts.get_history(max_messages=500)[-1]
    assert tool_result["role"] == "tool"
    assert tool_result["content"] == "ok"


def test_get_history_media_and_assistant_text_handling():
    user_media = Session(key="test:media")
    user_media.add_message("user", "look", media=["/m/pic.png"])
    assert user_media.get_history() == [{"role": "user", "content": "look"}]

    missing_img = Session(key="test:missing-image")
    missing_img.add_message("user", [
        {"type": "image_attachment", "id": "a" * 64},
        {"type": "text", "text": "look"},
    ])
    assert missing_img.get_history()[0]["content"] == [
        {"type": "text", "text": "[Previous image unavailable]"},
        {"type": "text", "text": "look"},
    ]

    structured_asst = Session(key="test:defensive")
    structured_asst.messages.append({
        "role": "assistant",
        "content": [{"type": "text", "text": "structured"}],
        "media": ["/m/x.png"],
    })
    assert structured_asst.get_history(max_messages=500)[0]["content"] == [
        {"type": "text", "text": "structured"},
    ]

    string_asst = Session(key="test:assistant-media")
    string_asst.messages.append({
        "role": "assistant",
        "content": "来了 🎨",
        "media": ["/home/user/.nanobot/media/generated/img_abc.png"],
    })
    assert string_asst.get_history(max_messages=500) == [{"role": "assistant", "content": "来了 🎨"}]

    verbatim = Session(key="test:assistant-example")
    draft = 'message("欢迎加入")'
    image_marker = "[image: /tmp/example.png]"
    example = (
        "[Message Time: 2026-05-09 00:33:48]\r\n"
        "Here is the photo delivery example:\r\n"
        '    generate_image("16:9")\r\n'
        '    message("来了 🎨")\r\n'
    )
    verbatim.add_message("user", "Draft a welcome message.")
    verbatim.add_message("assistant", draft)
    verbatim.add_message("user", "Show a photo delivery example.")
    verbatim.add_message("assistant", example)
    verbatim.add_message("user", "Repeat the image marker exactly.")
    verbatim.add_message("assistant", image_marker)
    assert [
        message["content"]
        for message in verbatim.get_history()
        if message["role"] == "assistant"
    ] == [draft, example, image_marker]


def test_get_history_cli_app_breadcrumbs_and_runtime_context():
    legacy = Session(key="test:cli-app")
    legacy.messages.append({
        "role": "user",
        "content": "please use @drawio",
        "cli_apps": [{
            "name": "drawio",
            "entry_point": "cli-anything-drawio",
        }],
    })
    assert legacy.get_history(max_messages=500) == [{
        "role": "user",
        "content": (
            "please use @drawio\n"
            "[CLI App Attachment: @drawio; tool=run_cli_app; "
            "entry_point=cli-anything-drawio; skill=skills/cli-app-drawio/SKILL.md]"
        ),
    }]
    assert legacy.get_history(max_messages=500, include_runtime_context=False) == [{
        "role": "user",
        "content": "please use @drawio",
    }]

    content, marker = append_runtime_context(
        "please use @drawio",
        [RuntimeContextBlock(
            source="cli_apps",
            content="[Runtime Context]\nCLI App Attachment: @drawio",
        )],
    )
    persisted = Session(key="test:cli-app-persisted")
    persisted.messages.append({
        "role": "user",
        "content": content,
        "cli_apps": [{
            "name": "drawio",
            "entry_point": "cli-anything-drawio",
        }],
        RUNTIME_CONTEXT_HISTORY_META: marker,
        "input_id": "user:cli-app",
    })
    model_history = persisted.get_history(max_messages=500)
    public_history = persisted.get_history(max_messages=500, include_runtime_context=False)
    assert model_history == [{"role": "user", "content": content, "_meta": {"input_id": "user:cli-app"}}]
    assert model_history[0]["content"].count("CLI App Attachment: @drawio") == 1
    assert public_history == [{"role": "user", "content": "please use @drawio"}]


def test_get_history_respects_max_tokens_and_recovers_user_turn(monkeypatch):
    cap_session = Session(key="test:token-cap")
    cap_session.messages.extend([
        {"role": "user", "content": "u1"},
        {"role": "assistant", "content": "a1"},
        {"role": "user", "content": "u2"},
        {"role": "assistant", "content": "a2"},
        {"role": "user", "content": "u3"},
        {"role": "assistant", "content": "a3"},
    ])
    cap_tokens = {"u1": 50, "a1": 50, "u2": 50, "a2": 50, "u3": 50, "a3": 50}
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.session.manager.estimate_message_tokens",
            lambda message: cap_tokens.get(message.get("content"), 0),
        )
        history = cap_session.get_history(max_messages=500, max_tokens=120)
        assert [m["content"] for m in history] == ["u3", "a3"]

    recover_session = Session(key="test:assistant-only-slice")
    recover_session.messages.extend([
        {"role": "user", "content": "u1"},
        {"role": "assistant", "content": "a1"},
        {"role": "user", "content": "u2"},
        {"role": "assistant", "content": "a2"},
    ])
    recover_tokens = {"u1": 100, "a1": 100, "u2": 100, "a2": 100}
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.session.manager.estimate_message_tokens",
            lambda message: recover_tokens.get(message.get("content"), 0),
        )
        history = recover_session.get_history(max_messages=500, max_tokens=100)
        assert [m["content"] for m in history] == ["u2", "a2"]


def test_get_history_extend_to_user_window_boundaries():
    long_recent = Session(key="test:history-extend-to-user")
    long_recent.messages.append({"role": "user", "content": "old"})
    long_recent.messages.append({"role": "assistant", "content": "old answer"})
    long_recent.messages.append({"role": "user", "content": "record this"})
    for i in range(4):
        long_recent.messages.extend(_tool_turn("recent", i))
    long_recent.add_message("user", "/status", _command=True)
    long_recent.messages.append({"role": "assistant", "content": "done"})

    hard_capped = long_recent.get_history(max_messages=8)
    extended = long_recent.get_history(max_messages=8, extend_to_user=True)
    assert len(hard_capped) <= 8
    assert len(extended) > 8
    assert extended[0]["content"] == "record this"
    assert extended[-1]["content"] == "done"
    _assert_no_orphans(extended)

    newer_user = Session(key="test:history-extend-newer-user")
    newer_user.messages.append({"role": "user", "content": "old"})
    newer_user.messages.append({"role": "assistant", "content": "old answer"})
    newer_user.messages.append({"role": "user", "content": "long older turn"})
    for i in range(8):
        newer_user.messages.extend(_tool_turn("older", i))
    newer_user.messages.append({"role": "assistant", "content": "older final"})
    newer_user.messages.append({"role": "user", "content": "new question"})
    newer_user.messages.append({"role": "assistant", "content": "new answer"})

    newer_history = newer_user.get_history(max_messages=6, extend_to_user=True)
    assert [m["content"] for m in newer_history] == ["new question", "new answer"]
    _assert_no_orphans(newer_history)


@pytest.mark.asyncio
async def test_fork_session_prefix_metadata_and_validation(tmp_path):
    from nanobot.goal.runtime import GOAL_GENERATION_VOLATILE_KEYS

    prefix_dir = tmp_path / "prefix"
    prefix_dir.mkdir()
    manager = SessionManager(prefix_dir)
    manager.exclude_generation_metadata(GOAL_GENERATION_VOLATILE_KEYS)
    source = manager.get_or_create("websocket:source")
    source.metadata["webui"] = True
    source.metadata["title"] = "Old title"
    source.metadata["goal_state"] = {"status": "active", "objective": "do not inherit"}
    source.metadata["_sustained_goal_continuation_rounds"] = 7
    source.metadata["_last_usage"] = {"context_tokens": 120_000}
    source.add_message("user", "round1")
    source.add_message("assistant", "answer1")
    source.add_message("user", "round2 fork me")
    source.add_message("assistant", "answer2")
    source.add_message("user", "round3 must not appear")
    manager.save(source)

    try:
        forked = await manager.state.fork("websocket:source", "websocket:fork", 1)
    finally:
        await manager.state.aclose()
    assert forked is not None
    assert [m["content"] for m in forked.messages] == ["round1", "answer1"]
    assert forked.metadata["webui"] is True
    assert "title" not in forked.metadata
    assert "goal_state" not in forked.metadata
    assert "_sustained_goal_continuation_rounds" not in forked.metadata
    assert "_last_usage" not in forked.metadata
    source.clear()
    assert "_last_usage" not in source.metadata
    saved = manager.read_session_file("websocket:fork")
    assert [m["content"] for m in saved["messages"]] == ["round1", "answer1"]

    bounds_dir = tmp_path / "bounds"
    bounds_dir.mkdir()
    bounds_manager = SessionManager(bounds_dir)
    single = bounds_manager.get_or_create("websocket:source")
    single.add_message("user", "round1")
    single.add_message("assistant", "answer1")
    bounds_manager.save(single)

    try:
        assert await bounds_manager.state.fork("websocket:source", "websocket:x", -1) is None
        assert await bounds_manager.state.fork("websocket:missing", "websocket:x", 0) is None
        assert await bounds_manager.state.fork("websocket:source", "websocket:x", 2) is None

        full_fork = await bounds_manager.state.fork("websocket:source", "websocket:fork", 1)
    finally:
        await bounds_manager.state.aclose()
    assert full_fork is not None
    assert [m["content"] for m in full_fork.messages] == ["round1", "answer1"]


@pytest.mark.asyncio
async def test_named_agent_fork_and_reset_keep_restrictions_without_replaying_delegation(tmp_path):
    manager = SessionManager(tmp_path)
    restricted = {
        "agent_id": "editor", "agent_remote": True,
        "workspace_scope": {"project_path": str(tmp_path), "access_mode": "restricted"},
        "disabled_tools": ["exec"], "disabled_skills": ["github"],
    }
    delegation = {
        "agent_ref": "#123", "delegated_from": "telegram:parent", "delegated_generation": "original",
        "agent_chain": ["default"], "agent_status": "completed", "agent_origin": {"turn_id": "old"},
    }
    try:
        source = await manager.state.import_messages(
            "websocket:agent-editor", [], metadata={**restricted, **delegation, "agent_home": True},
        )
        fork = await manager.state.fork(source.key, "websocket:fork", 0)
        assert fork is not None and "agent_home" not in fork.metadata
        await manager.state.reset(source.key)
        reset = await manager.state.read_header(source.key)
        assert reset is not None and reset.metadata["agent_home"] is True
        for session in (fork, reset):
            assert restricted.items() <= session.metadata.items()
            assert delegation.keys().isdisjoint(session.metadata)
    finally:
        await manager.state.aclose()


@pytest.mark.asyncio
async def test_fork_session_runtime_context_and_archive_checkpoints(tmp_path):
    ctx_dir = tmp_path / "runtime_context"
    ctx_dir.mkdir()
    ctx_manager = SessionManager(ctx_dir)
    ctx_source = ctx_manager.get_or_create("websocket:source")
    content, marker = append_runtime_context(
        "round1",
        [
            RuntimeContextBlock(source="goal", content="host-only goal guidance"),
            RuntimeContextBlock(source="cli_apps", content="attached CLI App context"),
        ],
    )
    ctx_source.add_message(
        "user",
        content,
        cli_apps=[{"name": "drawio", "entry_point": "cli-anything-drawio"}],
        **{RUNTIME_CONTEXT_HISTORY_META: marker},
    )
    ctx_source.add_message("assistant", "answer1")
    ctx_manager.save(ctx_source)

    try:
        ctx_forked = await ctx_manager.state.fork("websocket:source", "websocket:fork", 1)
    finally:
        await ctx_manager.state.aclose()
    assert ctx_forked is not None
    assert ctx_forked.messages[0]["content"] == "round1"
    assert RUNTIME_CONTEXT_HISTORY_META not in ctx_forked.messages[0]
    model_content = ctx_forked.get_history()[0]["content"]
    assert model_content.startswith("round1")
    assert "CLI App Attachment: @drawio" in model_content
    assert "host-only goal guidance" not in model_content

    anchor_dir = tmp_path / "hidden_anchor"
    anchor_dir.mkdir()
    anchor_manager = SessionManager(anchor_dir)
    anchor_source = anchor_manager.get_or_create("websocket:source")
    anchor_source.add_message("user", "round1")
    anchor_source.add_message("assistant", "answer1")
    anchor_source.add_message("user", "round2")
    anchor_source.add_message(
        "user",
        SUMMARY_CONTINUATION_TEXT,
        **{HIDDEN_HISTORY_META: True},
    )
    anchor_source.add_message("assistant", "answer2")
    anchor_source.last_archived = 3
    anchor_source.metadata["_last_summary"] = {"text": "round1 and round2"}
    anchor_manager.save(anchor_source)

    try:
        anchor_forked = await anchor_manager.state.fork("websocket:source", "websocket:fork", 2)
    finally:
        await anchor_manager.state.aclose()
    assert anchor_forked is not None
    assert [message["content"] for message in anchor_forked.messages] == [
        "round1",
        "answer1",
        "round2",
        SUMMARY_CONTINUATION_TEXT,
        "answer2",
    ]
    assert anchor_forked.last_archived == 3
    assert anchor_forked.metadata["_last_summary"]["text"] == "round1 and round2"

    inside_dir = tmp_path / "inside_archive"
    inside_dir.mkdir()
    inside_manager = SessionManager(inside_dir)
    inside_source = inside_manager.get_or_create("websocket:source")
    inside_source.messages = [
        {"role": "user", "content": "round1"},
        {"role": "assistant", "content": "answer1"},
        {"role": "user", "content": "round2 fork me"},
        {"role": "assistant", "content": "answer2"},
    ]
    inside_source.last_archived = 4
    inside_source.metadata["_last_summary"] = {"text": "round2 fork me and answer2"}
    inside_manager.save(inside_source)

    try:
        inside_forked = await inside_manager.state.fork("websocket:source", "websocket:fork", 1)
    finally:
        await inside_manager.state.aclose()
    assert inside_forked is not None
    assert [m["content"] for m in inside_forked.messages] == ["round1", "answer1"]
    assert inside_forked.last_archived == 0
    assert "_last_summary" not in inside_forked.metadata


def test_provider_state_round_trips_in_private_record_only(tmp_path: Path):
    mgr = SessionManager(tmp_path)
    secret = "encrypted-reasoning-blob"
    session = Session(
        key="test:provider-state",
        provider_state=ProviderConversationState(
            kind="openai_responses",
            provider="openai:https://api.openai.com/v1",
            model="gpt-5.6",
            version=1,
            payload={
                "items": [
                    {
                        "type": "reasoning",
                        "encrypted_content": secret,
                    }
                ]
            },
            pending_messages=[{"role": "user", "content": "continue"}],
        ),
    )
    session.add_message("user", "hello")
    mgr.save(session)

    mgr.state.forget_transient(session.key)
    loaded = mgr.get_or_create(session.key)
    assert loaded.provider_state is not None
    assert loaded.provider_state.to_private_record() == session.provider_state.to_private_record()

    public_payload = mgr.read_session_file(session.key)
    assert public_payload is not None
    assert public_payload["messages"] == [session.messages[0]]
    assert secret not in json.dumps(public_payload)
    assert secret not in json.dumps(mgr.list_sessions())


def test_provider_state_does_not_consume_list_preview_budget(tmp_path: Path):
    mgr = SessionManager(tmp_path)
    session = Session(
        key="test:provider-state-preview",
        provider_state=ProviderConversationState(
            kind="openai_responses",
            provider="openai:test",
            model="test-model",
            version=1,
            payload={"items": [{"encrypted_content": "x" * 200}]},
        ),
    )
    session.add_message("user", "visible preview")
    mgr.save(session)

    assert mgr.list_sessions()[0]["preview"] == "visible preview"


@pytest.mark.asyncio
async def test_clear_and_fork_discard_provider_state(tmp_path: Path):
    mgr = SessionManager(tmp_path)
    state = ProviderConversationState(
        kind="openai_responses",
        provider="openai:test",
        model="gpt-5.6",
        version=1,
        payload={"items": []},
    )
    source = Session(key="test:state-source", provider_state=state)
    source.add_message("user", "hello")
    mgr.save(source)

    try:
        fork = await mgr.state.fork(source.key, "test:state-fork", 1)
    finally:
        await mgr.state.aclose()
    assert fork is not None
    assert fork.provider_state is None

    source.clear()
    assert source.provider_state is None


def test_distinct_keys_roundtrip_independently(tmp_path):
    manager = SessionManager(tmp_path)
    keys = ("telegram:a_b", "telegram:a:b", "telegram:a/b", "telegram:你好")
    for key in keys:
        session = Session(key=key)
        session.add_message("user", key)
        manager.save(session)
    assert len(manager.list_sessions()) == len(keys)
    for key in keys:
        assert manager.read_session_file(key)["messages"][0]["content"] == key
    manager._store.delete(keys[0])
    assert manager.read_session_snapshot(keys[1]) is not None


def _seed_read_session(workspace: Path, key: str = "telegram:abc") -> SessionManager:
    sm = SessionManager(workspace)
    session = Session(key=key)
    session.add_message("user", "hello")
    session.add_message("assistant", "hi back")
    sm.save(session)
    return sm


def test_read_session_file_metadata_cache_and_missing(tmp_path: Path) -> None:
    sm = _seed_read_session(tmp_path, "telegram:abc")
    data = sm.read_session_file("telegram:abc")
    assert data is not None
    assert data["key"] == "telegram:abc"
    assert isinstance(data["messages"], list)
    assert [m["role"] for m in data["messages"]] == ["user", "assistant"]
    assert data["created_at"]
    assert data["updated_at"]

    sm.state.forget_transient("telegram:abc")
    assert sm.state.peek_header("telegram:abc") is None
    sm.read_session_file("telegram:abc")
    assert sm.state.peek_header("telegram:abc") is None

    assert sm.read_session_file("nope:none") is None


class TestNewCommandArchival:
    @staticmethod
    def _make_loop(tmp_path: Path, *, context_window_tokens: int = 1):
        from nanobot.bus.queue import MessageBus
        from nanobot.providers.base import GenerationSettings, LLMResponse

        bus = MessageBus()
        provider = MagicMock(aclose=AsyncMock())
        provider.get_default_model.return_value = "test-model"
        provider.estimate_prompt_tokens.return_value = (10_000, "test")
        provider.generation = GenerationSettings(max_tokens=100)
        loop = make_agent_loop(
            bus=bus,
            provider=provider,
            workspace=tmp_path,
            model="test-model",
            context_window_tokens=context_window_tokens,
        )
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(
            return_value=LLMResponse(content="ok", tool_calls=[])
        )
        loop.tools.get_definitions = MagicMock(return_value=[])
        return loop

    @pytest.mark.asyncio
    async def test_new_clears_session_immediately_even_if_archive_fails(
        self,
        tmp_path: Path,
    ) -> None:
        from nanobot.bus.events import InboundMessage

        loop = self._make_loop(tmp_path)
        session = loop.sessions.get_or_create("cli:test")
        for i in range(5):
            session.add_message("user", f"msg{i}")
            session.add_message("assistant", f"resp{i}")
        loop.sessions.save(session)

        call_count = 0
        expected_runtime = loop.llm_runtime()

        async def _failing_summarize(session, *, archive_end, runtime) -> None:
            nonlocal call_count
            assert runtime is expected_runtime
            assert session.key == "cli:test"
            assert archive_end == len(session.messages)
            call_count += 1

        loop.consolidator.archive_session = _failing_summarize  # type: ignore[method-assign]

        new_msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/new")
        response = await loop._process_message(new_msg, runtime=expected_runtime)

        assert response is not None
        assert response.event.outcome == "session_reset"

        session_after = loop.sessions.get_or_create("cli:test")
        assert len(session_after.messages) == 0

        await loop.aclose()
        assert call_count == 1

    @pytest.mark.asyncio
    async def test_new_reuses_replay_prefix_and_archives_only_unarchived_messages(
        self,
        tmp_path: Path,
    ) -> None:
        from nanobot.bus.events import InboundMessage

        loop = self._make_loop(tmp_path, context_window_tokens=128_000)
        session = loop.sessions.get_or_create("cli:test")
        for i in range(5):
            session.add_message("user", f"msg{i}")
            session.add_message("assistant", f"resp{i}")
        session.last_archived = len(session.messages) - 2
        ordinary_history = session.get_history()
        assert [message["content"] for message in ordinary_history] == [
            "msg4",
            "resp4",
        ]
        loop.sessions.save(session)

        expected_runtime = loop.llm_runtime()
        scheduled: list[Coroutine[Any, Any, object]] = []
        loop.schedule_background = scheduled.append  # type: ignore[method-assign]

        new_msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/new")
        response = await loop._process_message(new_msg, runtime=expected_runtime)

        assert response is not None
        assert response.event.parts[0]["key"] == "new.done"

        assert len(scheduled) == 1
        await scheduled[0]
        await loop.aclose()
        sent = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.call_args.kwargs["messages"]
        assert sent[1:-1] == ordinary_history
        assert sent[-1]["content"] == _ARCHIVE_PROMPT

    @pytest.mark.asyncio
    async def test_new_clears_session_and_responds(self, tmp_path: Path) -> None:
        from nanobot.bus.events import InboundMessage

        loop = self._make_loop(tmp_path)
        session = loop.sessions.get_or_create("cli:test")
        for i in range(3):
            session.add_message("user", f"msg{i}")
            session.add_message("assistant", f"resp{i}")
        loop.sessions.save(session)
        expected_runtime = loop.llm_runtime()

        async def _ok_summarize(session, *, archive_end, runtime) -> str:
            assert runtime is expected_runtime
            assert session.key == "cli:test"
            assert archive_end == len(session.messages)
            return "Summary."

        loop.consolidator.archive_session = _ok_summarize  # type: ignore[method-assign]

        new_msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/new")
        try:
            response = await loop._process_message(new_msg, runtime=expected_runtime)

            assert response is not None
            assert response.event.parts[0]["key"] == "new.done"
            assert loop.sessions.get_or_create("cli:test").messages == []
        finally:
            await loop.aclose()

    @pytest.mark.asyncio
    async def test_aclose_drains_background_tasks(self, tmp_path: Path) -> None:
        from nanobot.bus.events import InboundMessage

        loop = self._make_loop(tmp_path)
        session = loop.sessions.get_or_create("cli:test")
        for i in range(3):
            session.add_message("user", f"msg{i}")
            session.add_message("assistant", f"resp{i}")
        loop.sessions.save(session)

        archived = asyncio.Event()
        release_archive = asyncio.Event()
        expected_runtime = loop.llm_runtime()

        async def _slow_summarize(session, *, archive_end, runtime) -> str:
            assert runtime is expected_runtime
            assert session.key == "cli:test"
            assert archive_end == len(session.messages)
            await release_archive.wait()
            archived.set()
            return "Summary."

        loop.consolidator.archive_session = _slow_summarize  # type: ignore[method-assign]

        new_msg = InboundMessage(channel="cli", sender_id="user", chat_id="test", content="/new")
        await loop._process_message(new_msg, runtime=expected_runtime)

        assert not archived.is_set()
        release_archive.set()
        await loop.aclose()
        assert archived.is_set()
