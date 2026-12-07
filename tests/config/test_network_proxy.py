import json

import httpx
import pytest

from nanobot.config.loader import ConfigLoadError, load_config, resolve_config_env_vars, save_config
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import Config


def test_explicit_retired_proxy_requires_a_bridge_without_disclosing_values(tmp_path, monkeypatch):
    address = "http://private-credential@localhost:7890"
    for source, settings in (
        ("file", {"tools": {"web": {"proxy": address}}}),
        ("file", {"channels": {"discord": {"proxy": address}}}),
        ("env", {"providers": {"openai": {"proxy": address}}}),
        ("env-only", {"providers": {"openai": {"proxy": address}}}),
    ):
        path = tmp_path / source / "config.json"
        path.parent.mkdir(exist_ok=True)
        original = json.dumps(settings if source == "file" else {})
        if source != "env-only":
            path.write_text(original)
        with monkeypatch.context() as mp:
            if source != "file":
                mp.setenv("NANOBOT_PROVIDERS", json.dumps(settings["providers"]))
            with pytest.raises(ConfigLoadError, match=r"0\.4\.2") as caught:
                load_config(path)
            assert "private-credential" not in str(caught.value)
            assert (path.read_text() if path.exists() else None) == (None if source == "env-only" else original)

    config = Config.model_validate({
        "providers": {"openai": {"proxy": ""}},
        "channels": {"custom": {"proxy": "plugin-defined"}},
    })
    assert config.channels.custom == {"proxy": "plugin-defined"}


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
