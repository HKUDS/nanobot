import os
import plistlib

from nanobot.gateway import GatewayStartOptions
from nanobot.gateway.service import GatewayServiceInstaller, GatewayServiceOptions


def _expected_launchd_domain() -> str:
    getuid = getattr(os, "getuid", None)
    if getuid is None:
        return "gui/current"
    return f"gui/{getuid()}"


def test_systemd_install_dry_run_apply_and_uninstall(tmp_path):
    # Dry-run renders user unit with quoted workspace, config, and lifecycle directives.
    dry_home = tmp_path / "dry"
    dry_home.mkdir()
    dry_installer = GatewayServiceInstaller(platform_name="Linux", home=dry_home)

    dry_result = dry_installer.install(
        GatewayServiceOptions(
            start=GatewayStartOptions(
                port=18790,
                verbose=True,
                workspace="/tmp/nanobot workspace",
                config_path="/tmp/nanobot/config.json",
            ),
            python_executable="/venv/bin/python",
        ),
        dry_run=True,
    )

    assert dry_result.ok is True
    assert dry_result.manager == "systemd"
    assert dry_result.path == dry_home / ".config/systemd/user/nanobot-gateway.service"
    assert ("systemctl", "--user", "daemon-reload") in dry_result.commands
    assert ("systemctl", "--user", "enable", "nanobot-gateway.service") in dry_result.commands
    assert ("systemctl", "--user", "restart", "nanobot-gateway.service") in dry_result.commands
    assert dry_result.content is not None
    assert 'WorkingDirectory="/tmp/nanobot workspace"' in dry_result.content
    assert "ExecStart=/venv/bin/python -m nanobot gateway --foreground --port 18790 --verbose" in dry_result.content
    assert '--workspace "/tmp/nanobot workspace" --config /tmp/nanobot/config.json' in dry_result.content
    assert "Restart=on-failure" in dry_result.content
    assert "SuccessExitStatus=SIGTERM" in dry_result.content

    # Live install creates missing workspace, writes unit file, and runs daemon-reload + restart.
    apply_home = tmp_path / "apply"
    apply_home.mkdir()
    apply_commands: list[list[str]] = []
    workspace = apply_home / "missing-workspace"
    apply_installer = GatewayServiceInstaller(
        platform_name="Linux",
        home=apply_home,
        subprocess_run=lambda command, **_kwargs: apply_commands.append(command),
    )

    apply_result = apply_installer.install(
        GatewayServiceOptions(
            start=GatewayStartOptions(port=18790, workspace=str(workspace)),
            enable=False,
            start_now=True,
            python_executable="/python",
        )
    )

    assert apply_result.ok is True
    assert apply_result.path is not None
    assert apply_result.path.exists()
    assert workspace.exists()
    assert apply_commands == [
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "restart", "nanobot-gateway.service"],
    ]

    # Uninstall removes unit file and disables/reloads systemd.
    uninstall_home = tmp_path / "uninstall"
    uninstall_home.mkdir()
    uninstall_commands: list[list[str]] = []
    uninstall_installer = GatewayServiceInstaller(
        platform_name="Linux",
        home=uninstall_home,
        subprocess_run=lambda command, **_kwargs: uninstall_commands.append(command),
    )
    unit = uninstall_home / ".config/systemd/user/nanobot-gateway.service"
    unit.parent.mkdir(parents=True)
    unit.write_text("[Unit]\n", encoding="utf-8")

    uninstall_result = uninstall_installer.uninstall()

    assert uninstall_result.ok is True
    assert not unit.exists()
    assert uninstall_commands == [
        ["systemctl", "--user", "disable", "--now", "nanobot-gateway.service"],
        ["systemctl", "--user", "daemon-reload"],
    ]


def test_launchd_install_plist_lifecycle_and_options(tmp_path, monkeypatch):
    # Dry-run renders complete plist and bootstrap command.
    dry_home = tmp_path / "dry"
    dry_home.mkdir()
    dry_installer = GatewayServiceInstaller(platform_name="Darwin", home=dry_home)

    dry_result = dry_installer.install(
        GatewayServiceOptions(
            start=GatewayStartOptions(
                port=18791,
                workspace="/Users/test/.nanobot/workspace",
                config_path="/Users/test/.nanobot/config.json",
            ),
            python_executable="/opt/homebrew/bin/python3",
        ),
        dry_run=True,
    )

    assert dry_result.ok is True
    assert dry_result.manager == "launchd"
    assert dry_result.path == dry_home / "Library/LaunchAgents/ai.nanobot.gateway.plist"
    assert dry_result.content is not None
    payload = plistlib.loads(dry_result.content.encode("utf-8"))
    assert payload["Label"] == "ai.nanobot.gateway"
    assert payload["ProgramArguments"] == [
        "/opt/homebrew/bin/python3",
        "-m",
        "nanobot",
        "gateway",
        "--foreground",
        "--port",
        "18791",
        "--workspace",
        "/Users/test/.nanobot/workspace",
        "--config",
        "/Users/test/.nanobot/config.json",
    ]
    assert payload["KeepAlive"] == {"SuccessfulExit": False}
    assert payload["RunAtLoad"] is True
    assert ("launchctl", "bootstrap", _expected_launchd_domain(), str(dry_result.path)) in dry_result.commands

    # enable=False, start_now=True sets RunAtLoad=False, bootstraps, and kickstarts without enable.
    no_enable_result = dry_installer.install(
        GatewayServiceOptions(
            start=GatewayStartOptions(port=18790),
            enable=False,
            start_now=True,
        ),
        dry_run=True,
    )
    assert no_enable_result.content is not None
    no_enable_payload = plistlib.loads(no_enable_result.content.encode("utf-8"))
    assert no_enable_payload["RunAtLoad"] is False
    assert no_enable_result.commands[0][:2] == ("launchctl", "bootstrap")
    assert not any(command[1] == "enable" for command in no_enable_result.commands)
    assert any(command[1] == "kickstart" for command in no_enable_result.commands)

    # enable=True, start_now=False sets RunAtLoad=True and enables without bootstrap/kickstart.
    enable_only_result = dry_installer.install(
        GatewayServiceOptions(
            start=GatewayStartOptions(port=18790),
            enable=True,
            start_now=False,
        ),
        dry_run=True,
    )
    assert enable_only_result.content is not None
    enable_only_payload = plistlib.loads(enable_only_result.content.encode("utf-8"))
    assert enable_only_payload["RunAtLoad"] is True
    assert not any(command[1] == "bootstrap" for command in enable_only_result.commands)
    assert any(command[1] == "enable" for command in enable_only_result.commands)
    assert not any(command[1] == "kickstart" for command in enable_only_result.commands)

    # Live reinstall with enable=False, start_now=True boots out existing label before bootstrap.
    reinstall_home = tmp_path / "reinstall"
    reinstall_home.mkdir()
    reinstall_commands: list[list[str]] = []
    reinstall_installer = GatewayServiceInstaller(
        platform_name="Darwin",
        home=reinstall_home,
        subprocess_run=lambda command, **_kwargs: reinstall_commands.append(command),
    )
    reinstall_result = reinstall_installer.install(
        GatewayServiceOptions(
            start=GatewayStartOptions(port=18790),
            enable=False,
            start_now=True,
        )
    )
    assert reinstall_result.ok is True
    assert reinstall_commands[0][:2] == ["launchctl", "bootout"]
    assert reinstall_commands[1][:2] == ["launchctl", "bootstrap"]

    # Dry-run works without POSIX os.getuid, falling back to gui/current.
    with monkeypatch.context() as mp:
        mp.delattr(os, "getuid", raising=False)
        no_uid_result = dry_installer.install(
            GatewayServiceOptions(start=GatewayStartOptions(port=18790)),
            dry_run=True,
        )
    assert no_uid_result.ok is True
    assert no_uid_result.commands[0][:3] == ("launchctl", "bootstrap", "gui/current")

    # Selected instance home places launchd logs under that home's logs directory.
    instance_home = tmp_path / "work-home"
    logs_result = dry_installer.install(
        GatewayServiceOptions(
            start=GatewayStartOptions(
                home=str(instance_home),
                port=18790,
                auto_gateway_port=True,
                config_path=str(instance_home / "config.json"),
            ),
            name="nanobot-work",
            python_executable="/venv/bin/python",
        ),
        dry_run=True,
    )
    assert logs_result.ok is True
    assert logs_result.content is not None
    logs_payload = plistlib.loads(logs_result.content.encode("utf-8"))
    assert logs_payload["StandardOutPath"] == str(instance_home / "logs" / "nanobot-work.launchd.log")
    assert logs_payload["StandardErrorPath"] == str(instance_home / "logs" / "nanobot-work.launchd.err.log")


def test_auto_manager_rejects_windows_services(tmp_path):
    installer = GatewayServiceInstaller(platform_name="Windows", home=tmp_path)

    result = installer.install(
        GatewayServiceOptions(start=GatewayStartOptions(port=18790)),
        dry_run=True,
    )

    assert result.ok is False
    assert result.message == "unsupported_service_manager:windows"
