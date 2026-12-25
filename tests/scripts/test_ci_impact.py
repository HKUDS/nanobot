from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from scripts.ci_coverage_map import extract_coverage_map
from scripts.ci_impact import (
    PYTHON_TEST_MATRIX,
    analyze_impact,
    build_python_test_matrix,
    build_reverse_graph,
)


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def _make_sample_repo(tmp_path: Path) -> Path:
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

    _write(
        tmp_path,
        "nanobot/core/typed_only.py",
        "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from nanobot.providers.alpha import AlphaProvider\n",
    )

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

    for idx in range(12):
        _write(tmp_path, f"tests/unrelated/test_u{idx}.py", f"def test_u{idx}():\n    assert True\n")

    return tmp_path


def test_static_impact_graph_selection_and_isolation(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)

    transitive = analyze_impact(["nanobot/core/mod_a.py"], root=repo)
    assert transitive["mode"] == "affected"
    selected = set(transitive["selected_tests"])  # type: ignore[arg-type]
    assert "tests/core/test_mod_b.py" in selected
    assert "tests/core/test_mod_c.py" in selected
    assert "tests/core/test_string_patch.py" in selected
    assert "tests/architecture/test_boundaries.py" in selected
    assert "tests/providers/test_beta.py" not in selected
    assert "tests/unrelated/test_u0.py" not in selected

    barrel = analyze_impact(["nanobot/providers/alpha.py"], root=repo)
    assert barrel["mode"] == "affected"
    barrel_selected = set(barrel["selected_tests"])  # type: ignore[arg-type]
    assert "tests/providers/test_alpha.py" in barrel_selected
    assert "tests/providers/test_registry.py" in barrel_selected
    assert "tests/providers/test_beta.py" not in barrel_selected
    assert "tests/core/test_typed_only.py" not in barrel_selected

    channel = analyze_impact(["nanobot/channels/discord/runtime.py"], root=repo)
    assert channel["mode"] == "affected"
    channel_selected = set(channel["selected_tests"])  # type: ignore[arg-type]
    assert "nanobot/channels/discord/tests/test_discord.py" in channel_selected
    assert "tests/channels/test_channel_contract.py" in channel_selected
    assert "nanobot/channels/telegram/tests/test_telegram.py" not in channel_selected
    lanes = channel["lanes"]
    assert isinstance(lanes, dict)
    assert lanes["windows_installers"] == []
    assert lanes["windows_update_jobs"] == []
    assert lanes["windows_process"] == []
    assert "nanobot/channels/discord/tests/test_discord.py" in lanes["windows_clients"]

    conftest = analyze_impact(["tests/core/conftest.py"], root=repo)
    assert conftest["mode"] == "affected"
    conftest_selected = set(conftest["selected_tests"])  # type: ignore[arg-type]
    assert {
        "tests/core/test_mod_b.py",
        "tests/core/test_mod_c.py",
        "tests/core/test_string_patch.py",
    } <= conftest_selected
    assert "tests/unrelated/test_u0.py" not in conftest_selected

    helper = "tests/agent/runner_helpers.py"
    core = "tests/agent/test_runner_core.py"
    continuation = "tests/agent/test_runner_goal_continue.py"
    _write(repo, helper, "def make_run_spec():\n    return 1\n")
    for consumer in (core, continuation):
        _write(repo, consumer, "from agent.runner_helpers import make_run_spec\ndef test_run():\n    assert make_run_spec()\n")
    mixed = analyze_impact([helper, core], root=repo)
    assert mixed["mode"] == "affected"
    assert mixed["selected_tests"] == [core, continuation]

    non_python = analyze_impact(["docs/ci.md", "ICONS.md", "app/src/routes/+layout.svelte"], root=repo)
    assert non_python["mode"] == "affected"
    assert non_python["selected_test_count"] == 0
    assert non_python["selected_tests"] == []


def test_coverage_map_hybrid_selection_and_fail_closed_fallbacks(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)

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

    without_map = analyze_impact(["nanobot/core/untested.py"], root=repo)
    assert without_map["mode"] == "full"

    with_map = analyze_impact(["nanobot/core/untested.py"], root=repo, coverage_map_path=map_path)
    assert with_map["mode"] == "affected"
    assert with_map["coverage_map_used"] is True
    assert "tests/unrelated/test_u3.py" in with_map["selected_tests"]  # type: ignore[operator]

    _write(repo, "desktop/linux/main.py", "")
    fail_closed_cases: list[tuple[dict, list[str]]] = [
        ({"event": "push"}, ["nanobot/core/mod_a.py"]),
        ({"event": "workflow_dispatch"}, ["nanobot/core/mod_a.py"]),
        ({"force_full": True}, ["nanobot/core/mod_a.py"]),
        ({}, []),
        ({}, ["conftest.py"]),
        ({}, ["pyproject.toml"]),
        ({}, [".github/workflows/ci.yml"]),
        ({}, ["scripts/ci_impact.py"]),
        ({}, ["desktop/linux/main.py", "nanobot/core/mod_a.py"]),
        ({}, ["nanobot/config/schema.py"]),
        ({}, ["nanobot/core/unmapped_asset.bin"]),
        ({}, ["nanobot/core/untested.py"]),
        ({}, ["nanobot/core/deleted_module.py"]),
    ]
    for kwargs, changed in fail_closed_cases:
        result = analyze_impact(changed, root=repo, **kwargs)
        assert result["mode"] == "full", f"Expected full mode for kwargs={kwargs}, changed={changed}"

    graph = build_reverse_graph(repo)
    fanout = analyze_impact(["nanobot/core/mod_a.py"], root=repo, max_ratio=0.05, graph=graph)
    assert fanout["mode"] == "full"
    assert "high fan-out" in str(fanout["reason"])


def test_coverage_map_unions_with_transitive_static_dependents(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    _write(
        repo,
        "tests/test_update_jobs.py",
        "from nanobot.core.mod_b import run_b\ndef test_update_job():\n    assert run_b() == 2\n",
    )
    _write(
        repo,
        "tests/test_install_scripts.py",
        "from nanobot.core.mod_b import run_b\ndef test_install_script():\n    assert run_b() == 2\n",
    )

    map_path = tmp_path / "python-test-map.json"
    map_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "map": {
                    "nanobot/core/mod_a.py": ["tests/unrelated/test_u0.py"],
                    "nanobot/core/mod_c.py": ["tests/unrelated/test_u2.py"],
                },
            }
        ),
        encoding="utf-8",
    )

    result = analyze_impact(["nanobot/core/mod_a.py"], root=repo, coverage_map_path=map_path)
    assert result["mode"] == "affected"
    assert result["coverage_map_used"] is True

    selected = set(result["selected_tests"])  # type: ignore[arg-type]
    assert "tests/unrelated/test_u0.py" in selected
    assert "tests/unrelated/test_u2.py" in selected
    assert "tests/core/test_mod_b.py" in selected
    assert "tests/core/test_mod_c.py" in selected
    assert "tests/test_update_jobs.py" in selected
    assert "tests/test_install_scripts.py" in selected
    assert "tests/unrelated/test_u1.py" not in selected

    lanes = result["lanes"]
    assert isinstance(lanes, dict)
    assert lanes["linux_isolated"] == [
        "tests/test_update_jobs.py",
        "tests/test_install_scripts.py",
    ]
    assert lanes["windows_update_jobs"] == ["tests/test_update_jobs.py"]
    assert lanes["windows_installers"] == ["tests/test_install_scripts.py"]


def test_ci_run_pytest_args_filtering_empty_lane_and_ctrace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import scripts.ci_run_pytest as ci_run_pytest
    from scripts.ci_run_pytest import build_affected_pytest_args

    full_args = [
        "-n", "4", "--dist", "loadfile",
        "--ignore=tests/cli/test_commands.py",
        "--ignore-glob=nanobot/channels/*",
        "--cov=nanobot", "--cov-report=term-missing:skip-covered",
        "-o", "faulthandler_timeout=60",
        "--junitxml=test-results/main.xml",
        "tests/webui", "nanobot/channels",
    ]
    small = build_affected_pytest_args(full_args, ["tests/core/test_mod_b.py"])
    assert small == [
        "-o", "faulthandler_timeout=60",
        "--junitxml=test-results/main.xml",
        "tests/core/test_mod_b.py",
    ]
    larger = build_affected_pytest_args(
        full_args,
        ["tests/core/test_a.py", "tests/core/test_b.py", "tests/core/test_c.py"],
    )
    assert larger[:4] == ["-n", "4", "--dist", "loadfile"]
    assert all(not arg.startswith("--cov") for arg in larger)
    assert all(not arg.startswith("--ignore") for arg in larger)
    assert larger[-3:] == ["tests/core/test_a.py", "tests/core/test_b.py", "tests/core/test_c.py"]

    empty_plan = tmp_path / "empty_plan.json"
    timing_file = tmp_path / "timing.json"
    empty_plan.write_text(
        json.dumps({"mode": "affected", "lanes": {"windows_coordination": []}}),
        encoding="utf-8",
    )
    rc = ci_run_pytest.main([
        "--plan", str(empty_plan),
        "--lane", "windows_coordination",
        "--",
        "tests/test_update_stop.py",
        f"--timing-report={timing_file}",
    ])
    assert rc == 0
    assert json.loads(timing_file.read_text(encoding="utf-8"))["skipped"] is True

    full_plan = tmp_path / "full_plan.json"
    full_plan.write_text(json.dumps({"mode": "full", "lanes": {}}), encoding="utf-8")
    calls: list[tuple[list[str], dict[str, str] | None]] = []

    def fake_run(cmd: list[str], *, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        calls.append((cmd, env))
        return subprocess.CompletedProcess(cmd, 0)

    with monkeypatch.context() as mp:
        mp.setattr(ci_run_pytest.subprocess, "run", fake_run)

        mp.delenv("COVERAGE_CORE", raising=False)
        assert ci_run_pytest.main([
            "--plan", str(full_plan),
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

        mp.setenv("COVERAGE_CORE", "sysmon")
        assert ci_run_pytest.main([
            "--plan", str(full_plan),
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

        mp.delenv("COVERAGE_CORE", raising=False)
        assert ci_run_pytest.main([
            "--plan", str(full_plan),
            "--lane", "linux_main",
            "--",
            "--cov=nanobot",
            "tests/utils/test_rotating_output.py",
        ]) == 0
        cmd, env = calls[-1]
        assert "--cov-context=test" not in cmd
        assert env is None

        assert ci_run_pytest.main([
            "--plan", str(full_plan),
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


def test_build_python_test_matrix_prunes_inactive_vms_and_never_empty(tmp_path: Path) -> None:
    repo = _make_sample_repo(tmp_path)
    _write(repo, "tests/test_install_scripts.py", "def test_install():\n    assert True\n")

    full = analyze_impact(["pyproject.toml"], root=repo)
    assert full["mode"] == "full"
    full_matrix = build_python_test_matrix(full)
    assert len(full_matrix) == 6
    assert full_matrix == [dict(entry) for entry in PYTHON_TEST_MATRIX]

    provider = analyze_impact(["nanobot/providers/alpha.py"], root=repo)
    assert provider["mode"] == "affected"
    provider_matrix = build_python_test_matrix(provider)
    assert [entry["name"] for entry in provider_matrix] == [
        "minimum, 3.11",
        "latest, 3.14 + coverage",
        "Windows, 3.14",
    ]
    assert {entry["lane"] for entry in provider_matrix} == {"linux_main", "windows_core"}

    shared = "nanobot/channels/discord/tests/test_discord.py"
    consumer = "nanobot/channels/discord/tests/test_receipts.py"
    _write(repo, "nanobot/channels/discord/tests/__init__.py", "")
    _write(repo, consumer, "from .test_discord import start_discord\ndef test_receipt():\n    assert start_discord()\n")
    channel_test = analyze_impact([shared], root=repo)
    assert channel_test["mode"] == "affected"
    lanes = channel_test["lanes"]
    assert isinstance(lanes, dict)
    assert lanes["linux_main"] == lanes["windows_clients"] == [shared, consumer]
    channel_matrix = build_python_test_matrix(channel_test)
    assert [entry["name"] for entry in channel_matrix] == [
        "minimum, 3.11",
        "latest, 3.14 + coverage",
        "Windows channels and WebUI, 3.14",
    ]
    assert {entry["lane"] for entry in channel_matrix} == {"linux_main", "windows_clients"}

    isolated = analyze_impact(["tests/test_install_scripts.py"], root=repo)
    assert isolated["mode"] == "affected"
    isolated_matrix = build_python_test_matrix(isolated)
    assert [entry["name"] for entry in isolated_matrix] == [
        "minimum, 3.11",
        "latest, 3.14 + coverage",
        "minimum isolated, 3.11",
        "latest isolated, 3.14",
    ]

    non_python = analyze_impact(["docs/ci.md"], root=repo)
    assert non_python["mode"] == "affected"
    min_matrix = build_python_test_matrix(non_python)
    assert [entry["name"] for entry in min_matrix] == [
        "minimum, 3.11",
        "latest, 3.14 + coverage",
    ]

    plan_file = tmp_path / "provider_plan.json"
    plan_file.write_text(json.dumps(provider), encoding="utf-8")
    gh_out = tmp_path / "github_output.txt"
    env = {**os.environ, "GITHUB_OUTPUT": str(gh_out)}
    proc = subprocess.run(
        [sys.executable, "scripts/ci_impact.py", "--plan-file", str(plan_file)],
        cwd=Path(__file__).resolve().parents[2],
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0
    outputs = dict(
        line.split("=", 1)
        for line in gh_out.read_text(encoding="utf-8").splitlines()
        if "=" in line
    )
    assert json.loads(outputs["python_test_matrix"]) == provider_matrix
