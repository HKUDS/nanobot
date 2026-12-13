import hashlib
import os
import subprocess
import sys
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from pathlib import Path
from threading import Barrier, Event

import pytest
import tiktoken.load

from nanobot.utils import token_encoding


@pytest.fixture(autouse=True)
def cold_tokenizer(monkeypatch, tmp_path, byte_encoding):
    monkeypatch.setattr(token_encoding, "_encoding", None)
    monkeypatch.setenv("TIKTOKEN_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setattr(token_encoding, "_build_encoding", lambda: byte_encoding)


def test_prompt_prefix_uses_the_current_transcript_after_edits():
    # A tiny offline vocabulary where both appending a letter and inserting a
    # blank line can merge tokens across the old boundary.
    enc = tiktoken.Encoding(
        name="test-prefix", pat_str=r"\n+|[^\n]+",
        mergeable_ranks={**{bytes([i]): i for i in range(256)}, b"ab": 256, b"\n\n": 257},
        special_tokens={},
    )
    counter = token_encoding.PromptPrefix()
    for text in ("ab\na", "ab\nab", "ab\n\nab", "ac\n\nab", "字\nfirst\nnext", "字\nnew"):
        assert counter.count(enc, text) == len(enc.encode_ordinary(text))


def test_concurrent_consumers_wait_for_one_load(monkeypatch, byte_encoding):
    consumers = 8
    ready = Barrier(consumers)
    entered, release = Event(), Event()
    builds = []

    def load():
        builds.append(1)
        entered.set()
        assert release.wait(5)
        return byte_encoding

    def get():
        ready.wait(timeout=5)
        return token_encoding.get_token_encoding()

    monkeypatch.setattr(token_encoding, "_build_encoding", load)
    with ThreadPoolExecutor(max_workers=consumers) as pool:
        pending = [pool.submit(get) for _ in range(consumers)]
        try:
            assert entered.wait(5)
            done, _ = wait(pending, timeout=0.1, return_when=FIRST_COMPLETED)
            assert not done, "a consumer returned before the vocabulary was available"
        finally:
            release.set()
        assert all(task.result(timeout=5) is byte_encoding for task in pending)
    assert token_encoding.get_token_encoding() is byte_encoding
    assert len(builds) == 1


def test_load_error_is_shared_without_retrying_each_estimate(monkeypatch):
    calls = []

    def fail():
        calls.append(1)
        raise OSError("offline")

    monkeypatch.setattr(token_encoding, "_build_encoding", fail)
    for _ in range(2):
        with pytest.raises(RuntimeError, match="^Failed to load tiktoken tokenizer: offline$"):
            token_encoding.get_token_encoding()
    assert len(calls) == 1


@pytest.mark.parametrize("variable,value", [
    (None, None), ("TIKTOKEN_CACHE_DIR", "custom-cache"),
    ("DATA_GYM_CACHE_DIR", "legacy-cache"), ("TIKTOKEN_CACHE_DIR", ""),
])
def test_cache_location_respects_configuration(monkeypatch, tmp_path, variable, value):
    monkeypatch.delenv("TIKTOKEN_CACHE_DIR", raising=False)
    monkeypatch.delenv("DATA_GYM_CACHE_DIR", raising=False)
    monkeypatch.setattr("nanobot.config.paths.get_data_dir", lambda: tmp_path)
    if variable:
        monkeypatch.setenv(variable, value)
    token_encoding.get_token_encoding()
    if variable:
        assert os.environ[variable] == value
        if variable == "DATA_GYM_CACHE_DIR":
            assert "TIKTOKEN_CACHE_DIR" not in os.environ
    else:
        assert os.environ["TIKTOKEN_CACHE_DIR"] == str(tmp_path / "cache" / "tiktoken")


def test_completed_download_is_reused_after_reinitialization(monkeypatch, byte_encoding):
    downloads = []
    payload = b"test vocabulary"
    checksum = hashlib.sha256(payload).hexdigest()

    def download(url):
        downloads.append(url)
        return payload

    def load():
        assert tiktoken.load.read_file_cached("https://example.test/vocabulary", checksum) == payload
        return byte_encoding

    monkeypatch.setattr(tiktoken.load, "read_file", download)
    monkeypatch.setattr(token_encoding, "_build_encoding", load)
    for _ in range(2):
        assert token_encoding.get_token_encoding() is byte_encoding
        token_encoding.release_token_encoding()
        assert not token_encoding.token_encoding_loaded()
    assert downloads == ["https://example.test/vocabulary"]


def test_timed_out_consumer_can_reuse_the_pending_load(monkeypatch, byte_encoding):
    release = Event()
    builds = []

    def slow_load():
        builds.append(1)
        assert release.wait(5)
        return byte_encoding

    monkeypatch.setattr(token_encoding, "_build_encoding", slow_load)
    monkeypatch.setattr(token_encoding, "_LOAD_TIMEOUT_SECONDS", 0)
    try:
        with pytest.raises(RuntimeError, match="^Timed out waiting for tiktoken tokenizer$"):
            token_encoding.get_token_encoding()
    finally:
        release.set()
    monkeypatch.setattr(token_encoding, "_LOAD_TIMEOUT_SECONDS", 5)
    assert token_encoding.get_token_encoding() is byte_encoding
    assert len(builds) == 1


def test_timed_out_download_does_not_hold_up_process_exit(tmp_path):
    code = """
from threading import Event
from nanobot.utils import token_encoding
from nanobot.utils.helpers import estimate_message_tokens
started = Event()
def blocked():
    started.set()
    Event().wait()
token_encoding._build_encoding = blocked
token_encoding._LOAD_TIMEOUT_SECONDS = 0.05
try:
    estimate_message_tokens({"content": "hello"})
except RuntimeError as exc:
    assert str(exc) == "Timed out waiting for tiktoken tokenizer", exc
else:
    raise AssertionError("unexpected estimate while the tokenizer is stalled")
assert started.wait(2)
"""
    result = subprocess.run(
        [sys.executable, "-c", code], cwd=Path(__file__).resolve().parents[2],
        env={**os.environ, "TIKTOKEN_CACHE_DIR": str(tmp_path)},
        capture_output=True, text=True, timeout=10,
    )
    assert result.returncode == 0, result.stderr
