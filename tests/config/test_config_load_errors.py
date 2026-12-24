from __future__ import annotations

import asyncio
import json
import os
import stat
from contextlib import suppress
from pathlib import Path

import pytest
from watchfiles import Change

import nanobot.config.watcher as config_watcher
from nanobot.config.errors import ConfigLoadError
from nanobot.config.loader import (
    load_config,
    resolve_config_env_vars,
    resolve_env_refs,
    save_config,
)
from nanobot.config.paths import (
    get_cli_history_path,
    get_cron_dir,
    get_data_dir,
    get_media_dir,
    get_runtime_subdir,
    get_workspace_path,
    is_default_workspace,
)
from nanobot.config.schema import Config, DreamConfig, GatewayConfig
from nanobot.config.timezone import detect_system_timezone


def test_load_config_defaults_env_resolution_and_legacy_cleanup(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    missing_path = tmp_path / "missing_case" / "instance" / "missing.json"
    missing_cfg = load_config(missing_path)
    assert missing_cfg.agents.defaults.model
    assert missing_cfg.runtime_data_dir == missing_path.parent

    with monkeypatch.context() as mp:
        env_path = tmp_path / "env_case" / "instance" / "config.json"
        env_path.parent.mkdir(parents=True)
        env_path.write_text('{"providers": {"openai": {"apiKey": "${TEST_API_KEY}"}}}', encoding="utf-8")
        mp.setenv("TEST_API_KEY", "resolved")
        resolved = resolve_config_env_vars(load_config(env_path), config_path=env_path)
        assert resolved.runtime_data_dir == env_path.parent

    with monkeypatch.context() as mp:
        legacy_path = tmp_path / "legacy_case" / "config.json"
        legacy_path.parent.mkdir()
        mp.delenv("REMOVED_SERVE_TOKEN", raising=False)
        legacy = json.dumps({
            "api": {"host": "0.0.0.0", "port": 8900, "apiKey": "${REMOVED_SERVE_TOKEN}"},
            "gateway": {"port": 18791},
            "providers": {"custom": {"apiBase": "http://model:8000/v1"}},
        })
        legacy_path.write_text(legacy, encoding="utf-8")

        stored = load_config(legacy_path)
        config = resolve_config_env_vars(stored, config_path=legacy_path)
        assert config.gateway.port == 18791
        assert config.providers.custom.api_base == "http://model:8000/v1"
        assert legacy_path.read_text(encoding="utf-8") == legacy

        stored.gateway.port = 18792
        save_config(stored, legacy_path)
        saved = json.loads(legacy_path.read_text(encoding="utf-8"))
        assert "api" not in saved
        assert saved["gateway"]["port"] == 18792
        assert saved["providers"]["custom"]["apiBase"] == "http://model:8000/v1"


def test_load_config_fails_fast_on_invalid_json_root_and_schema(tmp_path) -> None:
    bad_json = tmp_path / "bad_json.json"
    bad_json.write_text("{broken json", encoding="utf-8")
    with pytest.raises(ConfigLoadError) as exc_info:
        load_config(bad_json)
    assert exc_info.value.kind == "invalid_json"
    assert "line 1, column 2" in str(exc_info.value)

    for i, (content, root_type) in enumerate([("[]", "list"), ("null", "NoneType"), ('"value"', "str")]):
        root_path = tmp_path / f"root_{i}.json"
        root_path.write_text(content, encoding="utf-8")
        with pytest.raises(ConfigLoadError) as exc_info:
            load_config(root_path)
        assert exc_info.value.kind == "invalid_root"
        assert f"Expected an object, but found {root_type}." in str(exc_info.value)

    bad_schema = tmp_path / "bad_schema.json"
    bad_schema.write_text(json.dumps({"tools": {"exec": {"timeout": -1}}}), encoding="utf-8")
    with pytest.raises(ConfigLoadError) as exc_info:
        load_config(bad_schema)
    message = str(exc_info.value)
    assert exc_info.value.kind == "invalid_schema"
    assert "tools.exec.timeout" in message
    assert "Must be greater than or equal to 0." in message
    assert "input_value" not in message
    assert "errors.pydantic.dev" not in message

    for i, tools in enumerate(([], {"exec": []})):
        legacy_tools = tmp_path / f"legacy_tools_{i}.json"
        legacy_tools.write_text(json.dumps({"tools": tools}), encoding="utf-8")
        with pytest.raises(ConfigLoadError) as exc_info:
            load_config(legacy_tools)
        assert exc_info.value.kind == "invalid_schema"
        assert "tools" in str(exc_info.value)


def test_load_config_errors_redact_secrets_and_untrusted_details(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with monkeypatch.context() as mp:
        env_missing = tmp_path / "env_err" / "missing.json"
        invalid_value = "sensitive-not-json"
        mp.setenv("NANOBOT_PROVIDERS", invalid_value)
        with pytest.raises(ConfigLoadError) as exc_info:
            load_config(env_missing)
        error = exc_info.value
        assert error.kind == "invalid_schema"
        assert error.path == env_missing
        assert "complex NANOBOT_* values use valid JSON" in str(error)
        assert invalid_value not in str(error)

    secret_path = tmp_path / "secret.json"
    secret = "should-never-appear"
    secret_path.write_text(
        json.dumps({"providers": {"openrouter": {"apiKey": [secret]}}}),
        encoding="utf-8",
    )
    with pytest.raises(ConfigLoadError) as exc_info:
        load_config(secret_path)
    assert secret not in str(exc_info.value)

    loc_path = tmp_path / "loc.json"
    loc_secret = "should-never-appear-in-location"
    server_name = f"https://user:{loc_secret}@example.test"
    loc_path.write_text(
        json.dumps({"tools": {"mcpServers": {server_name: {"toolTimeout": "not-a-number"}}}}),
        encoding="utf-8",
    )
    with pytest.raises(ConfigLoadError) as exc_info:
        load_config(loc_path)
    loc_msg = str(exc_info.value)
    assert "tools.mcpServers.<redacted>.toolTimeout" in loc_msg
    assert server_name not in loc_msg
    assert loc_secret not in loc_msg

    val_path = tmp_path / "validator.json"
    val_secret = "diagnostic-secret-should-not-print"
    val_path.write_text(
        json.dumps({"providers": {"openrouter": {"thinkingStyle": val_secret}}}),
        encoding="utf-8",
    )
    with pytest.raises(ConfigLoadError) as exc_info:
        load_config(val_path)
    val_msg = str(exc_info.value)
    assert "providers.openrouter.thinkingStyle" in val_msg
    assert "Value does not satisfy this setting's requirements." in val_msg
    assert val_secret not in val_msg


def test_save_config_round_trips(tmp_path: Path) -> None:
    path = tmp_path / "config.json"
    config = Config()
    config.agents.defaults.model = "saved-model"
    save_config(config, path)
    loaded = load_config(path)
    assert loaded.agents.defaults.model == "saved-model"


@pytest.mark.skipif(os.name == "nt", reason="Windows does not expose POSIX file modes")
def test_save_config_preserves_existing_file_mode(tmp_path: Path) -> None:
    path = tmp_path / "config.json"
    path.write_text("{}", encoding="utf-8")
    path.chmod(0o600)

    save_config(Config(), path)

    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_save_config_preserves_existing_file_when_write_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "config.json"
    save_config(Config(), path)
    before = path.read_text(encoding="utf-8")

    def boom(self: Path, target: Path) -> Path:  # noqa: ARG001
        raise OSError("simulated crash before replace")

    monkeypatch.setattr(Path, "replace", boom)
    with pytest.raises(OSError, match="simulated crash"):
        save_config(Config(), path)

    assert path.read_text(encoding="utf-8") == before
    assert json.loads(before)


def test_runtime_dirs_follow_config_path(monkeypatch, tmp_path: Path) -> None:
    config_file = tmp_path / "instance-a" / "config.json"
    monkeypatch.setattr("nanobot.config.paths.get_config_path", lambda: config_file)

    assert get_data_dir() == config_file.parent
    assert get_runtime_subdir("cron") == config_file.parent / "cron"
    assert get_cron_dir() == config_file.parent / "cron"


def test_media_dir_supports_channel_namespace(monkeypatch, tmp_path: Path) -> None:
    config_file = tmp_path / "instance-b" / "config.json"
    monkeypatch.setattr("nanobot.config.paths.get_config_path", lambda: config_file)

    assert get_media_dir() == config_file.parent / "media"
    assert get_media_dir("telegram") == config_file.parent / "media" / "telegram"


def test_cli_history_path_remains_global() -> None:
    assert get_cli_history_path() == Path.home() / ".nanobot" / "history" / "cli_history"


def test_workspace_path_is_explicitly_resolved() -> None:
    assert get_workspace_path() == Path.home() / ".nanobot" / "workspace"
    assert get_workspace_path("~/custom-workspace") == Path.home() / "custom-workspace"


def test_is_default_workspace_distinguishes_default_and_custom_paths() -> None:
    assert is_default_workspace(None) is True
    assert is_default_workspace(Path.home() / ".nanobot" / "workspace") is True
    assert is_default_workspace("~/custom-workspace") is False


@pytest.mark.asyncio
async def test_watch_config_file_filters_directory_events(
    tmp_path: Path,
    monkeypatch,
) -> None:
    config_path = tmp_path / "config.json"
    other_path = tmp_path / "other.json"
    seen: dict[str, object] = {}

    async def fake_awatch(*paths, **kwargs):
        seen["paths"] = paths
        seen["recursive"] = kwargs["recursive"]
        watch_filter = kwargs["watch_filter"]
        assert watch_filter(Change.modified, str(config_path)) is True
        assert watch_filter(Change.modified, str(other_path)) is False
        yield {(Change.modified, str(config_path))}

    monkeypatch.setattr(config_watcher, "awatch", fake_awatch)
    changes: list[None] = []

    await config_watcher.watch_config_file(config_path, lambda: changes.append(None))

    assert seen == {"paths": (tmp_path,), "recursive": False}
    assert changes == [None]


@pytest.mark.asyncio
async def test_watch_config_file_observes_atomic_replace(tmp_path: Path) -> None:
    config_path = tmp_path / "config.json"
    config_path.write_text("{}", encoding="utf-8")
    changed = asyncio.Event()
    task = asyncio.create_task(
        config_watcher.watch_config_file(config_path, changed.set)
    )

    try:
        for attempt in range(10):
            replacement = tmp_path / "config.tmp"
            replacement.write_text(f'{{"attempt": {attempt}}}', encoding="utf-8")
            replacement.replace(config_path)
            try:
                await asyncio.wait_for(changed.wait(), timeout=0.2)
                break
            except TimeoutError:
                continue
        assert changed.is_set()
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


def test_gateway_restart_mode_accepts_camel_alias():
    config = Config.model_validate({"gateway": {"restartMode": "exit"}})

    assert config.gateway.restart_mode == "exit"
    assert config.model_dump(by_alias=True)["gateway"]["restartMode"] == "exit"


def test_gateway_restart_mode_rejects_unknown_value():
    with pytest.raises(ValueError):
        GatewayConfig(restart_mode="service")


def test_dream_config_defaults_to_interval_hours() -> None:
    cfg = DreamConfig()

    assert cfg.interval_h == 2
    assert cfg.cron is None


def test_dream_config_builds_every_schedule_from_interval() -> None:
    cfg = DreamConfig(interval_h=3)

    schedule = cfg.build_schedule("UTC")

    assert schedule.kind == "every"
    assert schedule.every_ms == 3 * 3_600_000
    assert schedule.expr is None


def test_dream_config_honors_legacy_cron_override() -> None:
    cfg = DreamConfig.model_validate({"cron": "0 */4 * * *"})

    schedule = cfg.build_schedule("UTC")

    assert schedule.kind == "cron"
    assert schedule.expr == "0 */4 * * *"
    assert schedule.tz == "UTC"
    assert cfg.describe_schedule() == "cron 0 */4 * * * (legacy)"


def test_dream_config_dump_preserves_legacy_cron_override() -> None:
    cfg = DreamConfig.model_validate({"intervalH": 5, "cron": "0 */4 * * *"})

    dumped = cfg.model_dump(by_alias=True)

    assert dumped["intervalH"] == 5
    assert dumped["cron"] == "0 */4 * * *"


def test_dream_config_dump_omits_empty_legacy_cron() -> None:
    dumped = DreamConfig().model_dump(by_alias=True)

    assert "cron" not in dumped


def test_dream_config_uses_model_override_name_and_accepts_legacy_model() -> None:
    cfg = DreamConfig.model_validate({"model": "openrouter/sonnet"})

    dumped = cfg.model_dump(by_alias=True)

    assert cfg.model_override == "openrouter/sonnet"
    assert dumped["modelOverride"] == "openrouter/sonnet"
    assert "model" not in dumped


def test_new_config_detects_backend_timezone(monkeypatch) -> None:
    monkeypatch.setattr(
        "nanobot.config.timezone.get_localzone_name",
        lambda: "Asia/Shanghai",
    )

    config = Config()

    assert config.agents.defaults.timezone == "Asia/Shanghai"
    assert config.agents.defaults.timezone_mode == "auto"


def test_legacy_config_preserves_explicit_timezone(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(
        "nanobot.config.timezone.get_localzone_name",
        lambda: "Asia/Shanghai",
    )
    config_path = tmp_path / "config.json"
    config_path.write_text(
        json.dumps({"agents": {"defaults": {"timezone": "America/New_York"}}}),
        encoding="utf-8",
    )

    config = load_config(config_path)

    assert config.agents.defaults.timezone == "America/New_York"
    assert config.agents.defaults.timezone_mode == "manual"


def test_auto_timezone_is_detected_by_backend_on_load(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(
        "nanobot.config.timezone.get_localzone_name",
        lambda: "Asia/Shanghai",
    )
    config_path = tmp_path / "config.json"
    config_path.write_text(
        json.dumps(
            {
                "agents": {
                    "defaults": {
                        "timezone": "UTC",
                        "timezoneMode": "auto",
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    config = load_config(config_path)

    assert config.agents.defaults.timezone == "Asia/Shanghai"
    assert config.agents.defaults.timezone_mode == "auto"


def test_manual_timezone_serializes_explicit_provenance(tmp_path) -> None:
    config_path = tmp_path / "config.json"
    config = Config.model_validate(
        {"agents": {"defaults": {"timezone": "America/New_York"}}}
    )

    save_config(config, config_path)

    saved = json.loads(config_path.read_text(encoding="utf-8"))
    assert saved["agents"]["defaults"]["timezone"] == "America/New_York"
    assert saved["agents"]["defaults"]["timezoneMode"] == "manual"


def test_onboard_refresh_materializes_manual_timezone_mode(tmp_path, monkeypatch) -> None:
    config_path = tmp_path / "config.json"
    workspace = tmp_path / "workspace"
    config_path.write_text(
        json.dumps({"agents": {"defaults": {"timezone": "America/New_York"}}}),
        encoding="utf-8",
    )
    monkeypatch.setattr("nanobot.config.loader.get_config_path", lambda: config_path)
    monkeypatch.setattr(
        "nanobot.cli.commands.get_workspace_path",
        lambda _workspace=None: workspace,
    )
    monkeypatch.setattr("nanobot.cli.commands._onboard_plugins", lambda _path: None)
    monkeypatch.setattr("nanobot.utils.helpers.sync_workspace_templates", lambda _path: None)

    from typer.testing import CliRunner

    from nanobot.cli.commands import app

    result = CliRunner().invoke(app, ["onboard", "--refresh"])

    assert result.exit_code == 0, result.output
    saved = json.loads(config_path.read_text(encoding="utf-8"))
    defaults = saved["agents"]["defaults"]
    assert defaults["timezone"] == "America/New_York"
    assert defaults["timezoneMode"] == "manual"


def test_backend_timezone_detection_falls_back_to_utc(monkeypatch) -> None:
    def unavailable_timezone() -> str:
        raise OSError("timezone unavailable")

    monkeypatch.setattr(
        "nanobot.config.timezone.get_localzone_name",
        unavailable_timezone,
    )

    assert detect_system_timezone() == "UTC"


def test_backend_timezone_detection_normalizes_utc_aliases(monkeypatch) -> None:
    monkeypatch.setattr(
        "nanobot.config.timezone.get_localzone_name",
        lambda: "Etc/UTC",
    )

    assert detect_system_timezone() == "UTC"


class TestResolveEnvVars:
    def test_env_var_resolution_and_passthrough(self, monkeypatch):
        with monkeypatch.context() as mp:
            mp.setenv("HOST", "example.com")
            assert resolve_env_refs("https://${HOST}/api") == "https://example.com/api"

        with monkeypatch.context() as mp:
            mp.setenv("USER", "alice")
            mp.setenv("PASS", "secret")
            assert resolve_env_refs("${USER}:${PASS}") == "alice:secret"

        with monkeypatch.context() as mp:
            mp.setenv("VAL", "x")
            assert resolve_config_env_vars(["${VAL}", "plain"]) == ["x", "plain"]

        for value in [None, 42, True, 3.14, {"key": "value"}]:
            assert resolve_env_refs(value) is value


class TestResolveConfig:
    def test_resolve_config_env_vars_and_missing_error(self, tmp_path, monkeypatch):
        with monkeypatch.context() as mp:
            mp.setenv("TEST_API_KEY", "resolved-key")
            config_path = tmp_path / "resolve" / "config.json"
            config_path.parent.mkdir()
            config_path.write_text(
                json.dumps({"providers": {"groq": {"apiKey": "${TEST_API_KEY}"}}}),
                encoding="utf-8",
            )
            raw = load_config(config_path)
            assert raw.providers.groq.api_key == "${TEST_API_KEY}"
            resolved = resolve_config_env_vars(raw)
            assert resolved.providers.groq.api_key == "resolved-key"

        with monkeypatch.context() as mp:
            name = "NANOBOT_TEST_MISSING_PROVIDER_KEY"
            mp.delenv(name, raising=False)
            config_path = tmp_path / "missing" / "config.json"
            config_path.parent.mkdir()
            config = Config.model_validate(
                {"providers": {"openrouter": {"apiKey": f"${{{name}}}"}}}
            )
            with pytest.raises(ConfigLoadError) as exc_info:
                resolve_config_env_vars(config, config_path=config_path)
            error = exc_info.value
            assert error.kind == "missing_env"
            assert "providers.openrouter.apiKey" in str(error)
            assert name in str(error)

    def test_save_config_preserves_templates_and_legacy_cron(self, tmp_path, monkeypatch):
        with monkeypatch.context() as mp:
            mp.setenv("MY_TOKEN", "real-token")
            config_path = tmp_path / "templates" / "config.json"
            config_path.parent.mkdir()
            config_path.write_text(
                json.dumps({"channels": {"telegram": {"token": "${MY_TOKEN}"}}}),
                encoding="utf-8",
            )
            raw = load_config(config_path)
            save_config(raw, config_path)
            saved = json.loads(config_path.read_text(encoding="utf-8"))
            assert saved["channels"]["telegram"]["token"] == "${MY_TOKEN}"

        cron_path = tmp_path / "legacy_cron" / "config.json"
        cron_path.parent.mkdir()
        cron_path.write_text(
            json.dumps({"agents": {"defaults": {"dream": {"cron": "0 */4 * * *"}}}}),
            encoding="utf-8",
        )
        config = load_config(cron_path)
        config.agents.defaults.max_tokens = 1234
        save_config(config, cron_path)
        saved = json.loads(cron_path.read_text(encoding="utf-8"))
        assert saved["agents"]["defaults"]["dream"]["cron"] == "0 */4 * * *"
        reloaded = load_config(cron_path)
        schedule = reloaded.agents.defaults.dream.build_schedule("UTC")
        assert schedule.kind == "cron"
        assert schedule.expr == "0 */4 * * *"

    def test_save_config_excludes_oauth_credentials_while_preserving_settings(self, tmp_path):
        excluded_path = tmp_path / "oauth_excluded" / "config.json"
        excluded_path.parent.mkdir()
        excluded_path.write_text(
            json.dumps(
                {
                    "agents": {"defaults": {"dream": {"cron": "0 */4 * * *"}}},
                    "providers": {
                        "openaiCodex": {"apiKey": "codex-secret"},
                        "xaiGrok": {"apiKey": "xai-secret"},
                        "githubCopilot": {"apiKey": "copilot-secret"},
                        "groq": {"apiKey": "groq-secret"},
                    },
                }
            ),
            encoding="utf-8",
        )
        save_config(load_config(excluded_path), excluded_path)
        saved = json.loads(excluded_path.read_text(encoding="utf-8"))
        assert saved["agents"]["defaults"]["dream"]["cron"] == "0 */4 * * *"
        assert "openaiCodex" not in saved["providers"]
        assert "xaiGrok" not in saved["providers"]
        assert "githubCopilot" not in saved["providers"]
        assert saved["providers"]["groq"]["apiKey"] == "groq-secret"

        proxy = "http://127.0.0.1:23458"
        codex_path = tmp_path / "codex_proxy" / "config.json"
        codex_path.parent.mkdir()
        save_config(
            Config.model_validate(
                {
                    "network": {"proxy": proxy},
                    "providers": {
                        "openaiCodex": {
                            "apiKey": "codex-secret",
                            "useProxy": True,
                            "extraBody": {"service_tier": "priority"},
                        },
                        "groq": {"apiKey": "groq-secret"},
                    },
                }
            ),
            codex_path,
        )
        saved = json.loads(codex_path.read_text(encoding="utf-8"))
        assert saved["providers"]["openaiCodex"] == {
            "extraBody": {"service_tier": "priority"},
            "useProxy": True,
        }
        assert saved["providers"]["groq"]["apiKey"] == "groq-secret"
        reloaded = load_config(codex_path)
        assert reloaded.network.proxy == proxy
        assert reloaded.providers.openai_codex.use_proxy is True
        assert reloaded.providers.openai_codex.extra_body == {"service_tier": "priority"}
        assert reloaded.providers.openai_codex.api_key is None

        grok_path = tmp_path / "grok_proxy" / "config.json"
        grok_path.parent.mkdir()
        save_config(
            Config.model_validate(
                {
                    "network": {"proxy": proxy},
                    "providers": {
                        "xaiGrok": {
                            "apiKey": "must-not-be-saved",
                            "useProxy": True,
                            "extraBody": {"parallel_tool_calls": False},
                        }
                    },
                }
            ),
            grok_path,
        )
        saved = json.loads(grok_path.read_text(encoding="utf-8"))
        assert saved["providers"]["xaiGrok"] == {
            "extraBody": {"parallel_tool_calls": False},
            "useProxy": True,
        }
        assert "must-not-be-saved" not in grok_path.read_text(encoding="utf-8")
        reloaded = load_config(grok_path)
        assert reloaded.network.proxy == proxy
        assert reloaded.providers.xai_grok.use_proxy is True
        assert reloaded.providers.xai_grok.extra_body == {"parallel_tool_calls": False}
        assert reloaded.providers.xai_grok.api_key is None

        combined_path = tmp_path / "oauth_combined" / "config.json"
        combined_path.parent.mkdir()
        save_config(
            Config.model_validate(
                {
                    "network": {"proxy": "http://127.0.0.1:7890"},
                    "providers": {
                        "openaiCodex": {
                            "apiKey": "codex-secret",
                            "extraBody": {"service_tier": "${CODEX_SERVICE_TIER}"},
                        },
                        "xaiGrok": {
                            "apiKey": "xai-secret",
                            "useProxy": True,
                            "extraBody": {"parallel_tool_calls": False},
                        },
                    },
                }
            ),
            combined_path,
        )
        saved_text = combined_path.read_text(encoding="utf-8")
        saved = json.loads(saved_text)
        assert saved["providers"]["openaiCodex"] == {
            "extraBody": {"service_tier": "${CODEX_SERVICE_TIER}"}
        }
        assert saved["providers"]["xaiGrok"] == {
            "extraBody": {"parallel_tool_calls": False},
            "useProxy": True,
        }
        assert "codex-secret" not in saved_text
        assert "xai-secret" not in saved_text

    def test_resolve_config_preserves_excluded_fields(self, tmp_path, monkeypatch):
        no_refs_path = tmp_path / "no_refs" / "config.json"
        no_refs_path.parent.mkdir()
        no_refs_path.write_text(
            json.dumps({"providers": {"openaiCodex": {"apiKey": "secret"}}}),
            encoding="utf-8",
        )
        raw = load_config(no_refs_path)
        assert raw.providers.openai_codex.api_key == "secret"
        resolved = resolve_config_env_vars(raw)
        assert resolved.providers.openai_codex.api_key == "secret"

        with monkeypatch.context() as mp:
            mp.setenv("TEST_API_KEY", "resolved-key")
            with_refs_path = tmp_path / "with_refs" / "config.json"
            with_refs_path.parent.mkdir()
            with_refs_path.write_text(
                json.dumps(
                    {
                        "providers": {
                            "openaiCodex": {"apiKey": "secret"},
                            "groq": {"apiKey": "${TEST_API_KEY}"},
                        }
                    }
                ),
                encoding="utf-8",
            )
            raw = load_config(with_refs_path)
            resolved = resolve_config_env_vars(raw)
            assert resolved.providers.groq.api_key == "resolved-key"
            assert resolved.providers.openai_codex.api_key == "secret"
