from __future__ import annotations

import asyncio
import json
import re
from contextlib import suppress
from pathlib import Path
from typing import Any, cast

import httpx
from pydantic import Field, model_validator

from nanobot.bus.delivery import ChannelNotReadyError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.config.paths import get_media_dir
from nanobot.config_base import Base
from nanobot.events import ContextCompactionEvent
from nanobot.pairing import PAIRING_CODE_META_KEY, format_pairing_reply, generate_code, is_approved
from nanobot.utils.helpers import safe_filename, split_message

MATTERMOST_MAX_MESSAGE_LEN = 16383
MATTERMOST_WS_RECONNECT_BASE_DELAY = 1
MATTERMOST_WS_RECONNECT_MAX_DELAY = 30
_CHANNEL_TYPES = {"O": "public", "P": "private", "D": "dm", "G": "group"}

class MattermostDMConfig(Base):
    """Mattermost DM policy configuration."""
    enabled: bool = True
    policy: str = "open"
    allow_from: list[str] = Field(default_factory=list)

class MattermostConfig(Base):
    """Mattermost channel configuration."""
    enabled: bool = False
    server_url: str = ""
    token: str = ""
    team_id: str = ""
    allow_from_match_mode: str = "id"
    allow_from: list[str] = Field(default_factory=list)
    group_policy: str = "mention"
    group_policy_in_thread: str = "open"
    group_allow_from: list[str] = Field(default_factory=list)
    reply_in_thread: bool = True
    include_thread_context: bool = True
    thread_context_limit: int = 20
    streaming: bool = True
    react_emoji: str = "eyes"
    done_emoji: str = "white_check_mark"
    send_progress: bool = True
    send_tool_hints: bool = True
    dm: MattermostDMConfig = Field(default_factory=MattermostDMConfig)

    @model_validator(mode="before")
    @classmethod
    def _inherit_thread_policy(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        raw = cast(dict[str, Any], data)
        if "groupPolicyInThread" in raw or "group_policy_in_thread" in raw:
            return raw
        values = dict(raw)
        values["group_policy_in_thread"] = values.get("groupPolicy", values.get("group_policy", "mention"))
        return values

class MattermostChannel(BaseChannel):
    name = "mattermost"
    display_name = "Mattermost"

    @classmethod
    def default_config(cls) -> dict[str, Any]: return MattermostConfig().model_dump(by_alias=True)

    def __init__(self, config: Any, bus: MessageBus):
        if isinstance(config, dict):
            config = MattermostConfig.model_validate(config)
        super().__init__(config, bus)
        self.config: MattermostConfig = config
        self._server_url = config.server_url.rstrip("/")
        self._ws_url = re.sub(r"^http(s?)://", r"ws\1://", self._server_url) + "/api/v4/websocket"
        self._http_client: httpx.AsyncClient | None = None
        self._ws_task: asyncio.Task[None] | None = None
        self._self_id: str | None = None
        self._self_username: str | None = None
        self._usernames: dict[str, str] = {}
        self._user_emails: dict[str, str] = {}
        self._channel_types: dict[str, str] = {}
        self._channel_team_ids: dict[str, str] = {}
        self._stream_posts: dict[str, str] = {}
        self._stream_buffers: dict[str, str] = {}
        self._stream_last_content: dict[str, str] = {}
        self._stream_committed: dict[str, str] = {}
        self._stream_root_ids: dict[str, str] = {}
        self._thread_context_attempted: set[str] = set()

    async def start(self) -> None:
        if not self.config.server_url or not self.config.token:
            self.logger.error("serverUrl and token must be configured")
            return
        if self._http_client is None:
            self._http_client = httpx.AsyncClient(base_url=self._server_url,
                headers={"Authorization": f"Bearer {self.config.token}"}, timeout=30.0)
        try:
            me = await self._api_get("/api/v4/users/me")
            self._self_id, self._self_username = me.get("id"), me.get("username")
            self.logger.info("bot @{} connected", self._self_username)
        except Exception as e:
            self.logger.error("Failed to identify bot user: {}", e)
            await self._cleanup_http()
            raise
        self._running = True
        self._ws_task = asyncio.create_task(self._ws_listen_loop())
        try:
            await self._ws_task
        finally:
            self._ws_task = None

    async def stop(self) -> None:
        self._running = False
        if self._ws_task and self._ws_task is not asyncio.current_task():
            self._ws_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._ws_task
            self._ws_task = None
        await self._cleanup_http()

    async def _cleanup_http(self) -> None:
        if self._http_client:
            await self._http_client.aclose()
            self._http_client = None

    async def _ws_listen_loop(self) -> None:
        import websockets
        delay = MATTERMOST_WS_RECONNECT_BASE_DELAY
        while self._running:
            try:
                async with websockets.connect(self._ws_url,
                    additional_headers={"Authorization": f"Bearer {self.config.token}"}, ping_interval=20,
                    ping_timeout=10) as ws:
                    self.logger.debug("websocket connected")
                    delay = MATTERMOST_WS_RECONNECT_BASE_DELAY
                    async for raw in ws:
                        await self._handle_ws_message(cast(dict[str, Any], json.loads(raw)))
            except asyncio.CancelledError:
                break
            except Exception as e:
                if not self._running:
                    break
                self.logger.warning("websocket error: {} (reconnect in {}s)", e, delay)
                await asyncio.sleep(delay)
                delay = min(delay * 2, MATTERMOST_WS_RECONNECT_MAX_DELAY)

    async def _handle_ws_message(self, msg: dict[str, Any]) -> None:
        data = cast(dict[str, Any], msg.get("data", {}))
        if (event := msg.get("event", "")) == "posted":
            await self._handle_posted_event(msg)
        elif event == "action":
            sender_id, channel_id = data.get("user_id", ""), data.get("channel_id", "")
            value = cast(str, cast(dict[str, Any], data.get("context", {}) or {}).get("selected_option", ""))
            if not sender_id or not channel_id or not value:
                return
            channel_type = await self.resolve_channel_type(channel_id)
            if self.config.team_id and channel_type != "dm" and await self.resolve_channel_team_id(channel_id) != self.config.team_id:
                return
            if await self._is_allowed(sender_id, channel_id, channel_type):
                await self._handle_message(sender_id=sender_id, chat_id=channel_id, content=value,
                    metadata={"mattermost": {"channel_type": channel_type, "is_action": True}})
        elif event == "post_deleted":
            raw_post = data.get("post", "{}")
            try:
                post = cast(dict[str, Any], json.loads(raw_post) if isinstance(raw_post, str) else raw_post)
            except json.JSONDecodeError:
                return
            if post_id := post.get("id", ""):
                for sid in [s for s, pid in self._stream_posts.items() if pid == post_id]:
                    for m in (self._stream_posts, self._stream_buffers, self._stream_last_content, self._stream_committed):
                        m.pop(sid, None)

    async def _handle_posted_event(self, msg: dict[str, Any]) -> None:
        data = cast(dict[str, Any], msg.get("data", {}))
        raw_post = data.get("post", "{}")
        try:
            post = cast(dict[str, Any], json.loads(raw_post) if isinstance(raw_post, str) else raw_post)
        except json.JSONDecodeError:
            self.logger.warning("failed to parse post json")
            return
        if isinstance(post_type := post.get("type"), str) and post_type.startswith("system_"):
            return
        sender_id, channel_id = post.get("user_id", ""), post.get("channel_id", "")
        if not sender_id or not channel_id or (self._self_id and sender_id == self._self_id):
            return
        message_text, root_id, post_id = post.get("message", ""), post.get("root_id", "") or "", post.get("id", "")
        channel_type = _CHANNEL_TYPES.get(data.get("channel_type", ""), "public")
        is_dm = channel_type == "dm"
        if self.config.team_id and not is_dm:
            team_id = cast(dict[str, Any], msg.get("broadcast", {})).get("team_id", "") or await self.resolve_channel_team_id(channel_id)
            if team_id != self.config.team_id:
                return
        if not await self._is_allowed(sender_id, channel_id, channel_type):
            if is_dm and self.config.dm.enabled:
                code = generate_code(self.name, str(sender_id), on_change=self._pairing_changed)
                await self.send(OutboundMessage(channel=self.name, chat_id=str(channel_id),
                    content=format_pairing_reply(code), metadata={PAIRING_CODE_META_KEY: code}))
                self.logger.info("Sent pairing code {} to sender {} in chat {}", code, sender_id, channel_id)
            return
        if not is_dm and not self._should_respond_in_channel(message_text, channel_id, in_thread=bool(root_id)):
            return
        content = self._strip_bot_mention(message_text)
        thread_ts = root_id or (post_id if self.config.reply_in_thread and not is_dm else None)
        try:
            await self._add_reaction(post_id, self.config.react_emoji)
        except Exception:
            self.logger.debug("add reaction failed")
        media_paths = [p for fid in cast(list[str], post.get("file_ids", [])) if (p := await self._download_file(fid))]
        if root_id and self.config.include_thread_context:
            content = await self._with_thread_context(content, channel_id=channel_id, root_id=root_id)
        mm_meta: dict[str, Any] = {"post_id": post_id, "root_id": root_id, "channel_type": channel_type,
            **({"thread_ts": thread_ts} if thread_ts else {})}
        await self._handle_message(sender_id=sender_id, chat_id=channel_id, content=content, media=media_paths,
            metadata={"mattermost": mm_meta, "message_id": post_id},
            session_key=f"mattermost:{channel_id}:{thread_ts}" if thread_ts else None, is_dm=is_dm)

    def is_allowed(self, sender_id: str) -> bool: return True

    async def _is_allowed(self, sender_id: str, chat_id: str, channel_type: str) -> bool:
        if channel_type == "dm":
            if not self.config.dm.enabled:
                return False
            if is_approved(self.name, str(sender_id)):
                return True
            return await self._match_sender(sender_id, self.config.dm.allow_from) if self.config.dm.policy == "allowlist" else True
        return chat_id in self.config.group_allow_from if self.config.group_policy == "allowlist" else True

    def _should_respond_in_channel(self, text: str, chat_id: str, *, in_thread: bool = False) -> bool:
        policy = self.config.group_policy_in_thread if in_thread else self.config.group_policy
        return (True if policy == "open" else self._is_mentioned(text) if policy == "mention"
            else chat_id in self.config.group_allow_from if policy == "allowlist" else False)
    _bot_mention_re: re.Pattern[str] | None = None

    def _is_mentioned(self, text: str) -> bool:
        if not self._self_username:
            return False
        if self._bot_mention_re is None:
            self._bot_mention_re = re.compile(r"(?<![@\w])@" + re.escape(self._self_username) + r"(?![@\w])")
        return bool(self._bot_mention_re.search(text))

    def _strip_bot_mention(self, text: str) -> str:
        return re.sub(f"@{re.escape(self._self_username)}\\s*", "", text).strip() if text and self._self_username else text

    async def _match_sender(self, sender_id: str, allow_list: list[str]) -> bool:
        if not allow_list:
            return False
        if "*" in allow_list:
            return True
        if (mode := self.config.allow_from_match_mode) == "id":
            return sender_id in allow_list
        if mode not in ("username", "email"):
            return False
        cache = self._usernames if mode == "username" else self._user_emails
        if sender_id not in cache:
            try:
                val = (await self._api_get(f"/api/v4/users/{sender_id}")).get(mode, "")
                cache[sender_id] = val.lower() if mode == "email" else val
            except Exception as e:
                self.logger.warning("failed to resolve {} for {}: {}", mode, sender_id, e)
                return False
        return bool(cache[sender_id]) and cache[sender_id] in allow_list

    async def _with_thread_context(self, text: str, *, channel_id: str, root_id: str) -> str:
        if (key := f"{channel_id}:{root_id}") in self._thread_context_attempted:
            return text
        self._thread_context_attempted.add(key)
        try:
            data = await self._api_get(f"/api/v4/posts/{root_id}/thread?perPage={max(1, self.config.thread_context_limit)}")
        except Exception as e:
            self.logger.warning("thread context unavailable for {}: {}", key, e)
            return text
        posts = cast(dict[str, dict[str, Any]], data.get("posts", {}))
        lines: list[str] = []
        for pid in cast(list[str], data.get("order", [])):
            post = posts.get(pid, {})
            if post.get("id") == root_id or not (msg_text := (post.get("message", "") or "").strip()):
                continue
            label = "bot" if post.get("user_id") == self._self_id else f"<{post.get('user_id', 'unknown')}>"
            if len(msg_text) > 500:
                msg_text = msg_text[:500] + "\u2026"
            lines.append(f"- {label}: {msg_text}")
        return ("Mattermost thread context before this mention:\n" + "\n".join(lines) + f"\n\nCurrent message:\n{text}") if lines else text

    async def send(self, msg: OutboundMessage) -> None:
        if isinstance(msg.event, ContextCompactionEvent) and not (msg.event.notify or self.show_compaction_notices):
            return
        if not self._http_client:
            raise ChannelNotReadyError("Mattermost client not initialized")
        try:
            meta = msg.metadata or {}
            root_id = self._stream_root(meta)
            file_ids = [await self._upload_file(msg.chat_id, p) for p in msg.media or []]
            if msg.content or file_ids:
                for i, chunk in enumerate(split_message(msg.content or " ", MATTERMOST_MAX_MESSAGE_LEN)):
                    await self._create_post(msg.chat_id, chunk,
                        root_id=root_id if self.config.reply_in_thread else None,
                        file_ids=(file_ids if i == 0 else None) or None)
            if not isinstance(msg.event, ProgressEvent) and (message_id := meta.get("message_id")):
                await self._finish_reactions(message_id, message_id)
        except Exception:
            self.logger.exception("Error sending message")
            raise

    async def _finish_reactions(self, incoming_id: str | None, done_id: str | None) -> None:
        if incoming_id:
            try:
                await self._remove_reaction(incoming_id, self.config.react_emoji)
            except Exception:
                self.logger.debug("remove reaction failed")
        if done_id and self.config.done_emoji:
            try:
                await self._add_reaction(done_id, self.config.done_emoji)
            except Exception:
                self.logger.debug("done reaction failed")

    @staticmethod
    def _stream_root(meta: dict[str, Any]) -> str | None:
        mm_meta = cast(dict[str, Any], nested) if isinstance(nested := meta.get("mattermost"), dict) else {}
        return mm_meta.get("root_id") or mm_meta.get("thread_ts") or meta.get("root_id")

    async def send_delta(self, chat_id: str, delta: str, metadata: dict[str, Any] | None = None, *,
        stream_id: str | None = None, stream_end: bool = False, resuming: bool = False,
        merge_next: bool = False) -> None:
        if not self._http_client:
            return
        meta, stream_id = metadata or {}, stream_id or chat_id
        if stream_end:
            final = (self._stream_committed.get(stream_id, "") or self._stream_buffers.get(stream_id, "")) + (delta or "")
            if resuming:
                if merge_next:
                    self._stream_buffers[stream_id] = self._stream_committed[stream_id] = final
                else:
                    self._clear_stream_state(stream_id)
                return
            if final:
                root_id = self._stream_root(meta) or self._stream_root_ids.get(stream_id)
                first_post_id: str | None = None
                try:
                    for chunk in split_message(final, MATTERMOST_MAX_MESSAGE_LEN):
                        post = await self._create_post(chat_id, chunk,
                            root_id=root_id if self.config.reply_in_thread else None)
                        if first_post_id is None:
                            first_post_id = post.get("id")
                except Exception:
                    self.logger.exception("stream final post failed")
                    raise
                await self._finish_reactions(meta.get("message_id"), first_post_id)
            self._clear_stream_state(stream_id)
            return
        if not delta.strip():
            return
        if root_id := self._stream_root(meta):
            self._stream_root_ids[stream_id] = root_id
        self._stream_buffers[stream_id] = self._stream_committed[stream_id] = self._stream_committed.get(stream_id, "") + delta

    def _clear_stream_state(self, stream_id: str) -> None:
        for m in (self._stream_root_ids, self._stream_posts, self._stream_buffers,
            self._stream_last_content, self._stream_committed):
            m.pop(stream_id, None)

    def _require_http_client(self) -> httpx.AsyncClient:
        if self._http_client is None:
            raise RuntimeError("Mattermost client is not started")
        return self._http_client

    async def _api_get(self, path: str) -> dict[str, Any]:
        resp = await self._require_http_client().get(path)
        resp.raise_for_status()
        return cast(dict[str, Any], resp.json())

    async def _api_post(self, path: str, json_data: dict[str, Any]) -> dict[str, Any]:
        resp = await self._require_http_client().post(path, json=json_data)
        resp.raise_for_status()
        return cast(dict[str, Any], resp.json())

    async def _create_post(self, channel_id: str, message: str, *, root_id: str | None = None,
        file_ids: list[str] | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"channel_id": channel_id, "message": message,
            **{k: v for k, v in (("root_id", root_id), ("file_ids", file_ids)) if v}}
        return await self._api_post("/api/v4/posts", body)

    async def _upload_file(self, channel_id: str, file_path: str) -> str:
        path = Path(file_path)
        resp = await self._require_http_client().post("/api/v4/files", data={"channel_id": channel_id},
            files={"files": (path.name, path.read_bytes())})
        resp.raise_for_status()
        infos = cast(list[dict[str, Any]], cast(dict[str, Any], resp.json()).get("file_infos", []))
        file_id = infos[0].get("id") if infos else None
        if not isinstance(file_id, str) or not file_id:
            raise ValueError(f"Mattermost upload returned no file id for {file_path}")
        return file_id

    async def _download_file(self, file_id: str) -> str | None:
        try:
            client = self._require_http_client()
            info = await self._api_get(f"/api/v4/files/{file_id}/info")
            out = Path(get_media_dir("mattermost")) / safe_filename(f"{file_id}_{Path(info.get('name', file_id)).name}")
            out.parent.mkdir(parents=True, exist_ok=True)
            dl = await client.get(f"/api/v4/files/{file_id}")
            dl.raise_for_status()
            out.write_bytes(dl.content)
            return str(out)
        except Exception as e:
            self.logger.warning("file download failed for {}: {}", file_id, e)
            return None

    async def _add_reaction(self, post_id: str, emoji: str) -> None:
        if self._self_id and emoji:
            await self._api_post("/api/v4/reactions", {"user_id": self._self_id, "post_id": post_id, "emoji_name": emoji})

    async def _remove_reaction(self, post_id: str, emoji: str) -> None:
        if not self._self_id or not emoji:
            return
        resp = await self._require_http_client().delete(f"/api/v4/users/{self._self_id}/posts/{post_id}/reactions/{emoji}")
        if resp.status_code >= 400:
            self.logger.debug("remove reaction failed: {} {}", resp.status_code, resp.text)

    async def _fetch_channel_info(self, channel_id: str) -> None:
        data = await self._api_get(f"/api/v4/channels/{channel_id}")
        if "type" in data:
            self._channel_types[channel_id] = _CHANNEL_TYPES.get(data.get("type", ""), "public")
        if "team_id" in data:
            self._channel_team_ids[channel_id] = data.get("team_id", "") or ""

    async def resolve_channel_type(self, channel_id: str) -> str:
        if channel_id not in self._channel_types:
            with suppress(Exception):
                await self._fetch_channel_info(channel_id)
        return self._channel_types.get(channel_id, "public")

    async def resolve_channel_team_id(self, channel_id: str) -> str:
        if channel_id not in self._channel_team_ids:
            with suppress(Exception):
                await self._fetch_channel_info(channel_id)
        return self._channel_team_ids.get(channel_id, "")
