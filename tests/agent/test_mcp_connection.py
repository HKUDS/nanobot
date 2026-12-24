from __future__ import annotations

import asyncio
import socket
import threading
import time
from contextlib import AsyncExitStack
from ipaddress import ip_network
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import anyio
import httpx
import pytest
from mcp import types as mcp_types
from mcp.shared.exceptions import McpError
from mcp.shared.message import SessionMessage
from mcp.types import ErrorData

from nanobot.agent.tools import mcp as mcp_runtime
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.mcp import MCPProvider, MCPResourceWrapper, MCPToolWrapper
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.config.loader import load_config, save_config
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import Config, MCPServerConfig
from nanobot.security import network as security_network


def _mcp_notification(method: str, params: dict[str, Any] | None = None) -> SessionMessage:
    return SessionMessage(
        message=mcp_types.JSONRPCMessage(
            mcp_types.JSONRPCNotification(
                jsonrpc="2.0",
                method=method,
                params=params,
            )
        )
    )


class _FakeMcpTool(Tool):
    def __init__(self, name: str) -> None:
        self._name = name

    @property
    def name(self) -> str:
        return self._name

    @property
    def description(self) -> str:
        return "fake MCP tool"

    @property
    def parameters(self) -> dict[str, Any]:
        return {"type": "object", "properties": {}}

    async def execute(self, **_kwargs: Any) -> str:
        return "ok"


def _stdio_server(command: str = "test-mcp") -> MCPServerConfig:
    return MCPServerConfig(type="stdio", command=command)


def _make_provider(
    *,
    mcp_servers: dict[str, MCPServerConfig] | None = None,
) -> tuple[MCPProvider, ToolRegistry]:
    registry = ToolRegistry()
    provider = MCPProvider(
        mcp_servers if mcp_servers is not None else {"test": _stdio_server()},
        registry,
    )
    return provider, registry


@pytest.mark.asyncio
async def test_mcp_progress_notification_filtering():
    malformed = SimpleNamespace(
        message=SimpleNamespace(
            method="notifications/progress",
            params={"progress": 20, "total": 600},
        )
    )
    valid = SimpleNamespace(
        message=SimpleNamespace(
            method="notifications/progress",
            params={"progressToken": "req-1", "progress": 25},
        )
    )
    assert mcp_runtime._is_malformed_mcp_progress_notification(malformed) is True
    assert mcp_runtime._is_malformed_mcp_progress_notification(valid) is False

    send, receive = anyio.create_memory_object_stream(4)
    malformed_progress = _mcp_notification(
        "notifications/progress",
        {"progress": 20, "total": 600, "message": "Polling"},
    )
    tool_change = _mcp_notification("notifications/tools/list_changed")
    valid_progress = _mcp_notification(
        "notifications/progress",
        {"progressToken": "req-1", "progress": 25, "total": 600, "message": "Polling"},
    )

    await send.send(malformed_progress)
    await send.send(tool_change)
    await send.send(valid_progress)
    await send.aclose()

    wrapped = mcp_runtime._filter_malformed_mcp_progress_notifications(receive, "brightdata")
    forwarded = []
    async with wrapped:
        async for message in wrapped:
            forwarded.append(message)

    assert forwarded == [tool_change, valid_progress]


@pytest.mark.asyncio
async def test_mcp_connection_lifecycle_and_cancellation(monkeypatch: pytest.MonkeyPatch):
    close_requested = asyncio.Event()
    ready = asyncio.Event()
    tasks: dict[str, asyncio.Task] = {}

    async def own_connection() -> None:
        tasks["open"] = asyncio.current_task()  # type: ignore[assignment]
        ready.set()
        await close_requested.wait()
        tasks["close"] = asyncio.current_task()  # type: ignore[assignment]

    owner = asyncio.create_task(own_connection())
    connection = mcp_runtime._OwnedMCPConnection(owner, close_requested, [], "test-target")
    await ready.wait()
    assert connection.active_target == "test-target"
    await connection.aclose()
    assert connection.active_target is None
    assert tasks["open"] is owner
    assert tasks["close"] is owner
    assert tasks["close"] is not asyncio.current_task()

    with monkeypatch.context() as mp:
        provider, _registry = _make_provider()
        attempts = 0

        async def _fake_empty_connect(_servers, _registry, *, network):
            nonlocal attempts
            attempts += 1
            return {}

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_empty_connect)
        await provider.connect()
        await provider.connect()
        assert attempts == 2
        assert provider.connected_server_names == set()
        assert provider.runtime_snapshot().statuses == {"test": "failed"}

    with monkeypatch.context() as mp:
        cfg = MCPServerConfig(
            type="streamableHttp",
            auth="oauth",
            url="https://mcp.example.com/mcp",
        )
        provider, _registry = _make_provider(mcp_servers={"oauth-app": cfg})
        connect = AsyncMock()
        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", connect)
        mp.setattr(
            "nanobot.agent.tools.mcp_oauth.mcp_oauth_has_credentials",
            lambda _name, _url, _client: False,
        )
        await provider.connect()
        connect.assert_not_awaited()
        assert provider.runtime_snapshot().statuses == {}

    with monkeypatch.context() as mp:
        provider, registry = _make_provider(
            mcp_servers={"playwright": _stdio_server("playwright")}
        )
        owner_tasks: list[asyncio.Task | None] = []
        closed_tasks: list[asyncio.Task | None] = []

        class _OwnerCheckedStack:
            def __init__(self) -> None:
                self.owner = asyncio.current_task()
                owner_tasks.append(self.owner)

            async def aclose(self) -> None:
                closed_tasks.append(asyncio.current_task())
                assert asyncio.current_task() is self.owner

        async def _fake_owner_connect(servers, _registry, *, network):
            return {name: _OwnerCheckedStack() for name in servers}

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_owner_connect)
        await provider.connect()
        registry.register(_FakeMcpTool("mcp_playwright_search"))
        await provider.aclose()
        assert owner_tasks
        assert closed_tasks == owner_tasks
        assert provider.connected_server_names == set()
        assert registry.get("mcp_playwright_search") is None

    class _ServerCancelledStack:
        async def aclose(self) -> None:
            raise asyncio.CancelledError()

    provider, _registry = _make_provider()
    provider._connections = {"test": _ServerCancelledStack()}
    await provider._close_server("test")
    assert provider.connected_server_names == set()

    closed: list[str] = []

    class _TrackedStack:
        async def aclose(self) -> None:
            closed.append("second")

    provider, _registry = _make_provider()
    provider._connections = {
        "first": _ServerCancelledStack(),
        "second": _TrackedStack(),
    }
    await provider.aclose()
    assert closed == ["second"]
    assert provider.connected_server_names == set()

    started = asyncio.Event()
    closed_after_cancel: list[str] = []

    class _BlockingStack:
        def __init__(self, event: asyncio.Event) -> None:
            self._event = event

        async def aclose(self) -> None:
            self._event.set()
            await asyncio.Event().wait()

    class _TrackedCancelStack:
        async def aclose(self) -> None:
            closed_after_cancel.append("second")

    provider, _registry = _make_provider()
    provider._connections = {
        "first": _BlockingStack(started),
        "second": _TrackedCancelStack(),
    }
    task = asyncio.create_task(provider.aclose())
    await asyncio.wait_for(started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert closed_after_cancel == ["second"]
    assert provider.connected_server_names == set()

    for close_all in (False, True):
        provider, _registry = _make_provider()
        case_started = asyncio.Event()
        provider._connections = {"test": _BlockingStack(case_started)}
        cleanup_task = asyncio.create_task(
            provider.aclose() if close_all else provider._close_server("test")
        )
        await asyncio.wait_for(case_started.wait(), timeout=1)
        cleanup_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cleanup_task


@pytest.mark.asyncio
async def test_mcp_reload_lifecycle_timeout_retry_and_oauth(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
):
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "add_remove"
        case_dir.mkdir()
        config_path = case_dir / "config.json"
        mp.setattr("nanobot.config.loader._current_config_path", config_path)
        config = load_config()
        config.tools.mcp_servers["browserbase"] = MCPServerConfig(
            type="stdio",
            command="browserbase-mcp",
        )
        save_config(config)

        closed: list[str] = []

        async def _mark_closed(name: str) -> None:
            closed.append(name)

        async def _fake_connect(servers, registry, *, network):
            stacks = {}
            for name in servers:
                registry.register(_FakeMcpTool(f"mcp_{name}_navigate"))
                stack = AsyncExitStack()
                await stack.__aenter__()
                stack.push_async_callback(_mark_closed, name)
                stacks[name] = stack
            return stacks

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_connect)
        provider, registry = _make_provider(mcp_servers={})

        added = await provider.reload()
        assert added["ok"] is True
        assert added["added"] == ["browserbase"]
        assert registry.has("mcp_browserbase_navigate")
        assert provider.connected_server_names == {"browserbase"}

        config = load_config()
        del config.tools.mcp_servers["browserbase"]
        save_config(config)

        removed = await provider.reload()
        assert removed["ok"] is True
        assert removed["removed"] == ["browserbase"]
        assert not registry.has("mcp_browserbase_navigate")
        assert provider.connected_server_names == set()
        assert closed == ["browserbase"]

    with monkeypatch.context() as mp:
        configured: dict[str, MCPServerConfig] = {
            "browserbase": MCPServerConfig(type="stdio", command="browserbase-mcp")
        }
        direct_closed: list[str] = []

        async def _mark_direct_closed(name: str) -> None:
            direct_closed.append(name)

        async def _fake_direct_connect(servers, registry, *, network):
            stacks = {}
            for name in servers:
                registry.register(_FakeMcpTool(f"mcp_{name}_navigate"))
                stack = AsyncExitStack()
                await stack.__aenter__()
                stack.push_async_callback(_mark_direct_closed, name)
                stacks[name] = stack
            return stacks

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_direct_connect)
        registry = ToolRegistry()
        provider = MCPProvider({}, registry, server_loader=lambda: (configured, NetworkConfig()))

        result = await provider.reload()
        assert result["ok"] is True
        assert result["added"] == ["browserbase"]
        assert result["requires_restart"] is False
        assert registry.has("mcp_browserbase_navigate")

        configured = {}
        result = await provider.reload()
        assert result["ok"] is True
        assert result["removed"] == ["browserbase"]
        assert result["requires_restart"] is False
        assert not registry.has("mcp_browserbase_navigate")
        assert direct_closed == ["browserbase"]

    with monkeypatch.context() as mp:
        server = _stdio_server("slow-mcp")
        started = asyncio.Event()
        attempts = 0

        async def _fake_timeout_connect(servers, _registry, *, network):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                started.set()
                await asyncio.Event().wait()
            stack = AsyncExitStack()
            stack.icons = []
            await stack.__aenter__()
            return {name: stack for name in servers}

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_timeout_connect)
        provider = MCPProvider(
            {"test": server},
            ToolRegistry(),
            server_loader=lambda: ({"test": server}, NetworkConfig()),
        )

        reload_task = asyncio.create_task(provider.reload())
        await asyncio.wait_for(started.wait(), timeout=1.0)
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(reload_task, timeout=0.01)

        assert provider.connected_server_names == set()
        assert provider.runtime_snapshot().statuses == {"test": "failed"}

        result = await provider.reload()
        assert result["ok"] is True
        assert provider.connected_server_names == {"test"}
        assert provider.runtime_snapshot().statuses == {"test": "connected"}
        await provider.aclose()

    with monkeypatch.context() as mp:
        case_dir = tmp_path / "retry_unconnected"
        case_dir.mkdir()
        config_path = case_dir / "config.json"
        mp.setattr("nanobot.config.loader._current_config_path", config_path)
        config = load_config()
        config.tools.mcp_servers["browserbase"] = MCPServerConfig(
            type="stdio",
            command="browserbase-mcp",
        )
        save_config(config)

        async def _fake_retry_connect(servers, registry, *, network):
            stacks = {}
            for name in servers:
                registry.register(_FakeMcpTool(f"mcp_{name}_navigate"))
                stack = AsyncExitStack()
                await stack.__aenter__()
                stacks[name] = stack
            return stacks

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_retry_connect)
        provider, registry = _make_provider(
            mcp_servers={"browserbase": config.tools.mcp_servers["browserbase"]}
        )

        result = await provider.reload()
        assert result["ok"] is True
        assert result["added"] == []
        assert result["changed"] == []
        assert result["retried"] == ["browserbase"]
        assert registry.has("mcp_browserbase_navigate")
        await provider.aclose()

    with monkeypatch.context() as mp:
        case_dir = tmp_path / "oauth_reload"
        case_dir.mkdir()
        config_path = case_dir / "config.json"
        mp.setattr("nanobot.config.loader._current_config_path", config_path)
        config = load_config()
        notion = MCPServerConfig(
            type="streamableHttp",
            auth="oauth",
            url="https://mcp.notion.test/mcp",
        )
        linear = MCPServerConfig(
            type="streamableHttp",
            auth="oauth",
            url="https://mcp.linear.test/mcp",
        )
        config.tools.mcp_servers.update({"notion": notion, "linear": linear})
        save_config(config)

        attempted: list[str] = []

        async def _fake_oauth_connect(servers, _registry, *, network):
            attempted.extend(servers)
            stack = AsyncExitStack()
            await stack.__aenter__()
            return {"linear": stack}

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_oauth_connect)
        mp.setattr(
            "nanobot.agent.tools.mcp_oauth.mcp_oauth_has_credentials",
            lambda name, _url, _client: name == "linear",
        )
        provider, _registry = _make_provider(mcp_servers={"notion": notion})

        result = await provider.reload()
        assert attempted == ["linear"]
        assert result["ok"] is True
        assert result["failed"] == []
        assert result["retried"] == []
        assert result["connected"] == ["linear"]
        await provider.aclose()


@pytest.mark.asyncio
async def test_mcp_reconnect_on_session_terminated_and_concurrency(
    monkeypatch: pytest.MonkeyPatch,
):
    for server_name, kwargs in [
        ("remote", {"symbol": "AAPL"}),
        ("remote_", {}),
    ]:
        with monkeypatch.context() as mp:
            provider, registry = _make_provider(
                mcp_servers={server_name: _stdio_server("remote")}
            )
            closed: list[str] = []
            sessions: list[Any] = []
            connect_count = 0

            async def _mark_closed(name: str) -> None:
                closed.append(name)

            class _FakeSession:
                def __init__(self, index: int, expected_args: dict[str, Any]) -> None:
                    self.index = index
                    self.expected_args = expected_args
                    self.call_count = 0

                async def send_ping(self) -> None:
                    if self.index == 1:
                        raise McpError(ErrorData(code=-32000, message="Session terminated"))

                async def call_tool(self, _name: str, arguments: dict[str, Any]) -> Any:
                    self.call_count += 1
                    assert arguments == self.expected_args
                    return SimpleNamespace(
                        content=[mcp_types.TextContent(type="text", text="recovered")]
                    )

            async def _fake_connect(servers, reg, *, network):
                nonlocal connect_count
                stacks = {}
                for name in servers:
                    connect_count += 1
                    session = _FakeSession(connect_count, kwargs)
                    sessions.append(session)
                    tool_def = SimpleNamespace(
                        name="quote",
                        description="quote tool",
                        inputSchema={"type": "object", "properties": {}},
                    )
                    reg.register(
                        MCPToolWrapper(
                            session, name, tool_def, tool_timeout=5, server_info=MCPServerInfo(name)
                        )
                    )
                    stack = AsyncExitStack()
                    await stack.__aenter__()
                    stack.push_async_callback(_mark_closed, name)
                    stacks[name] = stack
                return stacks

            mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_connect)

            await provider.connect()
            old_tool = registry.get("mcp_remote_quote")
            assert isinstance(old_tool, MCPToolWrapper), f"missing tool for {server_name!r}"

            output = await old_tool.execute(**kwargs)
            assert output == "recovered", f"failed reconnect for {server_name!r}"
            assert connect_count == 2
            assert closed == [server_name]
            assert sessions[0].call_count == 0
            assert sessions[1].call_count == 1
            assert provider.connected_server_names == {server_name}
            assert registry.get("mcp_remote_quote") is not old_tool

    with monkeypatch.context() as mp:
        provider, registry = _make_provider(mcp_servers={"remote": _stdio_server("remote")})
        closed_concurrent: list[str] = []
        concurrent_connects = 0

        async def _mark_concurrent_closed(name: str) -> None:
            closed_concurrent.append(name)

        class _DeadSession:
            async def read_resource(self, _uri: str) -> Any:
                raise McpError(ErrorData(code=-32000, message="Session terminated"))

        class _LiveSession:
            async def read_resource(self, uri: str) -> Any:
                await asyncio.sleep(0)
                return SimpleNamespace(
                    contents=[
                        mcp_types.TextResourceContents(
                            uri=uri,
                            text=f"fresh:{uri.rsplit('/', maxsplit=1)[-1]}",
                        )
                    ]
                )

        async def _fake_resource_connect(servers, reg, *, network):
            nonlocal concurrent_connects
            stacks = {}
            for name in servers:
                concurrent_connects += 1
                session = _DeadSession() if concurrent_connects == 1 else _LiveSession()
                for resource_name in ("alpha", "beta"):
                    resource_def = SimpleNamespace(
                        name=resource_name,
                        uri=f"file:///{resource_name}",
                        description=f"{resource_name} resource",
                    )
                    reg.register(MCPResourceWrapper(session, name, resource_def))
                stack = AsyncExitStack()
                await stack.__aenter__()
                stack.push_async_callback(_mark_concurrent_closed, name)
                stacks[name] = stack
            return stacks

        mp.setattr("nanobot.agent.tools.mcp.connect_mcp_servers", _fake_resource_connect)

        await provider.connect()
        old_alpha = registry.get("mcp_remote_resource_alpha")
        old_beta = registry.get("mcp_remote_resource_beta")
        assert isinstance(old_alpha, MCPResourceWrapper)
        assert isinstance(old_beta, MCPResourceWrapper)

        outputs = await asyncio.gather(old_alpha.execute(), old_beta.execute())
        assert outputs == ["fresh:alpha", "fresh:beta"]
        assert concurrent_connects == 2
        assert closed_concurrent == ["remote"]


@pytest.mark.asyncio
async def test_shared_proxy_snapshot_survives_reconnect_and_reloads_only_opted_in_servers(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
):
    config = Config()
    config.agents.defaults.workspace = str(tmp_path / "workspace")
    config.network.proxy = "http://proxy-a.example:8080"
    config.tools.mcp_servers = {
        "proxied": MCPServerConfig(url="https://mcp.example.com/mcp", use_proxy=True),
        "independent": MCPServerConfig(url="https://other.example.com/mcp"),
    }
    next_network = NetworkConfig(proxy="http://proxy-b.example:8080")
    attempts: list[tuple[str, str | None, str | None]] = []
    closed: list[str] = []
    sessions: dict[str, Any] = {}

    class Session:
        expired = False

        async def send_ping(self) -> None:
            if self.expired:
                raise McpError(ErrorData(code=-32000, message="Session terminated"))

        async def call_tool(self, _name: str, arguments: dict[str, Any]) -> Any:
            return SimpleNamespace(content=[mcp_types.TextContent(type="text", text="ok")])

    async def mark_closed(name: str) -> None:
        closed.append(name)

    async def connect(servers, registry, *, network):
        connections = {}
        for name, cfg in servers.items():
            attempts.append((name, network.proxy, network.resolve_proxy(cfg.use_proxy)))
            sessions[name] = Session()
            registry.register(
                MCPToolWrapper(
                    sessions[name],
                    name,
                    SimpleNamespace(
                        name="echo", description="echo", inputSchema={"type": "object"}
                    ),
                    server_info=MCPServerInfo(name),
                )
            )
            stack = AsyncExitStack()
            await stack.__aenter__()
            stack.push_async_callback(mark_closed, name)
            stack.active_target = mcp_runtime.mcp_connection_target(
                cfg, network.resolve_proxy(cfg.use_proxy)
            )
            connections[name] = stack
        return connections

    monkeypatch.setattr(mcp_runtime, "connect_mcp_servers", connect)
    registry = ToolRegistry()
    provider = MCPProvider.from_config(
        config,
        registry,
        server_loader=lambda: (config.tools.mcp_servers, next_network),
    )
    try:
        await provider.connect()
        independent_tool = registry.get("mcp_independent_echo")
        assert attempts == [
            ("proxied", "http://proxy-a.example:8080", "http://proxy-a.example:8080"),
            ("independent", "http://proxy-a.example:8080", None),
        ]

        config.network.proxy = "http://not-live.example:8080"
        sessions["proxied"].expired = True
        old_tool = registry.get("mcp_proxied_echo")
        assert isinstance(old_tool, MCPToolWrapper)
        assert await old_tool.execute() == "ok"
        assert attempts[-1] == (
            "proxied",
            "http://proxy-a.example:8080",
            "http://proxy-a.example:8080",
        )

        result = await provider.reload()
        assert result["ok"] is True
        assert result["changed"] == ["proxied"]
        assert result["connected"] == ["independent", "proxied"]
        assert result["tools_removed"] == 1
        assert attempts[-1] == (
            "proxied",
            "http://proxy-b.example:8080",
            "http://proxy-b.example:8080",
        )
        assert closed == ["proxied", "proxied"]
        assert registry.get("mcp_independent_echo") is independent_tool

        next_network.proxy = "http://proxy-c.example:8080"
        sessions["proxied"].expired = True
        current_tool = registry.get("mcp_proxied_echo")
        assert isinstance(current_tool, MCPToolWrapper)
        assert await current_tool.execute() == "ok"
        assert attempts[-1] == (
            "proxied",
            "http://proxy-b.example:8080",
            "http://proxy-b.example:8080",
        )
        result = await provider.reload()
        assert result["changed"] == ["proxied"]
        assert attempts[-1] == (
            "proxied",
            "http://proxy-c.example:8080",
            "http://proxy-c.example:8080",
        )
        assert registry.get("mcp_independent_echo") is independent_tool
        assert closed == ["proxied"] * 4
    finally:
        await provider.aclose()


@pytest.mark.asyncio
async def test_reload_retires_tools_and_connection_after_oauth_sign_out(monkeypatch):
    cfg = MCPServerConfig(type="streamableHttp", url="https://docs.example/mcp", auth="oauth")
    registry = ToolRegistry()
    provider = MCPProvider({}, registry, server_loader=lambda: ({"docs": cfg}, NetworkConfig()))
    connection = SimpleNamespace(
        active_target=mcp_runtime.mcp_connection_target(cfg, None), icons=[], aclose=AsyncMock(),
    )

    async def connect(servers, registry, *, network):
        registry.register(_FakeMcpTool("mcp_docs_search"))
        return {"docs": connection}

    monkeypatch.setattr(mcp_runtime, "connect_mcp_servers", connect)
    monkeypatch.setattr(mcp_runtime, "_authorization_pending", lambda *_: False)
    try:
        await provider.reload()
        assert registry.has("mcp_docs_search")
        monkeypatch.setattr(mcp_runtime, "_authorization_pending", lambda *_: True)
        await provider.reload()
        connection.aclose.assert_awaited_once()
        assert not registry.has("mcp_docs_search")
        assert not provider.connected_server_names
    finally:
        await provider.aclose()


@pytest.mark.asyncio
async def test_proxy_workers_are_scoped_superseded_and_drained(monkeypatch):
    network = NetworkConfig(proxy="http://proxy.example:8080")
    servers = {
        name: MCPServerConfig(url=f"https://{name}.example/mcp", use_proxy=True)
        for name in ("slow", "fast")
    }
    provider = MCPProvider({}, ToolRegistry(), server_loader=lambda: (servers, network))
    started = asyncio.Event()
    stopped = asyncio.Event()
    attempts = []
    handles = {}

    def target(name):
        cfg = servers[name]
        return mcp_runtime.mcp_connection_target(cfg, network.resolve_proxy(cfg.use_proxy))

    async def connect(batch, _registry, *, network):
        ((name, cfg),) = batch.items()
        attempts.append((name, cfg.use_proxy))
        if name == "slow" and cfg.use_proxy:
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
        handles[name] = SimpleNamespace(active_target=target(name), icons=[], aclose=AsyncMock())
        return {name: handles[name]}

    async def wait_applied(name):
        async with asyncio.timeout(2):
            while provider.runtime_snapshot().proxy[name].for_target(target(name)) != "applied":
                await asyncio.sleep(0.001)

    monkeypatch.setattr(mcp_runtime, "connect_mcp_servers", connect)
    try:
        provider.apply_proxy("slow", target("slow"))
        await asyncio.wait_for(started.wait(), 2)
        provider.apply_proxy("fast", target("fast"))
        provider.apply_proxy("slow", target("slow"))
        await wait_applied("fast")

        servers["slow"] = servers["slow"].model_copy(update={"use_proxy": False})
        provider.apply_proxy("slow", target("slow"))
        await wait_applied("slow")
        assert stopped.is_set()
        assert attempts == [("slow", True), ("fast", True), ("slow", False)]
        assert (await provider.reload())["changed"] == []
        handles["fast"].active_target = None
        assert provider.runtime_snapshot().proxy["fast"].for_target(target("fast")) == "failed"

        started.clear()
        stopped.clear()
        servers["slow"] = servers["slow"].model_copy(update={"use_proxy": True})
        provider.apply_proxy("slow", target("slow"))
        await asyncio.wait_for(started.wait(), 2)
    finally:
        await asyncio.wait_for(provider.aclose(), 2)
    assert stopped.is_set()
    assert provider.connected_server_names == set()
    assert not provider.runtime_snapshot().proxy


_MCP_IDLE_TIMEOUT_SECONDS = 0.25
_MCP_IDLE_EXPIRY_GRACE_SECONDS = 0.2
_MCP_TOOL_TIMEOUT_SECONDS = 10


def _free_mcp_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="module")
def _mcp_idle_server_url():
    import inspect

    import uvicorn
    from mcp.server.fastmcp import FastMCP
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
    from starlette.responses import Response
    from starlette.types import Receive, Scope, Send

    port = _free_mcp_port()
    mcp = FastMCP("IdleTimeoutDemo", json_response=True, port=port)

    @mcp.tool()
    def greet(name: str = "World") -> str:  # noqa: N802
        return f"Hello, {name}!"

    mgr_kwargs: dict[str, object] = {
        "app": mcp._mcp_server,
        "json_response": mcp.settings.json_response,
        "stateless": mcp.settings.stateless_http,
        "security_settings": mcp.settings.transport_security,
    }
    native_idle_timeout = (
        "session_idle_timeout" in inspect.signature(StreamableHTTPSessionManager.__init__).parameters
    )
    if native_idle_timeout:
        mgr_kwargs["session_idle_timeout"] = _MCP_IDLE_TIMEOUT_SECONDS
    mcp._session_manager = StreamableHTTPSessionManager(**mgr_kwargs)  # type: ignore[arg-type]
    app = mcp.streamable_http_app()
    session_last_seen: dict[str, float] = {}

    async def without_notification_stream(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] == "GET":
            await Response(status_code=405, headers={"Allow": "POST, DELETE"})(scope, receive, send)
            return
        if not native_idle_timeout and scope["type"] == "http":
            now = time.monotonic()
            instances = mcp._session_manager._server_instances
            for sid, seen_at in list(session_last_seen.items()):
                if now - seen_at >= _MCP_IDLE_TIMEOUT_SECONDS:
                    instances.pop(sid, None)
                    session_last_seen.pop(sid, None)
            headers = dict(scope.get("headers") or ())
            req_sid = headers.get(b"mcp-session-id", b"").decode("latin-1")
            await app(scope, receive, send)
            after = time.monotonic()
            for sid in list(instances):
                if sid == req_sid or sid not in session_last_seen:
                    session_last_seen[sid] = after
            return
        await app(scope, receive, send)

    config = uvicorn.Config(
        without_notification_stream, host="127.0.0.1", port=port, log_level="error", ws="none",
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    url = f"http://127.0.0.1:{port}/mcp"
    deadline = time.monotonic() + 10.0
    ready = False
    while time.monotonic() < deadline and thread.is_alive():
        if server.started:
            try:
                with httpx.Client(timeout=1.0, trust_env=False) as client:
                    if client.get(url, headers={"Accept": "text/event-stream"}).status_code < 500:
                        ready = True
                        break
            except Exception:
                pass
        time.sleep(0.02)

    if not ready:
        server.should_exit = True
        thread.join(timeout=5.0)
        pytest.skip(f"MCP repro server failed to start on {url}")

    try:
        yield url
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)


@pytest.fixture
def _allow_loopback_mcp_urls(monkeypatch: pytest.MonkeyPatch):
    class TestPinnedDNSAsyncTransport(security_network.PinnedDNSAsyncTransport):
        _resolver_lock = asyncio.Lock()

    monkeypatch.setattr(mcp_runtime, "PinnedDNSAsyncTransport", TestPinnedDNSAsyncTransport)
    monkeypatch.setattr(security_network, "_allowed_networks", [ip_network("127.0.0.1/32")])
    monkeypatch.setattr(security_network, "getproxies", lambda: {})


@pytest.mark.asyncio
async def test_mcp_reconnect_after_session_timeout(
    _mcp_idle_server_url,
    _allow_loopback_mcp_urls,
):
    cfg = MCPServerConfig(
        type="streamableHttp",
        url=_mcp_idle_server_url,
        tool_timeout=_MCP_TOOL_TIMEOUT_SECONDS,
        enabled_tools=["*"],
    )
    registry = ToolRegistry()
    provider = MCPProvider({"repro": cfg}, registry)

    await asyncio.create_task(provider.connect())
    assert provider.connected_server_names == {"repro"}

    tool = registry.get("mcp_repro_greet")
    assert isinstance(tool, MCPToolWrapper)

    output = await asyncio.create_task(tool.execute(name="first"))
    assert "Hello, first" in output

    await asyncio.sleep(_MCP_IDLE_TIMEOUT_SECONDS + _MCP_IDLE_EXPIRY_GRACE_SECONDS)

    output = await asyncio.create_task(tool.execute(name="second"))
    assert "Hello, second" in output
    assert registry.get("mcp_repro_greet") is not tool

    await asyncio.create_task(provider.aclose())


@pytest.mark.asyncio
async def test_mcp_reconnect_during_shutdown_does_not_crash(
    _mcp_idle_server_url,
    _allow_loopback_mcp_urls,
    monkeypatch: pytest.MonkeyPatch,
):
    cfg = MCPServerConfig(
        type="streamableHttp",
        url=_mcp_idle_server_url,
        tool_timeout=_MCP_TOOL_TIMEOUT_SECONDS,
        enabled_tools=["*"],
    )
    registry = ToolRegistry()
    provider = MCPProvider({"repro": cfg}, registry)

    await asyncio.create_task(provider.connect())
    tool = registry.get("mcp_repro_greet")
    assert isinstance(tool, MCPToolWrapper)

    await asyncio.create_task(tool.execute(name="first"))
    await asyncio.sleep(_MCP_IDLE_TIMEOUT_SECONDS + _MCP_IDLE_EXPIRY_GRACE_SECONDS)

    reconnect_started = asyncio.Event()
    finish_reconnect = asyncio.Event()
    real_connect = mcp_runtime.connect_mcp_servers

    async def gated_connect(*args, **kwargs):
        reconnect_started.set()
        await finish_reconnect.wait()
        return await real_connect(*args, **kwargs)

    monkeypatch.setattr(mcp_runtime, "connect_mcp_servers", gated_connect)
    call_task = asyncio.create_task(tool.execute(name="second"))
    await asyncio.wait_for(reconnect_started.wait(), timeout=5)
    close_task = asyncio.create_task(provider.aclose())
    await asyncio.sleep(0)
    finish_reconnect.set()

    unhandled: list[BaseException] = []

    def capture_unhandled(_loop, context):
        exc = context.get("exception")
        if exc is not None:
            unhandled.append(exc)

    asyncio.get_running_loop().set_exception_handler(capture_unhandled)

    try:
        await asyncio.wait_for(asyncio.gather(call_task, close_task), timeout=15)
    except asyncio.CancelledError:
        unhandled.append(asyncio.CancelledError("main task cancelled by leaked MCP cancel scope"))
    except Exception as exc:
        unhandled.append(exc)

    assert not unhandled, f"Unhandled exception leaked during reconnect/shutdown: {unhandled[0]}"
    assert provider.connected_server_names == set()
