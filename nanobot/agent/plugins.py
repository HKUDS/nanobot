from __future__ import annotations

import base64
import hmac
import json
import os
import re
import secrets
from collections.abc import Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, field, replace
from hashlib import sha256
from pathlib import Path
from typing import Any, cast

from loguru import logger
from pydantic import ValidationError

from nanobot.agent.skill_metadata import parse_skill_metadata, valid_skill_metadata
from nanobot.config.loader import get_config_path
from nanobot.config.schema import (
    Config,
    MCPServerConfig,
    PluginRuntimeAuthorizationConfig,
    PluginWebUIAuthorizationConfig,
)

AGENT_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
AGENT_PLUGIN_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
RUNTIME_EXTENSION_PROTOCOL_VERSION = 1
WEBUI_EXTENSION_PROTOCOL_VERSION = 1
RUNTIME_EXTENSION_ACTION_CAPABILITIES: frozenset[str] = frozenset({
    "context.provide",
    "event.notify",
    "tool.call",
    "webui.request",
    "job.propose",
})
RUNTIME_EXTENSION_DATA_CAPABILITIES: frozenset[str] = frozenset({
    "workspace.path",
    "sender.id",
    "actor.direct",
})
RUNTIME_EXTENSION_CAPABILITIES: frozenset[str] = (
    RUNTIME_EXTENSION_ACTION_CAPABILITIES | RUNTIME_EXTENSION_DATA_CAPABILITIES
)

_PLUGIN_NAME = re.compile(r"^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
_WEBUI_VIEW_ID = re.compile(r"^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$")
_SHA256_HEX = re.compile(r"^[0-9a-f]{64}$")
_MCP_SERVER_FIELDS = {"type", "command", "args", "env", "cwd"}
_WEBUI_MANIFEST_FIELDS = {"protocolVersion", "protocol_version", "contributes"}
_WEBUI_CONTRIBUTES_FIELDS = {"views"}
_WEBUI_VIEW_FIELDS = {"id", "title", "path"}
_MAX_WEBUI_VIEWS = 8
_MAX_WEBUI_VIEW_TITLE_CHARS = 80
_MAX_WEBUI_VIEW_HTML_BYTES = 512 * 1024
_RUNTIME_MANIFEST_FIELDS = {
    "protocolVersion",
    "protocol_version",
    "command",
    "args",
    "env",
    "cwd",
    "capabilities",
}
_RESERVED_RUNTIME_ENV_KEYS = {
    "HOME",
    "PATH",
    "PLUGIN_DATA",
    "PLUGIN_ROOT",
    "PYTHONDONTWRITEBYTECODE",
    "PYTHONNOUSERSITE",
    "PYTHONUNBUFFERED",
    "USERPROFILE",
}
_SAFE_HOST_ENV_KEYS = (
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "SystemRoot",
    "SYSTEMDRIVE",
    "SystemDrive",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "WINDIR",
    "windir",
)
_MAX_LOGO_BYTES = 256 * 1024


@dataclass(frozen=True, slots=True)
class AgentPluginSkill:
    """A skill document captured from the approved package fingerprint."""

    name: str
    path: Path
    content: str
    metadata: dict[str, object]


@dataclass(frozen=True, slots=True)
class _PackageSnapshot:
    root: Path
    fingerprint: str
    skill_dirs: tuple[Path, ...]


@dataclass(frozen=True, slots=True)
class _SkillCacheEntry:
    skills: tuple[tuple[str, Path], ...]
    packages: tuple[_PackageSnapshot, ...]


_SKILL_CACHE: dict[tuple[Path, Path], _SkillCacheEntry] = {}


@dataclass(frozen=True, slots=True)
class AgentPluginSkillSummary:
    """Metadata for a valid skill discovered inside an Agent Plugin."""

    name: str
    description: str


@dataclass(frozen=True, slots=True)
class AgentPluginWebUIView:
    """One single-file HTML view contributed under ``extensions["dev.nanobot"].webui``."""

    id: str
    title: str
    path: str


@dataclass(frozen=True, slots=True)
class AgentPluginWebUIManifest:
    """WebUI contribution declaration inside ``extensions["dev.nanobot"].webui``."""

    protocol_version: int
    views: tuple[AgentPluginWebUIView, ...]


class PluginWebUIViewError(Exception):
    """Safe, path-free error raised when validating or loading a plugin WebUI view."""

    def __init__(self, code: str, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


@dataclass(frozen=True, slots=True)
class VerifiedPluginWebUIDocument:
    """Fingerprint-verified single-file HTML document for an authorized plugin view."""

    plugin_name: str
    display_name: str
    view_id: str
    view_title: str
    fingerprint: str
    grant_id: str
    html: str
    declares_runtime_webui: bool


@dataclass(frozen=True, slots=True)
class AgentPluginRuntimeManifest:
    """Runtime extension declaration inside ``extensions["dev.nanobot"].runtime``."""

    protocol_version: int
    command: str
    args: tuple[str, ...] = ()
    env: tuple[tuple[str, str], ...] = ()
    cwd: str | None = None
    capabilities: frozenset[str] = frozenset()


@dataclass(frozen=True, slots=True)
class ResolvedAgentPluginRuntime:
    """Host-authorized, fingerprint-verified runtime extension launch spec.

    Running in a separate child process isolates process crashes and memory;
    it is NOT an OS-level security sandbox.
    """

    name: str
    version: str
    root: Path
    data_dir: Path
    fingerprint: str
    protocol_version: int
    command: str
    args: tuple[str, ...]
    env: dict[str, str]
    cwd: Path
    capabilities: frozenset[str]
    startup_timeout_ms: int
    context_timeout_ms: int
    notify_timeout_ms: int
    shutdown_timeout_ms: int
    max_context_chars: int
    queue_size: int
    tool_timeout_ms: int = 3_000
    max_tool_result_chars: int = 8_000
    webui_timeout_ms: int = 5_000
    max_webui_result_bytes: int = 65_536
    correlation_key: bytes = field(default=b"", repr=False)


@dataclass(frozen=True)
class AgentPlugin:
    """A validated, locally installed Agent Plugins v1 package."""

    name: str
    root: Path
    description: str
    repository: str
    display_name: str
    category: str
    accent_color: str | None
    logo: str | None
    permissions: tuple[str, ...]
    version: str = ""
    skills: tuple[AgentPluginSkillSummary, ...] = ()
    mcp_servers: tuple[str, ...] = ()
    runtime: AgentPluginRuntimeManifest | None = None
    webui: AgentPluginWebUIManifest | None = None
    fingerprint: str | None = None
    enabled: bool = False


def _installed_plugins(workspace: Path) -> list[AgentPlugin]:
    workspace = workspace.expanduser().resolve()
    root = _contained(workspace / "plugins", workspace, directory=True)
    if root is None:
        return []
    plugins: dict[str, AgentPlugin | None] = {}
    for candidate in _children(root, "Agent Plugins directory"):
        plugin_root = _contained(candidate, root, directory=True)
        if plugin_root is None:
            continue
        plugin = _load_manifest(plugin_root)
        if plugin is not None:
            if plugin.name in plugins:
                logger.warning("Ignoring duplicate Agent Plugin identity '{}'", plugin.name)
                plugins[plugin.name] = None
            else:
                plugins[plugin.name] = plugin
    return [plugin for plugin in plugins.values() if plugin is not None]


def enabled_agent_plugin_skills(workspace: Path) -> list[tuple[str, Path]]:
    """Verify and return skills from plugins the user has explicitly enabled."""
    return [(skill.name, skill.path) for skill in enabled_agent_plugin_skill_documents(workspace)]


def enabled_agent_plugin_skill_documents(workspace: Path) -> list[AgentPluginSkill]:
    """Return documents using the same bytes that passed package activation."""
    skills: list[AgentPluginSkill] = []
    packages: list[_PackageSnapshot] = []
    for plugin in _installed_plugins(workspace):
        skill_files = _plugin_skill_files(plugin.name, plugin.root)
        documents: dict[Path, bytes | None] = {path: None for _name, path in skill_files}
        fingerprint = _enabled_package_fingerprint(workspace, plugin, documents=documents)
        if fingerprint is None:
            continue
        plugin_skills: list[AgentPluginSkill] = []
        for name, path in skill_files:
            raw = documents[path]
            try:
                content = raw.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n") if raw is not None else ""
            except UnicodeError:
                content = ""
            metadata = parse_skill_metadata(content)
            if metadata is None or not valid_skill_metadata(metadata, name):
                logger.warning("Ignoring Agent Plugin '{}' skill '{}': invalid metadata", plugin.name, name)
                continue
            plugin_skills.append(AgentPluginSkill(name, path, content, metadata))
        skills.extend(plugin_skills)
        if plugin_skills:
            packages.append(
                _PackageSnapshot(
                    root=plugin.root,
                    fingerprint=fingerprint,
                    skill_dirs=tuple(skill.path.parent for skill in plugin_skills),
                )
            )

    key = _skill_cache_key(workspace)
    _SKILL_CACHE[key] = _SkillCacheEntry(
        tuple((skill.name, skill.path) for skill in skills), tuple(packages)
    )
    return skills


def enabled_agent_plugin_skill_dirs(
    workspace: Path,
    *,
    requested_path: str | Path | None = None,
) -> tuple[Path, ...]:
    """Return skill roots authorized for one read, revalidating their package."""
    key = _skill_cache_key(workspace)
    cached = _SKILL_CACHE.get(key)
    if cached is None:
        enabled_agent_plugin_skills(workspace)
        cached = _SKILL_CACHE.get(key)
    if cached is None:
        return ()

    target = (
        Path(requested_path).expanduser().resolve(strict=False)
        if requested_path is not None
        else None
    )
    packages = tuple(
        package
        for package in cached.packages
        if target is None
        or any(target == root or target.is_relative_to(root) for root in package.skill_dirs)
    )
    if any(_package_fingerprint(package.root) != package.fingerprint for package in packages):
        # Re-run the full activation check so a changed package loses its
        # marker and cannot become readable again through this cache.
        _invalidate_skill_cache(workspace)
        enabled_agent_plugin_skills(workspace)
        return ()

    if target is None:
        return tuple(root for package in packages for root in package.skill_dirs)
    return tuple(
        root
        for package in packages
        for root in package.skill_dirs
        if target == root or target.is_relative_to(root)
    )


def _skill_cache_key(workspace: Path) -> tuple[Path, Path]:
    return (
        workspace.expanduser().resolve(),
        get_config_path().expanduser().resolve(),
    )


def _invalidate_skill_cache(workspace: Path) -> None:
    _SKILL_CACHE.pop(_skill_cache_key(workspace), None)


def _package_fingerprint(
    root: Path, *, documents: dict[Path, bytes | None] | None = None,
) -> str | None:
    digest = sha256()
    try:
        for candidate in sorted(root.rglob("*")):
            relative = candidate.relative_to(root).as_posix()
            digest.update(relative.encode())
            if candidate.is_symlink():
                digest.update(b"\0link\0")
                digest.update(candidate.readlink().as_posix().encode())
            elif candidate.is_file():
                content = candidate.read_bytes()
                digest.update(b"\0file\0")
                digest.update(content)
                if documents is not None and candidate in documents:
                    documents[candidate] = content
            elif candidate.is_dir():
                digest.update(b"\0dir\0")
            else:
                return None
            digest.update(b"\0")
    except OSError:
        return None
    return digest.hexdigest()


def agent_plugin_package_fingerprint(plugin_root: Path) -> str | None:
    """Compute the canonical content SHA-256 fingerprint for an installed plugin."""
    try:
        resolved = plugin_root.expanduser().resolve(strict=True)
    except OSError:
        return None
    return _package_fingerprint(resolved) if resolved.is_dir() else None


def _load_manifest(plugin_root: Path) -> AgentPlugin | None:
    payload = _read_object(plugin_root / "plugin.json", plugin_root)
    return _parse_manifest_payload(payload, plugin_root) if payload is not None else None


def _load_manifest_bytes(raw: bytes, plugin_root: Path) -> AgentPlugin | None:
    try:
        decoded = cast(object, json.loads(raw.decode("utf-8")))
    except (UnicodeError, json.JSONDecodeError) as exc:
        logger.warning("Ignoring invalid Agent Plugin manifest in '{}': {}", plugin_root, exc)
        return None
    if not isinstance(decoded, dict):
        return None
    return _parse_manifest_payload(cast(dict[str, object], decoded), plugin_root)


def _parse_manifest_payload(payload: dict[str, object], plugin_root: Path) -> AgentPlugin | None:
    if payload.get("$schema") != AGENT_PLUGIN_SCHEMA:
        return None
    name = payload.get("name")
    if (
        not isinstance(name, str)
        or len(name) > 64
        or _PLUGIN_NAME.fullmatch(name) is None
    ):
        logger.warning("Ignoring Agent Plugin manifest in '{}': invalid name", plugin_root)
        return None
    extension = payload.get("extensions")
    extension_payload = cast(dict[str, object], extension) if isinstance(extension, dict) else {}
    nanobot_value = extension_payload.get("dev.nanobot")
    nanobot = cast(dict[str, object], nanobot_value) if isinstance(nanobot_value, dict) else {}
    return AgentPlugin(
        name=name,
        root=plugin_root,
        description=_string(payload.get("description")),
        repository=_string(payload.get("repository")),
        display_name=_string(nanobot.get("displayName")) or name,
        category=_string(nanobot.get("category")) or "Plugin",
        accent_color=_accent_color(nanobot.get("accentColor")),
        logo=_plugin_logo(nanobot.get("logo"), plugin_root),
        permissions=_string_tuple(nanobot.get("permissions")),
        version=_string(payload.get("version")),
        runtime=_parse_runtime_manifest(nanobot.get("runtime"), plugin_root),
        webui=_parse_webui_manifest(nanobot.get("webui"), plugin_root),
    )


def _parse_webui_manifest(raw: object, plugin_root: Path) -> AgentPluginWebUIManifest | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        logger.warning("Ignoring invalid webui component in '{}': expected object", plugin_root)
        return None
    payload = cast(dict[str, object], raw)
    if payload.keys() - _WEBUI_MANIFEST_FIELDS:
        logger.warning("Ignoring invalid webui component in '{}': unknown fields", plugin_root)
        return None
    if (
        "protocolVersion" in payload
        and "protocol_version" in payload
        and payload["protocolVersion"] != payload["protocol_version"]
    ):
        logger.warning("Ignoring invalid webui component in '{}': conflicting protocolVersion", plugin_root)
        return None
    raw_version = payload.get(
        "protocolVersion",
        payload.get("protocol_version", WEBUI_EXTENSION_PROTOCOL_VERSION),
    )
    if type(raw_version) is not int or raw_version != WEBUI_EXTENSION_PROTOCOL_VERSION:
        logger.warning(
            "Ignoring webui component in '{}': unsupported protocolVersion {!r}",
            plugin_root,
            raw_version,
        )
        return None
    raw_contributes = payload.get("contributes")
    if not isinstance(raw_contributes, dict):
        logger.warning("Ignoring invalid webui.contributes in '{}'", plugin_root)
        return None
    contributes = cast(dict[str, object], raw_contributes)
    if contributes.keys() - _WEBUI_CONTRIBUTES_FIELDS:
        logger.warning("Ignoring invalid webui.contributes fields in '{}'", plugin_root)
        return None
    raw_views = contributes.get("views")
    if not isinstance(raw_views, list):
        logger.warning("Ignoring invalid webui.contributes.views in '{}'", plugin_root)
        return None
    raw_view_list = cast(list[object], raw_views)
    if not (1 <= len(raw_view_list) <= _MAX_WEBUI_VIEWS):
        logger.warning("Ignoring invalid webui.contributes.views in '{}'", plugin_root)
        return None

    views: list[AgentPluginWebUIView] = []
    seen_ids: set[str] = set()
    for item in raw_view_list:
        if not isinstance(item, dict):
            logger.warning("Ignoring invalid webui view entry in '{}'", plugin_root)
            return None
        entry = cast(dict[str, object], item)
        if entry.keys() - _WEBUI_VIEW_FIELDS:
            logger.warning("Ignoring webui view with unknown fields in '{}'", plugin_root)
            return None
        view_id = entry.get("id")
        raw_title = entry.get("title")
        view_path = entry.get("path")
        if (
            not isinstance(view_id, str)
            or _WEBUI_VIEW_ID.fullmatch(view_id) is None
            or view_id in seen_ids
        ):
            logger.warning("Ignoring webui view with invalid or duplicate id in '{}'", plugin_root)
            return None
        if not isinstance(raw_title, str):
            logger.warning("Ignoring webui view '{}' without title in '{}'", view_id, plugin_root)
            return None
        title = raw_title.strip()
        if (
            not title
            or len(title) > _MAX_WEBUI_VIEW_TITLE_CHARS
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in title)
        ):
            logger.warning("Ignoring webui view '{}' with invalid title in '{}'", view_id, plugin_root)
            return None
        if (
            not isinstance(view_path, str)
            or not view_path.startswith("./")
            or "\\" in view_path
            or "\x00" in view_path
            or not view_path.lower().endswith(".html")
        ):
            logger.warning("Ignoring webui view '{}' with invalid HTML path in '{}'", view_id, plugin_root)
            return None
        contained_html = _contained(plugin_root / view_path[2:], plugin_root)
        if contained_html is None:
            logger.warning("Ignoring webui view '{}' with missing or escaping HTML file in '{}'", view_id, plugin_root)
            return None
        try:
            if contained_html.stat().st_size > _MAX_WEBUI_VIEW_HTML_BYTES:
                logger.warning("Ignoring oversize webui view '{}' in '{}'", view_id, plugin_root)
                return None
        except OSError:
            return None
        seen_ids.add(view_id)
        views.append(AgentPluginWebUIView(id=view_id, title=title, path=view_path))

    return AgentPluginWebUIManifest(protocol_version=raw_version, views=tuple(views))


def _valid_manifest_cwd(value: object, root: Path) -> bool:
    if value is None:
        return True
    if not isinstance(value, str) or not value:
        return False
    if value.startswith("./"):
        return _contained(root / value[2:], root, directory=True) is not None
    if value == "${PLUGIN_ROOT}" or value.startswith("${PLUGIN_ROOT}/"):
        relative = value[len("${PLUGIN_ROOT}"):].lstrip("/")
        candidate = (root / relative).resolve()
        return candidate.is_relative_to(root) and candidate.is_dir()
    if value == "${PLUGIN_DATA}" or value.startswith("${PLUGIN_DATA}/"):
        relative = value[len("${PLUGIN_DATA}"):].lstrip("/")
        if "\\" in relative or ":" in relative:
            return False
        return ".." not in Path(relative).parts
    return False


def _parse_runtime_manifest(raw: object, plugin_root: Path) -> AgentPluginRuntimeManifest | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        logger.warning("Ignoring invalid runtime component in '{}': expected object", plugin_root)
        return None
    payload = cast(dict[str, object], raw)
    if payload.keys() - _RUNTIME_MANIFEST_FIELDS:
        logger.warning("Ignoring invalid runtime component in '{}': unknown fields", plugin_root)
        return None
    if (
        "protocolVersion" in payload
        and "protocol_version" in payload
        and payload["protocolVersion"] != payload["protocol_version"]
    ):
        logger.warning("Ignoring invalid runtime component in '{}': conflicting protocolVersion", plugin_root)
        return None
    raw_version = payload.get(
        "protocolVersion",
        payload.get("protocol_version", RUNTIME_EXTENSION_PROTOCOL_VERSION),
    )
    if type(raw_version) is not int or raw_version != RUNTIME_EXTENSION_PROTOCOL_VERSION:
        logger.warning(
            "Ignoring runtime component in '{}': unsupported protocolVersion {!r}",
            plugin_root,
            raw_version,
        )
        return None
    raw_command = payload.get("command")
    if not isinstance(raw_command, str) or _stdio_command(raw_command, plugin_root) is None:
        logger.warning("Ignoring invalid runtime command in '{}'", plugin_root)
        return None
    raw_args = payload.get("args", [])
    if not isinstance(raw_args, list) or not all(isinstance(item, str) for item in cast(list[object], raw_args)):
        logger.warning("Ignoring invalid runtime args in '{}'", plugin_root)
        return None
    raw_env = payload.get("env", {})
    if not isinstance(raw_env, dict):
        logger.warning("Ignoring invalid runtime env in '{}'", plugin_root)
        return None
    env_items: list[tuple[str, str]] = []
    for key, val in cast(dict[object, object], raw_env).items():
        if (
            not isinstance(key, str)
            or not key
            or "=" in key
            or "\x00" in key
            or key in _RESERVED_RUNTIME_ENV_KEYS
            or not isinstance(val, str)
            or "\x00" in val
        ):
            logger.warning("Ignoring invalid runtime env key in '{}'", plugin_root)
            return None
        env_items.append((key, val))
    raw_cwd = payload.get("cwd")
    if not _valid_manifest_cwd(raw_cwd, plugin_root):
        logger.warning("Ignoring invalid runtime cwd in '{}'", plugin_root)
        return None
    raw_caps = payload.get("capabilities")
    if not isinstance(raw_caps, list) or not raw_caps:
        logger.warning("Ignoring runtime component in '{}': missing capabilities", plugin_root)
        return None
    caps: set[str] = set()
    for item in cast(list[object], raw_caps):
        if not isinstance(item, str) or item not in RUNTIME_EXTENSION_CAPABILITIES:
            logger.warning("Ignoring runtime component in '{}': unknown capability {!r}", plugin_root, item)
            return None
        caps.add(item)
    if not (caps & RUNTIME_EXTENSION_ACTION_CAPABILITIES):
        logger.warning("Ignoring runtime component in '{}': no action capability declared", plugin_root)
        return None
    return AgentPluginRuntimeManifest(
        protocol_version=raw_version,
        command=raw_command,
        args=tuple(cast(list[str], raw_args)),
        env=tuple(sorted(env_items)),
        cwd=cast(str | None, raw_cwd),
        capabilities=frozenset(caps),
    )


def _build_runtime_env(
    manifest_env: tuple[tuple[str, str], ...],
    *,
    root: Path,
    data: Path,
    host_env: Mapping[str, str],
) -> dict[str, str]:
    env: dict[str, str] = {
        key: value
        for key in _SAFE_HOST_ENV_KEYS
        if isinstance(value := host_env.get(key), str) and "\x00" not in value
    }
    for key, value in manifest_env:
        env[key] = _expand(value, root, data)
    env.update({
        "HOME": str(data),
        "USERPROFILE": str(data),
        "PLUGIN_DATA": str(data),
        "PLUGIN_ROOT": str(root),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONNOUSERSITE": "1",
        "PYTHONUNBUFFERED": "1",
    })
    return env


def _runtime_correlation_master_key(workspace: Path) -> bytes:
    workspace_id = sha256(str(workspace.expanduser().resolve()).encode()).hexdigest()[:12]
    current = get_config_path().expanduser().resolve().parent
    for segment in ("runtime-extensions", workspace_id):
        path = current / segment
        path.mkdir(parents=True, exist_ok=True)
        try:
            resolved = path.resolve(strict=True)
        except OSError as exc:
            raise RuntimeError("Runtime extension secret directory is unavailable") from exc
        if not resolved.is_relative_to(current):
            raise RuntimeError("Runtime extension secret directory escapes its parent")
        with suppress(OSError):
            resolved.chmod(0o700)
        current = resolved
    key_file = current / "correlation.key"
    if key_file.is_symlink():
        raise RuntimeError("Runtime extension correlation key must not be a symlink")
    try:
        existing = key_file.read_bytes()
        if len(existing) == 32:
            return existing
    except FileNotFoundError:
        pass
    fresh = secrets.token_bytes(32)
    try:
        fd = os.open(str(key_file), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        existing = key_file.read_bytes()
        if len(existing) == 32:
            return existing
        fd = os.open(str(key_file), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(fresh)
    with suppress(OSError):
        key_file.chmod(0o600)
    return fresh


def _derive_plugin_correlation_key(master_key: bytes, plugin_name: str) -> bytes:
    return hmac.new(
        master_key,
        f"nanobot-runtime-ext-v1\0{plugin_name}".encode("utf-8"),
        sha256,
    ).digest()


def authorized_agent_plugin_runtimes(
    workspace: Path,
    authorizations: Mapping[str, PluginRuntimeAuthorizationConfig] | None,
    *,
    host_env: Mapping[str, str] | None = None,
) -> list[ResolvedAgentPluginRuntime]:
    """Resolve explicitly host-authorized, fingerprint-verified runtime extensions.

    Runtime extensions default to disabled and never inherit legacy Skills/MCP
    ``plugin-data/.../enabled`` activation markers.
    """
    if not authorizations or not any(item.enabled for item in authorizations.values()):
        return []

    installed = _installed_plugins(workspace)
    installed_names = {plugin.name for plugin in installed}
    for configured_name, auth in sorted(authorizations.items()):
        if auth.enabled and configured_name not in installed_names:
            logger.warning(
                "Authorized runtime extension '{}' is not installed in workspace plugins",
                configured_name,
            )

    source_env = host_env if host_env is not None else os.environ
    master_key: bytes | None = None
    resolved: list[ResolvedAgentPluginRuntime] = []
    for plugin in installed:
        auth = authorizations.get(plugin.name)
        if auth is None or not auth.enabled:
            continue
        expected_fp = auth.fingerprint.strip().lower()
        if _SHA256_HEX.fullmatch(expected_fp) is None:
            logger.warning(
                "Refusing to start runtime extension '{}': invalid or missing approved fingerprint",
                plugin.name,
            )
            continue
        manifest_file = plugin.root / "plugin.json"
        documents: dict[Path, bytes | None] = {manifest_file: None}
        actual_fp = _package_fingerprint(plugin.root, documents=documents)
        manifest_bytes = documents[manifest_file]
        if actual_fp is None or manifest_bytes is None or actual_fp != expected_fp:
            logger.warning(
                "Refusing to start runtime extension '{}': package fingerprint mismatch",
                plugin.name,
            )
            continue
        verified = _load_manifest_bytes(manifest_bytes, plugin.root)
        if verified is None or verified.name != plugin.name or verified.runtime is None:
            logger.warning(
                "Refusing to start runtime extension '{}': package declares no valid runtime component",
                plugin.name,
            )
            continue
        granted_caps = frozenset(auth.capabilities)
        effective_caps = granted_caps & verified.runtime.capabilities
        if not granted_caps or not (effective_caps & RUNTIME_EXTENSION_ACTION_CAPABILITIES):
            logger.warning(
                "Refusing to start runtime extension '{}': no authorized action capabilities",
                plugin.name,
            )
            continue
        if extra_caps := granted_caps - verified.runtime.capabilities:
            logger.warning(
                "Runtime extension '{}' ignores undeclared capabilities: {}",
                plugin.name,
                ", ".join(sorted(extra_caps)),
            )
        data_dir = _plugin_data_dir(workspace, plugin.name, create=True)
        command = _stdio_command(verified.runtime.command, plugin.root)
        cwd = _stdio_cwd(verified.runtime.cwd, plugin.root, data_dir)
        if command is None or cwd is None:
            logger.warning(
                "Refusing to start runtime extension '{}': invalid command or working directory",
                plugin.name,
            )
            continue
        if master_key is None:
            master_key = _runtime_correlation_master_key(workspace)
        resolved.append(
            ResolvedAgentPluginRuntime(
                name=plugin.name,
                version=verified.version,
                root=plugin.root,
                data_dir=data_dir,
                fingerprint=actual_fp,
                protocol_version=verified.runtime.protocol_version,
                command=command,
                args=tuple(_expand(arg, plugin.root, data_dir) for arg in verified.runtime.args),
                env=_build_runtime_env(
                    verified.runtime.env,
                    root=plugin.root,
                    data=data_dir,
                    host_env=source_env,
                ),
                cwd=cwd,
                capabilities=effective_caps,
                startup_timeout_ms=auth.startup_timeout_ms,
                context_timeout_ms=auth.context_timeout_ms,
                notify_timeout_ms=auth.notify_timeout_ms,
                shutdown_timeout_ms=auth.shutdown_timeout_ms,
                max_context_chars=auth.max_context_chars,
                queue_size=auth.queue_size,
                tool_timeout_ms=auth.tool_timeout_ms,
                max_tool_result_chars=auth.max_tool_result_chars,
                webui_timeout_ms=auth.webui_timeout_ms,
                max_webui_result_bytes=auth.max_webui_result_bytes,
                correlation_key=_derive_plugin_correlation_key(master_key, plugin.name),
            )
        )
    return resolved


def plugin_mcp_server_name(plugin_name: str, server_name: str, server_count: int) -> str:
    # "--" cannot occur in a valid plugin identity.
    return plugin_name if server_count == 1 else f"{plugin_name}--{server_name}"


def agent_plugin_mcp_servers(
    workspace: Path,
    configured: dict[str, MCPServerConfig] | None = None,
) -> dict[str, MCPServerConfig]:
    """Merge explicitly enabled plugin MCP servers with user configuration.

    User configuration wins on the unlikely event of a namespaced collision.
    """
    servers: dict[str, MCPServerConfig] = {}
    for plugin in _installed_plugins(workspace):
        if not _enabled(workspace, plugin):
            continue
        plugin_servers = _plugin_mcp_servers(workspace, plugin)
        for name, server in plugin_servers.items():
            host_name = plugin_mcp_server_name(plugin.name, name, len(plugin_servers))
            servers[host_name] = server
    configured = configured or {}
    if collisions := servers.keys() & configured.keys():
        logger.warning("Configured MCP servers override Agent Plugins: {}", ", ".join(sorted(collisions)))
    return servers | configured


def discover_agent_plugins(workspace: Path) -> list[AgentPlugin]:
    """Return component and lifecycle state for discovered plugins."""
    return [
        replace(
            plugin,
            skills=_plugin_skill_summaries(plugin),
            mcp_servers=tuple(sorted(_plugin_mcp_servers(workspace, plugin))),
            fingerprint=_package_fingerprint(plugin.root) if plugin.webui is not None else None,
            enabled=_enabled(workspace, plugin),
        )
        for plugin in _installed_plugins(workspace)
    ]


def plugin_webui_view_state(
    plugin: AgentPlugin,
    authorizations: Mapping[str, PluginWebUIAuthorizationConfig] | None,
) -> dict[str, Any]:
    """Project safe, path-free WebUI view metadata and separate grant status for one plugin."""
    if plugin.webui is None or not plugin.webui.views:
        return {
            "fingerprint": "",
            "views": [],
            "authorized": False,
            "fingerprint_changed": False,
        }
    current_fp = plugin.fingerprint if plugin.fingerprint is not None else (_package_fingerprint(plugin.root) or "")
    auth = (authorizations or {}).get(plugin.name)
    approved_fp = auth.fingerprint.strip().lower() if auth is not None else ""
    fp_matches = bool(
        auth is not None
        and auth.enabled
        and current_fp
        and _SHA256_HEX.fullmatch(approved_fp) is not None
        and approved_fp == current_fp
    )
    fingerprint_changed = bool(
        auth is not None
        and auth.enabled
        and current_fp
        and approved_fp != current_fp
    )
    granted_ids: set[str] = set(auth.views) if fp_matches and auth is not None else set()
    declares_runtime_webui = bool(plugin.runtime and "webui.request" in plugin.runtime.capabilities)
    views = [
        {
            "id": view.id,
            "title": view.title,
            "authorized": view.id in granted_ids,
            "runtime_declared": declares_runtime_webui,
        }
        for view in plugin.webui.views
    ]
    return {
        "fingerprint": current_fp,
        "views": views,
        "authorized": any(bool(item["authorized"]) for item in views),
        "fingerprint_changed": fingerprint_changed,
    }


def load_authorized_agent_plugin_webui_document(
    workspace: Path,
    authorizations: Mapping[str, PluginWebUIAuthorizationConfig] | None,
    *,
    plugin_name: str,
    view_id: str,
) -> VerifiedPluginWebUIDocument:
    """Verify explicit WebUI grant and return the exact HTML bytes that passed SHA-256 verification."""
    if _PLUGIN_NAME.fullmatch(plugin_name) is None or _WEBUI_VIEW_ID.fullmatch(view_id) is None:
        raise PluginWebUIViewError("invalid_identifier", "Invalid plugin or view identifier.", status=400)

    plugin = next((item for item in _installed_plugins(workspace) if item.name == plugin_name), None)
    if plugin is None or plugin.webui is None:
        raise PluginWebUIViewError("view_not_found", "Plugin page not found.", status=404)

    declared_view = next((item for item in plugin.webui.views if item.id == view_id), None)
    if declared_view is None:
        raise PluginWebUIViewError("view_not_found", "Plugin page not found.", status=404)

    auth = (authorizations or {}).get(plugin_name)
    if auth is None or not auth.enabled or view_id not in auth.views:
        raise PluginWebUIViewError("view_not_authorized", "Plugin page access is not granted.", status=403)

    expected_fp = auth.fingerprint.strip().lower()
    if _SHA256_HEX.fullmatch(expected_fp) is None:
        raise PluginWebUIViewError("view_not_authorized", "Plugin page lacks a valid reviewed fingerprint.", status=403)

    manifest_file = _contained(plugin.root / "plugin.json", plugin.root)
    view_file = _contained(plugin.root / declared_view.path[2:], plugin.root)
    if manifest_file is None or view_file is None:
        raise PluginWebUIViewError("view_not_found", "Plugin page file is unavailable.", status=404)

    documents: dict[Path, bytes | None] = {
        manifest_file: None,
        view_file: None,
    }
    actual_fp = _package_fingerprint(plugin.root, documents=documents)
    manifest_bytes = documents[manifest_file]
    html_bytes = documents[view_file]
    if actual_fp is None or manifest_bytes is None or html_bytes is None or actual_fp != expected_fp:
        raise PluginWebUIViewError(
            "package_modified",
            "Plugin files changed since authorization. Review and allow pages again.",
            status=403,
        )

    verified = _load_manifest_bytes(manifest_bytes, plugin.root)
    if verified is None or verified.name != plugin_name or verified.webui is None:
        raise PluginWebUIViewError("invalid_manifest", "Plugin manifest is invalid.", status=403)
    verified_view = next(
        (item for item in verified.webui.views if item.id == view_id and item.path == declared_view.path),
        None,
    )
    if verified_view is None:
        raise PluginWebUIViewError("view_not_found", "Plugin page declaration changed.", status=403)
    if len(html_bytes) > _MAX_WEBUI_VIEW_HTML_BYTES or b"\x00" in html_bytes:
        raise PluginWebUIViewError("invalid_document", "Plugin page exceeds size or encoding limits.", status=400)
    try:
        html_text = html_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise PluginWebUIViewError("invalid_document", "Plugin page must be valid UTF-8 HTML.", status=400) from exc

    return VerifiedPluginWebUIDocument(
        plugin_name=verified.name,
        display_name=verified.display_name,
        view_id=verified_view.id,
        view_title=verified_view.title,
        fingerprint=actual_fp,
        grant_id=auth.grant_id.strip(),
        html=html_text,
        declares_runtime_webui=bool(
            verified.runtime is not None and "webui.request" in verified.runtime.capabilities
        ),
    )


def update_agent_plugin_webui_authorization(
    workspace: Path,
    config: Config,
    *,
    plugin_name: str,
    enabled: bool,
    fingerprint: str = "",
    view_ids: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Grant or revoke separate fingerprint-bound WebUI view authorization in ``config``."""
    if _PLUGIN_NAME.fullmatch(plugin_name) is None:
        raise PluginWebUIViewError("invalid_identifier", "Invalid plugin name.", status=400)

    if not enabled:
        config.plugins.webui.pop(plugin_name, None)
        plugin = next((item for item in _installed_plugins(workspace) if item.name == plugin_name), None)
        if plugin is None:
            return {
                "plugin": plugin_name,
                "enabled": False,
                "fingerprint": "",
                "views": [],
                "authorized": False,
                "fingerprint_changed": False,
            }
        state = plugin_webui_view_state(plugin, config.plugins.webui)
        return {"plugin": plugin_name, "enabled": False, **state}

    plugin = next((item for item in _installed_plugins(workspace) if item.name == plugin_name), None)
    if plugin is None or plugin.webui is None or not plugin.webui.views:
        raise PluginWebUIViewError("view_not_found", "Plugin declares no WebUI pages.", status=404)

    reviewed_fp = fingerprint.strip().lower()
    if _SHA256_HEX.fullmatch(reviewed_fp) is None:
        raise PluginWebUIViewError("invalid_fingerprint", "A reviewed package SHA-256 fingerprint is required.", status=400)

    manifest_file = _contained(plugin.root / "plugin.json", plugin.root)
    if manifest_file is None:
        raise PluginWebUIViewError("view_not_found", "Plugin manifest is unavailable.", status=404)
    documents: dict[Path, bytes | None] = {manifest_file: None}
    actual_fp = _package_fingerprint(plugin.root, documents=documents)
    manifest_bytes = documents[manifest_file]
    if actual_fp is None or manifest_bytes is None or actual_fp != reviewed_fp:
        raise PluginWebUIViewError(
            "fingerprint_mismatch",
            "Plugin files changed before authorization. Refresh and review again.",
            status=409,
        )
    verified = _load_manifest_bytes(manifest_bytes, plugin.root)
    if verified is None or verified.name != plugin_name or verified.webui is None or not verified.webui.views:
        raise PluginWebUIViewError("invalid_manifest", "Plugin manifest declares no valid WebUI pages.", status=400)

    declared_order = [item.id for item in verified.webui.views]
    declared_set = set(declared_order)
    if view_ids is None:
        selected = declared_order
    else:
        requested = [item.strip() for item in view_ids if item.strip()]
        if not requested or any(item not in declared_set for item in requested):
            raise PluginWebUIViewError("invalid_views", "Requested WebUI page IDs are invalid.", status=400)
        requested_set = set(requested)
        selected = [item for item in declared_order if item in requested_set]

    config.plugins.webui[plugin_name] = PluginWebUIAuthorizationConfig(
        enabled=True,
        fingerprint=actual_fp,
        views=selected,
        grant_id=secrets.token_hex(16),
    )
    verified_with_fp = replace(verified, fingerprint=actual_fp)
    state = plugin_webui_view_state(verified_with_fp, config.plugins.webui)
    return {"plugin": plugin_name, "enabled": True, **state}


def _plugin_skill_summaries(plugin: AgentPlugin) -> tuple[AgentPluginSkillSummary, ...]:
    summaries: list[AgentPluginSkillSummary] = []
    for name, path in _plugin_skill_files(plugin.name, plugin.root):
        try:
            content = path.read_text(encoding="utf-8").replace("\r\n", "\n").replace("\r", "\n")
        except (OSError, UnicodeError):
            continue
        metadata = parse_skill_metadata(content)
        if metadata is None or not valid_skill_metadata(metadata, name):
            continue
        summaries.append(AgentPluginSkillSummary(name=name, description=_string(metadata.get("description"))))
    return tuple(summaries)


def set_agent_plugin_enabled(workspace: Path, name: str, enabled: bool) -> None:
    """Enable or disable one installed plugin."""
    plugin = next((item for item in _installed_plugins(workspace) if item.name == name), None)
    if plugin is None:
        raise ValueError(f"unknown Agent Plugin '{name}'")
    data = _plugin_data_dir(workspace, plugin.name, create=True)
    marker = data / "enabled"
    if enabled:
        activation = _activation_marker(plugin)
        if activation is None:
            raise RuntimeError(f"Agent Plugin '{name}' changed while it was being enabled")
        marker.write_text(activation, encoding="utf-8")
        marker.chmod(0o600)
    else:
        marker.unlink(missing_ok=True)
    _invalidate_skill_cache(workspace)


def _string(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _string_tuple(value: object) -> tuple[str, ...]:
    items = cast(list[object], value) if isinstance(value, list) else []
    return tuple(item.strip() for item in items if isinstance(item, str) and item.strip())


def _accent_color(value: object) -> str | None:
    return value if isinstance(value, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", value) else None


def _plugin_logo(value: object, plugin_root: Path) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.startswith("./"):
        logger.warning("Ignoring invalid Agent Plugin logo in '{}'", plugin_root)
        return None
    logo = _contained(plugin_root / value[2:], plugin_root)
    try:
        data = logo.read_bytes() if logo is not None else b""
        suffix = logo.suffix.lower() if logo is not None else ""
        if len(data) <= _MAX_LOGO_BYTES and (
            suffix == ".png" and data.startswith(b"\x89PNG\r\n\x1a\n")
            or suffix in {".jpg", ".jpeg"} and data.startswith(b"\xff\xd8\xff")
            or suffix == ".webp" and data.startswith(b"RIFF") and data[8:12] == b"WEBP"
        ):
            mime = "jpeg" if suffix in {".jpg", ".jpeg"} else suffix[1:]
            return f"data:image/{mime};base64,{base64.b64encode(data).decode('ascii')}"
    except OSError:
        pass
    logger.warning("Ignoring invalid Agent Plugin logo in '{}'", plugin_root)
    return None


def _plugin_mcp_servers(workspace: Path, plugin: AgentPlugin) -> dict[str, MCPServerConfig]:
    payload = _read_object(plugin.root / "mcp.json", plugin.root)
    if payload is None:
        return {}
    raw_servers = payload.get("mcpServers")
    if (
        payload.keys() != {"$schema", "mcpServers"}
        or payload.get("$schema") != AGENT_PLUGIN_MCP_SCHEMA
        or not isinstance(raw_servers, dict)
    ):
        logger.warning("Ignoring invalid MCP component for Agent Plugin '{}'", plugin.name)
        return {}

    data = _plugin_data_dir(workspace, plugin.name, create=True)
    servers: dict[str, MCPServerConfig] = {}
    for name, raw in cast(dict[str, object], raw_servers).items():
        if not name or len(name) > 128 or any(ord(char) < 32 for char in name):
            logger.warning("Ignoring invalid MCP server name in Agent Plugin '{}'", plugin.name)
            continue
        server = _plugin_mcp_server(raw, plugin.root, data)
        if server is None:
            logger.warning("Ignoring invalid MCP server '{}' in Agent Plugin '{}'", name, plugin.name)
            continue
        servers[name] = server
    return servers


def _plugin_mcp_server(raw: object, root: Path, data: Path) -> MCPServerConfig | None:
    if not isinstance(raw, dict):
        return None
    payload = cast(dict[str, object], raw)
    if payload.keys() - _MCP_SERVER_FIELDS:
        return None
    try:
        server = MCPServerConfig.model_validate(payload)
    except ValidationError:
        return None
    command = _stdio_command(server.command, root)
    cwd = _stdio_cwd(payload.get("cwd"), root, data)
    if server.type != "stdio" or command is None or cwd is None:
        return None
    if {"PLUGIN_ROOT", "PLUGIN_DATA"} & server.env.keys():
        return None
    return server.model_copy(
        update={
            "command": command,
            "args": [_expand(item, root, data) for item in server.args],
            "env": {
                **{key: _expand(value, root, data) for key, value in server.env.items()},
                "PYTHONDONTWRITEBYTECODE": "1",
                "PLUGIN_ROOT": str(root),
                "PLUGIN_DATA": str(data),
            },
            "cwd": str(cwd),
        }
    )


def _stdio_command(value: object, root: Path) -> str | None:
    if not isinstance(value, str) or not value:
        return None
    if value.startswith("./"):
        executable = _contained(root / value[2:], root)
        return str(executable) if executable is not None else None
    if any(char.isspace() for char in value) or "/" in value or "\\" in value:
        return None
    return value


def _stdio_cwd(value: object, root: Path, data: Path) -> Path | None:
    if value is None:
        return root
    if not isinstance(value, str):
        return None
    if value.startswith("./"):
        return _contained(root / value[2:], root, directory=True)
    for placeholder, base in (("${PLUGIN_ROOT}", root), ("${PLUGIN_DATA}", data)):
        if value == placeholder or value.startswith(f"{placeholder}/"):
            relative = value[len(placeholder):].lstrip("/")
            try:
                candidate = (base / relative).resolve()
                if not candidate.is_relative_to(base):
                    return None
                if base == data:
                    if candidate.exists() and not candidate.is_dir():
                        return None
                    candidate.mkdir(parents=True, exist_ok=True)
                    candidate.chmod(0o700)
                return candidate if candidate.is_dir() else None
            except OSError:
                return None
    return None


def _expand(value: str, root: Path, data: Path) -> str:
    return value.replace("${PLUGIN_ROOT}", str(root)).replace("${PLUGIN_DATA}", str(data))


def _plugin_data_dir(workspace: Path, name: str, *, create: bool) -> Path:
    workspace_id = sha256(str(workspace.expanduser().resolve()).encode()).hexdigest()[:12]
    current = get_config_path().expanduser().resolve().parent
    for segment in ("plugin-data", workspace_id, name):
        path = current / segment
        if create:
            path.mkdir(parents=True, exist_ok=True)
        try:
            resolved = path.resolve(strict=create)
        except OSError as exc:
            raise RuntimeError("Agent Plugin data directory is unavailable") from exc
        if not resolved.is_relative_to(current):
            raise RuntimeError("Agent Plugin data directory escapes its parent")
        if create:
            resolved.chmod(0o700)
        current = resolved
    return current


def _enabled_package_fingerprint(
    workspace: Path, plugin: AgentPlugin, *, documents: dict[Path, bytes | None] | None = None,
) -> str | None:
    marker = _plugin_data_dir(workspace, plugin.name, create=False) / "enabled"
    try:
        if not marker.is_file():
            return None
        current = marker.read_text(encoding="utf-8")
        activation = _activation_marker(plugin, documents=documents)
        if activation is None:
            marker.unlink(missing_ok=True)
            _invalidate_skill_cache(workspace)
            return None
        payload = cast(dict[str, object], json.loads(activation))
        fingerprint = payload.get("fingerprint")
        if not isinstance(fingerprint, str):
            return None
        if current == activation:
            return fingerprint
        if current == str(plugin.root):
            marker.write_text(activation, encoding="utf-8")
            marker.chmod(0o600)
            return fingerprint
        marker.unlink(missing_ok=True)
        _invalidate_skill_cache(workspace)
        return None
    except (OSError, json.JSONDecodeError):
        _invalidate_skill_cache(workspace)
        return None


def _enabled(workspace: Path, plugin: AgentPlugin) -> bool:
    return _enabled_package_fingerprint(workspace, plugin) is not None


def _activation_marker(
    plugin: AgentPlugin, *, documents: dict[Path, bytes | None] | None = None,
) -> str | None:
    fingerprint = _package_fingerprint(plugin.root, documents=documents)
    if fingerprint is None:
        return None
    return json.dumps(
        {"fingerprint": fingerprint, "root": str(plugin.root)},
        separators=(",", ":"),
        sort_keys=True,
    )


def _plugin_skill_files(plugin_name: str, plugin_root: Path) -> list[tuple[str, Path]]:
    skills_root = _contained(plugin_root / "skills", plugin_root, directory=True)
    if skills_root is None:
        return []

    skills: list[tuple[str, Path]] = []
    for candidate in _children(skills_root, f"Agent Plugin '{plugin_name}' skills"):
        skill_root = _contained(candidate, skills_root, directory=True)
        if skill_root is None:
            continue
        skill_file = _contained(skill_root / "SKILL.md", plugin_root)
        if skill_file is None:
            continue
        skills.append((candidate.name, skill_file))
    return skills


def _children(root: Path, label: str) -> list[Path]:
    try:
        return sorted(root.iterdir(), key=lambda path: path.name)
    except OSError as exc:
        logger.warning("Could not inspect {}: {}", label, exc)
        return []


def _contained(path: Path, root: Path, *, directory: bool = False) -> Path | None:
    try:
        resolved = path.resolve(strict=True)
    except OSError:
        return None
    expected_kind = resolved.is_dir() if directory else resolved.is_file()
    return resolved if expected_kind and resolved.is_relative_to(root) else None


def _read_object(path: Path, root: Path) -> dict[str, object] | None:
    contained = _contained(path, root)
    if contained is None:
        return None
    try:
        value = cast(object, json.loads(contained.read_text(encoding="utf-8")))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        logger.warning("Ignoring invalid Agent Plugin component '{}': {}", contained, exc)
        return None
    return cast(dict[str, object], value) if isinstance(value, dict) else None
