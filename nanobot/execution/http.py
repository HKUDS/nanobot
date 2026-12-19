from __future__ import annotations

from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager
from urllib.parse import urljoin

import httpx

from nanobot.security.network import UnsafeURLRequestError

MAX_REDIRECTS = 5


class RedirectLimitError(ValueError):
    pass


@asynccontextmanager
async def open_redirected_get(
    client: httpx.AsyncClient,
    url: str,
    *,
    check_target: Callable[[str], tuple[bool, str]] | None,
) -> AsyncGenerator[tuple[httpx.Response, tuple[str, ...]], None]:
    chain = [url]
    for _ in range(MAX_REDIRECTS + 1):
        target = chain[-1]
        if check_target is not None:
            ok, error = check_target(target)
            if not ok:
                raise UnsafeURLRequestError(error)
        async with client.stream("GET", target, follow_redirects=False) as response:
            location = response.headers.get("location") if response.is_redirect else None
            if not location:
                yield response, tuple(chain)
                return
            chain.append(urljoin(str(response.url), location))
    raise RedirectLimitError(f"Too many redirects: exceeded limit of {MAX_REDIRECTS}")
