import json

import httpx
import pytest

from nanobot.channels.feishu import runtime as feishu_module
from nanobot.channels.feishu.runtime import FeishuChannel
from nanobot.config import loader
from nanobot.config.schema import Config
from nanobot.pairing import store as pairing_store


def _default_feishu_instance(data: dict) -> dict:
    return data["channels"]["feishu"]["instances"][0]


@pytest.mark.asyncio
async def test_feishu_login_writes_and_creates_active_config(monkeypatch, tmp_path):
    # 1. Existing active config is updated with credentials, domain, and fetched identity metadata.
    existing_dir = tmp_path / "existing"
    existing_dir.mkdir()
    config_path = existing_dir / "config.json"
    config = Config()
    config.channels.feishu = {"enabled": False, "domain": "feishu"}
    loader.save_config(config, config_path)

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        mp.setattr(
            feishu_module,
            "qr_register",
            lambda initial_domain="feishu": {
                "app_id": "cli_app",
                "app_secret": "secret",
                "domain": "lark",
            },
        )
        mp.setattr(
            feishu_module,
            "fetch_feishu_app_identity",
            lambda app_id, app_secret, domain: {
                "displayName": "Voraflare Bot",
                "avatarUrl": "https://example.com/avatar.png",
                "identityFetchedAt": "2026-07-06T00:00:00Z",
            },
        )
        channel = FeishuChannel({"enabled": False, "domain": "feishu"}, None)
        assert await channel.login() is True

    data = json.loads(config_path.read_text(encoding="utf-8"))
    instance = _default_feishu_instance(data)
    assert instance["id"] == "default"
    assert instance["appId"] == "cli_app"
    assert instance["appSecret"] == "secret"
    assert instance["domain"] == "lark"
    assert instance["identityKey"] == "lark:cli_app"
    assert instance["enabled"] is True
    assert instance["displayName"] == "Voraflare Bot"
    assert instance["avatarUrl"] == "https://example.com/avatar.png"
    assert instance["identityFetchedAt"] == "2026-07-06T00:00:00Z"

    # 2. Missing active config file is created on login.
    missing_dir = tmp_path / "missing"
    missing_dir.mkdir()
    missing_config = missing_dir / "missing.json"
    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", missing_config)
        mp.setattr(
            feishu_module,
            "qr_register",
            lambda initial_domain="feishu": {
                "app_id": "cli_app",
                "app_secret": "secret",
                "domain": "feishu",
            },
        )
        channel = FeishuChannel({}, None)
        assert await channel.login() is True

    assert missing_config.exists()
    data = json.loads(missing_config.read_text(encoding="utf-8"))
    instance = _default_feishu_instance(data)
    assert instance["id"] == "default"
    assert instance["appId"] == "cli_app"


def test_registration_endpoints_and_network_errors(monkeypatch):
    # 1. Missing verification_uri_complete raises RuntimeError mentioning login URL.
    with monkeypatch.context() as mp:
        mp.setattr(
            feishu_module,
            "_post_registration",
            lambda _base_url, _body: {"device_code": "device"},
        )
        with pytest.raises(RuntimeError, match="login URL"):
            feishu_module._begin_registration()

    # 2. Returned verification_uri_complete is preserved as qr_url.
    login_url = "https://accounts.feishu.cn/login?device_code=device"
    with monkeypatch.context() as mp:
        mp.setattr(
            feishu_module,
            "_post_registration",
            lambda _base_url, _body: {
                "device_code": "device",
                "verification_uri_complete": login_url,
            },
        )
        assert feishu_module._begin_registration()["qr_url"] == login_url

    # 3. Network error during qr_register degrades cleanly to None.
    def raise_connect_error(_base_url, _body):
        raise httpx.ConnectError("network down")

    with monkeypatch.context() as mp:
        mp.setattr(feishu_module, "_post_registration", raise_connect_error)
        assert feishu_module.qr_register() is None


def test_save_registration_result_identity_fallback_and_instance_reuse(monkeypatch, tmp_path):
    # 1. Credentials are persisted even when app identity metadata fetch fails.
    fallback_dir = tmp_path / "identity_fail"
    fallback_dir.mkdir()
    config_path = fallback_dir / "config.json"
    loader.save_config(Config(), config_path)

    def fail_identity(_app_id, _app_secret, _domain):
        raise RuntimeError("metadata unavailable")

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        mp.setattr(feishu_module, "fetch_feishu_app_identity", fail_identity)
        feishu_module.save_registration_result({
            "app_id": "cli_app",
            "app_secret": "secret",
            "domain": "feishu",
        })

    data = json.loads(config_path.read_text(encoding="utf-8"))
    instance = _default_feishu_instance(data)
    assert instance["appId"] == "cli_app"
    assert instance["appSecret"] == "secret"
    assert instance["identityKey"] == "feishu:cli_app"
    assert "displayName" not in instance
    assert "avatarUrl" not in instance

    # 2. Re-registering an existing app identity reuses that instance instead of duplicating it.
    reuse_dir = tmp_path / "reuse"
    reuse_dir.mkdir()
    config_path = reuse_dir / "config.json"
    config = Config()
    config.channels.feishu = {
        "instances": [
            {
                "id": "default",
                "instanceId": "default",
                "name": "nanobot",
                "enabled": True,
                "appId": "cli_same",
                "appSecret": "old-secret",
                "domain": "feishu",
                "identityKey": "feishu:cli_same",
                "allowFrom": ["approved-user"],
            }
        ]
    }
    loader.save_config(config, config_path)

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        mp.setattr(feishu_module, "fetch_feishu_app_identity", lambda *_args: {})
        effective_id = feishu_module.save_registration_result(
            {
                "app_id": "cli_same",
                "app_secret": "rotated-secret",
                "domain": "feishu",
            },
            instance_id="assistant-new",
            name="nanobot assistant-new",
        )

    data = json.loads(config_path.read_text(encoding="utf-8"))
    instances = data["channels"]["feishu"]["instances"]
    assert effective_id == "default"
    assert len(instances) == 1
    assert instances[0]["id"] == "default"
    assert instances[0]["name"] == "nanobot"
    assert instances[0]["appSecret"] == "rotated-secret"
    assert instances[0]["allowFrom"] == ["approved-user"]


def test_save_registration_result_access_reset_boundaries(monkeypatch, tmp_path):
    # 1. Changing appId on an instance resets allowlists and pairing approvals/pending codes.
    app_change_dir = tmp_path / "app_change"
    app_change_dir.mkdir()
    config_path = app_change_dir / "config.json"
    pairing_path = app_change_dir / "pairing.json"
    config = Config()
    config.channels.feishu = {
        "instances": [
            {
                "id": "assistant-test",
                "instanceId": "assistant-test",
                "name": "old assistant",
                "enabled": True,
                "appId": "cli_old",
                "appSecret": "old-secret",
                "identityKey": "feishu:cli_old",
                "allowFrom": ["old-open-id"],
                "allow_from": ["old-snake-open-id"],
            }
        ]
    }
    loader.save_config(config, config_path)

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        mp.setattr(pairing_store, "_store_path", lambda: pairing_path)
        mp.setattr(feishu_module, "fetch_feishu_app_identity", lambda *_args: {})
        approved_code = pairing_store.generate_code("feishu.assistant-test", "paired-user")
        pairing_store.approve_code(approved_code)
        pending_code = pairing_store.generate_code("feishu.assistant-test", "pending-user")

        feishu_module.save_registration_result(
            {"app_id": "cli_new", "app_secret": "new-secret", "domain": "feishu"},
            instance_id="assistant-test",
            name="new assistant",
        )

        data = json.loads(config_path.read_text(encoding="utf-8"))
        instance = data["channels"]["feishu"]["instances"][0]
        assert instance["appId"] == "cli_new"
        assert instance["appSecret"] == "new-secret"
        assert instance["identityKey"] == "feishu:cli_new"
        assert instance["allowFrom"] == []
        assert instance["allow_from"] == []
        assert pairing_store.is_approved("feishu.assistant-test", "paired-user") is False
        assert pairing_store.approve_code(pending_code) is None

    # 2. Rotating only the secret preserves allowlists, approved users, and pending pairing codes.
    secret_dir = tmp_path / "secret_rotate"
    secret_dir.mkdir()
    config_path = secret_dir / "config.json"
    pairing_path = secret_dir / "pairing.json"
    config = Config()
    config.channels.feishu = {
        "instances": [
            {
                "id": "assistant-test",
                "instanceId": "assistant-test",
                "name": "same assistant",
                "enabled": True,
                "appId": "cli_same",
                "appSecret": "old-secret",
                "domain": "feishu",
                "identityKey": "feishu:cli_same",
                "allowFrom": ["old-open-id"],
            }
        ]
    }
    loader.save_config(config, config_path)

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        mp.setattr(pairing_store, "_store_path", lambda: pairing_path)
        mp.setattr(feishu_module, "fetch_feishu_app_identity", lambda *_args: {})
        approved_code = pairing_store.generate_code("feishu.assistant-test", "paired-user")
        pairing_store.approve_code(approved_code)
        pending_code = pairing_store.generate_code("feishu.assistant-test", "pending-user")

        feishu_module.save_registration_result(
            {"app_id": "cli_same", "app_secret": "new-secret", "domain": "feishu"},
            instance_id="assistant-test",
            name="same assistant",
        )

        data = json.loads(config_path.read_text(encoding="utf-8"))
        instance = data["channels"]["feishu"]["instances"][0]
        assert instance["appSecret"] == "new-secret"
        assert instance["identityKey"] == "feishu:cli_same"
        assert instance["allowFrom"] == ["old-open-id"]
        assert pairing_store.is_approved("feishu.assistant-test", "paired-user") is True
        assert pairing_store.approve_code(pending_code) == ("feishu.assistant-test", "pending-user")

    # 3. Changing domain with the same appId resets allowlists and pairing approvals.
    domain_dir = tmp_path / "domain_change"
    domain_dir.mkdir()
    config_path = domain_dir / "config.json"
    pairing_path = domain_dir / "pairing.json"
    config = Config()
    config.channels.feishu = {
        "instances": [
            {
                "id": "assistant-test",
                "instanceId": "assistant-test",
                "name": "lark assistant",
                "enabled": True,
                "appId": "cli_same",
                "appSecret": "old-secret",
                "domain": "lark",
                "identityKey": "lark:cli_same",
                "allowFrom": ["old-open-id"],
            }
        ]
    }
    loader.save_config(config, config_path)

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        mp.setattr(pairing_store, "_store_path", lambda: pairing_path)
        mp.setattr(feishu_module, "fetch_feishu_app_identity", lambda *_args: {})
        approved_code = pairing_store.generate_code("feishu.assistant-test", "paired-user")
        pairing_store.approve_code(approved_code)

        feishu_module.save_registration_result(
            {"app_id": "cli_same", "app_secret": "new-secret", "domain": "feishu"},
            instance_id="assistant-test",
            name="feishu assistant",
        )

        data = json.loads(config_path.read_text(encoding="utf-8"))
        instance = data["channels"]["feishu"]["instances"][0]
        assert instance["domain"] == "feishu"
        assert instance["identityKey"] == "feishu:cli_same"
        assert instance["allowFrom"] == []
        assert pairing_store.is_approved("feishu.assistant-test", "paired-user") is False


def test_sync_saved_identity_boundary_contracts(monkeypatch, tmp_path):
    # 1. Manual app change against a recorded identityKey resets allowlists and pairings.
    manual_dir = tmp_path / "manual_change"
    manual_dir.mkdir()
    config_path = manual_dir / "config.json"
    pairing_path = manual_dir / "pairing.json"
    config = Config()
    config.channels.feishu = {
        "instances": [
            {
                "id": "assistant-test",
                "instanceId": "assistant-test",
                "name": "manual assistant",
                "enabled": True,
                "appId": "cli_new",
                "appSecret": "secret",
                "domain": "feishu",
                "identityKey": "feishu:cli_old",
                "allowFrom": ["old-open-id"],
                "allow_from": ["old-snake-open-id"],
            }
        ]
    }
    loader.save_config(config, config_path)

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        mp.setattr(pairing_store, "_store_path", lambda: pairing_path)
        approved_code = pairing_store.generate_code("feishu.assistant-test", "paired-user")
        pairing_store.approve_code(approved_code)
        pending_code = pairing_store.generate_code("feishu.assistant-test", "pending-user")

        assert (
            feishu_module.sync_saved_feishu_identity_boundary(
                instance_id="assistant-test",
                app_id="cli_new",
                domain="feishu",
            )
            is True
        )

        data = json.loads(config_path.read_text(encoding="utf-8"))
        instance = data["channels"]["feishu"]["instances"][0]
        assert instance["identityKey"] == "feishu:cli_new"
        assert instance["allowFrom"] == []
        assert instance["allow_from"] == []
        assert pairing_store.is_approved("feishu.assistant-test", "paired-user") is False
        assert pairing_store.approve_code(pending_code) is None

    # 2. Missing identityKey marker is backfilled without resetting existing access.
    backfill_dir = tmp_path / "backfill"
    backfill_dir.mkdir()
    config_path = backfill_dir / "config.json"
    pairing_path = backfill_dir / "pairing.json"
    config = Config()
    config.channels.feishu = {
        "instances": [
            {
                "id": "assistant-test",
                "instanceId": "assistant-test",
                "name": "existing assistant",
                "enabled": True,
                "appId": "cli_existing",
                "appSecret": "secret",
                "domain": "feishu",
                "allowFrom": ["old-open-id"],
            }
        ]
    }
    loader.save_config(config, config_path)

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        mp.setattr(pairing_store, "_store_path", lambda: pairing_path)
        approved_code = pairing_store.generate_code("feishu.assistant-test", "paired-user")
        pairing_store.approve_code(approved_code)

        assert (
            feishu_module.sync_saved_feishu_identity_boundary(
                instance_id="assistant-test",
                app_id="cli_existing",
                domain="feishu",
            )
            is False
        )

        data = json.loads(config_path.read_text(encoding="utf-8"))
        instance = data["channels"]["feishu"]["instances"][0]
        assert instance["identityKey"] == "feishu:cli_existing"
        assert instance["allowFrom"] == ["old-open-id"]
        assert pairing_store.is_approved("feishu.assistant-test", "paired-user") is True

    # 3. Legacy flat config layout is preserved without synthesizing `instances`.
    flat_dir = tmp_path / "legacy_flat"
    flat_dir.mkdir()
    config_path = flat_dir / "config.json"
    config = Config()
    config.channels.feishu = {
        "enabled": True,
        "appId": "cli_existing",
        "appSecret": "secret",
        "domain": "feishu",
        "allowFrom": ["old-open-id"],
    }
    loader.save_config(config, config_path)

    with monkeypatch.context() as mp:
        mp.setattr(loader, "_current_config_path", config_path)
        assert (
            feishu_module.sync_saved_feishu_identity_boundary(
                instance_id="default",
                app_id="cli_existing",
                domain="feishu",
            )
            is False
        )

    saved = json.loads(config_path.read_text(encoding="utf-8"))["channels"]["feishu"]
    assert saved["appId"] == "cli_existing"
    assert saved["appSecret"] == "secret"
    assert saved["identityKey"] == "feishu:cli_existing"
    assert saved["allowFrom"] == ["old-open-id"]
    assert "instances" not in saved
