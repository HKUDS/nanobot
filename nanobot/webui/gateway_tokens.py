from __future__ import annotations

import secrets
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Literal

from aiohttp import web
from websockets.http11 import Request as WsRequest

from nanobot.webui.http_utils import (
    bearer_token,
    mobile_transport_allowed,
    parse_query,
    query_first,
)

IssuedTokenAudience = Literal["client", "webui"]


@dataclass(frozen=True, slots=True)
class TokenGrant:
    expiry: float
    audience: IssuedTokenAudience
    device_id: str | None = None


@dataclass
class GatewayTokenStore:
    max_tokens: int = 10_000
    instance_id: str = field(default_factory=lambda: str(uuid.uuid4()), init=False)
    issued_tokens: dict[str, TokenGrant] = field(default_factory=dict)
    api_tokens: dict[str, TokenGrant] = field(default_factory=dict)
    _last_purge: float = field(default=0.0, init=False, repr=False)

    def check_api_token(self, request: WsRequest, *, allow_device: bool = True) -> bool:
        token = bearer_token(request.headers) or query_first(parse_query(request.path), "token")
        return self.valid_api_token(token, allow_device=allow_device and getattr(request, "_nanobot_mobile_allowed", False))

    def check_body_token(self, request: web.BaseRequest) -> bool:
        return self.valid_api_token(
            bearer_token(request.headers),
            allow_device=mobile_transport_allowed(request.remote, request.headers, tls=request.secure),
        )

    def valid_api_token(self, token: str | None, *, allow_device: bool = False) -> bool:
        now = time.monotonic()
        if now - self._last_purge >= 30.0:
            self._purge_expired(now)
        if not token:
            return False
        grant = self.api_tokens.get(token)
        if grant is None or now > grant.expiry:
            self.api_tokens.pop(token, None)
            return False
        return not grant.device_id or allow_device

    def can_issue(self, *, include_api_token: bool = False) -> bool:
        self._purge_expired(time.monotonic())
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
        self.issued_tokens[token_value] = TokenGrant(time.monotonic() + ttl_s, audience, device_id)
        return token_value

    def issue_api_token(
        self,
        ttl_s: int | float,
        *,
        device_id: str | None = None,
    ) -> str:
        token_value = f"nbwt_{secrets.token_urlsafe(32)}"
        self.api_tokens[token_value] = TokenGrant(time.monotonic() + ttl_s, "webui", device_id)
        return token_value

    def take_issued_token_grant(self, token_value: str | None) -> TokenGrant | None:
        if not token_value:
            return None
        grant = self.issued_tokens.pop(token_value, None)
        if grant is None or time.monotonic() > grant.expiry:
            return None
        return grant

    def device_ids(self) -> set[str]:
        self._purge_expired(time.monotonic())
        return {
            grant.device_id
            for tokens in (self.issued_tokens, self.api_tokens)
            for grant in tokens.values()
            if grant.device_id
        }

    def revoke_device_tokens(self, device_ids: set[str]) -> int:
        if not device_ids:
            return 0
        removed = 0
        for tokens in (self.issued_tokens, self.api_tokens):
            revoked = [key for key, grant in tokens.items() if grant.device_id in device_ids]
            for key in revoked:
                del tokens[key]
            removed += len(revoked)
        return removed

    def clear(self) -> None:
        self.issued_tokens.clear()
        self.api_tokens.clear()

    def _purge_expired(self, now: float) -> None:
        self._last_purge = now
        for tokens in (self.issued_tokens, self.api_tokens):
            expired = [key for key, grant in tokens.items() if now > grant.expiry]
            for key in expired:
                del tokens[key]


def token_response_payload(token: str, expires_in: Any) -> dict[str, Any]:
    return {"token": token, "expires_in": expires_in}
