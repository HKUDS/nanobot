from types import SimpleNamespace

import pytest

from nanobot.session import snapshot_capacity as sizing


@pytest.mark.parametrize(("physical", "limit", "expected"), [
    (37 * (1 << 30) // 10, [], 44),
    (16 << 30, [512 << 20], 6),
    (32 << 30, [], 128),
    (None, [64 << 20], 1),
    (None, [], 128),
])
def test_snapshot_capacity_uses_effective_memory(monkeypatch, physical, limit, expected):
    monkeypatch.setattr(sizing, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(sizing, "_physical_memory", lambda: physical)
    monkeypatch.setattr(sizing, "_cgroup_limits", lambda _: iter(limit))
    assert sizing.snapshot_capacity.__wrapped__() == expected


@pytest.mark.parametrize("v2", [True, False])
def test_parent_cgroup_constrains_unlimited_child(tmp_path, v2):
    point = tmp_path / "mount point"
    leaf = point / "worker"
    leaf.mkdir(parents=True)
    filename = "memory.max" if v2 else "memory.limit_in_bytes"
    unlimited = "max" if v2 else str((1 << 63) - 4096)
    (leaf / filename).write_text(unlimited)
    (point / filename).write_text(str(512 << 20))
    membership = "0::" if v2 else "4:memory:"
    fs = "cgroup2 cgroup rw" if v2 else "cgroup cgroup rw,memory"
    mountpoint = point.as_posix().replace(" ", r"\040")
    (tmp_path / "cgroup").write_text(f"{membership}/tenant/worker\n")
    (tmp_path / "mountinfo").write_text(f"30 26 0:27 /tenant {mountpoint} rw - {fs}\n")
    assert min(sizing._cgroup_limits(tmp_path)) == 512 << 20
