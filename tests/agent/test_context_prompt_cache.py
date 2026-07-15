from __future__ import annotations

import datetime as datetime_module
from datetime import datetime as real_datetime
from importlib.resources import files as pkg_files
from pathlib import Path

from nanobot.agent.context import ContextBuilder
from nanobot.channels.registry import make_reply_format_resolver
from nanobot.runtime_context import RuntimeContextBlock


class _FakeDatetime(real_datetime):
    current = real_datetime(2026, 2, 24, 13, 59)

    @classmethod
    def now(cls, tz=None):  # type: ignore[override]
        return cls.current


def _make_workspace(tmp_path: Path, name: str = "workspace") -> Path:
    workspace = tmp_path / name
    workspace.mkdir(parents=True)
    return workspace


def test_system_prompt_stability_cache_prefix_and_bootstrap(tmp_path, monkeypatch) -> None:
    # 1. Bootstrap files are backed by templates
    template_dir = pkg_files("nanobot") / "templates"
    for filename in ContextBuilder.BOOTSTRAP_FILES:
        assert (template_dir / filename).is_file(), f"missing bootstrap template: {filename}"

    # 2. System prompt stays stable when clock changes
    with monkeypatch.context() as mp:
        mp.setattr(datetime_module, "datetime", _FakeDatetime)
        builder = ContextBuilder(_make_workspace(tmp_path, "clock"))
        _FakeDatetime.current = real_datetime(2026, 2, 24, 13, 59)
        prompt1 = builder.build_system_prompt()
        _FakeDatetime.current = real_datetime(2026, 2, 24, 14, 0)
        prompt2 = builder.build_system_prompt()
        assert prompt1 == prompt2

    # 3. Selected project path follows shared cache prefix
    agent_home = _make_workspace(tmp_path, "agent-home")
    project_a = _make_workspace(tmp_path, "project-a")
    project_b = _make_workspace(tmp_path, "project-b")
    builder = ContextBuilder(agent_home)

    prompt_a = builder.build_system_prompt(workspace=project_a)
    prompt_b = builder.build_system_prompt(workspace=project_b)
    marker = "# Current Project"
    prefix_a = prompt_a[: prompt_a.index(marker)]
    prefix_b = prompt_b[: prompt_b.index(marker)]

    assert prefix_a == prefix_b
    assert "# Tool Usage Notes" in prefix_a
    assert str(project_a.resolve()) not in prefix_a
    assert str(project_b.resolve()) not in prefix_b
    assert prompt_a == builder.build_system_prompt(workspace=project_a)

    # 4. Provider runtime context appended after user content
    messages = ContextBuilder(_make_workspace(tmp_path, "provider_ctx")).build_messages(
        history=[],
        current_message="hello world",
        channel="cli",
        runtime_context_blocks=[
            RuntimeContextBlock(source="test", content="provider context"),
        ],
    )
    content = messages[-1]["content"]
    assert content.find("hello world") < content.find("provider context"), (
        "user content must precede provider context"
    )


def test_workspace_templates_execution_rules_and_memory_injection(tmp_path, monkeypatch) -> None:
    from nanobot.utils.helpers import sync_workspace_templates

    # 1. Fresh synced workspace includes execution rules and omits default scaffolding & template MEMORY.md
    fresh = _make_workspace(tmp_path, "fresh")
    sync_workspace_templates(fresh, silent=True)
    prompt = ContextBuilder(fresh).build_system_prompt()

    assert "clear user request" in prompt
    assert "execution and verification" in prompt
    assert "Ask for confirmation when an irreversible action requires it" in prompt
    assert "## AGENTS.md" not in prompt
    assert "## USER.md" not in prompt
    assert "8281248569" not in prompt
    assert "(your name)" not in prompt
    assert "# Long-term Memory" not in prompt
    assert "This file is automatically updated by nanobot" not in prompt

    # 2. Execution rules override legacy SOUL.md without mutating the file
    legacy_ws = _make_workspace(tmp_path, "legacy_soul")
    legacy_soul = (
        pkg_files("nanobot") / "templates" / "legacy" / "SOUL.md"
    ).read_text(encoding="utf-8")
    legacy_rule = "For multi-step tasks, outline the plan first and wait for user confirmation."
    soul_path = legacy_ws / "SOUL.md"
    soul_path.write_text(legacy_soul, encoding="utf-8")

    prompt = ContextBuilder(legacy_ws).build_system_prompt()
    assert legacy_rule not in prompt
    assert "Treat a clear user request as authorization" in prompt
    assert soul_path.read_text(encoding="utf-8") == legacy_soul

    # 3. Customized MEMORY.md is injected exactly once via a single read_memory call
    custom_ws = _make_workspace(tmp_path, "custom_mem")
    sync_workspace_templates(custom_ws, silent=True)
    (custom_ws / "memory" / "MEMORY.md").write_text(
        "# Long-term Memory\n\nUser prefers dark mode.\n", encoding="utf-8"
    )
    builder = ContextBuilder(custom_ws)
    read_memory = builder.memory.read_memory
    calls = 0

    def tracked_read_memory() -> str:
        nonlocal calls
        calls += 1
        return read_memory()

    with monkeypatch.context() as mp:
        mp.setattr(builder.memory, "read_memory", tracked_read_memory)
        prompt = builder.build_system_prompt()

    assert prompt.count("# Long-term Memory") == 1
    assert "User prefers dark mode" in prompt
    assert calls == 1


def test_scheduling_channel_format_and_memory_skill_contracts(tmp_path) -> None:
    from nanobot.utils.helpers import sync_workspace_templates

    # 1. Scheduling contract reaches both fresh and legacy workspaces
    legacy_rule = (
        "When the user asks for a recurring/periodic task, update HEARTBEAT.md "
        "instead of creating a one-time cron reminder."
    )
    for legacy_workspace in (False, True):
        workspace = _make_workspace(tmp_path, f"sched_{legacy_workspace}")
        agents_path = workspace / "AGENTS.md"
        if legacy_workspace:
            agents_path.write_text(
                f"# Workspace rules\nReply in Chinese.\n{legacy_rule}\n", encoding="utf-8"
            )
        sync_workspace_templates(workspace, silent=True)
        original = agents_path.read_bytes()
        builder = ContextBuilder(workspace)
        messages = builder.build_messages(history=[], current_message="每天早上8点提醒我喝水")
        system = messages[0]["content"]

        assert "Use `cron` for a specified time or interval, even if it repeats" in system
        assert "Use `HEARTBEAT.md` only for flexible checks" in system
        if legacy_workspace:
            assert "Reply in Chinese." in system
            assert system.index(legacy_rule) < system.index("## Scheduling")
            assert "Do not substitute heartbeat for an explicit schedule" in system
        else:
            assert "## AGENTS.md" not in system
        assert "每天早上8点提醒我喝水" in messages[-1]["content"]
        assert builder.build_messages(history=[], current_message="Check issues when convenient")[0] == messages[0]
        assert agents_path.read_bytes() == original

    # 2. Channel reply format follows delivery medium regardless of include_memory
    for include_memory in (True, False):
        builder = ContextBuilder(
            _make_workspace(tmp_path, f"fmt_{include_memory}"),
            reply_format_for=make_reply_format_resolver(),
        )

        def system_for(channel: str | None) -> str:
            return builder.build_system_prompt(channel=channel, include_memory=include_memory)

        generic = system_for(None)
        assert system_for("feishu") == generic
        assert system_for("sms") == system_for("whatsapp")
        assert "plain text only" in system_for("sms")
        formula = r"use LaTeX with `\(...\)` for inline math and `\[...\]` for display math"
        websocket = system_for("websocket")
        assert websocket.index("## Workspace") < websocket.index(formula) < websocket.index("## External Content")
        assert formula not in generic

    # 3. Memory skill is discoverable and lazy only when enabled
    for disabled in (False, True):
        builder = ContextBuilder(
            _make_workspace(tmp_path, f"skill_{disabled}"),
            disabled_skills=["memory"] if disabled else None,
        )
        system, user = builder.build_messages(history=[], current_message="$memory Find the decision")
        assert "memory/wiki/index.md" in system["content"]
        assert ("**memory**" in system["content"]) is not disabled
        assert "Search Past Events" not in system["content"]
        assert ("Search Past Events" in user["content"]) is not disabled


def test_local_trigger_skill_is_discoverable_on_demand(tmp_path: Path) -> None:
    builder = ContextBuilder(_make_workspace(tmp_path, "local_trigger"))
    system, user = builder.build_messages(history=[], current_message="$local-trigger Connect my watcher")
    assert "**local-trigger**" in system["content"]
    assert "Create the Handoff" not in system["content"]
    assert "Create the Handoff" in user["content"]
