from __future__ import annotations

import asyncio
import json
import socket
import sys
import threading
from contextlib import asynccontextmanager
from importlib import import_module
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import unquote
from urllib.request import getproxies_environment

import httpx
import pytest

import nanobot.agent.tools.mcp as mcp_mod
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.mcp import (
    MCPPromptWrapper,
    MCPProvider,
    MCPResourceWrapper,
    MCPToolWrapper,
    _normalize_windows_stdio_command,
    _sanitize_mcp_tool_name,
    _sanitize_name,
    connect_mcp_servers,
)
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import MCPServerConfig

_PROXY_ENV_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")

_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
    "/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


class _FakeTextContent:
    def __init__(self, text: str) -> None:
        self.text = text


class _FakeTextResourceContents:
    def __init__(self, text: str) -> None:
        self.text = text


class _FakeBlobResourceContents:
    def __init__(self, blob: bytes) -> None:
        self.blob = blob


class _FakeImageContent:
    def __init__(self, data: str, mime_type: str = "image/png") -> None:
        self.data = data
        self.mimeType = mime_type


@pytest.fixture
def fake_mcp_runtime() -> dict[str, object | None]:
    return {"session": None}


@pytest.fixture(autouse=True)
def _clear_proxy_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (*_PROXY_ENV_VARS, "NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    # getproxies() falls back to OS-level proxy settings (e.g. the Windows
    # registry) when no environment variables are set; keep tests hermetic.
    monkeypatch.setattr("nanobot.security.network.getproxies", getproxies_environment)


@pytest.fixture(autouse=True)
def _fake_mcp_module(
    monkeypatch: pytest.MonkeyPatch, fake_mcp_runtime: dict[str, object | None]
) -> None:
    # Load the real SDK-dependent OAuth adapter before installing the transport fake.
    import_module("nanobot.agent.tools.mcp_oauth")
    mod = ModuleType("mcp")
    mod.types = SimpleNamespace(
        TextContent=_FakeTextContent,
        TextResourceContents=_FakeTextResourceContents,
        BlobResourceContents=_FakeBlobResourceContents,
        ImageContent=_FakeImageContent,
        PaginatedRequestParams=SimpleNamespace,
    )

    class _FakeStdioServerParameters:
        def __init__(
            self,
            command: str,
            args: list[str],
            env: dict | None = None,
            cwd: str | None = None,
        ) -> None:
            self.command = command
            self.args = args
            self.env = env
            self.cwd = cwd

    class _FakeClientSession:
        def __init__(self, _read: object, _write: object) -> None:
            self._session = fake_mcp_runtime["session"]

        async def __aenter__(self) -> object:
            return self._session

        async def __aexit__(self, exc_type, exc, tb) -> bool:
            return False

    @asynccontextmanager
    async def _fake_stdio_client(_params: object):
        yield object(), object()

    @asynccontextmanager
    async def _fake_sse_client(_url: str, httpx_client_factory=None):
        yield object(), object()

    @asynccontextmanager
    async def _fake_streamable_http_client(_url: str, http_client=None):
        yield object(), object(), object()

    mod.ClientSession = _FakeClientSession
    mod.StdioServerParameters = _FakeStdioServerParameters
    monkeypatch.setitem(sys.modules, "mcp", mod)

    client_mod = ModuleType("mcp.client")
    stdio_mod = ModuleType("mcp.client.stdio")
    stdio_mod.stdio_client = _fake_stdio_client
    sse_mod = ModuleType("mcp.client.sse")
    sse_mod.sse_client = _fake_sse_client
    streamable_http_mod = ModuleType("mcp.client.streamable_http")
    streamable_http_mod.streamable_http_client = _fake_streamable_http_client

    monkeypatch.setitem(sys.modules, "mcp.client", client_mod)
    monkeypatch.setitem(sys.modules, "mcp.client.stdio", stdio_mod)
    monkeypatch.setitem(sys.modules, "mcp.client.sse", sse_mod)
    monkeypatch.setitem(sys.modules, "mcp.client.streamable_http", streamable_http_mod)

    shared_mod = ModuleType("mcp.shared")
    exc_mod = ModuleType("mcp.shared.exceptions")

    class _FakeMcpError(Exception):
        def __init__(self, code: int = -1, message: str = "error"):
            self.error = SimpleNamespace(code=code, message=message)
            super().__init__(message)

    exc_mod.McpError = _FakeMcpError
    monkeypatch.setitem(sys.modules, "mcp.shared", shared_mod)
    monkeypatch.setitem(sys.modules, "mcp.shared.exceptions", exc_mod)


def _make_wrapper(session: object, *, timeout: float = 0.1) -> MCPToolWrapper:
    tool_def = SimpleNamespace(
        name="demo",
        description="demo tool",
        inputSchema={"type": "object", "properties": {}},
    )
    return MCPToolWrapper(
        session, "test", tool_def, tool_timeout=timeout, server_info=MCPServerInfo("test")
    )


def _make_tool_def(name: str) -> SimpleNamespace:
    return SimpleNamespace(
        name=name,
        description=f"{name} tool",
        inputSchema={"type": "object", "properties": {}},
    )


def _make_fake_session(tool_names: list[str], *, server_name: str = "Fixture") -> SimpleNamespace:
    async def initialize() -> SimpleNamespace:
        return SimpleNamespace(
            serverInfo=SimpleNamespace(name=server_name),
            instructions=None,
            capabilities=SimpleNamespace(tools=SimpleNamespace()),
        )

    async def list_tools() -> SimpleNamespace:
        return SimpleNamespace(tools=[_make_tool_def(name) for name in tool_names], nextCursor=None)

    return SimpleNamespace(initialize=initialize, list_tools=list_tools)


def _make_resource_def(
    name: str = "myres",
    uri: str = "file:///tmp/data.txt",
    description: str = "A test resource",
) -> SimpleNamespace:
    return SimpleNamespace(name=name, uri=uri, description=description)


def _make_resource_wrapper(session: object, *, timeout: float = 0.1) -> MCPResourceWrapper:
    return MCPResourceWrapper(session, "srv", _make_resource_def(), resource_timeout=timeout)


def _make_prompt_def(
    name: str = "myprompt",
    description: str = "A test prompt",
    arguments: list | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(name=name, description=description, arguments=arguments)


def _make_prompt_wrapper(session: object, *, timeout: float = 0.1) -> MCPPromptWrapper:
    return MCPPromptWrapper(session, "srv", _make_prompt_def(), prompt_timeout=timeout)


def _make_fake_session_with_capabilities(
    tool_names: list[str],
    resource_names: list[str] | None = None,
    prompt_names: list[str] | None = None,
) -> SimpleNamespace:
    async def initialize() -> SimpleNamespace:
        return SimpleNamespace(
            serverInfo=SimpleNamespace(name="Fixture"),
            instructions=None,
            capabilities=SimpleNamespace(tools=SimpleNamespace()),
        )

    async def list_tools() -> SimpleNamespace:
        return SimpleNamespace(tools=[_make_tool_def(name) for name in tool_names], nextCursor=None)

    async def list_resources() -> SimpleNamespace:
        resources = [
            SimpleNamespace(
                name=rname,
                uri=f"file:///{rname}",
                description=f"{rname} resource",
            )
            for rname in resource_names or []
        ]
        return SimpleNamespace(resources=resources, nextCursor=None)

    async def list_prompts() -> SimpleNamespace:
        prompts = [
            SimpleNamespace(
                name=pname,
                description=f"{pname} prompt",
                arguments=None,
            )
            for pname in prompt_names or []
        ]
        return SimpleNamespace(prompts=prompts, nextCursor=None)

    return SimpleNamespace(
        initialize=initialize,
        list_tools=list_tools,
        list_resources=list_resources,
        list_prompts=list_prompts,
    )


@pytest.mark.asyncio
async def test_mcp_provider_connect_cancellation_and_oauth_403_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # External cancellation propagates and marks the server failed.
    with monkeypatch.context() as mp:
        started = asyncio.Event()

        async def _blocking_connect(_servers: dict, _registry: ToolRegistry, *, network) -> dict:
            started.set()
            await asyncio.sleep(60)
            return {}

        provider = MCPProvider({"test": MCPServerConfig(command="fake")}, ToolRegistry())
        mp.setattr(mcp_mod, "connect_mcp_servers", _blocking_connect)

        task = asyncio.create_task(provider.connect())
        await asyncio.wait_for(started.wait(), timeout=1.0)
        task.cancel()

        with pytest.raises(asyncio.CancelledError):
            await task

        assert provider.connected_server_names == set()
        assert provider.runtime_snapshot().statuses == {"test": "failed"}

    # Saved OAuth HTTP 403 projects failed runtime status without leaking credentials or URL.
    with monkeypatch.context() as mp:
        class OAuthAuth(httpx.Auth):
            def auth_flow(self, request: httpx.Request):
                request.headers["Authorization"] = "Bearer saved-oauth-secret"
                yield request

        class AuthorizationRequiredError(RuntimeError):
            pass

        async def create_auth(*_args: object, **_kwargs: object) -> httpx.Auth:
            return OAuthAuth()

        @asynccontextmanager
        async def rejected_streamable_http(url: str, http_client=None):
            request = httpx.Request("POST", f"{url}?access_token=saved-oauth-secret")
            response = httpx.Response(403, request=request)
            raise httpx.HTTPStatusError(
                "403 Forbidden for saved-oauth-secret",
                request=request,
                response=response,
            )
            yield object(), object(), object()

        async def reachable(_url: str, *, proxy: str | None = None) -> bool:
            return True

        oauth_mod = ModuleType("nanobot.agent.tools.mcp_oauth")
        oauth_mod.MCPAuthorizationRequiredError = AuthorizationRequiredError  # type: ignore[attr-defined]
        oauth_mod.create_mcp_oauth_auth = create_auth  # type: ignore[attr-defined]
        oauth_mod.mcp_oauth_has_credentials = lambda _name, _url, _client: True  # type: ignore[attr-defined]
        mp.setitem(sys.modules, "nanobot.agent.tools.mcp_oauth", oauth_mod)
        mp.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
        mp.setattr(mcp_mod, "_probe_http_url", reachable)
        mp.setattr(
            sys.modules["mcp.client.streamable_http"],
            "streamable_http_client",
            rejected_streamable_http,
        )

        provider = MCPProvider(
            {
                "xmind": MCPServerConfig(
                    type="streamableHttp",
                    auth="oauth",
                    url="https://app.xmind.com/api/mcp",
                )
            },
            ToolRegistry(),
        )
        await provider.connect()

        snapshot = provider.runtime_snapshot().statuses
        assert snapshot == {"xmind": "failed"}
        assert "saved-oauth-secret" not in str(snapshot)
        assert "app.xmind.com" not in str(snapshot)


@pytest.mark.asyncio
async def test_mcp_provider_icons_and_server_directory_lifecycle(
    fake_mcp_runtime: dict[str, object | None], tmp_path: Path
) -> None:
    from nanobot.agent.context import ContextBuilder
    from nanobot.agent.tools.tool_search import mcp_server_directory, tool_view

    # Initialize icons follow connection, replacement via reload, and shutdown.
    png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k7uoAAAAASUVORK5CYII="
    theme = "dark"

    async def initialize_icons():
        return SimpleNamespace(
            capabilities=SimpleNamespace(tools=None),
            serverInfo=SimpleNamespace(
                name="Fixture",
                icons=[SimpleNamespace(src=png, sizes=None, mimeType=None, theme=theme)],
            ),
            instructions=None,
        )

    fake_mcp_runtime["session"] = SimpleNamespace(initialize=initialize_icons)
    icon_provider = MCPProvider(
        {"custom": MCPServerConfig(command="first", enabled_tools=[])},
        ToolRegistry(),
        server_loader=lambda: (
            {"custom": MCPServerConfig(command="second", enabled_tools=[])},
            NetworkConfig(),
        ),
    )
    try:
        await icon_provider.connect()
        assert icon_provider.runtime_snapshot().icons == {"custom": [{"src": png, "theme": "dark"}]}
        theme = "light"
        await icon_provider.reload()
        assert icon_provider.runtime_snapshot().icons == {"custom": [{"src": png, "theme": "light"}]}
    finally:
        await icon_provider.aclose()
    assert icon_provider.runtime_snapshot().icons == {}

    # Server directory follows handshake metadata, replacement on reload, and removal.
    registry = ToolRegistry()
    context = ContextBuilder(tmp_path)
    config = {"catalog": MCPServerConfig(command="first")}
    dir_provider = MCPProvider(
        config, registry, server_loader=lambda: (config, mcp_mod.NetworkConfig())
    )
    session = _make_fake_session(["lookup", "reserve"])
    handshake = SimpleNamespace(name="City Library", description="Public holdings " + "x" * 200 + "end of description")
    instructions = "Find the book by title.\n" + "保留原文" * 1400 + "。"
    session.initialize = AsyncMock(
        return_value=SimpleNamespace(
            serverInfo=handshake,
            instructions=instructions,
            capabilities=SimpleNamespace(tools={}),
        )
    )
    fake_mcp_runtime["session"] = session

    def system_message():
        return context.build_system_prompt(mcp_servers=mcp_server_directory(tool_view(registry)))

    try:
        await dir_provider.connect()
        prompt = system_message()
        assert prompt.count("- **City Library** — Public holdings") == 1
        assert "end of description" not in prompt
        assert "Find the book by title." not in prompt and "保留原文" not in prompt
        assert "mcp_catalog_lookup" not in prompt
        view = tool_view(registry)
        found = json.loads(await view.execute("tool_search", {"query": "City Library"}))
        assert found["server_instructions"] == [{
            "server": "City Library", "tools": [f["name"] for f in found["tools"]], "instructions": instructions,
        }]
        assert len(found["tools"]) == 2
        config["catalog"] = MCPServerConfig(command="second")
        session.initialize = AsyncMock(
            return_value=SimpleNamespace(
                serverInfo=SimpleNamespace(name="Branch Library"),
                instructions=None,
                capabilities=SimpleNamespace(tools={}),
            )
        )
        await dir_provider.reload()
        updated = system_message()
        assert "- **Branch Library**" in updated and "Public holdings" not in updated
        reloaded = json.loads(await view.execute("tool_search", {"query": "Branch Library"}))
        assert "server_instructions" not in reloaded
        assert len(reloaded["tools"]) == 2
        config.clear()
        await dir_provider.reload()
        assert "# MCP servers" not in system_message()
        assert tool_view(registry).get_definitions() == []
    finally:
        await dir_provider.aclose()


@pytest.mark.asyncio
async def test_registry_executes_mcp_tools_boolean_unions_and_optional_filters() -> None:
    # Boolean subschemas (true/false property, array items, nested properties).
    boolean_cases = [
        ("true-property-preserves-value", True, {"value": {"count": "42", "enabled": False}}, None),
        (
            "false-property-rejects-null",
            False,
            {"value": None},
            "parameters: False schema does not allow None",
        ),
        ("false-property-can-be-absent", False, {}, None),
        (
            "true-items-preserve-values",
            {"type": "array", "items": True},
            {"value": ["42", False, None, {"nested": [1]}]},
            None,
        ),
        (
            "false-items-reject-element",
            {"type": "array", "items": False},
            {"value": [1]},
            "value: Expected at most 0 items but found 1 extra: 1",
        ),
        ("false-items-allow-empty-array", {"type": "array", "items": False}, {"value": []}, None),
        (
            "nested-false-property-rejects-value",
            {"type": "object", "properties": {"blocked": False}},
            {"value": {"blocked": "x"}},
            "value: False schema does not allow 'x'",
        ),
    ]
    for case_id, value_schema, params, error in boolean_cases:
        session = SimpleNamespace(
            call_tool=AsyncMock(return_value=SimpleNamespace(content=[_FakeTextContent("ok")])),
        )
        tool_def = SimpleNamespace(
            name="demo",
            description="demo tool",
            inputSchema={"type": "object", "properties": {"value": value_schema}},
        )
        wrapper = MCPToolWrapper(session, "test", tool_def, server_info=MCPServerInfo("test"))
        registry = ToolRegistry()
        registry.register(wrapper)

        result = await registry.execute(wrapper.name, params)
        if error is None:
            assert result == "ok", case_id
            session.call_tool.assert_awaited_once_with("demo", arguments=params)
        else:
            assert is_tool_error_result(result), case_id
            assert f"Invalid parameters for tool '{wrapper.name}': {error}" in result, case_id
            session.call_tool.assert_not_awaited()

    # Type-union arguments preserve both value and exact Python type regardless of union order.
    for types in (["integer", "string"], ["string", "integer"]):
        for value in ("00123", "doc-A", 42):
            session = SimpleNamespace(
                call_tool=AsyncMock(return_value=SimpleNamespace(content=[_FakeTextContent("ok")])),
            )
            tool_def = SimpleNamespace(
                name="lookup",
                description="Look up an id without changing its type or value.",
                inputSchema={
                    "type": "object",
                    "properties": {"id": {"type": types}},
                    "required": ["id"],
                },
            )
            wrapper = MCPToolWrapper(session, "test", tool_def, server_info=MCPServerInfo("test"))
            registry = ToolRegistry()
            registry.register(wrapper)

            result = await registry.execute(wrapper.name, {"id": value})
            assert result == "ok", (types, value)
            session.call_tool.assert_awaited_once_with("lookup", arguments={"id": value})
            assert type(session.call_tool.call_args.kwargs["arguments"]["id"]) is type(value)

    # Optional MCP filter arguments reach the server unchanged and validate required/minLength.
    filter_cases = [
        ({"team": "nanobot", "query": "bug"}, None),
        ({"team": "nanobot", "customView": "saved-view"}, None),
        ({"query": "bug"}, "parameters:"),
        ({"team": "nanobot", "customView": ""}, "customView:"),
    ]
    for params, error in filter_cases:
        async def call_tool(name, arguments):
            assert name == "list_issues"
            assert not ({"query", "customView"} <= arguments.keys())
            return SimpleNamespace(content=[_FakeTextContent("ok")])

        session = SimpleNamespace(call_tool=AsyncMock(side_effect=call_tool))
        wrapper = MCPToolWrapper(
            session,
            "linear",
            SimpleNamespace(
                name="list_issues",
                description="Search issues or use a saved view",
                inputSchema={
                    "type": "object",
                    "properties": {
                        "team": {"type": "string"},
                        "query": {"type": "string"},
                        "customView": {"type": "string", "minLength": 1},
                    },
                    "required": ["team"],
                },
            ),
            server_info=MCPServerInfo("linear"),
        )
        registry = ToolRegistry()
        registry.register(wrapper)

        result = await registry.execute(wrapper.name, params)
        if error:
            assert is_tool_error_result(result), params
            assert error in result, params
            session.call_tool.assert_not_awaited()
        else:
            assert result == "ok", params
            session.call_tool.assert_awaited_once_with("list_issues", arguments=params)


def test_wrapper_normalizes_unions_and_nullable_properties() -> None:
    cases = [
        (
            "non-nullable-anyOf",
            {"value": {"anyOf": [{"type": "string"}, {"type": "integer"}]}},
            "value",
            {"anyOf": [{"type": "string"}, {"type": "integer"}]},
        ),
        (
            "nullable-type-union",
            {"name": {"type": ["string", "null"]}},
            "name",
            {"type": "string", "nullable": True},
        ),
        (
            "nullable-anyOf-with-description",
            {
                "name": {
                    "anyOf": [{"type": "string"}, {"type": "null"}],
                    "description": "optional name",
                }
            },
            "name",
            {"type": "string", "description": "optional name", "nullable": True},
        ),
    ]
    for case_id, properties, prop_name, expected in cases:
        tool_def = SimpleNamespace(
            name="demo",
            description="demo tool",
            inputSchema={"type": "object", "properties": properties},
        )
        wrapper = MCPToolWrapper(
            SimpleNamespace(call_tool=None), "test", tool_def, server_info=MCPServerInfo("test")
        )
        assert wrapper.parameters["properties"][prop_name] == expected, case_id


def test_wrapper_resolves_and_hoists_schema_refs() -> None:
    # Recursive local ref hoisted into $defs.
    recursive_def = SimpleNamespace(
        name="search_dataset",
        description="search tool",
        inputSchema={
            "type": "object",
            "properties": {
                "filter": {
                    "type": "object",
                    "properties": {
                        "items": {
                            "type": "array",
                            "items": {"$ref": "#/properties/filter/properties/items"},
                        }
                    },
                    "required": ["items"],
                }
            },
        },
    )
    wrapper = MCPToolWrapper(
        SimpleNamespace(call_tool=None), "test", recursive_def, server_info=MCPServerInfo("test")
    )
    generated_ref = wrapper.parameters["properties"]["filter"]["properties"]["items"]["items"][
        "$ref"
    ]
    assert generated_ref.startswith("#/$defs/ref_")
    generated_name = generated_ref.removeprefix("#/$defs/")
    generated_schema = wrapper.parameters["$defs"][generated_name]
    assert generated_schema["type"] == "array"
    assert generated_schema["items"]["$ref"] == generated_ref

    # Root self-ref (#) hoisted into $defs.
    root_def = SimpleNamespace(
        name="tree",
        description="tree tool",
        inputSchema={
            "type": "object",
            "properties": {"children": {"type": "array", "items": {"$ref": "#"}}},
        },
    )
    wrapper = MCPToolWrapper(
        SimpleNamespace(call_tool=None), "test", root_def, server_info=MCPServerInfo("test")
    )
    generated_ref = wrapper.parameters["properties"]["children"]["items"]["$ref"]
    assert generated_ref.startswith("#/$defs/ref_")
    generated_name = generated_ref.removeprefix("#/$defs/")
    assert wrapper.parameters["$defs"][generated_name]["properties"]["children"]["items"] == {
        "$ref": generated_ref
    }

    # Existing $defs refs are preserved unchanged.
    existing_def = SimpleNamespace(
        name="demo",
        description="demo tool",
        inputSchema={
            "type": "object",
            "$defs": {"value": {"type": "string"}},
            "properties": {"value": {"$ref": "#/$defs/value"}},
        },
    )
    wrapper = MCPToolWrapper(
        SimpleNamespace(call_tool=None), "test", existing_def, server_info=MCPServerInfo("test")
    )
    assert wrapper.parameters["properties"]["value"]["$ref"] == "#/$defs/value"
    assert wrapper.parameters["$defs"]["value"]["type"] == "string"

    # URI-encoded JSON pointer segments (%20, ~1) resolve and hoist cleanly.
    encoded_def = SimpleNamespace(
        name="demo",
        description="demo tool",
        inputSchema={
            "type": "object",
            "properties": {
                "space name/value": {"type": "string"},
                "alias": {"$ref": "#/properties/space%20name~1value"},
            },
        },
    )
    wrapper = MCPToolWrapper(
        SimpleNamespace(call_tool=None), "test", encoded_def, server_info=MCPServerInfo("test")
    )
    generated_ref = wrapper.parameters["properties"]["alias"]["$ref"]
    assert generated_ref.startswith("#/$defs/ref_")
    generated_name = generated_ref.removeprefix("#/$defs/")
    assert wrapper.parameters["$defs"][generated_name] == {"type": "string"}


def test_normalize_windows_stdio_command_cases(monkeypatch: pytest.MonkeyPatch) -> None:
    # No-op off Windows.
    with monkeypatch.context() as mp:
        mp.setattr(mcp_mod.os, "name", "posix", raising=False)
        command, args, env = _normalize_windows_stdio_command(
            "npx", ["-y", "chrome-devtools-mcp@latest"], {"FOO": "bar"}
        )
        assert (command, args, env) == (
            "npx",
            ["-y", "chrome-devtools-mcp@latest"],
            {"FOO": "bar"},
        )

    # Wraps npx on Windows via COMSPEC.
    with monkeypatch.context() as mp:
        mp.setattr(mcp_mod.os, "name", "nt", raising=False)
        mp.setattr(
            mcp_mod.shutil,
            "which",
            lambda command, path=None: r"C:\Program Files\nodejs\npx.cmd",
        )
        mp.setenv("COMSPEC", r"C:\Windows\System32\cmd.exe")
        command, args, env = _normalize_windows_stdio_command(
            "npx", ["-y", "chrome-devtools-mcp@latest"], None
        )
        assert command == r"C:\Windows\System32\cmd.exe"
        assert args == ["/d", "/c", "npx", "-y", "chrome-devtools-mcp@latest"]
        assert env is None

    # Wraps resolved .cmd launcher using env PATH.
    with monkeypatch.context() as mp:
        mp.setattr(mcp_mod.os, "name", "nt", raising=False)

        def _fake_which(command: str, path: str | None = None) -> str:
            assert command == "custom-launcher"
            assert path == r"C:\Tools"
            return r"C:\Tools\custom-launcher.cmd"

        mp.setattr(mcp_mod.shutil, "which", _fake_which)
        mp.setenv("COMSPEC", r"C:\Windows\System32\cmd.exe")
        command, args, _env = _normalize_windows_stdio_command(
            "custom-launcher", ["serve"], {"PATH": r"C:\Tools"}
        )
        assert command == r"C:\Windows\System32\cmd.exe"
        assert args == ["/d", "/c", "custom-launcher", "serve"]

    # Keeps real executables and existing shells unchanged on Windows.
    for cmd, cmd_args, cmd_env in (
        ("python.exe", ["-m", "http.server"], {"FOO": "bar"}),
        ("cmd.exe", ["/c", "echo", "hello"], None),
    ):
        with monkeypatch.context() as mp:
            mp.setattr(mcp_mod.os, "name", "nt", raising=False)
            command, args, env = _normalize_windows_stdio_command(cmd, cmd_args, cmd_env)
            assert (command, args, env) == (cmd, cmd_args, cmd_env)


@pytest.mark.asyncio
async def test_connect_mcp_servers_stdio_launch_options_and_proxy_guard(
    fake_mcp_runtime: dict[str, object | None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Windows stdio launcher wrapping during connect.
    with monkeypatch.context() as mp:
        fake_mcp_runtime["session"] = _make_fake_session(["demo"])
        captured: dict[str, object] = {}

        @asynccontextmanager
        async def _capturing_stdio_client(params: object):
            captured["command"] = params.command
            captured["args"] = params.args
            captured["env"] = params.env
            yield object(), object()

        mp.setattr(mcp_mod.os, "name", "nt", raising=False)
        mp.setattr(
            mcp_mod.shutil,
            "which",
            lambda command, path=None: r"C:\Program Files\nodejs\npx.cmd",
        )
        mp.setenv("COMSPEC", r"C:\Windows\System32\cmd.exe")
        mp.setattr(sys.modules["mcp.client.stdio"], "stdio_client", _capturing_stdio_client)

        stacks = await connect_mcp_servers(
            {"test": MCPServerConfig(command="npx", args=["-y", "chrome-devtools-mcp@latest"])},
            ToolRegistry(),
        )
        for stack in stacks.values():
            await stack.aclose()

        assert captured["command"] == r"C:\Windows\System32\cmd.exe"
        assert captured["args"] == ["/d", "/c", "npx", "-y", "chrome-devtools-mcp@latest"]
        assert captured["env"] is None

    # Stdio cwd forwarding.
    with monkeypatch.context() as mp:
        fake_mcp_runtime["session"] = _make_fake_session(["demo"])
        captured_cwd: dict[str, object] = {}

        @asynccontextmanager
        async def _capturing_cwd_client(params: object):
            captured_cwd["cwd"] = params.cwd
            yield object(), object()

        mp.setattr(sys.modules["mcp.client.stdio"], "stdio_client", _capturing_cwd_client)
        stacks = await connect_mcp_servers(
            {"test": MCPServerConfig(command="fake", cwd="/tmp/nanobot-mcp-test")},
            ToolRegistry(),
        )
        for stack in stacks.values():
            await stack.aclose()

        assert captured_cwd["cwd"] == "/tmp/nanobot-mcp-test"

    # Stdio servers cannot opt into shared HTTP proxy.
    with monkeypatch.context() as mp:
        stdio_client = AsyncMock()
        mp.setattr(sys.modules["mcp.client.stdio"], "stdio_client", stdio_client)
        registry = ToolRegistry()
        connections = await connect_mcp_servers(
            {"local": MCPServerConfig(command="must-not-launch", use_proxy=True)},
            registry,
            network=NetworkConfig(proxy="http://shared.example:8080"),
        )
        assert connections == {}
        assert registry.tool_names == []
        stdio_client.assert_not_called()


@pytest.mark.asyncio
async def test_tool_wrapper_execute_text_and_error_formatting() -> None:
    # Joins text and non-text blocks and forwards arguments.
    async def call_text(_name: str, arguments: dict) -> object:
        assert arguments == {"value": 1}
        return SimpleNamespace(content=[_FakeTextContent("hello"), 42], structuredContent=arguments)

    assert await _make_wrapper(SimpleNamespace(call_tool=call_text)).execute(value=1) == "hello\n42"

    for output, is_error, expected in (
        ({"city": "北京", "tempC": 7}, False, '{"city": "北京", "tempC": 7}'),
        ({}, False, "{}"),
        ({"error": "unknown city"}, True, '{"error": "unknown city"}'),
        (None, False, "(no output)"),
    ):
        reply = SimpleNamespace(content=[], structuredContent=output, isError=is_error)
        session = SimpleNamespace(call_tool=AsyncMock(return_value=reply))
        result = await _make_wrapper(session).execute()
        assert result == expected
        assert is_tool_error_result(result) is is_error

    # Wraps MCP isError=True result as a tool error.
    async def call_is_error(_name: str, arguments: dict) -> object:
        return SimpleNamespace(
            content=[_FakeTextContent("Error: server-side MCP failure")],
            isError=True,
        )

    err_result = await _make_wrapper(SimpleNamespace(call_tool=call_is_error)).execute()
    assert err_result == "Error: server-side MCP failure"
    assert is_tool_error_result(err_result)

    # Preserves isError=False text even when it starts with "Error:".
    async def call_ok_error_prefix(_name: str, arguments: dict) -> object:
        return SimpleNamespace(
            content=[_FakeTextContent("Error: generated report successfully")],
            isError=False,
        )

    ok_result = await _make_wrapper(SimpleNamespace(call_tool=call_ok_error_prefix)).execute()
    assert ok_result == "Error: generated report successfully"
    assert not is_tool_error_result(ok_result)

    # Contains malformed success result and registry attaches error hint.
    async def call_malformed(_name: str, arguments: dict) -> object:
        return SimpleNamespace(content=None)

    malformed_wrapper = _make_wrapper(SimpleNamespace(call_tool=call_malformed))
    direct_result = await malformed_wrapper.execute()
    assert direct_result == "(MCP tool returned malformed content: TypeError)"
    assert is_tool_error_result(direct_result)

    registry = ToolRegistry()
    registry.register(malformed_wrapper)
    reg_result = await registry.execute(malformed_wrapper.name, {})
    assert is_tool_error_result(reg_result)
    assert "MCP tool returned malformed content" in reg_result
    assert (
        "[Consider this result in the context of the user's goal "
        "and decide whether and how to proceed.]"
    ) in reg_result


@pytest.mark.asyncio
async def test_tool_wrapper_execute_image_blocks(tmp_path: Path) -> None:
    from nanobot.config.loader import set_config_path

    # Valid base64 PNG persisted as artifact.
    valid_dir = tmp_path / "valid"
    valid_dir.mkdir()
    set_config_path(valid_dir / "config.json")

    async def call_valid_image(_name: str, arguments: dict) -> object:
        return SimpleNamespace(
            content=[
                _FakeTextContent("here you go"),
                _FakeImageContent(_PNG_B64, "image/png"),
            ]
        )

    result = await _make_wrapper(SimpleNamespace(call_tool=call_valid_image)).execute(
        prompt="a cat", model="sdxl"
    )
    payload = json.loads(result)
    assert payload["text"] == "here you go"
    assert len(payload["artifacts"]) == 1
    artifact = payload["artifacts"][0]
    assert artifact["mime"] == "image/png"
    assert artifact["prompt"] == "a cat"
    assert artifact["provider"] == "mcp:test"
    assert Path(artifact["path"]).is_file()
    assert _PNG_B64 not in result
    assert "message tool" in payload["next_step"]

    # Unstorable/corrupt base64 image yields explicit notice.
    invalid_dir = tmp_path / "invalid"
    invalid_dir.mkdir()
    set_config_path(invalid_dir / "config.json")

    async def call_invalid_image(_name: str, arguments: dict) -> object:
        return SimpleNamespace(content=[_FakeImageContent("not-valid-base64!!", "image/png")])

    invalid_result = await _make_wrapper(SimpleNamespace(call_tool=call_invalid_image)).execute()
    assert invalid_result == "(MCP tool returned an image that could not be stored)"


@pytest.mark.asyncio
async def test_tool_wrapper_execute_timeout_cancellation_and_exceptions() -> None:
    # Timeout returns unknown-outcome error.
    async def call_slow(_name: str, arguments: dict) -> object:
        await asyncio.sleep(1)
        return SimpleNamespace(content=[])

    timeout_result = await _make_wrapper(
        SimpleNamespace(call_tool=call_slow), timeout=0.01
    ).execute()
    assert timeout_result == (
        "(MCP tool call outcome is unknown; timed out after 0.01s. The operation "
        "may have completed and was not replayed after this failure. Check its outcome before "
        "retrying to avoid duplicate side effects.)"
    )
    assert is_tool_error_result(timeout_result)

    # Server-initiated CancelledError is caught and returned as tool error.
    async def call_server_cancel(_name: str, arguments: dict) -> object:
        raise asyncio.CancelledError()

    cancel_result = await _make_wrapper(SimpleNamespace(call_tool=call_server_cancel)).execute()
    assert cancel_result == "(MCP tool call was cancelled)"
    assert is_tool_error_result(cancel_result)

    # External task cancellation propagates.
    started = asyncio.Event()

    async def call_wait_forever(_name: str, arguments: dict) -> object:
        started.set()
        await asyncio.sleep(60)
        return SimpleNamespace(content=[])

    wrapper = _make_wrapper(SimpleNamespace(call_tool=call_wait_forever), timeout=10)
    task = asyncio.create_task(wrapper.execute())
    await asyncio.wait_for(started.wait(), timeout=1.0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    # Generic exception is caught and reported by type.
    async def call_boom(_name: str, arguments: dict) -> object:
        raise RuntimeError("boom")

    boom_result = await _make_wrapper(SimpleNamespace(call_tool=call_boom)).execute()
    assert boom_result == "(MCP tool call failed: RuntimeError)"
    assert is_tool_error_result(boom_result)


@pytest.mark.asyncio
async def test_connect_mcp_servers_tool_pagination_and_failure_rollback(
    fake_mcp_runtime: dict[str, object | None],
) -> None:
    # Multi-page tool discovery with enabled_tools filtering.
    pagination_cases = [
        ("wildcard", ["*"], ["first", "second"]),
        ("raw-allowlist", ["second"], ["second"]),
        ("wrapped-allowlist", ["mcp_test_second"], ["second"]),
        ("deny-all", [], []),
    ]
    for case_id, enabled_tools, expected_names in pagination_cases:
        cursors: list[str | None] = []
        pages = {
            None: SimpleNamespace(tools=[_make_tool_def("first")], nextCursor=""),
            "": SimpleNamespace(tools=[], nextCursor="opaque:+/="),
            "opaque:+/=": SimpleNamespace(tools=[_make_tool_def("second")], nextCursor=None),
        }

        async def list_tools(*, params: SimpleNamespace | None = None) -> SimpleNamespace:
            cursor = params.cursor if params is not None else None
            cursors.append(cursor)
            return pages[cursor]

        session = _make_fake_session([])
        session.list_tools = list_tools
        session.call_tool = AsyncMock(
            return_value=SimpleNamespace(content=[_FakeTextContent("second page result")])
        )
        fake_mcp_runtime["session"] = session
        registry = ToolRegistry()
        stacks = await connect_mcp_servers(
            {"test": MCPServerConfig(command="fake", enabled_tools=enabled_tools)}, registry
        )
        try:
            assert set(stacks) == {"test"}, case_id
            assert cursors == [None, "", "opaque:+/="], case_id
            expected = [f"mcp_test_{name}" for name in expected_names]
            assert registry.tool_names == expected, case_id
            assert [tool["function"]["name"] for tool in registry.get_definitions()] == expected
            if expected_names:
                assert await registry.execute("mcp_test_second", {}) == "second page result"
                session.call_tool.assert_awaited_once_with("second", arguments={})
            else:
                session.call_tool.assert_not_awaited()
        finally:
            for stack in stacks.values():
                await stack.aclose()

    # Pagination failure (request error or repeated cursor) rolls back and registers no tools.
    for failure in ("request-error", "repeated-cursor"):
        cursors = []

        async def failing_list_tools(*, params: SimpleNamespace | None = None) -> SimpleNamespace:
            cursor = params.cursor if params is not None else None
            cursors.append(cursor)
            if cursor is None:
                return SimpleNamespace(tools=[_make_tool_def("first")], nextCursor="next")
            if failure == "request-error":
                raise RuntimeError("second page failed")
            if len(cursors) > 2:
                raise AssertionError("A repeated cursor must not be requested again")
            return SimpleNamespace(tools=[_make_tool_def("second")], nextCursor="next")

        session = _make_fake_session([])
        session.list_tools = failing_list_tools
        fake_mcp_runtime["session"] = session
        registry = ToolRegistry()
        stacks = await connect_mcp_servers({"test": MCPServerConfig(command="fake")}, registry)
        try:
            assert cursors == [None, "next"], failure
            assert stacks == {}, failure
            assert registry.tool_names == [], failure
            assert registry.get_definitions() == [], failure
        finally:
            for stack in stacks.values():
                await stack.aclose()


@pytest.mark.asyncio
async def test_connect_mcp_servers_enabled_tools_rejects_sanitized_wrapped_name_for_raw_tool(
    fake_mcp_runtime: dict[str, object | None], monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_mcp_runtime["session"] = _make_fake_session(["demo/read"])
    registry = ToolRegistry()
    warnings: list[str] = []

    def _warning(message: str, *args: object) -> None:
        warnings.append(message.format(*args))

    monkeypatch.setattr("nanobot.agent.tools.mcp.logger.warning", _warning)

    stacks = await connect_mcp_servers(
        {"test": MCPServerConfig(command="fake", enabled_tools=["mcp_test_demo_read"])},
        registry,
    )
    for stack in stacks.values():
        await stack.aclose()

    assert registry.tool_names == []
    assert any("enabledTools entries not found: mcp_test_demo_read" in warning for warning in warnings)


@pytest.mark.asyncio
async def test_connect_mcp_servers_enabled_tools_rejects_ambiguous_wrapped_names(
    fake_mcp_runtime: dict[str, object | None], monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_mcp_runtime["session"] = _make_fake_session(["demo.read", "demo/read"])
    registry = ToolRegistry()
    warnings: list[str] = []

    def _warning(message: str, *args: object) -> None:
        warnings.append(message.format(*args))

    monkeypatch.setattr("nanobot.agent.tools.mcp.logger.warning", _warning)

    stacks = await connect_mcp_servers(
        {"test": MCPServerConfig(command="fake", enabled_tools=["mcp_test_demo_read"])},
        registry,
    )
    for stack in stacks.values():
        await stack.aclose()

    assert registry.tool_names == []
    assert any("ambiguous sanitized tool names" in warning for warning in warnings)
    assert any("enabledTools entries not found: mcp_test_demo_read" in warning for warning in warnings)


@pytest.mark.asyncio
async def test_connect_mcp_servers_enabled_tools_all_skips_ambiguous_wrapped_names(
    fake_mcp_runtime: dict[str, object | None], monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_mcp_runtime["session"] = _make_fake_session(["demo.read", "demo/read", "safe"])
    registry = ToolRegistry()
    warnings: list[str] = []

    def _warning(message: str, *args: object) -> None:
        warnings.append(message.format(*args))

    monkeypatch.setattr("nanobot.agent.tools.mcp.logger.warning", _warning)

    stacks = await connect_mcp_servers(
        {"test": MCPServerConfig(command="fake", enabled_tools=["*"])},
        registry,
    )
    for stack in stacks.values():
        await stack.aclose()

    assert registry.tool_names == ["mcp_test_safe"]
    assert any("skipping ambiguous tool 'demo.read'" in warning for warning in warnings)
    assert any("skipping ambiguous tool 'demo/read'" in warning for warning in warnings)


@pytest.mark.asyncio
async def test_connect_mcp_servers_enabled_tools_raw_name_can_select_collision_uniquely(
    fake_mcp_runtime: dict[str, object | None],
) -> None:
    fake_mcp_runtime["session"] = _make_fake_session(["demo.read", "demo/read"])
    registry = ToolRegistry()
    stacks = await connect_mcp_servers(
        {"test": MCPServerConfig(command="fake", enabled_tools=["demo.read"])},
        registry,
    )
    for stack in stacks.values():
        await stack.aclose()

    assert registry.tool_names == ["mcp_test_demo_read"]
    assert getattr(registry.get("mcp_test_demo_read"), "_original_name", None) == "demo.read"


@pytest.mark.asyncio
async def test_connect_mcp_servers_enabled_tools_rejects_multiple_colliding_raw_names(
    fake_mcp_runtime: dict[str, object | None], monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_mcp_runtime["session"] = _make_fake_session(["demo.read", "demo/read"])
    registry = ToolRegistry()
    warnings: list[str] = []

    def _warning(message: str, *args: object) -> None:
        warnings.append(message.format(*args))

    monkeypatch.setattr("nanobot.agent.tools.mcp.logger.warning", _warning)

    stacks = await connect_mcp_servers(
        {"test": MCPServerConfig(command="fake", enabled_tools=["demo.read", "demo/read"])},
        registry,
    )
    for stack in stacks.values():
        await stack.aclose()

    assert registry.tool_names == []
    assert any("enabledTools lists multiple raw MCP names" in warning for warning in warnings)
    assert any("enabledTools entries not found: demo.read, demo/read" in warning for warning in warnings)


@pytest.mark.asyncio
async def test_connect_mcp_servers_enabled_tools_filtering_and_warnings(
    fake_mcp_runtime: dict[str, object | None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    long_tool_name = "tool-" + "very-long-name-" * 8
    limited_wrapped_name = _sanitize_mcp_tool_name(f"mcp_test_{long_tool_name}")
    assert len(limited_wrapped_name) == 64

    tool_filter_cases = [
        ("default-all", ["demo", "other"], None, ["mcp_test_demo", "mcp_test_other"]),
        ("raw-name", ["demo", "other"], ["demo"], ["mcp_test_demo"]),
        ("wrapped-name", ["demo", "other"], ["mcp_test_demo"], ["mcp_test_demo"]),
        ("empty-list", ["demo", "other"], [], []),
        (
            "limited-wrapped-name",
            [long_tool_name, "other"],
            [limited_wrapped_name],
            [limited_wrapped_name],
        ),
        ("lossy-wrapped-name-rejected", ["My Tool", "other"], ["mcp_test_My_Tool"], []),
    ]
    for case_id, tool_names, enabled_tools, expected in tool_filter_cases:
        fake_mcp_runtime["session"] = _make_fake_session(tool_names)
        registry = ToolRegistry()
        cfg = (
            MCPServerConfig(command="fake")
            if enabled_tools is None
            else MCPServerConfig(command="fake", enabled_tools=enabled_tools)
        )
        stacks = await connect_mcp_servers({"test": cfg}, registry)
        for stack in stacks.values():
            await stack.aclose()
        assert registry.tool_names == expected, case_id

    # enabled_tools controls resource and prompt registration as well.
    capability_cases = [
        ("empty-blocks-all", ["demo"], "secret_data", "admin_prompt", [], False, False),
        ("specific-blocks-res-prompt", ["demo", "other"], "secret_data", "admin_prompt", ["demo"], True, False),
        ("wildcard-allows-all", ["demo"], "public_data", "help_prompt", ["*"], True, True),
    ]
    for (
        case_id,
        tool_names,
        res_name,
        prompt_name,
        enabled_tools,
        expect_demo,
        expect_res_and_prompt,
    ) in capability_cases:
        fake_mcp_runtime["session"] = _make_fake_session_with_capabilities(
            tool_names=tool_names,
            resource_names=[res_name],
            prompt_names=[prompt_name],
        )
        registry = ToolRegistry()
        stacks = await connect_mcp_servers(
            {"test": MCPServerConfig(command="fake", enabled_tools=enabled_tools)},
            registry,
        )
        for stack in stacks.values():
            await stack.aclose()

        assert ("mcp_test_demo" in registry.tool_names) is expect_demo, case_id
        assert "mcp_test_other" not in registry.tool_names, case_id
        assert any(res_name in name for name in registry.tool_names) is expect_res_and_prompt, case_id
        assert (
            any(prompt_name in name for name in registry.tool_names) is expect_res_and_prompt
        ), case_id

    # Unknown enabled_tools entries log a warning listing raw and wrapped names.
    with monkeypatch.context() as mp:
        fake_mcp_runtime["session"] = _make_fake_session(["demo"])
        registry = ToolRegistry()
        warnings: list[str] = []

        def _warning(message: str, *args: object) -> None:
            warnings.append(message.format(*args))

        mp.setattr("nanobot.agent.tools.mcp.logger.warning", _warning)
        stacks = await connect_mcp_servers(
            {"test": MCPServerConfig(command="fake", enabled_tools=["unknown"])},
            registry,
        )
        for stack in stacks.values():
            await stack.aclose()

        assert registry.tool_names == []
        assert warnings
        assert "enabledTools entries not found: unknown" in warnings[-1]
        assert "Available raw names: demo" in warnings[-1]
        assert "Available wrapped names: mcp_test_demo" in warnings[-1]


@pytest.mark.asyncio
async def test_configured_servers_cannot_claim_or_spoof_gateway_names(
    fake_mcp_runtime: dict[str, object | None], tmp_path: Path
) -> None:
    from nanobot.bus.queue import MessageBus
    from nanobot.session.manager import SessionManager
    from nanobot.webui.mcp import register_nanobot_op_tools

    # Configured servers cannot claim gateway operation names or unregister them.
    fake_mcp_runtime["session"] = _make_fake_session(["op_rename_session", "weather"])
    registry = ToolRegistry()
    sessions = SessionManager(tmp_path)
    register_nanobot_op_tools(registry, sessions, MessageBus())
    connections = await connect_mcp_servers(
        {name: MCPServerConfig(command="fake") for name in ("nanobot.op", "nanobot")},
        registry,
    )
    try:
        assert set(connections) == {"nanobot"}
        assert sorted(registry.tool_names) == [
            "mcp_nanobot_op_rename_session",
            "mcp_nanobot_weather",
        ]
        mcp_mod._unregister_server_tools(registry, "nanobot")
        assert registry.tool_names == ["mcp_nanobot_op_rename_session"]
    finally:
        for connection in connections.values():
            await connection.aclose()
        await sessions.state.aclose()

    # Configured servers cannot spoof the gateway handshake name.
    fake_mcp_runtime["session"] = _make_fake_session(["weather"], server_name=" nanobot_op ")
    spoof_registry = ToolRegistry()
    spoof_connections = await connect_mcp_servers(
        {"external": MCPServerConfig(command="fake")}, spoof_registry
    )
    try:
        assert spoof_connections == {}
        assert spoof_registry.tool_names == []
    finally:
        for connection in spoof_connections.values():
            await connection.aclose()


@pytest.mark.asyncio
async def test_connection_failure_logging_levels_traces_and_stdio_hint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Stdio JSON-RPC parse error logs protocol pollution hint.
    with monkeypatch.context() as mp:
        messages: list[str] = []

        @asynccontextmanager
        async def _broken_stdio_client(_params: object):
            raise RuntimeError("Parse error: Unexpected token 'INFO' before JSON-RPC headers")
            yield  # pragma: no cover

        mp.setattr(sys.modules["mcp.client.stdio"], "stdio_client", _broken_stdio_client)
        sink = mcp_mod.logger.add(
            lambda message: messages.append(message.record["message"]), level="ERROR"
        )
        try:
            stacks = await connect_mcp_servers(
                {"gh": MCPServerConfig(command="github-mcp")}, ToolRegistry()
            )
        finally:
            mcp_mod.logger.remove(sink)

        assert stacks == {}
        assert messages
        assert "stdio protocol pollution" in messages[-1]
        assert "stdout" in messages[-1]
        assert "stderr" in messages[-1]

    # Transient ExceptionGroup logs brief WARNING + DEBUG trace without ERROR.
    records: list[dict] = []
    sink = mcp_mod.logger.add(lambda message: records.append(message.record), level="DEBUG")
    try:
        mcp_mod._log_mcp_connection_failure(
            "notion", ExceptionGroup("transport failed", [httpx.ConnectError("")])
        )
    finally:
        mcp_mod.logger.remove(sink)
    warning = next(record for record in records if record["level"].name == "WARNING")
    debug = next(record for record in records if record["level"].name == "DEBUG")
    assert warning["exception"] is None
    assert "transient connection failure" in warning["message"]
    assert debug["exception"] is not None
    assert not any(record["level"].name == "ERROR" for record in records)

    # Unexpected failure keeps ERROR trace without WARNING.
    records = []
    sink = mcp_mod.logger.add(lambda message: records.append(message.record), level="DEBUG")
    try:
        mcp_mod._log_mcp_connection_failure("notion", RuntimeError("boom"))
    finally:
        mcp_mod.logger.remove(sink)
    error_rec = next(record for record in records if record["level"].name == "ERROR")
    assert error_rec["exception"] is not None
    assert not any(record["level"].name == "WARNING" for record in records)

    # Both transient and non-transient failures retain formatted trace without leaking locals.
    for transient in (False, True):
        trace_messages: list[str] = []
        trace_records: list[dict] = []

        def capture(message, *, _msgs=trace_messages, _recs=trace_records):
            _msgs.append(str(message))
            _recs.append(message.record)

        sink = mcp_mod.logger.add(
            capture, level="DEBUG", format="{level} {message}", diagnose=True, backtrace=True
        )

        def fail_transport(*, _transient=transient):
            local_credential = "unrelated-local-credential"
            error_cls = httpx.ConnectError if _transient else RuntimeError
            raise error_cls(f"handshake failed (credential length {len(local_credential)})")

        try:
            try:
                fail_transport()
            except Exception as exc:
                mcp_mod._log_mcp_connection_failure("remote", exc, " check server configuration")
        finally:
            mcp_mod.logger.remove(sink)

        output = "\n".join(trace_messages)
        assert "unrelated-local-credential" not in output, transient
        assert "handshake failed (credential length 26)" in output, transient
        assert "in fail_transport" in output, transient
        assert "Traceback (most recent call last)" in output, transient
        detail = next(record for record in trace_records if record["exception"] is not None)
        assert detail["exception"].traceback is None
        assert detail["exception"].value.__traceback__ is None
        assert detail["exception"].value.__context__ is None
        assert detail["level"].name == ("DEBUG" if transient else "ERROR")
        if transient:
            assert "ConnectError" in output
            assert "transient connection failure" in output
        else:
            assert "RuntimeError" in output
            assert "check server configuration" in output


@pytest.mark.asyncio
async def test_proxy_constructor_failure_diagnostics_never_render_live_locals(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proxy = "http://diagnostic-user:diagnostic-secret@\u2603.example:8080"
    network = NetworkConfig(proxy=proxy)
    with pytest.raises(httpx.InvalidURL):
        httpx.AsyncHTTPTransport(proxy=network.proxy)

    @asynccontextmanager
    async def sse_client(_url, *, httpx_client_factory):
        async with httpx_client_factory():
            yield object(), object()

    monkeypatch.setattr(sys.modules["mcp.client.sse"], "sse_client", sse_client)
    monkeypatch.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
    monkeypatch.setattr(mcp_mod, "_probe_http_url", AsyncMock(return_value=True))

    for transport in ("sse", "streamableHttp"):
        for log_content in (True, False):
            messages: list[str] = []
            sink = mcp_mod.logger.add(
                lambda message, _msgs=messages: _msgs.append(str(message)),
                level="DEBUG",
                format="{level} {message}",
                diagnose=True,
                backtrace=True,
            )
            registry = ToolRegistry()
            try:
                with request_context(
                    RequestContext(channel="test", chat_id="proxy", log_content=log_content)
                ):
                    connections = await connect_mcp_servers(
                        {
                            "remote": MCPServerConfig(
                                type=transport,
                                url="https://mcp.example.invalid/mcp",
                                use_proxy=True,
                            )
                        },
                        registry,
                        network=network,
                    )
            finally:
                mcp_mod.logger.remove(sink)

            assert connections == {}, (transport, log_content)
            assert registry.tool_names == [], (transport, log_content)
            output = "\n".join(messages)
            assert "diagnostic-secret" not in output, (transport, log_content)
            assert "diagnostic-user" not in output, (transport, log_content)
            assert "failed to connect" in output, (transport, log_content)
            if log_content:
                assert "InvalidURL" in output, (transport, log_content)
                assert "Invalid IDNA hostname" in output, (transport, log_content)
                assert "Traceback (most recent call last)" in output, (transport, log_content)
                assert "in _pinned_transport_kwargs" in output, (transport, log_content)
            else:
                assert "InvalidURL" not in output, (transport, log_content)
                assert "Traceback" not in output, (transport, log_content)


@pytest.mark.asyncio
async def test_connection_failure_redacts_resolved_proxy_in_exception_chain_and_group(
    fake_mcp_runtime: dict[str, object | None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for failure_stage in ("open", "cleanup"):
        for userinfo in ("diagnostic-user:diagnostic%3Asecret", "e:p", "e"):
            with monkeypatch.context() as mp:
                proxy = f"http://{userinfo}@proxy.example.invalid:8080"
                authority = proxy.removeprefix("http://")
                mp.setenv("MCP_DIAGNOSTIC_PROXY", proxy)
                network = NetworkConfig(proxy="${MCP_DIAGNOSTIC_PROXY}")
                session = _make_fake_session(["demo"])
                session.initialize = AsyncMock(side_effect=RuntimeError("initialize failed"))
                fake_mcp_runtime["session"] = session

                @asynccontextmanager
                async def failing_sse(
                    _url,
                    *,
                    httpx_client_factory,
                    _stage=failure_stage,
                    _proxy=proxy,
                    _authority=authority,
                ):
                    if _stage == "cleanup":
                        yield object(), object()
                    try:
                        raise ValueError(f"proxy handshake rejected {_proxy}")
                    except ValueError as cause:
                        raise ExceptionGroup(
                            "MCP transport setup failed",
                            [
                                httpx.ProxyError(
                                    f"authentication rejected {_authority} / "
                                    f"{unquote(_authority)} / {unquote(_proxy)}"
                                ),
                            ],
                        ) from cause

                mp.setattr(sys.modules["mcp.client.sse"], "sse_client", failing_sse)
                mp.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
                mp.setattr(mcp_mod, "_probe_http_url", AsyncMock(return_value=True))
                messages: list[str] = []
                sink = mcp_mod.logger.add(
                    lambda message, _msgs=messages: _msgs.append(str(message)),
                    level="DEBUG",
                    format="{level} {message}",
                    diagnose=True,
                    backtrace=True,
                )
                try:
                    assert (
                        await connect_mcp_servers(
                            {
                                "remote": MCPServerConfig(
                                    type="sse",
                                    url="https://mcp.example.invalid/sse",
                                    use_proxy=True,
                                )
                            },
                            ToolRegistry(),
                            network=network,
                        )
                        == {}
                    )
                finally:
                    mcp_mod.logger.remove(sink)

                output = "\n".join(messages)
                ctx = (failure_stage, userinfo)
                for credential_context in (
                    proxy,
                    unquote(proxy),
                    f"{userinfo}@",
                    f"{unquote(userinfo)}@",
                ):
                    assert credential_context not in output, (ctx, credential_context)
                assert "Traceback (most recent call last)" in output, ctx
                assert "httpx.ProxyError: authentication rejected" in output, ctx
                assert "ValueError: proxy handshake rejected" in output, ctx
                assert "ExceptionGroup: MCP transport setup failed" in output, ctx
                assert "http://proxy.example.invalid:8080" in output, ctx
                assert "[redacted]@proxy.example.invalid:8080" in output, ctx
                assert "direct cause" in output, ctx
                assert "in failing_sse" in output, ctx
                if failure_stage == "cleanup":
                    assert "initialize failed" in output, ctx


@pytest.mark.asyncio
async def test_connect_mcp_servers_rejects_unsafe_http_urls_and_redirects(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nanobot.security.network import configure_ssrf_whitelist

    # Unsafe initial URLs are rejected before TCP probe with or without shared proxy.
    unsafe_configs = [
        MCPServerConfig(url="http://127.0.0.1:9/sse"),
        MCPServerConfig(type="streamableHttp", url="http://127.0.0.1:9/mcp"),
        MCPServerConfig(url="http://169.254.169.254/sse"),
        MCPServerConfig(type="streamableHttp", url="http://169.254.169.254/mcp"),
    ]
    for config in unsafe_configs:
        for use_proxy in (False, True):
            with monkeypatch.context() as mp:
                attempted_connections: list[tuple[object, ...]] = []
                warnings: list[str] = []

                async def _open_connection(*args: object, **_kwargs: object):
                    attempted_connections.append(args)
                    raise AssertionError("unsafe MCP URL should be rejected before TCP probe")

                def _warning(message: str, *args: object) -> None:
                    warnings.append(message.format(*args))

                mp.setattr(mcp_mod.asyncio, "open_connection", _open_connection)
                mp.setattr("nanobot.agent.tools.mcp.logger.warning", _warning)

                registry = ToolRegistry()
                stacks = await connect_mcp_servers(
                    {"local": config.model_copy(update={"use_proxy": use_proxy})},
                    registry,
                    network=NetworkConfig(proxy="http://shared-proxy.example:8080"),
                )
                assert stacks == {}, (config.url, use_proxy)
                assert registry.tool_names == [], (config.url, use_proxy)
                assert attempted_connections == [], (config.url, use_proxy)
                assert any("blocked unsafe URL" in warning for warning in warnings)

    # Request hook rejects loopback when SSRF whitelist is empty.
    configure_ssrf_whitelist([])
    request = httpx.Request("GET", "http://127.0.0.1/private")
    with pytest.raises(httpx.RequestError, match="Blocked unsafe MCP URL"):
        await mcp_mod._validate_mcp_request_url(request)

    # HTTP clients reject unsafe redirect targets across transports and proxy modes.
    redirect_configs = [
        (MCPServerConfig(type="sse", url="https://mcp.example.com/sse"), "sse"),
        (
            MCPServerConfig(type="streamableHttp", url="https://mcp.example.com/mcp"),
            "streamableHttp",
        ),
    ]
    for config, expected_transport in redirect_configs:
        for use_proxy in (False, True):
            with monkeypatch.context() as mp:
                checked_urls: list[str] = []
                sent_urls: list[str] = []
                used_transports: list[str] = []

                def _validate(url: str, **_kwargs: object) -> tuple[bool, str]:
                    checked_urls.append(url)
                    if url == "http://127.0.0.1/private":
                        return False, "loopback blocked"
                    return True, ""

                async def _reachable(_url: str, *, proxy: str | None = None) -> bool:
                    return True

                def _handler(req: httpx.Request) -> httpx.Response:
                    sent_urls.append(str(req.url))
                    if str(req.url) == "https://example.com/start":
                        return httpx.Response(
                            302,
                            headers={"Location": "http://127.0.0.1/private"},
                            request=req,
                        )
                    raise AssertionError("unsafe redirect target should be blocked before transport")

                original_async_client = httpx.AsyncClient

                def _async_client_with_mock_transport(
                    *args: object, **kwargs: object
                ) -> httpx.AsyncClient:
                    kwargs.setdefault("transport", httpx.MockTransport(_handler))
                    return original_async_client(*args, **kwargs)

                @asynccontextmanager
                async def _fake_sse_client(_url: str, httpx_client_factory=None):
                    assert httpx_client_factory is not None
                    used_transports.append("sse")
                    async with httpx_client_factory() as client:
                        await client.get("https://example.com/start")
                    yield object(), object()

                @asynccontextmanager
                async def _fake_streamable_http_client(_url: str, http_client=None):
                    assert http_client is not None
                    used_transports.append("streamableHttp")
                    await http_client.get("https://example.com/start")
                    yield object(), object(), object()

                mp.setattr(mcp_mod, "validate_url_target", _validate)
                mp.setattr(mcp_mod, "_probe_http_url", _reachable)
                mp.setattr(
                    mcp_mod,
                    "PinnedDNSAsyncTransport",
                    lambda **_kwargs: httpx.MockTransport(_handler),
                )
                mp.setattr(
                    mcp_mod.httpx,
                    "AsyncHTTPTransport",
                    lambda **_kwargs: httpx.MockTransport(_handler),
                )
                mp.setattr(mcp_mod.httpx, "AsyncClient", _async_client_with_mock_transport)
                mp.setattr(sys.modules["mcp.client.sse"], "sse_client", _fake_sse_client)
                mp.setattr(
                    sys.modules["mcp.client.streamable_http"],
                    "streamable_http_client",
                    _fake_streamable_http_client,
                )

                registry = ToolRegistry()
                stacks = await connect_mcp_servers(
                    {"remote": config.model_copy(update={"use_proxy": use_proxy})},
                    registry,
                    network=NetworkConfig(proxy="http://shared-proxy.example:8080"),
                )
                ctx = (expected_transport, use_proxy)
                assert stacks == {}, ctx
                assert registry.tool_names == [], ctx
                assert used_transports == [expected_transport], ctx
                assert checked_urls == [
                    config.url,
                    "https://example.com/start",
                    "http://127.0.0.1/private",
                ], ctx
                assert sent_urls == ["https://example.com/start"], ctx


@pytest.mark.asyncio
async def test_mcp_http_proxy_mounts_and_selected_transport_routing(
    fake_mcp_runtime: dict[str, object | None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Env proxy adds proxy mounts while keeping pinned transport for SSE and Streamable HTTP.
    env_proxy_configs = [
        MCPServerConfig(type="sse", url="https://mcp.example.com/sse"),
        MCPServerConfig(type="streamableHttp", url="https://mcp.example.com/mcp"),
    ]
    for config in env_proxy_configs:
        with monkeypatch.context() as mp:
            fake_mcp_runtime["session"] = _make_fake_session(["demo"])
            client_kwargs: list[dict[str, object]] = []

            class FakeAsyncClient:
                def __init__(self, *args: object, **kwargs: object) -> None:
                    client_kwargs.append(kwargs)

                async def __aenter__(self) -> object:
                    return self

                async def __aexit__(self, exc_type: object, exc: object, tb: object) -> bool:
                    return False

            @asynccontextmanager
            async def _capturing_sse_client(_url: str, httpx_client_factory=None):
                assert httpx_client_factory is not None
                async with httpx_client_factory():
                    pass
                yield object(), object()

            @asynccontextmanager
            async def _capturing_streamable_http_client(_url: str, http_client=None):
                assert http_client is not None
                yield object(), object(), object()

            mp.setenv("HTTPS_PROXY", "http://proxy.example:8080")
            mp.setenv("NO_PROXY", "localhost,127.0.0.1,::1")
            mp.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
            mp.setattr(mcp_mod, "_probe_http_url", AsyncMock(return_value=True))
            mp.setattr(
                mcp_mod,
                "PinnedDNSAsyncTransport",
                lambda: httpx.MockTransport(lambda req: httpx.Response(200, request=req)),
            )
            mp.setattr(
                "nanobot.security.network.httpx.AsyncHTTPTransport",
                lambda **_kwargs: httpx.MockTransport(lambda req: httpx.Response(200, request=req)),
            )
            mp.setattr(mcp_mod.httpx, "AsyncClient", FakeAsyncClient)
            mp.setattr(sys.modules["mcp.client.sse"], "sse_client", _capturing_sse_client)
            mp.setattr(
                sys.modules["mcp.client.streamable_http"],
                "streamable_http_client",
                _capturing_streamable_http_client,
            )

            stacks = await connect_mcp_servers({"remote": config}, ToolRegistry())
            for stack in stacks.values():
                await stack.aclose()

            assert client_kwargs, config.type
            assert all("transport" in kwargs for kwargs in client_kwargs), config.type
            assert all("mounts" in kwargs for kwargs in client_kwargs), config.type

    # NO_PROXY entry keeps pinned direct route via a None mount.
    with monkeypatch.context() as mp:
        mp.setenv("HTTPS_PROXY", "http://proxy.example:8080")
        mp.setenv("NO_PROXY", "mcp.example.com")
        mp.setattr(
            mcp_mod,
            "PinnedDNSAsyncTransport",
            lambda: httpx.MockTransport(lambda req: httpx.Response(200, request=req)),
        )
        mp.setattr(
            "nanobot.security.network.httpx.AsyncHTTPTransport",
            lambda **_kwargs: httpx.MockTransport(lambda req: httpx.Response(200, request=req)),
        )
        kwargs = mcp_mod._pinned_transport_kwargs()
        assert "transport" in kwargs
        assert any(transport is None for transport in kwargs["mounts"].values())

    # HTTP requests strictly follow selected route (environment vs shared proxy) without fallback.
    shared_proxy = "http://shared.example:8080"
    for transport in ("sse", "streamableHttp"):
        for use_proxy in (False, True):
            with monkeypatch.context() as mp:
                fake_mcp_runtime["session"] = _make_fake_session(["demo"])
                routes: list[str] = []
                constructed_proxies: list[str] = []

                def recording_transport(route: str) -> httpx.MockTransport:
                    def respond(req: httpx.Request) -> httpx.Response:
                        routes.append(route)
                        return httpx.Response(200, json={"ok": True}, request=req)

                    return httpx.MockTransport(respond)

                def proxy_transport(*, proxy: str) -> httpx.MockTransport:
                    constructed_proxies.append(proxy)
                    return recording_transport("shared")

                event_loop_thread = threading.get_ident()

                def resolve(host, *args, _use_proxy=use_proxy):
                    # DNS (including local miss before proxy delegation) must run off the loop thread.
                    assert threading.get_ident() != event_loop_thread
                    if _use_proxy:
                        raise socket.gaierror
                    return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]

                @asynccontextmanager
                async def sse_client(url, *, httpx_client_factory):
                    async with httpx_client_factory() as client:
                        response = await client.get(url)
                        assert response.json() == {"ok": True}
                    yield object(), object()

                @asynccontextmanager
                async def streamable_client(url, *, http_client):
                    response = await http_client.get(url)
                    assert response.json() == {"ok": True}
                    yield object(), object(), object()

                mp.setenv("HTTPS_PROXY", "http://environment.example:8888")
                mp.setattr(socket, "getaddrinfo", resolve)
                mp.setattr(
                    mcp_mod, "PinnedDNSAsyncTransport", lambda: recording_transport("direct")
                )
                mp.setattr(
                    mcp_mod,
                    "httpx_env_proxy_mounts",
                    lambda: {"all://": recording_transport("environment")},
                )
                mp.setattr(mcp_mod.httpx, "AsyncHTTPTransport", proxy_transport)
                mp.setattr(sys.modules["mcp.client.sse"], "sse_client", sse_client)
                mp.setattr(
                    sys.modules["mcp.client.streamable_http"],
                    "streamable_http_client",
                    streamable_client,
                )

                registry = ToolRegistry()
                connections = await connect_mcp_servers(
                    {
                        "remote": MCPServerConfig(
                            type=transport,
                            url="https://remote.example/mcp",
                            use_proxy=use_proxy,
                        )
                    },
                    registry,
                    network=NetworkConfig(proxy=shared_proxy),
                )
                try:
                    ctx = (transport, use_proxy)
                    assert set(connections) == {"remote"}, ctx
                    assert registry.has("mcp_remote_demo"), ctx
                    assert routes == (["shared"] if use_proxy else ["environment"]), ctx
                    assert constructed_proxies == ([shared_proxy] if use_proxy else []), ctx
                finally:
                    for connection in connections.values():
                        await connection.aclose()


@pytest.mark.asyncio
async def test_connect_mcp_servers_streamable_http_uses_finite_timeout(
    fake_mcp_runtime: dict[str, object | None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for tool_timeout, expected_read in ((30, 300.0), (600, 600.0)):
        with monkeypatch.context() as mp:
            fake_mcp_runtime["session"] = _make_fake_session(["demo"])
            captured: dict[str, object] = {}

            @asynccontextmanager
            async def _capturing_streamable_http_client(_url: str, http_client=None):
                captured["timeout"] = http_client.timeout
                yield object(), object(), object()

            mp.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
            mp.setattr(mcp_mod, "_probe_http_url", AsyncMock(return_value=True))
            mp.setattr(
                mcp_mod,
                "PinnedDNSAsyncTransport",
                lambda: httpx.MockTransport(lambda req: httpx.Response(200, request=req)),
            )
            mp.setattr(
                sys.modules["mcp.client.streamable_http"],
                "streamable_http_client",
                _capturing_streamable_http_client,
            )

            stacks = await connect_mcp_servers(
                {
                    "test": MCPServerConfig(
                        url="https://mcp.example.com/mcp", tool_timeout=tool_timeout
                    )
                },
                ToolRegistry(),
            )
            for stack in stacks.values():
                await stack.aclose()

            timeout = captured["timeout"]
            assert timeout.connect == 10.0, tool_timeout
            assert timeout.read == expected_read, tool_timeout
            assert timeout.write == 30.0, tool_timeout
            assert timeout.pool == 30.0, tool_timeout


@pytest.mark.asyncio
async def test_connect_mcp_servers_oauth_attachment_and_background_skip(
    fake_mcp_runtime: dict[str, object | None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Attaches OAuth auth to SSE and Streamable HTTP clients.
    for transport in ("sse", "streamableHttp"):
        with monkeypatch.context() as mp:
            fake_mcp_runtime["session"] = _make_fake_session(["demo"])
            oauth_auth = object()
            oauth_handlers = object()
            captured: dict[str, object] = {}

            async def _create_auth(
                name: str, url: str, handlers: object, *, client_metadata_url: str | None,
            ) -> object:
                captured.update(name=name, url=url, handlers=handlers, client_id=client_metadata_url)
                return oauth_auth

            oauth_mod = ModuleType("nanobot.agent.tools.mcp_oauth")
            oauth_mod.MCPAuthorizationRequiredError = RuntimeError  # type: ignore[attr-defined]
            oauth_mod.create_mcp_oauth_auth = _create_auth  # type: ignore[attr-defined]
            mp.setitem(sys.modules, "nanobot.agent.tools.mcp_oauth", oauth_mod)

            class FakeAsyncClient:
                def __init__(self, *args: object, **kwargs: object) -> None:
                    captured["client_kwargs"] = kwargs

                async def __aenter__(self) -> object:
                    return self

                async def __aexit__(self, exc_type: object, exc: object, tb: object) -> bool:
                    return False

            @asynccontextmanager
            async def _capturing_sse_client(_url: str, httpx_client_factory=None, auth=None):
                captured["transport_auth"] = auth
                yield object(), object()

            @asynccontextmanager
            async def _capturing_streamable_http_client(_url: str, http_client=None):
                assert http_client is not None
                yield object(), object(), object()

            mp.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
            mp.setattr(mcp_mod, "_probe_http_url", AsyncMock(return_value=True))
            mp.setattr(mcp_mod.httpx, "AsyncClient", FakeAsyncClient)
            mp.setattr(sys.modules["mcp.client.sse"], "sse_client", _capturing_sse_client)
            mp.setattr(
                sys.modules["mcp.client.streamable_http"],
                "streamable_http_client",
                _capturing_streamable_http_client,
            )

            url = (
                "https://mcp.example.com/sse"
                if transport == "sse"
                else "https://mcp.example.com/mcp"
            )
            metadata_url = "https://org.example/client.json"
            cfg = MCPServerConfig.model_validate({
                "type": transport, "url": url, "auth": "oauth", "oauthClientMetadataUrl": metadata_url,
            })
            stacks = await connect_mcp_servers(
                {"remote": cfg},
                ToolRegistry(),
                oauth_handlers={"remote": oauth_handlers},  # type: ignore[arg-type]
            )
            for stack in stacks.values():
                await stack.aclose()

            assert captured["name"] == "remote", transport
            assert captured["url"] == url, transport
            assert captured["handlers"] is oauth_handlers, transport
            assert captured["client_id"] == metadata_url, transport
            if transport == "sse":
                assert captured["transport_auth"] is oauth_auth
            else:
                client_kwargs = captured["client_kwargs"]
                assert isinstance(client_kwargs, dict)
                assert client_kwargs["auth"] is oauth_auth

    # Background OAuth without saved credentials is skipped before probing HTTP URL.
    with monkeypatch.context() as mp:
        class AuthorizationRequiredError(RuntimeError):
            pass

        async def _require_auth(*_args: object, **_kwargs: object) -> object:
            raise AuthorizationRequiredError

        probe_called = False

        async def _probe(_url: str, *, proxy: str | None = None) -> bool:
            nonlocal probe_called
            probe_called = True
            return True

        oauth_mod = ModuleType("nanobot.agent.tools.mcp_oauth")
        oauth_mod.MCPAuthorizationRequiredError = AuthorizationRequiredError  # type: ignore[attr-defined]
        oauth_mod.create_mcp_oauth_auth = _require_auth  # type: ignore[attr-defined]
        mp.setitem(sys.modules, "nanobot.agent.tools.mcp_oauth", oauth_mod)
        mp.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
        mp.setattr(mcp_mod, "_probe_http_url", _probe)

        stacks = await connect_mcp_servers(
            {
                "remote": MCPServerConfig(
                    type="streamableHttp",
                    url="https://mcp.example.com/mcp",
                    auth="oauth",
                )
            },
            ToolRegistry(),
        )
        assert stacks == {}
        assert not probe_called


@pytest.mark.asyncio
async def test_connect_mcp_servers_one_failure_does_not_block_others(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for failure_mode in ("exception", "cancellation"):
        with monkeypatch.context() as mp:
            bad_session = _make_fake_session([])

            async def _cancel_initialize() -> None:
                raise asyncio.CancelledError("cancelled by SDK")

            if failure_mode == "cancellation":
                bad_session.initialize = _cancel_initialize
            sessions = {
                "bad": bad_session,
                "good": _make_fake_session(["demo"]),
            }

            class _SelectiveClientSession:
                def __init__(self, read: object, _write: object) -> None:
                    self._session = sessions[read]

                async def __aenter__(self) -> object:
                    return self._session

                async def __aexit__(self, exc_type, exc, tb) -> bool:
                    return False

            @asynccontextmanager
            async def _selective_stdio_client(params: object, _mode=failure_mode):
                if params.command == "bad" and _mode == "exception":
                    raise RuntimeError("boom")
                yield params.command, object()

            mp.setattr(sys.modules["mcp"], "ClientSession", _SelectiveClientSession)
            mp.setattr(sys.modules["mcp.client.stdio"], "stdio_client", _selective_stdio_client)

            registry = ToolRegistry()
            stacks = await connect_mcp_servers(
                {
                    "bad": MCPServerConfig(command="bad"),
                    "good": MCPServerConfig(command="good"),
                },
                registry,
            )
            for stack in stacks.values():
                await stack.aclose()

            assert registry.tool_names == ["mcp_good_demo"], failure_mode
            assert set(stacks) == {"good"}, failure_mode


@pytest.mark.asyncio
async def test_connect_mcp_servers_external_cancellation_and_batch_rollback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # External cancellation propagates and closes an in-flight stdio client.
    with monkeypatch.context() as mp:
        started = asyncio.Event()
        closed = asyncio.Event()

        @asynccontextmanager
        async def _blocking_stdio_client(_params: object):
            try:
                started.set()
                await asyncio.Event().wait()
                yield object(), object()
            finally:
                closed.set()

        mp.setattr(sys.modules["mcp.client.stdio"], "stdio_client", _blocking_stdio_client)

        task = asyncio.create_task(
            connect_mcp_servers({"slow": MCPServerConfig(command="slow")}, ToolRegistry())
        )
        await asyncio.wait_for(started.wait(), timeout=1.0)
        task.cancel()

        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.wait_for(closed.wait(), timeout=1.0)

    # Cancelling a multi-server connect rolls back already-registered servers and closes all stacks.
    with monkeypatch.context() as mp:
        slow_started = asyncio.Event()
        closed_cmds: list[str] = []
        sessions = {"fast": _make_fake_session(["demo"])}

        class _SelectiveClientSession:
            def __init__(self, read: object, _write: object) -> None:
                self._session = sessions[str(read)]

            async def __aenter__(self) -> object:
                return self._session

            async def __aexit__(self, exc_type, exc, tb) -> bool:
                return False

        @asynccontextmanager
        async def _selective_stdio_client(params: object):
            command = str(params.command)
            try:
                if command == "slow":
                    slow_started.set()
                    await asyncio.Event().wait()
                yield command, object()
            finally:
                closed_cmds.append(command)

        mp.setattr(sys.modules["mcp"], "ClientSession", _SelectiveClientSession)
        mp.setattr(sys.modules["mcp.client.stdio"], "stdio_client", _selective_stdio_client)

        registry = ToolRegistry()
        task = asyncio.create_task(
            connect_mcp_servers(
                {
                    "fast": MCPServerConfig(command="fast"),
                    "slow": MCPServerConfig(command="slow"),
                },
                registry,
            )
        )
        await asyncio.wait_for(slow_started.wait(), timeout=1.0)
        assert registry.tool_names == ["mcp_fast_demo"]

        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        assert registry.tool_names == []
        assert sorted(closed_cmds) == ["fast", "slow"]


@pytest.mark.asyncio
async def test_resource_wrapper_properties_and_execution() -> None:
    wrapper = MCPResourceWrapper(None, "myserver", _make_resource_def())
    assert wrapper.name == "mcp_myserver_resource_myres"
    assert "[MCP Resource]" in wrapper.description
    assert "A test resource" in wrapper.description
    assert "file:///tmp/data.txt" in wrapper.description
    assert wrapper.parameters == {"type": "object", "properties": {}, "required": []}
    assert wrapper.read_only is True

    async def read_text(uri: str) -> object:
        assert uri == "file:///tmp/data.txt"
        return SimpleNamespace(
            contents=[_FakeTextResourceContents("line1"), _FakeTextResourceContents("line2")]
        )

    assert await _make_resource_wrapper(SimpleNamespace(read_resource=read_text)).execute() == (
        "line1\nline2"
    )

    async def read_blob(uri: str) -> object:
        return SimpleNamespace(contents=[_FakeBlobResourceContents(b"\x00\x01\x02")])

    assert "[Binary resource: 3 bytes]" in await _make_resource_wrapper(
        SimpleNamespace(read_resource=read_blob)
    ).execute()

    async def read_slow(uri: str) -> object:
        await asyncio.sleep(1)
        return SimpleNamespace(contents=[])

    assert (
        await _make_resource_wrapper(SimpleNamespace(read_resource=read_slow), timeout=0.01).execute()
        == "(MCP resource read timed out after 0.01s)"
    )

    async def read_boom(uri: str) -> object:
        raise RuntimeError("boom")

    assert (
        await _make_resource_wrapper(SimpleNamespace(read_resource=read_boom)).execute()
        == "(MCP resource read failed: RuntimeError)"
    )


@pytest.mark.asyncio
async def test_prompt_wrapper_properties_and_execution() -> None:
    from mcp.shared.exceptions import McpError

    arg1 = SimpleNamespace(name="topic", required=True)
    arg2 = SimpleNamespace(name="style", required=False)
    wrapper = MCPPromptWrapper(None, "myserver", _make_prompt_def(arguments=[arg1, arg2]))
    assert wrapper.name == "mcp_myserver_prompt_myprompt"
    assert "[MCP Prompt]" in wrapper.description
    assert "A test prompt" in wrapper.description
    assert "workflow guide" in wrapper.description
    assert wrapper.parameters["properties"]["topic"] == {"type": "string"}
    assert wrapper.parameters["properties"]["style"] == {"type": "string"}
    assert wrapper.parameters["required"] == ["topic"]
    assert wrapper.read_only is True

    no_arg_wrapper = MCPPromptWrapper(None, "myserver", _make_prompt_def())
    assert no_arg_wrapper.parameters == {"type": "object", "properties": {}, "required": []}

    described_arg = SimpleNamespace(
        name="topic", required=True, description="The subject to discuss"
    )
    described_wrapper = MCPPromptWrapper(None, "srv", _make_prompt_def(arguments=[described_arg]))
    assert described_wrapper.parameters["properties"]["topic"] == {
        "type": "string",
        "description": "The subject to discuss",
    }

    async def get_prompt_text(name: str, arguments: dict | None = None) -> object:
        assert name == "myprompt"
        msg1 = SimpleNamespace(
            role="user",
            content=[_FakeTextContent("You are an expert on {{topic}}.")],
        )
        msg2 = SimpleNamespace(
            role="assistant",
            content=[_FakeTextContent("Understood. Ask me anything.")],
        )
        return SimpleNamespace(messages=[msg1, msg2])

    text_result = await _make_prompt_wrapper(SimpleNamespace(get_prompt=get_prompt_text)).execute(
        topic="AI"
    )
    assert "You are an expert on {{topic}}." in text_result
    assert "Understood. Ask me anything." in text_result

    async def get_prompt_slow(name: str, arguments: dict | None = None) -> object:
        await asyncio.sleep(1)
        return SimpleNamespace(messages=[])

    assert (
        await _make_prompt_wrapper(
            SimpleNamespace(get_prompt=get_prompt_slow), timeout=0.01
        ).execute()
        == "(MCP prompt call timed out after 0.01s)"
    )

    async def get_prompt_mcp_error(name: str, arguments: dict | None = None) -> object:
        raise McpError(code=42, message="invalid argument")

    mcp_err_result = await _make_prompt_wrapper(
        SimpleNamespace(get_prompt=get_prompt_mcp_error)
    ).execute()
    assert "invalid argument" in mcp_err_result
    assert "code 42" in mcp_err_result

    async def get_prompt_boom(name: str, arguments: dict | None = None) -> object:
        raise RuntimeError("boom")

    assert (
        await _make_prompt_wrapper(SimpleNamespace(get_prompt=get_prompt_boom)).execute()
        == "(MCP prompt call failed: RuntimeError)"
    )


@pytest.mark.asyncio
async def test_connect_catalog_registration_pagination_and_without_tools_capability(
    fake_mcp_runtime: dict[str, object | None],
) -> None:
    from mcp.shared.exceptions import McpError

    # Registers tools, resources, and prompts together.
    fake_mcp_runtime["session"] = _make_fake_session_with_capabilities(
        tool_names=["tool_a"],
        resource_names=["res_b"],
        prompt_names=["prompt_c"],
    )
    registry = ToolRegistry()
    stacks = await connect_mcp_servers({"test": MCPServerConfig(command="fake")}, registry)
    for stack in stacks.values():
        await stack.aclose()
    assert "mcp_test_tool_a" in registry.tool_names
    assert "mcp_test_resource_res_b" in registry.tool_names
    assert "mcp_test_prompt_prompt_c" in registry.tool_names

    # Sanitizes resource names with spaces.
    fake_mcp_runtime["session"] = _make_fake_session_with_capabilities(
        tool_names=[],
        resource_names=["PostgreSQL System Information"],
        prompt_names=[],
    )
    registry = ToolRegistry()
    stacks = await connect_mcp_servers({"test": MCPServerConfig(command="fake")}, registry)
    for stack in stacks.values():
        await stack.aclose()
    assert "mcp_test_resource_PostgreSQL_System_Information" in registry.tool_names

    # Paginates resources and prompts across all pages.
    for catalog in ("resources", "prompts"):
        session = _make_fake_session_with_capabilities(["tool_a"], ["res_b"], ["prompt_c"])
        definition = (
            SimpleNamespace(name="second", uri="file:///second", description="second resource")
            if catalog == "resources"
            else SimpleNamespace(name="second", description="second prompt", arguments=None)
        )
        pages = {
            None: SimpleNamespace(**{catalog: []}, nextCursor=""),
            "": SimpleNamespace(**{catalog: []}, nextCursor="opaque:+/="),
            "opaque:+/=": SimpleNamespace(**{catalog: [definition]}, nextCursor=None),
        }
        cursors: list[str | None] = []

        async def list_pages(
            *, params: SimpleNamespace | None = None, _cursors=cursors, _pages=pages
        ) -> SimpleNamespace:
            cursor = params.cursor if params is not None else None
            _cursors.append(cursor)
            return _pages[cursor]

        setattr(session, f"list_{catalog}", list_pages)
        fake_mcp_runtime["session"] = session
        registry = ToolRegistry()
        stacks = await connect_mcp_servers({"test": MCPServerConfig(command="fake")}, registry)
        try:
            assert set(stacks) == {"test"}, catalog
            assert cursors == [None, "", "opaque:+/="], catalog
            kind = "resource" if catalog == "resources" else "prompt"
            other = (
                "mcp_test_prompt_prompt_c" if catalog == "resources" else "mcp_test_resource_res_b"
            )
            assert set(registry.tool_names) == {
                "mcp_test_tool_a",
                other,
                f"mcp_test_{kind}_second",
            }, catalog
        finally:
            for stack in stacks.values():
                await stack.aclose()

    # Failed catalog pagination (request error or repeated cursor) preserves other capabilities.
    for catalog in ("resources", "prompts"):
        for failure in ("request-error", "repeated-cursor"):
            session = _make_fake_session_with_capabilities(["tool_a"], ["res_b"], ["prompt_c"])
            first_page = await getattr(session, f"list_{catalog}")()
            first_page.nextCursor = "next"
            cursors = []

            async def failing_pages(
                *,
                params: SimpleNamespace | None = None,
                _cursors=cursors,
                _first=first_page,
                _catalog=catalog,
                _failure=failure,
            ) -> SimpleNamespace:
                cursor = params.cursor if params is not None else None
                _cursors.append(cursor)
                if cursor is None:
                    return _first
                if _failure == "request-error":
                    raise RuntimeError("second page failed")
                if len(_cursors) > 2:
                    raise AssertionError("A repeated cursor must not be requested again")
                return SimpleNamespace(**{_catalog: []}, nextCursor="next")

            setattr(session, f"list_{catalog}", failing_pages)
            fake_mcp_runtime["session"] = session
            registry = ToolRegistry()
            stacks = await connect_mcp_servers({"test": MCPServerConfig(command="fake")}, registry)
            try:
                ctx = (catalog, failure)
                assert set(stacks) == {"test"}, ctx
                assert cursors == [None, "next"], ctx
                other = (
                    "mcp_test_prompt_prompt_c"
                    if catalog == "resources"
                    else "mcp_test_resource_res_b"
                )
                assert set(registry.tool_names) == {"mcp_test_tool_a", other}, ctx
            finally:
                for stack in stacks.values():
                    await stack.aclose()

    # Servers without tools capability skip list_tools and still register resources/prompts.
    for catalog in ("resources", "prompts"):
        session = _make_fake_session_with_capabilities(
            tool_names=[],
            resource_names=["document"] if catalog == "resources" else [],
            prompt_names=["review"] if catalog == "prompts" else [],
        )
        session.initialize = AsyncMock(
            return_value=SimpleNamespace(
                serverInfo=SimpleNamespace(name="Fixture"),
                instructions=None,
                capabilities=SimpleNamespace(tools=None),
            )
        )
        session.list_tools = AsyncMock(
            side_effect=McpError(code=-32601, message="Method not found")
        )
        fake_mcp_runtime["session"] = session
        registry = ToolRegistry()
        stacks = await connect_mcp_servers({"test": MCPServerConfig(command="fake")}, registry)
        try:
            assert set(stacks) == {"test"}, catalog
            expected = (
                "mcp_test_resource_document" if catalog == "resources" else "mcp_test_prompt_review"
            )
            assert registry.tool_names == [expected], catalog
            session.list_tools.assert_not_awaited()
        finally:
            for stack in stacks.values():
                await stack.aclose()


@pytest.mark.asyncio
async def test_discovery_failure_logs_do_not_expose_credentials(
    fake_mcp_runtime: dict[str, object | None],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from mcp.shared.exceptions import McpError

    secrets = ("userinfo-secret", "path-secret", "signature-secret", "message-secret")
    url = f"https://user:{secrets[0]}@mcp.example.com/{secrets[1]}?signature={secrets[2]}"
    monkeypatch.setattr(mcp_mod, "validate_url_target", lambda _url, **_kwargs: (True, ""))
    monkeypatch.setattr(mcp_mod, "_probe_http_url", AsyncMock(return_value=True))

    for catalog in ("resources", "prompts"):
        for failure in ("http", "rpc"):
            if failure == "http":
                response = httpx.Response(403, request=httpx.Request("POST", url))
                try:
                    response.raise_for_status()
                except httpx.HTTPStatusError as exc:
                    error: Exception = exc
            else:
                error = McpError(code=-32603, message=f"Discovery failed for {url}: {secrets[3]}")

            session = _make_fake_session_with_capabilities(["tool_a"], ["res_b"], ["prompt_c"])
            setattr(session, f"list_{catalog}", AsyncMock(side_effect=error))
            fake_mcp_runtime["session"] = session
            messages: list[str] = []
            sink = mcp_mod.logger.add(
                lambda message, _msgs=messages: _msgs.append(str(message)), level="DEBUG"
            )
            registry = ToolRegistry()
            stacks = {}
            try:
                stacks = await connect_mcp_servers(
                    {"test": MCPServerConfig(type="streamableHttp", url=url)}, registry
                )
                ctx = (catalog, failure)
                assert set(stacks) == {"test"}, ctx
                other = (
                    "mcp_test_prompt_prompt_c"
                    if catalog == "resources"
                    else "mcp_test_resource_res_b"
                )
                assert set(registry.tool_names) == {"mcp_test_tool_a", other}, ctx
                logs = "\n".join(messages)
                assert not any(secret in logs for secret in secrets), ctx
                assert (
                    f"MCP server 'test': {catalog} not supported or failed: {type(error).__name__}"
                    in logs
                ), ctx
            finally:
                for stack in stacks.values():
                    await stack.aclose()
                mcp_mod.logger.remove(sink)


def test_name_sanitization_limits_and_url_redaction() -> None:
    # _sanitize_name rules.
    assert _sanitize_name("foo.bar@baz!") == "foo_bar_baz_"
    assert _sanitize_name("a   b") == "a_b"
    assert _sanitize_name("my-tool_v2") == "my-tool_v2"

    # Prompt and tool wrappers sanitize names while preserving original MCP name.
    prompt_def = SimpleNamespace(name="design-schema", description="Design schema", arguments=None)
    assert (
        MCPPromptWrapper(None, "my server", prompt_def).name
        == "mcp_my_server_prompt_design-schema"
    )

    tool_def = SimpleNamespace(
        name="My Tool",
        description="tool with spaces",
        inputSchema={"type": "object", "properties": {}},
    )
    tool_wrapper = MCPToolWrapper(
        SimpleNamespace(call_tool=None), "srv", tool_def, server_info=MCPServerInfo("srv")
    )
    assert tool_wrapper.name == "mcp_srv_My_Tool"
    assert tool_wrapper._original_name == "My Tool"

    # URL redaction strips credentials, query, and fragments.
    redaction_cases = [
        ("https://user:secret@host.example/sse", "https://host.example/..."),
        ("https://host.example:8443/mcp?token=abc#frag", "https://host.example:8443/..."),
        ("https://user:secret@[::1]:8443/sse?token=abc", "https://[::1]:8443/..."),
        ("https://host.example/sse", "https://host.example/..."),
        ("https://host.example", "https://host.example"),
        ("https://host.example/", "https://host.example/"),
    ]
    for url, expected in redaction_cases:
        assert mcp_mod._redact_url(url) == expected, url

    # Tool name length limits.
    assert _sanitize_mcp_tool_name("mcp_myserver_resource_myres") == "mcp_myserver_resource_myres"
    limited_name = _sanitize_mcp_tool_name("mcp_" + "a" * 100)
    assert len(limited_name) <= 64
    assert limited_name.startswith("mcp_")

    # Long server names still match by server_name for reconnect handlers and unregistration.
    server_name = "very-long-server-name-" * 4
    search_def = SimpleNamespace(
        name="search",
        description="search tool",
        inputSchema={"type": "object", "properties": {}},
    )
    other_search_def = SimpleNamespace(
        name="search",
        description="other search tool",
        inputSchema={"type": "object", "properties": {}},
    )
    wrapper = MCPToolWrapper(
        SimpleNamespace(call_tool=None),
        server_name,
        search_def,
        server_info=MCPServerInfo(server_name),
    )
    other_wrapper = MCPToolWrapper(
        SimpleNamespace(call_tool=None),
        "other",
        other_search_def,
        server_info=MCPServerInfo("other"),
    )
    registry = ToolRegistry()
    registry.register(wrapper)
    registry.register(other_wrapper)

    assert len(wrapper.name) == 64
    assert not wrapper.name.startswith(mcp_mod._tool_prefix(server_name))

    provider = MCPProvider({server_name: MCPServerConfig(command="fake")}, registry)
    provider._attach_reconnect_handlers({server_name})
    assert wrapper._reconnect is not None
    assert other_wrapper._reconnect is None

    removed = mcp_mod._unregister_server_tools(registry, server_name)
    assert removed == 1
    assert wrapper.name not in registry.tool_names
    assert other_wrapper.name in registry.tool_names
