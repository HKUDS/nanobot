"""Source guard for Windows browser entry points, complementing pipe execution tests."""

import unittest
from pathlib import Path


class BrowserHandoffWiringTests(unittest.TestCase):
    def test_webview_uses_the_native_caption_overlay(self):
        source = Path(__file__).parents[1] / "windows"
        window = (source / "DesktopWindow.cs").read_text()
        self.assertIn("nanobot-window/overlay", window)
        self.assertIn("IsNonClientRegionSupportEnabled = true", window)

    def test_every_windows_url_sink_uses_protected_handoff(self):
        source = Path(__file__).parents[1] / "windows"
        for name in ("TerminalCommand.cs", "GatewayManager.cs", "DesktopWindow.cs"):
            with self.subTest(name=name):
                text = (source / name).read_text()
                self.assertIn("await BrowserHandoff.OpenAsync(", text)
                self.assertNotIn("UseShellExecute = true", text)

    def test_both_webview_external_routes_are_covered(self):
        text = (Path(__file__).parents[1] / "windows/DesktopWindow.cs").read_text()
        # Includes same-origin new-window requests, which can carry bootstrap data.
        self.assertEqual(text.count("await OpenExternalAsync(eventArgs.Uri);"), 2)

    def test_windows_tray_and_error_recovery_wiring(self):
        windows = Path(__file__).parents[1] / "windows"
        tray = (windows / "TrayAppContext.cs").read_text()
        window = (windows / "DesktopWindow.cs").read_text()
        self.assertIn("_notifyIcon.MouseClick +=", tray)
        self.assertNotIn("_notifyIcon.MouseDoubleClick", tray)
        self.assertIn("notifyOnSuccess: false", tray)
        self.assertIn("_exitItem.Enabled = !_quitting;", tray)
        self.assertIn("_desktopWindow.RetryRequested +=", tray)
        self.assertIn("_desktopWindow.ViewLogsRequested +=", tray)
        self.assertIn("_retryButton.Text = strings.Retry;", window)
        self.assertIn("_viewLogsButton.Text = strings.ViewLogs;", window)

    def test_macos_busy_menu_and_error_recovery_wiring(self):
        macos = Path(__file__).parents[1] / "macos"
        app = (macos / "NanobotDesktopApp.swift").read_text()
        window = (macos / "DesktopWindowController.swift").read_text()
        advanced_block = app.split('Menu("Advanced")', 1)[1].split("Divider()\n            Button(\"Quit", 1)[0]
        self.assertNotIn("}\n            .disabled(controller.isBusy)", advanced_block)
        self.assertIn('Button("View Logs") { controller.openLogs() }', advanced_block)
        self.assertNotIn('Button("View Logs") { controller.openLogs() }\n                    .disabled', advanced_block)
        self.assertIn('NSButton(title: "Retry"', window)
        self.assertIn('NSButton(title: "View Logs"', window)


if __name__ == "__main__":
    unittest.main()
