from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from nanobot.channels._setup import channel_setup_spec
from nanobot.channels.contracts import ChannelValidationContext
from nanobot.channels.plugin import load_channel_package
from nanobot.channels.whatsapp_agent.protocol import (
    classify_error,
    media_limit_for,
    normalize_mime,
    outbound_kind_for_mime,
    parse_message,
    parse_poll_batch,
    parse_status,
    quote_safe_url,
)
from nanobot.channels.whatsapp_agent.state import (
    WhatsAppAgentState,
    token_fingerprint,
)
from nanobot.channels.whatsapp_agent.validation import validate


def _poll_body(messages=None, statuses=None, next_offset=1287):
    return {
        "object": "whatsapp_agent_platform",
        "entry": [
            {
                "id": "123456789",
                "changes": [
                    {
                        "field": "messages",
                        "value": {
                            "messaging_product": "whatsapp",
                            "contacts": [{"wa_id": "user:55", "profile": {"name": "Alex"}}],
                            "messages": messages or [],
                            "statuses": statuses or [],
                        },
                    }
                ],
            }
        ],
        "next_offset": next_offset,
    }


def test_parse_inbound_messages_media_audio_and_reactions():
    batch = parse_poll_batch(
        _poll_body(
            messages=[
                {
                    "from": "user:55",
                    "id": "wamid.1",
                    "timestamp": "1736844652",
                    "type": "text",
                    "text": {"body": "Hello agent"},
                    "context": {"id": "wamid.q", "from": "agent:9"},
                }
            ]
        )
    )
    assert batch.next_offset == 1287
    message = batch.messages[0]
    assert message.wamid == "wamid.1"
    assert message.sender == "user:55"
    assert message.timestamp == 1736844652
    assert message.text == "Hello agent"
    assert message.context_id == "wamid.q"
    assert message.context_from == "agent:9"
    assert message.is_user_authored is True

    media_cases = [
        ("image", {"id": "m1", "mime_type": "image/jpeg", "caption": "look"}, "caption"),
        ("video", {"id": "m2", "mime_type": "video/mp4"}, None),
        ("document", {"id": "m3", "mime_type": "application/pdf", "filename": "r.pdf"}, "filename"),
        ("sticker", {"id": "m4", "mime_type": "image/webp", "animated": False}, None),
    ]
    for kind, payload, attribute in media_cases:
        parsed = parse_message(
            {"from": "user:55", "id": "w", "timestamp": "1", "type": kind, kind: payload}
        )
        assert parsed is not None, kind
        assert parsed.kind == kind, kind
        assert parsed.media is not None, kind
        assert parsed.media.media_id == payload["id"], kind
        if attribute:
            assert getattr(parsed.media, attribute) == payload[attribute], kind

    voice_note = parse_message(
        {
            "from": "user:55",
            "id": "w1",
            "timestamp": "1",
            "type": "audio",
            "audio": {"id": "m1", "mime_type": "audio/ogg", "voice": True},
        }
    )
    audio_file = parse_message(
        {
            "from": "user:55",
            "id": "w2",
            "timestamp": "1",
            "type": "audio",
            "audio": {"id": "m2", "mime_type": "audio/mpeg"},
        }
    )
    assert voice_note is not None and voice_note.media is not None
    assert voice_note.media.voice is True
    assert audio_file is not None and audio_file.media is not None
    assert audio_file.media.voice is False

    reaction = parse_message(
        {
            "from": "user:55",
            "id": "w1",
            "timestamp": "1",
            "type": "reaction",
            "reaction": {"message_id": "wamid.x", "emoji": ""},
        }
    )
    assert reaction is not None
    assert reaction.kind == "reaction"
    assert reaction.reaction_to == "wamid.x"
    assert reaction.reaction_emoji == ""


def test_parse_poll_batch_statuses_offsets_and_malformed_payloads():
    batch = parse_poll_batch(
        _poll_body(
            statuses=[
                {
                    "id": "wamid.s",
                    "status": "delivered",
                    "recipient_id": "user:55",
                    "timestamp": "1736844655",
                }
            ]
        )
    )
    assert batch.messages == []
    assert [status.status for status in batch.statuses] == ["delivered"]
    assert batch.next_offset == 1287

    body = _poll_body()
    body["entry"][0]["changes"][0]["value"]["contacts"] = [{"wa_id": "user:55"}]
    assert parse_poll_batch(body).messages == []

    offset = 9007199254740993
    assert parse_poll_batch(_poll_body(next_offset=offset)).next_offset == offset

    assert parse_poll_batch(None).messages == []
    assert parse_poll_batch({"entry": "nope"}).next_offset is None
    assert parse_message({"type": "text"}) is None
    assert parse_status({"id": "w", "status": "unknown"}) is None


def test_mime_normalization_outbound_kinds_and_media_limits():
    for mime_type, expected in [
        ("audio/ogg; codecs=opus", "audio/ogg"),
        ("audio/x-m4a", "audio/mp4"),
        ("IMAGE/JPEG", "image/jpeg"),
    ]:
        assert normalize_mime(mime_type) == expected, mime_type

    for mime_type, kind in [
        ("image/jpeg", "image"),
        ("image/webp", "sticker"),
        ("video/mp4", "video"),
        ("audio/ogg", "audio"),
        ("application/pdf", "document"),
        ("application/octet-stream", "document"),
    ]:
        assert outbound_kind_for_mime(mime_type) == kind, mime_type

    assert media_limit_for("image") == 5 * 1024 * 1024
    assert media_limit_for("sticker") == 500 * 1024
    assert media_limit_for("video") == 16 * 1024 * 1024
    assert media_limit_for("unknown") == 16 * 1024 * 1024


def test_media_url_ssrf_guard():
    assert quote_safe_url("http://127.0.0.1/media")[0] is False
    assert quote_safe_url("file:///etc/passwd")[0] is False
    assert quote_safe_url("")[0] is False
    assert quote_safe_url("https://lookaside.fbsbx.com/x")[0] is True


def test_classify_error_auth_and_media_endpoint_boundaries():
    assert classify_error(401, {"error": {"code": 190}}).invalid_token is True

    assert (
        classify_error(400, {"error": {"code": 100, "message": "(#100) Invalid token"}}).invalid_token
        is True
    )

    assert (
        classify_error(400, {"error": {"code": 100, "message": "text.body"}}).invalid_token
        is False
    )

    expired = classify_error(
        400, {"error": {"code": 100, "message": "unknown media id"}}, media_endpoint=True
    )
    assert expired.invalid_token is False

    bad_token = classify_error(
        400, {"error": {"code": 100, "message": "(#100) invalid"}}, media_endpoint=False
    )
    assert bad_token.invalid_token is True

    assert classify_error(401, {"error": {"code": 190}}, media_endpoint=True).invalid_token is True


def test_classify_error_retryability_poll_replacement_and_formatting():
    assert classify_error(429, {"error": {"code": 130429}}).retryable is True
    assert classify_error(503, {"error": {"code": 131016}}).retryable is True
    ambiguous = classify_error(500, {"error": {"code": 2}})
    assert ambiguous.retryable is False
    assert ambiguous.ambiguous is True
    fatal = classify_error(400, {"error": {"code": 131009}})
    assert fatal.retryable is False
    assert fatal.ambiguous is False

    replaced = classify_error(409, {"error": {"code": 1752041}})
    assert replaced.poll_replaced is True
    assert replaced.retryable is False

    formatted = str(
        classify_error(
            500,
            {"error": {"code": 2, "message": "oops", "fbtrace_id": "AW7bqWj4"}},
        )
    )
    assert "code=2" in formatted
    assert "fbtrace_id=AW7bqWj4" in formatted


_VALIDATION_CONTEXT = ChannelValidationContext(allow_local_service_access=False)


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

    assert spec.fields["sendProgress"].default is False
    assert spec.fields["sendToolHints"].default is False
    assert spec.fields["retryAmbiguousSends"].default is False


def test_validate_token_status_and_error_contracts(monkeypatch: pytest.MonkeyPatch) -> None:
    missing = validate({}, _VALIDATION_CONTEXT)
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
            payload = validate({"token": "abc"}, _VALIDATION_CONTEXT)
            assert payload["status"] == expected_status, response.status_code
            if response.status_code != 401:
                assert payload["can_enable"] is expected_enable, response.status_code

    def fail(*_args, **_kwargs):
        raise httpx.ConnectError("offline")

    with monkeypatch.context() as mp:
        mp.setattr(httpx, "get", fail)
        net_payload = validate({"token": "abc"}, _VALIDATION_CONTEXT)
        assert net_payload["status"] == "configured"
        assert net_payload["can_enable"] is True


def test_state_persistence_and_recovery(tmp_path: Path):
    round_trip_path = tmp_path / "round_trip" / "state.json"
    state = WhatsAppAgentState()
    state.reset_for_token("super-secret-token")
    state.ignore_before = 100
    state.accept_offset(9007199254740993)
    state.note_message("wamid.1")
    state.note_message("wamid.2")
    state.note_status("wamid.out", "read")
    state.note_creator("user:55")
    state.save(round_trip_path)

    raw_text = round_trip_path.read_text(encoding="utf-8")
    assert "super-secret-token" not in raw_text
    assert state.token_fingerprint == token_fingerprint("super-secret-token")

    reloaded = WhatsAppAgentState.load(round_trip_path)
    assert reloaded.offset == 9007199254740993
    assert reloaded.initialized is True
    assert reloaded.ignore_before == 100
    assert reloaded.has_message("wamid.1") is True
    assert list(reloaded.seen) == ["wamid.1", "wamid.2"]
    assert reloaded.last_status["wamid.out"] == "read"
    assert reloaded.creator_id == "user:55"

    corrupt_path = tmp_path / "corrupt" / "state.json"
    assert WhatsAppAgentState.load(corrupt_path).initialized is False
    corrupt_path.parent.mkdir(parents=True)
    corrupt_path.write_text("{not json", encoding="utf-8")
    recovered = WhatsAppAgentState.load(corrupt_path)
    assert recovered.initialized is False
    assert recovered.offset is None

    legacy_path = tmp_path / "legacy" / "state.json"
    legacy_path.parent.mkdir(parents=True)
    legacy_path.write_text(
        json.dumps({"offset": 5, "initialized": True, "token_fingerprint": "abc"}),
        encoding="utf-8",
    )
    legacy = WhatsAppAgentState.load(legacy_path)
    assert legacy.offset == 5
    assert legacy.creator_id == ""
    assert legacy.ignore_before is None


def test_token_rotation_and_dedup_window():
    state = WhatsAppAgentState()
    state.reset_for_token("token-a")
    state.accept_offset(42)
    state.ignore_before = 100
    state.note_message("wamid.1")

    assert state.reset_for_token("token-a") is False
    assert state.offset == 42
    assert state.initialized is True

    assert state.reset_for_token("token-b") is True
    assert state.offset is None
    assert state.initialized is False
    assert state.ignore_before is None
    assert state.has_message("wamid.1") is False

    dedup = WhatsAppAgentState()
    for index in range(2500):
        dedup.note_message(f"wamid.{index}")
    assert len(dedup.seen) == 2000
    assert dedup.has_message("wamid.2499") is True
    assert dedup.has_message("wamid.0") is False
