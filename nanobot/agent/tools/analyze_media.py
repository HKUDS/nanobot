"""Explicit, direct-to-OpenAI analysis of a single local recording."""

from __future__ import annotations

import asyncio
import base64
import re
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import httpx
from loguru import logger

from nanobot.agent.skill_metadata import BUILTIN_SKILLS_DIR
from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.schema import NumberSchema, StringSchema, tool_parameters_schema
from nanobot.execution.files import WorkspaceFiles

if TYPE_CHECKING:
    from nanobot.agent.tools.registry import ToolRegistry
    from nanobot.config.schema import Config

_BASE = "https://api.openai.com/v1"
_MODEL = "gpt-6.3-astra"
_MAX_START_SECONDS = 2**31 - 1


def _inline_audio(mime: str, raw: bytes) -> dict[str, str]:
    return {"type": "input_audio", "audio_url": f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"}


def _mime(suffix: str, data: bytes) -> str:
    if suffix == ".wav" and data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        return "audio/wav"
    if suffix == ".mp3" and (data.startswith(b"ID3") or (len(data) >= 2 and data[0] == 255 and data[1] & 0xe0 == 0xe0)):
        return "audio/mpeg"
    if suffix == ".mp4" and len(data) >= 12 and data[4:8] == b"ftyp":
        return "video/mp4"
    raise ValueError("Expected a WAV, MP3, or MP4 recording with a matching file header.")


class AnalyzeMediaTool(Tool):
    # Installed in configured runtimes only, never by credential-free discovery.
    _plugin_discoverable = False

    @property
    def name(self) -> str:
        return "analyze_media"

    @property
    def parameters(self) -> dict[str, Any]:
        params = tool_parameters_schema(
            path=StringSchema("Local recording selected by the user.", min_length=1),
            question=StringSchema("What to examine in the recording.", min_length=1, max_length=4000),
            required=["path", "question"],
        )
        if self._provider == "openai_codex":
            params["properties"]["start_seconds"] = NumberSchema(
                description="MP4 only: start of the 12-second visual sampling window (default 0).",
                minimum=0, maximum=_MAX_START_SECONDS,
            ).to_json_schema()
        return params

    @property
    def description(self) -> str:
        route = ("WAV or sampled MP4 images (up to 12s, no audio; requires NANOBOT_FFMPEG) "
                 "to OpenAI Codex (OAuth)" if self._provider == "openai_codex" else
                 "WAV, MP3 or MP4 to the OpenAI API")
        return (f"Send {route} for analysis with GPT-6.3 Astra. "
                "Use only when the user requests analysis of that recording.")

    def __init__(self, workspace: Path, max_bytes: int, provider: Literal["openai", "openai_codex"],
                 *, api_key: str | None = None, proxy: str | None = None) -> None:
        self._provider = provider
        self._key = api_key
        self._proxy = proxy
        self._limit = max_bytes
        # Keep uploads confined even when the rest of the session has full access.
        self._files = WorkspaceFiles(
            workspace=workspace, sandbox_restricts_workspace=True,
            builtin_skills=BUILTIN_SKILLS_DIR, skill_read_roots=lambda _workspace, _target: (),
        )

    def _read(self, path: str) -> tuple[str, bytes]:
        if "://" in path or path.replace("\\", "/").startswith("//"):
            raise ValueError("Expected a local file, not a URL or network path.")
        file = self._files.read_file(path)
        if self._provider == "openai_codex" and file.suffix not in {".wav", ".mp4"}:
            raise ValueError("The Codex audio route accepts WAV only; no file was sent.")
        with file.open() as (stream, size):
            if not 0 < size <= self._limit:
                raise ValueError(f"Media must contain 1 to {self._limit} bytes.")
            raw = stream.read(self._limit + 1)
        if len(raw) > self._limit:
            raise ValueError(f"Media exceeds {self._limit} bytes.")
        return _mime(file.suffix, raw), raw

    async def execute(self, path: str, question: str, start_seconds: object = None, **kwargs: Any) -> str:  # pyright: ignore[reportIncompatibleMethodOverride]
        if not question.strip() or len(question) > 4000:
            return ToolResult.error("Provide a question of 1 to 4000 characters.")
        try:
            mime, raw = await asyncio.to_thread(self._read, path)
        except (OSError, RuntimeError):
            return ToolResult.error("Media is not a readable, permitted local file.")
        except ValueError as exc:
            return ToolResult.error(str(exc))

        start_ms = 0
        if start_seconds is not None:
            if self._provider != "openai_codex" or mime != "video/mp4":
                return ToolResult.error("start_seconds applies only to Codex MP4 analysis.")
            if (isinstance(start_seconds, bool) or not isinstance(start_seconds, (int, float))
                    or not 0 <= start_seconds <= _MAX_START_SECONDS):
                return ToolResult.error("Provide a finite, nonnegative start_seconds within the supported range.")
            start_ms = round(start_seconds * 1000)
        if self._provider == "openai_codex":
            return await self._codex_media(question, mime, raw, start_ms)

        try:
            async with httpx.AsyncClient(
                base_url=_BASE, headers={"Authorization": f"Bearer {self._key}"},
                timeout=120, follow_redirects=False, trust_env=False, proxy=self._proxy,
            ) as client:
                return await self._analyze(client, question, mime, raw)
        except httpx.HTTPStatusError as exc:
            return ToolResult.error(f"OpenAI media request failed (HTTP {exc.response.status_code}).")
        except httpx.RequestError:
            return ToolResult.error("Could not complete the OpenAI media request.")
        except (KeyError, TypeError, ValueError, AttributeError):
            return ToolResult.error("OpenAI returned an unexpected media response.")

    async def _codex_media(self, question: str, mime: str, raw: bytes, start_ms: int) -> str:
        from nanobot.providers import langfuse
        from nanobot.providers.openai_codex_provider import OpenAICodexProvider

        # Codex's optional request tracing includes the full inline recording.
        if langfuse.requested():
            return ToolResult.error("Codex media analysis requires request tracing to be disabled.")
        content: list[dict[str, Any]] = []
        notice = ""
        if mime == "video/mp4":
            from nanobot.agent.tools._media_frames import WINDOW_SECONDS, sample_mp4

            try:
                frames = await sample_mp4(raw, start_ms)
            except ValueError as exc:
                return ToolResult.error(str(exc))
            except OSError:
                return ToolResult.error("Could not run the local MP4 sampler; no frames were sent.")
            notice = (f"Visual samples only: {len(frames)} frame(s) at {frames[0][0] / 1000:.3f}–"
                      f"{frames[-1][0] / 1000:.3f}s from recording start. "
                      f"Requested window: up to {WINDOW_SECONDS}s starting at {start_ms / 1000:.3f}s. No audio.")
            content.append({"type": "text", "text": notice})
            for ms, jpeg in frames:
                content.append({"type": "text", "text": f"Frame at {ms / 1000:.3f}s:"})
                url = "data:image/jpeg;base64," + base64.b64encode(jpeg).decode("ascii")
                content.append({"type": "image_url", "image_url": {"url": url}})
        else:
            content.append(_inline_audio(mime, raw))
        content.append({"type": "text", "text": question})
        provider = OpenAICodexProvider(default_model=_MODEL, proxy=self._proxy)
        try:
            reply = await provider.chat(messages=[{"role": "user", "content": content}], model=_MODEL, tools=None)
            if reply.finish_reason != "stop" or not reply.content:
                return ToolResult.error("Codex did not complete media analysis; check OAuth login and model access.")
            return f"{notice}\n{reply.content}" if notice else reply.content
        except Exception:
            return ToolResult.error("Could not complete the Codex media request; no fallback was used.")
        finally:
            await provider.aclose()

    async def _analyze(self, client: httpx.AsyncClient, question: str, mime: str, raw: bytes) -> str:
        file_id = None
        tools: list[dict[str, str]] = []
        try:
            if mime == "video/mp4":
                upload = await client.post(
                    "files", files={"file": ("recording.mp4", raw, mime)},
                    data={"purpose": "user_data", "expires_after[anchor]": "created_at",
                          "expires_after[seconds]": "3600"},
                )
                remote_id = upload.raise_for_status().json()["id"]
                if not isinstance(remote_id, str) or not re.fullmatch(r"file-[\w-]+", remote_id, re.ASCII):
                    raise ValueError("Invalid file ID")
                file_id = remote_id
                media = {"type": "input_video_reference", "execution": "server", "file_id": file_id}
                tools.append({"type": "video_read", "execution": "server"})
            else:
                media = _inline_audio(mime, raw)
            response = await client.post("responses", json={
                "model": _MODEL, "store": False, "max_output_tokens": 4096, "tools": tools,
                "input": [{"role": "user", "content": [media, {"type": "input_text", "text": question}]}],
            })
            body = response.raise_for_status().json()
            if body.get("status") != "completed":
                return ToolResult.error("OpenAI did not complete the media analysis.")
            text = "\n".join(part["text"] for item in body["output"] if item.get("type") == "message"
                             for part in item["content"] if part.get("type") == "output_text").strip()
            return text or ToolResult.error("OpenAI returned no media analysis text.")
        finally:
            if file_id is not None:
                try:
                    (await client.delete(f"files/{file_id}", timeout=10)).raise_for_status()
                except httpx.HTTPError:
                    logger.warning("Could not delete the OpenAI media upload; one-hour expiry was requested.")


def register_analyze_media(config: Config, registry: ToolRegistry, workspace: Path) -> None:
    settings = config.tools.analyze_media
    if not settings.enabled or not config.tools.file.enable:
        return
    if settings.provider == "openai_codex":
        proxy = config.network.resolve_proxy(config.providers.openai_codex.use_proxy)
        registry.register(AnalyzeMediaTool(workspace, settings.max_file_bytes, "openai_codex", proxy=proxy))
        return
    provider = config.providers.openai
    key = (provider.api_key or "").strip()
    if not key or "${" in key or (provider.api_base or _BASE).rstrip("/") != _BASE:
        logger.warning("analyze_media requires a configured direct OpenAI API key and endpoint.")
        return
    proxy = config.network.resolve_proxy(provider.use_proxy)
    registry.register(AnalyzeMediaTool(workspace, settings.max_file_bytes, "openai", api_key=key, proxy=proxy))
