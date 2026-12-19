from __future__ import annotations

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
