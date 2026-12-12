from __future__ import annotations

import json
import math
from dataclasses import dataclass
from typing import Any

HttpQuery = dict[str, list[str]]
_MISSING = object()


@dataclass(frozen=True, slots=True)
class MutationParams:
    """Original JSON fields, distinct from multi-valued HTTP query strings."""

    values: dict[str, Any]

    def __contains__(self, key: str) -> bool:
        return key in self.values


QueryParams = HttpQuery | MutationParams


@dataclass(frozen=True)
class SettingsRequest:
    """Transport-neutral input decoded by the settings route facade."""

    query: QueryParams
    payload: dict[str, Any] | None = None
    local_browser: bool = False


@dataclass(frozen=True)
class SettingsRouteResult:
    """Transport-neutral result returned by a settings domain handler."""

    payload: dict[str, Any] | None = None
    status: int = 200
    error: str | None = None
    decorate_restart: bool = False
    restart_reason: str | None = None
    restart_payload_key: str | None = None

    @classmethod
    def success(
        cls,
        payload: dict[str, Any],
        *,
        decorate_restart: bool = False,
        restart_reason: str | None = None,
        restart_payload_key: str | None = None,
    ) -> SettingsRouteResult:
        return cls(
            payload=payload,
            decorate_restart=decorate_restart,
            restart_reason=restart_reason,
            restart_payload_key=restart_payload_key,
        )

    @classmethod
    def failure(cls, status: int, error: str) -> SettingsRouteResult:
        return cls(status=status, error=error)


class WebUISettingsError(ValueError):
    """User-facing settings validation failure."""

    def __init__(self, message: str, *, status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


def _lookup(query: QueryParams, key: str) -> object:
    if isinstance(query, MutationParams):
        return query.values.get(key, _MISSING)
    values = query.get(key)
    return values[0] if values else _MISSING


def _lookup_alias(query: QueryParams, snake: str, camel: str) -> object:
    value = _lookup(query, snake)
    return _lookup(query, camel) if value is _MISSING else value


def has_parameter(query: QueryParams, key: str) -> bool:
    return _lookup(query, key) is not _MISSING


def parameter_value(query: QueryParams, key: str) -> Any:
    value = _lookup(query, key)
    return None if value is _MISSING else value


def parameter_value_alias(query: QueryParams, snake: str, camel: str) -> Any:
    value = _lookup_alias(query, snake, camel)
    return None if value is _MISSING else value


def parameter_json(query: QueryParams, key: str, default: Any = None) -> Any:
    value = parameter_value(query, key)
    if value is None or value == "":
        return default
    return json.loads(value) if isinstance(value, str) else value


def _coerce_text(value: object) -> str | None:
    if value is _MISSING:
        return None
    if value is None:
        # An explicit null has historically meant a blank scalar.
        return ""
    return value if isinstance(value, str) else None


def query_first(query: QueryParams, key: str) -> str | None:
    return _coerce_text(_lookup(query, key))


def query_first_alias(query: QueryParams, snake: str, camel: str) -> str | None:
    return _coerce_text(_lookup_alias(query, snake, camel))


def query_has_alias(query: QueryParams, snake: str, camel: str) -> bool:
    return snake in query or camel in query


def parse_bool(value: object, field: str) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"1", "true", "yes"}:
            return True
        if normalized in {"0", "false", "no"}:
            return False
    raise WebUISettingsError(f"{field} must be boolean")


def boolean_param(
    query: QueryParams,
    key: str,
    *,
    field: str | None = None,
) -> bool | None:
    value = _lookup(query, key)
    if value is _MISSING:
        return None
    return parse_bool(value, field or key)


def boolean_param_alias(
    query: QueryParams,
    snake: str,
    camel: str,
    *,
    field: str | None = None,
) -> bool | None:
    value = _lookup_alias(query, snake, camel)
    if value is _MISSING:
        return None
    return parse_bool(value, field or snake)


def flag_param(query: QueryParams, key: str, *, default: bool = False) -> bool:
    value = _lookup(query, key)
    if value is _MISSING or value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"1", "true", "yes"}:
            return True
        if normalized in {"0", "false", "no"}:
            return False
    return default


def parse_int(raw: object, field: str) -> int:
    if isinstance(raw, bool):
        raise WebUISettingsError(f"{field} must be an integer")
    if isinstance(raw, int):
        return raw
    if isinstance(raw, str):
        try:
            return int(raw)
        except ValueError:
            raise WebUISettingsError(f"{field} must be an integer") from None
    raise WebUISettingsError(f"{field} must be an integer")


def bounded_int(raw: object, field: str, minimum: int, maximum: int) -> int:
    value = parse_int(raw, field)
    if not minimum <= value <= maximum:
        raise WebUISettingsError(f"{field} must be between {minimum} and {maximum}")
    return value


def bounded_int_param(
    query: QueryParams,
    key: str,
    minimum: int,
    maximum: int,
    *,
    field: str | None = None,
) -> int | None:
    raw = _lookup(query, key)
    if raw is _MISSING:
        return None
    return bounded_int(raw, field or key, minimum, maximum)


def bounded_int_param_alias(
    query: QueryParams,
    snake: str,
    camel: str,
    minimum: int,
    maximum: int,
    *,
    field: str | None = None,
) -> int | None:
    raw = _lookup_alias(query, snake, camel)
    if raw is _MISSING:
        return None
    return bounded_int(raw, field or snake, minimum, maximum)


def positive_int_param_alias(
    query: QueryParams,
    snake: str,
    camel: str,
    *,
    field: str | None = None,
) -> int | None:
    raw = _lookup_alias(query, snake, camel)
    if raw is _MISSING:
        return None
    target_field = field or snake
    value = parse_int(raw, target_field)
    if value <= 0:
        raise WebUISettingsError(f"{target_field} must be greater than zero")
    return value


def bounded_float_param(
    query: QueryParams,
    key: str,
    minimum: float,
    maximum: float,
    *,
    field: str | None = None,
) -> float | None:
    raw = _lookup(query, key)
    if raw is _MISSING:
        return None
    target_field = field or key
    if isinstance(raw, bool):
        raise WebUISettingsError(f"{target_field} must be a number")
    if isinstance(raw, (int, float)):
        value = float(raw)
    elif isinstance(raw, str):
        try:
            value = float(raw)
        except ValueError:
            raise WebUISettingsError(f"{target_field} must be a number") from None
    else:
        raise WebUISettingsError(f"{target_field} must be a number")
    if not math.isfinite(value) or not minimum <= value <= maximum:
        raise WebUISettingsError(f"{target_field} must be between {minimum:g} and {maximum:g}")
    return value
