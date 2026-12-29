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
_CONFIG_CACHE: dict[tuple[str, int, int, int, tuple[tuple[str, str], ...]], Config] = {}

def _as_config_object(value: object) -> dict[str, Any] | None:
    return cast(dict[str, Any], value) if isinstance(value, dict) else None

def set_config_path(path: Path | None) -> Path | None:
    global _current_config_path
    previous, _current_config_path = _current_config_path, path
    return previous

def get_config_path() -> Path: return _current_config_path or get_home_path() / "config.json"

def load_config(config_path: Path | None = None) -> Config:
    return _load_config(config_path or get_config_path(), Config)[0]

def load_config_for_setup(config_path: Path | None = None) -> tuple[Config, bool]:
    return _load_config(config_path or get_config_path(), Config.for_new_profile)

def _load_config(path: Path, if_missing: Callable[[], Config]) -> tuple[Config, bool]:
    try:
        stat = path.stat()
        cache_key = (str(path), stat.st_ino, stat.st_mtime_ns, stat.st_size, tuple(sorted(((k, v) for k, v in os.environ.items() if k.startswith('NANOBOT_')))))
        with _CONFIG_CACHE_LOCK:
            cached = _CONFIG_CACHE.get(cache_key)
        if cached is not None:
            clone = cached.model_copy(deep=True)
            clone.bind_source_path(path)
            _apply_ssrf_whitelist(clone)
            return clone, False
        with path.open(encoding="utf-8-sig") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        try:
            config = if_missing()
        except SettingsError as exc:
            raise ConfigLoadError(path, kind="invalid_schema",
                summary=("Environment-based configuration could not be parsed. " "Check that complex NANOBOT_* values use valid JSON.")) from exc
        except ValidationError as exc:
            raise ConfigLoadError(path, kind="invalid_schema", summary="Environment-based configuration is invalid.",
                issues=validation_issues(exc)) from exc
        config.bind_source_path(path)
        _apply_ssrf_whitelist(config)
        return config, True
    except json.JSONDecodeError as exc:
        raise ConfigLoadError(path, kind="invalid_json",
            summary=(f"JSON syntax error at line {exc.lineno}, column {exc.colno}: " f"{_sentence(exc.msg)}")) from exc
    except UnicodeDecodeError as exc:
        raise ConfigLoadError(path, kind="io_error", summary="The file is not valid UTF-8.") from exc
    except OSError as exc:
        detail = exc.strerror or type(exc).__name__
        raise ConfigLoadError(path, kind="io_error", summary=f"Unable to read the file: {_sentence(detail)}") from exc
    if not isinstance(data, dict):
        raise ConfigLoadError(path, kind="invalid_root",
            summary="The top level of config.json must be a JSON object.",
            issues=(ConfigIssue(path=(), message=f"Expected an object, but found {type(data).__name__}."),))
    raw_data = cast(dict[str, Any], data)
    if (isinstance((tools_value := raw_data.get("tools", {})), dict)
            and (exec_cfg := _as_config_object(cast(dict[str, Any], tools_value).get("exec", {}))) is not None
            and "restrictToWorkspace" in exec_cfg and "restrictToWorkspace" not in tools_value):
        cast(dict[str, Any], tools_value)["restrictToWorkspace"] = exec_cfg.pop("restrictToWorkspace")
    try:
        config = Config.model_validate(raw_data)
    except ValidationError as exc:
        issues = validation_issues(exc)
        raise ConfigLoadError(path, kind="invalid_schema",
            summary=f"Found {len(issues)} invalid setting(s).", issues=issues) from exc
    config.bind_source_path(path)
    _apply_ssrf_whitelist(config)
    with _CONFIG_CACHE_LOCK:
        if len(_CONFIG_CACHE) >= _CONFIG_CACHE_MAX:
            _CONFIG_CACHE.pop(next(iter(_CONFIG_CACHE)))
        _CONFIG_CACHE[cache_key] = config.model_copy(deep=True)
    return config, False

def _apply_ssrf_whitelist(config: Config) -> None:
    from nanobot.security.network import configure_ssrf_whitelist
    configure_ssrf_whitelist(config.tools.ssrf_whitelist)

def read_legacy_heartbeat_enabled(path: Path) -> object:
    if not path.is_file():
        return None
    data = _as_config_object(json.loads(path.read_text(encoding="utf-8-sig"))) or {}
    gateway = _as_config_object(data.get("gateway")) or {}
    return (_as_config_object(gateway.get('heartbeat')) or {}).get('enabled')

def save_config(config: Config, config_path: Path | None = None) -> None:
    path = config_path or get_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    data = config.model_dump(mode="json", by_alias=True)
    try:
        enabled = read_legacy_heartbeat_enabled(path)
    except ValueError:
        enabled = None
    if enabled is not None:
        data["gateway"]["heartbeat"] = {"enabled": enabled}
    for alias, provider in (("openaiCodex", config.providers.openai_codex), ("xaiGrok", config.providers.xai_grok)):
        if settings := provider.model_dump(mode='json', by_alias=True, include={'use_proxy', 'extra_body'}, exclude_none=True, exclude_unset=True):
            data.setdefault("providers", {})[alias] = settings
    write_text_atomic(path, json.dumps(data, indent=2, ensure_ascii=False))

def merge_missing_defaults(existing: object, defaults: object) -> object:
    if not isinstance(existing, dict) or not isinstance(defaults, dict):
        return cast(object, existing)
    existing_dict = cast(dict[str, object], existing)
    defaults_dict = cast(dict[str, object], defaults)
    merged = dict(existing_dict)
    for key, value in defaults_dict.items():
        merged[key] = value if key not in merged else merge_missing_defaults(merged[key], value)
    return merged
_ENV_REF_PATTERN = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
_ConfigValue = TypeVar("_ConfigValue")

def resolve_config_env_vars(config: _ConfigValue, *, config_path: Path | None = None) -> _ConfigValue:
    if missing := tuple(_missing_env_issues(config)):
        raise ConfigLoadError(config_path or get_config_path(), kind="missing_env",
            summary=f"Found {len(missing)} missing environment variable reference(s).", issues=missing)
    return _resolve_in_place(config)

@overload
def resolve_env_refs(value: str) -> str: ...

@overload
def resolve_env_refs(value: object) -> object: ...

def resolve_env_refs(value: object) -> object:
    if not isinstance(value, str):
        return value
    names = _ENV_REF_PATTERN.findall(value)
    return '' if any((name not in os.environ for name in names)) else _ENV_REF_PATTERN.sub(lambda m: os.environ[m.group(1)], value)

def _resolve_in_place(obj: Any) -> Any:
    if isinstance(obj, NetworkConfig):
        proxy = obj.resolve_environment()
        return obj.model_copy(update={"proxy": proxy}) if proxy != obj.proxy else obj
    if isinstance(obj, str):
        def replace_env(match: re.Match[str]) -> str:
            if (value := os.environ.get(name := match.group(1))) is None:
                raise ValueError(f"Environment variable '{name}' referenced in config is not set")
            return value
        return new if (new := _ENV_REF_PATTERN.sub(replace_env, obj)) != obj else obj
    if isinstance(obj, BaseModel):
        updates = {name: new for name in type(obj).model_fields if (new := _resolve_in_place(getattr(obj, name))) is not getattr(obj, name)}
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
        return resolved if any(resolved[k] is not object_dict[k] for k in object_dict) else cast(object, obj)
    if isinstance(obj, list):
        object_list = cast(list[Any], obj)
        resolved_list = [_resolve_in_place(value) for value in object_list]
        return resolved_list if any(a is not b for a, b in zip(resolved_list, object_list)) else cast(object, obj)
    return obj

def _missing_env_issues(obj: Any, path: tuple[str | int, ...] = ()) -> Iterator[ConfigIssue]:
    if isinstance(obj, str):
        for name in dict.fromkeys(_ENV_REF_PATTERN.findall(obj)):
            if name not in os.environ:
                yield ConfigIssue(path=path, message=f"Environment variable '{name}' is not set.")
    elif isinstance(obj, BaseModel):
        for name, field in type(obj).model_fields.items():
            yield from _missing_env_issues(getattr(obj, name), (*path, field.serialization_alias or field.alias or name))
        for key, value in (obj.__pydantic_extra__ or {}).items():
            yield from _missing_env_issues(value, (*path, key))
    elif isinstance(obj, dict):
        for key, value in cast(dict[str | int, Any], obj).items():
            yield from _missing_env_issues(value, (*path, key))
    elif isinstance(obj, list):
        for key, value in enumerate(cast(list[Any], obj)):
            yield from _missing_env_issues(value, (*path, key))

def _sentence(message: str) -> str: return f"{s}." if (s := message.strip()) and s[-1] not in ".!?" else s
