from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.skills import SkillsLoader
from nanobot.apps.cli import service as cli_service
from nanobot.apps.cli.service import CliAppError, CliAppManager, CliAppsRuntimeConfig

_HYPERFRAMES = {
    "name": "hyperframes",
    "display_name": "HyperFrames",
    "version": "latest",
    "description": "HTML-to-MP4 motion graphics CLI",
    "category": "video",
    "package_manager": "npm",
    "npm_package": "hyperframes",
    "install_cmd": "npm install -g hyperframes",
    "entry_point": "hyperframes",
    "logo_url": "https://raw.githubusercontent.com/heygen-com/hyperframes/main/assets/logo.png",
    "brand_color": "#111827",
    "skill_md": "skills/hyperframes/SKILL.md",
}
_REGISTRY = {"meta": {"updated": "2026-05-29"}, "clis": [_HYPERFRAMES]}
# The pre-pause receipt did not include npm_package.
_RECEIPT = {"entry_point": "hyperframes", "source": "extensions", "strategy": "npm"}


@pytest.fixture
def manager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> CliAppManager:
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: tmp_path / "config/config.json")
    monkeypatch.setattr(cli_service, "get_runtime_subdir", lambda _name: tmp_path / "data")
    monkeypatch.setattr(httpx, "get", lambda *a, **kw: pytest.fail("unexpected HTTP request"))
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return CliAppManager(workspace=workspace, runtime=CliAppsRuntimeConfig(install_timeout=5, run_timeout=5))


def _write_cache(manager: CliAppManager, registry: dict = _REGISTRY) -> None:
    manager.data_dir.mkdir(parents=True, exist_ok=True)
    manager._cache_path("extensions").write_text(
        json.dumps({"_cached_at": time.time(), "data": registry}), encoding="utf-8",
    )


def test_payload_extension_catalog_manifest_and_enrichment(manager: CliAppManager, monkeypatch: pytest.MonkeyPatch) -> None:
    _write_cache(manager)
    monkeypatch.setattr(cli_service.shutil, "which", lambda command: None)
    payload = manager.payload()
    assert payload["catalog_updated_at"] == "2026-05-29"
    app, = payload["apps"]
    assert app["name"] == "hyperframes" and app["source"] == "extensions"
    assert app["install_supported"] and not app["installed"]
    manifest = app["manifest"]
    assert manifest["schema"] == "agent-app.v1" and manifest["id"] == app["name"]
    assert manifest["source"] == manifest["trust"]["registry"] == "nanobot-extension"
    assert manifest["trust"]["review_status"] == "catalog_entry"
    assert manifest["capabilities"][0] == {
        "type": "cli", "entry_point": "hyperframes", "package": {"manager": "npm", "name": "hyperframes"},
    }
    assert manifest["install"]["verification"] == ["entry_point_available"]
    assert "entry_point_absent" in manifest["remove"]["verification"]

    manager._save_installed({"hyperframes": _RECEIPT})
    monkeypatch.setattr(cli_service.shutil, "which", lambda command: "/bin/hyperframes")
    installed, = manager.installed_payload()["apps"]
    assert installed["status"] == "installed" and not installed["local_only"]
    for key in ("display_name", "category", "description", "brand_color", "logo_url", "entry_point"):
        assert installed[key] == _HYPERFRAMES[key]


def test_catalog_cache_modes_and_freshness(manager: CliAppManager, monkeypatch: pytest.MonkeyPatch) -> None:
    empty = {"apps": [], "installed_count": 0, "catalog_updated_at": None}
    assert manager.payload(cache_only=True) == empty
    assert not manager.catalog_cache_fresh()

    def offline(url: str, **kwargs):
        assert url == cli_service.NANOBOT_EXTENSION_REGISTRY_URL
        raise httpx.ConnectError("network unavailable")

    monkeypatch.setattr(httpx, "get", offline)
    assert manager.payload() == empty
    _write_cache(manager)
    assert manager.payload(force_refresh=True) == manager.payload(cache_only=True)
    _write_cache(manager, {"clis": []})
    assert manager.catalog_cache_fresh()
    monkeypatch.setattr(cli_service, "_now", lambda: time.time() + manager.runtime.catalog_ttl_seconds)
    assert not manager.catalog_cache_fresh()


@pytest.mark.asyncio
async def test_async_refresh_offloads_cache_io_and_preserves_last_good_cache(
    manager: CliAppManager, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _write_cache(manager, {"clis": []})
    loop_thread = threading.get_ident()
    io_threads: list[tuple[str, int]] = []
    network_threads: list[int] = []
    real_cached_registry = manager._cached_registry
    real_write = cli_service._write_json
    real_client = httpx.AsyncClient

    def read(path: Path):
        io_threads.append(("read", threading.get_ident()))
        return real_cached_registry(path)

    def write(path: Path, data: dict) -> None:
        io_threads.append(("write", threading.get_ident()))
        real_write(path, data)

    async def respond(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == cli_service.NANOBOT_EXTENSION_REGISTRY_URL
        network_threads.append(threading.get_ident())
        await asyncio.sleep(0)
        if len(network_threads) == 1:
            return httpx.Response(200, json=_REGISTRY)
        raise httpx.ConnectError("offline registry", request=request)

    monkeypatch.setattr(manager, "_cached_registry", read)
    monkeypatch.setattr(cli_service, "_write_json", write)
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    await manager.refresh_catalog_cache(force_refresh=True)
    await manager.refresh_catalog_cache(force_refresh=True)
    cache = manager._cache_path("extensions")
    assert json.loads(cache.read_text(encoding="utf-8"))["data"] == _REGISTRY
    assert not list(cache.parent.glob(f".{cache.name}.*.tmp"))
    assert network_threads == [loop_thread, loop_thread]
    assert [operation for operation, _ in io_threads] == ["read", "write", "read"]
    assert all(thread != loop_thread for _, thread in io_threads), io_threads


@pytest.mark.parametrize("recipe", [
    {"install_cmd": "pip install example"},
    {"package_manager": "pip", "install_cmd": "python3 -m pip install example"},
    {"package_manager": "uv", "install_cmd": "uv tool install example"},
    {"package_manager": "brew", "install_cmd": "brew install example"},
    {"package_manager": "bundled", "detect_cmd": "example"},
    {"package_manager": "npm", "install_cmd": "npm install -g example"},
    {"package_manager": "npm", "npm_package": "--help"},
    {"package_manager": "npm", "npm_package": "../example"},
    {"package_manager": "npm", "npm_package": "example", "install_cmd": "npm install -g example | sh"},
])
def test_catalog_rejects_unsupported_recipes(
    manager: CliAppManager, monkeypatch: pytest.MonkeyPatch, recipe: dict,
) -> None:
    app = {"name": "example", "entry_point": "example", **recipe}
    _write_cache(manager, {"clis": [app]})
    monkeypatch.setattr(manager, "_run_argv", lambda *a, **kw: pytest.fail("unexpected package operation"))
    row, = manager.payload()["apps"]
    assert not row["install_supported"] and not row["manifest"]["install"]["supported"]
    with pytest.raises(CliAppError, match="unsupported"):
        manager.install("example")
    assert not manager.installed_path.exists()


def test_desktop_cli_apps_bundled_package_restrictions(
    manager: CliAppManager, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "prefix", str(tmp_path))
    (tmp_path / "nanobot-application").touch()
    monkeypatch.setattr(manager, "_run_argv", lambda *a, **kw: pytest.fail("ran a package manager"))
    app = {"name": "sample", "entry_point": "sample", "package_manager": "uv", "install_cmd": "uv pip install sample"}
    _write_cache(manager, {"clis": [app]})
    with pytest.raises(CliAppError, match="unsupported"):
        manager.install("sample")
    manager._save_installed({"sample": {"entry_point": "sample", "source": "harness", "strategy": "pip"}})
    with pytest.raises(CliAppError, match="managed locally"):
        manager.update("sample")
    assert manager.uninstall("sample")["last_action"]["verification"] == ["state_absent"]


@pytest.fixture
def npm_calls(manager: CliAppManager, monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    _write_cache(manager)
    calls: list[list[str]] = []

    def run(argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
        assert timeout == 5
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 0, stdout="ok", stderr="")

    monkeypatch.setattr(manager, "_run_argv", run)
    monkeypatch.setattr(cli_service.shutil, "which", lambda command: "/bin/npm" if command == "npm" else None)
    return calls


def test_npm_install_update_and_remove(
    manager: CliAppManager, npm_calls: list[list[str]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fetch(url: str, **kwargs) -> httpx.Response:
        request = httpx.Request("GET", url)
        if url == cli_service.NANOBOT_EXTENSION_REGISTRY_URL:
            return httpx.Response(200, request=request, json=_REGISTRY)
        assert url == f"{cli_service.NANOBOT_EXTENSION_RAW_BASE}/skills/hyperframes/SKILL.md"
        return httpx.Response(200, request=request, text="---\nname: hyperframes\ndescription: Video\n---\n# Video\n")

    monkeypatch.setattr(httpx, "get", fetch)
    legacy = manager.workspace / "skills/cli-app-hyperframes/SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_text("legacy", encoding="utf-8")
    with pytest.raises(CliAppError, match="not found"):
        manager.install("missing")
    action = manager.install("hyperframes")["last_action"]
    assert action["ok"] and action["installed"] and "state_recorded" in action["verification"]
    installed = json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]["hyperframes"]
    assert installed.items() >= _RECEIPT.items()
    assert installed["npm_package"] == "hyperframes" and installed["display_name"] == "HyperFrames"
    plugin = manager.workspace / "plugins/cli-app-hyperframes"
    skill = plugin / "skills/cli-app-hyperframes/SKILL.md"
    manifest = json.loads((plugin / "plugin.json").read_text(encoding="utf-8"))
    assert (manifest["name"], manifest["version"]) == ("cli-app-hyperframes", "latest")
    content = skill.read_text(encoding="utf-8")
    assert "name: cli-app-hyperframes" in content and "# Video" in content
    assert 'run_cli_app` tool with `name="hyperframes"' in content
    assert SkillsLoader(manager.workspace).load_skill("cli-app-hyperframes") is not None
    assert not legacy.exists()
    assert manager.update("hyperframes")["last_action"]["ok"]
    removed = manager.uninstall("hyperframes")["last_action"]
    assert removed["ok"] and removed["removed"] and "entry_point_absent" in removed["verification"]
    assert not plugin.exists() and not manager.installed_names()
    assert not list(manager.data_dir.glob(".installed.json.*.tmp"))
    assert npm_calls == [
        ["/bin/npm", "install", "-g", "hyperframes"],
        ["/bin/npm", "install", "-g", "hyperframes@latest"],
        ["/bin/npm", "uninstall", "-g", "hyperframes"],
    ]


def test_refresh_cannot_switch_the_package_for_an_existing_install(
    manager: CliAppManager, npm_calls: list[list[str]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager._save_installed({"hyperframes": {**_RECEIPT, "npm_package": "hyperframes"}})
    changed = {**_HYPERFRAMES, "npm_package": "other", "install_cmd": "npm install -g other"}

    def refresh(url: str, **kwargs) -> httpx.Response:
        assert url == cli_service.NANOBOT_EXTENSION_REGISTRY_URL
        return httpx.Response(200, request=httpx.Request("GET", url), json={"clis": [changed]})

    monkeypatch.setattr(httpx, "get", refresh)
    with pytest.raises(CliAppError, match="managed locally"):
        manager.update("hyperframes")
    assert manager.payload()["apps"][0]["local_only"]
    assert manager.uninstall("hyperframes")["last_action"]["verification"] == ["state_absent"]
    assert not npm_calls


def test_preinstalled_cli_is_recorded_without_reinstalling(
    manager: CliAppManager, npm_calls: list[list[str]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert not manager.payload()["apps"][0]["available"]
    monkeypatch.setattr(cli_service.shutil, "which", lambda command: f"/bin/{command}")
    monkeypatch.setattr(manager, "_fetch_skill_content", lambda app: None)
    payload = manager.install("hyperframes")
    assert payload["apps"][0]["status"] == "installed"
    assert "entry_point_available" in payload["last_action"]["verification"]
    assert manager._load_installed()["hyperframes"]["entry_point_path"] == "/bin/hyperframes"
    assert payload["apps"][0]["local_only"]
    assert manager.uninstall("hyperframes")["last_action"]["removed"]
    assert not npm_calls


def test_install_npm_recovery_after_stale_directory(
    manager: CliAppManager, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _write_cache(manager)
    root = tmp_path / "global"
    stale_package = root / "hyperframes"
    stale_temp = root / ".hyperframes-broken"
    stale_package.mkdir(parents=True)
    stale_temp.mkdir()
    attempts = 0

    def run(argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
        nonlocal attempts
        if argv == ["/bin/npm", "root", "-g"]:
            return subprocess.CompletedProcess(argv, 0, stdout=str(root), stderr="")
        assert argv == ["/bin/npm", "install", "-g", "hyperframes"]
        attempts += 1
        if attempts == 1:
            return subprocess.CompletedProcess(argv, 1, stdout="", stderr="npm error ENOTEMPTY\nnpm error syscall rename")
        return subprocess.CompletedProcess(argv, 0, stdout="ok", stderr="")

    monkeypatch.setattr(manager, "_run_argv", run)
    monkeypatch.setattr(manager, "_fetch_skill_content", lambda app: None)
    monkeypatch.setattr(cli_service.shutil, "which", lambda command: "/bin/npm" if command == "npm" else None)
    assert manager.install("hyperframes")["last_action"]["ok"]
    assert attempts == 2 and not stale_package.exists() and not stale_temp.exists()


@pytest.mark.parametrize("remaining", ["path", "recorded", "none"])
def test_uninstall_checks_the_recorded_executable_before_removing_state(
    manager: CliAppManager, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, npm_calls: list[list[str]], remaining: str,
) -> None:
    receipt = _RECEIPT.copy()
    if remaining == "recorded":
        executable = tmp_path / "hyperframes"
        executable.touch()
        receipt["entry_point_path"] = str(executable)
    if remaining == "path":
        monkeypatch.setattr(cli_service.shutil, "which", lambda command: f"/bin/{command}")
    manager._save_installed({"hyperframes": receipt})
    action = manager.uninstall("hyperframes")["last_action"]
    assert npm_calls == [["/bin/npm", "uninstall", "-g", "hyperframes"]]
    if remaining == "none":
        assert action["removed"] and not manager.installed_names()
    else:
        assert not action["ok"] and not action["removed"] and action["still_available"]
        assert action["verification_failed"] == ["entry_point_absent"]
        assert "kept it installed" in action["message"]
        assert manager._load_installed() == {"hyperframes": receipt}


@pytest.mark.parametrize("url", [
    "https://example.com/SKILL.md", "skills/../evil/SKILL.md",
    "https://raw.githubusercontent.com/HKUDS/CLI-Anything/main/skills/cli-anything-gimp/SKILL.md",
])
def test_skill_fetch_rejects_untrusted_sources(manager: CliAppManager, url: str) -> None:
    assert manager._fetch_skill_content({"name": "example", "skill_md": url}) is None


def test_mentions_and_legacy_skill_aliases(manager: CliAppManager) -> None:
    manager._save_installed({
        "unimol_tools": {"entry_point": "unimol-tools", "source": "harness"},
        "hyperframes": _RECEIPT,
    })
    mentions = manager.mentioned_installed_apps("@hyperframes @missing @UNIMOL_TOOLS @hyperframes")
    assert [app["name"] for app in mentions] == ["hyperframes", "unimol_tools"]
    assert mentions[1] == {
        "name": "unimol_tools", "entry_point": "unimol-tools", "source": "harness", "tool": "run_cli_app",
        "skill": "plugins/cli-app-unimol-tools/skills/cli-app-unimol-tools/SKILL.md",
    }
    manager.install_skill({"name": "unimol_tools", "entry_point": "unimol-tools"})
    agent_plugins.set_agent_plugin_enabled(manager.workspace, "cli-app-unimol-tools", True)
    loader = SkillsLoader(manager.workspace)
    assert loader.get_explicitly_invoked_skills("Use $cli-app-unimol_tools") == ["cli-app-unimol-tools"]
    assert loader.load_skill("cli-app-unimol_tools") is not None
    disabled = SkillsLoader(manager.workspace, disabled_skills={"cli-app-unimol_tools"})
    assert "cli-app-unimol-tools" not in {s["name"] for s in disabled.list_skills(filter_unavailable=False)}
    legacy = manager.workspace / "skills/cli-app-unimol_tools/SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_text("# Legacy Uni-Mol\n", encoding="utf-8")
    manager.remove_skill("unimol_tools")
    assert not legacy.exists()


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
