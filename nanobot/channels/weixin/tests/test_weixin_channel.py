import asyncio
import json
import socket
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from nanobot.bus.delivery import ChannelNotReadyError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.channels.weixin import runtime as weixin_mod
from nanobot.channels.weixin.runtime import (
    ITEM_IMAGE,
    ITEM_TEXT,
    MESSAGE_TYPE_BOT,
    WEIXIN_CHANNEL_VERSION,
    WeixinAuthError,
    WeixinChannel,
    WeixinConfig,
    _decrypt_aes_ecb,
    _encrypt_aes_ecb,
)


def _make_channel() -> tuple[WeixinChannel, MessageBus]:
    bus = MessageBus()
    channel = WeixinChannel(
        WeixinConfig(
            enabled=True,
            allow_from=["*"],
            state_dir=tempfile.mkdtemp(prefix="nanobot-weixin-test-"),
        ),
        bus,
    )
    return channel, bus


def _make_outbound_msg(chat_id: str = "wx-user", content: str = "", media: list | None = None):
    return OutboundMessage(
        channel="weixin",
        chat_id=chat_id,
        content=content,
        media=media or [],
        metadata={},
    )


def _msg_obj(chat_id: str = "wx-user", content: str = "", event=None):
    attrs = {"chat_id": chat_id, "content": content, "media": [], "metadata": {}}
    if event is not None:
        attrs["event"] = event
    return type("Msg", (), attrs)()


@pytest.fixture
def no_qr_poll_delay(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep QR state-machine tests event-driven without one-second polling sleeps."""
    real_sleep = asyncio.sleep

    async def yield_to_loop(_delay: float) -> None:
        await real_sleep(0)

    class AsyncioProxy:
        sleep = staticmethod(yield_to_loop)

        def __getattr__(self, name: str):
            return getattr(asyncio, name)

    monkeypatch.setattr(weixin_mod, "asyncio", AsyncioProxy())


@pytest.fixture(autouse=True)
def isolate_config_file(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep mocked QR credentials out of the user's real config file."""
    config_path = tmp_path / "config.json"
    config_path.write_text("{}", encoding="utf-8")
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)


@pytest.mark.asyncio
async def test_headers_version_state_persistence_and_login(tmp_path) -> None:
    # Headers and version
    assert WEIXIN_CHANNEL_VERSION == "2.4.6"
    ch_hdr = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], route_tag=123), MessageBus())
    ch_hdr._token = "token"
    headers = ch_hdr._make_headers()
    assert headers["Authorization"] == "Bearer token"
    assert headers["SKRouteTag"] == "123"
    assert headers["iLink-App-Id"] == "bot"
    assert headers["iLink-App-ClientVersion"] == str((2 << 16) | (4 << 8) | 6)

    # Save and load state persists context tokens
    d1 = tmp_path / "save_load"
    d1.mkdir()
    ch1 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d1)), MessageBus())
    ch1._token = "token"
    ch1._get_updates_buf = "cursor"
    ch1._context_tokens = {"wx-user": "ctx-1"}
    ch1._save_state()
    assert json.loads((d1 / "account.json").read_text())["context_tokens"] == {"wx-user": "ctx-1"}
    restored = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d1)), MessageBus())
    assert restored._load_state() is True
    assert restored._context_tokens == {"wx-user": "ctx-1"}

    # Save state preserves token committed by another instance
    d2 = tmp_path / "preserve_other"
    d2.mkdir()
    ch2 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d2)), MessageBus())
    ch2._token = "old-token"
    ch2._save_state()
    replacement = {
        "token": "new-token", "base_url": "https://new.example",
        "get_updates_buf": "", "context_tokens": {}, "typing_tickets": {},
    }
    (d2 / "account.json").write_text(json.dumps(replacement), encoding="utf-8")
    ch2._get_updates_buf = "stale-cursor"
    ch2._save_state()
    assert json.loads((d2 / "account.json").read_text()) == replacement

    # connect_commit_account force-overwrites replaced token
    d3 = tmp_path / "force_overwrite"
    d3.mkdir()
    ch3 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d3)), MessageBus())
    (d3 / "account.json").write_text(json.dumps({"token": "old-token"}), encoding="utf-8")
    ch3.connect_commit_account(token="new-token", base_url="https://new.example")
    saved3 = json.loads((d3 / "account.json").read_text())
    assert (saved3["token"], saved3["base_url"]) == ("new-token", "https://new.example")

    # Explicit config token overwrites stale state
    d4 = tmp_path / "explicit_over_stale"
    d4.mkdir()
    ch4 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], token="configured-token", state_dir=str(d4)), MessageBus())
    ch4._token = "configured-token"
    ch4._get_updates_buf = "current-cursor"
    (d4 / "account.json").write_text(json.dumps({"token": "stale-token", "get_updates_buf": "stale-cursor"}), encoding="utf-8")
    ch4._save_state()
    saved4 = json.loads((d4 / "account.json").read_text())
    assert (saved4["token"], saved4["get_updates_buf"]) == ("configured-token", "current-cursor")

    # Save state preserves QR replacement of configured token
    d5 = tmp_path / "preserve_qr_replacement"
    d5.mkdir()
    cfg5 = WeixinConfig(enabled=True, allow_from=["*"], token="configured-token", state_dir=str(d5))
    old_rt = WeixinChannel(cfg5, MessageBus())
    old_rt._token = "configured-token"
    WeixinChannel(cfg5, MessageBus()).connect_commit_account(token="replacement-token", base_url="https://new.example")
    old_rt._save_state()
    saved5 = json.loads((d5 / "account.json").read_text())
    assert (saved5["token"], saved5["base_url"]) == ("replacement-token", "https://new.example")

    # Empty runtime token preserves persisted account
    d6 = tmp_path / "empty_runtime"
    d6.mkdir()
    ch6 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d6)), MessageBus())
    persisted6 = {"token": "persisted-token", "get_updates_buf": "persisted-cursor"}
    (d6 / "account.json").write_text(json.dumps(persisted6), encoding="utf-8")
    ch6._save_state()
    assert json.loads((d6 / "account.json").read_text()) == persisted6

    # login(force=True) ignores persisted account through QR flow
    d7 = tmp_path / "login_force"
    d7.mkdir()
    persisted7 = {
        "token": "persisted-token", "get_updates_buf": "persisted-cursor",
        "context_tokens": {"wx-user": "ctx-persisted"},
        "typing_tickets": {"wx-user": {"ticket": "ticket-persisted"}},
        "base_url": "https://persisted.example",
    }
    ch7 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], token="configured-token", state_dir=str(d7)), MessageBus())
    (d7 / "account.json").write_text(json.dumps(persisted7), encoding="utf-8")
    ch7._print_qr_code = lambda _url: None
    ch7._api_post = AsyncMock(side_effect=[
        {"qrcode": "qr-1", "qrcode_img_content": "url-1"},
        {"qrcode": "qr-2", "qrcode_img_content": "url-2"},
    ])
    ch7._api_get_with_base = AsyncMock(side_effect=[{"status": "expired"}, {"status": "binded_redirect"}])
    assert await ch7.login(force=True) is False
    assert [call.args[1]["local_token_list"] for call in ch7._api_post.await_args_list] == [[], []]
    assert (ch7._token, ch7._get_updates_buf, ch7._context_tokens, ch7._typing_tickets) == ("", "", {}, {})
    assert ch7.config.base_url == "https://ilinkai.weixin.qq.com"
    assert json.loads((d7 / "account.json").read_text()) == persisted7

    # login(force=False) reuses persisted account without QR login
    d8 = tmp_path / "login_reuse"
    d8.mkdir()
    ch8 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d8)), MessageBus())
    (d8 / "account.json").write_text(json.dumps({
        "token": "persisted-token", "get_updates_buf": "persisted-cursor",
        "context_tokens": {"wx-user": "ctx-persisted"}, "base_url": "https://persisted.example",
    }), encoding="utf-8")
    ch8._qr_login = AsyncMock(return_value=False)
    assert await ch8.login(force=False) is True
    ch8._qr_login.assert_not_awaited()
    assert (ch8._token, ch8._get_updates_buf, ch8._context_tokens, ch8.config.base_url) == (
        "persisted-token", "persisted-cursor", {"wx-user": "ctx-persisted"}, "https://persisted.example",
    )


@pytest.mark.asyncio
async def test_process_message_routing_dedup_pairing_and_media_fallback(tmp_path, monkeypatch) -> None:
    # 1. Deduplicates inbound message IDs
    ch, bus = _make_channel()
    msg = {
        "message_type": 1, "message_id": "m1", "from_user_id": "wx-user",
        "context_token": "ctx-1", "item_list": [{"type": ITEM_TEXT, "text_item": {"text": "hello"}}],
    }
    await ch._process_message(msg)
    first = await asyncio.wait_for(bus.consume_inbound(), timeout=1.0)
    await ch._process_message(msg)
    assert (first.sender_id, first.chat_id, first.content, bus.inbound_size) == ("wx-user", "wx-user", "hello", 0)

    # 2. Caches context token for send() and persists to state file
    d_state = tmp_path / "persist_ctx"
    d_state.mkdir()
    ch2 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d_state)), MessageBus())
    ch2._client = object()
    ch2._token = "token"
    ch2._send_text = AsyncMock()
    await ch2._process_message({
        "message_type": 1, "message_id": "m2", "from_user_id": "wx-user",
        "context_token": "ctx-2", "item_list": [{"type": ITEM_TEXT, "text_item": {"text": "ping"}}],
    })
    assert json.loads((d_state / "account.json").read_text())["context_tokens"] == {"wx-user": "ctx-2"}
    await ch2.send(_msg_obj(content="pong"))
    ch2._send_text.assert_awaited_once_with("wx-user", "pong", "ctx-2")

    # 3. Unauthorized sender triggers pairing reply before media/typing side effects
    d_pair = tmp_path / "pairing"
    d_pair.mkdir()
    bus_pair = MessageBus()
    ch_pair = WeixinChannel(WeixinConfig(enabled=True, allow_from=["allowed-user"], state_dir=str(d_pair)), bus_pair)
    ch_pair._client = object()
    ch_pair._token = "token"
    ch_pair._download_media_item = AsyncMock(return_value="/tmp/test.jpg")
    ch_pair._start_typing = AsyncMock()
    ch_pair._get_typing_ticket = AsyncMock(return_value="")
    ch_pair._send_text = AsyncMock()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.base.generate_code", lambda _ch, _sid, *, on_change=None: "ABCD-EFGH")
        await ch_pair._process_message({
            "message_type": 1, "message_id": "m-unauthorized", "from_user_id": "blocked-user",
            "context_token": "ctx-blocked",
            "item_list": [{"type": ITEM_IMAGE, "image_item": {"media": {"encrypt_query_param": "x"}}}],
        })
    assert ch_pair._context_tokens == {}
    ch_pair._download_media_item.assert_not_awaited()
    ch_pair._start_typing.assert_not_awaited()
    ch_pair._send_text.assert_awaited_once()
    send_args = ch_pair._send_text.await_args.args
    assert send_args[0] == "blocked-user" and "ABCD-EFGH" in send_args[1] and send_args[2] == "ctx-blocked"
    assert bus_pair.inbound_size == 0

    # 4. Skips bot messages and starts typing on user inbound
    ch_bot, bus_bot = _make_channel()
    await ch_bot._process_message({
        "message_type": MESSAGE_TYPE_BOT, "message_id": "m4", "from_user_id": "wx-user",
        "item_list": [{"type": ITEM_TEXT, "text_item": {"text": "hello"}}],
    })
    assert bus_bot.inbound_size == 0

    ch_typ, _ = _make_channel()
    ch_typ._running = True
    ch_typ._client = object()
    ch_typ._token = "token"
    ch_typ._start_typing = AsyncMock()
    await ch_typ._process_message({
        "message_type": 1, "message_id": "m-typing", "from_user_id": "wx-user",
        "context_token": "ctx-typing", "item_list": [{"type": ITEM_TEXT, "text_item": {"text": "hello"}}],
    })
    ch_typ._start_typing.assert_awaited_once_with("wx-user", "ctx-typing")

    # 5. Media extraction and referenced-media fallback rules
    # Direct media
    ch_m1, bus_m1 = _make_channel()
    ch_m1._download_media_item = AsyncMock(return_value="/tmp/test.jpg")
    await ch_m1._process_message({
        "message_type": 1, "message_id": "m3", "from_user_id": "wx-user", "context_token": "ctx-3",
        "item_list": [{"type": ITEM_IMAGE, "image_item": {"media": {"encrypt_query_param": "x"}}}],
    })
    in1 = await asyncio.wait_for(bus_m1.consume_inbound(), timeout=1.0)
    assert "[image]" in in1.content and "/tmp/test.jpg" in in1.content and in1.media == ["/tmp/test.jpg"]

    # Referenced media fallback when no top-level media
    ch_m2, bus_m2 = _make_channel()
    ch_m2._download_media_item = AsyncMock(return_value="/tmp/ref.jpg")
    await ch_m2._process_message({
        "message_type": 1, "message_id": "m3-ref-fallback", "from_user_id": "wx-user",
        "context_token": "ctx-3-ref-fallback",
        "item_list": [{
            "type": ITEM_TEXT, "text_item": {"text": "reply to image"},
            "ref_msg": {"message_item": {"type": ITEM_IMAGE, "image_item": {"media": {"encrypt_query_param": "ref-enc"}}}},
        }],
    })
    in2 = await asyncio.wait_for(bus_m2.consume_inbound(), timeout=1.0)
    ch_m2._download_media_item.assert_awaited_once_with({"media": {"encrypt_query_param": "ref-enc"}}, "image")
    assert in2.media == ["/tmp/ref.jpg"] and "reply to image" in in2.content and "[image]" in in2.content

    # No referenced fallback when top-level media exists (both success and download-failure cases)
    for mid, side_effect, expected_media in (
        ("m3-ref-no-fallback", ["/tmp/top.jpg", "/tmp/ref.jpg"], ["/tmp/top.jpg"]),
        ("m3-ref-no-fallback-on-failure", [None, "/tmp/ref.jpg"], []),
    ):
        ch_m, bus_m = _make_channel()
        ch_m._download_media_item = AsyncMock(side_effect=side_effect)
        await ch_m._process_message({
            "message_type": 1, "message_id": mid, "from_user_id": "wx-user", "context_token": f"ctx-{mid}",
            "item_list": [
                {"type": ITEM_IMAGE, "image_item": {"media": {"encrypt_query_param": "top-enc"}}},
                {
                    "type": ITEM_TEXT, "text_item": {"text": "has top-level media"},
                    "ref_msg": {"message_item": {"type": ITEM_IMAGE, "image_item": {"media": {"encrypt_query_param": "ref-enc"}}}},
                },
            ],
        })
        in_m = await asyncio.wait_for(bus_m.consume_inbound(), timeout=1.0)
        ch_m._download_media_item.assert_awaited_once_with({"media": {"encrypt_query_param": "top-enc"}}, "image")
        assert in_m.media == expected_media
        assert "/tmp/ref.jpg" not in in_m.content
        if not expected_media:
            assert "[image]" in in_m.content


@pytest.mark.asyncio
async def test_send_guards_typing_tickets_keepalive_and_backoff(monkeypatch) -> None:
    # Missing context_token and auth_required guards
    ch_g1, _ = _make_channel()
    ch_g1._client = object()
    ch_g1._token = "token"
    ch_g1._send_text = AsyncMock()
    with pytest.raises(RuntimeError, match="context_token missing"):
        await ch_g1.send(_make_outbound_msg(chat_id="unknown-user", content="pong"))
    ch_g1._send_text.assert_not_awaited()

    ch_g2, _ = _make_channel()
    ch_g2._client = object()
    ch_g2._token = "token"
    ch_g2._context_tokens["wx-user"] = "ctx-2"
    ch_g2._auth_required = True
    ch_g2._send_text = AsyncMock()
    with pytest.raises(WeixinAuthError, match="bot token is stale"):
        await ch_g2.send(_msg_obj(content="pong"))
    ch_g2._send_text.assert_not_awaited()

    # _get_typing_ticket caches per user
    ch_t1, _ = _make_channel()
    ch_t1._client = object()
    ch_t1._token = "token"
    ch_t1._api_post = AsyncMock(return_value={"ret": 0, "typing_ticket": "ticket-1"})
    assert await ch_t1._get_typing_ticket("wx-user", "ctx-1") == "ticket-1"
    assert await ch_t1._get_typing_ticket("wx-user", "ctx-2") == "ticket-1"
    ch_t1._api_post.assert_awaited_once_with(
        "ilink/bot/getconfig",
        {"ilink_user_id": "wx-user", "context_token": "ctx-1", "base_info": weixin_mod.BASE_INFO},
    )

    # send() starts & cancels typing when ticket available; still sends when ticket missing
    ch_t2, _ = _make_channel()
    ch_t2._client = object()
    ch_t2._token = "token"
    ch_t2._context_tokens["wx-user"] = "ctx-typing"
    ch_t2._context_token_at["wx-user"] = time.time()
    ch_t2._send_text = AsyncMock()
    ch_t2._api_post = AsyncMock(side_effect=[{"ret": 0, "typing_ticket": "ticket-typing"}, {"ret": 0}, {"ret": 0}])
    await ch_t2.send(_msg_obj(content="pong"))
    ch_t2._send_text.assert_awaited_once_with("wx-user", "pong", "ctx-typing")
    assert ch_t2._api_post.await_count == 3
    assert ch_t2._api_post.await_args_list[0].args[0] == "ilink/bot/getconfig"
    assert (ch_t2._api_post.await_args_list[1].args[0], ch_t2._api_post.await_args_list[1].args[1]["status"]) == ("ilink/bot/sendtyping", 1)
    assert (ch_t2._api_post.await_args_list[2].args[0], ch_t2._api_post.await_args_list[2].args[1]["status"]) == ("ilink/bot/sendtyping", 2)

    ch_t3, _ = _make_channel()
    ch_t3._client = object()
    ch_t3._token = "token"
    ch_t3._context_tokens["wx-user"] = "ctx-no-ticket"
    ch_t3._context_token_at["wx-user"] = time.time()
    ch_t3._send_text = AsyncMock()
    ch_t3._api_post = AsyncMock(return_value={"ret": 1, "errmsg": "no config"})
    await ch_t3.send(_msg_obj(content="pong"))
    ch_t3._send_text.assert_awaited_once_with("wx-user", "pong", "ctx-no-ticket")
    ch_t3._api_post.assert_awaited_once()
    assert ch_t3._api_post.await_args_list[0].args[0] == "ilink/bot/getconfig"

    # Final message clears typing indicator; ProgressEvent keeps it
    for is_progress, content in ((False, "pong"), (True, "thinking")):
        ch_p, _ = _make_channel()
        ch_p._client = object()
        ch_p._token = "token"
        ch_p._context_tokens["wx-user"] = "ctx-2"
        ch_p._typing_tickets["wx-user"] = {"ticket": "ticket-2", "next_fetch_at": 9999999999}
        ch_p._send_text = AsyncMock()
        ch_p._api_post = AsyncMock(return_value={"ret": 0})
        await ch_p.send(_msg_obj(content=content, event=ProgressEvent(content=content) if is_progress else None))
        ch_p._send_text.assert_awaited_once_with("wx-user", content, "ctx-2")
        cancels = [c for c in ch_p._api_post.await_args_list if c.args and c.args[0] == "ilink/bot/sendtyping" and c.args[1].get("status") == 2]
        assert (len(cancels) == 0) is is_progress

    # Keepalive loop sends repeated typing status=1 until send finishes with status=2
    ch_ka, _ = _make_channel()
    ch_ka._client = object()
    ch_ka._token = "token"
    ch_ka._context_tokens["wx-user"] = "ctx-typing-loop"
    typing_statuses: list[int] = []
    keepalive_seen = asyncio.Event()

    async def _ka_post(endpoint: str, _body: dict | None = None, *, auth: bool = True):
        if endpoint == "ilink/bot/getconfig":
            return {"ret": 0, "typing_ticket": "ticket-keepalive"}
        if endpoint == "ilink/bot/sendtyping" and _body is not None:
            status = int(_body["status"])
            typing_statuses.append(status)
            if status == 1 and typing_statuses.count(1) >= 2:
                keepalive_seen.set()
        return {"ret": 0}

    async def _slow_send_text(*_a, **_kw) -> None:
        await asyncio.wait_for(keepalive_seen.wait(), timeout=1.0)

    ch_ka._api_post = AsyncMock(side_effect=_ka_post)
    ch_ka._send_text = AsyncMock(side_effect=_slow_send_text)
    with monkeypatch.context() as mp:
        mp.setattr(weixin_mod, "TYPING_KEEPALIVE_INTERVAL_S", 0.01)
        await ch_ka.send(_msg_obj(content="pong"))
    assert typing_statuses.count(1) >= 2 and typing_statuses[-1] == 2

    # Typing ticket refresh failure falls back to cached ticket with backoff
    ch_bo, _ = _make_channel()
    ch_bo._client = object()
    ch_bo._token = "token"
    now = {"value": 1000.0}
    with monkeypatch.context() as mp:
        mp.setattr(weixin_mod.time, "time", lambda: now["value"])
        mp.setattr(weixin_mod.random, "random", lambda: 0.5)
        ch_bo._api_post = AsyncMock(return_value={"ret": 0, "typing_ticket": "ticket-ok"})
        assert await ch_bo._get_typing_ticket("wx-user", "ctx-1") == "ticket-ok"
        now["value"] += (12 * 60 * 60) + 1
        ch_bo._api_post = AsyncMock(return_value={"ret": 1, "errmsg": "temporary failure"})
        assert await ch_bo._get_typing_ticket("wx-user", "ctx-2") == "ticket-ok"
        assert ch_bo._api_post.await_count == 1
        now["value"] += 1
        assert await ch_bo._get_typing_ticket("wx-user", "ctx-3") == "ticket-ok"
        assert ch_bo._api_post.await_count == 1


@pytest.mark.asyncio
async def test_poll_stale_token_recovery_auth_errors_and_loop_resilience(tmp_path, monkeypatch) -> None:
    from nanobot.channels import manager as manager_mod

    # 1. Stale token with no replacement sets _auth_required and raises
    ch1, _ = _make_channel()
    ch1._client = SimpleNamespace(timeout=None)
    ch1._token = "token"
    ch1._api_post = AsyncMock(return_value={"ret": 0, "errcode": -14, "errmsg": "expired"})
    with pytest.raises(WeixinAuthError, match="no replacement credentials"):
        await ch1._poll_once()
    assert ch1._auth_required is True

    # 2. Reloads refreshed state from disk after stale token
    d2 = tmp_path / "reload_refreshed"
    d2.mkdir()
    ch2 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d2)), MessageBus())
    ch2._token = "old-token"
    ch2._save_state()
    (d2 / "account.json").write_text(json.dumps({"token": "new-token", "base_url": "https://new.example"}), encoding="utf-8")
    ch2._client = object()
    ch2._api_post = AsyncMock(side_effect=[{"ret": 0, "errcode": -14, "errmsg": "stale"}, {"ret": 0}])
    await ch2._poll_once()
    assert (ch2._token, ch2.config.base_url) == ("new-token", "https://new.example")

    # 3. Keeps explicit config token when account.json only has an unverified stale token
    d3 = tmp_path / "keep_explicit"
    d3.mkdir()
    ch3 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], token="configured-token", state_dir=str(d3)), MessageBus())
    ch3._token = "configured-token"
    (d3 / "account.json").write_text(json.dumps({"token": "stale-token", "base_url": "https://stale.example"}), encoding="utf-8")
    ch3._client = object()
    ch3._api_post = AsyncMock(return_value={"ret": 0, "errcode": -14, "errmsg": "stale"})
    with pytest.raises(WeixinAuthError, match="no replacement credentials"):
        await ch3._poll_once()
    assert (ch3._token, ch3.config.base_url) == ("configured-token", "https://ilinkai.weixin.qq.com")

    # 4. Loads QR replacement for configured token in _poll_once and start()
    d4 = tmp_path / "qr_replacement"
    d4.mkdir()
    cfg4 = WeixinConfig(enabled=True, allow_from=["*"], token="configured-token", state_dir=str(d4))
    WeixinChannel(cfg4, MessageBus()).connect_commit_account(token="replacement-token", base_url="https://new.example")

    ch4 = WeixinChannel(cfg4, MessageBus())
    ch4._token = "configured-token"
    ch4._client = object()
    ch4._api_post = AsyncMock(side_effect=[{"ret": 0, "errcode": -14, "errmsg": "stale"}, {"ret": 0}])
    await ch4._poll_once()
    assert (ch4._token, ch4.config.base_url) == ("replacement-token", "https://new.example")

    ch4b = WeixinChannel(cfg4, MessageBus())
    observed_tokens: list[str] = []

    async def stop_after_first_poll() -> None:
        observed_tokens.append(ch4b._token)
        ch4b._running = False

    ch4b._notify_lifecycle = AsyncMock()  # type: ignore[method-assign]
    ch4b._poll_once = stop_after_first_poll  # type: ignore[method-assign]
    await ch4b.start()
    await ch4b.stop()
    assert observed_tokens == ["replacement-token"]
    assert ch4b.config.base_url == "https://new.example"

    # 5. ChannelManager surfaces actionable WeixinAuthError without traceback
    d5 = tmp_path / "mgr_error"
    d5.mkdir()
    ch5 = WeixinChannel(WeixinConfig(enabled=True, allow_from=["*"], state_dir=str(d5)), MessageBus())
    ch5.start = AsyncMock(side_effect=WeixinAuthError("getupdates", errcode=-14, errmsg="stale"))  # type: ignore[method-assign]
    errors: list[str] = []
    tracebacks: list[str] = []
    with monkeypatch.context() as mp:
        mp.setattr(manager_mod.logger, "error", lambda message, *args: errors.append(message.format(*args)))
        mp.setattr(manager_mod.logger, "exception", lambda message, *args: tracebacks.append(message.format(*args)))
        manager = manager_mod.ChannelManager.__new__(manager_mod.ChannelManager)
        manager._channel_errors = {}
        manager.bus = ch5.bus
        await manager._start_channel("weixin", ch5)
    assert manager._channel_errors["weixin"] == "WeChat login expired. Scan again to reconnect."
    assert errors == ["Failed to start channel weixin: WeChat login expired. Scan again to reconnect."]
    assert tracebacks == []

    # 6. _poll_once logs _process_message failure and continues remaining messages
    ch6, _ = _make_channel()
    ch6._client = SimpleNamespace(timeout=None)
    ch6._token = "token"
    ch6._get_updates_buf = "old-buf"
    calls6: list[str] = []
    logged6: list[str] = []

    async def _failing_process(msg: dict) -> None:
        calls6.append(msg.get("message_id"))
        if msg.get("message_id") == "msg-1":
            raise RuntimeError("processing failed")

    ch6._process_message = _failing_process  # type: ignore[method-assign]
    ch6._api_post = AsyncMock(return_value={
        "ret": 0, "errcode": 0, "get_updates_buf": "new-buf",
        "msgs": [{"message_id": "msg-1", "message_type": 1}, {"message_id": "msg-2", "message_type": 1}],
    })
    with monkeypatch.context() as mp:
        mp.setattr(ch6.logger, "exception", lambda message, *args, **kwargs: logged6.append(str(message)))
        await ch6._poll_once()
    assert calls6 == ["msg-1", "msg-2"] and ch6._get_updates_buf == "new-buf"
    assert any("Failed to process WeChat message" in m for m in logged6)

    # 7. start() poll loop logs non-timeout exception and retries
    ch7, _ = _make_channel()
    ch7._client = object()
    ch7._token = "token"
    ch7.config.token = "token"
    ch7._running = True
    poll_count = 0
    logged7: list[str] = []

    async def _failing_poll() -> None:
        nonlocal poll_count
        poll_count += 1
        if poll_count == 1:
            raise RuntimeError("poll exploded")
        ch7._running = False

    ch7._poll_once = _failing_poll  # type: ignore[method-assign]
    with monkeypatch.context() as mp:
        mp.setattr(ch7.logger, "exception", lambda message, *args, **kwargs: logged7.append(str(message)))
        mp.setattr(weixin_mod, "RETRY_DELAY_S", 0.01)
        await ch7.start()
    assert poll_count == 2
    assert any("WeChat poll loop error" in m for m in logged7)


@pytest.mark.asyncio
async def test_qr_login_expiry_redirects_and_transient_error_recovery(no_qr_poll_delay) -> None:
    def _qr_channel() -> WeixinChannel:
        ch, _ = _make_channel()
        ch._running = True
        ch._save_state = lambda **_kwargs: None
        ch._print_qr_code = lambda _url: None
        return ch

    def _confirmed(token: str, bot_id: str = "bot-id") -> dict:
        return {
            "status": "confirmed", "bot_token": token, "ilink_bot_id": bot_id,
            "baseurl": "https://example.test", "ilink_user_id": "wx-user",
        }

    # 1. Refreshes expired QR and succeeds
    ch1 = _qr_channel()
    ch1._api_post = AsyncMock(side_effect=[
        {"qrcode": "qr-1", "qrcode_img_content": "url-1"},
        {"qrcode": "qr-2", "qrcode_img_content": "url-2"},
    ])
    ch1._api_get_with_base = AsyncMock(side_effect=[{"status": "expired"}, _confirmed("token-2", "bot-2")])
    assert await ch1._qr_login() is True
    assert (ch1._token, ch1.config.base_url) == ("token-2", "https://example.test")

    # 2. Returns False after too many expired QR codes
    ch2 = _qr_channel()
    ch2._api_post = AsyncMock(side_effect=[{"qrcode": f"qr-{i}", "qrcode_img_content": f"url-{i}"} for i in range(1, 5)])
    ch2._api_get_with_base = AsyncMock(side_effect=[{"status": "expired"}] * 4)
    assert await ch2._qr_login() is False

    # 3. Switches polling base_url on redirect_host, keeps it when host absent, resets on QR refresh
    ch3 = _qr_channel()
    ch3._fetch_qr_code = AsyncMock(return_value=("qr-1", "url-1"))
    ch3._api_get_with_base = AsyncMock(side_effect=[
        {"status": "scaned_but_redirect", "redirect_host": "idc.redirect.test"},
        _confirmed("token-3", "bot-3"),
    ])
    assert await ch3._qr_login() is True and ch3._token == "token-3"
    assert [c.kwargs["base_url"] for c in ch3._api_get_with_base.await_args_list] == [
        "https://ilinkai.weixin.qq.com", "https://idc.redirect.test",
    ]

    ch4 = _qr_channel()
    ch4._fetch_qr_code = AsyncMock(return_value=("qr-1", "url-1"))
    ch4._api_get_with_base = AsyncMock(side_effect=[{"status": "scaned_but_redirect"}, _confirmed("token-4", "bot-4")])
    assert await ch4._qr_login() is True and ch4._token == "token-4"
    assert [c.kwargs["base_url"] for c in ch4._api_get_with_base.await_args_list] == [
        "https://ilinkai.weixin.qq.com", "https://ilinkai.weixin.qq.com",
    ]

    ch5 = _qr_channel()
    ch5._fetch_qr_code = AsyncMock(side_effect=[("qr-1", "url-1"), ("qr-2", "url-2")])
    ch5._api_get_with_base = AsyncMock(side_effect=[
        {"status": "scaned_but_redirect", "redirect_host": "idc.redirect.test"},
        {"status": "expired"},
        _confirmed("token-5", "bot-5"),
    ])
    assert await ch5._qr_login() is True and ch5._token == "token-5"
    assert [c.kwargs["base_url"] for c in ch5._api_get_with_base.await_args_list] == [
        "https://ilinkai.weixin.qq.com", "https://idc.redirect.test", "https://ilinkai.weixin.qq.com",
    ]

    # 4. Treats temporary ConnectError and 5xx HTTPStatusError as wait and recovers
    req = httpx.Request("GET", "https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status")
    for err, token in (
        (httpx.ConnectError("temporary network", request=req), "token-net-ok"),
        (httpx.HTTPStatusError("gateway timeout", request=req, response=httpx.Response(524, request=req)), "token-5xx-ok"),
    ):
        ch_e = _qr_channel()
        ch_e._fetch_qr_code = AsyncMock(return_value=("qr-1", "url-1"))
        ch_e._api_get_with_base = AsyncMock(side_effect=[err, _confirmed(token)])
        assert await ch_e._qr_login() is True and ch_e._token == token


@pytest.mark.asyncio
async def test_media_aes_upload_and_download_fallbacks(tmp_path, monkeypatch) -> None:
    # 1. AES-ECB encrypt/decrypt roundtrip and missing AES dependency warning
    key_b64 = "MDEyMzQ1Njc4OWFiY2RlZg=="
    assert _decrypt_aes_ecb(_encrypt_aes_ecb(b"hello-weixin-padding", key_b64), key_b64) == b"hello-weixin-padding"

    real_import = __import__

    def fake_import(name, *args, **kwargs):
        if name.startswith(("Crypto", "cryptography")):
            raise ImportError("missing AES dependency")
        return real_import(name, *args, **kwargs)

    warnings: list[str] = []
    with monkeypatch.context() as mp:
        mp.setattr("builtins.__import__", fake_import)
        mp.setattr(weixin_mod.logger, "warning", lambda message, *args: warnings.append(message.format(*args)))
        assert _encrypt_aes_ecb(b"unencrypted media", key_b64) == b"unencrypted media"
        assert _decrypt_aes_ecb(b"unencrypted media", key_b64) == b"unencrypted media"
    assert warnings == [
        "Cannot encrypt media. Run `nanobot plugins enable weixin` to install WeChat support.",
        "Cannot decrypt media. Run `nanobot plugins enable weixin` to install WeChat support.",
    ]

    # 2. Outbound media upload: upload_full_url, upload_param fallback, and voice item type
    from nanobot.security.network import PinnedDNSAsyncTransport as RealPinnedDNSAsyncTransport

    def _patch_weixin_media(mp: pytest.MonkeyPatch, handler) -> list[str]:
        original_gai = socket.getaddrinfo
        seen: list[str] = []

        def fake_gai(host, port, *args, **kwargs):
            if host in ("upload-full.example.test", "cdn.example.test", "novac2c.cdn.weixin.qq.com"):
                return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", port or 0))]
            return original_gai(host, port, *args, **kwargs)

        def wrapped(req: httpx.Request) -> httpx.Response:
            seen.append(str(req.url))
            return handler(req)

        mp.setattr("nanobot.security.network.socket.getaddrinfo", fake_gai)
        mp.setattr(
            weixin_mod,
            "PinnedDNSAsyncTransport",
            lambda **kw: RealPinnedDNSAsyncTransport(inner=httpx.MockTransport(wrapped), **kw),
        )
        return seen

    media_file = tmp_path / "photo.jpg"
    media_file.write_bytes(b"hello-weixin")

    ch_u1, _ = _make_channel()
    ch_u1._client = object()
    ch_u1._api_post = AsyncMock(side_effect=[
        {"upload_full_url": "https://upload-full.example.test/path?foo=bar", "upload_param": "should-not-be-used"},
        {"ret": 0},
    ])
    class HeaderOnlyAck(httpx.AsyncByteStream):
        closed = False

        def __aiter__(self):
            raise AssertionError("CDN acknowledgments require only the response headers")

        async def aclose(self):
            self.closed = True

    ack = HeaderOnlyAck()
    with monkeypatch.context() as mp:
        urls_u1 = _patch_weixin_media(
            mp, lambda _req: httpx.Response(200, headers={"x-encrypted-param": "dl-param"}, stream=ack)
        )
        await ch_u1._send_media_file("wx-user", str(media_file), "ctx-1")
    assert ack.closed
    assert urls_u1 == ["https://upload-full.example.test/path?foo=bar"]

    ch_u2, _ = _make_channel()
    ch_u2._client = object()
    ch_u2._api_post = AsyncMock(side_effect=[{"upload_param": "enc-need-fallback"}, {"ret": 0}])
    with monkeypatch.context() as mp:
        urls_u2 = _patch_weixin_media(
            mp, lambda _req: httpx.Response(200, headers={"x-encrypted-param": "dl-param"})
        )
        await ch_u2._send_media_file("wx-user", str(media_file), "ctx-1")
    assert len(urls_u2) == 1
    cdn_url2 = urls_u2[0]
    assert cdn_url2.startswith(f"{ch_u2.config.cdn_base_url}/upload?encrypted_query_param=enc-need-fallback") and "&filekey=" in cdn_url2

    voice_file = tmp_path / "voice.mp3"
    voice_file.write_bytes(b"voice-bytes")
    ch_u3, _ = _make_channel()
    ch_u3._client = object()
    ch_u3._api_post = AsyncMock(side_effect=[{"upload_full_url": "https://upload-full.example.test/voice?foo=bar"}, {"ret": 0}])
    with monkeypatch.context() as mp:
        _patch_weixin_media(
            mp, lambda _req: httpx.Response(200, headers={"x-encrypted-param": "voice-dl-param"})
        )
        await ch_u3._send_media_file("wx-user", str(voice_file), "ctx-voice")
    assert ch_u3._api_post.await_args_list[0].args[1]["media_type"] == 4
    item = ch_u3._api_post.await_args_list[1].args[1]["msg"]["item_list"][0]
    assert item["type"] == 3 and "voice_item" in item and "file_item" not in item
    assert item["voice_item"]["media"]["encrypt_query_param"] == "voice-dl-param"

    # 3. Inbound media download: full_url, retryable 500 fallback, param-only, no-fallback failure, non-image AES requirement
    dl_dir = tmp_path / "downloads"
    dl_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(weixin_mod, "get_media_dir", lambda _name: dl_dir)

        full_url = "https://cdn.example.test/download/full"
        ch_d1, _ = _make_channel()
        urls_d1 = _patch_weixin_media(mp, lambda _req: httpx.Response(200, content=b"raw-image-bytes"))
        p1 = await ch_d1._download_media_item({"media": {"full_url": full_url, "encrypt_query_param": "unused"}}, "image")
        assert p1 is not None and Path(p1).read_bytes() == b"raw-image-bytes"
        assert urls_d1 == [full_url]

        full_url2 = "https://cdn.example.test/download/full?taskid=123"
        ch_d2, _ = _make_channel()
        responses_d2 = [
            httpx.Response(500),
            httpx.Response(200, content=b"fallback-bytes"),
        ]
        urls_d2 = _patch_weixin_media(mp, lambda _req: responses_d2.pop(0))
        p2 = await ch_d2._download_media_item({"media": {"full_url": full_url2, "encrypt_query_param": "enc-fallback"}}, "image")
        assert p2 is not None and Path(p2).read_bytes() == b"fallback-bytes"
        assert len(urls_d2) == 2
        assert urls_d2[0] == full_url2
        assert urls_d2[1].startswith(f"{ch_d2.config.cdn_base_url}/download?encrypted_query_param=enc-fallback")

        ch_d3, _ = _make_channel()
        urls_d3 = _patch_weixin_media(mp, lambda _req: httpx.Response(200, content=b"fallback-bytes"))
        p3 = await ch_d3._download_media_item({"media": {"encrypt_query_param": "enc-fallback"}}, "image")
        assert p3 is not None and Path(p3).read_bytes() == b"fallback-bytes"
        assert urls_d3[0].startswith(f"{ch_d3.config.cdn_base_url}/download?encrypted_query_param=enc-fallback")

        ch_d4, _ = _make_channel()
        urls_d4 = _patch_weixin_media(mp, lambda _req: httpx.Response(500))
        assert await ch_d4._download_media_item({"media": {"full_url": full_url}}, "image") is None
        assert urls_d4 == [full_url]

        ch_d5, _ = _make_channel()
        urls_d5 = _patch_weixin_media(mp, lambda _req: httpx.Response(200, content=b"ciphertext"))
        assert await ch_d5._download_media_item({"media": {"full_url": "https://cdn.example.test/download/voice"}}, "voice") is None
        assert urls_d5 == []


@pytest.mark.asyncio
async def test_outbound_quota_media_error_policy_and_send_text_codes() -> None:
    # 1. Scheduled quota failure has single recovery owner (partial=False vs True)
    for partial in (False, True):
        ch, _ = _make_channel()
        ch._client = object()
        ch._token = "token"
        ch._refresh_context_token_if_stale = AsyncMock(return_value="context")
        ch._get_typing_ticket = AsyncMock(return_value="")
        ch._send_media_part = AsyncMock()
        ch._send_text = AsyncMock(side_effect=weixin_mod.WeixinQuotaError("sendmessage"))
        msg = _make_outbound_msg(content="result", media=["image.png"] if partial else [])
        msg.delivery_id = "scheduled-result"
        expected = weixin_mod.WeixinQuotaError if partial else ChannelNotReadyError
        with pytest.raises(expected):
            await ch.send(msg)
        assert ch._deferred_outbound == {}
        assert ch._send_media_part.await_count == int(partial)

    # 2. Network/5xx media send errors propagate without text fallback or double calls
    req_503 = httpx.Request("POST", "https://example.test/upload")
    resp_503 = httpx.Response(status_code=503, request=req_503)
    propagating = [
        (httpx.TimeoutException("timed out"), httpx.TimeoutException, "timed out", "", "/tmp/photo.jpg"),
        (httpx.TransportError("connection reset"), httpx.TransportError, "connection reset", "", "/tmp/photo.jpg"),
        (httpx.HTTPStatusError("Service Unavailable", request=req_503, response=resp_503), httpx.HTTPStatusError, "Service Unavailable", "", "/tmp/photo.jpg"),
        (httpx.ConnectError("connection refused"), httpx.ConnectError, "connection refused", "hello", "/tmp/img.png"),
    ]
    for exc, exc_type, match, content, media_path in propagating:
        ch, _ = _make_channel()
        ch._client = object()
        ch._token = "token"
        ch._context_tokens["wx-user"] = "ctx-1"
        ch._send_media_file = AsyncMock(side_effect=exc)
        ch._send_text = AsyncMock()
        with pytest.raises(exc_type, match=match):
            await ch.send(_make_outbound_msg(chat_id="wx-user", content=content, media=[media_path]))
        ch._send_media_file.assert_awaited_once()
        ch._send_text.assert_not_awaited()

    # 3. 4xx / FileNotFoundError / ValueError media send errors fall back to text
    req_400 = httpx.Request("POST", "https://example.test/upload")
    resp_400 = httpx.Response(status_code=400, request=req_400)
    fallback_cases = [
        (httpx.HTTPStatusError("Bad Request", request=req_400, response=resp_400), "/tmp/photo.jpg", "[Failed to send: photo.jpg]"),
        (FileNotFoundError("Media file not found: /tmp/missing.jpg"), "/tmp/missing.jpg", "[Failed to send: missing.jpg]"),
        (ValueError("Unsupported media format"), "/tmp/file.xyz", "[Failed to send: file.xyz]"),
    ]
    for exc, media_path, expected_fallback in fallback_cases:
        ch, _ = _make_channel()
        ch._client = object()
        ch._token = "token"
        ch._context_tokens["wx-user"] = "ctx-1"
        ch._send_media_file = AsyncMock(side_effect=exc)
        ch._send_text = AsyncMock()
        await ch.send(_make_outbound_msg(chat_id="wx-user", media=[media_path]))
        ch._send_text.assert_awaited_once_with("wx-user", expected_fallback, "ctx-1")

    # 4. _send_text errcode and ret checks
    ch_err1, _ = _make_channel()
    ch_err1._client = object()
    ch_err1._token = "token"
    ch_err1._api_post = AsyncMock(return_value={"errcode": -14, "errmsg": "session expired"})
    with pytest.raises(WeixinAuthError, match="WeChat sendmessage failed.*errcode=-14"):
        await ch_err1._send_text("wx-user", "hello", "ctx-expired")
    ch_err1._api_post.assert_awaited_once()

    ch_ok, _ = _make_channel()
    ch_ok._client = object()
    ch_ok._token = "token"
    ch_ok._api_post = AsyncMock(return_value={"errcode": 0})
    await ch_ok._send_text("wx-user", "hello", "ctx-ok")
    ch_ok._api_post.assert_awaited_once()

    ch_ret, _ = _make_channel()
    ch_ret._client = object()
    ch_ret._token = "token"
    ch_ret._api_post = AsyncMock(return_value={"ret": -100, "errcode": 0, "errmsg": "internal error"})
    with pytest.raises(RuntimeError, match="WeChat sendmessage failed.*ret=-100.*errcode=0"):
        await ch_ret._send_text("wx-user", "hello", "ctx-ok")
    ch_ret._api_post.assert_awaited_once()


@pytest.mark.asyncio
async def test_tool_hint_buffering_and_flush_separators() -> None:
    def _ready_hint_channel(*, send_tool_hints: bool = True) -> WeixinChannel:
        ch, _ = _make_channel()
        ch._client = object()
        ch._token = "token"
        ch.send_tool_hints = send_tool_hints
        ch._context_tokens["wx-user"] = "ctx-1"
        ch._context_token_at["wx-user"] = time.time()
        ch._send_text = AsyncMock()
        return ch

    # 1. Single hint buffered; send_tool_hints=False drops hints
    ch1 = _ready_hint_channel()
    await ch1.send(_msg_obj(content="Using tool", event=ProgressEvent(content="Using tool", tool_hint=True)))
    ch1._send_text.assert_not_awaited()
    assert ch1._pending_tool_hints["wx-user"] == ["Using tool"]

    ch_off = _ready_hint_channel(send_tool_hints=False)
    await ch_off.send(_msg_obj(content="hint", event=ProgressEvent(content="hint", tool_hint=True)))
    ch_off._send_text.assert_not_awaited()
    assert "wx-user" not in ch_off._pending_tool_hints

    # 2. Multiple tool_events hints coalesce and flush on final answer
    ch2 = _ready_hint_channel()
    for hint in ("tool1", "tool2"):
        msg = OutboundMessage(
            channel="weixin", chat_id="wx-user", content="",
            event=ProgressEvent(tool_hint=True, tool_events=[{"phase": "start", "call_id": f"call-{hint}", "name": hint, "arguments": {}}]),
        )
        await ChannelManager._send_once(ch2, ch2.prepare_tool_events(msg))
        assert msg.content == "" and msg.event.content == ""
    ch2._send_text.assert_not_awaited()
    assert ch2._pending_tool_hints["wx-user"] == ["tool1", "tool2"]
    await ch2.send(_msg_obj(content="Done"))
    assert ch2._send_text.await_count == 2
    ch2._send_text.assert_any_await("wx-user", "tool1\n\ntool2", "ctx-1")
    ch2._send_text.assert_any_await("wx-user", "Done", "ctx-1")
    assert "wx-user" not in ch2._pending_tool_hints

    # 3. Visible thought progress flushes hints before sending thought
    ch3 = _ready_hint_channel()
    await ch3.send(_msg_obj(content="search 'foo'", event=ProgressEvent(content="search 'foo'", tool_hint=True)))
    await ch3.send(_msg_obj(content="Let me think...", event=ProgressEvent(content="Let me think...")))
    ch3._send_text.assert_any_await("wx-user", "search 'foo'", "ctx-1")
    ch3._send_text.assert_any_await("wx-user", "Let me think...", "ctx-1")
    assert "wx-user" not in ch3._pending_tool_hints
    await ch3.send(_msg_obj(content="Done"))
    assert ch3._send_text.await_count == 3
    ch3._send_text.assert_any_await("wx-user", "Done", "ctx-1")

    # 4. Reasoning delta and empty tool-end progress do NOT flush hints
    ch4 = _ready_hint_channel()
    await ch4.send(_msg_obj(content="search 'foo'", event=ProgressEvent(content="search 'foo'", tool_hint=True)))
    await ch4.send(_msg_obj(content="Thinking step 1...", event=ProgressEvent(content="Thinking step 1...", reasoning_delta=True)))
    ch4._send_text.assert_not_awaited()
    assert ch4._pending_tool_hints["wx-user"] == ["search 'foo'"]
    end_msg = OutboundMessage(
        channel="weixin", chat_id="wx-user", content="",
        event=ProgressEvent(tool_events=[{"phase": "end", "call_id": "call-search", "name": "web_search", "arguments": {"query": "foo"}, "result": "found"}]),
    )
    await ChannelManager._send_once(ch4, ch4.prepare_tool_events(end_msg))
    ch4._send_text.assert_not_awaited()
    assert ch4._pending_tool_hints["wx-user"] == ["search 'foo'"]
    await ch4.send(_msg_obj(content="Done"))
    ch4._send_text.assert_any_await("wx-user", "search 'foo'", "ctx-1")
    ch4._send_text.assert_any_await("wx-user", "Done", "ctx-1")
    assert "wx-user" not in ch4._pending_tool_hints

    # 5. Flush refreshes stale context token; flush failure does not block final answer
    ch5 = _ready_hint_channel()
    ch5._context_tokens["wx-user"] = "ctx-old"
    ch5._refresh_context_token_if_stale = AsyncMock(return_value="ctx-refreshed")
    await ch5.send(_msg_obj(content="hint", event=ProgressEvent(content="hint", tool_hint=True)))
    await ch5.send(_msg_obj(content="Done"))
    assert ch5._refresh_context_token_if_stale.await_count == 2
    ch5._refresh_context_token_if_stale.assert_any_await("wx-user", "ctx-old")
    ch5._send_text.assert_any_await("wx-user", "hint", "ctx-refreshed")

    ch6 = _ready_hint_channel()
    ch6._send_text = AsyncMock(side_effect=[RuntimeError("boom"), None])
    await ch6.send(_msg_obj(content="hint", event=ProgressEvent(content="hint", tool_hint=True)))
    await ch6.send(_msg_obj(content="Done"))
    assert ch6._send_text.await_count == 2
    ch6._send_text.assert_any_await("wx-user", "hint", "ctx-1")
    ch6._send_text.assert_any_await("wx-user", "Done", "ctx-1")


@pytest.mark.asyncio
async def test_stream_delta_buffering_and_stop_cleanup() -> None:
    def _ready_stream_channel() -> WeixinChannel:
        ch, _ = _make_channel()
        ch._client = object()
        ch._token = "token"
        ch.send_tool_hints = True
        ch._context_tokens["wx-user"] = "ctx-1"
        ch._context_token_at["wx-user"] = time.time()
        ch._send_text = AsyncMock()
        return ch

    # 1. Pending tool hints flushed on stream_end
    ch1 = _ready_stream_channel()
    await ch1.send(_msg_obj(content="hint", event=ProgressEvent(content="hint", tool_hint=True)))
    await ch1.send_delta("wx-user", "", stream_end=True)
    ch1._send_text.assert_awaited_once_with("wx-user", "hint", "ctx-1")
    assert "wx-user" not in ch1._pending_tool_hints

    # 2. Buffered deltas flushed on stream_end
    ch2 = _ready_stream_channel()
    await ch2.send_delta("wx-user", "hello ")
    await ch2.send_delta("wx-user", "world", stream_end=True)
    ch2._send_text.assert_awaited_once_with("wx-user", "hello world", "ctx-1")
    assert "wx-user" not in ch2._stream_buffers

    # 3. merge_next preserves buffer until final stream_end
    ch3 = _ready_stream_channel()
    await ch3.send_delta("wx-user", "first-", stream_id="s1", stream_end=True, merge_next=True)
    await ch3.send_delta("wx-user", "second", stream_id="s1")
    await ch3.send_delta("wx-user", "", stream_id="s1", stream_end=True)
    ch3._send_text.assert_awaited_once_with("wx-user", "first-second", "ctx-1")
    assert "s1" not in ch3._stream_buffers

    # 4. stream_end send failure preserves buffer for retry
    ch4 = _ready_stream_channel()
    ch4._send_text = AsyncMock(side_effect=RuntimeError("temporary send failure"))
    await ch4.send_delta("wx-user", "hello ")
    with pytest.raises(RuntimeError):
        await ch4.send_delta("wx-user", "world", stream_end=True)
    assert ch4._stream_buffers["wx-user"] == ["hello "]
    ch4._send_text = AsyncMock()
    await ch4.send_delta("wx-user", "world", stream_end=True)
    ch4._send_text.assert_awaited_once_with("wx-user", "hello world", "ctx-1")
    assert "wx-user" not in ch4._stream_buffers

    # 5. stop() clears pending tool hints buffer
    ch5, _ = _make_channel()
    ch5._pending_tool_hints["wx-user"] = ["hint1", "hint2"]
    await ch5.stop()
    assert "wx-user" not in ch5._pending_tool_hints
