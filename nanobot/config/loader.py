import json
import os
import re
import threading
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, TypeVar, cast, overload

from pydantic import BaseModel, ValidationError
from pydantic_settings import SettingsError

from nanobot.config.errors import ConfigIssue, ConfigLoadError, validation_issues
from nanobot.config.home import get_home_path
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import Config
from nanobot.utils.file_io import write_text_atomic

_current_config_path: Path | None = None
_CONFIG_CACHE_LOCK = threading.Lock()
_CONFIG_CACHE_MAX = 8
_CONFIG_CACHE: dict[
    tuple[str, int, int, int, tuple[tuple[str, str], ...]],
    Config,
] = {}


def _nanobot_env_fingerprint() -> tuple[tuple[str, str], ...]:
    return tuple(sorted((k, v) for k, v in os.environ.items() if k.startswith("NANOBOT_")))


def _as_config_object(value: object) -> dict[str, Any] | None:
    return cast(dict[str, Any], value) if isinstance(value, dict) else None


def set_config_path(path: Path | None) -> Path | None:
    global _current_config_path
    previous, _current_config_path = _current_config_path, path
    return previous


def get_config_path() -> Path:
    if _current_config_path:
        return _current_config_path
    return get_home_path() / "config.json"


def load_config(config_path: Path | None = None) -> Config:
    return _load_config(config_path or get_config_path(), Config)[0]


def load_config_for_setup(config_path: Path | None = None) -> tuple[Config, bool]:
    return _load_config(config_path or get_config_path(), Config.for_new_profile)


def _load_config(path: Path, if_missing: Callable[[], Config]) -> tuple[Config, bool]:
    try:
        stat = path.stat()
        cache_key = (
            str(path),
            stat.st_ino,
            stat.st_mtime_ns,
            stat.st_size,
            _nanobot_env_fingerprint(),
        )
        with _CONFIG_CACHE_LOCK:
            cached = _CONFIG_CACHE.get(cache_key)
        if cached is not None:
            clone = cached.model_copy(deep=True)
            clone.bind_source_path(path)
            return clone, False
        with path.open(encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        try:
            config = if_missing()
        except SettingsError as exc:
            raise ConfigLoadError(
                path,
                kind="invalid_schema",
                summary=(
                    "Environment-based configuration could not be parsed. "
                    "Check that complex NANOBOT_* values use valid JSON."
                ),
            ) from exc
        except ValidationError as exc:
            raise ConfigLoadError(
                path,
                kind="invalid_schema",
                summary="Environment-based configuration is invalid.",
                issues=validation_issues(exc),
            ) from exc
        config.bind_source_path(path)
        return config, True
    except json.JSONDecodeError as exc:
        raise ConfigLoadError(
            path,
            kind="invalid_json",
            summary=(
                f"JSON syntax error at line {exc.lineno}, column {exc.colno}: "
                f"{_sentence(exc.msg)}"
            ),
        ) from exc
    except UnicodeDecodeError as exc:
        raise ConfigLoadError(
            path,
            kind="io_error",
            summary="The file is not valid UTF-8.",
        ) from exc
    except OSError as exc:
        detail = exc.strerror or type(exc).__name__
        raise ConfigLoadError(
            path,
            kind="io_error",
            summary=f"Unable to read the file: {_sentence(detail)}",
        ) from exc

    if not isinstance(data, dict):
        root_type = type(data).__name__
        raise ConfigLoadError(
            path,
            kind="invalid_root",
            summary="The top level of config.json must be a JSON object.",
            issues=(
                ConfigIssue(
                    path=(),
                    message=f"Expected an object, but found {root_type}.",
                ),
            ),
        )

    data = _migrate_config(cast(dict[str, Any], data))
    try:
        config = Config.model_validate(data)
    except ValidationError as exc:
        issues = validation_issues(exc)
        raise ConfigLoadError(
            path,
            kind="invalid_schema",
            summary=f"Found {len(issues)} invalid setting(s).",
            issues=issues,
        ) from exc

    config.bind_source_path(path)
    with _CONFIG_CACHE_LOCK:
        if len(_CONFIG_CACHE) >= _CONFIG_CACHE_MAX:
            _CONFIG_CACHE.pop(next(iter(_CONFIG_CACHE)))
        _CONFIG_CACHE[cache_key] = config.model_copy(deep=True)
    return config, False


def read_legacy_heartbeat_enabled(path: Path) -> object:
    if not path.is_file():
        return None
    data = _as_config_object(json.loads(path.read_text(encoding="utf-8"))) or {}
    gateway = _as_config_object(data.get("gateway")) or {}
    heartbeat = _as_config_object(gateway.get("heartbeat")) or {}
    return heartbeat.get("enabled")


def save_config(config: Config, config_path: Path | None = None) -> None:
    path = config_path or get_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)

    data = config_persistence_data(config)
    try:
        enabled = read_legacy_heartbeat_enabled(path)
    except ValueError:
        enabled = None
    if enabled is not None:
        data["gateway"]["heartbeat"] = {"enabled": enabled}

    write_text_atomic(path, json.dumps(data, indent=2, ensure_ascii=False))


def config_persistence_data(config: Config) -> dict[str, Any]:
    data = config.model_dump(mode="json", by_alias=True)
    for alias, provider in (
        ("openaiCodex", config.providers.openai_codex),
        ("xaiGrok", config.providers.xai_grok),
    ):
        settings = provider.model_dump(
            mode="json",
            by_alias=True,
            include={"use_proxy", "extra_body"},
            exclude_none=True,
            exclude_unset=True,
        )
        if settings:
            data.setdefault("providers", {})[alias] = settings
    return data


def merge_missing_defaults(existing: object, defaults: object) -> object:
    if not isinstance(existing, dict) or not isinstance(defaults, dict):
        return cast(object, existing)

    existing_dict = cast(dict[str, object], existing)
    defaults_dict = cast(dict[str, object], defaults)
    merged = dict(existing_dict)
    for key, value in defaults_dict.items():
        if key not in merged:
            merged[key] = value
        else:
            merged[key] = merge_missing_defaults(merged[key], value)
    return merged


_ENV_REF_PATTERN = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
_ConfigValue = TypeVar("_ConfigValue")


def resolve_config_env_vars(
    config: _ConfigValue,
    *,
    config_path: Path | None = None,
) -> _ConfigValue:
    missing = tuple(_missing_env_issues(config))
    if missing:
        raise ConfigLoadError(
            config_path or get_config_path(),
            kind="missing_env",
            summary=f"Found {len(missing)} missing environment variable reference(s).",
            issues=missing,
        )
    return _resolve_in_place(config)


def resolve_ssrf_whitelist(
    config: Config,
    *,
    config_path: Path | None = None,
) -> list[str]:
    """Resolve network policy references without requiring unrelated credentials."""
    missing = tuple(_missing_env_issues(config.tools.ssrf_whitelist, ("tools", "ssrfWhitelist")))
    if missing:
        raise ConfigLoadError(
            config_path or get_config_path(),
            kind="missing_env",
            summary=f"Found {len(missing)} missing environment variable reference(s).",
            issues=missing,
        )
    return _resolve_in_place(config.tools.ssrf_whitelist)


@overload
def resolve_env_refs(value: str) -> str: ...


@overload
def resolve_env_refs(value: object) -> object: ...


def resolve_env_refs(value: object) -> object:
    if not isinstance(value, str):
        return value
    names = _ENV_REF_PATTERN.findall(value)
    if any(name not in os.environ for name in names):
        return ""
    return _ENV_REF_PATTERN.sub(lambda m: os.environ[m.group(1)], value)


def _resolve_in_place(obj: Any) -> Any:
    if isinstance(obj, NetworkConfig):
        proxy = obj.resolve_environment()
        return obj.model_copy(update={"proxy": proxy}) if proxy != obj.proxy else obj
    if isinstance(obj, str):
        new = _ENV_REF_PATTERN.sub(_env_replace, obj)
        return new if new != obj else obj
    if isinstance(obj, BaseModel):
        updates: dict[str, Any] = {}
        for name in type(obj).model_fields:
            old = getattr(obj, name)
            new = _resolve_in_place(old)
            if new is not old:
                updates[name] = new
        extras = obj.__pydantic_extra__
        new_extras = _resolve_in_place(extras) if extras else extras
        if not updates and new_extras is extras:
            return obj
        copy = obj.model_copy(update=updates)
        if new_extras is not extras:
            copy.__pydantic_extra__ = new_extras
        return copy
    if isinstance(obj, dict):
        object_dict = cast(dict[str, Any], obj)
        resolved = {key: _resolve_in_place(value) for key, value in object_dict.items()}
        return (
            resolved
            if any(resolved[key] is not object_dict[key] for key in object_dict)
            else cast(object, obj)
        )
    if isinstance(obj, list):
        object_list = cast(list[Any], obj)
        resolved = [_resolve_in_place(value) for value in object_list]
        return (
            resolved
            if any(new is not old for new, old in zip(resolved, object_list))
            else cast(object, obj)
        )
    return obj


def _config_children(obj: Any) -> Iterator[tuple[str | int, Any]]:
    if isinstance(obj, BaseModel):
        for name, field in type(obj).model_fields.items():
            yield field.serialization_alias or field.alias or name, getattr(obj, name)
        yield from (obj.__pydantic_extra__ or {}).items()
    elif isinstance(obj, dict):
        yield from cast(dict[str | int, Any], obj).items()
    elif isinstance(obj, list):
        yield from enumerate(cast(list[Any], obj))


def _missing_env_issues(
    obj: Any,
    path: tuple[str | int, ...] = (),
) -> Iterator[ConfigIssue]:
    if isinstance(obj, str):
        for name in dict.fromkeys(_ENV_REF_PATTERN.findall(obj)):
            if name not in os.environ:
                yield ConfigIssue(path=path, message=f"Environment variable '{name}' is not set.")
    else:
        for key, value in _config_children(obj):
            yield from _missing_env_issues(value, (*path, key))


def _env_replace(match: re.Match[str]) -> str:
    name = match.group(1)
    value = os.environ.get(name)
    if value is None:
        raise ValueError(
            f"Environment variable '{name}' referenced in config is not set"
        )
    return value


def _migrate_config(data: dict[str, Any]) -> dict[str, Any]:
    tools_value = data.get("tools", {})
    if not isinstance(tools_value, dict):
        return data
    tools = cast(dict[str, Any], tools_value)
    exec_cfg = _as_config_object(tools.get("exec", {}))
    if (
        exec_cfg is not None
        and "restrictToWorkspace" in exec_cfg
        and "restrictToWorkspace" not in tools
    ):
        tools["restrictToWorkspace"] = exec_cfg.pop("restrictToWorkspace")

    return data


def _sentence(message: str) -> str:
    message = message.strip()
    if message and message[-1] not in ".!?":
        message += "."
    return message
