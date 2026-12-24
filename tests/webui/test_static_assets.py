from __future__ import annotations

import gzip
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from nanobot.webui.ws_http import GatewayHTTPHandler


def _handler(static_dist_path: Path) -> GatewayHTTPHandler:
    handler = object.__new__(GatewayHTTPHandler)
    handler.static_dist_path = static_dist_path
    handler._log = MagicMock()
    return handler


def test_static_asset_serves_precompressed_gzip_variant(tmp_path) -> None:
    source = b"const message = 'hello';\n" * 200
    asset = tmp_path / "assets" / "app-a1b2c3d4.js"
    asset.parent.mkdir()
    asset.write_bytes(source)
    compressed = gzip.compress(source, mtime=0)
    asset.with_name(f"{asset.name}.gz").write_bytes(compressed)

    response = _handler(tmp_path)._serve_static(
        "/assets/app-a1b2c3d4.js",
        accept_encoding="br, gzip; q=0.8",
    )

    assert response is not None
    assert response.headers["Content-Encoding"] == "gzip"
    assert response.headers["Vary"] == "Accept-Encoding"
    assert response.headers["Cache-Control"] == "public, max-age=31536000, immutable"
    assert response.headers["Content-Type"] == "application/javascript; charset=utf-8"
    assert int(response.headers["Content-Length"]) == len(compressed)
    assert gzip.decompress(response.body) == source


def test_static_asset_preserves_identity_when_gzip_is_rejected(tmp_path) -> None:
    source = b"body { color: black; }\n" * 200
    asset = tmp_path / "assets" / "app-a1b2c3d4.css"
    asset.parent.mkdir()
    asset.write_bytes(source)
    asset.with_name(f"{asset.name}.gz").write_bytes(gzip.compress(source, mtime=0))

    response = _handler(tmp_path)._serve_static(
        "/assets/app-a1b2c3d4.css",
        accept_encoding="gzip;q=0, br",
    )

    assert response is not None
    assert "Content-Encoding" not in response.headers
    assert response.headers["Vary"] == "Accept-Encoding"
    assert response.headers["Cache-Control"] == "public, max-age=31536000, immutable"
    assert response.body == source


def test_spa_fallback_uses_precompressed_index_without_long_term_cache(tmp_path) -> None:
    source = b"<!doctype html><div id='root'></div>" * 100
    index = tmp_path / "index.html"
    index.write_bytes(source)
    compressed = gzip.compress(source, mtime=0)
    index.with_name("index.html.gz").write_bytes(compressed)

    response = _handler(tmp_path)._serve_static(
        "/chat/example",
        accept_encoding="gzip",
    )

    assert response is not None
    assert response.headers["Content-Encoding"] == "gzip"
    assert response.headers["Cache-Control"] == "no-cache"
    assert gzip.decompress(response.body) == source


@pytest.mark.parametrize(
    ("request_path", "payload"),
    [
        ("/sw.js", b"self.addEventListener('fetch', () => {});"),
        ("/manifest.json", b'{"name":"nanobot"}'),
        ("/asset-manifest.json", b'{"index.html":{"file":"assets/index-LHTi8peG.js"}}'),
        ("/brand/nanobot_mark.svg", b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
        ("/assets/unhashed.js", b"export const version = 1;"),
        ("/assets/app-abc123.js", b"export const shortHash = true;"),
    ],
)
def test_unhashed_static_files_use_no_cache_and_revalidate_with_etag(
    tmp_path: Path,
    request_path: str,
    payload: bytes,
) -> None:
    target = tmp_path / request_path.lstrip("/")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)

    handler = _handler(tmp_path)
    first = handler._serve_static(request_path)

    assert first is not None
    assert first.status_code == 200
    assert first.headers["Cache-Control"] == "no-cache"
    etag = first.headers["ETag"]
    assert etag
    assert first.body == payload

    revalidated = handler._serve_static(request_path, if_none_match=etag)

    assert revalidated is not None
    assert revalidated.status_code == 304
    assert revalidated.headers["Cache-Control"] == "no-cache"
    assert revalidated.headers["ETag"] == etag
    assert revalidated.body == b""


@pytest.mark.parametrize(
    "request_path",
    [
        "/assets/index-LHTi8peG.js",
        "/assets/worker-AbCdEf12.mjs",
        "/assets/engine-0123456789ab.wasm",
    ],
)
def test_hashed_vite_assets_use_immutable_long_term_cache(
    tmp_path: Path,
    request_path: str,
) -> None:
    target = tmp_path / request_path.lstrip("/")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b"asset-bytes")

    response = _handler(tmp_path)._serve_static(request_path)

    assert response is not None
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "public, max-age=31536000, immutable"
    assert response.headers["ETag"]
