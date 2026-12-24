from __future__ import annotations

import ast
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.channels import validation as channel_validation
from nanobot.channels._setup import channel_setup_spec
from nanobot.channels.base import BaseChannel
from nanobot.channels.contracts import (
    ChannelActivation,
    ChannelFieldSpec,
    ChannelInstanceSpec,
    ChannelManagementSpec,
    ChannelSetupSpec,
    ChannelValidationContext,
    SetupRequirement,
    channel_feature_instances,
    channel_instance_config,
    channel_instance_specs,
    channel_runtime_name,
    channel_set_config_enabled,
    channel_update_instance_config,
    resolve_channel_action_target,
)
from nanobot.channels.plugin import ChannelPlugin
from nanobot.channels.registry import discover_plugins, load_channel_plugin


class _SingleChannel(BaseChannel):
    name = "single"
    display_name = "Single"

    @classmethod
    def default_config(cls) -> dict[str, Any]:
        return {"enabled": False, "token": ""}

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def send(self, msg: OutboundMessage) -> None:
        pass


class _SetupChannel(_SingleChannel):
    name = "setup_contract"

    @staticmethod
    def _validate(
        values: dict[str, Any],
        _context: ChannelValidationContext,
    ) -> dict[str, Any]:
        return {
            "status": "connected" if values.get("token") else "invalid",
            "checks": [],
        }


_SETUP_PLUGIN = ChannelPlugin(
    name=_SetupChannel.name,
    display_name=_SetupChannel.display_name,
    runtime=f"{__name__}:_SetupChannel",
    setup=ChannelSetupSpec(
        fields={"token": ChannelFieldSpec(kind="secret")},
        required=(SetupRequirement((("token",),)),),
        validator=_SetupChannel._validate,
    ),
)

_SINGLE_PLUGIN = ChannelPlugin(
    name=_SingleChannel.name,
    display_name=_SingleChannel.display_name,
    runtime=f"{__name__}:_SingleChannel",
    management=ChannelManagementSpec(default_config=_SingleChannel.default_config),
)


def test_management_spec_discovery_and_action_targets() -> None:
    assert _SINGLE_PLUGIN.management.multi_instance is False
    assert load_channel_plugin("feishu").management.multi_instance is True

    for callback in (
        "instance_specs",
        "update_instance_config",
        "runtime_name",
        "feature_instances",
    ):
        with pytest.raises(ValueError, match=callback):
            ChannelManagementSpec(**{callback: lambda *args, **kwargs: None})

    for requested, expected in [(None, "default"), ("product", "product")]:
        assert resolve_channel_action_target(requested) == expected, requested

    discovered = discover_plugins()
    assert "contracts" not in discovered
    assert "manifests" not in discovered


def test_settings_contract_import_does_not_eagerly_load_runtime_graph() -> None:
    code = """
import sys
import nanobot.channels.validation

unexpected = {
    "nanobot.channels.manager",
    "nanobot.channels.websocket",
    "nanobot.webui.gateway_services",
} & sys.modules.keys()
assert not unexpected, sorted(unexpected)
"""
    result = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr


def test_channel_activation_normalizes_persisted_config() -> None:
    cases = [
        ("flat-enabled", {"enabled": True}, False, False, True),
        ("flat-inherits-default", {}, True, False, True),
        (
            "single-instance-plugin-owns-instances-field",
            {"enabled": True, "instances": ["plugin-owned-value"]},
            False,
            False,
            True,
        ),
        (
            "instance-overrides-parent",
            {"enabled": False, "instances": [{"enabled": True}]},
            False,
            True,
            True,
        ),
        (
            "instance-inherits-parent",
            {"enabled": True, "instances": [{}, {"enabled": False}]},
            False,
            True,
            True,
        ),
        (
            "empty-instance-list",
            {"enabled": True, "instances": []},
            False,
            True,
            False,
        ),
    ]
    for case_id, section, default, include_instances, expected in cases:
        activation = ChannelActivation.from_config(
            section,
            include_instances=include_instances,
        )
        assert activation.resolve(default=default) is expected, case_id


def test_channel_instance_contract_round_trip_and_validation() -> None:
    round_trip_cases = [
        (
            "single-instance-default",
            _SINGLE_PLUGIN,
            {"enabled": True, "token": "saved"},
            "default",
            {"default"},
        ),
        (
            "feishu-multi-instance",
            load_channel_plugin("feishu"),
            {
                "instances": [
                    {
                        "id": "default",
                        "enabled": True,
                        "appId": "cli_default",
                        "appSecret": "secret",
                    },
                    {
                        "id": "product",
                        "enabled": True,
                        "appId": "cli_product",
                        "appSecret": "secret",
                    },
                ]
            },
            "product",
            {"default", "product"},
        ),
    ]
    for case_id, plugin, section, target_id, expected_ids in round_trip_cases:
        all_specs = channel_instance_specs(plugin, section, enabled_only=False)
        enabled_specs = channel_instance_specs(plugin, section)

        assert {spec.instance_id for spec in all_specs} == expected_ids, case_id
        assert {spec.instance_id for spec in enabled_specs} == expected_ids, case_id
        runtime_names = {channel_runtime_name(plugin, spec.instance_id) for spec in all_specs}
        assert len(runtime_names) == len(all_specs), case_id

        disabled = channel_set_config_enabled(
            plugin,
            section,
            False,
            instance_id=target_id,
        )
        assert target_id not in {
            spec.instance_id for spec in channel_instance_specs(plugin, disabled)
        }, case_id

        values = channel_instance_config(plugin, disabled, instance_id=target_id)
        values["contractMarker"] = "preserved"
        updated = channel_update_instance_config(
            plugin,
            disabled,
            values,
            instance_id=target_id,
        )
        assert (
            channel_instance_config(plugin, updated, instance_id=target_id)["contractMarker"]
            == "preserved"
        ), case_id

    def generate_specs(section, *, enabled_only=True):
        yield ChannelInstanceSpec("default", section)
        yield ChannelInstanceSpec("product", section)

    generated_plugin = ChannelPlugin(
        name="generated",
        display_name="Generated",
        runtime=f"{__name__}:_SingleChannel",
        setup=ChannelSetupSpec(fields={}),
        management=ChannelManagementSpec(
            multi_instance=True,
            instance_specs=generate_specs,
            update_instance_config=lambda section, values, *, instance_id="default": values,
            runtime_name=lambda name, instance_id: (
                name if instance_id == "default" else f"{name}.{instance_id}"
            ),
        ),
    )
    assert [
        spec.instance_id for spec in channel_instance_specs(generated_plugin, {"enabled": True})
    ] == ["default", "product"]

    owned_section = {"enabled": True, "instances": ["plugin-owned-value"]}
    assert channel_instance_specs(_SINGLE_PLUGIN, owned_section) == [
        ChannelInstanceSpec("default", owned_section)
    ]

    invalid_cases = [
        (["default", "default"], "duplicate instance id 'default'"),
        (["default", "product"], "duplicate runtime name 'invalid'"),
    ]
    for instance_ids, message in invalid_cases:
        invalid_plugin = ChannelPlugin(
            name="invalid",
            display_name="Invalid",
            runtime=f"{__name__}:_SingleChannel",
            setup=ChannelSetupSpec(fields={}),
            management=ChannelManagementSpec(
                multi_instance=True,
                instance_specs=lambda section, *, enabled_only=True, ids=instance_ids: [
                    ChannelInstanceSpec(instance_id, {}) for instance_id in ids
                ],
                update_instance_config=lambda section, values, *, instance_id="default": values,
                runtime_name=lambda name, instance_id: name,
            ),
        )
        with pytest.raises(ValueError, match=message):
            channel_instance_specs(invalid_plugin, {"enabled": True})

    out_of_scope_plugin = ChannelPlugin(
        name="invalid",
        display_name="Invalid",
        runtime=f"{__name__}:_SingleChannel",
        setup=ChannelSetupSpec(fields={}),
        management=ChannelManagementSpec(
            multi_instance=True,
            instance_specs=lambda section, *, enabled_only=True: [
                ChannelInstanceSpec("default", section)
            ],
            update_instance_config=lambda section, values, *, instance_id="default": values,
            runtime_name=lambda name, instance_id: "other",
        ),
    )
    with pytest.raises(ValueError, match="must be scoped under 'invalid'"):
        channel_instance_specs(out_of_scope_plugin, {"enabled": True})


def test_channel_feature_instances_and_setup_contract() -> None:
    setup_spec = ChannelSetupSpec(
        fields={
            "token": ChannelFieldSpec(kind="secret"),
            "region": ChannelFieldSpec(kind="enum", choices=frozenset({"eu", "us"})),
            "topicIsolation": ChannelFieldSpec(kind="bool"),
        },
        required=(SetupRequirement.field("token"),),
    )
    plugin = ChannelPlugin(
        name="feature_multi",
        display_name="Feature multi",
        runtime=f"{__name__}:_SingleChannel",
        setup=setup_spec,
        management=ChannelManagementSpec(
            multi_instance=True,
            instance_specs=lambda section, *, enabled_only=True: [
                ChannelInstanceSpec(item["id"], item)
                for item in section["instances"]
                if not enabled_only or item["enabled"]
            ],
            update_instance_config=lambda section, values, *, instance_id="default": section,
            runtime_name=lambda name, instance_id: (
                name if instance_id == "default" else f"{name}.{instance_id}"
            ),
            feature_instances=lambda section, *, setup_spec=None: [{
                "id": "product",
                "display_name": "Catalog product helper",
                "enabled": False,
                "config_values": {"channels.feature_multi.token": "leaked"},
            }],
        ),
    )
    section = {
        "instances": [
            {
                "id": "product",
                "name": "Product bot",
                "displayName": "Product helper",
                "avatarUrl": "https://example.com/product.png",
                "enabled": True,
                "token": "secret",
                "region": "eu",
                "topicIsolation": False,
            }
        ]
    }
    instances = channel_feature_instances(plugin, section, setup_spec=setup_spec)
    assert instances == [
        {
            "id": "product",
            "name": "Product bot",
            "display_name": "Catalog product helper",
            "avatar_url": "https://example.com/product.png",
            "enabled": True,
            "configured": True,
            "config_values": {
                "channels.feature_multi.region": "eu",
                "channels.feature_multi.topicIsolation": "false",
            },
            "configured_fields": [
                "channels.feature_multi.token",
                "channels.feature_multi.region",
                "channels.feature_multi.topicIsolation",
            ],
        }
    ]

    spec = channel_setup_spec(_SetupChannel.name, plugin=_SETUP_PLUGIN)
    assert spec is not None
    assert spec.route_field_types == {"token": "secret"}
    assert spec.is_configured({"token": "saved"}) is True
    assert spec.validator is not None
    assert spec.validator({"token": "saved"}, ChannelValidationContext())["status"] == "connected"
    assert spec.to_public_dict(_SetupChannel.name) == {
        "fields": [{
            "key": "channels.setup_contract.token",
            "field": "token",
            "kind": "secret",
            "choices": [],
            "required": True,
        }],
        "requirements": [
            {"alternatives": [["channels.setup_contract.token"]]},
        ],
    }


def test_feishu_duplicate_app_identity_contracts() -> None:
    feishu = load_channel_plugin("feishu")

    duplicate_enabled = {
        "instances": [
            {
                "id": "default",
                "enabled": True,
                "appId": "cli_same",
                "appSecret": "secret",
                "domain": "feishu",
            },
            {
                "id": "assistant-copy",
                "enabled": True,
                "appId": "cli_same",
                "appSecret": "secret",
                "domain": "feishu",
            },
        ]
    }
    assert [spec.instance_id for spec in channel_instance_specs(feishu, duplicate_enabled)] == [
        "default"
    ]
    feature_instances = channel_feature_instances(
        feishu,
        duplicate_enabled,
        setup_spec=channel_setup_spec("feishu"),
    )
    assert feature_instances is not None
    assert [(item["id"], item["enabled"]) for item in feature_instances] == [
        ("default", True),
        ("assistant-copy", False),
    ]

    disabled_first = {
        "instances": [
            {
                "id": "default",
                "enabled": False,
                "appId": "cli_same",
                "appSecret": "secret-a",
                "domain": "feishu",
            },
            {
                "id": "assistant-copy",
                "enabled": True,
                "appId": "cli_same",
                "appSecret": "secret-b",
                "domain": "feishu",
            },
        ]
    }
    assert [spec.instance_id for spec in channel_instance_specs(feishu, disabled_first)] == [
        "assistant-copy"
    ]

    both_enabled = {
        "instances": [
            {
                "id": "default",
                "enabled": True,
                "appId": "cli_same",
                "appSecret": "secret-a",
            },
            {
                "id": "assistant-copy",
                "enabled": True,
                "appId": "cli_same",
                "appSecret": "secret-b",
            },
        ]
    }
    updated = channel_set_config_enabled(feishu, both_enabled, False, instance_id="assistant-copy")
    assert [instance["id"] for instance in updated["instances"]] == ["default", "assistant-copy"]
    assert updated["instances"][0]["appSecret"] == "secret-a"
    assert updated["instances"][1]["appId"] == "cli_same"
    assert updated["instances"][1]["appSecret"] == "secret-b"
    assert updated["instances"][1]["enabled"] is False


def test_probe_tcp_connects_to_the_validated_ip(monkeypatch: pytest.MonkeyPatch) -> None:
    connected: list[tuple[str, int]] = []

    class FakeSocket:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

    monkeypatch.setattr(
        channel_validation,
        "resolve_url_target",
        lambda *_args, **_kwargs: (True, "", ("203.0.113.10",)),
    )
    monkeypatch.setattr(
        channel_validation.socket,
        "create_connection",
        lambda target, **_kwargs: connected.append(target) or FakeSocket(),
    )

    channel_validation.probe_tcp("mail.example.com", 2525)

    assert connected == [("203.0.113.10", 2525)]


_REPOSITORY_ROOT = Path(__file__).resolve().parents[2]
_SESSION_IDENTITY_PATH = _REPOSITORY_ROOT / "nanobot" / "webui" / "session_identity.py"


def _session_namespace_literal_lines(source: str) -> list[int]:
    tree = ast.parse(source)
    ignored = set()
    for node in ast.walk(tree):
        annotation = None
        if isinstance(node, ast.AnnAssign | ast.arg):
            annotation = node.annotation
        elif isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            annotation = node.returns
        if annotation is not None:
            ignored.update(ast.walk(annotation))
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
            ignored.add(node.value)
    return [
        node.lineno
        for node in ast.walk(tree)
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and node.value.startswith("websocket:")
        and node not in ignored
    ]


def test_persisted_webui_session_prefix_has_one_production_owner() -> None:
    owners = {}
    for path in (_REPOSITORY_ROOT / "nanobot").rglob("*.py"):
        if "tests" in path.parts:
            continue
        source = path.read_text(encoding="utf-8")
        if "websocket:" not in source and "socket:" not in source:
            continue
        lines = _session_namespace_literal_lines(source)
        if lines:
            owners[path.relative_to(_REPOSITORY_ROOT).as_posix()] = lines
    assert set(owners) == {_SESSION_IDENTITY_PATH.relative_to(_REPOSITORY_ROOT).as_posix()}, owners
