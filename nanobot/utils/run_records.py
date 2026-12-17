from __future__ import annotations

import asyncio
import json
import time
import uuid
from collections.abc import Collection
from contextlib import suppress
from pathlib import Path
from typing import Any, cast

from nanobot.utils.helpers import atomic_write_text


def safe_run_record_name(run_id: str) -> str:
    """Return a filesystem-safe filename stem for a run ID."""
    return "".join(c if c.isalnum() or c in "._-" else "_" for c in run_id)


def write_run_record(runs_dir: Path, run_id: str, record: dict[str, Any]) -> Path:
    """Write or replace one durable automation run audit record."""
    name = safe_run_record_name(run_id) or str(uuid.uuid4())
    path = runs_dir / f"{name}.json"
    payload = {
        **record,
        "run_id": run_id,
        "updated_at_ms": _now_ms(),
    }
    atomic_write_text(path, json.dumps(payload, indent=2, ensure_ascii=False))
    return path


async def async_write_run_record(runs_dir: Path, run_id: str, record: dict[str, Any]) -> Path:
    """Write or replace one durable run record off the asyncio event loop."""
    return await asyncio.to_thread(write_run_record, runs_dir, run_id, record)


def delete_run_records(runs_dir: Path, run_ids: Collection[str]) -> int:
    """Delete specific run record files by run_id without scanning the directory."""
    if not run_ids or not runs_dir.is_dir():
        return 0
    resolved_dir = runs_dir.resolve()
    removed = 0
    for run_id in run_ids:
        if not run_id:
            continue
        name = safe_run_record_name(run_id)
        if not name:
            continue
        path = runs_dir / f"{name}.json"
        if path.is_symlink():
            continue
        try:
            if path.resolve().parent != resolved_dir:
                continue
            path.unlink()
            removed += 1
        except OSError:
            continue
    return removed


def prune_job_run_records(
    runs_dir: Path,
    job_id: str,
    *,
    keep_run_ids: Collection[str] = (),
    max_keep: int = 20,
) -> int:
    """Prune excess finished run records for *job_id*, keeping retained and newest runs."""
    if not job_id or not runs_dir.is_dir():
        return 0
    keep_limit = max(0, max_keep)
    prefix = safe_run_record_name(f"{job_id}:")
    keep_id_set = {rid for rid in keep_run_ids if rid}
    keep_names = {f"{safe_run_record_name(rid)}.json" for rid in keep_id_set}
    resolved_dir = runs_dir.resolve()
    candidates: list[tuple[int, float, Path]] = []
    for path in runs_dir.glob(f"{prefix}*.json"):
        if path.name in keep_names or path.is_symlink():
            continue
        try:
            if path.resolve().parent != resolved_dir:
                continue
            stat = path.stat()
        except OSError:
            continue
        rest = path.stem[len(prefix):]
        ts_part = rest.split("_", 1)[0]
        ts = int(ts_part) if ts_part.isdecimal() else 0
        candidates.append((ts, stat.st_mtime, path))

    remaining_slots = max(0, keep_limit - len(keep_names))
    if len(candidates) <= remaining_slots:
        return 0

    verified: list[tuple[int, float, Path]] = []
    for ts, mtime, path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeError):
            continue
        if not isinstance(data, dict):
            continue
        record = cast(dict[str, object], data)
        if record.get("job_id") != job_id:
            continue
        if record.get("run_id") in keep_id_set or record.get("status") == "queued":
            continue
        verified.append((ts, mtime, path))

    if len(verified) <= remaining_slots:
        return 0

    verified.sort(key=lambda item: (item[0], item[1], item[2].name), reverse=True)
    removed = 0
    for _ts, _mtime, path in verified[remaining_slots:]:
        with suppress(OSError):
            path.unlink()
            removed += 1
    return removed


def _now_ms() -> int:
    return int(time.time() * 1000)
