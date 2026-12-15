"""Project Markdown replies for channels that send images as attachments."""

import asyncio
from dataclasses import dataclass, field, replace
from pathlib import Path

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import StreamDeltaEvent, StreamedResponseEvent, StreamEndEvent
from nanobot.channels.markdown_images import extract_reply_images


@dataclass(slots=True)
class ReplyImageStream:
    # Preserve code fences and other Markdown context when parsing the held suffix.
    chunks: list[str] = field(default_factory=list)
    published: int = 0
    pending: str | None = ""

    def feed(self, delta: str) -> str:
        self.chunks.append(delta)
        if self.pending is None:
            return ""
        text = self.pending + delta
        if "![" in text:
            self.pending = None
            return ""
        # The opener may be split across two deltas.
        visible = text[:-1].rstrip() if text.endswith("!") else text
        self.pending = text[len(visible):]
        self.published += len(visible)
        return visible


async def prepare_reply_images(
    msg: OutboundMessage, streams: dict[tuple[str, str | None], ReplyImageStream],
    workspace: Path, media_dir: Path,
) -> tuple[OutboundMessage, ...]:
    event = msg.event
    if isinstance(event, StreamDeltaEvent | StreamEndEvent):
        key = (msg.chat_id, event.stream_id)
        stream = streams.setdefault(key, ReplyImageStream())
        delta = stream.feed(msg.content)
        if isinstance(event, StreamDeltaEvent):
            if not delta:
                return ()
            if delta == msg.content:
                return (msg,)
            return (replace(msg, content=delta, event=replace(event, content=delta)),)
        if not event.merge_next:
            del streams[key]
            if stream.pending is None:
                clean, _ = await asyncio.to_thread(extract_reply_images, "".join(stream.chunks), workspace, media_dir)
                delta += clean[stream.published:]
            else:
                delta += stream.pending
        if delta == msg.content:
            return (msg,)
        end = replace(msg, content="", event=replace(event, content=""))
        if not delta:
            return (end,)
        chunk = StreamDeltaEvent(content=delta, stream_id=event.stream_id)
        return (replace(msg, content=delta, event=chunk), end)

    if msg.media or "![" not in msg.content:
        return (msg,)
    text, paths = await asyncio.to_thread(extract_reply_images, msg.content, workspace, media_dir)
    if isinstance(event, StreamedResponseEvent):
        # The stream delivered the text. Only a completed answer may upload files.
        if not paths:
            return ()
        return (replace(msg, content="", event=None, media=paths),)
    return (replace(msg, content=text.strip(), media=paths),)
