from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import random
import subprocess
import sys
from contextlib import asynccontextmanager
from dataclasses import dataclass, field, replace
from textwrap import dedent
from types import SimpleNamespace
from typing import Any

import pytest
from agent.session_helpers import make_agent_loop
from aiohttp import web
from loguru import logger
from PIL import Image
from pypdf import PdfWriter

from nanobot.agent.model_runtime import ModelRuntimeResolver
from nanobot.bus.queue import MessageBus
from nanobot.providers.base import LLMResponse, ProviderCallContext
from nanobot.providers.factory import ProviderSnapshot
from nanobot.providers.openai_codex_provider import OpenAICodexProvider
from nanobot.utils.llm_runtime import LLMRuntime


@dataclass
class _Peer:
    socket: web.WebSocketResponse
    headers: dict[str, str]
    requests: list[dict[str, Any]] = field(default_factory=list)
    closed: asyncio.Event = field(default_factory=asyncio.Event)


def _events(response_id: str, output: list[dict[str, Any]] | None = None, *, usage=None):
    if output is None:
        output = [{
            "type": "message", "id": f"msg_{response_id}", "role": "assistant",
            "content": [{"type": "output_text", "text": "answer"}],
        }]
    events = []
    for index, item in enumerate(output):
        if item["type"] == "message":
            for block in item["content"]:
                events.append({"type": "response.output_text.delta", "delta": block["text"]})
        events.append({"type": "response.output_item.done", "output_index": index, "item": item})
    events.append({"type": "response.completed", "response": {
        "id": response_id, "status": "completed", "output": output,
        "usage": usage if usage is not None else {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
    }})
    return events


async def _complete(peer: _Peer, response_id: str, output=None, *, usage=None):
    for event in _events(response_id, output, usage=usage):
        await peer.socket.send_json(event)


class _ResponsesServer:
    def __init__(self):
        self.peers: list[_Peer] = []
        self.requests: list[tuple[_Peer, dict[str, Any]]] = []
        self.http_requests: list[dict[str, Any]] = []
        self.upgrade_attempts = 0
        self.reject_upgrade = False
        self.upgrade_status = 426
        self.upgrade_headers = []
        self.usage = None
        self.respond = self._respond

    async def _respond(self, peer, _body):
        await _complete(peer, f"resp_{len(self.requests)}", usage=self.usage)

    async def handle(self, request):
        if request.method == "POST":
            body = await request.json()
            self.http_requests.append(body)
            data = "".join(f"data: {json.dumps(event)}\n\n" for event in _events("resp_http", usage=self.usage))
            return web.Response(text=data, content_type="text/event-stream")
        self.upgrade_attempts += 1
        if self.reject_upgrade:
            return web.json_response(
                {"error": {"code": "token_revoked", "message": "PRIVATE INPUT"}},
                status=self.upgrade_status, headers=self.upgrade_headers,
            )
        socket = web.WebSocketResponse(max_msg_size=0)
        await socket.prepare(request)
        peer = _Peer(socket, dict(request.headers))
        self.peers.append(peer)
        try:
            async for message in socket:
                if message.type != web.WSMsgType.TEXT:
                    continue
                body = json.loads(message.data)
                peer.requests.append(body)
                self.requests.append((peer, body))
                await self.respond(peer, body)
        finally:
            peer.closed.set()
        return socket


@asynccontextmanager
async def _open_codex_peer(monkeypatch):
    server = _ResponsesServer()
    app = web.Application()
    app.router.add_route("*", "/responses", server.handle)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    url = f"http://127.0.0.1:{runner.addresses[0][1]}/responses"
    token = SimpleNamespace(account_id="acct", access="test-token")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.providers.openai_codex_provider.DEFAULT_CODEX_URL", url)
        mp.setattr("nanobot.providers.openai_codex_provider.get_codex_token", lambda **_: token)
        mp.setenv("NO_PROXY", "127.0.0.1,localhost")
        mp.setenv("no_proxy", "127.0.0.1,localhost")
        provider = OpenAICodexProvider(default_model="gpt-6-astra")
        try:
            yield provider, server, token, mp
        finally:
            await provider.aclose()
            await runner.cleanup()


def _messages(text="hello", instructions="You are nanobot."):
    return [{"role": "system", "content": instructions}, {"role": "user", "content": text}]


def _context(result: LLMResponse | None = None, pending=None, session="session-a", **kwargs):
    if result is None:
        state = None
    else:
        assert result.provider_state is not None
        state = result.provider_state.with_pending_messages(
            pending if pending is not None else [{"role": "user", "content": "next"}],
        )
    return ProviderCallContext(session_id=session, conversation_state=state, **kwargs)


async def test_codex_exports_langfuse_usage(monkeypatch):
    pytest.importorskip("langfuse")
    from importlib.metadata import version

    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

    import nanobot.providers.openai_codex_provider as codex

    for reject_upgrade in (False, True):
        async with _open_codex_peer(monkeypatch) as (_, server, _, _):
            server.reject_upgrade = reject_upgrade
            server.usage = {
                "input_tokens": 100, "output_tokens": 20, "total_tokens": 120,
                "input_tokens_details": {"cached_tokens": 80},
            }
            spans = []
            sdk_versions = []

            async def collect(request, _sdk_versions=sdk_versions, _spans=spans):
                _sdk_versions.append(request.headers.get("x-langfuse-sdk-version"))
                exported = ExportTraceServiceRequest.FromString(await request.read())
                for resource in exported.resource_spans:
                    for scope in resource.scope_spans:
                        _spans.extend(scope.spans)
                return web.Response(body=b"", content_type="application/x-protobuf")

            app = web.Application()
            app.router.add_post("/api/public/otel/v1/traces", collect)
            runner = web.AppRunner(app)
            await runner.setup()
            try:
                await web.TCPSite(runner, "127.0.0.1", 0).start()
                langfuse_url = f"http://127.0.0.1:{runner.addresses[0][1]}"
                # Isolate the SDK's global client and export threads from the test process.
                script = dedent('''
                    import asyncio
                    import os
                    import sys
                    from types import SimpleNamespace

                    from langfuse import Langfuse
                    import nanobot.providers.openai_codex_provider as codex
                    from nanobot.providers.base import ProviderCallContext

                    os.environ.pop("OTEL_EXPORTER_OTLP_HEADERS", None)
                    os.environ.pop("OTEL_EXPORTER_OTLP_TRACES_HEADERS", None)
                    client = Langfuse(
                        public_key="pk-local", secret_key="sk-local", base_url=sys.argv[2],
                        tracing_enabled=True,
                    )
                    os.environ["LANGFUSE_SECRET_KEY"] = "sk-local"
                    codex.DEFAULT_CODEX_URL = sys.argv[1]
                    codex.get_codex_token = lambda **_: SimpleNamespace(account_id="acct", access="token")

                    async def run():
                        provider = codex.OpenAICodexProvider(default_model="gpt-5.4")
                        try:
                            result = await provider.chat(
                                [{"role": "user", "content": "hello"}],
                                provider_context=ProviderCallContext(session_id="langfuse-test"),
                            )
                            assert result.content == "answer"
                        finally:
                            await provider.aclose()

                    try:
                        asyncio.run(run())
                    finally:
                        client.shutdown()
                ''')
                completed = await asyncio.to_thread(
                    subprocess.run, [sys.executable, "-c", script, codex.DEFAULT_CODEX_URL, langfuse_url],
                    capture_output=True, text=True, timeout=30,
                )
                assert completed.returncode == 0, completed.stdout + completed.stderr
            finally:
                await runner.cleanup()

            assert len(server.requests) == int(not reject_upgrade)
            assert len(server.http_requests) == int(reject_upgrade)
            assert sdk_versions == [version("langfuse")]
            assert len(spans) == 1
            span = spans[0]
            attributes = {item.key: item.value.string_value for item in span.attributes}
            assert span.name == "codex_request"
            assert span.end_time_unix_nano >= span.start_time_unix_nano > 0
            assert attributes["langfuse.observation.type"] == "generation"
            assert attributes["langfuse.observation.model.name"] == "gpt-5.4"
            assert attributes["langfuse.observation.output"] == "answer"
            assert json.loads(attributes["langfuse.observation.usage_details"]) == {
                "input": 20, "output": 20, "total": 120, "input_cached_tokens": 80,
            }


async def test_gateway_image_and_pdf_attachments_and_batch_budget(monkeypatch, tmp_path):
    # Subcase 1: image turn followed by PDF attachment turn on one websocket peer.
    attach_dir = tmp_path / "attachments"
    attach_dir.mkdir()
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        image = attach_dir / "image.png"
        png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1kAAAAASUVORK5CYII="
        image.write_bytes(base64.b64decode(png))
        pdf = attach_dir / "report.pdf"
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        writer.write(pdf)
        agent = make_agent_loop(
            bus=MessageBus(), provider=provider, workspace=attach_dir,
            model=provider.get_default_model(), context_window_tokens=128_000,
        )
        try:
            first = await agent.process_direct(
                "Describe this image.", session_key="websocket:attachments",
                channel="websocket", chat_id="attachments", media=[str(image)],
            )
            image.unlink()  # A deleted source must not break previous_response_id continuation.
            second = await agent.process_direct(
                "Summarize this PDF.", session_key="websocket:attachments",
                channel="websocket", chat_id="attachments", media=[str(pdf)],
            )
            assert first.content == second.content == "answer"
            assert len(server.peers) == 1
            assert len(server.requests) == 2
            initial, continued = [body for _, body in server.requests]
            content = next(item["content"] for item in initial["input"] if item.get("role") == "user")
            assert [b["image_url"] for b in content if b["type"] == "input_image"] == [f"data:image/png;base64,{png}"]
            texts = [b["text"] for b in content if b["type"] == "input_text"]
            assert "Describe this image." in texts
            assert texts.count(f"[image: {image}]") == 1
            assert continued["previous_response_id"] == "resp_1"
            assert "input_image" not in json.dumps(continued["input"])
            assert f"[Attachment: {pdf}]" in continued["input"][0]["content"][0]["text"]
            assert not server.http_requests
        finally:
            await agent.aclose()
        await asyncio.wait_for(server.peers[0].closed.wait(), 2)

    # Subcase 2: large image batch fits budget, preserves originals, and drops images on continuation.
    batch_dir = tmp_path / "batch"
    batch_dir.mkdir()
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        random_bytes = random.Random(234).randbytes(900 * 1800)
        image = Image.frombytes("L", (900, 1800), random_bytes).point(lambda x: 240 + x // 16)
        paths = [batch_dir / f"screenshot-{number}.jpg" for number in range(3)]
        for path in paths:
            image.save(path, "JPEG", quality=95)
        originals = [path.read_bytes() for path in paths]
        original_sizes = [4 * ((len(raw) + 2) // 3) for raw in originals]
        assert max(original_sizes) < 1_000_000 < sum(original_sizes)
        small = batch_dir / "thumbnail.jpg"
        Image.new("RGB", (32, 32), "white").save(small, "JPEG", quality=95)
        small_bytes = small.read_bytes()
        agent = make_agent_loop(
            bus=MessageBus(), provider=provider, workspace=batch_dir,
            model=provider.get_default_model(), context_window_tokens=128_000,
        )
        try:
            result = await agent.process_direct(
                "Read these screenshots.", session_key="websocket:large-images",
                channel="websocket", chat_id="large-images", media=[str(path) for path in [*paths, small]],
            )
            assert result.content == "answer"
            initial = server.requests[0][1]
            urls = [
                block["image_url"]
                for item in initial["input"]
                for block in item.get("content", [])
                if block["type"] == "input_image"
            ]
            assert len(urls) == 4
            assert sum(map(len, urls)) <= 1_000_000
            for url in urls[:3]:
                with Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1]))) as sent:
                    assert sent.size == (900, 1800)
            assert base64.b64decode(urls[3].split(",", 1)[1]) == small_bytes
            assert [path.read_bytes() for path in paths] == originals

            next_result = await agent.process_direct(
                "Continue.", session_key="websocket:large-images",
                channel="websocket", chat_id="large-images",
            )
            assert next_result.content == "answer"
            continued = server.requests[1][1]
            assert continued["previous_response_id"] == "resp_1"
            assert "input_image" not in json.dumps(continued["input"])
        finally:
            await agent.aclose()


async def test_codex_image_preparation_and_downscaling_budget(monkeypatch):
    # Tool images: compresses JPEG, preserves RGBA PNG transparency, does not mutate caller message.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        random_bytes = random.Random(234).randbytes(1080 * 2376)
        image = Image.frombytes("L", (1080, 2376), random_bytes).point(lambda x: 240 + x // 16)
        image_data = io.BytesIO()
        image.save(image_data, "JPEG", quality=98)
        transparent = Image.new("RGBA", (700, 700), (20, 60, 100, 80))
        png_data = io.BytesIO()
        transparent.save(png_data, "PNG", compress_level=0)
        images = [
            {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{base64.b64encode(raw).decode()}"}}
            for mime, raw in [("image/jpeg", image_data.getvalue()), ("image/png", png_data.getvalue())]
        ]
        message = {"role": "tool", "tool_call_id": "call_1", "content": images}
        original_message = json.dumps(message)
        assistant = {"role": "assistant", "content": "", "tool_calls": [{
            "id": "call_1", "type": "function",
            "function": {"name": "read_file", "arguments": '{"path":"image.jpg"}'},
        }]}
        result = await provider.chat(
            [*_messages("Read the image."), assistant, message], provider_context=_context(),
        )
        assert result.content == "answer"
        output = server.requests[0][1]["input"][-1]["output"]
        urls = [block["image_url"] for block in output]
        assert sum(map(len, urls)) <= 1_000_000
        assert len(base64.b64decode(urls[0].split(",", 1)[1])) < len(image_data.getvalue())
        with Image.open(io.BytesIO(base64.b64decode(urls[1].split(",", 1)[1]))) as sent_png:
            assert sent_png.mode == "RGBA"
            assert sent_png.size == transparent.size
            assert sent_png.tobytes() == transparent.tobytes()
        assert json.dumps(message) == original_message

    # Single oversized JPEG downscales conservatively within budget.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        image = Image.frombytes("RGB", (1600, 1600), random.Random(234).randbytes(1600 * 1600 * 3))
        original = io.BytesIO()
        image.save(original, "JPEG", quality=98)
        url = "data:image/jpeg;base64," + base64.b64encode(original.getvalue()).decode()
        assert len(url) > 1_000_000
        result = await provider.chat(
            _messages([{"type": "image_url", "image_url": {"url": url}}]),
            provider_context=_context(),
        )
        assert result.content == "answer"
        sent_url = server.requests[0][1]["input"][0]["content"][0]["image_url"]
        assert len(sent_url) <= 1_000_000
        with Image.open(io.BytesIO(base64.b64decode(sent_url.split(",", 1)[1]))) as sent:
            assert 1200 <= sent.width < 1600
            assert 1200 <= sent.height < 1600


async def test_codex_continuation_concurrent_sessions_and_context_replay(monkeypatch):
    # Subcase 1: multi-turn attachment, reasoning, and tool continuation without replaying history.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        reasoning = {
            "type": "reasoning", "id": "rs_1", "status": "completed",
            "encrypted_content": "opaque-reasoning", "summary": [{"type": "summary_text", "text": "thinking"}],
        }
        call = {
            "type": "function_call", "id": "fc_1", "call_id": "call_1",
            "name": "read_file", "arguments": '{"path":"report.pdf"}',
        }

        async def respond(peer, _body):
            if len(server.requests) == 1:
                await _complete(peer, "resp_1", [reasoning, call])
            else:
                await _complete(peer, f"resp_{len(server.requests)}")

        server.respond = respond
        image = "data:image/png;base64," + "A" * 100_000
        messages = _messages([
            {"type": "image_url", "image_url": {"url": image}},
            {"type": "text", "text": "Read this image."},
        ])
        thinking = []
        tool_progress = []

        async def on_thinking(delta):
            thinking.append(delta)

        async def on_tool(delta):
            tool_progress.append(delta)

        first = await provider.chat_stream(
            messages, provider_context=_context(), on_thinking_delta=on_thinking,
            on_tool_call_delta=on_tool,
        )
        assert first.finish_reason == "stop"
        assert first.tool_calls[0].id == "call_1|fc_1"
        assert thinking == ["thinking"]
        assert tool_progress[0]["call_id"] == "call_1"
        assert first.usage.total_tokens == 15
        tool_output = [{"role": "tool", "tool_call_id": first.tool_calls[0].id, "content": "PDF extracted text"}]
        second = await provider.chat(_messages(), provider_context=_context(first, tool_output))
        third = await provider.chat(
            _messages("Summarize [Attachment: /workspace/report.pdf]"),
            provider_context=_context(second, [{"role": "user", "content": "Summarize [Attachment: /workspace/report.pdf]"}]),
        )
        assert third.content == "answer"
        assert len(server.peers) == 1
        bodies = [body for _, body in server.requests]
        assert bodies[0]["type"] == "response.create"
        assert bodies[0]["store"] is False
        assert "stream" not in bodies[0]
        assert image in json.dumps(bodies[0])
        assert bodies[1]["previous_response_id"] == "resp_1"
        assert bodies[1]["input"] == [{"type": "function_call_output", "call_id": "call_1", "output": "PDF extracted text"}]
        assert bodies[2]["previous_response_id"] == "resp_2"
        assert len(bodies[2]["input"]) == 1
        assert image not in json.dumps(bodies[1:])
        assert "opaque-reasoning" not in json.dumps(bodies[1:])
        assert image in json.dumps(third.provider_state.to_private_record())
        assert "opaque-reasoning" in json.dumps(third.provider_state.to_private_record())
        assert "previous_response_id" not in json.dumps(third.provider_state.to_private_record())
        headers = server.peers[0].headers
        assert headers["OpenAI-Beta"] == "responses_websockets=2026-02-06"
        assert headers["Authorization"] == "Bearer test-token"
        assert headers["chatgpt-account-id"] == "acct"
        assert headers["session-id"] == hashlib.sha256(b"session-a").hexdigest()

    # Subcase 2: concurrent sessions stay isolated on distinct sockets and response chains.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        first_a, first_b = await asyncio.gather(*(
            provider.chat(_messages(session), provider_context=_context(session=session))
            for session in ("session-a", "session-b")
        ))
        await asyncio.gather(*(
            provider.chat(_messages("next"), provider_context=_context(result, session=session))
            for result, session in ((first_a, "session-a"), (first_b, "session-b"))
        ))
        assert len(server.peers) == 2
        assert all(len(peer.requests) == 2 for peer in server.peers)
        assert server.peers[0].headers["session-id"] != server.peers[1].headers["session-id"]
        for peer in server.peers:
            assert "previous_response_id" not in peer.requests[0]
            assert peer.requests[1]["previous_response_id"] in {"resp_1", "resp_2"}
            assert len(peer.requests[1]["input"]) == 1
        assert server.peers[0].requests[1]["previous_response_id"] != server.peers[1].requests[1]["previous_response_id"]

    # Subcase 3: changing instructions, tools, model, or history forces full input replay.
    for change in ("instructions", "tools", "model", "history"):
        async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
            first = await provider.chat(_messages(), provider_context=_context())
            messages = _messages("next")
            context = _context(first)
            kwargs: dict[str, Any] = {}
            if change == "instructions":
                messages = _messages("next", instructions="Use a different system prompt.")
            elif change == "tools":
                kwargs["tools"] = [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}}]
            elif change == "model":
                kwargs["model"] = "gpt-6-luna"
                messages = [*_messages(), {"role": "assistant", "content": "answer"}, {"role": "user", "content": "next"}]
            else:
                context = _context()
                messages = _messages("Edited previous message")
            result = await provider.chat(messages, provider_context=context, **kwargs)
            assert result.content == "answer", change
            body = server.requests[-1][1]
            assert "previous_response_id" not in body, change
            assert len(body["input"]) == (1 if change == "history" else 3), change
            assert not server.http_requests, change


async def test_codex_reconnect_and_cache_recovery(monkeypatch):
    # Reconnects with fresh auth headers and full replay after credentials change.
    async with _open_codex_peer(monkeypatch) as (provider, server, token, _):
        first = await provider.chat(_messages(), provider_context=_context())
        token.account_id = "other-account"
        token.access = "other-token"
        result = await provider.chat(_messages("next"), provider_context=_context(first))
        assert result.content == "answer"
        assert len(server.peers) == 2
        assert server.peers[0].closed.is_set()
        assert server.peers[1].headers["Authorization"] == "Bearer other-token"
        assert server.peers[1].headers["chatgpt-account-id"] == "other-account"
        assert "previous_response_id" not in server.requests[-1][1]
        assert len(server.requests[-1][1]["input"]) == 3

    # Reconnects with durable history after server-initiated disconnect.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        async def respond_and_close(peer, _body):
            await _complete(peer, f"resp_{len(server.requests)}")
            if len(server.requests) == 1:
                await peer.socket.close()

        server.respond = respond_and_close
        first = await provider.chat(_messages(), provider_context=_context())
        await asyncio.wait_for(server.peers[0].closed.wait(), 2)
        result = await provider.chat(_messages("next"), provider_context=_context(first))
        assert result.content == "answer"
        assert len(server.peers) == 2
        assert "previous_response_id" not in server.requests[-1][1]
        assert len(server.requests[-1][1]["input"]) == 3

    # Recovers expired connection cache once via fresh socket and full replay.
    for code in ("previous_response_not_found", "websocket_connection_limit_reached"):
        async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
            async def respond_expired(peer, _body, _server=server, _code=code):
                if len(_server.requests) == 2:
                    await peer.socket.send_json(
                        {"type": "error", "status": 400, "error": {"code": _code, "message": "expired"}}
                    )
                else:
                    await _complete(peer, f"resp_{len(_server.requests)}")

            server.respond = respond_expired
            first = await provider.chat(_messages(), provider_context=_context())
            result = await provider.chat(_messages("next"), provider_context=_context(first))
            assert result.content == "answer", code
            assert len(server.peers) == 2, code
            assert len(server.requests) == 3, code
            assert server.requests[1][1]["previous_response_id"] == "resp_1", code
            assert len(server.requests[1][1]["input"]) == 1, code
            assert "previous_response_id" not in server.requests[2][1], code
            assert len(server.requests[2][1]["input"]) == 3, code
            assert not server.http_requests, code


async def test_codex_cancellation_eviction_and_runtime_shutdown(monkeypatch):
    # Cancelled stream closes socket before next request replays full input.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        delta_received = asyncio.Event()

        async def respond(peer, _body):
            if len(server.requests) == 2:
                await peer.socket.send_json({"type": "response.output_text.delta", "delta": "partial"})
            else:
                await _complete(peer, f"resp_{len(server.requests)}")

        async def on_delta(_delta):
            delta_received.set()

        server.respond = respond
        first = await provider.chat(_messages(), provider_context=_context())
        task = asyncio.create_task(provider.chat_stream(
            _messages("next"), provider_context=_context(first), on_content_delta=on_delta,
        ))
        await asyncio.wait_for(delta_received.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.wait_for(server.peers[0].closed.wait(), 2)
        result = await provider.chat(_messages("next"), provider_context=_context(first))
        assert result.content == "answer"
        assert len(server.peers) == 2
        assert "previous_response_id" not in server.requests[-1][1]
        assert len(server.requests[-1][1]["input"]) == 3

    # Idle socket eviction under max_sessions=1 preserves full replay on return.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        provider._responses.websocket_options = replace(provider._responses.websocket_options, max_sessions=1)
        first = await provider.chat(_messages(), provider_context=_context())
        await provider.chat(_messages("other"), provider_context=_context(session="session-b"))
        await asyncio.wait_for(server.peers[0].closed.wait(), 2)
        result = await provider.chat(_messages("next"), provider_context=_context(first))
        assert result.content == "answer"
        assert len(server.peers) == 3
        assert "previous_response_id" not in server.requests[-1][1]
        assert len(server.requests[-1][1]["input"]) == 3

    # ModelRuntimeResolver shutdown idempotently closes both original and replaced providers.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        replacement = OpenAICodexProvider(default_model="gpt-6-astra")
        resolver = ModelRuntimeResolver(
            LLMRuntime.capture(
                provider, provider.get_default_model(), context_window_tokens=None,
            ),
            provider_snapshot_loader=lambda: ProviderSnapshot(
                provider=replacement, model=replacement.get_default_model(),
                context_window_tokens=100_000, signature=("replacement",),
            ),
        )
        try:
            await provider.chat(_messages(), provider_context=_context())
            resolver.refresh()
            await replacement.chat(_messages(), provider_context=_context(session="session-b"))
            await resolver.aclose()
            await resolver.aclose()
            await asyncio.gather(*(asyncio.wait_for(peer.closed.wait(), 2) for peer in server.peers))
            assert len(server.peers) == 2
        finally:
            await replacement.aclose()


async def test_codex_http_fallback_and_retry_budgets(monkeypatch):
    # Unsupported upgrade (426) switches stickily to HTTP full replay.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        server.reject_upgrade = True
        first = await provider.chat(_messages(), provider_context=_context())
        second = await provider.chat(_messages("next"), provider_context=_context(first))
        assert first.content == second.content == "answer"
        assert server.upgrade_attempts == 1
        assert len(server.http_requests) == 2
        assert len(server.http_requests[1]["input"]) == 3
        assert all("previous_response_id" not in body for body in server.http_requests)

    # Transport retry budget switches only the failing session to HTTP.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, mp):
        mp.setattr(provider, "_CHAT_RETRY_DELAYS", (0, 0, 0))

        async def close_1011(peer, _body):
            await peer.socket.close(code=1011, message=b"keepalive ping timeout")

        server.respond = close_1011
        first = await provider.chat_with_retry(_messages(), provider_context=_context())
        assert first.content == "answer"
        assert len(server.requests) == 3
        assert len(server.http_requests) == 1

        second = await provider.chat(_messages("next"), provider_context=_context(first))
        assert second.content == "answer"
        assert len(server.requests) == 3
        assert len(server.http_requests[1]["input"]) == 3
        assert "previous_response_id" not in server.http_requests[1]

        server.respond = server._respond
        other = await provider.chat(_messages(), provider_context=_context(session="session-b"))
        assert other.content == "answer"
        assert len(server.requests) == 4
        assert len(server.http_requests) == 2

    # Streaming fallback does not repeat already-emitted partial output, then uses HTTP next turn.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, mp):
        mp.setattr(provider, "_CHAT_RETRY_DELAYS", (0, 0, 0))
        deltas = []

        async def partial_then_close(peer, _body):
            if len(server.requests) == 3:
                await peer.socket.send_json({"type": "response.output_text.delta", "delta": "partial"})
            await peer.socket.close(code=1011, message=b"keepalive ping timeout")

        async def on_delta(delta):
            deltas.append(delta)

        server.respond = partial_then_close
        result = await provider.chat_stream_with_retry(
            _messages(), provider_context=_context(), on_content_delta=on_delta,
        )
        assert result.finish_reason == "error"
        assert deltas == ["partial"]
        assert len(server.requests) == 3
        assert not server.http_requests

        next_result = await provider.chat(_messages("next"), provider_context=_context())
        assert next_result.content == "answer"
        assert len(server.requests) == 3
        assert len(server.http_requests) == 1

    # Stream idle timeout budget switches session to HTTP.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, mp):
        mp.setattr(provider, "_CHAT_RETRY_DELAYS", (0, 0, 0))
        mp.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "0.05")

        async def silent(_peer, _body):
            pass

        server.respond = silent
        result = await provider.chat_with_retry(_messages(), provider_context=_context())
        assert result.content == "answer"
        assert len(server.requests) == 3
        assert len(server.http_requests) == 1


async def test_codex_websocket_errors_redaction_and_interrupted_stream(monkeypatch):
    # Rejected 401 handshake accepts repeated response headers and redacts private input.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        server.reject_upgrade = True
        server.upgrade_status = 401
        server.upgrade_headers = [("Set-Cookie", "first=fixture"), ("Set-Cookie", "second=fixture")]
        result = await provider.chat(_messages(), provider_context=_context())
        assert result.finish_reason == "error"
        assert result.error_status_code == 401
        assert result.error_code == "token_revoked"
        assert result.error_should_retry is False
        assert "PRIVATE INPUT" not in result.content
        assert not server.http_requests

    # WebSocket 429 errors preserve retry policy, Retry-After, and redact message/token echoes.
    for code, retry in (("insufficient_quota", False), ("rate_limit_exceeded", True)):
        async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
            async def respond_429(peer, _body, _code=code):
                await peer.socket.send_json({
                    "type": "error", "status": 429, "headers": {"Retry-After": "2"},
                    "error": {"type": _code, "code": _code, "message": "PRIVATE INPUT test-token"},
                })

            server.respond = respond_429
            result = await provider.chat(_messages(), provider_context=_context())
            assert result.finish_reason == "error", code
            assert result.error_kind == "http", code
            assert result.error_status_code == 429, code
            assert result.error_code == code
            assert result.error_should_retry is retry, code
            assert result.error_retry_after_s == 2, code
            assert "PRIVATE INPUT" not in result.content, code
            assert "test-token" not in result.content, code
            assert not server.http_requests, code

    # Interrupted stream does not replay accepted request and redacts close reason in logs.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        deltas = []

        async def partial_close(peer, _body):
            await peer.socket.send_json({"type": "response.output_text.delta", "delta": "partial"})
            await peer.socket.close(code=1011, message=b"PRIVATE INPUT test-token")

        async def on_delta(delta):
            deltas.append(delta)

        server.respond = partial_close
        logs = []
        sink_id = logger.add(lambda message: logs.append(str(message)))
        try:
            result = await provider.chat_stream(_messages(), provider_context=_context(), on_content_delta=on_delta)
        finally:
            logger.remove(sink_id)
        assert result.finish_reason == "error"
        assert result.error_kind == "connection"
        assert result.error_should_retry is True
        assert result.provider_state is None
        assert deltas == ["partial"]
        assert len(server.requests) == 1
        assert not server.http_requests
        assert "PRIVATE INPUT" not in result.content
        log = "\n".join(logs)
        assert "received_code=1011" in log
        assert "received_reason=redacted" in log
        assert "direction=received" in log
        assert "PRIVATE INPUT" not in log
        assert "test-token" not in log

    # Both failed response envelopes keep server_error retryable and redact message.
    envelopes = [
        {"type": "response.failed", "response": {"error": {"code": "server_error", "message": "PRIVATE INPUT"}}},
        {"type": "error", "status_code": 503, "error": {"code": "server_error", "message": "PRIVATE INPUT"}},
    ]
    for event in envelopes:
        async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
            async def respond_failed(peer, _body, _event=event):
                await peer.socket.send_json(_event)

            server.respond = respond_failed
            result = await provider.chat(_messages(), provider_context=_context())
            assert result.finish_reason == "error", event["type"]
            assert result.error_code == "server_error", event["type"]
            assert result.error_should_retry is True, event["type"]
            assert "PRIVATE INPUT" not in result.content, event["type"]
            assert not server.http_requests, event["type"]


@pytest.mark.parametrize("failure", ["idle", "websocket_connection_limit_reached"])
async def test_optional_compaction_reconnects_after_first_event(monkeypatch, failure):
    async with _open_codex_peer(monkeypatch) as (provider, server, _, mp):
        mp.setattr(provider, "_CHAT_RETRY_DELAYS", (0,))
        mp.setenv("NANOBOT_STREAM_IDLE_TIMEOUT_S", "0.2")
        first = await provider.chat(_messages(), provider_context=_context())

        async def respond(peer, body):
            if len(server.requests) == 2:
                await peer.socket.send_json({"type": "response.created", "response": {"id": "partial"}})
                if failure != "idle":
                    await peer.socket.send_json({
                        "type": "error", "status": 400, "error": {"code": failure},
                    })
            elif body["input"][-1].get("type") == "compaction_trigger":
                await _complete(peer, "compact", [{"type": "compaction", "encrypted_content": "short"}])
            else:
                await _complete(peer, "answer")

        server.respond = respond
        result = await provider.chat_stream_with_retry(
            _messages("next"), max_tokens=1, provider_context=_context(first, context_window_tokens=16),
        )
        assert result.content == "answer"
        assert result.provider_compaction_applied
        _, (old, trigger), (new, retry), (_, generation) = server.requests
        assert old is not new
        assert trigger["input"] == [{"type": "compaction_trigger"}]
        assert "previous_response_id" not in retry
        assert retry["input"][-1] == {"type": "compaction_trigger"}
        assert [item["content"][0]["text"] for item in retry["input"][:-1]] == ["hello", "answer"]
        assert any(item.get("type") == "compaction" for item in generation["input"])
        assert generation["input"][-1]["content"][0]["text"] == "next"


async def test_codex_compaction_flows_and_capability_handling(monkeypatch):
    compaction = {"type": "compaction", "id": "cmp_1", "encrypted_content": "compacted"}

    # Triggered compaction restarts continuation from rewritten compacted history.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        async def respond_compaction(peer, _body):
            await _complete(
                peer,
                f"resp_{len(server.requests)}",
                [compaction] if len(server.requests) == 2 else None,
            )

        server.respond = respond_compaction
        first = await provider.chat(_messages(), provider_context=_context())
        result = await provider.chat(
            _messages("next"),
            provider_context=_context(first, context_window_tokens=4_000, compaction_input_budget=10_000),
            max_tokens=10,
        )
        assert result.content == "answer"
        assert result.provider_compaction_applied
        assert len(server.requests) == 3
        assert server.requests[1][1]["previous_response_id"] == "resp_1"
        assert server.requests[1][1]["input"] == [{"type": "compaction_trigger"}]
        assert "previous_response_id" not in server.requests[2][1]
        assert any(item.get("type") == "compaction" for item in server.requests[2][1]["input"])

    # Required compaction errors keep native capability unless explicitly unsupported.
    for unsupported in (False, True):
        async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
            first = await provider.chat(_messages(), provider_context=_context())

            async def respond_error(peer, _body, _unsupported=unsupported):
                await peer.socket.send_json({"type": "error", "status": 400, "error": {
                    "message": (
                        "Unknown input type compaction_trigger" if _unsupported
                        else "Invalid compaction_trigger: input exceeds context window"
                    ),
                }})

            server.respond = respond_error
            result = await provider.chat(
                _messages("next"), max_tokens=10,
                provider_context=_context(first, context_window_tokens=4_000, compaction_input_budget=10_000),
            )
            assert result.finish_reason == "error", unsupported
            assert provider.supports_native_compaction() is (not unsupported), unsupported
            assert len(server.requests) == 2, unsupported
            assert server.requests[-1][1]["input"] == [{"type": "compaction_trigger"}], unsupported
            assert not server.http_requests, unsupported

    # Inline compaction starts next request directly with compacted state.
    async with _open_codex_peer(monkeypatch) as (provider, server, _, _):
        async def respond_inline(peer, _body):
            await _complete(
                peer,
                f"resp_{len(server.requests)}",
                [compaction] if len(server.requests) == 1 else None,
            )

        server.respond = respond_inline
        first = await provider.chat(_messages(), provider_context=_context())
        result = await provider.chat(_messages("next"), provider_context=_context(first))
        assert result.content == "answer"
        assert "previous_response_id" not in server.requests[1][1]
        assert server.requests[1][1]["input"][0] == {"type": "compaction", "encrypted_content": "compacted"}
        assert len(server.requests[1][1]["input"]) == 2


async def test_persistent_new_deadline_continues_previous_response(monkeypatch):
    from datetime import datetime, timedelta, timezone

    from nanobot.providers import codex_persistent
    from nanobot.providers.oauth_catalog_cache import OAuthModelCatalogSnapshot
    from nanobot.providers.openai_codex_provider import _parse_openai_codex_models

    async with _open_codex_peer(monkeypatch) as (provider, server, _, mp):
        now = datetime(2026, 1, 1, tzinfo=timezone.utc)
        mp.setattr(codex_persistent, "utc_now", lambda: now)
        models = _parse_openai_codex_models({"models": [{
            "slug": "gpt-6-astra", "supported_reasoning_levels": ["high", "persistent"],
            "model_messages": {"persistent_turn_budget": {
                "instructions": "Check results.", "deadline_template": "Finish by {{ deadline }}.",
                "budget_seconds": 3600,
            }},
        }]})
        mp.setattr("nanobot.providers.openai_codex_provider.get_openai_codex_model_catalog",
                   lambda _: OAuthModelCatalogSnapshot(models, "remote", 0))
        first = await provider.chat(
            _messages("prior input"), reasoning_effort="persistent",
            provider_context=_context(turn_clock=codex_persistent.TurnClock()),
        )
        now += timedelta(minutes=5)
        second = await provider.chat(
            _messages("next"), reasoning_effort="persistent",
            provider_context=_context(first, turn_clock=codex_persistent.TurnClock()),
        )
        followup = server.requests[-1][1]
        assert followup.get("previous_response_id") == "resp_1"
        assert "prior input" not in json.dumps(followup)
        assert "Finish by 2026-01-01 01:05:00 UTC" in json.dumps(followup["input"])
        await provider.chat(_messages(), reasoning_effort="high", provider_context=_context(second))
        ordinary = server.requests[-1][1]
        assert ordinary["instructions"] == "You are nanobot."
        assert "prior input" in json.dumps(ordinary["input"])
        assert "Finish by" not in json.dumps(ordinary["input"])
