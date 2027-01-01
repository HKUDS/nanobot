from __future__ import annotations

import os
import ssl
from collections.abc import Iterator
from typing import Any

import httpx
import httpx._config
import httpx._transports.default
import pytest

_DEFAULT_SSL_CONTEXT: ssl.SSLContext | None = None


@pytest.fixture(scope="module", autouse=True)
def _cache_default_httpx_ssl_context() -> Iterator[None]:
    """Reuse the default certifi SSLContext within provider tests to avoid re-parsing CA bundles."""
    orig_config = httpx._config.create_ssl_context
    orig_transport = httpx._transports.default.create_ssl_context
    orig_public = httpx.create_ssl_context

    def cached_create_ssl_context(
        verify: ssl.SSLContext | str | bool = True,
        cert: Any = None,
        trust_env: bool = True,
    ) -> ssl.SSLContext:
        global _DEFAULT_SSL_CONTEXT
        if (
            verify is True
            and cert is None
            and not (trust_env and (os.environ.get("SSL_CERT_FILE") or os.environ.get("SSL_CERT_DIR")))
        ):
            if _DEFAULT_SSL_CONTEXT is None:
                _DEFAULT_SSL_CONTEXT = orig_config(verify=True, cert=None, trust_env=False)
            return _DEFAULT_SSL_CONTEXT
        return orig_config(verify=verify, cert=cert, trust_env=trust_env)

    httpx._config.create_ssl_context = cached_create_ssl_context
    httpx._transports.default.create_ssl_context = cached_create_ssl_context
    httpx.create_ssl_context = cached_create_ssl_context
    try:
        yield
    finally:
        httpx._config.create_ssl_context = orig_config
        httpx._transports.default.create_ssl_context = orig_transport
        httpx.create_ssl_context = orig_public
