import asyncio
import json
import re
import shlex
import signal
import sys
import urllib.error
from contextlib import contextmanager, nullcontext, suppress
from functools import cached_property
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import urlparse
from uuid import uuid4

import pytest
import typer
from typer.testing import CliRunner

from nanobot.agent.memory import MemoryStore
from nanobot.agent.subagent import SubagentManager
from nanobot.agent.tools.mcp_metadata import MCPRuntimeSnapshot
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import TurnFailureNotice
from nanobot.bus.queue import MessageBus
from nanobot.cli import commands as cli_commands
from nanobot.cli import gateway_runtime as cli_gateway_runtime
from nanobot.cli import provider as provider_commands
from nanobot.cli import tty as cli_tty
from nanobot.cli import webui as cli_webui
from nanobot.cli import webui_support as cli_webui_support
from nanobot.cli.commands import app
from nanobot.config.live_settings import SettingsStore
from nanobot.config.schema import AgentDefaults, Config
from nanobot.cron.service import CronJobSkippedError
from nanobot.cron.session_turns import CRON_DEFER_UNTIL_IDLE_META, CRON_TRIGGER_META
from nanobot.cron.types import CronJob, CronPayload, CronRunResult
from nanobot.cron.webui_metadata import cron_proactive_delivery_metadata
from nanobot.providers.factory import ProviderSnapshot, make_provider, provider_signature
from nanobot.providers.openai_codex_provider import _strip_model_prefix
from nanobot.providers.registry import find_by_name
from nanobot.providers.unconfigured_provider import UnconfiguredProvider
from nanobot.webui.dev import WebUIDevError
from nanobot.webui.metadata import (
    WEBUI_MESSAGE_SOURCE_METADATA_KEY,
    WEBUI_TURN_METADATA_KEY,
)

runner = CliRunner()


@pytest.fixture(autouse=True)
def mock_webui_bundle(monkeypatch) -> MagicMock:
    prepare_bundle = MagicMock()
    monkeypatch.setattr(cli_webui, "_prepare_webui_bundle_for_gateway", prepare_bundle)
    monkeypatch.setattr(cli_webui, "dock_icon", lambda *_args, **_kwargs: nullcontext())
    monkeypatch.setattr(cli_webui, "request_gateway_icon", lambda *_args, **_kwargs: None)
    return prepare_bundle


def _without_rendered_line_breaks(output: str) -> str:
    return "".join(output.splitlines())


def _strip_ansi(text: str) -> str:
    """Remove ANSI escape codes from text."""
    return re.compile(r"\x1b\[[0-9;]*m").sub("", text)


def _fake_provider():
    """Return a minimal fake provider that satisfies AgentLoop.__init__."""
    p = MagicMock(aclose=AsyncMock())
    p.generation.max_tokens = 4096
    return p


class _StopGatewayError(RuntimeError):
    pass


def _patch_fake_agent_loop(monkeypatch, target, fake):
    monkeypatch.setattr(target, fake)
    monkeypatch.setattr("nanobot.goal.assembly.install_goal", MagicMock())


class _GatewayAgentContractStub:
    """Minimal stable AgentLoop surface required by gateway assembly tests."""

    tools = ToolRegistry()
    subagents = MagicMock(spec=SubagentManager)

    @cached_property
    def settings_store(self) -> SettingsStore:
        return SettingsStore.from_defaults(AgentDefaults())

    @contextmanager
    def maintenance(self):
        yield

    async def discard_session(self, _session_key: str) -> None:
        pass

    enqueue_if_idle = AsyncMock()

    @staticmethod
    def pending_automations_for_session(_session_key: str) -> set[tuple[str, str]]:
        return set()

    async def submit_automation_turn(
        self,
        _msg: InboundMessage,
    ) -> OutboundMessage | None:
        return None

    def preserve_inflight_turns_on_shutdown(self) -> None:
        return None


class _EmptyGatewaySessionManager:
    """Minimal session-manager contract for gateway assembly tests."""

    def list_sessions(self) -> list[dict[str, object]]:
        return []

    def list_session_metadata(self) -> list[dict[str, object]]:
        return []

    @property
    def state(self):
        return SimpleNamespace(
            list_sessions=AsyncMock(return_value=[]),
            recovery_candidates=AsyncMock(return_value=[]),
            record_delivery=AsyncMock(),
            aclose=AsyncMock(),
        )


@contextmanager
def _onboard_paths(case_dir: Path, monkeypatch):
    case_dir.mkdir(parents=True, exist_ok=True)
    config_file = case_dir / "config.json"
    workspace_dir = case_dir / "workspace"
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.config.loader.get_config_path", lambda: config_file)
        with patch("nanobot.cli.commands.get_workspace_path", return_value=workspace_dir) as mock_ws:
            yield config_file, workspace_dir, mock_ws


@contextmanager
def _mock_agent_runtime(case_dir: Path):
    """Mock agent command dependencies for focused CLI subcases."""
    case_dir.mkdir(parents=True, exist_ok=True)
    config = Config()
    config.agents.defaults.workspace = str(case_dir / "default-workspace")

    with (
        patch("nanobot.config.loader.load_config", return_value=config) as mock_load_config,
        patch("nanobot.config.loader.resolve_config_env_vars", side_effect=lambda c: c),
        patch("nanobot.cli.agent.sync_workspace_templates") as mock_sync_templates,
        patch("nanobot.providers.factory.make_provider", return_value=_fake_provider()),
        patch("nanobot.cli.terminal._print_agent_response") as mock_print_response,
        patch("nanobot.bus.queue.MessageBus"),
        patch("nanobot.cron.service.CronService"),
        patch("nanobot.cli.agent.AgentLoop.from_config") as mock_from_config,
    ):
        agent_loop = MagicMock()
        agent_loop.process_direct = AsyncMock(
            return_value=OutboundMessage(channel="cli", chat_id="direct", content="mock-response"),
        )
        agent_loop.aclose = AsyncMock(return_value=None)
        mock_from_config.return_value = agent_loop

        yield {
            "config": config,
            "load_config": mock_load_config,
            "sync_templates": mock_sync_templates,
            "from_config": mock_from_config,
            "agent_loop": agent_loop,
            "print_response": mock_print_response,
        }


def _write_instance_config(base_dir: Path) -> Path:
    config_file = base_dir / "instance" / "config.json"
    config_file.parent.mkdir(parents=True, exist_ok=True)
    config_file.write_text("{}", encoding="utf-8")
    return config_file


def _stop_gateway_provider(_config) -> object:
    raise _StopGatewayError("stop")


def _test_provider_snapshot(provider: object, config: Config) -> ProviderSnapshot:
    return ProviderSnapshot(
        provider=provider,
        model=config.agents.defaults.model,
        context_window_tokens=config.agents.defaults.context_window_tokens,
        signature=("test",),
    )


def _patch_webui_provider_ready(monkeypatch) -> None:
    monkeypatch.setattr(
        "nanobot.providers.factory.validate_provider_setup",
        lambda _config: None,
    )


def _patch_gateway_ports_free(monkeypatch) -> None:
    monkeypatch.setattr("nanobot.cli.webui._gateway_health_ready", lambda *_a, **_kw: False)
    monkeypatch.setattr("nanobot.cli.webui._tcp_endpoint_reachable", lambda *_a, **_kw: False)
    monkeypatch.setattr("nanobot.cli.webui._webui_endpoint_reachable", lambda *_a, **_kw: False)
    monkeypatch.setattr(
        "nanobot.cli.gateway_runtime._tcp_endpoint_reachable",
        lambda *_a, **_kw: False,
    )
    monkeypatch.setattr(
        "nanobot.cli.gateway_runtime._webui_endpoint_reachable",
        lambda *_a, **_kw: False,
    )


def _record_gateway_lease_release(monkeypatch, captured: dict[str, object]) -> None:
    from nanobot.gateway import GatewayClientLease

    original_release = GatewayClientLease.release

    def record_release(
        lease: GatewayClientLease,
        *,
        timeout_s: int = 20,
        wait_for_stop: bool = True,
    ) -> bool:
        captured["lease_release_wait_for_stop"] = wait_for_stop
        captured["dev_running_at_release"] = captured.get("dev_running")
        return original_release(
            lease,
            timeout_s=timeout_s,
            wait_for_stop=wait_for_stop,
        )

    monkeypatch.setattr(GatewayClientLease, "release", record_release)


def _patch_webui_managed_gateway(
    monkeypatch,
    seen: dict[str, object] | None = None,
) -> dict[str, object]:
    """Run WebUI CLI tests against a managed gateway without spawning a process."""
    from nanobot.gateway import GatewayStatus, RuntimeResult

    captured = seen if seen is not None else {}
    _record_gateway_lease_release(monkeypatch, captured)

    class _FakeRuntime:
        def __init__(self, **kwargs) -> None:
            captured["runtime_kwargs"] = kwargs
            self.paths = kwargs["paths"]
            self.running = False

        def start_background(self, options):
            captured["start_options"] = options
            self.running = True
            status = GatewayStatus(
                running=True,
                pid=123,
                state_path=Path("gateway.json"),
                log_path=Path("gateway.log"),
                port=options.port,
                reason="running",
            )
            return RuntimeResult(True, "gateway_started_background", status)

        def start_on_demand(self, options):
            from nanobot.gateway import GatewayClientLease

            GatewayClientLease(self, kind="test-webui").mark_ephemeral()
            return self.start_background(options)

        def status(self):
            return SimpleNamespace(running=self.running)

        def stop(self, *, timeout_s: int):
            captured["stop_timeout"] = timeout_s
            self.running = False
            return RuntimeResult(True, "gateway_stopped", self.status())

        _stop = stop

    monkeypatch.setattr("nanobot.gateway.GatewayRuntime", _FakeRuntime)
    monkeypatch.setattr(
        "nanobot.cli.webui._prepare_webui_bundle_for_gateway",
        lambda *_args, **_kwargs: None,
    )
    monkeypatch.setattr(
        "nanobot.cli.webui._attach_to_background_gateway",
        lambda runtime, **_kwargs: captured.__setitem__("attached_runtime", runtime),
    )
    monkeypatch.setattr("nanobot.cli.webui._wait_for_webui", lambda *_args, **_kwargs: True)
    return captured


def _patch_cli_command_runtime(
    monkeypatch,
    config: Config,
    *,
    set_config_path=None,
    sync_templates=None,
    make_provider=None,
    message_bus=None,
    session_manager=None,
    cron_service=None,
    get_cron_dir=None,
) -> None:
    from importlib import import_module

    import_module("nanobot.session.webui_turns")
    import_module("nanobot.channels.validation")
    import_module("nanobot.channels.websocket.runtime")
    provider_factory = make_provider or (lambda _config: _fake_provider())

    monkeypatch.setattr(
        "nanobot.config.loader.set_config_path",
        set_config_path or (lambda _path: None),
    )
    monkeypatch.setattr("nanobot.config.loader.load_config", lambda _path=None: config)
    monkeypatch.setattr("nanobot.config.loader.resolve_config_env_vars", lambda c: c)
    monkeypatch.setattr(
        "nanobot.cli.commands.sync_workspace_templates",
        sync_templates or (lambda _path: None),
    )
    monkeypatch.setattr(
        "nanobot.cli.webui.sync_workspace_templates",
        lambda path, **_kwargs: sync_templates(path) if sync_templates else None,
    )
    monkeypatch.setattr(
        "nanobot.cli.gateway_runtime.sync_workspace_templates",
        sync_templates or (lambda _path: None),
    )
    monkeypatch.setattr("nanobot.providers.factory.make_provider", provider_factory)
    monkeypatch.setattr(
        "nanobot.providers.factory.build_provider_snapshot",
        lambda _config: _test_provider_snapshot(provider_factory(_config), _config),
    )
    monkeypatch.setattr(
        "nanobot.providers.factory.load_provider_snapshot",
        lambda _config_path=None: _test_provider_snapshot(provider_factory(config), config),
    )
    monkeypatch.setattr("nanobot.cli.webui_support._provider_setup_error", lambda _config: None)
    _patch_gateway_ports_free(monkeypatch)

    if message_bus is not None:
        monkeypatch.setattr("nanobot.bus.queue.MessageBus", message_bus)
    if session_manager is not None:
        monkeypatch.setattr("nanobot.session.manager.SessionManager", session_manager)
    if cron_service is not None:
        monkeypatch.setattr("nanobot.cron.service.CronService", cron_service)
    if get_cron_dir is not None:
        monkeypatch.setattr("nanobot.config.paths.get_cron_dir", get_cron_dir)


# ---------------------------------------------------------------------------
# Gateway runtime helpers, shutdown signals, and interactive TTY
# ---------------------------------------------------------------------------


def test_gateway_runtime_helpers_proactive_metadata_and_dream_cursor(tmp_path: Path) -> None:
    # Proactive WebSocket delivery receives a fresh turn ID while preserving context metadata.
    metadata = {
        "webui": True,
        WEBUI_TURN_METADATA_KEY: "turn-that-created-the-reminder",
        "workspace_scope": {"mode": "default"},
    }
    out = cron_proactive_delivery_metadata(
        "websocket",
        metadata,
        turn_seed="cron:drink-water",
        source_label="drink water",
    )
    assert out["webui"] is True
    assert out["workspace_scope"] == {"mode": "default"}
    assert out[WEBUI_TURN_METADATA_KEY].startswith("cron:drink-water:")
    assert out[WEBUI_TURN_METADATA_KEY] != metadata[WEBUI_TURN_METADATA_KEY]
    assert out[WEBUI_MESSAGE_SOURCE_METADATA_KEY] == {"kind": "cron", "label": "drink water"}

    # Disabled dream cursor only advances when behind the latest history cursor.
    store = MemoryStore(tmp_path)
    store.append_history("first")
    store.append_history("second")
    cli_gateway_runtime._advance_dream_cursor_if_behind(store)
    assert store.get_last_dream_cursor() == 2

    store.set_last_dream_cursor(10)
    cli_gateway_runtime._advance_dream_cursor_if_behind(store)
    assert store.get_last_dream_cursor() == 10


@pytest.mark.asyncio
async def test_gateway_shutdown_signal_handlers_and_fallback(monkeypatch) -> None:
    # Loop add_signal_handler path: first signal stops gracefully, second forces cancellation.
    class _FakeLoop:
        def __init__(self) -> None:
            self.handlers: dict[int, tuple[object, tuple[object, ...]]] = {}
            self.removed: list[int] = []

        def add_signal_handler(self, signum, callback, *args) -> None:
            self.handlers[int(signum)] = (callback, args)

        def remove_signal_handler(self, signum) -> bool:
            self.removed.append(int(signum))
            self.handlers.pop(int(signum), None)
            return True

    loop = _FakeLoop()
    shutdown_event = asyncio.Event()
    task = asyncio.create_task(asyncio.Event().wait())
    output: list[str] = []
    tasks: list[asyncio.Task[object]] = []
    restore = cli_gateway_runtime._install_gateway_shutdown_handlers(
        loop, shutdown_event, tasks, output.append,
    )
    tasks.append(task)
    try:
        callback, args = loop.handlers[int(signal.SIGINT)]
        assert callable(callback)
        callback(*args)
        assert shutdown_event.is_set()
        assert output == ["\nShutting down... Press Ctrl+C again to force."]
        assert not task.done()
        callback(*args)
        await asyncio.sleep(0)
        assert task.cancelled()
    finally:
        restore()
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
    assert int(signal.SIGINT) in loop.removed
    assert int(signal.SIGTERM) in loop.removed

    # Fallback signal.signal path for both SIGINT and SIGBREAK.
    for signal_name in ("SIGINT", "SIGBREAK"):
        with monkeypatch.context() as mp:
            sigbreak = getattr(signal, "SIGBREAK", 21)
            mp.setattr(signal, "SIGBREAK", sigbreak, raising=False)
            previous = object()
            handlers: dict[int, object] = {}
            mp.setattr(signal, "getsignal", lambda _signum: previous)
            mp.setattr(signal, "signal", lambda signum, handler: handlers.update({signum: handler}))
            fallback_loop = MagicMock()
            fallback_loop.add_signal_handler.side_effect = NotImplementedError
            shutdown_event = asyncio.Event()
            task = asyncio.create_task(asyncio.Event().wait())
            await asyncio.sleep(0)
            tasks = []
            output = []
            restore = cli_gateway_runtime._install_gateway_shutdown_handlers(
                fallback_loop, shutdown_event, tasks, output.append,
            )
            tasks.append(task)
            signum = getattr(signal, signal_name)
            try:
                handlers[signum](signum, None)
                assert shutdown_event.is_set(), signal_name
                assert output == ["\nShutting down... Press Ctrl+C again to force."], signal_name
                assert not task.done(), signal_name
                handlers[signum](signum, None)
                await asyncio.sleep(0)
                assert task.cancelled(), signal_name
            finally:
                restore()
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

            assert handlers == dict.fromkeys((signal.SIGINT, signal.SIGTERM, sigbreak), previous), signal_name


def test_interactive_tty_mode_restores_line_input(monkeypatch) -> None:
    try:
        import os
        import pty
        import termios
    except ImportError:  # pragma: no cover - platform without POSIX termios
        pytest.skip("termios unavailable")

    master_fd, slave_fd = pty.openpty()

    class _Stdin:
        def fileno(self) -> int:
            return slave_fd

    try:
        attrs = termios.tcgetattr(slave_fd)
        attrs[0] &= ~termios.ICRNL
        attrs[0] |= termios.IGNCR
        attrs[3] &= ~(termios.ISIG | termios.ICANON | termios.ECHO)
        termios.tcsetattr(slave_fd, termios.TCSANOW, attrs)

        monkeypatch.setattr(sys, "stdin", _Stdin())
        cli_tty.ensure_interactive_tty_mode()

        restored = termios.tcgetattr(slave_fd)
        assert restored[0] & termios.ICRNL
        assert not restored[0] & termios.IGNCR
        assert restored[3] & termios.ISIG
        assert restored[3] & termios.ICANON
        assert restored[3] & termios.ECHO
    finally:
        os.close(master_fd)
        os.close(slave_fd)


# ---------------------------------------------------------------------------
# Onboard, status, plugins, and channels CLI subcommands
# ---------------------------------------------------------------------------


def test_onboard_config_and_workspace_lifecycle(tmp_path: Path, monkeypatch) -> None:
    # Fresh install creates config, workspace, and templates.
    with _onboard_paths(tmp_path / "fresh", monkeypatch) as (config_file, workspace_dir, mock_ws):
        result = runner.invoke(app, ["onboard"])
        assert result.exit_code == 0
        assert "Created config" in result.stdout
        assert "Created workspace" in result.stdout
        assert "✓ nanobot is ready. Run: nanobot webui" in result.stdout
        assert config_file.exists()
        assert (workspace_dir / "AGENTS.md").exists()
        assert (workspace_dir / "memory" / "MEMORY.md").exists()
        assert mock_ws.call_args.args == (Config().workspace_path,)

    # Existing config refresh preserves values for both interactive decline and --refresh.
    for interactive in (True, False):
        with _onboard_paths(tmp_path / f"refresh_{interactive}", monkeypatch) as (config_file, workspace_dir, _):
            config_file.write_text('{"gateway": {"port": 18888}}', encoding="utf-8")
            result = runner.invoke(
                app,
                ["onboard"] if interactive else ["onboard", "--refresh"],
                input="n\n" if interactive else None,
            )
            assert result.exit_code == 0, f"interactive={interactive}"
            assert ("Config already exists" in result.stdout) is interactive
            assert "existing values preserved" in result.stdout
            assert json.loads(config_file.read_text(encoding="utf-8"))["gateway"]["port"] == 18888
            assert workspace_dir.exists()
            assert (workspace_dir / "AGENTS.md").exists()

    # Existing config overwrite resets to defaults.
    with _onboard_paths(tmp_path / "overwrite", monkeypatch) as (config_file, workspace_dir, _):
        config_file.write_text('{"tools": {"restrictToWorkspace": false}}', encoding="utf-8")
        result = runner.invoke(app, ["onboard"], input="y\n")
        assert result.exit_code == 0
        assert "Config already exists" in result.stdout
        assert "Config reset to defaults" in result.stdout
        assert json.loads(config_file.read_text(encoding="utf-8"))["tools"]["restrictToWorkspace"] is True
        assert workspace_dir.exists()

    # Existing workspace safely creates missing template files without claiming workspace creation.
    with _onboard_paths(tmp_path / "existing_ws", monkeypatch) as (config_file, workspace_dir, _):
        workspace_dir.mkdir(parents=True)
        config_file.write_text("{}", encoding="utf-8")
        result = runner.invoke(app, ["onboard"], input="n\n")
        assert result.exit_code == 0
        assert "Created workspace" not in result.stdout
        assert "Created AGENTS.md" in result.stdout
        assert (workspace_dir / "AGENTS.md").exists()


def test_onboard_wizard_and_explicit_paths(tmp_path: Path, monkeypatch) -> None:
    # Help output advertises all core onboard options.
    help_result = runner.invoke(app, ["onboard", "--help"])
    assert help_result.exit_code == 0
    stripped_help = _strip_ansi(help_result.stdout)
    for opt in ("--workspace", "-w", "--config", "-c", "--wizard", "--refresh"):
        assert opt in stripped_help

    # Wizard requires an interactive terminal before touching disk.
    with _onboard_paths(tmp_path / "wizard_non_tty", monkeypatch) as (config_file, workspace_dir, _):
        with monkeypatch.context() as mp:
            mp.setattr("nanobot.cli.commands._interactive_terminal", lambda: False)
            result = runner.invoke(app, ["onboard", "--wizard"])
        assert result.exit_code != 0
        normalized_error = " ".join(_strip_ansi(result.output).replace("│", " ").split())
        assert "interactive terminal" in normalized_error
        assert not config_file.exists()
        assert not workspace_dir.exists()

    # Wizard launches the native Agent TUI config editor with workspace templates prepared.
    with _onboard_paths(tmp_path / "wizard_tui", monkeypatch) as (config_file, workspace_dir, _):
        captured: dict[str, object] = {}

        def fake_launch_tui(cfg: Config, **kwargs: object) -> int:
            captured["config"] = cfg
            captured["kwargs"] = kwargs
            captured["templates_ready"] = (workspace_dir / "AGENTS.md").exists()
            return 0

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.cli.commands._interactive_terminal", lambda: True)
            mp.setattr("nanobot.cli.tui_launcher.launch_tui", fake_launch_tui)
            result = runner.invoke(app, ["onboard", "--wizard"])
        assert result.exit_code == 0
        assert captured["templates_ready"] is True
        assert captured["kwargs"] == {
            "config_path": config_file.resolve(strict=False),
            "workspace_override": None,
            "session_id": None,
            "theme": "auto",
            "initial_view": "config",
        }
        assert config_file.exists()

    # Explicit --config and --workspace paths persist and appear in next steps.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "explicit"
        config_path = case_dir / "instance" / "config.json"
        workspace_path = case_dir / "workspace"
        mp.setattr("nanobot.channels.registry.discover_all", lambda: {})
        result = runner.invoke(
            app,
            ["onboard", "--config", str(config_path), "--workspace", str(workspace_path)],
        )
        assert result.exit_code == 0
        saved = Config.model_validate(json.loads(config_path.read_text(encoding="utf-8")))
        assert saved.workspace_path == workspace_path
        assert (workspace_path / "AGENTS.md").exists()
        compact_output = _strip_ansi(result.stdout).replace("\n", "")
        resolved_config = str(config_path.resolve())
        assert resolved_config in compact_output
        assert f'nanobot webui -c "{resolved_config}"' in result.stdout

    # Wizard save preserves explicit --config in next-step guidance.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "wizard_save"
        config_path = case_dir / "instance" / "config.json"
        workspace_path = case_dir / "workspace"
        mp.setattr("nanobot.cli.commands._interactive_terminal", lambda: True)
        mp.setattr("nanobot.cli.tui_launcher.launch_tui", lambda *_a, **_kw: 0)
        mp.setattr("nanobot.channels.registry.discover_all", lambda: {})
        result = runner.invoke(
            app,
            ["onboard", "--wizard", "--config", str(config_path), "--workspace", str(workspace_path)],
        )
        assert result.exit_code == 0
        resolved_config = str(config_path.resolve())
        assert f'nanobot webui -c "{resolved_config}"' in result.stdout


def test_cli_status_plugins_and_channels_subcommands(tmp_path: Path, monkeypatch) -> None:
    from nanobot.channels.plugin import ChannelPlugin

    # status --help exposes workspace and config options.
    help_result = runner.invoke(app, ["status", "--help"])
    assert help_result.exit_code == 0
    stripped_help = _strip_ansi(help_result.stdout)
    for opt in ("--workspace", "-w", "--config", "-c"):
        assert opt in stripped_help

    # status honors explicit --config and --workspace override.
    status_dir = tmp_path / "status"
    config_path = status_dir / "instance" / "config.json"
    config_workspace = status_dir / "config-workspace"
    override_workspace = status_dir / "override-workspace"
    config = Config()
    config.agents.defaults.workspace = str(config_workspace)
    config_path.parent.mkdir(parents=True)
    config_path.write_text(json.dumps(config.model_dump(mode="json", by_alias=True)), encoding="utf-8")
    status_result = runner.invoke(
        app,
        ["status", "--config", str(config_path), "--workspace", str(override_workspace)],
    )
    assert status_result.exit_code == 0
    compact_output = _strip_ansi(status_result.stdout).replace("\n", "")
    assert str(config_path.resolve(strict=False)) in compact_output
    assert str(override_workspace) in compact_output
    assert str(config_workspace) not in compact_output

    # plugins list honors explicit --config.
    with monkeypatch.context() as mp:
        plugin_config = tmp_path / "plugins" / "config.json"
        plugin_config.parent.mkdir(parents=True)
        plugin_config.write_text(
            json.dumps({"channels": {"example": {"enabled": True}}}),
            encoding="utf-8",
        )
        plugin = ChannelPlugin(
            name="example",
            display_name="Example",
            runtime="example.runtime:ExampleChannel",
        )
        mp.setattr(
            "nanobot.channels.registry.discover_plugins",
            lambda enabled_names=None: (
                {"example": plugin}
                if enabled_names is None or "example" in enabled_names
                else {}
            ),
        )
        mp.setattr("nanobot.optional_features.optional_dependency_groups", lambda: {})
        plugin_result = runner.invoke(app, ["plugins", "list", "--config", str(plugin_config)])
        assert plugin_result.exit_code == 0
        stripped = _strip_ansi(plugin_result.stdout)
        assert "example" in stripped
        assert "yes" in stripped

    # channels login requires channel name argument.
    channels_result = runner.invoke(app, ["channels", "login"])
    assert channels_result.exit_code == 2


# ---------------------------------------------------------------------------
# Provider OAuth login / logout CLI commands
# ---------------------------------------------------------------------------


def test_provider_logout_oauth_credentials_and_errors(tmp_path: Path, monkeypatch) -> None:
    from oauth_cli_kit.providers import OPENAI_CODEX_PROVIDER
    from oauth_cli_kit.storage import FileTokenStorage

    from nanobot.config import loader
    from nanobot.providers.github_copilot_provider import get_storage
    from nanobot.providers.xai_oauth import get_xai_oauth_storage_path

    # Removing existing OAuth token + lock files and succeeding when absent.
    for slug, filename, label in (
        ("openai-codex", "codex.json", "OpenAI Codex"),
        ("github-copilot", "github-copilot.json", "GitHub Copilot"),
    ):
        with monkeypatch.context() as mp:
            token_path = tmp_path / f"logout_{slug}" / "auth" / filename
            lock_path = token_path.with_suffix(".lock")
            token_path.parent.mkdir(parents=True, exist_ok=True)
            token_path.write_text("{}", encoding="utf-8")
            lock_path.write_text("", encoding="utf-8")
            mp.setenv("OAUTH_CLI_KIT_TOKEN_PATH", str(token_path))

            result = runner.invoke(app, ["provider", "logout", slug])
            assert result.exit_code == 0, slug
            assert not token_path.exists(), slug
            assert not lock_path.exists(), slug
            assert f"Logged out from {label}" in result.stdout

            # Second logout with no local credentials still succeeds cleanly.
            missing_result = runner.invoke(app, ["provider", "logout", slug])
            assert missing_result.exit_code == 0, slug
            assert f"No local OAuth credentials found for {label}" in missing_result.stdout

    # xAI Grok logout removes instance credentials.
    with monkeypatch.context() as mp:
        token_path = tmp_path / "logout_xai" / "auth" / "xai.json"
        lock_path = token_path.with_suffix(".lock")
        token_path.parent.mkdir(parents=True, exist_ok=True)
        token_path.write_text("{}", encoding="utf-8")
        lock_path.write_text("", encoding="utf-8")
        mp.setattr("nanobot.providers.xai_oauth.get_xai_oauth_storage_path", lambda: token_path)
        result = runner.invoke(app, ["provider", "logout", "xai-grok"])
        assert result.exit_code == 0
        assert not token_path.exists()
        assert "Logged out from xAI Grok" in result.stdout

    # xAI Grok logout honors explicit --config without touching default instance credentials.
    with monkeypatch.context() as mp:
        default_config = tmp_path / "xai_cfg" / "default" / "config.json"
        selected_config = tmp_path / "xai_cfg" / "selected" / "config.json"
        default_token = default_config.parent / "auth" / "xai.json"
        selected_token = selected_config.parent / "auth" / "xai.json"
        for path in (default_token, selected_token):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("{}", encoding="utf-8")
        mp.setattr(loader, "_current_config_path", default_config)
        result = runner.invoke(app, ["provider", "logout", "xai-grok", "--config", str(selected_config)])
        assert result.exit_code == 0
        assert default_token.exists()
        assert not selected_token.exists()
        assert "Using config:" in result.stdout

    # Reject unknown provider.
    unknown = runner.invoke(app, ["provider", "logout", "not-a-real-provider"])
    assert unknown.exit_code == 1
    assert "Unknown OAuth provider" in unknown.stdout

    # Default token paths resolve to expected auth/<name>.json locations.
    codex_path = FileTokenStorage(token_filename=OPENAI_CODEX_PROVIDER.token_filename).get_token_path()
    assert (codex_path.parent.name, codex_path.name) == ("auth", "codex.json")
    xai_path = get_xai_oauth_storage_path()
    assert (xai_path.parent.name, xai_path.name) == ("auth", "xai.json")
    gh_path = get_storage().get_token_path()
    assert (gh_path.parent.name, gh_path.name) == ("auth", "github-copilot.json")


def test_provider_login_set_main_and_error_handling(tmp_path: Path, monkeypatch) -> None:
    import oauth_cli_kit

    # Reject unknown provider.
    unknown = runner.invoke(app, ["provider", "login", "not-a-real-provider"])
    assert unknown.exit_code == 1
    assert "Unknown OAuth provider" in unknown.stdout

    # Missing oauth-cli-kit symbol surfaces actionable reinstall guidance.
    with monkeypatch.context() as mp:
        mp.delattr(oauth_cli_kit, "get_token")
        missing = runner.invoke(app, ["provider", "login", "openai-codex"])
        assert missing.exit_code == 1
        assert (
            "This nanobot installation is missing the required oauth-cli-kit package. "
            "Reinstall or upgrade nanobot-ai using the same installation method."
        ) in re.sub(r"\s+", " ", missing.stdout)
        assert missing.exception is not None

    # --set-main configures each OAuth provider as main provider with curated defaults.
    for slug, handler_key, expected_model, expected_cls, expected_ctx in (
        ("openai-codex", "openai_codex", "openai-codex/gpt-5.6-sol", "OpenAICodexProvider", None),
        ("github-copilot", "github_copilot", "github-copilot/gpt-5.4-mini", "GitHubCopilotProvider", None),
        ("xai-grok", "xai_grok", "xai-grok/grok-4.6", "XAIGrokProvider", 500_000),
    ):
        with monkeypatch.context() as mp:
            config_path = tmp_path / f"login_{handler_key}" / "config.json"
            config_path.parent.mkdir(parents=True, exist_ok=True)
            called = False

            def _fake_login() -> None:
                nonlocal called
                called = True

            mp.setitem(provider_commands._LOGIN_HANDLERS, handler_key, _fake_login)
            result = runner.invoke(
                app,
                ["provider", "login", slug, "--set-main", "--config", str(config_path)],
            )
            assert result.exit_code == 0, slug
            assert called is True, slug
            assert f"Set {slug} as the main provider" in result.stdout
            saved = Config.model_validate(json.loads(config_path.read_text(encoding="utf-8")))
            assert saved.agents.defaults.provider == handler_key
            assert saved.agents.defaults.model == expected_model
            assert saved.agents.defaults.model_preset is None
            if expected_ctx is not None:
                assert saved.agents.defaults.context_window_tokens == expected_ctx
            assert make_provider(saved).__class__.__name__ == expected_cls

    # --model implies --set-main.
    with monkeypatch.context() as mp:
        config_path = tmp_path / "login_model_implies_main" / "config.json"
        config_path.parent.mkdir(parents=True, exist_ok=True)
        mp.setitem(provider_commands._LOGIN_HANDLERS, "github_copilot", lambda: None)
        result = runner.invoke(
            app,
            [
                "provider", "login", "github-copilot",
                "--model", "github-copilot/gpt-5.4-mini",
                "--config", str(config_path),
            ],
        )
        assert result.exit_code == 0
        assert "Set github-copilot as the main provider" in result.stdout
        saved = Config.model_validate(json.loads(config_path.read_text(encoding="utf-8")))
        assert saved.agents.defaults.provider == "github_copilot"
        assert saved.agents.defaults.model == "github-copilot/gpt-5.4-mini"
        assert make_provider(saved).__class__.__name__ == "GitHubCopilotProvider"


def test_provider_login_proxy_resolution_and_flows(tmp_path: Path, monkeypatch) -> None:
    import oauth_cli_kit

    from nanobot.config import loader

    proxy = "http://127.0.0.1:23458"

    # OpenAI Codex passes configured proxy to interactive login when token lookup fails.
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.config.loader.load_config",
            lambda: Config.model_validate({"network": {"proxy": proxy}, "providers": {"openaiCodex": {"useProxy": True}}}),
        )
        mp.setattr(oauth_cli_kit, "get_token", lambda **_kw: (_ for _ in ()).throw(RuntimeError("no-token")))
        captured: dict[str, object] = {}

        def _fake_codex_login(*, print_fn, prompt_fn, proxy=None):
            captured["proxy"] = proxy
            return SimpleNamespace(access="access-token", account_id="acct-test")

        mp.setattr(oauth_cli_kit, "login_oauth_interactive", _fake_codex_login)
        result = runner.invoke(app, ["provider", "login", "openai-codex"])
        assert result.exit_code == 0
        assert captured["proxy"] == proxy

    # OpenAI Codex uses explicit --config proxy instead of default config proxy.
    with monkeypatch.context() as mp:
        config_path = tmp_path / "explicit_proxy" / "config.json"
        config_path.parent.mkdir(parents=True, exist_ok=True)
        config_path.write_text(json.dumps({
            "network": {"proxy": proxy}, "providers": {"openaiCodex": {"useProxy": True}},
        }), encoding="utf-8")
        active_path: dict[str, Path] = {}
        real_load_config = loader.load_config

        def _fake_load_config(cfg_path: Path | None = None) -> Config:
            path = cfg_path or active_path.get("path")
            if path is None:
                return Config.model_validate(
                    {"network": {"proxy": "http://default-proxy:8080"}, "providers": {"openaiCodex": {"useProxy": True}}}
                )
            return real_load_config(path)

        mp.setattr(loader, "set_config_path", lambda path: active_path.__setitem__("path", path))
        mp.setattr(loader, "load_config", _fake_load_config)
        captured = {}
        mp.setattr(
            oauth_cli_kit,
            "get_token",
            lambda *, proxy=None: captured.update(proxy=proxy) or SimpleNamespace(access="access-token", account_id="acct-test"),
        )
        result = runner.invoke(app, ["provider", "login", "openai-codex", "--config", str(config_path)])
        assert result.exit_code == 0
        assert active_path["path"] == config_path.resolve()
        assert captured["proxy"] == proxy

    # OpenAI Codex resolves proxy environment variable references.
    with monkeypatch.context() as mp:
        mp.setenv("CODEX_PROXY_FOR_TEST", proxy)
        mp.setattr(
            "nanobot.config.loader.load_config",
            lambda: Config.model_validate(
                {"network": {"proxy": "${CODEX_PROXY_FOR_TEST}"}, "providers": {"openaiCodex": {"useProxy": True}}}
            ),
        )
        captured = {}
        mp.setattr(
            oauth_cli_kit,
            "get_token",
            lambda *, proxy=None: captured.update(proxy=proxy) or SimpleNamespace(access="access-token", account_id="acct-test"),
        )
        result = runner.invoke(app, ["provider", "login", "openai-codex"])
        assert result.exit_code == 0
        assert captured["proxy"] == proxy

    # xAI Grok runs browser flow with configured proxy and displays Hosted X Search guidance.
    with monkeypatch.context() as mp:
        mp.setattr(
            "nanobot.config.loader.load_config",
            lambda: Config.model_validate({"network": {"proxy": proxy}, "providers": {"xaiGrok": {"useProxy": True}}}),
        )
        mp.setattr(
            "nanobot.providers.xai_oauth.get_xai_oauth_token",
            lambda **_kwargs: (_ for _ in ()).throw(RuntimeError("not signed in")),
        )
        captured = {}

        def _fake_xai_login(*, print_fn, prompt_fn, proxy=None):
            captured.update(print_fn=print_fn, prompt_fn=prompt_fn, proxy=proxy)
            return SimpleNamespace(access="access-token", account_id="user@example.com")

        mp.setattr("nanobot.providers.xai_oauth.login_xai_oauth", _fake_xai_login)
        result = runner.invoke(app, ["provider", "login", "xai-grok"])
        assert result.exit_code == 0
        assert captured["proxy"] == proxy
        assert callable(captured["print_fn"])
        assert callable(captured["prompt_fn"])
        assert "Hosted X Search is enabled automatically when the selected model supports it" in result.stdout


# ---------------------------------------------------------------------------
# Config provider matching, auto-detection, and provider factory
# ---------------------------------------------------------------------------


def test_config_explicit_provider_matching_and_registry_defaults() -> None:
    # Hyphen-prefixed OAuth models map to canonical provider names.
    for model, expected_provider in (
        ("github-copilot/gpt-5.3-codex", "github_copilot"),
        ("openai-codex/gpt-5.6-sol", "openai_codex"),
    ):
        cfg = Config()
        cfg.agents.defaults.model = model
        assert cfg.get_provider_name() == expected_provider

    # OpenAI Codex OAuth default matches curated flagship model.
    codex_spec = find_by_name("openai_codex")
    assert codex_spec is not None
    assert codex_spec.builtin_models
    assert provider_commands._OAUTH_PROVIDER_DEFAULT_MODELS["openai_codex"] == codex_spec.builtin_models[0].id

    # Default config dump omits OAuth provider blocks.
    dumped_providers = Config().model_dump(by_alias=True)["providers"]
    for oauth_key in ("openaiCodex", "xaiGrok", "githubCopilot"):
        assert oauth_key not in dumped_providers

    # find_by_name resolves camelCase and hyphenated aliases.
    for alias, canonical in (
        ("volcengineCodingPlan", "volcengine_coding_plan"),
        ("github-copilot", "github_copilot"),
        ("longcat", "longcat"),
        ("atomic-chat", "atomic_chat"),
    ):
        spec = find_by_name(alias)
        assert spec is not None and spec.name == canonical

    # Explicit Ollama prefix and explicit Ollama provider default to localhost API base.
    for setup_provider, model in ((None, "ollama/llama3.2"), ("ollama", "llama3.2")):
        cfg = Config()
        if setup_provider:
            cfg.agents.defaults.provider = setup_provider
        cfg.agents.defaults.model = model
        assert cfg.get_provider_name() == "ollama"
        assert cfg.get_api_base() == "http://localhost:11434/v1"

    # Local providers without API keys default to their localhost API bases.
    for provider_name, api_base, config_key in (
        ("lm_studio", "http://localhost:1234/v1", "lmStudio"),
        ("atomic_chat", "http://localhost:1337/v1", "atomicChat"),
    ):
        cfg = Config.model_validate({
            "agents": {"defaults": {"provider": provider_name, "model": "local-model"}},
            "providers": {config_key: {"apiKey": None}},
        })
        assert cfg.get_provider_name() == provider_name
        assert cfg.get_api_key() is None
        assert cfg.get_api_base() == api_base

    # Explicit provider names (including camelCase) resolve canonical names, keys, and default API bases.
    for payload, expected_name, expected_base, expected_key in (
        (
            {
                "agents": {"defaults": {"provider": "volcengineCodingPlan", "model": "doubao-1-5-pro"}},
                "providers": {"volcengineCodingPlan": {"apiKey": "test-key"}},
            },
            "volcengine_coding_plan",
            "https://ark.cn-beijing.volces.com/api/coding/v3",
            "test-key",
        ),
        (
            {
                "agents": {"defaults": {"provider": "longcat", "model": "LongCat-Flash-Chat"}},
                "providers": {"longcat": {"apiKey": "test-key"}},
            },
            "longcat",
            "https://api.longcat.chat/openai/v1",
            "test-key",
        ),
        (
            {
                "agents": {"defaults": {"provider": "xiaomi_mimo", "model": "MiniMax-M1-80k"}},
                "providers": {"xiaomiMimo": {"apiKey": "test-key"}},
            },
            "xiaomi_mimo",
            "https://api.xiaomimimo.com/v1",
            "test-key",
        ),
        (
            {
                "agents": {"defaults": {"provider": "minimax_anthropic", "model": "MiniMax-M2.7-highspeed"}},
                "providers": {"minimaxAnthropic": {"apiKey": "test-key"}},
            },
            "minimax_anthropic",
            "https://api.minimax.io/anthropic",
            "test-key",
        ),
    ):
        cfg = Config.model_validate(payload)
        assert cfg.get_provider_name() == expected_name
        assert cfg.get_api_base() == expected_base
        assert cfg.get_api_key() == expected_key


def test_config_provider_auto_detection_and_routing_priority() -> None:
    cases = [
        (
            "longcat_keyword",
            {
                "agents": {"defaults": {"provider": "auto", "model": "longcat/LongCat-Flash-Chat"}},
                "providers": {"longcat": {"apiKey": "test-key"}},
            },
            "longcat",
            None,
        ),
        (
            "xiaomi_mimo_keyword",
            {
                "agents": {"defaults": {"provider": "auto", "model": "mimo/MiniMax-M1-80k"}},
                "providers": {"xiaomiMimo": {"apiKey": "test-key"}},
            },
            "xiaomi_mimo",
            "https://api.xiaomimimo.com/v1",
        ),
        (
            "ollama_from_local_api_base",
            {
                "agents": {"defaults": {"provider": "auto", "model": "llama3.2"}},
                "providers": {"ollama": {"apiBase": "http://localhost:11434/v1"}},
            },
            "ollama",
            "http://localhost:11434/v1",
        ),
        (
            "prefers_ollama_over_vllm",
            {
                "agents": {"defaults": {"provider": "auto", "model": "llama3.2"}},
                "providers": {
                    "vllm": {"apiBase": "http://localhost:8000"},
                    "ollama": {"apiBase": "http://localhost:11434/v1"},
                },
            },
            "ollama",
            "http://localhost:11434/v1",
        ),
        (
            "falls_back_to_vllm",
            {
                "agents": {"defaults": {"provider": "auto", "model": "llama3.2"}},
                "providers": {"vllm": {"apiBase": "http://localhost:8000"}},
            },
            "vllm",
            "http://localhost:8000",
        ),
        # Cloud-hosted nvidia/nemotron-* via gateway must not be hijacked by unconfigured or configured Ollama.
        (
            "cloud_nemotron_unconfigured_ollama",
            {
                "agents": {"defaults": {"provider": "auto", "model": "nvidia/nemotron-3-super-120b-a12b"}},
                "providers": {"openrouter": {"apiKey": "sk-or-test"}},
            },
            "openrouter",
            "https://openrouter.ai/api/v1",
        ),
        (
            "bare_nemotron_configured_ollama",
            {
                "agents": {"defaults": {"provider": "auto", "model": "nemotron-3-nano"}},
                "providers": {"ollama": {"apiBase": "http://localhost:11434/v1"}},
            },
            "ollama",
            "http://localhost:11434/v1",
        ),
        (
            "cloud_nemotron_configured_ollama",
            {
                "agents": {"defaults": {"provider": "auto", "model": "nvidia/nemotron-3-super-120b-a12b"}},
                "providers": {
                    "ollama": {"apiBase": "http://localhost:11434/v1"},
                    "openrouter": {"apiKey": "sk-or-test"},
                },
            },
            "openrouter",
            "https://openrouter.ai/api/v1",
        ),
    ]
    for label, payload, expected_provider, expected_base in cases:
        cfg = Config.model_validate(payload)
        assert cfg.get_provider_name() == expected_provider, label
        if expected_base is not None:
            assert cfg.get_api_base() == expected_base, label


@pytest.mark.asyncio
async def test_builtin_provider_model_prefixes_proxies_and_copilot_refresh() -> None:
    from nanobot.providers.github_copilot_provider import GitHubCopilotProvider
    from nanobot.providers.openai_compat_provider import OpenAICompatProvider

    # OpenAICompatProvider passes prefixed model through.
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        compat = OpenAICompatProvider(default_model="github-copilot/gpt-5.3-codex")
    assert compat.get_default_model() == "github-copilot/gpt-5.3-codex"

    # OpenAI Codex prefix stripping supports hyphen and underscore.
    assert _strip_model_prefix("openai-codex/gpt-5.6-sol") == "gpt-5.6-sol"
    assert _strip_model_prefix("openai_codex/gpt-5.6-sol") == "gpt-5.6-sol"

    # OpenAI Codex proxy config propagates to provider and provider_signature.
    def _codex_cfg(proxy: str) -> Config:
        return Config.model_validate({
            "agents": {"defaults": {"provider": "openai-codex", "model": "openai-codex/gpt-5.5"}},
            "network": {"proxy": proxy},
            "providers": {"openaiCodex": {"useProxy": True}},
        })

    proxy = "http://127.0.0.1:23458"
    codex_cfg = _codex_cfg(proxy)
    codex_provider = make_provider(codex_cfg)
    assert codex_provider.__class__.__name__ == "OpenAICodexProvider"
    assert codex_provider.proxy == proxy
    assert provider_signature(codex_cfg) != provider_signature(_codex_cfg("http://127.0.0.1:23459"))

    # Unsupported backend rejects useProxy.
    azure_cfg = Config.model_validate({
        "agents": {"defaults": {"provider": "azure_openai", "model": "gpt-4.1"}},
        "providers": {
            "azureOpenai": {
                "apiKey": "sk-test",
                "apiBase": "https://azure.example/openai/v1",
                "useProxy": True,
            }
        },
    })
    with pytest.raises(ValueError, match=r"providers\.azure_openai\.use_proxy"):
        make_provider(azure_cfg)

    # GitHub Copilot strips prefixed model name in request kwargs and refreshes token before chat.
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI"):
        copilot = GitHubCopilotProvider(default_model="github-copilot/gpt-5.1")
    kwargs = copilot._build_kwargs(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model="github-copilot/gpt-5.1",
        max_tokens=16,
        temperature=0.1,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert kwargs["model"] == "gpt-5.1"

    mock_client = MagicMock()
    mock_client.api_key = "no-key"
    mock_client.chat.completions.create = AsyncMock(return_value={
        "choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
    })
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI", return_value=mock_client):
        copilot_chat = GitHubCopilotProvider(default_model="github-copilot/gpt-4")
        await copilot_chat._ensure_client()
    copilot_chat._get_copilot_access_token = AsyncMock(return_value="copilot-access-token")
    response = await copilot_chat.chat(
        messages=[{"role": "user", "content": "hi"}],
        model="github-copilot/gpt-4",
        max_tokens=16,
        temperature=0.1,
    )
    assert response.content == "ok"
    assert copilot_chat._client.api_key == "copilot-access-token"
    copilot_chat._get_copilot_access_token.assert_awaited_once()
    mock_client.chat.completions.create.assert_awaited_once()


def test_make_provider_custom_and_dynamic_providers() -> None:
    # Custom provider passes extraHeaders through to AsyncOpenAI.
    custom_cfg = Config.model_validate({
        "agents": {"defaults": {"provider": "custom", "model": "gpt-4o-mini"}},
        "providers": {
            "custom": {
                "apiKey": "test-key",
                "apiBase": "https://example.com/v1",
                "extraHeaders": {"APP-Code": "demo-app", "x-session-affinity": "sticky-session"},
            }
        },
    })
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_async_openai:
        provider = make_provider(custom_cfg)
        asyncio.run(provider._ensure_client())
    kwargs = mock_async_openai.call_args.kwargs
    assert kwargs["api_key"] == "test-key"
    assert kwargs["base_url"] == "https://example.com/v1"
    assert kwargs["default_headers"]["APP-Code"] == "demo-app"
    assert kwargs["default_headers"]["x-session-affinity"] == "sticky-session"

    # Dynamic custom provider is treated as direct and defaults to "no-key".
    direct_cfg = Config.model_validate({
        "agents": {"defaults": {"provider": "my-company-api", "model": "gpt-4o-mini"}},
        "providers": {"my-company-api": {"apiBase": "https://example.com/v1"}},
    })
    with patch("nanobot.providers.openai_compat_provider.AsyncOpenAI") as mock_async_openai:
        provider = make_provider(direct_cfg)
        asyncio.run(provider._ensure_client())
    assert provider.get_default_model() == "gpt-4o-mini"
    assert provider._spec.name == "my_company_api"
    assert provider._spec.is_direct is True
    assert mock_async_openai.call_args.kwargs["api_key"] == "no-key"
    assert mock_async_openai.call_args.kwargs["base_url"] == "https://example.com/v1"

    # Auto-routed dynamic custom provider strips route prefix from chat kwargs and responses body.
    routed_cfg = Config.model_validate({
        "agents": {"defaults": {"provider": "auto", "model": "my-company-api/gpt-4o-mini"}},
        "providers": {"my-company-api": {"apiBase": "https://example.com/v1"}},
    })
    routed_provider = make_provider(routed_cfg)
    req = dict(
        messages=[{"role": "user", "content": "hi"}],
        tools=None,
        model=None,
        max_tokens=16,
        temperature=0.1,
        reasoning_effort=None,
        tool_choice=None,
    )
    assert routed_cfg.get_provider_name() == "my-company-api"
    assert routed_provider._build_kwargs(**req)["model"] == "gpt-4o-mini"
    assert routed_provider._build_responses_body(**req)["model"] == "gpt-4o-mini"

    # Preserves inner model namespace for forced dynamic provider and auto double-prefix.
    for provider_name, model in (
        ("my-company-api", "openai/gpt-4o-mini"),
        ("auto", "my-company-api/openai/gpt-4o-mini"),
    ):
        ns_cfg = Config.model_validate({
            "agents": {"defaults": {"provider": provider_name, "model": model}},
            "providers": {"my-company-api": {"apiBase": "https://example.com/v1"}},
        })
        assert make_provider(ns_cfg)._build_kwargs(**req)["model"] == "openai/gpt-4o-mini", (provider_name, model)

    # Rejects explicit and auto-detected dynamic custom providers without api_base.
    for payload, expected_msg in (
        (
            {
                "agents": {"defaults": {"provider": "my-company-api", "model": "gpt-4o-mini"}},
                "providers": {"my-company-api": {"apiKey": "sk-test"}},
            },
            "Provider 'my-company-api' requires api_base",
        ),
        (
            {
                "agents": {"defaults": {"provider": "auto", "model": "companyProxy/gpt-4o"}},
                "providers": {
                    "otherProxy": {"apiBase": "https://other.example.test/v1"},
                    "companyProxy": {"apiKey": "sk-company"},
                },
            },
            "Provider 'companyProxy' requires api_base",
        ),
    ):
        with pytest.raises(ValueError, match=expected_msg):
            make_provider(Config.model_validate(payload))


# ---------------------------------------------------------------------------
# Agent CLI command
# ---------------------------------------------------------------------------


def test_agent_cli_options_config_and_workspace_resolution(tmp_path: Path, monkeypatch) -> None:
    from nanobot.config import loader

    repo_root = Path(__file__).resolve().parents[2]
    monkeypatch.chdir(tmp_path)

    # --help exposes workspace, config, and theme options.
    help_result = runner.invoke(app, ["agent", "--help"])
    assert help_result.exit_code == 0
    stripped = _strip_ansi(help_result.stdout)
    for opt in ("--workspace", "-w", "--config", "-c", "--theme"):
        assert opt in stripped

    # Invalid TUI theme fails early without constructing AgentLoop.
    with _mock_agent_runtime(tmp_path / "theme") as rt:
        result = runner.invoke(app, ["agent", "-m", "hello", "--theme", "sepia"])
        assert result.exit_code != 0
        assert "must be auto, dark, or light" in result.output
        rt["from_config"].assert_not_called()

    # Default config when no workspace or config flags are provided.
    with _mock_agent_runtime(tmp_path / "default") as rt:
        result = runner.invoke(app, ["agent", "-m", "hello"])
        assert result.exit_code == 0
        assert rt["load_config"].call_args.args == (None,)
        assert rt["sync_templates"].call_args.args == (rt["config"].workspace_path,)
        assert rt["from_config"].call_args.args[0].workspace_path == rt["config"].workspace_path
        rt["agent_loop"].process_direct.assert_awaited_once()
        rt["print_response"].assert_called_once_with("mock-response", render_markdown=True, metadata={})

    # Explicit -c sets and loads resolved config path.
    with monkeypatch.context() as mp, _mock_agent_runtime(tmp_path / "explicit_cfg") as rt:
        config_path = tmp_path / "explicit_cfg" / "agent-config.json"
        config_path.write_text("{}", encoding="utf-8")
        mp.setattr(loader, "_current_config_path", None)
        result = runner.invoke(app, ["agent", "-m", "hello", "-c", str(config_path)])
        assert result.exit_code == 0
        assert loader.get_config_path() == config_path.resolve()
        assert rt["load_config"].call_args.args == (config_path.resolve(),)

    # -w overrides workspace for both absolute and relative paths.
    abs_workspace = tmp_path / "abs-agent-workspace"
    rel_workspace = Path(f"relative-workspace-{uuid4().hex}")
    for i, workspace_path in enumerate((abs_workspace, rel_workspace)):
        with _mock_agent_runtime(tmp_path / f"ws_override_{i}") as rt:
            result = runner.invoke(app, ["agent", "-m", "hello", "-w", str(workspace_path)])
            assert result.exit_code == 0, workspace_path
            assert rt["config"].agents.defaults.workspace == str(workspace_path)
            assert rt["sync_templates"].call_args.args == (workspace_path,)
            assert rt["from_config"].call_args.args[0].workspace_path == workspace_path
    assert abs_workspace.is_dir()
    assert (tmp_path / rel_workspace).is_dir()
    assert not (repo_root / rel_workspace).exists()

    # -w wins over config workspace when combined with -c.
    with monkeypatch.context() as mp, _mock_agent_runtime(tmp_path / "ws_wins") as rt:
        config_path = tmp_path / "ws_wins" / "agent-config.json"
        config_path.write_text("{}", encoding="utf-8")
        mp.setattr(loader, "_current_config_path", None)
        workspace_path = tmp_path / "ws_wins_workspace"
        result = runner.invoke(app, ["agent", "-m", "hello", "-c", str(config_path), "-w", str(workspace_path)])
        assert result.exit_code == 0
        assert rt["load_config"].call_args.args == (config_path.resolve(),)
        assert rt["config"].agents.defaults.workspace == str(workspace_path)
        assert rt["sync_templates"].call_args.args == (workspace_path,)
        assert rt["from_config"].call_args.args[0].workspace_path == workspace_path


def test_one_shot_agent_failure_notices_exceptions_and_tool_hints(tmp_path: Path) -> None:
    # TurnFailureNotice maps model/tool failures to user-facing notices and exit codes.
    failure_cases = [
        ("model", "empty_final_response", "The model didn't return a final answer. Please try again."),
        ("model", "empty_final_response_length", "The model reached its output limit before returning a final answer."),
        ("model", "billing", "The model provider has no quota available. Check the provider account's billing and try again."),
        ("model", "server", "The model request failed. Check the provider configuration or service status and try again."),
        ("tool", None, "A tool failed before the request could be completed."),
    ]
    for i, (kind, error_kind, notice) in enumerate(failure_cases):
        with _mock_agent_runtime(tmp_path / f"failure_{i}") as rt:
            async def _fail_after_output(*args, on_stream, on_stream_end, _k=kind, _ek=error_kind, **kwargs):
                await on_stream("Partial answer")
                await on_stream_end()
                return OutboundMessage(
                    channel="cli",
                    chat_id="direct",
                    content="",
                    event=TurnFailureNotice(failure_kind=_k, failure_error_kind=_ek),
                )

            rt["agent_loop"].process_direct.side_effect = _fail_after_output
            result = runner.invoke(app, ["agent", "-m", "hello", "--no-markdown"])
            assert "Partial answer" in result.output, (kind, error_kind)
            assert result.exit_code == (1 if kind == "model" else 0), result.output
            assert " ".join(result.output.split()).count(notice) == 1, (kind, error_kind)
            rt["print_response"].assert_not_called()

    from nanobot.agent.context_governance import ContextWindowExceededError

    with _mock_agent_runtime(tmp_path / "overflow") as rt:
        rt["agent_loop"].process_direct.side_effect = ContextWindowExceededError(
            session_key="private", estimated_tokens=2000, input_budget=1000, source="test",
        )
        result = runner.invoke(app, ["agent", "-m", "hello"])
        assert result.exit_code == 1
        assert "context window" in result.output and "/new" in result.output
        assert "private" not in result.output

    # Unhandled internal exceptions hide private diagnostic details.
    with _mock_agent_runtime(tmp_path / "internal_error") as rt:
        rt["agent_loop"].process_direct.side_effect = RuntimeError("private diagnostic details")
        result = runner.invoke(app, ["agent", "-m", "hello"])
        assert result.exit_code == 1
        assert "An internal error prevented nanobot from completing the request." in result.output
        assert "private diagnostic details" not in result.output
        rt["print_response"].assert_not_called()

    # Structured tool hints render truncated progress lines only when enabled.
    events = [{
        "phase": "start",
        "call_id": "search-1",
        "name": "web_search",
        "arguments": {"query": "abcdefghijklmnopqrstuvwxyz"},
    }]
    for enabled in (True, False):
        with _mock_agent_runtime(tmp_path / f"hints_{enabled}") as rt:
            cfg = rt["config"]
            cfg.channels.send_tool_hints = enabled
            cfg.channels.send_progress = False
            cfg.agents.defaults.tool_hint_max_length = 20

            async def _process_direct(*_args, on_progress, **_kwargs):
                await on_progress("", tool_hint=True, tool_events=events)
                return OutboundMessage(channel="cli", chat_id="direct", content="Done")

            rt["agent_loop"].process_direct.side_effect = _process_direct
            with patch("nanobot.cli.terminal._print_cli_progress_line") as print_progress:
                result = runner.invoke(app, ["agent", "-m", "search"])
            assert result.exit_code == 0, result.output
            if enabled:
                assert print_progress.call_args.args[0] == 'search "abcdefghijklmnopqrs…"'
            else:
                print_progress.assert_not_called()


def test_one_shot_agent_assembles_goal_without_background_queue(monkeypatch, tmp_path: Path) -> None:
    from nanobot.providers.base import GenerationSettings, LLMResponse, ToolCallRequest
    from nanobot.session.manager import SessionManager

    config = Config()
    config.agents.defaults.workspace = str(tmp_path / "workspace")
    config.agents.defaults.max_tool_iterations = 1
    config.bind_source_path(tmp_path / "instance" / "config.json")
    provider = _fake_provider()
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.estimate_prompt_tokens.return_value = (100, "test")
    provider.chat_stream_with_retry = AsyncMock(side_effect=[
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="goal", name="create_goal", arguments={"objective": "Do the synthetic task."},
        )]),
        LLMResponse(content=None, tool_calls=[ToolCallRequest(
            id="complete", name="update_goal", arguments={"action": "complete", "recap": "Verified."},
        )]),
        LLMResponse(content="Verified."),
    ])
    monkeypatch.setattr("nanobot.cli.agent._load_runtime_config", lambda *_args: config)
    monkeypatch.setattr("nanobot.cli.agent.sync_workspace_templates", lambda *_args: None)
    monkeypatch.setattr("nanobot.cli.agent.is_default_workspace", lambda *_args: False)
    monkeypatch.setattr("nanobot.providers.factory.make_provider", lambda *_args: provider)
    monkeypatch.setattr("nanobot.config.home._home_path", tmp_path / "home")
    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "instance" / "config.json")

    result = runner.invoke(app, ["agent", "--classic", "-m", "/goal Do the synthetic task."])
    assert result.exit_code == 0, result.output
    assert provider.chat_stream_with_retry.await_count == 3
    calls = provider.chat_stream_with_retry.await_args_list
    assert all(call.kwargs["tools"] for call in calls[:2])
    assert not calls[2].kwargs.get("tools")
    assert "Verified." in result.output
    sessions = SessionManager(config.workspace_path, sessions_root=tmp_path / "instance" / "sessions")
    goal = sessions.get_or_create("cli:direct").metadata["goal_state"]
    assert goal["status"] == "completed" and goal["objective"] == "Do the synthetic task."


def test_agent_non_default_workspace_does_not_migrate_legacy_cron(
    monkeypatch, tmp_path: Path,
) -> None:
    for mode in ("cli-override", "config-workspace"):
        case_dir = tmp_path / mode
        config_file = _write_instance_config(case_dir)
        legacy_dir = case_dir / "global" / "cron"
        legacy_dir.mkdir(parents=True)
        legacy_file = legacy_dir / "jobs.json"
        legacy_file.write_text('{"jobs": []}', encoding="utf-8")

        target_workspace = case_dir / ("override-workspace" if mode == "cli-override" else "custom-workspace")
        config = Config()
        if mode == "config-workspace":
            config.agents.defaults.workspace = str(target_workspace)
        seen: dict[str, Path] = {}

        class _FakeCron:
            def __init__(self, store_path: Path, *, admission=None) -> None:
                seen["cron_store"] = store_path

        class _FakeAgentLoop:
            @classmethod
            def from_config(cls, config, bus=None, **extra):
                return cls(**extra)

            def __init__(self, *args, **kwargs) -> None:
                pass

            async def process_direct(self, *_args, **_kwargs):
                return OutboundMessage(channel="cli", chat_id="direct", content="ok")

            async def aclose(self) -> None:
                return None

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.config.loader.set_config_path", lambda _path: None)
            mp.setattr("nanobot.config.loader.load_config", lambda _path=None: config)
            mp.setattr("nanobot.cli.agent.sync_workspace_templates", lambda _path: None)
            mp.setattr("nanobot.providers.factory.make_provider", lambda _config: _fake_provider())
            mp.setattr("nanobot.bus.queue.MessageBus", lambda: object())
            mp.setattr("nanobot.config.paths.get_cron_dir", lambda: legacy_dir)
            mp.setattr("nanobot.cron.service.CronService", _FakeCron)
            _patch_fake_agent_loop(mp, "nanobot.cli.agent.AgentLoop", _FakeAgentLoop)
            mp.setattr("nanobot.cli.terminal._print_agent_response", lambda *_args, **_kwargs: None)

            args = ["agent", "-m", "hello", "-c", str(config_file)]
            if mode == "cli-override":
                args.extend(["-w", str(target_workspace)])
            result = runner.invoke(app, args)

        assert result.exit_code == 0, mode
        assert seen["cron_store"] == target_workspace / "cron" / "jobs.json", mode
        assert legacy_file.exists(), mode
        assert not (target_workspace / "cron" / "jobs.json").exists(), mode


# ---------------------------------------------------------------------------
# Heartbeat parsing, targeting, and empty response handling
# ---------------------------------------------------------------------------


def test_heartbeat_task_detection_and_target_selection() -> None:
    from nanobot.cli.gateway_runtime import (
        _heartbeat_has_active_tasks,
        _pick_heartbeat_target_from_sessions,
    )
    from nanobot.utils.helpers import load_bundled_template

    for content, expected in (
        ("", False),
        ("# Title\n\n## Active Tasks\n", False),
        ("<!--\nmulti-line\ncomment\n-->\n", False),
        ("<!-- single line -->\n", False),
        ("## Active Tasks\n\n- water the plants\n", True),
        ("## Active Tasks\n\n### Garden\n\n- water the plants\n", True),
        ("## Notes\n\nsome random note\n", False),
        ("stray text before any heading\n## Active Tasks\n\n- task\n", True),
        ("stray text before any heading\n", False),
    ):
        assert _heartbeat_has_active_tasks(content) is expected, repr(content)

    assert _heartbeat_has_active_tasks(load_bundled_template("HEARTBEAT.md")) is False

    target = _pick_heartbeat_target_from_sessions(
        enabled_channels=["websocket"],
        archived_keys=["websocket:archived"],
        sessions=[{"key": "websocket:archived"}, {"key": "websocket:active"}],
    )
    assert target == ("websocket", "active")


def test_heartbeat_and_dream_record_failures_without_delivery(monkeypatch, tmp_path: Path) -> None:
    from nanobot.agent.dream import DreamResult
    from nanobot.cron.service import CronService

    cases: list[tuple[TurnFailureNotice | None, str | None]] = [
        (None, None),
        (TurnFailureNotice("model", "empty_final_response_length"), "empty_final_response_length"),
    ]
    for i, (notice, expected_error) in enumerate(cases):
        case_dir = tmp_path / f"case_{i}"
        config_file = _write_instance_config(case_dir)
        config = Config()
        config.agents.defaults.workspace = str(case_dir / "workspace")
        config.agents.defaults.dream.enabled = True
        config.workspace_path.mkdir(parents=True)
        (config.workspace_path / "HEARTBEAT.md").write_text(
            "## Active Tasks\n\n- Check repository health\n",
            encoding="utf-8",
        )

        provider = _fake_provider()
        bus = MagicMock()
        bus.publish_outbound = AsyncMock()
        direct = AsyncMock(return_value=OutboundMessage(channel="telegram", chat_id="u1", content="", event=notice))

        class _FakeSessionManager(_EmptyGatewaySessionManager):
            def __init__(self, _workspace: Path) -> None:
                pass

            @property
            def state(self):
                state = super().state
                state.list_sessions.return_value = [{"key": "telegram:u1"}]
                state.read_header = AsyncMock(return_value=SimpleNamespace(generation="generation"))
                return state

        class _TestCron(CronService):
            def register_system_job(self, job: CronJob) -> CronJob:
                registered = super().register_system_job(job)
                if job.id == "heartbeat":
                    raise _StopGatewayError("stop")
                return registered

        cron = _TestCron(case_dir / "cron" / "jobs.json")

        class _FakeAgentLoop(_GatewayAgentContractStub):
            @classmethod
            def from_config(cls, config, bus=None, **extra):
                return cls(**extra)

            def __init__(self, *args, **kwargs) -> None:
                self.model = "test-model"
                self.provider = kwargs.get("provider", object())
                self.sessions = kwargs["session_manager"]
                self.tools = {}

            process_direct = direct

            async def aclose(self) -> None:
                return None

            async def run(self) -> None:
                return None

            def stop(self) -> None:
                return None

        class _FakeChannelManager:
            def __init__(self, *_args, **_kwargs) -> None:
                self.enabled_channels = ["telegram"]

        async def _unexpected_evaluator(*_args, **_kwargs) -> bool:
            raise AssertionError("empty heartbeat response must not be evaluated")

        with monkeypatch.context() as mp:
            _patch_cli_command_runtime(
                mp,
                config,
                make_provider=lambda _config: provider,
                message_bus=lambda: bus,
                session_manager=_FakeSessionManager,
                cron_service=lambda *_args, **_kwargs: cron,
            )
            _patch_fake_agent_loop(mp, "nanobot.cli.gateway_runtime.AgentLoop", _FakeAgentLoop)
            mp.setattr("nanobot.channels.manager.ChannelManager", _FakeChannelManager)
            mp.setattr("nanobot.cli.gateway_runtime.ensure_webui_session_archives", AsyncMock(return_value=[]))
            mp.setattr("nanobot.cli.gateway_runtime.evaluate_response", _unexpected_evaluator)

            result = runner.invoke(app, ["gateway", "--config", str(config_file)])

            assert isinstance(result.exception, _StopGatewayError), expected_error
            dream = AsyncMock(return_value=DreamResult(error=expected_error))
            mp.setattr("nanobot.agent.dream.run_dream", dream)
            expected_status = "error" if expected_error else "ok"
            for job_id in ("heartbeat", "dream"):
                assert asyncio.run(cron.run_job(job_id)), job_id
                job = CronService(cron.store_path).get_job(job_id)
                assert job is not None
                (run,) = job.state.run_history
                assert run.status == job.state.last_status == expected_status, job_id
                assert run.error == job.state.last_error == expected_error, job_id
            direct.assert_awaited_once()
            dream.assert_awaited_once()
            bus.publish_outbound.assert_not_awaited()


# ---------------------------------------------------------------------------
# WebUI CLI command, dev sidecar, browser readiness, and log tailing
# ---------------------------------------------------------------------------


def test_webui_setup_confirmation_and_config_announcement(monkeypatch, tmp_path: Path) -> None:
    from nanobot.config import loader

    # Restores interactive TTY mode before resolving/loading config.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "tty_order"
        case_dir.mkdir()
        config_file = case_dir / "config.json"
        config_file.write_text("{}", encoding="utf-8")
        calls: list[str] = []
        original_resolve = cli_webui._resolve_webui_config_path
        mp.setattr(cli_webui, "ensure_interactive_tty_mode", lambda: calls.append("tty"))
        mp.setattr(
            cli_webui,
            "_resolve_webui_config_path",
            lambda path: calls.append("config") or original_resolve(path),
        )
        _patch_webui_provider_ready(mp)
        mp.setattr(cli_webui, "sync_workspace_templates", lambda _path, **_kwargs: None)
        _patch_gateway_ports_free(mp)
        _patch_webui_managed_gateway(mp)
        result = runner.invoke(app, ["webui", "--config", str(config_file), "--yes", "--no-open"])
        assert result.exit_code == 0
        assert calls[:2] == ["tty", "config"]

    # Creates config and enables local websocket with one confirmation (or --yes).
    for yes in (True, False):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"create_yes_{yes}"
            config_file = case_dir / "instance" / "config.json"
            workspace = case_dir / "workspace"
            seen: dict[str, object] = {}
            _patch_webui_provider_ready(mp)
            _patch_gateway_ports_free(mp)
            mp.setattr(cli_webui_support, "_cli_can_prompt", lambda: True)
            mp.setattr(
                "nanobot.cli.webui.sync_workspace_templates",
                lambda path, **kwargs: seen.update(templates=path, templates_options=kwargs),
            )
            _patch_webui_managed_gateway(mp, seen)

            result = runner.invoke(
                app,
                [
                    "webui",
                    "--config", str(config_file),
                    "--workspace", str(workspace),
                    "--port", "8899",
                    "--gateway-port", "18888",
                    *(["--yes"] if yes else []),
                    "--no-open",
                ],
                input="y\n" if not yes else None,
            )

            assert result.exit_code == 0, result.output
            assert result.stdout.count("[Y/n]") == (0 if yes else 1)
            assert result.stdout.count("Config:") == 1
            data = json.loads(config_file.read_text(encoding="utf-8"))
            websocket = data["channels"]["websocket"]
            assert data["tools"]["restrictToWorkspace"] is True
            assert websocket["enabled"] is True
            assert websocket["host"] == "127.0.0.1"
            assert websocket["port"] == 8899
            assert websocket["websocketRequiresToken"] is True
            assert len(websocket["tokenIssueSecret"]) >= 32
            assert data["agents"]["defaults"]["workspace"] == str(workspace)
            assert seen["templates"] == workspace
            assert seen["templates_options"] == {"silent": True}
            options = seen["start_options"]
            assert options.port == 18888
            assert options.config_path == str(config_file.resolve(strict=False))
            assert options.workspace == str(workspace.resolve(strict=False))
            compact_output = re.sub(r"\s+", " ", _strip_ansi(result.stdout))
            assert "WebUI ready" in compact_output
            assert f"http://127.0.0.1:8899/#/?bootstrapSecret={websocket['tokenIssueSecret']}" in result.stdout.splitlines()
            assert "Open in your browser:" in compact_output
            assert "Ctrl+C" in compact_output
            assert seen["lease_release_wait_for_stop"] is False
            assert "stop_timeout" not in seen

    # Preserves a profile restored concurrently during the setup confirmation prompt.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "restored_profile"
        case_dir.mkdir()
        config_file = case_dir / "config.json"
        restored = json.dumps({
            "agents": {"defaults": {"workspace": str(case_dir / "workspace")}},
            "channels": {"websocket": {"enabled": True, "tokenIssueSecret": "fixture-secret"}},
        })
        _patch_webui_provider_ready(mp)
        _patch_gateway_ports_free(mp)
        _patch_webui_managed_gateway(mp)
        mp.setattr(cli_webui_support, "_cli_can_prompt", lambda: True)

        def _restore_profile(_prompt, *, default):
            config_file.write_text(restored, encoding="utf-8")
            return True

        mp.setattr(cli_webui_support.typer, "confirm", _restore_profile)
        result = runner.invoke(app, ["webui", "--config", str(config_file), "--no-open"])
        assert result.exit_code == 0, result.output
        assert config_file.read_text(encoding="utf-8") == restored

    # Announces existing config exactly once whether explicit or default.
    for explicit_config in (True, False):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"announce_{explicit_config}"
            config_file = case_dir / "instance" / "config.json"
            config = Config()
            config.agents.defaults.workspace = str(case_dir / "workspace")
            loader.save_config(config, config_file)
            default_config = case_dir / "default" / "config.json" if explicit_config else config_file
            mp.setattr(loader, "_current_config_path", default_config)
            _patch_webui_provider_ready(mp)
            _patch_gateway_ports_free(mp)
            _patch_webui_managed_gateway(mp)

            args = ["webui", "--yes", "--no-open"]
            if explicit_config:
                args.extend(["--config", str(config_file)])
            result = runner.invoke(app, args)
            assert result.exit_code == 0, result.output
            assert result.stdout.count("Config:") == 1
            assert f"Config: {config_file}" in result.stdout


def test_webui_provider_setup_and_startup_errors(monkeypatch, tmp_path: Path) -> None:
    # Readiness timeout fails without printing bootstrapSecret login link.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "not_ready"
        case_dir.mkdir()
        config_file = case_dir / "config.json"
        config_file.write_text(
            json.dumps({"agents": {"defaults": {"workspace": str(case_dir / "workspace")}}}),
            encoding="utf-8",
        )
        _patch_webui_provider_ready(mp)
        _patch_gateway_ports_free(mp)
        _patch_webui_managed_gateway(mp)
        mp.setattr("nanobot.cli.webui._wait_for_webui", lambda *_args, **_kwargs: False)

        result = runner.invoke(app, ["webui", "--config", str(config_file), "--yes", "--no-open"])
        assert result.exit_code == 1
        assert "WebUI did not become ready" in result.stdout
        assert "Logs:" in result.stdout
        assert "bootstrapSecret=" not in result.stdout

    # Legacy `webui --background` points to `nanobot gateway --background` without touching config.
    bg_dir = tmp_path / "background_removed"
    bg_config = bg_dir / "config.json"
    bg_workspace = bg_dir / "workspace"
    bg_result = runner.invoke(
        app,
        ["webui", "--background", "--config", str(bg_config), "--workspace", str(bg_workspace)],
    )
    assert bg_result.exit_code == 1
    compact = _strip_ansi(bg_result.stdout).replace("\n", " ")
    assert "webui --background` no longer owns gateway lifecycle" in compact
    assert "nanobot gateway --background --config" in compact
    assert "--workspace" in compact
    assert not bg_config.exists()

    # Resumes first run without provider setup for both interactive and --yes invocations.
    for i, resume_args in enumerate(([], ["--yes"])):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"resume_{i}"
            case_dir.mkdir()
            config_file = case_dir / "config.json"
            seen: dict[str, object] = {}
            _patch_gateway_ports_free(mp)
            mp.setattr("nanobot.cli.webui.sync_workspace_templates", lambda _path, **_kwargs: None)
            _patch_webui_managed_gateway(mp, seen)

            args = ["webui", "--config", str(config_file), "--workspace", str(case_dir / "workspace")]
            first = runner.invoke(app, [*args, "--yes", "--no-open"])
            assert first.exit_code == 0
            assert config_file.exists()
            assert seen["start_options"].config_path == str(config_file.resolve(strict=False))
            assert "Choose a provider and model:\nWebUI Settings → Models." in first.stdout
            assert "anthropic" not in first.stdout.lower()
            assert "Model setup is incomplete" not in first.stdout
            assert first.stdout.index("WebUI ready") < first.stdout.index("Next step")

            saved_config = json.loads(config_file.read_text(encoding="utf-8"))
            seen.clear()
            resumed = runner.invoke(app, [*args, *resume_args, "--no-open"])
            assert resumed.exit_code == 0, resumed.stdout
            assert seen["start_options"].config_path == str(config_file.resolve(strict=False))
            assert "Choose a provider and model:\nWebUI Settings → Models." in resumed.stdout
            assert "anthropic" not in resumed.stdout.lower()
            assert "Model setup is incomplete" not in resumed.stdout
            assert "Quick Start" not in resumed.stdout
            assert json.loads(config_file.read_text(encoding="utf-8")) == saved_config
            assert saved_config["channels"]["websocket"]["host"] == "127.0.0.1"
            assert saved_config["channels"]["websocket"]["tokenIssueSecret"]

    # Missing runtime env var fails before starting gateway without clobbering config placeholder.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "missing_env"
        case_dir.mkdir()
        config_file = case_dir / "config.json"
        missing_env = "NANOBOT_TEST_MISSING_WEBUI_SECRET"
        mp.delenv(missing_env, raising=False)
        config_file.write_text(
            json.dumps({
                "agents": {"defaults": {"provider": "ollama", "model": "ollama/qwen3"}},
                "channels": {
                    "websocket": {
                        "enabled": True,
                        "host": "0.0.0.0",
                        "tokenIssueSecret": f"${{{missing_env}}}",
                    }
                },
            }),
            encoding="utf-8",
        )
        result = runner.invoke(app, ["webui", "--config", str(config_file), "--yes", "--no-open"])
        assert result.exit_code == 1
        assert missing_env in result.stdout
        assert "nanobot status --config" in result.stdout
        assert config_file.name in _without_rendered_line_breaks(result.stdout)
        assert "Traceback" not in result.stdout
        assert f"${{{missing_env}}}" in config_file.read_text(encoding="utf-8")

    # --yes opens settings for incomplete custom model setup while preserving custom fields.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "incomplete_custom"
        case_dir.mkdir()
        config_file = case_dir / "config.json"
        config_file.write_text(
            json.dumps({
                "agents": {"defaults": {"provider": "custom", "model": "custom/test-model"}},
                "providers": {"custom": {"displayName": "Custom"}},
            }),
            encoding="utf-8",
        )
        _patch_gateway_ports_free(mp)
        seen = _patch_webui_managed_gateway(mp)
        result = runner.invoke(
            app,
            ["webui", "--config", str(config_file), "--workspace", str(case_dir / "workspace"), "--yes", "--no-open"],
        )
        assert result.exit_code == 0, result.stdout
        assert seen["start_options"].config_path == str(config_file.resolve(strict=False))
        assert "Model setup is incomplete" in result.stdout
        assert "Settings → Models" in _without_rendered_line_breaks(result.stdout)
        saved = json.loads(config_file.read_text(encoding="utf-8"))
        assert saved["agents"]["defaults"]["model"] == "custom/test-model"
        assert saved["providers"]["custom"]["displayName"] == "Custom"


def test_webui_detached_and_dock_lifecycle(monkeypatch, tmp_path: Path) -> None:
    # Detached gateway (explicit --detach or managed installer) does not retain launcher lease.
    for managed in (False, True):
        for no_dock in (False, True):
            with monkeypatch.context() as mp:
                case_dir = tmp_path / f"detach_{managed}_{no_dock}"
                case_dir.mkdir()
                config = case_dir / "config.json"
                _patch_webui_provider_ready(mp)
                _patch_gateway_ports_free(mp)
                seen = _patch_webui_managed_gateway(mp)
                requested: list[tuple[Path, bool]] = []
                mp.setattr(
                    cli_webui,
                    "request_gateway_icon",
                    lambda instance, *, enabled: requested.append((instance, enabled)),
                )
                if managed:
                    prefix = case_dir / "managed"
                    prefix.mkdir()
                    (prefix / "nanobot-install.json").write_text(
                        json.dumps({
                            "schema_version": 1,
                            "owner": "nanobot-installer",
                            "environment": str(prefix),
                            "extras": [],
                        }),
                        encoding="utf-8",
                    )
                    mp.setattr(sys, "prefix", str(prefix))

                result = runner.invoke(
                    app,
                    [
                        "webui", "--config", str(config), "--yes", "--no-open",
                        *([] if managed else ["--detach"]),
                        *(["--no-dock"] if no_dock else []),
                    ],
                )
                assert result.exit_code == 0, result.output
                assert "start_options" in seen
                assert "attached_runtime" not in seen
                assert "lease_release_wait_for_stop" not in seen
                assert "Stop nanobot" in result.stdout
                assert len(requested) == 1
                assert requested[0][0].parent == case_dir / "run"
                assert requested[0][1] is not no_dock

    # Attached foreground client is wrapped by dock_icon lifetime.
    for no_dock in (False, True):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"dock_{no_dock}"
            case_dir.mkdir()
            config_file = case_dir / "config.json"
            config_file.write_text("{}", encoding="utf-8")
            _patch_gateway_ports_free(mp)
            _patch_webui_provider_ready(mp)
            _patch_webui_managed_gateway(mp)
            events: list[str] = []

            @contextmanager
            def _desktop(url, *, instance, enabled, _no_dock=no_dock, _case_dir=case_dir):
                assert url.startswith("http://127.0.0.1:")
                assert instance.parent == _case_dir / "run"
                assert enabled is not _no_dock
                events.append("icon attached")
                try:
                    yield
                finally:
                    events.append("icon detached")

            mp.setattr(cli_webui, "dock_icon", _desktop)
            mp.setattr(
                cli_webui,
                "_attach_to_background_gateway",
                lambda *_args, **_kwargs: events.append("gateway attached"),
            )
            result = runner.invoke(
                app,
                ["webui", "--config", str(config_file), "--no-open", "--yes", *(["--no-dock"] if no_dock else [])],
            )
            assert result.exit_code == 0, result.output
            assert events == ["icon attached", "gateway attached", "icon detached"]


def test_webui_dev_sidecar_and_gateway_integration(monkeypatch, tmp_path: Path) -> None:
    # --dev starts Vite sidecar alongside managed gateway across default/custom dev ports.
    for dev_port in (5173, 5174):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"dev_{dev_port}"
            case_dir.mkdir()
            config_file = case_dir / "config.json"
            config_file.write_text("{}", encoding="utf-8")
            seen: dict[str, object] = {}
            _patch_webui_provider_ready(mp)
            _patch_gateway_ports_free(mp)
            mp.setattr("nanobot.cli.webui.sync_workspace_templates", lambda _path, **_kwargs: None)

            @contextmanager
            def _fake_dev_server(**kwargs):
                seen["dev_kwargs"] = kwargs
                seen["dev_running"] = True
                dev_server = SimpleNamespace(ensure_running=lambda: None)
                seen["dev_server"] = dev_server
                try:
                    yield dev_server
                finally:
                    seen["dev_running"] = False

            mp.setattr("nanobot.cli.webui.run_webui_dev_server", _fake_dev_server)
            _patch_webui_managed_gateway(mp, seen)
            mp.setattr(
                "nanobot.cli.webui._prepare_webui_bundle_for_gateway",
                lambda *_args, **_kwargs: pytest.fail("dev mode must not inspect the bundled WebUI"),
            )
            mp.setattr(
                "nanobot.cli.webui._attach_to_background_gateway",
                lambda runtime, **kwargs: seen.update(
                    attached_runtime=runtime,
                    attach_kwargs=kwargs,
                    attached_while_dev_running=seen["dev_running"],
                ),
            )
            mp.setattr(
                "nanobot.cli.webui._open_webui_browser",
                lambda url, **_kwargs: seen.__setitem__("opened_url", url),
            )

            result = runner.invoke(
                app,
                [
                    "webui", "--dev", "--dev-port", str(dev_port),
                    "--config", str(config_file),
                    "--port", "8899", "--gateway-port", "18888", "--yes",
                ],
            )
            assert result.exit_code == 0, dev_port
            dev_kwargs = seen["dev_kwargs"]
            assert isinstance(dev_kwargs, dict)
            assert dev_kwargs["target_url"] == "http://127.0.0.1:8899"
            assert dev_kwargs["port"] == dev_port
            saved = json.loads(config_file.read_text(encoding="utf-8"))
            secret = saved["channels"]["websocket"]["tokenIssueSecret"]
            browser_url = f"http://127.0.0.1:{dev_port}/#/?bootstrapSecret={secret}"
            assert seen["start_options"].port == 18888
            assert seen["attached_while_dev_running"] is True
            assert seen["attach_kwargs"]["poll_hook"] == seen["dev_server"].ensure_running
            assert seen["opened_url"] == browser_url
            assert seen["dev_running"] is False
            assert seen["dev_running_at_release"] is False
            assert seen["lease_release_wait_for_stop"] is False
            assert "WebUI ready (development)" in result.stdout
            assert browser_url in result.stdout.splitlines()

    # Waiting with an external foreground gateway polls health endpoint without probing WebSocket.
    with monkeypatch.context() as mp:
        health_results = iter((True, False))
        health_calls: list[tuple[str, int]] = []
        sidecar_checks = 0

        def _fake_health(host: str, port: int) -> bool:
            health_calls.append((host, port))
            return next(health_results)

        mp.setattr("nanobot.cli.webui._gateway_health_ready", _fake_health)
        mp.setattr(
            "nanobot.cli.webui._webui_endpoint_reachable",
            lambda _url: pytest.fail("must not probe the WebSocket endpoint while waiting"),
        )
        mp.setattr("time.sleep", lambda _seconds: None)

        def _ensure_sidecar_running() -> None:
            nonlocal sidecar_checks
            sidecar_checks += 1

        dev_server = MagicMock()
        dev_server.ensure_running.side_effect = _ensure_sidecar_running
        cli_webui._wait_with_existing_foreground_gateway("127.0.0.1", 18888, dev_server)
        assert health_calls == [("127.0.0.1", 18888), ("127.0.0.1", 18888)]
        assert sidecar_checks == 2


@pytest.mark.asyncio
async def test_webui_dev_monitor_and_browser_readiness(monkeypatch, capsys) -> None:
    # Dev monitor raises when sidecar exits unexpectedly.
    failing_server = MagicMock()
    failing_server.ensure_running.side_effect = WebUIDevError(
        "WebUI development server exited unexpectedly (code 23)"
    )
    with pytest.raises(WebUIDevError, match=r"exited unexpectedly \(code 23\)"):
        await cli_gateway_runtime._watch_webui_dev_server(
            failing_server,
            asyncio.Event(),
            poll_interval_s=0,
        )

    # Dev monitor returns cleanly without polling when shutdown_event is already set.
    idle_server = MagicMock()
    shutdown_event = asyncio.Event()
    shutdown_event.set()
    await cli_gateway_runtime._watch_webui_dev_server(idle_server, shutdown_event, poll_interval_s=0)
    idle_server.ensure_running.assert_not_called()

    # HTTP readiness probe accepts 401 HTTPError and rejects connection URLError.
    with monkeypatch.context() as mp:
        def _auth_required(*_args, **_kwargs):
            raise urllib.error.HTTPError(
                "http://127.0.0.1:8765/webui/bootstrap", 401, "authentication required", hdrs=None, fp=None,
            )

        mp.setattr("urllib.request.urlopen", _auth_required)
        assert cli_gateway_runtime._http_endpoint_responding("http://127.0.0.1:8765/webui/bootstrap") is True

    with monkeypatch.context() as mp:
        def _unavailable(*_args, **_kwargs):
            raise urllib.error.URLError("connection refused")

        mp.setattr("urllib.request.urlopen", _unavailable)
        assert cli_gateway_runtime._http_endpoint_responding("http://127.0.0.1:8765/webui/bootstrap") is False

    # Browser launcher stays silent on launch success.
    with monkeypatch.context() as mp:
        opened: list[str] = []
        url = "http://127.0.0.1:8765/#/?bootstrapSecret=super-secret"
        mp.setattr(cli_webui_support, "_text_only_browser_name", lambda: None)
        mp.setattr(cli_webui_support, "_launch_browser", lambda value: opened.append(value) or True)
        assert cli_webui_support._open_webui_browser(url, wait=False) is True
        assert opened == [url]
        assert _strip_ansi(capsys.readouterr().out) == ""

    # Browser launcher reports failure when OS launch returns False.
    with monkeypatch.context() as mp:
        mp.setattr(cli_webui_support, "_text_only_browser_name", lambda: None)
        mp.setattr(cli_webui_support, "_launch_browser", lambda _value: False)
        assert cli_webui_support._open_webui_browser("http://127.0.0.1:8765/", wait=False) is False
        assert "Could not open a browser automatically." in _strip_ansi(capsys.readouterr().out)

    # Browser launcher refuses text-only browsers without attempting launch.
    with monkeypatch.context() as mp:
        mp.setattr(cli_webui_support.sys, "platform", "linux")
        mp.delenv("WSL_DISTRO_NAME", raising=False)
        mp.setattr(cli_webui_support.webbrowser, "get", lambda: SimpleNamespace(name="links"))
        mp.setattr(
            cli_webui_support,
            "_launch_browser",
            lambda _value: pytest.fail("text-only browser must not be opened"),
        )
        assert cli_webui_support._open_webui_browser("http://127.0.0.1:8765/", wait=False) is False
        output = re.sub(r"\s+", " ", _strip_ansi(capsys.readouterr().out))
        assert "links" in output
        assert "does not support JavaScript" in output


def test_webui_foreground_attaches_managed_and_respects_unmanaged_gateway(
    monkeypatch, tmp_path: Path, mock_webui_bundle: MagicMock,
) -> None:
    # Attaches to an already-running managed gateway and opens bootstrap URL.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "managed"
        case_dir.mkdir()
        config_file = case_dir / "config.json"
        config_file.write_text("{}", encoding="utf-8")
        seen: dict[str, object] = {}
        _record_gateway_lease_release(mp, seen)
        _patch_webui_provider_ready(mp)
        mp.setattr("nanobot.cli.webui.sync_workspace_templates", lambda _path, **_kwargs: None)
        mp.setattr("nanobot.cli.webui._wait_for_webui", lambda *_args, **_kwargs: True)
        mp.setattr(cli_webui, "_tcp_endpoint_reachable", lambda *_args: True)
        mp.setattr("nanobot.cli.webui._gateway_health_ready", lambda *_args, **_kwargs: True)
        mp.setattr("nanobot.cli.webui_support._gateway_health_ready", lambda *_args, **_kwargs: True)
        mp.setattr("nanobot.cli.webui._prepare_webui_bundle_for_gateway", lambda *_args, **_kwargs: None)
        mp.setattr("nanobot.cli.webui._webui_endpoint_reachable", lambda *_args, **_kwargs: True)
        mp.setattr(
            "nanobot.cli.webui._open_webui_browser",
            lambda url, **kwargs: seen.update({"opened_url": url, "open_kwargs": kwargs}),
        )

        class _ManagedRuntime:
            def __init__(self, **kwargs) -> None:
                seen["runtime_kwargs"] = kwargs
                self.paths = kwargs["paths"]

            def status(self):
                return SimpleNamespace(running=True)

            def start_background(self, options):
                return SimpleNamespace(
                    ok=False,
                    message="gateway_already_running",
                    status=SimpleNamespace(log_path=self.paths.log_path),
                )

            start_on_demand = start_background

            def restart(self, options, *, timeout_s: int):
                seen["restart_options"] = options
                seen["restart_timeout"] = timeout_s
                return SimpleNamespace(
                    ok=True,
                    message="gateway_started_background",
                    status=SimpleNamespace(log_path=self.paths.log_path),
                )

        mp.setattr("nanobot.gateway.GatewayRuntime", _ManagedRuntime)
        mp.setattr(
            "nanobot.cli.webui._attach_to_background_gateway",
            lambda runtime, **_kwargs: seen.__setitem__("attached_runtime", runtime),
        )

        result = runner.invoke(app, ["webui", "--config", str(config_file), "--yes"])
        assert result.exit_code == 0
        assert "WebUI ready" in result.stdout
        assert isinstance(seen["attached_runtime"], _ManagedRuntime)
        opened_url = seen["opened_url"]
        assert isinstance(opened_url, str)
        parsed = urlparse(opened_url)
        assert f"{parsed.scheme}://{parsed.netloc}" == "http://127.0.0.1:8765"
        assert parsed.fragment.startswith("/?bootstrapSecret=")
        assert seen["open_kwargs"] == {"wait": False}
        assert seen["lease_release_wait_for_stop"] is False

    # Does not claim an unmanaged foreground gateway across dev x no_open combinations.
    for dev in (False, True):
        for no_open in (False, True):
            mock_webui_bundle.reset_mock()
            with monkeypatch.context() as mp:
                case_dir = tmp_path / f"unmanaged_{dev}_{no_open}"
                case_dir.mkdir()
                config_file = case_dir / "config.json"
                config_file.write_text("{}", encoding="utf-8")
                _patch_webui_provider_ready(mp)
                mp.setattr("nanobot.cli.webui.sync_workspace_templates", lambda _path, **_kwargs: None)
                mp.setattr(cli_webui, "_tcp_endpoint_reachable", lambda *_args: True)
                mp.setattr("nanobot.cli.webui._gateway_health_ready", lambda *_args, **_kwargs: True)
                mp.setattr("nanobot.cli.webui._webui_endpoint_reachable", lambda *_args: True)
                opened: list[str] = []
                mp.setattr("nanobot.cli.webui._open_webui_browser", lambda url, **_kwargs: opened.append(url))
                mp.setattr(
                    "nanobot.cli.webui._attach_to_background_gateway",
                    lambda _runtime: pytest.fail("unmanaged gateway must not be attached"),
                )
                seen = {}
                _record_gateway_lease_release(mp, seen)
                dev_server = MagicMock()

                @contextmanager
                def _fake_dev_server(**_kwargs):
                    seen["dev_running"] = True
                    try:
                        yield dev_server
                    finally:
                        seen["dev_running"] = False

                wait_for_gateway = MagicMock()
                mp.setattr(cli_webui, "run_webui_dev_server", _fake_dev_server)
                mp.setattr(cli_webui, "_wait_with_existing_foreground_gateway", wait_for_gateway)

                class _UnmanagedRuntime:
                    def __init__(self, **kwargs) -> None:
                        self.paths = kwargs["paths"]

                    def status(self):
                        return SimpleNamespace(running=False)

                mp.setattr("nanobot.gateway.GatewayRuntime", _UnmanagedRuntime)

                result = runner.invoke(app, [
                    "webui", "--config", str(config_file), "--yes",
                    *(["--dev"] if dev else []),
                    *(["--no-open"] if no_open else []),
                ])
                assert result.exit_code == 0, result.output
                assert "WebUI is already running" in result.stdout
                assert len(opened) == (0 if no_open else 1)
                assert seen["lease_release_wait_for_stop"] is False
                if dev:
                    wait_for_gateway.assert_called_once_with("127.0.0.1", 18790, dev_server)
                    assert seen["dev_running_at_release"] is False
                    mock_webui_bundle.assert_not_called()
                else:
                    wait_for_gateway.assert_not_called()
                    mock_webui_bundle.assert_called_once()
                    assert mock_webui_bundle.call_args.kwargs == {"mode": "auto"}


def test_webui_foreground_port_conflicts_and_foreign_instance_isolation(
    monkeypatch, tmp_path: Path,
) -> None:
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    # Refuses occupied WebUI port and conditionally flags occupied gateway health port.
    for gateway_port_taken in (False, True):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"occupied_{gateway_port_taken}"
            case_dir.mkdir()
            config_file = case_dir / "config.json"
            config_file.write_text("{}", encoding="utf-8")
            _patch_webui_provider_ready(mp)
            mp.setattr("nanobot.cli.webui.sync_workspace_templates", lambda _path, **_kwargs: None)
            mp.setattr("nanobot.cli.webui._gateway_health_ready", lambda *_args, **_kwargs: False)
            mp.setattr("nanobot.cli.webui_support._gateway_health_ready", lambda *_args, **_kwargs: False)
            mp.setattr("nanobot.cli.webui._webui_endpoint_reachable", lambda *_args, **_kwargs: True)
            mp.setattr(cli_webui, "_tcp_endpoint_reachable", lambda *_args: gateway_port_taken)

            result = runner.invoke(app, ["webui", "--config", str(config_file), "--yes"])
            output = " ".join(result.stdout.split())
            assert result.exit_code == 1
            assert "address is already in use" in output
            assert "WebUI port" in output
            assert "--port" in output
            if gateway_port_taken:
                assert "Gateway health port" in output
                assert "--gateway-port" in output
            else:
                assert "--gateway-port" not in output

    # Reports existing gateway port conflict without leaking tokenIssueSecret.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "existing_gw"
        case_dir.mkdir()
        config_file = case_dir / "config.json"
        config_file.write_text(
            '{"gateway":{"host":"::"},"channels":{"websocket":{"tokenIssueSecret":"do-not-leak"}}}',
            encoding="utf-8",
        )
        _patch_webui_provider_ready(mp)
        mp.setattr("nanobot.cli.webui.sync_workspace_templates", lambda _path, **_kwargs: None)
        mp.setattr("nanobot.cli.webui._gateway_health_ready", lambda *_args, **_kwargs: True)
        mp.setattr("nanobot.cli.webui_support._gateway_health_ready", lambda *_args, **_kwargs: True)
        mp.setattr("nanobot.cli.webui._webui_endpoint_reachable", lambda *_args, **_kwargs: False)

        connect = MagicMock(return_value=nullcontext())
        mp.setattr("socket.create_connection", connect)

        result = runner.invoke(app, ["webui", "--config", str(config_file), "--yes"])
        assert connect.call_args.args == (("::1", 18790),)
        assert result.exit_code == 1
        assert "address is already in use" in result.stdout
        assert "http://127.0.0.1:8765" in result.stdout
        assert "bootstrapSecret=" not in result.stdout
        assert "do-not-leak" not in result.stdout

    # Refuses foreign instance serving a different runtime instance_id on default ports.
    payload = json.dumps({
        "status": "ok",
        "ready": True,
        "runtime": {"instance_id": "f" * 64, "run_id": "1" * 32, "version": "0.4.2"},
    }).encode("utf-8")

    class _ForeignHealthHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = HTTPServer(("127.0.0.1", 0), _ForeignHealthHandler)
    health_port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with monkeypatch.context() as mp:
            case_dir = tmp_path / "foreign"
            case_dir.mkdir()
            config_file = case_dir / "config.json"
            config_file.write_text(
                json.dumps({
                    "gateway": {"port": health_port},
                    "channels": {"websocket": {"enabled": True, "tokenIssueSecret": "do-not-leak"}},
                }),
                encoding="utf-8",
            )
            _patch_webui_provider_ready(mp)
            mp.setattr("nanobot.cli.webui.sync_workspace_templates", lambda _path, **_kwargs: None)
            mp.setattr("nanobot.cli.webui._webui_endpoint_reachable", lambda *_args, **_kwargs: True)
            mp.setattr(
                "nanobot.cli.webui._open_webui_browser",
                lambda *_args, **_kwargs: pytest.fail("must not open a foreign instance's WebUI"),
            )
            result = runner.invoke(app, ["webui", "--config", str(config_file), "--yes"])
            assert result.exit_code == 1
            assert "address is already in use" in result.stdout
            assert "do-not-leak" not in result.stdout
    finally:
        server.shutdown()
        server.server_close()


def test_attach_to_background_gateway_behavior(capsys, tmp_path: Path) -> None:
    # Ctrl+C detaches cleanly without stopping the background gateway.
    stopped = False
    detach_log = tmp_path / "detach.log"
    detach_log.touch()

    class _DetachRuntime:
        def status(self):
            return SimpleNamespace(running=True, log_path=detach_log)

        def stop(self):
            nonlocal stopped
            stopped = True
            return SimpleNamespace(ok=True, message="gateway_stopped")

    cli_webui_support._attach_to_background_gateway(
        _DetachRuntime(),
        sleep=lambda _s: (_ for _ in ()).throw(KeyboardInterrupt),
    )
    assert stopped is False
    assert "WebUI launcher detached" in " ".join(capsys.readouterr().out.split())

    # Surfaces newly appended warnings, errors, and tracebacks while filtering INFO & history.
    warn_log = tmp_path / "warn.log"
    warn_log.write_text("historical log\n", encoding="utf-8")
    cursor = cli_webui_support._start_gateway_log_cursor(warn_log)
    with warn_log.open("a", encoding="utf-8") as handle:
        handle.write("2026-10-11T02:03:00.000+0800 | WARNING | - | - | startup warning\n")
    polls = 0

    class _WarnRuntime:
        def status(self):
            return SimpleNamespace(running=True, log_path=warn_log)

    def _append_then_interrupt(_seconds: float) -> None:
        nonlocal polls
        if polls == 0:
            with warn_log.open("a", encoding="utf-8") as handle:
                handle.write("2026-10-11T02:04:00.000+0800 | INFO    | - | - | idle poll\n")
                handle.write("2026-10-11T02:04:00.000+0800 | WARNING | - | - | connection lost\n")
                handle.write("2026-10-11T02:04:00.000+0800 | ERROR   | - | - | request failed\n")
                handle.write("Traceback: diagnostic detail\n")
            polls += 1
            return
        raise KeyboardInterrupt

    cli_webui_support._attach_to_background_gateway(_WarnRuntime(), log_cursor=cursor, sleep=_append_then_interrupt)
    output = capsys.readouterr().out
    assert "startup warning" in output
    assert "connection lost" in output
    assert "request failed" in output
    assert "Traceback: diagnostic detail" in output
    assert "idle poll" not in output
    assert "historical log" not in output

    # Propagates owned sidecar failure raised by poll_hook.
    sidecar_log = tmp_path / "sidecar.log"
    sidecar_log.touch()

    class _SidecarRuntime:
        def status(self):
            return SimpleNamespace(running=True, log_path=sidecar_log)

    def _sidecar_exited() -> None:
        raise WebUIDevError("WebUI development server exited unexpectedly (code 23)")

    with pytest.raises(WebUIDevError, match=r"exited unexpectedly \(code 23\)"):
        cli_webui_support._attach_to_background_gateway(_SidecarRuntime(), poll_hook=_sidecar_exited)


def test_read_new_gateway_logs_edge_cases(tmp_path: Path) -> None:
    # Recovers after log truncation and updates offset.
    trunc_log = tmp_path / "trunc.log"
    trunc_log.write_text("a much longer historical log line\n", encoding="utf-8")
    cursor = cli_webui_support._start_gateway_log_cursor(trunc_log)
    trunc_log.write_text("fresh log\n", encoding="utf-8")
    assert cli_webui_support._read_new_gateway_logs(trunc_log, cursor) == ["fresh log"]
    assert cursor.offset == trunc_log.stat().st_size

    # Detects fast rewrite that grows past the previous offset.
    rewrite_log = tmp_path / "rewrite.log"
    rewrite_log.write_text("historical log\n", encoding="utf-8")
    cursor = cli_webui_support._start_gateway_log_cursor(rewrite_log)
    rewrite_log.write_text("first fresh log\nsecond fresh log\n", encoding="utf-8")
    assert cli_webui_support._read_new_gateway_logs(rewrite_log, cursor) == ["first fresh log", "second fresh log"]

    # Buffers partial multi-byte UTF-8 sequence until line completes.
    utf8_log = tmp_path / "utf8.log"
    utf8_log.touch()
    cursor = cli_webui_support._start_gateway_log_cursor(utf8_log)
    encoded = "模型 ready\n".encode()
    utf8_log.write_bytes(encoded[:2])
    assert cli_webui_support._read_new_gateway_logs(utf8_log, cursor) == []
    with utf8_log.open("ab") as handle:
        handle.write(encoded[2:])
    assert cli_webui_support._read_new_gateway_logs(utf8_log, cursor) == ["模型 ready"]

    # Tolerates missing log file.
    missing_log = tmp_path / "missing.log"
    cursor = cli_webui_support._start_gateway_log_cursor(missing_log)
    assert cli_webui_support._read_new_gateway_logs(missing_log, cursor) == []
    assert cursor.offset == 0


# ---------------------------------------------------------------------------
# Gateway CLI command, cron dispatch, triggers, health, failure, and shutdown
# ---------------------------------------------------------------------------


def test_gateway_workspace_port_and_cron_migration_policy(monkeypatch, tmp_path: Path) -> None:
    from nanobot.cli.runtime_config import _migrate_cron_store

    # Uses config workspace by default, and respects --workspace override.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "ws_default"
        config_file = _write_instance_config(case_dir)
        config = Config()
        config.agents.defaults.workspace = str(case_dir / "config-workspace")
        seen: dict[str, Path] = {}
        _patch_cli_command_runtime(
            mp,
            config,
            set_config_path=lambda path: seen.__setitem__("config_path", path),
            sync_templates=lambda path: seen.__setitem__("workspace", path),
            make_provider=_stop_gateway_provider,
        )
        result = runner.invoke(app, ["gateway", "--config", str(config_file)])
        assert isinstance(result.exception, _StopGatewayError)
        assert seen["config_path"] == config_file.resolve()
        assert seen["workspace"] == Path(config.agents.defaults.workspace)

    with monkeypatch.context() as mp:
        case_dir = tmp_path / "ws_override"
        config_file = _write_instance_config(case_dir)
        config = Config()
        config.agents.defaults.workspace = str(case_dir / "config-workspace")
        override = case_dir / "override-workspace"
        seen = {}
        _patch_cli_command_runtime(
            mp,
            config,
            sync_templates=lambda path: seen.__setitem__("workspace", path),
            make_provider=_stop_gateway_provider,
        )
        result = runner.invoke(app, ["gateway", "--config", str(config_file), "--workspace", str(override)])
        assert isinstance(result.exception, _StopGatewayError)
        assert seen["workspace"] == override
        assert config.workspace_path == override

    # Uses configured port by default and lets --port override it.
    for cli_port, expected_port in ((None, 18791), ("18792", 18792)):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"port_{expected_port}"
            config_file = _write_instance_config(case_dir)
            config = Config()
            config.gateway.port = 18791
            _patch_cli_command_runtime(mp, config, make_provider=_stop_gateway_provider)
            args = ["gateway", "--config", str(config_file)]
            if cli_port is not None:
                args.extend(["--port", cli_port])
            result = runner.invoke(app, args)
            assert isinstance(result.exception, _StopGatewayError)
            assert f"port {expected_port}" in result.stdout

    # Gateway skips legacy cron migration for CLI workspace overrides and custom config workspaces.
    for mode in ("cli-override", "config-workspace"):
        with monkeypatch.context() as mp:
            case_dir = tmp_path / f"gw_cron_{mode}"
            config_file = _write_instance_config(case_dir)
            legacy_dir = case_dir / "global" / "cron"
            legacy_dir.mkdir(parents=True)
            legacy_file = legacy_dir / "jobs.json"
            legacy_file.write_text('{"jobs": []}', encoding="utf-8")
            target_ws = case_dir / ("override-workspace" if mode == "cli-override" else "custom-workspace")
            config = Config()
            if mode == "config-workspace":
                config.agents.defaults.workspace = str(target_ws)
            seen = {}

            class _StopCron:
                def __init__(self, store_path: Path, *, admission=None) -> None:
                    seen["cron_store"] = store_path
                    raise _StopGatewayError("stop")

            _patch_cli_command_runtime(
                mp,
                config,
                message_bus=MessageBus,
                session_manager=lambda _workspace: _EmptyGatewaySessionManager(),
                cron_service=_StopCron,
                get_cron_dir=lambda: legacy_dir,
            )
            args = ["gateway", "--config", str(config_file)]
            if mode == "cli-override":
                args.extend(["--workspace", str(target_ws)])
            result = runner.invoke(app, args)
            assert isinstance(result.exception, _StopGatewayError), mode
            assert seen["cron_store"] == target_ws / "cron" / "jobs.json", mode
            assert legacy_file.exists(), mode
            assert not (target_ws / "cron" / "jobs.json").exists(), mode

    # _migrate_cron_store moves legacy file when absent and preserves existing workspace file.
    move_dir = tmp_path / "migrate_move"
    legacy_dir = move_dir / "global" / "cron"
    legacy_dir.mkdir(parents=True)
    legacy_file = legacy_dir / "jobs.json"
    legacy_file.write_text('{"jobs": []}', encoding="utf-8")
    cfg = Config()
    cfg.agents.defaults.workspace = str(move_dir / "workspace")
    workspace_cron = cfg.workspace_path / "cron" / "jobs.json"
    with patch("nanobot.config.paths.get_cron_dir", return_value=legacy_dir):
        _migrate_cron_store(cfg)
    assert workspace_cron.exists()
    assert workspace_cron.read_text(encoding="utf-8") == '{"jobs": []}'
    assert not legacy_file.exists()

    skip_dir = tmp_path / "migrate_skip"
    legacy_dir = skip_dir / "global" / "cron"
    legacy_dir.mkdir(parents=True)
    (legacy_dir / "jobs.json").write_text('{"old": true}', encoding="utf-8")
    cfg = Config()
    cfg.agents.defaults.workspace = str(skip_dir / "workspace")
    workspace_cron = cfg.workspace_path / "cron" / "jobs.json"
    workspace_cron.parent.mkdir(parents=True)
    workspace_cron.write_text('{"new": true}', encoding="utf-8")
    with patch("nanobot.config.paths.get_cron_dir", return_value=legacy_dir):
        _migrate_cron_store(cfg)
    assert workspace_cron.read_text(encoding="utf-8") == '{"new": true}'


def test_gateway_cron_job_dispatch_unbound_and_bound_sessions(monkeypatch, tmp_path: Path) -> None:
    # Unbound agent cron jobs are skipped without invoking agent or evaluator.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "unbound"
        config_file = _write_instance_config(case_dir)
        config = Config()
        config.agents.defaults.workspace = str(case_dir / "config-workspace")
        provider = _fake_provider()
        bus = MagicMock()
        bus.publish_outbound = AsyncMock()
        seen: dict[str, object] = {}

        class _FakeSession:
            def __init__(self) -> None:
                self.messages: list[dict[str, object]] = []

            def add_message(self, role: str, content: str, **kwargs) -> None:
                self.messages.append({"role": role, "content": content, **kwargs})

        class _FakeSessionManager(_EmptyGatewaySessionManager):
            def __init__(self, _workspace: Path) -> None:
                self.session = _FakeSession()
                seen["session_manager"] = self

            def get_or_create(self, key: str) -> _FakeSession:
                seen["session_key"] = key
                return self.session

            def save(self, session: _FakeSession) -> None:
                seen["saved_session"] = session

        class _FakeCron:
            def __init__(self, _store_path: Path, *, admission=None) -> None:
                self.on_job = None
                seen["cron"] = self

        class _FakeAgentLoop(_GatewayAgentContractStub):
            @classmethod
            def from_config(cls, config, bus=None, **extra):
                return cls(**extra)

            def __init__(self, *args, **kwargs) -> None:
                self.model = "test-model"
                self.provider = kwargs.get("provider", object())
                self.tools = {}
                seen["agent"] = self

            async def process_direct(self, *_args, **_kwargs):
                raise AssertionError("unbound cron job must not use process_direct")

            async def submit_automation_turn(self, _msg: InboundMessage):
                raise AssertionError("unbound cron job must not run as a bound cron turn")

            async def aclose(self) -> None:
                return None

            async def run(self) -> None:
                return None

            def stop(self) -> None:
                return None

        class _StopAfterCronSetup:
            def __init__(self, *_args, **_kwargs) -> None:
                raise _StopGatewayError("stop")

        async def _unexpected_evaluator(*_args, **_kwargs) -> bool:
            raise AssertionError("unbound cron job must not be evaluated for delivery")

        _patch_cli_command_runtime(
            mp,
            config,
            make_provider=lambda _config: provider,
            message_bus=lambda: bus,
            session_manager=_FakeSessionManager,
            cron_service=_FakeCron,
        )
        _patch_fake_agent_loop(mp, "nanobot.cli.gateway_runtime.AgentLoop", _FakeAgentLoop)
        mp.setattr("nanobot.channels.manager.ChannelManager", _StopAfterCronSetup)
        mp.setattr("nanobot.cli.gateway_runtime.evaluate_response", _unexpected_evaluator)

        result = runner.invoke(app, ["gateway", "--config", str(config_file)])
        assert isinstance(result.exception, _StopGatewayError)
        cron = seen["cron"]
        assert isinstance(cron, _FakeCron) and cron.on_job is not None
        seen["agent"].provider = object()
        seen["agent"].model = "runtime-model"

        unbound_job = CronJob(
            id="cron-1",
            name="stretch",
            payload=CronPayload(message="Remind me to stretch.", deliver=True, channel="telegram", to="user-1"),
        )
        with pytest.raises(CronJobSkippedError, match="unbound agent cron job"):
            asyncio.run(cron.on_job(unbound_job))
        bus.publish_outbound.assert_not_awaited()

    # Bound cron jobs dispatch as session turns across websocket, discord, telegram, and feishu origins.
    with monkeypatch.context() as mp:
        case_dir = tmp_path / "bound"
        config_file = _write_instance_config(case_dir)
        config = Config()
        config.agents.defaults.workspace = str(case_dir / "config-workspace")
        provider = _fake_provider()
        bus = MagicMock()
        bus.publish_outbound = AsyncMock()
        seen = {"run_records": []}

        class _BoundSessionManager(_EmptyGatewaySessionManager):
            def __init__(self, _workspace: Path) -> None:
                pass

        class _BoundCron:
            def __init__(self, _store_path: Path, *, admission=None) -> None:
                self.on_job = None
                seen["cron"] = self

            def write_run_record(self, run_id: str, record: dict[str, object]) -> None:
                seen["run_records"].append((run_id, record))

        class _BoundAgentLoop(_GatewayAgentContractStub):
            @classmethod
            def from_config(cls, config, bus=None, **extra):
                return cls(**extra)

            def __init__(self, *args, **kwargs) -> None:
                self.model = "test-model"
                self.provider = kwargs.get("provider", object())
                self.tools = {}
                seen["agent"] = self

            async def submit_automation_turn(self, msg: InboundMessage):
                seen["cron_msg"] = msg
                return OutboundMessage(channel=msg.channel, chat_id=msg.chat_id, content="Checked the repo.")

            async def aclose(self) -> None:
                return None

            async def run(self) -> None:
                return None

            def stop(self) -> None:
                return None

        class _StopAfterCronSetup:
            def __init__(self, *_args, **_kwargs) -> None:
                raise _StopGatewayError("stop")

        async def _unexpected_evaluator(*_args, **_kwargs) -> bool:
            raise AssertionError("bound cron must not use legacy response evaluator")

        _patch_cli_command_runtime(
            mp,
            config,
            make_provider=lambda _config: provider,
            message_bus=lambda: bus,
            session_manager=_BoundSessionManager,
            cron_service=_BoundCron,
        )
        _patch_fake_agent_loop(mp, "nanobot.cli.gateway_runtime.AgentLoop", _BoundAgentLoop)
        mp.setattr("nanobot.channels.manager.ChannelManager", _StopAfterCronSetup)
        mp.setattr("nanobot.cli.gateway_runtime.evaluate_response", _unexpected_evaluator)

        result = runner.invoke(app, ["gateway", "--config", str(config_file)])
        assert isinstance(result.exception, _StopGatewayError)
        cron = seen["cron"]

        ws_job = CronJob(
            id="repo-check",
            name="Repo check",
            payload=CronPayload(
                message="Check repository health.",
                session_key="websocket:chat-1",
                origin_channel="websocket",
                origin_chat_id="chat-1",
            ),
        )
        response = asyncio.run(cron.on_job(ws_job))
        assert isinstance(response, CronRunResult)
        assert response.response == "Checked the repo."
        assert response.run_id == seen["run_records"][-1][0]
        msg = seen["cron_msg"]
        assert isinstance(msg, InboundMessage)
        assert (msg.channel, msg.chat_id, msg.sender_id, msg.session_key_override) == (
            "websocket", "chat-1", "cron", "websocket:chat-1",
        )
        assert "Cron job: Check repository health." in msg.content
        assert msg.metadata["webui"] is True
        assert msg.metadata[WEBUI_MESSAGE_SOURCE_METADATA_KEY] == {"kind": "cron", "label": "Repo check"}
        trigger = msg.metadata[CRON_TRIGGER_META]
        assert trigger["job_id"] == "repo-check"
        assert trigger["job_name"] == "Repo check"
        assert trigger["persist_content"] == "Scheduled cron job triggered: Repo check\n\nCheck repository health."
        assert msg.metadata[CRON_DEFER_UNTIL_IDLE_META] is True
        assert [record["status"] for _rid, record in seen["run_records"]] == ["queued", "ok"]
        assert seen["run_records"][0][0] == seen["run_records"][1][0]

        for name in ("heartbeat", "dream"):
            ws_job.name = name
            response = asyncio.run(cron.on_job(ws_job))
            assert isinstance(response, CronRunResult)
            assert response.response == "Checked the repo."
            assert seen["cron_msg"].metadata[CRON_TRIGGER_META]["job_name"] == name

        origin_cases = [
            (
                CronJob(
                    id="thread-check",
                    name="Thread check",
                    payload=CronPayload(
                        message="Check the Discord thread.",
                        session_key="discord:456:thread:777",
                        origin_channel="discord",
                        origin_chat_id="777",
                        origin_metadata={
                            "context_chat_id": "456",
                            "parent_channel_id": "456",
                            "thread_id": "777",
                        },
                    ),
                ),
                {"context_chat_id": "456", "parent_channel_id": "456", "thread_id": "777"},
            ),
            (
                CronJob(
                    id="telegram-topic",
                    name="Telegram topic",
                    payload=CronPayload(
                        message="Check the Telegram topic.",
                        session_key="telegram:-100123:topic:42",
                        origin_channel="telegram",
                        origin_chat_id="-100123",
                        origin_metadata={"message_thread_id": 42},
                    ),
                ),
                {"message_thread_id": 42},
            ),
            (
                CronJob(
                    id="feishu-topic",
                    name="Feishu topic",
                    payload=CronPayload(
                        message="Check the Feishu topic.",
                        session_key="feishu:oc_abc:om_root123",
                        origin_channel="feishu",
                        origin_chat_id="oc_abc",
                        origin_metadata={
                            "chat_type": "group",
                            "message_id": "om_root123",
                            "thread_id": "om_root123",
                        },
                    ),
                ),
                {"message_id": "om_root123", "thread_id": "om_root123"},
            ),
        ]
        for job, expected_meta in origin_cases:
            response = asyncio.run(cron.on_job(job))
            assert isinstance(response, CronRunResult)
            assert response.response == "Checked the repo."
            assert response.run_id == seen["run_records"][-1][0]
            msg = seen["cron_msg"]
            assert isinstance(msg, InboundMessage)
            assert msg.channel == job.payload.origin_channel
            assert msg.chat_id == job.payload.origin_chat_id
            assert msg.session_key_override == job.payload.session_key
            for key, value in expected_meta.items():
                assert msg.metadata[key] == value, (job.id, key)


def test_gateway_local_trigger_queue_submits_agent_turns(monkeypatch, tmp_path: Path) -> None:
    for i, setup_error in enumerate((None, "No API key configured")):
        case_dir = tmp_path / f"case_{i}"
        case_dir.mkdir()
        config = Config()
        config.agents.defaults.workspace = str(case_dir / "config-workspace")
        config.agents.defaults.dream.enabled = False
        config.gateway.heartbeat.enabled = False
        bus = MessageBus()
        seen: dict[str, object] = {}

        class _FakeMemory:
            def get_latest_cursor(self) -> int:
                return 0

            def get_last_dream_cursor(self) -> int:
                return 0

            def set_last_dream_cursor(self, _cursor: int) -> None:
                return None

        class _FakeContext:
            memory = _FakeMemory()

        class _FakeSessionManager(_EmptyGatewaySessionManager):
            def flush_all(self) -> int:
                return 0

            def list_sessions(self) -> list[dict[str, object]]:
                return []

        class _FakeCronService:
            def __init__(self) -> None:
                self.on_job = None

            async def start(self) -> None:
                return None

            def stop(self) -> None:
                return None

            def status(self) -> dict[str, int]:
                seen.setdefault("cron_reconciliation", []).append("status")
                return {"jobs": 0}

            def register_system_job(self, _job) -> None:
                return None

            def remove_system_job(self, job_id: str) -> bool:
                seen.setdefault("cron_reconciliation", []).append(f"remove:{job_id}")
                return False

        class _FakeAgentLoop(_GatewayAgentContractStub):
            @classmethod
            def from_config(cls, config, bus=None, **extra):
                seen["agent_from_config_kwargs"] = extra
                return cls(**extra)

            def __init__(self, *args, **kwargs) -> None:
                self.model = "test-model"
                self.provider = _fake_provider()
                self.tools = {}
                self.context = _FakeContext()
                self.sessions = kwargs["session_manager"]
                self.submit_automation_turn = AsyncMock()
                self.runtime_resolver = MagicMock()
                seen["agent"] = self

            async def run(self) -> None:
                self.runtime_resolver.invalidate.assert_called_once_with()
                await asyncio.Event().wait()

            async def aclose(self) -> None:
                return None

            def stop(self) -> None:
                return None

        class _FakeChannelManager:
            enabled_channels: list[str] = []

            def __init__(self, *_args, **_kwargs) -> None:
                seen["webui_subagent_manager"] = _kwargs["webui_subagent_manager"]
                seen["webui_discard_session"] = _kwargs["webui_discard_session"]
                seen["enqueue_if_idle"] = _kwargs["enqueue_if_idle"]

            def get_channel(self, name: str) -> object | None:
                return object() if name == "websocket" else None

            async def start_all(self) -> None:
                await asyncio.Event().wait()

            async def stop_all(self) -> None:
                return None

        async def _fake_run_local_trigger_queue(**kwargs):
            seen["local_trigger_queue_kwargs"] = kwargs
            raise _StopGatewayError("stop")

        with monkeypatch.context() as mp:
            _patch_cli_command_runtime(
                mp,
                config,
                message_bus=lambda: bus,
                session_manager=lambda _workspace: _FakeSessionManager(),
                cron_service=lambda _store_path, **_kwargs: _FakeCronService(),
            )
            _patch_fake_agent_loop(mp, "nanobot.cli.gateway_runtime.AgentLoop", _FakeAgentLoop)
            mp.setattr("nanobot.channels.manager.ChannelManager", _FakeChannelManager)
            mp.setattr("nanobot.triggers.local_runner.run_local_trigger_queue", _fake_run_local_trigger_queue)

            with pytest.raises(typer.Exit) as exc_info:
                cli_commands._run_gateway(
                    config,
                    health_server_enabled=False,
                    unconfigured_provider_error=setup_error,
                )

            assert exc_info.value.exit_code == 1, setup_error
            agent = seen["agent"]
            agent_kwargs = seen["agent_from_config_kwargs"]
            kwargs = seen["local_trigger_queue_kwargs"]
            assert seen["webui_subagent_manager"] is agent.subagents
            assert seen["webui_discard_session"] == agent.discard_session
            assert seen["enqueue_if_idle"] == agent.enqueue_if_idle
            assert isinstance(agent_kwargs["provider"].provider, UnconfiguredProvider) is bool(setup_error)
            refreshed_snapshot = agent_kwargs["provider_snapshot_loader"]()
            assert not isinstance(refreshed_snapshot.provider, UnconfiguredProvider)
            assert "local_trigger_store" in agent_kwargs
            assert kwargs["store"] is agent_kwargs["local_trigger_store"]
            assert "bus" not in kwargs
            assert kwargs["submit_turn"] is agent.submit_automation_turn
            assert kwargs["is_channel_enabled"]("websocket") is True
            assert kwargs["is_channel_enabled"]("telegram") is False
            turn_delivery_factory = agent_kwargs["turn_delivery_factory"]
            assert isinstance(turn_delivery_factory, TurnDeliveryFactory)
            assert turn_delivery_factory.bus is bus
            assert seen["cron_reconciliation"] == ["remove:dream", "remove:heartbeat", "status"]
            websocket_delivery = turn_delivery_factory.create(
                InboundMessage(
                    channel="websocket", sender_id="user", chat_id="chat", content="Hello",
                    metadata={"webui": True, "webui_turn_id": "turn-1"},
                ),
                "websocket:chat",
            )
            assert websocket_delivery.route.turn_id == "turn-1"
            assert websocket_delivery.route.metadata["_websocket_turn_owner"]
            slack_delivery = turn_delivery_factory.create(
                InboundMessage(channel="system", sender_id="subagent", chat_id="slack:C1", content="Done"),
                "slack:C1:1234.5678",
            )
            assert slack_delivery.route.metadata["slack"] == {"thread_ts": "1234.5678"}
            session_metadata: dict[str, object] = {}
            slack_delivery.remember_session_route(session_metadata)
            assert session_metadata["_compaction_route"] == {
                "channel": "slack", "chat_id": "C1", "metadata": {"slack": {"thread_ts": "1234.5678"}},
            }


def test_gateway_health_endpoint_binds_and_serves_expected_responses(
    monkeypatch, tmp_path: Path,
) -> None:
    cases = [
        ("127.0.0.1", "http://127.0.0.1:18791/health", False),
        ("0.0.0.0", "http://127.0.0.1:18791/health", True),
    ]
    for i, (host, display_url, warns_about_public_bind) in enumerate(cases):
        case_dir = tmp_path / f"host_{i}"
        config_file = _write_instance_config(case_dir)
        config = Config()
        config.gateway.host = host
        config.gateway.port = 18791
        captured: dict[str, object] = {}

        class _FakeSessionManager(_EmptyGatewaySessionManager):
            def flush_all(self) -> int:
                return 0

        class _FakeAgentLoop(_GatewayAgentContractStub):
            @classmethod
            def from_config(cls, config, bus=None, **extra):
                return cls(**extra)

            def __init__(self, **_kwargs) -> None:
                self.model = "test-model"
                self.provider = object()
                self.sessions = _FakeSessionManager()
                self.runtime_resolver = MagicMock()

            def llm_runtime(self) -> None:
                return None

            async def run(self) -> None:
                await asyncio.Event().wait()

            async def aclose(self) -> None:
                return None

            def stop(self) -> None:
                return None

        class _FakeChannelManager:
            def __init__(self, _config, _bus, **_kwargs) -> None:
                self.enabled_channels = ["telegram", "discord"]

            async def start_all(self) -> None:
                await asyncio.Event().wait()

            async def stop_all(self) -> None:
                return None

        class _FakeCronService:
            def __init__(self, _store_path: Path, *, admission=None) -> None:
                self.on_job = None

            async def start(self) -> None:
                return None

            def stop(self) -> None:
                return None

            def status(self) -> dict[str, int]:
                return {"jobs": 0}

            def register_system_job(self, _job) -> None:
                return None

        class _FakeServer:
            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc, tb) -> bool:
                return False

            async def serve_forever(self) -> None:
                raise _StopGatewayError("stop")

        async def _fake_start_server(handler, bind_host: str, port: int):
            captured["handler"] = handler
            captured["host"] = bind_host
            captured["port"] = port
            return _FakeServer()

        class _FakeReader:
            def __init__(self, payload: bytes) -> None:
                self.payload = payload

            async def read(self, _size: int) -> bytes:
                return self.payload

        class _FakeWriter:
            def __init__(self) -> None:
                self.output = b""
                self.closed = False

            def write(self, data: bytes) -> None:
                self.output += data

            async def drain(self) -> None:
                return None

            def close(self) -> None:
                self.closed = True

        with monkeypatch.context() as mp:
            _patch_cli_command_runtime(
                mp,
                config,
                message_bus=MessageBus,
                session_manager=lambda _workspace: _EmptyGatewaySessionManager(),
            )
            _patch_fake_agent_loop(mp, "nanobot.cli.gateway_runtime.AgentLoop", _FakeAgentLoop)
            mp.setattr("nanobot.channels.manager.ChannelManager", _FakeChannelManager)
            mp.setattr("nanobot.cron.service.CronService", _FakeCronService)
            mp.setattr("asyncio.start_server", _fake_start_server)

            result = runner.invoke(app, ["gateway", "--config", str(config_file)])

            assert result.exit_code == 1, host
            assert captured["host"] == host
            assert captured["port"] == 18791
            assert f"Health endpoint: {display_url}" in result.stdout
            assert ("unauthenticated health endpoint" in result.stdout) is warns_about_public_bind
            assert ("may be reachable from other devices" in result.stdout) is warns_about_public_bind
            assert ("listening on 0.0.0.0" in result.stdout) is warns_about_public_bind

            health_handler = captured["handler"]
            assert callable(health_handler)

            def _call_handler(path: str) -> tuple[str, _FakeWriter]:
                request = f"GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n".encode()
                writer = _FakeWriter()
                asyncio.run(health_handler(_FakeReader(request), writer))
                return writer.output.decode(), writer

            root_response, root_writer = _call_handler("/")
            assert root_writer.closed is True
            assert "HTTP/1.0 404 Not Found" in root_response
            assert "Connection: close" in root_response
            assert root_response.endswith("\r\n\r\nNot Found")

            health_response, health_writer = _call_handler("/health")
            assert health_writer.closed is True
            assert "HTTP/1.0 200 OK" in health_response
            health_body = json.loads(health_response.split("\r\n\r\n", 1)[1])
            assert health_body.pop("maintenance") is False
            identity = health_body.pop("runtime")
            assert identity["version"] == cli_commands.__version__
            assert identity["instance_id"] and identity["run_id"]
            assert health_body == {
                "status": "ok",
                "process": "alive",
                "ready": True,
                "websocket": "disabled",
            }

            missing_response, missing_writer = _call_handler("/missing")
            assert missing_writer.closed is True
            assert "HTTP/1.0 404 Not Found" in missing_response
            assert missing_response.endswith("\r\n\r\nNot Found")

            if host == "127.0.0.1":
                async def _exercise_connection_limit() -> None:
                    release = asyncio.Event()
                    all_started = asyncio.Event()
                    started = 0

                    class _BlockingReader:
                        async def read(self, _size: int) -> bytes:
                            nonlocal started
                            started += 1
                            if started == cli_gateway_runtime._GATEWAY_HEALTH_MAX_CONNECTIONS:
                                all_started.set()
                            await release.wait()
                            return b"GET /health HTTP/1.1\r\n\r\n"

                    active_writers = [
                        _FakeWriter()
                        for _ in range(cli_gateway_runtime._GATEWAY_HEALTH_MAX_CONNECTIONS)
                    ]
                    active_tasks = [
                        asyncio.create_task(health_handler(_BlockingReader(), writer))
                        for writer in active_writers
                    ]
                    await asyncio.wait_for(all_started.wait(), timeout=1)

                    overflow_writer = _FakeWriter()
                    await health_handler(_FakeReader(b"GET /health HTTP/1.1\r\n\r\n"), overflow_writer)
                    assert overflow_writer.closed is True
                    assert overflow_writer.output == b""

                    release.set()
                    await asyncio.gather(*active_tasks)

                asyncio.run(_exercise_connection_limit())

                class _NeverRespondingReader:
                    async def read(self, _size: int) -> bytes:
                        await asyncio.Event().wait()

                mp.setattr(cli_gateway_runtime, "_GATEWAY_HEALTH_READ_TIMEOUT_SECONDS", 0.01)
                timed_out_writer = _FakeWriter()
                asyncio.run(health_handler(_NeverRespondingReader(), timed_out_writer))
                assert timed_out_writer.closed is True
                assert timed_out_writer.output == b""


def test_gateway_failure_exits_nonzero_after_cleanup(monkeypatch, tmp_path: Path) -> None:
    for failure_phase in ("startup", "runtime"):
        case_dir = tmp_path / failure_phase
        config_file = _write_instance_config(case_dir)
        config = Config()
        config.gateway.port = 18791
        seen: dict[str, object] = {}

        class _FakeSessionManager(_EmptyGatewaySessionManager):
            def flush_all(self) -> int:
                return 0

        class _FakeAgentLoop(_GatewayAgentContractStub):
            @classmethod
            def from_config(cls, config, bus=None, **extra):
                return cls(**extra)

            def __init__(self, **_kwargs) -> None:
                seen["hooks"] = _kwargs.get("hooks")
                self.model = "test-model"
                self.provider = object()
                self.sessions = _FakeSessionManager()
                self.runtime_resolver = MagicMock()

            def llm_runtime(self) -> None:
                return None

            async def run(self) -> None:
                seen["agent_task"] = asyncio.current_task()
                try:
                    await asyncio.Event().wait()
                finally:
                    seen["agent_task_cleaned_up"] = True

            async def aclose(self) -> None:
                seen["agent_closed"] = True

            def preserve_inflight_turns_on_shutdown(self) -> None:
                seen["inflight_turns_preserved"] = True

            def stop(self) -> None:
                seen["agent_stopped"] = True

        class _FakeMCPProvider:
            def __init__(self) -> None:
                self.connect_task: asyncio.Task | None = None
                self.close_tasks: list[asyncio.Task | None] = []

            @classmethod
            def from_config(cls, _config, _registry):
                provider = cls()
                seen["mcp_provider"] = provider
                return provider

            async def connect(self) -> None:
                self.connect_task = asyncio.current_task()

            async def aclose(self) -> None:
                self.close_tasks.append(asyncio.current_task())

            def runtime_snapshot(self):
                return MCPRuntimeSnapshot({})

            def apply_proxy(self, name: str, target: str) -> None:
                pass

            async def reload(self) -> dict[str, object]:
                return {"ok": True}

        class _FakeChannelManager:
            def __init__(self, _config, _bus, **_kwargs) -> None:
                self.enabled_channels = ["telegram"]

            async def start_all(self) -> None:
                await asyncio.Event().wait()

            async def stop_all(self) -> None:
                seen["channels_stopped"] = True

        class _FakeCronService:
            def __init__(self, _store_path: Path, *, admission=None) -> None:
                self.on_job = None

            async def start(self) -> None:
                if failure_phase == "startup":
                    raise _StopGatewayError("gateway startup failed")

            def stop(self) -> None:
                seen["cron_stopped"] = True

            def status(self) -> dict[str, int]:
                return {"jobs": 0}

            def register_system_job(self, _job) -> None:
                return None

        class _FakeServer:
            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc, tb) -> bool:
                return False

            async def serve_forever(self) -> None:
                raise _StopGatewayError("gateway runtime failed")

        async def _fake_start_server(_handler, _host: str, _port: int):
            return _FakeServer()

        with monkeypatch.context() as mp:
            _patch_cli_command_runtime(
                mp,
                config,
                message_bus=MessageBus,
                session_manager=lambda _workspace: _EmptyGatewaySessionManager(),
            )
            _patch_fake_agent_loop(mp, "nanobot.cli.gateway_runtime.AgentLoop", _FakeAgentLoop)
            mp.setattr("nanobot.cli.gateway_runtime.MCPProvider", _FakeMCPProvider)
            mp.setattr("nanobot.channels.manager.ChannelManager", _FakeChannelManager)
            mp.setattr("nanobot.cron.service.CronService", _FakeCronService)
            mp.setattr("asyncio.start_server", _fake_start_server)

            result = runner.invoke(app, ["gateway", "--config", str(config_file)])

        assert result.exit_code == 1, failure_phase
        assert "Gateway crashed unexpectedly" in result.stdout
        assert f"_StopGatewayError: gateway {failure_phase} failed" in result.stdout
        assert seen["agent_stopped"] is True
        assert seen["inflight_turns_preserved"] is True
        assert seen["agent_closed"] is True
        assert seen["channels_stopped"] is True
        assert seen["cron_stopped"] is True
        mcp_provider = seen["mcp_provider"]
        assert isinstance(mcp_provider, _FakeMCPProvider)
        if failure_phase == "runtime":
            assert seen["agent_task_cleaned_up"] is True
            assert mcp_provider.connect_task is seen["agent_task"]
            assert mcp_provider.close_tasks[0] is mcp_provider.connect_task
            assert len(mcp_provider.close_tasks) == 2
        else:
            assert len(mcp_provider.close_tasks) == 1
        hooks = seen["hooks"]
        assert isinstance(hooks, list) and len(hooks) == 1
        assert isinstance(hooks[0], cli_gateway_runtime._MCPReadinessHook)


@pytest.mark.parametrize("shutdown_signal", [
    None,
    pytest.param(signal.SIGINT, id="SIGINT"),
    pytest.param(
        getattr(signal, "SIGBREAK", None),
        marks=pytest.mark.skipif(not hasattr(signal, "SIGBREAK"), reason="Windows SIGBREAK only"),
        id="SIGBREAK",
    ),
])
def test_gateway_shutdown_event_exits_forever_runtime_tasks(
    monkeypatch,
    tmp_path: Path,
    shutdown_signal: int | None,
) -> None:
    config_file = _write_instance_config(tmp_path)
    config = Config()
    config.gateway.port = 18791
    seen: dict[str, object] = {}
    shutdown_order: list[str] = []
    channel_started = asyncio.Event()
    channel_draining = asyncio.Event()
    channel_finished = asyncio.Event()
    channels_stopping = asyncio.Event()

    class _FakeAgentLoop(_GatewayAgentContractStub):
        @classmethod
        def from_config(cls, config, bus=None, **extra):
            return cls(**extra)

        def __init__(self, **_kwargs) -> None:
            self.model = "test-model"
            self.provider = object()
            self.sessions = _EmptyGatewaySessionManager()
            self.runtime_resolver = MagicMock()

        def llm_runtime(self) -> None:
            return None

        async def run(self) -> None:
            try:
                await asyncio.Event().wait()
            finally:
                seen["agent_task_cleaned_up"] = True

        async def aclose(self) -> None:
            seen["agent_closed"] = True

        def stop(self) -> None:
            seen["agent_stopped"] = True

    class _FakeChannelManager:
        def __init__(self, _config, _bus, *, webui_request_gateway_stop, **_kwargs) -> None:
            self.enabled_channels = ["websocket"]
            self.request_stop = webui_request_gateway_stop

        async def start_all(self) -> None:
            channel_started.set()
            if shutdown_signal is None:
                self.request_stop()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                if shutdown_signal is None:
                    raise
                channel_draining.set()
                await asyncio.Event().wait()
            finally:
                seen["channel_task_cleaned_up"] = True
                channel_finished.set()
                shutdown_order.append("channel_task_cleaned_up")

        async def stop_all(self) -> None:
            seen["channels_stopped"] = True
            shutdown_order.append("channels_stopped")
            channels_stopping.set()
            if shutdown_signal is not None:
                await asyncio.wait_for(channel_finished.wait(), timeout=1)

    class _FakeCronService:
        def __init__(self, _store_path: Path, *, admission=None) -> None:
            self.on_job = None

        async def start(self) -> None:
            return None

        def stop(self) -> None:
            seen["cron_stopped"] = True

        def status(self) -> dict[str, int]:
            return {"jobs": 0}

        def register_system_job(self, _job) -> None:
            return None

    class _FakeServer:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb) -> bool:
            return False

        async def serve_forever(self) -> None:
            await asyncio.Event().wait()

    async def _fake_start_server(_handler, _host: str, _port: int):
        return _FakeServer()

    install_shutdown_handlers = cli_gateway_runtime._install_gateway_shutdown_handlers

    def _install_shutdown_handlers(loop, event, tasks, print_status):
        restore = install_shutdown_handlers(loop, event, tasks, print_status)

        async def _trigger_shutdown() -> None:
            await channel_started.wait()
            if shutdown_signal is None:
                return
            signal.raise_signal(shutdown_signal)
            await channel_draining.wait()
            await channels_stopping.wait()
            assert event.is_set()
            assert seen["agent_stopped"] is True
            assert not channel_finished.is_set()
            seen["graceful_shutdown_requested"] = True
            signal.raise_signal(shutdown_signal)

        asyncio.create_task(_trigger_shutdown())

        def _restore() -> None:
            restore()
            seen["shutdown_handlers_restored"] = True

        return _restore

    _patch_cli_command_runtime(
        monkeypatch,
        config,
        message_bus=MessageBus,
        session_manager=lambda _workspace: _EmptyGatewaySessionManager(),
    )
    _patch_fake_agent_loop(monkeypatch, "nanobot.cli.gateway_runtime.AgentLoop", _FakeAgentLoop)
    monkeypatch.setattr("nanobot.channels.manager.ChannelManager", _FakeChannelManager)
    monkeypatch.setattr("nanobot.cron.service.CronService", _FakeCronService)
    monkeypatch.setattr("asyncio.start_server", _fake_start_server)
    monkeypatch.setattr(
        "nanobot.cli.gateway_runtime._install_gateway_shutdown_handlers",
        _install_shutdown_handlers,
    )

    result = runner.invoke(app, ["gateway", "--config", str(config_file)])

    assert result.exit_code == 0
    assert seen["agent_stopped"] is True
    assert seen["agent_closed"] is True
    assert seen["agent_task_cleaned_up"] is True
    assert seen["channel_task_cleaned_up"] is True
    assert seen["channels_stopped"] is True
    assert seen["cron_stopped"] is True
    assert seen["shutdown_handlers_restored"] is True
    if shutdown_signal is not None:
        assert seen["graceful_shutdown_requested"] is True
    # Channel cleanup must run before cancellation drains the manager task.
    # DingTalk's stream SDK can otherwise swallow cancellation and reconnect.
    assert shutdown_order == ["channels_stopped", "channel_task_cleaned_up"]


def test_trigger_cli_queues_message_in_workspace(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from nanobot.config import home, loader
    from nanobot.config.selectors import remember_home_selectors
    from nanobot.triggers.local_store import LocalTriggerStore

    for selection in ("legacy", "home-pinned", "home-relative", "home-config-edited"):
        case_dir = tmp_path / selection
        case_dir.mkdir()
        instance_home = case_dir / "team home" if selection != "legacy" else None
        config_file = _write_instance_config(case_dir / "team config")
        workspace = case_dir / "team workspace"
        implicit = selection in {"home-relative", "home-config-edited"}

        with monkeypatch.context() as mp:
            mp.chdir(case_dir)
            configured_workspace = workspace.name if selection == "home-relative" else str(workspace)
            config_file.write_text(
                json.dumps({"agents": {"defaults": {"workspace": configured_workspace}}}),
                encoding="utf-8",
            )
            workspace_flag = None if implicit else str(workspace)
            if instance_home:
                remember_home_selectors(instance_home, config_file, workspace_flag)
            store = LocalTriggerStore(Path(configured_workspace), gateway_workspace=workspace_flag)
            trigger = store.create(
                name="Review hook",
                channel="websocket",
                chat_id="chat-1",
                session_key="websocket:chat-1",
            )

            with mp.context() as running_instance:
                running_instance.setattr(home, "_home_path", instance_home)
                running_instance.setattr(loader, "_current_config_path", config_file)
                command = shlex.split(store.command_for(trigger.id))
            if selection == "home-pinned":
                assert command == ["nanobot", "--home", str(instance_home), "trigger", trigger.id, "message"]
            elif selection == "legacy":
                assert command == [
                    "nanobot", "trigger", "--config", str(config_file),
                    "--workspace", str(workspace), trigger.id, "message",
                ]

            caller = case_dir / "script"
            caller.mkdir()
            mp.chdir(caller)
            if selection == "home-config-edited":
                config_file.write_text(
                    json.dumps({"agents": {"defaults": {"workspace": str(caller / "new")}}}),
                    encoding="utf-8",
                )
            mp.setattr(loader, "_current_config_path", None)
            result = runner.invoke(app, [*command[1:-1], "Review PR #4502"])

        assert result.exit_code == 0, f"{selection}: {result.output}"
        assert f"Queued {trigger.id}" in result.stdout, selection
        assert list(caller.iterdir()) == [], selection
        deliveries = LocalTriggerStore(workspace).claim_deliveries()
        assert len(deliveries) == 1, selection
        assert deliveries[0].trigger_id == trigger.id
        assert deliveries[0].content == "Review PR #4502"
