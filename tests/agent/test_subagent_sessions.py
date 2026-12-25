from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from agent.session_helpers import make_agent_loop, stop_loop
from nanobot.agent.subagent import (
    SUBAGENT,
    SUBAGENT_METADATA_KEY,
    SubagentControlError,
)
from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.bus.events import InboundMessage
from nanobot.bus.outbound_events import SessionUpdatedEvent
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import ModelPresetConfig
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.session.history_visibility import HIDDEN_HISTORY_META
from nanobot.session.manager import SessionPolicy
from nanobot.session.model_selection import SessionModelPreset
from nanobot.session.session_handles import SessionHandleResolver
from nanobot.session.types import PARENT_SESSION_KEY, SESSION_TYPE_KEY


class _ScriptedProvider(LLMProvider):
    def __init__(self, handler: Any) -> None:
        super().__init__(api_key=None, api_base=None, provider_name="test")
        self._handler = handler
        self.calls: list[dict[str, Any]] = []

    def get_default_model(self) -> str:
        return "test-model"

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
        call = {
            "messages": messages,
            "tools": tools,
            "model": model,
            "temperature": temperature,
        }
        self.calls.append(call)
        result = self._handler(call)
        if asyncio.iscoroutine(result):
            return await result
        return result


@pytest.mark.asyncio
async def test_subagent_background_run_wakeup_and_read_session(tmp_path: Path) -> None:
    bus = MessageBus()
    child_done = asyncio.Event()
    parent_wakeup = asyncio.Event()

    def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = next(
            (m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"),
            "",
        )
        text = last_user if isinstance(last_user, str) else ""
        if "[Subagent" in text:
            parent_wakeup.set()
            return LLMResponse(content="Parent saw wakeup.")
        if "Collect facts" in text:
            child_done.set()
            return LLMResponse(content="Facts collected: 42.")
        return LLMResponse(content="Parent ready.")

    provider = _ScriptedProvider(handle)
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=provider)
    parent_key = "websocket:parent-1"
    parent = await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        out = await loop.subagents.create(
            "Collect facts",
            parent_key=parent_key,
            origin_message_id="msg-origin-1",
            parent_generation=parent.generation,
        )
        tasks = await loop.subagents.alist_for_parent(parent_key)
        assert len(tasks) == 1
        task_id = tasks[0]["task_id"]
        assert out == f"Subagent started (id: {task_id})."
        child_key = tasks[0]["session_key"]
        assert child_key.startswith("websocket:")
        assert tasks[0]["promoted"] is False
        assert tasks[0]["title"] == "Collect facts"

        await asyncio.wait_for(child_done.wait(), timeout=5.0)
        await asyncio.wait_for(parent_wakeup.wait(), timeout=5.0)

        parent_replay = None
        for _ in range(400):
            tasks = await loop.subagents.alist_for_parent(parent_key)
            parent_replay = await loop.sessions.state.read_replay(parent_key)
            if (
                tasks[0]["state"] == "done"
                and parent_replay is not None
                and any(
                    m.get("role") == "assistant" and "Parent saw wakeup." in str(m.get("content", ""))
                    for m in parent_replay.messages
                )
            ):
                break
            await asyncio.sleep(0.005)
        assert tasks[0]["state"] == "done"
        assert tasks[0]["promoted"] is False
        assert parent_replay is not None

        announce_msgs = [
            m for m in parent_replay.messages
            if m.get("role") == "user" and "[Subagent 'Collect facts'" in str(m.get("content", ""))
        ]
        assert len(announce_msgs) == 1
        assert "Facts collected: 42." in announce_msgs[0]["content"]
        assert child_key in announce_msgs[0]["content"]
        assert announce_msgs[0].get(HIDDEN_HISTORY_META) == {
            "kind": "subagent_result",
            "subagent_task_id": task_id,
        }

        read_tool = loop.tools.get("read_session")
        assert read_tool is not None
        with request_context(RequestContext(channel="websocket", chat_id="parent-1", session_key=parent_key)):
            parent_read = json.loads(await read_tool.execute(session_key=child_key))
        assert parent_read["task_state"] == "done"
        assert any("Facts collected: 42." in str(m.get("content", "")) for m in parent_read["messages"])

        with request_context(RequestContext(channel="websocket", chat_id="other", session_key="websocket:other")):
            other_read = await read_tool.execute(session_key=child_key)
            other_reads_parent = json.loads(await read_tool.execute(session_key=parent_key))
        assert "not found" in other_read.lower()
        assert not any("[Subagent 'Collect facts'" in str(m.get("content", "")) for m in other_reads_parent["messages"])

        ui_scopes: list[str | None] = []
        wakeup_reply_meta: list[dict[str, Any]] = []
        while not bus.outbound.empty():
            msg = bus.outbound.get_nowait()
            if msg.chat_id == "parent-1" and isinstance(msg.event, SessionUpdatedEvent):
                ui_scopes.append(msg.event.scope)
            if msg.chat_id == "parent-1" and "Parent saw wakeup." in str(msg.content):
                wakeup_reply_meta.append(dict(msg.metadata))
        assert "subagents" in ui_scopes
        assert any(meta.get("origin_message_id") == "msg-origin-1" for meta in wakeup_reply_meta)
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
@pytest.mark.parametrize("channel", ["websocket", "telegram"])
async def test_background_task_private_messages(tmp_path: Path, channel: str) -> None:
    parent = f"{channel}:parent"
    started, resume, progress, completed = (asyncio.Event() for _ in range(4))
    child_inputs: list[str] = []
    child_results: list[str] = []
    updates: list[str] = []

    async def handle(call: dict[str, Any]) -> LLMResponse:
        messages = call["messages"]
        text = str(next(m["content"] for m in reversed(messages) if m["role"] == "user"))
        if "[Subagent '" in text:
            if "Final images" in text:
                completed.set()
            return LLMResponse(content="Delivered")
        if "Preview ready" in text:
            updates.append(text)
            progress.set()
            return LLMResponse(content="Preview received")
        child_inputs.append(text)
        if len(child_inputs) == 1:
            started.set()
            await resume.wait()
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="preview", name="send_session_message",
                arguments={
                    "to": address, "content": "Preview ready", "expect_reply": True, "reply_timeout_seconds": 5,
                },
            )])
        child_results.extend(str(m["content"]) for m in messages if m["role"] == "tool")
        await progress.wait()
        return LLMResponse(content="Final images")

    loop = make_agent_loop(workspace=tmp_path, bus=MessageBus(), provider=_ScriptedProvider(handle))
    await loop.sessions.state.get_header(parent)
    await loop.sessions.state.get_header("websocket:other")
    worker = asyncio.create_task(loop.run())
    sender = loop.tools.get("send_session_message")
    assert sender is not None

    async def send(source: str, generation: str | None = None) -> str:
        with request_context(RequestContext(
            channel=channel, chat_id="parent", session_key=source, session_generation=generation,
        )):
            return await sender.execute(to=address, content="Skip the report", expect_reply=True, reply_timeout_seconds=5)

    try:
        result = await loop.subagents.create("Compare images", parent_key=parent)
        await asyncio.wait_for(started.wait(), 5)
        task, = await loop.subagents.alist_for_parent(parent)
        task_id = task["task_id"]
        address = f"@task-{task_id}"
        assert result.count(task_id) == 1
        assert "@task-<id>" in sender.description
        assert address in child_inputs[0] and child_inputs[0].count(task_id) == 1
        assert await SessionHandleResolver(loop.sessions).ahandle_for_session(task["session_key"]) is None
        assert (await send("websocket:other")).startswith("Error:")
        assert (await send(parent, "stale")).startswith("Error:")
        receipt = await send(parent)
        assert receipt.startswith("Sent.") and "5s" in receipt and task_id not in receipt
        resume.set()
        await asyncio.wait_for(progress.wait(), 5)
        await asyncio.wait_for(completed.wait(), 5)
        assert child_results[0].startswith("Sent.") and task_id not in child_results[0]
        assert address in updates[0] and updates[0].count(task_id) == 1
        assert "Reply with send_session_message" in updates[0]
        assert len(child_inputs) == 2 and "Skip the report" in child_inputs[1]
        assert "Reply with send_session_message" in child_inputs[1] and task_id not in child_inputs[1]
        assert (await send(parent)).startswith("Error:")
    finally:
        progress.set()
        resume.set()
        await stop_loop(loop, worker, timeout=5)


@pytest.mark.asyncio
async def test_non_webui_subagent_uses_subagent_namespace_and_suppresses_channel_outbound(
    tmp_path: Path,
) -> None:
    bus = MessageBus()
    parent_wakeup = asyncio.Event()

    def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = next(
            (m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"),
            "",
        )
        text = last_user if isinstance(last_user, str) else ""
        if "[Subagent" in text:
            parent_wakeup.set()
            return LLMResponse(content="Parent notified.")
        if "Background telegram work" in text:
            return LLMResponse(content="Done quietly.")
        return LLMResponse(content="ok")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "telegram:chat-42"
    await loop.sessions.state.get_header(parent_key)

    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("Background telegram work", parent_key=parent_key)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        assert tasks[0]["session_key"].startswith("subagent:")
        await asyncio.wait_for(parent_wakeup.wait(), timeout=5.0)

        outbound_channels: list[str] = []
        while not bus.outbound.empty():
            outbound_channels.append(bus.outbound.get_nowait().channel)
        assert "subagent" not in outbound_channels
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
@pytest.mark.parametrize(("stop_reason", "state", "expected_result"), [
    ("completed", "done", "Result is 4"),
    ("max_iterations", "incomplete", "[Subagent incomplete (max_iterations)]\nResult is 4"),
])
async def test_subagent_wait_true_does_not_deadlock_under_concurrency_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    stop_reason: str,
    state: str,
    expected_result: str,
) -> None:
    monkeypatch.setenv("NANOBOT_MAX_CONCURRENT_REQUESTS", "1")
    bus = MessageBus()
    spawned = False

    def handle(call: dict[str, Any]) -> LLMResponse:
        nonlocal spawned
        last_user = next(
            (m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"),
            "",
        )
        text = last_user if isinstance(last_user, str) else ""
        if "Run child synchronously" in text and not spawned:
            spawned = True
            return LLMResponse(
                content=None,
                tool_calls=[
                    ToolCallRequest(
                        id="call_sub_1",
                        name="subagent",
                        arguments={
                            "action": "create",
                            "task": "Compute 2+2",
                            "model_preset": "fast",
                            "wait": True,
                        },
                    )
                ],
            )
        if call["model"] == "fast-model":
            if stop_reason == "max_iterations" and call["tools"] is not None:
                return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                    id=f"list_{len(provider.calls)}", name="list_dir", arguments={"path": "."},
                )])
            return LLMResponse(content="Result is 4")
        return LLMResponse(content="Parent finished with child result.")

    provider = _ScriptedProvider(handle)
    loop = make_agent_loop(
        workspace=tmp_path,
        bus=bus,
        provider=provider,
        max_tool_iterations=2,
        model_presets={"fast": ModelPresetConfig(model="fast-model", temperature=0.15)},
    )
    worker = asyncio.create_task(loop.run())
    try:
        await bus.publish_inbound(
            InboundMessage(
                channel="websocket",
                sender_id="user",
                chat_id="parent-wait",
                content="Run child synchronously",
                metadata={"webui": True},
            )
        )
        for _ in range(600):
            header = await loop.sessions.state.read_replay("websocket:parent-wait")
            if header is not None and any(
                m.get("role") == "assistant" and "Parent finished" in str(m.get("content", ""))
                for m in header.messages
            ):
                break
            await asyncio.sleep(0.005)
        else:
            pytest.fail("Parent turn with wait=True deadlocked or timed out")

        child_call = next(
            c for c in provider.calls
            if any("Compute 2+2" in str(m.get("content", "")) for m in c["messages"])
        )
        assert "@task-" not in str(child_call["messages"])
        assert child_call["model"] == "fast-model"
        assert child_call["temperature"] == pytest.approx(0.15)
        child_tool_names = {t["function"]["name"] for t in (child_call["tools"] or [])}
        assert "subagent" in child_tool_names
        child_tasks = await loop.subagents.alist_for_parent("websocket:parent-wait")
        assert child_tasks[0]["model_preset"] == "fast"
        assert child_tasks[0]["state"] == state
        assert child_tasks[0]["stop_reason"] == stop_reason
        assert child_tasks[0]["result"] == "Result is 4"
        tool_result = next(
            m["content"] for m in provider.calls[-1]["messages"]
            if m["role"] == "tool" and m["tool_call_id"] == "call_sub_1"
        )
        assert tool_result == expected_result
        child_header = await loop.sessions.state.read_header(child_tasks[0]["session_key"])
        assert child_header is not None
        assert SessionModelPreset.from_metadata(child_header.metadata).base_preset == "fast"

        with pytest.raises(SubagentControlError, match="not found.*fast"):
            await loop.subagents.create("Bad preset", parent_key="websocket:parent-wait", model_preset="nonexistent")
    finally:
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_promoted_child_survives_parent_stop_delete_and_skips_wakeup(tmp_path: Path) -> None:
    bus = MessageBus()
    child_started = asyncio.Event()
    allow_child_finish = asyncio.Event()
    wakeup_received = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = next(
            (m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"),
            "",
        )
        text = last_user if isinstance(last_user, str) else ""
        if "Long work" in text:
            child_started.set()
            await allow_child_finish.wait()
            return LLMResponse(content="Promoted child finished.")
        if "[Subagent 'Long work'" in text:
            wakeup_received.set()
            return LLMResponse(content="Unexpected wakeup")
        return LLMResponse(content="ok")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:parent-promo"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("Long work", parent_key=parent_key)
        await asyncio.wait_for(child_started.wait(), timeout=5.0)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        task_id = tasks[0]["task_id"]
        child_key = tasks[0]["session_key"]

        private_child = await loop.sessions.state.read_header(child_key)
        assert private_child is not None
        assert loop._session_tools(None, private_child).has("subagent")
        subagent_tool = loop.tools.get("subagent")
        assert subagent_tool is not None
        with request_context(
            RequestContext(channel="websocket", chat_id=task_id, session_key=child_key),
        ):
            nested_denied = await subagent_tool.execute(action="create", task="Nested child")
        assert nested_denied == "Error: you cannot create subagents"

        promoted_key, record = await loop.subagents.promote(task_id, parent_key)
        assert promoted_key == child_key
        assert record["promoted"] is True
        with pytest.raises(SubagentControlError, match="unavailable"):
            await loop.subagents.send_message(task_id, parent_key, "Late follow-up")
        with pytest.raises(SubagentControlError, match="unavailable"):
            await loop.subagents.send_message(task_id, child_key, "Late report")

        public_child = await loop.sessions.state.read_header(child_key)
        assert public_child is not None
        assert SESSION_TYPE_KEY not in public_child.metadata
        assert public_child.metadata[PARENT_SESSION_KEY] == parent_key
        assert loop._session_tools(None, public_child).has("subagent")
        with request_context(
            RequestContext(
                channel="websocket",
                chat_id=task_id,
                session_key=child_key,
                can_receive_background_results=True,
            ),
        ):
            nested_allowed = await subagent_tool.execute(action="create", task="Grandchild task")
        assert "Subagent started" in nested_allowed

        with pytest.raises(SubagentControlError, match="foreground chat"):
            await loop.subagents.cancel(task_id, parent_key)

        stopped = await loop._cancel_active_tasks(parent_key)
        assert stopped == 0

        allow_child_finish.set()
        for _ in range(400):
            tasks = await loop.subagents.alist_for_parent(parent_key)
            if tasks[0]["state"] == "done":
                break
            await asyncio.sleep(0.005)
        assert tasks[0]["state"] == "done"

        await asyncio.sleep(0.03)
        assert not wakeup_received.is_set()

        unpromoted_key = "websocket:unpromoted-child"
        await loop.sessions.state.create_child(
            parent_key,
            unpromoted_key,
            metadata={
                SESSION_TYPE_KEY: SUBAGENT.name,
                SUBAGENT_METADATA_KEY: {"task_id": "unpromoted-child", "state": "done"},
            },
            content=None,
            policy=SessionPolicy(),
        )
        assert await loop.sessions.state.delete(parent_key) is True
        assert await loop.sessions.state.read_header(unpromoted_key) is None
        assert await loop.sessions.state.read_header(child_key) is not None
    finally:
        allow_child_finish.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_wait_true_promoted_child_survives_parent_cancel(tmp_path: Path) -> None:
    bus = MessageBus()
    child_started = asyncio.Event()
    allow_child_finish = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = next(
            (m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"),
            "",
        )
        text = last_user if isinstance(last_user, str) else ""
        if "Wait promoted work" in text:
            child_started.set()
            await allow_child_finish.wait()
            return LLMResponse(content="Still alive after parent stop!")
        return LLMResponse(content="ok")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:parent-wait-promo"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        wait_task = asyncio.create_task(
            loop.subagents.create(
                "Wait promoted work",
                parent_key=parent_key,
                wait=True,
            )
        )
        await asyncio.wait_for(child_started.wait(), timeout=5.0)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        task_id = tasks[0]["task_id"]
        await loop.subagents.promote(task_id, parent_key)

        wait_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await wait_task

        allow_child_finish.set()
        for _ in range(400):
            tasks = await loop.subagents.alist_for_parent(parent_key)
            if tasks[0]["state"] == "done":
                break
            await asyncio.sleep(0.005)
        assert tasks[0]["state"] == "done"
    finally:
        allow_child_finish.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_recover_interrupted_marks_active_subagents_including_promoted(tmp_path: Path) -> None:
    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(lambda _: LLMResponse(content="ok")))
    parent_key = "websocket:parent-recover"
    await loop.sessions.state.get_header(parent_key)
    try:
        await loop.sessions.state.create_child(
            parent_key,
            "websocket:running-child",
            metadata={
                SESSION_TYPE_KEY: SUBAGENT.name,
                SUBAGENT_METADATA_KEY: {
                    "task_id": "running-child",
                    "state": "running",
                    "created_at": 1.0,
                },
            },
            content=None,
            policy=SessionPolicy(),
        )
        await loop.sessions.state.create_child(
            parent_key,
            "websocket:promoted-running-child",
            metadata={
                SUBAGENT_METADATA_KEY: {
                    "task_id": "promoted-running-child",
                    "state": "running",
                    "created_at": 1.5,
                },
            },
            content=None,
            policy=SessionPolicy(),
        )
        await loop.sessions.state.create_child(
            parent_key,
            "websocket:done-child",
            metadata={
                SESSION_TYPE_KEY: SUBAGENT.name,
                SUBAGENT_METADATA_KEY: {
                    "task_id": "done-child",
                    "state": "done",
                    "created_at": 2.0,
                },
            },
            content=None,
            policy=SessionPolicy(),
        )
        await loop.subagents.recover_interrupted()
        tasks = {t["task_id"]: t for t in await loop.subagents.alist_for_parent(parent_key)}
        assert tasks["running-child"]["state"] == "interrupted"
        assert tasks["running-child"]["stop_reason"] == "interrupted"
        assert tasks["promoted-running-child"]["state"] == "interrupted"
        assert tasks["promoted-running-child"]["stop_reason"] == "interrupted"
        assert tasks["promoted-running-child"]["promoted"] is True
        assert tasks["done-child"]["state"] == "done"
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_subagent_cancel_stops_active_background_child(tmp_path: Path) -> None:
    bus = MessageBus()
    child_started = asyncio.Event()
    block = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        child_started.set()
        await block.wait()
        return LLMResponse(content="never")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:parent-cancel"
    await loop.sessions.state.get_header(parent_key)
    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("Slow task", parent_key=parent_key)
        await asyncio.wait_for(child_started.wait(), timeout=5.0)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        task_id = tasks[0]["task_id"]

        cancelled = await loop.subagents.cancel(task_id, parent_key)
        assert cancelled["state"] == "cancelled"
        assert cancelled["promoted"] is False
        with pytest.raises(SubagentControlError, match="unavailable"):
            await loop.subagents.send_message(task_id, parent_key, "Late follow-up")
    finally:
        block.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_subagent_cancel_during_enqueue_prevents_zombie_execution(tmp_path: Path) -> None:
    bus = MessageBus()
    enqueue_entered = asyncio.Event()
    release_enqueue = asyncio.Event()
    provider_called = asyncio.Event()

    def handle(_call: dict[str, Any]) -> LLMResponse:
        provider_called.set()
        return LLMResponse(content="should not complete")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    orig_enqueue = loop.subagents._enqueue_turn
    orig_cancel = loop.subagents._cancel_session
    cancelled_keys: list[str] = []

    async def slow_enqueue(msg: InboundMessage) -> None:
        enqueue_entered.set()
        await release_enqueue.wait()
        await orig_enqueue(msg)

    async def tracked_cancel(key: str) -> int:
        cancelled_keys.append(key)
        return await orig_cancel(key)

    loop.subagents._enqueue_turn = slow_enqueue
    loop.subagents._cancel_session = tracked_cancel

    parent_key = "websocket:parent-race"
    await loop.sessions.state.get_header(parent_key)
    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("Racy task", parent_key=parent_key)
        await asyncio.wait_for(enqueue_entered.wait(), timeout=5.0)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        task_id = tasks[0]["task_id"]
        child_key = tasks[0]["session_key"]

        cancelled = await loop.subagents.cancel(task_id, parent_key)
        release_enqueue.set()
        await asyncio.sleep(0.03)

        assert cancelled["state"] == "cancelled"
        assert child_key in cancelled_keys
        assert not provider_called.is_set()
        refreshed = await loop.subagents.alist_for_parent(parent_key)
        assert refreshed[0]["state"] == "cancelled"
    finally:
        release_enqueue.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_subagent_completion_cleans_background_exec_processes_only(tmp_path: Path) -> None:
    bus = MessageBus()
    promoted_started = asyncio.Event()
    allow_promoted_finish = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = next(
            (m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"),
            "",
        )
        text = last_user if isinstance(last_user, str) else ""
        if "Promoted job" in text:
            promoted_started.set()
            await allow_promoted_finish.wait()
            return LLMResponse(content="Promoted done.")
        return LLMResponse(content="Background done.")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    cleaned_keys: list[str] = []
    orig_cleanup = loop.subagents._cleanup_session_processes
    assert orig_cleanup is not None

    async def tracked_cleanup(key: str) -> int:
        cleaned_keys.append(key)
        return await orig_cleanup(key)

    loop.subagents._cleanup_session_processes = tracked_cleanup
    parent_key = "websocket:parent-exec-clean"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("Background job", parent_key=parent_key)
        for _ in range(400):
            tasks = await loop.subagents.alist_for_parent(parent_key)
            if tasks and tasks[0]["state"] == "done":
                break
            await asyncio.sleep(0.005)
        bg_key = tasks[0]["session_key"]
        assert tasks[0]["state"] == "done"
        assert bg_key in cleaned_keys

        await loop.subagents.create("Promoted job", parent_key=parent_key)
        await asyncio.wait_for(promoted_started.wait(), timeout=5.0)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        fg_task = next(t for t in tasks if t["task_description"] == "Promoted job")
        fg_key = fg_task["session_key"]
        await loop.subagents.promote(fg_task["task_id"], parent_key)
        allow_promoted_finish.set()
        for _ in range(400):
            tasks = await loop.subagents.alist_for_parent(parent_key)
            fg_task = next(t for t in tasks if t["task_description"] == "Promoted job")
            if fg_task["state"] == "done":
                break
            await asyncio.sleep(0.005)
        assert fg_task["state"] == "done"
        assert fg_key not in cleaned_keys
    finally:
        allow_promoted_finish.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_fork_session_strips_subagent_task_metadata(tmp_path: Path) -> None:
    bus = MessageBus()
    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(lambda _: LLMResponse(content="ok")))
    parent_key = "websocket:parent-fork"
    child_key = "websocket:child-fork"
    await loop.sessions.state.get_header(parent_key)
    try:
        await loop.sessions.state.create_child(
            parent_key,
            child_key,
            metadata={
                "webui": True,
                SUBAGENT_METADATA_KEY: {
                    "task_id": "child-fork",
                    "state": "done",
                    "created_at": 1.0,
                },
            },
            content=None,
            policy=SessionPolicy(),
        )
        child = await loop.sessions.state.get(child_key)
        child.add_message("user", "First prompt")
        child.add_message("assistant", "First reply")
        child.add_message("user", "Second prompt")
        await loop.sessions.state.finish_turn(child)

        forked = await loop.sessions.state.fork(child_key, "websocket:forked-copy", 1, title="Forked")
        assert forked is not None
        assert SUBAGENT_METADATA_KEY not in forked.metadata
        assert PARENT_SESSION_KEY not in forked.metadata
        assert SESSION_TYPE_KEY not in forked.metadata
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_promoted_running_subagent_releases_slot_for_nested_wait_true(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("NANOBOT_MAX_CONCURRENT_REQUESTS", "0")
    bus = MessageBus()
    child_started = asyncio.Event()
    allow_nested = asyncio.Event()
    parent_done = asyncio.Event()
    root_spawned = False
    child_spawned = False
    inner_ran = False

    async def handle(call: dict[str, Any]) -> LLMResponse:
        nonlocal root_spawned, child_spawned, inner_ran
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "ROOT_TASK" in last_user:
            if not root_spawned:
                root_spawned = True
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(
                        id="call_c0", name="subagent", arguments={"action": "create", "task": "CHILD_0", "wait": True},
                    )],
                )
            parent_done.set()
            return LLMResponse(content="PARENT_DONE")
        if "INNER_0" in last_user:
            inner_ran = True
            return LLMResponse(content="INNER_DONE")
        if "CHILD_0" in last_user:
            child_started.set()
            await allow_nested.wait()
            if not child_spawned:
                child_spawned = True
                return LLMResponse(
                    content=None,
                    tool_calls=[ToolCallRequest(
                        id="call_i0", name="subagent", arguments={"action": "create", "task": "INNER_0", "wait": True},
                    )],
                )
            return LLMResponse(content="CHILD_DONE")
        return LLMResponse(content="ok")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.subagents.max_concurrent_subagents = 1
    loop.subagents._run_slots = asyncio.Semaphore(1)
    parent_key = "websocket:parent-nested-slot"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        await bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="parent-nested-slot",
            content="ROOT_TASK", metadata={"webui": True},
        ))
        await asyncio.wait_for(child_started.wait(), timeout=5.0)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        await loop.subagents.promote(tasks[0]["task_id"], parent_key)
        allow_nested.set()
        await asyncio.wait_for(parent_done.wait(), timeout=5.0)
        assert inner_ran is True
    finally:
        allow_nested.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_promoted_queued_subagent_bypasses_parent_global_concurrency_gate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("NANOBOT_MAX_CONCURRENT_REQUESTS", "1")
    bus = MessageBus()
    kid1_started = asyncio.Event()
    allow_finish = asyncio.Event()
    parent_done = asyncio.Event()
    root_spawned = False
    kids_seen: list[str] = []

    async def handle(call: dict[str, Any]) -> LLMResponse:
        nonlocal root_spawned
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "ROOT_GATE" in last_user:
            if not root_spawned:
                root_spawned = True
                return LLMResponse(
                    content=None,
                    tool_calls=[
                        ToolCallRequest(id="call_k1", name="subagent", arguments={"action": "create", "task": "KID_1", "wait": True}),
                        ToolCallRequest(id="call_k2", name="subagent", arguments={"action": "create", "task": "KID_2", "wait": True}),
                    ],
                )
            parent_done.set()
            return LLMResponse(content="PARENT_DONE")
        kids_seen.append(last_user)
        kid1_started.set()
        await allow_finish.wait()
        return LLMResponse(content="KID_DONE")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.subagents.max_concurrent_subagents = 1
    loop.subagents._run_slots = asyncio.Semaphore(1)
    parent_key = "websocket:parent-gate-promo"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        await bus.publish_inbound(InboundMessage(
            channel="websocket", sender_id="user", chat_id="parent-gate-promo",
            content="ROOT_GATE", metadata={"webui": True},
        ))
        await asyncio.wait_for(kid1_started.wait(), timeout=5.0)
        for _ in range(200):
            tasks = await loop.subagents.alist_for_parent(parent_key)
            if len(tasks) == 2:
                break
            await asyncio.sleep(0.005)
        queued = next(t for t in tasks if t["state"] == "queued")
        await loop.subagents.promote(queued["task_id"], parent_key)
        allow_finish.set()
        await asyncio.wait_for(parent_done.wait(), timeout=5.0)
        assert len(kids_seen) == 2
    finally:
        allow_finish.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_promote_queued_subagent_dispatches_original_task_before_followup(tmp_path: Path) -> None:
    bus = MessageBus()
    c0_started = asyncio.Event()
    release_c0 = asyncio.Event()
    c1_calls: list[list[str]] = []

    async def handle(call: dict[str, Any]) -> LLMResponse:
        users = [str(m.get("content", "")) for m in call["messages"] if m.get("role") == "user"]
        last_user = users[-1] if users else ""
        if "CHILD_0" in last_user:
            c0_started.set()
            await release_c0.wait()
            return LLMResponse(content="C0_DONE")
        if any("CHILD_1" in u or "FOLLOWUP_1" in u for u in users):
            c1_calls.append(users)
            if "FOLLOWUP_1" in last_user:
                return LLMResponse(content="FOLLOWUP_ACK")
            return LLMResponse(content="C1_DONE")
        return LLMResponse(content="ok")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.subagents.max_concurrent_subagents = 1
    loop.subagents._run_slots = asyncio.Semaphore(1)
    parent_key = "websocket:parent-queued-order"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("CHILD_0", parent_key=parent_key)
        await asyncio.wait_for(c0_started.wait(), timeout=5.0)
        await loop.subagents.create("CHILD_1", parent_key=parent_key)
        tasks = await loop.subagents.alist_for_parent(parent_key)
        c1 = next(t for t in tasks if t["task_description"] == "CHILD_1")
        assert c1["state"] == "queued"

        promoted_key, promoted_record = await loop.subagents.promote(c1["task_id"], parent_key)
        assert promoted_record["promoted"] is True
        assert promoted_record["state"] == "running"

        await bus.publish_inbound(InboundMessage(
            channel="websocket",
            sender_id="user",
            chat_id=promoted_key.split(":", 1)[1],
            content="FOLLOWUP_1",
            metadata={"webui": True},
        ))
        for _ in range(600):
            replay = await loop.sessions.state.read_replay(promoted_key)
            if replay is not None and any("FOLLOWUP_ACK" in str(m.get("content", "")) for m in replay.messages):
                break
            await asyncio.sleep(0.005)

        assert c1_calls, "promoted child must run immediately even while CHILD_0 holds the single slot"
        assert "CHILD_1" in c1_calls[0][0]
        replay = await loop.sessions.state.read_replay(promoted_key)
        assert replay is not None
        user_texts = [str(m.get("content", "")) for m in replay.messages if m.get("role") == "user"]
        c1_idx = next(i for i, u in enumerate(user_texts) if "CHILD_1" in u)
        fu_idx = next(i for i, u in enumerate(user_texts) if "FOLLOWUP_1" in u)
        assert c1_idx < fu_idx
    finally:
        release_c0.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_promote_during_settle_cleanup_suppresses_parent_wakeup(tmp_path: Path) -> None:
    bus = MessageBus()
    cleanup_entered = asyncio.Event()
    allow_cleanup = asyncio.Event()
    wakes: list[str] = []

    async def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[Subagent" in last_user:
            wakes.append(last_user)
        return LLMResponse(content="done")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    orig_cleanup = loop.subagents._cleanup_session_processes
    assert orig_cleanup is not None

    async def slow_cleanup(key: str) -> int:
        cleanup_entered.set()
        await allow_cleanup.wait()
        return await orig_cleanup(key)

    loop.subagents._cleanup_session_processes = slow_cleanup
    parent_key = "websocket:parent-settle-race"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("Background cleanup race", parent_key=parent_key)
        await asyncio.wait_for(cleanup_entered.wait(), timeout=5.0)
        entry = next(iter(loop.subagents._active.values()))
        _, record = await loop.subagents.promote(entry.task_id, parent_key)
        assert record["promoted"] is True
        allow_cleanup.set()
        assert entry.runner_task is not None
        await asyncio.wait_for(entry.runner_task, timeout=5.0)
        await asyncio.sleep(0.03)
        assert wakes == []
    finally:
        allow_cleanup.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_subagent_create_admission_respects_max_active_under_concurrent_burst(tmp_path: Path) -> None:
    bus = MessageBus()
    block = asyncio.Event()

    async def handle(_call: dict[str, Any]) -> LLMResponse:
        await block.wait()
        return LLMResponse(content="done")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.subagents.MAX_ACTIVE = 3
    parent_key = "websocket:parent-burst-cap"
    await loop.sessions.state.get_header(parent_key)
    worker = asyncio.create_task(loop.run())
    try:
        await loop.subagents.create("t0", parent_key=parent_key)
        await loop.subagents.create("t1", parent_key=parent_key)
        results = await asyncio.gather(
            *(loop.subagents.create(f"burst-{i}", parent_key=parent_key) for i in range(4)),
            return_exceptions=True,
        )
        admitted = [r for r in results if isinstance(r, str)]
        rejected = [r for r in results if isinstance(r, SubagentControlError)]
        assert len(admitted) == 1
        assert len(rejected) == 3
        assert len(loop.subagents._active) == 3
    finally:
        block.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_cancel_by_parent_handles_more_subagents_than_session_queue_capacity(
    tmp_path: Path,
) -> None:
    bus = MessageBus()
    started = 0
    all_slots_busy = asyncio.Event()
    release = asyncio.Event()

    async def handle(_call: dict[str, Any]) -> LLMResponse:
        nonlocal started
        started += 1
        if started >= 4:
            all_slots_busy.set()
        await release.wait()
        return LLMResponse(content="done")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    loop.subagents.max_concurrent_subagents = 4
    loop.subagents._run_slots = asyncio.Semaphore(4)
    parent_key = "websocket:parent-72-stop"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})

    worker = asyncio.create_task(loop.run())
    try:
        total = 72
        for i in range(total):
            await loop.subagents.create(f"Task {i}", parent_key=parent_key)
        await asyncio.wait_for(all_slots_busy.wait(), timeout=5.0)
        started_before_cancel = started

        cancelled = await loop._cancel_active_tasks(parent_key)
        assert cancelled == total

        records = await loop.subagents.alist_for_parent(parent_key)
        assert len(records) == total
        states = {r["state"] for r in records}
        assert states == {"cancelled"}, f"Expected all cancelled, got {[r['state'] for r in records]}"
        assert len(loop.subagents._active) == 0
        assert started == started_before_cancel
    finally:
        release.set()
        await stop_loop(loop, worker, timeout=10.0)


@pytest.mark.asyncio
async def test_concurrent_subagent_start_burst_does_not_overflow_session_queue(tmp_path: Path) -> None:
    bus = MessageBus()
    release = asyncio.Event()

    async def handle(_call: dict[str, Any]) -> LLMResponse:
        await release.wait()
        return LLMResponse(content="done")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:parent-80-start"
    await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        results = await asyncio.gather(
            *(loop.subagents.create(f"Burst task {i}", parent_key=parent_key) for i in range(80)),
            return_exceptions=True,
        )
        errors = [item for item in results if isinstance(item, BaseException)]
        assert errors == []
        assert len(loop.subagents._active) == 80
    finally:
        release.set()
        await stop_loop(loop, worker, timeout=15.0)


@pytest.mark.asyncio
async def test_parallel_background_subagent_cohort_coalesces_into_single_parent_wakeup(tmp_path: Path) -> None:
    bus = MessageBus()
    started = {name: asyncio.Event() for name in ("A", "B", "C")}
    release = {name: asyncio.Event() for name in ("A", "B", "C")}
    parent_wakeups: list[str] = []
    parent_synthesized = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "background subagents completed" in last_user or "[Subagent '" in last_user:
            parent_wakeups.append(last_user)
            parent_synthesized.set()
            return LLMResponse(content="Combined synthesis ready.")
        for name in ("A", "B", "C"):
            if f"Analyze {name}" in last_user:
                started[name].set()
                await release[name].wait()
                return LLMResponse(content=f"Result-{name}")
        return LLMResponse(content="ok")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:parent-cohort"
    parent = await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        subagent_tool = loop.tools.get("subagent")
        assert subagent_tool is not None
        with request_context(RequestContext(
            channel="websocket",
            chat_id="parent-cohort",
            session_key=parent_key,
            session_generation=parent.generation,
            turn_id="turn-cohort-1",
            message_id="msg-cohort-1",
            can_receive_background_results=True,
        )):
            started_msg = await subagent_tool.execute(
                action="create",
                tasks=[
                    {"task": "Analyze A", "title": "Audit A"},
                    {"task": "Analyze B", "title": "Audit B"},
                    {"task": "Analyze C", "title": "Audit C"},
                ],
                wait=False,
            )
        assert "Started 3 subagents:" in started_msg
        assert "Audit A" in started_msg and "Audit B" in started_msg and "Audit C" in started_msg

        await asyncio.wait_for(asyncio.gather(*(ev.wait() for ev in started.values())), timeout=5.0)
        # Release in staggered order; parent must NOT wake up until the last sibling finishes.
        release["B"].set()
        for _ in range(40):
            records = await loop.subagents.alist_for_parent(parent_key)
            if any(r["title"] == "Audit B" and r["state"] == "done" for r in records):
                break
            await asyncio.sleep(0.02)
        await asyncio.sleep(0.05)
        assert parent_wakeups == []

        release["A"].set()
        for _ in range(40):
            records = await loop.subagents.alist_for_parent(parent_key)
            if any(r["title"] == "Audit A" and r["state"] == "done" for r in records):
                break
            await asyncio.sleep(0.02)
        await asyncio.sleep(0.05)
        assert parent_wakeups == []

        release["C"].set()
        await asyncio.wait_for(parent_synthesized.wait(), timeout=5.0)
        await asyncio.sleep(0.1)
        assert len(parent_wakeups) == 1
        batch_prompt = parent_wakeups[0]
        assert "3 background subagents completed" in batch_prompt
        assert batch_prompt.index("Result-A") < batch_prompt.index("Result-B") < batch_prompt.index("Result-C")
        records = await loop.subagents.alist_for_parent(parent_key)
        for rec in records:
            assert rec["session_key"] in batch_prompt
    finally:
        for ev in release.values():
            ev.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_cohort_flushes_on_last_sibling_promote_cancel_and_drops_on_parent_cancel(tmp_path: Path) -> None:
    bus = MessageBus()
    started = {name: asyncio.Event() for name in ("p1", "p2", "c1", "c2", "s1", "s2")}
    release = {name: asyncio.Event() for name in ("p1", "p2", "c1", "c2", "s1", "s2")}
    wakeups: list[str] = []
    wakeup_event = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "[Subagent '" in last_user or "background subagents completed" in last_user:
            wakeups.append(last_user)
            wakeup_event.set()
            return LLMResponse(content="Noted.")
        for name in started:
            if f"WORK-{name}" in last_user:
                started[name].set()
                await release[name].wait()
                return LLMResponse(content=f"DONE-{name}")
        return LLMResponse(content="ok")

    loop = make_agent_loop(workspace=tmp_path, bus=bus, provider=_ScriptedProvider(handle))
    parent_key = "websocket:parent-edge"
    parent = await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        # 1. Promoting the last running sibling flushes the already-settled sibling immediately.
        await asyncio.gather(
            loop.subagents.create("WORK-p1", parent_key=parent_key, origin_turn_id="turn-promo", parent_generation=parent.generation),
            loop.subagents.create("WORK-p2", parent_key=parent_key, origin_turn_id="turn-promo", parent_generation=parent.generation),
        )
        await asyncio.wait_for(asyncio.gather(started["p1"].wait(), started["p2"].wait()), timeout=5.0)
        release["p1"].set()
        for _ in range(40):
            records = await loop.subagents.alist_for_parent(parent_key)
            if any(r["task_description"] == "WORK-p1" and r["state"] == "done" for r in records):
                break
            await asyncio.sleep(0.02)
        assert wakeups == []
        p2_rec = next(r for r in await loop.subagents.alist_for_parent(parent_key) if r["task_description"] == "WORK-p2")
        await loop.subagents.promote(p2_rec["task_id"], parent_key)
        await asyncio.wait_for(wakeup_event.wait(), timeout=5.0)
        assert len(wakeups) == 1 and "DONE-p1" in wakeups[0]
        release["p2"].set()

        # 2. Cancelling the last running sibling flushes the already-settled sibling immediately.
        wakeup_event.clear()
        await asyncio.gather(
            loop.subagents.create("WORK-c1", parent_key=parent_key, origin_turn_id="turn-cancel", parent_generation=parent.generation),
            loop.subagents.create("WORK-c2", parent_key=parent_key, origin_turn_id="turn-cancel", parent_generation=parent.generation),
        )
        await asyncio.wait_for(asyncio.gather(started["c1"].wait(), started["c2"].wait()), timeout=5.0)
        release["c1"].set()
        for _ in range(40):
            records = await loop.subagents.alist_for_parent(parent_key)
            if any(r["task_description"] == "WORK-c1" and r["state"] == "done" for r in records):
                break
            await asyncio.sleep(0.02)
        assert len(wakeups) == 1
        c2_rec = next(r for r in await loop.subagents.alist_for_parent(parent_key) if r["task_description"] == "WORK-c2")
        await loop.subagents.cancel(c2_rec["task_id"], parent_key)
        await asyncio.wait_for(wakeup_event.wait(), timeout=5.0)
        assert len(wakeups) == 2 and "DONE-c1" in wakeups[1]

        # 3. cancel_by_parent drops buffered cohort notices without waking the stopped parent.
        wakeup_event.clear()
        await asyncio.gather(
            loop.subagents.create("WORK-s1", parent_key=parent_key, origin_turn_id="turn-stop", parent_generation=parent.generation),
            loop.subagents.create("WORK-s2", parent_key=parent_key, origin_turn_id="turn-stop", parent_generation=parent.generation),
        )
        await asyncio.wait_for(asyncio.gather(started["s1"].wait(), started["s2"].wait()), timeout=5.0)
        release["s1"].set()
        for _ in range(40):
            records = await loop.subagents.alist_for_parent(parent_key)
            if any(r["task_description"] == "WORK-s1" and r["state"] == "done" for r in records):
                break
            await asyncio.sleep(0.02)
        await loop.subagents.cancel_by_parent(parent_key)
        await asyncio.sleep(0.1)
        assert len(wakeups) == 2
        assert not loop.subagents._cohort_notices
    finally:
        for ev in release.values():
            ev.set()
        await stop_loop(loop, worker, timeout=5.0)


@pytest.mark.asyncio
async def test_subagent_tool_batch_wait_true_returns_session_keys_and_prevalidates(tmp_path: Path) -> None:
    bus = MessageBus()
    active_now = 0
    max_concurrent = 0
    both_running = asyncio.Event()

    async def handle(call: dict[str, Any]) -> LLMResponse:
        nonlocal active_now, max_concurrent
        last_user = str(next((m["content"] for m in reversed(call["messages"]) if m.get("role") == "user"), ""))
        if "BATCH-" in last_user:
            active_now += 1
            max_concurrent = max(max_concurrent, active_now)
            if active_now >= 2:
                both_running.set()
            try:
                await asyncio.wait_for(both_running.wait(), timeout=5.0)
            finally:
                active_now -= 1
            return LLMResponse(content=f"Output for {last_user}")
        return LLMResponse(content="ok")

    loop = make_agent_loop(
        workspace=tmp_path,
        bus=bus,
        provider=_ScriptedProvider(handle),
        model_presets={"fast": ModelPresetConfig(model="fast-model")},
    )
    parent_key = "websocket:parent-batch-wait"
    parent = await loop.sessions.state.get_header(parent_key)
    await loop.sessions.state.update_metadata(parent_key, {"webui": True})
    worker = asyncio.create_task(loop.run())
    try:
        subagent_tool = loop.tools.get("subagent")
        assert subagent_tool is not None
        ctx = RequestContext(
            channel="websocket",
            chat_id="parent-batch-wait",
            session_key=parent_key,
            session_generation=parent.generation,
            turn_id="turn-batch-wait",
            can_receive_background_results=True,
        )
        # Pre-validation rejects bad model_preset without leaking any child session.
        with request_context(ctx):
            bad_res = await subagent_tool.execute(
                action="create",
                tasks=[
                    {"task": "BATCH-1", "title": "First", "model_preset": "fast"},
                    {"task": "BATCH-2", "title": "Second", "model_preset": "missing-preset"},
                ],
                wait=True,
            )
            both_err = await subagent_tool.execute(
                action="create",
                task="One",
                tasks=[{"task": "Two"}],
            )
        assert getattr(bad_res, "is_error", False)
        assert "not found" in bad_res
        assert getattr(both_err, "is_error", False)
        assert "not both" in both_err
        assert await loop.subagents.alist_for_parent(parent_key) == []

        with request_context(ctx):
            out = await subagent_tool.execute(
                action="create",
                tasks=[
                    {"task": "BATCH-1", "title": "First", "model_preset": "fast"},
                    {"task": "BATCH-2", "title": "Second"},
                ],
                wait=True,
            )
        assert max_concurrent == 2
        assert "## 1. First [done]" in out
        assert "## 2. Second [done]" in out
        assert "Output for BATCH-1" in out
        assert "Output for BATCH-2" in out
        records = await loop.subagents.alist_for_parent(parent_key)
        assert len(records) == 2
        for rec in records:
            assert f"session_key: {rec['session_key']}" in out
    finally:
        both_running.set()
        await stop_loop(loop, worker, timeout=5.0)
