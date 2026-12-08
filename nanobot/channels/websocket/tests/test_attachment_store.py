import asyncio
import base64
import io
import os
import re
import time
from pathlib import Path

import pytest
from PIL import Image

from nanobot.channels.websocket.attachment_policy import MAX_VIDEO_BYTES, AttachmentIngressLimits
from nanobot.channels.websocket.attachment_store import AttachmentStore, AttachmentUploadError
from nanobot.session.manager import SessionManager
from nanobot.utils.image_dimensions import read_image_dimensions
from nanobot.utils.media_decode import save_base64_data_url


async def chunks(raw: bytes):
    for offset in range(0, len(raw), 65536):
        yield raw[offset:offset + 65536]


async def upload(store, raw=b"attachment", owner="owner", mime="image/png", **kwargs):
    return await store.upload(chunks(raw), owner=owner, mime=mime, size=len(raw), **kwargs)


async def test_upload_layout_orientation_and_session_persistence(tmp_path):
    # Records EXIF-oriented dimensions before commit.
    orient_dir = tmp_path / "orient"
    orient_dir.mkdir()
    store = AttachmentStore(orient_dir)
    raw_img = io.BytesIO()
    exif = Image.Exif()
    exif[274] = 6
    Image.new("RGB", (19, 37)).save(raw_img, format="JPEG", exif=exif)
    ref = await upload(store, raw_img.getvalue(), mime="image/jpeg")
    path, = store.commit([ref], owner="owner")
    assert read_image_dimensions(Path(path)) == (37, 19)

    # Binary larger than WebSocket limit preserves layout and survives store.clear() after commit.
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

    # Document and video filename layouts match legacy save_base64_data_url behavior.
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

    # Committed paths persist as session media metadata without leaking upload references.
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
    # Ownership, unknown, duplicate, and traversal refs fail atomically without consuming valid refs.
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

    # Batch size and count limit rejections leave all references retryable and clearable.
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
    # Metadata rejections fail before consuming the request body stream.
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

    # Oversized video rejection explains exact byte and MiB limit before reading body.
    video_dir = tmp_path / "video_limit"
    video_dir.mkdir()
    with pytest.raises(AttachmentUploadError) as error:
        await AttachmentStore(video_dir).upload(
            unread(), owner="owner", mime="video/mp4", size=MAX_VIDEO_BYTES + 1,
        )
    assert "20 MiB" in str(error.value)
    assert "20,971,521" in str(error.value)
    assert not list(video_dir.iterdir())

    # Body length mismatch (too long or too short) cleans file and releases capacity.
    for size, raw in [(4, b"12345"), (6, b"12345")]:
        case_dir = tmp_path / f"length_{size}"
        case_dir.mkdir()
        case_store = AttachmentStore(case_dir, max_pending=1, max_pending_bytes=6)
        with pytest.raises(AttachmentUploadError):
            await case_store.upload(chunks(raw), owner="owner", mime="image/png", size=size)
        assert not [path for path in case_dir.rglob("*") if path.is_file()], size
        assert await upload(case_store, b"123456")


async def test_upload_inflight_cancellation_and_timeouts(tmp_path):
    # In-flight upload reserves capacity and releases it cleanly upon cancellation.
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

    # Overall upload timeout cleans partial upload.
    timeout_dir = tmp_path / "timeout"
    timeout_dir.mkdir()
    timeout_store = AttachmentStore(timeout_dir, upload_timeout=0.01)

    async def partial_stall():
        yield b"1"
        await asyncio.Event().wait()

    with pytest.raises(TimeoutError):
        await timeout_store.upload(partial_stall(), owner="owner", mime="image/png", size=2)
    assert not [path for path in timeout_dir.rglob("*") if path.is_file()]

    # Progressing upload can outlast idle timeout.
    progress_dir = tmp_path / "progress"
    progress_dir.mkdir()
    progress_store = AttachmentStore(progress_dir, upload_timeout=1, upload_idle_timeout=.1)

    async def steady():
        for _ in range(3):
            await asyncio.sleep(.05)
            yield b"x"

    ref = await progress_store.upload(steady(), owner="owner", mime="image/png", size=3)
    assert Path(progress_store.commit([ref], owner="owner")[0]).read_bytes() == b"xxx"

    # Stalled upload hits idle timeout and releases file and capacity.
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

    # TTL expiry prunes staged files while preserving committed files.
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

    # Restart prunes expired crash-journal remnants without touching committed media.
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

    # Owner disconnect releases staged capacity while preserving commits.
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

    # Colliding with an existing committed/external file never unlinks it.
    existing_dir = tmp_path / "existing"
    existing_dir.mkdir()
    existing = existing_dir / "existing.png"
    existing.write_bytes(b"keep")
    with monkeypatch.context() as mp:
        mp.setattr(module, "media_destination", lambda *args, **kwargs: existing)
        with pytest.raises(FileExistsError):
            await upload(AttachmentStore(existing_dir))
    assert existing.read_bytes() == b"keep"

    # Colliding with another upload preserves both the file and its crash marker.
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
