from nanobot.bus.events import INBOUND_META_TURN_ID

WEBUI_TURN_METADATA_KEY = INBOUND_META_TURN_ID
WEBUI_SYSTEM_COMMAND_TURN_PREFIX = "webui-system:"
WEBUI_PRESET_DRAFT_KEY = "_webui_preset_draft"
# Set by authenticated WebUI ingress, never copied from an envelope's metadata.
WEBUI_RESTART_CONTROL_METADATA_KEY = "_webui_restart_control"
WEBSOCKET_TURN_OWNER_METADATA_KEY = "_websocket_turn_owner"
WEBUI_MESSAGE_SOURCE_METADATA_KEY = "_webui_message_source"
# Only authenticated, saved WebUI chat inputs can offer session tools to their agent.
WEBUI_SESSION_TOOLS_METADATA_KEY = "_webui_session_tools"
