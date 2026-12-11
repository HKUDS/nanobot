# pyright: reportPrivateUsage=false, reportUnusedFunction=false

from __future__ import annotations

import asyncio
import importlib.util
import time
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast

from pydantic import Field

from nanobot.bus.delivery import ChannelNotReadyError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ContextCompactionEvent, ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.command.application import build_help_text
from nanobot.command_copy import catalog, command_text, locale_code
from nanobot.config.network import NetworkConfig
from nanobot.config.paths import get_media_dir
from nanobot.config_base import Base
from nanobot.utils.helpers import safe_filename, split_message

DISCORD_AVAILABLE = importlib.util.find_spec("discord") is not None
if TYPE_CHECKING:
    import aiohttp
    import discord
    from discord import app_commands
    from discord.abc import Messageable

if DISCORD_AVAILABLE:
    import discord
    from discord import app_commands
    from discord.abc import Messageable

MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
MAX_MESSAGE_LEN = 2000  # Discord message character limit
TYPING_INTERVAL_S = 8


@dataclass
class _StreamBuf:
    """Per-chat streaming accumulator for progressive Discord message edits."""

    text: str = ""
    message: discord.Message | None = None
    last_edit: float = 0.0
    stream_id: str | None = None


class DiscordConfig(Base):
    """Discord channel configuration."""

    enabled: bool = False
    token: str = ""
    allow_from: list[str] = Field(default_factory=list)
    allow_channels: list[str] = Field(default_factory=list)  # Allowed channel IDs (empty = all)
    intents: int = 37377
    group_policy: Literal["mention", "open"] = "mention"
    read_receipt_emoji: str = "👀"
    working_emoji: str = "🔧"
    working_emoji_delay: float = 2.0
    streaming: bool = True
    reply_to_message: bool = False
    use_proxy: bool = False


if DISCORD_AVAILABLE:

    def _description(key: str) -> app_commands.locale_str:
        return app_commands.locale_str(command_text(key, "en"), key=key)

    class _CommandTranslator(app_commands.Translator):
        async def translate(
            self, string: app_commands.locale_str, locale: discord.Locale,
            context: app_commands.TranslationContextTypes,
        ) -> str | None:
            # Only descriptions carry a catalog key; command and option names stay literal.
            key = string.extras.get("key")
            return catalog()[key].get(locale_code(locale.value)) if key else None

    class DiscordBotClient(discord.Client):
        """discord.py client that forwards events to the channel."""

        def __init__(
            self,
            channel: DiscordChannel,
            *,
            intents: discord.Intents,
            proxy: str | None = None,
            proxy_auth: aiohttp.BasicAuth | None = None,
        ) -> None:
            super().__init__(intents=intents, proxy=proxy, proxy_auth=proxy_auth)
            self._channel = channel
            self.tree = app_commands.CommandTree(self)
            self._register_app_commands()

        async def setup_hook(self) -> None:
            await self.tree.set_translator(_CommandTranslator())

        async def on_ready(self) -> None:
            self._channel._bot_user_id = str(self.user.id) if self.user else None
            self._channel.logger.info("bot connected as user {}", self._channel._bot_user_id)
            try:
                synced = await self.tree.sync()
                self._channel.logger.info("app commands synced: {}", len(synced))
            except Exception as e:
                self._channel.logger.warning("app command sync failed: {}", e)

        async def on_message(self, message: discord.Message) -> None:
            if self._channel._client is not self or not self._channel.is_running:
                return
            await self._channel._handle_discord_message(message)

        async def on_thread_delete(self, thread: discord.Thread) -> None:
            self._channel._forget_channel(thread)

        async def on_thread_update(self, before: discord.Thread, after: discord.Thread) -> None:
            if getattr(after, "archived", False):
                self._channel._forget_channel(after)
            else:
                self._channel._remember_channel(after)

        async def _reply_ephemeral(self, interaction: discord.Interaction, text: str) -> bool:
            try:
                await interaction.response.send_message(text, ephemeral=True)
                return True
            except Exception as e:
                self._channel.logger.warning("interaction response failed: {}", e)
                return False

        async def _resolve_interaction_channel(
            self,
            interaction: discord.Interaction,
        ) -> Any | None:
            channel_id = interaction.channel_id
            if channel_id is None:
                return None
            channel = getattr(interaction, "channel", None) or self.get_channel(channel_id)
            if channel is None:
                try:
                    channel = await self.fetch_channel(channel_id)
                except Exception as e:
                    self._channel.logger.warning("interaction channel {} unavailable: {}", channel_id, e)
                    return None
            self._channel._remember_channel(channel)
            return channel

        async def _interaction_channel_allowed(
            self,
            interaction: discord.Interaction,
            channel: Any | None,
        ) -> bool:
            allow_channels = self._channel.config.allow_channels
            if not allow_channels:
                return True
            if channel is None:
                channel_id = interaction.channel_id
                return channel_id is not None and str(channel_id) in allow_channels
            channel_ids = self._channel._channel_allow_keys(channel)
            return not channel_ids.isdisjoint(allow_channels)

        async def _forward_slash_command(
            self,
            interaction: discord.Interaction,
            command: str,
        ) -> None:
            locale = interaction.locale.value
            sender_id = str(interaction.user.id)
            channel_id = interaction.channel_id

            if channel_id is None:
                self._channel.logger.warning("slash command missing channel_id: {}", command)
                return

            if not self._channel.is_allowed(sender_id):
                await self._reply_ephemeral(interaction, command_text("native.denied", locale))
                return

            channel = await self._resolve_interaction_channel(interaction)
            if not await self._interaction_channel_allowed(interaction, channel):
                await self._reply_ephemeral(interaction, command_text("native.channelDenied", locale))
                return

            await self._reply_ephemeral(interaction, command_text("native.processing", locale, command=command))

            metadata: dict[str, Any] = {
                "interaction_id": str(interaction.id),
                "locale": locale,
                "guild_id": str(interaction.guild_id) if interaction.guild_id else None,
                "is_slash_command": True,
            }
            session_key = None
            if channel is not None:
                parent_channel_id = self._channel._channel_parent_key(channel)
                if parent_channel_id is not None:
                    metadata["parent_channel_id"] = parent_channel_id
                    metadata["context_chat_id"] = parent_channel_id
                    metadata["thread_id"] = str(channel_id)
                    session_key = f"{self._channel.name}:{parent_channel_id}:thread:{channel_id}"

            await self._channel._handle_message(
                sender_id=sender_id,
                chat_id=str(channel_id),
                content=command,
                metadata=metadata,
                session_key=session_key,
            )

        def _register_app_commands(self) -> None:
            def register_simple(name: str) -> None:
                @self.tree.command(name=name, description=_description(f"palette.{name}.description"))
                async def command_handler(interaction: discord.Interaction) -> None:
                    await self._forward_slash_command(interaction, f"/{name}")

            for name in ("new", "stop", "cancel_goal", "restart", "status"):
                register_simple(name)

            @self.tree.command(name="model", description=_description("palette.model.description"))
            @app_commands.describe(preset=_description("native.presetDescription"))
            async def model_command(
                interaction: discord.Interaction,
                preset: str | None = None,
            ) -> None:
                preset = (preset or "").strip()
                command_text = f"/model {preset}" if preset else "/model"
                await self._forward_slash_command(interaction, command_text)

            @self.tree.command(name="trigger", description=_description("palette.trigger.description"))
            @app_commands.describe(name=_description("native.triggerNameDescription"))
            async def trigger_command(
                interaction: discord.Interaction,
                name: str,
            ) -> None:
                name = name.strip()
                command_text = f"/trigger {name}" if name else "/trigger"
                await self._forward_slash_command(interaction, command_text)

            @self.tree.command(name="help", description=_description("palette.help.description"))
            async def help_command(interaction: discord.Interaction) -> None:
                locale = interaction.locale.value
                if not self._channel.is_allowed(str(interaction.user.id)):
                    await self._reply_ephemeral(interaction, command_text("native.denied", locale))
                    return
                channel = await self._resolve_interaction_channel(interaction)
                if not await self._interaction_channel_allowed(interaction, channel):
                    await self._reply_ephemeral(interaction, command_text("native.channelDenied", locale))
                    return
                await self._reply_ephemeral(interaction, build_help_text(locale=locale))

            @self.tree.error
            async def on_app_command_error(
                interaction: discord.Interaction,
                error: app_commands.AppCommandError,
            ) -> None:
                command_name = interaction.command.qualified_name if interaction.command else "?"
                self._channel.logger.warning(
                    "app command failed user={} channel={} cmd={} error={}",
                    interaction.user.id,
                    interaction.channel_id,
                    command_name,
                    error,
                )

        async def send_outbound(self, msg: OutboundMessage) -> None:
            """Send a nanobot outbound message using Discord transport rules."""
            compaction = msg.event if isinstance(msg.event, ContextCompactionEvent) else None
            if compaction is not None and not (
                compaction.notify or self._channel.show_compaction_notices
            ):
                return
            # A compaction's outcome replaces its own start notice in place, so
            # the lifecycle stays visible as one message instead of two (#5719).
            # Without a stored notice (restart, edit refused) it is sent as usual.
            if compaction is not None and compaction.phase != "started":
                notice = self._channel._compaction_notices.pop(
                    (msg.chat_id, compaction.compaction_id),
                    None,
                )
                if notice is not None and await self._edit_compaction_notice(notice, msg.content or ""):
                    return

            channel_id = int(msg.chat_id)

            channel = self._channel._known_channels.get(msg.chat_id) or self.get_channel(channel_id)
            if channel is None:
                try:
                    channel = await self.fetch_channel(channel_id)
                except Exception as e:
                    self._channel.logger.warning("channel {} unavailable: {}", msg.chat_id, e)
                    raise

            messageable_channel = cast(Messageable, channel)
            reply_to = self._channel._reply_target(msg.metadata, explicit=msg.reply_to)
            reference, mention_settings = self._channel._build_reply_context(
                messageable_channel,
                reply_to,
                fail_if_not_exists=msg.reply_to is not None,
            )
            sent_media = False
            failed_media: list[str] = []

            for media_path in msg.media or []:
                if await self._send_file(
                    messageable_channel,
                    media_path,
                    reference=reference if not sent_media else None,
                    mention_settings=mention_settings,
                ):
                    sent_media = True
                else:
                    failed_media.append(Path(media_path).name)

            for index, chunk in enumerate(
                self._build_chunks(msg.content or "", failed_media, sent_media)
            ):
                kwargs: dict[str, Any] = {"content": chunk}
                if index == 0 and reference is not None and not sent_media:
                    kwargs["reference"] = reference
                    kwargs["allowed_mentions"] = mention_settings
                sent = await messageable_channel.send(**kwargs)
                if compaction is not None and compaction.phase == "started" and index == 0:
                    self._channel._remember_compaction_notice(
                        msg.chat_id,
                        compaction.compaction_id,
                        sent,
                    )

        async def _edit_compaction_notice(self, notice: discord.Message, content: str) -> bool:
            if not content:
                return False
            try:
                await notice.edit(content=content)
            except Exception as e:
                self._channel.logger.warning("compaction notice edit failed, sending instead: {}", e)
                return False
            return True

        async def _send_file(
            self,
            channel: Messageable,
            file_path: str,
            *,
            reference: discord.MessageReference | None,
            mention_settings: discord.AllowedMentions,
        ) -> bool:
            path = Path(file_path)
            if not path.is_file():
                self._channel.logger.warning("file not found, skipping: {}", file_path)
                return False

            if path.stat().st_size > MAX_ATTACHMENT_BYTES:
                self._channel.logger.warning("file too large (>20MB), skipping: {}", path.name)
                return False

            try:
                kwargs: dict[str, Any] = {"file": discord.File(path)}
                if reference is not None:
                    kwargs["reference"] = reference
                    kwargs["allowed_mentions"] = mention_settings
                await channel.send(**kwargs)
                self._channel.logger.info("file sent: {}", path.name)
                return True
            except Exception:
                self._channel.logger.exception("Error sending file {}", path.name)
                return False

        @staticmethod
        def _build_chunks(content: str, failed_media: list[str], sent_media: bool) -> list[str]:
            """Build outbound text chunks, including attachment-failure fallback text."""
            chunks = split_message(content, MAX_MESSAGE_LEN)
            if chunks or not failed_media or sent_media:
                return chunks
            fallback = "\n".join(f"[attachment: {name} - send failed]" for name in failed_media)
            return split_message(fallback, MAX_MESSAGE_LEN)

class DiscordChannel(BaseChannel):
    """Discord channel using discord.py."""

    name = "discord"
    display_name = "Discord"
    uses_shared_proxy = True
    _STREAM_EDIT_INTERVAL = 0.8

    @classmethod
    def default_config(cls) -> dict[str, Any]:
        return DiscordConfig().model_dump(by_alias=True)

    @staticmethod
    def _channel_key(channel_or_id: Any) -> str:
        """Normalize channel-like objects and ids to a stable string key."""
        channel_id = getattr(channel_or_id, "id", channel_or_id)
        return str(channel_id)

    @classmethod
    def _channel_allow_keys(cls, channel: Any) -> set[str]:
        """Return channel IDs that can satisfy allow_channels for this channel."""
        keys = {cls._channel_key(channel)}
        if parent_key := cls._channel_parent_key(channel):
            keys.add(parent_key)
        return keys

    @classmethod
    def _channel_parent_key(cls, channel: Any) -> str | None:
        """Return the parent channel key for a Discord thread-like channel."""
        parent_id = getattr(channel, "parent_id", None)
        if parent_id is not None:
            return cls._channel_key(parent_id)
        parent = getattr(channel, "parent", None)
        if parent is not None:
            return cls._channel_key(parent)
        return None

    def _reply_target(
        self,
        metadata: dict[str, Any] | None,
        *,
        explicit: str | None = None,
    ) -> str | None:
        if explicit:
            return explicit
        if not self.config.reply_to_message or not metadata:
            return None
        message_id = metadata.get("message_id")
        return str(message_id) if message_id is not None else None

    def _build_reply_context(
        self,
        channel: Messageable,
        reply_to: str | None,
        *,
        fail_if_not_exists: bool,
    ) -> tuple[discord.MessageReference | None, discord.AllowedMentions]:
        mention_settings = discord.AllowedMentions(replied_user=False)
        if not reply_to:
            return None, mention_settings
        try:
            message_id = int(reply_to)
        except ValueError:
            self.logger.warning("Invalid reply target: {}", reply_to)
            return None, mention_settings

        partial = cast(Any, channel).get_partial_message(message_id)
        return partial.to_reference(fail_if_not_exists=fail_if_not_exists), mention_settings

    def __init__(
        self, config: Any, bus: MessageBus, *, network: NetworkConfig | None = None,
    ):
        if isinstance(config, dict):
            config = DiscordConfig.model_validate(config)
        super().__init__(config, bus, network=network)
        self.config: DiscordConfig = config
        self._proxy = self.network.resolve_proxy(self.config.use_proxy)
        self._client: DiscordBotClient | None = None
        self._typing_tasks: dict[str, asyncio.Task[None]] = {}
        self._bot_user_id: str | None = None
        self._pending_reactions: dict[str, Any] = {}
        self._compaction_notices: dict[tuple[str, str], discord.Message] = {}
        self._working_emoji_tasks: dict[str, set[asyncio.Task[None]]] = {}
        self._inbound_tasks: set[asyncio.Task[Any]] = set()
        self._stream_bufs: dict[str, _StreamBuf] = {}
        self._known_channels: dict[str, Any] = {}

    def _remember_channel(self, channel: Any) -> None:
        self._known_channels[self._channel_key(channel)] = channel

    def _forget_channel(self, channel_or_id: Any) -> None:
        self._known_channels.pop(self._channel_key(channel_or_id), None)

    async def start(self) -> None:
        """Start the Discord client."""
        if not DISCORD_AVAILABLE:
            self.logger.error("discord.py not installed. Run: nanobot plugins enable discord")
            return

        if not self.config.token:
            self.logger.error("bot token not configured")
            return

        try:
            intents = discord.Intents.none()
            intents.value = self.config.intents

            self._client = DiscordBotClient(
                self,
                intents=intents,
                proxy=self._proxy,
            )
        except Exception:
            self.logger.exception("Failed to initialize client")
            self._client = None
            self._running = False
            return

        self._running = True
        self.logger.info("Starting client via discord.py...")

        try:
            await self._client.start(self.config.token)
        except asyncio.CancelledError:
            raise
        except Exception:
            self.logger.exception("client startup failed")
        finally:
            self._running = False
            await self._reset_runtime_state()

    async def stop(self) -> None:
        """Stop the Discord channel."""
        self._running = False
        await self._reset_runtime_state()

    def _remember_compaction_notice(
        self,
        chat_id: str,
        compaction_id: str,
        message: discord.Message,
    ) -> None:
        self._compaction_notices[(chat_id, compaction_id)] = message

    async def send(self, msg: OutboundMessage) -> None:
        """Send a message through Discord using discord.py."""
        client = self._client
        if client is None or not client.is_ready():
            raise ChannelNotReadyError("Discord client is not ready")

        is_progress = isinstance(msg.event, ProgressEvent)

        try:
            await client.send_outbound(msg)
        except Exception:
            self.logger.exception("Error sending message")
            raise
        finally:
            if not is_progress:
                await self._stop_typing(msg.chat_id)
                await self._clear_reactions(msg.chat_id)

    async def _send_initial_stream_message(
        self,
        target: Any,
        content: str,
        metadata: dict[str, Any] | None,
    ) -> Any:
        reply_to = self._reply_target(metadata)
        kwargs: dict[str, Any] = {"content": content}
        if reply_to:
            reference, mention_settings = self._build_reply_context(
                target,
                reply_to,
                fail_if_not_exists=False,
            )
            if reference is not None:
                kwargs["reference"] = reference
                kwargs["allowed_mentions"] = mention_settings
        return await target.send(**kwargs)

    async def _cleanup_stream(self, chat_id: str) -> None:
        self._stream_bufs.pop(chat_id, None)
        await self._stop_typing(chat_id)
        await self._clear_reactions(chat_id)

    async def send_delta(
        self,
        chat_id: str,
        delta: str,
        metadata: dict[str, Any] | None = None,
        *,
        stream_id: str | None = None,
        stream_end: bool = False,
        resuming: bool = False,
        merge_next: bool = False,
    ) -> None:
        """Progressive Discord delivery: send once, then edit until the stream ends."""
        client = self._client
        if client is None or not client.is_ready():
            self.logger.warning("client not ready; dropping stream delta")
            return

        if stream_end and merge_next:
            if not delta:
                return
            stream_end = False

        if stream_end:
            buf = self._stream_bufs.get(chat_id)
            stream_mismatch = (
                buf is not None
                and stream_id is not None
                and buf.stream_id is not None
                and buf.stream_id != stream_id
            )
            if stream_mismatch:
                if not delta:
                    return
                buf = _StreamBuf(stream_id=stream_id)
                self._stream_bufs[chat_id] = buf
            candidate_text = (buf.text if buf is not None else "") + delta
            if not candidate_text.strip():
                await self._cleanup_stream(chat_id)
                return
            if buf is None:
                buf = _StreamBuf(stream_id=stream_id)
                self._stream_bufs[chat_id] = buf
            elif buf.stream_id is None:
                buf.stream_id = stream_id
            if buf.message is None:
                target = await self._resolve_channel(chat_id)
                if target is None:
                    self.logger.warning("stream target {} unavailable", chat_id)
                    await self._cleanup_stream(chat_id)
                    return
                chunks = split_message(candidate_text, MAX_MESSAGE_LEN)
                if not chunks:
                    await self._cleanup_stream(chat_id)
                    return
                try:
                    buf.message = await self._send_initial_stream_message(
                        target,
                        chunks[0],
                        metadata,
                    )
                    buf.last_edit = time.monotonic()
                    for extra_chunk in chunks[1:]:
                        await target.send(content=extra_chunk)
                except Exception as e:
                    self.logger.warning("stream initial send failed: {}", e)
                    raise
                await self._cleanup_stream(chat_id)
                return
            await self._finalize_stream(chat_id, buf, buf.message, text=candidate_text)
            return

        buf = self._stream_bufs.get(chat_id)
        if buf is None or (
            stream_id is not None and buf.stream_id is not None and buf.stream_id != stream_id
        ):
            buf = _StreamBuf(stream_id=stream_id)
            self._stream_bufs[chat_id] = buf
        elif buf.stream_id is None:
            buf.stream_id = stream_id

        candidate_text = buf.text + delta
        if not candidate_text.strip():
            buf.text = candidate_text
            return

        target = await self._resolve_channel(chat_id)
        if target is None:
            buf.text = candidate_text
            self.logger.warning("stream target {} unavailable", chat_id)
            return

        now = time.monotonic()
        if buf.message is None:
            chunks = split_message(candidate_text, MAX_MESSAGE_LEN)
            if not chunks:
                buf.text = candidate_text
                return
            try:
                buf.message = await self._send_initial_stream_message(
                    target,
                    chunks[0],
                    metadata,
                )
                buf.text = candidate_text
                buf.last_edit = now
            except Exception as e:
                self.logger.warning("stream initial send failed: {}", e)
                raise
            return

        if (now - buf.last_edit) < self._STREAM_EDIT_INTERVAL:
            buf.text = candidate_text
            return

        chunks = split_message(candidate_text, MAX_MESSAGE_LEN)
        if not chunks:
            buf.text = candidate_text
            return
        try:
            await buf.message.edit(content=chunks[0])
            buf.text = candidate_text
            buf.last_edit = now
        except Exception as e:
            self.logger.warning("stream edit failed: {}", e)
            raise

    async def _handle_discord_message(self, message: discord.Message) -> None:
        task = asyncio.current_task()
        if task is not None:
            self._inbound_tasks.add(task)
        try:
            await self._process_discord_message(message)
        finally:
            if task is not None:
                self._inbound_tasks.discard(task)

    async def _process_discord_message(self, message: discord.Message) -> None:
        """Handle incoming Discord messages from discord.py.

        Self-loop guard: only drop messages from this bot's own account. Messages
        from other bots are allowed through so multi-agent setups (one bot asking
        another for help, a bot mentioning another by @name, etc.) can work.
        Bot-from-bot loops are still prevented per-instance because each bot
        still ignores its own outbound messages. (#3217)
        """
        if self._bot_user_id is not None and str(message.author.id) == self._bot_user_id:
            return
        if self._is_system_message(message):
            return

        sender_id = str(message.author.id)
        channel_id = self._channel_key(message.channel)
        self._remember_channel(message.channel)
        content = message.content or ""

        if not self._should_accept_inbound(message, sender_id, content):
            return

        media_paths, attachment_markers = await self._download_attachments(message.attachments)
        full_content = self._compose_inbound_content(content, attachment_markers)
        metadata = self._build_inbound_metadata(message)
        parent_channel_id = self._channel_parent_key(message.channel)
        session_key = None
        if parent_channel_id is not None:
            metadata["parent_channel_id"] = parent_channel_id
            metadata["context_chat_id"] = parent_channel_id
            metadata["thread_id"] = channel_id
            session_key = f"{self.name}:{parent_channel_id}:thread:{channel_id}"

        await self._start_typing(message.channel)

        try:
            await message.add_reaction(self.config.read_receipt_emoji)
            self._pending_reactions[channel_id] = message
        except Exception as e:
            self.logger.debug("Failed to add read receipt reaction: {}", e)

        # Delayed working indicator (cosmetic — not tied to subagent lifecycle)
        async def _delayed_working_emoji() -> None:
            await asyncio.sleep(self.config.working_emoji_delay)
            with suppress(Exception):
                await message.add_reaction(self.config.working_emoji)

        task = asyncio.create_task(_delayed_working_emoji())
        self._working_emoji_tasks.setdefault(channel_id, set()).add(task)

        def reaction_done(done: asyncio.Task[None]) -> None:
            tasks = self._working_emoji_tasks.get(channel_id)
            if tasks is not None:
                tasks.discard(done)
                if not tasks:
                    self._working_emoji_tasks.pop(channel_id, None)

        task.add_done_callback(reaction_done)

        try:
            await self._handle_message(
                sender_id=sender_id,
                chat_id=channel_id,
                content=full_content,
                media=media_paths,
                metadata=metadata,
                session_key=session_key,
                is_dm=message.guild is None,
            )
        except Exception:
            await self._clear_reactions(channel_id)
            await self._stop_typing(channel_id)
            raise

    async def _on_message(self, message: discord.Message) -> None:
        """Backward-compatible alias for legacy tests/callers."""
        await self._handle_discord_message(message)

    async def _resolve_channel(self, chat_id: str) -> Any | None:
        client = self._client
        if client is None or not client.is_ready():
            return None
        channel = self._known_channels.get(chat_id)
        if channel is not None:
            return channel
        channel_id = int(chat_id)
        channel = client.get_channel(channel_id)
        if channel is not None:
            return channel
        try:
            return await client.fetch_channel(channel_id)
        except Exception as e:
            self.logger.warning("channel {} unavailable: {}", chat_id, e)
            return None

    async def _finalize_stream(
        self,
        chat_id: str,
        buf: _StreamBuf,
        message: discord.Message,
        *,
        text: str | None = None,
    ) -> None:
        final_text = buf.text if text is None else text
        chunks = split_message(final_text, MAX_MESSAGE_LEN)
        if not chunks:
            await self._cleanup_stream(chat_id)
            return

        try:
            await message.edit(content=chunks[0])
        except Exception as e:
            self.logger.warning("final stream edit failed: {}", e)
            raise

        target = message.channel

        for extra_chunk in chunks[1:]:
            await target.send(content=extra_chunk)

        await self._cleanup_stream(chat_id)

    def _should_accept_inbound(
        self,
        message: discord.Message,
        sender_id: str,
        content: str,
    ) -> bool:
        # Reject unauthorized guild messages before any side effects, but let DMs
        # reach BaseChannel._handle_message so it can issue a pairing code.
        if message.guild is not None and not self.is_allowed(sender_id):
            return False
        allow_channels = self.config.allow_channels
        if allow_channels:
            channel_ids = self._channel_allow_keys(message.channel)
            if channel_ids.isdisjoint(allow_channels):
                return False
        if message.guild is not None and not self._should_respond_in_group(message, content):
            return False
        return True

    async def _download_attachments(
        self,
        attachments: list[discord.Attachment],
    ) -> tuple[list[str], list[str]]:
        media_paths: list[str] = []
        markers: list[str] = []
        media_dir = get_media_dir("discord")

        for attachment in attachments:
            filename = attachment.filename or "attachment"
            if attachment.size and attachment.size > MAX_ATTACHMENT_BYTES:
                markers.append(f"[attachment: {filename} - too large]")
                continue
            try:
                media_dir.mkdir(parents=True, exist_ok=True)
                safe_name = safe_filename(filename)
                file_path = media_dir / f"{attachment.id}_{safe_name}"
                await attachment.save(file_path)
                media_paths.append(str(file_path))
                markers.append(f"[attachment: {file_path.name}]")
            except Exception as e:
                self.logger.warning("Failed to download attachment: {}", e)
                markers.append(f"[attachment: {filename} - download failed]")

        return media_paths, markers

    @staticmethod
    def _compose_inbound_content(content: str, attachment_markers: list[str]) -> str:
        """Combine message text with attachment markers."""
        content_parts = [content] if content else []
        content_parts.extend(attachment_markers)
        return "\n".join(part for part in content_parts if part) or "[empty message]"

    @staticmethod
    def _is_system_message(message: discord.Message) -> bool:
        """Return True for Discord system messages that carry no user prompt."""
        message_type = getattr(message, "type", discord.MessageType.default)
        return message_type not in {discord.MessageType.default, discord.MessageType.reply}

    @staticmethod
    def _build_inbound_metadata(message: discord.Message) -> dict[str, str | None]:
        """Build metadata for inbound Discord messages."""
        reply_to = (
            str(message.reference.message_id)
            if message.reference and message.reference.message_id
            else None
        )
        return {
            "message_id": str(message.id),
            "guild_id": str(message.guild.id) if message.guild else None,
            "reply_to": reply_to,
        }

    def _should_respond_in_group(self, message: discord.Message, content: str) -> bool:
        if self.config.group_policy == "open":
            return True

        if self.config.group_policy == "mention":
            bot_user_id = self._bot_user_id
            if bot_user_id is None and self._client and self._client.user:
                bot_user_id = str(self._client.user.id)
            if bot_user_id is None:
                self.logger.debug(
                    "message in {} ignored (bot identity unavailable)", message.channel.id
                )
                return False

            if any(str(user.id) == bot_user_id for user in message.mentions):
                return True
            if bot_user_id in {str(user_id) for user_id in getattr(message, "raw_mentions", [])}:
                return True
            if f"<@{bot_user_id}>" in content or f"<@!{bot_user_id}>" in content:
                return True
            if self._references_bot_message(message, bot_user_id):
                return True

            self.logger.debug("message in {} ignored (bot not mentioned)", message.channel.id)
            return False

        return True

    @staticmethod
    def _references_bot_message(message: discord.Message, bot_user_id: str) -> bool:
        """Return True when a Discord reply targets a message authored by this bot."""
        reference = getattr(message, "reference", None)
        if reference is None:
            return False
        referenced_message = getattr(reference, "resolved", None) or getattr(
            reference, "cached_message", None
        )
        author = getattr(referenced_message, "author", None)
        return str(getattr(author, "id", "")) == bot_user_id

    async def _start_typing(self, channel: Messageable) -> None:
        channel_id = self._channel_key(channel)
        await self._stop_typing(channel_id)

        async def typing_loop() -> None:
            while self._running:
                try:
                    async with channel.typing():
                        await asyncio.sleep(TYPING_INTERVAL_S)
                except asyncio.CancelledError:
                    return
                except Exception as e:
                    self.logger.debug("typing indicator failed for {}: {}", channel_id, e)
                    return

        self._typing_tasks[channel_id] = asyncio.create_task(typing_loop())

    async def _stop_typing(self, channel_id: str) -> None:
        task = self._typing_tasks.pop(self._channel_key(channel_id), None)
        if task is None:
            return
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

    async def _clear_reactions(self, chat_id: str) -> None:
        # Keep tasks owned until done, so a concurrent reset can drain them too.
        tasks = tuple(self._working_emoji_tasks.get(chat_id, ()))
        # Snapshot before yielding; a newer receipt must survive this cleanup.
        msg_obj = self._pending_reactions.pop(chat_id, None)
        bot_user = self._client.user if self._client else None
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

        if msg_obj is None:
            return
        for emoji in (self.config.read_receipt_emoji, self.config.working_emoji):
            with suppress(Exception):
                await msg_obj.remove_reaction(emoji, bot_user)

    async def _cancel_all_typing(self) -> None:
        channel_ids = list(self._typing_tasks)
        for channel_id in channel_ids:
            await self._stop_typing(channel_id)

    async def _cancel_all_reactions(self) -> None:
        tasks = tuple(task for group in self._working_emoji_tasks.values() for task in group)
        self._pending_reactions.clear()
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._working_emoji_tasks.clear()

    async def _reset_runtime_state(self) -> None:
        self._running = False
        # Drain callbacks before clearing the state they can still create after an await.
        current = asyncio.current_task()
        inbound = tuple(task for task in self._inbound_tasks if task is not current)
        for task in inbound:
            task.cancel()
        if inbound:
            await asyncio.gather(*inbound, return_exceptions=True)
        await self._cancel_all_typing()
        await self._cancel_all_reactions()
        self._compaction_notices.clear()
        self._stream_bufs.clear()
        self._known_channels.clear()
        if self._client is not None and not self._client.is_closed():
            try:
                await self._client.close()
            except Exception as e:
                self.logger.warning("client close failed: {}", e)
        self._client = None
        self._bot_user_id = None
