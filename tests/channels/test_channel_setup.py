import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

import nanobot.channels._setup as channel_setup_module
import nanobot.channels.registry as registry_module
from nanobot.channels._setup import channel_setup_spec
from nanobot.channels.plugin import ChannelPlugin, load_channel_package
from nanobot.channels.registry import channel_default_enabled, discover_plugins

EXPECTED_CHANNELS = {
    "dingtalk",
    "discord",
    "email",
    "feishu",
    "linear",
    "matrix",
    "mattermost",
    "mochat",
    "msteams",
    "napcat",
    "qq",
    "signal",
    "slack",
    "telegram",
    "websocket",
    "wecom",
    "weixin",
    "whatsapp",
    "whatsapp_agent",
}

INTERNAL_CHANNEL_FIELDS = {
    "feishu": {"instanceId", "identityKey"},
    "signal": {"allowFrom"},
    "telegram": {"extraHeaders"},
    "weixin": {"token"},
    "whatsapp": {"databasePath", "lidMappings"},
    "websocket": {
        "allowFrom",
        "host",
        "maxMessageBytes",
        "path",
        "pingIntervalS",
        "pingTimeoutS",
        "port",
        "publicWsUrl",
        "sslCertfile",
        "sslKeyfile",
        "streaming",
        "token",
        "tokenIssuePath",
        "tokenIssueSecret",
        "tokenTtlS",
        "trustedProxyAuth",
        "unixSocketPath",
        "websocketRequiresToken",
    },
}


def _flatten_channel_fields(value: object, prefix: str = "") -> set[str]:
    if not isinstance(value, dict):
        return {prefix} if prefix else set()
    if not value:
        return {prefix} if prefix else set()
    fields: set[str] = set()
    for key, nested in value.items():
        path = f"{prefix}.{key}" if prefix else key
        fields.update(_flatten_channel_fields(nested, path))
    return fields


def test_channel_setup_specs_metadata_login_and_field_visibility() -> None:
    # Route/secret metadata and defaults (slack)
    slack = channel_setup_spec("slack")
    assert slack is not None
    assert slack.secrets == {"appToken", "botToken"}
    assert slack.route_field_types["appToken"] == "secret"
    assert slack.route_field_types["botToken"] == "secret"
    assert slack.route_field_types["groupPolicy"] == (
        "enum",
        {"mention", "open", "allowlist"},
    )
    assert slack.simple_required_fields == ("appToken", "botToken")
    assert slack.fields["groupPolicy"].default == "mention"
    group_policy = next(
        field
        for field in slack.to_public_dict("slack")["fields"]
        if field["field"] == "groupPolicy"
    )
    assert group_policy["default_value"] == "mention"

    # Matrix login method validation and writable vs snapshot field separation
    matrix = channel_setup_spec("matrix")
    discord = channel_setup_spec("discord")
    assert matrix is not None
    assert discord is not None
    base = {
        "homeserver": "https://matrix.example",
        "userId": "@nanobot:matrix.example",
    }
    assert matrix.is_configured(base | {"password": "secret"})
    assert matrix.is_configured(base | {"accessToken": "token", "deviceId": "DEVICE"})
    assert not matrix.is_configured(base | {"accessToken": "token"})
    assert "allowFrom" in matrix.route_field_types
    assert "allowFrom" in matrix.snapshot_fields
    assert matrix.route_field_types["replyToMessage"] == "bool"
    assert "replyToMessage" in matrix.snapshot_fields
    assert matrix.fields["replyToMessage"].default is True
    assert "allowFrom" in discord.route_field_types
    assert "allowFrom" not in discord.snapshot_fields

    # Writable WebUI contracts for mattermost and whatsapp
    mattermost = channel_setup_spec("mattermost")
    whatsapp = channel_setup_spec("whatsapp")
    assert mattermost is not None
    assert whatsapp is not None
    assert mattermost.route_field_types["serverUrl"] == "string"
    assert mattermost.route_field_types["token"] == "secret"
    assert whatsapp.route_field_types["useProxy"] == "bool"
    assert whatsapp.route_field_types["allowFrom"] == "list"
    assert whatsapp.route_field_types["groupPolicy"] == (
        "enum",
        {"mention", "open"},
    )

    # Weixin token is managed only by QR login
    weixin = channel_setup_spec("weixin")
    assert weixin is not None
    assert weixin.simple_required_fields == ("token",)
    assert "token" not in weixin.route_field_types
    assert "token" not in weixin.snapshot_fields
    assert all(
        field["field"] != "token"
        for field in weixin.to_public_dict("weixin")["fields"]
    )


def test_channel_packages_manifests_and_default_enabled() -> None:
    channel_dir = Path(channel_setup_module.__file__).parent
    package_names = {path.parent.name for path in channel_dir.glob("*/manifest.py")}

    assert package_names == EXPECTED_CHANNELS
    assert set(discover_plugins()) == EXPECTED_CHANNELS
    for name in EXPECTED_CHANNELS:
        package_dir = channel_dir / name
        assert (package_dir / "__init__.py").is_file()
        assert (package_dir / "manifest.py").is_file()
        assert (package_dir / "runtime.py").is_file()

        plugin = load_channel_package(name)
        assert plugin is not None
        assert plugin.name == name
        assert plugin.runtime.startswith(f"nanobot.channels.{name}.runtime:")
        assert plugin.setup is channel_setup_spec(name)
        if plugin.webui is not None:
            assert (package_dir / plugin.webui).is_file()

    # Package-specific manifest contracts
    feishu = load_channel_package("feishu")
    assert feishu is not None
    assert feishu.runtime == "nanobot.channels.feishu.runtime:FeishuChannel"
    assert feishu.dependencies == ("lark-oapi>=1.5.0,<2.0.0",)
    assert feishu.connector == "nanobot.channels.feishu.connect:FeishuConnectStore"
    assert feishu.management.multi_instance is True
    assert feishu.webui == "webui/index.tsx"

    weixin = load_channel_package("weixin")
    assert weixin is not None
    assert weixin.runtime == "nanobot.channels.weixin.runtime:WeixinChannel"
    assert weixin.dependencies == ("qrcode[pil]>=8.0", "pycryptodome>=3.20.0")
    assert weixin.connector == "nanobot.channels.weixin.connect:WeixinConnectStore"
    assert weixin.webui == "webui/index.tsx"

    whatsapp = load_channel_package("whatsapp")
    assert whatsapp is not None
    assert whatsapp.connector == "nanobot.channels.whatsapp.connect:WhatsAppConnectStore"
    assert whatsapp.webui == "webui/index.tsx"

    mochat = load_channel_package("mochat")
    assert mochat is not None
    assert mochat.webui == "webui/index.ts"
    assert mochat.settings_visible is True
    assert mochat.setup is not None
    assert mochat.setup.simple_required_fields == ("clawToken",)

    # Only websocket is default-enabled
    enabled = {
        name
        for name in EXPECTED_CHANNELS
        if (plugin := load_channel_package(name)) is not None and plugin.default_enabled
    }
    assert enabled == {"websocket"}


def test_channel_locales_and_runtime_fields_match_webui_contracts() -> None:
    channel_dir = Path(channel_setup_module.__file__).parent
    for name in EXPECTED_CHANNELS:
        plugin = load_channel_package(name)
        assert plugin is not None
        if plugin.webui is None or plugin.setup is None:
            continue
        english = json.loads(
            (channel_dir / name / "webui" / "locales" / "en.json").read_text(encoding="utf-8")
        )
        setup_messages = english["setup"]
        field_messages = setup_messages.get("fields", {})
        contract_message_keys = {
            re.sub(r"[^A-Za-z0-9_-]+", "_", field_name)
            for field_name in plugin.setup.fields
        }
        assert not set(field_messages) - contract_message_keys, (
            f"{name} has locale copy for fields outside its setup contract"
        )
        for field_name, field in plugin.setup.fields.items():
            if not field.writable:
                continue
            message_key = re.sub(r"[^A-Za-z0-9_-]+", "_", field_name)
            assert message_key in field_messages, f"{name} field {field_name} has no locale copy"
        if plugin.setup.official_url:
            assert setup_messages.get("officialLabel"), f"{name} has no localized official label"

    for name, plugin in discover_plugins().items():
        runtime_fields = _flatten_channel_fields(plugin.load_channel_class().default_config())
        runtime_fields.discard("enabled")
        setup = plugin.setup
        assert setup is not None
        contract_fields = set(setup.fields)
        internal_fields = INTERNAL_CHANNEL_FIELDS.get(name, set())

        assert not runtime_fields - contract_fields - internal_fields, (
            f"{name} runtime fields missing from WebUI contract: "
            f"{sorted(runtime_fields - contract_fields - internal_fields)}"
        )
        assert not {
            field_name
            for field_name in runtime_fields - internal_fields
            if field_name not in setup.route_field_types
        }, f"{name} has user-configurable runtime fields that WebUI cannot save"


def test_package_manifests_do_not_import_runtimes() -> None:
    code = f"""
import sys
from nanobot.channels.plugin import load_channel_package

for name in {sorted(EXPECTED_CHANNELS)!r}:
    plugin = load_channel_package(name)
    assert plugin is not None
    assert f"nanobot.channels.{{name}}.runtime" not in sys.modules
"""
    result = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr


def test_channel_plugin_validation_and_default_enabled(monkeypatch: pytest.MonkeyPatch) -> None:
    plugin = ChannelPlugin(
        name="demo",
        display_name="Demo",
        runtime="example.demo.runtime:DemoChannel",
        webui="webui\\index.tsx",
    )
    assert plugin.webui == "webui/index.tsx"

    with pytest.raises(ValueError, match="letters, digits, or underscores"):
        ChannelPlugin(
            name="google-chat",
            display_name="Google Chat",
            runtime="example.google_chat.runtime:GoogleChatChannel",
        )

    with pytest.raises(ValueError, match="absolute import path"):
        ChannelPlugin(
            name="demo",
            display_name="Demo",
            runtime="../runtime:DemoChannel",
        )

    enabled_plugin = ChannelPlugin(
        name="demo",
        display_name="Demo",
        runtime="example.demo.runtime:DemoChannel",
        default_enabled=True,
    )
    monkeypatch.setattr(
        registry_module,
        "load_channel_plugin",
        lambda name: enabled_plugin if name == "demo" else (_ for _ in ()).throw(ImportError()),
    )
    assert channel_default_enabled("demo") is True
    assert channel_default_enabled("missing") is False
