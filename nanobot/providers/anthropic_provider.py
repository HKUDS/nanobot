from __future__ import annotations

import asyncio
import hashlib
import json
import re
import secrets
import string
from collections import deque
from collections.abc import Awaitable, Callable, Iterable
from typing import TYPE_CHECKING, Any, cast

from loguru import logger

from nanobot.providers.base import (
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ToolCallRequest,
    resolve_stream_idle_timeout_s,
    tool_arguments_object_for_replay,
)
from nanobot.providers.claude_models import (
    ADAPTIVE_ONLY_MIN_VERSIONS,
    model_version_at_least,
    resolve_thinking_effort,
)
from nanobot.providers.images import prepare_message_images
from nanobot.providers.registry import MINIMAX_EFFORT_MODELS

if TYPE_CHECKING:
    from nanobot.providers.registry import ProviderSpec

_ALNUM = string.ascii_letters + string.digits
# Anthropic rejects pipes and dots in tool IDs replayed from other providers (HTTP 400).
_VALID_TOOL_ID = re.compile(r"^[a-zA-Z0-9_-]+$")
_BINDING_BETA = "thinking-binding-controls-2026-08-01"
_PREFIX_BOUND_THINKING_MIN_VERSIONS = {"fable": (5, 1), "mythos": (5, 1), "opus": (5, 5), "sonnet": (5, 5), "haiku": (5, 5)}
# Mythos Preview rejects temperature but still accepts manual thinking budgets.
_SAMPLING_DEPRECATED_MODELS = {"claude-mythos-preview"}

def _gen_tool_id() -> str: return "toolu_" + "".join(secrets.choice(_ALNUM) for _ in range(22))

def _sanitize_tool_id(tid: str) -> str:
    if not tid or _VALID_TOOL_ID.match(tid):
        return tid
    safe_prefix = re.sub(r"[^a-zA-Z0-9_-]", "_", tid)[:48].strip("_") or "toolu"
    return f"{safe_prefix}_{hashlib.sha1(tid.encode()).hexdigest()[:8]}"

class AnthropicProvider(LLMProvider):
    def __init__(self, api_key: str | None = None, api_base: str | None = None,
        default_model: str = "claude-sonnet-4-6", extra_headers: dict[str, str] | None = None, *,
        provider_name: str = "anthropic", extra_body: dict[str, Any] | None = None,
        extra_query: dict[str, str] | None = None, proxy: str | None = None, spec: ProviderSpec | None = None):
        super().__init__(api_key, api_base, provider_name=provider_name)
        self.default_model = default_model
        self.extra_headers = extra_headers or {}
        self._extra_body = dict(extra_body or {})
        self._spec = spec
        from anthropic import AsyncAnthropic, DefaultAsyncHttpxClient
        client_kw: dict[str, Any] = {"max_retries": 0}
        if api_key:
            client_kw["api_key"] = api_key
        if api_base:
            # The Anthropic SDK already includes /v1 in its request paths.
            norm = api_base.rstrip("/")
            client_kw["base_url"] = norm[:-3] if norm.endswith("/v1") else norm
        client_kw.update({k: v for k, v in (("default_headers", extra_headers), ("default_query", extra_query)) if v})
        if proxy:
            client_kw["http_client"] = DefaultAsyncHttpxClient(proxy=proxy, trust_env=False)
        self._client = AsyncAnthropic(**client_kw)

    @classmethod
    def _handle_error(cls, e: Exception) -> LLMResponse:
        payload = cls._sdk_error_payload(e)
        text = payload if isinstance(payload, str) else str(payload) if payload is not None else ""
        return cls._sdk_error_response(e, f"Error: {text.strip()[:500]}" if text.strip() else f"Error calling LLM: {e}", payload)

    @staticmethod
    def _strip_prefix(model: str) -> str:
        return model[len("anthropic/"):] if model.startswith("anthropic/") else model

    def _convert_messages(self, messages: list[dict[str, Any]]) -> tuple[str | list[dict[str, Any]], list[dict[str, Any]]]:
        system: str | list[dict[str, Any]] = ""
        raw: list[dict[str, Any]] = []
        seen_tool_ids: set[str] = set()
        pending_tool_ids: dict[str, deque[str]] = {}
        def unique_tool_id(value: Any) -> str:
            raw_key = str(value) if value else ""
            mapped_id = _sanitize_tool_id(raw_key) if raw_key else _gen_tool_id()
            if not mapped_id or mapped_id in seen_tool_ids:
                seed, suffix = mapped_id or _gen_tool_id(), 2
                while (mapped_id := f"{seed}__dedupe_{suffix}") in seen_tool_ids:
                    suffix += 1
            seen_tool_ids.add(mapped_id)
            if raw_key:
                pending_tool_ids.setdefault(raw_key, deque()).append(mapped_id)
            return mapped_id
        def map_tool_result_id(value: Any) -> str:
            if not value:
                return _sanitize_tool_id(value or "")
            raw_id = str(value)
            if queue := pending_tool_ids.get(raw_id):
                mapped = queue.popleft()
                if not queue:
                    pending_tool_ids.pop(raw_id, None)
                return mapped
            return _sanitize_tool_id(raw_id)
        for msg in messages:
            role, content = msg.get("role", ""), msg.get("content")
            if role == "system":
                system = cast(list[dict[str, Any]], content) if isinstance(content, list) else content if isinstance(content, str) else str(content or "")
            elif role == "tool":
                block = self._tool_result_block(msg, map_tool_result_id=map_tool_result_id)
                if raw and raw[-1]["role"] == "user":
                    if isinstance((prev_c := raw[-1]["content"]), list):
                        cast(list[Any], prev_c).append(block)
                    else:
                        raw[-1]["content"] = [{"type": "text", "text": prev_c or ""}, block]
                else:
                    raw.append({"role": "user", "content": [block]})
            elif role == "assistant":
                raw.append({"role": "assistant", "content": self._assistant_blocks(msg, map_tool_id=unique_tool_id)})
            elif role == "user":
                raw.append({"role": "user", "content": self._convert_user_content(content)})
        return system, self._merge_consecutive(raw)

    @staticmethod
    def _tool_result_block(msg: dict[str, Any], *, map_tool_result_id: Callable[[Any], str] | None = None) -> dict[str, Any]:
        content, tid = msg.get("content"), msg.get("tool_call_id", "")
        return {"type": "tool_result",
            "tool_use_id": map_tool_result_id(tid) if map_tool_result_id is not None else _sanitize_tool_id(tid),
            "content": (AnthropicProvider._convert_user_content(content) if isinstance(content,
            list) else content if isinstance(content, str) else str(content) if content else "")}

    @staticmethod
    def _assistant_blocks(msg: dict[str, Any], *, map_tool_id: Callable[[Any], str] | None = None) -> list[dict[str, Any]]:
        blocks: list[dict[str, Any]] = [{"type": "thinking", "thinking": tb.get("thinking", ""),
            "signature": tb.get("signature", "")} for raw_tb in cast(Iterable[object],
            msg.get("thinking_blocks") or []) if isinstance(raw_tb, dict) and (tb := cast(dict[str, Any],
            raw_tb)).get("type") == "thinking"]
        content = msg.get("content")
        if isinstance(content, str) and content:
            blocks.append({"type": "text", "text": content})
        elif isinstance(content, list):
            for item in cast(list[object], content):
                if isinstance(item, dict):
                    cb = cast(dict[str, Any], item)
                    blocks.append(cb if cb.get("type") else {"type": "text", "text": AnthropicProvider._stringify_typeless_block(cb)})
                else:
                    blocks.append({"type": "text", "text": str(item)})
        for raw_tc in cast(Iterable[object], msg.get("tool_calls") or []):
            if not isinstance(raw_tc, dict):
                continue
            tc = cast(dict[str, Any], raw_tc)
            func = cast(dict[str, Any], tc.get("function", {}))
            raw_id = tc.get("id") or _gen_tool_id()
            blocks.append({"type": "tool_use",
                "id": map_tool_id(raw_id) if map_tool_id is not None else _sanitize_tool_id(cast(str, raw_id)),
                "name": func.get("name", ""), "input": tool_arguments_object_for_replay(func.get("arguments", "{}"))})
        return blocks or [{"type": "text", "text": ""}]

    @staticmethod
    def _convert_user_content(content: Any) -> Any:
        if isinstance(content, str) or content is None:
            return content or "(empty)"
        if not isinstance(content, list):
            return str(content)
        result: list[dict[str, Any]] = []
        for item in cast(list[object], content):
            if not isinstance(item, dict):
                result.append({"type": "text", "text": str(item)})
                continue
            cb = cast(dict[str, Any], item)
            if cb.get("type") == "image_url":
                if url := cast(str, cast(dict[str, Any], cb.get("image_url") or {}).get("url", "")):
                    m = re.match(r"data:(image/\w+);base64,(.+)", url, re.DOTALL)
                    result.append({"type": "image", "source": {"type": "base64", "media_type": m.group(1), "data": m.group(2)} if m else {"type": "url", "url": url}})
            elif not cb.get("type"):
                result.append({"type": "text", "text": AnthropicProvider._stringify_typeless_block(cb)})
            else:
                result.append(cb)
        return result or "(empty)"

    @staticmethod
    def _stringify_typeless_block(block: dict[str, Any]) -> str:
        return json.dumps(block, ensure_ascii=False, sort_keys=True, default=str)

    @staticmethod
    def _has_tool_use(msg: dict[str, Any]) -> bool:
        return isinstance((c := msg.get("content")), list) and any(isinstance(b, dict) and cast(dict[str, Any], b).get("type") == "tool_use" for b in cast(list[object], c))

    @staticmethod
    def _merge_consecutive(msgs: list[dict[str, Any]]) -> list[dict[str, Any]]:
        merged: list[dict[str, Any]] = []
        for msg in msgs:
            if merged and merged[-1]["role"] == msg["role"]:
                prev_c = [{"type": "text", "text": p}] if isinstance((p := merged[-1]["content"]), str) else p
                cur_c = [{"type": "text", "text": c}] if isinstance((c := msg["content"]), str) else c
                if isinstance(cur_c, list):
                    cast(list[Any], prev_c).extend(cast(list[Any], cur_c))
                merged[-1]["content"] = prev_c
            else:
                merged.append(msg)
        last_popped: dict[str, Any] | None = None
        while merged and merged[-1].get("role") == "assistant":
            last_popped = merged.pop()
        # Reassigning an assistant turn with tool_use to the user makes /messages reject it.
        if not merged and last_popped is not None and not AnthropicProvider._has_tool_use(last_popped):
            merged.append({"role": "user", "content": last_popped.get("content")})
        if merged and merged[0].get("role") == "assistant" and not AnthropicProvider._has_tool_use(merged[0]):
            merged.insert(0, {"role": "user", "content": "(conversation continued)"})
        return merged

    @staticmethod
    def _convert_tools(tools: list[dict[str, Any]] | None) -> list[dict[str, Any]] | None:
        if not tools:
            return None
        return [{"name": (fn := t.get("function", t)).get("name", ""), "input_schema": fn.get("parameters",
            {"type": "object", "properties": {}}),
            **({"description": desc} if (desc := fn.get("description")) else {}),
            **({"cache_control": t["cache_control"]} if "cache_control" in t else {})} for t in tools]

    @staticmethod
    def _convert_tool_choice(tool_choice: str | dict[str, Any] | None, thinking_enabled: bool = False) -> dict[str, Any] | None:
        if thinking_enabled or tool_choice in (None, "auto"):
            return {"type": "auto"}
        if tool_choice == "required":
            return {"type": "any"}
        if tool_choice == "none":
            return None
        if isinstance(tool_choice, dict) and (name := tool_choice.get("function", {}).get("name")):
            return {"type": "tool", "name": name}
        return {"type": "auto"}

    @classmethod
    def _apply_cache_control(cls, system: str | list[dict[str, Any]], messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None) -> tuple[str | list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]] | None]:
        marker = {"type": "ephemeral"}
        if isinstance(system, str) and system:
            system = [{"type": "text", "text": system, "cache_control": marker}]
        elif isinstance(system, list) and system:
            system = [*system[:-1], {**system[-1], "cache_control": marker}]
        new_msgs = list(messages)
        if len(new_msgs) >= 3:
            m = new_msgs[-2]
            if isinstance((c := m.get("content")), str):
                new_msgs[-2] = {**m, "content": [{"type": "text", "text": c, "cache_control": marker}]}
            elif isinstance(c, list) and c:
                nc = list(cast(list[dict[str, Any]], c))
                nc[-1] = {**nc[-1], "cache_control": marker}
                new_msgs[-2] = {**m, "content": nc}
        new_tools = list(tools) if tools else tools
        if new_tools:
            for idx in cls._tool_cache_marker_indices(new_tools):
                new_tools[idx] = {**new_tools[idx], "cache_control": marker}
        return system, new_msgs, new_tools

    def _build_kwargs(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None,
        model: str | None, max_tokens: int, temperature: float, reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None, supports_caching: bool = True) -> dict[str, Any]:
        raw_model = model or self.default_model
        model_name = self._spec.request_model_name(raw_model) if self._spec is not None else self._strip_prefix(raw_model)
        effort_lower, off_type = resolve_thinking_effort(model_name, reasoning_effort)
        check_binding = model_version_at_least(model_name, _PREFIX_BOUND_THINKING_MIN_VERSIONS) and any(
            msg.get("thinking_blocks") for msg in messages if msg.get("role") == "assistant")
        # Anthropic rejects block_binding when thinking is disabled.
        if check_binding and off_type:
            messages = [{k: v for k, v in msg.items() if k != "thinking_blocks"} for msg in messages]
        system, anthropic_msgs = self._convert_messages(self._sanitize_empty_content(messages))
        anthropic_tools = self._convert_tools(tools)
        if supports_caching:
            system, anthropic_msgs, anthropic_tools = self._apply_cache_control(system, anthropic_msgs, anthropic_tools)
        max_tokens = max(1, max_tokens)
        thinking_enabled = effort_lower not in (None, "", "none")
        adaptive_only = model_version_at_least(model_name, ADAPTIVE_ONLY_MIN_VERSIONS)
        omit_temperature = adaptive_only or model_name.lower() in _SAMPLING_DEPRECATED_MODELS
        kwargs: dict[str, Any] = {"model": model_name, "messages": anthropic_msgs, "max_tokens": max_tokens}
        if system:
            kwargs["system"] = system
        if minimax_effort := (self.provider_name == "minimax_anthropic" and model_name.lower() in MINIMAX_EFFORT_MODELS):
            if effort_lower in ("none", "minimal"):
                kwargs["output_config"] = {"effort": "low"}
            elif effort_lower and effort_lower != "adaptive":
                kwargs["output_config"] = {"effort": effort_lower}
        elif off_type:
            kwargs["thinking"] = {"type": off_type}
        elif effort_lower == "adaptive":
            kwargs["thinking"] = {"type": "adaptive"}
            if not omit_temperature:
                kwargs["temperature"] = 1.0
        elif thinking_enabled and adaptive_only:
            kwargs.update(thinking={"type": "adaptive"}, output_config={"effort": effort_lower})
        elif thinking_enabled:
            budget = max(8192, max_tokens) if effort_lower in {"high", "xhigh", "max"} else 1024 if effort_lower == "low" else 4096
            kwargs.update(thinking={"type": "enabled", "budget_tokens": budget}, max_tokens=max(max_tokens, budget + 4096))
            if not omit_temperature:
                kwargs["temperature"] = 1.0
        elif not omit_temperature:
            kwargs["temperature"] = temperature
        if anthropic_tools:
            kwargs["tools"] = anthropic_tools
            if tc := self._convert_tool_choice(tool_choice, thinking_enabled or minimax_effort):
                kwargs["tool_choice"] = tc
        headers = self.extra_headers
        # Only Anthropic can verify a replayed thinking signature against the current prefix.
        if check_binding and not off_type:
            kwargs.setdefault("thinking", {"type": "adaptive"})["block_binding"] = {"prefix_mismatch_behavior": "drop_block"}
            key = next((k for k in headers if k.lower() == "anthropic-beta"), "anthropic-beta")
            betas = [v.strip() for v in headers.get(key, "").split(",") if v.strip()]
            if _BINDING_BETA not in betas:
                headers = {**headers, key: ",".join([*betas, _BINDING_BETA])}
        if headers:
            kwargs["extra_headers"] = headers
        if self._extra_body:
            kwargs["extra_body"] = self._extra_body
        return kwargs

    @staticmethod
    def _parse_response(response: Any) -> LLMResponse:
        content_parts: list[str] = []
        tool_calls: list[ToolCallRequest] = []
        thinking_blocks: list[dict[str, Any]] = []
        seen_tool_ids: set[str] = set()
        for block in response.content:
            if block.type == "text":
                content_parts.append(block.text)
            elif block.type == "tool_use":
                tool_id = str(block.id or _gen_tool_id())
                if tool_id in seen_tool_ids:
                    original_id = tool_id
                    while tool_id in seen_tool_ids:
                        tool_id = _gen_tool_id()
                    logger.warning("remapping duplicate tool_use id from response: {} -> {}", original_id, tool_id)
                seen_tool_ids.add(tool_id)
                tool_calls.append(ToolCallRequest(id=tool_id, name=block.name, arguments=block.input))
            elif block.type == "thinking":
                thinking_blocks.append({"type": "thinking", "thinking": block.thinking, "signature": getattr(block, "signature", "")})
        finish_reason = {"tool_use": "tool_calls", "end_turn": "stop", "max_tokens": "length"}.get(response.stop_reason or "", response.stop_reason or "stop")
        usage: LLMUsage | None = None
        if response.usage:
            cw = int(v) if (v := getattr(response.usage, "cache_creation_input_tokens", None)) is not None else None
            cr = int(v) if (v := getattr(response.usage, "cache_read_input_tokens", None)) is not None else None
            usage = LLMUsage.reported(input_tokens=int(response.usage.input_tokens) + (cw or 0) + (cr or 0),
                output_tokens=int(response.usage.output_tokens), cache_read_tokens=cr, cache_write_tokens=cw)
        return LLMResponse(content="".join(content_parts) or None, tool_calls=tool_calls,
            finish_reason=finish_reason, usage=usage, thinking_blocks=thinking_blocks or None)

    @staticmethod
    def _is_streaming_required_error(e: Exception) -> bool:
        # The SDK refuses non-streaming calls whose token budget risks a 10-minute timeout (#2709).
        return isinstance(e, ValueError) and "streaming is required" in str(e).lower()

    async def chat(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: int = 4096, temperature: float = 0.7,
        reasoning_effort: str | None = None, tool_choice: str | dict[str, Any] | None = None) -> LLMResponse:
        kwargs = self._build_kwargs(await prepare_message_images(messages), tools, model, max_tokens, temperature, reasoning_effort, tool_choice)
        try:
            return self._parse_response(cast(Any, await self._client.messages.create(**kwargs)))
        except Exception as e:
            if self._is_streaming_required_error(e):
                return await self.chat_stream(messages=messages, tools=tools, model=model, max_tokens=max_tokens,
                    temperature=temperature, reasoning_effort=reasoning_effort, tool_choice=tool_choice)
            return self._handle_error(e)

    async def chat_stream(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None,
        model: str | None = None, max_tokens: int = 4096, temperature: float = 0.7,
        reasoning_effort: str | None = None, tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None) -> LLMResponse:
        kwargs = self._build_kwargs(await prepare_message_images(messages), tools, model, max_tokens, temperature, reasoning_effort, tool_choice)
        idle_timeout_s = resolve_stream_idle_timeout_s()
        kwargs["timeout"] = idle_timeout_s
        try:
            async with self._client.messages.stream(**kwargs) as stream:
                tool_blocks: dict[int, dict[str, str]] = {}
                # text_stream can stay silent for minutes while thinking or tool deltas arrive.
                while True:
                    try:
                        chunk = await asyncio.wait_for(stream.__anext__(), timeout=idle_timeout_s)
                    except StopAsyncIteration:
                        break
                    if chunk.type == "content_block_start" and getattr(block := getattr(chunk, "content_block", None), "type", None) == "tool_use":
                        index = int(getattr(chunk, "index", 0) or 0)
                        state = {"call_id": str(getattr(block, "id", "") or ""), "name": str(getattr(block, "name", "") or "")}
                        tool_blocks[index] = state
                        if on_tool_call_delta:
                            await on_tool_call_delta({"index": index, **state, "arguments_delta": ""})
                    elif chunk.type == "content_block_delta":
                        dtype = getattr(chunk.delta, "type", None)
                        if dtype == "thinking_delta" and on_thinking_delta and (piece := getattr(chunk.delta, "thinking", None) or ""):
                            await on_thinking_delta(piece)
                        elif dtype == "text_delta" and on_content_delta and (text := getattr(chunk.delta, "text", None) or ""):
                            await on_content_delta(text)
                        elif dtype == "input_json_delta" and on_tool_call_delta and (partial := getattr(chunk.delta, "partial_json", None) or ""):
                            index = int(getattr(chunk, "index", 0) or 0)
                            state = tool_blocks.get(index, {})
                            await on_tool_call_delta({"index": index, "call_id": state.get("call_id", ""), "name": state.get("name", ""), "arguments_delta": partial})
                response = await stream.get_final_message()
                if not response.stop_reason:
                    raise ConnectionError("Model stream ended before a stop reason was received")
            return self._parse_response(response)
        except asyncio.TimeoutError:
            return LLMResponse(content=f"Error calling LLM: stream stalled for more than {idle_timeout_s:g} seconds", finish_reason="error", error_kind="timeout")
        except Exception as e:
            return self._handle_error(e)

    def get_default_model(self) -> str: return self.default_model

    async def aclose(self) -> None: await self._client.close()
