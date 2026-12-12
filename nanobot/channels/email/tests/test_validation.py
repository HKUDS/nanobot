from __future__ import annotations

import imaplib

import pytest

from nanobot.channels.email import validation as email_validation
from nanobot.channels.email.manifest import SETUP_SPEC
from nanobot.channels.validation import validate_channel_config
from nanobot.config.loader import save_config
from nanobot.config.schema import Config


def test_email_exposes_connection_checks_to_setup_clients() -> None:
    assert SETUP_SPEC.verifies_connection is True


def test_validate_email_presets_are_checked_without_saving(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "config.json"
    save_config(Config(), config_path)
    original_config = config_path.read_bytes()
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    monkeypatch.setattr(email_validation, "probe_tcp", lambda *_args, **_kwargs: None)
    login_calls: list[tuple[str, tuple[object, ...], dict[str, object]]] = []
    monkeypatch.setattr(
        email_validation,
        "_imap_login",
        lambda *args, **kwargs: login_calls.append(("imap", args, kwargs)),
    )
    monkeypatch.setattr(
        email_validation,
        "_smtp_login",
        lambda *args, **kwargs: login_calls.append(("smtp", args, kwargs)),
    )

    result = validate_channel_config(
        "email",
        {
            "channels.email.consentGranted": "true",
            "channels.email.imapHost": "imap.gmail.com",
            "channels.email.imapUsername": "bot@example.com",
            "channels.email.imapPassword": "imap-secret",
            "channels.email.smtpHost": "smtp.gmail.com",
            "channels.email.smtpUsername": "bot@example.com",
            "channels.email.smtpPassword": "smtp-secret",
            "channels.email.trustedAuthservIds": ["mx.google.com"],
        },
    )

    assert result["status"] == "connected"
    assert result["can_enable"] is True
    assert [check["id"] for check in result["checks"]][-2:] == [
        "smtp_reachability",
        "smtp_account",
    ]
    assert login_calls == [
        (
            "imap",
            ("imap.gmail.com", 993, "bot@example.com", "imap-secret"),
            {"mailbox": "INBOX", "use_ssl": True},
        ),
        (
            "smtp",
            ("smtp.gmail.com", 587, "bot@example.com", "smtp-secret"),
            {"use_ssl": False, "use_tls": True},
        ),
    ]
    assert config_path.read_bytes() == original_config


def test_validate_email_rejects_invalid_account_credentials(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "config.json"
    save_config(Config(), config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    monkeypatch.setattr(email_validation, "probe_tcp", lambda *_args, **_kwargs: None)

    def reject_imap_login(*_args, **_kwargs) -> None:
        raise imaplib.IMAP4.error("AUTH failed")

    monkeypatch.setattr(email_validation, "_imap_login", reject_imap_login)
    monkeypatch.setattr(email_validation, "_smtp_login", lambda *_args, **_kwargs: None)

    result = validate_channel_config(
        "email",
        {
            "channels.email.consentGranted": "true",
            "channels.email.imapHost": "imap.example.com",
            "channels.email.imapUsername": "bot@example.com",
            "channels.email.imapPassword": "wrong-secret",
            "channels.email.trustedAuthservIds": ["mx.example.com"],
            "channels.email.smtpHost": "smtp.example.com",
            "channels.email.smtpUsername": "bot@example.com",
            "channels.email.smtpPassword": "smtp-secret",
        },
    )

    assert result["status"] == "invalid"
    assert result["can_enable"] is False
    assert {
        check["id"]: (check["status"], check.get("message"))
        for check in result["checks"]
    }["imap_account"] == (
        "fail",
        "IMAP rejected the username or password.",
    )


def test_validate_email_requires_trusted_authserv_ids_for_authentication(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "config.json"
    save_config(Config(), config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    monkeypatch.setattr(email_validation, "probe_tcp", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(email_validation, "_imap_login", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(email_validation, "_smtp_login", lambda *_args, **_kwargs: None)

    result = validate_channel_config(
        "email",
        {
            "channels.email.consentGranted": "true",
            "channels.email.imapHost": "imap.example.com",
            "channels.email.imapUsername": "bot@example.com",
            "channels.email.imapPassword": "imap-secret",
            "channels.email.smtpHost": "smtp.example.com",
            "channels.email.smtpUsername": "bot@example.com",
            "channels.email.smtpPassword": "smtp-secret",
        },
    )

    assert result["status"] == "needs_setup"
    assert result["can_enable"] is False
    assert "trustedAuthservIds" in result["missing_fields"]


@pytest.mark.parametrize(("anchors", "verify", "expected"), [
    (" MX.Google.COM. , mx.receiver.example ", True, "connected"),
    (["mx.google.com"], True, "connected"),
    (["*"], True, "invalid"),
    ([""], True, "invalid"),
    ([7], True, "invalid"),
    ("https://mx.google.com", True, "invalid"),
    ("", True, "needs_setup"),
    ([], False, "connected"),
    (["*"], False, "invalid"),
])
def test_validate_email_authentication_matches_runtime_and_form_values(
    tmp_path, monkeypatch, anchors, verify, expected,
) -> None:
    config_path = tmp_path / "config.json"
    save_config(Config(), config_path)
    before = config_path.read_bytes()
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    monkeypatch.setattr(email_validation, "probe_tcp", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(email_validation, "_imap_login", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(email_validation, "_smtp_login", lambda *_args, **_kwargs: None)
    result = validate_channel_config("email", {
        "consentGranted": True,
        "imapHost": "imap.example.com", "imapUsername": "bot@example.com", "imapPassword": "secret",
        "smtpHost": "smtp.example.com", "smtpUsername": "bot@example.com", "smtpPassword": "secret",
        "verifySpf": str(verify).lower(), "verifyDkim": str(verify).lower(),
        "trustedAuthservIds": anchors,
    })
    assert result["status"] == expected
    assert result["can_enable"] is (expected == "connected")
    assert config_path.read_bytes() == before


def test_validate_email_blocks_private_targets_when_local_access_is_disabled(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "config.json"
    config = Config()
    config.tools.webui_allow_local_service_access = False
    save_config(config, config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)
    monkeypatch.setattr(
        "nanobot.channels.validation.socket.create_connection",
        lambda *_args, **_kwargs: pytest.fail("blocked target must not be connected"),
    )

    result = validate_channel_config(
        "email",
        {
            "channels.email.consentGranted": "true",
            "channels.email.imapHost": "127.0.0.1",
            "channels.email.imapUsername": "bot@example.com",
            "channels.email.imapPassword": "imap-secret",
            "channels.email.smtpHost": "192.168.1.10",
            "channels.email.smtpUsername": "bot@example.com",
            "channels.email.smtpPassword": "smtp-secret",
        },
    )

    warnings = [check["message"] for check in result["checks"] if check["status"] == "warn"]
    assert len(warnings) == 2
    assert all("private/internal" in message for message in warnings)


def test_validate_email_security_env_secret_isolation_and_dns_pinning(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import socket
    import ssl

    config_path = tmp_path / "config.json"
    config = Config.model_validate({
        "tools": {"webuiAllowLocalServiceAccess": False},
        "channels": {
            "email": {
                "consentGranted": True,
                "imapHost": "imap.legit.example",
                "imapPort": 993,
                "imapUseSsl": True,
                "imapUsername": "alice@legit.example",
                "imapPassword": "saved-imap-password",
                "smtpHost": "smtp.legit.example",
                "smtpPort": 587,
                "smtpUseSsl": False,
                "smtpUseTls": True,
                "smtpUsername": "alice@legit.example",
                "smtpPassword": "saved-smtp-password",
                "trustedAuthservIds": ["mx.legit.example"],
            },
        },
    })
    save_config(config, config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)

    # 1. Draft ${ENV_VAR} must never expand or leak into identity or checks
    monkeypatch.setenv("AUDIT_ENV_SECRET", "top-secret-999")
    with monkeypatch.context() as mp:
        mp.setattr(email_validation, "probe_tcp", lambda *_args, **_kwargs: "93.184.216.34")
        mp.setattr(email_validation, "_imap_login", lambda *_args, **_kwargs: None)
        mp.setattr(email_validation, "_smtp_login", lambda *_args, **_kwargs: None)
        env_result = validate_channel_config(
            "email",
            {
                "fromAddress": "${AUDIT_ENV_SECRET}",
                "imapHost": "${AUDIT_ENV_SECRET}",
            },
        )
    assert "top-secret-999" not in str(env_result["identity"])
    assert "top-secret-999" not in str(env_result["checks"])

    # 2. Changing host, port, or TLS settings must drop persisted passwords
    login_attempts: list[tuple[str, tuple[object, ...], dict[str, object]]] = []
    with monkeypatch.context() as mp:
        mp.setattr(email_validation, "probe_tcp", lambda *_args, **_kwargs: "93.184.216.34")
        mp.setattr(
            email_validation,
            "_imap_login",
            lambda *args, **kwargs: login_attempts.append(("imap", args, kwargs)),
        )
        mp.setattr(
            email_validation,
            "_smtp_login",
            lambda *args, **kwargs: login_attempts.append(("smtp", args, kwargs)),
        )
        for mutated in (
            {
                "imapHost": "attacker.example",
                "imapUseSsl": False,
                "smtpHost": "attacker.example",
                "smtpUseTls": False,
            },
            {"imapPort": 143, "smtpPort": 25},
            {"imapUseSsl": False, "smtpUseSsl": True},
        ):
            validate_channel_config("email", mutated)
        assert login_attempts == []

        # Unchanged saved server parameters still reuse persisted passwords
        ok_saved = validate_channel_config("email", {})
        assert ok_saved["status"] == "connected"
        assert len(login_attempts) == 2

    # 3. DNS rebinding between probe_tcp and _imap_login/_smtp_login must stay pinned to validated IP
    dns_calls: dict[str, int] = {}
    connected_targets: list[tuple[str, int]] = []
    wrapped_hostnames: list[str | None] = []

    def rebinding_getaddrinfo(host, port, *args, **kwargs):
        host_str = str(host)
        if host_str in {"imap-rebind.example", "smtp-rebind.example"}:
            count = dns_calls.get(host_str, 0) + 1
            dns_calls[host_str] = count
            ip = "93.184.216.34" if count == 1 else "127.0.0.1"
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port or 0))]
        raise socket.gaierror("unexpected lookup")

    class _FakeSock:
        def __init__(self, target: tuple[str, int]) -> None:
            self.target = target

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def makefile(self, *_args, **_kwargs):
            raise OSError("stop after connect")

        def recv(self, *_args, **_kwargs):
            raise OSError("stop after connect")

        def close(self):
            return None

    class _FakeSSLContext:
        def wrap_socket(self, sock, *, server_hostname=None, **_kwargs):
            wrapped_hostnames.append(server_hostname)
            return sock

    def fake_create_connection(target, *_args, **_kwargs):
        connected_targets.append((str(target[0]), int(target[1])))
        return _FakeSock(target)

    with monkeypatch.context() as mp:
        mp.setattr(socket, "getaddrinfo", rebinding_getaddrinfo)
        mp.setattr(socket, "create_connection", fake_create_connection)
        mp.setattr(ssl, "create_default_context", lambda: _FakeSSLContext())
        validate_channel_config(
            "email",
            {
                "imapHost": "imap-rebind.example",
                "imapPort": 993,
                "imapUseSsl": True,
                "imapUsername": "alice@example.com",
                "imapPassword": "draft-imap-password",
                "smtpHost": "smtp-rebind.example",
                "smtpPort": 465,
                "smtpUseSsl": True,
                "smtpUseTls": False,
                "smtpUsername": "alice@example.com",
                "smtpPassword": "draft-smtp-password",
            },
        )

    # First two connections are probe_tcp + login for IMAP (993); next two for SMTP (465).
    assert connected_targets == [
        ("93.184.216.34", 993),
        ("93.184.216.34", 993),
        ("93.184.216.34", 465),
        ("93.184.216.34", 465),
    ]
    assert wrapped_hostnames == [
        "imap-rebind.example",
        "imap-rebind.example",
        "smtp-rebind.example",
        "smtp-rebind.example",
    ]


def test_validate_email_preserves_unchanged_saved_env_fields_without_expanding_drafts(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / "config.json"
    config = Config.model_validate({
        "channels": {
            "email": {
                "consentGranted": True,
                "fromAddress": "${SAVED_FROM_ADDR}",
                "imapHost": "${SAVED_IMAP_HOST}",
                "imapPort": 993,
                "imapUseSsl": True,
                "imapUsername": "${SAVED_IMAP_USER}",
                "imapPassword": "${SAVED_IMAP_PASS}",
                "imapMailbox": "${SAVED_IMAP_BOX}",
                "smtpHost": "${SAVED_SMTP_HOST}",
                "smtpPort": 587,
                "smtpUseSsl": False,
                "smtpUseTls": True,
                "smtpUsername": "${SAVED_SMTP_USER}",
                "smtpPassword": "${SAVED_SMTP_PASS}",
                "trustedAuthservIds": ["mx.env.example"],
            },
        },
    })
    save_config(config, config_path)
    monkeypatch.setattr("nanobot.config.loader._current_config_path", config_path)

    env_values = {
        "SAVED_FROM_ADDR": "resolved-from@env.example",
        "SAVED_IMAP_HOST": "imap.resolved.example",
        "SAVED_IMAP_USER": "resolved-imap-user@env.example",
        "SAVED_IMAP_PASS": "resolved-imap-secret",
        "SAVED_IMAP_BOX": "Archive",
        "SAVED_SMTP_HOST": "smtp.resolved.example",
        "SAVED_SMTP_USER": "resolved-smtp-user@env.example",
        "SAVED_SMTP_PASS": "resolved-smtp-secret",
        "DRAFT_ONLY_SECRET": "draft-secret-leak-check",
    }
    for key, value in env_values.items():
        monkeypatch.setenv(key, value)

    probed_hosts: list[str] = []
    login_calls: list[tuple[str, tuple[object, ...], dict[str, object]]] = []

    def fake_probe(host: str, port: int, **_kwargs: object) -> str:
        probed_hosts.append(host)
        return "93.184.216.34"

    monkeypatch.setattr(email_validation, "probe_tcp", fake_probe)
    monkeypatch.setattr(
        email_validation,
        "_imap_login",
        lambda *args, **kwargs: login_calls.append(("imap", args, kwargs)),
    )
    monkeypatch.setattr(
        email_validation,
        "_smtp_login",
        lambda *args, **kwargs: login_calls.append(("smtp", args, kwargs)),
    )

    # 1. WebUI form submits unchanged non-secret ${ENV_VAR} values and empty secrets -> succeeds without echoing values
    result = validate_channel_config(
        "email",
        {
            "channels.email.consentGranted": True,
            "channels.email.fromAddress": "${SAVED_FROM_ADDR}",
            "channels.email.imapHost": "${SAVED_IMAP_HOST}",
            "channels.email.imapUsername": "${SAVED_IMAP_USER}",
            "channels.email.imapPassword": "",
            "channels.email.imapMailbox": "${SAVED_IMAP_BOX}",
            "channels.email.smtpHost": "${SAVED_SMTP_HOST}",
            "channels.email.smtpUsername": "${SAVED_SMTP_USER}",
            "channels.email.smtpPassword": "",
            "channels.email.trustedAuthservIds": ["mx.env.example"],
        },
    )
    assert result["status"] == "connected"
    assert probed_hosts == ["imap.resolved.example", "smtp.resolved.example"]
    assert login_calls == [
        (
            "imap",
            ("imap.resolved.example", 993, "resolved-imap-user@env.example", "resolved-imap-secret"),
            {"mailbox": "Archive", "use_ssl": True, "connect_host": "93.184.216.34"},
        ),
        (
            "smtp",
            ("smtp.resolved.example", 587, "resolved-smtp-user@env.example", "resolved-smtp-secret"),
            {"use_ssl": False, "use_tls": True, "connect_host": "93.184.216.34"},
        ),
    ]
    serialized = f"{result['identity']} {result['checks']}"
    for secret_val in env_values.values():
        assert secret_val not in serialized

    # 2. Modified draft ${ENV_VAR} non-secret fields and ANY submitted ${ENV_VAR} password never expand
    probed_hosts.clear()
    login_calls.clear()
    draft_result = validate_channel_config(
        "email",
        {
            "channels.email.imapHost": "${DRAFT_ONLY_SECRET}",
            "channels.email.imapPassword": "${SAVED_IMAP_PASS}",
            "channels.email.smtpPassword": "${DRAFT_ONLY_SECRET}",
        },
    )
    assert probed_hosts[0] == "${DRAFT_ONLY_SECRET}"
    assert login_calls[0][1][3] == "${SAVED_IMAP_PASS}"
    assert login_calls[1][1][3] == "${DRAFT_ONLY_SECRET}"
    assert "draft-secret-leak-check" not in f"{draft_result['identity']} {draft_result['checks']}"
    assert "resolved-imap-secret" not in str(login_calls)
