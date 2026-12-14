"""Assemble settings cards from local CLI receipts and projected MCP/plugin rows."""

from __future__ import annotations

from typing import Any, Literal, NotRequired, TypedDict


class CliCard(TypedDict):
    id: str
    kind: Literal["cli"]
    ready: bool
    app: dict[str, Any]
    plugin: NotRequired[dict[str, Any]]


class PresetCard(TypedDict):
    id: str
    kind: Literal["mcp", "plugin"]
    ready: bool
    preset: dict[str, Any]


def app_cards(cli_apps: list[dict[str, Any]], presets: list[dict[str, Any]]) -> list[CliCard | PresetCard]:
    """Group verified wrappers only. Card IDs never replace runtime action targets."""
    owners: dict[str, CliCard] = {
        app["name"]: {
            "id": f"cli:{app['name']}",
            "kind": "cli",
            "ready": bool(app["available"] and app["entry_point"]),
            "app": app,
        }
        for app in cli_apps
    }
    cards: list[CliCard | PresetCard] = list(owners.values())
    for preset in presets:
        if preset["source"] == "agent-plugin":
            plugin = preset.copy()
            owner = owners.get(plugin.pop("managed_by_cli", None))
            if owner is not None:
                owner["plugin"] = plugin
                continue
            cards.append({
                "id": f"plugin:{plugin['name']}", "kind": "plugin", "ready": plugin["enabled"], "preset": plugin,
            })
            continue

        # A saved configuration or a connection predating a proxy change is not enough.
        ready = (
            preset["installed"] and preset["configured"]
            and preset.get("runtime_status") == "connected"
            and preset.get("proxy_apply_status") not in ("applying", "failed")
        )
        cards.append({"id": f"mcp:{preset['name']}", "kind": "mcp", "ready": ready, "preset": preset})
    return cards
