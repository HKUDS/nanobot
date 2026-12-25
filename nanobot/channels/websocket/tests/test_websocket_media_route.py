from __future__ import annotations

import asyncio
import hashlib
import hmac
import struct
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import quote

import pytest

from nanobot.channels.websocket.runtime import WebSocketChannel, WebSocketConfig
from nanobot.session.manager import SessionManager
from nanobot.utils.media_metadata import record_media_dimensions
from nanobot.webui.gateway_services import build_gateway_services
from nanobot.webui.media_api import (
    b64url_decode,
    b64url_encode,
    sign_media_path,
)

from .ws_test_client import InProcessHttpChannel
from .ws_test_client import http_get as _http_get

_PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n"
    b"\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"
    b"\x00\x00\x00\rIDATx\x9cc````\x00\x00\x00\x05\x00\x01\xa5\xf6E@"
    b"\x00\x00\x00\x00IEND\xaeB`\x82"
)


def _ch(
    bus: Any,
    *,
    session_manager: SessionManager | None = None,
    workspace_path: Path | None = None,
    port: int,
) -> WebSocketChannel:
    cfg = {
        "enabled": True,
        "allowFrom": ["*"],
        "host": "127.0.0.1",
        "port": port,
        "path": "/",
        "websocketRequiresToken": False,
    }
    parsed = WebSocketConfig.model_validate(cfg)
    gateway = build_gateway_services(
        config=parsed,
        bus=bus,
        session_manager=session_manager,
        static_dist_path=None,
        workspace_path=workspace_path or Path.cwd(),
        default_restrict_to_workspace=False,
        runtime_model_name=None,
        runtime_surface="browser",
        runtime_capabilities_overrides=None,
    )
    return InProcessHttpChannel(cfg, bus, gateway=gateway)


@pytest.fixture()
def bus() -> MagicMock:
    b = MagicMock()
    b.publish_inbound = AsyncMock()
    return b


def _fake_media_dir(root: Path):
    def inner(channel: str | None = None) -> Path:
        path = root / channel if channel else root
        path.mkdir(parents=True, exist_ok=True)
        return path

    return inner


def _sign_media_path(channel: WebSocketChannel, path: Path) -> str | None:
    return sign_media_path(
        path,
        secret=channel.gateway.media.secret,
        media_dir=channel.gateway.media._media_dir,
    )


def test_sign_media_path_security_and_hmac_round_trip(
    bus: MagicMock, tmp_path: Path
) -> None:
    outside_case = tmp_path / "outside_case"
    outside = outside_case / "secrets" / "cred.txt"
    outside.parent.mkdir(parents=True)
    outside.write_text("nope")
    media = outside_case / "media"
    media.mkdir()
    channel = _ch(bus, port=0)
    with patch("nanobot.webui.media_gateway.get_media_dir", return_value=media):
        assert _sign_media_path(channel, outside) is None
        assert _sign_media_path(channel, media / ".." / "secrets" / "cred.txt") is None

    round_trip_case = tmp_path / "round_trip_case"
    media = round_trip_case / "media"
    media.mkdir(parents=True)
    image = media / "a.png"
    image.write_bytes(_PNG_BYTES)
    channel = _ch(bus, port=0)
    with patch("nanobot.webui.media_gateway.get_media_dir", return_value=media):
        url = _sign_media_path(channel, image)
        record_media_dimensions(image)
        assert _sign_media_path(channel, image) == f"{url}#nb-size=1x1"
    assert url is not None
    assert url.startswith("/api/media/")
    sig, payload = url[len("/api/media/"):].split("/", 1)
    expected = hmac.new(
        channel.gateway.media.secret, payload.encode("ascii"), hashlib.sha256
    ).digest()[:16]
    assert b64url_decode(sig) == expected
    assert b64url_decode(payload).decode() == "a.png"


def test_video_staging_keeps_rotated_display_size_on_replay(bus: MagicMock, tmp_path: Path) -> None:
    def box(kind: bytes, payload: bytes) -> bytes:
        return (len(payload) + 8).to_bytes(4, "big") + kind + payload

    # A quarter-turn track matrix, followed by 16.16 fixed-point display dimensions.
    matrix = struct.pack(">9i", 0, 65536, 0, -65536, 0, 0, 0, 0, 1 << 30)
    track = box(b"tkhd", bytes(40) + matrix + struct.pack(">II", 640 << 16, 360 << 16))
    path = tmp_path / "phone.mp4"
    path.write_bytes(box(b"mdat", bytes(300000)) + box(b"moov", box(b"trak", track)))
    channel = _ch(bus, workspace_path=tmp_path, port=0)
    with patch("nanobot.webui.media_gateway.get_media_dir", side_effect=_fake_media_dir(tmp_path / "media")):
        first = channel.gateway.media.sign_or_stage_media_path(path)
        assert first and first["url"].endswith("#nb-size=360x640")
        with patch("os.open", side_effect=AssertionError("replay opened video")):
            assert channel.gateway.media.sign_or_stage_media_path(path) == first


def test_uploaded_file_is_shown_under_the_name_the_user_gave_it(
    bus: MagicMock,
    tmp_path: Path,
) -> None:
    media = tmp_path / "media"
    media.mkdir()
    uploaded = media / "c3a3e5c166a5_table.csv"
    uploaded.write_text("a,b", encoding="utf-8")
    nameless = media / "c3a3e5c166a5.png"
    nameless.write_bytes(_PNG_BYTES)
    channel = _ch(bus, workspace_path=tmp_path, port=0)
    with patch("nanobot.webui.media_api.get_media_dir", return_value=media):
        signed = channel.gateway.media.sign_or_stage_media_path(uploaded)
        other = channel.gateway.media.sign_or_stage_media_path(nameless)
        sent = channel.gateway.media.augment_transcript_user_media(
            [str(uploaded)], [], session_key="websocket:one",
        )
    assert signed and signed["name"] == "table.csv"
    assert [item["name"] for item in sent] == ["table.csv"]
    assert other and other["name"] == "c3a3e5c166a5.png"


def test_local_markdown_media_staging_rewriting_and_escape_guard(
    bus: MagicMock,
    tmp_path: Path,
) -> None:
    case_img = tmp_path / "image"
    workspace = case_img / "workspace"
    workspace.mkdir(parents=True)
    (workspace / "demo_arch.png").write_bytes(_PNG_BYTES)
    media = case_img / "media"
    channel = _ch(bus, workspace_path=workspace, port=0)
    with (
        patch("nanobot.webui.media_gateway.get_media_dir", side_effect=_fake_media_dir(media)),
        patch("nanobot.webui.media_api.record_media_dimensions", wraps=record_media_dimensions) as record,
    ):
        first = channel.gateway.media.rewrite_local_markdown_images(
            "The result:\n![Cloud Architecture Diagram](demo_arch.png)"
        )
        second = channel.gateway.media.rewrite_local_markdown_images(
            "The result:\n![Cloud Architecture Diagram](demo_arch.png)"
        )
    assert "![Cloud Architecture Diagram](/api/media/" in first
    assert first.endswith("#nb-size=1x1)")
    assert second == first
    staged, = (media / "websocket").iterdir()
    record.assert_called_once_with(staged)
    assert staged.read_bytes() == _PNG_BYTES

    generated = media / "generated" / "img_123456789abc.png"
    generated.parent.mkdir()
    generated.write_bytes(_PNG_BYTES)
    with patch("nanobot.webui.media_gateway.get_media_dir", side_effect=_fake_media_dir(media)):
        inline = channel.gateway.media.rewrite_local_markdown_images(f"![cat]({generated.as_posix()})")
    assert inline.startswith("![cat](/api/media/")

    case_mod = tmp_path / "modified"
    workspace = case_mod / "workspace"
    workspace.mkdir(parents=True)
    source = workspace / "demo_arch.png"
    source.write_bytes(_PNG_BYTES)
    media = case_mod / "media"
    channel = _ch(bus, workspace_path=workspace, port=0)
    markdown = "![Cloud Architecture Diagram](demo_arch.png)"
    with patch("nanobot.webui.media_gateway.get_media_dir", side_effect=_fake_media_dir(media)):
        first = channel.gateway.media.rewrite_local_markdown_images(markdown)
        source.write_bytes(_PNG_BYTES + b"updated")
        second = channel.gateway.media.rewrite_local_markdown_images(markdown)
    assert second != first
    assert len(list((media / "websocket").iterdir())) == 2

    case_vid = tmp_path / "video"
    workspace = case_vid / "workspace"
    workspace.mkdir(parents=True)
    video_bytes = b"fake mp4"
    (workspace / "nanobot-intro.mp4").write_bytes(video_bytes)
    media = case_vid / "media"
    channel = _ch(bus, workspace_path=workspace, port=0)
    with patch("nanobot.webui.media_gateway.get_media_dir", side_effect=_fake_media_dir(media)):
        rewritten = channel.gateway.media.rewrite_local_markdown_images(
            "The result:\n![nanobot-intro.mp4](nanobot-intro.mp4)"
        )
    assert "![nanobot-intro.mp4](/api/media/" in rewritten
    staged_videos = list((media / "websocket").iterdir())
    assert len(staged_videos) == 1
    assert staged_videos[0].read_bytes() == video_bytes

    case_esc = tmp_path / "escape"
    workspace = case_esc / "workspace"
    workspace.mkdir(parents=True)
    outside = case_esc / "outside.png"
    outside.write_bytes(_PNG_BYTES)
    (workspace / "inside.png").write_bytes(_PNG_BYTES)
    media = case_esc / "media"
    channel = _ch(bus, workspace_path=workspace, port=0)
    with patch("nanobot.webui.media_gateway.get_media_dir", side_effect=_fake_media_dir(media)):
        for destination in (
            "../outside.png",
            f"sandbox:{outside.as_posix()}",
            f"sandbox:{workspace.as_posix()}/../outside.png",
            "sandbox:inside.png",
            f"unrecognized:{workspace.as_posix()}/inside.png",
            f"sandbox://host/{workspace.as_posix().lstrip('/')}/inside.png",
        ):
            text = f"![nope](<{destination}>)"
            assert channel.gateway.media.rewrite_local_markdown_images(text) == text
    assert not (media / "websocket").exists()


def test_sandbox_markdown_image_rejects_symlink_outside_workspace(
    bus: MagicMock, tmp_path: Path, create_symlink,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "outside.png"
    outside.write_bytes(_PNG_BYTES)
    link = workspace / "linked.png"
    create_symlink(link, outside)

    media = tmp_path / "media"
    channel = _ch(bus, workspace_path=workspace, port=0)
    markdown = f"![image](<sandbox:{link.as_posix()}>)"
    with patch("nanobot.webui.media_gateway.get_media_dir", side_effect=_fake_media_dir(media)):
        assert channel.gateway.media.rewrite_local_markdown_images(markdown) == markdown
    assert not any((media / "websocket").glob("*"))


@pytest.mark.asyncio
async def test_plain_and_sandbox_markdown_images_share_a_served_url(bus: MagicMock, tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    image = workspace / "demo.png"
    image.write_bytes(_PNG_BYTES)
    media = tmp_path / "media"
    channel = _ch(bus, workspace_path=workspace, port=29922)
    header = "| Plain | Sandbox |\n| --- | --- |\n"
    path = quote(image.as_posix(), safe="/:")
    with patch("nanobot.webui.media_gateway.get_media_dir", side_effect=_fake_media_dir(media)):
        result = channel.gateway.media.rewrite_local_markdown_images(
            header + f"| ![Demo]({path}) | ![Demo](sandbox:{path}) |"
        )
        staged, = (media / "websocket").iterdir()
        url = _sign_media_path(channel, staged)
        assert url is not None
        assert result == header + f"| ![Demo]({url}) | ![Demo]({url}) |"
        response = await _http_get(f"http://127.0.0.1:{channel.config.port}{url}")
    assert response.status_code == 200
    assert response.content == _PNG_BYTES


@pytest.mark.asyncio
async def test_media_route_serves_signed_files_and_byte_ranges(
    bus: MagicMock, tmp_path: Path
) -> None:
    media = tmp_path / "media"
    media.mkdir()
    png_target = media / "round-trip.png"
    png_target.write_bytes(_PNG_BYTES)
    mp4_target = media / "clip.mp4"
    mp4_target.write_bytes(b"0123456789")

    channel = _ch(bus, port=29920)
    with patch("nanobot.webui.media_gateway.get_media_dir", return_value=media):
        png_url = _sign_media_path(channel, png_target)
        mp4_url = _sign_media_path(channel, mp4_target)
        assert png_url is not None
        assert mp4_url is not None
        server_task = asyncio.create_task(channel.start())
        try:
            png_resp = await _http_get(f"http://127.0.0.1:29920{png_url}")
            range_resp = await _http_get(
                f"http://127.0.0.1:29920{mp4_url}",
                headers={"Range": "bytes=2-5"},
            )
            suffix_resp = await _http_get(
                f"http://127.0.0.1:29920{mp4_url}",
                headers={"Range": "bytes=-3"},
            )
            full_resp = await _http_get(f"http://127.0.0.1:29920{mp4_url}")
            etag = full_resp.headers.get("etag")
            assert etag and etag.startswith('"') and etag.endswith('"')
            cached = await _http_get(
                f"http://127.0.0.1:29920{mp4_url}", headers={"If-None-Match": etag},
            )
            resumed = await _http_get(
                f"http://127.0.0.1:29920{mp4_url}", headers={"Range": "bytes=6-", "If-Range": etag},
            )
            replacement = media / "new.mp4"
            replacement.write_bytes(b"abcdefghij")
            replacement.replace(mp4_target)
            changed = await _http_get(
                f"http://127.0.0.1:29920{mp4_url}", headers={"Range": "bytes=6-", "If-Range": etag},
            )
            bad_range_resp = await _http_get(
                f"http://127.0.0.1:29920{mp4_url}",
                headers={"Range": "bytes=100-200"},
            )
        finally:
            await channel.stop()
            await server_task

    assert png_resp.status_code == 200
    assert png_resp.content == _PNG_BYTES
    assert png_resp.headers["content-type"].startswith("image/png")
    assert "immutable" in png_resp.headers.get("cache-control", "")
    assert png_resp.headers.get("accept-ranges") == "bytes"
    assert png_resp.headers.get("x-content-type-options") == "nosniff"

    assert range_resp.headers["etag"] == suffix_resp.headers["etag"] == etag
    assert "immutable" in range_resp.headers["cache-control"]
    assert cached.status_code == 304 and not cached.content
    assert resumed.status_code == 206 and resumed.content == b"6789"
    assert changed.status_code == 200 and changed.content == b"abcdefghij"
    assert changed.headers["etag"] != etag
    assert range_resp.status_code == 206
    assert range_resp.content == b"2345"
    assert range_resp.headers["content-type"].startswith("video/mp4")
    assert range_resp.headers.get("accept-ranges") == "bytes"
    assert range_resp.headers.get("content-range") == "bytes 2-5/10"
    assert range_resp.headers.get("content-length") == "4"

    assert suffix_resp.status_code == 206
    assert suffix_resp.content == b"789"
    assert suffix_resp.headers.get("content-range") == "bytes 7-9/10"

    assert bad_range_resp.status_code == 416
    assert bad_range_resp.headers.get("accept-ranges") == "bytes"
    assert bad_range_resp.headers.get("content-range") == "bytes */10"


@pytest.mark.asyncio
async def test_media_route_rejects_bad_signature_traversal_and_missing_file(
    bus: MagicMock, tmp_path: Path
) -> None:
    media = tmp_path / "media"
    media.mkdir()
    (media / "f.png").write_bytes(_PNG_BYTES)
    (tmp_path / "secret.txt").write_text("classified")
    gone_target = media / "gone.png"
    gone_target.write_bytes(_PNG_BYTES)

    channel = _ch(bus, port=29921)
    with patch("nanobot.webui.media_gateway.get_media_dir", return_value=media):
        good = _sign_media_path(channel, media / "f.png")
        assert good is not None
        _, payload = good[len("/api/media/"):].split("/", 1)
        forged_mac = hmac.new(
            b"\x00" * 32, payload.encode("ascii"), hashlib.sha256
        ).digest()[:16]
        forged_url = f"/api/media/{b64url_encode(forged_mac)}/{payload}"

        trav_payload = b64url_encode(b"../secret.txt")
        trav_mac = hmac.new(
            channel.gateway.media.secret, trav_payload.encode("ascii"), hashlib.sha256
        ).digest()[:16]
        trav_url = f"/api/media/{b64url_encode(trav_mac)}/{trav_payload}"

        gone_url = _sign_media_path(channel, gone_target)
        assert gone_url is not None
        gone_target.unlink()

        server_task = asyncio.create_task(channel.start())
        try:
            forged_resp = await _http_get(f"http://127.0.0.1:29921{forged_url}")
            trav_resp = await _http_get(f"http://127.0.0.1:29921{trav_url}")
            gone_resp = await _http_get(f"http://127.0.0.1:29921{gone_url}")
        finally:
            await channel.stop()
            await server_task

    assert forged_resp.status_code == 401
    assert trav_resp.status_code == 404
    assert b"classified" not in trav_resp.content
    assert gone_resp.status_code == 404


@pytest.mark.asyncio
async def test_media_route_content_type_and_csp_hardening(
    bus: MagicMock, tmp_path: Path
) -> None:
    media = tmp_path / "media"
    media.mkdir()
    (media / "scary.html").write_bytes(b"<script>alert(1)</script>")
    svg_target = media / "chart.svg"
    svg_target.write_text("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")

    channel = _ch(bus, port=29924)
    with patch("nanobot.webui.media_gateway.get_media_dir", return_value=media):
        html_payload = b64url_encode(b"scary.html")
        html_mac = hmac.new(
            channel.gateway.media.secret, html_payload.encode("ascii"), hashlib.sha256
        ).digest()[:16]
        html_url = f"/api/media/{b64url_encode(html_mac)}/{html_payload}"
        svg_url = _sign_media_path(channel, svg_target)
        assert svg_url is not None

        server_task = asyncio.create_task(channel.start())
        try:
            html_resp = await _http_get(f"http://127.0.0.1:29924{html_url}")
            svg_resp = await _http_get(f"http://127.0.0.1:29924{svg_url}")
        finally:
            await channel.stop()
            await server_task

    assert html_resp.status_code == 200
    assert html_resp.headers["content-type"].startswith("application/octet-stream")
    assert html_resp.headers.get("x-content-type-options") == "nosniff"

    assert svg_resp.status_code == 200
    assert svg_resp.headers["content-type"].startswith("image/svg+xml")
    assert svg_resp.headers.get("x-content-type-options") == "nosniff"
    assert "default-src 'none'" in svg_resp.headers.get("content-security-policy", "")
    assert "sandbox" in svg_resp.headers.get("content-security-policy", "")
