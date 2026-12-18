import asyncio
import json
import os
import platform
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from packaging.tags import Tag
from websockets.datastructures import Headers
from websockets.http11 import Request

import nanobot
from nanobot import update_plan, update_service
from nanobot.bus.queue import MessageBus
from nanobot.channels.websocket.runtime import WebSocketConfig
from nanobot.config.home import get_selected_home_path, set_home_path
from nanobot.installation_lock import (
    InstallationBusyError,
    file_access,
    installation_access,
    installation_state_dir,
    pending_update_path,
)
from nanobot.release_feed import ReleaseFeed
from nanobot.releases import release_filenames
from nanobot.runtime_admission import RuntimeBusyError
from nanobot.update_manager import ManagerPolicy
from nanobot.update_plan import InstallationSnapshot, UpdatePlans
from nanobot.update_process import PreparationProcess
from nanobot.update_profiles import ObservedProfile, ProfileLaunch, ProfileReceipt
from nanobot.update_worker import ExecutionConfirmation, JobStatus, Phase
from nanobot.webui.client_contract import webui_contract
from nanobot.webui.gateway_services import build_gateway_services

CREATE = "/api/settings/nanobot-update/plan/create"
READ = "/api/settings/nanobot-update/plan"
JOB = "/api/settings/nanobot-update/job"
PREPARE = "settings.nanobot.update.prepare"
SETTLE = "settings.nanobot.update.settle"
EXECUTE = "settings.nanobot.update.execute"
RETRY = "settings.nanobot.update.retry"
CHANNEL = "settings.nanobot.update.channel"


@contextmanager
def _gateway_env(root: Path, monkeypatch, *, preparation: bool = False):
    root.mkdir(parents=True, exist_ok=True)
    account = root / "private account"
    previous_home = get_selected_home_path()
    with monkeypatch.context() as mp:
        mp.setattr(Path, "home", classmethod(lambda cls: account))
        set_home_path(root / "profile")
        environment = root / "tool environment"
        package = str(environment / "lib/nanobot/__init__.py")
        snapshot = InstallationSnapshot(
            environment=str(environment), python=str(environment / "bin/python"),
            package_path=package, running_package=package, installed_version="0.3.4",
            running_version="0.3.4", owner="uv", manager_version="0.11.16", records={"uv-receipt.toml": "a" * 64},
            manager=ManagerPolicy(manager="uv", backend="uv", source="registry", extras=["webui"]),
        )
        if preparation:
            snapshot = snapshot.model_copy(update={"owner": "venv", "manager": None})
            mp.setattr(sys, "prefix", snapshot.environment)
        observed = []
        for number, state in enumerate(("running", "stopped")):
            profile_root = root / f"profile-{number}"
            receipt = ProfileReceipt(
                id=str(number + 1) * 64, run_id=uuid4().hex, environment=str(environment),
                python=snapshot.python, package=package, version="0.3.4", home=str(profile_root),
                data_dir=str(profile_root), config=str(profile_root / "config.json"),
                workspace=str(profile_root / "project"),
                state_path=str(profile_root / "run/gateway.json"), log_path=str(profile_root / "log/gateway.log"),
                port=19000 + number, launch_mode="background", pid=os.getpid() + 10000 + number,
                process_identity=f"fixture-{number}", active=state == "running", stop_protocol=1,
                launch=ProfileLaunch(home=str(profile_root), config_path=None, workspace=None,
                                     working_directory=str(profile_root), verbose=False, lifetime="explicit"),
            )
            observed.append(ObservedProfile(receipt=receipt, state=state))
        mp.setattr(update_plan, "inspect_installation", lambda: snapshot)
        mp.setattr(update_plan, "inspect_profiles", lambda _: list(observed))
        requests = []

        def release(request):
            requests.append(str(request.url))
            assert request.url.path == "/pypi/nanobot-ai/json"
            return httpx.Response(200, json={
                "info": {"name": "nanobot-ai", "version": "0.3.5", "requires_python": ">=3.11"},
                "urls": [{"filename": name, "size": 123, "digests": {"sha256": "b" * 64},
                          "url": f"https://files.pythonhosted.org/packages/{name}", "yanked": False}
                         for name in release_filenames("0.3.5") if name.endswith((".whl", ".tar.gz"))],
            })

        mp.setattr(update_plan, "ReleaseFeed", lambda directory: ReleaseFeed(
            directory, transport=httpx.MockTransport(release), supported_tags=[Tag("py3", "none", "win_amd64")],
        ))

        def gateway(surface="gateway"):
            return build_gateway_services(
                config=WebSocketConfig(), bus=MessageBus(), session_manager=None,
                static_dist_path=None, workspace_path=root / "workspace",
                default_restrict_to_workspace=True, config_path=root / "config.json",
                runtime_model_name=None, runtime_surface=surface, runtime_capabilities_overrides=None,
            )

        try:
            yield SimpleNamespace(
                gateway=gateway, snapshot=snapshot, observed=observed,
                requests=requests, directory=installation_state_dir(environment), mp=mp,
            )
        finally:
            set_home_path(previous_home)


def connection(*, local=False):
    host = "127.0.0.1:8765" if local else "remote.example"
    return SimpleNamespace(remote_address=("127.0.0.1" if local else "192.0.2.1", 12345),
                           request=Request("/ws", Headers({"Host": host, "Origin": f"http://{host}"})))


async def fetch(gateway, path, *, authorized=True):
    headers = Headers()
    if authorized:
        headers["Authorization"] = f"Bearer {gateway.tokens.issue_api_token(60)}"
    return await gateway.http.dispatch(connection(), Request(path, headers))


async def preparation_plan(fixture):
    gateway = fixture.gateway()
    response = await gateway.http.dispatch_webui_mutation(
        connection(local=True), "settings.nanobot.update.plan", {"extras": []},
    )
    assert response.status_code == 200, response.message
    return gateway, UpdatePlans(fixture.directory / "plans").load(response.result["plan"]["id"])


async def execution_plan(fixture):
    gateway, original = await preparation_plan(fixture)
    active = original.profiles[0].model_copy(update={"receipt": original.profiles[0].receipt.model_copy(
        update={"pid": os.getpid()},
    )})
    plan = original.model_copy(update={"id": str(uuid4()), "profiles": [active, original.profiles[1]],
                                       "stop_profiles": [active.receipt.id], "restart_profiles": [active.receipt.id]})
    directory = fixture.directory / "jobs" / plan.id
    directory.mkdir(parents=True)
    (directory / "plan.json").write_text(plan.model_dump_json())
    JobStatus(plan.id, Phase.READY, 0, False, "Staged routing fixture", int(time.time())).save(directory)
    return gateway, plan, directory


async def test_channel_mutations_validation_and_discovery_race(tmp_path, monkeypatch):
    from nanobot.update_channel import UpdateChannelRequest, read_update_channel

    # Channel mutation validates untrusted payloads.
    invalid_payloads = [
        {"channel": "preview"},
        {"channel": "beta", "revision": 0},
        {"channel": "preview", "revision": True},
        {"channel": "preview", "revision": 0, "url": "https://other.example"},
    ]
    for idx, payload in enumerate(invalid_payloads):
        with _gateway_env(tmp_path / f"invalid_{idx}", monkeypatch, preparation=True) as fixture:
            gateway = fixture.gateway()
            response = await gateway.http.dispatch_webui_mutation(connection(local=True), CHANNEL, payload)
            assert response.status_code == 400, f"payload={payload!r}"

    # Channel mutation preserves authority, increments revision, and invalidates prior reviews.
    with _gateway_env(tmp_path / "authority", monkeypatch, preparation=True) as fixture:
        gateway, plan = await preparation_plan(fixture)
        response = await fetch(gateway, "/api/settings/nanobot-update/channel")
        assert response.status_code == 405
        response = await gateway.http.dispatch_webui_mutation(connection(), CHANNEL, {"channel": "preview", "revision": 0})
        assert response.status_code == 403
        assert read_update_channel().revision == 0
        response = await gateway.http.dispatch_webui_mutation(connection(local=True), CHANNEL, {"channel": "preview", "revision": 0})
        assert response.status_code == 200, response.message
        assert response.result == {"channel": "preview", "revision": 1}
        assert "webui.update-channels.v1" in webui_contract()["capabilities"]
        reviewed = await fetch(gateway, READ + "?id=" + plan.id)
        assert json.loads(reviewed.body)["plan"]["validity"] == "channel_changed"
        prepared = await gateway.http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": plan.id})
        assert prepared.status_code == 409
        assert not (fixture.directory / "jobs" / plan.id / "status.json").exists()
        assert (await gateway.http.dispatch_webui_mutation(
            connection(local=True), CHANNEL, {"channel": "stable", "revision": 0},
        )).status_code == 409
        assert (await fixture.gateway("native").http.dispatch_webui_mutation(
            connection(local=True), CHANNEL, {"channel": "stable", "revision": 1},
        )).status_code == 409

    # Review uses saved channel and rejects a concurrent channel change during discovery.
    with _gateway_env(tmp_path / "race", monkeypatch, preparation=True) as fixture:
        gateway, stable = await preparation_plan(fixture)
        service = update_service.UpdateJobService()
        service.change_channel(UpdateChannelRequest(channel="preview", revision=0))
        observed = []
        race = False

        class Feed:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *_):
                pass

            async def latest(self, channel):
                observed.append(channel)
                if race:
                    service.change_channel(UpdateChannelRequest(channel="stable", revision=1))
                return stable.target

        fixture.mp.setattr(update_plan, "ReleaseFeed", lambda _: Feed())
        response = await gateway.http.dispatch_webui_mutation(connection(local=True), "settings.nanobot.update.plan", {"extras": []})
        assert response.status_code == 200
        saved = UpdatePlans(fixture.directory / "plans").load(response.result["plan"]["id"])
        assert (saved.channel, saved.channel_revision) == ("preview", 1)
        race = True
        response = await gateway.http.dispatch_webui_mutation(connection(local=True), "settings.nanobot.update.plan", {"extras": []})
        assert response.status_code == 409
        assert observed == ["preview", "preview"]
        assert not (fixture.directory / "jobs").exists()


async def test_execution_consent_cancellation_and_authority_guards(tmp_path, monkeypatch):
    # Execution consent survives a cancelled response and duplicate requests; shutdown does not block on updater.
    with _gateway_env(tmp_path / "consent", monkeypatch, preparation=True) as fixture:
        gateway, plan, directory = await execution_plan(fixture)
        entered, release = threading.Event(), threading.Event()
        launches = []
        children = []
        confirmation = ExecutionConfirmation(uuid4().hex, plan.id, "a" * 64, plan.created_at, plan.expires_at)

        def launch(path, *, once):
            assert path == directory and once
            launches.append(plan.id)
            confirmation.save(path)
            JobStatus(plan.id, Phase.CHECKING, 0, False, "Controlled launch", int(time.time())).save(path)
            entered.set()
            assert release.wait(5)
            child = subprocess.Popen([sys.executable, "-I", "-c", "import sys; sys.stdin.buffer.read()"],
                                     stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            children.append(child)
            return child

        fixture.mp.setattr(update_service, "start_handoff", launch)
        payload = {"id": plan.id, "confirm_restart": True}
        operation = asyncio.create_task(gateway.http.dispatch_webui_mutation(connection(local=True), EXECUTE, payload))
        try:
            async with asyncio.timeout(5):
                while not entered.is_set():
                    await asyncio.sleep(0.001)
            operation.cancel()
            await asyncio.sleep(0)
            assert not operation.done(), "A lost requester cannot abandon a still-running launch thread"
            fresh = fixture.gateway()
            duplicate = await fresh.http.dispatch_webui_mutation(connection(local=True), EXECUTE, payload)
            assert duplicate.status_code == 200, duplicate.message
            saved = duplicate.result["job"]
            assert saved["execution_confirmation_id"] == confirmation.id
            assert saved["recorded_phase"] == "checking" and not saved["mutation_started"]
            restored = await fetch(fresh, JOB + "?id=" + plan.id)
            assert restored.headers["Cache-Control"] == "no-store"
            assert json.loads(restored.body)["job"] == saved
        finally:
            release.set()
            try:
                with pytest.raises(asyncio.CancelledError):
                    await operation
                assert gateway.http.settings_routes._system._update_jobs._reapers
                await asyncio.wait_for(gateway.http.settings_routes.close(), 5)
                assert children[0].poll() is None, "Gateway shutdown must not wait for its independent updater"
            finally:
                for child in children:
                    child.stdin.close()
                    assert await asyncio.to_thread(child.wait, 5) == 0
        assert launches == [plan.id]
        assert "webui.update-jobs.execute.v1" in webui_contract()["capabilities"]

    # Execution requires explicit restart consent, local authority, and non-native surface.
    with _gateway_env(tmp_path / "authority", monkeypatch, preparation=True) as fixture:
        gateway, plan, directory = await execution_plan(fixture)

        def forbidden(*args, **kwargs):
            pytest.fail("Unconfirmed or unauthorized requests cannot launch an updater")

        fixture.mp.setattr(update_service, "start_handoff", forbidden)
        assert (await fetch(gateway, JOB + "/execute")).status_code == 405
        payload = {"id": plan.id, "confirm_restart": True}
        assert (await gateway.http.dispatch_webui_mutation(connection(), EXECUTE, payload)).status_code == 403
        assert (await fixture.gateway("native").http.dispatch_webui_mutation(connection(local=True), EXECUTE, payload)).status_code == 409
        for bad in ({"id": plan.id}, {"id": plan.id, "confirm_restart": False},
                    {"id": plan.id, "confirm_restart": "true"}, {"id": plan.id, "confirm_restart": 1},
                    {**payload, "repair": True}, {**payload, "command": "pip install"}):
            result = await gateway.http.dispatch_webui_mutation(connection(local=True), EXECUTE, bad)
            assert result.status_code == 400
        assert ExecutionConfirmation.read(directory) is None

    # Execution refuses unreviewed gateway lifecycles.
    for problem in ("self_not_selected", "peer_not_selected", "no_restart"):
        with _gateway_env(tmp_path / f"lifecycle_{problem}", monkeypatch, preparation=True) as fixture:
            gateway, plan, directory = await execution_plan(fixture)
            changes = {}
            if problem == "self_not_selected":
                changes["profiles"] = [plan.profiles[0].model_copy(update={"receipt": plan.profiles[0].receipt.model_copy(
                    update={"pid": os.getpid() + 10000},
                )}), plan.profiles[1]]
            elif problem == "peer_not_selected":
                changes["profiles"] = [plan.profiles[0], plan.profiles[1].model_copy(update={"state": "running"})]
            else:
                changes["restart_profiles"] = []
            (directory / "plan.json").write_text(plan.model_copy(update=changes).model_dump_json())

            def forbidden_launch(*args, **kwargs):
                pytest.fail("Unsupported lifecycle cannot launch an updater")

            fixture.mp.setattr(update_service, "start_handoff", forbidden_launch)
            result = await gateway.http.dispatch_webui_mutation(
                connection(local=True), EXECUTE, {"id": plan.id, "confirm_restart": True},
            )
            assert result.status_code == 409, f"problem={problem}: {result.message}"
            assert ExecutionConfirmation.read(directory) is None


async def test_retry_and_handoff_settlement_routes(tmp_path, monkeypatch):
    from nanobot import update_stop

    # Retry is explicit, authorized, and repeated/old submissions only read history.
    with _gateway_env(tmp_path / "retry", monkeypatch, preparation=True) as fixture:
        gateway, plan, directory = await execution_plan(fixture)
        previous = ExecutionConfirmation(uuid4().hex, plan.id, "a" * 64, plan.created_at, plan.expires_at)
        current = ExecutionConfirmation(uuid4().hex, plan.id, "a" * 64, plan.created_at, plan.expires_at)
        previous.save(directory)
        JobStatus(plan.id, Phase.HANDOFF_FAILED, 0, False, "Stopped before mutation", int(time.time())).save(directory)
        calls = []

        def retry(path, previous_id):
            assert path == directory and previous_id == previous.id
            calls.append(previous_id)
            current.save(path)
            JobStatus(plan.id, Phase.CHECKING, 0, False, "Retry confirmed", int(time.time())).save(path)
            return None

        fixture.mp.setattr(update_service, "retry_handoff", retry)
        payload = {"id": plan.id, "previous_confirmation_id": previous.id, "confirm_restart": True}
        assert (await fetch(gateway, JOB + "/retry")).status_code == 405
        assert (await gateway.http.dispatch_webui_mutation(connection(), RETRY, payload)).status_code == 403
        assert (await fixture.gateway("native").http.dispatch_webui_mutation(connection(local=True), RETRY, payload)).status_code == 409
        for bad in ({"id": plan.id, "confirm_restart": True}, {**payload, "confirm_restart": False},
                    {**payload, "previous_confirmation_id": "bad-id"}, {**payload, "repair": True},
                    {**payload, "confirm_restart": "true"}):
            assert (await gateway.http.dispatch_webui_mutation(connection(local=True), RETRY, bad)).status_code == 400
        assert not calls
        first = await gateway.http.dispatch_webui_mutation(connection(local=True), RETRY, payload)
        assert first.status_code == 200, first.message
        assert first.result["job"]["execution_confirmation_id"] == current.id
        fresh = fixture.gateway()
        for action, body in ((RETRY, payload), (EXECUTE, {"id": plan.id, "confirm_restart": True})):
            repeated = await fresh.http.dispatch_webui_mutation(connection(local=True), action, body)
            assert repeated.status_code == 200 and repeated.result == first.result
        assert calls == [previous.id]
        assert "webui.update-jobs.retry-handoff.v1" in webui_contract()["capabilities"]

    # Busy retry returns 409 without leaking internal lease details or replacing prior confirmation.
    with _gateway_env(tmp_path / "busy_retry", monkeypatch, preparation=True) as fixture:
        gateway, plan, directory = await execution_plan(fixture)
        previous = ExecutionConfirmation(uuid4().hex, plan.id, "a" * 64, plan.created_at, plan.expires_at)
        previous.save(directory)

        def busy(*args):
            raise BlockingIOError("private lease path must not reach the response")

        fixture.mp.setattr(update_service, "retry_handoff", busy)
        response = await gateway.http.dispatch_webui_mutation(
            connection(local=True), RETRY,
            {"id": plan.id, "previous_confirmation_id": previous.id, "confirm_restart": True},
        )
        assert response.status_code == 409
        assert response.message is not None
        assert "private lease" not in response.message
        assert ExecutionConfirmation.read(directory) == previous

    # Handoff settlement route enforces local permission and reads cancelled job state.
    with _gateway_env(tmp_path / "settle_handoff", monkeypatch, preparation=True) as fixture:
        gateway, plan, directory = await execution_plan(fixture)
        previous = ExecutionConfirmation(uuid4().hex, plan.id, "a" * 64, plan.created_at, plan.expires_at)
        previous.save(directory)
        JobStatus(plan.id, Phase.HANDOFF_FAILED, 0, False, "Refused shutdown", plan.created_at).save(directory)
        calls = []

        def settle(path):
            calls.append(path)
            assert path == directory
            state = JobStatus(plan.id, Phase.CANCELLED, 0, False, "Settled fixture", plan.created_at)
            state.save(path)
            return state

        fixture.mp.setattr(update_stop, "settle_uncommitted_handoff", settle)
        assert (await gateway.http.dispatch_webui_mutation(connection(), SETTLE, {"id": plan.id})).status_code == 403
        assert calls == []
        response = await gateway.http.dispatch_webui_mutation(connection(local=True), SETTLE, {"id": plan.id})
        assert response.status_code == 200, response.message
        assert response.result["job"]["recorded_phase"] == "cancelled"
        assert response.result["job"]["execution_confirmation_id"] == previous.id
        restored = await fetch(gateway, JOB + "?id=" + plan.id)
        assert json.loads(restored.body) == response.result
        assert calls == [directory]
        assert "webui.update-jobs.settle-handoff.v1" in webui_contract()["capabilities"]


async def test_preparation_lifecycle_durability_and_revalidation_failure(tmp_path, monkeypatch):
    # Preparation is durable, idempotent, holds admission & install leases across shutdown cancellation.
    with _gateway_env(tmp_path / "durable", monkeypatch, preparation=True) as fixture:
        gateway, plan = await preparation_plan(fixture)
        entered, release = asyncio.Event(), asyncio.Event()
        validated, prepared = [], []

        async def revalidate(self, target):
            validated.append(target)

        async def stage(exact, feed):
            prepared.append(exact)
            directory = fixture.directory / "jobs" / exact.id
            JobStatus(exact.id, Phase.PREPARING, 0, False, "Preparing", int(time.time())).save(directory)
            entered.set()
            await release.wait()
            JobStatus(exact.id, Phase.READY, 0, False, "Staged fixture", int(time.time())).save(directory)
            return directory

        fixture.mp.setattr(update_service.ReleaseFeed, "revalidate", revalidate)
        fixture.mp.setattr(update_service, "prepare_job", stage)
        close = None
        try:
            response = await gateway.http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": plan.id})
            assert response.status_code == 200, response.message
            assert response.result["job"]["recorded_phase"] == "preparation_requested"
            directory = fixture.directory / "jobs" / plan.id
            assert JobStatus.read(directory).phase == Phase.PREPARATION_REQUESTED
            await asyncio.wait_for(entered.wait(), 5)
            fresh = fixture.gateway()
            duplicate = await fresh.http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": plan.id})
            assert duplicate.status_code == 200
            assert duplicate.result["job"]["recorded_phase"] == "preparing"
            restored = await fetch(fresh, JOB + "?id=" + plan.id)
            assert restored.status_code == 200
            assert restored.headers["Cache-Control"] == "no-store"
            assert (await fresh.http.dispatch_webui_mutation(connection(local=True), SETTLE, {"id": plan.id})).status_code == 409
            other = plan.model_copy(update={"id": str(uuid4())})
            UpdatePlans(fixture.directory / "plans").save(other)
            busy = await fresh.http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": other.id})
            assert busy.status_code == 409
            assert not (fixture.directory / "jobs" / other.id).exists()
            with pytest.raises(RuntimeBusyError):
                with gateway.http.settings_routes._system._admission.pause_if_idle(lambda: False):
                    pytest.fail("Preparation must be counted as runtime work")
            close = asyncio.create_task(gateway.http.settings_routes.close())
            async with asyncio.timeout(5):
                while not gateway.http.settings_routes._system._update_jobs._closing:
                    await asyncio.sleep(0.001)
            close.cancel()
            await asyncio.sleep(0)
            assert not close.done(), "Shutdown cancellation must not release a running preparation"
            with pytest.raises(InstallationBusyError):
                with installation_access(updating=True):
                    pytest.fail("Preparation lost its shared installation lease")
        finally:
            release.set()
            if close is not None:
                await asyncio.wait_for(close, 5)
            else:
                await gateway.http.settings_routes.close()
        final = await fetch(fixture.gateway(), JOB + "?id=" + plan.id)
        assert json.loads(final.body)["job"]["recorded_phase"] == "ready"
        assert validated == [plan.target] and prepared == [plan]
        assert len(fixture.requests) == 1, "The staging controller must not reselect latest"
        for name in ("approval.json", "handoff-approval.json"):
            assert not (directory / name).exists()
        assert not (fixture.directory / "stop.json").exists()
        assert "webui.update-jobs.prepare.v1" in webui_contract()["capabilities"]

    # Preparation revalidation failure is saved without leaking secrets and never retried on refresh.
    with _gateway_env(tmp_path / "revalidation_fail", monkeypatch, preparation=True) as fixture:
        gateway, plan = await preparation_plan(fixture)
        targets = []

        async def withdrawn(self, target):
            targets.append(target)
            raise ValueError("private-index-user:secret")

        async def forbidden(*args):
            pytest.fail("A withdrawn target must not reach staging")

        fixture.mp.setattr(update_service.ReleaseFeed, "revalidate", withdrawn)
        fixture.mp.setattr(update_service, "prepare_job", forbidden)
        accepted = await gateway.http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": plan.id})
        assert accepted.status_code == 200
        await gateway.http.settings_routes.close()
        duplicate = await fixture.gateway().http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": plan.id})
        assert duplicate.status_code == 200
        assert duplicate.result["job"]["recorded_phase"] == "preparation_failed"
        assert "secret" not in json.dumps(duplicate.result)
        directory = fixture.directory / "jobs" / plan.id
        assert "secret" not in (directory / "status.json").read_text()
        assert targets == [plan.target]
        assert not (directory / "request.json").exists()


async def test_preparation_authority_unexecutable_reviews_and_settlement(tmp_path, monkeypatch):
    # Application owner guides to native update and refuses preparation.
    with _gateway_env(tmp_path / "application_owner", monkeypatch, preparation=True) as fixture:
        snapshot = fixture.snapshot.model_copy(update={"owner": "application"})
        fixture.mp.setattr(update_plan, "inspect_installation", lambda: snapshot)
        gateway, plan = await preparation_plan(fixture)
        response = await fetch(gateway, READ + "?id=" + plan.id)
        reviewed = json.loads(response.body)
        assert reviewed["execution_available"] is False
        assert reviewed["plan"]["execution_blocked_reason"] == "installation_owner"
        guide = reviewed["plan"]["guide"]
        assert (guide["method"], guide["reason"]) == ("application", "application")
        assert guide["update_command"] is None
        prepared = await gateway.http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": plan.id})
        assert prepared.status_code == 409
        assert not (fixture.directory / "jobs").exists()

    # Prepare and settle mutations enforce HTTP method, local authority, non-native surface, and exact id.
    for operation in (PREPARE, SETTLE):
        with _gateway_env(tmp_path / f"auth_{operation}", monkeypatch, preparation=True) as fixture:
            gateway, plan = await preparation_plan(fixture)
            path = JOB + ("/prepare" if operation == PREPARE else "/settle")
            assert (await fetch(gateway, path)).status_code == 405
            remote = await gateway.http.dispatch_webui_mutation(connection(), operation, {"id": plan.id})
            assert remote.status_code == 403
            desktop = await fixture.gateway("native").http.dispatch_webui_mutation(connection(local=True), operation, {"id": plan.id})
            assert desktop.status_code == 409
            for payload in ({}, {"id": "../plan"}, {"id": 12}, {"id": plan.id, "target": "new-version"},
                            {"id": plan.id, "repair": True}):
                response = await gateway.http.dispatch_webui_mutation(connection(local=True), operation, payload)
                assert response.status_code == 400
            assert not (fixture.directory / "jobs").exists()

    # Preparation rejects expired, source-owned, unknown-extras, and foreign reviews before creating work.
    for problem in ("expired", "source", "unknown_extras", "foreign"):
        with _gateway_env(tmp_path / f"unexec_{problem}", monkeypatch, preparation=True) as fixture:
            gateway, plan = await preparation_plan(fixture)
            changes = {"id": str(uuid4())}
            if problem == "expired":
                changes.update(created_at=plan.created_at - 1800, expires_at=plan.expires_at - 1800)
            elif problem == "source":
                changes["installation"] = plan.installation.model_copy(update={"owner": "source"})
            elif problem == "unknown_extras":
                changes["extras"] = None
            else:
                changes["installation"] = plan.installation.model_copy(update={"environment": str(fixture.directory / "foreign")})
            invalid = plan.model_copy(update=changes)
            UpdatePlans(fixture.directory / "plans").save(invalid)
            response = await gateway.http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": invalid.id})
            assert response.status_code == 409, f"problem={problem}"
            assert not (fixture.directory / "jobs").exists()

    # Explicit settlement checks lock ownership and transitions interrupted preparation without retrying.
    for phase in (Phase.PREPARATION_REQUESTED, Phase.PREPARING):
        with _gateway_env(tmp_path / f"settle_{phase.value}", monkeypatch, preparation=True) as fixture:
            gateway, plan = await preparation_plan(fixture)
            directory = fixture.directory / "jobs" / plan.id
            directory.mkdir(parents=True)
            (directory / "plan.json").write_text(plan.model_dump_json())
            JobStatus(plan.id, phase, 0, False, "Interrupted fixture", int(time.time())).save(directory)
            if phase == Phase.PREPARING:
                PreparationProcess.create(directory, plan.installation.environment)

            async def forbidden(*args):
                pytest.fail("Reading or settling interrupted staging cannot restart it")

            fixture.mp.setattr(update_service.ReleaseFeed, "revalidate", forbidden)
            restored = await gateway.http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": plan.id})
            assert restored.result["job"]["recorded_phase"] == phase.value
            lock = "prepare-native.lock" if phase == Phase.PREPARING else "preparation-controller.lock"
            with file_access(fixture.directory / lock, exclusive=True):
                blocked = await gateway.http.dispatch_webui_mutation(connection(local=True), SETTLE, {"id": plan.id})
            assert blocked.status_code == 409
            assert JobStatus.read(directory).phase == phase
            settled = await gateway.http.dispatch_webui_mutation(connection(local=True), SETTLE, {"id": plan.id})
            assert settled.status_code == 200, settled.message
            assert settled.result["job"]["recorded_phase"] == "preparation_failed"
            if phase == Phase.PREPARING:
                assert PreparationProcess.load(directory).active is False
            assert not (directory / "request.json").exists()
            duplicate = await fixture.gateway().http.dispatch_webui_mutation(connection(local=True), PREPARE, {"id": plan.id})
            assert duplicate.result["job"]["recorded_phase"] == "preparation_failed"


async def test_review_creation_persistence_and_owner_policy(tmp_path, monkeypatch):
    # Exact review survives router recreation without reselecting latest or installing.
    with _gateway_env(tmp_path / "exact", monkeypatch) as fixture:
        gateway = fixture.gateway()
        denied = await fetch(gateway, READ + "?id=" + str(uuid4()), authorized=False)
        assert denied.status_code == 401
        denied = await fetch(gateway, CREATE)
        assert denied.status_code == 405
        response = await gateway.http.dispatch_webui_mutation(
            connection(), "settings.nanobot.update.plan", {"channel": "stable", "restart_running": True},
        )
        assert response.status_code == 200, response.message
        payload = response.result
        review = payload["plan"]
        assert payload["installation_allowed"] is False
        assert payload["execution_available"] is False
        assert (review["running_version"], review["target_version"], review["owner"]) == ("0.3.4", "0.3.5", "uv")
        assert review["extras"] == ["webui"] and review["validity"] == "current"
        assert review["guide"]["method"] == "uv"
        assert review["guide"]["host"] == review["host"]
        assert review["guide"]["environment"] == fixture.snapshot.environment
        assert [(item["reviewed_state"], item["stop"], item["restart"]) for item in review["profiles"]] == [
            ("running", True, True), ("stopped", False, False),
        ]
        assert {"records", "manager", "python", "url", "target"}.isdisjoint(review)
        saved = UpdatePlans(fixture.directory / "plans").load(review["id"])
        assert saved.stop_profiles == saved.restart_profiles == [fixture.observed[0].receipt.id]
        assert not (fixture.directory / "jobs").exists()
        assert not (fixture.directory / "stop.json").exists()
        assert fixture.requests == ["https://pypi.org/pypi/nanobot-ai/json"]

        fresh_gateway = fixture.gateway()
        restored = await fetch(fresh_gateway, READ + "?id=" + review["id"])
        assert restored.headers["Cache-Control"] == "no-store"
        assert json.loads(restored.body) == payload
        assert len(fixture.requests) == 1, "Reading an existing review must not resolve a different latest target"
        assert "webui.update-plans.v1" in webui_contract()["capabilities"]

    # Live update review requires this gateway process and preserves owner policy.
    with _gateway_env(tmp_path / "live_owner", monkeypatch) as fixture:
        running = fixture.observed[0]
        fixture.observed[0] = running.model_copy(update={"receipt": running.receipt.model_copy(update={"pid": os.getpid()})})
        gateway = fixture.gateway()
        response = await gateway.http.dispatch_webui_mutation(
            connection(local=True), "settings.nanobot.update.plan", {"restart_running": True},
        )
        payload = response.result
        assert payload["installation_allowed"] is True
        assert payload["execution_available"] is (os.name == "posix")
        assert payload["plan"]["extras"] == ["webui"]
        plan = UpdatePlans(fixture.directory / "plans").load(payload["plan"]["id"])
        assert update_plan.inline_update_blocked_reason(plan, "expired") == "review_changed"
        assert update_plan.inline_update_blocked_reason(plan.model_copy(update={"restart_profiles": []})) == (
            "external_restart" if os.name == "posix" else "installation_owner"
        )
        assert not (fixture.directory / "jobs").exists(), "Review must not prepare or install"

    # Unverified uv manager versions route to the installation owner.
    for idx, manager_version in enumerate((None, "0.11.15", "0.11.17")):
        with _gateway_env(tmp_path / f"uv_{idx}", monkeypatch) as fixture:
            snapshot = fixture.snapshot.model_copy(update={"manager_version": manager_version})
            fixture.mp.setattr(update_plan, "inspect_installation", lambda snap=snapshot: snap)
            running = fixture.observed[0]
            fixture.observed[0] = running.model_copy(update={"receipt": running.receipt.model_copy(update={"pid": os.getpid()})})
            response = await fixture.gateway().http.dispatch_webui_mutation(
                connection(local=True), "settings.nanobot.update.plan", {"restart_running": True},
            )
            assert response.status_code == 200
            payload = response.result
            assert payload["execution_available"] is False
            plan = UpdatePlans(fixture.directory / "plans").load(payload["plan"]["id"])
            assert update_plan.inline_update_blocked_reason(plan) == "installation_owner"
            assert not (fixture.directory / "jobs").exists()

    # Plan cannot invent restart ownership or replace manager extras.
    for problem in ("unknown", "supervisor", "extras"):
        with _gateway_env(tmp_path / f"ownership_{problem}", monkeypatch) as fixture:
            req_payload = {"restart_running": True}
            if problem == "unknown":
                fixture.observed[0] = fixture.observed[0].model_copy(update={"state": "unconfirmed"})
            elif problem == "supervisor":
                fixture.observed[0] = fixture.observed[0].model_copy(update={
                    "receipt": fixture.observed[0].receipt.model_copy(update={"launch_mode": "foreground"}),
                })
            else:
                req_payload["extras"] = []
            response = await fixture.gateway().http.dispatch_webui_mutation(
                connection(), "settings.nanobot.update.plan", req_payload,
            )
            if problem == "extras":
                assert response.status_code == 409
                assert not (fixture.directory / "plans").exists()
            else:
                assert response.status_code == 200
                result = response.result
                assert result["execution_available"] is False
                assert result["plan"]["execution_blocked_reason"] == (
                    "external_restart" if os.name == "posix" else "installation_owner"
                )
                assert not any(profile["restart"] for profile in result["plan"]["profiles"])


async def test_review_validity_invalidation_and_input_rejection(tmp_path, monkeypatch):
    # Review reports profile and installation changes without overwriting stored plan bytes.
    with _gateway_env(tmp_path / "drift", monkeypatch) as fixture:
        gateway = fixture.gateway()
        created = await gateway.http.dispatch_webui_mutation(connection(local=True), "settings.nanobot.update.plan", {})
        assert created.status_code == 200
        payload = created.result
        assert payload["installation_allowed"] is True
        review = payload["plan"]
        assert not any(item["stop"] or item["restart"] for item in review["profiles"])
        saved_bytes = (fixture.directory / "plans" / f"{review['id']}.json").read_bytes()
        fixture.observed[0] = fixture.observed[0].model_copy(update={
            "receipt": fixture.observed[0].receipt.model_copy(update={"run_id": uuid4().hex}),
        })
        response = await fetch(gateway, READ + "?id=" + review["id"])
        assert json.loads(response.body)["plan"]["validity"] == "profiles_changed"
        fixture.mp.setattr(update_plan, "inspect_installation", lambda: fixture.snapshot.model_copy(update={
            "installed_version": "0.3.5", "records": {"uv-receipt.toml": "c" * 64},
        }))
        response = await fetch(gateway, READ + "?id=" + review["id"])
        changed = json.loads(response.body)["plan"]
        assert changed["validity"] == "installation_changed"
        assert changed["installed_version"] == "0.3.5"
        assert (fixture.directory / "plans" / f"{review['id']}.json").read_bytes() == saved_bytes

    # Invalid client requests cannot select untrusted code or environment.
    bad_payloads = [
        {"channel": "dev"}, {"restart_running": "true"}, {"extras": ["--index-url"]},
        {"target": "https://untrusted.example/wheel"}, {"installation": "/another/tool"},
    ]
    for idx, bad_payload in enumerate(bad_payloads):
        with _gateway_env(tmp_path / f"bad_req_{idx}", monkeypatch) as fixture:
            response = await fixture.gateway().http.dispatch_webui_mutation(
                connection(), "settings.nanobot.update.plan", bad_payload,
            )
            assert response.status_code == 400, f"payload={bad_payload!r}"
            assert fixture.requests == []
            assert not (fixture.directory / "plans").exists()

    # Expired, unknown, traversal, and foreign plans return explicit results.
    with _gateway_env(tmp_path / "expiry_foreign", monkeypatch) as fixture:
        gateway = fixture.gateway()
        response = await gateway.http.dispatch_webui_mutation(connection(), "settings.nanobot.update.plan", {})
        review = response.result["plan"]
        now = time.time()
        fixture.mp.setattr(update_plan.time, "time", lambda: now + 901)
        response = await fetch(gateway, READ + "?id=" + review["id"])
        assert json.loads(response.body)["plan"]["validity"] == "expired"
        missing = await fetch(gateway, READ + "?id=" + str(uuid4()))
        assert missing.status_code == 404
        traversal = await fetch(gateway, READ + "?id=../../config")
        assert traversal.status_code == 400
        other = fixture.snapshot.model_copy(update={"environment": str(fixture.directory / "other")})
        fixture.mp.setattr(update_plan, "inspect_installation", lambda: other)
        missing = await fetch(gateway, READ + "?id=" + review["id"])
        assert missing.status_code == 404


async def test_discovery_failures_races_and_missing_interpreter(tmp_path, monkeypatch):
    # Native desktop surface and failed installation probes return 409 without leaking secrets.
    with _gateway_env(tmp_path / "desktop_fail", monkeypatch) as fixture:
        desktop = await fixture.gateway("native").http.dispatch_webui_mutation(
            connection(), "settings.nanobot.update.plan", {},
        )
        assert desktop.status_code == 409 and fixture.requests == []

        def failed_probe():
            raise ValueError("https://user:secret@index.example/private")

        fixture.mp.setattr(update_plan, "inspect_installation", failed_probe)
        failed = await fixture.gateway().http.dispatch_webui_mutation(connection(), "settings.nanobot.update.plan", {})
        assert failed.status_code == 409
        assert failed.message is not None
        assert "secret" not in failed.message
        assert not (fixture.directory / "plans").exists()

    # Environment replaced mid-discovery does not return a valid review.
    with _gateway_env(tmp_path / "replaced", monkeypatch) as fixture:
        calls = 0

        def changed_probe():
            nonlocal calls
            calls += 1
            if calls == 1:
                return fixture.snapshot
            return fixture.snapshot.model_copy(update={"installed_version": "0.3.6"})

        fixture.mp.setattr(update_plan, "inspect_installation", changed_probe)
        response = await fixture.gateway().http.dispatch_webui_mutation(
            connection(), "settings.nanobot.update.plan", {},
        )
        assert response.status_code == 409
        assert response.message == "Could not verify an update plan for this installation. No update was started."
        assert calls == 2
        assert not (fixture.directory / "jobs").exists()

    # Missing interpreter during plan read returns 409 without leaking path or deleting saved plan.
    with _gateway_env(tmp_path / "missing_python", monkeypatch) as fixture:
        gateway = fixture.gateway()
        response = await gateway.http.dispatch_webui_mutation(connection(), "settings.nanobot.update.plan", {})
        plan_id = response.result["plan"]["id"]

        def removed_python():
            raise FileNotFoundError("/private/installation/bin/python")

        fixture.mp.setattr(update_plan, "inspect_installation", removed_python)
        failed = await fetch(gateway, READ + "?id=" + plan_id)
        assert failed.status_code == 409
        assert b"/private/installation" not in failed.body
        assert (fixture.directory / "plans" / f"{plan_id}.json").exists()


async def test_job_reads_durability_sanitization_and_rejection(tmp_path, monkeypatch):
    # Job reads survive refresh, plan expiry, active update lock, and unavailable installation.
    with _gateway_env(tmp_path / "durable_read", monkeypatch) as fixture:
        gateway = fixture.gateway()
        response = await gateway.http.dispatch_webui_mutation(connection(), "settings.nanobot.update.plan", {})
        plan_id = response.result["plan"]["id"]
        plan = UpdatePlans(fixture.directory / "plans").load(plan_id)
        directory = fixture.directory / "jobs" / plan_id
        directory.mkdir(parents=True)
        (directory / "plan.json").write_text(plan.model_dump_json())
        JobStatus(plan_id, Phase.PREPARING, 0, False, "private diagnostic", plan.created_at).save(directory)
        fixture.mp.setattr(sys, "prefix", fixture.snapshot.environment)

        def unavailable_probe():
            pytest.fail("Reading a saved job must not launch the changing installation")

        fixture.mp.setattr(update_plan, "inspect_installation", unavailable_probe)
        response = await fetch(gateway, JOB + "?id=" + plan_id, authorized=False)
        assert response.status_code == 401
        response = await fetch(gateway, JOB + "?id=" + plan_id)
        assert response.status_code == 200
        job = json.loads(response.body)["job"]
        recovery = job.pop("recovery_command")
        assert plan.id in recovery and recovery.endswith(" --repair")
        assert "recover.py" in recovery
        assert job == {
            "id": plan_id, "installation_id": fixture.snapshot.installation_id,
            "host": platform.node(), "previous_version": "0.3.4",
            "target_version": "0.3.5", "channel": "stable", "recorded_phase": "preparing",
            "attempt": 0, "mutation_started": False, "updated_at": plan.created_at,
            "execution_confirmation_id": None,
            "running_version": nanobot.__version__,
            "recovery_active": False,
            "service_restored": False,
            "automatic_recovery": False,
        }
        assert not (directory / "request.json").exists(), "An early journal must not require committed staging"
        assert "webui.update-jobs.read.v1" in webui_contract()["capabilities"]

        fixture.mp.setattr(update_plan.time, "time", lambda: plan.expires_at + 1)
        JobStatus(plan_id, Phase.FAILED, 1, True, "https://user:secret@private.example", plan.expires_at).save(directory)
        pending = pending_update_path()
        pending.parent.mkdir(parents=True)
        pending.write_text("interrupted update")
        with installation_access(updating=True):
            response = await fetch(fixture.gateway(), JOB + "?id=" + plan_id)
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == "no-store"
        job = json.loads(response.body)["job"]
        assert job["recorded_phase"] == "failed" and job["mutation_started"] is True
        assert job["attempt"] == 1 and job["updated_at"] == plan.expires_at
        assert b"secret" not in response.body
        assert job.pop("recovery_command") == recovery
        assert "private account" not in json.dumps(job)
        assert {"message", "running", "can_retry", "python", "url", "profiles"}.isdisjoint(job)
        assert len(fixture.requests) == 1
        assert not (directory / "approval.json").exists()

        JobStatus(plan_id, Phase.RESTORED, 2, True, "Private recovery detail", plan.expires_at).save(directory)
        response = await fetch(fixture.gateway(), JOB + "?id=" + plan_id)
        job = json.loads(response.body)["job"]
        assert job["recorded_phase"] == "failed" and job["service_restored"] is True
        assert b"Private recovery detail" not in response.body

    # Job reads reject invalid queries, missing, corrupt, foreign, and native-surface requests.
    with _gateway_env(tmp_path / "reject_read", monkeypatch) as fixture:
        gateway = fixture.gateway()
        response = await gateway.http.dispatch_webui_mutation(connection(), "settings.nanobot.update.plan", {})
        plan_id = response.result["plan"]["id"]
        plan = UpdatePlans(fixture.directory / "plans").load(plan_id)
        fixture.mp.setattr(sys, "prefix", fixture.snapshot.environment)
        for query in ("", "?id=../../config", "?id=not-a-uuid"):
            assert (await fetch(gateway, JOB + query)).status_code == 400
        assert (await fetch(gateway, JOB + "?id=" + plan_id)).status_code == 404
        directory = fixture.directory / "jobs" / plan_id
        directory.mkdir(parents=True)
        (directory / "plan.json").write_text(plan.model_dump_json())
        (directory / "status.json").write_text('{"private":"secret"}')
        response = await fetch(gateway, JOB + "?id=" + plan_id)
        assert response.status_code == 409 and b"secret" not in response.body
        assert response.headers["Cache-Control"] == "no-store"
        JobStatus(plan_id, Phase.READY, 0, False, "Prepared", plan.created_at).save(directory)
        foreign = plan.model_copy(update={"installation": fixture.snapshot.model_copy(
            update={"environment": str(fixture.directory / "another installation")},
        )})
        (directory / "plan.json").write_text(foreign.model_dump_json())
        assert (await fetch(gateway, JOB + "?id=" + plan_id)).status_code == 409
        (directory / "plan.json").write_text(plan.model_dump_json())
        assert (await fetch(fixture.gateway("native"), JOB + "?id=" + plan_id)).status_code == 409
        fixture.mp.setattr(sys, "prefix", str(fixture.directory / "another installation"))
        assert (await fetch(gateway, JOB + "?id=" + plan_id)).status_code == 404


async def test_cancelled_request_keeps_probe_lease_until_native_work_exits(tmp_path, monkeypatch):
    for reading in (False, True):
        with _gateway_env(tmp_path / f"cancel_{reading}", monkeypatch) as fixture:
            entered, release = threading.Event(), threading.Event()

            def native_probe(ent=entered, rel=release, snap=fixture.snapshot):
                ent.set()
                assert rel.wait(5), "The test did not settle its native probe"
                return snap

            fixture.mp.setattr(update_plan, "inspect_installation", native_probe)
            task = asyncio.create_task(
                update_plan.read_release_plan(str(uuid4())) if reading
                else update_plan.preview_release_update("stable"),
            )
            try:
                assert await asyncio.to_thread(entered.wait, 5)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                with pytest.raises(InstallationBusyError):
                    with installation_access(updating=True):
                        pytest.fail("Native inspection outlived its installation lease")
                assert fixture.requests == []
            finally:
                release.set()
                async with asyncio.timeout(5):
                    while True:
                        try:
                            with installation_access(updating=True):
                                break
                        except InstallationBusyError:
                            await asyncio.sleep(0.01)
