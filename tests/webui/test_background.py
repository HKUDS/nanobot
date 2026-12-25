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

    phone_dir = tmp_path / "phone"
    phone_dir.mkdir()
    data = io.BytesIO()
    Image.new("RGB", (6000, 4000), "red").save(data, "JPEG")
    save_background(phone_dir, data.getvalue(), "image/jpeg")
    with Image.open(phone_dir / "background.png") as saved:
        assert saved.size == (6000, 4000)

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


async def test_used_backgrounds_can_be_chosen_again_and_deleted(tmp_path):
    from nanobot.webui.background import MAX_USED

    def picture(color):
        out = io.BytesIO()
        Image.new("RGB", (40, 30), color).save(out, "PNG")
        return out.getvalue()

    handler = GatewayHTTPHandler.__new__(GatewayHTTPHandler)
    handler.bus = MessageBus()
    handler.settings = SimpleNamespace(config=SimpleNamespace(path=tmp_path / "config.json"))
    handler.tokens = SimpleNamespace(
        check_api_token=lambda request: request.headers.get("Authorization") == "Bearer valid"
    )
    router = WebUICommandRouter.__new__(WebUICommandRouter)
    router._background_lock = asyncio.Lock()
    router._http_router = handler
    router.request_locks = {}
    directory = tmp_path / "webui"
    path = "/api/settings/backgrounds"

    async def get(path):
        return await handler._dispatch_resolved(None, Request(path, Headers({"Authorization": "Bearer valid"})), path)

    async def images():
        return json.loads((await get(path)).body)["images"]

    async def act(action, **payload):
        return await router.execute_webui_request("alice", f"background.{action}", payload)

    def color():
        with Image.open(directory / "background.png") as image:
            return image.getpixel((0, 0))

    assert (await handler._dispatch_resolved(None, Request(path, Headers()), path)).status_code == 401
    assert await images() == []

    # An image from before others were kept has no preview yet.
    directory.mkdir()
    (directory / "background.png").write_bytes(picture("red"))
    [red] = await images()
    assert red["current"] is True
    preview = await get(f"{path}/{red['id']}")
    assert preview.status_code == 200
    assert preview.headers["Content-Type"] == "image/webp"

    save_background(directory, picture("blue"), "image/png")
    blue, kept = await images()
    assert blue["current"] is True and kept == {"id": red["id"], "current": False}
    assert (await get(f"{path}/{blue['id']}")).status_code == 200

    # Choosing keeps the order, and nothing is lost on the way.
    assert (await act("choose", id=red["id"])).result == {"ok": True}
    assert color() == (255, 0, 0)
    assert await images() == [
        {"id": blue["id"], "current": False}, {"id": red["id"], "current": True},
    ]
    assert (await act("choose", id=red["id"])).result == {"ok": True}

    # The same image again is not a second one.
    save_background(directory, picture("blue"), "image/png")
    assert [image["id"] for image in await images()] == [blue["id"], red["id"]]

    for bad in (None, 7, "", "../background", "0" * 32):
        assert (await act("choose", id=bad)).status == 400
    for bad in (7, "../background-style"):
        assert (await act("delete", id=bad)).status == 400
    assert (await get(f"{path}/../background")).status_code == 404
    assert (await get(f"{path}/{'0' * 32}")).status_code == 404
    assert color() == (0, 0, 255)

    assert (await act("delete", id=red["id"])).result == {"ok": True}
    assert [image["id"] for image in await images()] == [blue["id"]]
    assert (await act("delete", id=blue["id"])).result == {"ok": True}
    assert await images() == []
    assert not (directory / "background.png").exists()
    assert list((directory / "backgrounds").iterdir()) == []

    for shade in range(MAX_USED + 2):
        save_background(directory, picture((shade, 0, 0)), "image/png")
    assert len(await images()) == MAX_USED
    assert color() == (MAX_USED + 1, 0, 0)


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
