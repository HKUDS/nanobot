from __future__ import annotations

import asyncio
import json
import subprocess
import time
from pathlib import Path

from nanobot.agent.tools.cli_apps import CliAppsTool
from nanobot.agent.tools.context import RequestContext
from nanobot.apps.cli.service import CliAppManager, CliAppsRuntimeConfig
from nanobot.apps.cli.utils import runtime_lines_for_request, session_extra


def _write_cache(path: Path, registry: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"_cached_at": time.time(), "data": registry}),
        encoding="utf-8",
    )


def test_run_cli_app_uses_installed_registry_app(
    tmp_path: Path,
    monkeypatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    data_dir = tmp_path / "data"
    registry = {
        "meta": {"updated": "2026-04-16"},
        "clis": [
            {
                "name": "gimp",
                "display_name": "GIMP",
                "version": "1.0.0",
                "description": "Image editing",
                "category": "image",
                "install_cmd": "pip install cli-anything-gimp",
                "entry_point": "cli-anything-gimp",
            }
        ],
    }
    _write_cache(data_dir / "harness_registry_cache.json", registry)
    _write_cache(data_dir / "public_registry_cache.json", {"meta": {}, "clis": []})
    _write_cache(data_dir / "extensions_registry_cache.json", {"meta": {}, "clis": []})
    CliAppManager(workspace=workspace, data_dir=data_dir)._save_installed(
        {"gimp": {"entry_point": "cli-anything-gimp"}}
    )
    resolved = str(tmp_path / "bin" / "cli-anything-gimp")
    monkeypatch.setattr(
        "nanobot.apps.cli.service.shutil.which",
        lambda entry: resolved if entry == "cli-anything-gimp" else None,
    )

    def fake_run(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        assert "shell" not in kwargs or kwargs["shell"] is False
        return subprocess.CompletedProcess(
            argv,
            0,
            stdout="tool:" + " ".join(argv[1:]),
            stderr="",
        )

    monkeypatch.setattr("nanobot.apps.cli.service.subprocess.run", fake_run)
    monkeypatch.setattr("nanobot.apps.cli.service.get_runtime_subdir", lambda _name: data_dir)

    tool = CliAppsTool(
        workspace=workspace,
        restrict_to_workspace=True,
        runtime=CliAppsRuntimeConfig(run_timeout=5),
    )
    assert tool.name == "run_cli_app"

    result = asyncio.run(
        tool.execute(
            name="gimp",
            args=["project", "list"],
            json=True,
            working_dir=str(workspace),
        )
    )

    assert "CLI app 'gimp' exited 0" in result
    assert "tool:--json project list" in result


def test_run_cli_app_rejects_uninstalled_app(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    data_dir = tmp_path / "data"
    registry = {
        "meta": {"updated": "2026-04-16"},
        "clis": [
            {
                "name": "gimp",
                "display_name": "GIMP",
                "version": "1.0.0",
                "description": "Image editing",
                "category": "image",
                "install_cmd": "pip install cli-anything-gimp",
                "entry_point": "cli-anything-gimp",
            }
        ],
    }
    _write_cache(data_dir / "harness_registry_cache.json", registry)
    _write_cache(data_dir / "public_registry_cache.json", {"meta": {}, "clis": []})
    _write_cache(data_dir / "extensions_registry_cache.json", {"meta": {}, "clis": []})
    monkeypatch.setattr("nanobot.apps.cli.service.get_runtime_subdir", lambda _name: data_dir)
    tool = CliAppsTool(workspace=workspace, restrict_to_workspace=True)

    result = asyncio.run(tool.execute(name="gimp"))

    assert "not installed" in result


def test_run_cli_app_description_names_only_settings_installed_apps(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    data_dir = tmp_path / "data"
    CliAppManager(workspace=workspace, data_dir=data_dir)._save_installed(
        {"drawio": {"entry_point": "cli-anything-drawio"}}
    )
    monkeypatch.setattr("nanobot.apps.cli.service.get_runtime_subdir", lambda _name: data_dir)

    tool = CliAppsTool(workspace=workspace)

    assert "Settings CLI Apps: drawio" in tool.description
    assert "ordinary system CLIs such as git, gh" in tool.description


def test_cli_app_tool_provides_context_only_for_attachment(tmp_path: Path) -> None:
    tool = CliAppsTool(workspace=tmp_path)
    provider = tool.runtime_context_provider()
    assert provider is not None

    empty = asyncio.run(provider(RequestContext(
        channel="websocket",
        chat_id="chat",
        original_user_text="hello",
        workspace=tmp_path,
    )))
    attached = asyncio.run(provider(RequestContext(
        channel="websocket",
        chat_id="chat",
        original_user_text="use @drawio",
        metadata={
            "cli_apps": [{
                "name": "drawio",
                "entry_point": "cli-anything-drawio",
            }],
        },
        workspace=tmp_path,
    )))

    assert empty is None
    assert attached is not None
    assert attached.source == "cli_apps"
    assert "CLI App Attachment: @drawio" in attached.content


def test_session_extra_returns_cli_apps_only_when_present() -> None:
    cli_apps = [{"name": "zoom"}]
    assert session_extra({"cli_apps": cli_apps}) == {"cli_apps": cli_apps}
    assert session_extra({}) == {}
    assert session_extra(None) == {}


def test_cli_app_mentions_inject_runtime_metadata(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    monkeypatch.setattr("nanobot.apps.cli.service.get_runtime_subdir", lambda _name: data_dir)
    manager = CliAppManager(workspace=tmp_path)
    manager._save_installed(
        {
            "zoom": {
                "entry_point": "cli-anything-zoom",
                "source": "harness",
            },
            "krita": {
                "entry_point": "cli-anything-krita",
                "source": "harness",
            },
        }
    )

    lines = runtime_lines_for_request(
        "please use @zoom tonight; ignore @krita?",
        {},
        tmp_path,
    )

    joined = "\n".join(lines)
    assert "CLI App Mention: @zoom" in joined
    assert "tool=run_cli_app" in joined
    assert "entry_point=cli-anything-zoom" in joined
    assert "skill=plugins/cli-app-zoom/skills/cli-app-zoom/SKILL.md" in joined


def test_structured_cli_app_attachment_uses_existing_legacy_skill(tmp_path):
    legacy = tmp_path / "skills" / "cli-app-unimol_tools" / "SKILL.md"
    legacy.parent.mkdir(parents=True)
    legacy.write_text("# Legacy Uni-Mol\n", encoding="utf-8")
    lines = runtime_lines_for_request(
        "please use @unimol_tools",
        {
            "cli_apps": [{
                "name": "unimol_tools",
                "entry_point": "cli-anything-unimol-tools",
            }],
        },
        tmp_path,
    )

    joined = "\n".join(lines)
    assert "CLI App Attachment: @unimol_tools" in joined
    assert "tool=run_cli_app" in joined
    assert "entry_point=cli-anything-unimol-tools" in joined
    assert "skill=skills/cli-app-unimol_tools/SKILL.md" in joined
