from nanobot.agent.context import ContextBuilder
from nanobot.agent.plugins import AgentPlugins
from nanobot.channels.registry import make_reply_format_resolver
from nanobot.config.loader import get_config_path
from nanobot.config.paths import get_media_root
from nanobot.config.schema import Config


def build_context_builder(config: Config, **local_formats: str) -> ContextBuilder:
    defaults = config.agents.defaults
    return ContextBuilder(
        config.workspace_path, timezone=defaults.timezone, disabled_skills=defaults.disabled_skills,
        reply_format_for=make_reply_format_resolver(**local_formats),
        media_root=get_media_root(config.runtime_data_dir),
        plugins=AgentPlugins(
            home=config.runtime_data_dir or get_config_path().expanduser().resolve().parent,
            workspace=config.workspace_path,
        ),
    )
