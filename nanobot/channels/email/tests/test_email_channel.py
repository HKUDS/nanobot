import asyncio
import base64
import imaplib
import threading
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from pathlib import Path

import pytest

from nanobot.bus.delivery import DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.email.runtime import EmailChannel, EmailConfig
from nanobot.channels.manager import ChannelManager
from nanobot.config.schema import Config


def _make_config(**overrides) -> EmailConfig:
    defaults = dict(
        enabled=True,
        consent_granted=True,
        imap_host="imap.example.com",
        imap_port=993,
        imap_username="bot@example.com",
        imap_password="secret",
        smtp_host="smtp.example.com",
        smtp_port=587,
        smtp_username="bot@example.com",
        smtp_password="secret",
        mark_seen=True,
        allow_from=["*"],
        verify_dkim=False,
        verify_spf=False,
    )
    defaults.update(overrides)
    return EmailConfig(**defaults)


def _make_raw_email(
    from_addr: str = "alice@example.com",
    subject: str | None = "Hello",
    body: str = "This is the body.",
    auth_results: str | list[str] | None = None,
) -> bytes:
    msg = EmailMessage()
    msg["From"] = from_addr
    msg["To"] = "bot@example.com"
    if subject is not None:
        msg["Subject"] = subject
    msg["Message-ID"] = "<m1@example.com>"
    if isinstance(auth_results, str):
        msg["Authentication-Results"] = auth_results
    elif auth_results:
        for auth_result in auth_results:
            msg["Authentication-Results"] = auth_result
    msg.set_content(body)
    return msg.as_bytes()


def _make_raw_email_with_attachment(
    from_addr: str = "alice@example.com",
    subject: str = "With attachment",
    body: str = "See attached.",
    attachment_name: str = "doc.pdf",
    attachment_content: bytes = b"%PDF-1.4 fake pdf content",
    attachment_mime: str = "application/pdf",
    auth_results: str | None = None,
) -> bytes:
    msg = EmailMessage()
    msg["From"] = from_addr
    msg["To"] = "bot@example.com"
    msg["Subject"] = subject
    msg["Message-ID"] = "<m1@example.com>"
    if auth_results:
        msg["Authentication-Results"] = auth_results
    msg.set_content(body)
    maintype, subtype = attachment_mime.split("/", 1)
    msg.add_attachment(
        attachment_content,
        maintype=maintype,
        subtype=subtype,
        filename=attachment_name,
    )
    return msg.as_bytes()


def _make_fake_imap(raw: bytes, uid: bytes = b"500"):
    class FakeIMAP:
        def __init__(self) -> None:
            self.store_calls: list[tuple[bytes, str, str]] = []
            self.uid_calls: list[tuple] = []

        def login(self, _user: str, _pw: str):
            return "OK", [b"logged in"]

        def response(self, _code: str):
            return "UIDVALIDITY", [b"1"]

        def select(self, _mailbox: str):
            return "OK", [b"1"]

        def capability(self):
            return "OK", [b"IMAP4rev1"]

        def uid(self, command: str, *args):
            self.uid_calls.append((command, *args))
            if command == "SEARCH":
                return "OK", [uid]
            if command == "FETCH":
                return "OK", [(b"1 (UID " + uid + b" BODY[] {200})", raw), b")"]
            return "OK", [b""]

        def store(self, imap_id: bytes, op: str, flags: str):
            self.store_calls.append((imap_id, op, flags))
            return "OK", [b""]

        def logout(self):
            return "BYE", [b""]

    return FakeIMAP()


class _FakeSMTP:
    def __init__(
        self,
        _host: str,
        _port: int,
        timeout: int = 30,
        sink: list[EmailMessage] | None = None,
    ) -> None:
        self.timeout = timeout
        self.started_tls = False
        self.logged_in = False
        self.sent_messages: list[EmailMessage] = sink if sink is not None else []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def starttls(self, context=None):
        self.started_tls = True

    def login(self, _user: str, _pw: str):
        self.logged_in = True

    def send_message(self, msg: EmailMessage):
        self.sent_messages.append(msg)


def _attachment_parts(msg: EmailMessage) -> list[EmailMessage]:
    return [part for part in msg.walk() if part.get_content_disposition() == "attachment"]


def test_email_channel_defaults_config_validation_and_html_extraction(tmp_path) -> None:
    config = Config.model_validate({"channels": {"websocket": {"enabled": False}}})
    manager = ChannelManager(config, MessageBus(), config_path=tmp_path / "config.json")
    channel = manager._build_channel(EmailChannel, {"enabled": True})
    assert channel.send_progress is False
    assert channel.send_tool_hints is False
    assert channel.supports_streaming is False
    assert type(channel).send_reasoning_delta is BaseChannel.send_reasoning_delta

    move_ch = EmailChannel(_make_config(post_action="move", post_action_move_mailbox=None), MessageBus())
    assert move_ch._validate_config() is False

    auth_ch = EmailChannel(
        _make_config(verify_dkim=True, verify_spf=True, trusted_authserv_ids=[]),
        MessageBus(),
    )
    assert auth_ch._validate_config() is False

    normalized = _make_config(trusted_authserv_ids=[" MX.Google.COM. ", "mx.google.com"])
    assert normalized.trusted_authserv_ids == ["mx.google.com"]
    with pytest.raises(ValueError, match="invalid trusted Authentication-Results authserv-id"):
        _make_config(trusted_authserv_ids=["*"])

    msg = EmailMessage()
    msg["From"] = "alice@example.com"
    msg["To"] = "bot@example.com"
    msg["Subject"] = "HTML only"
    msg.add_alternative("<p>Hello<br>world</p>", subtype="html")
    text = EmailChannel._extract_text_body(msg)
    assert "Hello" in text
    assert "world" in text


def test_fetch_parsing_charset_fallback_and_context_tag(monkeypatch) -> None:
    for subtype in ("plain", "html"):
        for multipart in (False, True):
            msg = EmailMessage()
            msg["From"] = "alice@example.com"
            msg["To"] = "bot@example.com"
            msg["Subject"] = "Charset fallback"
            body = "Hello 世界" if subtype == "plain" else "<p>Hello 世界</p>"
            msg.set_content(body, subtype=subtype, charset="utf-8")
            msg.set_param("charset", "unknown-charset", header="Content-Type")
            if multipart:
                msg.add_attachment(b"attachment", maintype="application", subtype="octet-stream")
            fake = _make_fake_imap(msg.as_bytes(), uid=b"123")
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p, _f=fake: _f)
                channel = EmailChannel(_make_config(), MessageBus())
                items, skipped_uids = channel._fetch_new_messages()

            assert len(items) == 1, (subtype, multipart)
            assert "Hello 世界" in items[0]["content"]
            assert "<p>" not in items[0]["content"]
            assert skipped_uids == set()
            assert ("STORE", "123", "+FLAGS", "(\\Seen)") not in fake.uid_calls

    raw = _make_raw_email(subject="Invoice", body="Please pay")
    fake = _make_fake_imap(raw, uid=b"123")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake)
        channel = EmailChannel(_make_config(), MessageBus())
        items, skipped_uids = channel._fetch_new_messages()

        assert len(items) == 1
        assert items[0]["sender"] == "alice@example.com"
        assert items[0]["subject"] == "Invoice"
        assert "Please pay" in items[0]["content"]
        assert items[0]["content"].startswith("[EMAIL-CONTEXT]"), (
            "Email content must be tagged with [EMAIL-CONTEXT]"
        )
        assert ("STORE", "123", "+FLAGS", "(\\Seen)") not in fake.uid_calls
        assert [call for call in fake.uid_calls if call[0] == "FETCH"] == [
            ("FETCH", "123", "(BODY.PEEK[HEADER])"),
            ("FETCH", "123", "(BODY.PEEK[])"),
        ]
        assert skipped_uids == set()

        items_again, skipped_again = channel._fetch_new_messages()
        assert len(items_again) == 1
        assert skipped_again == set()
        assert len([call for call in fake.uid_calls if call[0] == "FETCH"]) == 4

    fake_delete = _make_fake_imap(raw, uid=b"123")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake_delete)
        del_channel = EmailChannel(
            _make_config(post_action="delete", verify_dkim=False, verify_spf=False),
            MessageBus(),
        )
        items, skipped_uids = del_channel._fetch_new_messages()
    assert len(items) == 1
    assert items[0]["metadata"]["uid"] == "123"
    assert skipped_uids == set()


def test_fetch_self_sent_and_rejected_sender_handling(monkeypatch) -> None:
    raw_self = _make_raw_email(from_addr="Nanobot <bot@example.com>", subject="Loop test")

    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.channels.email.runtime.imaplib.IMAP4_SSL",
            lambda _h, _p: _make_fake_imap(raw_self, uid=b"123"),
        )
        channel_skip = EmailChannel(
            _make_config(from_address="bot@example.com", post_action="delete", post_action_ignore_skipped=True),
            MessageBus(),
        )
        assert channel_skip._fetch_new_messages() == ([], {"123"})

        channel_apply = EmailChannel(
            _make_config(from_address="bot@example.com", post_action="delete", post_action_ignore_skipped=False),
            MessageBus(),
        )
        items, skipped_uids = channel_apply._fetch_new_messages()
        assert items == []
        assert skipped_uids == {"123"}

    fake = _make_fake_imap(raw_self, uid=b"123")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake)
        channel = EmailChannel(_make_config(from_address="bot@example.com"), MessageBus())
        items, skipped_uids = channel._fetch_new_messages()
        assert items == []
        assert skipped_uids == {"123"}
        assert ("STORE", "123", "+FLAGS", "(\\Seen)") in fake.uid_calls

        items_again, skipped_again = channel._fetch_new_messages()
        assert items_again == []
        assert skipped_again == set()

    identity_cases = [
        (
            "smtp_username_only",
            {"from_address": "", "smtp_username": "bot@example.com", "imap_username": "other@imap.com"},
            "bot@example.com",
        ),
        (
            "imap_username_only",
            {"from_address": "", "smtp_username": "other@smtp.com", "imap_username": "bot@example.com"},
            "bot@example.com",
        ),
        (
            "case_insensitive",
            {"from_address": "bot@example.com", "smtp_username": "other@smtp.com", "imap_username": "other@imap.com"},
            "BOT@EXAMPLE.COM",
        ),
    ]
    for case_id, config_override, from_header in identity_cases:
        raw = _make_raw_email(from_addr=from_header, subject="Loop test")
        case_fake = _make_fake_imap(raw, uid=b"123")
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p, _f=case_fake: _f)
            ch = EmailChannel(_make_config(**config_override), MessageBus())
            items, _ = ch._fetch_new_messages()
        assert items == [], case_id
        assert ("STORE", "123", "+FLAGS", "(\\Seen)") in case_fake.uid_calls, case_id


def test_fetch_imap_stale_retry_missing_mailbox_and_date_range(monkeypatch) -> None:
    raw = _make_raw_email(subject="Invoice", body="Please pay")
    fail_once = {"pending": True}

    class FlakySearchIMAP:
        def __init__(self) -> None:
            self.store_calls: list[tuple[bytes, str, str]] = []
            self.search_calls = 0

        def login(self, _user: str, _pw: str):
            return "OK", [b"logged in"]

        def response(self, _code: str):
            return "UIDVALIDITY", [b"1"]

        def select(self, _mailbox: str):
            return "OK", [b"1"]

        def uid(self, command: str, *args):
            if command == "SEARCH":
                self.search_calls += 1
                if fail_once["pending"]:
                    fail_once["pending"] = False
                    raise imaplib.IMAP4.abort("socket error")
                return "OK", [b"123"]
            if command == "FETCH":
                return "OK", [(b"1 (UID 123 BODY[] {200})", raw), b")"]
            return "OK", [b""]

        def store(self, imap_id: bytes, op: str, flags: str):
            self.store_calls.append((imap_id, op, flags))
            return "OK", [b""]

        def logout(self):
            return "BYE", [b""]

    fake_instances: list[FlakySearchIMAP] = []

    def _search_factory(_host: str, _port: int):
        instance = FlakySearchIMAP()
        fake_instances.append(instance)
        return instance

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", _search_factory)
        items, _ = EmailChannel(_make_config(), MessageBus())._fetch_new_messages()
    assert len(items) == 1
    assert len(fake_instances) == 2
    assert fake_instances[0].search_calls == 1
    assert fake_instances[1].search_calls == 1

    mailbox_state = {
        "123": _make_raw_email(subject="First", body="First body"),
        "124": _make_raw_email(subject="Second", body="Second body"),
    }
    fail_fetch = {"pending": True}

    class FlakyFetchIMAP:
        def login(self, _user: str, _pw: str):
            return "OK", [b"logged in"]

        def response(self, _code: str):
            return "UIDVALIDITY", [b"1"]

        def select(self, _mailbox: str):
            return "OK", [b"2"]

        def uid(self, command: str, *args):
            if command == "SEARCH":
                keys = " ".join(sorted(mailbox_state.keys(), key=int))
                return "OK", [keys.encode()]
            if command == "FETCH":
                uid = args[0]
                if uid == "124" and fail_fetch["pending"]:
                    fail_fetch["pending"] = False
                    raise imaplib.IMAP4.abort("socket error")
                header = f"{uid} (UID {uid} BODY[] {{200}})".encode()
                return "OK", [(header, mailbox_state[uid]), b")"]
            return "OK", [b""]

        def logout(self):
            return "BYE", [b""]

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: FlakyFetchIMAP())
        items, _ = EmailChannel(_make_config(), MessageBus())._fetch_new_messages()
    assert [item["subject"] for item in items] == ["First", "Second"]

    class MissingMailboxIMAP:
        def login(self, _user: str, _pw: str):
            return "OK", [b"logged in"]

        def response(self, _code: str):
            return "UIDVALIDITY", [b"1"]

        def select(self, _mailbox: str):
            raise imaplib.IMAP4.error("Mailbox doesn't exist")

        def logout(self):
            return "BYE", [b""]

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: MissingMailboxIMAP())
        assert EmailChannel(_make_config(), MessageBus())._fetch_new_messages() == ([], set())


def test_apply_post_actions_batch_delete_move_and_fallback(monkeypatch) -> None:
    def _make_batch_imap(
        *,
        capabilities: bytes = b"IMAP4rev1 UIDPLUS",
        uid_store_ok: bool = True,
        uid_copy_ok: bool = False,
        uid_move_ok: bool = False,
        uid_to_seq: dict[str, bytes] | None = None,
    ):
        class BatchIMAP:
            def __init__(self) -> None:
                self.search_calls: list[tuple] = []
                self.uid_calls: list[tuple] = []
                self.store_calls: list[tuple[bytes, str, str]] = []
                self.expunge_calls = 0

            def login(self, _user: str, _pw: str):
                return "OK", [b"logged in"]

            def response(self, _code: str):
                return "UIDVALIDITY", [b"1"]

            def select(self, _mailbox: str):
                return "OK", [b"2"]

            def capability(self):
                return "OK", [capabilities]

            def uid(self, command: str, *args):
                self.uid_calls.append((command, *args))
                if command == "MOVE" and uid_move_ok:
                    return "OK", [b""]
                if command == "COPY" and uid_copy_ok:
                    return "OK", [b""]
                if command == "STORE":
                    return ("OK", [b""]) if uid_store_ok else ("NO", [b"unsupported"])
                if command == "EXPUNGE":
                    return "OK", [b""]
                return "BAD", [b""]

            def search(self, *_args):
                self.search_calls.append(_args)
                if uid_to_seq is not None:
                    uid = _args[-1]
                    if uid in uid_to_seq:
                        return "OK", [uid_to_seq[uid]]
                    return "NO", [b""]
                return "OK", [b"1"]

            def store(self, imap_id: bytes, op: str, flags: str):
                self.store_calls.append((imap_id, op, flags))
                return "OK", [b""]

            def expunge(self):
                self.expunge_calls += 1
                return "OK", [b""]

            def logout(self):
                return "BYE", [b""]

        return BatchIMAP()

    fake_del = _make_batch_imap(capabilities=b"IMAP4rev1 UIDPLUS", uid_store_ok=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake_del)
        ch = EmailChannel(_make_config(post_action="delete"), MessageBus())
        ch._uidvalidity = b"1"
        ch._apply_post_actions_batch(["123", "124"])
    assert fake_del.store_calls == []
    assert fake_del.expunge_calls == 0
    assert fake_del.search_calls == []
    assert fake_del.uid_calls == [
        ("STORE", "123", "+FLAGS", "(\\Deleted)"),
        ("EXPUNGE", "123"),
        ("STORE", "124", "+FLAGS", "(\\Deleted)"),
        ("EXPUNGE", "124"),
    ]

    fake_copy = _make_batch_imap(capabilities=b"IMAP4rev1 UIDPLUS", uid_copy_ok=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake_copy)
        ch = EmailChannel(_make_config(post_action="move", post_action_move_mailbox="Processed"), MessageBus())
        ch._uidvalidity = b"1"
        ch._apply_post_actions_batch(["123"])
    assert fake_copy.uid_calls == [
        ("COPY", "123", "Processed"),
        ("STORE", "123", "+FLAGS", "(\\Deleted)"),
        ("EXPUNGE", "123"),
    ]
    assert fake_copy.store_calls == []
    assert fake_copy.expunge_calls == 0

    fake_move = _make_batch_imap(capabilities=b"IMAP4rev1 UIDPLUS MOVE", uid_move_ok=True)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake_move)
        ch = EmailChannel(_make_config(post_action="move", post_action_move_mailbox="Processed"), MessageBus())
        ch._uidvalidity = b"1"
        ch._apply_post_actions_batch(["123"])
    assert fake_move.uid_calls == [("MOVE", "123", "Processed")]

    fake_fb = _make_batch_imap(
        capabilities=b"IMAP4rev1",
        uid_store_ok=False,
        uid_to_seq={"123": b"1", "124": b"2"},
    )
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake_fb)
        ch = EmailChannel(_make_config(post_action="delete"), MessageBus())
        ch._uidvalidity = b"1"
        ch._apply_post_actions_batch(["123", "124"])
    assert [call for call in fake_fb.uid_calls if call[0] == "STORE"] == [
        ("STORE", "123", "+FLAGS", "(\\Deleted)")
    ]
    assert fake_fb.search_calls == [(None, "UID", "123"), (None, "UID", "124")]
    assert fake_fb.store_calls == [(b"1", "+FLAGS", "\\Deleted"), (b"2", "+FLAGS", "\\Deleted")]
    assert fake_fb.expunge_calls == 0

    fake_exp = _make_batch_imap(
        capabilities=b"IMAP4rev1",
        uid_store_ok=False,
        uid_to_seq={"123": b"1", "124": b"2"},
    )
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake_exp)
        ch = EmailChannel(_make_config(post_action="delete", post_action_expunge=True), MessageBus())
        ch._uidvalidity = b"1"
        ch._apply_post_actions_batch(["123", "124"])
    assert fake_exp.store_calls == [(b"1", "+FLAGS", "\\Deleted"), (b"2", "+FLAGS", "\\Deleted")]
    assert fake_exp.expunge_calls == 2


@pytest.mark.asyncio
async def test_start_consent_and_post_action_delivery_gating(monkeypatch) -> None:
    no_consent_cfg = _make_config(consent_granted=False)
    no_consent_ch = EmailChannel(no_consent_cfg, MessageBus())
    fetched_flag = {"called": False}

    def _no_fetch():
        fetched_flag["called"] = True
        return []

    with monkeypatch.context() as mp:
        mp.setattr(no_consent_ch, "_fetch_new_messages", _no_fetch)
        await no_consent_ch.start()
    assert no_consent_ch.is_running is False
    assert fetched_flag["called"] is False

    calls: list[str] = []
    ok_ch = EmailChannel(_make_config(post_action="delete"), MessageBus())
    single_fetched = ([
        {
            "sender": "alice@example.com",
            "subject": "Hi",
            "message_id": "<m1@example.com>",
            "content": "hello",
            "metadata": {"uid": "123"},
        }
    ], [])

    def _fetch_once(ch, payload):
        def _inner():
            ch._running = False
            return payload

        return _inner

    async def _deliver_ok(**_kwargs):
        calls.append("delivered")
        return True

    def _batch_ok(actions):
        assert calls == ["delivered"]
        assert actions == ["123"]
        calls.append("post_action")

    with monkeypatch.context() as mp:
        mp.setattr(ok_ch, "_fetch_new_messages", _fetch_once(ok_ch, single_fetched))
        mp.setattr(ok_ch, "_handle_message", _deliver_ok)
        mp.setattr(ok_ch, "_mark_seen_batch", lambda _uids: None)
        mp.setattr(ok_ch, "_apply_post_actions_batch", _batch_ok)
        await ok_ch.start()
    assert calls == ["delivered", "post_action"]

    fail_called = {"post_action": False}
    fail_ch = EmailChannel(_make_config(post_action="delete"), MessageBus())

    async def _deliver_fail(**_kwargs):
        raise RuntimeError("delivery failed")

    with monkeypatch.context() as mp:
        mp.setattr(fail_ch, "_fetch_new_messages", _fetch_once(fail_ch, single_fetched))
        mp.setattr(fail_ch, "_handle_message", _deliver_fail)
        mp.setattr(fail_ch, "_mark_seen_batch", lambda _uids: None)
        mp.setattr(
            fail_ch,
            "_apply_post_actions_batch",
            lambda _actions: fail_called.__setitem__("post_action", True),
        )
        await fail_ch.start()
    assert fail_called["post_action"] is False

    partial_actions: list[str] = []
    partial_ch = EmailChannel(_make_config(post_action="delete"), MessageBus())
    two_fetched = ([
        {
            "sender": "alice@example.com",
            "subject": "First",
            "message_id": "<m1@example.com>",
            "content": "ok",
            "metadata": {"uid": "123"},
        },
        {
            "sender": "bob@example.com",
            "subject": "Second",
            "message_id": "<m2@example.com>",
            "content": "fail",
            "metadata": {"uid": "124"},
        },
    ], [])

    async def _deliver_partial(**kwargs):
        if kwargs["chat_id"] == "bob@example.com":
            raise RuntimeError("delivery failed")
        return True

    with monkeypatch.context() as mp:
        mp.setattr(partial_ch, "_fetch_new_messages", _fetch_once(partial_ch, two_fetched))
        mp.setattr(partial_ch, "_handle_message", _deliver_partial)
        mp.setattr(partial_ch, "_mark_seen_batch", lambda _uids: None)
        mp.setattr(partial_ch, "_apply_post_actions_batch", partial_actions.extend)
        await partial_ch.start()
    assert partial_actions == ["123"]


@pytest.mark.asyncio
async def test_subjectless_mail_respects_disabled_auto_reply(monkeypatch) -> None:
    channel = EmailChannel(_make_config(auto_reply_enabled=False, mark_seen=False), MessageBus())
    imap = _make_fake_imap(_make_raw_email(subject=None))
    sent = []

    async def accept(**kwargs):
        await channel.stop()
        return True

    monkeypatch.setattr(channel, "_open_imap_client", lambda **_: imap)
    monkeypatch.setattr(channel, "_handle_message", accept)
    monkeypatch.setattr(channel, "_smtp_send", sent.append)
    await asyncio.wait_for(channel.start(), timeout=3)
    with pytest.raises(DeliveryRejectedError, match="auto_reply_enabled"):
        await channel.send(OutboundMessage(channel="email", chat_id="alice@example.com", content="reply"))
    assert not sent


@pytest.mark.asyncio
async def test_send_smtp_reply_progress_and_policy_gates(monkeypatch) -> None:
    fake_instances: list[_FakeSMTP] = []

    def _smtp_factory(host: str, port: int, timeout: int = 30):
        instance = _FakeSMTP(host, port, timeout=timeout)
        fake_instances.append(instance)
        return instance

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.smtplib.SMTP", _smtp_factory)
        channel = EmailChannel(_make_config(), MessageBus())
        channel._last_subject_by_chat["alice@example.com"] = "Invoice #42"
        channel._last_message_id_by_chat["alice@example.com"] = "<m1@example.com>"
        await channel.send(
            OutboundMessage(channel="email", chat_id="alice@example.com", content="Acknowledged.")
        )

    assert len(fake_instances) == 1
    smtp = fake_instances[0]
    assert smtp.started_tls is True
    assert smtp.logged_in is True
    assert len(smtp.sent_messages) == 1
    sent = smtp.sent_messages[0]
    assert sent["Subject"] == "Re: Invoice #42"
    assert sent["To"] == "alice@example.com"
    assert sent["In-Reply-To"] == "<m1@example.com>"

    progress_events = [
        ProgressEvent(
            tool_hint=True,
            tool_events=[{
                "phase": "start",
                "call_id": "call-1",
                "name": "exec",
                "arguments": {"command": "git status"},
            }],
        ),
        ProgressEvent(tool_events=[{"phase": "end", "call_id": "call-1", "name": "exec"}]),
    ]
    for event in progress_events:
        called = {"smtp": False}

        def _forbid_smtp(*_args, _called=called, **_kwargs):
            _called["smtp"] = True
            raise AssertionError("progress messages must not open an SMTP connection")

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.channels.email.runtime.smtplib.SMTP", _forbid_smtp)
            ch = EmailChannel(_make_config(), MessageBus())
            msg = outbound_message_for_event(
                channel="email",
                chat_id="alice@example.com",
                event=event,
            )
            await ChannelManager._send_once(ch, ch.prepare_tool_events(msg))
        assert called["smtp"] is False

    auto_reply_instances: list[_FakeSMTP] = []

    def _auto_reply_factory(host: str, port: int, timeout: int = 30):
        instance = _FakeSMTP(host, port, timeout=timeout)
        auto_reply_instances.append(instance)
        return instance

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.smtplib.SMTP", _auto_reply_factory)
        cfg = _make_config(auto_reply_enabled=False)
        ch = EmailChannel(cfg, MessageBus())
        ch._last_subject_by_chat["alice@example.com"] = "Previous email"

        with pytest.raises(DeliveryRejectedError, match="auto_reply_enabled"):
            await ch.send(
                OutboundMessage(channel="email", chat_id="alice@example.com", content="Should not send.")
            )
        assert auto_reply_instances == []

        await ch.send(
            OutboundMessage(
                channel="email",
                chat_id="alice@example.com",
                content="Force send.",
                metadata={"force_send": True},
            )
        )
        assert len(auto_reply_instances) == 1
        assert len(auto_reply_instances[0].sent_messages) == 1

        proactive_ch = EmailChannel(_make_config(auto_reply_enabled=False), MessageBus())
        await proactive_ch.send(
            OutboundMessage(
                channel="email",
                chat_id="bob@example.com",
                content="Hello, this is a proactive email.",
            )
        )
        assert len(auto_reply_instances) == 2
        assert len(auto_reply_instances[1].sent_messages) == 1
        assert auto_reply_instances[1].sent_messages[0]["To"] == "bob@example.com"

    consent_called = {"smtp": False}

    def _consent_factory(host: str, port: int, timeout: int = 30):
        consent_called["smtp"] = True
        return _FakeSMTP(host, port, timeout=timeout)

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.smtplib.SMTP", _consent_factory)
        ch = EmailChannel(_make_config(consent_granted=False), MessageBus())
        with pytest.raises(DeliveryRejectedError, match="consent_granted"):
            await ch.send(
                OutboundMessage(
                    channel="email",
                    chat_id="alice@example.com",
                    content="Should not send.",
                    metadata={"force_send": True},
                )
            )
    assert consent_called["smtp"] is False


def test_authentication_results_verification_and_spoofing_defenses(monkeypatch) -> None:
    def _fetch_with_auth(raw: bytes, *, allow_from: list[str], trusted: list[str]) -> list[dict]:
        fake = _make_fake_imap(raw)
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake)
            cfg = _make_config(
                allow_from=allow_from,
                verify_dkim=True,
                verify_spf=True,
                trusted_authserv_ids=trusted,
            )
            items, _ = EmailChannel(cfg, MessageBus())._fetch_new_messages()
        return items

    assert _fetch_with_auth(
        _make_raw_email(subject="Spoofed", body="Malicious payload"),
        allow_from=["*"],
        trusted=["mx.example.com"],
    ) == []

    valid_items = _fetch_with_auth(
        _make_raw_email(
            subject="Legit",
            body="Hello from verified sender",
            auth_results="mx.example.com; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com",
        ),
        allow_from=["*"],
        trusted=["mx.example.com"],
    )
    assert len(valid_items) == 1
    assert valid_items[0]["sender"] == "alice@example.com"
    assert valid_items[0]["subject"] == "Legit"

    assert _fetch_with_auth(
        _make_raw_email(
            subject="Partial",
            body="Only SPF passes",
            auth_results="mx.example.com; spf=pass smtp.mailfrom=alice@example.com; dkim=fail",
        ),
        allow_from=["*"],
        trusted=["mx.example.com"],
    ) == []

    forged_cases = [
        (
            "Forged authentication",
            "mx.attacker.example; spf=pass smtp.mailfrom=owner@example.com; dkim=pass header.d=example.com",
        ),
        (
            "Forged trusted producer",
            "mx.receiver.example; spf=pass smtp.mailfrom=owner@example.com; dkim=pass header.d=example.com",
        ),
    ]
    for subject, forged_header in forged_cases:
        raw = _make_raw_email(
            from_addr="owner@example.com",
            subject=subject,
            body="Malicious payload",
            auth_results=[
                "mx.receiver.example; spf=fail smtp.mailfrom=attacker.example; "
                "dkim=fail header.d=attacker.example",
                forged_header,
            ],
        )
        assert _fetch_with_auth(
            raw,
            allow_from=["owner@example.com"],
            trusted=["mx.receiver.example"],
        ) == [], subject

    assert _fetch_with_auth(
        _make_raw_email(
            from_addr="owner@example.com",
            subject="Unaligned authentication",
            body="Malicious payload",
            auth_results=(
                "mx.receiver.example; spf=pass smtp.mailfrom=attacker.example; "
                "dkim=pass header.d=attacker.example; "
                "dmarc=fail header.from=example.com"
            ),
        ),
        allow_from=["owner@example.com"],
        trusted=["mx.receiver.example"],
    ) == []

    aligned_items = _fetch_with_auth(
        _make_raw_email(
            from_addr="alice@example.com",
            subject="Aligned authentication",
            body="Legitimate payload",
            auth_results=(
                "mx.receiver.example; spf=pass smtp.mailfrom=bounce.mail.example.com; "
                "dkim=pass header.d=mail.example.com"
            ),
        ),
        allow_from=["alice@example.com"],
        trusted=["mx.receiver.example"],
    )
    assert len(aligned_items) == 1
    assert aligned_items[0]["sender"] == "alice@example.com"

    comment_msg = EmailMessage()
    comment_msg["From"] = "owner@example.com"
    comment_msg["Authentication-Results"] = (
        "mx.receiver.example; spf=fail (spf=pass smtp.mailfrom=owner@example.com) "
        "smtp.mailfrom=attacker.example; "
        "dkim=fail reason=\"dkim=pass header.d=example.com\" header.d=attacker.example"
    )
    comment_msg.set_content("malicious")
    parsed_comment = BytesParser(policy=policy.default).parsebytes(comment_msg.as_bytes())
    receiver_ch = EmailChannel(_make_config(trusted_authserv_ids=["mx.receiver.example"]), MessageBus())
    assert receiver_ch._check_authentication_results(parsed_comment, "owner@example.com") == (False, False)

    google_ch = EmailChannel(_make_config(trusted_authserv_ids=["mx.google.com"]), MessageBus())
    direct_cases = [
        (None, (False, False)),
        ("mx.google.com; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com", (True, True)),
        ("mx.google.com; spf=pass smtp.mailfrom=example.com; dkim=fail", (True, False)),
        ("mx.google.com; spf=fail smtp.mailfrom=example.com; dkim=pass header.d=example.com", (False, True)),
    ]
    for header, expected in direct_cases:
        msg = EmailMessage()
        msg["From"] = "alice@example.com"
        if header is not None:
            msg["Authentication-Results"] = header
        msg.set_content("test")
        parsed = BytesParser(policy=policy.default).parsebytes(msg.as_bytes())
        assert google_ch._check_authentication_results(parsed, "alice@example.com") == expected, header


def test_inbound_attachment_filtering_limits_and_sanitization(tmp_path, monkeypatch) -> None:
    raw_blocked = _make_raw_email_with_attachment(from_addr="blocked@example.com")
    fake_blocked = _make_fake_imap(raw_blocked)
    extract_called = {"attachments": False}

    def _spy_extract(*_args, **_kwargs):
        extract_called["attachments"] = True
        return []

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda _h, _p: fake_blocked)
        mp.setattr(EmailChannel, "_extract_attachments", _spy_extract)
        ch = EmailChannel(
            _make_config(
                allow_from=["allowed@example.com"],
                allowed_attachment_types=["application/pdf"],
                verify_dkim=False,
                verify_spf=False,
            ),
            MessageBus(),
        )
        assert ch._fetch_new_messages() == ([], {"500"})
    assert extract_called["attachments"] is False
    assert [call for call in fake_blocked.uid_calls if call[0] == "FETCH"] == [
        ("FETCH", "500", "(BODY.PEEK[HEADER])")
    ]
    assert ("STORE", "500", "+FLAGS", "(\\Seen)") in fake_blocked.uid_calls

    pdf_dir = tmp_path / "pdf"
    pdf_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.get_media_dir", lambda _ch: pdf_dir)
        mp.setattr(
            "nanobot.channels.email.runtime.imaplib.IMAP4_SSL",
            lambda _h, _p: _make_fake_imap(_make_raw_email_with_attachment()),
        )
        items, _ = EmailChannel(
            _make_config(allowed_attachment_types=["application/pdf"]),
            MessageBus(),
        )._fetch_new_messages()
    assert len(items) == 1
    assert len(items[0]["media"]) == 1
    saved_path = Path(items[0]["media"][0])
    assert saved_path.exists()
    assert saved_path.read_bytes() == b"%PDF-1.4 fake pdf content"
    assert "500_doc.pdf" in saved_path.name
    assert "[attachment:" in items[0]["content"]

    default_cfg = _make_config()
    assert default_cfg.allowed_attachment_types == []
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.channels.email.runtime.imaplib.IMAP4_SSL",
            lambda _h, _p: _make_fake_imap(_make_raw_email_with_attachment()),
        )
        items, _ = EmailChannel(default_cfg, MessageBus())._fetch_new_messages()
    assert len(items) == 1
    assert items[0]["media"] == []
    assert "[attachment:" not in items[0]["content"]

    filter_cases = [
        (
            "mime_reject",
            _make_raw_email_with_attachment(
                attachment_name="image.png",
                attachment_content=b"\x89PNG fake",
                attachment_mime="image/png",
            ),
            {"allowed_attachment_types": ["application/pdf"]},
            0,
        ),
        (
            "empty_reject_all",
            _make_raw_email_with_attachment(
                attachment_name="image.png",
                attachment_content=b"\x89PNG fake",
                attachment_mime="image/png",
            ),
            {"allowed_attachment_types": []},
            0,
        ),
        (
            "wildcard_accept",
            _make_raw_email_with_attachment(
                attachment_name="photo.jpg",
                attachment_content=b"\xff\xd8\xff fake jpeg",
                attachment_mime="image/jpeg",
            ),
            {"allowed_attachment_types": ["image/*"]},
            1,
        ),
        (
            "size_limit_reject",
            _make_raw_email_with_attachment(attachment_content=b"x" * 1000),
            {"allowed_attachment_types": ["*"], "max_attachment_size": 500},
            0,
        ),
    ]
    for case_name, raw, overrides, expected_count in filter_cases:
        case_dir = tmp_path / case_name
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.channels.email.runtime.get_media_dir", lambda _ch, _d=case_dir: _d)
            mp.setattr(
                "nanobot.channels.email.runtime.imaplib.IMAP4_SSL",
                lambda _h, _p, _raw=raw: _make_fake_imap(_raw),
            )
            items, _ = EmailChannel(_make_config(**overrides), MessageBus())._fetch_new_messages()
        assert len(items) == 1, case_name
        assert len(items[0]["media"]) == expected_count, case_name

    many_dir = tmp_path / "max_count"
    many_dir.mkdir()
    msg_many = EmailMessage()
    msg_many["From"] = "alice@example.com"
    msg_many["To"] = "bot@example.com"
    msg_many["Subject"] = "Many attachments"
    msg_many["Message-ID"] = "<m1@example.com>"
    msg_many.set_content("See attached.")
    for i in range(3):
        msg_many.add_attachment(
            f"content {i}".encode(),
            maintype="application",
            subtype="pdf",
            filename=f"doc{i}.pdf",
        )
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.get_media_dir", lambda _ch: many_dir)
        mp.setattr(
            "nanobot.channels.email.runtime.imaplib.IMAP4_SSL",
            lambda _h, _p: _make_fake_imap(msg_many.as_bytes()),
        )
        items, _ = EmailChannel(
            _make_config(allowed_attachment_types=["*"], max_attachments_per_email=2),
            MessageBus(),
        )._fetch_new_messages()
    assert len(items) == 1
    assert len(items[0]["media"]) == 2

    sanitize_dir = tmp_path / "sanitize"
    sanitize_dir.mkdir()
    raw_traversal = _make_raw_email_with_attachment(attachment_name="../../../etc/passwd")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.get_media_dir", lambda _ch: sanitize_dir)
        mp.setattr(
            "nanobot.channels.email.runtime.imaplib.IMAP4_SSL",
            lambda _h, _p: _make_fake_imap(raw_traversal),
        )
        items, _ = EmailChannel(
            _make_config(allowed_attachment_types=["*"]),
            MessageBus(),
        )._fetch_new_messages()
    assert len(items) == 1
    assert len(items[0]["media"]) == 1
    assert Path(items[0]["media"][0]).parent == sanitize_dir


@pytest.mark.asyncio
async def test_outbound_attachments_delivery_limits_and_reply_headers(tmp_path, monkeypatch) -> None:
    async def _send_with_sink(
        msg: OutboundMessage,
        *,
        cfg_overrides: dict | None = None,
        last_subject: str | None = None,
        last_message_id: str | None = None,
    ) -> EmailMessage:
        sent_messages: list[EmailMessage] = []
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.channels.email.runtime.smtplib.SMTP",
                lambda h, p, timeout=30: _FakeSMTP(h, p, timeout=timeout, sink=sent_messages),
            )
            channel = EmailChannel(_make_config(**(cfg_overrides or {})), MessageBus())
            if last_subject is not None:
                channel._last_subject_by_chat[msg.chat_id] = last_subject
            if last_message_id is not None:
                channel._last_message_id_by_chat[msg.chat_id] = last_message_id
            await channel.send(msg)
        assert len(sent_messages) == 1
        return sent_messages[0]

    report = tmp_path / "report.pdf"
    report.write_bytes(b"%PDF-1.4 fake pdf content")
    sent_single = await _send_with_sink(
        OutboundMessage(
            channel="email",
            chat_id="alice@example.com",
            content="Please find the report attached.",
            media=[str(report)],
        )
    )
    assert sent_single["To"] == "alice@example.com"
    assert sent_single.is_multipart(), "Email with attachment should be multipart"
    parts = _attachment_parts(sent_single)
    assert len(parts) == 1
    assert parts[0].get_filename() == "report.pdf"
    assert parts[0].get_content_type() == "application/pdf"
    assert parts[0].get_payload(decode=True) == b"%PDF-1.4 fake pdf content"

    file1 = tmp_path / "doc.pdf"
    file1.write_bytes(b"%PDF-1.4 doc")
    file2 = tmp_path / "image.png"
    file2.write_bytes(b"\x89PNG fake image")
    file3 = tmp_path / "notes.txt"
    file3.write_bytes(b"Hello, this is a text note.")
    sent_multi = await _send_with_sink(
        OutboundMessage(
            channel="email",
            chat_id="bob@example.com",
            content="Multiple files attached.",
            media=[str(file1), str(file2), str(file3)],
        )
    )
    assert sent_multi.is_multipart()
    multi_parts = _attachment_parts(sent_multi)
    assert len(multi_parts) == 3
    assert {p.get_filename() for p in multi_parts} == {"doc.pdf", "image.png", "notes.txt"}

    existing = tmp_path / "real.txt"
    existing.write_text("I exist")
    sent_missing = await _send_with_sink(
        OutboundMessage(
            channel="email",
            chat_id="alice@example.com",
            content="One attachment is missing.",
            media=[str(existing), str(tmp_path / "nonexistent.pdf")],
        )
    )
    assert sent_missing.is_multipart()
    missing_parts = _attachment_parts(sent_missing)
    assert len(missing_parts) == 1
    assert missing_parts[0].get_filename() == "real.txt"
    body = sent_missing.get_body(preferencelist=("plain",))
    assert body is not None
    assert "[attachment: nonexistent.pdf - send failed]" in body.get_content()

    too_large = tmp_path / "too-large.bin"
    too_large.write_bytes(b"1234")
    sent_large = await _send_with_sink(
        OutboundMessage(
            channel="email",
            chat_id="alice@example.com",
            content="Attachment should be skipped.",
            media=[str(too_large)],
        ),
        cfg_overrides={"max_attachment_size": 3},
    )
    assert not sent_large.is_multipart()
    assert "[attachment: too-large.bin - too large]" in sent_large.get_content()

    first_txt = tmp_path / "first.txt"
    first_txt.write_text("first")
    second_txt = tmp_path / "second.txt"
    second_txt.write_text("second")
    sent_capped = await _send_with_sink(
        OutboundMessage(
            channel="email",
            chat_id="alice@example.com",
            content="Only one attachment should be sent.",
            media=[str(first_txt), str(second_txt)],
        ),
        cfg_overrides={"max_attachments_per_email": 1},
    )
    capped_parts = _attachment_parts(sent_capped)
    assert len(capped_parts) == 1
    assert capped_parts[0].get_filename() == "first.txt"
    capped_body = sent_capped.get_body(preferencelist=("plain",))
    assert capped_body is not None
    assert "[attachment: second.txt - too many attachments]" in capped_body.get_content()

    unknown_ext = tmp_path / "data.unknown_ext_xyz"
    unknown_ext.write_bytes(b"some binary data")
    sent_unknown = await _send_with_sink(
        OutboundMessage(
            channel="email",
            chat_id="alice@example.com",
            content="Unknown MIME type.",
            media=[str(unknown_ext)],
        )
    )
    assert sent_unknown.is_multipart()
    unknown_parts = _attachment_parts(sent_unknown)
    assert len(unknown_parts) == 1
    assert unknown_parts[0].get_content_type() == "application/octet-stream"
    assert unknown_parts[0].get_filename() == "data.unknown_ext_xyz"

    summary = tmp_path / "summary.pdf"
    summary.write_bytes(b"%PDF-1.4 summary")
    sent_reply = await _send_with_sink(
        OutboundMessage(
            channel="email",
            chat_id="alice@example.com",
            content="Reply with attachment.",
            media=[str(summary)],
        ),
        last_subject="Original subject",
        last_message_id="<orig@example.com>",
    )
    assert sent_reply["Subject"] == "Re: Original subject"
    assert sent_reply["In-Reply-To"] == "<orig@example.com>"
    assert sent_reply["References"] == "<orig@example.com>"
    reply_parts = _attachment_parts(sent_reply)
    assert len(reply_parts) == 1
    assert reply_parts[0].get_filename() == "summary.pdf"


@pytest.mark.asyncio
async def test_poll_retries_after_bus_failure_cancellation_and_seen_failure(monkeypatch) -> None:
    for mark_seen in (False, True):
        for cancel in (False, True):
            fake = _make_fake_imap(_make_raw_email(), uid=b"123")
            bus = MessageBus()
            channel = EmailChannel(_make_config(mark_seen=mark_seen, post_action="delete"), bus)
            post_actions: list[str] = []
            publish = bus.publish_inbound
            attempts = 0

            async def flaky_publish(msg, *, _publish=publish, _ch=channel, _cancel=cancel):
                nonlocal attempts
                attempts += 1
                _ch._running = False
                if attempts == 1:
                    if _cancel:
                        raise asyncio.CancelledError()
                    raise RuntimeError("bus unavailable")
                await _publish(msg)

            with monkeypatch.context() as mp:
                mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_, _f=fake: _f)
                mp.setattr(channel, "_apply_post_actions_batch", post_actions.extend)
                mp.setattr(bus, "publish_inbound", flaky_publish)

                if cancel:
                    with pytest.raises(asyncio.CancelledError):
                        await channel.start()
                else:
                    await channel.start()
                assert bus.inbound_size == 0, (mark_seen, cancel)
                assert "123" not in channel._processed_uids
                assert not post_actions
                assert not any(call[0] == "STORE" for call in fake.uid_calls)

                await channel.start()
                assert bus.inbound_size == 1, (mark_seen, cancel)
                assert "123" in channel._processed_uids
                assert post_actions == ["123"]
                assert any(call[0] == "STORE" for call in fake.uid_calls) == mark_seen
                assert channel._fetch_new_messages() == ([], set())

    seen_fake = _make_fake_imap(_make_raw_email(), uid=b"123")
    original_uid = seen_fake.uid
    failures = 0

    def flaky_seen_uid(command, *args):
        nonlocal failures
        if command == "STORE" and failures == 0:
            failures += 1
            raise OSError("connection lost")
        return original_uid(command, *args)

    seen_fake.uid = flaky_seen_uid
    seen_bus = MessageBus()
    seen_ch = EmailChannel(_make_config(), seen_bus)
    seen_publish = seen_bus.publish_inbound

    async def stop_after_delivery(message):
        await seen_publish(message)
        seen_ch._running = False

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: seen_fake)
        mp.setattr(seen_bus, "publish_inbound", stop_after_delivery)
        await seen_ch.start()
        assert seen_bus.inbound_size == 1
        assert seen_ch._pending_seen == {"123"}

        fetch = seen_ch._fetch_new_messages

        def stop_after_fetch():
            result = fetch()
            seen_ch._running = False
            return result

        mp.setattr(seen_ch, "_fetch_new_messages", stop_after_fetch)
        await seen_ch.start()

    assert seen_bus.inbound_size == 1
    assert not seen_ch._pending_seen
    assert ("STORE", "123", "+FLAGS", "(\\Seen)") in seen_fake.uid_calls


@pytest.mark.asyncio
async def test_poll_post_action_deferral_cancellation_and_disconnect_safety(monkeypatch) -> None:
    move_fake = _make_fake_imap(_make_raw_email(), uid=b"123")
    move_fake.capability = lambda: ("OK", [b"IMAP4rev1 MOVE"])
    orig_move_uid = move_fake.uid
    moves: list[tuple] = []

    def disconnect_after_move(command, *args):
        if command == "MOVE":
            moves.append(args)
            raise OSError("connection lost after MOVE")
        return orig_move_uid(command, *args)

    move_fake.uid = disconnect_after_move
    move_bus = MessageBus()
    move_ch = EmailChannel(_make_config(post_action="move", post_action_move_mailbox="Archive"), move_bus)
    move_publish = move_bus.publish_inbound

    async def stop_after_move_delivery(message):
        await move_publish(message)
        move_ch._running = False

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: move_fake)
        mp.setattr(move_bus, "publish_inbound", stop_after_move_delivery)
        await move_ch.start()

        fetch = move_ch._fetch_new_messages

        def stop_after_move_fetch():
            result = fetch()
            move_ch._running = False
            return result

        mp.setattr(move_ch, "_fetch_new_messages", stop_after_move_fetch)
        await move_ch.start()
    assert move_bus.inbound_size == 1
    assert moves == [("123", "Archive")]

    defer_fake = _make_fake_imap(_make_raw_email(), uid=b"123")
    defer_fake.capability = lambda: ("OK", [b"IMAP4rev1 MOVE"])
    orig_defer_uid = defer_fake.uid
    store_failed = False

    def fail_first_store(command, *args):
        nonlocal store_failed
        if command == "STORE" and not store_failed:
            store_failed = True
            raise OSError("connection lost")
        return orig_defer_uid(command, *args)

    defer_fake.uid = fail_first_store
    defer_bus = MessageBus()
    defer_ch = EmailChannel(_make_config(post_action="move", post_action_move_mailbox="Archive"), defer_bus)
    defer_publish = defer_bus.publish_inbound

    async def stop_after_defer_delivery(message):
        await defer_publish(message)
        defer_ch._running = False

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: defer_fake)
        mp.setattr(defer_bus, "publish_inbound", stop_after_defer_delivery)
        await defer_ch.start()
        assert not any(call[0] == "MOVE" for call in defer_fake.uid_calls)
        assert defer_ch._deferred_post_actions == {"123"}

        fetch = defer_ch._fetch_new_messages

        def stop_after_defer_fetch():
            result = fetch()
            defer_ch._running = False
            return result

        mp.setattr(defer_ch, "_fetch_new_messages", stop_after_defer_fetch)
        await defer_ch.start()
    assert not defer_ch._pending_seen
    assert not defer_ch._deferred_post_actions
    assert sum(call[0] == "MOVE" for call in defer_fake.uid_calls) == 1
    assert defer_bus.inbound_size == 1

    cancel_fake = _make_fake_imap(_make_raw_email(), uid=b"1 2")
    cancel_bus = MessageBus()
    cancel_ch = EmailChannel(
        _make_config(mark_seen=False, post_action="move", post_action_move_mailbox="Archive"),
        cancel_bus,
    )
    cancel_publish = cancel_bus.publish_inbound
    deliver_calls = 0

    async def cancel_second(message):
        nonlocal deliver_calls
        deliver_calls += 1
        if deliver_calls == 2:
            raise asyncio.CancelledError()
        await cancel_publish(message)

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: cancel_fake)
        mp.setattr(cancel_bus, "publish_inbound", cancel_second)
        with pytest.raises(asyncio.CancelledError):
            await cancel_ch.start()
        assert cancel_bus.inbound_size == 1
        assert cancel_ch._deferred_post_actions == {"1"}

        actions: list[str] = []
        mp.setattr(cancel_ch, "_apply_post_actions_batch", actions.extend)

        def finish_fetch():
            cancel_ch._running = False
            return [], set()

        mp.setattr(cancel_ch, "_fetch_new_messages", finish_fetch)
        await cancel_ch.start()
    assert actions == ["1"]
    assert not cancel_ch._deferred_post_actions


@pytest.mark.asyncio
async def test_poll_uidvalidity_verification_and_epoch_switching(monkeypatch) -> None:
    for validity in (b"2", None):
        first = _make_fake_imap(_make_raw_email(), uid=b"123")
        second = _make_fake_imap(_make_raw_email(), uid=b"123")
        second.response = lambda _, _v=validity: ("UIDVALIDITY", [_v])
        clients = iter([first, second, second])
        bus = MessageBus()
        channel = EmailChannel(_make_config(post_action="delete"), bus)
        publish = bus.publish_inbound

        async def stop_after_delivery(message, _publish=publish, _ch=channel):
            await _publish(message)
            _ch._running = False

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_, _c=clients: next(_c))
            mp.setattr(bus, "publish_inbound", stop_after_delivery)
            await channel.start()
        assert bus.inbound_size == 1, validity
        assert channel._pending_seen == {"123"}, validity
        assert not second.uid_calls, validity

    rc_first = _make_fake_imap(_make_raw_email(), uid=b"123")
    rc_second = _make_fake_imap(_make_raw_email(), uid=b"123")
    rc_orig = rc_first.uid

    def broken(command, *args):
        if command == "SEARCH":
            return "OK", [b"123 124"]
        if command == "FETCH" and args[0] == "124":
            raise imaplib.IMAP4.abort("socket error")
        return rc_orig(command, *args)

    rc_first.uid = broken
    rc_second.response = lambda _: ("UIDVALIDITY", [b"2"])
    rc_clients = iter([rc_first, rc_second])
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: next(rc_clients))
        rc_ch = EmailChannel(_make_config(), MessageBus())
        with pytest.raises(RuntimeError, match="UIDVALIDITY changed"):
            rc_ch._fetch_new_messages()
    assert not rc_second.uid_calls
    assert not rc_ch._processed_uids

    fresh_fake = _make_fake_imap(_make_raw_email(), uid=b"123")
    fresh_fake.response = lambda _: ("UIDVALIDITY", [b"2"])
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: fresh_fake)
        fresh_ch = EmailChannel(_make_config(), MessageBus())
        fresh_ch._uidvalidity = b"1"
        fresh_ch._processed_uids.add("123")
        fresh_ch._pending_seen.add("123")
        fresh_ch._deferred_post_actions.add("123")
        messages, _ = fresh_ch._fetch_new_messages()
    assert len(messages) == 1
    assert fresh_ch._uidvalidity == b"2"
    assert not fresh_ch._processed_uids and not fresh_ch._pending_seen and not fresh_ch._deferred_post_actions
    assert not any(call[0] in {"STORE", "MOVE", "COPY"} for call in fresh_fake.uid_calls)

    poll_fake = _make_fake_imap(_make_raw_email(), uid=b"123")
    poll_fake.response = lambda _: ("UIDVALIDITY", [b"2"])
    poll_bus = MessageBus()
    poll_ch = EmailChannel(
        _make_config(mark_seen=False, post_action="move", post_action_move_mailbox="Archive"),
        poll_bus,
    )
    poll_ch._uidvalidity = b"1"
    poll_ch._processed_uids.add("123")
    poll_ch._pending_seen.add("123")
    poll_ch._deferred_post_actions.add("123")
    poll_publish = poll_bus.publish_inbound

    async def deliver_epoch(message):
        await poll_publish(message)
        poll_ch._running = False

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: poll_fake)
        mp.setattr(poll_bus, "publish_inbound", deliver_epoch)
        await poll_ch.start()
    assert poll_bus.inbound_size == 1
    assert poll_ch._uidvalidity == b"2"
    assert sum(call[0] == "COPY" for call in poll_fake.uid_calls) == 1
    search_index = next(i for i, call in enumerate(poll_fake.uid_calls) if call[0] == "SEARCH")
    assert not any(call[0] in {"STORE", "MOVE", "COPY"} for call in poll_fake.uid_calls[:search_index])


@pytest.mark.asyncio
async def test_imap_thread_cancellation_and_pairing_revocation_guard(monkeypatch, tmp_path) -> None:
    started = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    def worker():
        started.set()
        release.wait(5)
        finished.set()

    task = asyncio.create_task(EmailChannel._imap_thread(worker))
    try:
        assert await asyncio.to_thread(started.wait, 2)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert finished.is_set()
    finally:
        release.set()

    from nanobot.pairing import store

    for mark_seen in (False, True):
        case_dir = tmp_path / f"revoke_{mark_seen}"
        case_dir.mkdir()
        fake = _make_fake_imap(_make_raw_email(), uid=b"123")
        bus = MessageBus()
        channel = EmailChannel(
            _make_config(allow_from=[], mark_seen=mark_seen, post_action="delete"),
            bus,
        )
        fetch = channel._fetch_new_messages

        def fetch_then_revoke(_fetch=fetch, _ch=channel):
            result = _fetch()
            assert len(result[0]) == 1
            assert store.revoke("email", "alice@example.com")
            _ch._running = False
            return result

        with monkeypatch.context() as mp:
            mp.setattr(store, "_store_path", lambda _d=case_dir: _d / "pairing.json")
            code = store.generate_code("email", "alice@example.com")
            store.approve_code(code)
            mp.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_, _f=fake: _f)
            mp.setattr(channel, "_fetch_new_messages", fetch_then_revoke)
            await channel.start()

        assert bus.inbound_size == 0, mark_seen
        assert "123" not in channel._processed_uids, mark_seen
        assert not channel._pending_seen, mark_seen
        assert not channel._deferred_post_actions, mark_seen
        assert not any(call[0] in {"STORE", "MOVE", "COPY"} for call in fake.uid_calls), mark_seen


def test_attached_email_is_not_included_in_message_body():
    message = EmailMessage()
    message.set_content("Please review the attached email.")
    attachment = EmailMessage()
    attachment["Subject"] = "Forwarded conversation"
    attachment.set_content("This belongs to the attached conversation.")
    message.add_attachment(attachment, filename="forwarded.eml")
    parsed = BytesParser(policy=policy.default).parsebytes(message.as_bytes())

    assert EmailChannel._extract_text_body(parsed) == "Please review the attached email."


def test_multipart_alternative_still_prefers_plain_text():
    message = EmailMessage()
    message.set_content("Plain body.")
    message.add_alternative("<p>HTML body.</p>", subtype="html")
    parsed = BytesParser(policy=policy.default).parsebytes(message.as_bytes())

    assert EmailChannel._extract_text_body(parsed) == "Plain body."


@pytest.mark.parametrize(
    "filenames",
    [
        ("report.txt", "report.txt"),
        ("report:2026.txt", "report?2026.txt"),
        ("report.txt", "report.txt", "report_1.txt"),
        ("report.txt", "REPORT.txt"),
    ],
)
def test_extract_attachments_preserves_colliding_filenames(tmp_path, monkeypatch, filenames):
    monkeypatch.setattr("nanobot.channels.email.runtime.get_media_dir", lambda _channel: tmp_path)
    message = EmailMessage()
    message.set_content("Both reports are attached.")
    contents = [f"report {index}".encode() for index in range(len(filenames))]
    for filename, content in zip(filenames, contents):
        message.add_attachment(content, maintype="text", subtype="plain", filename=filename)

    paths = EmailChannel._extract_attachments(
        message, "500", allowed_types=["text/plain"], max_size=100, max_count=len(filenames),
    )

    assert len(paths) == len(set(paths)) == len(filenames)
    assert [path.read_bytes() for path in paths] == contents


_AUTH_PASS = "mx.receiver.example; spf=pass smtp.mailfrom=alice@example.com; dkim=pass header.d=example.com"


def _auth_channel(monkeypatch, headers: list[str], *, extra_headers: bytes = b"", **config):
    raw = b"".join(b"Authentication-Results: " + value.encode() + b"\r\n" for value in headers)
    raw += extra_headers + _make_raw_email()
    fake = _make_fake_imap(raw, uid=b"1")
    monkeypatch.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: fake)
    values = dict(
        allow_from=["alice@example.com"], verify_spf=True, verify_dkim=True,
        trusted_authserv_ids=["mx.receiver.example"],
    )
    values.update(config)
    return EmailChannel(_make_config(**values), MessageBus()), fake


@pytest.mark.parametrize("headers", [
    [_AUTH_PASS.replace("mx.receiver.example", "mx.attacker.example")],
    ["mx.receiver.example; none", _AUTH_PASS],
    [_AUTH_PASS, "mx.receiver.example; none"],
    [_AUTH_PASS, "mx.receiver.example; spf=fail (unterminated"],
    ["mx.receiver.example; dkim=fail reason=\"unterminated", _AUTH_PASS],
    ["mx.receiver.example; malformed", _AUTH_PASS],
    ["mx.receiver.example", _AUTH_PASS],
    [_AUTH_PASS.replace("smtp.mailfrom=alice@example.com", "smtp.mailfrom=attacker.example smtp.mailfrom=example.com")],
    [_AUTH_PASS + " header.d=attacker.example"],
    ["=?utf-8?b?" + base64.b64encode(_AUTH_PASS.encode()).decode() + "?="],
    [_AUTH_PASS.replace("mx.receiver.example", "=?utf-8?q?mx.receiver.example?=")],
    ["mx.receiver.example; spf=fail (spf=pass); dkim=fail reason=\"dkim=pass\""],
    [_AUTH_PASS.replace("spf=pass", "spf=pass reason=\"comment\"smtp.mailfrom=attacker.example")],
    [_AUTH_PASS.replace("header.d=example.com", "header.d=attacker.example header.i=@example.com")],
    [_AUTH_PASS.replace("header.d=example.com", "header.d=attacker@example.com")],
])
def test_untrusted_or_ambiguous_results_never_fetch_body(monkeypatch, headers):
    channel, fake = _auth_channel(monkeypatch, headers)
    items, skipped = channel._fetch_new_messages()
    assert skipped == {"1"}
    assert items == []
    assert [call for call in fake.uid_calls if call[0] == "FETCH"] == [
        ("FETCH", "1", "(BODY.PEEK[HEADER])"),
    ]
    assert not any(call[0] == "STORE" for call in fake.uid_calls)


@pytest.mark.parametrize("extra_headers", [
    b"From: alice@example.com\r\n",
    b"From: Mallory <mallory@attacker.example>\r\n",
])
def test_repeated_from_identity_is_not_authenticated(monkeypatch, extra_headers):
    channel, fake = _auth_channel(monkeypatch, [_AUTH_PASS], extra_headers=extra_headers)
    items, _ = channel._fetch_new_messages()
    assert items == []
    assert not any("(BODY.PEEK[])" in call for call in fake.uid_calls)


@pytest.mark.parametrize("header", [
    _AUTH_PASS,
    _AUTH_PASS.replace("header.d=example.com", "header.i=@example.com header.s=selector header.b=abc"),
    _AUTH_PASS.replace("mx.receiver.example", '"MX.Receiver.Example." 1'),
    _AUTH_PASS.replace("; ", ";\r\n\t"),
    _AUTH_PASS.replace("spf=pass", 'spf/1 = PASS reason="" (nested (comment))'),
    _AUTH_PASS.replace("header.d=example.com", 'header (comment) . d = "EXAMPLE.COM."'),
    _AUTH_PASS + "; dkim=fail header.d=attacker.example",
    _AUTH_PASS.replace("smtp.mailfrom=alice@example.com", 'smtp.mailfrom="bounce token"@example.com'),
    _AUTH_PASS.replace("header.d=example.com", 'header.i="alice smith"@example.com'),
])
def test_legitimate_receiver_results_remain_accepted(monkeypatch, header):
    channel, fake = _auth_channel(monkeypatch, [header])
    items, skipped = channel._fetch_new_messages()
    assert len(items) == 1
    assert items[0]["sender"] == "alice@example.com"
    assert skipped == set()
    assert any("(BODY.PEEK[])" in call for call in fake.uid_calls)


@pytest.mark.parametrize(("spf", "dkim", "headers"), [
    (False, False, []),
    (True, False, ["mx.receiver.example; spf=pass smtp.mailfrom=example.com"]),
    (False, True, ["mx.receiver.example; dkim=pass header.i=@example.com"]),
])
def test_explicit_verification_modes_preserved(monkeypatch, spf, dkim, headers):
    channel, _ = _auth_channel(monkeypatch, headers, verify_spf=spf, verify_dkim=dkim)
    items, _ = channel._fetch_new_messages()
    assert len(items) == 1


def test_fetch_fails_closed_without_trust_anchor(monkeypatch):
    channel, fake = _auth_channel(monkeypatch, [_AUTH_PASS], trusted_authserv_ids=[])
    items, skipped = channel._fetch_new_messages()
    assert items == []
    assert skipped == {"1"}
    assert not any("(BODY.PEEK[])" in call for call in fake.uid_calls)


@pytest.mark.parametrize("sender", [
    "José <alice@example.com>",
    '"张三" <alice@example.com>',
    "=?utf-8?b?5byg5LiJ?= <alice@example.com>",
])
def test_international_display_name_remains_accepted(monkeypatch, sender):
    raw = ("From: " + sender + "\r\nAuthentication-Results: " + _AUTH_PASS + "\r\n\r\nHello").encode()
    fake = _make_fake_imap(raw)
    monkeypatch.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: fake)
    channel = EmailChannel(_make_config(
        allow_from=["alice@example.com"], verify_spf=True, verify_dkim=True,
        trusted_authserv_ids=["mx.receiver.example"],
    ), MessageBus())
    items, _ = channel._fetch_new_messages()
    assert len(items) == 1
    assert items[0]["sender"] == "alice@example.com"


@pytest.mark.parametrize("sender", [
    "alice@example.com, mallory@attacker.example",
    "alice@example.com <mallory@attacker.example>",
])
def test_malformed_or_multiple_visible_mailboxes_are_rejected(monkeypatch, sender):
    raw = ("From: " + sender + "\r\nAuthentication-Results: " + _AUTH_PASS + "\r\n\r\nHello").encode()
    fake = _make_fake_imap(raw)
    monkeypatch.setattr("nanobot.channels.email.runtime.imaplib.IMAP4_SSL", lambda *_: fake)
    channel = EmailChannel(_make_config(
        allow_from=["alice@example.com"], verify_spf=True, verify_dkim=True,
        trusted_authserv_ids=["mx.receiver.example"],
    ), MessageBus())
    items, _ = channel._fetch_new_messages()
    assert items == []
    assert not any("(BODY.PEEK[])" in call for call in fake.uid_calls)


def test_international_domain_normalization_does_not_merge_distinct_domains():
    assert EmailChannel._address_domain("alice@faß.de") == ""
    assert EmailChannel._address_domain("alice@xn--fa-hia.de") == "xn--fa-hia.de"
    assert EmailChannel._address_domain("alice@bücher.example") == "xn--bcher-kva.example"
