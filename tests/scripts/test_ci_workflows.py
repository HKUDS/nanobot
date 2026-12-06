import json
import subprocess
import sys
from pathlib import Path

import yaml

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github/workflows"


def workflow(name):
    return yaml.load((WORKFLOWS / name).read_text(encoding="utf-8"), Loader=yaml.BaseLoader)


def test_native_consumers_receive_immutable_producer_ids():
    jobs = workflow("release-candidate.yml")["jobs"]
    key = "candidate_artifact_id"
    step = "native_input"
    producer = jobs["candidate"]
    assert producer["outputs"][key] == "${{ steps." + step + ".outputs.artifact-id }}"
    upload = next(item for item in producer["steps"] if item.get("id") == step)
    assert upload["uses"] == "actions/upload-artifact@v4"
    assert jobs["native"]["with"][key] == "${{ needs.candidate.outputs." + key + " }}"
    consumer = workflow("native-acceptance.yml")["jobs"]["native"]
    download = next(item for item in consumer["steps"] if item.get("uses") == "actions/download-artifact@v4")
    assert "inputs." + key in download["with"]["artifact-ids"]
    assert "name" not in download["with"]
    assert download["with"]["merge-multiple"] == "true"


def test_candidate_executes_all_five_native_wheels_without_expanding_pr_matrix():
    native = workflow("native-acceptance.yml")
    assert native["jobs"]["native"]["strategy"]["matrix"]["include"] == "${{ fromJSON(inputs.platforms) }}"
    defaults = json.loads(native["on"]["workflow_call"]["inputs"]["platforms"]["default"])
    assert {item["target"] for item in defaults} == {"linux-x64", "win32-x64"}
    candidate = workflow("release-candidate.yml")["jobs"]["native"]["with"]
    assert candidate["candidate"] == "true"
    assert {(item["os"], item["target"], item["wheel_tag"]) for item in json.loads(candidate["platforms"])} == {
        ("ubuntu-latest", "linux-x64", "manylinux_2_17_x86_64"),
        ("ubuntu-24.04-arm", "linux-arm64", "manylinux_2_17_aarch64"),
        ("windows-latest", "win32-x64", "win_amd64"),
        ("macos-15", "darwin-arm64", "macosx_13_0_arm64"),
        ("macos-15-intel", "darwin-x64", "macosx_13_0_x86_64"),
    }


def test_accepted_handoff_uses_the_producer_id_and_requires_native_success():
    jobs = workflow("release-candidate.yml")["jobs"]
    assert jobs["candidate"]["outputs"]["prepared_artifact_id"] == "${{ steps.prepared.outputs.artifact-id }}"
    verified = jobs["verified"]
    assert set(verified["needs"]) == {"plan", "candidate", "native"}
    gate = verified["steps"][0]
    assert gate["env"]["NATIVE_RESULT"] == "${{ needs.native.result }}"
    assert gate["run"] == 'test "$BUILD_RESULT" = success && test "$NATIVE_RESULT" = success'
    download = next(item for item in verified["steps"] if item.get("uses") == "actions/download-artifact@v4")
    assert download["with"]["artifact-ids"] == "${{ needs.candidate.outputs.prepared_artifact_id }}"
    assert download["with"]["merge-multiple"] == "true"
    assert "name" not in download["with"]


def test_ci_runs_for_distinct_revisions_do_not_cancel_each_other():
    concurrency = workflow("ci.yml")["concurrency"]
    assert concurrency["group"] == "${{ github.workflow }}-${{ github.ref }}-${{ github.sha }}"
    assert concurrency["cancel-in-progress"] == "true"


def test_windows_installer_matrix_has_an_independent_required_job():
    jobs = workflow("ci.yml")["jobs"]
    installer = jobs["windows_installers"]
    assert installer["runs-on"] == "windows-latest"
    assert "native_required" in installer["if"] and "python_required" in installer["if"]
    assert "github.event_name != 'push'" in installer["if"]
    commands = [step.get("run", "") for step in installer["steps"]]
    assert any("tests/test_install_scripts.py" in command and "-n 2" in command for command in commands)
    assert not any("tests/test_install_scripts.py" in step.get("run", "")
                   for step in jobs["windows_process"]["steps"])
    assert "windows_installers" in jobs["required"]["needs"]


def test_windows_pytest_shards_collect_each_root_once(tmp_path, monkeypatch):
    monkeypatch.delenv("PYTEST_ADDOPTS", raising=False)
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
    jobs = workflow("ci.yml")["jobs"]
    windows = [item for item in jobs["test"]["strategy"]["matrix"]["include"] if item["os"] == "windows-latest"]
    # An ini testpaths root behaves like an explicit CLI argument: --ignore on
    # the channels root itself doesn't stop pytest from collecting its tests.
    (tmp_path / "pytest.ini").write_text("[pytest]\ntestpaths = tests nanobot/channels\n")
    files = {"tests/test_core.py", "tests/webui/test_webui.py", "nanobot/channels/demo/tests/test_demo.py"}
    for file in files:
        path = tmp_path / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("def test_example(): pass\n")
    collected = []
    for item in windows:
        targets = [arg for arg in item["pytest_args"].split() if "/" in arg]
        result = subprocess.run([sys.executable, "-m", "pytest", "--collect-only", "-q", *targets],
                                cwd=tmp_path, check=True, capture_output=True, text=True)
        collected.extend(line.split("::")[0] for line in result.stdout.splitlines() if "::test_example" in line)
    assert sorted(collected) == sorted(files)


def test_windows_gateway_stop_checks_run_serially_without_losing_coverage():
    job = workflow("ci.yml")["jobs"]["test"]
    path = "tests/test_update_stop.py"
    entries = job["strategy"]["matrix"]["include"]
    windows = next(item for item in entries if item["os"] == "windows-latest" and not item.get("windows_clients"))
    for item in entries:
        assert (f"--ignore={path}" in item["pytest_args"].split()) == (item == windows)
    steps = [step for step in job["steps"] if path in step.get("run", "").split()]
    assert len(steps) == 1
    assert steps[0]["if"] == "runner.os == 'Windows' && !matrix.windows_clients"
    assert "-n" not in steps[0]["run"].split()


def test_webui_full_suite_lanes_run_in_parallel_and_are_all_required():
    jobs = workflow("ci.yml")["jobs"]
    lanes = {"webui_checks", "webui_unit", "webui_browser"}
    assert any(step.get("run") == "bun run build" for step in jobs["webui_checks"]["steps"])
    assert lanes <= set(jobs["required"]["needs"])
    for name in lanes:
        assert jobs[name]["needs"] == "changes"
    strategy = jobs["webui_browser"]["strategy"]
    assert strategy["fail-fast"] == "false"
    assert strategy["matrix"]["shard"] == ["1", "2", "3", "4"]


def test_webui_coverage_runs_the_full_suite_and_retains_native_reports():
    steps = workflow("ci.yml")["jobs"]["webui_unit"]["steps"]
    run = next(step for step in steps if step.get("name") == "Run all unit tests with original coverage thresholds")
    assert run["run"] == (
        "bun run test:coverage --reporter=default --reporter=json "
        "--outputFile.json=test-results/unit/results.json"
    )
    upload = next(step for step in steps if step.get("uses") == "actions/upload-artifact@v4")
    assert upload["if"] == "always()"
    assert "webui/coverage/coverage-summary.json" in upload["with"]["path"].splitlines()
    assert upload["with"]["if-no-files-found"] == "error"


def test_native_acceptance_shards_cover_every_packaged_update_scenario_once():
    import re

    from scripts.verify_packaged_update import SCENARIOS

    jobs = workflow("native-acceptance.yml")["jobs"]
    assigned = []
    for name in ("native", "native_updates_1", "native_updates_2", "native_updates_3"):
        job = jobs[name]
        assert job["strategy"]["matrix"]["include"] == "${{ fromJSON(inputs.platforms) }}"
        run_cmds = "\n".join(step.get("run", "") for step in job["steps"])
        assert "scripts/verify_packaged_update.py" in run_cmds
        assigned.extend(re.findall(r"--scenario\s+([a-z-]+)", run_cmds))
    assert len(assigned) == len(SCENARIOS)
    assert set(assigned) == set(SCENARIOS)


def test_windows_update_jobs_and_installers_are_sharded_and_required():
    jobs = workflow("ci.yml")["jobs"]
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


def test_pytest_shard_partitions_collected_items_without_loss(tmp_path, monkeypatch):
    monkeypatch.delenv("PYTEST_ADDOPTS", raising=False)
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
    test_file = tmp_path / "test_sample.py"
    test_file.write_text("\n".join(f"def test_case_{i}(): pass" for i in range(7)) + "\n")
    collected = []
    for shard in ("1/2", "2/2"):
        result = subprocess.run(
            [sys.executable, "-m", "pytest", "-p", "scripts.pytest_timing",
             f"--shard={shard}", "--collect-only", "-q", str(test_file)],
            check=True, capture_output=True, text=True,
        )
        collected.extend(line.split("::")[-1] for line in result.stdout.splitlines() if "::test_case_" in line)
    assert len(collected) == 7
    assert set(collected) == {f"test_case_{i}" for i in range(7)}


def test_tia_workflow_exports_coverage_map_on_main_and_defaults_fail_closed():
    jobs = workflow("ci.yml")["jobs"]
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
    test_steps = jobs["test"]["steps"]
    assert any(
        step.get("name") == "Export Python coverage-context test map"
        and "github.event_name == 'push'" in step.get("if", "")
        and "scripts/ci_coverage_map.py" in step.get("run", "")
        for step in test_steps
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
