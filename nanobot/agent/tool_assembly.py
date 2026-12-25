from __future__ import annotations

from collections.abc import Callable
from functools import partial
from typing import TYPE_CHECKING

from loguru import logger

from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.loader import ToolLoader
from nanobot.agent.tools.runtime_control import AgentRuntimeControl
from nanobot.agent.tools.session_messages import session_message_runtime_context
from nanobot.session import turn_continuation

if TYPE_CHECKING:
    from nanobot.agent.loop import AgentLoop
    from nanobot.config.network import NetworkConfig
    from nanobot.config.schema import ProviderConfig, ToolsConfig
    from nanobot.providers.factory import ProviderSnapshot


def register_default_tools(
    loop: AgentLoop,
    *,
    tools_config: ToolsConfig,
    network_config: NetworkConfig,
    openrouter_provider_config: ProviderConfig | None = None,
    provider_snapshot_loader: Callable[..., ProviderSnapshot] | None = None,
) -> list[str]:
    loop.register_runtime_context_provider(session_message_runtime_context)
    runtime_control = AgentRuntimeControl(
        loop,
        runtime_resolver=loop.runtime_resolver,
        tools_config=tools_config,
    )
    loop.register_runtime_context_provider(runtime_control.workspace_context)
    loop.register_runtime_context_provider(
        partial(turn_continuation.iteration_limit_context, loop.sessions.state),
    )
    ctx = ToolContext(
        config=tools_config,
        network=network_config,
        workspace=str(loop.workspace),
        bus=loop.bus,
        cron_service=loop.cron_service,
        local_trigger_store=loop.local_trigger_store,
        exec_session_manager=loop.exec_session_manager,
        sessions=loop.sessions,
        provider_snapshot_loader=provider_snapshot_loader,
        openrouter_provider_config=openrouter_provider_config if tools_config.exec.jev_guard.enabled else None,
        timezone=loop.context.timezone or "UTC",
        workspace_sandbox=loop.workspace_scopes.sandbox_status,
        runtime_control=runtime_control,
        subagent_service=loop.subagents,
    )
    registered = ToolLoader().load(ctx, loop.tools)
    logger.info("Registered {} tools: {}", len(registered), registered)
    return registered
