"""Gateway workbench layout changes for an already owner-validated child session."""

from __future__ import annotations

import asyncio
import weakref
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from nanobot.agent.tools.context import RequestContext
from nanobot.bus.queue import MessageBus
from nanobot.events import AgentEvent
from nanobot.session.manager import SessionManager
from nanobot.session.recovery import (
    PENDING_FOLLOWUPS_KEY,
    PENDING_USER_TURN_KEY,
    RECOVERY_METADATA_KEY,
    RUNTIME_CHECKPOINT_KEY,
    recovery_state_from_metadata,
)
from nanobot.session.webui_turns import latest_live_websocket_turn
from nanobot.utils.cancellation import shield_and_drain
from nanobot.webui.session_identity import is_valid_webui_chat_id, webui_chat_id, webui_session_key
from nanobot.webui.sidebar_state import (
    MAX_WORKBENCH_PANES,
    ensure_webui_archives_imported,
    mutate_workbench_tabs,
)

# The execution owner must exclude queued and active work through the write.
ArchiveIfIdle = Callable[[str, Callable[[], Awaitable[None]]], Awaitable[bool]]
_Tabs = dict[str, dict[str, Any]]
_operation_locks: weakref.WeakKeyDictionary[SessionManager, asyncio.Lock] = weakref.WeakKeyDictionary()


@dataclass(frozen=True)
class WorkbenchChanged(AgentEvent):
    """Invalidate the authenticated clients' workbench and session catalog, not a chat transcript."""

    child_key: str
    archived: bool = False


def _group(tabs: _Tabs, pane: str) -> str | None:
    return next((key for key, tab in tabs.items() if pane in tab['paneKeys']), None)


def _show(tabs: _Tabs, origin: str, child: str) -> bool:
    anchor = _group(tabs, origin)
    existing = _group(tabs, child)
    if existing is not None:
        if existing == anchor:
            return False
        # A user has deliberately grouped this pane somewhere else. Do not
        # dismantle their group or rehome its remaining standalone pane.
        raise ValueError('The pane is already in another workbench group.')
    if anchor is None:
        base = anchor = f'tab:{origin}'
        suffix = 1
        while anchor in tabs:
            suffix += 1
            anchor = f'{base}:{suffix}'
        tabs[anchor] = {'explicit': False, 'title': None, 'paneKeys': [origin],
                        'layoutPaneKeys': [origin], 'layout': 'columns', 'splitRatios': []}
    tab = tabs[anchor]
    if len(tab['paneKeys']) >= MAX_WORKBENCH_PANES:
        raise ValueError('The originating workbench is full.')
    tab['paneKeys'].append(child)
    tab['layoutPaneKeys'].append(child)
    tab['splitRatios'] = []
    return True


def _hide(tabs: _Tabs, origin: str, child: str, *, archiving: bool) -> bool:
    existing = _group(tabs, child)
    if existing is None or (not archiving and origin not in tabs[existing]['paneKeys']):
        return False
    tab = tabs[existing]
    tab['paneKeys'].remove(child)
    tab['layoutPaneKeys'].remove(child)
    if not tab['paneKeys'] or (len(tab['paneKeys']) == 1 and not tab['explicit']):
        del tabs[existing]
    else:
        tab['splitRatios'] = []
    return True


async def update_workbench_pane(
    sessions: SessionManager, bus: MessageBus, request: RequestContext, child_key: str, action: str,
    *, archive_if_idle: ArchiveIfIdle | None = None,
) -> str:
    """Change only a known target. MCP checks the request and durable ownership before calling."""
    origin = webui_session_key(request.chat_id)
    chat_id = webui_chat_id(child_key)
    if (request.channel != 'websocket' or not is_valid_webui_chat_id(request.chat_id)
            or request.session_key != origin or not is_valid_webui_chat_id(chat_id) or child_key == origin):
        raise ValueError('Invalid workbench target or origin.')
    if action not in ('show', 'hide', 'archive', 'restore'):
        raise ValueError('Unknown workbench operation.')

    async def change() -> str:
        # The sidebar lock serializes layout patches with preference writes. This
        # outer lock also orders operations spanning the archive store and layout.
        async with _operation_locks.setdefault(sessions, asyncio.Lock()):
            await ensure_webui_archives_imported(sessions.state)
            header = await sessions.state.read_header(child_key)
            if header is None or not header.policy.persist:
                raise ValueError('The saved workbench session no longer exists.')

            async def notify() -> None:
                await bus.publish_event(WorkbenchChanged(child_key, archived=action == 'archive'),
                                        channel='websocket', chat_id='*')

            if action == 'archive':
                if archive_if_idle is None:
                    raise ValueError('Cannot verify the session is idle; archive unavailable.')

                async def archive() -> None:
                    current = await sessions.state.read_header(child_key)
                    if current is None or current.generation != header.generation:
                        raise ValueError('The workbench session changed; archive refused.')
                    recovery = recovery_state_from_metadata(current.metadata)
                    if (current.metadata.keys() & {PENDING_FOLLOWUPS_KEY, PENDING_USER_TURN_KEY, RUNTIME_CHECKPOINT_KEY}
                            or (RECOVERY_METADATA_KEY in current.metadata and (not recovery or recovery['status'] != 'recovered'))):
                        raise ValueError('The session has pending or interrupted work; archive refused.')
                    if latest_live_websocket_turn(chat_id) is not None:
                        raise ValueError('The session is busy or queued; archive refused.')
                    await sessions.state.set_archived([child_key], True)
                    try:
                        await asyncio.to_thread(mutate_workbench_tabs, lambda tabs: _hide(tabs, origin, child_key, archiving=True))
                    finally:
                        # Even if the filesystem write fails, SQLite changed;
                        # notify subscribers. Retrying repairs the layout.
                        await notify()

                if not await archive_if_idle(child_key, archive):
                    raise ValueError('The session is busy or queued; archive refused.')
                return 'Session archived; its history is preserved.'
            if action == 'hide':
                await asyncio.to_thread(mutate_workbench_tabs, lambda tabs: _hide(tabs, origin, child_key, archiving=False))
                await notify()
                return 'Pane hidden from the originating workbench.'
            if action == 'restore':
                await sessions.state.set_archived([child_key], False)
                try:
                    await asyncio.to_thread(mutate_workbench_tabs, lambda tabs: _show(tabs, origin, child_key))
                except ValueError as exc:
                    return f'Session restored to the sidebar. Pane not opened: {exc}'
                finally:
                    await notify()
                return 'Session restored in the originating workbench.'
            if child_key in await sessions.state.archived_keys():
                raise ValueError('The session is archived; restore it first.')
            await asyncio.to_thread(mutate_workbench_tabs, lambda tabs: _show(tabs, origin, child_key))
            await notify()
            return 'Pane shown in the originating workbench.'

    return await shield_and_drain(change())
