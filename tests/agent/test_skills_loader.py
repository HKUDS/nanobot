from __future__ import annotations

import json
from pathlib import Path

import pytest
from loguru import logger

from nanobot.agent import skills as agent_skills
from nanobot.agent.context import ContextBuilder
from nanobot.agent.skills import SkillsLoader
from nanobot.agent.tools.filesystem import ListDirTool, WriteFileTool
from nanobot.agent.tools.search import GrepTool
from nanobot.config import paths


def _write_skill(
    base: Path,
    name: str,
    *,
    metadata_json: dict | None = None,
    body: str = "# Skill\n",
) -> Path:
    """Create ``base / name / SKILL.md`` with optional nanobot metadata JSON."""
    skill_dir = base / name
    skill_dir.mkdir(parents=True)
    lines = ["---"]
    if metadata_json is not None:
        payload = json.dumps({"nanobot": metadata_json}, separators=(",", ":"))
        lines.append(f'metadata: {payload}')
    lines.extend(["---", "", body])
    path = skill_dir / "SKILL.md"
    path.write_text("\n".join(lines), encoding="utf-8")
    return path


def test_list_skills_empty_when_skills_dir_missing(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    builtin = tmp_path / "builtin"
    builtin.mkdir()
    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    assert loader.list_skills(filter_unavailable=False) == []


def test_list_skills_empty_when_skills_dir_exists_but_empty(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    (workspace / "skills").mkdir(parents=True)
    builtin = tmp_path / "builtin"
    builtin.mkdir()
    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    assert loader.list_skills(filter_unavailable=False) == []


def test_list_skills_workspace_entry_shape_and_source(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    skill_path = _write_skill(skills_root, "alpha", body="# Alpha")
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    entries = loader.list_skills(filter_unavailable=False)
    assert entries == [
        {"name": "alpha", "path": str(skill_path), "source": "workspace"},
    ]


def test_list_skills_skips_non_directories_and_missing_skill_md(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    (skills_root / "not_a_dir.txt").write_text("x", encoding="utf-8")
    (skills_root / "no_skill_md").mkdir()
    ok_path = _write_skill(skills_root, "ok", body="# Ok")
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    entries = loader.list_skills(filter_unavailable=False)
    names = {entry["name"] for entry in entries}
    assert names == {"ok"}
    assert entries[0]["path"] == str(ok_path)


def test_shared_skill_discovery_and_invocation(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    builtin = tmp_path / "builtin"
    shared = paths.get_shared_skills_dir()
    name = "weather"
    _write_skill(builtin, name, body="Bundled instructions")
    skill_file = shared / name / "SKILL.md"
    skill_file.parent.mkdir(parents=True)
    skill_file.write_text("---\nname: weather\ndescription: Shared forecast\n---\nShared instructions", encoding="utf-8")
    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)

    assert loader.list_skills() == [{"name": name, "path": str(skill_file), "source": "shared"}]
    summary = loader.build_skills_summary()
    assert str(shared) in summary and "Shared forecast" in summary
    block = loader.build_explicit_skill_runtime_context("Use $weather")
    assert block and "Shared instructions" in block.content

    _write_skill(workspace / "skills", name, body="Workspace instructions")
    block = loader.build_explicit_skill_runtime_context("Use $weather")
    assert block and "Workspace instructions" in block.content and "Shared instructions" not in block.content
    project = tmp_path / "checkout"
    project_file = project / ".agents" / "skills" / name / "SKILL.md"
    project_file.parent.mkdir(parents=True)
    project_file.write_text(skill_file.read_text(encoding="utf-8").replace("Shared", "Project"), encoding="utf-8")
    with loader.snapshot(project):
        block = loader.build_explicit_skill_runtime_context("Use $weather")
        assert block and "Project instructions" in block.content and str(project_file.parent) in block.content
        assert loader.list_skills() == [{"name": name, "path": str(project_file), "source": "project"}]

    # A broken project skill must not hide a usable lower-priority skill.
    project_file.write_text("---\nname: weather\nlast-reviewed: 2026-13-01\n---\nBroken instructions", encoding="utf-8")
    with loader.snapshot(project):
        block = loader.build_explicit_skill_runtime_context("Use $weather")
        assert block and "Workspace instructions" in block.content
    loader.disabled_skills.add(name)
    with loader.snapshot(project):
        assert loader.build_explicit_skill_runtime_context("Use $weather") is None


def test_redirected_shared_skills_warn_once_but_recheck_directory(tmp_path: Path, create_symlink) -> None:
    shared = paths.get_shared_skills_dir()
    shared.parent.mkdir(parents=True)
    target = tmp_path / "target"
    skill_file = target / "weather" / "SKILL.md"
    skill_file.parent.mkdir(parents=True)
    skill_file.write_text("---\nname: weather\ndescription: Forecast\n---\n", encoding="utf-8")
    create_symlink(shared, target, target_is_directory=True)

    warnings = []
    sink = logger.add(lambda msg: warnings.append(msg.record["message"]), level="WARNING")
    try:
        for _ in range(2):
            loader = SkillsLoader(tmp_path / "ws", builtin_skills_dir=tmp_path / "builtin")
            assert loader.list_skills() == []
    finally:
        logger.remove(sink)
    assert warnings.count(f"Ignoring redirected user skills directory: {shared}") == 1

    shared.unlink()
    target.rename(shared)
    assert [skill["name"] for skill in loader.list_skills()] == ["weather"]


def test_discovery_skips_reading_disabled_and_shadowed_shared_files(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "workspace"
    shared = paths.get_shared_skills_dir()
    ignored = {_write_skill(shared, name) for name in ("shadowed", "disabled")}
    _write_skill(workspace / "skills", "shadowed", body="Workspace wins")
    read_text = Path.read_text

    def checked_read(path: Path, *args, **kwargs) -> str:
        assert path not in ignored, f"unexpected read: {path}"
        return read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", checked_read)
    loader = SkillsLoader(workspace, builtin_skills_dir=tmp_path / "builtin", disabled_skills={"disabled"})
    assert [item["name"] for item in loader.list_skills()] == ["shadowed"]


def test_list_skills_workspace_shadows_builtin_same_name(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    ws_path = _write_skill(ws_skills, "dup", body="# Workspace wins")

    builtin = tmp_path / "builtin"
    _write_skill(builtin, "dup", body="# Builtin")

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    entries = loader.list_skills(filter_unavailable=False)
    assert len(entries) == 1
    assert entries[0]["source"] == "workspace"
    assert entries[0]["path"] == str(ws_path)


def test_list_skills_merges_workspace_and_builtin(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    ws_path = _write_skill(ws_skills, "ws_only", body="# W")
    builtin = tmp_path / "builtin"
    bi_path = _write_skill(builtin, "bi_only", body="# B")

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    entries = sorted(loader.list_skills(filter_unavailable=False), key=lambda item: item["name"])
    assert entries == [
        {"name": "bi_only", "path": str(bi_path), "source": "builtin"},
        {"name": "ws_only", "path": str(ws_path), "source": "workspace"},
    ]


def test_list_skills_builtin_omitted_when_dir_missing(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    ws_path = _write_skill(ws_skills, "solo", body="# S")
    missing_builtin = tmp_path / "no_such_builtin"

    loader = SkillsLoader(workspace, builtin_skills_dir=missing_builtin)
    entries = loader.list_skills(filter_unavailable=False)
    assert entries == [{"name": "solo", "path": str(ws_path), "source": "workspace"}]


def test_list_skills_filter_unavailable_excludes_unmet_bin_requirement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    _write_skill(
        skills_root,
        "needs_bin",
        metadata_json={"requires": {"bins": ["nanobot_test_fake_binary"]}},
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    def fake_which(cmd: str) -> str | None:
        if cmd == "nanobot_test_fake_binary":
            return None
        return "/usr/bin/true"

    monkeypatch.setattr("nanobot.agent.skills.shutil.which", fake_which)

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    assert loader.list_skills(filter_unavailable=True) == []


def test_list_skills_filter_unavailable_includes_when_bin_requirement_met(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    skill_path = _write_skill(
        skills_root,
        "has_bin",
        metadata_json={"requires": {"bins": ["nanobot_test_fake_binary"]}},
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    def fake_which(cmd: str) -> str | None:
        if cmd == "nanobot_test_fake_binary":
            return "/fake/nanobot_test_fake_binary"
        return None

    monkeypatch.setattr("nanobot.agent.skills.shutil.which", fake_which)

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    entries = loader.list_skills(filter_unavailable=True)
    assert entries == [
        {"name": "has_bin", "path": str(skill_path), "source": "workspace"},
    ]


def test_list_skills_filter_unavailable_false_keeps_unmet_requirements(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    skill_path = _write_skill(
        skills_root,
        "blocked",
        metadata_json={"requires": {"bins": ["nanobot_test_fake_binary"]}},
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    monkeypatch.setattr("nanobot.agent.skills.shutil.which", lambda _cmd: None)

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    entries = loader.list_skills(filter_unavailable=False)
    assert entries == [
        {"name": "blocked", "path": str(skill_path), "source": "workspace"},
    ]


def test_list_skills_filter_unavailable_excludes_unmet_env_requirement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    _write_skill(
        skills_root,
        "needs_env",
        metadata_json={"requires": {"env": ["NANOBOT_SKILLS_TEST_ENV_VAR"]}},
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    monkeypatch.delenv("NANOBOT_SKILLS_TEST_ENV_VAR", raising=False)

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    assert loader.list_skills(filter_unavailable=True) == []


def test_list_skills_openclaw_metadata_parsed_for_requirements(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    skill_dir = skills_root / "openclaw_skill"
    skill_dir.mkdir(parents=True)
    skill_path = skill_dir / "SKILL.md"
    oc_payload = json.dumps({"openclaw": {"requires": {"bins": ["nanobot_oc_bin"]}}}, separators=(",", ":"))
    skill_path.write_text(
        "\n".join(["---", f"metadata: {oc_payload}", "---", "", "# OC"]),
        encoding="utf-8",
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    monkeypatch.setattr("nanobot.agent.skills.shutil.which", lambda _cmd: None)

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    assert loader.list_skills(filter_unavailable=True) == []

    monkeypatch.setattr(
        "nanobot.agent.skills.shutil.which",
        lambda cmd: "/x" if cmd == "nanobot_oc_bin" else None,
    )
    entries = loader.list_skills(filter_unavailable=True)
    assert entries == [
        {"name": "openclaw_skill", "path": str(skill_path), "source": "workspace"},
    ]


def test_disabled_skills_excluded_from_list(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    _write_skill(ws_skills, "alpha", body="# Alpha")
    beta_path = _write_skill(ws_skills, "beta", body="# Beta")
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin, disabled_skills={"alpha"})
    entries = loader.list_skills(filter_unavailable=False)
    assert len(entries) == 1
    assert entries[0]["name"] == "beta"
    assert entries[0]["path"] == str(beta_path)
    assert loader.load_skill("alpha") is None


def test_disabled_skills_empty_set_no_effect(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    _write_skill(ws_skills, "alpha", body="# Alpha")
    _write_skill(ws_skills, "beta", body="# Beta")
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin, disabled_skills=set())
    entries = loader.list_skills(filter_unavailable=False)
    assert len(entries) == 2


def test_disabled_skills_excluded_from_build_skills_summary(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    _write_skill(ws_skills, "alpha", body="# Alpha")
    _write_skill(ws_skills, "beta", body="# Beta")
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin, disabled_skills={"alpha"})
    summary = loader.build_skills_summary()
    assert "alpha" not in summary
    assert "beta" in summary


def test_build_skills_summary_keeps_builtin_root_absolute_in_agent_workspace(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    workspace_skills = workspace / "skills"
    workspace_skills.mkdir(parents=True)
    workspace_path = _write_skill(workspace_skills, "alpha", body="# Alpha")
    builtin = tmp_path / "builtin"
    builtin_path = _write_skill(builtin, "beta", body="# Beta")

    summary = SkillsLoader(workspace, builtin_skills_dir=builtin).build_skills_summary()

    assert str(workspace_skills) not in summary
    assert f"### Built-in skills (`{builtin.resolve()}`)" in summary
    assert str(workspace_path) not in summary
    assert str(builtin_path) not in summary
    assert summary.count("(`skills`)") == 1
    assert "`alpha/SKILL.md`" in summary
    assert "`beta/SKILL.md`" in summary


async def test_builtin_summary_root_supports_restricted_reference_search(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    builtin = tmp_path / "builtin"
    _write_skill(builtin, "documentation", body="# Documentation")
    references = builtin / "documentation" / "references"
    references.mkdir()
    guide = references / "usage.md"
    guide.write_text("Choose a timezone", encoding="utf-8")
    summary = SkillsLoader(workspace, builtin_skills_dir=builtin).build_skills_summary()
    heading = next(line for line in summary.splitlines() if line.startswith("### Built-in skills"))
    reference_path = str(Path(heading.split("`")[1]) / "documentation" / "references")
    options = {
        "workspace": workspace,
        "allowed_dir": workspace,
        "restrict_to_workspace": True,
        "extra_read_allowed_dirs": [builtin],
    }

    listing = await ListDirTool(**options).execute(path=reference_path)
    matches = await GrepTool(**options).execute(
        pattern="timezone", path=reference_path, glob="*.md", output_mode="files_with_matches",
    )

    assert "usage.md" in listing
    assert "usage.md" in matches
    rejected = await WriteFileTool(**options).execute(path=str(guide), content="replace")
    assert rejected.is_error
    assert guide.read_text(encoding="utf-8") == "Choose a timezone"


def test_build_skills_summary_keeps_absolute_roots_for_selected_project(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    workspace_skills = workspace / "skills"
    workspace_skills.mkdir(parents=True)
    _write_skill(workspace_skills, "alpha", body="# Alpha")
    builtin = tmp_path / "builtin"
    _write_skill(builtin, "beta", body="# Beta")
    project = tmp_path / "project"
    project.mkdir()

    summary = SkillsLoader(workspace, builtin_skills_dir=builtin).build_skills_summary(workspace=project)

    assert summary.count(str(workspace_skills.resolve())) == 1
    assert summary.count(str(builtin.resolve())) == 1
    assert str(project.resolve()) not in summary


def test_disabled_skills_excluded_from_get_always_skills(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    _write_skill(ws_skills, "alpha", metadata_json={"always": True}, body="# Alpha")
    _write_skill(ws_skills, "beta", metadata_json={"always": True}, body="# Beta")
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin, disabled_skills={"alpha"})
    always = loader.get_always_skills()
    assert "alpha" not in always
    assert "beta" in always


def test_explicit_skill_references_resolve_available_enabled_names_in_order(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    _write_skill(skills_root, "alpha", body="# Alpha")
    _write_skill(skills_root, "beta", body="# Beta")
    _write_skill(
        skills_root,
        "blocked",
        metadata_json={"requires": {"env": ["MISSING_SKILL_TEST_ENV"]}},
        body="# Blocked",
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()
    monkeypatch.delenv("MISSING_SKILL_TEST_ENV", raising=False)
    loader = SkillsLoader(
        workspace,
        builtin_skills_dir=builtin,
        disabled_skills={"beta"},
    )

    invoked = loader.get_explicitly_invoked_skills(
        "Use $alpha, then $unknown, $alpha again, $beta, and $blocked."
    )

    assert invoked == ["alpha"]


def test_multiple_explicit_skills_share_one_ordered_runtime_context(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    skills_root = workspace / "skills"
    skills_root.mkdir(parents=True)
    _write_skill(skills_root, "alpha", body="Alpha instructions")
    _write_skill(skills_root, "beta", body="Beta instructions")
    _write_skill(
        skills_root,
        "always",
        metadata_json={"always": True},
        body="Always instructions",
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()
    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)

    context = loader.build_explicit_skill_runtime_context(
        "Use $beta, then $alpha, $beta again, and $always."
    )

    assert context is not None
    assert context.source == "explicit_skills"
    assert context.content.count("### Skill: beta") == 1
    assert context.content.count("### Skill: alpha") == 1
    assert context.content.index("### Skill: beta") < context.content.index(
        "### Skill: alpha"
    )
    assert "### Skill: always" not in context.content


def test_plain_message_skips_explicit_skill_discovery(tmp_path: Path, monkeypatch) -> None:
    loader = SkillsLoader(tmp_path)

    def unexpected_discovery():
        pytest.fail("ordinary chat must not scan skills for explicit references")

    monkeypatch.setattr(loader, "_discover_skills", unexpected_discovery)
    assert loader.build_explicit_skill_runtime_context("Explain this project") is None


@pytest.mark.parametrize("explicit", [False, True])
def test_prompt_reads_skills_once_and_refreshes_on_next_build(
    tmp_path: Path, monkeypatch, explicit: bool,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    builtin = tmp_path / "builtin"
    builtin.mkdir()
    skills = workspace / "skills"
    alpha = _write_skill(skills, "alpha", metadata_json={"always": True}, body="First instructions")
    beta = _write_skill(skills, "beta", metadata_json={"requires": {"bins": ["prompt-test-cli"]}})
    builder = ContextBuilder(workspace)
    builder.skills = SkillsLoader(workspace, builtin_skills_dir=builtin)
    documents = {alpha, beta}
    reads: list[Path] = []
    parses: list[str] = []
    original_read = Path.read_text
    original_parse = agent_skills.parse_skill_metadata
    original_discover = builder.skills._discover_skills
    discoveries = 0
    command_available = False
    checks: list[str] = []

    def discover():
        nonlocal discoveries
        discoveries += 1
        return original_discover()

    def read(path, *args, **kwargs):
        if path in documents:
            reads.append(path)
        return original_read(path, *args, **kwargs)

    def parse(content):
        parses.append(content)
        return original_parse(content)

    def which(command):
        checks.append(command)
        return "installed-command" if command_available else None

    def build_prompt():
        if explicit:
            messages = builder.build_messages(history=[], current_message="Use $alpha and $beta")
            return "\n".join(message["content"] for message in messages)
        return builder.build_system_prompt()

    monkeypatch.setattr(builder.skills, "_discover_skills", discover)
    monkeypatch.setattr(Path, "read_text", read)
    monkeypatch.setattr(agent_skills, "parse_skill_metadata", parse)
    monkeypatch.setattr("nanobot.agent.skills.shutil.which", which)
    first = build_prompt()
    assert "First instructions" in first
    assert "**beta**" not in first
    assert discoveries == 1
    assert all(reads.count(path) == 1 for path in documents)
    assert len(parses) == len(documents)
    assert checks == ["prompt-test-cli"]

    alpha.write_text(original_read(alpha).replace("First instructions", "Updated instructions"), encoding="utf-8")
    beta.write_text(original_read(beta).replace("---\n", "---\ndescription: Updated description\n", 1), encoding="utf-8")
    command_available = True
    documents.add(_write_skill(skills, "gamma", body="New skill"))
    reads.clear()
    parses.clear()
    checks.clear()
    second = build_prompt()
    assert "Updated instructions" in second and "First instructions" not in second
    assert "Updated description" in second
    assert "**beta**" in second
    assert "**gamma**" in second
    assert discoveries == 2
    assert all(reads.count(path) == 1 for path in documents)
    assert len(parses) == len(documents)
    assert checks == ["prompt-test-cli"]


def test_build_skills_summary_folded_description(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    skill_dir = ws_skills / "pdf"
    skill_dir.mkdir(parents=True)
    skill_path = skill_dir / "SKILL.md"
    skill_path.write_text(
        "---\n"
        "name: pdf\n"
        "description: >\n"
        "  Use this skill when visual quality and design identity matter for a PDF.\n"
        "  CREATE (generate from scratch): \"make a PDF\".\n"
        "---\n\n# PDF Skill\n",
        encoding="utf-8",
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    summary = loader.build_skills_summary()
    assert "pdf" in summary
    assert "visual quality" in summary


def test_build_skills_summary_literal_description(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    skill_dir = ws_skills / "multi"
    skill_dir.mkdir(parents=True)
    skill_path = skill_dir / "SKILL.md"
    skill_path.write_text(
        "---\n"
        "name: multi\n"
        "description: |\n"
        "  Line one of description.\n"
        "  Line two of description.\n"
        "---\n\n# Multi\n",
        encoding="utf-8",
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    meta = loader.get_skill_metadata("multi")
    assert meta is not None
    desc = meta.get("description")
    assert isinstance(desc, str)
    assert "Line one" in desc
    assert "Line two" in desc


def test_get_skill_metadata_handles_yaml_types(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    skill_dir = ws_skills / "typed"
    skill_dir.mkdir(parents=True)
    payload = json.dumps({"nanobot": {"requires": {"bins": ["gh"]}, "always": True}}, separators=(",", ":"))
    skill_path = skill_dir / "SKILL.md"
    skill_path.write_text(
        "---\n"
        "name: typed\n"
        f"metadata: {payload}\n"
        "always: true\n"
        "---\n\n# Typed\n",
        encoding="utf-8",
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()

    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)
    meta = loader.get_skill_metadata("typed")
    assert meta is not None
    assert meta.get("always") is True
    assert isinstance(meta.get("metadata"), dict)


def test_check_requirements_tolerates_null_requires_and_lists(tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    ws_skills = workspace / "skills"
    ws_skills.mkdir(parents=True)
    _write_skill(
        ws_skills,
        "null-requires",
        metadata_json={"always": True, "requires": None},
        body="# Null requires",
    )
    _write_skill(
        ws_skills,
        "null-bins",
        metadata_json={"always": True, "requires": {"bins": None, "env": None}},
        body="# Null bins",
    )
    _write_skill(
        ws_skills,
        "null-elems",
        metadata_json={"always": True, "requires": {"bins": [None, ""], "env": [None]}},
        body="# Null elems",
    )
    builtin = tmp_path / "builtin"
    builtin.mkdir()
    loader = SkillsLoader(workspace, builtin_skills_dir=builtin)

    assert loader._check_requirements(loader._get_skill_meta("null-requires")) is True
    assert loader._check_requirements(loader._get_skill_meta("null-bins")) is True
    assert loader._check_requirements(loader._get_skill_meta("null-elems")) is True
    always = loader.get_always_skills()
    assert set(always) >= {"null-requires", "null-bins", "null-elems"}
    listed = {e["name"] for e in loader.list_skills(filter_unavailable=True)}
    assert {"null-requires", "null-bins", "null-elems"} <= listed
    assert loader.get_skill_requirements("null-requires") == {
        "bins": [],
        "env": [],
        "missing_bins": [],
        "missing_env": [],
    }


def test_context_skills_observe_resolved_alias_and_share_discovery(tmp_path, monkeypatch):
    from nanobot.context_sources import capture_sources

    path = _write_skill(tmp_path / "skills", "canonical", metadata_json={}, body="# Instructions")
    loader = SkillsLoader(tmp_path, builtin_skills_dir=tmp_path / "builtin")
    monkeypatch.setattr(loader, "_skill_aliases", lambda: {"legacy": "canonical"})
    discover = loader._discover_skills
    discoveries = []

    def counted_discovery():
        discoveries.append(True)
        return discover()

    monkeypatch.setattr(loader, "_discover_skills", counted_discovery)
    with capture_sources() as sources:
        content = loader.load_skills_for_context(["legacy", "canonical"])
    assert content.count("# Instructions") == 2
    assert [source.path for source in sources.sources] == [path, path]
    assert all(source.content == "# Instructions" for source in sources.sources)
    assert len(discoveries) == 1
