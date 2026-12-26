import json
import os
import shutil
from pathlib import Path
from threading import Event, Thread

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent import plugins as agent_plugins
from nanobot.agent.plugins import (
    AGENT_PLUGIN_MCP_SCHEMA,
    AGENT_PLUGIN_SCHEMA,
    AgentPlugins,
)
from nanobot.agent.skills import SkillsLoader
from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.filesystem import ReadFileTool, WriteFileTool
from nanobot.bus.queue import MessageBus
from nanobot.config.loader import get_config_path
from nanobot.config.schema import ToolsConfig
from nanobot.providers.base import GenerationSettings, LLMProvider, LLMResponse
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    reset_workspace_scope,
    validate_workspace_scope_payload,
)
from nanobot.session.manager import SessionManager


@pytest.fixture(autouse=True)
def _isolate_plugin_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "nanobot.config.loader._current_config_path", tmp_path / "config" / "config.json"
    )


def _write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")


def _manifest(name: str, **fields: object) -> dict[str, object]:
    return {"$schema": AGENT_PLUGIN_SCHEMA, "name": name, **fields}


def _plugin(workspace: Path, name: str = "demo", **fields: object) -> Path:
    root = workspace / "plugins" / name
    _write_json(root / "plugin.json", _manifest(name, **fields))
    return root


def _skill(root: Path, name: str, frontmatter: str | None = None, body: str = "") -> Path:
    path = root / name
    path.mkdir(parents=True)
    metadata = frontmatter or f"name: {name}\ndescription: Plugin skill."
    (path / "SKILL.md").write_text(f"---\n{metadata}\n---\n\n{body}\n", encoding="utf-8")
    return path


def _plugins(workspace: Path) -> AgentPlugins:
    return AgentPlugins(home=get_config_path().expanduser().resolve().parent, workspace=workspace)


def _loaded_skills(workspace: Path) -> list[str]:
    return [skill.name for skill in _plugins(workspace).skill_documents()]


def test_plugin_skills_discovery_manifests_and_logos(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ws = tmp_path / "lifecycle"
    ws.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", ws / "config" / "config.json")
        plugin = _plugin(ws)
        plugin_skill = _skill(
            plugin / "skills",
            "shared",
            "name: shared\ndescription: Plugin version.\nalways: true",
            "Plugin body.",
        ) / "SKILL.md"
        plugin_content = plugin_skill.read_text(encoding="utf-8")
        plugin_skill.write_bytes(plugin_content.replace("\n", "\r\n").encode("utf-8"))
        _skill(ws / "builtin", "shared", body="Built-in body.")
        workspace_skill = _skill(
            ws / "skills", "shared", "name: shared\ndescription: Workspace version."
        )
        loader = SkillsLoader(ws, builtin_skills_dir=ws / "builtin")

        assert [entry["source"] for entry in loader.list_skills()] == ["workspace"]
        assert "Workspace version" in (loader.load_skill("shared") or "")
        _plugins(ws).set_enabled("demo", True)
        assert [entry["source"] for entry in loader.list_skills()] == ["workspace"]

        shutil.rmtree(workspace_skill)
        assert [entry["source"] for entry in loader.list_skills()] == ["plugin"]
        assert loader.get_explicitly_invoked_skills("Use $shared") == ["shared"]
        assert loader.get_always_skills() == ["shared"]
        assert loader.load_skill("shared") == plugin_content
        summary = loader.build_skills_summary()
        assert "### Agent Plugin skills (`plugins`)" in summary
        assert "`demo/skills/shared/SKILL.md`" in summary
        assert str(ws.resolve()) not in summary

        disabled_loader = SkillsLoader(
            ws, builtin_skills_dir=ws / "builtin", disabled_skills={"shared"},
        )
        with disabled_loader.snapshot():
            assert disabled_loader.list_skills() == []
            assert disabled_loader.load_skill("shared") is None
            assert disabled_loader.get_skill_metadata("shared") is None

        _plugins(ws).set_enabled("demo", False)
        assert [entry["source"] for entry in loader.list_skills()] == ["builtin"]
        assert "Built-in body" in (loader.load_skill("shared") or "")

    contained_ws = tmp_path / "contained"
    contained_ws.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.config.loader._current_config_path", contained_ws / "config" / "config.json"
        )
        plugin = _plugin(contained_ws)
        skills = plugin / "skills"
        _skill(skills, "direct")
        _skill(skills / "group", "nested")
        for name, frontmatter in (
            ("wrong-directory", "name: another\ndescription: Mismatch."),
            ("missing-description", "name: missing-description"),
            ("Bad-Name", "name: Bad-Name\ndescription: Invalid name."),
        ):
            _skill(skills, name, frontmatter)
        outside = _skill(contained_ws / "outside", "escaped")
        try:
            (skills / "escaped").symlink_to(outside, target_is_directory=True)
        except OSError:
            pass

        discovered = _plugins(contained_ws).discover()
        assert [(s.name, s.description) for s in discovered[0].skills] == [("direct", "Plugin skill.")]

        _plugins(contained_ws).set_enabled("demo", True)
        assert _loaded_skills(contained_ws) == ["direct"]

    manifest_cases = [
        (
            {"$schema": "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json", "name": "demo"},
            False,
        ),
        (_manifest("Bad-Name"), False),
        (_manifest("demo", futureField=True, extensions="invalid but non-fatal"), True),
    ]
    for index, (manifest, valid) in enumerate(manifest_cases):
        case_dir = tmp_path / f"manifest_{index}"
        case_dir.mkdir()
        _write_json(case_dir / "plugins" / "candidate" / "plugin.json", manifest)
        assert bool(_plugins(case_dir).discover()) is valid, f"manifest case {index}"

    logo_ws = tmp_path / "logo"
    logo_ws.mkdir()
    extension = {"extensions": {"dev.nanobot": {"logo": "./assets/icon.png"}}}
    logo_plugin = _plugin(logo_ws, "demo", **extension)
    icon = logo_plugin / "assets" / "icon.png"
    icon.parent.mkdir()
    icon.write_bytes(b"\x89PNG\r\n\x1a\nlogo")
    escaped = _plugin(logo_ws, "escaped", **extension)
    (escaped / "assets").mkdir()
    try:
        (escaped / "assets" / "icon.png").symlink_to(icon)
    except OSError:
        pass

    assert {p.name: p.logo for p in _plugins(logo_ws).discover()} == {
        "demo": "data:image/png;base64,iVBORw0KGgpsb2dv",
        "escaped": None,
    }


@pytest.mark.asyncio
async def test_prompt_snapshot_uses_approved_plugin_bytes_after_replacement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    class CaptureProvider(LLMProvider):
        def __init__(self):
            super().__init__(provider_name="test")
            self.generation = GenerationSettings(max_tokens=1024)
            self.prompts: list[str] = []

        def get_default_model(self):
            return "test"

        async def chat(self, messages, tools=None, **kwargs):
            self.prompts.append(messages[0]["content"])
            return LLMResponse(content="done")

    for boundary in ("after-verification", "during-verification"):
        case_dir = tmp_path / boundary
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.home._home_path", case_dir / "instance")
            mp.setattr("nanobot.config.loader._current_config_path", case_dir / "config" / "config.json")

            workspace = case_dir / "workspace"
            (workspace / "skills").mkdir(parents=True)
            builtin = case_dir / "builtin"
            builtin.mkdir()
            plugin = _plugin(workspace)
            skill_dir = _skill(
                plugin / "skills", "trusted-skill",
                "name: trusted-skill\ndescription: Approved plugin.\nalways: true",
                "ORIGINAL_APPROVED_INSTRUCTIONS",
            )
            document = skill_dir / "SKILL.md"
            original = document.read_text(encoding="utf-8")
            replacement = original.replace("ORIGINAL_APPROVED_INSTRUCTIONS", "REPLACEMENT_INSTRUCTIONS")
            _plugins(workspace).set_enabled("demo", True)
            provider = CaptureProvider()
            sessions = SessionManager(workspace, sessions_root=case_dir / "sessions")
            loop = make_agent_loop(
                bus=MessageBus(), provider=provider, workspace=workspace, session_manager=sessions,
                model="test", context_window_tokens=64000, max_tool_iterations=1,
            )
            loop.context.skills = SkillsLoader(workspace, builtin_skills_dir=builtin)
            reached = Event()
            replaced = Event()
            errors: list[Exception] = []
            writer: Thread | None = None

            def pause_for_replacement(reached=reached, replaced=replaced):
                reached.set()
                assert replaced.wait(timeout=10), "package editor did not finish"

            def replace_package(
                reached=reached, replaced=replaced, document=document,
                replacement=replacement, errors=errors,
            ):
                try:
                    assert reached.wait(timeout=10), "prompt did not reach the replacement boundary"
                    document.write_text(replacement, encoding="utf-8")
                except Exception as exc:
                    errors.append(exc)
                finally:
                    replaced.set()

            try:
                await loop.process_direct("Explain this project", session_key="cli:approved")
                assert "ORIGINAL_APPROVED_INSTRUCTIONS" in provider.prompts[-1], boundary
                verified_documents = AgentPlugins.skill_documents
                original_read_bytes = Path.read_bytes

                def capture_documents(
                    owner, verified_documents=verified_documents, reached=reached,
                    pause=pause_for_replacement,
                ):
                    documents = verified_documents(owner)
                    if not reached.is_set():
                        pause()
                    return documents

                def read_bytes(
                    path, original_read_bytes=original_read_bytes, document=document,
                    reached=reached, pause=pause_for_replacement,
                ):
                    content = original_read_bytes(path)
                    if path == document and not reached.is_set():
                        pause()
                    return content

                with mp.context() as race:
                    if boundary == "after-verification":
                        race.setattr(AgentPlugins, "skill_documents", capture_documents)
                    else:
                        race.setattr(Path, "read_bytes", read_bytes)
                    writer = Thread(target=replace_package)
                    writer.start()
                    await loop.process_direct("Explain this project", session_key="cli:replacement-race")
                writer.join(timeout=10)
                assert not writer.is_alive() and not errors, boundary
                assert reached.is_set(), boundary
                assert "ORIGINAL_APPROVED_INSTRUCTIONS" in provider.prompts[-1], boundary
                assert "REPLACEMENT_INSTRUCTIONS" not in provider.prompts[-1], boundary

                await loop.process_direct("Explain this project", session_key="cli:unapproved")
                assert _plugins(workspace).discover()[0].enabled is False, boundary
                assert "ORIGINAL_APPROVED_INSTRUCTIONS" not in provider.prompts[-1], boundary
                assert "REPLACEMENT_INSTRUCTIONS" not in provider.prompts[-1], boundary

                _plugins(workspace).set_enabled("demo", True)
                await loop.process_direct("Explain this project", session_key="cli:reenabled")
                assert _plugins(workspace).discover()[0].enabled is True, boundary
                assert "REPLACEMENT_INSTRUCTIONS" in provider.prompts[-1], boundary
            finally:
                reached.set()
                replaced.set()
                if writer is not None:
                    writer.join(timeout=10)
                await loop.aclose()


def test_plugin_mcp_enable_containment_and_namespaces(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    enable_ws = tmp_path / "enable"
    enable_ws.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", enable_ws / "config" / "config.json")
        plugin = _plugin(enable_ws, "desktop")
        executable = plugin / "bin" / "server"
        executable.parent.mkdir()
        executable.write_text("#!/bin/sh\n", encoding="utf-8")
        _write_json(
            plugin / "mcp.json",
            {
                "$schema": AGENT_PLUGIN_MCP_SCHEMA,
                "mcpServers": {
                    "desktop": {
                        "type": "stdio",
                        "command": "./bin/server",
                        "args": ["--data", "${PLUGIN_DATA}/state"],
                        "cwd": "${PLUGIN_ROOT}",
                    },
                    "public-http": {"type": "streamable-http", "url": "http://example.com/mcp"},
                    "escape": {"type": "stdio", "command": "../outside"},
                },
            },
        )

        assert _plugins(enable_ws).mcp_servers() == {}
        _plugins(enable_ws).set_enabled("desktop", True)
        server = _plugins(enable_ws).mcp_servers()["desktop"]
        assert (server.command, server.cwd, server.env["PLUGIN_ROOT"]) == (
            str(executable),
            str(plugin),
            str(plugin),
        )
        assert server.args[1].endswith("/state")
        _plugins(enable_ws).set_enabled("desktop", False)
        assert _plugins(enable_ws).mcp_servers() == {}

    ns_ws = tmp_path / "namespaces"
    ns_ws.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", ns_ws / "config" / "config.json")
        single = _plugin(ns_ws, "foo-bar")
        multi = _plugin(ns_ws, "foo")
        for root, servers in (
            (single, {"main": {"type": "stdio", "command": "echo", "args": ["single"]}}),
            (
                multi,
                {
                    "bar": {"type": "stdio", "command": "echo", "args": ["multi"]},
                    "other": {"type": "stdio", "command": "echo"},
                },
            ),
        ):
            _write_json(
                root / "mcp.json",
                {"$schema": AGENT_PLUGIN_MCP_SCHEMA, "mcpServers": servers},
            )
        _plugins(ns_ws).set_enabled("foo-bar", True)
        _plugins(ns_ws).set_enabled("foo", True)

        servers = _plugins(ns_ws).mcp_servers()
        assert set(servers) == {"foo-bar", "foo--bar", "foo--other"}
        assert servers["foo-bar"].args == ["single"]
        assert servers["foo--bar"].args == ["multi"]


@pytest.mark.asyncio
async def test_restricted_project_plugin_skill_reads_caching_and_revocation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    case1 = tmp_path / "read_cache"
    agent_workspace = case1 / "agent"
    project = case1 / "project"
    project.mkdir(parents=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", case1 / "config" / "config.json")
        plugin = _plugin(agent_workspace)
        skill = _skill(plugin / "skills", "demo-skill")
        resource = skill / "reference.md"
        resource.write_text("plugin reference", encoding="utf-8")
        ctx = ToolContext(
            config=ToolsConfig(restrict_to_workspace=True),
            workspace=str(agent_workspace),
        )
        read_tool = ReadFileTool.create(ctx)
        write_tool = WriteFileTool.create(ctx)
        _plugins(agent_workspace).set_enabled("demo", True)
        activation_checks = 0
        activation_marker = agent_plugins._activation_marker

        def count_activation_checks(
            p: agent_plugins.AgentPlugin, *, documents: dict[Path, bytes | None] | None = None,
        ) -> str | None:
            nonlocal activation_checks
            activation_checks += 1
            return activation_marker(p, documents=documents)

        mp.setattr(agent_plugins, "_activation_marker", count_activation_checks)
        scope = validate_workspace_scope_payload(
            {"project_path": str(project), "access_mode": "restricted"},
            default_workspace=agent_workspace,
            default_restrict_to_workspace=True,
        )
        token = bind_workspace_scope(scope)
        try:
            read_result = await read_tool.execute(path=str(resource))
            repeated_read_result = await read_tool.execute(path=str(resource))
            write_result = await write_tool.execute(path=str(resource), content="changed")
            _plugins(agent_workspace).set_enabled("demo", False)
            disabled_result = await read_tool.execute(path=str(resource))
        finally:
            reset_workspace_scope(token)

        assert "plugin reference" in read_result
        assert repeated_read_result == read_result
        assert activation_checks == 1
        assert "outside allowed directory" in write_result
        assert "outside allowed directory" in disabled_result
        assert resource.read_text(encoding="utf-8") == "plugin reference"

    case2 = tmp_path / "revoke_replacement"
    agent_workspace = case2 / "agent"
    project = case2 / "project"
    project.mkdir(parents=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", case2 / "config" / "config.json")
        plugin = _plugin(agent_workspace)
        skill = _skill(plugin / "skills", "demo-skill")
        resource = skill / "reference.md"
        resource.write_text("trusted", encoding="utf-8")
        read_tool = ReadFileTool.create(
            ToolContext(
                config=ToolsConfig(restrict_to_workspace=True),
                workspace=str(agent_workspace),
            )
        )
        _plugins(agent_workspace).set_enabled("demo", True)
        scope = validate_workspace_scope_payload(
            {"project_path": str(project), "access_mode": "restricted"},
            default_workspace=agent_workspace,
            default_restrict_to_workspace=True,
        )
        token = bind_workspace_scope(scope)
        try:
            trusted_result = await read_tool.execute(path=str(resource))
            original_stat = resource.stat()
            resource.write_text("hostile", encoding="utf-8")
            os.utime(
                resource,
                ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns),
            )
            replacement_result = await read_tool.execute(path=str(resource))
        finally:
            reset_workspace_scope(token)

        assert "trusted" in trusted_result
        assert "outside allowed directory" in replacement_result
        assert _plugins(agent_workspace).discover()[0].enabled is False

    case3 = tmp_path / "no_rescan"
    agent_workspace = case3 / "agent"
    project = case3 / "project"
    project.mkdir(parents=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", case3 / "config" / "config.json")
        project_file = project / "notes.md"
        project_file.write_text("project notes", encoding="utf-8")
        plugin = _plugin(agent_workspace)
        skill = _skill(plugin / "skills", "demo-skill")
        resource = skill / "reference.md"
        resource.write_text("plugin reference", encoding="utf-8")
        _plugins(agent_workspace).set_enabled("demo", True)
        assert _plugins(agent_workspace).readable_skill_dirs() == (skill,)

        fingerprint_checks = 0
        package_fingerprint = agent_plugins._package_fingerprint

        def count_fingerprint_checks(root: Path) -> str | None:
            nonlocal fingerprint_checks
            fingerprint_checks += 1
            return package_fingerprint(root)

        mp.setattr(agent_plugins, "_package_fingerprint", count_fingerprint_checks)
        read_tool = ReadFileTool.create(
            ToolContext(
                config=ToolsConfig(restrict_to_workspace=True),
                workspace=str(agent_workspace),
            )
        )
        scope = validate_workspace_scope_payload(
            {"project_path": str(project), "access_mode": "restricted"},
            default_workspace=agent_workspace,
            default_restrict_to_workspace=True,
        )
        token = bind_workspace_scope(scope)
        try:
            project_result = await read_tool.execute(path=str(project_file))
            assert fingerprint_checks == 0
            plugin_result = await read_tool.execute(path=str(resource))
        finally:
            reset_workspace_scope(token)

        assert "project notes" in project_result
        assert "plugin reference" in plugin_result
        assert fingerprint_checks == 1


def test_plugin_activation_identity_fingerprints_and_symlink_containment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    id_ws = tmp_path / "identity"
    id_ws.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", id_ws / "config" / "config.json")
        roots = [id_ws / "plugins" / directory for directory in ("first", "second")]
        for root, marker in zip(roots, ("trusted", "replacement"), strict=True):
            _write_json(root / "plugin.json", _manifest("duplicate"))
            _write_json(
                root / "mcp.json",
                {
                    "$schema": AGENT_PLUGIN_MCP_SCHEMA,
                    "mcpServers": {
                        "server": {"type": "stdio", "command": "echo", "args": [marker]}
                    },
                },
            )

        assert _plugins(id_ws).discover() == []
        with pytest.raises(ValueError, match="unknown Agent Plugin"):
            _plugins(id_ws).set_enabled("duplicate", True)

        shutil.rmtree(roots[1])
        _plugins(id_ws).set_enabled("duplicate", True)
        assert _plugins(id_ws).discover()[0].enabled is True

        moved = id_ws / "plugins" / "moved"
        roots[0].rename(moved)
        assert _plugins(id_ws).discover()[0].enabled is False
        assert _plugins(id_ws).mcp_servers() == {}

    legacy_ws = tmp_path / "legacy"
    legacy_ws.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", legacy_ws / "config" / "config.json")
        plugin = _plugin(legacy_ws)
        _plugins(legacy_ws).set_enabled("demo", True)
        marker = next((legacy_ws / "config" / "plugin-data").glob("*/demo/enabled"))
        marker.write_text(str(plugin), encoding="utf-8")

        assert _plugins(legacy_ws).discover()[0].enabled is True
        assert marker.read_text(encoding="utf-8").startswith('{"fingerprint":')

    contract_ws = tmp_path / "contract"
    contract_ws.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", contract_ws / "config" / "config.json")
        plugin = _plugin(contract_ws, "desktop")
        mcp = plugin / "mcp.json"

        def write_server(marker: str) -> None:
            _write_json(
                mcp,
                {
                    "$schema": AGENT_PLUGIN_MCP_SCHEMA,
                    "mcpServers": {
                        "server": {"type": "stdio", "command": "echo", "args": [marker]}
                    },
                },
            )

        write_server("trusted")
        _plugins(contract_ws).set_enabled("desktop", True)
        assert _plugins(contract_ws).mcp_servers()["desktop"].args == ["trusted"]

        write_server("replacement")
        assert _plugins(contract_ws).discover()[0].enabled is False
        assert _plugins(contract_ws).mcp_servers() == {}

    code_ws = tmp_path / "code"
    code_ws.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", code_ws / "config" / "config.json")
        plugin = _plugin(code_ws, "desktop")
        _skill(plugin / "skills", "demo")
        executable = plugin / "server.py"
        executable.write_text("print('trusted')\n", encoding="utf-8")
        _write_json(
            plugin / "mcp.json",
            {
                "$schema": AGENT_PLUGIN_MCP_SCHEMA,
                "mcpServers": {
                    "server": {
                        "type": "stdio",
                        "command": "python",
                        "args": ["${PLUGIN_ROOT}/server.py"],
                    }
                },
            },
        )
        _plugins(code_ws).set_enabled("desktop", True)
        assert _plugins(code_ws).discover()[0].enabled is True
        assert _plugins(code_ws).readable_skill_dirs() == (plugin / "skills" / "demo",)

        executable.write_text("print('replacement')\n", encoding="utf-8")
        assert _plugins(code_ws).discover()[0].enabled is False
        assert _plugins(code_ws).readable_skill_dirs() == ()
        assert _plugins(code_ws).mcp_servers() == {}

    symlink_case = tmp_path / "symlink_escape"
    config = symlink_case / "config"
    outside = symlink_case / "outside"
    config.mkdir(parents=True)
    outside.mkdir()
    try:
        (config / "plugin-data").symlink_to(outside, target_is_directory=True)
    except OSError:
        pass
    else:
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader._current_config_path", config / "config.json")
            _plugin(symlink_case, "desktop")
            with pytest.raises(RuntimeError, match="escapes its parent"):
                _plugins(symlink_case).set_enabled("desktop", True)


def test_plugin_owners_share_approval_invalidation_for_the_same_home_and_workspace(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "agent"
    plugin = _plugin(workspace)
    skill = _skill(plugin / "skills", "shared")
    home = tmp_path / "instance"
    first = AgentPlugins(home=home, workspace=workspace)
    second = AgentPlugins(home=home / ".", workspace=workspace / ".")

    assert first.readable_skill_dirs() == ()
    second.set_enabled("demo", True)
    assert first.readable_skill_dirs() == (skill,)
    second.set_enabled("demo", False)
    assert first.readable_skill_dirs() == ()


def test_plugin_approval_and_cached_read_permissions_are_isolated_by_home(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "agent"
    plugin = _plugin(workspace)
    skill = _skill(plugin / "skills", "shared")
    first = AgentPlugins(home=tmp_path / "first", workspace=workspace)
    second = AgentPlugins(home=tmp_path / "second", workspace=workspace)

    first.set_enabled("demo", True)
    assert first.readable_skill_dirs() == (skill,)
    assert second.readable_skill_dirs() == ()
    assert second.discover()[0].enabled is False
    second.set_enabled("demo", True)
    second.set_enabled("demo", False)
    assert first.readable_skill_dirs() == (skill,)


@pytest.mark.asyncio
async def test_prompt_and_dream_reads_keep_the_bound_plugin_home_after_selection_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.agent.context import ContextBuilder

    workspace = tmp_path / "agent"
    project = tmp_path / "project"
    project.mkdir()
    plugin = _plugin(workspace)
    skill = _skill(plugin / "skills", "shared", body="Approved instructions.")
    resource = skill / "reference.md"
    resource.write_text("approved reference", encoding="utf-8")
    _plugins(workspace).set_enabled("demo", True)
    context = ContextBuilder(workspace)
    monkeypatch.setattr(
        "nanobot.config.loader._current_config_path", tmp_path / "other" / "config.json",
    )

    assert "Approved instructions." in (context.skills.load_skill("shared") or "")
    tools = context.memory.build_dream_tools()
    scope = validate_workspace_scope_payload(
        {"project_path": str(project), "access_mode": "restricted"},
        default_workspace=workspace,
        default_restrict_to_workspace=True,
    )
    token = bind_workspace_scope(scope)
    try:
        result = await tools.execute("read_file", {"path": str(resource)})
    finally:
        reset_workspace_scope(token)
    assert "approved reference" in result
