from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import random
import re
import time
import uuid
from collections import OrderedDict
from contextlib import suppress
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast
from urllib.parse import quote

import httpx
from loguru import logger
from pydantic import Field, model_validator

from nanobot import __version__
from nanobot.bus.delivery import ChannelNotReadyError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.config.paths import get_media_dir, get_runtime_subdir
from nanobot.config_base import Base
from nanobot.events import ContextCompactionEvent
from nanobot.execution.http import RedirectLimitError, open_redirected_get
from nanobot.security.network import PinnedDNSAsyncTransport, UnsafeURLRequestError
from nanobot.utils.file_io import write_bytes_unique
from nanobot.utils.helpers import safe_filename
from nanobot.utils.logging_bridge import redirect_lib_logging

ITEM_TEXT = 1
ITEM_IMAGE = 2
ITEM_VOICE = 3
ITEM_FILE = 4
ITEM_VIDEO = 5
ITEM_TOOL_CALL_START = 11
ITEM_TOOL_CALL_RESULT = 12
MESSAGE_TYPE_BOT = 2
MESSAGE_STATE_FINISH = 2
WEIXIN_MAX_MESSAGE_LEN = 1800
WEIXIN_MAX_MEDIA_DOWNLOAD_BYTES = 50 * 1024 * 1024
WEIXIN_CHANNEL_VERSION = "2.4.6"
ILINK_APP_ID = "bot"
_VER = [int(p) if p.isdigit() else 0 for p in (WEIXIN_CHANNEL_VERSION.split(".") + ["0", "0"])[:3]]
ILINK_APP_CLIENT_VERSION = ((_VER[0] & 0xFF) << 16) | ((_VER[1] & 0xFF) << 8) | (_VER[2] & 0xFF)
BASE_INFO: dict[str, str] = {"channel_version": WEIXIN_CHANNEL_VERSION,
    "bot_agent": f"nanobot/{__version__} (python)"}
ERRCODE_CONTEXT_RESTRICTED = -2
ERRCODE_INVALID_ARGUMENT = -3
ERRCODE_STALE_TOKEN = -14
WEIXIN_AUTH_EXPIRED_MESSAGE = "WeChat login expired. Scan again to reconnect."
_REPLACED_CONFIG_TOKEN_HASH_KEY = "replaced_config_token_sha256"

# iLink context tokens can expire after 90–160 idle seconds, silently losing replies
# on long turns (openclaw/openclaw#61174).
CONTEXT_TOKEN_MAX_AGE_S = 60
MAX_CONSECUTIVE_FAILURES = 3
BACKOFF_DELAY_S = 30
RETRY_DELAY_S = 2
MAX_QR_REFRESH_COUNT = 3
TYPING_STATUS_TYPING = 1
TYPING_STATUS_CANCEL = 2
TYPING_TICKET_TTL_S = 24 * 60 * 60
TYPING_KEEPALIVE_INTERVAL_S = 5
CONFIG_CACHE_INITIAL_RETRY_S = 2
CONFIG_CACHE_MAX_RETRY_S = 60 * 60
DEFAULT_LONG_POLL_TIMEOUT_S = 35
DEFAULT_API_TIMEOUT_S = 15
DEFAULT_CONFIG_TIMEOUT_S = 10
QR_POLL_TIMEOUT_S = 60
MAX_DEFERRED_MESSAGES_PER_CHAT = 3
_RETRYABLE_HTTP_STATUS_CODES = {408, 425, 429}
UPLOAD_MEDIA_IMAGE = 1
UPLOAD_MEDIA_VIDEO = 2
UPLOAD_MEDIA_FILE = 3
UPLOAD_MEDIA_VOICE = 4
_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp", ".tiff", ".ico", ".svg"}
_VIDEO_EXTS = {".mp4", ".avi", ".mov", ".mkv", ".webm", ".flv"}
_VOICE_EXTS = {".mp3", ".wav", ".amr", ".silk", ".ogg", ".m4a", ".aac", ".flac"}

def _has_downloadable_media_locator(media: dict[str, Any] | None) -> bool: return isinstance(media, dict) and bool(str(media.get("encrypt_query_param", "") or "") or str(media.get("full_url", "") or "").strip())

def sanitize_weixin_markdown(content: str) -> str:
    if not content:
        return content
    parts = re.compile(r"(```[\s\S]*?```|`[^`\n]*`)").split(content)
    for i in range(0, len(parts), 2):
        # Outside code, WeChat can hide everything after a bare angle bracket as markup.
        t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", parts[i]).replace("<", "＜").replace(">", "＞").replace("~~", "")
        parts[i] = re.sub(r"(?m)^#{5,6}\s+", "", t)
    return "".join(parts)

def split_weixin_message(content: str, max_len: int = WEIXIN_MAX_MESSAGE_LEN) -> list[str]:
    content = sanitize_weixin_markdown(content).strip()
    if not content:
        return []
    if max_len <= 0 or len(content) <= max_len:
        return [content]
    chunks: list[str] = []
    remaining, in_fence = content, False
    while remaining:
        prefix = "```\n" if in_fence else ""
        available = max_len - len(prefix) - 4
        if available <= 0:
            return [content]
        if len(remaining) <= available:
            raw_piece = remaining
        else:
            cand = remaining[:available]
            cut = cand.rfind("\n\n")
            if cut <= 0:
                cut = cand.rfind("\n")
            if cut <= 0:
                punct = max(cand.rfind(m) for m in "。！？；.!?; ")
                cut = punct + 1 if punct >= 0 else available
            raw_piece = remaining[:cut]
        remaining = remaining[len(raw_piece):].lstrip()
        in_fence = in_fence ^ bool(raw_piece.count("```") % 2)
        chunks.append(prefix + raw_piece.rstrip() + ("\n```" if in_fence else ""))
    return chunks

class WeixinConfig(Base):
    """Personal WeChat channel configuration."""
    enabled: bool = False
    allow_from: list[str] = Field(default_factory=list)
    base_url: str = "https://ilinkai.weixin.qq.com"
    cdn_base_url: str = "https://novac2c.cdn.weixin.qq.com/c2c"
    route_tag: str | int | None = None
    token: str = ""
    state_dir: str = ""
    poll_timeout: int = DEFAULT_LONG_POLL_TIMEOUT_S
    # Progress, hints and streamed blocks all consume the final reply's iLink quota.
    send_progress: bool = False
    send_tool_hints: bool = False
    reply_progress_messages: bool = False
    reply_progress_max_messages: int = Field(default=2, ge=0, le=4)
    context_message_budget: int = Field(default=8, ge=1, le=10)
    # Some Anthropic relays omit tool_use IDs, names or inputs on non-streaming Messages requests.
    streaming: bool = True
    block_streaming: bool = False
    block_streaming_min_chars: int = Field(default=1200, ge=200, le=1800)
    block_streaming_max_messages: int = Field(default=3, ge=1, le=4)

    @model_validator(mode="after")
    def _enable_tool_event_transport(self) -> WeixinConfig:
        if self.reply_progress_messages:
            self.send_progress = True
            self.send_tool_hints = True
        return self

class WeixinAPIError(RuntimeError):
    def __init__(self, endpoint: str, *, ret: int = 0, errcode: int = 0, errmsg: str = "",
        retryable: bool = False) -> None:
        self.retryable = retryable
        code = errcode or ret
        super().__init__(f"WeChat {endpoint} failed (code={code}, ret={ret}, errcode={errcode}): "
            f"{errmsg or 'no error message'}")

class WeixinQuotaError(WeixinAPIError):
    pass

class WeixinAuthError(WeixinAPIError):
    pass

@dataclass(slots=True)
class _DeliveryState:
    completed_parts: set[str] = field(default_factory=set)
    media_aes_keys: dict[str, bytes] = field(default_factory=dict)

@dataclass(frozen=True, slots=True)
class _SendOptions:
    client_id: str
    run_id: str = ""
    file_key: str | None = None
    aes_key_raw: bytes | None = None
    reserve_budget: int = 0
_SEND_OPTIONS: ContextVar[_SendOptions | None] = ContextVar("weixin_send_options", default=None)

class WeixinChannel(BaseChannel):
    name = "weixin"
    display_name = "WeChat"
    send_progress = False
    send_tool_hints = False

    @classmethod
    def default_config(cls) -> dict[str, Any]: return WeixinConfig().model_dump(by_alias=True)

    def __init__(self, config: Any, bus: MessageBus):
        if isinstance(config, dict):
            config = WeixinConfig.model_validate(config)
        super().__init__(config, bus)
        self.config: WeixinConfig = config
        self._client: httpx.AsyncClient | None = None
        self._get_updates_buf: str = ""
        self._context_tokens: dict[str, str] = {}
        self._processed_ids: OrderedDict[str, None] = OrderedDict()
        self._state_dir: Path | None = None
        self._token: str = ""
        self._replaced_config_token_hash: str = ""
        self._poll_task: asyncio.Task[None] | None = None
        self._next_poll_timeout_s: int = DEFAULT_LONG_POLL_TIMEOUT_S
        self._auth_required = False
        self._typing_tasks: dict[str, asyncio.Task[None]] = {}
        self._typing_tickets: dict[str, dict[str, Any]] = {}
        self._context_token_at: dict[str, float] = {}
        self._pending_tool_hints: dict[str, list[str]] = {}
        self._stream_buffers: dict[str, list[str]] = {}
        self._stream_sent_counts: dict[str, int] = {}
        self._stream_live_disabled: set[str] = set()
        self._delivery_states: OrderedDict[str, _DeliveryState] = OrderedDict()
        self._deferred_outbound: dict[str, OrderedDict[str, OutboundMessage]] = {}
        self._context_send_counts: dict[str, int] = {}
        self._reply_run_ids: dict[str, str] = {}
        self._reply_progress_counts: dict[str, int] = {}

    def progress_transport_defaults(self) -> tuple[bool, bool]: return self.config.send_progress, self.config.send_tool_hints

    def should_retry_send_error(self, error: Exception) -> bool:
        if isinstance(error, UnsafeURLRequestError):
            return False
        if isinstance(error, WeixinAPIError):
            return error.retryable
        return self._is_retryable_http_status(error.response.status_code) if isinstance(error, httpx.HTTPStatusError) else True

    def start_error_message(self, error: Exception) -> str | None: return WEIXIN_AUTH_EXPIRED_MESSAGE if isinstance(error, WeixinAuthError) else None

    @staticmethod
    def _new_http_client(timeout: httpx.Timeout) -> httpx.AsyncClient: return httpx.AsyncClient(timeout=timeout, follow_redirects=False, trust_env=False)

    @staticmethod
    def _new_media_http_client() -> httpx.AsyncClient:
        return httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=30.0), follow_redirects=False,
            trust_env=False, transport=PinnedDNSAsyncTransport(public_only=True))

    def _get_state_dir(self) -> Path:
        if not self._state_dir:
            self._state_dir = Path(self.config.state_dir).expanduser() if self.config.state_dir else get_runtime_subdir("weixin")
            self._state_dir.mkdir(parents=True, exist_ok=True)
        return self._state_dir

    @staticmethod
    def _token_fingerprint(token: str) -> str: return hashlib.sha256(token.encode()).hexdigest() if token else ""

    def _load_state(self, *, required_replaced_config_token: str | None = None) -> bool:
        state_file = self._get_state_dir() / "account.json"
        if not state_file.exists():
            return False
        try:
            data = cast(dict[str, Any], json.loads(state_file.read_text()))
            replaced_hash = v if isinstance(v := data.get(_REPLACED_CONFIG_TOKEN_HASH_KEY, ""), str) else ""
            if required_replaced_config_token is not None and replaced_hash != self._token_fingerprint(required_replaced_config_token):
                return False
            self._token = data.get("token", "")
            self._replaced_config_token_hash = replaced_hash
            self._get_updates_buf = data.get("get_updates_buf", "")
            ctx = data.get("context_tokens", {})
            self._context_tokens = ({str(u): str(t) for u, t in cast(dict[object, object], ctx).items()
                if str(u).strip() and str(t).strip()} if isinstance(ctx, dict) else {})
            tickets = data.get("typing_tickets", {})
            self._typing_tickets = ({str(u): cast(dict[str, Any], t) for u, t in cast(dict[object, object], tickets).items()
                if str(u).strip() and isinstance(t, dict)} if isinstance(tickets, dict) else {})
            if base_url := data.get("base_url", ""):
                self.config.base_url = base_url
            return bool(self._token)
        except Exception:
            self.logger.opt(exception=True).error("Failed to load Weixin account state")
            return False

    def _save_state(self, *, force: bool = False) -> None:
        state_file = self._get_state_dir() / "account.json"
        with suppress(Exception):
            if not force and state_file.exists():
                persisted: object = None
                with suppress(Exception):
                    persisted = json.loads(state_file.read_text())
                pm = cast(dict[str, object], persisted) if isinstance(persisted, dict) else {}
                persisted_token = str(pm.get("token", "") or "")
                persisted_hash = h if isinstance(h := pm.get(_REPLACED_CONFIG_TOKEN_HASH_KEY, ""), str) else ""
                replaces_cfg = bool(self.config.token) and persisted_hash == self._token_fingerprint(self.config.token)
                cfg_authoritative = bool(self.config.token) and self._token == self.config.token and not replaces_cfg
                if persisted_token and persisted_token != self._token and not cfg_authoritative:
                    return
            data = {"token": self._token, "get_updates_buf": self._get_updates_buf,
                "context_tokens": self._context_tokens, "typing_tickets": self._typing_tickets,
                "base_url": self.config.base_url}
            if self._replaced_config_token_hash:
                data[_REPLACED_CONFIG_TOKEN_HASH_KEY] = self._replaced_config_token_hash
            state_file.write_text(json.dumps(data, ensure_ascii=False))

    def _commit_account(self, *, token: str, base_url: str) -> None:
        self._token, self._auth_required = token, False
        self._replaced_config_token_hash = (self._token_fingerprint(self.config.token)
            if self.config.token and self.config.token != token else "")
        if base_url:
            self.config.base_url = base_url
        self._save_state(force=True)
        # With only account.json updated, enabling in the WebUI can overwrite the new token.
        from nanobot.config.loader import get_config_path, load_config, save_config
        try:
            full_config = load_config()
            section = getattr(full_config.channels, "weixin", None)
            values = (section.model_dump(mode="json", by_alias=True) if section is not None and hasattr(section, "model_dump")
                else dict(cast(dict[str, Any], section)) if isinstance(section, dict) else {})
            values["token"] = token
            if base_url:
                values["baseUrl"] = base_url
            setattr(full_config.channels, "weixin", values)
            save_config(full_config, get_config_path())
        except Exception:
            self.logger.exception("Failed to persist WeChat credentials to config.json")

    def _make_headers(self, *, auth: bool = True) -> dict[str, str]:
        # openclaw-weixin v2.4.6 api.ts encodes decimal digits, not the four random bytes.
        uin = base64.b64encode(str(int.from_bytes(os.urandom(4), "big")).encode()).decode()
        headers = {"X-WECHAT-UIN": uin, "Content-Type": "application/json", "AuthorizationType": "ilink_bot_token",
            "iLink-App-Id": ILINK_APP_ID, "iLink-App-ClientVersion": str(ILINK_APP_CLIENT_VERSION)}
        if auth and self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        if self.config.route_tag is not None and (rt := str(self.config.route_tag).strip()):
            headers["SKRouteTag"] = rt
        return headers

    @staticmethod
    def _is_retryable_http_status(status_code: int) -> bool: return status_code in _RETRYABLE_HTTP_STATUS_CODES or status_code >= 500

    @staticmethod
    def _response_int(data: dict[str, Any], key: str) -> int:
        if isinstance(value := data.get(key, 0), bool | int):
            return int(value)
        try:
            return int(str(value or "0"))
        except ValueError:
            return 0

    @classmethod
    def _raise_for_api_error(cls, endpoint: str, data: dict[str, Any]) -> None:
        ret, errcode = cls._response_int(data, "ret"), cls._response_int(data, "errcode")
        if ret == 0 and errcode == 0:
            return
        errmsg = str(data.get("errmsg", "") or "")
        if ERRCODE_CONTEXT_RESTRICTED in {ret, errcode}:
            raise WeixinQuotaError(endpoint, ret=ret, errcode=errcode,
                errmsg=errmsg or "context token expired, quota exhausted, or sending restricted")
        if ERRCODE_STALE_TOKEN in {ret, errcode}:
            raise WeixinAuthError(endpoint, ret=ret, errcode=errcode,
                errmsg=errmsg or "bot token is stale; scan a new QR code")
        raise WeixinAPIError(endpoint, ret=ret, errcode=errcode, errmsg=errmsg)

    async def _request_json(self, method: str, url: str, *, endpoint: str, params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None, headers: dict[str, str]) -> dict[str, Any]:
        assert self._client is not None
        timeout = (self._next_poll_timeout_s + 10 if endpoint.endswith("getupdates")
            else DEFAULT_CONFIG_TIMEOUT_S if endpoint.endswith(("getconfig", "sendtyping", "notifystart", "notifystop"))
            else QR_POLL_TIMEOUT_S if endpoint.endswith("get_qrcode_status") else DEFAULT_API_TIMEOUT_S)
        try:
            response = await self._client.request(method, url, params=params, json=body, headers=headers, timeout=timeout)
            response.raise_for_status()
            data = response.json()
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            msg = str(exc).lower()
            cat = ("timeout" if isinstance(exc, httpx.TimeoutException)
                else "dns" if any(k in msg for k in ("name or service", "nodename", "getaddrinfo", "dns"))
                else "tls" if any(k in msg for k in ("ssl", "tls", "certificate")) else "tcp")
            self.logger.warning("WeChat request failed endpoint={} category={} error={}", endpoint, cat, type(exc).__name__)
            raise
        except httpx.HTTPStatusError as exc:
            self.logger.warning("WeChat request failed endpoint={} category=http status={}", endpoint, exc.response.status_code)
            raise
        except (json.JSONDecodeError, ValueError) as exc:
            raise WeixinAPIError(endpoint, errmsg="server returned invalid JSON", retryable=True) from exc
        if not isinstance(data, dict):
            raise WeixinAPIError(endpoint, errmsg="server returned a non-object JSON payload", retryable=True)
        return cast(dict[str, Any], data)

    async def _api_get_with_base(self, *, base_url: str, endpoint: str,
        params: dict[str, Any] | None = None, auth: bool = True) -> dict[str, Any]:
        assert self._client is not None
        return await self._request_json("GET", f"{base_url.rstrip('/')}/{endpoint}", endpoint=endpoint,
            params=params, headers=self._make_headers(auth=auth))

    async def _api_post(self, endpoint: str, body: dict[str, Any] | None = None, *, auth: bool = True,
        include_base_info: bool = True) -> dict[str, Any]:
        assert self._client is not None
        payload = dict(body or {})
        if include_base_info and "base_info" not in payload:
            payload["base_info"] = BASE_INFO
        return await self._request_json("POST", f"{self.config.base_url}/{endpoint}", endpoint=endpoint,
            body=payload, headers=self._make_headers(auth=auth))

    async def _fetch_qr_code(self, *, force: bool = False) -> tuple[str, str]:
        local_tokens: list[str] = []
        if not force:
            candidates = [self._token, self.config.token]
            state_file = self._get_state_dir() / "account.json"
            if state_file.exists():
                with suppress(Exception):
                    if isinstance(persisted := json.loads(state_file.read_text()), dict):
                        candidates.append(str(cast(dict[str, Any], persisted).get("token", "") or ""))
            for c in candidates:
                if (tok := str(c or "").strip()) and tok not in local_tokens:
                    local_tokens.append(tok)
                    if len(local_tokens) >= 10:
                        break
        data = await self._api_post("ilink/bot/get_bot_qrcode?bot_type=3",
            {"local_token_list": local_tokens}, auth=False, include_base_info=False)
        if local_tokens and ERRCODE_INVALID_ARGUMENT in {self._response_int(data, "ret"), self._response_int(data, "errcode")}:
            self.logger.info("WeChat rejected saved login credentials; retrying QR login without them")
            data = await self._api_post("ilink/bot/get_bot_qrcode?bot_type=3", {"local_token_list": []},
                auth=False, include_base_info=False)
        self._raise_for_api_error("get_bot_qrcode", data)
        if not (qrcode_id := cast(str, data.get("qrcode", ""))):
            raise RuntimeError(f"Failed to get QR code from WeChat API: {data}")
        return qrcode_id, (cast(str, data.get("qrcode_img_content", "")) or qrcode_id)

    async def _qr_login(self, *, force: bool = False) -> bool:
        try:
            refresh_count, current_poll_base_url, verify_code = 0, self.config.base_url, ""
            qrcode_id, scan_url = await self._fetch_qr_code(force=force)
            self._print_qr_code(scan_url)
            while self._running:
                try:
                    status_data = await self._api_get_with_base(base_url=current_poll_base_url,
                        endpoint="ilink/bot/get_qrcode_status", params={"qrcode": qrcode_id,
                        **({"verify_code": verify_code} if verify_code else {})}, auth=False)
                except Exception as e:
                    if self._is_retryable_qr_poll_error(e):
                        await asyncio.sleep(1)
                        continue
                    raise
                if not isinstance(cast(object, status_data), dict):
                    await asyncio.sleep(1)
                    continue
                if (status := status_data.get("status", "")) == "confirmed":
                    if token := status_data.get("bot_token", ""):
                        self._commit_account(token=token, base_url=status_data.get("baseurl", ""))
                        self.logger.info("login successful! bot_id={} user_id={}",
                            status_data.get("ilink_bot_id", ""), status_data.get("ilink_user_id", ""))
                        return True
                    self.logger.error("Login confirmed but no bot_token in response")
                    return False
                elif status == "scaned_but_redirect":
                    if rh := str(status_data.get("redirect_host", "") or "").strip():
                        current_poll_base_url = rh if rh.startswith(("http://", "https://")) else f"https://{rh}"
                elif status == "need_verifycode":
                    prompt = ("The previous code did not match. Enter the number shown in WeChat: "
                        if verify_code else "Enter the number shown in WeChat to continue: ")
                    verify_code = (await asyncio.to_thread(input, prompt)).strip()
                    continue
                elif status in ("verify_code_blocked", "expired"):
                    verify_code = ""
                    refresh_count += 1
                    if refresh_count > MAX_QR_REFRESH_COUNT:
                        if status == "expired":
                            self.logger.warning("QR code expired too many times ({}/{}), giving up.",
                                refresh_count - 1, MAX_QR_REFRESH_COUNT)
                        else:
                            self.logger.warning("WeChat verification failed too many times")
                        return False
                    qrcode_id, scan_url = await self._fetch_qr_code(force=force)
                    current_poll_base_url = self.config.base_url
                    self._print_qr_code(scan_url)
                    continue
                elif status == "binded_redirect":
                    if force:
                        self.logger.error("Forced WeChat login returned an existing binding without new credentials")
                        return False
                    if self._token or self._load_state():
                        self.logger.info("WeChat account is already connected")
                        return True
                    self.logger.error("WeChat reports an existing binding but no local credentials were found")
                    return False
                await asyncio.sleep(1)
        except Exception:
            self.logger.exception("QR login failed")
        return False

    @staticmethod
    def _is_retryable_qr_poll_error(err: Exception) -> bool:
        if isinstance(err, httpx.TimeoutException | httpx.TransportError):
            return True
        if isinstance(err, httpx.HTTPStatusError):
            code = err.response.status_code if cast(object, err.response) is not None else 0
            return WeixinChannel._is_retryable_http_status(code)
        return False

    @property
    def connect_base_url(self) -> str: return self.config.base_url

    def connect_reset_pending_credentials(self) -> None:
        self._token = ""
        self._get_updates_buf = ""

    def connect_load_state(self) -> bool: return self._load_state()

    def connect_open_client(self) -> None:
        self._client = self._new_http_client(httpx.Timeout(60, connect=30))
        self._running = True

    async def connect_fetch_qr_code(self, *, force: bool = False) -> tuple[str, str]: return await self._fetch_qr_code(force=force)

    async def connect_poll_qr_code(self, *, base_url: str, qrcode_id: str, verify_code: str = "") -> dict[str, Any]:
        return await self._api_get_with_base(base_url=base_url, endpoint="ilink/bot/get_qrcode_status",
            params={"qrcode": qrcode_id, **({"verify_code": verify_code} if verify_code else {})}, auth=False)

    def connect_poll_error_is_retryable(self, err: Exception) -> bool: return self._is_retryable_qr_poll_error(err)
    def connect_commit_account(self, *, token: str, base_url: str) -> None: self._commit_account(token=token, base_url=base_url)

    async def connect_close_client(self) -> None:
        self._running = False
        if self._client is not None:
            with suppress(Exception):
                await self._client.aclose()
            self._client = None

    @staticmethod
    def _print_qr_code(url: str) -> None:
        try:
            import qrcode as qr_lib  # pyright: ignore[reportMissingModuleSource]
            qr = qr_lib.QRCode(border=1)
            qr.add_data(url)
            qr.make(fit=True)
            qr.print_ascii(invert=True)
        except ImportError:
            print(f"\nLogin URL: {url}\n")

    async def login(self, force: bool = False) -> bool:
        if force:
            self._token, self._get_updates_buf = "", ""
        if self._token or (not force and self._load_state()):
            return True
        self._client = self._new_http_client(httpx.Timeout(60, connect=30))
        self._running = True
        try:
            return await self._qr_login(force=force)
        finally:
            self._running = False
            if self._client:
                await self._client.aclose()
                self._client = None

    async def start(self) -> None:
        redirect_lib_logging("httpx", level="WARNING")
        self._running = True
        self._next_poll_timeout_s = self.config.poll_timeout
        self._client = self._new_http_client(httpx.Timeout(self._next_poll_timeout_s + 10, connect=30))
        if self.config.token:
            if not self._load_state(required_replaced_config_token=self.config.token):
                self._token, self._replaced_config_token_hash = self.config.token, ""
        elif not self._load_state():
            if not await self._qr_login():
                self.logger.error("login failed. Run 'nanobot channels login weixin' to authenticate.")
                self._running = False
                return
        await self._notify_lifecycle("start")
        self.logger.info("channel starting with long-poll...")
        consecutive_failures = 0
        while self._running:
            try:
                self._poll_task = asyncio.create_task(self._poll_once())
                await self._poll_task
                consecutive_failures = 0
            except asyncio.CancelledError:
                if not self._running:
                    break
                raise
            except httpx.TimeoutException:
                continue
            except WeixinAuthError:
                self._running = False
                raise
            except Exception:
                if not self._running:
                    break
                self.logger.exception("WeChat poll loop error")
                consecutive_failures += 1
                if consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                    consecutive_failures = 0
                    await asyncio.sleep(BACKOFF_DELAY_S)
                else:
                    await asyncio.sleep(RETRY_DELAY_S)
            finally:
                self._poll_task = None

    async def stop(self) -> None:
        self._running = False
        for state_map in (self._pending_tool_hints, self._stream_buffers, self._stream_sent_counts,
            self._stream_live_disabled, self._reply_run_ids, self._reply_progress_counts):
            state_map.clear()
        if self._poll_task and not self._poll_task.done():
            self._poll_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._poll_task
        self._poll_task = None
        for chat_id in list(self._typing_tasks):
            await self._stop_typing(chat_id, clear_remote=False)
        if self._client:
            await self._notify_lifecycle("stop")
            await self._client.aclose()
            self._client = None
        self._save_state()

    async def _notify_lifecycle(self, action: str) -> None:
        if not self._client or not self._token:
            return
        try:
            self._raise_for_api_error(f"notify{action}", await self._api_post(f"ilink/bot/msg/notify{action}", {}))
        except Exception as exc:
            self.logger.warning("WeChat notify{} failed (ignored): {}", action, exc)

    async def _poll_once(self) -> None:
        data = await self._api_post("ilink/bot/getupdates", {"get_updates_buf": self._get_updates_buf, "base_info": BASE_INFO})
        try:
            self._raise_for_api_error("getupdates", data)
        except WeixinAuthError:
            prev = self._token
            loaded = (self._load_state(required_replaced_config_token=self.config.token) if self.config.token
                else self._load_state())
            if loaded and self._token != prev:
                self._auth_required = False
                self.logger.info("Loaded replacement WeChat credentials after stale-token response")
                await self._notify_lifecycle("start")
                return
            self._token = prev
            self._auth_required = True
            raise WeixinAuthError("getupdates", errcode=ERRCODE_STALE_TOKEN,
                errmsg=("bot token is stale and no replacement credentials were found; " "run 'nanobot channels login weixin --force'")) from None
        if (server_timeout_ms := data.get("longpolling_timeout_ms")) and server_timeout_ms > 0:
            self._next_poll_timeout_s = max(server_timeout_ms // 1000, 5)
        if new_buf := data.get("get_updates_buf", ""):
            self._get_updates_buf = new_buf
            self._save_state()
        for msg in cast(list[dict[str, Any]], data.get("msgs", []) or []):
            try:
                await self._process_message(msg)
            except Exception:
                self.logger.exception("Failed to process WeChat message")

    async def _process_message(self, msg: dict[str, Any]) -> None:
        if msg.get("message_type") == MESSAGE_TYPE_BOT:
            return
        msg_id = (str(msg.get("message_id", "") or msg.get("seq", ""))
            or f"{msg.get('from_user_id', '')}_{msg.get('create_time_ms', '')}")
        if not (from_user_id := (msg.get("from_user_id", "") or "")) or msg_id in self._processed_ids:
            return
        self._processed_ids[msg_id] = None
        while len(self._processed_ids) > 1000:
            self._processed_ids.popitem(last=False)
        ctx_token = msg.get("context_token", "")
        if not self.is_allowed(from_user_id):
            if from_user_id.endswith("@chatroom"):
                await self._handle_message(sender_id=from_user_id, chat_id=from_user_id, content="",
                    metadata={"message_id": msg_id}, is_dm=False)
                return
            if not ctx_token:
                self.logger.warning("Access denied for sender {}; cannot send WeChat pairing code without context_token",
                    from_user_id)
                return
            prev_tok = self._context_tokens.get(from_user_id)
            prev_at = self._context_token_at.get(from_user_id)
            self._context_tokens[from_user_id] = ctx_token
            self._context_token_at[from_user_id] = time.time()
            try:
                await self._handle_message(sender_id=from_user_id, chat_id=from_user_id, content="",
                    metadata={"message_id": msg_id}, is_dm=True)
            finally:
                if prev_tok is not None:
                    self._context_tokens[from_user_id] = prev_tok
                else:
                    self._context_tokens.pop(from_user_id, None)
                if prev_at is not None:
                    self._context_token_at[from_user_id] = prev_at
                else:
                    self._context_token_at.pop(from_user_id, None)
            return
        if ctx_token:
            if ctx_token != self._context_tokens.get(from_user_id, ""):
                self._context_send_counts[ctx_token] = 0
            self._context_tokens[from_user_id] = ctx_token
            self._context_token_at[from_user_id] = time.time()
            self._save_state()
            await self._retry_deferred_messages(from_user_id)
        item_list = cast(list[dict[str, Any]], msg.get("item_list") or [])
        content_parts: list[str] = []
        media_paths: list[str] = []
        has_top_level_downloadable_media = False
        async def _append_media(entry: dict[str, Any], mtype: int, *, top_level: bool) -> None:
            nonlocal has_top_level_downloadable_media
            if mtype == ITEM_VOICE:
                sub = cast(dict[str, Any], entry.get("voice_item") or {})
                if top_level and (vtext := cast(str, sub.get("text", ""))):
                    content_parts.append(f"[voice] {vtext}")
                    return
                if top_level and _has_downloadable_media_locator(sub.get("media")):
                    has_top_level_downloadable_media = True
                if fp := await self._download_media_item(sub, "voice"):
                    tr = await self.transcribe_audio(fp)
                    content_parts.append(f"[voice] {tr}" if tr else f"[voice]\n[Audio: source: {fp}]")
                    media_paths.append(fp)
                elif top_level:
                    content_parts.append("[voice]")
                return
            spec = {ITEM_IMAGE: ("image_item", "image", "Image"), ITEM_FILE: ("file_item", "file", "File"),
                ITEM_VIDEO: ("video_item", "video", "Video")}[mtype]
            sub = cast(dict[str, Any], entry.get(spec[0]) or {})
            if top_level and _has_downloadable_media_locator(sub.get("media")):
                has_top_level_downloadable_media = True
            fname = cast(str, sub.get("file_name", "unknown")) if mtype == ITEM_FILE else None
            tag = f"[file: {fname}]" if mtype == ITEM_FILE else f"[{spec[1]}]"
            if fp := await self._download_media_item(sub, spec[1], fname):
                content_parts.append(f"{tag}\n[{spec[2]}: source: {fp}]")
                media_paths.append(fp)
            elif top_level:
                content_parts.append(tag)
        for item in item_list:
            if (item_type := item.get("type", 0)) == ITEM_TEXT:
                if text := cast(str, cast(dict[str, Any], item.get("text_item") or {}).get("text", "")):
                    ref = cast(dict[str, Any] | None, item.get("ref_msg"))
                    ref_item = cast(dict[str, Any] | None, ref.get("message_item")) if ref else None
                    if ref and not (ref_item and ref_item.get("type", 0) in (ITEM_IMAGE, ITEM_VOICE, ITEM_FILE, ITEM_VIDEO)):
                        rparts = [p for p in (cast(str, ref["title"]) if ref.get("title") else "", cast(str,
                            cast(dict[str, Any], ref_item.get("text_item") or {}).get("text",
                            "")) if ref_item else "") if p]
                        content_parts.append(f"[引用: {' | '.join(rparts)}]\n{text}" if rparts else text)
                    else:
                        content_parts.append(text)
            elif item_type in (ITEM_IMAGE, ITEM_VOICE, ITEM_FILE, ITEM_VIDEO):
                await _append_media(item, item_type, top_level=True)
        if not media_paths and not has_top_level_downloadable_media:
            ref_media = next((cand for item in item_list if item.get("type", 0) == ITEM_TEXT
                if (cand := cast(dict[str, Any], cast(dict[str, Any], item.get("ref_msg") or {}).get("message_item") or {})).get("type", 0)
                in (ITEM_IMAGE, ITEM_VOICE, ITEM_FILE, ITEM_VIDEO)), None)
            if ref_media:
                await _append_media(ref_media, ref_media.get("type", 0), top_level=False)
        if not (content := "\n".join(content_parts)):
            return
        self.logger.info("inbound: from={} items={} bodyLen={}", from_user_id,
            ",".join(str(i.get("type", 0)) for i in item_list), len(content))
        await self._start_typing(from_user_id, ctx_token)
        await self._handle_message(sender_id=from_user_id, chat_id=from_user_id, content=content,
            media=media_paths or None, metadata={"message_id": msg_id})

    async def _download_media_item(self, typed_item: dict[str, Any], media_type: str,
        filename: str | None = None) -> str | None:
        try:
            media = cast(dict[str, Any], typed_item.get("media") or {})
            encrypt_query_param = str(media.get("encrypt_query_param", "") or "")
            full_url = str(media.get("full_url", "") or "").strip()
            if not encrypt_query_param and not full_url:
                return None
            raw_hex = cast(str, typed_item.get("aeskey", ""))
            aes_key_b64 = (base64.b64encode(bytes.fromhex(raw_hex)).decode() if raw_hex
                else cast(str, media.get("aes_key", "")))
            # Only images may arrive unencrypted in iLink (openclaw-weixin media-download.ts).
            if media_type != "image" and not aes_key_b64:
                return None
            fallback_url = (f"{self.config.cdn_base_url}/download?encrypted_query_param={quote(encrypt_query_param)}"
                if encrypt_query_param else "")
            candidates = ([("full_url", full_url)] if full_url else []) + (
                [("encrypt_query_param", fallback_url)] if fallback_url and fallback_url != full_url else [])
            data = b""
            async with self._new_media_http_client() as media_client:
                for idx, (download_source, cdn_url) in enumerate(candidates):
                    try:
                        async with open_redirected_get(media_client, cdn_url, check_target=None) as (resp, _chain):
                            resp.raise_for_status()
                            chunks: list[bytes] = []
                            total = 0
                            async for chunk in resp.aiter_bytes():
                                if not chunk:
                                    continue
                                total += len(chunk)
                                if total > WEIXIN_MAX_MEDIA_DOWNLOAD_BYTES:
                                    self.logger.warning("media download exceeded max bytes ({}) for type={}",
                                        WEIXIN_MAX_MEDIA_DOWNLOAD_BYTES, media_type)
                                    return None
                                chunks.append(chunk)
                            data = b"".join(chunks)
                        break
                    except (UnsafeURLRequestError, RedirectLimitError) as e:
                        self.logger.warning("media download URL blocked: type={} err={}", media_type, e)
                        return None
                    except Exception as e:
                        if download_source == "full_url" and idx + 1 < len(candidates) and self._is_retryable_qr_poll_error(e):
                            self.logger.warning("media download failed via full_url, falling back to encrypt_query_param: type={} err={}",
                                media_type, e)
                            continue
                        raise
            if aes_key_b64 and data:
                data = _decrypt_aes_ecb(data, aes_key_b64)
            if not data:
                return None
            ext = {"image": ".jpg", "voice": ".silk", "video": ".mp4", "file": ""}.get(media_type, "")
            if not filename:
                filename = f"{media_type}_{int(time.time())}_{abs(hash(encrypt_query_param or full_url)) % 100000}{ext}"
            raw_name = str(filename).replace("\x00", "")
            safe_name = safe_filename(Path(raw_name).name or raw_name)
            if not safe_name or safe_name in (".", ".."):
                safe_name = f"{media_type}_{int(time.time())}{ext}"
            return str(await asyncio.to_thread(write_bytes_unique, Path(get_media_dir("weixin")).resolve(), safe_name, data))
        except Exception:
            self.logger.exception("Error downloading media")
            return None

    @staticmethod
    def _delivery_id(msg: OutboundMessage) -> str:
        if isinstance(existing := msg.metadata.get("_weixin_delivery_id"), str) and existing:
            return existing
        delivery_id = uuid.uuid4().hex
        msg.metadata["_weixin_delivery_id"] = delivery_id
        return delivery_id

    @staticmethod
    def _part_client_id(delivery_id: str, part: str) -> str: return f"nanobot-{hashlib.sha256(f'{delivery_id}:{part}'.encode()).hexdigest()[:20]}"

    async def _send_text_part(self, to_user_id: str, text: str, context_token: str, *, client_id: str,
        run_id: str = "", reserve_budget: int = 0) -> None:
        token = _SEND_OPTIONS.set(_SendOptions(client_id=client_id, run_id=run_id, reserve_budget=reserve_budget))
        try:
            await self._send_text(to_user_id, text, context_token)
        finally:
            _SEND_OPTIONS.reset(token)

    async def _send_media_part(self, to_user_id: str, media_path: str, context_token: str, *,
        client_id: str, file_key: str, aes_key_raw: bytes, run_id: str = "") -> None:
        token = _SEND_OPTIONS.set(_SendOptions(client_id=client_id, run_id=run_id, file_key=file_key, aes_key_raw=aes_key_raw))
        try:
            await self._send_media_file(to_user_id, media_path, context_token)
        finally:
            _SEND_OPTIONS.reset(token)

    def _ensure_context_budget(self, context_token: str, *, reserve: int = 0) -> None:
        if self._context_send_counts.get(context_token, 0) + 1 + reserve <= self.config.context_message_budget:
            return
        raise WeixinQuotaError("sendmessage", ret=ERRCODE_CONTEXT_RESTRICTED, errmsg=(
            "local safety budget exhausted for this context token; wait for the user to send another message"))

    def _record_context_send(self, context_token: str) -> None:
        if context_token:
            self._context_send_counts[context_token] = self._context_send_counts.get(context_token, 0) + 1

    async def _retry_deferred_messages(self, chat_id: str) -> None:
        if not (pending := self._deferred_outbound.get(chat_id)):
            return
        self.logger.info("Retrying {} deferred WeChat delivery item(s) after a fresh inbound message", len(pending))
        for delivery_id, msg in list(pending.items()):
            try:
                await self.send(msg)
            except WeixinQuotaError:
                break
            except Exception:
                self.logger.exception("Deferred WeChat delivery {} failed and will not be retried automatically", delivery_id)
                pending.pop(delivery_id, None)
                self._delivery_states.pop(delivery_id, None)
            else:
                pending.pop(delivery_id, None)
                if isinstance(stream_buffer_key := msg.metadata.get("_weixin_stream_buffer_key"), str):
                    self._clear_stream_state(stream_buffer_key, chat_id=chat_id)
        if not pending:
            self._deferred_outbound.pop(chat_id, None)

    async def _get_typing_ticket(self, user_id: str, context_token: str = "") -> str:
        now = time.time()
        entry = self._typing_tickets.get(user_id)
        if entry and now < float(entry.get("next_fetch_at", 0)):
            return str(entry.get("ticket", "") or "")
        data = await self._api_post("ilink/bot/getconfig",
            {"ilink_user_id": user_id, "context_token": context_token or None, "base_info": BASE_INFO})
        if self._response_int(data, "ret") == 0 and self._response_int(data, "errcode") == 0:
            ticket = str(data.get("typing_ticket", "") or "")
            self._typing_tickets[user_id] = {"ticket": ticket, "ever_succeeded": True,
                "next_fetch_at": now + random.random() * TYPING_TICKET_TTL_S,
                "retry_delay_s": CONFIG_CACHE_INITIAL_RETRY_S}
            return ticket
        if entry:
            next_delay = min(float(entry.get("retry_delay_s", CONFIG_CACHE_INITIAL_RETRY_S)) * 2, CONFIG_CACHE_MAX_RETRY_S)
            entry["next_fetch_at"], entry["retry_delay_s"] = now + next_delay, next_delay
            return str(entry.get("ticket", "") or "")
        self._typing_tickets[user_id] = {"ticket": "", "ever_succeeded": False,
            "next_fetch_at": now + CONFIG_CACHE_INITIAL_RETRY_S, "retry_delay_s": CONFIG_CACHE_INITIAL_RETRY_S}
        return ""

    async def _refresh_context_token_if_stale(self, chat_id: str, context_token: str) -> str:
        if not context_token or (age := (now := time.time()) - self._context_token_at.get(chat_id, 0)) < CONTEXT_TOKEN_MAX_AGE_S:
            return context_token
        self.logger.debug("WeChat context_token for {} is {:.0f}s old; refreshing via getconfig", chat_id, age)
        try:
            data = await self._api_post("ilink/bot/getconfig",
                {"ilink_user_id": chat_id, "context_token": context_token, "base_info": BASE_INFO})
        except Exception as e:
            self.logger.warning("WeChat getconfig failed for {}: {}", chat_id, e)
            return context_token
        if self._response_int(data, "ret") != 0 or self._response_int(data, "errcode") != 0:
            self.logger.warning("WeChat getconfig returned ret={} errcode={} for {}: {}",
                data.get("ret"), data.get("errcode"), chat_id, data.get("errmsg", ""))
            return context_token
        if (new_token := str(data.get("context_token", "") or "")) and new_token != context_token:
            self.logger.info("WeChat context_token refreshed for {} (age {:.0f}s -> fresh)", chat_id, age)
            self._context_tokens[chat_id], self._context_token_at[chat_id] = new_token, now
            self._save_state()
            return new_token
        return context_token

    async def _flush_tool_hints(self, chat_id: str) -> None:
        if not (hints := self._pending_tool_hints.pop(chat_id, None)):
            return
        self.logger.info("Flushing {} buffered tool hint(s) for {}", len(hints), chat_id)
        ctx_token = await self._refresh_context_token_if_stale(chat_id, self._context_tokens.get(chat_id, ""))
        if not ctx_token:
            self.logger.warning("Dropped {} buffered tool hint(s) for {}: no context_token", len(hints), chat_id)
            return
        try:
            await self._send_text(chat_id, "\n\n".join(hints), ctx_token)
        except Exception:
            self.logger.exception("Failed to flush buffered tool hints for {}", chat_id)

    async def _send_typing(self, user_id: str, typing_ticket: str, status: int) -> None:
        if typing_ticket:
            data = await self._api_post("ilink/bot/sendtyping",
                {"ilink_user_id": user_id, "typing_ticket": typing_ticket, "status": status, "base_info": BASE_INFO})
            self._raise_for_api_error("sendtyping", data)

    async def _typing_keepalive_loop(self, user_id: str, typing_ticket: str, stop_event: asyncio.Event) -> None:
        while not stop_event.is_set():
            await asyncio.sleep(TYPING_KEEPALIVE_INTERVAL_S)
            if stop_event.is_set():
                break
            with suppress(Exception):
                await self._send_typing(user_id, typing_ticket, TYPING_STATUS_TYPING)

    async def _send_message_item(self, to_user_id: str, item: dict[str, Any], context_token: str, *,
        client_id: str, run_id: str = "", reserve_budget: int = 0) -> None:
        self._ensure_context_budget(context_token, reserve=reserve_budget)
        weixin_msg: dict[str, Any] = {"from_user_id": "", "to_user_id": to_user_id, "client_id": client_id,
            "message_type": MESSAGE_TYPE_BOT, "message_state": MESSAGE_STATE_FINISH, "item_list": [item],
            "context_token": context_token, **({"run_id": run_id} if run_id else {})}
        self._raise_for_api_error("sendmessage", await self._api_post("ilink/bot/sendmessage", {"msg": weixin_msg}))
        self._record_context_send(context_token)

    def prepare_tool_events(self, msg: OutboundMessage) -> OutboundMessage: return msg if self.config.reply_progress_messages else super().prepare_tool_events(msg)

    async def send(self, msg: OutboundMessage) -> None:
        event = getattr(msg, "event", None)
        if isinstance(event, ContextCompactionEvent) and not (event.notify or self.show_compaction_notices):
            return
        if not self._client or not self._token:
            raise ChannelNotReadyError("WeChat client not initialized or not authenticated")
        if self._auth_required:
            raise WeixinAuthError("sendmessage", errcode=ERRCODE_STALE_TOKEN,
                errmsg="bot token is stale; run 'nanobot channels login weixin --force'")
        delivery_id = self._delivery_id(msg)
        if (delivery_state := self._delivery_states.get(delivery_id)) is None:
            delivery_state = _DeliveryState()
            self._delivery_states[delivery_id] = delivery_state
            while len(self._delivery_states) > 256:
                self._delivery_states.popitem(last=False)
        else:
            self._delivery_states.move_to_end(delivery_id)
        progress_event = event if isinstance(event, ProgressEvent) else None
        is_progress = progress_event is not None
        if progress_event and progress_event.tool_events and self.config.reply_progress_messages:
            if not (ctx_token := self._context_tokens.get(msg.chat_id, "")):
                self.logger.warning("Dropped structured WeChat progress for {}: no context_token", msg.chat_id)
            else:
                run_id = self._reply_run_ids.setdefault(msg.chat_id, uuid.uuid4().hex)
                sent = self._reply_progress_counts.get(msg.chat_id, 0)
                for te in progress_event.tool_events:
                    if sent >= self.config.reply_progress_max_messages:
                        break
                    if (phase := str(te.get("phase", "") or "")) not in {"start", "end", "error"}:
                        continue
                    call_id, tool_name = str(te.get("call_id", "") or ""), str(te.get("name", "") or "tool")
                    if (part := f"progress:{phase}:{call_id or tool_name}") in delivery_state.completed_parts:
                        continue
                    is_start = phase == "start"
                    item: dict[str, Any] = {"type": ITEM_TOOL_CALL_START if is_start else ITEM_TOOL_CALL_RESULT,
                        "create_time_ms": int(time.time() * 1000), "is_completed": not is_start,
                        ("tool_call_start_item" if is_start else "tool_call_result_item"): {"tool_name": tool_name,
                        "tool_call_id": call_id or None,
                        **({} if is_start else {"status": "completed" if phase == "end" else "failed"})}}
                    await self._send_message_item(msg.chat_id, item, ctx_token,
                        client_id=self._part_client_id(delivery_id, part), run_id=run_id, reserve_budget=1)
                    delivery_state.completed_parts.add(part)
                    sent += 1
                self._reply_progress_counts[msg.chat_id] = sent
            self._delivery_states.pop(delivery_id, None)
            return
        if progress_event and progress_event.tool_hint:
            if self.send_tool_hints:
                self._pending_tool_hints.setdefault(msg.chat_id, []).append(msg.content)
                self.logger.debug("Buffered tool hint for {} (count={})", msg.chat_id,
                    len(self._pending_tool_hints[msg.chat_id]))
            self._delivery_states.pop(delivery_id, None)
            return
        if progress_event and (progress_event.reasoning_delta or progress_event.reasoning):
            self.logger.debug("Dropped invisible reasoning delta for {}", msg.chat_id)
            self._delivery_states.pop(delivery_id, None)
            return
        content = msg.content.strip()
        if is_progress and not content and not (msg.media or []):
            self.logger.debug("Skipped empty progress message for {} (no visible content)", msg.chat_id)
            self._delivery_states.pop(delivery_id, None)
            return
        typing_ticket, typing_keepalive_stop = "", asyncio.Event()
        typing_keepalive_task: asyncio.Task[None] | None = None
        completed = False
        try:
            await self._flush_tool_hints(msg.chat_id)
            if not is_progress:
                await self._stop_typing(msg.chat_id, clear_remote=True)
            ctx_token = await self._refresh_context_token_if_stale(msg.chat_id, self._context_tokens.get(msg.chat_id, ""))
            if not ctx_token:
                raise WeixinQuotaError("sendmessage", ret=ERRCODE_CONTEXT_RESTRICTED,
                    errmsg=f"context_token missing for chat_id={msg.chat_id}")
            with suppress(Exception):
                typing_ticket = await self._get_typing_ticket(msg.chat_id, ctx_token)
            if typing_ticket:
                with suppress(Exception):
                    await self._send_typing(msg.chat_id, typing_ticket, TYPING_STATUS_TYPING)
                typing_keepalive_task = asyncio.create_task(self._typing_keepalive_loop(msg.chat_id,
                    typing_ticket, typing_keepalive_stop))
            run_id = self._reply_run_ids.get(msg.chat_id, "")
            for media_index, media_path in enumerate(msg.media or []):
                if (media_part := f"media:{media_index}") in delivery_state.completed_parts:
                    continue
                try:
                    aes_key_raw = delivery_state.media_aes_keys.setdefault(media_part, os.urandom(16))
                    await self._send_media_part(msg.chat_id, media_path, ctx_token,
                        client_id=self._part_client_id(delivery_id, media_part),
                        file_key=hashlib.sha256(f"{delivery_id}:{media_part}:file".encode()).hexdigest()[:32],
                        aes_key_raw=aes_key_raw, run_id=run_id)
                except (httpx.TimeoutException, httpx.TransportError):
                    self.logger.opt(exception=True).warning("Network error sending media {}", media_path)
                    raise
                except WeixinQuotaError:
                    raise
                except WeixinAuthError:
                    self._auth_required = True
                    raise
                except Exception as exc:
                    if isinstance(exc, httpx.HTTPStatusError):
                        code = exc.response.status_code if cast(object, exc.response) is not None else 0
                        if self._is_retryable_http_status(code):
                            self.logger.exception("Server error ({} {}) sending media {}", code,
                                exc.response.reason_phrase if cast(object, exc.response) is not None else "", media_path)
                            raise
                    self.logger.exception("WeChat rejected media {}" if isinstance(exc, WeixinAPIError)
                        else "Failed to send media {}", media_path)
                    await self._send_text_part(msg.chat_id, f"[Failed to send: {Path(media_path).name}]", ctx_token,
                        client_id=self._part_client_id(delivery_id, f"{media_part}:fallback"), run_id=run_id)
                delivery_state.completed_parts.add(media_part)
            for chunk_index, chunk in enumerate(split_weixin_message(content)):
                if (text_part := f"text:{chunk_index}") in delivery_state.completed_parts:
                    continue
                await self._send_text_part(msg.chat_id, chunk, ctx_token,
                    client_id=self._part_client_id(delivery_id, text_part), run_id=run_id)
                delivery_state.completed_parts.add(text_part)
            completed = True
        except WeixinQuotaError as error:
            if msg.delivery_id is not None:
                if not delivery_state.completed_parts:
                    raise ChannelNotReadyError("WeChat needs a fresh inbound context") from error
                raise
            if not is_progress:
                pending = self._deferred_outbound.setdefault(msg.chat_id, OrderedDict())
                pending[delivery_id] = msg
                pending.move_to_end(delivery_id)
                while len(pending) > MAX_DEFERRED_MESSAGES_PER_CHAT:
                    dropped_id, _ = pending.popitem(last=False)
                    self._delivery_states.pop(dropped_id, None)
                    self.logger.warning("Dropped oldest deferred WeChat delivery for {} after queue reached {} items",
                        msg.chat_id, MAX_DEFERRED_MESSAGES_PER_CHAT)
                self.logger.warning("Deferred WeChat reply for {} until a fresh inbound context is available", msg.chat_id)
            raise
        except WeixinAuthError:
            self._auth_required = True
            raise
        except Exception:
            self.logger.exception("Error sending message")
            raise
        finally:
            if typing_keepalive_task:
                typing_keepalive_stop.set()
                typing_keepalive_task.cancel()
                with suppress(asyncio.CancelledError):
                    await typing_keepalive_task
            if typing_ticket and not is_progress:
                with suppress(Exception):
                    await self._send_typing(msg.chat_id, typing_ticket, TYPING_STATUS_CANCEL)
            if completed:
                self._delivery_states.pop(delivery_id, None)
                if not is_progress:
                    self._reply_run_ids.pop(msg.chat_id, None)
                    self._reply_progress_counts.pop(msg.chat_id, None)

    async def send_delta(self, chat_id: str, delta: str, metadata: dict[str, Any] | None = None, *,
        stream_id: str | None = None, stream_end: bool = False, resuming: bool = False,
        merge_next: bool = False) -> None:
        buffer_key = stream_id or chat_id
        if stream_end and merge_next:
            if delta:
                self._stream_buffers.setdefault(buffer_key, []).append(delta)
            return
        if delta and not stream_end:
            previous_parts = list(self._stream_buffers.get(buffer_key, []))
            self._stream_buffers.setdefault(buffer_key, []).append(delta)
            try:
                if (self.config.block_streaming and buffer_key not in self._stream_live_disabled
                    and (sent := self._stream_sent_counts.get(buffer_key, 0)) < self.config.block_streaming_max_messages - 1
                    and len(buffered := "".join(self._stream_buffers.get(buffer_key, []))) >= self.config.block_streaming_min_chars
                    and (ctx := await self._refresh_context_token_if_stale(chat_id, self._context_tokens.get(chat_id, "")))
                    and (chunks := split_weixin_message(buffered, self.config.block_streaming_min_chars))):
                    try:
                        await self._send_text_part(chat_id, chunks[0], ctx,
                            client_id=self._part_client_id(f"stream-{buffer_key}", f"block:{sent}"),
                            run_id=self._reply_run_ids.setdefault(chat_id, uuid.uuid4().hex), reserve_budget=1)
                    except WeixinQuotaError:
                        self._stream_live_disabled.add(buffer_key)
                        self.logger.warning("Disabled live WeChat blocks for {} after context quota rejection", chat_id)
                    else:
                        remainder = "\n".join(chunks[1:])
                        self._stream_buffers[buffer_key] = [remainder] if remainder else []
                        self._stream_sent_counts[buffer_key] = sent + 1
            except Exception:
                self._stream_buffers[buffer_key] = previous_parts
                raise
        if not stream_end:
            return
        if full := ("".join(self._stream_buffers.get(buffer_key, [])) + (delta or "")).strip():
            await self.send(OutboundMessage(channel=self.name, chat_id=chat_id, content=full, metadata={
                "_weixin_delivery_id": f"stream-{buffer_key}", "_weixin_stream_buffer_key": buffer_key}))
        else:
            await self._flush_tool_hints(chat_id)
        self._clear_stream_state(buffer_key, chat_id=chat_id)

    def _clear_stream_state(self, buffer_key: str, *, chat_id: str = "") -> None:
        self._stream_buffers.pop(buffer_key, None)
        self._stream_sent_counts.pop(buffer_key, None)
        self._stream_live_disabled.discard(buffer_key)
        if chat_id:
            self._reply_run_ids.pop(chat_id, None)
            self._reply_progress_counts.pop(chat_id, None)

    async def _start_typing(self, chat_id: str, context_token: str = "") -> None:
        if not self._client or not self._token or not chat_id:
            return
        await self._stop_typing(chat_id, clear_remote=False)
        try:
            if not (ticket := await self._get_typing_ticket(chat_id, context_token)):
                return
            await self._send_typing(chat_id, ticket, TYPING_STATUS_TYPING)
        except Exception as e:
            self.logger.debug("typing indicator start failed for {}: {}", chat_id, e)
            return
        stop_event = asyncio.Event()
        task = asyncio.create_task(self._typing_keepalive_loop(chat_id, ticket, stop_event))
        task._typing_stop_event = stop_event  # type: ignore[attr-defined]
        self._typing_tasks[chat_id] = task

    async def _stop_typing(self, chat_id: str, *, clear_remote: bool) -> None:
        if (task := self._typing_tasks.pop(chat_id, None)) and not task.done():
            if stop_event := getattr(task, "_typing_stop_event", None):
                stop_event.set()
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        if not clear_remote:
            return
        entry = self._typing_tickets.get(chat_id)
        if not (ticket := (str(entry.get("ticket", "") or "") if isinstance(entry, dict) else "")):
            return
        try:
            await self._send_typing(chat_id, ticket, TYPING_STATUS_CANCEL)
        except Exception as e:
            self.logger.debug("typing clear failed for {}: {}", chat_id, e)

    async def _send_text(self, to_user_id: str, text: str, context_token: str) -> None:
        options = _SEND_OPTIONS.get()
        self._ensure_context_budget(context_token, reserve=options.reserve_budget if options else 0)
        client_id = (options.client_id if options else None) or f"nanobot-{uuid.uuid4().hex[:12]}"
        item_list = [{"type": ITEM_TEXT, "text_item": {"text": text}}] if text else []
        weixin_msg: dict[str, Any] = {"from_user_id": "", "to_user_id": to_user_id, "client_id": client_id,
            "message_type": MESSAGE_TYPE_BOT, "message_state": MESSAGE_STATE_FINISH,
            **{k: v for k, v in (("item_list", item_list), ("context_token", context_token),
                ("run_id", options.run_id if options else "")) if v}}
        data = await self._api_post("ilink/bot/sendmessage", {"msg": weixin_msg, "base_info": BASE_INFO})
        self._raise_for_api_error("sendmessage", data)
        self._record_context_send(context_token)

    async def _send_media_file(self, to_user_id: str, media_path: str, context_token: str) -> None:
        p = Path(media_path)
        if not p.is_file():
            raise FileNotFoundError(f"Media file not found: {media_path}")
        self._ensure_context_budget(context_token)
        raw_data = p.read_bytes()
        raw_size, ext = len(raw_data), p.suffix.lower()
        upload_type, item_type, item_key = ((UPLOAD_MEDIA_IMAGE, ITEM_IMAGE,
            "image_item") if ext in _IMAGE_EXTS else (UPLOAD_MEDIA_VIDEO, ITEM_VIDEO,
            "video_item") if ext in _VIDEO_EXTS else (UPLOAD_MEDIA_VOICE, ITEM_VOICE,
            "voice_item") if ext in _VOICE_EXTS else (UPLOAD_MEDIA_FILE, ITEM_FILE, "file_item"))
        options = _SEND_OPTIONS.get()
        aes_key_raw = (options.aes_key_raw if options else None) or os.urandom(16)
        aes_key_hex, padded_size = aes_key_raw.hex(), ((raw_size + 16) // 16) * 16
        file_key = (options.file_key if options else None) or os.urandom(16).hex()
        assert self._client is not None
        upload_resp = await self._api_post("ilink/bot/getuploadurl", {"filekey": file_key, "media_type": upload_type,
            "to_user_id": to_user_id, "rawsize": raw_size, "rawfilemd5": hashlib.md5(raw_data).hexdigest(),
            "filesize": padded_size, "no_need_thumb": True, "aeskey": aes_key_hex})
        self._raise_for_api_error("getuploadurl", upload_resp)
        upload_full_url = str(upload_resp.get("upload_full_url", "") or "").strip()
        upload_param = str(upload_resp.get("upload_param", "") or "")
        if not upload_full_url and not upload_param:
            raise RuntimeError(f"getuploadurl returned no upload URL (need upload_full_url or upload_param): {upload_resp}")
        encrypted_data = _encrypt_aes_ecb(raw_data, base64.b64encode(aes_key_raw).decode())
        cdn_upload_url = (upload_full_url or
            f"{self.config.cdn_base_url}/upload?encrypted_query_param={quote(upload_param)}&filekey={quote(file_key)}")
        async with self._new_media_http_client() as media_client:
            async with media_client.stream("POST", cdn_upload_url, content=encrypted_data,
                headers={"Content-Type": "application/octet-stream"}) as cdn_resp:
                if cdn_resp.is_redirect:
                    raise UnsafeURLRequestError(f"CDN upload redirect refused: status={cdn_resp.status_code}",
                        request=cdn_resp.request)
                cdn_resp.raise_for_status()
                download_param = cdn_resp.headers.get("x-encrypted-param", "")
        if not download_param:
            raise RuntimeError(f"CDN upload response missing x-encrypted-param header; status={cdn_resp.status_code} headers={dict(cdn_resp.headers)}")
        # CDNMedia expects base64 of the hex text, not the raw key used for the upload.
        media_item: dict[str, Any] = {"media": {"encrypt_query_param": download_param,
            "aes_key": base64.b64encode(aes_key_hex.encode()).decode(), "encrypt_type": 1}}
        if item_type == ITEM_IMAGE:
            media_item["mid_size"] = padded_size
        elif item_type == ITEM_VIDEO:
            media_item["video_size"] = padded_size
        elif item_type == ITEM_FILE:
            media_item.update({"file_name": p.name, "len": str(raw_size)})
        client_id = (options.client_id if options else None) or f"nanobot-{uuid.uuid4().hex[:12]}"
        weixin_msg: dict[str, Any] = {"from_user_id": "", "to_user_id": to_user_id, "client_id": client_id,
            "message_type": MESSAGE_TYPE_BOT, "message_state": MESSAGE_STATE_FINISH,
            "item_list": [{"type": item_type, item_key: media_item}],
            **{k: v for k, v in (("context_token", context_token), ("run_id", options.run_id if options else "")) if v}}
        self._ensure_context_budget(context_token)
        data = await self._api_post("ilink/bot/sendmessage", {"msg": weixin_msg, "base_info": BASE_INFO})
        self._raise_for_api_error("sendmessage", data)
        self._record_context_send(context_token)

def _parse_aes_key(aes_key_b64: str) -> bytes:
    # After base64 decoding, image keys can be raw bytes while file, voice and video keys
    # can still be ASCII hex (openclaw-weixin pic-decrypt.ts, parseAesKey).
    decoded = base64.b64decode(aes_key_b64)
    if len(decoded) == 16:
        return decoded
    if len(decoded) == 32 and re.fullmatch(rb"[0-9a-fA-F]{32}", decoded):
        return bytes.fromhex(decoded.decode("ascii"))
    raise ValueError(f"aes_key must decode to 16 raw bytes or 32-char hex string, got {len(decoded)} bytes")

def _encrypt_aes_ecb(data: bytes, aes_key_b64: str) -> bytes:
    try:
        key = _parse_aes_key(aes_key_b64)
    except Exception as e:
        logger.warning("Failed to parse AES key for encryption, sending raw: {}", e)
        return data
    pad_len = 16 - len(data) % 16
    padded = data + bytes([pad_len] * pad_len)
    with suppress(ImportError):
        from Crypto.Cipher import AES
        return cast(Any, AES).new(key, cast(Any, AES).MODE_ECB).encrypt(padded)
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
        enc = Cipher(algorithms.AES(key), modes.ECB()).encryptor()
        return enc.update(padded) + enc.finalize()
    except ImportError:
        logger.warning("Cannot encrypt media. Run `nanobot plugins enable weixin` to install WeChat support.")
        return data

def _decrypt_aes_ecb(data: bytes, aes_key_b64: str) -> bytes:
    try:
        key = _parse_aes_key(aes_key_b64)
    except Exception as e:
        logger.warning("Failed to parse AES key, returning raw data: {}", e)
        return data
    decrypted: bytes | None = None
    with suppress(ImportError):
        from Crypto.Cipher import AES
        decrypted = cast(Any, AES).new(key, cast(Any, AES).MODE_ECB).decrypt(data)
    if decrypted is None:
        try:
            from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
            dec = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
            decrypted = dec.update(data) + dec.finalize()
        except ImportError:
            logger.warning("Cannot decrypt media. Run `nanobot plugins enable weixin` to install WeChat support.")
            return data
    if not decrypted or len(decrypted) % 16 != 0:
        return decrypted
    pad_len = decrypted[-1]
    return decrypted[:-pad_len] if 1 <= pad_len <= 16 and decrypted[-pad_len:] == bytes([pad_len]) * pad_len else decrypted
