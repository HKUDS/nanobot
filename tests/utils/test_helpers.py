import errno
import os
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from itertools import product
from pathlib import Path

import pytest

from nanobot.utils import atomic_file, file_io
from nanobot.utils.helpers import (
    _write_text_atomic,
    atomic_write_lines,
    atomic_write_text,
    split_message,
)
from nanobot.utils.path import abbreviate_path
from nanobot.utils.restart import (
    RestartNotice,
    consume_restart_notice_from_env,
    format_restart_completed_message,
    set_restart_notice_to_env,
    should_show_cli_restart_notice,
)


def test_split_message_preserves_indentation_and_crlf_across_breaks():
    cases = [
        ("plain", "alpha beta gamma delta", 12, ["alpha beta", "gamma delta"]),
        ("indent_after_newline", "header\n    indented code", 18, ["header", "    indented code"]),
        ("indent_across_hard_break", "head\n    abcdefghij", 8, ["head", "    abcd", "efghij"]),
        ("newline_at_hard_break_lf", "abcdefgh\n    code", 8, ["abcdefgh", "    code"]),
        ("newline_at_hard_break_crlf", "abcdefgh\r\n    code", 8, ["abcdefgh", "    code"]),
        ("crlf_after_newline", "header\r\n    indented code", 18, ["header", "    indented code"]),
        ("crlf_before_hard_break", "abcdefg\r\n    code", 8, ["abcdefg", "    code"]),
        ("space_then_lf_boundary", "abcdef \n    code", 7, ["abcdef", "    cod", "e"]),
        ("space_then_crlf_boundary", "abcdef \r\n    code", 7, ["abcdef", "    cod", "e"]),
    ]

    for label, content, max_len, expected in cases:
        assert split_message(content, max_len=max_len) == expected, label


def test_split_message_whitespace_and_nonpositive_maxlen_boundaries():
    long_indent_chunks = split_message("head\n" + " " * 20 + "x", max_len=8)
    assert long_indent_chunks == ["head", "    x"]
    assert all(chunk.strip() for chunk in long_indent_chunks)

    assert split_message("    \nhello world", max_len=8) == ["hello", "world"]

    prefix = "abcdefgh"
    assert split_message(prefix + "\n", max_len=8) == [prefix]
    assert split_message(prefix + " ", max_len=8) == [prefix]

    assert split_message(" " * 10, max_len=4) == [" " * 4]

    content = "alpha beta gamma delta"
    assert split_message(content, max_len=0) == [content]
    assert split_message(content, max_len=-1) == [content]


def test_split_message_exhaustive_invariants():
    for size in range(5):
        for chars in product(("a", "兔", "🙂", " ", "\t", "\r", "\n", "\u00a0"), repeat=size):
            text = "".join(chars)
            payload = "".join(c for c in text if not c.isspace())
            for limit in range(-1, size + 2):
                chunks = split_message(text, limit)
                if not text or limit <= 0 or size <= limit:
                    assert chunks == ([text] if text else [])
                elif not payload:
                    assert chunks == [text[:limit]]
                else:
                    assert all(0 < len(chunk) <= limit and chunk.strip() for chunk in chunks)
                    assert "".join(c for chunk in chunks for c in chunk if not c.isspace()) == payload

    for newline in ("\n", "\r\n"):
        for limit, indent in product(range(7, 33), (" ", "\t", "  \t ")):
            line = indent + "文🙂"
            for length, gap in ((limit - 2, ""), (limit - 1, ""), (limit, ""),
                                (limit - 1, " "), (limit, " \t")):
                first = "x" * length
                assert split_message(first + gap + newline + line, limit) == [first, line]

    for limit in range(1, 19):
        head = "h" * limit
        for padding in range(3 * limit + 1):
            text = head + "\r\n" + " " * padding + "x"
            assert split_message(text, limit) == [head, " " * (padding % limit) + "x"]


def test_concurrent_writes_keep_existing_file_and_each_payload(tmp_path: Path) -> None:
    original = tmp_path / "report.csv"
    original.write_bytes(b"original")
    with ThreadPoolExecutor(max_workers=2) as pool:
        writes = [
            pool.submit(file_io.write_bytes_unique, tmp_path, original.name, data) for data in (b"v1", b"v2")
        ]
        paths = [write.result() for write in writes]

    assert original.read_bytes() == b"original"
    assert set(paths) == {tmp_path / "report_1.csv", tmp_path / "report_2.csv"}
    assert [p.read_bytes() for p in paths] == [b"v1", b"v2"]


def test_unique_write_skips_dangling_symlink(tmp_path: Path, create_symlink) -> None:
    media = tmp_path / "media"
    media.mkdir()
    target = tmp_path / "outside"
    create_symlink(media / "photo.png", target)
    saved = file_io.write_bytes_unique(media, "photo.png", b"image")
    assert saved == media / "photo_1.png"
    assert not target.exists()


@pytest.mark.parametrize("name", ["", ".", "..", "../report.csv"])
def test_unique_write_requires_a_filename(tmp_path: Path, name: str) -> None:
    with pytest.raises(ValueError):
        file_io.write_bytes_unique(tmp_path, name, b"data")


def test_write_text_atomic_fsync_behavior(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dir_supported = tmp_path / "supported"
    dir_supported.mkdir()
    target = dir_supported / "pairing.json"
    fsync_calls: list[int] = []
    closed_fds: list[int] = []

    with monkeypatch.context() as patch:
        patch.setattr(file_io.os, "fsync", lambda fd: fsync_calls.append(fd))
        patch.setattr(file_io.os, "open", lambda path, flags: 12345)
        patch.setattr(file_io.os, "close", lambda fd: closed_fds.append(fd))

        _write_text_atomic(target, '{"approved": {}}')

    assert target.read_text(encoding="utf-8") == '{"approved": {}}'
    assert len(fsync_calls) == 2
    assert fsync_calls[0] != 12345
    assert fsync_calls[1] == 12345
    assert closed_fds == [12345]

    dir_unsupported = tmp_path / "unsupported"
    dir_unsupported.mkdir()
    target2 = dir_unsupported / "pairing.json"
    fsync_calls_unsupported: list[int] = []

    def fake_open(path, flags):
        raise OSError("directory fsync unsupported")

    with monkeypatch.context() as patch:
        patch.setattr(file_io.os, "fsync", lambda fd: fsync_calls_unsupported.append(fd))
        patch.setattr(file_io.os, "open", fake_open)

        _write_text_atomic(target2, '{"pending": {}}')

    assert target2.read_text(encoding="utf-8") == '{"pending": {}}'
    assert len(fsync_calls_unsupported) == 1


def test_atomic_write_text_and_lines_round_trip_and_siblings(tmp_path: Path) -> None:
    for index, newline in enumerate(["\n", "\r\n", "\r"]):
        case_dir = tmp_path / f"text_{index}"
        target = case_dir / "runs" / "record.json"
        atomic_write_text(target, "old")
        assert target.read_text(encoding="utf-8") == "old"

        content = f'{{{newline}  "message": "café"{newline}}}{newline}'
        atomic_write_text(target, content)
        assert target.read_bytes() == content.encode("utf-8"), repr(newline)

        atomic_write_text(target, "")
        assert target.read_text(encoding="utf-8") == ""

    lines_dir = tmp_path / "lines_round_trip"
    lines_dir.mkdir()
    target = lines_dir / "history.jsonl"
    target.write_text("old\n", encoding="utf-8")
    atomic_write_lines(target, ['{"a": 1}', "café"])
    assert target.read_text(encoding="utf-8") == '{"a": 1}\ncafé\n'
    assert target.read_bytes() == '{"a": 1}\ncafé\n'.encode("utf-8")
    assert list(lines_dir.glob("*.tmp")) == []

    empty_dir = tmp_path / "lines_empty"
    empty_dir.mkdir()
    empty_target = empty_dir / "history.jsonl"
    empty_target.write_text("old\n", encoding="utf-8")
    atomic_write_lines(empty_target, [])
    assert empty_target.read_text(encoding="utf-8") == ""
    assert list(empty_dir.glob("*.tmp")) == []

    sibling_dir = tmp_path / "lines_sibling"
    sibling_dir.mkdir()
    sibling_target = sibling_dir / "history.jsonl"
    stale = sibling_target.with_name(sibling_target.name + ".tmp")
    stale.write_text("stale", encoding="utf-8")
    atomic_write_lines(sibling_target, ["fresh"])
    assert sibling_target.read_text(encoding="utf-8") == "fresh\n"
    assert stale.read_text(encoding="utf-8") == "stale"


def test_atomic_record_reader_does_not_block_concurrent_replacement(tmp_path: Path) -> None:
    from nanobot.utils.atomic_file import _open_snapshot, read_atomic_bytes

    for index, name in enumerate(["status.json", "更新状态-🐈.json"]):
        case_dir = tmp_path / f"case_{index}"
        case_dir.mkdir()
        target = case_dir / name
        atomic_write_lines(target, ['{"phase":"checking"}'])
        with _open_snapshot(target) as previous:
            atomic_write_lines(target, ['{"phase":"stopping"}'])
            assert previous.read() == b'{"phase":"checking"}\n', name
            assert read_atomic_bytes(target) == b'{"phase":"stopping"}\n', name
        assert read_atomic_bytes(target, max_bytes=2) == b'{"', name


def test_atomic_writes_clean_temp_when_replace_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    writers: list[tuple[str, Callable[[Path, str], None]]] = [
        ("text", atomic_write_text),
        ("lines", lambda path, text: atomic_write_lines(path, [text])),
    ]
    for label, write in writers:
        for error_type in (RuntimeError, KeyboardInterrupt):
            case_dir = tmp_path / f"{label}_{error_type.__name__}"
            case_dir.mkdir()
            target = case_dir / "history.jsonl"
            target.write_text("kept\n", encoding="utf-8")

            def fail_replace(*_args: object, _err: type[BaseException] = error_type, **_kwargs: object) -> None:
                raise _err("replace failed")

            with monkeypatch.context() as mp:
                mp.setattr("nanobot.utils.atomic_file.replace_atomic", fail_replace)
                with pytest.raises(error_type, match="replace failed"):
                    write(target, "new")

            assert target.read_text(encoding="utf-8") == "kept\n", (label, error_type)
            assert list(case_dir.glob("*.tmp")) == [], (label, error_type)


def test_atomic_writes_fsync_options_and_directory_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    no_fsync_dir = tmp_path / "no_fsync"
    no_fsync_dir.mkdir()
    no_fsync_target = no_fsync_dir / "session.jsonl"
    disabled_fsync_calls: list[int] = []
    with monkeypatch.context() as mp:
        mp.setattr(atomic_file.os, "fsync", lambda fd: disabled_fsync_calls.append(fd))
        atomic_write_lines(no_fsync_target, ["line"], fsync=False)
    assert no_fsync_target.read_text(encoding="utf-8") == "line\n"
    assert disabled_fsync_calls == []

    perm_dir = tmp_path / "perm_denied"
    perm_dir.mkdir()
    perm_target = perm_dir / "history.jsonl"
    perm_opened: list[tuple[object, int]] = []
    real_open = atomic_file.os.open

    def open_directory(path: object, flags: int, *args: object, **kwargs: object) -> int:
        perm_opened.append((path, flags))
        if flags == os.O_RDONLY:
            raise PermissionError("directory open denied")
        return real_open(path, flags, *args, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(atomic_file.os, "open", open_directory)
        atomic_write_lines(perm_target, ["ok"])
    assert perm_target.read_text(encoding="utf-8") == "ok\n"
    assert perm_opened == [(str(atomic_file.io_path(perm_dir)), os.O_RDONLY)]

    writers: list[tuple[str, Callable[[Path, str], None], str]] = [
        ("text", atomic_write_text, "ok"),
        ("lines", lambda path, text: atomic_write_lines(path, [text]), "ok\n"),
    ]
    for label, write, expected_content in writers:
        for error_number in (errno.EINVAL, errno.EIO):
            case_dir = tmp_path / f"{label}_{error_number}"
            case_dir.mkdir()
            target = case_dir / "session.jsonl"
            directory_fd = 12345
            fsync_calls = 0
            real_fsync = atomic_file.os.fsync
            real_close = atomic_file.os.close
            opened: list[tuple[object, int]] = []
            closed: list[int] = []

            def tracking_open(
                path: object,
                flags: int,
                *args: object,
                _opened: list[tuple[object, int]] = opened,
                **kwargs: object,
            ) -> int:
                if flags == os.O_RDONLY:
                    _opened.append((path, directory_fd))
                    return directory_fd
                return real_open(path, flags, *args, **kwargs)

            def tracking_close(fd: int, _closed: list[int] = closed) -> None:
                _closed.append(fd)
                if fd != directory_fd:
                    real_close(fd)

            def fsync_then_error(fd: int, _errno: int = error_number) -> None:
                nonlocal fsync_calls
                fsync_calls += 1
                if fsync_calls == 1:
                    real_fsync(fd)
                    return
                raise OSError(_errno, "directory fsync failed")

            with monkeypatch.context() as mp:
                mp.setattr(atomic_file.os, "open", tracking_open)
                mp.setattr(atomic_file.os, "close", tracking_close)
                mp.setattr(atomic_file.os, "fsync", fsync_then_error)

                if error_number == errno.EINVAL:
                    write(target, "ok")
                else:
                    with pytest.raises(OSError) as exc_info:
                        write(target, "ok")
                    assert exc_info.value.errno == error_number

            assert target.read_text(encoding="utf-8") == expected_content, (label, error_number)
            assert fsync_calls == 2, (label, error_number)
            assert opened == [(str(atomic_file.io_path(case_dir)), directory_fd)], (label, error_number)
            assert closed == [directory_fd], (label, error_number)


def test_abbreviate_filesystem_paths() -> None:
    for path, max_len, expected in [
        ("/a/b/c", 6, "/a/b/c"),
        ("file.py", None, "file.py"),
        ("", None, ""),
    ]:
        result = abbreviate_path(path) if max_len is None else abbreviate_path(path, max_len=max_len)
        assert result == expected, f"unexpected result for {path!r} (max_len={max_len})"

    home = os.path.expanduser("~")
    home_project = abbreviate_path(f"{home}/project/file.py")
    assert home_project.startswith("~/")
    assert home_project.endswith("file.py")

    assert abbreviate_path(f"{home}/a.py") == "~/a.py"

    home_nested = abbreviate_path(os.path.join(home, ".nanobot", "workspace", "log.txt"))
    assert home_nested.startswith("~/")
    assert "log.txt" in home_nested

    long_filename = abbreviate_path("/a/b/c/d/e/f/g/h/very_long_filename.py", max_len=30)
    assert long_filename.endswith("very_long_filename.py")
    assert "\u2026" in long_filename

    with_parent = abbreviate_path("/a/b/c/d/e/f/g/h/src/loop.py", max_len=30)
    assert "loop.py" in with_parent
    assert "src" in with_parent

    tight = abbreviate_path(
        "/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z/file.py",
        max_len=20,
    )
    assert tight.endswith("file.py")
    assert len(tight) <= 20

    win_result = abbreviate_path("D:\\Documents\\GitHub\\nanobot\\src\\utils\\helpers.py", max_len=40)
    assert win_result.endswith("helpers.py")
    assert "nanobot" in win_result


def test_abbreviate_urls() -> None:
    for url in [
        "https://example.com/api",
        "https://example.com",
    ]:
        assert abbreviate_path(url) == url, f"short URL changed: {url!r}"

    cases = [
        (
            "https://example.com/api/v2/long/path/resource.json",
            40,
            ("resource.json", "example.com"),
        ),
        (
            "https://example.com/api/v2/endpoint?key=value&other=123",
            40,
            ("example.com", "\u2026"),
        ),
        (
            "https://example.com/path/very_long_resource_name_file.json",
            35,
            ("example.com", "\u2026"),
        ),
        (
            "https://a.co/very/deep/path/with/lots/of/segments/and/a/long/basename.txt",
            20,
            ("a.co", "/\u2026/"),
        ),
    ]
    for url, max_len, expected_parts in cases:
        result = abbreviate_path(url, max_len=max_len)
        for part in expected_parts:
            assert part in result, f"expected {part!r} in {result!r} for {url!r}"


def test_set_and_consume_restart_notice_env_roundtrip(monkeypatch):
    monkeypatch.delenv("NANOBOT_RESTART_NOTIFY_CHANNEL", raising=False)
    monkeypatch.delenv("NANOBOT_RESTART_NOTIFY_CHAT_ID", raising=False)
    monkeypatch.delenv("NANOBOT_RESTART_NOTIFY_METADATA", raising=False)
    monkeypatch.delenv("NANOBOT_RESTART_STARTED_AT", raising=False)

    set_restart_notice_to_env(channel="feishu", chat_id="oc_123")

    notice = consume_restart_notice_from_env()
    assert notice is not None
    assert notice.channel == "feishu"
    assert notice.chat_id == "oc_123"
    assert notice.started_at_raw
    assert notice.metadata == {}

    assert consume_restart_notice_from_env() is None
    assert "NANOBOT_RESTART_NOTIFY_CHANNEL" not in os.environ
    assert "NANOBOT_RESTART_NOTIFY_CHAT_ID" not in os.environ
    assert "NANOBOT_RESTART_NOTIFY_METADATA" not in os.environ
    assert "NANOBOT_RESTART_STARTED_AT" not in os.environ


def test_restart_notice_preserves_metadata_across_env(monkeypatch):
    monkeypatch.delenv("NANOBOT_RESTART_NOTIFY_CHANNEL", raising=False)
    monkeypatch.delenv("NANOBOT_RESTART_NOTIFY_CHAT_ID", raising=False)
    monkeypatch.delenv("NANOBOT_RESTART_NOTIFY_METADATA", raising=False)
    monkeypatch.delenv("NANOBOT_RESTART_STARTED_AT", raising=False)

    set_restart_notice_to_env(
        channel="slack",
        chat_id="C123",
        metadata={"slack": {"thread_ts": "1700.42", "channel_type": "channel"}},
    )

    notice = consume_restart_notice_from_env()
    assert notice is not None
    assert notice.metadata == {
        "slack": {"thread_ts": "1700.42", "channel_type": "channel"}
    }
    assert "NANOBOT_RESTART_NOTIFY_METADATA" not in os.environ


def test_restart_notice_drops_process_local_webui_turn_metadata(monkeypatch):
    monkeypatch.delenv("NANOBOT_RESTART_NOTIFY_METADATA", raising=False)

    set_restart_notice_to_env(
        channel="websocket",
        chat_id="chat-1",
        metadata={
            "webui": True,
            "_history_generation": "admitted-generation",
            "locale": "zh-CN",
            "webui_turn_id": "turn-from-old-process",
            "_websocket_turn_owner": "old-owner",
        },
    )

    notice = consume_restart_notice_from_env()
    assert notice is not None
    assert notice.metadata == {"webui": True, "_history_generation": "admitted-generation", "locale": "zh-CN"}


def test_restart_notice_clears_stale_metadata(monkeypatch):
    monkeypatch.setenv("NANOBOT_RESTART_NOTIFY_METADATA", '{"stale": true}')
    set_restart_notice_to_env(channel="cli", chat_id="direct")
    assert "NANOBOT_RESTART_NOTIFY_METADATA" not in os.environ


def test_format_restart_completed_message_with_elapsed(monkeypatch):
    monkeypatch.setattr("nanobot.utils.restart.time.time", lambda: 102.0)
    assert format_restart_completed_message("100.0") == "Restart completed in 2.0s."


def test_should_show_cli_restart_notice():
    notice = RestartNotice(channel="cli", chat_id="direct", started_at_raw="100")
    assert should_show_cli_restart_notice(notice, "cli:direct") is True
    assert should_show_cli_restart_notice(notice, "cli:other") is False
    assert should_show_cli_restart_notice(notice, "direct") is True

    non_cli = RestartNotice(channel="feishu", chat_id="oc_1", started_at_raw="100")
    assert should_show_cli_restart_notice(non_cli, "cli:direct") is False
