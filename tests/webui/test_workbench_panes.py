import asyncio

import pytest

from nanobot.agent.tools.context import RequestContext
from nanobot.bus.queue import MessageBus
from nanobot.session.manager import Session, SessionManager
from nanobot.session.webui_turns import (
    clear_websocket_turn_if_current,
    register_queued_websocket_turn_if_idle,
)
from nanobot.webui.sidebar_state import (
    read_webui_sidebar_state,
    webui_sidebar_state_path,
    write_webui_sidebar_state,
)
from nanobot.webui.workbench_panes import update_workbench_pane

ORIGIN = 'websocket:parent'
CHILD = 'websocket:child'


@pytest.fixture
async def gateway(tmp_path, monkeypatch):
    monkeypatch.setattr('nanobot.config.paths.get_data_dir', lambda: tmp_path)
    manager = SessionManager(tmp_path)
    for key in [ORIGIN, CHILD, 'websocket:a', 'websocket:b', 'websocket:c']:
        manager.save(Session(key=key, metadata={'webui': True}, messages=[{'role': 'user', 'content': key}]))
    try:
        yield manager, MessageBus(), RequestContext('websocket', 'parent', session_key=ORIGIN)
    finally:
        await manager.state.aclose()


def tabs():
    return read_webui_sidebar_state()['workbench']['tabs']


def group(panes, **kwargs):
    return {'paneKeys': panes, 'layoutPaneKeys': list(reversed(panes)), 'layout': 'grid',
            'explicit': True, 'title': 'manual', 'splitRatios': [0.4], **kwargs}


async def idle(key, operation):
    assert key == CHILD
    await operation()
    return True


async def test_concurrent_shows_respect_limit_and_preserve_unrelated_group(gateway):
    manager, bus, request = gateway
    # The standalone tab's usual key may already have been repurposed by the UI.
    other = group(['websocket:x', 'websocket:y'])
    write_webui_sidebar_state({'workbench': {'version': 1, 'tabs': {f'tab:{ORIGIN}': other}},
                              'pinned_keys': [ORIGIN]})
    children = [CHILD, 'websocket:a', 'websocket:b', 'websocket:c']
    results = await asyncio.gather(*(update_workbench_pane(manager, bus, request, key, 'show')
                                     for key in children), return_exceptions=True)
    saved = tabs()
    assert saved[f'tab:{ORIGIN}'] == other
    target = saved[f'tab:{ORIGIN}:2']
    assert target['paneKeys'][0] == ORIGIN
    assert len(target['paneKeys']) == len(set(target['paneKeys'])) == 4
    assert target['layoutPaneKeys'] == target['paneKeys']
    assert sum('full' in str(result).lower() for result in results) == 1
    assert read_webui_sidebar_state()['pinned_keys'] == [ORIGIN]
    before = webui_sidebar_state_path().stat()
    await update_workbench_pane(manager, bus, request, target['paneKeys'][1], 'show')
    assert webui_sidebar_state_path().stat().st_ino == before.st_ino


async def test_show_hide_anchor_and_retained_order(gateway):
    manager, bus, request = gateway
    anchor = group(['websocket:sibling', ORIGIN])
    write_webui_sidebar_state({'workbench': {'version': 1, 'tabs': {'custom': anchor}}})
    await update_workbench_pane(manager, bus, request, CHILD, 'show')
    assert tabs()['custom'] == {**anchor, 'paneKeys': ['websocket:sibling', ORIGIN, CHILD],
                                'layoutPaneKeys': [ORIGIN, 'websocket:sibling', CHILD], 'splitRatios': []}
    await update_workbench_pane(manager, bus, request, CHILD, 'hide')
    assert tabs()['custom'] == {**anchor, 'splitRatios': []}
    assert not await manager.state.archived_keys()


async def test_archive_restore_roundtrip_preserves_history_and_unrelated_panes(gateway):
    manager, bus, request = gateway
    await update_workbench_pane(manager, bus, request, CHILD, 'show')
    before = await manager.state.read(CHILD)
    await update_workbench_pane(manager, bus, request, CHILD, 'archive', archive_if_idle=idle)
    assert not tabs() and await manager.state.archived_keys() == [CHILD]
    with pytest.raises(ValueError, match='archived'):
        await update_workbench_pane(manager, bus, request, CHILD, 'show')
    await update_workbench_pane(manager, bus, request, CHILD, 'restore')
    assert not await manager.state.archived_keys()
    assert tabs()[f'tab:{ORIGIN}']['paneKeys'] == [ORIGIN, CHILD]
    after = await manager.state.read(CHILD)
    assert before.generation == after.generation and before.messages == after.messages


async def test_archive_refuses_no_guard_busy_queued_and_pending(gateway):
    manager, bus, request = gateway
    await update_workbench_pane(manager, bus, request, CHILD, 'show')
    original = tabs()
    with pytest.raises(ValueError, match='idle'):
        await update_workbench_pane(manager, bus, request, CHILD, 'archive')

    async def busy(_key, _operation):
        return False

    with pytest.raises(ValueError, match='busy'):
        await update_workbench_pane(manager, bus, request, CHILD, 'archive', archive_if_idle=busy)
    owner = register_queued_websocket_turn_if_idle('child', 'queued')
    try:
        with pytest.raises(ValueError, match='busy'):
            await update_workbench_pane(manager, bus, request, CHILD, 'archive', archive_if_idle=idle)
    finally:
        clear_websocket_turn_if_current('child', owner)
    await manager.state.mutate_metadata(CHILD, lambda m: m.update(pending_user_followups=[{}]))
    with pytest.raises(ValueError, match='pending'):
        await update_workbench_pane(manager, bus, request, CHILD, 'archive', archive_if_idle=idle)
    await manager.state.mutate_metadata(CHILD, lambda m: (m.pop('pending_user_followups'), m.update(runtime_checkpoint={})))
    with pytest.raises(ValueError, match='pending'):
        await update_workbench_pane(manager, bus, request, CHILD, 'archive', archive_if_idle=idle)
    assert tabs() == original and not await manager.state.archived_keys()


@pytest.mark.parametrize('target,action', [(ORIGIN, 'show'), ('websocket:missing', 'archive'),
                                          ('other:child', 'restore'), (CHILD, 'delete')])
async def test_fail_closed_on_invalid_or_missing_target(gateway, target, action):
    manager, bus, request = gateway
    with pytest.raises(ValueError):
        await update_workbench_pane(manager, bus, request, target, action, archive_if_idle=idle)
    assert not tabs() and not await manager.state.archived_keys()


@pytest.mark.parametrize('contents', ['{bad', '[]', '{"workbench":{"version":99,"tabs":{}}}'])
async def test_unreadable_preferences_not_overwritten(gateway, contents):
    manager, bus, request = gateway
    await manager.state.import_archives([])
    path = webui_sidebar_state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents)
    # A prior lenient read for display must not mask an invalid version during a write.
    read_webui_sidebar_state()
    with pytest.raises((ValueError, OSError)):
        await update_workbench_pane(manager, bus, request, CHILD, 'show')
    assert path.read_text() == contents


async def test_stale_preference_save_does_not_undo_launch(gateway):
    from nanobot.webui.sidebar_state import WebUISidebarState

    manager, bus, request = gateway
    sidebar = WebUISidebarState(manager.state)
    old = await sidebar.read()
    await update_workbench_pane(manager, bus, request, CHILD, 'show')
    saved = await sidebar.write({**old, 'pinned_keys': [ORIGIN]})
    assert saved['pinned_keys'] == [ORIGIN]
    assert tabs()[f'tab:{ORIGIN}']['paneKeys'] == [ORIGIN, CHILD]
    assert saved['workbench']['tabs'] == tabs()


async def test_restore_when_full_unarchives_history_without_evicting_a_pane(gateway):
    manager, bus, request = gateway
    full = group([ORIGIN, 'websocket:a', 'websocket:b', 'websocket:c'])
    write_webui_sidebar_state({'workbench': {'version': 1, 'tabs': {'custom': full}}})
    await update_workbench_pane(manager, bus, request, CHILD, 'archive', archive_if_idle=idle)
    response = await update_workbench_pane(manager, bus, request, CHILD, 'restore')
    assert 'restored' in response and 'full' in response
    assert not await manager.state.archived_keys() and tabs() == {'custom': full}


async def test_manual_regroup_is_not_stolen_by_origin_operations(gateway):
    manager, bus, request = gateway
    manual = group(['websocket:a', CHILD, 'websocket:b'])
    write_webui_sidebar_state({'workbench': {'version': 1, 'tabs': {'manual': manual}}})
    with pytest.raises(ValueError, match='another workbench group'):
        await update_workbench_pane(manager, bus, request, CHILD, 'show')
    await update_workbench_pane(manager, bus, request, CHILD, 'hide')
    assert tabs() == {'manual': manual}
    await update_workbench_pane(manager, bus, request, CHILD, 'archive', archive_if_idle=idle)
    assert tabs()['manual'] == group(['websocket:a', 'websocket:b'], splitRatios=[])
