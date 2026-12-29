"""Source guard for Windows browser entry points, complementing pipe execution tests."""

import unittest
from pathlib import Path


class BrowserHandoffWiringTests(unittest.TestCase):
    def test_webview_uses_the_native_caption_overlay(self):
        source = Path(__file__).parents[1] / "windows"
        window = (source / "DesktopWindow.cs").read_text(encoding="utf-8")
        titlebar = (source / "DesktopWindow.Titlebar.cs").read_text(encoding="utf-8")
        css = (source / "Titlebar.css").read_text(encoding="utf-8")
        self.assertIn("nanobot-window/overlay", window)
        self.assertIn("IsNonClientRegionSupportEnabled = true", window)
        self.assertIn("MinimumSize = new Size(420, 480);", window)
        self.assertNotIn("MinimumSize = new Size(800, 560);", window)
        self.assertIn("AddScriptToExecuteOnDocumentCreatedAsync", titlebar)
        self.assertIn("DwmSetWindowAttribute", titlebar)
        self.assertNotIn(':not(:has([role="dialog"], [role="menu"]))', css)
        self.assertIn(".startup-topbar", css)
        self.assertIn("[data-workspace-topbar]", css)
        self.assertIn("[data-dialog-backdrop]", css)
        self.assertIn('[role="dialog"]', css)
        self.assertIn('[role="menu"]', css)
        self.assertIn('[role="listbox"]', css)

    def test_macos_window_supports_half_screen_snap_and_document_start_drag(self):
        swift = (Path(__file__).parents[1] / "macos/DesktopWindowController.swift").read_text(encoding="utf-8")
        self.assertIn("NSSize(width: 420, height: 480)", swift)
        self.assertNotIn("NSSize(width: 800, height: 560)", swift)
        self.assertIn("addUserScript(WKUserScript(", swift)
        self.assertIn("injectionTime: .atDocumentStart", swift)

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


if __name__ == "__main__":
    unittest.main()
