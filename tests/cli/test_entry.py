import os
import subprocess
import sys
from pathlib import Path

import pytest

from nanobot.cli import entry
from nanobot.cli.entry import _agent_invocation_args, _native_tui_candidate
from nanobot.installation_lock import InstallationBusyError, installation_access, installation_id


def test_cli_routing_and_tui_candidate_classification() -> None:
    # Root command routes to agent without copying agent options.
    assert _agent_invocation_args([]) == []
    assert _agent_invocation_args(["agent", "--theme", "dark"]) == ["--theme", "dark"]
    assert _agent_invocation_args(["--workspace", "./project"]) == [
        "--workspace",
        "./project",
    ]
    assert _agent_invocation_args(["-mhello"]) == ["-mhello"]

    # Root metadata flags and subcommands stay on the root CLI.
    for args in (
        ["--help"],
        ["--version"],
        ["--home", "./instance", "onboard"],
        ["--home=./instance", "webui"],
        ["--install-completion"],
        ["gateway"],
        ["webui"],
    ):
        assert _agent_invocation_args(args) is None, args

    # Native TUI candidates use the lightweight entrypoint; classic / one-shot / non-agent do not.
    for args in (
        ["agent"],
        ["agent", "--session", "websocket:chat"],
        ["agent", "--theme=light"],
    ):
        assert _native_tui_candidate(args), args
    for args in (
        ["agent", "--classic"],
        ["agent", "-m", "hello"],
        ["agent", "-mhello"],
        ["agent", "--message=hello"],
        ["status"],
    ):
        assert not _native_tui_candidate(args), args


def test_entry_main_dispatches_root_alias_and_desktop_target(monkeypatch) -> None:
    from nanobot.cli import desktop_target

    # Root alias dispatches the shared agent command with normalized process identity.
    calls: dict[str, object] = {}
    with monkeypatch.context() as mp:
        mp.setattr(entry.sys, "argv", ["nanobot", "-m", "hello"])
        mp.setattr(
            entry,
            "set_cli_process_identity",
            lambda args: calls.__setitem__("identity", args),
        )
        mp.setattr(entry, "configure_windows_console", lambda: None)
        mp.setattr(
            entry,
            "_run_agent",
            lambda args, *, prog_name: calls.update(args=args, prog_name=prog_name),
        )
        entry.main()

    assert calls == {
        "identity": ["agent", "-m", "hello"],
        "args": ["-m", "hello"],
        "prog_name": "nanobot",
    }

    # Desktop-handled bare invocation exits without starting the Python agent.
    with monkeypatch.context() as mp:
        mp.setattr(entry.sys, "argv", ["nanobot"])
        mp.setattr(entry, "set_cli_process_identity", lambda _args: None)
        mp.setattr(entry, "configure_windows_console", lambda: None)
        mp.setattr(desktop_target, "dispatch_bare_desktop_target", lambda _args: 0)
        mp.setattr(
            entry,
            "_run_agent",
            lambda *_args, **_kwargs: pytest.fail("Python agent must not start"),
        )
        entry.main()


def test_cli_subprocess_completion_and_lazy_gateway_imports(tmp_path: Path) -> None:
    # 1) Root shell completion exposes root subcommands.
    env = os.environ.copy()
    env.update(
        {
            "_NANOBOT_COMPLETE": "complete_bash",
            "COMP_WORDS": "nanobot ",
            "COMP_CWORD": "1",
        }
    )
    completion_script = (
        "import sys; "
        "from nanobot.cli.entry import main; "
        "sys.argv = ['nanobot']; "
        "main()"
    )
    completion = subprocess.run(
        [sys.executable, "-c", completion_script],
        cwd=Path(__file__).parents[2],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert completion.returncode == 0, completion.stderr
    assert {"agent", "gateway", "webui"} <= set(completion.stdout.splitlines())
    assert "not supported" not in completion.stderr

    # 2) Foreground gateway checks config without importing interactive prompt_toolkit.
    config = tmp_path / "config.json"
    config.write_text("{", encoding="utf-8")
    gateway_script = """\
import sys
from typer.testing import CliRunner
from nanobot.cli.commands import app

result = CliRunner().invoke(app, ['gateway', '--foreground', '--config', sys.argv[1]])
assert result.exit_code == 1 and 'Check again after editing' in result.stdout, result.output
assert 'prompt_toolkit' not in sys.modules
"""
    gateway_result = subprocess.run(
        [sys.executable, "-c", gateway_script, str(config)],
        cwd=Path(__file__).parents[2],
        capture_output=True,
        text=True,
        check=False,
    )
    assert gateway_result.returncode == 0, gateway_result.stderr

    # 3) Version and gateway status answer without loading the agent runtime or HTTP clients.
    inspect_script = """\
import sys
from typer.testing import CliRunner
from nanobot.cli.commands import app

runner = CliRunner()
version = runner.invoke(app, ['--version'])
assert version.exit_code == 0 and 'nanobot v' in version.stdout, version.output
status = runner.invoke(app, ['--home', sys.argv[1], 'gateway', 'status'])
assert status.exit_code == 0, status.output
heavy = {'nanobot.cli.gateway_runtime', 'nanobot.agent.loop', 'nanobot.optional_features', 'httpx'}
assert not heavy & set(sys.modules), sorted(heavy & set(sys.modules))
"""
    inspect_result = subprocess.run(
        [sys.executable, "-c", inspect_script, str(tmp_path / "home")],
        cwd=Path(__file__).parents[2],
        capture_output=True,
        text=True,
        check=False,
    )
    assert inspect_result.returncode == 0, inspect_result.stderr


def test_installation_update_lock_and_recovery_gating(tmp_path, monkeypatch, capsys) -> None:
    # 1) Regular commands refuse dispatch during an active update.
    refuse_dir = tmp_path / "refuse"
    refuse_dir.mkdir()
    capsys.readouterr()
    with monkeypatch.context() as mp:
        mp.setattr(Path, "home", classmethod(lambda cls, _d=refuse_dir: _d))
        mp.setattr(sys, "prefix", str(refuse_dir / "environment"))
        mp.setattr(sys, "argv", ["nanobot", "gateway"])
        mp.setattr(entry, "_dispatch", lambda: pytest.fail("Runtime dispatched during update"))
        with installation_access(updating=True):
            with pytest.raises(SystemExit) as result:
                entry.main()
    assert result.value.code == 1
    assert "being updated" in capsys.readouterr().err

    # 2) `update` command variants bypass runtime lock to reach their own lease/recovery.
    for idx, args in enumerate((["update"], ["--home", "/test", "update"], ["--home=/test", "update"])):
        case_dir = tmp_path / f"update_{idx}"
        case_dir.mkdir()
        called = []
        with monkeypatch.context() as mp:
            mp.setattr(Path, "home", classmethod(lambda cls, _d=case_dir: _d))
            mp.setattr(sys, "prefix", str(case_dir / "environment"))
            mp.setattr(sys, "argv", ["nanobot", *args])
            mp.setattr(entry, "_dispatch", lambda _c=called: _c.append(True))
            with installation_access(updating=True):
                entry.main()
        assert called == [True], args

    # 3) Saved update recovery (`update --job ...`) owns the runtime lease before app imports.
    for idx, args in enumerate(
        (["update", "--job", "saved-id"], ["--home=/test", "update", "--job=saved-id", "--retry-handoff"])
    ):
        case_dir = tmp_path / f"recovery_{idx}"
        case_dir.mkdir()
        entered = []

        def dispatch(_e=entered):
            with pytest.raises(InstallationBusyError):
                with installation_access(updating=True):
                    pytest.fail("Recovery imported without a runtime lease")
            _e.append(True)

        with monkeypatch.context() as mp:
            mp.setattr(Path, "home", classmethod(lambda cls, _d=case_dir: _d))
            mp.setattr(sys, "prefix", str(case_dir / "environment"))
            mp.setattr(sys, "argv", ["nanobot", *args])
            mp.setattr(entry, "_dispatch", dispatch)
            entry.main()
            assert entered == [True], args
            with installation_access(updating=True):
                with pytest.raises(SystemExit):
                    entry.main()
            assert entered == [True], args

    # 4) Interrupted installation allows stop/status/logs while blocking restart.
    for action, allowed in (("stop", True), ("status", True), ("logs", True), ("restart", False)):
        case_dir = tmp_path / f"interrupted_{action}"
        case_dir.mkdir()
        called = []
        with monkeypatch.context() as mp:
            mp.setattr(Path, "home", classmethod(lambda cls, _d=case_dir: _d))
            mp.setattr(sys, "prefix", str(case_dir / "environment"))
            pending = case_dir / ".nanobot/run" / f"update-{installation_id()[:16]}.pending"
            pending.parent.mkdir(parents=True)
            pending.write_text("incomplete")
            mp.setattr(sys, "argv", ["nanobot", "--home", str(case_dir / "profile"), "gateway", action])
            mp.setattr(entry, "_dispatch", lambda _c=called: _c.append(True))
            if allowed:
                entry.main()
                assert called == [True], action
            else:
                with pytest.raises(SystemExit):
                    entry.main()
                assert not called, action
