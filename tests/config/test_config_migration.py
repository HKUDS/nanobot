import json
import socket
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest
from typer.testing import CliRunner

from nanobot.cli.commands import app
from nanobot.config import home, loader
from nanobot.config.loader import load_config, resolve_config_env_vars, save_config
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import Config
from nanobot.security.network import validate_url_target


@pytest.fixture(autouse=True)
def isolate_paths(monkeypatch):
    monkeypatch.setattr(home, "_home_path", None)
    monkeypatch.setattr(loader, "_current_config_path", None)


def _invoke(selected, *args):
    return CliRunner(env={"COLUMNS": "300"}).invoke(app, ["--home", str(selected), *args])


def _seed_binding(selected, config, workspace=None):
    path = selected / "gateway-selectors.json"
    saved = json.dumps({"config": str(config), "workspace": str(workspace) if workspace else None})
    path.write_text(saved)
    return path, saved


def _fake_resolve(host: str, results: list[str]):
    def _resolver(hostname, port, family=0, type_=0):
        if hostname == host:
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 0)) for ip in results]
        raise socket.gaierror(f"cannot resolve {hostname}")
    return _resolver


def test_onboard_backfill_workspace_restriction_and_env_only_runtime(tmp_path, monkeypatch) -> None:
    from typer.testing import CliRunner

    from nanobot.channels.plugin import load_channel_package
    from nanobot.cli.commands import app
    from nanobot.cli.runtime_config import _load_runtime_config

    backfill_dir = tmp_path / "backfill"
    backfill_dir.mkdir()
    config_path = backfill_dir / "config.json"
    workspace = backfill_dir / "workspace"
    config_path.write_text(
        json.dumps(
            {
                "channels": {
                    "qq": {
                        "enabled": False,
                        "appId": "",
                        "secret": "",
                        "allowFrom": [],
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader.get_config_path", lambda: config_path)
        mp.setattr("nanobot.cli.commands.get_workspace_path", lambda _workspace=None: workspace)
        mp.setattr(
            "nanobot.channels.registry.discover_plugins",
            lambda: {"qq": load_channel_package("qq")},
        )
        mp.setattr(
            "nanobot.channels.registry.discover_all",
            lambda: pytest.fail("onboarding must not import channel runtimes"),
        )
        result = CliRunner().invoke(app, ["onboard"], input="n\n")

    assert result.exit_code == 0
    saved = json.loads(config_path.read_text(encoding="utf-8"))
    assert saved["channels"]["qq"]["msgFormat"] == "plain"

    cases = [
        (None, None, True),
        (None, False, False),
        ({}, None, False),
        ({}, True, True),
        ({"tools": {"restrictToWorkspace": False}}, None, False),
        ({"tools": {"restrictToWorkspace": True}}, None, True),
        ({"tools": {"exec": {"restrictToWorkspace": True}}}, None, True),
    ]
    for i, (existing, override, restricted) in enumerate(cases):
        case_dir = tmp_path / f"workspace_case_{i}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        if existing is not None:
            path.write_text(json.dumps(existing), encoding="utf-8")
        with monkeypatch.context() as mp:
            if override is not None:
                mp.setenv("NANOBOT_TOOLS__RESTRICT_TO_WORKSPACE", json.dumps(override))
            mp.setattr("nanobot.config.loader.get_config_path", lambda p=path: p)
            mp.setattr("nanobot.cli.commands._onboard_plugins", lambda _path: None)
            mp.setattr("nanobot.utils.helpers.sync_workspace_templates", lambda _path: None)
            result = CliRunner().invoke(app, ["onboard", "--refresh", "--workspace", str(case_dir / "workspace")])
            ctx = f"case={i}, existing={existing}, override={override}"
            assert result.exit_code == 0, f"{ctx}: {result.output}"
            assert json.loads(path.read_text(encoding="utf-8"))["tools"]["restrictToWorkspace"] is restricted, ctx
            assert load_config(path).tools.restrict_to_workspace is restricted, ctx

    env_dir = tmp_path / "env_only"
    env_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader.get_config_path", lambda: env_dir / "config.json")
        mp.setenv("NANOBOT_AGENTS__DEFAULTS__WORKSPACE", str(env_dir / "project"))
        config = _load_runtime_config()
    assert config.workspace_path == env_dir / "project"
    assert config.tools.restrict_to_workspace is False
    assert not (env_dir / "config.json").exists()


@pytest.mark.parametrize("settings", [
    {"my": {"enable": False, "allowSet": True}},
    {"myEnabled": False, "mySet": True},
    {"learnAboutRuntime": {"enable": False}},
    {"learn_about_runtime": {"enable": False}},
    {"my": 1, "myEnabled": True, "learnAboutRuntime": []},
])
def test_retired_runtime_inspection_settings_are_ignored_on_load_and_dropped_on_save(tmp_path, settings) -> None:
    path = tmp_path / "config.json"
    original = json.dumps({"tools": {**settings, "maxSessionMessagesPerMinute": 37}})
    path.write_text(original, encoding="utf-8")

    config = load_config(path)
    assert config.tools.max_session_messages_per_minute == 37
    assert path.read_text(encoding="utf-8") == original

    save_config(config, path)
    tools = json.loads(path.read_text(encoding="utf-8"))["tools"]
    assert not {"my", "myEnabled", "mySet", "learnAboutRuntime", "learn_about_runtime"}.intersection(tools)
    assert tools["maxSessionMessagesPerMinute"] == 37


@pytest.mark.parametrize("enabled", [False, "off", True, None])
def test_save_preserves_only_explicit_heartbeat_switch_for_import(tmp_path, enabled) -> None:
    path = tmp_path / "config.json"
    old = {"gateway": {"heartbeat": {"enabled": enabled, "intervalS": 5}}}
    path.write_text(json.dumps(old), encoding="utf-8")
    save_config(Config(), path)
    saved = json.loads(path.read_text(encoding="utf-8"))["gateway"]
    if enabled is None:
        assert "heartbeat" not in saved
    else:
        assert saved["heartbeat"] == {"enabled": enabled}
    assert "heartbeat" not in load_config(path).gateway.model_dump()


def test_security_and_webui_tool_config_defaults_aliases_and_ssrf_reset(tmp_path) -> None:
    whitelisted = tmp_path / "whitelisted.json"
    whitelisted.write_text(
        json.dumps({"tools": {"ssrfWhitelist": ["100.64.0.0/10"]}}),
        encoding="utf-8",
    )
    defaulted = tmp_path / "defaulted.json"
    defaulted.write_text(json.dumps({}), encoding="utf-8")

    load_config(whitelisted)
    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("ts.local", ["100.100.1.1"])):
        ok, err = validate_url_target("http://ts.local/api")
        assert ok, err

    load_config(defaulted)
    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve("ts.local", ["100.100.1.1"])):
        ok, _ = validate_url_target("http://ts.local/api")
        assert not ok

    empty_tools = tmp_path / "empty_tools.json"
    empty_tools.write_text(json.dumps({"tools": {}}), encoding="utf-8")
    default_cfg = load_config(empty_tools)
    assert default_cfg.tools.webui_allow_local_service_access is True
    assert default_cfg.tools.webui_allow_remote_package_install is False

    legacy_preview = tmp_path / "legacy_preview.json"
    legacy_preview.write_text(
        json.dumps({"tools": {"allowLocalPreviewAccess": False}}),
        encoding="utf-8",
    )
    assert load_config(legacy_preview).tools.webui_allow_local_service_access is False

    camel_path = tmp_path / "camel.json"
    camel_path.write_text(
        json.dumps({"tools": {"webuiAllowRemotePackageInstall": True}}),
        encoding="utf-8",
    )
    snake_path = tmp_path / "snake.json"
    snake_path.write_text(
        json.dumps({"tools": {"webui_allow_remote_package_install": True}}),
        encoding="utf-8",
    )
    assert load_config(camel_path).tools.webui_allow_remote_package_install is True
    assert load_config(snake_path).tools.webui_allow_remote_package_install is True


@pytest.mark.parametrize(
    "command",
    [
        ["gateway"],
        ["webui", "--yes", "--no-open"],
        ["status"],
        ["onboard", "--refresh"],
        ["plugins", "list"],
        ["provider", "logout", "xai-grok"],
    ],
)
def test_missing_retained_config_is_not_recreated(command, tmp_path):
    config = tmp_path / "missing.json"
    binding, saved = _seed_binding(tmp_path, config)
    result = _invoke(tmp_path, *command)
    assert result.exit_code == 1, result.output
    assert "Config file not found" in result.output
    assert binding.name in result.output
    assert binding.read_text() == saved
    assert not config.exists()
    assert not (tmp_path / "config.json").exists()


def test_only_explicit_selectors_stick_and_relative_overrides_are_per_flag(tmp_path, monkeypatch):
    from nanobot.config.selectors import remember_home_selectors, resolve_home_selectors

    selected = tmp_path / "home"
    config = tmp_path / "profile.json"
    config.write_text('{"agents":{"defaults":{"workspace":"workspace-in-config"}}}')
    monkeypatch.chdir(tmp_path)
    _, workspace = resolve_home_selectors(selected, None, "project")
    remember_home_selectors(selected, config, workspace)
    assert json.loads((selected / "gateway-selectors.json").read_bytes()) == {
        "config": str(config), "workspace": str(tmp_path / "project"),
    }

    monkeypatch.chdir(selected)
    replacement = selected / "replacement.json"
    replacement.touch()
    assert resolve_home_selectors(selected, "replacement.json", None) == (str(replacement), workspace)
    assert resolve_home_selectors(selected, None, "new-project") == (str(config), str(selected / "new-project"))
    assert resolve_home_selectors(tmp_path / "other-home", None, None) == (None, None)
    assert resolve_home_selectors(None, "relative", "other") == ("relative", "other")

    remember_home_selectors(selected, replacement, None)
    assert resolve_home_selectors(selected, None, None) == (str(replacement), None)


@pytest.mark.parametrize("command", [["webui", "--yes"], ["gateway", "restart"]])
def test_missing_live_config_is_not_recreated(command, tmp_path, monkeypatch):
    from nanobot.gateway import GatewayRuntime

    config = tmp_path / "removed.json"
    status = SimpleNamespace(running=True, config_path=str(config), workspace=None, webui_port=None, command=())
    monkeypatch.setattr(GatewayRuntime, "status", lambda self: status)
    result = _invoke(tmp_path, *command)
    assert result.exit_code == 1, result.output
    assert "Config file not found" in result.output
    assert not config.exists()
    assert not (tmp_path / "gateway-selectors.json").exists()


def test_missing_saved_config_does_not_block_management_or_explicit_webui_setup(tmp_path, monkeypatch):
    import typer

    from nanobot.cli import webui

    config = tmp_path / "removed.json"
    binding, saved = _seed_binding(tmp_path, config)
    for command in (["gateway", "stop"], ["gateway", "logs", "--no-follow"]):
        result = _invoke(tmp_path, *command)
        assert result.exit_code == 0, result.output

    def finish_setup(path, **kwargs):
        assert path == tmp_path / "project"
        raise typer.Exit()

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(webui, "sync_workspace_templates", finish_setup)
    replacement = tmp_path / "custom" / "first-run.json"
    result = _invoke(tmp_path, "webui", "--config", "custom/first-run.json", "--workspace", "project", "--yes")
    assert result.exit_code == 0, result.output
    assert replacement.is_file()
    assert not config.exists()
    assert binding.read_text() == saved


def test_plugins_provider_and_onboard_respect_remembered_home_selectors(tmp_path, monkeypatch):
    import shlex

    from nanobot.channels.plugin import ChannelPlugin

    selected = tmp_path / "work home"
    selected.mkdir()
    external = tmp_path / "shared" / "config.json"
    external.parent.mkdir()
    external.write_text(json.dumps({"channels": {"example": {"enabled": True}}}), encoding="utf-8")
    workspace = tmp_path / "project"
    _seed_binding(selected, external, workspace)

    plugin = ChannelPlugin(name="example", display_name="Example", runtime="example.runtime:ExampleChannel")
    monkeypatch.setattr("nanobot.channels.registry.discover_plugins", lambda: {"example": plugin})
    monkeypatch.setattr("nanobot.optional_features.optional_dependency_groups", lambda: {})
    monkeypatch.setattr("nanobot.channels.registry.discover_all", lambda: {})
    monkeypatch.setattr("nanobot.utils.helpers.sync_workspace_templates", lambda _path: None)

    plugins_result = _invoke(selected, "plugins", "list")
    assert plugins_result.exit_code == 0, plugins_result.output
    assert "yes" in plugins_result.output
    assert not (selected / "config.json").exists()

    monkeypatch.setattr("nanobot.cli.provider._LOGIN_HANDLERS", {"xai_grok": lambda: None})
    provider_result = _invoke(selected, "provider", "login", "xai-grok", "--set-main")
    assert provider_result.exit_code == 0, provider_result.output
    assert json.loads(external.read_text(encoding="utf-8"))["agents"]["defaults"]["provider"] == "xai_grok"
    assert not (selected / "config.json").exists()

    onboard_result = _invoke(selected, "onboard", "--refresh")
    assert onboard_result.exit_code == 0, onboard_result.output
    assert not (selected / "config.json").exists()
    run_line = next(line.split("Run: ", 1)[1] for line in onboard_result.output.splitlines() if "Run: " in line)
    assert shlex.split(run_line)[:4] == ["nanobot", "--home", str(selected), "webui"]

    status_result = _invoke(selected, "status")
    assert status_result.exit_code == 0, status_result.output
    assert f"Home: {selected}" in status_result.output
    assert f"nanobot --home {shlex.quote(str(selected))}" in status_result.output


def test_shared_proxy_validation_and_env_resolution(tmp_path, monkeypatch):
    network = NetworkConfig()
    assert network.resolve_proxy(False) is None
    with pytest.raises(ValueError, match="Advanced"):
        network.resolve_proxy(True)

    for address in (
        "file:///tmp/proxy",
        "http://host:99999",
        "http://host/path",
        "http://user:secret@[",
    ):
        with pytest.raises(ValueError, match="proxy URL") as caught:
            NetworkConfig.normalize_proxy(address)
        assert address not in str(caught.value), f"address={address}"

    with monkeypatch.context() as mp:
        mp.setenv("SHARED_PROXY", "http://localhost:7890")
        config = Config(network=NetworkConfig(proxy="${SHARED_PROXY}"))
        config.tools.web.use_proxy = True
        resolved = resolve_config_env_vars(config)
        assert resolved.network.resolve_proxy(True) == "http://localhost:7890"
        assert config.network.proxy == "${SHARED_PROXY}"
        path = tmp_path / "env_ref" / "config.json"
        path.parent.mkdir()
        save_config(config, path)
        assert load_config(path).network.proxy == "${SHARED_PROXY}"


def test_saved_oauth_proxy_opt_out_wins_over_environment(tmp_path, monkeypatch):
    for alias, attribute in (("openaiCodex", "openai_codex"), ("xaiGrok", "xai_grok")):
        for saved_opt_out in (True, False):
            case_dir = tmp_path / f"oauth_{alias}_{saved_opt_out}"
            case_dir.mkdir()
            path = case_dir / "config.json"
            proxy = "http://proxy.example:8080"
            original = {
                "network": {"proxy": proxy},
                "providers": {alias: {"useProxy": False} if saved_opt_out else {}},
            }
            path.write_text(json.dumps(original), encoding="utf-8")
            with monkeypatch.context() as mp:
                mp.setenv("NANOBOT_PROVIDERS", json.dumps({alias: {"useProxy": True, "apiKey": "oauth-secret"}}))
                config = load_config(path)
                provider = getattr(config.providers, attribute)
                assert provider.use_proxy is (not saved_opt_out), f"alias={alias}, saved_opt_out={saved_opt_out}"
                assert json.loads(path.read_text(encoding="utf-8")) == original
                if not saved_opt_out:
                    provider.use_proxy = False
                save_config(config, path)

                saved = json.loads(path.read_text(encoding="utf-8"))
                assert saved["providers"][alias] == {"useProxy": False}
                assert "oauth-secret" not in path.read_text(encoding="utf-8")
                assert getattr(load_config(path).providers, attribute).use_proxy is False


def test_proxy_credential_and_userinfo_env_references(tmp_path, monkeypatch):
    userinfo_cases = (
        ("combined-auth", "${PROXY_AUTH}", {"PROXY_AUTH": "alice:pw"}, (b"alice", b"pw")),
        (
            "combined-encoded-auth",
            "${PROXY_AUTH}",
            {"PROXY_AUTH": "alice%40mail:p%2Fa%23b%3Fc%40d%3Ae%2525f"},
            (b"alice@mail", b"p/a#b?c@d:e%25f"),
        ),
        (
            "combined-special-password",
            "${PROXY_AUTH}",
            {"PROXY_AUTH": "alice:p/a#b?c@d:e%f"},
            (b"alice", b"p/a#b?c@d:e%f"),
        ),
        (
            "credential-components",
            "${PROXY_USER}:${PROXY_PASSWORD}",
            {"PROXY_USER": "alice/a#b?c@d:e%25f", "PROXY_PASSWORD": "p/a#b?c@d:e%25f"},
            (b"alice/a#b?c@d:e%25f", b"p/a#b?c@d:e%25f"),
        ),
    )
    for case_id, userinfo, environment, expected_auth in userinfo_cases:
        case_dir = tmp_path / f"userinfo_{case_id}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        template = f"http://{userinfo}@proxy.example:8080"
        original = {"network": {"proxy": template}, "providers": {"openai": {"useProxy": True}}}
        path.write_text(json.dumps(original), encoding="utf-8")
        with monkeypatch.context() as mp:
            for name, value in environment.items():
                mp.setenv(name, value)
            config = load_config(path)
            assert config.network.proxy == template, case_id
            assert config.providers.openai.use_proxy is True
            for current in (config, resolve_config_env_vars(config)):
                assert (
                    httpx.Proxy(current.network.resolve_proxy(current.providers.openai.use_proxy)).raw_auth
                    == expected_auth
                ), case_id
            assert json.loads(path.read_text(encoding="utf-8")) == original
            save_config(config, path)

            saved_text = path.read_text(encoding="utf-8")
            assert json.loads(saved_text)["network"]["proxy"] == template
            for value in environment.values():
                assert value not in saved_text
            reloaded = load_config(path)
            assert reloaded.network.proxy == template
            assert httpx.Proxy(resolve_config_env_vars(reloaded).network.resolve_proxy(True)).raw_auth == expected_auth
