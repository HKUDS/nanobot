"""Build a local GTK app or a self-contained Debian candidate from the desktop lock."""

import argparse
import os
import shutil
import stat
import subprocess
import tempfile
import zipapp
from datetime import datetime, timezone
from pathlib import Path

from build_core_wheel import build_wheel
from release_manifest import (
    CORE,
    ROOT,
    digest,
    linux_target,
    linux_uv,
    load,
    runtime_manifest,
    staged_output,
    validate,
)


def launcher(stage: Path, out: Path, beta: bool) -> None:
    from gi.repository import GLib

    # The ordinary mark has transparent padding; beta's existing ICO is opaque.
    icon = (ROOT / "resources/beta/nanobot.ico" if beta
            else CORE / "webui/public/brand/nanobot_icon_maskable.png")
    subprocess.run([stage / "venv/bin/python", "-I", "-c",
                    ("from PIL import Image; import sys; im = Image.open(sys.argv[1]).convert('RGBA'); "
                     "Image.alpha_composite(Image.new('RGBA', im.size, 'white'), im).save(sys.argv[2])"),
                    icon, stage / "icon.png"], check=True)
    app = out / "nanobot"
    name = "nanobot (beta)" if beta else "nanobot"
    app_id = "ai.nanobot.Desktop" + (".Beta" if beta else "")
    with tempfile.TemporaryDirectory() as temp:
        source = Path(temp)
        (source / "edition.py").write_text(f"NAME = {name!r}\nID = {app_id!r}\nBETA = {beta}\n")
        # Local scripts must not ship or override the generated channel.
        for module in ("__main__.py", "gateway.py", "documents.py", "titlebar.py", "startup.py"):
            shutil.copy(ROOT / "linux" / module, source)
        if beta:
            shutil.copy(ROOT / "scripts/beta_update.py", source)
        zipapp.create_archive(source, stage / "nanobot", interpreter="/usr/bin/python3 -I")

    # Desktop Entry Exec has its own quoting rules; it is not a shell command.
    command = str(app).replace("%", "%%")
    for char in '\\`"$':
        command = command.replace(char, "\\" + char)
    entry = GLib.KeyFile()
    for key, value in {"Type": "Application", "Name": name, "Exec": f'"{command}"',
                       "Icon": str(out / "icon.png"), "Categories": "Utility;"}.items():
        entry.set_string("Desktop Entry", key, value)
    entry.save_to_file(str(stage / (app_id + ".desktop")))


def publish(stage: Path, out: Path) -> None:
    """Replace only a complete, generated edition. Keep the old build on failure."""
    previous = out.with_suffix(".previous")
    if out.resolve() != out or os.path.lexists(previous):
        raise SystemExit(f"Inspect the linked or interrupted build before replacing {out}")
    if not out.exists():
        stage.rename(out)
        return

    def layout(directory):
        return {p.name: stat.S_IFMT(p.lstat().st_mode) for p in directory.iterdir()}

    marker = out / "venv/nanobot-application"
    if (not out.is_dir() or layout(out) != layout(stage)
            or marker.is_symlink() or not marker.is_file()):
        raise SystemExit(f"Move the unrecognized build aside before replacing {out}")

    out.rename(previous)
    try:
        stage.rename(out)
    except BaseException:
        previous.rename(out)
        raise
    shutil.rmtree(previous)


def install(stage: Path, version: str, uv: Path, constraints: Path, wheel: Path) -> None:
    venv = stage / "venv"
    python = venv / "bin/python"
    env = dict(os.environ, UV_NO_CONFIG="1", UV_MANAGED_PYTHON="1",
               UV_PYTHON_INSTALL_DIR=str(ROOT / ".tools/python"),
               UV_PYTHON_BIN_DIR=str(ROOT / ".tools/python-bin"),
               UV_PYTHON_INSTALL_REGISTRY="0", UV_CACHE_DIR=str(ROOT / ".tools/uv-cache"))
    # Console scripts must still resolve their interpreter after the staging rename.
    subprocess.run([uv, "venv", "--relocatable", "--python", version, venv],
                   check=True, env=env)
    subprocess.run([uv, "pip", "sync", "--python", python, "--reinstall-package", "nanobot-ai", "-"],
                   text=True, env=env, check=True,
                   input=constraints.read_text() + f"\nnanobot-ai[api] @ {wheel.as_uri()}\n")
    subprocess.run([uv, "pip", "check", "--python", python], check=True, env=env)
    cli = venv / "bin/nanobot"
    if not cli.is_file() or not os.access(cli, os.X_OK):
        raise SystemExit("The wheel did not install an executable nanobot command")
    shutil.copyfile(ROOT / "LICENSE", venv / "nanobot-desktop-LICENSE.txt")
    shutil.copy(ROOT / "resources/notices/primp-MIT.txt", venv)
    (venv / "nanobot-application").touch()


def bundle_python(stage: Path, app: Path) -> None:
    """Replace the venv's build-machine link with its own private interpreter."""
    binary = stage / "venv/bin/python"
    python = binary.resolve(strict=True)
    prefix = python.parents[1]
    if prefix.parent != ROOT / ".tools/python" or not binary.is_symlink():
        raise SystemExit("Expected a private uv-managed Python")
    bundled = stage / "python"
    shutil.copytree(prefix, bundled, symlinks=True, ignore=shutil.ignore_patterns("__pycache__"))
    binary.unlink()
    binary.symlink_to(Path("../../python/bin") / python.name)
    # uv records its managed prefix in both the virtual environment and CPython.
    for path in (stage / "venv/pyvenv.cfg", *bundled.glob("lib/python*/_sysconfigdata_*.py")):
        path.write_text(path.read_text().replace(str(prefix), str(app / "python")))
    for path in stage.glob("venv/lib/python*/site-packages/nanobot_ai-*.dist-info/direct_url.json"):
        # Remove the local wheel URL from both the metadata and its file inventory.
        record = path.with_name("RECORD")
        lines = record.read_text().splitlines(keepends=True)
        record.write_text("".join(line for line in lines if not line.startswith(f"{path.parent.name}/{path.name},")))
        path.unlink()


def debian_package(stage: Path, target: str, channel: str, version: str) -> Path:
    beta = channel == "beta"
    package = "nanobot-beta" if beta else "nanobot-desktop"
    arch = {"linux-x64": "amd64", "linux-arm64": "arm64"}[target]
    app = Path("/opt") / package
    launcher(stage, app, beta)
    # zipapp sets only the owner's execute bit. dpkg installs the launcher as root.
    (stage / "nanobot").chmod(0o755)
    bundle_python(stage, app)

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d.%H%M%S")
    revision = f"{version}~{'beta' if beta else 'candidate'}.{stamp}"
    output = ROOT / "dist" / f"{package}_{revision}_{arch}.deb"
    with tempfile.TemporaryDirectory(dir=stage.parent) as directory:
        root = Path(directory)
        entry, = stage.glob("*.desktop")
        entries = root / "usr/share/applications"
        entries.mkdir(parents=True)
        entry.rename(entries / entry.name)
        docs = root / "usr/share/doc" / package
        docs.mkdir(parents=True)
        shutil.copyfile(ROOT / "LICENSE", docs / "copyright")
        (root / "opt").mkdir()
        stage.chmod(0o755)
        stage.rename(root / "opt" / package)
        (root / "DEBIAN").mkdir()
        (root / "DEBIAN/control").write_text(f"""Package: {package}
Version: {revision}
Architecture: {arch}
Maintainer: nanobot contributors <noreply@github.com>
Depends: libc6 (>= 2.36), libstdc++6, python3 (>= 3.11), python3-gi, gir1.2-gtk-4.0 (>= 4.8), gir1.2-webkit-6.0, ca-certificates
Recommends: dbus-user-session, xdg-utils
Description: nanobot desktop ({channel}) with private Python and bundled WebUI
""")
        with staged_output(output) as temp:
            subprocess.run(["dpkg-deb", "--root-owner-group", "-Zxz", "--build", root, temp], check=True)
    with staged_output(output.with_suffix(".deb.sha256")) as sidecar:
        sidecar.write_text(f"{digest(output)}  {output.name}\n")
    return output


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", choices=("stable", "beta"), default="stable")
    parser.add_argument("--skip-wheel", action="store_true")
    parser.add_argument("--deb", action="store_true", help="package a Debian candidate instead of a local app")
    args = parser.parse_args()
    target = linux_target()
    out = ROOT / "artifacts" / target / args.channel
    if out.resolve() != out or (args.deb and (ROOT / "dist").is_symlink()):
        raise SystemExit("Refusing linked build output")
    validate(target, CORE)
    spec, tools = load(target)
    uv = linux_uv(tools)
    if args.skip_wheel:
        wheel, = (ROOT / "resources/nanobot").glob("nanobot_ai-*.whl")
    else:
        wheel = build_wheel(uv, spec["pythonVersion"], spec["nanobot"])

    with tempfile.TemporaryDirectory(prefix=f".{args.channel}-", dir=out.parent) as directory:
        stage = Path(directory)
        runtime_manifest(target, wheel, uv, stage / "manifest.json")
        constraints = shutil.copyfile(ROOT / tools["constraints"], stage / "constraints.txt")
        if digest(constraints) != tools["constraintsSha256"]:
            raise SystemExit("Constraints changed during the build")
        install(stage, spec["pythonVersion"], uv, constraints, wheel)
        beta = args.channel == "beta"
        if beta:
            shutil.copy(uv, stage / "uv")
            for notice in ("uv-MIT.txt", "uv-APACHE.txt"):
                shutil.copy(ROOT / "resources/notices" / notice, stage / "venv")
            if digest(stage / "uv") != tools["uv"]["executableSha256"]:
                raise SystemExit("uv changed during the build")
        if args.deb:
            print(debian_package(stage, target, args.channel, spec["desktopVersion"]))
            return
        launcher(stage, out, beta)
        publish(stage, out)
    print(f"Run {out / 'nanobot'}")


if __name__ == "__main__":
    main()
