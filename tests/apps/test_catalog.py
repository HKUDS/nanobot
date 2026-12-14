from __future__ import annotations

from typing import Any

import pytest

from nanobot.apps.catalog import app_cards


def test_cards_use_verified_owners_not_names_and_preserve_action_targets() -> None:
    cli = {"name": "editor", "entry_point": "editor", "available": False}
    wrapper = {"name": "plugin-editor", "source": "agent-plugin", "enabled": True, "managed_by_cli": "editor"}
    orphan = {**wrapper, "name": "plugin-orphan", "managed_by_cli": "absent"}
    disabled = {"name": "plugin-disabled", "source": "agent-plugin", "enabled": False}
    custom = {"name": "editor", "source": "custom", "installed": True, "configured": True, "runtime_status": "connected"}
    cards = app_cards([cli], [wrapper, orphan, disabled, custom])
    assert {card["id"]: card["ready"] for card in cards} == {
        "cli:editor": False, "plugin:plugin-orphan": True, "plugin:plugin-disabled": False, "mcp:editor": True,
    }
    local = cards[0]
    assert local["kind"] == "cli" and local["app"] == cli
    assert local.get("plugin") == {"name": "plugin-editor", "source": "agent-plugin", "enabled": True}
    assert "managed_by_cli" not in str(cards)
    assert wrapper["managed_by_cli"] == "editor"


@pytest.mark.parametrize("fields", [
    {"installed": False}, {"configured": False}, {"runtime_status": None}, {"runtime_status": "connecting"},
    {"runtime_status": "failed"}, {"proxy_apply_status": "applying"}, {"proxy_apply_status": "failed"},
])
def test_mcp_requires_a_current_connection(fields: dict[str, Any]) -> None:
    preset = {"name": "docs", "source": "preset", "installed": True, "configured": True, "runtime_status": "connected"}
    assert not app_cards([], [preset | fields])[0]["ready"]
