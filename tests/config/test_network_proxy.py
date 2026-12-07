import json
from urllib.parse import quote, unquote, urlsplit

import httpx
import pytest

from nanobot.config.loader import ConfigLoadError, load_config, resolve_config_env_vars, save_config
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import Config


def test_legacy_proxy_migration_and_conflict_handling(tmp_path):
    for i, address in enumerate((
        "http://127.0.0.1:7890",
        "socks5://user:pass@localhost:1080",
        "${SHARED_PROXY}",
    )):
        case_dir = tmp_path / f"migrate_{i}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        original = {
            "providers": {"openai": {"proxy": address}, "openaiCodex": {"proxy": address}},
            "tools": {"web": {"proxy": address}},
            "channels": {"telegram": {"proxy": address}, "slack": {"proxy": ""}},
        }
        path.write_text(json.dumps(original), encoding="utf-8")
        config = load_config(path)
        assert json.loads(path.read_text(encoding="utf-8")) == original, f"address={address}"
        assert config.network.proxy == address, f"address={address}"
        assert config.providers.openai.use_proxy is True
        assert config.providers.openai_codex.use_proxy is True
        assert config.tools.web.use_proxy is True
        assert config.channels.telegram["useProxy"] is True
        assert "useProxy" not in config.channels.slack
        config.providers.openai.use_proxy = False
        save_config(config, path)
        saved = json.loads(path.read_text(encoding="utf-8"))
        assert saved["network"]["proxy"] == address
        assert "proxy" not in saved["providers"]["openai"]
        assert "proxy" not in saved["tools"]["web"]
        assert "proxy" not in saved["channels"]["telegram"]
        assert load_config(path).providers.openai.use_proxy is False

    # Multiple distinct legacy proxy addresses require an explicit global network.proxy
    conflict_dir = tmp_path / "conflict"
    conflict_dir.mkdir()
    conflict_path = conflict_dir / "config.json"
    original_conflict = {
        "tools": {"web": {"proxy": "http://secret:password@localhost:7890"}},
        "channels": {"discord": {"proxy": "http://localhost:7891"}},
    }
    conflict_path.write_text(json.dumps(original_conflict), encoding="utf-8")
    with pytest.raises(ConfigLoadError, match="Multiple legacy proxy addresses") as caught:
        load_config(conflict_path)
    assert "secret" not in str(caught.value)
    assert json.loads(conflict_path.read_text(encoding="utf-8")) == original_conflict
    original_conflict["network"] = {"proxy": "http://localhost:7892"}
    conflict_path.write_text(json.dumps(original_conflict), encoding="utf-8")
    resolved_conflict = load_config(conflict_path)
    assert resolved_conflict.network.proxy == "http://localhost:7892"
    assert resolved_conflict.tools.web.use_proxy is True
    assert resolved_conflict.channels.discord["useProxy"] is True

    # Discord literal credentials move into the shared proxy URL with percent-encoding
    discord_dir = tmp_path / "discord_creds"
    discord_dir.mkdir()
    discord_path = discord_dir / "config.json"
    discord_path.write_text(
        json.dumps({
            "channels": {
                "discord": {
                    "proxy": "localhost:7890",
                    "proxyUsername": "user@host",
                    "proxyPassword": "pass:word",
                }
            }
        }),
        encoding="utf-8",
    )
    discord_config = load_config(discord_path)
    assert discord_config.network.proxy == "http://user%40host:pass%3Aword@localhost:7890"
    assert discord_config.channels.discord == {"useProxy": True}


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


def test_environment_legacy_proxy_merge_and_opt_out_precedence(tmp_path, monkeypatch):
    # Environment legacy proxies migrate after source merge whether or not the file exists
    for file_present in (False, True):
        case_dir = tmp_path / f"env_merge_{file_present}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        if file_present:
            path.write_text(json.dumps({"providers": {"openai": {"apiKey": "test-key"}}}), encoding="utf-8")
        proxy = "http://localhost:7890"
        with monkeypatch.context() as mp:
            mp.setenv("NANOBOT_PROVIDERS", json.dumps({"openai": {"proxy": proxy}}))
            mp.setenv("NANOBOT_TOOLS", json.dumps({"web": {"proxy": proxy}}))
            mp.setenv("NANOBOT_CHANNELS", json.dumps({"telegram": {"proxy": proxy}}))
            config = load_config(path)
            assert config.network.proxy == proxy, f"file_present={file_present}"
            assert config.providers.openai.use_proxy is True
            assert config.tools.web.use_proxy is True
            assert config.channels.telegram == {"useProxy": True}
            save_config(config, path)
            saved = json.loads(path.read_text(encoding="utf-8"))
            assert saved["network"]["proxy"] == proxy
            assert "proxy" not in saved["providers"]["openai"]
            config.providers.openai.use_proxy = False
            save_config(config, path)
            assert load_config(path).providers.openai.use_proxy is False

    # File proxy and explicit opt-out take precedence over environment
    precedence_dir = tmp_path / "file_precedence"
    precedence_dir.mkdir()
    precedence_path = precedence_dir / "config.json"
    precedence_path.write_text(
        json.dumps({"providers": {"openai": {"proxy": "http://file:7891", "useProxy": False}}}),
        encoding="utf-8",
    )
    with monkeypatch.context() as mp:
        mp.setenv("NANOBOT_PROVIDERS", json.dumps({"openai": {"proxy": "http://environment:7890"}}))
        config = load_config(precedence_path)
        assert config.network.proxy == "http://file:7891"
        assert config.providers.openai.use_proxy is False

    # OAuth provider proxy opt-out survives save even with legacy environment variables set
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
                mp.setenv("NANOBOT_PROVIDERS", json.dumps({alias: {"proxy": proxy, "apiKey": "oauth-secret"}}))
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
    # Discord credential references are escaped without persisting secrets
    for i, password in enumerate(("a/b", "a#b?c", "a@b:c%")):
        case_dir = tmp_path / f"discord_ref_{i}"
        case_dir.mkdir()
        path = case_dir / "config.json"
        path.write_text(
            json.dumps({
                "channels": {
                    "discord": {
                        "proxy": "http://localhost:7890",
                        "proxyUsername": "${PROXY_USER}",
                        "proxyPassword": "${PROXY_PASSWORD}",
                    }
                }
            }),
            encoding="utf-8",
        )
        with monkeypatch.context() as mp:
            mp.setenv("PROXY_USER", "alice@example")
            mp.setenv("PROXY_PASSWORD", password)
            config = load_config(path)
            for network in (config.network, resolve_config_env_vars(config).network):
                proxy = network.resolve_proxy(True)
                parsed = urlsplit(proxy)
                assert parsed.hostname == "localhost", f"password={password}"
                assert parsed.port == 7890
                assert unquote(parsed.username) == "alice@example"
                assert unquote(parsed.password) == password
            save_config(config, path)
            saved = json.loads(path.read_text(encoding="utf-8"))
            assert saved["network"]["proxy"] == "http://${PROXY_USER}:${PROXY_PASSWORD}@localhost:7890"
            assert "alice@example" not in path.read_text(encoding="utf-8")
            assert load_config(path).network.resolve_proxy(True) == config.network.resolve_proxy(True)

    # Whole Discord URL env reference with separate credentials requires consolidation
    whole_dir = tmp_path / "discord_whole_ref"
    whole_dir.mkdir()
    whole_path = whole_dir / "config.json"
    original_whole = {
        "channels": {
            "discord": {
                "proxy": "${DISCORD_PROXY}",
                "proxyUsername": "alice",
                "proxyPassword": "secret-password",
            }
        }
    }
    whole_path.write_text(json.dumps(original_whole), encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setenv("DISCORD_PROXY", "http://localhost:7890")
        with pytest.raises(ConfigLoadError, match="one full URL environment variable") as caught:
            load_config(whole_path)
        assert "secret-password" not in str(caught.value)
        assert json.loads(whole_path.read_text(encoding="utf-8")) == original_whole
        original_whole["network"] = {"proxy": "${SHARED_PROXY}"}
        whole_path.write_text(json.dumps(original_whole), encoding="utf-8")
        config = load_config(whole_path)
        assert config.network.proxy == "${SHARED_PROXY}"
        assert config.channels.discord == {"useProxy": True}

    # Proxy userinfo env references round-trip with httpx.Proxy auth across shared & legacy forms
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
        for legacy in (False, True):
            case_dir = tmp_path / f"userinfo_{case_id}_{legacy}"
            case_dir.mkdir()
            path = case_dir / "config.json"
            template = f"http://{userinfo}@proxy.example:8080"
            original = (
                {"providers": {"openai": {"proxy": template}}}
                if legacy
                else {"network": {"proxy": template}, "providers": {"openai": {"useProxy": True}}}
            )
            path.write_text(json.dumps(original), encoding="utf-8")
            with monkeypatch.context() as mp:
                for name, value in environment.items():
                    mp.setenv(name, value)
                config = load_config(path)
                assert config.network.proxy == template, f"case={case_id}, legacy={legacy}"
                assert config.providers.openai.use_proxy is True
                for current in (config, resolve_config_env_vars(config)):
                    assert (
                        httpx.Proxy(current.network.resolve_proxy(current.providers.openai.use_proxy)).raw_auth
                        == expected_auth
                    ), f"case={case_id}, legacy={legacy}"
                assert json.loads(path.read_text(encoding="utf-8")) == original
                save_config(config, path)

                saved_text = path.read_text(encoding="utf-8")
                assert json.loads(saved_text)["network"]["proxy"] == template
                for value in environment.values():
                    assert value not in saved_text
                reloaded = load_config(path)
                assert reloaded.network.proxy == template
                assert httpx.Proxy(resolve_config_env_vars(reloaded).network.resolve_proxy(True)).raw_auth == expected_auth

    # Partial Discord URL references migrate without resolving env templates on disk
    username = "alice/a#b?c@d:e%25f"
    password = "p/a#b?c@d:e%25f"
    for i, address in enumerate((
        "${PROXY_SCHEME}://proxy.example:8080",
        "${PROXY_SCHEME}://${PROXY_HOST}:8080",
        "http://${PROXY_HOST}:8080",
    )):
        for credential_refs in (False, True):
            case_dir = tmp_path / f"discord_partial_{i}_{credential_refs}"
            case_dir.mkdir()
            path = case_dir / "config.json"
            user_template = "${PROXY_USER}" if credential_refs else quote(username, safe="")
            password_template = "${PROXY_PASSWORD}" if credential_refs else quote(password, safe="")
            scheme, host = address.split("://", 1)
            expected_template = f"{scheme}://{user_template}:{password_template}@{host}"
            original = {
                "channels": {
                    "discord": {
                        "proxy": address,
                        "proxyUsername": "${PROXY_USER}" if credential_refs else username,
                        "proxyPassword": "${PROXY_PASSWORD}" if credential_refs else password,
                    }
                }
            }
            path.write_text(json.dumps(original), encoding="utf-8")
            with monkeypatch.context() as mp:
                mp.setenv("PROXY_SCHEME", "http")
                mp.setenv("PROXY_HOST", "proxy.example")
                mp.setenv("PROXY_USER", username)
                mp.setenv("PROXY_PASSWORD", password)
                config = load_config(path)
                assert config.network.proxy == expected_template, f"address={address}, refs={credential_refs}"
                assert config.channels.discord == {"useProxy": True}
                assert json.loads(path.read_text(encoding="utf-8")) == original
                for network in (config.network, resolve_config_env_vars(config).network):
                    proxy = httpx.Proxy(network.resolve_proxy(True))
                    assert proxy.url.host == "proxy.example"
                    assert proxy.url.port == 8080
                    assert proxy.raw_auth == (username.encode(), password.encode())
                save_config(config, path)

                saved_text = path.read_text(encoding="utf-8")
                assert json.loads(saved_text)["network"]["proxy"] == expected_template
                if credential_refs:
                    assert username not in saved_text
                    assert password not in saved_text
                reloaded = load_config(path)
                assert reloaded.network.proxy == expected_template
                assert httpx.Proxy(resolve_config_env_vars(reloaded).network.resolve_proxy(True)).raw_auth == (
                    username.encode(),
                    password.encode(),
                )
