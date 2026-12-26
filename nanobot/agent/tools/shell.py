from __future__ import annotations

import asyncio
import os
import re
import shlex
import shutil
import sys
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, cast
from urllib.parse import unquote

from loguru import logger

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.context import ToolContext, current_request_session_key
from nanobot.agent.tools.exec_session import (
    DEFAULT_EXEC_SESSION_MANAGER,
    DEFAULT_MAX_OUTPUT_CHARS,
    DEFAULT_YIELD_MS,
    MAX_OUTPUT_CHARS,
    MAX_YIELD_MS,
    ExecSessionManager,
    clamp_session_int,
    format_session_poll,
)
from nanobot.agent.tools.jev_guard import (
    JevShellGuard,
    ShellCommandReview,
    preflight_shell_reviews,
)
from nanobot.agent.tools.schema import (
    BooleanSchema,
    IntegerSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.agent.tools.shell_config import ExecToolConfig
from nanobot.config.paths import get_media_dir
from nanobot.execution.sandbox import build_sandbox_argv
from nanobot.security.sandbox_launcher import SandboxLauncherError
from nanobot.security.workspace_access import current_scope_allows_loopback, current_tool_workspace
from nanobot.security.workspace_policy import is_path_within

if TYPE_CHECKING:
    from nanobot.providers.base import ToolCallRequest

_IS_WINDOWS = sys.platform == "win32"
_UNIX_EXEC_PATH = "/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin"


_WORKSPACE_BOUNDARY_NOTE = (
    "\n\nNote: this is a hard policy boundary, not a transient failure. "
    "Do NOT retry with shell tricks (symlinks, base64 piping, alternative "
    "tools, working_dir overrides). If the user genuinely needs this "
    "resource, tell them you cannot reach it under the current "
    "restrict_to_workspace policy and ask how to proceed."
)


def create_jev_shell_guard(
    ctx: ToolContext,
) -> tuple[JevShellGuard | None, float, Literal["block", "allow"]]:
    """Build the shared Jev client and policy used by exec and exec_session."""
    jev = ctx.config.exec.jev_guard
    if not jev.enabled:
        return None, jev.threshold, jev.on_error

    openrouter = ctx.openrouter_provider_config
    configured_api_key = (
        openrouter.api_key.strip()
        if openrouter is not None and openrouter.api_key
        else ""
    )
    api_key = configured_api_key or os.environ.get("OPENROUTER_API_KEY")
    return (
        JevShellGuard(
            api_key=api_key,
            model=jev.model,
            timeout_s=jev.timeout_s,
            batch_size=jev.batch_size,
            proxy=ctx.network.resolve_proxy(openrouter.use_proxy) if openrouter is not None else None,
        ),
        jev.threshold,
        jev.on_error,
    )


@dataclass(slots=True)
class _PreparedCommand:
    command: str | list[str]
    submitted_command: str
    cwd: str
    shell_cwd: str
    env: dict[str, str]
    timeout: int | None
    shell_program: str | None
    login: bool


def _exec_parameters(config: ExecToolConfig) -> dict[str, Any]:
    return tool_parameters_schema(
        command=StringSchema("The shell command to execute"),
        cmd=StringSchema("Compatibility alias for command"),
        working_dir=StringSchema("Optional working directory for the command"),
        workdir=StringSchema("Compatibility alias for working_dir"),
        max_runtime=IntegerSchema(
            description=(
                "Hard runtime budget in seconds. Omit for the configured default "
                f"({'unlimited' if config.max_runtime == 0 else str(config.max_runtime) + 's'}). "
                f"Explicit requests must not exceed {config.max_runtime_limit}s. "
                "Output does not extend the budget."
            ),
            minimum=1,
            maximum=config.max_runtime_limit,
        ),
        timeout=IntegerSchema(
            description="Compatibility alias for max_runtime; cannot be combined with it.",
            minimum=1,
            maximum=config.max_runtime_limit,
        ),
        shell=StringSchema(
            (
                "Shell override; omit for PowerShell, or pass 'cmd' for cmd.exe."
                if _IS_WINDOWS
                else "Shell override; omit for bash, or pass 'sh' or 'zsh'."
            ),
            nullable=True,
        ),
        login=BooleanSchema(
            description="Run bash/zsh as a login shell.",
            default=False,
            nullable=True,
        ),
        yield_time_ms=IntegerSchema(
            description="Return after this many milliseconds if still running (default 1000, max 30000); execution continues.",
            minimum=0,
            maximum=MAX_YIELD_MS,
            nullable=True,
        ),
        max_output_chars=IntegerSchema(
            description="Session output limit in characters (default 10000, max 50000).",
            minimum=1000,
            maximum=MAX_OUTPUT_CHARS,
            nullable=True,
        ),
        max_output_tokens=IntegerSchema(
            description="Compatibility alias for max_output_chars.",
            minimum=1000,
            maximum=MAX_OUTPUT_CHARS,
            nullable=True,
        ),
    )


class ExecTool(Tool):
    _scopes = {"core"}

    config_key = "exec"

    @classmethod
    def config_cls(cls):
        return ExecToolConfig

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool:
        return ctx.config.exec.enable

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        cfg = ctx.config.exec
        jev_guard, jev_threshold, jev_on_error = create_jev_shell_guard(ctx)
        return cls(
            working_dir=ctx.workspace,
            max_runtime=cfg.max_runtime,
            max_runtime_limit=cfg.max_runtime_limit,
            idle_timeout=cfg.idle_timeout,
            idle_action=cfg.idle_action,
            restrict_to_workspace=ctx.config.restrict_to_workspace,
            webui_allow_local_service_access=ctx.config.webui_allow_local_service_access,
            sandbox=cfg.sandbox,
            sandbox_launcher=cfg.sandbox_launcher,
            path_prepend=cfg.path_prepend,
            path_append=cfg.path_append,
            sandbox_ro_binds=cfg.sandbox_ro_binds,
            sandbox_rw_binds=cfg.sandbox_rw_binds,
            allowed_env_keys=cfg.allowed_env_keys,
            allow_patterns=cfg.allow_patterns,
            deny_patterns=cfg.deny_patterns,
            jev_guard=jev_guard,
            jev_threshold=jev_threshold,
            jev_on_error=jev_on_error,
            session_manager=ctx.exec_session_manager,
        )

    def __init__(
        self,
        timeout: int | None = None,
        working_dir: str | None = None,
        deny_patterns: list[str] | None = None,
        allow_patterns: list[str] | None = None,
        restrict_to_workspace: bool = False,
        webui_allow_local_service_access: bool = True,
        allow_local_preview_access: bool | None = None,
        sandbox: str = "",
        path_prepend: str = "",
        path_append: str = "",
        sandbox_ro_binds: list[str] | None = None,
        sandbox_rw_binds: list[str] | None = None,
        allowed_env_keys: list[str] | None = None,
        session_manager: ExecSessionManager | None = None,
        *,
        jev_guard: JevShellGuard | None = None,
        jev_threshold: float = 0.5,
        jev_on_error: Literal["block", "allow"] = "block",
        max_runtime: int | None = None,
        max_runtime_limit: int | None = None,
        idle_timeout: int = 300,
        idle_action: Literal["report", "terminate"] = "report",
        sandbox_launcher: str = "",
    ):
        if timeout is not None and max_runtime is not None:
            raise ValueError("timeout and max_runtime are mutually exclusive")
        values: dict[str, Any] = {"idle_timeout": idle_timeout, "idle_action": idle_action}
        if (runtime := max_runtime if max_runtime is not None else timeout) is not None:
            values["max_runtime"] = runtime
        if max_runtime_limit is not None:
            values["max_runtime_limit"] = max_runtime_limit
        self._exec_config = ExecToolConfig.model_validate(values)
        self.working_dir = working_dir
        self.sandbox = sandbox
        self.sandbox_launcher = sandbox_launcher
        self.deny_patterns = tuple(deny_patterns or ())
        self._restricted_deny_patterns = (
            *self.deny_patterns,
            r"\brm\s+-[rf]{1,2}\b",
            r"\bdel\s+/[fq]\b",
            r"\brmdir\s+/s\b",
            r"(?:^|[;&|]\s*)format\b(?!=|-(?:table|list|wide|custom|hex)(?=$|[\s;&|)]))",
            r"\b(mkfs|diskpart)\b",
            r"\bdd\s+if=",
            r">\s*/dev/sd",
            r"\b(shutdown|reboot|poweroff)\b",
            r":\(\)\s*\{.*\};\s*:",
            # Direct writes can leave /dream with an invalid history cursor (#2989).
            r">>?\s*\S*(?:history\.jsonl|\.dream_cursor)",
            r"\btee\b[^|;&<>]*(?:history\.jsonl|\.dream_cursor)",
            r"\b(?:cp|mv)\b(?:\s+[^\s|;&<>]+)+\s+\S*(?:history\.jsonl|\.dream_cursor)",
            r"\bdd\b[^|;&<>]*\bof=\S*(?:history\.jsonl|\.dream_cursor)",
            r"\bsed\s+-i[^|;&<>]*(?:history\.jsonl|\.dream_cursor)",
        )
        self.allow_patterns = allow_patterns or []
        self.restrict_to_workspace = restrict_to_workspace
        if allow_local_preview_access is not None:
            webui_allow_local_service_access = allow_local_preview_access
        self.webui_allow_local_service_access = webui_allow_local_service_access
        self.path_prepend = path_prepend
        self.path_append = path_append
        self.sandbox_ro_binds = self._normalize_bind_roots(sandbox_ro_binds)
        self.sandbox_rw_binds = self._normalize_bind_roots(sandbox_rw_binds)
        self.allowed_env_keys = allowed_env_keys or []
        self._jev_guard = jev_guard
        self._jev_threshold = jev_threshold
        self._jev_on_error: Literal["block", "allow"] = jev_on_error
        self._session_manager = session_manager or DEFAULT_EXEC_SESSION_MANAGER

    @property
    def name(self) -> str:
        return "exec"

    @property
    def parameters(self) -> dict[str, Any]:
        return _exec_parameters(self._exec_config)

    @property
    def timeout(self) -> int:
        return self._exec_config.max_runtime

    _BENIGN_DEVICE_PATHS: frozenset[str] = frozenset({
        "/dev/null",
        "/dev/zero",
        "/dev/full",
        "/dev/random",
        "/dev/urandom",
        "/dev/stdin",
        "/dev/stdout",
        "/dev/stderr",
        "/dev/tty",
    })

    @property
    def description(self) -> str:
        return "Execute a shell command. timeout and max_runtime are mutually exclusive."

    @property
    def exclusive(self) -> bool:
        return True

    async def preflight_tool_calls(
        self,
        calls: list[ToolCallRequest],
    ) -> dict[str, ToolResult]:
        """Batch-review valid commands before any tool call in this model response runs."""
        if self._jev_guard is None:
            return {}

        reviews: list[ShellCommandReview] = []
        for call in calls:
            if not isinstance(call.arguments, dict):
                continue
            params = cast(dict[str, Any], call.arguments)
            if self.validate_params(params):
                continue
            command = params.get("command") or params.get("cmd")
            if not isinstance(command, str) or not command:
                continue

            working_dir = params.get("working_dir") or params.get("workdir")
            if params.get("max_runtime") is not None and params.get("timeout") is not None:
                continue
            timeout = params.get("max_runtime", params.get("timeout"))
            shell = params.get("shell")
            login = params.get("login")
            prepared = self._prepare_command(
                command,
                working_dir if isinstance(working_dir, str) else None,
                timeout if isinstance(timeout, int) and not isinstance(timeout, bool) else None,
                shell if isinstance(shell, str) else None,
                login if isinstance(login, bool) else None,
            )
            if isinstance(prepared, str):
                # The deterministic guard or parameter checks will return this
                # error through the normal execution path without a Jev request.
                continue

            reviews.append(ShellCommandReview(
                call_id=call.id,
                command=command,
                shell=(
                    shell
                    if isinstance(shell, str) and shell
                    else "PowerShell" if _IS_WINDOWS else "Bash"
                ),
                working_dir=prepared.shell_cwd,
                login=prepared.login,
                persistent_session=params.get("yield_time_ms") is not None,
            ))

        if not reviews:
            return {}

        return await preflight_shell_reviews(
            self._jev_guard,
            reviews,
            threshold=self._jev_threshold,
            on_error=self._jev_on_error,
        )

    async def execute(
        self, command: str | list[str] | None = None, cmd: str | None = None,
        working_dir: str | None = None, workdir: str | None = None,
        timeout: int | None = None, shell: str | None = None,
        login: bool | None = None, yield_time_ms: int | None = None,
        max_output_chars: int | None = None,
        max_output_tokens: int | None = None,
        max_runtime: int | None = None,
        **kwargs: Any,
    ) -> str:
        command = command or cmd
        working_dir = working_dir or workdir
        if not command:
            return ToolResult.error("Error: Missing command. Provide command or cmd.")
        if max_output_chars is None:
            max_output_chars = max_output_tokens

        if timeout is not None and max_runtime is not None:
            return ToolResult.error("Error: timeout and max_runtime are mutually exclusive.")
        try:
            prepared = self._prepare_command(
                command, working_dir, max_runtime if max_runtime is not None else timeout,
                shell, login,
            )
        except ValueError as exc:
            return ToolResult.error(f"Error: {exc}")
        if isinstance(prepared, str):
            return prepared
        return await self._execute_session(prepared, yield_time_ms, max_output_chars)

    async def execute_to_completion(self, command: str, working_dir: str) -> str:
        try:
            prepared = self._prepare_command(command, working_dir)
        except ValueError as exc:
            return ToolResult.error(f"Error: {exc}")
        if isinstance(prepared, str):
            return prepared
        return await self._execute_session(prepared, None, None, until_exit=True)

    async def _execute_session(
        self,
        prepared: _PreparedCommand,
        yield_time_ms: int | None,
        max_output_chars: int | None,
        *,
        until_exit: bool = False,
    ) -> str:
        try:
            session_id, poll = await self._session_manager.start(
                command=prepared.command,
                cwd=prepared.cwd,
                env=prepared.env,
                timeout=prepared.timeout,
                shell_program=prepared.shell_program,
                login=prepared.login,
                yield_time_ms=0 if until_exit else clamp_session_int(
                    yield_time_ms, DEFAULT_YIELD_MS, 0, MAX_YIELD_MS,
                ),
                until_exit=until_exit,
                stdin=(asyncio.subprocess.DEVNULL if yield_time_ms is None else asyncio.subprocess.PIPE),
                idle_timeout=self._exec_config.idle_timeout,
                idle_action=self._exec_config.idle_action,
                owner_session_key=current_request_session_key(),
                submitted_command=prepared.submitted_command if self._jev_guard is not None else None,
                shell_cwd=prepared.shell_cwd,
                max_output_chars=clamp_session_int(
                    max_output_chars,
                    DEFAULT_MAX_OUTPUT_CHARS,
                    1000,
                    MAX_OUTPUT_CHARS,
                ),
            )
            result = format_session_poll(session_id, poll)
            if not poll.done:
                result += "\nInitial wait ended; session remains active."
            return ToolResult.error(result) if poll.failed else result
        except Exception as exc:
            code = "sandbox_start_failed" if (
                isinstance(exc, OSError) and self.sandbox and not _IS_WINDOWS
                and isinstance(prepared.command, list) and exc.filename == prepared.command[0]
            ) else None
            return ToolResult.error(f"Error executing command: {exc}", error_code=code)

    def _resolve_timeout(self, timeout: object) -> int | None:
        if timeout is not None:
            if isinstance(timeout, bool) or not isinstance(timeout, int):
                raise ValueError("max_runtime must be an integer number of seconds")
            if not 1 <= timeout <= self._exec_config.max_runtime_limit:
                raise ValueError(
                    f"max_runtime must be between 1 and {self._exec_config.max_runtime_limit} seconds"
                )
            return timeout
        return self.timeout or None

    def _prepare_command(
        self,
        command: str | list[str],
        working_dir: str | None = None,
        timeout: int | None = None,
        shell: str | None = None,
        login: bool | None = None,
    ) -> _PreparedCommand | str:
        submitted_command = shlex.join(command) if isinstance(command, list) else command
        access = current_tool_workspace(
            self.working_dir,
            restrict_to_workspace=self.restrict_to_workspace,
            sandbox_restricts_workspace=bool(self.sandbox),
        )
        workspace_root = str(access.project_path) if access.project_path is not None else self.working_dir
        if working_dir:
            requested_dir = Path(working_dir).expanduser()
            cwd = str(
                requested_dir
                if requested_dir.is_absolute()
                else Path(workspace_root or os.getcwd()) / requested_dir
            )
        else:
            cwd = workspace_root or os.getcwd()
        if access.restrict_to_workspace and workspace_root:
            try:
                requested = Path(cwd).expanduser().resolve()
                resolved_root = Path(workspace_root).expanduser().resolve()
            except Exception:
                return ToolResult.error(
                    "Error: working_dir could not be resolved"
                    + _WORKSPACE_BOUNDARY_NOTE
                )
            if not is_path_within(requested, resolved_root):
                return ToolResult.error(
                    "Error: working_dir is outside the configured workspace"
                    + _WORKSPACE_BOUNDARY_NOTE
                )

        if access.restrict_to_workspace or self.deny_patterns or self.allow_patterns:
            guard_error = self._guard_command(
                submitted_command,
                cwd,
                restrict_to_workspace=access.restrict_to_workspace,
                workspace_root=workspace_root,
            )
            if guard_error:
                return guard_error

        shell_cwd = cwd
        effective_timeout = self._resolve_timeout(timeout)
        env = self._build_env()

        if isinstance(command, list):
            parent_path = os.environ.get("PATH", env.get("PATH", ""))
            env["PATH"] = self._compose_path(parent_path)
        elif self.path_prepend or self.path_append:
            if _IS_WINDOWS:
                env["PATH"] = self._compose_path(env.get("PATH", ""))
            else:
                command = self._wrap_path_export(command, env)

        shell_program, shell_error = self._resolve_shell(shell)
        if shell_error:
            return shell_error

        if isinstance(command, str) and not _IS_WINDOWS and not login and "PATH" not in env:
            if self.sandbox:
                command = f"export PATH={_UNIX_EXEC_PATH}; {command}"
            else:
                env["PATH"] = _UNIX_EXEC_PATH

        if self.sandbox:
            if _IS_WINDOWS:
                logger.warning(
                    "Sandbox '{}' is not supported on Windows; running unsandboxed",
                    self.sandbox,
                )
            else:
                if isinstance(command, list):
                    payload = shlex.join(command)
                else:
                    interpreter = shell_program or shutil.which("bash") or "/bin/bash"
                    args = [interpreter]
                    if login and Path(interpreter).name in {"bash", "zsh"}:
                        args.append("-l")
                    payload = shlex.join([*args, "-c", command])
                workspace = workspace_root or cwd
                try:
                    command = build_sandbox_argv(
                        self.sandbox, payload, workspace, cwd,
                        launcher=self.sandbox_launcher,
                        sandbox_ro_binds=map(str, self.sandbox_ro_binds),
                        sandbox_rw_binds=map(str, self.sandbox_rw_binds),
                    )
                except SandboxLauncherError as exc:
                    if exc.reason == "launcher_missing":
                        return ToolResult.error(
                            f"Error: sandbox launcher not found: {exc.launcher}", error_code="sandbox_launcher_missing",
                        )
                    return ToolResult.error(
                        f"Error: sandbox launcher rejected: {exc.reason}", error_code=f"sandbox_{exc.reason}",
                    )
                cwd = str(Path(workspace).resolve())

        return _PreparedCommand(
            command=command,
            submitted_command=submitted_command,
            cwd=cwd,
            shell_cwd=shell_cwd,
            env=env,
            timeout=effective_timeout,
            shell_program=shell_program,
            login=False if login is None else login,
        )

    def _compose_path(self, current_path: str) -> str:
        parts: list[str] = []
        if self.path_prepend:
            parts.append(self.path_prepend)
        if current_path:
            parts.append(current_path)
        if self.path_append:
            parts.append(self.path_append)
        return os.pathsep.join(parts)

    def _wrap_path_export(self, command: str, env: dict[str, str]) -> str:
        segments: list[str] = []
        if self.path_prepend:
            env["NANOBOT_PATH_PREPEND"] = self.path_prepend
            segments.append("$NANOBOT_PATH_PREPEND")
        segments.append("$PATH")
        if self.path_append:
            env["NANOBOT_PATH_APPEND"] = self.path_append
            segments.append("$NANOBOT_PATH_APPEND")
        path_expr = os.pathsep.join(segments)
        return f'export PATH="{path_expr}"; {command}'

    @staticmethod
    def _resolve_shell(shell: str | None) -> tuple[str | None, str | None]:
        if not shell:
            return None, None
        if "\0" in shell or "\n" in shell or "\r" in shell:
            return None, ToolResult.error("Error: shell contains invalid characters")
        if _IS_WINDOWS:
            win_allowed = {"powershell", "powershell.exe", "pwsh", "pwsh.exe", "cmd", "cmd.exe"}
            path = Path(shell).expanduser()
            if path.is_absolute():
                name = path.name.lower()
                if name not in win_allowed:
                    return None, ToolResult.error(
                        f"Error: unsupported shell {shell!r}. "
                        "Allowed: powershell, pwsh, cmd"
                    )
                if not path.is_file():
                    return None, ToolResult.error(f"Error: shell is not found: {shell}")
                return str(path), None
            if "/" in shell or "\\" in shell:
                return None, ToolResult.error("Error: shell must be a shell name or absolute path")
            if shell.lower() not in win_allowed:
                return None, ToolResult.error(
                    f"Error: unsupported shell {shell!r}. "
                    "Allowed: powershell, pwsh, cmd"
                )
            if shell.lower() in ("cmd", "cmd.exe"):
                resolved = os.environ.get("COMSPEC") or shutil.which("cmd") or "cmd"
                return resolved, None
            resolved = shutil.which(shell) or shell
            return resolved, None
        allowed = {"sh", "bash", "zsh"}
        path = Path(shell).expanduser()
        if path.is_absolute():
            if path.name not in allowed:
                return None, ToolResult.error(f"Error: unsupported shell {shell!r}. Allowed: bash, sh, zsh")
            if not path.is_file() or not os.access(path, os.X_OK):
                return None, ToolResult.error(f"Error: shell is not executable: {shell}")
            return str(path), None
        if "/" in shell or "\\" in shell:
            return None, ToolResult.error("Error: shell must be a shell name or absolute path")
        if shell not in allowed:
            return None, ToolResult.error(f"Error: unsupported shell {shell!r}. Allowed: bash, sh, zsh")
        resolved = shutil.which(shell)
        if not resolved:
            return None, ToolResult.error(f"Error: shell not found: {shell}")
        return resolved, None

    def _build_env(self) -> dict[str, str]:
        if _IS_WINDOWS:
            sr = os.environ.get("SYSTEMROOT", r"C:\Windows")
            env = {
                "SYSTEMROOT": sr,
                "COMSPEC": os.environ.get("COMSPEC", f"{sr}\\system32\\cmd.exe"),
                "USERPROFILE": os.environ.get("USERPROFILE", ""),
                "HOMEDRIVE": os.environ.get("HOMEDRIVE", "C:"),
                "HOMEPATH": os.environ.get("HOMEPATH", "\\"),
                "TEMP": os.environ.get("TEMP", f"{sr}\\Temp"),
                "TMP": os.environ.get("TMP", f"{sr}\\Temp"),
                "PATHEXT": os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD"),
                "PATH": os.environ.get("PATH", f"{sr}\\system32;{sr}"),
                "PYTHONUNBUFFERED": "1",
                "APPDATA": os.environ.get("APPDATA", ""),
                "LOCALAPPDATA": os.environ.get("LOCALAPPDATA", ""),
                "ProgramData": os.environ.get("ProgramData", ""),
                "ProgramFiles": os.environ.get("ProgramFiles", ""),
                "ProgramFiles(x86)": os.environ.get("ProgramFiles(x86)", ""),
                "ProgramW6432": os.environ.get("ProgramW6432", ""),
            }
            for key in self.allowed_env_keys:
                val = os.environ.get(key)
                if val is not None:
                    env[key] = val
            return env
        home = os.environ.get("HOME", "/tmp")
        env = {
            "HOME": home,
            "LANG": os.environ.get("LANG", "C.UTF-8"),
            "TERM": os.environ.get("TERM", "dumb"),
            "PYTHONUNBUFFERED": "1",
        }
        for key in self.allowed_env_keys:
            val = os.environ.get(key)
            if val is not None:
                env[key] = val
        return env

    def _guard_patterns(self, command: str, *, restricted: bool) -> str | None:
        lower = command.lower()
        if self.allow_patterns:
            segments = self._split_shell_segments(lower)
            if segments and all(
                any(re.fullmatch(pattern, segment) for pattern in self.allow_patterns)
                for segment in segments
            ):
                return None

        deny_patterns = self._restricted_deny_patterns if restricted else self.deny_patterns
        if any(re.search(pattern, lower) for pattern in deny_patterns):
            return ToolResult.error("Error: Command blocked by deny pattern filter")
        if self.allow_patterns:
            return ToolResult.error("Error: Command blocked by allowlist filter (not in allowlist)")
        return None

    def _guard_command(
        self,
        command: str,
        cwd: str,
        *,
        restrict_to_workspace: bool | None = None,
        workspace_root: str | None = None,
    ) -> str | None:
        should_restrict = self.restrict_to_workspace if restrict_to_workspace is None else restrict_to_workspace
        cmd = command.strip()
        pattern_error = self._guard_patterns(cmd, restricted=should_restrict)
        if pattern_error:
            return pattern_error

        if should_restrict:
            from nanobot.security.network import contains_internal_url
            if contains_internal_url(
                cmd,
                allow_loopback=current_scope_allows_loopback(
                    enabled=self.webui_allow_local_service_access,
                ),
            ):
                return ToolResult.error("Error: Command blocked by safety guard (internal/private URL detected)")

            if "..\\" in cmd or "../" in cmd:
                return ToolResult.error(
                    "Error: Command blocked by safety guard (path traversal detected)"
                    + _WORKSPACE_BOUNDARY_NOTE
                )

            cwd_path = Path(cwd).resolve()
            resolved_workspace = (
                Path(workspace_root).expanduser().resolve()
                if workspace_root
                else None
            )
            sandbox_bind_roots = self._active_sandbox_bind_roots(
                resolved_workspace or cwd_path
            )

            for raw in self._extract_absolute_paths(cmd):
                try:
                    expanded = os.path.expandvars(raw.strip())
                    # expanduser() doesn't understand shell directory stacks. ~- can point outside cwd.
                    if expanded == "~+":
                        p = cwd_path
                    elif expanded.startswith("~+/"):
                        p = (cwd_path / expanded[3:]).resolve()
                    elif re.match(r"^~(?:-|[+-]\d+)(?:/|$)", expanded):
                        return ToolResult.error(
                            "Error: Command blocked by safety guard "
                            "(path outside working dir)"
                            + _WORKSPACE_BOUNDARY_NOTE
                        )
                    else:
                        try:
                            home_path = Path(expanded).expanduser()
                        except RuntimeError:
                            return ToolResult.error(
                                "Error: Command blocked by safety guard "
                                "(path outside working dir)"
                                + _WORKSPACE_BOUNDARY_NOTE
                            )
                        p = home_path.resolve()
                    # On Linux, resolving /dev/stderr can follow /proc/self/fd/2 to a pipe.
                    if self._is_benign_device_path(expanded):
                        continue
                except Exception:
                    continue

                if self._is_benign_device_path(str(p)):
                    continue

                media_path = get_media_dir().resolve()
                allowed = (
                    is_path_within(p, cwd_path)
                    or is_path_within(p, media_path)
                )
                if not allowed and resolved_workspace is not None:
                    allowed = is_path_within(p, resolved_workspace)
                if not allowed and sandbox_bind_roots:
                    allowed = any(is_path_within(p, root) for root in sandbox_bind_roots)
                if p.is_absolute() and not allowed:
                    return ToolResult.error(
                        "Error: Command blocked by safety guard (path outside working dir)"
                        + _WORKSPACE_BOUNDARY_NOTE
                    )

        return None

    @staticmethod
    def _split_shell_segments(command: str) -> list[str]:
        segments: list[str] = []
        current: list[str] = []
        quote: str | None = None
        escaped = False
        paren_depth = 0
        i = 0

        while i < len(command):
            ch = command[i]

            if escaped:
                current.append(ch)
                escaped = False
                i += 1
                continue

            if ch == "\\" and quote != "'":
                current.append(ch)
                escaped = True
                i += 1
                continue

            if quote is not None:
                current.append(ch)
                if ch == quote:
                    quote = None
                i += 1
                continue

            if ch in {"'", '"', "`"}:
                current.append(ch)
                quote = ch
                i += 1
                continue

            if ch == "(":
                paren_depth += 1
                current.append(ch)
                i += 1
                continue

            if ch == ")" and paren_depth > 0:
                paren_depth -= 1
                current.append(ch)
                i += 1
                continue

            operator_len = 0
            if paren_depth == 0:
                if command.startswith(("&&", "||"), i):
                    operator_len = 2
                elif ch == "&" and not (
                    (i > 0 and command[i - 1] in "<>") or command.startswith("&>", i)
                ):
                    current.append(ch)
                    operator_len = 1
                elif ch in {";", "|", "\n", "\r"}:
                    operator_len = 1

            if operator_len:
                segment = "".join(current).strip()
                if segment:
                    segments.append(segment)
                current = []
                i += operator_len
                continue

            current.append(ch)
            i += 1

        segment = "".join(current).strip()
        if segment:
            segments.append(segment)
        return segments

    @classmethod
    def _is_benign_device_path(cls, path: str) -> bool:
        if path in cls._BENIGN_DEVICE_PATHS:
            return True
        return path.startswith("/dev/fd/")

    @staticmethod
    def _extract_absolute_paths(command: str) -> list[str]:
        win_paths = re.findall(
            r"(?<![A-Za-z])(?:[A-Za-z]:[^\s\"'|><;]*|\\\\[^\s\"'|><;]+(?:\\[^\s\"'|><;]+)*)",
            command
        )
        try:
            lexer = shlex.shlex(command, posix=True, punctuation_chars="();<>|&")
            lexer.whitespace_split = True
            lexer.commenters = ""
            tokens = list(lexer)
        except ValueError:
            tokens = [command]

        paths = [*win_paths]
        seen = set(win_paths)
        for index, token in enumerate(tokens):
            for path in ExecTool._extract_posix_paths_from_token(token):
                if path not in seen:
                    paths.append(path)
                    seen.add(path)
            if index > 0 and tokens[index - 1] in {"-c", "-lc", "--command"}:
                for path in ExecTool._extract_absolute_paths(token):
                    if path not in seen:
                        paths.append(path)
                        seen.add(path)
        return paths

    @staticmethod
    def _extract_posix_paths_from_token(token: str) -> list[str]:
        paths: list[str] = []
        for match in re.finditer(
            r"file://(?:[^/\s\"']+)?(/[^\s\"'<>|;&]*)",
            token,
            flags=re.IGNORECASE,
        ):
            uri_prefix = token[: match.start()]
            raw_path = match.group(1)
            if uri_prefix.count("(") > uri_prefix.count(")"):
                raw_path = raw_path.split(")", 1)[0]
            if uri_prefix.count("{") > uri_prefix.count("}"):
                raw_path = raw_path.split(",", 1)[0].split("}", 1)[0]
            raw_path = raw_path.split("?", 1)[0].split("#", 1)[0]
            if raw_path:
                paths.append(unquote(raw_path))
        boundary_chars = frozenset(" \t\r\n=({,<>|;&\"'")
        i = 0
        while i < len(token):
            is_posix = token[i] == "/"
            home_match = re.match(
                r"~(?:[+-](?:\d+)?|[A-Za-z0-9_.@-]+)?(?=/|:|$)",
                token[i:],
            )
            is_home = home_match is not None
            if not is_posix and not is_home:
                i += 1
                continue

            prefix = token[:i]
            parameter_default = (
                i >= 2 and token[i - 2] == ":" and token[i - 1] in "-+?="
            )
            word_start = max(
                (prefix.rfind(char) for char in " \t\r\n<>|;&"),
                default=-1,
            ) + 1
            word_prefix = prefix[word_start:]
            assignment_component = bool(
                re.fullmatch(
                    r"(?:[A-Za-z_][A-Za-z0-9_]*|--?[A-Za-z0-9_.-]+)="
                    r"(?:[^:=\s]*:)*",
                    word_prefix,
                )
            )
            at_boundary = i == 0 or token[i - 1] in boundary_chars
            if is_home:
                at_boundary = i == 0 or assignment_component
            if not at_boundary and not parameter_default:
                i += 1
                continue

            if re.search(r"[A-Za-z][A-Za-z0-9+.-]*://", word_prefix) or re.match(
                r"(?:[^/:=\s]+@)?[^/:=\s]+:$",
                word_prefix,
            ):
                i += 1
                continue

            assignment_value = assignment_component
            if i == 0 or assignment_value:
                end = len(token)
                if assignment_value:
                    separator = token.find(":", i)
                    if separator >= 0:
                        end = separator
            elif token[i - 1] in {"'", '"'}:
                quote = token[i - 1]
                closing = token.find(quote, i)
                end = len(token) if closing < 0 else closing
            else:
                end_chars = set(" \t\r\n\"'<>|;&")
                if prefix.count("(") > prefix.count(")"):
                    end_chars.add(")")
                if prefix.count("{") > prefix.count("}"):
                    end_chars.update({",", "}"})
                end = i
                while end < len(token) and token[end] not in end_chars:
                    end += 1

            candidate = token[i:end]
            if candidate:
                paths.append(candidate)
            i = max(end, i + 1)
        return paths

    @staticmethod
    def _normalize_bind_roots(paths: list[str] | None) -> list[Path]:
        roots: list[Path] = []
        seen: set[str] = set()
        for raw in paths or []:
            value = str(raw).strip()
            if not value:
                continue
            path = Path(os.path.expandvars(value)).expanduser()
            if not path.is_absolute():
                continue
            with suppress(OSError, RuntimeError, ValueError):
                resolved = path.resolve(strict=False)
                key = os.path.normcase(os.fspath(resolved))
                if key in seen:
                    continue
                seen.add(key)
                roots.append(resolved)
        return roots

    def _active_sandbox_bind_roots(
        self,
        workspace_root: Path | None = None,
    ) -> list[Path]:
        if self.sandbox not in ("bwrap", "seatbelt") or _IS_WINDOWS:
            return []
        roots = [*self.sandbox_ro_binds, *self.sandbox_rw_binds]
        if workspace_root is None:
            return roots
        return [
            root
            for root in roots
            if not is_path_within(workspace_root, root)
        ]
