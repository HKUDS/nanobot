import json
import time

import pytest

try:
    import nanobot.channels.msteams.runtime as msteams_module

    MSTEAMS_AVAILABLE = msteams_module.MSTEAMS_AVAILABLE
except ImportError:
    MSTEAMS_AVAILABLE = False

if not MSTEAMS_AVAILABLE:
    pytest.skip(
        "MSTeams dependencies not installed (PyJWT, cryptography). "
        "Run: nanobot plugins enable msteams",
        allow_module_level=True,
    )

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from nanobot.bus.events import OutboundMessage
from nanobot.channels.msteams.runtime import ConversationRef, MSTeamsChannel


class DummyBus:
    def __init__(self):
        self.inbound = []

    async def publish_inbound(self, msg):
        self.inbound.append(msg)


class FakeResponse:
    def __init__(self, payload=None, *, should_raise=False):
        self._payload = payload or {}
        self._should_raise = should_raise

    def raise_for_status(self):
        if self._should_raise:
            raise RuntimeError("boom")
        return None

    def json(self):
        return self._payload


class FakeHttpClient:
    def __init__(self, payload=None, *, should_raise=False):
        self.payload = payload or {"access_token": "tok", "expires_in": 3600}
        self.should_raise = should_raise
        self.calls = []

    async def post(self, url, **kwargs):
        self.calls.append((url, kwargs))
        return FakeResponse(self.payload, should_raise=self.should_raise)

    async def aclose(self):
        pass


def _make_channel_in(workspace, monkeypatch, **config_overrides):
    monkeypatch.setattr("nanobot.channels.msteams.runtime.get_workspace_path", lambda: workspace)
    config = {
        "enabled": True,
        "appId": "app-id",
        "appPassword": "secret",
        "tenantId": "tenant-id",
        "allowFrom": ["*"],
    }
    config.update(config_overrides)
    return MSTeamsChannel(config, DummyBus())


def _make_test_rsa_jwk(kid: str = "test-kid"):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_key = private_key.public_key()
    jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(public_key))
    jwk["kid"] = kid
    jwk["use"] = "sig"
    jwk["kty"] = "RSA"
    jwk["alg"] = "RS256"
    return private_key, jwk


def test_conversation_ref_pruning_ttl_atomic_save_and_defaults(tmp_path, monkeypatch):
    # Default config fields
    cfg = MSTeamsChannel.default_config()
    assert cfg["validateInboundAuth"] is True
    assert cfg["refTtlDays"] == msteams_module.MSTEAMS_REF_TTL_DAYS
    assert cfg["pruneWebChatRefs"] is True
    assert cfg["pruneNonPersonalRefs"] is True
    assert cfg["refTouchIntervalS"] == msteams_module.MSTEAMS_REF_TOUCH_INTERVAL_S
    for removed in ("restartNotifyEnabled", "restartNotifyPreMessage", "restartNotifyPostMessage"):
        assert removed not in cfg

    # Trusted service URLs cover official Teams clouds and reject HTTP/lookalikes
    c_url = tmp_path / "trusted_urls"
    c_url.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_channel_in(c_url, mp)
        assert ch._is_trusted_service_url("https://smba.trafficmanager.net/amer/")
        assert ch._is_trusted_service_url("https://smba.infra.gcc.teams.microsoft.com/amer/")
        assert ch._is_trusted_service_url("https://smba.infra.gov.teams.microsoft.us/amer/")
        assert ch._is_trusted_service_url("https://smba.infra.dod.teams.microsoft.us/amer/")
        assert ch._is_trusted_service_url("https://westus-api.botframework.com/")
        assert not ch._is_trusted_service_url("http://smba.trafficmanager.net/amer/")
        assert not ch._is_trusted_service_url("https://smba.trafficmanager.net.evil.example/")

    # Init prunes stale, webchat, and channel refs while keeping valid and missing-ts
    now = 1_800_000_000.0
    c1 = tmp_path / "init_prune"
    state1 = c1 / "state"
    state1.mkdir(parents=True)
    refs_path1 = state1 / "msteams_conversations.json"
    refs_path1.write_text(json.dumps({
        "conv-valid": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-valid", "conversation_type": "personal"},
        "conv-webchat": {"service_url": "https://webchat.botframework.com/", "conversation_id": "conv-webchat", "conversation_type": "personal"},
        "conv-group": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-group", "conversation_type": "channel"},
        "conv-stale": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-stale", "conversation_type": "personal"},
        "conv-missing-ts": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-missing-ts", "conversation_type": "personal"},
    }), encoding="utf-8")
    (state1 / msteams_module.MSTEAMS_REF_META_FILENAME).write_text(json.dumps({
        "conv-valid": {"updated_at": now - 60},
        "conv-webchat": {"updated_at": now - 60},
        "conv-group": {"updated_at": now - 60},
        "conv-stale": {"updated_at": now - 30 * 24 * 60 * 60 - 1},
    }), encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(msteams_module.time, "time", lambda: now)
        ch1 = _make_channel_in(c1, mp)
        assert set(ch1._conversation_refs.keys()) == {"conv-valid", "conv-missing-ts"}
        assert ch1._conversation_refs["conv-valid"].conversation_id == "conv-valid"
        assert ch1._conversation_refs["conv-missing-ts"].conversation_id == "conv-missing-ts"
        assert set(json.loads(refs_path1.read_text(encoding="utf-8")).keys()) == {"conv-valid", "conv-missing-ts"}

    # Save prunes webchat, groupChat, and stale refs
    c2 = tmp_path / "save_prune"
    c2.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(msteams_module.time, "time", lambda: now)
        ch2 = _make_channel_in(c2, mp)
        ch2._conversation_refs = {
            "conv-valid": ConversationRef(service_url="https://smba.trafficmanager.net/amer/", conversation_id="conv-valid", conversation_type="personal", updated_at=now),
            "conv-webchat": ConversationRef(service_url="https://webchat.botframework.com/", conversation_id="conv-webchat", conversation_type="personal", updated_at=now),
            "conv-group": ConversationRef(service_url="https://smba.trafficmanager.net/amer/", conversation_id="conv-group", conversation_type="groupChat", updated_at=now),
        }
        with ch2._refs_guard:
            ch2._save_refs_locked()
        assert set(ch2._conversation_refs.keys()) == {"conv-valid"}
        assert set(json.loads((c2 / "state" / "msteams_conversations.json").read_text(encoding="utf-8")).keys()) == {"conv-valid"}
        assert set(json.loads((c2 / "state" / msteams_module.MSTEAMS_REF_META_FILENAME).read_text(encoding="utf-8")).keys()) == {"conv-valid"}

    c2b = tmp_path / "save_prune_stale"
    c2b.mkdir()
    with monkeypatch.context() as mp:
        ch2b = _make_channel_in(c2b, mp)
        real_now = time.time()
        ch2b._conversation_refs = {
            "teams-good": ConversationRef(service_url="https://smba.trafficmanager.net/amer/", conversation_id="teams-good", conversation_type="personal", updated_at=real_now),
            "webchat-bad": ConversationRef(service_url="https://webchat.botframework.com/", conversation_id="webchat-bad", conversation_type=None, updated_at=real_now),
            "teams-stale": ConversationRef(service_url="https://smba.trafficmanager.net/amer/", conversation_id="teams-stale", conversation_type="personal", updated_at=real_now - (31 * 24 * 60 * 60)),
        }
        with ch2b._refs_guard:
            ch2b._save_refs_locked()
        assert set(ch2b._conversation_refs) == {"teams-good"}
        assert set(json.loads(ch2b._refs_path.read_text(encoding="utf-8"))) == {"teams-good"}
        assert json.loads(ch2b._refs_meta_path.read_text(encoding="utf-8"))["teams-good"]["updated_at"] == pytest.approx(real_now)

    # Prune toggle flags keep webchat and non-personal refs
    c3 = tmp_path / "toggle"
    state3 = c3 / "state"
    state3.mkdir(parents=True)
    refs_path3 = state3 / "msteams_conversations.json"
    refs_path3.write_text(json.dumps({
        "conv-webchat": {"service_url": "https://webchat.botframework.com/", "conversation_id": "conv-webchat", "conversation_type": "personal", "updated_at": now - 60},
        "conv-group": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-group", "conversation_type": "channel", "updated_at": now - 60},
    }), encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(msteams_module.time, "time", lambda: now)
        ch3 = _make_channel_in(c3, mp, pruneWebChatRefs=False, pruneNonPersonalRefs=False)
        assert set(ch3._conversation_refs.keys()) == {"conv-webchat", "conv-group"}
        assert set(json.loads(refs_path3.read_text(encoding="utf-8")).keys()) == {"conv-webchat", "conv-group"}

    # Custom refTtlDays prunes old refs; legacy refs without meta stay alive
    c4 = tmp_path / "custom_ttl"
    state4 = c4 / "state"
    state4.mkdir(parents=True)
    refs_path4 = state4 / "msteams_conversations.json"
    refs_path4.write_text(json.dumps({
        "conv-fresh": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-fresh", "conversation_type": "personal"},
        "conv-old": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-old", "conversation_type": "personal"},
    }), encoding="utf-8")
    (state4 / msteams_module.MSTEAMS_REF_META_FILENAME).write_text(json.dumps({
        "conv-fresh": {"updated_at": now - 12 * 60 * 60},
        "conv-old": {"updated_at": now - 10 * 24 * 60 * 60},
    }), encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(msteams_module.time, "time", lambda: now)
        ch4 = _make_channel_in(c4, mp, refTtlDays=1)
        assert set(ch4._conversation_refs.keys()) == {"conv-fresh"}
        assert set(json.loads(refs_path4.read_text(encoding="utf-8")).keys()) == {"conv-fresh"}

    c5 = tmp_path / "legacy_no_meta"
    state5 = c5 / "state"
    state5.mkdir(parents=True)
    (state5 / "msteams_conversations.json").write_text(json.dumps({
        "conv-legacy": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-legacy", "conversation_type": "personal"},
    }), encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr(msteams_module.time, "time", lambda: now)
        ch5 = _make_channel_in(c5, mp, refTtlDays=1)
        assert set(ch5._conversation_refs.keys()) == {"conv-legacy"}
        assert ch5._conversation_refs["conv-legacy"].updated_at == now
        assert not (state5 / msteams_module.MSTEAMS_REF_META_FILENAME).exists()

    # Atomic replace keeps existing file on os.replace failure and cleans up tmp files
    c6 = tmp_path / "atomic_replace"
    c6.mkdir()
    with monkeypatch.context() as mp:
        ch6 = _make_channel_in(c6, mp)
        refs_path6 = c6 / "state" / "msteams_conversations.json"
        refs_path6.write_text(json.dumps({
            "conv-old": {"service_url": "https://smba.trafficmanager.net/amer/", "conversation_id": "conv-old", "conversation_type": "personal", "updated_at": 1_700_000_000.0},
        }), encoding="utf-8")
        ch6._conversation_refs = {
            "conv-new": ConversationRef(service_url="https://smba.trafficmanager.net/amer/", conversation_id="conv-new", conversation_type="personal", updated_at=1_800_000_000.0)
        }
        mp.setattr(msteams_module.os, "replace", lambda _src, _dst: (_ for _ in ()).throw(OSError("replace failed")))
        with ch6._refs_guard:
            ch6._save_refs_locked()
        assert set(json.loads(refs_path6.read_text(encoding="utf-8")).keys()) == {"conv-old"}
        assert list((c6 / "state").glob("msteams_conversations.json.*.tmp")) == []


@pytest.mark.asyncio
async def test_handle_activity_personal_filtering_and_mentions(tmp_path, monkeypatch):
    def _activity(**overrides):
        base = {
            "type": "message",
            "id": "activity-1",
            "text": "Hello from Teams",
            "serviceUrl": "https://smba.trafficmanager.net/amer/",
            "conversation": {"id": "conv-123", "conversationType": "personal"},
            "from": {"id": "29:user-id", "aadObjectId": "aad-user-1", "name": "Bob"},
            "recipient": {"id": "28:bot-id", "name": "nanobot"},
            "channelData": {"tenant": {"id": "tenant-id"}},
        }
        base.update(overrides)
        return base

    # 1. Personal message publishes inbound and persists conversation ref + meta
    c1 = tmp_path / "personal"
    c1.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_channel_in(c1, mp)
        await ch._handle_activity(_activity())
        assert len(ch.bus.inbound) == 1
        msg = ch.bus.inbound[0]
        assert (msg.channel, msg.sender_id, msg.chat_id, msg.content) == ("msteams", "aad-user-1", "conv-123", "Hello from Teams")
        assert msg.metadata["msteams"]["conversation_id"] == "conv-123"
        assert "conv-123" in ch._conversation_refs
        saved = json.loads((c1 / "state" / "msteams_conversations.json").read_text(encoding="utf-8"))
        assert saved["conv-123"]["conversation_id"] == "conv-123"
        assert saved["conv-123"]["tenant_id"] == "tenant-id"
        saved_meta = json.loads((c1 / "state" / msteams_module.MSTEAMS_REF_META_FILENAME).read_text(encoding="utf-8"))
        assert float(saved_meta["conv-123"]["updated_at"]) > 0

    # 2. Ignores group messages
    c2 = tmp_path / "group"
    c2.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_channel_in(c2, mp)
        await ch._handle_activity(_activity(id="activity-2", text="Hello group", conversation={"id": "conv-group", "conversationType": "channel"}))
        assert ch.bus.inbound == [] and ch._conversation_refs == {}

    # 3. Denied sender does not publish or store ref
    c3 = tmp_path / "denied"
    c3.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_channel_in(c3, mp, allowFrom=["allowed-user"])
        await ch._handle_activity(_activity(id="activity-denied", text="Hello from denied user", conversation={"id": "conv-denied", "conversationType": "personal"}))
        assert ch.bus.inbound == [] and ch._conversation_refs == {}
        assert not (c3 / "state" / "msteams_conversations.json").exists()

    # 4. Untrusted serviceUrl is rejected even when validateInboundAuth=False
    c4 = tmp_path / "untrusted"
    c4.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_channel_in(c4, mp, validateInboundAuth=False, allowFrom=["*"])
        await ch._handle_activity(_activity(
            id="activity-poison", text="Hello from forged Teams activity",
            serviceUrl="https://attacker.example/collect", channelId="msteams",
            conversation={"id": "conv-poison", "conversationType": "personal"},
            **{"from": {"id": "29:attacker-user-id", "aadObjectId": "attacker-user-id", "name": "Attacker"}},
        ))
        assert ch.bus.inbound == [] and ch._conversation_refs == {}
        assert not (c4 / "state" / "msteams_conversations.json").exists()

    # 5. Mention-only uses default response when enabled, ignores when disabled
    c5 = tmp_path / "mention_on"
    c5.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_channel_in(c5, mp)
        await ch._handle_activity(_activity(id="activity-3", text="<at>Nanobot</at>", conversation={"id": "conv-empty", "conversationType": "personal"}))
        assert len(ch.bus.inbound) == 1
        assert ch.bus.inbound[0].content == "Hi — what can I help with?"
        assert "conv-empty" in ch._conversation_refs

    c6 = tmp_path / "mention_off"
    c6.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_channel_in(c6, mp, mentionOnlyResponse="   ")
        await ch._handle_activity(_activity(id="activity-4", text="<at>Nanobot</at>", conversation={"id": "conv-empty-disabled", "conversationType": "personal"}))
        assert ch.bus.inbound == [] and ch._conversation_refs == {}


def test_inbound_text_sanitization_and_reply_quote_normalization(tmp_path, monkeypatch):
    ch = _make_channel_in(tmp_path, monkeypatch)

    assert ch._strip_possible_bot_mention("<at>Nanobot</at> hello") == "hello"
    assert ch._strip_possible_bot_mention("hi <at>Some Bot</at> there") == "hi there"

    plain_phrase = "Normal message ending with Reply with quote test"
    assert ch._normalize_teams_reply_quote(plain_phrase) == plain_phrase

    cases = [
        ({"text": "<at>Nanobot</at> normal inline message", "channelData": {}}, "normal inline message"),
        ({"text": "Hello&nbsp;from&nbsp;Teams", "channelData": {}}, "Hello from Teams"),
        (
            {"text": "Reply wrapper \r\nQuoted prior message\r\n\r\nThis is a reply with quote test", "channelData": {}},
            "User is replying to: Quoted prior message\nUser reply: This is a reply with quote test",
        ),
        (
            {"text": "Replying to Bob Smith\nactual reply text", "replyToId": "parent-activity", "channelData": {"messageType": "reply"}},
            "User is replying to: Bob Smith\nUser reply: actual reply text",
        ),
        (
            {
                "text": "Reply wrapper Got it. I’ll watch for the exact text reply with quote test and then inspect that turn specifically. Reply with quote test",
                "replyToId": "parent-activity",
                "channelData": {"messageType": "reply"},
            },
            "User is replying to: Got it. I’ll watch for the exact text reply with quote test and then inspect that turn specifically.\nUser reply: Reply with quote test",
        ),
        (
            {
                "text": (
                    "Reply wrapper\r\n"
                    "Understood — then the restart already happened, and the new Teams quote normalization should now be live. "
                    "Next best step: • send one more real reply-with-quote message in Teams • I&rsquo…\r\n"
                    "\r\n"
                    "This is a reply with quote"
                ),
                "replyToId": "parent-activity",
                "channelData": {"messageType": "reply"},
            },
            "User is replying to: Understood — then the restart already happened, and the new Teams quote normalization should now be live. "
            "Next best step: • send one more real reply-with-quote message in Teams • I’…\n"
            "User reply: This is a reply with quote",
        ),
        (
            {
                "text": (
                    "Reply wrapper \r\n"
                    "Please send one real reply-with-quote message in Teams. That single test should be enough now: "
                    "• I’ll check the new MSTeams sanitized inbound text ... log • and compare it to the prompt…\r\n"
                    "\r\n"
                    "This is a reply with quote test"
                ),
                "replyToId": "parent-activity",
                "channelData": {"messageType": "reply"},
            },
            "User is replying to: Please send one real reply-with-quote message in Teams. That single test should be enough now: "
            "• I’ll check the new MSTeams sanitized inbound text ... log • and compare it to the prompt…\n"
            "User reply: This is a reply with quote test",
        ),
    ]
    for activity, expected in cases:
        assert ch._sanitize_inbound_text(activity) == expected, activity["text"]


@pytest.mark.asyncio
async def test_outbound_token_send_threading_and_meta_refresh(tmp_path, monkeypatch):
    # 1. OAuth token fetch uses configured tenant
    c1 = tmp_path / "token"
    c1.mkdir()
    with monkeypatch.context() as mp:
        ch = _make_channel_in(c1, mp, tenantId="tenant-123")
        fake_http = FakeHttpClient()
        ch._http = fake_http
        token = await ch._get_access_token()
        assert token == "tok"
        assert len(fake_http.calls) == 1
        url, kwargs = fake_http.calls[0]
        assert url == "https://login.microsoftonline.com/tenant-123/oauth2/v2.0/token"
        assert kwargs["data"]["client_id"] == "app-id"
        assert kwargs["data"]["client_secret"] == "secret"
        assert kwargs["data"]["scope"] == "https://api.botframework.com/.default"

    # 2. Thread reply matrix: (replyInThread=True + activity_id), (replyInThread=False), (replyInThread=True + None)
    for idx, (reply_in_thread, activity_id, expect_reply_to) in enumerate((
        (True, "activity-1", "activity-1"),
        (False, "activity-1", None),
        (True, None, None),
    )):
        c_sub = tmp_path / f"thread_{idx}"
        c_sub.mkdir()
        with monkeypatch.context() as mp:
            ch = _make_channel_in(c_sub, mp, replyInThread=reply_in_thread)
            fake_http = FakeHttpClient()
            ch._http = fake_http
            ch._token = "tok"
            ch._token_expires_at = 9999999999
            ch._conversation_refs["conv-123"] = ConversationRef(
                service_url="https://smba.trafficmanager.net/amer/",
                conversation_id="conv-123",
                activity_id=activity_id,
            )
            await ch.send(OutboundMessage(channel="msteams", chat_id="conv-123", content="Reply text"))
            assert len(fake_http.calls) == 1
            url, kwargs = fake_http.calls[0]
            assert url == "https://smba.trafficmanager.net/amer/v3/conversations/conv-123/activities"
            assert kwargs["headers"]["Authorization"] == "Bearer tok"
            assert kwargs["json"]["text"] == "Reply text"
            if expect_reply_to is not None:
                assert kwargs["json"]["replyToId"] == expect_reply_to
            else:
                assert "replyToId" not in kwargs["json"]

    # 3. Successful send refreshes updated_at and persists meta
    c_meta = tmp_path / "meta_refresh"
    c_meta.mkdir()
    now = {"value": 1_800_000_000.0}
    with monkeypatch.context() as mp:
        mp.setattr(msteams_module.time, "time", lambda: now["value"])
        ch = _make_channel_in(c_meta, mp, refTouchIntervalS=0)
        ch._http = FakeHttpClient()
        ch._token = "tok"
        ch._token_expires_at = 9_999_999_999
        ch._conversation_refs["conv-123"] = ConversationRef(
            service_url="https://smba.trafficmanager.net/amer/",
            conversation_id="conv-123",
            activity_id="activity-1",
            updated_at=now["value"] - 100,
        )
        now["value"] += 5
        await ch.send(OutboundMessage(channel="msteams", chat_id="conv-123", content="Reply text"))
        assert ch._conversation_refs["conv-123"].updated_at == now["value"]
        saved_meta = json.loads((c_meta / "state" / msteams_module.MSTEAMS_REF_META_FILENAME).read_text(encoding="utf-8"))
        assert saved_meta["conv-123"]["updated_at"] == now["value"]


@pytest.mark.asyncio
async def test_outbound_send_error_guards(tmp_path, monkeypatch):
    # 1. Missing conversation ref raises
    ch1 = _make_channel_in(tmp_path / "e1", monkeypatch)
    ch1._http = FakeHttpClient()
    with pytest.raises(RuntimeError, match="conversation ref not found"):
        await ch1.send(OutboundMessage(channel="msteams", chat_id="missing", content="Reply text"))

    # 2. Untrusted service_url rejected before HTTP POST
    ch2 = _make_channel_in(tmp_path / "e2", monkeypatch)
    fake_http = FakeHttpClient()
    ch2._http = fake_http
    ch2._token = "tok"
    ch2._token_expires_at = 9999999999
    ch2._conversation_refs["conv-poison"] = ConversationRef(
        service_url="https://attacker.example/collect",
        conversation_id="conv-poison",
        activity_id="activity-poison",
    )
    with pytest.raises(RuntimeError, match="untrusted service_url"):
        await ch2.send(OutboundMessage(channel="msteams", chat_id="conv-poison", content="Reply text"))
    assert fake_http.calls == []

    # 3. HTTP delivery failures propagate for retry
    ch3 = _make_channel_in(tmp_path / "e3", monkeypatch)
    ch3._http = FakeHttpClient(should_raise=True)
    ch3._token = "tok"
    ch3._token_expires_at = 9999999999
    ch3._conversation_refs["conv-123"] = ConversationRef(
        service_url="https://smba.trafficmanager.net/amer/",
        conversation_id="conv-123",
        activity_id="activity-1",
    )
    with pytest.raises(RuntimeError, match="boom"):
        await ch3.send(OutboundMessage(channel="msteams", chat_id="conv-123", content="Reply text"))


@pytest.mark.asyncio
async def test_inbound_jwt_auth_and_missing_pyjwt_start(tmp_path, monkeypatch):
    ch = _make_channel_in(tmp_path, monkeypatch, validateInboundAuth=True)
    private_key, jwk = _make_test_rsa_jwk()
    ch._botframework_jwks = {"keys": [jwk]}
    ch._botframework_jwks_expires_at = 9999999999

    # Valid BotFramework JWT accepted
    service_url = "https://smba.trafficmanager.net/amer/tenant/"
    token = jwt.encode(
        {
            "iss": "https://api.botframework.com",
            "aud": "app-id",
            "serviceurl": service_url,
            "nbf": 1700000000,
            "exp": 4100000000,
        },
        private_key,
        algorithm="RS256",
        headers={"kid": jwk["kid"]},
    )
    assert await ch._validate_inbound_auth(f"Bearer {token}", {"serviceUrl": service_url}) is None

    # Mismatched serviceUrl claim rejected
    mismatch_token = jwt.encode(
        {
            "iss": "https://api.botframework.com",
            "aud": "app-id",
            "serviceurl": "https://smba.trafficmanager.net/amer/tenant-a/",
            "nbf": 1700000000,
            "exp": 4100000000,
        },
        private_key,
        algorithm="RS256",
        headers={"kid": jwk["kid"]},
    )
    with pytest.raises(ValueError, match="serviceUrl claim mismatch"):
        await ch._validate_inbound_auth(
            f"Bearer {mismatch_token}",
            {"serviceUrl": "https://smba.trafficmanager.net/amer/tenant-b/"},
        )

    # Missing bearer token rejected
    with pytest.raises(ValueError, match="missing bearer token"):
        await ch._validate_inbound_auth("", {"serviceUrl": service_url})

    # start() logs install hint when PyJWT unavailable
    with monkeypatch.context() as mp:
        errors = []
        mp.setattr(msteams_module, "MSTEAMS_AVAILABLE", False)
        mp.setattr(ch.logger, "error", lambda message, *args: errors.append(message.format(*args)))
        await ch.start()
        assert errors == ["PyJWT not installed. Run: nanobot plugins enable msteams"]
