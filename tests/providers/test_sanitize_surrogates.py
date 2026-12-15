"""Regression tests for lone UTF-16 surrogate scrubbing in provider payloads.

These lock down two behaviors:

1. ``nanobot.utils.helpers.sanitize_surrogates`` / ``sanitize_surrogates_deep``
   produce strings that can round-trip through ``str.encode('utf-8')`` even
   when the input contains unpaired surrogates.

2. ``LLMProvider._sanitize_empty_content`` applies the deep sanitize as a
   defense-in-depth pass so that ``UnicodeEncodeError: 'utf-8' codec can't
   encode characters ... surrogates not allowed`` cannot escape into the
   HTTP client when messages contain emoji-heavy history plus a lone
   surrogate leak (e.g. from Windows console input or a truncated JSON
   round-trip).
"""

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
        # Paired surrogates reconstruct to emoji and encode cleanly.
        paired = sanitize_surrogates("hello \ud83e\udd16 world")
        assert paired == "hello 🤖 world"
        paired.encode("utf-8")

        # Lone surrogate is replaced with U+FFFD and encodes cleanly.
        lone = sanitize_surrogates("hello \ud83e world")
        assert "\ud83e" not in lone
        assert "\ufffd" in lone
        lone.encode("utf-8")

        # Clean text is returned unchanged.
        for clean in ("plain ascii", "中文 + 🤖", "\ud7ff\ue000"):
            assert sanitize_surrogates(clean) is clean

        # Non-strings pass through untouched.
        assert sanitize_surrogates(None) is None  # type: ignore[arg-type]
        assert sanitize_surrogates(42) == 42  # type: ignore[arg-type]


class TestSanitizeSurrogatesDeep:
    def test_sanitize_surrogates_deep_preserves_clean_and_cleans_nested_structures(self):
        # Clean nested input returns the exact same object.
        payload = {"role": "user", "content": [{"type": "text", "text": "hi 🤖"}]}
        assert sanitize_surrogates_deep(payload) is payload

        # Lone surrogate inside nested dict/list content is scrubbed without mutating clean siblings.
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

        # Paired surrogates in a list collapse to emoji.
        assert sanitize_surrogates_deep(["a", "b \ud83e\udd16", "c"]) == ["a", "b 🤖", "c"]

        # Deep recursion preserves tuple type and cleans nested dict/list/str elements.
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
    """The provider-boundary defense-in-depth pass.

    Lone surrogates leaking into any string leaf of a request message must
    not survive ``_sanitize_empty_content``; otherwise the HTTP client will
    raise ``UnicodeEncodeError`` when serializing the request body.
    """

    def test_provider_sanitize_empty_content_scrubs_surrogates_and_preserves_clean(self):
        # Lone surrogate in plain string content.
        str_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "leak \ud83e here"},
        ])
        assert "\ud83e" not in str_res[0]["content"]
        str_res[0]["content"].encode("utf-8")

        # Lone surrogate in structured content block.
        block_res = LLMProvider._sanitize_empty_content([
            {
                "role": "assistant",
                "content": [{"type": "text", "text": "hi \ud83e there"}],
            },
        ])
        assert "\ud83e" not in block_res[0]["content"][0]["text"]
        block_res[0]["content"][0]["text"].encode("utf-8")

        # Paired surrogates reconstructed in content.
        paired_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "robot \ud83e\udd16 hello"},
        ])
        assert paired_res[0]["content"] == "robot 🤖 hello"

        # Clean input semantics remain unchanged.
        clean_res = LLMProvider._sanitize_empty_content([
            {"role": "user", "content": "plain 🤖 content"},
            {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
        ])
        assert clean_res[0]["content"] == "plain 🤖 content"
        assert clean_res[1]["content"][0]["text"] == "ok"

        # End-to-end: emoji-heavy history plus lone and paired surrogates encodes to UTF-8.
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


class TestBackwardCompatReExport:
    def test_cli_reexport_points_to_shared_helper(self):
        """The CLI module continues to expose ``_sanitize_surrogates`` as a
        thin alias so existing imports (e.g. ``SafeFileHistory`` in the
        legacy tests) keep working."""
        from nanobot.cli.commands import _sanitize_surrogates as cli_alias

        assert cli_alias is sanitize_surrogates
        assert cli_alias("hello \ud83e\udd16") == "hello 🤖"


if __name__ == "__main__":
    pytest.main([__file__, "-v"])
