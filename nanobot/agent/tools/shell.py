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
from nanobot.security.sandbox_launcher import SandboxLauncherError
from nanobot.security.workspace_access import current_scope_allows_loopback, current_tool_workspace
from nanobot.security.workspace_policy import is_path_within

_IS_WINDOWS = sys.platform == "win32"
_UNIX_EXEC_PATH = "/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin"
_WORKSPACE_BOUNDARY_NOTE = ("\n\nNote: this is a hard policy boundary, not a transient failure. "
    "Do NOT retry with shell tricks (symlinks, base64 piping, alternative "
    "tools, working_dir overrides). If the user genuinely needs this "
    "resource, tell them you cannot reach it under the current "
    "restrict_to_workspace policy and ask how to proceed.")

@dataclass(slots=True)
class _PreparedCommand:
    command: str | list[str]
    cwd: str
    env: dict[str, str]
    timeout: int | None
    shell_program: str | None
    login: bool

class ExecTool(Tool):
    _scopes = {"core"}
    config_key = "exec"

    @classmethod
    def config_cls(cls): return ExecToolConfig

    @classmethod
    def enabled(cls, ctx: ToolContext) -> bool: return ctx.config.exec.enable

    @classmethod
    def create(cls, ctx: ToolContext) -> Tool:
        cfg = ctx.config.exec
        return cls(working_dir=ctx.workspace, max_runtime=cfg.max_runtime, max_runtime_limit=cfg.max_runtime_limit,
            idle_timeout=cfg.idle_timeout, idle_action=cfg.idle_action,
            restrict_to_workspace=ctx.config.restrict_to_workspace,
            webui_allow_local_service_access=ctx.config.webui_allow_local_service_access, sandbox=cfg.sandbox,
            sandbox_launcher=cfg.sandbox_launcher, path_prepend=cfg.path_prepend, path_append=cfg.path_append,
            sandbox_ro_binds=cfg.sandbox_ro_binds, sandbox_rw_binds=cfg.sandbox_rw_binds,
            allowed_env_keys=cfg.allowed_env_keys, allow_patterns=cfg.allow_patterns, deny_patterns=cfg.deny_patterns,
            session_manager=ctx.exec_session_manager)

    def __init__(self, timeout: int | None = None, working_dir: str | None = None,
        deny_patterns: list[str] | None = None, allow_patterns: list[str] | None = None,
        restrict_to_workspace: bool = False, webui_allow_local_service_access: bool = True,
        sandbox: str = "", path_prepend: str = "", path_append: str = "",
        sandbox_ro_binds: list[str] | None = None, sandbox_rw_binds: list[str] | None = None,
        allowed_env_keys: list[str] | None = None, session_manager: ExecSessionManager | None = None, *,
        max_runtime: int | None = None, max_runtime_limit: int | None = None, idle_timeout: int = 300,
        idle_action: Literal["report", "terminate"] = "report", sandbox_launcher: str = ""):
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
        self.webui_allow_local_service_access = webui_allow_local_service_access
        self.path_prepend = path_prepend
        self.path_append = path_append
        self.sandbox_ro_binds = self._normalize_bind_roots(sandbox_ro_binds)
        self.sandbox_rw_binds = self._normalize_bind_roots(sandbox_rw_binds)
        self.allowed_env_keys = allowed_env_keys or []
        self._session_manager = session_manager or DEFAULT_EXEC_SESSION_MANAGER

    @property
    def name(self) -> str: return "exec"

    @property
    def parameters(self) -> dict[str, Any]:
        cfg = self._exec_config
        return tool_parameters_schema(command=StringSchema("The shell command to execute"),
            cmd=StringSchema("Compatibility alias for command"),
            working_dir=StringSchema("Optional working directory for the command"),
            workdir=StringSchema("Compatibility alias for working_dir"),
            max_runtime=IntegerSchema(description=("Hard runtime budget in seconds. Omit for the configured default " f"({'unlimited' if cfg.max_runtime == 0 else str(cfg.max_runtime) + 's'}). " f"Explicit requests must not exceed {cfg.max_runtime_limit}s. Output does not extend the budget."),
            minimum=1, maximum=cfg.max_runtime_limit),
            timeout=IntegerSchema(description="Compatibility alias for max_runtime; cannot be combined with it.",
            minimum=1, maximum=cfg.max_runtime_limit),
            shell=StringSchema("Shell override; omit for PowerShell, or pass 'cmd' for cmd.exe." if _IS_WINDOWS else "Shell override; omit for bash, or pass 'sh' or 'zsh'.",
            nullable=True), login=BooleanSchema(description="Run bash/zsh as a login shell.", default=False,
            nullable=True),
            yield_time_ms=IntegerSchema(description="Return after this many milliseconds if still running (default 1000, max 30000); execution continues.",
            minimum=0, maximum=MAX_YIELD_MS, nullable=True),
            max_output_chars=IntegerSchema(description="Session output limit in characters (default 10000, max 50000).",
            minimum=1000, maximum=MAX_OUTPUT_CHARS, nullable=True),
            max_output_tokens=IntegerSchema(description="Compatibility alias for max_output_chars.", minimum=1000,
            maximum=MAX_OUTPUT_CHARS, nullable=True))

    @property
    def timeout(self) -> int: return self._exec_config.max_runtime
    _BENIGN_DEVICE_PATHS: frozenset[str] = frozenset({"/dev/null", "/dev/zero", "/dev/full", "/dev/random",
        "/dev/urandom", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/tty"})

    @property
    def description(self) -> str: return "Execute a shell command. timeout and max_runtime are mutually exclusive."

    @property
    def exclusive(self) -> bool: return True

    async def execute(self, command: str | list[str] | None = None, cmd: str | None = None,
        working_dir: str | None = None, workdir: str | None = None,
        timeout: int | None = None, shell: str | None = None,
        login: bool | None = None, yield_time_ms: int | None = None, max_output_chars: int | None = None,
        max_output_tokens: int | None = None, max_runtime: int | None = None, **kwargs: Any) -> str:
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
                command, working_dir, max_runtime if max_runtime is not None else timeout, shell, login)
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

    async def _execute_session(self, prepared: _PreparedCommand, yield_time_ms: int | None,
        max_output_chars: int | None, *, until_exit: bool = False) -> str:
        try:
            session_id, poll = await self._session_manager.start(command=prepared.command, cwd=prepared.cwd,
                env=prepared.env, timeout=prepared.timeout, shell_program=prepared.shell_program,
                login=prepared.login, yield_time_ms=0 if until_exit else clamp_session_int(
                yield_time_ms, DEFAULT_YIELD_MS, 0, MAX_YIELD_MS), until_exit=until_exit,
                stdin=(asyncio.subprocess.DEVNULL if yield_time_ms is None else asyncio.subprocess.PIPE),
                idle_timeout=self._exec_config.idle_timeout, idle_action=self._exec_config.idle_action,
                owner_session_key=current_request_session_key(), max_output_chars=clamp_session_int(
                max_output_chars, DEFAULT_MAX_OUTPUT_CHARS, 1000, MAX_OUTPUT_CHARS))
            result = format_session_poll(session_id, poll)
            if not poll.done:
                result += "\nInitial wait ended; session remains active."
            return ToolResult.error(result) if poll.failed else result
        except Exception as exc:
            code = "sandbox_start_failed" if (isinstance(exc, OSError) and self.sandbox and not _IS_WINDOWS
                and isinstance(prepared.command, list) and exc.filename == prepared.command[0]) else None
            return ToolResult.error(f"Error executing command: {exc}", error_code=code)

    def _resolve_timeout(self, timeout: object) -> int | None:
        if timeout is not None:
            if isinstance(timeout, bool) or not isinstance(timeout, int):
                raise ValueError("max_runtime must be an integer number of seconds")
            if not 1 <= timeout <= self._exec_config.max_runtime_limit:
                raise ValueError(f"max_runtime must be between 1 and {self._exec_config.max_runtime_limit} seconds")
            return timeout
        return self.timeout or None

    def _prepare_command(self, command: str | list[str], working_dir: str | None = None, timeout: int | None = None,
        shell: str | None = None, login: bool | None = None) -> _PreparedCommand | str:
        access = current_tool_workspace(self.working_dir, restrict_to_workspace=self.restrict_to_workspace,
            sandbox_restricts_workspace=bool(self.sandbox))
        workspace_root = str(access.project_path) if access.project_path is not None else self.working_dir
        if working_dir:
            requested_dir = Path(working_dir).expanduser()
            cwd = str(requested_dir if requested_dir.is_absolute()
                else Path(workspace_root or os.getcwd()) / requested_dir)
        else:
            cwd = workspace_root or os.getcwd()
        if access.restrict_to_workspace and workspace_root:
            try:
                requested = Path(cwd).expanduser().resolve()
                resolved_root = Path(workspace_root).expanduser().resolve()
            except Exception:
                return ToolResult.error("Error: working_dir could not be resolved" + _WORKSPACE_BOUNDARY_NOTE)
            if not is_path_within(requested, resolved_root):
                return ToolResult.error("Error: working_dir is outside the configured workspace"
                    + _WORKSPACE_BOUNDARY_NOTE)
        if access.restrict_to_workspace or self.deny_patterns or self.allow_patterns:
            if guard_error := self._guard_command(shlex.join(command) if isinstance(command, list) else command, cwd, restrict_to_workspace=access.restrict_to_workspace, workspace_root=workspace_root):
                return guard_error
        effective_timeout = self._resolve_timeout(timeout)
        env = self._build_env()
        if isinstance(command, list):
            env["PATH"] = self._compose_path(os.environ.get("PATH", env.get("PATH", "")))
        elif self.path_prepend or self.path_append:
            if _IS_WINDOWS:
                env["PATH"] = self._compose_path(env.get("PATH", ""))
            else:
                segments: list[str] = []
                if self.path_prepend:
                    env["NANOBOT_PATH_PREPEND"] = self.path_prepend
                    segments.append("$NANOBOT_PATH_PREPEND")
                segments.append("$PATH")
                if self.path_append:
                    env["NANOBOT_PATH_APPEND"] = self.path_append
                    segments.append("$NANOBOT_PATH_APPEND")
                command = f'export PATH="{os.pathsep.join(segments)}"; {command}'
        shell_program: str | None = None
        if shell:
            if any(ch in shell for ch in ("\0", "\n", "\r")):
                return ToolResult.error("Error: shell contains invalid characters")
            allowed = {"powershell", "powershell.exe", "pwsh", "pwsh.exe", "cmd", "cmd.exe"} if _IS_WINDOWS else {"sh", "bash", "zsh"}
            allowed_label = "powershell, pwsh, cmd" if _IS_WINDOWS else "bash, sh, zsh"
            shell_path = Path(shell).expanduser()
            if shell_path.is_absolute():
                check_name = shell_path.name.lower() if _IS_WINDOWS else shell_path.name
                if check_name not in allowed:
                    return ToolResult.error(f"Error: unsupported shell {shell!r}. Allowed: {allowed_label}")
                if not shell_path.is_file() or (not _IS_WINDOWS and not os.access(shell_path, os.X_OK)):
                    return ToolResult.error(f"Error: shell is not {'found' if _IS_WINDOWS else 'executable'}: {shell}")
                shell_program = str(shell_path)
            else:
                if "/" in shell or "\\" in shell:
                    return ToolResult.error("Error: shell must be a shell name or absolute path")
                if (shell.lower() if _IS_WINDOWS else shell) not in allowed:
                    return ToolResult.error(f"Error: unsupported shell {shell!r}. Allowed: {allowed_label}")
                if _IS_WINDOWS:
                    shell_program = ((os.environ.get("COMSPEC") or shutil.which("cmd") or "cmd")
                        if shell.lower() in ("cmd", "cmd.exe") else shutil.which(shell) or shell)
                elif not (shell_program := shutil.which(shell)):
                    return ToolResult.error(f"Error: shell not found: {shell}")
        if isinstance(command, str) and not _IS_WINDOWS and not login and "PATH" not in env:
            if self.sandbox:
                command = f"export PATH={_UNIX_EXEC_PATH}; {command}"
            else:
                env["PATH"] = _UNIX_EXEC_PATH
        if self.sandbox:
            if _IS_WINDOWS:
                logger.warning("Sandbox '{}' is not supported on Windows; running unsandboxed", self.sandbox)
            else:
                if isinstance(command, list):
                    payload = shlex.join(command)
                else:
                    interpreter = shell_program or shutil.which("bash") or "/bin/bash"
                    args = [interpreter, "-l"] if login and Path(interpreter).name in {"bash", "zsh"} else [interpreter]
                    payload = shlex.join([*args, "-c", command])
                workspace = workspace_root or cwd
                try:
                    command = build_sandbox_argv(self.sandbox, payload, workspace, cwd,
                        launcher=self.sandbox_launcher, sandbox_ro_binds=map(str, self.sandbox_ro_binds),
                        sandbox_rw_binds=map(str, self.sandbox_rw_binds))
                except SandboxLauncherError as exc:
                    return (ToolResult.error(f"Error: sandbox launcher not found: {exc.launcher}", error_code="sandbox_launcher_missing")
                        if exc.reason == "launcher_missing"
                        else ToolResult.error(f"Error: sandbox launcher rejected: {exc.reason}", error_code=f"sandbox_{exc.reason}"))
                cwd = str(Path(workspace).resolve())
        return _PreparedCommand(command=command, cwd=cwd, env=env, timeout=effective_timeout,
            shell_program=shell_program, login=False if login is None else login)

    def _compose_path(self, current_path: str) -> str:
        return os.pathsep.join(p for p in (self.path_prepend, current_path, self.path_append) if p)

    def _build_env(self) -> dict[str, str]:
        if _IS_WINDOWS:
            sr = os.environ.get("SYSTEMROOT", r"C:\Windows")
            env = {"SYSTEMROOT": sr, "COMSPEC": os.environ.get("COMSPEC", f"{sr}\\system32\\cmd.exe"),
                "USERPROFILE": os.environ.get("USERPROFILE", ""), "HOMEDRIVE": os.environ.get("HOMEDRIVE", "C:"),
                "HOMEPATH": os.environ.get("HOMEPATH", "\\"), "TEMP": os.environ.get("TEMP", f"{sr}\\Temp"),
                "TMP": os.environ.get("TMP", f"{sr}\\Temp"), "PATHEXT": os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD"),
                "PATH": os.environ.get("PATH", f"{sr}\\system32;{sr}"), "PYTHONUNBUFFERED": "1",
                **{k: os.environ.get(k, "") for k in ("APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432")}}
        else:
            env = {"HOME": os.environ.get("HOME", "/tmp"), "LANG": os.environ.get("LANG", "C.UTF-8"),
                "TERM": os.environ.get("TERM", "dumb"), "PYTHONUNBUFFERED": "1"}
        for key in self.allowed_env_keys:
            if (val := os.environ.get(key)) is not None:
                env[key] = val
        return env

    def _guard_patterns(self, command: str, *, restricted: bool) -> str | None:
        lower = command.lower()
        if self.allow_patterns:
            segments = self._split_shell_segments(lower)
            if segments and all(any(re.fullmatch(pattern, segment) for pattern in self.allow_patterns)
                for segment in segments):
                return None
        deny_patterns = self._restricted_deny_patterns if restricted else self.deny_patterns
        return ToolResult.error('Error: Command blocked by deny pattern filter') if any((re.search(pattern, lower) for pattern in deny_patterns)) else ToolResult.error('Error: Command blocked by allowlist filter (not in allowlist)') if self.allow_patterns else None

    def _guard_command(self, command: str, cwd: str, *, restrict_to_workspace: bool | None = None,
        workspace_root: str | None = None) -> str | None:
        should_restrict = self.restrict_to_workspace if restrict_to_workspace is None else restrict_to_workspace
        cmd = command.strip()
        if pattern_error := self._guard_patterns(cmd, restricted=should_restrict):
            return pattern_error
        if should_restrict:
            from nanobot.security.network import contains_internal_url
            if contains_internal_url(cmd, allow_loopback=current_scope_allows_loopback(
                enabled=self.webui_allow_local_service_access)):
                return ToolResult.error("Error: Command blocked by safety guard (internal/private URL detected)")
            if "..\\" in cmd or "../" in cmd:
                return ToolResult.error("Error: Command blocked by safety guard (path traversal detected)"
                    + _WORKSPACE_BOUNDARY_NOTE)
            cwd_path = Path(cwd).resolve()
            resolved_workspace = Path(workspace_root).expanduser().resolve() if workspace_root else None
            bind_root = resolved_workspace or cwd_path
            sandbox_bind_roots = ([r for r in (*self.sandbox_ro_binds, *self.sandbox_rw_binds)
                if not is_path_within(bind_root, r)]
                if self.sandbox in ("bwrap", "seatbelt") and not _IS_WINDOWS else [])
            outside_err = ToolResult.error("Error: Command blocked by safety guard (path outside working dir)" + _WORKSPACE_BOUNDARY_NOTE)
            for raw in self._extract_absolute_paths(cmd):
                try:
                    expanded = os.path.expandvars(raw.strip())
                    # expanduser() doesn't understand shell directory stacks. ~- can point outside cwd.
                    if expanded == "~+":
                        p = cwd_path
                    elif expanded.startswith("~+/"):
                        p = (cwd_path / expanded[3:]).resolve()
                    elif re.match(r"^~(?:-|[+-]\d+)(?:/|$)", expanded):
                        return outside_err
                    else:
                        try:
                            p = Path(expanded).expanduser().resolve()
                        except RuntimeError:
                            return outside_err
                    # On Linux, resolving /dev/stderr can follow /proc/self/fd/2 to a pipe.
                    if self._is_benign_device_path(expanded):
                        continue
                except Exception:
                    continue
                if self._is_benign_device_path(str(p)):
                    continue
                media_path = get_media_dir().resolve()
                allowed = (is_path_within(p, cwd_path) or is_path_within(p, media_path)
                    or (resolved_workspace is not None and is_path_within(p, resolved_workspace))
                    or any(is_path_within(p, root) for root in sandbox_bind_roots))
                if p.is_absolute() and not allowed:
                    return outside_err
        return None

    @staticmethod
    def _split_shell_segments(command: str) -> list[str]:
        segments: list[str] = []
        current: list[str] = []
        quote: str | None = None
        escaped = False
        paren_depth = i = 0
        while i < len(command):
            ch = command[i]
            if escaped:
                escaped = False
            elif ch == "\\" and quote != "'":
                escaped = True
            elif quote is not None:
                if ch == quote:
                    quote = None
            elif ch in {"'", '"', "`"}:
                quote = ch
            elif ch == "(":
                paren_depth += 1
            elif ch == ")" and paren_depth > 0:
                paren_depth -= 1
            elif paren_depth == 0:
                op_len = (2 if command.startswith(("&&", "||"), i)
                    else 1 if (ch == "&" and not ((i > 0 and command[i - 1] in "<>") or command.startswith("&>", i))) or ch in {";", "|", "\n", "\r"}
                    else 0)
                if op_len:
                    if ch == "&" and op_len == 1:
                        current.append(ch)
                    if seg := "".join(current).strip():
                        segments.append(seg)
                    current = []
                    i += op_len
                    continue
            current.append(ch)
            i += 1
        if seg := "".join(current).strip():
            segments.append(seg)
        return segments

    @classmethod
    def _is_benign_device_path(cls, path: str) -> bool:
        return True if path in cls._BENIGN_DEVICE_PATHS else path.startswith('/dev/fd/')

    @staticmethod
    def _extract_absolute_paths(command: str) -> list[str]:
        win_paths = re.findall(
            r"(?<![A-Za-z])(?:[A-Za-z]:[^\s\"'|><;]*|\\\\[^\s\"'|><;]+(?:\\[^\s\"'|><;]+)*)", command)
        try:
            lexer = shlex.shlex(command, posix=True, punctuation_chars="();<>|&")
            lexer.whitespace_split = True
            lexer.commenters = ""
            tokens = list(lexer)
        except ValueError:
            tokens = [command]
        paths = [*win_paths]
        seen = set(win_paths)
        boundary_chars = frozenset(" \t\r\n=({,<>|;&\"'")
        def add(path: str) -> None:
            if path not in seen:
                paths.append(path)
                seen.add(path)
        for index, token in enumerate(tokens):
            for match in re.finditer(r"file://(?:[^/\s\"']+)?(/[^\s\"'<>|;&]*)", token, flags=re.IGNORECASE):
                uri_prefix, raw_path = token[:match.start()], match.group(1)
                if uri_prefix.count("(") > uri_prefix.count(")"):
                    raw_path = raw_path.split(")", 1)[0]
                if uri_prefix.count("{") > uri_prefix.count("}"):
                    raw_path = raw_path.split(",", 1)[0].split("}", 1)[0]
                if raw_path := raw_path.split("?", 1)[0].split("#", 1)[0]:
                    add(unquote(raw_path))
            i = 0
            while i < len(token):
                is_posix = token[i] == "/"
                is_home = bool(re.match(r"~(?:[+-](?:\d+)?|[A-Za-z0-9_.@-]+)?(?=/|:|$)", token[i:]))
                if not is_posix and not is_home:
                    i += 1
                    continue
                prefix = token[:i]
                parameter_default = i >= 2 and token[i - 2] == ":" and token[i - 1] in "-+?="
                word_prefix = prefix[max((prefix.rfind(c) for c in " \t\r\n<>|;&"), default=-1) + 1:]
                assignment_component = bool(re.fullmatch(r"(?:[A-Za-z_][A-Za-z0-9_]*|--?[A-Za-z0-9_.-]+)=(?:[^:=\s]*:)*", word_prefix))
                at_boundary = (i == 0 or assignment_component) if is_home else (i == 0 or token[i - 1] in boundary_chars)
                if (not at_boundary and not parameter_default) or re.search(r"[A-Za-z][A-Za-z0-9+.-]*://", word_prefix) or re.match(r"(?:[^/:=\s]+@)?[^/:=\s]+:$", word_prefix):
                    i += 1
                    continue
                if i == 0 or assignment_component:
                    sep = token.find(":", i) if assignment_component else -1
                    end = sep if sep >= 0 else len(token)
                elif token[i - 1] in {"'", '"'}:
                    closing = token.find(token[i - 1], i)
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
                if candidate := token[i:end]:
                    add(candidate)
                i = max(end, i + 1)
            if index > 0 and tokens[index - 1] in {"-c", "-lc", "--command"}:
                for path in ExecTool._extract_absolute_paths(token):
                    add(path)
        return paths

    @staticmethod
    def _normalize_bind_roots(paths: list[str] | None) -> list[Path]:
        roots: list[Path] = []
        seen: set[str] = set()
        for raw in paths or []:
            if not (value := str(raw).strip()):
                continue
            path = Path(os.path.expandvars(value)).expanduser()
            if not path.is_absolute():
                continue
            with suppress(OSError, RuntimeError, ValueError):
                resolved = path.resolve(strict=False)
                if (key := os.path.normcase(os.fspath(resolved))) not in seen:
                    seen.add(key)
                    roots.append(resolved)
        return roots
