from dataclasses import dataclass

from nanobot.events import AgentEvent


@dataclass(frozen=True)
class PairingChanged(AgentEvent):
    pass
