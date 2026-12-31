import os
import subprocess
import sys
import unittest
from unittest.mock import patch

from scripts import build_both


class DualBuildTests(unittest.TestCase):
    @patch("scripts.build_both.subprocess.run")
    def test_mac_builds_both_in_one_checkout_reusing_the_wheel(self, run):
        with patch.dict(os.environ, {"SKIP_WHEEL": "0"}):
            build_both.build("Darwin", "arm64")
        first, second = run.call_args_list
        self.assertEqual(first.args, second.args)
        self.assertEqual(first.args[0][-1], "macos-arm64")
        self.assertEqual([c.kwargs["env"]["DESKTOP_CHANNEL"] for c in (first, second)], ["stable", "beta"])
        self.assertEqual([c.kwargs["env"]["SKIP_WHEEL"] for c in (first, second)], ["0", "1"])
        self.assertTrue(all(c.kwargs["cwd"] == build_both.ROOT and c.kwargs["check"] for c in (first, second)))

    @patch("scripts.build_both.subprocess.run")
    def test_windows_reuses_the_factory_wheel(self, run):
        build_both.build("Windows", "AMD64")
        first, second = run.call_args_list
        self.assertEqual(first.args[0][-2:], ["-Channel", "stable"])
        self.assertEqual(second.args[0], first.args[0][:-1] + ["beta", "-SkipWheel"])

    @patch("scripts.build_both.subprocess.run", side_effect=subprocess.CalledProcessError(1, "build"))
    def test_failure_stops_before_the_second_channel(self, run):
        with self.assertRaises(subprocess.CalledProcessError):
            build_both.build("Darwin", "x86_64")
        self.assertEqual(run.call_count, 1)
        self.assertEqual(run.call_args.args[0][-1], "macos-x64")

    @patch("scripts.build_both.subprocess.run")
    def test_linux_uses_one_wheel_for_both_native_hosts(self, run):
        for machine in ("x86_64", "aarch64"):
            with self.subTest(machine=machine):
                run.reset_mock()
                build_both.build("Linux", machine)
                first, second = run.call_args_list
                builder = [sys.executable, "scripts/build_linux.py", "--channel"]
                self.assertEqual(first.args[0], builder + ["stable"])
                self.assertEqual(second.args[0], builder + ["beta", "--skip-wheel"])

    @patch("scripts.build_both.subprocess.run")
    def test_no_cross_platform_fallback(self, run):
        with self.assertRaises(SystemExit):
            build_both.build("Linux", "riscv64")
        run.assert_not_called()
