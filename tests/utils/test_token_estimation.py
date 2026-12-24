import json
import threading
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from threading import Barrier, Event

import pytest
import tiktoken
import tiktoken.load

from nanobot.utils import helpers, token_encoding
from nanobot.utils.helpers import (
    estimate_message_tokens,
    estimate_prompt_tokens,
    estimate_prompt_tokens_chain,
)


class _NoCounterProvider:
    pass


class _BrokenCounterProvider:
    def estimate_prompt_tokens(self, messages, tools=None, model=None):
        raise RuntimeError("counter unavailable")


@pytest.fixture(autouse=True)
def isolate_token_caches():
    helpers._TOOLS_TOKEN_CACHE.clear()
    yield
    helpers._TOOLS_TOKEN_CACHE.clear()


@pytest.mark.parametrize("text", ["hello world", "你好，世界🙂", "print(123)\n", "<|endoftext|>"])
def test_token_estimation_treats_prompt_text_as_ordinary(text, byte_encoding):
    expected = len(byte_encoding.encode_ordinary(text)) + 4
    assert estimate_prompt_tokens_chain(
        _NoCounterProvider(), "custom-model", [{"role": "user", "content": text}],
    ) == (expected, "tiktoken")
    assert estimate_message_tokens({"role": "user", "content": text}) == expected


def test_provider_counter_does_not_initialize_fallback(monkeypatch):
    def forbidden():
        raise AssertionError("provider counter must take precedence")

    class Provider:
        def estimate_prompt_tokens(self, messages, tools=None, model=None):
            assert model == "provider-specific-model"
            return 1234, "provider-local"

    monkeypatch.setattr(helpers, "_get_token_encoding", forbidden)
    assert estimate_prompt_tokens_chain(
        Provider(), "provider-specific-model", [{"role": "user", "content": "hi"}],
    ) == (1234, "provider-local")


def test_estimate_prompt_tokens_chain_falls_back_without_provider_counter() -> None:
    tokens, source = estimate_prompt_tokens_chain(
        _NoCounterProvider(),
        "test-model",
        [{"role": "user", "content": "hello"}],
    )

    assert tokens > 0
    assert source == "tiktoken"


def test_estimate_prompt_tokens_chain_falls_back_when_provider_counter_fails() -> None:
    tokens, source = estimate_prompt_tokens_chain(
        _BrokenCounterProvider(),
        "test-model",
        [{"role": "user", "content": "hello"}],
    )

    assert tokens > 0
    assert source == "tiktoken"


@pytest.mark.parametrize("estimate", [
    lambda: estimate_prompt_tokens([{"content": "hello"}]),
    lambda: estimate_prompt_tokens_chain(_NoCounterProvider(), "test-model", [{"content": "hello"}]),
    lambda: estimate_message_tokens({"content": "hello"}),
], ids=["prompt", "prompt-chain", "message"])
def test_tokenizer_error_reaches_caller(monkeypatch, estimate):
    def unavailable():
        raise RuntimeError("Failed to load tiktoken tokenizer: offline")

    monkeypatch.setattr(helpers, "_get_token_encoding", unavailable)
    with pytest.raises(RuntimeError, match="^Failed to load tiktoken tokenizer: offline$"):
        estimate()


def test_estimate_prompt_tokens_caches_tools_encoding(monkeypatch) -> None:
    class FakeEncoding:
        def __init__(self) -> None:
            self.encoded: list[str] = []

        def encode_ordinary(self, text: str) -> list[int]:
            self.encoded.append(text)
            return list(range(max(1, len(text) // 4)))

    fake_encoding = FakeEncoding()
    monkeypatch.setattr(token_encoding, "_encoding", fake_encoding)
    tools = [{"type": "function", "function": {"name": "demo", "description": "cached"}}]
    messages = [{"role": "user", "content": "hello"}]

    first = estimate_prompt_tokens(messages, tools)
    second = estimate_prompt_tokens(messages, tools)

    assert first == second
    rendered_tools = "\n" + json.dumps(tools, ensure_ascii=False)
    assert fake_encoding.encoded.count(rendered_tools) == 1


def test_concurrent_prompt_estimates_cache_both_tool_separator_counts(monkeypatch) -> None:
    tools = [{"type": "function", "function": {"name": "demo"}}]
    rendered = json.dumps(tools, ensure_ascii=False)
    barrier = threading.Barrier(2)
    encoded_tools = []

    class Encoding:
        def encode_ordinary(self, text: str) -> list[int]:
            if text in (rendered, "\n" + rendered):
                encoded_tools.append(text)
                if len(encoded_tools) <= 2:
                    barrier.wait(timeout=5)
            return list(text.encode("utf-8"))

    monkeypatch.setattr(helpers, "_get_token_encoding", Encoding)
    messages = [{"role": "user", "content": "hello"}]
    with ThreadPoolExecutor(max_workers=2) as pool:
        empty = pool.submit(estimate_prompt_tokens, [], tools)
        nonempty = pool.submit(estimate_prompt_tokens, messages, tools)
        assert empty.result(timeout=5) == len(rendered)
        assert nonempty.result(timeout=5) == len(rendered) + 1 + len("hello") + 4
    assert estimate_prompt_tokens([], tools) == len(rendered)
    assert estimate_prompt_tokens(messages, tools) == len(rendered) + 1 + len("hello") + 4
    assert sorted(encoded_tools) == sorted([rendered, "\n" + rendered])


def test_estimate_prompt_tokens_recomputes_when_tool_items_change(monkeypatch) -> None:
    class FakeEncoding:
        def __init__(self) -> None:
            self.encoded: list[str] = []

        def encode_ordinary(self, text: str) -> list[int]:
            self.encoded.append(text)
            return list(range(max(1, len(text) // 4)))

    fake_encoding = FakeEncoding()
    monkeypatch.setattr(token_encoding, "_encoding", fake_encoding)

    tools = [{"type": "function", "function": {"name": "before"}}]
    messages = [{"role": "user", "content": "hello"}]
    estimate_prompt_tokens(messages, tools)

    tools[0] = {"type": "function", "function": {"name": "after"}}
    estimate_prompt_tokens(messages, tools)

    before_tools = "\n" + json.dumps(
        [{"type": "function", "function": {"name": "before"}}], ensure_ascii=False
    )
    after_tools = "\n" + json.dumps(tools, ensure_ascii=False)
    assert before_tools in fake_encoding.encoded
    assert after_tools in fake_encoding.encoded


class TestTokenEncoding:
    @pytest.fixture(autouse=True)
    def cold_tokenizer(self, monkeypatch):
        monkeypatch.setattr(token_encoding, "_encoding", None)

    def test_cold_count_and_reload_without_network_or_cache(self, monkeypatch, tmp_path):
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
        assert estimate_message_tokens({"content": "hello world"}) == 6
        assert token_encoding.get_token_encoding() is not enc
        assert not cache.exists()

    def test_corrupt_vocabulary_fails_before_counting(self, monkeypatch):
        monkeypatch.setattr(token_encoding, "_CL100K_SHA256", "0" * 64)
        with pytest.raises(RuntimeError, match="cl100k_base vocabulary checksum mismatch"):
            estimate_message_tokens({"content": "hello"})
        assert not token_encoding.token_encoding_loaded()

    def test_prompt_prefix_uses_the_current_transcript_after_edits(self):
        enc = tiktoken.Encoding(
            name="test-prefix", pat_str=r"\n+|[^\n]+",
            mergeable_ranks={**{bytes([i]): i for i in range(256)}, b"ab": 256, b"\n\n": 257},
            special_tokens={},
        )
        counter = token_encoding.PromptPrefix()
        for text in ("ab\na", "ab\nab", "ab\n\nab", "ac\n\nab", "字\nfirst\nnext", "字\nnew"):
            assert counter.count(enc, text) == len(enc.encode_ordinary(text))

    def test_concurrent_consumers_wait_for_one_load(self, monkeypatch, byte_encoding):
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
