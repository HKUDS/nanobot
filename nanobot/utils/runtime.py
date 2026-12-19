from __future__ import annotations

import re
from pathlib import Path
from typing import Any, cast

from loguru import logger

from nanobot.utils.helpers import stringify_text_blocks
from nanobot.utils.prompt_templates import render_template

_MAX_REPEAT_EXTERNAL_LOOKUPS = 2

# Third same-target workspace violation in a turn escalates to "stop retrying".
_MAX_REPEAT_WORKSPACE_VIOLATIONS = 2
_LENGTH_RECOVERY_TAIL_CHARS = 64
_LENGTH_RECOVERY_TEMPLATE = "agent/length_recovery.md"

def empty_tool_result_message(tool_name: str) -> str:
    """Short prompt-safe marker for tools that completed without visible output."""
    return f"({tool_name} completed with no output)"


def ensure_nonempty_tool_result(tool_name: str, content: Any) -> Any:
    """Replace semantically empty tool results with a short marker string."""
    if content is None:
        return empty_tool_result_message(tool_name)
    if isinstance(content, str) and not content.strip():
        return empty_tool_result_message(tool_name)
    if isinstance(content, list):
        if not content:
            return empty_tool_result_message(tool_name)
        text_payload = stringify_text_blocks(cast(list[Any], content))
        if text_payload is not None and not text_payload.strip():
            return empty_tool_result_message(tool_name)
    return cast(Any, content)


def is_blank_text(content: str | None) -> bool:
    """True when *content* is missing or only whitespace."""
    return content is None or not content.strip()


def build_finalization_retry_message() -> dict[str, str]:
    """A short no-tools-allowed prompt for final answer recovery."""
    return {
        "role": "user",
        "content": render_template(
            _LENGTH_RECOVERY_TEMPLATE,
            part="finalization_retry",
            strip=True,
        ),
    }


def build_budget_exhausted_finalization_message() -> dict[str, str]:
    """Prompt the model for a no-tools final response after budget exhaustion."""
    return {
        "role": "user",
        "content": render_template(
            _LENGTH_RECOVERY_TEMPLATE,
            part="budget_exhausted_finalization",
            strip=True,
        ),
    }


def build_length_recovery_message(
    content: str,
    *,
    brief_reasoning: bool = False,
) -> dict[str, str]:
    """Prompt the model to continue after hitting output token limit."""
    tail = content[-_LENGTH_RECOVERY_TAIL_CHARS:]
    return {
        "role": "user",
        "content": render_template(
            _LENGTH_RECOVERY_TEMPLATE,
            part="text",
            tail=tail,
            brief_reasoning=brief_reasoning,
            strip=True,
        ),
    }


def build_empty_length_recovery_message() -> dict[str, str]:
    """Prompt the model to recover after hitting output limit with no visible content."""
    return {
        "role": "user",
        "content": render_template(
            _LENGTH_RECOVERY_TEMPLATE,
            part="empty",
            strip=True,
        ),
    }


def build_truncated_tool_call_recovery_message(
    tool_names: list[str],
    *,
    partial_content: str = "",
) -> dict[str, str]:
    """Prompt the model to recover after a tool call was truncated by max_tokens."""
    unique_names = list(dict.fromkeys(name.strip() for name in tool_names if name and name.strip()))
    return {
        "role": "user",
        "content": render_template(
            _LENGTH_RECOVERY_TEMPLATE,
            part="truncated_tool_call",
            tool_names=unique_names,
            has_partial_content=not is_blank_text(partial_content),
            strip=True,
        ),
    }


def lower_reasoning_effort(effort: str | None) -> str | None:
    """Step down reasoning effort to ``"low"`` without disabling thinking outright.

    Uses ``"low"`` rather than ``"none"`` so always-thinking models (e.g.
    GLM-5.3, Kimi-K3, DeepSeek-Reasoner) remain valid and preserved-thinking
    Anthropic models do not strip historical ``thinking_blocks``.
    """
    normalized = effort.strip().lower() if isinstance(effort, str) else ""
    if normalized in {"none", "minimal", "minimum", "low"}:
        return effort
    return "low"


def repeated_command_notice(
    messages: list[dict[str, Any]], events: list[dict[str, str]],
) -> str | None:
    """Suggest reassessment only for consecutive silent exec calls in this run."""
    steps = 3
    if len(events) < steps or len(messages) < 2 * steps or messages[-1].get("name") != "exec":
        return None

    # Each step must end in an adjacent assistant/tool pair. A follow-up breaks the sequence.
    previous = None
    for i in range(-steps, 0):
        request, result = messages[2 * i], messages[2 * i + 1]
        if events[i]["status"] != "ok" or result.get("name") != "exec":
            return None
        if request.get("content") or request.get("reasoning_content") or request.get("thinking_blocks"):
            return None
        calls = request.get("tool_calls") or ()
        if len(calls) != 1:
            return None
        current = calls[0]["function"], result["content"]
        if previous is not None and previous != current:
            return None
        previous = current
    return render_template("agent/repeated_command.md", strip=True)


def external_lookup_signature(tool_name: str, arguments: Any) -> str | None:
    """Stable signature for repeated external lookups we want to throttle."""
    if not isinstance(arguments, dict):
        return None
    arguments = cast(dict[str, Any], arguments)
    if tool_name == "web_fetch":
        raw_url = arguments.get("url")
        if not isinstance(raw_url, str):
            return None
        url = raw_url.strip()
        if url:
            # URL paths and query values can identify different resources by case.
            return f"web_fetch:{url}"
    if tool_name == "web_search":
        query = str(arguments.get("query") or arguments.get("search_term") or "").strip()
        if query:
            return f"web_search:{query.lower()}"
    return None


def repeated_external_lookup_error(
    tool_name: str,
    arguments: Any,
    seen_counts: dict[str, int],
) -> str | None:
    """Block repeated external lookups after a small retry budget."""
    signature = external_lookup_signature(tool_name, arguments)
    if signature is None:
        return None
    count = seen_counts.get(signature, 0) + 1
    seen_counts[signature] = count
    if count <= _MAX_REPEAT_EXTERNAL_LOOKUPS:
        return None
    logger.warning(
        "Blocking repeated external lookup {} on attempt {}",
        signature[:160],
        count,
    )
    return (
        "Error: repeated external lookup blocked. "
        "Use the results you already have to answer, or try a meaningfully different source."
    )


# Workspace-boundary violations are soft errors, with per-target throttling.

_OUTSIDE_PATH_PATTERN = re.compile(r"(?:^|[\s|>'\"])((?:/[^\s\"'>;|<]+)|(?:~[^\s\"'>;|<]+))")


def workspace_violation_signature(
    tool_name: str,
    arguments: Any,
) -> str | None:
    """Return a stable cross-tool signature for the outside-workspace target."""
    if not isinstance(arguments, dict):
        return None
    arguments = cast(dict[str, Any], arguments)
    for key in ("path", "file_path", "target", "source", "destination"):
        val = arguments.get(key)
        if isinstance(val, str) and val.strip():
            return _normalize_violation_target(val.strip())

    if tool_name in {"exec", "shell"}:
        cmd = str(arguments.get("command") or "").strip()
        if cmd:
            match = _OUTSIDE_PATH_PATTERN.search(cmd)
            if match:
                return _normalize_violation_target(match.group(1))
        cwd = str(arguments.get("working_dir") or "").strip()
        if cwd:
            return _normalize_violation_target(cwd)

    return None


def _normalize_violation_target(raw: str) -> str:
    try:
        normalized = Path(raw).expanduser().resolve().as_posix()
    except Exception:
        normalized = raw.replace("\\", "/")
    return f"violation:{normalized}".lower()


def repeated_workspace_violation_error(
    tool_name: str,
    arguments: Any,
    seen_counts: dict[str, int],
) -> str | None:
    """Return an escalated error after repeated bypass attempts."""
    signature = workspace_violation_signature(tool_name, arguments)
    if signature is None:
        return None
    count = seen_counts.get(signature, 0) + 1
    seen_counts[signature] = count
    if count <= _MAX_REPEAT_WORKSPACE_VIOLATIONS:
        return None
    logger.warning(
        "Escalating repeated workspace bypass attempt {} (attempt {})",
        signature[:160],
        count,
    )
    target = signature.removeprefix("violation:")
    return (
        "Error: refusing repeated workspace-bypass attempts.\n"
        f"You have tried to access '{target}' (or an equivalent path) "
        f"{count} times in this turn. This is a hard policy boundary -- "
        "switching tools, shell tricks, working_dir overrides, symlinks, "
        "or base64 piping will NOT change the answer. Stop retrying. "
        "If the user genuinely needs this resource, tell them you cannot "
        "access it and ask how they want to proceed (e.g. copy the file "
        "into the workspace, or disable restrict_to_workspace for this run)."
    )
