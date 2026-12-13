from __future__ import annotations

import asyncio
from functools import partial
from unittest.mock import AsyncMock

import pytest

from nanobot.agent.context import TranscriptInput
from nanobot.agent.runner import AgentRunResult
from nanobot.agent.tools.web import WebSearchTool
from nanobot.agent.web_runtime import apply_web_fields
from nanobot.config.schema import Config
from nanobot.webui.settings_apply import SettingsApplyState


@pytest.mark.asyncio
async def test_gateway_settings_reach_main_and_child_runs_without_retroactive_limits(loop_factory):
    agent = loop_factory()
    saved = Config()
    settings = SettingsApplyState(saved, agent.settings_store.apply_config)
    apply = partial(settings.file_changed, lambda: saved, AsyncMock())
    runtime = agent.llm_runtime()
    result = AgentRunResult(messages=[], final_content="completed work")
    started, release = asyncio.Event(), asyncio.Event()
    child_specs = []
    main_specs = []

    async def runner_run(spec):
        if spec.session_key and spec.session_key.startswith("subagent:"):
            child_specs.append(spec)
            started.set()
            await release.wait()
            return result
        main_specs.append(spec)
        return result

    # A runtime-only override and an unrelated persisted save have separate lifetimes.
    # Another gateway in this process must keep its own defaults.
    other = loop_factory()
    original_limit = other.settings_store.current.max_tool_iterations
    agent.settings_store.update(max_tool_iterations=17)
    saved.agents.defaults.tool_hint_max_length = 12
    await apply()
    agent.runner.run = AsyncMock(side_effect=runner_run)
    child = asyncio.create_task(agent.subagents.run_inline("first", runtime=runtime))
    try:
        await asyncio.wait_for(started.wait(), timeout=10)
        saved.agents.defaults.max_tool_iterations = 3
        saved.agents.defaults.max_tool_result_chars = 8
        saved.agents.defaults.provider_retry_mode = "persistent"
        saved.gateway.port += 1
        await apply()
        assert settings.reasons() == ["gateway.port"]
        release.set()
        await child
        await agent.subagents.run_inline("second", runtime=runtime)
        await agent._run_agent_loop(TranscriptInput(history=[], current_message=None), runtime=runtime)
        old, new = child_specs
        assert old.max_iterations == 17
        assert other.settings_store.current.max_tool_iterations == original_limit
        assert old.provider_retry_mode == "standard"
        for spec in (new, main_specs[-1]):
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
    active = Config(tools=agent.tools_config, network=agent.network_config)
    active.network.proxy = "http://active.invalid:2345"
    settings = SettingsApplyState(active, partial(apply_web_fields, active=active, registry=agent.tools, config_path=path))
    saved = active.model_copy(deep=True)
    apply = partial(settings.file_changed, lambda: saved, AsyncMock())
    saved.tools.web.search.max_results = 2
    saved.network.proxy = "http://pending.invalid:1234"
    saved.tools.web.use_proxy = True
    old_search = agent.tools.get("web_search")
    old_fetch = agent.tools.get("web_fetch")
    file_tool = agent.tools.get("read_file")
    observed = []

    async def search(self, query, n):
        observed.append((query, n, self.proxy))
        return "results"

    monkeypatch.setattr(WebSearchTool, "_search_duckduckgo", search)
    await apply()
    assert settings.reasons() == ["network.proxy", "tools.web.use_proxy"]
    assert agent.tools.get("web_fetch") is old_fetch
    await old_search.execute(query="old")
    await agent.tools.execute("web_search", {"query": "current"})
    saved.network.proxy = active.network.proxy
    await apply()
    assert settings.reasons() == []
    child_tools = agent._subagent_tools()
    await child_tools.execute("web_search", {"query": "child"})
    assert observed == [("old", 5, None), ("current", 2, None), ("child", 2, "http://active.invalid:2345")]
    assert agent.tools.get("web_fetch").proxy == "http://active.invalid:2345"
    saved.tools.web.enable = False
    await apply()
    assert not agent.tools.has("web_search") and not agent._subagent_tools().has("web_fetch")
    assert agent.tools.get("read_file") is file_tool
    await agent.aclose()
