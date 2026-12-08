import hashlib
import json

import pytest
from packaging.tags import Tag, mac_platforms
from pydantic import ValidationError

from nanobot.releases import (
    ReleaseArtifact,
    ReleaseCatalogue,
    ReleaseManifest,
    ReleasePointer,
    release_filenames,
)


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
    # Preview is opt-in and subscribers receive the final release once promoted.
    catalogue = ReleaseCatalogue(generation=10, stable=pointer("0.3.5"), preview=pointer("0.3.6.dev42"))
    assert catalogue.latest("stable").version == "0.3.5"
    assert catalogue.latest("preview").version == "0.3.6.dev42"
    released = ReleaseCatalogue(generation=11, stable=pointer("0.3.6"), preview=catalogue.preview)
    assert released.latest("preview").version == "0.3.6"

    # Withdrawn releases, stale catalogues, and empty catalogues are not update offers.
    withdrawn = ReleaseCatalogue(generation=10, stable=pointer("0.3.5"), preview=pointer("0.3.6.dev42"),
                                 withdrawn={"0.3.6.dev42": "Broken startup"})
    assert withdrawn.latest("preview").version == "0.3.5"
    with pytest.raises(ValueError, match="older"):
        withdrawn.latest("preview", minimum_generation=11)
    assert ReleaseCatalogue(generation=10).latest("stable") is None

    # Stable catalogue never accepts unreleased or noncanonical targets.
    for version in ("0.3.6.dev42", "0.3.6rc1", "0.3.6+local", "../main", "00.3.6"):
        with pytest.raises(ValueError, match="."):
            ReleaseCatalogue.model_validate({
                "generation": 1,
                "stable": {"version": version, "candidate_commit": "a" * 40, "manifest_sha256": "b" * 64},
            })

    # Unknown schema versions and blank withdrawal reasons fail closed.
    with pytest.raises(ValidationError):
        ReleaseCatalogue.model_validate_json('{"schema_version":2,"generation":1}')
    with pytest.raises(ValidationError, match="withdrawal reason"):
        ReleaseCatalogue(generation=1, withdrawn={"0.3.6.dev42": " "})


def test_wheel_selection_and_platform_guards():
    release = manifest()

    # Target wheel and download URL are owned by the manifest across supported platforms.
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

    # Newer macOS uses the compatible minimum platform tag.
    tags = [Tag("py3", "none", platform) for platform in mac_platforms((15, 0), "arm64")]
    assert release.wheel_for(python_version="3.14.0", supported_tags=tags).filename.endswith(
        "macosx_13_0_arm64.whl"
    )

    # Unsupported platforms never fall back to source builds.
    for platform in ("musllinux_1_2_x86_64", "win_arm64"):
        with pytest.raises(ValueError, match="No compatible"):
            release.wheel_for(python_version="3.11.4", supported_tags=[Tag("py3", "none", platform)])

    # Python version requirement is checked before platform selection.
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

    # Manifest rejects partial, duplicate, mixed-version, universal, or redirected uploads.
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
