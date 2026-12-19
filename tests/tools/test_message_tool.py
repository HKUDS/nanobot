import os

import pytest

from nanobot.agent.tools.context import RequestContext, request_context
from nanobot.agent.tools.message import MessageTool
from nanobot.bus.events import OutboundMessage
from nanobot.config.paths import get_workspace_path


def _make_tool(**kwargs) -> tuple[MessageTool, list[OutboundMessage]]:
    sent: list[OutboundMessage] = []

    async def _send(msg: OutboundMessage) -> None:
        sent.append(msg)

    return MessageTool(send_callback=_send, **kwargs), sent


@pytest.mark.asyncio
async def test_message_tool_input_validation() -> None:
    result = await MessageTool().execute(content="test")
    assert result == "Error: No target channel/chat specified"

    for bad in (
        "not a list",
        [["ok"], "row-not-a-list"],
        [["ok", 42]],
        [[None]],
    ):
        result = await MessageTool().execute(
            content="hi",
            channel="telegram",
            chat_id="1",
            buttons=bad,
        )
        assert result == "Error: buttons must be a list of list of strings", f"buttons={bad!r}"


@pytest.mark.asyncio
async def test_message_tool_metadata_inheritance_and_media_delivery_flag() -> None:
    tool, sent = _make_tool()
    await tool.execute(
        content="image",
        channel="websocket",
        chat_id="chat-1",
        media=["/tmp/generated.png"],
    )
    assert sent[0].metadata == {"_record_channel_delivery": True}

    tool, sent = _make_tool()
    slack_meta = {"slack": {"thread_ts": "111.222", "channel_type": "channel"}}
    with request_context(RequestContext(channel="slack", chat_id="C123", metadata=slack_meta)):
        await tool.execute(content="thread reply")
    assert sent[0].metadata == slack_meta

    sent.clear()
    with request_context(RequestContext(channel="slack", chat_id="C123", metadata={})):
        await tool.execute(content="plain reply")
    assert sent[0].metadata == {}

    tool, sent = _make_tool()
    with request_context(RequestContext(channel="slack", chat_id="C123", metadata=slack_meta)):
        await tool.execute(content="channel reply", channel="slack", chat_id="C999")
    assert sent[0].metadata == {}


@pytest.mark.asyncio
async def test_message_tool_resolves_media_paths(tmp_path) -> None:
    tool, sent = _make_tool()
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=["output/image.png"],
    )
    assert sent[0].media == [str(get_workspace_path() / "output/image.png")]

    workspace = tmp_path / "workspace"
    tool, sent = _make_tool(workspace=workspace)
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=["output/image.png"],
    )
    assert sent[0].media == [str(workspace / "output/image.png")]

    tool, sent = _make_tool()
    abs_path = os.path.abspath(os.path.join(os.sep, "tmp", "abs_image.png"))
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[abs_path],
    )
    assert sent[0].media == [abs_path]

    tool, sent = _make_tool()
    url = "https://example.com/image.png"
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[url],
    )
    assert sent[0].media == [url]

    tool, sent = _make_tool()
    mixed_abs = os.path.abspath(os.path.join(os.sep, "tmp", "absolute.png"))
    await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[
            "output/relative.png",
            mixed_abs,
            "https://example.com/url.png",
            "http://example.com/http.png",
        ],
    )
    assert sent[0].media == [
        str(get_workspace_path() / "output/relative.png"),
        mixed_abs,
        "https://example.com/url.png",
        "http://example.com/http.png",
    ]


@pytest.mark.asyncio
async def test_message_tool_workspace_media_restriction(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("secret", encoding="utf-8")
    image = workspace / "image.png"
    image.write_text("image", encoding="utf-8")

    tool, sent = _make_tool(workspace=workspace, restrict_to_workspace=True)
    result = await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[str(outside)],
    )
    assert result.startswith("Error: media path is not allowed:")
    assert "outside allowed directory" in result
    assert sent == []

    tool, sent = _make_tool(workspace=workspace, restrict_to_workspace=True)
    result = await tool.execute(
        content="see attached",
        channel="telegram",
        chat_id="1",
        media=[str(image)],
    )
    assert result == "Message sent to telegram:1 with 1 attachments"
    assert sent[0].media == [str(image.resolve())]


@pytest.mark.asyncio
async def test_message_tool_websocket_target_isolation(tmp_path) -> None:
    conv = "550e8400-e29b-41d4-a716-446655440000"
    f = tmp_path / "doc.md"
    f.write_text("hello", encoding="utf-8")

    tool, sent = _make_tool()
    with request_context(RequestContext(channel="websocket", chat_id=conv, metadata={})):
        result = await tool.execute(
            content="see file",
            channel="websocket",
            chat_id="anon-deadbeefcafe",
            media=[str(f)],
        )
    assert result.startswith("Error: chat_id does not match")
    assert sent == []

    tool, sent = _make_tool()
    with request_context(RequestContext(channel="websocket", chat_id=conv, metadata={})):
        result = await tool.execute(
            content="see file",
            channel="websocket",
            chat_id=conv,
            media=[str(f)],
        )
    assert result.startswith("Message sent")
    assert sent[0].chat_id == conv

    tool, sent = _make_tool()
    with request_context(RequestContext(channel="cli", chat_id="direct", metadata={})):
        result = await tool.execute(
            content="ping",
            channel="websocket",
            chat_id=conv,
            media=[str(f)],
        )
    assert result.startswith("Message sent")
    assert sent[0].channel == "websocket"
    assert sent[0].chat_id == conv
