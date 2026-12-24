"""Source guard for Windows browser entry points, complementing pipe execution tests."""

import unittest
from pathlib import Path


class BrowserHandoffWiringTests(unittest.TestCase):
    def test_webview_uses_the_native_caption_overlay(self):
        source = Path(__file__).parents[1] / "windows"
        window = (source / "DesktopWindow.cs").read_text()
        self.assertIn("nanobot-window/overlay", window)
        self.assertIn("IsNonClientRegionSupportEnabled = true", window)
        self.assertNotIn("nanobot-window/standard", window)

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
