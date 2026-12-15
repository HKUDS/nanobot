from __future__ import annotations

import asyncio
import socket
from unittest.mock import patch
from urllib.request import getproxies_environment

import httpx
import pytest

from nanobot.agent.tools import mcp as mcp_mod
from nanobot.agent.tools.mcp import _probe_http_url, connect_mcp_servers
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.config.schema import MCPServerConfig
from nanobot.security.network import ProxyRoutes, configure_ssrf_whitelist

_PROXY_ENV_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")


@pytest.fixture(autouse=True)
def _clear_proxy_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (*_PROXY_ENV_VARS, "NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    # getproxies() falls back to OS-level proxy settings (e.g. the Windows
    # registry) when no environment variables are set; keep tests hermetic.
    monkeypatch.setattr("nanobot.security.network.getproxies", getproxies_environment)


def _make_http_cfg(url: str, transport: str = "streamableHttp"):
    return MCPServerConfig(type=transport, url=url)


@pytest.mark.asyncio
async def test_probe_http_url_connectivity_and_failover(monkeypatch: pytest.MonkeyPatch):
    # Open local port returns True when whitelisted.
    async def _close_connection(_reader, writer):
        writer.close()
        await writer.wait_closed()

    server = await asyncio.start_server(_close_connection, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    configure_ssrf_whitelist(["127.0.0.1/32"])
    try:
        assert await _probe_http_url(f"http://127.0.0.1:{port}/mcp") is True
    finally:
        configure_ssrf_whitelist([])
        server.close()
        await server.wait_closed()

    # Refused connection returns False and resolves default/explicit ports accurately.
    for url, expected_port in (
        ("http://unreachable-host.test/mcp", 80),
        ("http://unreachable-host.test:19999/mcp", 19999),
    ):
        attempts: list[tuple[str, int]] = []
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.agent.tools.mcp.resolve_url_target",
                lambda _url, **_kwargs: (True, "", ("93.184.216.34",)),
            )

            async def _refused(host: str, port: int, _attempts=attempts):
                _attempts.append((host, port))
                raise ConnectionRefusedError

            mp.setattr("nanobot.agent.tools.mcp.asyncio.open_connection", _refused)
            assert await _probe_http_url(url) is False, f"expected False for {url}"
            assert attempts == [("93.184.216.34", expected_port)]

    # Falls over to the next validated IP when the first IP is unreachable.
    failover_attempts: list[tuple[str, int]] = []

    class FakeWriter:
        def close(self):
            return None

        async def wait_closed(self):
            return None

    def _multi_resolver(hostname, port, family=0, type_=0):
        return [
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.35", 0)),
        ]

    async def _failover_open(host: str, port: int):
        failover_attempts.append((host, port))
        if host == "93.184.216.34":
            raise OSError("first address unreachable")
        return object(), FakeWriter()

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.security.network.socket.getaddrinfo", _multi_resolver)
        mp.setattr("nanobot.agent.tools.mcp.asyncio.open_connection", _failover_open)
        assert await _probe_http_url("http://mcp.example:8765/mcp") is True
        assert failover_attempts == [
            ("93.184.216.34", 8765),
            ("93.184.216.35", 8765),
        ]


@pytest.mark.asyncio
async def test_probe_http_url_ssrf_and_proxy_handling(monkeypatch: pytest.MonkeyPatch):
    # Public hostname resolving to loopback is rejected with or without explicit proxy.
    def _loopback_resolver(hostname, port, family=0, type_=0):
        return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 0))]

    for proxy in (None, "http://shared-proxy.example:8080"):
        with (
            patch("nanobot.security.network.socket.getaddrinfo", _loopback_resolver),
            patch("nanobot.agent.tools.mcp.asyncio.open_connection") as open_connection,
        ):
            assert await _probe_http_url("http://example.com:8765/mcp", routes=ProxyRoutes(proxy)) is False
        open_connection.assert_not_called()

    # Global proxy env skips direct TCP probe while still validating target DNS.
    def _public_resolver(hostname, port, family=0, type_=0):
        return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]

    async def _unexpected_open(*args, **kwargs):
        raise AssertionError("global proxy env should skip direct TCP probe")

    with monkeypatch.context() as mp:
        mp.setenv("HTTPS_PROXY", "http://proxy.example:8080")
        mp.setenv("NO_PROXY", "localhost,127.0.0.1,::1")
        mp.setattr("nanobot.agent.tools.mcp.asyncio.open_connection", _unexpected_open)
        with patch("nanobot.security.network.socket.getaddrinfo", _public_resolver):
            assert await _probe_http_url("https://mcp.example.com/mcp") is True

    # An unresolved host needs a matching proxy, not just a proxy in the environment.
    url = "https://mcp.example.com/mcp"
    monkeypatch.setenv("HTTPS_PROXY", "http://env-proxy.example:8080")
    with (
        patch.object(socket, "getaddrinfo", side_effect=socket.gaierror),
        patch("nanobot.agent.tools.mcp.asyncio.open_connection") as open_connection,
    ):
        assert await _probe_http_url(url)
        monkeypatch.setenv("NO_PROXY", "mcp.example.com")
        assert not await _probe_http_url(url)
        assert not await _probe_http_url(url, routes=ProxyRoutes("http://shared-proxy.example:8080"))
        monkeypatch.setenv("NO_PROXY", "example.com:443")
        assert not await _probe_http_url(url)
        assert await _probe_http_url("https://mcp.example.com:8443/mcp")
    open_connection.assert_not_called()


@pytest.mark.asyncio
async def test_connect_mcp_servers_probe_skip_and_error_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Unreachable streamableHttp and SSE servers are skipped without registering tools.
    async def _unreachable(_url: str, *, routes: ProxyRoutes) -> bool:
        return False

    for url, transport in (
        ("http://93.184.216.34:19999/mcp", "streamableHttp"),
        ("http://93.184.216.34:19999/sse", "sse"),
    ):
        registry = ToolRegistry()
        servers = {"dead": _make_http_cfg(url, transport=transport)}
        with patch("nanobot.agent.tools.mcp._probe_http_url", _unreachable):
            stacks = await connect_mcp_servers(servers, registry)
        assert stacks == {}, f"expected empty stacks for {transport}"
        assert len(registry._tools) == 0

    # Stdio servers never invoke HTTP probe.
    called = False
    original_probe = _probe_http_url

    async def _spy_probe(url, **kw):
        nonlocal called
        called = True
        return await original_probe(url, **kw)

    with patch("nanobot.agent.tools.mcp._probe_http_url", _spy_probe):
        cfg = MCPServerConfig(type="stdio", command="nonexistent-command-xyz")
        await connect_mcp_servers({"s": cfg}, ToolRegistry())
    assert not called, "probe should not be called for stdio transport"

    # StreamableHttp status failures are isolated with no leaked background tasks or unhandled exceptions.
    async def _reachable(_url: str, *, routes: ProxyRoutes) -> bool:
        return True

    def _return_http_530(request: httpx.Request) -> httpx.Response:
        return httpx.Response(530, text="cloudflare error 1033", request=request)

    with monkeypatch.context() as mp:
        mp.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
        mp.setattr(mcp_mod, "_probe_http_url", _reachable)
        mp.setattr(
            mcp_mod,
            "PinnedDNSAsyncTransport",
            lambda: httpx.MockTransport(_return_http_530),
        )

        loop = asyncio.get_running_loop()
        previous_exception_handler = loop.get_exception_handler()
        unhandled: list[BaseException] = []

        def _capture_unhandled(_loop: asyncio.AbstractEventLoop, context: dict) -> None:
            if isinstance(context.get("exception"), BaseException):
                unhandled.append(context["exception"])

        loop.set_exception_handler(_capture_unhandled)
        try:
            registry = ToolRegistry()
            stacks = await asyncio.wait_for(
                connect_mcp_servers(
                    {
                        "cloudflare": MCPServerConfig(
                            type="streamableHttp",
                            url="https://mcp.example.com/mcp",
                        )
                    },
                    registry,
                ),
                timeout=5.0,
            )
            await asyncio.sleep(0)

            assert stacks == {}
            assert registry.tool_names == []
            assert unhandled == []
            assert not any(task.get_name() == "mcp:cloudflare" for task in asyncio.all_tasks())
        finally:
            loop.set_exception_handler(previous_exception_handler)
