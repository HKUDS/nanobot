"""Pack old session archives only when foreground gateway work is idle."""

from asyncio import sleep
from collections import deque
from collections.abc import Callable
from contextlib import AbstractContextManager
from datetime import datetime, timedelta

from loguru import logger

from nanobot.runtime_admission import RuntimeAdmission, RuntimeBusyError, RuntimeMaintenanceError
from nanobot.session.state import SessionState

# The WebUI offers undo for 8s. Measure grace from the persisted archive time,
# not the time this process noticed the archive (including after a restart).
_ARCHIVE_GRACE = timedelta(minutes=1)
_SCAN_INTERVAL = 30
_UNIT_INTERVAL = 1


async def maintain_archives(
    state: SessionState, admission: RuntimeAdmission, idle_gate: Callable[[], AbstractContextManager[None]],
) -> None:
    candidates: deque[str] = deque()
    delay = _SCAN_INTERVAL
    while True:
        await sleep(delay)
        delay = _SCAN_INTERVAL
        try:
            # Probe the gateway's live/queued work synchronously. Never hold
            # intake closed across I/O; activity accounts for the unit during
            # update preparation without excluding new turns.
            with idle_gate():
                cutoff = (datetime.now() - _ARCHIVE_GRACE).isoformat()
            with admission.activity():
                if not candidates:
                    candidates.extend(await state.archive_candidates(cutoff))
                elif await state.compress_archived(candidates.popleft(), cutoff):
                    delay = _UNIT_INTERVAL  # More units may remain even in the last archive.
            if candidates:
                delay = _UNIT_INTERVAL
        except (RuntimeBusyError, RuntimeMaintenanceError):
            continue
        except Exception:
            # Failed units remain discoverable; don't stop the gateway or retry in a tight loop.
            logger.exception("Background session archive maintenance failed")
