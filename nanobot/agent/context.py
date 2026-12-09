import base64
import mimetypes
import platform
from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence, cast

from nanobot.agent.memory import MemoryStore
from nanobot.agent.skills import SkillsLoader
from nanobot.agent.tools import mcp as mcp_tools
from nanobot.agent.tools import sessions as session_tools
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.apps.cli import utils as cli_app_utils
from nanobot.bus.session_events import SessionCapabilities
from nanobot.context_sources import record_source, system_source_scope
from nanobot.runtime_context import (
    RUNTIME_CONTEXT_MESSAGE_META,
    RuntimeContextBlock,
    append_runtime_context,
)
from nanobot.security.workspace_access import WorkspaceScopeResolver
from nanobot.session.manager import Session
from nanobot.session.summary import SessionSummary, is_empty_summary
from nanobot.utils.helpers import detect_image_mime, load_bundled_template
from nanobot.utils.prompt_templates import render_template


def message_content_blocks(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return [] if value is None else [{"type": "text", "text": str(value)}]
    return [
        cast(dict[str, Any], item) if isinstance(item, dict) else {"type": "text", "text": str(item)}
        for item in cast(list[Any], value)
    ]


def session_extra(metadata: Mapping[str, Any] | None) -> dict[str, Any]:
    """Return persisted kwargs for turn-attached capabilities."""
    return (
        cli_app_utils.session_extra(metadata)
        | mcp_tools.session_extra(metadata)
        | session_tools.session_extra(metadata)
    )


@dataclass(frozen=True, slots=True)
class PersistedPromptContext:
    """Resolved prompt formatting and workspace context for a persisted session."""

    channel: str | None
    workspace: Path
    reply_format: str | None = None


@dataclass(frozen=True, slots=True)
class PersistedPromptContextResolver:
    """Restore prompt formatting and workspace context without inspecting raw channels."""

    workspace_scopes: WorkspaceScopeResolver
    resolve_session_capabilities: Callable[[str], SessionCapabilities] | None = None

    def __call__(self, session: Session) -> PersistedPromptContext:
        caps = (
            self.resolve_session_capabilities(session.key)
            if self.resolve_session_capabilities is not None
            else None
        )
        channel = session.key.split(":", 1)[0] if ":" in session.key else None
        scope = self.workspace_scopes.for_turn(
            channel=channel,
            message_metadata=None,
            session_metadata=session.metadata,
            allow_custom_scope=caps.supports_workspace_scope if caps is not None else None,
        )
        return PersistedPromptContext(
            channel=channel,
            workspace=scope.project_path,
            reply_format=caps.reply_format if caps is not None else None,
        )


@dataclass(frozen=True, slots=True)
class TranscriptInput:
    """Raw turn inputs from which ``ContextBuilder`` assembles a transcript."""

    history: list[dict[str, Any]]
    current_message: str | None
    media: Sequence[str] | None = None
    current_role: str = "user"
    session_summary: SessionSummary | None = None
    runtime_context_blocks: Sequence[RuntimeContextBlock] | None = None
    input_metadata: Mapping[str, Any] | None = None

    @property
    def message_count(self) -> int:
        """Number of boundary-preserving messages in the assembled transcript."""
        return 1 + len(self.history) + (self.current_message is not None)


class ContextBuilder:
    """Builds the context (system prompt + messages) for the agent."""

    BOOTSTRAP_FILES = ["AGENTS.md", "SOUL.md", "USER.md"]
    _SKIPPABLE_DEFAULTS = {"AGENTS.md", "USER.md"}
    _MEMORY_SKILLS = frozenset({"memory"})

    def __init__(
        self, workspace: Path, timezone: str | None = None, disabled_skills: list[str] | None = None,
        *, reply_format_for: Callable[[str], str] | None = None,
    ):
        self.workspace = workspace
        self.timezone = timezone
        self._reply_format_for = reply_format_for
        self.memory = MemoryStore(workspace)
        self.skills = SkillsLoader(workspace, disabled_skills=set(disabled_skills) if disabled_skills else None)

    def prompt_scope(self, workspace: Path) -> AbstractContextManager[None]:
        """Bind the effective project across prompt fragments for this turn."""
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
        reply_format: str | None = None,
        session_summary: SessionSummary | None = None,
        workspace: Path | None = None,
        include_memory: bool = True,
        has_cron: bool = True,
        mcp_servers: tuple[MCPServerInfo, ...] = (),
    ) -> str:
        """Build the system prompt from identity, bootstrap files, memory, and skills."""
        root = workspace or self.skills.project_workspace
        parts = [
            self._get_identity(
                channel=channel,
                reply_format=reply_format,
                workspace=root,
                include_memory=include_memory,
            )
        ]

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
        self,
        channel: str | None = None,
        workspace: Path | None = None,
        *,
        reply_format: str | None = None,
        include_memory: bool = True,
    ) -> str:
        root = workspace or self.workspace
        workspace_path = str(root.expanduser().resolve())
        agent_workspace_path = str(self.workspace.expanduser().resolve())
        system = platform.system()
        runtime = f"{'macOS' if system == 'Darwin' else system} {platform.machine()}, Python {platform.python_version()}"
        resolved_reply_format = (
            reply_format
            if reply_format is not None
            else (self._reply_format_for(channel) if channel and self._reply_format_for else "")
        )

        return render_template(
            "agent/identity.md",
            track_source=True,
            workspace_path=workspace_path,
            agent_workspace_path=agent_workspace_path,
            include_memory=include_memory,
            runtime=runtime,
            platform_policy=render_template("agent/platform_policy.md", system=system),
            reply_format=resolved_reply_format,
        )

    @staticmethod
    def _merge_message_content(left: Any, right: Any) -> str | list[dict[str, Any]]:
        if isinstance(left, str) and isinstance(right, str):
            if not left:
                return right
            if not right:
                return left
            return f"{left}\n\n{right}"

        return message_content_blocks(left) + message_content_blocks(right)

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
        """Check if *content* is identical to the bundled template (user hasn't customized it)."""
        tpl = load_bundled_template(template_path)
        if tpl is not None:
            return content.strip() == tpl.strip()
        return False

    def build_messages(
        self,
        history: list[dict[str, Any]],
        current_message: str | None,
        *,
        media: list[str] | None = None,
        channel: str | None = None,
        reply_format: str | None = None,
        current_role: str = "user",
        session_summary: SessionSummary | None = None,
        runtime_context_blocks: Sequence[RuntimeContextBlock] | None = None,
        workspace: Path | None = None,
        include_memory: bool = True,
        has_cron: bool = True,
    ) -> list[dict[str, Any]]:
        """Compatibility wrapper for callers that need merged adjacent roles."""
        messages = self.build_transcript(
            TranscriptInput(
                history=history,
                current_message=current_message,
                media=media,
                current_role=current_role,
                session_summary=session_summary,
                runtime_context_blocks=runtime_context_blocks,
            ),
            channel=channel,
            reply_format=reply_format,
            workspace=workspace,
            include_memory=include_memory,
            has_cron=has_cron,
        )
        if current_message is None:
            return messages
        current = messages[-1]
        if len(messages) < 2 or messages[-2].get("role") != current.get("role"):
            return messages

        merged = dict(messages[-2])
        merged["content"] = self._merge_message_content(
            merged.get("content"),
            current.get("content"),
        )
        current_meta = current.get("_meta")
        if current.get("role") == "user" and isinstance(current_meta, dict):
            internal_meta = dict(merged.get("_meta") or {})
            internal_meta.update(cast(dict[str, Any], current_meta))
            merged["_meta"] = internal_meta
        return [*messages[:-2], merged]

    def build_transcript(
        self,
        transcript: TranscriptInput,
        *,
        channel: str | None = None,
        reply_format: str | None = None,
        workspace: Path | None = None,
        include_memory: bool = True,
        has_cron: bool = True,
        mcp_servers: tuple[MCPServerInfo, ...] = (),
    ) -> list[dict[str, Any]]:
        """Build a model transcript while preserving the fresh-turn boundary."""
        root = workspace or self.skills.project_workspace
        with self.prompt_scope(root):
            with system_source_scope():
                system_prompt = self.build_system_prompt(
                    channel=channel,
                    reply_format=reply_format,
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
    ) -> dict[str, Any]:
        """Build only the fresh turn message without merging it into history."""
        content = self.build_user_content(current_message, image_paths=media)
        blocks: list[RuntimeContextBlock] = []
        if current_role == "user":
            blocks.extend(runtime_context_blocks or ())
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
    ) -> str | list[dict[str, Any]]:
        """Build user message content from prefiltered image paths."""
        media_blocks: list[dict[str, Any]] = []
        slots: list[tuple[str, bool]] = []
        has_references = "[Image #" in text
        for path in image_paths or ():
            p = Path(path)
            try:
                raw = p.read_bytes() if p.is_file() else b""
            except OSError:
                raw = b""
            if not raw and not has_references:
                continue
            mime = detect_image_mime(raw) or mimetypes.guess_type(path)[0]
            if not mime or not mime.startswith("image/"):
                continue
            if has_references:
                slots.append((f"[Image #{len(slots) + 1}: {p.name}]", bool(raw)))
            if not raw:
                continue
            b64 = base64.b64encode(raw).decode()
            media_blocks.append({
                "type": "image_url",
                "image_url": {"url": f"data:{mime};base64,{b64}"},
            })

        # A borrowed file can disappear after inspection. Never let a later image silently take its number.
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
