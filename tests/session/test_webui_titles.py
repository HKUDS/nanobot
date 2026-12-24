import itertools
from dataclasses import replace

import pytest
import pytest_asyncio

from nanobot.agent.subagent import SUBAGENT, SUBAGENT_METADATA_KEY
from nanobot.agent.tools.context import RequestContext
from nanobot.bus.outbound_events import SessionUpdatedEvent
from nanobot.bus.queue import MessageBus
from nanobot.session.manager import SessionManager, SessionPolicy
from nanobot.session.recovery import REQUEST_ORIGIN_METADATA_KEY
from nanobot.session.types import SESSION_TYPE_KEY
from nanobot.session.webui_titles import set_webui_title
from nanobot.webui.metadata import WEBUI_SESSION_TOOLS_METADATA_KEY
from nanobot.webui.sidebar_state import write_webui_sidebar_preferences
from nanobot.webui.title_context import WEBUI_TITLE_MAX_CHARS, normalize_webui_title

_TURN_COUNTER = itertools.count(1)


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def _shared_sessions(tmp_path_factory):
    base = tmp_path_factory.mktemp("webui_titles_shared")
    sessions = SessionManager(base / "workspace", sessions_root=base / "sessions")
    sessions.types.register(SUBAGENT)
    try:
        yield sessions
    finally:
        await sessions.state.aclose()


@pytest_asyncio.fixture(loop_scope="module")
async def turn(_shared_sessions):
    chat_id = f"work-{next(_TURN_COUNTER)}"
    key = f"websocket:{chat_id}"
    draft = await _shared_sessions.state.get(key)
    draft.metadata.update({"webui": True, REQUEST_ORIGIN_METADATA_KEY: {"turn_id": "turn-1"}})
    draft.add_message("user", "Plan a book exchange")
    await _shared_sessions.state.prepare_input(draft)
    context = RequestContext(
        "websocket", chat_id, session_key=key, session_generation=draft.generation,
        metadata={"webui": True, WEBUI_SESSION_TOOLS_METADATA_KEY: [chat_id, key]}, turn_id="turn-1",
    )
    yield _shared_sessions, MessageBus(), context, draft, chat_id, key


@pytest.mark.asyncio(loop_scope="module")
async def test_rename_survives_turn_save_and_notifies_chat_once(turn):
    sessions, bus, context, draft, chat_id, key = turn
    title = "Book exchange"
    assert await set_webui_title(sessions=sessions, bus=bus, context=context, title=title)
    draft.add_message("assistant", "Here is an invitation.")
    await sessions.state.finish_turn(draft)
    assert draft.metadata["title"] == title
    before = await sessions.state.read_header(key)
    assert not await set_webui_title(sessions=sessions, bus=bus, context=context, title=title)
    assert (await sessions.state.read_header(key)).revision == before.revision
    assert bus.outbound_size == 1
    message = await bus.consume_outbound()
    assert (message.channel, message.chat_id) == ("websocket", chat_id)
    assert isinstance(message.event, SessionUpdatedEvent) and message.event.scope == "metadata"


@pytest.mark.asyncio(loop_scope="module")
async def test_manual_sidebar_rename_wins_even_after_request_admission(turn):
    sessions, bus, context, _, _chat_id, key = turn
    write_webui_sidebar_preferences({"title_overrides": {key: "Pinned topic"}})
    before = await sessions.state.read_header(key)
    assert not await set_webui_title(sessions=sessions, bus=bus, context=context, title="Invitation")
    after = await sessions.state.read_header(key)
    assert (after.metadata, after.revision) == (before.metadata, before.revision)
    assert bus.outbound_size == 0


@pytest.mark.asyncio(loop_scope="module")
@pytest.mark.parametrize("replace_generation", [True, False], ids=["reset", "new-turn"])
async def test_stale_request_cannot_rename_current_turn(turn, replace_generation):
    sessions, bus, context, _, _chat_id, key = turn
    if replace_generation:
        await sessions.state.reset(key)
    else:
        await sessions.state.update_metadata(key, {REQUEST_ORIGIN_METADATA_KEY: {"turn_id": "turn-2"}})
    assert not await set_webui_title(sessions=sessions, bus=bus, context=context, title="Stale name")
    assert "title" not in (await sessions.state.read_header(key)).metadata
    assert bus.outbound_size == 0


@pytest.mark.asyncio(loop_scope="module")
@pytest.mark.parametrize("route", [{"metadata": {"webui": True}}, {"chat_id": "another-chat"}])
async def test_title_requires_own_webui_route(turn, route):
    sessions, bus, context, _, _chat_id, key = turn
    assert not await set_webui_title(sessions=sessions, bus=bus, context=replace(context, **route), title="Wrong chat")
    assert "title" not in (await sessions.state.read_header(key)).metadata
    assert bus.outbound_size == 0


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("  Book   exchange  ", "Book exchange"),
        ("👩‍💻 Team Standup", "👩‍💻 Team Standup"),
        ("🛠️ WebUI Refactor", "🛠️ WebUI Refactor"),
        ("<think>hidden</think> Book exchange", "Book exchange"),
        ("a" * WEBUI_TITLE_MAX_CHARS, "a" * WEBUI_TITLE_MAX_CHARS),
        ("a" * (WEBUI_TITLE_MAX_CHARS + 1), None),
        ("Line1\nLine2", None),
        ("Tab\there", None),
        ("Esc\x1b[31m", None),
        ("Bidi\u202espoof", None),
        ("<think>only reasoning</think>", None),
        ("   ", None),
        (123, None),
    ],
)
def test_normalize_webui_title(raw, expected):
    assert normalize_webui_title(raw) == expected


@pytest.mark.asyncio(loop_scope="module")
async def test_background_webui_subagent_can_rename_and_notifies_parent_subagents(_shared_sessions):
    sessions = _shared_sessions
    bus = MessageBus()
    parent_key = "websocket:parent-1"
    child_key = "websocket:child-1"
    await sessions.state.get_header(parent_key)
    child = await sessions.state.create_child(
        parent_key,
        child_key,
        metadata={
            "webui": True,
            SESSION_TYPE_KEY: SUBAGENT.name,
            SUBAGENT_METADATA_KEY: {"task_id": "child-1", "state": "running"},
            REQUEST_ORIGIN_METADATA_KEY: {"turn_id": "subagent:child-1"},
        },
        content=None,
        policy=SessionPolicy(),
    )
    context = RequestContext(
        "websocket",
        "child-1",
        session_key=child_key,
        session_generation=child.generation,
        metadata={"webui": True, WEBUI_SESSION_TOOLS_METADATA_KEY: ["child-1", child_key]},
        turn_id="subagent:child-1",
    )
    assert await set_webui_title(sessions=sessions, bus=bus, context=context, title="Beijing weather")
    header = await sessions.state.read_header(child_key)
    assert header is not None and header.metadata["title"] == "Beijing weather"
    assert bus.outbound_size == 1
    notice = await bus.consume_outbound()
    assert (notice.channel, notice.chat_id) == ("websocket", "parent-1")
    assert isinstance(notice.event, SessionUpdatedEvent) and notice.event.scope == "subagents"
