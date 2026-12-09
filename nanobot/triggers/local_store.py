from __future__ import annotations

import json
import os
import secrets
import time
import uuid
from collections.abc import Collection
from contextlib import suppress
from itertools import chain
from pathlib import Path
from typing import Any, cast

from filelock import FileLock
from loguru import logger
from pydantic_core import from_json

from nanobot.triggers.invocation import trigger_command
from nanobot.triggers.local_types import LocalTrigger, TriggerDelivery, TriggerRunRecord
from nanobot.utils.helpers import atomic_write_text, truncate_text
from nanobot.utils.run_records import write_run_record as write_automation_run_record

_TRIGGER_ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
_MAX_RUN_HISTORY = 20
_MAX_DELIVERY_ATTEMPTS = 10
_RUN_RECORD_TEXT_MAX_CHARS = 4000
_PREVIEW_READ_BYTES = 64 * 1024
_PROCESSING_RECOVERY_ERROR = "delivery was recovered from interrupted processing"


class TriggerStoreError(RuntimeError):
    """Base class for trigger store errors."""


class TriggerNotFoundError(TriggerStoreError):
    """Raised when a trigger ID does not exist."""


class TriggerDisabledError(TriggerStoreError):
    """Raised when a trigger is disabled."""


class LocalTriggerStore:
    """Persistent local triggers for one workspace."""

    def __init__(self, workspace_path: Path, *, gateway_workspace: str | None = None):
        self._gateway_workspace = gateway_workspace
        self.workspace_path = Path(workspace_path).expanduser().resolve()
        self.root = self.workspace_path / "triggers"
        self.store_path = self.root / "triggers.json"
        self.inbox_dir = self.root / "inbox"
        self.processing_dir = self.root / "processing"
        self.failed_dir = self.root / "failed"
        self.runs_dir = self.root / "runs"
        self._lock = FileLock(str(self.root / ".lock"))
        self._preview_key: tuple[int, int, bool, frozenset[str] | None] | None = None
        self._previews: dict[str, str] = {}

    def command_for(self, trigger_id: str) -> str:
        return trigger_command(trigger_id, self.workspace_path, gateway_workspace=self._gateway_workspace)

    def create(
        self,
        *,
        name: str,
        channel: str,
        chat_id: str,
        session_key: str,
        sender_id: str = "trigger",
        origin_metadata: dict[str, Any] | None = None,
    ) -> LocalTrigger:
        """Create a new session-bound local trigger."""
        clean_name = _clean_name(name)
        channel = channel.strip()
        chat_id = chat_id.strip()
        session_key = session_key.strip()
        if not channel or not chat_id or not session_key:
            raise ValueError("channel, chat_id, and session_key are required")

        now = _now_ms()
        self._ensure_dirs()
        with self._lock:
            triggers = self._load_triggers_unlocked()
            existing_ids = {trigger.id for trigger in triggers}
            trigger_id = _new_trigger_id(existing_ids)
            trigger = LocalTrigger(
                id=trigger_id,
                name=clean_name,
                enabled=True,
                channel=channel,
                chat_id=chat_id,
                session_key=session_key,
                sender_id=sender_id.strip() or "trigger",
                origin_metadata=origin_metadata or {},
                created_at_ms=now,
                updated_at_ms=now,
            )
            triggers.append(trigger)
            self._save_triggers_unlocked(triggers)
            return trigger

    def list_triggers(self, *, include_disabled: bool = False) -> list[LocalTrigger]:
        """List triggers in this workspace."""
        self._ensure_dirs()
        with self._lock:
            triggers = self._load_triggers_unlocked()
        if not include_disabled:
            triggers = [trigger for trigger in triggers if trigger.enabled]
        return sorted(triggers, key=lambda trigger: (trigger.updated_at_ms, trigger.id), reverse=True)

    def list_for_session(
        self,
        session_key: str,
        *,
        include_disabled: bool = True,
    ) -> list[LocalTrigger]:
        """List triggers bound to one session key."""
        return [
            trigger
            for trigger in self.list_triggers(include_disabled=include_disabled)
            if trigger.session_key == session_key
        ]

    def get(self, trigger_id: str) -> LocalTrigger | None:
        """Return one trigger by ID."""
        self._ensure_dirs()
        with self._lock:
            return self._find_unlocked(self._load_triggers_unlocked(), trigger_id)

    def enable(self, trigger_id: str, *, enabled: bool) -> LocalTrigger | None:
        """Enable or disable a trigger."""
        self._ensure_dirs()
        with self._lock:
            triggers = self._load_triggers_unlocked()
            trigger = self._find_unlocked(triggers, trigger_id)
            if trigger is None:
                return None
            trigger.enabled = enabled
            trigger.updated_at_ms = _now_ms()
            self._save_triggers_unlocked(triggers)
            return trigger

    def update(self, trigger_id: str, *, name: str | None = None) -> LocalTrigger | None:
        """Update mutable trigger fields."""
        self._ensure_dirs()
        with self._lock:
            triggers = self._load_triggers_unlocked()
            trigger = self._find_unlocked(triggers, trigger_id)
            if trigger is None:
                return None
            if name is not None:
                trigger.name = _clean_name(name)
            trigger.updated_at_ms = _now_ms()
            self._save_triggers_unlocked(triggers)
            return trigger

    def delete(self, trigger_id: str) -> bool:
        """Delete a trigger by ID."""
        trigger_id = trigger_id.strip()
        self._ensure_dirs()
        with self._lock:
            triggers = self._load_triggers_unlocked()
            remaining = [trigger for trigger in triggers if trigger.id != trigger_id]
            if len(remaining) == len(triggers):
                return False
            self._save_triggers_unlocked(remaining)
            self._delete_delivery_files_for_trigger_unlocked(trigger_id)
            return True

    def enqueue(self, trigger_id: str, content: str) -> TriggerDelivery:
        """Queue a delivery for the gateway process to consume."""
        trigger_id = trigger_id.strip()
        if not content.strip():
            raise ValueError("trigger message is required")
        self._ensure_dirs()
        with self._lock:
            triggers = self._load_triggers_unlocked()
            trigger = self._find_unlocked(triggers, trigger_id)
            if trigger is None:
                raise TriggerNotFoundError(f"trigger not found: {trigger_id}")
            if not trigger.enabled:
                raise TriggerDisabledError(f"trigger is disabled: {trigger_id}")
            delivery = TriggerDelivery(
                id=f"tdl_{uuid.uuid4().hex[:12]}",
                trigger_id=trigger_id,
                content=content,
                created_at_ms=_now_ms(),
            )
            path = self.inbox_dir / f"{delivery.created_at_ms}-{delivery.id}-{trigger_id}.json"
            self._atomic_write(path, json.dumps(_delivery_payload(delivery), ensure_ascii=False))
            delivery.path = path
            run_record_path: Path | None = None
            try:
                run_record_path = self.write_delivery_run_record(
                    delivery,
                    trigger=trigger,
                    status="queued",
                )
                trigger.last_message = _run_record_text(content)
                trigger.updated_at_ms = delivery.created_at_ms
                self._save_triggers_unlocked(triggers)
            except BaseException:
                path.unlink(missing_ok=True)
                if run_record_path is not None:
                    run_record_path.unlink(missing_ok=True)
                delivery.path = None
                raise
            return delivery

    def claim_deliveries(self, *, limit: int = 20) -> list[TriggerDelivery]:
        """Move pending deliveries into processing and return them."""
        self._ensure_dirs()
        claimed: list[TriggerDelivery] = []
        with self._lock:
            for path in sorted(self.inbox_dir.glob("*.json"))[: max(0, limit)]:
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                    delivery = TriggerDelivery.from_dict(
                        data.get("delivery", data),
                        path=self.processing_dir / path.name,
                    )
                except Exception:
                    logger.exception("Trigger: failed to parse delivery {}", path)
                    self._move_bad_delivery_unlocked(path)
                    continue
                os.replace(path, cast(Path, delivery.path))
                claimed.append(delivery)
        return claimed

    def pending_delivery_previews(self, trigger_ids: Collection[str] | None = None) -> dict[str, str]:
        """Preview the first processing or queued message for each selected trigger."""
        targets = frozenset(key.strip() for key in trigger_ids if key.strip()) if trigger_ids is not None else None
        if targets is not None and not targets:
            return {}
        self._ensure_dirs()
        with self._lock:
            processing = self.processing_dir.stat().st_mtime_ns
            inbox = self.inbox_dir.stat().st_mtime_ns
            # Recheck once after the coarsest common filesystem timestamp tick:
            # two queue mutations in the same tick may share directory mtimes.
            recent = time.time_ns() - max(processing, inbox) < 2_000_000_000
            key = (processing, inbox, recent, targets)
            if self._preview_key == key:
                return self._previews.copy()

            previews: dict[str, str] = {}
            queues = (self.processing_dir, self.inbox_dir)
            for path in chain.from_iterable(sorted(directory.glob("*.json")) for directory in queues):
                _, _, identity = path.stem.partition("-")
                delivery_id, _, hint = identity.partition("-")
                if hint.startswith("trg_") and (hint in previews or (targets is not None and hint not in targets)):
                    continue
                preview = self._read_pending_preview(path, delivery_id)
                if preview is not None and (targets is None or preview[0] in targets):
                    previews.setdefault(*preview)
                    if targets is not None and len(previews) == len(targets):
                        break
            self._preview_key, self._previews = key, previews
            return previews.copy()

    def _read_pending_preview(self, path: Path, delivery_id: str) -> tuple[str, str] | None:
        # Enqueue writes a bounded audit message. Pre-audit queues (and interrupted
        # enqueues) may have only the durable delivery; never read it in full to poll.
        for source in (self.runs_dir / f"{delivery_id}.json", path):
            try:
                with source.open("rb") as handle:
                    prefix = handle.read(_PREVIEW_READ_BYTES)
                data = from_json(
                    prefix, allow_partial="trailing-strings" if len(prefix) == _PREVIEW_READ_BYTES else False
                )
                if source == path:
                    data = data.get("delivery", data)
                    key = data.get("triggerId", data.get("trigger_id"))
                else:
                    if data.get("delivery_id") != delivery_id:
                        continue
                    key = data.get("trigger_id")
                content = data.get("content")
                if isinstance(key, str) and key and isinstance(content, str):
                    return key, _run_record_text(content)
            except (OSError, ValueError, AttributeError):
                continue
        return None

    def recover_processing_deliveries(self) -> int:
        """Requeue deliveries left in processing by an interrupted gateway."""
        self._ensure_dirs()
        recovered = 0
        with self._lock:
            for path in sorted(self.processing_dir.glob("*.json")):
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                    delivery = TriggerDelivery.from_dict(
                        data.get("delivery", data),
                        path=path,
                    )
                except Exception:
                    logger.exception("Trigger: failed to parse processing delivery {}", path)
                    self._move_bad_delivery_unlocked(path)
                    continue
                if self._retry_delivery_unlocked(delivery, _PROCESSING_RECOVERY_ERROR):
                    recovered += 1
        return recovered

    def complete_delivery(self, delivery: TriggerDelivery) -> None:
        """Delete a claimed delivery after it is handled."""
        if delivery.path is None:
            return
        self._ensure_dirs()
        with self._lock:
            delivery.path.unlink(missing_ok=True)

    def retry_delivery(self, delivery: TriggerDelivery, error: str) -> bool:
        """Retry a claimed delivery unless it exceeded the attempt limit."""
        if delivery.path is None:
            return False
        self._ensure_dirs()
        with self._lock:
            return self._retry_delivery_unlocked(delivery, error)

    def record_delivery(
        self,
        trigger_id: str,
        *,
        status: str,
        error: str | None = None,
        run_at_ms: int | None = None,
    ) -> None:
        """Record the latest delivery status on a trigger."""
        self._ensure_dirs()
        run_at_ms = run_at_ms or _now_ms()
        with self._lock:
            triggers = self._load_triggers_unlocked()
            trigger = self._find_unlocked(triggers, trigger_id)
            if trigger is None:
                return
            trigger.last_run_at_ms = run_at_ms
            trigger.last_status = "ok" if status == "ok" else "error"
            trigger.last_error = None if status == "ok" else (error or "delivery failed")
            trigger.updated_at_ms = _now_ms()
            trigger.run_history.append(
                TriggerRunRecord(
                    run_at_ms=run_at_ms,
                    status=trigger.last_status,
                    error=trigger.last_error,
                )
            )
            trigger.run_history = trigger.run_history[-_MAX_RUN_HISTORY:]
            self._save_triggers_unlocked(triggers)

    def write_run_record(self, run_id: str, record: dict[str, Any]) -> Path:
        """Write an internal audit record for one local trigger delivery."""
        self._ensure_dirs()
        return write_automation_run_record(self.runs_dir, run_id, record)

    def write_delivery_run_record(
        self,
        delivery: TriggerDelivery,
        *,
        status: str,
        trigger: LocalTrigger | None = None,
        error: str | None = None,
        response: str | None = None,
    ) -> Path:
        """Write the durable audit record for one local trigger delivery."""
        if trigger is None:
            trigger = self.get(delivery.trigger_id)
        record = _delivery_run_record(delivery, trigger)
        record["status"] = status
        if error:
            record["error"] = _run_record_text(error)
        if response is not None:
            record["response"] = _run_record_text(response)
        return self.write_run_record(delivery.id, record)

    def _ensure_dirs(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        self.inbox_dir.mkdir(parents=True, exist_ok=True)
        self.processing_dir.mkdir(parents=True, exist_ok=True)
        self.failed_dir.mkdir(parents=True, exist_ok=True)
        self.runs_dir.mkdir(parents=True, exist_ok=True)

    def _load_triggers_unlocked(self) -> list[LocalTrigger]:
        if not self.store_path.exists():
            return []
        try:
            data = json.loads(self.store_path.read_text(encoding="utf-8"))
            store_data = cast(dict[str, Any], data)
            raw_triggers = cast(list[Any], store_data.get("triggers", []))
            return [
                LocalTrigger.from_dict(cast(dict[str, Any], raw))
                for raw in raw_triggers
                if isinstance(raw, dict)
            ]
        except Exception as exc:
            backup = self.store_path.with_suffix(
                self.store_path.suffix + f".corrupt-{int(time.time())}"
            )
            with suppress(OSError):
                os.replace(self.store_path, backup)
            raise TriggerStoreError(
                f"trigger store at {self.store_path} could not be loaded and was preserved "
                "as a .corrupt-<ts> backup"
            ) from exc

    def _save_triggers_unlocked(self, triggers: list[LocalTrigger]) -> None:
        payload = {
            "version": 1,
            "triggers": [trigger.to_dict() for trigger in triggers],
        }
        self._atomic_write(self.store_path, json.dumps(payload, indent=2, ensure_ascii=False))

    @staticmethod
    def _find_unlocked(
        triggers: list[LocalTrigger],
        trigger_id: str,
    ) -> LocalTrigger | None:
        return next((trigger for trigger in triggers if trigger.id == trigger_id), None)

    def _move_bad_delivery_unlocked(self, path: Path) -> None:
        target = self.failed_dir / f"{path.name}.bad"
        with suppress(OSError):
            os.replace(path, target)

    def _retry_delivery_unlocked(self, delivery: TriggerDelivery, error: str) -> bool:
        if delivery.path is None:
            return False
        if delivery.attempts + 1 >= _MAX_DELIVERY_ATTEMPTS:
            delivery.attempts += 1
            delivery.last_error = error
            failed = self.failed_dir / delivery.path.name
            self._atomic_write(failed, json.dumps(_delivery_payload(delivery), ensure_ascii=False))
            delivery.path.unlink(missing_ok=True)
            return False
        delivery.attempts += 1
        delivery.last_error = error
        target = self.inbox_dir / delivery.path.name
        self._atomic_write(target, json.dumps(_delivery_payload(delivery), ensure_ascii=False))
        delivery.path.unlink(missing_ok=True)
        return True

    def _delete_delivery_files_for_trigger_unlocked(self, trigger_id: str) -> None:
        for directory in (self.inbox_dir, self.processing_dir, self.failed_dir):
            for path in directory.iterdir():
                if not path.is_file():
                    continue
                if self._delivery_file_trigger_id(path) != trigger_id:
                    continue
                try:
                    path.unlink(missing_ok=True)
                except OSError as exc:
                    logger.warning(
                        "Trigger: failed to delete delivery file {} for deleted trigger {}: {}",
                        path,
                        trigger_id,
                        exc,
                    )

    @staticmethod
    def _delivery_file_trigger_id(path: Path) -> str | None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return None
        payload = cast(dict[str, Any], data) if isinstance(data, dict) else None
        raw = payload.get("delivery", payload) if payload is not None else None
        if not isinstance(raw, dict):
            return None
        delivery_data = cast(dict[str, Any], raw)
        trigger_id = delivery_data.get("triggerId", delivery_data.get("trigger_id", ""))
        return str(trigger_id) if trigger_id else None

    @staticmethod
    def _atomic_write(path: Path, content: str) -> None:
        atomic_write_text(path, content)


def _new_trigger_id(existing_ids: set[str]) -> str:
    for _ in range(100):
        suffix = "".join(secrets.choice(_TRIGGER_ID_ALPHABET) for _ in range(8))
        candidate = f"trg_{suffix}"
        if candidate not in existing_ids:
            return candidate
    raise TriggerStoreError("could not allocate a unique trigger id")


def _clean_name(name: str) -> str:
    stripped = " ".join(name.strip().split())
    return (stripped or "Local trigger")[:120]


def _now_ms() -> int:
    return int(time.time() * 1000)


def _delivery_payload(delivery: TriggerDelivery) -> dict[str, Any]:
    return {
        "version": 1,
        "delivery": delivery.to_dict(),
    }


def _delivery_run_record(
    delivery: TriggerDelivery,
    trigger: LocalTrigger | None,
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "kind": "local_trigger",
        "trigger_id": delivery.trigger_id,
        "delivery_id": delivery.id,
        "content": _run_record_text(delivery.content),
        "created_at_ms": delivery.created_at_ms,
        "attempts": delivery.attempts,
    }
    if delivery.last_error:
        record["last_error"] = _run_record_text(delivery.last_error)
    if trigger is not None:
        record.update(
            {
                "trigger_name": trigger.name,
                "session_key": trigger.session_key,
                "channel": trigger.channel,
                "chat_id": trigger.chat_id,
                "sender_id": trigger.sender_id,
                "origin_metadata": trigger.origin_metadata,
            }
        )
    return record


def _run_record_text(value: str) -> str:
    return truncate_text(value, _RUN_RECORD_TEXT_MAX_CHARS)
