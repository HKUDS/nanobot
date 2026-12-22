#!/usr/bin/env python3
"""Conservative, fail-closed Python Test Impact Analysis (TIA).

Combines three complementary dependency sources so changes in module A always
select tests covering indirectly affected modules B and C:
  1. Symbol-aware static AST import + string-reference reverse graph:
     - Resolves lazy ``__init__.py`` barrels (``_EXPORTS`` / ``_LAZY_IMPORTS`` /
       direct re-exports) by imported symbol so importing ``LLMProvider`` from
       ``nanobot.providers`` does not falsely couple to every provider backend.
     - Skips ``if TYPE_CHECKING:`` blocks (full ``basedpyright`` still checks
       every type annotation across the entire repository).
     - Captures relative imports, function-local imports, and dotted string
       targets (``monkeypatch.setattr("nanobot.x.y", ...)``, ``patch(...)``).
  2. Audited dynamic-plugin / fixture / subprocess edges.
  3. Optional runtime coverage-context map (``python-test-map.json``) exported
     from ``main`` via ``pytest --cov=nanobot --cov-context=test``.

Any global/foundation change, unknown Python-domain asset, unmapped production
module, non-PR event, or high-fanout change (>50% of test files) conservatively
falls back to ``mode="full"``.
"""

from __future__ import annotations

import argparse
import ast
import html
import json
import os
import re
import subprocess
from collections import defaultdict, deque
from fnmatch import fnmatchcase
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

SERIAL_CLI_TESTS = (
    "tests/cli/test_cli_input.py",
    "tests/cli/test_desktop_target.py",
    "tests/cli/test_desktop_target_entrypoints.py",
    "tests/cli/test_commands.py",
)
ISOLATED_TESTS = (
    "tests/test_update_jobs.py",
    "tests/test_install_scripts.py",
)
WINDOWS_PROCESS_TESTS = (
    "tests/tools/test_exec_platform.py",
    "tests/cli/test_wsl_browser.py",
    "tests/gateway/test_runtime.py",
)
WINDOWS_COORDINATION_TESTS = (
    "tests/test_installation_lock.py",
    "tests/test_update_profiles.py",
    "tests/test_update_stop.py",
)

PYTHON_TEST_MATRIX: tuple[dict[str, object], ...] = (
    {
        "name": "minimum, 3.11",
        "os": "ubuntu-latest",
        "python-version": "3.11",
        "coverage": False,
        "lane": "linux_main",
        "pytest_args": (
            "-n 4 --dist loadfile "
            "--ignore=tests/cli/test_commands.py "
            "--ignore=tests/cli/test_cli_input.py "
            "--ignore=tests/cli/test_desktop_target.py "
            "--ignore=tests/cli/test_desktop_target_entrypoints.py "
            "--ignore=tests/test_update_jobs.py "
            "--ignore=tests/test_install_scripts.py"
        ),
    },
    {
        "name": "latest, 3.14 + coverage",
        "os": "ubuntu-latest",
        "python-version": "3.14",
        "coverage": True,
        "lane": "linux_main",
        "pytest_args": (
            "-n 4 --dist loadfile "
            "--ignore=tests/cli/test_commands.py "
            "--ignore=tests/cli/test_cli_input.py "
            "--ignore=tests/cli/test_desktop_target.py "
            "--ignore=tests/cli/test_desktop_target_entrypoints.py "
            "--ignore=tests/test_update_jobs.py "
            "--ignore=tests/test_install_scripts.py"
        ),
    },
    {
        "name": "minimum isolated, 3.11",
        "os": "ubuntu-latest",
        "python-version": "3.11",
        "coverage": False,
        "linux_isolated": True,
        "lane": "linux_isolated",
        "pytest_args": "-n 4 --dist load tests/test_update_jobs.py tests/test_install_scripts.py",
    },
    {
        "name": "latest isolated, 3.14",
        "os": "ubuntu-latest",
        "python-version": "3.14",
        "coverage": False,
        "linux_isolated": True,
        "lane": "linux_isolated",
        "pytest_args": "-n 4 --dist load tests/test_update_jobs.py tests/test_install_scripts.py",
    },
    {
        "name": "Windows, 3.14",
        "os": "windows-latest",
        "python-version": "3.14",
        "coverage": False,
        "lane": "windows_core",
        "pytest_args": (
            "-n 4 --dist loadfile "
            "--ignore=tests/cli/test_commands.py "
            "--ignore=tests/cli/test_cli_input.py "
            "--ignore=tests/cli/test_desktop_target.py "
            "--ignore=tests/cli/test_desktop_target_entrypoints.py "
            "--ignore=tests/tools/test_exec_platform.py "
            "--ignore=tests/cli/test_wsl_browser.py "
            "--ignore=tests/test_install_scripts.py "
            "--ignore=tests/test_update_jobs.py "
            "--ignore=tests/test_update_profiles.py "
            "--ignore=tests/test_update_stop.py "
            "--ignore=tests/webui "
            "--ignore-glob=nanobot/channels/*"
        ),
    },
    {
        "name": "Windows channels and WebUI, 3.14",
        "os": "windows-latest",
        "python-version": "3.14",
        "coverage": False,
        "windows_clients": True,
        "lane": "windows_clients",
        "pytest_args": "-n 4 --dist loadfile tests/webui nanobot/channels",
    },
)

FULL_SUITE_PATTERNS = (
    ".github/workflows/*",
    "pyproject.toml",
    "uv.lock",
    "hatch_build.py",
    "conftest.py",
    "scripts/ci_scope.py",
    "scripts/ci_gate.py",
    "scripts/ci_impact.py",
    "scripts/ci_coverage_map.py",
    "scripts/ci_run_pytest.py",
    "scripts/pytest_timing.py",
    "scripts/install_channel_dependencies.py",
    "nanobot/__init__.py",
    "nanobot/config/schema.py",
    "nanobot/config/paths.py",
    "nanobot/config/home.py",
    "nanobot/events.py",
    "nanobot/bus/events.py",
)

IGNORED_NON_PYTHON_PATTERNS = (
    "docs/*",
    ".agent/*",
    ".github/ISSUE_TEMPLATE/*",
    "AGENTS.md",
    "CLAUDE.md",
    "COMMUNICATION.md",
    "CONTRIBUTING.md",
    "ICONS.md",
    "SECURITY.md",
    "README.md",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "images/*",
    "webui/*",
    "tui/*",
    "packages/client-events/*",
    "packages/client-core/*",
    "nanobot/channels/*/webui/*",
    "nanobot/channels/*/tests/webui/*",
    "tests/fixtures/sigstore/README.md",
    "tests/fixtures/sigstore/LICENSE",
)

EXPLICIT_DATA_TEST_PATTERNS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("scripts/install.sh", ("tests/test_install_scripts.py",)),
    ("scripts/install.ps1", ("tests/test_install_scripts.py",)),
    ("render.yaml", ("tests/test_docker_config.py",)),
    ("Dockerfile", ("tests/test_docker_config.py", "tests/test_docker_smoke.py")),
    ("Dockerfile.*", ("tests/test_docker_config.py", "tests/test_docker_smoke.py")),
    ("docker-compose*.yml", ("tests/test_docker_config.py", "tests/test_docker_smoke.py")),
    ("deploy/entrypoint.sh", ("tests/test_docker_config.py", "tests/test_docker_smoke.py")),
    ("deploy/render-config.json", ("tests/test_docker_config.py", "tests/test_docker_smoke.py")),
    ("nanobot/update_contract.json", ("tests/test_update_jobs.py", "tests/test_update.py", "tests/test_update_restart.py")),
    ("nanobot/webui/mcp_presets.json", ("tests/webui/test_mcp_presets_api.py",)),
    ("nanobot/command/locales/*.json", ("tests/command/", "tests/webui/")),
    ("tests/webui/fixtures/runtime-config-keys.json", ("tests/webui/",)),
    ("tests/session/fixtures/sqlite_v1.sql", ("tests/session/",)),
    ("tests/fixtures/sigstore/*", ("tests/test_release_trust.py",)),
    ("nanobot/templates/*", ("tests/agent/", "tests/cli/")),
    ("nanobot/skills/*", ("tests/agent/",)),
    ("nanobot/channels/*/channel.toml", ("tests/channels/",)),
    ("nanobot/channels/*/manifest.json", ("tests/channels/",)),
    ("scripts/tool-http-ruff.toml", ("tests/scripts/",)),
    (".github/release-signing-requirements.*", ("tests/test_release_trust.py", "tests/scripts/")),
)

_DOTTED_REF_RE = re.compile(r"\b((?:nanobot|scripts|tests)(?:\.[A-Za-z_][A-Za-z0-9_]*)+)\b")


def is_test_file(rel: str) -> bool:
    name = Path(rel).name
    if not (name.startswith("test_") and name.endswith(".py")):
        return False
    return rel.startswith("tests/") or (rel.startswith("nanobot/channels/") and "/tests/" in rel)


def is_client_test(rel: str) -> bool:
    return rel.startswith("tests/webui/") or rel.startswith("nanobot/channels/")


def _module_name_for_path(rel: str) -> str | None:
    if not rel.endswith(".py"):
        return None
    no_ext = rel[:-3]
    parts = no_ext.split("/")
    if parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts) if parts else None


def discover_python_files(root: Path) -> tuple[list[str], dict[str, str], dict[str, str]]:
    paths: list[str] = []
    for base in ("nanobot", "tests", "scripts"):
        base_dir = root / base
        if not base_dir.is_dir():
            continue
        for path in base_dir.rglob("*.py"):
            if "__pycache__" in path.parts:
                continue
            rel = path.relative_to(root).as_posix()
            paths.append(rel)
    if (root / "conftest.py").is_file():
        paths.append("conftest.py")
    paths.sort()
    mod_to_path: dict[str, str] = {}
    path_to_mod: dict[str, str] = {}
    for rel in paths:
        mod = _module_name_for_path(rel)
        if mod:
            mod_to_path[mod] = rel
            path_to_mod[rel] = mod
    return paths, mod_to_path, path_to_mod


def _resolve_module(name: str, mod_to_path: dict[str, str]) -> str | None:
    current = name
    while current:
        if current in mod_to_path:
            return mod_to_path[current]
        if "." not in current:
            return None
        current = current.rsplit(".", 1)[0]
    return None


def _is_type_checking_guard(node: ast.If) -> bool:
    test = node.test
    if isinstance(test, ast.Name) and test.id == "TYPE_CHECKING":
        return True
    if isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING":
        return True
    return False


def _walk_runtime_nodes(tree: ast.AST):
    stack: list[ast.AST] = [tree]
    while stack:
        node = stack.pop()
        if isinstance(node, ast.If) and _is_type_checking_guard(node):
            stack.extend(node.orelse)
            continue
        yield node
        stack.extend(ast.iter_child_nodes(node))


def _extract_barrel_exports(
    rel: str, tree: ast.AST, current_mod: str | None, mod_to_path: dict[str, str],
) -> dict[str, str]:
    if not (rel.endswith("/__init__.py") and current_mod):
        return {}
    exports: dict[str, str] = {}
    pkg_parts = current_mod.split(".")

    def resolve_target(target_mod: str) -> str | None:
        if target_mod.startswith("."):
            dots = len(target_mod) - len(target_mod.lstrip("."))
            suffix = target_mod[dots:]
            up = dots - 1
            if up > len(pkg_parts):
                return None
            base = pkg_parts[: len(pkg_parts) - up]
            dotted = ".".join([*base, suffix]) if suffix else ".".join(base)
            return _resolve_module(dotted, mod_to_path)
        return _resolve_module(target_mod, mod_to_path)

    for node in _walk_runtime_nodes(tree):
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Dict):
            for key, val in zip(node.value.keys, node.value.values, strict=False):
                if not (isinstance(key, ast.Constant) and isinstance(key.value, str)):
                    continue
                if isinstance(val, ast.Constant) and isinstance(val.value, str):
                    resolved = resolve_target(val.value)
                    if resolved and resolved != rel:
                        exports[key.value] = resolved
                elif (
                    isinstance(val, ast.Tuple)
                    and val.elts
                    and isinstance(val.elts[0], ast.Constant)
                    and isinstance(val.elts[0].value, str)
                ):
                    resolved = resolve_target(val.elts[0].value)
                    if resolved and resolved != rel:
                        exports[key.value] = resolved
        elif isinstance(node, ast.ImportFrom):
            base_dotted: str | None = None
            if node.level > 0:
                up = node.level - 1
                if up <= len(pkg_parts):
                    base = pkg_parts[: len(pkg_parts) - up]
                    base_dotted = ".".join([*base, node.module]) if node.module else ".".join(base)
            elif node.module:
                base_dotted = node.module
            if not base_dotted:
                continue
            for alias in node.names:
                if alias.name == "*":
                    continue
                target = _resolve_module(f"{base_dotted}.{alias.name}", mod_to_path) or _resolve_module(base_dotted, mod_to_path)
                if target and target != rel:
                    exports[alias.asname or alias.name] = target
    return exports


def _extract_dependencies(
    rel: str,
    tree: ast.AST,
    current_mod: str | None,
    mod_to_path: dict[str, str],
    barrel_exports: dict[str, dict[str, str]],
) -> set[str]:
    deps: set[str] = set()
    is_pkg_init = rel.endswith("/__init__.py") or rel == "__init__.py"
    pkg_parts = (current_mod.split(".") if current_mod else []) if is_pkg_init else (
        current_mod.split(".")[:-1] if current_mod and "." in current_mod else []
    )

    def add_mod(dotted: str) -> None:
        resolved = _resolve_module(dotted, mod_to_path)
        if resolved and resolved != rel:
            deps.add(resolved)

    def add_from_import(base_mod: str, imported_names: list[str]) -> None:
        base_file = _resolve_module(base_mod, mod_to_path)
        exports = barrel_exports.get(base_file, {}) if base_file else {}
        for name in imported_names:
            if name == "*":
                if base_file and base_file != rel:
                    deps.add(base_file)
                deps.update(t for t in exports.values() if t != rel)
                continue
            sub_file = mod_to_path.get(f"{base_mod}.{name}")
            if sub_file and sub_file != rel:
                deps.add(sub_file)
                continue
            if name in exports:
                target = exports[name]
                if target != rel:
                    deps.add(target)
                continue
            if base_file and base_file != rel:
                deps.add(base_file)

    for node in _walk_runtime_nodes(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                add_mod(alias.name)
        elif isinstance(node, ast.ImportFrom):
            if node.level > 0:
                up = node.level - 1
                if up <= len(pkg_parts):
                    base_parts = pkg_parts[: len(pkg_parts) - up]
                    prefix = ".".join(base_parts)
                    base_mod = f"{prefix}.{node.module}" if (prefix and node.module) else (node.module or prefix)
                    if base_mod:
                        add_from_import(base_mod, [a.name for a in node.names])
            elif node.module:
                add_from_import(node.module, [a.name for a in node.names])
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            if is_pkg_init and rel in barrel_exports:
                continue
            val = node.value
            if ("nanobot." in val or "scripts." in val or "tests." in val) and len(val) <= 256:
                for match in _DOTTED_REF_RE.findall(val):
                    add_mod(match)
    return deps


def build_reverse_graph(root: Path = ROOT) -> tuple[dict[str, set[str]], list[str]]:
    all_py, mod_to_path, path_to_mod = discover_python_files(root)
    trees: dict[str, ast.AST] = {}
    barrel_exports: dict[str, dict[str, str]] = {}

    for rel in all_py:
        text = (root / rel).read_text(encoding="utf-8", errors="ignore")
        try:
            tree = ast.parse(text, filename=rel)
        except SyntaxError:
            continue
        trees[rel] = tree
        exports = _extract_barrel_exports(rel, tree, path_to_mod.get(rel), mod_to_path)
        if exports:
            barrel_exports[rel] = exports

    reverse: dict[str, set[str]] = defaultdict(set)
    all_tests = [rel for rel in all_py if is_test_file(rel)]

    for rel, tree in trees.items():
        for dep in _extract_dependencies(rel, tree, path_to_mod.get(rel), mod_to_path, barrel_exports):
            reverse[dep].add(rel)

    for rel in all_py:
        if rel.endswith("/conftest.py"):
            prefix = rel.removesuffix("conftest.py")
            for test in all_tests:
                if test.startswith(prefix):
                    reverse[rel].add(test)

    channel_contract_tests = [t for t in all_tests if t.startswith("tests/channels/")]
    provider_contract_tests = [
        t for t in all_tests
        if t.startswith("tests/providers/") and ("registry" in t or "routing" in t)
    ]
    tool_contract_tests = [
        t for t in all_tests
        if t.startswith("tests/tools/") and ("loader" in t or "registry" in t)
    ]
    audio_contract_tests = [
        t for t in all_tests
        if "transcription" in t
    ]

    for rel in all_py:
        if rel.startswith("nanobot/channels/") and not is_test_file(rel):
            parts = rel.split("/")
            if len(parts) >= 4:
                channel = parts[2]
                ch_test_prefix = f"nanobot/channels/{channel}/tests/"
                for test in all_tests:
                    if test.startswith(ch_test_prefix):
                        reverse[rel].add(test)
                reverse[rel].update(channel_contract_tests)
        elif rel.startswith("nanobot/providers/"):
            reverse[rel].update(provider_contract_tests)
        elif rel.startswith("nanobot/agent/tools/"):
            reverse[rel].update(tool_contract_tests)
        elif rel.startswith("nanobot/audio/"):
            reverse[rel].update(audio_contract_tests)

    return reverse, all_tests


def load_coverage_map(path: Path | None) -> dict[str, list[str]]:
    if path is None or not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict) or raw.get("schema_version") != 1:
        return {}
    mapping = raw.get("map")
    if not isinstance(mapping, dict):
        return {}
    return {
        str(src): [str(t) for t in tests if isinstance(t, str)]
        for src, tests in mapping.items()
        if isinstance(src, str) and isinstance(tests, list)
    }


def _expand_targets(targets: tuple[str, ...], all_tests: list[str]) -> set[str]:
    matched: set[str] = set()
    for target in targets:
        if target.endswith("/"):
            matched.update(t for t in all_tests if t.startswith(target))
        elif target in all_tests:
            matched.add(target)
    return matched


def _full_result(reason: str, all_tests: list[str], changed: list[str]) -> dict[str, object]:
    return {
        "mode": "full",
        "reason": reason,
        "changed_files": changed,
        "total_test_files": len(all_tests),
        "selected_test_count": len(all_tests),
        "coverage_map_used": False,
        "affected_modules": [],
        "selected_tests": [],
        "lanes": {},
    }


def analyze_impact(
    changed_paths: list[str],
    *,
    event: str = "pull_request",
    root: Path = ROOT,
    coverage_map_path: Path | None = None,
    force_full: bool = False,
    max_ratio: float = 0.50,
    graph: tuple[dict[str, set[str]], list[str]] | None = None,
) -> dict[str, object]:
    reverse, all_tests = graph if graph is not None else build_reverse_graph(root)
    all_tests_set = set(all_tests)
    normalized = sorted({p.replace("\\", "/") for p in changed_paths if p})

    if force_full:
        return _full_result("explicit full-CI override requested", all_tests, normalized)
    if event != "pull_request":
        return _full_result(f"event={event} always runs full validation", all_tests, normalized)
    if not normalized:
        return _full_result("empty diff; conservative full validation", all_tests, normalized)

    for path in normalized:
        if any(fnmatchcase(path, pat) for pat in FULL_SUITE_PATTERNS):
            return _full_result(f"global/foundation file changed: {path}", all_tests, normalized)

    cov_map = load_coverage_map(coverage_map_path)
    selected_tests: set[str] = set()
    affected_modules: set[str] = set()
    traces: dict[str, list[str]] = {}
    python_prod_changed = False
    relevant_changed: list[str] = []

    for path in normalized:
        if any(fnmatchcase(path, pat) for pat in IGNORED_NON_PYTHON_PATTERNS):
            continue
        relevant_changed.append(path)

        explicit_hit = False
        for pattern, targets in EXPLICIT_DATA_TEST_PATTERNS:
            if fnmatchcase(path, pattern):
                explicit_hit = True
                expanded = _expand_targets(targets, all_tests)
                selected_tests.update(expanded)
                traces[path] = sorted(expanded)[:10]
                if path.startswith("nanobot/channels/") and len(path.split("/")) >= 4:
                    ch_prefix = f"nanobot/channels/{path.split('/')[2]}/tests/"
                    selected_tests.update(t for t in all_tests if t.startswith(ch_prefix))
                break
        if explicit_hit:
            continue

        if not path.endswith(".py"):
            return _full_result(f"unmapped non-Python file in Python domain: {path}", all_tests, normalized)

        if is_test_file(path):
            if path in all_tests_set:
                selected_tests.add(path)
                traces[path] = [path]
            continue

        if not (root / path).is_file():
            return _full_result(
                f"deleted Python module {path}; conservative full validation",
                all_tests,
                normalized,
            )

        if path.startswith("nanobot/"):
            python_prod_changed = True
        file_tests: set[str] = set()
        if path in cov_map:
            affected_modules.add(path)
            for cov_test in cov_map[path]:
                if cov_test in all_tests_set:
                    file_tests.add(cov_test)
            direct_mods: list[str] = []
            for dependent in reverse.get(path, ()):
                if is_test_file(dependent):
                    if dependent in all_tests_set:
                        file_tests.add(dependent)
                else:
                    direct_mods.append(dependent)
                    if len(reverse.get(dependent, ())) <= 15:
                        affected_modules.add(dependent)
                        for cov_test in cov_map.get(dependent, ()):
                            if cov_test in all_tests_set:
                                file_tests.add(cov_test)
            traces[path] = sorted(direct_mods)[:10]
        else:
            queue: deque[str] = deque([path])
            visited: set[str] = {path}
            while queue:
                cur = queue.popleft()
                affected_modules.add(cur)
                for cov_test in cov_map.get(cur, ()):
                    if cov_test in all_tests_set:
                        file_tests.add(cov_test)
                for dependent in reverse.get(cur, ()):
                    if is_test_file(dependent):
                        if dependent in all_tests_set:
                            file_tests.add(dependent)
                    elif dependent not in visited:
                        visited.add(dependent)
                        queue.append(dependent)
            traces[path] = sorted(visited - {path})[:10]

        if path.startswith(("nanobot/", "desktop/")) and not file_tests:
            return _full_result(
                f"production module {path} has no mapped tests; conservative full validation",
                all_tests,
                normalized,
            )
        selected_tests.update(file_tests)

    if not relevant_changed:
        return {
            "mode": "affected",
            "reason": "no Python-relevant files changed",
            "changed_files": normalized,
            "total_test_files": len(all_tests),
            "selected_test_count": 0,
            "coverage_map_used": bool(cov_map),
            "affected_modules": [],
            "selected_tests": [],
            "traces": traces,
            "lanes": {
                "linux_main": [],
                "linux_isolated": [],
                "serial_cli": [],
                "websocket_default": [],
                "windows_core": [],
                "windows_clients": [],
                "windows_process": [],
                "windows_coordination": [],
                "windows_installers": [],
                "windows_update_jobs": [],
            },
        }

    if python_prod_changed:
        selected_tests.update(t for t in all_tests if t.startswith("tests/architecture/"))

    if not selected_tests:
        return _full_result("no affected test files resolved; conservative full validation", all_tests, normalized)

    ratio = len(selected_tests) / max(1, len(all_tests))
    if ratio > max_ratio:
        return _full_result(
            f"high fan-out ({len(selected_tests)}/{len(all_tests)} = {ratio:.0%} > {max_ratio:.0%}); running full suite",
            all_tests,
            normalized,
        )

    ordered = sorted(selected_tests)
    serial_cli = [t for t in SERIAL_CLI_TESTS if t in selected_tests]
    isolated = [t for t in ISOLATED_TESTS if t in selected_tests]
    excluded_main = set(SERIAL_CLI_TESTS) | set(ISOLATED_TESTS)
    linux_main = [t for t in ordered if t not in excluded_main]
    win_process = [t for t in WINDOWS_PROCESS_TESTS if t in selected_tests]
    win_coord = [t for t in WINDOWS_COORDINATION_TESTS if t in selected_tests]
    win_excluded_core = (
        excluded_main
        | set(WINDOWS_PROCESS_TESTS)
        | {"tests/test_update_profiles.py", "tests/test_update_stop.py"}
    )
    win_core = [t for t in ordered if t not in win_excluded_core and not is_client_test(t)]
    win_clients = [t for t in ordered if is_client_test(t)]

    return {
        "mode": "affected",
        "reason": f"selected {len(ordered)}/{len(all_tests)} affected test files ({ratio:.1%})",
        "changed_files": normalized,
        "total_test_files": len(all_tests),
        "selected_test_count": len(ordered),
        "coverage_map_used": bool(cov_map),
        "affected_modules": sorted(affected_modules),
        "selected_tests": ordered,
        "traces": traces,
        "lanes": {
            "linux_main": linux_main,
            "linux_isolated": isolated,
            "serial_cli": serial_cli,
            "websocket_default": [
                t for t in (
                    "nanobot/channels/websocket/tests/test_handshake_disconnect.py",
                    "nanobot/channels/websocket/tests/test_binary_http.py",
                )
                if t in selected_tests
            ],
            "windows_core": win_core,
            "windows_clients": win_clients,
            "windows_process": win_process,
            "windows_coordination": win_coord,
            "windows_installers": ["tests/test_install_scripts.py"] if "tests/test_install_scripts.py" in selected_tests else [],
            "windows_update_jobs": ["tests/test_update_jobs.py"] if "tests/test_update_jobs.py" in selected_tests else [],
        },
    }


def git_changed_paths(event: str, base: str, head: str, *, cwd: Path = ROOT) -> tuple[list[str] | None, str | None]:
    if event == "workflow_dispatch":
        return None, "manual dispatch; full validation"
    if event not in {"pull_request", "push"}:
        raise ValueError(f"unsupported event: {event}")
    if not all(re.fullmatch(r"[0-9a-fA-F]{40}|[0-9a-fA-F]{64}", sha) for sha in (base, head)):
        return None, "invalid or missing commit SHA; conservative full validation"
    diff_range = f"{base}{'...' if event == 'pull_request' else '..'}{head}"
    try:
        diff = subprocess.run(
            ["git", "diff", "--name-only", "--no-renames", "-z", diff_range, "--"],
            cwd=cwd, check=True, capture_output=True, timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return None, f"git diff unavailable ({type(exc).__name__}); conservative full validation"
    paths = [p for p in diff.stdout.decode("utf-8", errors="surrogateescape").split("\0") if p]
    return paths, None


def _lane_flags(result: dict[str, object]) -> dict[str, bool]:
    if result["mode"] != "affected":
        return {
            "linux_isolated_required": True,
            "windows_core_required": True,
            "windows_clients_required": True,
            "windows_process_required": True,
            "windows_installers_required": True,
            "windows_update_jobs_required": True,
        }
    lanes = result.get("lanes")
    if not isinstance(lanes, dict):
        return {
            "linux_isolated_required": True,
            "windows_core_required": True,
            "windows_clients_required": True,
            "windows_process_required": True,
            "windows_installers_required": True,
            "windows_update_jobs_required": True,
        }
    return {
        "linux_isolated_required": bool(lanes.get("linux_isolated")),
        "windows_core_required": bool(lanes.get("windows_core") or lanes.get("windows_coordination") or lanes.get("serial_cli")),
        "windows_clients_required": bool(lanes.get("windows_clients")),
        "windows_process_required": bool(lanes.get("windows_process") or lanes.get("windows_coordination")),
        "windows_installers_required": bool(lanes.get("windows_installers")),
        "windows_update_jobs_required": bool(lanes.get("windows_update_jobs")),
    }


def build_python_test_matrix(result: dict[str, object]) -> list[dict[str, object]]:
    flags = _lane_flags(result)
    lane_required = {
        "linux_main": True,
        "linux_isolated": flags["linux_isolated_required"],
        "windows_core": flags["windows_core_required"],
        "windows_clients": flags["windows_clients_required"],
    }
    return [
        dict(entry)
        for entry in PYTHON_TEST_MATRIX
        if lane_required.get(str(entry["lane"]), True)
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--event", choices=("pull_request", "push", "workflow_dispatch"))
    parser.add_argument("--base", default="")
    parser.add_argument("--head", default="")
    parser.add_argument("--changed", nargs="*", help="Explicit changed file list (skips git diff)")
    parser.add_argument("--changed-files-json", type=Path, help="JSON list of changed paths")
    parser.add_argument("--plan-file", type=Path, help="Read an existing impact plan JSON instead of recomputing")
    parser.add_argument("--coverage-map", type=Path, help="Optional coverage-context JSON map from main")
    parser.add_argument("--force-full", action="store_true")
    parser.add_argument("--max-ratio", type=float, default=0.50)
    parser.add_argument("--output", type=Path, help="Write JSON plan to this file")
    parser.add_argument("--lane", help="Print newline-separated test files for one lane (or FULL)")
    args = parser.parse_args()

    if args.plan_file is not None:
        result = json.loads(args.plan_file.read_text(encoding="utf-8"))
    else:
        if not args.event:
            parser.error("--event is required unless --plan-file is provided")
        if args.changed is not None:
            changed: list[str] | None = list(args.changed)
            diff_error = None
        elif args.changed_files_json is not None:
            if args.changed_files_json.is_file():
                raw = json.loads(args.changed_files_json.read_text(encoding="utf-8"))
                changed = [str(p) for p in raw] if isinstance(raw, list) else None
                diff_error = None if changed is not None else "invalid changed-files JSON"
            else:
                changed = None
                diff_error = "changed-files JSON missing; conservative full validation"
        else:
            changed, diff_error = git_changed_paths(args.event, args.base, args.head)

        if changed is None:
            _, all_tests = build_reverse_graph(ROOT)
            result = _full_result(diff_error or "git diff unavailable", all_tests, [])
        else:
            result = analyze_impact(
                changed,
                event=args.event,
                coverage_map_path=args.coverage_map,
                force_full=args.force_full,
                max_ratio=args.max_ratio,
            )

    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, indent=2, ensure_ascii=True) + "\n", encoding="utf-8")

    if args.lane:
        if result["mode"] == "full":
            print("FULL")
        else:
            lanes = result["lanes"]
            assert isinstance(lanes, dict)
            print("\n".join(lanes.get(args.lane, [])))
    else:
        summary_view = {k: v for k, v in result.items() if k != "selected_tests"}
        summary_view["selected_tests_preview"] = result["selected_tests"][:25]  # type: ignore[index]
        print(json.dumps(summary_view, indent=2, ensure_ascii=True))

    matrix = build_python_test_matrix(result)
    if gh_out := os.environ.get("GITHUB_OUTPUT"):
        flags = _lane_flags(result)
        matrix_json = json.dumps(matrix, separators=(",", ":"), ensure_ascii=True)
        with open(gh_out, "a", encoding="utf-8") as stream:
            stream.write(f"python_impact_mode={result['mode']}\n")
            for key, value in flags.items():
                stream.write(f"{key}={str(value).lower()}\n")
            stream.write(f"python_test_matrix={matrix_json}\n")
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as stream:
            stream.write(
                f"### Python Test Impact Analysis (`{result['mode']}`)\n\n"
                f"- Reason: `{html.escape(str(result['reason']))}`\n"
                f"- Selected test files: **{result['selected_test_count']} / {result['total_test_files']}**\n"
                f"- Scheduled Python matrix VMs: **{len(matrix)} / {len(PYTHON_TEST_MATRIX)}**\n"
                f"- Coverage-context map used: `{result['coverage_map_used']}`\n\n"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
