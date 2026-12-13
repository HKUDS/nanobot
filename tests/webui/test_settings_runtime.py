from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config
from nanobot.webui.settings_api import update_runtime_config_settings
from nanobot.webui.settings_contracts import WebUISettingsError
from nanobot.webui.settings_runtime import (
    runtime_config_payload,
    update_runtime_config,
)
from nanobot.webui.settings_services import WebUISettingsServices


def test_runtime_config_contract_patch_persistence_and_policies(tmp_path):
    # Shared catalogue contract matches runtime_config_payload keys exactly.
    fixture = Path(__file__).with_name("fixtures") / "runtime-config-keys.json"
    paths = json.loads(fixture.read_text(encoding="utf-8"))
    assert len(paths) == len(set(paths))
    assert set(runtime_config_payload(Config())) == set(paths)

    # Patch persists editable runtime keys while preserving other domains and secret refs.
    path = tmp_path / "persist" / "config.json"
    path.parent.mkdir()
    config = Config.model_validate({
        "providers": {"openai": {"apiKey": "${PRIVATE_API_KEY}"}},
        "channels": {"telegram": {"token": "keep-me", "streaming": False}},
        "tools": {"cliApps": {"installTimeout": 105, "catalogTtlSeconds": 600}},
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
    assert saved.tools.cli_apps.install_timeout == 105 and saved.tools.cli_apps.catalog_ttl_seconds == 600
    assert "tools.cli_apps.install_timeout" not in paths and "tools.cli_apps.catalog_ttl_seconds" not in paths
    assert saved.agents.defaults.timezone == "Asia/Shanghai"
    assert saved.tools.exec.timeout == 0
    assert saved.tools.exec.allowed_env_keys == ["MY_TOKEN"]
    assert saved.providers.openai.api_key == "${PRIVATE_API_KEY}"
    assert saved.channels.telegram == {"token": "keep-me", "streaming": False}
    assert payload["requires_restart"]
    assert payload["runtime_config"]["tools.image_generation.save_dir"] == "images"
    assert "PRIVATE_API_KEY" not in json.dumps(runtime_config_payload(saved))

    # Timezone auto, nullable fields, no-op patches, and dream.enabled toggle isolation.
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

    # Remote clients cannot change the remote package install policy; local browsers can.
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
    # Enabling web proxy without an address is rejected without modifying config.
    no_proxy_path = tmp_path / "no-proxy" / "config.json"
    no_proxy_path.parent.mkdir()
    save_config(Config(), no_proxy_path)
    before = no_proxy_path.read_bytes()
    with pytest.raises(WebUISettingsError, match="Advanced"):
        update_runtime_config_settings({"tools.web.use_proxy": True}, config_path=no_proxy_path)
    assert no_proxy_path.read_bytes() == before

    # Shared proxy roundtrip preserves independent feature switches.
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

    # Invalid patches paired with a valid key are rejected atomically.
    invalid_patches = [
        {"channels.telegram.token": "bad"},
        {"agents.defaults.workspace": "/not-editable-from-settings"},
        {"providers.openai.api_key": "bad"},
        {"tools.exec": {"enable": False}},
        {"tools.my.enable": False},
        {"tools.my.allow_set": True},
        {"tools.learn_about_runtime.enable": False},
        {"tools.learn_about_runtime.allow_set": True},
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
        {"gateway.heartbeat.interval_s": 0},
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
    # Legacy sandbox config roundtrip and atomic rejection of invalid launcher override.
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

    # Sandbox backend persistence with read-only and read-write bind paths.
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

    # Unix protected launcher permissions: validate env-referenced paths without rewriting them.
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
    # Configured maxRuntimeLimit bounds editor updates atomically.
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

    # Updating unrelated shell settings preserves a longer trusted maxRuntime.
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
    # Roundtrip and restart-required contract through WebUISettingsServices.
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

    # Legacy sessionTtlMinutes config can be read and migrated cleanly.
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
