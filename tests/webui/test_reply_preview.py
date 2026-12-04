import pytest

from nanobot.webui.reply_preview import reply_preview


@pytest.mark.parametrize(("reply", "expected"), [
    ("<think>private</think>\n## **Done**\n\n[Report](https://example.org/?token=secret) is `ready`.\nDetails follow.",
     "Done Report is ready.…"),
    ("✅" * 140, "✅" * 119 + "…"),
    ("  \n  ", None),
    ("<think>private", None),
    ("![](https://example.org/image.png)", None),
    ("![](data:image/png;base64," + "x" * 8_000 + ")", None),
])
def test_notification_uses_only_a_short_visible_excerpt(reply: str, expected: str | None) -> None:
    assert reply_preview(reply) == expected
