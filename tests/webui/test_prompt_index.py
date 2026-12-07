import json
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import pytest
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.session.manager import SessionManager
from nanobot.session.message_metadata import input_history_metadata
from nanobot.webui import transcript
from nanobot.webui.client_contract import webui_contract
from nanobot.webui.gateway_services import build_gateway_services


@asynccontextmanager
async def _isolated_sessions(case_dir, monkeypatch):
    case_dir.mkdir(parents=True, exist_ok=True)
    sessions = SessionManager(case_dir)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: case_dir)
        try:
            yield sessions, mp
        finally:
            if sessions._state is not None:
                await sessions.state.aclose()


def _build_gateway(session_manager, workspace_path):
    gateway = build_gateway_services(
        config=WebSocketConfig(), bus=MessageBus(), session_manager=session_manager,
        static_dist_path=None, workspace_path=workspace_path, config_path=workspace_path / "config.json",
        default_restrict_to_workspace=False, runtime_model_name=None,
        runtime_surface="browser", runtime_capabilities_overrides=None,
    )
    gateway.tokens.api_tokens["test-token"] = time.monotonic() + 60
    return gateway


def test_prompt_index_navigation_oversized_turns_and_summary_deltas(history, tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)

    # Complete prompt index and bidirectional pages without loading model messages (with & without input_id).
    for identified in (False, True):
        transcript._PROMPT_SNAPSHOTS.clear()
        chat_id = f"navigation-{identified}"
        key = f"websocket:{chat_id}"
        for i in range(120):
            input_identity = {"input_id": f"user:t{i}"} if identified else {}
            response_identity = {"response_input_ids": [f"user:t{i}"]} if identified else {}
            history.append(key, {"event": "user", "chat_id": chat_id, "text": f"question {i}", "turn_id": f"t{i}", **input_identity})
            history.append(key, {"event": "message", "chat_id": chat_id, "text": "answer " + "x" * 200, "turn_id": f"t{i}", **response_identity})
            history.append(key, {"event": "turn_end", "chat_id": chat_id, "turn_id": f"t{i}"})
        with monkeypatch.context() as patch:
            patch.setattr(
                "nanobot.session.display_history.HistoryReader.navigation",
                lambda _: (_ for _ in ()).throw(AssertionError("page scanned full history")),
            )
            latest = history.build(key, limit=3)
        index = history.prompts(key)
        assert len(index) == 120
        assert len(latest["events"]) < len(index)
        target = index[42]
        stats = transcript.TranscriptReplayStats()
        page = history.build(key, after=target["cursor"], limit=6, stats=stats)
        assert page["events"][0]["projection_id"] == target["id"]
        assert page["events"][0]["text"] == "question 42"
        assert page["page"]["user_message_offset"] == 42
        assert page["page"]["has_more_before"] and page["page"]["has_more_after"]
        assert stats.parsed_records < 40
        newer = history.build(key, after=page["page"]["after_cursor"], limit=6)
        older = history.build(key, before=newer["page"]["before_cursor"], limit=6)
        assert older["events"] == page["events"]
        with monkeypatch.context() as patch:
            patch.setattr(
                "nanobot.session.display_history.HistoryReader.navigation",
                lambda _: (_ for _ in ()).throw(AssertionError("replayed history")),
            )
            assert history.prompts(key) == index
        history.append(key, {"event": "user", "chat_id": chat_id, "text": "new question"})
        assert len(history.prompts(key)) == 121

    # Oversized turn keeps matching navigation identity and bounded answer preview.
    transcript._PROMPT_SNAPSHOTS.clear()
    with monkeypatch.context() as patch:
        patch.setattr(transcript, "_MAX_TRANSCRIPT_PAGE_RECORDS", 6)
        key = "websocket:large-turn"
        history.append(key, {"event": "user", "chat_id": "large-turn", "text": "target"})
        for i in range(20):
            history.append(key, {"event": "message", "chat_id": "large-turn", "kind": "tool_hint", "text": str(i)})
        history.append(key, {"event": "message", "chat_id": "large-turn", "text": "done"})
        history.append(key, {"event": "turn_end", "chat_id": "large-turn"})
        target = history.prompts(key)[0]
        page = history.build(key, after=target["cursor"], limit=40)
        assert page["page"]["truncated_oversized_turn"]
        assert page["events"][0]["projection_id"] == target["id"]
        assert len(target["answerPreview"]) <= 240

    # Summary deltas rebuild cleanly after append, rewrite, snapshot eviction, and delete.
    transcript._PROMPT_SNAPSHOTS.clear()
    key = "websocket:index-delta"
    for i in range(100):
        history.append(key, {"event": "user", "text": f"question {i}", "turn_id": f"t{i}"})
        history.append(key, {"event": "turn_end", "turn_id": f"t{i}"})
    initial = history.prompt_response(key, None)
    assert len(initial["prompts"]) == 100
    history.append(key, {"event": "user", "text": "next", "turn_id": "next"})
    appended = history.prompt_response(key, initial["revision"])
    assert appended["replaceFrom"] == 100
    assert len(appended["prompts"]) == 1
    assert [*initial["prompts"], *appended["prompts"]] == history.prompts(key)
    history.append(key, {"event": "message", "text": "answer", "turn_id": "next"})
    changed = history.prompt_response(key, appended["revision"])
    assert changed["replaceFrom"] == 100
    assert changed["prompts"][0]["answerPreview"] == "answer"
    history.sessions.delete_session(key)
    history.append(key, {"event": "user", "text": "replacement"})
    replaced = history.prompt_response(key, changed["revision"])
    assert replaced["replaceFrom"] == 0
    assert len(replaced["prompts"]) == 1
    transcript._PROMPT_SNAPSHOTS.clear()
    assert history.prompt_response(key, replaced["revision"])["replaceFrom"] == 0
    history.sessions.delete_session(key)
    assert history.prompt_response(key, replaced["revision"])["prompts"] == ()


def test_prompt_recovery_identity_cross_session_and_backfill(history, tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)

    # Recovered prompt identity, timestamps, and cursors survive across pages.
    for idx, input_id in enumerate((None, "injected-guidance")):
        transcript._PROMPT_SNAPSHOTS.clear()
        key = f"websocket:recovered-navigation-{idx}"
        messages = [{"role": "system", "content": "context"}]
        for i in range(2):
            user = {"role": "user", "content": "same guidance", "timestamp": f"2026-06-02T10:0{i}:00+00:00"}
            if input_id:
                user["webui_turn_id"] = f"{input_id}-{i}"
            messages.extend([user, {"role": "assistant", "content": f"answer {i}"}])
            history.append(key, {"event": "message", "text": f"answer {i}", "turn_id": f"execution-{i}"})
            history.append(key, {"event": "turn_end", "turn_id": f"execution-{i}"})

        def loader(msgs=messages):
            return msgs

        cold_page = history.build(key, limit=1, session_messages_loader=loader)
        index = history.prompts(key, session_messages_loader=loader)
        assert history.build(key, limit=1, session_messages_loader=loader) == cold_page
        assert len(index) == 2
        assert index[0]["id"] != index[1]["id"]
        assert [prompt["createdAt"] for prompt in index] == [1780394400000, 1780394460000]
        for position, prompt in enumerate(index):
            page = history.build(key, after=prompt["cursor"], limit=1, session_messages_loader=loader)
            user = next(event for event in page["events"] if event["event"] == "user_message")
            assert user["projection_id"] == prompt["id"]
            assert user["created_at_ms"] == prompt["createdAt"]
            assert user.get("turn_id") == (f"{input_id}-{position}" if input_id else None)
        assert history.prompts(key, session_messages_loader=loader) == index

    # Cross-session inputs are reconciled by identity across turns (recorded vs backfilled, grouped vs separate).
    for second_recorded in (True, False):
        for grouped in (True, False):
            transcript._PROMPT_SNAPSHOTS.clear()
            key = f"websocket:cross-session-replay-{second_recorded}-{grouped}"
            provenance = [
                {"message_id": f"message-{i}", "session": {"id": "handle_" + "1" * 32, "name": "luma"}}
                for i in range(2)
            ]
            input_ids = [f"session-message:{source['message_id']}" for source in provenance]
            messages = [
                {"role": "user", "content": "original question", "input_id": "user:original"},
                {"role": "assistant", "content": "original answer"},
            ]
            history.append(key, {"event": "user", "text": "original question", "input_id": "user:original"})
            for i, source in enumerate(provenance):
                messages.append({"role": "user", "content": "same message", "session_message": source, "input_id": input_ids[i]})
                if not grouped or i == 1:
                    messages.append({"role": "assistant", "content": f"answer {i}"})
                if i == 0 or second_recorded:
                    history.append(key, {"event": "user", "text": "same message", "session_message": source, "input_id": input_ids[i]})
            history.append(key, {"event": "message", "text": "original answer", "response_input_ids": ["user:original"]})
            assert [prompt["answerPreview"] for prompt in history.prompts(key)] == ["original answer"] + [""] * (2 if second_recorded else 1)
            history.append(key, {"event": "turn_end"})
            for i in ([1] if grouped else range(2)):
                history.append(key, {"event": "message", "text": f"answer {i}", "response_input_ids": input_ids if grouped else [input_ids[i]]})
                history.append(key, {"event": "turn_end"})

            def cross_loader(recorded=second_recorded, msgs=messages):
                assert not recorded, "complete display history must not load model history"
                return msgs

            with monkeypatch.context() as patch:
                if second_recorded:
                    patch.setattr(
                        "nanobot.session.display_history.HistoryReader.navigation",
                        lambda _: (_ for _ in ()).throw(AssertionError("page scanned full history")),
                    )
                latest = history.build(key, limit=1, session_messages_loader=cross_loader)
            assert [event["text"] for event in latest["events"] if event["event"] == "user_message"] == (
                [] if second_recorded else ["same message"]
            )
            page = history.build(key, limit=10, session_messages_loader=cross_loader)
            users = [event for event in page["events"] if event["event"] == "user_message"]
            assert [user["text"] for user in users] == ["original question", "same message", "same message"]
            assert [user["provenance"]["session_message"]["message_id"] for user in users[1:]] == [
                "message-0", "message-1",
            ]
            prompts = history.prompts(key, session_messages_loader=cross_loader)
            assert [prompt["id"] for prompt in prompts] == [user["projection_id"] for user in users]
            assert [prompt["answerPreview"] for prompt in prompts] == ["original answer", "answer 1" if grouped else "answer 0", "answer 1"]
            assert [prompt["inputId"] for prompt in prompts] == ["user:original", *input_ids]
            revision = history.revision(key)
            history.append(key, {"event": "user", "text": "same message", "session_message": provenance[0], "input_id": input_ids[0]})
            assert history.revision(key) == revision
            assert history.build(key, limit=10, session_messages_loader=cross_loader) == page
            assert history.build(key, limit=1, session_messages_loader=cross_loader) == latest

    # Indexed backfill preserves unique-in-suffix matching.
    for with_anchor in (False, True):
        transcript._PROMPT_SNAPSHOTS.clear()
        key = f"websocket:repeated-answers-{with_anchor}"
        answers = ["same answer", "anchor answer", "same answer"] if with_anchor else ["same answer"] * 2
        messages = []
        for position, answer in enumerate(answers):
            user = {"role": "user", "content": f"question {position}", "webui_turn_id": f"input-{position}"}
            messages.extend([user, {"role": "assistant", "content": answer}])
            if position < len(answers) - 1:
                history.append(key, {"event": "user", "text": user["content"], "turn_id": user["webui_turn_id"]})
            history.append(key, {"event": "message", "text": answer})
            history.append(key, {"event": "turn_end"})
        prompts = history.prompts(key, session_messages_loader=lambda msgs=messages: msgs)
        assert len(prompts) == (len(answers) if with_anchor else 1)
        page = history.build(key, limit=1, session_messages=messages)
        users = [event for event in page["events"] if event["event"] == "user_message"]
        assert [user["text"] for user in users] == (["question 2"] if with_anchor else [])
        if with_anchor:
            assert users[0]["projection_id"] == prompts[-1]["id"]

    # A grouped answer can stand for multiple inputs absent from display history.
    transcript._PROMPT_SNAPSHOTS.clear()
    key = "websocket:missing-grouped-inputs"
    ids = ["session-message:first", "session-message:second"]
    messages = [
        {"role": "user", "content": "first", "input_id": ids[0]},
        {"role": "user", "content": "second", "input_id": ids[1]},
        {"role": "assistant", "content": "shared answer"},
    ]
    history.append(key, {"event": "message", "text": "shared answer", "response_input_ids": ids})
    history.append(key, {"event": "turn_end"})
    page = history.build(key, limit=1, session_messages_loader=lambda: messages)
    users = [event for event in page["events"] if event["event"] == "user_message"]
    assert [event["text"] for event in users] == ["first", "second"]
    prompts = history.prompts(key, session_messages_loader=lambda: messages)
    assert [prompt["inputId"] for prompt in prompts] == ids
    assert [prompt["id"] for prompt in prompts] == [event["projection_id"] for event in users]


@pytest.mark.asyncio
async def test_navigation_http_routes_auth_validators_and_canonical_timestamps(tmp_path, monkeypatch):
    auth = [("Authorization", "Bearer test-token")]
    headers = Headers(auth)

    # Public routes enforce auth, ETag 304 revalidation, cursor validation, and legacy reads.
    case_dir = tmp_path / "public_routes"
    async with _isolated_sessions(case_dir, monkeypatch) as (manager, _mp):
        gateway = _build_gateway(manager, case_dir)
        path = "/api/sessions/websocket%3Atest/webui-thread"
        denied = await gateway.http._dispatch_session_routes(Request(path + "/prompts", Headers()), path + "/prompts")
        assert denied.status_code == 401
        transcript.append_transcript_object("websocket:test", {"event": "user", "chat_id": "test", "text": "hello"}, sessions=manager)
        response = await gateway.http._dispatch_session_routes(Request(path + "/prompts", headers), path + "/prompts")
        prompt = json.loads(response.body)["prompts"][0]
        revision = json.loads(response.body)["revision"]
        revalidate = Headers([*auth, ("If-None-Match", f'"{revision}"')])
        unchanged = await gateway.http._dispatch_session_routes(Request(path + "/prompts", revalidate), path + "/prompts")
        assert unchanged.status_code == 304 and not unchanged.body
        denied = await gateway.http._dispatch_session_routes(
            Request(path + "/prompts", Headers([("If-None-Match", f'"{revision}"')])), path + "/prompts",
        )
        assert denied.status_code == 401
        current = await gateway.http._dispatch_session_routes(Request(path + "?after=" + prompt["cursor"], headers), path)
        legacy = await gateway.http._dispatch_session_routes(Request(path + "?direction=latest&limit=40", headers), path)
        assert current.status_code == legacy.status_code == 200
        assert json.loads(current.body)["events"] == json.loads(legacy.body)["events"]
        invalid = await gateway.http._dispatch_session_routes(Request(path + "?after=bad", headers), path)
        assert invalid.status_code == 400
        assert "webui.prompt-navigation.v1" in webui_contract()["capabilities"]

    # Recovered public index and page validators include canonical timestamps and react to updates.
    case_dir = tmp_path / "canonical_revision"
    async with _isolated_sessions(case_dir, monkeypatch) as (manager, _mp):
        key = "websocket:canonical-revision"
        session = manager.get_or_create(key)
        admission = InboundMessage(channel="websocket", sender_id="user", chat_id="canonical-revision", content="guidance")
        metadata = input_history_metadata(admission)
        instant = datetime.fromtimestamp(admission.timestamp.timestamp(), UTC)
        assert datetime.fromisoformat(metadata["timestamp"]) == instant
        session.messages = [
            {"role": "user", "content": admission.content, "webui_turn_id": "input", **metadata},
            {"role": "assistant", "content": "answer"},
        ]
        manager.save(session)
        for event in ({"event": "message", "text": "answer"}, {"event": "turn_end"}):
            transcript.append_transcript_object(key, event, sessions=manager)
        gateway = _build_gateway(manager, case_dir)
        base = "/api/sessions/websocket%3Acanonical-revision/webui-thread"
        initial = {}
        for route in (base, base + "/prompts"):
            response = await gateway.http._dispatch_session_routes(Request(route, headers), route)
            assert response.status_code == 200
            initial[route] = response
            unchanged = await gateway.http._dispatch_session_routes(
                Request(route, Headers([*auth, ("If-None-Match", response.headers["ETag"])])), route,
            )
            assert unchanged.status_code == 304
        events = json.loads(initial[base].body)["events"]
        user = next(event for event in events if event["event"] == "user_message")
        assert user["created_at_ms"] == int(instant.timestamp() * 1000)
        session = await manager.state.get(key)
        session.messages[0]["timestamp"] = "2026-06-02T10:01:00+00:00"
        await manager.state.finish_turn(session)
        changed = {}
        for route, previous in initial.items():
            request_path = route + "?since=" + json.loads(previous.body)["revision"]
            response = await gateway.http._dispatch_session_routes(
                Request(request_path, Headers([*auth, ("If-None-Match", previous.headers["ETag"])])), route,
            )
            assert response.status_code == 200
            assert response.headers["ETag"] != previous.headers["ETag"]
            changed[route] = json.loads(response.body)
        user = next(event for event in changed[base]["events"] if event["event"] == "user_message")
        prompt = changed[base + "/prompts"]["prompts"][0]
        assert user["created_at_ms"] == prompt["createdAt"] == 1780394460000
        assert user["projection_id"] == prompt["id"]
        assert prompt["id"] == json.loads(initial[base + "/prompts"].body)["prompts"][0]["id"]


@pytest.mark.asyncio
async def test_cached_history_routes_and_canonical_change_race_consistency(tmp_path, monkeypatch):
    auth = [("Authorization", "Bearer test-token")]
    headers = Headers(auth)

    # Cached history routes skip replay and canonical reads (both complete and missing-user sessions).
    for missing_user in (False, True):
        transcript._PROMPT_SNAPSHOTS.clear()
        case_dir = tmp_path / f"cached_{missing_user}"
        async with _isolated_sessions(case_dir, monkeypatch) as (manager, mp):
            key = "websocket:cached-history"
            session = manager.get_or_create(key)
            manager.save(session)
            for i in range(3):
                session.messages.extend([
                    {"role": "user", "content": f"question {i}", "webui_turn_id": f"input-{i}"},
                    {"role": "assistant", "content": f"answer {i}"},
                ])
                if not missing_user or i < 2:
                    transcript.append_transcript_object(
                        key, {"event": "user", "text": f"question {i}", "turn_id": f"input-{i}"}, sessions=manager,
                    )
                transcript.append_transcript_object(key, {"event": "message", "text": f"answer {i}"}, sessions=manager)
                transcript.append_transcript_object(key, {"event": "turn_end"}, sessions=manager)
            manager.save(session)
            gateway = _build_gateway(manager, case_dir)
            base = "/api/sessions/websocket%3Acached-history/webui-thread"
            initial = {}
            for route in (base + "?direction=latest&limit=2", base + "/prompts"):
                response = await gateway.http._dispatch_session_routes(Request(route, headers), route.split("?")[0])
                assert response.status_code == 200
                initial[route] = response
            prompts = json.loads(initial[base + "/prompts"].body)
            assert len(prompts["prompts"]) == 3

            def unexpected_work(*args, **kwargs):
                pytest.fail("unchanged history was rebuilt")

            mp.setattr(transcript, "_build_prompt_view", unexpected_work)
            mp.setattr("nanobot.session.display_history.HistoryReader.navigation", unexpected_work)
            mp.setattr(manager, "read_session_file", unexpected_work)
            mp.setattr("nanobot.webui.ws_http.build_webui_thread_response", unexpected_work)
            for route, previous in initial.items():
                conditional = route + ("&" if "?" in route else "?") + "since=" + json.loads(previous.body)["revision"]
                response = await gateway.http._dispatch_session_routes(
                    Request(conditional, Headers([*auth, ("If-None-Match", previous.headers["ETag"])])),
                    route.split("?")[0],
                )
                assert response.status_code == 304 and not response.body
            for suffix in ("", "?since=" + prompts["revision"]):
                response = await gateway.http._dispatch_session_routes(
                    Request(base + "/prompts" + suffix, headers), base + "/prompts",
                )
                assert response.status_code == 200
                data = json.loads(response.body)
                assert data["prompts"] == ([] if suffix else prompts["prompts"])
                assert data["replaceFrom"] == (3 if suffix else 0)
            transcript._PROMPT_SNAPSHOTS.clear()
            for route, previous in initial.items():
                response = await gateway.http._dispatch_session_routes(
                    Request(route, Headers([*auth, ("If-None-Match", previous.headers["ETag"])])),
                    route.split("?")[0],
                )
                assert response.status_code == 304 and not response.body

    # Concurrent canonical session modification during recovery keeps consistent snapshots on both endpoints.
    for idx, endpoint in enumerate(("", "/prompts")):
        transcript._PROMPT_SNAPSHOTS.clear()
        case_dir = tmp_path / f"racing_{idx}"
        async with _isolated_sessions(case_dir, monkeypatch) as (manager, mp):
            key = "websocket:racing-history"
            session = manager.get_or_create(key)
            session.messages = [
                {"role": "user", "content": "question", "timestamp": "2026-06-02T10:00:00+00:00"},
                {"role": "assistant", "content": "answer"},
            ]
            manager.save(session)
            for event in ({"event": "message", "text": "answer"}, {"event": "turn_end"}):
                transcript.append_transcript_object(key, event, sessions=manager)
            gateway = _build_gateway(manager, case_dir)
            original_read = manager.read_session_file
            external = SessionManager(case_dir)
            changed = False

            def read_and_commit(session_key, orig=original_read, ext=external):
                nonlocal changed
                data = orig(session_key)
                if not changed:
                    changed = True
                    update = ext.get_or_create(session_key)
                    update.messages[0]["timestamp"] = "2026-06-02T10:01:00+00:00"
                    ext.save(update)
                return data

            mp.setattr(manager, "read_session_file", read_and_commit)
            route = "/api/sessions/websocket%3Aracing-history/webui-thread" + endpoint
            mixed = await gateway.http._dispatch_session_routes(Request(route, headers), route)
            assert changed and mixed.status_code == 200
            assert mixed.headers["ETag"] and json.loads(mixed.body)["revision"]
            current = await gateway.http._dispatch_session_routes(Request(route, headers), route)
            assert current.status_code == 200 and current.headers["ETag"] != mixed.headers["ETag"]
            data = json.loads(current.body)
            if endpoint:
                assert data["prompts"][0]["createdAt"] == 1780394460000
            else:
                user = next(event for event in data["events"] if event["event"] == "user_message")
                assert user["created_at_ms"] == 1780394460000
