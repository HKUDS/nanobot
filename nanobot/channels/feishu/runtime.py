# pyright: reportMissingModuleSource=false, reportMissingTypeStubs=false

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import re
import threading
import time
import uuid
from collections import OrderedDict
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypedDict, cast
from urllib.parse import urlsplit, urlunsplit

from rich.console import Console
from rich.markup import escape
from rich.panel import Panel
from rich.text import Text

from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRejectedError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import CommandResultEvent, ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.contracts import ChannelInstanceSpec
from nanobot.channels.feishu.config import FeishuConfig, feishu_default_config
from nanobot.channels.feishu.instances import (
    DEFAULT_INSTANCE_ID,
    feishu_app_identity_key,
    feishu_instance_specs,
    runtime_channel_name,
    update_feishu_instance_preserving_shape,
    upsert_feishu_instance,
)
from nanobot.channels.feishu.websocket import get_feishu_ws_runner
from nanobot.command.router import normalize_command_text
from nanobot.config.paths import get_media_dir
from nanobot.events import ContextCompactionEvent
from nanobot.pairing import PAIRING_CODE_META_KEY, clear_channel
from nanobot.utils.file_io import write_bytes_unique
from nanobot.utils.helpers import safe_filename
from nanobot.utils.logging_bridge import redirect_lib_logging

if TYPE_CHECKING:
    from lark_oapi.api.im.v1.model import MentionEvent, P2ImMessageReceiveV1

FEISHU_AVAILABLE = importlib.util.find_spec("lark_oapi") is not None
_LOGIN_CONSOLE = Console()
_LARK_RUNTIME_LOCK = threading.Lock()

def _identity_timestamp() -> str: return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
def _as_json_object(value: Any) -> dict[str, Any] | None: return cast(dict[str, Any], value) if isinstance(value, dict) else None
def _as_json_list(value: Any) -> list[Any] | None: return cast(list[Any], value) if isinstance(value, list) else None
def _ignore_event(_: Any) -> None: pass

def _load_lark_runtime() -> tuple[Any, str, str]:
    import sys
    # lark_oapi creates a loop at import. Concurrent startups could close that same loop twice.
    with _LARK_RUNTIME_LOCK:
        ws_client_already_imported = "lark_oapi.ws.client" in sys.modules
        import lark_oapi as lark
        import lark_oapi.ws.client as lark_ws_client
        from lark_oapi.core.const import FEISHU_DOMAIN, LARK_DOMAIN
        if not ws_client_already_imported and threading.current_thread() is not threading.main_thread():
            import_loop = getattr(lark_ws_client, "loop", None)
            if import_loop is not None and not import_loop.is_running() and not import_loop.is_closed():
                import_loop.close()
            lark_ws_client.loop = None
            with suppress(Exception):
                asyncio.set_event_loop(None)
        return lark, FEISHU_DOMAIN, LARK_DOMAIN

def fetch_feishu_app_identity(app_id: str, app_secret: str, domain: str = "feishu") -> dict[str, str]:
    if not FEISHU_AVAILABLE or not app_id or not app_secret:
        return {}
    try:
        lark, feishu_domain, lark_domain = _load_lark_runtime()
        from lark_oapi.api.application.v6.model.get_application_request import GetApplicationRequest
        sdk_domain = lark_domain if domain == "lark" else feishu_domain
        client = lark.Client.builder().app_id(app_id).app_secret(app_secret).domain(sdk_domain).timeout(5).build()
        response = client.application.v6.application.get(
            GetApplicationRequest.builder().app_id(app_id).lang("zh_cn").build())
        if (hasattr(response, "success") and not response.success()) or (
            app := getattr(getattr(response, "data", None), "app", None)) is None:
            return {}
        identity = {k: v for k, attr in (("displayName", "app_name"), ("avatarUrl", "avatar_url"))
            if (v := str(getattr(app, attr, "") or "").strip())}
        if identity:
            identity["identityFetchedAt"] = _identity_timestamp()
        return identity
    except Exception:
        return {}
MSG_TYPE_MAP = {"image": "[image]", "audio": "[audio]", "file": "[file]", "sticker": "[sticker]"}

def _extract_share_card_content(content_json: dict[str, Any], msg_type: str) -> str:
    if msg_type == "interactive":
        parts = _extract_interactive_content(content_json)
        return "\n".join(parts) if parts else f"[{msg_type}]"
    return {"share_chat": f"[shared chat: {content_json.get('chat_id', '')}]",
        "share_user": f"[shared user: {content_json.get('user_id', '')}]",
        "share_calendar_event": f"[shared calendar event: {content_json.get('event_key', '')}]",
        "system": "[system message]", "merge_forward": "[merged forward messages]"}.get(msg_type, f"[{msg_type}]")

def _extract_interactive_content(content: str | dict[str, Any]) -> list[str]:
    parts: list[str] = []
    if isinstance(content, str):
        try:
            content = json.loads(content)
        except (json.JSONDecodeError, TypeError):
            return [content] if content.strip() else []
    if not isinstance(content, dict):
        return parts
    if isinstance(user_dsl := content.get("user_dsl"), str) and user_dsl.strip():
        with suppress(json.JSONDecodeError, TypeError):
            if (dsl_object := _as_json_object(json.loads(user_dsl))) is not None:
                parts.extend(_extract_interactive_content(dsl_object))
                if parts:
                    return parts
    if "title" in content:
        title = content["title"]
        if (title_object := _as_json_object(title)) is not None:
            if title_content := (title_object.get("content", "") or title_object.get("text", "")):
                parts.append(f"title: {title_content}")
        elif isinstance(title, str):
            parts.append(f"title: {title}")
    if (elements_list := _as_json_list(content.get("elements"))) is not None:
        items = ([el for row in elements_list for el in (_as_json_list(row) or [])]
            if elements_list and isinstance(elements_list[0], list) else elements_list)
        for element in items:
            parts.extend(_extract_element_content(element))
    if (body_obj := _as_json_object(content.get("body", {}))) is not None:
        for element in _as_json_list(body_obj.get("elements")) or []:
            parts.extend(_extract_element_content(element))
    if card_object := _as_json_object(content.get("card", {})):
        parts.extend(_extract_interactive_content(card_object))
    if ((header_obj := _as_json_object(content.get("header", {}))) is not None
        and (header_title := _as_json_object(header_obj.get("title", {}))) is not None
        and (header_text := (header_title.get("content", "") or header_title.get("text", "")))):
        parts.append(f"title: {header_text}")
    return parts

def _extract_element_content(element: Any) -> list[str]:
    parts: list[str] = []
    if (el := _as_json_object(element)) is None:
        return parts
    if (tag := el.get("tag", "")) in ("markdown", "lark_md", "plain_text"):
        if content := el.get("content", ""):
            parts.append(content)
    elif tag == "text":
        if isinstance(text := el.get("text", ""), str) and text.strip():
            parts.append(text)
    elif tag == "div":
        text = el.get("text", {})
        if (text_obj := _as_json_object(text)) is not None:
            if tc := (text_obj.get("content", "") or text_obj.get("text", "")):
                parts.append(tc)
        elif isinstance(text, str):
            parts.append(text)
        parts.extend(c for field in (_as_json_list(el.get("fields")) or []) if (fo := _as_json_object(field)) is not None and (ft := _as_json_object(fo.get("text",
            {}))) is not None and (c := ft.get("content", "")))
    elif tag == "a":
        if href := el.get("href", ""):
            parts.append(f"link: {href}")
        if text := el.get("text", ""):
            parts.append(text)
    elif tag == "button":
        if (to := _as_json_object(el.get("text", {}))) is not None and (c := to.get("content", "")):
            parts.append(c)
        mu = _as_json_object(el.get("multi_url") or {})
        if url := (el.get("url", "") or (mu.get("url", "") if mu is not None else "")):
            parts.append(f"link: {url}")
    elif tag == "img":
        alt = _as_json_object(el.get("alt", {}))
        parts.append(alt.get("content", "[image]") if alt is not None else "[image]")
    elif tag == "column_set":
        for col in _as_json_list(el.get("columns")) or []:
            if (col_obj := _as_json_object(col)) is not None:
                for ce in _as_json_list(col_obj.get("elements")) or []:
                    parts.extend(_extract_element_content(ce))
    elif tag == "table":
        columns = [(name, str(co.get("display_name") or name)) for col in (_as_json_list(el.get("columns")) or [])
            if (co := _as_json_object(col)) is not None and isinstance(name := co.get("name"), str) and name]
        if columns:
            parts.append(" | ".join(header for _, header in columns))
        for row in _as_json_list(el.get("rows")) or []:
            if (row_obj := _as_json_object(row)) is None:
                continue
            values = [" ".join(str(item).strip() for item in cast(list[Any],
                v) if item is not None) if isinstance(v := row_obj.get(name),
                list) else ("" if v is None else str(v).strip()) for name, _ in columns]
            if row_text := " | ".join(values).strip():
                parts.append(row_text)
    else:
        for ne in _as_json_list(el.get("elements")) or []:
            parts.extend(_extract_element_content(ne))
    return parts

def _extract_post_content(content_json: dict[str, Any]) -> tuple[str, list[str]]:
    def _parse_block(block: dict[str, Any]) -> tuple[str | None, list[str]]:
        if (content := _as_json_list(block.get("content"))) is None:
            return None, []
        texts = [title] if isinstance(title := block.get("title"), str) and title else []
        images: list[str] = []
        for row in content:
            for el in _as_json_list(row) or []:
                if (element := _as_json_object(el)) is None:
                    continue
                if (tag := element.get("tag")) in ("text", "a"):
                    if isinstance(text := element.get("text", ""), str):
                        texts.append(text)
                elif tag == "at":
                    user = element.get("user_name", "user")
                    texts.append(f"@{user if isinstance(user, str) and user else 'user'}")
                elif tag == "code_block":
                    lang = lang_v if isinstance(lang_v := element.get("language", ""), str) else ""
                    code_text = code_v if isinstance(code_v := element.get("text", ""), str) else ""
                    texts.append(f"\n```{lang}\n{code_text}\n```\n")
                elif tag == "img" and isinstance(key := element.get("image_key"), str):
                    images.append(key)
        return (" ".join(texts).strip() or None), images
    root = post if (post := _as_json_object(content_json.get("post"))) is not None else content_json
    for cand in (root, *(root[k] for k in ("zh_cn", "en_us", "ja_jp") if k in root), *root.values()):
        if (block := _as_json_object(cand)) is not None:
            text, imgs = _parse_block(block)
            if text or imgs:
                return text or "", imgs
    return "", []

def _extract_post_attachments(content_json: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    def _files_in(block: Any) -> tuple[list[dict[str, Any]], list[str]] | None:
        obj = _as_json_object(block)
        if obj is None or "files" not in obj:
            return None
        files: list[dict[str, Any]] = []
        folders: list[str] = []
        # Feishu posts can put only the caption in content and all attachments in files.
        for item in _as_json_list(obj.get("files")) or []:
            if (entry := _as_json_object(item)) is None:
                continue
            if entry.get("is_folder") is True:
                name = entry.get("file_name")
                folders.append(name if isinstance(name, str) and name else "folder")
            elif isinstance(entry.get("file_key"), str) and entry["file_key"]:
                files.append(entry)
        return files, folders
    root = post if (post := _as_json_object(content_json.get("post"))) is not None else content_json
    for cand in (root, *(root.get(k) for k in ("zh_cn", "en_us", "ja_jp")), *root.values()):
        if (found := _files_in(cand)) is not None:
            return found
    return [], []
_ONBOARD_ACCOUNTS_URLS = {"feishu": "https://accounts.feishu.cn", "lark": "https://accounts.larksuite.com"}
_REGISTRATION_PATH = "/oauth/v1/app/registration"
_ONBOARD_REQUEST_TIMEOUT_S = 10

class _RegistrationStart(TypedDict):
    device_code: str
    qr_url: str
    interval: int
    expire_in: int

def _accounts_base_url(domain: str) -> str: return _ONBOARD_ACCOUNTS_URLS.get(domain, _ONBOARD_ACCOUNTS_URLS["feishu"])

def _post_registration(base_url: str, body: dict[str, str]) -> dict[str, Any]:
    import httpx
    resp = httpx.post(f"{base_url}{_REGISTRATION_PATH}", data=body, timeout=_ONBOARD_REQUEST_TIMEOUT_S,
        headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        # Registration polling returns authorization_pending in an HTTP 400 JSON body.
        return _as_json_object(resp.json()) or {}
    except json.JSONDecodeError:
        resp.raise_for_status()
        return {}

def _init_registration(domain: str = "feishu") -> None:
    res = _post_registration(_accounts_base_url(domain), {"action": "init"})
    methods = _as_json_list(res.get("supported_auth_methods")) or []
    if "client_secret" not in methods:
        raise RuntimeError(f"Feishu / Lark registration does not support client_secret auth. Supported: {methods}")

def _begin_registration(domain: str = "feishu") -> _RegistrationStart:
    res = _post_registration(_accounts_base_url(domain), {"action": "begin", "archetype": "PersonalAgent",
        "auth_method": "client_secret", "request_user_info": "open_id"})
    if not isinstance(device_code := res.get("device_code"), str) or not device_code:
        raise RuntimeError("Feishu / Lark registration did not return a device_code")
    if not isinstance(qr_url := res.get("verification_uri_complete", ""), str) or not qr_url:
        raise RuntimeError("Feishu / Lark registration did not return a login URL")
    parsed = urlsplit(qr_url)
    if parsed.scheme == "https" and parsed.netloc in {"open.feishu.cn", "open.larksuite.com"} and parsed.path == "/page/launcher":
        qr_url = urlunsplit(parsed._replace(path="/page/cli"))
    interval, expire_in = res.get("interval"), res.get("expires_in", res.get("expire_in"))
    return {"device_code": device_code, "qr_url": qr_url, "interval": interval if isinstance(interval, int) else 5,
        "expire_in": expire_in if isinstance(expire_in, int) else 600}

def poll_registration_once(*, device_code: str, domain: str = "feishu") -> dict[str, Any]:
    res = _post_registration(_accounts_base_url(domain), {"action": "poll", "device_code": device_code, "tp": "ob_app"})
    current_domain = "lark" if (_as_json_object(res.get("user_info")) or {}).get("tenant_brand") == "lark" else domain
    if res.get("client_id") and res.get("client_secret"):
        return {"status": "succeeded", "app_id": res["client_id"], "app_secret": res["client_secret"], "domain": current_domain}
    if (error := res.get("error", "")) in ("access_denied", "expired_token"):
        return {"status": "failed", "error": error, "domain": current_domain}
    return {"status": "pending", "domain": current_domain}

def sync_saved_feishu_identity_boundary(*, instance_id: str, app_id: str, domain: str) -> bool:
    if not (current_identity_key := feishu_app_identity_key(app_id, domain)):
        return False
    from nanobot.config.loader import load_config, save_config
    full_config = load_config()
    feishu_cfg = _as_json_object(getattr(full_config.channels, "feishu", None)) or {}
    defaults = feishu_default_config()
    previous_identity_key = next((str(s.config.get("identityKey") or s.config.get("identity_key") or "") for s in feishu_instance_specs(feishu_cfg,
        defaults) if s.instance_id == instance_id), "")
    access_cleared = bool(previous_identity_key and previous_identity_key != current_identity_key)
    values: dict[str, Any] = {"identityKey": current_identity_key}
    if access_cleared:
        values.update({"allowFrom": [], "allow_from": []})
        clear_channel(runtime_channel_name("feishu", instance_id))
    if not previous_identity_key or access_cleared:
        setattr(full_config.channels, "feishu",
            update_feishu_instance_preserving_shape(feishu_cfg, defaults, instance_id, values))
        save_config(full_config)
    return access_cleared

def save_registration_result(result: dict[str, Any], *, instance_id: str = DEFAULT_INSTANCE_ID,
    name: str | None = None) -> str:
    from nanobot.config.loader import load_config, save_config
    full_config = load_config()
    feishu_cfg = _as_json_object(getattr(full_config.channels, "feishu", None)) or {}
    defaults = feishu_default_config()
    app_id = str(result["app_id"]).strip()
    domain = "lark" if str(result.get("domain", "feishu") or "feishu").strip().lower() == "lark" else "feishu"
    specs = feishu_instance_specs(feishu_cfg, defaults)
    def _spec_key(spec: ChannelInstanceSpec) -> str:
        return feishu_app_identity_key(str(spec.config.get("appId") or spec.config.get("app_id") or ""),
            str(spec.config.get("domain") or "feishu"))
    next_identity_key = feishu_app_identity_key(app_id, domain)
    existing = next((s for s in specs if next_identity_key and _spec_key(s) == next_identity_key), None)
    effective_instance_id = existing.instance_id if existing is not None else instance_id
    previous_identity_key = next((_spec_key(s) for s in specs if s.instance_id == effective_instance_id), "")
    identity: dict[str, str] = {}
    with suppress(Exception):
        identity = fetch_feishu_app_identity(app_id, str(result["app_secret"]), domain)
    default_name = "nanobot" if effective_instance_id == DEFAULT_INSTANCE_ID else f"nanobot {effective_instance_id}"
    saved_name = existing.config.get("name") if existing is not None and existing.instance_id != instance_id else name
    values: dict[str, Any] = {"name": str(saved_name or default_name), "appId": app_id,
        "appSecret": result["app_secret"], "domain": domain, "identityKey": next_identity_key, "enabled": True, **identity}
    if previous_identity_key and previous_identity_key != next_identity_key:
        values.update({"allowFrom": [], "allow_from": []})
        clear_channel(runtime_channel_name("feishu", effective_instance_id))
    setattr(full_config.channels, "feishu",
        upsert_feishu_instance(feishu_cfg, defaults, effective_instance_id, values))
    save_config(full_config)
    return effective_instance_id

def refresh_saved_feishu_identities(config: Any | None = None, *, config_path: Path | None = None,
    instance_id: str | None = None) -> bool:
    if not FEISHU_AVAILABLE:
        return False
    from nanobot.config.loader import load_config, save_config
    full_config = config or load_config()
    feishu_cfg = getattr(full_config.channels, "feishu", None)
    defaults = feishu_default_config()
    specs = [s for s in feishu_instance_specs(feishu_cfg, defaults) if not instance_id or s.instance_id == instance_id]
    updated = False
    for spec in specs:
        inst = spec.config
        if inst.get("displayName") or inst.get("avatarUrl") or inst.get("identityFetchedAt"):
            continue
        app_id = str(inst.get("appId") or inst.get("app_id") or "").strip()
        app_secret = str(inst.get("appSecret") or inst.get("app_secret") or "").strip()
        if not app_id or not app_secret:
            continue
        identity = fetch_feishu_app_identity(app_id, app_secret, str(inst.get("domain") or "feishu")) or {
            "identityFetchedAt": _identity_timestamp()}
        feishu_cfg = update_feishu_instance_preserving_shape(feishu_cfg, defaults, spec.instance_id, identity)
        updated = True
    if not updated:
        return False
    setattr(full_config.channels, "feishu", feishu_cfg)
    save_config(full_config, config_path)
    return True

def qr_register(*, initial_domain: str = "feishu") -> dict[str, Any] | None:
    import httpx
    try:
        _LOGIN_CONSOLE.print("[cyan]Preparing Feishu/Lark login...[/cyan]")
        _init_registration(initial_domain)
        begin = _begin_registration(initial_domain)
        _print_qr_code(begin["qr_url"])
        with _LOGIN_CONSOLE.status("Waiting for authorization in Feishu/Lark...", spinner="dots"):
            deadline, current_domain = time.monotonic() + begin["expire_in"], initial_domain
            while time.monotonic() < deadline:
                try:
                    res = poll_registration_once(device_code=begin["device_code"], domain=current_domain)
                except Exception:
                    time.sleep(begin["interval"])
                    continue
                current_domain = res.get("domain", current_domain)
                if res.get("status") == "succeeded":
                    return {"app_id": res["app_id"], "app_secret": res["app_secret"], "domain": current_domain}
                if res.get("status") == "failed":
                    _LOGIN_CONSOLE.print("[yellow]Authorization was cancelled or expired.[/yellow]")
                    return None
                time.sleep(begin["interval"])
            _LOGIN_CONSOLE.print("[yellow]Authorization timed out.[/yellow]")
            return None
    except (RuntimeError, OSError, json.JSONDecodeError, httpx.HTTPError) as exc:
        _LOGIN_CONSOLE.print(f"[yellow]Unable to start Feishu/Lark login:[/yellow] {escape(str(exc))}")
        return None

def _print_qr_code(url: str) -> None:
    try:
        import qrcode as qr_lib
        _LOGIN_CONSOLE.print("\n[bold]Scan with Feishu or Lark[/bold]\n")
        qr = qr_lib.QRCode(border=1)
        qr.add_data(url)
        qr.make(fit=True)
        qr.print_ascii(invert=True)
        _LOGIN_CONSOLE.print()
    except ImportError:
        _LOGIN_CONSOLE.print()
        _LOGIN_CONSOLE.print(Panel.fit(Text(url), title="Open with Feishu or Lark", border_style="cyan"))
        _LOGIN_CONSOLE.print()
_STREAM_ELEMENT_ID = "streaming_md"
_NEW_SESSION_DIVIDER_CONTENT = json.dumps({"type": "divider",
    "params": {"divider_text": {"text": "New session started."}}})

@dataclass
class _FeishuStreamBuf:
    text: str = ""
    card_id: str | None = None
    # CardKit requires strictly increasing sequence numbers across both text and settings updates.
    sequence: int = 0
    last_edit: float = 0.0

class FeishuChannel(BaseChannel):
    name = "feishu"
    display_name = "Feishu"
    _STREAM_EDIT_INTERVAL = 0.5

    @classmethod
    def default_config(cls) -> dict[str, Any]: return feishu_default_config()

    @classmethod
    def refresh_feature_metadata(cls, config_path: Path, *, instance_id: str = DEFAULT_INSTANCE_ID) -> bool:
        from nanobot.config.loader import load_config
        return refresh_saved_feishu_identities(load_config(config_path), config_path=config_path,
            instance_id=instance_id)

    def __init__(self, config: Any, bus: MessageBus):
        if isinstance(config, dict):
            config = FeishuConfig.model_validate(config)
        super().__init__(config, bus)
        self.config: FeishuConfig = config
        self._client: Any = None
        self._ws_client: Any = None
        self._ws_runner = get_feishu_ws_runner()
        self._processed_message_ids: OrderedDict[str, None] = OrderedDict()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stream_bufs: dict[str, _FeishuStreamBuf] = {}
        self._bot_open_id: str | None = None
        self._background_tasks: set[asyncio.Task[Any]] = set()
        self._reaction_ids: dict[str, str] = {}

    async def login(self, force: bool = False) -> bool:
        if force:
            self.config.app_id = ""
            self.config.app_secret = ""
        if self.config.app_id and self.config.app_secret:
            _LOGIN_CONSOLE.print("[green]Feishu/Lark is already authenticated.[/green]")
            _LOGIN_CONSOLE.print("Use --force to re-authenticate with a new bot.\n")
            return True
        _LOGIN_CONSOLE.print("Authorize with the mobile app. nanobot will save the new bot credentials.\n")
        if not (result := qr_register(initial_domain=self.config.domain or 'feishu')):
            _LOGIN_CONSOLE.print("[yellow]Login was not completed.[/yellow] "
                "Run 'nanobot channels login feishu --force' to retry.")
            return False
        self.config.app_id = result["app_id"]
        self.config.app_secret = result["app_secret"]
        self.config.domain = result.get("domain", "feishu")
        save_registration_result(result, instance_id=self.config.instance_id, name=self.config.name)
        _LOGIN_CONSOLE.print("\n[green]Feishu/Lark login complete.[/green]")
        _LOGIN_CONSOLE.print(f"App ID: {escape(result['app_id'])}")
        _LOGIN_CONSOLE.print(f"Domain: {escape(self.config.domain)}")
        return True

    @staticmethod
    def _register_optional_event(builder: Any, method_name: str, handler: Any) -> Any:
        method = getattr(builder, method_name, None)
        return method(handler) if callable(method) else builder

    async def start(self) -> None:
        if not FEISHU_AVAILABLE:
            self.logger.error("SDK not installed. Run: nanobot plugins enable feishu")
            return
        if not self.config.app_id or not self.config.app_secret:
            self.logger.error("app_id and app_secret not configured. "
                "Run 'nanobot channels login feishu' to set up via QR code.")
            return
        if sync_saved_feishu_identity_boundary(instance_id=self.config.instance_id,
            app_id=self.config.app_id, domain=self.config.domain):
            self.config.identity_key = feishu_app_identity_key(self.config.app_id, self.config.domain)
            self.config.allow_from = []
            self.logger.info("Feishu app identity changed for {}; cleared paired users for this assistant", self.name)
        lark, feishu_domain, lark_domain = await asyncio.to_thread(_load_lark_runtime)
        redirect_lib_logging("Lark")
        self._running = True
        self._loop = asyncio.get_running_loop()
        domain = lark_domain if self.config.domain == "lark" else feishu_domain
        self._client = (lark.Client.builder().app_id(self.config.app_id).app_secret(self.config.app_secret)
            .domain(domain).log_level(lark.LogLevel.INFO).build())
        builder = lark.EventDispatcherHandler.builder(self.config.encrypt_key or "",
            self.config.verification_token or "").register_p2_im_message_receive_v1(self._on_message_sync)
        def _on_p2p_entered(_: Any) -> None: self.logger.debug("Bot entered p2p chat (user opened chat window)")
        for method, handler in (("register_p2_im_message_reaction_created_v1", _ignore_event),
            ("register_p2_im_message_reaction_deleted_v1", _ignore_event), ("register_p2_im_message_message_read_v1",
            _ignore_event), ("register_p2_im_chat_access_event_bot_p2p_chat_entered_v1", _on_p2p_entered),
            ("register_p2_im_chat_member_bot_added_v1", _ignore_event), ("register_p2_im_chat_member_bot_deleted_v1",
            _ignore_event)):
            builder = self._register_optional_event(builder, method, handler)
        self._ws_client = lark.ws.Client(self.config.app_id, self.config.app_secret, domain=domain,
            event_handler=builder.build(), log_level=lark.LogLevel.INFO)
        await self._ws_runner.start_client(self.name, self._ws_client)
        self._bot_open_id = await asyncio.get_running_loop().run_in_executor(None, self._fetch_bot_open_id)
        if self._bot_open_id:
            self.logger.info("bot open_id: {}", self._bot_open_id)
        else:
            self.logger.warning("Could not fetch bot open_id; @mention matching may be inaccurate")
        self.logger.info("bot started with WebSocket long connection")
        self.logger.info("No public IP required - using WebSocket to receive events")
        while self._running:
            await asyncio.sleep(1)

    async def stop(self) -> None:
        self._running = False
        await self._ws_runner.stop_client(self.name)
        self.logger.info("bot stopped")

    def _fetch_bot_open_id(self) -> str | None:
        try:
            import lark_oapi as lark
            request = (lark.BaseRequest.builder().http_method(lark.HttpMethod.GET)
                .uri("/open-apis/bot/v3/info").token_types({lark.AccessTokenType.APP}).build())
            response = self._client.request(request)
            if response.success():
                data = _as_json_object(json.loads(response.raw.content)) or {}
                wrapped = _as_json_object(data.get("data")) or data
                bot = _as_json_object(wrapped.get("bot")) or _as_json_object(data.get("bot")) or {}
                return open_id if isinstance(open_id := bot.get("open_id"), str) else None
            self.logger.warning("Failed to get bot info: code={}, msg={}", response.code, response.msg)
        except Exception as e:
            self.logger.warning("Error fetching bot info: {}", e)
        return None

    @staticmethod
    def _resolve_mentions(text: str, mentions: list[MentionEvent] | None) -> str:
        if not mentions or not text:
            return text
        for mention in mentions:
            if not (key := (mention.key or None)) or not (user_id_obj := (mention.id or None)):
                continue
            pattern = rf"{re.escape(key)}(?![A-Za-z0-9_])"
            if not re.search(pattern, text):
                continue
            open_id, user_id, name = user_id_obj.open_id, user_id_obj.user_id, mention.name or key
            replacement = (f"@{name} ({open_id}, user id: {user_id})" if open_id and user_id
                else f"@{name} ({open_id})" if open_id else f"@{name}")
            text = re.sub(pattern, replacement, text)
        return text

    def _is_bot_mention_event(self, mention: Any) -> bool:
        if not (mid := getattr(mention, "id", None)):
            return False
        mention_open_id = getattr(mid, "open_id", None) or ""
        if bot_open_id := (getattr(self, "_bot_open_id", None) or ""):
            return mention_open_id == bot_open_id
        return not getattr(mid, "user_id", None) and mention_open_id.startswith("ou_")

    def _is_bot_mentioned(self, message: Any) -> bool:
        if "@_all" in (message.content or ""):
            return True
        return any(self._is_bot_mention_event(m) for m in cast(list[Any], getattr(message, "mentions", None) or []))

    def _is_group_message_for_bot(self, message: Any) -> bool:
        return True if self.config.group_policy == "open" else self._is_bot_mentioned(message)

    def _add_reaction_sync(self, message_id: str, emoji_type: str) -> str | None:
        from lark_oapi.api.im.v1 import (
            CreateMessageReactionRequest,
            CreateMessageReactionRequestBody,
            Emoji,
        )
        try:
            request = CreateMessageReactionRequest.builder().message_id(message_id).request_body(
                CreateMessageReactionRequestBody.builder()
                .reaction_type(Emoji.builder().emoji_type(emoji_type).build()).build()).build()
            response = self._client.im.v1.message_reaction.create(request)
            if not response.success():
                self.logger.warning("Failed to add reaction: code={}, msg={}", response.code, response.msg)
                return None
            self.logger.debug("Added {} reaction to message {}", emoji_type, message_id)
            return response.data.reaction_id if response.data else None
        except Exception as e:
            self.logger.warning("Error adding reaction: {}", e)
            return None

    async def _add_reaction(self, message_id: str, emoji_type: str = "THUMBSUP") -> str | None:
        if not self._client:
            return None
        return await asyncio.get_running_loop().run_in_executor(None, self._add_reaction_sync, message_id, emoji_type)

    def _remove_reaction_sync(self, message_id: str, reaction_id: str) -> None:
        from lark_oapi.api.im.v1 import DeleteMessageReactionRequest
        try:
            request = DeleteMessageReactionRequest.builder().message_id(message_id).reaction_id(reaction_id).build()
            response = self._client.im.v1.message_reaction.delete(request)
            if response.success():
                self.logger.debug("Removed reaction {} from message {}", reaction_id, message_id)
            else:
                self.logger.debug("Failed to remove reaction: code={}, msg={}", response.code, response.msg)
        except Exception as e:
            self.logger.debug("Error removing reaction: {}", e)

    async def _remove_reaction(self, message_id: str, reaction_id: str) -> None:
        if self._client and reaction_id:
            await asyncio.get_running_loop().run_in_executor(None, self._remove_reaction_sync, message_id, reaction_id)

    def _on_background_task_done(self, task: asyncio.Task[Any]) -> None:
        self._background_tasks.discard(task)
        if task.cancelled():
            return
        try:
            task.result()
        except Exception as exc:
            self.logger.warning("Background task failed: {}", exc)

    def _on_reaction_added(self, message_id: str, task: asyncio.Task[Any]) -> None:
        if task.cancelled():
            return
        with suppress(Exception):
            if reaction_id := task.result():
                self._reaction_ids[message_id] = reaction_id
        if len(self._reaction_ids) > 500:
            self._reaction_ids.pop(next(iter(self._reaction_ids)))

    @staticmethod
    def _stream_key(chat_id: str, metadata: dict[str, Any] | None = None) -> str:
        return (metadata or {}).get('message_id') or chat_id
    _TABLE_RE = re.compile(r"((?:^[ \t]*\|.+\|[ \t]*\n)(?:^[ \t]*\|[-:\s|]+\|[ \t]*\n)(?:^[ \t]*\|.+\|[ \t]*\n?)+)",
        re.MULTILINE)
    _HEADING_RE = re.compile(r"^(#{1,6})\s+(.+)$", re.MULTILINE)
    _CODE_BLOCK_RE = re.compile(r"(```[\s\S]*?```)", re.MULTILINE)
    _MD_BOLD_RE = re.compile(r"\*\*(.+?)\*\*")
    _MD_BOLD_UNDERSCORE_RE = re.compile(r"__(.+?)__")
    _MD_ITALIC_RE = re.compile(r"(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)")
    _MD_STRIKE_RE = re.compile(r"~~(.+?)~~")

    @classmethod
    def _strip_md_formatting(cls, text: str) -> str:
        # Feishu table cells display Markdown markers literally.
        for pat in (cls._MD_BOLD_RE, cls._MD_BOLD_UNDERSCORE_RE, cls._MD_ITALIC_RE, cls._MD_STRIKE_RE):
            text = pat.sub(r"\1", text)
        return text

    @classmethod
    def _parse_md_table(cls, table_text: str) -> dict[str, Any] | None:
        lines = [_line.strip() for _line in table_text.strip().split("\n") if _line.strip()]
        if len(lines) < 3:
            return None
        def split(_line: str) -> list[str]: return [c.strip() for c in _line.strip("|").split("|")]
        headers = [cls._strip_md_formatting(h) for h in split(lines[0])]
        rows = [[cls._strip_md_formatting(c) for c in split(_line)] for _line in lines[2:]]
        return {"tag": "table", "page_size": len(rows) + 1, "columns": [{"tag": "column", "name": f"c{i}",
            "display_name": h, "width": "auto"} for i, h in enumerate(headers)],
            "rows": [{f"c{i}": r[i] if i < len(r) else "" for i in range(len(headers))} for r in rows]}

    def _build_card_elements(self, content: str) -> list[dict[str, Any]]:
        code_blocks: list[str] = []
        protected = self._CODE_BLOCK_RE.sub(
            lambda m: (code_blocks.append(m.group(1)), f"\x00CODE{len(code_blocks) - 1}\x00")[1], content)
        elements: list[dict[str, Any]] = []
        last_end = 0
        for m in self._TABLE_RE.finditer(protected):
            if (before := protected[last_end:m.start()]).strip():
                elements.extend(self._split_headings(before))
            elements.append(self._parse_md_table(m.group(1)) or {"tag": "markdown", "content": m.group(1)})
            last_end = m.end()
        if (remaining := protected[last_end:]).strip():
            elements.extend(self._split_headings(remaining))
        for el in elements:
            if el.get("tag") == "markdown":
                for i, cb in enumerate(code_blocks):
                    el["content"] = el["content"].replace(f"\x00CODE{i}\x00", cb)
        return elements or [{"tag": "markdown", "content": content}]

    @staticmethod
    def _split_elements_by_table_limit(elements: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
        groups: list[list[dict[str, Any]]] = []
        current: list[dict[str, Any]] = []
        has_table = False
        for el in elements:
            if el.get("tag") == "table":
                # Feishu rejects the entire card if it contains a second table (error 11310).
                if has_table:
                    if current:
                        groups.append(current)
                    current = []
                has_table = True
            current.append(el)
        if current:
            groups.append(current)
        return groups or [[]]

    def _split_headings(self, content: str) -> list[dict[str, Any]]:
        code_blocks: list[str] = []
        protected = self._CODE_BLOCK_RE.sub(
            lambda m: (code_blocks.append(m.group(1)), f"\x00CODE{len(code_blocks) - 1}\x00")[1], content)
        elements: list[dict[str, Any]] = []
        last_end = 0
        for m in self._HEADING_RE.finditer(protected):
            if before := protected[last_end:m.start()].strip():
                elements.append({"tag": "markdown", "content": before})
            text = self._strip_md_formatting(m.group(2).strip())
            elements.append({"tag": "div", "text": {"tag": "lark_md", "content": f"**{text}**" if text else ""}})
            last_end = m.end()
        if remaining := protected[last_end:].strip():
            elements.append({"tag": "markdown", "content": remaining})
        for el in elements:
            if el.get("tag") == "markdown":
                for i, cb in enumerate(code_blocks):
                    el["content"] = el["content"].replace(f"\x00CODE{i}\x00", cb)
        return elements or [{"tag": "markdown", "content": content}]
    _COMPLEX_MD_RE = re.compile(r"```|^\|.+\|.*\n\s*\|[-:\s|]+\||^#{1,6}\s+", re.MULTILINE)
    _SIMPLE_MD_RE = re.compile(r"\*\*.+?\*\*|__.+?__|(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)|~~.+?~~", re.DOTALL)
    _MD_LINK_RE = re.compile(r"\[([^\]]+)\]\((https?://[^\)]+)\)")
    _LIST_RE = re.compile(r"^[\s]*[-*+]\s+", re.MULTILINE)
    _OLIST_RE = re.compile(r"^[\s]*\d+\.\s+", re.MULTILINE)
    _TEXT_MAX_LEN = 200
    _POST_MAX_LEN = 2000

    @classmethod
    def _markdown_to_post(cls, content: str) -> str:
        paragraphs: list[list[dict[str, Any]]] = []
        for line in content.strip().split("\n"):
            elements: list[dict[str, Any]] = []
            last_end = 0
            for m in cls._MD_LINK_RE.finditer(line):
                if before := line[last_end:m.start()]:
                    elements.append({"tag": "text", "text": before})
                elements.append({"tag": "a", "text": m.group(1), "href": m.group(2)})
                last_end = m.end()
            if remaining := line[last_end:]:
                elements.append({"tag": "text", "text": remaining})
            paragraphs.append(elements or [{"tag": "text", "text": ""}])
        return json.dumps({"zh_cn": {"content": paragraphs}}, ensure_ascii=False)
    _IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".ico", ".tiff", ".tif"}
    _AUDIO_EXTS = {".opus"}
    _VIDEO_EXTS = {".mp4", ".mov", ".avi"}
    _FILE_TYPE_MAP = {".opus": "opus", ".mp4": "mp4", ".pdf": "pdf", ".doc": "doc", ".docx": "doc",
        ".xls": "xls", ".xlsx": "xls", ".ppt": "ppt", ".pptx": "ppt"}

    def _upload_image_sync(self, file_path: str) -> str | None:
        from lark_oapi.api.im.v1 import CreateImageRequest, CreateImageRequestBody
        try:
            with open(file_path, "rb") as f:
                request = CreateImageRequest.builder().request_body(
                    CreateImageRequestBody.builder().image_type("message").image(f).build()).build()
                response = self._client.im.v1.image.create(request)
                if response.success():
                    self.logger.debug("Uploaded image {}: {}", os.path.basename(file_path), response.data.image_key)
                    return response.data.image_key
                self.logger.error("Failed to upload image: code={}, msg={}", response.code, response.msg)
        except Exception:
            self.logger.exception("Error uploading image {}", file_path)
        return None

    def _upload_file_sync(self, file_path: str) -> str | None:
        from lark_oapi.api.im.v1 import CreateFileRequest, CreateFileRequestBody
        file_type = self._FILE_TYPE_MAP.get(os.path.splitext(file_path)[1].lower(), "stream")
        file_name = os.path.basename(file_path)
        try:
            with open(file_path, "rb") as f:
                request = CreateFileRequest.builder().request_body(CreateFileRequestBody.builder()
                    .file_type(file_type).file_name(file_name).file(f).build()).build()
                response = self._client.im.v1.file.create(request)
                if response.success():
                    self.logger.debug("Uploaded file {}: {}", file_name, response.data.file_key)
                    return response.data.file_key
                self.logger.error("Failed to upload file: code={}, msg={}", response.code, response.msg)
        except Exception:
            self.logger.exception("Error uploading file {}", file_path)
        return None

    def _download_file_sync(self, message_id: str, file_key: str, resource_type: str = "file"
        ) -> tuple[bytes | None, str | None]:
        from lark_oapi.api.im.v1 import GetMessageResourceRequest
        # The download API accepts only image or file, even for voice and video messages.
        if resource_type in ("audio", "media"):
            resource_type = "file"
        try:
            request = GetMessageResourceRequest.builder().message_id(message_id).file_key(file_key).type(resource_type).build()
            response = self._client.im.v1.message_resource.get(request)
            if response.success():
                file_data = response.file
                return (file_data.read() if hasattr(file_data, "read") else file_data), response.file_name
            self.logger.error("Failed to download {}: code={}, msg={}", resource_type, response.code, response.msg)
        except Exception:
            self.logger.exception("Error downloading {} {}", resource_type, file_key)
        return None, None

    async def _download_and_save_media(self, msg_type: str, content_json: dict[str, Any],
        message_id: str | None = None) -> tuple[str | None, str]:
        loop = asyncio.get_running_loop()
        data, filename, fallback_filename = None, None, uuid.uuid4().hex
        if msg_type == "image":
            if (image_key := content_json.get("image_key")) and message_id:
                fallback_filename = f"{image_key[:16]}.jpg"
                data, filename = await loop.run_in_executor(None, self._download_file_sync, message_id, image_key, "image")
                filename = filename or fallback_filename
        elif msg_type in ("audio", "file", "media"):
            if not (file_key := content_json.get("file_key")):
                self.logger.warning("{} message missing file_key: {}", msg_type, content_json)
                return None, f"[{msg_type}: missing file_key]"
            if not message_id:
                self.logger.warning("{} message missing message_id", msg_type)
                return None, f"[{msg_type}: missing message_id]"
            fallback_filename = file_key[:16]
            data, filename = await loop.run_in_executor(None, self._download_file_sync, message_id, file_key, msg_type)
            if not data:
                self.logger.warning("{} download failed: file_key={}", msg_type, file_key)
                return None, f"[{msg_type}: download failed]"
            if not filename:
                supplied_name = content_json.get("file_name")
                filename = supplied_name if isinstance(supplied_name, str) and supplied_name else fallback_filename
            if msg_type == "audio":
                # Feishu voice messages contain Ogg-wrapped Opus, not raw Opus packets.
                if not filename.endswith((".opus", ".ogg", ".oga")):
                    filename = f"{filename}.ogg"
        if data and filename:
            cand = safe_filename(os.path.basename((filename or fallback_filename).replace("\\", "/")))
            filename = (safe_filename(fallback_filename) or uuid.uuid4().hex) if cand in ("", ".", "..") else cand
            path_str = str(await asyncio.to_thread(write_bytes_unique, get_media_dir("feishu"), filename, data))
            self.logger.debug("Downloaded {} to {}", msg_type, path_str)
            return path_str, f"[{msg_type}: {path_str}]"
        return None, f"[{msg_type}: download failed]"
    _REPLY_CONTEXT_MAX_LEN = 200

    def _get_message_content_sync(self, message_id: str) -> str | None:
        from lark_oapi.api.im.v1 import GetMessageRequest
        try:
            response = self._client.im.v1.message.get(GetMessageRequest.builder().message_id(message_id).build())
            if not response.success():
                self.logger.debug("could not fetch parent message {}: code={}, msg={}", message_id, response.code, response.msg)
                return None
            if not (items := getattr(response.data, "items", None)):
                return None
            raw_content = getattr(getattr(items[0], "body", None), "content", None)
            if not raw_content:
                return None
            try:
                content_json = json.loads(raw_content)
            except (json.JSONDecodeError, TypeError):
                return None
            msg_type = getattr(items[0], "msg_type", "")
            text = (content_json.get("text", "").strip() if msg_type == "text"
                else _extract_post_content(content_json)[0].strip() if msg_type == "post" else "")
            if not text:
                return None
            if len(text) > self._REPLY_CONTEXT_MAX_LEN:
                text = text[:self._REPLY_CONTEXT_MAX_LEN] + "..."
            return f"[Reply to: {text}]"
        except Exception as e:
            self.logger.debug("error fetching parent message {}: {}", message_id, e)
            return None

    @staticmethod
    def _fallback_text_chunks(content: str) -> list[str]:
        try:
            payload = json.loads(content)
        except (TypeError, json.JSONDecodeError):
            return []
        remaining = "\n".join(p.strip() for p in _extract_interactive_content(payload) if p.strip()).strip()
        chunks: list[str] = []
        while remaining:
            if len(remaining) <= 3500:
                chunks.append(remaining)
                break
            split_at = remaining.rfind("\n", 0, 3500)
            if split_at < 1750:
                split_at = 3500
            if chunk := remaining[:split_at].strip():
                chunks.append(chunk)
            remaining = remaining[split_at:].strip()
        return chunks

    def _reply_message_sync(self, parent_message_id: str, msg_type: str, content: str, *, reply_in_thread: bool = False) -> bool:
        from lark_oapi.api.im.v1 import ReplyMessageRequest, ReplyMessageRequestBody
        try:
            body_builder = ReplyMessageRequestBody.builder().msg_type(msg_type).content(content)
            if reply_in_thread:
                body_builder = body_builder.reply_in_thread(True)
            response = self._client.im.v1.message.reply(
                ReplyMessageRequest.builder().message_id(parent_message_id).request_body(body_builder.build()).build())
            if response.success():
                self.logger.debug("reply sent to message {}", parent_message_id)
                return True
            self.logger.error("Failed to reply to message {}: code={}, msg={}, log_id={}",
                parent_message_id, response.code, response.msg, response.get_log_id())
        except Exception:
            self.logger.exception("Error replying to message {}", parent_message_id)
        if msg_type != "interactive":
            return False
        sent = False
        for chunk in self._fallback_text_chunks(content):
            sent = self._reply_message_sync(parent_message_id, "text", json.dumps({"text": chunk}, ensure_ascii=False),
                reply_in_thread=reply_in_thread) or sent
        if sent:
            self.logger.warning("Sent Feishu interactive reply as text fallback")
        return sent

    def _should_use_reply_in_thread(self, metadata: dict[str, Any]) -> bool:
        # Feishu already keeps replies in the target's topic. This flag can create a new one.
        return metadata.get("chat_type", "group") == "group" and self.config.reply_to_message

    def _thread_reply_target(self, metadata: dict[str, Any]) -> str | None:
        if metadata.get("chat_type", "group") == "group" and (mid := metadata.get("message_id")):
            return mid if metadata.get("thread_id") or self.config.reply_to_message else None
        return None

    def _send_message_sync(self, receive_id_type: str, receive_id: str, msg_type: str, content: str) -> str | None:
        from lark_oapi.api.im.v1 import CreateMessageRequest, CreateMessageRequestBody
        try:
            request = CreateMessageRequest.builder().receive_id_type(receive_id_type).request_body(
                CreateMessageRequestBody.builder().receive_id(receive_id).msg_type(msg_type).content(content).build()).build()
            response = self._client.im.v1.message.create(request)
            if not response.success():
                self.logger.error("Failed to send {} message: code={}, msg={}, log_id={}", msg_type,
                    response.code, response.msg, response.get_log_id())
                if msg_type != "interactive":
                    return None
                last_id: str | None = None
                for chunk in self._fallback_text_chunks(content):
                    if mid := self._send_message_sync(receive_id_type, receive_id, "text",
                        json.dumps({"text": chunk}, ensure_ascii=False)):
                        last_id = mid
                if last_id:
                    self.logger.warning("Sent Feishu interactive message as text fallback")
                return last_id
            msg_id = getattr(response.data, "message_id", None)
            self.logger.debug("{} message sent to {}: {}", msg_type, receive_id, msg_id)
            return msg_id
        except Exception:
            self.logger.exception("Error sending {} message", msg_type)
            return None

    def _create_streaming_card_sync(self, receive_id_type: str, chat_id: str,
        reply_message_id: str | None = None, *, reply_in_thread: bool = False) -> str | None:
        from lark_oapi.api.cardkit.v1 import CreateCardRequest, CreateCardRequestBody
        card_json = {"schema": "2.0",
            "config": {"wide_screen_mode": True, "update_multi": True, "streaming_mode": True}, "body": {
            "elements": [{"tag": "markdown", "content": "", "element_id": _STREAM_ELEMENT_ID}]}}
        try:
            response = self._client.cardkit.v1.card.create(CreateCardRequest.builder().request_body(
                CreateCardRequestBody.builder().type("card_json").data(json.dumps(card_json, ensure_ascii=False)).build()).build())
            if not response.success():
                self.logger.warning("Failed to create streaming card: code={}, msg={}", response.code, response.msg)
                return None
            if card_id := getattr(response.data, "card_id", None):
                card_content = json.dumps({"type": "card", "data": {"card_id": card_id}}, ensure_ascii=False)
                sent = (self._reply_message_sync(reply_message_id, "interactive", card_content, reply_in_thread=reply_in_thread)
                    if reply_message_id else self._send_message_sync(receive_id_type, chat_id, "interactive", card_content) is not None)
                if sent:
                    return card_id
                self.logger.warning("Created streaming card {} but failed to send it to {}", card_id, chat_id)
        except Exception as e:
            self.logger.warning("Error creating streaming card: {}", e)
        return None

    def _stream_update_text_sync(self, card_id: str, content: str, sequence: int) -> bool:
        from lark_oapi.api.cardkit.v1 import (
            ContentCardElementRequest,
            ContentCardElementRequestBody,
        )
        try:
            response = self._client.cardkit.v1.card_element.content(
                ContentCardElementRequest.builder().card_id(card_id).element_id(_STREAM_ELEMENT_ID).request_body(
                    ContentCardElementRequestBody.builder().content(content).sequence(sequence).build()).build())
            if response.success():
                return True
            self.logger.warning("Failed to stream-update card {}: code={}, msg={}", card_id, response.code, response.msg)
        except Exception as e:
            self.logger.warning("Error stream-updating card {}: {}", card_id, e)
        return False

    def _set_streaming_mode_sync(self, card_id: str, enabled: bool, sequence: int) -> bool:
        from lark_oapi.api.cardkit.v1 import SettingsCardRequest, SettingsCardRequestBody
        try:
            response = self._client.cardkit.v1.card.settings(SettingsCardRequest.builder().card_id(card_id).request_body(SettingsCardRequestBody.builder().settings(json.dumps({"config": {"streaming_mode": enabled}},
                ensure_ascii=False)).sequence(sequence).uuid(str(uuid.uuid4())).build()).build())
            if response.success():
                return True
            self.logger.warning("Failed to set streaming={} on card {}: code={}, msg={}", enabled, card_id, response.code, response.msg)
        except Exception as e:
            self.logger.warning("Error setting streaming={} on card {}: {}", enabled, card_id, e)
        return False

    def _close_streaming_mode_sync(self, card_id: str, sequence: int) -> bool:
        # A final text update alone leaves the chat list preview stuck on generating.
        return self._set_streaming_mode_sync(card_id, False, sequence)

    def _stream_update_text_with_reopen_sync(self, card_id: str, content: str, sequence: int) -> tuple[bool, int]:
        if self._stream_update_text_sync(card_id, content, sequence):
            return True, sequence
        sequence += 1
        if not self._set_streaming_mode_sync(card_id, True, sequence):
            return False, sequence
        sequence += 1
        return self._stream_update_text_sync(card_id, content, sequence), sequence

    async def send_delta(self, chat_id: str, delta: str, metadata: dict[str, Any] | None = None, *,
        stream_id: str | None = None, stream_end: bool = False, resuming: bool = False,
        merge_next: bool = False) -> None:
        if not self._client:
            return
        meta = metadata or {}
        stream_key = self._stream_key(chat_id, meta)
        loop = asyncio.get_running_loop()
        rid_type = "chat_id" if chat_id.startswith("oc_") else "open_id"
        if stream_end and merge_next:
            if not delta:
                return
            stream_end = False
        if stream_end:
            message_id = meta.get("message_id")
            if message_id and not resuming:
                if reaction_id := self._reaction_ids.pop(message_id, None):
                    await self._remove_reaction(message_id, reaction_id)
                if self.config.done_emoji:
                    await self._add_reaction(message_id, self.config.done_emoji)
            buf = self._stream_bufs.pop(stream_key, None)
            if not buf or not buf.text:
                return
            if buf.card_id:
                buf.sequence += 1
                ok, buf.sequence = await loop.run_in_executor(None,
                    self._stream_update_text_with_reopen_sync, buf.card_id, buf.text, buf.sequence)
                if ok:
                    buf.sequence += 1
                    closed = await loop.run_in_executor(None, self._close_streaming_mode_sync, buf.card_id,
                        buf.sequence)
                    if not closed:
                        buf.sequence += 1
                        await loop.run_in_executor(None, self._close_streaming_mode_sync, buf.card_id, buf.sequence)
                    return
                buf.sequence += 1
                await loop.run_in_executor(None, self._close_streaming_mode_sync, buf.card_id, buf.sequence)
                self.logger.warning("Streaming card {} final update failed, falling back to regular card",
                    buf.card_id)
            for chunk in self._split_elements_by_table_limit(self._build_card_elements(buf.text)):
                card = json.dumps({"config": {"wide_screen_mode": True}, "elements": chunk}, ensure_ascii=False)
                if fallback_msg_id := self._thread_reply_target(meta):
                    await loop.run_in_executor(None, partial(self._reply_message_sync, fallback_msg_id,
                        "interactive", card, reply_in_thread=self._should_use_reply_in_thread(meta)))
                else:
                    await loop.run_in_executor(None, self._send_message_sync, rid_type, chat_id, "interactive", card)
            return
        buf = self._stream_bufs.setdefault(stream_key, _FeishuStreamBuf())
        buf.text += delta
        if not buf.text.strip():
            return
        now = time.monotonic()
        if buf.card_id is None:
            card_id = await loop.run_in_executor(None, lambda: self._create_streaming_card_sync(
                rid_type, chat_id, self._thread_reply_target(meta), reply_in_thread=self._should_use_reply_in_thread(meta)))
            if card_id:
                ok, sequence = await loop.run_in_executor(
                    None, self._stream_update_text_with_reopen_sync, card_id, buf.text, 1)
                if ok:
                    buf.card_id, buf.sequence, buf.last_edit = card_id, sequence, now
                else:
                    await loop.run_in_executor(None, self._close_streaming_mode_sync, card_id, sequence + 1)
        elif (now - buf.last_edit) >= self._STREAM_EDIT_INTERVAL:
            ok, buf.sequence = await loop.run_in_executor(None, self._stream_update_text_with_reopen_sync,
                buf.card_id, buf.text, buf.sequence + 1)
            if ok:
                buf.last_edit = now
            else:
                buf.sequence += 1
                await loop.run_in_executor(None, self._close_streaming_mode_sync, buf.card_id, buf.sequence)
                buf.card_id = None

    async def send(self, msg: OutboundMessage) -> None:
        if isinstance(msg.event, ContextCompactionEvent) and not (msg.event.notify or self.show_compaction_notices):
            return
        if not self._client:
            raise ChannelNotReadyError("Feishu client is not ready to send the reply")
        try:
            receive_id_type = "chat_id" if msg.chat_id.startswith("oc_") else "open_id"
            loop = asyncio.get_running_loop()
            progress_event = msg.event if isinstance(msg.event, ProgressEvent) else None
            if progress_event and progress_event.tool_hint:
                if not (hint := (msg.content or "").strip()):
                    return
                formatted = self._format_tool_hint_delta(hint)
                buf = self._stream_bufs.get(self._stream_key(msg.chat_id, msg.metadata))
                if buf and buf.card_id:
                    await self.send_delta(msg.chat_id, f"\n\n{formatted}\n\n", metadata=msg.metadata)
                    return
                card = json.dumps({"config": {"wide_screen_mode": True},
                    "elements": [{"tag": "markdown", "content": formatted}]}, ensure_ascii=False)
                if th_msg_id := self._thread_reply_target(msg.metadata):
                    await loop.run_in_executor(None, lambda: self._reply_message_sync(
                        th_msg_id, "interactive", card, reply_in_thread=self._should_use_reply_in_thread(msg.metadata)))
                else:
                    await loop.run_in_executor(None, self._send_message_sync, receive_id_type, msg.chat_id, "interactive", card)
                return
            if (isinstance(msg.event, CommandResultEvent) and msg.event.outcome == "session_reset"
                and msg.metadata.get("chat_type") == "p2p" and not msg.media and not msg.buttons):
                return
            has_thread_id = msg.metadata.get("thread_id")
            reply_message_id: str | None = (msg.metadata.get("message_id")
                if (self.config.reply_to_message and progress_event is None) or has_thread_id else None)
            first_send = True
            def _do_send(m_type: str, content: str) -> None:
                nonlocal first_send
                if reply_message_id and (has_thread_id or first_send):
                    if not has_thread_id:
                        first_send = False
                    if self._reply_message_sync(reply_message_id, m_type, content,
                        reply_in_thread=self._should_use_reply_in_thread(msg.metadata)):
                        return
                if not self._send_message_sync(receive_id_type, msg.chat_id, m_type, content):
                    raise RuntimeError(f"Feishu {m_type} message was not delivered")
            media_sent = False
            for file_path in msg.media:
                if not os.path.isfile(file_path):
                    self.logger.warning("Media file not found: {}", file_path)
                    continue
                if (ext := os.path.splitext(file_path)[1].lower()) in self._IMAGE_EXTS:
                    if key := await loop.run_in_executor(None, self._upload_image_sync, file_path):
                        await loop.run_in_executor(None, _do_send, "image", json.dumps({"image_key": key}, ensure_ascii=False))
                        media_sent = True
                elif key := await loop.run_in_executor(None, self._upload_file_sync, file_path):
                    # Feishu requires the message type "media" for inline video playback.
                    media_type = "audio" if ext in self._AUDIO_EXTS else "media" if ext in self._VIDEO_EXTS else "file"
                    await loop.run_in_executor(None, _do_send, media_type, json.dumps({"file_key": key}, ensure_ascii=False))
                    media_sent = True
            if stripped := (msg.content or "").strip():
                fmt = ("text" if msg.metadata.get(PAIRING_CODE_META_KEY) else "interactive" if (len(stripped) > self._POST_MAX_LEN or any(p.search(stripped) for p in (self._COMPLEX_MD_RE,
                    self._SIMPLE_MD_RE, self._LIST_RE,
                    self._OLIST_RE))) else "post" if self._MD_LINK_RE.search(stripped) or len(stripped) > self._TEXT_MAX_LEN else "text")
                if fmt == "text":
                    await loop.run_in_executor(None, _do_send, "text", json.dumps({"text": stripped}, ensure_ascii=False))
                elif fmt == "post":
                    await loop.run_in_executor(None, _do_send, "post", self._markdown_to_post(msg.content))
                else:
                    for chunk in self._split_elements_by_table_limit(self._build_card_elements(msg.content)):
                        await loop.run_in_executor(None, _do_send, "interactive",
                            json.dumps({"config": {"wide_screen_mode": True}, "elements": chunk}, ensure_ascii=False))
            elif msg.media and not media_sent:
                raise DeliveryRejectedError("Feishu attachment upload failed; nothing was sent")
        except Exception:
            self.logger.exception("Error sending message")
            raise

    def _on_message_sync(self, data: Any) -> None:
        if self._running and self._loop and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(self._on_message(data), self._loop)

    async def _on_message(self, data: P2ImMessageReceiveV1) -> None:
        if not self._running:
            return
        try:
            event = data.event
            if event is None or event.message is None or event.sender is None:
                self.logger.warning("Ignoring incomplete Feishu message event")
                return
            message, sender = event.message, event.sender
            self.logger.debug("raw message: {}", message.content)
            self.logger.debug("mentions: {}", getattr(message, "mentions", None))
            if sender.sender_type == "bot":
                return
            message_id = message.message_id
            sender_id = sender.sender_id.open_id if sender.sender_id else "unknown"
            chat_id, chat_type, msg_type = message.chat_id, message.chat_type, message.message_type
            if not all(isinstance(v, str) and v for v in (message_id, sender_id, chat_id, chat_type, msg_type)):
                self.logger.warning("Ignoring Feishu message event with missing routing fields")
                return
            message_id, sender_id, chat_id, chat_type, msg_type = (
                cast(str, message_id), cast(str, sender_id), cast(str, chat_id), cast(str, chat_type), cast(str, msg_type))
            if chat_type == "group" and not self._is_group_message_for_bot(message):
                self.logger.debug("skipping group message (not mentioned)")
                return
            if message_id in self._processed_message_ids:
                return
            self._processed_message_ids[message_id] = None
            while len(self._processed_message_ids) > 1000:
                self._processed_message_ids.popitem(last=False)
            if not self.is_allowed(sender_id):
                if chat_type == "p2p":
                    await self._handle_message(sender_id=sender_id, chat_id=sender_id, content="", is_dm=True)
                return
            task = asyncio.create_task(self._add_reaction(message_id, self.config.react_emoji))
            self._background_tasks.add(task)
            task.add_done_callback(self._on_background_task_done)
            task.add_done_callback(lambda t: self._on_reaction_added(message_id, t))
            content_parts: list[str] = []
            media_paths: list[str] = []
            content_json: dict[str, Any] = {}
            if isinstance(message.content, str) and message.content:
                with suppress(json.JSONDecodeError):
                    content_json = _as_json_object(json.loads(message.content)) or {}
            if msg_type == "text":
                if isinstance(text := content_json.get("text", ""), str) and text:
                    mentions = getattr(message, "mentions", None)
                    if mentions:
                        cand = text.lstrip()
                        for mention in mentions:
                            key = getattr(mention, "key", None) or ""
                            if key and re.match(rf"{re.escape(key)}(?![A-Za-z0-9_])", cand) and self._is_bot_mention_event(mention):
                                text = cand[len(key):].strip() or text
                                break
                    content_parts.append(self._resolve_mentions(text, mentions))
            elif msg_type == "post":
                text, image_keys = _extract_post_content(content_json)
                if text:
                    content_parts.append(text)
                for img_key in image_keys:
                    file_path, content_text = await self._download_and_save_media("image", {"image_key": img_key}, message_id)
                    if file_path:
                        media_paths.append(file_path)
                    content_parts.append(content_text)
                post_files, post_folders = _extract_post_attachments(content_json)
                content_parts.extend(
                    f"[folder: {folder_name} — folder attachments cannot be downloaded; ask the user to send a zip archive]"
                    for folder_name in post_folders)
                for entry in post_files:
                    file_path, content_text = await self._download_and_save_media("file", entry, message_id)
                    if file_path:
                        media_paths.append(file_path)
                    content_parts.append(content_text)
            elif msg_type in ("image", "audio", "file", "media"):
                file_path, content_text = await self._download_and_save_media(msg_type, content_json, message_id)
                if file_path:
                    media_paths.append(file_path)
                if msg_type == "audio" and file_path and (transcription := await self.transcribe_audio(file_path)):
                    content_text = f"[transcription: {transcription}]"
                content_parts.append(content_text)
            elif msg_type in ("share_chat", "share_user", "interactive", "share_calendar_event", "system", "merge_forward"):
                if text := _extract_share_card_content(content_json, msg_type):
                    content_parts.append(text)
            else:
                content_parts.append(MSG_TYPE_MAP.get(msg_type, f"[{msg_type}]"))
            parent_id = v if isinstance(v := getattr(message, "parent_id", None), str) else None
            root_id = v if isinstance(v := getattr(message, "root_id", None), str) else None
            thread_id = v if isinstance(v := getattr(message, "thread_id", None), str) else None
            if parent_id and self._client:
                if reply_ctx := await asyncio.get_running_loop().run_in_executor(None, self._get_message_content_sync, parent_id):
                    content_parts.insert(0, reply_ctx)
            content = "\n".join(content_parts)
            if not content and not media_paths:
                return
            if chat_type == "p2p" and normalize_command_text(content).lower() == "/new":
                await asyncio.get_running_loop().run_in_executor(
                    None, self._send_message_sync, "open_id", sender_id, "system", _NEW_SESSION_DIVIDER_CONTENT)
            session_key = (f"{self.name}:{chat_id}:{root_id or message_id}" if self.config.topic_isolation
                else f"{self.name}:{chat_id}") if chat_type == "group" else None
            await self._handle_message(sender_id=sender_id, chat_id=chat_id if chat_type == "group" else sender_id,
                content=content, media=media_paths, metadata={"message_id": message_id, "chat_type": chat_type,
                "msg_type": msg_type, "parent_id": parent_id, "root_id": root_id, "thread_id": thread_id},
                session_key=session_key, is_dm=chat_type == "p2p")
        except Exception:
            self.logger.exception("Error processing message")

    def _format_tool_hint_delta(self, tool_hint: str) -> str:
        parts: list[str] = []
        buf: list[str] = []
        depth, quote_char, escaped = 0, "", False
        for i, ch in enumerate(tool_hint):
            buf.append(ch)
            if quote_char:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == quote_char:
                    quote_char = ""
            elif ch in {'"', "'"}:
                quote_char = ch
            elif ch == "(":
                depth += 1
            elif ch == ")" and depth > 0:
                depth -= 1
            elif ch == "," and depth == 0 and (tool_hint[i + 1] if i + 1 < len(tool_hint) else "") == " ":
                parts.append("".join(buf).rstrip())
                buf = []
        if buf:
            parts.append("".join(buf).strip())
        return "\n".join(f"{self.config.tool_hint_prefix} {ln}" for p in parts if p for ln in p.split("\n") if ln.strip())
