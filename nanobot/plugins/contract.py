"""WIT/COM-modeled versioned interface specifiers and open-world manifest/RPC schemas.

Design invariants:
- Interfaces are versioned independently as ``<ns>:<pkg>/<iface>@<major>[.<minor>[.<patch>]]``.
- Minor bumps under major >= 1 are strictly additive; ``semver_satisfies`` enforces
  provider-subtyping so newer providers satisfy older consumers without lockstep upgrades.
- Extensible descriptors (manifests, views, tool descriptors, RPC responses) use
  ``extra="ignore"`` so future minor fields never break older nanobot hosts.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from hashlib import sha256
from typing import Any, cast

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictStr,
    field_validator,
    model_validator,
)

RPC_INITIALIZE = "nanobot:lifecycle@1#initialize"
RPC_SHUTDOWN = "nanobot:lifecycle@1#shutdown"

EXPORT_CONTEXT = "nanobot:plugin/context"
EXPORT_EVENTS = "nanobot:plugin/events"
EXPORT_TOOLS = "nanobot:plugin/tools"
EXPORT_VIEW = "nanobot:plugin/view"

IMPORT_JOBS = "nanobot:host/jobs"
IMPORT_WORKSPACE = "nanobot:host/workspace"
IMPORT_SENDER = "nanobot:host/sender"
IMPORT_DIRECT_ACTOR = "nanobot:host/direct-actor"

WEBUI_BRIDGE_IFACE = "nanobot:webui/bridge"

_IFACE_REF_RE = re.compile(
    r"^(?P<id>[a-z][a-z0-9-]{0,31}:[a-z][a-z0-9-]{0,31}/[a-z][a-z0-9-]{0,47})"
    r"@(?P<major>0|[1-9][0-9]{0,5})"
    r"(?:\.(?P<minor>0|[1-9][0-9]{0,5})(?:\.(?P<patch>0|[1-9][0-9]{0,5}))?)?$"
)
_SEMVER_RE = re.compile(
    r"^(?P<major>0|[1-9][0-9]{0,5})"
    r"(?:\.(?P<minor>0|[1-9][0-9]{0,5})(?:\.(?P<patch>0|[1-9][0-9]{0,5}))?)?$"
)
WEBUI_VIEW_ID_RE = re.compile(r"^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$")
TOOL_RAW_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
TOOL_ERROR_CODE_RE = re.compile(r"^[a-z0-9_.-]{1,64}$")
WEBUI_METHOD_RE = re.compile(r"^[a-z][a-z0-9_.-]{0,63}$")

_RUNTIME_TAG_ESCAPE_RE = re.compile(r"\[(\s*/?\s*runtime\s+context)", flags=re.IGNORECASE)
_EXT_TAG_ESCAPE_RE = re.compile(r"<(\s*/?\s*runtime_extension_context)", flags=re.IGNORECASE)

MAX_WEBUI_VIEWS = 8
MAX_WEBUI_VIEW_TITLE_CHARS = 80
MAX_WEBUI_VIEW_HTML_BYTES = 512 * 1024
MAX_TOOL_DESCRIPTION_BYTES = 1024
MAX_TOOL_SCHEMA_BYTES = 8 * 1024
MAX_TOOL_SCHEMA_DEPTH = 8


@dataclass(frozen=True, order=True, slots=True)
class SemVer:
    major: int
    minor: int = 0
    patch: int = 0

    def __str__(self) -> str:
        return f"{self.major}.{self.minor}.{self.patch}"


@dataclass(frozen=True, slots=True)
class InterfaceRef:
    id: str
    version: SemVer
    explicit_minor: bool = False

    @property
    def wire_key(self) -> str:
        return f"{self.id}@{self.version.major}"

    @property
    def canonical(self) -> str:
        return f"{self.id}@{self.version}"

    def rpc_method(self, func: str) -> str:
        return f"{self.wire_key}#{func}"


V1 = SemVer(1, 0, 0)
HOST_WEBUI_BRIDGE_VERSION = V1

KNOWN_EXPORT_INTERFACES: dict[tuple[str, int], SemVer] = {
    (EXPORT_CONTEXT, 1): V1,
    (EXPORT_EVENTS, 1): V1,
    (EXPORT_TOOLS, 1): V1,
    (EXPORT_VIEW, 1): V1,
}

KNOWN_IMPORT_INTERFACES: dict[tuple[str, int], SemVer] = {
    (IMPORT_JOBS, 1): V1,
    (IMPORT_WORKSPACE, 1): V1,
    (IMPORT_SENDER, 1): V1,
    (IMPORT_DIRECT_ACTOR, 1): V1,
}


def parse_semver(raw: object) -> tuple[SemVer, bool]:
    if type(raw) is not str:
        raise ValueError("version must be a SemVer string")
    match = _SEMVER_RE.fullmatch(raw)
    if match is None:
        raise ValueError(f"invalid SemVer string: {raw!r}")
    minor_raw = match.group("minor")
    patch_raw = match.group("patch")
    ver = SemVer(
        int(match.group("major")),
        int(minor_raw) if minor_raw is not None else 0,
        int(patch_raw) if patch_raw is not None else 0,
    )
    return ver, minor_raw is not None


def parse_interface_ref(raw: object) -> InterfaceRef:
    if type(raw) is not str:
        raise ValueError("interface specifier must be a string")
    match = _IFACE_REF_RE.fullmatch(raw)
    if match is None:
        raise ValueError(f"invalid interface specifier: {raw!r}")
    minor_raw = match.group("minor")
    patch_raw = match.group("patch")
    ver = SemVer(
        int(match.group("major")),
        int(minor_raw) if minor_raw is not None else 0,
        int(patch_raw) if patch_raw is not None else 0,
    )
    return InterfaceRef(id=match.group("id"), version=ver, explicit_minor=minor_raw is not None)


def semver_satisfies(provider: SemVer, consumer: SemVer) -> bool:
    """True when ``provider`` satisfies a consumer targeting ``consumer``."""
    if provider.major != consumer.major:
        return False
    if provider.major == 0:
        return provider.minor == consumer.minor and provider.patch >= consumer.patch
    return (provider.minor, provider.patch) >= (consumer.minor, consumer.patch)


def grant_allows(grant: InterfaceRef, target_id: str, target_version: SemVer) -> bool:
    """True when an operator grant permits ``(target_id, target_version)``."""
    if grant.id != target_id or grant.version.major != target_version.major:
        return False
    if not grant.explicit_minor:
        return True
    return (grant.version.minor, grant.version.patch) >= (target_version.minor, target_version.patch)


def effective_import_version(host_version: SemVer, grant: InterfaceRef) -> SemVer:
    """Cap negotiated host import version at the explicit grant pin when pinned."""
    if grant.explicit_minor and grant.version < host_version:
        return grant.version
    return host_version


def validate_finite_json(node: object, *, max_depth: int = 12, depth: int = 0) -> bool:
    if depth > max_depth:
        return False
    if node is None or isinstance(node, (bool, str, int)):
        return True
    if isinstance(node, float):
        return math.isfinite(node)
    if isinstance(node, list):
        return all(validate_finite_json(item, max_depth=max_depth, depth=depth + 1) for item in cast(list[object], node))
    if isinstance(node, dict):
        return all(
            type(k) is str and validate_finite_json(v, max_depth=max_depth, depth=depth + 1)
            for k, v in cast(dict[object, object], node).items()
        )
    return False


def clean_printable_text(value: str, *, max_chars: int) -> str:
    normalized = value.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = "".join(ch for ch in normalized if ch in "\n\t" or (32 <= ord(ch) != 127)).strip()
    return cleaned[:max_chars]


def escape_context_delimiters(text: str) -> str:
    escaped = _RUNTIME_TAG_ESCAPE_RE.sub(r"\\u005b\1", text)
    return _EXT_TAG_ESCAPE_RE.sub(r"\\u003c\1", escaped)


def namespaced_extension_tool_name(plugin_name: str, raw_tool_name: str) -> str:
    slug = re.sub(r"[^a-z0-9-]", "_", plugin_name)
    candidate = f"ext_{slug}_{raw_tool_name}"
    if slug == plugin_name and len(candidate) <= 64:
        return candidate
    digest = sha256(f"{plugin_name}\0{raw_tool_name}".encode("utf-8")).hexdigest()[:8]
    prefix = f"ext_{slug}_{raw_tool_name}"[:55].rstrip("_-")
    return f"{prefix}_{digest}"


def _parse_unique_refs(raw_items: list[str], *, seen: set[tuple[str, int]] | None = None) -> tuple[InterfaceRef, ...]:
    keys: set[tuple[str, int]] = seen if seen is not None else set()
    parsed: list[InterfaceRef] = []
    for item in raw_items:
        ref = parse_interface_ref(item)
        key = (ref.id, ref.version.major)
        if key in keys:
            raise ValueError(f"duplicate interface specifier for {ref.wire_key}")
        keys.add(key)
        parsed.append(ref)
    return tuple(parsed)


class RuntimeImportsModel(BaseModel):
    """Cordis-style required/optional host import declarations (also accepts flat list shorthand)."""

    model_config = ConfigDict(extra="ignore")

    required: list[StrictStr] = Field(default_factory=list)
    optional: list[StrictStr] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _coerce_list_shorthand(cls, value: object) -> object:
        if isinstance(value, list):
            return {"required": cast(list[object], value), "optional": []}
        return value

    @model_validator(mode="after")
    def _validate_refs(self) -> RuntimeImportsModel:
        seen: set[tuple[str, int]] = set()
        _parse_unique_refs(list(self.required), seen=seen)
        _parse_unique_refs(list(self.optional), seen=seen)
        return self

    def required_refs(self) -> tuple[InterfaceRef, ...]:
        return tuple(parse_interface_ref(item) for item in self.required)

    def optional_refs(self) -> tuple[InterfaceRef, ...]:
        return tuple(parse_interface_ref(item) for item in self.optional)


class RuntimeManifestModel(BaseModel):
    """Open-world manifest declaration for ``extensions['dev.nanobot'].runtime``."""

    model_config = ConfigDict(extra="ignore")

    command: StrictStr
    args: list[StrictStr] = Field(default_factory=list)
    env: dict[StrictStr, StrictStr] = Field(default_factory=dict)
    cwd: StrictStr | None = None
    exports: list[StrictStr]
    imports: RuntimeImportsModel = Field(default_factory=RuntimeImportsModel)

    @field_validator("exports")
    @classmethod
    def _validate_exports(cls, value: list[str]) -> list[str]:
        if not value:
            raise ValueError("runtime.exports must declare at least one export interface")
        _parse_unique_refs(value)
        return value

    def export_refs(self) -> tuple[InterfaceRef, ...]:
        return tuple(parse_interface_ref(item) for item in self.exports)


class WebUIViewModel(BaseModel):
    """Open-world single-file HTML view declaration."""

    model_config = ConfigDict(extra="ignore")

    id: StrictStr
    title: StrictStr
    path: StrictStr

    @field_validator("id")
    @classmethod
    def _validate_id(cls, value: str) -> str:
        if WEBUI_VIEW_ID_RE.fullmatch(value) is None:
            raise ValueError("invalid view id")
        return value

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned or len(cleaned) > MAX_WEBUI_VIEW_TITLE_CHARS or any(ord(c) < 32 or ord(c) == 127 for c in cleaned):
            raise ValueError("invalid view title")
        return cleaned

    @field_validator("path")
    @classmethod
    def _validate_path(cls, value: str) -> str:
        if not value.startswith("./") or "\\" in value or "\x00" in value or not value.lower().endswith(".html"):
            raise ValueError("invalid view html path")
        return value


class WebUIManifestModel(BaseModel):
    """Open-world manifest declaration for ``extensions['dev.nanobot'].webui``."""

    model_config = ConfigDict(extra="ignore")

    api: StrictStr = f"{WEBUI_BRIDGE_IFACE}@{HOST_WEBUI_BRIDGE_VERSION}"
    views: list[WebUIViewModel]

    @field_validator("api")
    @classmethod
    def _validate_api(cls, value: str) -> str:
        ref = parse_interface_ref(value)
        if ref.id != WEBUI_BRIDGE_IFACE or not semver_satisfies(HOST_WEBUI_BRIDGE_VERSION, ref.version):
            raise ValueError(f"unsupported webui bridge api: {value!r}")
        return value

    @field_validator("views")
    @classmethod
    def _validate_views(cls, value: list[WebUIViewModel]) -> list[WebUIViewModel]:
        if not (1 <= len(value) <= MAX_WEBUI_VIEWS):
            raise ValueError("webui.views must contain 1..8 views")
        seen: set[str] = set()
        for view in value:
            if view.id in seen:
                raise ValueError(f"duplicate view id: {view.id}")
            seen.add(view.id)
        return value


class ToolDescriptorModel(BaseModel):
    """Open-world tool descriptor exported under ``nanobot:plugin/tools@1``."""

    model_config = ConfigDict(extra="ignore")

    name: StrictStr
    description: StrictStr
    parameters: dict[str, Any]

    @field_validator("name")
    @classmethod
    def _validate_name(cls, value: str) -> str:
        if TOOL_RAW_NAME_RE.fullmatch(value) is None:
            raise ValueError("invalid_tool_name")
        return value

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str) -> str:
        if len(value.encode("utf-8")) > MAX_TOOL_DESCRIPTION_BYTES:
            raise ValueError("invalid_tool_description")
        cleaned = clean_printable_text(value, max_chars=MAX_TOOL_DESCRIPTION_BYTES)
        if not cleaned:
            raise ValueError("empty_tool_description")
        return cleaned

    @field_validator("parameters")
    @classmethod
    def _validate_parameters(cls, value: dict[str, Any]) -> dict[str, Any]:
        if value.get("type") != "object":
            raise ValueError("non_object_tool_parameters")
        if not validate_finite_json(value, max_depth=MAX_TOOL_SCHEMA_DEPTH):
            raise ValueError("malformed_tool_schema")
        encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(encoded) > MAX_TOOL_SCHEMA_BYTES:
            raise ValueError("oversize_tool_schema")
        return value


class ToolCallResultModel(BaseModel):
    """Open-world result envelope for ``nanobot:plugin/tools@1#call``."""

    model_config = ConfigDict(extra="ignore", populate_by_name=True)

    content: StrictStr
    is_error: StrictBool = Field(default=False, alias="isError")
    error_code: StrictStr | None = Field(default=None, alias="errorCode")
