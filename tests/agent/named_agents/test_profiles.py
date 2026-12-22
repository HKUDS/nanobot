import json
from pathlib import Path

import pytest

from nanobot.agent.named_agents.profiles import AgentProfile, AgentRegistry
from nanobot.utils import atomic_file


def test_builtin_is_immutable_and_read_only_usage_creates_nothing(tmp_path: Path):
    workspace = tmp_path / "home"
    registry = AgentRegistry(workspace)
    builtin = registry.get("default")
    assert registry.list() == [builtin]
    assert registry.resolve("nanobot") == builtin
    assert registry.default_id == builtin.id == "default"
    assert registry.home(builtin.id) == workspace
    registry.set_default(builtin.id)
    for change in ({"name": "new"}, {"archived": True}, {"allow_remote": True}):
        with pytest.raises(ValueError):
            registry.save({"id": builtin.id, **change})
    with pytest.raises(ValueError):
        registry.set_default("missing")
    with pytest.raises(ValueError):
        registry.save({})
    assert not workspace.exists()


def test_only_name_required_and_state_is_per_workspace(tmp_path: Path):
    registry = AgentRegistry(tmp_path)
    agent = registry.save({"name": "小明"})
    assert agent == AgentProfile(id=agent.id, name="小明")
    assert agent.payload() == {
        "id": agent.id, "name": "小明", "description": "", "instructions": "",
        "workspace": None, "model_preset": None, "archived": False,
        "disabled_tools": [], "disabled_skills": [], "allow_remote": False, "share_user": False,
    }
    assert AgentRegistry(tmp_path).resolve("小明") == registry.resolve(agent.id) == agent
    assert len(AgentRegistry(tmp_path / "other").list()) == 1


def test_rename_and_workspace_changes_keep_identity_and_settings(tmp_path: Path):
    registry = AgentRegistry(tmp_path)
    project = tmp_path / "project"
    project.mkdir()
    settings = {
        "description": "Writer", "instructions": "First\nSecond", "workspace": str(project),
        "model_preset": "custom", "disabled_tools": ["exec"], "disabled_skills": ["github"],
        "allow_remote": True, "share_user": True,
    }
    agent = registry.save({"name": "Alice", **settings})
    home = registry.home(agent.id)
    assert home.name == agent.id and home.is_relative_to(tmp_path) and home != project
    registry.set_default(agent.id)
    renamed = registry.save({"id": agent.id, "name": "Bob"})
    assert renamed.disabled_tools == ("exec",)
    assert renamed.disabled_skills == ("github",)
    assert renamed.payload() == {"id": agent.id, "name": "Bob", "archived": False, **settings}
    with pytest.raises(ValueError):
        registry.resolve("Alice")
    assert registry.resolve("bob") == renamed
    updated = registry.save({"id": agent.id, "workspace": "", "model_preset": None})
    assert updated.workspace is updated.model_preset is None
    reloaded = AgentRegistry(tmp_path)
    assert reloaded.get(reloaded.default_id) == updated
    assert reloaded.home(updated.id) == home


def test_archiving_default_falls_back_and_restoring_does_not_reselect(tmp_path: Path):
    registry = AgentRegistry(tmp_path)
    bot = registry.get("default")
    agent = registry.save({"name": "Alice"})
    home = registry.home(agent.id)
    registry.set_default(agent.id)
    archived = registry.save({"id": agent.id, "archived": True})
    registry = AgentRegistry(tmp_path)
    assert registry.default_id == bot.id
    assert registry.list() == [bot]
    assert registry.list(include_archived=True) == [bot, archived]
    assert registry.get(agent.id).archived
    for lookup in (agent.id, agent.name):
        with pytest.raises(ValueError):
            registry.resolve(lookup)
    with pytest.raises(ValueError):
        registry.set_default(agent.id)
    with pytest.raises(ValueError):
        registry.save({"name": "ALICE"})
    registry.save({"id": agent.id, "archived": False})
    assert registry.resolve("Alice") == agent
    assert registry.home(agent.id) == home
    assert registry.default_id == bot.id


@pytest.mark.parametrize("change", [
    {"name": ""}, {"name": "A B"}, {"name": "A\nB"}, {"name": "@a"}, {"name": "[x]"},
    {"name": "NanoBot"}, {"name": "default"}, {"name": "a" * 1000}, {"name": 1},
    {"id": "../b"}, {"id": "1" * 32}, {"home": "/tmp"}, {"enabled_tools": ["exec"]},
    {"disabled_tools": "exec"}, {"disabled_tools": [None]}, {"disabled_skills": [" "]},
    {"allow_remote": "false"}, {"share_user": 1}, {"archived": "yes"}, {"description": []},
    {"model_preset": True}, {"workspace": 1}, {"workspace": "."}, {"workspace": "\0"},
])
def test_invalid_profile_does_not_change_registry(tmp_path: Path, change: dict):
    registry = AgentRegistry(tmp_path)
    with pytest.raises(ValueError):
        registry.save({"name": "Alice", **change})
    assert registry.list() == [registry.get("default")]


def test_names_and_ids_are_unambiguous_and_ids_are_not_paths(tmp_path: Path):
    registry = AgentRegistry(tmp_path)
    first = registry.save({"name": "A"})
    second = registry.save({"name": "B"})
    for name in (first.id, "a"):
        with pytest.raises(ValueError):
            registry.save({"id": second.id, "name": name})
    for value in (first.name, "../other", str(tmp_path), "0" * 32):
        with pytest.raises(ValueError):
            registry.home(value)
        with pytest.raises(ValueError):
            registry.set_default(value)
    assert registry.get(second.id) == second


def test_workspace_must_exist_but_can_be_cleared_after_removal(tmp_path: Path):
    registry = AgentRegistry(tmp_path)
    project = tmp_path / "project"
    project.mkdir()
    agent = registry.save({"name": "A", "workspace": str(project)})
    project.rmdir()
    with pytest.raises(ValueError):
        registry.save({"id": agent.id, "workspace": str(project)})
    assert not project.exists()
    project.touch()
    with pytest.raises(ValueError):
        registry.save({"id": agent.id, "workspace": str(project)})
    assert registry.save({"id": agent.id, "workspace": None}).workspace is None


def test_storage_and_home_cannot_be_redirected_by_symlinks(tmp_path: Path):
    external = tmp_path / "external"
    external.mkdir()
    registry = AgentRegistry(tmp_path)
    agent = registry.save({"name": "A"})
    home = registry.home(agent.id)
    try:
        home.symlink_to(external, target_is_directory=True)
    except OSError:
        pytest.skip("Directory symlinks unavailable")
    with pytest.raises(ValueError):
        registry.home(agent.id)
    redirected = AgentRegistry(tmp_path / "second")
    (tmp_path / "second").mkdir()
    (tmp_path / "second" / ".nanobot").symlink_to(external, target_is_directory=True)
    with pytest.raises(ValueError):
        redirected.save({"name": "B"})
    assert not list(external.iterdir())


def test_invalid_registry_is_not_trusted_or_overwritten(tmp_path: Path):
    registry = AgentRegistry(tmp_path)
    agent = registry.save({"name": "A"})
    path = tmp_path / ".nanobot" / "agents" / "registry.json"
    state = json.loads(path.read_text(encoding="utf-8"))
    state["agents"][0]["id"] = "../outside"
    broken = json.dumps(state)
    path.write_text(broken, encoding="utf-8")
    with pytest.raises(ValueError):
        registry.home("../outside")
    with pytest.raises(ValueError):
        registry.save({"id": agent.id, "name": "B"})
    assert path.read_text(encoding="utf-8") == broken


def test_failed_atomic_replace_keeps_profile_and_default_together(tmp_path: Path, monkeypatch):
    registry = AgentRegistry(tmp_path)
    agent = registry.save({"name": "A"})
    registry.set_default(agent.id)

    def fail_replace(source: Path, destination: Path):
        raise OSError("write failed")

    monkeypatch.setattr(atomic_file, "replace_atomic", fail_replace)
    with pytest.raises(ValueError):
        registry.save({"id": agent.id, "archived": True})
    reloaded = AgentRegistry(tmp_path)
    assert reloaded.get(reloaded.default_id) == agent
    assert not list(tmp_path.rglob("*.tmp"))
