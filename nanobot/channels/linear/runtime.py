from __future__ import annotations

import asyncio
import json
import mimetypes
import re
import uuid
from contextlib import suppress
from datetime import datetime
from pathlib import Path
from typing import Any, cast
from urllib.parse import urlparse

from nanobot.bus.delivery import ChannelNotReadyError
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import ContextCompactionEvent, ProgressEvent, RetryWaitEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.linear.access import member_allowed
from nanobot.channels.linear.client import MAX_DOWNLOAD_BYTES, LinearApiError, LinearClient
from nanobot.channels.linear.config import LinearConfig
from nanobot.channels.linear.server import LinearServerLease, acquire_http_server
from nanobot.channels.linear.state import LinearStateStore
from nanobot.config.paths import get_media_dir
from nanobot.pairing import PAIRING_CODE_META_KEY
from nanobot.security.network import validate_url_target
from nanobot.utils.helpers import safe_filename

MAX_PROMPT_ATTACHMENTS = 10

class LinearPayloadError(ValueError):
    pass

class LinearChannel(BaseChannel):
    name = "linear"
    display_name = "Linear"

    @classmethod
    def default_config(cls) -> dict[str, Any]: return LinearConfig().model_dump(mode="json", by_alias=True)

    def __init__(self, config: Any, bus: MessageBus):
        if isinstance(config, dict):
            config = LinearConfig.model_validate(config)
        super().__init__(config, bus)
        self.config: LinearConfig = config
        self._state = LinearStateStore()
        self._client: LinearClient | None = None
        self._server: LinearServerLease | None = None
        self._reasoning: dict[tuple[str, str], list[str]] = {}
        self._routes: dict[str, dict[str, Any]] = {}
        self._issue_contexts: dict[str, str] = {}

    async def start(self) -> None:
        self.config.validate_runtime()
        if not self._state.has_installations(self.config.client_id):
            raise RuntimeError("Connect at least one Linear workspace with OAuth before enabling")
        self._state.recover_processing_webhooks()
        self._client = LinearClient(self.config, self._state)
        try:
            self._server = await asyncio.to_thread(acquire_http_server, self.config, self._state)
        except Exception:
            await self._client.close()
            self._client = None
            raise
        self._running = True
        self.logger.info("Linear webhook listening on http://{}:{}{} (public URL: {})", self.config.host,
            self.config.port, self.config.webhook_path, self.config.webhook_url)
        while self._running:
            if not (events := await asyncio.to_thread(self._state.claim_webhooks)):
                await asyncio.sleep(0.2)
                continue
            for event in events:
                try:
                    await self._process_webhook(event.delivery_id, event.payload)
                except LinearPayloadError as exc:
                    self.logger.warning("Dropping invalid Linear webhook {}: {}", event.delivery_id, exc)
                    await asyncio.to_thread(self._state.complete_webhook, event.delivery_id)
                except LinearApiError as exc:
                    self.logger.warning("Linear webhook {} failed: {}", event.delivery_id, exc)
                    if exc.retryable:
                        await asyncio.to_thread(self._state.retry_webhook, event.delivery_id, str(exc),
                            event.attempts, exc.retry_after)
                    else:
                        await asyncio.to_thread(self._state.complete_webhook, event.delivery_id)
                except Exception as exc:
                    self.logger.exception("Linear webhook {} failed", event.delivery_id)
                    await asyncio.to_thread(self._state.retry_webhook, event.delivery_id, str(exc), event.attempts)
                else:
                    await asyncio.to_thread(self._state.complete_webhook, event.delivery_id)

    async def stop(self) -> None:
        self._running = False
        if self._server is not None:
            await asyncio.to_thread(self._server.close)
            self._server = None
        if self._client is not None:
            await self._client.close()
            self._client = None
        for m in (self._reasoning, self._routes, self._issue_contexts):
            m.clear()

    def start_error_message(self, error: Exception) -> str | None: return f"Linear channel failed to start: {error}"

    def is_allowed(self, sender_id: str) -> bool:
        try:
            subject: object = json.loads(sender_id)
        except (ValueError, TypeError):
            return False
        if not isinstance(subject, list) or len(parts := cast(list[object], subject)) != 2:
            return False
        org_id, user_id = parts
        return isinstance(org_id, str) and isinstance(user_id, str) and member_allowed(self.config, self._state, org_id, user_id)

    async def send(self, msg: OutboundMessage) -> None:
        if PAIRING_CODE_META_KEY in msg.metadata:
            msg.content = ("Ask your nanobot administrator to enable your access in Linear member settings. "
                "Alternatively, an administrator can approve this pairing request.\n\n" + msg.content)
        if isinstance((event := msg.event), ContextCompactionEvent):
            if event.phase == "succeeded":
                self._issue_contexts.pop(msg.chat_id, None)
            # Posting a thought on a cached route can reactivate a completed Linear session.
            if (event.notify or self.show_compaction_notices) and _linear_route(msg.metadata) is not None:
                await self._create_activity(msg.chat_id, msg.metadata, {"type": "thought", "body": msg.content},
                    key=f"compaction:{event.compaction_id}:{event.phase}", ephemeral=event.phase == "started")
            return
        if isinstance(event, ProgressEvent):
            if event.tool_events:
                for item in event.tool_events:
                    name = str(item.get("name") or "tool")
                    phase = str(item.get("phase") or "start")
                    call_id = str(item.get("call_id") or uuid.uuid4())
                    action_name = " ".join(w.upper() if w.lower() in {"api", "mcp", "url"} else w.capitalize()
                        for w in name.replace("-", " ").replace("_", " ").split()) or "Tool"
                    content: dict[str, Any] = {"type": "action", "action": action_name,
                        "parameter": json.dumps(_redact_sensitive(item.get("arguments")), ensure_ascii=False, default=str)[:2000]}
                    if phase == "end":
                        content["result"] = _compact_result(item.get("result"))
                    elif phase == "error":
                        content["result"] = _compact_result(item.get("error") or "Tool execution failed")
                    await self._create_activity(msg.chat_id, msg.metadata, content,
                        key=f"tool:{call_id}:{phase}", ephemeral=phase == "start")
                return
            if msg.content:
                await self._create_activity(msg.chat_id, msg.metadata, {"type": "thought", "body": msg.content},
                    key=f"progress:{hash(msg.content)}", ephemeral=True)
            return
        if isinstance(event, RetryWaitEvent):
            await self._create_activity(msg.chat_id, msg.metadata, {"type": "thought", "body": msg.content},
                key=f"retry:{hash(msg.content)}", ephemeral=True)
            return
        if self._client is None:
            raise ChannelNotReadyError("Linear HTTP client is not initialized")
        body = msg.content
        if msg.media:
            attachments = await self._attachment_markdown(msg)
            body = "\n\n".join(part for part in (body, *attachments) if part)
        if msg.buttons and (options := [label.strip() for row in msg.buttons for label in row if label.strip()]):
            await self._create_activity(msg.chat_id, msg.metadata,
                {"type": "elicitation", "body": body or "Choose an option."}, key="response:select",
                signal="select", signal_metadata={"options": [{"label": lb, "value": lb} for lb in options]})
            return
        if body:
            await self._create_activity(msg.chat_id, msg.metadata, {"type": "response", "body": body}, key="response")

    def prepare_tool_events(self, msg: OutboundMessage) -> OutboundMessage: return msg

    async def _attachment_markdown(self, msg: OutboundMessage) -> list[str]:
        if (client := self._client) is None:
            raise RuntimeError("Linear HTTP client is not initialized")
        if (route := (_linear_route(msg.metadata) or self._routes.get(msg.chat_id))) is None:
            raise RuntimeError("Linear outbound message is missing route metadata")
        organization_id = _required_text(route, "organization_id")
        rendered: list[str] = []
        for media_ref in msg.media:
            parsed = urlparse(media_ref)
            try:
                if parsed.scheme in {"http", "https"}:
                    safe, error = await asyncio.to_thread(validate_url_target, media_ref)
                    if not safe:
                        raise LinearApiError(f"Unsafe attachment URL: {error}")
                    asset_url, name = media_ref, Path(parsed.path).name or "attachment"
                else:
                    path = Path(media_ref).expanduser()
                    asset_url, name = await client.upload_file(organization_id, path), path.name or "attachment"
                prefix = "!" if (mimetypes.guess_type(name)[0] or "").startswith("image/") else ""
                target = (asset_url.replace("\\", "%5C").replace(" ", "%20").replace("(", "%28")
                    .replace(")", "%29").replace("\r", "%0D").replace("\n", "%0A"))
                rendered.append(f"{prefix}[{_markdown_label(name)}]({target})")
            except (LinearApiError, OSError, ValueError):
                self.logger.exception("Failed to attach {} to Linear response", media_ref)
                rendered.append(f"[Unable to attach {_markdown_label(Path(media_ref).name)}]")
        return rendered

    async def send_reasoning_delta(self, chat_id: str, delta: str, metadata: dict[str, Any] | None = None,
        *, stream_id: str | None = None) -> None:
        if self.config.show_reasoning:
            self._reasoning.setdefault((chat_id, stream_id or "default"), []).append(delta)

    async def send_reasoning_end(self, chat_id: str, metadata: dict[str, Any] | None = None, *,
        stream_id: str | None = None) -> None:
        key = (chat_id, stream_id or "default")
        if (body := "".join(self._reasoning.pop(key, [])).strip()) and self.config.show_reasoning:
            await self._create_activity(chat_id, metadata or {}, {"type": "thought", "body": body},
                key=f"reasoning:{stream_id or 'default'}")

    async def send_file_edit_events(self, chat_id: str, edits: list[dict[str, Any]],
        metadata: dict[str, Any] | None = None) -> None:
        for index, edit in enumerate(edits):
            path = str(edit.get("path") or edit.get("file") or "file")
            result = str(edit.get("status") or edit.get("phase") or "updated")
            await self._create_activity(chat_id, metadata or {}, {"type": "action", "action": "Edit file",
                "parameter": path, "result": result}, key=f"file:{path}:{index}:{result}")

    async def _create_activity(self, chat_id: str, metadata: dict[str, Any], content: dict[str, Any], *, key: str,
        ephemeral: bool = False, signal: str | None = None, signal_metadata: dict[str, Any] | None = None) -> None:
        if (client := self._client) is None:
            raise RuntimeError("Linear HTTP client is not initialized")
        if (route := (_linear_route(metadata) or self._routes.get(chat_id))) is None:
            raise RuntimeError("Linear outbound message is missing route metadata")
        metadata.setdefault("linear", route)
        session_id = str(route.get("agent_session_id") or chat_id)
        organization_id = _required_text(route, "organization_id")
        activity_ids_raw = metadata.setdefault("_linear_activity_ids", {})
        if not isinstance(activity_ids_raw, dict):
            activity_ids_raw = metadata["_linear_activity_ids"] = {}
        activity_id = str(cast(dict[str, Any], activity_ids_raw).setdefault(key, str(uuid.uuid4())))
        await client.create_activity(organization_id, session_id, content, activity_id=activity_id,
            ephemeral=ephemeral, signal=signal, signal_metadata=signal_metadata)

    async def _process_webhook(self, delivery_id: str, payload: dict[str, Any]) -> None:
        if (event_type := payload.get("type")) in {"OAuthApp", "OAuthAuthorization", "PermissionChange"}:
            self._process_lifecycle_event(payload)
            return
        if event_type != "AgentSessionEvent":
            raise LinearPayloadError("unsupported event type")
        if (action := _required_text(payload, "action")) not in {"created", "prompted"}:
            return
        session = _required_object(payload, "agentSession")
        agent_session_id, organization_id = _required_text(session, "id"), _required_text(payload, "organizationId")
        if str(session.get("organizationId") or organization_id) != organization_id:
            raise LinearPayloadError("organization mismatch")
        installation = self._state.installation(organization_id)
        if installation is None or installation.oauth_client_id != self.config.client_id:
            raise LinearPayloadError("organization is not installed")
        activity = _optional_object(payload.get("agentActivity"))
        if activity and str(activity.get("userId") or "") == installation.app_user_id:
            return
        signal = str(activity.get("signal") or "") if activity else ""
        if not (sender_id := str((activity or {}).get("userId") or session.get("creatorId") or "").strip()):
            raise LinearPayloadError("missing sender identity")
        authorization_id = json.dumps([organization_id, sender_id])
        issue_context = _issue_context(session)
        prompt_content = _prompt_text(payload, session, activity, action, issue_context=issue_context)
        content = "/stop" if signal == "stop" else prompt_content
        if not content:
            if signal in {"auth", "continue", "select"}:
                content = _text_from_value(activity.get("signalMetadata")) or f"Linear agent signal: {signal}"
            if not content:
                return
        metadata = {"message_id": delivery_id, "linear": {"organization_id": organization_id,
            "agent_session_id": agent_session_id, "issue_id": str(
            session.get("issueId") or _optional_object(session.get("issue")).get("id") or ""),
            "comment_id": str(session.get("commentId") or ""), "app_user_id": installation.app_user_id,
            "oauth_client_id": str(payload.get("oauthClientId") or ""), "action": action, "signal": signal,
            "delivery_id": delivery_id}}
        self._routes[agent_session_id] = cast(dict[str, Any], metadata["linear"])
        if len(self._routes) > 1000:
            self._routes.pop(next(iter(self._routes)))
        if self._state.member_access(self.config.client_id, organization_id, sender_id) is False:
            await self._create_activity(agent_session_id, metadata,
                {"type": "response", "body": "Access is disabled. Ask your nanobot administrator to enable your access in Linear member settings."},
                key="access-denied")
            return
        if self.is_allowed(authorization_id):
            if (client := self._client) is None:
                raise RuntimeError("Linear HTTP client is not initialized")
            if not await client.list_members(organization_id, user_id=sender_id):
                raise LinearPayloadError("sender is not active in an accessible Linear team")
        if signal == "stop":
            if self.is_allowed(authorization_id):
                await self.bus.publish_inbound(InboundMessage(channel=self.name, sender_id=sender_id,
                    chat_id=agent_session_id, content=content, metadata=metadata,
                    session_key_override=f"linear:{organization_id}:{agent_session_id}"))
            return
        media: list[str] = []
        context_delivered = False
        if self.is_allowed(authorization_id):
            await self._create_activity(agent_session_id, metadata,
                {"type": "thought", "body": "Starting…"}, key="accepted", ephemeral=True)
            media, attachment_warnings = await self._download_prompt_media(organization_id, content, delivery_id)
            if issue_context and prompt_content and not content.startswith("/"):
                if self._issue_contexts.get(agent_session_id) == issue_context:
                    content = _prompt_text(payload, session, activity, action)
                context_delivered = True
            if attachment_warnings:
                content = "\n\n".join((content, *attachment_warnings))
        await self._handle_message(sender_id=sender_id, chat_id=agent_session_id, content=content,
            media=media, metadata=metadata, session_key=f"linear:{organization_id}:{agent_session_id}",
            is_dm=True, authorization_id=authorization_id)
        if context_delivered:
            self._issue_contexts[agent_session_id] = issue_context
            if len(self._issue_contexts) > 1000:
                self._issue_contexts.pop(next(iter(self._issue_contexts)))

    async def _download_prompt_media(self, organization_id: str, content: str, delivery_id: str,
        ) -> tuple[list[str], list[str]]:
        if (client := self._client) is None:
            raise RuntimeError("Linear HTTP client is not initialized")
        labeled: dict[str, str] = {url: label.strip() for label, url in cast(
            list[tuple[str, str]], _LINEAR_MARKDOWN_UPLOAD_RE.findall(content))}
        urls = list(dict.fromkeys(cast(list[str], _LINEAR_UPLOAD_URL_RE.findall(content))))
        warnings: list[str] = []
        if len(urls) > MAX_PROMPT_ATTACHMENTS:
            self.logger.warning("Linear prompt {} contains {} attachments; processing the first {}",
                delivery_id, len(urls), MAX_PROMPT_ATTACHMENTS)
            warnings.append(f"[Only the first {MAX_PROMPT_ATTACHMENTS} attachments were accepted.]")
            urls = urls[:MAX_PROMPT_ATTACHMENTS]
        media: list[str] = []
        remaining_bytes = MAX_DOWNLOAD_BYTES
        for index, raw_url in enumerate(urls):
            if remaining_bytes <= 0:
                warnings.append("[Additional attachments were skipped: 40 MB total limit reached.]")
                break
            url = raw_url.rstrip(".,;:!?")
            try:
                body, content_type = await client.download_file(organization_id, url, max_bytes=remaining_bytes)
                remaining_bytes -= len(body)
                lbl = labeled.get(url, "")
                cand = (safe_filename(Path(lbl).name) if lbl else "") or safe_filename(Path(urlparse(url).path).name) or f"attachment-{index + 1}"
                if not Path(cand).suffix:
                    cand += mimetypes.guess_extension(content_type) or ".bin"
                destination = get_media_dir("linear") / safe_filename(f"{delivery_id}_{index + 1}_{cand[:180]}")
                await asyncio.to_thread(destination.write_bytes, body)
                media.append(str(destination))
            except (LinearApiError, OSError, ValueError):
                self.logger.exception("Failed to download Linear attachment {}", url)
                label = labeled.get(url, "") or Path(urlparse(url).path).name or "attachment"
                warnings.append(f"[Attachment unavailable: {safe_filename(label)}]")
        return media, warnings

    def _process_lifecycle_event(self, payload: dict[str, Any]) -> None:
        action = str(payload.get("action") or "").lower()
        organization_id = str(payload.get("organizationId") or "").strip()
        if organization_id and action in {"remove", "removed", "revoke", "revoked"}:
            try:
                # webhookTimestamp dates delivery, so an old revocation can postdate a new grant.
                created_at = datetime.fromisoformat(str(payload.get("createdAt") or ""))
                if created_at.tzinfo is None:
                    raise ValueError("Missing timezone")
            except ValueError as exc:
                raise LinearPayloadError("Linear revocation is missing a valid createdAt") from exc
            if self._state.delete_installation(organization_id, oauth_client_id=self.config.client_id,
                revoked_at=created_at.timestamp()):
                self.logger.info("Removed revoked Linear workspace installation {}", organization_id)

def _linear_route(metadata: dict[str, Any]) -> dict[str, Any] | None: return cast(dict[str, Any], v) if isinstance(v := metadata.get("linear"), dict) else None
def _optional_object(value: object) -> dict[str, Any]: return cast(dict[str, Any], value) if isinstance(value, dict) else {}

def _required_text(value: dict[str, Any], key: str) -> str:
    if not isinstance(item := value.get(key), str) or not item.strip():
        raise LinearPayloadError(f"missing {key}")
    return item.strip()

def _required_object(value: dict[str, Any], key: str) -> dict[str, Any]:
    if not isinstance(item := value.get(key), dict):
        raise LinearPayloadError(f"missing {key}")
    return cast(dict[str, Any], item)

def _prompt_text(payload: dict[str, Any], session: dict[str, Any], activity: dict[str, Any], action: str, *,
    issue_context: str = "") -> str:
    if action == "created":
        if context := _text_from_value(payload.get("promptContext")):
            return context
        text = _text_from_value(session.get("comment"))
    else:
        text = _text_from_value(activity.get("body") or activity.get("content")) or _text_from_value(session.get("comment"))
        if not text or text.startswith("/"):
            return text
    return "\n\n".join(part for part in (issue_context, text) if part)

def _issue_context(session: dict[str, Any]) -> str:
    issue = _optional_object(session.get("issue"))
    fields = {k: v.strip()[:limit] for k, limit in (("id", 200), ("identifier", 200), ("title", 500),
        ("url", 2048), ("description", 12000))
        if isinstance(v := (issue.get(k) or (session.get("issueId") if k == "id" else None)), str) and v.strip()}
    return "Current Linear issue:\n" + json.dumps(fields, ensure_ascii=False) if fields else ""

def _text_from_value(value: object) -> str:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        mapping = cast(dict[str, Any], value)
        return next((t for k in ("body", "text", "prompt", "content") if (t := _text_from_value(mapping.get(k)))), "")
    if isinstance(value, list):
        return "\n".join(p for item in cast(list[object], value) if (p := _text_from_value(item)))
    return ""

def _compact_result(value: object) -> str:
    if isinstance(value, str):
        with suppress(json.JSONDecodeError):
            if isinstance(parsed := cast(object, json.loads(value)), dict | list):
                value = cast(object, parsed)
    value = _redact_sensitive(cast(object, value))
    if isinstance(value, str):
        return _redact_sensitive_text(value)[:2000]
    with suppress(TypeError, ValueError):
        return json.dumps(value, ensure_ascii=False, default=str)[:2000]
    return str(value)[:2000]
_SENSITIVE_KEY_PARTS = ("api_key", "apikey", "authorization", "cookie", "credential", "password", "secret", "token")
_LINEAR_MARKDOWN_UPLOAD_RE = re.compile(r"!?\[([^\]]*)\]\((https://uploads\.linear\.app/[^)\s]+)\)")
_LINEAR_UPLOAD_URL_RE = re.compile(r"https://uploads\.linear\.app/[^\s<>\"')\]]+")
_SENSITIVE_TEXT_PATTERNS = (re.compile(r"(?i)\b(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+"),
    re.compile(r"(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]+"), re.compile(
    r"(?i)(\b(?:[a-z0-9]+[._-])*(?:api[._ -]?key|cookie|credential|password|secret|token)\s*[:=]\s*)[^\s,;]+"))

def _redact_sensitive(value: object) -> object:
    if isinstance(value, str):
        return _redact_sensitive_text(value)
    if isinstance(value, dict):
        return {str(k): ("[redacted]" if any(p in str(k).lower().replace("-", "_") for p in _SENSITIVE_KEY_PARTS)
            else _redact_sensitive(item)) for k, item in cast(dict[object, object], value).items()}
    if isinstance(value, list):
        return [_redact_sensitive(item) for item in cast(list[object], value)]
    if isinstance(value, tuple):
        return tuple(_redact_sensitive(item) for item in cast(tuple[object, ...], value))
    return value

def _redact_sensitive_text(value: str) -> str:
    for pattern in _SENSITIVE_TEXT_PATTERNS:
        value = pattern.sub(r"\1[redacted]", value)
    return value

def _markdown_label(value: str) -> str: return (value or "attachment").replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
