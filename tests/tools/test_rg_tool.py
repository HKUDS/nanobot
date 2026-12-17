import asyncio
import itertools
import os
import re
import shlex
import shutil
import sys
from unittest.mock import AsyncMock

import pytest

from nanobot.agent.tools.context import ToolContext
from nanobot.agent.tools.exec_session import ExecSessionManager
from nanobot.agent.tools.loader import ToolLoader
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.tools.rg import RgTool
from nanobot.agent.tools.search import FindFilesTool, GrepTool
from nanobot.agent.tools.shell import ExecTool, _PreparedCommand
from nanobot.config.schema import ToolsConfig
from nanobot.execution import processes


def test_loader_search_backend_selection_and_fallbacks(tmp_path, monkeypatch):
    # Matrix of installed / exec_enabled / file_enabled / scope / class order selects one backend.
    class_orders = ([RgTool, GrepTool, FindFilesTool], [GrepTool, FindFilesTool, RgTool])
    for installed, exec_enabled, file_enabled, scope, classes in itertools.product(
        (True, False), (True, False), (True, False), ("core",), class_orders,
    ):
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.tools.rg.shutil.which", lambda *a, inst=installed, **kw: "rg" if inst else None)
            config = ToolsConfig()
            config.exec.enable = exec_enabled
            config.file.enable = file_enabled
            ctx = ToolContext(config=config, workspace=str(tmp_path))
            registry = ToolRegistry()
            registered = ToolLoader(test_classes=classes).load(ctx, registry, scope=scope)
            expected = {"rg"} if installed and exec_enabled else {"grep", "find_files"}
            case = (installed, exec_enabled, file_enabled, scope, [c.__name__ for c in classes])
            assert set(registry.tool_names) == (expected if file_enabled else set()), case
            assert set(registered) == set(registry.tool_names), case

    # Builtin search fallback when RgTool.create fails.
    with monkeypatch.context() as mp:
        mp.setattr(RgTool, "enabled", classmethod(lambda cls, ctx: True))

        def fail_create(cls, ctx):
            raise RuntimeError("rg initialization failed")

        mp.setattr(RgTool, "create", classmethod(fail_create))
        registry = ToolRegistry()
        registered = ToolLoader(test_classes=[RgTool, GrepTool, FindFilesTool]).load(
            ToolContext(config=ToolsConfig(), workspace=str(tmp_path)), registry,
        )
        assert set(registered) == {"grep", "find_files"}
        assert set(registry.tool_names) == {"grep", "find_files"}

    # Builtin search tools can be loaded independently even when RgTool is enabled.
    with monkeypatch.context() as mp:
        mp.setattr(RgTool, "enabled", classmethod(lambda cls, ctx: True))
        registry = ToolRegistry()
        registered = ToolLoader(test_classes=[GrepTool, FindFilesTool]).load(
            ToolContext(config=ToolsConfig(), workspace=str(tmp_path)), registry,
        )
        assert set(registered) == {"grep", "find_files"}
        assert set(registry.tool_names) == {"grep", "find_files"}

    # External plugin search tools are preserved alongside rg.
    with monkeypatch.context() as mp:
        mp.setattr(RgTool, "enabled", classmethod(lambda cls, ctx: True))
        loader = ToolLoader(test_classes=[RgTool, GrepTool, FindFilesTool])
        mp.setattr(loader, "_discover_plugins", lambda: {"external_grep": GrepTool})
        registry = ToolRegistry()
        registered = loader.load(ToolContext(config=ToolsConfig(), workspace=str(tmp_path)), registry)
        assert registered == ["rg", "grep"]
        assert set(registry.tool_names) == {"rg", "grep"}

    # Detection honors exec path_prepend / path_append configuration.
    with monkeypatch.context() as mp:
        config = ToolsConfig()
        config.exec.path_prepend = str(tmp_path / "before")
        config.exec.path_append = str(tmp_path / "after")
        captured = {}

        def which(command, *, path):
            captured.update(command=command, path=path)
            return "rg"

        mp.setattr("nanobot.agent.tools.rg.shutil.which", which)
        assert RgTool.enabled(ToolContext(config=config, workspace=str(tmp_path)))
        assert captured["path"] == os.pathsep.join([
            config.exec.path_prepend, os.environ.get("PATH", ""), config.exec.path_append,
        ])


async def test_rg_rejects_custom_programs_before_launch(monkeypatch):
    launch = AsyncMock(return_value="unexpected launch")
    monkeypatch.setattr(ExecTool, "execute", launch)
    for flag in ("--pre", "--hostname-bin"):
        for args in ([flag, "helper", "needle"], [f"{flag}=helper", "needle"]):
            result = await RgTool().execute(args=args)
            assert result.is_error and "exec" in result
    launch.assert_not_awaited()


async def test_rg_schema_argument_forwarding_and_workspace_policy(tmp_path, monkeypatch):
    # Schema exposes array args and exec controls alongside ExecTool command schema.
    schema = RgTool().parameters
    assert schema["properties"]["args"]["type"] == "array"
    assert schema["properties"]["args"]["items"] == {"type": "string"}
    assert schema["required"] == ["args"]
    assert {"working_dir", "timeout", "yield_time_ms"} <= schema["properties"].keys()
    assert "command" in ExecTool().parameters["properties"]

    # RgTool forwards native arguments and exec options to ExecTool.execute.
    with monkeypatch.context() as mp:
        execute = AsyncMock(return_value="native output")
        mp.setattr(ExecTool, "execute", execute)
        arguments = ["--engine=pcre2", "--sort", "path", "--json", "(?<=hello)world", "."]
        result = await RgTool().execute(
            args=arguments, working_dir="project", timeout=12,
            yield_time_ms=25, max_output_chars=1500,
        )
        assert result == "native output"
        execute.assert_awaited_once_with(
            command=["rg", "--no-config", *arguments], working_dir="project", timeout=12,
            yield_time_ms=25, max_output_chars=1500,
        )
        assert RgTool().read_only and RgTool().concurrency_safe
        assert not ExecTool().concurrency_safe

    # Workspace restriction policy rejects directories outside the configured workspace.
    ws_dir = tmp_path / "workspace"
    ws_dir.mkdir()
    denied = await RgTool(working_dir=str(ws_dir), restrict_to_workspace=True).execute(
        args=["--files"], working_dir=str(ws_dir.parent),
    )
    assert "outside the configured workspace" in denied


@pytest.mark.skipif(shutil.which("rg") is None, reason="ripgrep not installed")
async def test_native_rg_search_sessions_and_configured_path(tmp_path, monkeypatch):
    # Native search, file discovery, and exit code 1 on no matches.
    search_dir = tmp_path / "search"
    search_dir.mkdir()
    (search_dir / "source.py").write_text("before\nneedle\nafter\n", encoding="utf-8")
    (search_dir / "other.txt").write_text("unrelated\n", encoding="utf-8")
    search_tool = RgTool(working_dir=str(search_dir), restrict_to_workspace=True)
    result = await search_tool.execute(args=["-n", "-C1", "-g", "*.py", "needle", "."])
    assert "2:needle" in result
    assert "before" in result and "after" in result
    assert "Exit code: 0" in result
    config = tmp_path / "rg.conf"
    config.write_text("--pre=nonexistent-filter\n", encoding="utf-8")
    monkeypatch.setenv("RIPGREP_CONFIG_PATH", str(config))
    configured = RgTool(working_dir=str(search_dir), allowed_env_keys=["RIPGREP_CONFIG_PATH"])
    assert "2:needle" in await configured.execute(args=["-n", "needle", "."])
    files = await search_tool.execute(args=["--files", "-g", "*.py", "."])
    assert "source.py" in files
    absent = await search_tool.execute(args=["absent", "."])
    assert "Exit code: 1" in absent

    # Native arguments preserve spaces and shell metacharacters without shell interpretation.
    chars_dir = tmp_path / "chars"
    chars_dir.mkdir()
    text = 'hello world | $HOME > output; "quoted" & $(echo hi)'
    (chars_dir / "space name.txt").write_text(text + "\n", encoding="utf-8")
    chars_result = await RgTool(working_dir=str(chars_dir)).execute(
        args=["-n", "-F", "--", text, "space name.txt"],
    )
    assert f"1:{text}" in chars_result
    assert "Exit code: 0" in chars_result

    # Native search works with interactive exec session polling.
    session_dir = tmp_path / "session"
    session_dir.mkdir()
    (session_dir / "source.txt").write_text("needle\n", encoding="utf-8")
    manager = ExecSessionManager()
    session_tool = RgTool(working_dir=str(session_dir), session_manager=manager)
    try:
        session_result = await session_tool.execute(args=["-n", "needle", "."], yield_time_ms=0)
        session = re.search(r"session_id:\s*([0-9a-f]+)", session_result)
        if session:
            poll = await manager.write(
                session_id=session.group(1), chars=None, close_stdin=False, terminate=False,
                yield_time_ms=10000, max_output_chars=1000,
            )
            session_result += poll.output
            assert poll.exit_code == 0
        assert "1:needle" in session_result
    finally:
        await manager.close_all()

    # Direct search finds rg via configured path_prepend even when PATH is empty.
    path_dir = tmp_path / "configured_path"
    path_dir.mkdir()
    installed = shutil.which("rg")
    assert installed
    # Keep installed launchers with their adjacent files (e.g. Scoop's .shim).
    bin_dir = os.path.dirname(installed)
    with monkeypatch.context() as mp:
        mp.setenv("PATH", "")
        version_result = await RgTool(working_dir=str(path_dir), path_prepend=bin_dir).execute(
            args=["--version"],
        )
        assert "ripgrep" in version_result
        assert "Exit code: 0" in version_result


async def test_direct_process_limits_timeout_and_cancellation(tmp_path, monkeypatch):
    # Output truncation limit is enforced.
    limit_dir = tmp_path / "limit"
    limit_dir.mkdir()
    limit_result = await ExecTool(working_dir=str(limit_dir)).execute(
        command=[sys.executable, "-c", "print('x' * 4000)"], max_output_chars=1000,
    )
    assert "chars truncated" in limit_result
    assert "Exit code: 0" in limit_result

    # Timeout terminates long-running process with max_runtime reason.
    timeout_dir = tmp_path / "timeout"
    timeout_dir.mkdir()
    timeout_result = await ExecTool(working_dir=str(timeout_dir)).execute(
        command=[sys.executable, "-c", "import time; time.sleep(20)"], timeout=1,
        yield_time_ms=5000,
    )
    assert "Reason: max_runtime" in timeout_result
    assert "Exit code:" in timeout_result

    # Task cancellation reaps the spawned child process.
    cancel_dir = tmp_path / "cancel"
    cancel_dir.mkdir()
    spawned = asyncio.Event()
    children = []
    original_spawn = processes.spawn_process_tree

    async def capture(*args, **kwargs):
        tree = await original_spawn(*args, **kwargs)
        children.append(tree.process)
        spawned.set()
        return tree

    with monkeypatch.context() as mp:
        mp.setattr(processes, "spawn_process_tree", capture)
        task = asyncio.create_task(ExecTool(working_dir=str(cancel_dir)).execute(
            command=[sys.executable, "-c", "import time; time.sleep(20)"],
        ))
        await asyncio.wait_for(spawned.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert isinstance(children[0].returncode, int)


def test_direct_search_preserves_sandbox_and_arguments(tmp_path, monkeypatch):
    args = ["rg", "-F", "hello | $HOME; 'world'", "."]
    for backend in ("bwrap", "seatbelt"):
        case_dir = tmp_path / backend
        case_dir.mkdir()
        trusted_bin = case_dir / "trusted-bin"
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.agent.tools.shell._IS_WINDOWS", False)
            mp.setattr(
                "nanobot.agent.tools.shell.shutil.which",
                lambda name, tb=trusted_bin, **_kwargs: str(tb / os.path.basename(name)),
            )
            prepared = RgTool(working_dir=str(case_dir), sandbox=backend)._prepare_command(args)
            assert isinstance(prepared, _PreparedCommand), backend
            assert isinstance(prepared.command, list), backend
            assert prepared.command[0] == str(trusted_bin / ("bwrap" if backend == "bwrap" else "sandbox-exec")), backend
            assert prepared.command[-2] == "-c", backend
            inner_command = prepared.command[-1].split("\n")[-1]
            assert shlex.split(inner_command) == args, backend
