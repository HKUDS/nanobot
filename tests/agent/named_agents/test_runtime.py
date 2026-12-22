import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agent.session_helpers import make_agent_loop
from nanobot.agent.tools.context import current_request_context
from nanobot.bus.events import InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.config.schema import ModelPresetConfig, ToolsConfig
from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
from nanobot.security.workspace_access import current_workspace_scope
from nanobot.session.model_selection import SessionModelPreset


def _loop(tmp_path: Path, *, restricted=False):
    provider = MagicMock(provider_name="test", generation=GenerationSettings(max_tokens=256), aclose=AsyncMock())
    provider.get_default_model.return_value = "ordinary"
    provider.estimate_prompt_tokens.return_value = 100, "test"
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="ok"))
    return make_agent_loop(
        bus=MessageBus(), provider=provider, workspace=tmp_path,
        tools_config=ToolsConfig(restrict_to_workspace=restricted),
        model_presets={name: ModelPresetConfig(model=name) for name in ("fast", "deep")},
    )


def _web(chat: str, text: str = "hello", **metadata) -> InboundMessage:
    return InboundMessage("websocket", "user", chat, text, metadata={"webui": True, **metadata})


async def test_named_turn_isolated_from_concurrent_default_and_reloads_on_resume(tmp_path):
    loop = _loop(tmp_path)
    loop.context.memory.write_memory("default secrets")
    loop.context.memory.soul_file.write_text("default personality")
    loop.context.memory.user_file.write_text("shared preferences")
    loop.context.skills.disabled_skills.add("global-off")
    for skill in ("local-off", "global-off", "visible"):
        path = tmp_path / "skills" / skill / "SKILL.md"
        path.parent.mkdir(parents=True)
        path.write_text(f"---\nname: {skill}\ndescription: {skill}\n---\n{skill} procedure")
    project = tmp_path / "project"
    project.mkdir()
    (project / "AGENTS.md").write_text("project guidance")
    registry = loop.named_agents.registry
    profile = registry.save({
        "name": "Editor", "instructions": "proofread carefully", "workspace": str(project),
        "model_preset": "fast", "disabled_tools": ["write_file"], "disabled_skills": ["local-off"],
    })
    memory = registry.home(profile.id) / "memory" / "MEMORY.md"
    memory.parent.mkdir(parents=True)
    memory.write_text("agent secrets")
    key = "websocket:editor"
    await loop.sessions.state.open_with_metadata(key, {"agent_id": profile.id})
    calls = {}

    async def capture(**kwargs):
        await asyncio.sleep(0)
        request = current_request_context()
        assert request.workspace_scope == current_workspace_scope()
        calls[request.session_key] = (request, kwargs)
        return LLMResponse(content="done")

    loop.runtime_resolver.runtime.provider.chat_stream_with_retry.side_effect = capture
    try:
        question = "$global-off $local-off $visible"
        await asyncio.gather(
            loop._process_message(_web("editor", question, agent_id="default")),
            loop._process_message(_web("plain", question, agent_id=profile.id, delegated_from=key)),
        )
        named, turn = calls[key]
        ordinary, default = calls["websocket:plain"]
        assert named.workspace == project and ordinary.workspace == tmp_path
        assert named.metadata["agent_id"] == profile.id
        assert "agent_id" not in ordinary.metadata and "delegated_from" not in ordinary.metadata
        assert turn["model"] == "fast" and default["model"] == "ordinary"
        assert "write_file" not in {tool["function"]["name"] for tool in turn["tools"]}
        assert "write_file" in {tool["function"]["name"] for tool in default["tools"]}
        for marker in ("agent secrets", "Editor", "proofread carefully", "project guidance"):
            assert marker in turn["messages"][0]["content"] and marker not in str(default["messages"])
        for marker in ("default secrets", "default personality", "shared preferences", "local-off procedure"):
            assert marker not in str(turn["messages"]) and marker in str(default["messages"])
        assert "visible procedure" in str(turn["messages"])
        assert "global-off procedure" not in str(turn["messages"])
        registry.save({"id": profile.id, "share_user": True, "workspace": str(tmp_path)})
        await loop.set_session_model_preset(key, "deep")
        await loop._process_message(_web("editor", "again"))
        resumed, turn = calls[key]
        assert resumed.workspace == project and turn["model"] == "deep"
        assert "shared preferences" in str(turn["messages"]) and "default secrets" not in str(turn["messages"])
        assert loop.context.skills.disabled_skills == {"global-off"}
        assert loop.runtime_resolver.runtime.model == "ordinary"
    finally:
        await loop.aclose()


async def test_profile_denies_disabled_tools_and_default_memory_even_on_tool_call(tmp_path):
    loop = _loop(tmp_path)
    registry = loop.named_agents.registry
    profile = registry.save({"name": "Editor", "disabled_tools": ["write_file"]})
    await loop.sessions.state.open_with_metadata("websocket:editor", {"agent_id": profile.id})
    loop.context.memory.user_file.write_text("private profile")
    loop.context.memory.write_memory("private memory")
    other = registry.save({"name": "Other"})
    other_memory = registry.home(other.id) / "memory" / "MEMORY.md"
    other_memory.parent.mkdir(parents=True)
    other_memory.write_text("other private memory")
    chat = loop.runtime_resolver.runtime.provider.chat_stream_with_retry
    chat.side_effect = [LLMResponse(content="", tool_calls=[
        ToolCallRequest(id="write", name="write_file", arguments={"path": "oops", "content": "oops"}),
        ToolCallRequest(id="read", name="read_file", arguments={"path": "USER.md"}),
        ToolCallRequest(id="wiki", name="read_file", arguments={"path": "memory/MEMORY.md"}),
        ToolCallRequest(id="peer", name="read_file", arguments={"path": str(other_memory)}),
    ]), LLMResponse(content="done")]
    try:
        await loop._process_message(_web("editor"))
        results = {m["tool_call_id"]: m["content"] for m in chat.await_args.kwargs["messages"] if m["role"] == "tool"}
        assert "not found" in results["write"] and not (tmp_path / "oops").exists()
        assert all("not available in this session" in results[key] for key in ("read", "wiki", "peer"))
    finally:
        await loop.aclose()


async def test_configured_default_only_binds_fresh_persistent_web_conversations(tmp_path):
    loop = _loop(tmp_path)
    project = tmp_path / "docs"
    project.mkdir()
    registry = loop.named_agents.registry
    profile = registry.save({"name": "Writer", "workspace": str(project), "model_preset": "fast"})
    state = loop.sessions.state
    try:
        await loop._process_message(_web("old"))
        registry.set_default(profile.id)
        scope = {"project_path": str(tmp_path), "access_mode": "restricted"}
        await state.open_with_metadata("websocket:new", {"webui": True, "workspace_scope": scope})
        await loop._process_message(_web("new", workspace_scope=scope))
        new = await state.get_header("websocket:new")
        assert new.metadata["agent_id"] == profile.id
        assert new.metadata["workspace_scope"] == {**scope, "project_path": str(project)}
        assert SessionModelPreset.from_metadata(new.metadata).base_preset is None
        await state.register_transient("websocket:temporary", disabled_tools=set())
        await state.open_with_metadata("websocket:child", {"parent_session_key": "websocket:new"})
        await state.open_with_metadata("websocket:delegated", {"delegated_from": "websocket:new"})
        for message in (_web("old"), _web("temporary"), _web("child"), _web("delegated"),
                        InboundMessage("telegram", "user", "im", "hello", metadata={"agent_id": profile.id})):
            await loop._process_message(message)
            assert "agent_id" not in (await state.get_header(message.session_key)).metadata
        registry.set_default("default")
        await loop._process_message(_web("new", workspace_scope={"project_path": str(tmp_path), "access_mode": "full"}))
        assert (await state.get_header(new.key)).metadata["workspace_scope"] == new.metadata["workspace_scope"]
        assert loop.runtime_resolver.runtime.provider.chat_stream_with_retry.await_args.kwargs["model"] == "fast"
    finally:
        await loop.aclose()


async def test_agent_rejects_invalid_saved_identity_preset_or_project_before_inference(tmp_path):
    loop = _loop(tmp_path, restricted=True)
    registry = loop.named_agents.registry
    profile = registry.save({"name": "Editor", "model_preset": "removed"})
    key = "websocket:unavailable"
    state = loop.sessions.state
    await state.open_with_metadata(key, {"agent_id": profile.id})
    try:
        with pytest.raises(KeyError, match="removed"):
            await loop._process_message(_web("unavailable"))
        registry.save({"id": profile.id, "model_preset": None})
        await state.update_metadata(key, {"workspace_scope": {"project_path": str(tmp_path / "missing")}})
        with pytest.raises(ValueError, match="directory"):
            await loop._process_message(_web("unavailable"))
        registry.save({"id": profile.id, "archived": True})
        with pytest.raises(ValueError, match="archived"):
            await loop._process_message(_web("unavailable"))
        await state.update_metadata(key, {"agent_id": profile.name})
        with pytest.raises(ValueError):
            await loop._process_message(_web("unavailable"))
        loop.runtime_resolver.runtime.provider.chat_stream_with_retry.assert_not_called()
        assert not (await state.get_replay(key)).messages
    finally:
        await loop.aclose()


async def test_named_compaction_uses_its_own_prompt_tools_and_journal(tmp_path):
    loop = _loop(tmp_path)
    loop.context.memory.write_memory("private default notes")
    profile = loop.named_agents.registry.save({"name": "Reviewer", "instructions": "review docs", "disabled_tools": ["exec"]})
    key = "websocket:review"
    await loop.sessions.state.open_with_metadata(key, {"agent_id": profile.id})
    try:
        await loop._process_message(_web("review"))
        session = await loop.sessions.state.get_replay(key)
        runtime = await loop.runtime_for_session(session)
        chat = runtime.provider.chat_stream_with_retry
        chat.return_value = LLMResponse(content="agent summary")
        await loop.consolidator.compact_idle_session(key, runtime=runtime)
        assert chat.await_count == 2
        archive = chat.await_args.kwargs
        assert "review docs" in str(archive["messages"]) and "private default notes" not in str(archive["messages"])
        assert "exec" not in {tool["function"]["name"] for tool in archive["tools"]}
        assert not loop.context.memory.history_file.exists()
        journal = loop.named_agents.registry.home(profile.id) / "memory" / "history.jsonl"
        assert "agent summary" in journal.read_text()
    finally:
        await loop.aclose()
