"""Check the installed Debian candidate on a disposable Linux runner."""

import argparse
import json
import runpy
import subprocess
import tempfile
from pathlib import Path

from release_manifest import ROOT, digest, linux_target, load


def smoke(channel: str) -> None:
    beta = channel == "beta"
    app = Path("/opt/nanobot-beta" if beta else "/opt/nanobot-desktop")
    target = linux_target()
    spec, tools = load(target)
    manifest = json.loads((app / "manifest.json").read_bytes())
    assert manifest["runtimeIdentifier"] == target
    assert manifest["nanobot"]["commit"] == spec["nanobot"]["commit"]
    assert digest(app / "constraints.txt") == tools["constraintsSha256"]
    assert (app / "venv/nanobot-application").is_file()
    for notice in ("primp-MIT.txt", "uv-MIT.txt", "uv-APACHE.txt"):
        installed = app / "venv" / notice
        if beta or notice == "primp-MIT.txt":
            assert digest(installed) == digest(ROOT / "resources/notices" / notice)
        else:
            assert not installed.exists()
    subprocess.run([app / "venv/bin/python", "-IB", "-c",
                    "import sys, sysconfig; assert sys.base_prefix == sysconfig.get_config_var('prefix') == sys.argv[1]",
                    app / "python"], check=True)
    assert (app / "uv").exists() == beta
    if beta:
        assert digest(app / "uv") == tools["uv"]["executableSha256"]

    launcher = app / "nanobot"
    assert launcher.stat().st_mode & 0o001  # Root owns the package; regular users launch it.
    # Load the installed zipapp and its GTK types without activating the window.
    host = runpy.run_path(str(launcher), run_name="desktop_smoke")
    edition = host["edition"]
    assert edition.BETA == beta
    entry = Path("/usr/share/applications") / f"{edition.ID}.desktop"
    subprocess.run(["desktop-file-validate", entry], check=True)
    assert f'Exec="{launcher}"' in entry.read_text().splitlines()
    with tempfile.TemporaryDirectory() as directory:
        gateway = host["Gateway"](Path(directory) / "profile", beta)
        try:
            gateway.start(app)
            assert gateway.session and gateway.session.current(gateway.config)
        finally:
            gateway.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("channel", choices=("stable", "beta"))
    smoke(parser.parse_args().channel)
