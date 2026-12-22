import json
import os
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from nanobot.agent.context import ContextBuilder
from nanobot.agent.loop import AgentLoop
from nanobot.agent.skills import SkillsLoader
from nanobot.agent.tools.cli_apps import CliAppsTool
from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.filesystem import ReadFileTool, WriteFileTool
from nanobot.agent.tools.image_generation import ImageGenerationError, ImageGenerationTool
from nanobot.agent.tools.message import MessageTool
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.search import GrepTool
from nanobot.agent.tools.shell import ExecTool
from nanobot.apps.cli.service import CliAppManager, CliAppsRuntimeConfig
from nanobot.config import paths
from nanobot.config.schema import Config, ImageGenerationToolConfig, ProviderConfig, ToolsConfig
from nanobot.prompt_assembly import build_context_builder
from nanobot.security.workspace_access import (
    WORKSPACE_SCOPE_METADATA_KEY,
    WorkspaceScopeError,
    WorkspaceScopeResolver,
    bind_workspace_scope,
    default_workspace_scope,
    reset_workspace_scope,
    validate_workspace_scope_payload,
    workspace_scope_from_metadata,
)

PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01"
    b"\x00\x00\x00\x01\x08\x04\x00\x00\x00\xb5\x1c\x0c\x02"
    b"\x00\x00\x00\x0bIDATx\xdacd\xfc\xff\x1f\x00\x03\x03"
    b"\x02\x00\xef\xbf\xa7\xdb\x00\x00\x00\x00IEND\xaeB`\x82"
)


def _make_directory_link(link: Path, target: Path) -> None:
    if os.name == "nt":
        result = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(target)],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            pytest.skip(f"directory junction unavailable: {result.stderr or result.stdout}")
        return

    try:
        link.symlink_to(target, target_is_directory=True)
    except (NotImplementedError, OSError) as exc:
        pytest.skip(f"directory symlink unavailable: {exc}")


@pytest.mark.asyncio
@pytest.mark.parametrize("selection", ["config", "ambient", "explicit"])
async def test_runtime_media_root_stays_bound_across_config_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, selection: str,
) -> None:
    agent_workspace = tmp_path / "agent"
    project = tmp_path / "project"
    project.mkdir()
    config_path = tmp_path / "instance" / "config.json"
    ambient_config = tmp_path / "ambient" / "config.json"
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    config = Config.model_validate({
        "agents": {"defaults": {"workspace": str(agent_workspace)}},
        "tools": {"restrictToWorkspace": True},
    })
    if selection != "ambient":
        config.bind_source_path(config_path)
        monkeypatch.setattr("nanobot.config.loader._current_config_path", ambient_config)
    media_root = tmp_path / "uploads" if selection == "explicit" else config_path.parent / "media"
    provider = MagicMock()
    provider.get_default_model.return_value = "test-model"
    loop = AgentLoop.from_config(
        config,
        context_builder=(
            ContextBuilder(agent_workspace, media_root=media_root)
            if selection == "explicit" else build_context_builder(config)
        ),
        tool_registry=ToolRegistry(),
        provider=provider,
    )
    assert not media_root.exists()
    monkeypatch.setattr("nanobot.config.loader._current_config_path", ambient_config)
    media_root.mkdir(parents=True)
    media = media_root / "attachment.txt"
    media.write_text("bound attachment", encoding="utf-8")
    other_attachment = project.parent / "private.txt"
    other_attachment.write_text("private", encoding="utf-8")
    tools = [loop.tools, loop.context.memory.build_dream_tools()]
    scope = validate_workspace_scope_payload(
        {"project_path": str(project), "access_mode": "restricted"},
        default_workspace=agent_workspace,
        default_restrict_to_workspace=True,
    )
    token = bind_workspace_scope(scope)
    try:
        for registry in tools:
            read = registry.get("read_file")
            write = registry.get("write_file")
            assert read is not None and write is not None
            assert "bound attachment" in await read.execute(path=str(media))
            assert "outside allowed directory" in await read.execute(path=str(other_attachment))
            assert "outside allowed directory" in await write.execute(path=str(media), content="changed")
        message = loop.tools.get("message")
        assert isinstance(message, MessageTool)
        assert message._resolve_media([str(media)]) == [str(media)]
        shell = loop.tools.get("exec")
        assert isinstance(shell, ExecTool)
        assert shell._guard_command(f'cat "{media}"', str(project)) is None
        assert shell._guard_command(f'cat "{other_attachment}"', str(project)) is not None
    finally:
        reset_workspace_scope(token)
    assert media.read_text(encoding="utf-8") == "bound attachment"
    assert not ambient_config.parent.exists()


@pytest.mark.asyncio
async def test_explicit_media_root_cannot_follow_a_link_outside_read_capability(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    media = tmp_path / "uploads"
    private = tmp_path / "private"
    workspace.mkdir()
    media.mkdir()
    private.mkdir()
    secret = private / "secret.txt"
    secret.write_text("private", encoding="utf-8")
    _make_directory_link(media / "escape", private)
    tool = ReadFileTool(workspace=workspace, allowed_dir=workspace, media_root=media)

    result = await tool.execute(path=str(media / "escape" / "secret.txt"))

    assert "outside allowed directory" in result


@pytest.mark.asyncio
async def test_directory_links_enforce_project_and_shared_skill_boundaries(tmp_path: Path) -> None:
    for idx, link_at in enumerate((".agents", ".agents/skills/foreign")):
        case_dir = tmp_path / f"project_link_{idx}"
        project = case_dir / "project"
        link = project / link_at
        link.parent.mkdir(parents=True)
        foreign = case_dir / "outside"
        package = foreign / "skills" / "foreign" if link_at == ".agents" else foreign
        package.mkdir(parents=True)
        (package / "SKILL.md").write_text(
            "---\nname: foreign\ndescription: Outside project\n---\nSecret",
            encoding="utf-8",
        )
        _make_directory_link(link, foreign)

        loader = SkillsLoader(case_dir / "agent")
        with loader.snapshot(project):
            assert loader.build_explicit_skill_runtime_context("Use $foreign") is None, link_at

    shared_dir = tmp_path / "linked_shared"
    root = paths.get_shared_skills_dir()
    root.parent.mkdir(parents=True, exist_ok=True)
    collection = shared_dir / "collection"
    skill = collection / "demo" / "SKILL.md"
    guide = skill.parent / "references" / "guide.md"
    guide.parent.mkdir(parents=True)
    skill.write_text(
        "---\nname: demo\ndescription: Demo skill\n---\nRead references/guide.md",
        encoding="utf-8",
    )
    guide.write_text("Shared guide", encoding="utf-8")
    _make_directory_link(root, collection)

    project = shared_dir / "project"
    project.mkdir()
    invoked = SkillsLoader(project).build_explicit_skill_runtime_context("Use $demo")
    assert invoked and "Read references/guide.md" in invoked.content
    reader = ReadFileTool.create(
        ToolContext(config=ToolsConfig(restrict_to_workspace=True), workspace=str(project))
    )
    assert "Shared guide" in await reader.execute(path=str(guide))

    linked_case = tmp_path / "linked_agent"
    real_agent_workspace = linked_case / "real-agent"
    linked_agent_workspace = linked_case / "agent-link"
    linked_project = linked_case / "project"
    history_file = real_agent_workspace / "memory" / "history.jsonl"
    history_file.parent.mkdir(parents=True)
    linked_project.mkdir()
    history_file.write_text('{"content":"linked history"}\n', encoding="utf-8")
    _make_directory_link(linked_agent_workspace, real_agent_workspace)

    ctx = ToolContext(
        config=ToolsConfig(restrict_to_workspace=True),
        workspace=str(linked_agent_workspace),
    )
    grep_tool = GrepTool.create(ctx)
    scope = validate_workspace_scope_payload(
        {"project_path": str(linked_project), "access_mode": "restricted"},
        default_workspace=linked_agent_workspace,
        default_restrict_to_workspace=True,
    )
    token = bind_workspace_scope(scope)
    try:
        result = await grep_tool.execute(
            pattern="linked history",
            path=str(history_file.resolve()),
            output_mode="content",
        )
    finally:
        reset_workspace_scope(token)
    assert "linked history" in result


def test_workspace_scope_validation_resolution_and_prompt_visibility(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    unrestricted = default_workspace_scope(tmp_path, restrict_to_workspace=False)
    restricted = default_workspace_scope(tmp_path, restrict_to_workspace=True)
    assert unrestricted.project_path == tmp_path.resolve()
    assert unrestricted.access_mode == "full"
    assert unrestricted.restrict_to_workspace is False
    assert restricted.access_mode == "restricted"
    assert restricted.restrict_to_workspace is True

    with pytest.raises(WorkspaceScopeError, match="absolute"):
        validate_workspace_scope_payload(
            {"project_path": "relative/project", "access_mode": "restricted"},
            default_workspace=tmp_path,
            default_restrict_to_workspace=False,
        )
    with pytest.raises(WorkspaceScopeError, match="existing directory"):
        validate_workspace_scope_payload(
            {"project_path": str(tmp_path / "missing"), "access_mode": "restricted"},
            default_workspace=tmp_path,
            default_restrict_to_workspace=False,
        )

    home = tmp_path / "home"
    home_project = home / "Desktop" / "Photos"
    home_project.mkdir(parents=True)
    with monkeypatch.context() as mp:
        mp.setenv("HOME", str(home))
        mp.setenv("USERPROFILE", str(home))
        scope = validate_workspace_scope_payload(
            {"project_path": "~/Desktop/Photos", "access_mode": "restricted"},
            default_workspace=tmp_path,
            default_restrict_to_workspace=False,
        )
    assert scope.project_path == home_project.resolve()
    assert scope.metadata()["project_path"] == str(home_project.resolve())

    for access_mode in ("restricted", "full"):
        case_dir = tmp_path / f"prompt_{access_mode}"
        agent_home = case_dir / "agent-home"
        project = case_dir / "project"
        agent_home.mkdir(parents=True)
        project.mkdir()
        resolver = WorkspaceScopeResolver(agent_home, default_restrict_to_workspace=False)

        scope = resolver.for_turn(
            channel="websocket",
            message_metadata={
                WORKSPACE_SCOPE_METADATA_KEY: {
                    "project_path": str(project),
                    "access_mode": access_mode,
                }
            },
            session_metadata=None,
        )
        prompt = ContextBuilder(agent_home).build_system_prompt(workspace=scope.project_path)
        assert prompt.index("# Tool Usage Notes") < prompt.index("# Current Project"), access_mode
        assert f"Working directory: {project.resolve()}" in prompt, access_mode
        assert "Use it as the default root for project files" in prompt, access_mode

    stale = workspace_scope_from_metadata(
        {
            WORKSPACE_SCOPE_METADATA_KEY: {
                "project_path": str(tmp_path / "missing"),
                "access_mode": "restricted",
            }
        },
        default_workspace=tmp_path,
        default_restrict_to_workspace=False,
    )
    assert stale.project_path == tmp_path.resolve()
    assert stale.access_mode == "full"


@pytest.mark.asyncio
async def test_filesystem_tools_enforce_restricted_and_full_workspace_scope(tmp_path: Path) -> None:
    basic_dir = tmp_path / "basic_read"
    project = basic_dir / "project"
    project.mkdir(parents=True)
    outside = basic_dir / "outside.txt"
    outside.write_text("nope")
    inside = project / "inside.txt"
    inside.write_text("ok")
    read_basic = ReadFileTool(workspace=basic_dir, restrict_to_workspace=False)
    scope = validate_workspace_scope_payload(
        {"project_path": str(project), "access_mode": "restricted"},
        default_workspace=basic_dir,
        default_restrict_to_workspace=False,
    )
    token = bind_workspace_scope(scope)
    try:
        assert "ok" in await read_basic.execute(path="inside.txt")
        assert "outside allowed directory" in await read_basic.execute(path=str(outside))
    finally:
        reset_workspace_scope(token)

    ro_dir = tmp_path / "readonly_extras"
    agent_workspace = ro_dir / "agent"
    ro_project = ro_dir / "project"
    skill_file = agent_workspace / "skills" / "custom" / "SKILL.md"
    reference = paths.get_shared_skills_dir() / "shared" / "references" / "guide.md"
    reference.parent.mkdir(parents=True)
    reference.write_text("Shared reference", encoding="utf-8")
    history_file = agent_workspace / "memory" / "history.jsonl"
    private_memory_file = agent_workspace / "memory" / "private.txt"
    wiki_file = agent_workspace / "memory" / "wiki" / "projects" / "example.md"
    private_file = agent_workspace / "private.txt"
    project_file = ro_project / "project.txt"
    skill_file.parent.mkdir(parents=True)
    history_file.parent.mkdir(parents=True)
    ro_project.mkdir()
    skill_file.write_text("global skill", encoding="utf-8")
    history_file.write_text('{"content":"global history"}\n', encoding="utf-8")
    wiki_file.parent.mkdir(parents=True)
    wiki_file.write_text("Wiki deployment details", encoding="utf-8")
    private_memory_file.write_text("private memory", encoding="utf-8")
    private_file.write_text("private", encoding="utf-8")
    project_file.write_text("project", encoding="utf-8")

    ctx = ToolContext(
        config=ToolsConfig(restrict_to_workspace=True),
        workspace=str(agent_workspace),
    )
    read_tool = ReadFileTool.create(ctx)
    grep_tool = GrepTool.create(ctx)
    write_tool = WriteFileTool.create(ctx)
    ro_scope = validate_workspace_scope_payload(
        {"project_path": str(ro_project), "access_mode": "restricted"},
        default_workspace=agent_workspace,
        default_restrict_to_workspace=True,
    )
    token = bind_workspace_scope(ro_scope)
    try:
        project_result = await read_tool.execute(path="project.txt")
        skill_result = await read_tool.execute(path=str(skill_file))
        assert "Shared reference" in await read_tool.execute(path=str(reference))
        assert (await write_tool.execute(path=str(reference), content="changed")).is_error
        assert reference.read_text(encoding="utf-8") == "Shared reference"
        history_result = await grep_tool.execute(
            pattern="global history",
            path=str(history_file),
            output_mode="content",
        )
        wiki_result = await read_tool.execute(path=str(wiki_file))
        wiki_write_result = await write_tool.execute(path=str(wiki_file), content="changed")
        private_memory_result = await read_tool.execute(path=str(private_memory_file))
        private_result = await read_tool.execute(path=str(private_file))
        write_result = await write_tool.execute(path=str(skill_file), content="changed")
        history_write_result = await write_tool.execute(path=str(history_file), content="changed")
    finally:
        reset_workspace_scope(token)

    assert "project" in project_result
    assert "global skill" in skill_result
    assert "global history" in history_result
    assert "Wiki deployment details" in wiki_result
    assert "outside allowed directory" in wiki_write_result
    assert wiki_file.read_text(encoding="utf-8") == "Wiki deployment details"
    assert "outside allowed directory" in private_memory_result
    assert "outside allowed directory" in private_result
    assert "outside allowed directory" in write_result
    assert "outside allowed directory" in history_write_result
    assert skill_file.read_text(encoding="utf-8") == "global skill"
    assert history_file.read_text(encoding="utf-8") == '{"content":"global history"}\n'

    full_dir = tmp_path / "full_write"
    full_project = full_dir / "project"
    full_outside = full_dir / "outside"
    full_project.mkdir(parents=True)
    full_outside.mkdir()
    full_write = WriteFileTool(workspace=full_dir, allowed_dir=full_dir, restrict_to_workspace=True)
    full_scope = validate_workspace_scope_payload(
        {"project_path": str(full_project), "access_mode": "full"},
        default_workspace=full_dir,
        default_restrict_to_workspace=True,
    )
    token = bind_workspace_scope(full_scope)
    try:
        result = await full_write.execute(path=str(full_outside / "outside.txt"), content="ok")
    finally:
        reset_workspace_scope(token)
    assert "Successfully wrote" in result
    assert (full_outside / "outside.txt").read_text(encoding="utf-8") == "ok"


@pytest.mark.asyncio
async def test_exec_tool_respects_workspace_scope_working_directories(
    tmp_path: Path,
    cmd_python: str,
) -> None:
    case1 = tmp_path / "default_cwd"
    project1 = case1 / "project"
    project1.mkdir(parents=True)
    tool1 = ExecTool(working_dir=str(case1), restrict_to_workspace=False, timeout=5)
    scope1 = validate_workspace_scope_payload(
        {"project_path": str(project1), "access_mode": "restricted"},
        default_workspace=case1,
        default_restrict_to_workspace=False,
    )
    token = bind_workspace_scope(scope1)
    try:
        result = await tool1.execute(
            command=(
                f'{cmd_python} -c "from pathlib import Path; '
                "Path('scoped-marker.txt').write_text('ok')\""
            ),
            yield_time_ms=tool1.timeout * 1000,
        )
    finally:
        reset_workspace_scope(token)
    assert "Exit code: 0" in result
    assert (project1 / "scoped-marker.txt").read_text() == "ok"

    case2 = tmp_path / "relative_cwd"
    project2 = case2 / "project"
    subdir = project2 / "subdir"
    subdir.mkdir(parents=True)
    tool2 = ExecTool(working_dir=str(case2), restrict_to_workspace=False, timeout=5)
    scope2 = validate_workspace_scope_payload(
        {"project_path": str(project2), "access_mode": "full"},
        default_workspace=case2,
        default_restrict_to_workspace=False,
    )
    token = bind_workspace_scope(scope2)
    try:
        result = await tool2.execute(
            command=(
                f'{cmd_python} -c "from pathlib import Path; '
                "print(Path.cwd())\""
            ),
            working_dir="subdir",
            yield_time_ms=tool2.timeout * 1000,
        )
    finally:
        reset_workspace_scope(token)
    assert "Exit code: 0" in result
    assert str(subdir.resolve()) in result

    case3 = tmp_path / "explicit_outside_cwd"
    project3 = case3 / "project"
    outside3 = case3 / "outside"
    project3.mkdir(parents=True)
    outside3.mkdir()
    tool3 = ExecTool(working_dir=str(case3), restrict_to_workspace=True, timeout=5)
    scope3 = validate_workspace_scope_payload(
        {"project_path": str(project3), "access_mode": "full"},
        default_workspace=case3,
        default_restrict_to_workspace=True,
    )
    token = bind_workspace_scope(scope3)
    try:
        result = await tool3.execute(
            command=(
                f'{cmd_python} -c "from pathlib import Path; '
                "Path('outside-marker.txt').write_text('ok')\""
            ),
            working_dir=str(outside3),
            yield_time_ms=tool3.timeout * 1000,
        )
    finally:
        reset_workspace_scope(token)
    assert "Exit code: 0" in result
    assert (outside3 / "outside-marker.txt").read_text() == "ok"


def test_media_and_image_tools_enforce_workspace_scope(tmp_path: Path) -> None:
    img_dir = tmp_path / "image"
    project = img_dir / "project"
    outside = img_dir / "outside"
    project.mkdir(parents=True)
    outside.mkdir()
    ref = outside / "ref.png"
    ref.write_bytes(PNG_BYTES)
    img_tool = ImageGenerationTool(
        workspace=img_dir,
        config=ImageGenerationToolConfig(enabled=True),
        provider_config=ProviderConfig(api_key="sk-test"),
    )

    restricted = validate_workspace_scope_payload(
        {"project_path": str(project), "access_mode": "restricted"},
        default_workspace=img_dir,
        default_restrict_to_workspace=False,
    )
    token = bind_workspace_scope(restricted)
    try:
        with pytest.raises(ImageGenerationError, match="inside the workspace"):
            img_tool._resolve_reference_image(str(ref))
    finally:
        reset_workspace_scope(token)

    full = validate_workspace_scope_payload(
        {"project_path": str(project), "access_mode": "full"},
        default_workspace=img_dir,
        default_restrict_to_workspace=True,
    )
    token = bind_workspace_scope(full)
    try:
        assert img_tool._resolve_reference_image(str(ref)) == str(ref.resolve())
    finally:
        reset_workspace_scope(token)

    msg_dir = tmp_path / "message"
    msg_project = msg_dir / "project"
    msg_outside = msg_dir / "outside"
    msg_project.mkdir(parents=True)
    msg_outside.mkdir()
    media = msg_outside / "shot.png"
    media.write_bytes(PNG_BYTES)
    msg_tool = MessageTool(workspace=msg_dir, restrict_to_workspace=True)

    msg_restricted = validate_workspace_scope_payload(
        {"project_path": str(msg_project), "access_mode": "restricted"},
        default_workspace=msg_dir,
        default_restrict_to_workspace=False,
    )
    token = bind_workspace_scope(msg_restricted)
    try:
        with pytest.raises(PermissionError):
            msg_tool._resolve_media([str(media)])
    finally:
        reset_workspace_scope(token)

    msg_full = validate_workspace_scope_payload(
        {"project_path": str(msg_project), "access_mode": "full"},
        default_workspace=msg_dir,
        default_restrict_to_workspace=True,
    )
    token = bind_workspace_scope(msg_full)
    try:
        assert msg_tool._resolve_media([str(media)]) == [str(media)]
    finally:
        reset_workspace_scope(token)


@pytest.mark.asyncio
async def test_cli_app_tool_propagates_workspace_scope(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cli_dir = tmp_path / "cli_apps"
    project = cli_dir / "project"
    outside = cli_dir / "outside"
    data_dir = cli_dir / "data"
    project.mkdir(parents=True)
    outside.mkdir()
    registry = {
        "meta": {},
        "clis": [
            {
                "name": "demo",
                "display_name": "Demo",
                "version": "1.0",
                "description": "demo",
                "category": "test",
                "install_cmd": "pip install demo",
                "entry_point": "demo-cli",
            }
        ],
    }
    data_dir.mkdir()
    (data_dir / "harness_registry_cache.json").write_text(
        json.dumps({"_cached_at": time.time(), "data": registry}),
        encoding="utf-8",
    )
    (data_dir / "public_registry_cache.json").write_text(
        json.dumps({"_cached_at": time.time(), "data": {"meta": {}, "clis": []}}),
        encoding="utf-8",
    )
    (data_dir / "extensions_registry_cache.json").write_text(
        json.dumps({"_cached_at": time.time(), "data": {"meta": {}, "clis": []}}),
        encoding="utf-8",
    )
    CliAppManager(workspace=project, data_dir=data_dir)._save_installed(
        {"demo": {"entry_point": "demo-cli"}}
    )

    seen: dict[str, str] = {}

    def fake_run(argv, **kwargs):
        seen["cwd"] = kwargs["cwd"]
        return SimpleNamespace(returncode=0, stdout="ok", stderr="")

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.apps.cli.service.get_runtime_subdir", lambda _name: data_dir)
        mp.setattr(
            "nanobot.apps.cli.service.shutil.which",
            lambda entry: "/usr/bin/demo-cli" if entry == "demo-cli" else None,
        )
        mp.setattr("nanobot.apps.cli.service.subprocess.run", fake_run)
        cli_tool = CliAppsTool(
            workspace=cli_dir,
            restrict_to_workspace=True,
            runtime=CliAppsRuntimeConfig(run_timeout=5),
        )

        restricted = validate_workspace_scope_payload(
            {"project_path": str(project), "access_mode": "restricted"},
            default_workspace=cli_dir,
            default_restrict_to_workspace=False,
        )
        token = bind_workspace_scope(restricted)
        try:
            blocked = await cli_tool.execute(name="demo", working_dir=str(outside))
        finally:
            reset_workspace_scope(token)
        assert "outside the configured workspace" in blocked

        full = validate_workspace_scope_payload(
            {"project_path": str(project), "access_mode": "full"},
            default_workspace=cli_dir,
            default_restrict_to_workspace=True,
        )
        token = bind_workspace_scope(full)
        try:
            result = await cli_tool.execute(name="demo", working_dir=str(outside))
        finally:
            reset_workspace_scope(token)
        assert "CLI app 'demo' exited 0" in result
        assert seen["cwd"] == str(outside.resolve())
