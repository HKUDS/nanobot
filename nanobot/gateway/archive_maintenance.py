from asyncio import sleep
from collections import deque
from collections.abc import Callable
from contextlib import AbstractContextManager
from datetime import datetime, timedelta

from loguru import logger

from nanobot.runtime_admission import RuntimeAdmission, RuntimeBusyError, RuntimeMaintenanceError
from nanobot.session.state import SessionState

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
            with idle_gate():
                cutoff = (datetime.now() - _ARCHIVE_GRACE).isoformat()
            with admission.activity():
                if not candidates:
                    candidates.extend(await state.archive_candidates(cutoff))
                elif await state.compress_archived(candidates.popleft(), cutoff):
                    delay = _UNIT_INTERVAL
            if candidates:
                delay = _UNIT_INTERVAL
        except (RuntimeBusyError, RuntimeMaintenanceError):
            continue
        except Exception:
            logger.exception("Background session archive maintenance failed")
