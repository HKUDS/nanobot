from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import tarfile
from functools import partial
from pathlib import Path
from zipfile import ZipFile

import pytest
from mcp.shared.auth import OAuthToken
from pydantic import ValidationError

from nanobot.agent.plugins import AGENT_PLUGIN_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA
from nanobot.agent.tools.mcp import session_extra
from nanobot.agent.tools.mcp_metadata import MCPRuntimeSnapshot
from nanobot.agent.tools.mcp_oauth import MCPOAuthStorage, mcp_oauth_has_credentials
from nanobot.apps.cli import CliAppManager
from nanobot.config.loader import load_config, resolve_config_env_vars, save_config
from nanobot.config.schema import Config
from nanobot.webui.mcp_presets import _parse_presets
from nanobot.webui.mcp_presets_api import (
    McpPresetError,
    custom_mcp_action,
    ensure_mcp_oauth_server,
    mcp_presets_action,
    mcp_presets_payload,
    mcp_presets_settings_action,
    mcp_presets_test_action,
    normalize_mcp_preset_mentions,
)


def _use_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tmp_path.mkdir(parents=True, exist_ok=True)
    config_path = tmp_path / "config.json"
    config_path.write_text(
        json.dumps({"agents": {"defaults": {"workspace": str(tmp_path / "workspace")}}}),
        encoding="utf-8",
    )
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)


def _write_agent_plugin(workspace: Path) -> None:
    root = workspace / "plugins" / "desktop"
    root.mkdir(parents=True)
    for filename, payload in (
        (
            "plugin.json",
            {
                "$schema": AGENT_PLUGIN_SCHEMA,
                "name": "desktop",
                "version": "1.2.0",
                "description": "Control the local desktop.",
                "extensions": {
                    "dev.nanobot": {
                        "displayName": "Desktop Control",
                        "permissions": ["screen-recording"],
                    }
                },
            },
        ),
        (
            "skills/capture/SKILL.md",
            "---\nname: capture\ndescription: Capture a window screenshot.\n---\n\nBody.\n",
        ),
        (
            "mcp.json",
            {
                "$schema": AGENT_PLUGIN_MCP_SCHEMA,
                "mcpServers": {"desktop": {"type": "stdio", "command": "echo"}},
            },
        ),
    ):
        target = root / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(payload if isinstance(payload, str) else json.dumps(payload), encoding="utf-8")


def test_mcp_presets_payload_and_unknown_or_missing_secret_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _use_config(tmp_path, monkeypatch)

    payload = mcp_presets_payload()
    names = {preset["name"] for preset in payload["presets"]}
    assert {
        "browserbase", "playwright", "github", "figma", "context7",
        "firecrawl", "parallel-search", "exa", "microsoft-learn",
        "aws-docs", "brave-search", "postman", "xmind", "notion", "linear",
    }.issubset(names)

    browserbase = next(preset for preset in payload["presets"] if preset["name"] == "browserbase")
    assert browserbase["icons"] == []
    assert browserbase["installed"] is False
    assert browserbase["install_supported"] is True
    assert browserbase["required_fields"][0]["configured"] is False
    assert "browserbaseApiKey" not in browserbase["connection_summary"]
    manifest = browserbase["manifest"]
    assert manifest["schema"] == "agent-app.v1"
    assert manifest["id"] == "browserbase"
    assert manifest["source"] == "mcp-preset"
    assert manifest["capabilities"][0]["type"] == "mcp"
    assert manifest["capabilities"][0]["transport"] == "streamableHttp"
    assert manifest["install"]["strategy"] == "config"
    assert manifest["remove"]["verification"] == ["config_absent"]
    assert manifest["trust"]["review_status"] == "builtin_preset"

    with pytest.raises(McpPresetError) as missing_exc:
        mcp_presets_action("enable", {"name": ["browserbase"]})
    assert missing_exc.value.status == 400
    assert "Browserbase API key" in missing_exc.value.message

    with pytest.raises(McpPresetError) as unknown_exc:
        mcp_presets_action("enable", {"name": ["asana"]})
    assert unknown_exc.value.status == 404


def test_agent_plugin_catalog_runtime_icons_and_cli_ownership(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    plugin_case = tmp_path / "plugin_runtime"
    with monkeypatch.context() as mp:
        _use_config(plugin_case, mp)
        _write_agent_plugin(load_config().workspace_path)

        row = next(item for item in mcp_presets_payload()["presets"] if item["source"] == "agent-plugin")
        assert (row["name"], row["display_name"], row["requires"]) == (
            "plugin-desktop", "Desktop Control", "screen-recording"
        )
        assert row["version"] == "1.2.0"
        assert row["permissions"] == ["screen-recording"]
        assert row["plugin_skills"] == [{"name": "capture", "description": "Capture a window screenshot."}]
        assert row["plugin_servers"] == ["desktop"]
        assert row["installed"] and row["configured"] and not row["enabled"]

        mcp_presets_action("enable", {"name": ["linear"]})
        linear_config = load_config().tools.mcp_servers["linear"]
        asyncio.run(MCPOAuthStorage("linear", linear_config.url).set_tokens(
            OAuthToken(access_token="synthetic-linear-token"),
        ))
        statuses = {"linear": "connecting"}

        async def reload() -> dict[str, object]:
            statuses["linear"] = "connected"
            return {"ok": True, "message": "MCP reloaded.", "requires_restart": False}

        plugin_action = partial(
            mcp_presets_settings_action,
            query={"name": ["plugin-desktop"]},
            mcp_runtime_snapshot=lambda: MCPRuntimeSnapshot(statuses),
        )
        enabled = asyncio.run(plugin_action("enable", reload_mcp=reload))
        enabled_row = next(item for item in enabled["presets"] if item["name"] == "plugin-desktop")
        assert (enabled_row["enabled"], enabled_row["status"], enabled["requires_restart"]) == (
            True, "enabled", False
        )
        linear_row = next(item for item in enabled["presets"] if item["name"] == "linear")
        assert linear_row["installed"] and linear_row["configured"]
        assert linear_row["runtime_status"] == "connected"

        disabled = asyncio.run(plugin_action("disable", reload_mcp=reload))
        disabled_row = next(item for item in disabled["presets"] if item["name"] == "plugin-desktop")
        assert (disabled_row["installed"], disabled_row["enabled"], disabled_row["status"]) == (
            True, False, "disabled"
        )
        linear_row = next(item for item in disabled["presets"] if item["name"] == "linear")
        assert linear_row["installed"] and linear_row["configured"]
        assert linear_row["runtime_status"] == "connected"

        with pytest.raises(McpPresetError, match="enable and disable"):
            asyncio.run(plugin_action("remove"))

        (load_config().workspace_path / "plugins" / "desktop" / "mcp.json").unlink()
        assert any(item["name"] == "plugin-desktop" for item in mcp_presets_payload()["presets"])

        config_path = plugin_case / "config.json"
        config = json.loads(config_path.read_text(encoding="utf-8"))
        config["tools"] = {"mcpServers": {"plugin-desktop": {"type": "stdio", "command": "echo"}}}
        config_path.write_text(json.dumps(config), encoding="utf-8")
        rows = [item for item in mcp_presets_payload()["presets"] if item["name"] == "plugin-desktop"]
        assert len(rows) == 1 and rows[0]["source"] == "custom"

    icons_case = tmp_path / "plugin_icons"
    with monkeypatch.context() as mp:
        _use_config(icons_case, mp)
        config = load_config()
        _write_agent_plugin(config.workspace_path)
        component = config.workspace_path / "plugins" / "desktop" / "mcp.json"
        component.write_text(json.dumps({
            "$schema": AGENT_PLUGIN_MCP_SCHEMA,
            "mcpServers": {name: {"type": "stdio", "command": "echo"} for name in ("a", "b", "c")},
        }), encoding="utf-8")
        custom_mcp_action("custom", {"name": ["desktop--c"], "transport": ["stdio"], "command": ["echo"]})
        png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k7uoAAAAASUVORK5CYII="
        icons = {f"desktop--{s}": [{"src": png, "sizes": [f"{n}x{n}"]}] for s, n in zip("abc", (16, 24, 32), strict=True)}
        snapshot = MCPRuntimeSnapshot({}, icons)
        payload = asyncio.run(mcp_presets_settings_action(
            "enable", {"name": ["plugin-desktop"]}, mcp_runtime_snapshot=lambda: snapshot,
        ))
        rows_by_name = {row["name"]: row for row in payload["presets"]}
        assert payload["plugin_server_icons"] == {name: icons[name] for name in ("desktop--a", "desktop--b")}
        assert rows_by_name["plugin-desktop"]["icons"] == icons["desktop--a"] + icons["desktop--b"]
        assert rows_by_name["desktop--c"]["icons"] == icons["desktop--c"]
        disabled = asyncio.run(mcp_presets_settings_action(
            "disable", {"name": ["plugin-desktop"]}, mcp_runtime_snapshot=lambda: snapshot,
        ))
        assert disabled["plugin_server_icons"] == {}
        assert next(row for row in disabled["presets"] if row["name"] == "plugin-desktop")["icons"] == []

    cli_case = tmp_path / "cli_owner"
    with monkeypatch.context() as mp:
        _use_config(cli_case, mp)
        workspace = load_config().workspace_path
        manager = CliAppManager(workspace=workspace)
        app = {"name": "example", "display_name": "Example", "package_manager": "bundled", "entry_point": sys.executable}
        mp.setattr(CliAppManager, "get_app", lambda self, name, **kwargs: app)
        mp.setattr(CliAppManager, "payload", lambda self, **kwargs: {})
        mp.setattr(CliAppManager, "_fetch_skill_content", lambda self, app: None)
        manager.install("example")

        unrelated = workspace / "plugins" / "cli-app-unrelated"
        unrelated.mkdir(parents=True)
        (unrelated / "plugin.json").write_text(json.dumps({
            "$schema": AGENT_PLUGIN_SCHEMA, "name": "cli-app-unrelated", "description": "A separate plugin",
        }), encoding="utf-8")

        plugin_rows = {
            item["name"]: item for item in mcp_presets_payload()["presets"]
            if item["source"] == "agent-plugin"
        }
        assert plugin_rows["plugin-cli-app-example"]["managed_by_cli"] == "example"
        assert plugin_rows["plugin-cli-app-unrelated"]["managed_by_cli"] is None

        manager.uninstall("example")
        names = {item["name"] for item in mcp_presets_payload()["presets"] if item["source"] == "agent-plugin"}
        assert names == {"plugin-cli-app-unrelated"}


@pytest.mark.asyncio
async def test_sign_out_preserves_custom_and_preset_config(tmp_path, monkeypatch):
    _use_config(tmp_path, monkeypatch)
    custom_mcp_action("import", {"config": [json.dumps({
        "docs": {"url": "https://docs.example/mcp", "auth": "oauth", "enabledTools": ["search"]},
        "local": {"command": "example"},
    })]})
    _, cloudflare, _ = ensure_mcp_oauth_server({"name": ["cloudflare"]})
    assert cloudflare.type == "streamableHttp"
    assert cloudflare.url == "https://mcp.cloudflare.com/mcp"
    servers = load_config().tools.mcp_servers
    for name in ("docs", "cloudflare"):
        await MCPOAuthStorage(name, servers[name].url).set_tokens(OAuthToken(access_token="test"))
    saved = (tmp_path / "config.json").read_bytes()
    for name in ("docs", "cloudflare"):
        query = {"name": [name]}
        await mcp_presets_settings_action("reconnect", query)
        assert mcp_oauth_has_credentials(name, servers[name].url)
        payload = await mcp_presets_settings_action("sign_out", query)
        row = next(p for p in payload["presets"] if p["name"] == name)
        assert row["installed"] and not row["configured"]
        assert row["status"] == "authorization_required"
        assert not mcp_oauth_has_credentials(name, servers[name].url)
        assert (tmp_path / "config.json").read_bytes() == saved
    with pytest.raises(McpPresetError, match="OAuth"):
        mcp_presets_action("sign_out", {"name": ["local"]})


@pytest.mark.asyncio
async def test_oauth_presets_lifecycle_and_instance_endpoint_setup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    lifecycle_case = tmp_path / "lifecycle"
    with monkeypatch.context() as mp:
        _use_config(lifecycle_case, mp)
        payload = mcp_presets_action("enable", {"name": ["xmind"]})
        row = next(item for item in payload["presets"] if item["name"] == "xmind")
        assert row["installed"] is True
        assert row["configured"] is False
        assert row["status"] == "authorization_required"
        assert row["transport"] == "streamableHttp"
        assert row["auth"] == "oauth"
        cfg = load_config().tools.mcp_servers["xmind"]
        assert cfg.type == "streamableHttp"
        assert cfg.auth == "oauth"
        assert cfg.url == "https://app.xmind.com/api/mcp"

        await MCPOAuthStorage("xmind", cfg.url).set_tokens(OAuthToken(access_token="secret"))
        row = next(item for item in mcp_presets_payload()["presets"] if item["name"] == "xmind")
        assert row["configured"] is True
        assert row["status"] == "configured"

        failed = mcp_presets_payload(runtime_snapshot=MCPRuntimeSnapshot({"xmind": "failed"}))
        row = next(item for item in failed["presets"] if item["name"] == "xmind")
        assert row["configured"] is True
        assert row["status"] == "configured"
        assert row["runtime_status"] == "failed"
        assert "secret" not in str(row)

        healthy = mcp_presets_payload(runtime_snapshot=MCPRuntimeSnapshot({"xmind": "connected"}))
        assert next(item for item in healthy["presets"] if item["name"] == "xmind")["runtime_status"] == "connected"

        await MCPOAuthStorage("xmind", cfg.url).clear_tokens()
        refresh_failed = mcp_presets_payload(runtime_snapshot=MCPRuntimeSnapshot({"xmind": "failed"}))
        row = next(item for item in refresh_failed["presets"] if item["name"] == "xmind")
        assert row["configured"] is False
        assert row["status"] == "authorization_required"
        assert row["runtime_status"] == "failed"

        stale_connected = mcp_presets_payload(runtime_snapshot=MCPRuntimeSnapshot({"xmind": "connected"}))
        assert "runtime_status" not in next(item for item in stale_connected["presets"] if item["name"] == "xmind")

        mcp_presets_action("remove", {"name": ["xmind"]})
        assert await MCPOAuthStorage("xmind", cfg.url).get_tokens() is None

    endpoint_case = tmp_path / "instance_endpoint"
    with monkeypatch.context() as mp:
        _use_config(endpoint_case, mp)
        name, cfg, network = ensure_mcp_oauth_server(
            {"name": ["metabase"], "mcp_url": ["https://analytics.example.com/api/metabase-mcp"]}
        )
        assert name == "metabase"
        assert cfg.auth == "oauth"
        assert network == load_config().network
        assert cfg.url == "https://analytics.example.com/api/metabase-mcp"
        row = next(item for item in mcp_presets_payload()["presets"] if item["name"] == name)
        assert row["installed"] is True
        assert row["status"] == "authorization_required"

        config = load_config()
        config.tools.mcp_servers[name].enabled_tools = ["search"]
        save_config(config)
        _, updated, _network = ensure_mcp_oauth_server(
            {"name": [name], "mcp_url": ["https://other.example.com/api/metabase-mcp"]}
        )
        assert updated.url == "https://other.example.com/api/metabase-mcp"
        assert updated.enabled_tools == ["search"]
        assert load_config().tools.mcp_servers[name].url == updated.url

    missing_case = tmp_path / "missing_endpoint"
    with monkeypatch.context() as mp:
        _use_config(missing_case, mp)
        with pytest.raises(McpPresetError, match="missing MCP server URL"):
            ensure_mcp_oauth_server({"name": ["metabase"]})
        assert load_config().tools.mcp_servers == {}

    replace_case = tmp_path / "replace_oauth"
    with monkeypatch.context() as mp:
        _use_config(replace_case, mp)
        server_url = "https://mcp.example.com/mcp"
        custom_mcp_action(
            "custom",
            {
                "name": ["company-mcp"],
                "transport": ["streamableHttp"],
                "url": [server_url],
                "auth": ["oauth"],
            },
        )
        await MCPOAuthStorage("company-mcp", server_url).set_tokens(OAuthToken(access_token="secret"))
        assert mcp_oauth_has_credentials("company-mcp", server_url)

        custom_mcp_action(
            "custom",
            {
                "name": ["company-mcp"],
                "transport": ["streamableHttp"],
                "url": [server_url],
            },
        )
        assert not mcp_oauth_has_credentials("company-mcp", server_url)


@pytest.mark.asyncio
async def test_settings_list_projects_runtime_snapshot_and_reconnects_custom_server(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _use_config(tmp_path, monkeypatch)
    custom_mcp_action(
        "custom",
        {
            "name": ["team-docs"],
            "transport": ["streamableHttp"],
            "url": ["https://mcp.example.com/mcp"],
        },
    )
    statuses = {"team-docs": "failed"}
    icons: dict[str, list[dict[str, str]]] = {}
    reload_calls = 0

    async def reload_mcp() -> dict[str, object]:
        nonlocal reload_calls
        reload_calls += 1
        statuses["team-docs"] = "connected"
        icons["team-docs"] = [{"src": "https://mcp.example.com/app.png"}]
        return {
            "ok": True,
            "connected": ["team-docs"],
            "failed": [],
            "requires_restart": False,
        }

    listed = await mcp_presets_settings_action(
        None, {}, reload_mcp=reload_mcp,
        mcp_runtime_snapshot=lambda: MCPRuntimeSnapshot(statuses, icons),
    )
    row = next(item for item in listed["presets"] if item["name"] == "team-docs")
    assert row["configured"] is True
    assert row["runtime_status"] == "failed"
    assert reload_calls == 0

    reconnected = await mcp_presets_settings_action(
        "reconnect", {"name": ["team-docs"]}, reload_mcp=reload_mcp,
        mcp_runtime_snapshot=lambda: MCPRuntimeSnapshot(statuses, icons),
    )
    row = next(item for item in reconnected["presets"] if item["name"] == "team-docs")
    assert row["runtime_status"] == "connected"
    assert row["icons"] == icons["team-docs"]
    assert reconnected["requires_restart"] is False
    assert reload_calls == 1


def test_enable_secret_and_env_backed_presets_scrub_catalog(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with monkeypatch.context() as mp:
        _use_config(tmp_path / "browserbase", mp)
        payload = mcp_presets_action(
            "enable", {"name": ["browserbase"], "browserbase_api_key": ["bb_live_secret"]},
        )
        assert payload["requires_restart"] is True
        assert payload["last_action"]["ok"] is True
        assert payload["last_action"]["installed"] is True
        assert payload["last_action"]["verification"] == ["config_present"]
        preset = next(row for row in payload["presets"] if row["name"] == "browserbase")
        assert preset["installed"] is True
        assert preset["configured"] is True
        assert "bb_live_secret" not in str(payload)
        assert "browserbaseApiKey=bb_live_secret" in load_config().tools.mcp_servers["browserbase"].url

    for name, field, header, expected in (
        ("deepnote", "deepnote_api_key", "Authorization", "Bearer preset-test-secret"),
        ("agentmail", "agentmail_api_key", "x-api-key", "preset-test-secret"),
    ):
        with monkeypatch.context() as mp:
            _use_config(tmp_path / f"service_{name}", mp)
            payload = mcp_presets_action("enable", {"name": [name], field: ["preset-test-secret"]})
            assert load_config().tools.mcp_servers[name].headers[header] == expected, name
            assert "preset-test-secret" not in json.dumps(payload), name

            config = load_config()
            config.tools.mcp_servers[name].enabled_tools = ["search"]
            config.tools.mcp_servers[name].tool_timeout = 90
            save_config(config)

            payload = mcp_presets_action("enable", {"name": [name]})
            saved = load_config().tools.mcp_servers[name]
            assert saved.headers[header] == expected
            assert saved.enabled_tools == ["search"]
            assert saved.tool_timeout == 90
            assert next(row for row in payload["presets"] if row["name"] == name)["configured"]

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "env_ref", mp)
        mp.setenv("DEEPNOTE_API_KEY", "environment-test-secret")
        payload = mcp_presets_action("enable", {"name": ["deepnote"]})
        config = load_config()
        assert config.tools.mcp_servers["deepnote"].headers == {
            "Authorization": "Bearer ${DEEPNOTE_API_KEY}"
        }
        resolved = resolve_config_env_vars(config)
        assert resolved.tools.mcp_servers["deepnote"].headers == {
            "Authorization": "Bearer environment-test-secret"
        }
        assert "environment-test-secret" not in json.dumps(payload)

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "datadog", mp)
        payload = mcp_presets_action(
            "enable",
            {
                "name": ["datadog"],
                "mcp_url": ["https://mcp.example.com/datadog"],
                "datadog_access_token": ["datadog-test-secret"],
            },
        )
        saved = load_config().tools.mcp_servers["datadog"]
        assert saved.url == "https://mcp.example.com/datadog"
        assert saved.headers == {"Authorization": "Bearer datadog-test-secret"}
        row = next(item for item in payload["presets"] if item["name"] == "datadog")
        assert row["configured"] is True
        assert row["connection_summary"] == saved.url
        assert "datadog-test-secret" not in json.dumps(payload)

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "context7", mp)
        payload = mcp_presets_action(
            "enable", {"name": ["context7"], "context7_api_key": ["ctx7_secret"]},
        )
        assert "ctx7_secret" not in str(payload)
        assert next(item for item in payload["presets"] if item["name"] == "context7")["configured"] is True
        assert load_config().tools.mcp_servers["context7"].args == [
            "-y", "@upstash/context7-mcp@latest", "--api-key", "ctx7_secret",
        ]


def test_enable_stdio_managed_cwd_and_cli_credential_presets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    gws_dir = tmp_path / "google_workspace"
    with monkeypatch.context() as mp:
        _use_config(gws_dir, mp)
        payload = mcp_presets_action(
            "enable",
            {
                "name": ["google-workspace"],
                "google_client_id": ["test.apps.googleusercontent.com"],
                "google_client_secret": ["google-test-secret"],
            },
        )
        saved = load_config().tools.mcp_servers["google-workspace"]
        assert saved.command == "uvx"
        assert saved.args == ["workspace-mcp", "--transport", "stdio", "--tool-tier", "core"]
        assert saved.env == {
            "GOOGLE_OAUTH_CLIENT_ID": "test.apps.googleusercontent.com",
            "GOOGLE_OAUTH_CLIENT_SECRET": "google-test-secret",
        }
        assert Path(saved.cwd) == gws_dir / "mcp" / "google-workspace"
        assert "google-test-secret" not in json.dumps(payload)

    redis_url = "rediss://default:redis-test-secret@cache.example.com:16380/3"
    for from_environment in (False, True):
        redis_dir = tmp_path / f"redis_env_{from_environment}"
        with monkeypatch.context() as mp:
            _use_config(redis_dir, mp)
            query: dict[str, list[str]] = {"name": ["redis"]}
            if from_environment:
                mp.setenv("REDIS_URL", redis_url)
            else:
                query["redis_url"] = [redis_url]
            payload = mcp_presets_action("enable", query)
            config = load_config()
            saved = config.tools.mcp_servers["redis"]
            assert saved.args == [
                "--from", "redis-mcp-server@latest", "redis-mcp-server", "--url",
                "${REDIS_URL}" if from_environment else redis_url,
            ], f"from_environment={from_environment}"
            assert resolve_config_env_vars(config).tools.mcp_servers["redis"].args[-1] == redis_url
            row = next(item for item in payload["presets"] if item["name"] == "redis")
            assert row["configured"] is True
            assert row["required_fields"][0]["secret"] is True
            assert "redis-test-secret" not in json.dumps(payload)

    pw_dir = tmp_path / "playwright"
    with monkeypatch.context() as mp:
        _use_config(pw_dir, mp)
        mcp_presets_action("enable", {"name": ["playwright"]})
        assert load_config().tools.mcp_servers["playwright"].cwd == str(pw_dir / "mcp" / "playwright")
        assert (pw_dir / "mcp" / "playwright").is_dir()


def test_enable_keyless_and_no_auth_remote_presets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _use_config(tmp_path, monkeypatch)

    mcp_presets_action("enable", {"name": ["microsoft-learn"]})
    mcp_presets_action("enable", {"name": ["exa"]})
    firecrawl_payload = mcp_presets_action("enable", {"name": ["firecrawl"]})
    parallel_payload = mcp_presets_action("enable", {"name": ["parallel-search"]})

    config = load_config()
    assert config.tools.mcp_servers["microsoft-learn"].url == "https://learn.microsoft.com/api/mcp"
    assert config.tools.mcp_servers["exa"].url == "https://mcp.exa.ai/mcp"

    firecrawl_row = next(item for item in firecrawl_payload["presets"] if item["name"] == "firecrawl")
    assert firecrawl_row["transport"] == "streamableHttp"
    assert firecrawl_row["requires"] == "Network access"
    assert firecrawl_row["required_fields"] == []
    assert firecrawl_row["configured"] is True
    assert "Keyless" in firecrawl_row["note"]
    firecrawl_cfg = config.tools.mcp_servers["firecrawl"]
    assert firecrawl_cfg.type == "streamableHttp"
    assert firecrawl_cfg.url == "https://mcp.firecrawl.dev/v2/mcp"
    assert firecrawl_cfg.env == {}

    parallel_row = next(item for item in parallel_payload["presets"] if item["name"] == "parallel-search")
    assert parallel_row["transport"] == "streamableHttp"
    assert parallel_row["requires"] == "Network access"
    assert parallel_row["required_fields"] == []
    assert parallel_row["configured"] is True
    assert "no API key" in parallel_row["note"]
    parallel_cfg = config.tools.mcp_servers["parallel-search"]
    assert parallel_cfg.type == "streamableHttp"
    assert parallel_cfg.url == "https://mcp.parallel.ai/mcp?tools=web_search,web_fetch"
    assert parallel_cfg.enabled_tools == ["web_search", "web_fetch"]
    assert parallel_cfg.headers == {}
    assert parallel_row["docs_url"] == "https://docs.parallel.ai/integrations/mcp/quickstart#tool-selection"

    parallel_cfg.url = "https://search.parallel.ai/mcp"
    save_config(config)
    mcp_presets_action("enable", {"name": ["parallel-search"]})
    assert load_config().tools.mcp_servers["parallel-search"] == parallel_cfg


def test_remove_presets_and_custom_servers_cleanup_behavior(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    preset_dir = tmp_path / "remove_preset"
    with monkeypatch.context() as mp:
        _use_config(preset_dir, mp)
        mcp_presets_action("enable", {"name": ["playwright"]})
        managed_cwd = preset_dir / "mcp" / "playwright"
        (managed_cwd / "cache.txt").write_text("managed runtime data", encoding="utf-8")

        payload = mcp_presets_action("remove", {"name": ["playwright"]})
        assert payload["requires_restart"] is True
        assert payload["last_action"]["ok"] is True
        assert payload["last_action"]["removed"] is True
        assert payload["last_action"]["managed_paths_removed"] == ["runtime:mcp/playwright"]
        assert not managed_cwd.exists()
        assert "playwright" not in load_config().tools.mcp_servers

    custom_dir = tmp_path / "remove_custom"
    with monkeypatch.context() as mp:
        _use_config(custom_dir, mp)
        user_cwd = custom_dir / "user-cwd"
        user_cwd.mkdir()
        custom_mcp_action(
            "custom",
            {
                "name": ["internal-docs"],
                "transport": ["stdio"],
                "command": ["node"],
                "args": ['["server.js"]'],
                "cwd": [str(user_cwd)],
            },
        )
        payload = mcp_presets_action("remove", {"name": ["internal-docs"]})
        assert payload["last_action"]["ok"] is True
        assert user_cwd.exists()
        assert "internal-docs" not in load_config().tools.mcp_servers


def test_mcp_preset_connection_testing_and_error_scrubbing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class FakeStack:
        async def aclose(self) -> None:
            return None

    class FakeTool:
        def __init__(self, name: str, description: str = "") -> None:
            self.name = name
            self.description = description

        def to_schema(self):
            return {"name": self.name, "description": self.description, "parameters": {}}

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "missing_dep", mp)
        mcp_presets_action("enable", {"name": ["playwright"]})
        mp.setattr("nanobot.webui.mcp_presets_api.shutil.which", lambda _command: None)
        payload = asyncio.run(mcp_presets_test_action({"name": ["playwright"]}))
        assert payload["last_action"]["ok"] is False
        assert "npx" in payload["last_action"]["message"]

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "connect_ok", mp)
        mcp_presets_action("enable", {"name": ["playwright"]})

        async def fake_connect_one(servers, registry, *, network):
            assert list(servers) == ["playwright"]
            registry.register(FakeTool("mcp_playwright_browser_navigate", "Navigate to a URL\nin the active page."))
            registry.register(FakeTool("mcp_playwright_browser_close", "browser_close"))
            return {"playwright": FakeStack()}

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", fake_connect_one)
        payload = asyncio.run(mcp_presets_test_action({"name": ["playwright"]}))
        assert payload["last_action"]["ok"] is True
        assert payload["last_action"]["tool_count"] == 2
        assert payload["last_action"]["tool_names"] == [
            "mcp_playwright_browser_close",
            "mcp_playwright_browser_navigate",
        ]
        assert payload["last_action"]["tool_descriptions"] == {
            "mcp_playwright_browser_navigate": "Navigate to a URL in the active page.",
        }
        row = next(item for item in payload["presets"] if item["name"] == "playwright")
        assert row["tool_descriptions"] == {
            "mcp_playwright_browser_navigate": "Navigate to a URL in the active page.",
        }

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "inspect_all", mp)
        mcp_presets_action("enable", {"name": ["playwright"]})
        config = load_config()
        config.tools.mcp_servers["playwright"].enabled_tools = ["mcp_playwright_browser_navigate"]
        save_config(config)

        async def fake_connect_many(servers, registry, *, network):
            assert servers["playwright"].enabled_tools == ["*"]
            for index in range(20):
                registry.register(FakeTool(f"mcp_playwright_tool_{index:02d}"))
            return {"playwright": FakeStack()}

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", fake_connect_many)
        payload = asyncio.run(mcp_presets_test_action({"name": ["playwright"]}))
        assert payload["last_action"]["tool_count"] == 20
        assert len(payload["last_action"]["tool_names"]) == 20
        row = next(item for item in payload["presets"] if item["name"] == "playwright")
        assert row["enabled_tools"] == ["mcp_playwright_browser_navigate"]

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "scrub_err", mp)
        mcp_presets_action(
            "enable", {"name": ["browserbase"], "browserbase_api_key": ["bb_live_secret"]},
        )

        async def fake_connect_fail(_servers, _registry, *, network):
            raise RuntimeError("failed https://mcp.browserbase.com/mcp?browserbaseApiKey=bb_live_secret")

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", fake_connect_fail)
        payload = asyncio.run(mcp_presets_test_action({"name": ["browserbase"]}))
        assert payload["last_action"]["ok"] is False
        assert "bb_live_secret" not in str(payload)
        assert "<redacted>" in payload["last_action"]["error"]


def test_custom_server_and_import_config_allowlist_and_oauth_detection(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with monkeypatch.context() as mp:
        _use_config(tmp_path / "custom_stdio", mp)
        payload = custom_mcp_action(
            "custom",
            {
                "name": ["internal-docs"],
                "transport": ["stdio"],
                "command": ["node"],
                "args": ['["server.js"]'],
                "env": ['{"DOCS_TOKEN":"docs-secret-value"}'],
                "tool_timeout": ["45"],
            },
        )
        assert payload["requires_restart"] is True
        row = next(item for item in payload["presets"] if item["name"] == "internal-docs")
        assert row["source"] == "custom"
        assert row["transport"] == "stdio"
        assert row["connection_summary"] == "node server.js"
        assert row["manifest"]["schema"] == "agent-app.v1"
        assert row["manifest"]["source"] == "mcp-custom"
        assert row["manifest"]["capabilities"][0]["command"] == "node"
        assert "server.js" not in str(row["manifest"])
        assert "docs-secret-value" not in str(payload)
        config = load_config()
        assert config.tools.mcp_servers["internal-docs"].args == ["server.js"]
        assert config.tools.mcp_servers["internal-docs"].env["DOCS_TOKEN"] == "docs-secret-value"

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "import_allowlist", mp)
        payload = custom_mcp_action(
            "import",
            {
                "config": [
                    (
                        '{"mcpServers":{'
                        '"docs":{"command":"npx","args":["-y","docs-mcp"],"env":{"API_KEY":"config-secret-value"}},'
                        '"remote-docs":{"transport":"sse","url":"https://example.com/sse"}'
                        '}}'
                    )
                ],
            },
        )
        assert payload["last_action"]["message"] == "Imported 2 MCP server(s)."
        config = load_config()
        assert config.tools.mcp_servers["docs"].command == "npx"
        assert config.tools.mcp_servers["docs"].args == ["-y", "docs-mcp"]
        assert config.tools.mcp_servers["remote-docs"].type == "sse"
        assert config.tools.mcp_servers["remote-docs"].url == "https://example.com/sse"
        assert config.tools.mcp_servers["docs"].env["API_KEY"] == "config-secret-value"
        assert "config-secret-value" not in str(payload)

        payload = custom_mcp_action("tools", {"name": ["docs"], "enabled_tools": ['["mcp_docs_search"]']})
        assert next(item for item in payload["presets"] if item["name"] == "docs")["enabled_tools"] == [
            "mcp_docs_search"
        ]
        assert load_config().tools.mcp_servers["docs"].enabled_tools == ["mcp_docs_search"]

        payload = custom_mcp_action("tools", {"name": ["docs"], "enabled_tools": ["[]"]})
        assert next(item for item in payload["presets"] if item["name"] == "docs")["enabled_tools"] == []
        assert load_config().tools.mcp_servers["docs"].enabled_tools == []

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "import_oauth", mp)
        payload = custom_mcp_action(
            "import",
            {
                "config": [
                    (
                        '{"mcpServers":{'
                        '"notion-work":{"url":"https://mcp.notion.com/mcp"},'
                        '"company-mcp":{"url":"https://mcp.example.com/mcp","auth":"oauth"},'
                        '"notion-pat":{"url":"https://mcp.notion.com/mcp",'
                        '"headers":{"Authorization":"Bearer secret"}}'
                        '}}'
                    )
                ],
            },
        )
        config = load_config()
        assert config.tools.mcp_servers["notion-work"].auth == "oauth"
        assert config.tools.mcp_servers["company-mcp"].auth == "oauth"
        assert config.tools.mcp_servers["notion-pat"].auth is None
        rows = {row["name"]: row for row in payload["presets"]}
        assert rows["notion-work"]["status"] == "authorization_required"
        assert rows["company-mcp"]["status"] == "authorization_required"
        assert rows["notion-pat"]["status"] == "configured"
        assert "Bearer secret" not in str(payload)


def test_normalize_mcp_preset_mentions_across_builtin_custom_and_explicit_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    builtin_payload = normalize_mcp_preset_mentions([
        {
            "name": "browserbase",
            "display_name": "Browserbase",
            "transport": "streamableHttp",
            "configured": True,
            "logo_url": "https://example.invalid/logo.svg",
        },
        {"name": "totally-unknown"},
        "bad",
    ])
    assert builtin_payload == [{
        "name": "browserbase",
        "display_name": "Browserbase",
        "transport": "streamableHttp",
        "configured": True,
        "logo_url": "https://example.invalid/logo.svg",
    }]

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "custom_mention", mp)
        custom_mcp_action(
            "custom",
            {"name": ["docs"], "transport": ["streamableHttp"], "url": ["https://example.com/mcp"]},
        )
        assert normalize_mcp_preset_mentions([
            {"name": "docs", "display_name": "Docs", "transport": "streamableHttp"},
        ]) == [{"name": "docs", "display_name": "Docs", "transport": "streamableHttp"}]

    with monkeypatch.context() as mp:
        explicit_dir = tmp_path / "explicit_gateway"
        explicit_dir.mkdir()
        default_path = explicit_dir / "default.json"
        config_path = explicit_dir / "gateway.json"
        save_config(Config(), default_path)
        mp.setattr("nanobot.config.loader._current_config_path", default_path)
        custom_mcp_action(
            "custom",
            {"name": ["gateway-docs"], "transport": ["streamableHttp"], "url": ["https://example.com/mcp"]},
            config_path=config_path,
        )
        assert normalize_mcp_preset_mentions(
            [{"name": "gateway-docs", "display_name": "Gateway docs"}],
            config_path=config_path,
        ) == [{"name": "gateway-docs", "display_name": "Gateway docs"}]


def test_proxy_settings_across_presets_oauth_custom_and_import(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _configure_shared_proxy(case_dir: Path, mp: pytest.MonkeyPatch) -> None:
        _use_config(case_dir, mp)
        config = load_config()
        config.network.proxy = "http://shared.example:8080"
        save_config(config)

    for installed in (False, True):
        with monkeypatch.context() as mp:
            _configure_shared_proxy(tmp_path / f"oauth_proxy_{installed}", mp)
            if installed:
                mcp_presets_action("enable", {"name": ["xmind"]})
            name, cfg, network = ensure_mcp_oauth_server({"name": ["xmind"], "use_proxy": ["true"]})
            assert name == "xmind"
            assert cfg.use_proxy is True
            assert cfg.auth == "oauth"
            assert network.proxy == "http://shared.example:8080"
            assert load_config().tools.mcp_servers[name].use_proxy is True
            payload = mcp_presets_payload()
            row = next(item for item in payload["presets"] if item["name"] == name)
            assert row["use_proxy"] is True
            assert row["status"] == "authorization_required"
            assert payload["proxy_configured"] is True
            assert "shared.example" not in json.dumps(payload)

            _, updated, _ = ensure_mcp_oauth_server({"name": [name], "use_proxy": ["false"]})
            assert updated.use_proxy is False
            assert load_config().tools.mcp_servers[name].use_proxy is False

    for name in ("xmind", "custom-docs"):
        with monkeypatch.context() as mp:
            _configure_shared_proxy(tmp_path / f"proxy_action_{name}", mp)
            if name == "custom-docs":
                custom_mcp_action("custom", {
                    "name": [name], "url": ["https://docs.example.com/mcp"],
                    "headers": ['{"Authorization": "Bearer preserved-secret"}'],
                    "enabled_tools": ['["search"]'], "tool_timeout": ["90"],
                })
            payload = mcp_presets_action("proxy", {"name": [name], "use_proxy": ["true"]})
            before = load_config().tools.mcp_servers[name]
            assert before.use_proxy is True
            assert payload.get("requires_restart", False) is False
            assert next(row for row in payload["presets"] if row["name"] == name)["use_proxy"] is True

            mcp_presets_action("proxy", {"name": [name], "use_proxy": ["false"]})
            after = load_config().tools.mcp_servers[name]
            assert after.use_proxy is False
            assert after.model_dump(exclude={"use_proxy"}) == before.model_dump(exclude={"use_proxy"})
            if name == "custom-docs":
                assert after.headers == {"Authorization": "Bearer preserved-secret"}
                assert after.enabled_tools == ["search"]
                assert after.tool_timeout == 90

    for transport in ("sse", "streamableHttp"):
        with monkeypatch.context() as mp:
            _configure_shared_proxy(tmp_path / f"custom_proxy_{transport}", mp)
            payload = custom_mcp_action("custom", {
                "name": ["company-docs"], "transport": [transport],
                "url": ["https://docs.example.com/mcp"], "use_proxy": ["true"],
            })
            assert load_config().tools.mcp_servers["company-docs"].use_proxy is True
            assert next(row for row in payload["presets"] if row["name"] == "company-docs")["use_proxy"] is True

    for use_proxy in (False, True):
        with monkeypatch.context() as mp:
            _configure_shared_proxy(tmp_path / f"import_proxy_{use_proxy}", mp)
            custom_mcp_action("import", {"config": [json.dumps({"mcpServers": {
                "company-docs": {"url": "https://docs.example.com/mcp", "useProxy": use_proxy},
            }})]})
            assert load_config().tools.mcp_servers["company-docs"].use_proxy is use_proxy

    with monkeypatch.context() as mp:
        _use_config(tmp_path / "import_oauth_metadata_url", mp)
        metadata_url = "https://example.com/oauth/client.json"
        custom_mcp_action("import", {"config": [json.dumps({"mcpServers": {
            "oauth-docs": {
                "url": "https://docs.example.com/mcp",
                "auth": "oauth",
                "oauthClientMetadataUrl": metadata_url,
            },
        }})]})
        assert load_config().tools.mcp_servers["oauth-docs"].oauth_client_metadata_url == metadata_url
        with pytest.raises(McpPresetError, match="oauthClientMetadataUrl must be a string"):
            custom_mcp_action("import", {"config": [json.dumps({"mcpServers": {
                "bad-type": {
                    "url": "https://docs.example.com/mcp",
                    "auth": "oauth",
                    "oauthClientMetadataUrl": 123,
                },
            }})]})
        with pytest.raises(McpPresetError, match="https"):
            custom_mcp_action("import", {"config": [json.dumps({"mcpServers": {
                "bad-scheme": {
                    "url": "https://docs.example.com/mcp",
                    "auth": "oauth",
                    "oauthClientMetadataUrl": "http://example.com/oauth/client.json",
                },
            }})]})

    with monkeypatch.context() as mp:
        _configure_shared_proxy(tmp_path / "enable_preserves_proxy", mp)
        mcp_presets_action("enable", {"name": ["xmind"], "use_proxy": ["true"]})
        assert load_config().tools.mcp_servers["xmind"].use_proxy is True
        mcp_presets_action("enable", {"name": ["xmind"]})
        assert load_config().tools.mcp_servers["xmind"].use_proxy is True
        mcp_presets_action("enable", {"name": ["xmind"], "use_proxy": ["false"]})
        assert load_config().tools.mcp_servers["xmind"].use_proxy is False


def test_proxy_validation_rejects_invalid_flags_and_missing_shared_proxy(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for idx, invalid in enumerate(("true", "false", 1, None)):
        with monkeypatch.context() as mp:
            _use_config(tmp_path / f"invalid_flag_{idx}", mp)
            with pytest.raises(McpPresetError, match="useProxy must be a boolean"):
                custom_mcp_action("import", {"config": [json.dumps({"mcpServers": {
                    "valid-first": {"url": "https://docs.example.com/mcp"},
                    "bad-flag": {"url": "https://docs.example.com/mcp", "useProxy": invalid},
                }})]})
            assert load_config().tools.mcp_servers == {}

    for action in ("enable", "proxy", "oauth", "custom", "import"):
        with monkeypatch.context() as mp:
            _use_config(tmp_path / f"missing_proxy_{action}", mp)
            with pytest.raises(McpPresetError, match="Configure the shared proxy"):
                if action == "oauth":
                    ensure_mcp_oauth_server({"name": ["xmind"], "use_proxy": ["true"]})
                elif action == "custom":
                    custom_mcp_action("custom", {
                        "name": ["company-docs"], "url": ["https://docs.example.com/mcp"],
                        "use_proxy": ["true"],
                    })
                elif action == "import":
                    custom_mcp_action("import", {"config": [json.dumps({
                        "company-docs": {"url": "https://docs.example.com/mcp", "useProxy": True},
                    })]})
                else:
                    mcp_presets_action(action, {"name": ["xmind"], "use_proxy": ["true"]})
            assert load_config().tools.mcp_servers == {}
            assert mcp_presets_payload()["proxy_configured"] is False


def test_mcp_preset_session_extra_only_persists_structured_mentions() -> None:
    assert session_extra({}) == {}
    assert session_extra({
        "mcp_presets": [{"name": "browserbase"}],
    }) == {"mcp_presets": [{"name": "browserbase"}]}


@pytest.fixture
def preset_data() -> dict:
    return {
        "name": "example",
        "display_name": "Example",
        "category": "docs",
        "description": "Search example documentation.",
        "docs_url": "https://example.com/docs",
        "transport": "streamableHttp",
        "install_supported": True,
        "brand_domain": "example.com",
        "brand_color": "#111827",
        "server": {"type": "streamableHttp", "url": "https://example.com/mcp"},
        "fields": [{"name": "api_key", "label": "API key", "target": ["header", "Authorization"]}],
    }


def test_json_presets_keep_credential_and_tool_defaults(preset_data: dict) -> None:
    preset, = _parse_presets(json.dumps([preset_data]))

    assert preset.fields[0].secret is True
    assert preset.fields[0].required is True
    assert preset.fields[0].target == ("header", "Authorization")
    assert preset.server is not None
    assert preset.server.enabled_tools == ["*"]


def test_json_presets_reject_duplicate_names(preset_data: dict) -> None:
    with pytest.raises(ValueError, match="Duplicate MCP preset name: example"):
        _parse_presets(json.dumps([preset_data, preset_data]))


@pytest.mark.parametrize("invalid_part", ["field_target", "server_key", "boolean"])
def test_json_presets_reject_invalid_configuration(preset_data: dict, invalid_part: str) -> None:
    if invalid_part == "field_target":
        preset_data["fields"][0]["target"] = ["query", "Authorization"]
    elif invalid_part == "server_key":
        preset_data["server"]["tool_timout"] = 60
    else:
        preset_data["fields"][0]["secret"] = "false"

    with pytest.raises(ValidationError):
        _parse_presets(json.dumps([preset_data]))


def test_distributions_bundle_webui_and_channel_resources(tmp_path: Path) -> None:
    repository = Path(__file__).resolve().parents[2]
    for name in ("pyproject.toml", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"):
        shutil.copyfile(repository / name, tmp_path / name)
    nested = tmp_path / "desktop/artifacts/nanobot/nanobot/web/dist"
    nested.mkdir(parents=True)
    (nested / "index.html").write_bytes(b"desktop build")
    (tmp_path / "desktop/README.md").write_bytes(b"desktop docs")
    (tmp_path / "desktop/LICENSE").write_bytes(b"desktop license")
    package = tmp_path / "nanobot/webui"
    package.mkdir(parents=True)
    (tmp_path / "nanobot/__init__.py").write_text("", encoding="utf-8")
    (package / "__init__.py").write_text("", encoding="utf-8")
    resource = "nanobot/webui/mcp_presets.json"
    resources = {
        resource: (repository / resource).read_bytes(),
        "nanobot/channels/example/webui/index.tsx": b"export const channel = 'example';\n",
        "nanobot/channels/example/webui/assets/icon.svg": b'<svg id="channel-icon"/>\n',
    }
    for name, content in resources.items():
        destination = tmp_path / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)

    result = subprocess.run(
        [
            sys.executable, "-c",
            "import hatchling.build; hatchling.build.build_wheel('dist'); hatchling.build.build_sdist('dist')",
        ],
        cwd=tmp_path,
        env={**os.environ, "HATCH_BUILD_NO_HOOKS": "1"},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr

    with ZipFile(next((tmp_path / "dist").glob("*.whl"))) as wheel:
        assert not any(name.startswith("desktop/") for name in wheel.namelist())
        for name, content in resources.items():
            assert wheel.read(name) == content

    with tarfile.open(next((tmp_path / "dist").glob("*.tar.gz"))) as sdist:
        assert not any(name.partition("/")[2].startswith("desktop/") for name in sdist.getnames())
        for name, content in resources.items():
            member = next((member for member in sdist.getnames() if member.endswith(f"/{name}")), None)
            assert member is not None, f"Missing bundled resource: {name}"
            bundled = sdist.extractfile(member)
            assert bundled is not None
            with bundled:
                assert bundled.read() == content
