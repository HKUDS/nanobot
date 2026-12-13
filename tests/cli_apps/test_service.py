from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.skills import SkillsLoader
from nanobot.apps.cli import service as cli_service
from nanobot.apps.cli.service import CliAppError, CliAppManager, CliAppsRuntimeConfig


@pytest.fixture
def manager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> CliAppManager:
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: tmp_path / "config/config.json")
    monkeypatch.setattr(cli_service, "get_runtime_subdir", lambda _name: tmp_path / "data")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return CliAppManager(workspace=workspace, runtime=CliAppsRuntimeConfig(run_timeout=5))


def test_mentions_and_legacy_skill_aliases(manager: CliAppManager) -> None:
    manager._save_installed({
        "unimol_tools": {"entry_point": "unimol-tools", "source": "harness"},
        "hyperframes": {"entry_point": "hyperframes", "source": "extensions", "strategy": "npm"},
    })
    mentions = manager.mentioned_installed_apps("@hyperframes @missing @UNIMOL_TOOLS @hyperframes")
    assert [app["name"] for app in mentions] == ["hyperframes", "unimol_tools"]
    assert mentions[1] == {
        "name": "unimol_tools", "entry_point": "unimol-tools", "source": "harness", "tool": "run_cli_app",
        "skill": "plugins/cli-app-unimol-tools/skills/cli-app-unimol-tools/SKILL.md",
    }
    skill = manager.workspace / mentions[1]["skill"]
    skill.parent.mkdir(parents=True)
    skill.write_text(
        '---\nname: cli-app-unimol-tools\ndescription: Uni-Mol\n---\n'
        '<!-- nanobot-cli-app-note -->\nUse `name="unimol_tools"`.\n', encoding="utf-8",
    )
    (skill.parents[2] / "plugin.json").write_text(json.dumps({
        "$schema": agent_plugins.AGENT_PLUGIN_SCHEMA, "name": "cli-app-unimol-tools",
    }), encoding="utf-8")
    agent_plugins.set_agent_plugin_enabled(manager.workspace, "cli-app-unimol-tools", True)
    loader = SkillsLoader(manager.workspace)
    assert loader.get_explicitly_invoked_skills("Use $cli-app-unimol_tools") == ["cli-app-unimol-tools"]
    assert loader.load_skill("cli-app-unimol_tools") is not None
    disabled = SkillsLoader(manager.workspace, disabled_skills={"cli-app-unimol_tools"})
    assert "cli-app-unimol-tools" not in {s["name"] for s in disabled.list_skills(filter_unavailable=False)}
    legacy = manager.workspace / "skills/cli-app-unimol_tools/SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_bytes(skill.read_bytes())
    manager.detach("UNIMOL_TOOLS")
    assert not legacy.exists() and not skill.exists()
    assert manager.installed_names() == ["hyperframes"]


def test_run_argv_logging_env_and_utf8_decoding(manager: CliAppManager, monkeypatch: pytest.MonkeyPatch) -> None:
    records: list[str] = []

    class _Logger:
        def info(self, message: str, *args: object) -> None:
            records.append(message.format(*args))

    monkeypatch.setattr(cli_service, "logger", _Logger())
    result = manager._run_argv(
        [sys.executable, "-c", "import sys; sys.stdout.buffer.write(chr(0x2713).encode('utf-8'))"], timeout=5,
    )
    assert result.returncode == 0 and result.stdout == "\u2713"
    assert any(record.startswith("CLI Apps: running ") for record in records)
    assert any("command exited with code 0" in record for record in records)
    assert any("\u2713" in record for record in records)


def test_run_installed_cli_artifacts_and_workspace_guard(manager: CliAppManager, monkeypatch: pytest.MonkeyPatch) -> None:
    manager._save_installed({"gimp": {"entry_point": "gimp-cli", "source": "harness", "strategy": "pip"}})
    monkeypatch.setattr(cli_service.shutil, "which", lambda entry: "/bin/gimp-cli" if entry == "gimp-cli" else None)

    def fake_run(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        assert argv == ["/bin/gimp-cli", "--json", "project", "list"]
        assert not kwargs.get("shell") and kwargs["text"] is True
        assert kwargs["encoding"] == "utf-8" and kwargs["errors"] == "replace"
        cwd = Path(str(kwargs["cwd"]))
        (cwd / "diagram.png").write_bytes(b"\x89PNG\r\n\x1a\nimage")
        return subprocess.CompletedProcess(argv, 0, stdout="done", stderr="")

    monkeypatch.setattr(cli_service.subprocess, "run", fake_run)
    result = manager.run("gimp", ["project", "list"], json_output=True)
    assert "CLI app 'gimp' exited 0" in result
    assert "Artifacts created or updated:" in result
    assert "diagram.png (previewable image" in result and "![diagram](diagram.png)" in result
    with pytest.raises(CliAppError, match="outside the configured workspace"):
        manager.run("gimp", working_dir=str(manager.workspace.parent), restrict_to_workspace=True)
