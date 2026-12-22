from __future__ import annotations

import subprocess
from pathlib import Path

import coverage

from scripts.ci_diff_coverage import (
    evaluate_diff_coverage,
    format_line_ranges,
    format_markdown_summary,
    is_production_python_file,
    main,
    parse_diff_added_lines,
)


def _write(root: Path, rel: str, content: str) -> Path:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return target


def _write_cov_db(db_path: Path, line_map: dict[Path, list[int]]) -> Path:
    data = coverage.CoverageData(basename=str(db_path))
    data.add_lines({str(path.resolve()): lines for path, lines in line_map.items()})
    data.write()
    return db_path


def test_parse_diff_added_lines_hunks_and_deletions() -> None:
    diff_text = """diff --git a/nanobot/core/calc.py b/nanobot/core/calc.py
index 1111111..2222222 100644
--- a/nanobot/core/calc.py
+++ b/nanobot/core/calc.py
@@ -2,0 +3,3 @@ def calc(x):
+    a = x + 1
+    b = a * 2
+    return b
@@ -10,2 +13,0 @@ def old():
-    removed_1 = 1
-    removed_2 = 2
@@ -20 +21 @@ def single():
-    return 0
+    return 1
diff --git a/nanobot/core/deleted.py b/nanobot/core/deleted.py
deleted file mode 100644
--- a/nanobot/core/deleted.py
+++ /dev/null
@@ -1,2 +0,0 @@
-x = 1
-y = 2
diff --git a/tests/core/test_calc.py b/tests/core/test_calc.py
--- a/tests/core/test_calc.py
+++ b/tests/core/test_calc.py
@@ -0,0 +1,2 @@
+def test_calc():
+    assert True
"""
    parsed = parse_diff_added_lines(diff_text)
    assert parsed == {
        "nanobot/core/calc.py": {3, 4, 5, 21},
        "tests/core/test_calc.py": {1, 2},
    }
    assert format_line_ranges([3, 4, 5, 21, 22]) == "3-5, 21-22"
    assert is_production_python_file("nanobot/core/calc.py") is True
    assert is_production_python_file("nanobot/channels/discord/tests/test_d.py") is False
    assert is_production_python_file("tests/core/test_calc.py") is False
    assert is_production_python_file("scripts/ci_diff_coverage.py") is False


def test_evaluate_diff_coverage_pass_and_fail_thresholds(tmp_path: Path) -> None:
    mod = _write(
        tmp_path,
        "nanobot/core/sample.py",
        "\n".join(
            [
                "def compute(flag: bool) -> int:",  # 1
                "    x = 1",  # 2
                "    y = 2",  # 3
                "    if flag:",  # 4
                "        return x + y",  # 5
                "    return x - y",  # 6
                "",
            ]
        ),
    )
    added = {"nanobot/core/sample.py": {2, 3, 4, 5}}

    # 3/4 = 75.0% -> passes threshold
    cov_pass = _write_cov_db(tmp_path / "pass.coverage", {mod: [1, 2, 3, 4, 6]})
    res_pass = evaluate_diff_coverage(added, cov_pass, root=tmp_path)
    assert res_pass["status"] == "pass"
    assert res_pass["passed"] is True
    assert res_pass["total_executable"] == 4
    assert res_pass["total_covered"] == 3
    assert res_pass["coverage_pct"] == 75.0
    summary = format_markdown_summary(res_pass)
    assert "PASS" in summary
    assert "`nanobot/core/sample.py`" in summary
    assert "`5`" in summary

    # 2/4 = 50.0% -> fails threshold
    cov_fail = _write_cov_db(tmp_path / "fail.coverage", {mod: [1, 2, 3]})
    res_fail = evaluate_diff_coverage(added, cov_fail, root=tmp_path)
    assert res_fail["status"] == "fail"
    assert res_fail["passed"] is False
    assert res_fail["total_executable"] == 4
    assert res_fail["total_covered"] == 2
    assert res_fail["coverage_pct"] == 50.0
    files = res_fail["files"]
    assert isinstance(files, list)
    assert files[0]["missing_lines"] == [4, 5]


def test_evaluate_diff_coverage_na_for_small_test_only_or_missing_db(tmp_path: Path) -> None:
    mod = _write(
        tmp_path,
        "nanobot/core/small.py",
        "\n".join(
            [
                "# comment line",  # 1
                "def f() -> int:",  # 2
                "    a = 1",  # 3
                "    b = 2",  # 4
                "    return a + b",  # 5
                "",
            ]
        ),
    )
    other = _write(tmp_path, "nanobot/core/other.py", "VAL = 1\n")
    cov_db = _write_cov_db(tmp_path / ".coverage", {other: [1]})

    # < 4 executable changed lines (only lines 3 and 4, plus comment line 1) -> N/A pass
    res_small = evaluate_diff_coverage(
        {"nanobot/core/small.py": {1, 3, 4}},
        cov_db,
        root=tmp_path,
    )
    assert res_small["status"] == "na"
    assert res_small["passed"] is True
    assert res_small["total_executable"] == 2

    # Test-only diff -> N/A pass
    res_tests_only = evaluate_diff_coverage(
        {"tests/core/test_small.py": {1, 2, 3, 4, 5}},
        cov_db,
        root=tmp_path,
    )
    assert res_tests_only["status"] == "na"
    assert res_tests_only["passed"] is True
    assert res_tests_only["total_executable"] == 0

    # Missing .coverage db (e.g. 0 affected tests) -> N/A pass
    res_no_db = evaluate_diff_coverage(
        {"nanobot/core/small.py": {2, 3, 4, 5}},
        tmp_path / "does-not-exist.coverage",
        root=tmp_path,
    )
    assert res_no_db["status"] == "na"
    assert res_no_db["passed"] is True

    # Ensure mod itself is valid
    assert mod.is_file()


def test_cli_git_diff_end_to_end_and_summary_output(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()

    def git(*args: str) -> str:
        return subprocess.run(
            ["git", *args],
            cwd=repo,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    git("init", "-b", "main")
    git("config", "user.name", "Diff Coverage Test")
    git("config", "user.email", "diff-cov@example.invalid")

    _write(repo, "nanobot/__init__.py", "")
    _write(repo, "nanobot/core/feature.py", "def base() -> int:\n    return 0\n")
    git("add", "--all")
    git("commit", "-m", "base")
    base_sha = git("rev-parse", "HEAD")

    feature_path = _write(
        repo,
        "nanobot/core/feature.py",
        "\n".join(
            [
                "def base() -> int:",
                "    return 0",
                "",
                "def added(x: int) -> int:",
                "    a = x + 1",
                "    b = a + 2",
                "    c = b + 3",
                "    return c",
                "",
            ]
        ),
    )
    git("add", "--all")
    git("commit", "-m", "add feature")
    head_sha = git("rev-parse", "HEAD")

    cov_fail_db = _write_cov_db(tmp_path / "cli_fail.coverage", {feature_path: [1, 2, 4, 5]})
    summary_fail = tmp_path / "summary_fail.md"
    rc_fail = main(
        [
            "--base",
            base_sha,
            "--head",
            head_sha,
            "--coverage-db",
            str(cov_fail_db),
            "--root",
            str(repo),
            "--summary-file",
            str(summary_fail),
        ]
    )
    assert rc_fail == 1
    assert "FAIL" in summary_fail.read_text(encoding="utf-8")

    cov_pass_db = _write_cov_db(tmp_path / "cli_pass.coverage", {feature_path: [1, 2, 4, 5, 6, 7, 8]})
    summary_pass = tmp_path / "summary_pass.md"
    rc_pass = main(
        [
            "--base",
            base_sha,
            "--head",
            head_sha,
            "--coverage-db",
            str(cov_pass_db),
            "--root",
            str(repo),
            "--summary-file",
            str(summary_pass),
        ]
    )
    assert rc_pass == 0
    assert "PASS" in summary_pass.read_text(encoding="utf-8")
