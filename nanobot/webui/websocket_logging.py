from __future__ import annotations

import logging

from websockets.exceptions import ConnectionClosed, InvalidMessage

OPENING_HANDSHAKE_FAILED_MESSAGE = "opening handshake failed"

_DISCONNECT_TYPES: tuple[type[BaseException], ...] = (
    BrokenPipeError,
    ConnectionAbortedError,
    ConnectionResetError,
    ConnectionClosed,
    EOFError,
)

_MALFORMED_HANDSHAKE_TYPES: tuple[type[BaseException], ...] = (InvalidMessage,)

_SUPPRESSED_TYPES: tuple[type[BaseException], ...] = (
    _DISCONNECT_TYPES + _MALFORMED_HANDSHAKE_TYPES
)


def _exception_chain_has(exc: BaseException | None, types: tuple[type[BaseException], ...]) -> bool:
    seen: set[int] = set()
    while exc is not None:
        ident = id(exc)
        if ident in seen:
            return False
        seen.add(ident)
        if isinstance(exc, types):
            return True
        exc = exc.__cause__ or exc.__context__
    return False


class WebSocketHandshakeNoiseFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if record.getMessage() != OPENING_HANDSHAKE_FAILED_MESSAGE:
            return True
        exc_info = record.exc_info
        exc = exc_info[1] if isinstance(exc_info, tuple) and len(exc_info) >= 2 else None
        return not _exception_chain_has(exc, _SUPPRESSED_TYPES)


def websockets_server_logger() -> logging.Logger:
    ws_logger = logging.getLogger("websockets.server")
    if not any(isinstance(f, WebSocketHandshakeNoiseFilter) for f in ws_logger.filters):
        ws_logger.addFilter(WebSocketHandshakeNoiseFilter())
    return ws_logger
