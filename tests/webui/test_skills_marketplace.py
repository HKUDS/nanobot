import hashlib
import io
import json
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest

from nanobot.webui.skills_marketplace import (
    SkillsMarketplaceError,
    _valid_skillhub_download_url,
    _validated_skillhub_entries,
    install_marketplace_skill,
    marketplace_skill_trends,
    search_marketplace_skills,
    trending_marketplace_skills,
)


@pytest.mark.asyncio
async def test_search_trending_and_error_handling(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # skills.sh search filters invalid/path-traversal entries and formats metadata.
    case1 = tmp_path / "skills_sh_search"
    skill_dir = case1 / "skills" / "react-testing"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text("---\nname: react-testing\n---\n", encoding="utf-8")
    seen: dict[str, Any] = {}

    class SearchResponse:
        def raise_for_status(self) -> None:
            pass

        def json(self) -> dict[str, Any]:
            return {
                "skills": [
                    {
                        "name": "React Testing",
                        "skillId": "react-testing",
                        "source": "acme/agent-skills",
                        "installs": 42,
                    },
                    {"skillId": "../escape", "source": "acme/agent-skills"},
                    {"skillId": "valid-name", "source": "not-a-repository"},
                ]
            }

    class SearchClient:
        async def __aenter__(self) -> "SearchClient":
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def get(self, url: str, *, params: dict[str, object]) -> SearchResponse:
            seen.update(url=url, params=params)
            return SearchResponse()

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.httpx.AsyncClient", lambda **_kwargs: SearchClient())
        mp.setattr("nanobot.webui.skills_marketplace.skills_install_supported", lambda: True)
        payload = await search_marketplace_skills("  react   testing  ", case1, provider="skills_sh")

    assert seen == {
        "url": "https://skills.sh/api/search",
        "params": {"q": "react testing", "limit": 20},
    }
    assert payload == {
        "query": "react testing",
        "provider": "skills_sh",
        "install_supported": True,
        "skills": [
            {
                "id": "acme/agent-skills/react-testing",
                "skill_id": "react-testing",
                "name": "React Testing",
                "source": "acme/agent-skills",
                "provider": "skills_sh",
                "installs": 42,
                "url": "https://skills.sh/acme/agent-skills/react-testing",
                "installed": False,
                "installation_status": "unknown",
                "install_supported": True,
                "metric": "installs_total",
            }
        ],
    }

    # skillhub search normalizes provider metadata.
    case2 = tmp_path / "skillhub_search"
    case2.mkdir()
    seen.clear()

    class SkillhubResponse:
        def raise_for_status(self) -> None:
            pass

        def json(self) -> dict[str, Any]:
            return {
                "results": [
                    {
                        "slug": "ima-skills",
                        "name": "ima-skills",
                        "namespace": {"handle": "tencent-adm"},
                        "source": "enterprise",
                        "version": "1.1.8",
                        "installs": 11831,
                        "downloads": 142525,
                        "publisher": {"verified": True},
                        "labels": {"requires_api_key": "true"},
                    }
                ]
            }

    class SkillhubClient:
        async def __aenter__(self) -> "SkillhubClient":
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def get(self, url: str, *, params: dict[str, object]) -> SkillhubResponse:
            seen.update(url=url, params=params)
            return SkillhubResponse()

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.httpx.AsyncClient", lambda **_kwargs: SkillhubClient())
        hub_payload = await search_marketplace_skills(" ima ", case2, provider="skillhub")

    assert seen == {
        "url": "https://api.skillhub.cn/api/v1/search",
        "params": {"q": "ima", "limit": 20},
    }
    assert hub_payload["provider"] == "skillhub"
    assert hub_payload["skills"] == [
        {
            "id": "skillhub:ima-skills",
            "skill_id": "ima-skills",
            "name": "ima-skills",
            "source": "@tencent-adm/ima-skills",
            "provider": "skillhub",
            "installs": 11831,
            "downloads": 142525,
            "url": "https://skillhub.cn/skills/tencent-adm/ima-skills",
            "installed": False,
            "installation_status": "available",
            "install_supported": True,
            "metric": "installs_total",
            "version": "1.1.8",
            "verified": True,
            "requires_api_key": True,
        }
    ]

    # skillhub search and trending listings both link to public skill details URL.
    row = {
        "slug": "mail-agent-goose",
        "displayName": "邮件管理器",
        "namespace": {"handle": "user_a3ed06bc"},
        "version": "2.2.0",
        "homepage": "https://api.skillhub.cn/user_a3ed06bc/mail-agent-goose",
    }
    for listing in ("search", "trending"):
        listing_dir = tmp_path / f"skillhub_listing_{listing}"
        listing_dir.mkdir()

        def respond(request: httpx.Request, _listing: str = listing) -> httpx.Response:
            if _listing == "search":
                assert request.url.path == "/api/v1/search"
                return httpx.Response(200, json={"results": [row]})
            assert request.url.path == "/api/v1/showcase/trending"
            return httpx.Response(200, json={"skills": [row]})

        with monkeypatch.context() as mp:
            mp.setattr(
                "nanobot.webui.skills_marketplace._skillhub_client",
                lambda _respond=respond: httpx.AsyncClient(transport=httpx.MockTransport(_respond)),
            )
            if listing == "search":
                listing_payload = await search_marketplace_skills(
                    "@user_a3ed06bc/mail-agent-goose", listing_dir, provider="skillhub",
                )
            else:
                listing_payload = await trending_marketplace_skills(listing_dir, provider="skillhub")

        assert len(listing_payload["skills"]) == 1, listing
        assert listing_payload["skills"][0]["url"] == (
            "https://skillhub.cn/skills/user_a3ed06bc/mail-agent-goose"
        ), listing

    # skills.sh trending diversifies sources and preserves original rank.
    class TrendingResponse:
        def raise_for_status(self) -> None:
            pass

        def json(self) -> dict[str, Any]:
            return {
                "skills": [
                    {"name": "First", "skillId": "first", "source": "acme/skills", "installs": 50},
                    {"name": "Second from same source", "skillId": "second", "source": "acme/skills", "installs": 49},
                    {"name": "Another", "skillId": "another", "source": "other/skills", "installs": 30},
                ]
            }

    class TrendingClient:
        async def __aenter__(self) -> "TrendingClient":
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def get(self, url: str) -> TrendingResponse:
            assert url == "https://skills.sh/api/skills/trending/0"
            return TrendingResponse()

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.httpx.AsyncClient", lambda **_kwargs: TrendingClient())
        trending = await trending_marketplace_skills(tmp_path / "trending", provider="skills_sh")
    assert trending["period"] == "24h"
    assert [(skill["name"], skill["rank"]) for skill in trending["skills"]] == [
        ("First", 1),
        ("Another", 3),
    ]

    # Trend history combines cached weekly installs with scraped page values and skips invalid ids.
    class TrendPageResponse:
        text = r"<script>\"values\":[3,5,8,13]</script>"

        def raise_for_status(self) -> None:
            pass

    class TrendPageClient:
        async def __aenter__(self) -> "TrendPageClient":
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def get(self, url: str) -> TrendPageResponse:
            assert url == "https://www.skills.sh/other/skills/second"
            return TrendPageResponse()

    async def weekly_installs(_client: object) -> dict[tuple[str, str], list[int]]:
        return {("acme/skills", "first"): [2, 4, 3, 8]}

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.httpx.AsyncClient", lambda **_kwargs: TrendPageClient())
        mp.setattr("nanobot.webui.skills_marketplace._load_weekly_installs", weekly_installs)
        assert await marketplace_skill_trends(
            ["acme/skills/first", "other/skills/second", "invalid"]
        ) == {
            "trends": {
                "acme/skills/first": [2, 4, 3, 8],
                "other/skills/second": [3, 5, 8, 13],
            }
        }

    # Upstream network errors return a safe 502 SkillsMarketplaceError.
    class FailingClient:
        async def __aenter__(self) -> "FailingClient":
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def get(self, *_args: object, **_kwargs: object) -> None:
            raise httpx.ConnectError("private network detail")

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.httpx.AsyncClient", lambda **_kwargs: FailingClient())
        with pytest.raises(SkillsMarketplaceError) as exc_info:
            await search_marketplace_skills("react", tmp_path, provider="skills_sh")
    assert exc_info.value.status == 502
    assert exc_info.value.message == "skills.sh search is temporarily unavailable"


@pytest.mark.asyncio
async def test_install_skills_sh_cli_and_idempotency(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install_dir = tmp_path / "fresh"
    install_dir.mkdir()
    seen: dict[str, Any] = {}

    class FakeProcess:
        returncode = 0

        async def communicate(self) -> tuple[bytes, None]:
            skill_dir = Path(seen["cwd"]) / "skills" / "react-testing"
            skill_dir.mkdir(parents=True)
            (skill_dir / "SKILL.md").write_text("---\nname: react-testing\n---\n", encoding="utf-8")
            return b"installed", None

        def kill(self) -> None:
            raise AssertionError("successful install must not be killed")

    async def create_subprocess_exec(*command: str, **kwargs: object) -> FakeProcess:
        seen.update(command=command, **kwargs)
        return FakeProcess()

    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.webui.skills_marketplace.shutil.which",
            lambda executable: "/usr/local/bin/npx" if executable == "npx" else None,
        )
        mp.setattr(
            "nanobot.webui.skills_marketplace.asyncio.create_subprocess_exec",
            create_subprocess_exec,
        )
        result = await install_marketplace_skill("acme/agent-skills", "react-testing", install_dir)

    assert result == {"installed": True, "already_installed": False, "name": "react-testing"}
    assert seen["command"] == (
        "/usr/local/bin/npx",
        "--yes",
        "skills@latest",
        "add",
        "acme/agent-skills",
        "--skill",
        "react-testing",
        "--agent",
        "openclaw",
        "--copy",
        "--yes",
    )
    assert Path(seen["cwd"]).parent == install_dir.resolve() / "skills"
    assert not Path(seen["cwd"]).exists()
    assert (install_dir / "skills" / "react-testing" / "SKILL.md").is_file()
    assert seen["env"]["DISABLE_TELEMETRY"] == "1"

    # Already-installed skill with matching origin is idempotent and skips subprocess launch.
    idem_dir = tmp_path / "idempotent"
    existing_dir = idem_dir / "skills" / "already-here"
    existing_dir.mkdir(parents=True)
    (existing_dir / "SKILL.md").write_text("---\nname: already-here\n---\n", encoding="utf-8")
    (existing_dir / ".nanobot-origin.json").write_text(json.dumps({
        "provider": "skills_sh", "source": "acme/agent-skills", "skill_id": "already-here",
    }), encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.asyncio.create_subprocess_exec", pytest.fail)
        idem_result = await install_marketplace_skill("acme/agent-skills", "already-here", idem_dir)
    assert idem_result == {"installed": True, "already_installed": True, "name": "already-here"}


@pytest.mark.asyncio
async def test_install_skillhub_fingerprint_and_security_guards(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # SkillHub download verifies content hash, extracts safely, writes origin, and is idempotent.
    archive_buffer = io.BytesIO()
    skill_content = b"---\nname: ima-skills\ndescription: Tencent knowledge skill.\n---\n"
    with zipfile.ZipFile(archive_buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("SKILL.md", skill_content)
        archive.writestr("_meta.json", b'{"version":"1.1.8"}')
    archive_bytes = archive_buffer.getvalue()
    file_hash = hashlib.sha256(skill_content).hexdigest()
    content_hash = hashlib.sha256(f"SKILL.md:{file_hash}\n".encode()).hexdigest()

    class FakeResponse:
        def __init__(
            self,
            *,
            payload: dict[str, Any] | None = None,
            status_code: int = 200,
            headers: dict[str, str] | None = None,
            content: bytes = b"",
        ) -> None:
            self.payload = payload or {}
            self.status_code = status_code
            self.headers = headers or {}
            self.content = content

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise httpx.HTTPStatusError(
                    "failed",
                    request=httpx.Request("GET", "https://example.com"),
                    response=httpx.Response(self.status_code),
                )

        def json(self) -> dict[str, Any]:
            return self.payload

        async def __aenter__(self) -> "FakeResponse":
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def aiter_bytes(self):
            yield self.content[:12]
            yield self.content[12:]

    class FakeClient:
        async def __aenter__(self) -> "FakeClient":
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def get(self, url: str, *, params: dict[str, str] | None = None) -> FakeResponse:
            if url.endswith("/signature"):
                return FakeResponse(payload={"signed": True, "content_hash": content_hash})
            assert url == "https://api.skillhub.cn/api/v1/download"
            assert params == {"slug": "ima-skills", "version": "1.1.8"}
            return FakeResponse(
                status_code=302,
                headers={
                    "location": (
                        "https://skillhub-1388575217.cos.accelerate.myqcloud.com/"
                        "skills/ima-skills.zip"
                    )
                },
            )

        def stream(self, method: str, url: str, *, headers: dict[str, str]) -> FakeResponse:
            assert method == "GET"
            assert url.endswith("/skills/ima-skills.zip")
            assert "application/zip" in headers["Accept"]
            return FakeResponse(
                headers={"content-length": str(len(archive_bytes))},
                content=archive_bytes,
            )

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.httpx.AsyncClient", lambda **_kwargs: FakeClient())
        result = await install_marketplace_skill(
            "", "ima-skills", tmp_path, provider="skillhub", version="1.1.8",
        )
        assert result == {
            "installed": True,
            "already_installed": False,
            "name": "ima-skills",
            "provider": "skillhub",
            "version": "1.1.8",
        }
        assert (tmp_path / "skills" / "ima-skills" / "SKILL.md").read_bytes() == skill_content
        assert json.loads((tmp_path / "skills" / "ima-skills" / ".nanobot-origin.json").read_text()) == {
            "provider": "skillhub", "source": "", "skill_id": "ima-skills",
        }
        assert (await install_marketplace_skill("", "ima-skills", tmp_path, provider="skillhub"))["already_installed"]

    # Download URL validation allows only pinned HTTPS cloud hosts.
    url_cases = [
        ("https://skillhub.cos.myqcloud.com/skills/example.zip", True),
        ("https://skillhub.cos.myqcloud.com:443/skills/example.zip", True),
        ("http://skillhub.cos.myqcloud.com/skills/example.zip", False),
        ("https://myqcloud.com/skills/example.zip", False),
        ("https://skillhub.cos.myqcloud.com.evil.example/skill.zip", False),
        ("https://user@skillhub.cos.myqcloud.com/skill.zip", False),
        ("https://skillhub.cos.myqcloud.com:not-a-port/skill.zip", False),
    ]
    for url, valid in url_cases:
        assert _valid_skillhub_download_url(url) is valid, url

    # Archive validation rejects path traversal entries.
    traversal_buf = io.BytesIO()
    with zipfile.ZipFile(traversal_buf, "w") as archive:
        archive.writestr("SKILL.md", "---\nname: safe\n---\n")
        archive.writestr("../outside.sh", "#!/bin/sh\n")
    traversal_buf.seek(0)
    with zipfile.ZipFile(traversal_buf) as archive:
        with pytest.raises(SkillsMarketplaceError, match="unsafe path"):
            _validated_skillhub_entries(archive)


@pytest.mark.asyncio
async def test_install_marketplace_skill_rejects_symlinked_skills_root(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    outside = tmp_path / "outside"
    workspace.mkdir()
    outside.mkdir()
    try:
        (workspace / "skills").symlink_to(outside, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"directory symlink unavailable: {exc}")

    with pytest.raises(SkillsMarketplaceError) as exc_info:
        await install_marketplace_skill(
            "",
            "ima-skills",
            workspace,
            provider="skillhub",
            version="1.1.8",
        )

    assert exc_info.value.status == 403
    assert list(outside.iterdir()) == []


def test_skillhub_archive_validation_rejects_non_deflated_codecs_and_mismatched_stored_size(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import struct

    from nanobot.webui import skills_marketplace as marketplace_mod
    from nanobot.webui.skills_marketplace import (
        _extract_skillhub_archive,
        _validate_skillhub_archive,
    )

    def _spoof_file_size(raw_zip: bytes, target_name: bytes, spoofed_size: int) -> bytes:
        data = bytearray(raw_zip)
        # Patch local file header (PK\x03\x04) uncompressed size at offset +22
        lidx = 0
        while True:
            pos = data.find(b"PK\x03\x04", lidx)
            if pos == -1:
                break
            name_len = struct.unpack_from("<H", data, pos + 26)[0]
            name = bytes(data[pos + 30 : pos + 30 + name_len])
            if name == target_name:
                struct.pack_into("<I", data, pos + 22, spoofed_size)
            lidx = pos + 4
        # Patch central directory header (PK\x01\x02) uncompressed size at offset +24
        cidx = 0
        while True:
            pos = data.find(b"PK\x01\x02", cidx)
            if pos == -1:
                break
            name_len = struct.unpack_from("<H", data, pos + 28)[0]
            name = bytes(data[pos + 46 : pos + 46 + name_len])
            if name == target_name:
                struct.pack_into("<I", data, pos + 24, spoofed_size)
            cidx = pos + 4
        return bytes(data)

    for codec_name, compression in (("bzip2", zipfile.ZIP_BZIP2), ("lzma", zipfile.ZIP_LZMA)):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=compression) as zf:
            zf.writestr("SKILL.md", "---\nname: bomb\n---\n")
            zf.writestr("bomb.bin", b"\x00" * (2 * 1024 * 1024))
        spoofed = _spoof_file_size(buf.getvalue(), b"bomb.bin", 10)
        archive_path = tmp_path / f"bomb_{codec_name}.zip"
        archive_path.write_bytes(spoofed)

        with zipfile.ZipFile(archive_path, "r") as archive:
            with pytest.raises(SkillsMarketplaceError) as exc_info:
                _validated_skillhub_entries(archive)
            assert exc_info.value.status == 422, codec_name

        with pytest.raises(SkillsMarketplaceError) as exc_info:
            _validate_skillhub_archive(archive_path)
        assert exc_info.value.status == 422, codec_name

    # Stored entry with mismatched compress_size != file_size is also rejected (422).
    stored_buf = io.BytesIO()
    with zipfile.ZipFile(stored_buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("SKILL.md", "---\nname: stored\n---\n")
        zf.writestr("data.bin", b"A" * 64)
    spoofed_stored = _spoof_file_size(stored_buf.getvalue(), b"data.bin", 10)
    stored_path = tmp_path / "spoofed_stored.zip"
    stored_path.write_bytes(spoofed_stored)
    with zipfile.ZipFile(stored_path, "r") as archive:
        with pytest.raises(SkillsMarketplaceError) as exc_info:
            _validated_skillhub_entries(archive)
        assert exc_info.value.status == 422

    # ZIP_DEFLATED exceeding _SKILLHUB_MAX_UNPACKED_BYTES raises 413 at header validation,
    # spoofed file_size=10 is bounded by ZipExtFile + CRC check, and cumulative read/write caps
    # in _validate_skillhub_archive and _extract_skillhub_archive enforce 413 defense in depth.
    deflated_buf = io.BytesIO()
    with zipfile.ZipFile(deflated_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("SKILL.md", "---\nname: big\n---\n")
        zf.writestr("payload.bin", b"A" * 2048)
    big_path = tmp_path / "big_deflated.zip"
    big_path.write_bytes(deflated_buf.getvalue())

    with monkeypatch.context() as mp:
        mp.setattr(marketplace_mod, "_SKILLHUB_MAX_UNPACKED_BYTES", 1024)
        with pytest.raises(SkillsMarketplaceError) as exc_info:
            _validate_skillhub_archive(big_path)
        assert exc_info.value.status == 413
        with pytest.raises(SkillsMarketplaceError) as exc_info:
            _extract_skillhub_archive(big_path, tmp_path / "extract_header_cap")
        assert exc_info.value.status == 413

    spoofed_deflated = tmp_path / "spoofed_deflated.zip"
    spoofed_deflated.write_bytes(_spoof_file_size(deflated_buf.getvalue(), b"payload.bin", 10))
    with monkeypatch.context() as mp:
        mp.setattr(marketplace_mod, "_SKILLHUB_MAX_UNPACKED_BYTES", 1024)
        with pytest.raises(zipfile.BadZipFile):
            _validate_skillhub_archive(spoofed_deflated)
        with pytest.raises(zipfile.BadZipFile):
            _extract_skillhub_archive(spoofed_deflated, tmp_path / "extract_spoofed")

    # Defense-in-depth runtime cumulative byte cap (413) if an archive stream ever emits > limit bytes.
    with monkeypatch.context() as mp:
        mp.setattr(marketplace_mod, "_SKILLHUB_MAX_UNPACKED_BYTES", 1024)
        mp.setattr(
            marketplace_mod,
            "_validated_skillhub_entries",
            lambda archive: [(info, info.filename) for info in archive.infolist()],
        )
        with pytest.raises(SkillsMarketplaceError) as exc_info:
            _validate_skillhub_archive(big_path)
        assert exc_info.value.status == 413
        with pytest.raises(SkillsMarketplaceError) as exc_info:
            _extract_skillhub_archive(big_path, tmp_path / "extract_stream_cap")
        assert exc_info.value.status == 413
