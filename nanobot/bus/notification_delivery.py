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
NOTIFICATION_AUDIENCES: dict[type[AgentEvent], NotificationAudience] = {ProgressEvent: "lifecycle",
    FileEditEvent: "lifecycle", StreamDeltaEvent: "channel", StreamEndEvent: "channel",
    ContextCompactionEvent: "channel", RetryWaitEvent: "lifecycle", RecoveryStateEvent: "interactive",
    RetryStatusEvent: "interactive", ResponseSourceEvent: "interactive", ModelRequestEvent: "interactive",
    PromptSourcesEvent: "interactive"}

def notification_is_deliverable(event_type: type[AgentEvent], *, channel: str, publish_lifecycle: bool) -> bool:
    if (audience := NOTIFICATION_AUDIENCES.get(event_type)) is None:
        return False
    return publish_lifecycle if audience == 'lifecycle' else channel == 'websocket' and (event_type is not RetryStatusEvent or publish_lifecycle) if audience == 'interactive' else True
