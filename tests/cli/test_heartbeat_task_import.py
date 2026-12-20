"""A legacy workspace gets one independent, ordinary scheduled background check."""

import json
from uuid import NAMESPACE_URL, uuid5

import pytest
from agent.session_helpers import run_cron_job

from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.events import INBOUND_META_MESSAGE_SOURCE, InboundMessage
from nanobot.bus.queue import MessageBus
from nanobot.cli.legacy_heartbeat import import_heartbeat_task
from nanobot.config.loader import load_config_for_setup, save_config
from nanobot.config.schema import Config
from nanobot.cron.service import CronService
from nanobot.cron.session_turns import is_bound_cron_job
from nanobot.cron.types import CronJob, CronPayload, CronRunRecord, CronSchedule
from nanobot.session.manager import SessionManager
from nanobot.session.webui_turns import WebuiTurnRoutePolicy


@pytest.fixture
async def workspace(tmp_path):
    config = Config()
    config.agents.defaults.workspace = str(tmp_path / "workspace")
    config.tools.restrict_to_workspace = True
    config.workspace_path.mkdir()
    sessions = SessionManager(config.workspace_path)
    try:
        yield config, tmp_path / "config.json", sessions
    finally:
        await sessions.state.aclose()


def service(config):
    return CronService(config.workspace_path / "cron/jobs.json")


def legacy_job(*, enabled=True):
    return CronJob(
        id="heartbeat", name="heartbeat", enabled=enabled, payload=CronPayload(kind="system_event"),
        schedule=CronSchedule(kind="every", every_ms=5_000),
    )


@pytest.mark.parametrize("filename", ["HEARTBEAT.md", "heartbeat.md"])
async def test_import_preserves_history_offline_edits_and_user_control(workspace, filename):
    config, path, sessions = workspace
    source = config.workspace_path / filename
    tasks = "## Active Tasks\n\n### CI\n- Check the build and summarize failures.\n"
    content = f"# Checks\n<!-- guidance -->\n{tasks}## Completed\n- Old task\n"
    source.write_text(content, encoding="utf-8")
    cron = service(config)
    old = cron.register_system_job(legacy_job())
    old.state.run_history.append(CronRunRecord(run_at_ms=100, status="ok"))
    cron._save_store()
    other = cron.add_job(
        "heartbeat", CronSchedule(kind="every", every_ms=60_000), "Keep me",
        session_key="telegram:existing", origin_channel="telegram", origin_chat_id="existing",
    )
    await import_heartbeat_task(config, path, cron, sessions)
    assert cron.get_job("heartbeat") is None
    assert cron.get_job(other.id) == other
    job, = [j for j in cron.list_jobs(include_disabled=True) if j.id != other.id]
    assert is_bound_cron_job(job) and job.enabled
    assert job.schedule == CronSchedule(kind="every", every_ms=1_800_000)
    assert job.state.next_run_at_ms is not None
    assert job.payload.message == tasks
    assert job.payload.origin_channel == "websocket"
    assert job.payload.session_key == f"websocket:{job.payload.origin_chat_id}"
    assert job.state.run_history[0].session_key == "heartbeat"
    scope = {"project_path": str(config.workspace_path.resolve()), "access_mode": "restricted"}
    assert job.payload.origin_metadata == {"webui": True, "workspace_scope": scope}
    header = await sessions.state.read_metadata(job.payload.session_key)
    assert header["metadata"]["workspace_scope"] == scope
    assert source.read_text(encoding="utf-8") == content

    cron.update_job(job.id, name="Edited", message="Check tests", schedule=CronSchedule(kind="every", every_ms=3_600_000))
    cron.enable_job(job.id, False)
    source.write_text("- Must not replace edits", encoding="utf-8")
    restarted = service(config)
    await import_heartbeat_task(config, path, restarted, sessions)
    saved = restarted.get_job(job.id)
    assert saved.name == "Edited" and saved.payload.message == "Check tests"
    assert not saved.enabled and saved.schedule.every_ms == 3_600_000
    assert restarted.enable_job(job.id, True).enabled
    assert restarted.remove_job(job.id) == "removed"
    after_delete = service(config)
    await import_heartbeat_task(config, path, after_delete, sessions)
    assert after_delete.list_jobs(include_disabled=True) == [other]
    assert len(await sessions.state.list_sessions()) == 1


async def test_first_report_routes_to_webui_before_any_user_turn(workspace):
    config, path, sessions = workspace
    (config.workspace_path / "HEARTBEAT.md").write_text("- Check CI", encoding="utf-8")
    cron = service(config)
    await import_heartbeat_task(config, path, cron, sessions)
    job, = cron.list_jobs()
    parent = await sessions.state.read_replay(job.payload.session_key)
    source = {"kind": "cron", "label": job.name}
    notice = InboundMessage(
        channel="system", sender_id="subagent", content="Build failed",
        chat_id=f"{job.payload.origin_channel}:{job.payload.origin_chat_id}",
        session_key_override=parent.key, session_generation=parent.generation, require_existing_session=True,
        metadata={"injected_event": "subagent_result", INBOUND_META_MESSAGE_SOURCE: source},
    )
    policy = WebuiTurnRoutePolicy(sessions)
    delivery = TurnDeliveryFactory(MessageBus(), route_policy=policy, route_admission=policy.admit).create(
        notice, parent.key, enable_stream=True,
    )
    await delivery.bind_session_generation(parent.generation)
    assert delivery.route.publish_lifecycle and delivery.route.turn_id
    assert delivery.streaming
    assert delivery.route.chat_id == job.payload.origin_chat_id
    assert delivery.route.metadata[INBOUND_META_MESSAGE_SOURCE] == source


@pytest.mark.parametrize("content", [
    "", "# Heartbeat Tasks\n<!--\nexample\n-->\n## Active Tasks\n<!-- Add tasks here -->\n",
    "## Active Tasks\n\n## Completed\n- Finished\n", "## Notes\nNot a task\n",
])
async def test_empty_or_inactive_source_stays_paused(workspace, content):
    config, path, sessions = workspace
    (config.workspace_path / "HEARTBEAT.md").write_text(content, encoding="utf-8")
    cron = service(config)
    await import_heartbeat_task(config, path, cron, sessions)
    assert cron.list_jobs() == []
    job, = cron.list_jobs(include_disabled=True)
    assert not job.enabled and job.state.next_run_at_ms is None
    assert job.payload.message == (content or "Add instructions before enabling this imported task.")


@pytest.mark.parametrize("gateway, env, expected", [
    (None, "false", False),
    ([], None, True),
    ({"heartbeat": None}, None, True),
    ({"heartbeat": "old"}, "off", False),
    ({"heartbeat": {"enabled": None}}, "false", False),
    ({"heartbeat": {"enabled": None}}, None, True),
    ({"heartbeat": {"enabled": False}}, "true", False),
    ({"heartbeat": {"enabled": True}}, "false", True),
])
async def test_legacy_enabled_falls_back_to_env_then_default(workspace, monkeypatch, gateway, env, expected):
    config, path, sessions = workspace
    variable = "NANOBOT_GATEWAY__HEARTBEAT__ENABLED"
    if env is None:
        monkeypatch.delenv(variable, raising=False)
    else:
        monkeypatch.setenv(variable, env)
    path.write_text(json.dumps({"gateway": gateway}), encoding="utf-8")
    (config.workspace_path / "HEARTBEAT.md").write_text("- Check CI", encoding="utf-8")
    cron = service(config)
    await import_heartbeat_task(config, path, cron, sessions)
    job, = cron.list_jobs(include_disabled=True)
    assert job.enabled is expected


@pytest.mark.parametrize("opt_out", ["config", "job", "env"])
async def test_disabled_source_is_an_ordinary_paused_job(workspace, opt_out, monkeypatch):
    config, path, sessions = workspace
    cron = service(config)
    if opt_out == "config":
        path.write_text(json.dumps({"gateway": {"heartbeat": {"enabled": False, "intervalS": 5}}}), encoding="utf-8")
        # WebUI setup can save the profile before starting the gateway.
        profile, _ = load_config_for_setup(path)
        assert "heartbeat" not in profile.gateway.model_dump()
        save_config(profile, path)
    elif opt_out == "job":
        cron.register_system_job(legacy_job(enabled=False))
    else:
        monkeypatch.setenv("NANOBOT_GATEWAY__HEARTBEAT__ENABLED", "false")
    (config.workspace_path / "HEARTBEAT.md").write_text("- Check tests", encoding="utf-8")
    await import_heartbeat_task(config, path, cron, sessions)
    job, = cron.list_jobs(include_disabled=True)
    assert not job.enabled and job.schedule.every_ms == 1_800_000
    assert job.payload.message == "- Check tests"
    assert cron.enable_job(job.id, True).enabled


async def test_absent_source_retires_only_system_job_and_never_imports_later_files(workspace):
    config, path, sessions = workspace
    cron = service(config)
    cron.register_system_job(legacy_job())
    await import_heartbeat_task(config, path, cron, sessions)
    (config.workspace_path / "HEARTBEAT.md").write_text("- Do not schedule", encoding="utf-8")
    restarted = service(config)
    await import_heartbeat_task(config, path, restarted, sessions)
    assert restarted.list_jobs(include_disabled=True) == []
    assert await sessions.state.list_sessions() == []


@pytest.mark.parametrize("after_replace", [False, True])
async def test_failed_commit_is_retryable_without_duplicate_jobs_or_topics(workspace, monkeypatch, after_replace):
    config, path, sessions = workspace
    (config.workspace_path / "HEARTBEAT.md").write_text("- Check CI", encoding="utf-8")
    cron = service(config)
    cron.register_system_job(legacy_job())
    write = cron._write_store

    def fail(store):
        if after_replace:
            write(store)
        raise OSError("disk unavailable")

    monkeypatch.setattr(cron, "_write_store", fail)
    with pytest.raises(OSError, match="disk unavailable"):
        await import_heartbeat_task(config, path, cron, sessions)
    topic, = await sessions.state.list_sessions()
    restarted = service(config)
    await import_heartbeat_task(config, path, restarted, sessions)
    job, = restarted.list_jobs(include_disabled=True)
    assert job.enabled and job.payload.message == "- Check CI"
    assert job.payload.session_key == topic["key"]
    assert (await sessions.state.read_metadata(topic["key"]))["metadata"]["webui"] is True
    assert len(await sessions.state.list_sessions()) == 1


@pytest.mark.parametrize("conflict", ["job", "chat", "non_webui", "unmarked"])
async def test_import_does_not_overwrite_existing_job_or_chat(workspace, conflict):
    config, path, sessions = workspace
    (config.workspace_path / "HEARTBEAT.md").write_text("- Check CI", encoding="utf-8")
    chat_id = str(uuid5(NAMESPACE_URL, f"nanobot:heartbeat-import:{config.workspace_path.resolve()}"))
    cron = service(config)
    if conflict != "job":
        key = f"websocket:{chat_id}"
        metadata = {"title": "Existing"} if conflict == "chat" else {
            "title": "Imported Heartbeat", "webui": False,
            "workspace_scope": {"project_path": str(config.workspace_path.resolve()), "access_mode": "restricted"},
        }
        if conflict == "unmarked":
            del metadata["webui"]
        await sessions.state.open_with_metadata(key, metadata)
        before = await sessions.state.read_metadata(key)
        with pytest.raises(ValueError, match="unrelated WebUI chat"):
            await import_heartbeat_task(config, path, cron, sessions)
        assert await sessions.state.read_metadata(key) == before
        assert cron.list_jobs(include_disabled=True) == []
        return
    existing = CronJob(
        id=f"import-{chat_id[:8]}", name="Keep", schedule=CronSchedule(kind="every", every_ms=60_000),
        payload=CronPayload(message="Existing", session_key="websocket:a", origin_chat_id="a", origin_channel="websocket"),
    )
    cron.store_path.parent.mkdir()
    cron.store_path.write_text(json.dumps({"jobs": [existing.to_store_dict()]}), encoding="utf-8")
    with pytest.raises(ValueError, match="overwrite"):
        await import_heartbeat_task(config, path, cron, sessions)
    assert cron.list_jobs() == [existing]


async def test_restricted_workspace_rejects_external_symlink(workspace, tmp_path):
    config, path, sessions = workspace
    outside = tmp_path / "outside.md"
    outside.write_text("outside", encoding="utf-8")
    (config.workspace_path / "HEARTBEAT.md").symlink_to(outside)
    cron = service(config)
    with pytest.raises(ValueError, match="outside the restricted workspace"):
        await import_heartbeat_task(config, path, cron, sessions)
    assert cron.list_jobs(include_disabled=True) == []


async def test_ambiguous_sources_stop_import_without_losing_either(workspace):
    config, path, sessions = workspace
    upper = config.workspace_path / "HEARTBEAT.md"
    lower = config.workspace_path / "heartbeat.md"
    upper.write_text("- First task", encoding="utf-8")
    lower.write_text("- Second task", encoding="utf-8")
    if upper.samefile(lower):
        pytest.skip("case-insensitive filesystem has only one source")
    cron = service(config)
    with pytest.raises(ValueError, match="Both HEARTBEAT.md and heartbeat.md"):
        await import_heartbeat_task(config, path, cron, sessions)
    assert upper.read_text(encoding="utf-8") == "- First task"
    assert lower.read_text(encoding="utf-8") == "- Second task"
    lower.unlink()
    await import_heartbeat_task(config, path, cron, sessions)
    job, = cron.list_jobs()
    assert job.payload.message == "- First task"


@pytest.mark.parametrize("enabled", [True, False])
async def test_failed_heartbeat_import_does_not_block_cron_and_retries_on_restart(workspace, enabled):
    from nanobot.cli.legacy_heartbeat import try_import_heartbeat_task

    config, path, sessions = workspace
    source = config.workspace_path / "HEARTBEAT.md"
    source.write_bytes(b"## Active Tasks\n- \xff")
    cron = service(config)
    old = cron.register_system_job(legacy_job(enabled=enabled))
    old.state.run_history.append(CronRunRecord(run_at_ms=100, status="ok"))
    cron._save_store()
    other = cron.add_job(
        "heartbeat", CronSchedule(kind="every", every_ms=60_000), "Ordinary task",
        session_key="telegram:existing", origin_channel="telegram", origin_chat_id="existing",
    )
    calls = []

    async def run(job):
        calls.append(job.id)

    cron.on_job = run
    await try_import_heartbeat_task(config, path, cron, sessions)
    await cron.start()
    try:
        assert source.read_bytes() == b"## Active Tasks\n- \xff"
        assert cron.status()["next_wake_at_ms"] == cron.get_job(other.id).state.next_run_at_ms
        assert not await run_cron_job(cron, "heartbeat", force=True)
        assert await run_cron_job(cron, other.id)
        assert calls == [other.id]
    finally:
        cron.stop()

    source.write_text("- Retry me", encoding="utf-8")
    restarted = service(config)
    await try_import_heartbeat_task(config, path, restarted, sessions)
    assert restarted.get_job("heartbeat") is None
    imported, = [j for j in restarted.list_jobs(include_disabled=True) if j.id != other.id]
    assert imported.payload.message == "- Retry me" and imported.enabled == enabled
    assert imported.state.run_history[0].run_at_ms == 100
    assert restarted.get_job(other.id).state.last_status == "ok"


@pytest.mark.parametrize("key, value", [
    ("nanobot_gateway__heartbeat__enabled", "off"),
    ("NANOBOT_GATEWAY__HEARTBEAT", '{"enabled":false}'),
    ("NANOBOT_GATEWAY", '{"heartbeat":{"enabled":false}}'),
])
async def test_import_preserves_nested_environment_opt_out(workspace, monkeypatch, key, value):
    config, path, sessions = workspace
    monkeypatch.setenv(key, value)
    (config.workspace_path / "HEARTBEAT.md").write_text("Check CI", encoding="utf-8")
    cron = service(config)
    await import_heartbeat_task(config, path, cron, sessions)
    job, = cron.list_jobs(include_disabled=True)
    assert not job.enabled


async def test_import_retries_unavailable_link_target(workspace):
    config, path, sessions = workspace
    target = config.workspace_path / "checks.md"
    (config.workspace_path / "HEARTBEAT.md").symlink_to(target)
    with pytest.raises(FileNotFoundError):
        await import_heartbeat_task(config, path, service(config), sessions)
    target.write_text("Check CI", encoding="utf-8")
    restarted = service(config)
    await import_heartbeat_task(config, path, restarted, sessions)
    job, = restarted.list_jobs()
    assert job.payload.message == "Check CI"
