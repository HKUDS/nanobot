from __future__ import annotations

import re
from pathlib import Path

from aiohttp import web

from nanobot.webui.build import default_webui_dist_dir

HASHED_ASSET = re.compile(r"_app/immutable/.+")
_ROOT_FILES = {"index.html", "manifest.webmanifest", "favicon.svg", "robots.txt"}
_GATEWAY_PATHS = ("api", "auth", "webui")


def _is_page(request: web.Request) -> bool:
    """The client has pages of its own, which a browser may be sent to directly."""
    first, *_ = request.path.lstrip("/").split("/")
    return (first not in _GATEWAY_PATHS and "." not in request.path.rsplit("/", 1)[-1]
            and "text/html" in request.headers.get("Accept", ""))


class LocalClientAssets:
    def __init__(self, directory: Path | None = None) -> None:
        self.directory = (directory or default_webui_dist_dir()).resolve()

    @property
    def available(self) -> bool:
        return (self.directory / "index.html").is_file()

    def response(self, request: web.Request) -> web.FileResponse:
        if request.method not in {"GET", "HEAD"}:
            raise web.HTTPMethodNotAllowed(request.method, ["GET", "HEAD"])
        relative = request.path.lstrip("/") or "index.html"
        if _is_page(request):
            relative = "index.html"
        if (relative not in _ROOT_FILES and not relative.startswith(("_app/", "brand/"))
                or ".." in relative.split("/") or "\\" in relative):
            raise web.HTTPNotFound()
        candidate = (self.directory / relative).resolve()
        if not candidate.is_relative_to(self.directory) or not candidate.is_file():
            raise web.HTTPNotFound()
        for suffix in (".br", ".gz"):
            if not candidate.with_name(candidate.name + suffix).resolve().is_relative_to(self.directory):
                raise web.HTTPNotFound()
        cache = "private, max-age=31536000, immutable" if HASHED_ASSET.fullmatch(relative) else "no-cache"
        return web.FileResponse(candidate, headers={
            "Cache-Control": cache, "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer", "X-Nanobot-UI": "local",
        })
