"""Build a relocatable Windows factory from the locked interpreter and wheels."""

import argparse
import re
import shutil
import subprocess
import tarfile
import tempfile
import tomllib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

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


def assemble(uv, wheel, constraints, inputs, output):
    (_, interpreter), *wheels = inputs
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        with tarfile.open(interpreter) as bundle:
            bundle.extractall(root, filter="data")
        (root / "wheels").mkdir()
        for name, path in wheels:
            shutil.copyfile(path, root / "wheels" / Path(name).name)
        shutil.copyfile(wheel, root / wheel.name)
        shutil.copyfile(constraints, root / "constraints.txt")

        def run(*args):
            subprocess.run([uv, "--no-config", "--offline", *args], cwd=root, check=True)

        run("venv", "--relocatable", "--python", "python/python.exe", "factory")
        run("pip", "install", "--python", "factory/Scripts/python.exe", "--no-index", "--no-build",
            "--link-mode", "copy", "--find-links", "wheels", "--constraint", "constraints.txt", wheel.name + "[api]")
        run("pip", "check", "--python", "factory/Scripts/python.exe")
        subprocess.run([
            root / "python/python.exe", "-IB", Path(__file__).with_name("pack_windows.py"), output.resolve(),
            digest(root / wheel.name), digest(root / "constraints.txt"),
        ], cwd=root, check=True)


def build(uv, output, wheel):
    with staged_output(output) as temporary, ThreadPoolExecutor(max_workers=6) as pool:
        inputs = list(pool.map(fetch, downloads(uv)))
        assemble(uv.resolve(), wheel, ROOT / "artifacts/win-x64/constraints.txt", inputs, temporary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uv", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--wheel", required=True, type=Path)
    args = parser.parse_args()
    build(args.uv, args.output, args.wheel)
