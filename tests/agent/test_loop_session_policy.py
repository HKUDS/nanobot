import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest
from loguru import logger

from agent.session_helpers import make_agent_loop, peek_session, run_session, set_session_policy
from nanobot.agent.context import TranscriptInput
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.context import current_request_context
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.bus.events import (
    INBOUND_META_RUNTIME_CONTROL,
    RUNTIME_CONTROL_SESSION_DISCARD,
    InboundMessage,
)
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import ToolsConfig
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.runtime_context import RuntimeContextBlock
from nanobot.session.manager import SessionPolicy
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.webui.temporary_chats import WebUITemporaryChats
from nanobot.webui.workspaces import WebUIWorkspaceController


def _message(key: str, content: str) -> InboundMessage:
    return InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id=key.removeprefix("websocket:"),
        content=content,
        session_key_override=key,
        require_existing_session=True,
    )


def _loop(tmp_path, responses: list[str], **kwargs) -> AgentLoop:
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.chat_stream_with_retry = AsyncMock(
        side_effect=[LLMResponse(content=response, usage=None) for response in responses]
    )
    return make_agent_loop(
        bus=MessageBus(),
        provider=provider,
        workspace=tmp_path,
        model="test-model",
        cron_service=MagicMock(),
        **kwargs,
    )


@pytest.mark.asyncio
async def test_delegation_preserves_request_tool_restrictions(tmp_path) -> None:
    loop = _loop(tmp_path, [])
    key = "cli:delegation-policy"
    provider = loop.runtime_resolver.runtime.provider
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="delegate", name="subagent",
            arguments={"action": "create", "task": "Write child.txt", "wait": True},
        )]),
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="write", name="write_file", arguments={"path": "child.txt", "content": "test"},
        )]),
        LLMResponse(content="Child finished"),
        LLMResponse(content="Parent finished"),
        LLMResponse(content="Next turn"),
    ])
    try:
        await loop.process_direct(
            "Delegate the file write", session_key=key,
            _session_policy=SessionPolicy(disabled_tools=frozenset({"write_file"})),
        )
        assert not (tmp_path / "child.txt").exists()
        await loop.process_direct("Continue", session_key=key)
        parent, child, result, _, followup = provider.chat_stream_with_retry.await_args_list
        for request in (parent, child):
            assert "write_file" not in {tool["function"]["name"] for tool in request.kwargs["tools"]}
        assert any(
            msg.get("tool_call_id") == "write" and "Tool 'write_file' not found" in msg["content"]
            for msg in result.kwargs["messages"]
        )
        assert "write_file" in {tool["function"]["name"] for tool in followup.kwargs["tools"]}
    finally:
        await loop.aclose()


@pytest.mark.asyncio
async def test_transient_session_isolation_tools_and_file_access(tmp_path) -> None:
    case1 = tmp_path / "case_history_and_tools"
    case1.mkdir()
    loop = _loop(case1, ["first answer", "second answer", "ordinary answer"], local_trigger_store=LocalTriggerStore(case1))
    loop.context.memory.write_memory("private durable memory")
    (case1 / "SOUL.md").write_text("private agent profile", encoding="utf-8")
    (case1 / "USER.md").write_text("private user profile", encoding="utf-8")
    (case1 / "AGENTS.md").write_text("shared project guidance", encoding="utf-8")
    helper = case1 / "skills" / "helper" / "SKILL.md"
    helper.parent.mkdir(parents=True)
    helper.write_text("---\nname: helper\ndescription: Project helper\n---\nProject helper procedure", encoding="utf-8")
    memory_skill = case1 / "skills" / "memory" / "SKILL.md"
    memory_skill.parent.mkdir()
    memory_skill.write_text("---\nname: memory\ndescription: Memory skill discovery cue\n---\nMemory skill body", encoding="utf-8")
    cron_skill = case1 / "skills" / "cron" / "SKILL.md"
    cron_skill.parent.mkdir()
    cron_skill.write_text("---\nname: cron\ndescription: Project scheduler\n---\nProject cron procedure", encoding="utf-8")
    temporary_chats = WebUITemporaryChats(
        bus=loop.bus, session_manager=loop.sessions, logger=logger,
        workspaces=WebUIWorkspaceController(
            session_manager=loop.sessions, default_workspace=case1,
            default_restrict_to_workspace=True,
        ),
    )
    try:
        key = f"websocket:{await temporary_chats.create(object(), trusted_webui=True)}"
        await loop._process_message(_message(key, "first question $memory $helper $cron"))
        await loop._process_message(_message(key, "second question"))
        await loop.process_direct("ordinary question $memory $helper $cron", session_key="cli:ordinary")

        calls = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list
        private_markers = (
            "private durable memory", "private agent profile", "private user profile",
            "Memory skill discovery cue", "Memory skill body", "memory/wiki/index.md",
        )
        for call in calls[:2]:
            provider_context = str(call.kwargs["messages"])
            assert all(marker not in provider_context for marker in private_markers)
            assert "shared project guidance" in provider_context
        transient_messages = calls[0].kwargs["messages"]
        ordinary_messages = calls[2].kwargs["messages"]
        assert "Project helper procedure" in str(transient_messages)
        assert all(marker in str(ordinary_messages) for marker in private_markers)
        assert "Scheduling is unavailable" in transient_messages[0]["content"]
        assert "cron/SKILL.md" not in transient_messages[0]["content"]
        assert "Project cron procedure" not in transient_messages[-1]["content"]
        assert "cron/SKILL.md" in ordinary_messages[0]["content"]
        assert "Project cron procedure" in ordinary_messages[-1]["content"]
        tool_names = {item["function"]["name"] for item in calls[0].kwargs["tools"]}
        assert "read_session" in tool_names
        assert {"create_goal", "update_goal", "cron", "local_trigger"}.isdisjoint(tool_names)
        assert {"local_trigger"} <= {item["function"]["name"] for item in calls[2].kwargs["tools"]}
        assert "first answer" in str(calls[1].kwargs["messages"])
        session = peek_session(loop.sessions.state, key)
        assert session is not None
        assert [message["role"] for message in session.messages] == [
            "user", "assistant", "user", "assistant",
        ]
        assert loop.sessions.read_session_file(key) is None
    finally:
        temporary_chats.close()
        await loop.aclose()

    case2 = tmp_path / "case_unadvertised_cron"
    case2.mkdir()
    loop2 = _loop(case2, [])
    chats = WebUITemporaryChats(
        bus=loop2.bus, session_manager=loop2.sessions, logger=logger,
        workspaces=WebUIWorkspaceController(
            session_manager=loop2.sessions, default_workspace=case2,
            default_restrict_to_workspace=True,
        ),
    )
    loop2.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, finish_reason="tool_calls", tool_calls=[ToolCallRequest(
            id="schedule", name="cron", arguments={"action": "list"},
        )]),
        LLMResponse(content="Done without scheduling."),
    ])
    try:
        key2 = f"websocket:{await chats.create(object(), trusted_webui=True)}"
        await loop2._process_message(_message(key2, "Do a small task."))
        calls2 = loop2.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list
        assert len(calls2) == 2
        tool_result = next(message for message in calls2[1].kwargs["messages"] if message["role"] == "tool")
        assert "Tool 'cron' not found" in tool_result["content"]
    finally:
        chats.close()
        await loop2.aclose()

    case3 = tmp_path / "case_file_tools"
    case3.mkdir()
    loop3 = _loop(case3, [], tools_config=ToolsConfig(restrict_to_workspace=True))
    memory = loop3.context.memory
    memory.user_file.write_text("Profile contains Private Marker", encoding="utf-8")
    memory.wiki_dir.mkdir()
    (memory.wiki_dir / "project.md").write_text("Wiki contains Private Marker", encoding="utf-8")
    (case3 / "notes.txt").write_text("Project contains Private Marker", encoding="utf-8")
    heartbeat = case3 / "HEARTBEAT.md"
    heartbeat.write_text("Existing scheduled checks", encoding="utf-8")
    project_memory = case3 / ".agents" / "skills" / "memory" / "SKILL.md"
    shared_memory = loop3.context.skills.shared_skills / "memory" / "SKILL.md"
    for path in (project_memory, shared_memory):
        path.parent.mkdir(parents=True)
        path.write_text("---\nname: memory\ndescription: Memory procedure\n---\nPrivate Marker", encoding="utf-8")
    key3 = "websocket:private-files"
    await loop3.sessions.state.register_transient(key3, disabled_tools={"cron"})
    try:
        loop3.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content="", tool_calls=[
                ToolCallRequest(id="profile", name="read_file", arguments={"path": "USER.md"}),
                ToolCallRequest(id="skill", name="read_file", arguments={"path": "skills/memory/SKILL.md"}),
                ToolCallRequest(id="project-skill", name="read_file", arguments={"path": str(project_memory)}),
                ToolCallRequest(id="shared-skill", name="read_file", arguments={"path": str(shared_memory)}),
                ToolCallRequest(id="wiki", name="read_file", arguments={"path": "memory/wiki/project.md"}),
                ToolCallRequest(id="listing", name="list_dir", arguments={"path": ".", "recursive": True}),
                ToolCallRequest(id="read-heartbeat", name="read_file", arguments={"path": "HEARTBEAT.md"}),
                ToolCallRequest(id="edit-heartbeat", name="apply_patch", arguments={"edits": [{
                    "path": "HEARTBEAT.md", "action": "replace",
                    "old_text": "Existing scheduled checks", "new_text": "New checks",
                }]}),
                ToolCallRequest(id="seed-heartbeat", name="write_file", arguments={
                    "path": "heartbeat.md", "content": "New checks",
                }),
                ToolCallRequest(id="edit", name="apply_patch", arguments={"edits": [{
                    "path": "USER.md", "action": "replace", "old_text": "Private Marker", "new_text": "Remember this",
                }]}),
                ToolCallRequest(id="project", name="write_file", arguments={
                    "path": "result.txt", "content": "Project artifact",
                }),
            ]),
            LLMResponse(content="done"),
        ])
        await loop3._process_message(_message(key3, "Work with these files"))

        request = loop3.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"]
        results = {row["tool_call_id"]: row["content"] for row in request if row["role"] == "tool"}
        for tool_call_id in ("profile", "wiki", "skill", "project-skill", "shared-skill", "edit"):
            assert "This path is not available in this session" in results[tool_call_id]
        assert "notes.txt" in results["listing"]
        assert "USER.md" not in results["listing"]
        assert "project.md" not in results["listing"]
        assert memory.user_file.read_text(encoding="utf-8") == "Profile contains Private Marker"
        assert "Existing scheduled checks" in results["read-heartbeat"]
        assert "read-only to file tools in this session" in results["edit-heartbeat"]
        assert "read-only to file tools in this session" in results["seed-heartbeat"]
        assert heartbeat.read_text(encoding="utf-8") == "Existing scheduled checks"
        assert (case3 / "result.txt").read_text(encoding="utf-8") == "Project artifact"

        loop3.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
            LLMResponse(content="", tool_calls=[
                ToolCallRequest(id="read", name="read_file", arguments={"path": "memory/wiki/project.md"}),
                ToolCallRequest(id="read-heartbeat", name="read_file", arguments={"path": "HEARTBEAT.md"}),
            ]),
            LLMResponse(content="", tool_calls=[
                ToolCallRequest(id="edit-heartbeat", name="apply_patch", arguments={"edits": [{
                    "path": "HEARTBEAT.md", "action": "replace",
                    "old_text": "Existing scheduled checks", "new_text": "New checks",
                }]}),
            ]),
            LLMResponse(content="done"),
        ])
        await loop3.process_direct("Read project memory and update scheduled checks", session_key="cli:ordinary")
        assert heartbeat.read_text(encoding="utf-8") == "New checks"
        request = loop3.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"]
        assert any(row["role"] == "tool" and "Wiki contains Private Marker" in row["content"] for row in request)
    finally:
        await loop3.aclose()


@pytest.mark.asyncio
async def test_turn_tool_selection_and_privacy_offload(tmp_path, monkeypatch) -> None:
    for selection in ("explicit_empty", "disable_all", "default"):
        case_dir = tmp_path / f"selection_{selection}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.tools.loader.entry_points", lambda **kwargs: [])
            loop = _loop(case_dir, [], max_tool_iterations=2)
            key = "cli:tool-selection"
            write_tool = loop.tools.get("write_file")
            assert write_tool is not None
            tool_context = RuntimeContextBlock(source="write_file", content="Write tool runtime context")
            provide_context = AsyncMock(return_value=tool_context)
            mp.setattr(write_tool, "runtime_context_provider", lambda: provide_context)
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
                LLMResponse(content="", tool_calls=[
                    ToolCallRequest(
                        id="write-1", name="write_file",
                        arguments={"path": "result.txt", "content": "tool executed"},
                    ),
                ]),
                LLMResponse(content="done"),
            ])
            kwargs = {}
            if selection == "explicit_empty":
                kwargs["tools"] = ToolRegistry()
            elif selection == "disable_all":
                await loop.sessions.state.get(key)
                await set_session_policy(
                    loop.sessions.state, key, SessionPolicy(disabled_tools=frozenset(loop.tools.tool_names))
                )
            try:
                response = await loop.process_direct("Handle this request", session_key=key, **kwargs)
                assert response is not None and response.content == "done", selection
                requests = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args_list
                assert len(requests) == 2
                allowed = selection == "default"
                expected_names = set(loop.tools.tool_names) if allowed else set()
                for request in requests:
                    assert {item["function"]["name"] for item in request.kwargs["tools"]} == expected_names
                    assert (tool_context.content in str(request.kwargs["messages"])) is allowed
                tool_result = next(
                    message for message in requests[1].kwargs["messages"]
                    if message.get("role") == "tool"
                )
                assert tool_result["tool_call_id"] == "write-1"
                output_file = case_dir / "result.txt"
                if allowed:
                    provide_context.assert_awaited_once()
                    assert output_file.read_text(encoding="utf-8") == "tool executed"
                    assert "Successfully wrote" in tool_result["content"]
                else:
                    provide_context.assert_not_awaited()
                    assert not output_file.exists()
                    assert "Tool 'write_file' not found" in tool_result["content"]
            finally:
                await loop.aclose()

    for privacy in ("temporary", "quiet", "ordinary"):
        for structured in (True, False):
            case_dir = tmp_path / f"privacy_{privacy}_{structured}"
            case_dir.mkdir()
            loop = _loop(case_dir, [])
            loop.settings_store.update(max_tool_result_chars=2048)
            key = "websocket:privacy-regression"
            if privacy == "temporary":
                await loop.sessions.state.register_transient(key)
            else:
                await loop.sessions.state.get(key)
                policy = SessionPolicy(log_content=privacy != "quiet")
                await set_session_policy(loop.sessions.state, key, policy)
                assert loop.sessions.state.peek_identity(key).policy == policy
            secret = "synthetic-private-query-测试"
            text = "synthetic-private-result-" * 1000 + "\nlast diagnostic"
            image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,c3ludGhldGlj"}}
            result = [{"type": "text", "text": text}, image] if structured else text
            loop.tools.prepare_call = MagicMock(return_value=(None, {"query": secret}, None))
            loop.tools.execute = AsyncMock(return_value=result)
            loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=[
                LLMResponse(content="", tool_calls=[
                    ToolCallRequest(id="private_result", name="web_search", arguments={"query": secret}),
                ]),
                LLMResponse(content="done"),
            ])
            logs: list[str] = []
            sink = logger.add(lambda message: logs.append(str(message)), format="{message}")
            try:
                await loop._process_message(_message(key, "synthetic question"))
            finally:
                logger.remove(sink)

            assert loop.tools.execute.await_count == 1
            messages = loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"]
            content = next(m["content"] for m in messages if m["role"] == "tool")
            preview = content[0]["text"] if structured else content
            offload_root = case_dir / ".nanobot" / "tool-results"
            assert (secret in "\n".join(logs)) is (privacy == "ordinary"), (privacy, structured)
            if structured:
                assert content[1] == image
            if privacy == "temporary":
                assert not offload_root.exists()
                assert preview.startswith("synthetic-private-result-")
                assert preview.endswith("last diagnostic")
                assert "truncated; not saved" in preview
                assert len(preview) <= 2048
                await loop.discard_session(key)
                assert peek_session(loop.sessions.state, key) is None
                assert loop.sessions.read_session_file(key) is None
                assert not offload_root.exists()
            else:
                assert "[tool output persisted]" in preview
                assert [p.read_text() for p in offload_root.rglob("*.txt")] == [text]
            await loop.aclose()

    cancel_dir = tmp_path / "case_cancel_private"
    cancel_dir.mkdir()
    loop = _loop(cancel_dir, [])
    session = await loop.sessions.state.register_transient("websocket:cancel-private")
    loop.settings_store.update(max_tool_result_chars=100)
    loop.tools.prepare_call = MagicMock(return_value=(None, {}, None))
    loop.tools.execute = AsyncMock(return_value="synthetic large result" * 1000)
    second_call = asyncio.Event()
    count = 0

    async def respond(**kwargs):
        nonlocal count
        count += 1
        request = current_request_context()
        assert request is not None and request.workspace == cancel_dir
        assert request.log_content is False
        if count == 1:
            return LLMResponse(content="", tool_calls=[
                ToolCallRequest(id="cancel-result", name="web_search", arguments={}),
            ])
        second_call.set()
        await asyncio.Event().wait()

    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=respond)
    task = asyncio.create_task(loop._run_agent_loop(
        TranscriptInput(history=[], current_message="synthetic question"),
        runtime=loop.llm_runtime(), session=session,
    ))
    try:
        await asyncio.wait_for(second_call.wait(), timeout=2)
        assert not (cancel_dir / ".nanobot" / "tool-results").exists()
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    await loop.discard_session(session.key)
    assert not (cancel_dir / ".nanobot" / "tool-results").exists()
    assert current_request_context() is None
    await loop.aclose()


@pytest.mark.asyncio
async def test_session_worker_errors_keep_private_content_out_of_logs(tmp_path, monkeypatch) -> None:
    for private in (True, False):
        for failure in ("runner", "discard", "queue"):
            case_dir = tmp_path / f"worker_{private}_{failure}"
            case_dir.mkdir()
            with monkeypatch.context() as mp:
                loop = _loop(case_dir, [])
                key = "websocket:synthetic-worker-error"
                if private:
                    await loop.sessions.state.register_transient(key)
                else:
                    await loop.sessions.state.get(key)
                secret = "synthetic-private-worker-content"
                if failure == "runner":
                    loop.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=ValueError(secret))
                else:
                    async def fail_after_discard(*args, **kwargs):
                        loop.sessions.state.forget_transient(key)
                        raise ValueError(secret)

                    target = "_process_message" if failure == "discard" else "_dispatch_one"
                    mp.setattr(loop, target, fail_after_discard)
                records = []
                sink = logger.add(lambda message: records.append(message.record), format="{message}")
                try:
                    await run_session(loop, _message(key, secret))
                finally:
                    logger.remove(sink)
                    await loop.aclose()
                errors = [r for r in records if r["level"].name == "ERROR"]
                assert errors, (private, failure)
                assert all(r["exception"] is None for r in errors) is private, (private, failure)
                if private:
                    assert secret not in str([r["message"] for r in records])


@pytest.mark.asyncio
async def test_required_session_lifecycle_and_discard_control(tmp_path, monkeypatch) -> None:
    c1 = tmp_path / "case_missing_required"
    c1.mkdir()
    loop1 = _loop(c1, [])
    key1 = "websocket:transient-stale"
    await loop1.sessions.state.register_transient(key1)
    loop1.sessions.state.forget_transient(key1)
    with pytest.raises(RuntimeError, match="required session is not active"):
        await loop1._process_message(_message(key1, "stale private message"))
    loop1.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_awaited()
    assert loop1.sessions.read_session_file(key1) is None
    await loop1.aclose()

    c2 = tmp_path / "case_durable_eviction"
    c2.mkdir()
    loop2 = _loop(c2, ["received"])
    key2 = "websocket:durable-parent"
    session2 = loop2.sessions.get_or_create(key2)
    session2.add_message("user", "earlier question")
    loop2.sessions.save(session2)
    loop2.sessions.state.forget_transient(key2)
    try:
        response = await loop2._process_message(_message(key2, "follow-up"))
        assert response is not None and response.content == "received"
        assert "earlier question" in str(loop2.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["messages"])
    finally:
        await loop2.aclose()

    c4 = tmp_path / "case_discard_control"
    c4.mkdir()
    provider_started = asyncio.Event()

    async def block_provider(**_kwargs: object) -> LLMResponse:
        provider_started.set()
        await asyncio.Event().wait()
        raise AssertionError("provider blocker unexpectedly released")

    with monkeypatch.context() as mp:
        loop4 = _loop(c4, [])
        loop4.runtime_resolver.runtime.provider.chat_stream_with_retry = AsyncMock(side_effect=block_provider)
        mp.setattr(loop4, "aclose", AsyncMock())
        terminate_exec_sessions = AsyncMock(return_value=1)
        mp.setattr(loop4._exec_session_manager, "terminate_by_owner", terminate_exec_sessions)
        key4 = "websocket:transient-cancelled"
        previous_file_state = loop4._file_state_store.for_session(key4)
        await loop4.sessions.state.register_transient(
            key4,
            disabled_tools={"create_goal", "update_goal", "cron"},
        )
        run_task = asyncio.create_task(loop4.run())
        await loop4.bus.publish_inbound(_message(key4, "private"))
        await asyncio.wait_for(provider_started.wait(), timeout=2)
        active_task = next(iter(loop4._active_tasks[key4]))

        await loop4.bus.publish_inbound(
            InboundMessage(
                channel="websocket",
                sender_id="webui",
                chat_id="transient-cancelled",
                content="",
                metadata={
                    INBOUND_META_RUNTIME_CONTROL: RUNTIME_CONTROL_SESSION_DISCARD,
                },
                session_key_override=key4,
            )
        )

        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(active_task, timeout=2)
        await asyncio.wait_for(loop4._pending_queues.wait_for_controls(key4), timeout=2)
        assert peek_session(loop4.sessions.state, key4) is None
        assert loop4._file_state_store.for_session(key4) is not previous_file_state
        terminate_exec_sessions.assert_awaited_once_with(key4)

        loop4.stop()
        await loop4.bus.publish_inbound(_message(key4, "wake"))
        await asyncio.wait_for(run_task, timeout=2)
