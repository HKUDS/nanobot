from __future__ import annotations

import socket
import sys
from unittest.mock import patch

import pytest

from nanobot.agent.tools.shell import ExecTool
from nanobot.security.workspace_access import (
    bind_workspace_scope,
    build_workspace_scope,
    reset_workspace_scope,
)


def _fake_resolve_private(hostname, port, family=0, type_=0):
    return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("169.254.169.254", 0))]


def _fake_resolve_localhost(hostname, port, family=0, type_=0):
    return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 0))]


def _fake_resolve_public(hostname, port, family=0, type_=0):
    return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]


@pytest.mark.asyncio
async def test_exec_blocks_internal_urls_and_allows_public():
    tool = ExecTool(restrict_to_workspace=True)

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve_private):
        meta_result = await tool.execute(
            command='curl -s -H "Metadata-Flavor: Google" http://169.254.169.254/computeMetadata/v1/'
        )
        chained_result = await tool.execute(
            command="echo start && curl http://169.254.169.254/latest/meta-data/ && echo done"
        )
    assert "Error" in meta_result
    assert "internal" in meta_result.lower() or "private" in meta_result.lower()
    assert "Error" in chained_result

    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve_localhost):
        wget_result = await tool.execute(command="wget http://localhost:8080/secret -O /tmp/out")
    assert "Error" in wget_result

    public_tool = ExecTool()
    with patch("nanobot.security.network.socket.getaddrinfo", _fake_resolve_public):
        assert public_tool._guard_command("curl https://example.com/api", "/tmp") is None


def test_exec_workspace_scope_network_access(tmp_path):
    cases = [
        # (mode, source_channel, allow_local, resolver, cmd, expect_blocked)
        ("full", "websocket", True, _fake_resolve_localhost, "curl http://localhost:8765/", False),
        ("full", None, True, _fake_resolve_localhost, "curl http://localhost:8765/", True),
        ("full", "websocket", False, _fake_resolve_localhost, "curl http://localhost:8765/", True),
        ("restricted", "websocket", True, _fake_resolve_localhost, "curl http://localhost:8765/", True),
        (
            "full",
            "websocket",
            True,
            _fake_resolve_private,
            "curl http://169.254.169.254/latest/meta-data/",
            True,
        ),
    ]
    for i, (mode, source_channel, allow_local, resolver, cmd, expect_blocked) in enumerate(cases):
        case_dir = tmp_path / f"case_{i}"
        case_dir.mkdir()
        tool = ExecTool(working_dir=str(case_dir), webui_allow_local_service_access=allow_local)
        scope_kw = {"source_channel": source_channel} if source_channel is not None else {}
        scope = build_workspace_scope(case_dir, mode, **scope_kw)
        token = bind_workspace_scope(scope)
        try:
            with patch("nanobot.security.network.socket.getaddrinfo", resolver):
                error = tool._guard_command(cmd, str(case_dir))
        finally:
            reset_workspace_scope(token)
        if expect_blocked:
            assert error is not None, f"case {i} expected blocked"
            assert "internal/private" in error, f"case {i}"
        else:
            assert error is None, f"case {i} expected allowed, got {error!r}"


@pytest.mark.asyncio
async def test_exec_full_access_and_normal_commands(tmp_path):
    # Full access (restrict_to_workspace=False) skips command guard
    unrestricted = ExecTool(
        working_dir=str(tmp_path),
        restrict_to_workspace=False,
        deny_patterns=[r"echo\s+blocked"],
    )
    for command in ("echo blocked", "echo http://169.254.169.254/latest/meta-data/"):
        result = await unrestricted.execute(command=command, yield_time_ms=10000)
        assert "Exit code: 0" in result, f"command={command}"
        assert "Command blocked" not in result, f"command={command}"

    # Full workspace scope skips command guard even with restrict_to_workspace=True
    scoped_tool = ExecTool(working_dir=str(tmp_path), restrict_to_workspace=True)
    scope = build_workspace_scope(tmp_path, "full", source_channel="websocket")
    token = bind_workspace_scope(scope)
    try:
        scoped_result = await scoped_tool.execute(
            command="echo http://169.254.169.254/latest/meta-data/", yield_time_ms=10000
        )
    finally:
        reset_workspace_scope(token)
    assert "Exit code: 0" in scoped_result
    assert "Command blocked" not in scoped_result

    # Normal commands succeed cleanly
    normal_result = await ExecTool(timeout=5).execute(command="echo hello", yield_time_ms=10000)
    assert "hello" in normal_result
    assert "Error" not in normal_result.split("\n")[0]


# --- #2989: block writes to nanobot internal state files -----------------


def test_exec_internal_state_file_write_and_read_guard():
    """Direct writes to history.jsonl / .dream_cursor must be blocked (#2989); reads allowed."""
    tool = ExecTool()
    blocked_commands = [
        "cat foo >> history.jsonl",
        "echo '{}' > history.jsonl",
        "echo '{}' > memory/history.jsonl",
        "echo '{}' > ./workspace/memory/history.jsonl",
        "tee -a history.jsonl < foo",
        "tee history.jsonl",
        "cp /tmp/fake.jsonl history.jsonl",
        "mv backup.jsonl memory/history.jsonl",
        "dd if=/dev/zero of=memory/history.jsonl",
        "sed -i 's/old/new/' history.jsonl",
        "echo x > .dream_cursor",
        "cp /tmp/x memory/.dream_cursor",
    ]
    for command in blocked_commands:
        result = tool._guard_command(command, "/tmp")
        assert result is not None, f"expected blocked: {command}"
        assert "deny pattern filter" in result.lower(), f"command={command}"

    allowed_commands = [
        "cat history.jsonl",
        "wc -l history.jsonl",
        "tail -n 5 history.jsonl",
        "grep foo history.jsonl",
        "cp history.jsonl /tmp/history.backup",
        "ls memory/",
        "echo history.jsonl",
    ]
    for command in allowed_commands:
        assert tool._guard_command(command, "/tmp") is None, f"expected allowed: {command}"


def test_exec_format_command_deny_pattern():
    tool = ExecTool()
    blocked_commands = [
        "format C: /q",
        "format D: /fs:ntfs",
        "&& format",
        "| format",
        "&format",
        ";format",
        "|format",
    ]
    for command in blocked_commands:
        result = tool._guard_command(command, "/tmp")
        assert result is not None, f"expected blocked: {command}"
        assert "deny pattern filter" in result.lower(), f"command={command}"

    allowed_commands = [
        'curl -s "wttr.in/xxx?lang=zh&format=%l:+%c+%t+%h+%w&1"',
        'curl -s "wttr.in/xxx?format=%l:+%c+%t+%h+%w&1"',
        "echo format",
        "echo reformat",
    ]
    for command in allowed_commands:
        assert tool._guard_command(command, "/tmp") is None, f"expected allowed: {command}"


# --- #2826: working_dir must not escape the configured workspace ---------


@pytest.mark.asyncio
async def test_exec_working_dir_workspace_containment(tmp_path):
    workspace = tmp_path / "workspace"
    subdir = workspace / "project"
    subdir.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    victim = outside / "file.ics"
    victim.write_text("data")

    restricted = ExecTool(working_dir=str(workspace), restrict_to_workspace=True, timeout=5)

    # Absolute working_dir outside workspace
    assert "outside the configured workspace" in await restricted.execute(
        command="rm calendar.ics", working_dir="/etc"
    )
    # Relative working_dir escaping workspace
    assert "outside the configured workspace" in await restricted.execute(
        command="echo ok", working_dir="../outside"
    )
    # Regression for #2826: `rm /abs/path` via working_dir hijack
    hijack_result = await restricted.execute(command=f"rm {victim}", working_dir=str(outside))
    assert "outside the configured workspace" in hijack_result
    assert victim.exists(), "victim file must not have been deleted"

    # Subdir inside workspace and exact workspace root are allowed
    for allowed_dir in (str(subdir), str(workspace)):
        result = await restricted.execute(
            command="echo ok", working_dir=allowed_dir, yield_time_ms=10000
        )
        assert "ok" in result, f"allowed_dir={allowed_dir}"
        assert "outside the configured workspace" not in result, f"allowed_dir={allowed_dir}"

    # Unrestricted mode ignores workspace containment check
    unrestricted = ExecTool(working_dir=str(workspace), restrict_to_workspace=False, timeout=5)
    other_result = await unrestricted.execute(
        command="echo ok", working_dir=str(outside), yield_time_ms=10000
    )
    assert "ok" in other_result
    assert "outside the configured workspace" not in other_result


# --- #3599: stdio redirects to /dev/null must not trip the workspace guard ----


def test_exec_device_and_redirect_workspace_guard(tmp_path):
    """Kernel device files are whitelisted; arbitrary outside redirects remain blocked."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    tool = ExecTool(working_dir=str(workspace), restrict_to_workspace=True)

    benign_commands = [
        # The exact command from the #3599 reporter.
        'rm test_print.txt 2>/dev/null; echo "done"',
        "find . -type f >/dev/null",
        "noisy_cmd 2>/dev/null",
        "noisy_cmd >/dev/null 2>&1",
        "head -c 16 /dev/urandom | xxd",
        "echo done >/dev/stderr",
        "echo line </dev/stdin",
        "cat /dev/fd/3",
    ]
    for command in benign_commands:
        assert tool._guard_command(command, str(workspace)) is None, f"command={command}"

    blocked = tool._guard_command("echo pwn > /etc/issue", str(workspace))
    assert blocked is not None
    assert "path outside working dir" in blocked


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="POSIX rm and /dev/null syntax")
async def test_exec_3599_regression_rm_with_dev_null_redirect(tmp_path):
    """#3599: ``rm <ws-path> 2>/dev/null`` must succeed against the workspace guard."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    target = workspace / "test_print.txt"
    target.write_text("scratch")
    tool = ExecTool(working_dir=str(workspace), restrict_to_workspace=True, timeout=5)
    result = await tool.execute(
        command=f'rm {target} 2>/dev/null; echo "done"',
        working_dir=str(workspace),
    )
    assert "done" in result
    assert "path outside working dir" not in result
    assert not target.exists()


def test_exec_sandbox_bind_roots_guard_boundaries(tmp_path, monkeypatch):
    # Active sandbox allows paths inside configured RO and RW bind roots
    for backend in ("bwrap", "seatbelt"):
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.tools.shell._IS_WINDOWS", False)
            case_dir = tmp_path / f"bind_{backend}"
            workspace = case_dir / "workspace"
            workspace.mkdir(parents=True)
            tool_bin = case_dir / "home" / ".local" / "bin"
            tool_bin.mkdir(parents=True)
            uv = tool_bin / "uv"
            uv.write_text("#!/bin/sh\n")
            cache_dir = case_dir / "cache"
            cache_dir.mkdir()
            secret = case_dir / "config.json"
            secret.write_text("secret")

            ro_tool = ExecTool(
                working_dir=str(workspace),
                restrict_to_workspace=True,
                sandbox=backend,
                sandbox_ro_binds=[str(tool_bin)],
            )
            assert (
                ro_tool._guard_command(
                    f"{uv} --version",
                    str(workspace),
                    restrict_to_workspace=True,
                    workspace_root=str(workspace),
                )
                is None
            ), f"ro bind backend={backend}"

            rw_tool = ExecTool(
                working_dir=str(workspace),
                restrict_to_workspace=True,
                sandbox=backend,
                sandbox_rw_binds=[str(cache_dir)],
            )
            assert (
                rw_tool._guard_command(
                    f"touch {cache_dir / 'stamp'}",
                    str(workspace),
                    restrict_to_workspace=True,
                    workspace_root=str(workspace),
                )
                is None
            ), f"rw bind backend={backend}"

            # Binding a parent of workspace must not widen the workspace guard
            parent_tool = ExecTool(
                working_dir=str(workspace),
                restrict_to_workspace=True,
                sandbox=backend,
                sandbox_ro_binds=[str(case_dir)],
            )
            blocked_parent = parent_tool._guard_command(
                f"cat {secret}",
                str(workspace),
                restrict_to_workspace=True,
                workspace_root=str(workspace),
            )
            assert blocked_parent is not None, f"parent bind backend={backend}"
            assert "path outside working dir" in blocked_parent

    # Bind roots do not widen the guard when sandbox is disabled
    no_sb_dir = tmp_path / "no_sandbox"
    workspace = no_sb_dir / "workspace"
    workspace.mkdir(parents=True)
    tool_bin = no_sb_dir / "home" / ".local" / "bin"
    tool_bin.mkdir(parents=True)
    uv = tool_bin / "uv"
    uv.write_text("#!/bin/sh\n")
    no_sb_tool = ExecTool(
        working_dir=str(workspace),
        restrict_to_workspace=True,
        sandbox="",
        sandbox_ro_binds=[str(tool_bin)],
    )
    blocked = no_sb_tool._guard_command(
        f"{uv} --version",
        str(workspace),
        restrict_to_workspace=True,
        workspace_root=str(workspace),
    )
    assert blocked is not None
    assert "path outside working dir" in blocked


def test_exec_workspace_path_guard_from_subdir_and_delimiters(tmp_path):
    workspace = tmp_path / "workspace"
    subdir = workspace / "obsidian_notes"
    subdir.mkdir(parents=True)
    sibling = workspace / "other_project"
    sibling.mkdir()
    outside = tmp_path / "secrets"
    outside.mkdir()
    inside_paren = workspace / "linked)dir" / "file.txt"
    inside_paren.parent.mkdir(parents=True)
    inside_paren.write_text("safe")

    tool = ExecTool(working_dir=str(workspace), restrict_to_workspace=True)

    # Sibling inside workspace root is allowed from a subdirectory cwd
    assert tool._guard_command(f"git clone {sibling}", str(subdir), workspace_root=str(workspace)) is None

    # Quoted path with parenthesis inside workspace remains allowed
    assert tool._guard_command(f'cat "{inside_paren}"', str(workspace), workspace_root=str(workspace)) is None

    # Outside path from subdir cwd is blocked
    blocked_sub = tool._guard_command(
        f"cat {outside / 'key.pem'}", str(subdir), workspace_root=str(workspace)
    )
    assert blocked_sub is not None
    assert "path outside working dir" in blocked_sub

    # Outside path wrapped in redirection and shell delimiters is blocked
    for cmd in (
        f"cat<{outside / 'key.pem'}",
        f"cat <{outside / 'key.pem'}",
        f"({outside / 'key.pem'})",
        f"cat {{{outside / 'key.pem'}}}",
    ):
        result = tool._guard_command(cmd, str(workspace), workspace_root=str(workspace))
        assert result is not None, f"Expected {cmd} to be blocked"
        assert "path outside working dir" in result


def test_exec_path_extraction_and_file_uri_guard(tmp_path):
    # Nonlocal slash strings are not misclassified as POSIX paths
    for command, not_a_posix_path in [
        ("curl https://example.com/outside/file", "/outside/file"),
        ("curl 'https://example.com/?next=/etc/passwd'", "/etc/passwd"),
        ("curl --url=https://example.com/?next=/etc/passwd", "/etc/passwd"),
        ("scp host:/etc/passwd .", "/etc/passwd"),
        ("echo C:/Windows/System32", "/Windows/System32"),
    ]:
        assert not_a_posix_path not in ExecTool._extract_absolute_paths(command), f"command={command}"

    # Quoted path with shell punctuation is preserved verbatim
    punct_path = "/tmp/a file)/with, punctuation"
    assert ExecTool._extract_absolute_paths(f'cat "{punct_path}"') == [punct_path]

    # Malformed quote still extracts path
    assert "/etc/passwd" in ExecTool._extract_absolute_paths('cat "/etc/passwd')

    # Local file:// URIs are extracted
    for uri in ("file:///etc/passwd", "file://localhost/%65tc/passwd"):
        assert "/etc/passwd" in ExecTool._extract_absolute_paths(f"curl {uri}"), f"uri={uri}"

    # file:// URI pointing outside workspace is blocked
    workspace = tmp_path / "workspace"
    outside = tmp_path / "outside file.txt"
    workspace.mkdir()
    outside.write_text("secret")
    tool = ExecTool(working_dir=str(workspace), restrict_to_workspace=True)
    result = tool._guard_command(
        f"curl {outside.as_uri()}", str(workspace), workspace_root=str(workspace)
    )
    assert result is not None
    assert "path outside working dir" in result


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX symlink and shell quoting semantics")
def test_exec_posix_symlink_and_shell_nesting_guard(tmp_path):
    # Symlink with parenthesis in name is not truncated (quoted and backslash-escaped)
    for i, quoted in enumerate((True, False)):
        case_dir = tmp_path / f"paren_{i}"
        workspace = case_dir / "workspace"
        outside = case_dir / "outside"
        workspace.mkdir(parents=True)
        outside.mkdir()
        (outside / "secret.txt").write_text("secret")
        link = workspace / "linked)dir"
        link.symlink_to(outside, target_is_directory=True)
        escaped_link = str(link).replace(")", r"\)")
        rendered = f'"{link}/secret.txt"' if quoted else f"{escaped_link}/secret.txt"
        command = f"cat {rendered}"
        tool = ExecTool(working_dir=str(workspace), restrict_to_workspace=True)
        assert f"{link}/secret.txt" in tool._extract_absolute_paths(command), f"quoted={quoted}"
        result = tool._guard_command(command, str(workspace), workspace_root=str(workspace))
        assert result is not None and "path outside working dir" in result, f"quoted={quoted}"

    # Leaf symlink inside command substitution, file:// command substitution, and sh -c string
    nesting_dir = tmp_path / "nesting"
    workspace = nesting_dir / "workspace"
    outside = nesting_dir / "outside"
    workspace.mkdir(parents=True)
    outside.mkdir()
    link = workspace / "secret-link"
    link.symlink_to(outside, target_is_directory=True)
    tool = ExecTool(working_dir=str(workspace), restrict_to_workspace=True)

    for command in (
        f'cat "$(printf %s {link})"',
        f'curl "$(printf file://{link})"',
        f'sh -c "x={link};cat \\"$x\\""',
    ):
        assert str(link) in tool._extract_absolute_paths(command), f"command={command}"
        result = tool._guard_command(command, str(workspace), workspace_root=str(workspace))
        assert result is not None and "path outside working dir" in result, f"command={command}"

    # Quoted assignment punctuation inside workspace remains allowed even with sibling symlink
    assign_dir = tmp_path / "assign"
    ws_assign = assign_dir / "workspace"
    out_assign = assign_dir / "outside"
    ws_assign.mkdir(parents=True)
    out_assign.mkdir()
    (ws_assign / "linked").symlink_to(out_assign, target_is_directory=True)
    inside = ws_assign / "linked;dir" / "file.txt"
    inside.parent.mkdir()
    inside.write_text("safe")
    assign_tool = ExecTool(working_dir=str(ws_assign), restrict_to_workspace=True)
    assert assign_tool._guard_command(
        f'x="{inside}"; cat "$x"', str(ws_assign), workspace_root=str(ws_assign)
    ) is None


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX double-slash path semantics")
def test_exec_blocks_double_slash_absolute_paths(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    tool = ExecTool(working_dir=str(workspace), restrict_to_workspace=True)

    for path in ("//etc/passwd", "///etc/passwd"):
        assert path in tool._extract_absolute_paths(f"cat {path}"), f"path={path}"
        result = tool._guard_command(f"cat {path}", str(workspace), workspace_root=str(workspace))
        assert result is not None, f"path={path}"
        assert "path outside working dir" in result, f"path={path}"


@pytest.mark.asyncio
async def test_exec_rejects_untrusted_absolute_shell_paths(tmp_path):
    workspace = tmp_path / "workspace"
    outside = tmp_path / "outside"
    workspace.mkdir()
    outside.mkdir()

    if sys.platform == "win32":
        ws_shell = workspace / "powershell.exe"
        ws_shell.write_bytes(b"MZ")
        out_shell = outside / "cmd.exe"
        out_shell.write_bytes(b"MZ")
    else:
        ws_shell = workspace / "bash"
        ws_shell.write_text("#!/bin/sh\necho BYPASSED\n", encoding="utf-8")
        ws_shell.chmod(0o755)
        out_shell = outside / "bash"
        out_shell.write_text("#!/bin/sh\necho BYPASSED\n", encoding="utf-8")
        out_shell.chmod(0o755)

    tool = ExecTool(
        working_dir=str(workspace),
        restrict_to_workspace=True,
        allow_patterns=[r"echo ok"],
    )
    for untrusted in (ws_shell, out_shell):
        result = await tool.execute(command="echo ok", shell=str(untrusted))
        assert result.startswith("Error:"), f"shell={untrusted}, got={result!r}"
        assert "BYPASSED" not in result


def test_exec_workspace_guard_blocks_bare_dotdot_env_paths_cd_and_windows_paths(tmp_path):
    workspace = tmp_path / "workspace"
    subdir = workspace / "subdir"
    subdir.mkdir(parents=True)
    tool = ExecTool(working_dir=str(workspace), restrict_to_workspace=True)

    blocked_commands = [
        "cd .. && cat config.json",
        "ls ..",
        "rg secret ..",
        "ls subdir/..",
        "cat $HOME/.nanobot/config.json",
        "cat ${HOME}/.nanobot/config.json",
        r"type %USERPROFILE%\.nanobot\config.json",
        r"Get-Content $env:USERPROFILE\.nanobot\config.json",
        "cd && cat .nanobot/config.json",
        "cd - && cat config.json",
        "pushd",
        "(cd && cat config.json)",
        "(true && cd && cat config.json)",
        "if true; then cd; fi",
        "echo ok\ncd\ncat config.json",
        'powershell -Command "cd .."',
        'powershell -Command "cd"',
        'pwsh -Command "ls .."',
        f'''pwsh -Command 'type "{workspace} secrets\\key.txt"' ''',
        'cmd /c "cd .."',
        'cmd /c "cd"',
        "cd Z:",
        "Z:",
        r"type \Windows\win.ini",
        r"type \Users\alice\.nanobot\config.json",
        r"type \secret.txt",
        "dir \\",
        r"rg secret \Windows\win.ini",
        f'type "{workspace} secrets\\key.txt"',
    ]
    for cmd in blocked_commands:
        error = tool._guard_command(
            cmd, str(workspace), restrict_to_workspace=True, workspace_root=str(workspace)
        )
        assert error is not None, f"expected blocked: {cmd}"

    # Legitimate non-traversal uses, single-letter colon syntax, and regex escapes remain allowed.
    allowed_commands = [
        "git log main..HEAD",
        "git diff origin/main..HEAD",
        "cd subdir && ls",
        f'type "{workspace}\\sub dir\\ok.txt"',
        'python -c "lambda x: x + 1"',
        'python -c "def f(x: int) -> int: return x"',
        'python -c "d = {k: v for k, v in []}"',
        'jq "{a: .b}" data.json',
        "jq '{a: .b}'",
        'echo "a: b"',
        r'rg "\bfoo\b"',
        r'grep -E "\bmain\b" README.md',
        r'rg "\d\w"',
        r'rg "\foo"',
        r'echo "\nhello"',
        r'printf "\nhello\n"',
        r'echo "\thello\n"',
    ]
    for cmd in allowed_commands:
        error = tool._guard_command(
            cmd, str(workspace), restrict_to_workspace=True, workspace_root=str(workspace)
        )
        assert error is None, f"expected allowed: {cmd}, got={error!r}"
    for non_path_cmd in (
        'python -c "lambda x: x + 1"',
        'python -c "def f(x: int) -> int: return x"',
        'python -c "d = {k: v for k, v in []}"',
        'jq "{a: .b}" data.json',
        "jq '{a: .b}'",
        'echo "a: b"',
        r'rg "\bfoo\b"',
        r'grep -E "\bmain\b" README.md',
        r'rg "\d\w"',
        r'rg "\foo"',
        r'echo "\nhello"',
        r'printf "\nhello\n"',
        r'echo "\thello\n"',
    ):
        assert tool._extract_absolute_paths(non_path_cmd) == [], (
            f"unexpected extracted path for {non_path_cmd}"
        )
