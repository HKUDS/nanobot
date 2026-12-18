from nanobot.channels._manifest import field
from nanobot.channels.contracts import ChannelSetupSpec
from nanobot.channels.plugin import ChannelPlugin

PLUGIN = ChannelPlugin(
    name="a2a",
    display_name="Agent-to-Agent (A2A)",
    runtime=f"{__package__}.runtime:A2AChannel",
    dependencies=("a2a-sdk[http-server]==0.3.24", "uvicorn>=0.30,<1"),
    setup=ChannelSetupSpec(fields={
        "port": field("int", default=8000),
        "agentName": field(default="nanobot"),
        "agentUrl": field(default="http://localhost:8000/"),
        "agentDescription": field(default="Nanobot AI Agent"),
        "skills": field("json", default=[]),
        "allowFrom": field("list"),
        "taskRetentionDays": field("int", default=14),
    }),
)
