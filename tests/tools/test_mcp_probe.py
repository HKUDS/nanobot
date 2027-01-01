from __future__ import annotations

import asyncio
import base64
import socket
from dataclasses import dataclass, field
from typing import Annotated
from unittest.mock import AsyncMock, patch
from urllib.parse import parse_qs, urlsplit
from urllib.request import getproxies_environment

import aiohttp
import httpx
import pytest
import pytest_asyncio
from aiohttp import web
from loguru import logger
from mcp import types
from mcp.server import Server
from mcp.server.fastmcp import FastMCP
from mcp.shared.memory import create_connected_server_and_client_session
from mcp.types import Implementation
from pydantic import Field

from nanobot.agent.tools import mcp as mcp_mod
from nanobot.agent.tools.mcp import (
    MCPProvider,
    MCPToolWrapper,
    _probe_http_url,
    connect_mcp_servers,
)
from nanobot.agent.tools.mcp_metadata import MCPServerInfo, server_icons
from nanobot.agent.tools.mcp_oauth import MCPOAuthStorage
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import MCPServerConfig
from nanobot.runtime_admission import RuntimeAdmission
from nanobot.security import network as security_network
from nanobot.security.network import ProxyRoutes, configure_ssrf_whitelist
from nanobot.webui.mcp_oauth_api import McpOAuthManager

_PROXY_ENV_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")


@pytest.fixture(autouse=True)
def _clear_proxy_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (*_PROXY_ENV_VARS, "NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr("nanobot.security.network.getproxies", getproxies_environment)


def _make_http_cfg(url: str, transport: str = "streamableHttp"):
    return MCPServerConfig(type=transport, url=url)


@pytest.mark.asyncio
async def test_probe_http_url_connectivity_and_failover(monkeypatch: pytest.MonkeyPatch):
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
    def _loopback_resolver(hostname, port, family=0, type_=0):
        return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 0))]

    for proxy in (None, "http://shared-proxy.example:8080"):
        with (
            patch("nanobot.security.network.socket.getaddrinfo", _loopback_resolver),
            patch("nanobot.agent.tools.mcp.asyncio.open_connection") as open_connection,
        ):
            assert await _probe_http_url("http://example.com:8765/mcp", routes=ProxyRoutes(proxy)) is False
        open_connection.assert_not_called()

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


def _icons(*items):
    return Implementation.model_validate({"name": "demo", "version": "1", "icons": items}).icons


def test_https_icons_keep_only_same_origin_and_standard_fields():
    src = "https://MCP.example:443/assets/logo.svg"
    icons = _icons(
        {"src": src, "mimeType": "image/svg+xml", "theme": "light", "sizes": ["any", "64x64", "large"], "secret": "ignored"},
        {"src": "https://cdn.example/logo.png"},
        {"src": "https://mcp.example:444/logo.png"},
        {"src": "http://mcp.example/logo.png"},
        {"src": "https://user:secret@mcp.example/logo.png"},
        {"src": "https://evil.example\\@mcp.example/logo.png"},
        {"src": "file:///icon.png"},
        {"src": "/logo.png"},
    )
    assert server_icons(icons, remote_url="https://mcp.example/rpc") == [
        {"src": src, "mimeType": "image/svg+xml", "theme": "light", "sizes": ["any", "64x64"]},
    ]
    assert server_icons(icons, remote_url=None) == []


def test_jpg_alias_is_canonical_for_inline_and_remote_images():
    remote = "https://mcp.example/icon.jpg"
    icons = _icons(
        {"src": "data:image/jpg;base64,/9j/4A==", "mimeType": "image/jpeg"},
        {"src": "data:image/jpeg;base64,/9j/4A==", "mimeType": "image/jpg"},
        {"src": remote, "mimeType": "image/jpg"},
    )
    inline = {"src": "data:image/jpeg;base64,/9j/4A==", "mimeType": "image/jpeg"}
    assert server_icons(icons, remote_url="https://mcp.example/rpc") == [
        inline, inline, {"src": remote, "mimeType": "image/jpeg"},
    ]


@pytest.mark.parametrize("remote_url", [None, "https://mcp.example/rpc"])
def test_inline_icons_are_bounded_raster_metadata(remote_url):
    png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k7uoAAAAASUVORK5CYII="
    huge = base64.b64encode(b"\x89PNG\r\n\x1a\n" + bytes(64 * 1024)).decode()
    icons = _icons(
        {"src": png, "theme": {"untrusted": True}},
        {"src": "data:image/png;base64," + huge},
        {"src": png, "mimeType": "image/jpeg"},
        {"src": "data:image/png;base64,////?"},
        {"src": "data:image/png;base64,PHN2Zy8+"},
        {"src": "data:image/svg+xml;base64,PHN2Zy8+"},
    )
    assert server_icons(icons, remote_url=remote_url) == [{"src": png}]
    assert len(server_icons(_icons(*[{"src": png}] * 32), remote_url=remote_url)) == 8


@dataclass
class _RecordingMCPProxy:
    origin: str = ""
    proxy: str = ""
    proxy_requests: list[tuple[str, str]] = field(default_factory=list)
    origin_requests: list[tuple[str, str, str | None]] = field(default_factory=list)
    rpc_methods: list[str] = field(default_factory=list)
    token_grants: list[str] = field(default_factory=list)
    proxy_fails: bool = False
    terminate_next_call: bool = False
    initialized: int = 0

    async def serve_origin(self, request: web.Request) -> web.Response:
        self.origin_requests.append((request.method, request.path, request.headers.get("X-Test-Proxy")))
        if request.path == "/.well-known/oauth-protected-resource":
            return web.json_response({
                "resource": f"{self.origin}/mcp",
                "authorization_servers": [self.origin],
            })
        if request.path == "/.well-known/oauth-authorization-server":
            return web.json_response({
                "issuer": self.origin,
                "authorization_endpoint": "https://8.8.8.8/authorize",
                "token_endpoint": f"{self.origin}/token",
                "registration_endpoint": f"{self.origin}/register",
                "response_types_supported": ["code"],
                "code_challenge_methods_supported": ["S256"],
            })
        if request.path == "/register":
            registration = await request.json()
            return web.json_response({
                "client_id": "local-test-client",
                "redirect_uris": registration["redirect_uris"],
                "token_endpoint_auth_method": "none",
            }, status=201)
        if request.path == "/token":
            token_request = parse_qs(await request.text())
            grant = token_request["grant_type"][0]
            self.token_grants.append(grant)
            if grant == "authorization_code":
                assert token_request["code"] == ["local-test-code"]
                assert len(token_request["code_verifier"][0]) >= 43
            else:
                assert grant == "refresh_token"
                assert token_request["refresh_token"] == ["local-refresh-token"]
            return web.json_response({
                "access_token": "local-access-token", "refresh_token": "local-refresh-token",
                "token_type": "Bearer", "expires_in": 3600,
            })
        if request.path != "/mcp":
            return web.Response(status=404)
        if request.headers.get("Authorization") != "Bearer local-access-token":
            return web.Response(status=401, headers={
                "WWW-Authenticate": (
                    f'Bearer resource_metadata="{self.origin}/.well-known/oauth-protected-resource"'
                ),
            })
        if request.method == "DELETE":
            return web.Response(status=200)
        if request.method != "POST":
            return web.Response(status=405)
        payload = await request.json()
        method = payload["method"]
        self.rpc_methods.append(method)
        if "id" not in payload:
            return web.Response(status=202)
        headers = {}
        if method == "initialize":
            self.initialized += 1
            headers["Mcp-Session-Id"] = f"test-session-{self.initialized}"
            result = {
                "protocolVersion": payload["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "local-proxy-test", "version": "1"},
            }
        elif method == "tools/list":
            result = {"tools": [{
                "name": "echo", "description": "Echo over the selected route",
                "inputSchema": {"type": "object", "properties": {}},
                "annotations": {"readOnlyHint": True},
            }]}
        elif method == "tools/call":
            if self.terminate_next_call:
                self.terminate_next_call = False
                return web.json_response({
                    "jsonrpc": "2.0", "id": payload["id"],
                    "error": {"code": -32000, "message": "Session terminated"},
                })
            result = {"content": [{"type": "text", "text": "through-shared-proxy"}]}
        else:
            raise AssertionError(f"Unexpected MCP method: {method}")
        return web.json_response({"jsonrpc": "2.0", "id": payload["id"], "result": result}, headers=headers)


@pytest_asyncio.fixture
async def recording_mcp_proxy(tmp_path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("nanobot.agent.tools.mcp_oauth.get_data_dir", lambda: tmp_path)
    previous_whitelist = [str(cidr) for cidr in security_network._allowed_networks]
    security_network.configure_ssrf_whitelist(["127.0.0.1/32"])
    fixture = _RecordingMCPProxy()
    runners: list[web.AppRunner] = []

    async def serve(handler) -> str:
        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", handler)
        runner = web.AppRunner(app)
        runners.append(runner)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        return f"http://127.0.0.1:{port}"

    try:
        fixture.origin = await serve(fixture.serve_origin)
        async with aiohttp.ClientSession(trust_env=False) as forwarding_client:
            async def forward(request: web.Request) -> web.Response:
                target = request.raw_path
                fixture.proxy_requests.append((request.method, target))
                assert target.startswith(f"{fixture.origin}/"), "test proxy must never forward externally"
                if fixture.proxy_fails:
                    return web.Response(status=502, text="controlled proxy failure")
                headers = {
                    key: value for key, value in request.headers.items()
                    if key.lower() not in {"host", "content-length", "connection", "proxy-connection"}
                }
                headers["X-Test-Proxy"] = "shared"
                async with forwarding_client.request(
                    request.method, target, headers=headers, data=await request.read(),
                    allow_redirects=False,
                ) as response:
                    body = await response.read()
                    response_headers = {
                        key: value for key, value in response.headers.items()
                        if key.lower() not in {"content-length", "transfer-encoding", "connection"}
                    }
                    return web.Response(body=body, status=response.status, headers=response_headers)

            fixture.proxy = await serve(forward)
            yield fixture
    finally:
        for runner in reversed(runners):
            await runner.cleanup()
        security_network.configure_ssrf_whitelist(previous_whitelist)


@pytest.mark.asyncio
@pytest.mark.parametrize("bypass", [False, True])
async def test_oauth_discovery_tokens_reconnect_and_tool_calls_share_route(
    recording_mcp_proxy, bypass,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixture = recording_mcp_proxy
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("NO_PROXY", urlsplit(fixture.origin).netloc if bypass else "other.example")
    cfg = MCPServerConfig(
        type="streamableHttp", auth="oauth", url=f"{fixture.origin}/mcp",
        use_proxy=True, enabled_tools=["echo"],
    )
    network = NetworkConfig(proxy=fixture.proxy)
    registry = ToolRegistry()
    provider = MCPProvider({"local": cfg}, registry, network=network)
    manager = McpOAuthManager(RuntimeAdmission())

    async def reload_mcp():
        await provider.connect()
        return {"ok": provider.connected_server_names == {"local"}, "connected": ["local"]}

    started = await asyncio.wait_for(manager.start(
        "local", cfg, "http://127.0.0.1:8765/auth/mcp/callback",
        reload_mcp=reload_mcp, network=network,
    ), timeout=10)
    try:
        assert started["status"] == "authorization_required"
        state = parse_qs(urlsplit(started["authorization_url"]).query)["state"][0]
        manager.submit_callback(state=state, code="local-test-code", error=None)
        async with asyncio.timeout(10):
            while (await manager.status(started["flow_id"]))["status"] == "connecting":
                await asyncio.sleep(0.01)
        assert (await manager.status(started["flow_id"]))["status"] == "connected"
        tool = registry.get("mcp_local_echo")
        assert isinstance(tool, MCPToolWrapper)
        assert await tool.execute() == "through-shared-proxy"
        fixture.terminate_next_call = True
        assert await tool.execute() == "through-shared-proxy"
        assert registry.get("mcp_local_echo") is not tool
        assert fixture.initialized == 3
        assert fixture.rpc_methods.count("tools/call") == 3
        storage = MCPOAuthStorage("local", cfg.url)
        snapshot = await storage.get_snapshot()
        assert snapshot.tokens is not None
        assert snapshot.tokens.access_token == "local-access-token"
        await storage.set_tokens(snapshot.tokens.model_copy(update={"expires_in": -1}))
        await provider.aclose()
        registry = ToolRegistry()
        provider = MCPProvider({"local": cfg}, registry, network=network)
        await provider.connect()
        refreshed_tool = registry.get("mcp_local_echo")
        assert isinstance(refreshed_tool, MCPToolWrapper)
        assert await refreshed_tool.execute() == "through-shared-proxy"
        assert fixture.token_grants == ["authorization_code", "refresh_token"]
        assert fixture.origin_requests
        if bypass:
            assert not fixture.proxy_requests
            assert all(route is None for _, _, route in fixture.origin_requests)
        else:
            assert ("POST", f"{fixture.origin}/register") in fixture.proxy_requests
            assert ("POST", f"{fixture.origin}/token") in fixture.proxy_requests
            assert ("GET", f"{fixture.origin}/.well-known/oauth-protected-resource") in fixture.proxy_requests
            assert ("GET", f"{fixture.origin}/.well-known/oauth-authorization-server") in fixture.proxy_requests
            assert all(route == "shared" for _, _, route in fixture.origin_requests)
    finally:
        await manager.cancel(started["flow_id"])
        await provider.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("transport", ["sse", "streamableHttp"])
async def test_failing_shared_proxy_never_retries_reachable_origin_directly(recording_mcp_proxy, transport) -> None:
    fixture = recording_mcp_proxy
    fixture.proxy_fails = True
    registry = ToolRegistry()
    connections = await asyncio.wait_for(connect_mcp_servers(
        {"local": MCPServerConfig(type=transport, url=f"{fixture.origin}/mcp", use_proxy=True)},
        registry, network=NetworkConfig(proxy=fixture.proxy),
    ), timeout=5)
    assert connections == {}
    assert registry.tool_names == []
    assert fixture.proxy_requests
    assert fixture.origin_requests == []


@pytest.mark.asyncio
@pytest.mark.parametrize("transport", ["sse", "streamableHttp"])
async def test_missing_shared_address_does_not_open_http_connection(recording_mcp_proxy, transport) -> None:
    fixture = recording_mcp_proxy
    registry = ToolRegistry()
    connections = await connect_mcp_servers(
        {"local": MCPServerConfig(type=transport, url=f"{fixture.origin}/mcp", use_proxy=True)},
        registry, network=NetworkConfig(),
    )
    assert connections == {}
    assert registry.tool_names == []
    assert fixture.proxy_requests == []
    assert fixture.origin_requests == []


@pytest.mark.parametrize("tool_name, valid, invalid", [
    ("amount", 4.02, 4.021),
    ("name", "北京", "123"),
])
async def test_fastmcp_decimal_and_unicode_constraints(tool_name, valid, invalid):
    server = FastMCP("schema-compatibility")
    calls = []

    @server.tool()
    def amount(value: Annotated[float, Field(multiple_of=0.01)]) -> str:
        calls.append(value)
        return f"accepted {value}"

    @server.tool()
    def name(value: Annotated[str, Field(pattern=r"^\p{L}+$")]) -> str:
        calls.append(value)
        return f"accepted {value}"

    async with create_connected_server_and_client_session(server._mcp_server) as client:
        definition = next(tool for tool in (await client.list_tools()).tools if tool.name == tool_name)
        direct = await client.call_tool(tool_name, {"value": valid})
        assert not direct.isError
        assert calls == [valid]
        registry = ToolRegistry()
        wrapper = MCPToolWrapper(client, "compatibility", definition, server_info=MCPServerInfo("compatibility"))
        registry.register(wrapper)
        arguments = {"value": valid}

        result = await registry.execute(wrapper.name, arguments)

        assert result == f"accepted {valid}"
        assert arguments == {"value": valid}
        assert calls == [valid, valid]
        result = await registry.execute(wrapper.name, {"value": invalid})
        assert is_tool_error_result(result)
        assert "value:" in result
        assert calls == [valid, valid]


@pytest.mark.parametrize("read_only, id_schema, output", [
    (False, {"type": "integer"}, {"id": "private-value"}),
    (True, {"type": "integer"}, {"id": "connection closed: private-value"}),
    (True, {"type": "session terminated: private-value"}, {"id": 1}),
    (True, {"$ref": "#/connection closed: private-value"}, {"id": 1}),
    (True, {"type": "integer"}, None),
])
async def test_invalid_tool_output_is_not_a_disconnect(read_only, id_schema, output):
    server = Server("orders")
    calls = []

    @server.list_tools()
    async def list_tools():
        return [types.Tool(
            name="order", inputSchema={"type": "object"},
            annotations=types.ToolAnnotations(readOnlyHint=read_only),
            outputSchema={"type": "object", "properties": {"id": id_schema}},
        )]

    @server.call_tool()
    async def order(name, arguments):
        calls.append(name)
        return types.CallToolResult(content=[], structuredContent=output)

    async with create_connected_server_and_client_session(server) as client:
        definition = (await client.list_tools()).tools[0]
        wrapper = MCPToolWrapper(client, "orders", definition, server_info=MCPServerInfo("orders"))
        reconnect = AsyncMock(return_value=wrapper)
        wrapper.set_reconnect_handler(reconnect)
        logs = []
        sink = logger.add(logs.append)
        try:
            result = await wrapper.execute()
        finally:
            logger.remove(sink)

    reconnect.assert_not_awaited()
    assert calls == ["order"]
    assert is_tool_error_result(result)
    assert "output schema" in result
    assert "outcome is unknown" in result
    assert "private-value" not in result
    assert all("private-value" not in message for message in logs)
