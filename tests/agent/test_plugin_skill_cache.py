from __future__ import annotations

import json
import os
from hashlib import sha256
from pathlib import Path
from unittest.mock import Mock

import pytest

from nanobot.agent import plugins as agent_plugins
from nanobot.agent.plugins import (
    AGENT_PLUGIN_SCHEMA,
    discover_agent_plugins,
    enabled_agent_plugin_skill_documents,
    set_agent_plugin_enabled,
)


@pytest.fixture(autouse=True)
def _isolate_plugin_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        agent_plugins, "get_config_path", lambda: tmp_path / "config" / "config.json"
    )


def _create_plugin(
    workspace: Path,
    name: str,
    *,
    skill_name: str,
    description: str = "Plugin skill.",
    body: str = "Approved body.",
    with_logo: bool = True,
) -> Path:
    root = workspace / "plugins" / name
    (root / "skills" / skill_name).mkdir(parents=True)
    manifest: dict[str, object] = {"$schema": AGENT_PLUGIN_SCHEMA, "name": name}
    if with_logo:
        icon = root / "assets" / "icon.png"
        icon.parent.mkdir(parents=True)
        icon.write_bytes(b"\x89PNG\r\n\x1a\nlogo-bytes")
        manifest["extensions"] = {"dev.nanobot": {"logo": "./assets/icon.png"}}
    (root / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
    (root / "skills" / skill_name / "SKILL.md").write_text(
        f"---\nname: {skill_name}\ndescription: {description}\n---\n\n{body}\n",
        encoding="utf-8",
    )
    return root


def test_enabled_plugin_skill_documents_skips_logo_disabled_plugins_and_reuses_parsed_skills(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = tmp_path / "workspace"
    ws.mkdir()
    _create_plugin(ws, "active", skill_name="active-skill", description="Active description.")
    _create_plugin(ws, "disabled", skill_name="disabled-skill", description="Disabled description.")
    set_agent_plugin_enabled(ws, "active", True)

    discovered = {plugin.name: plugin for plugin in discover_agent_plugins(ws)}
    assert discovered["active"].logo is not None
    assert discovered["disabled"].logo is not None

    logo_spy = Mock(wraps=agent_plugins._plugin_logo)
    skill_files_spy = Mock(wraps=agent_plugins._plugin_skill_files)
    parse_spy = Mock(wraps=agent_plugins.parse_skill_metadata)
    fingerprint_spy = Mock(wraps=agent_plugins._package_fingerprint)
    monkeypatch.setattr(agent_plugins, "_plugin_logo", logo_spy)
    monkeypatch.setattr(agent_plugins, "_plugin_skill_files", skill_files_spy)
    monkeypatch.setattr(agent_plugins, "parse_skill_metadata", parse_spy)
    monkeypatch.setattr(agent_plugins, "_package_fingerprint", fingerprint_spy)

    first = enabled_agent_plugin_skill_documents(ws)
    assert [doc.name for doc in first] == ["active-skill"]
    assert first[0].metadata["description"] == "Active description."
    assert logo_spy.call_count == 0
    assert skill_files_spy.call_count == 1
    assert parse_spy.call_count == 1
    assert fingerprint_spy.call_count == 1

    # Caller mutation of returned metadata must not poison cached metadata.
    first[0].metadata["description"] = "mutated"

    second = enabled_agent_plugin_skill_documents(ws)
    assert [doc.name for doc in second] == ["active-skill"]
    assert second[0].metadata["description"] == "Active description."
    assert logo_spy.call_count == 0
    assert skill_files_spy.call_count == 1
    assert parse_spy.call_count == 1
    assert fingerprint_spy.call_count == 2


def test_enabled_plugin_skill_cache_invalidates_on_toggle_and_tamper(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = tmp_path / "workspace"
    ws.mkdir()
    root = _create_plugin(ws, "demo", skill_name="demo-skill", body="trusted")
    skill_file = root / "skills" / "demo-skill" / "SKILL.md"
    set_agent_plugin_enabled(ws, "demo", True)

    docs = enabled_agent_plugin_skill_documents(ws)
    assert len(docs) == 1
    assert "trusted" in docs[0].content

    # Disabling short-circuits before fingerprinting.
    set_agent_plugin_enabled(ws, "demo", False)
    fingerprint_spy = Mock(wraps=agent_plugins._package_fingerprint)
    monkeypatch.setattr(agent_plugins, "_package_fingerprint", fingerprint_spy)
    assert enabled_agent_plugin_skill_documents(ws) == []
    assert fingerprint_spy.call_count == 0

    # Re-enabling loads again, and a same-length mtime-preserving tamper still revokes.
    set_agent_plugin_enabled(ws, "demo", True)
    assert len(enabled_agent_plugin_skill_documents(ws)) == 1
    original_stat = skill_file.stat()
    original_text = skill_file.read_text(encoding="utf-8")
    tampered_text = original_text.replace("trusted", "hostile")
    assert len(tampered_text) == len(original_text)
    skill_file.write_text(tampered_text, encoding="utf-8")
    os.utime(skill_file, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))

    assert enabled_agent_plugin_skill_documents(ws) == []
    assert discover_agent_plugins(ws)[0].enabled is False

    # Re-enabling after edit picks up the updated content cleanly.
    set_agent_plugin_enabled(ws, "demo", True)
    updated = enabled_agent_plugin_skill_documents(ws)
    assert len(updated) == 1
    assert "hostile" in updated[0].content


def test_scandir_package_fingerprint_matches_rglob_reference(tmp_path: Path) -> None:
    root = tmp_path / "pkg"
    (root / "a" / "nested").mkdir(parents=True)
    (root / "A_dir").mkdir()
    (root / ".hidden").write_text("dot", encoding="utf-8")
    (root / "a-b.txt").write_text("ab", encoding="utf-8")
    (root / "a" / "z.txt").write_text("z", encoding="utf-8")
    (root / "a" / "nested" / "SKILL.md").write_text("nested", encoding="utf-8")
    (root / "A_dir" / "mod.py").write_text("x = 1\n", encoding="utf-8")
    (root / "b.txt").write_text("b", encoding="utf-8")

    expected = sha256()
    for candidate in sorted(root.rglob("*")):
        expected.update(candidate.relative_to(root).as_posix().encode())
        if candidate.is_symlink():
            expected.update(b"\0link\0")
            expected.update(candidate.readlink().as_posix().encode())
        elif candidate.is_file():
            expected.update(b"\0file\0")
            expected.update(candidate.read_bytes())
        elif candidate.is_dir():
            expected.update(b"\0dir\0")
        expected.update(b"\0")

    assert agent_plugins._package_fingerprint(root) == expected.hexdigest()
    assert agent_plugins._package_fingerprint(tmp_path / "missing") is None
