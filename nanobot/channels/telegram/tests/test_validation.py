from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest

from nanobot.channels.telegram import validation as telegram_validation
from nanobot.channels.telegram.manifest import SETUP_SPEC
from nanobot.channels.telegram.topic_titles import generate_topic_title
from nanobot.channels.validation import validate_channel_config
from nanobot.config.loader import save_config
from nanobot.config.schema import Config
from nanobot.providers.base import LLMProvider, LLMResponse


def test_setup_spec_and_get_me_proxy_client_config(monkeypatch: pytest.MonkeyPatch) -> None:
    use_proxy = SETUP_SPEC.fields["useProxy"]
    assert use_proxy.kind == "bool"
    assert use_proxy.default is False
    assert "useProxy" not in SETUP_SPEC.simple_required_fields

    token = "123456:abcdefghijklmnopqrstuvwxyz"
    cases = [
        (
            "socks5://proxy-user:proxy-pass@127.0.0.1:1080",
            "socks5://proxy-user:proxy-pass@127.0.0.1:1080",
        ),
        (
            "127.0.0.1:7890",
            "http://127.0.0.1:7890",
        ),
    ]
    for raw_proxy, expected_proxy in cases:
        captured: dict[str, object] = {}

        class FakeResponse:
            def raise_for_status(self) -> None:
                return None

            def json(self) -> dict:
                return {"ok": True, "result": {"id": 42}}

        class FakeClient:
            def __init__(self, **kwargs) -> None:
                captured["kwargs"] = kwargs

            def __enter__(self):
                return self

            def __exit__(self, *_args) -> None:
                return None

            def get(self, url: str) -> FakeResponse:
                captured["url"] = url
                return FakeResponse()

        with monkeypatch.context() as mp:
            mp.setattr(telegram_validation.httpx, "Client", FakeClient)
            result = telegram_validation._get_me(token, raw_proxy)

        assert result["ok"] is True, raw_proxy
        assert captured["kwargs"] == {
            "timeout": 4.0,
            "proxy": expected_proxy,
            "trust_env": False,
        }
        assert captured["url"] == f"https://api.telegram.org/bot{token}/getMe"


def test_validate_telegram_token_and_http_error_handling(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bad_dir = tmp_path / "bad_token"
    bad_dir.mkdir()
    bad_config_path = bad_dir / "config.json"
    save_config(Config(), bad_config_path)
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", bad_config_path)
        result = validate_channel_config("telegram", {"channels.telegram.token": "not-a-token"})
    assert result["status"] == "invalid"
    assert result["can_enable"] is False
    assert result["missing_fields"] == []

    token = "123456:abcdefghijklmnopqrstuvwxyz"
    http_cases = [
        (401, "rejected", "invalid", False),
        (404, "rejected", "invalid", False),
        (503, "unavailable", "configured", True),
    ]
    for status_code, reason, expected_status, expected_can_enable in http_cases:
        case_dir = tmp_path / f"http_{status_code}"
        case_dir.mkdir()
        config_path = case_dir / "config.json"
        save_config(
            Config.model_validate({"channels": {"telegram": {"token": token}}}),
            config_path,
        )

        def raise_http_error(
            token_value: str,
            _proxy: str | None,
            *,
            _status: int = status_code,
            _reason: str = reason,
        ) -> dict:
            request = httpx.Request("GET", f"https://api.telegram.org/bot{token_value}/getMe")
            response = httpx.Response(_status, request=request)
            raise httpx.HTTPStatusError(_reason, request=request, response=response)

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader._current_config_path", config_path)
            mp.setattr(telegram_validation, "_get_me", raise_http_error)
            result = validate_channel_config("telegram", {"channels.telegram.token": ""})

        assert result["status"] == expected_status, status_code
        assert result["can_enable"] is expected_can_enable, status_code
        assert token not in str(result)
        assert any(
            f"HTTP {status_code}" in check.get("message", "") for check in result["checks"]
        )


def test_validate_telegram_proxy_success_and_env_ref_resolution(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    token = "123456:abcdefghijklmnopqrstuvwxyz"

    saved_dir = tmp_path / "saved_proxy"
    saved_dir.mkdir()
    saved_proxy = "socks5://proxy-user:proxy-pass@127.0.0.1:1080"
    saved_config = saved_dir / "config.json"
    save_config(
        Config.model_validate(
            {
                "network": {"proxy": saved_proxy},
                "channels": {"telegram": {"token": token, "useProxy": True}},
            }
        ),
        saved_config,
    )
    captured: dict[str, str | None] = {}

    def fake_get_me(token_value: str, proxy_value: str | None) -> dict:
        captured.update(token=token_value, proxy=proxy_value)
        return {"ok": True, "result": {"id": 42, "username": "working_bot"}}

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", saved_config)
        mp.setattr(telegram_validation, "_get_me", fake_get_me)
        result = validate_channel_config("telegram")

    assert result["status"] == "connected"
    assert captured == {"token": token, "proxy": saved_proxy}
    assert saved_proxy not in str(result)

    env_dir = tmp_path / "env_refs"
    env_dir.mkdir()
    token_ref = "${TELEGRAM_TOKEN_TEST}"
    proxy_ref = "${TELEGRAM_PROXY_TEST}"
    env_proxy = "http://proxy-user:proxy-pass@127.0.0.1:7890"
    env_config = env_dir / "config.json"
    save_config(
        Config.model_validate(
            {
                "network": {"proxy": proxy_ref},
                "channels": {"telegram": {"token": token_ref, "useProxy": True}},
            }
        ),
        env_config,
    )
    captured.clear()
    with monkeypatch.context() as mp:
        mp.setenv("TELEGRAM_TOKEN_TEST", token)
        mp.setenv("TELEGRAM_PROXY_TEST", env_proxy)
        mp.setattr("nanobot.config.loader._current_config_path", env_config)
        mp.setattr(telegram_validation, "_get_me", fake_get_me)
        result = validate_channel_config("telegram")

    assert result["status"] == "connected"
    assert captured == {"token": token, "proxy": env_proxy}
    assert token_ref not in str(result)
    assert token not in str(result)
    assert proxy_ref not in str(result)
    assert env_proxy not in str(result)

    opt_in_dir = tmp_path / "opt_in_new_token"
    opt_in_dir.mkdir()
    shared_proxy = "http://127.0.0.1:7890"
    opt_in_config = opt_in_dir / "config.json"
    save_config(Config.model_validate({"network": {"proxy": shared_proxy}}), opt_in_config)
    captured.clear()

    def fake_get_me_new(token_value: str, proxy_value: str | None) -> dict:
        captured.update(token=token_value, proxy=proxy_value)
        return {"ok": True, "result": {"id": 42, "username": "new_bot"}}

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", opt_in_config)
        mp.setattr(telegram_validation, "_get_me", fake_get_me_new)
        result = validate_channel_config(
            "telegram",
            {
                "channels.telegram.token": token,
                "channels.telegram.useProxy": True,
            },
        )

    assert result["status"] == "connected"
    assert captured == {"token": token, "proxy": shared_proxy}


def test_validate_telegram_proxy_failures_and_invalid_proxy_rejection(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    token = "123456:abcdefghijklmnopqrstuvwxyz"

    transport_dir = tmp_path / "proxy_transport"
    transport_dir.mkdir()
    proxy = "http://proxy-user:proxy-pass@127.0.0.1:7890"
    transport_config = transport_dir / "config.json"
    save_config(
        Config.model_validate(
            {
                "network": {"proxy": proxy},
                "channels": {"telegram": {"token": token, "useProxy": True}},
            }
        ),
        transport_config,
    )

    def raise_proxy_error(_token: str, _proxy: str | None) -> dict:
        raise httpx.ProxyError("proxy credentials rejected")

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader._current_config_path", transport_config)
        mp.setattr(telegram_validation, "_get_me", raise_proxy_error)
        result = validate_channel_config("telegram")

    assert result["status"] == "configured"
    assert result["can_enable"] is True
    assert proxy not in str(result)
    assert any(check["id"] == "proxy_connection" for check in result["checks"])

    unset_dir = tmp_path / "unset_proxy_ref"
    unset_dir.mkdir()
    proxy_ref = "${TELEGRAM_MISSING_PROXY_TEST}"
    unset_config = unset_dir / "config.json"
    save_config(
        Config.model_validate(
            {
                "network": {"proxy": proxy_ref},
                "channels": {"telegram": {"token": token, "useProxy": True}},
            }
        ),
        unset_config,
    )

    def fail_get_me(*_args) -> dict:
        pytest.fail("unresolved or invalid proxy must not call getMe")

    with monkeypatch.context() as mp:
        mp.delenv("TELEGRAM_MISSING_PROXY_TEST", raising=False)
        mp.setattr("nanobot.config.loader._current_config_path", unset_config)
        mp.setattr(telegram_validation, "_get_me", fail_get_me)
        result = validate_channel_config("telegram")

    assert result["status"] == "invalid"
    assert result["can_enable"] is False
    assert proxy_ref not in str(result)
    assert any(check["id"] == "network_proxy" for check in result["checks"])

    for idx, bad_proxy in enumerate(["http://[", "http://localhost:not-a-port"]):
        bad_dir = tmp_path / f"invalid_proxy_{idx}"
        bad_dir.mkdir()
        bad_config = bad_dir / "config.json"
        save_config(
            Config.model_validate({"network": {"proxy": "${NETWORK_PROXY_TEST}"}}),
            bad_config,
        )
        with monkeypatch.context() as mp:
            mp.setenv("NETWORK_PROXY_TEST", bad_proxy)
            mp.setattr("nanobot.config.loader._current_config_path", bad_config)
            mp.setattr(telegram_validation, "_get_me", fail_get_me)
            result = validate_channel_config(
                "telegram",
                {
                    "channels.telegram.token": token,
                    "channels.telegram.useProxy": True,
                },
            )

        assert result["status"] == "invalid", bad_proxy
        assert result["can_enable"] is False, bad_proxy
        assert bad_proxy not in str(result)
        assert any(check["id"] == "network_proxy" for check in result["checks"])


async def test_title_uses_supplied_model_and_only_the_first_message():
    provider = AsyncMock(spec=LLMProvider)
    provider.chat_stream_with_retry.return_value = LLMResponse(
        '<think>private</think>\n“Fix:  upload errors!”\nExtra commentary'
    )
    text = "Why does my upload fail?"
    title = await generate_topic_title(text, 32, provider=provider, model="active")

    assert title == "Fix upload errors"
    provider.chat_stream_with_retry.assert_awaited_once()
    kwargs = provider.chat_stream_with_retry.await_args.kwargs
    assert kwargs["model"] == "active"
    system, user = kwargs["messages"]
    assert system["role"] == "system" and "32" in system["content"]
    assert user == {"role": "user", "content": text}
    assert not kwargs.get("tools")


@pytest.mark.parametrize(("raw", "limit", "expected"), [
    ("Telegram bot setup", 14, "Telegram bot"),
    ("Telegram bot setup", 13, "Telegram bot"),
    ("Telegram bot setup", 12, "Telegram bot"),
    ("「自动生成话题标题。」", 4, "自动生成"),
    ("Bot 话题标题", 6, "Bot 话题"),
    ("Superlongword", 1, "S"),
    ("話" * 129, 128, "話" * 128),
    ("...！？", 48, None),
    ("<think>hidden", 48, None),
])
async def test_title_cleanup_and_word_boundaries(raw, limit, expected):
    provider = AsyncMock(spec=LLMProvider)
    provider.chat_stream_with_retry.return_value = LLMResponse(raw)
    assert await generate_topic_title("message", limit, provider=provider, model="m") == expected


@pytest.mark.parametrize(("text", "limit"), [(" \n ", 48), ("text", 0), ("text", 129)])
async def test_invalid_input_skips_provider(text, limit):
    provider = AsyncMock(spec=LLMProvider)
    assert await generate_topic_title(text, limit, provider=provider, model="m") is None
    provider.chat_stream_with_retry.assert_not_awaited()


async def test_provider_failures_are_not_titles_and_task_cancellation_propagates():
    provider = AsyncMock(spec=LLMProvider)
    provider.chat_stream_with_retry.side_effect = [
        LLMResponse("provider error details", finish_reason="error"),
        TimeoutError(),
        RuntimeError(),
        asyncio.CancelledError(),
    ]
    for _ in range(3):
        assert await generate_topic_title("text", 48, provider=provider, model="m") is None
    with pytest.raises(asyncio.CancelledError):
        await generate_topic_title("text", 48, provider=provider, model="m")
