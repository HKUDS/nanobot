from __future__ import annotations

import os
import subprocess
from contextlib import nullcontext
from pathlib import Path

import pytest

from nanobot.webui.build import (
    ensure_webui_bundle,
    inspect_webui_bundle,
    pick_webui_build_runner,
)
from nanobot.webui.dev import (
    WebUIDevError,
    WebUIDevServer,
    run_webui_dev_server,
    start_webui_dev_server,
    webui_dev_browser_url,
    webui_dev_proxy_target,
)

_MTIME_BASE_NS = 1_700_000_000_000_000_000
_MTIME_STEP_NS = 5_000_000_000


def _touch(path: Path, *, mtime_ns: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(path.name, encoding="utf-8")
    if mtime_ns < 1_000_000_000_000_000:
        mtime_ns = _MTIME_BASE_NS + mtime_ns * _MTIME_STEP_NS
    os.utime(path, ns=(mtime_ns, mtime_ns))


def test_inspect_webui_bundle_ignores_packaged_install_without_source(tmp_path: Path) -> None:
    source = tmp_path / "site-packages" / "webui"
    dist = tmp_path / "site-packages" / "nanobot" / "web" / "dist"
    _touch(dist / "index.html", mtime_ns=20)

    status = inspect_webui_bundle(source_dir=source, dist_dir=dist)

    assert status.source_available is False
    assert status.stale is False
    assert status.reason == "no_source"


def test_inspect_webui_bundle_marks_missing_dist_stale(tmp_path: Path) -> None:
    source = tmp_path / "webui"
    dist = tmp_path / "nanobot" / "web" / "dist"
    _touch(source / "package.json", mtime_ns=10)

    status = inspect_webui_bundle(source_dir=source, dist_dir=dist)

    assert status.source_available is True
    assert status.dist_available is False
    assert status.stale is True
    assert status.reason == "missing_dist"


def test_inspect_webui_bundle_detects_source_newer_than_dist(tmp_path: Path) -> None:
    source = tmp_path / "webui"
    dist = tmp_path / "nanobot" / "web" / "dist"
    _touch(source / "package.json", mtime_ns=10)
    _touch(source / "src" / "App.tsx", mtime_ns=30)
    _touch(dist / "index.html", mtime_ns=20)

    status = inspect_webui_bundle(source_dir=source, dist_dir=dist)

    assert status.stale is True
    assert status.reason == "source_newer"
    assert status.newest_source == source / "src" / "App.tsx"


def test_inspect_webui_bundle_detects_channel_owned_ui_source(tmp_path: Path) -> None:
    source = tmp_path / "webui"
    dist = tmp_path / "nanobot" / "web" / "dist"
    channel_ui = tmp_path / "nanobot" / "channels" / "example" / "webui" / "index.tsx"
    _touch(source / "package.json", mtime_ns=10)
    _touch(dist / "index.html", mtime_ns=20)
    _touch(channel_ui, mtime_ns=30)

    status = inspect_webui_bundle(source_dir=source, dist_dir=dist)

    assert status.needs_build is True
    assert status.reason == "source_newer"
    assert status.newest_source == channel_ui


@pytest.mark.parametrize("asset", [
    "packages/client-events/notifications.ts", "packages/client-core/client-run-ledger.ts", "nanobot/command/locales/core.json",
])
def test_shared_client_assets_make_existing_bundle_stale(tmp_path: Path, asset: str) -> None:
    source = tmp_path / "webui"
    dist = tmp_path / "nanobot/web/dist"
    shared = tmp_path / asset
    _touch(source / "package.json", mtime_ns=10)
    _touch(dist / "index.html", mtime_ns=20)
    _touch(shared, mtime_ns=30)
    status = inspect_webui_bundle(source_dir=source, dist_dir=dist)
    assert status.needs_build
    assert status.newest_source == shared


def test_inspect_webui_bundle_accepts_fresh_dist(tmp_path: Path) -> None:
    source = tmp_path / "webui"
    dist = tmp_path / "nanobot" / "web" / "dist"
    _touch(source / "package.json", mtime_ns=10)
    _touch(source / "src" / "App.tsx", mtime_ns=20)
    _touch(dist / "index.html", mtime_ns=30)

    status = inspect_webui_bundle(source_dir=source, dist_dir=dist)

    assert status.stale is False
    assert status.reason == "fresh"


def test_generated_messages_do_not_make_bundle_stale(tmp_path: Path) -> None:
    source = tmp_path / "app"
    dist = tmp_path / "nanobot" / "web" / "dist"
    _touch(source / "package.json", mtime_ns=10)
    _touch(dist / "index.html", mtime_ns=20)
    _touch(source / "src" / "lib" / "paraglide" / "messages.js", mtime_ns=30)

    assert not inspect_webui_bundle(source_dir=source, dist_dir=dist).stale

    _touch(source / "messages" / "en.json", mtime_ns=30)
    assert inspect_webui_bundle(source_dir=source, dist_dir=dist).stale


def test_ensure_webui_bundle_auto_builds_stale_dist(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr("nanobot.webui.build.bun_environment", lambda _: nullcontext({"PATH": "bun"}))
    source = tmp_path / "webui"
    dist = tmp_path / "nanobot" / "web" / "dist"
    _touch(source / "package.json", mtime_ns=10)
    _touch(source / "src" / "App.tsx", mtime_ns=30)
    _touch(dist / "index.html", mtime_ns=20)
    commands: list[tuple[str, ...]] = []

    def fake_run(command, *, cwd: Path, check: bool, env: dict[str, str], timeout: int) -> None:
        commands.append(tuple(command))
        assert cwd == source
        assert check is True
        assert "PATH" in env
        assert timeout == 900
        if command == ["bun", "--bun", "run", "build"]:
            _touch(dist / "index.html", mtime_ns=40)

    status = ensure_webui_bundle(
        mode="auto",
        source_dir=source,
        dist_dir=dist,
        runner="bun",
        subprocess_run=fake_run,
    )

    assert status.stale is False
    assert commands == [("bun", "install", "--frozen-lockfile", "--force"),
                        ("bun", "--bun", "run", "build")]


def test_pick_webui_build_runner_returns_resolved_executable(monkeypatch) -> None:
    bun_shim = r"C:\tools\npm\bun.CMD"

    monkeypatch.setattr(
        "nanobot.webui.build.shutil.which",
        lambda candidate: bun_shim if candidate == "bun" else None,
    )

    assert pick_webui_build_runner() == bun_shim


def test_ensure_webui_bundle_warns_without_building(tmp_path: Path) -> None:
    source = tmp_path / "webui"
    dist = tmp_path / "nanobot" / "web" / "dist"
    _touch(source / "package.json", mtime_ns=10)
    _touch(source / "src" / "App.tsx", mtime_ns=30)
    _touch(dist / "index.html", mtime_ns=20)
    messages: list[str] = []

    status = ensure_webui_bundle(
        mode="warn",
        source_dir=source,
        dist_dir=dist,
        output=messages.append,
    )

    assert status.stale is True
    assert messages
    assert "Run `cd" in messages[0]


class _FakeProcess:
    def __init__(self) -> None:
        self.pid = 123
        self.returncode: int | None = None
        self.terminated = False
        self.killed = False

    def poll(self) -> int | None:
        return self.returncode

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = 0

    def kill(self) -> None:
        self.killed = True
        self.returncode = -9

    def wait(self, *, timeout: float) -> int:
        if self.returncode is None:
            raise subprocess.TimeoutExpired("vite", timeout)
        return self.returncode


def _write_webui_source(source: Path, *, with_vite: bool = True) -> Path:
    source.mkdir(parents=True)
    (source / "package.json").write_text("{}", encoding="utf-8")
    (source / "bun.lock").write_text("", encoding="utf-8")
    vite_cli = source / "node_modules" / "vite" / "bin" / "vite.js"
    if with_vite:
        vite_cli.parent.mkdir(parents=True)
        vite_cli.write_text("", encoding="utf-8")
    return vite_cli


@pytest.mark.parametrize("port", [5173, 5174])
def test_dev_urls_preserve_secret_and_target_only_the_backend_origin(port: int) -> None:
    webui_url = "http://127.0.0.1:8899/#/?bootstrapSecret=secret"

    assert webui_dev_browser_url(webui_url, port=port) == (
        f"http://127.0.0.1:{port}/#/?bootstrapSecret=secret"
    )
    assert webui_dev_proxy_target(webui_url) == "http://127.0.0.1:8899"


@pytest.mark.parametrize("port", [5173, 5174])
def test_start_webui_dev_server_uses_vite_directly_and_sets_proxy_target(
    monkeypatch,
    tmp_path: Path,
    port: int,
) -> None:
    source = tmp_path / "webui"
    vite_cli = _write_webui_source(source)
    process = _FakeProcess()
    popen_calls: list[tuple[list[str], dict[str, object]]] = []
    reachability = iter((False, True))
    output: list[str] = []

    def fake_popen(command: list[str], **kwargs):
        popen_calls.append((command, kwargs))
        return process

    monkeypatch.setattr(
        "nanobot.webui.dev.shutil.which",
        lambda name: "node" if name == "node" else None,
    )

    server = start_webui_dev_server(
        target_url="http://127.0.0.1:8899",
        port=port,
        source_dir=source,
        runner="bun",
        environ={"EXISTING": "value"},
        output=output.append,
        popen=fake_popen,
        endpoint_reachable=lambda *_args, **_kwargs: next(reachability),
        sleep=lambda _seconds: None,
    )

    assert server.process is process
    command, kwargs = popen_calls[0]
    assert command == ["node", str(vite_cli), "--port", str(port), "--strictPort",
                       "--logLevel", "warn", "--clearScreen", "false"]
    assert kwargs["cwd"] == source
    assert kwargs["env"] == {
        "EXISTING": "value",
        "NANOBOT_API_URL": "http://127.0.0.1:8899",
    }
    assert output == []


def test_dev_server_installs_locked_dependencies_when_vite_is_missing(tmp_path: Path) -> None:
    source = tmp_path / "webui"
    vite_cli = _write_webui_source(source, with_vite=False)
    commands: list[list[str]] = []
    process = _FakeProcess()
    reachability = iter((False, True))

    def fake_run(command: list[str], *, cwd: Path, check: bool):
        commands.append(command)
        assert cwd == source
        assert check is True
        vite_cli.parent.mkdir(parents=True)
        vite_cli.write_text("", encoding="utf-8")
        return subprocess.CompletedProcess(command, 0)

    start_webui_dev_server(
        target_url="http://127.0.0.1:8765",
        source_dir=source,
        runner="bun",
        popen=lambda *_args, **_kwargs: process,
        subprocess_run=fake_run,
        endpoint_reachable=lambda *_args, **_kwargs: next(reachability),
        sleep=lambda _seconds: None,
    )

    assert commands == [["bun", "install", "--frozen-lockfile"]]


def test_dev_server_requires_a_source_checkout(tmp_path: Path) -> None:
    with pytest.raises(WebUIDevError, match="source checkout"):
        start_webui_dev_server(
            target_url="http://127.0.0.1:8765",
            source_dir=tmp_path / "missing",
        )


def test_dev_server_stop_terminates_and_reaps_the_direct_process() -> None:
    process = _FakeProcess()
    server = WebUIDevServer(process=process)

    server.stop()

    assert process.terminated is True
    assert process.killed is False
    assert process.returncode == 0


def test_dev_server_reports_an_unexpected_exit() -> None:
    process = _FakeProcess()
    process.returncode = 23
    server = WebUIDevServer(process=process)

    with pytest.raises(WebUIDevError, match=r"exited unexpectedly \(code 23\)"):
        server.ensure_running()


def test_dev_server_context_stops_the_child(monkeypatch) -> None:
    process = _FakeProcess()
    process.returncode = 0
    server = type("Server", (), {"process": process})()
    stopped: list[bool] = []
    server.stop = lambda: stopped.append(True)
    monkeypatch.setattr("nanobot.webui.dev.start_webui_dev_server", lambda **_kwargs: server)

    with run_webui_dev_server(target_url="unused") as running:
        assert running is server

    assert stopped == [True]
