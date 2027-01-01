from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PYPROJECT = REPO_ROOT / "pyproject.toml"


def _run_pytest_with_repo_config(tmp_path: Path, source: str) -> subprocess.CompletedProcess[str]:
    test_file = tmp_path / "test_strict_probe.py"
    test_file.write_text(source, encoding="utf-8")
    env = {key: value for key, value in os.environ.items() if key != "PYTEST_ADDOPTS"}
    return subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-c",
            str(PYPROJECT),
            "--noconftest",
            "-p",
            "no:cacheprovider",
            str(test_file),
        ],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )


def test_pytest_strict_config_allows_valid_test(tmp_path: Path) -> None:
    result = _run_pytest_with_repo_config(
        tmp_path,
        "def test_ok() -> None:\n"
        "    assert True\n",
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_pytest_strict_markers_rejects_unknown_marker(tmp_path: Path) -> None:
    result = _run_pytest_with_repo_config(
        tmp_path,
        "import pytest\n"
        "\n"
        "@pytest.mark.nonexistent_typo_marker\n"
        "def test_typo_marker() -> None:\n"
        "    pass\n",
    )
    combined = result.stdout + result.stderr
    assert result.returncode != 0, combined
    assert "nonexistent_typo_marker" in combined


def test_pytest_strict_filters_fail_on_unawaited_coroutine(tmp_path: Path) -> None:
    result = _run_pytest_with_repo_config(
        tmp_path,
        "import gc\n"
        "\n"
        "def test_leaked_coroutine() -> None:\n"
        "    async def _f() -> None:\n"
        "        pass\n"
        "\n"
        "    _f()\n"
        "    gc.collect()\n",
    )
    combined = result.stdout + result.stderr
    assert result.returncode != 0, combined
    assert "was never awaited" in combined
