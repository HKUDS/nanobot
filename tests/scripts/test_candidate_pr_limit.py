import json
import subprocess
from pathlib import Path
from unittest.mock import Mock

import pytest
import yaml


@pytest.fixture
def check_limit(monkeypatch, tmp_path):
    path = Path(__file__).resolve().parents[2] / ".github/workflows/candidate-pr-limit.yml"
    workflow = yaml.load(path.read_text(), Loader=yaml.BaseLoader)
    job = workflow["jobs"]["check"]
    assert workflow["on"]["pull_request_target"]["types"] == ["opened", "reopened"]
    assert job["permissions"] == {"pull-requests": "write"}
    assert job["environment"]["deployment"] == "false"
    step, = job["steps"]
    assert "uses" not in step and step["shell"] == "python"
    monkeypatch.setenv("GITHUB_REPOSITORY", "example/test")
    monkeypatch.setenv("CANDIDATES", "[42]")
    event = tmp_path / "event.json"
    monkeypatch.setenv("GITHUB_EVENT_PATH", str(event))
    write = Mock()
    monkeypatch.setattr(subprocess, "run", write)

    def run(*counts, number=11, action="opened", author=42):
        def pages(count):
            if count is None:
                raise subprocess.CalledProcessError(1, "gh")
            prs = [{"number": n, "user": {"id": 42}, "draft": n % 2 == 0}
                   for n in range(1, count + 1)]
            return json.dumps([prs[:5], prs[4:] + [{"number": 101, "user": {"id": 7}}]])

        read = Mock(side_effect=(pages(n) for n in counts))
        monkeypatch.setattr(subprocess, "check_output", read)
        dispatch = action == "audit"
        monkeypatch.setenv("GITHUB_EVENT_NAME", "workflow_dispatch" if dispatch else "pull_request_target")
        pr = {"user": {"id": author}, "number": number}
        event.write_text(json.dumps({"action": action, "pull_request": pr}))
        try:
            exec(step["run"], {})
        except SystemExit as exc:
            if exc.code != 0:
                raise
        return read

    return run, write


@pytest.mark.parametrize("count,number,action,close", [
    (9, 9, "opened", False), (10, 10, "opened", False), (11, 11, "opened", True),
    (12, 10, "opened", False), (11, 1, "reopened", True), (10, 1, "reopened", False),
    (12, 13, "opened", False), (11, 11, "synchronize", False),
])
def test_only_new_excess_pr_can_close(check_limit, count, number, action, close):
    run, write = check_limit
    run(count, count, number=number, action=action)
    if close:
        write.assert_called_once_with(
            ["gh", "api", "-X", "PATCH", f"repos/example/test/pulls/{number}",
             "-f", "state=closed", "--silent"], check=True,
        )
    else:
        write.assert_not_called()


def test_exempt_authors_and_manual_audit_never_write(check_limit):
    run, write = check_limit
    run(author=7).assert_not_called()
    run(10, action="audit")
    with pytest.raises(SystemExit, match="counts"):
        run(11, action="audit")
    write.assert_not_called()


def test_incomplete_or_changing_data_never_closes_a_pr(check_limit, monkeypatch):
    run, write = check_limit
    with pytest.raises(subprocess.CalledProcessError):
        run(11, None)
    with pytest.raises(SystemExit, match="changed"):
        run(11, 10)
    monkeypatch.setenv("CANDIDATES", '["42"]')
    with pytest.raises(ValueError, match="Invalid candidate"):
        run(11, 11)
    write.assert_not_called()
