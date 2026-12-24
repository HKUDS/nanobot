import asyncio
from collections import defaultdict
from dataclasses import dataclass, field, replace
from pathlib import Path

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import (
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
    replace_outbound_event,
)
from nanobot.channels.markdown_images import extract_reply_images

_MAX_REPLY_IMAGE_STREAMS = 256


def is_reply(msg: OutboundMessage) -> bool:
    if msg.event is None:
        return "response_input_ids" in msg.metadata
    return isinstance(msg.event, StreamDeltaEvent | StreamEndEvent | StreamedResponseEvent)


@dataclass(slots=True)
class ReplyImageStream:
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
        visible = text[:-1].rstrip() if text.endswith("!") else text
        self.pending = text[len(visible):]
        self.published += len(visible)
        return visible


async def prepare_reply_images(
    msg: OutboundMessage, streams: defaultdict[tuple[str, str | None], ReplyImageStream],
    workspace: Path, media_dir: Path,
) -> tuple[OutboundMessage, ...]:
    event = msg.event
    if isinstance(event, StreamDeltaEvent | StreamEndEvent):
        key = (msg.chat_id, event.stream_id)
        if key in streams:
            stream = streams.pop(key)
            streams[key] = stream
        else:
            if not (isinstance(event, StreamEndEvent) and not event.merge_next):
                while streams and len(streams) >= _MAX_REPLY_IMAGE_STREAMS:
                    del streams[next(iter(streams))]
            stream = streams[key]
        delta = stream.feed(msg.content)
        if isinstance(event, StreamEndEvent) and not event.merge_next:
            del streams[key]
            if stream.pending is None:
                clean, _ = await asyncio.to_thread(extract_reply_images, "".join(stream.chunks), workspace, media_dir)
                delta = clean[stream.published:]
            else:
                delta += stream.pending
        if delta and delta == msg.content:
            return (msg,)
        parts = (replace_outbound_event(msg, StreamDeltaEvent(delta, event.stream_id)),) if delta else ()
        if isinstance(event, StreamEndEvent):
            return (*parts, replace_outbound_event(msg, replace(event, content="")))
        return parts

    if msg.media or "![" not in msg.content:
        return (msg,)
    text, paths = await asyncio.to_thread(extract_reply_images, msg.content, workspace, media_dir)
    streamed = isinstance(event, StreamedResponseEvent)
    if streamed and not paths:
        return ()
    return (replace(msg, content="" if streamed else text.strip(), event=None, media=paths),)
