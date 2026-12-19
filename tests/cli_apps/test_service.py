from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.skills import SkillsLoader
from nanobot.apps.cli import service as cli_service
from nanobot.apps.cli.service import CliAppError, CliAppManager, CliAppsRuntimeConfig


@pytest.fixture(autouse=True)
def _isolate_plugin_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(agent_plugins, "get_config_path", lambda: tmp_path / "config/config.json")


def _case_dir(tmp_path: Path, name: str) -> Path:
    path = tmp_path / name
    path.mkdir(parents=True, exist_ok=True)
    return path


def _write_cache(path: Path, registry: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"_cached_at": time.time(), "data": registry}),
        encoding="utf-8",
    )


def _manager(base_dir: Path) -> CliAppManager:
    workspace = base_dir / "workspace"
    workspace.mkdir()
    return CliAppManager(
        workspace=workspace,
        data_dir=base_dir / "data",
        runtime=CliAppsRuntimeConfig(catalog_ttl_seconds=3600, install_timeout=5, run_timeout=5),
    )


def _seed_catalog(manager: CliAppManager) -> None:
    harness = {
        "meta": {"updated": "2026-04-16"},
        "clis": [
            {
                "name": "gimp",
                "display_name": "GIMP",
                "version": "1.0.0",
                "description": "Image editing",
                "category": "image",
                "requires": "Python 3.10+",
                "install_cmd": "pip install cli-anything-gimp",
                "entry_point": "cli-anything-gimp",
                "skill_md": "skills/cli-anything-gimp/SKILL.md",
            }
        ],
    }
    public = {
        "meta": {"updated": "2026-04-18"},
        "clis": [
            {
                "name": "gimp",
                "display_name": "GIMP",
                "description": "Public duplicate entry",
            },
            {
                "name": "jimeng",
                "display_name": "Jimeng",
                "version": "latest",
                "description": "Script install",
                "category": "ai",
                "install_strategy": "script",
                "install_cmd": "curl -fsSL https://example.invalid/install.sh | bash",
                "entry_point": "dreamina",
            },
            {
                "name": "feishu",
                "display_name": "Feishu/Lark CLI",
                "version": "latest",
                "description": "Official Lark CLI",
                "category": "communication",
                "package_manager": "npm",
                "npm_package": "@larksuite/cli",
                "install_cmd": "npm install -g @larksuite/cli",
                "entry_point": "lark-cli",
            },
            {
                "name": "dify-workflow",
                "display_name": "Dify Workflow",
                "version": "latest",
                "description": "Run Dify workflows",
                "category": "ai",
                "install_cmd": "pip install cli-anything-dify-workflow",
                "entry_point": "cli-anything-dify-workflow",
            },
            {
                "name": "shopify",
                "display_name": "Shopify CLI",
                "version": "latest",
                "description": "Shopify",
                "category": "web",
                "package_manager": "npm",
                "npm_package": "@shopify/cli",
                "install_cmd": "npm install -g @shopify/cli",
                "entry_point": "shopify",
            },
            {
                "name": "clibrowser",
                "display_name": "clibrowser",
                "version": "latest",
                "description": "Cargo install",
                "category": "web",
                "install_cmd": "cargo install --git https://example.invalid/clibrowser.git",
                "entry_point": "clibrowser",
            },
            {
                "name": "suno",
                "display_name": "Suno CLI",
                "version": "latest",
                "description": "python3 pip install",
                "category": "music",
                "package_manager": "pip",
                "install_strategy": "command",
                "install_cmd": "python3 -m pip install git+https://example.invalid/suno-cli.git",
                "uninstall_cmd": "python3 -m pip uninstall -y suno-cli",
                "entry_point": "suno",
            },
        ],
    }
    _write_cache(manager._cache_path("harness"), harness)
    _write_cache(manager._cache_path("public"), public)
    _write_cache(manager._cache_path("extensions"), {"meta": {}, "clis": []})


def test_payload_catalog_merge_branding_extensions_and_enrichment(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Merge harness+public catalog, manifest schema, logos, and unsupported installs.
    manager = _manager(_case_dir(tmp_path, "merge"))
    _seed_catalog(manager)
    payload = manager.payload()

    assert payload["catalog_updated_at"] == "2026-04-18"
    apps = {app["name"]: app for app in payload["apps"]}
    assert set(apps) == {
        "clibrowser",
        "dify-workflow",
        "feishu",
        "gimp",
        "jimeng",
        "shopify",
        "suno",
    }
    assert apps["gimp"]["install_supported"] is True
    assert apps["gimp"]["source"] == "harness+public"
    assert apps["gimp"]["description"] == "Public duplicate entry"
    assert apps["feishu"]["description"] == "Lark CLI"
    assert apps["feishu"]["manifest"]["description"] == "Lark CLI"
    assert apps["clibrowser"]["install_supported"] is False
    assert apps["jimeng"]["install_supported"] is False
    assert apps["suno"]["install_supported"] is True
    assert apps["gimp"]["logo_url"]
    gimp_manifest = apps["gimp"]["manifest"]
    assert gimp_manifest["schema"] == "agent-app.v1"
    assert gimp_manifest["id"] == "gimp"
    assert gimp_manifest["source"] == "cli-anything:harness+public"
    assert gimp_manifest["capabilities"][0]["type"] == "cli"
    assert gimp_manifest["capabilities"][0]["entry_point"] == "cli-anything-gimp"
    assert gimp_manifest["install"]["verification"] == ["entry_point_available"]
    assert "entry_point_absent" in gimp_manifest["remove"]["verification"]
    assert gimp_manifest["trust"]["review_status"] == "catalog_entry"
    assert apps["dify-workflow"]["logo_url"] == "https://cdn.simpleicons.org/dify/155EEF"
    assert apps["feishu"]["logo_url"] == (
        "https://www.google.com/s2/favicons?domain=larksuite.com&sz=64"
    )
    assert apps["jimeng"]["logo_url"] == "https://cdn.simpleicons.org/bytedance/3C8CFF"
    assert apps["clibrowser"]["logo_url"] == (
        "https://www.google.com/s2/favicons?domain=github.com/allthingssecurity/clibrowser&sz=64"
    )

    # Installed payload enriches apps from cached catalog.
    with monkeypatch.context() as mp:
        manager._save_installed({
            "gimp": {
                "entry_point": "installed-gimp",
                "source": "harness",
                "strategy": "pip",
            }
        })
        mp.setattr(
            "nanobot.apps.cli.service.shutil.which",
            lambda entry_point: "/bin/installed-gimp" if entry_point == "installed-gimp" else None,
        )
        installed_app = manager.installed_payload()["apps"][0]
        assert installed_app["name"] == "gimp"
        assert installed_app["entry_point"] == "installed-gimp"
        assert installed_app["source"] == "harness"
        assert installed_app["status"] == "installed"
        assert installed_app["display_name"] == "GIMP"
        assert installed_app["category"] == "image"
        assert installed_app["description"] == "Public duplicate entry"
        assert installed_app["brand_color"] == "#5C5543"
        assert installed_app["logo_url"] == "https://cdn.simpleicons.org/gimp/5C5543"

    # Official domain favicon for AnyGen.
    anygen_mgr = _manager(_case_dir(tmp_path, "anygen"))
    _write_cache(anygen_mgr._cache_path("harness"), {"meta": {"updated": "2026-04-16"}, "clis": []})
    _write_cache(
        anygen_mgr._cache_path("public"),
        {
            "meta": {"updated": "2026-04-18"},
            "clis": [
                {
                    "name": "anygen",
                    "display_name": "AnyGen",
                    "description": "Generate docs, slides, websites and more via AnyGen cloud API",
                    "category": "generation",
                    "install_cmd": "pip install cli-anything-anygen",
                    "entry_point": "cli-anything-anygen",
                }
            ],
        },
    )
    _write_cache(anygen_mgr._cache_path("extensions"), {"meta": {}, "clis": []})
    anygen_app = anygen_mgr.payload()["apps"][0]
    assert anygen_app["name"] == "anygen"
    assert anygen_app["logo_url"] == "https://www.google.com/s2/favicons?domain=anygen.io&sz=64"

    # Brand color and logo resolution for obsidian-agent-cli.
    obsidian_mgr = _manager(_case_dir(tmp_path, "obsidian"))
    _write_cache(
        obsidian_mgr._cache_path("harness"),
        {
            "meta": {"updated": "2026-07-14"},
            "clis": [
                {
                    "name": "obsidian-agent-cli",
                    "display_name": "Obsidian CLI",
                    "description": "Obsidian automation",
                    "category": "productivity",
                    "entry_point": "obsidian-agent",
                }
            ],
        },
    )
    _write_cache(obsidian_mgr._cache_path("public"), {"meta": {}, "clis": []})
    _write_cache(obsidian_mgr._cache_path("extensions"), {"meta": {}, "clis": []})
    obsidian_app = obsidian_mgr.payload()["apps"][0]
    assert obsidian_app["brand_color"] == "#7C3AED"
    assert obsidian_app["logo_url"] == "https://cdn.simpleicons.org/obsidian/7C3AED"

    # Nanobot extension registry integration.
    ext_mgr = _manager(_case_dir(tmp_path, "extensions"))
    _write_cache(ext_mgr._cache_path("harness"), {"meta": {"updated": "2026-04-16"}, "clis": []})
    _write_cache(ext_mgr._cache_path("public"), {"meta": {"updated": "2026-04-18"}, "clis": []})
    _write_cache(
        ext_mgr._cache_path("extensions"),
        {
            "meta": {"updated": "2026-05-29"},
            "clis": [
                {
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
            ],
        },
    )
    ext_payload = ext_mgr.payload()
    assert ext_payload["catalog_updated_at"] == "2026-05-29"
    ext_app = ext_payload["apps"][0]
    assert ext_app["name"] == "hyperframes"
    assert ext_app["source"] == "extensions"
    assert ext_app["logo_url"] == "https://raw.githubusercontent.com/heygen-com/hyperframes/main/assets/logo.png"
    assert ext_app["brand_color"] == "#111827"
    assert ext_app["install_supported"] is True
    assert ext_app["manifest"]["source"] == "nanobot-extension"
    assert ext_app["manifest"]["trust"]["registry"] == "nanobot-extension"

    # Optional extension registry failure does not break payload.
    with monkeypatch.context() as mp:
        opt_mgr = _manager(_case_dir(tmp_path, "optional_fail"))
        _write_cache(
            opt_mgr._cache_path("harness"),
            {
                "meta": {"updated": "2026-04-16"},
                "clis": [
                    {
                        "name": "gimp",
                        "display_name": "GIMP",
                        "description": "Image editing",
                        "install_cmd": "pip install cli-anything-gimp",
                        "entry_point": "cli-anything-gimp",
                    }
                ],
            },
        )
        _write_cache(opt_mgr._cache_path("public"), {"meta": {"updated": "2026-04-18"}, "clis": []})

        def fail_get(*args, **kwargs):
            raise RuntimeError("network unavailable")

        mp.setattr("nanobot.apps.cli.service.httpx.get", fail_get)
        opt_payload = opt_mgr.payload()
        assert opt_payload["catalog_updated_at"] == "2026-04-18"
        assert [app["name"] for app in opt_payload["apps"]] == ["gimp"]


def test_catalog_cache_modes_freshness_and_async_fetch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def no_network(*args, **kwargs):
        raise AssertionError("network should not be used")

    # Cache-only with warm cache does not fetch.
    with monkeypatch.context() as mp:
        warm_mgr = _manager(_case_dir(tmp_path, "warm"))
        _seed_catalog(warm_mgr)
        mp.setattr("nanobot.apps.cli.service.httpx.get", no_network)
        payload = warm_mgr.payload(cache_only=True)
        assert payload["catalog_updated_at"] == "2026-04-18"
        assert {app["name"] for app in payload["apps"]} >= {"gimp", "feishu"}
        assert warm_mgr.catalog_cache_fresh() is True

    # Cache-only without cache returns empty.
    with monkeypatch.context() as mp:
        empty_mgr = _manager(_case_dir(tmp_path, "empty"))
        mp.setattr("nanobot.apps.cli.service.httpx.get", no_network)
        payload = empty_mgr.payload(cache_only=True)
        assert payload == {"apps": [], "installed_count": 0, "catalog_updated_at": None}
        assert empty_mgr.catalog_cache_fresh() is False

    # catalog_cache_fresh can include optional sources.
    opt_mgr = _manager(_case_dir(tmp_path, "freshness"))
    _write_cache(opt_mgr._cache_path("harness"), {"meta": {"updated": "2026-04-16"}, "clis": []})
    _write_cache(opt_mgr._cache_path("public"), {"meta": {"updated": "2026-04-18"}, "clis": []})
    assert opt_mgr.catalog_cache_fresh() is True
    assert opt_mgr.catalog_cache_fresh(include_optional=True) is False

    # Async registry fetch offloads cache I/O and preserves fallback on offline error.
    with monkeypatch.context() as mp:
        async_mgr = _manager(_case_dir(tmp_path, "async_fetch"))
        cache_path = async_mgr._cache_path("harness")
        _write_cache(cache_path, {"meta": {"updated": "old"}, "clis": []})
        fetched = {"meta": {"updated": "2026-10-17"}, "clis": [{"name": "gimp"}]}
        loop_thread = threading.get_ident()
        io_threads: list[tuple[str, int]] = []
        network_threads: list[int] = []
        real_cached_registry = async_mgr._cached_registry
        real_write = cli_service._write_json
        real_client = httpx.AsyncClient

        def read(path: Path):
            io_threads.append(("read", threading.get_ident()))
            return real_cached_registry(path)

        def write(path: Path, data: dict) -> None:
            io_threads.append(("write", threading.get_ident()))
            real_write(path, data)

        async def respond(request: httpx.Request) -> httpx.Response:
            network_threads.append(threading.get_ident())
            await asyncio.sleep(0)
            if len(network_threads) == 1:
                return httpx.Response(200, json=fetched)
            raise httpx.ConnectError("offline registry", request=request)

        def no_sync_network(*args, **kwargs):
            raise AssertionError("registry refresh must keep asynchronous HTTP")

        mp.setattr(async_mgr, "_cached_registry", read)
        mp.setattr(cli_service, "_write_json", write)
        mp.setattr(cli_service.httpx, "get", no_sync_network)
        mp.setattr(
            cli_service.httpx, "AsyncClient",
            lambda **kwargs: real_client(transport=httpx.MockTransport(respond), **kwargs),
        )

        async def check() -> None:
            url = "https://registry.invalid/catalog.json"
            assert await async_mgr._fetch_registry_async(url, cache_path, force_refresh=True) == fetched
            writes_before_failure = [item for item in io_threads if item[0] == "write"]
            assert writes_before_failure
            assert await async_mgr._fetch_registry_async(url, cache_path, force_refresh=True) == fetched
            assert [item for item in io_threads if item[0] == "write"] == writes_before_failure

        asyncio.run(check())

        assert json.loads(cache_path.read_text(encoding="utf-8"))["data"] == fetched
        assert not list(cache_path.parent.glob(f".{cache_path.name}.*.tmp"))
        assert network_threads == [loop_thread, loop_thread]
        assert {operation for operation, _ in io_threads} == {"read", "write"}
        assert all(thread != loop_thread for _, thread in io_threads), io_threads


def test_run_argv_logging_env_and_utf8_decoding(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Logs command, exit code, and output while sanitizing environment.
    with monkeypatch.context() as mp:
        manager = _manager(_case_dir(tmp_path, "logging"))
        records: list[str] = []

        class _Logger:
            def info(self, message: str, *args: object) -> None:
                records.append(message.format(*args))

        def fake_run(
            argv: list[str],
            *,
            capture_output: bool,
            text: bool,
            encoding: str,
            errors: str,
            timeout: int,
            env: dict[str, str],
        ) -> subprocess.CompletedProcess[str]:
            assert capture_output is True
            assert text is True
            assert encoding == "utf-8"
            assert errors == "replace"
            assert timeout == 5
            assert "OPENAI_API_KEY" not in env
            assert env["PYTHONUNBUFFERED"] == "1"
            return subprocess.CompletedProcess(argv, 0, stdout="installed ok", stderr="")

        mp.setattr(cli_service, "logger", _Logger())
        mp.setattr(cli_service.subprocess, "run", fake_run)

        result = manager._run_argv(["python", "-m", "pip", "install", "sample"], timeout=5)
        assert result.returncode == 0
        assert any(record.startswith("CLI Apps: running ") for record in records)
        assert any("command exited with code 0" in record for record in records)
        assert any("installed ok" in record for record in records)

    # Decodes UTF-8 output cleanly from real subprocess.
    utf8_mgr = _manager(_case_dir(tmp_path, "utf8"))
    result = utf8_mgr._run_argv(
        [
            sys.executable,
            "-c",
            "import sys; sys.stdout.buffer.write(chr(0x2713).encode('utf-8'))",
        ],
        timeout=5,
    )
    assert result.returncode == 0
    assert result.stdout == "\u2713"


def test_install_pip_preinstalled_metadata_and_atomic_state(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Safe pip dispatch, plugin/skill generation, and legacy skill cleanup.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "pip_install")
        mp.setattr(agent_plugins, "get_config_path", lambda: case / "config/config.json")
        manager = _manager(case)
        _seed_catalog(manager)
        calls: list[list[str]] = []

        def fake_run(argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 0, stdout="ok", stderr="")

        mp.setattr(manager, "_run_argv", fake_run)
        mp.setattr(manager, "_pip_available", staticmethod(lambda: True))
        mp.setattr(
            manager,
            "_fetch_skill_content",
            lambda app: "---\nname: cli-anything-gimp\ndescription: GIMP\n---\n# GIMP\n",
        )
        legacy = manager.workspace / "skills" / "cli-app-gimp" / "SKILL.md"
        legacy.parent.mkdir(parents=True)
        legacy.write_text("legacy", encoding="utf-8")

        payload = manager.install("gimp")

        assert calls == [[sys.executable, "-m", "pip", "install", "cli-anything-gimp"]]
        assert payload["last_action"]["ok"] is True
        assert payload["last_action"]["installed"] is True
        assert "state_recorded" in payload["last_action"]["verification"]
        installed = json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]
        assert installed["gimp"]["entry_point"] == "cli-anything-gimp"
        plugin = manager.workspace / "plugins" / "cli-app-gimp"
        skill = plugin / "skills" / "cli-app-gimp" / "SKILL.md"
        assert skill.is_file()
        manifest = json.loads((plugin / "plugin.json").read_text(encoding="utf-8"))
        assert (manifest["name"], manifest["version"]) == ("cli-app-gimp", "1.0.0")
        assert "name: cli-app-gimp" in skill.read_text(encoding="utf-8")
        assert 'run_cli_app` tool with `name="gimp"' in skill.read_text(encoding="utf-8")
        assert SkillsLoader(manager.workspace).load_skill("cli-app-gimp") is not None
        assert not legacy.exists()

    # Pre-existing CLI on PATH is recorded without reinstalling.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "preinstalled")
        mp.setattr(agent_plugins, "get_config_path", lambda: case / "config/config.json")
        manager = _manager(case)
        _seed_catalog(manager)
        resolved = case / "bin" / "lark-cli"
        resolved.parent.mkdir()
        resolved.write_text("#!/bin/sh\n", encoding="utf-8")

        def fail_run(argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
            raise AssertionError(f"unexpected install command: {argv}")

        mp.setattr(manager, "_run_argv", fail_run)
        mp.setenv("PATH", str(case / "empty-bin"))
        before = manager.payload(cache_only=True)
        assert not next(app for app in before["apps"] if app["name"] == "feishu")["available"]
        mp.setattr(
            "nanobot.apps.cli.service.shutil.which",
            lambda command: str(resolved) if command == "lark-cli" else None,
        )

        payload = manager.install("feishu")
        assert next(app for app in payload["apps"] if app["name"] == "feishu")["status"] == "installed"

        assert payload["last_action"]["ok"] is True
        assert payload["last_action"]["installed"] is True
        assert "entry_point_available" in payload["last_action"]["verification"]
        installed = json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]
        assert installed["feishu"]["entry_point_path"] == str(resolved)
        skill = manager.workspace / "plugins/cli-app-feishu/skills/cli-app-feishu/SKILL.md"
        assert skill.is_file()
        assert 'run_cli_app` tool with `name="feishu"' in skill.read_text(encoding="utf-8")

    # Records resolved entry_point_path, pip_distribution, and catalog metadata.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "entry_point_dist")
        mp.setattr(agent_plugins, "get_config_path", lambda: case / "config/config.json")
        manager = _manager(case)
        _seed_catalog(manager)
        resolved = case / "bin" / "cli-anything-gimp"
        resolved.parent.mkdir()
        resolved.write_text("#!/bin/sh\n", encoding="utf-8")

        mp.setattr(
            manager,
            "_run_argv",
            lambda argv, *, timeout: subprocess.CompletedProcess(argv, 0, stdout="ok", stderr=""),
        )
        mp.setattr(
            manager,
            "_fetch_skill_content",
            lambda app: "---\nname: cli-anything-gimp\ndescription: GIMP\n---\n# GIMP\n",
        )
        mp.setattr(
            "nanobot.apps.cli.service.shutil.which",
            lambda command: str(resolved) if command == "cli-anything-gimp" else None,
        )
        mp.setattr(
            "nanobot.apps.cli.service.importlib_metadata.distributions",
            lambda: [
                SimpleNamespace(
                    entry_points=[
                        SimpleNamespace(group="console_scripts", name="cli-anything-gimp"),
                    ],
                    metadata={"Name": "cli-anything-gimp"},
                )
            ],
        )

        manager.install("gimp")

        installed = json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]
        assert installed["gimp"]["entry_point_path"] == str(resolved)
        assert installed["gimp"]["pip_distribution"] == "cli-anything-gimp"
        assert installed["gimp"]["display_name"] == "GIMP"
        assert installed["gimp"]["category"] == "image"
        assert installed["gimp"]["description"] == "Public duplicate entry"

    # Atomic installed state writes leave no temporary files.
    atomic_mgr = _manager(_case_dir(tmp_path, "atomic"))
    atomic_mgr._save_installed({"gimp": {"entry_point": "cli-anything-gimp"}})
    atomic_mgr._save_installed({"zoom": {"entry_point": "cli-anything-zoom"}})
    installed = json.loads(atomic_mgr.installed_path.read_text(encoding="utf-8"))["apps"]
    assert set(installed) == {"zoom"}
    assert not list(atomic_mgr.installed_path.parent.glob(".installed.json.*.tmp"))


def test_install_npm_recovery_and_unsupported_rejections(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Recovers from stale npm global directory ENOTEMPTY error.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "npm_recovery")
        manager = _manager(case)
        _write_cache(manager._cache_path("harness"), {"meta": {"updated": "2026-04-16"}, "clis": []})
        _write_cache(manager._cache_path("public"), {"meta": {"updated": "2026-04-18"}, "clis": []})
        _write_cache(
            manager._cache_path("extensions"),
            {
                "meta": {"updated": "2026-05-29"},
                "clis": [
                    {
                        "name": "hyperframes",
                        "display_name": "HyperFrames",
                        "package_manager": "npm",
                        "npm_package": "hyperframes",
                        "install_cmd": "npm install -g hyperframes",
                        "entry_point": "hyperframes",
                        "skill_md": "skills/hyperframes/SKILL.md",
                    }
                ],
            },
        )
        npm = str(case / "bin" / "npm")
        global_root = case / "global"
        stale_package = global_root / "hyperframes"
        stale_temp = global_root / ".hyperframes-broken"
        stale_package.mkdir(parents=True)
        stale_temp.mkdir()
        install_attempts = 0

        def fake_run(argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
            nonlocal install_attempts
            if argv == [npm, "root", "-g"]:
                return subprocess.CompletedProcess(argv, 0, stdout=str(global_root), stderr="")
            if argv == [npm, "install", "-g", "hyperframes"]:
                install_attempts += 1
                if install_attempts == 1:
                    return subprocess.CompletedProcess(
                        argv,
                        1,
                        stdout="",
                        stderr="npm error ENOTEMPTY\nnpm error syscall rename",
                    )
                return subprocess.CompletedProcess(argv, 0, stdout="ok", stderr="")
            raise AssertionError(f"unexpected command: {argv}")

        mp.setattr(manager, "_run_argv", fake_run)
        mp.setattr(
            "nanobot.apps.cli.service.shutil.which",
            lambda command: npm if command == "npm" else None,
        )

        payload = manager.install("hyperframes")

        assert install_attempts == 2
        assert not stale_package.exists()
        assert not stale_temp.exists()
        assert payload["last_action"]["ok"] is True
        installed = json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]
        assert installed["hyperframes"]["strategy"] == "npm"

    # Rejects unknown apps and unsupported script install strategies.
    reject_mgr = _manager(_case_dir(tmp_path, "rejections"))
    _seed_catalog(reject_mgr)
    with pytest.raises(CliAppError, match="not found"):
        reject_mgr.install("missing")
    with pytest.raises(CliAppError, match="unsupported"):
        reject_mgr.install("jimeng")


def test_skill_fetch_security_mentions_and_legacy_migration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Rejects untrusted remote URLs and path traversal.
    with monkeypatch.context() as mp:
        manager = _manager(_case_dir(tmp_path, "untrusted"))

        def fail_get(*args, **kwargs):
            raise AssertionError("untrusted skill URL should not be fetched")

        mp.setattr("nanobot.apps.cli.service.httpx.get", fail_get)
        assert manager._fetch_skill_content({
            "name": "evil",
            "skill_md": "https://example.com/SKILL.md",
        }) is None
        assert manager._fetch_skill_content({
            "name": "evil",
            "skill_md": "skills/../evil/SKILL.md",
        }) is None

    # Allows trusted CLI-Anything raw URL and extension relative _raw_base URL.
    for case_name, app_entry, response_text, expected_url, expected_fragment in (
        (
            "cli_anything_raw",
            {
                "name": "gimp",
                "skill_md": "https://raw.githubusercontent.com/HKUDS/CLI-Anything/main/skills/cli-anything-gimp/SKILL.md",
            },
            "---\nname: cli-app-test\ndescription: Test\n---\n# Test\n",
            "https://raw.githubusercontent.com/HKUDS/CLI-Anything/main/skills/cli-anything-gimp/SKILL.md",
            "# Test",
        ),
        (
            "extension_raw_base",
            {
                "name": "hyperframes",
                "skill_md": "skills/hyperframes/SKILL.md",
                "_raw_base": "https://raw.githubusercontent.com/Re-bin/nanobot-extension/main",
            },
            "---\nname: hyperframes\ndescription: HyperFrames\n---\n# HyperFrames\n",
            "https://raw.githubusercontent.com/Re-bin/nanobot-extension/main/skills/hyperframes/SKILL.md",
            "# HyperFrames",
        ),
    ):
        with monkeypatch.context() as mp:
            manager = _manager(_case_dir(tmp_path, case_name))
            seen: list[str] = []

            class _Response:
                text = response_text

                @staticmethod
                def raise_for_status() -> None:
                    return None

            def fake_get(url: str, **kwargs):
                seen.append(url)
                return _Response()

            mp.setattr("nanobot.apps.cli.service.httpx.get", fake_get)
            content = manager._fetch_skill_content(app_entry)
            assert content and expected_fragment in content, case_name
            assert seen == [expected_url], case_name

    # Mentions only return installed apps in order of appearance.
    mentions_mgr = _manager(_case_dir(tmp_path, "mentions"))
    mentions_mgr._save_installed(
        {
            "gimp": {"entry_point": "cli-anything-gimp", "source": "harness"},
            "zoom": {"entry_point": "cli-anything-zoom", "source": "public"},
        }
    )
    mentions = mentions_mgr.mentioned_installed_apps("use @zoom and @krita, then @GIMP")
    assert mentions == [
        {
            "name": "zoom",
            "entry_point": "cli-anything-zoom",
            "source": "public",
            "skill": "plugins/cli-app-zoom/skills/cli-app-zoom/SKILL.md",
            "tool": "run_cli_app",
        },
        {
            "name": "gimp",
            "entry_point": "cli-anything-gimp",
            "source": "harness",
            "skill": "plugins/cli-app-gimp/skills/cli-app-gimp/SKILL.md",
            "tool": "run_cli_app",
        },
    ]

    # remove_skill cleans legacy underscored directory.
    legacy_mgr = _manager(_case_dir(tmp_path, "legacy_remove"))
    legacy = legacy_mgr.workspace / "skills" / "cli-app-unimol_tools" / "SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_text("# Legacy Uni-Mol\n", encoding="utf-8")
    legacy_mgr.remove_skill("unimol_tools")
    assert not legacy.exists()

    # Migrated CLI app skill retains legacy underscored identity alias.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "legacy_alias")
        data_dir = case / "data"
        mp.setattr("nanobot.apps.cli.service.get_runtime_subdir", lambda _name: data_dir)
        mp.setattr(agent_plugins, "get_config_path", lambda: case / "config/config.json")
        workspace = case / "workspace"
        workspace.mkdir()
        manager = CliAppManager(workspace=workspace)
        manager._save_installed({"unimol_tools": {"entry_point": "unimol-tools"}})
        manager.install_skill({
            "name": "unimol_tools",
            "display_name": "Uni-Mol Tools",
            "entry_point": "unimol-tools",
        })
        agent_plugins.set_agent_plugin_enabled(workspace, "cli-app-unimol-tools", True)

        loader = SkillsLoader(workspace)
        assert loader.get_explicitly_invoked_skills("Use $cli-app-unimol_tools") == [
            "cli-app-unimol-tools"
        ]
        assert loader.load_skill("cli-app-unimol_tools") is not None

        disabled = SkillsLoader(workspace, disabled_skills={"cli-app-unimol_tools"})
        assert "cli-app-unimol-tools" not in {
            skill["name"] for skill in disabled.list_skills(filter_unavailable=False)
        }


def test_uninstall_flows_and_post_removal_verification(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Removes installed state and generated skill plugin directory.
    with monkeypatch.context() as mp:
        manager = _manager(_case_dir(tmp_path, "remove_skill"))
        _seed_catalog(manager)
        manager._save_installed({"gimp": {"entry_point": "cli-anything-gimp"}})
        plugin_dir = manager.workspace / "plugins" / "cli-app-gimp"
        skill_dir = plugin_dir / "skills" / "cli-app-gimp"
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text("# GIMP\n", encoding="utf-8")
        mp.setattr(
            manager,
            "_run_argv",
            lambda argv, *, timeout: subprocess.CompletedProcess(argv, 0, stdout="ok", stderr=""),
        )
        payload = manager.uninstall("gimp")
        assert payload["last_action"]["ok"] is True
        assert "gimp" not in json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]
        assert not plugin_dir.exists()

    # Uses safe python -m pip uninstall command for suno.
    with monkeypatch.context() as mp:
        manager = _manager(_case_dir(tmp_path, "pip_uninstall"))
        _seed_catalog(manager)
        manager._save_installed({"suno": {"entry_point": "suno"}})
        calls: list[list[str]] = []

        def fake_run(argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 0, stdout="ok", stderr="")

        mp.setattr(manager, "_run_argv", fake_run)
        mp.setattr(manager, "_pip_available", staticmethod(lambda: True))
        payload = manager.uninstall("suno")
        assert calls == [[sys.executable, "-m", "pip", "uninstall", "-y", "suno-cli"]]
        assert payload["last_action"]["ok"] is True

    # Uses recorded pip_distribution name when present.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "recorded_dist")
        manager = _manager(case)
        _seed_catalog(manager)
        manager._save_installed({
            "gimp": {
                "entry_point": "cli-anything-gimp",
                "pip_distribution": "actual-dist-name",
                "entry_point_path": str(case / "bin" / "cli-anything-gimp"),
            }
        })
        calls = []

        def fake_run_dist(argv: list[str], *, timeout: int) -> subprocess.CompletedProcess[str]:
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 0, stdout="ok", stderr="")

        mp.setattr(manager, "_run_argv", fake_run_dist)
        mp.setattr(manager, "_pip_available", staticmethod(lambda: True))
        payload = manager.uninstall("gimp")
        assert calls == [[sys.executable, "-m", "pip", "uninstall", "-y", "actual-dist-name"]]
        assert payload["last_action"]["ok"] is True
        assert payload["last_action"]["removed"] is True
        assert "entry_point_absent" in payload["last_action"]["verification"]
        assert "gimp" not in json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]

    # Keeps installed state when entry point is still available on PATH.
    with monkeypatch.context() as mp:
        manager = _manager(_case_dir(tmp_path, "still_on_path"))
        _seed_catalog(manager)
        manager._save_installed({"gimp": {"entry_point": "cli-anything-gimp"}})
        mp.setattr(
            manager,
            "_run_argv",
            lambda argv, *, timeout: subprocess.CompletedProcess(argv, 0, stdout="ok", stderr=""),
        )
        mp.setattr(manager, "_pip_available", staticmethod(lambda: True))
        mp.setattr(
            "nanobot.apps.cli.service.shutil.which",
            lambda command: "/usr/local/bin/cli-anything-gimp" if command == "cli-anything-gimp" else None,
        )
        payload = manager.uninstall("gimp")
        assert payload["last_action"]["ok"] is False
        assert payload["last_action"]["removed"] is False
        assert payload["last_action"]["still_available"] is True
        assert payload["last_action"]["verification_failed"] == ["entry_point_absent"]
        assert "kept it installed" in payload["last_action"]["message"]
        assert "gimp" in json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]

    # Keeps installed state when recorded entry_point_path file still exists.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "still_on_disk")
        manager = _manager(case)
        _seed_catalog(manager)
        resolved = case / "bin" / "cli-anything-gimp"
        resolved.parent.mkdir()
        resolved.write_text("#!/bin/sh\n", encoding="utf-8")
        manager._save_installed({
            "gimp": {
                "entry_point": "cli-anything-gimp",
                "entry_point_path": str(resolved),
            }
        })
        mp.setattr(
            manager,
            "_run_argv",
            lambda argv, *, timeout: subprocess.CompletedProcess(argv, 0, stdout="ok", stderr=""),
        )
        payload = manager.uninstall("gimp")
        assert payload["last_action"]["ok"] is False
        assert str(resolved) in payload["last_action"]["message"]
        assert "gimp" in json.loads(manager.installed_path.read_text(encoding="utf-8"))["apps"]


def test_run_installed_cli_artifacts_and_workspace_guard(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Runs installed CLI via argv without shell and forwards --json.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "argv_run")
        manager = _manager(case)
        _seed_catalog(manager)
        resolved = str(case / "bin" / "cli-anything-gimp")
        mp.setattr(
            "nanobot.apps.cli.service.shutil.which",
            lambda entry: resolved if entry == "cli-anything-gimp" else None,
        )

        def fake_run(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            assert "shell" not in kwargs or kwargs["shell"] is False
            assert kwargs["text"] is True
            assert kwargs["encoding"] == "utf-8"
            assert kwargs["errors"] == "replace"
            return subprocess.CompletedProcess(
                argv,
                0,
                stdout="ARGS=" + repr(argv[1:]),
                stderr="",
            )

        mp.setattr("nanobot.apps.cli.service.subprocess.run", fake_run)
        manager._save_installed(
            {
                "gimp": {
                    "version": "1.0.0",
                    "entry_point": "cli-anything-gimp",
                    "source": "harness",
                    "strategy": "pip",
                }
            }
        )
        result = manager.run("gimp", ["project", "list"], json_output=True)
        assert "CLI app 'gimp' exited 0" in result
        assert "['--json', 'project', 'list']" in result

    # Reports created/updated previewable image artifacts.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "artifacts")
        manager = _manager(case)
        _seed_catalog(manager)
        resolved = str(case / "bin" / "cli-anything-gimp")
        mp.setattr(
            "nanobot.apps.cli.service.shutil.which",
            lambda entry: resolved if entry == "cli-anything-gimp" else None,
        )

        def fake_run_artifact(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            cwd = Path(str(kwargs["cwd"]))
            (cwd / "diagram.png").write_bytes(b"\x89PNG\r\n\x1a\nimage")
            return subprocess.CompletedProcess(argv, 0, stdout="done", stderr="")

        mp.setattr("nanobot.apps.cli.service.subprocess.run", fake_run_artifact)
        manager._save_installed({"gimp": {"entry_point": "cli-anything-gimp"}})
        result = manager.run("gimp", ["render"])
        assert "Artifacts created or updated:" in result
        assert "diagram.png (previewable image" in result
        assert "![diagram](diagram.png)" in result

    # Blocks working_dir outside workspace when restrict_to_workspace=True.
    guard_mgr = _manager(_case_dir(tmp_path, "guard"))
    _seed_catalog(guard_mgr)
    guard_mgr._save_installed({"gimp": {"entry_point": "cli-anything-gimp"}})
    with pytest.raises(CliAppError, match="outside the configured workspace"):
        guard_mgr.run("gimp", working_dir="/etc", restrict_to_workspace=True)


def test_desktop_cli_apps_bundled_package_restrictions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Cannot install, update, or uninstall bundled packages inside desktop app prefix.
    for action in ("install", "update", "uninstall"):
        with monkeypatch.context() as mp:
            case = _case_dir(tmp_path, f"desktop_{action}")
            manager = _manager(case)
            _seed_catalog(manager)
            app = manager.get_app("gimp")
            mp.setattr(manager, "get_app", lambda *args, _app=app, **kwargs: _app)
            mp.setattr(sys, "prefix", str(case))
            (case / "nanobot-application").touch()
            mp.setattr(cli_service.shutil, "which", lambda _name: None)
            mp.setattr(manager, "_run_argv", lambda *args, **kwargs: pytest.fail("ran a package manager"))
            installed = {} if action == "install" else {"gimp": {"entry_point": app["entry_point"]}}
            manager._save_installed(installed)

            with pytest.raises(CliAppError, match="desktop app") as exc:
                getattr(manager, action)("gimp")
            assert exc.value.status == 409, action
            assert manager._load_installed() == installed, action

    # Allows uv tool install but blocks uv pip install in desktop app prefix.
    with monkeypatch.context() as mp:
        case = _case_dir(tmp_path, "desktop_uv")
        manager = _manager(case)
        (case / "nanobot-application").touch()
        mp.setattr(sys, "prefix", str(case))
        app = {"name": "sample", "package_manager": "uv", "install_cmd": "uv tool install sample"}
        assert manager._argv_for_action(app, "install") == ["uv", "tool", "install", "sample"]
        app["install_cmd"] = "uv pip install sample"
        with pytest.raises(CliAppError, match="desktop app"):
            manager._argv_for_action(app, "install")


def test_uv_pip_fallback_for_install_update_and_uninstall(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(CliAppManager, "_pip_available", staticmethod(lambda: False))
    monkeypatch.setattr(
        "nanobot.apps.cli.service.shutil.which",
        lambda command: "/usr/bin/uv" if command == "uv" else None,
    )

    # Install uses uv pip install --python.
    install_mgr = _manager(_case_dir(tmp_path, "uv_install"))
    _seed_catalog(install_mgr)
    install_calls: list[list[str]] = []
    monkeypatch.setattr(
        install_mgr,
        "_run_argv",
        lambda argv, *, timeout: (
            install_calls.append(argv),
            subprocess.CompletedProcess(argv, 0, stdout="ok", stderr=""),
        )[1],
    )
    monkeypatch.setattr(install_mgr, "_fetch_skill_content", lambda app: None)
    install_mgr.install("gimp")
    assert install_calls[0][:6] == [
        "uv",
        "pip",
        "install",
        "--python",
        sys.executable,
        "cli-anything-gimp",
    ]

    # Update uses uv pip install --upgrade --reinstall.
    update_mgr = _manager(_case_dir(tmp_path, "uv_update"))
    assert update_mgr._pip_install_argv(
        {"name": "gimp", "install_cmd": "pip install cli-anything-gimp"},
        update=True,
    ) == [
        "uv",
        "pip",
        "install",
        "--python",
        sys.executable,
        "--upgrade",
        "--reinstall",
        "cli-anything-gimp",
    ]

    # Uninstall uses uv pip uninstall --python.
    uninstall_mgr = _manager(_case_dir(tmp_path, "uv_uninstall"))
    _seed_catalog(uninstall_mgr)
    uninstall_mgr._save_installed({"suno": {"entry_point": "suno"}})
    uninstall_calls: list[list[str]] = []
    monkeypatch.setattr(
        uninstall_mgr,
        "_run_argv",
        lambda argv, *, timeout: (
            uninstall_calls.append(argv),
            subprocess.CompletedProcess(argv, 0, stdout="ok", stderr=""),
        )[1],
    )
    uninstall_mgr.uninstall("suno")
    assert uninstall_calls[0] == [
        "uv",
        "pip",
        "uninstall",
        "--python",
        sys.executable,
        "suno-cli",
    ]
