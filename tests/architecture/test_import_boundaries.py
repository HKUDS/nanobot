from __future__ import annotations

import ast
import subprocess
import sys
from pathlib import Path

from scripts.check_import_boundaries import IMPORT_RULES, Violation, find_violations


def test_import_boundary_rules_reject_forbidden_dependencies() -> None:
    for module in (
        "nanobot.agent.loop",
        "nanobot.session.state",
        "nanobot.runtime_admission",
        "nanobot.data_access",
        "nanobot.installation_lock",
    ):
        assert find_violations("from nanobot.update_service import UpdateService", module) == [
            Violation("update-policy-direction", "nanobot.update_service.UpdateService", 1),
        ], module

    assert find_violations("from nanobot.agent.loop import AgentLoop", "nanobot.update_stop") == [
        Violation("update-domain", "nanobot.agent.loop.AgentLoop", 1),
    ]
    assert find_violations("from nanobot.gateway.runtime import GatewayRuntime", "nanobot.update_stop") == []
    assert find_violations("from nanobot.update_stop import watch_gateway_stop", "nanobot.cli.gateway_runtime") == []
    assert find_violations("from nanobot.cli.gateway_runtime import _run_gateway", "nanobot.update_restart") == []
    assert find_violations("from nanobot.agent.loop import AgentLoop", "nanobot.update_restart") == [
        Violation("update-restart-adapter", "nanobot.agent.loop.AgentLoop", 1),
    ]

    adapter_spellings = [
        ("import nanobot.webui.metadata", "nanobot.webui.metadata", 1),
        ("from nanobot import webui", "nanobot.webui", 1),
        ("from nanobot.webui import metadata", "nanobot.webui.metadata", 1),
        ("from .. import webui", "nanobot.webui", 1),
        ("from ..webui import metadata", "nanobot.webui.metadata", 1),
        ("def load():\n    from nanobot.cli import gateway", "nanobot.cli.gateway", 2),
        ("import importlib\nimportlib.import_module('nanobot.webui.metadata')", "nanobot.webui.metadata", 2),
        (
            "import importlib as modules\nmodules.import_module(name='nanobot.webui.metadata')",
            "nanobot.webui.metadata",
            2,
        ),
        (
            "from importlib import import_module as load\nload('..webui.metadata', __package__)",
            "nanobot.webui.metadata",
            2,
        ),
        (
            "from importlib import import_module\nimport_module('..webui.metadata', package='nanobot.agent')",
            "nanobot.webui.metadata",
            2,
        ),
        ("__import__('nanobot.webui.metadata')", "nanobot.webui.metadata", 1),
        ("import builtins as imports\nimports.__import__('nanobot.webui.metadata')", "nanobot.webui.metadata", 2),
    ]
    for source, target, line in adapter_spellings:
        assert find_violations(source, "nanobot.agent.loop") == [
            Violation("core-execution", target, line),
        ], source

    for source in (
        "from typing import TYPE_CHECKING as TC\nif TC:\n    from nanobot.webui import metadata",
        "import typing as t\nif t.TYPE_CHECKING:\n    from nanobot.webui import metadata",
    ):
        assert find_violations(source, "nanobot.agent.runner") == [
            Violation("core-execution", "nanobot.webui.metadata", 3),
        ], source

    for module, rule in (
        ("nanobot.session.manager", "session-storage"),
        ("nanobot.session.recovery", "session-storage"),
        ("nanobot.session.sqlite_store", "session-storage"),
        ("nanobot.session.sqlite_catalog", "session-storage"),
        ("nanobot.session.sqlite_archive", "session-storage"),
        ("nanobot.session.state", "session-storage"),
        ("nanobot.cron.bound_runner", "cron-services"),
        ("nanobot.triggers.local_runner", "trigger-services"),
        ("nanobot.utils.restart", "core-utilities"),
        ("nanobot.security.workspace_policy", "security-primitives"),
        ("nanobot.agent.turn_delivery", "core-execution"),
        ("nanobot.agent.tool_assembly", "core-execution"),
        ("nanobot.channels.notification_routes", "channel-routing-contracts"),
        ("nanobot.config.schema", "configuration-contracts"),
        ("nanobot.agent.tools.cli_apps_config", "tool-configuration-contracts"),
        ("nanobot.providers.generation", "shared-primitives"),
    ):
        assert find_violations("from nanobot.cli import gateway", module) == [
            Violation(rule, "nanobot.cli.gateway", 1),
        ], module

    for source, target in (
        ("from nanobot.agent.tools.web_config import WebToolsConfig", "nanobot.agent.tools.web_config.WebToolsConfig"),
        ("from nanobot.agent.tools.shell_config import ExecToolConfig", "nanobot.agent.tools.shell_config.ExecToolConfig"),
        ("from nanobot.agent.tools.loader import ToolLoader", "nanobot.agent.tools.loader.ToolLoader"),
        ("from nanobot.agent.tools.runtime_control import AgentRuntimeControl", "nanobot.agent.tools.runtime_control.AgentRuntimeControl"),
    ):
        assert find_violations(source, "nanobot.agent.loop") == [
            Violation("core-execution-tool-config", target, 1),
        ], source

    for module, rule in (
        ("nanobot.cron.bound_runner", "cron-services"),
        ("nanobot.triggers.local_runner", "trigger-services"),
        ("nanobot.utils.restart", "core-utilities"),
    ):
        assert find_violations("from nanobot.webui import metadata", module) == [
            Violation(rule, "nanobot.webui.metadata", 1),
        ], module

    assert find_violations("from nanobot.config import schema", "nanobot.utils.file_io") == [
        Violation("shared-primitives", "nanobot.config.schema", 1),
    ]
    assert find_violations("from nanobot.cli import gateway", "nanobot.utils.file_io") == [
        Violation("core-utilities", "nanobot.cli.gateway", 1),
        Violation("shared-primitives", "nanobot.cli.gateway", 1),
    ]

    for dependency in (
        "nanobot.bus.outbound_events.ProgressEvent",
        "nanobot.command.router",
        "nanobot.pairing.events.PairingChanged",
        "nanobot.session.webui_turns.clear_websocket_turn_if_current",
        "nanobot.webui.transcript.WebUITranscriptRecorder",
        "nanobot.webui.outbound_wire.project_notification",
    ):
        mod, name = dependency.rsplit(".", 1)
        src = f"from {mod} import {name}\n"
        assert find_violations(src, "nanobot.channels.websocket.runtime") == [
            Violation("websocket-transport", dependency, 1),
        ], dependency
        assert find_violations(src, "nanobot.webui.outbound_delivery") == []

    for source in (
        "from nanobot.config.schema import Base",
        "from ...config.schema import Base as ConfigBase",
    ):
        assert find_violations(source, "nanobot.agent.tools.shell") == [
            Violation("tool-config-base", "nanobot.config.schema.Base", 1),
        ]
    assert find_violations("from nanobot.config_base import Base", "nanobot.agent.tools.shell") == []

    # MessageTool and ImageGenerationTool route scoped file ops through execution/files.py
    for module in ("nanobot.agent.tools.message", "nanobot.agent.tools.image_generation"):
        assert find_violations("from nanobot.security.workspace_access import current_tool_workspace", module) == [
            Violation("file-tool-execution", "nanobot.security.workspace_access.current_tool_workspace", 1),
        ], module
        assert find_violations("from nanobot.agent.tools.path_utils import resolve_workspace_path", module) == [
            Violation("file-tool-execution", "nanobot.agent.tools.path_utils.resolve_workspace_path", 1),
        ], module


def test_allowed_runtime_and_configuration_dependencies() -> None:
    config_imports = (
        "from nanobot.agent.tools.cli_apps_config import CliAppsToolConfig\n"
        "from nanobot.agent.tools.filesystem_config import FileToolsConfig\n"
        "from nanobot.agent.tools.image_generation_config import ImageGenerationToolConfig\n"
        "from nanobot.agent.tools.shell_config import ExecToolConfig\n"
        "from nanobot.agent.tools.web_config import WebToolsConfig\n"
    )
    assert find_violations(config_imports, "nanobot.config.schema") == []

    allowed_cases = [
        ("nanobot.agent.loop", "from nanobot.session.recovery import RecoveryAdmission"),
        ("nanobot.agent.tools.filesystem", "from nanobot.execution import files"),
        ("nanobot.execution.files", "from os import scandir"),
        ("nanobot.session.manager", "from nanobot.providers.base import ProviderConversationState"),
        ("nanobot.session.webui_turns", "from nanobot.webui import transcript"),
        ("nanobot.cli.gateway_runtime", "from nanobot.agent.loop import AgentLoop"),
        ("nanobot.channels.websocket.runtime", "from nanobot.webui import inbound_commands"),
        ("nanobot.agent.tools.cli_apps_config", "from nanobot.config_base import Base"),
        ("nanobot.agent.turn_delivery", "from nanobot.channels.notification_routes import notification_metadata"),
        ("nanobot.triggers.local_types", "from nanobot.channels.notification_routes import notification_metadata"),
    ]
    for module, source in allowed_cases:
        assert find_violations(source, module) == [], f"{module}: {source}"


def test_cli_reports_violations_and_accepts_valid_config_imports(tmp_path: Path) -> None:
    repo_root = Path(__file__).resolve().parents[2]
    violation_cases = [
        ("nanobot/agent/tools/search.py", "from os import scandir as entries", "file-tool-execution", "os.scandir", 1),
        ("nanobot/agent/runner.py", "import nanobot.webui.metadata", "core-execution", "nanobot.webui.metadata", 1),
        (
            "nanobot/agent/loop.py",
            "import importlib\nif importlib.import_module('nanobot.webui.metadata'):\n    pass",
            "core-execution", "nanobot.webui.metadata", 2,
        ),
        (
            "nanobot/agent/loop.py",
            "if __import__('nanobot.webui.metadata'):\n    pass",
            "core-execution", "nanobot.webui.metadata", 1,
        ),
        ("nanobot/session/manager.py", "from nanobot.cli import gateway", "session-storage", "nanobot.cli.gateway", 1),
        (
            "nanobot/channels/notification_routes.py",
            "from nanobot.channels.slack.runtime import SlackChannel",
            "channel-routing-contracts", "nanobot.channels.slack.runtime.SlackChannel", 1,
        ),
        (
            "nanobot/channels/notification_routes.py",
            "from nanobot.agent.turn_delivery import TurnRoute",
            "channel-routing-contracts", "nanobot.agent.turn_delivery.TurnRoute", 1,
        ),
        ("nanobot/security/__init__.py", "from ..cli import gateway", "security-primitives", "nanobot.cli.gateway", 1),
        (
            "nanobot/channels/websocket/runtime.py",
            "import importlib as modules\nmodules.import_module('nanobot.command.router')",
            "websocket-transport", "nanobot.command.router", 2,
        ),
        (
            "nanobot/agent/tools/shell.py",
            "from ...config.schema import Base as ConfigBase",
            "tool-config-base", "nanobot.config.schema.Base", 1,
        ),
        (
            "nanobot/channels/telegram/runtime.py",
            "from nanobot.config.schema import Base",
            "tool-config-base", "nanobot.config.schema.Base", 1,
        ),
        (
            "nanobot/config/schema.py",
            "from nanobot.agent.tools.shell import ExecTool",
            "configuration-contracts", "nanobot.agent.tools.shell.ExecTool", 1,
        ),
        (
            "nanobot/agent/tools/cli_apps_config.py",
            "from .cli_apps import CliAppsTool",
            "tool-configuration-contracts", "nanobot.agent.tools.cli_apps.CliAppsTool", 1,
        ),
        (
            "nanobot/agent/tools/web_config.py",
            "from nanobot.config.schema import Config",
            "tool-configuration-contracts", "nanobot.config.schema.Config", 1,
        ),
        (
            "nanobot/providers/oauth_catalog_cache.py",
            "from nanobot.providers import openai_codex_provider",
            "oauth-catalog-cache", "nanobot.providers.openai_codex_provider", 1,
        ),
    ]
    for i, (relative, source, rule, target, line) in enumerate(violation_cases):
        case_dir = tmp_path / f"violation_{i}"
        path = case_dir / relative
        path.parent.mkdir(parents=True)
        path.write_text(source + "\n", encoding="utf-8")

        result = subprocess.run(
            [sys.executable, "-m", "scripts.check_import_boundaries", "--root", str(case_dir)],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 1, relative
        assert result.stderr.strip() == f"{relative}:{line}: [{rule}] must not import {target}"

    ok_dir = tmp_path / "valid_config"
    ok_path = ok_dir / "nanobot/config/schema.py"
    ok_path.parent.mkdir(parents=True)
    ok_path.write_text("from nanobot.agent.tools.cli_apps_config import CliAppsToolConfig\n", encoding="utf-8")
    ok_result = subprocess.run(
        [sys.executable, "-m", "scripts.check_import_boundaries", "--root", str(ok_dir)],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok_result.returncode == 0, ok_result.stderr


def test_core_and_session_storage_do_not_load_adapters_at_runtime(tmp_path: Path) -> None:
    repo_root = Path(__file__).resolve().parents[2]
    session_probe = (
        "import json, sys\n"
        "from pathlib import Path\n"
        "import nanobot.session.state\n"
        "from nanobot.session.manager import SessionManager\n"
        f"SessionManager(Path({str(tmp_path)!r}))\n"
        "leaks = sorted(m for m in sys.modules if m.startswith(('nanobot.webui', 'nanobot.channels', 'nanobot.cli', 'nanobot.gateway')))\n"
        "print(json.dumps(leaks))\n"
    )
    session_result = subprocess.run(
        [sys.executable, "-c", session_probe],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )
    assert session_result.stdout.strip() == "[]"

    loop_probe = (
        "import json, sys\n"
        "import nanobot.agent.loop\n"
        "leaks = sorted(m for m in sys.modules if m.startswith('nanobot.webui'))\n"
        "print(json.dumps(leaks))\n"
    )
    loop_result = subprocess.run(
        [sys.executable, "-c", loop_probe],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )
    assert loop_result.stdout.strip() == "[]"


def _module_or_symbol_exists(repo_root: Path, dotted: str) -> bool:
    parts = dotted.split(".")
    for idx in range(len(parts), 0, -1):
        prefix = Path(*parts[:idx])
        candidate = (repo_root / prefix).with_suffix(".py")
        if not candidate.is_file():
            candidate = repo_root / prefix / "__init__.py"
        if not candidate.is_file():
            continue
        if idx == len(parts):
            return True
        if idx != len(parts) - 1:
            return False
        symbol = parts[-1]
        tree = ast.parse(candidate.read_text(encoding="utf-8"), filename=str(candidate))
        defined: set[str] = set()
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                defined.add(node.name)
            elif isinstance(node, ast.Assign):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        defined.add(target.id)
            elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
                defined.add(node.target.id)
            elif isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    defined.add(alias.asname or alias.name)
        return symbol in defined
    return False


def test_import_boundary_rules_reference_existing_modules() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    stale: list[str] = []
    for rule in IMPORT_RULES:
        for group, entries in (
            ("sources", rule.sources),
            ("forbidden", rule.forbidden),
            ("allowed_targets", rule.allowed_targets),
        ):
            for entry in entries:
                if not (entry == "nanobot" or entry.startswith("nanobot.")):
                    continue
                if not _module_or_symbol_exists(repo_root, entry):
                    stale.append(f"[{rule.name}] {group}: {entry}")
    assert not stale, "Stale nanobot import boundary entries:\n" + "\n".join(stale)
