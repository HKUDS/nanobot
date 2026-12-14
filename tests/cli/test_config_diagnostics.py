import json

import pytest
from typer.testing import CliRunner

from nanobot.cli.commands import app
from nanobot.gateway import GatewayRuntime, GatewayStartOptions, GatewayStatus, RuntimeResult

runner = CliRunner()

_ANTHROPIC_BACKEND_CASES = (
    ("anthropic", "anthropic", "claude-sonnet-4-5", "ANTHROPIC_API_KEY", "Anthropic"),
    ("kimi_coding", "kimiCoding", "kimi-for-coding", "KIMI_CODING_API_KEY", "Kimi Coding"),
    (
        "minimax_anthropic",
        "minimaxAnthropic",
        "MiniMax-M2.7-highspeed",
        "MINIMAX_API_KEY",
        "MiniMax (Anthropic)",
    ),
)


def _without_rendered_line_breaks(output: str) -> str:
    return "".join(output.splitlines())


def _write_ready_config(config_path, *, channels: dict | None = None) -> None:
    config_path.write_text(
        json.dumps(
            {
                "agents": {
                    "defaults": {
                        "model": "ollama/llama3.2",
                        "provider": "ollama",
                    }
                },
                "providers": {
                    "ollama": {
                        "apiBase": "http://localhost:11434/v1",
                    }
                },
                "channels": channels or {},
            }
        ),
        encoding="utf-8",
    )


def test_status_provider_readiness_and_setup_guidance(tmp_path, monkeypatch) -> None:
    from nanobot.providers.bedrock_provider import BedrockProvider

    # 1) Ready provider reports status and next step.
    ready_dir = tmp_path / "ready"
    ready_dir.mkdir()
    config_path = ready_dir / "config.json"
    _write_ready_config(config_path)

    result = runner.invoke(app, ["status", "--config", str(config_path)])

    assert result.exit_code == 0
    assert "Agent: ✓ provider/model configuration is ready" in result.stdout
    assert "Ollama:" in result.stdout
    assert "Model: ollama/llama3.2" in result.stdout
    assert 'nanobot agent -m "Hello!"' in result.stdout
    assert "Status does not call the model" in result.stdout

    # 2) Bedrock validation does not construct a provider client.
    bedrock_dir = tmp_path / "bedrock"
    bedrock_dir.mkdir()
    bedrock_config = bedrock_dir / "config.json"
    bedrock_config.write_text(
        json.dumps(
            {
                "agents": {
                    "defaults": {
                        "model": "bedrock/amazon.nova-lite-v1:0",
                        "provider": "bedrock",
                    }
                },
                "providers": {"bedrock": {"region": "us-east-1"}},
            }
        ),
        encoding="utf-8",
    )

    def _unexpected_init(*_args, **_kwargs) -> None:
        pytest.fail("status must not construct a provider client")

    with monkeypatch.context() as mp:
        mp.setattr(BedrockProvider, "__init__", _unexpected_init)
        result = runner.invoke(app, ["status", "--config", str(bedrock_config)])

    assert result.exit_code == 0
    assert "Agent: ✓ provider/model configuration is ready" in result.stdout
    assert "Status does not call the model or verify network access" in result.stdout

    # 3) Status readiness ignores invalid disabled channel configuration.
    channel_dir = tmp_path / "channel"
    channel_dir.mkdir()
    channel_config = channel_dir / "config.json"
    _write_ready_config(
        channel_config,
        channels={"websocket": {"enabled": False, "path": "missing-slash"}},
    )

    result = runner.invoke(app, ["status", "--config", str(channel_config)])

    assert result.exit_code == 0
    assert "Agent: ✓ provider/model configuration is ready" in result.stdout
    assert "channels.websocket" not in result.stdout

    # 4) Empty config reports missing provider with shortest setup routes.
    empty_dir = tmp_path / "empty"
    empty_dir.mkdir()
    empty_config = empty_dir / "config.json"
    empty_config.write_text("{}", encoding="utf-8")

    result = runner.invoke(app, ["status", "--config", str(empty_config)])

    assert result.exit_code == 0
    assert "Agent: ✗" in result.stdout
    assert "No provider is configured for model" in result.stdout
    assert "Settings → Models" in _without_rendered_line_breaks(result.stdout)
    assert "nanobot onboard --wizard" in result.stdout
    assert "nanobot status --config" in result.stdout

    # 5) Missing file points to setup while preserving exit code 0.
    missing_config = tmp_path / "missing.json"

    result = runner.invoke(app, ["status", "--config", str(missing_config)])

    assert result.exit_code == 0
    assert "configuration file not found" in result.stdout
    assert "nanobot webui" in result.stdout
    assert "nanobot onboard --wizard" in result.stdout


def test_status_anthropic_backend_key_diagnostics(tmp_path, monkeypatch) -> None:
    for provider, provider_key, model, env_name, label in _ANTHROPIC_BACKEND_CASES:
        # Missing API key case.
        missing_dir = tmp_path / f"{provider}_missing"
        missing_dir.mkdir()
        missing_config = missing_dir / "config.json"
        missing_config.write_text(
            json.dumps(
                {
                    "agents": {"defaults": {"model": model, "provider": provider}},
                    "providers": {provider_key: {}},
                }
            ),
            encoding="utf-8",
        )
        with monkeypatch.context() as mp:
            mp.delenv("ANTHROPIC_API_KEY", raising=False)
            mp.delenv(env_name, raising=False)
            result = runner.invoke(app, ["status", "--config", str(missing_config)])
        output = _without_rendered_line_breaks(result.stdout)

        assert result.exit_code == 0, provider
        assert f"Agent: ✗ No API key configured for provider '{provider}'." in output, provider
        assert f"{label}: not set" in output, provider
        assert "provider/model configuration is ready" not in output, provider
        assert 'Next: nanobot agent -m "Hello!"' not in output, provider
        assert "Settings → Models" in output, provider

        # Resolved ${ENV} API key case.
        resolved_dir = tmp_path / f"{provider}_resolved"
        resolved_dir.mkdir()
        resolved_config = resolved_dir / "config.json"
        resolved_config.write_text(
            json.dumps(
                {
                    "agents": {"defaults": {"model": model, "provider": provider}},
                    "providers": {provider_key: {"apiKey": f"${{{env_name}}}"}},
                }
            ),
            encoding="utf-8",
        )
        with monkeypatch.context() as mp:
            mp.setenv(env_name, "test-api-key")
            result = runner.invoke(app, ["status", "--config", str(resolved_config)])

        assert result.exit_code == 0, provider
        assert "Agent: ✓ provider/model configuration is ready" in result.stdout, provider
        assert f"{label}: ✓" in result.stdout, provider
        assert 'nanobot agent -m "Hello!"' in result.stdout, provider


def test_status_config_errors_redaction_and_missing_env_vars(tmp_path, monkeypatch) -> None:
    # 1) Invalid JSON reports line/column without a traceback.
    broken_config = tmp_path / "broken.json"
    broken_config.write_text("{broken", encoding="utf-8")

    result = runner.invoke(app, ["status", "--config", str(broken_config)])

    assert result.exit_code == 1
    assert "Invalid configuration" in result.stdout
    assert "JSON syntax error at line 1, column 2" in result.stdout
    assert "Traceback" not in result.stdout

    # 2) Schema error reports field path without leaking secrets or Pydantic URLs.
    secret = "should-never-appear"
    secret_config = tmp_path / "secret.json"
    secret_config.write_text(
        json.dumps({"providers": {"openrouter": {"apiKey": [secret]}}}),
        encoding="utf-8",
    )

    result = runner.invoke(app, ["status", "--config", str(secret_config)])

    assert result.exit_code == 1
    assert "providers.openrouter.apiKey" in result.stdout
    assert secret not in result.stdout
    assert "input_value" not in result.stdout
    assert "errors.pydantic.dev" not in result.stdout

    # 3) Unset env placeholder reports field and variable name without marking provider ready.
    name = "NANOBOT_TEST_STATUS_MISSING"
    env_config = tmp_path / "missing_env.json"
    env_config.write_text(
        json.dumps({"providers": {"openrouter": {"apiKey": f"${{{name}}}"}}}),
        encoding="utf-8",
    )
    with monkeypatch.context() as mp:
        mp.delenv(name, raising=False)
        result = runner.invoke(app, ["status", "--config", str(env_config)])

    assert result.exit_code == 0
    assert "providers.openrouter.apiKey" in result.stdout
    assert name in result.stdout
    assert "OpenRouter: not set" in result.stdout
    assert "OpenRouter: ✓" not in result.stdout


def test_entrypoint_invalid_config_and_provider_setup_errors(tmp_path, monkeypatch) -> None:
    # 1) WebUI reports malformed environment config without leaking value or creating config file.
    env_dir = tmp_path / "env_error"
    env_dir.mkdir()
    missing_config = env_dir / "missing.json"
    invalid_value = "sensitive-not-json"
    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_PROVIDERS", invalid_value)
        result = runner.invoke(
            app,
            ["webui", "--config", str(missing_config), "--yes", "--no-open"],
        )

    assert result.exit_code == 1
    assert isinstance(result.exception, SystemExit)
    assert "Environment-based configuration could not be parsed" in result.stdout
    assert "nanobot status --config" in result.stdout
    assert invalid_value not in result.stdout
    assert not missing_config.exists()

    # 2) WebUI and agent entrypoints point invalid JSON configs to `nanobot status`.
    for idx, args in enumerate((["webui", "--yes", "--no-open"], ["agent", "--message", "hello"])):
        case_dir = tmp_path / f"invalid_json_{idx}"
        case_dir.mkdir()
        config_path = case_dir / "config.json"
        config_path.write_text("{broken", encoding="utf-8")

        result = runner.invoke(app, [*args, "--config", str(config_path)])

        assert result.exit_code == 1, args
        assert "Invalid configuration" in result.stdout, args
        assert "nanobot status --config" in result.stdout, args
        assert "Traceback" not in result.stdout, args

    # 3) Agent provider setup failure points to shortest routes without creating workspace.
    agent_dir = tmp_path / "agent_no_provider"
    agent_dir.mkdir()
    agent_config = agent_dir / "config.json"
    agent_workspace = agent_dir / "workspace"
    agent_config.write_text(
        json.dumps({"agents": {"defaults": {"workspace": str(agent_workspace)}}}),
        encoding="utf-8",
    )

    result = runner.invoke(
        app,
        ["agent", "--message", "hello", "--config", str(agent_config)],
    )
    output = _without_rendered_line_breaks(result.stdout)

    assert result.exit_code == 1
    assert "Agent cannot start: No provider is configured for model" in output
    assert "Settings → Models" in output
    assert "nanobot onboard --wizard" in output
    assert "nanobot status --config" in output
    assert "Traceback" not in output
    assert not agent_workspace.exists()

    # 4) Gateway entrypoints fail before managed start when WebUI is disabled and no provider is configured.
    def unexpected_managed_start(*_args, **_kwargs) -> RuntimeResult:
        pytest.fail("provider validation must fail before a managed gateway start")

    for idx, args in enumerate((["gateway"], ["gateway", "--background"], ["gateway", "restart"])):
        case_dir = tmp_path / f"gateway_no_provider_{idx}"
        case_dir.mkdir()
        config_path = case_dir / "explicit-gateway-config.json"
        workspace = case_dir / "workspace"
        config_path.write_text(
            json.dumps(
                {
                    "agents": {"defaults": {"workspace": str(workspace)}},
                    "channels": {"websocket": {"enabled": False}},
                }
            ),
            encoding="utf-8",
        )
        with monkeypatch.context() as mp:
            mp.setattr(GatewayRuntime, "start_background", unexpected_managed_start)
            mp.setattr(GatewayRuntime, "restart", unexpected_managed_start)
            result = runner.invoke(app, [*args, "--config", str(config_path)])
        output = _without_rendered_line_breaks(result.stdout)

        assert result.exit_code == 1, args
        assert "Gateway cannot start: No provider is configured for model" in output, args
        assert "Settings → Models" in output, args
        assert "nanobot onboard --wizard" in output, args
        assert "nanobot status --config" in output, args
        assert config_path.name in output, args
        assert "Traceback" not in output, args
        assert not workspace.exists(), args


def test_gateway_unconfigured_webui_setup_mode(tmp_path, monkeypatch) -> None:
    webui_port = 18776
    bootstrap_secret = "must-not-appear-in-gateway-output"

    # 1) Managed start/restart allows WebUI setup mode with redacted bootstrap credentials.
    for args, start_mode in (
        (["gateway", "--background"], "background"),
        (["gateway", "restart"], "restart"),
    ):
        for secret_field in ("tokenIssueSecret", "token"):
            case_dir = tmp_path / f"{start_mode}_{secret_field}"
            case_dir.mkdir()
            config_path = case_dir / "explicit-gateway-config.json"
            workspace = case_dir / "workspace"
            config_path.write_text(
                json.dumps(
                    {
                        "agents": {"defaults": {"workspace": str(workspace)}},
                        "channels": {
                            "websocket": {
                                "enabled": True,
                                "host": "127.0.0.1",
                                "port": webui_port,
                                secret_field: bootstrap_secret,
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            started_options: list[tuple[str, GatewayStartOptions]] = []
            status = GatewayStatus(
                running=True,
                pid=12345,
                state_path=case_dir / "gateway.json",
                log_path=case_dir / "gateway.log",
                started_at="2026-07-28T00:00:00Z",
                port=18790,
                reason="running",
            )

            def fake_start_background(
                _runtime: GatewayRuntime,
                options: GatewayStartOptions,
                _started=started_options,
                _status=status,
            ) -> RuntimeResult:
                _started.append(("background", options))
                return RuntimeResult(True, "gateway_started_background", _status)

            def fake_restart(
                _runtime: GatewayRuntime,
                options: GatewayStartOptions,
                *,
                timeout_s: int,
                _started=started_options,
                _status=status,
            ) -> RuntimeResult:
                assert timeout_s == 20
                _started.append(("restart", options))
                return RuntimeResult(True, "gateway_started_background", _status)

            with monkeypatch.context() as mp:
                mp.setattr(GatewayRuntime, "start_background", fake_start_background)
                mp.setattr(GatewayRuntime, "restart", fake_restart)
                mp.setattr(
                    "nanobot.cli.webui_support.ensure_webui_bundle",
                    lambda **_kwargs: None,
                )
                result = runner.invoke(app, [*args, "--config", str(config_path)])
            output = _without_rendered_line_breaks(result.stdout)
            case_label = f"{start_mode}/{secret_field}"

            assert result.exit_code == 0, case_label
            assert "Provider/model setup is incomplete: No provider is configured for model" in output, case_label
            assert "Gateway will start so you can configure a provider and model" in output, case_label
            assert "WebUI Settings" in output, case_label
            assert "Models." in output, case_label
            assert f"WebUI: http://127.0.0.1:{webui_port}" in output, case_label
            assert f"channels.websocket.{secret_field}" in output, case_label
            if secret_field == "token":
                assert "channels.websocket.tokenIssueSecret" not in output, case_label
            assert "bootstrapSecret" not in output, case_label
            assert bootstrap_secret not in output, case_label
            assert "Gateway cannot start" not in output, case_label
            assert started_options == [
                (
                    start_mode,
                    GatewayStartOptions(
                        port=18790,
                        config_path=str(config_path.resolve()),
                    ),
                )
            ], case_label
            assert not workspace.exists(), case_label

    # 2) Invalid WebUI port blocks entering unconfigured setup mode.
    invalid_dir = tmp_path / "invalid_webui_setup"
    invalid_dir.mkdir()
    invalid_config = invalid_dir / "invalid-webui-config.json"
    invalid_workspace = invalid_dir / "workspace"
    invalid_config.write_text(
        json.dumps(
            {
                "agents": {"defaults": {"workspace": str(invalid_workspace)}},
                "channels": {
                    "websocket": {
                        "enabled": True,
                        "port": "not-a-port",
                    }
                },
            }
        ),
        encoding="utf-8",
    )

    result = runner.invoke(app, ["gateway", "--config", str(invalid_config)])
    output = _without_rendered_line_breaks(result.stdout)

    assert result.exit_code == 1
    assert "Gateway configuration is invalid." in output
    assert "channels.websocket.port" in output
    assert "Provider/model setup is incomplete" not in output
    assert "Traceback" not in output
    assert not invalid_workspace.exists()


def test_runtime_websocket_config_validation_and_redaction(tmp_path) -> None:
    # 1) Invalid runtime port errors are redacted, actionable, and avoid creating workspace.
    for idx, (args, summary, retry_command) in enumerate(
        (
            (["webui", "--yes", "--no-open"], "WebUI configuration is invalid.", "nanobot webui --config"),
            (["gateway"], "Gateway configuration is invalid.", "nanobot gateway --config"),
        )
    ):
        case_dir = tmp_path / f"invalid_port_{idx}"
        case_dir.mkdir()
        config_path = case_dir / "explicit-runtime-config.json"
        workspace = case_dir / "workspace"
        invalid_value = "sensitive-not-a-port"
        _write_ready_config(
            config_path,
            channels={"websocket": {"enabled": True, "port": invalid_value}},
        )
        data = json.loads(config_path.read_text(encoding="utf-8"))
        data["agents"]["defaults"]["workspace"] = str(workspace)
        config_path.write_text(json.dumps(data), encoding="utf-8")

        result = runner.invoke(app, [*args, "--config", str(config_path)])
        output = _without_rendered_line_breaks(result.stdout)

        assert result.exit_code == 1, args
        assert summary in output, args
        assert "channels.websocket.port" in output, args
        assert retry_command in output, args
        assert config_path.name in output, args
        assert invalid_value not in output, args
        assert "input_value" not in output, args
        assert "errors.pydantic.dev" not in output, args
        assert "Traceback" not in output, args
        assert not workspace.exists(), args

    # 2) Wildcard hosts require auth and display field names in camelCase.
    for host_idx, host in enumerate(("0.0.0.0", "::")):
        for cmd_idx, args in enumerate((["webui", "--yes", "--no-open"], ["gateway"])):
            case_dir = tmp_path / f"wildcard_{host_idx}_{cmd_idx}"
            case_dir.mkdir()
            config_path = case_dir / "wildcard-no-auth.json"
            _write_ready_config(
                config_path,
                channels={"websocket": {"enabled": True, "host": host}},
            )

            result = runner.invoke(app, [*args, "--config", str(config_path)])
            output = _without_rendered_line_breaks(result.stdout)
            case_label = f"{host}/{args[0]}"

            assert result.exit_code == 1, case_label
            assert host in output, case_label
            assert "tokenIssueSecret" in output, case_label
            assert "trustedProxyAuth" in output, case_label
            assert "token_issue_secret" not in output, case_label
            assert "trusted_proxy_auth" not in output, case_label
            assert "Value does not satisfy this setting's requirements." not in output, case_label
            assert "Traceback" not in output, case_label

    # 3) publicWsUrl rules redact embedded credentials and enforce matching path.
    secret = "super-secret-url-password"
    for idx, args in enumerate((["webui", "--yes", "--no-open"], ["gateway"])):
        case_dir = tmp_path / f"ws_url_case_{idx}"
        case_dir.mkdir()
        bad_url_config = case_dir / "bad-public-ws-url.json"
        _write_ready_config(
            bad_url_config,
            channels={
                "websocket": {
                    "enabled": True,
                    "publicWsUrl": f"http://user:{secret}@example.test/ws",
                }
            },
        )

        bad_result = runner.invoke(app, [*args, "--config", str(bad_url_config)])
        bad_output = _without_rendered_line_breaks(bad_result.stdout)

        assert bad_result.exit_code == 1, args
        assert "channels.websocket.publicWsUrl" in bad_output, args
        assert "publicWsUrl must be an absolute ws:// or wss:// URL without credentials." in bad_output, args
        assert "Value does not satisfy this setting's requirements." not in bad_output, args
        assert secret not in bad_output, args

        mismatch_config = case_dir / "mismatch-public-ws-url.json"
        _write_ready_config(
            mismatch_config,
            channels={
                "websocket": {
                    "enabled": True,
                    "path": "/ws",
                    "publicWsUrl": "wss://example.test/other",
                }
            },
        )

        mismatch_result = runner.invoke(app, [*args, "--config", str(mismatch_config)])
        mismatch_output = _without_rendered_line_breaks(mismatch_result.stdout)

        assert mismatch_result.exit_code == 1, args
        assert "publicWsUrl path must match path." in mismatch_output, args
        assert "public_ws_url" not in mismatch_output, args
        assert "Value does not satisfy this setting's requirements." not in mismatch_output, args
