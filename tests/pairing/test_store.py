import json
from contextlib import contextmanager

import pytest

from nanobot.pairing import __all__ as pairing_all
from nanobot.pairing import store


@pytest.fixture(autouse=True)
def _tmp_store(tmp_path, monkeypatch):
    path = tmp_path / "pairing.json"
    monkeypatch.setattr(store, "_store_path", lambda: path)


@contextmanager
def _fresh_store(tmp_path, monkeypatch, name: str):
    path = tmp_path / f"{name}.json"
    with monkeypatch.context() as mp:
        mp.setattr(store, "_store_path", lambda: path)
        yield path


def _fail_reads_of(monkeypatch, path):
    """Make reads of *path* raise like a transiently locked/busy file."""
    import builtins
    from pathlib import Path

    real_open = builtins.open

    def flaky_open(file, mode="r", *args, **kwargs):
        try:
            same = Path(file) == path
        except TypeError:
            same = False
        if same and "r" in mode and "+" not in mode:
            raise PermissionError(13, "temporarily locked", str(path))
        return real_open(file, mode, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", flaky_open)


def test_exports_and_format_pairing_reply():
    import nanobot.pairing as pkg

    for name in pairing_all:
        assert hasattr(pkg, name), f"{name} is in __all__ but not exported"

    reply = store.format_pairing_reply("ABCD-EFGH")
    assert "nanobot WebUI" in reply
    assert "ABCD-EFGH" in reply
    assert "/pairing approve ABCD-EFGH" in reply
    assert "private nanobot" in reply
    assert "approved users" not in reply


class TestGenerateCode:
    def test_code_generation_scoping_and_ttl(self, tmp_path, monkeypatch) -> None:
        # Format
        with _fresh_store(tmp_path, monkeypatch, "format"):
            code = store.generate_code("telegram", "123")
            assert len(code) == 9
            assert code[4] == "-"
            assert code.replace("-", "").isalnum()
            assert code.replace("-", "").isupper()

        # Uniqueness
        with _fresh_store(tmp_path, monkeypatch, "unique"):
            codes = {store.generate_code("telegram", str(i)) for i in range(20)}
            assert len(codes) == 20

        # Reuses active code for same sender and scopes by channel
        with _fresh_store(tmp_path, monkeypatch, "reuse"):
            first = store.generate_code("telegram", "123")
            assert store.generate_code("telegram", "123") == first
            assert len(store.list_pending()) == 1
            discord = store.generate_code("discord", "123")
            assert first != discord
            assert len(store.list_pending()) == 2

        # TTL expiration
        with _fresh_store(tmp_path, monkeypatch, "ttl"), monkeypatch.context() as mp:
            clock = {"now": 1_000.0}
            mp.setattr(store.time, "time", lambda: clock["now"])
            code = store.generate_code("telegram", "123", ttl=1)
            assert store.approve_code(code) == ("telegram", "123")
            code2 = store.generate_code("telegram", "456", ttl=0)
            clock["now"] += 0.1
            assert store.approve_code(code2) is None


class TestDelivery:
    def test_delivery_status_transitions_and_failure_safety(self, tmp_path, monkeypatch) -> None:
        # Failed reply retries without replacing code or approving
        with _fresh_store(tmp_path, monkeypatch, "retry"):
            code = store.generate_code("feishu", "alice")
            assert "delivery_status" not in store.list_pending()[0]
            store.record_delivery(code, "sending")
            assert store.list_pending()[0]["delivery_status"] == "sending"
            store.record_delivery(code, "failed")
            assert store.list_pending()[0]["delivery_status"] == "failed"
            assert store.generate_code("feishu", "alice") == code
            store.record_delivery(code, "sent")
            store.record_delivery(code, "failed")
            assert store.list_pending()[0]["delivery_status"] == "sent"
            assert not store.is_approved("feishu", "alice")

        # Late delivery does not revive approved or denied request
        for name, action in (("approve", store.approve_code), ("deny", store.deny_code)):
            with _fresh_store(tmp_path, monkeypatch, f"late_{name}"):
                code = store.generate_code("feishu", "alice")
                action(code)
                store.record_delivery(code, "sent")
                assert store.list_pending() == []

        # Expired reply is not revived
        with _fresh_store(tmp_path, monkeypatch, "expired"), monkeypatch.context() as mp:
            mp.setattr(store.time, "time", lambda: 1000)
            code = store.generate_code("feishu", "alice", ttl=10)
            mp.setattr(store.time, "time", lambda: 1011)
            store.record_delivery(code, "sent")
            assert store.list_pending() == []
            assert store.approve_code(code) is None

        # Old records without delivery_status remain usable
        with _fresh_store(tmp_path, monkeypatch, "old_record"):
            code = store.generate_code("feishu", "alice")
            data = store._load()
            data["pending"][code].pop("delivery_status", None)
            store._save(data)
            assert "delivery_status" not in store.list_pending()[0]
            store.record_delivery(code, "sent")
            assert store.approve_code(code) == ("feishu", "alice")

        # Bookkeeping save failure preserves store bytes
        with _fresh_store(tmp_path, monkeypatch, "bookkeeping_fail"):
            code = store.generate_code("feishu", "alice")
            before = store._store_path().read_bytes()
            with monkeypatch.context() as mp:
                def fail(_data):
                    raise OSError("disk unavailable")
                mp.setattr(store, "_save", fail)
                store.record_delivery(code, "sent")
            assert store._store_path().read_bytes() == before


class TestApproveDenyRevokeAndList:
    def test_approve_deny_revoke_clear_and_list_pending(self, tmp_path, monkeypatch) -> None:
        # Approve moves to approved
        with _fresh_store(tmp_path, monkeypatch, "approve"):
            code = store.generate_code("telegram", "123")
            assert store.is_approved("telegram", "123") is False
            assert store.approve_code(code) == ("telegram", "123")
            assert store.is_approved("telegram", "123") is True
            assert store.get_approved("telegram") == ["123"]

        # Deny removes pending; unknown returns False
        with _fresh_store(tmp_path, monkeypatch, "deny"):
            code = store.generate_code("telegram", "123")
            assert store.deny_code(code) is True
            assert store.approve_code(code) is None
            assert store.deny_code("UNKNOWN") is False

        # Revoke removes approved sender; unknown returns False
        with _fresh_store(tmp_path, monkeypatch, "revoke"):
            code = store.generate_code("telegram", "123")
            store.approve_code(code)
            assert store.is_approved("telegram", "123") is True
            assert store.revoke("telegram", "123") is True
            assert store.is_approved("telegram", "123") is False
            assert store.get_approved("telegram") == []
            assert store.revoke("telegram", "999") is False

        # clear_channel removes approved + pending for channel only; empty returns zero counts
        with _fresh_store(tmp_path, monkeypatch, "clear"):
            assert store.clear_channel("telegram") == {"approved": 0, "pending": 0}
            code = store.generate_code("telegram", "123")
            store.approve_code(code)
            store.generate_code("telegram", "456")
            store.generate_code("discord", "789")
            assert store.clear_channel("telegram") == {"approved": 1, "pending": 1}
            assert store.is_approved("telegram", "123") is False
            assert [item["channel"] for item in store.list_pending()] == ["discord"]

        # list_pending shows active items and hides expired
        with _fresh_store(tmp_path, monkeypatch, "list_pending"):
            store.generate_code("telegram", "123")
            store.generate_code("discord", "456")
            pending = store.list_pending()
            assert len(pending) == 2
            assert {p["channel"] for p in pending} == {"telegram", "discord"}

        with _fresh_store(tmp_path, monkeypatch, "list_expired"), monkeypatch.context() as mp:
            clock = {"now": 1_000.0}
            mp.setattr(store.time, "time", lambda: clock["now"])
            store.generate_code("telegram", "123", ttl=0)
            clock["now"] += 0.1
            assert store.list_pending() == []


class TestHandlePairingCommand:
    def test_pairing_commands_and_error_responses(self, tmp_path, monkeypatch) -> None:
        # Empty list and all error responses
        with _fresh_store(tmp_path, monkeypatch, "cmd_empty"):
            assert store.handle_pairing_command("telegram", "list") == "No pending pairing requests."
            error_cases = [
                ("approve BAD-CODE", "Invalid or expired"),
                ("approve", "Usage:"),
                ("deny BAD-CODE", "not found"),
                ("revoke 999", "was not in the approved list"),
                ("revoke", "Usage:"),
                ("foo", "Unknown pairing command"),
            ]
            for command, expected in error_cases:
                assert expected in store.handle_pairing_command("telegram", command), command

        # List pending and default empty command -> list
        with _fresh_store(tmp_path, monkeypatch, "cmd_list"):
            store.generate_code("telegram", "123")
            reply = store.handle_pairing_command("telegram", "list")
            assert "Pending pairing requests:" in reply and "telegram" in reply and "123" in reply
            assert "Pending pairing requests:" in store.handle_pairing_command("telegram", "")

        # Approve, revoke current channel, revoke other channel, and deny
        with _fresh_store(tmp_path, monkeypatch, "cmd_actions"):
            code = store.generate_code("telegram", "123")
            reply = store.handle_pairing_command("telegram", f"approve {code}")
            assert "Approved" in reply and "123" in reply
            assert store.is_approved("telegram", "123") is True

            assert "Revoked" in store.handle_pairing_command("telegram", "revoke 123")
            assert store.is_approved("telegram", "123") is False

            dcode = store.generate_code("discord", "456")
            store.approve_code(dcode)
            assert "Revoked" in store.handle_pairing_command("telegram", "revoke discord 456")
            assert store.is_approved("discord", "456") is False

            deny_code = store.generate_code("telegram", "789")
            assert "Denied" in store.handle_pairing_command("telegram", f"deny {deny_code}")
            assert store.approve_code(deny_code) is None


class TestNonStringSenderId:
    def test_numeric_sender_ids_and_hand_edited_stores(self, tmp_path, monkeypatch) -> None:
        with _fresh_store(tmp_path, monkeypatch, "num_rt"):
            code = store.generate_code("telegram", 12345)
            assert store.approve_code(code) == ("telegram", "12345")
            assert store.is_approved("telegram", 12345) is True
            assert store.is_approved("telegram", "12345") is True
            assert store.get_approved("telegram") == ["12345"]
            assert store.revoke("telegram", 12345) is True
            assert store.is_approved("telegram", "12345") is False

        with _fresh_store(tmp_path, monkeypatch, "num_pending") as path:
            path.write_text(
                '{"approved": {"telegram": ["111"]}, '
                '"pending": {"ABCD-EFGH": {"channel": "telegram", "sender_id": 222, '
                '"created_at": 1000.0, "expires_at": 9999999999.0}}}',
                encoding="utf-8",
            )
            assert store.approve_code("ABCD-EFGH") == ("telegram", "222")
            assert store.is_approved("telegram", 222) is True
            store.generate_code("telegram", 333)
            assert store.get_approved("telegram") == ["111", "222"]

        with _fresh_store(tmp_path, monkeypatch, "num_approved") as path:
            path.write_text('{"approved": {"telegram": [12345]}, "pending": {}}', encoding="utf-8")
            assert store.is_approved("telegram", "12345") is True
            assert store.is_approved("telegram", 12345) is True
            assert store.revoke("telegram", 12345) is True
            assert store.is_approved("telegram", "12345") is False


class TestStoreDurability:
    def test_corrupt_null_and_malformed_store_recovery(self, tmp_path, monkeypatch) -> None:
        # Invalid JSON
        with _fresh_store(tmp_path, monkeypatch, "corrupt") as path:
            path.write_text("not json{", encoding="utf-8")
            assert store.list_pending() == []
            assert store.is_approved("telegram", "123") is False

        # Null approved channel list
        with _fresh_store(tmp_path, monkeypatch, "null_channel") as path:
            path.write_text('{"approved": {"telegram": null, "discord": ["456"]}, "pending": {}}', encoding="utf-8")
            assert store.is_approved("telegram", "123") is False
            assert store.is_approved("discord", "456") is True
            assert store.get_approved("telegram") == []

        # Null approved and pending maps
        with _fresh_store(tmp_path, monkeypatch, "null_maps") as path:
            path.write_text('{"approved": null, "pending": null}', encoding="utf-8")
            assert store.is_approved("telegram", "123") is False
            assert store.list_pending() == []
            assert store.get_approved("telegram") == []

        # Non-object approved / pending maps
        for field, value in (("approved", "corrupt"), ("pending", ["corrupt"])):
            with _fresh_store(tmp_path, monkeypatch, f"nonobj_{field}") as path:
                payload = {"approved": {}, "pending": {}}
                payload[field] = value
                path.write_text(json.dumps(payload), encoding="utf-8")
                assert store.is_approved("telegram", "123") is False
                assert store.list_pending() == []

        # Non-object root JSON payloads
        for idx, raw in enumerate(("null", "[]", "true")):
            with _fresh_store(tmp_path, monkeypatch, f"root_{idx}") as path:
                path.write_text(raw, encoding="utf-8")
                assert store.list_pending() == []
                assert store.is_approved("telegram", "123") is False

        # Null pending entry skipped
        with _fresh_store(tmp_path, monkeypatch, "null_pending_entry") as path:
            path.write_text('{"approved": {}, "pending": {"ABCD-EFGH": null}}', encoding="utf-8")
            assert store.list_pending() == []
            assert store.clear_channel("telegram") == {"approved": 0, "pending": 0}

        # Malformed pending entries dropped by GC
        with _fresh_store(tmp_path, monkeypatch, "malformed_pending") as path:
            path.write_text(
                '{"approved": {}, "pending": {'
                '"bad-expiry": {"channel": "telegram", "sender_id": "123", "expires_at": null},'
                '"missing-sender": {"channel": "telegram", "expires_at": 9999999999}'
                "}}",
                encoding="utf-8",
            )
            assert store.list_pending() == []


class TestTransientReadFailure:
    def test_transient_read_errors_preserve_store_and_fail_closed(self, tmp_path, monkeypatch) -> None:
        # generate_code raises rather than wiping approvals
        with _fresh_store(tmp_path, monkeypatch, "read_fail_gen"):
            code = store.generate_code("telegram", "123")
            store.approve_code(code)
            with monkeypatch.context() as mp:
                _fail_reads_of(mp, store._store_path())
                with pytest.raises(OSError):
                    store.generate_code("telegram", "stranger")
            assert store.is_approved("telegram", "123") is True

        # Read queries fail closed without crashing or corrupting state
        with _fresh_store(tmp_path, monkeypatch, "read_fail_closed"):
            code = store.generate_code("telegram", "123")
            store.approve_code(code)
            with monkeypatch.context() as mp:
                _fail_reads_of(mp, store._store_path())
                assert store.is_approved("telegram", "123") is False
                assert store.list_pending() == []
                assert store.get_approved("telegram") == []
            assert store.is_approved("telegram", "123") is True

        # Approve command reports store unavailable while preserving pending code
        with _fresh_store(tmp_path, monkeypatch, "read_fail_cmd"):
            code = store.generate_code("telegram", "123")
            with monkeypatch.context() as mp:
                _fail_reads_of(mp, store._store_path())
                reply = store.handle_pairing_command("telegram", f"approve {code}")
            assert "unavailable" in reply.lower()
            assert store.approve_code(code) == ("telegram", "123")


class TestChangeNotifications:
    def test_change_notifications_locking_and_error_isolation(self, tmp_path, monkeypatch) -> None:
        # 1. Changes are committed and unlocked before on_change callback fires
        with _fresh_store(tmp_path, monkeypatch, "notify_lock"):
            snapshots = []

            def changed():
                unlocked = store._LOCK.acquire(blocking=False)
                if unlocked:
                    store._LOCK.release()
                    snapshots.append(store.list_pending())

            code = store.generate_code("telegram", "alice", on_change=changed)
            assert len(snapshots) == 1 and snapshots[-1][0]["code"] == code
            assert store.generate_code("telegram", "alice", on_change=changed) == code
            assert len(snapshots) == 1
            store.record_delivery(code, "sending", on_change=changed)
            assert snapshots[-1][0]["delivery_status"] == "sending"
            store.record_delivery(code, "sending", on_change=changed)
            assert len(snapshots) == 2
            store.record_delivery(code, "sent", on_change=changed)
            store.record_delivery(code, "failed", on_change=changed)
            assert len(snapshots) == 3 and snapshots[-1][0]["delivery_status"] == "sent"
            assert store.approve_code(code, on_change=changed) == ("telegram", "alice")
            assert snapshots[-1] == [] and len(snapshots) == 4
            assert store.approve_code(code, on_change=changed) is None
            assert not store.deny_code(code, on_change=changed)
            assert len(snapshots) == 4

        # 2. Commands notify only after actual mutations
        with _fresh_store(tmp_path, monkeypatch, "notify_cmds"):
            changes = []

            def on_cmd_change():
                changes.append(json.loads(store._store_path().read_text()))

            code = store.generate_code("telegram", "alice")
            assert "Approved" in store.handle_pairing_command("cli", f"approve {code}", on_change=on_cmd_change)
            assert changes[-1]["approved"] == {"telegram": ["alice"]}
            store.handle_pairing_command("cli", "list", on_change=on_cmd_change)
            store.handle_pairing_command("cli", "approve invalid", on_change=on_cmd_change)
            assert len(changes) == 1
            store.handle_pairing_command("cli", "revoke telegram alice", on_change=on_cmd_change)
            store.handle_pairing_command("cli", "revoke telegram alice", on_change=on_cmd_change)
            code = store.generate_code("telegram", "bob")
            store.handle_pairing_command("cli", f"deny {code}", on_change=on_cmd_change)
            code = store.generate_code("telegram", "carol")
            store.handle_pairing_command("cli", f"approve {code}", on_change=on_cmd_change)
            store.handle_pairing_command("cli", "revoke telegram carol", on_change=on_cmd_change)
            assert len(changes) == 5 and changes[-1] == {"approved": {}, "pending": {}}

        # 3. Failed persistence does not invoke on_change
        with _fresh_store(tmp_path, monkeypatch, "notify_save_fail"):
            code = store.generate_code("telegram", "alice")
            before = store._store_path().read_bytes()
            fired = []
            with monkeypatch.context() as mp:
                def failed_write(_data):
                    raise OSError("fixture disk failure")
                mp.setattr(store, "_save", failed_write)
                with pytest.raises(OSError, match="disk failure"):
                    store.generate_code("telegram", "bob", on_change=lambda: fired.append(True))
                store.record_delivery(code, "sent", on_change=lambda: fired.append(True))
            assert fired == [] and store._store_path().read_bytes() == before

        # 4. Observer failure does not fail the persisted mutation
        with _fresh_store(tmp_path, monkeypatch, "notify_obs_fail"):
            def failed_notify():
                raise RuntimeError("fixture observer failure")

            code = store.generate_code("telegram", "alice", on_change=failed_notify)
            assert store.list_pending()[0]["code"] == code
            assert store.approve_code(code, on_change=failed_notify) == ("telegram", "alice")
            assert store.is_approved("telegram", "alice")
