from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from contextlib import suppress
from dataclasses import replace
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from loguru import logger

from nanobot import __version__
from nanobot.agent.model_presets import UnknownModelPresetError
from nanobot.agent.subagent import SubagentControlError, SubagentRecord
from nanobot.bus.events import (
    INBOUND_META_MODEL_CONTROL,
    INBOUND_META_TRIGGER_CONTROL,
    OutboundMessage,
)
from nanobot.bus.outbound_events import CommandLine
from nanobot.command.results import command_reply, line, render
from nanobot.command.router import CommandContext, CommandRouter, Handler
from nanobot.command.spec import BuiltinCommandSpec
from nanobot.command.spec import CommandLifecycle as CommandLifecycle
from nanobot.command.status import status_lines
from nanobot.command.user_shell import cmd_user_shell
from nanobot.providers.base import LLMUsage
from nanobot.providers.registry import find_by_name
from nanobot.utils.cancellation import shield_and_drain
from nanobot.utils.gitstore import GitStoreDirtyError
from nanobot.utils.restart import set_restart_notice_to_env
from nanobot.utils.workspace_prompts import initialize_workspace_prompt

if TYPE_CHECKING:
    from nanobot.agent.loop import AgentLoop

_RESTART_ACK_TIMEOUT_S = 10.0
USER_SHELL_COMMAND = "/__shell"
CHAT_UI_COMMAND_REPLACEMENTS = {"/skill": "$"}


async def cmd_stop(ctx: CommandContext) -> OutboundMessage:
    loop = ctx.loop
    msg = ctx.msg
    await loop._cancel_active_tasks(ctx.key)  # pyright: ignore[reportPrivateUsage]
    return command_reply(msg, "/stop", line("stop.done"), outcome="stopped")


async def cmd_restart(ctx: CommandContext) -> OutboundMessage:
    msg = ctx.msg
    restart_mode = ctx.loop.settings_store.current.restart_mode or "auto"

    def _do_restart(confirmed: bool) -> None:
        if deadline.cancelled():
            return
        deadline.cancel()
        if not confirmed:
            logger.warning("Restarting without send confirmation after {}s", _RESTART_ACK_TIMEOUT_S)
        set_restart_notice_to_env(channel=msg.channel, chat_id=msg.chat_id, metadata=msg.metadata)
        argv = [sys.executable, "-m", "nanobot"] + sys.argv[1:]
        mode = restart_mode
        if mode == "auto":
            mode = "spawn" if sys.platform == "win32" else "exec"
        if mode == "exec":
            os.execv(sys.executable, argv)
            return
        if mode == "spawn":
            kwargs: dict[str, Any] = {}
            if sys.platform == "win32":
                kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
            subprocess.Popen(argv, **kwargs)
        os._exit(0)

    def on_confirmation(sent: asyncio.Future[None]) -> None:
        if not sent.cancelled() and sent.exception() is None:
            _do_restart(True)

    loop = asyncio.get_running_loop()
    deadline = loop.call_later(_RESTART_ACK_TIMEOUT_S, _do_restart, False)
    reply = command_reply(msg, "/restart", line("restart.started"))
    reply.sent = loop.create_future()
    reply.sent.add_done_callback(on_confirmation)
    return reply


async def cmd_status(ctx: CommandContext) -> OutboundMessage:
    loop = ctx.loop
    session = ctx.session or await loop.sessions.state.get_replay(ctx.key)
    runtime = ctx.runtime or await loop.runtime_for_session(session)
    last_usage = LLMUsage.from_dict(session.metadata.get("_last_usage"))
    snapshot = await loop.sessions.state.project_history(
        ctx.key, lambda history: history.latest_context_usage(session.generation),
    )
    if snapshot is not None:
        context_tokens, window, estimated = snapshot
        recorded = not estimated
    else:
        recorded = False
        window = runtime.context_window_tokens
        context_tokens = None
        with suppress(Exception):
            estimate, _ = await asyncio.to_thread(
                loop.consolidator.estimate_session_prompt_tokens, session, runtime=runtime,
            )
            if estimate > 0:
                context_tokens = estimate

    usage = None
    with suppress(Exception):
        from nanobot.agent.tools.web import WebSearchTool
        from nanobot.utils.searchusage import fetch_search_usage
        if isinstance(tool := loop.tools.get("web_search"), WebSearchTool):
            search_cfg = tool.config
            usage = await fetch_search_usage(
                provider=search_cfg.provider,
                api_key=search_cfg.api_key or None,
            )
    active_tasks = loop._active_tasks.get(ctx.key, [])  # pyright: ignore[reportPrivateUsage]
    task_count = sum(1 for t in active_tasks if not t.done()) + loop.subagents.get_running_count_by_parent(ctx.key)
    return command_reply(ctx.msg, "/status", *status_lines(
        version=__version__, model=runtime.model, start_time=loop._start_time,  # pyright: ignore[reportPrivateUsage]
        last_usage=last_usage, context_window_tokens=window,
        session_msg_count=len(session.get_text_history()), context_tokens=context_tokens,
        recorded_context=recorded, search_usage=usage, active_task_count=task_count,
    ))


async def cmd_new(ctx: CommandContext) -> OutboundMessage:
    loop = ctx.loop
    await loop._cancel_active_tasks(ctx.key)  # pyright: ignore[reportPrivateUsage]
    loop.discard_session_file_state(ctx.key)
    session = ctx.session or await loop.sessions.state.get_replay(ctx.key)
    snapshot = list(session.messages)
    archive_snapshot = None
    runtime = None
    if session.last_archived < session.total_message_count:
        runtime = ctx.runtime or await loop.runtime_for_session(session)
        archive_snapshot = replace(
            session,
            messages=snapshot,
            metadata=dict(session.metadata),
            provider_state=None,
        )

    async def reset_and_schedule_archive() -> None:
        await loop.sessions.state.reset(session.key)
        if archive_snapshot is not None and runtime is not None:
            loop.schedule_background(
                loop.consolidator.archive_session(  # pyright: ignore[reportUnknownMemberType]
                    archive_snapshot,
                    archive_end=archive_snapshot.total_message_count,
                    runtime=runtime,
                )
            )

    await shield_and_drain(reset_and_schedule_archive())
    ctx.rebind_session_generation = True
    ctx.record_exchange = False
    return command_reply(ctx.msg, "/new", line("new.done"), outcome="session_reset")


async def cmd_compact(ctx: CommandContext) -> OutboundMessage | None:
    loop = ctx.loop
    session = ctx.session or await loop.sessions.state.get_header(ctx.key)
    runtime = ctx.runtime or await loop.runtime_for_session(session)
    delivery = loop.turn_delivery_factory.create(ctx.msg, ctx.key)

    try:
        summary = await loop.consolidator.compact_idle_session(
            ctx.key,
            runtime=runtime,
            events=delivery.events,
            notify=True,
            reason="manual",
        )
    except Exception:
        logger.exception("Manual context compaction failed for {}", ctx.key)
        return None
    if summary == "":
        ctx.record_exchange = False
        return command_reply(ctx.msg, "/compact", line("compact.empty"))
    return None


def _format_preset_names(names: list[str]) -> str:
    return ", ".join(f"`{name}`" for name in names)


def _model_preset_names(loop: AgentLoop) -> list[str]:
    names = set(loop.runtime_resolver.model_presets)
    names.add("default")
    return ["default", *sorted(name for name in names if name != "default")]


def _command_error_message(exc: Exception) -> str:
    return str(exc.args[0]) if isinstance(exc, KeyError) and exc.args else str(exc)


async def cmd_model(ctx: CommandContext) -> OutboundMessage:
    if ctx.msg.metadata.get(INBOUND_META_MODEL_CONTROL) is True:
        ctx.record_exchange = False
    loop = ctx.loop
    name = ctx.args.strip()
    available = line("model.options", names=_format_preset_names(_model_preset_names(loop)))
    parts: list[str | CommandLine]
    switched_preset = None
    if not name:
        session = ctx.session or await loop.sessions.state.get_header(ctx.key)
        try:
            runtime = await loop.runtime_for_session(session, recover_removed=False)
        except UnknownModelPresetError as exc:
            parts = [line("model.notFound", preset=exc.name), available, line("model.hint")]
        except (KeyError, ValueError) as exc:
            parts = [line("model.invalid", error=_command_error_message(exc)), available, line("model.hint")]
        else:
            parts = [line("model.current", model=runtime.model), line("model.preset", preset=runtime.model_preset or "default"), available]
    else:
        try:
            runtime = await loop.set_session_model_preset(ctx.key, name)
        except UnknownModelPresetError as exc:
            parts = [line("model.notFound", preset=exc.name), available]
        except (KeyError, ValueError) as exc:
            parts = [line("model.failed", error=_command_error_message(exc)), "", available]
        else:
            switched_preset = runtime.model_preset or "default"
            parts = [line("model.switched", preset=switched_preset), line("model.scope"),
                     line("model.name", model=runtime.model), line("model.window", tokens=runtime.context_window_tokens)]
            spec = find_by_name(runtime.provider.provider_name)
            if not spec or spec.supports_output_limit:
                parts.append(line("model.max", tokens=runtime.generation.auto_output_limit or runtime.generation.max_tokens))
    return command_reply(ctx.msg, "/model", *parts, switched_preset=switched_preset)


async def cmd_dream(ctx: CommandContext) -> OutboundMessage:
    import time

    loop = ctx.loop
    msg = replace(ctx.msg, metadata=dict(ctx.msg.metadata))

    async def _run_dream() -> None:
        from nanobot.agent.dream import run_dream

        t0 = time.monotonic()
        result = await run_dream(loop, commit_prefix="dream: manual run")
        elapsed = f"{time.monotonic() - t0:.1f}"
        if result.error:
            outcome = line("dream.failed", elapsed=elapsed, error=result.error)
        elif not result.had_input:
            outcome = line("dream.no_input")
        elif result.changed:
            outcome = line("dream.completed", elapsed=elapsed)
        else:
            outcome = line("dream.unchanged", elapsed=elapsed)
        parts = [outcome]
        if result.commit_sha:
            parts.append(line("dream.commit", sha=result.commit_sha))
        await loop.bus.publish_outbound(command_reply(
            msg, "/dream", *parts,
            notification_id=f"command-result:{uuid4().hex}",
        ))

    ctx.after_reply = lambda: loop.schedule_background(_run_dream())
    return command_reply(msg, "/dream", line("dream.started"))


async def cmd_dream_prompt(ctx: CommandContext) -> OutboundMessage:
    store = ctx.loop.context.memory
    command = "/dream-prompt"
    path = store.dream_prompt_file
    display_path = path.relative_to(store.workspace).as_posix()
    args = ctx.args.strip().lower()
    if args == "init":
        status = "created" if initialize_workspace_prompt(path, store.default_dream_prompt()) else "exists"
    elif args:
        return command_reply(ctx.msg, command, line("dream.prompt.usage", command=command))
    else:
        status = "custom" if store.has_dream_prompt_override() else "default"
    return command_reply(ctx.msg, command, line(f"dream.prompt.{status}", path=display_path))


def _extract_changed_files(diff: str) -> list[str]:
    files: list[str] = []
    seen: set[str] = set()
    for diff_line in diff.splitlines():
        if not diff_line.startswith("diff --git "):
            continue
        parts = diff_line.split()
        if len(parts) < 4:
            continue
        path = parts[3]
        if path.startswith("b/"):
            path = path[2:]
        if path in seen:
            continue
        seen.add(path)
        files.append(path)
    return files


_DREAM_COMMIT_PREFIX = "dream:"


async def cmd_dream_log(ctx: CommandContext) -> OutboundMessage:
    store = ctx.loop.consolidator.store
    git = store.git
    if not git.is_initialized():
        result = line("dream.log.not_run") if store.get_last_dream_cursor() == 0 else line("dream.history_unavailable")
        return command_reply(ctx.msg, "/dream-log", result)

    args = ctx.args.split()
    if args:
        change = git.show_commit_diff(args[0])
        if not change:
            return command_reply(ctx.msg, "/dream-log", line("dream.log.not_found", sha=args[0]))
    else:
        commits = git.log(max_entries=1, message_prefix=_DREAM_COMMIT_PREFIX)
        change = (
            git.show_commit_diff(commits[0].sha, max_entries=1, message_prefix=_DREAM_COMMIT_PREFIX)
            if commits else None
        )
        if not change:
            return command_reply(ctx.msg, "/dream-log", line("dream.log.empty"))

    commit, diff = change
    files = ", ".join(f"`{path}`" for path in _extract_changed_files(diff))
    parts: list[str | CommandLine] = [
        line("dream.log.selected") if args else line("dream.log.latest"), "",
        line("dream.log.details", sha=commit.sha, timestamp=commit.timestamp),
        line("dream.log.files", files=files) if files else line("dream.log.no_files"), "",
    ]
    if diff:
        fenced_diff = "```diff\n" + diff + ("" if diff.endswith("\n") else "\n") + "```"
        parts.extend([line("dream.log.undo", sha=commit.sha), "", fenced_diff])
    else:
        parts.append(line("dream.log.no_diff"))
    return command_reply(ctx.msg, "/dream-log", *parts)


async def cmd_dream_restore(ctx: CommandContext) -> OutboundMessage:
    store = ctx.loop.consolidator.store
    git = store.git
    if not git.is_initialized():
        return command_reply(ctx.msg, "/dream-restore", line("dream.history_unavailable"))

    args = ctx.args.split()
    parts: list[str | CommandLine]
    if not args:
        commits = git.log(max_entries=10, message_prefix=_DREAM_COMMIT_PREFIX)
        if commits:
            parts = [
                line("dream.restore.list"), "",
                *(f"- `{c.sha}` {c.timestamp} - {c.subject()}" for c in commits),
                "", line("dream.restore.guide"),
            ]
        else:
            parts = [line("dream.restore.empty")]
    else:
        sha = args[0]
        change = git.show_commit_diff(sha, message_prefix=_DREAM_COMMIT_PREFIX)
        if not change:
            parts = [line("dream.restore.not_found", sha=sha)]
        else:
            try:
                async with store.dream_lock:
                    new_sha = git.revert(sha, message_prefix=_DREAM_COMMIT_PREFIX)
            except GitStoreDirtyError as exc:
                reason = (line("dream.restore.dirty_file", sha=sha, path=exc.path) if exc.path is not None
                          else line("dream.restore.staged", sha=sha))
                parts = [reason, "", line("dream.restore.retry")]
            else:
                if new_sha:
                    files = ", ".join(f"`{path}`" for path in _extract_changed_files(change[1]))
                    parts = [
                        line("dream.restore.done", sha=sha, new_sha=new_sha),
                        line("dream.restore.files", files=files) if files else line("dream.restore.no_files"),
                        "", line("dream.restore.inspect", sha=new_sha),
                    ]
                else:
                    parts = [line("dream.restore.no_parent", sha=sha)]
    return command_reply(ctx.msg, "/dream-restore", *parts)


async def cmd_pairing(ctx: CommandContext) -> OutboundMessage:
    from nanobot.pairing import PAIRING_COMMAND_META_KEY
    from nanobot.pairing.command import pairing_command_lines
    from nanobot.pairing.events import PairingChanged

    def changed() -> None:
        ctx.loop.bus.publish_nowait(PairingChanged())

    parts = pairing_command_lines(ctx.msg.channel, ctx.args, on_change=changed)
    return command_reply(ctx.msg, "/pairing", *parts, metadata={PAIRING_COMMAND_META_KEY: True})


async def cmd_skill(ctx: CommandContext) -> OutboundMessage:
    loop = ctx.loop
    session = ctx.session
    if session is None and ctx.msg.channel == loop.workspace_scopes.scoped_channel:
        session = await loop.sessions.state.read_header(ctx.key)

    def list_reply() -> OutboundMessage:
        scope = loop.workspace_scopes.for_turn(
            channel=ctx.msg.channel, message_metadata=ctx.msg.metadata,
            session_metadata=session.metadata if session else None,
        )
        loader = loop.context.skills
        with loader.snapshot(scope.project_path):
            skills = loader.list_skills(filter_unavailable=False)
            if not skills:
                return command_reply(ctx.msg, "/skill", line("skill.empty"))
            return command_reply(ctx.msg, "/skill", line("skill.list", count=len(skills)), "", *(
                line("skill.item", name=entry["name"], description=loader.get_skill_description(entry["name"]))
                for entry in skills
            ))

    return await asyncio.to_thread(list_reply)


async def cmd_trigger(ctx: CommandContext) -> OutboundMessage:
    name = ctx.args.strip()
    if not name:
        return command_reply(ctx.msg, "/trigger", line("trigger.usage"), "", line("palette.trigger.description"))

    from nanobot.triggers.local_store import LocalTriggerStore

    loop = ctx.loop
    store = loop.local_trigger_store
    if store is None:
        store = LocalTriggerStore(loop.workspace)

    try:
        trigger = store.create(
            name=name, channel=ctx.msg.channel, chat_id=ctx.msg.chat_id,
            session_key=ctx.key, origin_metadata=ctx.msg.metadata,
        )
    except Exception:
        logger.exception("Could not save local trigger in {}", store.root)
        return command_reply(
            ctx.msg, "/trigger", "Could not save the trigger. Check the gateway log and verify that "
            "the workspace's triggers directory is writable, then retry.",
        )
    if ctx.msg.metadata.get(INBOUND_META_TRIGGER_CONTROL) is True:
        ctx.record_exchange = False
    command = store.command_for(trigger.id)
    return command_reply(ctx.msg, "/trigger", line("trigger.created", name=trigger.name),
                         line("trigger.id", id=trigger.id), "", line("trigger.command"), command,
                         created_trigger={"id": trigger.id, "name": trigger.name, "command": command})


async def cmd_bg(ctx: CommandContext) -> OutboundMessage:
    task = ctx.args.strip()
    if not task:
        return command_reply(ctx.msg, "/bg", line("bg.usage"))

    loop = ctx.loop
    session = ctx.session or await loop.sessions.state.read_header(ctx.key)
    scope = await asyncio.to_thread(
        loop.workspace_scopes.for_turn,
        channel=ctx.msg.channel,
        message_metadata=ctx.msg.metadata,
        session_metadata=session.metadata if session is not None else None,
    )
    try:
        record = await loop.subagents.spawn_from_parent(
            ctx.key,
            task,
            media=list(ctx.msg.media) or None,
            workspace_scope=scope,
            origin_message_id=ctx.msg.metadata.get("message_id"),
        )
    except SubagentControlError as exc:
        return command_reply(ctx.msg, "/bg", line("bg.failed", error=str(exc)))
    return command_reply(
        ctx.msg,
        "/bg",
        line("bg.started", title=record["title"], task_id=record["task_id"][:8]),
    )


def _format_waiting_tasks(waiting: list[SubagentRecord]) -> list[str]:
    lines: list[str] = []
    for task in waiting:
        question = task["pending_question"]
        if question is None:
            continue
        short_id = task["task_id"][:8]
        lines.append(f"- `{short_id}` {task['title']}")
        lines.append(f"  {question['context']}")
        lines.append(f"  {question['question']}")
        for idx, option in enumerate(question["options"], 1):
            lines.append(f"  #{idx} {option}")
    return lines


def _resolve_answer_option(raw_reply: str, options: list[str]) -> tuple[str | None, int | None]:
    text = raw_reply.strip()
    if not text:
        return None, None
    if text.startswith("#") and text[1:].isdigit():
        index = int(text[1:])
        if 1 <= index <= len(options):
            return options[index - 1], None
        return None, index
    return text, None


async def cmd_answer(ctx: CommandContext) -> OutboundMessage:
    loop = ctx.loop
    tasks = await loop.subagents.alist_for_parent(ctx.key)
    waiting = [
        task
        for task in tasks
        if task["state"] == "waiting_input"
        and not task["promoted"]
        and task["pending_question"] is not None
    ]
    waiting.sort(
        key=lambda item: (
            item["pending_question"]["asked_at"] if item["pending_question"] is not None else item["created_at"]
        )
    )
    if not waiting:
        return command_reply(ctx.msg, "/answer", line("answer.none"))

    raw_args = ctx.args.strip()
    if not raw_args:
        hint = line("answer.hint_single") if len(waiting) == 1 else line("answer.hint_multi")
        return command_reply(
            ctx.msg,
            "/answer",
            line("answer.list_header", count=len(waiting)),
            "",
            *_format_waiting_tasks(waiting),
            "",
            hint,
        )

    target: SubagentRecord
    raw_reply: str
    if len(waiting) == 1:
        target = waiting[0]
        first, sep, rest = raw_args.partition(" ")
        candidate_prefix = first.removeprefix("@task-").strip()
        if (
            sep
            and rest.strip()
            and len(candidate_prefix) >= 4
            and target["task_id"].startswith(candidate_prefix)
        ):
            raw_reply = rest.strip()
        else:
            raw_reply = raw_args
    else:
        first, sep, rest = raw_args.partition(" ")
        prefix = first.removeprefix("@task-").strip()
        if not sep or not rest.strip() or not prefix:
            return command_reply(
                ctx.msg,
                "/answer",
                line("answer.target_required"),
                "",
                *_format_waiting_tasks(waiting),
            )
        matches = [task for task in waiting if task["task_id"].startswith(prefix)]
        if not matches:
            return command_reply(
                ctx.msg,
                "/answer",
                line("answer.not_found", target=prefix),
                "",
                *_format_waiting_tasks(waiting),
            )
        if len(matches) > 1:
            return command_reply(
                ctx.msg,
                "/answer",
                line("answer.ambiguous", target=prefix),
            )
        target = matches[0]
        raw_reply = rest.strip()

    pending = target["pending_question"]
    assert pending is not None
    resolved_reply, bad_index = _resolve_answer_option(raw_reply, pending["options"])
    if bad_index is not None:
        return command_reply(
            ctx.msg,
            "/answer",
            line("answer.invalid_option", index=bad_index, count=len(pending["options"])),
        )
    if not resolved_reply:
        return command_reply(ctx.msg, "/answer", line("answer.target_required"))

    try:
        record = await loop.subagents.answer(
            target["task_id"],
            ctx.key,
            question_id=pending["id"],
            reply=resolved_reply,
        )
    except SubagentControlError as exc:
        return command_reply(ctx.msg, "/answer", line("answer.failed", error=str(exc)))
    return command_reply(
        ctx.msg,
        "/answer",
        line("answer.submitted", title=record["title"], task_id=record["task_id"][:8]),
    )


def _help_parts(specs: tuple[BuiltinCommandSpec, ...]) -> list[CommandLine | str]:
    parts: list[CommandLine | str] = [line("help.title")]
    for spec in specs:
        syntax = f"{spec.command} {spec.arg_hint}" if spec.arg_hint else spec.command
        prefix = f"{syntax} — "
        parts.append(
            CommandLine(prefix=prefix, key=spec.description_key, values={})
            if spec.description_key else prefix + spec.description
        )
    return parts


async def cmd_help(ctx: CommandContext) -> OutboundMessage:
    specs = ctx.loop.commands.specs
    if ctx.msg.channel == "websocket" and ctx.msg.metadata.get("webui") is True:
        specs = tuple(spec for spec in specs if spec.command not in CHAT_UI_COMMAND_REPLACEMENTS)
    return command_reply(ctx.msg, "/help", *_help_parts(specs))


def _binding(
    command: str, handler: Handler, icon: str, arg_hint: str = "", *,
    lifecycle: CommandLifecycle = "side_channel", accepts_args: bool = False,
) -> tuple[BuiltinCommandSpec, Handler]:
    spec = BuiltinCommandSpec.localized(
        command, icon, arg_hint, lifecycle=lifecycle, accepts_args=bool(arg_hint) or accepts_args,
    )
    return spec, handler


_CORE_BINDINGS = (
    _binding("/new", cmd_new, "square-pen", lifecycle="finalize_active_turn"),
    _binding("/compact", cmd_compact, "archive"),
    _binding("/stop", cmd_stop, "square", lifecycle="stop_active_turn"),
    _binding("/restart", cmd_restart, "rotate-cw"),
    _binding("/status", cmd_status, "activity"),
    _binding("/bg", cmd_bg, "activity", "<task>"),
    _binding("/answer", cmd_answer, "square-pen", "[target] [reply]"),
    _binding("/model", cmd_model, "brain", "[preset]"),
    _binding("/trigger", cmd_trigger, "zap", "<name>"),
    _binding("/dream", cmd_dream, "sparkles"),
    _binding("/dream-log", cmd_dream_log, "book-open", accepts_args=True),
    _binding("/dream-restore", cmd_dream_restore, "undo-2", accepts_args=True),
    _binding("/dream-prompt", cmd_dream_prompt, "file-text", "[init]"),
    _binding("/skill", cmd_skill, "wrench"),
    _binding("/help", cmd_help, "circle-help"),
    _binding("/pairing", cmd_pairing, "shield", "[list|approve <code>|deny <code>|revoke <user_id>]"),
)
CORE_COMMAND_SPECS = tuple(spec for spec, _ in _CORE_BINDINGS)


def build_help_text(specs: tuple[BuiltinCommandSpec, ...] = CORE_COMMAND_SPECS, *, locale: object = None) -> str:
    return render(tuple({"text": p} if isinstance(p, str) else p for p in _help_parts(specs)), locale)


def register_core_commands(router: CommandRouter) -> None:
    for spec, handler in _CORE_BINDINGS:
        router.add_spec(spec)
        command = spec.command
        if command in {"/stop", "/restart", "/status"}:
            router.priority(command, handler)
            if command != "/status":
                continue
        router.exact(command, handler, session_queue=command == "/compact")
        if spec.accepts_args:
            router.prefix(f"{command} ", handler)
    router.exact(USER_SHELL_COMMAND, cmd_user_shell)
    router.prefix(f"{USER_SHELL_COMMAND} ", cmd_user_shell)
