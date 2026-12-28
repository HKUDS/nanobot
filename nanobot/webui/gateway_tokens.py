from __future__ import annotations

import secrets
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Literal

from websockets.http11 import Request as WsRequest

from nanobot.webui.http_utils import bearer_token, parse_query, query_first

IssuedTokenAudience = Literal["client", "webui"]


@dataclass
class GatewayTokenStore:
    max_tokens: int = 10_000
    instance_id: str = field(default_factory=lambda: str(uuid.uuid4()), init=False)
    issued_tokens: dict[str, float] = field(default_factory=dict)
    issued_token_audiences: dict[str, IssuedTokenAudience] = field(default_factory=dict)
    issued_token_devices: dict[str, str] = field(default_factory=dict)
    api_tokens: dict[str, float] = field(default_factory=dict)
    api_token_devices: dict[str, str] = field(default_factory=dict)
    _last_api_purge: float = field(default=0.0, init=False, repr=False)

    def check_api_token(self, request: WsRequest) -> bool:
        token = bearer_token(request.headers) or query_first(
            parse_query(request.path), "token"
        )
        return self.valid_api_token(token)

    def valid_api_token(self, token: str | None) -> bool:
        now = time.monotonic()
        if now - self._last_api_purge >= 30.0:
            self._purge_expired_api_tokens(now)
        if not token:
            return False
        expiry = self.api_tokens.get(token)
        if expiry is None or now > expiry:
            self.api_tokens.pop(token, None)
            self.api_token_devices.pop(token, None)
            return False
        return True

    def can_issue(self, *, include_api_token: bool = False) -> bool:
        self._purge_expired_issued_tokens()
        self._purge_expired_api_tokens()
        if len(self.issued_tokens) >= self.max_tokens:
            return False
        if include_api_token and len(self.api_tokens) >= self.max_tokens:
            return False
        return True

    def issue_token(
        self,
        ttl_s: int | float,
        *,
        audience: IssuedTokenAudience = "client",
        device_id: str | None = None,
    ) -> str:
        token_value = f"nbwt_{secrets.token_urlsafe(32)}"
        expiry = time.monotonic() + float(ttl_s)
        self.issued_tokens[token_value] = expiry
        self.issued_token_audiences[token_value] = audience
        if device_id:
            self.issued_token_devices[token_value] = device_id
        return token_value

    def issue_api_token(
        self,
        ttl_s: int | float,
        *,
        device_id: str | None = None,
    ) -> str:
        token_value = f"nbwt_{secrets.token_urlsafe(32)}"
        expiry = time.monotonic() + float(ttl_s)
        self.api_tokens[token_value] = expiry
        if device_id:
            self.api_token_devices[token_value] = device_id
        return token_value

    def take_issued_token_grant(
        self,
        token_value: str | None,
    ) -> tuple[IssuedTokenAudience, str | None] | None:
        if not token_value:
            return None
        self._purge_expired_issued_tokens()
        expiry = self.issued_tokens.pop(token_value, None)
        if expiry is None:
            self.issued_token_audiences.pop(token_value, None)
            self.issued_token_devices.pop(token_value, None)
            return None
        audience = self.issued_token_audiences.pop(token_value, "client")
        device_id = self.issued_token_devices.pop(token_value, None)
        if time.monotonic() > expiry:
            return None
        return audience, device_id

    def take_issued_token_audience(
        self,
        token_value: str | None,
    ) -> IssuedTokenAudience | None:
        grant = self.take_issued_token_grant(token_value)
        return grant[0] if grant is not None else None

    def device_ids(self) -> set[str]:
        return {*self.issued_token_devices.values(), *self.api_token_devices.values()}

    def revoke_device_tokens(self, device_id: str) -> int:
        if not device_id:
            return 0
        removed = 0
        for token_key in [k for k, v in self.issued_token_devices.items() if v == device_id]:
            self.issued_tokens.pop(token_key, None)
            self.issued_token_audiences.pop(token_key, None)
            self.issued_token_devices.pop(token_key, None)
            removed += 1
        for token_key in [k for k, v in self.api_token_devices.items() if v == device_id]:
            self.api_tokens.pop(token_key, None)
            self.api_token_devices.pop(token_key, None)
            removed += 1
        return removed

    def clear(self) -> None:
        self.issued_tokens.clear()
        self.issued_token_audiences.clear()
        self.issued_token_devices.clear()
        self.api_tokens.clear()
        self.api_token_devices.clear()

    def _purge_expired_api_tokens(self, now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        self._last_api_purge = now
        for token_key, expiry in list(self.api_tokens.items()):
            if now > expiry:
                self.api_tokens.pop(token_key, None)
                self.api_token_devices.pop(token_key, None)

    def _purge_expired_issued_tokens(self) -> None:
        now = time.monotonic()
        for token_key, expiry in list(self.issued_tokens.items()):
            if now > expiry:
                self.issued_tokens.pop(token_key, None)
                self.issued_token_audiences.pop(token_key, None)
                self.issued_token_devices.pop(token_key, None)


def token_response_payload(token: str, expires_in: Any) -> dict[str, Any]:
    return {"token": token, "expires_in": expires_in}
