import hashlib
import io
import zipfile
from unittest.mock import AsyncMock

import httpx
import pytest
from packaging.tags import Tag

from nanobot.release_feed import CATALOGUE_URL, PYPI_URL, ReleaseFeed, ReleaseFeedError
from nanobot.releases import (
    ReleaseArtifact,
    ReleaseCatalogue,
    ReleaseManifest,
    ReleasePointer,
    release_filenames,
)

PLATFORM = "macosx_13_0_arm64"


@pytest.fixture(autouse=True)
def checksum_only_fixtures(monkeypatch):
    monkeypatch.setattr(ReleaseFeed, "_authorize", AsyncMock())


def wheel_bytes(version):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as wheel:
        wheel.writestr(f"nanobot_ai-{version}.dist-info/METADATA",
                       f"Metadata-Version: 2.1\nName: nanobot-ai\nVersion: {version}\n")
    return buffer.getvalue()


def pypi(version="0.3.5", data=None):
    data = data or wheel_bytes(version)
    return {
        "info": {"name": "nanobot-ai", "version": version, "requires_python": ">=3.11"},
        "urls": [{"filename": name, "size": len(data), "yanked": False,
                  "digests": {"sha256": hashlib.sha256(data).hexdigest()},
                  "url": f"https://files.pythonhosted.org/packages/test/{name}"}
                 for name in sorted(release_filenames(version)) if name.endswith((".whl", ".tar.gz"))],
    }


def preview(version="0.3.6.dev42"):
    data = wheel_bytes(version)
    manifest = ReleaseManifest(
        version=version, source_commit="a" * 40, candidate_commit="b" * 40, requires_python=">=3.11",
        artifacts=[ReleaseArtifact(filename=name, size=len(data), sha256=hashlib.sha256(data).hexdigest())
                   for name in sorted(release_filenames(version))],
    )
    payload = manifest.model_dump_json().encode()
    pointer = ReleasePointer(version=version, candidate_commit=manifest.candidate_commit,
                             manifest_sha256=hashlib.sha256(payload).hexdigest())
    return pointer, payload, data


def feed(tmp_path, handler, *, platform=PLATFORM, python="3.11.4"):
    return ReleaseFeed(tmp_path / "cache", transport=httpx.MockTransport(handler),
                       python_version=python, supported_tags=[Tag("py3", "none", platform)])


@pytest.mark.asyncio
async def test_catalogue_history_etag_cache_and_rollback_protection(tmp_path):
    # 1. New catalogue generation cannot rewrite observed release history across channels & mutation kinds
    for channel in ("stable", "preview"):
        for change in ("older", "changed_bytes", "reinstate", "removed_pointer"):
            case_dir = tmp_path / f"hist_{channel}_{change}"
            case_dir.mkdir()
            pointer, _, _ = preview("0.3.6" if channel == "stable" else "0.3.6.dev42")
            old = ReleaseCatalogue(
                generation=1, **{channel: pointer}, withdrawn={"0.3.6.dev40": "Broken startup"}
            )
            selected = old
            async with feed(
                case_dir, lambda _: httpx.Response(200, json=selected.model_dump(mode="json"))
            ) as client:
                assert await client.catalogue() == old
                if change == "older":
                    older = preview("0.3.5" if channel == "stable" else "0.3.6.dev41")[0]
                    selected = old.model_copy(update={"generation": 2, channel: older})
                elif change == "changed_bytes":
                    selected = old.model_copy(
                        update={"generation": 2, channel: pointer.model_copy(update={"manifest_sha256": "f" * 64})}
                    )
                elif change == "removed_pointer":
                    selected = old.model_copy(update={"generation": 2, channel: None})
                else:
                    selected = old.model_copy(update={"generation": 2, "withdrawn": {}})
                with pytest.raises(ReleaseFeedError):
                    await client.catalogue()
                newer = preview("0.3.7" if channel == "stable" else "0.3.7.dev1")[0]
                selected = old.model_copy(update={"generation": 2, channel: newer})
                assert getattr(await client.catalogue(), channel) == newer

    # 2. Cache survives new process ETag 304 and rejects rollback, equivocation, or 503
    cache_dir = tmp_path / "etag_cache"
    cache_dir.mkdir()
    pointer, _, _ = preview()
    catalogue = ReleaseCatalogue(generation=2, preview=pointer)
    async with feed(
        cache_dir,
        lambda _: httpx.Response(200, content=catalogue.model_dump_json(), headers={"etag": '"v2"'}),
    ) as client:
        await client.catalogue()

    def unchanged(request):
        assert request.headers["if-none-match"] == '"v2"'
        return httpx.Response(304)

    async with feed(cache_dir, unchanged) as client:
        assert await client.catalogue() == catalogue
    for changed in (ReleaseCatalogue(generation=1, preview=pointer), ReleaseCatalogue(generation=2)):
        async with feed(cache_dir, lambda _: httpx.Response(200, content=changed.model_dump_json())) as client:
            with pytest.raises(ReleaseFeedError, match="generation"):
                await client.catalogue()
    async with feed(cache_dir, lambda _: httpx.Response(503)) as client:
        with pytest.raises(httpx.HTTPStatusError):
            await client.catalogue()


@pytest.mark.asyncio
async def test_stable_selection_revalidation_and_metadata_validation(tmp_path):
    # 1. Stable selects and revalidates exact target, not new latest
    exact_dir = tmp_path / "exact"
    exact_dir.mkdir()
    requests = []

    def handler(request):
        requests.append(str(request.url))
        assert request.headers.get("authorization") is None
        assert str(request.url) in (f"{PYPI_URL}/json", f"{PYPI_URL}/0.3.5/json")
        return httpx.Response(200, json=pypi())

    async with feed(exact_dir, handler) as client:
        target = await client.latest("stable")
        assert target.artifact.filename.endswith(f"{PLATFORM}.whl")
        await client.revalidate(target)
    assert requests == [f"{PYPI_URL}/json", f"{PYPI_URL}/0.3.5/json"]

    # 2. Bad stable metadata never becomes an offer
    for change in ("partial", "duplicate", "yanked", "prerelease", "other_host", "other_name"):
        case_dir = tmp_path / f"bad_{change}"
        case_dir.mkdir()
        metadata = pypi()
        if change == "partial":
            metadata["urls"].pop()
        elif change == "duplicate":
            metadata["urls"].append(metadata["urls"][0])
        elif change == "yanked":
            metadata["urls"][0]["yanked"] = True
        elif change == "prerelease":
            metadata = pypi("0.3.6.dev1")
        elif change == "other_name":
            metadata["info"]["name"] = "not-nanobot"
        else:
            for file in metadata["urls"]:
                file["url"] = file["url"].replace("files.pythonhosted.org", "evil.example")
        async with feed(case_dir, lambda _: httpx.Response(200, json=metadata)) as client:
            with pytest.raises((ReleaseFeedError, ValueError)):
                await client.latest("stable")

    # 3. Unsupported runtime has no source-build fallback
    for idx, (platform, python) in enumerate([("win_arm64", "3.11.4"), (PLATFORM, "3.10.0")]):
        case_dir = tmp_path / f"unsupported_{idx}"
        case_dir.mkdir()
        async with feed(
            case_dir, lambda _: httpx.Response(200, json=pypi()), platform=platform, python=python
        ) as client:
            with pytest.raises(ReleaseFeedError):
                await client.latest("stable")


@pytest.mark.asyncio
async def test_preview_pinning_withdrawal_and_failure_isolation(tmp_path):
    # 1. Changed day feed does not alter already-approved preview, but withdrawal blocks revalidation
    pin_dir = tmp_path / "pin"
    pin_dir.mkdir()
    selected, manifest, _ = preview()
    newer, _, _ = preview("0.3.6.dev43")
    catalogue = ReleaseCatalogue(generation=1, preview=selected)

    def handler(request):
        if str(request.url) == CATALOGUE_URL:
            return httpx.Response(200, content=catalogue.model_dump_json())
        assert str(request.url) == selected.manifest_url
        return httpx.Response(200, content=manifest)

    async with feed(pin_dir, handler) as client:
        target = await client.latest("preview")
        catalogue = ReleaseCatalogue(generation=2, preview=newer)
        await client.revalidate(target)
        assert target.version == selected.version
        catalogue = ReleaseCatalogue(
            generation=3, preview=newer, withdrawn={target.version: "Startup regression"}
        )
        with pytest.raises(ReleaseFeedError, match="withdrawn"):
            await client.revalidate(target)

    # 2. Preview failure never falls back to checkout or PyPI
    absent_dir = tmp_path / "absent"
    absent_dir.mkdir()
    requests = []

    def absent(request):
        requests.append(str(request.url))
        return httpx.Response(404)

    async with feed(absent_dir, absent) as client:
        with pytest.raises(httpx.HTTPStatusError):
            await client.latest("preview")
    assert requests == [CATALOGUE_URL]

    # 3. Corrupt manifest cannot select a different build
    corrupt_dir = tmp_path / "corrupt"
    corrupt_dir.mkdir()
    pointer, manifest2, _ = preview()
    cat2 = ReleaseCatalogue(generation=1, preview=pointer)
    async with feed(corrupt_dir, lambda request: httpx.Response(200, content=(
        cat2.model_dump_json().encode() if str(request.url) == CATALOGUE_URL else manifest2 + b"\n"
    ))) as client:
        with pytest.raises(ValueError, match="checksum"):
            await client.latest("preview")


@pytest.mark.asyncio
async def test_download_verification_redirects_yank_and_cleanup(tmp_path):
    # 1. Untrusted redirect and oversized metadata rejected
    sec_dir = tmp_path / "sec"
    sec_dir.mkdir()
    requests = []

    def redirect(request):
        requests.append(str(request.url))
        return httpx.Response(302, headers={"location": "http://127.0.0.1/private"})

    async with feed(sec_dir, redirect) as client:
        with pytest.raises(ValueError, match="HTTPS"):
            await client.latest("stable")
    assert len(requests) == 1
    async with feed(sec_dir, lambda _: httpx.Response(200, content=b"x" * (256 * 1024 + 1))) as client:
        with pytest.raises(ReleaseFeedError, match="size limit"):
            await client.catalogue()

    # 2. Stages actual wheel across trusted redirect and reuses only verified bytes
    stage_dir = tmp_path / "stage"
    stage_dir.mkdir()
    data = wheel_bytes("0.3.5")

    def stage_handler(request):
        if request.url.host == "pypi.org":
            return httpx.Response(200, json=pypi(data=data))
        if request.url.host == "files.pythonhosted.org":
            return httpx.Response(302, headers={"location": "https://release-assets.githubusercontent.com/wheel"})
        assert request.url.host == "release-assets.githubusercontent.com"
        return httpx.Response(200, content=data)

    async with feed(stage_dir, stage_handler) as client:
        target = await client.latest("stable")
        wheel = await client.download(target, stage_dir / "staging")
        assert wheel.read_bytes() == data
        assert await client.download(target, wheel.parent) == wheel
        wheel.write_bytes(b"0" * len(data))
        with pytest.raises(ReleaseFeedError, match="checksum"):
            await client.download(target, wheel.parent)
        assert wheel.read_bytes() != data

    # 3. Download redirect does not inherit metadata host allowlist
    allow_dir = tmp_path / "allow"
    allow_dir.mkdir()
    allow_requests = []

    def allow_handler(request):
        allow_requests.append(str(request.url))
        if request.url.host == "pypi.org":
            return httpx.Response(200, json=pypi())
        return httpx.Response(302, headers={"location": "https://raw.githubusercontent.com/private-wheel"})

    async with feed(allow_dir, allow_handler) as client:
        target = await client.latest("stable")
        with pytest.raises(ValueError, match="HTTPS"):
            await client.download(target, allow_dir / "staging")
    assert not any("raw.githubusercontent.com" in url for url in allow_requests)
    assert list((allow_dir / "staging").iterdir()) == []

    # 4. Download size mismatch cleans partial file and never publishes bad wheel
    partial_dir = tmp_path / "partial"
    partial_dir.mkdir()

    def partial_handler(request):
        return (httpx.Response(200, json=pypi(data=data)) if request.url.host == "pypi.org"
                else httpx.Response(200, content=data[:-1]))

    async with feed(partial_dir, partial_handler) as client:
        target = await client.latest("stable")
        with pytest.raises(ReleaseFeedError, match="size"):
            await client.download(target, partial_dir / "staging")
    assert list((partial_dir / "staging").iterdir()) == []

    # 5. PyPI yank after confirmation blocks download without creating staging dir
    yank_dir = tmp_path / "yank"
    yank_dir.mkdir()
    metadata = pypi()
    async with feed(yank_dir, lambda _: httpx.Response(200, json=metadata)) as client:
        target = await client.latest("stable")
        metadata["urls"][0]["yanked"] = True
        with pytest.raises(ReleaseFeedError, match="withdrawn"):
            await client.download(target, yank_dir / "staging")
    assert not (yank_dir / "staging").exists()
