from __future__ import annotations

from typing import Any, Mapping

from nanobot.session.goal_state import read_goal_state


def goal_state_ws_blob(metadata: Mapping[str, Any] | None) -> dict[str, Any]:
    goal = read_goal_state(metadata)
    if goal is not None and goal.get("status") in {"active", "blocked"}:
        status = str(goal.get("status"))
        objective = str(goal.get("objective") or "").strip()
        summary = str(goal.get("ui_summary") or "").strip()
        blob: dict[str, Any] = {"active": status == "active", "status": status}
        blob.update({_k: _v for _k, _v in (('ui_summary', summary), ('objective', objective)) if _v})
        if recap := str(goal.get('recap') or '').strip():
            blob["recap"] = recap
        return blob
    return {"active": False}
