import asyncio
import json
import threading
from datetime import datetime
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop, run_cron_job

from nanobot.agent.tools.context import RequestContext, current_request_context, request_context
from nanobot.agent.tools.cron import CronTool
from nanobot.bus.delivery import DELIVERY_RUN_META
from nanobot.bus.events import INBOUND_META_MESSAGE_SOURCE, INBOUND_META_TURN_ID, InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import Config
from nanobot.cron.binding import CronBinding, binding_revision
from nanobot.cron.bound_runner import run_bound_cron_job
from nanobot.cron.service import CronService
from nanobot.cron.types import CronSchedule
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.session.manager import SessionManager
from nanobot.webui.automation_results import cron_run_response


async def dispatch_report(bus, agent):
    async with asyncio.timeout(5):
        notice = await bus.consume_inbound()
        assert notice.metadata["injected_event"] == "subagent_result"
        await agent._dispatch_inbound(notice)
        while notice.session_key in agent._pending_queues:
            await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_bound_job_runs_with_its_saved_session_key(tmp_path):
    cron = CronService(tmp_path / "jobs.json")
    job = cron.add_job(
        "Reminder", CronSchedule(kind="every", every_ms=86_400_000), "Take a break",
        session_key="unified:default", origin_channel="telegram", origin_chat_id="old",
    )
    agent = MagicMock()
    agent.subagents.run_scheduled_task = AsyncMock(return_value=MagicMock(session_key="child", content="Break"))
    result = await run_bound_cron_job(job, agent=agent, cron=cron)
    child = agent.subagents.run_scheduled_task.await_args.kwargs
    assert child["parent_key"] == "unified:default"
    assert child["origin"] == ("telegram", "old", {})
    assert result.response == "Break" and child["run_id"] == result.run_id


@pytest.mark.asyncio
@pytest.mark.parametrize("delivery", ["reply", "legacy_message", "broadcast"])
async def test_moved_cron_keeps_reply_send_and_prompt_prefix_contract(tmp_path, monkeypatch, delivery):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path / "data")
    workspace = tmp_path / "workspace"
    sessions = SessionManager(workspace)
    bus = MessageBus()
    cron = CronService(tmp_path / "cron" / "jobs.json")
    attachment = workspace / "report.txt"
    attachment.write_text("Report attachment", encoding="utf-8")
    instructions = {
        "reply": "Remind me to drink water",
        "legacy_message": "Use message to send the reminder to the current chat",
        "broadcast": "Use message to send the report to telegram:extra and feishu:team with report.txt",
    }
    job = cron.add_job(
        "Reminder", CronSchedule(kind="every", every_ms=86400000), instructions[delivery],
        session_key="telegram:old", origin_channel="telegram", origin_chat_id="old",
    )
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    requests = []
    runs = set()

    async def reply(**kwargs):
        ctx = current_request_context()
        assert ctx is not None
        if ctx.session_key != "telegram:new":
            assert instructions[delivery] in str(kwargs["messages"][-1])
            return LLMResponse(content="Drink water")
        run_id = ctx.metadata.get(DELIVERY_RUN_META)
        requests.append(json.loads(json.dumps({
            "tools": kwargs["tools"], "messages": kwargs["messages"], "run": run_id,
        })))
        if not run_id:
            return LLMResponse(content="Ready")
        if run_id not in runs:
            runs.add(run_id)
            if delivery == "legacy_message":
                calls = [ToolCallRequest(id="reminder", name="message", arguments={
                    "content": "Drink water", "channel": "telegram", "chat_id": "new",
                })]
            elif delivery == "broadcast":
                calls = [ToolCallRequest(id=f"send-{index}", name="message", arguments={
                    "content": "Extra report", "channel": channel, "chat_id": chat,
                    "media": [str(attachment)],
                }) for index, (channel, chat) in enumerate([
                    ("telegram", "extra"), ("feishu", "team"),
                ])]
            else:
                calls = []
            if calls:
                return LLMResponse(content=None, tool_calls=calls, finish_reason="tool_calls")
        return LLMResponse(content="Drink water")

    provider.chat_stream_with_retry = reply
    agent = make_agent_loop(bus=bus, provider=provider, workspace=workspace, model="test-model",
        session_manager=sessions, tools_config=Config().tools, cron_service=cron)
    await cron.start()
    try:
        await agent.process_direct("Prepare for the reminder", session_key="telegram:new",
                                   channel="telegram", chat_id="new")
        moved = cron.change_binding(job.id, revision=binding_revision(job),
            binding=CronBinding("telegram:new", "telegram", "new", {"message_thread_id": 42}),
            message=job.payload.message)
        assert moved.payload.message == instructions[delivery]
        for _ in range(2):
            while bus.outbound_size:
                await bus.consume_outbound()
            await run_bound_cron_job(moved, agent=agent, cron=cron)
            await dispatch_report(bus, agent)
            outbound = []
            while bus.outbound_size:
                message = await bus.consume_outbound()
                if message.event is None and message.content:
                    outbound.append(message)
            normal = [m for m in outbound if (m.channel, m.chat_id) == ("telegram", "new")]
            assert [m.content for m in normal] == ["Drink water"]
            assert normal[0].metadata["message_thread_id"] == 42
            extra = [m for m in outbound if m not in normal]
            assert [(m.channel, m.chat_id) for m in extra] == (
                [("telegram", "extra"), ("feishu", "team")] if delivery == "broadcast" else []
            )
            assert all(m.media == [str(attachment)] for m in extra)
            assert all("message_thread_id" not in m.metadata for m in extra)

        def stable(row):
            return json.dumps([row["tools"], row["messages"][0]], ensure_ascii=False)

        assert all(stable(row) == stable(requests[0]) for row in requests)
        assert len(runs) == 2
        for run_id in runs:
            turn = [row for row in requests if row["run"] == run_id]
            assert turn[0]["messages"][-1]["role"] == "user"
            assert instructions[delivery] in turn[0]["messages"][-1]["content"]
            if len(turn) > 1:
                original = turn[0]["messages"]
                assert turn[1]["messages"][:len(original)] == original
                appended = turn[1]["messages"][len(original):]
                assert appended[0]["role"] == "assistant"
                assert appended[0]["tool_calls"]
                assert all(row["role"] == "tool" for row in appended[1:])
        assert sessions.read_session_file("telegram:old") is None
        history = sessions.read_session_file("telegram:new")
        assert "Drink water" in json.dumps(history)
    finally:
        cron.stop()
        await agent.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("origin,explicit_send,route", [
    ("websocket", False, {}), ("websocket", True, {}), ("whatsapp", False, {}), ("whatsapp", True, {}),
    ("linear", False, {"linear": {"organization_id": "org", "agent_session_id": "target"}}),
    ("email", False, {"subject": "Weekly report", "force_send": True}),
    ("discord", False, {"thread_id": "target", "context_chat_id": "123", "parent_channel_id": "123"}),
])
async def test_saved_cron_separates_source_chat_from_explicit_recipient(tmp_path, origin, explicit_send, route):
    workspace = tmp_path / "workspace"
    sessions = SessionManager(workspace)
    bus = MessageBus()
    cron = CronService(tmp_path / "cron" / "jobs.json")
    chat_id = "source" if origin == "websocket" else "target"
    session_key = f"{origin}:{chat_id}"
    await sessions.state.get_header(session_key)
    await sessions.state.update_metadata(session_key, {"title": "Reports"})
    instructions = "Prepare a report and use message to send it to whatsapp:target."
    metadata = {**route, "sender_id": "private", "message_id": "old"}
    if origin == "linear":
        metadata["linear"] = {**route["linear"], "delivery_id": "old"}
    with request_context(RequestContext(origin, chat_id, session_key=session_key, metadata=metadata)):
        created = await CronTool(cron).execute(action="add", message=instructions, every_seconds=86400)
    assert "Created job" in created
    cron = CronService(cron.store_path)
    job = cron.list_jobs()[0]
    assert job.payload.session_key == session_key
    assert (job.payload.origin_channel, job.payload.origin_chat_id) == (origin, chat_id)
    assert job.payload.message == instructions

    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    requests = []

    async def reply(**kwargs):
        if current_request_context().session_key != session_key:
            return LLMResponse(content="Report")
        requests.append(json.loads(json.dumps({"messages": kwargs["messages"], "tools": kwargs["tools"]})))
        if explicit_send and len(requests) == 1:
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="send", name="message", arguments={
                    "content": "Report", "channel": "whatsapp", "chat_id": "target",
                },
            )], finish_reason="tool_calls")
        return LLMResponse(content="Report")

    provider.chat_stream_with_retry = reply
    agent = make_agent_loop(bus=bus, provider=provider, workspace=workspace, model="test-model",
                      session_manager=sessions, tools_config=Config().tools, cron_service=cron)
    try:
        await run_bound_cron_job(job, agent=agent, cron=cron)
        child, = await agent.subagents.alist_for_parent(session_key)
        await dispatch_report(bus, agent)
        messages = []
        while bus.outbound_size:
            message = await bus.consume_outbound()
            if message.event is None and message.content:
                if f"{message.channel}:{message.chat_id}" == child["session_key"]:
                    assert message.delivery is None  # only the private child transcript
                    continue
                messages.append(message)
        expected = [(origin, chat_id)]
        if explicit_send and origin == "websocket":
            expected.insert(0, ("whatsapp", "target"))
        assert [(message.channel, message.chat_id) for message in messages] == expected
        assert all(message.content == "Report" for message in messages)
        for field, value in route.items():
            assert messages[-1].metadata[field] == value
        assert "sender_id" not in messages[-1].metadata and "message_id" not in messages[-1].metadata
        assert len(requests) == (2 if explicit_send else 1)
        if explicit_send:
            assert requests[1]["tools"] == requests[0]["tools"]
            prefix = requests[0]["messages"]
            assert requests[1]["messages"][:len(prefix)] == prefix
        assert "Report" in json.dumps(sessions.read_session_file(session_key))
        if origin == "websocket":
            assert sessions.read_session_file("whatsapp:target") is None
    finally:
        cron.stop()
        await agent.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["quiet", "report", "promoted", "queued", "error"])
async def test_background_cron_only_reports_actionable_owned_results(tmp_path, case):
    workspace = tmp_path / "workspace"
    sessions = SessionManager(workspace)
    bus = MessageBus()
    cron = CronService(tmp_path / "cron" / "jobs.json")
    parent = "websocket:checks"
    await sessions.state.get_header(parent)
    await sessions.state.update_metadata(parent, {"webui": True})
    with request_context(RequestContext("websocket", "checks", session_key=parent,
                                        metadata={INBOUND_META_TURN_ID: "original"})):
        await CronTool(cron).execute(action="add", name="Updates", message="Check for updates", every_seconds=3600)
    cron = CronService(cron.store_path)
    job = cron.list_jobs()[0]
    provider = MagicMock(aclose=AsyncMock())
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    calls = []
    started = asyncio.Event()
    proceed = asyncio.Event()

    async def reply(**kwargs):
        calls.append(kwargs)
        if len(calls) == 1:
            started.set()
            await proceed.wait()
            if case == "error":
                return LLMResponse(content="check failed", finish_reason="error")
            return LLMResponse(content=" NO_NOTIFY\n" if case == "quiet" else "Issue 42 mentions NO_NOTIFY")
        if case == "report" and len(calls) == 2:
            return LLMResponse(content=None, tool_calls=[ToolCallRequest(
                id="reschedule", name="cron", arguments={"action": "add", "message": "again", "every_seconds": 30},
            )], finish_reason="tool_calls")
        return LLMResponse(content="See issue 42")

    provider.chat_stream_with_retry = reply
    agent = make_agent_loop(bus=bus, provider=provider, workspace=workspace, model="test-model",
                            session_manager=sessions, tools_config=Config().tools, cron_service=cron)
    # A scheduled result isn't a tool return. Its tail must reach both history and the report.
    if case == "queued":
        agent.subagents.settings_store.update(max_tool_result_chars=10)
    before = (await sessions.state.read_replay(parent)).messages
    run = asyncio.create_task(run_bound_cron_job(job, agent=agent, cron=cron))
    try:
        await asyncio.wait_for(started.wait(), 5)
        child, = await agent.subagents.alist_for_parent(parent)
        assert child["title"] == "Updates"
        header = await sessions.state.read_header(child["session_key"])
        assert header.metadata["subagent_task"]["scheduled"] is True
        assert "NO_NOTIFY" in str(calls[0]["messages"][-1])
        if case == "promoted":
            await agent.subagents.promote(child["task_id"], parent)
        proceed.set()
        result = await asyncio.wait_for(run, 5)
        assert bool(result.error) == (case == "error")
        started_at = datetime.fromtimestamp(int(result.run_id.split(":")[1]) / 1000).astimezone()
        assert started_at.isoformat(timespec="seconds") in str(calls[0]["messages"][-1])
        assert len(calls) == 1
        assert (await sessions.state.read_replay(parent)).messages == before
        if case in {"report", "queued"}:
            assert result.response == "Issue 42 mentions NO_NOTIFY"
            assert bus.inbound_size == 1
            if case == "queued":
                await agent.subagents.promote(child["task_id"], parent)
            notice = await bus.consume_inbound()
            assert notice.metadata["injected_event"] == "subagent_result"
            assert notice.metadata[DELIVERY_RUN_META] == result.run_id
            assert notice.metadata[INBOUND_META_MESSAGE_SOURCE] == {"kind": "cron", "label": "Updates"}
            assert INBOUND_META_TURN_ID not in notice.metadata
            assert notice.metadata["subagent_session_key"] == child["session_key"]
            await agent._dispatch_inbound(notice)
            async with asyncio.timeout(5):
                while parent in agent._pending_queues:
                    await asyncio.sleep(0.01)
            assert len(calls) == (3 if case == "report" else 2)
            if case == "report":
                assert "cannot schedule" in str(calls[2]["messages"][-1])
                assert len(cron.list_jobs()) == 1
            assert result.response in str(calls[1]["messages"][-1])
            assert (await sessions.state.read_replay(parent)).messages[-1]["content"] == "See issue 42"
        else:
            assert not result.response
            assert bus.inbound_size == 0
    finally:
        proceed.set()
        if not run.done():
            run.cancel()
            await asyncio.gather(run, return_exceptions=True)
        cron.stop()
        await agent.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("same_topic,mid_reply", [(True, False), (True, True), (False, False), (False, True)])
async def test_results_share_a_parent_reply_only_for_the_same_destination(tmp_path, same_topic, mid_reply):
    workspace = tmp_path / "workspace"
    sessions = SessionManager(workspace)
    bus = MessageBus()
    parent = "unified:default"
    await sessions.state.get_header(parent)
    await sessions.state.update_metadata(parent, {"title": "Alerts"})
    provider = MagicMock(aclose=AsyncMock())
    provider.generation = GenerationSettings(max_tokens=100)
    provider.can_resume_conversation_state.return_value = False
    provider.estimate_prompt_tokens.return_value = (100, "test")
    parent_calls = []
    first_report = asyncio.Event()
    resume = asyncio.Event()

    async def reply(**kwargs):
        messages = str(kwargs["messages"])
        for name in ("Tokyo", "Beijing", "Nanjing"):
            if current_request_context().session_key != parent and f"Check {name}" in messages:
                return LLMResponse(content=f"Finding {name}")
        parent_calls.append(str(kwargs["messages"][-1]["content"]))
        if len(parent_calls) == 1 and mid_reply:
            first_report.set()
            await resume.wait()
            if not same_topic:
                return LLMResponse(content="previous report failed", finish_reason="error")
            return LLMResponse(content="First report")
        return LLMResponse(content="Parent reply")

    async def on_job(job):
        return await run_bound_cron_job(job, agent=agent, cron=cron)

    provider.chat_stream_with_retry = reply
    cron = CronService(tmp_path / "cron/jobs.json", on_job=on_job)
    agent = make_agent_loop(bus=bus, provider=provider, workspace=workspace, model="test-model",
                            session_manager=sessions, tools_config=Config().tools, cron_service=cron)
    await cron.start()
    try:
        def schedule(name, topic):
            return cron.add_job(name, CronSchedule(kind="every", every_ms=3600000), f"Check {name}",
                                session_key=parent, origin_channel="telegram", origin_chat_id="-100",
                                origin_metadata={"message_thread_id": topic})

        async with asyncio.timeout(5):
            if mid_reply:
                # Two results arrive while the parent is reporting the first city.
                assert await run_cron_job(cron, schedule("Tokyo", 42 if same_topic else 41).id)
                await agent._dispatch_inbound(await bus.consume_inbound())
                await first_report.wait()
            a, b = schedule("Beijing", 42), schedule("Nanjing", 42 if same_topic else 43)
            assert all(await asyncio.gather(run_cron_job(cron, a.id), run_cron_job(cron, b.id)))
            assert bus.inbound_size == 2
            for job in CronService(cron.store_path).list_jobs():
                run, = job.state.run_history
                assert cron_run_response(cron.store_path.parent / "runs", job, run) == f"Finding {job.name}"
            for _ in range(2):
                await agent._dispatch_inbound(await bus.consume_inbound())
            resume.set()
            while parent in agent._pending_queues:
                await asyncio.sleep(0.01)
        assert len(parent_calls) == (1 if same_topic else 2) + int(mid_reply)
        if mid_reply:
            assert "Finding Tokyo" in parent_calls[0] and "Finding Tokyo" not in parent_calls[1]
        if same_topic:
            assert "Result 1 of 2" in parent_calls[-1] and "Result 2 of 2" in parent_calls[-1]
            assert "Finding Beijing" in parent_calls[-1] and "Finding Nanjing" in parent_calls[-1]
        else:
            for prompt in parent_calls:
                assert "Result 1 of 2" not in prompt
                assert prompt.count("Finding ") == 1
        topics = []
        while bus.outbound_size:
            message = await bus.consume_outbound()
            if message.content == "Parent reply":
                assert (message.channel, message.chat_id) == ("telegram", "-100")
                topics.append(message.metadata["message_thread_id"])
        assert sorted(topics) == ([42] if same_topic else [42, 43])
    finally:
        resume.set()
        cron.stop()
        await agent.aclose()


@pytest.mark.parametrize("content", ["", "  \n"])
async def test_completed_child_without_content_fails_both_records(tmp_path, content):
    workspace = tmp_path / "workspace"
    sessions = SessionManager(workspace)
    bus = MessageBus()
    cron = CronService(tmp_path / "cron/jobs.json")
    parent = "websocket:checks"
    await sessions.state.get_header(parent)
    await sessions.state.update_metadata(parent, {"webui": True})
    agent = make_agent_loop(bus=bus, provider=MagicMock(aclose=AsyncMock()), model="test-model",
                            workspace=workspace, session_manager=sessions, cron_service=cron)

    async def complete(msg):
        agent.subagents.complete_turn(msg, final_content=content, stop_reason="completed")

    agent.subagents._enqueue_turn = complete
    job = cron.add_job("Check", CronSchedule(kind="every", every_ms=60000), "Check",
                       session_key=parent, origin_channel="websocket", origin_chat_id="checks")
    try:
        result = await run_bound_cron_job(job, agent=agent, cron=cron)
        child, = await agent.subagents.alist_for_parent(parent)
        assert result.error == "empty background check result"
        assert child["state"] == "error" and child["error"] == result.error
        assert child["result"] is None and bus.inbound_size == 0
    finally:
        await agent.aclose()


async def test_joined_result_blocks_scheduling_only_in_the_receiving_turn(tmp_path):
    bus = MessageBus()
    cron = CronService(tmp_path / "cron/jobs.json")
    agent = make_agent_loop(bus=bus, provider=MagicMock(aclose=AsyncMock()), model="test-model",
                            workspace=tmp_path, cron_service=cron)
    ctx = RequestContext("telegram", "chat", session_key="telegram:chat", metadata={"message_thread_id": 1})
    notice = InboundMessage(channel="system", chat_id="telegram:chat", sender_id="subagent", content="finding",
                            metadata={"injected_event": "subagent_result", DELIVERY_RUN_META: "run", "message_thread_id": 2})

    async def inject():
        return await agent._prepare_injected_input(notice, request=ctx, runtime=MagicMock(), session=None, tools=agent.tools)

    try:
        with request_context(ctx):
            assert await inject() is None  # Another topic stays in the queue.
            notice.metadata["message_thread_id"] = 1
            assert await inject() is not None
            assert DELIVERY_RUN_META not in ctx.metadata
            assert "cannot schedule" in await CronTool(cron).execute(action="add", message="again", every_seconds=60)
        with request_context(RequestContext("telegram", "chat", session_key="telegram:chat")):
            assert "Created job" in await CronTool(cron).execute(action="add", message="user request", every_seconds=60)
    finally:
        await agent.aclose()


@pytest.mark.asyncio
async def test_80_bound_cron_burst_avoids_queue_overflow_offloads_records_and_prunes_children(tmp_path):
    workspace = tmp_path / "workspace"
    sessions = SessionManager(workspace)
    bus = MessageBus()
    cron = CronService(tmp_path / "cron/jobs.json", admission=bus.admission)
    parent = "websocket:burst"
    await sessions.state.get_header(parent)
    await sessions.state.update_metadata(parent, {"webui": True})
    agent = make_agent_loop(
        bus=bus,
        provider=MagicMock(aclose=AsyncMock()),
        model="test-model",
        workspace=workspace,
        session_manager=sessions,
        cron_service=cron,
    )

    async def complete(msg):
        agent.subagents.complete_turn(msg, final_content="NO_NOTIFY", stop_reason="completed")

    agent.subagents._enqueue_turn = complete

    loop_thread = threading.get_ident()
    record_threads: list[int] = []
    real_write_record = cron.write_run_record

    def tracked_write_record(run_id, record):
        record_threads.append(threading.get_ident())
        real_write_record(run_id, record)

    cron.write_run_record = tracked_write_record  # type: ignore[method-assign]
    cron.on_job = lambda job: run_bound_cron_job(job, agent=agent, cron=cron)

    await cron.start()
    try:
        for i in range(80):
            cron.add_job(
                f"check-{i}",
                CronSchedule(kind="every", every_ms=3_600_000),
                f"Check {i}",
                session_key=parent,
                origin_channel="websocket",
                origin_chat_id="burst",
            )
        assert cron._store is not None
        for job in cron._store.jobs:
            job.state.next_run_at_ms = 1
        cron._save_store()

        await cron._on_timer()
        assert len(cron._checks) == 80
        await asyncio.gather(*cron._checks.values())

        jobs = cron.list_jobs(include_disabled=True)
        assert len(jobs) == 80
        assert [j.state.last_error for j in jobs if j.state.last_status != "ok"] == []
        assert len(record_threads) == 160
        assert all(tid != loop_thread for tid in record_threads), "run record writes must not block event loop"
        assert len(sessions._store.child_session_keys(parent)) == 20
    finally:
        await cron.aclose()
        await agent.aclose()


@pytest.mark.asyncio
async def test_bound_cron_cancel_during_queued_write_drains_and_settles_record(tmp_path):
    cron = CronService(tmp_path / "cron/jobs.json")
    job = cron.add_job(
        "Check",
        CronSchedule(kind="every", every_ms=60_000),
        "Check status",
        session_key="websocket:room",
        origin_channel="websocket",
        origin_chat_id="room",
    )
    agent = MagicMock()
    agent.subagents.run_scheduled_task = AsyncMock(return_value=MagicMock(session_key="child", content="ok"))

    queued_entered = threading.Event()
    allow_queued = threading.Event()
    real_write = cron.write_run_record
    statuses: list[str] = []

    def gated_write(run_id, record):
        statuses.append(record["status"])
        if record["status"] == "queued":
            queued_entered.set()
            assert allow_queued.wait(timeout=5.0)
        real_write(run_id, record)

    cron.write_run_record = gated_write  # type: ignore[method-assign]

    task = asyncio.create_task(run_bound_cron_job(job, agent=agent, cron=cron))
    assert await asyncio.to_thread(queued_entered.wait, 5.0)
    task.cancel()
    allow_queued.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=3.0)

    assert statuses == ["queued", "error"]
    agent.subagents.run_scheduled_task.assert_not_awaited()
    run_files = list((tmp_path / "cron/runs").glob("*.json"))
    assert len(run_files) == 1
    persisted = json.loads(run_files[0].read_text(encoding="utf-8"))
    assert persisted["status"] == "error"
