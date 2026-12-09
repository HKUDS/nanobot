from typing import Literal

from nanobot.bus.outbound_events import (
    FileEditEvent,
    ProgressEvent,
    RetryStatusEvent,
    StreamDeltaEvent,
    StreamEndEvent,
)
from nanobot.context_sources import PromptSourcesEvent
from nanobot.events import (
    AgentEvent,
    ContextCompactionEvent,
    ModelRequestEvent,
    RecoveryStateEvent,
    ResponseSourceEvent,
    RetryWaitEvent,
)

NotificationAudience = Literal["channel", "lifecycle", "interactive"]

NOTIFICATION_AUDIENCES: dict[type[AgentEvent], NotificationAudience] = {
    ProgressEvent: "lifecycle",
    FileEditEvent: "lifecycle",
    StreamDeltaEvent: "channel",
    StreamEndEvent: "channel",
    ContextCompactionEvent: "channel",
    RetryWaitEvent: "lifecycle",
    RecoveryStateEvent: "interactive",
    RetryStatusEvent: "interactive",
    ResponseSourceEvent: "interactive",
    ModelRequestEvent: "interactive",
    PromptSourcesEvent: "interactive",
}


def notification_is_deliverable(
    event_type: type[AgentEvent],
    *,
    publish_lifecycle: bool,
    interactive: bool = False,
) -> bool:
    """Admit operation notifications only by explicit audience policy."""
    audience = NOTIFICATION_AUDIENCES.get(event_type)
    if audience is None:
        return False
    if audience == "lifecycle":
        return publish_lifecycle
    if audience == "interactive":
        return interactive and (
            event_type is not RetryStatusEvent or publish_lifecycle
        )
    return True
