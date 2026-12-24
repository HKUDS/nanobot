from __future__ import annotations

import importlib
import json
import os
import shutil
import sys
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from nanobot.agent import skill_sources as agent_skills
from nanobot.agent.context import ContextBuilder, TranscriptInput
from nanobot.agent.skills import BUILTIN_SKILLS_DIR, SkillsLoader
from nanobot.agent.tools.filesystem import ListDirTool, WriteFileTool
from nanobot.agent.tools.search import GrepTool
from nanobot.config import paths
from nanobot.context_sources import capture_sources


def _write_skill(
    base: Path,
    name: str,
    *,
    metadata_json: dict | None = None,
    body: str = "# Skill\n",
) -> Path:
    skill_dir = base / name
    skill_dir.mkdir(parents=True)
    lines = ["---"]
    if metadata_json is not None:
        payload = json.dumps({"nanobot": metadata_json}, separators=(",", ":"))
        lines.append(f"metadata: {payload}")
    lines.extend(["---", "", body])
    path = skill_dir / "SKILL.md"
    path.write_text("\n".join(lines), encoding="utf-8")
    return path


def _make_dirs(root: Path, *, create_ws_skills: bool = True, create_builtin: bool = True) -> tuple[Path, Path]:
    workspace = root / "ws"
    if create_ws_skills:
        (workspace / "skills").mkdir(parents=True)
    else:
        workspace.mkdir(parents=True)
    builtin = root / "builtin"
    if create_builtin:
        builtin.mkdir(parents=True)
    return workspace, builtin


def test_list_skills_discovery_filtering_and_source_precedence(tmp_path: Path) -> None:
    ws_missing, bi_missing = _make_dirs(tmp_path / "missing_dir", create_ws_skills=False)
    assert SkillsLoader(ws_missing, builtin_skills_dir=bi_missing).list_skills(filter_unavailable=False) == []

    ws_empty, bi_empty = _make_dirs(tmp_path / "empty_dir")
    assert SkillsLoader(ws_empty, builtin_skills_dir=bi_empty).list_skills(filter_unavailable=False) == []

    ws_shape, bi_shape = _make_dirs(tmp_path / "shape")
    alpha_path = _write_skill(ws_shape / "skills", "alpha", body="# Alpha")
    assert SkillsLoader(ws_shape, builtin_skills_dir=bi_shape).list_skills(filter_unavailable=False) == [
        {"name": "alpha", "path": str(alpha_path), "source": "workspace"},
    ]

    ws_skip, bi_skip = _make_dirs(tmp_path / "skip")
    (ws_skip / "skills" / "not_a_dir.txt").write_text("x", encoding="utf-8")
    (ws_skip / "skills" / "no_skill_md").mkdir()
    ok_path = _write_skill(ws_skip / "skills", "ok", body="# Ok")
    entries = SkillsLoader(ws_skip, builtin_skills_dir=bi_skip).list_skills(filter_unavailable=False)
    assert {entry["name"] for entry in entries} == {"ok"}
    assert entries[0]["path"] == str(ok_path)

    ws_shadow, bi_shadow = _make_dirs(tmp_path / "shadow")
    ws_dup = _write_skill(ws_shadow / "skills", "dup", body="# Workspace wins")
    _write_skill(bi_shadow, "dup", body="# Builtin")
    shadow_entries = SkillsLoader(ws_shadow, builtin_skills_dir=bi_shadow).list_skills(filter_unavailable=False)
    assert len(shadow_entries) == 1
    assert shadow_entries[0]["source"] == "workspace"
    assert shadow_entries[0]["path"] == str(ws_dup)

    ws_merge, bi_merge = _make_dirs(tmp_path / "merge")
    ws_only = _write_skill(ws_merge / "skills", "ws_only", body="# W")
    bi_only = _write_skill(bi_merge, "bi_only", body="# B")
    merged = sorted(
        SkillsLoader(ws_merge, builtin_skills_dir=bi_merge).list_skills(filter_unavailable=False),
        key=lambda item: item["name"],
    )
    assert merged == [
        {"name": "bi_only", "path": str(bi_only), "source": "builtin"},
        {"name": "ws_only", "path": str(ws_only), "source": "workspace"},
    ]

    ws_nobi, missing_builtin = _make_dirs(tmp_path / "no_builtin", create_builtin=False)
    solo_path = _write_skill(ws_nobi / "skills", "solo", body="# S")
    assert SkillsLoader(ws_nobi, builtin_skills_dir=missing_builtin).list_skills(filter_unavailable=False) == [
        {"name": "solo", "path": str(solo_path), "source": "workspace"},
    ]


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

    project_file.write_text("---\nname: weather\nlast-reviewed: 2026-13-01\n---\nBroken instructions", encoding="utf-8")
    with loader.snapshot(project):
        block = loader.build_explicit_skill_runtime_context("Use $weather")
        assert block and "Workspace instructions" in block.content
    loader.disabled_skills.add(name)
    with loader.snapshot(project):
        assert loader.build_explicit_skill_runtime_context("Use $weather") is None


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


def test_list_skills_filters_bin_env_and_openclaw_requirements(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws_bin, bi_bin = _make_dirs(tmp_path / "bins")
    bin_path = _write_skill(
        ws_bin / "skills",
        "needs_bin",
        metadata_json={"requires": {"bins": ["nanobot_test_fake_binary"]}},
    )
    loader_bin = SkillsLoader(ws_bin, builtin_skills_dir=bi_bin)
    with monkeypatch.context() as mp:
        mp.setattr(
            shutil, "which",
            lambda cmd: None if cmd == "nanobot_test_fake_binary" else "/usr/bin/true",
        )
        assert loader_bin.list_skills(filter_unavailable=True) == []
        assert loader_bin.list_skills(filter_unavailable=False) == [
            {"name": "needs_bin", "path": str(bin_path), "source": "workspace"},
        ]
    with monkeypatch.context() as mp:
        mp.setattr(
            shutil, "which",
            lambda cmd: "/fake/nanobot_test_fake_binary" if cmd == "nanobot_test_fake_binary" else None,
        )
        assert loader_bin.list_skills(filter_unavailable=True) == [
            {"name": "needs_bin", "path": str(bin_path), "source": "workspace"},
        ]

    ws_env, bi_env = _make_dirs(tmp_path / "env")
    _write_skill(
        ws_env / "skills",
        "needs_env",
        metadata_json={"requires": {"env": ["NANOBOT_SKILLS_TEST_ENV_VAR"]}},
    )
    with monkeypatch.context() as mp:
        mp.delenv("NANOBOT_SKILLS_TEST_ENV_VAR", raising=False)
        assert SkillsLoader(ws_env, builtin_skills_dir=bi_env).list_skills(filter_unavailable=True) == []

    ws_oc, bi_oc = _make_dirs(tmp_path / "openclaw")
    oc_dir = ws_oc / "skills" / "openclaw_skill"
    oc_dir.mkdir(parents=True)
    oc_path = oc_dir / "SKILL.md"
    oc_payload = json.dumps({"openclaw": {"requires": {"bins": ["nanobot_oc_bin"]}}}, separators=(",", ":"))
    oc_path.write_text("\n".join(["---", f"metadata: {oc_payload}", "---", "", "# OC"]), encoding="utf-8")
    loader_oc = SkillsLoader(ws_oc, builtin_skills_dir=bi_oc)
    with monkeypatch.context() as mp:
        mp.setattr(shutil, "which", lambda _cmd: None)
        assert loader_oc.list_skills(filter_unavailable=True) == []
        mp.setattr(
            shutil, "which",
            lambda cmd: "/x" if cmd == "nanobot_oc_bin" else None,
        )
        assert loader_oc.list_skills(filter_unavailable=True) == [
            {"name": "openclaw_skill", "path": str(oc_path), "source": "workspace"},
        ]


def test_disabled_skills_filtering_across_list_load_summary_and_always(tmp_path: Path) -> None:
    ws, bi = _make_dirs(tmp_path / "disabled")
    _write_skill(ws / "skills", "alpha", body="# Alpha")
    beta_path = _write_skill(ws / "skills", "beta", body="# Beta")

    loader_all = SkillsLoader(ws, builtin_skills_dir=bi, disabled_skills=set())
    assert len(loader_all.list_skills(filter_unavailable=False)) == 2

    loader = SkillsLoader(ws, builtin_skills_dir=bi, disabled_skills={"alpha"})
    entries = loader.list_skills(filter_unavailable=False)
    assert len(entries) == 1
    assert entries[0]["name"] == "beta"
    assert entries[0]["path"] == str(beta_path)
    assert loader.load_skill("alpha") is None
    summary = loader.build_skills_summary()
    assert "alpha" not in summary
    assert "beta" in summary

    ws_always, bi_always = _make_dirs(tmp_path / "always")
    _write_skill(ws_always / "skills", "alpha", metadata_json={"always": True}, body="# Alpha")
    _write_skill(ws_always / "skills", "beta", metadata_json={"always": True}, body="# Beta")
    always = SkillsLoader(ws_always, builtin_skills_dir=bi_always, disabled_skills={"alpha"}).get_always_skills()
    assert "alpha" not in always
    assert "beta" in always


def test_build_skills_summary_roots_for_workspace_and_selected_project(tmp_path: Path) -> None:
    ws, bi = _make_dirs(tmp_path / "roots")
    ws_skills = ws / "skills"
    ws_path = _write_skill(ws_skills, "alpha", body="# Alpha")
    bi_path = _write_skill(bi, "beta", body="# Beta")
    loader = SkillsLoader(ws, builtin_skills_dir=bi)

    summary = loader.build_skills_summary()
    assert str(ws_skills) not in summary
    assert f"### Built-in skills (`{bi.resolve()}`)" in summary
    assert str(ws_path) not in summary
    assert str(bi_path) not in summary
    assert summary.count("(`skills`)") == 1
    assert "`alpha/SKILL.md`" in summary
    assert "`beta/SKILL.md`" in summary

    project = tmp_path / "project"
    project.mkdir()
    project_summary = loader.build_skills_summary(workspace=project)
    assert project_summary.count(str(ws_skills.resolve())) == 1
    assert project_summary.count(str(bi.resolve())) == 1
    assert str(project.resolve()) not in project_summary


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


def test_explicit_skill_invocation_ordering_and_fast_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws_res, bi_res = _make_dirs(tmp_path / "resolve")
    _write_skill(ws_res / "skills", "alpha", body="# Alpha")
    _write_skill(ws_res / "skills", "beta", body="# Beta")
    _write_skill(
        ws_res / "skills",
        "blocked",
        metadata_json={"requires": {"env": ["MISSING_SKILL_TEST_ENV"]}},
        body="# Blocked",
    )
    with monkeypatch.context() as mp:
        mp.delenv("MISSING_SKILL_TEST_ENV", raising=False)
        loader_res = SkillsLoader(ws_res, builtin_skills_dir=bi_res, disabled_skills={"beta"})
        assert loader_res.get_explicitly_invoked_skills(
            "Use $alpha, then $unknown, $alpha again, $beta, and $blocked."
        ) == ["alpha"]

    ws_ctx, bi_ctx = _make_dirs(tmp_path / "context")
    _write_skill(ws_ctx / "skills", "alpha", body="Alpha instructions")
    _write_skill(ws_ctx / "skills", "beta", body="Beta instructions")
    _write_skill(ws_ctx / "skills", "always", metadata_json={"always": True}, body="Always instructions")
    context = SkillsLoader(ws_ctx, builtin_skills_dir=bi_ctx).build_explicit_skill_runtime_context(
        "Use $beta, then $alpha, $beta again, and $always."
    )
    assert context is not None
    assert context.source == "explicit_skills"
    assert context.content.count("### Skill: beta") == 1
    assert context.content.count("### Skill: alpha") == 1
    assert context.content.index("### Skill: beta") < context.content.index("### Skill: alpha")
    assert "### Skill: always" not in context.content

    loader_plain = SkillsLoader(tmp_path / "plain")
    with monkeypatch.context() as mp:
        mp.setattr(
            loader_plain,
            "_discover_skills",
            lambda: pytest.fail("ordinary chat must not scan skills for explicit references"),
        )
        assert loader_plain.build_explicit_skill_runtime_context("Explain this project") is None


def test_prompt_and_context_skill_reads_cache_refresh_and_aliases(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    for explicit in (False, True):
        case_dir = tmp_path / f"prompt_explicit_{explicit}"
        workspace = case_dir / "workspace"
        workspace.mkdir(parents=True)
        builtin = case_dir / "builtin"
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
                messages = builder.build_transcript(
                    TranscriptInput(history=[], current_message="Use $alpha and $beta")
                )
                return "\n".join(message["content"] for message in messages)
            return builder.build_system_prompt()

        with monkeypatch.context() as mp:
            mp.setattr(builder.skills, "_discover_skills", discover)
            mp.setattr(Path, "read_text", read)
            mp.setattr(agent_skills, "parse_skill_metadata", parse)
            mp.setattr(shutil, "which", which)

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

    alias_dir = tmp_path / "aliases"
    canonical_path = _write_skill(alias_dir / "skills", "canonical", metadata_json={}, body="# Instructions")
    loader = SkillsLoader(alias_dir, builtin_skills_dir=alias_dir / "builtin")
    discover_orig = loader._discover_skills
    alias_discoveries: list[bool] = []

    def counted_discovery():
        alias_discoveries.append(True)
        return discover_orig()

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_skill_aliases", lambda: {"legacy": "canonical"})
        mp.setattr(loader, "_discover_skills", counted_discovery)
        with capture_sources() as sources:
            content = loader.load_skills_for_context(["legacy", "canonical"])
    assert content.count("# Instructions") == 2
    assert [source.path for source in sources.sources] == [canonical_path, canonical_path]
    assert all(source.content == "# Instructions" for source in sources.sources)
    assert len(alias_discoveries) == 1


def test_skill_metadata_yaml_descriptions_types_and_null_requirements(tmp_path: Path) -> None:
    ws, bi = _make_dirs(tmp_path / "yaml_meta")
    ws_skills = ws / "skills"

    pdf_dir = ws_skills / "pdf"
    pdf_dir.mkdir(parents=True)
    (pdf_dir / "SKILL.md").write_text(
        "---\n"
        "name: pdf\n"
        "description: >\n"
        "  Use this skill when visual quality and design identity matter for a PDF.\n"
        "  CREATE (generate from scratch): \"make a PDF\".\n"
        "---\n\n# PDF Skill\n",
        encoding="utf-8",
    )

    multi_dir = ws_skills / "multi"
    multi_dir.mkdir(parents=True)
    (multi_dir / "SKILL.md").write_text(
        "---\n"
        "name: multi\n"
        "description: |\n"
        "  Line one of description.\n"
        "  Line two of description.\n"
        "---\n\n# Multi\n",
        encoding="utf-8",
    )

    typed_dir = ws_skills / "typed"
    typed_dir.mkdir(parents=True)
    payload = json.dumps({"nanobot": {"requires": {"bins": ["gh"]}, "always": True}}, separators=(",", ":"))
    (typed_dir / "SKILL.md").write_text(
        "---\n"
        "name: typed\n"
        f"metadata: {payload}\n"
        "always: true\n"
        "---\n\n# Typed\n",
        encoding="utf-8",
    )

    _write_skill(ws_skills, "null-requires", metadata_json={"always": True, "requires": None}, body="# Null requires")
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

    loader = SkillsLoader(ws, builtin_skills_dir=bi)

    summary = loader.build_skills_summary()
    assert "pdf" in summary
    assert "visual quality" in summary

    multi_meta = loader.get_skill_metadata("multi")
    assert multi_meta is not None
    desc = multi_meta.get("description")
    assert isinstance(desc, str)
    assert "Line one" in desc
    assert "Line two" in desc

    typed_meta = loader.get_skill_metadata("typed")
    assert typed_meta is not None
    assert typed_meta.get("always") is True
    assert isinstance(typed_meta.get("metadata"), dict)

    for skill_name in ("null-requires", "null-bins", "null-elems"):
        assert loader._check_requirements(loader._get_skill_meta(skill_name)) is True, skill_name
    assert set(loader.get_always_skills()) >= {"null-requires", "null-bins", "null-elems"}
    listed = {e["name"] for e in loader.list_skills(filter_unavailable=True)}
    assert {"null-requires", "null-bins", "null-elems"} <= listed
    assert loader.get_skill_requirements("null-requires") == {
        "bins": [],
        "env": [],
        "missing_bins": [],
        "missing_env": [],
    }


def test_cross_turn_cache_reuses_which_and_frontmatter_and_invalidates_on_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace, builtin = _make_dirs(tmp_path / "cached")
    shared = paths.get_shared_skills_dir()
    skills = workspace / "skills"
    alpha = _write_skill(skills, "alpha", metadata_json={"always": True}, body="Alpha v1")
    beta = _write_skill(skills, "beta", metadata_json={"requires": {"bins": ["cached-cli"]}}, body="Beta v1")
    shared_skill = shared / "shared-one" / "SKILL.md"
    shared_skill.parent.mkdir(parents=True)
    shared_skill.write_text(
        "---\nname: shared-one\ndescription: Shared v1\n---\nShared body",
        encoding="utf-8",
    )

    builder = ContextBuilder(workspace)
    builder.skills = SkillsLoader(workspace, builtin_skills_dir=builtin)
    tracked = {alpha, beta, shared_skill, shared_skill.resolve()}
    reads: list[Path] = []
    parses: list[str] = []
    which_calls: list[str] = []
    cli_available = False
    now = 1000.0

    original_read = Path.read_text
    original_parse = agent_skills.parse_skill_metadata

    def counted_read(path: Path, *args, **kwargs) -> str:
        if path in tracked:
            reads.append(path)
        return original_read(path, *args, **kwargs)

    def counted_parse(content: str):
        parses.append(content)
        return original_parse(content)

    def fake_which(command: str) -> str | None:
        which_calls.append(command)
        return "/fake/cached-cli" if (cli_available and command == "cached-cli") else None

    with monkeypatch.context() as mp:
        mp.setattr(Path, "read_text", counted_read)
        mp.setattr(agent_skills, "parse_skill_metadata", counted_parse)
        mp.setattr(shutil, "which", fake_which)
        mp.setattr(agent_skills.time, "monotonic", lambda: now)

        def build_ping_prompt() -> str:
            return builder.build_transcript(
                TranscriptInput(history=[], current_message="ping"),
                channel="websocket",
            )[0]["content"]

        prompts = [build_ping_prompt() for _ in range(5)]
        assert all("Alpha v1" in p and "Shared v1" in p and "**beta**" not in p for p in prompts)
        assert len(reads) == 3
        assert len(parses) == 3
        assert which_calls == ["cached-cli"]

        metadata = builder.skills.get_skill_metadata("alpha")
        assert metadata is not None
        metadata.clear()
        assert "Alpha v1" in build_ping_prompt()

        reads.clear()
        parses.clear()
        which_calls.clear()
        alpha.write_text(
            original_read(alpha).replace("Alpha v1", "Alpha v2 updated"),
            encoding="utf-8",
        )
        updated_prompt = build_ping_prompt()
        assert "Alpha v2 updated" in updated_prompt and "Alpha v1" not in updated_prompt
        assert reads == [alpha]
        assert len(parses) == 1
        assert which_calls == []

        gamma = _write_skill(skills, "gamma", body="Gamma instructions")
        added_prompt = build_ping_prompt()
        assert "**gamma**" in added_prompt
        shutil.rmtree(gamma.parent)
        removed_prompt = build_ping_prompt()
        assert "**gamma**" not in removed_prompt

        cli_available = True
        which_calls.clear()
        mp.setenv("PATH", os.environ.get("PATH", "") + os.pathsep + str(tmp_path / "extra-bin"))
        path_updated_prompt = build_ping_prompt()
        assert "**beta**" in path_updated_prompt
        assert which_calls == ["cached-cli"]
        which_calls.clear()
        assert "**beta**" in build_ping_prompt()
        assert which_calls == []

        cli_available = False
        now += agent_skills._BINARY_CACHE_TTL_SECONDS / 2
        assert "**beta**" in build_ping_prompt()
        assert which_calls == []
        now += agent_skills._BINARY_CACHE_TTL_SECONDS
        expired_prompt = build_ping_prompt()
        assert "**beta**" not in expired_prompt
        assert which_calls == ["cached-cli"]

        with ThreadPoolExecutor(max_workers=4) as pool:
            summaries = list(pool.map(lambda _: builder.skills.build_skills_summary(), range(12)))
        assert all("Shared v1" in s and "**beta**" not in s for s in summaries)

        reads.clear()
        parses.clear()
        which_calls.clear()
        SkillsLoader.clear_caches()
        build_ping_prompt()
        assert len(reads) == 3
        assert len(parses) == 3
        assert which_calls == ["cached-cli"]


def test_weather_skill_uses_windows_safe_single_today_request() -> None:
    content = (BUILTIN_SKILLS_DIR / "weather" / "SKILL.md").read_text(encoding="utf-8")
    normalized = " ".join(content.split())

    assert "On Windows PowerShell, use `curl.exe`" in normalized
    assert "bare `curl` may resolve to `Invoke-WebRequest`" in normalized
    assert "https://wttr.in/London?1&m" in content
    assert 'curl.exe -s "https://wttr.in/Berlin.png" -o weather.png' in content
    assert (
        "Do not fetch current conditions separately when a today or forecast "
        "request already includes them."
    ) in normalized


_SKILL_CREATOR_SCRIPT_DIR = Path("nanobot/skills/skill-creator/scripts").resolve()


def _skill_creator_module(name: str):
    if str(_SKILL_CREATOR_SCRIPT_DIR) not in sys.path:
        sys.path.insert(0, str(_SKILL_CREATOR_SCRIPT_DIR))
    return importlib.import_module(name)


def test_init_skill_creates_expected_files(tmp_path: Path) -> None:
    init_skill = _skill_creator_module("init_skill")
    skill_dir = init_skill.init_skill(
        "demo-skill",
        tmp_path,
        ["scripts", "references", "assets"],
        include_examples=True,
    )

    assert skill_dir == tmp_path / "demo-skill"
    assert (skill_dir / "SKILL.md").exists()
    assert (skill_dir / "scripts" / "example.py").exists()
    assert (skill_dir / "references" / "api_reference.md").exists()
    assert (skill_dir / "assets" / "example_asset.txt").exists()


@pytest.mark.parametrize("skill", sorted(Path("nanobot/skills").glob("*/SKILL.md")), ids=lambda p: p.parent.name)
def test_shipped_skills_can_be_validated_for_packaging(skill: Path) -> None:
    quick_validate = _skill_creator_module("quick_validate")
    valid, message = quick_validate.validate_skill(skill.parent)

    assert valid, message


def test_validate_skill_rejects_placeholder_description(tmp_path: Path) -> None:
    quick_validate = _skill_creator_module("quick_validate")
    skill_dir = tmp_path / "placeholder-skill"
    skill_dir.mkdir()
    (skill_dir / "SKILL.md").write_text(
        "---\n"
        "name: placeholder-skill\n"
        'description: "[TODO: fill me in]"\n'
        "---\n"
        "# Placeholder\n",
        encoding="utf-8",
    )

    valid, message = quick_validate.validate_skill(skill_dir)

    assert not valid
    assert "TODO placeholder" in message


def test_validate_skill_rejects_root_files_outside_allowed_dirs(tmp_path: Path) -> None:
    quick_validate = _skill_creator_module("quick_validate")
    skill_dir = tmp_path / "bad-root-skill"
    skill_dir.mkdir()
    (skill_dir / "SKILL.md").write_text(
        "---\n"
        "name: bad-root-skill\n"
        "description: Valid description\n"
        "---\n"
        "# Skill\n",
        encoding="utf-8",
    )
    (skill_dir / "README.md").write_text("extra\n", encoding="utf-8")

    valid, message = quick_validate.validate_skill(skill_dir)

    assert not valid
    assert "Unexpected file or directory in skill root" in message


def test_package_skill_creates_archive(tmp_path: Path) -> None:
    package_skill = _skill_creator_module("package_skill")
    skill_dir = tmp_path / "package-me"
    skill_dir.mkdir()
    (skill_dir / "SKILL.md").write_text(
        "---\n"
        "name: package-me\n"
        "description: Package this skill.\n"
        "---\n"
        "# Skill\n",
        encoding="utf-8",
    )
    scripts_dir = skill_dir / "scripts"
    scripts_dir.mkdir()
    (scripts_dir / "helper.py").write_text("print('ok')\n", encoding="utf-8")

    archive_path = package_skill.package_skill(skill_dir, tmp_path / "dist")

    assert archive_path == (tmp_path / "dist" / "package-me.skill")
    assert archive_path.exists()
    with zipfile.ZipFile(archive_path, "r") as archive:
        names = set(archive.namelist())
    assert "package-me/SKILL.md" in names
    assert "package-me/scripts/helper.py" in names


def test_package_skill_rejects_symlink(tmp_path: Path) -> None:
    package_skill = _skill_creator_module("package_skill")
    skill_dir = tmp_path / "symlink-skill"
    skill_dir.mkdir()
    (skill_dir / "SKILL.md").write_text(
        "---\n"
        "name: symlink-skill\n"
        "description: Reject symlinks during packaging.\n"
        "---\n"
        "# Skill\n",
        encoding="utf-8",
    )
    scripts_dir = skill_dir / "scripts"
    scripts_dir.mkdir()
    target = tmp_path / "outside.txt"
    target.write_text("secret\n", encoding="utf-8")
    link = scripts_dir / "outside.txt"

    try:
        link.symlink_to(target)
    except (OSError, NotImplementedError):
        return

    archive_path = package_skill.package_skill(skill_dir, tmp_path / "dist")

    assert archive_path is None
    assert not (tmp_path / "dist" / "symlink-skill.skill").exists()
