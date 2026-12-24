import asyncio
import sys
from contextlib import nullcontext
from io import StringIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest
from prompt_toolkit.application import create_app_session
from prompt_toolkit.formatted_text import HTML
from prompt_toolkit.output.plain_text import PlainTextOutput

from nanobot.bus.outbound_events import ProgressEvent, RetryWaitEvent
from nanobot.cli import stream as stream_mod
from nanobot.cli import terminal
from nanobot.cli.stream import StreamRenderer, ThinkingSpinner
from nanobot.cli.terminal import SafeFileHistory
from nanobot.config.schema import AgentDefaults, Config


@pytest.fixture(autouse=True)
def isolate_prompt_session(tmp_path, monkeypatch):
    monkeypatch.setattr("nanobot.config.paths.get_cli_history_path", lambda: tmp_path / "history")
    monkeypatch.setattr(terminal, "_prompt_session", None)
    monkeypatch.setattr(terminal, "_saved_term_attrs", None)


@pytest.mark.asyncio
async def test_interactive_input_and_prompt_session_setup():
    from prompt_toolkit.keys import Keys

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

    hdr_order: list[str] = []
    renderer = MagicMock()
    renderer.console.print.side_effect = lambda *_args, **_kwargs: hdr_order.append("print")
    renderer.ensure_header.side_effect = lambda: hdr_order.append("header")
    renderer.pause_spinner.return_value = nullcontext()
    terminal._print_cli_progress_line("tool running", None, renderer)
    assert hdr_order == ["header", "print"]

    mock_live = MagicMock()
    real_renderer = stream_mod.StreamRenderer(show_spinner=False)
    real_renderer._live = mock_live
    terminal._print_cli_progress_line("tool running", None, real_renderer)
    mock_live.stop.assert_called_once()
    assert real_renderer._live is None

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

    spinner2 = MagicMock()
    c2 = MagicMock()
    c2.status.return_value = spinner2
    with patch.object(stream_mod, "_make_console", return_value=c2):
        r2 = stream_mod.StreamRenderer(show_spinner=True)
        spinner2.start.assert_called_once()
        r2.stop_for_input()
        spinner2.stop.assert_called_once()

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
    status = "🐈 nanobot v0.1.4.post5\n🧠 Model: MiniMax-M2.7\n📊 Tokens: 20639 in / 29 out"
    plain = terminal._response_renderable(status, render_markdown=True, metadata={"render_as": "text"})
    assert plain.__class__.__name__ == "Text"

    help_text = "🐈 nanobot commands:\n/status — Show bot status\n/help — Show available commands"
    md = terminal._response_renderable(help_text, render_markdown=True)
    assert md.__class__.__name__ == "Markdown"

    captured: dict = {}

    def render_fn(c):
        captured["console"] = c

    for is_tty in (True, False):
        with patch.object(sys.stdout, "isatty", return_value=is_tty):
            assert stream_mod._make_console()._force_terminal is is_tty
            terminal._render_interactive_ansi(render_fn)
            assert captured["console"]._force_terminal is is_tty


class TestSafeFileHistory:
    def test_surrogate_replaced(self, tmp_path):
        hist = SafeFileHistory(str(tmp_path / "history"))
        hist.store_string("hello \udce9 world")
        entries = list(hist.load_history_strings())
        assert len(entries) == 1
        assert "\udce9" not in entries[0]
        assert "hello" in entries[0]
        assert "world" in entries[0]

    def test_normal_text_unchanged(self, tmp_path):
        hist = SafeFileHistory(str(tmp_path / "history"))
        hist.store_string("normal ascii text")
        entries = list(hist.load_history_strings())
        assert entries[0] == "normal ascii text"

    def test_windows_surrogate_pair_round_trips_as_emoji(self, tmp_path):
        history_path = tmp_path / "history"
        hist = SafeFileHistory(str(history_path))
        hist.store_string("hello \ud83d\udc08 nanobot")

        history_path.read_bytes().decode("utf-8")
        reloaded = SafeFileHistory(str(history_path))
        assert list(reloaded.load_history_strings()) == ["hello 🐈 nanobot"]

    def test_mixed_unicode_preserved(self, tmp_path):
        hist = SafeFileHistory(str(tmp_path / "history"))
        hist.store_string("你好 hello こんにちは 🎉")
        entries = list(hist.load_history_strings())
        assert entries[0] == "你好 hello こんにちは 🎉"

    def test_multiple_surrogates(self, tmp_path):
        hist = SafeFileHistory(str(tmp_path / "history"))
        hist.store_string("\udce9\udcf1\udcff")
        entries = list(hist.load_history_strings())
        assert len(entries) == 1
        assert not any(char in entries[0] for char in "\udce9\udcf1\udcff")


def test_bot_name_and_icon_defaults_preserve_current_branding() -> None:
    defaults = AgentDefaults()

    assert defaults.bot_name == "nanobot"
    assert defaults.bot_icon == "🐈"


def test_bot_name_and_icon_can_be_overridden_via_config() -> None:
    config = Config.model_validate(
        {"agents": {"defaults": {"botName": "mybot", "botIcon": "🤖"}}}
    )

    assert config.agents.defaults.bot_name == "mybot"
    assert config.agents.defaults.bot_icon == "🤖"


def test_bot_icon_accepts_empty_string_to_omit() -> None:
    config = Config.model_validate(
        {"agents": {"defaults": {"botIcon": ""}}}
    )

    assert config.agents.defaults.bot_icon == ""


def test_stream_renderer_propagates_bot_name_to_spinner_text(capsys) -> None:
    spinner = ThinkingSpinner(bot_name="mybot")

    rendered = spinner._spinner.status
    assert "mybot is thinking..." in rendered


def test_stream_renderer_header_combines_icon_and_name(capsys) -> None:
    renderer = StreamRenderer(show_spinner=False, bot_name="mybot", bot_icon="🤖")
    renderer.ensure_header()
    assert capsys.readouterr().out.splitlines()[-1] == "🤖 mybot"


def test_stream_renderer_empty_icon_omits_leading_space(capsys) -> None:
    renderer = StreamRenderer(show_spinner=False, bot_name="mybot", bot_icon="")
    renderer.ensure_header()
    assert capsys.readouterr().out.splitlines()[-1] == "mybot"


class TestStreamRefresh:
    @pytest.fixture(autouse=True)
    def fixed_arrival_time(self, monkeypatch):
        monkeypatch.setattr(stream_mod, "_STREAM_REFRESH_INTERVAL", 0.01)
        with patch.object(stream_mod, "time") as clock:
            clock.monotonic.return_value = 0.0
            yield

    @pytest.mark.asyncio
    async def test_stream_coalesces_burst_and_flushes_during_provider_pause(self):
        with patch.object(stream_mod, "Live") as live_class, patch.object(stream_mod, "_make_console"):
            live = live_class.return_value
            renderer = stream_mod.StreamRenderer(show_spinner=False)
            await renderer.on_delta("first")
            live.refresh.assert_called_once()
            for _ in range(100):
                await renderer.on_delta(" token")
            live.update.assert_not_called()
            await asyncio.sleep(stream_mod._STREAM_REFRESH_INTERVAL * 2)
            live.update.assert_called_once()
            assert live.update.call_args.args[0].markup == "first" + " token" * 100
            assert live.refresh.call_count == 2
            await renderer.close()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("finish", ["end", "close", "pause"])
    async def test_pending_refresh_cannot_write_after_stream_teardown(self, finish):
        with patch.object(stream_mod, "Live") as live_class, patch.object(stream_mod, "_make_console"):
            live = live_class.return_value
            renderer = stream_mod.StreamRenderer(show_spinner=False)
            await renderer.on_delta("first")
            await renderer.on_delta(" last")
            handle = renderer._refresh_handle
            assert handle is not None
            if finish == "end":
                with patch.object(renderer, "_render_str", return_value="first last\n"), \
                     patch.object(stream_mod.sys, "stdout") as output:
                    await renderer.on_end(resuming=True)
                    output.write.assert_called_once_with("first last\n")
                assert renderer._buf == ""
            elif finish == "close":
                await renderer.close()
            else:
                with renderer.pause_spinner():
                    pass
                assert renderer._buf == "first last"
            assert handle.cancelled()
            live.reset_mock()
            await asyncio.sleep(stream_mod._STREAM_REFRESH_INTERVAL * 2)
            live.update.assert_not_called()
            live.refresh.assert_not_called()
            await renderer.close()

    @pytest.mark.asyncio
    async def test_resuming_after_trace_renders_the_buffered_tail(self):
        with patch.object(stream_mod, "Live") as live_class, patch.object(stream_mod, "_make_console"):
            live_class.side_effect = [MagicMock(), MagicMock()]
            renderer = stream_mod.StreamRenderer(show_spinner=False)
            await renderer.on_delta("before")
            await renderer.on_delta(" trace")
            with renderer.pause_spinner():
                pass
            await renderer.on_delta(" after")
            assert live_class.call_args.args[0].markup == "before trace after"
            await renderer.close()


@pytest.mark.asyncio
async def test_interactive_retry_wait_is_rendered_as_progress_even_when_progress_disabled():
    calls: list[tuple[str, object | None]] = []
    thinking = None
    channels_config = SimpleNamespace(send_progress=False, send_tool_hints=False)
    msg = SimpleNamespace(
        content="Model request failed, retry in 2s (attempt 1).",
        event=RetryWaitEvent(content="Model request failed, retry in 2s (attempt 1)."),
        metadata={},
    )

    async def fake_print(text: str, active_thinking: object | None, renderer=None) -> None:
        calls.append((text, active_thinking))

    with patch("nanobot.cli.terminal._print_interactive_progress_line", side_effect=fake_print):
        handled = await terminal._maybe_print_interactive_progress(
            msg,
            thinking,
            channels_config,
        )

    assert handled is True
    assert calls == [("Model request failed, retry in 2s (attempt 1).", thinking)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "send_progress",
    [
        pytest.param(True, id="displayed_when_show_reasoning_enabled"),
        pytest.param(False, id="shown_when_send_progress_disabled"),
    ],
)
async def test_reasoning_display_is_independent_of_send_progress(send_progress):
    calls: list[str] = []
    channels_config = SimpleNamespace(
        send_progress=send_progress, send_tool_hints=False, show_reasoning=True,
    )
    msg = SimpleNamespace(
        content="Let me think about this...",
        event=ProgressEvent(content="Let me think about this...", reasoning=True),
        metadata={},
    )

    with patch("nanobot.cli.terminal._print_cli_reasoning", side_effect=lambda t, th, r=None: calls.append(t)):
        handled = await terminal._maybe_print_interactive_progress(msg, None, channels_config)

    assert handled is True
    assert calls == ["Let me think about this..."]


@pytest.mark.asyncio
async def test_reasoning_delta_displayed_when_show_reasoning_enabled():
    calls: list[str] = []
    channels_config = SimpleNamespace(
        send_progress=True, send_tool_hints=False, show_reasoning=True,
    )
    msg = SimpleNamespace(
        content="I should search first.",
        event=ProgressEvent(content="I should search first.", reasoning_delta=True),
        metadata={},
    )

    with patch("nanobot.cli.terminal._print_cli_reasoning", side_effect=lambda t, th, r=None: calls.append(t)):
        handled = await terminal._maybe_print_interactive_progress(msg, None, channels_config)

    assert handled is True
    assert calls == ["I should search first."]


@pytest.mark.asyncio
async def test_reasoning_delta_buffers_until_sentence_boundary():
    calls: list[str] = []
    channels_config = SimpleNamespace(
        send_progress=True, send_tool_hints=False, show_reasoning=True,
    )
    reasoning_buffer = terminal._ReasoningBuffer()

    with patch("nanobot.cli.terminal._print_cli_reasoning", side_effect=lambda t, th, r=None: calls.append(t)):
        first = await terminal._maybe_print_interactive_progress(
            SimpleNamespace(
                content="The",
                event=ProgressEvent(content="The", reasoning_delta=True),
                metadata={},
            ),
            None,
            channels_config,
            reasoning_buffer=reasoning_buffer,
        )
        second = await terminal._maybe_print_interactive_progress(
            SimpleNamespace(
                content=" user asked.",
                event=ProgressEvent(content=" user asked.", reasoning_delta=True),
                metadata={},
            ),
            None,
            channels_config,
            reasoning_buffer=reasoning_buffer,
        )

    assert first is True
    assert second is True
    assert calls == ["The user asked."]


@pytest.mark.asyncio
async def test_reasoning_end_flushes_buffered_delta():
    calls: list[str] = []
    channels_config = SimpleNamespace(
        send_progress=True, send_tool_hints=False, show_reasoning=True,
    )
    reasoning_buffer = terminal._ReasoningBuffer()

    with patch("nanobot.cli.terminal._print_cli_reasoning", side_effect=lambda t, th, r=None: calls.append(t)):
        delta = await terminal._maybe_print_interactive_progress(
            SimpleNamespace(
                content="The user asked",
                event=ProgressEvent(content="The user asked", reasoning_delta=True),
                metadata={},
            ),
            None,
            channels_config,
            reasoning_buffer=reasoning_buffer,
        )
        end = await terminal._maybe_print_interactive_progress(
            SimpleNamespace(
                content="",
                event=ProgressEvent(reasoning_end=True),
                metadata={},
            ),
            None,
            channels_config,
            reasoning_buffer=reasoning_buffer,
        )

    assert delta is True
    assert end is True
    assert calls == ["The user asked"]


@pytest.mark.asyncio
async def test_reasoning_hidden_when_show_reasoning_disabled():
    channels_config = SimpleNamespace(
        send_progress=True, send_tool_hints=False, show_reasoning=False,
    )
    msg = SimpleNamespace(
        content="Let me think about this...",
        event=ProgressEvent(content="Let me think about this...", reasoning=True),
        metadata={},
    )

    with patch("nanobot.cli.terminal._print_cli_reasoning") as mock_reasoning:
        handled = await terminal._maybe_print_interactive_progress(msg, None, channels_config)

    assert handled is True
    mock_reasoning.assert_not_called()


@pytest.mark.asyncio
async def test_non_reasoning_progress_not_affected_by_show_reasoning():
    calls: list[str] = []
    channels_config = SimpleNamespace(
        send_progress=True, send_tool_hints=False, show_reasoning=False,
    )
    msg = SimpleNamespace(
        content="working on it...",
        event=ProgressEvent(content="working on it..."),
        metadata={},
    )

    async def fake_print(text: str, thinking=None, renderer=None):
        calls.append(text)

    with patch("nanobot.cli.terminal._print_interactive_progress_line", side_effect=fake_print):
        handled = await terminal._maybe_print_interactive_progress(msg, None, channels_config)

    assert handled is True
    assert calls == ["working on it..."]


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [True, False])
async def test_interactive_structured_tool_hint_uses_cli_length_and_switch(enabled):
    msg = SimpleNamespace(
        content="",
        event=ProgressEvent(tool_hint=True, tool_events=[{
            "phase": "start", "call_id": "search-1", "name": "web_search",
            "arguments": {"query": "abcdefghijklmnopqrstuvwxyz"},
        }]),
        metadata={},
    )
    config = SimpleNamespace(send_tool_hints=enabled, send_progress=False)
    with patch("nanobot.cli.terminal._print_interactive_progress_line") as print_progress:
        handled = await terminal._maybe_print_interactive_progress(
            msg, None, config, tool_hint_max_length=20,
        )
    assert handled is True
    if enabled:
        print_progress.assert_awaited_once_with('search "abcdefghijklmnopqrs…"', None, None)
    else:
        print_progress.assert_not_awaited()
