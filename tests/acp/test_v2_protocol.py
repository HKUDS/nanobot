"""ACP wire contracts. The child uses the real nanobot adapter and a deterministic run stream."""

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from acp import RequestError
from acp._transport import memory_transport_pair
from acp.connection import Connection
from acp.stdio import spawn_stdio_connection

from nanobot.acp.agent import NanobotAgent
from nanobot.acp.server import _Handshake, run_protocol
from nanobot.acp.v1 import V1Agent
from nanobot.acp.v2 import V2Agent
from nanobot.sdk.types import RunResult, StreamEvent

INFO = {"name": "editor", "version": "1"}


@pytest.mark.parametrize(("supported", "requested", "selected"), [
    ([1, 2], 1, 1), ([1, 2], 2, 2), ([1, 2], 3, 2), ([1], 2, 1), ([2], 2, 2), ([2], 1, None),
    ([1, 2], 0, None),
])
async def test_negotiate(supported, requested, selected):
    agent = NanobotAgent(SimpleNamespace())
    router = _Handshake(V1Agent(agent), V2Agent(agent), supported)
    local, peer = memory_transport_pair()
    async with Connection(router, local, listening=False) as conn:
        router.conn = conn
        params = {"protocolVersion": requested, "info": INFO} if requested >= 2 else {"protocolVersion": requested}
        if selected is None:
            with pytest.raises(RequestError) as exc:
                await router("initialize", params, False)
            assert (exc.value.code, exc.value.data) == (-32022, {"requested": requested, "supported": supported})
        else:
            result = (await router("initialize", params, False)).model_dump(by_alias=True, exclude_none=True)
            assert result["protocolVersion"] == selected
            assert result["info" if selected == 2 else "agentInfo"]["name"] == "nanobot"
    await peer.close()


async def test_v2_stdio_lifecycle(tmp_path):
    updates = asyncio.Queue()

    async def receive(method, params, notification):
        assert notification and method == "session/update"
        await updates.put(params)

    root = Path(__file__).resolve().parents[2]
    async with asyncio.timeout(50), spawn_stdio_connection(
        receive, sys.executable, str(Path(__file__).resolve()), str(tmp_path), env={"PYTHONPATH": str(root)}, cwd=root,
    ) as (conn, child):
        rpc = conn.send_request

        async def error(method, params, code):
            with pytest.raises(RequestError) as exc:
                await rpc(method, params)
            assert exc.value.code == code, exc.value.data
            return exc.value.data

        await error("session/new", {"cwd": str(tmp_path)}, -32600)
        await error("initialize", {"protocolVersion": True}, -32602)
        await error("initialize", {"protocolVersion": 2}, -32602)
        assert (await rpc("initialize", {"protocolVersion": 1}))["protocolVersion"] == 1
        result = await rpc("initialize", {"protocolVersion": 2, "info": INFO, "capabilities": {}})
        assert result["protocolVersion"] == 2 and result["capabilities"] == {"session": {}}
        setup = {"cwd": str(tmp_path), "mcpServers": []}
        await error("session/new", {**setup, "additionalDirectories": [str(tmp_path.parent)]}, -32602)
        await error("session/new", {**setup, "mcpServers": [{"command": "bad"}]}, -32602)
        sid = (await rpc("session/new", setup))["sessionId"]
        assert (await rpc("session/list", {}))["sessions"] == [{"cwd": str(tmp_path), "sessionId": sid}]
        assert (await rpc("session/list", {"cwd": str(tmp_path.parent)}))["sessions"] == []
        await error("initialize", {"protocolVersion": 1}, -32600)
        await error("session/delete", {"sessionId": sid}, -32601)
        await error("session/set_config_option", {"sessionId": sid, "configId": "mode", "type": "id", "value": "x"}, -32602)

        async def update(kind):
            event = await updates.get()
            assert event["sessionId"] == sid
            assert event["update"]["sessionUpdate"] == kind, event
            return event["update"]

        def prompt(text, **extra):
            return {"sessionId": sid, "prompt": [{"type": "text", "text": text}], **extra}

        await error("session/prompt", prompt(" "), -32602)
        await error("session/prompt", {"sessionId": sid, "prompt": [{"type": "_future"}]}, -32602)
        msg = prompt("go", idempotencyKey="first")
        msg["prompt"].append({"type": "resource_link", "name": "a", "uri": "file:///a"})
        ack = await rpc("session/prompt", msg)
        assert set(ack) == {"messageId"}
        user = await update("user_message")
        assert user["messageId"] == ack["messageId"] and user["content"] == msg["prompt"]
        assert (await update("state_update"))["state"] == "running"
        chunk = await update("agent_message_chunk")
        assert chunk["content"] == {"type": "text", "text": "checking"}
        started = await update("tool_call_update")
        finished = await update("tool_call_update")
        assert (started["toolCallId"], started["title"], started["status"]) == ("tool", "inspect", "in_progress")
        assert (finished["toolCallId"], finished["status"]) == (started["toolCallId"], "completed")
        end = await update("agent_message_chunk")
        assert end["content"]["text"] == "go\na: file:///a" and end["messageId"] != chunk["messageId"]
        assert (await update("state_update"))["stopReason"] == "end_turn"
        assert await rpc("session/prompt", msg) == ack  # No duplicate run or updates.

        await rpc("session/close", {"sessionId": sid})
        assert (await error("session/prompt", prompt("closed"), -32002)) == {"sessionId": sid}
        await error("session/resume", {**setup, "sessionId": sid, "replayFrom": {"type": "_unknown"}}, -32602)
        await rpc("session/resume", {**setup, "sessionId": sid, "replayFrom": {"type": "start"}})
        assert (await update("user_message")) == user
        assert (await update("agent_message_chunk")) == chunk
        await update("tool_call_update")
        await update("tool_call_update")
        assert (await update("agent_message_chunk")) == end
        await update("replay_complete")
        assert await update("state_update") == {"sessionUpdate": "state_update", "state": "idle"}

        await rpc("session/prompt", prompt("fail"))
        await update("user_message")
        await update("state_update")
        failure = await update("state_update")
        assert (failure["state"], failure["stopReason"], failure["error"]["code"]) == ("idle", "error", -32603)

        async def blocked():
            await rpc("session/prompt", prompt("hold"))
            await update("user_message")
            assert (await update("state_update"))["state"] == "running"
            assert (await update("agent_message_chunk"))["content"]["text"] == "started"

        await blocked()
        held = asyncio.create_task(error("session/prompt", prompt("queued"), -32800))
        await rpc("session/list", {})  # Wire barrier: held prompt has reached the server.
        await conn.send_notification("session/cancel", {"sessionId": sid})
        await held
        assert (await update("state_update"))["stopReason"] == "cancelled"
        await blocked()
        child.stdin.close()  # EOF during detached v2 work drains both adapter and model stream.
        assert await child.wait() == 0
    assert (tmp_path / "closed").read_text() == "hold\nhold\n"


async def _serve(path):
    class Run:
        def __init__(self, text):
            self.text = text

        async def stream_events(self):
            if self.text == "hold":
                yield StreamEvent(type="text.delta", delta="started")
                await asyncio.Future()
            if self.text != "fail":
                yield StreamEvent(type="text.delta", delta="checking")
                yield StreamEvent(type="tool.started", tool_call_id="tool", name="inspect")
                yield StreamEvent(type="tool.completed", tool_call_id="tool")

        async def wait(self):
            return RunResult(self.text, error="provider error" if self.text == "fail" else None)

        async def aclose(self):
            if self.text == "hold":
                with (path / "closed").open("a") as output:
                    output.write("hold\n")

    async def run_streamed(text, **_):
        return Run(text)

    agent = NanobotAgent(SimpleNamespace(runtime=SimpleNamespace(workspace=path), run_streamed=run_streamed))
    await run_protocol(agent, "auto")
    assert not agent.sessions


if __name__ == "__main__":
    asyncio.run(_serve(Path(sys.argv[1])))
