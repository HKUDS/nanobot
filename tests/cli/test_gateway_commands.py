import json
from pathlib import Path

import pytest
import typer
from click import unstyle
from rich.console import Console
from typer.testing import CliRunner

from nanobot.cli.gateway import _resolved_config_selector, create_gateway_app
from nanobot.config.schema import Config
from nanobot.gateway import (
    GatewayAlreadyRunningError,
    GatewayInstance,
    GatewayRuntimePaths,
    GatewayStartOptions,
    GatewayStatus,
    RuntimeResult,
)
from nanobot.gateway.service import GatewayServiceOptions, GatewayServiceResult

runner = CliRunner()


def _case_dir(tmp_path: Path, name: str) -> Path:
    path = tmp_path / name
    path.mkdir(parents=True, exist_ok=True)
    return path


class FakeRuntime:
    def __init__(self, tmp_path: Path):
        self.paths = GatewayRuntimePaths.for_instance(data_dir=tmp_path)
        self.status_value = GatewayStatus(
            running=True,
            pid=12345,
            state_path=tmp_path / "gateway.json",
            log_path=tmp_path / "gateway.log",
            started_at="2026-06-22T00:00:00Z",
            port=18790,
            reason="running",
            launch_mode="background",
            lifetime="explicit",
            clients=0,
        )
        self.started_options: GatewayStartOptions | None = None
        self.restarted_options: GatewayStartOptions | None = None
        self.stop_timeout: int | None = None
        self.validated_configs: list[Config] = []
        self.runtime_selectors: list[tuple[str | None, str | None]] = []
        self.config_selectors: list[tuple[str | None, str | None]] = []

    def start_background(self, options: GatewayStartOptions) -> RuntimeResult:
        self.started_options = options
        return RuntimeResult(True, "gateway_started_background", self.status_value)

    def restart(self, options: GatewayStartOptions, *, timeout_s: int) -> RuntimeResult:
        self.restarted_options = options
        self.stop_timeout = timeout_s
        return RuntimeResult(True, "gateway_started_background", self.status_value)

    def stop(self, *, timeout_s: int) -> RuntimeResult:
        self.stop_timeout = timeout_s
        self.paths.state_path.with_name("gateway.clients.json").unlink(missing_ok=True)
        return RuntimeResult(True, "gateway_stopped", self.status_value)

    def status(self) -> GatewayStatus:
        return self.status_value

    def read_log_tail(self, *, tail: int) -> list[str]:
        return [f"line {tail}"]


class FakeServiceInstaller:
    def __init__(self, tmp_path: Path):
        self.tmp_path = tmp_path
        self.installed_options: GatewayServiceOptions | None = None
        self.install_dry_run: bool | None = None
        self.uninstalled_name: str | None = None
        self.uninstall_manager: str | None = None

    def install(self, options: GatewayServiceOptions, *, dry_run: bool) -> GatewayServiceResult:
        self.installed_options = options
        self.install_dry_run = dry_run
        return GatewayServiceResult(
            True,
            "service_install_dry_run" if dry_run else "service_installed",
            "systemd",
            self.tmp_path / "nanobot-gateway.service",
            (("systemctl", "--user", "daemon-reload"),),
            "[Unit]\nDescription=Nanobot Gateway\n",
        )

    def uninstall(self, *, name: str, manager: str, dry_run: bool) -> GatewayServiceResult:
        self.uninstalled_name = name
        self.uninstall_manager = manager
        return GatewayServiceResult(
            True,
            "service_uninstall_dry_run" if dry_run else "service_uninstalled",
            "systemd",
            self.tmp_path / "nanobot-gateway.service",
            (("systemctl", "--user", "disable", "--now", "nanobot-gateway.service"),),
        )


def _test_app(
    tmp_path: Path,
    config: Config | None = None,
    startup_error: str | None = None,
    run_error: Exception | None = None,
):
    app = typer.Typer()
    fake_runtime = FakeRuntime(tmp_path)
    fake_service = FakeServiceInstaller(tmp_path)
    run_calls: list[
        tuple[Config, int | None, str | None, str | None, GatewayInstance | None]
    ] = []
    prepare_calls: list[tuple[Config, str]] = []

    def load_runtime_config(config_path: str | None, workspace: str | None) -> Config:
        fake_runtime.config_selectors.append((config_path, workspace))
        return config or Config()

    def runtime_factory(*, config: str | None, workspace: str | None) -> FakeRuntime:
        fake_runtime.runtime_selectors.append((config, workspace))
        return fake_runtime

    def run_gateway(
        config: Config,
        *,
        port: int | None = None,
        verbose: bool = False,
        webui_bundle_mode: str | None = None,
        unconfigured_provider_error: str | None = None,
        gateway_instance: GatewayInstance | None = None,
    ) -> None:
        if run_error is not None:
            raise run_error
        run_calls.append(
            (config, port, webui_bundle_mode, unconfigured_provider_error, gateway_instance)
        )

    def prepare_webui_bundle(config: Config, mode: str) -> None:
        prepare_calls.append((config, mode))

    def validate_startup_config(config: Config) -> str | None:
        fake_runtime.validated_configs.append(config)
        return startup_error

    app.add_typer(
        create_gateway_app(
            console=Console(),
            log_handler_id=0,
            load_runtime_config=load_runtime_config,
            run_gateway=run_gateway,
            validate_startup_config=(
                validate_startup_config if startup_error is not None else None
            ),
            runtime_factory=runtime_factory,
            service_factory=lambda: fake_service,
            prepare_webui_bundle=prepare_webui_bundle,
        ),
        name="gateway",
    )
    return app, fake_runtime, fake_service, run_calls, prepare_calls


def test_gateway_foreground_identity_and_error_handling(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # Default config resolves to the same gateway identity as explicit config path.
    with monkeypatch.context() as mp:
        config_path = tmp_path / "config.json"
        mp.setattr("nanobot.config.loader._current_config_path", config_path)
        assert _resolved_config_selector(None) == config_path
        assert _resolved_config_selector(str(config_path)) == config_path

    # Default invocation runs in the foreground with port and resolved instance.
    app, _runtime, _service, calls, _prepare_calls = _test_app(_case_dir(tmp_path, "default"))
    result = runner.invoke(app, ["gateway", "--port", "18791"])
    assert result.exit_code == 0
    assert len(calls) == 1
    assert calls[0][1] == 18791
    assert calls[0][2] == "warn"
    assert calls[0][4] == GatewayInstance.resolve(
        config_path=_resolved_config_selector(None)
    )

    # Configured workspace does not split the foreground instance identity.
    ws_dir = _case_dir(tmp_path, "workspace")
    config = Config()
    config.agents.defaults.workspace = str(ws_dir / "configured-workspace")
    app, _runtime, _service, calls, _prepare_calls = _test_app(ws_dir, config=config)
    result = runner.invoke(app, ["gateway"])
    assert result.exit_code == 0
    assert calls[0][4] == GatewayInstance.resolve(
        config_path=_resolved_config_selector(None)
    )

    # Competing live instance error is surfaced cleanly with exit code 1.
    competing_dir = _case_dir(tmp_path, "competing")
    status = GatewayStatus(
        running=True,
        pid=12345,
        state_path=competing_dir / "gateway.json",
        log_path=competing_dir / "gateway.log",
        reason="running",
        launch_mode="foreground",
    )
    app, _runtime, _service, _calls, _prepare_calls = _test_app(
        competing_dir,
        run_error=GatewayAlreadyRunningError(status),
    )
    result = runner.invoke(app, ["gateway"])
    assert result.exit_code == 1
    assert "Gateway is already running" in result.output
    assert "PID: 12345" in result.output

    # Recoverable provider startup error is passed through to the foreground runner.
    setup_error = "No provider is configured."
    app, runtime, _service, calls, _prepare_calls = _test_app(
        _case_dir(tmp_path, "recoverable"),
        startup_error=setup_error,
    )
    result = runner.invoke(app, ["gateway"])
    assert result.exit_code == 0
    assert len(calls) == 1
    assert calls[0][3] == setup_error
    assert len(runtime.validated_configs) == 1

    # Conflicting --foreground and --background flags are rejected.
    app, _runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "conflict"))
    result = runner.invoke(app, ["gateway", "--foreground", "--background"])
    assert result.exit_code == 1
    assert "--foreground and --background cannot be used together" in result.stdout


def test_gateway_background_launch_adoption_and_errors(tmp_path: Path) -> None:
    # Starts detached background runtime and prepares WebUI bundle.
    config = Config()
    config.gateway.port = 18792
    app, fake_runtime, _service, _calls, prepare_calls = _test_app(
        _case_dir(tmp_path, "start"), config=config,
    )
    result = runner.invoke(app, ["gateway", "--background"])
    assert result.exit_code == 0
    assert "Gateway started in the background" in result.stdout
    assert fake_runtime.started_options == GatewayInstance.resolve(
        config_path=_resolved_config_selector(None)
    ).start_options(port=18792)
    assert prepare_calls == [(config, "warn")]

    # Adopts an existing on-demand gateway and removes lease state.
    app, fake_runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "adopt"))
    lease_state = fake_runtime.paths.state_path.with_name("gateway.clients.json")
    lease_state.parent.mkdir(parents=True, exist_ok=True)
    lease_state.write_text('{"auto_stop": true, "clients": {}}', encoding="utf-8")

    def adopt_running(_options: GatewayStartOptions) -> RuntimeResult:
        lease_state.unlink(missing_ok=True)
        return RuntimeResult(
            False,
            "gateway_already_running",
            fake_runtime.status_value,
            promoted=True,
        )

    fake_runtime.start_background = adopt_running  # type: ignore[method-assign]
    result = runner.invoke(app, ["gateway", "--background"])
    assert result.exit_code == 0
    assert "promoted to persistent background mode" in result.stdout
    assert "will keep running after all local clients exit" in result.stdout
    assert not lease_state.exists()

    # Reports an existing persistent background gateway cleanly.
    app, fake_runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "persistent"))
    fake_runtime.start_background = (  # type: ignore[method-assign]
        lambda _options: RuntimeResult(False, "gateway_already_running", fake_runtime.status_value)
    )
    result = runner.invoke(app, ["gateway", "--background"])
    assert result.exit_code == 0
    assert "already running in persistent background mode" in result.stdout

    # Refuses to claim a foreground gateway.
    app, fake_runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "foreground"))
    fake_runtime.status_value = GatewayStatus(
        running=True,
        pid=12345,
        state_path=fake_runtime.paths.state_path,
        log_path=fake_runtime.paths.log_path,
        launch_mode="foreground",
    )
    fake_runtime.start_background = (  # type: ignore[method-assign]
        lambda _options: RuntimeResult(False, "gateway_already_running", fake_runtime.status_value)
    )
    result = runner.invoke(app, ["gateway", "--background"])
    assert result.exit_code == 1
    assert "cannot be" in result.stdout
    assert "detached in place" in result.stdout
    assert "service manager" in result.stdout
    assert "nanobot gateway stop" in result.stdout

    # Managed starts (--background and restart) allow recoverable provider startup errors.
    for args, runtime_attribute in (
        (["gateway", "--background"], "started_options"),
        (["gateway", "restart"], "restarted_options"),
    ):
        app, fake_runtime, _service, calls, _prepare_calls = _test_app(
            _case_dir(tmp_path, f"managed_{runtime_attribute}"),
            startup_error="No provider is configured.",
        )
        result = runner.invoke(app, args)
        assert result.exit_code == 0, args
        assert calls == [], args
        assert len(fake_runtime.validated_configs) == 1, args
        assert getattr(fake_runtime, runtime_attribute) is not None, args


def test_gateway_management_instance_selectors_and_placement(tmp_path: Path) -> None:
    # Trailing --config and --workspace selectors are forwarded for every management subcommand.
    for command in (
        ["status"],
        ["logs", "--no-follow"],
        ["stop"],
        ["restart"],
        ["install-service", "--dry-run", "--manager", "systemd"],
    ):
        case = _case_dir(tmp_path, f"valid_{command[0]}")
        app, runtime, service, _calls, _prepare_calls = _test_app(case)
        config_path = str(case / "custom" / "config.json")
        workspace = str(case / "workspace")
        selectors = ["--config", config_path, "--workspace", workspace]

        result = runner.invoke(app, ["gateway", *command, *selectors])

        assert result.exit_code == 0, (command, result.output)
        if command[0] == "install-service":
            assert service.installed_options is not None
            start = service.installed_options.start
        else:
            assert runtime.runtime_selectors == [(config_path, workspace)]
            start = runtime.restarted_options
        if command[0] in {"restart", "install-service"}:
            assert runtime.config_selectors == [(config_path, workspace)]
            assert start == GatewayInstance.resolve(
                config_path=config_path, workspace=workspace,
            ).start_options(port=18790)

    # Misplaced selectors before a management subcommand fail cleanly before side effects.
    for command, options in (
        (["status"], ["--config"]),
        (["logs", "--no-follow"], ["--workspace"]),
        (["stop"], ["--config", "--workspace"]),
        (["restart"], ["-c"]),
        (["install-service", "--dry-run", "--manager", "systemd"], ["-w"]),
    ):
        case = _case_dir(tmp_path, f"misplaced_{command[0]}")
        app, runtime, service, calls, prepare_calls = _test_app(case)
        selectors = [argument for option in options for argument in (option, str(case / "custom instance"))]

        result = runner.invoke(app, ["gateway", *selectors, *command])

        assert result.exit_code == 2, (command, result.output)
        output = " ".join(unstyle(result.output).split())
        assert "--config and --workspace must follow a management subcommand" in output
        assert f"nanobot gateway {command[0]} --help" in output
        assert runtime.runtime_selectors == []
        assert runtime.config_selectors == []
        assert service.installed_options is None
        assert calls == []
        assert prepare_calls == []


def test_gateway_status_endpoints_and_logs(tmp_path: Path) -> None:
    # Status displays runtime fields.
    app, _runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "status"))
    result = runner.invoke(app, ["gateway", "status"])
    assert result.exit_code == 0
    assert "Running: yes" in result.stdout
    assert "PID: 12345" in result.stdout
    assert "Launch Mode: background" in result.stdout
    assert "Lifetime: explicit" in result.stdout
    assert "Clients: 0" in result.stdout

    # Logs can read a tail without following.
    app, _runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "logs"))
    result = runner.invoke(app, ["gateway", "logs", "--tail", "12", "--no-follow"])
    assert result.exit_code == 0
    assert "line 12" in result.stdout

    # Status and background launch distinguish health and WebUI endpoints.
    ep_dir = _case_dir(tmp_path, "endpoints")
    config = Config(
        gateway={"port": 18792},
        channels={"websocket": {"enabled": True, "host": "127.0.0.1", "port": 8766}},
    )
    app, fake_runtime, _service, _calls, _prepare_calls = _test_app(ep_dir, config=config)
    fake_runtime.status_value = GatewayStatus(
        running=True,
        pid=12345,
        state_path=ep_dir / "gateway.json",
        log_path=ep_dir / "gateway.log",
        started_at="2026-06-22T00:00:00Z",
        port=18792,
        health_host="127.0.0.1",
        webui_host="127.0.0.1",
        webui_port=8766,
        reason="running",
        launch_mode="background",
        lifetime="explicit",
        clients=0,
    )
    status_result = runner.invoke(app, ["gateway", "status"])
    assert status_result.exit_code == 0, status_result.output
    assert "Health Endpoint (18792): http://127.0.0.1:18792/health" in status_result.stdout
    assert "WebUI Endpoint (8766): http://127.0.0.1:8766" in status_result.stdout

    # Even before the child process publishes webui_port to gateway.json,
    # `gateway --background` still reports both endpoints clearly from config.
    fake_runtime.status_value = GatewayStatus(
        running=True,
        pid=12345,
        state_path=ep_dir / "gateway.json",
        log_path=ep_dir / "gateway.log",
        started_at="2026-06-22T00:00:00Z",
        port=18792,
        reason="running",
        launch_mode="background",
        lifetime="explicit",
        clients=0,
    )
    bg_result = runner.invoke(app, ["gateway", "--background"])
    assert bg_result.exit_code == 0, bg_result.output
    assert "Health Endpoint (18792): http://127.0.0.1:18792/health" in bg_result.stdout
    assert "WebUI Endpoint (8766): http://127.0.0.1:8766" in bg_result.stdout


def test_gateway_stop_and_restart_lifecycles(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    # Stop treats not-running as clean and clears stale lease state.
    app, fake_runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "stop"))
    lease_state = fake_runtime.paths.state_path.with_name("gateway.clients.json")
    lease_state.parent.mkdir(parents=True, exist_ok=True)
    lease_state.write_text('{"auto_stop": true, "clients": {}}', encoding="utf-8")

    def fake_stop(*, timeout_s: int) -> RuntimeResult:
        fake_runtime.stop_timeout = timeout_s
        lease_state.unlink(missing_ok=True)
        return RuntimeResult(False, "gateway_not_running", fake_runtime.status_value)

    fake_runtime.stop = fake_stop  # type: ignore[method-assign]
    result = runner.invoke(app, ["gateway", "stop", "--timeout", "3"])
    assert result.exit_code == 0
    assert "gateway_not_running" in result.stdout
    assert fake_runtime.stop_timeout == 3
    assert not lease_state.exists()

    # Restart restarts background runtime with options, prepares bundle, and preserves lease file.
    config = Config()
    config.gateway.port = 18793
    app, fake_runtime, _service, _calls, prepare_calls = _test_app(
        _case_dir(tmp_path, "restart_ok"), config=config,
    )
    lease_state = fake_runtime.paths.state_path.with_name("gateway.clients.json")
    lease_state.parent.mkdir(parents=True, exist_ok=True)
    lease_state.write_text('{"auto_stop": true, "clients": {}}', encoding="utf-8")
    result = runner.invoke(app, ["gateway", "restart", "--timeout", "9", "--verbose"])
    assert result.exit_code == 0
    assert "Gateway restarted in the background" in result.stdout
    assert fake_runtime.stop_timeout == 9
    assert fake_runtime.restarted_options == GatewayInstance.resolve(
        config_path=_resolved_config_selector(None)
    ).start_options(port=18793, verbose=True)
    assert prepare_calls == [(config, "warn")]
    assert json.loads(lease_state.read_text(encoding="utf-8"))["auto_stop"] is True

    # Restart refuses to create a new persistent gateway when none is running.
    app, fake_runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "restart_none"))

    def not_running(_options: GatewayStartOptions, *, timeout_s: int) -> RuntimeResult:
        fake_runtime.stop_timeout = timeout_s
        return RuntimeResult(False, "gateway_not_running", fake_runtime.status_value)

    fake_runtime.restart = not_running  # type: ignore[method-assign]
    result = runner.invoke(app, ["gateway", "restart"])
    assert result.exit_code == 1
    assert "there is nothing to restart" in result.stdout
    assert "nanobot gateway --background" in result.stdout

    # Restart explains foreground lifecycle when running in the foreground.
    app, fake_runtime, _service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "restart_fg"))

    def foreground_restart(_options: GatewayStartOptions, *, timeout_s: int) -> RuntimeResult:
        fake_runtime.stop_timeout = timeout_s
        return RuntimeResult(
            False,
            "gateway_foreground_restart_required",
            GatewayStatus(
                running=True,
                pid=12345,
                state_path=fake_runtime.paths.state_path,
                log_path=fake_runtime.paths.log_path,
                launch_mode="foreground",
            ),
        )

    fake_runtime.restart = foreground_restart  # type: ignore[method-assign]
    result = runner.invoke(app, ["gateway", "restart"])
    assert result.exit_code == 1
    assert "running in the foreground" in result.stdout
    assert "service manager" in result.stdout

    # Home gateway restart preserves pinned --webui-port and auto_gateway_port.
    with monkeypatch.context() as mp:
        from nanobot.config import home as instance_home

        home_dir = _case_dir(tmp_path, "home_restart")
        selected = home_dir / "work"
        selected.mkdir()
        mp.setattr(instance_home, "_home_path", selected)
        app, fake_runtime, _service, _calls, _prepare_calls = _test_app(home_dir)
        fake_runtime.status_value = GatewayStatus(
            running=True,
            pid=12345,
            state_path=selected / "run" / "gateway.json",
            log_path=selected / "logs" / "gateway.log",
            port=18799,
            webui_port=8766,
            reason="running",
            launch_mode="background",
            lifetime="explicit",
            command=("python", "-m", "nanobot", "--home", str(selected), "gateway", "--foreground", "--webui-port", "8766"),
        )
        result = runner.invoke(app, ["gateway", "restart"])
        assert result.exit_code == 0, result.output
        assert fake_runtime.restarted_options is not None
        assert fake_runtime.restarted_options.webui_port == 8766
        assert fake_runtime.restarted_options.auto_gateway_port is True


def test_gateway_service_install_and_uninstall(tmp_path: Path) -> None:
    # Install service dry-run passes configured port and manager.
    config = Config()
    config.gateway.port = 18794
    app, _runtime, service, _calls, _prepare_calls = _test_app(
        _case_dir(tmp_path, "install"), config=config,
    )
    result = runner.invoke(app, ["gateway", "install-service", "--dry-run", "--manager", "systemd"])
    assert result.exit_code == 0
    assert "Gateway service dry run" in result.stdout
    assert service.install_dry_run is True
    assert service.installed_options is not None
    assert service.installed_options.start.port == 18794
    assert service.installed_options.manager == "systemd"

    # Uninstall service dry-run passes name and manager.
    app, _runtime, service, _calls, _prepare_calls = _test_app(_case_dir(tmp_path, "uninstall"))
    result = runner.invoke(
        app,
        ["gateway", "uninstall-service", "--dry-run", "--name", "custom-gateway", "--manager", "systemd"],
    )
    assert result.exit_code == 0
    assert "Gateway service uninstall dry run" in result.stdout
    assert service.uninstalled_name == "custom-gateway"
    assert service.uninstall_manager == "systemd"
