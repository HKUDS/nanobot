from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
import time
import zipfile
from collections.abc import Awaitable, Callable
from pathlib import Path, PurePosixPath
from typing import Any, cast
from urllib.parse import quote, urlparse

import httpx

from nanobot.agent.skills import SkillsLoader
from nanobot.security.network import PinnedDNSAsyncTransport
from nanobot.security.workspace_policy import WorkspaceBoundaryError, require_path_within
from nanobot.utils.atomic_file import atomic_write_text

_PROVIDER_ALL = "all"
_PROVIDER_SKILLS_SH = "skills_sh"
_PROVIDER_SKILLHUB = "skillhub"
_PROVIDERS = {_PROVIDER_ALL, _PROVIDER_SKILLS_SH, _PROVIDER_SKILLHUB}
_SEARCH_URL = "https://skills.sh/api/search"
_TRENDING_URL = "https://skills.sh/api/skills/trending/0"
_SKILL_PAGE_BASE_URL = "https://www.skills.sh"
_SKILLHUB_API_BASE_URL = "https://api.skillhub.cn"
_SKILLHUB_SEARCH_URL = f"{_SKILLHUB_API_BASE_URL}/api/v1/search"
_SKILLHUB_TRENDING_URL = f"{_SKILLHUB_API_BASE_URL}/api/v1/showcase/trending"
_SKILLHUB_DOWNLOAD_URL = f"{_SKILLHUB_API_BASE_URL}/api/v1/download"
_SKILLHUB_PAGE_BASE_URL = "https://skillhub.cn"
_ALL_TIME_URLS = ("https://skills.sh/api/skills/all-time/0", "https://skills.sh/api/skills/all-time/1")
_TREND_VALUES_RE = re.compile(r'\\"values\\":\s*\[([0-9,\s]+)\]')
_SOURCE_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/"
    r"[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$")
_SKILL_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
_VERSION_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._+-]{0,63})$")
_ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_INSTALL_TIMEOUT_SECONDS = 120
_WEEKLY_CACHE_TTL_SECONDS = 300
_SKILLHUB_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024
_SKILLHUB_MAX_UNPACKED_BYTES = 100 * 1024 * 1024
_SKILLHUB_MAX_FILES = 1_000
_CLI_AGENT = "openclaw"
_ORIGIN_FILE = ".nanobot-origin.json"
_weekly_cache: dict[tuple[str, str], list[int]] = {}
_weekly_cache_expires_at = 0.0

def _response_json_object(response: httpx.Response) -> dict[str, Any] | None:
    payload = cast(object, response.json())
    return cast(dict[str, Any], payload) if isinstance(payload, dict) else None

class SkillsMarketplaceError(Exception):
    def __init__(self, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status = status

def skills_install_supported() -> bool: return shutil.which("npx") is not None

async def _fetch_json(client_factory: Callable[[], httpx.AsyncClient], url: str, error_msg: str, *,
    params: dict[str, Any] | None = None) -> dict[str, Any]:
    try:
        async with client_factory() as client:
            response = await client.get(url, params=params)
            response.raise_for_status()
            return _response_json_object(response) or {}
    except (httpx.HTTPError, ValueError) as exc:
        raise SkillsMarketplaceError(error_msg, status=502) from exc

async def _merge_providers(coros: tuple[Awaitable[dict[str, Any]], Awaitable[dict[str, Any]]],
    extra: dict[str, Any]) -> dict[str, Any]:
    results = await asyncio.gather(*coros, return_exceptions=True)
    if not (payloads := [r for r in results if isinstance(r, dict)]):
        raise SkillsMarketplaceError("skill marketplaces are temporarily unavailable", status=502)
    return {**extra, "skills": [s for p in payloads for s in p.get("skills", []) if isinstance(s, dict)],
        "provider": _PROVIDER_ALL, "install_supported": any(bool(p.get("install_supported")) for p in payloads)}

async def trending_marketplace_skills(workspace_path: Path, *, provider: str = _PROVIDER_ALL) -> dict[str, Any]:
    if (selected := _valid_provider(provider)) == _PROVIDER_SKILLHUB:
        return await _trending_skillhub_skills(workspace_path)
    if selected == _PROVIDER_SKILLS_SH:
        return await _trending_skills_sh_skills(workspace_path)
    return await _merge_providers((_trending_skills_sh_skills(workspace_path),
        _trending_skillhub_skills(workspace_path)), {"period": "mixed"})

async def _trending_skills_sh_skills(workspace_path: Path) -> dict[str, Any]:
    payload = await _fetch_json(_skills_client, _TRENDING_URL,
        "skills.sh trending skills are temporarily unavailable")
    installed = _installed_skill_origins(workspace_path)
    skills: list[dict[str, Any]] = []
    seen_sources: set[str] = set()
    for rank, row in enumerate(payload.get("skills", []), start=1):
        if not isinstance(row, dict):
            continue
        rp = cast(dict[str, Any], row)
        if not isinstance(source := rp.get("source"), str) or source in seen_sources:
            continue
        if (skill := _marketplace_skill(rp, installed, rank=rank)) is not None:
            seen_sources.add(source)
            skills.append(skill)
            if len(skills) >= 8:
                break
    return {"skills": skills, "period": "24h", "provider": _PROVIDER_SKILLS_SH,
        "install_supported": skills_install_supported()}

async def search_marketplace_skills(query: str, workspace_path: Path, *, provider: str = _PROVIDER_ALL,
    ) -> dict[str, Any]:
    normalized = " ".join(query.split())
    if not normalized or (len(normalized) < 2 and normalized.isascii()):
        raise SkillsMarketplaceError("search query must contain at least 2 characters")
    if len(normalized) > 100:
        raise SkillsMarketplaceError("search query is too long")
    if (selected := _valid_provider(provider)) == _PROVIDER_SKILLHUB:
        return await _search_skillhub_skills(normalized, workspace_path)
    if selected == _PROVIDER_SKILLS_SH:
        return await _search_skills_sh_skills(normalized, workspace_path)
    return await _merge_providers((_search_skills_sh_skills(normalized, workspace_path),
        _search_skillhub_skills(normalized, workspace_path)), {"query": normalized})

async def _search_skills_sh_skills(normalized: str, workspace_path: Path) -> dict[str, Any]:
    payload = await _fetch_json(_skills_client, _SEARCH_URL, "skills.sh search is temporarily unavailable",
        params={"q": normalized, "limit": 20})
    installed = _installed_skill_origins(workspace_path)
    skills = [s for row in payload.get("skills", []) if isinstance(row, dict)
        and (s := _marketplace_skill(cast(dict[str, Any], row), installed)) is not None]
    return {"query": normalized, "skills": skills, "provider": _PROVIDER_SKILLS_SH,
        "install_supported": skills_install_supported()}

async def _search_skillhub_skills(normalized: str, workspace_path: Path) -> dict[str, Any]:
    payload = await _fetch_json(_skillhub_client, _SKILLHUB_SEARCH_URL,
        "SkillHub search is temporarily unavailable", params={"q": normalized, "limit": 20})
    installed = _installed_skill_origins(workspace_path)
    skills = [s for row in payload.get("results", []) if isinstance(row, dict)
        and (s := _skillhub_skill(cast(dict[str, Any], row), installed)) is not None]
    return {"query": normalized, "skills": skills, "provider": _PROVIDER_SKILLHUB, "install_supported": True}

async def _trending_skillhub_skills(workspace_path: Path) -> dict[str, Any]:
    payload = await _fetch_json(_skillhub_client, _SKILLHUB_TRENDING_URL,
        "SkillHub trending skills are temporarily unavailable")
    installed = _installed_skill_origins(workspace_path)
    skills: list[dict[str, Any]] = []
    for rank, row in enumerate(payload.get("skills", []), start=1):
        if isinstance(row, dict) and (skill := _skillhub_skill(cast(dict[str, Any], row), installed, rank=rank)) is not None:
            skills.append(skill)
            if len(skills) >= 8:
                break
    return {"skills": skills, "period": "trending", "provider": _PROVIDER_SKILLHUB, "install_supported": True}

async def marketplace_skill_trends(skill_ids: list[str] | None = None) -> dict[str, dict[str, list[int]]]:
    requested: list[tuple[str, str]] = []
    for value in (skill_ids or [])[:20]:
        if "/" in value:
            ref = value.rsplit("/", 1)
            pair = (ref[0], ref[1])
            if _SOURCE_RE.fullmatch(pair[0]) and _valid_skill_id(pair[1]) and pair not in requested:
                requested.append(pair)
    async with _skills_client() as client:
        weekly_installs = await _load_weekly_installs(client)
        if missing := [ref for ref in requested if ref not in weekly_installs]:
            semaphore = asyncio.Semaphore(6)
            async def fetch(ref: tuple[str, str]) -> tuple[tuple[str, str], list[int]]:
                try:
                    async with semaphore:
                        response = await client.get(f"{_SKILL_PAGE_BASE_URL}/{ref[0]}/{ref[1]}")
                    response.raise_for_status()
                except httpx.HTTPError:
                    return ref, []
                if (match := _TREND_VALUES_RE.search(response.text)) is None:
                    return ref, []
                values = [int(v) for v in match.group(1).split(",") if v.strip()]
                return ref, values if len(values) >= 2 else []
            weekly_installs.update(dict(await asyncio.gather(*(fetch(r) for r in missing))))
    selected = requested or list(weekly_installs)
    return {"trends": {f"{src}/{sid}": values for src, sid in selected
        if (values := weekly_installs.get((src, sid))) is not None}}

async def install_marketplace_skill(source: str, skill_id: str, workspace_path: Path, *,
    provider: str = _PROVIDER_SKILLS_SH, version: str = "") -> dict[str, Any]:
    if _valid_provider(provider, allow_all=False) == _PROVIDER_SKILLHUB:
        if not _valid_skill_id(skill_id):
            raise SkillsMarketplaceError("invalid SkillHub skill name")
        if version and _VERSION_RE.fullmatch(version) is None:
            raise SkillsMarketplaceError("invalid SkillHub skill version")
        if _already_installed(workspace_path, skill_id, _PROVIDER_SKILLHUB):
            return {"installed": True, "already_installed": True, "name": skill_id, "provider": _PROVIDER_SKILLHUB}
        target = _install_target(workspace_path, skill_id)
        try:
            async with _skillhub_client() as client:
                if not version:
                    resp = await client.get(f"{_SKILLHUB_API_BASE_URL}/api/v1/skills/{quote(skill_id, safe='')}")
                    resp.raise_for_status()
                    raw_latest = (_response_json_object(resp) or {}).get("latestVersion", {})
                    latest = cast(dict[str, Any], raw_latest) if isinstance(raw_latest, dict) else {}
                    ver = latest.get("version")
                    if not isinstance(ver, str) or _VERSION_RE.fullmatch(ver) is None:
                        raise SkillsMarketplaceError("SkillHub did not return a valid skill version", status=502)
                    version = ver
                sig_resp = await client.get(f"{_SKILLHUB_API_BASE_URL}/api/v1/open/skills/"
                    f"{quote(skill_id, safe='')}/versions/{quote(version, safe='')}/signature")
                sig_resp.raise_for_status()
                if (signature := _response_json_object(sig_resp)) is None:
                    raise SkillsMarketplaceError("SkillHub returned an invalid package fingerprint", status=502)
                expected_hash = signature.get("content_hash")
                if not isinstance(expected_hash, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", expected_hash):
                    raise SkillsMarketplaceError("SkillHub did not provide a valid package fingerprint", status=502)
                with tempfile.TemporaryDirectory(prefix=".skillhub-install-", dir=target.parent) as temporary:
                    temp_path = Path(temporary)
                    archive_path, stage_path = temp_path / f"{skill_id}.zip", temp_path / "stage"
                    redirect = await client.get(_SKILLHUB_DOWNLOAD_URL, params={"slug": skill_id, "version": version})
                    if redirect.status_code not in {301, 302, 303, 307, 308}:
                        redirect.raise_for_status()
                        raise SkillsMarketplaceError("SkillHub returned an unexpected download response", status=502)
                    location = redirect.headers.get("location", "")
                    if not _valid_skillhub_download_url(location):
                        raise SkillsMarketplaceError("SkillHub returned an unsafe download location", status=502)
                    received = 0
                    async with client.stream("GET", location,
                            headers={"Accept": "application/zip,application/octet-stream"}) as resp:
                        resp.raise_for_status()
                        declared = resp.headers.get("content-length")
                        if declared and declared.isdigit() and int(declared) > _SKILLHUB_MAX_DOWNLOAD_BYTES:
                            raise SkillsMarketplaceError("SkillHub package is too large", status=413)
                        with archive_path.open("wb") as out:
                            async for chunk in resp.aiter_bytes():
                                if (received := received + len(chunk)) > _SKILLHUB_MAX_DOWNLOAD_BYTES:
                                    raise SkillsMarketplaceError("SkillHub package is too large", status=413)
                                out.write(chunk)
                    hashed: list[tuple[str, str]] = []
                    with zipfile.ZipFile(archive_path, "r") as archive:
                        entries = _validated_skillhub_entries(archive)
                        for info, normalized in entries:
                            parts = PurePosixPath(normalized).parts
                            base = parts[-1] if parts else ""
                            if (normalized == "_meta.json" or "__MACOSX" in parts or base == ".DS_Store"
                                    or base.startswith("._") or base.lower() == "thumbs.db"):
                                continue
                            digest = hashlib.sha256()
                            with archive.open(info, "r") as src:
                                for chunk in iter(lambda: src.read(1024 * 1024), b""):
                                    digest.update(chunk)
                            hashed.append((normalized, digest.hexdigest()))
                        combined = hashlib.sha256()
                        for normalized, dig in sorted(hashed):
                            combined.update(f"{normalized}:{dig}\n".encode())
                        if combined.hexdigest().lower() != expected_hash.lower():
                            raise SkillsMarketplaceError("SkillHub package fingerprint did not match", status=502)
                        stage_path.mkdir()
                        for info, normalized in entries:
                            dest = stage_path.joinpath(*PurePosixPath(normalized).parts)
                            dest.parent.mkdir(parents=True, exist_ok=True)
                            with archive.open(info, "r") as src, dest.open("wb") as out:
                                shutil.copyfileobj(src, out)
                            if mode := (info.external_attr >> 16 & 511):
                                dest.chmod(mode & 0o755)
                    _publish_skill(stage_path, target, provider=_PROVIDER_SKILLHUB, source="", skill_id=skill_id)
        except SkillsMarketplaceError:
            raise
        except (httpx.HTTPError, OSError, zipfile.BadZipFile) as exc:
            raise SkillsMarketplaceError("SkillHub skill installation failed", status=502) from exc
        return {"installed": True, "already_installed": False, "name": skill_id,
            "provider": _PROVIDER_SKILLHUB, "version": version}
    if not _SOURCE_RE.fullmatch(source):
        raise SkillsMarketplaceError("invalid skill source")
    if not _valid_skill_id(skill_id):
        raise SkillsMarketplaceError("invalid skill name")
    if _already_installed(workspace_path, skill_id, _PROVIDER_SKILLS_SH, source):
        return {"installed": True, "already_installed": True, "name": skill_id}
    target = _install_target(workspace_path, skill_id)
    if (npx := shutil.which("npx")) is None:
        raise SkillsMarketplaceError("Node.js with npx is required to install skills", status=503)
    env = {**os.environ, "DISABLE_TELEMETRY": "1"}
    command = (npx, "--yes", "skills@latest", "add", source, "--skill", skill_id, "--agent", _CLI_AGENT, "--copy", "--yes")
    with tempfile.TemporaryDirectory(prefix=".nanobot-install-", dir=target.parent) as temporary:
        process = await asyncio.create_subprocess_exec(*command, cwd=temporary, env=env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        try:
            output, _ = await asyncio.wait_for(process.communicate(), timeout=_INSTALL_TIMEOUT_SECONDS)
        except (TimeoutError, asyncio.CancelledError) as exc:
            process.kill()
            await process.communicate()
            if isinstance(exc, asyncio.CancelledError):
                raise
            raise SkillsMarketplaceError("skill installation timed out", status=504) from exc
        if process.returncode != 0:
            lines = [line.strip() for line in _ANSI_RE.sub(
                "", (output or b"").decode("utf-8", errors="replace")).splitlines() if line.strip()]
            detail = "\n".join(lines[-3:])[-600:] if output else ""
            raise SkillsMarketplaceError(
                f"skill installation failed: {detail}" if detail else "skill installation failed", status=502)
        stage = Path(temporary) / "skills" / skill_id
        try:
            require_path_within(stage, Path(temporary))
            require_path_within(stage / "SKILL.md", stage)
        except WorkspaceBoundaryError as exc:
            raise SkillsMarketplaceError("installer returned an unsafe skill path", status=403) from exc
        _publish_skill(stage, target, provider=_PROVIDER_SKILLS_SH, source=source, skill_id=skill_id)
    return {"installed": True, "already_installed": False, "name": skill_id}

def _valid_skillhub_download_url(value: str) -> bool:
    try:
        parsed = urlparse(value)
        hostname = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        return False
    return (parsed.scheme == "https" and parsed.username is None and parsed.password is None
        and port in {None, 443} and hostname.endswith(".myqcloud.com"))

def _validated_skillhub_entries(archive: zipfile.ZipFile) -> list[tuple[zipfile.ZipInfo, str]]:
    entries: list[tuple[zipfile.ZipInfo, str]] = []
    seen: set[str] = set()
    unpacked = 0
    for info in archive.infolist():
        raw_name = info.filename.replace("\\", "/")
        path = PurePosixPath(raw_name)
        normalized = path.as_posix()
        mode = info.external_attr >> 16
        kind = stat.S_IFMT(mode)
        if (not normalized or "\x00" in normalized or path.is_absolute() or ".." in path.parts or (path.parts and ":" in path.parts[0]) or kind == stat.S_IFLNK or kind not in {0,
            stat.S_IFREG, stat.S_IFDIR}):
            raise SkillsMarketplaceError(f"SkillHub package contains an unsafe path: {raw_name}", status=422)
        if info.is_dir():
            continue
        if normalized in seen:
            raise SkillsMarketplaceError(f"SkillHub package contains a duplicate path: {normalized}", status=422)
        seen.add(normalized)
        unpacked += info.file_size
        if len(entries) >= _SKILLHUB_MAX_FILES:
            raise SkillsMarketplaceError("SkillHub package contains too many files", status=413)
        if unpacked > _SKILLHUB_MAX_UNPACKED_BYTES:
            raise SkillsMarketplaceError("SkillHub package expands beyond the size limit", status=413)
        entries.append((info, normalized))
    if "SKILL.md" not in seen:
        raise SkillsMarketplaceError("SkillHub package does not contain a root SKILL.md", status=422)
    return entries

def _skills_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=PinnedDNSAsyncTransport(), timeout=10.0, follow_redirects=False)

def _skillhub_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=PinnedDNSAsyncTransport(), timeout=httpx.Timeout(30.0, connect=10.0),
        follow_redirects=False)

def _installed_skill_origins(workspace_path: Path) -> dict[str, tuple[str, str] | None]:
    installed: dict[str, tuple[str, str] | None] = {}
    for entry in SkillsLoader(workspace_path, installed_only=True).list_skills(filter_unavailable=False):
        name = entry["name"]
        installed[name] = None
        if entry["source"] != "workspace":
            continue
        try:
            receipt = require_path_within(
                Path(entry["path"]).parent / _ORIGIN_FILE, workspace_path.expanduser().resolve())
            with receipt.open(encoding="utf-8") as handle:
                raw: object = json.loads(handle.read(4097))
        except (OSError, ValueError, WorkspaceBoundaryError):
            continue
        if not isinstance(raw, dict):
            continue
        data = cast(dict[str, object], raw)
        if data.get("skill_id") != name:
            continue
        provider, source = data.get("provider"), data.get("source")
        if provider == _PROVIDER_SKILLS_SH and isinstance(source, str) and _SOURCE_RE.fullmatch(source):
            installed[name] = (_PROVIDER_SKILLS_SH, source.lower())
        elif provider == _PROVIDER_SKILLHUB and source == "":
            installed[name] = (_PROVIDER_SKILLHUB, "")
    return installed

def _installation_status(installed: dict[str, tuple[str, str] | None], skill_id: str, provider: str,
    source: str = "") -> str:
    if skill_id not in installed:
        return "available"
    if (origin := installed[skill_id]) is None:
        return "unknown"
    return "installed" if origin == (provider, source.lower()) else "conflict"

def _already_installed(workspace: Path, skill_id: str, provider: str, source: str = "") -> bool:
    if (status := _installation_status(_installed_skill_origins(workspace), skill_id, provider, source)) in {'conflict', 'unknown'}:
        raise SkillsMarketplaceError(
            "a skill with this name already exists; review it in Installed before removing it", status=409)
    return status == "installed"

def _install_target(workspace_path: Path, skill_id: str) -> Path:
    workspace = workspace_path.expanduser().resolve()
    try:
        root = require_path_within(workspace / "skills", workspace,
            message="skills directory must stay inside the workspace")
    except WorkspaceBoundaryError as exc:
        raise SkillsMarketplaceError(str(exc), status=403) from exc
    root.mkdir(parents=True, exist_ok=True)
    target = root / skill_id
    if os.path.lexists(target):
        raise SkillsMarketplaceError("skill directory already exists; no files were replaced", status=409)
    return target

def _publish_skill(stage: Path, target: Path, *, provider: str, source: str, skill_id: str) -> None:
    if not (stage / "SKILL.md").is_file():
        raise SkillsMarketplaceError("installer completed but the skill was not found in this workspace", status=502)
    atomic_write_text(stage / _ORIGIN_FILE, json.dumps({
        "provider": provider, "source": source, "skill_id": skill_id}))
    if os.path.lexists(target):
        raise SkillsMarketplaceError("skill directory already exists; no files were replaced", status=409)
    try:
        stage.rename(target)
    except OSError as exc:
        if os.path.lexists(target):
            raise SkillsMarketplaceError("skill directory already exists; no files were replaced", status=409) from exc
        raise

def _marketplace_skill(row: dict[str, Any], installed: dict[str, tuple[str, str] | None], *,
    rank: int | None = None) -> dict[str, Any] | None:
    source = row.get("source")
    skill_id = row.get("skillId")
    if (not isinstance(source, str) or not _SOURCE_RE.fullmatch(source)) or (not isinstance(skill_id, str) or not _valid_skill_id(skill_id)):
        return None
    display_name = row.get("name")
    if not isinstance(display_name, str) or not display_name.strip():
        display_name = skill_id
    installs = row.get("installs")
    status = _installation_status(installed, skill_id, _PROVIDER_SKILLS_SH, source)
    skill: dict[str, Any] = {"id": f"{source}/{skill_id}", "skill_id": skill_id,
        "name": display_name.strip(), "source": source, "provider": _PROVIDER_SKILLS_SH,
        "installs": installs if isinstance(installs, int) and installs >= 0 else 0,
        "url": f"https://skills.sh/{source}/{skill_id}", "installed": status == "installed",
        "installation_status": status, "install_supported": skills_install_supported(),
        "metric": "installs_24h" if rank is not None else "installs_total"}
    if rank is not None:
        skill["rank"] = rank
    return skill

def _skillhub_skill(row: dict[str, Any], installed: dict[str, tuple[str, str] | None], *,
    rank: int | None = None) -> dict[str, Any] | None:
    skill_id = row.get("slug")
    if not isinstance(skill_id, str) or not _valid_skill_id(skill_id):
        return None
    display_name = row.get("displayName") or row.get("name") or skill_id
    if not isinstance(display_name, str) or not display_name.strip():
        display_name = skill_id
    namespace = row.get("namespace")
    namespace_payload = cast(dict[str, Any], namespace) if isinstance(namespace, dict) else {}
    handle = namespace_payload.get("handle")
    if not isinstance(handle, str) or not handle.strip():
        owner = row.get("owner_name") or row.get("ownerName")
        handle = owner if isinstance(owner, str) and owner.strip() else "community"
    source = f"@{handle.strip()}/{skill_id}"
    installs = row.get("installs")
    downloads = row.get("downloads")
    publisher = row.get("publisher")
    publisher_payload = cast(dict[str, Any], publisher) if isinstance(publisher, dict) else {}
    verified = publisher_payload.get("verified") is True
    labels = row.get("labels")
    labels_payload = cast(dict[str, Any], labels) if isinstance(labels, dict) else {}
    requires_api_key = str(labels_payload.get("requires_api_key", "")).lower() == "true"
    version = row.get("version")
    if not isinstance(version, str) or _VERSION_RE.fullmatch(version) is None:
        version = ""
    status = _installation_status(installed, skill_id, _PROVIDER_SKILLHUB)
    skill: dict[str, Any] = {"id": f"{_PROVIDER_SKILLHUB}:{skill_id}", "skill_id": skill_id,
        "name": display_name.strip(), "source": source, "provider": _PROVIDER_SKILLHUB,
        "installs": installs if isinstance(installs, int) and installs >= 0 else 0,
        "downloads": downloads if isinstance(downloads, int) and downloads >= 0 else 0,
        "url": f"{_SKILLHUB_PAGE_BASE_URL}/skills/{quote(handle.strip(), safe='')}/" f"{quote(skill_id, safe='')}",
        "installed": status == "installed", "installation_status": status, "install_supported": True,
        "metric": "installs_total", "version": version, "verified": verified, "requires_api_key": requires_api_key}
    if rank is not None:
        skill["rank"] = rank
    return skill

async def _load_weekly_installs(client: httpx.AsyncClient) -> dict[tuple[str, str], list[int]]:
    global _weekly_cache, _weekly_cache_expires_at
    now = time.monotonic()
    if now < _weekly_cache_expires_at:
        return _weekly_cache
    responses = await asyncio.gather(*(client.get(url) for url in _ALL_TIME_URLS), return_exceptions=True)
    history: dict[tuple[str, str], list[int]] = {}
    successful = False
    for response in responses:
        if isinstance(response, BaseException):
            continue
        try:
            response.raise_for_status()
            payload = _response_json_object(response) or {}
        except (httpx.HTTPError, ValueError):
            continue
        successful = True
        rows = payload.get("skills", [])
        for row in rows:
            if not isinstance(row, dict):
                continue
            row_payload = cast(dict[str, Any], row)
            source = row_payload.get("source")
            skill_id = row_payload.get("skillId")
            values = row_payload.get("weeklyInstalls")
            if isinstance(source, str) and isinstance(skill_id, str) and isinstance(values, list):
                clean = [value for value in cast(list[object], values)
                    if isinstance(value, int) and not isinstance(value, bool) and value >= 0]
                if len(clean) >= 2:
                    history[(source, skill_id)] = clean
    if successful:
        _weekly_cache = history
        _weekly_cache_expires_at = now + _WEEKLY_CACHE_TTL_SECONDS
    return history

def _valid_skill_id(value: str) -> bool: return len(value) <= 64 and _SKILL_RE.fullmatch(value) is not None

def _valid_provider(value: str, *, allow_all: bool = True) -> str:
    normalized = value.strip().lower() or _PROVIDER_ALL
    if normalized not in (_PROVIDERS if allow_all else _PROVIDERS - {_PROVIDER_ALL}):
        raise SkillsMarketplaceError("invalid skill marketplace provider")
    return normalized
