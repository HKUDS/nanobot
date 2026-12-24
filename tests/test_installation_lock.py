import os
import selectors
import stat
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

import pytest

from nanobot.data_access import data_access
from nanobot.installation_lock import (
    InstallationBusyError,
    file_access,
    installation_access,
    installation_state_dir,
)
from nanobot.update_worker import read_record, write_record
from nanobot.utils.atomic_file import (
    _open_snapshot,
    atomic_write_lines,
    atomic_write_text,
    io_path,
    read_atomic_bytes,
)

_CHILD = """
import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[4])
from nanobot.installation_lock import installation_access
Path.home = classmethod(lambda cls: Path(sys.argv[1]))
sys.prefix = sys.argv[2]
with installation_access(updating=sys.argv[3] == 'update'):
    print(os.getpid(), flush=True)
    sys.stdin.read(1)
"""


@contextmanager
def child_lease(home: Path, prefix: str, *, updating: bool = False):
    process = subprocess.Popen(
        [sys._base_executable, "-I", "-S", "-c", _CHILD, str(home), prefix,
         "update" if updating else "runtime", str(Path(__file__).resolve().parents[1])],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        assert process.stdout.readline().strip() == str(process.pid), process.stderr.read()
        yield process
    finally:
        if process.poll() is None:
            process.stdin.write("x")
            process.stdin.flush()
        process.communicate(timeout=10)


@pytest.fixture
def isolated_installation(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.setattr(sys, "prefix", str(tmp_path / "installation with spaces"))
    return tmp_path


def assert_update_lease_released():
    deadline = time.monotonic() + (5 if sys.platform == "win32" else 0)
    while True:
        try:
            with installation_access(updating=True):
                return
        except InstallationBusyError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.01)


def test_multiple_runtimes_block_update_until_last_process_exits(isolated_installation):
    with child_lease(isolated_installation, sys.prefix) as first:
        with child_lease(isolated_installation, sys.prefix):
            with installation_access():
                pass
            with pytest.raises(InstallationBusyError, match="Stop its nanobot gateways"):
                with installation_access(updating=True):
                    pytest.fail("Update entered a busy installation")
            first.kill()
            first.wait(timeout=10)
            with pytest.raises(InstallationBusyError):
                with installation_access(updating=True):
                    pytest.fail("Another live runtime was ignored")
        assert_update_lease_released()


def test_update_blocks_startup_and_concurrent_update_and_crash_releases_lease(isolated_installation):
    with child_lease(isolated_installation, sys.prefix, updating=True) as worker:
        with pytest.raises(InstallationBusyError, match="being updated"):
            with installation_access():
                pytest.fail("Runtime entered an updating installation")
        with pytest.raises(InstallationBusyError):
            with installation_access(updating=True):
                pytest.fail("Concurrent updater entered")
        worker.kill()
        worker.wait(timeout=10)
        assert_update_lease_released()


def test_other_installation_does_not_block_runtime(isolated_installation):
    with child_lease(isolated_installation, sys.prefix + "-other", updating=True):
        with installation_access():
            pass


def test_interrupted_installation_refuses_startup_but_allows_repair(isolated_installation):
    pending = isolated_installation / ".nanobot/run" / f"update-{installation_state_dir().name[:16]}.pending"
    pending.parent.mkdir(parents=True)
    pending.write_text("An older updater was interrupted")
    with pytest.raises(InstallationBusyError, match="previous update did not finish"):
        with installation_access():
            pytest.fail("Runtime used partially replaced files")
    with installation_access(updating=True):
        pass
    with installation_access(allow_incomplete=True):
        pass
    with child_lease(isolated_installation, sys.prefix, updating=True):
        with pytest.raises(InstallationBusyError, match="being updated"):
            with installation_access(allow_incomplete=True):
                pytest.fail("A diagnostic command raced the active installer")


def test_aliases_share_installation_lock(isolated_installation, tmp_path):
    environment = Path(sys.prefix)
    environment.mkdir()
    alias = tmp_path / "alias"
    try:
        alias.symlink_to(environment, target_is_directory=True)
    except OSError:
        pytest.skip("Directory symlinks are not enabled for this account")
    with child_lease(isolated_installation, str(alias), updating=True):
        with pytest.raises(InstallationBusyError):
            with installation_access():
                pytest.fail("Alias bypassed installation lease")


@pytest.mark.skipif(sys.platform != "win32", reason="NTFS security descriptors")
def test_installation_lock_grants_account_access_independent_of_owner(isolated_installation, monkeypatch):
    with installation_access():
        pass
    monkeypatch.setenv("NANOBOT_TEST_LOCK_DIR", str(installation_state_dir()))
    result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", """
        $ErrorActionPreference = 'Stop'
        $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $dir = $env:NANOBOT_TEST_LOCK_DIR
        $directoryAcl = [IO.Directory]::GetAccessControl($dir)
        if (!$directoryAcl.AreAccessRulesProtected) { throw 'unprotected lock directory' }
        $fileAcl = [IO.File]::GetAccessControl([IO.Path]::Combine($dir, 'runtime.lock'))
        foreach ($acl in $directoryAcl, $fileAcl) {
            $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
            $allowed = @($rules | Where-Object AccessControlType -eq Allow | ForEach-Object { $_.IdentityReference.Value })
            if ($user -notin $allowed) { throw "missing account ACE: $acl" }
            if ($allowed | Where-Object { $_ -notin @($user, 'S-1-5-18', 'S-1-5-32-544') }) { throw 'unexpected grant' }
            $full = [Security.AccessControl.FileSystemRights]::FullControl
            if (!($rules | Where-Object { $_.IdentityReference.Value -eq $user -and ($_.FileSystemRights -band $full) -eq $full })) {
                throw "incomplete account access: $acl"
            }
        }
    """], capture_output=True, text=True, errors="replace", timeout=30)
    assert result.returncode == 0, result.stderr


def _win_record_path(root: Path, length: int) -> Path:
    root = Path(str(root).removeprefix("\\\\?\\"))
    padding = length - len(str(root)) - len("\\status.json") - 1
    assert 0 < padding < 255
    path = root / ("d" * padding) / "status.json"
    assert path.is_absolute() and len(str(path)) == length
    return path


def _win_fixture_path(path: Path) -> Path:
    return Path("\\\\?\\" + str(path))


@pytest.mark.skipif(sys.platform != "win32", reason="Windows filesystem semantics")
@pytest.mark.parametrize("length", [228, 280], ids=["long-sibling", "long-target"])
@pytest.mark.parametrize("kind", ["text", "lines"])
def test_atomic_io(tmp_path: Path, length: int, kind: str) -> None:
    target = _win_record_path(tmp_path, length)
    sibling = target.with_name(f".{target.name}.{'0' * 32}.tmp")
    assert len(str(sibling)) == length + 38 > 260
    if kind == "lines":
        _win_fixture_path(target.parent).mkdir(parents=True)

    def write(text: str) -> None:
        if kind == "text":
            atomic_write_text(target, text)
        else:
            atomic_write_lines(target, [text])

    suffix = b"" if kind == "text" else b"\n"
    write("old")
    with _open_snapshot(target) as previous:
        write("new")
        assert previous.read() == b"old" + suffix
        assert read_atomic_bytes(target) == b"new" + suffix
    assert read_atomic_bytes(target, max_bytes=2) == b"ne"
    assert list(_win_fixture_path(target.parent).glob("*.tmp")) == []


@pytest.mark.skipif(sys.platform != "win32", reason="Windows filesystem semantics")
@pytest.mark.parametrize("length", [228, 280], ids=["long-sibling", "long-target"])
def test_update_record(tmp_path: Path, length: int) -> None:
    target = _win_record_path(tmp_path, length)
    _win_fixture_path(target.parent).mkdir(parents=True)
    write_record(target, {"state": "ready"})
    assert read_record(target) == {"state": "ready"}
    with _open_snapshot(target) as previous:
        write_record(target, {"state": "stopping"})
        assert previous.read() == b'{"state":"ready"}\n'
        assert read_record(target) == {"state": "stopping"}


@pytest.mark.skipif(sys.platform != "win32", reason="Windows filesystem semantics")
@pytest.mark.parametrize("kind", ["text", "lines"])
def test_readonly_record_keeps_old_value(tmp_path: Path, kind: str) -> None:
    target = _win_record_path(tmp_path, 228)
    _win_fixture_path(target.parent).mkdir(parents=True)
    _win_fixture_path(target).write_bytes(b"kept\n")
    target.chmod(stat.S_IREAD)
    try:
        with pytest.raises(PermissionError):
            if kind == "text":
                atomic_write_text(target, "new\n")
            else:
                atomic_write_lines(target, ["new"])
        assert read_atomic_bytes(target) == b"kept\n"
        assert list(_win_fixture_path(target.parent).glob("*.tmp")) == []
    finally:
        target.chmod(stat.S_IWRITE)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows filesystem semantics")
def test_long_file_lease(tmp_path: Path) -> None:
    target = _win_record_path(tmp_path, 280).with_suffix(".lock")
    with file_access(target, exclusive=False):
        with file_access(target, exclusive=False):
            with pytest.raises(BlockingIOError):
                with file_access(target, exclusive=True):
                    pytest.fail("An updater acquired a live runtime's lease")
    with file_access(target, exclusive=True):
        with pytest.raises(BlockingIOError):
            with file_access(target, exclusive=False):
                pytest.fail("A runtime entered an updating installation")
    with file_access(target, exclusive=False):
        pass


@pytest.mark.skipif(sys.platform != "win32", reason="Windows filesystem semantics")
def test_io_path_spelling(tmp_path: Path) -> None:
    ordinary = tmp_path / "nested" / ".." / "status.json"
    extended = _win_fixture_path(tmp_path / "status.json")
    assert io_path(ordinary) == extended
    assert io_path(extended) == extended
    assert io_path(Path(r"\\server\share\updates\status.json")) == Path(
        r"\\?\UNC\server\share\updates\status.json"
    )


@pytest.mark.skipif(sys.platform != "win32", reason="Windows filesystem semantics")
def test_relative_atomic_io(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    target = Path("relative state") / "status.json"
    atomic_write_text(target, "old")
    with _open_snapshot(target) as previous:
        atomic_write_text(target, "new")
        assert previous.read() == b"old"
        assert read_atomic_bytes(target) == b"new"


_EXEC_PROGRAM = "import os,sys; print(os.getpid(), flush=True); sys.stdin.read(1)"
_EXEC_WRAPPER = """
import os,sys
from pathlib import Path
from nanobot.data_access import data_access
from nanobot.installation_lock import installation_access
Path.home = classmethod(lambda cls: Path(sys.argv[1]))
with installation_access(updating=True, environment=sys.argv[2]) as installation:
    with data_access([sys.argv[3]], updating=True) as data:
        with installation.inherit_for_exec(), data.inherit_for_exec():
            os.execve(sys.executable, [sys.executable, '-I', '-c', sys.argv[4]], os.environ)
"""


def _exec_ready(process):
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        assert selector.select(timeout=10), "Installer did not become ready"
    assert process.stdout.readline().strip() == str(process.pid)


def _exec_finish(process):
    if process.poll() is None:
        process.kill()
    process.communicate(timeout=10)


@pytest.mark.skipif(os.name != "posix", reason="POSIX exec handoff only")
@pytest.mark.parametrize("crash", [False, True])
def test_exec_retains_both_leases_until_installer_exits(tmp_path, monkeypatch, crash):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    environment, store = tmp_path / "installation", tmp_path / "sessions"
    process = subprocess.Popen(
        [sys.executable, "-c", _EXEC_WRAPPER, str(tmp_path), str(environment), str(store), _EXEC_PROGRAM],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        _exec_ready(process)
        for updating in (False, True):
            with pytest.raises(InstallationBusyError):
                with installation_access(updating=updating, environment=environment):
                    pytest.fail("Exec lost the installation lease")
        with pytest.raises(InstallationBusyError, match="data is in use"):
            with data_access([store / "conversation.jsonl"]):
                pytest.fail("Exec lost the overlapping store lease")
        with data_access([tmp_path / "other sessions"]):
            pass
        if crash:
            process.kill()
        else:
            process.stdin.write("x")
            process.stdin.flush()
        process.wait(timeout=10)
    finally:
        _exec_finish(process)
    with installation_access(updating=True, environment=environment), data_access([store], updating=True):
        pass


@pytest.mark.skipif(os.name != "posix", reason="POSIX exec handoff only")
@pytest.mark.parametrize("high_stdout_fd", [False, True])
def test_failed_exec_does_not_leak_leases_to_later_children(tmp_path, monkeypatch, high_stdout_fd):
    if high_stdout_fd:
        import fcntl
        import resource

        if resource.getrlimit(resource.RLIMIT_NOFILE)[0] <= 1024:
            pytest.skip("Process limit cannot reproduce a stdout FD outside select()'s range")
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    environment, store = tmp_path / "installation", tmp_path / "sessions"
    process = None
    try:
        with (installation_access(updating=True, environment=environment) as installation,
              data_access([store], updating=True) as data):
            with pytest.raises(FileNotFoundError):
                with installation.inherit_for_exec(), data.inherit_for_exec():
                    os.execve(str(tmp_path / "missing-installer"), ["missing-installer"], os.environ)
            process = subprocess.Popen(
                [sys.executable, "-I", "-c", _EXEC_PROGRAM], close_fds=False,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            if high_stdout_fd:
                descriptor = fcntl.fcntl(process.stdout.fileno(), fcntl.F_DUPFD_CLOEXEC, 1024)
                process.stdout.close()
                process.stdout = os.fdopen(descriptor)
            _exec_ready(process)
        assert process.poll() is None
        with installation_access(updating=True, environment=environment), data_access([store], updating=True):
            pass
    finally:
        if process is not None:
            _exec_finish(process)
