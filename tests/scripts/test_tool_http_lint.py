from __future__ import annotations

import importlib.util
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "scripts" / "tool-http-ruff.toml"
AGENT_TOOLS_DIR = ROOT / "nanobot" / "agent" / "tools"
EXPECTED_HINT = "nanobot.execution.http"


def _ruff_cmd() -> list[str]:
    if importlib.util.find_spec("ruff") is not None:
        return [sys.executable, "-m", "ruff"]
    ruff_bin = shutil.which("ruff")
    if ruff_bin is not None:
        return [ruff_bin]
    pytest.fail("ruff is required to run tool HTTP lint tests")


def _run_tool_http_lint(target: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [*_ruff_cmd(), "check", "--no-cache", "--config", str(CONFIG), str(target)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


@pytest.mark.parametrize(
    ("case_name", "source"),
    [
        ("httpx_get", 'import httpx\nhttpx.get("https://example.com")\n'),
        ("httpx_post", 'import httpx\nhttpx.post("https://example.com")\n'),
        ("httpx_put", 'import httpx\nhttpx.put("https://example.com")\n'),
        ("httpx_patch", 'import httpx\nhttpx.patch("https://example.com")\n'),
        ("httpx_delete", 'import httpx\nhttpx.delete("https://example.com")\n'),
        ("httpx_head", 'import httpx\nhttpx.head("https://example.com")\n'),
        ("httpx_options", 'import httpx\nhttpx.options("https://example.com")\n'),
        ("httpx_request", 'import httpx\nhttpx.request("GET", "https://example.com")\n'),
        ("httpx_stream", 'import httpx\nhttpx.stream("GET", "https://example.com")\n'),
        ("httpx_client", "import httpx\nhttpx.Client()\n"),
        ("requests_session", "import requests\nrequests.Session()\n"),
        ("requests_from_import", 'from requests import post\npost("https://example.com")\n'),
        ("urllib_request_urlopen", 'import urllib.request\nurllib.request.urlopen("https://example.com")\n'),
        ("urllib_request_from_import", 'from urllib.request import Request\nRequest("https://example.com")\n'),
        ("aiohttp_client_session", "import aiohttp\naiohttp.ClientSession()\n"),
        ("aiohttp_from_import", 'from aiohttp import request\nrequest("GET", "https://example.com")\n'),
    ],
)
def test_tool_http_lint_blocks_unguarded_http_clients(
    tmp_path: Path,
    case_name: str,
    source: str,
) -> None:
    sample = tmp_path / f"{case_name}.py"
    sample.write_text(source, encoding="utf-8")

    result = _run_tool_http_lint(sample)
    output = result.stdout + result.stderr

    assert result.returncode != 0, f"expected TID251 failure for {case_name}, got:\n{output}"
    assert "TID251" in output, f"expected TID251 in output for {case_name}, got:\n{output}"
    assert EXPECTED_HINT in output, f"expected guidance message in output for {case_name}, got:\n{output}"


def test_tool_http_lint_allows_urllib_parse_and_async_client(tmp_path: Path) -> None:
    sample = tmp_path / "allowed.py"
    sample.write_text(
        "import urllib.parse\n"
        "from urllib.parse import urlsplit\n"
        "import httpx\n"
        'urllib.parse.urlparse("https://example.com")\n'
        'urlsplit("https://example.com")\n'
        "httpx.AsyncClient()\n",
        encoding="utf-8",
    )

    result = _run_tool_http_lint(sample)
    output = result.stdout + result.stderr

    assert result.returncode == 0, f"expected allowed imports to pass, got:\n{output}"


def test_agent_tools_pass_tool_http_lint() -> None:
    result = _run_tool_http_lint(AGENT_TOOLS_DIR)
    output = result.stdout + result.stderr

    assert result.returncode == 0, f"expected nanobot/agent/tools to pass, got:\n{output}"
