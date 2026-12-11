import json
import os
import shutil
import time
from collections.abc import Callable, Collection, Iterator
from copy import deepcopy
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal, NamedTuple, cast

from loguru import logger

from nanobot.agent.skill_metadata import parse_skill_metadata, valid_skill_metadata
from nanobot.security import workspace_policy
from nanobot.security.workspace_policy import (
    WorkspaceBoundaryError,
    is_path_within,
    require_link_free_within,
)

_BINARY_CACHE_TTL_SECONDS = 30


@lru_cache(maxsize=256)
def _which(which: Callable[[str], str | None], command: str, path: str | None, pathext: str | None, epoch: int) -> bool:
    return which(command) is not None


def binary_available(command: str) -> bool:
    epoch = int(time.monotonic() // _BINARY_CACHE_TTL_SECONDS)
    return _which(shutil.which, command, os.getenv("PATH"), os.getenv("PATHEXT"), epoch)


def nanobot_metadata(raw: object) -> dict[str, Any]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except (ValueError, RecursionError):
            return {}
    if not isinstance(raw, dict):
        return {}
    data = cast(dict[str, Any], raw)
    payload = data.get("nanobot", data.get("openclaw", {}))
    return cast(dict[str, Any], payload) if isinstance(payload, dict) else {}


@lru_cache(maxsize=256)
def _document(path: Path, root: Path | None, version: tuple[int, ...]) -> tuple[str, dict[str, object] | None]:
    content = workspace_policy.read_confined_text(path, root) if root is not None else path.read_text(encoding="utf-8")
    metadata = parse_skill_metadata(content)
    if metadata and nanobot_metadata(metadata.get("metadata")).get("requires"):
        _which.cache_clear()
    return content, metadata


def read_document(path: Path, root: Path | None) -> tuple[str, dict[str, object] | None]:
    if root is not None:
        require_link_free_within(path, root, allow_missing=False)
    st = path.stat()
    content, metadata = _document(path, root, (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size))
    return content, deepcopy(metadata)


def clear_caches() -> None:
    _document.cache_clear()
    _which.cache_clear()


class SkillCandidate(NamedTuple):
    name: str
    path: Path
    content: str | None = None
    metadata: dict[str, object] | None = None


@dataclass(frozen=True, slots=True)
class SkillSource:
    key: Literal["project", "workspace", "shared", "plugin", "builtin"]
    label: str
    root: Path

    def candidates(self, *, skip: Collection[str]) -> Iterator[SkillCandidate]:
        if self.key == "plugin":
            from nanobot.agent.plugins import enabled_agent_plugin_skill_documents

            for doc in enabled_agent_plugin_skill_documents(self.root.parent):
                if doc.name not in skip:
                    yield SkillCandidate(doc.name, doc.path, doc.content, doc.metadata)
            return

        standard = self.key in {"project", "shared"}
        confined = self.key in {"project", "workspace", "shared"}
        try:
            children = sorted(self.root.iterdir())
        except (FileNotFoundError, NotADirectoryError):
            return
        except (OSError, RuntimeError) as exc:
            logger.warning("Cannot scan skills in {}: {}", self.root, exc)
            return
        for package in children:
            if package.name in skip:
                continue
            path = package / "SKILL.md"
            try:
                if not path.is_file():
                    continue
                if confined:
                    require_link_free_within(path, self.root, allow_missing=False)
                    target = path.resolve(strict=True)
                    if not is_path_within(target, self.root):
                        logger.warning("Ignoring skill outside {}: {}", self.root, path)
                        continue
                if not standard:
                    yield SkillCandidate(package.name, path)
                    continue
                content, metadata = read_document(path, self.root)
                if metadata is None or not valid_skill_metadata(metadata, package.name):
                    logger.warning("Ignoring skill with invalid name or description: {}", path)
                    continue
                yield SkillCandidate(package.name, path, content, metadata)
            except WorkspaceBoundaryError:
                logger.warning("Ignoring skill outside {}: {}", self.root, path)
            except (OSError, UnicodeError, RuntimeError) as exc:
                logger.warning("Cannot load skill {}: {}", path, exc)


def _is_confined_subdir(subdir: Path, root: Path) -> bool:
    if not is_path_within(subdir, root):
        return False
    try:
        require_link_free_within(subdir, root, allow_missing=True)
    except WorkspaceBoundaryError:
        return False
    return True


def ordered_sources(
    project: Path, workspace: Path, shared: Path, builtin: Path, *, installed_only: bool,
) -> Iterator[SkillSource]:
    project_skills = project / ".agents" / "skills"
    if not installed_only and _is_confined_subdir(project_skills, project):
        yield SkillSource("project", "Project skills", project_skills)
    workspace_skills = workspace / "skills"
    if _is_confined_subdir(workspace_skills, workspace):
        yield SkillSource("workspace", "Workspace skills", workspace_skills)
    if not installed_only:
        yield SkillSource("shared", "Shared skills", shared)
    yield SkillSource("plugin", "Agent Plugin skills", workspace / "plugins")
    yield SkillSource("builtin", "Built-in skills", builtin)
