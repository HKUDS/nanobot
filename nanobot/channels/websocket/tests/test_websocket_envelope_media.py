from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from nanobot.channels.websocket.runtime import (
    WebSocketChannel,
    WebSocketConfig,
)
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META
from nanobot.session import webui_turns as wth
from nanobot.session.manager import SessionManager
from nanobot.session.session_handles import SessionHandleResolver
from nanobot.webui.gateway_services import build_gateway_services


def _make_channel(
    session_manager: SessionManager | None = None, *, workspace: Path | None = None, restricted: bool = False,
) -> WebSocketChannel:
    bus = MagicMock()
    bus.publish_inbound = AsyncMock()
    cfg = {"enabled": True, "allowFrom": ["*"], "websocketRequiresToken": False}
    parsed = WebSocketConfig.model_validate(cfg)
    gateway = build_gateway_services(
        config=parsed,
        bus=bus,
        session_manager=session_manager,
        static_dist_path=None,
        workspace_path=workspace or Path.cwd(),
        default_restrict_to_workspace=restricted,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    channel = WebSocketChannel(cfg, bus, gateway=gateway)
    channel._handle_message = AsyncMock()  # type: ignore[method-assign]
    return channel


def _reset_turn_state() -> None:
    wth._WEBSOCKET_ACTIVE_TURNS.clear()
    wth._WEBSOCKET_TURN_WALL_STARTED_AT.clear()
    wth._WEBSOCKET_TURN_IDS.clear()
    wth._WEBSOCKET_TURN_OWNERS.clear()


@pytest.fixture(autouse=True)
def isolate_websocket_turn_state() -> None:
    _reset_turn_state()
    yield
    _reset_turn_state()


@pytest.mark.asyncio
async def test_config_limits_text_dispatch_acceptance_and_policy_errors(tmp_path, monkeypatch) -> None:
    # max_message_bytes transport guard
    assert WebSocketConfig().max_message_bytes == 36 * 1024 * 1024
    assert WebSocketConfig(max_message_bytes=1048576).max_message_bytes == 1048576
    with pytest.raises(Exception):
        WebSocketConfig(max_message_bytes=41_943_040 + 1)

    # Message without media is backward compatible and does not scan upload staging
    ch_text = _make_channel()
    conn = AsyncMock()
    with monkeypatch.context() as mp:
        mp.setattr(ch_text.gateway.uploads.store, "prune", lambda: pytest.fail("text send scanned upload staging"))
        await ch_text._dispatch_envelope(conn, "client-1", {"type": "message", "chat_id": "abc123", "content": "hello"})
    ch_text._handle_message.assert_awaited_once()
    call = ch_text._handle_message.call_args
    assert call.kwargs["chat_id"] == "abc123"
    assert call.kwargs["content"] == "hello"
    assert call.kwargs["media"] is None

    # WebUI message acceptance echoes turn_id
    _reset_turn_state()
    ch_accept = _make_channel()
    conn_accept = AsyncMock()
    await ch_accept._dispatch_envelope(
        conn_accept,
        "client-1",
        {"type": "message", "chat_id": "abc123", "content": "hello", "webui": True, "turn_id": "turn-accepted"},
    )
    ch_accept._handle_message.assert_awaited_once()
    assert json.loads(conn_accept.send.await_args.args[0]) == {
        "event": "message_accepted",
        "chat_id": "abc123",
        "turn_id": "turn-accepted",
        "starts_turn": True,
        "active_turn_id": "turn-accepted",
        "started_at": wth.websocket_turn_wall_started_at("abc123"),
    }

    # Text policy limit rejected independently of transport limit
    _reset_turn_state()
    ch_pol = _make_channel()
    conn_pol = AsyncMock()
    await ch_pol._dispatch_envelope(
        conn_pol,
        "client-1",
        {"type": "message", "chat_id": "abc123", "content": "你" * 22_000, "turn_id": "turn-text-policy"},
    )
    ch_pol._handle_message.assert_not_awaited()
    assert json.loads(conn_pol.send.call_args[0][0]) == {
        "event": "error",
        "chat_id": "abc123",
        "detail": "message_rejected",
        "reason": "text_too_large",
        "turn_id": "turn-text-policy",
    }

    # Malformed media shapes and invalid/empty text rejections
    ch_bad = _make_channel()
    with patch("nanobot.webui.media_gateway.get_media_dir", return_value=tmp_path):
        conn_shape = AsyncMock()
        await ch_bad._dispatch_envelope(
            conn_shape, "client-1",
            {"type": "message", "chat_id": "abc123", "content": "huh", "media": ["data:image/png;base64,XXXX"]},
        )
        assert json.loads(conn_shape.send.call_args[0][0])["reason"] == "malformed"

    conn_nonlist = AsyncMock()
    await ch_bad._dispatch_envelope(
        conn_nonlist, "client-1",
        {"type": "message", "chat_id": "abc123", "content": "huh", "media": "not-a-list"},
    )
    nonlist_err = json.loads(conn_nonlist.send.call_args[0][0])
    assert nonlist_err["detail"] == "attachment_rejected" and nonlist_err["reason"] == "malformed"

    for bad_content in ("   ", 42):
        conn_empty = AsyncMock()
        await ch_bad._dispatch_envelope(
            conn_empty, "client-1", {"type": "message", "chat_id": "abc123", "content": bad_content},
        )
        assert json.loads(conn_empty.send.call_args[0][0])["detail"] == "missing content"

    ch_bad._handle_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_message_forwards_cli_apps_and_verified_session_mentions(tmp_path) -> None:
    # CLI app attachments normalized
    ch_cli = _make_channel()
    await ch_cli._dispatch_envelope(AsyncMock(), "client-1", {
        "type": "message",
        "chat_id": "abc123",
        "content": "please use @drawio",
        "webui": True,
        "cli_apps": [
            {
                "name": "DrawIO",
                "display_name": "Draw.io",
                "category": "diagram",
                "entry_point": "cli-anything-drawio",
                "logo_url": "https://example.invalid/drawio.svg",
                "brand_color": "#F08705",
            },
            {"name": "bad name", "entry_point": "nope"},
        ],
    })
    ch_cli._handle_message.assert_awaited_once()
    cli_meta = ch_cli._handle_message.call_args.kwargs["metadata"]
    assert cli_meta["webui"] is True
    assert cli_meta["cli_apps"] == [{
        "name": "drawio",
        "display_name": "Draw.io",
        "category": "diagram",
        "entry_point": "cli-anything-drawio",
        "logo_url": "https://example.invalid/drawio.svg",
        "brand_color": "#F08705",
    }]

    # Verified session mentions
    _reset_turn_state()
    manager = SessionManager(tmp_path)
    target = manager.get_or_create("websocket:pricing")
    target.metadata["title"] = "Pricing"
    target.add_message("user", "Discuss cloud storage")
    manager.save(target)
    ch_mem = _make_channel(manager)
    conn = AsyncMock()
    ch_mem._webui_connections.add(conn)
    await ch_mem._dispatch_envelope(conn, "client-1", {
        "type": "message",
        "chat_id": "current",
        "content": "Use @pricing",
        "webui": True,
        "session_mentions": [{
            "name": "pricing",
            "session_key": "websocket:pricing",
            "title": "Untrusted title",
        }],
    })
    ch_mem._handle_message.assert_awaited_once()
    meta = ch_mem._handle_message.call_args.kwargs["metadata"]
    handle = await SessionHandleResolver(manager).ahandle_for_session("websocket:pricing")
    assert handle is not None
    assert meta["session_mentions"] == [{
        **handle.public_payload(),
        "session_key": "websocket:pricing",
        "title": "Pricing",
    }]
    [block] = meta[RUNTIME_CONTEXT_INPUT_META]
    assert block.source == "session_mentions"
    assert "websocket:pricing" in block.content


@pytest.mark.asyncio
async def test_reference_attachments_projection_and_mixed_video_retry_retention(tmp_path, monkeypatch) -> None:
    # Reference attachments projected to other attached clients
    proj_dir = tmp_path / "proj"
    proj_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: proj_dir)
        channel = _make_channel()
        origin, peer = AsyncMock(), AsyncMock()
        owner = channel.gateway.uploads.issue(origin)["token"]
        channel._attach(origin, "reference-chat")
        channel._attach(peer, "reference-chat")
        channel._webui_connections.add(origin)

        async def img_body():
            yield b"image"

        reference = await channel.gateway.uploads.store.upload(
            img_body(), owner=owner, mime="image/png", size=5,
        )
        await channel._dispatch_envelope(origin, "client", {
            "type": "message",
            "chat_id": "reference-chat",
            "content": "",
            "webui": True,
            "turn_id": "reference-turn",
            "media": [{"reference": reference, "name": "shot.png"}],
        })
        channel._handle_message.assert_awaited_once()
        assert Path(channel._handle_message.call_args.kwargs["media"][0]).read_bytes() == b"image"
        payload = json.loads(peer.send.await_args.args[0])
        assert payload["event"] == "user_message"
        assert payload["media_urls"][0]["name"] == "shot.png"
        assert payload["media_urls"][0]["url"].startswith("/api/media/")
        assert reference not in str(payload)
        accepted = json.loads(origin.send.await_args.args[0])
        assert accepted["event"] == "message_accepted"
        assert accepted["media_urls"] == payload["media_urls"]

    # Mixed local and uploaded video limit keeps upload for retry
    _reset_turn_state()
    mix_dir = tmp_path / "mixed"
    mix_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: mix_dir / "data")
        source = mix_dir / "local.webm"
        source.write_bytes(b"video")
        ch_mix = _make_channel(workspace=mix_dir, restricted=True)
        conn = AsyncMock()
        owner = ch_mix.gateway.uploads.issue(conn)["token"]

        async def vid_body():
            yield b"upload"

        ref = await ch_mix.gateway.uploads.store.upload(vid_body(), owner=owner, mime="video/mp4", size=6)
        await ch_mix._dispatch_envelope(conn, "client", {
            "type": "message",
            "chat_id": "mixed-local",
            "content": "retained",
            "media": [{"path": str(source)}, {"reference": ref}],
        })
        assert json.loads(conn.send.await_args.args[0])["detail"] == "attachment_rejected"
        assert ch_mix.gateway.uploads.store.resolve([ref], owner=owner)
        assert source.exists()
        ch_mix._handle_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_local_reference_inspection_large_files_and_temp_chat_disposal(tmp_path, monkeypatch) -> None:
    from nanobot.channels.websocket.attachment_policy import AttachmentIngressLimits

    # Local reference inspection, send recheck, and no staging
    insp_dir = tmp_path / "inspect"
    insp_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: insp_dir / "data")
        workspace = insp_dir / "project"
        workspace.mkdir()
        source = workspace / "clip #100%.mp4"
        source.write_bytes(b"\0video")
        ch = _make_channel(workspace=workspace, restricted=True)
        conn = AsyncMock()
        ch._webui_connections.add(conn)

        async def inspect(path: str):
            conn.send.reset_mock()
            await ch._dispatch_envelope(conn, "client", {
                "type": "webui_request",
                "request_id": "inspect",
                "action": "attachment.inspect",
                "payload": {"chat_id": "local-chat", "path": path},
            })
            return json.loads(conn.send.await_args.args[0])

        result = await inspect(source.name)
        assert result["ok"] is True
        local = result["result"]
        assert (local["path"], local["size"], local["kind"]) == (str(source), 6, "video")
        assert ch.gateway.uploads.store._entries == {}
        assert not list(ch.gateway.uploads.store.media_dir.glob("*"))
        assert ch._commands.request_operations == {}

        for invalid in ("missing.mp4", str(workspace), str(insp_dir / "outside.mp4")):
            assert (await inspect(invalid))["ok"] is False

        message = {
            "type": "message",
            "chat_id": "local-chat",
            "content": "keep my text",
            "webui": True,
            "turn_id": "local-turn",
            "media": [{"path": local["path"]}],
        }
        source.unlink()
        await ch._dispatch_envelope(conn, "client", message)
        assert json.loads(conn.send.await_args.args[0])["detail"] == "attachment_rejected"
        ch._handle_message.assert_not_awaited()
        source.write_bytes(b"latest video")
        await ch._dispatch_envelope(conn, "client", message)
        ch._handle_message.assert_awaited_once()
        assert ch._handle_message.await_args.kwargs["media"] == [str(source)]
        assert ch._handle_message.await_args.kwargs["metadata"]["local_media_paths"] == [str(source)]
        assert source.read_bytes() == b"latest video"
        assert not list(ch.gateway.uploads.store.media_dir.glob("*"))

    # Temporary chat disposal never deletes borrowed source
    _reset_turn_state()
    temp_dir = tmp_path / "temp_chat"
    temp_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: temp_dir / "data")
        src = temp_dir / "original.txt"
        src.write_text("borrowed", encoding="utf-8")
        manager = SessionManager(temp_dir)
        ch_temp = _make_channel(manager, workspace=temp_dir, restricted=True)
        conn = AsyncMock()
        ch_temp._webui_connections.add(conn)
        chat_id = await ch_temp.gateway.temporary_chats.create(conn, trusted_webui=True)
        await ch_temp._dispatch_envelope(conn, "client", {
            "type": "message", "chat_id": chat_id, "content": "", "webui": True,
            "media": [{"path": str(src)}],
        })
        ch_temp._handle_message.assert_awaited_once()
        url = ch_temp.gateway.media.local_attachment_url(str(src), session_key=f"websocket:{chat_id}")
        sig, payload = url.split("/")[-2:]
        assert ch_temp.gateway.http._handle_media_fetch(sig, payload).status_code == 200
        ch_temp.gateway.uploads.store.discard_owner(ch_temp.gateway.uploads.owner(conn))
        ch_temp.gateway.uploads.store.prune()
        await ch_temp.gateway.temporary_chats.discard(conn, chat_id)
        assert ch_temp.gateway.http._handle_media_fetch(sig, payload).status_code == 404
        assert src.read_text(encoding="utf-8") == "borrowed"

    # Large local files and upload share count but not byte budget
    _reset_turn_state()
    large_dir = tmp_path / "large"
    large_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.paths.get_data_dir", lambda: large_dir / "data")
        sources = [large_dir / "large.mp4", large_dir / "large.pdf"]
        for s in sources:
            with s.open("wb") as output:
                output.truncate(64 * 1024 * 1024 + 1)
        ch_large = _make_channel(workspace=large_dir, restricted=True)
        ch_large.gateway.uploads.store.limits = AttachmentIngressLimits(max_file_bytes=8, max_total_bytes=8)
        conn = AsyncMock()
        owner = ch_large.gateway.uploads.issue(conn)["token"]

        async def up_body():
            yield b"uploaded"

        ref = await ch_large.gateway.uploads.store.upload(up_body(), owner=owner, mime="image/png", size=8)
        uploaded = ch_large.gateway.uploads.store.resolve([ref], owner=owner)[0]
        await ch_large._dispatch_envelope(conn, "client", {
            "type": "message",
            "chat_id": "large-local",
            "content": "read references",
            "media": [{"path": str(sources[0])}, {"reference": ref}, {"path": str(sources[1])}],
        })
        ch_large._handle_message.assert_awaited_once()
        assert ch_large._handle_message.await_args.kwargs["media"] == [str(sources[0]), uploaded, str(sources[1])]
        assert ch_large._handle_message.await_args.kwargs["metadata"]["local_media_paths"] == [str(s) for s in sources]
        assert all(s.stat().st_size == 64 * 1024 * 1024 + 1 for s in sources)
        assert [p for p in ch_large.gateway.uploads.store.media_dir.iterdir() if p.is_file()] == [Path(uploaded)]


@pytest.mark.asyncio
async def test_deleted_local_attachment_scope_never_reverts_to_default(tmp_path, monkeypatch) -> None:
    from nanobot.security.workspace_access import default_workspace_scope

    for persisted in (False, True):
        _reset_turn_state()
        case_dir = tmp_path / f"persisted_{persisted}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.paths.get_data_dir", lambda: case_dir / "data")
            project = case_dir / "nested"
            project.mkdir()
            source = case_dir / "original.txt"
            source.write_text("borrowed", encoding="utf-8")
            manager = SessionManager(case_dir)
            channel = _make_channel(manager, workspace=case_dir, restricted=True)
            workspaces = channel.gateway.workspaces
            key = "websocket:scoped-media"
            await workspaces.stage_scope("scoped-media", default_workspace_scope(project, False))
            if persisted:
                await workspaces.persist_scope("scoped-media", default_workspace_scope(project, False))
            url = channel.gateway.media.local_attachment_url(str(source), session_key=key)
            sig, payload = url.split("/")[-2:]

            def fetch(ch=channel, s=sig, p=payload):
                return ch.gateway.http._handle_media_fetch(s, p)

            assert bytes(fetch().body) == b"borrowed"
            await workspaces.stage_scope("scoped-media", default_workspace_scope(project, True))
            assert fetch().status_code == 403
            workspaces.discard_draft_scope(key)
            await manager.state.delete(key)
            assert fetch().status_code == 404
            assert source.read_text(encoding="utf-8") == "borrowed"
