from __future__ import annotations

import asyncio
import base64
import os
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from nanobot.audio.transcription import (
    EffectiveTranscriptionConfig,
    resolve_transcription_config,
    transcribe_audio_file,
)
from nanobot.audio.transcription_registry import (
    get_transcription_provider,
    resolve_transcription_provider,
    transcription_provider_names,
)
from nanobot.config.schema import Config
from nanobot.providers.transcription import (
    AssemblyAITranscriptionProvider,
    GroqTranscriptionProvider,
    OpenAITranscriptionProvider,
    OpenRouterTranscriptionProvider,
    StepFunTranscriptionProvider,
    XiaomiMiMoTranscriptionProvider,
    _audio_format,
    _resolve_chat_completions_url,
    _resolve_transcription_url,
)


@pytest.fixture
def audio_file(tmp_path: Path) -> Path:
    p = tmp_path / "voice.ogg"
    p.write_bytes(b"OggS\x00fake-audio-bytes")
    return p


def _response(status: int, payload: dict[str, object] | None = None) -> httpx.Response:
    request = httpx.Request("POST", "https://example.test/audio/transcriptions")
    return httpx.Response(status_code=status, json=payload or {}, request=request)


def _raw_response(status: int, content: bytes) -> httpx.Response:
    """Build a Response with a raw, possibly-malformed body (bypasses json= encoding)."""
    request = httpx.Request("POST", "https://example.test/audio/transcriptions")
    return httpx.Response(status_code=status, content=content, request=request)


def _json_response(
    status: int,
    payload: dict[str, object],
    *,
    method: str = "POST",
    url: str = "https://example.test/audio/transcriptions",
) -> httpx.Response:
    request = httpx.Request(method, url)
    return httpx.Response(status_code=status, json=payload, request=request)


def test_resolver_provider_configs_precedence_and_defaults() -> None:
    # Legacy channel provider fallback when top-level transcription is unset.
    legacy = Config()
    legacy.channels.transcription_provider = "openai"
    legacy.channels.transcription_language = "en"
    legacy.providers.openai.api_key = "sk-test"
    legacy.providers.openai.api_base = "https://proxy.example/v1"
    resolved = resolve_transcription_config(legacy)
    assert resolved.provider == "openai"
    assert resolved.model == "gpt-transcribe"
    assert resolved.language == "en"
    assert resolved.api_key == "sk-test"
    assert resolved.api_base == "https://proxy.example/v1"
    assert resolved.configured is True

    # Top-level transcription config takes precedence over legacy channel fields.
    precedence = Config()
    precedence.channels.transcription_provider = "openai"
    precedence.channels.transcription_language = "en"
    precedence.transcription.provider = "groq"
    precedence.transcription.model = "whisper-large-v3-turbo"
    precedence.transcription.language = "ko"
    precedence.providers.groq.api_key = "gsk-test"
    precedence.providers.groq.api_base = "https://groq.example/openai/v1"
    resolved = resolve_transcription_config(precedence)
    assert resolved.provider == "groq"
    assert resolved.model == "whisper-large-v3-turbo"
    assert resolved.language == "ko"
    assert resolved.api_key == "gsk-test"
    assert resolved.api_base == "https://groq.example/openai/v1"

    # Explicit configs across OpenRouter, SiliconFlow, Xiaomi MiMo, and AssemblyAI.
    provider_cases = [
        ("openrouter", "nvidia/parakeet-tdt-0.6b-v3", "en", "sk-or-test", "https://openrouter.ai/api/v1"),
        ("siliconflow", "TeleAI/TeleSpeechASR", "zh", "sf-test", "https://api.siliconflow.cn/v1"),
        ("xiaomi_mimo", "mimo-v2.5-asr", "zh", "mimo-test", "https://api.xiaomimimo.com/v1"),
        ("assemblyai", "universal-3-pro", "en", "aai-test", "https://assembly.example/v2"),
    ]
    for provider_name, model, language, api_key, api_base in provider_cases:
        cfg = Config()
        cfg.transcription.provider = provider_name
        cfg.transcription.model = model
        cfg.transcription.language = language
        provider_cfg = getattr(cfg.providers, provider_name)
        provider_cfg.api_key = api_key
        provider_cfg.api_base = api_base
        res = resolve_transcription_config(cfg)
        assert res.provider == provider_name
        assert res.model == model
        assert res.language == language
        assert res.api_key == api_key
        assert res.api_base == api_base

    # SiliconFlow default model and api_base when unset.
    sf_default = Config()
    sf_default.transcription.provider = "siliconflow"
    sf_default.providers.siliconflow.api_key = "sf-test"
    res = resolve_transcription_config(sf_default)
    assert res.provider == "siliconflow"
    assert res.model == "FunAudioLLM/SenseVoiceSmall"
    assert res.api_key == "sf-test"
    assert res.api_base == "https://api.siliconflow.cn/v1"

    # Legacy xiaomi alias on channels resolves to xiaomi_mimo.
    xiaomi_alias = Config()
    xiaomi_alias.channels.transcription_provider = "xiaomi"
    xiaomi_alias.channels.transcription_language = "zh"
    xiaomi_alias.providers.xiaomi_mimo.api_key = "mimo-test"
    res = resolve_transcription_config(xiaomi_alias)
    assert res.provider == "xiaomi_mimo"
    assert res.model == "mimo-v2.5-asr"
    assert res.language == "zh"
    assert res.api_key == "mimo-test"

    # Effective config repr hides api_key and preserves enabled/limit settings.
    secret_cfg = Config()
    secret_cfg.providers.groq.api_key = "gsk-secret"
    secret_cfg.transcription.enabled = False
    secret_cfg.transcription.max_duration_sec = 45
    secret_cfg.transcription.max_upload_mb = 12
    res = resolve_transcription_config(secret_cfg)
    assert "gsk-secret" not in repr(res)
    assert "api_key" not in repr(res)
    assert res.enabled is False
    assert res.max_duration_sec == 45
    assert res.max_upload_mb == 12


def test_resolver_env_interpolation_and_fallbacks() -> None:
    # Provider-specific env var for SiliconFlow.
    sf_cfg = Config()
    sf_cfg.transcription.provider = "siliconflow"
    with patch.dict(os.environ, {"SILICONFLOW_API_KEY": "sf-env-key"}, clear=True):
        res = resolve_transcription_config(sf_cfg)
    assert res.provider == "siliconflow"
    assert res.api_key == "sf-env-key"
    assert res.api_base == "https://api.siliconflow.cn/v1"

    # Env ref in api_key resolves when present.
    key_cfg = Config()
    key_cfg.transcription.provider = "groq"
    key_cfg.providers.groq.api_key = "${MY_GROQ_KEY}"
    with patch.dict(os.environ, {"MY_GROQ_KEY": "gsk-real-value"}, clear=True):
        assert resolve_transcription_config(key_cfg).api_key == "gsk-real-value"

    # Missing standalone or embedded api_key env ref degrades to not configured.
    for ref in ("${MISSING_GROQ_KEY}", "Bearer ${MISSING_GROQ_KEY}"):
        missing_key_cfg = Config()
        missing_key_cfg.transcription.provider = "groq"
        missing_key_cfg.providers.groq.api_key = ref
        with patch.dict(os.environ, {}, clear=True):
            res = resolve_transcription_config(missing_key_cfg)
        assert not res.api_key, ref
        assert res.configured is False, ref

    # Env ref in api_base interpolates when present, and falls back to default when missing.
    base_cfg = Config()
    base_cfg.transcription.provider = "groq"
    base_cfg.providers.groq.api_key = "gsk-test"
    base_cfg.providers.groq.api_base = "${MY_GROQ_BASE}"
    with patch.dict(os.environ, {"MY_GROQ_BASE": "https://groq.example/v1"}, clear=True):
        assert resolve_transcription_config(base_cfg).api_base == "https://groq.example/v1"

    missing_base_cfg = Config()
    missing_base_cfg.transcription.provider = "groq"
    missing_base_cfg.providers.groq.api_key = "gsk-test"
    missing_base_cfg.providers.groq.api_base = "https://${MISSING_GROQ_HOST}/openai/v1"
    with patch.dict(os.environ, {}, clear=True):
        assert resolve_transcription_config(missing_base_cfg).api_base == "https://api.groq.com/openai/v1"


def test_transcription_registry_audio_format_and_url_normalization() -> None:
    siliconflow = get_transcription_provider("siliconflow")
    assert siliconflow is not None
    assert siliconflow.adapter == "nanobot.providers.transcription:OpenAITranscriptionProvider"
    assert siliconflow.load_adapter() is OpenAITranscriptionProvider
    assert siliconflow.default_model == "FunAudioLLM/SenseVoiceSmall"
    assert resolve_transcription_provider("silicon").name == "siliconflow"

    assert "assemblyai" in transcription_provider_names()
    assert get_transcription_provider("assemblyai").default_model == "universal-3-pro,universal-2"
    assert resolve_transcription_provider("mimo").name == "xiaomi_mimo"

    # Audio format extension mapping.
    assert _audio_format(Path("v.oga")) == "ogg"
    assert _audio_format(Path("v.opus")) == "ogg"
    assert _audio_format(Path("v.mp4")) == "m4a"
    assert _audio_format(Path("v.mp3")) == "mp3"
    assert _audio_format(Path("v.wav")) == "wav"

    # Chat-completions URL normalization.
    chat_default = "https://api.xiaomimimo.com/v1/chat/completions"
    assert _resolve_chat_completions_url(None, chat_default) == chat_default
    assert (
        _resolve_chat_completions_url("https://api.xiaomimimo.com/v1", chat_default)
        == "https://api.xiaomimimo.com/v1/chat/completions"
    )
    assert _resolve_chat_completions_url(chat_default, "https://x/chat/completions") == chat_default

    # Transcription URL normalization (#3637): chat-style base appends endpoint; full endpoint kept.
    stt_default = "https://api.openai.com/v1/audio/transcriptions"
    assert _resolve_transcription_url(None, stt_default) == stt_default
    assert _resolve_transcription_url("", stt_default) == stt_default
    assert (
        _resolve_transcription_url("https://api.groq.com/openai/v1", "https://x/audio/transcriptions")
        == "https://api.groq.com/openai/v1/audio/transcriptions"
    )
    assert (
        _resolve_transcription_url("https://api.groq.com/openai/v1/", "https://x/audio/transcriptions")
        == "https://api.groq.com/openai/v1/audio/transcriptions"
    )
    full = "https://api.groq.com/openai/v1/audio/transcriptions"
    assert _resolve_transcription_url(full, "https://x/audio/transcriptions") == full

    groq = GroqTranscriptionProvider(api_key="gsk-test", api_base="https://api.groq.com/openai/v1")
    assert groq.api_url == "https://api.groq.com/openai/v1/audio/transcriptions"


@pytest.mark.asyncio
async def test_transcribe_audio_file_routes_providers(audio_file: Path) -> None:
    cases = [
        (
            "openrouter",
            "nanobot.providers.transcription.OpenRouterTranscriptionProvider",
            "nvidia/parakeet-tdt-0.6b-v3",
            "en",
            "sk-or-test",
            "https://openrouter.ai/api/v1",
            "openrouter ok",
        ),
        (
            "xiaomi_mimo",
            "nanobot.providers.transcription.XiaomiMiMoTranscriptionProvider",
            "mimo-v2.5-asr",
            "zh",
            "mimo-test",
            "https://api.xiaomimimo.com/v1",
            "mimo ok",
        ),
        (
            "assemblyai",
            "nanobot.providers.transcription.AssemblyAITranscriptionProvider",
            "universal-3-pro",
            "en",
            "aai-test",
            "https://assembly.example/v2",
            "assembly ok",
        ),
    ]
    for provider, target, model, language, api_key, api_base, expected_text in cases:
        captured: dict[str, object] = {}

        class StubProvider:
            def __init__(self, **kwargs):
                captured.update(kwargs)

            async def transcribe(self, file_path: str | Path) -> str:
                captured["file_path"] = Path(file_path)
                return expected_text

        config = EffectiveTranscriptionConfig(
            enabled=True,
            provider=provider,
            model=model,
            language=language,
            api_key=api_key,
            api_base=api_base,
            max_duration_sec=120,
            max_upload_mb=25,
        )
        with patch(target, StubProvider):
            result = await transcribe_audio_file(audio_file, config)

        assert result == expected_text, provider
        assert captured == {
            "api_key": api_key,
            "api_base": api_base,
            "language": language,
            "model": model,
            "file_path": audio_file,
        }, provider


@pytest.mark.asyncio
async def test_openai_short_circuits_on_missing_key_or_unreadable_file(audio_file: Path) -> None:
    # Missing API key.
    with patch.dict("os.environ", {}, clear=True):
        provider = OpenAITranscriptionProvider(api_key=None)
        post = AsyncMock()
        with patch("httpx.AsyncClient.post", post):
            assert await provider.transcribe(audio_file) == ""
        assert post.await_count == 0

    # Missing file.
    provider = OpenAITranscriptionProvider(api_key="sk-test")
    post = AsyncMock()
    with patch("httpx.AsyncClient.post", post):
        assert await provider.transcribe("/nonexistent/path/voice.ogg") == ""
    assert post.await_count == 0

    # Unreadable file.
    post = AsyncMock()
    with patch("pathlib.Path.read_bytes", side_effect=PermissionError("denied")), patch(
        "httpx.AsyncClient.post", post
    ):
        assert await provider.transcribe(audio_file) == ""
    assert post.await_count == 0


@pytest.mark.asyncio
async def test_openai_returns_empty_on_malformed_or_non_dict_json(audio_file: Path) -> None:
    provider = OpenAITranscriptionProvider(api_key="sk-test")
    for raw_body in (b"<html>not json</html>", b"[]"):
        post = AsyncMock(return_value=_raw_response(200, raw_body))
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
            result = await provider.transcribe(audio_file)
        assert result == "", raw_body
        assert post.await_count == 1, raw_body


@pytest.mark.asyncio
async def test_multipart_providers_payload_defaults_language_model_and_mime(
    audio_file: Path, tmp_path: Path
) -> None:
    for provider_cls, default_model, language, language_field, custom_model in (
        (OpenAITranscriptionProvider, "gpt-transcribe", "en", "languages[]", "whisper-1"),
        (GroqTranscriptionProvider, "whisper-large-v3", "ko", "language", "whisper-large-v3-turbo"),
    ):
        # Defaults & constructor override.
        assert provider_cls(api_key="k").model == default_model
        assert provider_cls(api_key="k", model="custom-stt").model == "custom-stt"

        # Forwards language when set.
        post = AsyncMock(return_value=_response(200, {"text": "ok"}))
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
            assert await provider_cls(api_key="k", language=language).transcribe(audio_file) == "ok"
        assert post.await_count == 1
        files = post.await_args_list[0].kwargs["files"]
        assert files["model"] == (None, default_model)
        assert files[language_field] == (None, language)
        assert set(files) == {"file", "model", language_field}

        # Omits language when unset.
        post = AsyncMock(return_value=_response(200, {"text": "ok"}))
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
            assert await provider_cls(api_key="k").transcribe(audio_file) == "ok"
        assert post.await_count == 1
        assert set(post.await_args_list[0].kwargs["files"]) == {"file", "model"}

        # Sends configured custom model.
        post = AsyncMock(return_value=_response(200, {"text": "ok"}))
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
            provider = provider_cls(api_key="k", model=custom_model, language=language)
            assert await provider.transcribe(audio_file) == "ok"
        files = post.await_args_list[0].kwargs["files"]
        assert files["model"] == (None, custom_model)
        assert files["language"] == (None, language)

    # Forwards inferred MIME type for non-ogg audio files.
    webm_audio = tmp_path / "voice.webm"
    webm_audio.write_bytes(b"audio")
    post = AsyncMock(return_value=_response(200, {"text": "ok"}))
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
        assert await GroqTranscriptionProvider(api_key="k").transcribe(webm_audio) == "ok"
    assert post.await_args_list[0].kwargs["files"]["file"] == ("voice.webm", b"audio", "audio/webm")


@pytest.mark.asyncio
async def test_transcription_terminal_errors_and_max_retry_exhaustion(audio_file: Path) -> None:
    openai_provider = OpenAITranscriptionProvider(api_key="sk-test")
    for outcome in (_response(401), _response(501), httpx.LocalProtocolError("bad")):
        post = AsyncMock(side_effect=[outcome])
        sleep = AsyncMock()
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", sleep):
            assert await openai_provider.transcribe(audio_file) == ""
        assert post.await_count == 1
        sleep.assert_not_awaited()

    # Groq does not retry auth error (403).
    groq_provider = GroqTranscriptionProvider(api_key="gsk-test")
    post = AsyncMock(return_value=_response(403))
    sleep = AsyncMock()
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", sleep):
        assert await groq_provider.transcribe(audio_file) == ""
    assert post.await_count == 1
    sleep.assert_not_awaited()

    # OpenAI gives up after 4 attempts with exponential backoff [1.0, 2.0, 4.0].
    for outcome in (_response(503), httpx.ConnectError("offline")):
        post = AsyncMock(side_effect=[outcome] * 4)
        sleep = AsyncMock()
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", sleep):
            assert await openai_provider.transcribe(audio_file) == ""
        assert post.await_count == 4
        assert [call.args[0] for call in sleep.await_args_list] == [1.0, 2.0, 4.0]


@pytest.mark.asyncio
async def test_transcription_retries_every_transient_status_and_exception(audio_file: Path) -> None:
    # Groq retries on 5xx then succeeds.
    groq = GroqTranscriptionProvider(api_key="gsk-test")
    post = AsyncMock(side_effect=[_response(502), _response(200, {"text": "groq ok"})])
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
        assert await groq.transcribe(audio_file) == "groq ok"
    assert post.await_count == 2

    openai = OpenAITranscriptionProvider(api_key="sk-test")
    for status in (408, 429, 500, 502, 503, 504):
        post = AsyncMock(side_effect=[_response(status), _response(200, {"text": "ok"})])
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
            assert await openai.transcribe(audio_file) == "ok", f"status={status}"
        assert post.await_count == 2, f"status={status}"

    for exc in (
        httpx.TimeoutException("t"),
        httpx.ConnectError("c"),
        httpx.ReadError("r"),
        httpx.WriteError("w"),
        httpx.RemoteProtocolError("p"),
    ):
        post = AsyncMock(side_effect=[exc, _response(200, {"text": "recovered"})])
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
            assert await openai.transcribe(audio_file) == "recovered", type(exc).__name__
        assert post.await_count == 2, type(exc).__name__


@pytest.mark.asyncio
async def test_json_and_multipart_retry_shares_budget_and_rebuilds_cached_audio(
    tmp_path: Path,
) -> None:
    for idx, provider_cls in enumerate((OpenAITranscriptionProvider, OpenRouterTranscriptionProvider)):
        case_dir = tmp_path / f"case_{idx}"
        case_dir.mkdir()
        audio = case_dir / "voice.ogg"
        original_audio = b"OggS\x00fake-audio-bytes"
        audio.write_bytes(original_audio)

        provider = provider_cls(api_key="sk-test", model="contract-model", language="ja")
        post = AsyncMock(side_effect=[
            httpx.ReadError("lost"),
            _response(503),
            httpx.WriteError("lost"),
            _response(200, {"text": "konnichiwa"}),
        ])
        sleep = AsyncMock(side_effect=lambda _, _a=audio: _a.write_bytes(b"changed-after-request"))
        with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", sleep):
            assert await provider.transcribe(audio) == "konnichiwa"
        assert post.await_count == 4
        assert [call.args[0] for call in sleep.await_args_list] == [1.0, 2.0, 4.0]
        field = "files" if provider_cls is OpenAITranscriptionProvider else "json"
        bodies = [call.kwargs[field] for call in post.await_args_list]
        assert len({id(body) for body in bodies}) == 4
        expected = (
            {
                "file": (audio.name, original_audio, "audio/ogg"),
                "model": (None, "contract-model"),
                "language": (None, "ja"),
            }
            if field == "files"
            else {
                "model": "contract-model",
                "language": "ja",
                "input_audio": {"data": base64.b64encode(original_audio).decode(), "format": "ogg"},
            }
        )
        assert bodies == [expected] * 4
        for call in post.await_args_list:
            assert call.kwargs["headers"]["Authorization"] == "Bearer sk-test"
            assert call.kwargs["timeout"] == 60.0


@pytest.mark.asyncio
async def test_openrouter_defaults_and_json_base64_payload(audio_file: Path) -> None:
    default = OpenRouterTranscriptionProvider(api_key="k")
    assert default.api_url == "https://openrouter.ai/api/v1/audio/transcriptions"
    assert default.model == "openai/whisper-1"

    chat_base = OpenRouterTranscriptionProvider(api_key="k", api_base="https://openrouter.ai/api/v1")
    assert chat_base.api_url == "https://openrouter.ai/api/v1/audio/transcriptions"

    provider = OpenRouterTranscriptionProvider(
        api_key="k", model="nvidia/parakeet-tdt-0.6b-v3", language="en"
    )
    post = AsyncMock(return_value=_response(200, {"text": "hi"}))
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
        assert await provider.transcribe(audio_file) == "hi"
    call = post.await_args_list[0].kwargs
    assert "files" not in call
    body = call["json"]
    assert body["model"] == "nvidia/parakeet-tdt-0.6b-v3"
    assert body["language"] == "en"
    assert body["input_audio"]["format"] == "ogg"
    assert base64.b64decode(body["input_audio"]["data"]) == audio_file.read_bytes()

    no_lang_provider = OpenRouterTranscriptionProvider(api_key="k", model="openai/whisper-1")
    post = AsyncMock(return_value=_response(200, {"text": "ok"}))
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
        assert await no_lang_provider.transcribe(audio_file) == "ok"
    assert "language" not in post.await_args_list[0].kwargs["json"]


@pytest.mark.asyncio
async def test_xiaomi_mimo_defaults_payload_and_retry(audio_file: Path) -> None:
    default = XiaomiMiMoTranscriptionProvider(api_key="k")
    assert default.api_url == "https://api.xiaomimimo.com/v1/chat/completions"
    assert default.model == "mimo-v2.5-asr"

    custom = XiaomiMiMoTranscriptionProvider(
        api_key="k",
        api_base="https://token-plan-sgp.xiaomimimo.com/v1",
        model="custom-asr",
    )
    assert custom.api_url == "https://token-plan-sgp.xiaomimimo.com/v1/chat/completions"
    assert custom.model == "custom-asr"

    provider = XiaomiMiMoTranscriptionProvider(api_key="k", language="zh")
    post = AsyncMock(return_value=_response(200, {"choices": [{"message": {"content": "你好"}}]}))
    with patch("httpx.AsyncClient.post", post), patch("asyncio.sleep", AsyncMock()):
        assert await provider.transcribe(audio_file) == "你好"
    call = post.await_args_list[0].kwargs
    assert "files" not in call
    body = call["json"]
    assert body["model"] == "mimo-v2.5-asr"
    assert body["asr_options"] == {"language": "zh"}
    audio = body["messages"][0]["content"][0]["input_audio"]["data"]
    assert audio.startswith("data:audio/ogg;base64,")
    assert base64.b64decode(audio.split(",", 1)[1]) == audio_file.read_bytes()

    retry_post = AsyncMock(
        side_effect=[
            _response(503),
            _response(200, {"choices": [{"message": {"content": "ok"}}]}),
        ]
    )
    with patch("httpx.AsyncClient.post", retry_post), patch("asyncio.sleep", AsyncMock()):
        assert await default.transcribe(audio_file) == "ok"
    assert retry_post.await_count == 2


@pytest.mark.asyncio
async def test_assemblyai_defaults_upload_create_and_poll_flow(audio_file: Path) -> None:
    default = AssemblyAITranscriptionProvider(api_key="aai-test")
    assert default.upload_url == "https://api.assemblyai.com/v2/upload"
    assert default.transcript_url == "https://api.assemblyai.com/v2/transcript"
    assert default.model == "universal-3-pro,universal-2"

    custom = AssemblyAITranscriptionProvider(
        api_key="aai-test",
        api_base="https://assembly.example/v2",
        model="universal-3-pro",
    )
    assert custom.upload_url == "https://assembly.example/v2/upload"
    assert custom.transcript_url == "https://assembly.example/v2/transcript"
    assert custom.model == "universal-3-pro"

    # Upload -> create -> immediate completed poll.
    provider = AssemblyAITranscriptionProvider(
        api_key="aai-test",
        api_base="https://assembly.example/v2",
        language="en",
        model="universal-3-pro,universal-2",
    )
    post = AsyncMock(
        side_effect=[
            _json_response(200, {"upload_url": "https://cdn.example/audio"}, url=provider.upload_url),
            _json_response(200, {"id": "tr_123"}, url=provider.transcript_url),
        ]
    )
    get = AsyncMock(
        return_value=_json_response(
            200,
            {"status": "completed", "text": "assembly ok"},
            method="GET",
            url=f"{provider.transcript_url}/tr_123",
        )
    )
    with patch("httpx.AsyncClient.post", post), patch("httpx.AsyncClient.get", get), patch(
        "asyncio.sleep", AsyncMock()
    ):
        result = await provider.transcribe(audio_file)

    assert result == "assembly ok"
    assert post.await_count == 2
    assert get.await_count == 1
    upload_call, create_call = post.await_args_list
    assert upload_call.args == ("https://assembly.example/v2/upload",)
    assert upload_call.kwargs["headers"]["Authorization"] == "aai-test"
    assert upload_call.kwargs["headers"]["Content-Type"] == "application/octet-stream"
    assert upload_call.kwargs["content"] == audio_file.read_bytes()
    assert create_call.args == ("https://assembly.example/v2/transcript",)
    assert create_call.kwargs["json"] == {
        "audio_url": "https://cdn.example/audio",
        "speech_models": ["universal-3-pro", "universal-2"],
        "language_code": "en",
    }
    assert get.await_args.args == ("https://assembly.example/v2/transcript/tr_123",)

    # Polls processing status until completed.
    poll_post = AsyncMock(
        side_effect=[
            _json_response(200, {"upload_url": "https://cdn.example/audio"}, url=default.upload_url),
            _json_response(200, {"id": "tr_123"}, url=default.transcript_url),
        ]
    )
    poll_get = AsyncMock(
        side_effect=[
            _json_response(200, {"status": "processing"}, method="GET"),
            _json_response(200, {"status": "completed", "text": "done"}, method="GET"),
        ]
    )
    sleep = AsyncMock()
    with patch("httpx.AsyncClient.post", poll_post), patch("httpx.AsyncClient.get", poll_get), patch(
        "asyncio.sleep", sleep
    ):
        assert await default.transcribe(audio_file) == "done"
    assert poll_get.await_count == 2
    assert sleep.await_count == 1


@pytest.mark.asyncio
async def test_assemblyai_retries_errors_and_short_circuits(audio_file: Path) -> None:
    provider = AssemblyAITranscriptionProvider(api_key="aai-test")

    # Retries transient upload (503) and poll (ReadError) errors.
    post = AsyncMock(side_effect=[
        _json_response(503, {}, url=provider.upload_url),
        _json_response(200, {"upload_url": "https://cdn.example/audio"}, url=provider.upload_url),
        _json_response(200, {"id": "tr_retry"}, url=provider.transcript_url),
    ])
    poll_url = f"{provider.transcript_url}/tr_retry"
    get = AsyncMock(side_effect=[
        httpx.ReadError("connection lost"),
        _json_response(200, {"status": "completed", "text": "recovered"}, method="GET", url=poll_url),
    ])
    sleep = AsyncMock()
    with patch("httpx.AsyncClient.post", post), patch("httpx.AsyncClient.get", get), patch(
        "asyncio.sleep", sleep
    ):
        assert await provider.transcribe(audio_file) == "recovered"
    assert post.await_count == 3
    assert get.await_count == 2
    for upload_call in post.await_args_list[:2]:
        assert upload_call.args == (provider.upload_url,)
        assert upload_call.kwargs["content"] == audio_file.read_bytes()
    assert get.await_args.args == (poll_url,)
    assert [call.args for call in sleep.await_args_list] == [(1.0,), (1.0,)]

    # Returns empty string on failed transcript status.
    fail_post = AsyncMock(
        side_effect=[
            _json_response(200, {"upload_url": "https://cdn.example/audio"}, url=provider.upload_url),
            _json_response(200, {"id": "tr_123"}, url=provider.transcript_url),
        ]
    )
    fail_get = AsyncMock(
        return_value=_json_response(200, {"status": "error", "error": "bad audio"}, method="GET")
    )
    with patch("httpx.AsyncClient.post", fail_post), patch("httpx.AsyncClient.get", fail_get), patch(
        "asyncio.sleep", AsyncMock()
    ):
        assert await provider.transcribe(audio_file) == ""

    # Missing API key short-circuits without network requests.
    with patch.dict("os.environ", {}, clear=True):
        no_key = AssemblyAITranscriptionProvider(api_key=None)
        empty_post = AsyncMock()
        with patch("httpx.AsyncClient.post", empty_post):
            assert await no_key.transcribe(audio_file) == ""
        assert empty_post.await_count == 0


@pytest.mark.asyncio
async def test_transcription_cancellation_releases_client(monkeypatch, audio_file: Path) -> None:
    for provider_cls in (OpenAITranscriptionProvider, StepFunTranscriptionProvider):
        for phase in ("request", "stream", "sleep"):
            entered, blocked = asyncio.Event(), asyncio.Event()
            requests: list[httpx.Request] = []
            streams: list[httpx.AsyncByteStream] = []
            waits: list[float] = []

            class Stream(httpx.AsyncByteStream):
                closed = False

                async def __aiter__(self, _phase=phase, _entered=entered, _blocked=blocked):
                    if _phase == "stream":
                        _entered.set()
                        await _blocked.wait()
                    yield b""

                async def aclose(self):
                    self.closed = True

            async def handle(
                request,
                _phase=phase,
                _entered=entered,
                _blocked=blocked,
                _requests=requests,
                _streams=streams,
                _stream_cls=Stream,
            ):
                _requests.append(request)
                if _phase == "request":
                    _entered.set()
                    await _blocked.wait()
                stream = _stream_cls()
                _streams.append(stream)
                return httpx.Response(200 if _phase == "stream" else 503, stream=stream)

            client = httpx.AsyncClient(transport=httpx.MockTransport(handle))

            async def sleep(delay, _waits=waits, _streams=streams, _entered=entered, _blocked=blocked):
                _waits.append(delay)
                assert _streams[-1].closed
                _entered.set()
                await _blocked.wait()

            label = f"{provider_cls.__name__}:{phase}"
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.providers.transcription.httpx.AsyncClient", lambda _c=client: _c)
                mp.setattr("nanobot.providers.transcription.asyncio.sleep", sleep)
                task = asyncio.create_task(provider_cls(api_key="sk-test").transcribe(audio_file))
                try:
                    await asyncio.wait_for(entered.wait(), timeout=5)
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                    assert len(requests) == 1, label
                    assert all(stream.closed for stream in streams), label
                    assert client.is_closed, label
                    assert waits == ([1.0] if phase == "sleep" else []), label
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    await client.aclose()
