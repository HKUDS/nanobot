import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from agent.session_helpers import make_agent_loop

from nanobot.agent.context import TranscriptInput
from nanobot.agent.tools.context import RequestContext
from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.channels.a2a.runtime import A2AChannel
from nanobot.channels.manager import ChannelManager
from nanobot.command.results import command_reply
from nanobot.providers.base import LLMResponse


@pytest.fixture
async def transport():
    channel = A2AChannel({"allowFrom": ["alice", "bob"]}, MessageBus())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=channel.app), base_url="http://local") as client:
        yield channel, client
    await channel.stop()


def message():
    return {"message": {"messageId": "msg", "role": "user", "contextId": "shared",
                        "parts": [{"kind": "text", "text": "hello"}]}}


async def rpc(client, method, params, caller="alice"):
    return await asyncio.wait_for(client.post(
        "/", headers={"x-user-id": caller} if caller else {},
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
    ), 4)


async def test_discovery_and_access_policy(transport):
    channel, client = transport
    card = (await client.get("/.well-known/agent-card.json")).json()
    assert card["capabilities"]["streaming"] is True
    params = message()
    params["message"]["metadata"] = {"caller_id": "alice"}
    assert (await rpc(client, "message/send", params, "")).status_code == 403
    assert (await rpc(client, "message/send", params, "unknown")).status_code == 403
    channel.config.allow_from.clear()
    assert (await rpc(client, "message/send", params)).status_code == 403
    assert channel.bus.inbound.empty()


async def test_stream_immediate_response_and_task_ownership(transport):
    channel, client = transport
    request = asyncio.create_task(rpc(client, "message/stream", message()))
    inbound = await asyncio.wait_for(channel.bus.consume_inbound(), 3)
    assert inbound.content == "hello"
    await channel.send(OutboundMessage("a2a", inbound.chat_id, "working", event=ProgressEvent()))
    await channel.send(OutboundMessage("a2a", inbound.chat_id, "answer"))
    events = [json.loads(s[6:])["result"] for s in (await request).text.splitlines() if s.startswith("data: ")]
    assert events[-1]["final"] and events[-1]["status"]["state"] == "completed"
    assert any(e.get("artifact", {}).get("parts", [{}])[0].get("text") == "answer" for e in events)
    assert any(e.get("status", {}).get("message", {}).get("parts", [{}])[0].get("text") == "working" for e in events)
    query = {"id": inbound.chat_id}
    assert (await rpc(client, "tasks/get", query)).json()["result"]["contextId"] == "shared"
    for method in ["tasks/get", "tasks/cancel", "tasks/resubscribe"]:
        assert '"code":-32001' in (await rpc(client, method, query, "bob")).text.replace(" ", "")


async def test_context_isolation_and_cancellation(transport):
    channel, client = transport
    sessions = []
    for caller in ["alice", "bob", "alice"]:
        result = (await rpc(client, "message/send", {**message(), "configuration": {"blocking": False}}, caller)).json()
        inbound = await asyncio.wait_for(channel.bus.consume_inbound(), 3)
        sessions.append(inbound.session_key)
        assert inbound.chat_id == result["result"]["id"]
        canceled = (await rpc(client, "tasks/cancel", {"id": inbound.chat_id}, caller)).json()
        assert canceled["result"]["status"]["state"] == "canceled"
    assert sessions[0] == sessions[2] != sessions[1]


async def test_terminal_task_expiry(transport):
    channel, client = transport
    channel.store.ttl = 0
    request = asyncio.create_task(rpc(client, "message/send", message()))
    inbound = await asyncio.wait_for(channel.bus.consume_inbound(), 3)
    await channel.send(OutboundMessage("a2a", inbound.chat_id, "answer"))
    assert (await request).json()["result"]["status"]["state"] == "completed"
    assert (await rpc(client, "tasks/get", {"id": inbound.chat_id})).json()["error"]["code"] == -32001
    assert not channel.store.owners


async def test_cancel_finishes_original_stream(transport):
    channel, client = transport
    original = asyncio.create_task(rpc(client, "message/stream", message()))
    inbound = await asyncio.wait_for(channel.bus.consume_inbound(), 3)
    result = await rpc(client, "tasks/cancel", {"id": inbound.chat_id})
    assert result.json()["result"]["status"]["state"] == "canceled"
    final = [json.loads(line[6:])["result"] for line in (await original).text.splitlines()
             if line.startswith("data: ")][-1]
    assert final["final"] and final["status"]["state"] == "canceled"


async def test_overlapping_same_context_tasks_get_independent_turns(transport, tmp_path):
    channel, client = transport
    requests = []
    inputs = []
    for _ in range(2):
        requests.append(asyncio.create_task(rpc(client, "message/send", message())))
        inputs.append(await asyncio.wait_for(channel.bus.consume_inbound(), 3))
    first, second = inputs
    assert first.session_key == second.session_key
    pending = asyncio.Queue()
    pending.put_nowait(second)
    provider = MagicMock()
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=answer, tool_calls=[]) for answer in ("first answer", "second answer")
    ])
    loop = make_agent_loop(bus=channel.bus, provider=provider, workspace=tmp_path, model="test-model")
    runtime = loop.llm_runtime()
    for i, request in enumerate(requests):
        inbound = first if i == 0 else pending.get_nowait()
        result = await loop._run_agent_loop(
            TranscriptInput(history=[{"role": "user", "content": inbound.content}], current_message=None),
            runtime=runtime, pending_queue=pending,
            request_context=RequestContext(channel="a2a", chat_id=inbound.chat_id, runtime=runtime),
        )
        assert not result.had_injections
        await channel.send(OutboundMessage("a2a", inbound.chat_id, result.final_content))
        task = (await request).json()["result"]
        assert task["id"] == inbound.chat_id
        assert task["artifacts"][0]["parts"][0]["text"] == ("first answer", "second answer")[i]


@pytest.mark.parametrize("command", [True, False], ids=["command-receipt", "agent-failure"])
async def test_gateway_terminal_delivery(transport, command):
    channel, client = transport
    request = asyncio.create_task(rpc(client, "message/send", message()))
    inbound = await asyncio.wait_for(channel.bus.consume_inbound(), 3)
    msg = (command_reply(inbound, "/help", "command list") if command else
           OutboundMessage("a2a", inbound.chat_id, "", event=TurnFailureNotice(failure_kind="model")))
    prepared = ChannelManager._prepare_outbound(SimpleNamespace(channels={"a2a": channel}), msg)
    await ChannelManager._send_once(channel, prepared)
    task = (await request).json()["result"]
    if command:
        assert task["artifacts"][0]["parts"][0]["text"] == "command list"
    else:
        assert task["status"]["state"] == "failed"


async def test_stop_drains_live_stream(unused_tcp_port):
    channel = A2AChannel({"port": unused_tcp_port, "allowFrom": ["alice"]}, MessageBus())
    running = asyncio.create_task(channel.start())
    try:
        async with asyncio.timeout(5):
            while not (channel._server and channel._server.started):
                await asyncio.sleep(0.01)
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{unused_tcp_port}", trust_env=False) as client:
            request = asyncio.create_task(rpc(client, "message/stream", message()))
            await asyncio.wait_for(channel.bus.consume_inbound(), 3)
            await asyncio.wait_for(channel.stop(), 5)
            assert running.done()
            assert '"canceled"' in (await request).text
    finally:
        running.cancel()
        await asyncio.gather(running, return_exceptions=True)
