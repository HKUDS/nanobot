import errno
import os
from collections.abc import Callable
from itertools import product
from pathlib import Path

import pytest

from nanobot.utils import atomic_file, file_io, token_encoding
from nanobot.utils.helpers import (
    _write_text_atomic,
    atomic_write_lines,
    atomic_write_text,
    split_message,
    truncate_text_to_tokens,
)


def test_split_message_no_code_blocks_unchanged():
    content = "alpha beta gamma delta"

    assert split_message(content, max_len=12) == ["alpha beta", "gamma delta"]


def test_split_message_preserves_indentation_after_newline():
    content = "header\n    indented code"

    assert split_message(content, max_len=18) == ["header", "    indented code"]


def test_split_message_preserves_indentation_across_hard_break():
    content = "head\n    abcdefghij"

    assert split_message(content, max_len=8) == ["head", "    abcd", "efghij"]


def test_split_message_preserves_indentation_when_newline_is_at_hard_break():
    content = "abcdefgh\n    code"

    assert split_message(content, max_len=8) == ["abcdefgh", "    code"]
    assert split_message(content.replace("\n", "\r\n"), max_len=8) == [
        "abcdefgh",
        "    code",
    ]


def test_split_message_handles_crlf_before_hard_break():
    content = "header\r\n    indented code"

    assert split_message(content, max_len=18) == ["header", "    indented code"]
    assert split_message("abcdefg\r\n    code", max_len=8) == [
        "abcdefg",
        "    code",
    ]


def test_split_message_preserves_indent_after_space_then_newline_boundary():
    content = "abcdef \n    code"

    assert split_message(content, max_len=7) == ["abcdef", "    cod", "e"]
    assert split_message(content.replace("\n", "\r\n"), max_len=7) == [
        "abcdef",
        "    cod",
        "e",
    ]


def test_split_message_drops_blank_chunks_from_long_indentation():
    content = "head\n" + " " * 20 + "x"

    chunks = split_message(content, max_len=8)

    assert chunks == ["head", "    x"]
    assert all(chunk.strip() for chunk in chunks)


def test_split_message_drops_whitespace_only_line_at_boundary():
    content = "    \nhello world"

    assert split_message(content, max_len=8) == ["hello", "world"]


def test_split_message_drops_whitespace_only_tail_after_hard_break():
    prefix = "abcdefgh"

    assert split_message(prefix + "\n", max_len=8) == [prefix]
    assert split_message(prefix + " ", max_len=8) == [prefix]


def test_split_message_keeps_one_chunk_for_all_whitespace_input():
    content = " " * 10

    assert split_message(content, max_len=4) == [" " * 4]


def test_split_message_nonpositive_maxlen_returns_unsplit():
    content = "alpha beta gamma delta"

    assert split_message(content, max_len=0) == [content]
    assert split_message(content, max_len=-1) == [content]


def test_split_message_preserves_every_non_whitespace_character_in_order():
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


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_split_message_keeps_next_line_indent_at_each_kind_of_boundary(newline):
    for limit, indent in product(range(7, 33), (" ", "\t", "  \t ")):
        line = indent + "文🙂"
        for length, gap in ((limit - 2, ""), (limit - 1, ""), (limit, ""),
                            (limit - 1, " "), (limit, " \t")):
            first = "x" * length
            assert split_message(first + gap + newline + line, limit) == [first, line]


def test_split_message_only_drops_whole_blank_chunks_from_long_indentation():
    for limit in range(1, 19):
        head = "h" * limit
        for padding in range(3 * limit + 1):
            text = head + "\r\n" + " " * padding + "x"
            assert split_message(text, limit) == [head, " " * (padding % limit) + "x"]


def test_truncate_text_to_tokens_keeps_text_within_budget():
    text = "hello world " * 100

    result = truncate_text_to_tokens(text, 10_000)

    assert result == text


def test_truncate_text_to_tokens_truncates_over_budget(monkeypatch, byte_encoding):
    monkeypatch.setattr(token_encoding, "_encoding", byte_encoding)
    text = "word " * 1_000

    result = truncate_text_to_tokens(text, 50)

    assert result.endswith("\n... (truncated)")
    assert len(byte_encoding.encode_ordinary(result)) <= 50


def test_truncate_text_to_tokens_non_positive_budget_returns_text():
    text = "anything"

    assert truncate_text_to_tokens(text, 0) == text


def test_write_text_atomic_fsyncs_file_and_parent_directory(
    tmp_path: Path, monkeypatch
) -> None:
    target = tmp_path / "pairing.json"
    fsync_calls: list[int] = []
    closed_fds: list[int] = []

    def fake_fsync(fd: int) -> None:
        fsync_calls.append(fd)

    with monkeypatch.context() as patch:
        patch.setattr(file_io.os, "fsync", fake_fsync)
        patch.setattr(file_io.os, "open", lambda path, flags: 12345)
        patch.setattr(file_io.os, "close", lambda fd: closed_fds.append(fd))

        _write_text_atomic(target, '{"approved": {}}')

    assert target.read_text(encoding="utf-8") == '{"approved": {}}'
    assert len(fsync_calls) == 2
    assert fsync_calls[0] != 12345
    assert fsync_calls[1] == 12345
    assert closed_fds == [12345]


def test_write_text_atomic_keeps_file_when_directory_fsync_is_unsupported(
    tmp_path: Path, monkeypatch
) -> None:
    target = tmp_path / "pairing.json"
    fsync_calls: list[int] = []

    def fake_open(path, flags):
        raise OSError("directory fsync unsupported")

    with monkeypatch.context() as patch:
        patch.setattr(file_io.os, "fsync", lambda fd: fsync_calls.append(fd))
        patch.setattr(file_io.os, "open", fake_open)

        _write_text_atomic(target, '{"pending": {}}')

    assert target.read_text(encoding="utf-8") == '{"pending": {}}'
    assert len(fsync_calls) == 1


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"])
def test_atomic_write_text_creates_parent_and_replaces_exact_content(
    tmp_path: Path, newline: str,
) -> None:
    target = tmp_path / "runs" / "record.json"
    atomic_write_text(target, "old")
    assert target.read_text(encoding="utf-8") == "old"

    content = f'{{{newline}  "message": "café"{newline}}}{newline}'
    atomic_write_text(target, content)
    assert target.read_bytes() == content.encode("utf-8")

    atomic_write_text(target, "")
    assert target.read_text(encoding="utf-8") == ""


def test_atomic_write_lines_round_trip_replaces_target(tmp_path: Path) -> None:
    target = tmp_path / "history.jsonl"
    target.write_text("old\n", encoding="utf-8")

    atomic_write_lines(target, ['{"a": 1}', "café"])

    assert target.read_text(encoding="utf-8") == '{"a": 1}\ncafé\n'
    assert target.read_bytes() == '{"a": 1}\ncafé\n'.encode("utf-8")
    assert list(tmp_path.glob("*.tmp")) == []


@pytest.mark.parametrize("name", ["status.json", "更新状态-🐈.json"])
def test_atomic_record_reader_does_not_block_concurrent_replacement(tmp_path: Path, name: str) -> None:
    from nanobot.utils.atomic_file import _open_snapshot, read_atomic_bytes

    target = tmp_path / name
    atomic_write_lines(target, ['{"phase":"checking"}'])
    with _open_snapshot(target) as previous:
        atomic_write_lines(target, ['{"phase":"stopping"}'])
        assert previous.read() == b'{"phase":"checking"}\n'
        assert read_atomic_bytes(target) == b'{"phase":"stopping"}\n'
    assert read_atomic_bytes(target, max_bytes=2) == b'{"'


def test_atomic_write_lines_empty_input_replaces_file_with_empty(tmp_path: Path) -> None:
    target = tmp_path / "history.jsonl"
    target.write_text("old\n", encoding="utf-8")

    atomic_write_lines(target, [])

    assert target.read_text(encoding="utf-8") == ""
    assert list(tmp_path.glob("*.tmp")) == []


@pytest.mark.parametrize("error_type", [RuntimeError, KeyboardInterrupt])
@pytest.mark.parametrize(
    "write",
    [atomic_write_text, lambda path, text: atomic_write_lines(path, [text])],
    ids=["text", "lines"],
)
def test_atomic_writes_clean_temp_when_replace_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error_type: type[BaseException],
    write: Callable[[Path, str], None],
) -> None:
    target = tmp_path / "history.jsonl"
    target.write_text("kept\n", encoding="utf-8")

    def fail_replace(*_args: object, **_kwargs: object) -> None:
        raise error_type("replace failed")

    monkeypatch.setattr("nanobot.utils.atomic_file.replace_atomic", fail_replace)

    with pytest.raises(error_type, match="replace failed"):
        write(target, "new")

    assert target.read_text(encoding="utf-8") == "kept\n"
    assert list(tmp_path.glob("*.tmp")) == []


def test_atomic_write_lines_leaves_unrelated_tmp_sibling(tmp_path: Path) -> None:
    target = tmp_path / "history.jsonl"
    stale = target.with_name(target.name + ".tmp")
    stale.write_text("stale", encoding="utf-8")

    atomic_write_lines(target, ["fresh"])

    assert target.read_text(encoding="utf-8") == "fresh\n"
    assert stale.read_text(encoding="utf-8") == "stale"


def test_atomic_write_lines_skips_fsync_when_disabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "session.jsonl"
    fsync_calls: list[int] = []
    monkeypatch.setattr(atomic_file.os, "fsync", lambda fd: fsync_calls.append(fd))

    atomic_write_lines(target, ["line"], fsync=False)

    assert target.read_text(encoding="utf-8") == "line\n"
    assert fsync_calls == []


def test_atomic_write_lines_suppresses_directory_permission_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "history.jsonl"
    opened: list[tuple[object, int]] = []
    real_open = atomic_file.os.open

    def open_directory(path: object, flags: int, *args: object, **kwargs: object) -> int:
        opened.append((path, flags))
        if flags == os.O_RDONLY:
            raise PermissionError("directory open denied")
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(atomic_file.os, "open", open_directory)

    atomic_write_lines(target, ["ok"])

    assert target.read_text(encoding="utf-8") == "ok\n"
    assert opened == [(str(atomic_file.io_path(tmp_path)), os.O_RDONLY)]


@pytest.mark.parametrize("error_number", [errno.EINVAL, errno.EIO], ids=["unsupported", "io-error"])
@pytest.mark.parametrize(
    ("write", "expected_content"),
    [(atomic_write_text, "ok"), (lambda path, text: atomic_write_lines(path, [text]), "ok\n")],
    ids=["text", "lines"],
)
def test_atomic_writes_directory_fsync_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error_number: int,
    write: Callable[[Path, str], None], expected_content: str,
) -> None:
    """Only unsupported directory fsync errors are ignored; descriptors always close.

    The directory fd is faked so this path runs where ``os.open`` of a directory
    raises ``PermissionError`` (Windows). That suppress path has its own test.
    """
    target = tmp_path / "session.jsonl"
    directory_fd = 12345
    fsync_calls = 0
    real_fsync = atomic_file.os.fsync
    real_open = atomic_file.os.open
    real_close = atomic_file.os.close
    opened: list[tuple[object, int]] = []
    closed: list[int] = []

    def tracking_open(path: object, flags: int, *args: object, **kwargs: object) -> int:
        if flags == os.O_RDONLY:
            opened.append((path, directory_fd))
            return directory_fd
        return real_open(path, flags, *args, **kwargs)

    def tracking_close(fd: int) -> None:
        closed.append(fd)
        if fd != directory_fd:
            real_close(fd)

    def fsync_then_error(fd: int) -> None:
        nonlocal fsync_calls
        fsync_calls += 1
        if fsync_calls == 1:
            real_fsync(fd)
            return
        raise OSError(error_number, "directory fsync failed")

    monkeypatch.setattr(atomic_file.os, "open", tracking_open)
    monkeypatch.setattr(atomic_file.os, "close", tracking_close)
    monkeypatch.setattr(atomic_file.os, "fsync", fsync_then_error)

    if error_number == errno.EINVAL:
        write(target, "ok")
    else:
        with pytest.raises(OSError) as exc_info:
            write(target, "ok")
        assert exc_info.value.errno == error_number

    assert target.read_text(encoding="utf-8") == expected_content
    assert fsync_calls == 2
    assert opened == [(str(atomic_file.io_path(tmp_path)), directory_fd)]
    assert closed == [directory_fd]
