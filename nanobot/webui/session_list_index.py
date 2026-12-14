from __future__ import annotations

import json
from datetime import datetime
from typing import Any, cast

from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
from nanobot.session.manager import SessionManager
from nanobot.session.model_selection import SessionModelPreset
from nanobot.session.recovery import recovery_state_from_metadata
from nanobot.session.types import PARENT_SESSION_KEY
from nanobot.webui.metadata import WEBUI_PRESET_DRAFT_KEY
from nanobot.webui.session_identity import is_webui_session_key

_WORKSPACE_SCOPE_PRESENT_FIELD = "_workspace_scope_present"
_WORKSPACE_SCOPE_VALUE_FIELD = "_workspace_scope_value"
WEBUI_SESSION_INDEX_INTERNAL_FIELDS = frozenset(
    {_WORKSPACE_SCOPE_PRESENT_FIELD, _WORKSPACE_SCOPE_VALUE_FIELD}
)
_INDEXED_WORKSPACE_SCOPE_KEYS = ("project_path", "path", "access_mode")
_MAX_INDEXED_WORKSPACE_SCOPE_BYTES = 4096


def conversation_activity_ms(row: dict[str, Any]) -> int:
    """The last interaction, not the last title or metadata edit."""
    return max(int(_timestamp(row["visible_updated_at"]) * 1000), row["history_updated_at_ms"] or 0)


def is_listed_webui_session(manager: SessionManager, metadata: dict[str, Any]) -> bool:
    return not metadata.get(WEBUI_PRESET_DRAFT_KEY) and manager.types.public_history(metadata)


def list_webui_sessions(
    session_manager: SessionManager,
    stored_sessions: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Read one database snapshot; no display files or sidebar sidecar cache."""
    stored = session_manager.list_session_metadata() if stored_sessions is None else stored_sessions
    rows: list[dict[str, Any]] = []
    for row in stored:
        metadata = row["metadata"]
        if not is_listed_webui_session(session_manager, metadata):
            continue
        millis = row["history_updated_at_ms"]
        activity = datetime.fromtimestamp(millis / 1000).isoformat() if millis else None
        selection = SessionModelPreset.from_metadata(metadata)
        item = {
            "key": row["key"], "created_at": row["created_at"], "archived": bool(row["archived"]),
            "updated_at": _latest_updated_at(row["visible_updated_at"], activity) or row["updated_at"],
            "conversation_activity_ms": conversation_activity_ms(row) or None,
            "title": row["title"], "preview": row["preview"],
            "model_preset": selection.base_preset,
            "model_options": selection.overrides.to_dict(),
            "path": row["path"],
        }
        if is_webui_session_key(row["key"]):
            item["preview"] = row["preview"] or row["history_preview"]
            item.update(_indexed_workspace_scope_fields(metadata))
            if (recovery := recovery_state_from_metadata(metadata)) is not None:
                item["recovery_state"] = recovery
            if isinstance(parent_key := metadata.get(PARENT_SESSION_KEY), str) and parent_key:
                item["parent_session_key"] = parent_key
        rows.append(item)
    return sorted(rows, key=lambda row: row.get("updated_at", ""), reverse=True)


def indexed_workspace_scope(row: dict[str, Any]) -> tuple[bool, object]:
    """Return the cached sidebar scope value while preserving missing vs null."""
    return (
        row.get(_WORKSPACE_SCOPE_PRESENT_FIELD) is True,
        cast(object, row.get(_WORKSPACE_SCOPE_VALUE_FIELD)),
    )


def _indexed_workspace_scope_fields(metadata: object) -> dict[str, object]:
    if not isinstance(metadata, dict):
        return {
            _WORKSPACE_SCOPE_PRESENT_FIELD: False,
            _WORKSPACE_SCOPE_VALUE_FIELD: None,
        }
    metadata_data = cast(dict[str, Any], metadata)
    if WORKSPACE_SCOPE_METADATA_KEY not in metadata_data:
        return {
            _WORKSPACE_SCOPE_PRESENT_FIELD: False,
            _WORKSPACE_SCOPE_VALUE_FIELD: None,
        }

    raw_scope = metadata_data.get(WORKSPACE_SCOPE_METADATA_KEY)
    indexed_scope: object = False
    if raw_scope is None:
        indexed_scope = None
    elif isinstance(raw_scope, dict):
        scope_data = cast(dict[object, object], raw_scope)
        recognized = {
            key: scope_data[key]
            for key in _INDEXED_WORKSPACE_SCOPE_KEYS
            if key in scope_data
        }
        # Fast path for the common case (3 primitive strings/bools): avoid JSON round-trip.
        if all(
            v is None or isinstance(v, (str, bool, int, float))
            for v in recognized.values()
        ):
            approx_bytes = sum(
                len(k) + (len(v.encode("utf-8")) if isinstance(v, str) else 8) + 6
                for k, v in recognized.items()
            ) + 2
            if approx_bytes <= _MAX_INDEXED_WORKSPACE_SCOPE_BYTES:
                indexed_scope = recognized
            else:
                try:
                    encoded = json.dumps(recognized, ensure_ascii=False)
                except (TypeError, ValueError):
                    pass
                else:
                    if len(encoded.encode("utf-8")) <= _MAX_INDEXED_WORKSPACE_SCOPE_BYTES:
                        indexed_scope = recognized
        else:
            try:
                encoded = json.dumps(recognized, ensure_ascii=False)
            except (TypeError, ValueError):
                pass
            else:
                if len(encoded.encode("utf-8")) <= _MAX_INDEXED_WORKSPACE_SCOPE_BYTES:
                    indexed_scope = cast(object, json.loads(encoded))
    return {
        _WORKSPACE_SCOPE_PRESENT_FIELD: True,
        _WORKSPACE_SCOPE_VALUE_FIELD: indexed_scope,
    }


def _timestamp(value: str | None) -> float:
    if not value:
        return 0.0
    try:
        return datetime.fromisoformat(value).timestamp()
    except ValueError:
        return 0.0


def _latest_updated_at(stored: str | None, activity: str | None) -> str | None:
    if _timestamp(activity) > _timestamp(stored):
        return activity
    return stored
