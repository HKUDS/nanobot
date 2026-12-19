import pytest

from nanobot.runtime_context import (
    RUNTIME_CONTEXT_HISTORY_META,
    RuntimeContextBlock,
    append_runtime_context,
)
from nanobot.session.history_visibility import HIDDEN_HISTORY_META
from nanobot.session.manager import Session, SessionManager
from nanobot.session.summary import SUMMARY_CONTINUATION_TEXT


def _assert_no_orphans(history: list[dict]) -> None:
    """Assert every tool result in history has a matching assistant tool_call."""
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
    """Helper: one assistant with 2 tool_calls + 2 tool results."""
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
    # Metadata title is surfaced directly.
    title_dir = tmp_path / "title"
    title_dir.mkdir()
    manager = SessionManager(title_dir)
    session = manager.get_or_create("websocket:chat-title")
    session.metadata["title"] = "自动生成标题"
    manager.save(session)
    rows = manager.list_sessions()
    assert rows[0]["key"] == "websocket:chat-title"
    assert rows[0]["title"] == "自动生成标题"

    # Generated <think> titles are hidden while keeping the user preview.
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

    # User text preview is preferred over assistant replies.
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

    # Literal image markers in user messages are previewed as text.
    marker_dir = tmp_path / "image_marker"
    marker_dir.mkdir()
    marker_manager = SessionManager(marker_dir)
    marker_session = marker_manager.get_or_create("websocket:chat-image-marker")
    marker = "[image: /tmp/example.png]"
    marker_session.add_message("user", marker)
    marker_session.add_message("assistant", "That's an image marker.")
    marker_manager.save(marker_session)
    assert marker_manager.list_sessions()[0]["preview"] == marker

    # Preview scanning is bounded so long assistant prefixes do not force a full sidebar scan.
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
    # Empty session returns empty history.
    assert Session(key="test:empty").get_history(max_messages=500) == []

    # Plain messages without tool calls are trimmed normally.
    plain = Session(key="test:plain")
    for i in range(5):
        plain.messages.append({"role": "user", "content": f"q{i}"})
        plain.messages.append({"role": "assistant", "content": f"a{i}"})
    plain_history = plain.get_history(max_messages=6)
    assert len(plain_history) == 6
    _assert_no_orphans(plain_history)

    # Legitimate tool call/result pairs are preserved intact.
    positive = Session(key="test:positive")
    positive.messages.append({"role": "user", "content": "hello"})
    for i in range(5):
        positive.messages.extend(_tool_turn("ok", i))
    positive.messages.append({"role": "assistant", "content": "done"})
    pos_history = positive.get_history(max_messages=500)
    _assert_no_orphans(pos_history)
    assert len([m["tool_call_id"] for m in pos_history if m.get("role") == "tool"]) == 10
    assert pos_history[0]["role"] == "user"

    # Regression (PR 2075): window cutting tool calls drops orphan tool results.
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

    # Window cutting mid-tool-group strips the split group cleanly.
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

    # Leading all-orphan tool messages are stripped up to the first user message.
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
    # Orphan trim respects last_archived and only retains post-archive tool calls.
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

    # Full archive replays nothing.
    fully_archived = Session(key="test:fully-archived")
    for i in range(10):
        fully_archived.messages.append({"role": "user", "content": f"u{i}"})
        fully_archived.messages.append({"role": "assistant", "content": f"a{i}"})
    fully_archived.last_archived = len(fully_archived.messages)
    assert fully_archived.get_history(max_messages=100) == []

    # Archived user+tool turns (short and long) stay out of replay.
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
    # Persisted summary continuation marker is omitted after reload.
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

    # Real user continuation text and hidden subagent_result messages are kept.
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
    # Assistant reasoning_content and thinking_blocks survive replay.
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

    # Persisted user/assistant timestamps remain on stored messages but are not injected into replay.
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

    # Proactive channel delivery timestamps are also kept out of replay content.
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

    # Tool result timestamps are not injected into tool result content.
    tool_ts = Session(key="test:tool-timestamps")
    tool_ts.messages.append({"role": "user", "content": "run tool"})
    tool_ts.messages.extend(_tool_turn("ts", 0))
    tool_ts.messages[-1]["timestamp"] = "2026-04-26T22:00:10"
    tool_result = tool_ts.get_history(max_messages=500)[-1]
    assert tool_result["role"] == "tool"
    assert tool_result["content"] == "ok"


def test_get_history_media_and_assistant_text_handling():
    # User text with media metadata replays as plain text.
    user_media = Session(key="test:media")
    user_media.add_message("user", "look", media=["/m/pic.png"])
    assert user_media.get_history() == [{"role": "user", "content": "look"}]

    # Missing image attachment snapshot is replaced with unavailable placeholder.
    missing_img = Session(key="test:missing-image")
    missing_img.add_message("user", [
        {"type": "image_attachment", "id": "a" * 64},
        {"type": "text", "text": "look"},
    ])
    assert missing_img.get_history()[0]["content"] == [
        {"type": "text", "text": "[Previous image unavailable]"},
        {"type": "text", "text": "look"},
    ]

    # Media metadata on structured and string assistant rows is ignored in replay.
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

    # Assistant text containing tool-like examples or image markers is preserved verbatim.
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
    # Legacy cli_apps attachment synthesizes breadcrumb for model history, omitted for public history.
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

    # Persisted cli_apps runtime context is not duplicated and is stripped in public history.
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
    # Standard max_tokens slice keeps only the trailing turns within budget.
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

    # When budget would yield an assistant-only slice, recover the preceding user message.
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
    # Extending to user pulls in the owning user message across tool turns and commands.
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

    # When a newer user turn already starts inside the window, do not pull in older turns.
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

    # Prefix copy preserves non-volatile metadata, strips title/volatile goal keys, and saves.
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

    # Boundary validation: negative, missing source, out-of-range return None; index == count succeeds.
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
async def test_fork_session_runtime_context_and_archive_checkpoints(tmp_path):
    # Forking strips persisted runtime context while retaining cli_apps attachment breadcrumbs.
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

    # User index ignores hidden summary checkpoint anchors and preserves summary after archive boundary.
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

    # Forking inside an archived prefix resets last_archived and drops stale _last_summary.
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
