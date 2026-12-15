from nanobot.bus.events import (
    INBOUND_META_MESSAGE_SOURCE,
    INBOUND_META_RESTART_CONTROL,
    INBOUND_META_TURN_ID,
)
from nanobot.session.types import PRESET_DRAFT_METADATA_KEY

WEBUI_TURN_METADATA_KEY = INBOUND_META_TURN_ID
WEBUI_SYSTEM_COMMAND_TURN_PREFIX = "webui-system:"
WEBUI_PRESET_DRAFT_KEY = PRESET_DRAFT_METADATA_KEY
# Set by authenticated WebUI ingress, never copied from an envelope's metadata.
WEBUI_RESTART_CONTROL_METADATA_KEY = INBOUND_META_RESTART_CONTROL
WEBSOCKET_TURN_OWNER_METADATA_KEY = "_websocket_turn_owner"
WEBUI_MESSAGE_SOURCE_METADATA_KEY = INBOUND_META_MESSAGE_SOURCE
# Authenticated WebUI ingress binds tools to [delivery chat ID, persisted session key].
WEBUI_SESSION_TOOLS_METADATA_KEY = "_webui_session_tools"
