from __future__ import annotations

import asyncio
import json
import os
import threading
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from agent.session_helpers import make_agent_loop
from websockets.datastructures import Headers

from nanobot.bus.queue import MessageBus
from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config, ModelPresetConfig, ProviderConfig
from nanobot.providers.factory import load_provider_snapshot
from nanobot.session.model_selection import SessionModelPreset
from nanobot.webui import settings_api
from nanobot.webui.http_utils import http_json_response
from nanobot.webui.settings_api import update_runtime_config_settings
from nanobot.webui.settings_contracts import MutationParams, WebUISettingsError
from nanobot.webui.settings_routes import WebUISettingsRouter
from nanobot.webui.settings_runtime import (
    runtime_config_payload,
    update_runtime_config,
)
from nanobot.webui.settings_services import WebUISettingsServices


def test_runtime_config_contract_patch_persistence_and_policies(tmp_path):
    fixture = Path(__file__).with_name("fixtures") / "runtime-config-keys.json"
    paths = json.loads(fixture.read_text(encoding="utf-8"))
    assert len(paths) == len(set(paths))
    assert set(runtime_config_payload(Config())) == set(paths)

    path = tmp_path / "persist" / "config.json"
    path.parent.mkdir()
    config = Config.model_validate({
        "providers": {"openai": {"apiKey": "${PRIVATE_API_KEY}"}},
        "channels": {"telegram": {"token": "keep-me", "streaming": False}},
    })
    save_config(config, path)
    payload = update_runtime_config_settings({
        "agents.defaults.max_tool_iterations": 71,
        "agents.defaults.timezone_mode": "manual",
        "agents.defaults.timezone": "Asia/Shanghai",
        "tools.exec.timeout": 0,
        "tools.exec.allowed_env_keys": ["MY_TOKEN"],
        "tools.image_generation.save_dir": "images",
    }, local_browser=True, config_path=path)
    saved = load_config(path)
    assert saved.agents.defaults.max_tool_iterations == 71
    assert saved.agents.defaults.timezone == "Asia/Shanghai"
    assert saved.tools.exec.timeout == 0
    assert saved.tools.exec.allowed_env_keys == ["MY_TOKEN"]
    assert saved.providers.openai.api_key == "${PRIVATE_API_KEY}"
    assert saved.channels.telegram == {"token": "keep-me", "streaming": False}
    assert payload["requires_restart"]
    assert payload["runtime_config"]["tools.image_generation.save_dir"] == "images"
    assert "PRIVATE_API_KEY" not in json.dumps(runtime_config_payload(saved))

    tz_config = Config.model_validate({"agents": {"defaults": {
        "timezoneMode": "manual", "timezone": "UTC", "dream": {"cron": "0 2 * * *"},
    }}})
    assert update_runtime_config(tz_config, {
        "agents.defaults.timezone_mode": "auto",
        "network.proxy": None,
    }, local_browser=True)
    assert tz_config.agents.defaults.timezone_mode == "auto"
    assert tz_config.agents.defaults.dream.cron == "0 2 * * *"
    assert not update_runtime_config(tz_config, {}, local_browser=True)

    dream_config = Config()
    before_defaults = dream_config.agents.defaults.model_dump()
    assert update_runtime_config(dream_config, {"agents.defaults.dream.enabled": False}, local_browser=True)
    before_defaults["dream"]["enabled"] = False
    assert dream_config.agents.defaults.model_dump() == before_defaults

    policy_config = Config()
    with pytest.raises(WebUISettingsError) as error:
        update_runtime_config(policy_config, {
            "tools.webui_allow_remote_package_install": True,
        }, local_browser=False)
    assert error.value.status == 403
    assert not policy_config.tools.webui_allow_remote_package_install
    assert update_runtime_config(policy_config, {
        "tools.webui_allow_remote_package_install": True,
    }, local_browser=True)


def test_proxy_and_invalid_runtime_patches_are_atomic(tmp_path):
    no_proxy_path = tmp_path / "no-proxy" / "config.json"
    no_proxy_path.parent.mkdir()
    save_config(Config(), no_proxy_path)
    before = no_proxy_path.read_bytes()
    with pytest.raises(WebUISettingsError, match="Advanced"):
        update_runtime_config_settings({"tools.web.use_proxy": True}, config_path=no_proxy_path)
    assert no_proxy_path.read_bytes() == before

    shared_path = tmp_path / "shared-proxy" / "config.json"
    shared_path.parent.mkdir()
    config = Config()
    config.tools.web.enable = False
    config.providers.openai.use_proxy = True
    save_config(config, shared_path)
    for proxy in ("http://shared-proxy.example:7890", "http://shared-proxy.example:7891"):
        payload = update_runtime_config_settings({"network.proxy": proxy}, local_browser=True, config_path=shared_path)
        assert payload["runtime_config"]["network.proxy"] == proxy
        assert payload["requires_restart"]
        saved = load_config(shared_path)
        assert saved.network.proxy == proxy
        assert saved.tools.web.enable is False
        assert saved.tools.web.use_proxy is False
        assert saved.providers.openai.use_proxy is True
    update_runtime_config_settings({"tools.web.use_proxy": True}, config_path=shared_path)
    assert load_config(shared_path).tools.web.use_proxy is True

    allow_path = "tools.exec.allow_patterns"
    scoped = [r"^git\s+status$", r"(?i)^git status$", r"^git (?P<action>status|diff)$"]
    update_runtime_config_settings({allow_path: scoped}, config_path=shared_path)
    assert load_config(shared_path).tools.exec.allow_patterns == scoped
    before = shared_path.read_bytes()
    for invalid in ("[unclosed", r"(?<action>status)", "a{4294967296}"):
        with pytest.raises(WebUISettingsError) as error:
            update_runtime_config_settings({allow_path: [*scoped, invalid]}, config_path=shared_path)
        assert str(error.value) == f"{allow_path}: invalid regular expression at line 4"
        assert shared_path.read_bytes() == before

    invalid_patches = [
        {"channels.telegram.token": "bad"},
        {"agents.defaults.workspace": "/not-editable-from-settings"},
        {"providers.openai.api_key": "bad"},
        {"tools.exec": {"enable": False}},
        {"agents.defaults.max_concurrent_subagents": 0},
        {"agents.defaults.max_tool_iterations": True},
        {"agents.defaults.session_ttl_minutes": -1},
        {"agents.defaults.session_ttl_minutes": 1.5},
        {"agents.defaults.session_ttl_minutes": 15.0},
        {"agents.defaults.session_ttl_minutes": "15"},
        {"agents.defaults.session_ttl_minutes": True},
        {"agents.defaults.session_ttl_minutes": False},
        {"agents.defaults.session_ttl_minutes": None},
        {"tools.exec.timeout": -1},
        {"tools.exec.timeout": 86401},
        {"tools.exec.timeout": "60"},
        {"tools.exec.enable": "false"},
        {"tools.exec.allowed_env_keys": "TOKEN"},
        {"tools.exec.allowed_env_keys": [3]},
        {"tools.exec.deny_patterns": ["["]},
        {"tools.ssrf_whitelist": ["not-a-network"]},
        {"tools.exec.sandbox": "unknown"},
        {"agents.defaults.dream.cron": "not a cron"},
        {"agents.defaults.dream.model_override": "missing"},
        {"agents.defaults.timezone_mode": "manual", "agents.defaults.timezone": "Mars/Olympus"},
        {"gateway.port": 65536},
        {"tools.image_generation.save_dir": ""},
        {"tools.image_generation.save_dir": "../outside"},
        {"tools.image_generation.save_dir": "C:/outside"},
        {"tools.image_generation.save_dir": "/outside"},
    ]
    for index, values in enumerate(invalid_patches):
        case_dir = tmp_path / f"invalid-{index}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        save_config(Config(), path)
        before = path.read_bytes()
        with pytest.raises(WebUISettingsError):
            update_runtime_config_settings({
                "agents.defaults.max_tool_iterations": 71, **values,
            }, local_browser=True, config_path=path)
        assert path.read_bytes() == before, f"config modified for invalid patch #{index}: {values!r}"


def test_sandbox_config_backends_legacy_and_env_validation(tmp_path, monkeypatch):
    legacy_path = tmp_path / "legacy" / "config.json"
    legacy_path.parent.mkdir()
    legacy_path.write_text(json.dumps({"tools": {"exec": {"sandbox": "bwrap", "sandboxRoBinds": ["/opt/tools"]}}}))
    config = load_config(legacy_path)
    assert config.tools.exec.sandbox_launcher == ""
    payload = update_runtime_config_settings({"tools.exec.timeout": 75}, config_path=legacy_path)
    assert payload["runtime_config"]["tools.exec.sandbox_launcher"] == ""
    assert load_config(legacy_path).tools.exec.sandbox_ro_binds == ["/opt/tools"]
    before = legacy_path.read_bytes()
    reason = "path_not_absolute" if os.name == "posix" else "platform_unsupported"
    with pytest.raises(WebUISettingsError, match=f"sandbox_launcher_{reason}"):
        update_runtime_config_settings(
            {"tools.exec.sandbox_launcher": "bin/bwrap", "tools.exec.timeout": 99},
            config_path=legacy_path,
        )
    assert legacy_path.read_bytes() == before
    update_runtime_config_settings({"tools.exec.sandbox_launcher": ""}, config_path=legacy_path)
    assert load_config(legacy_path).tools.exec.sandbox == "bwrap"

    for backend in ("bwrap", "seatbelt"):
        case_dir = tmp_path / f"backend-{backend}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        payload = update_runtime_config_settings({
            "tools.exec.sandbox": backend,
            "tools.exec.sandbox_ro_binds": ["shared/read"],
            "tools.exec.sandbox_rw_binds": ["shared/write"],
        }, local_browser=True, config_path=path)
        saved = load_config(path).tools.exec
        assert saved.sandbox == backend
        assert saved.sandbox_ro_binds == ["shared/read"]
        assert saved.sandbox_rw_binds == ["shared/write"]
        assert payload["runtime_config"]["tools.exec.sandbox"] == backend
        assert payload["requires_restart"]

    if os.name == "posix":
        with monkeypatch.context() as mp:
            env_dir = tmp_path / "posix-env"
            env_dir.mkdir()
            path = env_dir / "config.json"
            mp.setenv("SANDBOX_TEST_WORKSPACE", str(env_dir / "workspace"))
            mp.setenv("SANDBOX_TEST_LAUNCHER", "/bin/sh")
            mp.delenv("SANDBOX_TEST_MISSING_PROVIDER", raising=False)
            env_config = Config.model_validate({
                "agents": {"defaults": {"workspace": "${SANDBOX_TEST_WORKSPACE}"}},
                "providers": {"openai": {"apiKey": "${SANDBOX_TEST_MISSING_PROVIDER}"}},
                "tools": {"exec": {"sandbox": "bwrap"}},
            })
            save_config(env_config, path)
            payload = update_runtime_config_settings({
                "tools.exec.sandbox_launcher": "${SANDBOX_TEST_LAUNCHER}",
            }, config_path=path)
            saved = load_config(path)
            assert payload["runtime_config"]["tools.exec.sandbox_launcher"] == "${SANDBOX_TEST_LAUNCHER}"
            assert saved.tools.exec.sandbox_launcher == "${SANDBOX_TEST_LAUNCHER}"
            assert saved.agents.defaults.workspace == "${SANDBOX_TEST_WORKSPACE}"
            assert saved.providers.openai.api_key == "${SANDBOX_TEST_MISSING_PROVIDER}"
            before = path.read_bytes()
            mp.setenv("SANDBOX_TEST_RW_BIND", str(Path("/bin/sh").resolve().parent))
            with pytest.raises(WebUISettingsError, match="sandbox_launcher_agent_writable"):
                update_runtime_config_settings({
                    "tools.exec.sandbox_rw_binds": ["${SANDBOX_TEST_RW_BIND}"],
                }, config_path=path)
            assert path.read_bytes() == before
            mp.delenv("SANDBOX_TEST_LAUNCHER")
            with pytest.raises(WebUISettingsError, match="sandbox_launcher_path_unavailable"):
                update_runtime_config_settings({
                    "tools.exec.sandbox_launcher": "${SANDBOX_TEST_LAUNCHER}",
                }, config_path=path)
            assert path.read_bytes() == before


def test_shell_runtime_limit_editor_and_trusted_preservation(tmp_path):
    for limit in (120, 86400, 172800):
        case_dir = tmp_path / f"limit-{limit}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        config = Config.model_validate({"tools": {"exec": {"maxRuntimeLimit": limit}}})
        save_config(config, path)
        before = path.read_bytes()

        with pytest.raises(WebUISettingsError, match=f"1–{limit} seconds"):
            update_runtime_config_settings({"tools.exec.timeout": limit + 1}, config_path=path)
        assert path.read_bytes() == before

        payload = update_runtime_config_settings({"tools.exec.timeout": limit}, config_path=path)
        assert payload["advanced"]["exec_max_runtime_limit"] == limit
        assert payload["runtime_config"]["tools.exec.timeout"] == limit
        saved = load_config(path).tools.exec
        assert saved.max_runtime == limit
        assert saved.max_runtime_limit == limit

    trusted_path = tmp_path / "trusted" / "config.json"
    trusted_path.parent.mkdir()
    save_config(Config.model_validate({"tools": {"exec": {
        "maxRuntime": 172800, "maxRuntimeLimit": 86400,
    }}}), trusted_path)

    update_runtime_config_settings({"tools.exec.path_append": "extra-bin"}, config_path=trusted_path)

    saved = load_config(trusted_path).tools.exec
    assert saved.max_runtime == 172800
    assert saved.max_runtime_limit == 86400
    assert saved.path_append == "extra-bin"


def test_idle_compaction_roundtrip_and_legacy_migration(tmp_path):
    roundtrip_path = tmp_path / "roundtrip" / "config.json"
    roundtrip_path.parent.mkdir()
    config = Config()
    config.providers.openai.api_key = "${PRIVATE_API_KEY}"
    save_config(config, roundtrip_path)
    services = WebUISettingsServices.create(roundtrip_path)
    key = "agents.defaults.session_ttl_minutes"
    assert runtime_config_payload(config)[key] == 15

    for minutes in (0, 720, 721, 37, 15):
        payload = services.mutate(update_runtime_config_settings, {key: minutes})
        assert payload["runtime_config"][key] == minutes
        assert payload["requires_restart"] is True
        saved = load_config(roundtrip_path)
        assert saved.agents.defaults.session_ttl_minutes == minutes
        assert saved.agents.defaults.idle_compact_check_interval_seconds == 60
        assert saved.providers.openai.api_key == "${PRIVATE_API_KEY}"
        defaults = json.loads(roundtrip_path.read_text(encoding="utf-8"))["agents"]["defaults"]
        assert defaults["idleCompactAfterMinutes"] == minutes
        assert "sessionTtlMinutes" not in defaults
        assert "session_ttl_minutes" not in defaults

        unchanged = services.mutate(update_runtime_config_settings, {key: minutes})
        assert unchanged["runtime_config"][key] == minutes
        assert unchanged["requires_restart"] is False

    legacy_path = tmp_path / "legacy" / "config.json"
    legacy_path.parent.mkdir()
    legacy_path.write_text(json.dumps({"agents": {"defaults": {
        "sessionTtlMinutes": 720, "idleCompactCheckIntervalSeconds": 91,
    }}}), encoding="utf-8")
    assert runtime_config_payload(load_config(legacy_path))[key] == 720

    payload = update_runtime_config_settings({key: 0}, config_path=legacy_path)
    assert payload["runtime_config"][key] == 0
    assert payload["requires_restart"] is True
    saved = load_config(legacy_path)
    assert saved.agents.defaults.session_ttl_minutes == 0
    assert saved.agents.defaults.idle_compact_check_interval_seconds == 91
    defaults = json.loads(legacy_path.read_text(encoding="utf-8"))["agents"]["defaults"]
    assert defaults["idleCompactAfterMinutes"] == 0
    assert "sessionTtlMinutes" not in defaults


@pytest.mark.asyncio
async def test_model_save_commits_before_refreshing_next_session_admission(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "config.json"
    config = Config()
    config.providers.openai = ProviderConfig(api_key="test-only-not-a-real-key")
    config.model_presets = {
        "chat": ModelPresetConfig(
            model="gpt-4o", provider="openai", context_window_tokens=100_000,
        ),
    }
    config.agents.defaults.model_preset = "chat"
    save_config(config, config_path)
    snapshot = load_provider_snapshot(config_path)
    agent = make_agent_loop(
        bus=MessageBus(),
        provider=snapshot.provider,
        workspace=tmp_path / "workspace",
        model=snapshot.model,
        context_window_tokens=snapshot.context_window_tokens,
        provider_signature=snapshot.signature,
        model_preset=snapshot.model_preset,
        model_presets=config.model_presets,
        provider_snapshot_loader=lambda: load_provider_snapshot(config_path),
        preset_catalog_loader=lambda: load_config(config_path).model_presets,
        preset_snapshot_loader=lambda name: load_provider_snapshot(config_path, preset_name=name),
    )
    router = WebUISettingsRouter(
        settings=WebUISettingsServices.create(
            config_path, refresh_runtime_config=agent.refresh_runtime_config,
        ),
        bus=agent.bus,
        logger=SimpleNamespace(exception=lambda *_args: None, warning=lambda *_args: None),
        check_api_token=lambda _request: True,
        parse_query=lambda path: parse_qs(urlsplit(path).query),
        json_response=http_json_response,
        error_response=lambda status, message: http_json_response({"error": message}, status=status),
        runtime_surface="browser",
        runtime_capabilities={},
        mcp_oauth_redirect_uri=lambda _request: "https://gateway.example/auth/mcp/callback",
    )
    before_save, allow_save = threading.Event(), threading.Event()
    disk_saved, allow_return = threading.Event(), threading.Event()

    def controlled_save(updated: Config, path: Path | None = None) -> None:
        assert path == config_path
        assert updated.model_presets["chat"].context_window_tokens == 500_000
        before_save.set()
        assert allow_save.wait(5), "test did not release the disk commit"
        save_config(updated, path)
        disk_saved.set()
        assert allow_return.wait(5), "test did not release the save response"

    monkeypatch.setattr(settings_api, "save_config", controlled_save)

    async def admit(name: str, *, explicit_preset: bool = False):
        session = agent.sessions.get_or_create(f"websocket:{name}")
        if explicit_preset:
            session.metadata.update(SessionModelPreset("chat").metadata_update())
        return await agent.runtime_for_session(session)

    def disk_window() -> int:
        return load_config(config_path).model_presets["chat"].context_window_tokens

    pending_save = None
    try:
        prior = await admit("prior")
        cached_preset = await admit("prior-preset", explicit_preset=True)
        draft = {"name": "chat", "context_window_tokens": 500_000}
        assert disk_window() == 100_000
        assert prior.context_window_tokens == cached_preset.context_window_tokens == 100_000
        assert (await admit("draft-only")).context_window_tokens == 100_000

        pending_save = asyncio.create_task(router.dispatch_mutation(
            None, Headers(), "settings.model_configuration.update", MutationParams(draft),
        ))
        assert await asyncio.to_thread(before_save.wait, 5)
        assert not pending_save.done()
        assert disk_window() == 100_000
        during_save = await admit("save-pending")
        assert during_save.context_window_tokens == 100_000
        assert await admit("cached-during-save", explicit_preset=True) is cached_preset

        allow_save.set()
        assert await asyncio.to_thread(disk_saved.wait, 5)
        assert not pending_save.done()
        assert disk_window() == 500_000
        assert (await admit("disk-committed-response-pending")).context_window_tokens == 100_000

        allow_return.set()
        response = await asyncio.wait_for(pending_save, 5)
        assert response.status_code == 200, response.message
        assert agent.runtime_resolver.runtime.context_window_tokens == 500_000
        next_runtime = await admit("after-success")
        next_preset = await admit("after-success-preset", explicit_preset=True)
        assert next_runtime.context_window_tokens == disk_window() == 500_000
        assert next_preset.context_window_tokens == 500_000
        assert next_preset is not cached_preset
        assert agent.runtime_resolver.model_presets["chat"].context_window_tokens == 500_000
        assert prior.context_window_tokens == during_save.context_window_tokens == 100_000
        assert cached_preset.context_window_tokens == 100_000
    finally:
        allow_save.set()
        allow_return.set()
        if pending_save is not None:
            await asyncio.wait_for(pending_save, 5)
        await router.close()
        await agent.runtime_resolver.aclose()
