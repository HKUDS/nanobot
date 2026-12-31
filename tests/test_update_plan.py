import hashlib
import json
import shlex
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
import typer
from packaging.tags import Tag
from rich.text import Text
from typer.testing import CliRunner

from nanobot import update_guidance
from nanobot.cli.update import update as update_command
from nanobot.config.home import get_selected_home_path, set_home_path
from nanobot.installation_lock import (
    InstallationBusyError,
    file_access,
    installation_access,
    installation_state_dir,
    pending_update_path,
)
from nanobot.release_feed import ReleaseFeed, ReleaseTarget
from nanobot.releases import ReleaseArtifact, release_filenames
from nanobot.update_channel import (
    UpdateChannelRequest,
    read_update_channel,
    validate_channel_revision,
)
from nanobot.update_guidance import installation_method, shell_command, update_guide
from nanobot.update_manager import ManagerPolicy, read_manager_policy
from nanobot.update_plan import InstallationSnapshot, UpdatePlan, UpdatePlans, inspect_installation
from nanobot.update_service import UpdateJobService
from nanobot.update_worker import JobStatus, Phase


def installation(version="0.3.4", running=None, **changes):
    return InstallationSnapshot(
        environment="/test/venv", python="/test/venv/bin/python", installed_version=version,
        package_path="/test/venv/lib/nanobot/__init__.py", running_version=running or version,
        running_package="/test/venv/lib/nanobot/__init__.py", owner="venv", records=changes,
    )


def target():
    name = "nanobot_ai-0.3.5-py3-none-win_amd64.whl"
    return ReleaseTarget(version="0.3.5", source="pypi", url=f"https://files.pythonhosted.org/packages/{name}",
                         artifact=ReleaseArtifact(filename=name, size=123, sha256="a" * 64))


def plan(snapshot=None):
    return UpdatePlan(id=str(uuid4()), installation=snapshot or installation(), channel="stable",
                      target=target(), created_at=100, expires_at=1000)


def test_update_plan_actions_storage_and_binding_validation(tmp_path):
    action_cases = [
        ("0.3.4", "0.3.4", "upgrade"),
        ("0.3.5", "0.3.5", "none"),
        ("0.3.5", "0.3.4", "restart"),
        ("0.3.6.dev1", "0.3.6.dev1", "downgrade"),
        ("0.3.4", "0.3.6.dev1", "downgrade"),
    ]
    for installed, running, expected_action in action_cases:
        assert plan(installation(installed, running)).action == expected_action, (installed, running)

    original = plan()
    store = UpdatePlans(tmp_path / "plans")
    store.save(original)
    assert UpdatePlans(store.directory).load(original.id) == original
    assert store.save(original) == original
    changed = original.model_copy(update={"expires_at": 999})
    with pytest.raises(ValueError, match="cannot be replaced"):
        store.save(changed)
    if sys.platform != "win32":
        assert (store.directory / f"{original.id}.json").stat().st_mode & 0o777 == 0o600

    with pytest.raises(ValueError):
        UpdatePlans(tmp_path / "escape").load("../../config")

    original.validate_for(installation(), now=999)
    with pytest.raises(ValueError, match="expired"):
        original.validate_for(installation(), now=1000)
    with pytest.raises(ValueError, match="Installation changed"):
        original.validate_for(installation("0.3.5"), now=200)
    with pytest.raises(ValueError, match="Installation changed"):
        original.validate_for(installation(**{"uv-receipt.toml": "b" * 64}), now=200)
    other = installation().model_copy(update={"environment": "/other/venv"})
    with pytest.raises(ValueError, match="Installation changed"):
        original.validate_for(other, now=200)


@pytest.mark.asyncio
async def test_prepare_revalidate_and_managed_plan_constraints(tmp_path, monkeypatch):
    requests = []

    def handler(request):
        requests.append(str(request.url))
        return httpx.Response(200, json={
            "info": {"name": "nanobot-ai", "version": "0.3.5", "requires_python": ">=3.11"},
            "urls": [{"filename": name, "size": 123, "digests": {"sha256": "a" * 64},
                      "url": f"https://files.pythonhosted.org/packages/{name}", "yanked": False}
                     for name in release_filenames("0.3.5") if name.endswith((".whl", ".tar.gz"))],
        })

    with monkeypatch.context() as mp:
        mp.setattr(ReleaseFeed, "_authorize", AsyncMock())
        async with ReleaseFeed(tmp_path / "cache", transport=httpx.MockTransport(handler),
                               supported_tags=[Tag("py3", "none", "win_amd64")]) as feed:
            store = UpdatePlans(tmp_path / "plans")
            saved = await store.prepare(installation(), "stable", feed, now=100)
            assert saved.target == target()
            assert await store.revalidate(saved.id, installation(), feed, now=101) == saved
    assert requests == ["https://pypi.org/pypi/nanobot-ai/json", "https://pypi.org/pypi/nanobot-ai/0.3.5/json"]

    class Feed:
        async def latest(self, channel):
            assert channel == "stable"
            return target()

    for manager in ("uv", "pipx"):
        manager_dir = tmp_path / f"managed_{manager}"
        policy = ManagerPolicy(manager=manager, backend="uv" if manager == "uv" else "pip",
                               source="registry", extras=["webui"], version_constraint="<0.3.5")
        snapshot = installation().model_copy(update={"owner": manager, "manager": policy})
        saved = await UpdatePlans(manager_dir).prepare(snapshot, "stable", Feed(), now=100)
        assert saved.extras == ["webui"], manager
        assert saved.action == "upgrade", manager
        assert "constraints" in saved.owner_restriction, manager
        assert UpdatePlans(manager_dir).load(saved.id) == saved, manager
        changed = saved.model_dump()
        changed["extras"] = []
        with pytest.raises(ValueError, match="recorded extras"):
            UpdatePlan.model_validate(changed)


def test_probe_reads_fresh_interpreter_and_owner_receipt(tmp_path, monkeypatch):
    import venv

    from nanobot import update_plan, update_process

    root = tmp_path / "env with spaces"
    venv.EnvBuilder(with_pip=False).create(root)
    executable = root / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    site = Path(subprocess.check_output([
        str(executable), "-I", "-c",
        "import sysconfig; print(sysconfig.get_path('purelib'))",
    ], text=True).strip())
    (site / "nanobot").mkdir()
    (site / "nanobot/__init__.py").write_text("__version__='0.3.5'\n")
    dist = site / "nanobot_ai-0.3.5.dist-info"
    dist.mkdir()
    (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: nanobot-ai\nVersion: 0.3.5\n")
    original_cfg = (root / "pyvenv.cfg").read_bytes()

    cases = [
        ("venv", False),
        ("pipx", False),
        ("uv", True),
        ("application", False),
        ("application", True),
    ]
    for index, (owner, has_uv_receipt) in enumerate(cases):
        account = tmp_path / f"case_{index}_{owner}" / "private account"
        account.mkdir(parents=True)
        (root / "pyvenv.cfg").write_bytes(original_cfg)
        for name in ("uv-receipt.toml", "pipx_metadata.json", "nanobot-application"):
            (root / name).unlink(missing_ok=True)
        receipt = {"pipx_metadata_version": "0.12", "main_package": {
            "package": "nanobot-ai", "package_or_url": "nanobot-ai[webui]", "pinned": False,
        }}
        if has_uv_receipt:
            (root / "uv-receipt.toml").write_text(
                '[tool]\nrequirements = [{ name = "nanobot-ai", extras = ["webui"] }]\n',
                encoding="utf-8",
            )
        if owner == "pipx":
            (root / "pipx_metadata.json").write_text(json.dumps(receipt))
        elif owner == "application":
            (root / "nanobot-application").write_text("Owned by the application installer.\n")

        with monkeypatch.context() as mp:
            mp.setattr(Path, "home", classmethod(lambda cls, _acct=account: _acct))
            mp.setattr(update_process, "_INSPECTION_BOOTSTRAP", (
                "from pathlib import Path\n"
                f"Path.home = classmethod(lambda cls: Path({str(account)!r}))\n"
            ) + update_process._INSPECTION_BOOTSTRAP)
            mp.setattr(sys, "prefix", str(root))
            mp.setattr(sys, "executable", str(executable))
            mp.setattr(update_plan.nanobot, "__version__", "0.3.4")
            mp.setattr(update_plan.nanobot, "__file__", str(site / "nanobot/__init__.py"))
            mp.delenv("RENDER", raising=False)

            snapshot = inspect_installation()
            assert snapshot.installed_version == "0.3.5", (owner, has_uv_receipt)
            assert snapshot.running_version == "0.3.4", (owner, has_uv_receipt)
            assert snapshot.owner == ("container" if Path("/.dockerenv").exists() else owner)
            if snapshot.owner in {"uv", "pipx"}:
                assert snapshot.manager is not None
                assert snapshot.manager.extras == ["webui"]
            elif snapshot.owner == "application":
                assert snapshot.manager is None
                assert ("uv-receipt.toml" in snapshot.records) == has_uv_receipt
            before = snapshot.fingerprint
            if owner == "pipx":
                expected_hash = hashlib.sha256((root / "pipx_metadata.json").read_bytes()).hexdigest()
                assert snapshot.records["pipx_metadata.json"] == expected_hash
                receipt["main_package"]["pinned"] = True
                (root / "pipx_metadata.json").write_text(json.dumps(receipt))
            else:
                record = root / ("nanobot-application" if owner == "application" else "pyvenv.cfg")
                assert snapshot.records[record.name] == hashlib.sha256(record.read_bytes()).hexdigest()
                record.write_text(record.read_text() + "\n# installation metadata changed\n")
            assert inspect_installation().fingerprint != before, (owner, has_uv_receipt)


def test_update_cli_plan_channel_and_saved_job_recovery(tmp_path, monkeypatch):
    from nanobot import update, update_jobs, update_plan
    from nanobot.cli import update as cli_update
    from nanobot.update_jobs import UpdateJobView
    from nanobot.update_worker import Phase

    app = typer.Typer()
    app.command()(update_command)
    runner = CliRunner()

    async def preview(channel):
        assert channel is None
        return plan()

    with monkeypatch.context() as mp:
        mp.setattr(update_plan, "preview_release_update", preview)
        mp.setattr(update, "update_installation", lambda **kwargs: pytest.fail("plan invoked installer"))
        result = runner.invoke(app, ["--plan"])
    assert result.exit_code == 0, result.output
    output = json.loads(result.stdout)
    assert output["target"]["version"] == "0.3.5"
    assert output["action"] == "upgrade"

    with monkeypatch.context() as mp:
        mp.setattr(update, "update_installation", lambda **kwargs: pytest.fail("unexpected installer"))
        for channel in ("stable", "preview"):
            result = runner.invoke(app, ["--channel", channel])
            assert result.exit_code != 0, channel
            assert "requires --plan" in Text.from_ansi(result.output).plain, channel

    for retry in (False, True):
        case_dir = tmp_path / f"job_{retry}"
        case_dir.mkdir()
        identifier, confirmation = str(uuid4()), uuid4().hex
        job = UpdateJobView(
            id=identifier, installation_id="a" * 64, host="test", previous_version="0.3.4",
            target_version="0.3.5", channel="stable", recorded_phase=Phase.HANDOFF_FAILED,
            attempt=0, mutation_started=False, updated_at=100, execution_confirmation_id=confirmation,
        )
        calls = []

        def saved(plan_id, _id=identifier, _job=job):
            assert plan_id == _id
            return _job

        def handoff(directory, previous, _id=identifier, _conf=confirmation, _calls=calls):
            assert directory.name == _id and previous == _conf
            with pytest.raises(InstallationBusyError):
                with installation_access(updating=True):
                    pytest.fail("Recovery controller released its runtime too early")
            _calls.append(_id)

        with monkeypatch.context() as mp:
            mp.setattr(Path, "home", classmethod(lambda cls, _dir=case_dir: _dir))
            mp.setattr(sys, "prefix", str(case_dir / "environment"))
            mp.setattr(update_jobs, "read_update_job", saved)
            mp.setattr(update_jobs, "retry_handoff", handoff)
            mp.setattr(update, "update_installation", lambda **kwargs: pytest.fail("Unexpected legacy installer"))
            arguments = ["--job", identifier]
            if retry:
                arguments += ["--retry-handoff", "--previous-confirmation", confirmation, "--confirm-restart"]
            result = runner.invoke(app, arguments)
        assert result.exit_code == 0, result.output
        assert json.loads(result.stdout) == job.model_dump(mode="json")
        assert calls == ([identifier] if retry else [])

    ambiguous_cases = [
        ["--retry-handoff"],
        ["--job", "id", "--confirm-restart"],
        ["--job", "id", "--retry-handoff", "--confirm-restart"],
        ["--job", "id", "--previous-confirmation", "confirmation"],
        ["--job", "id", "--retry-handoff", "--previous-confirmation", "confirmation"],
        ["--job", "id", "--check"],
        ["--job", "id", "--dev"],
        ["--job", "id", "--plan"],
        ["--job", "id", "--channel", "preview"],
        ["--job", "id", "--allow-downgrade"],
    ]
    with monkeypatch.context() as mp:
        mp.setattr(cli_update, "_saved_job", lambda *args: pytest.fail("Ambiguous recovery was executed"))
        for arguments in ambiguous_cases:
            assert runner.invoke(app, arguments).exit_code != 0, arguments


@pytest.fixture
def _channel_environment(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / "account"))
    monkeypatch.setattr(sys, "prefix", str(tmp_path / "installation"))
    return installation_state_dir()


def _change_channel(channel, revision):
    return UpdateJobService().change_channel(UpdateChannelRequest(channel=channel, revision=revision))


def test_channel_is_installation_owned_persistent_and_revision_bound(_channel_environment, tmp_path, monkeypatch):
    assert read_update_channel().channel == "stable"
    assert not (_channel_environment / "channel.json").exists()
    selected = _change_channel("preview", 0)
    assert (selected.channel, selected.revision) == ("preview", 1)
    original_home = get_selected_home_path()
    try:
        set_home_path(tmp_path / "another-profile")
        assert read_update_channel() == selected
    finally:
        set_home_path(original_home)
    assert _change_channel("preview", 1) == selected
    with pytest.raises(ValueError, match="another client"):
        _change_channel("stable", 0)
    assert _change_channel("stable", 1).revision == 2
    with pytest.raises(ValueError, match="channel changed"):
        validate_channel_revision(0, sys.prefix)
    monkeypatch.setattr(sys, "prefix", str(tmp_path / "other-installation"))
    assert read_update_channel().revision == 0
    assert not (_channel_environment / "jobs").exists(), "Changing channels must not create an installation job"


@pytest.mark.parametrize("lock", ["channel.lock", "preparation-controller.lock"])
def test_channel_change_does_not_race_an_active_preparer(_channel_environment, lock):
    with file_access(_channel_environment / lock, exclusive=True), pytest.raises(BlockingIOError):
        _change_channel("preview", 0)
    assert read_update_channel().revision == 0
    assert _change_channel("preview", 0).revision == 1


@pytest.mark.parametrize("phase,mutation", [(Phase.PREPARING, False), (Phase.CHECKING, False),
                                          (Phase.STOPPING, False), (Phase.FAILED, True),
                                          (Phase.RESTART_FAILED, True)])
def test_active_and_failed_mutation_jobs_require_recovery_before_switch(_channel_environment, phase, mutation):
    identifier = str(uuid4())
    directory = _channel_environment / "jobs" / identifier
    directory.mkdir(parents=True)
    JobStatus(identifier, phase, 1, mutation, "Private diagnostic", int(time.time())).save(directory)
    before = (directory / "status.json").read_bytes()
    with pytest.raises(ValueError, match="recover"):
        _change_channel("preview", 0)
    assert read_update_channel().revision == 0
    assert (directory / "status.json").read_bytes() == before


def test_incomplete_install_and_corrupt_preference_are_not_silently_reset(_channel_environment):
    pending = pending_update_path()
    pending.parent.mkdir(parents=True)
    pending.write_text("interrupted")
    with pytest.raises(ValueError, match="Recover"):
        _change_channel("preview", 0)
    pending.unlink()
    (_channel_environment / "channel.json").write_text('{"channel":"unknown"}')
    with pytest.raises(ValueError):
        read_update_channel()
    with pytest.raises(ValueError):
        _change_channel("preview", 0)


def _guidance_installation(tmp_path, owner="venv", **policy):
    environment = tmp_path / "tools" / "nanobot-ai" if owner == "uv" else tmp_path / "pipx" / "venvs" / "nanobot-ai-work"
    return InstallationSnapshot(
        environment=str(environment), python=str(environment / "bin" / "python"),
        package_path=str(tmp_path / "checkout" / "nanobot" / "__init__.py"),
        installed_version="0.3.6", running_version="0.3.6", running_package=str(tmp_path / "checkout" / "nanobot" / "__init__.py"),
        owner=owner, records={}, manager=ManagerPolicy(
            manager=owner, backend="uv" if owner == "uv" else "pip", extras=["matrix"], source="registry", **policy,
        ) if owner in {"uv", "pipx"} else None,
    )


@pytest.mark.parametrize("owner", ["uv", "pipx"])
def test_registry_commands_bind_manager_environment_and_preserve_suffix(tmp_path, monkeypatch, owner):
    binary = str(tmp_path / "bin" / owner)
    monkeypatch.setattr(update_guidance.shutil, "which", lambda _: binary)
    snapshot = _guidance_installation(tmp_path, owner)
    guide = update_guide(snapshot, "0.3.7", extras=["matrix"])
    assert guide.method == owner
    assert guide.reason == "registry"
    assert binary in guide.update_command
    assert Path(snapshot.environment).name in guide.update_command
    assert ("UV_TOOL_DIR" if owner == "uv" else "PIPX_HOME") in guide.update_command
    assert "--force" not in guide.update_command and "pip install" not in guide.update_command


@pytest.mark.parametrize("policy", [{"pinned": True}, {"locked": True}, {"version_constraint": "<0.3.7"}])
@pytest.mark.parametrize("owner", ["uv", "pipx"])
def test_restricted_manager_omits_update_command(tmp_path, monkeypatch, owner, policy):
    monkeypatch.setattr(update_guidance.shutil, "which", lambda name: name)
    guide = update_guide(_guidance_installation(tmp_path, owner, **policy), "0.3.7", extras=[])
    assert guide.reason == "policy" and guide.update_command is None


@pytest.mark.parametrize("policy", [{"version_constraint": ">=0.3.4,<0.4"}, {"custom_pip_args": True}])
def test_pipx_in_range_target_still_requires_preserving_owner_options(tmp_path, monkeypatch, policy):
    monkeypatch.setattr(update_guidance.shutil, "which", lambda name: name)
    guide = update_guide(_guidance_installation(tmp_path, "pipx", **policy), "0.3.7", extras=[])
    assert guide.reason == "policy" and guide.update_command is None


@pytest.mark.parametrize("owner", ["uv", "pipx"])
def test_preview_fixed_source_and_missing_manager_never_guess_upgrade(tmp_path, monkeypatch, owner):
    monkeypatch.setattr(update_guidance.shutil, "which", lambda name: name)
    snapshot = _guidance_installation(tmp_path, owner)
    assert update_guide(snapshot, "0.3.7.dev1", extras=[]).reason == "preview"
    assert update_guide(snapshot, "0.3.7.dev1", extras=[]).update_command is None
    snapshot = snapshot.model_copy(update={"manager": snapshot.manager.model_copy(update={"source": "artifact"})})
    assert update_guide(snapshot, "0.3.7", extras=[]).update_command is None
    monkeypatch.setattr(update_guidance.shutil, "which", lambda _: None)
    assert update_guide(snapshot, "0.3.7", extras=[]).reason == "manager"


def test_pip_requires_known_extras_and_uses_exact_interpreter(tmp_path):
    snapshot = _guidance_installation(tmp_path)
    assert installation_method(snapshot) == "pip"
    unknown = update_guide(snapshot, "0.3.7", extras=None)
    assert unknown.reason == "extras" and unknown.update_command is None
    known = update_guide(snapshot, "0.3.7", extras=["matrix"])
    assert snapshot.python in known.update_command
    assert "nanobot-ai[matrix]==0.3.7" in known.update_command
    snapshot.records["nanobot-install.json"] = "a" * 64
    assert installation_method(snapshot) == "managed"


@pytest.mark.parametrize("owner", ["source", "container", "system", "application"])
def test_deployments_do_not_get_guessed_install_or_restart_commands(tmp_path, owner):
    guide = update_guide(_guidance_installation(tmp_path, owner), "0.3.7", extras=[])
    assert guide.reason == owner and guide.update_command is None


def test_stale_review_and_non_upgrade_cannot_generate_install_commands(tmp_path):
    snapshot = _guidance_installation(tmp_path)
    assert update_guide(snapshot, "0.3.7", extras=[], current=False).update_command is None
    for target_version in ["0.3.6", "0.3.5"]:
        assert update_guide(snapshot, target_version, extras=[]).update_command is None


def test_updated_files_with_old_running_gateway_only_offer_restart_verification(tmp_path):
    snapshot = _guidance_installation(tmp_path).model_copy(update={"installed_version": "0.3.7"})
    guide = update_guide(snapshot, "0.3.7", extras=[])
    assert guide.reason == "restart" and guide.update_command is None


def test_shell_rendering_quotes_paths_and_restores_powershell_environment():
    args = ["/a b/$not-expanded/python", "-m", "pip", "show", "nanobot-ai"]
    environment = ("PIPX_HOME", "/some one's/$directory")
    assert shlex.split(shell_command(args, windows=False, environment=environment)) == ["env", "PIPX_HOME=/some one's/$directory", *args]
    command = shell_command(args, windows=True, environment=environment)
    assert "'/some one''s/$directory'" in command
    assert "finally { $env:PIPX_HOME = $nanobotPrevious }" in command
    assert "& '/a b/$not-expanded/python'" in command


def _read_manager_policy(tmp_path, manager, data):
    raw = data.encode() if isinstance(data, str) else json.dumps(data).encode()
    path = tmp_path / ("uv-receipt.toml" if manager == "uv" else "pipx_metadata.json")
    path.write_bytes(raw)
    result = read_manager_policy(tmp_path, manager, hashlib.sha256(raw).hexdigest())
    assert path.read_bytes() == raw, "Inspection must never rewrite the manager's receipt"
    return result


def _pipx_record(**main):
    return {"pipx_metadata_version": "0.12", "backend": "pip", "main_package": {
        "package": "nanobot-ai", "package_or_url": "nanobot-ai[webui]>=0.3.4,<0.4", **main,
    }, "injected_packages": {"fixture-plugin": {
        "package": "fixture-plugin", "package_or_url": "fixture-plugin==1.0.0",
    }}}


def test_uv_intent_preserves_extras_constraints_and_injected_packages(tmp_path):
    policy = _read_manager_policy(tmp_path, "uv", '''[tool]
requirements = [
  { name = "nanobot-ai", extras = ["webui", "image_gen"], specifier = ">=0.3.4,<0.4" },
  { name = "fixture-plugin", specifier = "==1.0.0" }
]
[tool.options]
index-url = "https://private-user:fixture-secret@example.invalid/simple"
''')
    assert policy.extras == ["image-gen", "webui"]
    assert policy.injected_packages == ["fixture-plugin"]
    assert policy.restriction("0.3.6.dev1") is None
    assert "constraints" in policy.restriction("0.4.0")
    assert "fixture-secret" not in policy.model_dump_json()


@pytest.mark.parametrize("main,reason", [
    ({"pinned": True}, "pinned"),
    ({"lock_file": {"__type__": "Path", "__Path__": "/private/pylock.toml"}}, "lock file"),
    ({"package_or_url": "nanobot-ai[webui]==0.3.4"}, "constraints"),
    ({"package_or_url": "nanobot-ai[webui] @ git+https://example.invalid/nanobot.git"}, "manual review"),
    ({"package_or_url": "/private/custom-source"}, "manual review"),
])
def test_pipx_pins_locks_and_nonregistry_sources_are_not_silently_replaced(tmp_path, main, reason):
    policy = _read_manager_policy(tmp_path, "pipx", _pipx_record(**main))
    assert reason in policy.restriction("0.3.5")
    assert policy.injected_packages == ["fixture-plugin"]


def test_pipx_named_wheel_preserves_extras_without_recording_credential_url(tmp_path):
    policy = _read_manager_policy(tmp_path, "pipx", _pipx_record(
        package_or_url="nanobot-ai[webui] @ https://private:fixture-secret@example.invalid/nanobot.whl",
    ))
    assert policy.source == "artifact"
    assert policy.extras == ["webui"]
    assert policy.restriction("0.3.5") is None
    assert "fixture-secret" not in policy.model_dump_json()


def test_older_pipx_receipt_keeps_extras_and_pin_without_metadata_migration(tmp_path):
    record = _pipx_record(pinned=True, package_or_url="nanobot-ai[webui] @ file:///private/nanobot.whl")
    record["pipx_metadata_version"] = "0.5"
    del record["backend"]
    policy = _read_manager_policy(tmp_path, "pipx", record)
    assert policy.backend == "pip"
    assert policy.extras == ["webui"]
    assert policy.injected_packages == ["fixture-plugin"]
    assert "pinned" in policy.restriction("0.3.5")


@pytest.mark.parametrize("main", [
    {"package_or_url": "nanobot-ai>=0.3.4,<0.4"},
    {"package_or_url": "nanobot-ai", "pip_args": ["--index-url", "https://user:fixture-secret@example.invalid/simple"]},
])
def test_pipx_generic_upgrade_cannot_discard_original_install_policy(tmp_path, main):
    policy = _read_manager_policy(tmp_path, "pipx", _pipx_record(**main))
    assert "generic pipx upgrade" in policy.restriction("0.3.5")
    assert "fixture-secret" not in policy.model_dump_json()


def test_changed_receipt_is_rejected_between_probe_and_read(tmp_path):
    path = tmp_path / "pipx_metadata.json"
    raw = json.dumps(_pipx_record()).encode()
    path.write_bytes(raw)
    path.write_text(json.dumps(_pipx_record(pinned=True)))
    with pytest.raises(ValueError, match="Could not verify"):
        read_manager_policy(tmp_path, "pipx", hashlib.sha256(raw).hexdigest())


@pytest.mark.parametrize("change", [
    {"pipx_metadata_version": "future-version"},
    {"main_package": {"package": "other-package", "package_or_url": "other-package"}},
    {"main_package": {"package": "nanobot-ai", "package_or_url": {"token": "fixture-secret"}}},
])
def test_unconfirmed_receipts_fail_without_leaking_parser_input(tmp_path, change):
    with pytest.raises(ValueError, match="Could not verify") as failure:
        _read_manager_policy(tmp_path, "pipx", {**_pipx_record(), **change})
    assert "fixture-secret" not in str(failure.value)


def test_uv_unknown_requirement_semantics_require_review(tmp_path):
    policy = _read_manager_policy(tmp_path, "uv", '''[tool]
requirements = [{ name = "nanobot-ai", directory = "/private/checkout", editable = true }]
''')
    assert policy.source == "unrecognized"
    assert "manual review" in policy.restriction("0.3.5")


def test_uv_wheel_url_is_not_misrepresented_as_an_overridable_registry_requirement(tmp_path):
    policy = _read_manager_policy(tmp_path, "uv", '''[tool]
requirements = [{ name = "nanobot-ai", url = "https://example.invalid/nanobot_ai-0.3.5-py3-none-any.whl" }]
''')
    assert policy.source == "artifact"
    assert "bound to a wheel URL" in policy.restriction("0.3.6")
