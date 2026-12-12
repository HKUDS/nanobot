import imaplib
import smtplib
import socket
import ssl
from contextlib import suppress
from typing import Any

from nanobot.channels.contracts import ChannelValidationContext
from nanobot.channels.validation import (
    check,
    int_value,
    probe_tcp,
    required_checks,
    status_from_checks,
    string_value,
    truthy,
)

_TIMEOUT_SECONDS = 4.0


class _MailboxSelectionError(Exception):
    pass


class _PinnedIMAP4(imaplib.IMAP4):
    def __init__(self, host: str, port: int, *, connect_host: str, timeout: float) -> None:
        self._connect_host = connect_host
        super().__init__(host, port, timeout=timeout)

    def _create_socket(self, timeout: float | None) -> socket.socket:
        if timeout is not None and not timeout:
            raise ValueError("Non-blocking socket (timeout=0) is not supported")
        return socket.create_connection((self._connect_host, self.port), timeout)


class _PinnedIMAP4SSL(imaplib.IMAP4_SSL):
    def __init__(
        self,
        host: str,
        port: int,
        *,
        connect_host: str,
        ssl_context: ssl.SSLContext,
        timeout: float,
    ) -> None:
        self._connect_host = connect_host
        super().__init__(host, port, ssl_context=ssl_context, timeout=timeout)

    def _create_socket(self, timeout: float | None) -> ssl.SSLSocket:
        if timeout is not None and not timeout:
            raise ValueError("Non-blocking socket (timeout=0) is not supported")
        sock = socket.create_connection((self._connect_host, self.port), timeout)
        try:
            return self.ssl_context.wrap_socket(sock, server_hostname=self.host.strip("[]"))
        except BaseException:
            sock.close()
            raise


class _PinnedSMTP(smtplib.SMTP):
    def __init__(self, host: str, port: int, *, connect_host: str, timeout: float) -> None:
        self._connect_host = connect_host
        super().__init__(host.strip("[]"), port, timeout=timeout)

    def _get_socket(self, host: str, port: int, timeout: float | None) -> socket.socket:
        if timeout is not None and not timeout:
            raise ValueError("Non-blocking socket (timeout=0) is not supported")
        return socket.create_connection((self._connect_host, port), timeout, self.source_address)


class _PinnedSMTPSSL(smtplib.SMTP_SSL):
    def __init__(
        self,
        host: str,
        port: int,
        *,
        connect_host: str,
        context: ssl.SSLContext,
        timeout: float,
    ) -> None:
        self._connect_host = connect_host
        self._tls_hostname = host.strip("[]")
        super().__init__(self._tls_hostname, port, timeout=timeout, context=context)

    def _get_socket(self, host: str, port: int, timeout: float | None) -> ssl.SSLSocket:
        if timeout is not None and not timeout:
            raise ValueError("Non-blocking socket (timeout=0) is not supported")
        sock = socket.create_connection((self._connect_host, port), timeout, self.source_address)
        try:
            return self.context.wrap_socket(sock, server_hostname=self._tls_hostname)
        except BaseException:
            sock.close()
            raise


_SECRET_FIELDS = frozenset({"imapPassword", "smtpPassword"})


def _resolve_field(
    values: dict[str, Any],
    context: ChannelValidationContext,
    field: str,
) -> tuple[str, bool]:
    """Return ``(effective_value, is_unresolved_env)``.

    Secret fields never expand ``${VAR}`` when submitted in a draft payload.
    Non-secret fields only expand ``${VAR}`` when unchanged from persisted config.
    """
    raw = string_value(values.get(field))
    if not raw:
        return "", False
    if field in context.submitted_fields:
        if field in _SECRET_FIELDS or raw != string_value(context.saved_values.get(field)):
            return raw, False
    from nanobot.config.loader import resolve_env_refs

    resolved = string_value(resolve_env_refs(raw))
    return resolved, not resolved


def _bool_value(values: dict[str, Any], field: str, *, default: bool) -> bool:
    value = values.get(field)
    return default if value in (None, "") else truthy(value)


def _port_value(values: dict[str, Any], field: str, default: int) -> int | None:
    raw = values.get(field)
    return default if raw in (None, "") else int_value(raw)


def _without_retargeted_saved_passwords(
    values: dict[str, Any],
    context: ChannelValidationContext,
) -> dict[str, Any]:
    saved = context.saved_values
    if not saved:
        return values
    effective = dict(values)

    if (
        "imapPassword" not in context.submitted_fields
        and string_value(saved.get("imapPassword"))
        and (
            string_value(effective.get("imapHost")).lower() != string_value(saved.get("imapHost")).lower()
            or _port_value(effective, "imapPort", 993) != _port_value(saved, "imapPort", 993)
            or _bool_value(effective, "imapUseSsl", default=True) != _bool_value(saved, "imapUseSsl", default=True)
        )
    ):
        effective["imapPassword"] = ""

    if (
        "smtpPassword" not in context.submitted_fields
        and string_value(saved.get("smtpPassword"))
        and (
            string_value(effective.get("smtpHost")).lower() != string_value(saved.get("smtpHost")).lower()
            or _port_value(effective, "smtpPort", 587) != _port_value(saved, "smtpPort", 587)
            or _bool_value(effective, "smtpUseSsl", default=False) != _bool_value(saved, "smtpUseSsl", default=False)
            or _bool_value(effective, "smtpUseTls", default=True) != _bool_value(saved, "smtpUseTls", default=True)
        )
    ):
        effective["smtpPassword"] = ""

    return effective


def _imap_login(
    host: str,
    port: int,
    username: str,
    password: str,
    *,
    mailbox: str,
    use_ssl: bool,
    connect_host: str | None = None,
) -> None:
    target = connect_host or host
    client: Any = (
        _PinnedIMAP4SSL(
            host,
            port,
            connect_host=target,
            ssl_context=ssl.create_default_context(),
            timeout=_TIMEOUT_SECONDS,
        )
        if use_ssl
        else _PinnedIMAP4(host, port, connect_host=target, timeout=_TIMEOUT_SECONDS)
    )
    try:
        client.login(username, password)
        try:
            status, _ = client.select(mailbox, readonly=True)
        except imaplib.IMAP4.error as exc:
            raise _MailboxSelectionError from exc
        if status != "OK":
            raise _MailboxSelectionError
    finally:
        with suppress(Exception):
            client.logout()


def _smtp_login(
    host: str,
    port: int,
    username: str,
    password: str,
    *,
    use_ssl: bool,
    use_tls: bool,
    connect_host: str | None = None,
) -> None:
    target = connect_host or host
    client = (
        _PinnedSMTPSSL(
            host,
            port,
            connect_host=target,
            context=ssl.create_default_context(),
            timeout=_TIMEOUT_SECONDS,
        )
        if use_ssl
        else _PinnedSMTP(host, port, connect_host=target, timeout=_TIMEOUT_SECONDS)
    )
    with client:
        if use_tls and not use_ssl:
            client.starttls(context=ssl.create_default_context())
        client.login(username, password)


def _connection_error_message(prefix: str, exc: Exception) -> tuple[str, str]:
    if isinstance(exc, _MailboxSelectionError):
        return "fail", "IMAP connected, but the selected mailbox could not be opened."
    if isinstance(exc, (imaplib.IMAP4.error, smtplib.SMTPAuthenticationError)):
        return "fail", f"{prefix} rejected the username or password."
    if isinstance(exc, (ssl.SSLError, smtplib.SMTPNotSupportedError)):
        return "fail", f"{prefix} security settings are not accepted by the server."
    if isinstance(exc, smtplib.SMTPResponseException):
        return "fail", f"{prefix} rejected the connection settings."
    if isinstance(exc, (TimeoutError, OSError)):
        return "warn", f"Could not reach {prefix} now. Try again later."
    return "warn", f"Could not verify {prefix} now. Try again later."


def validate(
    values: dict[str, Any],
    context: ChannelValidationContext,
) -> dict[str, Any]:
    from nanobot.channels.email.runtime import EmailConfig

    values = _without_retargeted_saved_passwords(values, context)
    checks, missing = required_checks("email", values)
    if truthy(values.get("consentGranted")):
        checks.append(check("consent", "Mailbox consent", "pass", "Consent is enabled for this mailbox."))
    else:
        checks.append(
            check(
                "consent",
                "Mailbox consent",
                "fail",
                "Grant consent before nanobot reads this mailbox.",
            )
        )

    verify_dkim = _bool_value(values, "verifyDkim", default=True)
    verify_spf = _bool_value(values, "verifySpf", default=True)
    trusted_authserv_ids = values.get("trustedAuthservIds")
    if isinstance(trusted_authserv_ids, str):
        trusted_authserv_ids = [item.strip() for item in trusted_authserv_ids.split(",") if item.strip()]
    try:
        auth_config = EmailConfig.model_validate({
            "trustedAuthservIds": [] if trusted_authserv_ids is None else trusted_authserv_ids,
        })
    except ValueError:
        checks.append(check(
            "trusted_authserv_ids", "Trusted mail authentication service", "fail",
            "Use exact authserv-id values, not wildcards, URLs, or empty entries.",
        ))
    else:
        if verify_dkim or verify_spf:
            if auth_config.trusted_authserv_ids:
                checks.append(
                    check(
                        "trusted_authserv_ids",
                        "Trusted mail authentication service",
                        "pass",
                        "Authentication-Results is restricted to configured authserv-id values.",
                    )
                )
            else:
                missing.append("trustedAuthservIds")
                checks.append(
                    check(
                        "trusted_authserv_ids",
                        "Trusted mail authentication service",
                        "fail",
                        "Set trustedAuthservIds when SPF or DKIM verification is enabled.",
                    )
                )

    for prefix, default_port in (("imap", 993), ("smtp", 587)):
        label = prefix.upper()
        raw_host = string_value(values.get(f"{prefix}Host"))
        host, host_unresolved = _resolve_field(values, context, f"{prefix}Host")
        username, username_unresolved = _resolve_field(values, context, f"{prefix}Username")
        password, password_unresolved = _resolve_field(values, context, f"{prefix}Password")
        if host_unresolved or username_unresolved or password_unresolved:
            checks.append(
                check(
                    f"{prefix}_environment",
                    f"{label} account",
                    "fail",
                    f"Set every environment variable referenced by the {label} settings.",
                )
            )
            continue
        port = _port_value(values, f"{prefix}Port", default_port)
        if not host:
            continue
        if port is None or port <= 0 or port > 65535:
            checks.append(
                check(
                    f"{prefix}_port",
                    f"{label} port",
                    "fail",
                    "Port must be between 1 and 65535.",
                )
            )
            continue
        checks.append(
            check(
                f"{prefix}_settings",
                f"{label} settings",
                "pass",
                f"{raw_host}:{port} is set.",
            )
        )
        try:
            pinned_ip = probe_tcp(
                host,
                port,
                allow_loopback=context.allow_local_service_access,
            )
            checks.append(
                check(
                    f"{prefix}_reachability",
                    f"{label} reachability",
                    "pass",
                    "The server accepted a TCP connection.",
                )
            )
        except Exception as exc:
            detail = str(exc)
            if raw_host != host and host:
                detail = detail.replace(host, raw_host)
            checks.append(
                check(
                    f"{prefix}_reachability",
                    f"{label} reachability",
                    "warn",
                    f"Could not verify network reachability now: {detail}",
                )
            )
            continue

        if not username or not password:
            continue
        try:
            connect_kwargs = {"connect_host": pinned_ip} if pinned_ip else {}
            if prefix == "imap":
                mailbox, _ = _resolve_field(values, context, "imapMailbox")
                _imap_login(
                    host,
                    port,
                    username,
                    password,
                    mailbox=mailbox or "INBOX",
                    use_ssl=_bool_value(values, "imapUseSsl", default=True),
                    **connect_kwargs,
                )
            else:
                _smtp_login(
                    host,
                    port,
                    username,
                    password,
                    use_ssl=_bool_value(values, "smtpUseSsl", default=False),
                    use_tls=_bool_value(values, "smtpUseTls", default=True),
                    **connect_kwargs,
                )
            checks.append(
                check(
                    f"{prefix}_account",
                    f"{label} account",
                    "pass",
                    f"{label} accepted the account credentials.",
                )
            )
        except Exception as exc:
            status, message = _connection_error_message(label, exc)
            checks.append(check(f"{prefix}_account", f"{label} account", status, message))

    identity = {
        "account": (
            string_value(values.get("fromAddress"))
            or string_value(values.get("imapUsername"))
            or string_value(values.get("smtpUsername"))
        )
    }
    return status_from_checks("email", checks, missing, identity=identity)


__all__ = ["validate"]
