from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.command.application import (
    builtin_command_starts_agent_turn,
    register_builtin_commands,
)
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext, CommandRouter


class TestIsDispatchableCommand:
    @pytest.fixture()
    def router(self) -> CommandRouter:
        r = CommandRouter()
        register_builtin_commands(r)
        return r

    def test_dispatchable_matching_and_turn_lifecycle(self, router: CommandRouter) -> None:
        # Exact commands match.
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

        # Prefix commands match.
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

        # Priority commands and ordinary text do not match.
        for non_cmd in ("/stop", "/restart", "!important is still ordinary text", ""):
            assert not router.is_dispatchable_command(non_cmd), f"unexpected match: {non_cmd!r}"

        # Case-insensitive and whitespace-stripped matching.
        for cmd in ("/NEW", "/Help", "/PAIRING", "  /new  ", "  /pairing list  "):
            assert router.is_dispatchable_command(cmd), f"expected normalized match: {cmd!r}"

        # Argument-validation matching applies only to registered commands.
        assert not router.is_dispatchable_command("/unknown")
        assert not router.is_dispatchable_command("/foo bar")
        assert router.is_dispatchable_command("/status now")
        assert router.is_dispatchable_command("/STOP extra")

        # Built-in command agent-turn lifecycle classification.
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
    """Verify that commands matching is_dispatchable_command() are dispatched
    correctly when session=None (the mid-turn path)."""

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
        # /new dispatched with session=None resets session state.
        fake_loop.sessions.state.reset = AsyncMock()
        new_ctx = CommandContext(msg=fake_msg, session=None, key="test:chat1", raw="/new", loop=fake_loop)
        new_res = await router.dispatch(new_ctx)
        assert new_res is not None
        assert "New session" in message_text(new_res)
        fake_loop.sessions.state.reset.assert_awaited_once_with("test:chat1")

        # /help dispatched with session=None lists core commands and emits command event.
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

        # Prefix command populates ctx.args.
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

        # Exact command given arguments returns helpful suggestion.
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
        # /pairing list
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

        # /pairing approve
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

        # /pairing revoke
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
