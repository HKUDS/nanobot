import asyncio
import json
import subprocess
from copy import deepcopy
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.dream import run_dream
from nanobot.agent.hook import AgentHook
from nanobot.agent.memory import MemoryStore
from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.loader import ToolLoader
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.events import OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    default_workspace_scope,
    reset_workspace_scope,
)
from nanobot.session.manager import SessionManager
from nanobot.utils.prompt_templates import render_template


def _make_store(workspace):
    workspace.mkdir(parents=True, exist_ok=True)
    s = MemoryStore(workspace)
    s.soul_file.write_text("# Soul\n- Helpful", encoding="utf-8")
    s.write_memory("# Memory\n- Project X active")
    return s


def _make_loop(workspace, *, hooks=None):
    workspace.mkdir(parents=True, exist_ok=True)
    store = MemoryStore(workspace)
    store.soul_file.write_text("# Soul", encoding="utf-8")
    store.write_memory("# Memory")

    bus = MessageBus()
    provider = MagicMock(provider_name="custom")
    provider.get_default_model.return_value = "test-model"
    provider.generation = MagicMock(max_tokens=4096)
    provider.estimate_prompt_tokens.return_value = (100, "test")
    provider.chat_stream_with_retry = AsyncMock(
        return_value=LLMResponse(content="done", tool_calls=[], finish_reason="stop", usage=None)
    )

    kwargs = {
        "bus": bus,
        "provider": provider,
        "workspace": workspace,
        "context_window_tokens": 32_000,
    }
    if hooks is not None:
        kwargs["hooks"] = hooks

    loop = make_agent_loop(**kwargs)

    return loop, store


@pytest.fixture
def store(tmp_path):
    return _make_store(tmp_path)


class TestBuildDreamPrompt:
    def test_prompt_defaults_overrides_and_tags(self, tmp_path):
        s = _make_store(tmp_path / "default")
        assert s.build_dream_prompt() is None
        s.append_history("test")
        result = s.build_dream_prompt()
        assert result is not None
        prompt, _ = result
        assert "skill-creator" in prompt

        s_override = _make_store(tmp_path / "override")
        s_override.dream_prompt_file.parent.mkdir(parents=True)
        s_override.dream_prompt_file.write_text("Custom Dream prompt.", encoding="utf-8")
        s_override.append_history("keep this fact")
        result = s_override.build_dream_prompt()
        assert result is not None
        prompt, _ = result
        assert prompt.startswith("Custom Dream prompt.")
        assert "## Conversation History" in prompt
        assert f"History file: {s_override.history_file.resolve()}" in prompt
        assert "Read lines 1-1" in prompt

        s_capped = _make_store(tmp_path / "capped")
        s_capped.dream_prompt_file.parent.mkdir(parents=True)
        s_capped.dream_prompt_file.write_text("x" * 40_000, encoding="utf-8")
        s_capped.append_history("keep this fact")
        result = s_capped.build_dream_prompt()
        assert result is not None
        prompt, _ = result
        assert "x" * 40_000 not in prompt
        assert "... (truncated)" in prompt
        assert "## Conversation History" in prompt
        assert "Read lines 1-1" in prompt

        s_blank = _make_store(tmp_path / "blank")
        s_blank.dream_prompt_file.parent.mkdir(parents=True)
        s_blank.dream_prompt_file.write_text("  \n", encoding="utf-8")
        s_blank.append_history("test")
        result = s_blank.build_dream_prompt()
        assert result is not None
        prompt, _ = result
        assert prompt.startswith(s_blank.default_dream_prompt() + "\n\n## Conversation History\n")

        rendered = render_template(
            "agent/dream.md",
            strip=True,
            skill_creator_path="skills/skill-creator/SKILL.md",
        )
        assert "History attribute tags" in rendered
        assert "[skip]: audit-only" in rendered
        assert "[correction]: replace the older conflicting fact" in rendered
        assert "Always strip these bracketed tags from saved memory content" in rendered

    def test_history_range_retention_and_malformed_entries(self, tmp_path):
        s_ret = _make_store(tmp_path / "retention")
        for i in range(35):
            s_ret.append_history(f"entry-{i + 1:02d}")
        s_ret.set_last_dream_cursor(10)
        s_ret.max_history_entries = 30
        s_ret.compact_history()

        result = s_ret.build_dream_prompt()
        assert result is not None
        prompt, cursor = result
        assert cursor == 35
        assert "Read lines 6-30 (inclusive): 25 pending records" in prompt
        assert "10 < cursor <= 35" in prompt
        assert s_ret.get_last_dream_cursor() == 10
        s_ret.set_last_dream_cursor(cursor)
        assert s_ret.build_dream_prompt() is None

        s_bad = _make_store(tmp_path / "malformed")
        s_bad.history_file.write_text(
            '{"cursor": 1, "timestamp": "2026-04-01 10:00"}\n'
            '\nnot-json\n'
            '{"cursor": 2, "timestamp": "2026-04-01 10:01", "content": "usable memory"}\n',
            encoding="utf-8",
        )
        result = s_bad.build_dream_prompt()
        assert result is not None
        prompt, cursor = result
        assert cursor == 2
        assert "Read lines 4-4 (inclusive): 1 pending records" in prompt

    async def test_history_range_counts_unicode_separators_as_read_file_lines(self, store):
        store.append_history("old\u2028record")
        store.set_last_dream_cursor(1)
        store.append_history("new\u2028record")
        prompt, cursor = store.build_dream_prompt()
        assert "Read lines 3-4" in prompt
        assert cursor == 2
        result = await store.build_dream_tools().execute("read_file", {
            "path": str(store.history_file), "offset": 3, "limit": 2,
        })
        assert '"cursor": 2' in result
        assert '4| record"}' in result

    async def test_history_range_and_read_file_align_with_invalid_utf8(self, store):
        store.history_file.write_bytes(
            '{"cursor": 1, "timestamp": "2026-12-26 10:00", "content": "用户喜欢深色模式"}\n'.encode("utf-8")
            + b'{"cursor": 2, "content": "\xff\xe2\x80\xa8broken\n'
            + '{"cursor": 3, "timestamp": "2026-12-26 10:02", "content": "项目内容全部完成"}\n'.encode("utf-8")
            + b'{"cursor": 4, "timestamp": "2026-12-26 10:03", "content": "caf\xe9"}\n'
        )
        store.set_last_dream_cursor(1)

        prompt_result = store.build_dream_prompt()
        assert prompt_result is not None
        prompt, cursor = prompt_result
        assert cursor == 4
        assert "Read lines 4-5 (inclusive): 2 pending records" in prompt

        result = await store.build_dream_tools().execute("read_file", {
            "path": str(store.history_file), "offset": 4, "limit": 2,
        })
        assert "Error" not in result
        assert "4| " in result and "项目内容全部完成" in result
        assert "5| " in result and "caf\ufffd" in result


class TestDreamRunCompletion:

    class _Resp:
        def __init__(self, stop_reason: str = "completed") -> None:
            self.metadata = {"_stop_reason": stop_reason}

    def test_completion_status_and_incompletion_reasons(self):
        assert MemoryStore.dream_run_completed(self._Resp())
        for stop_reason in ("error", "max_iterations", "cancelled"):
            assert not MemoryStore.dream_run_completed(self._Resp(stop_reason)), stop_reason
        assert not MemoryStore.dream_run_completed(None)
        assert MemoryStore.dream_incompletion_reason(
            self._Resp("max_iterations")
        ) == "stop_reason: max_iterations"
        assert MemoryStore.dream_incompletion_reason(None) == (
            "stop_reason: missing response metadata"
        )


class TestDreamTools:
    @pytest.mark.asyncio
    async def test_dream_tools_allowlist_and_permitted_edits(self, store):
        tools = store.build_dream_tools()
        assert set(tools.tool_names) == {"apply_patch", "read_file", "write_file"}

        patch_result = await tools.execute(
            "apply_patch",
            {
                "edits": [
                    {
                        "path": "memory/MEMORY.md",
                        "action": "replace",
                        "old_text": "Project X active",
                        "new_text": "Project Y active",
                    },
                    {"path": "SOUL.md", "action": "replace", "old_text": "Helpful", "new_text": "Precise"},
                ]
            },
        )
        user_result = await tools.execute(
            "write_file",
            {
                "path": "USER.md",
                "content": "# User Profile\n\n- **Name**: Ada\n",
            },
        )
        assert "Patch applied" in patch_result
        assert "Successfully wrote" in user_result
        assert "Project Y active" in store.memory_file.read_text(encoding="utf-8")
        assert "Precise" in store.soul_file.read_text(encoding="utf-8")
        assert "**Name**: Ada" in store.user_file.read_text(encoding="utf-8")

        wiki_path = "memory/wiki/projects/example.md"
        assert "Successfully wrote" in await tools.execute(
            "write_file", {"path": wiki_path, "content": "# Example\nRegion east\n"},
        )
        assert "Region east" in await tools.execute("read_file", {"path": wiki_path})
        assert "Patch applied" in await tools.execute("apply_patch", {"edits": [{
            "path": wiki_path, "action": "replace", "old_text": "Region east", "new_text": "Region west",
        }]})
        assert "Region west" in (store.workspace / wiki_path).read_text(encoding="utf-8")

        skill_target = store.workspace / "skills" / "demo" / "SKILL.md"
        skill_result = await tools.execute(
            "write_file",
            {
                "path": "skills/demo/SKILL.md",
                "content": "---\nname: demo\ndescription: Demo skill.\n---\n\nUse when needed.\n",
            },
        )
        assert "Successfully wrote" in skill_result
        assert skill_target.read_text(encoding="utf-8").startswith("---\nname: demo")

    @pytest.mark.asyncio
    async def test_dream_tools_enforce_write_boundaries(self, store):
        tools = store.build_dream_tools()

        scope = default_workspace_scope(store.workspace, restrict_to_workspace=False)
        outside = store.workspace.parent / f"{store.workspace.name}-outside"
        outside.mkdir()
        outside_target = outside / "escape.txt"
        skill_target = store.workspace / "skills" / "scoped" / "SKILL.md"
        token = bind_workspace_scope(scope)
        try:
            outside_result = await tools.execute(
                "write_file",
                {"path": str(outside_target), "content": "owned"},
            )
            skill_result = await tools.execute(
                "apply_patch",
                {
                    "edits": [
                        {
                            "path": "skills/scoped/SKILL.md",
                            "action": "add",
                            "new_text": "---\nname: scoped\n---\n",
                        }
                    ]
                },
            )
        finally:
            reset_workspace_scope(token)
        assert "outside allowed directory" in outside_result
        assert not outside_target.exists()
        assert "Patch applied" in skill_result
        assert skill_target.read_text(encoding="utf-8").startswith("---\nname: scoped")

        store.history_file.write_text("before\n", encoding="utf-8")
        store._dream_cursor_file.write_text("1", encoding="utf-8")
        history_result = await tools.execute(
            "apply_patch",
            {
                "edits": [
                    {
                        "path": "memory/history.jsonl",
                        "action": "replace",
                        "old_text": "before",
                        "new_text": "after",
                    }
                ]
            },
        )
        cursor_result = await tools.execute(
            "apply_patch",
            {"edits": [{"path": "memory/.dream_cursor", "action": "replace", "old_text": "1", "new_text": "2"}]},
        )
        history_write_result = await tools.execute(
            "write_file",
            {"path": "memory/history.jsonl", "content": "after\n"},
        )
        assert "outside allowed directory" in history_result
        assert "outside allowed directory" in cursor_result
        assert "outside allowed directory" in history_write_result
        assert store.history_file.read_text(encoding="utf-8") == "before\n"
        assert store._dream_cursor_file.read_text(encoding="utf-8") == "1"

        memory_child = store.memory_file / "evil.txt"
        user_child = store.user_file / "evil.txt"
        memory_result = await tools.execute(
            "apply_patch",
            {
                "edits": [
                    {
                        "path": "memory/MEMORY.md/evil.txt",
                        "action": "add",
                        "new_text": "owned",
                    }
                ]
            },
        )
        user_result = await tools.execute(
            "write_file",
            {"path": "USER.md/evil.txt", "content": "owned"},
        )
        assert "outside allowed directory" in memory_result
        assert "outside allowed directory" in user_result
        assert not memory_child.exists()
        assert not user_child.exists()

        # Directory grants (wiki/skills) allow create, move, delete; single-file grants do not allow delete/move.
        wiki_old = store.workspace / "memory" / "wiki" / "draft.md"
        assert "Patch applied" in await tools.execute(
            "apply_patch",
            {"edits": [{"path": "memory/wiki/draft.md", "action": "create", "new_text": "# Draft\n"}]},
        )
        assert wiki_old.exists()
        assert "Patch applied" in await tools.execute(
            "apply_patch",
            {"edits": [{"path": "memory/wiki/draft.md", "action": "move", "to_path": "memory/wiki/final.md"}]},
        )
        assert not wiki_old.exists()
        assert (store.workspace / "memory" / "wiki" / "final.md").exists()
        assert "Patch applied" in await tools.execute(
            "apply_patch",
            {"edits": [{"path": "memory/wiki/final.md", "action": "delete"}]},
        )
        assert not (store.workspace / "memory" / "wiki" / "final.md").exists()

        store.user_file.write_text("# User\n", encoding="utf-8")
        for protected in ("memory/MEMORY.md", "SOUL.md", "USER.md"):
            del_res = await tools.execute("apply_patch", {"edits": [{"path": protected, "action": "delete"}]})
            move_res = await tools.execute(
                "apply_patch",
                {"edits": [{"path": protected, "action": "move", "to_path": "memory/wiki/stolen.md"}]},
            )
            assert "outside allowed directory" in del_res, protected
            assert "outside allowed directory" in move_res, protected
        assert store.memory_file.exists()
        assert store.soul_file.exists()
        assert store.user_file.exists()


class TestEphemeralDirect:

    async def test_dream_runtime_preset_and_budget_guard(self, tmp_path):
        loop, _ = _make_loop(tmp_path / "preset")
        loop.runtime_resolver._model_presets = {
            "dream": ModelPresetConfig(model="dream-model"),
        }
        saved = Config()
        saved.agents.defaults.dream.model_override = "dream"
        paths = frozenset({"agents.defaults.dream.model_override"})
        assert loop.settings_store.apply_config(saved, paths) == paths

        runtime = loop.dream_runtime()
        assert runtime is not None
        assert runtime.model == "dream-model"
        assert runtime.model_preset == "dream"
        assert loop.runtime_resolver.runtime.model == "test-model"
        assert loop.runtime_resolver.model_preset is None

        loop_budget, _ = _make_loop(tmp_path / "budget")
        store = loop_budget.context.memory
        checkpoint = "[durable] Project knowledge.\n" * 500 + "TAIL: current decision"
        cursor = store.append_history(checkpoint)
        loop_budget.runtime_resolver.runtime.provider.estimate_prompt_tokens.return_value = (100_000, "test-provider")

        result = await run_dream(loop_budget, commit_prefix="dream: manual run")
        assert result.error and "context budget" in result.error
        assert store.get_last_dream_cursor() == 0
        assert store.read_unprocessed_history(0)[0]["cursor"] == cursor
        measured = loop_budget.runtime_resolver.runtime.provider.estimate_prompt_tokens.call_args.args[0]
        assert any("Read lines 1-1" in str(message.get("content")) for message in measured)
        loop_budget.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_awaited()

    async def test_ephemeral_vs_normal_turn_flags_journal_and_snapshots(self, tmp_path):
        loop_eph, _ = _make_loop(tmp_path / "ephemeral")
        store = loop_eph.context.memory
        before = store.read_unprocessed_history(0)
        captured_eph = {}
        original_save = loop_eph._persist_turn

        async def patched_save_eph(ctx):
            captured_eph["ephemeral"] = ctx.ephemeral
            return await original_save(ctx)

        with patch.object(loop_eph, "_persist_turn", side_effect=patched_save_eph):
            await loop_eph.process_direct("test", session_key="dream:test", ephemeral=True)
        assert captured_eph.get("ephemeral") is True
        assert store.read_unprocessed_history(0) == before

        loop_norm, _ = _make_loop(tmp_path / "normal")
        captured_norm = {}
        original_save_norm = loop_norm._persist_turn

        async def patched_save_norm(ctx):
            captured_norm["ephemeral"] = ctx.ephemeral
            return await original_save_norm(ctx)

        with patch.object(loop_norm, "_persist_turn", side_effect=patched_save_norm):
            response = await loop_norm.process_direct("test", session_key="cli:normal")
        assert captured_norm.get("ephemeral") is False
        assert response is not None
        assert response.content == "done"
        loop_norm.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_awaited()

        snap_ws = tmp_path / "snapshots"
        snap_ws.mkdir()
        snap_store = MemoryStore(snap_ws)
        snap_store.write_memory("# Memory")
        snap_store.append_history("Dream input")
        dream_prompt = snap_store.build_dream_prompt()
        assert dream_prompt is not None
        prompt, _ = dream_prompt
        provider = MagicMock()
        provider.get_default_model.return_value = "test-model"
        provider.generation = GenerationSettings()
        provider.estimate_prompt_tokens.return_value = (100, "test")
        provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="done"))
        loop_snap = make_agent_loop(
            bus=MessageBus(), provider=provider, workspace=snap_ws,
            context_window_tokens=32_000,
        )

        async def _silent(*_args, **_kwargs):
            pass

        with patch("nanobot.agent.runner.deepcopy", wraps=deepcopy) as copy_state:
            response = await loop_snap.process_direct(
                prompt, session_key=MemoryStore.dream_session_key(), ephemeral=True,
                tools=snap_store.build_dream_tools(), on_progress=_silent,
            )

        assert response is not None
        assert response.content == "done"
        assert MemoryStore.dream_run_completed(response) is True
        provider.chat_stream_with_retry.assert_awaited_once()
        transcript_copies = [
            call.args[0] for call in copy_state.call_args_list
            if call.args[0] and "role" in call.args[0][0]
        ]
        assert len(transcript_copies) == 0

    async def test_ephemeral_stop_reasons_and_recovered_tool_error(self, tmp_path):
        loop_err, _ = _make_loop(tmp_path / "provider_error")
        loop_err.runtime_resolver.runtime.provider.chat_stream_with_retry.return_value = LLMResponse(
            content="provider error",
            finish_reason="error",
        )
        resp = await loop_err.process_direct(
            "test", session_key="dream:error", ephemeral=True,
        )
        assert resp is not None
        assert resp.metadata["_stop_reason"] == "error"
        assert MemoryStore.dream_run_completed(resp) is False

        loop_ok, store_ok = _make_loop(tmp_path / "tool_error_recovered")
        loop_ok.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(
                content="trying an edit",
                finish_reason="tool_calls",
                tool_calls=[ToolCallRequest(
                    id="call_edit",
                    name="apply_patch",
                    arguments={"edits": [{
                        "path": "SOUL.md",
                        "action": "replace",
                        "old_text": "text that is not present",
                        "new_text": "replacement",
                    }]},
                )],
                usage=None,
            ),
            LLMResponse(content="done", finish_reason="stop", tool_calls=[], usage=None),
        ])
        resp = await loop_ok.process_direct(
            "test",
            session_key="dream:handled-tool-error",
            ephemeral=True,
            tools=store_ok.build_dream_tools(),
        )
        assert resp is not None
        assert resp.metadata["_stop_reason"] == "completed"
        assert MemoryStore.dream_run_completed(resp) is True
        second_request = loop_ok.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list[1].kwargs["messages"]
        tool_result = next(message for message in second_request if message["role"] == "tool")
        assert "Error" in tool_result["content"]


class TestEphemeralHooks:

    @staticmethod
    def _make_spy():
        spy = MagicMock(spec=AgentHook)
        spy.wants_streaming.return_value = False
        spy.finalize_content.side_effect = lambda context, content: content
        spy.before_iteration = AsyncMock(return_value=None)
        spy.after_iteration = AsyncMock(return_value=None)
        return spy

    async def test_extra_hooks_skipped_for_ephemeral_and_fired_for_normal(self, tmp_path):
        spy_eph = self._make_spy()
        loop_eph, _ = _make_loop(tmp_path / "ephemeral", hooks=[spy_eph])
        await loop_eph.process_direct("test", session_key="dream:hook-test", ephemeral=True)
        spy_eph.before_iteration.assert_not_called()
        spy_eph.after_iteration.assert_not_called()

        spy_norm = self._make_spy()
        loop_norm, _ = _make_loop(tmp_path / "normal", hooks=[spy_norm])
        await loop_norm.process_direct("test", session_key="cli:normal")
        spy_norm.before_iteration.assert_called()


class TestDreamCommitMessage:
    def test_commit_message_formatting_and_diff_fidelity(self, tmp_path):
        assert MemoryStore.build_dream_commit_message("dream: x", "") == "dream: x"
        assert MemoryStore.build_dream_commit_message("dream: x", None) == "dream: x"
        assert MemoryStore.build_dream_commit_message("dream: x", "  ") == "dream: x"
        assert (
            MemoryStore.build_dream_commit_message("dream: x", "SOUL.md: +1 -0")
            == "dream: x\n\nSOUL.md: +1 -0"
        )

        s = MemoryStore(tmp_path)
        s.soul_file.write_text("# Soul", encoding="utf-8")
        s.write_memory("# Memory")
        s.git.init()
        s.git.auto_commit("initial state")

        assert s.dream_content_diff() == ""
        assert MemoryStore.build_dream_commit_message(
            "dream: manual run", s.dream_content_diff(),
        ) == "dream: manual run"

        s.write_memory("# Memory\n- DMSO research notes")
        lying = "Added a Medical Research section (Mastic Gum, DMSO) to MEMORY.md"
        diff_body = s.dream_content_diff()
        assert diff_body, "real edit must be detected"
        assert "DMSO research notes" in diff_body
        assert lying not in diff_body

        msg = MemoryStore.build_dream_commit_message(
            "dream: periodic memory consolidation", diff_body,
        )
        assert lying not in msg
        assert "DMSO research notes" in msg

        sha = s.git.auto_commit(msg)
        assert sha is not None
        log = subprocess.check_output(
            ["git", "log", "-1", "--format=%B"],
            cwd=str(tmp_path), text=True,
        ).strip()
        assert "dream: periodic memory consolidation" in log
        assert "DMSO research notes" in log
        assert lying not in log


class TestDreamContentDiff:

    def test_content_diff_git_state_edits_and_line_endings(self, tmp_path, monkeypatch):
        s_uninit = _make_store(tmp_path / "uninit")
        assert s_uninit.dream_content_diff() == ""

        s_edits = _make_store(tmp_path / "edits")
        s_edits.git.init()
        s_edits.git.auto_commit("initial")
        assert s_edits.dream_content_diff() == ""

        s_edits.set_last_dream_cursor(99)
        assert s_edits.dream_content_diff() == ""

        s_edits.write_memory("# Memory\n- DMSO research notes")
        diff = s_edits.dream_content_diff()
        assert diff
        assert "memory/MEMORY.md" in diff
        assert "DMSO research notes" in diff

        s_norm = _make_store(tmp_path / "norm")
        system_config = s_norm.workspace / "system.gitconfig"
        global_config = s_norm.workspace / "global.gitconfig"
        system_config.touch()
        global_config.touch()
        subprocess.run(
            ["git", "config", "--file", str(system_config), "core.autocrlf", "false"],
            check=True,
            capture_output=True,
        )
        with monkeypatch.context() as mp:
            mp.delenv("GIT_CONFIG_NOSYSTEM", raising=False)
            mp.setenv("GIT_CONFIG_SYSTEM", str(system_config))
            mp.setenv("GIT_CONFIG_GLOBAL", str(global_config))
            s_norm.soul_file.write_bytes(b"# Soul\r\n- Helpful")
            s_norm.memory_file.write_bytes(b"# Memory\r\n- Project X active")
            s_norm.git.init()
            status = subprocess.check_output(
                ["git", "status", "--porcelain", "--", "SOUL.md", "memory/MEMORY.md"],
                cwd=s_norm.workspace,
                text=True,
            )
            assert status == ""
            assert s_norm.dream_content_diff() == ""

        for idx, (before, after, changed) in enumerate([
            (b"# Memory\r\n", b"# Memory\n", False),
            (b"# Memory\n", b"# Memory", True),
            (b"# Memory\r", b"# Memory\n", True),
        ]):
            s_eol = _make_store(tmp_path / f"eol_{idx}")
            s_eol.memory_file.write_bytes(before)
            s_eol.git.init()
            s_eol.memory_file.write_bytes(after)
            assert bool(s_eol.dream_content_diff()) is changed, f"case {idx}: {before!r} -> {after!r}"


def _dream_response(reason: str = "completed") -> OutboundMessage:
    return OutboundMessage(
        channel="cli", chat_id="dream", content="done", metadata={"_stop_reason": reason},
    )


def _dream_loop_for(store: MemoryStore, process):
    return SimpleNamespace(
        context=SimpleNamespace(memory=store),
        sessions=SimpleNamespace(state=SimpleNamespace(prune_dream_sessions=AsyncMock())),
        dream_runtime=lambda: None,
        process_direct=process,
    )


@pytest.mark.asyncio
async def test_one_dream_reads_full_pages_and_defers_new_history(tmp_path):
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.estimate_prompt_tokens.return_value = (200_000, "test-provider")
    loop = make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path,
        context_window_tokens=512_000,
    )
    store = loop.context.memory
    markers = ("DREAM_SOUL_MARKER", "DREAM_USER_MARKER", "DREAM_MEMORY_MARKER", "DREAM_AGENTS_MARKER")
    store.soul_file.write_text(markers[0], encoding="utf-8")
    store.user_file.write_text(markers[1], encoding="utf-8")
    store.write_memory(markers[2])
    (tmp_path / "AGENTS.md").write_text(markers[3], encoding="utf-8")
    store.git.init()
    checkpoints = ["Project knowledge. " * 3000 + f"TAIL-{i}" for i in range(3)]
    for checkpoint in checkpoints:
        store.append_history(checkpoint)
    for index in range(23):
        store.append_history(f"queued record {index}")
    model_calls = 0
    read_records = []

    def call(name, **arguments):
        return LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id=f"call-{model_calls}", name=name, arguments=arguments,
        )], finish_reason="tool_calls")

    def collect_read(messages):
        text = next(message["content"] for message in reversed(messages) if message["role"] == "tool")
        for line in text.splitlines():
            number, separator, encoded = line.partition("| ")
            if separator and number.isdigit():
                read_records.append(json.loads(encoded))

    async def chat(**kwargs):
        nonlocal model_calls
        model_calls += 1
        messages = kwargs["messages"]
        assert store.get_last_dream_cursor() == 0
        if model_calls == 1:
            task = messages[-1]["content"]
            assert str(store.history_file.resolve()) in task
            assert "Read lines 1-26" in task and "0 < cursor <= 26" in task
            request = "\n".join(str(message.get("content", "")) for message in messages)
            for marker in markers:
                assert marker in messages[0]["content"] and request.count(marker) == 1
            assert "TAIL-0" not in request and "queued record 22" not in request
            store.append_history("Arrived while Dream was running")
            return call("read_file", path=str(store.history_file), offset=1, limit=26)
        if model_calls == 2:
            collect_read(messages)
            assert [entry["content"] for entry in read_records] == checkpoints[:2]
            return call("read_file", path=str(store.history_file), offset=3, limit=24)
        if model_calls == 3:
            collect_read(messages)
            assert [entry["cursor"] for entry in read_records] == list(range(1, 27))
            assert read_records[2]["content"] == checkpoints[2]
            assert read_records[-1]["content"] == "queued record 22"
            return call("write_file", path=str(store.wiki_dir / "index.md"), content="# Wiki\nCurrent knowledge")
        return LLMResponse(content="History range consolidated.")

    provider.chat_stream_with_retry = AsyncMock(side_effect=chat)
    try:
        result = await run_dream(loop, commit_prefix="dream: periodic memory consolidation")
        assert result.error is None
        assert model_calls == 4
        assert store.get_last_dream_cursor() == 26
        assert result.commit_sha
        commit, diff = store.git.show_commit_diff(result.commit_sha)
        assert commit.message.startswith("dream: periodic memory consolidation\n\n")
        assert "memory/wiki/index.md" in diff and "Current knowledge" in commit.message
        assert ".dream_cursor" not in commit.message
        assert (store.wiki_dir / "index.md").read_text(encoding="utf-8") == "# Wiki\nCurrent knowledge"
        sessions = await loop.sessions.state.list_sessions()
        assert len(sessions) == 1
        assert loop.sessions.read_session_snapshot(sessions[0]["key"]) is not None
        next_prompt, next_cursor = store.build_dream_prompt()
        assert "Read lines 27-27" in next_prompt
        assert next_cursor == 27

        connection_error = LLMResponse(
            content="provider detail", finish_reason="error", error_kind="connection",
        )
        for failure, expected in (
            (LLMResponse(content="", finish_reason="length"), "empty_final_response_length"),
            (connection_error, "connection"),
            (LLMResponse(content="provider detail", finish_reason="error"), "stop_reason: error"),
        ):
            provider.chat_stream_with_retry = AsyncMock(return_value=failure)
            retry = await run_dream(loop, commit_prefix="dream: manual run")
            assert retry.error == expected
            assert store.get_last_dream_cursor() == 26
    finally:
        await loop.sessions.state.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(("failure", "expected"), [
    ("length", "stop_reason: length"),
    (RuntimeError("Provider unavailable"), "Provider unavailable"),
    (TimeoutError(), "TimeoutError"),
])
async def test_failed_task_keeps_entire_range_pending_after_restart(tmp_path, failure, expected):
    store = MemoryStore(tmp_path, max_history_entries=5)
    store.git.init()
    for index in range(25):
        store.append_history(f"record-{index:02d}")

    async def process(prompt, **kwargs):
        assert "Read lines 1-25" in prompt
        store.write_memory("# Memory\nPartial update")
        if isinstance(failure, Exception):
            raise failure
        return _dream_response(failure)

    result = await run_dream(_dream_loop_for(store, process), commit_prefix="dream: manual run")
    assert result.error == expected
    assert store.get_last_dream_cursor() == 0
    assert len(store.read_unprocessed_history(0)) == 25
    assert result.commit_sha
    assert store.read_memory() == "# Memory\nPartial update"

    restarted = MemoryStore(tmp_path)
    resumed = []

    async def finish(prompt, **kwargs):
        resumed.append(prompt)
        return _dream_response()

    result = await run_dream(_dream_loop_for(restarted, finish), commit_prefix="dream: manual run")
    assert result.error is None
    assert restarted.get_last_dream_cursor() == 25
    assert len(resumed) == 1
    assert "Read lines 1-25" in resumed[0]


@pytest.mark.asyncio
async def test_overlapping_manual_and_periodic_runs_do_not_repeat_history(tmp_path):
    store = MemoryStore(tmp_path)
    store.append_history("One pending record")
    entered, release, second_started = asyncio.Event(), asyncio.Event(), asyncio.Event()
    calls = []

    async def process(prompt, **kwargs):
        calls.append(prompt)
        entered.set()
        await release.wait()
        return _dream_response()

    loop = _dream_loop_for(store, process)
    first = asyncio.create_task(run_dream(loop, commit_prefix="dream: periodic memory consolidation"))
    await entered.wait()

    async def manual():
        second_started.set()
        return await run_dream(loop, commit_prefix="dream: manual run")

    second = asyncio.create_task(manual())
    try:
        await second_started.wait()
        assert len(calls) == 1
    finally:
        release.set()
        outcomes = await asyncio.gather(first, second)
    assert len(calls) == 1
    assert all(outcome.error is None for outcome in outcomes)
    assert [outcome.had_input for outcome in outcomes] == [True, False]
    assert store.get_last_dream_cursor() == 1


class TestDreamSessionKey:
    def test_contains_timestamp(self):
        key = MemoryStore.dream_session_key()
        assert key.startswith("dream:")
        ts_part = key.split(":", 1)[1].rsplit("-", 1)[0]
        datetime.strptime(ts_part, "%Y%m%d-%H%M%S")

    def test_unique_across_calls(self):
        now = datetime(2026, 5, 28, 10, 0, 0)
        with patch("nanobot.agent.memory.datetime") as mock_dt:
            mock_dt.now.return_value = now
            k1 = MemoryStore.dream_session_key()
            k2 = MemoryStore.dream_session_key()

        assert k1 != k2


class TestPruneDreamSessions:
    async def test_keeps_n_most_recent(self, tmp_path):
        manager = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "runtime")
        keys = [f"dream:20260528-{100000 + i:06d}" for i in range(15)]
        for i, key in enumerate(keys):
            session = manager.get_or_create(key)
            session.updated_at = datetime(2026, 5, 28, 10, 0, i)
            manager.save(session)
        manager.save(manager.get_or_create("telegram:normal"))

        assert await manager.state.prune_dream_sessions(keep=10) == 5
        await manager.state.aclose()

        assert [manager.read_session_snapshot(key) is not None for key in keys] == [False] * 5 + [True] * 10
        assert manager.read_session_snapshot("telegram:normal") is not None

    async def test_noop_when_under_limit(self, tmp_path):
        manager = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "runtime")
        for i in range(3):
            manager.save(manager.get_or_create(f"dream:20260528-{100000 + i:06d}"))
        assert await manager.state.prune_dream_sessions(keep=10) == 0
        await manager.state.aclose()
        assert len(manager.list_sessions()) == 3

    async def test_empty_store_noop(self, tmp_path):
        manager = SessionManager(tmp_path / "workspace", sessions_root=tmp_path / "runtime")
        assert await manager.state.prune_dream_sessions(keep=10) == 0
        await manager.state.aclose()
        assert manager.list_sessions() == []


def test_tool_loader_scope_memory_only_returns_memory_tools():
    loader = ToolLoader()
    registry = ToolRegistry()
    ctx = ToolContext(config=Config().tools, workspace="/tmp")
    loader.load(ctx, registry, scope="memory")

    names = set(registry.tool_names)
    assert "read_file" in names
    assert "apply_patch" in names
    assert "write_file" in names
    assert "list_dir" not in names
    assert "exec" not in names
    assert "message" not in names
