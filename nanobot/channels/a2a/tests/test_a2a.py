import asyncio
import json

import httpx
import pytest

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.a2a.runtime import A2AChannel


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
