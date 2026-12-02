from __future__ import annotations

import asyncio
from functools import partial
from unittest.mock import AsyncMock

import pytest

from nanobot.agent.context import TranscriptInput
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.runtime_control import AgentRuntimeControl
from nanobot.agent.tools.web import WebSearchTool
from nanobot.channels.manager import ChannelManager
from nanobot.config.loader import save_config
from nanobot.config.schema import Config


@pytest.mark.asyncio
async def test_gateway_settings_reach_main_and_child_runs_without_retroactive_limits(loop_factory, tmp_path):
    agent = loop_factory()
    path = tmp_path / "custom.json"
    config = Config.model_validate({"channels": {"websocket": {"enabled": True}}})
    config.agents.defaults.workspace = str(tmp_path)
    save_config(config, path)
    manager = ChannelManager(
        config, agent.bus, config_path=path, session_manager=agent.sessions, settings_store=agent.settings_store,
        webui_apply_runtime_fields=partial(agent.apply_runtime_fields, config_path=path),
    )
    settings = manager.channels["websocket"].gateway.settings
    saved = settings.config.load()
    saved.agents.defaults.max_tool_iterations = 3
    saved.agents.defaults.max_tool_result_chars = 8
    saved.agents.defaults.provider_retry_mode = "persistent"
    paths = frozenset({"agents.defaults.max_tool_iterations", "agents.defaults.max_tool_result_chars",
                       "agents.defaults.provider_retry_mode"})
    runtime = agent.llm_runtime()
    result = AgentRunResult(messages=[], final_content="completed work")
    started, release = asyncio.Event(), asyncio.Event()
    child_specs = []

    async def child_run(spec):
        child_specs.append(spec)
        started.set()
        await release.wait()
        return result

    # A runtime-only override and an unrelated persisted save have separate lifetimes.
    # Another gateway in this process must keep its own defaults.
    other = loop_factory()
    original_limit = other.settings_store.current.max_tool_iterations
    AgentRuntimeControl(agent).set_max_iterations(17)
    saved.agents.defaults.tool_hint_max_length = 12
    hint = frozenset({"agents.defaults.tool_hint_max_length"})
    assert settings.apply_runtime_fields(saved, hint) == hint
    agent.subagents.runner.run = AsyncMock(side_effect=child_run)
    agent.runner.run = AsyncMock(return_value=result)
    child = asyncio.create_task(agent.subagents.run_inline("first", runtime=runtime))
    try:
        await asyncio.wait_for(started.wait(), timeout=10)
        assert settings.apply_runtime_fields(saved, paths | {"gateway.port"}) == paths
        release.set()
        await child
        await agent.subagents.run_inline("second", runtime=runtime)
        await agent._run_agent_loop(TranscriptInput(history=[], current_message=None), runtime=runtime)
        old, new = child_specs
        assert old.max_iterations == 17
        assert other.settings_store.current.max_tool_iterations == original_limit
        assert old.provider_retry_mode == "standard"
        for spec in (new, agent.runner.run.call_args.args[0]):
            assert (spec.max_iterations, spec.max_tool_result_chars, spec.provider_retry_mode) == (3, 8, "persistent")
        statuses = agent.subagents.statuses_for_session("cli:direct").values()
        assert {status.result for status in statuses} == {"completed work", "complete"}
    finally:
        release.set()
        await agent.aclose()
        await other.aclose()


@pytest.mark.asyncio
async def test_web_changes_replace_selected_tools_and_keep_pending_proxy_out_of_children(loop_factory, tmp_path, monkeypatch):
    agent = loop_factory()
    path = tmp_path / "custom.json"
    apply = partial(agent.apply_runtime_fields, config_path=path)
    saved = Config()
    saved.tools.web.search.max_results = 2
    saved.network.proxy = "http://pending.invalid:1234"
    saved.tools.web.use_proxy = True
    save_config(saved, path)
    agent.network_config.proxy = "http://active.invalid:2345"
    old_search = agent.tools.get("web_search")
    old_fetch = agent.tools.get("web_fetch")
    file_tool = agent.tools.get("read_file")
    observed = []

    async def search(self, query, n):
        observed.append((query, n, self.proxy))
        return "results"

    monkeypatch.setattr(WebSearchTool, "_search_duckduckgo", search)
    paths = frozenset({"tools.web.search.max_results"})
    assert apply(saved, paths | {"tools.web.use_proxy", "network.proxy"}) == paths
    assert agent.tools.get("web_fetch") is old_fetch
    await old_search.execute(query="old")
    await agent.tools.execute("web_search", {"query": "current"})
    paths = frozenset({"tools.web.use_proxy"})
    saved.network.proxy = agent.network_config.proxy
    assert apply(saved, paths) == paths
    child_tools = agent.subagents._build_tools()
    await child_tools.execute("web_search", {"query": "child"})
    assert observed == [("old", 5, None), ("current", 2, None), ("child", 2, "http://active.invalid:2345")]
    assert agent.tools.get("web_fetch").proxy == "http://active.invalid:2345"
    saved.tools.web.enable = False
    apply(saved, frozenset({"tools.web.enable"}))
    assert not agent.tools.has("web_search") and not agent.subagents._build_tools().has("web_fetch")
    assert agent.tools.get("read_file") is file_tool
    await agent.aclose()
