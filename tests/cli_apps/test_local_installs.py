from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import httpx
import pytest

from nanobot.agent.plugins import AGENT_PLUGIN_SCHEMA
from nanobot.apps.cli.service import CliAppError, CliAppManager


@pytest.fixture
def manager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> CliAppManager:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("PATH", str(Path(sys.executable).parent) + os.pathsep + os.environ.get("PATH", ""))
    monkeypatch.setattr(httpx, "get", lambda *a, **kw: pytest.fail("unexpected HTTP request"))
    return CliAppManager(workspace=workspace, data_dir=tmp_path / "data")


def test_fresh_and_cached_instances_have_no_remote_listings(manager: CliAppManager) -> None:
    manager.data_dir.mkdir()
    for source, name in (("harness", "gimp"), ("public", "sample"), ("extensions", "hyperframes")):
        cache = manager.data_dir / f"{source}_registry_cache.json"
        cache.write_text(json.dumps({
            "_cached_at": time.time(), "data": {"clis": [{"name": name, "entry_point": name}]},
        }), encoding="utf-8")
    assert manager.payload()["apps"] == []
    assert not manager.installed_path.exists()
    with pytest.raises(CliAppError, match="not installed"):
        manager.run("hyperframes")
    fresh = CliAppManager(workspace=manager.workspace, data_dir=manager.data_dir / "fresh")
    assert fresh.payload()["apps"] == []


@pytest.mark.parametrize(("name", "source", "strategy"), [
    ("sample", "harness", "pip"),
    ("hyperframes", "extensions", "npm"),
])
def test_installed_cli_survives_offline_without_a_catalog(
    manager: CliAppManager, name: str, source: str, strategy: str,
) -> None:
    command = Path(sys.executable).name
    receipt = {"source": source, "entry_point": command, "strategy": strategy, "display_name": "Saved name"}
    manager._save_installed({name: receipt})
    before = manager.installed_path.read_bytes()
    assert manager.mentioned_installed_apps(f"@{name}")[0]["entry_point"] == command
    assert "exited 0" in manager.run(name, ["--version"])
    assert manager.test(name)["last_action"]["ok"]
    row, = manager.payload()["apps"]
    assert row["display_name"] == "Saved name" and row["source"] == "local"
    assert row["installed"] and row["available"] and not row["install_supported"]
    manifest = row["manifest"]
    assert manifest["schema"] == "agent-app.v1" and manifest["id"] == name
    assert manifest["trust"]["level"] == "local" and not manifest["install"]["supported"]
    assert manifest["remove"]["strategy"] == "detach"
    assert manifest["capabilities"][0] == {"type": "cli", "entry_point": command}
    assert manager.installed_path.read_bytes() == before
    assert manager.detach(name)["last_action"]["removed"]
    reopened = CliAppManager(workspace=manager.workspace, data_dir=manager.data_dir)
    assert reopened.installed_names() == [] and reopened.mentioned_installed_apps(f"@{name}") == []
    with pytest.raises(CliAppError, match="not installed"):
        reopened.test(name)


def test_incomplete_record_can_be_detached_without_deleting_other_files(manager: CliAppManager) -> None:
    manager._save_installed({"sample": {"strategy": "npm"}})
    unrelated = manager.workspace / "plugins/cli-app-sample/notes.txt"
    unrelated.parent.mkdir(parents=True)
    unrelated.write_text("keep", encoding="utf-8")
    row, = manager.payload()["apps"]
    assert row["status"] == "missing" and not row["available"]
    with pytest.raises(CliAppError, match="entry point"):
        manager.run("sample")
    assert manager.detach("sample")["last_action"]["removed"]
    assert unrelated.read_text(encoding="utf-8") == "keep"


@pytest.fixture
def generated_skill(manager: CliAppManager) -> Path:
    manager._save_installed({"sample": {"source": "harness+public", "entry_point": "sample"}})
    plugin = manager.workspace / "plugins/cli-app-sample"
    skill = plugin / "skills/cli-app-sample/SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text(
        '<!-- nanobot-cli-app-note -->\nUse the `run_cli_app` tool with `name="sample"`.\n', encoding="utf-8",
    )
    (plugin / "plugin.json").write_text(json.dumps({
        "$schema": AGENT_PLUGIN_SCHEMA, "name": "cli-app-sample", "version": "1",
    }), encoding="utf-8")
    return skill


def test_detach_preserves_an_independently_extended_plugin(manager: CliAppManager, generated_skill: Path) -> None:
    manifest = generated_skill.parents[2] / "plugin.json"
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["extensions"] = {"dev.nanobot": {"displayName": "Custom plugin"}}
    manifest.write_text(json.dumps(data), encoding="utf-8")
    manager.detach("sample")
    assert manager.installed_names() == []
    assert generated_skill.exists() and manifest.exists()


def test_detach_preserves_edits_to_generated_skill(manager: CliAppManager, generated_skill: Path) -> None:
    edited = generated_skill.read_bytes() + b"\nKeep my custom instructions.\n"
    generated_skill.write_bytes(edited)
    manager.detach("sample")
    assert not generated_skill.exists()
    backup, = manager.workspace.glob(".cli-app-sample-detached-*/SKILL.md")
    assert backup.read_bytes() == edited
    assert backup.with_name("plugin.json").is_file()
