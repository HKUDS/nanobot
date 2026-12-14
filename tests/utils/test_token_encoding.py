from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from threading import Barrier, Event

import pytest
import tiktoken.load

from nanobot.utils import token_encoding
from nanobot.utils.helpers import estimate_message_tokens, truncate_text_to_tokens


@pytest.fixture(autouse=True)
def cold_tokenizer(monkeypatch):
    monkeypatch.setattr(token_encoding, "_encoding", None)


def test_cold_count_and_reload_without_network_or_cache(monkeypatch, tmp_path):
    def offline(url):
        raise OSError(f"offline: {url}")

    cache = tmp_path / "cache"
    monkeypatch.setenv("TIKTOKEN_CACHE_DIR", str(cache))
    monkeypatch.setattr(tiktoken.load, "read_file", offline)
    assert estimate_message_tokens({"content": "hello world"}) == 6
    enc = token_encoding.get_token_encoding()
    assert enc.encode_ordinary("I'm 12345\n你好") == [40, 2846, 220, 4513, 1774, 198, 57668, 53901]
    assert enc.encode_single_token("<|endoftext|>") == 100257

    token_encoding.release_token_encoding()
    assert not token_encoding.token_encoding_loaded()
    assert truncate_text_to_tokens("hello world", 1) == "hello"
    assert token_encoding.get_token_encoding() is not enc
    assert not cache.exists()


def test_corrupt_vocabulary_fails_before_counting(monkeypatch):
    monkeypatch.setattr(token_encoding, "_CL100K_SHA256", "0" * 64)
    with pytest.raises(RuntimeError, match="cl100k_base vocabulary checksum mismatch"):
        estimate_message_tokens({"content": "hello"})
    assert not token_encoding.token_encoding_loaded()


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
