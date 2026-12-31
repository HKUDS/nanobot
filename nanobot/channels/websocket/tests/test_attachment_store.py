import asyncio
import base64
import io
import os
import re
import time
from pathlib import Path
from unittest.mock import Mock
from urllib.parse import urlsplit

import pytest
from PIL import Image
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.channels.websocket.attachment_policy import MAX_VIDEO_BYTES, AttachmentIngressLimits
from nanobot.channels.websocket.attachment_store import AttachmentStore, AttachmentUploadError
from nanobot.security.workspace_access import default_workspace_scope
from nanobot.session.manager import SessionManager
from nanobot.utils.media_decode import save_base64_data_url
from nanobot.utils.media_metadata import read_media_dimensions, record_media_dimensions
from nanobot.webui.attachments import inspect_local_attachment
from nanobot.webui.file_preview import WebUIFilePreviewError
from nanobot.webui.media_gateway import WebUIMediaGateway


async def chunks(raw: bytes):
    for offset in range(0, len(raw), 65536):
        yield raw[offset:offset + 65536]


async def upload(store, raw=b"attachment", owner="owner", mime="image/png", **kwargs):
    return await store.upload(chunks(raw), owner=owner, mime=mime, size=len(raw), **kwargs)


async def test_webm_upload_records_video_display_dimensions(tmp_path):
    # Segment of unknown length, Tracks, TrackEntry, Video, PixelWidth and PixelHeight.
    raw = bytes.fromhex("1a45dfa3 80 18538067 ff 1654ae6b 8c ae 8a e0 88 b0 82 0280 ba 82 0168")
    store = AttachmentStore(tmp_path)
    ref = await upload(store, raw, mime="video/webm")
    path, = store.commit([ref], owner="owner")
    assert read_media_dimensions(Path(path)) == (640, 360)


async def test_upload_layout_orientation_and_session_persistence(tmp_path):
    orient_dir = tmp_path / "orient"
    orient_dir.mkdir()
    store = AttachmentStore(orient_dir)
    raw_img = io.BytesIO()
    exif = Image.Exif()
    exif[274] = 6
    Image.new("RGB", (19, 37)).save(raw_img, format="JPEG", exif=exif)
    ref = await upload(store, raw_img.getvalue(), mime="image/jpeg")
    path, = store.commit([ref], owner="owner")
    assert read_media_dimensions(Path(path)) == (37, 19)

    large_dir = tmp_path / "large"
    large_dir.mkdir()
    raw = b"x" * (1024 * 1024 + 1)
    large_store = AttachmentStore(large_dir)
    large_ref = await upload(large_store, raw)
    assert len(large_ref) < 100
    paths = large_store.resolve([large_ref], owner="owner")
    assert re.fullmatch(r"[0-9a-f]{12}\.png", Path(paths[0]).name)
    assert Path(paths[0]).read_bytes() == raw
    assert large_store.resolve([large_ref], owner="owner") == paths
    assert large_store.commit([large_ref], owner="owner") == paths
    large_store.clear()
    assert Path(paths[0]).read_bytes() == raw
    with pytest.raises(AttachmentUploadError):
        large_store.resolve([large_ref], owner="owner")

    layout_cases = [
        ("application/pdf", "../../report.pdf", r"[0-9a-f]{12}_.+\.pdf"),
        ("video/webm", "ignored.webm", r"[0-9a-f]{12}\.webm"),
        ("text/markdown", "notes.md", r"[0-9a-f]{12}_notes\.md"),
    ]
    for index, (mime, filename, pattern) in enumerate(layout_cases):
        case_dir = tmp_path / f"layout_{index}"
        case_dir.mkdir()
        case_store = AttachmentStore(case_dir)
        case_ref = await upload(case_store, mime=mime, filename=filename)
        case_path = Path(case_store.resolve([case_ref], owner="owner")[0])
        assert case_path.parent == case_dir, mime
        assert re.fullmatch(pattern, case_path.name), mime
        legacy = save_base64_data_url(
            f"data:{mime};base64," + base64.b64encode(b"attachment").decode(), case_dir,
            filename=filename if mime != "video/webm" else None,
        )
        assert legacy is not None
        assert case_path.name[12:] == Path(legacy).name[12:], mime

    media_store = AttachmentStore(tmp_path / "session_media")
    reference = await upload(media_store)
    committed_paths = media_store.commit([reference], owner="owner")
    manager = SessionManager(tmp_path / "workspace")
    session = manager.get_or_create("websocket:binary-upload")
    session.add_message("user", "look", media=committed_paths)
    manager.save(session)

    replay_manager = SessionManager(tmp_path / "workspace")
    replay = replay_manager.get_or_create("websocket:binary-upload")
    assert replay.messages[0]["media"] == committed_paths
    assert reference not in str(replay.messages)
    assert replay.get_history()[0] == {"role": "user", "content": "look"}
    media_store.clear()
    assert Path(committed_paths[0]).exists()


async def test_commit_atomicity_and_batch_limits(tmp_path):
    atomic_dir = tmp_path / "atomic"
    atomic_dir.mkdir()
    store = AttachmentStore(atomic_dir)
    ref = await upload(store)
    for references, owner in [
        ([ref], "other"),
        ([ref, "unknown"], "owner"),
        ([ref, ref], "owner"),
        (["../../file"], "owner"),
    ]:
        with pytest.raises(AttachmentUploadError):
            store.commit(references, owner=owner)
    assert len(store.resolve([ref], owner="owner")) == 1

    batch_dir = tmp_path / "batch"
    batch_dir.mkdir()
    batch_store = AttachmentStore(batch_dir, limits=AttachmentIngressLimits(
        max_count=2, max_file_bytes=10, max_total_bytes=10,
    ))
    refs = [await upload(batch_store, b"123456") for _ in range(2)]
    with pytest.raises(AttachmentUploadError, match="total"):
        batch_store.commit(refs, owner="owner")
    for item in refs:
        assert batch_store.resolve([item], owner="owner")
    videos = [await upload(batch_store, mime="video/mp4") for _ in range(2)]
    with pytest.raises(AttachmentUploadError, match="Too many"):
        batch_store.resolve(videos, owner="owner")
    batch_store.clear()
    assert not [path for path in batch_dir.rglob("*") if path.is_file()]


async def test_upload_validation_and_body_length_cleanup(tmp_path):
    meta_dir = tmp_path / "meta"
    meta_dir.mkdir()
    store = AttachmentStore(meta_dir)

    async def unread():
        pytest.fail("Rejected request body was read")
        yield b""

    for owner, mime, size in [
        ("", "image/png", 1),
        ("owner", "text/javascript", 1),
        ("owner", "image/png", 7 * 1024 * 1024),
        ("owner", "image/png", 0),
    ]:
        with pytest.raises(AttachmentUploadError):
            await store.upload(unread(), owner=owner, mime=mime, size=size)
    assert not [path for path in meta_dir.rglob("*") if path.is_file()]

    video_dir = tmp_path / "video_limit"
    video_dir.mkdir()
    with pytest.raises(AttachmentUploadError) as error:
        await AttachmentStore(video_dir).upload(
            unread(), owner="owner", mime="video/mp4", size=MAX_VIDEO_BYTES + 1,
        )
    assert "20 MiB" in str(error.value)
    assert "20,971,521" in str(error.value)
    assert not list(video_dir.iterdir())

    for size, raw in [(4, b"12345"), (6, b"12345")]:
        case_dir = tmp_path / f"length_{size}"
        case_dir.mkdir()
        case_store = AttachmentStore(case_dir, max_pending=1, max_pending_bytes=6)
        with pytest.raises(AttachmentUploadError):
            await case_store.upload(chunks(raw), owner="owner", mime="image/png", size=size)
        assert not [path for path in case_dir.rglob("*") if path.is_file()], size
        assert await upload(case_store, b"123456")


async def test_upload_inflight_cancellation_and_timeouts(tmp_path):
    cancel_dir = tmp_path / "cancel"
    cancel_dir.mkdir()
    cancel_store = AttachmentStore(cancel_dir, max_pending_bytes=10)
    entered = asyncio.Event()

    async def blocked():
        entered.set()
        await asyncio.Event().wait()
        yield b"123456"

    task = asyncio.create_task(cancel_store.upload(blocked(), owner="owner", mime="image/png", size=6))
    await entered.wait()
    with pytest.raises(AttachmentUploadError, match="storage is full"):
        await upload(cancel_store, b"12345")
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not [path for path in cancel_dir.rglob("*") if path.is_file()]
    assert await upload(cancel_store, b"1234567890")

    timeout_dir = tmp_path / "timeout"
    timeout_dir.mkdir()
    timeout_store = AttachmentStore(timeout_dir, upload_timeout=0.01)

    async def partial_stall():
        yield b"1"
        await asyncio.Event().wait()

    with pytest.raises(TimeoutError):
        await timeout_store.upload(partial_stall(), owner="owner", mime="image/png", size=2)
    assert not [path for path in timeout_dir.rglob("*") if path.is_file()]

    progress_dir = tmp_path / "progress"
    progress_dir.mkdir()
    progress_store = AttachmentStore(progress_dir, upload_timeout=1, upload_idle_timeout=.1)

    async def steady():
        for _ in range(3):
            await asyncio.sleep(.05)
            yield b"x"

    ref = await progress_store.upload(steady(), owner="owner", mime="image/png", size=3)
    assert Path(progress_store.commit([ref], owner="owner")[0]).read_bytes() == b"xxx"

    idle_dir = tmp_path / "idle"
    idle_dir.mkdir()
    idle_store = AttachmentStore(
        idle_dir, upload_timeout=1, upload_idle_timeout=.01,
        max_pending=1, max_pending_bytes=2,
    )

    async def stalled():
        yield b"x"
        await asyncio.Event().wait()

    with pytest.raises(TimeoutError):
        await idle_store.upload(stalled(), owner="owner", mime="image/png", size=2)
    assert not [path for path in idle_dir.rglob("*") if path.is_file()]
    assert await upload(idle_store, b"xx")


async def test_lifecycle_prune_restart_and_disconnect_cleanup(tmp_path, monkeypatch):
    import nanobot.channels.websocket.attachment_store as module

    expiry_dir = tmp_path / "expiry"
    expiry_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(module.time, "monotonic", lambda: 100)
        store = AttachmentStore(expiry_dir, ttl_seconds=10)
        committed = await upload(store)
        staged = await upload(store)
        keep = Path(store.commit([committed], owner="owner")[0])
        remove = Path(store.resolve([staged], owner="owner")[0])
        mp.setattr(module.time, "monotonic", lambda: 111)
        store.prune()
        assert keep.exists()
        assert not remove.exists()
        with pytest.raises(AttachmentUploadError):
            store.resolve([staged], owner="owner")

    restart_dir = tmp_path / "restart"
    restart_dir.mkdir()
    first = AttachmentStore(restart_dir)
    committed = await upload(first)
    keep = Path(first.commit([committed], owner="owner")[0])
    abandoned = await upload(first)
    remove = Path(first.resolve([abandoned], owner="owner")[0])
    marker = restart_dir / ".pending-attachments" / remove.name
    old = time.time() - first.ttl_seconds - first.upload_timeout - 1
    os.utime(marker, (old, old))
    restarted = AttachmentStore(restart_dir)
    restarted.prune()
    assert not remove.exists()
    assert not marker.exists()
    assert keep.read_bytes() == b"attachment"

    disconnect_dir = tmp_path / "disconnect"
    disconnect_dir.mkdir()
    disconnect_store = AttachmentStore(disconnect_dir, max_pending=1)
    ref = await upload(disconnect_store)
    keep = Path(disconnect_store.commit([ref], owner="owner")[0])
    ref = await upload(disconnect_store)
    remove = Path(disconnect_store.resolve([ref], owner="owner")[0])
    disconnect_store.discard_owner("owner")
    assert not remove.exists()
    assert keep.exists()
    assert await upload(disconnect_store)


async def test_filename_collision_preserves_existing_files_and_markers(tmp_path, monkeypatch):
    import nanobot.channels.websocket.attachment_store as module

    existing_dir = tmp_path / "existing"
    existing_dir.mkdir()
    existing = existing_dir / "existing.png"
    existing.write_bytes(b"keep")
    with monkeypatch.context() as mp:
        mp.setattr(module, "media_destination", lambda *args, **kwargs: existing)
        with pytest.raises(FileExistsError):
            await upload(AttachmentStore(existing_dir))
    assert existing.read_bytes() == b"keep"

    marker_dir = tmp_path / "marker"
    marker_dir.mkdir()
    store = AttachmentStore(marker_dir)
    ref = await upload(store)
    path = Path(store.resolve([ref], owner="owner")[0])
    with monkeypatch.context() as mp:
        mp.setattr(module, "media_destination", lambda *args, **kwargs: path)
        with pytest.raises(FileExistsError):
            await upload(store)
    assert (marker_dir / ".pending-attachments" / path.name).exists()
    assert path.read_bytes() == b"attachment"
    store.clear()


def test_inspect_literal_relative_path_without_reading_or_copying(tmp_path, monkeypatch):
    source = tmp_path / "clip #100%.mp4"
    source.write_bytes(b"\0video")
    monkeypatch.setattr(type(source), "read_bytes", lambda *_: pytest.fail("inspection read file body"))
    scope = default_workspace_scope(tmp_path, True)
    result = inspect_local_attachment(source.name, scope=scope, limits=AttachmentIngressLimits())
    assert result == {"path": str(source), "name": source.name, "size": 6, "mime": "video/mp4", "kind": "video"}
    assert [path for path in tmp_path.rglob("*") if path.is_file()] == [source]


@pytest.mark.parametrize("name", ["image.png", "notes.md", "document.pdf", "video.mov", "video.webm"])
def test_local_supported_formats_do_not_consume_upload_byte_limits(tmp_path, name):
    source = tmp_path / name
    size = 64 * 1024 * 1024 + 1
    with source.open("wb") as output:
        output.truncate(size)
    limits = AttachmentIngressLimits(max_file_bytes=3, max_total_bytes=3)
    assert inspect_local_attachment(name, scope=default_workspace_scope(tmp_path, True), limits=limits)["size"] == size


def test_reject_missing_directory_outside_empty_and_unreadable(tmp_path, monkeypatch):
    workspace = tmp_path / "project"
    workspace.mkdir()
    source = tmp_path / "outside.mp4"
    source.write_bytes(b"x")
    scope = default_workspace_scope(workspace, True)
    for path, status in [("missing.mp4", 404), (str(workspace), 404), (str(source), 403)]:
        with pytest.raises(WebUIFilePreviewError) as error:
            inspect_local_attachment(path, scope=scope, limits=AttachmentIngressLimits())
        assert error.value.status == status
    video = workspace / "large.mp4"
    video.touch()
    with pytest.raises(WebUIFilePreviewError, match="[Ee]mpty"):
        inspect_local_attachment(str(video), scope=scope, limits=AttachmentIngressLimits())
    monkeypatch.setattr("nanobot.webui.attachments.os.open", Mock(side_effect=PermissionError))
    with pytest.raises(WebUIFilePreviewError, match="readable"):
        inspect_local_attachment(str(video), scope=scope, limits=AttachmentIngressLimits())


def test_local_media_ranges_latest_contents_and_current_scope_without_staging(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    source = tmp_path / "original.mp4"
    source.write_bytes(b"first video")
    media = tmp_path / "media"
    gateway = WebUIMediaGateway(workspace_path=project, logger=Mock(), media_dir=lambda _: media)
    attachments = gateway.augment_transcript_user_media([str(source)], [str(source)], session_key="websocket:local")
    sig, payload = attachments[0]["url"].split("/")[-2:]
    scope = default_workspace_scope(project, False)

    def fetch(range_header=None):
        return gateway.serve_signed_media(
            sig, payload, scope_for_session=lambda _: scope,
            request=Request("/", Headers({"Range": range_header} if range_header else {})),
        )

    assert bytes(fetch().body) == b"first video"
    source.write_bytes(b"latest video")
    response = fetch("bytes=0-5")
    assert response.status_code == 206
    assert bytes(response.body) == b"latest"
    assert response.headers["Cache-Control"] == "no-store"
    assert "ETag" not in response.headers
    assert not media.exists()
    scope = default_workspace_scope(project, True)
    assert fetch().status_code == 403
    scope = default_workspace_scope(project, False)
    source.unlink()
    assert fetch().status_code == 404
    assert gateway.augment_transcript_user_media([str(source)], [str(source)], session_key="websocket:local")[0]["url"] == ""


def test_referenced_file_in_media_storage_is_not_treated_as_immutable_upload(tmp_path):
    media = tmp_path / "media"
    media.mkdir()
    source = media / "original.mp4"
    source.write_bytes(b"before")
    gateway = WebUIMediaGateway(workspace_path=tmp_path, logger=Mock(), media_dir=lambda _: media)
    attachment = gateway.augment_transcript_user_media([str(source)], [str(source)], session_key="websocket:local")[0]
    sig, payload = attachment["url"].split("/")[-2:]
    source.write_bytes(b"updated")
    response = gateway.serve_signed_media(
        sig, payload, scope_for_session=lambda _: default_workspace_scope(tmp_path, True),
    )
    assert bytes(response.body) == b"updated"
    assert response.headers["Cache-Control"] == "no-store"
    assert list(media.iterdir()) == [source]


def test_legacy_media_filename_starting_with_bracket_keeps_working(tmp_path):
    source = tmp_path / "[recording].mp4"
    source.write_bytes(b"uploaded video")
    gateway = WebUIMediaGateway(workspace_path=tmp_path, logger=Mock(), media_dir=lambda _: tmp_path)
    attachment = gateway.sign_or_stage_media_path(source)
    sig, payload = attachment["url"].split("/")[-2:]
    response = gateway.serve_signed_media(sig, payload)
    assert bytes(response.body) == b"uploaded video"


async def test_mixed_media_replay_keeps_uploaded_cache_and_borrowed_freshness(tmp_path, history):
    from nanobot.webui.transcript import WebUITranscriptRecorder
    media = tmp_path / "media"
    media.mkdir()
    uploaded = media / "upload.png"
    borrowed = media / "borrowed.png"
    Image.new("RGB", (7, 5)).save(uploaded)
    Image.new("RGB", (3, 6)).save(borrowed)
    for image in (uploaded, borrowed):
        record_media_dimensions(image)
    paths = [str(uploaded), str(borrowed)]
    metadata = {"local_media_paths": [str(borrowed)]}
    gateway = WebUIMediaGateway(workspace_path=tmp_path, logger=Mock(), media_dir=lambda _: media)

    def augment(paths, local):
        return gateway.augment_transcript_user_media(paths, local, session_key="websocket:cache")

    assert await WebUITranscriptRecorder(history.sessions).append_user_message(
        "cache", "look", media_paths=paths, metadata=await history.metadata("cache", metadata),
    )
    response = history.build("websocket:cache", session_messages=[], augment_user_media=augment)
    urls = response["events"][0]["media_urls"]
    scope = default_workspace_scope(tmp_path, True)
    assert [urlsplit(item["url"]).fragment for item in urls] == ["nb-size=7x5", ""]
    borrowed.write_bytes(b"updated")
    for attachment, expected, cache in zip(urls, [uploaded.read_bytes(), b"updated"], ["private, max-age=31536000, immutable", "no-store"], strict=True):
        sig, payload = urlsplit(attachment["url"]).path.split("/")[-2:]
        served = gateway.serve_signed_media(sig, payload, scope_for_session=lambda _: scope)
        assert bytes(served.body) == expected
        assert served.headers["Cache-Control"] == cache
    assert sorted(path.name for path in media.iterdir()) == ["borrowed.png", "upload.png"]


@pytest.mark.parametrize("role", ["assistant", "user"])
def test_replayed_media_keeps_missing_files_in_order_without_download_urls(tmp_path, monkeypatch, role):
    media = tmp_path / "media"
    media.mkdir()
    first = media / "first.json"
    missing = media / "missing.txt"
    last = media / "last.pdf"
    first.write_bytes(b'{"synthetic":true}')
    last.write_bytes(b"synthetic pdf")
    paths = [str(path) for path in (first, missing, last)]
    gateway = WebUIMediaGateway(workspace_path=tmp_path, logger=Mock(), media_dir=lambda _: media)

    def project():
        if role == "assistant":
            return gateway.augment_transcript_media(paths)
        return gateway.augment_transcript_user_media(paths, [], session_key="websocket:files")

    with monkeypatch.context() as patch:
        patch.setattr(type(first), "read_bytes", lambda *_: pytest.fail("projection read file contents"))
        attachments = project()
    assert [item["name"] for item in attachments] == ["first.json", "missing.txt", "last.pdf"]
    assert attachments[1] == {"kind": "file", "name": "missing.txt", "url": ""}
    sig, payload = attachments[0]["url"].split("/")[-2:]
    assert bytes(gateway.serve_signed_media(sig, payload).body) == b'{"synthetic":true}'
    assert attachments[2]["url"]

    last.unlink()
    refreshed = project()
    assert [item["name"] for item in refreshed] == [item["name"] for item in attachments]
    assert refreshed[2]["url"] == ""
