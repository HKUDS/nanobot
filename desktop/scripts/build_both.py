"""Build both native desktop packages from one prepared core lock on this host."""

import argparse
import os
import platform
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def build(system: str, machine: str) -> None:
    for channel in ("stable", "beta"):
        env = os.environ.copy()
        if system == "Windows":
            command = ["pwsh", "-NoProfile", "-File", "scripts/build.ps1", "-Channel", channel]
            if channel == "beta":
                command.append("-SkipWheel")
        elif system == "Darwin" and machine in {"arm64", "x86_64"}:
            target = "macos-arm64" if machine == "arm64" else "macos-x64"
            command = ["scripts/macos/build.sh", target]
            env["DESKTOP_CHANNEL"] = channel
            if channel == "beta":
                env["SKIP_WHEEL"] = "1"
        elif system == "Linux" and machine in {"x86_64", "aarch64"}:
            command = [sys.executable, "scripts/build_linux.py", "--channel", channel]
            if channel == "beta":
                command.append("--skip-wheel")
        else:
            raise SystemExit(f"Unsupported native desktop target: {system} {machine}")
        subprocess.run(command, cwd=ROOT, env=env, check=True)


if __name__ == "__main__":
    argparse.ArgumentParser(description=__doc__).parse_args()
    build(platform.system(), platform.machine())
