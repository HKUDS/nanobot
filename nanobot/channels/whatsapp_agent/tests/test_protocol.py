"""Wire parsing and error-classification contracts for the Agent Platform.

These tests pin the documented protocol facts that the runtime depends on but
cannot verify against the live API in CI.
"""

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
    # 1. Text message with quote context.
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
    # Inbound quoting names the field ``id``; outbound uses ``message_id``.
    assert message.context_id == "wamid.q"
    assert message.context_from == "agent:9"
    assert message.is_user_authored is True

    # 2. Media kinds: image, video, document, sticker.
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

    # 3. Audio voice key distinguishes voice notes from plain audio files.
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

    # 4. Empty reaction emoji indicates a removed reaction.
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
    # 1. Status-only poll batch.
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

    # 2. Missing contact profile name does not crash or fabricate messages.
    body = _poll_body()
    body["entry"][0]["changes"][0]["value"]["contacts"] = [{"wa_id": "user:55"}]
    assert parse_poll_batch(body).messages == []

    # 3. 64-bit integer offset beyond float53 precision is preserved intact.
    offset = 9007199254740993
    assert parse_poll_batch(_poll_body(next_offset=offset)).next_offset == offset

    # 4. Malformed payloads degrade cleanly.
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

    assert media_limit_for("image/jpeg", "image") == 5 * 1024 * 1024
    assert media_limit_for("image/webp", "sticker") == 500 * 1024
    assert media_limit_for("video/mp4", "video") == 16 * 1024 * 1024
    assert media_limit_for("audio/ogg", "unknown") == 16 * 1024 * 1024


def test_media_url_ssrf_guard():
    assert quote_safe_url("http://127.0.0.1/media")[0] is False
    assert quote_safe_url("file:///etc/passwd")[0] is False
    assert quote_safe_url("")[0] is False
    assert quote_safe_url("https://lookaside.fbsbx.com/x")[0] is True


def test_classify_error_auth_and_media_endpoint_boundaries():
    # Missing authorization header -> 401/190 is an auth failure.
    assert classify_error(401, {"error": {"code": 190}}).invalid_token is True

    # Invalid token uses 400/100 rather than 401.
    assert (
        classify_error(400, {"error": {"code": 100, "message": "(#100) Invalid token"}}).invalid_token
        is True
    )

    # 400/100 is shared between an invalid token and an over-length field; the
    # over-length case sets ``message`` to the bare field name.
    assert (
        classify_error(400, {"error": {"code": 100, "message": "text.body"}}).invalid_token
        is False
    )

    # Media methods share 400/100 between a bad token, an unknown or expired
    # media id, and a length cap, so an expired id must not stop the channel.
    expired = classify_error(
        400, {"error": {"code": 100, "message": "unknown media id"}}, media_endpoint=True
    )
    assert expired.invalid_token is False

    # The same response on a non-media endpoint is the documented bad-token case.
    bad_token = classify_error(
        400, {"error": {"code": 100, "message": "(#100) invalid"}}, media_endpoint=False
    )
    assert bad_token.invalid_token is True

    # A malformed header is 401 everywhere, including media.
    assert classify_error(401, {"error": {"code": 190}}, media_endpoint=True).invalid_token is True


def test_classify_error_retryability_poll_replacement_and_formatting():
    # Only confirmed non-delivery statuses are retryable.
    assert classify_error(429, {"error": {"code": 130429}}).retryable is True
    assert classify_error(503, {"error": {"code": 131016}}).retryable is True
    # A 500 may have been delivered, so it is ambiguous rather than retryable.
    ambiguous = classify_error(500, {"error": {"code": 2}})
    assert ambiguous.retryable is False
    assert ambiguous.ambiguous is True
    # A plain 4xx fails identically until the request changes.
    fatal = classify_error(400, {"error": {"code": 131009}})
    assert fatal.retryable is False
    assert fatal.ambiguous is False

    # Duplicate poller reports poll_replaced and is not retryable.
    replaced = classify_error(409, {"error": {"code": 1752041}})
    assert replaced.poll_replaced is True
    assert replaced.retryable is False

    # String rendering includes code and fbtrace_id.
    formatted = str(
        classify_error(
            500,
            {"error": {"code": 2, "message": "oops", "fbtrace_id": "AW7bqWj4"}},
        )
    )
    assert "code=2" in formatted
    assert "fbtrace_id=AW7bqWj4" in formatted
