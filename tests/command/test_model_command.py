from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from agent.session_helpers import make_agent_loop

from nanobot.agent.goal_permission import goal_mutation_allowed
from nanobot.agent.loop import AgentLoop
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.command.application import (
    build_help_text,
    builtin_command_palette,
    register_builtin_commands,
)
from nanobot.command.builtin import cmd_model
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext, CommandExpansion, CommandInput, CommandRouter
from nanobot.config.schema import ModelPresetConfig
from nanobot.goal.command import cmd_goal, register_goal_command
from nanobot.session.history_visibility import HIDDEN_HISTORY_META
from nanobot.session.model_selection import SessionModelPreset


def _provider(default_model: str, max_tokens: int = 123) -> MagicMock:
    provider = MagicMock(provider_name="custom")
    provider.get_default_model.return_value = default_model
    provider.generation = SimpleNamespace(
        max_tokens=max_tokens,
        temperature=0.1,
        reasoning_effort=None,
    )
    return provider


def _make_loop(tmp_path, *, preset_snapshot_loader=None, model_presets=None) -> AgentLoop:
    return make_agent_loop(
        bus=MessageBus(),
        provider=_provider("base-model", max_tokens=123),
        workspace=tmp_path,
        model="base-model",
        context_window_tokens=1000,
        model_presets=model_presets or {
            "default": ModelPresetConfig(
                model="base-model",
                max_tokens=123,
                context_window_tokens=1000,
            ),
            "fast": ModelPresetConfig(
                model="openai/gpt-4.1",
                max_tokens=4096,
                context_window_tokens=32_768,
            ),
        },
        preset_snapshot_loader=preset_snapshot_loader,
    )


def _ctx(loop: AgentLoop, raw: str, args: str = "") -> CommandContext:
    msg = InboundMessage(channel="cli", sender_id="user", chat_id="direct", content=raw)
    return CommandContext(msg=msg, session=None, key=msg.session_key, raw=raw, args=args, loop=loop)


def _ctx_session(loop: AgentLoop, raw: str, args: str = "") -> CommandContext:
    msg = InboundMessage(channel="cli", sender_id="user", chat_id="direct", content=raw)
    return CommandContext(
        msg=msg, session=loop.sessions.get_or_create(msg.session_key),
        key=msg.session_key, raw=raw, args=args, loop=loop,
        is_user_turn=True,
    )


def _saved_model_preset(loop: AgentLoop, session_key: str = "cli:direct") -> str | None:
    session = loop.sessions.get_or_create(session_key)
    return SessionModelPreset.from_metadata(session.metadata).base_preset


@pytest.mark.asyncio
async def test_model_command_listing_switching_and_session_isolation(tmp_path) -> None:
    # Subcase 1: list presets, switch to fast, survive /new, isolate other sessions, switch back to default
    case_dir = tmp_path / "lifecycle"
    case_dir.mkdir()
    loop = _make_loop(case_dir)

    listed = await cmd_model(_ctx(loop, "/model"))
    assert "Current model: `base-model`" in message_text(listed)
    assert "Current preset: `default`" in message_text(listed)
    assert "Available presets: `default`, `fast`" in message_text(listed)
    assert "`fast`" in message_text(listed)
    assert listed.metadata == {}

    switched = await cmd_model(_ctx(loop, "/model fast", args="fast"))
    assert "Switched model preset to `fast`." in message_text(switched)
    assert "Scope: current session" in message_text(switched)
    assert "Model: `openai/gpt-4.1`" in message_text(switched)
    assert _saved_model_preset(loop) == "fast"
    assert loop.runtime_resolver.model_preset is None
    assert loop.runtime_resolver.runtime.model == "base-model"

    await loop.process_direct("/new", session_key="cli:direct")
    assert _saved_model_preset(loop) == "fast"
    status = await loop.process_direct("/status", session_key="cli:direct")
    assert status is not None and "openai/gpt-4.1" in message_text(status)

    other = InboundMessage(channel="cli", sender_id="user", chat_id="other", content="/model")
    other_out = await cmd_model(
        CommandContext(msg=other, session=None, key=other.session_key, raw="/model", loop=loop)
    )
    assert "Current preset: `default`" in message_text(other_out)
    assert _saved_model_preset(loop) == "fast"

    back = await cmd_model(_ctx(loop, "/model default", args="default"))
    assert "Switched model preset to `default`." in message_text(back)
    assert _saved_model_preset(loop) == "default"
    assert loop.runtime_resolver.model_preset is None
    assert loop.runtime_resolver.runtime.model == "base-model"
    assert loop.runtime_resolver.runtime.context_window_tokens == 1000

    # Subcase 2: canonical preset names with spaces (case-insensitive matching)
    spaces_dir = tmp_path / "canonical_spaces"
    spaces_dir.mkdir()
    spaces_loop = _make_loop(
        spaces_dir,
        model_presets={
            "default": ModelPresetConfig(model="base-model"),
            "Deep Research": ModelPresetConfig(model="deep-model"),
        },
    )
    spaced_out = await cmd_model(_ctx(spaces_loop, "/model deep research", args="deep research"))
    assert "Switched model preset to `Deep Research`." in message_text(spaced_out)
    assert _saved_model_preset(spaces_loop) == "Deep Research"

    # Subcase 3: exact and prefix router dispatch formatting
    router_dir = tmp_path / "router_dispatch"
    router_dir.mkdir()
    router = CommandRouter()
    register_builtin_commands(router)
    router_loop = _make_loop(router_dir)
    dispatched = await router.dispatch(_ctx(router_loop, "/model fast"))
    assert dispatched is not None
    assert dispatched.channel == "cli"
    assert dispatched.chat_id == "direct"
    assert dispatched.metadata == {}
    assert message_text(dispatched) == "\n".join([
        "Switched model preset to `fast`.",
        "- Scope: current session",
        "- Model: `openai/gpt-4.1`",
        "- Context window: 32768",
        "- Max output tokens: 4096",
    ])
    assert _saved_model_preset(router_loop) == "fast"

    # The Codex provider reserves context locally but sends no output limit.
    codex_loop = _make_loop(tmp_path / "codex", model_presets={
        "codex": ModelPresetConfig(model="openai-codex/gpt-6.3-astra", max_tokens=1),
    })
    codex_loop.runtime_resolver.runtime.provider.provider_name = "openai_codex"
    codex = await cmd_model(_ctx(codex_loop, "/model codex", args="codex"))
    assert "Switched model preset" in message_text(codex)
    assert "Max output tokens" not in message_text(codex)


@pytest.mark.asyncio
async def test_model_command_errors_and_removed_preset_recovery(tmp_path) -> None:
    # Subcase 1: unknown preset keeps existing state intact
    unknown_dir = tmp_path / "unknown"
    unknown_dir.mkdir()
    unknown_loop = _make_loop(unknown_dir)
    unknown_out = await cmd_model(_ctx(unknown_loop, "/model missing", args="missing"))
    assert "Model preset `missing` not found." in message_text(unknown_out)
    assert '"model_preset' not in message_text(unknown_out)
    assert "Available presets: `default`, `fast`" in message_text(unknown_out)
    assert unknown_loop.runtime_resolver.model_preset is None
    assert unknown_loop.runtime_resolver.runtime.model == "base-model"

    # Subcase 2: provider configuration errors on switch and status inspection
    provider_dir = tmp_path / "provider_error"
    provider_dir.mkdir()

    def fail_preset(_name: str):
        raise ValueError("No API key configured for provider 'openai'.")

    provider_loop = _make_loop(provider_dir, preset_snapshot_loader=fail_preset)
    switched = await cmd_model(_ctx(provider_loop, "/model fast", args="fast"))
    session = provider_loop.sessions.get_or_create("cli:direct")
    session.metadata.update(SessionModelPreset("fast").metadata_update())
    provider_loop.sessions.save(session)
    status = await cmd_model(_ctx(provider_loop, "/model"))
    assert "Could not switch model preset" in message_text(switched)
    assert "No API key configured for provider 'openai'." in message_text(switched)
    assert "Current selection error" in message_text(status)
    assert "No API key configured for provider 'openai'." in message_text(status)

    # Subcase 3: removed session preset reported and recovered via /model default
    removed_dir = tmp_path / "removed"
    removed_dir.mkdir()
    removed_loop = _make_loop(removed_dir)
    removed_session = removed_loop.sessions.get_or_create("cli:direct")
    removed_session.metadata.update(SessionModelPreset("removed").metadata_update())
    removed_loop.sessions.save(removed_session)
    removed_status = await removed_loop.process_direct("/model", session_key="cli:direct")
    recovered = await removed_loop.process_direct("/model default", session_key="cli:direct")
    assert removed_status is not None
    assert "Model preset `removed` not found." in message_text(removed_status)
    assert "Available presets: `default`, `fast`" in message_text(removed_status)
    assert "Switch with `/model <preset>`" in message_text(removed_status)
    assert recovered is not None
    assert "Switched model preset to `default`." in recovered.content
    assert _saved_model_preset(removed_loop) == "default"


@pytest.mark.asyncio
async def test_goal_command_expansion_and_router_registration(tmp_path) -> None:
    # Subcase 1: expansion preserves task, media, metadata, and visible command with/without session
    task = "检查 /tmp/project\n保留现有文件。"
    command = f"/goal {task}"
    for with_session in (False, True):
        case_dir = tmp_path / f"expand_session_{with_session}"
        case_dir.mkdir()
        loop = _make_loop(case_dir)
        ctx = _ctx_session(loop, command, args=task)
        ctx.msg.media = ["attachment.png"]
        ctx.msg.metadata = {"request_id": "request-1"}
        ctx.session = await loop.sessions.state.get(ctx.key) if with_session else None
        expansion = await cmd_goal(CommandInput(ctx.msg, ctx.args, ctx.is_user_turn))
        assert isinstance(expansion, CommandExpansion), f"with_session={with_session}"
        out = await loop._prepare_command_expansion(ctx, expansion)
        assert isinstance(out, InboundMessage), f"with_session={with_session}"
        assert ctx.msg.content == command
        assert out.content == task
        assert out.media == ["attachment.png"]
        assert out.metadata["request_id"] == "request-1"
        assert out.metadata["original_command"] == "/goal"
        assert out.metadata["original_content"] == command
        assert out.metadata["goal_requested"] is True
        assert out.metadata[HIDDEN_HISTORY_META] == {"kind": "goal_request"}
        assert goal_mutation_allowed() is False
        session = loop.sessions.get_or_create(ctx.key)
        assert [(row["role"], row["content"]) for row in session.messages] == [
            ("user", command),
        ]
        assert session.messages[0]["_command"] is True
        assert session.messages[0]["media"] == ["attachment.png"]

    # Subcase 2: registered on builtin router and independently via register_goal_command
    for label, register in (
        ("builtin", register_builtin_commands),
        ("independent", register_goal_command),
    ):
        case_dir = tmp_path / f"router_{label}"
        case_dir.mkdir()
        router = CommandRouter()
        register(router)
        loop = _make_loop(case_dir)

        usage = await router.dispatch(_ctx(loop, "/goal"))
        assert isinstance(usage, OutboundMessage), label
        assert (usage.channel, usage.chat_id) == ("cli", "direct")
        assert message_text(usage) == "Usage: /goal <long-running task description>"
        assert usage.metadata == {}

        ctx = _ctx_session(loop, "/goal ship it", args="ship it" if label == "builtin" else "")
        ctx.session = await loop.sessions.state.get(ctx.key)
        out = await router.dispatch(ctx)
        assert isinstance(out, CommandExpansion), label
        assert out.message.content == "ship it"
        assert out.message.metadata["goal_requested"] is True
        assert goal_mutation_allowed() is False


@pytest.mark.asyncio
async def test_goal_command_rejects_transient_session_and_internal_turn(tmp_path, monkeypatch) -> None:
    # Subcase 1: rejects transient session without mutating history (with/without preloaded session)
    for with_session in (False, True):
        case_dir = tmp_path / f"transient_{with_session}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            loop = _make_loop(case_dir)
            loop.runtime_resolver.runtime.provider.aclose = AsyncMock()
            ctx = _ctx(loop, "/goal keep going", args="keep going")
            ctx.is_user_turn = True
            ctx.msg.metadata = {"request_id": "request-1"}
            session = await loop.sessions.state.register_transient(ctx.key)
            session.add_message("user", "Earlier private message")
            await loop.sessions.state.prepare_input(session)
            ctx.session = session if with_session else None
            prepare_input = AsyncMock(wraps=loop.sessions.state.prepare_input)
            mp.setattr(loop.sessions.state, "prepare_input", prepare_input)
            try:
                expansion = await cmd_goal(CommandInput(ctx.msg, ctx.args, ctx.is_user_turn))
                assert isinstance(expansion, CommandExpansion), f"with_session={with_session}"
                out = await loop._prepare_command_expansion(ctx, expansion)

                assert isinstance(out, OutboundMessage), f"with_session={with_session}"
                assert (
                    message_text(out)
                    == "Goals can't start in a temporary session. Use a persistent session for `/goal`."
                )
                assert out.metadata == {"request_id": "request-1"}
                prepare_input.assert_not_awaited()
                assert [row["content"] for row in session.messages] == ["Earlier private message"]
                current = await loop.sessions.state.read(ctx.key)
                assert current is not None and not current.policy.persist
                assert [row["content"] for row in current.messages] == ["Earlier private message"]
                assert loop.sessions.read_session_file(ctx.key) is None
            finally:
                await loop.aclose()

    # Subcase 2: rejects non-user / internal turns
    internal_dir = tmp_path / "internal_turn"
    internal_dir.mkdir()
    loop = _make_loop(internal_dir)
    ctx = CommandContext(
        msg=InboundMessage(
            channel="cli",
            sender_id="system",
            chat_id="direct",
            content="/goal internal work",
        ),
        session=MagicMock(),
        key="cli:direct",
        raw="/goal internal work",
        args="internal work",
        loop=loop,
        is_user_turn=False,
    )
    out = await cmd_goal(CommandInput(ctx.msg, ctx.args, ctx.is_user_turn))
    assert isinstance(out, OutboundMessage)
    assert "only be started by a user" in message_text(out)


def test_model_and_goal_commands_in_help_and_palette() -> None:
    palette = builtin_command_palette()

    model = next(item for item in palette if item["command"] == "/model")
    assert model["arg_hint"] == "[preset]"
    assert model["lifecycle"] == "side_channel"
    assert model["accepts_args"] is True
    assert "/model [preset]" in build_help_text()

    goal = next(item for item in palette if item["command"] == "/goal")
    assert goal == {
        "command": "/goal",
        "title": "Long-running goal",
        "description": "Have the assistant keep working toward this goal.",
        "icon": "activity",
        "arg_hint": "<goal>",
        "lifecycle": "agent_turn_with_args",
        "accepts_args": True,
    }
    commands = [item["command"] for item in palette]
    goal_index = commands.index("/goal")
    assert commands[goal_index - 1:goal_index + 3] == ["/model", "/goal", "/cancel_goal", "/trigger"]
    cancel = next(item for item in palette if item["command"] == "/cancel_goal")
    assert cancel["lifecycle"] == "side_channel"
    assert cancel["accepts_args"] is False
    help_text = build_help_text(locale="en")
    assert f"/goal <goal> — {goal['description']}" in help_text
    assert "/cancel_goal" in help_text
