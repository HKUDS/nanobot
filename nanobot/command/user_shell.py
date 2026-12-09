"""Trusted user Shell commands, outside model-turn execution policy."""

from nanobot.agent.tools.context import RequestContext, bind_request_context, reset_request_context
from nanobot.agent.tools.shell import ExecTool
from nanobot.command.results import CommandReply, command_reply, line
from nanobot.command.router import CommandContext
from nanobot.security.workspace_access import bind_workspace_scope, reset_workspace_scope


async def cmd_user_shell(ctx: CommandContext) -> CommandReply:
    """Run a trusted local command to completion under its admitted policy."""
    metadata = dict(ctx.msg.metadata or {})
    capabilities = ctx.effective_capabilities
    command = ctx.args.strip()
    if not capabilities.supports_user_shell:
        content = line("shell.trusted")
    elif not command:
        content = line("shell.usage")
    elif not isinstance(tool := ctx.loop.tools.get("exec"), ExecTool):
        content = line("shell.disabled")
    else:
        session = ctx.session or await ctx.loop.sessions.state.get_header(ctx.key)
        scope = ctx.loop.workspace_scopes.for_turn(
            channel=ctx.msg.channel,
            message_metadata=metadata,
            session_metadata=session.metadata,
            allow_custom_scope=capabilities.supports_workspace_scope,
        )
        request_token = bind_request_context(RequestContext(
            channel=ctx.msg.channel,
            chat_id=ctx.msg.chat_id,
            message_id=metadata.get("message_id"),
            session_key=ctx.key,
            session_generation=session.generation,
            original_user_text=f"!{command}",
            runtime=ctx.runtime,
            metadata=metadata,
            sender_id=ctx.msg.sender_id,
            turn_id=metadata.get("webui_turn_id"),
            workspace=scope.project_path,
            log_content=session.policy.log_content,
        ))
        workspace_token = bind_workspace_scope(scope)
        try:
            # A trusted user command owns the complete result. The model's
            # bounded observation/exec_session behavior remains in its tool.
            content = str(await tool.execute_to_completion(
                command=command, working_dir=str(scope.project_path),
            ))
        finally:
            reset_workspace_scope(workspace_token)
            reset_request_context(request_token)
    return command_reply(ctx.msg, "/__shell", content)
