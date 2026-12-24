from __future__ import annotations

import asyncio
import shutil
from types import SimpleNamespace

import pytest
from dulwich import porcelain

from nanobot.agent.memory import MemoryStore
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import CommandResultEvent
from nanobot.command.application import build_help_text, builtin_command_palette
from nanobot.command.builtin import (
    cmd_dream,
    cmd_dream_log,
    cmd_dream_prompt,
    cmd_dream_restore,
)
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext
from nanobot.session.manager import SessionManager
from nanobot.utils.gitstore import CommitInfo


class _FakeStore:
    def __init__(
        self,
        git,
        last_dream_cursor: int = 1,
        dream_prompt_result=None,
    ):
        self.git = git
        self._last_dream_cursor = last_dream_cursor
        self._dream_prompt_result = dream_prompt_result
        self.dream_lock = asyncio.Lock()

    def get_last_dream_cursor(self) -> int:
        return self._last_dream_cursor

    def build_dream_prompt(self):
        if self._dream_prompt_result and self._last_dream_cursor < self._dream_prompt_result[1]:
            return self._dream_prompt_result
        return None

    def build_dream_tools(self):
        return None

    def set_last_dream_cursor(self, value: int) -> None:
        self._last_dream_cursor = value

    def dream_content_diff(self) -> str:
        return ""

    def compact_history(self) -> None:
        pass


class _FakeGit:
    def __init__(
        self,
        *,
        initialized: bool = True,
        commits: list[CommitInfo] | None = None,
        diff_map: dict[str, tuple[CommitInfo, str] | None] | None = None,
        revert_result: str | None = None,
    ):
        self._initialized = initialized
        self._commits = commits or []
        self._diff_map = diff_map or {}
        self._revert_result = revert_result
        self.revert_calls: list[tuple[str, str | None]] = []

    def is_initialized(self) -> bool:
        return self._initialized

    def log(
        self,
        max_entries: int = 20,
        message_prefix: str | None = None,
    ) -> list[CommitInfo]:
        commits = self._commits
        if message_prefix is not None:
            commits = [c for c in commits if c.message.startswith(message_prefix)]
        return commits[:max_entries]

    def show_commit_diff(
        self,
        sha: str,
        max_entries: int = 20,
        message_prefix: str | None = None,
    ):
        result = self._diff_map.get(sha)
        if result and message_prefix is not None and not result[0].message.startswith(message_prefix):
            return None
        return result

    def revert(self, sha: str, *, message_prefix: str | None = None) -> str | None:
        self.revert_calls.append((sha, message_prefix))
        return self._revert_result


class _FakeBus:
    def __init__(self):
        self.outbound = []

    async def publish_outbound(self, message):
        self.outbound.append(message)


def _make_sessions(tmp_path) -> SessionManager:
    return SessionManager(
        tmp_path / "workspace",
        sessions_root=tmp_path / "runtime",
    )


def _make_ctx(raw: str, git: _FakeGit, *, args: str = "", last_dream_cursor: int = 1) -> CommandContext:
    msg = InboundMessage(channel="cli", sender_id="u1", chat_id="direct", content=raw)
    store = _FakeStore(git, last_dream_cursor=last_dream_cursor)
    loop = SimpleNamespace(consolidator=SimpleNamespace(store=store))
    return CommandContext(msg=msg, session=None, key=msg.session_key, raw=raw, args=args, loop=loop)


def _make_dream_ctx(tmp_path, *, sessions: SessionManager | None = None) -> tuple[CommandContext, _FakeBus]:
    msg = InboundMessage(channel="cli", sender_id="u1", chat_id="direct", content="/dream")
    store = _FakeStore(_FakeGit(initialized=False), dream_prompt_result=None)
    bus = _FakeBus()
    loop = SimpleNamespace(
        bus=bus,
        context=SimpleNamespace(memory=store, timezone="UTC"),
        sessions=sessions if sessions is not None else _make_sessions(tmp_path),
    )
    ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw="/dream", args="", loop=loop)
    return ctx, bus


def _make_dream_prompt_ctx(tmp_path, raw: str = "/dream-prompt", args: str = "") -> CommandContext:
    msg = InboundMessage(channel="cli", sender_id="u1", chat_id="direct", content=raw)
    loop = SimpleNamespace(context=SimpleNamespace(memory=MemoryStore(tmp_path)))
    return CommandContext(msg=msg, session=None, key=msg.session_key, raw=raw, args=args, loop=loop)


async def _run_dream_command(ctx: CommandContext, *, close_sessions: bool = True) -> OutboundMessage:
    before = asyncio.all_tasks()
    ctx.loop.schedule_background = asyncio.create_task
    immediate = await cmd_dream(ctx)
    assert ctx.after_reply is not None
    ctx.after_reply()
    try:
        await asyncio.gather(*(asyncio.all_tasks() - before))
    finally:
        if close_sessions:
            await ctx.loop.sessions.state.aclose()
    return immediate


@pytest.mark.asyncio
async def test_dream_no_history_internal_run_and_outcome_versioning(tmp_path) -> None:
    shared_sessions = _make_sessions(tmp_path / "shared")
    try:
        no_hist_dir = tmp_path / "no_hist"
        no_hist_dir.mkdir()
        ctx, bus = _make_dream_ctx(no_hist_dir, sessions=shared_sessions)
        ctx.msg.metadata = {"slack": {"thread_ts": "123.456"}}
        immediate = await _run_dream_command(ctx, close_sessions=False)

        assert message_text(immediate) == "Dreaming..."
        assert immediate.metadata == ctx.msg.metadata
        assert isinstance(immediate.event, CommandResultEvent)
        assert immediate.event.command == "/dream" and immediate.event.notification_id is None
        [completion] = bus.outbound
        assert completion.metadata == ctx.msg.metadata
        assert isinstance(completion.event, CommandResultEvent)
        assert completion.event.command == "/dream"
        assert completion.event.notification_id and completion.event.notification_id.startswith("command-result:")
        content = message_text(completion)
        for snippet in (
            "Dream has no conversation history to process yet.",
            "`memory/history.jsonl`",
            "idle auto-compact",
            "Dream cursor",
            "agents.defaults.idleCompactAfterMinutes",
            "/dream-prompt",
        ):
            assert snippet in content

        msg = InboundMessage(channel="feishu", sender_id="u1", chat_id="chat1", content="/dream")
        store = _FakeStore(_FakeGit(initialized=False), dream_prompt_result=("dream prompt", 123))
        run_bus = _FakeBus()
        calls = []
        progress_sentinel = "private Dream progress sentinel"

        async def process_direct(*args, **kwargs):
            calls.append((args, kwargs))
            await kwargs["on_progress"](progress_sentinel)
            await kwargs["on_progress"](
                "", tool_events=[{"phase": "start", "name": "apply_patch", "hint": progress_sentinel}],
            )
            return OutboundMessage(
                channel="cli", chat_id="direct", content="done", metadata={"_stop_reason": "completed"},
            )

        dream_runtime = object()
        run_loop = SimpleNamespace(
            bus=run_bus,
            context=SimpleNamespace(memory=store, timezone="UTC"),
            sessions=shared_sessions,
            process_direct=process_direct,
            dream_runtime=lambda: dream_runtime,
        )
        run_ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw="/dream", args="", loop=run_loop)
        run_immediate = await _run_dream_command(run_ctx, close_sessions=False)
        assert message_text(run_immediate) == "Dreaming..."
        assert (run_immediate.channel, run_immediate.chat_id) == ("feishu", "chat1")
        assert len(calls) == 1
        assert calls[0][1]["runtime"] is dream_runtime
        assert len(run_bus.outbound) == 1
        assert (run_bus.outbound[0].channel, run_bus.outbound[0].chat_id) == ("feishu", "chat1")
        assert message_text(run_bus.outbound[0]).startswith("Dream completed")
        assert progress_sentinel not in message_text(run_bus.outbound[0])

        outcome_base = tmp_path / "outcome_base"
        outcome_base.mkdir()
        base_store = MemoryStore(outcome_base)
        assert base_store.git.init()
        base_versions = base_store.git.log()
        base_cursor = base_store.append_history("A confirmed finding")

        for completed in (True, False):
            case_ws = tmp_path / f"outcome_{completed}"
            shutil.copytree(outcome_base, case_ws)
            out_ctx, out_bus = _make_dream_ctx(case_ws, sessions=shared_sessions)
            mem_store = MemoryStore(case_ws)

            async def _pd(prompt, _c=completed, _ms=mem_store, **kwargs):
                if not _c:
                    _ms.write_memory("A partial update")
                return OutboundMessage(
                    channel="cli",
                    chat_id="direct",
                    content="done",
                    metadata={"_stop_reason": "completed" if _c else "length"},
                )

            out_ctx.loop.context.memory = mem_store
            out_ctx.loop.process_direct = _pd
            out_ctx.loop.dream_runtime = lambda: None
            await _run_dream_command(out_ctx, close_sessions=False)

            if completed:
                assert "no memory changes" in message_text(out_bus.outbound[0])
                assert mem_store.get_last_dream_cursor() == base_cursor
                assert mem_store.git.log() == base_versions
            else:
                assert "did not complete" in message_text(out_bus.outbound[0])
                assert mem_store.get_last_dream_cursor() == 0
                assert mem_store.read_memory() == "A partial update"
                assert mem_store.git.log()[0] != base_versions[0]
    finally:
        await shared_sessions.state.aclose()


@pytest.mark.asyncio
async def test_dream_log_formatting_localization_filtering_and_empty_states() -> None:
    for command, handler in (("/dream-log", cmd_dream_log), ("/dream-restore", cmd_dream_restore)):
        for initialized in (False, True):
            ctx = _make_ctx(command, _FakeGit(initialized=initialized))
            ctx.msg.metadata = {"message_thread_id": 12, "message_id": 34}
            reply = await handler(ctx)
            assert reply.metadata == ctx.msg.metadata

    commit = CommitInfo(sha="abcd1234", message="dream: 2026-04-04, 2 change(s)", timestamp="2026-04-04 12:00")
    diff = (
        "diff --git a/SOUL.md b/SOUL.md\n"
        "--- a/SOUL.md\n"
        "+++ b/SOUL.md\n"
        "@@ -1 +1 @@\n"
        "-old\n"
        "+new\n"
    )
    out = await cmd_dream_log(_make_ctx("/dream-log", _FakeGit(commits=[commit], diff_map={commit.sha: (commit, diff)})))
    for expected in (
        "## Dream Update",
        "Here is the latest Dream memory change.",
        "- Commit: `abcd1234`",
        "- Changed files: `SOUL.md`",
        "Use `/dream-restore abcd1234` to undo this change.",
        "```diff",
    ):
        assert expected in message_text(out)

    loc_commit = CommitInfo(sha="abcd1234", message="dream: edit", timestamp="2026-04-04 12:00")
    loc_diff = "diff --git a/SOUL.md b/SOUL.md\n+preserve {sha} and trailing spaces  \n\n"
    loc_ctx = _make_ctx("/dream-log abcd1234", _FakeGit(diff_map={loc_commit.sha: (loc_commit, loc_diff)}), args=loc_commit.sha)
    loc_ctx.msg.metadata = {"locale": "ja"}
    loc_out = await cmd_dream_log(loc_ctx)
    assert isinstance(loc_out.event, CommandResultEvent) and loc_out.event.command == "/dream-log"
    assert "選択した" in message_text(loc_out) and f"```diff\n{loc_diff}```" in message_text(loc_out)
    assert loc_out.event.parts[-1] == {"text": f"```diff\n{loc_diff}```"}

    backup = CommitInfo(sha="bbbb2222", message="backup: workspace snapshot", timestamp="2026-04-04 13:00")
    dream = CommitInfo(sha="abcd1234", message="dream: latest", timestamp="2026-04-04 12:00")
    skip_out = await cmd_dream_log(_make_ctx(
        "/dream-log",
        _FakeGit(commits=[backup, dream], diff_map={dream.sha: (dream, "diff --git a/SOUL.md b/SOUL.md\n"), backup.sha: (backup, "unrelated diff")}),
    ))
    assert "`abcd1234`" in message_text(skip_out)
    assert "`bbbb2222`" not in message_text(skip_out)

    missing_out = await cmd_dream_log(_make_ctx("/dream-log deadbeef", _FakeGit(diff_map={}), args="deadbeef"))
    assert "Couldn't find Dream change `deadbeef`." in message_text(missing_out)
    assert "Use `/dream-restore` to list recent versions" in message_text(missing_out)

    first_out = await cmd_dream_log(_make_ctx("/dream-log", _FakeGit(initialized=False), last_dream_cursor=0))
    assert "Dream has not run yet." in message_text(first_out)
    assert "Run `/dream`" in message_text(first_out)
    assert "/dream-prompt" in message_text(first_out)

    empty_out = await cmd_dream_log(_make_ctx("/dream-log", _FakeGit(initialized=True, commits=[])))
    assert "Dream memory has no saved versions yet." in message_text(empty_out)
    assert "/dream-prompt" in message_text(empty_out)


@pytest.mark.asyncio
async def test_dream_prompt_default_init_guard_and_palette(tmp_path) -> None:
    default_dir = tmp_path / "default"
    default_dir.mkdir()
    out = await cmd_dream_prompt(_make_dream_prompt_ctx(default_dir))
    assert "Dream memory instructions: nanobot default" in message_text(out)
    assert "prompts/dream.md" in message_text(out)
    assert str(default_dir) not in message_text(out)
    assert "/dream-prompt init" in message_text(out)

    init_dir = tmp_path / "init"
    init_dir.mkdir()
    init_out = await cmd_dream_prompt(_make_dream_prompt_ctx(init_dir, "/dream-prompt init", "init"))
    prompt_file = init_dir / "prompts" / "dream.md"
    assert "Created Dream memory instructions" in message_text(init_out)
    assert "prompts/dream.md" in message_text(init_out)
    assert str(init_dir) not in message_text(init_out)
    assert "fully replaces nanobot's default Dream guide" in message_text(init_out)
    assert prompt_file.read_text(encoding="utf-8") == MemoryStore.default_dream_prompt() + "\n"

    existing_dir = tmp_path / "existing"
    existing_dir.mkdir()
    existing_file = existing_dir / "prompts" / "dream.md"
    existing_file.parent.mkdir()
    existing_file.write_text("custom", encoding="utf-8")
    existing_out = await cmd_dream_prompt(_make_dream_prompt_ctx(existing_dir, "/dream-prompt init", "init"))
    assert "already exist" in message_text(existing_out)
    assert "prompts/dream.md" in message_text(existing_out)
    assert str(existing_dir) not in message_text(existing_out)
    assert existing_file.read_text(encoding="utf-8") == "custom"

    empty_dir = tmp_path / "empty"
    empty_dir.mkdir()
    empty_file = empty_dir / "prompts" / "dream.md"
    empty_file.parent.mkdir()
    empty_file.write_text("  \n", encoding="utf-8")
    empty_out = await cmd_dream_prompt(_make_dream_prompt_ctx(empty_dir, "/dream-prompt init", "init"))
    assert "Created Dream memory instructions" in message_text(empty_out)
    assert empty_file.read_text(encoding="utf-8") == MemoryStore.default_dream_prompt() + "\n"

    palette = builtin_command_palette()
    dream_prompt = next(item for item in palette if item["command"] == "/dream-prompt")
    assert dream_prompt["arg_hint"] == "[init]"
    assert dream_prompt["lifecycle"] == "side_channel"
    assert dream_prompt["accepts_args"] is True
    assert "/dream-prompt [init]" in build_help_text()


@pytest.mark.asyncio
async def test_dream_restore_listing_success_and_non_dream_rejection() -> None:
    commits = [
        CommitInfo(sha="abcd1234", message="dream: latest", timestamp="2026-04-04 12:00"),
        CommitInfo(sha="cccc3333", message="backup: workspace", timestamp="2026-04-04 10:00"),
        CommitInfo(sha="bbbb2222", message="dream: older", timestamp="2026-04-04 08:00"),
    ]
    list_out = await cmd_dream_restore(_make_ctx("/dream-restore", _FakeGit(commits=commits)))
    for expected in (
        "## Dream Restore",
        "Choose a Dream memory version to restore.",
        "`abcd1234` 2026-04-04 12:00 - dream: latest",
        "`bbbb2222` 2026-04-04 08:00 - dream: older",
        "Preview a version with `/dream-log <sha>`",
        "Restore a version with `/dream-restore <sha>`.",
    ):
        assert expected in message_text(list_out)
    assert "backup: workspace" not in message_text(list_out)

    commit = CommitInfo(sha="abcd1234", message="dream: latest", timestamp="2026-04-04 12:00")
    diff = (
        "diff --git a/SOUL.md b/SOUL.md\n--- a/SOUL.md\n+++ b/SOUL.md\n@@ -1 +1 @@\n-old\n+new\n"
        "diff --git a/memory/MEMORY.md b/memory/MEMORY.md\n--- a/memory/MEMORY.md\n"
        "+++ b/memory/MEMORY.md\n@@ -1 +1 @@\n-old\n+new\n"
    )
    ok_git = _FakeGit(diff_map={commit.sha: (commit, diff)}, revert_result="eeee9999")
    ok_out = await cmd_dream_restore(_make_ctx("/dream-restore abcd1234", ok_git, args="abcd1234"))
    assert "Restored Dream memory to the state before `abcd1234`." in message_text(ok_out)
    assert "- New safety commit: `eeee9999`" in message_text(ok_out)
    assert "- Restored files: `SOUL.md`, `memory/MEMORY.md`" in message_text(ok_out)
    assert "Use `/dream-log eeee9999` to inspect the restore diff." in message_text(ok_out)
    assert ok_git.revert_calls == [("abcd1234", "dream:")]

    non_dream = CommitInfo(sha="cccc3333", message="backup: workspace", timestamp="2026-04-04 10:00")
    rej_git = _FakeGit(diff_map={non_dream.sha: (non_dream, "unrelated diff")}, revert_result="eeee9999")
    rej_out = await cmd_dream_restore(_make_ctx("/dream-restore cccc3333", rej_git, args="cccc3333"))
    assert "Only Dream memory versions can be restored." in message_text(rej_out)
    assert "Use `/dream-restore` to list recent versions." in message_text(rej_out)
    assert rej_git.revert_calls == []


@pytest.mark.asyncio
async def test_dream_restore_preserves_uncommitted_memory(tmp_path) -> None:
    base_dir = tmp_path / "base"
    base_dir.mkdir()
    base_store = MemoryStore(base_dir)
    assert base_store.git.init()
    base_store.wiki_dir.mkdir()
    base_page = base_store.wiki_dir / "known.md"
    base_page.write_bytes(b"before\n")
    base_store.write_memory("before")
    base_store.set_last_dream_cursor(1)
    assert base_store.git.auto_commit("dream: before")
    base_page.write_bytes(b"current\n")
    base_store.write_memory("current")
    base_store.set_last_dream_cursor(2)
    sha = base_store.git.auto_commit("dream: current")
    assert sha
    base_store.set_last_dream_cursor(3)

    for dirty in ("untracked", "edited", "deleted", "staged", None):
        case_dir = tmp_path / f"dirty_{dirty}"
        shutil.copytree(base_dir, case_dir)
        store = MemoryStore(case_dir)
        page = store.wiki_dir / "known.md"

        draft = store.wiki_dir / "draft.md"
        if dirty == "untracked":
            draft.write_bytes(b"uncommitted draft\n")
        elif dirty == "edited":
            store.write_memory("user edit")
        elif dirty == "deleted":
            page.unlink()
        elif dirty == "staged":
            page.write_bytes(b"staged page\n")
            porcelain.add(str(case_dir), paths=[str(page)])
            page.write_bytes(b"current\n")

        msg = InboundMessage(channel="cli", sender_id="u1", chat_id="direct", content=f"/dream-restore {sha}")
        loop = SimpleNamespace(consolidator=SimpleNamespace(store=store))
        ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw=msg.content, args=sha, loop=loop)
        out = await cmd_dream_restore(ctx)

        if dirty is None:
            assert "Restored Dream memory" in message_text(out)
            assert store.read_memory() == "before"
            assert store.get_last_dream_cursor() == 1
            assert page.read_bytes() == b"before\n"
        else:
            assert "Couldn't restore" in message_text(out), f"dirty={dirty}"
            if dirty == "staged":
                assert "staged changes" in message_text(out)
            elif dirty == "deleted":
                assert "`memory/wiki/known.md`" in message_text(out)
            assert "Commit or undo your changes" in message_text(out)
            assert store.git.log()[0].sha == sha
            assert store.get_last_dream_cursor() == 3
            assert store.read_memory() == ("user edit" if dirty == "edited" else "current")
            if dirty == "deleted":
                assert not page.exists()
            else:
                assert page.read_bytes() == b"current\n"
            if dirty == "untracked":
                assert draft.read_bytes() == b"uncommitted draft\n"
            if dirty == "staged":
                assert porcelain.get_tree_changes(str(case_dir))["modify"] == [b"memory/wiki/known.md"]
