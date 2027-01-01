"""Build the same WebUI-only wheel on macOS, Windows or Linux."""

import argparse
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile

from release_manifest import (
    CORE,
    LOCK,
    ROOT,
    read_lock,
    require_uv_version,
    toolchain,
    validate_core,
    validate_wheel,
)


def store_wheel(source, destination):
    """Preserve wheel contents and metadata; leave compression to the outer archive."""
    with ZipFile(source) as src, ZipFile(destination, "w") as dest:
        for item in src.infolist():
            dest.writestr(item, src.read(item), compress_type=ZIP_STORED)


def build_wheel(uv: Path, python: str, core: dict, *, store=False) -> Path:
    output = ROOT / "resources/nanobot"
    if output.resolve() != output:
        raise SystemExit("Refusing linked wheel output")
    with tempfile.TemporaryDirectory(prefix="wheel-", dir=LOCK.parent) as directory:
        staging = Path(directory)
        source = staging / "source"
        shutil.copytree(CORE, source, ignore=shutil.ignore_patterns(".git", "tests", "test"), symlinks=True)
        marker = source / "nanobot/_build_commit.txt"
        if marker.resolve() != marker:
            raise SystemExit("Refusing linked build marker")
        marker.write_bytes(core["commit"].encode("ascii") + b"\n")
        env = {
            **os.environ,
            "UV_NO_CONFIG": "1",
            "UV_MANAGED_PYTHON": "1",
            "UV_PYTHON_INSTALL_REGISTRY": "0",
            "UV_PYTHON_INSTALL_DIR": str(ROOT / ".tools/python"),
            "UV_PYTHON_BIN_DIR": str(ROOT / ".tools/python-bin"),
            "UV_CACHE_DIR": str(ROOT / ".tools/uv-cache"),
            "NANOBOT_SKIP_WEBUI_BUILD": "0",
            "NANOBOT_FORCE_WEBUI_BUILD": "1",
        }
        subprocess.run([
            uv, "build", "--wheel", "--out-dir", staging, "--no-create-gitignore",
            "--python", python, "--managed-python", source,
        ], env=env, check=True)
        wheels = list(staging.glob("*.whl"))
        if len(wheels) != 1 or not wheels[0].is_file() or wheels[0].is_symlink():
            raise SystemExit("Expected exactly one bundled wheel")
        wheel = wheels[0]
        if store:
            stored = staging / "stored" / wheel.name
            stored.parent.mkdir()
            store_wheel(wheel, stored)
            wheel = stored
        validate_wheel(wheel, core)
        output.mkdir(parents=True, exist_ok=True)
        result = wheel.replace(output / wheel.name)
        for old in output.glob("nanobot_ai-*.whl"):
            if old != result:
                old.unlink()
        return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", action="store_true", help="Leave compression to the installer")
    parser.add_argument("--uv", type=Path, help="use this uv instead of the one on PATH")
    args = parser.parse_args()
    spec, target = toolchain("win-x64")
    version = target["uv"]["version"]
    uv = args.uv or shutil.which("uv")
    if not uv:
        raise SystemExit(f"Install uv {version} and put it on PATH, or set --uv")
    if not shutil.which("bun"):
        raise SystemExit("Bun is required to build the bundled WebUI")
    core = read_lock()["nanobot"]
    validate_core(core, CORE)
    print(build_wheel(require_uv_version(Path(uv).resolve(), version), spec["pythonVersion"], core, store=args.store))


if __name__ == "__main__":
    main()
