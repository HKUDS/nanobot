#!/usr/bin/env python3
"""Enforce changed-line diff coverage for Python TIA affected mode.

Reads a ``coverage.py`` SQLite database (``.coverage``) and intersects executable
statements (respecting ``pyproject.toml`` ``exclude_lines``) with added/modified
lines from ``git diff -U0 <base>...<head>`` across production ``nanobot/**/*.py``
files (excluding ``**/tests/**``).

Writes a Markdown report to ``$GITHUB_STEP_SUMMARY`` (when set) and enforces
``>= 75%`` changed-line coverage whenever at least 4 executable changed lines
exist. Passes cleanly as ``N/A`` when fewer than 4 executable changed lines
exist or no coverage data was collected (0 affected tests).
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

import coverage

ROOT = Path(__file__).resolve().parents[1]

_HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def is_production_python_file(rel_path: str) -> bool:
    normalized = rel_path.replace("\\", "/").lstrip("./")
    if not (normalized.startswith("nanobot/") and normalized.endswith(".py")):
        return False
    return "/tests/" not in normalized


def parse_diff_added_lines(diff_text: str) -> dict[str, set[int]]:
    added: dict[str, set[int]] = {}
    current_file: str | None = None
    cur_line = 0
    old_rem = 0
    new_rem = 0

    for line in diff_text.splitlines():
        if old_rem > 0 or new_rem > 0:
            if line.startswith("+"):
                if current_file is not None:
                    added.setdefault(current_file, set()).add(cur_line)
                cur_line += 1
                new_rem = max(0, new_rem - 1)
                continue
            if line.startswith("-"):
                old_rem = max(0, old_rem - 1)
                continue
            if line.startswith(" "):
                cur_line += 1
                old_rem = max(0, old_rem - 1)
                new_rem = max(0, new_rem - 1)
                continue
            if line.startswith("\\"):
                continue
            old_rem = 0
            new_rem = 0

        if line.startswith("+++ "):
            target = line[4:].strip()
            if target == "/dev/null":
                current_file = None
            elif target.startswith("b/"):
                current_file = target[2:].replace("\\", "/")
            else:
                current_file = target.replace("\\", "/")
        elif match := _HUNK_RE.match(line):
            old_rem = 1 if match.group(2) is None else int(match.group(2))
            cur_line = int(match.group(3))
            new_rem = 1 if match.group(4) is None else int(match.group(4))
        elif line.startswith("diff --git "):
            current_file = None

    return added


def _resolve_diff_range(base: str, head: str, *, cwd: Path) -> str:
    """Use ``base..HEAD`` when checked out at GitHub's PR merge commit."""
    try:
        parents = subprocess.run(
            ["git", "rev-list", "--parents", "-n", "1", "HEAD"],
            cwd=cwd,
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        ).stdout.strip().split()
        if len(parents) == 3:
            base_sha = subprocess.run(
                ["git", "rev-parse", f"{base}^{{commit}}"],
                cwd=cwd,
                check=True,
                capture_output=True,
                text=True,
                timeout=30,
            ).stdout.strip()
            head_sha = subprocess.run(
                ["git", "rev-parse", f"{head}^{{commit}}"],
                cwd=cwd,
                check=True,
                capture_output=True,
                text=True,
                timeout=30,
            ).stdout.strip()
            if parents[1] == base_sha and parents[2] == head_sha:
                return f"{base_sha}..HEAD"
    except (OSError, subprocess.SubprocessError):
        pass
    return f"{base}...{head}"


def git_diff_u0(base: str, head: str, *, cwd: Path = ROOT) -> str:
    if not base or not head or base.startswith("-") or head.startswith("-"):
        raise ValueError(f"invalid git diff refs: base={base!r}, head={head!r}")
    diff_range = _resolve_diff_range(base, head, cwd=cwd)
    proc = subprocess.run(
        [
            "git",
            "-c",
            "core.quotepath=false",
            "diff",
            "-U0",
            "--no-color",
            "--no-renames",
            diff_range,
            "--",
        ],
        cwd=cwd,
        check=True,
        capture_output=True,
        timeout=60,
    )
    return proc.stdout.decode("utf-8", errors="replace")


def format_line_ranges(lines: list[int]) -> str:
    if not lines:
        return "-"
    ordered = sorted(set(lines))
    ranges: list[str] = []
    start = ordered[0]
    end = ordered[0]
    for line in ordered[1:]:
        if line == end + 1:
            end = line
        else:
            ranges.append(f"{start}" if start == end else f"{start}-{end}")
            start = line
            end = line
    ranges.append(f"{start}" if start == end else f"{start}-{end}")
    return ", ".join(ranges)


def evaluate_diff_coverage(
    added_lines: dict[str, set[int]],
    coverage_db: Path,
    *,
    root: Path = ROOT,
    min_coverage: float = 75.0,
    min_lines: int = 4,
) -> dict[str, object]:
    prod_files = {
        rel: lines
        for rel, lines in sorted(added_lines.items())
        if is_production_python_file(rel) and lines and (root / rel).is_file()
    }

    if not prod_files:
        return {
            "status": "na",
            "passed": True,
            "reason": "no changed production Python files; skipped",
            "files": [],
            "total_executable": 0,
            "total_covered": 0,
            "coverage_pct": None,
            "min_coverage": min_coverage,
            "min_lines": min_lines,
        }

    if not coverage_db.is_file():
        return {
            "status": "na",
            "passed": True,
            "reason": f"coverage database not found ({coverage_db}); skipped",
            "files": [],
            "total_executable": 0,
            "total_covered": 0,
            "coverage_pct": None,
            "min_coverage": min_coverage,
            "min_lines": min_lines,
        }

    config_path = root / "pyproject.toml"
    cov = coverage.Coverage(
        data_file=str(coverage_db),
        config_file=str(config_path) if config_path.is_file() else False,
    )
    cov.load()
    if not cov.get_data().measured_files():
        return {
            "status": "na",
            "passed": True,
            "reason": "coverage database has no measured files; skipped",
            "files": [],
            "total_executable": 0,
            "total_covered": 0,
            "coverage_pct": None,
            "min_coverage": min_coverage,
            "min_lines": min_lines,
        }

    file_reports: list[dict[str, object]] = []
    total_executable = 0
    total_covered = 0

    for rel, changed in prod_files.items():
        full_path = (root / rel).resolve()
        try:
            _, statements, _, missing, _ = cov.analysis2(str(full_path))
        except coverage.exceptions.CoverageException:
            continue
        changed_exec = sorted(changed & set(statements))
        if not changed_exec:
            continue
        missing_set = set(missing)
        changed_miss = [ln for ln in changed_exec if ln in missing_set]
        covered_count = len(changed_exec) - len(changed_miss)
        total_executable += len(changed_exec)
        total_covered += covered_count
        pct = (covered_count / len(changed_exec)) * 100.0
        file_reports.append(
            {
                "file": rel,
                "executable": len(changed_exec),
                "covered": covered_count,
                "missing_lines": changed_miss,
                "coverage_pct": round(pct, 2),
            }
        )

    if total_executable < min_lines:
        return {
            "status": "na",
            "passed": True,
            "reason": (
                f"only {total_executable} executable changed line(s) "
                f"(< {min_lines} minimum); skipped"
            ),
            "files": file_reports,
            "total_executable": total_executable,
            "total_covered": total_covered,
            "coverage_pct": (
                round((total_covered / total_executable) * 100.0, 2)
                if total_executable > 0
                else None
            ),
            "min_coverage": min_coverage,
            "min_lines": min_lines,
        }

    total_pct = (total_covered / total_executable) * 100.0
    passed = total_pct + 1e-9 >= min_coverage
    return {
        "status": "pass" if passed else "fail",
        "passed": passed,
        "reason": (
            f"{total_covered}/{total_executable} ({total_pct:.1f}%) changed executable lines covered "
            f"(threshold >= {min_coverage:.0f}%)"
        ),
        "files": file_reports,
        "total_executable": total_executable,
        "total_covered": total_covered,
        "coverage_pct": round(total_pct, 2),
        "min_coverage": min_coverage,
        "min_lines": min_lines,
    }


def format_markdown_summary(result: dict[str, object]) -> str:
    status = str(result["status"]).upper()
    reason = str(result["reason"])
    files = result.get("files")
    lines = [
        f"### Python Changed-Line Diff Coverage (`{status}`)",
        "",
        f"- Result: {reason}",
        "",
    ]
    if isinstance(files, list) and files:
        lines.extend(
            [
                "| File | Executable Changed | Covered | Coverage | Missing Lines |",
                "| --- | ---: | ---: | ---: | --- |",
            ]
        )
        for entry in files:
            if not isinstance(entry, dict):
                continue
            missing_lines = entry.get("missing_lines")
            missing_str = (
                format_line_ranges([int(x) for x in missing_lines])
                if isinstance(missing_lines, list) and missing_lines
                else "-"
            )
            lines.append(
                f"| `{entry['file']}` | {entry['executable']} | {entry['covered']} | "
                f"{float(entry['coverage_pct']):.1f}% | `{missing_str}` |"
            )
        total_exec = int(result["total_executable"])  # type: ignore[arg-type]
        total_cov = int(result["total_covered"])  # type: ignore[arg-type]
        pct_val = result["coverage_pct"]
        pct_str = f"{float(pct_val):.1f}%" if isinstance(pct_val, (int, float)) else "N/A"
        lines.append(f"| **Total** | **{total_exec}** | **{total_cov}** | **{pct_str}** | |")
        lines.append("")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="", help="Base git commit SHA or ref")
    parser.add_argument("--head", default="HEAD", help="Head git commit SHA or ref")
    parser.add_argument("--diff-file", type=Path, help="Read unified diff from a file instead of git")
    parser.add_argument("--coverage-db", type=Path, default=Path(".coverage"), help="Path to .coverage file")
    parser.add_argument("--root", type=Path, default=ROOT, help="Repository root directory")
    parser.add_argument("--min-coverage", type=float, default=75.0, help="Minimum changed-line coverage percentage")
    parser.add_argument("--min-lines", type=int, default=4, help="Minimum executable changed lines before enforcing")
    parser.add_argument("--summary-file", type=Path, help="Optional Markdown summary output file")
    args = parser.parse_args(argv)

    root = args.root.resolve()
    if args.diff_file is not None:
        diff_text = args.diff_file.read_text(encoding="utf-8")
    else:
        if not args.base:
            parser.error("--base is required unless --diff-file is provided")
        diff_text = git_diff_u0(args.base, args.head, cwd=root)

    added_lines = parse_diff_added_lines(diff_text)
    result = evaluate_diff_coverage(
        added_lines,
        args.coverage_db,
        root=root,
        min_coverage=args.min_coverage,
        min_lines=args.min_lines,
    )

    markdown = format_markdown_summary(result)
    print(markdown, end="", flush=True)

    summary_target = args.summary_file or (
        Path(env_summary) if (env_summary := os.environ.get("GITHUB_STEP_SUMMARY")) else None
    )
    if summary_target is not None:
        summary_target.parent.mkdir(parents=True, exist_ok=True)
        with open(summary_target, "a", encoding="utf-8") as stream:
            stream.write(markdown)

    if not result["passed"]:
        print(f"ERROR: Python changed-line diff coverage failed: {result['reason']}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
