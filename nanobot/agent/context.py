import base64
import platform
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from nanobot.agent.memory import MemoryStore
from nanobot.agent.skills import SkillsLoader
from nanobot.agent.tools import mcp as mcp_tools
from nanobot.agent.tools import sessions as session_tools
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.apps.cli import utils as cli_app_utils
from nanobot.config.schema import InputLimitsConfig
from nanobot.context_sources import record_source, system_source_scope
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_MESSAGE_META,
    RuntimeContextBlock,
    append_runtime_context,
)
from nanobot.security.workspace_access import WorkspaceScopeResolver
from nanobot.session.image_attachments import image_source_block
from nanobot.session.manager import Session
from nanobot.session.summary import RecoveredToolBatch, SessionSummary, is_empty_summary
from nanobot.utils.document import media_file_mime
from nanobot.utils.helpers import (
    audio_format_for_api,
    audio_mime_compat,
    load_bundled_template,
    video_mime_compat,
)
from nanobot.utils.prompt_templates import render_template


def session_extra(metadata: Mapping[str, Any] | None) -> dict[str, Any]:
    return (
        cli_app_utils.session_extra(metadata)
        | mcp_tools.session_extra(metadata)
        | session_tools.session_extra(metadata)
    )


@dataclass(frozen=True, slots=True)
class PersistedPromptContextResolver:
    workspace_scopes: WorkspaceScopeResolver

    def __call__(self, session: Session) -> tuple[str | None, Path]:
        channel = session.key.split(":", 1)[0] if ":" in session.key else None
        scope = self.workspace_scopes.for_turn(
            channel=channel,
            message_metadata=None,
            session_metadata=session.metadata,
        )
        return channel, scope.project_path


@dataclass(frozen=True, slots=True)
class TranscriptInput:
    history: list[dict[str, Any]]
    current_message: str | None
    media: Sequence[str] | None = None
    current_role: str = "user"
    session_summary: SessionSummary | None = None
    runtime_context_blocks: Sequence[RuntimeContextBlock] | None = None
    input_metadata: Mapping[str, Any] | None = None
    expand_explicit_skills: bool = True
    recovered_batch: RecoveredToolBatch | None = None
    history_positions: tuple[int, ...] = ()
    supports_vision: bool | None = None
    supports_audio: bool | None = None
    supports_video: bool | None = None

    @property
    def message_count(self) -> int:
        return 1 + len(self.history) + (self.current_message is not None)


class ContextBuilder:
    _SKIPPABLE_DEFAULTS = {"AGENTS.md", "USER.md"}
    _MEMORY_SKILLS = frozenset({"memory"})

    def __init__(
        self, workspace: Path, timezone: str | None = None, disabled_skills: list[str] | None = None,
        *, reply_format_for: Callable[[str], str] | None = None,
        input_limits: InputLimitsConfig | None = None,
    ):
        self.workspace = workspace
        self.input_limits = input_limits or InputLimitsConfig()
        self.timezone = timezone
        self._reply_format_for = reply_format_for
        self.memory = MemoryStore(workspace)
        self.skills = SkillsLoader(workspace, disabled_skills=set(disabled_skills) if disabled_skills else None)

    def prompt_scope(self, workspace: Path) -> AbstractContextManager[None]:
        return self.skills.snapshot(workspace)

    def private_memory_paths(self) -> tuple[Path, ...]:
        return (
            self.memory.soul_file, self.memory.user_file, self.memory.memory_dir,
            *self.skills.local_package_dirs("memory"),
        )

    def build_system_prompt(
        self,
        *,
        channel: str | None = None,
        session_summary: SessionSummary | None = None,
        workspace: Path | None = None,
        include_memory: bool = True,
        has_cron: bool = True,
        mcp_servers: tuple[MCPServerInfo, ...] = (),
    ) -> str:
        root = workspace or self.skills.project_workspace
        parts = [self._get_identity(channel=channel, workspace=root, include_memory=include_memory)]

        bootstrap = self._load_bootstrap_files(root, include_memory=include_memory)
        if bootstrap:
            parts.append(bootstrap)

        parts.append(render_template(
            "agent/tool_contract.md", track_source=True, has_cron=has_cron, include_memory=include_memory,
        ))

        project_path = root.expanduser().resolve()
        if project_path != self.workspace.expanduser().resolve():
            parts.append(
                "# Current Project\n\n"
                f"Working directory: {project_path}\n"
                "Use it as the default root for project files and relative tool paths."
            )

        if include_memory:
            memory = self.memory.read_memory()
            if memory and not self._is_template_content(memory, "memory/MEMORY.md"):
                parts.append(memory)
                record_source(self.memory.memory_file, memory)
            elif self.memory.memory_file.is_file():
                record_source(self.memory.memory_file, "", loaded=False)

        excluded_skills = self._excluded_skills(include_memory=include_memory, has_cron=has_cron)
        with self.prompt_scope(root):
            active_skills = self.skills.get_always_skills(exclude=excluded_skills)
            if active_skills:
                active_content = self.skills.load_skills_for_context(active_skills)
                if active_content:
                    parts.append(f"# Active Skills\n\n{active_content}")

            skills_summary = self.skills.build_skills_summary(exclude=set(active_skills).union(excluded_skills))
        if skills_summary:
            parts.append(render_template("agent/skills_section.md", skills_summary=skills_summary, track_source=True))

        if mcp_servers:
            parts.append(render_template("agent/mcp_servers.md", servers=mcp_servers, track_source=True))

        if session_summary and not is_empty_summary(session_summary["text"]):
            parts.append(f"[Archived Context Summary]\n\n{session_summary['text']}")

        return "\n\n---\n\n".join(parts)

    def _get_identity(
        self, channel: str | None = None, workspace: Path | None = None, *, include_memory: bool = True,
    ) -> str:
        root = workspace or self.workspace
        workspace_path = str(root.expanduser().resolve())
        agent_workspace_path = str(self.workspace.expanduser().resolve())
        system = platform.system()
        runtime = f"{'macOS' if system == 'Darwin' else system} {platform.machine()}, Python {platform.python_version()}"

        return render_template(
            "agent/identity.md",
            track_source=True,
            workspace_path=workspace_path,
            agent_workspace_path=agent_workspace_path,
            include_memory=include_memory,
            runtime=runtime,
            platform_policy=render_template("agent/platform_policy.md", system=system),
            reply_format=self._reply_format_for(channel) if channel and self._reply_format_for else "",
        )

    def _load_bootstrap_files(self, workspace: Path | None = None, *, include_memory: bool = True) -> str:
        parts: list[str] = []
        sources = [("AGENTS.md", workspace or self.workspace)]
        if include_memory:
            sources.extend([("SOUL.md", self.workspace), ("USER.md", self.workspace)])

        for filename, root in sources:
            file_path = root / filename
            if file_path.exists():
                content = file_path.read_text(encoding="utf-8")
                if filename == "SOUL.md" and self._is_template_content(
                    content,
                    "legacy/SOUL.md",
                ):
                    content = load_bundled_template("SOUL.md") or content
                if not content.strip():
                    record_source(file_path, "", loaded=False)
                    continue
                if filename in self._SKIPPABLE_DEFAULTS and self._is_template_content(
                    content, filename
                ):
                    record_source(file_path, "", loaded=False)
                    continue
                parts.append(f"## {filename}\n\n{content}")
                record_source(file_path, content)

        return "\n\n".join(parts) if parts else ""

    @staticmethod
    def _is_template_content(content: str, template_path: str) -> bool:
        tpl = load_bundled_template(template_path)
        if tpl is not None:
            return content.strip() == tpl.strip()
        return False

    def build_transcript(
        self,
        transcript: TranscriptInput,
        *,
        channel: str | None = None,
        workspace: Path | None = None,
        include_memory: bool = True,
        has_cron: bool = True,
        mcp_servers: tuple[MCPServerInfo, ...] = (),
    ) -> list[dict[str, Any]]:
        root = workspace or self.skills.project_workspace
        with self.prompt_scope(root):
            with system_source_scope():
                system_prompt = self.build_system_prompt(
                    channel=channel,
                    session_summary=transcript.session_summary,
                    workspace=root,
                    include_memory=include_memory,
                    has_cron=has_cron,
                    mcp_servers=mcp_servers,
                )
            messages: list[dict[str, Any]] = [
                {"role": "system", "content": system_prompt},
                *transcript.history,
            ]
            if transcript.current_message is None:
                return messages

            current = self.build_current_message(
                transcript.current_message,
                media=list(transcript.media) if transcript.media else None,
                current_role=transcript.current_role,
                runtime_context_blocks=transcript.runtime_context_blocks,
                include_memory=include_memory,
                has_cron=has_cron,
                expand_explicit_skills=transcript.expand_explicit_skills,
                supports_vision=transcript.supports_vision,
                supports_audio=transcript.supports_audio,
                supports_video=transcript.supports_video,
            )
            if transcript.input_metadata:
                current["_meta"] = {**current.get("_meta", {}), **transcript.input_metadata}
            messages.append(current)
            return messages

    @classmethod
    def _excluded_skills(cls, *, include_memory: bool, has_cron: bool) -> set[str]:
        excluded: set[str] = set() if include_memory else set(cls._MEMORY_SKILLS)
        if not has_cron:
            excluded.add("cron")
        return excluded

    def build_explicit_skill_context(
        self, text: str, *, include_memory: bool, has_cron: bool,
    ) -> RuntimeContextBlock | None:
        return self.skills.build_explicit_skill_runtime_context(
            text, exclude=self._excluded_skills(include_memory=include_memory, has_cron=has_cron),
        )

    def build_current_message(
        self,
        current_message: str,
        *,
        media: list[str] | None = None,
        current_role: str = "user",
        runtime_context_blocks: Sequence[RuntimeContextBlock] | None = None,
        include_memory: bool = True,
        has_cron: bool = True,
        expand_explicit_skills: bool = True,
        supports_vision: bool | None = None,
        supports_audio: bool | None = None,
        supports_video: bool | None = None,
    ) -> dict[str, Any]:
        content = self.build_user_content(
            current_message, image_paths=media,
            supports_vision=supports_vision, supports_audio=supports_audio, supports_video=supports_video,
        )
        blocks: list[RuntimeContextBlock] = []
        if current_role == "user":
            blocks.extend(runtime_context_blocks or ())
            if expand_explicit_skills and "$" in current_message:
                skill_context = self.build_explicit_skill_context(
                    current_message, include_memory=include_memory, has_cron=has_cron,
                )
                if skill_context is not None and skill_context not in blocks:
                    blocks.append(skill_context)
        merged, runtime_context_meta = append_runtime_context(content, blocks)
        current: dict[str, Any] = {"role": current_role, "content": merged}
        if current_role == "user" and runtime_context_meta is not None:
            current["_meta"] = {
                RUNTIME_CONTEXT_MESSAGE_META: runtime_context_meta,
            }
        return current

    def build_user_content(
        self,
        text: str,
        image_paths: list[str] | None,
        *,
        supports_vision: bool | None = None,
        supports_audio: bool | None = None,
        supports_video: bool | None = None,
    ) -> str | list[dict[str, Any]]:
        media_blocks: list[dict[str, Any]] = []
        slots: list[tuple[str, bool]] = []
        has_references = "[Image #" in text
        limits = self.input_limits
        notes: list[str] = []
        counts = {"image": 0, "audio": 0, "video": 0}
        for index, path in enumerate(image_paths or ()):
            p = Path(path)
            mime = media_file_mime(path)
            kind = mime.partition("/")[0]
            if kind == "image" and mime != "image/svg+xml":
                max_count, max_bytes = limits.max_input_images, limits.max_input_image_bytes
                supported = supports_vision is not False
                if has_references:
                    slots.append((f"[Image #{len(slots) + 1}: {p.name}]", False))
            elif kind == "audio":
                max_count, max_bytes = limits.max_input_audios, limits.max_input_audio_bytes
                supported = supports_audio is True and audio_mime_compat(mime)
            elif kind == "video":
                max_count, max_bytes = limits.max_input_videos, limits.max_input_video_bytes
                supported = supports_video is True and video_mime_compat(mime)
            else:
                continue
            if not p.is_file():
                continue
            if not supported:
                media_blocks.append({"type": "text", "text": f"[{kind}: {p}]"})
                continue
            counts[kind] += 1
            if counts[kind] > max_count:
                if counts[kind] == max_count + 1:
                    if kind == "image":
                        notes.append(f"[Skipped images: only the first {max_count} images are included]")
                    else:
                        notes.append(f"[Skipped {kind}: only {max_count} {kind} file(s) allowed]")
                continue
            try:
                if p.stat().st_size > max_bytes:
                    notes.append(f"[Skipped {kind}: file too large ({p.name}, limit {max_bytes} bytes)]")
                    continue
                with p.open("rb") as f:
                    raw = f.read(max_bytes + 1)
            except OSError:
                notes.append(f"[Skipped {kind}: unable to read ({p.name})]")
                continue
            if len(raw) > max_bytes:
                notes.append(f"[Skipped {kind}: file too large ({p.name}, limit {max_bytes} bytes)]")
                continue
            if not raw:
                continue
            b64 = base64.b64encode(raw).decode()
            if kind == "audio":
                media_blocks.append({
                    "type": "input_audio",
                    "input_audio": {"data": b64, "format": audio_format_for_api(mime)},
                    "_meta": {"path": str(p)},
                })
                continue
            if kind == "video":
                media_blocks.append({
                    "type": "video_url",
                    "video_url": {"url": f"data:{mime};base64,{b64}"},
                    "_meta": {"path": str(p)},
                })
                continue
            if has_references:
                slots[-1] = (slots[-1][0], True)
            media_blocks.append(image_source_block(str(p)))
            media_blocks.append({
                "type": "image_url",
                "image_url": {"url": f"data:{mime};base64,{b64}"},
                "_meta": {"media_index": index},
            })

        if notes:
            text = "\n".join(notes) + (f"\n\n{text}" if text else "")
        if any(not present for _, present in slots) and any(label in text for label, _ in slots):
            missing = ", ".join(label for label, present in slots if not present)
            remaining = ", ".join(label for label, present in slots if present)
            text += f"\n\nUnavailable: {missing}."
            if remaining:
                text += f" Supplied images, in order: {remaining}."
        if not media_blocks:
            return text
        if text:
            media_blocks.append({"type": "text", "text": text})
        return media_blocks
