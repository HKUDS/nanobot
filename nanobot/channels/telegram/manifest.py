from nanobot.channels._manifest import DIRECT_GROUP_POLICIES, field, required
from nanobot.channels.contracts import ChannelSetupSpec
from nanobot.channels.plugin import ChannelPlugin
from nanobot.channels.reply_formats import MESSAGING
from nanobot.channels.telegram.validation import validate
from nanobot.command_copy import catalog

BOT_LANGUAGES = tuple(catalog()["native.startDescription"])

SETUP_SPEC = ChannelSetupSpec(
    fields={
        "token": field("secret"),
        "useProxy": field("bool", default=False),
        "allowFrom": field("list"),
        "language": field("enum", choices=BOT_LANGUAGES, default="", inheritable=True),
        "groupPolicy": field("enum", choices=DIRECT_GROUP_POLICIES, default="mention"),
        "mode": field("enum", choices={"polling", "webhook"}, default="polling"),
        "replyToMessage": field("bool", default=False),
        "reactEmoji": field(default="👀"),
        "connectionPoolSize": field("int", default=32),
        "poolTimeout": field("float", default=5.0),
        "streaming": field("bool", default=True),
        "inlineKeyboards": field("bool", default=False),
        "richMessages": field("bool", default=False),
        "coalesceToolHints": field("bool", default=True),
        "autoTopicTitle": field("bool", default=False),
        "autoTopicTitleMaxChars": field("int", default=48),
        "streamEditInterval": field("float", default=0.6),
        "webhookUrl": field(),
        "webhookListenHost": field(default="127.0.0.1"),
        "webhookListenPort": field("int", default=8081),
        "webhookPath": field(default="/telegram"),
        "webhookSecretToken": field("secret"),
        "webhookMaxConnections": field("int", default=4),
        # Optional: target a self-hosted Bot API server / enterprise gateway
        # instead of the official https://api.telegram.org. (extraHeaders is a
        # dict and is configured via config.json, not the webui form.)
        "apiBase": field("string"),
        "extraHeaders": field("json", writable=False, snapshot=False),
    },
    required=(required("token"),),
    official_url="https://t.me/BotFather",
    validator=validate,
    verifies_connection=True,
)

PLUGIN = ChannelPlugin(
    name="telegram",
    reply_format=MESSAGING,
    display_name="Telegram",
    runtime=f"{__package__}.runtime:TelegramChannel",
    setup=SETUP_SPEC,
    dependencies=(
        "python-telegram-bot[socks,webhooks]>=22.6,<23.0",
        "socksio>=1.0.0,<2.0.0",
        "python-socks[asyncio]>=2.8.0,<3.0.0; sys_platform != 'win32'",
    ),
    webui="webui/index.ts",
)
