import socket
import subprocess
import sys
from pathlib import Path

import pytest

from scripts.verify_installed_release import (
    _wait_for_closed_listeners,
    gateway_probe,
    host_environment,
    webui_assets,
)


def test_probe_waits_for_listener_teardown_after_redirector_exit(monkeypatch):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        with pytest.raises(ValueError, match="listener remained reachable"):
            _wait_for_closed_listeners((port,), timeout=0)
        monkeypatch.setattr("scripts.verify_installed_release.time.sleep", lambda _: listener.close())
        _wait_for_closed_listeners((port,))


def test_isolation_retains_windows_cpu_identity_without_developer_paths():
    environment = {"SYSTEMROOT": r"C:\Windows", "PROCESSOR_ARCHITECTURE": "AMD64",
                   "PROCESSOR_ARCHITEW6432": "AMD64", "PATH": r"C:\dev\bun",
                   "PYTHONPATH": r"C:\checkout", "NANOBOT_TUI_BIN": r"C:\old\tui.exe"}
    expected = {key: environment[key] for key in (
        "SYSTEMROOT", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432",
    )}
    assert host_environment(environment) == expected
    assert host_environment(host_environment(environment)) == expected


@pytest.fixture
def frontend(tmp_path):
    built = tmp_path / "_app/immutable"
    for name, content in {
        "entry/start.aaaaaaa1.js": 'import"../chunks/bbbbbb-2.js";import("./other.js");"../../node_modules/punycode.js"',
        "chunks/bbbbbb-2.js": 'const lazy=["../nodes/1.ddddddd4.js","../assets/1.eeeeeee5.css"]',
        "nodes/1.ddddddd4.js": "import`../entry/start.aaaaaaa1.js`",
        "assets/1.eeeeeee5.css": "@font-face{src:url(./font.fffffff6.woff2)}",
        "assets/font.fffffff6.woff2": "font",
    }.items():
        (built / name).parent.mkdir(parents=True, exist_ok=True)
        (built / name).write_text(content, encoding="utf-8")
    (tmp_path / "index.html").write_text('<link href="/_app/immutable/entry/start.aaaaaaa1.js">')
    return tmp_path


def test_assets_cover_lazy_files_not_only_initial_html(frontend):
    built = {path.relative_to(frontend).as_posix()
             for path in (frontend / "_app").rglob("*") if path.is_file()}
    assert webui_assets(frontend) == built


@pytest.mark.parametrize("name", ["nodes/1.ddddddd4.js", "assets/font.fffffff6.woff2"])
def test_missing_or_empty_lazy_file_fails_even_if_entrypoint_exists(frontend, name):
    path = frontend / "_app/immutable" / name
    path.write_text("")
    with pytest.raises(ValueError, match=f"Missing or empty.*{name}"):
        webui_assets(frontend)
    path.unlink()
    with pytest.raises(ValueError, match=f"Missing or empty.*{name}"):
        webui_assets(frontend)


@pytest.mark.parametrize(("html", "error"), [
    ('<link href="/_app/immutable/entry/start.old00000.js">', "Missing or empty"),
    ("<main>no scripts</main>", "no compiled entrypoint"),
    ('<link href="/../outside.aaaaaaa1.js">', "no compiled entrypoint"),
])
def test_page_that_does_not_match_its_files_is_refused(frontend, html, error):
    (frontend / "index.html").write_text(html)
    with pytest.raises(ValueError, match=error):
        webui_assets(frontend)


@pytest.mark.parametrize("options", [[], ["--gateway"]])
def test_probe_requires_isolated_python_before_importing_source(tmp_path, options):
    script = Path(__file__).resolve().parents[1] / "scripts/verify_installed_release.py"
    report = tmp_path / "report.json"
    result = subprocess.run(
        [sys.executable, str(script), "--version", "0.3.6.dev1", "--commit", "a" * 40,
         "--report", str(report), *options], capture_output=True, text=True, timeout=10,
    )
    assert result.returncode == 2
    assert "python -I" in result.stderr
    assert not report.exists()


def test_gateway_probe_reports_failed_cli_start_and_reaps_its_child(tmp_path, monkeypatch, capsys):
    popen = subprocess.Popen
    children = []

    def failed_cli(command, **kwargs):
        child = popen([command[0], "-I", "-c",
                       "print('candidate startup failed'); raise SystemExit(7)"], **kwargs)
        children.append(child)
        return child

    monkeypatch.setattr(subprocess, "Popen", failed_cli)
    with pytest.raises(ValueError, match="exited before readiness: 7"):
        gateway_probe("0.3.6.dev1", tmp_path / "gateway")
    assert len(children) == 1 and children[0].poll() == 7
    assert "candidate startup failed" in capsys.readouterr().err
