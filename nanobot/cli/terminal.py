from __future__ import annotations

import os
import select
import sys
from collections.abc import Callable
from contextlib import nullcontext, suppress
from typing import Any, Literal, cast

from prompt_toolkit import PromptSession, print_formatted_text
from prompt_toolkit.application import run_in_terminal
from prompt_toolkit.formatted_text import ANSI, HTML
from prompt_toolkit.history import FileHistory
from prompt_toolkit.key_binding import KeyBindings
from prompt_toolkit.key_binding.key_processor import KeyPressEvent
from prompt_toolkit.keys import Keys
from prompt_toolkit.patch_stdout import patch_stdout
from rich.console import Console
from rich.markdown import Markdown
from rich.text import Text

from nanobot import __logo__
from nanobot.agent.tools.cron import CRON_UNDELIVERABLE_WARNING
from nanobot.bus.outbound_events import (
    ContextCompactionEvent,
    ProgressEvent,
    RetryWaitEvent,
)
from nanobot.cli.stream import StreamRenderer
from nanobot.utils.helpers import sanitize_surrogates as _sanitize_surrogates
from nanobot.utils.tool_hints import format_tool_event_hints

__all__ = [
    "_ReasoningBuffer",
    "_flush_cli_reasoning",
    "_flush_pending_tty_input",
    "_has_cron_delivery_warning",
    "_init_prompt_session",
    "_is_exit_command",
    "_maybe_print_interactive_progress",
    "_print_agent_response",
    "_print_cli_progress_line",
    "_print_cli_reasoning",
    "_print_interactive_line",
    "_print_interactive_response",
    "_read_interactive_input_async",
    "_restore_terminal",
]

console = Console()
EXIT_COMMANDS = {"exit", "quit", "/exit", "/quit", ":q"}
_REASONING_SENTENCE_ENDINGS = (".", "!", "?", "。", "！", "？")
_REASONING_FLUSH_CHARS = 60
_prompt_session: PromptSession[str] | None = None
_saved_term_attrs: list[Any] | None = None


class SafeFileHistory(FileHistory):
    def store_string(self, string: str) -> None:
        super().store_string(_sanitize_surrogates(string))


def _flush_pending_tty_input() -> None:
    try:
        fd = sys.stdin.fileno()
        if not os.isatty(fd):
            return
    except Exception:
        return

    with suppress(Exception):
        import termios

        termios.tcflush(fd, termios.TCIFLUSH)
        return

    with suppress(Exception):
        while True:
            ready, _, _ = select.select([fd], [], [], 0)
            if not ready:
                break
            if not os.read(fd, 4096):
                break


def _restore_terminal() -> None:
    if _saved_term_attrs is None:
        return
    with suppress(Exception):
        import termios

        termios.tcsetattr(sys.stdin.fileno(), termios.TCSADRAIN, _saved_term_attrs)


def _build_cli_key_bindings() -> KeyBindings:
    with suppress(Exception):
        from prompt_toolkit.input import ansi_escape_sequences as _aes

        _aes.ANSI_SEQUENCES.setdefault("\x1b[13;2u", Keys.ControlF3)

    kb = KeyBindings()

    @kb.add("enter")
    def _(event: KeyPressEvent) -> None:
        event.current_buffer.validate_and_handle()

    @kb.add("escape", "enter")
    def _(event: KeyPressEvent) -> None:
        event.current_buffer.insert_text("\n")

    @kb.add("escape", Keys.ControlJ)
    def _(event: KeyPressEvent) -> None:
        event.current_buffer.insert_text("\n")

    @kb.add(Keys.ControlF3)
    def _(event: KeyPressEvent) -> None:
        event.current_buffer.insert_text("\n")

    return kb


def _init_prompt_session() -> None:
    global _prompt_session, _saved_term_attrs

    with suppress(Exception):
        import termios

        _saved_term_attrs = termios.tcgetattr(sys.stdin.fileno())

    from nanobot.config.paths import get_cli_history_path

    history_file = get_cli_history_path()
    history_file.parent.mkdir(parents=True, exist_ok=True)

    _prompt_session = PromptSession(
        history=SafeFileHistory(str(history_file)),
        enable_open_in_editor=False,
        multiline=True,
        key_bindings=_build_cli_key_bindings(),
    )


def _make_console() -> Console:
    return Console(file=sys.stdout)


def _render_interactive_ansi(render_fn: Callable[[Console], None]) -> str:
    ansi_console = Console(
        force_terminal=sys.stdout.isatty(),
        color_system=cast(
            Literal["auto", "standard", "256", "truecolor", "windows"],
            console.color_system or "standard",
        ),
        width=console.width,
    )
    with ansi_console.capture() as capture:
        render_fn(ansi_console)
    return capture.get()


def _print_agent_response(
    response: str,
    render_markdown: bool,
    metadata: dict[str, Any] | None = None,
    show_header: bool = True,
) -> None:
    console = _make_console()
    content = response or ""
    body = _response_renderable(content, render_markdown, metadata)
    if show_header:
        console.print()
        console.print(f"[cyan]{__logo__} nanobot[/cyan]")
    console.print(body)
    console.print()


def _response_renderable(
    content: str, render_markdown: bool, metadata: dict[str, Any] | None = None
) -> Text | Markdown:
    if not render_markdown:
        return Text(content)
    if (metadata or {}).get("render_as") == "text":
        return Text(content)
    return Markdown(content)


async def _print_interactive_line(text: str) -> None:

    def _write() -> None:
        ansi = _render_interactive_ansi(lambda c: c.print(Text(f"  ↳ {text}", style="dim")))
        print_formatted_text(ANSI(ansi), end="")

    await run_in_terminal(_write)


async def _print_interactive_response(
    response: str,
    render_markdown: bool,
    metadata: dict[str, Any] | None = None,
) -> None:

    def _write() -> None:
        content = response or ""

        def _render(target: Console) -> None:
            target.print()
            target.print(f"[cyan]{__logo__} nanobot[/cyan]")
            target.print(_response_renderable(content, render_markdown, metadata))
            target.print()

        ansi = _render_interactive_ansi(_render)
        print_formatted_text(ANSI(ansi), end="")

    await run_in_terminal(_write)


def _print_cli_progress_line(
    text: str,
    renderer: StreamRenderer | None = None,
) -> None:
    if not text.strip():
        return
    target = renderer.console if renderer else console
    pause = renderer.pause_spinner() if renderer else nullcontext()
    with pause:
        if renderer:
            renderer.ensure_header()
        target.print(Text(f"  ↳ {text}", style="dim"))


class _ReasoningBuffer:
    def __init__(self) -> None:
        self._text = ""

    def add(self, text: str) -> str | None:
        if not text:
            return None
        self._text += text
        if self._should_flush(text):
            return self.flush()
        return None

    def flush(self) -> str | None:
        text = self._text.strip()
        self._text = ""
        return text or None

    def clear(self) -> None:
        self._text = ""

    def _should_flush(self, text: str) -> bool:
        stripped = text.rstrip()
        return (
            "\n" in text
            or stripped.endswith(_REASONING_SENTENCE_ENDINGS)
            or len(self._text) >= _REASONING_FLUSH_CHARS
        )


def _print_cli_reasoning(
    text: str,
    renderer: StreamRenderer | None = None,
) -> None:
    if not text.strip():
        return
    target = renderer.console if renderer else console
    pause = renderer.pause_spinner() if renderer else nullcontext()
    with pause:
        if renderer:
            renderer.ensure_header()
        target.print(Text(f"✻ {text}", style="dim italic"))


def _flush_cli_reasoning(
    reasoning_buffer: _ReasoningBuffer,
    renderer: StreamRenderer | None = None,
) -> None:
    text = reasoning_buffer.flush()
    if text:
        _print_cli_reasoning(text, renderer)


async def _print_interactive_progress_line(
    text: str,
    renderer: StreamRenderer | None = None,
) -> None:
    if not text.strip():
        return
    if renderer:
        with renderer.pause_spinner():
            renderer.ensure_header()
            renderer.console.print(Text(f"  ↳ {text}", style="dim"))
    else:
        await _print_interactive_line(text)


def _has_cron_delivery_warning(tool_events: list[dict[str, Any]] | None) -> bool:
    return any(
        event.get("name") == "cron" and CRON_UNDELIVERABLE_WARNING in str(event.get("result"))
        for event in tool_events or ()
    )


async def _maybe_print_interactive_progress(
    msg: Any,
    channels_config: Any,
    renderer: StreamRenderer | None = None,
    reasoning_buffer: _ReasoningBuffer | None = None,
    *,
    tool_hint_max_length: int = 40,
) -> bool:
    event = msg.event
    if isinstance(event, ContextCompactionEvent):
        await _print_interactive_progress_line(msg.content, renderer)
        return True
    if isinstance(event, RetryWaitEvent):
        await _print_interactive_progress_line(msg.content, renderer)
        return True

    if not isinstance(event, ProgressEvent):
        return False

    reasoning_buffer = reasoning_buffer or _ReasoningBuffer()

    if event.reasoning_end:
        if channels_config and not channels_config.show_reasoning:
            reasoning_buffer.clear()
        else:
            _flush_cli_reasoning(reasoning_buffer, renderer)
        return True

    if _has_cron_delivery_warning(event.tool_events):
        await _print_interactive_progress_line(CRON_UNDELIVERABLE_WARNING, renderer)
        return True

    is_tool_hint = event.tool_hint
    is_reasoning = event.reasoning or event.reasoning_delta
    if is_reasoning:
        if channels_config and not channels_config.show_reasoning:
            reasoning_buffer.clear()
            return True
        text = reasoning_buffer.add(msg.content)
        if text:
            _print_cli_reasoning(text, renderer)
        return True
    if channels_config and is_tool_hint and not channels_config.send_tool_hints:
        return True
    if channels_config and not is_tool_hint and not channels_config.send_progress:
        return True

    content = msg.content
    if is_tool_hint and event.tool_events:
        content = format_tool_event_hints(event.tool_events, max_length=tool_hint_max_length)
    await _print_interactive_progress_line(content, renderer)
    return True


def _is_exit_command(command: str) -> bool:
    return command.lower() in EXIT_COMMANDS


async def _read_interactive_input_async() -> str:
    if _prompt_session is None:
        raise RuntimeError("Call _init_prompt_session() first")
    try:
        with patch_stdout():
            return await _prompt_session.prompt_async(
                HTML("<b fg='ansiblue'>You:</b> "),
            )
    except EOFError as exc:
        raise KeyboardInterrupt from exc
