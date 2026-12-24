#!/usr/bin/env python3
"""Validate and project the multi-platform desktop release manifest."""

from __future__ import annotations

import argparse
import hashlib
import json
import platform
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import tomllib
import zipfile
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST_PATH = ROOT / "release.json"
CORE = ROOT / "artifacts" / "nanobot"
LOCK = ROOT / "artifacts" / "core.lock.json"


@contextmanager
def staged_output(path: Path):
    """Replace one file only if the caller finishes staging it successfully."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as directory:
        staged = Path(directory) / path.name
        yield staged
        staged.replace(path)


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


def toolchain(target_name: str) -> tuple[dict, dict]:
    source = json.loads(MANIFEST_PATH.read_text())
    if source.get("schemaVersion") != 2:
        raise SystemExit(f"Unsupported release manifest schema: {source.get('schemaVersion')}")
    try:
        target = source["targets"][target_name]
    except KeyError as error:
        raise SystemExit(f"Unknown release target: {target_name}") from error

    required = [
        source.get("desktopVersion"),
        source.get("pythonVersion"),
        target.get("runtimeIdentifier"),
        target.get("pythonPlatform"),
        target.get("constraints"),
        target.get("constraintsSha256"),
        target.get("uv", {}).get("version"),
        target.get("uv", {}).get("asset"),
        target.get("uv", {}).get("url"),
        target.get("uv", {}).get("sha256"),
    ]
    if any(not isinstance(value, str) or not value.strip() for value in required):
        raise SystemExit(f"Release target {target_name} has an empty required field")
    if target_name.startswith(("macos-", "linux-")) and not target["uv"].get("executableSha256"):
        raise SystemExit(f"Release target {target_name} must pin the uv executable SHA256")
    hashes = [target["constraintsSha256"], target["uv"]["sha256"], target["uv"].get("executableSha256")]
    if target_name.startswith("win-"):
        nsis = source.get("nsis", {})
        for field in ("version", "asset", "url", "sha256"):
            value = nsis.get(field)
            if not isinstance(value, str) or not value.strip():
                raise SystemExit(f"Release target {target_name} must specify nsis.{field}")
        hashes.append(nsis["sha256"])
    for value in hashes:
        if value is not None and not re.fullmatch(r"[0-9a-fA-F]{64}", value):
            raise SystemExit(f"Invalid SHA256 in release target {target_name}")
    return source, target


def read_lock() -> dict:
    if not LOCK.is_file():
        raise SystemExit("No core lock. Run python scripts/prepare_core.py main first.")
    lock = json.loads(LOCK.read_bytes())
    if not re.fullmatch(r"[0-9a-f]{40}", lock["nanobot"]["commit"]):
        raise SystemExit("nanobot.commit must be a full lowercase Git SHA")
    return lock


def load(target_name: str) -> tuple[dict, dict]:
    source, target = toolchain(target_name)
    lock = read_lock()
    source["nanobot"] = lock["nanobot"]
    target["constraints"] = f"artifacts/{target_name}/constraints.txt"
    target["constraintsSha256"] = hashlib.sha256(lock["constraints"][target_name].encode()).hexdigest()
    return source, target


def core_version(nanobot: Path) -> str:
    project = tomllib.loads((nanobot / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    if project["name"] != "nanobot-ai" or not re.fullmatch(r"[0-9][a-zA-Z0-9.+-]*", project["version"]):
        raise SystemExit("Expected a versioned nanobot-ai project")
    return project["version"]


def require_clean_source(nanobot: Path) -> None:
    if subprocess.check_output(["git", "-C", str(nanobot), "status", "--porcelain", "--ignored"]):
        raise SystemExit(f"Refusing to use modified core source: {nanobot}")


def linux_target() -> str:
    target = {"x86_64": "linux-x64", "aarch64": "linux-arm64"}.get(platform.machine())
    if sys.platform != "linux" or not target:
        raise SystemExit("Build on Linux x86_64 or aarch64 with glibc.")
    return target


def linux_uv(target: dict) -> Path:
    if binary := shutil.which("uv"):
        uv = Path(binary).resolve()
        if digest(uv) == target["uv"]["executableSha256"]:
            return uv
    raise SystemExit("Install the pinned uv binary from " + target["uv"]["url"])


def require_uv_version(uv: Path, version: str) -> Path:
    reported = subprocess.check_output([uv, "--version"], text=True).split()
    if reported[:2] != ["uv", version]:
        raise SystemExit(f"Expected uv {version} at {uv}")
    return uv


def validate_core(core: dict, nanobot: Path) -> None:
    if not (nanobot / "pyproject.toml").is_file():
        raise SystemExit(f"Missing nanobot source at {nanobot}; run scripts/prepare_core.py first")
    commit = subprocess.check_output(["git", "-C", str(nanobot), "rev-parse", "HEAD"], text=True).strip()
    if commit != core["commit"]:
        raise SystemExit(f"Expected nanobot {core['commit']}; found {commit}")
    require_clean_source(nanobot)
    if core_version(nanobot) != core["version"]:
        raise SystemExit("nanobot version does not match the core lock")


def validate(target_name: str, nanobot: Path = CORE) -> None:
    source, target = load(target_name)
    validate_core(source["nanobot"], nanobot)
    constraints = ROOT / target["constraints"]
    if not constraints.is_file() or digest(constraints) != target["constraintsSha256"].lower():
        raise SystemExit(f"Constraints hash mismatch: {constraints}")
    if target_name.startswith("win-"):
        locked = constraints.read_text(encoding="utf-8-sig").lower().splitlines()
        for requirement in ("pywin32==", "tzdata=="):
            if not any(line.startswith(requirement) for line in locked):
                raise SystemExit(f"Windows constraints are missing {requirement}")


def shell_values(target_name: str, tools_only: bool = False) -> None:
    source, target = toolchain(target_name) if tools_only else load(target_name)
    values = {
        "DESKTOP_VERSION": source["desktopVersion"],
        "PYTHON_VERSION": source["pythonVersion"],
        "RUNTIME_IDENTIFIER": target["runtimeIdentifier"],
        "PYTHON_PLATFORM": target["pythonPlatform"],
        "CONSTRAINTS_PATH": str(ROOT / target["constraints"]),
        "UV_VERSION": target["uv"]["version"],
        "UV_ASSET": target["uv"]["asset"],
        "UV_URL": target["uv"]["url"],
        "UV_SHA256": target["uv"]["sha256"],
        "UV_EXECUTABLE_SHA256": target["uv"].get("executableSha256", ""),
    }
    if not tools_only:
        values.update(NANOBOT_VERSION=source["nanobot"]["version"], NANOBOT_COMMIT=source["nanobot"]["commit"])
    for key, value in values.items():
        print(f"{key}={shlex.quote(str(value))}")


def build_metadata(target_name: str, tools_only: bool = False) -> dict:
    source, target = toolchain(target_name) if tools_only else load(target_name)
    result = {
        **{key: source[key] for key in ("schemaVersion", "desktopVersion", "pythonVersion")},
        **{key: target[key] for key in ("runtimeIdentifier", "pythonPlatform", "uv")},
    }
    if not tools_only:
        result["nanobot"] = {**source["nanobot"], "constraintsSha256": target["constraintsSha256"]}
    if target_name.startswith("win-"):
        result["nsis"] = source["nsis"]
    return result


def validate_wheel(wheel: Path, nanobot: dict) -> None:
    expected = f"nanobot_ai-{nanobot['version']}-py3-none-any.whl"
    if not wheel.is_file() or wheel.name != expected:
        raise SystemExit(f"Desktop requires the pinned WebUI-only wheel {expected}; found {wheel.name}")
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        marker = "nanobot/_build_commit.txt"
        if marker not in names or "nanobot/web/dist/index.html" not in names:
            raise SystemExit("Desktop wheel lacks a source pin or bundled WebUI")
        if archive.read(marker).strip() != nanobot["commit"].encode("ascii"):
            raise SystemExit("Desktop wheel does not match the pinned nanobot source")
        if any(name.startswith("nanobot/tui/bin/") for name in names):
            raise SystemExit("Desktop wheel unexpectedly bundles a native TUI")


def runtime_manifest(target_name: str, wheel: Path, uv: Path, output: Path) -> None:
    source, target = load(target_name)
    validate_wheel(wheel, source["nanobot"])
    if not uv.is_file():
        raise SystemExit("Runtime manifest inputs are missing")
    payload = {
        "schemaVersion": 1,
        "desktopVersion": source["desktopVersion"],
        "runtimeIdentifier": target["runtimeIdentifier"],
        "pythonPlatform": target["pythonPlatform"],
        "pythonVersion": source["pythonVersion"],
        "nanobot": {
            "version": source["nanobot"]["version"],
            "commit": source["nanobot"]["commit"],
            "wheel": wheel.name,
            "wheelSha256": digest(wheel),
            "constraintsSha256": target["constraintsSha256"],
        },
        "uv": {
            "version": target["uv"]["version"],
            "sha256": target["uv"]["sha256"],
            "executableSha256": digest(uv),
        },
    }
    if target_name.startswith("win-"):
        offline = output.with_name("offline.zip")
        if not offline.is_file():
            raise SystemExit("Windows offline.zip is missing. Run scripts/windows_runtime.py first.")
        payload["offlineSha256"] = digest(offline)
        payload["nsis"] = {field: source["nsis"][field] for field in ("version", "sha256")}
    with staged_output(output) as staged:
        staged.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="command", required=True)
    validation = subparsers.add_parser("validate")
    validation.add_argument("--target", required=True)
    for name in ("shell", "metadata"):
        projection = subparsers.add_parser(name)
        projection.add_argument("--target", required=True)
        projection.add_argument("--tools-only", action="store_true")
    runtime = subparsers.add_parser("runtime")
    runtime.add_argument("--target", required=True)
    runtime.add_argument("--wheel", type=Path, required=True)
    runtime.add_argument("--uv", type=Path, required=True)
    runtime.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "validate":
        validate(args.target)
    elif args.command == "shell":
        shell_values(args.target, args.tools_only)
    elif args.command == "metadata":
        print(json.dumps(build_metadata(args.target, args.tools_only)))
    else:
        runtime_manifest(args.target, args.wheel, args.uv, args.output)


if __name__ == "__main__":
    main()
