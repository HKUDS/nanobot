import asyncio
import time
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

try:
    import telegram
except ImportError:
    pytest.skip("Telegram dependencies not installed (python-telegram-bot)", allow_module_level=True)

from nanobot.bus.delivery import ChannelNotReadyError
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.bus.runtime_events import RuntimeEventContext, TurnCompleted
from nanobot.channels.manager import ChannelManager
from nanobot.channels.telegram.manifest import SETUP_SPEC
from nanobot.channels.telegram.runtime import (
    TELEGRAM_HTML_MAX_LEN,
    TELEGRAM_MAX_MESSAGE_LEN,
    TELEGRAM_REPLY_CONTEXT_MAX_LEN,
    TELEGRAM_RICH_DRAFT_MIN_INTERVAL,
    TELEGRAM_RICH_MAX_LEN,
    TelegramChannel,
    TelegramConfig,
    _LivenessTrackedRequest,
    _markdown_to_telegram_html,
    _split_telegram_markdown,
    _StreamBuf,
    _strip_md_block,
    _telegram_command_text,
)
from nanobot.command.results import command_reply, line, message_text
from nanobot.command_copy import command_text
from nanobot.config.live_settings import SettingsStore
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import AgentDefaults
from nanobot.events import ContextCompactionEvent
from nanobot.providers.base import LLMResponse


class _FakeHTTPXRequest:
    instances: list["_FakeHTTPXRequest"] = []

    def __init__(self, **kwargs) -> None:
        self.kwargs = kwargs
        self.__class__.instances.append(self)

    @classmethod
    def clear(cls) -> None:
        cls.instances.clear()


class _FakeUpdater:
    def __init__(self, on_start_polling) -> None:
        self._on_start_polling = on_start_polling
        self.start_polling_kwargs = None
        self.start_webhook_kwargs = None

    async def start_polling(self, **kwargs) -> None:
        self.start_polling_kwargs = kwargs
        self._on_start_polling()

    async def start_webhook(self, **kwargs) -> None:
        self.start_webhook_kwargs = kwargs
        self._on_start_polling()

    async def stop(self) -> None:
        pass


class _FakeBot:
    def __init__(self) -> None:
        self.sent_messages: list[dict] = []
        self.sent_media: list[dict] = []
        self.menus = {}
        self.get_me_calls = 0
        self.shutdown_calls = 0

    async def shutdown(self) -> None:
        self.shutdown_calls += 1

    async def get_me(self):
        self.get_me_calls += 1
        return SimpleNamespace(id=999, username="nanobot_test")

    async def set_my_commands(self, commands, *, language_code=None) -> None:
        self.menus[language_code] = {cmd.command: cmd.description for cmd in commands}

    async def send_message(self, **kwargs):
        self.sent_messages.append(kwargs)
        return SimpleNamespace(message_id=len(self.sent_messages))

    async def send_photo(self, **kwargs) -> None:
        self.sent_media.append({"kind": "photo", **kwargs})

    async def send_video(self, **kwargs) -> None:
        self.sent_media.append({"kind": "video", **kwargs})

    async def send_voice(self, **kwargs) -> None:
        self.sent_media.append({"kind": "voice", **kwargs})

    async def send_audio(self, **kwargs) -> None:
        self.sent_media.append({"kind": "audio", **kwargs})

    async def send_document(self, **kwargs) -> None:
        self.sent_media.append({"kind": "document", **kwargs})

    async def send_chat_action(self, **kwargs) -> None:
        pass

    async def get_file(self, file_id: str):
        """Return a fake file that 'downloads' to a path (for reply-to-media tests)."""
        async def _fake_download(path) -> None:
            pass
        return SimpleNamespace(download_to_drive=_fake_download)


class _FakeApp:
    def __init__(self, on_start_polling) -> None:
        self.bot = _FakeBot()
        self.updater = _FakeUpdater(on_start_polling)
        self.handlers = []
        self.error_handlers = []

    def add_error_handler(self, handler) -> None:
        self.error_handlers.append(handler)

    def add_handler(self, handler) -> None:
        self.handlers.append(handler)

    async def initialize(self) -> None:
        pass

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def shutdown(self) -> None:
        pass


class _FakeBuilder:
    def __init__(self, app: _FakeApp) -> None:
        self.app = app
        self.token_value = None
        self.request_value = None
        self.get_updates_request_value = None

    def token(self, token: str):
        self.token_value = token
        return self

    def request(self, request):
        self.request_value = request
        return self

    def get_updates_request(self, request):
        self.get_updates_request_value = request
        return self

    def proxy(self, _proxy):
        raise AssertionError("builder.proxy should not be called when request is set")

    def get_updates_proxy(self, _proxy):
        raise AssertionError("builder.get_updates_proxy should not be called when request is set")

    def build(self):
        return self.app


def _install_ready_app(channel: TelegramChannel) -> _FakeApp:
    """Install the ready app state expected by ordinary send tests."""
    app = _FakeApp(lambda: None)
    channel._app = app
    channel._app_ready.set()
    return app


def _make_channel(
    *,
    ready: bool = True,
    bus: MessageBus | None = None,
    network: NetworkConfig | None = None,
    **config_kwargs,
) -> TelegramChannel:
    defaults = {"enabled": True, "token": "123:abc", "allow_from": ["*"]}
    defaults.update(config_kwargs)
    channel = TelegramChannel(TelegramConfig(**defaults), bus or MessageBus(), network=network)
    if ready:
        _install_ready_app(channel)
    return channel


def _make_telegram_update(
    *,
    chat_type: str = "group",
    text: str | None = None,
    caption: str | None = None,
    entities=None,
    caption_entities=None,
    reply_to_message=None,
    location=None,
):
    user = SimpleNamespace(id=12345, username="alice", first_name="Alice")
    message = SimpleNamespace(
        chat=SimpleNamespace(type=chat_type, is_forum=False),
        chat_id=-100123,
        text=text,
        caption=caption,
        entities=entities or [],
        caption_entities=caption_entities or [],
        reply_to_message=reply_to_message,
        photo=None,
        voice=None,
        audio=None,
        document=None,
        location=location,
        media_group_id=None,
        message_thread_id=None,
        message_id=1,
    )
    return SimpleNamespace(message=message, effective_user=user)


def _assert_code_blocks_render_balanced(chunks: list[str]) -> None:
    for chunk in chunks:
        html = _markdown_to_telegram_html(chunk)
        assert html.count("<pre><code>") == html.count("</code></pre>")


def _compaction_message(phase: str, compaction_id: str = "c1") -> OutboundMessage:
    return OutboundMessage(
        channel="telegram",
        chat_id="999",
        content={
            "started": "Compressing context…",
            "succeeded": "Context compacted.",
            "failed": "Unable to compact context.",
            "cancelled": "Context compaction cancelled.",
        }[phase],
        event=ContextCompactionEvent(compaction_id=compaction_id, phase=phase, notify=True),
    )


def test_split_telegram_markdown_code_block_boundaries() -> None:
    # Splitting inside a code block moves the cut before the opening fence.
    for prefix in ("Intro paragraph.\n", "Intro paragraph. "):
        content = prefix + "```python\nprint('a')\nprint('b')\n```\nDone"
        chunks = _split_telegram_markdown(content, max_len=35)
        assert chunks[0] == prefix, f"prefix={prefix!r}"
        assert chunks[1].startswith("```python\nprint('a')"), f"prefix={prefix!r}"
        _assert_code_blocks_render_balanced(chunks)

    # Multiple code blocks split cleanly between blocks.
    multi = (
        "First\n"
        "```js\n"
        "one();\n"
        "```\n"
        "Middle paragraph here\n"
        "```py\n"
        "two()\n"
        "three()\n"
        "```\n"
        "End"
    )
    chunks = _split_telegram_markdown(multi, max_len=55)
    assert chunks[0].endswith("Middle paragraph here\n")
    assert chunks[1].startswith("```py\n")
    _assert_code_blocks_render_balanced(chunks)

    # Leading whitespace before a fence does not emit empty chunks.
    leading = "\n```python\n" + ("print('line one')\n" * 6) + "```\nDone"
    chunks = _split_telegram_markdown(leading, max_len=60)
    assert chunks
    assert all(chunk.strip() for chunk in chunks)
    assert chunks[0].startswith("```python\n")
    _assert_code_blocks_render_balanced(chunks)


def test_split_telegram_markdown_splits_long_and_nested_code_blocks() -> None:
    for fence in ("```", "~~~", "````"):
        # Long multiline code block closes and reopens across chunks.
        content = f"{fence}python\n" + ("print('line one')\n" * 6) + f"{fence}\nDone"
        chunks = _split_telegram_markdown(content, max_len=60)
        assert len(chunks) > 1, f"fence={fence!r}"
        assert all(len(chunk) <= 60 for chunk in chunks), f"fence={fence!r}"
        assert chunks[0].startswith(f"{fence}python\n"), f"fence={fence!r}"
        assert chunks[0].endswith(f"\n{fence}"), f"fence={fence!r}"
        assert chunks[1].startswith(f"{fence}python\n"), f"fence={fence!r}"
        _assert_code_blocks_render_balanced(chunks)

        # Long single-line code body splits and reassembles losslessly.
        body = "a" * 4500
        single_line = f"{fence}\n{body}\n{fence}"
        chunks = _split_telegram_markdown(single_line, TELEGRAM_MAX_MESSAGE_LEN)
        assert len(chunks) > 1, f"fence={fence!r}"
        assert all(len(chunk) <= TELEGRAM_MAX_MESSAGE_LEN for chunk in chunks), f"fence={fence!r}"
        assert chunks[0].startswith(f"{fence}\n"), f"fence={fence!r}"
        assert chunks[0].endswith(f"\n{fence}"), f"fence={fence!r}"
        assert chunks[1].startswith(f"{fence}\n"), f"fence={fence!r}"
        reassembled = []
        for chunk in chunks:
            part = chunk.split("\n", 1)[1]
            if part.endswith(f"\n{fence}"):
                part = part[:-(len(fence) + 1)]
            elif part.endswith(fence):
                part = part[:-len(fence)]
            reassembled.append(part)
        assert "".join(reassembled) == body, f"fence={fence!r}"
        _assert_code_blocks_render_balanced(chunks)

    # Nested shorter fence inside a longer fence stays intact across chunks.
    nested = "````markdown\n```python\n" + "# raw example\n" * 40 + "```\n````"
    chunks = _split_telegram_markdown(nested, max_len=80)
    assert len(chunks) > 1
    assert all(len(chunk) <= 80 for chunk in chunks)
    assert all(chunk.startswith("````markdown\n") and chunk.endswith("\n````") for chunk in chunks)
    html = "".join(_markdown_to_telegram_html(chunk) for chunk in chunks)
    assert html.count("# raw example") == 40
    assert html.count("```") == 2
    assert "<b>" not in html


def test_split_telegram_markdown_tiny_limit_and_leading_space_edge_cases() -> None:
    # Tiny limit hard-cuts fence prefix without losing body content.
    body_small = "a" * 100
    chunks = _split_telegram_markdown(f"```\n{body_small}", max_len=8)
    assert chunks
    assert all(len(chunk) <= 8 for chunk in chunks)
    assert "".join(chunks).replace("```", "").replace("\n", "") == body_small

    # Tiny limit with an early newline in the body.
    chunks = _split_telegram_markdown(f"```\na\n{body_small}", max_len=8)
    assert chunks
    assert all(len(chunk) <= 8 for chunk in chunks)
    plain = "".join(chunks).replace("```", "")
    assert "a" in plain
    assert plain.count("a") >= 100

    # Leading space in an oversized fence body preserves all characters.
    body_large = "a" * 4500
    chunks = _split_telegram_markdown(f"```\n {body_large}", TELEGRAM_MAX_MESSAGE_LEN)
    assert chunks
    assert all(len(chunk) <= TELEGRAM_MAX_MESSAGE_LEN for chunk in chunks)
    plain = "".join(chunks).replace("```", "").replace("\n", "")
    assert plain.count("a") == 4500


@pytest.mark.asyncio
async def test_start_configures_http_pools_proxy_and_custom_settings(monkeypatch) -> None:
    # Separate API and polling pools with proxy enabled.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        network = NetworkConfig(proxy="http://127.0.0.1:7890")
        channel = _make_channel(ready=False, use_proxy=True, network=network)
        app = _FakeApp(lambda: setattr(channel, "_running", False))
        builder = _FakeBuilder(app)
        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=lambda: builder),
        )

        await channel.start()

        assert len(_FakeHTTPXRequest.instances) == 2
        api_req, poll_req = _FakeHTTPXRequest.instances
        assert api_req.kwargs["proxy"] == network.proxy
        assert poll_req.kwargs["proxy"] == network.proxy
        assert api_req.kwargs["connection_pool_size"] == 32
        assert poll_req.kwargs["connection_pool_size"] == 4
        assert builder.request_value is api_req
        assert builder.get_updates_request_value.inner is poll_req
        assert callable(app.updater.start_polling_kwargs["error_callback"])

    # Custom connection pool size and pool timeout apply to pools.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        channel = _make_channel(ready=False, connection_pool_size=32, pool_timeout=10.0)
        app = _FakeApp(lambda: setattr(channel, "_running", False))
        builder = _FakeBuilder(app)
        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=lambda: builder),
        )

        await channel.start()

        api_req, poll_req = _FakeHTTPXRequest.instances[:2]
        assert api_req.kwargs["connection_pool_size"] == 32
        assert api_req.kwargs["pool_timeout"] == 10.0
        assert poll_req.kwargs["pool_timeout"] == 10.0

    # _LivenessTrackedRequest stamps on successful round-trip.
    stamps: list[int] = []

    class _Inner:
        read_timeout = 5.0

        async def initialize(self) -> None:
            pass

        async def shutdown(self) -> None:
            pass

        async def do_request(self, *args, **kwargs):
            return 200, b"{}"

    wrapped = _LivenessTrackedRequest(_Inner(), lambda: stamps.append(1))
    assert await wrapped.do_request(url="https://example.org", method="POST") == (200, b"{}")
    assert stamps == [1]


@pytest.mark.asyncio
async def test_start_registers_native_menus_without_blocking_polling(monkeypatch) -> None:
    _FakeHTTPXRequest.clear()
    channel = TelegramChannel(TelegramConfig(token="123:abc"), MessageBus())
    app = _FakeApp(lambda: None)
    monkeypatch.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
    monkeypatch.setattr(
        "nanobot.channels.telegram.runtime.Application.builder", lambda: _FakeBuilder(app)
    )
    release = asyncio.Event()
    set_my_commands = app.bot.set_my_commands

    async def register(commands, *, language_code):
        await release.wait()
        await set_my_commands(commands, language_code=language_code)

    app.bot.set_my_commands = register
    try:
        await asyncio.wait_for(channel._start_app(), timeout=1)
        assert app.updater.start_polling_kwargs is not None
        release.set()
        await asyncio.wait_for(channel._menu_task, timeout=1)
    finally:
        await channel._teardown_app()

    menus = app.bot.menus
    assert set(menus) == {None, "zh", "fr", "ja", "ko", "es", "pt", "vi", "id", "he", "ru"}
    assert menus[None]["start"] == "Start the bot"
    assert menus["zh"]["start"] == "启动机器人 / 啟動機器人"
    assert menus["he"]["start"] == "הפעלת הבוט"
    assert menus["ru"]["start"] == "Запустить бота"
    assert menus["pt"]["dream_log"] == command_text("palette.dream-log.description", "pt-BR")
    assert {"status", "skill", "dream", "dream_log", "dream_restore", "dream_prompt",
            "compact", "cancel_goal"} <= menus[None].keys()
    for menu in menus.values():
        assert menu.keys() == menus[None].keys()
        assert all(1 <= len(description) <= 256 for description in menu.values())


@pytest.mark.asyncio
async def test_configured_language_replaces_and_restores_every_menu() -> None:
    bot = _FakeBot()
    default = _make_channel(ready=False)
    await default._register_command_menus(bot)
    original = bot.menus.copy()

    fixed = _make_channel(ready=False, language="zh-CN")
    await fixed._register_command_menus(bot)
    assert bot.menus[None]["start"] == "启动机器人"
    for slot in original:
        assert bot.menus[slot] == bot.menus[None]

    await default._register_command_menus(bot)
    assert bot.menus == original


@pytest.mark.asyncio
async def test_startup_retry_and_terminal_error_handling(monkeypatch) -> None:
    from telegram.error import InvalidToken, NetworkError

    # Transient NetworkError retries with backoff and shuts down failed bots.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        channel = _make_channel(ready=False)
        apps: list[_FakeApp] = []

        def make_retry_builder():
            app = _FakeApp(lambda: setattr(channel, "_running", False))
            if len(apps) < 2:
                async def _fail() -> None:
                    raise NetworkError("connect failed")

                app.initialize = _fail
            apps.append(app)
            return _FakeBuilder(app)

        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=make_retry_builder),
        )
        mp.setattr("nanobot.channels.telegram.runtime.POLL_WATCH_INTERVAL", 0.0)
        mp.setattr("nanobot.channels.telegram.runtime.RESTART_BACKOFF_INITIAL_SECONDS", 0.0)

        await channel.start()

        assert len(apps) == 3
        assert apps[0].updater.start_polling_kwargs is None
        assert apps[1].updater.start_polling_kwargs is None
        assert apps[2].updater.start_polling_kwargs is not None
        # Pools must be closed via the bot: app.shutdown() skips them here.
        assert apps[0].bot.shutdown_calls == 1
        assert apps[1].bot.shutdown_calls == 1

    # Terminal ValueError (e.g. bad proxy URL scheme) is not retried.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        channel = _make_channel(ready=False)
        apps = []

        def make_terminal_builder():
            app = _FakeApp(lambda: None)

            async def _fail() -> None:
                raise ValueError("Unknown scheme for proxy URL")

            app.initialize = _fail
            apps.append(app)
            return _FakeBuilder(app)

        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=make_terminal_builder),
        )
        mp.setattr("nanobot.channels.telegram.runtime.RESTART_BACKOFF_INITIAL_SECONDS", 0.0)

        with pytest.raises(ValueError, match="proxy URL"):
            await channel.start()

        assert len(apps) == 1
        assert channel._app is None
        assert channel.is_running is False

    # InvalidToken stops without retry and never leaks the bot token in the error.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        channel = _make_channel(ready=False)
        apps = []

        def make_invalid_token_builder():
            app = _FakeApp(lambda: None)

            async def _reject() -> None:
                raise InvalidToken("token rejected by Telegram")

            app.initialize = _reject
            apps.append(app)
            return _FakeBuilder(app)

        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=make_invalid_token_builder),
        )
        mp.setattr("nanobot.channels.telegram.runtime.RESTART_BACKOFF_INITIAL_SECONDS", 0.0)

        with pytest.raises(RuntimeError) as excinfo:
            await channel.start()

        assert len(apps) == 1
        assert channel._app is None
        assert channel.is_running is False
        assert "123:abc" not in str(excinfo.value)


@pytest.mark.asyncio
async def test_polling_watchdog_rebuild_and_shutdown_coordination(monkeypatch) -> None:
    # Stalled polling triggers a full app/pool rebuild.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        channel = _make_channel(ready=False)
        apps: list[_FakeApp] = []

        def on_start_polling() -> None:
            if len(apps) >= 2:
                channel._running = False

        def make_builder():
            app = _FakeApp(on_start_polling)
            apps.append(app)
            return _FakeBuilder(app)

        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=make_builder),
        )
        mp.setattr("nanobot.channels.telegram.runtime.POLL_STALE_SECONDS", -1.0)
        mp.setattr("nanobot.channels.telegram.runtime.POLL_WATCH_INTERVAL", 0.0)

        await channel.start()

        assert len(apps) == 2
        assert apps[0].updater.start_polling_kwargs is not None
        assert apps[1].updater.start_polling_kwargs is not None
        assert len(_FakeHTTPXRequest.instances) == 4

    # Stopping during startup does not leak _app.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        channel = _make_channel(ready=False)
        app = _FakeApp(lambda: setattr(channel, "_running", False))
        builder = _FakeBuilder(app)
        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=lambda: builder),
        )

        await channel.start()

        assert channel._app is None

    # stop() waits for an in-flight watchdog teardown before finishing.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        channel = _make_channel(ready=False)
        teardown_started = asyncio.Event()
        finish_teardown = asyncio.Event()
        app = _FakeApp(lambda: None)

        async def slow_updater_stop() -> None:
            teardown_started.set()
            await finish_teardown.wait()

        app.updater.stop = slow_updater_stop
        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=lambda: _FakeBuilder(app)),
        )
        mp.setattr("nanobot.channels.telegram.runtime.POLL_STALE_SECONDS", -1.0)
        mp.setattr("nanobot.channels.telegram.runtime.POLL_WATCH_INTERVAL", 0.0)

        start_task = asyncio.create_task(channel.start())
        await teardown_started.wait()
        assert channel._app is None

        stop_task = asyncio.create_task(channel.stop())
        await asyncio.sleep(0)
        assert not stop_task.done()

        finish_teardown.set()
        await stop_task
        await start_task

        assert app.bot.shutdown_calls == 1


@pytest.mark.asyncio
async def test_send_readiness_during_app_rebuild_and_initialization(monkeypatch) -> None:
    # With zero wait budget, send/send_delta fail during rebuild and reflect stopped state.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.telegram.runtime.APP_RESTART_SEND_WAIT_SECONDS", 0.0)
        channel = _make_channel(ready=False)
        channel._running = True
        channel._app = None

        msg = OutboundMessage(channel="telegram", chat_id="123", content="hello")
        with pytest.raises(ChannelNotReadyError, match="restarting"):
            await channel.send(msg)
        with pytest.raises(RuntimeError, match="restarting"):
            await channel.send_delta("123", "hello", stream_id="s1")

        channel._running = False
        with pytest.raises(ChannelNotReadyError, match="not running"):
            await channel.send(msg)
        await channel.send_delta("123", "hello", stream_id="s1")

    # send() waits for a rebuild to install and mark the new app ready.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.telegram.runtime.APP_RESTART_SEND_WAIT_SECONDS", 5.0)
        channel = _make_channel(ready=False)
        app = _FakeApp(lambda: None)
        channel._running = True
        channel._app = None

        async def _finish_rebuild() -> None:
            await asyncio.sleep(0)
            channel._app = app
            channel._app_ready.set()

        rebuild = asyncio.create_task(_finish_rebuild())
        await channel.send(OutboundMessage(channel="telegram", chat_id="123", content="hello"))
        await rebuild

        assert [m["text"] for m in app.bot.sent_messages] == ["hello"]

    # send() also waits when _app is assigned but _app_ready is not yet set.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.telegram.runtime.APP_RESTART_SEND_WAIT_SECONDS", 5.0)
        channel = _make_channel(ready=False)
        app = _FakeApp(lambda: None)
        channel._running = True
        channel._app = app

        send_task = asyncio.create_task(
            channel.send(OutboundMessage(channel="telegram", chat_id="123", content="hello"))
        )
        await asyncio.sleep(0)
        assert not send_task.done()

        channel._app_ready.set()
        await send_task

        assert [m["text"] for m in app.bot.sent_messages] == ["hello"]


@pytest.mark.asyncio
async def test_webhook_config_validation_and_startup(monkeypatch) -> None:
    with pytest.raises(ValueError, match="webhook_url is required"):
        TelegramConfig(enabled=True, token="123:abc", mode="webhook")

    with pytest.raises(ValueError, match="public HTTPS URL"):
        TelegramConfig(
            enabled=True,
            token="123:abc",
            mode="webhook",
            webhook_url="http://example.com/telegram",
            webhook_secret_token="secret",
        )

    with pytest.raises(ValueError, match="webhook_secret_token is required"):
        TelegramConfig(
            enabled=True,
            token="123:abc",
            mode="webhook",
            webhook_url="https://example.com/telegram",
        )

    _FakeHTTPXRequest.clear()
    channel = _make_channel(
        ready=False,
        mode="webhook",
        webhook_url="https://example.com/telegram",
        webhook_listen_host="127.0.0.1",
        webhook_listen_port=8081,
        webhook_path="/telegram",
        webhook_secret_token="secret-token",
        webhook_max_connections=1,
    )
    app = _FakeApp(lambda: setattr(channel, "_running", False))
    builder = _FakeBuilder(app)
    monkeypatch.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
    monkeypatch.setattr(
        "nanobot.channels.telegram.runtime.Application",
        SimpleNamespace(builder=lambda: builder),
    )

    await channel.start()

    assert app.updater.start_polling_kwargs is None
    assert app.updater.start_webhook_kwargs == {
        "listen": "127.0.0.1",
        "port": 8081,
        "url_path": "telegram",
        "webhook_url": "https://example.com/telegram",
        "allowed_updates": ["message"],
        "drop_pending_updates": False,
        "secret_token": "secret-token",
        "max_connections": 1,
    }


@pytest.mark.asyncio
async def test_running_message_handler_reorders_same_session_updates() -> None:
    channel = _make_channel(ready=False)
    seen: list[int] = []
    processed = asyncio.Event()

    async def fake_process(update) -> None:
        seen.append(update.message.message_id)
        if len(seen) == 2:
            processed.set()

    channel._process_message_update = fake_process
    channel._running = True

    first = _make_telegram_update(text="first")
    first.update_id = 100
    first.message.message_id = 1
    second = _make_telegram_update(text="second")
    second.update_id = 101
    second.message.message_id = 2

    workers: set[asyncio.Task[None]] = set()
    try:
        await channel._on_message(second, None)
        workers.update(channel._inbound_workers.values())
        await channel._on_message(first, None)
        await asyncio.wait_for(processed.wait(), timeout=5)
        assert seen == [1, 2]
    finally:
        workers.update(channel._inbound_workers.values())
        await channel.stop()
        await asyncio.wait_for(asyncio.gather(*workers, return_exceptions=True), timeout=5)

    assert workers
    assert all(task.done() for task in workers)


@pytest.mark.asyncio
async def test_send_text_retry_and_retry_after_handling(monkeypatch) -> None:
    from telegram.error import RetryAfter, TimedOut

    # _call_with_retry accepts timedelta RetryAfter values when PTB_TIMEDELTA=1.
    with monkeypatch.context() as mp:
        channel = _make_channel(ready=False)
        attempts = 0

        async def retry_once() -> str:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RetryAfter(timedelta(seconds=1.5))
            return "ok"

        sleep = AsyncMock()
        mp.setenv("PTB_TIMEDELTA", "1")
        mp.setattr("nanobot.channels.telegram.runtime.asyncio.sleep", sleep)

        assert await channel._call_with_retry(retry_once) == "ok"
        sleep.assert_awaited_once_with(1.5)

    # _send_text retries transient TimedOut errors and delivers once recovered.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.telegram.runtime._SEND_RETRY_BASE_DELAY", 0.01)
        channel = _make_channel()
        call_count = 0
        original_send = channel._app.bot.send_message

        async def flaky_send(**kwargs):
            nonlocal call_count
            call_count += 1
            if call_count <= 2:
                raise TimedOut()
            return await original_send(**kwargs)

        channel._app.bot.send_message = flaky_send
        await channel._send_text(123, "hello", None, {})

        assert call_count == 3
        assert len(channel._app.bot.sent_messages) == 1

    # Persistent TimedOut propagates after 3 HTML retries without plain-text fallback (#3050).
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.telegram.runtime._SEND_RETRY_BASE_DELAY", 0.01)
        channel = _make_channel()
        call_count = 0

        async def always_timeout(**kwargs):
            nonlocal call_count
            call_count += 1
            raise TimedOut()

        channel._app.bot.send_message = always_timeout
        with pytest.raises(TimedOut):
            await channel._send_text(123, "hello", None, {})

        assert call_count == 3, (
            f"Expected 3 calls (HTML retries only), got {call_count} "
            "(plain-text fallback should not trigger on TimedOut)"
        )
        assert channel._app.bot.sent_messages == []


@pytest.mark.asyncio
async def test_send_text_error_fallback_policy(monkeypatch) -> None:
    from telegram.error import BadRequest, NetworkError

    monkeypatch.setattr("nanobot.channels.telegram.runtime._SEND_RETRY_BASE_DELAY", 0.01)

    # NetworkError propagates immediately without plain-text fallback.
    channel = _make_channel()
    call_count = 0

    async def always_network_error(**kwargs):
        nonlocal call_count
        call_count += 1
        raise NetworkError("Connection reset")

    channel._app.bot.send_message = always_network_error
    with pytest.raises(NetworkError):
        await channel._send_text(123, "hello", None, {})
    assert call_count == 1, f"Expected 1 call (HTML only, no plain fallback), got {call_count}"

    # BadRequest on HTML falls back once to plain text and succeeds.
    channel = _make_channel()
    original_send = channel._app.bot.send_message
    html_call_count = 0

    async def html_fails(**kwargs):
        nonlocal html_call_count
        if kwargs.get("parse_mode") == "HTML":
            html_call_count += 1
            raise BadRequest("Can't parse entities")
        return await original_send(**kwargs)

    channel._app.bot.send_message = html_fails
    await channel._send_text(123, "hello **world**", None, {})
    assert html_call_count == 1, f"Expected 1 HTML attempt, got {html_call_count}"
    assert len(channel._app.bot.sent_messages) == 1
    assert channel._app.bot.sent_messages[0].get("parse_mode") is None

    # BadRequest on both HTML and plain text raises after exactly 2 calls.
    channel = _make_channel()
    call_count = 0

    async def always_bad_request(**kwargs):
        nonlocal call_count
        call_count += 1
        raise BadRequest("Bad request")

    channel._app.bot.send_message = always_bad_request
    with pytest.raises(BadRequest):
        await channel._send_text(123, "hello", None, {})
    assert call_count == 2, f"Expected 2 calls (1 HTML + 1 plain), got {call_count}"


@pytest.mark.asyncio
async def test_send_rich_message_flag_and_error_latching() -> None:
    from telegram.error import BadRequest

    # Default rich_messages=False skips sendRichMessage for both send() and send_delta().
    channel = _make_channel()
    channel._app.bot.do_api_request = AsyncMock()
    await channel.send(OutboundMessage(channel="telegram", chat_id="123", content="**hello**"))
    channel._app.bot.do_api_request.assert_not_called()
    assert len(channel._app.bot.sent_messages) == 1
    assert channel._app.bot.sent_messages[0]["text"]

    channel = _make_channel()
    channel._app.bot.do_api_request = AsyncMock()
    channel._app.bot.edit_message_text = AsyncMock()
    channel._stream_bufs["123"] = _StreamBuf(text="hello", message_id=7, last_edit=0.0)
    await channel.send_delta("123", "", stream_end=True)
    channel._app.bot.do_api_request.assert_not_called()
    channel._app.bot.edit_message_text.assert_awaited_once()
    assert "123" not in channel._stream_bufs

    # Capability error latches _rich_send_disabled=True and falls back to send_message.
    channel = _make_channel(rich_messages=True)
    channel._app.bot.do_api_request = AsyncMock(side_effect=BadRequest("Method not found"))
    await channel.send(OutboundMessage(channel="telegram", chat_id="123", content="**hello**"))
    assert channel._rich_send_disabled is True
    channel._app.bot.do_api_request.assert_awaited_once()
    assert len(channel._app.bot.sent_messages) == 1
    assert channel._app.bot.sent_messages[0]["text"]

    # Non-capability BadRequest falls back without latching _rich_send_disabled.
    channel = _make_channel(rich_messages=True)
    channel._app.bot.do_api_request = AsyncMock(
        side_effect=BadRequest("Bad Request: message to reply not found")
    )
    await channel.send(OutboundMessage(channel="telegram", chat_id="123", content="**hello**"))
    assert channel._rich_send_disabled is False
    channel._app.bot.do_api_request.assert_awaited_once()
    assert len(channel._app.bot.sent_messages) == 1


@pytest.mark.asyncio
async def test_send_delta_rich_draft_lifecycle_and_rate_limit() -> None:
    from telegram.error import TimedOut

    # Full rich stream updates one draft, then persists final via sendRichMessage.
    channel = _make_channel(rich_messages=True, stream_edit_interval=0.1)
    channel._app.bot.do_api_request = AsyncMock(return_value=True)
    metadata = {"is_group": False, "message_thread_id": 42}

    await channel.send_delta("123", "# head", metadata, stream_id="s:0")
    draft_id = channel._stream_bufs["123"].draft_id
    assert draft_id is not None and draft_id != 0
    channel._stream_bufs["123"].last_edit = 0.0
    await channel.send_delta("123", "\n\n**body**", metadata, stream_id="s:0")
    await channel.send_delta("123", "", metadata, stream_id="s:0", stream_end=True)

    calls = channel._app.bot.do_api_request.call_args_list
    assert [call.args[0] for call in calls] == [
        "sendRichMessageDraft",
        "sendRichMessageDraft",
        "sendRichMessage",
    ]
    assert calls[0].kwargs["api_kwargs"] == {
        "chat_id": 123,
        "draft_id": draft_id,
        "message_thread_id": 42,
        "rich_message": {"markdown": "# head"},
    }
    assert calls[1].kwargs["api_kwargs"]["draft_id"] == draft_id
    assert calls[1].kwargs["api_kwargs"]["rich_message"] == {"markdown": "# head\n\n**body**"}
    assert "draft_id" not in calls[2].kwargs["api_kwargs"]
    assert calls[2].kwargs["api_kwargs"]["message_thread_id"] == 42
    assert calls[2].kwargs["api_kwargs"]["rich_message"] == {"markdown": "# head\n\n**body**"}
    assert channel._app.bot.sent_messages == []
    assert "123" not in channel._stream_bufs

    # Persisting an existing rich draft with markdown table does not delete_message.
    channel = _make_channel(rich_messages=True)
    channel._stream_bufs["123"] = _StreamBuf(
        text="# heading\n\n| a | b |\n|---|---|\n| 1 | 2 |",
        draft_id=17,
        last_edit=0.0,
        stream_id="s:0",
    )
    channel._app.bot.do_api_request = AsyncMock(return_value=True)
    channel._app.bot.delete_message = AsyncMock()
    await channel.send_delta("123", "", stream_id="s:0", stream_end=True)

    call = channel._app.bot.do_api_request.call_args
    assert call.args[0] == "sendRichMessage"
    assert "draft_id" not in call.kwargs["api_kwargs"]
    assert call.kwargs["api_kwargs"]["rich_message"]["markdown"].startswith("# heading")
    channel._app.bot.delete_message.assert_not_awaited()
    assert channel._app.bot.sent_messages == []
    assert "123" not in channel._stream_bufs

    # Ambiguous TimedOut on final sendRichMessage is not retried.
    channel = _make_channel(rich_messages=True)
    channel._stream_bufs["123"] = _StreamBuf(
        text="final answer", draft_id=17, last_edit=0.0, stream_id="s:0",
    )
    channel._app.bot.do_api_request = AsyncMock(side_effect=TimedOut("ambiguous timeout"))
    await channel.send_delta("123", "", stream_id="s:0", stream_end=True)

    channel._app.bot.do_api_request.assert_awaited_once()
    assert channel._app.bot.do_api_request.call_args.args[0] == "sendRichMessage"
    assert channel._app.bot.sent_messages == []
    assert "123" not in channel._stream_bufs

    # Draft updates are rate-limited to 40 per 30 seconds.
    channel = _make_channel(rich_messages=True, stream_edit_interval=0.1)
    channel._app.bot.do_api_request = AsyncMock(return_value=True)
    await channel.send_delta("123", "first", {"is_group": False}, stream_id="s:0")
    first_edit = channel._stream_bufs["123"].last_edit
    await channel.send_delta("123", " second", stream_id="s:0")

    assert TELEGRAM_RICH_DRAFT_MIN_INTERVAL == 30 / 40
    channel._app.bot.do_api_request.assert_awaited_once()
    assert channel._stream_bufs["123"].last_edit == first_edit


@pytest.mark.asyncio
async def test_send_delta_rich_fallbacks_and_group_handling() -> None:
    from telegram.error import BadRequest

    # Initial sendRichMessageDraft rejection falls back to legacy preview without latching.
    channel = _make_channel(rich_messages=True)
    channel._app.bot.do_api_request = AsyncMock(side_effect=BadRequest("can't parse rich message"))
    await channel.send_delta("123", "# head", {"is_group": False}, stream_id="s:0")

    channel._app.bot.do_api_request.assert_awaited_once()
    assert channel._app.bot.do_api_request.call_args.args[0] == "sendRichMessageDraft"
    assert channel._rich_send_disabled is False
    assert channel._app.bot.sent_messages[0]["text"] == "head"
    assert channel._stream_bufs["123"].message_id == 1
    assert channel._stream_bufs["123"].draft_id is None

    # Mid-stream draft update rejection also falls back cleanly to legacy preview.
    channel = _make_channel(rich_messages=True, stream_edit_interval=0.1)
    channel._stream_bufs["123"] = _StreamBuf(
        text="# head", draft_id=17, last_edit=0.0, stream_id="s:0",
    )
    channel._app.bot.do_api_request = AsyncMock(side_effect=BadRequest("can't parse rich message"))
    await channel.send_delta("123", "\nbody", stream_id="s:0")

    assert channel._app.bot.do_api_request.call_args.args[0] == "sendRichMessageDraft"
    rich_kwargs = channel._app.bot.do_api_request.call_args.kwargs["api_kwargs"]
    assert rich_kwargs["draft_id"] == 17
    assert rich_kwargs["rich_message"] == {"markdown": "# head\nbody"}
    assert channel._app.bot.sent_messages[0]["text"] == "head\nbody"
    assert channel._stream_bufs["123"].message_id == 1
    assert channel._stream_bufs["123"].draft_id is None

    # Group chats bypass rich drafts and use legacy preview + HTML finalization.
    channel = _make_channel(rich_messages=True)
    channel._app.bot.do_api_request = AsyncMock(return_value=True)
    channel._app.bot.edit_message_text = AsyncMock()
    metadata = {"is_group": True}
    await channel.send_delta("-100123", "**hello**", metadata, stream_id="s:0")
    await channel.send_delta("-100123", "", metadata, stream_id="s:0", stream_end=True)

    channel._app.bot.do_api_request.assert_not_awaited()
    assert channel._app.bot.sent_messages[0]["text"] == "hello"
    channel._app.bot.edit_message_text.assert_awaited_once_with(
        chat_id=-100123,
        message_id=1,
        text="<b>hello</b>",
        parse_mode="HTML",
    )
    assert "-100123" not in channel._stream_bufs


@pytest.mark.asyncio
async def test_rich_stream_overflow_limits_and_reanchoring() -> None:
    # Rich draft does not flush at the legacy 4000-char limit.
    channel = _make_channel(rich_messages=True, stream_edit_interval=0.1)
    channel._stream_bufs["123"] = _StreamBuf(
        text="x" * TELEGRAM_MAX_MESSAGE_LEN,
        draft_id=17,
        last_edit=0.0,
        stream_id="s:0",
    )
    channel._app.bot.do_api_request = AsyncMock(return_value=True)
    await channel.send_delta("123", "y", stream_id="s:0")

    channel._app.bot.do_api_request.assert_awaited_once()
    call = channel._app.bot.do_api_request.call_args
    assert call.args[0] == "sendRichMessageDraft"
    assert call.kwargs["api_kwargs"]["draft_id"] == 17
    assert len(call.kwargs["api_kwargs"]["rich_message"]["markdown"]) == (
        TELEGRAM_MAX_MESSAGE_LEN + 1
    )
    assert channel._app.bot.sent_messages == []
    assert channel._stream_bufs["123"].text.endswith("y")

    # Overflow flushes at TELEGRAM_RICH_MAX_LEN and re-anchors the tail with a new draft_id.
    channel = _make_channel(rich_messages=True)
    text = "x" * TELEGRAM_RICH_MAX_LEN + "\n" + "**tail**"
    channel._stream_bufs["123"] = _StreamBuf(
        text=text, draft_id=17, last_edit=0.0, stream_id="s:0",
    )
    channel._app.bot.do_api_request = AsyncMock(return_value=True)
    await channel._flush_stream_overflow(
        123, channel._stream_bufs["123"], {"message_thread_id": 42},
    )

    calls = channel._app.bot.do_api_request.call_args_list
    assert [call.args[0] for call in calls] == ["sendRichMessage", "sendRichMessageDraft"]
    first = calls[0].kwargs["api_kwargs"]["rich_message"]["markdown"]
    tail = calls[1].kwargs["api_kwargs"]["rich_message"]["markdown"]
    assert len(first) <= TELEGRAM_RICH_MAX_LEN
    assert len(tail) <= TELEGRAM_RICH_MAX_LEN
    assert calls[1].kwargs["api_kwargs"]["message_thread_id"] == 42
    assert channel._stream_bufs["123"].message_id is None
    assert channel._stream_bufs["123"].draft_id not in (None, 0, 17)
    assert channel._stream_bufs["123"].text == tail
    assert channel._app.bot.sent_messages == []

    # Rich overflow limit counts Unicode characters rather than UTF-8 bytes.
    channel = _make_channel(rich_messages=True)
    buf = _StreamBuf(
        text="测" * TELEGRAM_RICH_MAX_LEN + "\n尾", draft_id=17, last_edit=0.0, stream_id="s:0",
    )
    channel._app.bot.do_api_request = AsyncMock(return_value=True)
    await channel._flush_stream_overflow(123, buf, {})

    first = channel._app.bot.do_api_request.call_args_list[0].kwargs["api_kwargs"][
        "rich_message"
    ]["markdown"]
    assert len(first) == TELEGRAM_RICH_MAX_LEN
    assert len(first.encode("utf-8")) > TELEGRAM_RICH_MAX_LEN
    assert buf.text == "尾"


@pytest.mark.asyncio
async def test_rich_stream_partial_failure_recovery(monkeypatch: pytest.MonkeyPatch) -> None:
    from telegram.error import BadRequest, NetworkError

    # Final flush retry retains only unsent chunks across direct rich and fallback paths.
    for rich_error in (None, "can't parse rich message", "method not found"):
        channel = _make_channel(rich_messages=True)
        delivered: list[str] = []
        failed = False

        async def deliver(text):
            nonlocal failed
            if text.startswith("B") and not failed:
                failed = True
                raise NetworkError("second chunk connection failed")
            delivered.append(text)
            return SimpleNamespace(message_id=len(delivered))

        async def api(method, *, api_kwargs, _rich_error=rich_error):
            if method == "sendRichMessage":
                if _rich_error:
                    raise BadRequest(_rich_error)
                return await deliver(api_kwargs["rich_message"]["markdown"])
            return True

        async def send_message(**kwargs):
            return await deliver(kwargs["text"])

        channel._app.bot.do_api_request = AsyncMock(side_effect=api)
        channel._app.bot.send_message = AsyncMock(side_effect=send_message)
        metadata = {"is_group": False}
        await channel.send_delta("123", "A", metadata, stream_id="s:0")
        delta = "A" * (TELEGRAM_RICH_MAX_LEN - 1) + "\n" + "B" * TELEGRAM_RICH_MAX_LEN + "\nC"
        await channel.send_delta("123", delta, metadata, stream_id="s:0")

        with pytest.raises(NetworkError, match="second chunk"):
            await channel.send_delta("123", "", metadata, stream_id="s:0", stream_end=True)
        assert "".join(delivered) == "A" * TELEGRAM_RICH_MAX_LEN, f"rich_error={rich_error!r}"
        assert channel._stream_bufs["123"].text.replace("\n", "") == (
            "B" * TELEGRAM_RICH_MAX_LEN + "C"
        ), f"rich_error={rich_error!r}"

        await channel.send_delta("123", "", metadata, stream_id="s:0", stream_end=True)

        assert "".join(delivered).replace("\n", "") == (
            "A" * TELEGRAM_RICH_MAX_LEN + "B" * TELEGRAM_RICH_MAX_LEN + "C"
        ), f"rich_error={rich_error!r}"
        assert "123" not in channel._stream_bufs, f"rich_error={rich_error!r}"

    # Mid-stream overflow failure does not drop an identical subsequent delta.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.telegram.runtime.TELEGRAM_RICH_MAX_LEN", 4)
        channel = _make_channel(rich_messages=True)
        delivered = []
        failed = False

        async def overflow_api(method, *, api_kwargs):
            nonlocal failed
            if method == "sendRichMessage":
                text = api_kwargs["rich_message"]["markdown"]
                if text == "BBBB" and not failed:
                    failed = True
                    raise NetworkError("second chunk connection failed")
                delivered.append(text)
            return True

        channel._app.bot.do_api_request = AsyncMock(side_effect=overflow_api)
        metadata = {"is_group": False}
        await channel.send_delta("123", "A", metadata, stream_id="s:0")
        channel._stream_bufs["123"].last_edit = 0.0
        repeated_delta = "AAA\nBBBB\nC"

        await channel.send_delta("123", repeated_delta, metadata, stream_id="s:0")
        assert delivered == ["AAAA"]
        assert channel._stream_bufs["123"].text == "BBBB\nC"

        await channel.send_delta("123", repeated_delta, metadata, stream_id="s:0")
        await channel.send_delta("123", "", metadata, stream_id="s:0", stream_end=True)

        assert "".join(delivered).replace("\n", "") == (
            "A" + repeated_delta + repeated_delta
        ).replace("\n", "")
        assert "123" not in channel._stream_bufs


@pytest.mark.asyncio
async def test_on_error_logging_levels_and_formatting(monkeypatch) -> None:
    from telegram.error import NetworkError

    cases = [
        (NetworkError("proxy disconnected"), ("warning", "network issue: proxy disconnected")),
        (NetworkError(""), ("warning", "network issue: NetworkError")),
        (RuntimeError("boom"), ("error", "error: boom")),
    ]
    for error, expected in cases:
        with monkeypatch.context() as mp:
            channel = _make_channel(ready=False)
            recorded: list[tuple[str, str]] = []
            mp.setattr(
                channel.logger,
                "warning",
                lambda message, err: recorded.append(("warning", message.format(err))),
            )
            mp.setattr(
                channel.logger,
                "error",
                lambda message, err: recorded.append(("error", message.format(err))),
            )

            await channel._on_error(object(), SimpleNamespace(error=error))
            assert recorded == [expected], f"error={error!r}"


@pytest.mark.asyncio
async def test_send_delta_stream_lifecycle_and_thread_routing() -> None:
    from telegram.error import BadRequest

    # Initial send keeps the message in the originating thread.
    channel = _make_channel()
    await channel.send_delta("123", "hello", {"message_thread_id": 42}, stream_id="s:0")
    assert channel._app.bot.sent_messages[0]["message_thread_id"] == 42

    # Mid-stream previews strip markdown on both initial send and incremental edit.
    channel = _make_channel()
    channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=42))
    channel._app.bot.edit_message_text = AsyncMock()
    await channel.send_delta("999", "**hello** world")
    sent_text = channel._app.bot.send_message.call_args.kwargs.get("text", "")
    assert "**" not in sent_text
    assert "hello world" in sent_text

    channel._stream_bufs["999"].last_edit = time.monotonic() - 10
    await channel.send_delta("999", "\n### Title\n1. step")
    edited_text = channel._app.bot.edit_message_text.call_args.kwargs.get("text", "")
    assert "###" not in edited_text
    assert "**" not in edited_text
    assert "Title" in edited_text
    assert "1. step" in edited_text

    # Incremental edit treats "Message is not modified" as success.
    channel = _make_channel()
    channel._stream_bufs["123"] = _StreamBuf(
        text="hello", message_id=7, last_edit=0.0, stream_id="s:0",
    )
    channel._app.bot.edit_message_text = AsyncMock(side_effect=BadRequest("Message is not modified"))
    await channel.send_delta("123", "", stream_id="s:0")
    assert channel._stream_bufs["123"].last_edit > 0.0

    # A new stream_id replaces a stale buffer.
    channel = _make_channel()
    channel._stream_bufs["123"] = _StreamBuf(
        text="hello", message_id=7, last_edit=0.0, stream_id="old:0",
    )
    await channel.send_delta("123", "world", stream_id="new:0")
    buf = channel._stream_bufs["123"]
    assert buf.text == "world"
    assert buf.stream_id == "new:0"
    assert buf.message_id == 1

    # merge_next=True at stream_end appends and keeps buffer without finalizing.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock()
    channel._stream_bufs["123"] = _StreamBuf(
        text="first-", message_id=7, last_edit=float("inf"), stream_id="s:0",
    )
    await channel.send_delta("123", "boundary", stream_id="s:0", stream_end=True, merge_next=True)
    assert channel._stream_bufs["123"].text == "first-boundary"
    channel._app.bot.edit_message_text.assert_not_awaited()


@pytest.mark.asyncio
async def test_send_delta_stream_end_error_and_fallback_handling(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from telegram.error import BadRequest, NetworkError, TimedOut

    # Generic edit failure raises and preserves buffer.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock(side_effect=RuntimeError("boom"))
    channel._stream_bufs["123"] = _StreamBuf(text="hello", message_id=7, last_edit=0.0)
    with pytest.raises(RuntimeError, match="boom"):
        await channel.send_delta("123", "", stream_end=True)
    assert "123" in channel._stream_bufs

    # "Message is not modified" counts as success and clears buffer.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock(side_effect=BadRequest("Message is not modified"))
    channel._stream_bufs["123"] = _StreamBuf(
        text="hello", message_id=7, last_edit=0.0, stream_id="s:0",
    )
    await channel.send_delta("123", "", stream_id="s:0", stream_end=True)
    assert "123" not in channel._stream_bufs

    # TimedOut retries HTML 3 times without falling back to plain text.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.telegram.runtime._SEND_RETRY_BASE_DELAY", 0)
        channel = _make_channel()
        channel._app.bot.edit_message_text = AsyncMock(side_effect=TimedOut("network timeout"))
        channel._stream_bufs["123"] = _StreamBuf(text="hello", message_id=7, last_edit=0.0)
        with pytest.raises(TimedOut, match="network timeout"):
            await channel.send_delta("123", "", stream_end=True)
        for call in channel._app.bot.edit_message_text.call_args_list:
            assert call.kwargs.get("parse_mode") == "HTML"
        assert channel._app.bot.edit_message_text.await_count == 3
        assert "123" in channel._stream_bufs

    # NetworkError propagates without plain-text fallback.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock(side_effect=NetworkError("connection reset"))
    channel._stream_bufs["123"] = _StreamBuf(text="hello", message_id=7, last_edit=0.0)
    with pytest.raises(NetworkError, match="connection reset"):
        await channel.send_delta("123", "", stream_end=True)
    for call in channel._app.bot.edit_message_text.call_args_list:
        assert call.kwargs.get("parse_mode") == "HTML"
    assert "123" in channel._stream_bufs

    # BadRequest falls back to plain-text edit and clears buffer.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock(
        side_effect=[BadRequest("Can't parse entities"), None]
    )
    channel._stream_bufs["123"] = _StreamBuf(text="hello <bad>", message_id=7, last_edit=0.0)
    await channel.send_delta("123", "", stream_end=True)
    assert channel._app.bot.edit_message_text.call_count == 2
    second_call_kwargs = channel._app.bot.edit_message_text.call_args_list[1].kwargs
    assert "parse_mode" not in second_call_kwargs or second_call_kwargs.get("parse_mode") is None
    assert "123" not in channel._stream_bufs


@pytest.mark.asyncio
async def test_send_delta_stream_end_splitting_and_code_blocks() -> None:
    # Oversized plain reply splits across edit_message_text + send_message within 4096.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock()
    channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=99))
    channel._stream_bufs["123"] = _StreamBuf(text="x" * (4000 + 500), message_id=7, last_edit=0.0)
    await channel.send_delta("123", "", stream_end=True)

    channel._app.bot.edit_message_text.assert_called_once()
    edit_text = channel._app.bot.edit_message_text.call_args.kwargs.get("text", "")
    assert len(edit_text) <= 4096, f"edit_text length {len(edit_text)} exceeds Telegram's 4096 limit"
    channel._app.bot.send_message.assert_called_once()
    send_text = channel._app.bot.send_message.call_args.kwargs.get("text", "")
    assert len(send_text) <= 4096
    assert "123" not in channel._stream_bufs

    # Heavy markdown that expands past 4096 as HTML is still split safely (#3315).
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock()
    channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=99))
    markdown_text = "**bold** " * 400
    raw_len = len(markdown_text)
    html_len = len(_markdown_to_telegram_html(markdown_text))
    assert html_len > 4096, f"Test precondition failed: HTML should exceed 4096 (was {html_len})"
    channel._stream_bufs["123"] = _StreamBuf(text=markdown_text, message_id=7, last_edit=0.0)
    await channel.send_delta("123", "", stream_end=True)

    channel._app.bot.edit_message_text.assert_called_once()
    edit_text = channel._app.bot.edit_message_text.call_args.kwargs.get("text", "")
    assert len(edit_text) <= 4096, (
        f"HTML text length {len(edit_text)} exceeds Telegram's 4096 limit. "
        f"Raw was {raw_len}, HTML was {html_len}."
    )
    channel._app.bot.send_message.assert_called_once()
    assert "123" not in channel._stream_bufs

    # Long fenced code blocks split cleanly before HTML rendering for all fence styles.
    for fence in ("```", "~~~", "````"):
        channel = _make_channel()
        channel._app.bot.edit_message_text = AsyncMock()
        channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=99))
        raw_text = f"{fence}python\n" + ('print("line")\n' * 450) + f"{fence}\nDone"
        channel._stream_bufs["123"] = _StreamBuf(text=raw_text, message_id=7, last_edit=0.0)
        await channel.send_delta("123", "", stream_end=True)

        html_chunks = [
            channel._app.bot.edit_message_text.call_args.kwargs.get("text", ""),
            *[
                call.kwargs.get("text", "")
                for call in channel._app.bot.send_message.call_args_list
            ],
        ]
        assert len(html_chunks) > 1, f"fence={fence!r}"
        for html in html_chunks:
            assert len(html) <= 4096, f"fence={fence!r}"
            assert html.count("<pre><code>") == html.count("</code></pre>"), f"fence={fence!r}"
            if 'print("line")' in html:
                assert html.startswith("<pre><code>"), f"fence={fence!r}"
        assert "".join(html_chunks).count('print("line")') == 450, f"fence={fence!r}"
        assert "123" not in channel._stream_bufs, f"fence={fence!r}"


@pytest.mark.asyncio
async def test_send_delta_incremental_overflow_and_fallback() -> None:
    from telegram.error import BadRequest

    # Mid-stream overflow splits, edits current message as HTML, and re-anchors buffer.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock()
    channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=99))
    first_chunk = f"**{'x' * 3900}**\n"
    tail = "**tail** " * 50
    channel._stream_bufs["123"] = _StreamBuf(
        text=first_chunk + tail, message_id=7, last_edit=0.0, stream_id="s:0",
    )
    await channel.send_delta("123", "y", stream_id="s:0")

    channel._app.bot.edit_message_text.assert_called_once()
    edit_kwargs = channel._app.bot.edit_message_text.call_args.kwargs
    assert edit_kwargs["text"] == _markdown_to_telegram_html(first_chunk.rstrip())
    assert edit_kwargs["parse_mode"] == "HTML"
    channel._app.bot.send_message.assert_called_once()
    send_kwargs = channel._app.bot.send_message.call_args.kwargs
    assert send_kwargs["parse_mode"] == "HTML"
    buf = channel._stream_bufs["123"]
    assert buf.message_id == 99
    assert buf.text == tail + "y"
    assert send_kwargs["text"] == _markdown_to_telegram_html(buf.text)
    assert buf.last_edit > 0.0

    # Incremental HTML expansion splits within TELEGRAM_HTML_MAX_LEN and keeps raw markdown in buf.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock()
    channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=99))
    oversized = "**bold** " * 501
    assert len(_markdown_to_telegram_html(oversized)) > TELEGRAM_HTML_MAX_LEN
    channel._stream_bufs["123"] = _StreamBuf(
        text=oversized, message_id=7, last_edit=0.0, stream_id="s:0",
    )
    await channel.send_delta("123", "y", stream_id="s:0")

    payloads = [
        channel._app.bot.edit_message_text.call_args.kwargs,
        *[call.kwargs for call in channel._app.bot.send_message.call_args_list],
    ]
    assert len(payloads) > 1
    assert all(payload["parse_mode"] == "HTML" for payload in payloads)
    assert all(len(payload["text"]) <= TELEGRAM_HTML_MAX_LEN for payload in payloads)
    buf = channel._stream_bufs["123"]
    assert payloads[-1]["text"] == _markdown_to_telegram_html(buf.text)
    assert "<b>" not in buf.text

    # Incremental HTML parse failure falls back to plain text on both edit and send.
    channel = _make_channel()
    channel._app.bot.edit_message_text = AsyncMock(
        side_effect=[BadRequest("Can't parse entities"), None]
    )
    channel._app.bot.send_message = AsyncMock(
        side_effect=[BadRequest("Can't parse entities"), SimpleNamespace(message_id=99)]
    )
    channel._stream_bufs["123"] = _StreamBuf(
        text=first_chunk + tail, message_id=7, last_edit=0.0, stream_id="s:0",
    )
    await channel.send_delta("123", "y", stream_id="s:0")

    edit_calls = channel._app.bot.edit_message_text.call_args_list
    assert edit_calls[0].kwargs["parse_mode"] == "HTML"
    assert edit_calls[1].kwargs["text"] == first_chunk.rstrip()
    assert "parse_mode" not in edit_calls[1].kwargs
    send_calls = channel._app.bot.send_message.call_args_list
    assert send_calls[0].kwargs["parse_mode"] == "HTML"
    assert send_calls[1].kwargs["text"] == tail + "y"
    assert "parse_mode" not in send_calls[1].kwargs
    assert channel._stream_bufs["123"].text == tail + "y"


def test_topic_session_key_extension_and_config_defaults() -> None:
    supergroup_msg = SimpleNamespace(
        chat=SimpleNamespace(type="supergroup"), chat_id=-100123, message_thread_id=42,
    )
    assert TelegramChannel._derive_topic_session_key(supergroup_msg) == "telegram:-100123:topic:42"

    dm_msg = SimpleNamespace(
        chat=SimpleNamespace(type="private"), chat_id=999, message_thread_id=7,
    )
    assert TelegramChannel._derive_topic_session_key(dm_msg) == "telegram:999:topic:7"

    for chat_type in ("private", "supergroup", "group"):
        msg = SimpleNamespace(
            chat=SimpleNamespace(type=chat_type), chat_id=123, message_thread_id=None,
        )
        assert TelegramChannel._derive_topic_session_key(msg) is None

    channel = TelegramChannel(TelegramConfig(), MessageBus())
    assert channel._get_extension("file", None, "report.pdf") == ".pdf"
    assert channel._get_extension("file", None, "archive.tar.gz") == ".tar.gz"

    policy = SETUP_SPEC.fields["groupPolicy"]
    assert policy.default == TelegramConfig().group_policy == "mention"
    assert policy.choices == {"mention", "open"}


def test_telegram_language_config_normalizes_and_validates() -> None:
    assert TelegramConfig().language == ""
    assert TelegramConfig(language="zh-Hant").language == "zh-TW"
    assert TelegramConfig(language="pt").language == "pt-BR"
    assert TelegramConfig(language="en-US").language == "en"
    for invalid in ("de", "zh-Hnat"):
        with pytest.raises(ValidationError):
            TelegramConfig(language=invalid)


def test_is_allowed_legacy_sender_formats() -> None:
    channel = TelegramChannel(
        TelegramConfig(allow_from=["12345", "alice", "67890|bob"]), MessageBus()
    )
    assert channel.is_allowed("12345|carol") is True
    assert channel.is_allowed("99999|alice") is True
    assert channel.is_allowed("67890|bob") is True

    strict_channel = TelegramChannel(TelegramConfig(allow_from=["alice"]), MessageBus())
    assert strict_channel.is_allowed("attacker|alice|extra") is False
    assert strict_channel.is_allowed("not-a-number|alice") is False


@pytest.mark.asyncio
async def test_private_topic_title_and_hint_only_turn(monkeypatch) -> None:
    assert TelegramConfig().auto_topic_title is False
    assert TelegramConfig().auto_topic_title_max_chars == 48
    channel = _make_channel(auto_topic_title=True, auto_topic_title_max_chars=9)
    bot = channel._app.bot
    bot.edit_forum_topic = AsyncMock()
    channel._start_typing = Mock()
    channel._add_reaction = AsyncMock()
    chat = {"type": "private", "id": 123}
    user = {"id": 123, "is_bot": False, "first_name": "Alice"}

    def incoming(message_id, **fields):
        return telegram.Update.de_json({
            "update_id": message_id, "message": {
                "chat": chat, "from": user, "message_id": message_id, "message_thread_id": 7,
                "date": 123, **fields,
            },
        }, bot=None)

    created = incoming(7, forum_topic_created={"name": "New", "icon_color": 1, "is_name_implicit": True})
    provider = AsyncMock()
    provider.chat_stream_with_retry.return_value = LLMResponse("Chat setup guide")
    running, finish = asyncio.Event(), asyncio.Event()

    async def poll():
        running.set()
        await finish.wait()

    monkeypatch.setattr(channel, "_run_app", poll)
    task = asyncio.create_task(channel.start())
    await running.wait()
    try:
        await channel._on_topic_update(created, None)
        await channel._process_message_update(incoming(8, text="First request"))
        await channel._process_message_update(incoming(9, text="Second request"))
        msg = await channel.bus.consume_inbound()
        ctx = RuntimeEventContext(msg.channel, msg.chat_id, msg.session_key, msg.metadata)
        event = TurnCompleted(context=ctx, runtime=SimpleNamespace(model="active", provider=provider))
        await channel.bus.publish_event(ProgressEvent(content="run", tool_hint=True), channel=msg.channel,
                                        chat_id=msg.chat_id, metadata=msg.metadata)
        await channel.bus.publish(event)
        await asyncio.gather(*channel._title_tasks.values())
        for _ in range(2):
            outbound = await asyncio.wait_for(channel.bus.consume_outbound(), timeout=1)
            await ChannelManager._send_once(channel, outbound)
        assert [m["text"] for m in bot.sent_messages] == ["<blockquote expandable>run</blockquote>"]
        assert provider.chat_stream_with_retry.await_args.kwargs["messages"][-1]["content"] == "First request"
        bot.edit_forum_topic.assert_awaited_once_with(chat_id=123, message_thread_id=7, name="Chat")
        await channel.bus.publish(event)
        await asyncio.sleep(0)
        provider.chat_stream_with_retry.assert_awaited_once()
    finally:
        finish.set()
        await task


@pytest.mark.asyncio
async def test_auto_topic_title_respects_manual_edits_and_group_topics() -> None:
    channel = _make_channel(auto_topic_title=True)
    channel._start_typing = Mock()
    channel._add_reaction = AsyncMock()
    bot = channel._app.bot
    bot.edit_forum_topic = AsyncMock()
    update = _make_telegram_update(chat_type="private", text="Name this")
    update.message.message_thread_id = 7
    update.message.forum_topic_created = SimpleNamespace(is_name_implicit=False)
    await channel._on_topic_update(update, None)
    assert not channel._pending_topics
    update.message.forum_topic_created.is_name_implicit = True
    update.message.chat.type = "supergroup"
    await channel._on_topic_update(update, None)
    assert not channel._pending_topics
    update.message.chat.type = "private"
    await channel._on_topic_update(update, None)
    update.message.forum_topic_created = None
    await channel._process_message_update(update)
    msg = await channel.bus.consume_inbound()
    ctx = RuntimeEventContext(msg.channel, msg.chat_id, msg.session_key, msg.metadata)
    started = asyncio.Event()

    async def generate(**kwargs):
        started.set()
        await asyncio.Event().wait()

    provider = SimpleNamespace(chat_stream_with_retry=generate)
    await channel._on_turn_completed(TurnCompleted(context=ctx, runtime=SimpleNamespace(model="m", provider=provider)))
    await asyncio.wait_for(started.wait(), timeout=1)
    update.message.forum_topic_edited = SimpleNamespace(name="My own title")
    await channel._on_topic_update(update, None)
    await asyncio.sleep(0)
    bot.edit_forum_topic.assert_not_awaited()
    assert not channel._title_tasks and not channel._pending_topics


@pytest.mark.asyncio
async def test_send_topic_routing_and_structured_tool_events() -> None:
    # Progress messages preserve message_thread_id.
    channel = _make_channel()
    await channel.send(
        OutboundMessage(
            channel="telegram",
            chat_id="123",
            content="hello",
            event=ProgressEvent(content="hello"),
            metadata={"message_thread_id": 42},
        )
    )
    assert channel._app.bot.sent_messages[0]["message_thread_id"] == 42
    assert channel._app.bot.sent_messages[0]["disable_notification"] is True

    # Structured tool start renders truncated expandable blockquote in topic with reply target.
    channel = _make_channel(reply_to_message=True)
    channel.bind_settings(SettingsStore.from_defaults(AgentDefaults(tool_hint_max_length=20)))
    msg = outbound_message_for_event(
        channel="telegram",
        chat_id="123",
        event=ProgressEvent(tool_hint=True, tool_events=[{
            "phase": "start", "call_id": "call-1", "name": "web_search",
            "arguments": {"query": "abcdefghijklmnopqrstuvwxyz"},
        }]),
        metadata={"message_id": 10, "message_thread_id": 42},
    )
    await ChannelManager._send_once(channel, channel.prepare_tool_events(msg))
    assert not channel._app.bot.sent_messages
    await channel.send_delta("123", "", msg.metadata, stream_end=True)

    assert len(channel._app.bot.sent_messages) == 1
    sent = channel._app.bot.sent_messages[0]
    assert sent["chat_id"] == 123
    assert sent["text"] == '<blockquote expandable>search "abcdefghijklmnopqrs…"</blockquote>'
    assert sent["parse_mode"] == "HTML"
    assert sent["message_thread_id"] == 42
    assert sent["reply_parameters"].message_id == 10
    assert msg.content == ""
    assert msg.event.content == ""

    # Replies infer topic thread from the cached (chat_id, message_id) mapping.
    channel = _make_channel(reply_to_message=True)
    channel._message_threads[("123", 10)] = 42
    await channel.send(
        OutboundMessage(
            channel="telegram", chat_id="123", content="hello", metadata={"message_id": "10"},
        )
    )
    assert channel._app.bot.sent_messages[0]["message_thread_id"] == 42
    assert channel._app.bot.sent_messages[0]["reply_parameters"].message_id == 10


@pytest.mark.asyncio
async def test_tool_hints_are_quiet_and_scoped_to_topic_and_turn() -> None:
    channel = _make_channel(reply_to_message=True)
    sent = channel._app.bot.sent_messages

    async def hint(text, topic=1, message=10):
        await channel.send(OutboundMessage(
            channel="telegram", chat_id="123", content=text, event=ProgressEvent(tool_hint=True),
            metadata={"message_thread_id": topic, "message_id": message},
        ))

    await hint("one & two")
    await hint("other", topic=2)
    await ChannelManager._send_once(channel, OutboundMessage(
        channel="telegram", chat_id="123", content="", event=ProgressEvent(), metadata={"message_thread_id": 1},
    ))
    await channel.send_reasoning_delta("123", "not a hint", {"message_thread_id": 1})
    # Each tool-only model iteration ends its stream before the next tool starts.
    await channel.send_delta("123", "", {"message_thread_id": 1}, stream_end=True, resuming=True)
    await hint("<three>")
    await channel.send_delta("123", "", {"message_thread_id": 1}, stream_end=True, resuming=True, merge_next=True)
    assert not sent
    await channel.send_delta("123", "answer", {"message_thread_id": 1})
    assert [m["text"] for m in sent] == [
        "<blockquote expandable>one &amp; two\n&lt;three&gt;</blockquote>", "answer",
    ]
    assert sent[0]["disable_notification"] and not sent[1].get("disable_notification")
    await hint("next", topic=2, message=11)
    await channel.send(OutboundMessage(channel="telegram", chat_id="123", content="done", metadata={"message_thread_id": 2}))
    assert [m["text"] for m in sent[2:]] == [
        "<blockquote expandable>other</blockquote>", "<blockquote expandable>next</blockquote>", "done",
    ]
    assert [m["reply_parameters"].message_id for m in sent[2:4]] == [10, 11]
    assert all(m["message_thread_id"] == 2 for m in sent[2:])
    assert not sent[-1].get("disable_notification")


@pytest.mark.asyncio
async def test_telegram_progress_silent_on_rich_and_plain_fallback_and_hint_overflow() -> None:
    channel = _make_channel(rich_messages=True, coalesce_tool_hints=False)
    bot = channel._app.bot
    bot.do_api_request = AsyncMock()
    msg = OutboundMessage(channel="telegram", chat_id="123", content="working", event=ProgressEvent(content="working"))
    await channel.send(msg)
    assert bot.do_api_request.await_args.kwargs["api_kwargs"]["disable_notification"] is True
    bot.send_message = AsyncMock(side_effect=[telegram.error.BadRequest("parse"), None])
    await channel.send(OutboundMessage(channel="telegram", chat_id="123", content="read", event=ProgressEvent(tool_hint=True)))
    assert bot.send_message.await_count == 2
    assert all(call.kwargs["disable_notification"] for call in bot.send_message.await_args_list)

    channel = _make_channel()
    await channel.send(OutboundMessage(
        channel="telegram", chat_id="123", content="&" * 4096 + "<x>", event=ProgressEvent(tool_hint=True),
    ))
    await channel.send_delta("123", "", stream_end=True)
    assert [m["text"] for m in channel._app.bot.sent_messages] == [
        f"<blockquote expandable>{'&amp;' * 4096}</blockquote>", "<blockquote expandable>&lt;x&gt;</blockquote>",
    ]


@pytest.mark.asyncio
async def test_send_media_remote_local_and_ssrf_blocking(monkeypatch, tmp_path: Path) -> None:
    # Remote photo URLs (plain, query, fragment) pass SSRF validation and send as photos.
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.channels.telegram.runtime.validate_url_target", lambda url: (True, ""))
        for media_url in (
            "https://example.com/cat.jpg",
            "https://example.com/cat.jpg?width=672",
            "https://example.com/cat.jpg#preview",
        ):
            channel = _make_channel()
            await channel.send(
                OutboundMessage(channel="telegram", chat_id="123", content="", media=[media_url])
            )
            assert channel._app.bot.sent_media == [
                {
                    "kind": "photo",
                    "chat_id": 123,
                    "photo": media_url,
                    "reply_parameters": None,
                }
            ], f"media_url={media_url!r}"

    # Local media preserves original filename and raw bytes.
    channel = _make_channel()
    attachment = tmp_path / "report.final.md"
    attachment.write_bytes(b"# Report\n")
    await channel.send(
        OutboundMessage(channel="telegram", chat_id="123", content="", media=[str(attachment)])
    )
    assert channel._app.bot.sent_media == [
        {
            "kind": "document",
            "chat_id": 123,
            "document": b"# Report\n",
            "reply_parameters": None,
            "filename": "report.final.md",
        }
    ]

    # Unsafe remote media URL is blocked and reported cleanly.
    with monkeypatch.context() as mp:
        channel = _make_channel()
        mp.setattr(
            "nanobot.channels.telegram.runtime.validate_url_target",
            lambda url: (
                False,
                "Blocked: example.com resolves to private/internal address 127.0.0.1",
            ),
        )
        await channel.send(
            OutboundMessage(
                channel="telegram",
                chat_id="123",
                content="",
                media=["http://example.com/internal.jpg"],
            )
        )
        assert channel._app.bot.sent_media == []
        assert channel._app.bot.sent_messages == [
            {
                "chat_id": 123,
                "text": "[Failed to send: internal.jpg]",
                "reply_parameters": None,
            }
        ]


@pytest.mark.asyncio
async def test_group_policy_mention_and_open_routing() -> None:
    def make_recording_channel(group_policy: str):
        channel = _make_channel(group_policy=group_policy)
        handled: list[dict] = []

        async def capture_handle(**kwargs) -> None:
            handled.append(kwargs)

        channel._handle_message = capture_handle
        channel._start_typing = lambda _chat_id: None
        return channel, handled

    # Mention policy ignores unmentioned group messages after fetching bot identity.
    channel, handled = make_recording_channel("mention")
    await channel._on_message(_make_telegram_update(text="hello everyone"), None)
    assert handled == []
    assert channel._app.bot.get_me_calls == 1

    # Mention policy accepts text mentions and caches bot identity across messages.
    channel, handled = make_recording_channel("mention")
    mention = SimpleNamespace(type="mention", offset=0, length=13)
    await channel._on_message(
        _make_telegram_update(text="@nanobot_test hi", entities=[mention]), None
    )
    await channel._on_message(
        _make_telegram_update(text="@nanobot_test again", entities=[mention]), None
    )
    assert len(handled) == 2
    assert channel._app.bot.get_me_calls == 1

    # Mention policy accepts caption mentions.
    channel, handled = make_recording_channel("mention")
    await channel._on_message(
        _make_telegram_update(caption="@nanobot_test photo", caption_entities=[mention]), None
    )
    assert len(handled) == 1
    assert handled[0]["content"] == "@nanobot_test photo"

    # Mention policy accepts direct replies to the bot.
    channel, handled = make_recording_channel("mention")
    reply = SimpleNamespace(from_user=SimpleNamespace(id=999))
    await channel._on_message(_make_telegram_update(text="reply", reply_to_message=reply), None)
    assert len(handled) == 1

    # Open policy accepts plain group messages without calling get_me.
    channel, handled = make_recording_channel("open")
    await channel._on_message(_make_telegram_update(text="hello group"), None)
    assert len(handled) == 1
    assert channel._app.bot.get_me_calls == 0


@pytest.mark.asyncio
async def test_on_message_location_formatting() -> None:
    channel = _make_channel(group_policy="open")
    handled: list[dict] = []

    async def capture_handle(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_handle
    channel._start_typing = lambda _chat_id: None

    await channel._on_message(
        _make_telegram_update(location=SimpleNamespace(latitude=48.8566, longitude=2.3522)),
        None,
    )
    assert len(handled) == 1
    assert handled[0]["content"] == "[location: 48.8566, 2.3522]"

    handled.clear()
    await channel._on_message(
        _make_telegram_update(
            text="meet me here",
            location=SimpleNamespace(latitude=51.5074, longitude=-0.1278),
        ),
        None,
    )
    assert len(handled) == 1
    assert "meet me here" in handled[0]["content"]
    assert "[location: 51.5074, -0.1278]" in handled[0]["content"]


@pytest.mark.asyncio
async def test_extract_reply_context_variants() -> None:
    channel = _make_channel(group_policy="open")

    # No reply and reply without text/caption both return None.
    assert await channel._extract_reply_context(SimpleNamespace(reply_to_message=None)) is None
    assert (
        await channel._extract_reply_context(
            SimpleNamespace(reply_to_message=SimpleNamespace(text=None, caption=None))
        )
        is None
    )

    # Reply with text formats @username.
    reply_text = SimpleNamespace(
        text="Hello world",
        caption=None,
        from_user=SimpleNamespace(id=2, username="testuser", first_name="Test"),
    )
    assert (
        await channel._extract_reply_context(SimpleNamespace(reply_to_message=reply_text))
        == "[Reply to @testuser: Hello world]"
    )

    # Reply with caption only falls back to first_name.
    reply_caption = SimpleNamespace(
        text=None,
        caption="Photo caption",
        from_user=SimpleNamespace(id=2, username=None, first_name="Test"),
    )
    assert (
        await channel._extract_reply_context(SimpleNamespace(reply_to_message=reply_caption))
        == "[Reply to Test: Photo caption]"
    )

    # Oversized reply text is truncated with ellipsis.
    long_text = "x" * (TELEGRAM_REPLY_CONTEXT_MAX_LEN + 100)
    reply_long = SimpleNamespace(
        text=long_text,
        caption=None,
        from_user=SimpleNamespace(id=2, username=None, first_name=None),
    )
    result = await channel._extract_reply_context(SimpleNamespace(reply_to_message=reply_long))
    assert result is not None
    assert result.startswith("[Reply to: ")
    assert result.endswith("...]")
    assert len(result) == len("[Reply to: ]") + TELEGRAM_REPLY_CONTEXT_MAX_LEN + len("...")


@pytest.mark.asyncio
async def test_telegram_reply_context_in_topic() -> None:
    channel = _make_channel(react_emoji="")
    channel._start_typing = lambda _chat_id: None
    chat = {"id": 123, "type": "private"}
    reply = {
        "message_id": 2, "date": 1, "chat": chat,
        "from": {"id": 999, "is_bot": True, "first_name": "Bot"},
    }
    weather = {"blocks": [
        {"type": "paragraph", "text": ["Weather in ", {"type": "bold", "text": "Beijing"}]},
        {"type": "list", "items": [
            {"label": "•", "blocks": [{"type": "paragraph", "text": "Sunny, 29°C"}]},
        ]},
    ]}
    weather_reply = {**reply, "rich_message": weather}
    plain_reply = {**reply, "text": "Hello world"}
    quote = {"text": "world", "position": 6, "is_manual": True}
    rich = {"text": "", "position": 0, "rich_texts": [["Hello ", {"type": "bold", "text": "world"}]]}
    external = {
        "origin": {"type": "hidden_user", "date": 1, "sender_user_name": "Alice"},
        "chat": {"id": -100456, "type": "supergroup", "title": "Design"}, "message_id": 7,
    }
    for fields, expected, source_id in [
        ({"reply_to_message": plain_reply}, "[Reply to bot: Hello world]", 2),
        ({"reply_to_message": plain_reply, "quote": quote}, "[Reply to bot: world]", 2),
        ({"reply_to_message": weather_reply}, "[Reply to bot: Weather in Beijing\nSunny, 29°C]", 2),
        ({"quote": quote}, "[Reply to: world]", None),
        ({"quote": rich}, "[Reply to: Hello world]", None),
        ({"quote": {"text": "", "position": 0}}, "[Quoted message]", None),
        ({"external_reply": external}, "[Reply to external message from Design]", 7),
        ({"external_reply": external, "quote": quote},
         "[Reply to external message from Design: world]", 7),
        ({"external_reply": {"origin": external["origin"]}},
         "[Reply to external message from Alice]", None),
    ]:
        message = {
            "message_id": 10, "message_thread_id": 42, "date": 2, "chat": chat,
            "from": {"id": 123, "is_bot": False, "first_name": "Bob"},
            "text": "translate this", **fields,
        }
        update = telegram.Update.de_json({"update_id": 1, "message": message}, None)
        await channel._on_message(update, None)
        assert channel.bus.inbound_size == 1
        inbound = await channel.bus.consume_inbound()
        assert inbound.content == f"{expected}\ntranslate this"
        assert inbound.session_key == "telegram:123:topic:42"
        assert inbound.metadata["reply_to_message_id"] == source_id
        assert inbound.metadata["message_id"] == "10"
        assert inbound.metadata["message_thread_id"] == 42


@pytest.mark.asyncio
async def test_download_message_media_naming_and_paths(monkeypatch, tmp_path: Path) -> None:
    # Falls back to file_id when file_unique_id is absent.
    with monkeypatch.context() as mp:
        media_dir = tmp_path / "case_fid" / "media" / "telegram"
        media_dir.mkdir(parents=True)
        mp.setattr(
            "nanobot.channels.telegram.runtime.get_media_dir",
            lambda channel=None: media_dir if channel else media_dir.parent,
        )
        channel = _make_channel()
        channel._app.bot.get_file = AsyncMock(
            return_value=SimpleNamespace(download_to_drive=AsyncMock(return_value=None))
        )
        msg = SimpleNamespace(
            photo=[SimpleNamespace(file_id="fid123", mime_type="image/jpeg")],
            voice=None,
            audio=None,
            document=None,
            video=None,
            video_note=None,
            animation=None,
        )
        paths, parts = await channel._download_message_media(msg)
        assert len(paths) == 1
        assert len(parts) == 1
        assert "fid123" in paths[0]
        assert "[image:" in parts[0]

    # Prefers file_unique_id for stable filenames when available.
    with monkeypatch.context() as mp:
        media_dir = tmp_path / "case_unique" / "media" / "telegram"
        media_dir.mkdir(parents=True)
        mp.setattr(
            "nanobot.channels.telegram.runtime.get_media_dir",
            lambda channel=None: media_dir if channel else media_dir.parent,
        )
        downloaded: dict[str, str] = {}

        async def _download_to_drive(path: str) -> None:
            downloaded["path"] = path

        channel = _make_channel(ready=False)
        app = _FakeApp(lambda: None)
        app.bot.get_file = AsyncMock(
            return_value=SimpleNamespace(download_to_drive=_download_to_drive)
        )
        channel._app = app
        msg = SimpleNamespace(
            photo=[
                SimpleNamespace(
                    file_id="file-id-that-should-not-be-used",
                    file_unique_id="stable-unique-id",
                    mime_type="image/jpeg",
                    file_name=None,
                )
            ],
            voice=None,
            audio=None,
            document=None,
            video=None,
            video_note=None,
            animation=None,
        )
        paths, parts = await channel._download_message_media(msg)
        assert downloaded["path"].endswith("stable-unique-id.jpg")
        assert paths == [str(media_dir / "stable-unique-id.jpg")]
        assert parts == [f"[image: {media_dir / 'stable-unique-id.jpg'}]"]


@pytest.mark.asyncio
async def test_on_message_reply_to_media_attachments_and_fallback(
    monkeypatch, tmp_path: Path
) -> None:
    def _photo_reply(file_id: str, caption: str | None = None):
        return SimpleNamespace(
            text=None,
            caption=caption,
            photo=[SimpleNamespace(file_id=file_id, mime_type="image/jpeg")],
            document=None,
            voice=None,
            audio=None,
            video=None,
            video_note=None,
            animation=None,
        )

    # Reply to an uncaptioned photo attaches media and injects image placeholder in reply context.
    with monkeypatch.context() as mp:
        media_dir = tmp_path / "case_photo" / "media" / "telegram"
        media_dir.mkdir(parents=True)
        mp.setattr(
            "nanobot.channels.telegram.runtime.get_media_dir",
            lambda channel=None: media_dir if channel else media_dir.parent,
        )
        channel = _make_channel(ready=False, group_policy="open")
        app = _FakeApp(lambda: None)
        app.bot.get_file = AsyncMock(
            return_value=SimpleNamespace(download_to_drive=AsyncMock(return_value=None))
        )
        channel._app = app
        handled: list[dict] = []

        async def capture_handle(**kwargs) -> None:
            handled.append(kwargs)

        channel._handle_message = capture_handle
        channel._start_typing = lambda _chat_id: None

        update = _make_telegram_update(
            text="what is the image?", reply_to_message=_photo_reply("reply_photo_fid")
        )
        await channel._on_message(update, None)
        assert len(handled) == 1
        assert handled[0]["content"].startswith("[Reply to: [image:")
        assert "what is the image?" in handled[0]["content"]
        assert len(handled[0]["media"]) == 1
        assert "reply_photo_fid" in handled[0]["media"][0]

    # Reply to media degrades gracefully when download fails.
    channel = _make_channel(group_policy="open")
    channel._app.bot.get_file = None
    handled = []

    async def capture_fallback(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_fallback
    channel._start_typing = lambda _chat_id: None
    update = _make_telegram_update(text="what is this?", reply_to_message=_photo_reply("x"))
    await channel._on_message(update, None)
    assert len(handled) == 1
    assert "what is this?" in handled[0]["content"]
    assert handled[0]["media"] == []

    # Reply to a captioned photo preserves caption context and attaches the photo.
    with monkeypatch.context() as mp:
        media_dir = tmp_path / "case_caption" / "media" / "telegram"
        media_dir.mkdir(parents=True)
        mp.setattr(
            "nanobot.channels.telegram.runtime.get_media_dir",
            lambda channel=None: media_dir if channel else media_dir.parent,
        )
        channel = _make_channel(ready=False, group_policy="open")
        app = _FakeApp(lambda: None)
        app.bot.get_file = AsyncMock(
            return_value=SimpleNamespace(download_to_drive=AsyncMock(return_value=None))
        )
        channel._app = app
        handled = []

        async def capture_captioned(**kwargs) -> None:
            handled.append(kwargs)

        channel._handle_message = capture_captioned
        channel._start_typing = lambda _chat_id: None
        update = _make_telegram_update(
            text="what breed is this?",
            reply_to_message=_photo_reply("cat_fid", caption="A cute cat"),
        )
        await channel._on_message(update, None)
        assert len(handled) == 1
        assert "[Reply to: A cute cat]" in handled[0]["content"]
        assert "what breed is this?" in handled[0]["content"]
        assert len(handled[0]["media"]) == 1
        assert "cat_fid" in handled[0]["media"][0]


@pytest.mark.asyncio
async def test_forward_command_normalization_and_whitespace_preservation() -> None:
    channel = _make_channel(group_policy="open")
    handled: list[dict] = []

    async def capture_handle(**kwargs) -> None:
        handled.append(kwargs)

    channel._handle_message = capture_handle

    # Forwarded commands ignore reply context and propagate user locale.
    reply = SimpleNamespace(text="some old message", message_id=2, from_user=SimpleNamespace(id=1))
    update = _make_telegram_update(text="/new", reply_to_message=reply)
    update.effective_user.language_code = "zh-Hant"
    await channel._forward_command(update, None)
    assert len(handled) == 1
    assert handled[0]["content"] == "/new"
    assert handled[0]["metadata"]["locale"] == "zh-Hant"

    # Whitespace separators and @mentions inside arguments are preserved.
    arguments = "contact@example.org\nkeep the second line"
    for suffix in ("", "@nanobot_test"):
        for separator in (" ", "\t", "\n", "\r\n", "  \n"):
            handled.clear()
            text = f"/dream_prompt{suffix}{separator}{arguments}"
            await channel._forward_command(_make_telegram_update(text=text), None)
            assert handled[0]["content"] == f"/dream-prompt{separator}{arguments}", (
                f"suffix={suffix!r}, separator={separator!r}"
            )

    # Hyphenated and underscore dream aliases normalize and strip @bot suffix.
    for raw, expected in (
        ("/dream-log@nanobot_test deadbeef", "/dream-log deadbeef"),
        ("/dream_restore@nanobot_test deadbeef", "/dream-restore deadbeef"),
        ("/dream_prompt@nanobot_test init", "/dream-prompt init"),
    ):
        handled.clear()
        await channel._forward_command(_make_telegram_update(text=raw), None)
        assert len(handled) == 1, f"raw={raw!r}"
        assert handled[0]["content"] == expected, f"raw={raw!r}"


def test_telegram_bus_slash_command_regex_coverage() -> None:
    pat = TelegramChannel.TELEGRAM_BUS_SLASH_COMMAND_RE
    accepted = [
        "/goal@nanobot_test\nfirst\nsecond",
        "/dream_prompt first\nsecond",
        "/dream_log",
        "/dream_log abc123",
        "/goal ship the feature",
        "/cancel_goal",
        "/cancel_goal@nanobot_bot",
        "/trigger",
        "/trigger PR review",
        "/pairing list",
        "/model fast",
        "/skill",
        "/skill@nanobot_bot",
        "/new@nanobot_bot",
        "/goal@nanobot_bot refine objective",
        "/trigger@nanobot_bot CI summary",
        "/compact@nanobot_bot",
        "/dream_log deadbeef",
        "/dream_restore deadbeef",
        "/dream_prompt init",
        "/dream_prompt@nanobot_bot init",
        "/compact",
    ]
    for text in accepted:
        assert pat.fullmatch(text), f"Expected match for {text!r}"

    rejected = [
        "/unknown-command",
        "/dream-log deadbeef",
        "/dream-restore deadbeef",
        "/dream-prompt init",
    ]
    for text in rejected:
        assert pat.fullmatch(text) is None, f"Expected no match for {text!r}"


@pytest.mark.asyncio
async def test_on_start_and_on_help_localization() -> None:
    # /start localizes welcome message from regional language code.
    channel = TelegramChannel(TelegramConfig(allow_from=["*"]), MessageBus())
    update = _make_telegram_update(text="/start", chat_type="private")
    update.effective_user.language_code = "fr-CA"
    update.message.reply_text = AsyncMock()
    await channel._on_start(update, None)
    update.message.reply_text.assert_awaited_once_with(
        command_text("native.welcome", "fr", name="Alice")
    )

    # /help localizes copy while keeping all tappable Telegram commands.
    channel = _make_channel(ready=False, group_policy="open")
    expected_commands = (
        "/restart",
        "/status",
        "/skill",
        "/dream",
        "/dream_log",
        "/dream_prompt",
        "/compact",
        "/goal",
        "/cancel_goal",
        "/trigger",
        "/pairing",
        "/model",
        "/dream_restore",
    )
    for language, title in (("zh-Hans", "🐈 nanobot 命令："), ("zh-Hant", "🐈 nanobot 指令：")):
        update = _make_telegram_update(text="/help", chat_type="private")
        update.message.reply_text = AsyncMock()
        update.effective_user.language_code = language
        await channel._on_help(update, None)

        update.message.reply_text.assert_awaited_once()
        help_text = update.message.reply_text.await_args.args[0]
        assert help_text.startswith(title), f"language={language!r}"
        for cmd in expected_commands:
            assert cmd in help_text, f"missing {cmd} for {language!r}"


@pytest.mark.asyncio
async def test_configured_language_overrides_start_help_and_command_replies() -> None:
    bus = MessageBus()
    channel = _make_channel(ready=False, bus=bus, language="zh-CN")
    update = _make_telegram_update(text="/start", chat_type="private")
    update.effective_user.language_code = "fr-CA"
    update.message.reply_text = AsyncMock()
    await channel._on_start(update, None)
    update.message.reply_text.assert_awaited_once_with(
        command_text("native.welcome", "zh-CN", name="Alice")
    )

    update = _make_telegram_update(text="/help", chat_type="private")
    update.effective_user.language_code = "fr-CA"
    update.message.reply_text = AsyncMock()
    await channel._on_help(update, None)
    help_text = update.message.reply_text.await_args.args[0]
    assert help_text.startswith("🐈 nanobot 命令：")

    update = _make_telegram_update(text="/goal", chat_type="private")
    update.effective_user.language_code = "fr-CA"
    await channel._forward_command(update, None)
    inbound = await asyncio.wait_for(bus.consume_inbound(), timeout=1)
    reply = command_reply(inbound, "/goal", line("goal.usage"))
    assert message_text(reply) == "用法：/goal <长期任务描述>"


@pytest.mark.asyncio
async def test_telegram_command_handlers_and_command_text_adaptation(monkeypatch) -> None:
    # Registered handlers map both underscore and hyphenated spellings to canonical core names.
    with monkeypatch.context() as mp:
        _FakeHTTPXRequest.clear()
        bus = MessageBus()
        channel = _make_channel(ready=False, bus=bus)
        app = _FakeApp(lambda: None)
        mp.setattr("nanobot.channels.telegram.runtime.HTTPXRequest", _FakeHTTPXRequest)
        mp.setattr(
            "nanobot.channels.telegram.runtime.Application",
            SimpleNamespace(builder=lambda: _FakeBuilder(app)),
        )
        await channel._start_app()
        try:
            for command in ("dream-log", "dream-restore", "dream-prompt"):
                for underscore in (False, True):
                    spelling = command.replace("-", "_") if underscore else command
                    text = f"/{spelling}@nanobot_test argument"
                    update = telegram.Update.de_json(
                        {
                            "update_id": 1,
                            "message": {
                                "message_id": 1,
                                "date": 1,
                                "chat": {"id": 123, "type": "private"},
                                "from": {"id": 123, "is_bot": False, "first_name": "Tester"},
                                "text": text,
                                "entities": [
                                    {
                                        "type": "bot_command",
                                        "offset": 0,
                                        "length": (
                                            len(text.split()[0])
                                            if underscore
                                            else len(command.split("-")[0]) + 1
                                        ),
                                    }
                                ],
                            },
                        },
                        None,
                    )
                    handler = next(h for h in app.handlers if h.check_update(update))
                    assert handler.callback == channel._forward_command, (
                        f"command={command!r}, underscore={underscore}"
                    )
                    await handler.callback(update, None)
                    message = await asyncio.wait_for(bus.consume_inbound(), timeout=1)
                    assert message.content == f"/{command} argument", (
                        f"command={command!r}, underscore={underscore}"
                    )
        finally:
            await channel._teardown_app()

    # _telegram_command_text rewrites command refs while preserving paths and diff blocks.
    raw = (
        "Use `/dream-log deadbeef` or `/dream-restore deadbeef`.\n"
        "Usage: /dream-prompt [init]\n"
        "Keep /tmp/dream-log and /dream-log.md.\n"
        "```diff\n- /dream-log\n+ /dream-prompt\n```\n"
    )
    assert _telegram_command_text(raw) == (
        "Use /dream_log deadbeef or /dream_restore deadbeef.\n"
        "Usage: /dream_prompt [init]\n"
        "Keep /tmp/dream-log and /dream-log.md.\n"
        "```diff\n- /dream-log\n+ /dream-prompt\n```\n"
    )

    # send() adapts command references only for control replies (render_as="text").
    for control_reply in (False, True):
        channel = _make_channel(rich_messages=False)
        content = "Use `/dream-restore deadbeef`."
        message = OutboundMessage(
            channel="telegram",
            chat_id="123",
            content=content,
            metadata={"render_as": "text"} if control_reply else {},
        )
        await channel.send(message)
        expected = (
            "Use /dream_restore deadbeef."
            if control_reply
            else _markdown_to_telegram_html(content)
        )
        assert channel._app.bot.sent_messages[-1]["text"] == expected, (
            f"control_reply={control_reply}"
        )
        assert message.content == content


@pytest.mark.asyncio
async def test_unauthorized_private_user_pairing_across_entry_points(monkeypatch) -> None:
    monkeypatch.setattr(
        "nanobot.channels.base.generate_code", lambda _ch, _sid, *, on_change=None: "ABCD-EFGH"
    )

    # _forward_command sends pairing code.
    channel = _make_channel(allow_from=["999"], group_policy="open")
    await channel._forward_command(_make_telegram_update(text="/new", chat_type="private"), None)
    assert len(channel._app.bot.sent_messages) == 1
    assert "ABCD-EFGH" in channel._app.bot.sent_messages[0]["text"]

    # _on_start and _on_help send pairing code without invoking reply_text.
    for handler_name, command in (("_on_start", "/start"), ("_on_help", "/help")):
        channel = _make_channel(allow_from=["999"], group_policy="open")
        update = _make_telegram_update(text=command, chat_type="private")
        update.message.reply_text = AsyncMock()
        await getattr(channel, handler_name)(update, None)
        update.message.reply_text.assert_not_awaited()
        assert len(channel._app.bot.sent_messages) == 1
        assert "ABCD-EFGH" in channel._app.bot.sent_messages[0]["text"]

    # _on_message pairs before typing, reaction, or media download side effects.
    channel = _make_channel(allow_from=["999"], group_policy="open")
    started_typing: list[str] = []
    channel._start_typing = lambda chat_id: started_typing.append(chat_id)
    channel._add_reaction = AsyncMock(return_value=None)
    channel._download_message_media = AsyncMock(return_value=([], []))
    await channel._on_message(_make_telegram_update(text="hello", chat_type="private"), None)
    assert started_typing == []
    channel._add_reaction.assert_not_awaited()
    channel._download_message_media.assert_not_awaited()
    assert len(channel._app.bot.sent_messages) == 1
    assert "ABCD-EFGH" in channel._app.bot.sent_messages[0]["text"]


def test_markdown_to_html_formatting_lists_and_links() -> None:
    # Headers become bold and survive HTML escaping.
    assert _markdown_to_telegram_html("# Title") == "<b>Title</b>"
    assert _markdown_to_telegram_html("## Subtitle") == "<b>Subtitle</b>"
    assert _markdown_to_telegram_html("### Deep") == "<b>Deep</b>"
    assert _markdown_to_telegram_html("# A < B & C > D") == "<b>A &lt; B &amp; C &gt; D</b>"

    # Numbered lists are preserved and normalize extra spacing.
    numbered = _markdown_to_telegram_html("1. First\n2. Second\n3. Third")
    assert "1. First" in numbered
    assert "2. Second" in numbered
    assert "3. Third" in numbered
    spaced = _markdown_to_telegram_html("1.   Lots of space\n2.  Two spaces")
    assert "1. Lots of space" in spaced
    assert "2. Two spaces" in spaced

    # Mixed formatting converts headers, bullets, numbered items, and inline bold together.
    mixed = _markdown_to_telegram_html(
        "# Overview\n\n- bullet one\n- bullet two\n\n1. step one\n2. step two\n\n**bold text**"
    )
    assert "<b>Overview</b>" in mixed
    assert "\u2022 bullet one" in mixed
    assert "1. step one" in mixed
    assert "<b>bold text</b>" in mixed

    # Link URLs are never formatted by inline markdown rules, while quotes/amps are escaped
    # and link label text retains inline formatting.
    link_cases = [
        (
            "[init](https://github.com/o/r/blob/main/pkg/__init__.py)",
            '<a href="https://github.com/o/r/blob/main/pkg/__init__.py">init</a>',
        ),
        (
            "see [css](https://example.com/_static_/a.css) ok",
            'see <a href="https://example.com/_static_/a.css">css</a> ok',
        ),
        (
            "[x](https://example.com/a**b**c~~d~~)",
            '<a href="https://example.com/a**b**c~~d~~">x</a>',
        ),
        (
            '[q](https://example.com/?q="x"&y=1)',
            '<a href="https://example.com/?q=&quot;x&quot;&amp;y=1">q</a>',
        ),
        (
            "[**bold** _it_](https://example.com/a_b_c)",
            '<a href="https://example.com/a_b_c"><b>bold</b> <i>it</i></a>',
        ),
    ]
    for markdown, expected in link_cases:
        assert _markdown_to_telegram_html(markdown) == expected, f"markdown={markdown!r}"


@pytest.mark.asyncio
async def test_markdown_to_html_fenced_code_blocks_and_send_escaping() -> None:
    # Tilde fences, nested fences, backtick fences, and single-line inline fences.
    assert _markdown_to_telegram_html(
        "Run:\n~~~python\n# setup\ndef __init__(self): pass\n~~~\nDone"
    ) == "Run:\n<pre><code># setup\ndef __init__(self): pass\n</code></pre>\nDone"

    assert _markdown_to_telegram_html(
        "Example:\n````markdown\n```python\nx = a * b\n```\n**raw**\n````\nAfter **bold**"
    ) == (
        "Example:\n<pre><code>```python\nx = a * b\n```\n**raw**\n</code></pre>\n"
        "After <b>bold</b>"
    )

    assert _markdown_to_telegram_html("```py\n# c\nx = __y__\n```") == (
        "<pre><code># c\nx = __y__\n</code></pre>"
    )
    assert _markdown_to_telegram_html("Use ```ls -la``` now") == (
        "Use <pre><code>ls -la</code></pre> now"
    )

    # Language info strings with special chars (c++) and same-line code blocks without newlines.
    cpp = "```c++\nint main() { return 0; }\n```"
    assert _markdown_to_telegram_html(cpp) == "<pre><code>int main() { return 0; }\n</code></pre>"
    assert _strip_md_block(cpp) == "int main() { return 0; }\n"

    same_line = "Use ```<tag>``` here"
    assert _markdown_to_telegram_html(same_line) == "Use <pre><code>&lt;tag&gt;</code></pre> here"
    assert _strip_md_block(same_line) == "Use <tag> here"

    # End-to-end send() preserves tilde and 4-backtick fenced code with HTML escaping.
    for fence in ("~~~", "````"):
        channel = _make_channel()
        await channel.send(
            OutboundMessage(
                channel="telegram",
                chat_id="123",
                content=f"{fence}python\n# setup\na < b && __raw__\n{fence}",
            )
        )
        assert len(channel._app.bot.sent_messages) == 1, f"fence={fence!r}"
        sent = channel._app.bot.sent_messages[0]
        assert sent["parse_mode"] == "HTML", f"fence={fence!r}"
        assert sent["text"] == "<pre><code># setup\na &lt; b &amp;&amp; __raw__\n</code></pre>", (
            f"fence={fence!r}"
        )


def test_strip_md_block_formatting_and_elements() -> None:
    assert _strip_md_block("**bold** and _italic_ and ~~struck~~") == "bold and italic and struck"
    assert _strip_md_block("## Title\nBody") == "Title\nBody"

    lists = _strip_md_block("- item a\n1. item b\n2. item c")
    assert "\u2022 item a" in lists
    assert "1. item b" in lists
    assert "2. item c" in lists

    assert _strip_md_block("~~~bash\nls\n~~~\nDone") == "ls\n\nDone"
    assert _strip_md_block("[click here](https://example.com)") == "click here"


def test_inline_keyboard_building_and_text_fallback_helpers() -> None:
    from telegram import InlineKeyboardMarkup

    # Feature-flag kill-switch: returns None when disabled or when buttons are empty.
    off = TelegramChannel(
        TelegramConfig(enabled=True, token="123:abc", inline_keyboards=False), MessageBus()
    )
    assert off._build_keyboard([["A", "B"]]) is None

    on = TelegramChannel(
        TelegramConfig(enabled=True, token="123:abc", inline_keyboards=True), MessageBus()
    )
    assert on._build_keyboard([]) is None
    markup = on._build_keyboard([["Yes", "No"], ["Cancel"]])
    assert isinstance(markup, InlineKeyboardMarkup)
    rows = markup.inline_keyboard
    assert [[b.text for b in row] for row in rows] == [["Yes", "No"], ["Cancel"]]
    assert rows[0][0].callback_data == "Yes"

    # _safe_callback_data truncates at UTF-8 boundaries within Telegram's 64-byte cap.
    assert TelegramChannel._safe_callback_data("Yes") == "Yes"

    long_ascii = "a" * 100
    out_ascii = TelegramChannel._safe_callback_data(long_ascii)
    assert len(out_ascii.encode("utf-8")) <= 64
    assert long_ascii.startswith(out_ascii)

    long_cjk = "同意并继续下一步，我已阅读并同意了服务条款以及隐私政策"
    assert len(long_cjk.encode("utf-8")) > 64
    out_cjk = TelegramChannel._safe_callback_data(long_cjk)
    assert len(out_cjk.encode("utf-8")) <= 64
    assert long_cjk.startswith(out_cjk)
    out_cjk.encode("utf-8").decode("utf-8")

    # _build_keyboard preserves full button text while clamping callback_data.
    long_label = "Approve and continue to the next step with the updated terms of service"
    assert len(long_label.encode("utf-8")) > 64
    btn = on._build_keyboard([[long_label]]).inline_keyboard[0][0]
    assert btn.text == long_label
    assert len(btn.callback_data.encode("utf-8")) <= 64
    assert long_label.startswith(btn.callback_data)

    # _buttons_as_text preserves row layout and skips empty rows.
    assert TelegramChannel._buttons_as_text([["Yes", "No"], ["Cancel"]]) == "[Yes] [No]\n[Cancel]"
    assert TelegramChannel._buttons_as_text([["Only"]]) == "[Only]"
    assert TelegramChannel._buttons_as_text([[], ["A"]]) == "[A]"


@pytest.mark.asyncio
async def test_send_buttons_native_keyboard_vs_text_fallback() -> None:
    from telegram import InlineKeyboardMarkup

    # With inline_keyboards=False, button labels are spliced into the message text.
    channel = _make_channel(inline_keyboards=False)
    await channel.send(
        OutboundMessage(
            channel="telegram",
            chat_id="123",
            content="Proceed?",
            buttons=[["Yes", "No"], ["Cancel"]],
        )
    )
    assert len(channel._app.bot.sent_messages) == 1
    sent = channel._app.bot.sent_messages[0]
    assert sent.get("reply_markup") is None
    assert "Proceed?" in sent["text"]
    assert "[Yes] [No]" in sent["text"]
    assert "[Cancel]" in sent["text"]

    # With inline_keyboards=True, buttons render as native InlineKeyboardMarkup.
    channel = _make_channel(inline_keyboards=True)
    await channel.send(
        OutboundMessage(
            channel="telegram", chat_id="123", content="Proceed?", buttons=[["Yes", "No"]]
        )
    )
    sent = channel._app.bot.sent_messages[0]
    assert isinstance(sent.get("reply_markup"), InlineKeyboardMarkup)
    assert "[Yes]" not in sent["text"]


@pytest.mark.asyncio
async def test_callback_query_authorization_and_inaccessible_message() -> None:
    from telegram import Chat, InaccessibleMessage

    # Unauthorized user is ignored before answering, editing markup, or handling message.
    channel = _make_channel(ready=False, allow_from=["999"], inline_keyboards=True)
    channel._handle_message = AsyncMock()
    query = SimpleNamespace(
        id="cb_1",
        data="Yes",
        answer=AsyncMock(),
        message=SimpleNamespace(chat=SimpleNamespace(id=123), edit_reply_markup=AsyncMock()),
    )
    update = SimpleNamespace(
        callback_query=query,
        effective_user=SimpleNamespace(id=12345, username="alice", first_name="Alice"),
    )
    await channel._on_callback_query(update, None)
    query.answer.assert_not_awaited()
    query.message.edit_reply_markup.assert_not_awaited()
    channel._handle_message.assert_not_awaited()

    # InaccessibleMessage still answers callback and routes chat_id to _handle_message.
    channel = _make_channel(ready=False, inline_keyboards=True, language="ja")
    channel._handle_message = AsyncMock()
    channel._start_typing = lambda _chat_id: None
    inaccessible_query = SimpleNamespace(
        id="cb_inaccessible",
        data="/goal",
        answer=AsyncMock(),
        message=InaccessibleMessage(chat=Chat(id=123, type="private"), message_id=456),
    )
    update = SimpleNamespace(
        callback_query=inaccessible_query,
        effective_user=SimpleNamespace(id=12345, username="alice", first_name="Alice"),
    )
    await channel._on_callback_query(update, None)
    inaccessible_query.answer.assert_awaited_once()
    channel._handle_message.assert_awaited_once()
    assert channel._handle_message.await_args.kwargs["chat_id"] == "123"
    assert channel._handle_message.await_args.kwargs["metadata"]["locale"] == "ja"


@pytest.mark.asyncio
async def test_compaction_notice_delivery_and_tracking() -> None:
    from telegram.error import BadRequest

    # Terminal phase edits the started notice in place and clears tracking.
    channel = _make_channel()
    channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=77))
    channel._app.bot.edit_message_text = AsyncMock()
    await channel.send(_compaction_message("started"))
    channel._app.bot.send_message.assert_awaited_once()
    channel._app.bot.edit_message_text.assert_not_awaited()
    assert channel._compaction_notices[("999", "c1")] == 77

    await channel.send(_compaction_message("succeeded"))
    channel._app.bot.send_message.assert_awaited_once()
    channel._app.bot.edit_message_text.assert_awaited_once_with(
        chat_id=999, message_id=77, text="Context compacted.",
    )
    assert ("999", "c1") not in channel._compaction_notices

    # Automatic compaction events (notify=False) are received silently across all phases.
    for phase in ("started", "succeeded", "failed", "cancelled"):
        channel = _make_channel()
        channel._app.bot.send_message = AsyncMock()
        channel._stop_typing = Mock()
        channel._remove_reaction = AsyncMock()
        await channel.send(
            OutboundMessage(
                channel="telegram",
                chat_id="999",
                content="Compressing context…",
                metadata={"message_id": "42"},
                event=ContextCompactionEvent(compaction_id="c1", phase=phase),
            )
        )
        channel._app.bot.send_message.assert_not_awaited()
        channel._stop_typing.assert_not_called()
        channel._remove_reaction.assert_not_awaited()

    # Edit failure falls back to sending a new message and clears tracked notice.
    channel = _make_channel()
    channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=77))
    channel._app.bot.edit_message_text = AsyncMock(
        side_effect=BadRequest("Message to edit not found")
    )
    await channel.send(_compaction_message("started"))
    await channel.send(_compaction_message("failed"))
    assert channel._app.bot.send_message.await_count == 2
    assert channel._compaction_notices == {}

    # Terminal phase without a prior started notice sends a standalone message.
    channel = _make_channel()
    channel._app.bot.send_message = AsyncMock(return_value=SimpleNamespace(message_id=1))
    channel._app.bot.edit_message_text = AsyncMock()
    await channel.send(_compaction_message("cancelled"))
    channel._app.bot.edit_message_text.assert_not_awaited()
    channel._app.bot.send_message.assert_awaited_once()

    # Concurrent compaction notices are tracked independently per compaction_id.
    channel = _make_channel()
    channel._app.bot.send_message = AsyncMock(
        side_effect=[SimpleNamespace(message_id=101), SimpleNamespace(message_id=202)]
    )
    channel._app.bot.edit_message_text = AsyncMock()
    await channel.send(_compaction_message("started", compaction_id="c1"))
    await channel.send(_compaction_message("started", compaction_id="c2"))
    await channel.send(_compaction_message("succeeded", compaction_id="c1"))
    channel._app.bot.edit_message_text.assert_awaited_once_with(
        chat_id=999, message_id=101, text="Context compacted.",
    )
    assert channel._compaction_notices == {("999", "c2"): 202}


def _make_ptb_update(
    *,
    update_id: int,
    message_id: int,
    chat_id: int,
    chat_type: str = "private",
    user_id: int = 92990001,
    is_bot: bool = False,
    username: str | None = "alice_v1",
    first_name: str = "Alice",
    text: str = "hello",
    message_thread_id: int | None = None,
    media_group_id: str | None = None,
    sender_chat: telegram.Chat | None = None,
    business_connection_id: str | None = None,
    via_bot: telegram.User | None = None,
) -> telegram.Update:
    from datetime import datetime, timezone

    user = telegram.User(
        id=user_id,
        first_name=first_name,
        is_bot=is_bot,
        username=username,
    )
    chat = telegram.Chat(id=chat_id, type=chat_type)
    message = telegram.Message(
        message_id=message_id,
        date=datetime.now(timezone.utc),
        chat=chat,
        from_user=user,
        text=text,
        message_thread_id=message_thread_id,
        media_group_id=media_group_id,
        sender_chat=sender_chat,
        business_connection_id=business_connection_id,
        via_bot=via_bot,
    )
    return telegram.Update(update_id=update_id, message=message)


@pytest.mark.asyncio
async def test_verified_direct_actor_provenance_across_dm_topics_and_negative_paths() -> None:
    import nanobot.bus.events as bus_events

    bus = MessageBus()
    channel = _make_channel(
        bus=bus,
        allow_from=["92990001", "92990002"],
        group_policy="open",
        react_emoji="",
    )
    channel._start_typing = lambda _chat_id: None

    # 1. Fail closed when cached _bot_user_id is unavailable; never trigger extra get_me() network calls.
    assert channel._bot_user_id is None
    await channel._on_message(
        _make_ptb_update(
            update_id=1,
            message_id=10,
            chat_id=92990001,
            user_id=92990001,
            text="before bot identity cached",
            message_thread_id=101,
        ),
        None,
    )
    unverified_msg = await asyncio.wait_for(bus.consume_inbound(), timeout=1.0)
    assert getattr(unverified_msg, "direct_actor", None) is None
    assert channel._app.bot.get_me_calls == 0

    # 2. Once startup caches verified numeric bot identity, private 1:1 DMs across distinct DM topics
    #    (and across @username renames) carry identical typed DirectActorProvenance with 0 get_me() calls.
    provenance_cls = getattr(bus_events, "DirectActorProvenance", None)
    assert provenance_cls is not None
    channel._bot_user_id = 999001

    await channel._on_message(
        _make_ptb_update(
            update_id=2,
            message_id=11,
            chat_id=92990001,
            user_id=92990001,
            username="alice_topic_one",
            text="dm topic 101 message",
            message_thread_id=101,
        ),
        None,
    )
    dm_topic_1 = await asyncio.wait_for(bus.consume_inbound(), timeout=1.0)

    await channel._on_message(
        _make_ptb_update(
            update_id=3,
            message_id=12,
            chat_id=92990001,
            user_id=92990001,
            username="alice_renamed_handle",
            text="dm topic 202 message",
            message_thread_id=202,
        ),
        None,
    )
    dm_topic_2 = await asyncio.wait_for(bus.consume_inbound(), timeout=1.0)

    await channel._forward_command(
        _make_ptb_update(
            update_id=4,
            message_id=13,
            chat_id=92990001,
            user_id=92990001,
            username="alice_renamed_handle",
            text="/status",
            message_thread_id=202,
        ),
        None,
    )
    dm_cmd = await asyncio.wait_for(bus.consume_inbound(), timeout=1.0)

    expected = provenance_cls(transport="telegram", account_id="999001", actor_id="92990001")
    assert dm_topic_1.session_key == "telegram:92990001:topic:101"
    assert dm_topic_2.session_key == "telegram:92990001:topic:202"
    assert dm_topic_1.direct_actor == expected
    assert dm_topic_2.direct_actor == expected
    assert dm_cmd.direct_actor == expected
    assert "92990001" not in repr(expected)
    assert "999001" not in repr(expected)
    assert channel._app.bot.get_me_calls == 0

    # Different verified private user on the same bot produces distinct actor provenance.
    await channel._on_message(
        _make_ptb_update(
            update_id=5,
            message_id=14,
            chat_id=92990002,
            user_id=92990002,
            username="bob_user",
            text="other user dm",
        ),
        None,
    )
    other_user_dm = await asyncio.wait_for(bus.consume_inbound(), timeout=1.0)
    assert other_user_dm.direct_actor == provenance_cls(
        transport="telegram", account_id="999001", actor_id="92990002"
    )
    assert other_user_dm.direct_actor != dm_topic_1.direct_actor

    # 3. Negative paths: groups, supergroups, bots, mismatched chat_id, sender_chat,
    #    business connections, inline via_bot, and unallowed pairing notices all emit None.
    negative_updates = [
        _make_ptb_update(
            update_id=10,
            message_id=20,
            chat_id=-1005001,
            chat_type="group",
            user_id=92990001,
            text="same user in group",
        ),
        _make_ptb_update(
            update_id=11,
            message_id=21,
            chat_id=-1005002,
            chat_type="supergroup",
            user_id=92990001,
            message_thread_id=101,
            text="same user in supergroup topic",
        ),
        _make_ptb_update(
            update_id=12,
            message_id=22,
            chat_id=92990001,
            chat_type="private",
            user_id=92990001,
            is_bot=True,
            text="bot sender in private chat",
        ),
        _make_ptb_update(
            update_id=13,
            message_id=23,
            chat_id=92990002,
            chat_type="private",
            user_id=92990001,
            text="mismatched private chat_id vs user.id",
        ),
        _make_ptb_update(
            update_id=14,
            message_id=24,
            chat_id=92990001,
            chat_type="private",
            user_id=92990001,
            sender_chat=telegram.Chat(id=-1007777, type="channel"),
            text="delegated sender_chat",
        ),
        _make_ptb_update(
            update_id=15,
            message_id=25,
            chat_id=92990001,
            chat_type="private",
            user_id=92990001,
            business_connection_id="biz_conn_42",
            text="business delegated message",
        ),
        _make_ptb_update(
            update_id=16,
            message_id=26,
            chat_id=92990001,
            chat_type="private",
            user_id=92990001,
            via_bot=telegram.User(id=888001, first_name="InlineBot", is_bot=True),
            text="inline bot generated message",
        ),
    ]
    for neg_upd in negative_updates:
        await channel._on_message(neg_upd, None)
        neg_msg = await asyncio.wait_for(bus.consume_inbound(), timeout=1.0)
        assert getattr(neg_msg, "direct_actor", None) is None, f"Leaked direct_actor on {neg_upd}"

    # Unallowed private sender triggers pairing reply only and never enters the inbound bus.
    await channel._on_message(
        _make_ptb_update(
            update_id=17,
            message_id=27,
            chat_id=92999999,
            chat_type="private",
            user_id=92999999,
            text="unpaired stranger",
        ),
        None,
    )
    assert bus.inbound.empty()

    assert channel._app.bot.get_me_calls == 0


@pytest.mark.asyncio
async def test_media_group_direct_actor_preserved_only_when_homogeneous() -> None:
    import nanobot.bus.events as bus_events

    bus = MessageBus()
    channel = _make_channel(bus=bus, allow_from=["92990001"], react_emoji="")
    channel._start_typing = lambda _chat_id: None
    channel._bot_user_id = 999001
    provenance_cls = getattr(bus_events, "DirectActorProvenance", None)
    assert provenance_cls is not None

    # Homogeneous private DM album keeps verified provenance.
    await channel._on_message(
        _make_ptb_update(
            update_id=30,
            message_id=40,
            chat_id=92990001,
            user_id=92990001,
            media_group_id="album_clean",
            text="part one",
        ),
        None,
    )
    await channel._on_message(
        _make_ptb_update(
            update_id=31,
            message_id=41,
            chat_id=92990001,
            user_id=92990001,
            media_group_id="album_clean",
            text="part two",
        ),
        None,
    )
    clean_album = await asyncio.wait_for(bus.consume_inbound(), timeout=2.0)
    assert clean_album.direct_actor == provenance_cls(
        transport="telegram", account_id="999001", actor_id="92990001"
    )

    # Mixed-origin album (second item fails direct verification) taints to None.
    await channel._on_message(
        _make_ptb_update(
            update_id=32,
            message_id=42,
            chat_id=92990001,
            user_id=92990001,
            media_group_id="album_mixed",
            text="verified first",
        ),
        None,
    )
    await channel._on_message(
        _make_ptb_update(
            update_id=33,
            message_id=43,
            chat_id=92990001,
            user_id=92990001,
            is_bot=True,
            media_group_id="album_mixed",
            text="synthetic second",
        ),
        None,
    )
    mixed_album = await asyncio.wait_for(bus.consume_inbound(), timeout=2.0)
    assert mixed_album.direct_actor is None
