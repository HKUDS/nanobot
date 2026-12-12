from pathlib import Path

import pytest

from nanobot.agent.context import ContextBuilder, TranscriptInput
from nanobot.runtime_context import RuntimeContextBlock


def _builder(tmp_path: Path, **kw) -> ContextBuilder:
    return ContextBuilder(workspace=tmp_path, **kw)


def _subdir(tmp_path: Path, name: str) -> Path:
    path = tmp_path / name
    path.mkdir(parents=True, exist_ok=True)
    return path


class TestMergeMessageContent:
    def test_merge_message_content_combinations(self):
        assert ContextBuilder._merge_message_content("hello", "world") == "hello\n\nworld"
        assert ContextBuilder._merge_message_content("", "world") == "world"

        list_plus_list = ContextBuilder._merge_message_content(
            [{"type": "text", "text": "a"}],
            [{"type": "text", "text": "b"}],
        )
        assert len(list_plus_list) == 2
        assert list_plus_list[0]["text"] == "a"
        assert list_plus_list[1]["text"] == "b"

        str_plus_list = ContextBuilder._merge_message_content(
            "hello",
            [{"type": "text", "text": "b"}],
        )
        assert len(str_plus_list) == 2
        assert str_plus_list[0]["text"] == "hello"
        assert str_plus_list[1]["text"] == "b"

        list_plus_str = ContextBuilder._merge_message_content(
            [{"type": "text", "text": "a"}],
            "world",
        )
        assert len(list_plus_str) == 2
        assert list_plus_str[0]["text"] == "a"
        assert list_plus_str[1]["text"] == "world"

        assert ContextBuilder._merge_message_content(None, "hello") == [
            {"type": "text", "text": "hello"}
        ]
        assert ContextBuilder._merge_message_content("hello", None) == [
            {"type": "text", "text": "hello"}
        ]
        assert ContextBuilder._merge_message_content(None, None) == []
        assert ContextBuilder._merge_message_content(["raw_item"], None) == [
            {"type": "text", "text": "raw_item"}
        ]


class TestLoadBootstrapFiles:
    def test_workspace_bootstrap_loading_and_filtering(self, tmp_path):
        # No bootstrap files
        assert _builder(_subdir(tmp_path, "empty"))._load_bootstrap_files() == ""

        # Whitespace-only bootstrap file
        blank_dir = _subdir(tmp_path, "blank")
        (blank_dir / "AGENTS.md").write_text("\n", encoding="utf-8")
        assert _builder(blank_dir)._load_bootstrap_files() == ""

        # Single AGENTS.md
        single_dir = _subdir(tmp_path, "single")
        (single_dir / "AGENTS.md").write_text("Be helpful.", encoding="utf-8")
        single = _builder(single_dir)._load_bootstrap_files()
        assert "## AGENTS.md" in single
        assert "Be helpful." in single

        # Multiple bootstrap files
        multi_dir = _subdir(tmp_path, "multi")
        (multi_dir / "AGENTS.md").write_text("Rules.", encoding="utf-8")
        (multi_dir / "SOUL.md").write_text("Soul.", encoding="utf-8")
        multi = _builder(multi_dir)._load_bootstrap_files()
        assert "## AGENTS.md" in multi
        assert "## SOUL.md" in multi
        assert "Rules." in multi
        assert "Soul." in multi

        # All bootstrap files
        all_dir = _subdir(tmp_path, "all")
        bootstrap_files = ("AGENTS.md", "SOUL.md", "USER.md")
        for name in bootstrap_files:
            (all_dir / name).write_text(f"Content of {name}", encoding="utf-8")
        all_result = _builder(all_dir)._load_bootstrap_files()
        for name in bootstrap_files:
            assert f"## {name}" in all_result

        # Legacy TOOLS.md is not bootstrapped
        tools_dir = _subdir(tmp_path, "legacy-tools")
        (tools_dir / "TOOLS.md").write_text("workspace tool notes", encoding="utf-8")
        tools_result = _builder(tools_dir)._load_bootstrap_files()
        assert "TOOLS.md" not in tools_result
        assert "workspace tool notes" not in tools_result

        # UTF-8 content
        utf8_dir = _subdir(tmp_path, "utf8")
        (utf8_dir / "AGENTS.md").write_text("用中文回复", encoding="utf-8")
        assert "用中文回复" in _builder(utf8_dir)._load_bootstrap_files()

    def test_selected_project_bootstrap_and_resident_memory(self, tmp_path):
        # Selected project supplies only AGENTS.md; SOUL.md and USER.md stay global
        agent_home = _subdir(tmp_path, "selected/agent-home")
        project = _subdir(tmp_path, "selected/project")
        (agent_home / "AGENTS.md").write_text("global project rules", encoding="utf-8")
        (agent_home / "SOUL.md").write_text("global soul", encoding="utf-8")
        (agent_home / "USER.md").write_text("global user", encoding="utf-8")
        (project / "AGENTS.md").write_text("selected project rules", encoding="utf-8")
        (project / "SOUL.md").write_text("project soul collision", encoding="utf-8")
        (project / "USER.md").write_text("project user collision", encoding="utf-8")

        selected = ContextBuilder(agent_home).build_system_prompt(workspace=project)
        assert "selected project rules" in selected
        assert "global project rules" not in selected
        assert "global soul" in selected
        assert "global user" in selected
        assert "project soul collision" not in selected
        assert "project user collision" not in selected

        # Selected project without AGENTS.md does not fall back to agent_home AGENTS.md
        no_agents_home = _subdir(tmp_path, "no-fallback/agent-home")
        no_agents_project = _subdir(tmp_path, "no-fallback/project")
        (no_agents_home / "AGENTS.md").write_text("default workspace rules", encoding="utf-8")
        no_fallback = ContextBuilder(no_agents_home).build_system_prompt(workspace=no_agents_project)
        assert "default workspace rules" not in no_fallback

        # Resident memory keeps navigation links without loading wiki pages
        mem_dir = _subdir(tmp_path, "resident-memory")
        builder = _builder(mem_dir)
        builder.memory.soul_file.write_text("Always verify corrections.", encoding="utf-8")
        builder.memory.user_file.write_text("Prefer concise Chinese replies.", encoding="utf-8")
        builder.memory.write_memory("Deployment details: [Wiki](wiki/index.md).")
        builder.memory.wiki_dir.mkdir()
        (builder.memory.wiki_dir / "index.md").write_text(
            "Detailed deployment uses region-west.\n", encoding="utf-8",
        )

        prompt = builder.build_system_prompt()
        assert "Always verify corrections." in prompt
        assert "Prefer concise Chinese replies." in prompt
        assert "Deployment details: [Wiki](wiki/index.md)." in prompt
        assert "Detailed deployment uses region-west." not in prompt

    def test_synced_workspace_templates_skip_unmodified_and_load_customized(self, tmp_path):
        from nanobot.utils.helpers import sync_workspace_templates

        unmodified_dir = _subdir(tmp_path, "unmodified")
        sync_workspace_templates(unmodified_dir, silent=True)
        unmodified = ContextBuilder(unmodified_dir)._load_bootstrap_files()
        assert "## AGENTS.md" not in unmodified
        assert "## USER.md" not in unmodified
        assert "## SOUL.md" in unmodified

        custom_dir = _subdir(tmp_path, "custom")
        sync_workspace_templates(custom_dir, silent=True)
        (custom_dir / "USER.md").write_text("User prefers Chinese.", encoding="utf-8")
        customized = ContextBuilder(custom_dir)._load_bootstrap_files()
        assert "## USER.md" in customized
        assert "User prefers Chinese." in customized


class TestIsTemplateContent:
    def test_is_template_content_detection(self):
        from importlib.resources import files as pkg_files

        assert ContextBuilder._is_template_content("anything", "nonexistent/path.md") is False

        tpl = pkg_files("nanobot") / "templates" / "memory" / "MEMORY.md"
        if not tpl.is_file():
            pytest.skip("MEMORY.md template not bundled")
        original = tpl.read_text(encoding="utf-8")
        assert ContextBuilder._is_template_content(original, "memory/MEMORY.md") is True
        assert ContextBuilder._is_template_content("totally different", "memory/MEMORY.md") is False


class TestBundledToolContract:
    def test_tool_contract_policy_and_system_prompt_injection(self, tmp_path):
        from importlib.resources import files as pkg_files

        tpl = pkg_files("nanobot") / "templates" / "agent" / "tool_contract.md"
        content = tpl.read_text(encoding="utf-8")

        assert "clear user request as authorization" in content
        assert "execution and verification" in content
        assert "irreversible action" in content
        assert "Wait for tool results" in content

        prompt = _builder(tmp_path).build_system_prompt()
        assert "# Tool Usage Notes" in prompt
        assert "clear user request as authorization" in prompt


class TestBuildUserContent:
    def test_non_image_media_inputs_return_plain_string(self, tmp_path):
        builder = _builder(tmp_path)
        txt = tmp_path / "doc.txt"
        txt.write_text("not an image", encoding="utf-8")

        for media in (None, [], ["/nonexistent/image.png"], [str(txt)]):
            assert builder.build_user_content("hello", media) == "hello"

    def test_image_media_encoding_provider_conversion_and_missing_numbering(self, tmp_path):
        from nanobot.providers.base import LLMProvider
        from nanobot.providers.openai_responses.converters import convert_user_message

        # Single valid PNG returns multimodal list with data URI
        single_dir = _subdir(tmp_path, "single")
        png = single_dir / "test.png"
        png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)
        single = _builder(single_dir).build_user_content("hello", [str(png)])
        assert isinstance(single, list)
        assert len(single) == 2
        assert single[0]["type"] == "image_url"
        assert single[0]["image_url"]["url"].startswith("data:image/png;base64,")
        assert single[1] == {"type": "text", "text": "hello"}

        # Multiple images convert to structured provider input_image blocks
        multi_dir = _subdir(tmp_path, "multi")
        paths = [multi_dir / "original.png", multi_dir / "uploaded.png"]
        for index, path in enumerate(paths):
            path.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes([index]) * 16)
        content = _builder(multi_dir).build_user_content(
            "compare these", [str(path) for path in paths]
        )
        clean = LLMProvider._sanitize_empty_content([{"role": "user", "content": content}])[0]
        converted = convert_user_message(clean["content"])["content"]
        image_indexes = [
            index for index, block in enumerate(converted) if block["type"] == "input_image"
        ]
        assert len(image_indexes) == 2
        assert image_indexes == [0, 1]
        assert converted[2:] == [{"type": "input_text", "text": "compare these"}]

        # Disappearing borrowed image does not renumber its namesake
        missing_dir = _subdir(tmp_path, "missing")
        missing = missing_dir / "gone" / "chart.png"
        present = missing_dir / "chart.png"
        present.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(16))
        caption = "Keep [Image #1: chart.png], edit [Image #2: chart.png]."
        image, text = _builder(missing_dir).build_user_content(
            caption, [str(missing), str(present)]
        )
        assert image["type"] == "image_url"
        assert (
            text["text"]
            == f"{caption}\n\nUnavailable: [Image #1: chart.png]. Supplied images, in order: [Image #2: chart.png]."
        )


class TestBuildSystemPrompt:
    def test_identity_paths_for_default_and_selected_project(self, tmp_path):
        default_dir = _subdir(tmp_path, "default")
        builder = _builder(default_dir)
        prompt = builder.build_system_prompt()
        assert "## Runtime\n" in prompt
        assert "## AGENTS.md" not in prompt
        assert "[Archived Context Summary]" not in prompt

        default_identity = builder._get_identity()
        assert "`memory/wiki/index.md` in the agent workspace" in default_identity
        assert "Custom skills: skills/{skill-name}/SKILL.md" in default_identity

        agent_home = _subdir(tmp_path, "agent-home")
        project = _subdir(tmp_path, "project")
        project_identity = ContextBuilder(agent_home)._get_identity(workspace=project)
        assert f"agent workspace is at: {agent_home.resolve()}" in project_identity
        assert "`memory/wiki/index.md` in the agent workspace" in project_identity
        assert f"Custom skills: {agent_home.resolve()}/skills/" in project_identity

    def test_bootstrap_session_summary_and_section_separators(self, tmp_path):
        # Empty/sentinel summaries produce identical prompt without archived context
        summary_dir = _subdir(tmp_path, "summary-only")
        builder = _builder(summary_dir)
        baseline = builder.build_system_prompt()
        for text in ("(nothing)", "`(nothing)`"):
            summary = {"text": text, "last_active": "2026-08-19T10:00:00"}
            assert builder.build_system_prompt(session_summary=summary) == baseline, text

        real_summary = {
            "text": "Previous chat about Python.",
            "last_active": "2026-08-19T10:00:00",
        }
        with_summary = builder.build_system_prompt(session_summary=real_summary)
        assert "Previous chat about Python." in with_summary
        assert "[Archived Context Summary]" in with_summary

        # Bootstrap files and summary separated by section separator
        combined_dir = _subdir(tmp_path, "combined")
        (combined_dir / "AGENTS.md").write_text("Be helpful and concise.", encoding="utf-8")
        combined_builder = _builder(combined_dir)
        bootstrap_only = combined_builder.build_system_prompt()
        assert "Be helpful and concise." in bootstrap_only
        combined = combined_builder.build_system_prompt(
            session_summary={"text": "Summary.", "last_active": "2026-08-19T10:00:00"}
        )
        assert "\n\n---\n\n" in combined


class TestBuildMessages:
    def test_keyword_only_args_and_role_merging_compatibility(self, tmp_path):
        from nanobot.agent import ContextBuilder as PublicContextBuilder

        builder = _builder(tmp_path)

        # Optional arguments are keyword-only
        with pytest.raises(TypeError):
            builder.build_system_prompt(["legacy-skill"])
        with pytest.raises(TypeError):
            builder.build_messages([], "hello", ["legacy-skill"])

        # Empty history & no default runtime context injection
        basic = builder.build_messages([], "hello")
        assert len(basic) == 2
        assert basic[0]["role"] == "system"
        assert basic[1]["role"] == "user"
        assert "hello" in str(basic[1]["content"])

        cli_messages = builder.build_messages([], "hello", channel="cli")
        assert str(cli_messages[-1]["content"]) == "hello"

        # Consecutive same role merged; different role appended
        same_role = builder.build_messages(
            [{"role": "user", "content": "previous user message"}], "new message"
        )
        assert len(same_role) == 2
        assert "previous user message" in str(same_role[1]["content"])
        assert "new message" in str(same_role[1]["content"])

        diff_role = builder.build_messages(
            [{"role": "assistant", "content": "previous response"}], "new message"
        )
        assert len(diff_role) == 3

        # Public builder preserves assistant role compatibility without user-only runtime context
        assistant_msgs = PublicContextBuilder(tmp_path).build_messages(
            history=[{"role": "assistant", "content": "previous result"}],
            current_message="subagent result",
            current_role="assistant",
            runtime_context_blocks=[
                RuntimeContextBlock(source="test", content="user-only runtime context"),
            ],
        )
        assert len(assistant_msgs) == 2
        assert assistant_msgs[-1]["role"] == "assistant"
        assert assistant_msgs[-1]["content"] == "previous result\n\nsubagent result"
        assert "user-only runtime context" not in assistant_msgs[-1]["content"]
        assert "_meta" not in assistant_msgs[-1]

        # Compatibility builder merges system role without history
        system_msgs = builder.build_messages([], "system event", current_role="system")
        assert len(system_msgs) == 1
        assert system_msgs[0]["role"] == "system"
        assert str(system_msgs[0]["content"]).endswith("system event")

    def test_explicit_skills_and_runtime_context_blocks(self, tmp_path):
        skill_dir = tmp_path / "skills" / "review"
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text(
            "---\n"
            "name: review\n"
            "description: Review changes.\n"
            "---\n\n"
            "# Review workflow\n\nFollow the unique review checklist.",
            encoding="utf-8",
        )
        builder = _builder(tmp_path)

        # Explicit skill reference loads full instructions once for this turn
        messages = builder.build_messages([], "Please $review this patch and use $review carefully.")
        plain_messages = builder.build_messages([], "Please review this patch carefully.")
        system_prompt = messages[0]["content"]
        user_prompt = messages[-1]["content"]
        assert system_prompt == plain_messages[0]["content"]
        assert "Follow the unique review checklist." not in system_prompt
        assert "Please $review this patch" in user_prompt
        assert "[Active Skills — instructions for this user turn]" in user_prompt
        assert "### Skill: review" in user_prompt
        assert "Follow the unique review checklist." in user_prompt
        assert user_prompt.count("### Skill: review") == 1
        assert messages[-1]["_meta"]["runtime_context"]["sources"] == ["explicit_skills"]

        # Unknown skill reference leaves active skills unchanged
        unknown_msgs = builder.build_messages([], "Keep the shell literal $HOME.")
        assert "# Active Skills" not in unknown_msgs[0]["content"]

        # Pre-resolved or internal continuation turns can opt out of explicit skill scanning
        unexpanded = builder.build_transcript(
            TranscriptInput(
                history=[],
                current_message="Internal continuation mentioning $review.",
                expand_explicit_skills=False,
            )
        )
        assert "[Active Skills — instructions for this user turn]" not in unexpanded[-1]["content"]

        # Explicit runtime context blocks are appended after user text
        attached = builder.build_messages(
            [],
            "please use @zoom tonight",
            runtime_context_blocks=[
                RuntimeContextBlock(
                    source="cli_apps",
                    content="CLI App Attachment: @zoom (installed; tool=run_cli_app).",
                ),
            ],
        )
        user_msg = str(attached[-1]["content"])
        assert "CLI App Attachment: @zoom" in user_msg
        assert "tool=run_cli_app" in user_msg
        assert user_msg.index("please use @zoom tonight") < user_msg.index(
            "CLI App Attachment: @zoom"
        )
        assert attached[-1]["_meta"]["runtime_context"]["sources"] == ["cli_apps"]

    def test_structured_transcript_current_message_and_media_with_history(self, tmp_path):
        builder = _builder(tmp_path)

        # Structured transcript preserves fresh turn boundary
        transcript = TranscriptInput(
            history=[{"role": "user", "content": "previous user message"}],
            current_message="new message",
        )
        messages = builder.build_transcript(transcript)
        assert [message["role"] for message in messages] == ["system", "user", "user"]
        assert messages[-2]["content"] == "previous user message"
        assert messages[-1]["content"] == "new message"
        assert transcript.message_count == 3

        # Current message can be built standalone without history merge
        current = builder.build_current_message(
            "new message",
            runtime_context_blocks=[
                RuntimeContextBlock(source="test", content="fresh context"),
            ],
        )
        assert current["role"] == "user"
        assert "new message" in current["content"]
        assert "fresh context" in current["content"]
        assert current["_meta"]["runtime_context"]["sources"] == ["test"]

        # Media with history produces multimodal user content
        png = tmp_path / "img.png"
        png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)
        media_msgs = builder.build_messages(
            [{"role": "assistant", "content": "see this"}],
            "check image",
            media=[str(png)],
        )
        user_msg = media_msgs[-1]["content"]
        assert isinstance(user_msg, list)
        assert any(b.get("type") == "image_url" for b in user_msg)


class TestBootstrapAndPromptSymlinkContainment:
    def test_linked_memory_and_prompt_dirs_are_ignored(self, tmp_path):
        import os
        import shutil
        import subprocess

        from nanobot.utils.workspace_prompts import load_workspace_prompt_override

        workspace = _subdir(tmp_path, "workspace")
        outside = _subdir(tmp_path, "outside")
        (outside / "MEMORY.md").write_text("SECRET_MEMORY_LEAK", encoding="utf-8")
        (outside / "dream.md").write_text("SECRET_PROMPT_LEAK", encoding="utf-8")

        builder = _builder(workspace)
        shutil.rmtree(workspace / "memory")
        mem_link = workspace / "memory"
        prompts_link = workspace / "prompts"
        for link in (mem_link, prompts_link):
            if os.name == "nt":
                result = subprocess.run(
                    ["cmd", "/c", "mklink", "/J", str(link), str(outside)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                if result.returncode != 0:
                    pytest.skip(result.stderr or result.stdout)
            else:
                try:
                    link.symlink_to(outside, target_is_directory=True)
                except OSError as exc:
                    pytest.skip(f"symlink unavailable: {exc}")

        try:
            prompt = builder.build_system_prompt()
            assert "SECRET_MEMORY_LEAK" not in prompt
            override, _ = load_workspace_prompt_override(workspace / "prompts" / "dream.md")
            assert override is None
        finally:
            for link in (mem_link, prompts_link):
                if os.name == "nt":
                    link.rmdir()
                else:
                    link.unlink()

    def test_file_symlinks_in_bootstrap_memory_and_prompts_are_ignored(self, tmp_path):
        from nanobot.utils.workspace_prompts import load_workspace_prompt_override

        workspace = _subdir(tmp_path, "workspace")
        project = _subdir(tmp_path, "project")
        outside = _subdir(tmp_path, "outside")
        secret = outside / "secret.txt"
        secret.write_text("SECRET_HOST_CONTENT", encoding="utf-8")
        builder = _builder(workspace)
        (workspace / "prompts").mkdir()
        try:
            (project / "AGENTS.md").symlink_to(secret)
            (workspace / "SOUL.md").symlink_to(secret)
            (workspace / "USER.md").symlink_to(secret)
            (workspace / "memory" / "MEMORY.md").symlink_to(secret)
            (workspace / "prompts" / "dream.md").symlink_to(secret)
        except OSError as exc:
            pytest.skip(f"file symlink unavailable: {exc}")

        prompt = builder.build_system_prompt(workspace=project)
        assert "SECRET_HOST_CONTENT" not in prompt
        override, _ = load_workspace_prompt_override(workspace / "prompts" / "dream.md")
        assert override is None
