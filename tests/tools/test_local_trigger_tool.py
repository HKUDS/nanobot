from pathlib import Path

from nanobot.agent.tools.context import RequestContext, ToolContext, request_context
from nanobot.agent.tools.local_trigger import LocalTriggerTool
from nanobot.config.schema import ToolsConfig
from nanobot.triggers.local_store import LocalTriggerStore


async def test_local_trigger_lifecycle_is_session_scoped(tmp_path: Path) -> None:
    store = LocalTriggerStore(tmp_path)
    ctx = ToolContext(config=ToolsConfig(), workspace=str(tmp_path))
    assert not LocalTriggerTool.enabled(ctx)
    ctx.local_trigger_store = store
    tool = LocalTriggerTool.create(ctx)
    route = RequestContext(channel="websocket", chat_id="chat", session_key="websocket:topic", metadata={"webui": True})
    other = store.create(name="other topic", channel="websocket", chat_id="chat", session_key="websocket:other")

    assert (await tool.execute(action="create", name="no session")).is_error
    with request_context(route):
        assert (await tool.execute(action="create", name=" ")).is_error
        created = await tool.execute(action="create", name="Build watcher")
        trigger, = store.list_for_session("websocket:topic")
        assert (trigger.name, trigger.channel, trigger.chat_id, trigger.origin_metadata) == (
            "Build watcher", "websocket", "chat", {"webui": True},
        )
        assert store.command_for(trigger.id) in created
        for action, enabled in (("disable", False), ("enable", True)):
            await tool.execute(action=action, trigger_id=trigger.id)
            assert store.get(trigger.id).enabled is enabled
            listed = await tool.execute(action="list")
            assert store.command_for(trigger.id) in listed and other.id not in listed
        for action in ("enable", "disable", "remove"):
            assert (await tool.execute(action=action, trigger_id=other.id)).is_error
        await tool.execute(action="remove", trigger_id=trigger.id)
        assert store.get(trigger.id) is None and store.get(other.id).enabled
