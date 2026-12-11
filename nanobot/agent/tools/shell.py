from __future__ import annotations

import asyncio
import os
import re
import shlex
import shutil
import sys
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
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
from nanobot.agent.tools.schema import (
    BooleanSchema,
    IntegerSchema,
    StringSchema,
    tool_parameters_schema,
)
from nanobot.agent.tools.shell_config import ExecToolConfig
from nanobot.config.paths import get_media_dir
from nanobot.execution.sandbox import build_sandbox_argv
from nanobot.security.sandbox_launcher import (
    SandboxLauncherError,
    validate_trusted_posix_executable,
)
from nanobot.security.workspace_access import current_scope_allows_loopback, current_tool_workspace
from nanobot.security.workspace_policy import is_path_within

_IS_WINDOWS = sys.platform == "win32"


_WORKSPACE_BOUNDARY_NOTE = (
    "\n\nNote: this is a hard policy boundary, not a transient failure. "
    "Do NOT retry with shell tricks (symlinks, base64 piping, alternative "
    "tools, working_dir overrides). If the user genuinely needs this "
    "resource, tell them you cannot reach it under the current "
    "restrict_to_workspace policy and ask how to proceed."
)


@dataclass(slots=True)
class _PreparedCommand:
    command: str | list[str]
    cwd: str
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
    """Tool to execute shell commands."""
    _scopes = {"core", "subagent"}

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
            session_manager=ctx.exec_session_manager,
            exec_owner_key=ctx.exec_owner_key,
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
        exec_owner_key: Callable[[], str] | None = None,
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
        self.deny_patterns = (deny_patterns or []) + [
            r"\brm\s+-[rf]{1,2}\b",
            r"\bdel\s+/[fq]\b",
            r"\brmdir\s+/s\b",
            r"(?:^|[;&|]\s*)format(?!=)\b",
            r"\b(mkfs|diskpart)\b",
            r"\bdd\s+if=",
            r">\s*/dev/sd",
            r"\b(shutdown|reboot|poweroff)\b",
            r":\(\)\s*\{.*\};\s*:",
            # Block writes to nanobot internal state files (#2989).
            # history.jsonl / .dream_cursor are managed by append_history();
            # direct writes corrupt the cursor format and crash /dream.
            r">>?\s*\S*(?:history\.jsonl|\.dream_cursor)",
            r"\btee\b[^|;&<>]*(?:history\.jsonl|\.dream_cursor)",
            r"\b(?:cp|mv)\b(?:\s+[^\s|;&<>]+)+\s+\S*(?:history\.jsonl|\.dream_cursor)",
            r"\bdd\b[^|;&<>]*\bof=\S*(?:history\.jsonl|\.dream_cursor)",
            r"\bsed\s+-i[^|;&<>]*(?:history\.jsonl|\.dream_cursor)",
        ]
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
        self._session_manager = session_manager or DEFAULT_EXEC_SESSION_MANAGER
        self._exec_owner_key = exec_owner_key or current_request_session_key

    @property
    def name(self) -> str:
        return "exec"

    @property
    def parameters(self) -> dict[str, Any]:
        return _exec_parameters(self._exec_config)

    @property
    def timeout(self) -> int:
        return self._exec_config.max_runtime

    # Kernel device files safe as stdio redirect targets (#3599).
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
        """Return the complete result for a trusted user shell command, without an agent observer."""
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
                # start() registers the launch before yielding, so owner cleanup
                # either sees it or has already revoked this registry's key.
                owner_session_key=self._exec_owner_key(),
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
            # Only an OS rejection of the actual launcher is attributable here.
            # A command's nonzero exit or stderr is not proof of a sandbox fault.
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
        # Prevent an LLM-supplied working_dir from escaping the configured
        # workspace when restrict_to_workspace is enabled (#2826). Without
        # this, a caller can pass working_dir="/etc" and then all absolute
        # paths under /etc would pass the _guard_command check that anchors
        # on cwd.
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

        # Full access is an explicit trust decision. Keep the application-level
        # command guard aligned with the selected access mode instead of
        # continuing to block commands after workspace restriction is disabled.
        if access.restrict_to_workspace:
            guard_error = self._guard_command(
                shlex.join(command) if isinstance(command, list) else command,
                cwd,
                restrict_to_workspace=True,
                workspace_root=workspace_root,
            )
            if guard_error:
                return guard_error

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

        shell_writable_roots = tuple(
            Path(p) for p in (workspace_root, cwd) if p
        ) + tuple(self.sandbox_rw_binds)
        shell_program, shell_error = self._resolve_shell(
            shell, writable_roots=shell_writable_roots,
        )
        if shell_error:
            return shell_error

        if self.sandbox:
            if _IS_WINDOWS:
                logger.warning(
                    "Sandbox '{}' is not supported on Windows; running unsandboxed",
                    self.sandbox,
                )
            else:
                # The host launches the sandbox, not a caller-selected shell.
                # Shell selection, profiles and PATH setup run after confinement.
                if isinstance(command, list):
                    payload = shlex.join(command)
                else:
                    interpreter = shell_program or shutil.which("bash", path=os.defpath) or "/bin/bash"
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
            cwd=cwd,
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
    def _resolve_shell(
        shell: str | None,
        *,
        writable_roots: tuple[Path, ...] = (),
    ) -> tuple[str | None, str | None]:
        if not shell:
            return None, None
        if "\0" in shell or "\n" in shell or "\r" in shell:
            return None, ToolResult.error("Error: shell contains invalid characters")
        if _IS_WINDOWS:
            win_allowed = {"powershell", "powershell.exe", "pwsh", "pwsh.exe", "cmd", "cmd.exe"}
            if "/" in shell or "\\" in shell or ":" in shell or Path(shell).expanduser().is_absolute():
                return None, ToolResult.error(
                    "Error: shell must be a bare shell name (powershell, pwsh, cmd)"
                )
            lower = shell.lower()
            if lower not in win_allowed:
                return None, ToolResult.error(
                    f"Error: unsupported shell {shell!r}. "
                    "Allowed: powershell, pwsh, cmd"
                )
            sr = os.environ.get("SYSTEMROOT", r"C:\Windows")
            sys32 = os.path.join(sr, "System32")
            winps = os.path.join(sys32, "WindowsPowerShell", "v1.0")
            if lower in ("cmd", "cmd.exe"):
                comspec = os.environ.get("COMSPEC", "")
                if comspec and Path(comspec).is_file() and is_path_within(comspec, sr):
                    return comspec, None
                resolved = shutil.which("cmd.exe", path=sys32)
                if not resolved:
                    return None, ToolResult.error(f"Error: shell not found: {shell}")
                return resolved, None
            if lower in ("powershell", "powershell.exe"):
                resolved = shutil.which("powershell.exe", path=f"{winps}{os.pathsep}{sys32}")
                if not resolved:
                    return None, ToolResult.error(f"Error: shell not found: {shell}")
                return resolved, None
            # pwsh / pwsh.exe: prefer standard Program Files installations, then PATH
            # while rejecting anything inside agent-writable roots or temporary dirs.
            program_roots = [
                os.path.join(base, "PowerShell", "7")
                for key in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)")
                if (base := os.environ.get(key))
            ]
            resolved = (
                shutil.which("pwsh.exe", path=os.pathsep.join(program_roots))
                if program_roots
                else None
            )
            if not resolved:
                candidate = shutil.which("pwsh.exe")
                untrusted_roots = [
                    *writable_roots,
                    *(Path(v) for k in ("TEMP", "TMP") if (v := os.environ.get(k))),
                ]
                if candidate and not any(is_path_within(candidate, root) for root in untrusted_roots):
                    resolved = candidate
            if not resolved:
                return None, ToolResult.error(f"Error: shell not found: {shell}")
            return resolved, None
        allowed = {"sh", "bash", "zsh"}
        path = Path(shell).expanduser()
        if path.is_absolute():
            if path.name not in allowed:
                return None, ToolResult.error(f"Error: unsupported shell {shell!r}. Allowed: bash, sh, zsh")
            try:
                validated = validate_trusted_posix_executable(path, writable_roots=writable_roots)
            except SandboxLauncherError as exc:
                return None, ToolResult.error(f"Error: untrusted shell path {shell!r} ({exc.reason})")
            return str(validated), None
        if "/" in shell or "\\" in shell:
            return None, ToolResult.error("Error: shell must be a bare shell name or trusted system shell path")
        if shell not in allowed:
            return None, ToolResult.error(f"Error: unsupported shell {shell!r}. Allowed: bash, sh, zsh")
        resolved = shutil.which(shell, path=os.defpath)
        if not resolved:
            candidate = shutil.which(shell)
            if candidate:
                try:
                    resolved = str(
                        validate_trusted_posix_executable(
                            Path(candidate), writable_roots=writable_roots,
                        )
                    )
                except SandboxLauncherError:
                    resolved = None
        if not resolved:
            return None, ToolResult.error(f"Error: shell not found: {shell}")
        return resolved, None

    def _build_env(self) -> dict[str, str]:
        """Use platform defaults plus explicitly allowed environment keys.

        Unix defaults include HOME, LANG, TERM and PYTHONUNBUFFERED; Windows
        keeps a curated set of host variables. ``allowed_env_keys`` opts in to
        forwarding additional values, including secrets. A requested login
        shell may also load environment from the user's profile.
        """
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

    def _guard_command(
        self,
        command: str,
        cwd: str,
        *,
        restrict_to_workspace: bool | None = None,
        workspace_root: str | None = None,
    ) -> str | None:
        cmd = command.strip()
        lower = cmd.lower()

        # allow_patterns take priority over deny_patterns so that users can
        # exempt specific commands (e.g. "rm -rf" inside a build directory)
        # from the hardcoded deny list via configuration. A chained command is
        # only explicitly allowed when every top-level shell segment matches.
        segments = self._split_shell_segments(lower)
        explicitly_allowed = bool(self.allow_patterns) and bool(segments) and all(
            any(re.fullmatch(pattern, segment) for pattern in self.allow_patterns)
            for segment in segments
        )
        if not explicitly_allowed:
            for pattern in self.deny_patterns:
                if re.search(pattern, lower):
                    return ToolResult.error("Error: Command blocked by deny pattern filter")

            if self.allow_patterns:
                return ToolResult.error("Error: Command blocked by allowlist filter (not in allowlist)")

        from nanobot.security.network import contains_internal_url
        if contains_internal_url(
            cmd,
            allow_loopback=current_scope_allows_loopback(
                enabled=self.webui_allow_local_service_access,
            ),
        ):
            # The runner turns this marker into a non-retryable security hint.
            return ToolResult.error("Error: Command blocked by safety guard (internal/private URL detected)")

        should_restrict = self.restrict_to_workspace if restrict_to_workspace is None else restrict_to_workspace
        if should_restrict:
            if self._has_parent_traversal(cmd):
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
            child_env = self._build_env()
            child_env.setdefault("PWD", str(cwd_path))

            cd_error = self._check_directory_change_guard(
                cmd, cwd, cwd_path, resolved_workspace, sandbox_bind_roots, child_env,
            )
            if cd_error:
                return cd_error

            for raw in self._extract_absolute_paths(cmd):
                try:
                    raw_stripped = raw.strip()
                    if self._contains_env_var_ref(raw_stripped):
                        expanded = self._expand_env_path(raw_stripped, child_env)
                        if expanded is None:
                            return ToolResult.error(
                                "Error: Command blocked by safety guard "
                                "(unresolved environment variable path)"
                                + _WORKSPACE_BOUNDARY_NOTE
                            )
                    else:
                        expanded = os.path.expandvars(raw_stripped)

                    # Windows single-backslash drive-root-relative paths (e.g. \Windows\win.ini).
                    if expanded.startswith("\\") and not expanded.startswith("\\\\"):
                        drive = getattr(cwd_path, "drive", "")
                        if not drive and re.match(r"^[A-Za-z]:", cwd):
                            drive = cwd[:2]
                        if drive:
                            expanded = f"{drive}{expanded}"
                        else:
                            return ToolResult.error(
                                "Error: Command blocked by safety guard "
                                "(path outside working dir)"
                                + _WORKSPACE_BOUNDARY_NOTE
                            )

                    # Python's expanduser() intentionally does not implement
                    # shell directory-stack forms. ``~+`` is the active cwd,
                    # while ``~-`` and indexed forms can resolve outside it;
                    # normalize the former and fail closed on the latter.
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
                    # Match against the un-resolved path first.  On Linux,
                    # /dev/stderr is a symlink to /proc/self/fd/2 and
                    # ``Path.resolve()`` would mask the device-file intent.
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
                is_windows_abs = bool(re.match(r"^(?:[A-Za-z]:[\\/]|\\\\)", expanded))
                if (p.is_absolute() or is_windows_abs) and not allowed:
                    return ToolResult.error(
                        "Error: Command blocked by safety guard (path outside working dir)"
                        + _WORKSPACE_BOUNDARY_NOTE
                    )

        return None

    @staticmethod
    def _split_shell_segments(command: str) -> list[str]:
        """Split shell commands on top-level chaining operators."""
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
                # A newline separates commands just like ";" does, so a payload
                # smuggled onto its own line must be checked on its own too.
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
        """Return True for kernel device files that should never be workspace-blocked."""
        if path in cls._BENIGN_DEVICE_PATHS:
            return True
        return path.startswith("/dev/fd/")

    _NESTED_CMD_FLAGS = frozenset({"-c", "-lc", "-command", "--command", "/c"})
    _SHELL_INTERPRETERS = frozenset({
        "sh", "bash", "zsh", "dash", "ksh", "ash", "cmd", "powershell", "pwsh",
    })
    _CMD_BOUNDARY_OPS = frozenset({";", ";;", "&&", "||", "|", "|&", "&", "(", "{"})
    _CMD_PREFIX_KEYWORDS = frozenset({
        "if", "then", "elif", "else", "do", "while", "until",
        "!", "time", "builtin", "command", "env", "nohup", "exec", "(", "{",
    })
    _CD_STOP_OPS = frozenset({
        "<", ">", ">>", "2>", "2>&1", "1>", "&>",
        "|", "|&", "&", "&&", "||", ";", ";;", ")", "}",
    })
    _WINDOWS_ROOT_DIRS = frozenset({
        "windows", "users", "program files", "program files (x86)",
        "programdata", "temp", "perflogs", "recovery", "boot", "inetpub",
    })
    _SINGLE_CHAR_ESCAPES = frozenset("abBdDfFnNrRsStTvVwWxXuU0123456789AzZ")
    _REGEX_SEARCH_COMMANDS = frozenset({"rg", "grep", "egrep", "fgrep"})
    _REGEX_PATTERN_FLAGS = frozenset({"-e", "--regexp"})
    _REGEX_VALUE_FLAGS = frozenset({
        "-f", "--file", "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not",
        "-A", "-B", "-C", "--after-context", "--before-context", "--context",
        "-m", "--max-count", "--max-depth", "-j", "--threads", "--engine",
        "--sort", "--sortr", "--color", "--colors", "--encoding",
        "--replace", "--pre", "--pre-glob", "--path-separator",
        "--max-columns", "--max-filesize",
    })
    _ENV_VAR_TOKEN_RE = re.compile(
        r"\$\{[Ee][Nn][Vv]:([A-Za-z_][A-Za-z0-9_]*)\}"
        r"|\$[Ee][Nn][Vv]:([A-Za-z_][A-Za-z0-9_]*)"
        r"|\$\{([A-Za-z_][A-Za-z0-9_]*)\}"
        r"|\$([A-Za-z_][A-Za-z0-9_]*)"
        r"|%([A-Za-z_][A-Za-z0-9_]*)%"
    )
    _ENV_VAR_PATH_START_RE = re.compile(
        r"^(?:"
        r"\$\{[Ee][Nn][Vv]:[A-Za-z_][A-Za-z0-9_]*\}"
        r"|\$[Ee][Nn][Vv]:[A-Za-z_][A-Za-z0-9_]*"
        r"|\$\{[A-Za-z_][A-Za-z0-9_]*\}"
        r"|\$[A-Za-z_][A-Za-z0-9_]*"
        r"|%[A-Za-z_][A-Za-z0-9_]*%"
        r")[/\\]"
    )
    _WIN_DRIVE_ROOT_REL_MULTI_RE = re.compile(
        r"^\\[^\\\s*?<>|\"'()\[\]{}^$+]+(?:\\[^\\\s*?<>|\"'()\[\]{}^$+]*)+$"
    )
    _WIN_DRIVE_ROOT_REL_SINGLE_RE = re.compile(
        r"^\\[^\\\s*?<>|\"'()\[\]{}^$+]{2,}$"
    )

    @staticmethod
    def _is_newline_token(token: str) -> bool:
        return bool(token) and token.strip("\n") == ""

    @staticmethod
    def _tokenize_shell(
        command: str,
        *,
        posix: bool,
        preserve_newlines: bool = False,
    ) -> list[str]:
        try:
            punct = "();<>|&\n" if preserve_newlines else "();<>|&"
            lexer = shlex.shlex(command, posix=posix, punctuation_chars=punct)
            if preserve_newlines:
                lexer.whitespace = " \t\r"
            lexer.whitespace_split = True
            lexer.commenters = ""
            return list(lexer)
        except ValueError:
            return [command]

    @classmethod
    def _is_windows_drive_root_relative(cls, cand: str, *, raw_token: str) -> bool:
        if not cand.startswith("\\") or cand.startswith("\\\\"):
            return False
        if cand == "\\":
            return raw_token == "\\"
        # Exclude regex word/string boundary anchors like \bfoo\b, \bmain\b, \Afoo\Z.
        if re.fullmatch(r"\\[AbB][^\\]+\\[bBZ]", cand):
            return False
        parts = [part for part in cand[1:].split("\\") if part]
        if not parts:
            return False
        if len(parts) >= 2:
            if not cls._WIN_DRIVE_ROOT_REL_MULTI_RE.fullmatch(cand):
                return False
            # Exclude pure regex/string escape chains like \d\w, \s\d, \r\n.
            if all(len(part) == 1 and part in cls._SINGLE_CHAR_ESCAPES for part in parts):
                return False
            # Exclude string/escape literals ending with a single-char escape
            # like "\nhello\n" or "\thello\n" unless rooted at a known Windows directory.
            if (
                len(parts[-1]) == 1
                and parts[-1] in cls._SINGLE_CHAR_ESCAPES
                and parts[0].lower() not in cls._WINDOWS_ROOT_DIRS
            ):
                return False
            return True
        part = parts[0]
        if not cls._WIN_DRIVE_ROOT_REL_SINGLE_RE.fullmatch(f"\\{part}"):
            return False
        if cand.endswith("\\") or part.lower() in cls._WINDOWS_ROOT_DIRS:
            return True
        return "." in part and not part.endswith(".")

    @staticmethod
    def _command_basename(token: str) -> str:
        base = token.replace("\\", "/").rsplit("/", 1)[-1].lower()
        return base[:-4] if base.endswith(".exe") else base

    @classmethod
    def _regex_pattern_token_indices(cls, tokens: list[str]) -> set[int]:
        """Return token indices holding regex pattern arguments for rg/grep commands."""
        pattern_indices: set[int] = set()
        expect_cmd = True
        in_search = False
        has_explicit_pattern = False
        seen_positional_pattern = False
        end_of_opts = False
        next_is_pattern = False
        skip_next_value = False

        for idx, raw_tok in enumerate(tokens):
            if raw_tok in cls._CMD_BOUNDARY_OPS or cls._is_newline_token(raw_tok):
                expect_cmd = True
                in_search = False
                next_is_pattern = False
                skip_next_value = False
                continue

            if expect_cmd:
                tok, quote = cls._strip_outer_quotes(raw_tok)
                if quote is None and (
                    tok.lower() in cls._CMD_PREFIX_KEYWORDS
                    or re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", tok)
                ):
                    continue
                expect_cmd = False
                in_search = cls._command_basename(tok) in cls._REGEX_SEARCH_COMMANDS
                has_explicit_pattern = False
                seen_positional_pattern = False
                end_of_opts = False
                next_is_pattern = False
                skip_next_value = False
                continue

            if not in_search:
                continue

            if next_is_pattern:
                pattern_indices.add(idx)
                has_explicit_pattern = True
                next_is_pattern = False
                continue
            if skip_next_value:
                skip_next_value = False
                continue

            if raw_tok in cls._CD_STOP_OPS:
                in_search = False
                continue

            tok, quote = cls._strip_outer_quotes(raw_tok)
            if not end_of_opts and quote is None:
                if tok == "--":
                    end_of_opts = True
                    continue
                if tok in cls._REGEX_PATTERN_FLAGS:
                    next_is_pattern = True
                    continue
                if tok.startswith(("--regexp=", "-e=")):
                    pattern_indices.add(idx)
                    has_explicit_pattern = True
                    continue
                if tok in cls._REGEX_VALUE_FLAGS:
                    if tok in {"-f", "--file"}:
                        has_explicit_pattern = True
                    skip_next_value = True
                    continue
                if tok in {"--files", "--file"} or tok.startswith("--file="):
                    has_explicit_pattern = True
                    continue
                if tok.startswith("-") and tok != "-":
                    continue

            if not has_explicit_pattern and not seen_positional_pattern:
                pattern_indices.add(idx)
                seen_positional_pattern = True

        return pattern_indices

    @staticmethod
    def _strip_outer_quotes(token: str) -> tuple[str, str | None]:
        if len(token) >= 2 and token[0] == token[-1] and token[0] in {"'", '"'}:
            return token[1:-1], token[0]
        return token, None

    @classmethod
    def _contains_env_var_ref(cls, text: str) -> bool:
        return cls._ENV_VAR_TOKEN_RE.search(text) is not None

    @classmethod
    def _expand_env_path(cls, raw: str, env: dict[str, str]) -> str | None:
        upper_env = {key.upper(): value for key, value in env.items()}
        missing = False

        def replace(match: re.Match[str]) -> str:
            nonlocal missing
            ps_braced, ps_plain, posix_braced, posix_plain, win_pct = match.groups()
            if ps_braced or ps_plain or win_pct:
                name = (ps_braced or ps_plain or win_pct).upper()
                val = upper_env.get(name, "")
            else:
                name = posix_braced or posix_plain
                val = env.get(name, "")
                if not val and _IS_WINDOWS:
                    val = upper_env.get(name.upper(), "")
            if not val:
                missing = True
                return ""
            return val

        expanded = cls._ENV_VAR_TOKEN_RE.sub(replace, raw)
        return None if missing else expanded

    @classmethod
    def _is_parent_traversal_token(cls, token: str) -> bool:
        unquoted, _ = cls._strip_outer_quotes(token.strip())
        candidates = [unquoted]
        assign = re.match(
            r"^(?:--?[A-Za-z0-9_.-]+|[A-Za-z_][A-Za-z0-9_]*)=(.+)$",
            unquoted,
        )
        if assign:
            rhs, _ = cls._strip_outer_quotes(assign.group(1))
            candidates.append(rhs)
        for cand in candidates:
            cleaned = cand.lstrip("<>")
            if (
                cleaned == ".."
                or cleaned.endswith("/..")
                or cleaned.endswith("\\..")
                or "../" in cleaned
                or "..\\" in cleaned
            ):
                return True
        return False

    @classmethod
    def _has_parent_traversal(cls, command: str) -> bool:
        if "..\\" in command or "../" in command:
            return True
        for posix in (True, False):
            tokens = cls._tokenize_shell(command, posix=posix)
            for index, token in enumerate(tokens):
                if cls._is_parent_traversal_token(token):
                    return True
                if index > 0 and tokens[index - 1].lower() in cls._NESTED_CMD_FLAGS:
                    nested, _ = cls._strip_outer_quotes(token)
                    if nested != command and cls._has_parent_traversal(nested):
                        return True
        return False

    def _check_directory_change_guard(
        self,
        command: str,
        cwd: str,
        cwd_path: Path,
        resolved_workspace: Path | None,
        sandbox_bind_roots: list[Path],
        env: dict[str, str],
    ) -> str | None:
        boundary_err = ToolResult.error(
            "Error: Command blocked by safety guard (path outside working dir)"
            + _WORKSPACE_BOUNDARY_NOTE
        )
        tokens = self._tokenize_shell(command, posix=False, preserve_newlines=True)
        expect_cmd = True
        active_cmd = ""
        idx = 0
        while idx < len(tokens):
            raw_tok = tokens[idx]
            if raw_tok in self._CMD_BOUNDARY_OPS or self._is_newline_token(raw_tok):
                expect_cmd = True
                active_cmd = ""
                idx += 1
                continue

            # Recurse into nested shell/PowerShell/cmd strings such as
            # `sh -c "cd"`, `powershell -Command "cd"`, or `cmd /c "cd"`.
            # Do not parse non-shell `-c` payloads (such as `python -c "def f(x: int): ..."`)
            # as shell directory changes.
            if (
                idx > 0
                and active_cmd in self._SHELL_INTERPRETERS
                and tokens[idx - 1].lower() in self._NESTED_CMD_FLAGS
            ):
                nested, quote = self._strip_outer_quotes(raw_tok)
                if quote is not None:
                    if nested != command:
                        nested_err = self._check_directory_change_guard(
                            nested, cwd, cwd_path, resolved_workspace, sandbox_bind_roots, env,
                        )
                        if nested_err:
                            return nested_err
                    idx += 1
                    continue
                expect_cmd = True

            if not expect_cmd:
                idx += 1
                continue

            cmd_word, cmd_quote = self._strip_outer_quotes(raw_tok)
            if cmd_quote is None and (
                cmd_word.lower() in self._CMD_PREFIX_KEYWORDS
                or re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", cmd_word)
            ):
                idx += 1
                continue

            expect_cmd = False
            active_cmd = self._command_basename(cmd_word)

            # Standalone Windows drive-switch command (e.g. `D:` or `Z:`)
            if cmd_quote is None and re.fullmatch(r"[A-Za-z]:", cmd_word):
                current_drive = getattr(cwd_path, "drive", "")
                if not current_drive and re.match(r"^[A-Za-z]:", cwd):
                    current_drive = cwd[:2]
                if not current_drive or cmd_word.upper() != current_drive.upper():
                    return boundary_err
                idx += 1
                continue

            if cmd_word.lower() not in {"cd", "chdir", "set-location", "sl", "pushd"}:
                idx += 1
                continue

            target_raw: str | None = None
            target_quote: str | None = None
            end_of_opts = False
            for raw_arg in tokens[idx + 1:]:
                if raw_arg in self._CD_STOP_OPS or self._is_newline_token(raw_arg):
                    break
                arg, quote = self._strip_outer_quotes(raw_arg)
                if not end_of_opts and quote is None:
                    lower_arg = arg.lower()
                    if arg == "--":
                        end_of_opts = True
                        continue
                    if lower_arg in {"-l", "-p", "-e", "-@", "/d", "-path", "-literalpath", "-passthru"}:
                        continue
                target_raw = arg
                target_quote = quote
                break

            if not target_raw:
                return boundary_err
            if target_raw == "-" or re.match(r"^~(?:-|[+-]\d+)(?:[/\\]|$)", target_raw):
                return boundary_err

            expanded_target = target_raw
            if self._contains_env_var_ref(target_raw) and not (
                target_quote == "'" and not target_raw.startswith("%")
            ):
                resolved_env = self._expand_env_path(target_raw, env)
                if resolved_env is None:
                    return boundary_err
                expanded_target = resolved_env

            if re.fullmatch(r"[A-Za-z]:", expanded_target):
                expanded_target = f"{expanded_target}\\"

            if expanded_target.startswith("\\") and not expanded_target.startswith("\\\\"):
                drive = getattr(cwd_path, "drive", "")
                if not drive and re.match(r"^[A-Za-z]:", cwd):
                    drive = cwd[:2]
                if not drive:
                    return boundary_err
                expanded_target = f"{drive}{expanded_target}"

            try:
                if expanded_target == "~+":
                    dest = cwd_path
                elif expanded_target.startswith("~+/"):
                    dest = (cwd_path / expanded_target[3:]).resolve()
                else:
                    candidate_dest = Path(expanded_target).expanduser()
                    dest = (
                        candidate_dest.resolve()
                        if candidate_dest.is_absolute()
                        else (cwd_path / candidate_dest).resolve()
                    )
            except Exception:
                return boundary_err

            allowed = is_path_within(dest, cwd_path)
            if not allowed and resolved_workspace is not None:
                allowed = is_path_within(dest, resolved_workspace)
            if not allowed and sandbox_bind_roots:
                allowed = any(is_path_within(dest, root) for root in sandbox_bind_roots)
            if not allowed:
                return boundary_err

            idx += 1

        return None

    @classmethod
    def _extract_windows_and_env_paths_from_token(
        cls,
        raw_token: str,
        *,
        allow_drive_root_rel: bool = True,
    ) -> list[str]:
        """Extract Windows paths (including quoted spaces & drive-root) and env-var paths."""
        results: list[str] = []
        val, outer_quote = cls._strip_outer_quotes(raw_token)
        candidates: list[tuple[str, str | None]] = [(val, outer_quote)]

        # Also inspect RHS of flag/env assignments such as `--out="C:\a b\c.txt"`.
        if outer_quote is None:
            assign = re.match(
                r"^(?:--?[A-Za-z0-9_.-]+|[A-Za-z_][A-Za-z0-9_]*)=(.+)$",
                val,
            )
            if assign:
                rhs, rhs_quote = cls._strip_outer_quotes(assign.group(1))
                candidates.append((rhs, rhs_quote))

        for cand, quote in candidates:
            if not cand:
                continue
            # Windows drive-letter path (e.g. C:\work secrets\key.txt, E:\, C:/Windows/System32)
            if re.match(r"^[A-Za-z]:[\\/]", cand):
                results.append(cand)
                continue
            # Windows UNC path (e.g. \\server\share\file.txt)
            if cand.startswith("\\\\") and len(cand) > 2:
                results.append(cand)
                continue
            # Embedded Windows drive/UNC path inside delimiters like `{C:\a\b}` or `file:///C:/a`
            for match in re.finditer(
                r"(?<![A-Za-z])(?:[A-Za-z]:[\\/][^\s\"'|><;{}()]*|\\\\[^\s\"'|><;{}()]+(?:\\[^\s\"'|><;{}()]+)*)",
                cand,
            ):
                results.append(match.group(0))
            # Windows single-backslash drive-root-relative path (e.g. \Windows\win.ini)
            if allow_drive_root_rel and cls._is_windows_drive_root_relative(
                cand, raw_token=raw_token,
            ):
                results.append(cand)
                continue
            # Env-var-prefixed path tokens ($VAR/..., ${VAR}/..., %VAR%\..., $env:VAR\...)
            if cls._ENV_VAR_PATH_START_RE.match(cand):
                if quote == "'" and not cand.startswith("%"):
                    continue
                results.append(cand)
                continue
            # Embedded env-var path inside a larger unquoted/double-quoted expression
            if quote != "'":
                for match in re.finditer(
                    r"(?:(?<=^)|(?<=[\s=({,<>|;&\"']))"
                    r"(?:\$\{[Ee][Nn][Vv]:[A-Za-z_][A-Za-z0-9_]*\}"
                    r"|\$[Ee][Nn][Vv]:[A-Za-z_][A-Za-z0-9_]*"
                    r"|\$\{[A-Za-z_][A-Za-z0-9_]*\}"
                    r"|\$[A-Za-z_][A-Za-z0-9_]*"
                    r"|%[A-Za-z_][A-Za-z0-9_]*%)"
                    r"[/\\][^\s\"'<>|;&)]*",
                    cand,
                ):
                    results.append(match.group(0))
            elif "%" in cand:
                for match in re.finditer(r"%[A-Za-z_][A-Za-z0-9_]*%[/\\][^\s\"'<>|;&)]*", cand):
                    results.append(match.group(0))
        return results

    @staticmethod
    def _extract_absolute_paths(command: str) -> list[str]:
        paths: list[str] = []
        seen: set[str] = set()

        def add(candidate: str) -> None:
            if candidate and candidate not in seen:
                paths.append(candidate)
                seen.add(candidate)

        # Windows-aware tokenization (`posix=False`) preserves backslashes and
        # spaces inside quoted Windows paths such as `"C:\work secrets\key.txt"`.
        try:
            win_lexer = shlex.shlex(command, posix=False, punctuation_chars="();<>|&\n")
            win_lexer.whitespace = " \t\r"
            win_lexer.whitespace_split = True
            win_lexer.commenters = ""
            win_tokens = list(win_lexer)
            win_malformed = False
        except ValueError:
            win_tokens = [command]
            win_malformed = True

        if win_malformed:
            # Fail closed on malformed quotes via raw scan.
            for match in re.findall(
                r"(?<![A-Za-z])(?:[A-Za-z]:[\\/][^\s\"'|><;]*|\\\\[^\s\"'|><;]+(?:\\[^\s\"'|><;]+)*)",
                command,
            ):
                add(match)
            for match in re.findall(
                r"(?:(?<=^)|(?<=[\s\"'=<>|;&]))"
                r"(?:\\[^\\\s*?<>|\"'()\[\]{}^$+]+(?:\\[^\\\s*?<>|\"'()\[\]{}^$+]*)+"
                r"|(?:\$\{[Ee][Nn][Vv]:[A-Za-z_][A-Za-z0-9_]*\}|\$[Ee][Nn][Vv]:[A-Za-z_][A-Za-z0-9_]*"
                r"|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)[/\\][^\s\"'<>|;&)]*)",
                command,
            ):
                if match.startswith("\\") and not ExecTool._is_windows_drive_root_relative(
                    match, raw_token=match,
                ):
                    continue
                add(match)
        else:
            pattern_indices = ExecTool._regex_pattern_token_indices(win_tokens)
            for index, token in enumerate(win_tokens):
                for path in ExecTool._extract_windows_and_env_paths_from_token(
                    token, allow_drive_root_rel=(index not in pattern_indices),
                ):
                    add(path)
                if index > 0 and win_tokens[index - 1].lower() in ExecTool._NESTED_CMD_FLAGS:
                    nested, _ = ExecTool._strip_outer_quotes(token)
                    if nested != command:
                        for path in ExecTool._extract_absolute_paths(nested):
                            add(path)

        tokens = ExecTool._tokenize_shell(command, posix=True)
        for index, token in enumerate(tokens):
            for path in ExecTool._extract_posix_paths_from_token(token):
                add(path)
            if index > 0 and tokens[index - 1].lower() in ExecTool._NESTED_CMD_FLAGS:
                if token != command:
                    for path in ExecTool._extract_absolute_paths(token):
                        add(path)
        return paths

    @staticmethod
    def _extract_posix_paths_from_token(token: str) -> list[str]:
        """Extract local POSIX/home paths from one shell-decoded token.

        ``shlex`` separates real grouping/redirection operators while preserving
        parentheses and spaces that were quoted or escaped as part of a path.
        Embedded scripts (for example ``sh -c \"cat /tmp/x\"``) still need a
        small boundary scan. Colons are not general boundaries: treating them
        as such misclassifies URLs, ``host:/remote`` and ``C:/Windows``. They
        are considered only inside a syntactically valid assignment, where
        shells expand each colon-delimited tilde component.
        """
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
                decoded = unquote(raw_path)
                if re.match(r"^/[A-Za-z]:/", decoded):
                    decoded = decoded[1:]
                paths.append(decoded)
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
                # A shell word beginning with ``~`` is a separate shlex token.
                # Mid-token expansion is valid only after ``=`` or a colon in
                # an assignment. This avoids PromQL/Loki ``=~`` and ``|~``
                # match operators while covering PATH-like values.
                at_boundary = i == 0 or assignment_component
            if not at_boundary and not parameter_default:
                i += 1
                continue

            if re.search(r"[A-Za-z][A-Za-z0-9+.-]*://", word_prefix) or re.match(
                r"(?:[^/:=\s]+@)?[^/:=\s]+:$",
                word_prefix,
            ):
                # HTTP-style URL path/query fragments and scp-style remote paths
                # are not local filesystem references. ``file://`` paths were
                # decoded above. Windows drive paths are already captured by the
                # platform-specific expression above.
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
