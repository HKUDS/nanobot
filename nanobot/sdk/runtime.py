from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from nanobot.session.manager import SessionPolicy


def ensure_single_model_selector(*, model: str | None, model_preset: str | None) -> None:
    if model is not None and model_preset is not None:
        raise ValueError("model and model_preset are mutually exclusive")

def build_process_direct_kwargs(*, session_key: str, channel: str, chat_id: str, sender_id: str,
    media: list[str] | None, ephemeral: bool, attributes: Mapping[str, Any] | None = None,
    on_stream: Any | None = None, on_stream_end: Any | None = None) -> dict[str, Any]:
    kwargs: dict[str, Any] = {"session_key": session_key}
    if channel != "cli":
        kwargs["channel"] = channel
    if chat_id != "direct":
        kwargs["chat_id"] = chat_id
    if sender_id != "user":
        kwargs["sender_id"] = sender_id
    if media is not None:
        kwargs["media"] = media
    if ephemeral:
        kwargs["ephemeral"] = True
        kwargs["_run_extra_hooks_for_ephemeral"] = True
        kwargs["_session_policy"] = SessionPolicy(persist=False, log_content=False)
    if attributes is not None:
        kwargs["attributes"] = dict(attributes)
    kwargs.update({_k: _v for _k, _v in (('on_stream', on_stream), ('on_stream_end', on_stream_end)) if _v is not None})
    return kwargs
