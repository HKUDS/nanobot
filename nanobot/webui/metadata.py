from __future__ import annotations

from typing import TYPE_CHECKING

from nanobot.bus.events import INBOUND_META_TURN_ID
from nanobot.webui.session_identity import webui_session_key

if TYPE_CHECKING:
    from nanobot.agent.tools.context import RequestContext

WEBUI_TURN_METADATA_KEY = INBOUND_META_TURN_ID
WEBUI_SYSTEM_COMMAND_TURN_PREFIX = "webui-system:"
WEBUI_PRESET_DRAFT_KEY = "_webui_preset_draft"
# Set by authenticated WebUI ingress, never copied from an envelope's metadata.
WEBUI_RESTART_CONTROL_METADATA_KEY = "_webui_restart_control"
WEBSOCKET_TURN_OWNER_METADATA_KEY = "_websocket_turn_owner"
WEBUI_MESSAGE_SOURCE_METADATA_KEY = "_webui_message_source"
# Only authenticated, saved WebUI chat inputs can offer session tools to their agent.
WEBUI_SESSION_TOOLS_METADATA_KEY = "_webui_session_tools"


def webui_session_ops_allowed(request: RequestContext) -> bool:
    return (
        request.channel == "websocket"
        and request.metadata.get(WEBUI_SESSION_TOOLS_METADATA_KEY) is True
        and request.persist_session
        and bool(request.session_generation)
        and request.session_key == webui_session_key(request.chat_id)
    )
