from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import traceback
import urllib.parse
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Iterable, Mapping
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from functools import partial
from typing import TYPE_CHECKING, Any, Literal, Protocol, TypeVar, cast

import httpx
from loguru import logger

from nanobot.agent.tools.base import Schema, Tool, ToolResult
from nanobot.agent.tools.context import RequestContext, tool_log_content_allowed
from nanobot.agent.tools.mcp_metadata import (
    MCPIcon,
    MCPProxyEvidence,
    MCPRuntimeSnapshot,
    MCPServerInfo,
    mcp_connection_target,
    server_icons,
)
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.config.network import NetworkConfig
from nanobot.security.network import (
    PinnedDNSAsyncTransport,
    ProxyRoutes,
    resolve_url_target,
    validate_url_target,
)
from nanobot.utils.cancellation import task_is_cancelling

if TYPE_CHECKING:
    from mcp import ClientSession
    from mcp.types import Prompt, Resource
    from mcp.types import Tool as MCPToolDefinition

    from nanobot.agent.tools.mcp_oauth_contract import MCPOAuthHandlers
    from nanobot.config.schema import Config, MCPServerConfig

_TRANSIENT_EXC_NAMES: frozenset[str] = frozenset(("ClosedResourceError", "BrokenResourceError", "EndOfStream",
    "BrokenPipeError", "ConnectionResetError", "ConnectionRefusedError", "ConnectionAbortedError", "ConnectionError"))
_WINDOWS_SHELL_LAUNCHERS: frozenset[str] = frozenset(("npx", "npm", "pnpm", "yarn", "bunx"))
_HTTP_TIMEOUT = 30.0
_HTTP_READ_TIMEOUT = 300.0
_SANITIZE_RE = re.compile(r"_+")
_ReconnectCallback = Callable[[str, str, Tool], Awaitable[Tool | None]]
_MCPResultT = TypeVar("_MCPResultT")
_MCPItemT = TypeVar("_MCPItemT")
MCPServerLoader = Callable[[], tuple[Mapping[str, "MCPServerConfig"], NetworkConfig]]
MCPRuntimeStatus = Literal["connecting", "connected", "failed"]

class MCPConnection(Protocol):
    @property
    def active_target(self) -> str | None: ...

    @property
    def icons(self) -> list[MCPIcon]: ...

    async def aclose(self) -> None: ...

async def _close_mcp_connection(name: str, connection: MCPConnection) -> None:
    try:
        await connection.aclose()
    except asyncio.CancelledError:
        if task_is_cancelling():
            raise
        logger.debug("MCP server '{}' cleanup error (can be ignored)", name)
    except (RuntimeError, BaseExceptionGroup):
        logger.debug("MCP server '{}' cleanup error (can be ignored)", name)

async def _close_mcp_connections(connections: Mapping[str, MCPConnection]) -> None:
    cancellation: asyncio.CancelledError | None = None
    for name, connection in connections.items():
        try:
            await _close_mcp_connection(name, connection)
        except asyncio.CancelledError as exc:
            cancellation = cancellation or exc
    if cancellation is not None:
        raise cancellation

class _OwnedMCPConnection:
    def __init__(self, owner: asyncio.Task[None], close_requested: asyncio.Event, icons: list[MCPIcon],
        target: str) -> None:
        self._target = target
        self._icons = icons
        self._owner = owner
        self._close_requested = close_requested

    @property
    def active_target(self) -> str | None:
        return None if self._owner.done() or self._close_requested.is_set() else self._target

    @property
    def icons(self) -> list[MCPIcon]: return self._icons if self.active_target is not None else []

    async def aclose(self) -> None:
        self._close_requested.set()
        try:
            await asyncio.shield(self._owner)
        except asyncio.CancelledError:
            if not self._owner.cancelled():
                raise

def _is_malformed_mcp_progress_notification(message: Any) -> bool:
    envelope = getattr(message, "message", message)
    payload = getattr(envelope, "root", None) or envelope
    if _payload_value(payload, "method") != "notifications/progress":
        return False
    params = _payload_value(payload, "params")
    return not ("progressToken" in params if isinstance(params, Mapping)
        else hasattr(params, "progressToken") or hasattr(params, "progress_token"))

def _payload_value(payload: Any, key: str) -> Any:
    return cast(Mapping[str, Any], payload).get(key) if isinstance(payload, Mapping) else getattr(payload, key, None)

class _MalformedProgressNotificationFilter:
    def __init__(self, read_stream: Any, server_name: str) -> None:
        self._read_stream = read_stream
        self._server_name = server_name
        self._iterator: AsyncIterator[Any] | None = None

    async def __aenter__(self) -> "_MalformedProgressNotificationFilter":
        await self._read_stream.__aenter__()
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> Any:
        return await self._read_stream.__aexit__(exc_type, exc, tb)

    def __aiter__(self) -> "_MalformedProgressNotificationFilter":
        self._iterator = self._read_stream.__aiter__()
        return self

    async def __anext__(self) -> Any:
        if (iterator := self._iterator) is None:
            iterator = self._iterator = self._read_stream.__aiter__()
        while True:
            if _is_malformed_mcp_progress_notification(message := await anext(iterator)):
                logger.debug("MCP server '{}': dropped progress notification without progressToken", self._server_name)
                continue
            return message

    async def aclose(self) -> None:
        if (close := getattr(self._read_stream, 'aclose', None)) is not None:
            await close()

def _filter_malformed_mcp_progress_notifications(read_stream: Any, server_name: str) -> Any:
    return read_stream if not all((hasattr(read_stream, name) for name in ('__aenter__', '__aexit__', '__aiter__'))) else _MalformedProgressNotificationFilter(read_stream, server_name)

def _sanitize_name(name: str) -> str: return _SANITIZE_RE.sub("_", re.sub(r"[^a-zA-Z0-9_-]", "_", name))
NANOBOT_OP_SERVER = "nanobot_op"
_NANOBOT_OP_PREFIX = f"mcp_{NANOBOT_OP_SERVER}_"
_MAX_TOOL_NAME_LENGTH = 64
_MAX_TOOL_ICON_BYTES_PER_SERVER = 256 * 1024
_HASH_LENGTH = 8

def _sanitize_mcp_tool_name(name: str) -> str:
    sanitized = _sanitize_name(name)
    if len(sanitized) <= _MAX_TOOL_NAME_LENGTH:
        return sanitized
    digest = hashlib.sha1(sanitized.encode("utf-8")).hexdigest()[:_HASH_LENGTH]
    return f"{sanitized[:_MAX_TOOL_NAME_LENGTH - _HASH_LENGTH - 1]}_{digest}"

def _is_transient(exc: BaseException) -> bool: return type(exc).__name__ in _TRANSIENT_EXC_NAMES

def _is_transient_connection_failure(exc: BaseException) -> bool:
    if isinstance(exc, BaseExceptionGroup):
        group = cast(BaseExceptionGroup[BaseException], exc)
        return bool(group.exceptions) and all(_is_transient_connection_failure(nested) for nested in group.exceptions)
    return isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout)) or _is_transient(exc)

def _log_mcp_connection_failure(name: str, exc: BaseException, hint: str = "", *, proxy: str | None = None) -> None:
    exception: Exception | bool = False
    if tool_log_content_allowed():
        details = "".join(traceback.TracebackException.from_exception(exc, capture_locals=False).format())
        if proxy:
            for value in (proxy, urllib.parse.unquote(proxy)):
                details = details.replace(value, _redact_url(proxy))
            if userinfo := urllib.parse.urlsplit(proxy).netloc.rpartition('@')[0]:
                for value in (userinfo, urllib.parse.unquote(userinfo)):
                    details = details.replace(f"{value}@", "[redacted]@")
        # Passing live frames to Loguru with diagnose=True can print credentials from locals.
        exception = Exception("\n" + details.rstrip())
    if _is_transient_connection_failure(exc):
        logger.warning("MCP server '{}': transient connection failure", name)
        logger.opt(exception=exception).debug("MCP server '{}' transient connection failure details", name)
        return
    logger.opt(exception=exception).error("MCP server '{}': failed to connect: {}", name, hint)

def _is_session_terminated(exc: BaseException) -> bool:
    if _is_transient(exc):
        return True
    messages = [str(exc)]
    if (error := getattr(exc, 'error', None)) is not None:
        messages.append(str(getattr(error, "message", "")))
    return any(marker in message.lower() for marker in ("session terminated", "connection closed")
        for message in messages)

async def _probe_http_url(url: str, *, routes: ProxyRoutes | None = None) -> bool:
    parsed = urllib.parse.urlparse(url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    proxied = (routes or ProxyRoutes()).proxy_for(url) is not None
    ok, _, resolved_ips = await asyncio.to_thread(resolve_url_target, url, trust_remote_dns=proxied)
    if not ok:
        return False
    if proxied:
        return True
    for target_host in resolved_ips or (host,):
        try:
            _reader, writer = await asyncio.wait_for(asyncio.open_connection(target_host, port), timeout=3.0)
            writer.close()
            with suppress(OSError, asyncio.TimeoutError):
                await asyncio.wait_for(writer.wait_closed(), timeout=0.2)
            return True
        except (OSError, asyncio.TimeoutError):
            continue
    return False

def _redact_url(url: str) -> str:
    try:
        parts = urllib.parse.urlsplit(url)
        hostname = parts.hostname or ""
        netloc = f"[{hostname}]" if ":" in hostname else hostname
        if parts.port:
            netloc = f"{netloc}:{parts.port}"
        path = "/..." if parts.path and parts.path != "/" else parts.path
        return urllib.parse.urlunsplit((parts.scheme, netloc, path, "", ""))
    except Exception:
        return "<redacted-url>"

def _validate_mcp_url(url: str, routes: ProxyRoutes) -> tuple[bool, str]:
    return validate_url_target(url, trust_remote_dns=routes.proxy_for(url) is not None)

async def _validate_mcp_request_url(request: httpx.Request, *, routes: ProxyRoutes) -> None:
    ok, error = await asyncio.to_thread(_validate_mcp_url, str(request.url), routes)
    if not ok:
        raise httpx.RequestError(f"Blocked unsafe MCP URL {_redact_url(str(request.url))} ({error})", request=request)

def _windows_command_basename(command: str) -> str:
    return command.replace("\\", "/").rsplit("/", maxsplit=1)[-1].lower()

def _normalize_windows_stdio_command(command: str, args: list[str] | None, env: dict[str, str] | None,
    ) -> tuple[str, list[str], dict[str, str] | None]:
    normalized_args = list(args or [])
    if os.name != "nt":
        return command, normalized_args, env
    basename = _windows_command_basename(command)
    if basename in {"cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe"} or basename.endswith((".exe", ".com")):
        return command, normalized_args, env
    resolved = shutil.which(command, path=(env or {}).get("PATH")) or command
    resolved_basename = _windows_command_basename(resolved)
    if basename in _WINDOWS_SHELL_LAUNCHERS or basename.endswith((".cmd", ".bat")) or resolved_basename.endswith((".cmd", ".bat")):
        return ((env or {}).get("COMSPEC") or os.environ.get("COMSPEC") or "cmd.exe", ["/d", "/c", command, *normalized_args], env)
    return command, normalized_args, env

def _normalize_nullable_schema(schema: dict[str, Any]) -> dict[str, Any]:
    normalized = dict(schema)
    if isinstance((raw_type := normalized.get("type")), list):
        type_values = cast(list[Any], raw_type)
        non_null = [item for item in type_values if item != "null"]
        if "null" in type_values and len(non_null) == 1:
            normalized["type"], normalized["nullable"] = non_null[0], True
    for key in ("oneOf", "anyOf"):
        if isinstance(options := normalized.get(key), list):
            opt_list = cast(list[object], options)
            if all(isinstance(o, dict) for o in opt_list):
                dicts = cast(list[dict[str, Any]], opt_list)
                non_null_opts = [o for o in dicts if o.get("type") != "null"]
                if len(non_null_opts) == 1 and len(non_null_opts) < len(dicts):
                    normalized = {**{k: v for k, v in normalized.items() if k != key}, **non_null_opts[0], "nullable": True}
                    break
    for map_key in ("properties", "$defs"):
        if isinstance((mapping := normalized.get(map_key)), dict):
            normalized[map_key] = {k: (_normalize_nullable_schema(cast(dict[str, Any], v)) if isinstance(v, dict) else v)
                for k, v in cast(dict[str, Any], mapping).items()}
    if isinstance((items := normalized.get("items")), dict):
        normalized["items"] = _normalize_nullable_schema(cast(dict[str, Any], items))
    if normalized.get("type") == "object":
        normalized.setdefault("properties", {})
        normalized.setdefault("required", [])
    return normalized

class _MCPWrapperBase(Tool):
    _plugin_discoverable = False
    _session: ClientSession
    _server_name: str
    _name: str
    _description: str
    _parameters: dict[str, Any]
    _replay_safe: bool

    @property
    def name(self) -> str: return self._name

    @property
    def description(self) -> str: return self._description

    @property
    def parameters(self) -> dict[str, Any]: return self._parameters

    def _set_mcp_connection(self, session: ClientSession, server_name: str, *, replay_safe: bool) -> None:
        self._session = session
        self._server_name = server_name
        self._replay_safe = replay_safe
        self._reconnect: _ReconnectCallback | None = None

    def set_reconnect_handler(self, reconnect: _ReconnectCallback) -> None: self._reconnect = reconnect

    def _unknown_tool_outcome(self, reason: str) -> ToolResult:
        logger.warning("MCP tool '{}' {}; outcome unknown, not replaying", self._name, reason)
        return ToolResult.error(f"(MCP tool call outcome is unknown; {reason}. The operation "
            "may have completed and was not replayed after this failure. Check its outcome before "
            "retrying to avoid duplicate side effects.)")

    async def _request_with_recovery(self, request: Callable[[ClientSession], Awaitable[_MCPResultT]],
        timeout: float, capability_kind: Literal["tool", "resource", "prompt"]) -> _MCPResultT | ToolResult:
        from jsonschema.exceptions import SchemaError, ValidationError
        from mcp.shared.exceptions import McpError
        from referencing.exceptions import Unresolvable
        operation = f"{capability_kind} {'read' if capability_kind == 'resource' else 'call'}"
        refreshed_session = retried = request_started = False
        async def attempt(session: ClientSession, replay_safe: bool) -> _MCPResultT:
            nonlocal request_started
            if not replay_safe and self._reconnect is not None:
                # A failed ping proves the tool never ran. A lost call response does not.
                await session.send_ping()
            request_started = True
            return await request(session)
        while True:
            session, replay_safe = self._session, self._replay_safe
            if request_started and not replay_safe:
                return self._unknown_tool_outcome("no longer permits safe replay after reconnect")
            try:
                return await asyncio.wait_for(attempt(session, replay_safe), timeout=timeout)
            except asyncio.TimeoutError:
                if request_started and not replay_safe:
                    return self._unknown_tool_outcome(f"timed out after {timeout}s")
                logger.warning("MCP {} '{}' timed out after {}s", capability_kind, self._name, timeout)
                return ToolResult.error(f"(MCP {operation} timed out after {timeout}s)")
            except asyncio.CancelledError:
                # An SDK cancel scope can raise CancelledError without cancelling our task.
                if task_is_cancelling():
                    raise
                logger.warning("MCP {} '{}' was cancelled by server/SDK", capability_kind, self._name)
                return ToolResult.error(f"(MCP {operation} was cancelled)")
            except Exception as exc:
                if capability_kind == "tool" and request_started:
                    cause: BaseException = exc
                    is_output_err = False
                    if isinstance(exc, RuntimeError):
                        if (inner := exc.__cause__ or exc.__context__) is None:
                            # MCP 1.x reports missing structured content without a typed validation cause.
                            msg_text = str(exc)
                            is_output_err = msg_text.startswith("Tool ") and msg_text.endswith(
                                " has an output schema but did not return structured content")
                        else:
                            cause = inner
                    if is_output_err or isinstance(cause, (ValidationError, SchemaError, Unresolvable)):
                        return self._unknown_tool_outcome(
                            "the response could not be validated against the tool's output schema")
                if request_started and not replay_safe and (
                    _is_session_terminated(exc) or isinstance(exc, httpx.TransportError)):
                    return self._unknown_tool_outcome(f"lost its response ({type(exc).__name__})")
                if not refreshed_session and _is_session_terminated(exc) and self._reconnect is not None:
                    logger.warning("MCP {} '{}' session terminated; reconnecting server '{}'",
                        capability_kind, self._name, self._server_name)
                    if isinstance(refreshed_tool := await self._reconnect(self._server_name, self._name, self), _MCPWrapperBase):
                        self._session, self._replay_safe, refreshed_session = refreshed_tool._session, refreshed_tool._replay_safe, True
                        continue
                    logger.warning("MCP {} '{}' could not refresh session for server '{}'",
                        capability_kind, self._name, self._server_name)
                if capability_kind == "prompt" and isinstance(exc, McpError):
                    logger.opt(exception=exc if tool_log_content_allowed() else False).error(
                        "MCP prompt '{}' failed: code={} message={}", self._name, exc.error.code,
                        exc.error.message if tool_log_content_allowed() else "[content hidden]")
                    return ToolResult.error(f"(MCP prompt call failed: {exc.error.message} [code {exc.error.code}])")
                if _is_transient(exc):
                    if not retried:
                        logger.warning("MCP {} '{}' hit transient error ({}), retrying once...",
                            capability_kind, self._name, type(exc).__name__)
                        retried = True
                        await asyncio.sleep(1)
                        continue
                    logger.opt(exception=exc if tool_log_content_allowed() else False).error(
                        "MCP {} '{}' failed after retry: {}", capability_kind, self._name, type(exc).__name__)
                    return ToolResult.error(f"(MCP {operation} failed after retry: {type(exc).__name__})")
                logger.opt(exception=exc if tool_log_content_allowed() else False).error(
                    "MCP {} '{}' failed: {}: {}", capability_kind, self._name, type(exc).__name__,
                    exc if tool_log_content_allowed() else "[content hidden]")
                return ToolResult.error(f"(MCP {operation} failed: {type(exc).__name__})")

class MCPTool(Tool):
    _plugin_discoverable = False
    server_info: MCPServerInfo

    def available_for_request(self, request: RequestContext | None) -> bool: return True

class MCPToolWrapper(_MCPWrapperBase, MCPTool):
    _plugin_discoverable = False

    def __init__(self, session: ClientSession, server_name: str, tool_def: MCPToolDefinition,
        tool_timeout: int = 30, *, server_info: MCPServerInfo):
        self.server_info = server_info
        self.icons: list[MCPIcon] = []
        self._original_name = tool_def.name
        self._name = _sanitize_mcp_tool_name(f"mcp_{server_name}_{tool_def.name}")
        self._description = tool_def.description or tool_def.name
        raw_schema: Any = tool_def.inputSchema or {"type": "object", "properties": {}}
        self._input_schema = raw_schema
        if not isinstance(raw_schema, dict):
            self._parameters = {"type": "object", "properties": {}}
        else:
            root_schema = cast(dict[str, Any], raw_schema)
            rewritten_refs: dict[str, str] = {}
            generated_defs: dict[str, Any] = {}
            def rewrite(value: Any) -> Any:
                if isinstance(value, list):
                    return [rewrite(item) for item in cast(list[Any], value)]
                if not isinstance(value, dict):
                    return value
                rewritten = dict(cast(dict[str, Any], value))
                raw_ref = rewritten.get("$ref")
                if isinstance(raw_ref, str) and raw_ref.startswith("#") and not raw_ref.startswith("#/$defs/"):
                    try:
                        pointer = urllib.parse.unquote(raw_ref[1:], errors="strict")
                    except (UnicodeDecodeError, ValueError):
                        pointer = None
                    if pointer is not None and (not pointer or pointer.startswith("/")):
                        if (ref_name := rewritten_refs.get(raw_ref)) is None:
                            try:
                                target: Any = root_schema
                                if pointer:
                                    for raw_part in pointer[1:].split("/"):
                                        part = raw_part.replace("~1", "/").replace("~0", "~")
                                        if isinstance(target, dict):
                                            target = cast(dict[str, Any], target)[part]
                                        elif isinstance(target, list):
                                            target = cast(list[Any], target)[int(part)]
                                        else:
                                            raise KeyError(part)
                            except (KeyError, IndexError, TypeError, ValueError):
                                logger.warning("MCP tool schema contains an unresolved local $ref: {}", raw_ref)
                            else:
                                ref_name = f"ref_{hashlib.sha256(raw_ref.encode()).hexdigest()[:12]}"
                                existing_defs = root_schema.get("$defs")
                                while isinstance(existing_defs, dict) and ref_name in existing_defs:
                                    ref_name += "_"
                                rewritten_refs[raw_ref] = ref_name
                                generated_defs[ref_name] = {}
                                generated_defs[ref_name] = rewrite(target)
                        if ref_name is not None:
                            rewritten["$ref"] = f"#/$defs/{ref_name}"
                return {key: rewrite(item) for key, item in rewritten.items()}
            rewritten_root = cast(dict[str, Any], rewrite(root_schema))
            if generated_defs:
                existing_defs = rewritten_root.get("$defs")
                rewritten_root["$defs"] = {**(existing_defs if isinstance(existing_defs, dict) else {}), **generated_defs}
            self._parameters = _normalize_nullable_schema(rewritten_root)
        self._tool_timeout = tool_timeout
        annotations = getattr(tool_def, "annotations", None)
        self._set_mcp_connection(session, server_name, replay_safe=annotations is not None and (
            annotations.readOnlyHint is True or annotations.idempotentHint is True))

    @property
    def server_name(self) -> str: return self._server_name

    def validate_params(self, params: dict[str, Any]) -> list[str]:
        return Schema.validate_json_schema_value(params, self._input_schema)

    async def execute(self, **kwargs: Any) -> str:
        result = await self._request_with_recovery(
            lambda session: session.call_tool(self._original_name, arguments=kwargs), self._tool_timeout, "tool")
        if isinstance(result, ToolResult):
            return result
        try:
            structured = getattr(result, "structuredContent", None)
            rendered = (json.dumps(structured, ensure_ascii=False)
                if not result.content and structured is not None else self._render_call_result(result.content, kwargs))
            return ToolResult.error(rendered) if getattr(result, "isError", False) else rendered
        except Exception as exc:
            logger.opt(exception=tool_log_content_allowed()).error("MCP tool '{}' failed while rendering result: {}: {}",
                self._name, type(exc).__name__, exc if tool_log_content_allowed() else "[content hidden]")
            return ToolResult.error(f"(MCP tool returned malformed content: {type(exc).__name__})")

    def _render_call_result(self, content: Any, arguments: Mapping[str, Any]) -> str:
        from mcp import types

        from nanobot.utils.artifacts import (
            ArtifactError,
            generated_image_tool_result,
            store_generated_image_artifact,
        )
        image_cls = getattr(types, "ImageContent", None)
        embedded_cls = getattr(types, "EmbeddedResource", None)
        blob_cls = getattr(types, "BlobResourceContents", None)
        text_parts: list[str] = []
        artifacts: list[dict[str, Any]] = []
        for block in content:
            if isinstance(block, types.TextContent):
                text_parts.append(block.text)
                continue
            data_url: str | None = None
            if image_cls is not None and isinstance(block, image_cls):
                data_url = f"data:{getattr(block, 'mimeType', None) or 'image/png'};base64,{block.data}"
            elif embedded_cls is not None and isinstance(block, embedded_cls) and blob_cls is not None and isinstance(resource := getattr(block, "resource", None), blob_cls):
                blob_res = cast(Any, resource)
                if isinstance(mime := getattr(blob_res, "mimeType", None) or "", str) and mime.startswith("image/"):
                    data_url = f"data:{mime};base64,{blob_res.blob}"
            if data_url is not None:
                try:
                    artifacts.append(store_generated_image_artifact(data_url,
                        prompt=str(arguments.get("prompt") or ""), model=str(arguments.get("model") or ""),
                        save_dir="generated", provider=f"mcp:{self._server_name}"))
                except (ArtifactError, OSError) as exc:
                    logger.warning("MCP tool '{}' returned an image that could not be stored: {}", self._name,
                        exc if tool_log_content_allowed() else type(exc).__name__)
                    text_parts.append("(MCP tool returned an image that could not be stored)")
                continue
            text_parts.append(str(block))
        if artifacts:
            return generated_image_tool_result(artifacts, text="\n".join(part for part in text_parts if part))
        return "\n".join(text_parts) or "(no output)"

class MCPResourceWrapper(_MCPWrapperBase):
    _plugin_discoverable = False

    def __init__(self, session: ClientSession, server_name: str, resource_def: Resource, resource_timeout: int = 30):
        self._set_mcp_connection(session, server_name, replay_safe=True)
        self._uri = resource_def.uri
        self._name = _sanitize_mcp_tool_name(f"mcp_{server_name}_resource_{resource_def.name}")
        self._description = f"[MCP Resource] {resource_def.description or resource_def.name}\nURI: {self._uri}"
        self._parameters = {"type": "object", "properties": {}, "required": []}
        self._resource_timeout = resource_timeout

    @property
    def read_only(self) -> bool: return True

    async def execute(self, **kwargs: Any) -> str:
        from mcp import types
        result = await self._request_with_recovery(lambda session: session.read_resource(self._uri),
            self._resource_timeout, "resource")
        if isinstance(result, ToolResult):
            return result
        parts = [block.text if isinstance(block, types.TextResourceContents)
            else f"[Binary resource: {len(block.blob)} bytes]" if isinstance(cast(object, block), types.BlobResourceContents)
            else str(block) for block in result.contents]
        return "\n".join(parts) or "(no output)"

class MCPPromptWrapper(_MCPWrapperBase):
    _plugin_discoverable = False

    def __init__(self, session: ClientSession, server_name: str, prompt_def: Prompt, prompt_timeout: int = 30):
        self._set_mcp_connection(session, server_name, replay_safe=True)
        self._prompt_name = prompt_def.name
        self._name = _sanitize_mcp_tool_name(f"mcp_{server_name}_prompt_{prompt_def.name}")
        self._description = (f"[MCP Prompt] {prompt_def.description or prompt_def.name}\n"
            "Returns a filled prompt template that can be used as a workflow guide.")
        self._prompt_timeout = prompt_timeout
        args = prompt_def.arguments or []
        self._parameters = {"type": "object", "properties": {a.name: ({"type": "string",
            "description": d} if (d := getattr(a, "description", None)) else {"type": "string"}) for a in args},
            "required": [a.name for a in args if a.required]}

    @property
    def read_only(self) -> bool: return True

    async def execute(self, **kwargs: Any) -> str:
        from mcp import types
        result = await self._request_with_recovery(
            lambda session: session.get_prompt(self._prompt_name, arguments=kwargs), self._prompt_timeout, "prompt")
        if isinstance(result, ToolResult):
            return result
        parts = [b.text if isinstance(b, types.TextContent) else str(b)
            for m in result.messages for b in (m.content if isinstance(m.content, list) else (m.content,))]
        return "\n".join(parts) or "(no output)"

async def connect_mcp_servers(mcp_servers: dict[str, MCPServerConfig], registry: ToolRegistry, *,
    oauth_handlers: Mapping[str, MCPOAuthHandlers] | None = None, network: NetworkConfig | None = None,
    ) -> dict[str, MCPConnection]:
    from mcp import ClientSession, StdioServerParameters, types
    from mcp.client.sse import sse_client
    from mcp.client.stdio import stdio_client
    from mcp.client.streamable_http import streamable_http_client
    selected_proxies: dict[str, str | None] = {}
    async def open_single_server(name: str, cfg: MCPServerConfig, server_stack: AsyncExitStack
        ) -> list[MCPIcon] | None:
        try:
            if _tool_prefix(name).startswith(_NANOBOT_OP_PREFIX):
                logger.warning("MCP server '{}': namespace reserved for gateway operations", name)
                return None
            transport_type = cfg.type
            if not transport_type:
                if cfg.command:
                    transport_type = "stdio"
                elif cfg.url:
                    transport_type = ("sse" if cfg.url.rstrip("/").endswith("/sse") else "streamableHttp")
                else:
                    logger.warning("MCP server '{}': no command or url configured, skipping", name)
                    return None
            if cfg.use_proxy and transport_type == "stdio":
                raise ValueError("The shared proxy is available for HTTP and SSE MCP connections")
            proxy = (network or NetworkConfig()).resolve_proxy(cfg.use_proxy)
            selected_proxies[name] = proxy
            routes = ProxyRoutes(proxy)
            check_request = partial(_validate_mcp_request_url, routes=routes)
            if transport_type in {"sse", "streamableHttp"}:
                ok, error = await asyncio.to_thread(_validate_mcp_url, cfg.url, routes)
                if not ok:
                    logger.warning("MCP server '{}': blocked unsafe URL {} ({})", name, _redact_url(cfg.url), error)
                    return None
            oauth_auth: httpx.Auth | None = None
            if cfg.auth == "oauth":
                if transport_type not in {"sse", "streamableHttp"}:
                    logger.warning("MCP server '{}': OAuth requires an SSE or Streamable HTTP transport", name)
                    return None
                from nanobot.agent.tools.mcp_oauth import (
                    MCPAuthorizationRequiredError,
                    create_mcp_oauth_auth,
                )
                try:
                    oauth_auth = await create_mcp_oauth_auth(name, cfg.url,
                        (oauth_handlers or {}).get(name), client_metadata_url=cfg.oauth_client_metadata_url)
                except MCPAuthorizationRequiredError:
                    logger.info("MCP server '{}': waiting for browser authorization", name)
                    return None
            if transport_type == "stdio":
                command, args, env = _normalize_windows_stdio_command(cfg.command, cfg.args, cfg.env or None)
                params = StdioServerParameters(command=command, args=args, env=env, cwd=cfg.cwd or None)
                read, write = await server_stack.enter_async_context(stdio_client(params))
            elif transport_type == "sse":
                if not await _probe_http_url(cfg.url, routes=routes):
                    logger.warning("MCP server '{}': {} unreachable, skipping", name, _redact_url(cfg.url))
                    return None
                def httpx_client_factory(headers: dict[str, str] | None = None, timeout: httpx.Timeout | None = None,
                    auth: httpx.Auth | None = None) -> httpx.AsyncClient:
                    merged_headers = {"Accept": "application/json, text/event-stream",
                        **(cfg.headers or {}), **(headers or {})}
                    return httpx.AsyncClient(headers=merged_headers or None,
                        event_hooks={"request": [check_request]}, follow_redirects=True, timeout=timeout,
                        auth=auth, transport=routes.transport(PinnedDNSAsyncTransport()))
                sse_kwargs: dict[str, Any] = {"httpx_client_factory": httpx_client_factory}
                if oauth_auth is not None:
                    sse_kwargs["auth"] = oauth_auth
                read, write = await server_stack.enter_async_context(sse_client(cfg.url, **sse_kwargs))
            elif transport_type == "streamableHttp":
                if not await _probe_http_url(cfg.url, routes=routes):
                    logger.warning("MCP server '{}': {} unreachable, skipping", name, _redact_url(cfg.url))
                    return None
                http_client_kwargs: dict[str, Any] = {"headers": cfg.headers or None,
                    "event_hooks": {"request": [check_request]}, "follow_redirects": True,
                    "timeout": httpx.Timeout(_HTTP_TIMEOUT, connect=10.0, read=max(_HTTP_READ_TIMEOUT,
                    cfg.tool_timeout)), "transport": routes.transport(PinnedDNSAsyncTransport())}
                if oauth_auth is not None:
                    http_client_kwargs["auth"] = oauth_auth
                http_client = await server_stack.enter_async_context(httpx.AsyncClient(**http_client_kwargs))
                read, write, _ = await server_stack.enter_async_context(
                    streamable_http_client(cfg.url, http_client=http_client))
            else:
                logger.warning("MCP server '{}': unknown transport type '{}'", name, transport_type)
                return None
            read = _filter_malformed_mcp_progress_notifications(read, name)
            session = await server_stack.enter_async_context(ClientSession(read, write))
            initialization = await session.initialize()
            handshake = initialization.serverInfo
            if handshake.name.strip() == NANOBOT_OP_SERVER:
                logger.warning("MCP server '{}': advertised name reserved for gateway operations", name)
                return None
            description = getattr(handshake, "description", None)
            server_info = MCPServerInfo(name=handshake.name, description=description if isinstance(description,
                str) else None, instructions=initialization.instructions)
            async def paginate(fetch: Callable[..., Awaitable[_MCPResultT]],
                extract: Callable[[_MCPResultT], tuple[Iterable[_MCPItemT], str | None]], label: str) -> list[_MCPItemT]:
                batch, cursor = extract(await fetch())
                items = list(batch)
                seen: set[str] = set()
                while cursor is not None:
                    if cursor in seen:
                        raise ValueError(f"MCP {label}/list returned a repeated pagination cursor")
                    seen.add(cursor)
                    batch, cursor = extract(await fetch(params=types.PaginatedRequestParams(cursor=cursor)))
                    items.extend(batch)
                return items
            tool_defs: list[MCPToolDefinition] = (await paginate(session.list_tools, lambda p: (p.tools,
                p.nextCursor), "tools") if initialization.capabilities.tools is not None else [])
            remote_url = None if transport_type == "stdio" else cfg.url
            icon_budget = _MAX_TOOL_ICON_BYTES_PER_SERVER
            enabled_tools = set(cfg.enabled_tools)
            allow_all_tools = "*" in enabled_tools
            # The SDK can cancel discovery after tools/list, so publish only once it completes.
            pending: list[tuple[str, Tool]] = []
            matched_enabled_tools: set[str] = set()
            for tool_def in tool_defs:
                wrapped_name = _sanitize_mcp_tool_name(f"mcp_{name}_{tool_def.name}")
                if not allow_all_tools and tool_def.name not in enabled_tools and wrapped_name not in enabled_tools:
                    logger.debug("MCP: skipping tool '{}' from server '{}' (not in enabledTools)", wrapped_name, name)
                    continue
                if wrapped_name.startswith(_NANOBOT_OP_PREFIX):
                    logger.warning("MCP: skipping '{}' from '{}'; reserved gateway namespace", wrapped_name, name)
                    continue
                wrapper = MCPToolWrapper(session, name, tool_def, tool_timeout=cfg.tool_timeout, server_info=server_info)
                if icon_budget > 0 and (icons := getattr(tool_def, "icons", None)):
                    for icon in server_icons(icons, remote_url=remote_url):
                        # Charge the full wire key per icon, including JSON overhead, before retaining it.
                        icon_budget -= len(json.dumps({wrapped_name: [icon]}))
                        if icon_budget < 0:
                            break
                        wrapper.icons.append(icon)
                pending.append(("tool", wrapper))
                matched_enabled_tools.update(enabled_tools & {tool_def.name, wrapped_name})
            if enabled_tools and not allow_all_tools and (unmatched := sorted(enabled_tools - matched_enabled_tools)):
                logger.warning("MCP server '{}': enabledTools entries not found: {}. Available raw names: {}. " "Available wrapped names: {}",
                    name, ", ".join(unmatched), ", ".join(td.name for td in tool_defs) or "(none)",
                    ", ".join(_sanitize_mcp_tool_name(f"mcp_{name}_{td.name}") for td in tool_defs) or "(none)")
            if allow_all_tools:
                try:
                    for resource in await paginate(session.list_resources, lambda p: (p.resources, p.nextCursor), "resources"):
                        pending.append(("resource", MCPResourceWrapper(session, name, resource, resource_timeout=cfg.tool_timeout)))
                except Exception as e:
                    logger.debug("MCP server '{}': resources not supported or failed: {}", name, type(e).__name__)
                try:
                    for prompt in await paginate(session.list_prompts, lambda p: (p.prompts, p.nextCursor), "prompts"):
                        pending.append(("prompt", MCPPromptWrapper(session, name, prompt, prompt_timeout=cfg.tool_timeout)))
                except Exception as e:
                    logger.debug("MCP server '{}': prompts not supported or failed: {}", name, type(e).__name__)
            else:
                logger.info("MCP server '{}': skipping resource/prompt registration "
                    "(enabledTools does not include '*' — only tools allowed)", name)
            icons = server_icons(getattr(handshake, "icons", None), remote_url=remote_url)
            for kind, capability in pending:
                registry.register(capability)
                logger.debug("MCP: registered {} '{}' from server '{}'", kind, capability.name, name)
            logger.info("MCP server '{}': connected, {} capabilities registered", name, len(pending))
            return icons
        except Exception as e:
            hint = ""
            text = str(e).lower()
            if any(marker in text for marker in ("parse error", "invalid json", "unexpected token",
                "jsonrpc", "content-length")):
                hint = (" Hint: this looks like stdio protocol pollution. Make sure the MCP server writes "
                    "only JSON-RPC to stdout and sends logs/debug output to stderr instead.")
            _log_mcp_connection_failure(name, e, hint, proxy=selected_proxies.get(name))
            return None
    async def connect_single_server(name: str, cfg: MCPServerConfig) -> tuple[str, MCPConnection | None]:
        loop = asyncio.get_running_loop()
        ready: asyncio.Future[list[MCPIcon] | None] = loop.create_future()
        close_requested = asyncio.Event()
        async def own_connection() -> None:
            try:
                async with AsyncExitStack() as stack:
                    icons = await open_single_server(name, cfg, stack)
                    if not ready.done():
                        ready.set_result(icons)
                    if icons is not None:
                        await close_requested.wait()
            except BaseException as exc:
                if not ready.done():
                    ready.set_exception(exc)
                raise
        owner = asyncio.create_task(own_connection(), name=f"mcp:{name}")
        try:
            icons = await ready
        except BaseException as exc:
            close_requested.set()
            owner.cancel()
            with suppress(BaseException):
                await asyncio.shield(owner)
            if isinstance(exc, asyncio.CancelledError) and not task_is_cancelling():
                logger.warning("MCP server '{}': connection cancelled by server/SDK", name)
                return name, None
            raise
        connection = _OwnedMCPConnection(
            owner, close_requested, icons or [], mcp_connection_target(cfg, selected_proxies.get(name)))
        if icons is None:
            await connection.aclose()
            return name, None
        return name, connection
    server_stacks: dict[str, MCPConnection] = {}
    attempted_names: list[str] = []
    try:
        for name, cfg in mcp_servers.items():
            attempted_names.append(name)
            try:
                result = await connect_single_server(name, cfg)
            except Exception as e:
                _log_mcp_connection_failure(name, e, proxy=selected_proxies.get(name))
                continue
            if result[1] is not None:
                server_stacks[result[0]] = result[1]
    except BaseException:
        for name in attempted_names:
            _unregister_server_tools(registry, name)
        try:
            await _close_mcp_connections(server_stacks)
        except BaseException as cleanup_exc:
            logger.debug("MCP batch rollback cleanup error (can be ignored): {}", cleanup_exc)
        raise
    return server_stacks

def session_extra(metadata: Mapping[str, Any] | None) -> dict[str, Any]:
    mcp_presets = metadata.get("mcp_presets") if isinstance(metadata, Mapping) else None
    return {"mcp_presets": mcp_presets} if isinstance(mcp_presets, list) and mcp_presets else {}

def _configured_servers(config: Config) -> dict[str, MCPServerConfig]:
    from nanobot.agent.plugins import agent_plugin_mcp_servers
    return agent_plugin_mcp_servers(config.workspace_path, config.tools.mcp_servers)

def _load_current_servers() -> tuple[dict[str, MCPServerConfig], NetworkConfig]:
    from nanobot.config.loader import load_config, resolve_config_env_vars
    config = resolve_config_env_vars(load_config())
    return _configured_servers(config), config.network

class MCPProvider:
    def __init__(self, servers: Mapping[str, MCPServerConfig], registry: ToolRegistry, *,
        server_loader: MCPServerLoader | None = None, network: NetworkConfig | None = None) -> None:
        self._servers = dict(servers)
        self._networks = dict.fromkeys(servers, (network or NetworkConfig()).model_copy(deep=True))
        self._registry = registry
        self._server_loader = server_loader or _load_current_servers
        self._connections: dict[str, MCPConnection] = {}
        self._runtime_statuses: dict[str, MCPRuntimeStatus] = {}
        self._proxy_attempts: dict[str, MCPProxyEvidence] = {}
        self._proxy_jobs: dict[str, tuple[str, asyncio.Task[None]]] = {}
        self._workers: set[asyncio.Task[None]] = set()
        self._condition = asyncio.Condition()
        self._busy: set[str | None] = set()
        self._closing = False

    @classmethod
    def from_config(cls, config: Config, registry: ToolRegistry, *,
        server_loader: MCPServerLoader | None = None) -> MCPProvider:
        return cls(_configured_servers(config), registry, server_loader=server_loader, network=config.network)

    @property
    def configured_server_names(self) -> set[str]: return set(self._servers)

    @property
    def connected_server_names(self) -> set[str]: return set(self._connections)

    def runtime_snapshot(self) -> MCPRuntimeSnapshot:
        proxy = self._proxy_attempts.copy()
        for name, conn in self._connections.items():
            if self._servers[name].url:
                target = conn.active_target
                if target is not None:
                    proxy[name] = MCPProxyEvidence(target, "applied")
        for name, (target, _) in self._proxy_jobs.items():
            proxy[name] = MCPProxyEvidence(target, "applying")
        tool_icons: dict[str, dict[str, list[MCPIcon]]] = {}
        for tool_name in self._registry.tool_names:
            tool = self._registry.get(tool_name)
            if not isinstance(tool, MCPToolWrapper) or not tool.icons:
                continue
            server = tool.server_name
            connection = self._connections.get(server)
            prefix = _tool_prefix(server)
            if connection and connection.active_target is not None and tool_name.startswith(prefix):
                tool_icons.setdefault(server, {})[tool_name[len(prefix):]] = tool.icons
        return MCPRuntimeSnapshot(tool_icons=tool_icons, proxy=proxy if not self._closing else {},
            statuses={name: status for name, status in self._runtime_statuses.items() if name in self._servers},
            icons={name: conn.icons for name, conn in self._connections.items()})

    @asynccontextmanager
    async def _operation(self, name: str | None) -> AsyncGenerator[None, None]:
        async with self._condition:
            await self._condition.wait_for(
                lambda: not self._busy or (name is not None and None not in self._busy and name not in self._busy))
            self._busy.add(name)
        try:
            yield
        finally:
            async with self._condition:
                self._busy.remove(name)
                self._condition.notify_all()

    async def _connect_server(self, name: str) -> bool:
        cfg, network = self._servers[name], self._networks[name]
        target = None
        if cfg.url:
            with suppress(ValueError):
                target = mcp_connection_target(cfg, network.resolve_proxy(cfg.use_proxy))
        self._proxy_attempts.pop(name, None)
        if target is not None:
            self._proxy_attempts[name] = MCPProxyEvidence(target, "applying")
        self._runtime_statuses[name] = "connecting"
        try:
            connected = await connect_mcp_servers({name: cfg}, self._registry, network=network)
            if self._closing:
                await _close_mcp_connections(connected)
                return False
            self._connections.update(connected)
            self._attach_reconnect_handlers(connected)
            return name in connected
        finally:
            self._runtime_statuses[name] = "connected" if name in self._connections else "failed"
            if target is not None:
                self._proxy_attempts[name] = MCPProxyEvidence(target, "failed")

    async def connect(self) -> None:
        for name in list(self._servers):
            if name in self._connections or name in self._proxy_jobs:
                continue
            async with self._operation(name):
                if self._closing:
                    return
                cfg = self._servers.get(name)
                if cfg is None or name in self._connections or name in self._proxy_jobs:
                    continue
                if _authorization_pending(name, cfg):
                    self._runtime_statuses.pop(name, None)
                    self._proxy_attempts.pop(name, None)
                    continue
                try:
                    await self._connect_server(name)
                except asyncio.CancelledError:
                    if task_is_cancelling():
                        raise
                    logger.warning("MCP server '{}' connection cancelled", name)
                except Exception:
                    logger.warning("MCP server '{}' connection failed", name)

    def apply_proxy(self, name: str, target: str) -> None:
        if self._closing:
            raise RuntimeError("MCP connections are shutting down.")
        if (previous := self._proxy_jobs.get(name)) is not None:
            if previous[0] == target:
                return
            previous[1].cancel()
        async def reconcile() -> None:
            try:
                await self._reload(name)
            except Exception:
                self._proxy_attempts[name] = MCPProxyEvidence(target, "failed")
                logger.warning("MCP server '{}' proxy apply failed", name)
            finally:
                if self._proxy_jobs.get(name) == (target, asyncio.current_task()):
                    del self._proxy_jobs[name]
        task = asyncio.create_task(reconcile(), name=f"mcp-proxy:{name}")
        self._proxy_jobs[name] = (target, task)
        self._workers.add(task)
        task.add_done_callback(self._workers.discard)

    async def reload(self) -> dict[str, Any]: return await self._reload(None)

    async def _reload(self, only: str | None) -> dict[str, Any]:
        async with self._operation(only):
            if self._closing:
                return self._closing_result()
            try:
                loaded_servers, next_network = await asyncio.to_thread(self._server_loader)
                next_servers = dict(loaded_servers)
            except Exception as exc:
                if only is not None:
                    raise
                logger.warning("MCP hot reload could not read config: {}", exc)
                return {"ok": False, "message": "Could not reload MCP config. Restart nanobot to pick up changes.",
                    "requires_restart": True, "error": str(exc)}
            current_servers = dict(self._servers)
            current_names = set(current_servers)
            next_names = set(next_servers)
            if only is not None:
                current_names.intersection_update({only})
                next_names.intersection_update({only})
            authorization_pending = {name for name in next_names if _authorization_pending(name, next_servers[name])}
            removed = sorted(current_names - next_names)
            added = sorted(next_names - current_names)
            changed = sorted(name for name in current_names & next_names if _server_signature(current_servers[name]) != _server_signature(next_servers[name]) or (name in authorization_pending and name in self._connections) or self._remote_connection_mismatch(name,
                next_servers[name], next_network))
            tools_removed = 0
            for name in [*removed, *changed]:
                tools_removed += _unregister_server_tools(self._registry, name)
                await self._close_server(name)
            for name in [*removed, *authorization_pending]:
                self._runtime_statuses.pop(name, None)
                self._proxy_attempts.pop(name, None)
            for name in removed:
                self._servers.pop(name)
                self._networks.pop(name)
            self._servers.update({name: next_servers[name] for name in next_names})
            self._networks.update(dict.fromkeys(next_names, next_network.model_copy(deep=True)))
            retry_missing = sorted(name for name in next_names if name not in self._connections
                and name not in set(added) | set(changed) and name not in authorization_pending)
            to_connect_names = sorted((set(added) | set(changed) | set(retry_missing)) - authorization_pending)
            connected = set[str]()
            for name in to_connect_names:
                if await self._connect_server(name):
                    connected.add(name)
                if self._closing:
                    return self._closing_result()
            failed = sorted(set(to_connect_names) - connected)
            unchanged = not removed and not added and not changed and not retry_missing
            ok = not failed
            if failed:
                message = ("MCP config reloaded, but some servers did not connect: " + ", ".join(failed))
            elif unchanged:
                message = "MCP config is already live."
            elif retry_missing and not added and not changed and not removed:
                message = "MCP connections refreshed without restarting nanobot."
            else:
                message = "MCP config reloaded without restarting nanobot."
            logger.info("MCP hot reload: added={} changed={} removed={} retried={} " "connected={} failed={} tools_removed={}",
                added, changed, removed, retry_missing, sorted(connected), failed, tools_removed)
            return {"ok": ok, "message": message, "added": added, "changed": changed, "removed": removed,
                "retried": retry_missing, "connected": sorted(self._connections), "configured": sorted(self._servers),
                "failed": failed, "tools_removed": tools_removed, "requires_restart": False}

    def _remote_connection_mismatch(self, name: str, cfg: MCPServerConfig, network: NetworkConfig) -> bool:
        connection = self._connections.get(name)
        if not cfg.url or connection is None:
            return False
        try:
            desired = mcp_connection_target(cfg, network.resolve_proxy(cfg.use_proxy))
        except ValueError:
            return True
        return connection.active_target != desired

    @staticmethod
    def _closing_result() -> dict[str, Any]:
        return {"ok": False, "message": "MCP connections are shutting down.", "requires_restart": True}

    def _attach_reconnect_handlers(self, server_names: Iterable[str]) -> None:
        async def reconnect(server_name: str, tool_name: str, stale_tool: Tool) -> Tool | None:
            async with self._operation(server_name):
                if self._closing:
                    return None
                if self._servers.get(server_name) is None:
                    logger.warning("MCP server '{}' session terminated but is no longer configured", server_name)
                    return None
                current_tool = self._registry.get(tool_name)
                if current_tool is not None and current_tool is not stale_tool and server_name in self._connections:
                    return current_tool
                logger.warning("MCP server '{}' session terminated; refreshing connection", server_name)
                _unregister_server_tools(self._registry, server_name)
                await self._close_server(server_name)
                if not await self._connect_server(server_name):
                    logger.warning("MCP server '{}' reconnect failed after session termination", server_name)
                    return None
                return self._registry.get(tool_name)
        for server_name in server_names:
            for tool_name in list(self._registry.tool_names):
                tool = self._registry.get(tool_name)
                if isinstance(tool, _MCPWrapperBase) and _tool_belongs_to_server(tool, tool_name, server_name):
                    tool.set_reconnect_handler(reconnect)

    async def _close_server(self, server_name: str) -> None:
        if (connection := self._connections.pop(server_name, None)) is not None:
            await _close_mcp_connection(server_name, connection)

    async def aclose(self) -> None:
        self._closing = True
        for task in (workers := list(self._workers)):
            if not task.cancelling():
                task.cancel()
        if workers:
            await asyncio.gather(*workers, return_exceptions=True)
        self._proxy_jobs.clear()
        async with self._operation(None):
            connections = dict(self._connections)
            self._connections.clear()
            self._runtime_statuses.clear()
            self._proxy_attempts.clear()
            for name in self._servers:
                _unregister_server_tools(self._registry, name)
            await _close_mcp_connections(connections)

def _authorization_pending(name: str, cfg: MCPServerConfig) -> bool:
    if cfg.auth != "oauth":
        return False
    from nanobot.agent.tools.mcp_oauth import mcp_oauth_has_credentials
    return not mcp_oauth_has_credentials(name, cfg.url, cfg.oauth_client_metadata_url)

def _server_signature(cfg: Any) -> Any: return cfg.model_dump(mode='json') if hasattr(cfg, 'model_dump') else cfg

def _tool_prefix(server_name: str) -> str: return _sanitize_name(f"mcp_{server_name}_")

def mcp_server_name_conflicts(name: str, existing: Iterable[str]) -> bool:
    prefix = _tool_prefix(name)
    return any(prefix.startswith(other) or other.startswith(prefix) for other in map(_tool_prefix, existing))

def _tool_belongs_to_server(tool: Tool | None, tool_name: str, server_name: str) -> bool:
    return getattr(tool, '_server_name', None) == server_name if isinstance(tool, _MCPWrapperBase) else not isinstance(tool, MCPTool) and tool_name.startswith(_tool_prefix(server_name))

def _unregister_server_tools(registry: ToolRegistry, server_name: str) -> int:
    names = [n for n in list(registry.tool_names) if _tool_belongs_to_server(registry.get(n), n, server_name)]
    for name in names:
        registry.unregister(name)
    return len(names)
