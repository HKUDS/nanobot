#!/usr/bin/env python3
"""Extract a compact source-file -> test-files mapping from coverage.py dynamic contexts.

When pytest runs on ``main`` with ``--cov=nanobot --cov-context=test``, coverage.py
records the exact pytest nodeid for every executed source line in its SQLite
``.coverage`` database. Exporting this map allows PR Test Impact Analysis to union
runtime execution edges (including importlib, entry_points, dependency injection,
and monkeypatch) with the static AST reverse-dependency graph.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from collections import defaultdict
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _normalize_repo_path(raw: str, root: Path) -> str | None:
    candidate = raw.replace("\\", "/")
    root_posix = root.resolve().as_posix().rstrip("/") + "/"
    if candidate.startswith(root_posix):
        candidate = candidate[len(root_posix):]
    elif candidate.startswith("./"):
        candidate = candidate[2:]
    if candidate.startswith(("nanobot/", "scripts/", "tests/")) or candidate == "conftest.py":
        return candidate
    return None


def _test_file_from_context(context: str) -> str | None:
    if not context or "|" not in context:
        nodeid = context
    else:
        nodeid = context.split("|", 1)[0]
    if "::" not in nodeid:
        return None
    test_file = nodeid.split("::", 1)[0].replace("\\", "/")
    if test_file.endswith(".py") and (test_file.startswith("tests/") or "/tests/" in test_file):
        return test_file
    return None


def extract_coverage_map(coverage_db: Path, *, root: Path = ROOT) -> dict[str, object]:
    """Read a combined coverage.py SQLite file with dynamic test contexts."""
    if not coverage_db.is_file():
        raise FileNotFoundError(f"Coverage database not found: {coverage_db}")
    mapping: dict[str, set[str]] = defaultdict(set)
    with closing(sqlite3.connect(str(coverage_db))) as db:
        rows = db.execute(
            """
            SELECT DISTINCT f.path, c.context
            FROM line_bits lb
            JOIN file f ON f.id = lb.file_id
            JOIN context c ON c.id = lb.context_id
            WHERE c.context != ''
            """
        ).fetchall()
    for raw_file, context in rows:
        source_path = _normalize_repo_path(str(raw_file), root)
        test_file = _test_file_from_context(str(context))
        if source_path and test_file:
            mapping[source_path].add(test_file)
    return {
        "schema_version": 1,
        "source_files": len(mapping),
        "test_files": len({t for tests in mapping.values() for t in tests}),
        "map": {src: sorted(tests) for src, tests in sorted(mapping.items())},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--coverage-db", type=Path, default=Path(".coverage"))
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    data = extract_coverage_map(args.coverage_db)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=True) + "\n", encoding="utf-8")
    print(f"Exported coverage test map: {data['source_files']} source files -> {data['test_files']} test files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
