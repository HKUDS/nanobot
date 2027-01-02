import json
import re
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import Mock

import pytest
import yaml

from scripts.ci_impact import PYTHON_TEST_MATRIX

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github/workflows"


def workflow(name):
    return yaml.load((WORKFLOWS / name).read_text(encoding="utf-8"), Loader=yaml.BaseLoader)


def test_auto_sync_only_updates_opted_in_heads_with_app_token(monkeypatch):
    config = workflow("auto-sync.yml")
    assert set(config["on"]) == {"schedule", "workflow_dispatch"}
    job = config["jobs"]["sync"]
    assert "github.ref == 'refs/heads/main'" in job["if"]
    assert job["environment"]["name"] == "auto-sync"
    token, step = job["steps"]
    assert token["uses"].startswith("actions/create-github-app-token@")
    assert step["env"]["GH_TOKEN"] == "${{ steps.app.outputs.token }}"
    assert step["shell"] == "python"
    repo = "HKUDS/nanobot"
    monkeypatch.setenv("GITHUB_REPOSITORY", repo)
    monkeypatch.setenv("BOT", "sync[bot]")
    monkeypatch.setattr(time, "sleep", lambda delay: None)
    head = {"ref": "feat/mobile", "repo": {"full_name": repo}, "sha": "a" * 40}
    pr = {"number": 1, "draft": True, "state": "open", "user": {"login": "dev"}, "head": head,
          "base": {"ref": "main"}, "labels": [{"name": "auto-sync"}], "mergeable": True}
    write = Mock()
    monkeypatch.setattr(subprocess, "run", write)

    def run(*responses):
        write.reset_mock()
        read = Mock(side_effect=[json.dumps(response) for response in responses])
        monkeypatch.setattr(subprocess, "check_output", read)
        exec(step["run"], {})
        return read

    excluded = [dict(pr, labels=[]), dict(pr, state="closed"), dict(pr, base={"ref": "release"}),
                dict(pr, head=dict(head, repo=None)), dict(pr, head=dict(head, ref="main")),
                dict(pr, head=dict(head, repo={"full_name": "fork/nanobot"}))]
    pending = dict(pr, mergeable=None)
    read = run([excluded, [pr]], 3, pending, pr)
    assert f"repos/{repo}/compare/{head['sha']}...main?per_page=1" in read.call_args_list[1].args[0]
    write.assert_called_once_with(["gh", "api", "-X", "PUT", f"repos/{repo}/pulls/1/update-branch",
                                   "-f", f"expected_head_sha={head['sha']}", "--silent"], check=True)
    for responses in [(0,), (1, pending, pending, pending), (1, dict(pr, labels=[])),
                      (1, dict(pr, head=dict(head, sha="b" * 40)))]:
        run([[pr]], *responses)
        write.assert_not_called()

    conflict = dict(pr, mergeable=False)
    run([[pr]], 1, conflict, [[]])
    body = write.call_args.args[0][-2]
    assert body.startswith("body=@dev ") and f"repos/{repo}/issues/1/comments" in write.call_args.args[0]
    run([[pr]], 1, conflict, [[], [{"body": body[5:], "user": {"login": "sync[bot]"}}]])
    write.assert_not_called()

    write.side_effect = [subprocess.CalledProcessError(1, "gh"), None]
    with pytest.raises(SystemExit, match=r"failed for PRs \[1\]"):
        run([[pr, dict(pr, number=2)]], 1, pr, 1, dict(pr, number=2))
    assert f"repos/{repo}/pulls/2/update-branch" in write.call_args.args[0]


def test_release_candidate_and_native_acceptance_contracts():
    from scripts.verify_packaged_update import SCENARIOS

    rc_jobs = workflow("release-candidate.yml")["jobs"]
    native_wf = workflow("native-acceptance.yml")
    native_jobs = native_wf["jobs"]

    key = "candidate_artifact_id"
    step = "native_input"
    producer = rc_jobs["candidate"]
    assert producer["outputs"][key] == "${{ steps." + step + ".outputs.artifact-id }}"
    upload = next(item for item in producer["steps"] if item.get("id") == step)
    assert upload["uses"] == "actions/upload-artifact@v4"
    assert rc_jobs["native"]["with"][key] == "${{ needs.candidate.outputs." + key + " }}"
    consumer = native_jobs["native"]
    download = next(item for item in consumer["steps"] if item.get("uses") == "actions/download-artifact@v4")
    assert "inputs." + key in download["with"]["artifact-ids"]
    assert "name" not in download["with"]
    assert download["with"]["merge-multiple"] == "true"

    assert native_jobs["native"]["strategy"]["matrix"]["include"] == "${{ fromJSON(inputs.platforms) }}"
    defaults = json.loads(native_wf["on"]["workflow_call"]["inputs"]["platforms"]["default"])
    assert {item["target"] for item in defaults} == {"linux-x64", "win32-x64"}
    candidate_native = rc_jobs["native"]["with"]
    assert candidate_native["candidate"] == "true"
    assert {(item["os"], item["target"], item["wheel_tag"]) for item in json.loads(candidate_native["platforms"])} == {
        ("ubuntu-latest", "linux-x64", "manylinux_2_17_x86_64"),
        ("ubuntu-24.04-arm", "linux-arm64", "manylinux_2_17_aarch64"),
        ("windows-latest", "win32-x64", "win_amd64"),
        ("macos-15", "darwin-arm64", "macosx_13_0_arm64"),
        ("macos-15-intel", "darwin-x64", "macosx_13_0_x86_64"),
    }

    assert rc_jobs["candidate"]["outputs"]["prepared_artifact_id"] == "${{ steps.prepared.outputs.artifact-id }}"
    verified = rc_jobs["verified"]
    assert set(verified["needs"]) == {"plan", "candidate", "native"}
    gate = verified["steps"][0]
    assert gate["env"]["NATIVE_RESULT"] == "${{ needs.native.result }}"
    assert gate["run"] == 'test "$BUILD_RESULT" = success && test "$NATIVE_RESULT" = success'
    verified_dl = next(item for item in verified["steps"] if item.get("uses") == "actions/download-artifact@v4")
    assert verified_dl["with"]["artifact-ids"] == "${{ needs.candidate.outputs.prepared_artifact_id }}"
    assert verified_dl["with"]["merge-multiple"] == "true"
    assert "name" not in verified_dl["with"]

    assigned = []
    for name in ("native", "native_updates_1", "native_updates_2", "native_updates_3"):
        job = native_jobs[name]
        assert job["strategy"]["matrix"]["include"] == "${{ fromJSON(inputs.platforms) }}"
        run_cmds = "\n".join(item.get("run", "") for item in job["steps"])
        assert "scripts/verify_packaged_update.py" in run_cmds
        assigned.extend(re.findall(r"--scenario\s+([a-z-]+)", run_cmds))
    assert len(assigned) == len(SCENARIOS)
    assert set(assigned) == set(SCENARIOS)


def test_ci_concurrency_only_groups_first_pr_attempts_across_revisions():
    ci = workflow("ci.yml")
    concurrency = ci["concurrency"]
    assert concurrency["group"] == (
        "${{ github.workflow }}-${{ github.ref }}-"
        "${{ github.event_name == 'pull_request' && github.run_attempt == '1' && 'auto' || github.sha }}"
    )
    assert concurrency["cancel-in-progress"] == "true"
    assert ci["jobs"]["required"]["if"] == "${{ github.event_name != 'pull_request' || !cancelled() }}"


def test_ci_windows_jobs_and_sharding():
    jobs = workflow("ci.yml")["jobs"]

    installer = jobs["windows_installers"]
    assert installer["runs-on"] == "windows-latest"
    assert "native_required" in installer["if"] and "python_required" in installer["if"]
    assert "github.event_name != 'push'" in installer["if"]
    installer_cmds = [step.get("run", "") for step in installer["steps"]]
    assert any("tests/test_install_scripts.py" in cmd and "-n 2" in cmd for cmd in installer_cmds)
    assert not any(
        "tests/test_install_scripts.py" in step.get("run", "")
        for step in jobs["windows_process"]["steps"]
    )
    assert "windows_installers" in jobs["required"]["needs"]

    test_job = jobs["test"]
    stop_path = "tests/test_update_stop.py"
    assert test_job["strategy"]["matrix"]["include"] == "${{ fromJSON(needs.changes.outputs.python_test_matrix) }}"
    entries = list(PYTHON_TEST_MATRIX)
    windows = next(item for item in entries if item["os"] == "windows-latest" and not item.get("windows_clients"))
    for item in entries:
        assert (f"--ignore={stop_path}" in str(item["pytest_args"]).split()) == (item == windows)
    stop_steps = [step for step in test_job["steps"] if stop_path in step.get("run", "").split()]
    assert len(stop_steps) == 1
    assert stop_steps[0]["if"] == "steps.lane_active.outputs.run == 'true' && runner.os == 'Windows' && !matrix.windows_clients"
    assert "-n" not in stop_steps[0]["run"].split()

    setup_python = next(step for step in test_job["steps"] if step.get("uses") == "actions/setup-python@v5")
    assert setup_python["if"] == "steps.lane_active.outputs.run == 'true'"
    upload_timings = next(step for step in test_job["steps"] if step.get("name") == "Upload Python test timings")
    assert upload_timings["if"] == "always() && steps.lane_active.outputs.run == 'true'"
    assert upload_timings["with"]["if-no-files-found"] == "ignore"

    for job_name, test_file, shard_count in (
        ("windows_installers", "tests/test_install_scripts.py", 3),
        ("windows_update_jobs", "tests/test_update_jobs.py", 2),
    ):
        job = jobs[job_name]
        assert job["runs-on"] == "windows-latest"
        assert job["strategy"]["matrix"]["shard"] == [str(i) for i in range(1, shard_count + 1)]
        commands = [step.get("run", "") for step in job["steps"]]
        assert any(test_file in cmd and f"--shard=${{{{ matrix.shard }}}}/{shard_count}" in cmd for cmd in commands)
        assert job_name in jobs["required"]["needs"]


def test_ci_webui_lanes_coverage_and_tia_contracts():
    jobs = workflow("ci.yml")["jobs"]

    lanes = {"webui_checks", "webui_unit", "webui_browser"}
    assert any(step.get("run") == "bun run build" for step in jobs["webui_checks"]["steps"])
    assert lanes <= set(jobs["required"]["needs"])
    for name in lanes:
        assert jobs[name]["needs"] == "changes"
    strategy = jobs["webui_browser"]["strategy"]
    assert strategy["fail-fast"] == "false"
    assert strategy["matrix"]["shard"] == ["1", "2", "3", "4"]

    unit_steps = jobs["webui_unit"]["steps"]
    run = next(step for step in unit_steps if step.get("name") == "Run all unit tests with original coverage thresholds")
    assert run["run"] == (
        "bun run test:coverage --reporter=default --reporter=json "
        "--outputFile.json=test-results/unit/results.json"
    )
    upload = next(step for step in unit_steps if step.get("uses") == "actions/upload-artifact@v4")
    assert upload["if"] == "always()"
    assert "webui/coverage/coverage-summary.json" in upload["with"]["path"].splitlines()
    assert upload["with"]["if-no-files-found"] == "error"

    changes = jobs["changes"]
    assert changes["outputs"]["python_impact_mode"].endswith("|| 'full' }}")
    for lane_out in (
        "linux_isolated_required",
        "windows_core_required",
        "windows_clients_required",
        "windows_process_required",
        "windows_installers_required",
        "windows_update_jobs_required",
    ):
        assert changes["outputs"][lane_out].endswith("|| 'true' }}")
    matrix_expr = changes["outputs"]["python_test_matrix"]
    prefix = "${{ steps.python_impact.outputs.python_test_matrix || '"
    suffix = "' }}"
    assert matrix_expr.startswith(prefix) and matrix_expr.endswith(suffix)
    assert json.loads(matrix_expr.removeprefix(prefix).removesuffix(suffix)) == [
        dict(entry) for entry in PYTHON_TEST_MATRIX
    ]
    assert jobs["test"]["strategy"]["matrix"]["include"] == "${{ fromJSON(needs.changes.outputs.python_test_matrix) }}"
    assert any(
        step.get("name") == "Export Python coverage-context test map"
        and "github.event_name == 'push'" in step.get("if", "")
        and "scripts/ci_coverage_map.py" in step.get("run", "")
        for step in jobs["test"]["steps"]
    )
    assert any(
        step.get("name") == "Run affected WebUI unit tests"
        and "run-affected-unit.mjs" in step.get("run", "")
        for step in jobs["webui_unit"]["steps"]
    )
    assert any(
        "--impact-file=../.ci-impact/webui-impact.json" in step.get("run", "")
        for step in jobs["webui_browser"]["steps"]
    )


def test_ci_pytest_shard_collection_and_partitioning(tmp_path, monkeypatch):
    monkeypatch.delenv("PYTEST_ADDOPTS", raising=False)
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")

    roots_dir = tmp_path / "roots"
    roots_dir.mkdir()
    jobs = workflow("ci.yml")["jobs"]
    assert jobs["test"]["strategy"]["matrix"]["include"] == "${{ fromJSON(needs.changes.outputs.python_test_matrix) }}"
    windows = [item for item in PYTHON_TEST_MATRIX if item["os"] == "windows-latest"]
    (roots_dir / "pytest.ini").write_text("[pytest]\ntestpaths = tests nanobot/channels\n")
    files = {"tests/test_core.py", "tests/webui/test_webui.py", "nanobot/channels/demo/tests/test_demo.py"}
    for file in files:
        path = roots_dir / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("def test_example(): pass\n")
    collected_files = []
    for item in windows:
        targets = [arg for arg in str(item["pytest_args"]).split() if "/" in arg]
        result = subprocess.run(
            [sys.executable, "-m", "pytest", "--collect-only", "-q", *targets],
            cwd=roots_dir,
            check=True,
            capture_output=True,
            text=True,
        )
        collected_files.extend(line.split("::")[0] for line in result.stdout.splitlines() if "::test_example" in line)
    assert sorted(collected_files) == sorted(files)

    shard_dir = tmp_path / "shards"
    shard_dir.mkdir()
    test_file = shard_dir / "test_sample.py"
    test_file.write_text("\n".join(f"def test_case_{i}(): pass" for i in range(7)) + "\n")
    collected_items = []
    for shard in ("1/2", "2/2"):
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                "-p",
                "scripts.pytest_timing",
                f"--shard={shard}",
                "--collect-only",
                "-q",
                str(test_file),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        collected_items.extend(line.split("::")[-1] for line in result.stdout.splitlines() if "::test_case_" in line)
    assert len(collected_items) == 7
    assert set(collected_items) == {f"test_case_{i}" for i in range(7)}


def test_docker_upgrade_baseline_tracks_latest_stable_release():
    repo_root = Path(__file__).resolve().parents[2]
    ci_text = (WORKFLOWS / "ci.yml").read_text(encoding="utf-8")
    docker_steps = workflow("ci.yml")["jobs"]["docker"]["steps"]

    checkout_step = next(
        step for step in docker_steps
        if step.get("with", {}).get("path") == ".docker-baseline"
    )
    baseline_ref = checkout_step["with"]["ref"]
    assert re.fullmatch(r"[0-9a-f]{40}", baseline_ref), baseline_ref

    ref_comment_match = re.search(
        rf"^\s*ref:\s*{re.escape(baseline_ref)}\s*#\s*v(\d+\.\d+\.\d+)\s*$",
        ci_text,
        re.MULTILINE,
    )
    assert ref_comment_match is not None, "Expected '# vX.Y.Z' comment on .docker-baseline ref"
    baseline_version = ref_comment_match.group(1)

    build_step = next(
        step for step in docker_steps
        if step.get("with", {}).get("tags") == "nanobot:baseline"
    )
    for key in ("cache-from", "cache-to"):
        cache_match = re.search(
            r"(?:^|,)scope=docker-baseline-v(\d+\.\d+\.\d+)(?:,|$)",
            build_step["with"][key],
        )
        assert cache_match is not None, f"Missing docker-baseline-vX.Y.Z scope in {key}"
        assert cache_match.group(1) == baseline_version

    smoke_text = (repo_root / "scripts/docker_upgrade_smoke.py").read_text(encoding="utf-8")
    default_match = re.search(
        r"""["']--baseline-version["']\s*,\s*default=["'](\d+\.\d+\.\d+)["']""",
        smoke_text,
    )
    assert default_match is not None, "Missing --baseline-version default in scripts/docker_upgrade_smoke.py"
    assert default_match.group(1) == baseline_version

    try:
        tag_result = subprocess.run(
            ["git", "tag", "--list", "v*.*.*"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        return
    if tag_result.returncode != 0:
        return
    stable_tags = [
        (tuple(int(part) for part in match.groups()), tag)
        for line in tag_result.stdout.splitlines()
        if (tag := line.strip()) and (match := re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", tag))
    ]
    if not stable_tags:
        return

    _, latest_tag = max(stable_tags)
    assert f"v{baseline_version}" == latest_tag
    rev_result = subprocess.run(
        ["git", "rev-list", "-n", "1", latest_tag],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=True,
    )
    assert rev_result.stdout.strip() == baseline_ref
