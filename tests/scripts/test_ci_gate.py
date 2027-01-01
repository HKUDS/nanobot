import pytest

from scripts.ci_gate import check_results


def results(*domains):
    return {
        "changes": {"result": "success", "outputs": {
            f"{domain}_required": str(domain in domains).lower()
            for domain in ("python", "webui", "tui", "docker", "native")
        }},
        **{job: {"result": "skipped"} for job in (
            "test", "windows_process", "windows_installers", "windows_update_jobs",
            "webui_checks", "webui_unit", "webui_browser", "tui", "docker", "native",
        )},
    }


def test_documentation_needs_no_product_jobs():
    assert check_results(results(), "pull_request") == []


@pytest.mark.parametrize("result", ["failure", "cancelled", "skipped"])
@pytest.mark.parametrize("job", ["webui_checks", "webui_unit", "webui_browser"])
def test_selected_webui_job_must_succeed(job, result):
    needs = results("webui")
    for name in ("webui_checks", "webui_unit", "webui_browser"):
        needs[name]["result"] = "success"
    assert check_results(needs, "pull_request") == []
    needs[job]["result"] = result
    assert check_results(needs, "pull_request") == [f"{job}: required, got {result}"]


def test_native_runs_on_high_risk_pr_but_not_main_push():
    needs = results("native")
    assert check_results(needs, "pull_request")
    assert check_results(needs, "push") == []
    needs["native"]["result"] = "success"
    assert check_results(needs, "pull_request") == []


def test_failed_or_incomplete_selection_is_not_documentation_only():
    needs = results()
    needs["changes"]["result"] = "failure"
    assert check_results(needs, "pull_request")
    needs["changes"]["result"] = "success"
    del needs["changes"]["outputs"]["native_required"]
    assert check_results(needs, "pull_request")


def test_unexpected_failure_is_not_ignored():
    needs = results()
    needs["native"]["result"] = "cancelled"
    assert check_results(needs, "push")


def test_selected_windows_installers_are_required_independently_of_process_tests():
    needs = results("python", "native")
    for job in ("test", "windows_process", "native"):
        needs[job]["result"] = "success"
    assert check_results(needs, "pull_request") == [
        "windows_installers: required, got skipped",
        "windows_update_jobs: required, got skipped",
    ]
    needs["windows_installers"]["result"] = "success"
    needs["windows_update_jobs"]["result"] = "success"
    assert check_results(needs, "pull_request") == []
    needs["windows_installers"]["result"] = "skipped"
    needs["windows_update_jobs"]["result"] = "skipped"
    needs["native"]["result"] = "skipped"
    assert check_results(needs, "push") == []


def test_affected_mode_may_skip_unaffected_windows_lanes():
    needs = results("python", "native")
    needs["changes"]["outputs"]["windows_process_required"] = "false"
    needs["changes"]["outputs"]["windows_installers_required"] = "false"
    needs["changes"]["outputs"]["windows_update_jobs_required"] = "false"
    needs["test"]["result"] = "success"
    needs["native"]["result"] = "success"
    assert check_results(needs, "pull_request") == []

    needs["changes"]["outputs"]["windows_process_required"] = "invalid"
    assert check_results(needs, "pull_request") == ["Invalid lane selection: windows_process_required"]
