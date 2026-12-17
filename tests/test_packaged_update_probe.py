import asyncio
import csv
import hashlib
import io
import json
import socket
import subprocess
import sys
import textwrap
from argparse import Namespace
from pathlib import Path
from zipfile import ZipFile, ZipInfo

import httpx
import pytest

from nanobot.release_feed import ReleaseFeed
from scripts import verify_packaged_update as probe
from scripts.verify_packaged_update import (
    Timings,
    canonical_records,
    digest,
    feed_records,
    fixture_wheel,
    replace_once,
)


def wheel(tmp_path, version, *, worker=b"# worker\n", fallback=b"# fallback\n",
          handoff=b"async def _prepare(directory):\n    try:\n        pass\n    except Exception:\n        raise\n"):
    path = tmp_path / f"nanobot_ai-{version}-py3-none-manylinux_2_17_x86_64.whl"
    with ZipFile(path, "w") as archive:
        archive.writestr(f"nanobot_ai-{version}.dist-info/METADATA", f"Name: nanobot-ai\nVersion: {version}\n")
        archive.writestr("nanobot/__init__.py", "# unchanged application\n")
        archive.writestr("nanobot/release_feed.py", "transport=transport or PinnedDNSAsyncTransport(),\n")
        archive.writestr("nanobot/update_worker.py", worker)
        archive.writestr("nanobot/update_handoff.py", handoff)
        archive.writestr("nanobot/update_fallback.py", fallback)
        binary = ZipInfo("nanobot/tui/bin/nanobot-tui")
        binary.external_attr = 0o100755 << 16
        archive.writestr(binary, b"native executable fixture")
    return path


def parallel_controller(tmp_path, monkeypatch, *, mode="success"):
    """Real stdlib-only controllers exercise orchestration, not native acceptance."""
    script = tmp_path / "fake_controller.py"
    script.write_text(f"MODE = {mode!r}\nTWO = {sorted(probe.TWO_JOURNEY_SCENARIOS)!r}\n" + textwrap.dedent('''\
        import argparse
        import hashlib
        import json
        import os
        import subprocess
        import sys
        import time
        from pathlib import Path

        parser = argparse.ArgumentParser()
        parser.add_argument("--wheel", type=Path)
        parser.add_argument("--commit")
        parser.add_argument("--output", type=Path)
        parser.add_argument("--workers", type=int)
        parser.add_argument("--scenario", action="append")
        parser.add_argument("--baseline-wheel")
        parser.add_argument("--dock", action="store_true")
        args = parser.parse_args()
        output, lane = args.output, args.output.parent
        output.mkdir()
        worker = int(lane.name[-1])
        def write(path, value):
            path.write_text(json.dumps(value), encoding="utf-8")
        keys = ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME",
                "XDG_DATA_HOME", "XDG_CACHE_HOME", "TMPDIR", "TMP", "TEMP", "PIP_INDEX_URL")
        write(lane / "environment.json", {"env": {key: os.environ.get(key) for key in keys},
              "workers": args.workers, "baseline_wheel": args.baseline_wheel,
              "isolated": sys.flags.isolated, "no_bytecode": sys.flags.dont_write_bytecode, "pid": os.getpid()})
        def wait_for_marker(path):
            deadline = time.monotonic() + 8
            while not path.exists():
                if time.monotonic() > deadline:
                    raise RuntimeError(f"Missing controller marker: {path}")
                time.sleep(0.02)
        peer = lane.parent / ("lane-2" if worker == 1 else "lane-1")
        (lane / "ready").touch()
        # A serial parent would time out here instead of ever starting lane 2.
        wait_for_marker(peer / "ready")
        secret = "temporary-api-token-must-stay-in-private-logs"
        print(secret, flush=True)
        print(secret, file=sys.stderr, flush=True)
        write(output / "packaged-update-timings.json", {"schema_version": 1, "clock": "perf_counter",
              "timings": [{"phase": "fixture", "scenario": args.scenario[0], "journey": 1,
                           "seconds": 0.01, "status": "failed" if MODE == "exit" and worker == 1 else "succeeded"}]})
        if MODE == "timeout" or (MODE == "exit-with-child" and worker == 1):
            # The descendant owns a real listener, even if its controller exits.
            child = "import json, socket, sys, time; from pathlib import Path; " \
                    "s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(); " \
                    "Path(sys.argv[1]).write_text(json.dumps(s.getsockname()[1])); " \
                    "deadline = time.monotonic() + 60; " \
                    "exec('while time.monotonic() < deadline and not Path(sys.argv[2]).exists(): time.sleep(0.02)')"
            subprocess.Popen([sys.executable, "-I", "-c", child,
                              str(lane / "listener.json"), str(lane / "stop-listener")])
            if MODE == "exit-with-child":
                deadline = time.monotonic() + 8
                while not (lane / "listener.json").exists():
                    if time.monotonic() > deadline:
                        raise RuntimeError("Descendant listener did not start")
                    time.sleep(0.02)
                raise SystemExit(92)
            time.sleep(60)
        if MODE == "exit" and worker == 1:
            raise SystemExit(91)
        results = []
        for scenario in args.scenario:
            result = {"scenario": scenario, "phase": "succeeded"}
            if scenario in TWO:
                result["subsequent_update"] = {"scenario": "upgrade", "phase": "succeeded"}
            if MODE == "missing-journey" and scenario == "import-failure":
                del result["subsequent_update"]
            case = output / scenario
            case.mkdir()
            write(case / "result.json", result)
            results.append(result)
        write(output / "packaged-update-report.json", {
            "target_sha256": "0" * 64 if MODE == "wrong-hash" else hashlib.sha256(args.wheel.read_bytes()).hexdigest(),
            "candidate_commit": args.commit, "version": "0.3.6", "scenarios": results})
        if MODE == "success" and worker == 1:
            wait_for_marker(peer / "finished")
        write(lane / "finished", {"peer_finished": (peer / "finished").exists()})
        '''), encoding="utf-8")
    monkeypatch.setattr(probe, "__file__", str(script))
    target = wheel(tmp_path, "0.3.6")
    baseline = wheel(tmp_path, "0.3.5")
    root = tmp_path / "evidence"
    root.mkdir()
    args = Namespace(wheel=target, baseline_wheel=baseline, output=root, commit="a" * 40,
                     workers=2, dock=False, scenario=None)
    return args, root, Timings(root / "packaged-update-timings.json")


@pytest.fixture
def history_root(tmp_path, monkeypatch):
    from nanobot.config.paths import get_runtime_subdir

    monkeypatch.setattr("nanobot.config.loader._current_config_path", tmp_path / "account/.nanobot/config.json")
    monkeypatch.setattr("nanobot.session.location.get_runtime_subdir", get_runtime_subdir)
    return tmp_path


async def test_native_history_fixture_reopens_without_mixing_model_and_display_data(history_root):
    from nanobot.session.manager import SessionManager
    from nanobot.webui.transcript import build_webui_thread_response

    probe.seed_history(history_root)
    sessions = SessionManager(history_root / "workspace")
    assert sessions.sessions_dir.is_relative_to(history_root / "account/.nanobot")
    records = canonical_records(sessions.sessions_dir / "sessions.sqlite3")
    assert len(records["sessions"]) == 3
    for key in ("websocket:mixed-history", "websocket:canonical-only"):
        assert sessions.read_session_file(key)["messages"] == [{"role": "user", "content": "配置和聊天不能丢失"}]
    assert sessions.read_session_file("websocket:display-only")["messages"] == []
    assert sessions._store.project_history("websocket:canonical-only", lambda history: history.all_facts()) == []
    for key in ("websocket:mixed-history", "websocket:display-only"):
        response = sessions._store.project_history(key, lambda history, key=key: build_webui_thread_response(key, history=history))
        assert response["completed_turn_ids"] == ["fixture-" + key.split(":", 1)[1]]
        assert {event.get("text") for event in response["events"]} >= {"配置和聊天不能丢失", "独立验收数据"}
    assert canonical_records(sessions.sessions_dir / "sessions.sqlite3") == records


async def test_upgrade_allows_only_the_paused_import_topic_and_preserves_history(history_root):
    from copy import deepcopy

    from nanobot.cli.legacy_heartbeat import import_heartbeat_task
    from nanobot.config.schema import Config
    from nanobot.cron.service import CronService
    from nanobot.session.manager import SessionManager

    probe.seed_history(history_root)
    workspace = history_root / "workspace"
    workspace.mkdir(exist_ok=True)
    source = workspace / "HEARTBEAT.md"
    source.write_text("# Heartbeat Tasks\n<!-- Add tasks below -->\n## Active Tasks\n", encoding="utf-8")
    sessions = SessionManager(workspace)
    database = sessions.sessions_dir / "sessions.sqlite3"
    before = canonical_records(database)
    config = Config()
    config.agents.defaults.workspace = str(workspace)
    cron = CronService(workspace / "cron/jobs.json")
    try:
        probe.assert_preserved_canonical(before, before, workspace, restored=True)
        with pytest.raises(AssertionError, match="missing Heartbeat import receipt"):
            probe.assert_preserved_canonical(before, before, workspace)
        await import_heartbeat_task(config, history_root / "account/.nanobot/config.json", cron, sessions)
        current = canonical_records(database)
        assert len(current["sessions"]) == len(before["sessions"]) + 1
        probe.assert_preserved_canonical(before, current, workspace)
        probe.assert_preserved_canonical(current, current, workspace)
        changed_message = deepcopy(current)
        changed_message["messages"][0][2] = '{"role":"user","content":"lost old content"}'
        with pytest.raises(AssertionError):
            probe.assert_preserved_canonical(before, changed_message, workspace)
        current["sessions"].append(["websocket:unrelated-topic"])
        with pytest.raises(AssertionError, match="only the imported task"):
            probe.assert_preserved_canonical(before, current, workspace)
    finally:
        await sessions.state.aclose()


def test_fixture_wheel_instrumentation_and_fault_seams(tmp_path):
    # Baseline instrumentation must not modify the target wheel and must keep valid RECORD entries.
    base_dir = tmp_path / "baseline_copy"
    base_dir.mkdir()
    source = wheel(base_dir, "0.3.6")
    before = digest(source)
    baseline = fixture_wheel(source, base_dir / "baseline", "0.3.5", feed=base_dir / "feed.json")
    assert digest(source) == before
    with ZipFile(source) as original, ZipFile(baseline) as copied:
        assert copied.read("nanobot/__init__.py") == original.read("nanobot/__init__.py")
        assert "nanobot/_acceptance_feed.py" not in original.namelist()
        assert copied.getinfo("nanobot/tui/bin/nanobot-tui").external_attr == original.getinfo("nanobot/tui/bin/nanobot-tui").external_attr
        records = csv.reader(io.StringIO(copied.read("nanobot_ai-0.3.5.dist-info/RECORD").decode()))
        for name, checksum, size in records:
            if checksum:
                assert int(size) == len(copied.read(name))
                assert checksum.startswith("sha256=")
    with pytest.raises(FileExistsError):
        fixture_wheel(source, base_dir / "baseline", "0.3.5", feed=base_dir / "feed.json")

    # Missing or duplicate fault seams must raise instead of silently claiming fault coverage.
    with pytest.raises(ValueError, match="seam changed"):
        replace_once(b"new worker", b"old worker", b"fault")
    with pytest.raises(ValueError, match="seam changed"):
        replace_once(b"old old", b"old", b"fault")

    # Windows CRLF packaged sources keep all fault injection seams reachable and valid Python.
    package = Path(__file__).resolve().parents[1] / "nanobot"

    def windows_source(name):
        return (package / name).read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")

    for scenario, marker in [
        ("worker-exit", b"os._exit(91)"),
        ("metadata-loss", b"os._exit(92)"),
        ("backup-failure", b"Injected backup write failure"),
        ("restore-interruption", b"Injected rename interruption"),
    ]:
        case_dir = tmp_path / f"fault_{scenario}"
        case_dir.mkdir()
        fault_source = wheel(
            case_dir,
            "0.3.6",
            worker=windows_source("update_worker.py"),
            fallback=windows_source("update_fallback.py"),
        )
        fault_before = digest(fault_source)
        fault_baseline = fixture_wheel(
            fault_source, case_dir / "baseline", "0.3.5", feed=case_dir / "feed.json", scenario=scenario,
        )
        with ZipFile(fault_baseline) as archive:
            name = "update_fallback.py" if scenario == "restore-interruption" else "update_worker.py"
            content = archive.read("nanobot/" + name)
            assert content.count(marker) == 1, scenario
            if scenario != "restore-interruption":
                assert repr(str(case_dir / "injected-fault")).encode() in content, scenario
            compile(content, name, "exec")
        assert digest(fault_source) == fault_before, scenario

    # Fixture preflight observer records error type/frame without exporting secrets and preserves refusal.
    preflight_dir = tmp_path / "preflight"
    preflight_dir.mkdir()
    secret = "sensitive-preflight-detail"
    handoff = f'''from pathlib import Path
async def _prepare(directory):
    try:
        raise ValueError({secret!r})
    except Exception:
        raise
'''.encode()
    preflight_source = wheel(preflight_dir, "0.4.1", handoff=handoff)
    preflight_baseline = fixture_wheel(preflight_source, preflight_dir / "baseline", "0.4.0", feed=preflight_dir / "feed.json")
    namespace = {}
    with ZipFile(preflight_baseline) as archive:
        exec(compile(archive.read("nanobot/update_handoff.py"), "update_handoff.py", "exec"), namespace)
    with pytest.raises(ValueError, match=secret):
        asyncio.run(namespace["_prepare"](preflight_dir))
    document = (preflight_dir / "acceptance-preflight.json").read_text()
    assert json.loads(document) == {"error_type": "ValueError", "frames": [["update_handoff.py", 4]],
                                    "stop_states": []}
    assert secret not in document


def test_local_release_feed_resolution_and_generation_succession(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock

    from packaging.tags import Tag

    from nanobot.release_feed import CATALOGUE_URL
    from nanobot.releases import ReleaseCatalogue

    for version, channel in [("0.3.6", "stable"), ("0.3.6.dev42", "preview")]:
        case_dir = tmp_path / f"feed_{channel}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            mp.setattr(ReleaseFeed, "_authorize", AsyncMock())
            candidate = wheel(case_dir, version)
            records = feed_records(candidate, "a" * 40)

            def respond(request, _records=records, _candidate=candidate):
                item = _records[str(request.url)]
                return httpx.Response(
                    200,
                    content=_candidate.read_bytes() if "file" in item else json.dumps(item["json"]).encode(),
                )

            async def check(_case_dir=case_dir, _channel=channel, _version=version, _candidate=candidate):
                async with ReleaseFeed(
                    _case_dir / "feed",
                    transport=httpx.MockTransport(respond),
                    supported_tags=[Tag("py3", "none", "manylinux_2_17_x86_64")],
                ) as feed:
                    target = await feed.latest(_channel)
                    assert target.version == _version
                    assert target.artifact.sha256 == hashlib.sha256(_candidate.read_bytes()).hexdigest()
                    await feed.revalidate(target)

            asyncio.run(check())

    # Consecutive feeds advance generation without rewriting a release.
    gen_dir = tmp_path / "generation"
    gen_dir.mkdir()
    intermediate = wheel(gen_dir, "0.3.6.dev0")
    target = wheel(gen_dir, "0.3.6.dev2")
    previous = ReleaseCatalogue.model_validate(feed_records(intermediate, "a" * 40)[CATALOGUE_URL]["json"])
    current = ReleaseCatalogue.model_validate(feed_records(target, "b" * 40, generation=2)[CATALOGUE_URL]["json"])
    current.validate_successor(previous)
    with pytest.raises(ValueError, match="newer generation"):
        current.model_copy(update={"generation": 1}).validate_successor(previous)


def test_probe_cli_guards_and_sanitized_failure_reporting(tmp_path):
    script = Path(probe.__file__).resolve()

    # Unisolated invocation refuses before creating output directory.
    unisolated_out = tmp_path / "unisolated-must-not-exist"
    unisolated = subprocess.run([sys.executable, str(script), "--output", str(unisolated_out)],
                                capture_output=True, text=True, timeout=10)
    assert unisolated.returncode == 2 and "python -I" in unisolated.stderr
    assert not unisolated_out.exists()

    # Non-positive worker count refuses before creating output directory.
    workers_out = tmp_path / "workers-must-not-exist"
    bad_workers = subprocess.run(
        [sys.executable, "-I", str(script), "--output", str(workers_out), "--workers", "0"],
        capture_output=True, text=True, timeout=10,
    )
    assert bad_workers.returncode == 2 and "--workers" in bad_workers.stderr
    assert not workers_out.exists()

    # Controller errors redact paths/credentials and omit tracebacks.
    cli_secret = "temporary-credential-must-not-appear"
    missing_target = tmp_path / (cli_secret + ".whl")
    missing = subprocess.run(
        [sys.executable, "-I", str(script), "--wheel", str(missing_target),
         "--commit", "a" * 40, "--output", str(tmp_path / "evidence")],
        capture_output=True, text=True, timeout=10,
    )
    assert missing.returncode != 0 and "FileNotFoundError" in missing.stderr
    assert cli_secret not in missing.stdout + missing.stderr
    assert "Traceback" not in missing.stderr

    # phase_failure reports failure details while stripping private values and unknown update phases.
    for idx, update_phase in enumerate(["handoff_failed", "private-value-must-not-be-exported"]):
        case_dir = tmp_path / f"phase_failure_{idx}"
        job = case_dir / "private-job"
        job.mkdir(parents=True)
        secret = "sensitive-token-must-stay-local"
        probe.write(case_dir / "launch.json", {"directory": str(job), "command": [secret]})
        probe.write(job / "status.json", {"phase": update_phase, "mutation_started": False, "message": secret})
        probe.write(job / "supervision.json", {"state": "needs_attention", "confirmation_id": secret})
        probe.write(job / "acceptance-preflight.json", {"error_type": "ReleaseFeedError", "message": secret,
                                                      "frames": [["release_feed.py", 300, secret], [secret, 2]],
                                                      "stop_states": ["busy", secret, "busy"]})
        probe.write(job / "acceptance-busy.json", {"active": True, "channel_delivery": False,
                                                  "pending_queues": secret, "message": secret})
        try:
            probe.replace_once(b"missing seam", b"needle", secret.encode())
        except ValueError as error:
            probe.phase_failure(case_dir, "verify", error)
        document = (case_dir / "phase-failure.json").read_text()
        record = json.loads(document)
        assert record["phase"] == "verify" and record["error_type"] == "ValueError"
        assert record["probe_lines"] and all(isinstance(line, int) for line in record["probe_lines"])
        assert record["update_phase"] == ("handoff_failed" if update_phase == "handoff_failed" else "incomplete")
        assert record["mutation_started"] is False and record["recovery_needs_attention"] is True
        assert record["preflight_error"] == "ReleaseFeedError" and record["preflight_frames"] == [["release_feed.py", 300]]
        assert record["stop_states"] == ["busy"]
        assert record["busy_flags"] == {"active": True, "channel_delivery": False}
        assert secret not in document and str(case_dir) not in document
        assert "private-value-must-not-be-exported" not in document


def test_timings_checkpoints_and_failure_cleanup_redaction(tmp_path, capsys):
    # Successful fixture checkpointing keeps timing and result schemas separate.
    ok_dir = tmp_path / "success"
    ok_dir.mkdir()
    capsys.readouterr()
    output = ok_dir / "packaged-update-timings.json"
    timings = Timings(output)
    source = wheel(ok_dir, "0.3.6")
    with timings.measure("scenario_total", scenario="upgrade"):
        with timings.measure("fixture", scenario="upgrade", journey=1):
            baseline = fixture_wheel(source, ok_dir / "baseline", "0.3.5", feed=ok_dir / "feed.json")
        checkpoint = json.loads(output.read_text())
        assert checkpoint["clock"] == "perf_counter"
        assert checkpoint["schema_version"] == 1
        assert len(checkpoint["timings"]) == 1
        assert checkpoint["timings"][0]["phase"] == "fixture"
        assert baseline.exists()
        for number in (1, 2):
            with timings.measure("verify", scenario="upgrade", journey=number):
                assert digest(source) != digest(baseline)
    records = json.loads(output.read_text())["timings"]
    assert [(row["phase"], row["journey"]) for row in records] == [
        ("fixture", 1), ("verify", 1), ("verify", 2), ("scenario_total", None)]
    assert all(row["status"] == "succeeded" and row["seconds"] >= 0 for row in records)
    assert records[-1]["seconds"] >= sum(row["seconds"] for row in records[:-1])
    assert not (ok_dir / "result.json").exists()
    assert not (ok_dir / "packaged-update-report.json").exists()
    stdout = capsys.readouterr().out
    assert "TIMING upgrade/1/fixture:" in stdout
    assert "TIMING upgrade/2/verify:" in stdout
    assert "TIMING upgrade/scenario_total:" in stdout

    # Failures across exit, timeout, and assertion persist failure status and cleanup without leaking secrets.
    for failure, error in [
        ("exit", subprocess.CalledProcessError),
        ("timeout", subprocess.TimeoutExpired),
        ("assertion", AssertionError),
    ]:
        case_dir = tmp_path / f"failure_{failure}"
        case_dir.mkdir()
        capsys.readouterr()
        case_output = case_dir / "packaged-update-timings.json"
        case_timings = Timings(case_output)
        secret = "sensitive-token-must-stay-local"
        with pytest.raises(error):
            with case_timings.measure("scenario_total", scenario="restart-failure"):
                try:
                    with case_timings.measure("worker", scenario="restart-failure", journey=2):
                        if failure == "assertion":
                            raise AssertionError(secret)
                        command = ("raise SystemExit(91)" if failure == "exit" else "import time; time.sleep(30)")
                        subprocess.run([sys.executable, "-I", "-c", command, secret], check=True,
                                       capture_output=True, timeout=0.1 if failure == "timeout" else 10)
                finally:
                    with case_timings.measure("cleanup", scenario="restart-failure"):
                        assert json.loads(case_output.read_text())["timings"][0]["status"] == "failed"
                        (case_dir / "cleaned").touch()
        assert (case_dir / "cleaned").exists(), failure
        document = case_output.read_text()
        fail_records = json.loads(document)["timings"]
        assert [(row["phase"], row["status"]) for row in fail_records] == [
            ("worker", "failed"), ("cleanup", "succeeded"), ("scenario_total", "failed")], failure
        assert all(row["seconds"] >= 0 for row in fail_records), failure
        assert fail_records[-1]["seconds"] >= sum(row["seconds"] for row in fail_records[:-1]), failure
        assert secret not in document, failure
        captured = capsys.readouterr()
        assert secret not in captured.out + captured.err, failure
        assert "TIMING restart-failure/2/worker:" in captured.out, failure
        assert "TIMING restart-failure/scenario_total:" in captured.out, failure


def test_parallel_lanes_scheduling_isolation_and_report_validation(tmp_path, monkeypatch, capsys):
    # Scenario grouping balances all 9 scenarios and 15 journeys across worker counts.
    scenarios = list(probe.SCENARIOS)
    assert probe.scenario_groups(scenarios, 1) == [scenarios]
    groups = probe.scenario_groups(scenarios, 2)
    assert groups == [
        ["upgrade", "skipped-preview", "import-failure", "backup-failure", "restore-interruption"],
        ["upgrade-again", "restart-failure", "worker-exit", "metadata-loss"],
    ]
    assert sorted(scenario for group in groups for scenario in group) == sorted(scenarios)
    assert [sum(1 + (scenario in probe.TWO_JOURNEY_SCENARIOS) for scenario in group) for group in groups] == [8, 7]
    assert probe.scenario_groups(["metadata-loss"], 2) == [["metadata-loss"]]
    for workers in (3, 4):
        worker_groups = probe.scenario_groups(scenarios, workers)
        assert len(worker_groups) == workers
        assert sorted(scenario for group in worker_groups for scenario in group) == sorted(scenarios)
        assert sum(1 + (scenario in probe.TWO_JOURNEY_SCENARIOS)
                   for group in worker_groups for scenario in group) == 15

    # Parallel controllers isolate environment/accounts, redact credentials, and merge in scenario order.
    ok_dir = tmp_path / "parallel_ok"
    ok_dir.mkdir()
    capsys.readouterr()
    with monkeypatch.context() as mp:
        args, root, timings = parallel_controller(ok_dir, mp)
        mp.setenv("PIP_INDEX_URL", "https://user:private-credential@example.invalid")
        original_hash = digest(args.wheel)
        results = probe.run_parallel(args, root, args.wheel, "0.3.6", original_hash, list(probe.SCENARIOS), timings)
    assert [result["scenario"] for result in results] == list(probe.SCENARIOS)
    assert sum(1 + ("subsequent_update" in result) for result in results) == 15
    assert digest(args.wheel) == original_hash
    assert not json.loads((root / "lane-2/finished").read_text())["peer_finished"]
    assert json.loads((root / "lane-1/finished").read_text())["peer_finished"]
    controllers = [json.loads((root / f"lane-{number}/environment.json").read_text()) for number in (1, 2)]
    assert controllers[0]["pid"] != controllers[1]["pid"]
    for number, controller in enumerate(controllers, 1):
        assert controller["workers"] == 1 and controller["isolated"] and controller["no_bytecode"]
        assert controller["baseline_wheel"] == str(args.baseline_wheel.resolve())
        for key, value in controller["env"].items():
            if key == "PIP_INDEX_URL":
                assert value is None
            else:
                assert Path(value).is_relative_to(root / f"lane-{number}")
    checkpoint = (root / "packaged-update-timings.json").read_text()
    records = json.loads(checkpoint)["timings"]
    assert [record.get("worker") for record in records] == [1, 2, None]
    assert records[-1]["phase"] == "parallel_total" and records[-1]["status"] == "succeeded"
    assert all(record["seconds"] >= 0 for record in records)
    captured = capsys.readouterr()
    assert "temporary-api-token" not in checkpoint + captured.out + captured.err
    assert "private-credential" not in checkpoint + captured.out + captured.err
    assert "temporary-api-token" in (root / "lane-1/controller.log").read_text()

    # Parallel reports must prove the original candidate hash and complete journey coverage.
    for mode, message in [("wrong-hash", "original candidate"), ("missing-journey", "every required")]:
        case_dir = tmp_path / f"report_{mode}"
        case_dir.mkdir()
        with monkeypatch.context() as mp:
            args, root, timings = parallel_controller(case_dir, mp, mode=mode)
            with pytest.raises(ValueError, match=message):
                probe.run_parallel(args, root, args.wheel, "0.3.6", digest(args.wheel), list(probe.SCENARIOS), timings)
        assert json.loads(timings.output.read_text())["timings"][-1]["status"] == "failed", mode


def test_parallel_lane_failures_deadlines_and_listener_cleanup(tmp_path, monkeypatch, capsys):
    from scripts.verify_installed_release import _wait_for_closed_listeners

    # Failing lane does not abort sibling lane cleanup and reports exit status without secrets.
    exit_dir = tmp_path / "exit"
    exit_dir.mkdir()
    capsys.readouterr()
    with monkeypatch.context() as mp:
        args, root, timings = parallel_controller(exit_dir, mp, mode="exit")
        with pytest.raises(RuntimeError, match="lane failed"):
            probe.run_parallel(args, root, args.wheel, "0.3.6", digest(args.wheel), list(probe.SCENARIOS), timings)
    assert (root / "lane-2/finished").exists()
    records = json.loads(timings.output.read_text())["timings"]
    assert [(record.get("worker"), record["status"]) for record in records] == [
        (1, "failed"), (2, "succeeded"), (None, "failed")]
    assert not (root / "packaged-update-report.json").exists()
    captured = capsys.readouterr()
    assert "status 91" in captured.out
    assert "temporary-api-token" not in timings.output.read_text() + captured.out + captured.err

    # Parallel deadline kills owned controller trees and closes their descendant listeners.
    timeout_dir = tmp_path / "timeout"
    timeout_dir.mkdir()
    capsys.readouterr()
    with monkeypatch.context() as mp:
        args, root, timings = parallel_controller(timeout_dir, mp, mode="timeout")
        mp.setattr(probe, "LANE_TIMEOUT", 5)
        with pytest.raises(RuntimeError, match="lane failed"):
            probe.run_parallel(args, root, args.wheel, "0.3.6", digest(args.wheel), list(probe.SCENARIOS), timings)
    ports = tuple(json.loads((root / f"lane-{number}/listener.json").read_text()) for number in (1, 2))
    _wait_for_closed_listeners(ports)
    assert json.loads(timings.output.read_text())["timings"][-1]["status"] == "failed"
    captured = capsys.readouterr()
    assert "deadline exceeded" in captured.out
    assert "temporary-api-token" not in timings.output.read_text() + captured.out + captured.err

    # An exited controller cannot leave a descendant listener running.
    child_dir = tmp_path / "exit_with_child"
    child_dir.mkdir()
    with monkeypatch.context() as mp:
        args, root, timings = parallel_controller(child_dir, mp, mode="exit-with-child")
        listener = root / "lane-1/listener.json"
        try:
            with pytest.raises(RuntimeError, match="lane failed"):
                probe.run_parallel(args, root, args.wheel, "0.3.6", digest(args.wheel), list(probe.SCENARIOS), timings)
            _wait_for_closed_listeners((json.loads(listener.read_text()),))
        finally:
            (root / "lane-1/stop-listener").touch()
            if listener.exists():
                _wait_for_closed_listeners((json.loads(listener.read_text()),))


def test_serial_dispatch_lane_cleanup_and_baseline_recovery_chains(tmp_path, monkeypatch):
    import scripts.build_tui_wheels

    # Abnormal lane cleanup runs via the host interpreter without depending on a mutable venv.
    for stop_failure in [False, True]:
        case_dir = tmp_path / f"cleanup_{stop_failure}"
        root = case_dir / "lane-1/run"
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        configs = []
        for scenario in ("upgrade", "metadata-loss"):
            config = root / scenario / "account/.nanobot/config.json"
            config.parent.mkdir(parents=True)
            config.write_text(json.dumps({"gateway": {"port": port}, "channels": {"websocket": {"port": port}}}))
            configs.append(config)
        calls = []

        def stop(command, _calls=calls, _stop_failure=stop_failure, **kwargs):
            _calls.append((command, kwargs))
            if _stop_failure and len(_calls) == 1:
                raise subprocess.CalledProcessError(1, command)

        with monkeypatch.context() as mp:
            mp.setattr(probe.subprocess, "run", stop)
            if stop_failure:
                with pytest.raises(RuntimeError, match="bounded cleanup"):
                    probe.cleanup_lane(root, ["upgrade", "worker-exit", "metadata-loss"])
            else:
                probe.cleanup_lane(root, ["upgrade", "worker-exit", "metadata-loss"])
        assert len(calls) == 2
        for (command, options), config in zip(calls, configs, strict=True):
            assert command == [sys.executable, "-I", "-B", "-m", "nanobot", "gateway", "stop", "--config", str(config)]
            assert options["env"]["HOME"] == str(config.parent.parent) and options["cwd"] == config.parents[2]
            assert options["check"] and options["timeout"] == 60
            assert options["stdout"] is options["stderr"]
        assert not (root / "managed").exists()

    # Single-scenario serial dispatch reports one lane and verifies candidate wheel immutability.
    for workers in [1, 2]:
        case_dir = tmp_path / f"dispatch_{workers}"
        case_dir.mkdir()
        target = wheel(case_dir, "0.3.6")
        with monkeypatch.context() as mp:
            mp.setattr(scripts.build_tui_wheels, "wheel_files", lambda *args, **kwargs: (
                {"nanobot/_build_commit.txt": b"a" * 40}, None, None))
            args = Namespace(wheel=target, baseline_wheel=None, output=case_dir / "serial", commit="a" * 40,
                             workers=workers, dock=False, scenario=["upgrade"])
            dispatch_calls = []

            def serial(args, root, selected, version, original_hash, scenarios, timings, _calls=dispatch_calls):
                _calls.append(root / "managed")
                return [{"scenario": "upgrade"}]

            mp.setattr(probe, "run_serial", serial)
            report = probe.run(args)
            assert dispatch_calls == [args.output / "managed"]
            assert (report["workers"], report["scenario_count"], report["journey_count"]) == (1, 1, 1)

            args.output = case_dir / "mutated"

            def mutate(*args, _target=target):
                _target.write_bytes(b"changed target")
                return [{"scenario": "upgrade"}]

            mp.setattr(probe, "run_serial", mutate)
            with pytest.raises(AssertionError):
                probe.run(args)

    # Serial lanes resolve baseline dependencies and keep recovery chains on the same venv.
    package = Path(__file__).resolve().parents[1] / "nanobot"
    worker_bytes = (package / "update_worker.py").read_bytes()
    fallback_bytes = (package / "update_fallback.py").read_bytes()
    for idx, (version, baseline_version) in enumerate([
        ("0.3.6", None), ("0.4.0", None), ("1.0.0", None), ("0.4.0", "0.3.5"),
    ]):
        case_dir = tmp_path / f"serial_lane_{idx}"
        case_dir.mkdir()
        target = wheel(case_dir, version, worker=worker_bytes, fallback=fallback_bytes)
        baseline = (wheel(case_dir, baseline_version, worker=worker_bytes, fallback=fallback_bytes)
                    if baseline_version else None)
        original_hash = digest(target)
        installations, dependencies, baselines, stages = [], [], [], {}

        def execute(
            command,
            _installations=installations,
            _dependencies=dependencies,
            _baselines=baselines,
            _stages=stages,
            **options,
        ):
            if "venv" in command:
                _installations.append(Path(command[-1]))
                Path(command[-1]).mkdir()
            elif "pip" in command:
                (_baselines if "--force-reinstall" in command else _dependencies).append(command)
            elif "--phase" in command:
                phase = command[command.index("--phase") + 1]
                case_root = Path(command[command.index("--output") + 1])
                rows = _stages.setdefault(case_root, [])
                rows.append((phase, command[0]))
                if phase == "prepare":
                    number = sum(stage == "prepare" for stage, _ in rows)
                    job = case_root / f"job-{number}"
                    job.mkdir()
                    probe.write(case_root / "launch.json", {"directory": str(job),
                                "command": ["fixture-worker", str(case_root), command[0]]})
                else:
                    case = probe.read(case_root / "case.json")
                    restored = case["scenario"] in probe.TWO_JOURNEY_SCENARIOS and case["scenario"] != "upgrade-again"
                    probe.write(case_root / "result.json", {
                        **case, "phase": "restored" if restored else "succeeded",
                        "running_version": case["baseline_version"] if restored else case["target_version"],
                    })
            elif command[0] == "fixture-worker":
                _stages[Path(command[1])].append(("worker", command[2]))
            elif "gateway" in command:
                case_root = Path(command[-1]).parents[2]
                _stages[case_root].append(("cleanup", command[0]))
            else:
                pytest.fail("Unexpected verifier subprocess")

        with monkeypatch.context() as mp:
            mp.setattr(probe.subprocess, "run", execute)
            results = []
            for worker, scenarios in enumerate(probe.scenario_groups(list(probe.SCENARIOS), 2), 1):
                root = case_dir / f"lane-{worker}/run"
                root.mkdir(parents=True)
                args = Namespace(baseline_wheel=baseline, commit="a" * 40, dock=False)
                results.extend(probe.run_serial(args, root, target, version, original_hash, scenarios,
                                                Timings(root / "packaged-update-timings.json")))
        assert len(installations) == len(set(installations)) == 2
        assert len(dependencies) == (0 if baseline_version else 2)
        assert len(baselines) == 9 and len(stages) == 9
        for command in baselines:
            assert ("--no-deps" in command) == (baseline_version is None)
            assert ("--only-binary=:all:" in command) == (baseline_version is not None)
        assert sum(1 + ("subsequent_update" in result) for result in results) == 15
        assert digest(target) == original_hash
        upgrade = next(result for result in results if result["scenario"] == "upgrade")
        assert upgrade["baseline_source_sha256"] == digest(baseline or target)
        assert upgrade["target_version"] == version
        if baseline_version:
            assert upgrade["baseline_version"] == baseline_version
            assert upgrade["baseline_kind"] == "instrumented historical wheel"
        for case_root, rows in stages.items():
            journeys = 1 + (case_root.name in probe.TWO_JOURNEY_SCENARIOS)
            assert [stage for stage, _ in rows] == ["prepare", "worker", "verify"] * journeys + ["cleanup"]
            interpreters = {python for _, python in rows}
            assert len(interpreters) == 1
            assert Path(next(iter(interpreters))).is_relative_to(case_root.parent / "managed")


def test_shared_pip_cache_lock_serializes_concurrent_processes(tmp_path):
    cache_dir = tmp_path / "pip-cache"
    script = textwrap.dedent("""\
        import sys
        from pathlib import Path

        sys.path.insert(0, sys.argv[1])
        from scripts.verify_packaged_update import _pip_cache_lock

        cache = Path(sys.argv[2])
        try:
            with _pip_cache_lock(cache, timeout=0.1):
                print("acquired")
        except TimeoutError:
            print("timed out")
    """)
    command = [sys.executable, "-c", script, str(Path(__file__).resolve().parents[1]), str(cache_dir)]

    def try_lock_in_child():
        return subprocess.run(command, check=True, capture_output=True, text=True, timeout=10).stdout.strip()

    with probe._pip_cache_lock(cache_dir):
        assert try_lock_in_child() == "timed out"
    assert try_lock_in_child() == "acquired"
