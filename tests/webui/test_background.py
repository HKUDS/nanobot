from __future__ import annotations

import asyncio
import io
import json
import threading
from types import SimpleNamespace

import pytest
from PIL import Image
from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.attachment_store import AttachmentStore
from nanobot.webui.background import save_background
from nanobot.webui.inbound_commands import WebUICommandRouter
from nanobot.webui.ws_http import GatewayHTTPHandler


def image_bytes(fmt="PNG"):
    out = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(out, fmt)
    return out.getvalue()


def test_background_image_validation_and_formats(tmp_path):
    # 1. Rejects unsafe/mismatched images without replacing existing background
    reject_dir = tmp_path / "reject"
    reject_dir.mkdir()
    source = reject_dir / "source"
    source.write_bytes(image_bytes())
    directory = reject_dir / "webui"
    save_background(directory, source, "image/png")
    existing = (directory / "background.png").read_bytes()
    source.write_bytes(b"<svg onload='alert(1)'/>")
    with pytest.raises(ValueError):
        save_background(directory, source, "image/png")
    source.write_bytes(image_bytes("JPEG"))
    with pytest.raises(ValueError):
        save_background(directory, source, "image/png")
    assert (directory / "background.png").read_bytes() == existing

    # 2. Accepts typical large phone photo dimensions
    phone_dir = tmp_path / "phone"
    phone_dir.mkdir()
    data = io.BytesIO()
    Image.new("RGB", (6000, 4000), "red").save(data, "JPEG")
    save_background(phone_dir, data.getvalue(), "image/jpeg")
    with Image.open(phone_dir / "background.png") as saved:
        assert saved.size == (6000, 4000)

    # 3. Preserves EXIF photo orientation and palette transparency
    orient_dir = tmp_path / "orient"
    orient_dir.mkdir()
    photo = Image.new("RGB", (3, 2), "red")
    exif = photo.getexif()
    exif[274] = 6
    data = io.BytesIO()
    photo.save(data, "JPEG", exif=exif)
    save_background(orient_dir, data.getvalue(), "image/jpeg")
    with Image.open(orient_dir / "background.png") as saved:
        assert saved.size == (2, 3)

    palette = Image.new("P", (2, 2), 0)
    data = io.BytesIO()
    palette.save(data, "PNG", transparency=0)
    save_background(orient_dir, data.getvalue(), "image/png")
    with Image.open(orient_dir / "background.png") as saved:
        assert saved.convert("RGBA").getpixel((0, 0))[3] == 0


async def test_background_http_upload_and_style_persistence(tmp_path, monkeypatch):
    from nanobot.webui.background import load_background_style, save_background_style

    # 1. Background auth, owner enforcement, staged upload, and delete
    upload_dir = tmp_path / "upload"
    upload_dir.mkdir()
    store = AttachmentStore(upload_dir / "staging")
    body = image_bytes("JPEG")

    async def chunks():
        yield body

    reference = await store.upload(chunks(), owner="alice", mime="image/jpeg", size=len(body))
    handler = GatewayHTTPHandler.__new__(GatewayHTTPHandler)
    handler.bus = MessageBus()
    handler.settings = SimpleNamespace(config=SimpleNamespace(path=upload_dir / "config.json"))
    handler.tokens = SimpleNamespace(
        check_api_token=lambda request: request.headers.get("Authorization") == "Bearer valid"
    )
    router = WebUICommandRouter.__new__(WebUICommandRouter)
    router._background_lock = asyncio.Lock()
    router._http_router = handler
    router._uploads = SimpleNamespace(store=store, owner=lambda connection: connection)
    router.request_locks = {}
    path = "/api/settings/background"
    request = Request(path, Headers())
    assert (await handler._dispatch_resolved(None, request, path)).status_code == 401
    request.headers["Authorization"] = "Bearer valid"
    assert (await handler._dispatch_resolved(None, request, path)).status_code == 404
    assert (await router.execute_webui_request("bob", "background.update", {"reference": reference})).status == 400
    assert (await router.execute_webui_request("alice", "background.update", {"reference": reference})).result == {"ok": True}
    result = await handler._dispatch_resolved(None, request, path)
    assert result.status_code == 200
    assert result.headers["Content-Type"] == "image/png"
    assert result.headers["Cache-Control"] == "no-store"
    assert bytes(result.body).startswith(b"\x89PNG")
    assert (await router.execute_webui_request("alice", "background.update", {"reference": reference})).status == 400
    assert (await router.execute_webui_request("alice", "background.delete", {})).result == {"ok": True}
    assert (await handler._dispatch_resolved(None, request, path)).status_code == 404

    # 2. Background style persistence, legacy migration, validation, and corruption fallback
    style_dir = tmp_path / "style"
    style_dir.mkdir()
    handler = GatewayHTTPHandler.__new__(GatewayHTTPHandler)
    handler.bus = MessageBus()
    handler.settings = SimpleNamespace(config=SimpleNamespace(path=style_dir / "config.json"))
    handler.tokens = SimpleNamespace(
        check_api_token=lambda request: request.headers.get("Authorization") == "Bearer valid"
    )
    router = WebUICommandRouter.__new__(WebUICommandRouter)
    router._background_lock = asyncio.Lock()
    router._http_router = handler
    router.request_locks = {}
    path = "/api/settings/background-style"
    request = Request(path, Headers())
    assert (await handler._dispatch_resolved(None, request, path)).status_code == 401
    request.headers["Authorization"] = "Bearer valid"

    async def get_style():
        response = await handler._dispatch_resolved(None, request, path)
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        return json.loads(response.body)

    assert await get_style() == {"blur": 5, "veil": 88}
    style_file = style_dir / "webui" / "background-style"
    style_file.parent.mkdir()
    for legacy, expected in (
        ("plugin.v2-soft", 5),
        ('{"filter":"old","blur":13}', 13),
        ('{"filter":"old"}', 5),
        ('{"blur":0}', 0),
    ):
        style_file.write_text(legacy, encoding="ascii")
        assert await get_style() == {"blur": expected, "veil": 88}
    style_file.write_text('{"blur":7,"veil":42,"tileWidth":-1}', encoding="ascii")
    assert await get_style() == {"blur": 7, "veil": 42}
    for width in (16, 96, 512):
        payload = {"blur": 7, "veil": 42, "tileWidth": width}
        assert (await router.execute_webui_request("alice", "background.style", payload)).result == {"ok": True}
        assert await get_style() == payload
    # Omitting the width switches back to cover without replacing the image.
    for blur, veil in ((0, 0), (20, 100), (7, 42)):
        assert (await router.execute_webui_request(
            "alice", "background.style", {"blur": blur, "veil": veil}
        )).result == {"ok": True}
        assert await get_style() == {"blur": blur, "veil": veil}
        assert json.loads(style_file.read_text()) == {"blur": blur, "veil": veil}
    saved = style_file.read_bytes()
    for field, invalid_values in (
        ("blur", (None, True, False, -1, 21, 1.0, "5", [], {})),
        ("veil", (None, True, False, -1, 101, 1.0, "88", [], {})),
        ("tileWidth", (True, False, 0, 15, 513, 96.5, "96", [], {})),
    ):
        for invalid in invalid_values:
            payload = {"blur": 7, "veil": 42, field: invalid}
            assert (await router.execute_webui_request("alice", "background.style", payload)).status == 400
    for payload in ({}, {"blur": 7}, {"veil": 42}):
        assert (await router.execute_webui_request("alice", "background.style", payload)).status == 400
    assert style_file.read_bytes() == saved
    assert (await router.execute_webui_request("alice", "background.delete", {})).result == {"ok": True}
    assert await get_style() == {"blur": 7, "veil": 42}
    for corrupt in (
        b"not json",
        b"\xff",
        b"{}",
        b'{"filter":"x","blur":true}',
        b'{"filter":"x","blur":21}',
    ):
        style_file.write_bytes(corrupt)
        assert await get_style() == {"blur": 5, "veil": 88}
    for invalid in (True, False, -1, 101, 1.0, "88"):
        style_file.write_text(json.dumps({"blur": 13, "veil": invalid}))
        assert await get_style() == {"blur": 13, "veil": 88}

    # 3. Failed atomic replace preserves previous style and cleans temp files
    replace_dir = tmp_path / "replace"
    replace_dir.mkdir()
    save_background_style(replace_dir, 3, 30)

    def fail_replace(*args):
        raise OSError("replacement failed")

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.background.os.replace", fail_replace)
        with pytest.raises(OSError):
            save_background_style(replace_dir, 19, 90)
    assert load_background_style(replace_dir) == {"blur": 3, "veil": 30}
    assert sorted(p.name for p in replace_dir.iterdir()) == ["background-style"]


async def test_background_worker_concurrency_cancellation_and_retry(tmp_path, monkeypatch):
    from nanobot.runtime_admission import RuntimeBusyError
    from nanobot.webui import background

    def make_router(base_dir, *, store, bus=None):
        router = WebUICommandRouter.__new__(WebUICommandRouter)
        router._background_lock = asyncio.Lock()
        router._http_router = SimpleNamespace(
            bus=bus or MessageBus(),
            settings=SimpleNamespace(config=SimpleNamespace(path=base_dir / "config.json")),
        )
        router._uploads = SimpleNamespace(store=store, owner=lambda connection: connection)
        router.request_locks = {}
        return router

    # 1. Worker cancellation survives client disconnect and completes staged read/cleanup
    dir1 = tmp_path / "disconnect"
    dir1.mkdir()
    store = AttachmentStore(dir1 / "staging")
    body = image_bytes()

    async def chunks1():
        yield body

    ref = await store.upload(chunks1(), owner="alice", mime="image/png", size=len(body))
    router = make_router(dir1, store=store)
    staged_path = store.inspect([ref], owner="alice")[0].path
    started, release = threading.Event(), threading.Event()
    original_open = type(staged_path).open
    event_loop_thread = threading.get_ident()

    def slow_read(path, mode="r", *args, **kwargs):
        if path == staged_path and mode == "rb":
            assert threading.get_ident() != event_loop_thread
            started.set()
            assert release.wait(5)
        return original_open(path, mode, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(type(staged_path), "open", slow_read)
        task = asyncio.create_task(router.execute_webui_request("alice", "background.update", {"reference": ref}))
        assert await asyncio.to_thread(started.wait, 3)
        # Disconnect cannot remove the staged source even before the worker opens it.
        store.discard_owner("alice")
        assert staged_path.exists()
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert (dir1 / "webui" / "background.png").exists()
    assert not staged_path.exists()

    # 2. Worker failure releases upload slot for retry
    dir2 = tmp_path / "worker_fail"
    dir2.mkdir()
    store = AttachmentStore(dir2 / "staging", max_pending=1)
    body2 = image_bytes()

    async def chunks2():
        yield body2

    ref = await store.upload(chunks2(), owner="alice", mime="image/png", size=len(body2))
    router = make_router(dir2, store=store)

    def fail(*args):
        raise OSError("disk failure")

    with monkeypatch.context() as mp:
        mp.setattr(background, "save_background", fail)
        result = await router.execute_webui_request("alice", "background.update", {"reference": ref})
        assert result.status == 500
    retry = await store.upload(chunks2(), owner="alice", mime="image/png", size=len(body2))
    assert (await router.execute_webui_request("alice", "background.update", {"reference": retry})).result == {"ok": True}
    assert (dir2 / "webui" / "background.png").exists()

    # 3. Invalid image payload releases upload slot for retry
    dir3 = tmp_path / "invalid_retry"
    dir3.mkdir()
    store = AttachmentStore(dir3 / "staging", max_pending=1)
    body3 = b"not an image"

    async def chunks3():
        yield body3

    router = make_router(dir3, store=store)
    ref = await store.upload(chunks3(), owner="alice", mime="image/png", size=len(body3))
    assert (await router.execute_webui_request("alice", "background.update", {"reference": ref})).status == 400
    body3 = image_bytes()
    retry = await store.upload(chunks3(), owner="alice", mime="image/png", size=len(body3))
    assert (await router.execute_webui_request("alice", "background.update", {"reference": retry})).result == {"ok": True}
    assert (dir3 / "webui" / "background.png").exists()

    # 4. Queued waiter cancelled while lock held does not overwrite or delete
    dir4 = tmp_path / "waiter_cancel"
    dir4.mkdir()
    store = AttachmentStore(dir4 / "staging")
    body4 = image_bytes()

    async def chunks4():
        yield body4

    ref = await store.upload(chunks4(), owner="alice", mime="image/png", size=len(body4))
    bus = MessageBus()
    router = make_router(dir4, store=store, bus=bus)
    started, release = threading.Event(), threading.Event()
    original = background.save_background

    def slow(*args):
        started.set()
        assert release.wait(5)
        original(*args)

    with monkeypatch.context() as mp:
        mp.setattr(background, "save_background", slow)
        first = asyncio.create_task(router.execute_webui_request("alice", "background.update", {"reference": ref}))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            with pytest.raises(RuntimeBusyError), bus.admission.pause_if_idle(lambda: False):
                pass
            second = asyncio.create_task(router.execute_webui_request("bob", "background.delete", {}))
            await asyncio.sleep(0)
            second.cancel()
            with pytest.raises(asyncio.CancelledError):
                await second
        finally:
            release.set()
            await first
    assert (dir4 / "webui" / "background.png").exists()
