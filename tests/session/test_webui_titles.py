from dataclasses import replace

import pytest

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

_KEY = "websocket:work"


@pytest.fixture
async def turn(tmp_path):
    sessions = SessionManager(tmp_path)
    draft = await sessions.state.get(_KEY)
    draft.metadata.update({"webui": True, REQUEST_ORIGIN_METADATA_KEY: {"turn_id": "turn-1"}})
    draft.add_message("user", "Plan a book exchange")
    await sessions.state.prepare_input(draft)
    context = RequestContext(
        "websocket", "work", session_key=_KEY, session_generation=draft.generation,
        metadata={"webui": True, WEBUI_SESSION_TOOLS_METADATA_KEY: ["work", _KEY]}, turn_id="turn-1",
    )
    try:
        yield sessions, MessageBus(), context, draft
    finally:
        await sessions.state.aclose()


async def test_rename_survives_turn_save_and_notifies_chat_once(turn):
    sessions, bus, context, draft = turn
    title = "Book exchange"
    assert await set_webui_title(sessions=sessions, bus=bus, context=context, title=title)
    draft.add_message("assistant", "Here is an invitation.")
    await sessions.state.finish_turn(draft)
    assert draft.metadata["title"] == title
    before = await sessions.state.read_header(_KEY)
    assert not await set_webui_title(sessions=sessions, bus=bus, context=context, title=title)
    assert (await sessions.state.read_header(_KEY)).revision == before.revision
    assert bus.outbound_size == 1
    message = await bus.consume_outbound()
    assert (message.channel, message.chat_id) == ("websocket", "work")
    assert isinstance(message.event, SessionUpdatedEvent) and message.event.scope == "metadata"


async def test_manual_sidebar_rename_wins_even_after_request_admission(turn):
    sessions, bus, context, _ = turn
    write_webui_sidebar_preferences({"title_overrides": {_KEY: "Pinned topic"}})
    before = await sessions.state.read_header(_KEY)
    assert not await set_webui_title(sessions=sessions, bus=bus, context=context, title="Invitation")
    after = await sessions.state.read_header(_KEY)
    assert (after.metadata, after.revision) == (before.metadata, before.revision)
    assert bus.outbound_size == 0


@pytest.mark.parametrize("replace_generation", [True, False], ids=["reset", "new-turn"])
async def test_stale_request_cannot_rename_current_turn(turn, replace_generation):
    sessions, bus, context, _ = turn
    if replace_generation:
        await sessions.state.reset(_KEY)
    else:
        await sessions.state.update_metadata(_KEY, {REQUEST_ORIGIN_METADATA_KEY: {"turn_id": "turn-2"}})
    assert not await set_webui_title(sessions=sessions, bus=bus, context=context, title="Stale name")
    assert "title" not in (await sessions.state.read_header(_KEY)).metadata
    assert bus.outbound_size == 0


@pytest.mark.parametrize("route", [{"metadata": {"webui": True}}, {"chat_id": "another-chat"}])
async def test_title_requires_own_webui_route(turn, route):
    sessions, bus, context, _ = turn
    assert not await set_webui_title(sessions=sessions, bus=bus, context=replace(context, **route), title="Wrong chat")
    assert "title" not in (await sessions.state.read_header(_KEY)).metadata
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


@pytest.mark.asyncio
async def test_background_webui_subagent_can_rename_and_notifies_parent_subagents(tmp_path):
    sessions = SessionManager(tmp_path)
    sessions.types.register(SUBAGENT)
    bus = MessageBus()
    parent_key = "websocket:parent-1"
    child_key = "websocket:child-1"
    try:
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
        # Private child notifies parent's subagents dock without broadcasting a public metadata update.
        assert bus.outbound_size == 1
        notice = await bus.consume_outbound()
        assert (notice.channel, notice.chat_id) == ("websocket", "parent-1")
        assert isinstance(notice.event, SessionUpdatedEvent) and notice.event.scope == "subagents"
    finally:
        await sessions.state.aclose()
