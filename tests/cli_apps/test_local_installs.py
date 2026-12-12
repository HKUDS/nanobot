from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import httpx
import pytest

from nanobot.apps.cli.service import NANOBOT_EXTENSION_REGISTRY_URL, CliAppError, CliAppManager
from nanobot.webui import cli_apps_api


@pytest.fixture
def manager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> CliAppManager:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("PATH", str(Path(sys.executable).parent) + os.pathsep + os.environ.get("PATH", ""))
    return CliAppManager(workspace=workspace, data_dir=tmp_path / "data")


def _cache(manager: CliAppManager, source: str, *rows: dict[str, str]) -> None:
    manager.data_dir.mkdir(exist_ok=True)
    manager._cache_path(source).write_text(
        json.dumps({"_cached_at": time.time(), "data": {"clis": rows}}), encoding="utf-8",
    )


@pytest.mark.asyncio
async def test_only_extensions_are_discovered_and_refreshed(manager: CliAppManager, monkeypatch: pytest.MonkeyPatch) -> None:
    for source in ("harness", "public"):
        _cache(manager, source, {"name": source, "entry_point": "old"})
    assert manager.payload(cache_only=True)["apps"] == []
    calls: list[str] = []

    def fetch(url: str, **kwargs: object) -> httpx.Response:
        calls.append(url)
        return httpx.Response(200, request=httpx.Request("GET", url), json={"clis": [{"name": "hyperframes"}]})

    async def refresh(client: httpx.AsyncClient, url: str) -> httpx.Response:
        return fetch(url)

    monkeypatch.setattr(httpx, "get", fetch)
    monkeypatch.setattr(httpx.AsyncClient, "get", refresh)
    manager.payload(force_refresh=True)
    await manager.refresh_catalog_cache(force_refresh=True)
    assert calls == [NANOBOT_EXTENSION_REGISTRY_URL] * 2
    reopened = CliAppManager(workspace=manager.workspace, data_dir=manager.data_dir)
    assert [row["name"] for row in reopened.payload(cache_only=True)["apps"]] == ["hyperframes"]
    with pytest.raises(CliAppError, match="not found"):
        reopened.install("public")


def test_installed_cli_survives_offline_without_a_catalog(manager: CliAppManager, monkeypatch: pytest.MonkeyPatch) -> None:
    command = Path(sys.executable).name
    manager._save_installed({"sample": {"source": "harness", "entry_point": command, "strategy": "pip"}})
    manager.install_skill({"name": "sample", "entry_point": command})
    monkeypatch.setattr(httpx, "get", lambda *a, **kw: pytest.fail("local operations must not refresh any feed"))
    assert manager.mentioned_installed_apps("@sample")[0]["entry_point"] == command
    assert "exited 0" in manager.run("sample", ["--version"])
    assert manager.test("sample")["last_action"]["ok"]
    row, = manager.payload(cache_only=True)["apps"]
    assert row["local_only"] and row["installed"] and not row["install_supported"]
    assert row["manifest"]["trust"]["level"] == "local"
    with pytest.raises(CliAppError, match="managed locally"):
        manager.update("sample")
    assert manager.uninstall("sample")["last_action"]["removed"]
    assert manager.installed_names() == []
    assert not (manager.workspace / "plugins/cli-app-sample/skills/cli-app-sample/SKILL.md").exists()


@pytest.mark.parametrize(("name", "command", "receipt"), [
    ("SAMPLE", "other", {"source": "public", "strategy": "npm"}),
    ("sample", "saved-command", {"source": "public", "strategy": "npm"}),
    ("sample", "saved-command", {"source": "extensions", "strategy": "pip"}),
    ("sample", "saved-command", {"source": "extensions"}),
])
def test_extension_cannot_take_over_an_older_install(
    manager: CliAppManager, monkeypatch: pytest.MonkeyPatch, name: str, command: str, receipt: dict[str, str],
) -> None:
    app = {"name": name, "entry_point": command, "package_manager": "npm", "npm_package": "sample"}
    _cache(manager, "extensions", app, {"name": "hyperframes"})
    manager._save_installed({"sample": {**receipt, "entry_point": "saved-command"}})
    monkeypatch.setattr(httpx, "get", lambda *a, **kw: pytest.fail("unexpected refresh"))
    rows = {row["name"]: row for row in manager.payload(cache_only=True)["apps"]}
    assert set(rows) == {"sample", "hyperframes"}
    assert rows["sample"]["local_only"] and rows["sample"]["entry_point"] == "saved-command"
    assert manager.installed_payload()["apps"][0]["entry_point"] == "saved-command"
    monkeypatch.setattr(manager, "_run_argv", lambda *a, **kw: pytest.fail("not a managed package"))
    for action in (manager.install, manager.update):
        with pytest.raises(CliAppError):
            action(name)
    assert manager.uninstall(name)["last_action"]["removed"]


def test_incomplete_record_can_be_detached_without_deleting_other_files(manager: CliAppManager) -> None:
    manager._save_installed({"sample": {"strategy": "npm"}})
    unrelated = manager.workspace / "plugins/cli-app-sample/notes.txt"
    unrelated.parent.mkdir(parents=True)
    unrelated.write_text("keep", encoding="utf-8")
    row, = manager.payload(cache_only=True)["apps"]
    assert row["status"] == "missing" and row["local_only"]
    with pytest.raises(CliAppError, match="entry point"):
        manager.run("sample")
    assert manager.uninstall("sample")["last_action"]["removed"]
    assert unrelated.read_text(encoding="utf-8") == "keep"


def test_detach_preserves_an_independently_extended_plugin(manager: CliAppManager) -> None:
    manager._save_installed({"sample": {"source": "harness+public", "entry_point": "sample"}})
    skill = manager.install_skill({"name": "sample", "entry_point": "sample"})
    manifest = skill.parents[2] / "plugin.json"
    data = json.loads(manifest.read_text(encoding="utf-8"))
    data["extensions"] = {"dev.nanobot": {"displayName": "Custom plugin"}}
    manifest.write_text(json.dumps(data), encoding="utf-8")
    manager.uninstall("sample")
    assert manager.installed_names() == []
    assert skill.exists() and manifest.exists()


def test_detach_preserves_edits_to_generated_skill(manager: CliAppManager) -> None:
    manager._save_installed({"sample": {"source": "public", "entry_point": "sample"}})
    skill = manager.install_skill({"name": "sample", "entry_point": "sample"})
    edited = skill.read_bytes() + b"\nKeep my custom instructions.\n"
    skill.write_bytes(edited)
    manager.uninstall("sample")
    assert not skill.exists()
    backup, = manager.workspace.glob(".cli-app-sample-detached-*/SKILL.md")
    assert backup.read_bytes() == edited
    assert backup.with_name("plugin.json").is_file()


def test_detach_never_uninstalls_after_catalog_refresh(manager: CliAppManager, monkeypatch: pytest.MonkeyPatch) -> None:
    manager._save_installed({"hyperframes": {"source": "extensions", "entry_point": "hyperframes", "strategy": "npm"}})
    assert manager.payload(cache_only=True)["apps"][0]["local_only"]
    _cache(manager, "extensions", {
        "name": "hyperframes", "entry_point": "hyperframes", "package_manager": "npm", "npm_package": "hyperframes",
    })
    assert not manager.payload(cache_only=True)["apps"][0]["local_only"]
    monkeypatch.setattr(cli_apps_api, "_manager", lambda: manager)
    monkeypatch.setattr(manager, "_run_argv", lambda *a, **kw: pytest.fail("must not run npm"))
    result = cli_apps_api.cli_apps_action("detach", {"name": ["hyperframes"]})
    assert result["last_action"]["removed"] and manager.installed_names() == []
