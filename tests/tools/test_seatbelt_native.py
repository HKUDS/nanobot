"""Exercise the kernel policy, not merely the presence of SBPL text.

Linux/Windows CI retain the portable generation tests in test_sandbox.py.
These native tests use only isolated fixtures and a loopback HTTP service.
"""

import re
import shlex
import shutil
import sys
import tempfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest

from nanobot.agent.tools.shell import ExecTool

pytestmark = pytest.mark.skipif(
    sys.platform != "darwin" or shutil.which("sandbox-exec") is None,
    reason="requires native macOS Seatbelt",
)


@contextmanager
def _isolated_layout(base_dir: Path, monkeypatch):
    base_dir.mkdir(parents=True, exist_ok=True)
    root = base_dir.resolve()
    with tempfile.TemporaryDirectory(prefix="nanobot-seatbelt-peer-", dir="/tmp") as peer:
        paths = {
            "workspace": root / 'project with "quotes',
            "config": root / "config.json",
            "media": root / "media",
            "peer": Path(peer).resolve(),
        }
        paths["workspace"].mkdir()
        paths["media"].mkdir()
        paths["config"].write_text("synthetic-config")
        paths["ro"] = paths["workspace"] / "readonly"
        paths["ro"].mkdir()
        paths["rw"] = paths["peer"] / "cache"
        paths["rw"].mkdir()
        for name in ("workspace", "media", "peer", "ro", "rw"):
            (paths[name] / "sentinel").write_text("synthetic-data")
        paths["link"] = paths["workspace"] / "outside-link"
        paths["link"].symlink_to(paths["peer"], target_is_directory=True)
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda p=paths: p["media"])
            yield paths


async def run_script(paths, script):
    workspace = paths["workspace"]
    (workspace / "probe.sh").write_text(script)
    tool = ExecTool(
        working_dir=str(workspace), sandbox="seatbelt",
        sandbox_ro_binds=[str(paths["ro"])], sandbox_rw_binds=[str(paths["rw"])],
    )
    return str(await tool.execute(command="sh probe.sh", timeout=5))


def completed(result):
    match = re.fullmatch(r"(?:(.*)\n)?Exit code: (-?\d+)\nElapsed: \d+\.\ds", result, re.DOTALL)
    assert match, result
    return match.group(1) or "", int(match.group(2))


async def test_native_read_and_write_policy(tmp_path, monkeypatch):
    for target in ("workspace", "media", "ro", "rw"):
        with _isolated_layout(tmp_path / f"read_ok_{target}", monkeypatch) as layout:
            result = await run_script(layout, f"cat {shlex.quote(str(layout[target] / 'sentinel'))}")
            assert completed(result) == ("synthetic-data", 0), target

    for target in ("config", "peer", "link"):
        with _isolated_layout(tmp_path / f"read_deny_{target}", monkeypatch) as layout:
            path = layout[target] if target == "config" else layout[target] / "sentinel"
            result = await run_script(layout, f"cat {shlex.quote(str(path))}")
            assert "Operation not permitted" in result, target
            assert "synthetic-" not in result

    for target in ("workspace", "rw"):
        with _isolated_layout(tmp_path / f"write_ok_{target}", monkeypatch) as layout:
            path = layout[target] / "sentinel"
            result = await run_script(layout, f"printf changed > {shlex.quote(str(path))}")
            assert completed(result) == ("", 0), target
            assert path.read_text() == "changed"

    for target in ("config", "peer", "link", "ro", "media"):
        with _isolated_layout(tmp_path / f"write_deny_{target}", monkeypatch) as layout:
            path = layout[target] if target == "config" else layout[target] / "sentinel"
            before = path.read_text()
            result = await run_script(layout, f"printf changed > {shlex.quote(str(path))}")
            assert "Operation not permitted" in result, target
            assert path.read_text() == before


async def test_native_environment_git_launcher_and_network(tmp_path, monkeypatch):
    with _isolated_layout(tmp_path / "env", monkeypatch) as layout:
        # Apple mktemp with no template prefers confstr's host temp directory even
        # when TMPDIR is set. Use an explicit template; do not expose host scratch.
        scratch = await run_script(
            layout, 'printf "%s\\n" "$HOME"; mktemp "$TMPDIR/probe.XXXXXX" && printf ok > /dev/null',
        )
        assert "STDERR" not in scratch
        assert completed(scratch)[1] == 0
        assert all(line.startswith(str(layout["workspace"])) for line in scratch.splitlines()[:2])

        git_res = await run_script(layout, "git --version")
        assert "git version " in git_res
        assert completed(git_res)[1] == 0

        workspace = layout["workspace"]
        impostor = workspace / "sandbox-exec"
        impostor.write_text("#!/bin/sh\nprintf shadowed-launcher")
        impostor.chmod(0o700)
        launcher_tool = ExecTool(
            working_dir=str(workspace), sandbox="seatbelt", path_prepend=str(workspace),
        )
        launcher_res = str(await launcher_tool.execute(command="printf real-sandbox", timeout=5))
        assert completed(launcher_res) == ("real-sandbox", 0)

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"network-ok")

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                net_res = await run_script(
                    layout, f"curl --noproxy '*' --max-time 2 -sS http://127.0.0.1:{server.server_port}",
                )
                assert completed(net_res) == ("network-ok", 0)
            finally:
                server.shutdown()
                thread.join(timeout=3)


async def test_native_readonly_ancestor_rename_and_sibling_writes(tmp_path, monkeypatch):
    for target in ("ro", "media"):
        for ancestor in ("tree", "tree/branch"):
            slug = f"{target}_{ancestor.replace('/', '_')}"
            with _isolated_layout(tmp_path / slug, monkeypatch) as layout:
                workspace = layout["workspace"]
                protected = workspace / "tree" / "branch" / "readonly"
                protected.mkdir(parents=True)
                sentinel = protected / "sentinel"
                sentinel.write_text("synthetic-readonly")
                layout[target] = protected
                moved_sentinel = Path("shifted") / protected.relative_to(workspace / ancestor) / "sentinel"

                result = await run_script(
                    layout,
                    f"mv {ancestor} shifted && printf changed > {shlex.quote(str(moved_sentinel))}",
                )
                assert "Operation not permitted" in result, slug
                assert sentinel.read_text() == "synthetic-readonly"
                assert not (workspace / "shifted").exists()

    with _isolated_layout(tmp_path / "siblings", monkeypatch) as layout:
        workspace = layout["workspace"]
        protected = workspace / "tree" / "readonly"
        protected.mkdir(parents=True)
        layout["ro"] = protected

        result = await run_script(
            layout,
            "mkdir tree/sibling && printf writable > tree/sibling/file && "
            "mv tree/sibling tree/renamed && rm tree/renamed/file && rmdir tree/renamed",
        )
        assert completed(result) == ("", 0)
        assert protected.is_dir()
        assert not (workspace / "tree" / "renamed").exists()


async def test_native_rw_override_ancestor_policy_and_case_sensitivity(tmp_path, monkeypatch):
    for override in ("root", "parent", "child"):
        with _isolated_layout(tmp_path / f"override_{override}", monkeypatch) as layout:
            workspace = layout["workspace"]
            protected = workspace / "tree" / "readonly"
            writable = protected / "cache"
            writable.mkdir(parents=True)
            layout["ro"] = protected
            layout["rw"] = {"root": protected, "parent": protected.parent, "child": writable}[override]

            result = await run_script(layout, "printf writable > tree/readonly/cache/file")
            assert completed(result) == ("", 0), override
            assert (writable / "file").read_text() == "writable"

            mv_res = await run_script(layout, "mv tree shifted")
            if override == "child":
                assert "Operation not permitted" in mv_res
                assert protected.is_dir()
            else:
                assert completed(mv_res) == ("", 0)
                assert (workspace / "shifted" / "readonly" / "cache" / "file").read_text() == "writable"

    for override in ("root", "parent"):
        with _isolated_layout(tmp_path / f"case_{override}", monkeypatch) as layout:
            workspace = layout["workspace"]
            protected = workspace / "Tree" / "ReadOnly"
            protected.mkdir(parents=True)
            sentinel = protected / "sentinel"
            sentinel.write_text("synthetic-readonly")
            alias = workspace / "tree" / "readonly"
            alias.mkdir(parents=True, exist_ok=True)
            same_directory = alias.samefile(protected)
            layout["ro"] = protected
            layout["rw"] = alias if override == "root" else alias.parent

            write_res = await run_script(layout, "printf writable > tree/readonly/other")
            assert completed(write_res) == ("", 0)
            mv_res = await run_script(layout, "mv Tree shifted")

            if same_directory:
                assert completed(mv_res) == ("", 0)
                assert (workspace / "shifted" / "ReadOnly" / "other").read_text() == "writable"
            else:
                # On a case-sensitive volume the distinct RW directory must not remove
                # protection from Tree/ReadOnly, even though its spelling differs only by case.
                assert "Operation not permitted" in mv_res
                assert sentinel.read_text() == "synthetic-readonly"


async def test_native_cwd_handling_for_failed_and_nested_paths(tmp_path, monkeypatch):
    for cwd_kind in ("missing", "file"):
        for idx, separator in enumerate(("; ", "\n", " || ")):
            with _isolated_layout(tmp_path / f"cwd_{cwd_kind}_{idx}", monkeypatch) as layout:
                workspace = layout["workspace"]
                cwd = workspace / "unusable"
                if cwd_kind == "file":
                    cwd.write_text("not-a-directory")
                tool = ExecTool(working_dir=str(workspace), sandbox="seatbelt")

                result = str(await tool.execute(
                    command=f"printf first > first{separator}printf second > second",
                    working_dir=str(cwd), timeout=5,
                ))
                assert "cd:" in result
                assert completed(result)[1] != 0
                assert not (workspace / "first").exists()
                assert not (workspace / "second").exists()

    with _isolated_layout(tmp_path / "cwd_nested", monkeypatch) as layout:
        workspace = layout["workspace"]
        cwd = workspace / "nested 'directory"
        cwd.mkdir()
        tool = ExecTool(working_dir=str(workspace), sandbox="seatbelt")

        result = str(await tool.execute(
            command="printf first > first; printf second > second",
            working_dir=str(cwd), timeout=5,
        ))
        assert completed(result) == ("", 0)
        assert (cwd / "first").read_text() == "first"
        assert (cwd / "second").read_text() == "second"
        assert not (workspace / "second").exists()
