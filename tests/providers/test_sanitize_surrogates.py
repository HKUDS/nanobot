from __future__ import annotations

import json

import pytest

from nanobot.providers.base import LLMProvider
from nanobot.utils.helpers import (
    sanitize_surrogates,
    sanitize_surrogates_deep,
)


class TestSanitizeSurrogates:
    def test_sanitize_surrogates_handles_paired_lone_clean_and_non_strings(self):
        paired = sanitize_surrogates("hello \ud83e\udd16 world")
        assert paired == "hello 🤖 world"
        paired.encode("utf-8")

        lone = sanitize_surrogates("hello \ud83e world")
        assert "\ud83e" not in lone
        assert "\ufffd" in lone
        lone.encode("utf-8")

        for clean in ("plain ascii", "中文 + 🤖", "\ud7ff\ue000"):
            assert sanitize_surrogates(clean) is clean

        assert sanitize_surrogates(None) is None  # type: ignore[arg-type]
        assert sanitize_surrogates(42) == 42  # type: ignore[arg-type]


class TestSanitizeSurrogatesDeep:
    def test_sanitize_surrogates_deep_preserves_clean_and_cleans_nested_structures(self):
        payload = {"role": "user", "content": [{"type": "text", "text": "hi 🤖"}]}
        assert sanitize_surrogates_deep(payload) is payload

        dirty = {
            "role": "user",
            "content": [
                {"type": "text", "text": "hello \ud83e world"},
                {"type": "text", "text": "normal 🤖"},
            ],
        }
        cleaned = sanitize_surrogates_deep(dirty)
        assert cleaned is not dirty
        assert "\ud83e" not in cleaned["content"][0]["text"]
        assert cleaned["content"][1]["text"] == "normal 🤖"
        json.dumps(cleaned, ensure_ascii=False).encode("utf-8")

        assert sanitize_surrogates_deep(["a", "b \ud83e\udd16", "c"]) == ["a", "b 🤖", "c"]

        dirty_tuple = (
            {"k": "\ud83e"},
            ["nested", "\ud83e\udd16"],
            "\ud83e clean",
        )
        cleaned_tuple = sanitize_surrogates_deep(dirty_tuple)
        assert isinstance(cleaned_tuple, tuple)
        assert "\ud83e" not in cleaned_tuple[0]["k"]
        assert cleaned_tuple[1][1] == "🤖"


class TestProviderSanitizeEmptyContent:
    def test_provider_sanitize_empty_content_scrubs_surrogates_and_preserves_clean(self):
        str_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "leak \ud83e here"},
        ])
        assert "\ud83e" not in str_res[0]["content"]
        str_res[0]["content"].encode("utf-8")

        block_res = LLMProvider._sanitize_empty_content([
            {
                "role": "assistant",
                "content": [{"type": "text", "text": "hi \ud83e there"}],
            },
        ])
        assert "\ud83e" not in block_res[0]["content"][0]["text"]
        block_res[0]["content"][0]["text"].encode("utf-8")

        paired_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "robot \ud83e\udd16 hello"},
        ])
        assert paired_res[0]["content"] == "robot 🤖 hello"

        clean_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "plain 🤖 content"},
            {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
        ])
        assert clean_res[0]["content"] == "plain 🤖 content"
        assert clean_res[1]["content"][0]["text"] == "ok"

        full_messages = [
            {"role": "system", "content": "You are a 🐱 assistant."},
            {"role": "user", "content": "🤖 fixed?"},
            {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "answer with a lone \ud83e half and paired \ud83e\udd16"},
                ],
            },
        ]
        cleaned = LLMProvider._sanitize_empty_content(full_messages)
        json.dumps({"model": "x", "messages": cleaned}, ensure_ascii=False).encode("utf-8")
        assert cleaned[0]["content"] == "You are a 🐱 assistant."
        assert cleaned[1]["content"] == "🤖 fixed?"
        assert cleaned[2]["content"][0]["text"] == "answer with a lone \ufffd half and paired 🤖"


if __name__ == "__main__":
    pytest.main([__file__, "-v"])
