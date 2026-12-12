import json

import pytest

from nanobot.config.errors import ConfigLoadError
from nanobot.config.loader import (
    load_config,
    resolve_config_env_vars,
    resolve_env_refs,
    save_config,
)
from nanobot.config.schema import Config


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
        # Resolves env vars on demand while load_config keeps raw templates.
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

        # Missing env var reports the dotted config field and variable name.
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

        # Invalid resolved shared proxy raises structured ConfigLoadError (not raw ValueError).
        from nanobot.config.network import NetworkConfig

        with monkeypatch.context() as mp:
            mp.setenv("BAD_PROXY", "file:///bad")
            config = Config(network=NetworkConfig(proxy="${BAD_PROXY}"))
            with pytest.raises(ConfigLoadError) as exc_info:
                resolve_config_env_vars(config, config_path=tmp_path / "bad_proxy.json")
            assert exc_info.value.kind == "invalid_schema"
            assert "network.proxy" in str(exc_info.value)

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
        # Pure-credential OAuth provider blocks are excluded on save.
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

        # Non-credential proxy/extraBody settings are preserved for OpenAI Codex.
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

        # Non-credential settings are preserved for xAI Grok without leaking apiKey.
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

        # Combined OAuth provider blocks preserve env templates and settings without secrets.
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
        """Regression: fields with ``exclude=True`` (e.g. ProviderConfig.openai_codex)
        must survive ``resolve_config_env_vars`` both with and without ``${VAR}``
        references elsewhere in the config."""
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
