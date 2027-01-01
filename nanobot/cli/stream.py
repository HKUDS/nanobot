from __future__ import annotations

import asyncio
import sys
import time
from collections.abc import Generator
from contextlib import contextmanager, nullcontext
from typing import Literal

from rich.console import Console
from rich.live import Live
from rich.markdown import Markdown
from rich.text import Text

_STREAM_REFRESH_INTERVAL = 0.05


def _clear_current_line(console: Console) -> None:
    file = console.file
    isatty = getattr(file, "isatty", lambda: False)
    if not isatty():
        return
    file.write("\r\x1b[2K")
    file.flush()


def _make_console() -> Console:
    # Forcing Rich terminal mode leaks spinner frames and cursor escapes into piped output.
    return Console(file=sys.stdout, force_terminal=sys.stdout.isatty())


class ThinkingSpinner:
    def __init__(self, console: Console | None = None, bot_name: str = "nanobot"):
        c = console or _make_console()
        self._console = c
        self._spinner = c.status(f"[dim]{bot_name} is thinking...[/dim]", spinner="dots")
        self._active = False

    def __enter__(self) -> ThinkingSpinner:
        self._spinner.start()
        self._active = True
        return self

    def __exit__(self, *exc: object) -> Literal[False]:
        self._active = False
        self._spinner.stop()
        _clear_current_line(self._console)
        return False

    @contextmanager
    def pause(self) -> Generator[None, None, None]:
        if self._spinner and self._active:
            self._spinner.stop()
            _clear_current_line(self._console)
        try:
            yield
        finally:
            if self._spinner and self._active:
                self._spinner.start()


class StreamRenderer:
    def __init__(
        self,
        render_markdown: bool = True,
        show_spinner: bool = True,
        bot_name: str = "nanobot",
        bot_icon: str = "🐈",
    ):
        self._md = render_markdown
        self._show_spinner = show_spinner
        self._bot_name = bot_name
        self._bot_icon = bot_icon
        self._buf = ""
        self.streamed = False
        self._console = _make_console()
        self._live: Live | None = None
        self._refresh_handle: asyncio.TimerHandle | None = None
        self._next_refresh_at = 0.0
        self._spinner: ThinkingSpinner | None = None
        self._header_printed = False
        self._start_spinner()

    def _renderable(self) -> Markdown | Text:
        if self._md and self._buf:
            return Markdown(self._buf)
        return Text(self._buf or "")

    def _render_str(self) -> str:
        with self._console.capture() as cap:
            self._console.print(self._renderable())
        return cap.get()

    def _start_spinner(self) -> None:
        if self._show_spinner:
            self._spinner = ThinkingSpinner(bot_name=self._bot_name)
            self._spinner.__enter__()

    def _stop_spinner(self) -> None:
        if self._spinner:
            self._spinner.__exit__(None, None, None)
            self._spinner = None

    @property
    def console(self) -> Console:
        return self._console

    @property
    def header_printed(self) -> bool:
        return self._header_printed

    def ensure_header(self) -> None:
        self._stop_spinner()
        if self._header_printed:
            return
        self._console.print()
        header = f"{self._bot_icon} {self._bot_name}" if self._bot_icon else self._bot_name
        self._console.print(f"[cyan]{header}[/cyan]")
        self._header_printed = True

    @contextmanager
    def pause_spinner(self) -> Generator[None, None, None]:
        self._stop_live()
        with self.pause():
            yield

    async def on_delta(self, delta: str) -> None:
        self.streamed = True
        self._buf += delta
        if self._live is None:
            if not self._buf.strip():
                return
            self.ensure_header()
            self._live = Live(
                self._renderable(),
                console=self._console,
                auto_refresh=False,
                transient=True,
            )
            self._live.start()
            self._live.refresh()
            self._next_refresh_at = time.monotonic() + _STREAM_REFRESH_INTERVAL
        elif self._refresh_handle is None:
            delay = max(0.0, self._next_refresh_at - time.monotonic())
            if delay == 0:
                self._refresh_stream()
            else:
                self._refresh_handle = asyncio.get_running_loop().call_later(
                    delay, self._refresh_stream,
                )

    def _refresh_stream(self) -> None:
        self._refresh_handle = None
        if self._live is None:
            return
        self._live.update(self._renderable())
        self._live.refresh()
        self._next_refresh_at = time.monotonic() + _STREAM_REFRESH_INTERVAL

    def _stop_live(self, *, final_frame: bool = False) -> None:
        if self._refresh_handle is not None:
            self._refresh_handle.cancel()
            self._refresh_handle = None
        if self._live:
            if final_frame:
                self._live.refresh()
                self._live.update(self._renderable())
                self._live.refresh()
            self._live.stop()
            self._live = None

    async def on_end(self, *, resuming: bool = False) -> None:
        self._stop_live(final_frame=True)
        self._stop_spinner()
        if self._buf.strip():
            out = sys.stdout
            out.write(self._render_str())
            out.flush()
        if resuming:
            self._buf = ""
            self._start_spinner()

    def stop_for_input(self) -> None:
        self._stop_spinner()

    def pause(self):
        if self._spinner:
            return self._spinner.pause()
        return nullcontext()

    async def close(self) -> None:
        self._stop_live()
        self._stop_spinner()
