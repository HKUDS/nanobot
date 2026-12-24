from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from nanobot.channels.feishu import runtime as feishu_runtime
from nanobot.channels.feishu.runtime import (
    FeishuChannel,
    _extract_element_content,
    _extract_post_content,
    _extract_share_card_content,
)


def test_extract_post_content_supports_post_wrapper_shape() -> None:
    payload = {
        "post": {
            "zh_cn": {
                "title": "日报",
                "content": [
                    [
                        {"tag": "text", "text": "完成"},
                        {"tag": "img", "image_key": "img_1"},
                    ]
                ],
            }
        }
    }

    text, image_keys = _extract_post_content(payload)

    assert text == "日报 完成"
    assert image_keys == ["img_1"]


def test_extract_post_content_keeps_direct_shape_behavior() -> None:
    payload = {
        "title": "Daily",
        "content": [
            [
                {"tag": "text", "text": "report"},
                {"tag": "img", "image_key": "img_a"},
                {"tag": "img", "image_key": "img_b"},
            ]
        ],
    }

    text, image_keys = _extract_post_content(payload)

    assert text == "Daily report"
    assert image_keys == ["img_a", "img_b"]


def test_register_optional_event_keeps_builder_when_method_missing() -> None:
    class Builder:
        pass

    builder = Builder()
    same = FeishuChannel._register_optional_event(builder, "missing", object())
    assert same is builder


def test_register_optional_event_calls_supported_method() -> None:
    called = []

    class Builder:
        def register_event(self, handler):
            called.append(handler)
            return self

    builder = Builder()
    handler = object()
    same = FeishuChannel._register_optional_event(builder, "register_event", handler)

    assert same is builder
    assert called == [handler]


# Captured in Feishu P2P with file keys replaced. Text and a file arrive as one post,
# with attachments in top-level files rather than in the rich-text rows.
_POST_WITH_FILE = json.loads(
    '{"title": "",'
    ' "content": [[{"tag": "text", "text": "see attached", "style": []}]],'
    ' "content_v2": [[{"tag": "text", "text": "see attached", "style": []}]],'
    ' "files": [{"file_key": "file_v3_00175_key",'
    '             "file_name": "notice.pdf", "is_folder": false}]}'
)

_POST_WITH_FOLDER = json.loads(
    '{"title": "",'
    ' "content": [[{"tag": "text", "text": "my project", "style": []}]],'
    ' "files": [{"file_key": "file_v3_0116t_key",'
    '             "file_name": "first-flask", "is_folder": true}]}'
)

_POST_LOCALIZED = {
    "zh_cn": {
        "title": "",
        "content": [[{"tag": "text", "text": "附件"}]],
        "files": [
            {"file_key": "file_localized", "file_name": "成绩.pdf", "is_folder": False}
        ],
    }
}

_POST_WRAPPED = {
    "post": {
        "zh_cn": {
            "title": "",
            "content": [[{"tag": "text", "text": "wrapped"}]],
            "files": [
                {"file_key": "file_wrapped", "file_name": "a.txt", "is_folder": False}
            ],
        }
    }
}

_POST_WITHOUT_FILES = {
    "title": "",
    "content": [[{"tag": "text", "text": "plain text only"}]],
}


def test_extracts_file_from_direct_post_payload() -> None:
    files, folders = feishu_runtime._extract_post_attachments(_POST_WITH_FILE)
    assert folders == []
    assert len(files) == 1
    assert files[0]["file_key"] == "file_v3_00175_key"
    assert files[0]["file_name"] == "notice.pdf"


def test_folder_is_reported_for_graceful_fallback_not_download() -> None:
    files, folders = feishu_runtime._extract_post_attachments(_POST_WITH_FOLDER)
    assert files == []
    assert folders == ["first-flask"]


def test_extracts_files_from_localized_payload() -> None:
    files, folders = feishu_runtime._extract_post_attachments(_POST_LOCALIZED)
    assert folders == []
    assert [f["file_key"] for f in files] == ["file_localized"]


def test_extracts_files_from_post_envelope_payload() -> None:
    files, folders = feishu_runtime._extract_post_attachments(_POST_WRAPPED)
    assert folders == []
    assert [f["file_key"] for f in files] == ["file_wrapped"]


def test_returns_empty_when_payload_has_no_files() -> None:
    assert feishu_runtime._extract_post_attachments(_POST_WITHOUT_FILES) == ([], [])
    assert feishu_runtime._extract_post_attachments({}) == ([], [])


def test_skips_entries_without_usable_file_key() -> None:
    payload = {
        "content": [],
        "files": [
            {"file_name": "no-key.pdf", "is_folder": False},
            {"file_key": "", "is_folder": False},
            "not-a-dict",
            {"file_key": "file_ok", "file_name": "ok.pdf", "is_folder": False},
        ],
    }
    files, folders = feishu_runtime._extract_post_attachments(payload)
    assert folders == []
    assert [f["file_key"] for f in files] == ["file_ok"]


def test_folder_without_name_gets_placeholder() -> None:
    payload = {"content": [], "files": [{"file_key": "file_f", "is_folder": True}]}
    _, folders = feishu_runtime._extract_post_attachments(payload)
    assert folders == ["folder"]


def test_caption_still_extracted_alongside_files() -> None:
    text, images = feishu_runtime._extract_post_content(_POST_WITH_FILE)
    assert text == "see attached"
    assert images == []


def _make_mention_channel(bot_open_id: str | None = None) -> FeishuChannel:
    config = SimpleNamespace(
        app_id="test_id",
        app_secret="test_secret",
        verification_token="",
        event_encrypt_key="",
        group_policy="mention",
    )
    ch = FeishuChannel.__new__(FeishuChannel)
    ch.config = config
    ch._bot_open_id = bot_open_id
    return ch


def _make_message(mentions=None, content="hello"):
    return SimpleNamespace(content=content, mentions=mentions)


def _make_mention(open_id: str, user_id: str | None = None):
    mid = SimpleNamespace(open_id=open_id, user_id=user_id)
    return SimpleNamespace(id=mid)


class TestIsBotMentioned:
    def test_exact_match_with_bot_open_id(self):
        ch = _make_mention_channel(bot_open_id="ou_bot123")
        msg = _make_message(mentions=[_make_mention("ou_bot123")])
        assert ch._is_bot_mentioned(msg) is True

    def test_no_match_different_bot(self):
        ch = _make_mention_channel(bot_open_id="ou_bot123")
        msg = _make_message(mentions=[_make_mention("ou_other_bot")])
        assert ch._is_bot_mentioned(msg) is False

    def test_at_all_always_matches(self):
        ch = _make_mention_channel(bot_open_id="ou_bot123")
        msg = _make_message(content="@_all hello")
        assert ch._is_bot_mentioned(msg) is True

    def test_fallback_heuristic_when_no_bot_open_id(self):
        ch = _make_mention_channel(bot_open_id=None)
        msg = _make_message(mentions=[_make_mention("ou_some_bot", user_id=None)])
        assert ch._is_bot_mentioned(msg) is True

    def test_fallback_ignores_user_mentions(self):
        ch = _make_mention_channel(bot_open_id=None)
        msg = _make_message(mentions=[_make_mention("ou_user", user_id="u_12345")])
        assert ch._is_bot_mentioned(msg) is False

    def test_no_mentions_returns_false(self):
        ch = _make_mention_channel(bot_open_id="ou_bot123")
        msg = _make_message(mentions=None)
        assert ch._is_bot_mentioned(msg) is False


def _mention(key: str, name: str, open_id: str = "", user_id: str = ""):
    id_obj = SimpleNamespace(open_id=open_id, user_id=user_id) if (open_id or user_id) else None
    return SimpleNamespace(key=key, name=name, id=id_obj)


class TestResolveMentions:
    def test_single_mention_replaced(self):
        text = "hello @_user_1 how are you"
        mentions = [_mention("@_user_1", "Alice", open_id="ou_abc123")]
        result = FeishuChannel._resolve_mentions(text, mentions)
        assert "@Alice (ou_abc123)" in result
        assert "@_user_1" not in result

    def test_mention_with_both_ids(self):
        text = "@_user_1 said hi"
        mentions = [_mention("@_user_1", "Bob", open_id="ou_abc", user_id="uid_456")]
        result = FeishuChannel._resolve_mentions(text, mentions)
        assert "@Bob (ou_abc, user id: uid_456)" in result

    def test_mention_no_id_skipped(self):
        text = "@_user_1 said hi"
        mentions = [SimpleNamespace(key="@_user_1", name="Charlie", id=None)]
        result = FeishuChannel._resolve_mentions(text, mentions)
        assert result == "@_user_1 said hi"

    def test_multiple_mentions(self):
        text = "@_user_1 and @_user_2 are here"
        mentions = [
            _mention("@_user_1", "Alice", open_id="ou_a"),
            _mention("@_user_2", "Bob", open_id="ou_b"),
        ]
        result = FeishuChannel._resolve_mentions(text, mentions)
        assert "@Alice (ou_a)" in result
        assert "@Bob (ou_b)" in result
        assert "@_user_1" not in result
        assert "@_user_2" not in result

    def test_mention_before_punctuation_replaced(self):
        text = "hello @_user_1, are you there?"
        mentions = [_mention("@_user_1", "Alice", open_id="ou_a")]
        result = FeishuChannel._resolve_mentions(text, mentions)
        assert result == "hello @Alice (ou_a), are you there?"

    def test_no_mentions_returns_text(self):
        assert FeishuChannel._resolve_mentions("hello world", None) == "hello world"
        assert FeishuChannel._resolve_mentions("hello world", []) == "hello world"

    def test_empty_text_returns_empty(self):
        mentions = [_mention("@_user_1", "Alice", open_id="ou_a")]
        assert FeishuChannel._resolve_mentions("", mentions) == ""

    def test_mention_key_not_in_text_skipped(self):
        text = "hello world"
        mentions = [_mention("@_user_99", "Ghost", open_id="ou_ghost")]
        result = FeishuChannel._resolve_mentions(text, mentions)
        assert result == "hello world"


def test_extract_interactive_card_reads_user_dsl_body_elements() -> None:
    content = {
        "user_dsl": json.dumps(
            {
                "schema": "2.0",
                "body": {"elements": [{"tag": "markdown", "content": "**hello**"}]},
            }
        )
    }

    assert _extract_share_card_content(content, "interactive") == "**hello**"


def test_extract_interactive_card_reads_nested_text_elements() -> None:
    content = {"elements": [[{"tag": "text", "text": "hello"}]]}

    assert _extract_share_card_content(content, "interactive") == "hello"


def test_extract_interactive_card_reads_table_rows() -> None:
    content = {
        "elements": [
            {
                "tag": "table",
                "columns": [
                    {"name": "c0", "display_name": "Name"},
                    {"name": "c1", "display_name": "Score"},
                ],
                "rows": [{"c0": "Alice", "c1": 98}],
            }
        ]
    }

    assert _extract_share_card_content(content, "interactive") == "Name | Score\nAlice | 98"


def test_extract_post_content_tolerates_null_fields() -> None:
    text, images = _extract_post_content(
        {
            "title": None,
            "content": [
                [
                    {"tag": "text", "text": None},
                    {"tag": "a", "text": None},
                    {"tag": "at", "user_name": None},
                    {"tag": "text", "text": "ok"},
                    {"tag": "code_block", "language": None, "text": None},
                ]
            ],
        }
    )
    assert "@user" in text
    assert "ok" in text
    assert images == []


def test_extract_button_tolerates_null_multi_url() -> None:
    element = {"tag": "button", "text": {"content": "Go"}, "multi_url": None}
    assert _extract_element_content(element) == ["Go"]


def test_extract_column_set_tolerates_null_columns_and_elements() -> None:
    assert _extract_element_content({"tag": "column_set", "columns": None}) == []
    assert _extract_element_content(
        {"tag": "column_set", "columns": [{"elements": None}]}
    ) == []


def test_extract_div_tolerates_null_fields() -> None:
    assert _extract_element_content(
        {"tag": "div", "text": {"content": "hi"}, "fields": None}
    ) == ["hi"]


def test_interactive_card_button_null_multi_url() -> None:
    content = {
        "elements": [{"tag": "button", "text": {"content": "Go"}, "multi_url": None}]
    }
    assert _extract_share_card_content(content, "interactive") == "Go"


def test_parse_md_table_strips_markdown_formatting_in_headers_and_cells() -> None:
    table = FeishuChannel._parse_md_table(
        """
| **Name** | __Status__ | *Notes* | ~~State~~ |
| --- | --- | --- | --- |
| **Alice** | __Ready__ | *Fast* | ~~Old~~ |
"""
    )

    assert table is not None
    assert [col["display_name"] for col in table["columns"]] == [
        "Name",
        "Status",
        "Notes",
        "State",
    ]
    assert table["rows"] == [
        {"c0": "Alice", "c1": "Ready", "c2": "Fast", "c3": "Old"}
    ]


def test_split_headings_strips_embedded_markdown_before_bolding() -> None:
    channel = FeishuChannel.__new__(FeishuChannel)

    elements = channel._split_headings("# **Important** *status* ~~update~~")

    assert elements == [
        {
            "tag": "div",
            "text": {
                "tag": "lark_md",
                "content": "**Important status update**",
            },
        }
    ]


def test_split_headings_keeps_markdown_body_and_code_blocks_intact() -> None:
    channel = FeishuChannel.__new__(FeishuChannel)

    elements = channel._split_headings(
        "# **Heading**\n\nBody with **bold** text.\n\n```python\nprint('hi')\n```"
    )

    assert elements[0] == {
        "tag": "div",
        "text": {
            "tag": "lark_md",
            "content": "**Heading**",
        },
    }
    assert elements[1]["tag"] == "markdown"
    assert "Body with **bold** text." in elements[1]["content"]
    assert "```python\nprint('hi')\n```" in elements[1]["content"]


def test_build_card_elements_keeps_fenced_markdown_tables_intact() -> None:
    channel = FeishuChannel.__new__(FeishuChannel)
    text = "Before\n\n```\n| a | b |\n| - | - |\n| 1 | 2 |\n```\n\nAfter"

    elements = channel._build_card_elements(text)

    assert all(el.get("tag") != "table" for el in elements)
    joined = "\n".join(el["content"] for el in elements if el.get("tag") == "markdown")
    assert "```\n| a | b |\n| - | - |\n| 1 | 2 |\n```" in joined


def test_build_card_elements_still_parses_unfenced_markdown_tables() -> None:
    channel = FeishuChannel.__new__(FeishuChannel)
    text = "Before\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter"

    elements = channel._build_card_elements(text)

    assert any(el.get("tag") == "table" for el in elements)


def _md(text: str) -> dict:
    return {"tag": "markdown", "content": text}


def _table() -> dict:
    return {
        "tag": "table",
        "columns": [{"tag": "column", "name": "c0", "display_name": "A", "width": "auto"}],
        "rows": [{"c0": "v"}],
        "page_size": 2,
    }


_split_tables = FeishuChannel._split_elements_by_table_limit


def test_empty_list_returns_single_empty_group() -> None:
    assert _split_tables([]) == [[]]


def test_no_tables_returns_single_group() -> None:
    els = [_md("hello"), _md("world")]
    result = _split_tables(els)
    assert result == [els]


def test_single_table_stays_in_one_group() -> None:
    els = [_md("intro"), _table(), _md("outro")]
    result = _split_tables(els)
    assert len(result) == 1
    assert result[0] == els


def test_two_tables_split_into_two_groups() -> None:
    t1 = {
        "tag": "table",
        "columns": [{"tag": "column", "name": "c0", "display_name": "A", "width": "auto"}],
        "rows": [{"c0": "table-one"}],
        "page_size": 2,
    }
    t2 = {
        "tag": "table",
        "columns": [{"tag": "column", "name": "c0", "display_name": "B", "width": "auto"}],
        "rows": [{"c0": "table-two"}],
        "page_size": 2,
    }
    els = [_md("before"), t1, _md("between"), t2, _md("after")]
    result = _split_tables(els)
    assert len(result) == 2
    assert t1 in result[0]
    assert t2 not in result[0]
    assert t2 in result[1]
    assert t1 not in result[1]


def test_three_tables_split_into_three_groups() -> None:
    tables = [
        {"tag": "table", "columns": [], "rows": [{"c0": f"t{i}"}], "page_size": 1}
        for i in range(3)
    ]
    els = tables[:]
    result = _split_tables(els)
    assert len(result) == 3
    for i, group in enumerate(result):
        assert tables[i] in group


def test_leading_markdown_stays_with_first_table() -> None:
    intro = _md("intro")
    t = _table()
    result = _split_tables([intro, t])
    assert len(result) == 1
    assert result[0] == [intro, t]


def test_trailing_markdown_after_second_table() -> None:
    t1, t2 = _table(), _table()
    tail = _md("end")
    result = _split_tables([t1, t2, tail])
    assert len(result) == 2
    assert result[1] == [t2, tail]


def test_non_table_elements_before_first_table_kept_in_first_group() -> None:
    head = _md("head")
    t1, t2 = _table(), _table()
    result = _split_tables([head, t1, t2])
    assert result[0] == [head, t1]
    assert result[1] == [t2]


@pytest.mark.asyncio
async def test_feishu_downloaded_media_filename_cannot_escape_media_dir(monkeypatch, tmp_path):
    media_dir = tmp_path / "media"
    media_dir.mkdir()
    outside = tmp_path / "escaped.txt"

    monkeypatch.setattr(feishu_runtime, "get_media_dir", lambda _channel: media_dir)

    channel = FeishuChannel.__new__(FeishuChannel)
    channel.logger = SimpleNamespace(
        debug=lambda *args, **kwargs: None,
        warning=lambda *args, **kwargs: None,
    )

    def fake_download(_message_id, _file_key, _resource_type):
        return b"owned", "../escaped.txt"

    channel._download_file_sync = fake_download

    path_str, content = await channel._download_and_save_media(
        "file", {"file_key": "fk_123"}, "msg_123"
    )

    saved_path = Path(path_str)
    assert not outside.exists()
    assert saved_path.parent == media_dir
    assert saved_path.name == "escaped.txt"
    assert saved_path.read_bytes() == b"owned"
    assert content == f"[file: {saved_path}]"
