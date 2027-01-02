from nanobot.channels._manifest import DIRECT_GROUP_POLICIES, field, required
from nanobot.channels.contracts import ChannelSetupSpec
from nanobot.channels.plugin import ChannelPlugin
from nanobot.channels.reply_formats import PLAIN_TEXT

SETUP_SPEC = ChannelSetupSpec(
    fields={
        "wsUrl": field(default="ws://127.0.0.1:5225"),
        "allowInsecureRemoteWs": field("bool", default=False),
        "linkType": field("enum", choices={"one-time", "address"}, default="one-time"),
        "allowFrom": field("list"),
        "groupPolicy": field("enum", choices=DIRECT_GROUP_POLICIES, default="mention"),
        "streaming": field("bool", default=True),
        "replyToMessage": field("bool", default=False),
        "reactEmoji": field(default="👍"),
    },
    required=(required("wsUrl"),),
    official_url="https://github.com/simplex-chat/simplex-chat/blob/stable/docs/CLI.md",
)

PLUGIN = ChannelPlugin(
    name="simplex",
    reply_format=PLAIN_TEXT,
    display_name="SimpleX Chat",
    runtime=f"{__package__}.runtime:SimplexChannel",
    setup=SETUP_SPEC,
    dependencies=("qrcode[pil]>=8.0",),
    webui="webui/index.ts",
)
