from __future__ import annotations

import os
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from nanobot.command.results import render
from nanobot.command.status import search_lines, status_lines
from nanobot.providers.base import LLMUsage
from nanobot.utils.searchusage import (
    SearchUsageInfo,
    _parse_tavily_usage,
    fetch_search_usage,
)


def status_text(**kwargs):
    return render(tuple(status_lines(**kwargs)), "en")


class TestSearchUsageInfoFormat:
    def test_search_lines_formatting_cases(self):
        unsup = render(tuple(search_lines(SearchUsageInfo(provider="duckduckgo", supported=False))), "en")
        assert "duckduckgo" in unsup and "not available" in unsup

        err = render(
            tuple(search_lines(SearchUsageInfo(provider="tavily", supported=True, error="HTTP 401"))), "en",
        )
        assert "tavily" in err and "HTTP 401" in err and "unavailable" in err

        no_limit = render(tuple(search_lines(SearchUsageInfo(provider="tavily", supported=True, used=50))), "en")
        assert "50 requests" in no_limit
        assert "/" not in no_limit.split("Usage:")[1].split("\n")[0]

        no_breakdown = render(
            tuple(search_lines(SearchUsageInfo(provider="tavily", supported=True, used=10, limit=100, remaining=90))),
            "en",
        )
        assert "Breakdown" not in no_breakdown


class TestParseTavilyUsage:
    def test_parse_tavily_usage_variants(self):
        full = _parse_tavily_usage({
            "account": {
                "current_plan": "Researcher",
                "plan_usage": 142,
                "plan_limit": 1000,
                "search_usage": 120,
                "extract_usage": 15,
                "crawl_usage": 7,
                "map_usage": 0,
                "research_usage": 0,
                "paygo_usage": 0,
                "paygo_limit": None,
            },
        })
        assert (full.provider, full.supported) == ("tavily", True)
        assert (full.used, full.limit, full.remaining) == (142, 1000, 858)
        assert (full.search_used, full.extract_used, full.crawl_used) == (120, 15, 7)

        assert _parse_tavily_usage({"account": {"plan_usage": 1100, "plan_limit": 1000}}).remaining == 0

        empty = _parse_tavily_usage({})
        assert (empty.provider, empty.supported, empty.used, empty.limit) == ("tavily", True, None, None)

        no_bd = _parse_tavily_usage({"account": {"plan_usage": 5, "plan_limit": 50}})
        assert (no_bd.search_used, no_bd.extract_used, no_bd.crawl_used) == (None, None, None)

        str_nums = _parse_tavily_usage({
            "account": {
                "plan_usage": "10",
                "plan_limit": "100",
                "search_usage": "7",
                "extract_usage": "2",
                "crawl_usage": "1",
            },
        })
        assert (str_nums.used, str_nums.limit, str_nums.remaining) == (10, 100, 90)
        assert (str_nums.search_used, str_nums.extract_used, str_nums.crawl_used) == (7, 2, 1)


class TestFetchSearchUsageRouting:
    @pytest.mark.asyncio
    async def test_fetch_search_usage_routing_and_tavily_responses(self):
        # Unsupported providers
        for provider in ("duckduckgo", "searxng", "jina", "brave", "some_unknown_provider"):
            info = await fetch_search_usage(provider)
            assert info.provider == provider
            assert info.supported is False

        # Case-insensitive provider name & missing API key
        with patch.dict("os.environ", {}, clear=True):
            os.environ.pop("TAVILY_API_KEY", None)
            no_key = await fetch_search_usage("tavily", api_key=None)
        assert (no_key.provider, no_key.supported) == ("tavily", True)
        assert no_key.error is not None and "not configured" in no_key.error

        case_info = await fetch_search_usage("Tavily", api_key=None)
        assert (case_info.provider, case_info.supported) == ("tavily", True)

        # Tavily success
        ok_resp = MagicMock(status_code=200)
        ok_resp.json.return_value = {
            "account": {
                "current_plan": "Researcher",
                "plan_usage": 142,
                "plan_limit": 1000,
                "search_usage": 120,
                "extract_usage": 15,
                "crawl_usage": 7,
            },
        }
        ok_resp.raise_for_status = MagicMock()
        mock_client = AsyncMock()
        mock_client.__aenter__ = AsyncMock(return_value=mock_client)
        mock_client.__aexit__ = AsyncMock(return_value=False)
        mock_client.get = AsyncMock(return_value=ok_resp)
        with patch("httpx.AsyncClient", return_value=mock_client):
            ok_info = await fetch_search_usage("tavily", api_key="test-key")
        assert (ok_info.provider, ok_info.supported, ok_info.error) == ("tavily", True, None)
        assert (ok_info.used, ok_info.limit, ok_info.remaining, ok_info.search_used) == (142, 1000, 858, 120)

        # Tavily HTTP 401 error
        err_resp = MagicMock(status_code=401)
        err_resp.raise_for_status.side_effect = httpx.HTTPStatusError(
            "401", request=MagicMock(), response=err_resp,
        )
        mock_client.get = AsyncMock(return_value=err_resp)
        with patch("httpx.AsyncClient", return_value=mock_client):
            http_err = await fetch_search_usage("tavily", api_key="bad-key")
        assert http_err.supported is True and http_err.error == "HTTP 401"

        # Tavily network error
        mock_client.get = AsyncMock(side_effect=httpx.ConnectError("timeout"))
        with patch("httpx.AsyncClient", return_value=mock_client):
            net_err = await fetch_search_usage("tavily", api_key="test-key")
        assert net_err.supported is True and net_err.error is not None


class TestBuildStatusContentWithSearchUsage:
    _BASE_KWARGS = dict(
        version="0.1.0",
        model="claude-opus-4-5",
        start_time=1_000_000.0,
        last_usage=LLMUsage.reported(input_tokens=1000, output_tokens=200),
        context_window_tokens=65536,
        session_msg_count=5,
        context_tokens=3000,
    )

    def test_status_content_with_and_without_search_usage(self):
        plain = status_text(**self._BASE_KWARGS)
        assert "🔍" not in plain and "Web Search" not in plain

        with_ddg = status_text(**self._BASE_KWARGS, search_usage=SearchUsageInfo(provider="duckduckgo"))
        for expected in ("nanobot v0.1.0", "claude-opus-4-5", "1000 in / 200 out", "duckduckgo"):
            assert expected in with_ddg

        full_tavily = status_text(
            **self._BASE_KWARGS,
            search_usage=SearchUsageInfo(
                provider="tavily",
                supported=True,
                used=142,
                limit=1000,
                remaining=858,
                reset_date="2026-05-01",
                search_used=120,
                extract_used=15,
                crawl_used=7,
            ),
        )
        for expected in (
            "142 / 1000", "858", "2026-05-01", "🔍 Web Search: tavily",
            "Search: 120", "Extract: 15", "Crawl: 7",
        ):
            assert expected in full_tavily
