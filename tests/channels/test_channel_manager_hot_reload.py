from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop, visible_message

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.contracts import (
    ChannelInstanceSpec,
    ChannelManagementSpec,
    ChannelSetupSpec,
)
from nanobot.channels.manager import ChannelManager
from nanobot.channels.plugin import ChannelPlugin
from nanobot.config.live_settings import SettingsStore
from nanobot.config.loader import save_config
from nanobot.config.schema import Config
from nanobot.providers.base import LLMResponse
from nanobot.webui.settings_apply import SettingsApplyState


class _HotChannel(BaseChannel):
    name = "hot"
    display_name = "Hot"

    def __init__(self, config, bus):
        super().__init__(config, bus)
        self.started = asyncio.Event()
        self.stopped = asyncio.Event()

    async def start(self):
        self._running = True
        self.started.set()
        await self.stopped.wait()

    async def stop(self):
        self._running = False
        self.stopped.set()

    async def send(self, msg):  # pragma: no cover - not used by this test
        raise AssertionError("send should not be called")


class _MultiHotChannel(_HotChannel):
    name = "multi"
    display_name = "Multi"

class _AliasHotChannel(_HotChannel):
    """Package descriptor alias that claims another channel's runtime namespace."""

    name = "hot"
    display_name = "Alias"


def _multi_instance_specs(section, *, enabled_only=True):
    instances = section.get("instances", []) if isinstance(section, dict) else []
    return [
        ChannelInstanceSpec(
            instance_id=item["id"],
            config=item,
        )
        for item in instances
        if not enabled_only or item.get("enabled", False)
    ]


def _plugin(channel_cls: type[BaseChannel], *, multi_instance: bool = False) -> ChannelPlugin:
    runtime_attr = f"_runtime_{channel_cls.display_name.lower()}"
    globals()[runtime_attr] = channel_cls
    setup = ChannelSetupSpec(fields={}) if multi_instance else None
    management = (
        ChannelManagementSpec(
            multi_instance=True,
            instance_specs=_multi_instance_specs,
            update_instance_config=lambda section, values, *, instance_id="default": values,
            runtime_name=lambda name, instance_id: (
                name if instance_id == "default" else f"{name}.{instance_id}"
            ),
        )
        if multi_instance
        else ChannelManagementSpec()
    )
    return ChannelPlugin(
        name=channel_cls.name,
        display_name=channel_cls.display_name,
        runtime=f"{__name__}:{runtime_attr}",
        setup=setup,
        management=management,
    )


def _stub_registry(monkeypatch, *plugins: ChannelPlugin) -> None:
    by_name = {plugin.name: plugin for plugin in plugins}
    monkeypatch.setattr(
        "nanobot.channels.registry.discover_plugins",
        lambda enabled_names=None: {
            name: plugin
            for name, plugin in by_name.items()
            if enabled_names is None or name in enabled_names
        },
    )


@pytest.mark.asyncio
async def test_input_policy_groups_only_adjacent_fragments_and_stop_cancels_pending(monkeypatch, tmp_path):
    _stub_registry(monkeypatch, _plugin(_HotChannel))
    config = Config.model_validate({"channels": {
        "busyPolicy": "queue", "debounceMs": 0,
        "hot": {"enabled": True, "allowFrom": ["*"], "debounceMs": 30},
    }})
    bus = MessageBus()
    manager = ChannelManager(config, bus, config_path=tmp_path / "config.json")
    channel = manager.channels["hot"]
    try:
        await channel._handle_message("a", "room", "review")
        await channel._handle_message("a", "room", "these changes")
        assert bus.inbound.empty()
        await channel._handle_message("b", "room", "separate task")
        first = bus.inbound.get_nowait()
        assert first.content == "review\nthese changes"
        assert first.sender_id == "a"
        assert (await asyncio.wait_for(bus.consume_inbound(), 1)).content == "separate task"

        await channel._handle_message("a", "room", "one", metadata={"thread_id": 1})
        await channel._handle_message("a", "room", "two", metadata={"thread_id": 2})
        await channel._handle_message("a", "room", "photo", media=["image.png"])
        assert [bus.inbound.get_nowait().content for _ in range(3)] == ["one", "two", "photo"]

        for key in ("reply_to", "reply_to_message_id"):
            await channel._handle_message("a", "room", "keep", metadata={key: 101})
            await channel._handle_message("a", "room", "delete", metadata={key: 102})
            await channel._handle_message("a", "room", "/status")
            keep, delete, status = (bus.inbound.get_nowait() for _ in range(3))
            assert (keep.content, keep.metadata[key]) == ("keep", 101)
            assert (delete.content, delete.metadata[key]) == ("delete", 102)
            assert status.content == "/status"

        await channel._handle_message("a", "room", "discard")
        await channel._handle_message("a", "room", "/stop")
        assert bus.inbound.get_nowait().content == "/stop"
        await channel._handle_message("a", "room", "next")
        assert (await asyncio.wait_for(bus.consume_inbound(), 1)).content == "next"
        assert bus.inbound.empty()
    finally:
        await manager.stop_all()


@pytest.mark.asyncio
@pytest.mark.parametrize("target", [{"webui_turn_id": "now"}, {"_reply_to_agent": True}])
async def test_directed_reply_reaches_current_turn_before_the_backlog(tmp_path, target):
    bus = MessageBus()
    channel = _HotChannel({"allowFrom": ["*"]}, bus)
    channel.input_policy.busy_policy = "queue"
    started, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def reply(*, messages, **kwargs):
        calls.append(visible_message(messages[-1])["content"])
        started.set()
        await release.wait()
        return LLMResponse(content=calls[-1])

    provider = MagicMock(aclose=AsyncMock(), chat_stream_with_retry=reply)
    provider.get_default_model.return_value = "test-model"
    loop = make_agent_loop(workspace=tmp_path, provider=provider, bus=bus)
    try:
        async with asyncio.timeout(5):
            for text in ("A", "B", "C", "No tests"):
                await channel._handle_message("u", "room", text, metadata=target if text == "No tests" else {})
                await loop._dispatch_inbound(bus.inbound.get_nowait())
                await started.wait()
            release.set()
            await asyncio.gather(*loop._active_tasks["hot:room"])
            assert calls == ["A", "No tests", "B", "C"]
    finally:
        release.set()
        await loop.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("override, expected", [({}, ["a", "b", "c"]), ({"busyPolicy": "steer"}, ["b\n\nc"])])
async def test_channel_busy_policy_preserves_or_steers_running_turn(monkeypatch, tmp_path, override, expected):
    _stub_registry(monkeypatch, _plugin(_HotChannel))
    config = Config.model_validate({"channels": {
        "busyPolicy": "queue", "debounceMs": 500,
        "hot": {"enabled": True, "allowFrom": ["*"], "debounceMs": 0, **override},
    }})
    bus = MessageBus()
    manager = ChannelManager(config, bus, config_path=tmp_path / "config.json")
    channel = manager.channels["hot"]
    started, release = asyncio.Event(), asyncio.Event()

    async def reply(*, messages, **kwargs):
        started.set()
        await release.wait()
        return LLMResponse(content=visible_message(messages[-1])["content"], tool_calls=[])

    provider = MagicMock(aclose=AsyncMock(), chat_stream_with_retry=reply)
    provider.get_default_model.return_value = "test-model"
    loop = make_agent_loop(workspace=tmp_path, provider=provider, bus=bus)
    try:
        async with asyncio.timeout(5):
            for text in ("a", "b", "c"):
                await channel._handle_message("u", "room", text)
                await loop._dispatch_inbound(bus.inbound.get_nowait())
                await started.wait()
            monkeypatch.setattr("nanobot.utils.searchusage.fetch_search_usage", AsyncMock(return_value=None))
            await channel._handle_message("u", "room", "/status")
            await loop._dispatch_inbound(bus.inbound.get_nowait())
            status = bus.outbound.get_nowait().event
            counts = [p["values"]["count"] for p in status.parts if p.get("key") == "status.queued"]
            assert counts == ([] if override else [2])
            release.set()
            await asyncio.gather(*loop._active_tasks["hot:room"])
            replies = [bus.outbound.get_nowait().content for _ in range(bus.outbound.qsize())]
            assert [item for item in replies if item] == expected
    finally:
        await loop.aclose()
        await manager.stop_all()


def test_descriptor_rejects_runtime_class_owned_by_another_name():
    plugin = ChannelPlugin(
        name="alias",
        display_name="Alias",
        runtime=f"{__name__}:_AliasHotChannel",
    )

    with pytest.raises(ImportError, match="runtime declares name 'hot'"):
        plugin.load_channel_class()


@pytest.mark.asyncio
async def test_apply_channel_feature_action_starts_and_stops_channel(monkeypatch, tmp_path):
    disabled = Config.model_validate({
        "channels": {
            "websocket": {"enabled": False},
            "hot": {"enabled": False},
        }
    })
    enabled = Config.model_validate({
        "channels": {
            "websocket": {"enabled": False},
            "hot": {"enabled": True},
        }
    })

    _stub_registry(monkeypatch, _plugin(_HotChannel))
    config_path = tmp_path / "instance" / "custom.json"
    save_config(enabled, config_path)
    manager = ChannelManager(disabled, MessageBus(), config_path=config_path)
    manager._started = True

    enabled_result = await manager.apply_channel_feature_action("enable", "hot")

    assert enabled_result["handled"] is True
    assert enabled_result["requires_restart"] is False
    channel = manager.channels["hot"]
    await asyncio.wait_for(channel.started.wait(), timeout=1)
    assert channel.is_running is True

    save_config(disabled, config_path)
    disabled_result = await manager.apply_channel_feature_action("disable", "hot")

    assert disabled_result["handled"] is True
    assert disabled_result["requires_restart"] is False
    assert "hot" not in manager.channels
    assert channel.is_running is False


@pytest.mark.asyncio
@pytest.mark.parametrize("shared_store", [False, True], ids=["standalone", "gateway"])
async def test_live_hints_on_running_and_replaced_channels(monkeypatch, tmp_path, shared_store):
    _stub_registry(monkeypatch, _plugin(_HotChannel))
    config = Config.model_validate({"channels": {"hot": {"enabled": True}}})
    path = tmp_path / "config.json"
    store = SettingsStore.from_defaults(config.agents.defaults) if shared_store else None
    manager = ChannelManager(config, MessageBus(), config_path=path, settings_store=store)
    channel = manager.channels["hot"]
    serving = asyncio.create_task(manager.start_all())
    hint = OutboundMessage(channel="hot", chat_id="chat", content="", event=ProgressEvent(tool_hint=True, tool_events=[{
        "phase": "start", "name": "web_search", "arguments": {"query": "abcdefghijklmnopqrstuvwxyz"},
    }]))
    try:
        await asyncio.wait_for(channel.started.wait(), timeout=1)
        saved = config.model_copy(deep=True)
        saved.agents.defaults.tool_hint_max_length = 20
        saved.agents.defaults.max_tool_iterations = 3
        save_config(saved, path)
        hint_path = frozenset({"agents.defaults.tool_hint_max_length"})
        paths = hint_path | {"agents.defaults.max_tool_iterations"}
        apply = store.apply_config if store is not None else manager._apply_channel_settings
        assert apply(saved, paths) == (paths if shared_store else hint_path)
        expected = 'search "abcdefghijklmnopqrs…"'
        assert channel.prepare_tool_events(hint).content == expected

        assert (await manager.apply_channel_feature_action("enable", "hot"))["ok"]
        replacement = manager.channels["hot"]
        assert replacement is not channel and replacement.is_running
        assert replacement.prepare_tool_events(hint).content == expected
        if store is not None:
            saved.agents.defaults.tool_hint_max_length = 25
            store.apply_config(saved, hint_path)
            assert replacement.prepare_tool_events(hint).content == 'search "abcdefghijklmnopqrstuvwx…"'
    finally:
        await manager.stop_all()
        await serving


@pytest.mark.asyncio
async def test_resource_reload_failure_preserves_published_scalar():
    config = Config()
    store = SettingsStore.from_defaults(config.agents.defaults)
    requests = []

    def fail_reload(_config, paths):
        requests.append((paths, store.current.tool_hint_max_length))
        raise RuntimeError("could not reload tools")

    state = SettingsApplyState(config, store.apply_config, fail_reload)
    saved = config.model_copy(deep=True)
    saved.agents.defaults.tool_hint_max_length = 55
    saved.tools.web.search.max_results = 2
    await state.file_changed(lambda: saved, AsyncMock())
    assert state.reasons() == ["tools.web.search.max_results"]
    assert requests[0][1] == 55


@pytest.mark.asyncio
async def test_apply_channel_feature_action_keeps_running_channel_when_rebuild_fails(monkeypatch):
    enabled = Config.model_validate({
        "channels": {
            "websocket": {"enabled": False},
            "hot": {"enabled": True},
        }
    })

    _stub_registry(monkeypatch, _plugin(_HotChannel))
    monkeypatch.setattr("nanobot.config.loader.load_config", lambda _path: enabled)

    manager = ChannelManager(enabled, MessageBus())
    old_channel = manager.channels["hot"]
    old_channel._running = True

    def fail_build(*_args, **_kwargs):
        raise RuntimeError("invalid replacement config")

    monkeypatch.setattr(manager, "_build_channel", fail_build)

    result = await manager.apply_channel_feature_action("enable", "hot")

    assert result["requires_restart"] is False
    assert result["ok"] is False
    assert manager.channels["hot"] is old_channel
    assert old_channel.is_running is True
    assert not old_channel.stopped.is_set()


@pytest.mark.asyncio
async def test_apply_channel_feature_action_uses_channel_runtime_name(monkeypatch):
    config = Config.model_validate({
        "channels": {
            "websocket": {"enabled": False},
            "multi": {
                "enabled": True,
                "instances": [
                    {"id": "default", "enabled": True},
                    {"id": "product", "enabled": True},
                ]
            },
        }
    })

    _stub_registry(monkeypatch, _plugin(_MultiHotChannel, multi_instance=True))
    monkeypatch.setattr("nanobot.config.loader.load_config", lambda _path: config)

    manager = ChannelManager(config, MessageBus())
    product = manager.channels["multi.product"]
    product._running = True

    result = await manager.apply_channel_feature_action("disable", "multi", "product")

    assert result["requires_restart"] is False
    assert "multi" in manager.channels
    assert "multi.product" not in manager.channels
    assert product.is_running is False


@pytest.mark.asyncio
async def test_default_multi_channel_action_reconciles_only_default_runtime(monkeypatch):
    initial = Config.model_validate({
        "channels": {
            "websocket": {"enabled": False},
            "multi": {
                "enabled": True,
                "instances": [
                    {"id": "default", "enabled": True},
                    {"id": "product", "enabled": True},
                ],
            },
        }
    })
    disabled = Config.model_validate({
        "channels": {
            "websocket": {"enabled": False},
            "multi": {
                "enabled": True,
                "instances": [
                    {"id": "default", "enabled": False},
                    {"id": "product", "enabled": True},
                ],
            },
        }
    })
    enabled = Config.model_validate({
        "channels": {
            "websocket": {"enabled": False},
            "multi": {
                "enabled": True,
                "instances": [
                    {"id": "default", "enabled": True},
                    {"id": "product", "enabled": True},
                ],
            },
        }
    })

    _stub_registry(monkeypatch, _plugin(_MultiHotChannel, multi_instance=True))
    configs = iter([disabled, enabled])
    monkeypatch.setattr("nanobot.config.loader.load_config", lambda _path: next(configs))

    manager = ChannelManager(initial, MessageBus())
    default = manager.channels["multi"]
    product = manager.channels["multi.product"]

    disabled_result = await manager.apply_channel_feature_action("disable", "multi")

    assert disabled_result["requires_restart"] is False
    assert set(manager.channels) == {"multi.product"}
    assert default.stopped.is_set()
    assert not product.stopped.is_set()

    enabled_result = await manager.apply_channel_feature_action("enable", "multi")

    assert enabled_result["requires_restart"] is False
    assert set(manager.channels) == {"multi", "multi.product"}
    assert manager.channels["multi.product"] is product
