from __future__ import annotations

import asyncio
import copy
import json
import math
import os
import threading
import time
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
_MAX_WORKBENCH_PANES = 4
_ALLOWED_DENSITIES = {"comfortable", "compact"}
_ALLOWED_SORTS = {"updated_desc", "created_desc", "title_asc", "manual"}
_ALLOWED_WORKBENCH_LAYOUTS = {"columns", "rows", "grid", "bsp", "main-stack"}
_SIDEBAR_STATE_WRITE_LOCK = threading.Lock()

def webui_sidebar_state_path() -> Path: return get_webui_dir() / "sidebar-state.json"

def default_webui_sidebar_state() -> dict[str, Any]:
    return {"schema_version": WEBUI_SIDEBAR_STATE_SCHEMA_VERSION, "pinned_keys": [], "session_order": [],
        "title_overrides": {}, "project_name_overrides": {}, "tags_by_key": {}, "collapsed_groups": {},
        "workbench": {"version": 1, "tabs": {}}, "view": {"density": "comfortable", "show_archived": False,
        "sort": "updated_desc"}, "updated_at": None}

def _clean_string(value: Any, *, max_len: int = _MAX_KEY_LEN) -> str | None:
    return cleaned[:max_len] if isinstance(value, str) and (cleaned := value.strip()) else None

def _clean_string_list(value: Any, *, max_len: int = _MAX_KEY_LEN) -> list[str]:
    if not isinstance(value, list):
        return []
    return list(dict.fromkeys(c for item in cast(list[Any], value)[:_MAX_LIST_ITEMS]
        if (c := _clean_string(item, max_len=max_len)) is not None))

def _clean_title_overrides(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        return {}
    return {ck: ct for k, v in list(cast(dict[Any, Any], value).items())[:_MAX_MAP_ITEMS]
        if (ck := _clean_string(k)) is not None and (ct := _clean_string(v, max_len=_MAX_TITLE_LEN)) is not None}

def normalize_webui_sidebar_state(raw: Any) -> dict[str, Any]:
    data = cast(dict[str, Any], raw) if isinstance(raw, dict) else {}
    state = default_webui_sidebar_state()
    raw_tags, raw_collapsed = data.get("tags_by_key"), data.get("collapsed_groups")
    raw_wb, raw_view = data.get("workbench"), data.get("view")
    tabs: dict[str, dict[str, Any]] = {}
    if isinstance(raw_wb, dict) and (wb := cast(dict[str, Any], raw_wb)).get("version") == 1 and isinstance(
            raw_tabs := wb.get("tabs"), dict):
        claimed_panes: set[str] = set()
        for raw_tab_key, raw_tab in list(cast(dict[Any, Any], raw_tabs).items())[:_MAX_MAP_ITEMS]:
            if (tab_key := _clean_string(raw_tab_key)) is None or not isinstance(raw_tab, dict):
                continue
            tab = cast(dict[str, Any], raw_tab)
            if not (pane_keys := [k for k in _clean_string_list(tab.get("paneKeys"))
                    if k not in claimed_panes][:_MAX_WORKBENCH_PANES]):
                continue
            explicit = tab.get("explicit") is True
            if not explicit and len(pane_keys) == 1:
                continue
            req = [k for k in _clean_string_list(tab.get("layoutPaneKeys")) if k in pane_keys]
            claimed_panes.update(pane_keys)
            raw_ratios = tab.get("splitRatios")
            ratios = ([round(min(0.95, max(0.05, float(r))), 4) for r in cast(list[Any],
                raw_ratios)[: _MAX_WORKBENCH_PANES - 1] if not isinstance(r, bool) and isinstance(r, (int,
                float)) and math.isfinite(float(r))] if isinstance(raw_ratios, list) else [])
            raw_layout = tab.get("layout")
            tabs[tab_key] = {"explicit": explicit, "title": _clean_string(tab.get("title"), max_len=_MAX_TITLE_LEN),
                "paneKeys": pane_keys, "layoutPaneKeys": req + [k for k in pane_keys if k not in req],
                "layout": raw_layout if raw_layout in _ALLOWED_WORKBENCH_LAYOUTS else "columns",
                "splitRatios": ratios}
    view = cast(dict[str, Any], raw_view) if isinstance(raw_view, dict) else {}
    default_view: dict[str, Any] = state["view"]
    density, sort = view.get("density"), view.get("sort")
    updated_at = data.get("updated_at")
    state.update(pinned_keys=_clean_string_list(data.get("pinned_keys")),
        session_order=_clean_string_list(data.get("session_order")),
        title_overrides=_clean_title_overrides(data.get("title_overrides")),
        project_name_overrides=_clean_title_overrides(data.get("project_name_overrides")),
        tags_by_key={ck: tags for k, v in list(cast(dict[Any, Any],
        raw_tags).items())[:_MAX_MAP_ITEMS] if (ck := _clean_string(k)) is not None and (tags := _clean_string_list(v,
        max_len=_MAX_TAG_LEN)[:12])} if isinstance(raw_tags, dict) else {}, collapsed_groups={ck: bool(v) for k,
        v in list(cast(dict[Any, Any],
        raw_collapsed).items())[:_MAX_MAP_ITEMS] if (ck := _clean_string(k)) is not None} if isinstance(raw_collapsed,
        dict) else {}, workbench={"version": 1, "tabs": tabs},
        view={"density": density if density in _ALLOWED_DENSITIES else default_view["density"],
        "show_archived": bool(view.get("show_archived", default_view["show_archived"])),
        "sort": sort if sort in _ALLOWED_SORTS else default_view["sort"]},
        updated_at=updated_at if isinstance(updated_at, str) else None)
    return state
_SIDEBAR_STATE_CACHE_LOCK = threading.Lock()
_sidebar_state_cache: tuple[tuple[str, int, int, int], dict[str, Any]] | None = None

def read_webui_sidebar_state() -> dict[str, Any]:
    global _sidebar_state_cache
    path = webui_sidebar_state_path()
    try:
        stat = path.stat()
    except OSError:
        return default_webui_sidebar_state()
    if stat.st_size > _MAX_STATE_FILE_BYTES:
        logger.warning("webui sidebar state too large, ignoring: {}", path)
        return default_webui_sidebar_state()
    cache_key = (str(path), stat.st_ino, stat.st_mtime_ns, stat.st_size)
    with _SIDEBAR_STATE_CACHE_LOCK:
        if _sidebar_state_cache is not None and _sidebar_state_cache[0] == cache_key:
            return copy.deepcopy(_sidebar_state_cache[1])
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        logger.warning("read webui sidebar state failed {}: {}", path, e)
        return default_webui_sidebar_state()
    normalized = normalize_webui_sidebar_state(raw)
    with _SIDEBAR_STATE_CACHE_LOCK:
        _sidebar_state_cache = (cache_key, copy.deepcopy(normalized))
    return normalized

def has_webui_title_override(session_key: str) -> bool:
    overrides: object = read_webui_sidebar_state().get("title_overrides")
    return isinstance(overrides, dict) and bool(cast(dict[str, Any], overrides).get(session_key))

def read_legacy_archived_keys() -> list[str]:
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
            _persist_webui_sidebar_state(normalize_webui_sidebar_state(raw))

def write_webui_sidebar_preferences(raw: dict[str, Any]) -> dict[str, Any]:
    with _SIDEBAR_STATE_WRITE_LOCK:
        target = normalize_webui_sidebar_state(raw)
        current: object = None
        try:
            with webui_sidebar_state_path().open("rb") as source:
                encoded = source.read(_MAX_STATE_FILE_BYTES + 1)
            if len(encoded) <= _MAX_STATE_FILE_BYTES:
                current = json.loads(encoded)
        except (OSError, ValueError):
            pass
        if isinstance(current, dict) and "archived_keys" not in current:
            previous_timestamp = cast(dict[str, Any], current).get("updated_at")
            if previous_timestamp is None or isinstance(previous_timestamp, str):
                target["updated_at"] = previous_timestamp
                if target == current:
                    return target
        return _persist_webui_sidebar_state(target)

def _persist_webui_sidebar_state(state: dict[str, Any]) -> dict[str, Any]:
    state["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    encoded = json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8")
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

class WebUISidebarState:
    def __init__(self, sessions: SessionState | None) -> None: self._sessions = sessions

    async def read(self) -> dict[str, Any]:
        if self._sessions is not None:
            await ensure_webui_archives_imported(self._sessions)
        return await asyncio.to_thread(read_webui_sidebar_state)

    async def write(self, raw: dict[str, Any]) -> dict[str, Any]:
        if self._sessions is not None:
            await ensure_webui_archives_imported(self._sessions)
        return await shield_and_drain(asyncio.to_thread(write_webui_sidebar_preferences, raw))
