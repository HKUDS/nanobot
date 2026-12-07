from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from nanobot.audio.transcription import resolve_transcription_config
from nanobot.audio.transcription_registry import (
    get_transcription_provider,
    transcription_provider_names,
)
from nanobot.config.schema import Config
from nanobot.providers.transcription import StepFunTranscriptionProvider


@pytest.fixture
def audio_file(tmp_path: Path) -> Path:
    p = tmp_path / "voice.ogg"
    p.write_bytes(b"OggS\x00fake-audio-bytes")
    return p


def test_stepfun_config_defaults_and_registry() -> None:
    default_provider = StepFunTranscriptionProvider(api_key="sk-test")
    assert default_provider.api_url == "https://api.stepfun.com/v1/audio/asr/sse"
    assert default_provider.model == "stepaudio-2.5-asr"

    full_override = StepFunTranscriptionProvider(
        api_key="sk-test",
        api_base="https://api.stepfun.com/step_plan/v1/audio/asr/sse",
    )
    assert full_override.api_url == "https://api.stepfun.com/step_plan/v1/audio/asr/sse"

    base_appended = StepFunTranscriptionProvider(
        api_key="sk-test",
        api_base="https://api.stepfun.com/step_plan/v1",
    )
    assert base_appended.api_url == "https://api.stepfun.com/step_plan/v1/audio/asr/sse"

    custom_model = StepFunTranscriptionProvider(api_key="sk-test", model="stepaudio-2-asr-pro")
    assert custom_model.model == "stepaudio-2-asr-pro"

    assert "stepfun" in transcription_provider_names()
    spec = get_transcription_provider("stepfun")
    assert spec is not None
    assert spec.default_model == "stepaudio-2.5-asr"
    assert spec.adapter == "nanobot.providers.transcription:StepFunTranscriptionProvider"

    config = Config()
    config.transcription.provider = "stepfun"
    config.transcription.model = "stepaudio-2.5-asr"
    config.transcription.language = "zh"
    config.providers.stepfun.api_key = "step-test"
    config.providers.stepfun.api_base = "https://api.stepfun.com/step_plan/v1/audio/asr/sse"

    resolved = resolve_transcription_config(config)
    assert resolved.provider == "stepfun"
    assert resolved.model == "stepaudio-2.5-asr"
    assert resolved.language == "zh"
    assert resolved.api_key == "step-test"
    assert resolved.api_base == "https://api.stepfun.com/step_plan/v1/audio/asr/sse"
    assert resolved.configured is True


@pytest.mark.asyncio
async def test_stepfun_short_circuits_without_key_or_file(audio_file: Path) -> None:
    with patch.dict("os.environ", {}, clear=True):
        no_key_provider = StepFunTranscriptionProvider(api_key=None)
        stream_mock = MagicMock()
        with patch("httpx.AsyncClient.stream", stream_mock):
            assert await no_key_provider.transcribe(audio_file) == ""
        stream_mock.assert_not_called()

    provider = StepFunTranscriptionProvider(api_key="sk-test")
    stream_mock = MagicMock()
    with patch("httpx.AsyncClient.stream", stream_mock):
        assert await provider.transcribe("/nonexistent/path/voice.ogg") == ""
    stream_mock.assert_not_called()


@pytest.mark.asyncio
async def test_stepfun_sse_event_parsing(audio_file: Path) -> None:
    provider = StepFunTranscriptionProvider(api_key="sk-test")

    success_cases = [
        (
            "delta_then_done",
            [
                f"data: {json.dumps(e)}"
                for e in [
                    {"type": "transcript.text.delta", "session_id": "s1", "text": "你"},
                    {"type": "transcript.text.delta", "session_id": "s1", "text": "你好"},
                    {"type": "transcript.text.done", "session_id": "s1", "text": "你好世界"},
                ]
            ],
            "你好世界",
        ),
        (
            "only_done",
            [f"data: {json.dumps({'type': 'transcript.text.done', 'session_id': 's1', 'text': 'hello world'})}"],
            "hello world",
        ),
        (
            "ignores_non_data_lines",
            [
                "",
                "event: session.start",
                f"data: {json.dumps({'type': 'transcript.text.done', 'session_id': 's1', 'text': 'result'})}",
            ],
            "result",
        ),
        (
            "malformed_json_skipped",
            [
                "data: not-json-at-all",
                f"data: {json.dumps({'type': 'transcript.text.done', 'session_id': 's1', 'text': 'ok'})}",
            ],
            "ok",
        ),
    ]
    for label, lines, expected in success_cases:
        stream_cm = _make_stream_cm(200, lines)
        with patch("httpx.AsyncClient.stream", stream_cm):
            result = await provider.transcribe(audio_file)
        assert result == expected, label

    terminal_empty_cases = [
        (
            "error_event",
            [f"data: {json.dumps({'type': 'error', 'session_id': 's1', 'message': 'audio too short'})}"],
        ),
        (
            "empty_text_done",
            [f"data: {json.dumps({'type': 'transcript.text.done', 'session_id': 's1', 'text': ''})}"],
        ),
    ]
    for label, lines in terminal_empty_cases:
        stream_cm = _make_stream_cm(200, lines)
        sleep = AsyncMock()
        with patch("httpx.AsyncClient.stream", stream_cm), patch("asyncio.sleep", sleep):
            result = await provider.transcribe(audio_file)
        assert result == "", label
        assert stream_cm.call_count == 1, label
        sleep.assert_not_awaited()


@pytest.mark.asyncio
async def test_stepfun_retry_and_terminal_error_policy(audio_file: Path) -> None:
    provider = StepFunTranscriptionProvider(api_key="sk-test")

    # Exhausts retry budget on 503 with exponential backoff.
    stream_503 = _make_stream_cm(503, [])
    sleep = AsyncMock()
    with patch("httpx.AsyncClient.stream", stream_503), patch("asyncio.sleep", sleep):
        result = await provider.transcribe(audio_file)
    assert result == ""
    assert stream_503.call_count == 4
    assert [call.args[0] for call in sleep.await_args_list] == [1.0, 2.0, 4.0]

    # Non-retryable HTTP statuses return empty immediately without sleeping.
    for status in (401, 501):
        stream_cm = _make_stream_cm(status, [])
        sleep = AsyncMock()
        with patch("httpx.AsyncClient.stream", stream_cm), patch("asyncio.sleep", sleep):
            result = await provider.transcribe(audio_file)
        assert result == "", f"status={status}"
        assert stream_cm.call_count == 1, f"status={status}"
        sleep.assert_not_awaited()

    # Transient ConnectError retries and succeeds.
    success_lines = [
        f"data: {json.dumps({'type': 'transcript.text.done', 'session_id': 's1', 'text': 'ok'})}",
    ]
    fake_stream = MagicMock(side_effect=[
        httpx.ConnectError("boom"),
        _make_stream_cm(200, success_lines).return_value,
    ])
    with patch("httpx.AsyncClient.stream", fake_stream), patch("asyncio.sleep", AsyncMock()):
        result = await provider.transcribe(audio_file)
    assert result == "ok"
    assert fake_stream.call_count == 2


@pytest.mark.asyncio
async def test_sse_closes_each_attempt_before_backoff(monkeypatch, tmp_path: Path) -> None:
    scenarios = [
        (
            "mixed-budget",
            [
                (503, [], None),
                (200, [], None),
                (200, ["data: []"], None),
                (200, ['data: {"type":"transcript.text.done","text":"ok"}'], None),
            ],
            "ok",
        ),
        (
            "read-error",
            [
                (200, [], httpx.ReadError("lost")),
                (200, ['data: {"type":"transcript.text.done","text":"ok"}'], None),
            ],
            "ok",
        ),
        ("missing-final-exhaustion", [(200, [], None)] * 4, ""),
        ("parser-exhaustion", [(200, ["data: []"], None)] * 4, ""),
    ]

    for idx, (label, scenario, expected) in enumerate(scenarios):
        case_dir = tmp_path / f"case_{idx}"
        case_dir.mkdir()
        audio_file = case_dir / "voice.ogg"
        original_audio = b"OggS\x00fake-audio-bytes"
        audio_file.write_bytes(original_audio)

        remaining = iter(scenario)
        streams: list[Any] = []
        bodies: list[Any] = []
        waits: list[float] = []

        class Stream(httpx.AsyncByteStream):
            closed = False

            def __init__(self, lines, error):
                self.lines, self.error = lines, error

            async def __aiter__(self):
                for line in self.lines:
                    yield (line + "\n").encode()
                if self.error is not None:
                    raise self.error

            async def aclose(self):
                self.closed = True

        def handle(request, _remaining=remaining, _bodies=bodies, _streams=streams, _stream_cls=Stream):
            _bodies.append(json.loads(request.content))
            status, lines, error = next(_remaining)
            stream = _stream_cls(lines, error)
            _streams.append(stream)
            return httpx.Response(status, stream=stream)

        client = httpx.AsyncClient(transport=httpx.MockTransport(handle))

        async def sleep(delay, _streams=streams, _waits=waits, _audio_file=audio_file):
            assert _streams[-1].closed
            _waits.append(delay)
            _audio_file.write_bytes(b"changed-after-request")

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.providers.transcription.httpx.AsyncClient", lambda _c=client: _c)
            mp.setattr("nanobot.providers.transcription.asyncio.sleep", sleep)
            result = await StepFunTranscriptionProvider(
                api_key="sk-test", language="zh"
            ).transcribe(audio_file)

        assert result == expected, label
        assert len(bodies) == len(scenario), label
        assert bodies == [bodies[0]] * len(scenario), label
        assert base64.b64decode(bodies[0]["audio"]["data"]) == original_audio, label
        assert bodies[0]["audio"]["input"]["transcription"]["language"] == "zh", label
        assert waits == [1.0, 2.0, 4.0][:len(scenario) - 1], label
        assert all(stream.closed for stream in streams), label
        assert client.is_closed, label


@pytest.mark.asyncio
async def test_unread_503_socket_closes_before_backoff(monkeypatch, audio_file: Path) -> None:
    for cancel_backoff in (False, True):
        first_closed, entered, blocked = asyncio.Event(), asyncio.Event(), asyncio.Event()
        bodies: list[Any] = []
        responses: list[Any] = []
        waits: list[float] = []
        handlers: set[asyncio.Task[Any]] = set()

        async def handle(
            reader,
            writer,
            _handlers=handlers,
            _bodies=bodies,
            _first_closed=first_closed,
        ):
            handler = asyncio.current_task()
            assert handler is not None
            _handlers.add(handler)
            try:
                head = await reader.readuntil(b"\r\n\r\n")
                headers = dict(
                    line.split(b":", 1) for line in head.split(b"\r\n")[1:] if b":" in line
                )
                _bodies.append(json.loads(await reader.readexactly(int(headers[b"Content-Length"]))))
                first = len(_bodies) == 1
                if first:
                    writer.write(
                        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 1000000\r\n\r\nunread"
                    )
                else:
                    payload = b'data: {"type":"transcript.text.done","text":"socket-ok"}\n\n'
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: "
                        + str(len(payload)).encode()
                        + b"\r\n\r\n"
                        + payload
                    )
                await writer.drain()
                await reader.read()
                if first:
                    _first_closed.set()
            finally:
                writer.close()
                await writer.wait_closed()
                _handlers.discard(handler)

        async def response_received(response, _responses=responses):
            _responses.append(response)

        async def sleep(
            delay,
            _waits=waits,
            _responses=responses,
            _first_closed=first_closed,
            _entered=entered,
            _blocked=blocked,
            _cancel_backoff=cancel_backoff,
        ):
            _waits.append(delay)
            assert _responses[-1].is_closed
            await asyncio.wait_for(_first_closed.wait(), timeout=2)
            _entered.set()
            if _cancel_backoff:
                await _blocked.wait()

        server = await asyncio.start_server(handle, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        client = httpx.AsyncClient(trust_env=False, event_hooks={"response": [response_received]})
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.providers.transcription.httpx.AsyncClient", lambda _c=client: _c)
            mp.setattr("nanobot.providers.transcription.asyncio.sleep", sleep)
            task = asyncio.create_task(
                StepFunTranscriptionProvider(
                    api_key="local", api_base=f"http://127.0.0.1:{port}"
                ).transcribe(audio_file)
            )
            try:
                await asyncio.wait_for(entered.wait(), timeout=5)
                if cancel_backoff:
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                    assert len(bodies) == 1
                else:
                    assert await asyncio.wait_for(task, timeout=5) == "socket-ok"
                    assert len(bodies) == 2
                    assert bodies[0] == bodies[1]
                assert waits == [1.0]
                assert client.is_closed
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                await client.aclose()
                server.close()
                await server.wait_closed()
                pending = list(handlers)
                for handler in pending:
                    handler.cancel()
                await asyncio.wait_for(asyncio.gather(*pending, return_exceptions=True), timeout=5)


def _make_stream_cm(status: int, lines: list[str]) -> MagicMock:
    """Build a mock for `AsyncClient.stream` that yields *lines* as SSE."""

    class FakeResponse:
        def __init__(self) -> None:
            self.status_code = status
            self.reason_phrase = "OK" if status == 200 else "Error"

        async def __aenter__(self) -> FakeResponse:
            return self

        async def __aexit__(self, *exc: object) -> None:
            pass

        async def aiter_lines(self) -> Any:
            for line in lines:
                yield line

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise httpx.HTTPStatusError(
                    f"HTTP {self.status_code}",
                    request=httpx.Request("POST", "https://example.test"),
                    response=httpx.Response(self.status_code),
                )

    cm = MagicMock()
    cm.return_value = FakeResponse()
    return cm
