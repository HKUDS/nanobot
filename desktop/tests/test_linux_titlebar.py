"""Unit tests for the Linux GTK4/WebKit6 titlebar overlay without requiring GI at runtime."""

from __future__ import annotations

import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch


class _FakeOverlay:
    def __init__(self, **kwargs: object) -> None:
        self.kwargs = kwargs
        self.overlays: list[object] = []
        self.actions: list[tuple[str, object]] = []
        self.root: object = None
        self.settings: object = types.SimpleNamespace(props=types.SimpleNamespace(gtk_double_click_time=400))
        self.direction: object = None

    def add_overlay(self, widget: object) -> None:
        self.overlays.append(widget)

    def activate_action(self, name: str, param: object) -> None:
        self.actions.append((name, param))

    def get_root(self) -> object:
        return self.root

    def get_settings(self) -> object:
        return self.settings

    def get_direction(self) -> object:
        return self.direction


def _load_titlebar_module(monotonic: list[int], version):
    gdk = types.ModuleType("Gdk")
    gdk.ModifierType = types.SimpleNamespace(BUTTON1_MASK=1)  # type: ignore[attr-defined]

    glib = types.ModuleType("GLib")
    glib.get_monotonic_time = lambda: monotonic[0]  # type: ignore[attr-defined]

    gtk = types.ModuleType("Gtk")
    gtk.Overlay = _FakeOverlay  # type: ignore[attr-defined]
    gtk.Box = MagicMock()  # type: ignore[attr-defined]
    gtk.CssProvider = MagicMock()  # type: ignore[attr-defined]
    gtk.StyleContext = MagicMock()  # type: ignore[attr-defined]
    gtk.STYLE_PROVIDER_PRIORITY_APPLICATION = 600  # type: ignore[attr-defined]
    gtk.MenuButton = MagicMock()  # type: ignore[attr-defined]
    gtk.Spinner = MagicMock()  # type: ignore[attr-defined]
    gtk.WindowControls = MagicMock()  # type: ignore[attr-defined]
    gtk.WidgetPaintable = MagicMock()  # type: ignore[attr-defined]
    gtk.GestureClick = MagicMock(side_effect=lambda **kw: MagicMock(init_kwargs=kw))  # type: ignore[attr-defined]
    gtk.EventControllerMotion = MagicMock(side_effect=lambda **kw: MagicMock(init_kwargs=kw))  # type: ignore[attr-defined]
    gtk.Align = types.SimpleNamespace(START="start", CENTER="center", END="end")  # type: ignore[attr-defined]
    gtk.PackType = types.SimpleNamespace(START="start", END="end")  # type: ignore[attr-defined]
    gtk.PropagationPhase = types.SimpleNamespace(NONE="none", CAPTURE="capture")  # type: ignore[attr-defined]
    gtk.TextDirection = types.SimpleNamespace(RTL="rtl", LTR="ltr")  # type: ignore[attr-defined]

    webkit = types.ModuleType("WebKit")
    webkit.UserContentInjectedFrames = types.SimpleNamespace(TOP_FRAME="top")  # type: ignore[attr-defined]
    webkit.UserScriptInjectionTime = types.SimpleNamespace(START="start")  # type: ignore[attr-defined]
    webkit.UserStyleLevel = types.SimpleNamespace(USER="user")  # type: ignore[attr-defined]
    webkit.UserScript = MagicMock()  # type: ignore[attr-defined]
    webkit.UserStyleSheet = MagicMock()  # type: ignore[attr-defined]

    gi_repo = types.ModuleType("gi.repository")
    gi_repo.Gdk = gdk  # type: ignore[attr-defined]
    gi_repo.GLib = glib  # type: ignore[attr-defined]
    gi_repo.Gtk = gtk  # type: ignore[attr-defined]
    gi_repo.WebKit = webkit  # type: ignore[attr-defined]
    gi_mod = types.ModuleType("gi")
    gi_mod.version_info = version  # type: ignore[attr-defined]
    gi_mod.repository = gi_repo  # type: ignore[attr-defined]

    path = Path(__file__).parents[1] / "linux/titlebar.py"
    spec = importlib.util.spec_from_file_location("desktop_linux_titlebar_test", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {"gi": gi_mod, "gi.repository": gi_repo}):
        spec.loader.exec_module(module)
    return module, gtk, webkit


class LinuxTitlebarTests(unittest.TestCase):
    def _make_titlebar(self, monotonic: list[int], version=(3, 48, 0)):
        module, gtk, webkit = _load_titlebar_module(monotonic, version)
        window = MagicMock()
        surface = MagicMock()
        surface.show_window_menu.return_value = True
        window.get_surface.return_value = surface
        view = MagicMock()
        view.get_mapped.return_value = True
        view.get_uri.return_value = "http://127.0.0.1:8765/"
        manager = MagicMock()
        view.get_user_content_manager.return_value = manager
        bar = module.Titlebar(window, view, MagicMock(), lambda uri: uri.startswith("http://127.0.0.1:8765"))
        bar.root = window
        return module, bar, gtk, webkit, manager, surface

    def test_styles_dark_mode_close_hover_without_white_theme_flash_and_registers_script(self) -> None:
        monotonic = [1_000_000]
        module, bar, gtk, webkit, manager, _ = self._make_titlebar(monotonic)
        self.assertEqual(bar.kwargs["width_request"], 420)
        css = module.TITLEBAR_CSS.decode("utf-8")
        self.assertNotIn("@theme_bg_color", css)
        self.assertIn("button.close:hover", css)
        self.assertIn("#c42b1c", css)
        gtk.CssProvider.return_value.load_from_data.assert_called_once_with(module.TITLEBAR_CSS)
        manager.register_script_message_handler.assert_any_call("nanobotTitlebarDrag")
        manager.register_script_message_handler.assert_any_call("nanobotTitlebarMenu")
        webkit.UserScript.new.assert_called_once_with(
            module.TITLEBAR_SCRIPT,
            webkit.UserContentInjectedFrames.TOP_FRAME,
            webkit.UserScriptInjectionTime.START,
            None,
            None,
        )
        manager.add_script.assert_called_once_with(webkit.UserScript.new.return_value)
        self.assertIn("nanobotTitlebarDrag", module.TITLEBAR_SCRIPT)
        self.assertIn("nanobotTitlebarMenu", module.TITLEBAR_SCRIPT)
        self.assertIn("event.isTrusted", module.TITLEBAR_SCRIPT)
        self.assertIn("window.__nanobotTitlebarDragInstalled", module.TITLEBAR_SCRIPT)

    def test_right_click_opens_system_window_menu_with_popover_fallback(self) -> None:
        monotonic = [2_000_000]
        _, bar, _, _, _, surface = self._make_titlebar(monotonic)
        event = object()
        click = MagicMock()
        click.get_current_event.return_value = event

        # Below titlebar height is ignored.
        bar.context_pressed(click, 1, 120, 60)
        bar.window_menu(None, None)
        surface.show_window_menu.assert_not_called()
        bar.menu.popup.assert_not_called()

        # Inside top 48px invokes native Gdk.Toplevel.show_window_menu.
        bar.context_pressed(click, 1, 120, 20)
        bar.window_menu(None, None)
        surface.show_window_menu.assert_called_once_with(event)
        bar.menu.popup.assert_not_called()

        # When compositor declines, falls back to the GTK window menu popover.
        surface.show_window_menu.return_value = False
        bar.context_pressed(click, 1, 120, 20)
        bar.window_menu(None, None)
        bar.menu.popup.assert_called_once_with()

        # Stale presses outside the freshness window are rejected.
        bar.menu.popup.reset_mock()
        bar.context_pressed(click, 1, 120, 20)
        monotonic[0] += 500_000
        bar.window_menu(None, None)
        bar.menu.popup.assert_not_called()

        # Older PyGObject cannot wrap GTK 4's GdkEvent. Use the existing popover.
        _, old_bar, _, _, _, old_surface = self._make_titlebar(monotonic, version=(3, 42, 1))
        old_click = MagicMock()
        old_bar.context_pressed(old_click, 1, 120, 20)
        old_bar.window_menu(None, None)
        old_click.get_current_event.assert_not_called()
        old_surface.show_window_menu.assert_not_called()
        old_bar.menu.popup.assert_called_once_with()

    def test_double_click_maximizes_and_single_click_arms_drag_only_within_titlebar(self) -> None:
        monotonic = [3_000_000]
        _, bar, gtk, _, _, _ = self._make_titlebar(monotonic)
        bar.pressed(None, 2, 200, 16)
        bar.drag(None, None)
        self.assertEqual(bar.actions, [("window.toggle-maximized", None)])

        bar.pressed(None, 1, 220, 16)
        bar.drag(None, None)
        self.assertEqual(bar.drag_start, (220, 16))
        bar.pointer.set_propagation_phase.assert_called_with(gtk.PropagationPhase.CAPTURE)

        # Neither a page message alone nor a local press carried over from another page suffices.
        for mapped, uri, y, elapsed in (
            (False, "http://127.0.0.1:8765/", 16, 0),
            (True, "https://example.org/", 16, 0),
            (True, "http://127.0.0.1:8765/", 48, 0),
            (True, "http://127.0.0.1:8765/", 16, 500_000),
        ):
            with self.subTest(mapped=mapped, uri=uri, y=y, elapsed=elapsed):
                bar.view.get_mapped.return_value = mapped
                bar.view.get_uri.return_value = uri
                bar.pressed(None, 2, 200, y)
                bar.context_pressed(MagicMock(), 1, 200, y)
                monotonic[0] += elapsed
                bar.drag(None, None)
                bar.window_menu(None, None)
                self.assertEqual(bar.actions, [("window.toggle-maximized", None)])
                bar.root.get_surface.return_value.show_window_menu.assert_not_called()
                bar.menu.popup.assert_not_called()


if __name__ == "__main__":
    unittest.main()
