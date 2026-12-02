"""Reconfigure the gateway's web tools without reloading unrelated tool state."""
from pathlib import Path

from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.web import WebFetchTool, WebSearchTool
from nanobot.agent.tools.web_config import WebToolsConfig
from nanobot.config.loader import resolve_config_env_vars
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import ToolsConfig

_SHARED = frozenset({"tools.web.enable", "tools.web.use_proxy", "tools.web.user_agent"})
_SEARCH = frozenset({
    "tools.web.search.provider", "tools.web.search.api_key", "tools.web.search.base_url",
    "tools.web.search.max_results", "tools.web.search.timeout",
})
_FETCH = frozenset({"tools.web.fetch.use_jina_reader"})


def apply_web_fields(
    saved: WebToolsConfig, paths: frozenset[str], *, active: ToolsConfig, registry: ToolRegistry,
    network: NetworkConfig, saved_network: NetworkConfig, workspace: Path, config_path: Path,
) -> frozenset[str]:
    selected = paths & (_SHARED | _SEARCH | _FETCH)
    if "tools.web.use_proxy" in selected and saved.use_proxy:
        try:
            same_proxy = network.resolve_proxy(True) == saved_network.resolve_proxy(True)
        except ValueError:
            same_proxy = False
        if not same_proxy:
            selected -= {"tools.web.use_proxy"}
    if not selected:
        return selected

    # Copy first: callers already executing a tool retain its config. In particular
    # a web proxy toggle uses the *active* network, not a pending network.proxy.
    updated = active.web.model_copy(deep=True)
    for group, source, target in (
        (_SHARED, saved, updated), (_SEARCH, saved.search, updated.search), (_FETCH, saved.fetch, updated.fetch),
    ):
        for path in selected & group:
            leaf = path.rsplit(".", 1)[1]
            setattr(target, leaf, getattr(source, leaf))
    updated = resolve_config_env_vars(updated, config_path=config_path)
    ctx = ToolContext(config=active.model_copy(update={"web": updated}), network=network,
                      workspace=str(workspace), config_path=config_path)
    for name, cls, affected in (
        ("web_search", WebSearchTool, _SHARED | _SEARCH), ("web_fetch", WebFetchTool, _SHARED | _FETCH),
    ):
        if selected & affected:
            if cls.enabled(ctx):
                registry.register(cls.create(ctx))
            else:
                registry.unregister(name)
    active.web = updated
    return selected
