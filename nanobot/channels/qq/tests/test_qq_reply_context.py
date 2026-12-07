"""Quoted-message context for the QQ channel.

QQ's C2C/group events never send ``message_reference``: the quoted original
arrives in ``msg_elements``, linked from ``message_scene.ext`` by
``ref_msg_idx``.  The payload shapes below are copied from real traffic
captured from the QQ gateway (two C2C and two group messages, plus plain
messages as the control group).
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from nanobot.bus.queue import MessageBus
from nanobot.channels.qq import runtime as qq_runtime
from nanobot.channels.qq.runtime import (
    QQ_QUOTED_CONTEXT_MAX_CHARS,
    QQChannel,
    QQConfig,
    _flatten_scene_ext,
    _quoted_content_for,
    extract_quoted_content,
)

# C2C message quoting the bot.  A plain message has no `ref_msg_idx` and no
# `msg_elements`; both appear only when the user quotes something.
C2C_QUOTING_BOT = {
    "id": "ROBOT1.0_DBiKWe9lNhRwiQwghzMwQg3fHOmxJ90S.B57.sHfcrAMcKMJhlJ4wk5MgsMmqcYidhSYdP-5IbsrfZQ6pOu0mf9OC35zpbTlRPq8A8ILhi0!",
    "content": "test reference agent",
    "message_scene": {
        "ext": [
            "ref_msg_idx=REFIDX_uBOgqP76jtuIYTCmDNJGthZK49O4ei6cIos3sHgdtfubgjFV4RVX2AD1URlzskeW",
            "msg_idx=REFIDX_+sv65NCtgisKm7eB0fzltmMfoKf14gEtdgeLHxxNuP3t1pc1n2JSZfwgAS8W12E0INOltlnT1lPyL6yrJZbYWQ",
        ],
        "source": "default",
    },
    "msg_elements": [
        {
            "content": "查完了，两处都没有叫 reference 的东西。",
            "message_type": 103,
            "msg_idx": "REFIDX_uBOgqP76jtuIYTCmDNJGthZK49O4ei6cIos3sHgdtfubgjFV4RVX2AD1URlzskeW",
        }
    ],
}

# Group message quoting the user.  Group `ext` carries an extra `auth_token`.
GROUP_QUOTING_USER = {
    "id": "ROBOT1.0_uZIDPkWlheMbQUYJKntzLfHJEMIGUOnTsFp74wy65spVBJWKV4-TxT7wTHV9biFHC82a05rtkXGkQqRfQFWGypBMNmwvGII5silxxRb-AK4NIqrVm3QhC6-bhktADRFg",
    "content": "  test reference user",
    "message_scene": {
        "ext": [
            "ref_msg_idx=REFIDX_9xpTdjgG3080nj0v1YGMwHdZWBXeRChx7OORXdh2Xc9VHvNpgceQ0PgIx6/LBhbdd3VXksZNcPQOxLTl1He34rbmIMmRJhq3rxXmKV+9mqxQvHemngO5h/ijdsYPFAbE",
            "msg_idx=REFIDX_QHGqkOiPA6mM2Zu45iSXLndZWBXeRChx7OORXdh2Xc9VHvNpgceQ0PgIx6/LBhbdd3VXksZNcPQOxLTl1He34rbmIMmRJhq3rxXmKV+9mqxQvHemngO5h/ijdsYPFAbE",
            "auth_token=N-JqY9nnTNRjjnyC6WLN7xyd7gHuhtiEfDrwWB7WF82c_5_go-2Y-l13UYmbD9yGgQUK8MVjimVtCPrhORwWsDQC4VlWMgC6B0wrSXBWHCcBwKQpHSbLbpH9Dq6n",
        ],
        "source": "default",
    },
    "msg_elements": [
        {
            "content": " test",
            "message_type": 103,
            "msg_idx": "REFIDX_9xpTdjgG3080nj0v1YGMwHdZWBXeRChx7OORXdh2Xc9VHvNpgceQ0PgIx6/LBhbdd3VXksZNcPQOxLTl1He34rbmIMmRJhq3rxXmKV+9mqxQvHemngO5h/ijdsYPFAbE",
        }
    ],
}

PLAIN_MESSAGE = {
    "id": "ROBOT1.0_DBiKWe9lNhRwiQwghzMwQssT-SFcYlBDrD9xdX4A1hFupGIiqoLgkdtaAy.MKGwqGdR9Jb8mCS5DnjCudEwIjP9OC35zpbTlRPq8A8ILhi0!",
    "content": "接下来我要发几条测试消息，你忽略就行",
    "message_scene": {
        "ext": [
            "msg_idx=REFIDX_vZ+qxc1KXcODuYUzB/x9XGMfoKf14gEtdgeLHxxNuP3t1pc1n2JSZfwgAS8W12E0INOltlnT1lPyL6yrJZbYWQ",
        ],
        "source": "default",
    },
    "msg_elements": None,
}

requires_botpy = pytest.mark.skipif(
    not getattr(qq_runtime, "QQ_AVAILABLE", False),
    reason="QQ dependencies not installed (qq-botpy)",
)


class _FakeMessage:
    """Duck-typed stand-in for a botpy message object."""

    def __init__(self, message_id: str, **attrs):
        self.id = message_id
        for key, value in attrs.items():
            setattr(self, key, value)


def _c2c_message(data: dict) -> SimpleNamespace:
    return SimpleNamespace(
        id=data["id"],
        content=data.get("content") or "",
        author=SimpleNamespace(user_openid="user1"),
        attachments=[],
    )


def _group_message(data: dict) -> SimpleNamespace:
    return SimpleNamespace(
        id=data["id"],
        content=data.get("content") or "",
        group_openid="group123",
        author=SimpleNamespace(member_openid="user1"),
        attachments=[],
    )


@pytest.fixture
def captured():
    """Seed the payload cache the way the botpy hook does, and clean up after."""
    qq_runtime._qq_raw_payloads.clear()
    yield qq_runtime._qq_raw_payloads
    qq_runtime._qq_raw_payloads.clear()


def test_extract_quoted_content_matches_c2c_group_ref_idx_and_truncates():
    assert extract_quoted_content(C2C_QUOTING_BOT) == "查完了，两处都没有叫 reference 的东西。"
    assert extract_quoted_content(GROUP_QUOTING_USER) == "test"

    multi_element = {
        "message_scene": {"ext": ["ref_msg_idx=wanted"]},
        "msg_elements": [
            {"content": "unrelated", "msg_idx": "other"},
            {"content": "the quoted text", "msg_idx": "wanted"},
        ],
    }
    assert extract_quoted_content(multi_element) == "the quoted text"

    long_payload = {
        "message_scene": {"ext": ["ref_msg_idx=x"]},
        "msg_elements": [{"content": "大" * (QQ_QUOTED_CONTEXT_MAX_CHARS + 50), "msg_idx": "x"}],
    }
    truncated = extract_quoted_content(long_payload)
    assert truncated is not None
    assert len(truncated) == QQ_QUOTED_CONTEXT_MAX_CHARS + len("...")
    assert truncated.endswith("...")


def test_extract_quoted_content_returns_none_for_plain_unmatched_and_malformed_payloads():
    for payload in (
        PLAIN_MESSAGE,
        {
            "message_scene": {"ext": ["ref_msg_idx=missing"]},
            "msg_elements": [{"content": "something", "msg_idx": "other"}],
        },
        {"message_scene": {"ext": ["ref_msg_idx=x"]}, "msg_elements": None},
        {
            "message_scene": {"ext": ["ref_msg_idx=x"]},
            "msg_elements": [{"content": "   ", "msg_idx": "x"}],
        },
        None,
        {},
        {"message_scene": None},
        {"message_scene": {}},
        {"message_scene": {"ext": "ref_msg_idx=x"}},
        {"message_scene": {"ext": ["ref_msg_idx=x"]}, "msg_elements": "not-a-list"},
        {"message_scene": {"ext": ["ref_msg_idx=x"]}, "msg_elements": ["not-a-mapping"]},
    ):
        assert extract_quoted_content(payload) is None, payload


def test_flatten_scene_ext_splits_on_first_equals_and_ignores_non_strings():
    assert _flatten_scene_ext({"ext": ["a=b=c", "plain", "k=v"]}) == {"a": "b=c", "k": "v"}
    assert _flatten_scene_ext({"ext": [123, None, "k=v"]}) == {"k": "v"}


def test_quoted_content_for_prefers_message_fields_and_falls_back_to_cache(captured):
    direct_message = _FakeMessage(
        "whatever",
        message_scene=C2C_QUOTING_BOT["message_scene"],
        msg_elements=C2C_QUOTING_BOT["msg_elements"],
    )
    assert _quoted_content_for(direct_message) == "查完了，两处都没有叫 reference 的东西。"

    captured[C2C_QUOTING_BOT["id"]] = C2C_QUOTING_BOT
    assert _quoted_content_for(_FakeMessage(C2C_QUOTING_BOT["id"])) == (
        "查完了，两处都没有叫 reference 的东西。"
    )

    captured.clear()
    assert _quoted_content_for(_FakeMessage("never-seen")) is None


@requires_botpy
def test_capture_hook_keeps_payload_from_real_botpy_class(captured):
    from botpy import message as botpy_message

    qq_runtime._install_qq_payload_capture()
    message = botpy_message.C2CMessage(api=None, event_id="ev1", data=C2C_QUOTING_BOT)

    assert captured[C2C_QUOTING_BOT["id"]] == C2C_QUOTING_BOT
    assert getattr(message, "msg_elements", None) is None, "botpy never parses these"
    assert _quoted_content_for(message) == "查完了，两处都没有叫 reference 的东西。"


@pytest.mark.asyncio
@requires_botpy
async def test_on_message_formats_c2c_group_plain_and_empty_text_quotes(captured):
    def make_channel() -> QQChannel:
        channel = QQChannel(
            QQConfig(app_id="app", secret="secret", allow_from=["user1"]), MessageBus()
        )
        channel._handle_message = AsyncMock()
        return channel

    captured.clear()
    c2c_channel = make_channel()
    captured[C2C_QUOTING_BOT["id"]] = C2C_QUOTING_BOT
    await c2c_channel._on_message(_c2c_message(C2C_QUOTING_BOT), is_group=False)
    c2c_content = c2c_channel._handle_message.await_args.kwargs["content"]
    assert c2c_content.startswith("[Reply to: 查完了，两处都没有叫 reference 的东西。]")
    assert c2c_content.endswith("test reference agent")

    captured.clear()
    group_channel = make_channel()
    captured[GROUP_QUOTING_USER["id"]] = GROUP_QUOTING_USER
    await group_channel._on_message(_group_message(GROUP_QUOTING_USER), is_group=True)
    group_content = group_channel._handle_message.await_args.kwargs["content"]
    assert group_content.startswith("[Reply to: test]")
    assert group_content.endswith("test reference user")

    captured.clear()
    plain_channel = make_channel()
    captured[PLAIN_MESSAGE["id"]] = PLAIN_MESSAGE
    await plain_channel._on_message(_c2c_message(PLAIN_MESSAGE), is_group=False)
    assert plain_channel._handle_message.await_args.kwargs["content"] == PLAIN_MESSAGE["content"]

    captured.clear()
    quote_only_channel = make_channel()
    quote_only_payload = dict(C2C_QUOTING_BOT, content="")
    captured[quote_only_payload["id"]] = quote_only_payload
    await quote_only_channel._on_message(_c2c_message(quote_only_payload), is_group=False)
    assert quote_only_channel._handle_message.await_args.kwargs["content"] == (
        "[Reply to: 查完了，两处都没有叫 reference 的东西。]"
    )


@pytest.mark.asyncio
@requires_botpy
async def test_quote_survives_payload_eviction_during_attachment_download(captured, monkeypatch):
    from botpy.message import C2CMessage

    channel = QQChannel(
        QQConfig(app_id="app", secret="secret", allow_from=["user1"], ack_message=""),
        MessageBus(),
    )
    channel._handle_message = AsyncMock()
    payload = dict(
        C2C_QUOTING_BOT,
        author={"user_openid": "user1"},
        attachments=[{"url": "https://example.com/image.png", "filename": "image.png"}],
    )
    message = C2CMessage(api=None, event_id="quoted", data=payload)

    async def download_with_new_messages(url, filename_hint=""):
        for index in range(qq_runtime.QQ_RAW_PAYLOAD_CACHE):
            C2CMessage(
                api=None,
                event_id=f"plain-{index}",
                data={"id": f"plain-{index}", "content": "plain message"},
            )
        return None

    monkeypatch.setattr(channel, "_download_to_media_dir_chunked", download_with_new_messages)

    await channel._on_message(message, is_group=False)

    content = channel._handle_message.await_args.kwargs["content"]
    assert content.startswith("[Reply to: 查完了，两处都没有叫 reference 的东西。]\n")
    assert "test reference agent" in content
    assert "Received files:\n- image.png\n  saved: [download failed]" in content
