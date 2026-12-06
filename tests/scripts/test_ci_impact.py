from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from scripts.ci_coverage_map import extract_coverage_map
from scripts.ci_impact import analyze_impact, build_reverse_graph


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def _make_sample_repo(tmp_path: Path) -> Path:
    """Create a synthetic repo with A -> B -> C chains, barrels, channels, and unrelated tests."""
    _write(tmp_path, "nanobot/__init__.py", "")
    _write(tmp_path, "nanobot/core/__init__.py", "")
    _write(tmp_path, "nanobot/core/mod_a.py", "VALUE = 1\ndef compute():\n    return VALUE\n")
    _write(
        tmp_path,
        "nanobot/core/mod_b.py",
        "from nanobot.core.mod_a import compute\ndef run_b():\n    return compute() + 1\n",
    )
    _write(
        tmp_path,
        "nanobot/core/mod_c.py",
        "from nanobot.core.mod_b import run_b\ndef run_c():\n    return run_b() * 2\n",
    )
    _write(tmp_path, "nanobot/core/untested.py", "def lonely():\n    return 42\n")

    # Lazy barrel package (like nanobot/providers/__init__.py)
    _write(
        tmp_path,
        "nanobot/providers/__init__.py",
        '_EXPORTS = {"BaseProvider": ".base", "AlphaProvider": ".alpha", "BetaProvider": ".beta"}\n',
    )
    _write(tmp_path, "nanobot/providers/base.py", "class BaseProvider:\n    pass\n")
    _write(
        tmp_path,
        "nanobot/providers/alpha.py",
        "from nanobot.providers import BaseProvider\nclass AlphaProvider(BaseProvider):\n    pass\n",
    )
    _write(
        tmp_path,
        "nanobot/providers/beta.py",
        "from nanobot.providers import BaseProvider\nclass BetaProvider(BaseProvider):\n    pass\n",
    )

    # TYPE_CHECKING-only dependency (must not cause false runtime coupling)
    _write(
        tmp_path,
        "nanobot/core/typed_only.py",
        "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from nanobot.providers.alpha import AlphaProvider\n",
    )

    # Channel plugin isolation
    _write(tmp_path, "nanobot/channels/__init__.py", "")
    _write(tmp_path, "nanobot/channels/discord/__init__.py", "")
    _write(tmp_path, "nanobot/channels/discord/runtime.py", "def start_discord():\n    return True\n")
    _write(
        tmp_path,
        "nanobot/channels/discord/tests/test_discord.py",
        "from nanobot.channels.discord.runtime import start_discord\ndef test_d():\n    assert start_discord()\n",
    )
    _write(tmp_path, "nanobot/channels/telegram/__init__.py", "")
    _write(tmp_path, "nanobot/channels/telegram/runtime.py", "def start_tg():\n    return True\n")
    _write(
        tmp_path,
        "nanobot/channels/telegram/tests/test_telegram.py",
        "from nanobot.channels.telegram.runtime import start_tg\ndef test_t():\n    assert start_tg()\n",
    )

    # Tests for A -> B -> C, barrel, monkeypatch string ref, subdirectory conftest, architecture, and unrelated modules
    _write(
        tmp_path,
        "tests/core/conftest.py",
        "import pytest\n@pytest.fixture\ndef core_fix():\n    return 1\n",
    )
    _write(
        tmp_path,
        "tests/core/test_mod_b.py",
        "from nanobot.core.mod_b import run_b\ndef test_b():\n    assert run_b() == 2\n",
    )
    _write(
        tmp_path,
        "tests/core/test_mod_c.py",
        "from nanobot.core.mod_c import run_c\ndef test_c():\n    assert run_c() == 4\n",
    )
    _write(
        tmp_path,
        "tests/core/test_string_patch.py",
        'def test_patch(monkeypatch):\n    monkeypatch.setattr("nanobot.core.mod_a.VALUE", 9)\n',
    )
    _write(
        tmp_path,
        "tests/providers/test_alpha.py",
        "from nanobot.providers import AlphaProvider\ndef test_alpha():\n    assert AlphaProvider\n",
    )
    _write(
        tmp_path,
        "tests/providers/test_beta.py",
        "from nanobot.providers import BetaProvider\ndef test_beta():\n    assert BetaProvider\n",
    )
    _write(
        tmp_path,
        "tests/providers/test_registry.py",
        "def test_reg():\n    assert True\n",
    )
    _write(
        tmp_path,
        "tests/core/test_typed_only.py",
        "import nanobot.core.typed_only\ndef test_to():\n    assert True\n",
    )
    _write(tmp_path, "tests/channels/test_channel_contract.py", "def test_contract():\n    assert True\n")
    _write(tmp_path, "tests/architecture/test_boundaries.py", "def test_arch():\n    assert True\n")

    # Add enough unrelated tests so selected ratios stay below 50%
    for idx in range(12):
        _write(tmp_path, f"tests/unrelated/test_u{idx}.py", f"def test_u{idx}():\n    assert True\n")

    return tmp_path


def test_transitive_a_to_b_to_c_and_string_monkeypatch(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    result = analyze_impact(["nanobot/core/mod_a.py"], root=repo)
    assert result["mode"] == "affected"
    selected = set(result["selected_tests"])  # type: ignore[arg-type]
    # Editing A must select tests for B, C, string monkeypatch on A, and architecture contract
    assert "tests/core/test_mod_b.py" in selected
    assert "tests/core/test_mod_c.py" in selected
    assert "tests/core/test_string_patch.py" in selected
    assert "tests/architecture/test_boundaries.py" in selected
    # Unrelated provider/channel/other tests are NOT selected
    assert "tests/providers/test_beta.py" not in selected
    assert "tests/unrelated/test_u0.py" not in selected


def test_lazy_barrel_symbol_isolation_and_type_checking_skip(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    result = analyze_impact(["nanobot/providers/alpha.py"], root=repo)
    assert result["mode"] == "affected"
    selected = set(result["selected_tests"])  # type: ignore[arg-type]
    assert "tests/providers/test_alpha.py" in selected
    assert "tests/providers/test_registry.py" in selected
    # Sibling provider behind the same barrel and TYPE_CHECKING-only consumer are not falsely coupled
    assert "tests/providers/test_beta.py" not in selected
    assert "tests/core/test_typed_only.py" not in selected


def test_channel_plugin_isolation(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    result = analyze_impact(["nanobot/channels/discord/runtime.py"], root=repo)
    assert result["mode"] == "affected"
    selected = set(result["selected_tests"])  # type: ignore[arg-type]
    assert "nanobot/channels/discord/tests/test_discord.py" in selected
    assert "tests/channels/test_channel_contract.py" in selected
    assert "nanobot/channels/telegram/tests/test_telegram.py" not in selected
    lanes = result["lanes"]
    assert isinstance(lanes, dict)
    assert lanes["windows_installers"] == []
    assert lanes["windows_update_jobs"] == []
    assert lanes["windows_process"] == []
    assert "nanobot/channels/discord/tests/test_discord.py" in lanes["windows_clients"]


def test_subdirectory_conftest_affects_only_subtree(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    result = analyze_impact(["tests/core/conftest.py"], root=repo)
    assert result["mode"] == "affected"
    selected = set(result["selected_tests"])  # type: ignore[arg-type]
    assert {"tests/core/test_mod_b.py", "tests/core/test_mod_c.py", "tests/core/test_string_patch.py"} <= selected
    assert "tests/unrelated/test_u0.py" not in selected


def test_coverage_map_extraction_and_hybrid_selection(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    # Create a real coverage.py SQLite schema with dynamic test contexts
    cov_db = tmp_path / ".coverage"
    db = sqlite3.connect(str(cov_db))
    db.executescript(
        """
        CREATE TABLE file (id INTEGER PRIMARY KEY, path TEXT);
        CREATE TABLE context (id INTEGER PRIMARY KEY, context TEXT);
        CREATE TABLE line_bits (file_id INTEGER, context_id INTEGER, numbits BLOB);
        """
    )
    untested_abs = (repo / "nanobot/core/untested.py").resolve().as_posix()
    db.execute("INSERT INTO file VALUES (1, ?)", (untested_abs,))
    db.execute("INSERT INTO context VALUES (1, 'tests/unrelated/test_u3.py::test_u3|run')")
    db.execute("INSERT INTO context VALUES (2, '')")
    db.execute("INSERT INTO line_bits VALUES (1, 1, X'01')")
    db.execute("INSERT INTO line_bits VALUES (1, 2, X'01')")
    db.commit()
    db.close()

    extracted = extract_coverage_map(cov_db, root=repo)
    assert extracted["schema_version"] == 1
    assert extracted["map"] == {"nanobot/core/untested.py": ["tests/unrelated/test_u3.py"]}

    map_path = tmp_path / "python-test-map.json"
    map_path.write_text(json.dumps(extracted), encoding="utf-8")

    # Without coverage map: untested.py has 0 static dependents -> fail-closed to full
    without_map = analyze_impact(["nanobot/core/untested.py"], root=repo)
    assert without_map["mode"] == "full"

    # With coverage map: runtime edge catches dynamic caller test_u3.py
    with_map = analyze_impact(["nanobot/core/untested.py"], root=repo, coverage_map_path=map_path)
    assert with_map["mode"] == "affected"
    assert with_map["coverage_map_used"] is True
    assert "tests/unrelated/test_u3.py" in with_map["selected_tests"]  # type: ignore[operator]


@pytest.mark.parametrize(
    ("kwargs", "changed"),
    [
        ({"event": "push"}, ["nanobot/core/mod_a.py"]),
        ({"event": "workflow_dispatch"}, ["nanobot/core/mod_a.py"]),
        ({"force_full": True}, ["nanobot/core/mod_a.py"]),
        ({}, []),
        ({}, ["conftest.py"]),
        ({}, ["pyproject.toml"]),
        ({}, [".github/workflows/ci.yml"]),
        ({}, ["scripts/ci_impact.py"]),
        ({}, ["nanobot/config/schema.py"]),
        ({}, ["nanobot/core/unmapped_asset.bin"]),
        ({}, ["nanobot/core/untested.py"]),
        ({}, ["nanobot/core/deleted_module.py"]),
    ],
)
def test_fail_closed_fallbacks_return_full(tmp_path: Path, kwargs: dict, changed: list[str]) -> None:
    repo = _make_sample_repo(tmp_path)
    result = analyze_impact(changed, root=repo, **kwargs)
    assert result["mode"] == "full"


def test_high_fanout_falls_back_to_full(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    graph = build_reverse_graph(repo)
    result = analyze_impact(["nanobot/core/mod_a.py"], root=repo, max_ratio=0.05, graph=graph)
    assert result["mode"] == "full"
    assert "high fan-out" in str(result["reason"])


def test_docs_or_webui_only_changes_select_zero_python_tests(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    result = analyze_impact(["docs/ci.md", "webui/src/App.tsx"], root=repo)
    assert result["mode"] == "affected"
    assert result["selected_test_count"] == 0
    assert result["selected_tests"] == []


def test_ci_run_pytest_filters_coverage_and_xdist_for_small_affected_lanes(tmp_path: Path) -> None:
    from scripts.ci_run_pytest import build_affected_pytest_args
    from scripts.ci_run_pytest import main as run_pytest_main

    full_args = [
        "-n", "4", "--dist", "loadfile",
        "--ignore=tests/cli/test_commands.py",
        "--ignore-glob=nanobot/channels/*",
        "--cov=nanobot", "--cov-report=term-missing:skip-covered",
        "-o", "faulthandler_timeout=60",
        "--junitxml=test-results/main.xml",
        "tests/webui", "nanobot/channels",
    ]
    # 1-2 selected files: drop xdist, coverage, ignores, and full roots
    small = build_affected_pytest_args(full_args, ["tests/core/test_mod_b.py"])
    assert small == [
        "-o", "faulthandler_timeout=60",
        "--junitxml=test-results/main.xml",
        "tests/core/test_mod_b.py",
    ]
    # >2 selected files: keep xdist, still drop coverage/ignores/full roots
    larger = build_affected_pytest_args(
        full_args,
        ["tests/core/test_a.py", "tests/core/test_b.py", "tests/core/test_c.py"],
    )
    assert larger[:4] == ["-n", "4", "--dist", "loadfile"]
    assert all(not arg.startswith("--cov") for arg in larger)
    assert all(not arg.startswith("--ignore") for arg in larger)
    assert larger[-3:] == ["tests/core/test_a.py", "tests/core/test_b.py", "tests/core/test_c.py"]

    # Empty affected lane exits 0 cleanly and writes timing report without invoking pytest
    plan_file = tmp_path / "plan.json"
    timing_file = tmp_path / "timing.json"
    plan_file.write_text(
        json.dumps({"mode": "affected", "lanes": {"windows_coordination": []}}),
        encoding="utf-8",
    )
    rc = run_pytest_main([
        "--plan", str(plan_file),
        "--lane", "windows_coordination",
        "--",
        "tests/test_update_stop.py",
        f"--timing-report={timing_file}",
    ])
    assert rc == 0
    assert json.loads(timing_file.read_text(encoding="utf-8"))["skipped"] is True


def test_ci_run_pytest_forces_ctrace_when_cov_context_is_enabled(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import scripts.ci_run_pytest as ci_run_pytest

    plan_file = tmp_path / "plan.json"
    plan_file.write_text(json.dumps({"mode": "full", "lanes": {}}), encoding="utf-8")

    calls: list[tuple[list[str], dict[str, str] | None]] = []

    def fake_run(cmd: list[str], *, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        calls.append((cmd, env))
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(ci_run_pytest.subprocess, "run", fake_run)

    # Unset COVERAGE_CORE + --cov-context + --cov -> appends --cov-context=test and forces ctrace
    monkeypatch.delenv("COVERAGE_CORE", raising=False)
    assert ci_run_pytest.main([
        "--plan", str(plan_file),
        "--lane", "linux_main",
        "--cov-context",
        "--",
        "--cov=nanobot",
        "tests/utils/test_rotating_output.py",
    ]) == 0
    cmd, env = calls[-1]
    assert "--cov-context=test" in cmd
    assert env is not None
    assert env["COVERAGE_CORE"] == "ctrace"

    # Existing COVERAGE_CORE=sysmon is overridden to ctrace when --cov-context is enabled
    monkeypatch.setenv("COVERAGE_CORE", "sysmon")
    assert ci_run_pytest.main([
        "--plan", str(plan_file),
        "--lane", "serial_cli",
        "--cov-context",
        "--",
        "--cov=nanobot",
        "--cov-append",
        "tests/cli/test_commands.py",
    ]) == 0
    cmd, env = calls[-1]
    assert "--cov-context=test" in cmd
    assert env is not None
    assert env["COVERAGE_CORE"] == "ctrace"

    # Without --cov-context (e.g. PR full mode), do not force COVERAGE_CORE or add --cov-context=test
    monkeypatch.delenv("COVERAGE_CORE", raising=False)
    assert ci_run_pytest.main([
        "--plan", str(plan_file),
        "--lane", "linux_main",
        "--",
        "--cov=nanobot",
        "tests/utils/test_rotating_output.py",
    ]) == 0
    cmd, env = calls[-1]
    assert "--cov-context=test" not in cmd
    assert env is None

    # --cov-context without any --cov flag leaves command and environment untouched
    assert ci_run_pytest.main([
        "--plan", str(plan_file),
        "--lane", "linux_main",
        "--cov-context",
        "--",
        "-q",
        "tests/utils/test_rotating_output.py",
    ]) == 0
    cmd, env = calls[-1]
    assert "--cov-context=test" not in cmd
    assert env is None


def test_ci_run_pytest_cov_context_keeps_subprocess_stderr_clean_and_records_contexts(
    tmp_path: Path,
) -> None:
    repo_root = Path(__file__).resolve().parents[2]
    plan_file = tmp_path / "plan.json"
    plan_file.write_text(json.dumps({"mode": "full", "lanes": {}}), encoding="utf-8")
    cov_db = tmp_path / ".coverage"

    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith("COV_CORE_")
        and k not in {"COVERAGE_PROCESS_START", "COVERAGE_CORE", "PYTEST_ADDOPTS"}
    }
    env["COVERAGE_FILE"] = str(cov_db)
    if sys.version_info < (3, 14):
        # Simulate Python 3.14's default core=sysmon on older interpreters.
        env["COVERAGE_CORE"] = "sysmon"

    result = subprocess.run(
        [
            sys.executable,
            "scripts/ci_run_pytest.py",
            "--plan",
            str(plan_file),
            "--lane",
            "linux_main",
            "--cov-context",
            "--",
            "tests/utils/test_rotating_output.py::test_background_output_environment_redirects_stdout_and_stderr",
            "--cov=nanobot",
            "--cov-fail-under=0",
            "--cov-report=",
        ],
        cwd=repo_root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )

    combined_output = f"{result.stdout}\n{result.stderr}"
    assert result.returncode == 0, combined_output
    assert "no-sysmon-context" not in combined_output
    extracted = extract_coverage_map(cov_db, root=repo_root)
    cov_map = extracted["map"]
    assert isinstance(cov_map, dict)
    assert cov_map.get("nanobot/utils/rotating_output.py") == ["tests/utils/test_rotating_output.py"]
