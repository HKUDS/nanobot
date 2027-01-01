"""Run under the pinned Windows interpreter so bundled bytecode matches the runtime."""

import importlib.util
import json
import marshal
import shutil
import sys
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile, ZipInfo


def write_tree(archive, directory, prefix="", *, modules=False, exclude=()):
    for path in sorted(directory.rglob("*")):
        relative = path.relative_to(directory)
        if "__pycache__" in relative.parts or relative.parts[0] in exclude:
            continue
        name = prefix + relative.as_posix()
        if path.is_dir():
            # zipimport needs explicit directory entries for nested namespace packages.
            if modules:
                archive.writestr(ZipInfo(name + "/"), b"")
            continue
        data = path.read_bytes()
        if modules and path.suffix == ".py":
            # PEP 552 unchecked hash. The host authenticates the whole archive before
            # extraction. Relative filenames keep build-machine paths out of tracebacks.
            code = compile(data, name, "exec", dont_inherit=True)
            header = importlib.util.MAGIC_NUMBER + (1).to_bytes(4, "little") + importlib.util.source_hash(data)
            data = header + marshal.dumps(code)
            name += "c"
        archive.writestr(ZipInfo(name), data)


def can_zip(package):
    if package.name.endswith(".dist-info") or package.name == "tzdata":
        return True
    # Keep applications, native extensions, filesystem resources and top-level
    # namespace packages (e.g. tiktoken_ext) in site-packages.
    if package.name == "nanobot" or not (package / "__init__.py").is_file():
        return False
    return all(
        p.suffix in {".py", ".pyi", ".md"} or p.name in {"py.typed", ".keep", "LICENSE"}
        for p in package.rglob("*") if p.is_file()
    )


def pack_assets(site):
    dist = site / "nanobot/web/dist"
    handler = site / "nanobot/webui/ws_http.py"
    # A separately pinned older core may only understand loose assets.
    if not (dist / "assets").is_dir() or not handler.is_file() or b'"assets.zip"' not in handler.read_bytes():
        return
    with ZipFile(dist / "assets.zip", "w") as assets:
        for name in ("assets", "brand", "fonts"):
            if (dist / name).is_dir():
                write_tree(assets, dist / name, name + "/")
                shutil.rmtree(dist / name)


def pack(archive, python, venv, wheel_hash, constraints_hash):
    site = venv / "Lib/site-packages"
    # Only the relocatable launcher is needed, not pyvenv.cfg or the build interpreter path.
    archive.writestr(ZipInfo("nanobot.exe"), (venv / "Scripts/nanobot.exe").read_bytes())
    for name in ("_virtualenv.py", "_virtualenv.pth"):
        (site / name).unlink(missing_ok=True)
    for info in site.glob("*.dist-info"):
        for name in ("direct_url.json", "uv_cache.json"):
            (info / name).unlink(missing_ok=True)
    pack_assets(site)

    modules = BytesIO()
    with ZipFile(modules, "w") as library:
        write_tree(library, python / "Lib", modules=True,
                   exclude={"site-packages", "ensurepip", "idlelib", "tkinter", "turtledemo"})
        for package in sorted(site.iterdir()):
            if package.is_dir() and can_zip(package):
                write_tree(library, package, package.name + "/", modules=True)
            elif package.is_file():
                archive.writestr(ZipInfo("Lib/site-packages/" + package.name), package.read_bytes())
            elif package.name != "__pycache__":
                write_tree(archive, package, "Lib/site-packages/" + package.name + "/")
    version, = python.glob("python3??.dll")
    archive.writestr(ZipInfo(version.with_suffix(".zip").name), modules.getvalue())
    for path in sorted(python.iterdir()):
        if path.is_file():
            archive.writestr(ZipInfo(path.name), path.read_bytes())
    write_tree(archive, python / "DLLs", "DLLs/")
    archive.writestr(ZipInfo("factory.json"), json.dumps({
        "wheelSha256": wheel_hash, "constraintsSha256": constraints_hash,
    }))


if __name__ == "__main__":
    with ZipFile(sys.argv[1], "w") as output:
        pack(output, Path("python"), Path("factory"), sys.argv[2], sys.argv[3])
