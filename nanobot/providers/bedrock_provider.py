# pyright: reportMissingTypeStubs=false

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
from collections.abc import Awaitable, Callable, Iterator
from typing import Any, cast

from nanobot.providers.base import (
    LLMProvider,
    LLMResponse,
    LLMUsage,
    ToolCallRequest,
    parse_tool_arguments,
    resolve_stream_idle_timeout_s,
    tool_arguments_object_for_replay,
)
from nanobot.providers.claude_models import (
    ADAPTIVE_ONLY_MIN_VERSIONS,
    BETWEEN_TOOLS_MIN_VERSIONS,
    THINKING_ALWAYS_ON_MIN_VERSIONS,
    THINKING_DISABLE_MIN_VERSIONS,
    model_version_at_least,
)
from nanobot.providers.images import prepare_message_images

_IMAGE_DATA_URL = re.compile(r"^data:image/([a-zA-Z0-9.+-]+);base64,(.*)$", re.DOTALL)
_TEXT_BLOCK_TYPES = {"text", "input_text", "output_text"}
_NOOP_TOOL_NAME = "nanobot_noop"
# Bedrock models supporting four explicit checkpoints across tools, system and messages.
# https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
_CACHE_POINT_MODELS = {
    "claude-opus-4-1-20250805-v1:0", "claude-sonnet-4-5-20250929-v1:0",
    "claude-haiku-4-5-20251001-v1:0", "claude-opus-4-5-20251101-v1:0",
    "claude-opus-4-6-v1", "claude-sonnet-4-6", "claude-opus-4-7", "claude-opus-4-8",
    "claude-sonnet-5", "claude-opus-5", "claude-fable-5", "claude-mythos-5",
    "claude-fable-5-1", "claude-mythos-5-1", "claude-fable-5-2", "claude-mythos-5-2",
    "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5",
}
_CACHE_POINT: dict[str, Any] = {"cachePoint": {"type": "default"}}


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for key, value in override.items():
        if key in merged and isinstance(merged[key], dict) and isinstance(value, dict):
            merged[key] = _deep_merge(
                cast(dict[str, Any], merged[key]),
                cast(dict[str, Any], value),
            )
        else:
            merged[key] = value
    return merged


def _next_or_none(iterator: Iterator[dict[str, Any]]) -> dict[str, Any] | None:
    try:
        return next(iterator)
    except StopIteration:
        return None


class BedrockProvider(LLMProvider):
    """LLM provider using AWS Bedrock Runtime's Converse APIs."""

    def __init__(
        self,
        api_key: str | None = None,
        api_base: str | None = None,
        default_model: str = "bedrock/global.anthropic.claude-opus-4-7",
        *,
        region: str | None = None,
        profile: str | None = None,
        extra_body: dict[str, Any] | None = None,
        client: Any | None = None,
        provider_name: str = "bedrock",
    ):
        super().__init__(api_key, api_base, provider_name=provider_name)
        self.default_model = default_model
        self.region = region or os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
        self.profile = profile
        self._extra_body = extra_body or {}
        self._client = client if client is not None else self._make_client()

    def _make_client(self) -> Any:
        if self.api_key:
            os.environ["AWS_BEARER_TOKEN_BEDROCK"] = self.api_key
        try:
            import boto3
            from botocore.config import Config
        except ImportError as exc:  # pragma: no cover - exercised only without boto3 installed
            raise RuntimeError(
                "AWS Bedrock provider requires boto3. Run `nanobot plugins enable bedrock`."
            ) from exc

        session_kwargs: dict[str, Any] = {}
        if self.profile:
            session_kwargs["profile_name"] = self.profile
        boto3_module = cast(Any, boto3)
        session = boto3_module.Session(**session_kwargs)

        idle_timeout_s = resolve_stream_idle_timeout_s()
        client_kwargs: dict[str, Any] = {
            "config": Config(
                connect_timeout=idle_timeout_s, read_timeout=idle_timeout_s,
                retries={"total_max_attempts": 1},
            ),
        }
        if self.region:
            client_kwargs["region_name"] = self.region
        if self.api_base:
            client_kwargs["endpoint_url"] = self.api_base
        return session.client("bedrock-runtime", **client_kwargs)

    @staticmethod
    def _strip_prefix(model: str) -> str:
        if model.startswith("bedrock/"):
            return model[len("bedrock/"):]
        return model

    @staticmethod
    def _uses_adaptive_thinking_only(model: str) -> bool:
        # Same model rule as AnthropicProvider: these models reject sampling
        # parameters and manual thinking budgets.
        return model_version_at_least(model, ADAPTIVE_ONLY_MIN_VERSIONS)

    @staticmethod
    def _image_url_block(block: dict[str, Any]) -> dict[str, Any] | None:
        image_url = cast(dict[str, Any], block.get("image_url") or {})
        url = image_url.get("url", "")
        if not isinstance(url, str) or not url:
            return None
        match = _IMAGE_DATA_URL.match(url)
        if not match:
            return {"text": f"(image URL: {url})"}
        fmt = match.group(1).lower()
        if fmt == "jpg":
            fmt = "jpeg"
        try:
            data = base64.b64decode(match.group(2), validate=False)
        except Exception:
            return {"text": "(invalid image data)"}
        return {"image": {"format": fmt, "source": {"bytes": data}}}

    @classmethod
    def _content_blocks(cls, content: Any, *, for_tool_result: bool = False) -> list[dict[str, Any]]:
        if isinstance(content, str) or content is None:
            return [{"text": content or "(empty)"}]
        if not isinstance(content, list):
            if for_tool_result and isinstance(content, dict):
                return [{"json": content}]
            return [{"text": str(content)}]

        blocks: list[dict[str, Any]] = []
        for raw_item in cast(list[object], content):
            if not isinstance(raw_item, dict):
                blocks.append({"text": str(raw_item)})
                continue
            item = cast(dict[str, Any], raw_item)

            item_type = item.get("type")
            if item_type in _TEXT_BLOCK_TYPES or "text" in item:
                text = item.get("text")
                if text:
                    blocks.append({"text": str(text)})
                continue
            if item_type == "image_url":
                converted = cls._image_url_block(item)
                if converted:
                    blocks.append(converted)
                continue

            for key in ("text", "image", "document", "video", "json", "searchResult"):
                if key in item:
                    blocks.append({key: item[key]})
                    break
            else:
                blocks.append({"json": item} if for_tool_result else {"text": json.dumps(item)})

        return blocks or [{"text": "(empty)"}]

    @classmethod
    def _system_blocks(cls, content: Any) -> list[dict[str, Any]]:
        return [
            block for block in cls._content_blocks(content)
            if "text" in block or "cachePoint" in block or "guardContent" in block
        ]

    @classmethod
    def _tool_result_block(cls, msg: dict[str, Any]) -> dict[str, Any]:
        return {
            "toolResult": {
                "toolUseId": str(msg.get("tool_call_id") or ""),
                "content": cls._content_blocks(msg.get("content"), for_tool_result=True),
                "status": "success",
            }
        }

    @staticmethod
    def _tool_use_block(tool_call: dict[str, Any]) -> dict[str, Any] | None:
        function = tool_call.get("function")
        if not isinstance(function, dict):
            return None
        function = cast(dict[str, Any], function)
        args = tool_arguments_object_for_replay(function.get("arguments", {}))
        return {
            "toolUse": {
                "toolUseId": str(tool_call.get("id") or ""),
                "name": str(function.get("name") or ""),
                "input": args,
            }
        }

    @staticmethod
    def _reasoning_block(block: dict[str, Any]) -> dict[str, Any] | None:
        if block.get("type") not in {"thinking", "reasoning", "redacted_thinking"}:
            return None
        text = block.get("thinking") or block.get("text")
        signature = block.get("signature")
        if text and signature:
            return {
                "reasoningContent": {
                    "reasoningText": {"text": str(text), "signature": str(signature)}
                }
            }
        redacted = block.get("redactedContent")
        if redacted is None and isinstance(block.get("redactedContentBase64"), str):
            try:
                redacted = base64.b64decode(block["redactedContentBase64"])
            except Exception:
                redacted = None
        if redacted is not None:
            return {"reasoningContent": {"redactedContent": redacted}}
        return None

    @classmethod
    def _assistant_blocks(cls, msg: dict[str, Any]) -> list[dict[str, Any]]:
        blocks: list[dict[str, Any]] = []

        thinking_values = cast(list[object], msg.get("thinking_blocks") or [])
        for thinking_value in thinking_values:
            if isinstance(thinking_value, dict):
                thinking = cast(dict[str, Any], thinking_value)
                reasoning = cls._reasoning_block(thinking)
                if reasoning:
                    blocks.append(reasoning)

        content = msg.get("content")
        if isinstance(content, str) and content:
            blocks.append({"text": content})
        elif isinstance(content, list):
            blocks.extend(block for block in cls._content_blocks(content) if "text" in block)

        tool_call_values = cast(list[object], msg.get("tool_calls") or [])
        for tool_call_value in tool_call_values:
            if isinstance(tool_call_value, dict):
                tool_call = cast(dict[str, Any], tool_call_value)
                block = cls._tool_use_block(tool_call)
                if block:
                    blocks.append(block)

        return blocks or [{"text": ""}]

    @staticmethod
    def _has_tool_use(msg: dict[str, Any]) -> bool:
        content = msg.get("content")
        return isinstance(content, list) and any(
            isinstance(block, dict) and "toolUse" in block
            for block in cast(list[object], content)
        )

    @staticmethod
    def _merge_consecutive(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        merged: list[dict[str, Any]] = []
        for msg in messages:
            if merged and merged[-1].get("role") == msg.get("role"):
                prev = merged[-1].setdefault("content", [])
                cur: Any = msg.get("content") or []
                if not isinstance(prev, list):
                    prev = [{"text": str(prev)}]
                    merged[-1]["content"] = prev
                else:
                    prev = cast(list[Any], prev)
                if isinstance(cur, list):
                    prev.extend(cast(list[Any], cur))
                else:
                    prev.append({"text": str(cur)})
            else:
                merged.append(msg)

        last_popped: dict[str, Any] | None = None
        while merged and merged[-1].get("role") == "assistant":
            last_popped = merged.pop()
        if not merged and last_popped is not None and not BedrockProvider._has_tool_use(last_popped):
            merged.append({"role": "user", "content": last_popped.get("content") or [{"text": "(empty)"}]})
        if merged and merged[0].get("role") == "assistant" and not BedrockProvider._has_tool_use(merged[0]):
            merged.insert(0, {"role": "user", "content": [{"text": "(conversation continued)"}]})
        return merged

    def _convert_messages(
        self,
        messages: list[dict[str, Any]],
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        system: list[dict[str, Any]] = []
        converted: list[dict[str, Any]] = []

        for msg in messages:
            role = msg.get("role")
            content = msg.get("content")
            if role == "system":
                system.extend(self._system_blocks(content))
                continue
            if role == "tool":
                block = self._tool_result_block(msg)
                if converted and converted[-1].get("role") == "user":
                    converted[-1].setdefault("content", []).append(block)
                else:
                    converted.append({"role": "user", "content": [block]})
                continue
            if role == "assistant":
                converted.append({"role": "assistant", "content": self._assistant_blocks(msg)})
                continue
            if role == "user":
                converted.append({"role": "user", "content": self._content_blocks(content)})

        return system, self._merge_consecutive(converted)

    @staticmethod
    def _convert_tools(tools: list[dict[str, Any]] | None) -> list[dict[str, Any]] | None:
        if not tools:
            return None
        result: list[dict[str, Any]] = []
        for tool in tools:
            function_value = tool.get("function")
            func = (
                cast(dict[str, Any], function_value)
                if isinstance(function_value, dict)
                else tool
            )
            name = str(func.get("name") or "")
            if not name:
                continue
            spec: dict[str, Any] = {
                "name": name,
                "inputSchema": {
                    "json": func.get("parameters") or {"type": "object", "properties": {}}
                },
            }
            description = func.get("description")
            if description:
                spec["description"] = str(description)
            strict = func.get("strict", tool.get("strict"))
            if isinstance(strict, bool):
                spec["strict"] = strict
            result.append({"toolSpec": spec})
        return result or None

    @staticmethod
    def _contains_tool_blocks(messages: list[dict[str, Any]]) -> bool:
        for msg in messages:
            content = msg.get("content")
            if not isinstance(content, list):
                continue
            for block_value in cast(list[object], content):
                if isinstance(block_value, dict):
                    block = cast(dict[str, Any], block_value)
                    if "toolUse" in block or "toolResult" in block:
                        return True
        return False

    @staticmethod
    def _noop_tool() -> dict[str, Any]:
        return {
            "toolSpec": {
                "name": _NOOP_TOOL_NAME,
                "description": "Internal placeholder for Bedrock tool history validation.",
                "inputSchema": {"json": {"type": "object", "properties": {}}},
            }
        }

    @staticmethod
    def _convert_tool_choice(
        tool_choice: str | dict[str, Any] | None,
    ) -> dict[str, Any] | None:
        if tool_choice is None or tool_choice == "auto":
            return {"auto": {}}
        if tool_choice == "required":
            return {"any": {}}
        if tool_choice == "none":
            return None
        if isinstance(tool_choice, dict):
            function = cast(dict[str, Any], tool_choice.get("function", {}))
            name = function.get("name")
            if name:
                return {"tool": {"name": str(name)}}
        return {"auto": {}}

    @staticmethod
    def _adaptive_thinking(model: str, reasoning_effort: str | None) -> dict[str, Any]:
        if not reasoning_effort:
            return {}
        effort = reasoning_effort.lower()
        if effort == "none":
            # These models think by default, so omission would not honor an
            # explicit request to disable thinking.
            if model_version_at_least(model, THINKING_ALWAYS_ON_MIN_VERSIONS):
                return {"thinking": {"type": "adaptive"}, "output_config": {"effort": "low"}}
            if model_version_at_least(model, BETWEEN_TOOLS_MIN_VERSIONS):
                return {"thinking": {"type": "between_tools"}}
            if model_version_at_least(model, THINKING_DISABLE_MIN_VERSIONS):
                return {"thinking": {"type": "disabled"}}
            return {}
        if effort == "adaptive":
            return {"thinking": {"type": "adaptive"}}
        # Effort is a separate output setting, not a thinking field.
        return {"thinking": {"type": "adaptive"}, "output_config": {"effort": effort}}

    def _build_kwargs(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        model: str | None,
        max_tokens: int,
        temperature: float,
        reasoning_effort: str | None,
        tool_choice: str | dict[str, Any] | None,
    ) -> dict[str, Any]:
        model_id = self._strip_prefix(model or self.default_model)
        system, bedrock_messages = self._convert_messages(self._sanitize_empty_content(messages))
        if not bedrock_messages:
            bedrock_messages = [{"role": "user", "content": [{"text": "(empty)"}]}]

        kwargs: dict[str, Any] = {
            "modelId": model_id,
            "messages": bedrock_messages,
            "inferenceConfig": {"maxTokens": max(1, max_tokens)},
        }
        if system:
            kwargs["system"] = system
        adaptive_only = self._uses_adaptive_thinking_only(model_id)
        if not adaptive_only:
            kwargs["inferenceConfig"]["temperature"] = temperature

        additional: dict[str, Any] = {}
        if adaptive_only:
            additional = self._adaptive_thinking(model_id, reasoning_effort)
        if self._extra_body:
            additional = _deep_merge(additional, self._extra_body)
        if additional:
            kwargs["additionalModelRequestFields"] = additional

        bedrock_tools = self._convert_tools(tools)
        tool_config: dict[str, Any] | None = None
        if bedrock_tools:
            tool_config = {"tools": bedrock_tools}
            choice = self._convert_tool_choice(tool_choice)
            if choice:
                tool_config["toolChoice"] = choice
        elif self._contains_tool_blocks(bedrock_messages):
            tool_config = {"tools": [self._noop_tool()]}

        if tool_config:
            kwargs["toolConfig"] = tool_config

        if self._supports_cache_points(model_id):
            self._apply_cache_points(kwargs)

        return kwargs

    @staticmethod
    def _supports_cache_points(model_id: str) -> bool:
        # Foundation model and inference profile ARNs end in the same ID as short names.
        resource = model_id.rsplit("/", 1)[-1]
        provider, _, model = resource.rpartition(".")
        return provider.rsplit(".", 1)[-1] == "anthropic" and model in _CACHE_POINT_MODELS

    @classmethod
    def _apply_cache_points(cls, kwargs: dict[str, Any]) -> None:
        """Mirror AnthropicProvider._apply_cache_control with Converse cachePoint blocks."""
        system = cast(list[dict[str, Any]], kwargs.get("system") or [])
        if system:
            kwargs["system"] = [*system, dict(_CACHE_POINT)]

        tool_config = cast(dict[str, Any] | None, kwargs.get("toolConfig"))
        if tool_config:
            tools = cast(list[dict[str, Any]], tool_config["tools"])
            specs = [cast(dict[str, Any], tool.get("toolSpec") or {}) for tool in tools]
            marked_tools = list(tools)
            for idx in sorted(cls._tool_cache_marker_indices(specs), reverse=True):
                marked_tools.insert(idx + 1, dict(_CACHE_POINT))
            kwargs["toolConfig"] = {**tool_config, "tools": marked_tools}

        messages = cast(list[dict[str, Any]], kwargs["messages"])
        if len(messages) >= 3:
            prev = messages[-2]
            content = cast(list[dict[str, Any]], prev["content"])
            marked_messages = list(messages)
            marked_messages[-2] = {**prev, "content": [*content, dict(_CACHE_POINT)]}
            kwargs["messages"] = marked_messages

    @staticmethod
    def _finish_reason(stop_reason: str | None) -> str:
        return {
            "end_turn": "stop",
            "tool_use": "tool_calls",
            "max_tokens": "length",
        }.get(stop_reason or "", stop_reason or "stop")

    @staticmethod
    def _usage(usage: dict[str, Any] | None) -> LLMUsage | None:
        if not usage:
            return None

        def _optional_count(key: str) -> int | None:
            raw = usage.get(key)
            return int(raw) if raw is not None else None

        cache_read = _optional_count("cacheReadInputTokens")
        cache_write = _optional_count("cacheWriteInputTokens")
        logical_input = int(usage.get("inputTokens") or 0) + (cache_read or 0) + (
            cache_write or 0
        )
        return LLMUsage.reported(
            input_tokens=logical_input,
            output_tokens=int(usage.get("outputTokens") or 0),
            cache_read_tokens=cache_read,
            cache_write_tokens=cache_write,
        )

    @staticmethod
    def _parse_reasoning(block: dict[str, Any]) -> tuple[str | None, dict[str, Any] | None]:
        reasoning = block.get("reasoningContent")
        if not isinstance(reasoning, dict):
            return None, None
        reasoning = cast(dict[str, Any], reasoning)
        text_obj = reasoning.get("reasoningText")
        if isinstance(text_obj, dict):
            text_obj = cast(dict[str, Any], text_obj)
            text = text_obj.get("text")
            if isinstance(text, str):
                return text, {
                    "type": "thinking",
                    "thinking": text,
                    "signature": text_obj.get("signature", ""),
                }
        redacted = reasoning.get("redactedContent")
        if redacted is not None:
            if isinstance(redacted, (bytes, bytearray)):
                encoded = base64.b64encode(bytes(redacted)).decode("ascii")
                return None, {"type": "redacted_thinking", "redactedContentBase64": encoded}
            return None, {"type": "redacted_thinking", "redactedContent": redacted}
        return None, None

    @classmethod
    def _parse_response(cls, response: dict[str, Any]) -> LLMResponse:
        content_parts: list[str] = []
        reasoning_parts: list[str] = []
        tool_calls: list[ToolCallRequest] = []
        thinking_blocks: list[dict[str, Any]] = []
        output = cast(dict[str, Any], response.get("output") or {})
        message = cast(dict[str, Any], output.get("message") or {})

        content_blocks = cast(list[object], message.get("content") or [])
        for block_value in content_blocks:
            if not isinstance(block_value, dict):
                continue
            block = cast(dict[str, Any], block_value)
            if isinstance(block.get("text"), str):
                content_parts.append(cast(str, block["text"]))
            tool_use = block.get("toolUse")
            if isinstance(tool_use, dict):
                tool_use = cast(dict[str, Any], tool_use)
                arguments = tool_use.get("input", {})
                tool_calls.append(ToolCallRequest(
                    id=str(tool_use.get("toolUseId") or ""),
                    name=str(tool_use.get("name") or ""),
                    arguments=arguments,
                ))
            reasoning_text, thinking = cls._parse_reasoning(block)
            if reasoning_text:
                reasoning_parts.append(reasoning_text)
            if thinking:
                thinking_blocks.append(thinking)

        return LLMResponse(
            content="".join(content_parts) or None,
            tool_calls=tool_calls,
            finish_reason=cls._finish_reason(cast(str | None, response.get("stopReason"))),
            usage=cls._usage(cast(dict[str, Any] | None, response.get("usage"))),
            reasoning_content="".join(reasoning_parts) or None,
            thinking_blocks=thinking_blocks or None,
        )

    @classmethod
    def _parse_stream_event(
        cls,
        event: dict[str, Any],
        *,
        content_parts: list[str],
        reasoning_parts: list[str],
        thinking_blocks: list[dict[str, Any]],
        tool_buffers: dict[int, dict[str, Any]],
        state: dict[str, Any],
    ) -> str | None:
        if "contentBlockStart" in event:
            data = cast(dict[str, Any], event["contentBlockStart"])
            idx = int(data.get("contentBlockIndex") or 0)
            start = cast(dict[str, Any], data.get("start") or {})
            tool_use = start.get("toolUse")
            if isinstance(tool_use, dict):
                tool_use = cast(dict[str, Any], tool_use)
                tool_buffers[idx] = {
                    "id": str(tool_use.get("toolUseId") or ""),
                    "name": str(tool_use.get("name") or ""),
                    "input": "",
                }
            return None

        if "contentBlockDelta" in event:
            data = cast(dict[str, Any], event["contentBlockDelta"])
            idx = int(data.get("contentBlockIndex") or 0)
            delta = cast(dict[str, Any], data.get("delta") or {})
            text = delta.get("text")
            if isinstance(text, str):
                content_parts.append(text)
                return text
            tool_delta = delta.get("toolUse")
            if isinstance(tool_delta, dict):
                tool_delta = cast(dict[str, Any], tool_delta)
                buf = tool_buffers.setdefault(idx, {"id": "", "name": "", "input": ""})
                if isinstance(tool_delta.get("input"), str):
                    buf["input"] += tool_delta["input"]
            reasoning = delta.get("reasoningContent")
            if isinstance(reasoning, dict):
                reasoning = cast(dict[str, Any], reasoning)
                reasoning_buffers = cast(
                    dict[int, dict[str, Any]],
                    state.setdefault("reasoning_buffers", {}),
                )
                buf = reasoning_buffers.setdefault(
                    idx, {"text": "", "signature": "", "redactedContent": None}
                )
                if isinstance(reasoning.get("text"), str):
                    buf["text"] += reasoning["text"]
                    reasoning_parts.append(reasoning["text"])
                if isinstance(reasoning.get("signature"), str):
                    buf["signature"] = reasoning["signature"]
                if reasoning.get("redactedContent") is not None:
                    buf["redactedContent"] = reasoning["redactedContent"]
            return None

        if "contentBlockStop" in event:
            stop = cast(dict[str, Any], event["contentBlockStop"] or {})
            idx = int(stop.get("contentBlockIndex") or 0)
            reasoning_buffers = cast(
                dict[int, dict[str, Any]],
                state.setdefault("reasoning_buffers", {}),
            )
            reasoning_buf = reasoning_buffers.pop(idx, None)
            if reasoning_buf:
                if reasoning_buf.get("text"):
                    thinking_blocks.append({
                        "type": "thinking",
                        "thinking": reasoning_buf["text"],
                        "signature": reasoning_buf.get("signature", ""),
                    })
                elif reasoning_buf.get("redactedContent") is not None:
                    redacted = reasoning_buf["redactedContent"]
                    if isinstance(redacted, (bytes, bytearray)):
                        redacted_block = {
                            "type": "redacted_thinking",
                            "redactedContentBase64": base64.b64encode(bytes(redacted)).decode("ascii"),
                        }
                    else:
                        redacted_block = {
                            "type": "redacted_thinking",
                            "redactedContent": redacted,
                        }
                    thinking_blocks.append({
                        **redacted_block,
                    })
            return None

        if "messageStop" in event:
            message_stop = cast(dict[str, Any], event["messageStop"] or {})
            state["stop_reason"] = message_stop.get("stopReason")
            return None

        if "metadata" in event:
            metadata = cast(dict[str, Any], event["metadata"] or {})
            if isinstance(metadata.get("usage"), dict):
                state["usage"] = metadata["usage"]
            return None

        return None

    @classmethod
    def _stream_result(
        cls,
        *,
        content_parts: list[str],
        reasoning_parts: list[str],
        thinking_blocks: list[dict[str, Any]],
        tool_buffers: dict[int, dict[str, Any]],
        state: dict[str, Any],
    ) -> LLMResponse:
        tool_calls: list[ToolCallRequest] = []
        for buf in tool_buffers.values():
            args: Any = {}
            if buf.get("input"):
                args = parse_tool_arguments(buf["input"])
            tool_calls.append(ToolCallRequest(
                id=buf.get("id") or "",
                name=buf.get("name") or "",
                arguments=args,
            ))
        return LLMResponse(
            content="".join(content_parts) or None,
            tool_calls=tool_calls,
            finish_reason=cls._finish_reason(state.get("stop_reason")),
            usage=cls._usage(state.get("usage")),
            reasoning_content="".join(reasoning_parts) or None,
            thinking_blocks=thinking_blocks or None,
        )

    @classmethod
    def _handle_error(cls, e: Exception) -> LLMResponse:
        response_value = getattr(e, "response", None)
        response = (
            cast(dict[str, Any], response_value)
            if isinstance(response_value, dict)
            else {}
        )
        metadata_value = response.get("ResponseMetadata", {})
        metadata = (
            cast(dict[str, Any], metadata_value)
            if isinstance(metadata_value, dict)
            else {}
        )
        headers = metadata.get("HTTPHeaders")
        error_value = response.get("Error", {})
        error_obj = (
            cast(dict[str, Any], error_value)
            if isinstance(error_value, dict)
            else {}
        )
        message = error_obj.get("Message")
        code = error_obj.get("Code")
        status_code = metadata.get("HTTPStatusCode")
        body = cast(str, message or str(e))
        retry_after = cls._extract_retry_after_from_headers(headers)
        if retry_after is None:
            retry_after = cls._extract_retry_after(body)

        error_name = e.__class__.__name__.lower()
        error_kind = None
        if "timeout" in error_name:
            error_kind = "timeout"
        elif "connection" in error_name or "endpoint" in error_name:
            error_kind = "connection"

        code_text = str(code or "").lower()
        should_retry = None
        if status_code is not None:
            should_retry = int(status_code) == 429 or int(status_code) >= 500
        if any(token in code_text for token in ("throttl", "timeout", "unavailable", "modelnotready")):
            should_retry = True

        return LLMResponse(
            content=f"Error: {str(body).strip()[:500]}",
            finish_reason="error",
            retry_after=retry_after,
            error_status_code=int(status_code) if status_code is not None else None,
            error_kind=error_kind,
            error_type=code_text or None,
            error_code=code_text or None,
            error_retry_after_s=retry_after,
            error_should_retry=should_retry,
        )

    async def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
    ) -> LLMResponse:
        try:
            kwargs = self._build_kwargs(
                await prepare_message_images(messages), tools, model, max_tokens, temperature, reasoning_effort, tool_choice
            )
            response = cast(
                dict[str, Any],
                await asyncio.to_thread(self._client.converse, **kwargs),
            )
            return self._parse_response(response)
        except Exception as e:
            return self._handle_error(e)

    async def chat_stream(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        model: str | None = None,
        max_tokens: int = 4096,
        temperature: float = 0.7,
        reasoning_effort: str | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        on_content_delta: Callable[[str], Awaitable[None]] | None = None,
        on_thinking_delta: Callable[[str], Awaitable[None]] | None = None,
        on_tool_call_delta: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> LLMResponse:
        _ = on_thinking_delta, on_tool_call_delta
        idle_timeout_s = resolve_stream_idle_timeout_s()
        content_parts: list[str] = []
        reasoning_parts: list[str] = []
        thinking_blocks: list[dict[str, Any]] = []
        tool_buffers: dict[int, dict[str, Any]] = {}
        state: dict[str, Any] = {}

        try:
            kwargs = self._build_kwargs(
                await prepare_message_images(messages), tools, model, max_tokens, temperature, reasoning_effort, tool_choice
            )
            response = cast(
                dict[str, Any],
                await asyncio.wait_for(
                    asyncio.to_thread(self._client.converse_stream, **kwargs),
                    timeout=idle_timeout_s,
                ),
            )
            stream = cast(Iterator[dict[str, Any]], iter(response.get("stream") or []))
            while True:
                event = await asyncio.wait_for(
                    asyncio.to_thread(_next_or_none, stream),
                    timeout=idle_timeout_s,
                )
                if event is None:
                    break
                delta = self._parse_stream_event(
                    event,
                    content_parts=content_parts,
                    reasoning_parts=reasoning_parts,
                    thinking_blocks=thinking_blocks,
                    tool_buffers=tool_buffers,
                    state=state,
                )
                if delta and on_content_delta:
                    await on_content_delta(delta)
            if not state.get("stop_reason"):
                raise ConnectionError("Model stream ended before a stop reason was received")
            return self._stream_result(
                content_parts=content_parts,
                reasoning_parts=reasoning_parts,
                thinking_blocks=thinking_blocks,
                tool_buffers=tool_buffers,
                state=state,
            )
        except asyncio.TimeoutError:
            return LLMResponse(
                content=(
                    f"Error calling LLM: stream stalled for more than "
                    f"{idle_timeout_s:g} seconds"
                ),
                finish_reason="error",
                error_kind="timeout",
            )
        except Exception as e:
            return self._handle_error(e)

    def get_default_model(self) -> str:
        return self.default_model
