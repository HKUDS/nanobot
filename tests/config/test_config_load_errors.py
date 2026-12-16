import json

import pytest

from nanobot.config.errors import ConfigLoadError
from nanobot.config.loader import load_config, resolve_config_env_vars, save_config


def test_load_config_defaults_env_resolution_and_legacy_cleanup(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Missing file falls back to defaults and sets runtime_data_dir.
    missing_path = tmp_path / "missing_case" / "instance" / "missing.json"
    missing_cfg = load_config(missing_path)
    assert missing_cfg.agents.defaults.model
    assert missing_cfg.runtime_data_dir == missing_path.parent

    # Env resolution preserves runtime_data_dir.
    with monkeypatch.context() as mp:
        env_path = tmp_path / "env_case" / "instance" / "config.json"
        env_path.parent.mkdir(parents=True)
        env_path.write_text('{"providers": {"openai": {"apiKey": "${TEST_API_KEY}"}}}', encoding="utf-8")
        mp.setenv("TEST_API_KEY", "resolved")
        resolved = resolve_config_env_vars(load_config(env_path), config_path=env_path)
        assert resolved.runtime_data_dir == env_path.parent

    # Pre-removal config with retired service secret loads cleanly and drops retired section on save.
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


@pytest.mark.parametrize("field,value", [("busyPolicy", "followup"), ("debounceMs", "800"), ("debounceMs", 10001)])
def test_invalid_channel_input_policy_names_the_override(tmp_path, field, value):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"channels": {"telegram": {field: value}}}), encoding="utf-8")
    with pytest.raises(ConfigLoadError) as exc:
        load_config(path)
    assert f"channels.telegram.{field}" in str(exc.value)


def test_load_config_fails_fast_on_invalid_json_root_and_schema(tmp_path) -> None:
    # Invalid JSON fails fast with line/column info.
    bad_json = tmp_path / "bad_json.json"
    bad_json.write_text("{broken json", encoding="utf-8")
    with pytest.raises(ConfigLoadError) as exc_info:
        load_config(bad_json)
    assert exc_info.value.kind == "invalid_json"
    assert "line 1, column 2" in str(exc_info.value)

    # Non-object JSON roots are rejected with expected type details.
    for i, (content, root_type) in enumerate([("[]", "list"), ("null", "NoneType"), ('"value"', "str")]):
        root_path = tmp_path / f"root_{i}.json"
        root_path.write_text(content, encoding="utf-8")
        with pytest.raises(ConfigLoadError) as exc_info:
            load_config(root_path)
        assert exc_info.value.kind == "invalid_root"
        assert f"Expected an object, but found {root_type}." in str(exc_info.value)

    # Invalid schema fails fast with clean field message and no pydantic URLs/input dumps.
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

    # Malformed tools and exec sections produce structured invalid_schema errors.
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
    # Malformed environment variable value is not echoed in error output.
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

    # Invalid secret value in config is not exposed.
    secret_path = tmp_path / "secret.json"
    secret = "should-never-appear"
    secret_path.write_text(
        json.dumps({"providers": {"openrouter": {"apiKey": [secret]}}}),
        encoding="utf-8",
    )
    with pytest.raises(ConfigLoadError) as exc_info:
        load_config(secret_path)
    assert secret not in str(exc_info.value)

    # Untrusted dynamic dict keys (e.g. MCP server names) are redacted in error location.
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

    # Custom validator errors do not echo untrusted values.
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
