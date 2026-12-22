"""Persistent chat keys shared by the agent runtime and WebUI adapters."""

WEBUI_SESSION_STORAGE_PREFIX = "websocket:"


def webui_session_key(chat_id: str) -> str:
    return f"{WEBUI_SESSION_STORAGE_PREFIX}{chat_id}"


def is_webui_session_key(session_key: str) -> bool:
    return session_key.startswith(WEBUI_SESSION_STORAGE_PREFIX)


def webui_chat_id(session_key: str) -> str | None:
    if not is_webui_session_key(session_key):
        return None
    return session_key.removeprefix(WEBUI_SESSION_STORAGE_PREFIX) or None
