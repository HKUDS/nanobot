import csv
import hashlib
import io
import json
import os
import runpy
import shutil
import stat
import struct
import subprocess
import tarfile
import tomllib
import zipfile
from email.parser import BytesParser
from types import SimpleNamespace

import pytest

from nanobot.cli import tui_launcher
from scripts import build_tui_wheels as packager
from scripts import release_candidate
from scripts.release_candidate import (
    retain_candidate,
    verify_candidate,
    write_install_guide,
    write_manifest,
)


def make_candidate(directory):
    version = tomllib.loads((packager.ROOT / "pyproject.toml").read_text())["project"]["version"]
    info = f"nanobot_ai-{version}.dist-info"
    files = {
        "nanobot/__init__.py": f"__version__ = '{version}'\n".encode(),
        f"{info}/METADATA": f"Metadata-Version: 2.4\nName: nanobot-ai\nVersion: {version}\n".encode(),
        f"{info}/WHEEL": b"Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    }
    record = io.StringIO(newline="")
    writer = csv.writer(record)
    for name, content in files.items():
        writer.writerow((name, packager._digest(content), len(content)))
    writer.writerow((f"{info}/RECORD", "", ""))
    files[f"{info}/RECORD"] = record.getvalue().encode()
    wheel = directory / f"nanobot_ai-{version}-py3-none-any.whl"
    with zipfile.ZipFile(wheel, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return wheel, info


_TUI_SOURCE_ARCHIVE_CACHE: dict[str, bytes] = {}


def _cached_tui_source_archive(root):
    key = str(root.resolve())
    cached = _TUI_SOURCE_ARCHIVE_CACHE.get(key)
    if cached is None:
        source = runpy.run_path(str(root / "tui/scripts/package-release.py"))
        cached = source["_source_archive"](root / "tui")
        _TUI_SOURCE_ARCHIVE_CACHE[key] = cached
    return cached


def make_bundle(directory, target, *, stale_source=False, wrong_architecture=False, omit=None, root=packager.ROOT):
    asset = f"nanobot-tui-{target}" + (".exe" if target.startswith("win32-") else "")
    binary = bytearray(128)
    if target.startswith("linux-"):
        binary[:6] = b"\x7fELF\x02\x01"
        struct.pack_into("<H", binary, 18, 183 if target.endswith("arm64") else 62)
    elif target.startswith("darwin-"):
        binary[:4] = b"\xcf\xfa\xed\xfe"
        struct.pack_into("<I", binary, 4, 0x0100000C if target.endswith("arm64") else 0x01000007)
    else:
        binary[:2] = b"MZ"
        struct.pack_into("<I", binary, 60, 64)
        binary[64:70] = b"PE\x00\x00\x64\x86"
    files = {name: b"license material\n" for name in tui_launcher._TUI_RELEASE_FILES}
    files[asset] = b"wrong executable" if wrong_architecture else bytes(binary)
    files["nanobot-tui-source.tar.gz"] = _cached_tui_source_archive(root)
    if stale_source:
        output = io.BytesIO()
        with tarfile.open(fileobj=output, mode="w:gz"):
            pass
        files["nanobot-tui-source.tar.gz"] = output.getvalue()
    version = json.loads((root / "tui/package.json").read_text())["dependencies"]["@opentui/core"]
    files["THIRD_PARTY_NOTICES.txt"] = (
        f"Target: {target}\n===== @opentui/core {version} (MIT) =====\n"
    ).encode()
    if omit:
        files.pop(omit)
    files["MANIFEST.sha256"] = "".join(
        f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in files.items()
    ).encode()
    output = directory / f"{asset}.zip"
    with zipfile.ZipFile(output, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    output.with_suffix(".zip.sha256").write_text(
        f"{hashlib.sha256(output.read_bytes()).hexdigest()}  {output.name}\n"
    )
    return files


def test_platform_wheel_packaging_and_validation(tmp_path):
    for target in packager.PLATFORMS:
        case_dir = tmp_path / f"valid_{target}"
        case_dir.mkdir()
        wheel, info = make_candidate(case_dir)
        bundle = make_bundle(case_dir, target)
        output = packager.build_wheel(wheel, case_dir, case_dir / "wheels", target)
        assert output.name.endswith(f"-py3-none-{packager.PLATFORMS[target]}.whl"), target
        with zipfile.ZipFile(output) as archive:
            metadata = BytesParser().parsebytes(archive.read(f"{info}/WHEEL"))
            assert metadata["Root-Is-Purelib"] == "false", target
            assert metadata.get_all("Tag") == [f"py3-none-{packager.PLATFORMS[target]}"], target
            for name, content in bundle.items():
                path = f"nanobot/tui/bin/{name}"
                assert archive.read(path) == content, (target, name)
                mode = archive.getinfo(path).external_attr >> 16
                assert stat.S_ISREG(mode), (target, name)
                assert stat.S_IMODE(mode) == (
                    0o755 if name.startswith(f"nanobot-tui-{target}") else 0o644
                ), (target, name)
            rows = list(csv.reader(io.StringIO(archive.read(f"{info}/RECORD").decode())))
            assert len(rows) == len(archive.namelist()), target
            for name, digest, size in rows:
                if name.endswith("/RECORD"):
                    assert (digest, size) == ("", ""), (target, name)
                else:
                    data = archive.read(name)
                    assert (digest, size) == (packager._digest(data), str(len(data))), (target, name)
        with pytest.raises(FileExistsError):
            packager.build_wheel(wheel, case_dir, output.parent, target)

    for idx, (kwargs, error) in enumerate([
        ({"stale_source": True}, "source does not match"),
        ({"wrong_architecture": True}, "architecture"),
        ({"omit": "SOURCE_OFFER.md"}, "incomplete"),
    ]):
        case_dir = tmp_path / f"bad_bundle_{idx}"
        case_dir.mkdir()
        wheel, _ = make_candidate(case_dir)
        make_bundle(case_dir, "linux-x64", **kwargs)
        with pytest.raises((ValueError, tui_launcher.TuiUnavailableError), match=error):
            packager.build_wheel(wheel, case_dir, case_dir / "wheels", "linux-x64")
        assert not (case_dir / "wheels").exists(), kwargs

    case_dir = tmp_path / "mismatched_version"
    case_dir.mkdir()
    wheel, _ = make_candidate(case_dir)
    renamed = wheel.with_name(wheel.name.replace("-py3-", "-other-py3-"))
    wheel.rename(renamed)
    with pytest.raises(ValueError, match="universal wheel"):
        packager.build_wheel(renamed, case_dir, case_dir / "wheels", "linux-x64")

    case_dir = tmp_path / "damaged_wheel"
    case_dir.mkdir()
    wheel, _ = make_candidate(case_dir)
    with zipfile.ZipFile(wheel) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    files["nanobot/__init__.py"] = b"changed after building"
    with zipfile.ZipFile(wheel, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    with pytest.raises(ValueError, match="RECORD mismatch"):
        packager.build_wheel(wheel, case_dir, case_dir / "wheels", "linux-x64")

    case_dir = tmp_path / "damaged_checksum"
    case_dir.mkdir()
    wheel, _ = make_candidate(case_dir)
    make_bundle(case_dir, "linux-x64")
    (case_dir / "nanobot-tui-linux-x64.zip.sha256").write_text("0" * 64 + "  wrong.zip\n")
    with pytest.raises(ValueError, match="checksum mismatch"):
        packager.build_wheel(wheel, case_dir, case_dir / "wheels", "linux-x64")


def test_installed_tui_never_downloads_or_requires_bun(tmp_path, monkeypatch):
    platforms = [
        ("Darwin", "arm64", "darwin-arm64"),
        ("Darwin", "x86_64", "darwin-x64"),
        ("Linux", "aarch64", "linux-arm64"),
        ("Linux", "x86_64", "linux-x64"),
        ("Windows", "AMD64", "win32-x64"),
    ]
    for system, machine, target in platforms:
        case_dir = tmp_path / target
        installed = case_dir / "site-packages/nanobot"
        launcher = installed / "cli/tui_launcher.py"
        launcher.parent.mkdir(parents=True)
        launcher.touch()
        asset = f"nanobot-tui-{target}" + (".exe" if system == "Windows" else "")
        binary = installed / "tui/bin" / asset
        binary.parent.mkdir(parents=True)
        binary.write_bytes(b"native")

        def unexpected(*args, **kwargs):
            pytest.fail("An installed platform wheel must not download or look for Bun")

        with monkeypatch.context() as mp:
            mp.setattr(tui_launcher, "__file__", str(launcher))
            mp.delenv("NANOBOT_TUI_BIN", raising=False)
            mp.setenv("NANOBOT_TUI_NO_DOWNLOAD", "1")
            mp.setattr(tui_launcher.platform, "system", lambda _s=system: _s)
            mp.setattr(tui_launcher.platform, "machine", lambda _m=machine: _m)
            mp.setattr(tui_launcher, "os", SimpleNamespace(
                environ=tui_launcher.os.environ, name="nt" if system == "Windows" else "posix",
            ))
            mp.setattr(tui_launcher, "_download_release_tui", unexpected)
            mp.setattr(tui_launcher.shutil, "which", unexpected)
            cache = case_dir / "empty-cache"
            assert tui_launcher.resolve_tui_command(data_dir=cache) == [str(binary)], target
            assert not cache.exists(), target


def clone_checkout(source, destination):
    subprocess.run(["git", "clone", "--shared", str(source), str(destination)],
                   check=True, capture_output=True)
    return destination


def _cache_template_tui_source(monkeypatch, template_root):
    real_run_path = packager.runpy.run_path
    template_script = str((template_root / "tui/scripts/package-release.py").resolve())
    template_tui = (template_root / "tui").resolve()
    cached_ns = real_run_path(template_script)
    real_archive = cached_ns["_source_archive"]
    cached_archive_bytes = real_archive(template_tui)

    def cached_source_archive(tui_root):
        if tui_root.resolve() == template_tui:
            return cached_archive_bytes
        return real_archive(tui_root)

    wrapped_ns = {**cached_ns, "_source_archive": cached_source_archive}

    def run_path_wrapper(path_name, *args, **kwargs):
        if os.path.normcase(os.path.abspath(str(path_name))) == os.path.normcase(template_script) and not args and not kwargs:
            return wrapped_ns
        return real_run_path(path_name, *args, **kwargs)

    monkeypatch.setattr(packager.runpy, "run_path", run_path_wrapper)


@pytest.fixture(scope="module")
def candidate_template(tmp_path_factory):
    from hatch_build import WebUIBuildHook

    directory = tmp_path_factory.mktemp("candidate")
    root = clone_checkout(packager.ROOT, directory / "checkout")
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
    metadata = tomllib.loads((root / "pyproject.toml").read_text())["project"]
    wheel, info = make_candidate(directory)
    with zipfile.ZipFile(wheel) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "nanobot"], cwd=root).decode().split("\0")
    for name in filter(None, tracked):
        parts = name.split("/")
        if len(parts) > 3 and parts[1] == "channels" and parts[3] == "tests":
            continue
        files[name] = (root / name).read_bytes()
    hook = WebUIBuildHook(str(root), {}, None, {}, "", "wheel",
                          SimpleNamespace(display_info=lambda message: None))
    hook.initialize("editable", {})
    references = root / "nanobot/skills/nanobot-document/references"
    documentation = {}
    for reference in references.rglob("*.md"):
        files[reference.relative_to(root).as_posix()] = reference.read_bytes()
        name = "docs/" + reference.relative_to(references).as_posix()
        documentation[name] = (root / name).read_bytes()
    files[f"{info}/METADATA"] += f'Requires-Python: {metadata["requires-python"]}\n'.encode()
    files["nanobot/_build_commit.txt"] = f"{commit}\n".encode()
    files["nanobot/web/dist/index.html"] = b"<html>compiled fixture</html>"
    record = io.StringIO()
    writer = csv.writer(record)
    for name, content in files.items():
        if not name.endswith("/RECORD"):
            writer.writerow((name, packager._digest(content), len(content)))
    writer.writerow((f"{info}/RECORD", "", ""))
    files[f"{info}/RECORD"] = record.getvalue().encode()
    with zipfile.ZipFile(wheel, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    artifacts = directory / "artifacts"
    artifacts.mkdir()
    with pytest.MonkeyPatch.context() as mp:
        _cache_template_tui_source(mp, root)
        for target in packager.PLATFORMS:
            make_bundle(artifacts, target, root=root)
            packager.build_wheel(wheel, artifacts, artifacts, target, root=root)
        version = metadata["version"]
        source_files = {
            "PKG-INFO": files[f"{info}/METADATA"],
            "pyproject.toml": (root / "pyproject.toml").read_bytes(),
            **documentation,
            **{name: data for name, data in files.items() if name.startswith("nanobot/")},
        }
        with tarfile.open(artifacts / f"nanobot_ai-{version}.tar.gz", "w:gz") as archive:
            for name, data in source_files.items():
                member = tarfile.TarInfo(f"nanobot_ai-{version}/{name}")
                member.size = len(data)
                archive.addfile(member, io.BytesIO(data))
        manifest = verify_candidate(root, artifacts, source_commit=commit)
    return root, commit, artifacts, manifest


def _clone_artifacts(source, destination):
    def copy_or_link(src, dst):
        try:
            os.link(src, dst)
        except OSError:
            shutil.copy2(src, dst)

    return shutil.copytree(source, destination, copy_function=copy_or_link)


def test_complete_manifest_and_install_guide_verification(tmp_path, candidate_template, monkeypatch):
    template_root, commit, template_artifacts, _ = candidate_template
    monkeypatch.setenv("GIT_OPTIONAL_LOCKS", "0")
    _cache_template_tui_source(monkeypatch, template_root)

    case_manifest = tmp_path / "manifest"
    artifacts = _clone_artifacts(template_artifacts, case_manifest / "artifacts")
    manifest = verify_candidate(template_root, artifacts, source_commit=commit)
    assert len(manifest.artifacts) == 16
    assert manifest.candidate_commit == commit
    output = artifacts / "release-manifest.json"
    write_manifest(manifest, output)
    original = output.read_bytes()
    write_manifest(verify_candidate(template_root, artifacts, source_commit=commit), output)
    assert output.read_bytes() == original
    with pytest.raises(FileExistsError):
        write_manifest(manifest.model_copy(update={"source_commit": "f" * 40}), output)
    guide = case_manifest / "install.md"
    write_install_guide(template_root, artifacts, guide, source_commit=commit)
    original_guide = guide.read_bytes()
    write_install_guide(template_root, artifacts, guide, source_commit=commit)
    assert guide.read_bytes() == original_guide
    assert commit.encode() in original_guide
    assert len(list(artifacts.iterdir())) == 17
    with pytest.raises(ValueError, match="outside"):
        write_install_guide(template_root, artifacts, artifacts / "install.md", source_commit=commit)
    guide.write_text("previous reviewed handoff\n")
    with pytest.raises(FileExistsError, match="overwrite"):
        write_install_guide(template_root, artifacts, guide, source_commit=commit)
    assert guide.read_text() == "previous reviewed handoff\n"
    recorded = json.loads(original)
    recorded["artifacts"][0]["sha256"] = "f" * 64
    output.write_text(json.dumps(recorded))
    with pytest.raises(ValueError, match="recorded release manifest"):
        write_install_guide(template_root, artifacts, case_manifest / "unverified.md", source_commit=commit)
    assert not (case_manifest / "unverified.md").exists()
    output.write_bytes(original)
    damaged = artifacts / "nanobot-tui-linux-x64.zip.sha256"
    damaged.unlink()
    damaged.write_text("0" * 64 + "  nanobot-tui-linux-x64.zip\n")
    with pytest.raises(ValueError, match="checksum mismatch"):
        verify_candidate(template_root, artifacts, source_commit=commit)
    with pytest.raises(ValueError, match="checksum mismatch"):
        write_install_guide(template_root, artifacts, case_manifest / "damaged.md", source_commit=commit)
    assert not (case_manifest / "damaged.md").exists()


def test_candidate_retention_and_interruption_safety(tmp_path, candidate_template, monkeypatch):
    template_root, commit, template_artifacts, manifest = candidate_template
    monkeypatch.setenv("GIT_OPTIONAL_LOCKS", "0")
    _cache_template_tui_source(monkeypatch, template_root)

    case_retain = tmp_path / "retain"
    retain_artifacts = _clone_artifacts(template_artifacts, case_retain / "artifacts")
    root = clone_checkout(template_root, case_retain / "checkout")
    write_manifest(manifest, retain_artifacts / "release-manifest.json")
    (root / "private-untracked.txt").write_text("not release input")
    retained_out = case_retain / "retained"
    retain_candidate(root, retain_artifacts, retained_out, source_commit=commit)
    identity = json.loads((retained_out / "handoff.json").read_text())
    assert identity["candidate_commit"] == commit and identity["published"] is False
    assert identity["manifest_sha256"] == hashlib.sha256(
        (retain_artifacts / "release-manifest.json").read_bytes()
    ).hexdigest()
    for original_file in retain_artifacts.iterdir():
        assert (retained_out / "artifacts" / original_file.name).read_bytes() == original_file.read_bytes()
    independent = case_retain / "independent"
    subprocess.run(["git", "clone", "--no-local", str(retained_out / "source.git"), str(independent)],
                   check=True, capture_output=True)
    assert subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=independent, text=True).strip() == commit
    assert not (independent / "private-untracked.txt").exists()
    assert not (retained_out / "source.git/objects/info/alternates").exists()
    assert str(root) not in (retained_out / "source.git/config").read_text()
    assert verify_candidate(independent, retained_out / "artifacts", source_commit=commit) == manifest
    with pytest.raises(FileExistsError):
        retain_candidate(root, retain_artifacts, retained_out, source_commit=commit)

    case_interrupt = tmp_path / "interrupt"
    int_artifacts = _clone_artifacts(template_artifacts, case_interrupt / "artifacts")
    write_manifest(manifest, int_artifacts / "release-manifest.json")

    def interrupted_copy(source, target):
        raise OSError("controlled interrupted copy")

    with monkeypatch.context() as mp:
        mp.setattr(release_candidate.shutil, "copyfile", interrupted_copy)
        interrupted_out = case_interrupt / "interrupted"
        with pytest.raises(OSError, match="interrupted copy"):
            retain_candidate(template_root, int_artifacts, interrupted_out, source_commit=commit)
        assert not (interrupted_out / "handoff.json").exists()


def test_complete_candidate_rejects_mixed_or_incomplete_application_payload(
    tmp_path, candidate_template, monkeypatch,
):
    root, commit, template_artifacts, _ = candidate_template
    monkeypatch.setenv("GIT_OPTIONAL_LOCKS", "0")
    _cache_template_tui_source(monkeypatch, root)
    for mutation in ("wheel-code", "wheel-webui", "source-code", "source-missing", "source-extra"):
        artifacts = _clone_artifacts(template_artifacts, tmp_path / mutation / "artifacts")
        if mutation.startswith("wheel-"):
            wheel = next(artifacts.glob("*-macosx_13_0_arm64.whl"))
            with zipfile.ZipFile(wheel) as archive:
                entries = archive.infolist()
                files = {entry.filename: archive.read(entry) for entry in entries}
            wheel.unlink()
            name = "nanobot/__init__.py" if mutation == "wheel-code" else "nanobot/web/dist/index.html"
            files[name] += b"\n# stale build\n"
            record_name = next(name for name in files if name.endswith(".dist-info/RECORD"))
            record = io.StringIO()
            writer = csv.writer(record)
            for name, data in files.items():
                writer.writerow((name, "", "") if name == record_name else (name, packager._digest(data), len(data)))
            files[record_name] = record.getvalue().encode()
            with zipfile.ZipFile(wheel, "w") as archive:
                for entry in entries:
                    archive.writestr(entry, files[entry.filename])
        else:
            source = next(artifacts.glob("nanobot_ai-*.tar.gz"))
            files = packager.source_files(source.read_bytes())
            source.unlink()
            module = next(name for name in files if name.endswith("/nanobot/agent/loop.py"))
            if mutation == "source-code":
                files[module] += b"\n# stale build\n"
            elif mutation == "source-missing":
                del files[module]
            else:
                files[module.split("/", 1)[0] + "/nanobot/local-settings.json"] = b'{"local": true}'
            with tarfile.open(source, "w:gz") as archive:
                for name, data in files.items():
                    member = tarfile.TarInfo(name)
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
        with pytest.raises(ValueError, match="application payload"):
            verify_candidate(root, artifacts, source_commit=commit)
        assert not (artifacts / "release-manifest.json").exists(), mutation
