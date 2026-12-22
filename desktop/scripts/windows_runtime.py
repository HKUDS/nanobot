"""Stage an offline uv mirror and wheelhouse for the locked Windows factory runtime."""

import argparse
import lzma
import re
import subprocess
import tarfile
import tomllib
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile, ZipInfo

from build_core_wheel import store_wheel
from release_manifest import ROOT, digest, load, require_uv_version, staged_output


def downloads(uv):
    spec, target = load("win-x64")
    require_uv_version(uv, target["uv"]["version"])
    constraints = ROOT / target["constraints"]
    if digest(constraints) != target["constraintsSha256"]:
        raise SystemExit("Windows constraints do not match the prepared core")
    version, platform, date = spec["pythonVersion"], target["pythonPlatform"], target["pythonBuild"]
    archive = f"{date}/cpython-{version}+{date}-{platform}-install_only_stripped.tar.gz"
    yield archive, "https://github.com/astral-sh/python-build-standalone/releases/download/" + archive, target["pythonSha256"]
    lock = subprocess.check_output([
        uv, "pip", "compile", "--no-config", "--no-python-downloads", "--no-deps", "--no-build",
        "--python-version", version, "--python-platform", platform, "--format", "pylock.toml", constraints,
    ])
    for package in tomllib.loads(lock.decode())["packages"]:
        wheel = package["wheels"][0]  # uv has already filtered for the target interpreter and platform.
        url = wheel["url"]
        if not url.startswith("https://files.pythonhosted.org/") or not url.endswith(".whl"):
            raise SystemExit(f"Expected a PyPI wheel for {package['name']}")
        yield "wheels/" + url.rsplit("/", 1)[1], url, wheel["hashes"]["sha256"]


def fetch(item):
    name, url, expected = item
    if not re.fullmatch("[0-9a-f]{64}", expected):
        raise SystemExit(f"Missing SHA256 for {name}")
    cached = ROOT / "artifacts" / "win-x64" / "downloads" / expected
    if cached.resolve() != cached:
        raise SystemExit("Refusing linked download cache")
    if not cached.exists() or digest(cached) != expected:
        with staged_output(cached) as staged:
            subprocess.run(["curl", "-q", "-fsSL", "--retry", "3", "--max-time", "120",
                            "--output", staged, url], check=True)
            if not staged.is_file() or digest(staged) != expected:
                raise SystemExit(f"SHA256 mismatch for {name}")
    return name, cached


def pack_wheels(archive, wheels):
    # One solid stream can share a dictionary across wheels, unlike per-file deflate.
    filters = [{"id": lzma.FILTER_X86}, {"id": lzma.FILTER_LZMA2, "preset": 9}]
    with (
        archive.open(ZipInfo("wheels.tar.xz"), "w") as entry,
        lzma.LZMAFile(entry, "w", filters=filters) as compressed,
        tarfile.open(fileobj=compressed, mode="w|") as bundle,
    ):
        for name, path in wheels:
            wheel = BytesIO()
            store_wheel(path, wheel)
            info = tarfile.TarInfo(name)
            info.size = wheel.tell()
            wheel.seek(0)
            bundle.addfile(info, wheel)


def build(uv, output):
    with (
        staged_output(output) as temporary,
        ThreadPoolExecutor(max_workers=6) as pool,
        ZipFile(temporary, "w") as archive,
    ):
        # uv authenticates the original CPython archive before Python is available.
        (name, python), *wheels = pool.map(fetch, downloads(uv))
        archive.writestr(ZipInfo(name), python.read_bytes())
        pack_wheels(archive, wheels)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uv", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    build(args.uv, args.output)
