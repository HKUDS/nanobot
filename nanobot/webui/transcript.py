from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import threading
import time
import uuid
from bisect import bisect_left
from collections import OrderedDict
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Mapping, NamedTuple, NotRequired, Sequence, TypedDict, cast

from loguru import logger

from nanobot.bus.events import INBOUND_META_LOCAL_MEDIA, INBOUND_META_TURN_ID
from nanobot.channels.markdown_images import (
    IMAGE_EXTENSIONS,
    VIDEO_EXTENSIONS,
    local_media_path,
    project_markdown_images,
)
from nanobot.command.builtin import USER_SHELL_COMMAND
from nanobot.runtime_context import public_history_message
from nanobot.security.workspace_policy import is_path_allowed
from nanobot.session.automation_turns import is_automation_kind
from nanobot.session.display_history import (
    HISTORY_GENERATION_METADATA_KEY,
    HistoryFact,
    HistoryReader,
)
from nanobot.session.history_graph import decode_graph, decode_snapshot, graph_decoding
from nanobot.session.history_visibility import is_hidden_history_message
from nanobot.session.manager import Session, SessionManager
from nanobot.session.message_content import message_text
from nanobot.session.session_messages import (
    session_message_envelope,
    session_message_public_metadata,
)
from nanobot.session.sqlite_store import SessionConflictError
from nanobot.session.state import SessionOperationQueueFullError
from nanobot.webui.history import (
    MODEL_PROJECTED_INPUT,
    fact_from_record,
    record_from_fact,
    turn_record_page,
)
from nanobot.webui.metadata import WEBUI_MESSAGE_SOURCE_METADATA_KEY, WEBUI_TURN_METADATA_KEY
from nanobot.webui.session_identity import webui_session_key
from nanobot.webui.transcript_replay import (
    WEBUI_REPLAY_IDENTITY_KEY,
    compact_completed_stream_deltas,
    encode_page_cursor,
    ensure_replay_identities,
    parse_replay_identity,
    projection_event_id,
    read_trace_turn,
    select_transcript_page,
    split_transcript_turns,
)
from nanobot.webui.transcript_replay import TranscriptReplayStats as TranscriptReplayStats
from nanobot.webui.transcript_replay import decode_transcript_cursor as decode_transcript_cursor
from nanobot.webui.transcript_trace import (
    TraceProjection,
    index_trace_projection,
    parse_trace_detail_ref,
)

WEBUI_TRANSCRIPT_SCHEMA_VERSION = 3
WEBUI_FORK_MARKER_EVENT = "fork_marker"
WEBUI_TRANSCRIPT_INCOMPLETE_KEY = "transcript_incomplete"
_DEFAULT_TRANSCRIPT_PAGE_LIMIT = 160
_MAX_TRANSCRIPT_PAGE_LIMIT = 1000
_MAX_TRANSCRIPT_PAGE_RECORDS = 4_000
_MAX_TRANSCRIPT_PAGE_BYTES = 20 * 1024 * 1024
_MAX_INLINE_TRACE_DETAIL_BYTES = 32 * 1024
_MAX_TURN_SEQUENCES = 1024
_WEBUI_TURN_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_TURN_DISPLAY_EVENTS: frozenset[str] = frozenset({"reasoning_delta", "reasoning_end", "delta", "stream_end",
    "message", "file_edit", "model_request", "turn_end"})
_SESSION_MENTION_NAME_RE = re.compile(r"^[\w-]+$")
_SESSION_HANDLE_ID_RE = re.compile(r"^handle_[0-9a-f]{32}$")

def _response_sources(value: object) -> list[dict[str, str | bool]]:
    if not isinstance(value, list):
        return []
    result: list[dict[str, str | bool]] = []
    keys = ("provider", "model", "preset")
    for item in cast(list[object], value):
        if not isinstance(item, dict):
            return []
        fields = cast(dict[str, object], item)
        if any(not isinstance(fields.get(key), str) or not fields[key] for key in keys):
            return []
        source: dict[str, str | bool] = {**{key: cast(str, fields[key]) for key in keys},
            "fallback": fields.get("fallback") is True}
        if source not in result:
            result.append(source)
    return result

def _sanitize_turn_usage(value: object) -> dict[str, int] | None:
    if not isinstance(value, dict):
        return None
    return {key: item for key, item in cast(dict[object, object], value).items()
        if isinstance(key, str) and isinstance(item, int) and not isinstance(item, bool) and item >= 0}

def markdown_image_labels(text: str) -> str: return project_markdown_images(text)

def rewrite_local_markdown_images(text: str, *, workspace_path: Path,
    sign_path: Callable[[Path], Mapping[str, Any] | None], media_dir: Path | None = None) -> str:
    def resolve_url(raw_url: str) -> str | None:
        scheme, _, target = raw_url.partition(":")
        if scheme.lower() == "sandbox":
            if target.startswith("//") or not Path(target).is_absolute():
                return None
            raw_url = target
        if (resolved := local_media_path(raw_url, workspace_path, video=True)) is None:
            return None
        roots = (workspace_path, media_dir) if media_dir else (workspace_path,)
        if (media_dir is None or resolved.suffix.lower() in VIDEO_EXTENSIONS) and not is_path_allowed(resolved, roots):
            return None
        signed = sign_path(resolved)
        return str(signed.get("url")) if signed and signed.get("url") else None
    return project_markdown_images(text, resolve_url=resolve_url)

def webui_transcript_revision(*, history: HistoryReader, variant: Mapping[str, Any] | None = None) -> str | None:
    if (revision := history.revision) is None:
        return None
    encoded = json.dumps((revision, variant), ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()[:32]

class _SessionBackfillTurn(NamedTuple):
    user_event: dict[str, Any]
    assistant_signature: tuple[str, ...]
    assistant_records: tuple[dict[str, Any], ...]

def find_history_input(history: HistoryReader, input_id: str) -> tuple[int, int, HistoryFact] | None:
    if entry := next(history.inputs_by_id(input_id), None):
        return entry
    match = None
    for ordinal, position, fact in history.inputs_by_id(None):
        legacy_id = f"user:{fact.turn_id}" if fact.turn_id else projection_event_id({
            WEBUI_REPLAY_IDENTITY_KEY: f"turn:{ordinal}:record:{position}"})
        if input_id == legacy_id:
            if match is not None:
                return None
            match = (ordinal, position, fact)
    return match

def _now_ms() -> int: return int(time.time() * 1000)

def _valid_created_at_ms(value: Any) -> int | None:
    return (None if isinstance(value, bool) else
        int(value) if isinstance(value, (int, float)) and 0 <= value < 10_000_000_000_000_000 else None)

def _record_for_append(obj: dict[str, Any]) -> dict[str, Any]:
    return obj if _valid_created_at_ms(obj.get("created_at_ms")) is not None else {**obj, "created_at_ms": _now_ms()}

def normalize_webui_turn_id(value: Any) -> str:
    return candidate if isinstance(value, str) and _WEBUI_TURN_ID_RE.fullmatch(candidate := value.strip()) else str(uuid.uuid4())

def _normalize_automation_source(raw: object) -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    data = cast(dict[str, Any], raw)
    if not isinstance(kind := data.get("kind"), str) or not is_automation_kind(kind):
        return None
    return {"kind": kind, **({"label": label.strip()} if isinstance(label := data.get("label"), str) and label.strip() else {})}

def webui_message_source(metadata: dict[str, Any] | None) -> dict[str, str] | None:
    return _normalize_automation_source((metadata or {}).get(WEBUI_MESSAGE_SOURCE_METADATA_KEY))

class WebUITranscriptRecorder:
    def __init__(self, sessions: SessionManager | None, log: Any = logger) -> None:
        self.sessions = sessions
        self._log = log
        self._turn_sequences: OrderedDict[tuple[str, str], int] = OrderedDict()

    def client_turn_metadata(self, value: Any) -> dict[str, str]:
        return {WEBUI_TURN_METADATA_KEY: normalize_webui_turn_id(value)}

    def prepare_event(self, chat_id: str, event: dict[str, Any], *, metadata: dict[str, Any] | None = None,
        phase: str | None = None, include_source: bool = False) -> None:
        if include_source and (source := webui_message_source(metadata)):
            event["source"] = source
        if include_source and metadata is not None and "response_sources" in metadata:
            event["response_sources"] = _response_sources(metadata["response_sources"])
        if event.get("event") == "user" and (turn_id := (metadata or {}).get(WEBUI_TURN_METADATA_KEY)):
            event["input_id"] = f"user:{turn_id}"
        if include_source and metadata is not None and "response_input_ids" in metadata:
            event["response_input_ids"] = list(metadata["response_input_ids"])
        turn_id = (metadata or {}).get(WEBUI_TURN_METADATA_KEY)
        if phase is not None and isinstance(turn_id, str) and turn_id:
            key = (chat_id, turn_id)
            seq = self._turn_sequences.get(key, 0) + 1
            self._turn_sequences[key] = seq
            self._turn_sequences.move_to_end(key)
            while len(self._turn_sequences) > _MAX_TURN_SEQUENCES:
                self._turn_sequences.popitem(last=False)
            event.update(turn_id=turn_id, turn_phase=phase, turn_seq=seq)
            if phase == "complete":
                self._turn_sequences.pop(key, None)

    async def prepare_and_append(self, chat_id: str, event: dict[str, Any], *, metadata: dict[str, Any] | None = None,
        phase: str | None = None, include_source: bool = False) -> bool:
        self.prepare_event(chat_id, event, metadata=metadata, phase=phase, include_source=include_source)
        return await self.append(chat_id, dict(event), metadata=metadata)

    async def prepare_and_append_stream_event(self, chat_id: str, event: dict[str, Any], *,
        completed_text: str | None, metadata: dict[str, Any] | None = None, phase: str | None = None,
        include_source: bool = False) -> bool:
        self.prepare_event(chat_id, event, metadata=metadata, phase=phase, include_source=include_source)
        if event.get("event") in {"delta", "reasoning_delta"}:
            return True
        record = dict(event) if completed_text is None else {**event, "text": completed_text}
        return await self.append(chat_id, record, metadata=metadata)

    async def append_user_message(self, chat_id: str, text: str, *, metadata: dict[str, Any],
        media_paths: list[str] | None = None, cli_apps: list[dict[str, Any]] | None = None,
        mcp_presets: list[dict[str, Any]] | None = None,
        session_mentions: Sequence[Mapping[str, Any]] | None = None) -> bool:
        envelope = session_message_envelope(metadata)
        if envelope is not None and envelope["target_session_key"] != webui_session_key(chat_id):
            envelope = None
        if (event := build_user_transcript_event(chat_id, text, media_paths=media_paths,
                local_media_paths=_local_media_paths(metadata), cli_apps=cli_apps,
                mcp_presets=mcp_presets, session_mentions=session_mentions)) is None:
            return False
        if envelope is not None:
            event.update(created_at_ms=envelope["created_at_ms"],
                session_message=session_message_public_metadata(envelope),
                input_id=f"session-message:{envelope['message_id']}")
        return await self.prepare_and_append(chat_id, event, metadata=metadata, phase="user")

    async def append(self, chat_id: str, event: dict[str, Any], *, metadata: dict[str, Any] | None) -> bool:
        return await self.append_many(chat_id, [event], metadata=metadata)

    async def append_many(self, chat_id: str, events: Sequence[dict[str, Any]], *, metadata: dict[str, Any] | None,
        raise_storage_errors: bool = False) -> bool:
        if self.sessions is None:
            return True
        generation = (metadata or {}).get(HISTORY_GENERATION_METADATA_KEY)
        if not isinstance(generation, str) or not generation:
            self._log.warning("history event has no admitted generation for {}", chat_id)
            return False
        facts: list[HistoryFact] = []
        valid = True
        for event in events:
            try:
                facts.append(fact_from_record(_record_for_append(event)))
            except (ValueError, TypeError) as exc:
                self._log.warning("history append failed for {}: {}", chat_id, exc)
                valid = False
        if not facts:
            return False
        try:
            errors = await self.sessions.state.append_history(webui_session_key(chat_id), facts,
                expected_generation=generation, skip_invalid=len(events) > 1)
            for error in errors:
                self._log.warning("history append failed for {}: {}", chat_id, error)
            return valid and not errors
        except (OSError, ValueError, TypeError, sqlite3.Error, SessionConflictError, SessionOperationQueueFullError) as exc:
            if raise_storage_errors and isinstance(exc, (OSError, sqlite3.OperationalError, SessionOperationQueueFullError)):
                raise
            self._log.warning("history append failed for {}: {}", chat_id, exc)
            return False

    def discard(self, chat_id: str) -> None:
        for key in tuple(self._turn_sequences):
            if key[0] == chat_id:
                self._turn_sequences.pop(key, None)

def normalize_session_mentions_metadata(raw: object) -> list[dict[str, str]]:
    if not isinstance(raw, Sequence) or isinstance(raw, (str, bytes, bytearray)):
        return []
    normalized: list[dict[str, str]] = []
    for raw_item in cast(Sequence[object], raw):
        if not isinstance(raw_item, Mapping):
            continue
        item = cast(Mapping[str, object], raw_item)
        name = item.get("name")
        session_key = item.get("session_key")
        title = item.get("title")
        handle_id = item.get("id")
        if not isinstance(name, str) or not isinstance(session_key, str):
            continue
        name = name.strip()[:80]
        session_key = session_key.strip()[:512]
        if not name or not session_key or _SESSION_MENTION_NAME_RE.fullmatch(name) is None:
            continue
        mention = {"name": name, "session_key": session_key,
            "title": title.strip()[:160] if isinstance(title, str) else ""}
        if isinstance(handle_id, str) and _SESSION_HANDLE_ID_RE.fullmatch(handle_id):
            mention["id"] = handle_id
        normalized.append(mention)
    return normalized

def normalize_session_message_ui_metadata(raw: object) -> dict[str, Any] | None:
    if not isinstance(raw, Mapping):
        return None
    raw_data = cast(Mapping[str, object], raw)
    session = raw_data.get("session")
    message_id = raw_data.get("message_id")
    if (not isinstance(message_id, str) or not message_id.strip() or not isinstance(session, Mapping)):
        return None
    session_data = cast(Mapping[str, object], session)
    handle_id = session_data.get("id")
    name = session_data.get("name")
    if (not isinstance(handle_id, str) or _SESSION_HANDLE_ID_RE.fullmatch(handle_id) is None
        or not isinstance(name, str) or not name.strip()):
        return None
    handle: dict[str, Any] = {"id": handle_id.strip()[:128], "name": name.strip()[:80]}
    return {"message_id": message_id.strip()[:128], "session": handle}

def _record_list(record: Mapping[str, Any], key: str) -> list[object]:
    value = record.get(key)
    return cast(list[object], value) if isinstance(value, list) else []

def _record_objects(record: Mapping[str, Any], key: str) -> list[dict[str, Any]]:
    return [dict(cast(dict[str, Any], row)) for row in _record_list(record, key) if isinstance(row, dict)]

def _local_media_paths(record: Mapping[str, Any]) -> list[str]:
    return [path for path in _record_list(record, INBOUND_META_LOCAL_MEDIA) if isinstance(path, str)]

def build_user_transcript_event(chat_id: str, text: str, *, media_paths: list[Any] | None = None,
    local_media_paths: list[str] | None = None, cli_apps: list[Any] | None = None,
    mcp_presets: list[Any] | None = None, session_mentions: Sequence[Any] | None = None) -> dict[str, Any] | None:
    paths = [str(path) for path in (media_paths or []) if path]
    if not text and not paths:
        return None
    event: dict[str, Any] = {"event": "user", "chat_id": chat_id, "text": text}
    if paths:
        event["media_paths"] = paths
        if local := [path for path in local_media_paths or [] if path in paths]:
            event[INBOUND_META_LOCAL_MEDIA] = local
    for key, values in (("cli_apps", cli_apps), ("mcp_presets", mcp_presets)):
        if rows := [dict(cast(Mapping[str, Any], item)) for item in values or [] if isinstance(item, Mapping)]:
            event[key] = rows
    if mentions := normalize_session_mentions_metadata(session_mentions):
        event["session_mentions"] = mentions
    return event

def _session_user_event(session_key: str, message: dict[str, Any], *, canonical_position: int | None = None,
    ) -> dict[str, Any] | None:
    if message.get("role") != "user" or is_hidden_history_message(message):
        return None
    message = public_history_message(message)
    if (event := build_user_transcript_event(session_key.split(":", 1)[-1], message_text(message.get("content")),
            media_paths=_record_list(message, "media"), local_media_paths=_local_media_paths(message),
            cli_apps=_record_list(message, "cli_apps"), mcp_presets=_record_list(message, "mcp_presets"),
            session_mentions=_record_list(message, "session_mentions"))) is None:
        return None
    created_at_ms = None
    if isinstance(timestamp := message.get("timestamp"), str):
        try:
            created_at_ms = _valid_created_at_ms(datetime.fromisoformat(timestamp).timestamp() * 1000)
        except (ValueError, OverflowError, OSError):
            pass
    event["created_at_ms"] = created_at_ms if created_at_ms is not None else 0
    if provenance := normalize_session_message_ui_metadata(message.get("session_message")):
        event["session_message"] = provenance
    if isinstance(message_id := message.get("input_id"), str) and message_id:
        event["input_id"] = message_id
    if isinstance(input_id := message.get(INBOUND_META_TURN_ID), str) and _WEBUI_TURN_ID_RE.fullmatch(input_id):
        event.update(turn_id=input_id, turn_phase="user", **{WEBUI_REPLAY_IDENTITY_KEY: f"input:{session_key}:{input_id}"})
    elif canonical_position is not None:
        event[WEBUI_REPLAY_IDENTITY_KEY] = f"canonical:{session_key}:message:{canonical_position}"
    return event

def _assistant_text_signature(value: Any) -> str: return value.strip() if isinstance(value, str) else ""

def _session_assistant_event(session_key: str, message: dict[str, Any]) -> dict[str, Any] | None:
    if message.get("role") != "assistant" or is_hidden_history_message(message):
        return None
    message = public_history_message(message)
    text = content if isinstance(content := message.get("content"), str) else ""
    media_paths = [s for path in _record_list(message, "media") if (s := str(path))]
    if not text.strip() and not media_paths:
        return None
    event: dict[str, Any] = {"event": "message",
        "chat_id": session_key.split(":", 1)[1] if ":" in session_key else session_key, "text": text}
    if media_paths:
        event["media"] = media_paths
    if "response_input_ids" in message:
        event["response_input_ids"] = message["response_input_ids"]
    if isinstance(latency_ms := message.get("latency_ms"), int | float) and latency_ms >= 0:
        event["latency_ms"] = int(latency_ms)
    return event

def session_display_facts(session: Session) -> list[HistoryFact]:
    facts: list[HistoryFact] = []
    for message in session.messages:
        if row := _session_user_event(session.key, message):
            facts.append(fact_from_record({**row, MODEL_PROJECTED_INPUT: True}))
        elif row := _session_assistant_event(session.key, message):
            facts.append(fact_from_record(row))
    return facts

def _session_backfill_turns(session_key: str, session_messages: list[dict[str, Any]]) -> list[_SessionBackfillTurn]:
    turns: list[_SessionBackfillTurn] = []
    current_user: dict[str, Any] | None = None
    assistant_records: list[dict[str, Any]] = []
    def flush() -> None:
        if current_user is None:
            return
        signature = tuple(text for record in assistant_records
            if (text := _assistant_text_signature(record.get("text"))))
        turns.append(_SessionBackfillTurn(current_user, signature,
            tuple(dict(record) for record in assistant_records)))
    for position, message in enumerate(session_messages):
        if (role := message.get('role')) == 'user':
            flush()
            current_user = _session_user_event(session_key, message, canonical_position=position)
            assistant_records = []
            continue
        if role == "assistant" and current_user is not None:
            record = _session_assistant_event(session_key, message)
            if record is not None:
                assistant_records.append(record)
    flush()
    return turns

def _transcript_turn_signature(records: list[dict[str, Any]]) -> tuple[str, ...]:
    texts: list[str] = []
    stream_parts: list[str] = []
    def flush_stream(final_text: object = None) -> None:
        text = final_text if isinstance(final_text, str) else "".join(stream_parts)
        if signature := _assistant_text_signature(text):
            texts.append(signature)
        stream_parts.clear()
    for record in records:
        if (event := record.get('event')) == 'delta':
            if isinstance((chunk := record.get('text')), str):
                stream_parts.append(chunk)
        elif event == "stream_end":
            final_text = record.get("text")
            if record.get("resuming") is True and record.get("merge_next") is True:
                if isinstance(final_text, str):
                    stream_parts[:] = [final_text]
                continue
            flush_stream(final_text)
        elif event == "message" and record.get("kind") not in {"tool_hint", "progress", "reasoning"}:
            flush_stream()
            if signature := _assistant_text_signature(record.get("text")):
                texts.append(signature)
        elif event in {"user", "reasoning_delta", "reasoning_end", "turn_end"}:
            flush_stream()
    flush_stream()
    return tuple(texts)

def _user_recovery_signature(event: dict[str, Any]) -> str:
    fields = {key: event[key] for key in ("text", "media_paths", INBOUND_META_LOCAL_MEDIA, "cli_apps", "mcp_presets",
        "session_mentions", "session_message") if key in event}
    return json.dumps(fields, ensure_ascii=False, sort_keys=True, separators=(",", ":"))

def _find_recoverable_session_turn(session_turns: list[_SessionBackfillTurn], user_events: list[dict[str, Any]], *,
    recoverable_by_signature: Mapping[str, _SessionBackfillTurn | None] | None = None) -> _SessionBackfillTurn | None:
    if len(user_events) != 1 or not session_turns:
        return None
    signature = _user_recovery_signature(user_events[0])
    if recoverable_by_signature is not None:
        return recoverable_by_signature.get(signature)
    matches = [t for t in session_turns if _user_recovery_signature(t.user_event) == signature]
    return matches[0] if len(matches) == 1 and matches[0].assistant_records else None

def _recover_incomplete_fragment(lines: list[dict[str, Any]], session_turn: _SessionBackfillTurn, *,
    terminal: bool) -> list[dict[str, Any]]:
    retained = [r for r in lines if r.get("event") not in {"delta", "stream_end"} and not (
        r.get("event") == "message" and r.get("kind") not in {"tool_hint", "progress", "reasoning"})]
    if not terminal:
        return retained
    turn_end = retained.pop()
    stable_end_ms = _valid_created_at_ms(turn_end.get("created_at_ms"))
    turn_id = turn_end.get("turn_id")
    for index, source in enumerate(session_turn.assistant_records):
        answer = dict(source)
        if isinstance(turn_id, str) and turn_id:
            answer.update(turn_id=turn_id, turn_phase="answer")
        if stable_end_ms is not None:
            answer["created_at_ms"] = max(0, stable_end_ms - len(session_turn.assistant_records) + index)
        retained.append(answer)
    retained.append({k: v for k, v in turn_end.items() if k != WEBUI_TRANSCRIPT_INCOMPLETE_KEY})
    return retained

def _recover_incomplete_turns(lines: list[dict[str, Any]], session_turns: list[_SessionBackfillTurn],
    ) -> list[dict[str, Any]]:
    recovered: list[dict[str, Any]] = []
    recoverable_by_signature: dict[str, _SessionBackfillTurn | None] | None = None
    for turn in split_transcript_turns(lines):
        turn_end = turn[-1] if turn else None
        if (not isinstance(turn_end, dict) or turn_end.get("event") != "turn_end"
                or turn_end.get(WEBUI_TRANSCRIPT_INCOMPLETE_KEY) is not True):
            recovered.extend(turn)
            continue
        user_events = [r for r in turn if r.get("event") == "user"]
        if len(user_events) != 1 or not session_turns:
            recovered.extend(turn)
            continue
        if recoverable_by_signature is None:
            recoverable_by_signature = {}
            for st in session_turns:
                sig = _user_recovery_signature(st.user_event)
                recoverable_by_signature[sig] = None if sig in recoverable_by_signature else (
                    st if st.assistant_records else None)
        if (session_turn := _find_recoverable_session_turn(
                session_turns, user_events, recoverable_by_signature=recoverable_by_signature)) is None:
            recovered.extend(turn)
            continue
        recovered.extend(_recover_incomplete_fragment(turn, session_turn, terminal=True))
    return recovered

def _media_from_signed_urls(value: Any) -> list[dict[str, Any]]:
    media: list[dict[str, Any]] = []
    for m in (cast(list[Any], value) if isinstance(value, list) else []):
        if isinstance(m, dict) and (item := cast(dict[str, Any], m)).get("url"):
            name = str(item.get("name") or "")
            ext = Path(name).suffix.lower()
            kind = "image" if ext in IMAGE_EXTENSIONS else "video" if ext in VIDEO_EXTENSIONS else "file"
            media.append({"kind": kind, "url": str(item["url"]), "name": name})
    return media

def has_pending_tool_calls(lines: list[dict[str, Any]], *, active_turn_started_at: float | None = None,
    active_turn_id: str | None = None, active_turn_transcript_persistence_failed: bool = False) -> bool:
    if any(rec.get(WEBUI_TRANSCRIPT_INCOMPLETE_KEY) is True for rec in lines):
        return True
    if active_turn_started_at is not None:
        if active_turn_transcript_persistence_failed or active_turn_id is None:
            return True
        for rec in reversed(lines):
            if isinstance(tid := rec.get("turn_id"), str) and tid:
                return True if tid != active_turn_id else rec.get("event") != "turn_end"
        return True
    for rec in reversed(lines):
        if (ev := rec.get("event")) in {"turn_end", "user"}:
            return False
        if ev == "message":
            return rec.get("kind") in {"tool_hint", "progress", "reasoning"}
        if ev in {"delta", "stream_end", "reasoning_delta", "reasoning_end", "file_edit"}:
            return True
    return False

def completed_turn_ids(lines: list[dict[str, Any]]) -> list[str]:
    return list(dict.fromkeys(tid for rec in lines if rec.get("event") == "turn_end" and rec.get(WEBUI_TRANSCRIPT_INCOMPLETE_KEY) is not True and isinstance(tid := rec.get("turn_id"),
        str) and tid))

def build_webui_trace_detail_response(detail_ref: str, *, history: HistoryReader) -> dict[str, Any] | None:
    if (identity := parse_trace_detail_ref(detail_ref)) is None:
        return None
    if (turn := read_trace_turn(identity[0], history=history, max_records=_MAX_TRANSCRIPT_PAGE_RECORDS,
            max_bytes=_MAX_TRANSCRIPT_PAGE_BYTES)) is None:
        return None
    return _index_trace_projection(compact_completed_stream_deltas(turn)[0]).detail(identity[1])
_AugmentMedia = Callable[[list[str], list[str]], list[dict[str, Any]]]

def _augment_projected_message(record: dict[str, Any], projected: dict[str, Any], *,
    augment_media: _AugmentMedia | None, augment_text: Callable[[str], str] | None, cached: bool = False) -> None:
    if augment_text is not None and projected.get("render_as") != "text":
        projected["text"] = augment_text(projected["text"])
    if augment_media is not None and isinstance(raw_media := record.get("media"), list):
        if paths := [path for path in cast(list[object], raw_media) if isinstance(path, str) and path]:
            saved = _media_from_signed_urls(record.get("media_urls"))
            if media := augment_media(paths, [item["url"] for item in saved]):
                projected["media_urls"] = media
            else:
                projected.pop("media_urls", None)
            return
    if not cached and (media := _media_from_signed_urls(record.get("media_urls"))):
        projected["media_urls"] = media

def _client_projection_event(record: dict[str, Any], *, augment_user_media: _AugmentMedia | None,
    augment_assistant_media: _AugmentMedia | None, augment_assistant_text: Callable[[str], str] | None,
    ) -> dict[str, Any] | None:
    event = record.get("event")
    common: dict[str, Any] = {"chat_id": str(record.get("chat_id") or ""),
        "projection_id": projection_event_id(record)}
    if isinstance(turn_id := record.get("turn_id"), str) and turn_id:
        common["turn_id"] = turn_id
    if isinstance(turn_phase := record.get("turn_phase"), str) and turn_phase in {
            "user", "reasoning", "activity", "answer", "complete"}:
        common["turn_phase"] = turn_phase
    if isinstance(turn_seq := record.get("turn_seq"), int | float) and not isinstance(turn_seq, bool):
        common["turn_seq"] = int(turn_seq)
    if (created_at_ms := _valid_created_at_ms(record.get("created_at_ms"))) is not None:
        common["created_at_ms"] = created_at_ms
    if isinstance(input_id := record.get("input_id"), str):
        common["input_id"] = input_id
    if event in {"delta", "stream_end", "message"}:
        if "response_sources" in record:
            common["response_sources"] = _response_sources(record["response_sources"])
        if "response_input_ids" in record:
            common["response_input_ids"] = record["response_input_ids"]
    if event == "user":
        projected: dict[str, Any] = {"event": "user_message", **common,
            "text": text if isinstance(text := record.get("text"), str) else "", "starts_turn": True}
        if (paths := [str(p) for p in _record_list(record, "media_paths") if p]) and augment_user_media is not None:
            if media := augment_user_media(paths, _local_media_paths(record)):
                projected["media_urls"] = media
        for key in ("cli_apps", "mcp_presets"):
            if rows := _record_objects(record, key):
                projected[key] = rows
        if mentions := normalize_session_mentions_metadata(record.get("session_mentions")):
            projected["session_mentions"] = mentions
        if session_message := normalize_session_message_ui_metadata(record.get("session_message")):
            projected["provenance"] = {"session_message": session_message}
        return projected
    if event in {"delta", "stream_end", "reasoning_delta", "reasoning_end"}:
        projected = {"event": event, **common}
        if record.get("text_from_seq") is not None:
            projected["text_from_seq"] = record["text_from_seq"]
        if isinstance(stream_id := record.get("stream_id"), str) and stream_id:
            projected["stream_id"] = stream_id
        if isinstance(text := record.get("text"), str):
            projected["text"] = augment_assistant_text(text) if event == "stream_end" and augment_assistant_text is not None else text
        if event == "stream_end":
            for flag in ("resuming", "merge_next"):
                if record.get(flag) is True:
                    projected[flag] = True
            if source := _normalize_automation_source(record.get("source")):
                projected["source"] = source
        return projected
    if event == "message":
        projected = {"event": "message", **common,
            "text": text if isinstance(text := record.get("text"), str) else ""}
        if record.get("side_channel") is True:
            projected["side_channel"] = True
        if record.get("render_as") == "text":
            projected["render_as"] = "text"
        if (kind := record.get("kind")) in {"tool_hint", "progress", "reasoning"}:
            projected["kind"] = kind
        if isinstance(raw_tools := record.get("tool_events"), list):
            if tool_events := [te for ev in cast(list[Any], raw_tools)
                    if ev and isinstance(ev, dict) and (te := cast(dict[str, Any], ev)).get("phase") in {"start", "end", "error"}
                    and (isinstance(te.get("name"), str)
                        or (isinstance(fn := te.get("function"), dict) and isinstance(cast(dict[str, Any], fn).get("name"), str)))]:
                projected["tool_events"] = tool_events
        _augment_projected_message(
            record, projected, augment_media=augment_assistant_media, augment_text=augment_assistant_text)
        if isinstance(latency_ms := record.get("latency_ms"), int | float) and latency_ms >= 0:
            projected["latency_ms"] = int(latency_ms)
        if source := _normalize_automation_source(record.get("source")):
            projected["source"] = source
        return projected
    if event == "file_edit":
        return {"event": "file_edit", **common, "edits": _record_objects(record, "edits")}
    if event == "context_compaction":
        compaction_id, phase = record.get("compaction_id"), record.get("phase")
        if (not isinstance(compaction_id, str) or not compaction_id
                or not isinstance(phase, str) or phase not in {"started", "succeeded", "failed", "cancelled"}):
            return None
        projected = {"event": "context_compaction", **common, "compaction_id": compaction_id, "phase": phase}
        if (graph := decode_graph(record.get("context_graph"))) is not None:
            projected["context_graph"] = graph
        if (snapshot := decode_snapshot(record.get("context_snapshot"))) is not None:
            projected["context_snapshot"] = snapshot
        if isinstance(reason := record.get("reason"), str) and reason in {"idle", "context_pressure", "manual", "provider_native"}:
            projected["reason"] = reason
        return projected
    if event in {"turn_end", "model_request"}:
        projected = {"event": event, **common}
        if event == "model_request":
            request_id, run_id, sequence, phase = (
                record.get("request_id"), record.get("run_id"), record.get("sequence"), record.get("phase"))
            if (not isinstance(request_id, str) or not request_id or not isinstance(run_id, str) or not run_id
                    or not isinstance(sequence, int) or isinstance(sequence, bool) or sequence < 1
                    or phase not in ("started", "completed", "failed", "cancelled")):
                return None
            projected.update(request_id=request_id, run_id=run_id, sequence=sequence, phase=phase)
            if phase == "started" and isinstance(references := record.get("response_input_ids"), list):
                if input_ids := [v for v in cast(list[object], references) if isinstance(v, str) and v]:
                    projected["response_input_ids"] = input_ids
            if "request_usage" in record:
                projected["request_usage"] = _sanitize_turn_usage(record["request_usage"]) or None
            if (graph := decode_graph(record.get("context_graph"))) is not None:
                projected["context_graph"] = graph
        if isinstance(latency_ms := record.get("latency_ms"), int | float) and latency_ms >= 0:
            projected["latency_ms"] = int(latency_ms)
        if usage := _sanitize_turn_usage(record.get("usage")):
            projected["usage"] = usage
        if isinstance(raw_round_usages := record.get("round_usages"), list):
            round_usages = [s for item in cast(list[object], raw_round_usages) if (s := _sanitize_turn_usage(item)) is not None]
            if round_usages or event == "model_request":
                projected["round_usages"] = round_usages[-8:] if event == "model_request" else round_usages
        if isinstance(cw := record.get("context_window_tokens"), int | float) and cw >= 0:
            projected["context_window_tokens"] = int(cw)
        for key in ("outcome", "failure_kind", "failure_error_kind", "failure_message"):
            if isinstance(value := record.get(key), str):
                projected[key] = value
        if isinstance(attempts := record.get("failure_attempts"), int) and not isinstance(attempts, bool):
            projected["failure_attempts"] = attempts
        if isinstance(goal := record.get("goal_state"), dict):
            projected["goal_state"] = goal
        return projected
    return None

def _index_trace_projection(lines: list[dict[str, Any]]) -> TraceProjection:
    return index_trace_projection(lines, lambda r: _client_projection_event(r, augment_user_media=None,
        augment_assistant_media=None, augment_assistant_text=None), max_inline_bytes=_MAX_INLINE_TRACE_DETAIL_BYTES)

@graph_decoding()
def build_webui_thread_response(session_key: str, *, history: HistoryReader,
    augment_user_media: _AugmentMedia | None = None, augment_assistant_media: _AugmentMedia | None = None,
    augment_assistant_text: Callable[[str], str] | None = None, session_messages: list[dict[str, Any]] | None = None,
    session_messages_loader: Callable[[], list[dict[str, Any]] | None] | None = None,
    session_version_loader: Callable[[], tuple[str, int] | None] | None = None,
    active_turn_started_at: float | None = None, active_turn_id: str | None = None,
    active_turn_transcript_persistence_failed: bool = False, limit: int | None = None, before: str | None = None,
    after: str | None = None, stats: TranscriptReplayStats | None = None,
    include_model_requests: bool = False) -> dict[str, Any] | None:
    replay_stats = stats or TranscriptReplayStats()
    page_limit = _DEFAULT_TRANSCRIPT_PAGE_LIMIT if limit is None else max(1, min(_MAX_TRANSCRIPT_PAGE_LIMIT, int(limit)))
    lines, page = select_transcript_page(history=history, page_limit=page_limit,
        max_records=_MAX_TRANSCRIPT_PAGE_RECORDS, max_bytes=_MAX_TRANSCRIPT_PAGE_BYTES, before=before,
        after=after, stats=replay_stats)
    if not lines and active_turn_started_at is None:
        return None
    session_turns: list[_SessionBackfillTurn] | None = None
    def load_session_turns() -> list[_SessionBackfillTurn]:
        nonlocal session_messages, session_turns
        if session_turns is None:
            if session_messages is None and session_messages_loader is not None:
                session_messages = session_messages_loader()
            session_turns = _session_backfill_turns(session_key, session_messages or [])
        return session_turns
    record_range = page.get("record_range")
    fragment = record_range is not None
    ref = next(history.turns(after=record_range["turn"], before=record_range["turn"] + 1), None) if record_range else None
    if ref is not None and record_range is not None:
        needs_backfill = (history.has_missing_input_references(ref.ordinal)
            or (ref.user_count == 0 and record_range["start"] == 0 and history.has_navigation_answer(ref.ordinal)))
    else:
        display_lines = [r for r in lines if r.get("event") != "model_request"]
        present_inputs = {iid for r in display_lines if r.get("event") == "user"
            and isinstance(iid := r.get("input_id"), str) and iid}
        referenced_inputs = {iid for r in display_lines if isinstance(refs := r.get("response_input_ids"), list)
            for iid in cast(list[object], refs) if isinstance(iid, str) and iid and iid not in present_inputs}
        has_all = getattr(history, "has_all_inputs", None)
        missing_ref = (not has_all(referenced_inputs)) if has_all is not None else any(
            not history.has_input(iid) for iid in referenced_inputs)
        needs_backfill = missing_ref or (not fragment and any(not any(r.get("event") == "user" or isinstance(r.get("response_input_ids"),
            list) for r in t) and _transcript_turn_signature(t) for t in split_transcript_turns(display_lines)))
    backfill_plan: dict[int, list[tuple[int, dict[str, Any]]]] = {}
    if needs_backfill:
        view, _ = _prompt_view_snapshot(session_key, history=history, session_turns_loader=load_session_turns,
            session_version_loader=session_version_loader)
        backfill_plan = view.backfill_plan
        recovered_lines: list[dict[str, Any]] = []
        for turn in split_transcript_turns(lines):
            if (first_identity := parse_replay_identity(turn[0].get(WEBUI_REPLAY_IDENTITY_KEY))) is None:
                recovered_lines.extend(turn)
                continue
            ordinal = first_identity[0]
            for anchor, user in backfill_plan.get(ordinal, []):
                if record_range is not None and not record_range["start"] <= anchor < record_range["end"]:
                    continue
                idx = next((i for i, rec in enumerate(turn)
                    if (parsed := parse_replay_identity(rec.get(WEBUI_REPLAY_IDENTITY_KEY))) is not None
                    and parsed[0] == ordinal and parsed[1] >= anchor), len(turn))
                turn.insert(idx, dict(user))
            recovered_lines.extend(turn)
        lines = recovered_lines
    if record_range is not None:
        if ref is not None and ref.user_count == 1:
            ordinal = ref.ordinal
            terminal = record_range["end"] == ref.record_count
            incomplete = (bool(lines and lines[-1].get("event") == "turn_end" and lines[-1].get(WEBUI_TRANSCRIPT_INCOMPLETE_KEY) is True) if terminal else history.incomplete_completion_marker(ordinal,
                ref.record_count - 1))
            if incomplete and (position := history.unique_user_position(ordinal)) is not None:
                identity = f"turn:{ordinal}:record:{position}"
                user = next((r for r in lines if r.get(WEBUI_REPLAY_IDENTITY_KEY) == identity), None)
                if user is None:
                    records, _, _, _ = turn_record_page(history, ordinal, start=position, end=position + 1,
                        reverse=False, max_records=1, max_bytes=_MAX_TRANSCRIPT_PAGE_BYTES, allow_oversized=True)
                    user = records[0] if records else None
                if user is not None:
                    users = [user, *(item for _, item in backfill_plan.get(ordinal, []))]
                    if (session_turn := _find_recoverable_session_turn(load_session_turns(), users)) is not None:
                        lines = _recover_incomplete_fragment(lines, session_turn, terminal=terminal)
                        if terminal:
                            page["recovered_answers"] = True
    elif any(r.get("event") == "turn_end" and r.get(WEBUI_TRANSCRIPT_INCOMPLETE_KEY) is True for r in lines):
        lines = _recover_incomplete_turns(lines, load_session_turns())
    bang_inputs = {r.get("turn_id") for r in lines
        if r.get("event") == "user" and isinstance(text := r.get("text"), str) and text.startswith("!")}
    legacy_shell_candidates = {tid for r in lines if r.get("event") == "message" and r.get("kind") is None and r.get("render_as") != "text" and (tid := r.get("turn_id")) in bang_inputs and isinstance(tid,
        str)}
    if legacy_shell_candidates and not fragment:
        if session_messages is None and session_messages_loader is not None:
            session_messages = session_messages_loader()
        shell_turns = {m.get(INBOUND_META_TURN_ID) for m in session_messages or [] if m.get("role") == "user" and m.get("_command") is True and isinstance(c := m.get("content"),
            str) and (c == USER_SHELL_COMMAND or c.startswith(f"{USER_SHELL_COMMAND} ")) and m.get(INBOUND_META_TURN_ID) in legacy_shell_candidates}
        lines = [{**r, "render_as": "text"} if r.get("event") == "message" and r.get("kind") is None
            and r.get("turn_id") in shell_turns else r for r in lines]
    lines = ensure_replay_identities(lines)
    replay_started = time.perf_counter()
    events: list[dict[str, Any]] = []
    fork_boundary_event_index: int | None = None
    traces = _index_trace_projection(lines) if not fragment else None
    deferred_until = 0
    for index, record in enumerate(lines):
        if index < deferred_until and record.get("event") != "model_request":
            continue
        if record.get("event") == WEBUI_FORK_MARKER_EVENT:
            if fork_boundary_event_index is None:
                fork_boundary_event_index = len(events)
            continue
        if (cached := (traces.events.get(index) if traces is not None else None)) is not None:
            event: dict[str, Any] | None = cached
            _augment_projected_message(record, cached, augment_media=augment_assistant_media,
                augment_text=augment_assistant_text, cached=True)
        else:
            event = _client_projection_event(record, augment_user_media=augment_user_media,
                augment_assistant_media=augment_assistant_media, augment_assistant_text=augment_assistant_text)
        if event is None:
            continue
        if traces is not None and (group := traces.groups.get(index)) is not None:
            traces.summarize(lines, group, event)
            deferred_until = group.stop
        events.append(event)
    if not include_model_requests:
        if fork_boundary_event_index is not None:
            fork_boundary_event_index = sum(e["event"] != "model_request" for e in events[:fork_boundary_event_index])
        events = [e for e in events if e["event"] != "model_request"]
    replay_stats.replay_ms += int((time.perf_counter() - replay_started) * 1000)
    payload: dict[str, Any] = {"schemaVersion": WEBUI_TRANSCRIPT_SCHEMA_VERSION, "sessionKey": session_key,
        "completed_turn_ids": completed_turn_ids(lines), "has_pending_tool_calls": has_pending_tool_calls(
        lines, active_turn_started_at=active_turn_started_at, active_turn_id=active_turn_id,
        active_turn_transcript_persistence_failed=active_turn_transcript_persistence_failed),
        "active_turn_id": active_turn_id, "projection": "events", "events": events, "page": page}
    if fork_boundary_event_index is not None:
        payload["fork_boundary_event_index"] = fork_boundary_event_index
    return payload

class PromptSummary(TypedDict):
    inputId: str
    id: str
    preview: str
    answerPreview: str
    createdAt: int
    cursor: str
    turnId: str

class _BackfillCandidate(NamedTuple):
    ordinal: int
    signature: str
    answer_preview: str
    has_user: bool
    input_ids: tuple[str, ...] | None

class _PromptView(NamedTuple):
    prompts: tuple[PromptSummary, ...]
    backfill_plan: dict[int, list[tuple[int, dict[str, Any]]]]
    needs_canonical: bool

def _assistant_signature_identity(signature: tuple[str, ...]) -> str:
    return "" if not signature else hashlib.sha256(json.dumps(signature, ensure_ascii=False).encode("utf-8")).hexdigest()

def prompt_index_revision(session_version: tuple[str, int] | None = None, *, history: HistoryReader) -> str | None:
    return webui_transcript_revision(history=history, variant={"session_version": session_version})

def _prompt_summary(record: dict[str, Any], ordinal: int, answer: str, position: int = 0) -> PromptSummary:
    return {"id": projection_event_id(record), "inputId": str(record.get("input_id") or ""),
        "preview": str(record.get("text") or "").strip()[:320], "answerPreview": answer,
        "createdAt": _valid_created_at_ms(record.get("created_at_ms")) or 0,
        "cursor": encode_page_cursor(ordinal, position), "turnId": str(record.get("turn_id") or "")}

def _build_prompt_view(*, history: HistoryReader,
    session_turns_loader: Callable[[], list[_SessionBackfillTurn]] | None = None) -> _PromptView:
    raw_prompts: list[PromptSummary] = []
    candidates: list[_BackfillCandidate] = []
    chunk_input_ids: set[str] = set()
    answers: dict[str, str] = {}
    response_inputs: dict[int, list[str]] = {}
    turns: dict[int, list[dict[str, Any]]] = {}
    for ordinal, position, fact in history.navigation():
        record = record_from_fact(fact, history.key)
        record[WEBUI_REPLAY_IDENTITY_KEY] = f"turn:{ordinal}:record:{position}"
        turns.setdefault(ordinal, []).append(record)
        if record.get("event") in {"message", "stream_end"} and not record.get("kind") and isinstance(
                refs := record.get("response_input_ids"), list):
            identifiers = [v for v in cast(list[object], refs) if isinstance(v, str) and v]
            response_inputs.setdefault(ordinal, []).extend(identifiers)
            if answer := str(record.get("text") or "").strip()[:240]:
                for iid in identifiers:
                    answers.setdefault(iid, answer)
    for ordinal, records in turns.items():
        has_user = any(r.get("event") == "user" for r in records)
        signature = _transcript_turn_signature(records)
        candidates.append(_BackfillCandidate(ordinal, _assistant_signature_identity(signature),
            signature[0][:240] if signature else "", has_user,
            tuple(dict.fromkeys(response_inputs[ordinal])) if ordinal in response_inputs else None))
        seen_messages: set[str] = set()
        for index, record in enumerate(records):
            if record.get("event") != "user":
                continue
            position = int(record[WEBUI_REPLAY_IDENTITY_KEY].rsplit(":", 1)[1])
            if isinstance(input_id := record.get("input_id"), str) and input_id:
                chunk_input_ids.add(input_id)
                raw_prompts.append(_prompt_summary(record, ordinal, answers.get(input_id, ""), position))
                continue
            if provenance := normalize_session_message_ui_metadata(record.get("session_message")):
                if (mid := str(provenance["message_id"])) in seen_messages:
                    continue
                seen_messages.add(mid)
            answer = ""
            for following in records[index + 1:]:
                if following.get("event") == "user":
                    break
                if following.get("event") in {"message", "stream_end"} and not following.get("kind"):
                    if answer := str(following.get("text") or "").strip()[:240]:
                        break
            raw_prompts.append(_prompt_summary(record, ordinal, answer, position))
    needs_canonical = any(not set(c.input_ids).issubset(chunk_input_ids) if c.input_ids is not None
        else not c.has_user and bool(c.signature) for c in candidates)
    session_turns = session_turns_loader() if needs_canonical and session_turns_loader is not None else None
    entries: list[tuple[int, PromptSummary, dict[str, Any] | None]] = [
        (cursor.turn if (cursor := decode_transcript_cursor(p["cursor"])) else 0, p, None) for p in raw_prompts]
    session_cursor = 0
    signature_positions: dict[str, list[int]] = {}
    for pos, turn in enumerate(session_turns or []):
        signature_positions.setdefault(_assistant_signature_identity(turn.assistant_signature), []).append(pos)
    canonical_inputs = {user["input_id"]: user for turn in session_turns or []
        for user in (turn.user_event,) if isinstance(user.get("input_id"), str)}
    represented = set(chunk_input_ids)
    reserved = {iid for c in candidates for iid in c.input_ids or () if iid in canonical_inputs}
    for candidate in candidates:
        if not session_turns:
            break
        if candidate.input_ids is not None:
            for input_id in candidate.input_ids:
                if input_id in represented or input_id not in canonical_inputs:
                    continue
                user = dict(canonical_inputs[input_id])
                entries.append((candidate.ordinal, _prompt_summary(user, candidate.ordinal, answers.get(input_id, "")), user))
                represented.add(input_id)
            continue
        if not candidate.signature or not (positions := signature_positions.get(candidate.signature)):
            continue
        if (offset := bisect_left(positions, session_cursor)) != len(positions) - 1:
            continue
        match = positions[offset]
        session_cursor = match + 1
        if candidate.has_user:
            continue
        user = dict(session_turns[match].user_event)
        if user.get("input_id") in represented or user.get("input_id") in reserved:
            continue
        if isinstance(input_id := user.get("input_id"), str) and input_id:
            represented.add(input_id)
        entries.append((candidate.ordinal, _prompt_summary(user, candidate.ordinal, candidate.answer_preview), user))
    backfilled_users: dict[int, list[dict[str, Any]]] = {}
    for ordinal, _, user in entries:
        if user is not None:
            backfilled_users.setdefault(ordinal, []).append(user)
    order: dict[tuple[int, str], int] = {}
    plan: dict[int, list[tuple[int, dict[str, Any]]]] = {}
    for ordinal, records in turns.items():
        users = backfilled_users.get(ordinal, [])
        recovered_ids = {projection_event_id(user) for user in users}
        for user in users:
            input_id = user.get("input_id")
            legacy = not any("response_input_ids" in r for r in records)
            for idx, rec in enumerate(records):
                if (input_id and input_id in rec.get("response_input_ids", [])
                        or (not input_id or legacy) and rec.get("event") in _TURN_DISPLAY_EVENTS):
                    if input_id and isinstance(refs := rec.get("response_input_ids"), list):
                        refs_list = cast(list[object], refs)
                        following = {v for v in refs_list[refs_list.index(input_id) + 1:] if isinstance(v, str)}
                        idx = next((i for i, prior in enumerate(records[:idx])
                            if prior.get("event") == "user" and prior.get("input_id") in following), idx)
                    records = [*records[:idx], dict(user), *records[idx:]]
                    break
        next_anchor = 2**63 - 1
        reverse_plan: list[tuple[int, dict[str, Any]]] = []
        has_refs = any("response_input_ids" in item for item in records)
        for position in range(len(records) - 1, -1, -1):
            record = records[position]
            if (identity := record.get(WEBUI_REPLAY_IDENTITY_KEY, "")).startswith(f"turn:{ordinal}:record:"):
                next_anchor = int(identity.rsplit(":", 1)[1])
            if record.get("event") == "user":
                event_id = projection_event_id(record)
                order[(ordinal, event_id)] = position
                if event_id in recovered_ids:
                    reverse_plan.append((next_anchor if has_refs else 0, record))
        if reverse_plan:
            plan[ordinal] = list(reversed(reverse_plan))
    for ordinal, prompt, user in entries:
        if user is not None:
            anchor = next(a for a, rec in plan[ordinal] if projection_event_id(rec) == prompt["id"])
            prompt["cursor"] = encode_page_cursor(ordinal, anchor)
    entries.sort(key=lambda entry: (entry[0], order.get((entry[0], entry[1]["id"]), 0)))
    return _PromptView(tuple(prompt for _, prompt, _ in entries), plan, needs_canonical)
_PROMPT_SNAPSHOTS: OrderedDict[tuple[Path, str, str], _PromptView] = OrderedDict()
_PROMPT_SNAPSHOT_LOCK = threading.Lock()

def _prompt_view_snapshot(session_key: str, *, history: HistoryReader, session_turns_loader: Callable[[],
    list[_SessionBackfillTurn]] | None = None, session_version_loader: Callable[[], tuple[str,
    int] | None] | None = None) -> tuple[_PromptView, str | None]:
    path = history.storage_path
    def read_revision() -> str | None:
        return prompt_index_revision(session_version_loader() if session_version_loader is not None else None, history=history)
    revision = read_revision()
    if cache_key := ((path, session_key, revision) if revision else None):
        with _PROMPT_SNAPSHOT_LOCK:
            cached = _PROMPT_SNAPSHOTS.get(cache_key)
            if cached is not None and (not cached.needs_canonical or session_version_loader is not None):
                _PROMPT_SNAPSHOTS.move_to_end(cache_key)
                return cached, revision
    view = _build_prompt_view(history=history, session_turns_loader=session_turns_loader)
    if (view.needs_canonical and session_version_loader is None) or revision != read_revision():
        return view, None
    if cache_key:
        with _PROMPT_SNAPSHOT_LOCK:
            _PROMPT_SNAPSHOTS[cache_key] = view
            _PROMPT_SNAPSHOTS.move_to_end(cache_key)
            while len(_PROMPT_SNAPSHOTS) > 128:
                _PROMPT_SNAPSHOTS.popitem(last=False)
    return view, revision

def transcript_page_budget() -> tuple[int, int]: return (_MAX_TRANSCRIPT_PAGE_RECORDS, _MAX_TRANSCRIPT_PAGE_BYTES)

class PromptIndexResponse(TypedDict):
    prompts: Sequence[PromptSummary]
    replaceFrom: int
    revision: NotRequired[str | None]

def prompt_index_response(session_key: str, previous_revision: str | None, *, history: HistoryReader,
    session_messages_loader: Callable[[], list[dict[str, Any]] | None] | None = None,
    session_version_loader: Callable[[], tuple[str, int] | None] | None = None) -> PromptIndexResponse:
    path = history.storage_path
    with _PROMPT_SNAPSHOT_LOCK:
        previous = _PROMPT_SNAPSHOTS.get((path, session_key, previous_revision)) if previous_revision else None
    view, revision = _prompt_view_snapshot(session_key, history=history,
        session_turns_loader=lambda: _session_backfill_turns(
        session_key, (session_messages_loader() if session_messages_loader else None) or []),
        session_version_loader=session_version_loader)
    current = view.prompts
    if revision is None:
        return {"prompts": current, "replaceFrom": 0}
    if previous is not None and previous_revision == revision:
        return {"prompts": (), "replaceFrom": len(current), "revision": revision}
    replace_from = 0
    if previous is not None:
        for old, new in zip(previous.prompts, current):
            if old != new:
                break
            replace_from += 1
    return {"prompts": current[replace_from:], "replaceFrom": replace_from, "revision": revision}
