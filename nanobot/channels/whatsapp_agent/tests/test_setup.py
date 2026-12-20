from __future__ import annotations

import httpx
import pytest

from nanobot.channels._setup import channel_setup_spec
from nanobot.channels.contracts import ChannelValidationContext
from nanobot.channels.plugin import load_channel_package
from nanobot.channels.whatsapp_agent.validation import validate

_CONTEXT = ChannelValidationContext(allow_local_service_access=False)


def test_manifest_and_setup_contract_properties() -> None:
    plugin = load_channel_package("whatsapp_agent")
    assert plugin is not None
    assert plugin.name == "whatsapp_agent"
    assert plugin.display_name == "WhatsApp Agent Platform"
    assert plugin.runtime == "nanobot.channels.whatsapp_agent.runtime:WhatsAppAgentChannel"
    assert plugin.dependencies == ()
    assert plugin.default_enabled is False
    assert plugin.setup is not None
    assert plugin.setup.simple_required_fields == ("token",)

    spec = channel_setup_spec("whatsapp_agent")
    assert spec is not None
    assert spec.secrets == {"token"}
    assert spec.route_field_types["token"] == "secret"
    assert spec.is_configured({"token": "abc"}) is True
    assert spec.is_configured({"token": ""}) is False

    public = spec.to_public_dict("whatsapp_agent")
    fields = [field["field"] for field in public["fields"]]
    assert fields == list(spec.fields)
    assert "token" in fields
    assert public["verifies_connection"] is True
    assert public["official_url"].startswith("https://faq.whatsapp.com/")

    # Progress traffic spends the shared 12-per-minute send budget.
    assert spec.fields["sendProgress"].default is False
    assert spec.fields["sendToolHints"].default is False
    assert spec.fields["retryAmbiguousSends"].default is False


def test_validate_token_status_and_error_contracts(monkeypatch: pytest.MonkeyPatch) -> None:
    missing = validate({}, _CONTEXT)
    assert missing["status"] == "needs_setup"
    assert missing["can_enable"] is False
    assert "token" in missing["missing_fields"]

    response_cases = [
        (httpx.Response(204), "connected", True),
        (httpx.Response(400, json={"error": {"code": 100}}), "invalid", False),
        (httpx.Response(401, json={"error": {"code": 190}}), "invalid", False),
        (httpx.Response(409, json={"error": {"code": 1752041}}), "connected", True),
    ]
    for response, expected_status, expected_enable in response_cases:
        with monkeypatch.context() as mp:
            mp.setattr(httpx, "get", lambda *a, _r=response, **k: _r)
            payload = validate({"token": "abc"}, _CONTEXT)
            assert payload["status"] == expected_status, response.status_code
            if response.status_code != 401:
                assert payload["can_enable"] is expected_enable, response.status_code

    def fail(*_args, **_kwargs):
        raise httpx.ConnectError("offline")

    with monkeypatch.context() as mp:
        mp.setattr(httpx, "get", fail)
        net_payload = validate({"token": "abc"}, _CONTEXT)
        assert net_payload["status"] == "configured"
        assert net_payload["can_enable"] is True
