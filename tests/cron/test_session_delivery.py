import pytest

from nanobot.cron.session_delivery import origin_delivery_context
from nanobot.cron.types import CronJob, CronPayload


def test_origin_delivery_context_uses_explicit_origin_fields() -> None:
    metadata = {
        "context_chat_id": "456",
        "parent_channel_id": "456",
        "thread_id": "777",
    }
    job = CronJob(
        id="thread-check",
        name="Thread check",
        payload=CronPayload(
            message="check",
            session_key="discord:456:thread:777",
            origin_channel="discord",
            origin_chat_id="777",
            origin_metadata=metadata,
        ),
    )

    channel, chat_id, returned_metadata = origin_delivery_context(job)

    assert channel == "discord"
    assert chat_id == "777"
    assert returned_metadata == metadata
    assert returned_metadata is not metadata


def test_origin_delivery_context_rejects_missing_origin_fields() -> None:
    job = CronJob(
        id="old-bound",
        name="Old bound job",
        payload=CronPayload(
            message="check",
            session_key="websocket:chat-1",
        ),
    )

    with pytest.raises(ValueError, match="missing origin delivery context"):
        origin_delivery_context(job)


def test_origin_delivery_context_sanitizes_turn_scoped_webui_metadata(tmp_path) -> None:
    from nanobot.cron.service import CronService
    from nanobot.cron.types import CronSchedule

    poisoned = {
        "webui": True,
        "_history_generation": "gen-1",
        "workspace_scope": {"project_path": str(tmp_path), "access_mode": "full"},
        "_webui_recovery_id": "rec-1",
        "goal_requested": True,
        "_hidden_history": {"kind": "internal_continuation"},
        "_model_options": {"thinking": "high"},
        "message_id": "msg-1",
        "session_mentions": ["@other"],
        "_local_media": ["/tmp/a.png"],
        "_internal_continuation": True,
        "_skip_user_persist": True,
    }

    service = CronService(tmp_path / "cron" / "jobs.json")
    job = service.add_job(
        name="Clean WebUI cron",
        schedule=CronSchedule(kind="every", every_ms=60_000),
        message="check",
        session_key="websocket:chat-1",
        origin_channel="websocket",
        origin_chat_id="chat-1",
        origin_metadata=poisoned,
    )
    assert job.payload.origin_metadata == {"webui": True}

    # Pre-existing jobs loaded directly with poisoned origin_metadata are also sanitized on delivery.
    raw_job = CronJob(
        id="legacy-poisoned",
        name="Poisoned",
        payload=CronPayload(
            message="check",
            session_key="websocket:chat-1",
            origin_channel="websocket",
            origin_chat_id="chat-1",
            origin_metadata=dict(poisoned),
        ),
    )
    channel, chat_id, returned_metadata = origin_delivery_context(raw_job)
    assert (channel, chat_id) == ("websocket", "chat-1")
    assert returned_metadata == {"webui": True}


@pytest.mark.asyncio
async def test_bound_webui_cron_uses_new_generation_and_preserves_restricted_scope(tmp_path) -> None:
    from unittest.mock import AsyncMock, MagicMock

    from agent.session_helpers import make_agent_loop

    from nanobot.agent.turn_delivery import TurnDeliveryFactory
    from nanobot.bus.queue import MessageBus
    from nanobot.cron.bound_runner import run_bound_cron_job
    from nanobot.cron.service import CronService
    from nanobot.cron.types import CronSchedule
    from nanobot.providers.base import GenerationSettings, LLMResponse
    from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY
    from nanobot.session.display_history import HISTORY_GENERATION_METADATA_KEY
    from nanobot.session.webui_turns import WebuiTurnCoordinator, WebuiTurnRoutePolicy

    bus = MessageBus()
    provider = MagicMock(aclose=AsyncMock())
    provider.get_default_model.return_value = "test-model"
    provider.generation = GenerationSettings()
    provider.chat_stream_with_retry = AsyncMock(return_value=LLMResponse(content="Cron reply."))
    loop = make_agent_loop(
        bus=bus, provider=provider, workspace=tmp_path, model="test-model",
    )
    loop.turn_delivery_factory = TurnDeliveryFactory(bus, WebuiTurnRoutePolicy(loop.sessions))
    coordinator = WebuiTurnCoordinator(bus, loop.sessions)
    cron = CronService(tmp_path / "cron" / "jobs.json")
    key = "websocket:chat-1"
    try:
        # 1. Start session with gen-1 and "full" workspace scope; create cron from that turn's metadata.
        first = await loop.sessions.state.get(key)
        gen1 = first.generation
        await loop.sessions.state.update_metadata(key, {
            "webui": True,
            WORKSPACE_SCOPE_METADATA_KEY: {"project_path": str(tmp_path.resolve()), "access_mode": "full"},
        })
        job = cron.add_job(
            name="Check status",
            schedule=CronSchedule(kind="every", every_ms=60_000),
            message="check status",
            session_key=key,
            origin_channel="websocket",
            origin_chat_id="chat-1",
            origin_metadata={
                "webui": True,
                HISTORY_GENERATION_METADATA_KEY: gen1,
                WORKSPACE_SCOPE_METADATA_KEY: {"project_path": str(tmp_path.resolve()), "access_mode": "full"},
            },
        )

        # 2. Rotate session (/new -> reset) and restrict workspace_scope to "restricted".
        await loop.sessions.state.reset(key)
        await loop.sessions.state.update_metadata(key, {
            WORKSPACE_SCOPE_METADATA_KEY: {"project_path": str(tmp_path.resolve()), "access_mode": "restricted"},
        })
        rotated = await loop.sessions.state.read_header(key)
        assert rotated is not None and rotated.generation != gen1
        gen2 = rotated.generation

        # 3. Fire the pre-existing cron job.
        with coordinator.connected():
            result = await run_bound_cron_job(job, agent=loop, cron=cron)

        assert result.error is None
        assert result.response == "Cron reply."
        outbound = [bus.outbound.get_nowait() for _ in range(bus.outbound.qsize())]
        reply = next(msg for msg in outbound if msg.content == "Cron reply.")
        assert reply.metadata.get(HISTORY_GENERATION_METADATA_KEY) == gen2
        after = await loop.sessions.state.read_header(key)
        assert after is not None
        assert after.metadata[WORKSPACE_SCOPE_METADATA_KEY]["access_mode"] == "restricted"
    finally:
        await loop.aclose()
