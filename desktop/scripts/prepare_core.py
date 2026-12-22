"""Resolve a desktop core once, or replay the exact inputs on another builder."""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import subprocess
import sys
from pathlib import Path

from release_manifest import (
    CORE,
    LOCK,
    ROOT,
    core_version,
    digest,
    linux_target,
    linux_uv,
    read_lock,
    require_clean_source,
    require_uv_version,
    staged_output,
    toolchain,
    validate,
)

UPSTREAM = "https://github.com/HKUDS/nanobot.git"


def checkout(revision: str | None = None) -> str:
    repository = UPSTREAM
    parent = ROOT.parent
    monorepo = (parent / "pyproject.toml").is_file() and (parent / ".git").exists()
    if revision is None:
        if not monorepo:
            raise SystemExit("--local requires a nanobot checkout. Use main, a tag or a full SHA instead.")
        repository = parent
        revision = ref = subprocess.check_output(["git", "-C", parent, "rev-parse", "HEAD"], text=True).strip()
    elif revision == "main":
        ref = "refs/heads/main"
    elif re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", revision):
        ref = f"refs/tags/{revision}"
    elif re.fullmatch(r"[0-9a-f]{40}", revision):
        ref = revision
        # A lock can refer to an unpushed commit on the contributor's branch.
        if monorepo and subprocess.run(["git", "-C", parent, "cat-file", "-e", ref + "^{commit}"],
                                       stderr=subprocess.DEVNULL).returncode == 0:
            repository = parent
    else:
        raise SystemExit("Expected main, a release tag such as v0.5.0, or a full lowercase commit SHA")

    metadata = CORE / ".git"
    if metadata.resolve() != metadata:
        raise SystemExit("Refusing linked core checkout")
    if not metadata.is_dir():
        if CORE.exists() and (not CORE.is_dir() or any(CORE.iterdir())):
            raise SystemExit("Refusing to initialize a nonempty core directory")
        subprocess.run(["git", "init", "-q", CORE], check=True)
    git = ["git", "-C", str(CORE)]
    require_clean_source(CORE)
    subprocess.run([*git, "fetch", "--depth=1", "--no-tags", repository, ref], check=True)
    commit = subprocess.check_output([*git, "rev-parse", "--verify", "FETCH_HEAD^{commit}"], text=True).strip()
    if ref == revision and commit != revision:
        raise SystemExit("Expected a commit SHA, not a tag object")
    # Never stage the desktop hosts inside their own core build.
    subprocess.run([*git, "sparse-checkout", "set", "--no-cone", "/*", "!/desktop/"], check=True)
    subprocess.run([*git, "checkout", "-q", "--detach", commit], check=True)
    if revision.startswith("v") and revision != f"v{core_version(CORE)}":
        raise SystemExit("Release tag does not match the core project version")
    return commit


def fetch_uv() -> Path:
    if sys.platform == "linux":
        _, target = toolchain(linux_target())
        return require_uv_version(linux_uv(target), target["uv"]["version"])
    if sys.platform == "win32":
        subprocess.run(["pwsh", "-NoProfile", "-File", ROOT / "scripts/fetch-uv.ps1"], check=True)
        return ROOT / "resources/uv/uv.exe"
    if sys.platform != "darwin":
        raise SystemExit("Core preparation supports macOS, Windows and Linux")
    target = "macos-arm64" if platform.machine() == "arm64" else "macos-x64"
    subprocess.run([ROOT / "scripts/macos/fetch-uv.sh", target], check=True)
    return ROOT / "artifacts/macos" / target / "input/uv/uv"


def compile_constraints(uv: Path, name: str) -> str:
    spec, target = toolchain(name)
    baseline = ROOT / target["constraints"]
    if digest(baseline) != target["constraintsSha256"]:
        raise SystemExit(f"Constraints hash mismatch: {baseline}")
    return subprocess.check_output([
        uv, "--no-config", "pip", "compile", CORE / "pyproject.toml",
        "--python-version", spec["pythonVersion"], "--python-platform", target["pythonPlatform"],
        "--extra", "api", "--no-header", "--no-annotate", "--no-sources",
        "--constraint", baseline,
    ], text=True, encoding="utf-8")


def release_pin(tag: str) -> tuple[str, str]:
    spec, _ = toolchain("win-x64")
    if tag != f"desktop-v{spec['desktopVersion']}":
        raise SystemExit("Release tag must match the desktop version")
    message = subprocess.check_output(["git", "cat-file", "tag", f"refs/tags/{tag}"], cwd=ROOT, text=True)
    pins = re.findall(r"^Nanobot-Core: ([0-9a-f]{40}) ([0-9a-f]{64})$", message, re.MULTILINE)
    if len(pins) != 1:
        raise SystemExit("Expected one Nanobot-Core: <commit> <lock-sha256> in the annotated desktop tag")
    return pins[0]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("revision", nargs="?", help="main, vX.Y.Z or a full commit SHA")
    group.add_argument("--local", action="store_true", help="build from the current local commit")
    group.add_argument("--locked", metavar="SHA256", help="reuse a downloaded core.lock.json")
    group.add_argument("--release-tag", help="verify the core pin in an annotated desktop tag")
    args = parser.parse_args()
    spec, _ = toolchain("win-x64")

    outputs = {name: LOCK.parent / name / "constraints.txt" for name in spec["targets"]}
    if any(path.resolve() != path for path in (LOCK, *outputs.values())):
        raise SystemExit("Refusing linked core lock or constraints")

    if args.locked is not None:
        if digest(LOCK) != args.locked:
            raise SystemExit("Downloaded core lock does not match the build")
        lock = read_lock()
        checkout(lock["nanobot"]["commit"])
    else:
        revision, expected = release_pin(args.release_tag) if args.release_tag is not None else (args.revision, None)
        commit = checkout(revision)
        uv = fetch_uv()
        lock = {
            "nanobot": {"commit": commit, "version": core_version(CORE)},
            "constraints": {name: compile_constraints(uv, name) for name in spec["targets"]},
        }
        with staged_output(LOCK) as staged:
            staged.write_bytes((json.dumps(lock, sort_keys=True, indent=2) + "\n").encode())
            if expected and digest(staged) != expected:
                raise SystemExit("Resolved dependencies differ from the reviewed core lock")

    for name, path in outputs.items():
        with staged_output(path) as staged:
            staged.write_bytes(lock["constraints"][name].encode())
        validate(name, CORE)
    fingerprint = digest(LOCK)
    print(f"Nanobot-Core: {lock['nanobot']['commit']} {fingerprint}")
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as stream:
            print(f"fingerprint={fingerprint}", file=stream)


if __name__ == "__main__":
    main()
