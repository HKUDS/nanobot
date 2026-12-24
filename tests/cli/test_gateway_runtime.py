import asyncio
import errno
import socket
import time
from contextlib import suppress

import pytest

from nanobot.agent.hook import AgentRunHookContext
from nanobot.agent.tools.mcp import MCPProvider
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.cli.gateway_runtime import (
    _close_gateway_runtime,
    _gateway_readiness_payload,
    _MCPReadinessHook,
)
from nanobot.gateway.home_endpoints import ListenerSpec, reserve_home_endpoints


class _FakeAgent:
    def __init__(self, events: list[str] | None = None) -> None:
        self.close_calls = 0
        self.events = events if events is not None else []
        self.hang_on_close = False
        self.raise_on_close = False
        self.background: asyncio.Task[None] | None = None

    async def aclose(self) -> None:
        self.close_calls += 1
        if self.hang_on_close:
            await asyncio.sleep(3600)
        if self.raise_on_close:
            raise RuntimeError("cleanup exploded")
        if self.background is not None:
            await self.background
        self.events.append("aclose")


class _FakeChannels:
    def __init__(self) -> None:
        self.stopped = 0
        self.events: list[str] = []

    async def stop_all(self) -> None:
        self.stopped += 1
        self.events.append("channels_stopped")


class _FakeMCPProvider:
    def __init__(self, events: list[str] | None = None) -> None:
        self.close_calls = 0
        self.events = events if events is not None else []

    async def aclose(self) -> None:
        self.close_calls += 1
        self.events.append("mcp_closed")


class _TrackingMCPProvider(MCPProvider):
    def __init__(self) -> None:
        super().__init__({}, ToolRegistry())
        self.connect_calls = 0

    async def connect(self) -> None:
        self.connect_calls += 1


async def _cancellable_task(events: list[str]) -> None:
    try:
        await asyncio.sleep(3600)
    except asyncio.CancelledError:
        events.append("cancelled")
        raise


async def _stubborn_task(events: list[str]) -> None:
    try:
        while True:
            await asyncio.sleep(3600)
    except asyncio.CancelledError:
        events.append("swallowed")
        await asyncio.sleep(3600)


async def test_readiness_mcp_hook_and_health_status_publication(tmp_path) -> None:
    from nanobot.gateway import GatewayRuntime, GatewayRuntimePaths, GatewayStartOptions

    channels = type(
        "Channels",
        (),
        {
            "enabled_channels": ["websocket"],
            "get_status": lambda self: {
                "websocket": {
                    "enabled": True,
                    "running": False,
                    "state": "starting",
                }
            },
        },
    )()
    ready, payload = _gateway_readiness_payload(channels)
    assert ready is False
    assert payload == {
        "status": "degraded",
        "process": "alive",
        "ready": False,
        "websocket": "starting",
    }

    provider = _TrackingMCPProvider()
    hook = _MCPReadinessHook(provider)
    await hook.before_run(AgentRunHookContext(messages=[]))
    assert provider.connect_calls == 1

    paths = GatewayRuntimePaths.for_instance(data_dir=tmp_path)
    runtime = GatewayRuntime(paths=paths)
    options = GatewayStartOptions(port=18790, config_path=str(tmp_path / "config.json"))
    with runtime.foreground_instance(options):
        runtime.publish_health_host("127.0.0.1", webui_endpoint=("0.0.0.0", 8765))
        status = runtime.status()
    assert status.running is True
    assert status.port == 18790
    assert status.health_host == "127.0.0.1"
    assert status.webui_host == "0.0.0.0"
    assert status.webui_port == 8765


async def test_close_gateway_runtime_cancels_tasks_drains_work_and_handles_gather_states() -> None:
    events: list[str] = []
    agent = _FakeAgent(events)
    provider = _FakeMCPProvider(events)
    channels = _FakeChannels()
    task = asyncio.create_task(_cancellable_task(events))
    await asyncio.sleep(0)

    await _close_gateway_runtime(agent, provider, channels, [task], None)
    assert events == ["cancelled", "aclose", "mcp_closed"]
    assert channels.stopped == 1
    assert agent.close_calls == 1
    assert task.cancelled()

    agent = _FakeAgent()
    provider = _FakeMCPProvider()
    channels = _FakeChannels()
    done: dict[str, bool] = {"done": False}

    async def background_work() -> None:
        await asyncio.sleep(0.01)
        done["done"] = True

    agent.background = asyncio.create_task(background_work())
    await _close_gateway_runtime(agent, provider, channels, [], None)
    assert done["done"] is True
    assert agent.close_calls == 1

    agent = _FakeAgent()
    provider = _FakeMCPProvider()
    channels = _FakeChannels()
    finished = asyncio.get_running_loop().create_future()
    finished.set_result(None)
    runtime_tasks = asyncio.gather(finished)
    await asyncio.sleep(0)

    await _close_gateway_runtime(agent, provider, channels, [], runtime_tasks)
    assert runtime_tasks.done()
    assert agent.close_calls == 1
    assert provider.close_calls == 1

    agent = _FakeAgent()
    provider = _FakeMCPProvider()
    channels = _FakeChannels()
    runtime_tasks = asyncio.gather(asyncio.sleep(3600))
    runtime_tasks.cancel()

    await _close_gateway_runtime(agent, provider, channels, [], runtime_tasks)
    with suppress(asyncio.CancelledError):
        await runtime_tasks
    assert runtime_tasks.done()
    assert agent.close_calls == 1
    assert provider.close_calls == 1


async def test_close_gateway_runtime_bounds_stubborn_tasks_and_close_failures() -> None:
    agent = _FakeAgent()
    provider = _FakeMCPProvider()
    channels = _FakeChannels()
    events: list[str] = []
    task = asyncio.create_task(_stubborn_task(events))
    await asyncio.sleep(0)
    runtime_tasks = asyncio.gather(task)

    start = time.monotonic()
    await _close_gateway_runtime(
        agent,
        provider,
        channels,
        [task],
        runtime_tasks,
        task_wait_timeout=0.05,
    )
    elapsed = time.monotonic() - start
    for _ in range(10):
        await asyncio.sleep(0)

    assert "swallowed" in events
    assert task.done()
    assert runtime_tasks.done()
    assert agent.close_calls == 1
    assert provider.close_calls == 1
    assert elapsed < 1.0

    agent = _FakeAgent()
    provider = _FakeMCPProvider()
    agent.hang_on_close = True
    channels = _FakeChannels()

    start = time.monotonic()
    await _close_gateway_runtime(
        agent,
        provider,
        channels,
        [],
        None,
        close_timeout=0.05,
    )
    elapsed = time.monotonic() - start

    assert agent.close_calls == 1
    assert provider.close_calls == 1
    assert channels.stopped == 1
    assert elapsed < 1.0

    agent = _FakeAgent()
    provider = _FakeMCPProvider()
    agent.raise_on_close = True
    channels = _FakeChannels()

    await _close_gateway_runtime(agent, provider, channels, [], None)
    assert agent.close_calls == 1
    assert provider.close_calls == 1
    assert channels.stopped == 1


_ENDPOINT_HOST = "127.0.0.1"


@pytest.fixture(params=["health", "webui"])
def port_conflict(request):
    busy_role = request.param
    with socket.create_server((_ENDPOINT_HOST, 0)) as busy:
        with socket.socket() as free:
            free.bind((_ENDPOINT_HOST, 0))
            free_port = free.getsockname()[1]
        other = "webui" if busy_role == "health" else "health"
        yield {busy_role: busy.getsockname()[1], other: free_port}, busy_role


def test_only_conflicting_port_falls_back(port_conflict):
    ports, busy = port_conflict
    specs = {role: ListenerSpec(_ENDPOINT_HOST, port, pinned=role != busy) for role, port in ports.items()}
    with reserve_home_endpoints(**specs) as endpoints:
        chosen = {role: getattr(endpoints, role).getsockname()[1] for role in specs}
        assert [role for role in ports if chosen[role] != ports[role]] == [busy]
        for port in chosen.values():
            with socket.socket() as competitor, pytest.raises(OSError):
                competitor.bind((_ENDPOINT_HOST, port))


def test_pin_conflict_fails_and_releases_other_socket(port_conflict):
    ports, busy = port_conflict
    specs = {role: ListenerSpec(_ENDPOINT_HOST, port, pinned=True) for role, port in ports.items()}
    with pytest.raises(OSError), reserve_home_endpoints(**specs):
        pytest.fail("must not move a pinned port")
    with socket.socket() as competitor:
        competitor.bind((_ENDPOINT_HOST, ports["webui" if busy == "health" else "health"]))


def test_invalid_bind_is_not_treated_as_a_port_conflict():
    with pytest.raises(OSError) as exc, reserve_home_endpoints(
        health=ListenerSpec("192.0.2.17", 12345), webui=None,
    ):
        pytest.fail("must not hide a bad address")
    assert exc.value.errno in (errno.EADDRNOTAVAIL, 10049)
