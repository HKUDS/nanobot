"""Wire-level test: a real ACP client pipe and a loopback-only model."""

import asyncio
import json
import os
import sys
from pathlib import Path

from aiohttp import web
from aiohttp.test_utils import TestServer


def _child_env(tmp_path: Path) -> dict[str, str]:
    # The subprocess doesn't inherit conftest's offline tokenizer fixture. Supply
    # the same byte vocabulary instead of fetching cl100k_base on its first turn.
    (tmp_path / "sitecustomize.py").write_text(
        "from tiktoken import Encoding\n"
        "from nanobot.utils import token_encoding\n"
        "token_encoding._encoding = Encoding(name='test-bytes', pat_str=r'(?s).', "
        "mergeable_ranks={bytes([i]): i for i in range(256)}, special_tokens={})\n",
        encoding="utf-8",
    )
    # Allow OS necessities, not the developer's provider credentials or launch selectors.
    env = {k: v for k, v in os.environ.items() if k.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "LANG"}}
    env.update(dict.fromkeys(("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"), str(tmp_path)))
    env.update(PYTHONPATH=os.pathsep.join((str(tmp_path), str(Path(__file__).resolve().parents[2]))),
               PYTHONUTF8="1", NO_PROXY="127.0.0.1", HTTPS_PROXY="http://127.0.0.1:1", HTTP_PROXY="http://127.0.0.1:1")
    return env


async def test_acp_stdio_streams_and_keeps_sessions_separate(tmp_path: Path) -> None:
    requests = []
    cancelled = asyncio.Event()

    async def model(request: web.Request) -> web.StreamResponse:
        body = await request.json()
        requests.append(body)
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        for text, finish in [("model", None), (" reply", None), (None, "stop")]:
            choice = {"index": 0, "delta": {"content": text} if text else {}, "finish_reason": finish}
            chunk = {"id": "chatcmpl-local", "object": "chat.completion.chunk", "created": 1,
                     "model": body["model"], "choices": [choice]}
            await response.write(f"data: {json.dumps(chunk)}\n\n".encode())
            if text == "model" and "Interrupt this turn" in str(body["messages"][-1]["content"]):
                # The client must receive live text, cancel, and get a stopReason
                # before this upstream response can finish. No sleep/race window.
                await cancelled.wait()
                return response
        await response.write(b"data: [DONE]\n\n")
        return response

    app = web.Application()
    app.router.add_post("/v1/chat/completions", model)
    home, workspace = tmp_path / "instance", tmp_path / "configured workspace"
    home.mkdir()
    workspace.mkdir()
    async with TestServer(app, host="127.0.0.1") as server:
        config = {
            "agents": {"defaults": {"workspace": str(workspace), "provider": "custom", "model": "custom/acp-test",
                                    "dream": {"enabled": False}}},
            "providers": {"custom": {"apiBase": str(server.make_url("/v1")), "apiKey": "local-test-only"}},
        }
        (home / "config.json").write_text(json.dumps(config), encoding="utf-8")
        log_path = tmp_path / "stderr.log"
        with log_path.open("wb") as log:
            process = await asyncio.create_subprocess_exec(
                sys.executable, "-m", "nanobot", "--home", str(home), "acp",
                cwd=Path(__file__).resolve().parents[2], env=_child_env(tmp_path),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=log,
            )
        assert process.stdin and process.stdout

        async def rpc(request_id, method, params, *, expected_text="", error_code=None, cancel_on_delta=False):
            request = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
            process.stdin.write(json.dumps(request).encode() + b"\n")
            await process.stdin.drain()
            chunks = []
            async with asyncio.timeout(45):
                while True:
                    line = await process.stdout.readline()
                    assert line, log_path.read_text(encoding="utf-8", errors="replace")
                    message = json.loads(line)  # no banners or diagnostics allowed on stdout
                    assert message["jsonrpc"] == "2.0"
                    if "id" in message:
                        assert message["id"] == request_id, message
                        if error_code is not None:
                            assert message["error"]["code"] == error_code, message
                            return
                        assert "result" in message, message
                        assert "".join(chunks) == expected_text
                        return message["result"]
                    assert message["method"] == "session/update"
                    notification = message["params"]
                    assert notification["sessionId"] == params["sessionId"]
                    update = notification["update"]
                    if update["sessionUpdate"] == "agent_message_chunk":
                        assert update["content"]["type"] == "text"
                        chunks.append(update["content"]["text"])
                        if cancel_on_delta and chunks[-1]:
                            cancel_on_delta = False
                            cancel = {"jsonrpc": "2.0", "method": "session/cancel",
                                      "params": {"sessionId": notification["sessionId"]}}
                            process.stdin.write(json.dumps(cancel).encode() + b"\n")
                            await process.stdin.drain()

        async def prompt(request_id, session_id, text):
            params = {"sessionId": session_id, "prompt": [{"type": "text", "text": text}]}
            result = await rpc(request_id, "session/prompt", params, expected_text="model reply")
            assert result["stopReason"] == "end_turn"

        try:
            init = await rpc(1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            assert init["protocolVersion"] == 1
            await rpc(2, "session/new", {"cwd": str(home), "mcpServers": []}, error_code=-32602)
            new = {"cwd": str(workspace), "mcpServers": []}
            first = (await rpc(3, "session/new", new))["sessionId"]
            await prompt(4, first, "Remember the cobalt acorn.")
            await prompt(5, first, "What was the keepsake?")
            second = (await rpc(6, "session/new", new))["sessionId"]
            assert second != first
            await prompt(7, second, "Fresh session question.")
            assert len(requests) == 3 and all(body["stream"] for body in requests)
            followup, separate = [json.dumps(body["messages"]) for body in requests[1:]]
            assert "cobalt acorn" in followup and "model reply" in followup and "keepsake?" in followup
            assert "Fresh session question" in separate and "cobalt acorn" not in separate and "keepsake?" not in separate

            interrupted = {"sessionId": second, "prompt": [{"type": "text", "text": "Interrupt this turn."}]}
            result = await rpc(8, "session/prompt", interrupted, expected_text="model", cancel_on_delta=True)
            assert result["stopReason"] == "cancelled"
            cancelled.set()
            await prompt(9, second, "Continue after cancellation.")
            assert "Continue after cancellation" in str(requests[-1]["messages"][-1]["content"])

            process.stdin.close()
            assert await asyncio.wait_for(process.wait(), 15) == 0, log_path.read_text(errors="replace")
            assert await process.stdout.read() == b""
        finally:
            cancelled.set()
            if process.returncode is None:
                process.stdin.close()
                try:
                    await asyncio.wait_for(process.wait(), 5)
                except TimeoutError:
                    process.kill()
                    await process.wait()
