import logging
import os
import subprocess
import sys
from io import StringIO
from pathlib import Path

from loguru import logger
from websockets.exceptions import InvalidMessage

from nanobot.utils.log_config import add_console_log_sink
from nanobot.utils.rotating_output import (
    BACKGROUND_LOG_BACKUP_COUNT_ENV,
    BACKGROUND_LOG_MAX_BYTES_ENV,
    BACKGROUND_LOG_PATH_ENV,
    RotatingTextOutput,
)
from nanobot.webui.websocket_logging import (
    OPENING_HANDSHAKE_FAILED_MESSAGE,
    WebSocketHandshakeNoiseFilter,
)


def test_rotating_output_enforces_size_and_backup_count(tmp_path: Path) -> None:
    log_path = tmp_path / "gateway.log"
    output = RotatingTextOutput(log_path, max_bytes=8, backup_count=2)

    output.write("12345678")
    output.write("new")
    output.write("abcdefgh")
    output.close()

    assert log_path.read_text(encoding="utf-8") == "abcdefgh"
    assert (tmp_path / "gateway.log.1").read_text(encoding="utf-8") == "new"
    assert (tmp_path / "gateway.log.2").read_text(encoding="utf-8") == "12345678"
    assert not (tmp_path / "gateway.log.3").exists()


def test_rotating_output_rotates_oversized_existing_file_before_append(tmp_path: Path) -> None:
    log_path = tmp_path / "gateway.log"
    log_path.write_text("existing output", encoding="utf-8")
    output = RotatingTextOutput(log_path, max_bytes=8, backup_count=1)

    output.write("fresh")
    output.close()

    assert log_path.read_text(encoding="utf-8") == "fresh"
    assert (tmp_path / "gateway.log.1").read_text(encoding="utf-8") == "existing output"


def test_rotating_output_splits_one_oversized_write_at_utf8_boundaries(
    tmp_path: Path,
) -> None:
    log_path = tmp_path / "gateway.log"
    output = RotatingTextOutput(log_path, max_bytes=8, backup_count=2)
    text = "A世界BC🙂DEF界G"

    assert output.write(text) == len(text)
    output.close()

    paths = [tmp_path / "gateway.log.2", tmp_path / "gateway.log.1", log_path]
    assert all(path.stat().st_size <= 8 for path in paths)
    assert "".join(path.read_text(encoding="utf-8") for path in paths) == text


def test_rotating_output_keeps_writing_when_rotation_is_blocked(
    tmp_path: Path,
    monkeypatch,
) -> None:
    log_path = tmp_path / "gateway.log"
    output = RotatingTextOutput(log_path, max_bytes=8, backup_count=1)
    output.write("12345678")
    original_replace = Path.replace

    def block_active_log_rotation(path: Path, target: Path) -> Path:
        if path == log_path:
            raise OSError("rotation blocked")
        return original_replace(path, target)

    monkeypatch.setattr(Path, "replace", block_active_log_rotation)

    assert output.write("oversized output") == len("oversized output")
    output.close()

    assert log_path.read_text(encoding="utf-8") == "12345678oversized output"


def test_rotating_output_falls_back_when_active_log_cannot_be_renamed(
    tmp_path: Path,
    monkeypatch,
) -> None:
    log_path = tmp_path / "gateway.log"
    log_path.write_text("existing", encoding="utf-8")
    original_replace = Path.replace

    def fail_active_log_rename(path: Path, target: Path) -> Path:
        if path == log_path:
            raise PermissionError("file is being followed")
        return original_replace(path, target)

    monkeypatch.setattr(Path, "replace", fail_active_log_rename)
    output = RotatingTextOutput(log_path, max_bytes=8, backup_count=1)

    output.write("fresh")
    output.close()

    assert log_path.read_text(encoding="utf-8") == "fresh"
    assert (tmp_path / "gateway.log.1").read_text(encoding="utf-8") == "existing"


def test_background_output_environment_redirects_stdout_and_stderr(tmp_path: Path) -> None:
    log_path = tmp_path / "gateway.log"
    env = os.environ.copy()
    env[BACKGROUND_LOG_PATH_ENV] = str(log_path)
    env[BACKGROUND_LOG_MAX_BYTES_ENV] = "1024"
    env[BACKGROUND_LOG_BACKUP_COUNT_ENV] = "1"

    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "from nanobot.utils.rotating_output import "
                "configure_background_output_from_env; "
                "configure_background_output_from_env(); "
                "print('stdout line'); "
                "print('stderr line', file=__import__('sys').stderr)"
            ),
        ],
        check=True,
        capture_output=True,
        env=env,
        text=True,
    )

    assert result.stdout == ""
    assert result.stderr == ""
    assert log_path.read_text(encoding="utf-8").splitlines() == [
        "stdout line",
        "stderr line",
    ]


def test_console_log_sink_includes_context_and_escapes_message_newlines() -> None:
    output = StringIO()
    sink = add_console_log_sink(output, level="DEBUG")
    try:
        with logger.contextualize(
            request_id="request-1",
            turn_id="turn-1",
            session_key="channel:chat",
        ):
            logger.bind(channel="test").info("first line\nsecond line")
    finally:
        logger.remove(sink)

    rendered = output.getvalue()
    assert "request=request-1 turn=turn-1 session=channel:chat" in rendered
    assert "first line\\nsecond line" in rendered
    assert "first line\nsecond line" not in rendered


def test_console_log_sink_keeps_exception_traceback_multiline() -> None:
    output = StringIO()
    sink = add_console_log_sink(output)
    try:
        try:
            raise RuntimeError("broken")
        except RuntimeError:
            logger.opt(exception=True).error("operation failed")
    finally:
        logger.remove(sink)

    rendered = output.getvalue()
    assert "operation failed" in rendered
    assert "RuntimeError: broken" in rendered


def _ws_log_record(message: str, exc: BaseException) -> logging.LogRecord:
    return logging.LogRecord(
        name="websockets.server",
        level=logging.ERROR,
        pathname=__file__,
        lineno=1,
        msg=message,
        args=(),
        exc_info=(type(exc), exc, exc.__traceback__),
    )


def test_websocket_handshake_noise_filter_suppresses_disconnects() -> None:
    filter_ = WebSocketHandshakeNoiseFilter()
    wrapped = RuntimeError("wrapped")
    wrapped.__cause__ = BrokenPipeError(32, "Broken pipe")
    empty_handshake = RuntimeError("wrapped")
    empty_handshake.__cause__ = EOFError("connection closed while reading HTTP request line")

    assert not filter_.filter(_ws_log_record(OPENING_HANDSHAKE_FAILED_MESSAGE, BrokenPipeError()))
    assert not filter_.filter(_ws_log_record(OPENING_HANDSHAKE_FAILED_MESSAGE, wrapped))
    assert not filter_.filter(_ws_log_record(OPENING_HANDSHAKE_FAILED_MESSAGE, empty_handshake))


def test_websocket_handshake_noise_filter_suppresses_non_get_probes() -> None:
    filter_ = WebSocketHandshakeNoiseFilter()
    head_probe = InvalidMessage("did not receive a valid HTTP request")
    head_probe.__cause__ = ValueError("unsupported HTTP method; expected GET; got HEAD")

    assert not filter_.filter(_ws_log_record(OPENING_HANDSHAKE_FAILED_MESSAGE, head_probe))


def test_websocket_handshake_noise_filter_suppresses_malformed_requests() -> None:
    filter_ = WebSocketHandshakeNoiseFilter()
    malformed = InvalidMessage("did not receive a valid HTTP request")

    assert not filter_.filter(_ws_log_record(OPENING_HANDSHAKE_FAILED_MESSAGE, malformed))


def test_websocket_handshake_noise_filter_keeps_real_errors() -> None:
    filter_ = WebSocketHandshakeNoiseFilter()

    assert filter_.filter(_ws_log_record(OPENING_HANDSHAKE_FAILED_MESSAGE, RuntimeError("boom")))
    assert filter_.filter(_ws_log_record("connection handler failed", BrokenPipeError()))
