from __future__ import annotations

import asyncio
import io
import signal
from contextlib import nullcontext
from unittest.mock import AsyncMock, MagicMock

import pytest
from rich.console import Console
from typer.testing import CliRunner

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import (
    ProgressEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
    TurnFailureNotice,
    outbound_message_for_event,
)
from nanobot.cli import terminal as cli_terminal
from nanobot.cli.commands import app
from nanobot.command.results import command_reply
from nanobot.config.schema import Config

runner = CliRunner()


@pytest.mark.parametrize("reply", ["plain", "streamed", "internal_failure", "interrupt"])
def test_interactive_agent_routes_a_complete_user_turn(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
    reply: str,
) -> None:
    config = Config()
    config.agents.defaults.workspace = str(tmp_path / "workspace")
    seen: dict[str, object] = {}
    renderers: list[object] = []

    class _Renderer:
        def __init__(self, **_kwargs: object) -> None:
            self.streamed = False
            self.header_printed = False
            self.deltas: list[str] = []
            self.ends: list[bool] = []
            self.closed = 0
            renderers.append(self)

        async def on_delta(self, content: str) -> None:
            self.streamed = True
            self.deltas.append(content)

        async def on_end(self, *, resuming: bool = False) -> None:
            self.ends.append(resuming)

        async def close(self) -> None:
            self.closed += 1

        def stop_for_input(self) -> None:
            return None

    class _AgentLoop:
        @classmethod
        def from_config(cls, _config, bus, **kwargs):
            instance = cls(bus)
            seen["builtin_assembly"] = kwargs["builtin_assembly"]
            seen["loop"] = instance
            return instance

        def __init__(self, bus) -> None:
            self.bus = bus
            self.stopped = asyncio.Event()
            self.aclose_calls = 0

        async def run(self) -> None:
            message = await self.bus.consume_inbound()
            seen["inbound"] = message
            if reply == "interrupt":
                signal.raise_signal(signal.SIGINT)
                stop = await self.bus.consume_inbound()
                seen["stop"] = (stop.session_key, stop.content)
                await self.bus.publish_outbound(command_reply(stop, "/stop", outcome="stopped"))
                followup = await self.bus.consume_inbound()
                seen["followup"] = (followup.session_key, followup.content)
                await self.bus.publish_outbound(OutboundMessage(message.channel, message.chat_id, "new answer"))
            elif reply == "internal_failure":
                await self.bus.publish_event(
                    StreamDeltaEvent(content="partial answer"),
                    channel=message.channel, chat_id=message.chat_id,
                )
                await self.bus.publish_event(
                    TurnFailureNotice(failure_kind="internal"),
                    channel=message.channel, chat_id=message.chat_id,
                )
            elif reply == "streamed":
                for event in (
                    StreamDeltaEvent(content="hello "),
                    StreamDeltaEvent(content="world"),
                    StreamEndEvent(),
                    StreamedResponseEvent(),
                ):
                    await self.bus.publish_outbound(
                        outbound_message_for_event(
                            channel=message.channel,
                            chat_id=message.chat_id,
                            event=event,
                            content="hello world" if isinstance(event, StreamedResponseEvent) else None,
                        )
                    )
            else:
                await self.bus.publish_outbound(
                    OutboundMessage(
                        channel=message.channel,
                        chat_id=message.chat_id,
                        content="hello world",
                    )
                )
            await self.stopped.wait()

        def stop(self) -> None:
            self.stopped.set()

        async def aclose(self) -> None:
            self.aclose_calls += 1

    inputs = ["hello nanobot", "try again", KeyboardInterrupt()] if reply == "interrupt" else ["hello nanobot", "exit"]
    read_input = AsyncMock(side_effect=inputs)
    print_response = MagicMock()
    print_notice = AsyncMock()
    monkeypatch.setattr("nanobot.cli.terminal._print_interactive_line", print_notice)
    monkeypatch.setattr("nanobot.cli.agent._load_runtime_config", lambda *_args: config)
    monkeypatch.setattr("nanobot.cli.agent.sync_workspace_templates", lambda *_args: None)
    monkeypatch.setattr("nanobot.cli.agent.is_default_workspace", lambda *_args: False)
    monkeypatch.setattr("nanobot.cli.agent._set_nanobot_logs", lambda *_args: None)
    monkeypatch.setattr("nanobot.cli.agent._model_display", lambda *_args: ("test-model", ""))
    monkeypatch.setattr("nanobot.cli.agent.consume_restart_notice_from_env", lambda: None)
    monkeypatch.setattr("nanobot.cli.agent.AgentLoop", _AgentLoop)
    install_goal = MagicMock()
    monkeypatch.setattr("nanobot.goal.assembly.install_goal", install_goal)
    monkeypatch.setattr("nanobot.cli.agent.StreamRenderer", _Renderer)
    monkeypatch.setattr("nanobot.providers.factory.make_provider", lambda *_args: object())
    monkeypatch.setattr(
        "nanobot.providers.image_generation.image_gen_provider_configs",
        lambda *_args: [],
    )
    monkeypatch.setattr("nanobot.cron.service.CronService", lambda *_args: object())
    install_signal = signal.signal
    monkeypatch.setattr(signal, "signal", lambda sig, fn: install_signal(sig, fn) if sig == signal.SIGINT else None)
    run = asyncio.run
    monkeypatch.setattr(asyncio, "run", lambda coro: run(asyncio.wait_for(coro, timeout=5)))
    monkeypatch.setattr("nanobot.cli.terminal._init_prompt_session", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._flush_pending_tty_input", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._restore_terminal", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._read_interactive_input_async", read_input)
    monkeypatch.setattr("nanobot.cli.terminal._print_agent_response", print_response)

    result = runner.invoke(app, ["agent", "--classic", "--session", "cli:journey"])

    assert result.exit_code == 0, result.output
    inbound = seen["inbound"]
    assert isinstance(inbound, InboundMessage)
    assert (inbound.channel, inbound.chat_id, inbound.content) == (
        "cli",
        "journey",
        "hello nanobot",
    )
    assert inbound.metadata == {"_wants_stream": True}
    loop = seen["loop"]
    assert isinstance(loop, _AgentLoop)
    assert seen["builtin_assembly"] is install_goal
    assert loop.aclose_calls == 1
    if reply == "interrupt":
        assert seen["stop"] == ("cli:journey", "/stop")
        assert seen["followup"] == ("cli:journey", "try again")
        assert "Press Ctrl+C again to exit" in result.output
        assert "Session: cli:journey" in result.output
        print_response.assert_called_once_with("new answer", render_markdown=True, metadata={})
        return
    assert len(renderers) == 1
    renderer = renderers[0]
    assert isinstance(renderer, _Renderer)
    if reply == "internal_failure":
        assert renderer.deltas == ["partial answer"]
        print_notice.assert_awaited_once_with("An internal error prevented nanobot from completing the request. Please try again.")
        print_response.assert_not_called()
        assert renderer.closed == 1
    elif reply == "streamed":
        assert renderer.deltas == ["hello ", "world"]
        assert renderer.ends == [False]
        assert renderer.closed == 0
        print_response.assert_not_called()
    else:
        assert renderer.deltas == []
        assert renderer.closed == 1
        print_response.assert_called_once_with(
            "hello world",
            render_markdown=True,
            metadata={},
        )


def test_interactive_agent_renders_bracketed_tool_hints_and_reasoning_without_markup_crash(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    config = Config()
    config.agents.defaults.workspace = str(tmp_path / "workspace")
    config.channels.send_tool_hints = True
    config.channels.show_reasoning = True
    output_buf = io.StringIO()
    real_console = Console(file=output_buf, force_terminal=False, color_system=None, width=120)

    class _RealConsoleRenderer:
        def __init__(self, **_kwargs: object) -> None:
            self.console = real_console
            self.streamed = False
            self.header_printed = False

        def pause_spinner(self):
            return nullcontext()

        def ensure_header(self) -> None:
            self.header_printed = True

        async def on_delta(self, _content: str) -> None:
            self.streamed = True

        async def on_end(self, *, resuming: bool = False) -> None:
            return None

        async def close(self) -> None:
            return None

        def stop_for_input(self) -> None:
            return None

    class _AgentLoop:
        @classmethod
        def from_config(cls, _config, bus, **_kwargs):
            return cls(bus)

        def __init__(self, bus) -> None:
            self.bus = bus
            self.stopped = asyncio.Event()

        async def run(self) -> None:
            message = await self.bus.consume_inbound()
            await self.bus.publish_outbound(
                outbound_message_for_event(
                    channel=message.channel,
                    chat_id=message.chat_id,
                    event=ProgressEvent(
                        tool_hint=True,
                        tool_events=[
                            {
                                "phase": "start",
                                "call_id": "1",
                                "name": "grep",
                                "arguments": {"pattern": "[/a-z]+"},
                            },
                            {
                                "phase": "start",
                                "call_id": "2",
                                "name": "read_file",
                                "arguments": {"path": "pages/[id].tsx"},
                            },
                        ],
                    ),
                    content="",
                )
            )
            await self.bus.publish_outbound(
                outbound_message_for_event(
                    channel=message.channel,
                    chat_id=message.chat_id,
                    event=ProgressEvent(reasoning=True),
                    content="Check [/think] and [id].tsx literally.\n",
                )
            )
            await self.bus.publish_outbound(
                OutboundMessage(
                    channel=message.channel,
                    chat_id=message.chat_id,
                    content="all done",
                )
            )
            await self.stopped.wait()

        def stop(self) -> None:
            self.stopped.set()

        async def aclose(self) -> None:
            return None

    read_input = AsyncMock(side_effect=["search brackets", "exit"])
    print_response = MagicMock()
    monkeypatch.setattr("nanobot.cli.agent._load_runtime_config", lambda *_args: config)
    monkeypatch.setattr("nanobot.cli.agent.sync_workspace_templates", lambda *_args: None)
    monkeypatch.setattr("nanobot.cli.agent.is_default_workspace", lambda *_args: False)
    monkeypatch.setattr("nanobot.cli.agent._set_nanobot_logs", lambda *_args: None)
    monkeypatch.setattr("nanobot.cli.agent._model_display", lambda *_args: ("test-model", ""))
    monkeypatch.setattr("nanobot.cli.agent.consume_restart_notice_from_env", lambda: None)
    monkeypatch.setattr("nanobot.cli.agent.AgentLoop", _AgentLoop)
    monkeypatch.setattr("nanobot.goal.assembly.install_goal", MagicMock())
    monkeypatch.setattr("nanobot.cli.agent.StreamRenderer", _RealConsoleRenderer)
    monkeypatch.setattr("nanobot.providers.factory.make_provider", lambda *_args: object())
    monkeypatch.setattr(
        "nanobot.providers.image_generation.image_gen_provider_configs",
        lambda *_args: [],
    )
    monkeypatch.setattr("nanobot.cron.service.CronService", lambda *_args: object())
    install_signal = signal.signal
    monkeypatch.setattr(
        signal,
        "signal",
        lambda sig, fn: install_signal(sig, fn) if sig == signal.SIGINT else None,
    )
    run = asyncio.run
    monkeypatch.setattr(asyncio, "run", lambda coro: run(asyncio.wait_for(coro, timeout=2)))
    monkeypatch.setattr("nanobot.cli.terminal._init_prompt_session", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._flush_pending_tty_input", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._restore_terminal", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._read_interactive_input_async", read_input)
    monkeypatch.setattr("nanobot.cli.terminal._print_agent_response", print_response)

    result = runner.invoke(app, ["agent", "--classic", "--session", "cli:markup"])

    assert result.exit_code == 0, result.output
    rendered = output_buf.getvalue()
    assert "[/a-z]+" in rendered
    assert "[id].tsx" in rendered
    assert "[/think]" in rendered
    print_response.assert_called_once_with(
        "all done",
        render_markdown=True,
        metadata={},
        show_header=False,
    )

    # One-shot progress/reasoning and interactive line helpers also preserve literal brackets.
    direct_buf = io.StringIO()
    direct_console = Console(file=direct_buf, force_terminal=False, color_system=None, width=120)
    monkeypatch.setattr(cli_terminal, "console", direct_console)
    cli_terminal._print_cli_progress_line('grep "[/a-z]+" pages/[id].tsx', None)
    cli_terminal._print_cli_reasoning("Check [/think] in [id].tsx", None)
    direct_text = direct_buf.getvalue()
    assert 'grep "[/a-z]+" pages/[id].tsx' in direct_text
    assert "Check [/think] in [id].tsx" in direct_text

    rendered_interactive: list[str] = []

    async def _run_sync(fn) -> None:
        fn()

    monkeypatch.setattr(cli_terminal, "run_in_terminal", _run_sync)
    monkeypatch.setattr(
        cli_terminal,
        "print_formatted_text",
        lambda formatted, **_kw: rendered_interactive.append(formatted.value),
    )
    asyncio.run(cli_terminal._print_interactive_line('grep "[/a-z]+" pages/[id].tsx'))
    assert any('grep "[/a-z]+" pages/[id].tsx' in line for line in rendered_interactive)


def test_interactive_agent_does_not_deadlock_when_outbound_consumer_fails(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    config = Config()
    config.agents.defaults.workspace = str(tmp_path / "workspace")

    class _CrashingRenderer:
        def __init__(self, **_kwargs: object) -> None:
            self.streamed = False
            self.header_printed = False

        async def on_delta(self, _content: str) -> None:
            raise RuntimeError("boom in renderer")

        async def on_end(self, *, resuming: bool = False) -> None:
            return None

        async def close(self) -> None:
            return None

        def stop_for_input(self) -> None:
            return None

    class _AgentLoop:
        @classmethod
        def from_config(cls, _config, bus, **_kwargs):
            return cls(bus)

        def __init__(self, bus) -> None:
            self.bus = bus
            self.stopped = asyncio.Event()

        async def run(self) -> None:
            message = await self.bus.consume_inbound()
            await self.bus.publish_event(
                StreamDeltaEvent(content="boom"),
                channel=message.channel,
                chat_id=message.chat_id,
            )
            await self.stopped.wait()

        def stop(self) -> None:
            self.stopped.set()

        async def aclose(self) -> None:
            return None

    read_input = AsyncMock(side_effect=["trigger crash", "exit"])
    monkeypatch.setattr("nanobot.cli.agent._load_runtime_config", lambda *_args: config)
    monkeypatch.setattr("nanobot.cli.agent.sync_workspace_templates", lambda *_args: None)
    monkeypatch.setattr("nanobot.cli.agent.is_default_workspace", lambda *_args: False)
    monkeypatch.setattr("nanobot.cli.agent._set_nanobot_logs", lambda *_args: None)
    monkeypatch.setattr("nanobot.cli.agent._model_display", lambda *_args: ("test-model", ""))
    monkeypatch.setattr("nanobot.cli.agent.consume_restart_notice_from_env", lambda: None)
    monkeypatch.setattr("nanobot.cli.agent.AgentLoop", _AgentLoop)
    monkeypatch.setattr("nanobot.goal.assembly.install_goal", MagicMock())
    monkeypatch.setattr("nanobot.cli.agent.StreamRenderer", _CrashingRenderer)
    monkeypatch.setattr("nanobot.providers.factory.make_provider", lambda *_args: object())
    monkeypatch.setattr(
        "nanobot.providers.image_generation.image_gen_provider_configs",
        lambda *_args: [],
    )
    monkeypatch.setattr("nanobot.cron.service.CronService", lambda *_args: object())
    previous_sigint = signal.getsignal(signal.SIGINT)
    install_signal = signal.signal
    monkeypatch.setattr(
        signal,
        "signal",
        lambda sig, fn: install_signal(sig, fn) if sig == signal.SIGINT else None,
    )
    run = asyncio.run
    monkeypatch.setattr(asyncio, "run", lambda coro: run(asyncio.wait_for(coro, timeout=1.5)))
    monkeypatch.setattr("nanobot.cli.terminal._init_prompt_session", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._flush_pending_tty_input", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._restore_terminal", lambda: None)
    monkeypatch.setattr("nanobot.cli.terminal._read_interactive_input_async", read_input)

    result = runner.invoke(app, ["agent", "--classic", "--session", "cli:crash"])

    assert result.exception is not None
    assert not isinstance(result.exception, asyncio.TimeoutError)
    assert isinstance(result.exception, RuntimeError)
    assert "boom in renderer" in str(result.exception)
    assert signal.getsignal(signal.SIGINT) is previous_sigint
