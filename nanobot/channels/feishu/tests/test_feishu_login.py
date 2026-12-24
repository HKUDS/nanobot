import json
from unittest.mock import patch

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
    with monkeypatch.context() as mp:
        mp.setattr(
            feishu_module,
            "_post_registration",
            lambda _base_url, _body: {"device_code": "device"},
        )
        with pytest.raises(RuntimeError, match="login URL"):
            feishu_module._begin_registration()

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

    def raise_connect_error(_base_url, _body):
        raise httpx.ConnectError("network down")

    with monkeypatch.context() as mp:
        mp.setattr(feishu_module, "_post_registration", raise_connect_error)
        assert feishu_module.qr_register() is None


def test_save_registration_result_identity_fallback_and_instance_reuse(monkeypatch, tmp_path):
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


def _begin_response(uri: str) -> dict:
    return {
        "device_code": "dc-test",
        "verification_uri_complete": uri,
        "interval": 5,
        "expire_in": 3600,
    }


@pytest.mark.parametrize(
    "returned",
    [
        "https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH",
        "https://open.larksuite.com/page/launcher?user_code=ABCD-EFGH",
    ],
)
def test_launcher_url_rewritten_to_cli_page(returned: str) -> None:
    with patch.object(feishu_module, "_post_registration",
                      return_value=_begin_response(returned)):
        start = feishu_module._begin_registration("feishu")
    assert start["qr_url"].startswith(
        returned.split("/page/")[0] + "/page/cli?user_code="
    )


def test_cli_url_passed_through_unchanged() -> None:
    uri = "https://open.feishu.cn/page/cli?user_code=ABCD-EFGH"
    with patch.object(feishu_module, "_post_registration",
                      return_value=_begin_response(uri)):
        start = feishu_module._begin_registration("feishu")
    assert start["qr_url"] == uri


@pytest.mark.parametrize("uri", [
    "https://open.feishu.cn/page/cli?return_to=/page/launcher?user_code=OTHER",
    "https://open.feishu.cn/other/page/launcher?user_code=ABCD",
    "https://other.example/page/launcher?user_code=ABCD",
])
def test_other_urls_and_embedded_query_values_are_not_rewritten(uri):
    with patch.object(feishu_module, "_post_registration", return_value=_begin_response(uri)):
        assert feishu_module._begin_registration()["qr_url"] == uri


@pytest.mark.parametrize("domain,host", [
    ("feishu", "open.feishu.cn"), ("lark", "open.larksuite.com"),
])
def test_launcher_rewrite_preserves_opaque_query_and_fragment(domain, host):
    suffix = "?user_code=AB%2BCD&return_to=/page/launcher?other=1#confirm"
    uri = f"https://{host}/page/launcher{suffix}"
    with patch.object(feishu_module, "_post_registration", return_value=_begin_response(uri)):
        start = feishu_module._begin_registration(domain)
    assert start["qr_url"] == f"https://{host}/page/cli{suffix}"
    assert start["device_code"] == "dc-test"
    assert start["interval"] == 5


@pytest.mark.parametrize("ttl_fields,expected", [
    ({"expires_in": 3600}, 3600),
    ({"expire_in": 1200}, 1200),
    ({"expires_in": 3600, "expire_in": 1200}, 3600),
    ({}, 600),
])
def test_registration_uses_server_expiry_with_legacy_fallback(ttl_fields, expected):
    response = _begin_response("https://open.feishu.cn/page/launcher?user_code=ABCD")
    response.pop("expire_in")
    response.update(ttl_fields)
    with patch.object(feishu_module, "_post_registration", return_value=response):
        assert feishu_module._begin_registration()["expire_in"] == expected
