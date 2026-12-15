import hashlib
import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
import typer
from packaging.tags import Tag
from rich.text import Text
from typer.testing import CliRunner

from nanobot.cli.update import update as update_command
from nanobot.installation_lock import InstallationBusyError, installation_access
from nanobot.release_feed import ReleaseFeed, ReleaseTarget
from nanobot.releases import ReleaseArtifact, release_filenames
from nanobot.update_manager import ManagerPolicy
from nanobot.update_plan import InstallationSnapshot, UpdatePlan, UpdatePlans, inspect_installation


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
    # Action reflects installed vs running vs target versions.
    action_cases = [
        ("0.3.4", "0.3.4", "upgrade"),
        ("0.3.5", "0.3.5", "none"),
        ("0.3.5", "0.3.4", "restart"),
        ("0.3.6.dev1", "0.3.6.dev1", "downgrade"),
        ("0.3.4", "0.3.6.dev1", "downgrade"),
    ]
    for installed, running, expected_action in action_cases:
        assert plan(installation(installed, running)).action == expected_action, (installed, running)

    # Saved plan survives a new store instance, cannot be mutated/replaced, and uses 0o600 on POSIX.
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

    # Plan IDs cannot traverse outside the private plan directory.
    with pytest.raises(ValueError):
        UpdatePlans(tmp_path / "escape").load("../../config")

    # Plan expiry, version, receipt records, and environment are binding.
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
    # Prepare and revalidate cross the same ReleaseFeed interface without invoking an installer.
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

    # Managed plans (uv and pipx) preserve extras and report owner constraints.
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

    cases = [
        ("venv", False),
        ("pipx", False),
        ("uv", True),
        ("application", False),
        ("application", True),  # desktop-with-private-uv
    ]
    for index, (owner, has_uv_receipt) in enumerate(cases):
        case_dir = tmp_path / f"case_{index}_{owner}"
        case_dir.mkdir()
        account = case_dir / "private account"
        root = case_dir / "env with spaces"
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

    # --plan previews release update without invoking installer.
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

    # --channel without --plan fails cleanly and never invokes installer.
    with monkeypatch.context() as mp:
        mp.setattr(update, "update_installation", lambda **kwargs: pytest.fail("unexpected installer"))
        for channel in ("stable", "preview"):
            result = runner.invoke(app, ["--channel", channel])
            assert result.exit_code != 0, channel
            assert "requires --plan" in Text.from_ansi(result.output).plain, channel

    # --job uses scoped status and executes handoff only with explicit retry + confirmation flags.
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

    # Ambiguous saved-job / recovery flag combinations are rejected before invoking _saved_job.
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
