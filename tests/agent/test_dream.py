import subprocess
from copy import deepcopy
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.dream import run_dream
from nanobot.agent.hook import AgentHook
from nanobot.agent.memory import MemoryStore
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import Config, ModelPresetConfig
from nanobot.prompt_assembly import build_context_builder
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    default_workspace_scope,
    reset_workspace_scope,
)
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

    @pytest.mark.parametrize("allow_user_edits", [False, True])
    def test_skill_ownership_policy(self, tmp_path, allow_user_edits):
        config = Config.model_validate({"agents": {"defaults": {
            "workspace": str(tmp_path),
            "dream": {"dreamEditUserSkills": True} if allow_user_edits else {},
        }}})
        store = build_context_builder(config).memory
        for name, marker in (("generated", "dream_managed: true\n"), ("custom", "")):
            folder = tmp_path / "skills" / name
            folder.mkdir(parents=True)
            (folder / "SKILL.md").write_text(
                f"---\nname: {name}\ndescription: Test\n{marker}---\ndream_managed: true\n",
                encoding="utf-8",
            )
        if allow_user_edits:
            store.dream_prompt_file.parent.mkdir(parents=True, exist_ok=True)
            store.dream_prompt_file.write_text("Custom Dream prompt.", encoding="utf-8")
        store.append_history("test")
        prompt, _ = store.build_dream_prompt()
        assert "generated — Test [dream]" in prompt
        assert "custom — Test [user]" in prompt
        assert any(
            "skill-creator —" in line and line.endswith("[builtin]") for line in prompt.splitlines()
        )
        assert "dream_managed: true" in prompt
        assert ("You MAY edit [user]" in prompt) is allow_user_edits
        assert ("You MUST NOT modify, rename, or delete [user]" in prompt) is not allow_user_edits
        assert "Never modify [builtin]" in prompt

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
