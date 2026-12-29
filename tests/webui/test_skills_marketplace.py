import asyncio
import hashlib
import io
import json
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest

from nanobot.agent.skills import SkillsLoader
from nanobot.config.loader import save_config
from nanobot.config.schema import Config
from nanobot.webui.skills_api import (
    delete_webui_skill,
    webui_skill_detail_payload,
    webui_skills_payload,
)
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

    class FailingClient:
        async def __aenter__(self) -> "FailingClient":
            return self

        async def __aexit__(self, *_args: object) -> None:
            pass

        async def get(self, *_args: object, **_kwargs: object) -> None:
            raise httpx.ConnectError("private network detail")

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace._skills_client", SearchClient)
        mp.setattr("nanobot.webui.skills_marketplace._skillhub_client", SkillhubClient)
        mp.setattr("nanobot.webui.skills_marketplace.skills_install_supported", lambda: False)
        combined = await search_marketplace_skills("  react   testing  ", tmp_path)
        assert combined["query"] == "react testing"
        assert combined["provider"] == "all"
        assert combined["install_supported"] is True
        assert [skill["provider"] for skill in combined["skills"]] == ["skills_sh", "skillhub"]

        mp.setattr("nanobot.webui.skills_marketplace._skills_client", TrendingClient)
        mp.setattr("nanobot.webui.skills_marketplace._skillhub_client", FailingClient)
        partial = await trending_marketplace_skills(tmp_path)
        assert partial["period"] == "mixed"
        assert partial["install_supported"] is False
        assert [skill["name"] for skill in partial["skills"]] == ["First", "Another"]

        mp.setattr("nanobot.webui.skills_marketplace._skills_client", FailingClient)
        with pytest.raises(SkillsMarketplaceError, match="skill marketplaces are temporarily unavailable") as both:
            await search_marketplace_skills("react", tmp_path)
        assert both.value.status == 502

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.httpx.AsyncClient", lambda **_kwargs: FailingClient())
        with pytest.raises(SkillsMarketplaceError) as exc_info:
            await search_marketplace_skills("react", tmp_path, provider="skills_sh")
    assert exc_info.value.status == 502
    assert exc_info.value.message == "skills.sh search is temporarily unavailable"

    with pytest.raises(SkillsMarketplaceError) as short_ascii_exc:
        await search_marketplace_skills("a", case2, provider="skillhub")
    assert short_ascii_exc.value.status == 400

    seen.clear()
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.webui.skills_marketplace.httpx.AsyncClient", lambda **_kwargs: SkillhubClient())
        cjk_payload = await search_marketplace_skills("猫", case2, provider="skillhub")
    assert seen == {
        "url": "https://api.skillhub.cn/api/v1/search",
        "params": {"q": "猫", "limit": 20},
    }
    assert cjk_payload["query"] == "猫"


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


_IDENTITY_NAME = "agent-browser"
_IDENTITY_SOURCE = "vercel-labs/agent-browser"


@pytest.fixture
def identity_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        rows = [
            {"skillId": _IDENTITY_NAME, "source": _IDENTITY_SOURCE},
            {"skillId": _IDENTITY_NAME, "source": "101-skills/superpowers"},
        ]
        if request.url.host == "api.skillhub.cn":
            rows = [{"slug": _IDENTITY_NAME, "namespace": {"handle": "someone"}}]
            key = "results" if request.url.path.endswith("search") else "skills"
        else:
            key = "skills"
        return httpx.Response(200, json={key: rows})

    for client in ("_skills_client", "_skillhub_client"):
        monkeypatch.setattr(
            f"nanobot.webui.skills_marketplace.{client}",
            lambda: httpx.AsyncClient(transport=httpx.MockTransport(respond)),
        )


@pytest.fixture
def identity_installer(monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    stages: list[Path] = []

    async def launch(*command: str, cwd: str, **_kwargs: object):
        stage = Path(cwd) / "skills" / _IDENTITY_NAME
        stages.append(stage)

        class Process:
            returncode = 0

            async def communicate(self):
                stage.mkdir(parents=True)
                (stage / "SKILL.md").write_text(
                    f"---\nname: {_IDENTITY_NAME}\ndescription: Browser skill\n---\n{command[4]}\n",
                    encoding="utf-8",
                )
                return b"installed", None

        return Process()

    monkeypatch.setattr("nanobot.webui.skills_marketplace.shutil.which", lambda _: "npx")
    monkeypatch.setattr("nanobot.webui.skills_marketplace.asyncio.create_subprocess_exec", launch)
    return stages


@pytest.mark.asyncio
async def test_source_identity_survives_restart_move_delete_and_reinstall(
    tmp_path: Path, identity_catalog: None, identity_installer: list[Path],
) -> None:
    workspace = tmp_path / "workspace"
    project_skill = Path(".agents") / "skills" / _IDENTITY_NAME / "SKILL.md"
    (workspace / project_skill).parent.mkdir(parents=True)
    project_content = f"---\nname: {_IDENTITY_NAME}\ndescription: Project override\n---\nUse project instructions."
    (workspace / project_skill).write_text(project_content, encoding="utf-8")
    await install_marketplace_skill(_IDENTITY_SOURCE, _IDENTITY_NAME, workspace)
    assert SkillsLoader(workspace).load_skill(_IDENTITY_NAME) == project_content
    original = webui_skill_detail_payload(workspace, _IDENTITY_NAME)
    assert original and _IDENTITY_SOURCE in original["raw_markdown"]
    entry = next(skill for skill in webui_skills_payload(workspace)["skills"] if skill["name"] == _IDENTITY_NAME)
    assert entry["source"] == "workspace" and entry["deletable"]

    for payload in (
        await search_marketplace_skills(_IDENTITY_NAME, workspace),
        await trending_marketplace_skills(workspace),
    ):
        assert [skill["installation_status"] for skill in payload["skills"]] == [
            "installed", "conflict", "conflict",
        ]
        assert [skill["installed"] for skill in payload["skills"]] == [True, False, False]
    assert (await install_marketplace_skill(_IDENTITY_SOURCE.upper(), _IDENTITY_NAME, workspace))["already_installed"]
    for source, provider in (("101-skills/superpowers", "skills_sh"), ("", "skillhub")):
        with pytest.raises(SkillsMarketplaceError) as error:
            await install_marketplace_skill(source, _IDENTITY_NAME, workspace, provider=provider)
        assert error.value.status == 409
    assert len(identity_installer) == 1
    assert webui_skill_detail_payload(workspace, _IDENTITY_NAME) == original

    moved = tmp_path / "moved"
    workspace.rename(moved)
    assert (await search_marketplace_skills(_IDENTITY_NAME, moved))["skills"][0]["installed"]
    loader = SkillsLoader(moved)
    summary = loader.build_skills_summary()
    receipt = moved / "skills" / _IDENTITY_NAME / ".nanobot-origin.json"
    saved_receipt = receipt.read_bytes()
    receipt.unlink()
    assert SkillsLoader(moved).build_skills_summary() == summary
    assert webui_skill_detail_payload(moved, _IDENTITY_NAME) == original
    receipt.write_bytes(saved_receipt)

    config_path = tmp_path / "instance" / "config.json"
    save_config(Config(), config_path)
    delete_webui_skill(moved, _IDENTITY_NAME, disabled_skills=set(), config_path=config_path)
    assert not receipt.exists()
    assert webui_skill_detail_payload(moved, _IDENTITY_NAME) is None
    assert (moved / project_skill).read_text(encoding="utf-8") == project_content
    assert all(not skill["installed"] for skill in (await search_marketplace_skills(_IDENTITY_NAME, moved))["skills"])
    await install_marketplace_skill("101-skills/superpowers", _IDENTITY_NAME, moved)
    rows = (await search_marketplace_skills(_IDENTITY_NAME, moved))["skills"]
    assert [skill["installation_status"] for skill in rows] == ["conflict", "installed", "conflict"]


@pytest.mark.asyncio
@pytest.mark.parametrize("receipt", [None, "{broken", '{"provider":"skills_sh"}'])
async def test_legacy_or_damaged_receipt_preserves_skill_without_claiming_origin(
    tmp_path: Path, identity_catalog: None, identity_installer: list[Path], receipt: str | None,
) -> None:
    directory = tmp_path / "skills" / _IDENTITY_NAME
    directory.mkdir(parents=True)
    content = "---\nname: agent-browser\n---\nLocal instructions\n"
    (directory / "SKILL.md").write_text(content, encoding="utf-8")
    if receipt is not None:
        (directory / ".nanobot-origin.json").write_text(receipt, encoding="utf-8")
    for _ in range(2):
        rows = (await search_marketplace_skills(_IDENTITY_NAME, tmp_path))["skills"]
        assert all(row["installation_status"] == "unknown" and not row["installed"] for row in rows)
        assert webui_skill_detail_payload(tmp_path, _IDENTITY_NAME)["raw_markdown"] == content
        with pytest.raises(SkillsMarketplaceError) as error:
            await install_marketplace_skill(_IDENTITY_SOURCE, _IDENTITY_NAME, tmp_path)
        assert error.value.status == 409
    assert not identity_installer
    assert (directory / "SKILL.md").read_text(encoding="utf-8") == content


@pytest.mark.asyncio
async def test_skillhub_receipt_does_not_mark_same_name_github_skill_installed(
    tmp_path: Path, identity_catalog: None,
) -> None:
    directory = tmp_path / "skills" / _IDENTITY_NAME
    directory.mkdir(parents=True)
    (directory / "SKILL.md").write_text("---\nname: agent-browser\n---\n", encoding="utf-8")
    (directory / ".nanobot-origin.json").write_text(json.dumps({
        "provider": "skillhub", "source": "", "skill_id": _IDENTITY_NAME,
    }), encoding="utf-8")
    assert (await install_marketplace_skill("", _IDENTITY_NAME, tmp_path, provider="skillhub"))["already_installed"]
    rows = (await search_marketplace_skills(_IDENTITY_NAME, tmp_path))["skills"]
    assert [row["installation_status"] for row in rows] == ["conflict", "conflict", "installed"]


@pytest.mark.asyncio
async def test_two_installers_cannot_replace_the_winning_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, identity_catalog: None,
) -> None:
    ready = asyncio.Event()
    launches = 0

    async def launch(*command: str, cwd: str, **_kwargs: object):
        nonlocal launches
        launches += 1
        if launches == 2:
            ready.set()

        class Process:
            returncode = 0

            async def communicate(self):
                await ready.wait()
                stage = Path(cwd) / "skills" / _IDENTITY_NAME
                stage.mkdir(parents=True)
                (stage / "SKILL.md").write_text(command[4], encoding="utf-8")
                return b"ok", None

        return Process()

    monkeypatch.setattr("nanobot.webui.skills_marketplace.shutil.which", lambda _: "npx")
    monkeypatch.setattr("nanobot.webui.skills_marketplace.asyncio.create_subprocess_exec", launch)
    results = await asyncio.gather(
        install_marketplace_skill(_IDENTITY_SOURCE, _IDENTITY_NAME, tmp_path),
        install_marketplace_skill("101-skills/superpowers", _IDENTITY_NAME, tmp_path),
        return_exceptions=True,
    )
    assert sum(isinstance(result, dict) for result in results) == 1
    error = next(result for result in results if isinstance(result, SkillsMarketplaceError))
    assert error.status == 409
    rows = (await search_marketplace_skills(_IDENTITY_NAME, tmp_path))["skills"]
    winner = next(row for row in rows if row["installed"])
    assert (tmp_path / "skills" / _IDENTITY_NAME / "SKILL.md").read_text() == winner["source"]


@pytest.mark.asyncio
async def test_receipt_write_failure_leaves_no_partial_install_and_retry_works(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, identity_installer: list[Path], identity_catalog: None,
) -> None:
    with monkeypatch.context() as failure:
        def fail_write(*_args: object) -> None:
            raise OSError("disk full")

        failure.setattr("nanobot.webui.skills_marketplace.atomic_write_text", fail_write)
        with pytest.raises(OSError, match="disk full"):
            await install_marketplace_skill(_IDENTITY_SOURCE, _IDENTITY_NAME, tmp_path)
    assert list((tmp_path / "skills").iterdir()) == []
    assert all(not row["installed"] for row in (await search_marketplace_skills(_IDENTITY_NAME, tmp_path))["skills"])
    assert (await install_marketplace_skill(_IDENTITY_SOURCE, _IDENTITY_NAME, tmp_path))["installed"]
