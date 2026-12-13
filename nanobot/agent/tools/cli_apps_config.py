from pydantic import Field

from nanobot.config_base import Base


class CliAppsToolConfig(Base):
    """CLI Apps tool configuration."""

    enable: bool = True
    run_timeout: int = Field(default=60, ge=1, le=600)

    # Preserve existing config values on save while the CLI catalogs are paused.
    install_timeout: int = Field(default=300, ge=1, le=3600)
    catalog_ttl_seconds: int = Field(default=3600, ge=60, le=86_400)
