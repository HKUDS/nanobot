from __future__ import annotations

import itertools
import json
import re
import shlex
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
import pytest_asyncio
from agent.session_helpers import make_agent_loop

from nanobot.agent.loop import AgentLoop
from nanobot.agent.skills import SkillsLoader
from nanobot.bus.events import INBOUND_META_TRIGGER_CONTROL, InboundMessage
from nanobot.bus.outbound_events import CommandResultEvent, outbound_message_for_event
from nanobot.bus.queue import MessageBus
from nanobot.command.application import (
    BUILTIN_COMMAND_SPECS,
    build_help_text,
    builtin_command_starts_agent_turn,
    register_builtin_commands,
)
from nanobot.command.builtin import cmd_pairing, cmd_skill, cmd_stop
from nanobot.command.results import command_reply, line, message_text, render
from nanobot.command.router import CommandContext, CommandInput, CommandRouter
from nanobot.command_copy import catalog
from nanobot.config.schema import ModelPresetConfig
from nanobot.events import ContextCompactionEvent
from nanobot.goal.command import cmd_goal
from nanobot.pairing import PAIRING_COMMAND_META_KEY
from nanobot.pairing import store as pairing_store
from nanobot.pairing.events import PairingChanged
from nanobot.runtime_context import RUNTIME_CONTEXT_INPUT_META, RuntimeContextBlock
from nanobot.session.manager import SessionManager
from nanobot.triggers.local_store import LocalTriggerStore


class TestIsDispatchableCommand:
    @pytest.fixture()
    def router(self) -> CommandRouter:
        r = CommandRouter()
        register_builtin_commands(r)
        return r

    def test_dispatchable_matching_and_turn_lifecycle(self, router: CommandRouter) -> None:
        for cmd in (
            "/new",
            "/help",
            "/model",
            "/dream",
            "/dream-log",
            "/dream-restore",
            "/dream-prompt",
            "/goal",
            "/pairing",
        ):
            assert router.is_dispatchable_command(cmd), f"expected exact match: {cmd}"

        for cmd in (
            "/dream-log abc123",
            "/dream-restore def456",
            "/dream-prompt init",
            "/model fast",
            "/goal migrate the database",
            "/pairing list",
            "/pairing approve CODE",
            "/__shell pwd",
        ):
            assert router.is_dispatchable_command(cmd), f"expected prefix match: {cmd}"

        for non_cmd in ("/stop", "/restart", "!important is still ordinary text", ""):
            assert not router.is_dispatchable_command(non_cmd), f"unexpected match: {non_cmd!r}"

        for cmd in ("/NEW", "/Help", "/PAIRING", "  /new  ", "  /pairing list  "):
            assert router.is_dispatchable_command(cmd), f"expected normalized match: {cmd!r}"

        assert not router.is_dispatchable_command("/unknown")
        assert not router.is_dispatchable_command("/foo bar")
        assert router.is_dispatchable_command("/status now")
        assert router.is_dispatchable_command("/STOP extra")

        for content, expected in (
            ("/status", False),
            ("/dream-log abc123", False),
            ("/goal", False),
            ("/goal migrate the database", True),
            ("regular prompt", True),
            ("!pwd", True),
        ):
            assert builtin_command_starts_agent_turn(content) is expected, f"failed for {content!r}"


class TestMidTurnCommandDispatchedDirectly:
    @pytest.fixture()
    def router(self) -> CommandRouter:
        r = CommandRouter()
        register_builtin_commands(r)
        return r

    @pytest.fixture()
    def fake_loop(self) -> MagicMock:
        loop = MagicMock()
        loop.sessions = MagicMock()
        fake_session = MagicMock(
            key="test:chat1",
            messages=[],
            last_archived=0,
            total_message_count=0,
            clear=MagicMock(),
        )
        loop.sessions.state.get = AsyncMock(return_value=fake_session)
        loop.sessions.state.get_replay = AsyncMock(return_value=fake_session)
        loop.sessions.save = MagicMock()
        loop.sessions.invalidate = MagicMock()
        loop.schedule_background = MagicMock()
        loop._cancel_active_tasks = AsyncMock(return_value=0)
        return loop

    @pytest.fixture()
    def fake_msg(self) -> MagicMock:
        msg = MagicMock()
        msg.channel = "test"
        msg.chat_id = "chat1"
        msg.content = "/new"
        msg.metadata = {}
        return msg

    @pytest.mark.asyncio
    async def test_mid_turn_builtin_prefix_and_arg_error_dispatch(
        self,
        router: CommandRouter,
        fake_loop: MagicMock,
        fake_msg: MagicMock,
    ) -> None:
        fake_loop.sessions.state.reset = AsyncMock()
        new_ctx = CommandContext(msg=fake_msg, session=None, key="test:chat1", raw="/new", loop=fake_loop)
        new_res = await router.dispatch(new_ctx)
        assert new_res is not None
        assert "New session" in message_text(new_res)
        fake_loop.sessions.state.reset.assert_awaited_once_with("test:chat1")

        fake_loop.commands = router
        help_ctx = CommandContext(msg=fake_msg, session=None, key="test:chat1", raw="/help", loop=fake_loop)
        help_res = await router.dispatch(help_ctx)
        assert help_res is not None
        assert help_res.channel == "test"
        assert help_res.chat_id == "chat1"
        assert help_res.event.command == "/help"
        assert "/new" in message_text(help_res)
        assert "/goal <goal>" in message_text(help_res)
        assert "/pairing [list|approve <code>|deny <code>|revoke <user_id>]" in message_text(help_res)

        custom = CommandRouter()
        captured_args = []

        async def fake_handler(ctx: CommandContext) -> None:
            captured_args.append(ctx.args)
            return None

        custom.prefix("/test ", fake_handler)
        prefix_ctx = CommandContext(
            msg=MagicMock(channel="test", chat_id="c1", metadata={}),
            session=None,
            key="test:c1",
            raw="/test hello world",
            loop=MagicMock(),
        )
        await custom.dispatch(prefix_ctx)
        assert captured_args == ["hello world"]

        fake_msg.content = "/status now"
        arg_ctx = CommandContext(msg=fake_msg, session=None, key="test:chat1", raw="/status now", loop=fake_loop)
        arg_res = await router.dispatch(arg_ctx)
        assert arg_res is not None
        assert message_text(arg_res) == 'Command "/status" does not accept arguments. Did you mean "/status"?'

    @pytest.mark.asyncio
    async def test_non_command_returns_none(
        self,
        router: CommandRouter,
        fake_loop: MagicMock,
        fake_msg: MagicMock,
    ) -> None:
        for content in (
            "hello world",
            "/",
            "/tmp",
            "/tmp 看看这个目录",
            "/home/user/project",
            "/Users/alice/report.md",
            "/new/file.txt",
            "/model/preset",
            "/neaw",
            "/totally-unknown-command",
            "/tmp/file@new",
            "请看看 /home/user/project",
        ):
            ctx = CommandContext(msg=fake_msg, session=None, key="test:chat1", raw=content, loop=fake_loop)
            assert await router.dispatch(ctx) is None, f"expected None for {content!r}"
            assert not router.is_dispatchable_command(content), f"unexpected dispatchable: {content!r}"
            assert not router.is_priority(content), f"unexpected priority: {content!r}"


class TestPairingCommandDispatch:
    @pytest.fixture()
    def router(self) -> CommandRouter:
        r = CommandRouter()
        register_builtin_commands(r)
        return r

    @pytest.fixture()
    def fake_msg(self) -> MagicMock:
        msg = MagicMock()
        msg.channel = "telegram"
        msg.chat_id = "chat1"
        msg.content = "/pairing list"
        msg.metadata = {}
        return msg

    @pytest.mark.asyncio
    async def test_pairing_list_approve_and_revoke_dispatched(
        self,
        router: CommandRouter,
        fake_msg: MagicMock,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.pairing.store.list_pending",
                lambda: [
                    {
                        "code": "ABCD-EFGH",
                        "channel": "telegram",
                        "sender_id": "123",
                        "expires_at": 9999999999,
                    }
                ],
            )
            list_ctx = CommandContext(
                msg=fake_msg,
                session=None,
                key="telegram:chat1",
                raw="/pairing list",
                args="list",
                loop=MagicMock(),
            )
            list_res = await router.dispatch(list_ctx)
            assert list_res is not None
            assert "ABCD-EFGH" in message_text(list_res)
            assert list_res.metadata.get("_pairing_command") is True

        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.pairing.store.approve_code",
                lambda code, *, on_change=None: ("telegram", "123") if code == "ABCD-EFGH" else None,
            )
            fake_msg.content = "/pairing approve ABCD-EFGH"
            approve_ctx = CommandContext(
                msg=fake_msg,
                session=None,
                key="telegram:chat1",
                raw="/pairing approve ABCD-EFGH",
                args="approve ABCD-EFGH",
                loop=MagicMock(),
            )
            approve_res = await router.dispatch(approve_ctx)
            assert approve_res is not None
            assert "Approved" in message_text(approve_res)
            assert message_text(approve_res) == "Approved pairing code `ABCD-EFGH` — 123 can now access telegram"
            assert approve_res.metadata.get("_pairing_command") is True

        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.pairing.store.revoke",
                lambda ch, sid, *, on_change=None: sid == "123",
            )
            fake_msg.content = "/pairing revoke 123"
            revoke_ctx = CommandContext(
                msg=fake_msg,
                session=None,
                key="telegram:chat1",
                raw="/pairing revoke 123",
                args="revoke 123",
                loop=MagicMock(),
            )
            revoke_res = await router.dispatch(revoke_ctx)
            assert revoke_res is not None
            assert "Revoked" in message_text(revoke_res)
            assert message_text(revoke_res) == "Revoked 123 from telegram"
            assert revoke_res.metadata.get("_pairing_command") is True


def test_shipped_commands_have_complete_copy():
    root = Path(__file__).resolve().parents[2]
    languages = {f.parent.name for f in (root / "webui/src/i18n/locales").glob("*/common.json")}
    assert languages
    entries = catalog()
    for spec in BUILTIN_COMMAND_SPECS:
        for field in ("title", "description"):
            assert f"palette.{spec.command[1:]}.{field}" in entries
    seen: set[str] = set()
    for source in (root / "nanobot/command/locales").glob("*.json"):
        keys = set(json.loads(source.read_bytes()))
        assert not seen.intersection(keys), source
        seen.update(keys)
    for key, values in entries.items():
        assert set(values) == languages, key
        placeholders = set(re.findall(r"\{(\w+)\}", values["en"]))
        for lang, text in values.items():
            assert text.strip(), (key, lang)
            assert set(re.findall(r"\{(\w+)\}", text)) == placeholders, (key, lang)


@pytest.mark.asyncio
async def test_goal_usage_can_be_read_in_different_languages():
    msg = InboundMessage(channel="telegram", sender_id="user", chat_id="room", content="/goal",
                         metadata={"locale": "zh-Hant"})
    reply = await cmd_goal(CommandInput(msg, "", True))
    assert hasattr(reply, "event") and isinstance(reply.event, CommandResultEvent)
    assert reply.event.command == "/goal"
    assert message_text(reply) == "用法：/goal <長期工作說明>"
    assert render(reply.event.parts, "en") == "Usage: /goal <long-running task description>"
    help_lines = build_help_text(locale="zh-TW").splitlines()
    assert len(help_lines) == 1 + len(BUILTIN_COMMAND_SPECS)
    assert any(row.startswith("/model [preset] — 檢視") for row in help_lines)


def test_literal_output_and_parameter_values_are_not_translated(monkeypatch):
    monkeypatch.setenv("LC_ALL", "zh_CN.UTF-8")
    raw = "{preset} $&"
    msg = InboundMessage(channel="cli", sender_id="user", chat_id="direct", content="/model")
    reply = command_reply(msg, "/model", line("model.switched", preset=raw), raw)
    assert message_text(reply) == f"已切换到 `{raw}`。\n{raw}"


def test_compact_preserves_event_and_projects_localized_text():
    event = ContextCompactionEvent(compaction_id="compact-1", phase="cancelled", notify=True, reason="manual")
    out = outbound_message_for_event(channel="telegram", chat_id="room", event=event, metadata={"locale": "ja"})
    assert message_text(out) == "コンテキストの圧縮を取り消しました。"
    assert out.event is event


@pytest.mark.parametrize("count", [0, 3])
@pytest.mark.parametrize(("channel", "metadata", "expected"), [
    ("websocket", {"webui": True, "locale": "en"}, "Stopped."),
    ("websocket", {"locale": "en"}, "Stopped."),
    ("telegram", {"locale": "zh-CN"}, "已停止。"),
])
async def test_cmd_stop_feedback_by_channel(count, channel, metadata, expected):
    loop = MagicMock(_cancel_active_tasks=AsyncMock(return_value=count))
    msg = InboundMessage(channel=channel, sender_id="user", chat_id="chat", content="/stop", metadata=metadata)
    ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw=msg.content, loop=loop)

    result = await cmd_stop(ctx)

    loop._cancel_active_tasks.assert_awaited_once_with(msg.session_key)
    assert result.content == ""
    assert isinstance(result.event, CommandResultEvent) and result.event.command == "/stop"
    assert (result.channel, result.chat_id, message_text(result)) == (msg.channel, msg.chat_id, expected)


@pytest.mark.asyncio
async def test_pairing_command_notifies_after_persistence_without_a_file_watcher(tmp_path, monkeypatch):
    monkeypatch.setattr(pairing_store, "_store_path", lambda: tmp_path / "pairing.json")
    code = pairing_store.generate_code("telegram", "alice")
    bus = MessageBus()
    approved = []
    bus.subscribe(lambda _event: approved.append(pairing_store.is_approved("telegram", "alice")), PairingChanged)
    loop = MagicMock(bus=bus)
    msg = InboundMessage(channel="cli", sender_id="owner", chat_id="direct", content=f"/pairing approve {code}")
    msg.metadata = {"webui_turn_id": "pairing-turn", "_history_generation": "admitted"}
    ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw=msg.content, args=f"approve {code}", loop=loop)
    result = await cmd_pairing(ctx)
    await bus.drain()
    assert "Approved" in message_text(result) and approved == [True]
    assert result.metadata == {**msg.metadata, PAIRING_COMMAND_META_KEY: True}
    ctx.args = "approve invalid"
    msg.metadata["locale"] = "zh-TW"
    invalid = await cmd_pairing(ctx)
    assert isinstance(invalid.event, CommandResultEvent) and invalid.event.command == "/pairing"
    assert message_text(invalid) == "配對碼無效或已過期：`invalid`"
    assert invalid.metadata == {**msg.metadata, PAIRING_COMMAND_META_KEY: True}
    ctx.args = "list"
    await cmd_pairing(ctx)
    await bus.drain()
    assert approved == [True]


_SKILL_CHAT_COUNTER = itertools.count(1)


def _skill_provider(default_model: str = "test-model") -> MagicMock:
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = default_model
    provider.generation = MagicMock()
    provider.generation.max_tokens = 4096
    provider.generation.temperature = 0.1
    provider.generation.reasoning_effort = None
    return provider


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def _shared_skill_loop(tmp_path_factory) -> AgentLoop:
    base = tmp_path_factory.mktemp("skill_cmd_shared")
    workspace = base / "workspace"
    sessions = SessionManager(workspace, sessions_root=base / "sessions")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr("nanobot.agent.tools.loader.entry_points", lambda **_kwargs: ())
        loop = make_agent_loop(
            bus=MessageBus(),
            provider=_skill_provider(),
            workspace=workspace,
            model="test-model",
            context_window_tokens=8000,
            session_manager=sessions,
            model_presets={
                "default": ModelPresetConfig(
                    model="test-model",
                    max_tokens=4096,
                    context_window_tokens=8000,
                ),
            },
        )
    try:
        yield loop
    finally:
        await loop.aclose()


def _skill_ctx(
    loop: AgentLoop,
    raw: str = "/skill",
    *,
    channel: str = "cli",
    chat_id: str | None = None,
) -> CommandContext:
    resolved_chat = chat_id or f"direct-{next(_SKILL_CHAT_COUNTER)}"
    msg = InboundMessage(channel=channel, sender_id="user", chat_id=resolved_chat, content=raw)
    return CommandContext(msg=msg, session=None, key=msg.session_key, raw=raw, args="", loop=loop)


def _write_skill(base: Path, name: str, *, description: str = "", body: str = "# Skill\n") -> None:
    skill_dir = base / name
    skill_dir.mkdir(parents=True, exist_ok=True)
    frontmatter = f"---\nname: {name}\n"
    if description:
        frontmatter += f"description: {description}\n"
    frontmatter += "---\n\n"
    (skill_dir / "SKILL.md").write_text(frontmatter + body, encoding="utf-8")


def _configure_skill_loop(loop: AgentLoop, workspace: Path, *, empty_builtin: bool = True) -> AgentLoop:
    if empty_builtin:
        builtin_dir = workspace / "empty_builtin"
        builtin_dir.mkdir(exist_ok=True)
        loop.context.skills = SkillsLoader(workspace, builtin_skills_dir=builtin_dir)
    else:
        loop.context.skills = SkillsLoader(workspace)
    return loop


@pytest.mark.asyncio(loop_scope="module")
async def test_skill_command_lists_names_and_descriptions(_shared_skill_loop: AgentLoop, tmp_path: Path) -> None:
    ws_skills = tmp_path / "skills"
    ws_skills.mkdir()
    _write_skill(ws_skills, "weather", description="Get current weather and forecasts")
    _write_skill(ws_skills, "cron", description="Schedule recurring tasks")

    loop = _configure_skill_loop(_shared_skill_loop, tmp_path)
    out = await cmd_skill(_skill_ctx(loop))

    assert out.metadata.get("render_as") != "text"
    assert "Available skills (2):" in message_text(out)
    assert "**weather** — Get current weather and forecasts" in message_text(out)
    assert "**cron** — Schedule recurring tasks" in message_text(out)
    assert ".md" not in message_text(out)
    assert "/skills/" not in message_text(out)


@pytest.mark.asyncio(loop_scope="module")
async def test_skill_command_excludes_disabled(_shared_skill_loop: AgentLoop, tmp_path: Path) -> None:
    ws_skills = tmp_path / "skills"
    ws_skills.mkdir()
    _write_skill(ws_skills, "alpha", description="Alpha skill")
    _write_skill(ws_skills, "beta", description="Beta skill")

    loop = _configure_skill_loop(_shared_skill_loop, tmp_path, empty_builtin=False)
    loop.context.skills.disabled_skills = {"alpha"}

    out = await cmd_skill(_skill_ctx(loop))

    assert "alpha" not in message_text(out)
    assert "**beta** — Beta skill" in message_text(out)


@pytest.mark.asyncio(loop_scope="module")
async def test_skill_command_uses_saved_project_or_message_override(
    _shared_skill_loop: AgentLoop, tmp_path: Path,
) -> None:
    loop = _configure_skill_loop(_shared_skill_loop, tmp_path)
    projects = [tmp_path / name for name in ("alpha", "beta")]
    for project in projects:
        _write_skill(project / ".agents" / "skills", "review", description=f"Review for {project.name}")
    ctx = _skill_ctx(loop, channel="websocket")
    session = await loop.sessions.state.get(ctx.key)
    session.metadata["workspace_scope"] = {"project_path": str(projects[0]), "access_mode": "restricted"}
    await loop.sessions.state.prepare_input(session)
    assert "**review** — Review for alpha" in message_text(await cmd_skill(ctx))
    ctx.msg.metadata["workspace_scope"] = {"project_path": str(projects[1]), "access_mode": "restricted"}
    text = message_text(await cmd_skill(ctx))
    assert "**review** — Review for beta" in text
    assert "Review for alpha" not in text


@pytest.mark.asyncio(loop_scope="module")
async def test_skill_command_fallback_description(_shared_skill_loop: AgentLoop, tmp_path: Path) -> None:
    ws_skills = tmp_path / "skills"
    ws_skills.mkdir()
    _write_skill(ws_skills, "plain", description="", body="# Plain Skill\n")

    loop = _configure_skill_loop(_shared_skill_loop, tmp_path)
    out = await cmd_skill(_skill_ctx(loop))

    assert "**plain** — plain" in message_text(out)


@pytest.mark.asyncio(loop_scope="module")
async def test_skill_command_registered_on_router(_shared_skill_loop: AgentLoop, tmp_path: Path) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    loop = _configure_skill_loop(_shared_skill_loop, tmp_path)

    out = await router.dispatch(_skill_ctx(loop, "/skill"))

    assert out is not None
    assert message_text(out) == "No skills available."


@pytest.mark.asyncio
async def test_trigger_command_creates_session_bound_local_trigger(tmp_path: Path) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    store = LocalTriggerStore(tmp_path)
    loop = SimpleNamespace(workspace=tmp_path, local_trigger_store=store)
    msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-1",
        content="/trigger@nanobot_bot PR review",
        metadata={
            "webui": True,
            INBOUND_META_TRIGGER_CONTROL: True,
            RUNTIME_CONTEXT_INPUT_META: [
                RuntimeContextBlock(source="webui_automation_creation", content="Create a trigger")
            ],
            "webui_turn_id": "creation-turn",
            "remote": "client-address",
        },
    )
    ctx = CommandContext(
        msg=msg,
        session=None,
        key="websocket:chat-1",
        raw="/trigger@nanobot_bot PR review",
        loop=loop,
    )

    assert router.is_dispatchable_command("/trigger@nanobot_bot PR review") is True
    response = await router.dispatch(ctx)

    assert response is not None
    assert "Trigger created: PR review" in message_text(response)
    trigger = store.list_for_session("websocket:chat-1")[0]
    assert trigger.name == "PR review"
    assert trigger.origin_metadata == {"webui": True}
    assert trigger.channel == "websocket"
    assert trigger.chat_id == "chat-1"
    assert trigger.session_key == "websocket:chat-1"
    invocation = shlex.split(message_text(response).splitlines()[-1])
    assert invocation[:2] == ["nanobot", "trigger"]
    assert invocation[invocation.index("--workspace") + 1] == str(tmp_path)
    assert invocation[-2:] == [trigger.id, "message"]


@pytest.mark.parametrize(("channel", "metadata", "expected"), [
    ("telegram", {"message_thread_id": 5, "message_id": 17, "sender_name": "creator"}, {"message_thread_id": 5}),
    ("slack", {"slack": {"thread_ts": "5", "event": {"text": "private"}}}, {"slack": {"thread_ts": "5"}}),
    ("linear", {"linear": {"organization_id": "org", "oauth_client_id": "app"}}, {"linear": {"organization_id": "org"}}),
    ("matrix", {"thread_root_event_id": {"unexpected": "object"}, "thread_reply_to_event_id": "5"}, {"thread_reply_to_event_id": "5"}),
])
@pytest.mark.asyncio
async def test_trigger_command_binds_explicit_topic_session(
    tmp_path: Path, channel: str, metadata: dict[str, Any], expected: dict[str, Any],
) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    store = LocalTriggerStore(tmp_path)
    loop = SimpleNamespace(workspace=tmp_path, local_trigger_store=store)
    msg = InboundMessage(
        channel=channel, sender_id="user", chat_id="chat-1", content="/trigger PR review",
        session_key_override=f"{channel}:chat-1:topic:5", metadata=metadata,
    )
    ctx = CommandContext(
        msg=msg,
        session=None,
        key=msg.session_key,
        raw="/trigger PR review",
        loop=loop,
    )

    response = await router.dispatch(ctx)

    assert response is not None
    trigger = store.list_for_session(msg.session_key)[0]
    assert trigger.session_key == msg.session_key
    assert trigger.origin_metadata == expected
    assert trigger.id in message_text(response)
    assert store.list_for_session(f"{channel}:chat-1") == []


@pytest.mark.asyncio
async def test_trigger_create_storage_failure_returns_actionable_reply(tmp_path: Path) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    store = LocalTriggerStore(tmp_path)
    store.root.touch()
    msg = InboundMessage(
        channel="websocket", sender_id="user", chat_id="chat-1", content="/trigger Review",
        metadata={"webui": True, INBOUND_META_TRIGGER_CONTROL: True},
    )
    ctx = CommandContext(msg=msg, session=None, key=msg.session_key, raw=msg.content,
                         loop=SimpleNamespace(workspace=tmp_path, local_trigger_store=store))

    response = await router.dispatch(ctx)

    assert response is not None
    assert "could not save" in message_text(response).lower()
    assert "gateway log" in message_text(response).lower()
    assert not store.store_path.exists()


@pytest.mark.asyncio
async def test_trigger_command_without_name_returns_usage_only(tmp_path: Path) -> None:
    router = CommandRouter()
    register_builtin_commands(router)
    store = LocalTriggerStore(tmp_path)
    loop = SimpleNamespace(workspace=tmp_path, local_trigger_store=store)
    msg = InboundMessage(
        channel="websocket",
        sender_id="user",
        chat_id="chat-1",
        content="/trigger@nanobot_bot",
        metadata={"webui": True},
    )
    ctx = CommandContext(
        msg=msg,
        session=None,
        key="websocket:chat-1",
        raw="/trigger@nanobot_bot",
        loop=loop,
    )

    response = await router.dispatch(ctx)

    assert response is not None
    assert "Usage: /trigger <name>" in message_text(response)
    assert store.list_for_session("websocket:chat-1") == []


def test_trigger_command_is_in_help_text() -> None:
    assert "/trigger <name>" in build_help_text()
