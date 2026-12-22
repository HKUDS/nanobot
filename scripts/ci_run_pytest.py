#!/usr/bin/env python3
"""Execute pytest in full or TIA-affected mode for a single CI lane.

In ``full`` mode (or if the plan file is missing/unreadable), runs the exact
full-suite pytest arguments verbatim (optionally enabling ``--cov-context=test``
on ``main`` pushes to refresh the coverage-context test map).

In ``affected`` mode, runs only the lane's selected test files, stripping
repo-wide coverage thresholds and full-suite collection roots/ignores, and
cleanly skipping pytest when a lane has zero affected tests.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path

_FLAGS_WITH_VALUE = {"-n", "--dist", "-o", "--maxfail"}
_COV_PREFIXES = ("--cov", "--no-cov")
_COV_SKIP_WITH_VALUE = {"--cov-report", "--cov-fail-under"}
_COV_SKIP_PREFIXES = ("--cov-report=", "--cov-fail-under=")


def _extract_timing_report_path(args: list[str]) -> Path | None:
    for idx, arg in enumerate(args):
        if arg.startswith("--timing-report="):
            return Path(arg.split("=", 1)[1])
        if arg == "--timing-report" and idx + 1 < len(args):
            return Path(args[idx + 1])
    return None


def build_affected_pytest_args(
    full_args: list[str],
    selected: list[str],
    *,
    keep_cov: bool = False,
) -> list[str]:
    use_xdist = len(selected) > 2
    filtered: list[str] = []
    has_cov = False
    idx = 0
    while idx < len(full_args):
        arg = full_args[idx]
        if arg.startswith(_COV_PREFIXES):
            if keep_cov:
                if arg == "--cov" and idx + 1 < len(full_args):
                    filtered.extend([arg, full_args[idx + 1]])
                    has_cov = True
                    idx += 2
                    continue
                if arg.startswith("--cov="):
                    filtered.append(arg)
                    has_cov = True
                    idx += 1
                    continue
                if arg == "--cov-append":
                    filtered.append(arg)
                    idx += 1
                    continue
                if arg in _COV_SKIP_WITH_VALUE:
                    idx += 2
                    continue
                if arg.startswith(_COV_SKIP_PREFIXES):
                    idx += 1
                    continue
            idx += 1
            continue
        if arg.startswith(("--ignore=", "--ignore-glob=")):
            idx += 1
            continue
        if arg in {"--ignore", "--ignore-glob"}:
            idx += 2
            continue
        if arg in {"-n", "--dist"}:
            if use_xdist and idx + 1 < len(full_args):
                filtered.extend([arg, full_args[idx + 1]])
            idx += 2
            continue
        if arg.startswith(("-n=", "--dist=")):
            if use_xdist:
                filtered.append(arg)
            idx += 1
            continue
        if arg in _FLAGS_WITH_VALUE:
            if idx + 1 < len(full_args):
                filtered.extend([arg, full_args[idx + 1]])
            idx += 2
            continue
        if arg.startswith("-"):
            filtered.append(arg)
            idx += 1
            continue
        idx += 1
    if keep_cov and has_cov:
        filtered.extend(["--cov-fail-under=0", "--cov-report="])
    return [*filtered, *selected]


def build_full_pytest_invocation(
    pytest_cmd: list[str],
    pytest_args: list[str],
    *,
    cov_context: bool = False,
    base_env: Mapping[str, str] | None = None,
) -> tuple[list[str], dict[str, str] | None]:
    cmd = [*pytest_cmd, *pytest_args]
    has_cov_context = any(a == "--cov-context" or a.startswith("--cov-context=") for a in pytest_args)
    enable_cov_context = has_cov_context or (cov_context and any(a.startswith("--cov") for a in pytest_args))
    if not enable_cov_context:
        return cmd, None
    if not has_cov_context:
        cmd.append("--cov-context=test")
    env = dict(os.environ if base_env is None else base_env)
    # On Python 3.14 coverage.py can default to sysmon, which lacks dynamic test contexts.
    env["COVERAGE_CORE"] = "ctrace"
    return cmd, env


def load_plan(plan_path: Path | None) -> dict[str, object] | None:
    if plan_path is None or not plan_path.is_file():
        return None
    try:
        data = json.loads(plan_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def main(argv: list[str] | None = None) -> int:
    raw = list(sys.argv[1:] if argv is None else argv)
    if "--" in raw:
        split_at = raw.index("--")
        own_args, pytest_args = raw[:split_at], raw[split_at + 1 :]
    else:
        own_args, pytest_args = raw, []

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, help="Path to python-impact.json")
    parser.add_argument("--lane", required=True, help="Lane key in python-impact.json")
    parser.add_argument("--uv", action="store_true", help="Invoke pytest through 'uv run --no-sync python -m pytest'")
    parser.add_argument(
        "--cov-context",
        action="store_true",
        help="Add --cov-context=test when running full coverage mode",
    )
    parser.add_argument(
        "--keep-cov",
        action="store_true",
        help="Keep --cov recording in affected mode with --cov-fail-under=0 and quiet reporting",
    )
    args = parser.parse_args(own_args)

    pytest_cmd = ["uv", "run", "--no-sync", "python", "-m", "pytest"] if args.uv else [sys.executable, "-m", "pytest"]

    plan = load_plan(args.plan)
    if plan is None or plan.get("mode") != "affected":
        cmd, env = build_full_pytest_invocation(pytest_cmd, pytest_args, cov_context=args.cov_context)
        print(f"TIA (full): running full lane '{args.lane}'", flush=True)
        return subprocess.run(cmd, env=env).returncode

    lanes = plan.get("lanes")
    if not isinstance(lanes, dict) or args.lane not in lanes:
        cmd = [*pytest_cmd, *pytest_args]
        print(f"TIA (fallback-full): lane '{args.lane}' missing from plan", flush=True)
        return subprocess.run(cmd).returncode

    selected = [str(p) for p in lanes[args.lane] if isinstance(p, str)]
    if not selected:
        timing_path = _extract_timing_report_path(pytest_args)
        if timing_path is not None:
            timing_path.parent.mkdir(parents=True, exist_ok=True)
            timing_path.write_text(
                json.dumps({"mode": "affected", "lane": args.lane, "skipped": True, "tests": []}, indent=2) + "\n",
                encoding="utf-8",
            )
        print(f"TIA (affected): 0 affected test files for lane '{args.lane}' (skipped cleanly)", flush=True)
        return 0

    affected_args = build_affected_pytest_args(pytest_args, selected, keep_cov=args.keep_cov)
    print(
        f"TIA (affected): running {len(selected)} affected test file(s) for lane '{args.lane}': "
        + ", ".join(selected[:10])
        + (" ..." if len(selected) > 10 else ""),
        flush=True,
    )
    return subprocess.run([*pytest_cmd, *affected_args]).returncode


if __name__ == "__main__":
    raise SystemExit(main())
