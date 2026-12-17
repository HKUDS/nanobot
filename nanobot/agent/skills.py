import json
import os
import re
import shutil
import stat
import threading
import time
from collections import OrderedDict
from collections.abc import Collection, Generator, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypeVar, cast

from loguru import logger

from nanobot.agent.skill_metadata import (
    BUILTIN_SKILLS_DIR as BUILTIN_SKILLS_DIR,
)
from nanobot.agent.skill_metadata import (
    SKILL_FRONTMATTER as _STRIP_SKILL_FRONTMATTER,
)
from nanobot.agent.skill_metadata import (
    parse_skill_metadata as parse_skill_metadata,
)
from nanobot.agent.skill_metadata import (
    valid_skill_metadata,
)
from nanobot.agent.skill_sources import SkillSource, ordered_sources
from nanobot.config import paths
from nanobot.context_sources import record_source
from nanobot.runtime_context import RuntimeContextBlock
from nanobot.security.workspace_policy import is_path_within

_SKILL_REFERENCE = re.compile(r"(?<![\w$])\$([A-Za-z0-9_-]+)")

_BINARY_CACHE_TTL_SECONDS = 30.0
_BINARY_CACHE_MAX_SIZE = 512
_DOCUMENT_CACHE_MAX_SIZE = 512
_PATH_CACHE_MAX_SIZE = 2048

_FileStatSig = tuple[int, int, int, int, int]
_PathIdentitySig = tuple[tuple[int, int, int, int, int], _FileStatSig | None]

_K = TypeVar("_K")
_V = TypeVar("_V")


@dataclass(frozen=True, slots=True)
class _CachedDocument:
    sig: _FileStatSig
    content: str
    metadata: dict[str, object] | None
    parser: object
    nanobot_meta: dict[str, Any]
    required_bins: tuple[str, ...]
    required_env: tuple[str, ...]
    always: bool
    description: str | None
    stripped_content: str


@dataclass(frozen=True, slots=True)
class _CachedResolvedSkill:
    root_sig: _PathIdentitySig
    file_sig: _FileStatSig
    resolved: Path
    resolved_str: str
    within_root: bool | None


@dataclass(frozen=True, slots=True)
class _CachedResolvedDir:
    sig: _PathIdentitySig
    resolved: Path


_CACHE_LOCK = threading.Lock()
_BINARY_CACHE: OrderedDict[tuple[object, str, str, str], tuple[bool, float]] = OrderedDict()
_DOCUMENT_CACHE: OrderedDict[str, _CachedDocument] = OrderedDict()
_RESOLVED_SKILL_CACHE: OrderedDict[str, _CachedResolvedSkill] = OrderedDict()
_RESOLVED_DIR_CACHE: OrderedDict[str, _CachedResolvedDir] = OrderedDict()


def clear_skill_caches() -> None:
    """Clear process-wide skill discovery, document, path, and binary caches."""
    with _CACHE_LOCK:
        _BINARY_CACHE.clear()
        _DOCUMENT_CACHE.clear()
        _RESOLVED_SKILL_CACHE.clear()
        _RESOLVED_DIR_CACHE.clear()


def _lru_get(cache: OrderedDict[_K, _V], key: _K) -> _V | None:
    with _CACHE_LOCK:
        value = cache.get(key)
        if value is not None:
            cache.move_to_end(key)
        return value


def _lru_set(cache: OrderedDict[_K, _V], key: _K, value: _V, max_size: int) -> _V | None:
    with _CACHE_LOCK:
        previous = cache.get(key)
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > max_size:
            cache.popitem(last=False)
        return previous


def _invalidate_binary_commands(commands: Collection[str]) -> None:
    if not commands:
        return
    cmd_set = set(commands)
    with _CACHE_LOCK:
        stale = [key for key in _BINARY_CACHE if key[1] in cmd_set]
        for key in stale:
            del _BINARY_CACHE[key]


def _file_stat_sig(st: os.stat_result) -> _FileStatSig:
    return (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)


def _reparse_tag(st: os.stat_result) -> int:
    return cast(int, getattr(st, "st_reparse_tag", 0))


def _is_reparse_or_link(st: os.stat_result) -> bool:
    return stat.S_ISLNK(st.st_mode) or _reparse_tag(st) != 0


def _path_identity_sig(path_str: str) -> _PathIdentitySig:
    lst = os.lstat(path_str)
    lstat_sig = (lst.st_dev, lst.st_ino, lst.st_mtime_ns, lst.st_ctime_ns, _reparse_tag(lst))
    if _is_reparse_or_link(lst):
        return (lstat_sig, _file_stat_sig(os.stat(path_str)))
    return (lstat_sig, None)


def _resolve_dir_cached(path: Path, sig: _PathIdentitySig | None = None) -> Path:
    expanded = path.expanduser()
    path_str = os.fspath(expanded)
    abs_key = path_str if os.path.isabs(path_str) else os.path.abspath(path_str)
    if sig is None:
        try:
            sig = _path_identity_sig(abs_key)
        except OSError:
            return expanded.resolve()
    cached = _lru_get(_RESOLVED_DIR_CACHE, abs_key)
    if cached is not None and cached.sig == sig:
        return cached.resolved
    resolved = expanded.resolve()
    _lru_set(_RESOLVED_DIR_CACHE, abs_key, _CachedResolvedDir(sig=sig, resolved=resolved), _PATH_CACHE_MAX_SIZE)
    return resolved


def _project_skills_within(project: Path, project_skills: Path) -> bool:
    expanded_project = project.expanduser()
    agents_dir = expanded_project / ".agents"
    try:
        agents_lst = os.lstat(agents_dir)
    except FileNotFoundError:
        return True
    except OSError:
        return is_path_within(project_skills, project)
    if not _is_reparse_or_link(agents_lst):
        try:
            skills_lst = os.lstat(agents_dir / "skills")
        except FileNotFoundError:
            return True
        except OSError:
            return is_path_within(project_skills, project)
        if not _is_reparse_or_link(skills_lst):
            return True
    return is_path_within(project_skills, project)


def _fast_ordered_sources(
    project: Path, workspace: Path, shared: Path, builtin: Path, *, installed_only: bool,
) -> tuple[SkillSource, ...]:
    sources: list[SkillSource] = []
    project_skills = project / ".agents" / "skills"
    if not installed_only and _project_skills_within(project, project_skills):
        sources.append(SkillSource("project", "Project skills", project_skills))
    sources.append(SkillSource("workspace", "Workspace skills", workspace / "skills"))
    if not installed_only:
        sources.append(SkillSource("shared", "Shared skills", shared))
    sources.append(SkillSource("plugin", "Agent Plugin skills", workspace / "plugins"))
    sources.append(SkillSource("builtin", "Built-in skills", builtin))
    return tuple(sources)


def _strip_frontmatter_text(content: str) -> str:
    if not content.startswith("---"):
        return content
    match = _STRIP_SKILL_FRONTMATTER.match(content)
    if match:
        return content[match.end():].strip()
    return content


def _parse_nanobot_meta_payload(raw: object) -> dict[str, Any]:
    if isinstance(raw, dict):
        data = cast(dict[str, Any], raw)
    elif isinstance(raw, str):
        try:
            data = json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            return {}
    else:
        return {}
    if not isinstance(data, dict):
        return {}
    data_object = cast(dict[str, Any], data)
    payload = data_object.get("nanobot", data_object.get("openclaw", {}))
    return cast(dict[str, Any], payload) if isinstance(payload, dict) else {}


def _extract_requirement_lists(skill_meta: dict[str, Any]) -> tuple[list[str], list[str]]:
    requires = cast(dict[str, Any], skill_meta.get("requires") or {})
    if not isinstance(skill_meta.get("requires") or {}, dict):
        return [], []
    bins_raw: object = requires.get("bins") or []
    env_raw: object = requires.get("env") or []
    bins = [value for value in cast(list[object], bins_raw) if isinstance(value, str) and value.strip()] if isinstance(bins_raw, list) else []
    env = [value for value in cast(list[object], env_raw) if isinstance(value, str) and value.strip()] if isinstance(env_raw, list) else []
    return bins, env


def _build_cached_document(sig: _FileStatSig, content: str) -> _CachedDocument:
    parser = parse_skill_metadata
    metadata = parser(content)
    nanobot_meta = _parse_nanobot_meta_payload(metadata.get("metadata")) if metadata else {}
    bins, env = _extract_requirement_lists(nanobot_meta)
    always = bool(nanobot_meta.get("always") or (metadata.get("always") if metadata else False))
    raw_desc = metadata.get("description") if metadata else None
    description = raw_desc if isinstance(raw_desc, str) and raw_desc else None
    return _CachedDocument(
        sig=sig,
        content=content,
        metadata=metadata,
        parser=parser,
        nanobot_meta=nanobot_meta,
        required_bins=tuple(bins),
        required_env=tuple(env),
        always=always,
        description=description,
        stripped_content=_strip_frontmatter_text(content),
    )


def _load_cached_document(
    read_path: Path,
    *,
    target_str: str | None = None,
    file_sig: _FileStatSig | None = None,
) -> _CachedDocument:
    if file_sig is None or target_str is None:
        st = os.stat(read_path)
        file_sig = _file_stat_sig(st)
        if target_str is None:
            target_str = os.fspath(read_path.resolve())
    parser = parse_skill_metadata
    cached = _lru_get(_DOCUMENT_CACHE, target_str)
    if cached is not None and cached.sig == file_sig and cached.parser is parser:
        return cached
    content = read_path.read_text(encoding="utf-8")
    doc = _build_cached_document(file_sig, content)
    previous = _lru_set(_DOCUMENT_CACHE, target_str, doc, _DOCUMENT_CACHE_MAX_SIZE)
    if previous is not None and previous.sig != file_sig:
        _invalidate_binary_commands((*previous.required_bins, *doc.required_bins))
    return doc


@dataclass
class _SkillSnapshot:
    project: Path
    sources: tuple[SkillSource, ...] | None = None
    entries: dict[str, dict[str, str]] | None = None
    aliases: dict[str, str] | None = None
    documents: dict[str, str] = field(default_factory=dict)
    metadata: dict[str, dict[str, object] | None] = field(default_factory=dict)
    cached_docs: dict[str, _CachedDocument] = field(default_factory=dict)
    file_info: dict[str, tuple[Path, str, _FileStatSig]] = field(default_factory=dict)
    root_sigs: dict[str, _PathIdentitySig] = field(default_factory=dict)
    binaries: dict[str, bool] = field(default_factory=dict)


class SkillsLoader:
    """
    Loader for agent skills.

    Skills are markdown files (SKILL.md) that teach the agent how to use
    specific tools or perform certain tasks.
    """

    @classmethod
    def clear_caches(cls) -> None:
        """Clear process-wide skill discovery, document, path, and binary caches."""
        clear_skill_caches()

    def __init__(
        self, workspace: Path, builtin_skills_dir: Path | None = None, disabled_skills: set[str] | None = None,
        *, installed_only: bool = False,
    ):
        self.workspace = workspace
        self._installed_only = installed_only
        self.shared_skills = paths.get_shared_skills_dir()
        self.builtin_skills = builtin_skills_dir or BUILTIN_SKILLS_DIR
        self.disabled_skills: set[str] = disabled_skills if disabled_skills is not None else set()
        self._snapshot: ContextVar[_SkillSnapshot | None] = ContextVar("skill_snapshot", default=None)

    @property
    def project_workspace(self) -> Path:
        snapshot = self._snapshot.get()
        return snapshot.project if snapshot is not None else self.workspace

    def _resolve_sources(self) -> tuple[SkillSource, ...]:
        snapshot = self._snapshot.get()
        if snapshot is not None and snapshot.sources is not None:
            return snapshot.sources
        if ordered_sources is not _DEFAULT_ORDERED_SOURCES:
            sources = tuple(
                ordered_sources(
                    self.project_workspace, self.workspace, self.shared_skills, self.builtin_skills,
                    installed_only=self._installed_only,
                )
            )
        else:
            sources = _fast_ordered_sources(
                self.project_workspace, self.workspace, self.shared_skills, self.builtin_skills,
                installed_only=self._installed_only,
            )
        if snapshot is not None:
            snapshot.sources = sources
        return sources

    def _sources(self) -> Iterator[SkillSource]:
        return iter(self._resolve_sources())

    def local_package_dirs(self, name: str) -> Iterator[Path]:
        """Package paths under the direct directory sources (not plugin-managed packages)."""
        return (source.root / name for source in self._sources() if source.key != "plugin")

    @contextmanager
    def snapshot(self, project: Path | None = None) -> Generator[None, None, None]:
        """Share discovery and loaded documents within one project's prompt scope."""
        current = self._snapshot.get()
        if current is not None and (project is None or project == current.project):
            yield
            return
        token = self._snapshot.set(_SkillSnapshot(project or self.workspace))
        try:
            yield
        finally:
            self._snapshot.reset(token)

    def _skill_aliases(self) -> dict[str, str]:
        from nanobot.apps.cli import CliAppManager

        snapshot = self._snapshot.get()
        if snapshot is not None and snapshot.aliases is not None:
            return snapshot.aliases
        try:
            aliases = CliAppManager(workspace=self.workspace).installed_skill_aliases()
        except OSError:
            aliases = {}
        if snapshot is not None:
            snapshot.aliases = aliases
        return aliases

    def list_skills(
        self, filter_unavailable: bool = True, *, exclude: Collection[str] = (),
    ) -> list[dict[str, str]]:
        """
        List all available skills.

        Args:
            filter_unavailable: If True, filter out skills with unmet requirements.

        Returns:
            List of skill info dicts with 'name', 'path', 'source'.
        """
        with self.snapshot():
            return [
                skill for name, skill in self._entries().items()
                if name not in exclude and (not filter_unavailable or self._skill_available(name))
            ]

    def _entries(self) -> dict[str, dict[str, str]]:
        snapshot = self._snapshot.get()
        assert snapshot is not None
        if snapshot.entries is None:
            snapshot.entries = self._discover_skills()
        return snapshot.entries

    def _discover_directory_source(
        self,
        source: SkillSource,
        skip: set[str],
        entries: dict[str, dict[str, str]],
        seen_paths: set[Path],
        snapshot: _SkillSnapshot | None,
    ) -> None:
        root = source.root
        root_str = os.fspath(root)
        try:
            root_sig = _path_identity_sig(root_str)
            with os.scandir(root_str) as it:
                children = sorted(it, key=lambda item: os.path.normcase(item.name))
        except (FileNotFoundError, NotADirectoryError):
            return
        except (OSError, RuntimeError) as exc:
            logger.warning("Cannot scan skills in {}: {}", root, exc)
            return

        if snapshot is not None:
            snapshot.root_sigs[source.key] = root_sig
        standard = source.key in {"project", "shared"}
        resolved_root: Path | None = None

        for child in children:
            name = child.name
            if name in skip:
                continue
            skill_path = root / name / "SKILL.md"
            skill_path_str = os.fspath(skill_path)
            try:
                if not child.is_dir():
                    continue
                try:
                    file_lst = os.lstat(skill_path_str)
                    file_is_link = _is_reparse_or_link(file_lst)
                    file_st = os.stat(skill_path_str) if file_is_link else file_lst
                except FileNotFoundError:
                    continue
                if not stat.S_ISREG(file_st.st_mode):
                    continue
                file_sig = _file_stat_sig(file_st)

                child_lst = child.stat(follow_symlinks=False)
                entry_is_link = child.is_symlink() or _is_reparse_or_link(child_lst)
                can_cache_resolve = not entry_is_link and not file_is_link

                within_root: bool | None = None
                if can_cache_resolve:
                    abs_skill_key = (
                        skill_path_str
                        if os.path.isabs(skill_path_str)
                        else os.path.abspath(skill_path_str)
                    )
                    cached_resolved = _lru_get(_RESOLVED_SKILL_CACHE, abs_skill_key)
                    if (
                        cached_resolved is not None
                        and cached_resolved.root_sig == root_sig
                        and cached_resolved.file_sig == file_sig
                        and (not standard or cached_resolved.within_root is not None)
                    ):
                        target = cached_resolved.resolved
                        target_str = cached_resolved.resolved_str
                        within_root = cached_resolved.within_root
                    else:
                        target = skill_path.resolve(strict=True)
                        target_str = os.fspath(target)
                        if standard:
                            if resolved_root is None:
                                resolved_root = _resolve_dir_cached(root, root_sig)
                            within_root = target.is_relative_to(resolved_root)
                        _lru_set(
                            _RESOLVED_SKILL_CACHE,
                            abs_skill_key,
                            _CachedResolvedSkill(
                                root_sig=root_sig,
                                file_sig=file_sig,
                                resolved=target,
                                resolved_str=target_str,
                                within_root=within_root,
                            ),
                            _PATH_CACHE_MAX_SIZE,
                        )
                else:
                    target = skill_path.resolve(strict=True)
                    target_str = os.fspath(target)
                    if standard:
                        within_root = is_path_within(target, root)

                doc: _CachedDocument | None = None
                if standard:
                    if not within_root:
                        logger.warning("Ignoring skill outside {}: {}", root, skill_path)
                        continue
                    doc = _load_cached_document(target, target_str=target_str, file_sig=file_sig)
                    if doc.metadata is None or not valid_skill_metadata(doc.metadata, name):
                        logger.warning("Ignoring skill with invalid name or description: {}", skill_path)
                        continue
                if target in seen_paths:
                    continue
                seen_paths.add(target)
                skip.add(name)
                entries[name] = {"name": name, "path": skill_path_str, "source": source.key}
                if snapshot is not None:
                    if doc is not None:
                        snapshot.documents[name] = doc.content
                        snapshot.metadata[name] = doc.metadata
                        snapshot.cached_docs[name] = doc
                    else:
                        snapshot.file_info[name] = (skill_path, target_str, file_sig)
            except (OSError, UnicodeError, RuntimeError) as exc:
                logger.warning("Cannot load skill {}: {}", skill_path, exc)

    def _discover_skills(self) -> dict[str, dict[str, str]]:
        skip = set(self.disabled_skills)
        if skip:
            for legacy, canonical in self._skill_aliases().items():
                if legacy in skip or canonical in skip:
                    skip.update((legacy, canonical))
        entries: dict[str, dict[str, str]] = {}
        seen_paths: set[Path] = set()
        snapshot = self._snapshot.get()
        for source in self._resolve_sources():
            if source.key == "plugin":
                if not source.root.exists():
                    continue
                for skill in source.candidates(skip=skip):
                    target = skill.path.resolve()
                    if target in seen_paths:
                        continue
                    seen_paths.add(target)
                    skip.add(skill.name)
                    entries[skill.name] = {"name": skill.name, "path": str(skill.path), "source": source.key}
                    if snapshot is not None and skill.content is not None:
                        snapshot.documents[skill.name] = skill.content
                        snapshot.metadata[skill.name] = skill.metadata
                continue
            self._discover_directory_source(source, skip, entries, seen_paths, snapshot)
        return entries

    def _load_document(self, name: str) -> tuple[str, dict[str, str], str, _CachedDocument | None] | None:
        entries = self._entries()
        resolved = name if name in entries else self._skill_aliases().get(name, name)
        entry = entries.get(resolved)
        if entry is None:
            return None
        snapshot = self._snapshot.get()
        if snapshot is not None:
            cached_doc = snapshot.cached_docs.get(resolved)
            if cached_doc is not None:
                return resolved, entry, cached_doc.content, cached_doc
            if resolved in snapshot.documents:
                return resolved, entry, snapshot.documents[resolved], None
        file_info = snapshot.file_info.get(resolved) if snapshot is not None else None
        if file_info is not None:
            read_path, target_str, file_sig = file_info
            doc = _load_cached_document(read_path, target_str=target_str, file_sig=file_sig)
        else:
            doc = _load_cached_document(Path(entry["path"]))
        if snapshot is not None:
            snapshot.documents[resolved] = doc.content
            snapshot.metadata[resolved] = doc.metadata
            snapshot.cached_docs[resolved] = doc
        return resolved, entry, doc.content, doc

    def load_skill(self, name: str) -> str | None:
        """
        Load a skill by name.

        Args:
            name: Skill name (directory name).

        Returns:
            Skill content or None if not found.
        """
        with self.snapshot():
            return self._load_skill(name)

    def _load_skill(self, name: str, *, for_context: bool = False) -> str | None:
        loaded = self._load_document(name)
        if loaded is None:
            return None
        _resolved, entry, content, cached_doc = loaded
        if for_context:
            content = cached_doc.stripped_content if cached_doc is not None else self._strip_frontmatter(content)
            path = Path(entry["path"])
            record_source(path, content)
            if entry["source"] in {"project", "shared"}:
                content = f"Skill directory: `{path.parent}`\n\n{content}"
        return content

    def load_skills_for_context(self, skill_names: list[str]) -> str:
        """
        Load specific skills for inclusion in agent context.

        Args:
            skill_names: List of skill names to load.

        Returns:
            Formatted skills content.
        """
        with self.snapshot():
            parts = [
                f"### Skill: {name}\n\n{content}"
                for name in skill_names
                if (content := self._load_skill(name, for_context=True))
            ]
        return "\n\n---\n\n".join(parts)

    def get_explicitly_invoked_skills(self, text: str, *, exclude: Collection[str] = ()) -> list[str]:
        """Resolve ``$skill-name`` references to enabled, available skills."""
        references = list(_SKILL_REFERENCE.finditer(text))
        if not references:
            return []
        available = {
            entry["name"]
            for entry in self.list_skills(filter_unavailable=True, exclude=exclude)
        }
        aliases = self._skill_aliases()
        invoked: list[str] = []
        for match in references:
            requested = match.group(1)
            name = requested if requested in available else aliases.get(requested, requested)
            if name in available and name not in invoked:
                invoked.append(name)
        return invoked

    def build_explicit_skill_runtime_context(
        self,
        text: str,
        *,
        exclude: Collection[str] = (),
    ) -> RuntimeContextBlock | None:
        """Load non-always skills explicitly invoked by the current message."""
        with self.snapshot():
            return self._build_explicit_skill_runtime_context(text, exclude)

    def _build_explicit_skill_runtime_context(
        self, text: str, exclude: Collection[str],
    ) -> RuntimeContextBlock | None:
        skill_names = self.get_explicitly_invoked_skills(text, exclude=exclude)
        if not skill_names:
            return None
        always_active = set(self.get_always_skills(exclude=exclude))
        skill_names = [name for name in skill_names if name not in always_active]
        content = self.load_skills_for_context(skill_names)
        if not content:
            return None
        return RuntimeContextBlock(
            source="explicit_skills",
            content=(
                "[Active Skills — instructions for this user turn]\n"
                f"{content}\n"
                "[/Active Skills]"
            ),
        )

    def build_skills_summary(self, exclude: set[str] | None = None, *, workspace: Path | None = None) -> str:
        """Describe available skills and where to read them from the selected project."""
        with self.snapshot(workspace):
            return self._build_skills_summary(exclude)

    def _build_skills_summary(self, exclude: set[str] | None) -> str:
        all_skills = self.list_skills(filter_unavailable=True, exclude=exclude or ())
        if not all_skills:
            return ""

        if self.project_workspace == self.workspace:
            use_relative_roots = True
        else:
            agent_workspace = _resolve_dir_cached(self.workspace)
            project_workspace = _resolve_dir_cached(self.project_workspace)
            use_relative_roots = project_workspace == agent_workspace
        sections: list[str] = []
        for source in self._resolve_sources():
            root = source.root
            entries = [entry for entry in all_skills if entry["source"] == source.key]
            if not entries:
                continue

            # Directory tools need the real built-in root; only read_file resolves
            # workspace-relative skills/<name>/... aliases to bundled resources.
            if use_relative_roots and source.key in {"workspace", "plugin"}:
                display_root = root.relative_to(self.workspace)
            else:
                snapshot = self._snapshot.get()
                display_root = _resolve_dir_cached(
                    root, snapshot.root_sigs.get(source.key) if snapshot is not None else None,
                )
            root_prefix = f"{os.fspath(root)}{os.sep}"
            lines = [f"### {source.label} (`{display_root}`)"]
            for entry in entries:
                skill_name = entry["name"]
                entry_path_str = entry["path"]
                entry_path = Path(entry_path_str)
                record_source(entry_path, "", loaded=False)
                desc = self.get_skill_description(skill_name)
                if source.key != "plugin" and entry_path_str == f"{root_prefix}{skill_name}{os.sep}SKILL.md":
                    relative_path = f"{skill_name}/SKILL.md"
                else:
                    relative_path = entry_path.relative_to(root).as_posix()
                lines.append(f"- **{skill_name}** — {desc}  `{relative_path}`")
            sections.append("\n".join(lines))
        return "\n\n".join(sections)

    @staticmethod
    def _requirement_lists(skill_meta: dict[str, Any]) -> tuple[list[str], list[str]]:
        """Return (bins, env) lists from skill metadata, tolerating null/wrong shapes."""
        return _extract_requirement_lists(skill_meta)

    def _get_missing_requirements(self, skill_meta: dict[str, Any]) -> str:
        required_bins, required_env_vars = self._requirement_lists(skill_meta)
        return ", ".join(
            [f"CLI: {command_name}" for command_name in required_bins if not self._binary_available(command_name)]
            + [f"ENV: {env_name}" for env_name in required_env_vars if not os.environ.get(env_name)]
        )

    def get_skill_availability(self, name: str) -> tuple[bool, str]:
        """Return whether a skill can run and why not when it cannot."""
        with self.snapshot():
            meta = self._get_skill_meta(name)
            available = self._check_requirements(meta)
            return available, "" if available else self._get_missing_requirements(meta)

    def get_skill_requirements(self, name: str) -> dict[str, list[str]]:
        """Return explicit command/env requirements and currently missing entries."""
        with self.snapshot():
            bins, env = self._requirement_lists(self._get_skill_meta(name))
            return {
                "bins": bins,
                "env": env,
                "missing_bins": [value for value in bins if not self._binary_available(value)],
                "missing_env": [value for value in env if not os.environ.get(value)],
            }

    def get_skill_description(self, name: str) -> str:
        """Get the description of a skill from its frontmatter."""
        with self.snapshot():
            loaded = self._load_document(name)
            if loaded is not None:
                _resolved, _entry, _content, cached_doc = loaded
                if cached_doc is not None:
                    return cached_doc.description or name
            meta = self.get_skill_metadata(name)
            description = meta.get("description") if meta else None
            if isinstance(description, str) and description:
                return description
            return name

    def _strip_frontmatter(self, content: str) -> str:
        return _strip_frontmatter_text(content)

    def _parse_nanobot_metadata(self, raw: object) -> dict[str, Any]:
        return _parse_nanobot_meta_payload(raw)

    def _check_requirements(self, skill_meta: dict[str, Any]) -> bool:
        required_bins, required_env_vars = self._requirement_lists(skill_meta)
        return all(self._binary_available(cmd) for cmd in required_bins) and all(
            os.environ.get(var) for var in required_env_vars
        )

    def _skill_available(self, name: str) -> bool:
        loaded = self._load_document(name)
        if loaded is not None:
            _resolved, _entry, _content, cached_doc = loaded
            if cached_doc is not None:
                return all(self._binary_available(cmd) for cmd in cached_doc.required_bins) and all(
                    os.environ.get(var) for var in cached_doc.required_env
                )
        return self._check_requirements(self._get_skill_meta(name))

    def _is_always_skill(self, name: str) -> bool:
        loaded = self._load_document(name)
        if loaded is not None:
            _resolved, _entry, _content, cached_doc = loaded
            if cached_doc is not None:
                return cached_doc.always
        meta = self.get_skill_metadata(name) or {}
        return bool(self._parse_nanobot_metadata(meta.get("metadata")).get("always") or meta.get("always"))

    def _binary_available(self, command: str) -> bool:
        snapshot = self._snapshot.get()
        if snapshot is not None and command in snapshot.binaries:
            return snapshot.binaries[command]
        which_fn = shutil.which
        path_env = os.environ.get("PATH", "")
        pathext_env = os.environ.get("PATHEXT", "")
        now = time.monotonic()
        cache_key: tuple[object, str, str, str] | None
        try:
            hash(which_fn)
        except TypeError:
            cache_key = None
        else:
            cache_key = (which_fn, command, path_env, pathext_env)
        if cache_key is not None:
            cached = _lru_get(_BINARY_CACHE, cache_key)
            if cached is not None and now < cached[1]:
                available = cached[0]
                if snapshot is not None:
                    snapshot.binaries[command] = available
                return available
        available = which_fn(command) is not None
        if cache_key is not None:
            _lru_set(
                _BINARY_CACHE,
                cache_key,
                (available, now + _BINARY_CACHE_TTL_SECONDS),
                _BINARY_CACHE_MAX_SIZE,
            )
        if snapshot is not None:
            snapshot.binaries[command] = available
        return available

    def _get_skill_meta(self, name: str) -> dict[str, Any]:
        with self.snapshot():
            loaded = self._load_document(name)
            if loaded is not None:
                _resolved, _entry, _content, cached_doc = loaded
                if cached_doc is not None:
                    return cached_doc.nanobot_meta
            raw_meta = self.get_skill_metadata(name) or {}
            return self._parse_nanobot_metadata(raw_meta.get("metadata"))

    def get_always_skills(self, *, exclude: Collection[str] = ()) -> list[str]:
        """Get skills marked as always=true that meet requirements."""
        with self.snapshot():
            return self._get_always_skills(exclude)

    def _get_always_skills(self, exclude: Collection[str]) -> list[str]:
        return [
            entry["name"]
            for entry in self.list_skills(filter_unavailable=True, exclude=exclude)
            if self._is_always_skill(entry["name"])
        ]

    def get_skill_metadata(self, name: str) -> dict[str, object] | None:
        """
        Get metadata from a skill's frontmatter.

        Args:
            name: Skill name.

        Returns:
            Metadata dict or None.
        """
        with self.snapshot():
            snapshot = self._snapshot.get()
            assert snapshot is not None
            if name in snapshot.metadata:
                meta = snapshot.metadata[name]
                return dict(meta) if meta is not None else None
            loaded = self._load_document(name)
            if loaded is None:
                snapshot.metadata[name] = None
                return None
            resolved, _entry, content, cached_doc = loaded
            if cached_doc is not None:
                meta = cached_doc.metadata
            elif resolved in snapshot.metadata:
                meta = snapshot.metadata[resolved]
            else:
                meta = parse_skill_metadata(content)
                snapshot.metadata[resolved] = meta
            snapshot.metadata[name] = meta
            return dict(meta) if meta is not None else None


_DEFAULT_ORDERED_SOURCES = ordered_sources
