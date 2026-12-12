import asyncio
import base64
import json
import wave
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from nanobot.agent.tools.analyze_media import register_analyze_media
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.config.schema import Config
from nanobot.execution.files import exclude_file_paths
from nanobot.providers.base import LLMResponse
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    build_workspace_scope,
    reset_workspace_scope,
)


def registered(config, workspace):
    registry = ToolRegistry()
    register_analyze_media(config, registry, workspace)
    return registry.get("analyze_media")


@pytest.fixture
def config():
    cfg = Config()
    cfg.tools.analyze_media.enabled = True
    cfg.providers.openai.api_key = "test-direct"
    return cfg


@pytest.fixture
def recording(tmp_path):
    path = tmp_path / "private name.wav"
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        stream.writeframes(b"\0\0" * 80)
    return path


def intercept(monkeypatch, handle, *, proxy=None):
    client = httpx.AsyncClient

    def factory(**kwargs):
        assert kwargs["trust_env"] is kwargs["follow_redirects"] is False
        assert kwargs.pop("proxy") == proxy
        return client(**kwargs, transport=httpx.MockTransport(handle))

    monkeypatch.setattr(httpx, "AsyncClient", factory)


def completed():
    return httpx.Response(200, json={"status": "completed", "output": [
        {"type": "reasoning"}, {"type": "message", "content": [{"type": "output_text", "text": "quiet"}]},
    ]})


def test_registration_requires_explicit_official_route(config, tmp_path, monkeypatch):
    assert registered(Config(), tmp_path) is None
    assert registered(config, tmp_path).name == "analyze_media"
    config.providers.openai.api_base = "https://api.openai.com.example/v1"
    assert registered(config, tmp_path) is None
    config.providers.openai.api_base = None
    config.providers.openai.api_key = None
    config.providers.openrouter.api_key = "different-test-key"
    monkeypatch.setenv("OPENAI_API_KEY", "ignored")
    assert registered(config, tmp_path) is None
    config.tools.analyze_media.provider = "openai_codex"
    assert "OAuth" in registered(config, tmp_path).description
    config.tools.file.enable = False
    assert registered(config, tmp_path) is None


async def test_audio_inline_direct(config, tmp_path, recording, monkeypatch):
    def handle(req):
        assert str(req.url) == "https://api.openai.com/v1/responses"
        assert req.headers["authorization"] == "Bearer test-direct"
        body = json.loads(req.content)
        assert (body["model"], body["store"], body["tools"]) == ("gpt-6.3-astra", False, [])
        audio, question = body["input"][0]["content"]
        assert question == {"type": "input_text", "text": "What sound?"}
        assert audio == {"type": "input_audio", "audio_url": "data:audio/wav;base64," +
                         base64.b64encode(recording.read_bytes()).decode()}
        return completed()

    config.network.proxy = "http://configured.invalid:8888"
    config.providers.openai.use_proxy = True
    intercept(monkeypatch, handle, proxy=config.network.proxy)
    monkeypatch.setenv("OPENAI_BASE_URL", "https://not-openai.invalid")
    assert await registered(config, tmp_path).execute(recording.name, "What sound?") == "quiet"


@pytest.mark.parametrize("outcome", ["success", "api_error", "cancel", "delete_error", "redirect"])
async def test_hosted_video_lifecycle(config, tmp_path, monkeypatch, outcome):
    video = tmp_path / "sensitive name.mp4"
    video.write_bytes(b"\0\0\0\x18ftypisom\0\0\0\x01isommp41")
    calls = []

    def handle(req):
        assert req.url.host == "api.openai.com"
        calls.append((req.method, req.url.path))
        if req.url.path == "/v1/files":
            assert video.read_bytes() in req.content and video.name.encode() not in req.content
            for value in (b'user_data', b'expires_after[anchor]', b'created_at', b'expires_after[seconds]', b'3600'):
                assert value in req.content
            return httpx.Response(200, json={"id": "file-test"})
        if req.url.path == "/v1/responses":
            body = json.loads(req.content)
            assert body["tools"] == [{"type": "video_read", "execution": "server"}]
            assert body["input"][0]["content"][0] == {
                "type": "input_video_reference", "execution": "server", "file_id": "file-test"}
            if outcome == "api_error":
                return httpx.Response(403, text="private error body")
            if outcome == "cancel":
                raise asyncio.CancelledError
            if outcome == "redirect":
                return httpx.Response(307, headers={"Location": "https://not-openai.invalid"})
            return completed()
        assert req.method == "DELETE"
        return httpx.Response(500 if outcome == "delete_error" else 200)

    intercept(monkeypatch, handle)
    pending = registered(config, tmp_path).execute(video.name, "Describe it")
    if outcome == "cancel":
        with pytest.raises(asyncio.CancelledError):
            await pending
    else:
        result = await pending
        if outcome in ("api_error", "redirect"):
            assert result.is_error and "private error body" not in result
        else:
            assert result == "quiet"
    assert calls == [("POST", "/v1/files"), ("POST", "/v1/responses"), ("DELETE", "/v1/files/file-test")]


async def test_file_policy_before_network(config, tmp_path, recording, monkeypatch):
    monkeypatch.setattr(httpx, "AsyncClient", lambda **_: pytest.fail("unexpected network client"))
    config.tools.analyze_media.max_file_bytes = recording.stat().st_size - 1
    tool = registered(config, tmp_path)
    assert "bytes" in await tool.execute(recording.name, "read")
    other = tmp_path / "other-project"
    other.mkdir()
    token = bind_workspace_scope(build_workspace_scope(other, "full"))
    try:
        assert "permitted" in await tool.execute(str(recording), "read")
        (other / "fake.wav").write_text("not media")
        assert "header" in await tool.execute("fake.wav", "read")
        with exclude_file_paths(other / "fake.wav"):
            assert "permitted" in await tool.execute("fake.wav", "read")
    finally:
        reset_workspace_scope(token)
    assert "local file" in await tool.execute("https://example.org/audio.wav", "read")


@pytest.mark.parametrize("outcome", ["success", "error", "exception", "cancel"])
async def test_codex_wav_only_no_fallback(config, tmp_path, recording, monkeypatch, outcome):
    config.tools.analyze_media.provider = "openai_codex"
    config.providers.openai_codex.use_proxy = True
    config.network.proxy = "http://configured.invalid:8888"
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **_: pytest.fail("unexpected direct client"))
    provider = MagicMock()
    provider.chat = AsyncMock(return_value=LLMResponse(content="quiet"))
    provider.aclose = AsyncMock()
    factory = MagicMock(return_value=provider)
    monkeypatch.setattr("nanobot.providers.openai_codex_provider.OpenAICodexProvider", factory)
    tool = registered(config, tmp_path)
    (tmp_path / "v.mp3").touch()
    assert "WAV only" in await tool.execute("v.mp3", "read")
    factory.assert_not_called()

    if outcome == "error":
        provider.chat.return_value = LLMResponse(content="private details", finish_reason="error")
    elif outcome == "exception":
        provider.chat.side_effect = RuntimeError("private details")
    elif outcome == "cancel":
        provider.chat.side_effect = asyncio.CancelledError
    pending = tool.execute(recording.name, "Listen")
    if outcome == "cancel":
        with pytest.raises(asyncio.CancelledError):
            await pending
    else:
        result = await pending
        if outcome == "success":
            assert result == "quiet"
        else:
            assert result.is_error and "private details" not in result
    factory.assert_called_once_with(default_model="gpt-6.3-astra", proxy=config.network.proxy)
    provider.chat.assert_awaited_once_with(model="gpt-6.3-astra", tools=None, messages=[{"role": "user", "content": [
        {"type": "input_audio", "audio_url": "data:audio/wav;base64," + base64.b64encode(recording.read_bytes()).decode()},
        {"type": "text", "text": "Listen"},
    ]}])
    provider.aclose.assert_awaited_once()


async def test_codex_does_not_trace_recording(config, tmp_path, recording, monkeypatch):
    config.tools.analyze_media.provider = "openai_codex"
    monkeypatch.setattr("nanobot.providers.langfuse.requested", lambda: True)
    monkeypatch.setattr("nanobot.providers.openai_codex_provider.OpenAICodexProvider",
                        lambda **_: pytest.fail("unexpected provider"))
    result = await registered(config, tmp_path).execute(recording.name, "Listen")
    assert result.is_error and "tracing" in result


async def test_opt_in_installed_by_host_not_auto_discovery(tmp_path):
    from nanobot.agent.tools.analyze_media import AnalyzeMediaTool
    from nanobot.agent.tools.loader import ToolLoader
    from nanobot.nanobot import Nanobot

    path = tmp_path / "config.json"
    path.write_text(json.dumps({
        "providers": {"openrouter": {"apiKey": "test"}},
        "agents": {"defaults": {"model": "openai/gpt-4.1"}},
        "tools": {"analyzeMedia": {"enabled": True, "provider": "openai_codex"}},
    }))
    assert AnalyzeMediaTool not in ToolLoader().discover()
    bot = Nanobot.from_config(path, workspace=tmp_path / "project")
    try:
        assert isinstance(bot.tool_registry.get("analyze_media"), AnalyzeMediaTool)
    finally:
        await bot.aclose()


async def test_codex_video_uses_scoped_bytes_and_requires_ffmpeg(config, tmp_path, monkeypatch):
    monkeypatch.delenv("NANOBOT_FFMPEG", raising=False)
    monkeypatch.setattr("nanobot.providers.langfuse.requested", lambda: False)
    monkeypatch.setattr("nanobot.providers.openai_codex_provider.OpenAICodexProvider",
                        lambda **_: pytest.fail("unexpected provider"))
    config.tools.analyze_media.provider = "openai_codex"
    tool = registered(config, tmp_path)
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"\0\0\0\x18ftypisom")
    with exclude_file_paths(clip):
        assert "permitted" in await tool.execute(clip.name, "Describe")
    result = await tool.execute(clip.name, "Describe")
    assert result.is_error and "NANOBOT_FFMPEG" in result


async def test_codex_video_request_labels_frames_without_sending_recording(config, tmp_path, monkeypatch):
    config.tools.analyze_media.provider = "openai_codex"
    clip = tmp_path / "private.mp4"
    raw = b"\0\0\0\x18ftypisom-secret"
    clip.write_bytes(raw)
    sample = AsyncMock(return_value=[(30200, b"first"), (32250, b"next")])
    monkeypatch.setattr("nanobot.agent.tools._media_frames.sample_mp4", sample)
    monkeypatch.setattr("nanobot.providers.langfuse.requested", lambda: False)
    provider = MagicMock()
    provider.chat = AsyncMock(return_value=LLMResponse(content="description"))
    provider.aclose = AsyncMock()
    monkeypatch.setattr("nanobot.providers.openai_codex_provider.OpenAICodexProvider", lambda **_: provider)
    tool = registered(config, tmp_path)
    assert tool.parameters["properties"]["start_seconds"]["minimum"] == 0
    assert "start_seconds" not in tool.parameters["required"]
    for invalid in (-1, float("nan"), float("inf"), "30", True, 2**31):
        assert (await tool.execute(clip.name, "look", start_seconds=invalid)).is_error
    sample.assert_not_awaited()
    result = await tool.execute(clip.name, "look", start_seconds=30.125)
    sample.assert_awaited_once_with(raw, 30125)
    notice, answer = result.split("\n")
    assert "30.200–32.250s" in notice and "12s starting at 30.125s. No audio." in notice
    assert answer == "description"
    provider.chat.assert_awaited_once_with(model="gpt-6.3-astra", tools=None, messages=[{"role": "user", "content": [
        {"type": "text", "text": notice}, {"type": "text", "text": "Frame at 30.200s:"},
        {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,Zmlyc3Q="}},
        {"type": "text", "text": "Frame at 32.250s:"},
        {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,bmV4dA=="}},
        {"type": "text", "text": "look"},
    ]}])
    provider.aclose.assert_awaited_once()


@pytest.mark.parametrize("provider", ["openai", "openai_codex"])
async def test_start_seconds_not_used_for_audio(config, recording, tmp_path, provider):
    config.tools.analyze_media.provider = provider
    tool = registered(config, tmp_path)
    if provider == "openai":
        assert "start_seconds" not in tool.parameters["properties"]
    result = await tool.execute(recording.name, "Listen", start_seconds=0)
    assert result.is_error and "only to Codex MP4" in result
