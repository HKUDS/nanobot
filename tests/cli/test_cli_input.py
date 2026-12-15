import asyncio
import sys
from contextlib import nullcontext
from io import StringIO
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest
from prompt_toolkit.application import create_app_session
from prompt_toolkit.formatted_text import HTML
from prompt_toolkit.output.plain_text import PlainTextOutput

from nanobot.cli import stream as stream_mod
from nanobot.cli import terminal


@pytest.fixture(autouse=True)
def isolate_prompt_session(tmp_path, monkeypatch):
    """Keep real parser tests out of user history and other prompt sessions."""
    monkeypatch.setattr("nanobot.config.paths.get_cli_history_path", lambda: tmp_path / "history")
    monkeypatch.setattr(terminal, "_prompt_session", None)
    monkeypatch.setattr(terminal, "_saved_term_attrs", None)


@pytest.mark.asyncio
async def test_interactive_input_and_prompt_session_setup():
    from prompt_toolkit.keys import Keys

    # Async interactive input returns text and translates EOFError to KeyboardInterrupt
    mock_session = MagicMock()
    mock_session.prompt_async = AsyncMock(return_value="hello world")
    with patch("nanobot.cli.terminal._prompt_session", mock_session), \
         patch("nanobot.cli.terminal.patch_stdout"):
        result = await terminal._read_interactive_input_async()
        assert result == "hello world"
        mock_session.prompt_async.assert_called_once()
        args, _ = mock_session.prompt_async.call_args
        assert isinstance(args[0], HTML)

        mock_session.prompt_async.side_effect = EOFError()
        with pytest.raises(KeyboardInterrupt):
            await terminal._read_interactive_input_async()

    # _init_prompt_session creates multiline session with key bindings
    terminal._prompt_session = None
    with patch("nanobot.cli.terminal.PromptSession") as mock_session_cls, \
         patch("nanobot.cli.terminal.FileHistory"), \
         patch("pathlib.Path.home") as mock_home:
        mock_home.return_value = MagicMock()
        terminal._init_prompt_session()
        assert terminal._prompt_session is not None
        mock_session_cls.assert_called_once()
        _, kwargs = mock_session_cls.call_args
        assert kwargs["multiline"] is True
        assert kwargs["enable_open_in_editor"] is False
        assert kwargs.get("key_bindings") is not None

    # Key bindings: Enter submits, Alt+Enter inserts newline
    kb = terminal._build_cli_key_bindings()
    bound = {tuple(getattr(k, "value", k) for k in b.keys): b for b in kb.bindings}

    buf = MagicMock()
    bound[(Keys.Enter.value,)].call(MagicMock(current_buffer=buf))
    buf.validate_and_handle.assert_called_once()
    buf.insert_text.assert_not_called()

    buf2 = MagicMock()
    bound[(Keys.Escape.value, Keys.Enter.value)].call(MagicMock(current_buffer=buf2))
    buf2.insert_text.assert_called_once_with("\n")


@pytest.mark.asyncio
async def test_prompt_session_terminal_newline_sequences():
    """Verify raw LF (WSL Enter), Alt+LF, and CSI-u Shift+Enter on a real PromptSession."""
    from prompt_toolkit.input import create_pipe_input
    from prompt_toolkit.output import DummyOutput

    cases = [
        ("hello\x0aworld\r", "hello"),
        ("foo\x1b\x0abar\r", "foo\nbar"),
        ("foo\x1b[13;2ubar\r", "foo\nbar"),
    ]
    for raw_input, expected in cases:
        terminal._prompt_session = None
        with create_pipe_input() as pipe_input:
            with create_app_session(input=pipe_input, output=DummyOutput()):
                terminal._init_prompt_session()
                session = terminal._prompt_session
                pipe_input.send_text(raw_input)
                result = await asyncio.wait_for(
                    session.prompt_async("> ", set_exception_handler=False), timeout=10,
                )
        assert result == expected, repr(raw_input)


@pytest.mark.asyncio
async def test_thinking_spinner_and_progress_line_ordering():
    # ThinkingSpinner pause stops, clears TTY status line, and restarts
    spinner = MagicMock()
    mock_console = MagicMock()
    mock_console.status.return_value = spinner
    thinking = stream_mod.ThinkingSpinner(console=mock_console)
    with thinking:
        with thinking.pause():
            pass
    assert spinner.method_calls == [call.start(), call.stop(), call.start(), call.stop()]

    stream = StringIO()
    stream.isatty = lambda: True  # type: ignore[method-assign]
    tty_console = MagicMock()
    tty_console.file = stream
    tty_console.status.return_value = MagicMock()
    tty_thinking = stream_mod.ThinkingSpinner(console=tty_console)
    with tty_thinking:
        with tty_thinking.pause():
            pass
    assert "\r\x1b[2K" in stream.getvalue()

    # _print_cli_progress_line pauses spinner before printing
    order: list[str] = []
    sp2 = MagicMock()
    sp2.start.side_effect = lambda: order.append("start")
    sp2.stop.side_effect = lambda: order.append("stop")
    c2 = MagicMock()
    c2.status.return_value = sp2
    with patch.object(terminal.console, "print", side_effect=lambda *_args, **_kwargs: order.append("print")):
        t2 = stream_mod.ThinkingSpinner(console=c2)
        with t2:
            terminal._print_cli_progress_line("tool running", t2)
    assert order == ["start", "stop", "print", "start", "stop"]

    # _print_cli_progress_line opens renderer header before trace
    hdr_order: list[str] = []
    renderer = MagicMock()
    renderer.console.print.side_effect = lambda *_args, **_kwargs: hdr_order.append("print")
    renderer.ensure_header.side_effect = lambda: hdr_order.append("header")
    renderer.pause_spinner.return_value = nullcontext()
    terminal._print_cli_progress_line("tool running", None, renderer)
    assert hdr_order == ["header", "print"]

    # _print_cli_progress_line stops active Live display before trace
    mock_live = MagicMock()
    real_renderer = stream_mod.StreamRenderer(show_spinner=False)
    real_renderer._live = mock_live
    terminal._print_cli_progress_line("tool running", None, real_renderer)
    mock_live.stop.assert_called_once()
    assert real_renderer._live is None

    # Async _print_interactive_progress_line pauses spinner before printing
    i_order: list[str] = []
    sp3 = MagicMock()
    sp3.start.side_effect = lambda: i_order.append("start")
    sp3.stop.side_effect = lambda: i_order.append("stop")
    c3 = MagicMock()
    c3.status.return_value = sp3

    async def fake_print(_text: str) -> None:
        i_order.append("print")

    with patch("nanobot.cli.terminal._print_interactive_line", side_effect=fake_print):
        t3 = stream_mod.ThinkingSpinner(console=c3)
        with t3:
            await terminal._print_interactive_progress_line("tool running", t3)
    assert i_order == ["start", "stop", "print", "start", "stop"]


@pytest.mark.parametrize("print_line, prefix", [
    (terminal._print_cli_progress_line, "  ↳ "),
    (terminal._print_cli_reasoning, "✻ "),
])
def test_cli_trace_preserves_literal_text(print_line, prefix, capsys):
    text = r"[/] [red]literal[/red] [/\\]"
    print_line(text, None)
    assert capsys.readouterr().out.splitlines() == [prefix + text]


@pytest.mark.parametrize("streaming", [False, True])
async def test_interactive_progress_preserves_literal_text(streaming, capsys):
    text = "ls [/repos/x] [red]literal[/red]"
    renderer = stream_mod.StreamRenderer(show_spinner=False) if streaming else None
    with create_app_session(output=PlainTextOutput(sys.stdout)):
        await terminal._print_interactive_progress_line(text, None, renderer)
    assert capsys.readouterr().out.splitlines()[-1] == f"  ↳ {text}"


@pytest.mark.asyncio
async def test_stream_renderer_header_input_and_on_end():
    # ensure_header stops spinner and clears TTY line even after header printed
    stream = StringIO()
    stream.isatty = lambda: True  # type: ignore[method-assign]
    mock_console = MagicMock()
    mock_console.file = stream
    spinner = MagicMock()
    mock_console.status.return_value = spinner
    with patch.object(stream_mod, "_make_console", return_value=mock_console):
        renderer = stream_mod.StreamRenderer(show_spinner=True)
        renderer._header_printed = True
        renderer.ensure_header()
    spinner.stop.assert_called_once()
    assert "\r\x1b[2K" in stream.getvalue()

    # stop_for_input stops started spinner
    spinner2 = MagicMock()
    c2 = MagicMock()
    c2.status.return_value = spinner2
    with patch.object(stream_mod, "_make_console", return_value=c2):
        r2 = stream_mod.StreamRenderer(show_spinner=True)
        spinner2.start.assert_called_once()
        r2.stop_for_input()
        spinner2.stop.assert_called_once()

    # on_end stops live display and writes final content to stdout
    mock_live = MagicMock()
    c3 = MagicMock()
    c3.capture.return_value.__enter__ = MagicMock(return_value=MagicMock(get=lambda: "final output\n"))
    c3.capture.return_value.__exit__ = MagicMock(return_value=False)
    with patch.object(stream_mod, "_make_console", return_value=c3):
        r3 = stream_mod.StreamRenderer(show_spinner=False)
        r3._live = mock_live
        r3._buf = "final output"
        written: list[str] = []
        with patch("sys.stdout") as mock_stdout:
            mock_stdout.write = lambda s: written.append(s)
            mock_stdout.flush = MagicMock()
            await r3.on_end()
    mock_live.stop.assert_called_once()
    assert r3._live is None
    assert written == ["final output\n"]

    # on_end(resuming=True) clears buffer and restarts spinner
    spinner4 = MagicMock()
    c4 = MagicMock()
    c4.status.return_value = spinner4
    c4.capture.return_value.__enter__ = MagicMock(return_value=MagicMock(get=lambda: ""))
    c4.capture.return_value.__exit__ = MagicMock(return_value=False)
    with patch.object(stream_mod, "_make_console", return_value=c4):
        r4 = stream_mod.StreamRenderer(show_spinner=True)
        r4._buf = "some content"
        await r4.on_end(resuming=True)
    assert r4._buf == ""
    assert spinner4.start.call_count == 2


def test_response_renderable_and_tty_force_terminal():
    # _response_renderable respects render_as="text" vs default Markdown
    status = "🐈 nanobot v0.1.4.post5\n🧠 Model: MiniMax-M2.7\n📊 Tokens: 20639 in / 29 out"
    plain = terminal._response_renderable(status, render_markdown=True, metadata={"render_as": "text"})
    assert plain.__class__.__name__ == "Text"

    help_text = "🐈 nanobot commands:\n/status — Show bot status\n/help — Show available commands"
    md = terminal._response_renderable(help_text, render_markdown=True)
    assert md.__class__.__name__ == "Markdown"

    # _make_console and _render_interactive_ansi track sys.stdout.isatty() (#3265, #3370)
    captured: dict = {}

    def render_fn(c):
        captured["console"] = c

    for is_tty in (True, False):
        with patch.object(sys.stdout, "isatty", return_value=is_tty):
            assert stream_mod._make_console()._force_terminal is is_tty
            terminal._render_interactive_ansi(render_fn)
            assert captured["console"]._force_terminal is is_tty
