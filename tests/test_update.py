from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest
import typer
from packaging.version import Version
from typer.testing import CliRunner

from nanobot import update
from nanobot.cli.update import update as update_command
from nanobot.installation_lock import installation_access, installation_id, pending_update_path
from nanobot.optional_features import install_packages


def git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(root), *args], check=True, capture_output=True, text=True,
    ).stdout.strip()


def _create_checkout(base_dir: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    upstream = base_dir / "upstream"
    upstream.mkdir()
    git(upstream, "init", "--initial-branch=main")
    git(upstream, "config", "user.name", "Update test")
    git(upstream, "config", "user.email", "test@example.invalid")
    (upstream / "file").write_text("first", encoding="utf-8")
    git(upstream, "add", ".")
    git(upstream, "commit", "-m", "first")
    root = base_dir / "checkout"
    git(base_dir, "clone", str(upstream), str(root))
    monkeypatch.setattr(update, "source_checkout", lambda: root)
    return root, upstream


@pytest.fixture
def isolated_update(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.delenv("RENDER", raising=False)
    if Path("/.dockerenv").exists():
        pytest.skip("Self-update intentionally refuses containers")
    monkeypatch.setattr(update, "latest_release", lambda: "0.3.5")
    monkeypatch.setattr(update, "__version__", "0.3.4")
    monkeypatch.setattr(update, "_installed_version", lambda: Version(update.__version__))
    monkeypatch.setattr(update, "update_blocked_reason", lambda **kwargs: "")
    monkeypatch.setattr(update, "_checked", lambda *args, **kwargs: json.dumps(["0.3.5", "/env/nanobot/__init__.py"]))
    install = Mock()
    monkeypatch.setattr(update, "_install", install)
    return install


def test_source_checkout_update_and_safety_guards(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. Source update fast-forwards the current branch.
    ff_dir = tmp_path / "fast_forward"
    ff_dir.mkdir()
    with monkeypatch.context() as mp:
        root, upstream = _create_checkout(ff_dir, mp)
        (upstream / "file").write_text("second", encoding="utf-8")
        git(upstream, "commit", "-am", "second")
        assert update._prepare_source(lambda _: None) == root
        assert git(root, "rev-parse", "HEAD") == git(upstream, "rev-parse", "HEAD")
        assert git(root, "branch", "--show-current") == "main"

    # 2. Release install clones a managed source checkout and reuses it on repeat update.
    managed_dir = tmp_path / "managed"
    managed_dir.mkdir()
    with monkeypatch.context() as mp:
        _, upstream = _create_checkout(managed_dir, mp)
        mp.setattr(update, "source_checkout", lambda: None)
        mp.setattr(Path, "home", lambda: managed_dir)
        mp.setattr(update, "_SOURCE_URL", str(upstream))
        root = update._prepare_source(lambda _: None)
        assert root == managed_dir / ".nanobot/src" / installation_id()[:16]
        assert git(root, "rev-parse", "HEAD") == git(upstream, "rev-parse", "HEAD")
        assert update._prepare_source(lambda _: None) == root

    # 3. Local uncommitted changes are preserved and dev preflight failure does not mark incomplete.
    dirty_dir = tmp_path / "dirty"
    dirty_dir.mkdir()
    with monkeypatch.context() as mp:
        root, _ = _create_checkout(dirty_dir, mp)
        (root / "file").write_text("my edits", encoding="utf-8")
        before = git(root, "rev-parse", "HEAD")
        with pytest.raises(update.UpdateError, match="local changes"):
            update._prepare_source(lambda _: None)
        assert (root / "file").read_text() == "my edits"
        assert git(root, "rev-parse", "HEAD") == before

        if not Path("/.dockerenv").exists():
            mp.setattr(Path, "home", lambda: dirty_dir)
            mp.delenv("RENDER", raising=False)
            mp.setattr(update, "update_blocked_reason", lambda **kwargs: "")
            mp.setattr(update, "ensure_bun", lambda **kwargs: "bun")
            mp.setattr(update, "_install", Mock())
            with pytest.raises(update.UpdateError, match="local changes") as error:
                update.update_installation(dev=True)
            assert not error.value.needs_repair
            assert not update.incomplete_update()

    # 4. Local commits prevent fast-forward and leave HEAD untouched.
    local_commit_dir = tmp_path / "local_commit"
    local_commit_dir.mkdir()
    with monkeypatch.context() as mp:
        root, _ = _create_checkout(local_commit_dir, mp)
        git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
            "commit", "--allow-empty", "-m", "local")
        before = git(root, "rev-parse", "HEAD")
        with pytest.raises(update.UpdateError, match="cannot fast-forward"):
            update._prepare_source(lambda _: None)
        assert git(root, "rev-parse", "HEAD") == before


def test_release_update_editable_wheel_noop_and_downgrade_policies(
    isolated_update: Mock, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Editable installation performs second force-reinstall pass for same version.
    with monkeypatch.context() as mp:
        mp.setattr(update, "_is_editable", lambda: True)
        result = update.update_installation(output=lambda _: None)
        assert result == {"version": "0.3.5", "source": "pypi", "requires_restart": True}
        assert isolated_update.call_args_list[0].args == (["nanobot-ai==0.3.5"],)
        assert isolated_update.call_args_list[1].args == (
            ["--force-reinstall", "--no-deps", "nanobot-ai==0.3.5"],
        )

    # 2. Wheel installation upgrades once without force-reinstall.
    isolated_update.reset_mock()
    with monkeypatch.context() as mp:
        mp.setattr(update, "_is_editable", lambda: False)
        update.update_installation(output=lambda _: None)
        isolated_update.assert_called_once_with(["nanobot-ai==0.3.5"], upgrade=True)

    # 3. Same-version wheel is a no-op that does not install or require restart.
    isolated_update.reset_mock()
    with monkeypatch.context() as mp:
        mp.setattr(update, "__version__", "0.3.5")
        mp.setattr(update, "_is_editable", lambda: False)
        assert not update.update_installation()["requires_restart"]
        isolated_update.assert_not_called()
        assert not update.incomplete_update()

    # 4. Preview version refuses silent downgrade to stable unless allow_downgrade=True.
    isolated_update.reset_mock()
    with monkeypatch.context() as mp:
        mp.setattr(update, "__version__", "0.3.6.dev2026101001")
        with pytest.raises(update.UpdateError, match="allow-downgrade"):
            update.update_installation()
        isolated_update.assert_not_called()
        assert not update.incomplete_update()
        mp.setattr(update, "_is_editable", lambda: False)
        assert update.update_installation(allow_downgrade=True)["requires_restart"]
        assert not update.incomplete_update()


def test_release_update_locks_markers_verification_and_retry(
    isolated_update: Mock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. In-use installation (live runtime or another updater) is never modified.
    for updating, label in ((False, "live-runtime"), (True, "another-updater")):
        case_dir = tmp_path / label
        case_dir.mkdir()
        isolated_update.reset_mock()
        with monkeypatch.context() as mp:
            mp.setattr(Path, "home", lambda d=case_dir: d)
            with installation_access(updating=updating):
                with pytest.raises(update.UpdateError, match="installation is in use"):
                    update.update_installation(output=lambda _: None)
            isolated_update.assert_not_called()
            assert not update.incomplete_update()

    # 2. Post-install verification runs in fresh interpreter (-I -c then -c) and detects mismatch.
    verify_dir = tmp_path / "verify_mismatch"
    verify_dir.mkdir()
    isolated_update.reset_mock()
    with monkeypatch.context() as mp:
        mp.setattr(Path, "home", lambda: verify_dir)
        mp.setattr(update, "_is_editable", lambda: False)
        checked = Mock(return_value=json.dumps(["0.3.4", "/env/nanobot/__init__.py"]))
        mp.setattr(update, "_checked", checked)
        with pytest.raises(update.UpdateError, match="expected 0.3.5"):
            update.update_installation(output=lambda _: None)
        assert checked.call_args_list[0].args[0][:3] == [sys.executable, "-I", "-c"]
        assert checked.call_args_list[1].args[0][:2] == [sys.executable, "-c"]

    # 3. Shadowed restart path is rejected even with matching version metadata.
    shadow_dir = tmp_path / "shadowed"
    shadow_dir.mkdir()
    isolated_update.reset_mock()
    with monkeypatch.context() as mp:
        mp.setattr(Path, "home", lambda: shadow_dir)
        mp.setattr(update, "_is_editable", lambda: False)
        mp.setattr(update, "_checked", Mock(side_effect=[
            json.dumps(["0.3.5", "/env/nanobot/__init__.py"]),
            json.dumps(["0.3.5", "/checkout/nanobot/__init__.py"]),
        ]))
        with pytest.raises(update.UpdateError, match="restart would load a different") as error:
            update.update_installation(output=lambda _: None)
        assert error.value.needs_repair
        assert update.incomplete_update()

    # 4. Failed install retains incomplete marker until a successful retry clears it.
    retry_dir = tmp_path / "retry"
    retry_dir.mkdir()
    isolated_update.reset_mock()
    with monkeypatch.context() as mp:
        mp.setattr(Path, "home", lambda: retry_dir)
        mp.setattr(update, "_is_editable", lambda: False)
        isolated_update.side_effect = update.UpdateError("package install failed")
        with pytest.raises(update.UpdateError, match="No automatic rollback") as error:
            update.update_installation()
        assert error.value.needs_repair
        assert update.incomplete_update()
        isolated_update.side_effect = None
        update.update_installation()
        assert not update.incomplete_update()

    # 5. Legacy retry cannot overwrite an exact schema v2 worker job marker.
    worker_dir = tmp_path / "worker_job"
    worker_dir.mkdir()
    isolated_update.reset_mock()
    with monkeypatch.context() as mp:
        mp.setattr(Path, "home", lambda: worker_dir)
        marker = pending_update_path()
        marker.parent.mkdir(parents=True)
        marker.write_text('{"schema_version":2,"job_id":"an-exact-job","version":"0.3.5"}')
        with pytest.raises(update.UpdateError, match="saved update job") as error:
            update.update_installation()
        assert error.value.needs_repair
        isolated_update.assert_not_called()
        assert marker.exists()


def test_real_python_restart_resolution_detects_cwd_shadowing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import venv

    env = tmp_path / "env"
    venv.EnvBuilder(with_pip=False).create(env)
    executable = env / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    site = Path(subprocess.check_output([
        str(executable), "-I", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))",
    ], text=True).strip())
    package = site / "nanobot"
    package.mkdir()
    (package / "__init__.py").write_text("__version__ = '0.3.5'\n", encoding="utf-8")
    checkout = tmp_path / "source"
    (checkout / "nanobot").mkdir(parents=True)
    (checkout / "nanobot/__init__.py").write_text("__version__ = '0.3.5'\n", encoding="utf-8")
    monkeypatch.setattr(sys, "executable", str(executable))
    monkeypatch.chdir(checkout)
    with pytest.raises(update.UpdateError, match="different nanobot package"):
        update._verify_installation("0.3.5", "pypi")
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PYTHONPATH", raising=False)
    update._verify_installation("0.3.5", "pypi")


def test_installer_bootstrap_and_dependency_preservation(monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. Bootstraps via uv (translating --force-reinstall -> --reinstall) or ensurepip only when pip is missing.
    for has_uv in (False, True):
        calls: list[list[str]] = []

        def run(command, _calls=calls, **kwargs):
            _calls.append(command)
            if len(_calls) == 1:
                return subprocess.CompletedProcess(command, 1, "", "No module named pip")
            return subprocess.CompletedProcess(command, 0, "", "")

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.optional_features.shutil.which", lambda _, u=has_uv: "uv" if u else None)
            result = install_packages(["--force-reinstall", "--no-deps", "nanobot-ai==0.3.5"], "update", runner=run)
            assert result.ok
            if has_uv:
                assert calls[1][:5] == ["uv", "pip", "install", "--python", sys.executable]
                assert "--reinstall" in calls[1]
                assert "--force-reinstall" not in calls[1]
                assert "--no-deps" in calls[1]
            else:
                assert calls[1] == [sys.executable, "-m", "ensurepip", "--upgrade"]
                assert calls[2] == calls[0]

    # 2. Preserves satisfied dependencies with --upgrade-strategy only-if-needed.
    runner = Mock(return_value=subprocess.CompletedProcess([], 0, "", ""))
    assert install_packages(["nanobot-ai==0.3.5"], "update", upgrade=True, runner=runner).ok
    command = runner.call_args.args[0]
    assert command[:4] == [sys.executable, "-m", "pip", "install"]
    assert command[command.index("--upgrade-strategy") + 1] == "only-if-needed"
    assert "--force-reinstall" not in command


def test_cli_update_check_and_dev_flags(monkeypatch: pytest.MonkeyPatch) -> None:
    app = typer.Typer()
    app.command()(update_command)

    # 1. --check is read-only.
    with monkeypatch.context() as mp:
        mp.setattr(update, "latest_release", lambda: "9.0.0")
        install = Mock()
        mp.setattr(update, "update_installation", install)
        result = CliRunner().invoke(app, ["--check"])
        assert result.exit_code == 0
        assert "Latest release: 9.0.0" in result.stdout
        install.assert_not_called()

    # 2. --dev and --update-dev explicitly pass dev=True.
    for flag in ("--dev", "--update-dev"):
        with monkeypatch.context() as mp:
            install = Mock(return_value={"version": "0.3.5", "requires_restart": True})
            mp.setattr(update, "update_installation", install)
            assert CliRunner().invoke(app, [flag]).exit_code == 0, flag
            assert install.call_args.kwargs["dev"] is True


def test_windows_launcher_backup_restore_and_recovery(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    # 1. Replaces running launcher via backup file and cleans backup on success.
    replace_dir = tmp_path / "replace"
    replace_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(sys, "platform", "win32")
        mp.setattr(update.sysconfig, "get_path", lambda _: str(replace_dir))
        launcher = replace_dir / "nanobot.exe"
        launcher.write_bytes(b"old")
        with update._release_windows_launchers():
            assert not launcher.exists()
            assert (replace_dir / ".nanobot.exe.update-backup").read_bytes() == b"old"
            launcher.write_bytes(b"new")
        assert launcher.read_bytes() == b"new"
        assert not (replace_dir / ".nanobot.exe.update-backup").exists()

    # 2. Restores original launcher after a failed install.
    restore_dir = tmp_path / "restore"
    restore_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(sys, "platform", "win32")
        mp.setattr(update.sysconfig, "get_path", lambda _: str(restore_dir))
        launcher = restore_dir / "nanobot.exe"
        launcher.write_bytes(b"old")
        with pytest.raises(update.UpdateError):
            with update._release_windows_launchers():
                raise update.UpdateError("offline")
        assert launcher.read_bytes() == b"old"

    # 3. Recovers orphaned launcher backup left by an interrupted update.
    recover_dir = tmp_path / "recover"
    recover_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setattr(sys, "platform", "win32")
        mp.setattr(update.sysconfig, "get_path", lambda _: str(recover_dir))
        (recover_dir / ".nanobot.exe.update-backup").write_bytes(b"old")
        with update._release_windows_launchers():
            pass
        assert (recover_dir / "nanobot.exe").read_bytes() == b"old"


def test_blocked_environments_refuse_in_place_updates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. Source checkout blocks release switch while permitting dev update.
    checkout_dir = tmp_path / "source_block"
    checkout_dir.mkdir()
    with monkeypatch.context() as mp:
        _create_checkout(checkout_dir, mp)
        mp.setattr(sys, "prefix", "/test/venv")
        mp.setattr(sys, "base_prefix", "/test/python")
        assert "outside the checkout" in update.update_blocked_reason()
        assert update.update_blocked_reason(dev=True) == ""

    # 2. Tool manager environments (uv tool, pipx) are never overwritten.
    for receipt, command in (
        ("uv-receipt.toml", "uv tool upgrade"),
        ("pipx_metadata.json", "pipx upgrade"),
    ):
        tool_dir = tmp_path / receipt.replace(".", "_")
        tool_dir.mkdir()
        (tool_dir / receipt).write_text("owned by installer", encoding="utf-8")
        with monkeypatch.context() as mp:
            mp.setattr(sys, "prefix", str(tool_dir))
            assert command in update.update_blocked_reason()
            assert command in update.update_blocked_reason(dev=True)

    # 3. Application-owned runtime refuses package updates before discovery for both release and dev.
    if not Path("/.dockerenv").exists():
        for dev in (False, True):
            app_dir = tmp_path / f"app_owned_{dev}"
            app_dir.mkdir()
            marker = app_dir / "nanobot-application"
            marker.write_text("Update through the application.\n")
            # A desktop installer can use uv to build its private runtime.
            (app_dir / "uv-receipt.toml").touch()
            discovery = Mock()
            installer = Mock()
            with monkeypatch.context() as mp:
                mp.setattr(sys, "prefix", str(app_dir))
                mp.delenv("RENDER", raising=False)
                mp.setattr(update, "latest_release", discovery)
                mp.setattr(update, "_install", installer)
                with pytest.raises(update.UpdateError, match="belongs to the desktop app"):
                    update.update_installation(dev=dev)
                discovery.assert_not_called()
                installer.assert_not_called()
                assert marker.read_text() == "Update through the application.\n"


@pytest.fixture
def installed_release(tmp_path, monkeypatch, create_integration_env):
    """Install a tiny local wheel with real pip, without touching the user's env."""
    import zipfile

    env = tmp_path / "env"
    executable = create_integration_env(env)
    wheels = tmp_path / "wheels"
    wheels.mkdir()
    files = {
        "nanobot/__init__.py": "__version__ = '0.3.5'\n",
        "nanobot/web/dist/index.html": "<html>bundled UI</html>",
        "nanobot_ai-0.3.5.dist-info/METADATA": "Metadata-Version: 2.1\nName: nanobot-ai\nVersion: 0.3.5\n",
        "nanobot_ai-0.3.5.dist-info/WHEEL": "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    }
    record = "nanobot_ai-0.3.5.dist-info/RECORD"
    files[record] = "".join(f"{name},,\n" for name in [*files, record])
    with zipfile.ZipFile(wheels / "nanobot_ai-0.3.5-py3-none-any.whl", "w") as wheel:
        for name, content in files.items():
            wheel.writestr(name, content)
    monkeypatch.setenv("PIP_NO_INDEX", "1")
    monkeypatch.setenv("PIP_FIND_LINKS", str(wheels))
    monkeypatch.setenv("PIP_DISABLE_PIP_VERSION_CHECK", "1")
    monkeypatch.setenv("PIP_CONFIG_FILE", os.devnull)
    monkeypatch.setenv("PIP_NO_CACHE_DIR", "1")
    for name in ("PIP_TARGET", "PIP_PREFIX", "PIP_USER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("PYTHONPATH", raising=False)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(sys, "executable", str(executable))
    monkeypatch.setattr(sys, "prefix", str(env))
    get_path = update.sysconfig.get_path
    monkeypatch.setattr(update.sysconfig, "get_path", lambda name, *args, **kwargs: (
        str(env / "Scripts") if name == "scripts" else get_path(name, *args, **kwargs)
    ))
    monkeypatch.setattr(update, "latest_release", lambda: "0.3.5")
    monkeypatch.setattr(update, "__version__", "0.3.5")
    monkeypatch.setattr(update, "update_blocked_reason", lambda **kwargs: "")
    monkeypatch.setattr(update, "_is_editable", lambda: False)
    update._install(["nanobot-ai==0.3.5"])
    site = Path(subprocess.check_output([
        str(executable), "-I", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))",
    ], text=True).strip())
    return site / "nanobot/web/dist/index.html"


def test_installed_release_retry_downgrade_and_external_update(
    installed_release: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Old gateway cannot silently downgrade a newer shared installation.
    with monkeypatch.context() as mp:
        mp.setattr(update, "__version__", "0.3.3")
        mp.setattr(update, "latest_release", lambda: "0.3.4")
        install = Mock(wraps=update._install)
        mp.setattr(update, "_install", install)
        with pytest.raises(update.UpdateError, match="allow-downgrade"):
            update.update_installation(output=lambda _: None)
        install.assert_not_called()
        assert installed_release.is_file()
        assert not update.incomplete_update()

    # 2. Old gateway detects newer installed package and requires restart without reinstalling.
    with monkeypatch.context() as mp:
        mp.setattr(update, "__version__", "0.3.4")
        install = Mock()
        mp.setattr(update, "_install", install)
        result = update.update_installation(output=lambda _: None)
        assert result["version"] == "0.3.5" and result["requires_restart"]
        install.assert_not_called()

    # 3. Retry after incomplete update restores missing same-version package files.
    installed_release.unlink()
    update._mark_installing()
    result = update.update_installation(output=lambda _: None)
    assert installed_release.read_text() == "<html>bundled UI</html>"
    assert result["requires_restart"]
    assert not update.incomplete_update()
