import asyncio
import sys
import threading
import types
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from nanobot.agent.tools.registry import is_tool_error_result
from nanobot.agent.tools.web import SEARCH_PROVIDER_OPTIONS, WebSearchTool
from nanobot.config.loader import resolve_config_env_vars
from nanobot.config.schema import Config, WebSearchConfig


def _tool(
    provider: str = "brave",
    api_key: str = "",
    base_url: str = "",
    user_agent: str | None = None,
    timeout: int = 30,
) -> WebSearchTool:
    return WebSearchTool(
        config=WebSearchConfig(
            provider=provider, api_key=api_key, base_url=base_url, timeout=timeout
        ),
        user_agent=user_agent,
    )


def _response(
    status: int = 200,
    json: dict | None = None,
) -> httpx.Response:
    """Build a mock httpx.Response with a dummy request attached."""
    r = httpx.Response(status, json=json)
    r._request = httpx.Request("GET", "https://mock")
    return r


def test_search_concurrency_flags(monkeypatch):
    ddg_tool = _tool(provider="duckduckgo")
    assert ddg_tool.exclusive is True
    assert ddg_tool.concurrency_safe is False

    brave_tool = _tool(provider="brave", api_key="brave-key")
    assert brave_tool.exclusive is False
    assert brave_tool.concurrency_safe is True

    no_key_cases = [
        ("BRAVE_API_KEY", True, False, "brave"),
        ("KEENABLE_API_KEY", False, True, "keenable"),
        ("SERPER_API_KEY", True, False, "serper"),
        ("ANYSEARCH_API_KEY", False, True, "anysearch"),
        ("DEEPSEEK_API_KEY", False, True, "deepseek"),
    ]
    for env_key, expected_exclusive, expected_safe, provider in no_key_cases:
        with monkeypatch.context() as mp:
            mp.delenv(env_key, raising=False)
            tool = _tool(provider=provider, api_key="")
            assert tool.exclusive is expected_exclusive, f"provider={provider}"
            assert tool.concurrency_safe is expected_safe, f"provider={provider}"


@pytest.mark.asyncio
async def test_brave_search_and_empty_provider_routing(monkeypatch):
    for count in (1, 1.0):
        with monkeypatch.context() as mp:
            async def mock_get(self, url, **kw):
                assert "brave" in url
                assert kw["headers"]["X-Subscription-Token"] == "brave-key"
                assert kw["headers"]["User-Agent"] == "nanobot-search-test"
                return _response(json={
                    "web": {
                        "results": [
                            {"title": "NanoBot", "url": "https://example.com", "description": "AI assistant"}
                        ]
                    }
                })

            mp.setattr(httpx.AsyncClient, "get", mock_get)
            tool = _tool(provider="brave", api_key="brave-key", user_agent="nanobot-search-test")
            result = await tool.execute(query="nanobot", count=count)
            assert "NanoBot" in result, f"count={count}"
            assert "https://example.com" in result, f"count={count}"

    # Empty provider with an API key routes to Brave
    with monkeypatch.context() as mp:
        async def mock_empty_get(self, url, **kw):
            assert "brave" in url
            return _response(json={"web": {"results": []}})

        mp.setattr(httpx.AsyncClient, "get", mock_empty_get)
        tool = _tool(provider="", api_key="test-key")
        result = await tool.execute(query="test")
        assert "No results" in result


@pytest.mark.asyncio
async def test_brave_search_rate_limit_retry_and_exhaustion(monkeypatch):
    # Retries rate limit once and recovers with clamped 1.0s backoff
    with monkeypatch.context() as mp:
        calls = {"n": 0}
        sleeps: list[float] = []

        async def mock_sleep(delay: float):
            sleeps.append(delay)

        async def mock_get(self, url, **kw):
            calls["n"] += 1
            if calls["n"] == 1:
                response = _response(status=429, json={"error": "rate limit"})
                response.headers["Retry-After"] = "3600"
                return response
            return _response(json={
                "web": {"results": [{"title": "Recovered", "url": "https://example.com", "description": "ok"}]}
            })

        mp.setattr("nanobot.agent.tools.web.asyncio.sleep", mock_sleep)
        mp.setattr(httpx.AsyncClient, "get", mock_get)

        result = await _tool(provider="brave", api_key="brave-key").execute(query="nanobot", count=1)
        assert calls["n"] == 2
        assert "Recovered" in result
        assert sleeps == [1.0]

    # Exhausting retry budget returns clear rate-limit guidance
    with monkeypatch.context() as mp:
        calls = {"n": 0}

        async def mock_sleep_noop(delay: float):
            return None

        async def mock_get_429(self, url, **kw):
            calls["n"] += 1
            return _response(status=429, json={"error": "rate limit"})

        mp.setattr("nanobot.agent.tools.web.asyncio.sleep", mock_sleep_noop)
        mp.setattr(httpx.AsyncClient, "get", mock_get_429)

        result = await _tool(provider="brave", api_key="brave-key").execute(query="nanobot", count=1)
        assert calls["n"] == 2
        assert "Brave search rate limited" in result
        assert "consecutive web_search" in result


@pytest.mark.asyncio
async def test_tavily_search(monkeypatch):
    async def mock_post(self, url, **kw):
        assert "tavily" in url
        assert kw["headers"]["Authorization"] == "Bearer tavily-key"
        assert kw["headers"]["User-Agent"] == "nanobot-search-test"
        return _response(json={
            "results": [{"title": "OpenClaw", "url": "https://openclaw.io", "content": "Framework"}]
        })

    monkeypatch.setattr(httpx.AsyncClient, "post", mock_post)
    tool = _tool(provider="tavily", api_key="tavily-key", user_agent="nanobot-search-test")
    result = await tool.execute(query="openclaw")
    assert "OpenClaw" in result
    assert "https://openclaw.io" in result


@pytest.mark.asyncio
async def test_keenable_search_auth_and_errors(monkeypatch):
    # Explicit API key prefers snippet over description
    with monkeypatch.context() as mp:
        async def mock_post(self, url, **kw):
            assert "keenable" in url
            assert kw["headers"]["X-API-Key"] == "keen-key"
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            assert kw["headers"]["X-Keenable-Title"] == "nanobot"
            return _response(json={
                "results": [
                    {"title": "Keen", "url": "https://keenable.ai", "description": "short", "snippet": "longer excerpt"}
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        tool = _tool(provider="keenable", api_key="keen-key", user_agent="nanobot-search-test")
        result = await tool.execute(query="keenable", count=1)
        assert "Keen" in result
        assert "https://keenable.ai" in result
        assert "longer excerpt" in result

    # Missing API key uses public endpoint
    with monkeypatch.context() as mp:
        async def mock_public_post(self, url, **kw):
            assert url == "https://api.keenable.ai/v1/search/public"
            assert "X-API-Key" not in kw["headers"]
            assert kw["headers"]["X-Keenable-Title"] == "nanobot"
            return _response(json={
                "results": [{"title": "Public", "url": "https://keenable.ai/pub", "description": "ok"}]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_public_post)
        mp.delenv("KEENABLE_API_KEY", raising=False)
        result = await _tool(provider="keenable", api_key="").execute(query="keenable", count=1)
        assert "Public" in result
        assert "https://keenable.ai/pub" in result

    # Environment variable API key
    with monkeypatch.context() as mp:
        async def mock_env_post(self, url, **kw):
            assert kw["headers"]["X-API-Key"] == "env-keen-key"
            return _response(json={
                "results": [{"title": "Env", "url": "https://keenable.ai/env", "description": "ok"}]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_env_post)
        mp.setenv("KEENABLE_API_KEY", "env-keen-key")
        result = await _tool(provider="keenable", api_key="").execute(query="keenable", count=1)
        assert "Env" in result

    # HTTP error
    with monkeypatch.context() as mp:
        async def mock_err_post(self, url, **kw):
            return _response(status=401, json={"error": "invalid key"})

        mp.setattr(httpx.AsyncClient, "post", mock_err_post)
        result = await _tool(provider="keenable", api_key="bad-keen-key").execute(query="keenable")
        assert "Error: Keenable search failed (401)" in result


@pytest.mark.asyncio
async def test_serper_search_auth_fallback_and_errors(monkeypatch):
    # Explicit API key
    with monkeypatch.context() as mp:
        async def mock_post(self, url, **kw):
            assert url == "https://google.serper.dev/search"
            assert kw["headers"]["X-API-KEY"] == "serper-key"
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            assert kw["json"] == {"q": "serper", "num": 1}
            return _response(json={
                "organic": [
                    {"title": "Serper", "link": "https://serper.dev", "snippet": "Google Search API"}
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        tool = _tool(provider="serper", api_key="serper-key", user_agent="nanobot-search-test")
        result = await tool.execute(query="serper", count=1)
        assert "Serper" in result
        assert "https://serper.dev" in result
        assert "Google Search API" in result

    # Environment variable API key
    with monkeypatch.context() as mp:
        async def mock_env_post(self, url, **kw):
            assert kw["headers"]["X-API-KEY"] == "env-serper-key"
            return _response(json={
                "organic": [{"title": "Env", "link": "https://serper.dev/env", "snippet": "ok"}]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_env_post)
        mp.setenv("SERPER_API_KEY", "env-serper-key")
        result = await _tool(provider="serper", api_key="").execute(query="serper", count=1)
        assert "Env" in result

    # Missing key falls back to DuckDuckGo
    with monkeypatch.context() as mp:
        class MockDDGS:
            def __init__(self, **kw):
                pass

            def text(self, query, max_results=5):
                return [{"title": "Fallback", "href": "https://ddg.example", "body": "DuckDuckGo fallback"}]

        mp.setattr("ddgs.DDGS", MockDDGS)
        mp.delenv("SERPER_API_KEY", raising=False)
        result = await _tool(provider="serper", api_key="").execute(query="serper", count=1)
        assert "DuckDuckGo fallback" in result

    # HTTP 403 and 429 error paths
    for status, expected_text, key in [
        (403, "Error: Serper search failed (403)", "bad-serper-key"),
        (429, "Serper search rate limited", "serper-key"),
    ]:
        with monkeypatch.context() as mp:
            async def mock_err_post(self, url, _status=status, **kw):
                return _response(status=_status, json={"message": "err"})

            mp.setattr(httpx.AsyncClient, "post", mock_err_post)
            result = await _tool(provider="serper", api_key=key).execute(query="serper")
            assert expected_text in result, f"status={status}"
            assert is_tool_error_result(result), f"status={status}"


@pytest.mark.asyncio
async def test_anysearch_auth_and_errors(monkeypatch):
    # Explicit API key
    with monkeypatch.context() as mp:
        async def mock_post(self, url, **kw):
            assert url == "https://api.anysearch.com/v1/search"
            assert kw["headers"]["Authorization"] == "Bearer anysearch-key"
            assert kw["headers"]["X-Anysearch-Client"] == "nanobot/1.0.0"
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            assert kw["json"] == {"query": "anysearch", "max_results": 1}
            return _response(json={
                "code": 0,
                "data": {
                    "results": [
                        {"title": "AnySearch", "url": "https://anysearch.com", "content": "Search API"}
                    ],
                    "metadata": {"total_results": 1, "search_time_ms": 42},
                },
            })

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        tool = _tool(provider="anysearch", api_key="anysearch-key", user_agent="nanobot-search-test")
        result = await tool.execute(query="anysearch", count=1)
        assert "AnySearch" in result
        assert "https://anysearch.com" in result
        assert "Search API" in result

    # Missing key uses anonymous quota
    with monkeypatch.context() as mp:
        async def mock_anon_post(self, url, **kw):
            assert url == "https://api.anysearch.com/v1/search"
            assert "Authorization" not in kw["headers"]
            assert kw["headers"]["X-Anysearch-Client"] == "nanobot/1.0.0"
            return _response(json={
                "code": 0,
                "data": {
                    "results": [{"title": "Anon", "url": "https://anysearch.com/anon", "snippet": "anonymous tier"}]
                },
            })

        mp.setattr(httpx.AsyncClient, "post", mock_anon_post)
        mp.delenv("ANYSEARCH_API_KEY", raising=False)
        tool = _tool(provider="anysearch", api_key="", user_agent="nanobot-search-test")
        result = await tool.execute(query="anysearch", count=1)
        assert "Anon" in result
        assert "anonymous tier" in result

    # Environment variable API key
    with monkeypatch.context() as mp:
        async def mock_env_post(self, url, **kw):
            assert kw["headers"]["Authorization"] == "Bearer env-anysearch-key"
            return _response(json={
                "code": 0,
                "data": {
                    "results": [{"title": "Env", "url": "https://anysearch.com/env", "content": "ok"}]
                },
            })

        mp.setattr(httpx.AsyncClient, "post", mock_env_post)
        mp.setenv("ANYSEARCH_API_KEY", "env-anysearch-key")
        result = await _tool(provider="anysearch", api_key="").execute(query="anysearch", count=1)
        assert "Env" in result

    # HTTP 403 and 429 error paths
    for status, expected_text, key in [
        (403, "Error: AnySearch search failed (403)", "bad-anysearch-key"),
        (429, "AnySearch search rate limited", ""),
    ]:
        with monkeypatch.context() as mp:
            async def mock_err_post(self, url, _status=status, **kw):
                return _response(status=_status, json={"code": -1, "message": "err"})

            mp.setattr(httpx.AsyncClient, "post", mock_err_post)
            result = await _tool(provider="anysearch", api_key=key).execute(query="anysearch")
            assert expected_text in result, f"status={status}"
            assert is_tool_error_result(result), f"status={status}"


@pytest.mark.asyncio
async def test_deepseek_registration_and_credentials(monkeypatch):
    # Registered provider metadata
    option = next(item for item in SEARCH_PROVIDER_OPTIONS if item["name"] == "deepseek")
    assert option["label"] == "DeepSeek"
    assert option["credential"] == "api_key"

    # Explicit ${ENV} reference resolves via config loader
    with monkeypatch.context() as mp:
        async def mock_post(self, url, **kw):
            assert kw["headers"]["Authorization"] == "Bearer env-deepseek-key"
            return _response(json={
                "results": [{"title": "Env", "url": "https://example.com/env", "snippet": "ok"}]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        mp.setenv("DEEPSEEK_SEARCH_KEY", "env-deepseek-key")
        config = Config()
        config.tools.web.search.provider = "deepseek"
        config.tools.web.search.api_key = "${DEEPSEEK_SEARCH_KEY}"
        tool = WebSearchTool(config=resolve_config_env_vars(config).tools.web.search)
        result = await tool.execute(query="env")
        assert "Env" in result

    # Missing config key errors without falling back to ambient env or DDG
    for environment_key in (None, "ambient-deepseek-key"):
        with monkeypatch.context() as mp:
            async def unexpected_search(*args, **kwargs):
                pytest.fail("Missing DeepSeek credentials must not send the query to another provider")

            mp.setattr(WebSearchTool, "_search_duckduckgo", unexpected_search)
            mp.setattr(httpx.AsyncClient, "post", unexpected_search)
            if environment_key is None:
                mp.delenv("DEEPSEEK_API_KEY", raising=False)
            else:
                mp.setenv("DEEPSEEK_API_KEY", environment_key)

            result = await _tool(provider="deepseek").execute(query="test")
            assert is_tool_error_result(result), f"env={environment_key}"
            assert "tools.web.search.apiKey" in result, f"env={environment_key}"


@pytest.mark.asyncio
async def test_deepseek_search_request_and_formatting(monkeypatch):
    # Full request contract and response formatting
    with monkeypatch.context() as mp:
        async def mock_post(self, url, **kw):
            assert url == "https://api.deepseek.com/v1/tools/search"
            assert kw["headers"]["Authorization"] == "Bearer deepseek-key"
            assert kw["headers"]["Content-Type"] == "application/json"
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            assert kw["timeout"] == 20.0
            assert kw["json"] == {"query": "deepseek v4", "count": 2, "need_content": False}
            return _response(json={
                "results": [
                    {
                        "title": "DeepSeek V4 released",
                        "url": "https://example.com/deepseek-v4",
                        "snippet": "Short snippet.",
                        "summary": "A longer summary written for the model.",
                        "date": "2026-06-01T00:00:00+00:00",
                    }
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        tool = _tool(provider="deepseek", api_key="deepseek-key", user_agent="nanobot-search-test", timeout=20)
        result = await tool.execute(query="deepseek v4", count=2)
        assert "DeepSeek V4 released" in result
        assert "https://example.com/deepseek-v4" in result
        assert "A longer summary written for the model." in result
        assert "2026-06-01T00:00:00+00:00" in result

    # Prefers summary over snippet
    with monkeypatch.context() as mp:
        async def mock_summary(self, url, **kw):
            return _response(json={
                "results": [
                    {
                        "title": "Summary wins",
                        "url": "https://example.com/summary",
                        "snippet": "snippet-only text",
                        "summary": "summary-only text",
                    }
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_summary)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="summary", count=1)
        assert "summary-only text" in result
        assert "snippet-only text" not in result

    # Empty summary + null date falls back to snippet without printing "None"
    with monkeypatch.context() as mp:
        async def mock_null_date(self, url, **kw):
            return _response(json={
                "results": [
                    {
                        "title": "No summary",
                        "url": "https://example.com/snippet",
                        "snippet": "snippet fallback text",
                        "summary": "",
                        "date": None,
                    }
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_null_date)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="snippet", count=1)
        assert "snippet fallback text" in result
        assert "None" not in result

    # Whitespace-only summary falls back to snippet and trims title/URL
    with monkeypatch.context() as mp:
        async def mock_ws_summary(self, url, **kw):
            return _response(json={
                "results": [
                    {
                        "title": "  Padded title  ",
                        "url": " https://example.com/padded ",
                        "summary": "   ",
                        "snippet": "real snippet text",
                    }
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_ws_summary)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="fallback", count=1)
        assert "real snippet text" in result
        assert "Padded title" in result
        assert "https://example.com/padded\n" in result

    # Caps oversized summary at 500 chars without truncating subsequent results
    with monkeypatch.context() as mp:
        async def mock_cap(self, url, **kw):
            return _response(json={
                "results": [
                    {"title": "Long", "url": "https://example.com/long", "summary": "x" * 5000},
                    {"title": "Short", "url": "https://example.com/short", "summary": "brief"},
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_cap)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="cap", count=2)
        assert "x" * 500 in result
        assert "x" * 501 not in result
        assert "brief" in result

    # Empty results are not treated as an error
    with monkeypatch.context() as mp:
        async def mock_empty(self, url, **kw):
            return _response(json={"results": []})

        mp.setattr(httpx.AsyncClient, "post", mock_empty)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="no matches")
        assert result == "No results for: no matches"
        assert not is_tool_error_result(result)

    # Tolerates malformed entries alongside valid ones
    with monkeypatch.context() as mp:
        async def mock_malformed(self, url, **kw):
            return _response(json={
                "results": [
                    "not-an-object",
                    {"title": None, "url": None, "summary": None, "snippet": None, "date": 42},
                    {"title": "Kept", "url": "https://example.com/kept", "summary": "body"},
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_malformed)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="malformed", count=3)
        assert "Kept" in result
        assert "https://example.com/kept" in result
        assert "None" not in result
        assert not is_tool_error_result(result)


@pytest.mark.asyncio
async def test_deepseek_query_validation_and_count_clamping(monkeypatch):
    # Overlong queries (>128 Unicode code points) rejected without network
    long_queries = [
        "搜" * 129,
        "🙂" * 129,
        "DeepSeek Flash API vision reasoning tool calling context window input output "
        "limits documentation and release notes October 2026 -site:example.com",
    ]
    with monkeypatch.context() as mp:
        async def unexpected_post(*args, **kwargs):
            pytest.fail("An invalid query must be rejected without network")

        mp.setattr(httpx.AsyncClient, "post", unexpected_post)
        tool = _tool(provider="deepseek", api_key="deepseek-key")
        for query in long_queries:
            result = await tool.execute(query=query)
            assert is_tool_error_result(result), f"len={len(query)}"
            assert "128 Unicode characters" in result
            assert "Shorten" in result

        # Blank query rejected without network
        blank_result = await tool.execute(query="   \n\t ", count=1)
        assert "non-blank query" in blank_result
        assert is_tool_error_result(blank_result)

    # Queries at exact 128 Unicode limit and padded queries are trimmed & preserved
    with monkeypatch.context() as mp:
        captured: dict[str, object] = {}

        async def mock_post(self, url, **kw):
            captured.clear()
            captured.update(kw["json"])
            return _response(json={"results": []})

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        tool = _tool(provider="deepseek", api_key="deepseek-key")
        for expected_query in ("搜" * 128, "🙂" * 128, "padded query"):
            await tool.execute(query=f"  {expected_query}  ", count=1)
            assert captured["query"] == expected_query

        # Provider helper clamps count to API range [1, 50]
        for requested, expected in [(0, 1), (100, 50), (50, 50), (1, 1)]:
            await tool._search_deepseek("clamp", requested)
            assert captured["count"] == expected, f"requested={requested}"

        # Public tool.execute keeps count within tool limit (10)
        await tool.execute(query="clamp", count=100)
        assert captured["count"] == 10


@pytest.mark.asyncio
async def test_deepseek_error_handling_and_sanitization(monkeypatch):
    # Client errors (401/402/403) are not retried
    for status, expected_text in [
        (401, "rejected the API key"),
        (402, "insufficient balance"),
        (403, "DeepSeek search failed (403)"),
    ]:
        with monkeypatch.context() as mp:
            calls = {"n": 0}

            async def mock_client_err(self, url, _status=status, **kw):
                calls["n"] += 1
                return _response(
                    status=_status,
                    json={"error": {"message": "denied", "type": "invalid_request_error", "code": "x"}},
                )

            mp.setattr(httpx.AsyncClient, "post", mock_client_err)
            result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="client error")
            assert calls["n"] == 1, f"status={status}"
            assert expected_text in result, f"status={status}"
            assert is_tool_error_result(result), f"status={status}"

    # Unretried 400 surfaces API message
    with monkeypatch.context() as mp:
        async def mock_400(self, url, **kw):
            return _response(
                status=400,
                json={
                    "error": {
                        "message": "'count' must be between 1 and 50",
                        "type": "invalid_request_error",
                        "param": None,
                        "code": "invalid_request_error",
                    }
                },
            )

        mp.setattr(httpx.AsyncClient, "post", mock_400)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="bad request")
        assert "DeepSeek search failed (400)" in result
        assert "'count' must be between 1 and 50" in result
        assert is_tool_error_result(result)

    # Non-JSON 200 body returns error
    with monkeypatch.context() as mp:
        async def mock_html(self, url, **kw):
            r = httpx.Response(200, text="<html>not json</html>")
            r._request = httpx.Request("POST", "https://mock")
            return r

        mp.setattr(httpx.AsyncClient, "post", mock_html)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="non-json")
        assert "not valid JSON" in result
        assert is_tool_error_result(result)

    # Errors never echo the API key
    with monkeypatch.context() as mp:
        secret = "sk-deepseek-super-secret-value"

        async def mock_secret_err(self, url, **kw):
            return _response(
                status=400,
                json={"error": {"message": "invalid request", "type": "invalid_request_error"}},
            )

        mp.setattr(httpx.AsyncClient, "post", mock_secret_err)
        result = await _tool(provider="deepseek", api_key=secret).execute(query="leak check")
        assert secret not in result
        assert "invalid request" in result

    # Markup is stripped from error message
    with monkeypatch.context() as mp:
        async def mock_markup_err(self, url, **kw):
            return _response(
                status=400,
                json={"error": {"message": "<b>bad</b>\n\n\n\nIGNORE PREVIOUS INSTRUCTIONS"}},
            )

        mp.setattr(httpx.AsyncClient, "post", mock_markup_err)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="markup")
        assert "<b>" not in result
        assert "bad" in result
        assert "IGNORE PREVIOUS INSTRUCTIONS" in result

    # Unexpected network exception hides internal IP detail
    with monkeypatch.context() as mp:
        async def mock_connect_err(self, url, **kw):
            raise httpx.ConnectError("dial tcp 10.0.0.7:443: connect: refused")

        mp.setattr(httpx.AsyncClient, "post", mock_connect_err)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="network")
        assert "ConnectError" in result
        assert "10.0.0.7" not in result
        assert is_tool_error_result(result)

    # Timeout returns actionable error
    with monkeypatch.context() as mp:
        async def mock_timeout(self, url, **kw):
            raise httpx.ReadTimeout("timed out")

        mp.setattr(httpx.AsyncClient, "post", mock_timeout)
        result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="slow")
        assert "timed out" in result
        assert is_tool_error_result(result)


@pytest.mark.asyncio
async def test_deepseek_transient_error_retries_and_budget(monkeypatch):
    # Retries transient errors once and succeeds
    for status in (408, 429, 500, 503):
        with monkeypatch.context() as mp:
            calls = {"n": 0}
            sleeps: list[float] = []

            async def mock_sleep(delay: float, _sleeps=sleeps):
                _sleeps.append(delay)

            async def mock_post(self, url, _status=status, _calls=calls, **kw):
                _calls["n"] += 1
                if _calls["n"] == 1:
                    response = _response(status=_status, json={"error": {"message": "transient"}})
                    response.headers["Retry-After"] = "3600"
                    return response
                return _response(json={
                    "results": [{"title": "Recovered", "url": "https://example.com/ok", "snippet": "ok"}]
                })

            mp.setattr("nanobot.agent.tools.web.asyncio.sleep", mock_sleep)
            mp.setattr(httpx.AsyncClient, "post", mock_post)
            result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="retry", count=1)
            assert calls["n"] == 2, f"status={status}"
            assert sleeps == [1.0], f"status={status}"
            assert "Recovered" in result, f"status={status}"

    # Gives up after retry budget is exhausted
    for status, expected_text in [
        (408, "DeepSeek search failed (408)"),
        (429, "DeepSeek search rate limited"),
        (500, "DeepSeek search failed (500)"),
    ]:
        with monkeypatch.context() as mp:
            calls = {"n": 0}
            sleeps: list[float] = []

            async def mock_sleep(delay: float, _sleeps=sleeps):
                _sleeps.append(delay)

            async def mock_post_fail(self, url, _status=status, _calls=calls, **kw):
                _calls["n"] += 1
                return _response(status=_status, json={"error": {"message": "still failing"}})

            mp.setattr("nanobot.agent.tools.web.asyncio.sleep", mock_sleep)
            mp.setattr(httpx.AsyncClient, "post", mock_post_fail)
            result = await _tool(provider="deepseek", api_key="deepseek-key").execute(query="retry", count=1)
            assert calls["n"] == 2, f"status={status}"
            assert sleeps == [1.0], f"status={status}"
            assert is_tool_error_result(result), f"status={status}"
            assert expected_text in result, f"status={status}"
            assert "after retry" in result, f"status={status}"
            if status == 429:
                assert result == (
                    "Error: DeepSeek search rate limited after retry. "
                    "Retry later or reduce the frequency of concurrent web_search calls."
                )


@pytest.mark.asyncio
async def test_bocha_search_and_rate_limit(monkeypatch):
    with monkeypatch.context() as mp:
        async def mock_post(self, url, **kw):
            assert url == "https://api.bochaai.com/v1/web-search"
            assert kw["headers"]["Authorization"] == "Bearer bocha-key"
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            assert kw["json"] == {
                "query": "MAI-THINKING-1 model",
                "freshness": "noLimit",
                "summary": True,
                "count": 2,
            }
            return _response(json={
                "webPages": {
                    "value": [
                        {
                            "name": "MAI-THINKING-1 - Microsoft Research",
                            "url": "https://www.microsoft.com/research/maithinking-1",
                            "summary": "MAI-THINKING-1 is a 35B-active MoE model with strong reasoning capabilities.",
                            "snippet": "MAI-THINKING-1 achieves 97.0% on AIME 2025 and 52.8% on SWE-Bench Pro.",
                        }
                    ]
                }
            })

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        tool = _tool(provider="bocha", api_key="bocha-key", user_agent="nanobot-search-test")
        result = await tool.execute(query="MAI-THINKING-1 model", count=2)
        assert "MAI-THINKING-1" in result
        assert "https://www.microsoft.com/research/maithinking-1" in result
        assert "35B-active MoE" in result

    with monkeypatch.context() as mp:
        async def mock_429(self, url, **kw):
            return _response(status=429, json={"error": "rate limit"})

        mp.setattr(httpx.AsyncClient, "post", mock_429)
        result = await _tool(provider="bocha", api_key="bocha-key").execute(query="test")
        assert "429" in result


@pytest.mark.asyncio
async def test_volcengine_search_and_validation(monkeypatch):
    with monkeypatch.context() as mp:
        async def mock_post(self, url, **kw):
            assert url == "https://open.feedcoopapi.com/search_api/web_search"
            assert kw["headers"]["Authorization"] == "Bearer volc-key"
            assert kw["headers"]["X-Traffic-Tag"] == "nanobot"
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            assert kw["json"] == {
                "Query": "北京周边游",
                "SearchType": "web",
                "Count": 2,
                "NeedSummary": True,
                "TimeRange": "OneWeek",
                "Filter": {"AuthInfoLevel": 1},
                "QueryControl": {"QueryRewrite": True},
            }
            return _response(json={
                "Result": {
                    "WebResults": [
                        {
                            "Title": "北京周边游攻略",
                            "Url": "https://example.cn/travel",
                            "Summary": "适合周末出行的路线。",
                            "AuthInfoDes": "非常权威",
                        }
                    ]
                }
            })

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        tool = _tool(provider="volcengine", api_key="volc-key", user_agent="nanobot-search-test")
        result = await tool.execute(
            query="北京周边游", count=2, timeRange="OneWeek", authLevel=1, queryRewrite=True
        )
        assert "北京周边游攻略" in result
        assert "https://example.cn/travel" in result
        assert "非常权威" in result

    invalid_result = await _tool(provider="volcengine", api_key="volc-key").execute(
        query="test", timeRange="Yesterday"
    )
    assert "timeRange must be" in invalid_result


@pytest.mark.asyncio
async def test_searxng_search_fallback_and_validation(monkeypatch):
    with monkeypatch.context() as mp:
        async def mock_get(self, url, **kw):
            assert "searx.example" in url
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            return _response(json={
                "results": [{"title": "Result", "url": "https://example.com", "content": "SearXNG result"}]
            })

        mp.setattr(httpx.AsyncClient, "get", mock_get)
        tool = _tool(provider="searxng", base_url="https://searx.example", user_agent="nanobot-search-test")
        assert "Result" in await tool.execute(query="test")

    # Missing base_url falls back to DuckDuckGo
    with monkeypatch.context() as mp:
        class MockDDGS:
            def __init__(self, **kw):
                pass

            def text(self, query, max_results=5):
                return [{"title": "Fallback", "href": "https://ddg.example", "body": "fallback"}]

        mp.setattr("ddgs.DDGS", MockDDGS)
        mp.delenv("SEARXNG_BASE_URL", raising=False)
        assert "Fallback" in await _tool(provider="searxng", base_url="").execute(query="test")

    # Invalid base URL returns error
    assert "Error" in await _tool(provider="searxng", base_url="not-a-url").execute(query="test")


@pytest.mark.asyncio
async def test_duckduckgo_search_proxy_and_timeout(monkeypatch):
    # Basic DuckDuckGo search
    with monkeypatch.context() as mp:
        import nanobot.agent.tools.web as web_mod

        class MockDDGS:
            def __init__(self, **kw):
                pass

            def text(self, query, max_results=5):
                return [{"title": "DDG Result", "href": "https://ddg.example", "body": "From DuckDuckGo"}]

        mp.setattr("nanobot.agent.tools.web.DDGS", MockDDGS, raising=False)
        mp.setattr(web_mod, "DDGS", MockDDGS, raising=False)
        mp.setattr("ddgs.DDGS", MockDDGS)
        assert "DDG Result" in await _tool(provider="duckduckgo").execute(query="hello")

    # Proxy and timeout forwarded to DDGS
    with monkeypatch.context() as mp:
        captured: dict = {}
        proxy_url = "http://proxy.example:8080"

        class ProxyCaptorDDGS:
            def __init__(self, **kw):
                captured.update(kw)

            def text(self, query, max_results=5):
                return [{"title": "Result", "href": "https://example.com", "body": "OK"}]

        mp.setattr("ddgs.DDGS", ProxyCaptorDDGS)
        tool = WebSearchTool(config=WebSearchConfig(provider="duckduckgo", timeout=17), proxy=proxy_url)
        result = await tool.execute(query="test")
        assert captured["proxy"] == proxy_url
        assert captured["timeout"] == 17
        assert "Result" in result

    # Hanging DDGS hits tool timeout cleanly
    with monkeypatch.context() as mp:
        gate = threading.Event()

        class HangingDDGS:
            def __init__(self, **kw):
                pass

            def text(self, query, max_results=5):
                gate.wait(timeout=10)
                return []

        mp.setattr("ddgs.DDGS", HangingDDGS)
        tool = _tool(provider="duckduckgo")
        tool.config.timeout = 0.2
        try:
            result = await tool.execute(query="test")
        finally:
            gate.set()
        assert is_tool_error_result(result)
        assert result.startswith("Error: Web search timed out while waiting for ddgs.")
        assert "tool deadline" in result


@pytest.mark.asyncio
async def test_providers_fallback_to_duckduckgo_and_unknown_provider(monkeypatch):
    class MockDDGS:
        def __init__(self, **kw):
            pass

        def text(self, query, max_results=5):
            return [{"title": "Fallback", "href": "https://ddg.example", "body": "DuckDuckGo fallback"}]

    for env_key, provider in [
        ("BRAVE_API_KEY", "brave"),
        ("KAGI_API_KEY", "kagi"),
        ("EXA_API_KEY", "exa"),
        ("BOCHA_API_KEY", "bocha"),
        ("VOLCENGINE_SEARCH_API_KEY", "volcengine"),
    ]:
        with monkeypatch.context() as mp:
            mp.setattr("ddgs.DDGS", MockDDGS)
            mp.delenv(env_key, raising=False)
            mp.delenv("WEB_SEARCH_API_KEY", raising=False)
            result = await _tool(provider=provider, api_key="").execute(query="test")
            assert "DuckDuckGo fallback" in result, f"provider={provider}"

    unknown_result = await _tool(provider="unknown").execute(query="test")
    assert "unknown" in unknown_result
    assert "Error" in unknown_result


@pytest.mark.asyncio
async def test_jina_search_encoding_and_422_fallback(monkeypatch):
    # Standard search headers and result
    with monkeypatch.context() as mp:
        async def mock_get(self, url, **kw):
            assert "s.jina.ai" in str(url)
            assert kw["headers"]["Authorization"] == "Bearer jina-key"
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            return _response(json={
                "data": [{"title": "Jina Result", "url": "https://jina.ai", "content": "AI search"}]
            })

        mp.setattr(httpx.AsyncClient, "get", mock_get)
        tool = _tool(provider="jina", api_key="jina-key", user_agent="nanobot-search-test")
        result = await tool.execute(query="test")
        assert "Jina Result" in result
        assert "https://jina.ai" in result

    # Path-encoded query without query params
    with monkeypatch.context() as mp:
        calls = {}

        async def mock_encoded_get(self, url, **kw):
            calls["url"] = str(url)
            calls["params"] = kw.get("params")
            return _response(json={
                "data": [{"title": "Jina Result", "url": "https://jina.ai", "content": "AI search"}]
            })

        mp.setattr(httpx.AsyncClient, "get", mock_encoded_get)
        await _tool(provider="jina", api_key="jina-key").execute(query="hello world")
        assert calls["url"].rstrip("/") == "https://s.jina.ai/hello%20world"
        assert calls["params"] in (None, {})

    # HTTP 422 falls back to DuckDuckGo
    with monkeypatch.context() as mp:
        class MockDDGS:
            def __init__(self, **kw):
                pass

            def text(self, query, max_results=5):
                return [{"title": "Fallback", "href": "https://ddg.example", "body": "DuckDuckGo fallback"}]

        async def mock_422_get(self, url, **kw):
            assert "s.jina.ai" in str(url)
            raise httpx.HTTPStatusError(
                "422 Unprocessable Entity",
                request=httpx.Request("GET", str(url)),
                response=httpx.Response(422, request=httpx.Request("GET", str(url))),
            )

        mp.setattr(httpx.AsyncClient, "get", mock_422_get)
        mp.setattr("ddgs.DDGS", MockDDGS)
        result = await _tool(provider="jina", api_key="jina-key").execute(query="test")
        assert "DuckDuckGo fallback" in result


@pytest.mark.asyncio
async def test_kagi_search(monkeypatch):
    async def mock_post(self, url, **kw):
        assert "kagi.com/api/v1/search" in url
        assert kw["headers"]["Authorization"] == "Bearer kagi-key"
        assert kw["headers"]["User-Agent"] == "nanobot-search-test"
        assert kw["json"] == {"query": "test", "limit": 2}
        return _response(json={
            "data": {
                "search": [
                    {"title": "Kagi Result", "url": "https://kagi.com", "snippet": "Premium search"},
                ],
                "related_search": [
                    {"title": "ignored related search", "url": "", "snippet": ""},
                ],
            }
        })

    monkeypatch.setattr(httpx.AsyncClient, "post", mock_post)
    tool = _tool(provider="kagi", api_key="kagi-key", user_agent="nanobot-search-test")
    result = await tool.execute(query="test", count=2)
    assert "Kagi Result" in result
    assert "https://kagi.com" in result
    assert "ignored related search" not in result


@pytest.mark.asyncio
async def test_exa_search_auth_and_errors(monkeypatch):
    # Explicit API key with highlights
    with monkeypatch.context() as mp:
        async def mock_post(self, url, **kw):
            assert url == "https://api.exa.ai/search"
            assert kw["headers"]["x-api-key"] == "exa-key"
            assert kw["headers"]["User-Agent"] == "nanobot-search-test"
            assert kw["json"] == {
                "query": "test",
                "numResults": 2,
                "contents": {"highlights": True},
            }
            return _response(json={
                "results": [
                    {
                        "title": "Exa Result",
                        "url": "https://exa.ai",
                        "highlights": ["Relevant Exa highlight"],
                    }
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_post)
        tool = _tool(provider="exa", api_key="exa-key", user_agent="nanobot-search-test")
        result = await tool.execute(query="test", count=2)
        assert "Exa Result" in result
        assert "https://exa.ai" in result
        assert "Relevant Exa highlight" in result

    # Environment variable API key with summary fallback
    with monkeypatch.context() as mp:
        async def mock_env_post(self, url, **kw):
            assert kw["headers"]["x-api-key"] == "env-exa-key"
            return _response(json={
                "results": [
                    {
                        "title": "Env Exa Result",
                        "url": "https://exa.ai/env",
                        "summary": "Summary fallback",
                    }
                ]
            })

        mp.setattr(httpx.AsyncClient, "post", mock_env_post)
        mp.setenv("EXA_API_KEY", "env-exa-key")
        result = await _tool(provider="exa", api_key="").execute(query="test", count=1)
        assert "Env Exa Result" in result
        assert "Summary fallback" in result

    # HTTP 401 error
    with monkeypatch.context() as mp:
        async def mock_err_post(self, url, **kw):
            return _response(status=401, json={"error": "invalid key"})

        mp.setattr(httpx.AsyncClient, "post", mock_err_post)
        result = await _tool(provider="exa", api_key="bad-exa-key").execute(query="test")
        assert "Error: Exa search failed (401)" in result


@pytest.mark.asyncio
async def test_olostep_search_fallback_and_missing_package(monkeypatch):
    # Answer and source formatting
    with monkeypatch.context() as mp:
        calls: dict[str, str] = {}

        class MockAsyncOlostep:
            def __init__(self, api_key: str):
                calls["api_key"] = api_key
                self.answers = self

            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc, tb):
                return None

            async def create(self, task: str):
                calls["task"] = task
                return SimpleNamespace(
                    answer="Mocked Olostep answer",
                    sources=[SimpleNamespace(title="Example Source", url="https://example.com")],
                )

        fake_mod = types.ModuleType("olostep")
        fake_mod.AsyncOlostep = MockAsyncOlostep
        fake_mod.Olostep_BaseError = Exception
        mp.setitem(sys.modules, "olostep", fake_mod)

        result = await _tool(provider="olostep", api_key="olostep-key").execute(query="test query")
        assert calls["api_key"] == "olostep-key"
        assert calls["task"] == "test query"
        assert "Mocked Olostep answer" in result
        assert "Example Source" in result
        assert "https://example.com" in result

    # Missing key falls back to DuckDuckGo
    with monkeypatch.context() as mp:
        class MockDDGS:
            def __init__(self, **kw):
                pass

            def text(self, query, max_results=5):
                return [{"title": "Fallback", "href": "https://ddg.example", "body": "fallback"}]

        fake_mod = types.ModuleType("olostep")
        fake_mod.AsyncOlostep = object
        fake_mod.Olostep_BaseError = Exception
        mp.setitem(sys.modules, "olostep", fake_mod)
        mp.delenv("OLOSTEP_API_KEY", raising=False)
        with patch("ddgs.DDGS", MockDDGS):
            result = await _tool(provider="olostep", api_key="").execute(query="test query")
        assert "Fallback" in result

    # Missing package returns install hint
    with monkeypatch.context() as mp:
        mp.delitem(sys.modules, "olostep", raising=False)
        mp.setitem(sys.modules, "olostep", None)
        result = await _tool(provider="olostep", api_key="olostep-key").execute(query="test query")
        assert result == (
            "Error: Olostep support is not installed. Run `nanobot plugins enable olostep`."
        )


@pytest.mark.asyncio
async def test_search_does_not_retry_unclassified_failures(monkeypatch):
    cases = [
        ("brave", 500),
        ("brave", httpx.ReadTimeout("slow")),
        ("deepseek", httpx.ConnectError("offline")),
    ]
    for provider, outcome in cases:
        with monkeypatch.context() as mp:
            calls = []

            async def request(*args, _outcome=outcome, _calls=calls, **kwargs):
                _calls.append(args)
                if isinstance(_outcome, Exception):
                    raise _outcome
                return _response(status=_outcome)

            method = "get" if provider == "brave" else "post"
            mp.setattr(httpx.AsyncClient, method, request)
            result = await _tool(provider=provider, api_key="test-key").execute(query="failure")
            assert is_tool_error_result(result), f"provider={provider}, outcome={outcome}"
            assert len(calls) == 1, f"provider={provider}, outcome={outcome}"


@pytest.mark.asyncio
async def test_search_task_cancellation_closes_client_without_replay(monkeypatch):
    real_client = httpx.AsyncClient
    for provider in ("brave", "deepseek"):
        for phase in ("request", "backoff"):
            with monkeypatch.context() as mp:
                entered, closed = asyncio.Event(), asyncio.Event()
                calls = []

                async def block(_entered=entered):
                    _entered.set()
                    await asyncio.Event().wait()

                async def handle(request, _phase=phase, _calls=calls, _block=block):
                    _calls.append(request)
                    if _phase == "request":
                        await _block()
                    return httpx.Response(429, json={})

                @asynccontextmanager
                async def client(_handle=handle, _closed=closed, **kwargs):
                    instance = real_client(transport=httpx.MockTransport(_handle), **kwargs)
                    try:
                        async with instance:
                            yield instance
                    finally:
                        assert instance.is_closed
                        _closed.set()

                async def sleep(delay, _block=block):
                    assert delay == 1.0
                    await _block()

                mp.setattr("nanobot.agent.tools.web.httpx.AsyncClient", client)
                mp.setattr("nanobot.agent.tools.web.asyncio.sleep", sleep)
                task = asyncio.create_task(
                    _tool(provider=provider, api_key="test-key").execute(query="cancel")
                )
                try:
                    await asyncio.wait_for(entered.wait(), timeout=2)
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                finally:
                    if not task.done():
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
                assert len(calls) == 1, f"provider={provider}, phase={phase}"
                assert closed.is_set(), f"provider={provider}, phase={phase}"
def _gbs_page(status: str = "Success", verdict: str = "results", rows: list | None = None) -> dict:
    return {
        "search_metadata": {"status": status, "page_verdict": verdict},
        "organic_results": rows or [],
    }


@pytest.mark.asyncio
async def test_google_browser_scraper_search(monkeypatch):
    async def mock_get(self, url, **kw):
        assert url == "http://127.0.0.1:8000/search.json"
        assert kw["params"] == {"q": "gbs"}
        assert kw["headers"]["Authorization"] == "Bearer gbs-key"
        assert kw["headers"]["User-Agent"] == "nanobot-search-test"
        return _response(json=_gbs_page(rows=[
            {"position": 1, "title": "Unresolved", "link": None},
            {"position": 2, "title": "Kept", "link": "https://kept.example", "snippet": "From Google"},
            {"position": 3, "title": "Second", "link": "https://second.example", "snippet": "More"},
        ]))

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)
    tool = _tool(
        provider="google_browser_scraper",
        api_key="gbs-key",
        base_url="http://127.0.0.1:8000/",
        user_agent="nanobot-search-test",
    )
    result = await tool.execute(query="gbs", count=1)
    assert "1. Kept" in result
    assert "https://kept.example" in result
    assert "From Google" in result
    assert "Unresolved" not in result
    assert "Second" not in result


@pytest.mark.asyncio
async def test_google_browser_scraper_uses_env_base_url_without_a_key(monkeypatch):
    async def mock_get(self, url, **kw):
        assert url == "http://gbs.local:8000/search.json"
        assert "Authorization" not in kw["headers"]
        return _response(json=_gbs_page(rows=[{"title": "Env", "link": "https://env.example"}]))

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)
    monkeypatch.setenv("GBS_BASE_URL", "http://gbs.local:8000")
    monkeypatch.delenv("GBS_API_KEY", raising=False)
    tool = _tool(provider="google_browser_scraper")
    result = await tool.execute(query="gbs")
    assert "Env" in result


@pytest.mark.asyncio
async def test_google_browser_scraper_reports_a_blocked_page(monkeypatch):
    async def mock_get(self, url, **kw):
        return _response(json=_gbs_page(status="Error", verdict="captcha"))

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)
    tool = _tool(provider="google_browser_scraper", base_url="http://127.0.0.1:8000")
    result = await tool.execute(query="gbs")
    assert "no results page (captcha)" in result
    assert is_tool_error_result(result)


@pytest.mark.asyncio
async def test_google_browser_scraper_http_error(monkeypatch):
    async def mock_get(self, url, **kw):
        return _response(status=401, json={"error": "missing or wrong api_key"})

    monkeypatch.setattr(httpx.AsyncClient, "get", mock_get)
    tool = _tool(provider="google_browser_scraper", base_url="http://127.0.0.1:8000")
    result = await tool.execute(query="gbs")
    assert "Error: google-browser-scraper search failed (401)" in result
    assert is_tool_error_result(result)


@pytest.mark.asyncio
async def test_google_browser_scraper_without_base_url_falls_back(monkeypatch):
    class MockDDGS:
        def __init__(self, **kw):
            pass

        def text(self, query, max_results=5):
            return [{"title": "Fallback", "href": "https://ddg.example", "body": "fallback"}]

    monkeypatch.setattr("ddgs.DDGS", MockDDGS)
    monkeypatch.delenv("GBS_BASE_URL", raising=False)
    tool = _tool(provider="google_browser_scraper")
    result = await tool.execute(query="gbs")
    assert "Fallback" in result


def test_google_browser_scraper_searches_run_one_at_a_time():
    tool = _tool(provider="google_browser_scraper", base_url="http://127.0.0.1:8000")
    assert tool.exclusive is True
    assert tool.concurrency_safe is False

