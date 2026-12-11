from nanobot.config_base import Base


class LearnAboutRuntimeToolConfig(Base):
    """Enable read-only runtime inspection."""

    enable: bool = True
