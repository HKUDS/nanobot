"""Manage local triggers bound to the requesting conversation."""

from typing import Any

from nanobot.agent.tools.base import Tool, tool_parameters
from nanobot.agent.tools.context import ToolContext, current_request_context
from nanobot.agent.tools.schema import StringSchema, tool_parameters_schema
from nanobot.triggers.local_store import LocalTriggerStore


@tool_parameters(tool_parameters_schema(
    action=StringSchema("Action to perform", enum=["create", "list", "enable", "disable", "remove"]),
    name=StringSchema("Trigger name; required for create."),
    trigger_id=StringSchema("ID from create or list; required for enable, disable, and remove."),
    required=["action"],
))
class LocalTriggerTool(Tool):
    @property
    def name(self) -> str:
        return "local_trigger"

    @property
    def description(self) -> str:
        return (
            "Manage external-event triggers for this conversation. The session is supplied automatically. "
            "Create returns a command to run in the gateway workspace; it does not start a watcher, "
            "schedule a task, or expose a webhook."
        )

    def __init__(self, store: LocalTriggerStore):
        self._store = store

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return ctx.local_trigger_store is not None

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        if ctx.local_trigger_store is None:
            raise RuntimeError("LocalTriggerTool requires a local trigger store")
        return cls(ctx.local_trigger_store)

    async def execute(  # pyright: ignore[reportIncompatibleMethodOverride]
        self, action: str, name: str = "", trigger_id: str = "", **kwargs: Any,
    ) -> str:
        ctx = current_request_context()
        if not (ctx and ctx.persist_session and ctx.session_key and ctx.channel and ctx.chat_id):
            return self.error("Error: local triggers require a persistent chat session")
        store = self._store
        if action == "create":
            if not name.strip():
                return self.error("Error: create requires a trigger name")
            trigger = store.create(
                name=name, channel=ctx.channel, chat_id=ctx.chat_id,
                session_key=ctx.session_key, origin_metadata=ctx.metadata,
            )
            return f"Created {trigger.name} ({trigger.id}). Run on the gateway host:\n{store.command_for(trigger.id)}"
        if action == "list":
            return "\n".join(
                f"{t.name} ({t.id}, {'enabled' if t.enabled else 'disabled'}): {store.command_for(t.id)}"
                for t in store.list_for_session(ctx.session_key)
            ) or "No local triggers in this conversation."
        if action not in {"enable", "disable", "remove"}:
            return self.error(f"Error: unknown action: {action}")
        if not trigger_id.strip():
            return self.error(f"Error: {action} requires trigger_id")
        trigger = store.get(trigger_id.strip())
        if trigger is not None and trigger.session_key == ctx.session_key:
            if action == "remove":
                if store.delete(trigger.id):
                    return f"Removed {trigger.name} ({trigger.id})."
            elif store.enable(trigger.id, enabled=action == "enable") is not None:
                return f"{'Enabled' if action == 'enable' else 'Disabled'} {trigger.name} ({trigger.id})."
        return self.error(f"Error: local trigger not found in this conversation: {trigger_id}")
