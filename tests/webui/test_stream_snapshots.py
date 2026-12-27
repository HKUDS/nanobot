import json
import sqlite3
import time
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import urlsplit

import pytest
from PIL import Image
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ProgressEvent, TurnEndEvent
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.security.workspace_access import default_workspace_scope
from nanobot.session.manager import SessionManager
from nanobot.webui import transcript
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.metadata import WEBUI_TURN_METADATA_KEY


def _gateway(history, tmp_path, monkeypatch):
    def media_dir(channel=None):
        path = tmp_path / "media" / (channel or "")
        path.mkdir(parents=True, exist_ok=True)
        return path

    monkeypatch.setattr("nanobot.webui.media_gateway.get_media_dir", media_dir)
    monkeypatch.setattr("nanobot.webui.gateway_services.get_media_dir", media_dir)
    bus = MessageBus()
    gateway = build_gateway_services(
        config=WebSocketConfig(), bus=bus, session_manager=history.sessions,
        static_dist_path=None, workspace_path=tmp_path, config_path=tmp_path / "config.json",
        default_restrict_to_workspace=False, runtime_model_name=None,
        runtime_surface="browser", runtime_capabilities_overrides=None,
    )
    channel = WebSocketChannel({"enabled": True, "allowFrom": ["*"], "streaming": True}, bus, gateway=gateway)
    return gateway, channel


async def _http_thread(gateway, chat_id, query=""):
    gateway.tokens.api_tokens["test-token"] = time.monotonic() + 60
    headers = Headers([("Authorization", "Bearer test-token")])
    path = f"/api/sessions/websocket%3A{chat_id}/webui-thread"
    response = await gateway.http._dispatch_session_routes(Request(path + query, headers), path)
    assert response.status_code == 200
    return json.loads(response.body)


def _frames(ws):
    return [json.loads(call.args[0]) for call in ws.send.await_args_list]


def _stored_records(sessions):
    with closing(sqlite3.connect(sessions.sessions_dir / "sessions.sqlite3")) as db:
        return db.execute("SELECT session_key, turn_ordinal, position, record FROM history_entries ORDER BY session_key, turn_ordinal, position").fetchall()


@pytest.mark.asyncio
async def test_desktop_document_resolves_the_original_not_the_download(history, tmp_path, monkeypatch):
    monkeypatch.setenv("NANOBOT_DESKTOP_DOCUMENTS", "1")
    gateway, channel = _gateway(history, tmp_path, monkeypatch)
    gateway.http.config.token_issue_secret = "desktop-test"
    source = tmp_path / "花城 广州.pptx"
    source.write_bytes(b"slides")
    ws = AsyncMock()
    channel._attach(ws, "slides")
    metadata = await history.metadata("slides", {WEBUI_TURN_METADATA_KEY: "turn-one"})
    await gateway.transcripts.append_user_message("slides", "slides", metadata=metadata)
    await channel.send(OutboundMessage(
        channel="websocket", chat_id="slides", content="ready", media=[str(source)], metadata=metadata,
    ))
    live = next(event for event in _frames(ws) if event["event"] == "message")
    replay = next(event for event in (await _http_thread(gateway, "slides"))["events"] if event["event"] == "message")
    stored = next(e for e in history.read("websocket:slides") if e["event"] == "message")
    assert "document" not in stored["media_urls"][0]

    async def resolve(ticket, *, secret="desktop-test", peer="127.0.0.1", duplicate=False):
        headers = Headers({"Host": "127.0.0.1", "X-Nanobot-Auth": secret, "X-Nanobot-Document": ticket})
        if duplicate:
            headers["X-Nanobot-Auth"] = secret
        request = Request("/api/webui/local-document", headers)
        return await gateway.http.dispatch(SimpleNamespace(remote_address=(peer, 2345)), request)

    for event in (live, replay):
        item, = event["media_urls"]
        assert str(source) not in json.dumps(item, ensure_ascii=False)
        ticket = item["document"]
        response = await resolve(ticket)
        assert response.status_code == 200
        assert json.loads(response.body) == {"path": str(source.resolve())}
        assert "no-store" in response.headers["Cache-Control"]
    assert (await resolve(ticket, secret="wrong")).status_code == 401
    assert (await resolve(ticket, secret="erroné")).status_code == 401
    assert (await resolve(ticket, duplicate=True)).status_code == 401
    assert (await resolve(ticket, peer="192.0.2.1")).status_code == 403
    assert (await resolve("invalid")).status_code == 404
    with monkeypatch.context() as patch:
        other = default_workspace_scope(tmp_path / "other", False)
        patch.setattr(gateway.workspaces, "existing_scope_for_session_key", lambda _: other)
        assert (await resolve(ticket)).status_code == 404
    async def replay_item(owner, limit):
        page = await _http_thread(owner, "slides", f"?limit={limit}")
        return next(e for e in page["events"] if e["event"] == "message")["media_urls"][0]

    restarted, _ = _gateway(history, tmp_path, monkeypatch)
    fresh = await replay_item(restarted, 9)
    assert fresh["document"] != ticket
    assert restarted.media.resolve_document(
        fresh["document"], restarted.workspaces.existing_scope_for_session_key,
    ) == source.resolve()
    source.write_bytes(b"edited in place")
    assert (await resolve(ticket)).status_code == 404
    source.rename(tmp_path / "original.pptx")
    source.write_bytes(b"not the original")
    assert (await resolve(ticket)).status_code == 404
    for owner, limit in ((gateway, 10), (restarted, 11)):
        saved = await replay_item(owner, limit)
        assert "document" not in saved
        sig, payload = saved["url"].split("/")[-2:]
        assert bytes(owner.media.serve_signed_media(sig, payload).body) == b"slides"
    source.unlink()
    assert (await resolve(ticket)).status_code == 404
    saved = await replay_item(gateway, 12)
    assert "document" not in saved
    sig, payload = saved["url"].split("/")[-2:]
    assert bytes(gateway.media.serve_signed_media(sig, payload).body) == b"slides"
    snapshot, = (tmp_path / "media" / "websocket").glob("*.pptx")
    snapshot.unlink()
    source.write_bytes(b"different file")
    assert await replay_item(gateway, 13) == {"kind": "file", "name": source.name, "url": ""}


@pytest.mark.asyncio
async def test_desktop_document_outside_project_is_download_only(history, tmp_path, monkeypatch):
    monkeypatch.setenv("NANOBOT_DESKTOP_DOCUMENTS", "1")
    project = tmp_path / "project"
    project.mkdir()
    gateway, channel = _gateway(history, project, monkeypatch)
    source = tmp_path / "outside.pdf"
    source.write_bytes(b"report")
    ws = AsyncMock()
    channel._attach(ws, "report")
    metadata = await history.metadata("report", {WEBUI_TURN_METADATA_KEY: "report"})
    await gateway.transcripts.append_user_message("report", "report", metadata=metadata)
    await channel.send(OutboundMessage(
        channel="websocket", chat_id="report", content="done", media=[str(source)], metadata=metadata,
    ))
    for events in (_frames(ws), (await _http_thread(gateway, "report"))["events"]):
        item, = next(e for e in events if e["event"] == "message")["media_urls"]
        assert "document" not in item
        sig, payload = item["url"].split("/")[-2:]
        assert bytes(gateway.media.serve_signed_media(sig, payload).body) == b"report"


@pytest.mark.asyncio
async def test_inline_image_and_attachment_share_a_sized_url_live_and_in_history(history, tmp_path, monkeypatch):
    source = tmp_path / "plot.png"
    Image.new("RGB", (13, 7)).save(source)
    gateway, channel = _gateway(history, tmp_path, monkeypatch)
    project = tmp_path / "project"
    project.mkdir()
    await gateway.workspaces.persist_scope("images", default_workspace_scope(project, False))
    ws = AsyncMock()
    channel._attach(ws, "images")
    metadata = await history.metadata("images", {WEBUI_TURN_METADATA_KEY: "turn-one"})
    await gateway.transcripts.append_user_message("images", "draw it", metadata=metadata)
    await channel.send(OutboundMessage(
        channel="websocket", chat_id="images", content=f"![plot](<{source.as_posix()}>)",
        media=[str(source)], metadata=metadata,
    ))

    live = next(event for event in _frames(ws) if event["event"] == "message")
    thread = await _http_thread(gateway, "images")
    assert thread["workspace_scope"]["project_path"] == str(project.resolve())
    replay = next(event for event in thread["events"] if event["event"] == "message")
    url = live["media_urls"][0]["url"]
    assert urlsplit(url).fragment == "nb-size=13x7"
    assert replay["media_urls"][0]["url"] == url
    assert live["text"] == replay["text"] == f"![plot]({url})"


@pytest.mark.asyncio
@pytest.mark.parametrize("restricted", [False, True])
async def test_inline_images_follow_chat_access_live_and_on_replay(history, tmp_path, monkeypatch, restricted):
    gateway, channel = _gateway(history, tmp_path / "workspace", monkeypatch)
    project = tmp_path / "project"
    screenshot = project / ".worktrees" / "preview" / "before.png"
    screenshot.parent.mkdir(parents=True)
    outside = tmp_path / "after.png"
    Image.new("RGB", (13, 7)).save(screenshot)
    Image.new("RGB", (8, 4)).save(outside)
    await gateway.workspaces.persist_scope("images", default_workspace_scope(project, restricted))
    ws = AsyncMock()
    channel._attach(ws, "images")
    metadata = await history.metadata("images", {WEBUI_TURN_METADATA_KEY: "turn-one"})
    await gateway.transcripts.append_user_message("images", "compare", metadata=metadata)
    table = (
        "| Before | After |\n|---|---|\n"
        f"| ![before](<{screenshot.as_posix()}>) | ![after](<sandbox:{outside.as_posix()}>) |"
    )
    await channel.send(OutboundMessage(channel="websocket", chat_id="images", content=table, metadata=metadata))
    live = next(event["text"] for event in _frames(ws) if event["event"] == "message")
    assert "![before](/api/media/" in live and "#nb-size=13x7)" in live
    if restricted:
        assert f"![after](<sandbox:{outside.as_posix()}>)" in live
    else:
        assert "![after](/api/media/" in live and "#nb-size=8x4)" in live
    assert history.read("websocket:images")[-1]["text"] == table
    replay = await _http_thread(gateway, "images")
    assert next(event["text"] for event in replay["events"] if event["event"] == "message") == live


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix, folder", [("", "media/generated"), ("sandbox:", "media/generated"), ("", "../plots")])
async def test_stream_images_are_signed_before_following_text_without_rewriting_examples(
    history, tmp_path, monkeypatch, prefix, folder,
):
    workspace = tmp_path / "workspace"
    gateway, channel = _gateway(history, workspace, monkeypatch)
    source = (workspace / folder / "plot (1).png").resolve()
    source.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (13, 7)).save(source)
    ws = AsyncMock()
    channel._attach(ws, "images")
    metadata = await history.metadata("images", {WEBUI_TURN_METADATA_KEY: "turn-one"})
    await gateway.transcripts.append_user_message("images", "draw it", metadata=metadata)

    def live_text():
        return "".join(frame["text"] for frame in _frames(ws) if frame["event"] == "delta")

    destination = prefix + source.as_posix()
    image = f"![plot](<{destination}>)"
    signed = gateway.media.rewrite_local_markdown_images(f"![plot](<{source.as_posix()}>)", session_key="websocket:images")
    assert signed.startswith("![plot](/api/media/")
    for part in ("Before !", "[plot]", "(<", destination):
        await channel.send_delta("images", part, metadata, stream_id="answer")
    assert live_text() == "Before ![plot]("
    tab = AsyncMock()
    channel._webui_connections.add(tab)
    await channel._dispatch_envelope(tab, "browser", {"type": "attach", "chat_id": "images", "include_streams": True})
    await channel.send_delta("images", ">)", metadata, stream_id="answer")
    assert live_text() == "Before " + signed
    assert "".join(frame["text"] for frame in _frames(tab) if frame["event"] == "delta") == live_text()

    examples = f"\n\n```md\n{image}\n```\n\n![remote](https://example.com/plot.png)\n\n"
    await channel.send_delta("images", examples + image + " ![plot", metadata, stream_id="answer")
    await channel.send_delta("images", f'](<{destination}> "plot (1)', metadata, stream_id="answer")
    await channel.send_delta("images", '")', metadata, stream_id="answer")
    await channel.send_delta("images", " After", metadata, stream_id="answer")
    assert live_text() == f'Before {signed}{examples}{signed} {signed[:-1]} "plot (1)") After'
    await channel.send_delta("images", "", metadata, stream_id="answer", stream_end=True)
    assert _frames(ws)[-1]["text"] == live_text()
    assert history.read("websocket:images")[-1]["text"] == f'Before {image}{examples}{image} {image[:-1]} "plot (1)") After'
    replay = await _http_thread(gateway, "images")
    assert next(event["text"] for event in replay["events"] if event["event"] == "stream_end") == live_text()


@pytest.mark.asyncio
async def test_signed_snapshots_survive_http_pagination_and_restart_without_rewriting_history(history, tmp_path, monkeypatch):
    Image.new("RGB", (18, 5)).save(tmp_path / "diagram.png")
    gateway, channel = _gateway(history, tmp_path, monkeypatch)
    project = tmp_path / "project"
    project.mkdir()
    Image.new("RGB", (3, 2)).save(project / "diagram.png")
    await gateway.workspaces.persist_scope("snapshots", default_workspace_scope(project, False))
    ws = AsyncMock()
    channel._attach(ws, "snapshots")
    metadata = await history.metadata("snapshots", {WEBUI_TURN_METADATA_KEY: "turn-one"})

    async def delta(text, stream="primary", **kwargs):
        await channel.send_delta("snapshots", text, metadata, stream_id=stream, **kwargs)

    await gateway.transcripts.append_user_message("snapshots", "draw it", metadata=metadata)
    await delta("![plot](diagram")
    await channel.send(OutboundMessage(channel="websocket", chat_id="snapshots", content="tool()",
                                      event=ProgressEvent(content="tool()"), metadata=metadata))
    await channel.send_reasoning_delta("snapshots", "thinking", metadata, stream_id="primary")
    await delta(".png)")
    # The browser renders the image as soon as the closing parenthesis arrives.
    live_image = "".join(frame["text"] for frame in _frames(ws) if frame["event"] == "delta")
    assert live_image.startswith("![plot](/api/media/") and live_image.endswith("#nb-size=18x5)")

    await channel.send_delta("elsewhere", "different chat", metadata, stream_id="primary")
    tab = AsyncMock()
    channel._webui_connections.add(tab)
    attach = {"type": "attach", "chat_id": "snapshots", "include_streams": True}
    await channel._dispatch_envelope(tab, "browser", attach)
    snapshots = [frame for frame in _frames(tab) if "text_from_seq" in frame]
    assert [(s["event"], s["text"], s["text_from_seq"], s["turn_seq"]) for s in snapshots] == [
        ("delta", live_image, 2, 5), ("reasoning_delta", "thinking", 4, 4),
    ]
    assert all(s["turn_id"] == "turn-one" and s["stream_id"] == "primary" for s in snapshots)
    assert not any("text_from_seq" in frame for frame in _frames(ws))
    assert not any(row["event"] in {"delta", "reasoning_delta"} for row in history.read("websocket:snapshots"))
    await delta("unrelated", stream="other")
    await delta("", stream_end=True, resuming=True, merge_next=True)
    await delta(" more")
    await delta("", stream_end=True)
    await channel.send_reasoning_end("snapshots", metadata, stream_id="primary")
    await delta("", stream="other", stream_end=True)
    await channel.send(OutboundMessage(channel="websocket", chat_id="snapshots", content="",
                                      event=TurnEndEvent(), metadata=metadata))

    tab.send.reset_mock()
    await channel._dispatch_envelope(tab, "browser", attach)
    assert not any("text_from_seq" in frame for frame in _frames(tab))
    live = _frames(ws)
    frames = [frame for frame in live if frame["event"] == "delta"]
    first, second, _ = [frame for frame in live if frame["event"] == "stream_end"]
    assert "".join(frame["text"] for frame in frames if frame["stream_id"] == "primary") == live_image + " more"
    assert first["text"] == live_image and second["text"] == live_image + " more"
    stored = history.read("websocket:snapshots")
    ends = [row for row in stored if row["event"] == "stream_end"]
    assert [row["text"] for row in ends] == ["![plot](diagram.png)", "![plot](diagram.png) more", "unrelated"]
    reasoning = next(row for row in stored if row["event"] == "reasoning_end")
    assert reasoning["text"] == "thinking"
    assert [row["text_from_seq"] for row in ends] == [frames[0]["turn_seq"], frames[0]["turn_seq"], frames[2]["turn_seq"]]
    assert reasoning["text_from_seq"] == next(frame["turn_seq"] for frame in live if frame["event"] == "reasoning_delta")
    assert all(row["event"] not in {"delta", "reasoning_delta"} for row in stored)
    records = _stored_records(history.sessions)
    assert "/api/media/" not in json.dumps(records)
    complete = await _http_thread(gateway, "snapshots")
    projected = [event for event in complete["events"] if event["event"] == "stream_end"]
    assert [(event["stream_id"], event["turn_seq"]) for event in projected] == [
        (row["stream_id"], row["turn_seq"]) for row in ends
    ]
    assert [event["text"] for event in projected] == [first["text"], second["text"], "unrelated"]

    def check_image(owner, text):
        url = text.removeprefix("![plot](").removesuffix(")")
        parsed = urlsplit(url)
        assert parsed.fragment == "nb-size=18x5"
        _, _, _, signature, payload = parsed.path.split("/")
        response = owner.media.serve_signed_media(signature, payload)
        assert response.status_code == 200
        assert response.body == (tmp_path / "diagram.png").read_bytes()
        return url

    signed_url = check_image(gateway, first["text"])

    monkeypatch.setattr(transcript, "_MAX_TRANSCRIPT_PAGE_RECORDS", 2)

    async def all_pages(owner):
        pages = [await _http_thread(owner, "snapshots")]
        while pages[-1]["page"]["has_more_before"]:
            pages.append(await _http_thread(owner, "snapshots", "?before=" + pages[-1]["page"]["before_cursor"]))
            assert len(pages) <= len(stored)
        pages.reverse()
        ranges = [page["page"]["record_range"] for page in pages]
        assert ranges[0]["start"] == 0 and ranges[-1]["end"] == len(stored)
        assert all(left["end"] == right["start"] for left, right in zip(ranges, ranges[1:]))
        assert pages[-1]["completed_turn_ids"] == ["turn-one"]
        return pages, [event for page in pages for event in page["events"]]

    pages, events = await all_pages(gateway)
    assert events == complete["events"]
    assert _stored_records(history.sessions) == records
    await history.sessions.state.aclose()
    restarted_sessions = SessionManager(tmp_path)
    try:
        restarted, _ = _gateway(SimpleNamespace(sessions=restarted_sessions), tmp_path, monkeypatch)
        restarted_pages, replay = await all_pages(restarted)
        assert [page["page"] for page in restarted_pages] == [page["page"] for page in pages]
        new_url = check_image(restarted, next(e["text"] for e in replay if e["event"] == "stream_end"))
        assert new_url != signed_url
        assert replay == [
            {**e, "text": e["text"].replace(signed_url, new_url)} if e["event"] == "stream_end" else e
            for e in events
        ]
        assert _stored_records(restarted_sessions) == records
    finally:
        await restarted_sessions.state.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("reasoning", [False, True])
async def test_snapshot_coverage_follows_buffer_resets_after_a_failed_append(history, tmp_path, monkeypatch, reasoning):
    gateway, channel = _gateway(history, tmp_path, monkeypatch)
    ws = AsyncMock()
    channel._attach(ws, "reset")
    metadata = await history.metadata("reset", {WEBUI_TURN_METADATA_KEY: "turn-reset"})

    async def chunk(text):
        if reasoning:
            await channel.send_reasoning_delta("reset", text, metadata)
        else:
            await channel.send_delta("reset", text, metadata)

    async def end():
        if reasoning:
            await channel.send_reasoning_end("reset", metadata)
        else:
            await channel.send_delta("reset", "", metadata, stream_end=True)

    await chunk("not persisted")
    with monkeypatch.context() as patch:
        patch.setattr(gateway.transcripts, "append", AsyncMock(return_value=False))
        await end()
    await chunk("next buffer")
    await end()
    frames = _frames(ws)
    snapshot = history.read("websocket:reset")[0]
    assert snapshot["text"] == "next buffer"
    assert snapshot["text_from_seq"] == frames[2]["turn_seq"] > frames[1]["turn_seq"]
    assert frames[3]["text_from_seq"] == snapshot["text_from_seq"]
