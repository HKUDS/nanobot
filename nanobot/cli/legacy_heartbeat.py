"""One-time conversion of retired Heartbeat instructions to a session-bound cron job."""

import re
import time
from collections.abc import Mapping
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

from loguru import logger
from pydantic import BaseModel, TypeAdapter
from pydantic_settings import BaseSettings

from nanobot.config.loader import read_legacy_heartbeat_enabled
from nanobot.config.schema import Config
from nanobot.cron.service import CronService
from nanobot.cron.types import CronJob, CronPayload, CronSchedule
from nanobot.security.workspace_access import WORKSPACE_SCOPE_METADATA_KEY, default_workspace_scope
from nanobot.session.manager import SessionManager
from nanobot.webui.session_identity import webui_session_key

_IMPORT_KEY = "heartbeat-to-scheduled-task-v1"


class _LegacyGateway(BaseModel):
    heartbeat: dict[str, object] = {}


class _LegacyEnvironment(BaseSettings):
    model_config = Config.model_config
    gateway: _LegacyGateway = _LegacyGateway()


def _legacy_enabled(config_path: Path) -> bool:
    """Read the retired opt-out only at import, not as a runtime setting."""
    enabled = read_legacy_heartbeat_enabled(config_path)
    if enabled is None:
        enabled = _LegacyEnvironment().gateway.heartbeat.get("enabled", True)
    return TypeAdapter(bool).validate_python(enabled)


def _active_instructions(content: str) -> str | None:
    # Exclude template guidance and completed/notes sections from the actual
    # prompt. Older free-form checklists need not have section headings.
    visible = re.sub(r"<!--.*?(?:-->|\Z)", "", content, flags=re.DOTALL)
    sections = re.split(r"(?m)(?=^[ \t]*##(?!#))", visible)
    if len(sections) > 1:
        visible = "".join(section for section in sections if re.match(r"\s*##\s*active tasks", section, re.I))
    if any(line.strip() and not line.lstrip().startswith("#") for line in visible.splitlines()):
        return visible
    return None


async def try_import_heartbeat_task(
    config: Config, config_path: Path, cron: CronService, sessions: SessionManager,
) -> None:
    """A failed optional import must not prevent other gateway services from starting."""
    try:
        await import_heartbeat_task(config, config_path, cron, sessions)
    except Exception as exc:
        # Keep the old opt-out and run history for retry without running the legacy job.
        cron.suspend_system_job("heartbeat")
        logger.warning(
            "Heartbeat import failed ({}). Continuing startup; retrying on next gateway start.", exc,
        )


async def import_heartbeat_task(
    config: Config, config_path: Path, cron: CronService, sessions: SessionManager,
) -> None:
    """Import once before scheduling, preserving the original files and subsequent job edits."""
    if cron.has_completed_import(_IMPORT_KEY):
        return
    workspace = config.workspace_path.resolve()
    sources: list[Path] = []
    for name in ("HEARTBEAT.md", "heartbeat.md"):
        path = workspace / name
        try:
            path.lstat()  # A broken symlink must not commit a permanent no-file receipt.
        except FileNotFoundError:
            continue
        sources.append(path)
    if not sources:
        cron.import_job_once(_IMPORT_KEY, None, replace_system_job_id="heartbeat")
        return
    source = sources[0]
    if len(sources) > 1 and not source.samefile(sources[1]):
        raise ValueError("Both HEARTBEAT.md and heartbeat.md exist; keep one source before upgrading")
    if config.tools.restrict_to_workspace and not source.resolve().is_relative_to(workspace):
        raise ValueError("Heartbeat instructions resolve outside the restricted workspace")
    content = source.read_text(encoding="utf-8")
    instructions = _active_instructions(content)
    enabled = instructions is not None and _legacy_enabled(config_path)
    chat_id = str(uuid5(NAMESPACE_URL, f"nanobot:heartbeat-import:{workspace}"))
    session_key = webui_session_key(chat_id)
    scope = default_workspace_scope(
        workspace, config.tools.restrict_to_workspace, source_channel="websocket",
    ).metadata()
    title = "Imported Heartbeat"

    def validate_retry(metadata: Mapping[str, object]) -> None:
        if (
            metadata.get("title") != title
            or metadata.get(WORKSPACE_SCOPE_METADATA_KEY) != scope
            or metadata.get("webui") is not True
        ):
            raise ValueError("Heartbeat import would reuse an unrelated WebUI chat")

    # Publish only after creating a destination. Retry a failed jobs.json
    # commit against the same topic, never against someone else's chat.
    await sessions.state.open_with_metadata(
        session_key, {}, on_create={"webui": True, "title": title, WORKSPACE_SCOPE_METADATA_KEY: scope},
        validate_existing=validate_retry,
    )
    now_ms = int(time.time() * 1000)
    job = CronJob(
        id=f"import-{chat_id[:8]}",
        name=title,
        enabled=enabled,
        schedule=CronSchedule(kind="every", every_ms=30 * 60 * 1000),
        payload=CronPayload(
            message=instructions or (content if content.strip() else "Add instructions before enabling this imported task."),
            session_key=session_key,
            origin_channel="websocket",
            origin_chat_id=chat_id,
            origin_metadata={"webui": True, WORKSPACE_SCOPE_METADATA_KEY: scope},
        ),
        created_at_ms=now_ms,
        updated_at_ms=now_ms,
    )
    if cron.import_job_once(_IMPORT_KEY, job, replace_system_job_id="heartbeat"):
        logger.info("Imported {} as automation {} (every 30 minutes); source preserved", source.name, job.id)
