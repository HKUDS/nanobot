import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from scripts import beta_update


class BetaUpdateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.data = base / "data" / "chats.db"
        self.data.parent.mkdir()
        self.data.write_bytes(b"keep me")
        self.a, self.b, self.c = (letter * 40 for letter in "abc")
        self.releases = beta_update.Releases(base / "main", self.a)
        self.host = Mock()

    def build(self, sha, slot, work):
        binary = slot / "venv" / ("Scripts" if os.name == "nt" else "bin")
        binary.mkdir(parents=True)
        for name in ("python", "nanobot"):
            (binary / (name + ".exe" if os.name == "nt" else name)).touch()
        (slot / "venv/nanobot-application").touch()
        (slot / "payload").write_text(sha)
        (work / "temporary-wheel").write_bytes(b"cache")

    def update(self, sha, build=None):
        return self.releases.update(lambda: sha, build or self.build, self.host)

    def assert_clean(self, active):
        root = self.releases.root
        self.assertEqual(self.releases.current(), active)
        self.assertEqual({p.name for p in root.glob("r-*")}, set() if active == self.a else {"r-" + active})
        self.assertFalse((root / "work").exists())
        self.assertFalse((root / "pending").exists())
        self.assertEqual(self.data.read_bytes(), b"keep me")

    def test_consecutive_updates_keep_only_running_core_and_same_sha_is_free(self):
        self.update(self.b)
        self.update(self.c)
        self.assert_clean(self.c)
        self.host.reset_mock()
        self.update(self.c, Mock(side_effect=AssertionError))
        self.host.assert_not_called()
        self.assert_clean(self.c)

    def test_build_failure_does_not_stop_gateway_or_leave_scratch(self):
        self.update(self.b)
        self.host.reset_mock()
        def fail(sha, slot, work):
            self.build(sha, slot, work)
            raise RuntimeError("disk full")
        with self.assertRaisesRegex(RuntimeError, "disk full"):
            self.update(self.c, fail)
        self.host.assert_not_called()
        self.assert_clean(self.b)

    def test_failed_new_gateway_restores_previous_before_deleting_anything(self):
        self.update(self.b)
        def gateway(action):
            if action == "start" and self.releases.current() == self.c:
                self.assertTrue((self.releases.slot(self.b) / "payload").is_file())
                raise RuntimeError("WebUI not ready")
        self.host.side_effect = gateway
        with self.assertRaisesRegex(RuntimeError, "WebUI not ready"):
            self.update(self.c)
        self.assert_clean(self.b)

    def test_changed_selection_during_start_does_not_report_success(self):
        self.update(self.b)
        def host(action):
            if action == "start" and self.releases.current() == self.c:
                self.releases.select(self.b)
        self.host.side_effect = host
        with self.assertRaisesRegex(ValueError, "selection changed"):
            self.update(self.c)
        self.assert_clean(self.b)

    def test_interruption_during_activation_is_recovered_on_open(self):
        self.update(self.b)
        def interrupt(action):
            if action == "start":
                raise KeyboardInterrupt()
        self.host.side_effect = interrupt
        with self.assertRaises(KeyboardInterrupt):
            self.update(self.c)
        self.assertTrue((self.releases.root / "pending").is_file())
        self.host.side_effect = None
        self.releases.recover(self.host)
        self.assert_clean(self.b)

    def test_cleanup_retries_and_never_follows_links_or_touches_other_dirs(self):
        self.update(self.b)
        outside = self.data.parent
        (self.releases.root / "my-project").mkdir()
        try:
            os.symlink(outside, self.releases.slot(self.c), target_is_directory=True)
        except OSError:
            self.skipTest("symlink unavailable")
        (self.releases.root / "work").mkdir()
        self.releases.recover(self.host)
        self.assertTrue((self.releases.root / "my-project").is_dir())
        self.assert_clean(self.b)

    def test_pending_rollback_recovers_a_truncated_active_pointer(self):
        self.update(self.b)
        root = self.releases.root
        (root / "pending").write_bytes((root / "active").read_bytes())
        (root / "active").write_text(self.a)
        self.releases.recover(self.host)
        self.assert_clean(self.b)

    def test_invalid_pointer_stops_before_cleanup(self):
        self.update(self.b)
        (self.releases.root / "active").write_text("../data")
        with self.assertRaises(ValueError):
            self.releases.recover(self.host)
        self.assertTrue(self.releases.slot(self.b).is_dir())
        self.assertEqual(self.data.read_bytes(), b"keep me")

    def test_missing_selection_confirms_factory_restart_before_deleting_overlay(self):
        self.update(self.b)
        root = self.releases.root
        (root / "active").unlink()
        with self.assertRaisesRegex(OSError, "busy"):
            self.releases.recover(Mock(side_effect=OSError("busy")))
        self.assertTrue(self.releases.slot(self.b).is_dir())
        self.releases.recover(self.host)
        self.assert_clean(self.a)

    def test_incomplete_rollback_cannot_replace_a_working_selection(self):
        self.update(self.b)
        root = self.releases.root
        (root / "pending").write_text(self.a + "\n" + self.c)
        self.releases.slot(self.c).mkdir()
        self.host.reset_mock()
        with self.assertRaisesRegex(ValueError, "incomplete"):
            self.releases.recover(self.host)
        self.host.assert_not_called()
        self.assertTrue((root / "pending").is_file())
        self.assertEqual(self.releases.current(), self.b)
        self.assertTrue(self.releases.slot(self.b).is_dir())

    def test_dangling_control_links_are_not_treated_as_missing_files(self):
        self.update(self.b)
        root = self.releases.root
        self.host.reset_mock()
        for name in ("update.lock", "pending", "active"):
            with self.subTest(name=name):
                outside = self.data.parent / name
                path = root / name
                path.unlink(missing_ok=True)
                try:
                    path.symlink_to(outside)
                except OSError:
                    self.skipTest("symlink unavailable")
                try:
                    with self.assertRaises(ValueError):
                        self.releases.recover(self.host)
                finally:
                    path.unlink(missing_ok=True)
                self.assertFalse(outside.exists())
                self.assertTrue(self.releases.slot(self.b).is_dir())
        self.host.assert_not_called()

    def test_locked_old_file_is_retried_without_discarding_healthy_new_core(self):
        self.update(self.b)
        remove = beta_update.remove
        def locked(path):
            if path == self.releases.slot(self.b):
                raise PermissionError("in use")
            remove(path)
        with patch.object(beta_update, "remove", locked):
            self.assertRegex(self.update(self.c), "Updated to main ccccccc.*cleanup is pending")
            self.host.reset_mock()
            self.releases.recover(self.host)
            self.assertEqual(self.releases.current(), self.c)
            self.assertTrue(self.releases.slot(self.b).is_dir())
            self.assertFalse((self.releases.root / "work").exists())
            self.assertFalse((self.releases.root / "pending").exists())
            with self.assertRaisesRegex(OSError, "cleanup is pending"):
                self.update(self.b)
            self.host.assert_not_called()
        self.releases.recover(self.host)
        self.assert_clean(self.c)

    def test_cleanup_does_not_mask_a_failed_build(self):
        self.update(self.b)
        self.host.reset_mock()
        with patch.object(beta_update, "remove", side_effect=PermissionError("busy")):
            with self.assertRaisesRegex(RuntimeError, "disk full"):
                self.update(self.c, Mock(side_effect=RuntimeError("disk full")))
            self.releases.recover(self.host)
        self.host.assert_not_called()
        self.releases.recover(self.host)
        self.assert_clean(self.b)

    def test_a_new_installer_supersedes_old_overlay(self):
        self.update(self.b)
        replacement = beta_update.Releases(self.releases.root, self.c)
        replacement.recover(self.host)
        self.assertEqual(replacement.current(), self.c)
        self.assertFalse(self.releases.slot(self.b).exists())
        self.assertEqual(self.data.read_bytes(), b"keep me")

    def test_matching_installer_keeps_overlay_only_until_gateway_stop_is_confirmed(self):
        self.update(self.b)
        replacement = beta_update.Releases(self.releases.root, self.b)
        with self.assertRaisesRegex(OSError, "busy"):
            replacement.recover(Mock(side_effect=OSError("busy")))
        self.assertTrue((replacement.root / "pending").exists())
        self.assertTrue(replacement.slot(self.b).exists())
        replacement.recover(self.host)
        self.assertEqual(replacement.current(), self.b)
        self.assertFalse(replacement.slot(self.b).exists())
        self.assertEqual(self.data.read_bytes(), b"keep me")

    def test_menu_check_does_not_install_or_create_a_profile(self):
        with patch.object(beta_update, "github_json", side_effect=[
            {"sha": self.a}, {"workflow_runs": [{"head_sha": self.a, "conclusion": "success"}]},
        ]):
            status = beta_update.main_status(self.releases)
        self.assertEqual(status["status"], "Up to date · CI passed")
        self.assertIsNone(status["target"])
        self.assertFalse(self.releases.root.exists())

    def test_menu_compares_selected_revision_with_exact_ci_run(self):
        self.update(self.b)
        for outcome, label in [(None, "CI pending"), ("failure", "CI failed"), ("success", "Update available · CI passed")]:
            runs = [{"head_sha": self.c, "conclusion": outcome}]
            with patch.object(beta_update, "github_json", side_effect=[{"sha": self.c}, {"workflow_runs": runs}]):
                self.assertEqual(beta_update.main_status(self.releases), {
                    "current": self.b[:7], "latest": self.c[:7], "status": label,
                    "target": self.c if outcome == "success" else None,
                })
        self.assert_clean(self.b)

    def test_network_failure_preserves_known_versions_and_disables_update(self):
        for answers, latest in [([OSError()], "—"), ([{"sha": self.c}, OSError()], self.c[:7])]:
            with patch.object(beta_update, "github_json", side_effect=answers):
                status = beta_update.main_status(self.releases)
            self.assertEqual((status["current"], status["latest"], status["target"]), (self.a[:7], latest, None))
            self.assertIn("failed", status["status"])

    def test_update_never_silently_builds_a_different_green_commit(self):
        with patch.object(beta_update, "github_json", side_effect=[
            {"sha": self.c}, {"workflow_runs": [{"head_sha": self.c, "conclusion": "success"}]},
        ]):
            with self.assertRaisesRegex(ValueError, "main changed"):
                beta_update.green_main(self.b)

    def test_red_or_missing_ci_never_reaches_build(self):
        self.update(self.b)
        for runs in [[], [{"head_sha": self.c, "conclusion": "failure"}],
                     [{"head_sha": self.c, "conclusion": None}], [{"head_sha": self.a, "conclusion": "success"}]]:
            build, host = Mock(), Mock()
            with patch.object(beta_update, "github_json", side_effect=[{"sha": self.c}, {"workflow_runs": runs}]):
                with self.assertRaisesRegex(ValueError, "CI has not passed"):
                    self.releases.update(beta_update.green_main, build, host)
            build.assert_not_called()
            host.assert_not_called()
            self.assert_clean(self.b)

    def test_source_archive_uses_the_pinned_python_and_data_filter(self):
        work = self.releases.root.parent / "build"
        work.mkdir()
        uv = work / "uv"
        uv.touch()
        digest = beta_update.digest(uv)
        manifest = {"nanobot": {"constraintsSha256": digest}, "pythonVersion": "3.12.13",
                    "uv": {"executableSha256": digest}}
        slot = self.releases.slot(self.b)
        with patch.object(beta_update, "download"), patch("shutil.which", return_value="bun"), \
                patch.object(beta_update, "run", side_effect=[None, None, ValueError("stop here")]) as run:
            with self.assertRaisesRegex(ValueError, "stop here"):
                beta_update.build_core(self.b, slot, work, manifest, uv, uv)
        binary = "Scripts/python.exe" if os.name == "nt" else "bin/python"
        self.assertEqual(run.call_args.args[0], (slot / "venv" / binary, "-I", "-m", "tarfile",
                                                "--filter", "data", "-e", work / "main.tar.gz", work))

    def test_packaged_smoke_import_does_not_write_into_the_signed_app(self):
        bundle = Path(self.tmp.name) / "Test.app"
        tools = bundle / "Contents/Resources/runtime/main-update"
        tools.mkdir(parents=True)
        (tools / "beta_update.py").write_text("# packaged test worker")
        script = Path(__file__).resolve().parents[1] / "scripts/macos/smoke-beta-update.py"
        # Stop after importing the packaged worker; no gateway or network is involved.
        result = subprocess.run([sys.executable, "-E", script, bundle, "main"], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("release-manifest.json", result.stderr)
        self.assertFalse((tools / "__pycache__").exists())
