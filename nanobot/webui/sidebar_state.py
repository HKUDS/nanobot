"""Config-scoped sidebar preferences and one-time import of legacy archive flags."""

from __future__ import annotations

import asyncio
import copy
import json
import math
import os
import threading
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from loguru import logger

from nanobot.config.paths import get_webui_dir
from nanobot.utils.cancellation import shield_and_drain

if TYPE_CHECKING:
    from nanobot.session.state import SessionState

WEBUI_SIDEBAR_STATE_SCHEMA_VERSION = 1
_MAX_STATE_FILE_BYTES = 256 * 1024
_MAX_LIST_ITEMS = 2_000
_MAX_MAP_ITEMS = 2_000
_MAX_KEY_LEN = 512
_MAX_TITLE_LEN = 160
_MAX_TAG_LEN = 40
MAX_WORKBENCH_PANES = 4
_ALLOWED_DENSITIES = {"comfortable", "compact"}
_ALLOWED_SORTS = {"updated_desc", "created_desc", "title_asc", "manual"}
_ALLOWED_WORKBENCH_LAYOUTS = {"columns", "rows", "grid", "bsp", "main-stack"}
_SIDEBAR_STATE_WRITE_LOCK = threading.Lock()


def webui_sidebar_state_path() -> Path:
    return get_webui_dir() / "sidebar-state.json"


def default_webui_sidebar_state() -> dict[str, Any]:
    return {
        "schema_version": WEBUI_SIDEBAR_STATE_SCHEMA_VERSION,
        "pinned_keys": [],
        "session_order": [],
        "title_overrides": {},
        "project_name_overrides": {},
        "tags_by_key": {},
        "collapsed_groups": {},
        "workbench": {"version": 1, "tabs": {}},
        "view": {
            "density": "comfortable",
            "show_archived": False,
            "sort": "updated_desc",
        },
        "updated_at": None,
    }


def _clean_string(value: Any, *, max_len: int = _MAX_KEY_LEN) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    return cleaned[:max_len]


def _clean_string_list(value: Any, *, max_len: int = _MAX_KEY_LEN) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in cast(list[Any], value)[:_MAX_LIST_ITEMS]:
        cleaned = _clean_string(item, max_len=max_len)
        if cleaned is None or cleaned in seen:
            continue
        seen.add(cleaned)
        out.append(cleaned)
    return out


def _clean_split_ratios(value: Any) -> list[float]:
    if not isinstance(value, list):
        return []
    ratios: list[float] = []
    for raw_ratio in cast(list[Any], value)[: MAX_WORKBENCH_PANES - 1]:
        if isinstance(raw_ratio, bool) or not isinstance(raw_ratio, (int, float)):
            continue
        ratio = float(raw_ratio)
        if not math.isfinite(ratio):
            continue
        ratios.append(round(min(0.95, max(0.05, ratio)), 4))
    return ratios


def _clean_bool_map(value: Any) -> dict[str, bool]:
    if not isinstance(value, dict):
        return {}
    out: dict[str, bool] = {}
    for key, raw in list(cast(dict[Any, Any], value).items())[:_MAX_MAP_ITEMS]:
        cleaned_key = _clean_string(key)
        if cleaned_key is None:
            continue
        out[cleaned_key] = bool(raw)
    return out


def _clean_title_overrides(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        return {}
    out: dict[str, str] = {}
    for key, raw_title in list(cast(dict[Any, Any], value).items())[:_MAX_MAP_ITEMS]:
        cleaned_key = _clean_string(key)
        cleaned_title = _clean_string(raw_title, max_len=_MAX_TITLE_LEN)
        if cleaned_key is None or cleaned_title is None:
            continue
        out[cleaned_key] = cleaned_title
    return out


def _clean_tags_by_key(value: Any) -> dict[str, list[str]]:
    if not isinstance(value, dict):
        return {}
    out: dict[str, list[str]] = {}
    for key, raw_tags in list(cast(dict[Any, Any], value).items())[:_MAX_MAP_ITEMS]:
        cleaned_key = _clean_string(key)
        if cleaned_key is None:
            continue
        tags = _clean_string_list(raw_tags, max_len=_MAX_TAG_LEN)[:12]
        if tags:
            out[cleaned_key] = tags
    return out


def _clean_view(value: Any) -> dict[str, Any]:
    default: dict[str, Any] = default_webui_sidebar_state()["view"]
    if not isinstance(value, dict):
        return dict(default)
    view = cast(dict[str, Any], value)
    density = view.get("density")
    sort = view.get("sort")
    return {
        "density": density if density in _ALLOWED_DENSITIES else default["density"],
        "show_archived": bool(view.get("show_archived", default["show_archived"])),
        "sort": sort if sort in _ALLOWED_SORTS else default["sort"],
    }


def _clean_workbench(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {"version": 1, "tabs": {}}
    workbench = cast(dict[str, Any], value)
    if workbench.get("version") != 1:
        return {"version": 1, "tabs": {}}
    raw_tabs = workbench.get("tabs")
    if not isinstance(raw_tabs, dict):
        return {"version": 1, "tabs": {}}

    tabs: dict[str, dict[str, Any]] = {}
    claimed_panes: set[str] = set()
    for raw_tab_key, raw_tab in list(cast(dict[Any, Any], raw_tabs).items())[:_MAX_MAP_ITEMS]:
        tab_key = _clean_string(raw_tab_key)
        if tab_key is None or not isinstance(raw_tab, dict):
            continue
        tab = cast(dict[str, Any], raw_tab)
        pane_keys = [
            key
            for key in _clean_string_list(tab.get("paneKeys"))
            if key not in claimed_panes
        ][:MAX_WORKBENCH_PANES]
        if not pane_keys:
            continue
        explicit = tab.get("explicit") is True
        if not explicit and len(pane_keys) == 1:
            continue
        requested_layout_pane_keys = [
            key for key in _clean_string_list(tab.get("layoutPaneKeys")) if key in pane_keys
        ]
        layout_pane_keys = requested_layout_pane_keys + [
            key for key in pane_keys if key not in requested_layout_pane_keys
        ]
        claimed_panes.update(pane_keys)
        raw_layout = tab.get("layout")
        layout = raw_layout if raw_layout in _ALLOWED_WORKBENCH_LAYOUTS else "columns"
        title = _clean_string(tab.get("title"), max_len=_MAX_TITLE_LEN)
        tabs[tab_key] = {
            "explicit": explicit,
            "title": title,
            "paneKeys": pane_keys,
            "layoutPaneKeys": layout_pane_keys,
            "layout": layout,
            "splitRatios": _clean_split_ratios(tab.get("splitRatios")),
        }
    return {"version": 1, "tabs": tabs}


def normalize_webui_sidebar_state(raw: Any) -> dict[str, Any]:
    """Return a validated canonical sidebar state."""
    if not isinstance(raw, dict):
        raw = {}
    raw = cast(dict[str, Any], raw)
    state = default_webui_sidebar_state()
    state["pinned_keys"] = _clean_string_list(raw.get("pinned_keys"))
    state["session_order"] = _clean_string_list(raw.get("session_order"))
    state["title_overrides"] = _clean_title_overrides(raw.get("title_overrides"))
    state["project_name_overrides"] = _clean_title_overrides(
        raw.get("project_name_overrides")
    )
    state["tags_by_key"] = _clean_tags_by_key(raw.get("tags_by_key"))
    state["collapsed_groups"] = _clean_bool_map(raw.get("collapsed_groups"))
    state["workbench"] = _clean_workbench(raw.get("workbench"))
    state["view"] = _clean_view(raw.get("view"))
    updated_at = raw.get("updated_at")
    state["updated_at"] = updated_at if isinstance(updated_at, str) else None
    return state


_SIDEBAR_STATE_CACHE_LOCK = threading.Lock()
_sidebar_state_cache: tuple[tuple[str, int, int, int], dict[str, Any]] | None = None


def read_webui_sidebar_state(*, strict: bool = False) -> dict[str, Any]:
    global _sidebar_state_cache
    path = webui_sidebar_state_path()
    try:
        stat = path.stat()
    except FileNotFoundError:
        return default_webui_sidebar_state()
    except OSError:
        if strict:
            raise
        return default_webui_sidebar_state()
    if stat.st_size > _MAX_STATE_FILE_BYTES:
        if strict:
            raise ValueError("sidebar state is too large")
        logger.warning("webui sidebar state too large, ignoring: {}", path)
        return default_webui_sidebar_state()
    cache_key = (str(path), stat.st_ino, stat.st_mtime_ns, stat.st_size)
    with _SIDEBAR_STATE_CACHE_LOCK:
        if not strict and _sidebar_state_cache is not None and _sidebar_state_cache[0] == cache_key:
            return copy.deepcopy(_sidebar_state_cache[1])
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        if strict:
            raise
        logger.warning("read webui sidebar state failed {}: {}", path, e)
        return default_webui_sidebar_state()
    if strict:
        if not isinstance(raw, dict):
            raise ValueError("sidebar state must be an object")
        workbench = cast(dict[str, object], raw).get("workbench")
        if workbench is not None and (not isinstance(workbench, dict) or cast(dict[str, object], workbench).get("version") != 1):
            raise ValueError("unsupported workbench state")
    normalized = normalize_webui_sidebar_state(raw)
    with _SIDEBAR_STATE_CACHE_LOCK:
        _sidebar_state_cache = (cache_key, copy.deepcopy(normalized))
    return normalized


def has_webui_title_override(session_key: str) -> bool:
    """Return whether the user pinned a manual sidebar title for this session."""
    overrides: object = read_webui_sidebar_state().get("title_overrides")
    return isinstance(overrides, dict) and bool(cast(dict[str, Any], overrides).get(session_key))


def read_legacy_archived_keys() -> list[str]:
    """Do not mark the import complete when the source cannot be read."""
    path = webui_sidebar_state_path()
    try:
        with path.open(encoding="utf-8") as source:
            raw = json.load(source)
    except FileNotFoundError:
        return []
    if not isinstance(raw, dict):
        raise ValueError("sidebar state must be an object")
    return _clean_string_list(cast(dict[str, Any], raw).get("archived_keys"))


def remove_legacy_archived_keys() -> None:
    with _SIDEBAR_STATE_WRITE_LOCK:
        path = webui_sidebar_state_path()
        try:
            with path.open(encoding="utf-8") as source:
                raw = json.load(source)
        except FileNotFoundError:
            return
        if isinstance(raw, dict) and "archived_keys" in raw:
            _write_webui_sidebar_state(cast(dict[str, Any], raw))


def mutate_workbench_tabs(change: Callable[[dict[str, dict[str, Any]]], bool]) -> None:
    """Read and patch just the workbench under the lock shared by all preference writers."""
    with _SIDEBAR_STATE_WRITE_LOCK:
        state = read_webui_sidebar_state(strict=True)
        tabs = state["workbench"]["tabs"]
        if change(tabs):
            if len(tabs) > _MAX_MAP_ITEMS:
                raise ValueError("Too many workbench groups.")
            _persist_webui_sidebar_state(state)


def write_webui_sidebar_state(raw: dict[str, Any]) -> dict[str, Any]:
    with _SIDEBAR_STATE_WRITE_LOCK:
        return _write_webui_sidebar_state(raw)


def write_webui_sidebar_preferences(raw: dict[str, Any]) -> dict[str, Any]:
    """Archive-only changes must not rewrite the unchanged preference file."""
    with _SIDEBAR_STATE_WRITE_LOCK:
        target = normalize_webui_sidebar_state(raw)
        current: object = None
        try:
            with webui_sidebar_state_path().open("rb") as source:
                encoded = source.read(_MAX_STATE_FILE_BYTES + 1)
            if len(encoded) <= _MAX_STATE_FILE_BYTES:
                current = json.loads(encoded)
        except (OSError, ValueError):
            # Comparison is optional; the normal write still validates and
            # reports errors, and can replace a missing or damaged file.
            pass
        if isinstance(current, dict) and "archived_keys" not in current:
            previous = cast(dict[str, Any], current)
            previous_timestamp = previous.get("updated_at")
            if ("updated_at" in raw and previous_timestamp != raw["updated_at"]
                    and isinstance(previous.get("workbench"), dict)):
                # Clients save whole preference snapshots. A pin/rename from a
                # stale snapshot must not undo a concurrent launch. Return the
                # authoritative layout with the acknowledgement instead.
                target["workbench"] = _clean_workbench(previous["workbench"])
            if previous_timestamp is None or isinstance(previous_timestamp, str):
                target["updated_at"] = previous_timestamp
                if target == current:
                    return target
        return _persist_webui_sidebar_state(target)


def _write_webui_sidebar_state(raw: dict[str, Any]) -> dict[str, Any]:
    return _persist_webui_sidebar_state(normalize_webui_sidebar_state(raw))


def _persist_webui_sidebar_state(state: dict[str, Any]) -> dict[str, Any]:
    state["updated_at"] = datetime.now(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")
    encoded = json.dumps(
        state,
        ensure_ascii=False,
        indent=2,
        sort_keys=True,
    ).encode("utf-8")
    if len(encoded) > _MAX_STATE_FILE_BYTES:
        raise ValueError("sidebar state is too large")

    path = webui_sidebar_state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    with open(tmp, "wb") as f:
        f.write(encoded)
        f.write(b"\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    try:
        dir_fd = os.open(path.parent, os.O_RDONLY)
    except OSError:
        return state
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)
    return state


async def ensure_webui_archives_imported(sessions: SessionState) -> None:
    if not await sessions.archives_imported():
        legacy = await asyncio.to_thread(read_legacy_archived_keys)
        await sessions.import_archives(legacy)
        await asyncio.to_thread(remove_legacy_archived_keys)


async def ensure_webui_session_archives(sessions: SessionState) -> list[str]:
    await ensure_webui_archives_imported(sessions)
    return await sessions.archived_keys()


class WebUISidebarState:
    def __init__(self, sessions: SessionState | None) -> None:
        self._sessions = sessions

    async def read(self) -> dict[str, Any]:
        if self._sessions is not None:
            await ensure_webui_archives_imported(self._sessions)
        return await asyncio.to_thread(read_webui_sidebar_state)

    async def write(self, raw: dict[str, Any]) -> dict[str, Any]:
        if self._sessions is not None:
            await ensure_webui_archives_imported(self._sessions)
        return await shield_and_drain(asyncio.to_thread(write_webui_sidebar_preferences, raw))
