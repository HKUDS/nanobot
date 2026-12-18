"""SQLite-maintained read projections for persisted session catalogs."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Sequence
from typing import Any, cast

from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
from nanobot.session.model_selection import SESSION_MODEL_KEYS
from nanobot.session.recovery import RECOVERY_METADATA_KEY
from nanobot.session.session_handles import SESSION_HANDLE_METADATA_KEY
from nanobot.session.types import (
    CONVERSATION,
    PARENT_SESSION_KEY,
    PRESET_DRAFT_METADATA_KEY,
    SESSION_TYPE_KEY,
)

# Expressions and field order are persisted in the indexes. Replace the index
# when changing its definition; an IF NOT EXISTS alone would leave old data.
_WEBUI_INDEX = "sessions_catalog_exact_v4"
_HANDLE_INDEX = "sessions_handle_catalog_exact_v2"
_WEBUI_FIELDS = (
    SESSION_TYPE_KEY, PARENT_SESSION_KEY, PRESET_DRAFT_METADATA_KEY, *SESSION_MODEL_KEYS,
    RECOVERY_METADATA_KEY, WORKSPACE_SCOPE_METADATA_KEY,
)
_PATHS = [f"'$.{field}'" for field in _WEBUI_FIELDS]
# Multi-path json_extract returns JSON (including true/false, arrays and
# arbitrary-size integers), not SQLite scalars. Preserve explicit JSON nulls
# with a bit per field: absent and null otherwise both become array nulls.
_NULL_BITS = " | ".join(f"((json_type(metadata, {path}) IS 'null') << {i})" for i, path in enumerate(_PATHS))


def _indexed_text(expression: str) -> str:
    # Indexes persist SQL values, not SQLite's transient JSON subtype. Without
    # an explicitly subtype-free expression some SQLite planners re-read the
    # full metadata blob. Reserve SQL NULL for rows where SQLite's JSON paths
    # might mistake a NUL-suffixed property for a real field. Only those rows
    # need the original object; an ordinary absent/non-string field is ''.
    return rf"(CASE WHEN instr(metadata, '\u0000') = 0 THEN coalesce({expression}, '') END || '')"


_WEBUI_METADATA = _indexed_text(f"json_array(json_extract(metadata, {', '.join(_PATHS)}), {_NULL_BITS})")


def _string_field(field: str, *, missing: str | None = None) -> str:
    # Tag strings so an ordinary name (even one starting with '{') needs no
    # JSON decoding and cannot be confused with a fallback metadata object.
    path = f"'$.{field}'"
    legacy = f"WHEN json_type(metadata, {path}) IS NULL THEN ':{missing}'" if missing else ""
    return f"CASE WHEN json_type(metadata, {path})='text' THEN ':' || json_extract(metadata, {path}) {legacy} END"


_HANDLE = _indexed_text(_string_field(SESSION_HANDLE_METADATA_KEY))
_KIND = _indexed_text(_string_field(SESSION_TYPE_KEY, missing=CONVERSATION.name))
# Subagents are never listed in public catalogs or allocated handles; keep NUL-escaped rows in the fallback path.
_NOT_SUBAGENT = f"{_KIND} IS NOT ':subagent'"
_HANDLE_SOURCE = f"FROM sessions INDEXED BY {_HANDLE_INDEX}"


def _exact_or(projection: str) -> str:
    return f"coalesce({projection}, sessions.metadata)"


def ensure_indexes(db: sqlite3.Connection) -> None:
    # Only built-ins: ordinary SQLite writers (including older v7 gateways)
    # also maintain the indexes, with no backfill transaction on later opens.
    db.execute(f"""CREATE INDEX IF NOT EXISTS {_WEBUI_INDEX} ON sessions (
        key, updated_at, created_at, generation, title, preview, visible_updated_at, {_WEBUI_METADATA}
    ) WHERE {_NOT_SUBAGENT}""")
    db.execute("DROP INDEX IF EXISTS sessions_webui_catalog_exact")
    db.execute("DROP INDEX IF EXISTS sessions_catalog_exact")
    db.execute("DROP INDEX IF EXISTS sessions_catalog_exact_v2")
    db.execute("DROP INDEX IF EXISTS sessions_catalog_exact_v3")
    db.execute(f"""CREATE INDEX IF NOT EXISTS {_HANDLE_INDEX} ON sessions (
        key, {_KIND}, created_at, {_HANDLE}
    ) WHERE {_NOT_SUBAGENT}""")
    db.execute("DROP INDEX IF EXISTS sessions_handle_catalog_exact")


def _decode_string(encoded: str, field: str, *, missing: str | None = None) -> str | None:
    if not encoded:
        return None
    if encoded.startswith(":"):
        return encoded[1:]
    result = cast(dict[str, object], json.loads(encoded)).get(field, missing)
    return result if isinstance(result, str) else None


def list_handle_metadata(db: sqlite3.Connection) -> list[dict[str, Any]]:
    # Select index values directly: nesting them in a JSON aggregate can make
    # SQLite recompute the expressions from the underlying session instead.
    rows = db.execute(
        f"SELECT key, created_at, {_exact_or(_HANDLE)}, {_exact_or(_KIND)} {_HANDLE_SOURCE} WHERE {_NOT_SUBAGENT}",
    )
    return [{"key": key, "created_at": created, "metadata": {
        SESSION_HANDLE_METADATA_KEY: _decode_string(name, SESSION_HANDLE_METADATA_KEY),
        SESSION_TYPE_KEY: _decode_string(kind, SESSION_TYPE_KEY, missing=CONVERSATION.name),
    }} for key, created, name, kind in rows]


def list_webui_key_types(db: sqlite3.Connection, key_prefix: str) -> list[tuple[str, dict[str, Any]]]:
    # Key-first index: one namespace range, no sidebar data or joins. A missing
    # legacy kind resolves to conversation, an explicit non-string to no kind.
    rows = db.execute(
        f"SELECT key, {_exact_or(_KIND)} {_HANDLE_SOURCE} WHERE key GLOB ? AND {_NOT_SUBAGENT}",
        (f"{key_prefix}*",),
    )
    return [(key, {SESSION_TYPE_KEY: _decode_string(kind, SESSION_TYPE_KEY, missing=CONVERSATION.name)})
            for key, kind in rows]


def list_metadata(
    db: sqlite3.Connection,
    path: str,
    *,
    archived: bool | None,
    keys: Sequence[str] | None,
    key_patterns: Sequence[str] | None = None,
) -> list[dict[str, Any]]:
    if (keys is not None and not keys) or (key_patterns is not None and not key_patterns):
        return []
    projected = key_patterns is not None
    archive_join = "JOIN" if archived is True else "LEFT JOIN"
    filters = ["session_archives.key IS NULL"] if archived is False else []
    parameters = [] if keys is None else [json.dumps(keys)]
    candidates = "SELECT key FROM sessions" if keys is None else "SELECT value FROM json_each(?)"
    source = "sessions"
    metadata = "CASE WHEN json_valid(metadata) AND json_type(metadata)='object' THEN metadata ELSE '{}' END"
    if key_patterns is not None:
        source += f" INDEXED BY {_WEBUI_INDEX}"
        # Resolve namespace ranges from the partial catalog index (which excludes
        # private subagents), then read each compact row without touching raw metadata.
        field = "key" if keys is None else "value"
        namespaces = " OR ".join(f"{field} GLOB ?" for _ in key_patterns)
        if keys is None:
            candidates = f"SELECT key FROM sessions INDEXED BY {_WEBUI_INDEX} WHERE ({namespaces}) AND {_NOT_SUBAGENT}"
        else:
            candidates += f" WHERE {namespaces}"
        filters.append(_NOT_SUBAGENT)
        parameters.extend(key_patterns)
        metadata = _exact_or(_WEBUI_METADATA)
    if projected or keys is not None:
        filters.append(f"sessions.key IN ({candidates})")
    where = "WHERE " + " AND ".join(filters) if filters else ""
    # Return one JSON value rather than crossing the SQLite/Python boundary for
    # every session when concurrent workers are busy. Only catalog reads narrow
    # metadata; the general API still carries arbitrary SDK metadata unchanged.
    encoded = db.execute(f"""
        SELECT json_group_array(json_object(
            'key', key, 'created_at', created_at, 'updated_at', updated_at,
            'archived', archived, 'generation', generation, 'title', title, 'preview', preview,
            'visible_updated_at', visible_updated_at, 'metadata', json(listed_metadata),
            'history_updated_at_ms', history_updated_at_ms, 'history_preview', history_preview
        )) FROM (
            SELECT sessions.key, created_at, updated_at, {metadata} AS listed_metadata, generation, title,
                   sessions.preview, visible_updated_at, session_archives.key IS NOT NULL AS archived,
                   coalesce(history_heads.updated_at_ms, 0) AS history_updated_at_ms,
                   coalesce(nullif(history_heads.user_preview, ''), history_heads.preview, '') AS history_preview
            FROM {source} {archive_join} session_archives ON session_archives.key=sessions.key
            LEFT JOIN history_heads ON history_heads.session_key=sessions.key
            {where}
            ORDER BY sessions.updated_at DESC, sessions.rowid
        )
    """, parameters).fetchone()[0]
    rows = cast(list[dict[str, Any]], json.loads(encoded))
    for row in rows:
        row["path"] = path
        if projected:
            if isinstance(row["metadata"], dict):
                exact = cast(dict[str, Any], row["metadata"])
                row["metadata"] = {k: exact[k] for k in _WEBUI_FIELDS if k in exact}
                continue
            values, nulls = row["metadata"]
            row["metadata"] = {key: value for i, (key, value) in enumerate(zip(_WEBUI_FIELDS, values, strict=True))
                               if value is not None or nulls & (1 << i)}
    return rows
