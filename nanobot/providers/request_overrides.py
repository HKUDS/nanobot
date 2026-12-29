from copy import deepcopy

from nanobot.config.schema import ModelPresetConfig, ProviderConfig, RequestOverrides


def isolate_request_overrides(candidate: ModelPresetConfig, *, previous_provider: str | None,
    provider: str | None) -> ModelPresetConfig:
    return candidate if previous_provider is not None and previous_provider == provider else candidate.model_copy(update={'extra_headers': None, 'extra_query': None, 'extra_body': None, 'codex_fast_mode': None})

def request_override_fields(backend: str) -> tuple[str, ...]:
    return ('extra_headers', 'extra_query', 'extra_body') if backend in {'openai_compat', 'anthropic'} else ('extra_body',) if backend in {'openai_codex', 'xai_grok', 'bedrock'} else ()

def apply_request_overrides(connection: ProviderConfig | None, overrides: RequestOverrides) -> ProviderConfig | None:
    if not any((overrides.extra_headers, overrides.extra_query, overrides.extra_body)):
        return connection.model_copy(deep=True) if connection is not None else None
    result = connection.model_copy(deep=True) if connection is not None else ProviderConfig()
    for field in ("extra_headers", "extra_query", "extra_body"):
        if not (values := getattr(overrides, field)):
            continue
        merged = dict(getattr(result, field) or {})
        if field == "extra_headers":
            names = {key.lower() for key in values}
            merged = {key: value for key, value in merged.items() if key.lower() not in names}
        merged.update(deepcopy(values))
        setattr(result, field, merged)
    return result
