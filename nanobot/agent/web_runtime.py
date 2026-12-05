"""Adopt saved web settings without replacing other tools or switching the gateway proxy."""
from pathlib import Path

from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.web import WebFetchTool, WebSearchTool
from nanobot.config.loader import resolve_config_env_vars
from nanobot.config.schema import Config


def apply_web_fields(
    saved: Config, paths: frozenset[str], *, active: Config, registry: ToolRegistry, config_path: Path,
) -> frozenset[str]:
    web = frozenset(path for path in paths if path.startswith("tools.web."))
    if not web:
        return web
    updated = resolve_config_env_vars(saved.tools.web.model_copy(deep=True), config_path=config_path)
    if "tools.web.use_proxy" in web and updated.use_proxy:
        try:
            same_proxy = active.network.resolve_proxy(True) == saved.network.resolve_proxy(True)
        except ValueError:
            same_proxy = False
        if not same_proxy:
            updated.use_proxy = active.tools.web.use_proxy
            web -= {"tools.web.use_proxy"}
            if not web:
                return web
    ctx = ToolContext(config=active.tools.model_copy(update={"web": updated}), network=active.network,
                      workspace=str(active.workspace_path))
    shared = web & {"tools.web.enable", "tools.web.use_proxy", "tools.web.user_agent"}
    for name, tool, section in (("web_search", WebSearchTool, "search"), ("web_fetch", WebFetchTool, "fetch")):
        if shared or any(path.startswith(f"tools.web.{section}.") for path in web):
            if tool.enabled(ctx):
                registry.register(tool.create(ctx))
            else:
                registry.unregister(name)
    active.tools.web = updated
    return web
