"""Named agents owned by one default agent workspace."""

from __future__ import annotations

from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any
from uuid import uuid4

from filelock import FileLock
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationInfo,
    field_validator,
)

from nanobot.utils.atomic_file import atomic_write_text, read_atomic_bytes

_MAX_BYTES = 4 * 1024 * 1024
_DisabledName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]


class AgentProfile(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True, hide_input_in_errors=True)

    id: str = Field(pattern=r"^(default|[0-9a-f]{32})$")
    name: str = Field(min_length=1, max_length=64)
    description: str = Field(default="", max_length=2048)
    instructions: str = Field(default="", max_length=32768)
    workspace: str | None = Field(default=None, max_length=4096)
    model_preset: str | None = Field(default=None, max_length=256)
    archived: bool = False
    disabled_tools: tuple[_DisabledName, ...] = Field(default=(), strict=False)
    disabled_skills: tuple[_DisabledName, ...] = Field(default=(), strict=False)
    allow_remote: bool = False
    share_user: bool = False

    @field_validator("name")
    @classmethod
    def _mention_name(cls, value: str) -> str:
        if not value.isprintable() or any(c.isspace() or c in "@[]" for c in value):
            raise ValueError("Agent name cannot contain whitespace, @ or brackets")
        return value

    @field_validator("workspace", "model_preset")
    @classmethod
    def _optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if "\0" in value:
            raise ValueError("Invalid character")
        return value.strip() or None

    @field_validator("workspace")
    @classmethod
    def _project(cls, value: str | None, info: ValidationInfo) -> str | None:
        if not value:
            return None
        # Check availability only on assignment. An offline project must remain editable.
        if info.context == "assign_workspace":
            try:
                path = Path(value).expanduser()
                if not path.is_absolute() or not path.is_dir():
                    raise ValueError("Workspace must be an existing absolute directory")
                return str(path.resolve())
            except (OSError, RuntimeError) as exc:
                raise ValueError("Invalid workspace") from exc
        if not Path(value).is_absolute():
            raise ValueError("Workspace must be an absolute path")
        return value

    @field_validator("disabled_tools", "disabled_skills")
    @classmethod
    def _disabled_names(cls, names: tuple[str, ...]) -> tuple[str, ...]:
        if any(not name.isprintable() for name in names):
            raise ValueError("Invalid tool or skill name")
        return tuple(dict.fromkeys(names))

    def payload(self) -> dict[str, Any]:
        return self.model_dump(mode="json")


_BUILTIN = AgentProfile(id="default", name="nanobot")


class _RegistryFile(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)

    default_id: str
    agents: list[AgentProfile]

    def check(self) -> None:
        # Both names and ids are valid mentions. Reserve archived names for restoration.
        taken = {_BUILTIN.name, _BUILTIN.id}
        for agent in self.agents:
            name = agent.name.casefold()
            if name in taken or agent.id in taken or name == agent.id:
                raise ValueError("Agent name or id already in use")
            taken.update((name, agent.id))
        if not any(a.id == self.default_id and not a.archived for a in self.agents):
            self.default_id = _BUILTIN.id

    def get(self, agent_id: str) -> AgentProfile:
        if agent_id == _BUILTIN.id:
            return _BUILTIN
        for agent in self.agents:
            if agent.id == agent_id:
                return agent
        raise ValueError("Unknown agent id")


class AgentRegistry:
    def __init__(self, workspace: Path) -> None:
        self._workspace = workspace.expanduser().resolve()
        self._root = self._workspace / ".nanobot" / "agents"
        self._path = self._root / "registry.json"

    @staticmethod
    def _controlled(path: Path) -> Path:
        try:
            if path.resolve() != path:
                raise ValueError("Agent storage must not use symlinks")
        except (OSError, RuntimeError) as exc:
            raise ValueError("Invalid agent storage path") from exc
        return path

    def _read(self) -> _RegistryFile:
        try:
            raw = read_atomic_bytes(self._controlled(self._path), max_bytes=_MAX_BYTES + 1)
        except FileNotFoundError:
            return _RegistryFile(default_id=_BUILTIN.id, agents=[])
        except OSError as exc:
            raise ValueError("Cannot read agent registry") from exc
        if len(raw) > _MAX_BYTES:
            raise ValueError("Agent registry too large")
        state = _RegistryFile.model_validate_json(raw)
        state.check()
        return state

    @contextmanager
    def _edit(self, *, create: bool = False) -> Generator[_RegistryFile, None, None]:
        try:
            if not create and not self._path.exists():
                raise ValueError("Unknown agent id")
            lock = self._controlled(self._root / "registry.lock")
            self._root.mkdir(mode=0o700, parents=True, exist_ok=True)
            with FileLock(lock, timeout=2):
                state = self._read()
                yield state
                state.check()
                content = state.model_dump_json() + "\n"
                if len(content.encode()) > _MAX_BYTES:
                    raise ValueError("Agent registry too large")
                atomic_write_text(self._path, content)
        except OSError as exc:
            raise ValueError("Cannot write agent registry") from exc

    def get(self, id: str) -> AgentProfile:
        return _BUILTIN if id == _BUILTIN.id else self._read().get(id)

    def resolve(self, name_or_id: str) -> AgentProfile:
        name = name_or_id.casefold()
        for agent in self.list():
            if agent.id == name_or_id or agent.name.casefold() == name:
                return agent
        raise ValueError("Unknown or archived agent")

    def list(self, *, include_archived: bool = False) -> list[AgentProfile]:
        agents = self._read().agents
        return [_BUILTIN, *(a for a in agents if include_archived or not a.archived)]

    def save(self, data: dict[str, Any]) -> AgentProfile:
        if data.get("id") == _BUILTIN.id:
            raise ValueError("The built-in agent cannot be modified")
        context = "assign_workspace" if "workspace" in data else None
        if "id" not in data:
            agent = AgentProfile.model_validate({**data, "id": uuid4().hex}, context=context)
            with self._edit(create=True) as state:
                state.agents.append(agent)
        else:
            with self._edit() as state:
                previous = state.get(data["id"])
                agent = AgentProfile.model_validate({**previous.payload(), **data}, context=context)
                state.agents[state.agents.index(previous)] = agent
        return agent

    @property
    def default_id(self) -> str:
        return self._read().default_id

    def set_default(self, agent_id: str) -> None:
        if agent_id == self.default_id:
            return
        with self._edit() as state:
            if state.get(agent_id).archived:
                raise ValueError("Cannot select an archived agent")
            state.default_id = agent_id

    def home(self, agent_id: str) -> Path:
        agent = self.get(agent_id)
        if agent.id == _BUILTIN.id:
            return self._workspace
        return self._controlled(self._root / agent.id)

    def remember(self, agent_id: str, note: str) -> None:
        path = self.home(agent_id) / "memory" / "MEMORY.md"
        if len(note) > 2048:
            raise ValueError("Memory note is too long")
        if path.resolve() != path:
            raise ValueError("Agent memory must not use symlinks")
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as file:
            file.write(f"\n- {note.strip()}\n")
