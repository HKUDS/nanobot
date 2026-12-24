import hashlib
import json
from urllib.error import HTTPError

import pytest
from packaging.tags import Tag, mac_platforms
from pydantic import ValidationError

from nanobot.releases import (
    PLATFORMS,
    ReleaseArtifact,
    ReleaseCatalogue,
    ReleaseManifest,
    ReleasePointer,
    release_filenames,
)
from scripts import prepare_pypi_release
from scripts import reconcile_pypi_release as reconcile


def manifest(version="0.3.6.dev42"):
    return ReleaseManifest(
        version=version, source_commit="a" * 40, candidate_commit="b" * 40,
        requires_python=">=3.11",
        artifacts=[ReleaseArtifact(filename=name, size=123, sha256="c" * 64)
                   for name in sorted(release_filenames(version))],
    )


def pointer(version):
    release = manifest(version)
    return ReleasePointer(version=version, candidate_commit=release.candidate_commit,
                          manifest_sha256=hashlib.sha256(release.model_dump_json().encode()).hexdigest())


def test_catalogue_selection_withdrawal_and_validation():
    catalogue = ReleaseCatalogue(generation=10, stable=pointer("0.3.5"), preview=pointer("0.3.6.dev42"))
    assert catalogue.latest("stable").version == "0.3.5"
    assert catalogue.latest("preview").version == "0.3.6.dev42"
    released = ReleaseCatalogue(generation=11, stable=pointer("0.3.6"), preview=catalogue.preview)
    assert released.latest("preview").version == "0.3.6"

    withdrawn = ReleaseCatalogue(generation=10, stable=pointer("0.3.5"), preview=pointer("0.3.6.dev42"),
                                 withdrawn={"0.3.6.dev42": "Broken startup"})
    assert withdrawn.latest("preview").version == "0.3.5"
    with pytest.raises(ValueError, match="older"):
        withdrawn.latest("preview", minimum_generation=11)
    assert ReleaseCatalogue(generation=10).latest("stable") is None

    for version in ("0.3.6.dev42", "0.3.6rc1", "0.3.6+local", "../main", "00.3.6"):
        with pytest.raises(ValueError, match="."):
            ReleaseCatalogue.model_validate({
                "generation": 1,
                "stable": {"version": version, "candidate_commit": "a" * 40, "manifest_sha256": "b" * 64},
            })

    with pytest.raises(ValidationError):
        ReleaseCatalogue.model_validate_json('{"schema_version":2,"generation":1}')
    with pytest.raises(ValidationError, match="withdrawal reason"):
        ReleaseCatalogue(generation=1, withdrawn={"0.3.6.dev42": " "})


def test_wheel_selection_and_platform_guards():
    release = manifest()

    for platform in (
        "macosx_13_0_arm64", "macosx_13_0_x86_64", "manylinux_2_17_aarch64",
        "manylinux_2_17_x86_64", "win_amd64",
    ):
        artifact = release.wheel_for(python_version="3.11.4", supported_tags=[Tag("py3", "none", platform)])
        assert artifact.filename == f"nanobot_ai-0.3.6.dev42-py3-none-{platform}.whl", platform
        assert release.artifact_url(artifact) == (
            "https://github.com/HKUDS/nanobot/releases/download/v0.3.6.dev42/"
            f"{artifact.filename}#sha256={'c' * 64}"
        ), platform

    tags = [Tag("py3", "none", platform) for platform in mac_platforms((15, 0), "arm64")]
    assert release.wheel_for(python_version="3.14.0", supported_tags=tags).filename.endswith(
        "macosx_13_0_arm64.whl"
    )

    for platform in ("musllinux_1_2_x86_64", "win_arm64"):
        with pytest.raises(ValueError, match="No compatible"):
            release.wheel_for(python_version="3.11.4", supported_tags=[Tag("py3", "none", platform)])

    with pytest.raises(ValueError, match="requires Python"):
        release.wheel_for(python_version="3.10.0", supported_tags=[Tag("py3", "none", "win_amd64")])


def test_manifest_verification_and_upload_integrity():
    release = manifest()
    payload = release.model_dump_json().encode()
    selected = pointer(release.version)
    assert selected.verify_manifest(payload) == release
    with pytest.raises(ValueError, match="checksum"):
        selected.verify_manifest(payload + b"\n")
    other_commit = selected.model_copy(update={"candidate_commit": "d" * 40})
    with pytest.raises(ValueError, match="identity"):
        other_commit.verify_manifest(payload)

    for change in ("missing", "duplicate", "mixed_version", "universal", "url"):
        doc = manifest().model_dump(mode="json")
        if change == "missing":
            doc["artifacts"].pop()
        elif change == "duplicate":
            doc["artifacts"][-1] = doc["artifacts"][0]
        elif change == "mixed_version":
            doc["artifacts"][-1]["filename"] = "nanobot_ai-0.3.5.tar.gz"
        elif change == "universal":
            doc["artifacts"][-1]["filename"] = "nanobot_ai-0.3.6.dev42-py3-none-any.whl"
        else:
            doc["artifacts"][0]["url"] = "https://untrusted.example/installer.sh"
        with pytest.raises(ValidationError):
            ReleaseManifest.model_validate_json(json.dumps(doc))


@pytest.fixture
def accepted_release(tmp_path):
    source = tmp_path / "release"
    source.mkdir()
    artifacts = []
    for filename in sorted(release_filenames("1.2.3")):
        data = filename.encode()
        (source / filename).write_bytes(data)
        artifacts.append(ReleaseArtifact(filename=filename, size=len(data), sha256=hashlib.sha256(data).hexdigest()))
    manifest_obj = ReleaseManifest(version="1.2.3", source_commit="b" * 40, candidate_commit="b" * 40,
                                   requires_python=">=3.11", artifacts=artifacts)
    payload = manifest_obj.model_dump_json()
    (source / "release-manifest.json").write_text(payload)
    accepted = tmp_path / "accepted-manifest.json"
    accepted.write_text(payload)
    return source, tmp_path / "output", accepted


def test_stages_only_matching_pypi_distributions(accepted_release):
    source, output, accepted = accepted_release
    prepare_pypi_release.stage_release(source, output, accepted_manifest=accepted, version="1.2.3", tag_commit="b" * 40)
    assert {path.name for path in output.iterdir()} == {
        name for name in release_filenames("1.2.3") if name.endswith((".whl", ".tar.gz"))
    }
    assert all(path.read_bytes() == (source / path.name).read_bytes() for path in output.iterdir())


@pytest.mark.parametrize("failure", ["changed", "missing_archive", "wrong_tag", "different_manifest", "preview"])
def test_refuses_unaccepted_or_incomplete_release(accepted_release, failure):
    source, output, accepted = accepted_release
    version, commit = "1.2.3", "b" * 40
    archive = next(source.glob("nanobot-tui-*.zip"))
    if failure == "changed":
        data = archive.read_bytes()
        archive.write_bytes(b"x" * len(data))
    elif failure == "missing_archive":
        archive.unlink()
    elif failure == "wrong_tag":
        commit = "c" * 40
    elif failure == "different_manifest":
        (source / "release-manifest.json").write_bytes(accepted.read_bytes() + b"\n")
    else:
        version = "1.2.3.dev1"
    with pytest.raises(ValueError):
        prepare_pypi_release.stage_release(source, output, accepted_manifest=accepted, version=version, tag_commit=commit)
    assert not output.exists()


@pytest.fixture
def staged_pypi_release(tmp_path):
    names = {f"nanobot_ai-1.2.3-py3-none-{platform}.whl" for platform in PLATFORMS.values()}
    names.add("nanobot_ai-1.2.3.tar.gz")
    for name in names:
        (tmp_path / name).write_bytes(name.encode())
    return tmp_path


def _reconcile_index_entry(path):
    content = path.read_bytes()
    return {"filename": path.name, "size": len(content), "yanked": False,
            "digests": {"sha256": hashlib.sha256(content).hexdigest()}}


def _serve_reconcile_index(monkeypatch, entries):
    payload = json.dumps({"info": {"name": "nanobot-ai", "version": "1.2.3"}, "urls": entries}).encode()

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def read(self, size):
            return payload[:size]

    monkeypatch.setattr(reconcile, "urlopen", lambda url, timeout: Response())


def test_new_release_uploads_all_files(staged_pypi_release, monkeypatch):
    def missing(url, timeout):
        raise HTTPError(url, 404, "Not Found", {}, None)
    monkeypatch.setattr(reconcile, "urlopen", missing)
    assert reconcile.remove_uploaded_files(staged_pypi_release, version="1.2.3", destination="pypi") == 6
    assert len(list(staged_pypi_release.iterdir())) == 6


def test_index_failure_never_becomes_a_new_release(staged_pypi_release, monkeypatch):
    def unavailable(url, timeout):
        raise HTTPError(url, 503, "Unavailable", {}, None)
    monkeypatch.setattr(reconcile, "urlopen", unavailable)
    with pytest.raises(HTTPError):
        reconcile.remove_uploaded_files(staged_pypi_release, version="1.2.3", destination="pypi")
    assert len(list(staged_pypi_release.iterdir())) == 6


def test_retry_uploads_only_missing_files(staged_pypi_release, monkeypatch):
    already_uploaded = sorted(staged_pypi_release.iterdir())[:2]
    _serve_reconcile_index(monkeypatch, [_reconcile_index_entry(path) for path in already_uploaded])
    assert reconcile.remove_uploaded_files(staged_pypi_release, version="1.2.3", destination="testpypi") == 4
    assert all(not path.exists() for path in already_uploaded)
    assert len(list(staged_pypi_release.iterdir())) == 4


def test_complete_release_requires_no_upload(staged_pypi_release, monkeypatch):
    _serve_reconcile_index(monkeypatch, [_reconcile_index_entry(path) for path in staged_pypi_release.iterdir()])
    assert reconcile.remove_uploaded_files(staged_pypi_release, version="1.2.3", destination="pypi") == 0
    assert not list(staged_pypi_release.iterdir())


@pytest.mark.parametrize("change", ["digest", "unexpected", "yanked", "duplicate"])
def test_refuses_inconsistent_index_without_removing_files(staged_pypi_release, monkeypatch, change):
    paths = sorted(staged_pypi_release.iterdir())
    entries = [_reconcile_index_entry(path) for path in paths[:2]]
    if change == "digest":
        entries[1]["digests"]["sha256"] = "0" * 64
    elif change == "unexpected":
        entries[1]["filename"] = "other.whl"
    elif change == "yanked":
        entries[1]["yanked"] = True
    else:
        entries[1] = entries[0]
    _serve_reconcile_index(monkeypatch, entries)
    with pytest.raises(ValueError):
        reconcile.remove_uploaded_files(staged_pypi_release, version="1.2.3", destination="pypi")
    assert len(list(staged_pypi_release.iterdir())) == 6
