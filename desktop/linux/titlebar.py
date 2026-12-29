"""Share one row with the WebUI without putting a native hit target over its buttons."""

import gi
from gi.repository import Gdk, GLib, Gtk, WebKit

HEIGHT = 48
MIN_WIDTH = 420
DRAG = "nanobotTitlebarDrag"
MENU = "nanobotTitlebarMenu"

# GTK and the WebUI can have opposite light/dark preferences; avoid flashing an opaque light
# theme background over dark WebUI surfaces and give the close button crisp destructive contrast.
TITLEBAR_CSS = b"""
    .window-edge button {
        color: #848488;
        background: transparent;
        background-image: none;
        box-shadow: none;
    }
    .window-edge button:hover,
    .window-edge button:checked {
        background: rgba(132, 132, 136, 0.18);
        background-image: none;
        color: #9e9ea4;
    }
    .window-edge button:active {
        background: rgba(132, 132, 136, 0.28);
        background-image: none;
    }
    .window-edge button.close:hover,
    .window-edge windowcontrols button.close:hover {
        background: #c42b1c;
        background-image: none;
        color: #ffffff;
    }
    .window-edge button.close:active,
    .window-edge windowcontrols button.close:active {
        background: #a52417;
        background-image: none;
        color: #ffffff;
    }
"""

TITLEBAR_SCRIPT = """
(() => {
  if (window.top !== window || window.__nanobotTitlebarDragInstalled) return;
  window.__nanobotTitlebarDragInstalled = true;
  const nonDrag = 'button, a, input, select, textarea, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="combobox"], [role="textbox"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [contenteditable], [data-no-drag]';
  const isTopStrip = (target, clientY) => {
    const el = target instanceof Element ? target : target && target.parentElement;
    if (!el || el.closest(nonDrag)) return false;
    if (el.closest('[data-workspace-topbar], .startup-topbar')) return true;
    if (clientY < 0 || clientY >= 48) return false;
    return el === document.documentElement || el === document.body || Boolean(el.closest('[data-dialog-backdrop]'));
  };
  window.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isTrusted) return;
    if (!window.webkit?.messageHandlers?.nanobotTitlebarDrag) return;
    if (!document.querySelector('[data-dialog-backdrop], [role="menu"]')) return;
    if (!isTopStrip(event.target, event.clientY)) return;
    event.stopPropagation();
  }, true);
  document.addEventListener('mousedown', (event) => {
    if (event.defaultPrevented || event.button !== 0 || !event.isTrusted) return;
    const drag = window.webkit?.messageHandlers?.nanobotTitlebarDrag;
    if (!drag || !isTopStrip(event.target, event.clientY)) return;
    event.preventDefault();
    drag.postMessage(null);
  });
  document.addEventListener('contextmenu', (event) => {
    if (event.defaultPrevented || !event.isTrusted) return;
    const menu = window.webkit?.messageHandlers?.nanobotTitlebarMenu;
    if (!menu || !isTopStrip(event.target, event.clientY)) return;
    event.preventDefault();
    menu.postMessage(null);
  });
})();
"""


class Titlebar(Gtk.Overlay):
    def __init__(self, window, view, menu, is_local):
        super().__init__(width_request=MIN_WIDTH)
        self.view, self.is_local = view, is_local
        # Keep GTK's resize border, but let the page paint the entire client area.
        window.set_titlebar(Gtk.Box(visible=False))
        style = Gtk.CssProvider()
        style.load_from_data(TITLEBAR_CSS)
        Gtk.StyleContext.add_provider_for_display(
            window.get_display(), style, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        self.menu = Gtk.MenuButton(menu_model=menu, has_frame=False, tooltip_text="Window menu",
                                   valign=Gtk.Align.CENTER)
        self.set_updating(False)
        self.edges = []
        for side, align in ((Gtk.PackType.START, Gtk.Align.START), (Gtk.PackType.END, Gtk.Align.END)):
            row = Gtk.Box(halign=align, valign=Gtk.Align.START, height_request=HEIGHT)
            row.add_css_class("window-edge")
            if side == Gtk.PackType.END:
                row.append(self.menu)
                row.set_margin_end(6)
            else:
                row.set_margin_start(6)
            row.append(Gtk.WindowControls(side=side, valign=Gtk.Align.CENTER))
            self.add_overlay(row)
            edge = Gtk.WidgetPaintable.new(row)
            edge.connect("invalidate-size", self.layout_changed)
            self.edges.append(edge)

        view.get_settings().set_user_agent_with_application_details("nanobot-window", "overlay")
        self.manager = view.get_user_content_manager()
        self.manager.connect("script-message-received::" + DRAG, self.drag)
        self.manager.register_script_message_handler(DRAG)
        self.manager.connect("script-message-received::" + MENU, self.window_menu)
        self.manager.register_script_message_handler(MENU)
        self.manager.add_script(WebKit.UserScript.new(
            TITLEBAR_SCRIPT,
            WebKit.UserContentInjectedFrames.TOP_FRAME,
            WebKit.UserScriptInjectionTime.START,
            None,
            None,
        ))
        self.press = None
        self.drag_start = (0.0, 0.0)
        self.context_press = None
        self.click = Gtk.GestureClick(button=1, propagation_phase=Gtk.PropagationPhase.CAPTURE)
        self.click.connect("pressed", self.pressed)
        view.add_controller(self.click)
        self.context_click = Gtk.GestureClick(button=3, propagation_phase=Gtk.PropagationPhase.CAPTURE)
        self.context_click.connect("pressed", self.context_pressed)
        view.add_controller(self.context_click)
        self.pointer = Gtk.EventControllerMotion(propagation_phase=Gtk.PropagationPhase.NONE)
        self.pointer.connect("motion", self.motion)
        view.add_controller(self.pointer)

    def set_updating(self, updating):
        if updating:
            self.menu.set_child(Gtk.Spinner(spinning=True, tooltip_text="Building main…"))
        else:
            self.menu.set_icon_name("open-menu-symbolic")

    def layout_changed(self, *_):
        # Measure the user's decoration layout, including split or left-handed buttons.
        left, right = (edge.get_intrinsic_width() + 16 for edge in self.edges)
        if self.get_direction() == Gtk.TextDirection.RTL:
            left, right = right, left
        self.manager.remove_all_style_sheets()
        self.manager.add_style_sheet(WebKit.UserStyleSheet.new(
            f":root {{ --window-controls-left: {left}px; --window-controls-right: {right}px; }}",
            WebKit.UserContentInjectedFrames.TOP_FRAME, WebKit.UserStyleLevel.USER, None, None))

    def pressed(self, click, count, x, y):
        self.pointer.set_propagation_phase(Gtk.PropagationPhase.NONE)
        self.press = (count, x, y, GLib.get_monotonic_time()) if y < HEIGHT else None

    def context_pressed(self, click, count, x, y):
        self.context_press = None
        if y < HEIGHT:
            # GdkEvent is a fundamental type. Older PyGObject can crash trying to wrap it.
            event = click.get_current_event() if gi.version_info >= (3, 48) else None
            self.context_press = (event, GLib.get_monotonic_time())

    def drag(self, manager, message):
        # The page identifies empty space; only GTK can supply a real local press.
        press, self.press = self.press, None
        if not press or not self.view.get_mapped() or not self.is_local(self.view.get_uri() or ""):
            return
        count, x, y, started = press
        if GLib.get_monotonic_time() - started > self.get_settings().props.gtk_double_click_time * 1000:
            return
        if count == 2:
            self.activate_action("window.toggle-maximized", None)
        else:
            self.drag_start = x, y
            self.pointer.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)

    def window_menu(self, manager, message):
        # The page identifies empty space; only GTK can supply a real local secondary press.
        press, self.context_press = self.context_press, None
        if not press or not self.view.get_mapped() or not self.is_local(self.view.get_uri() or ""):
            return
        event, started = press
        if GLib.get_monotonic_time() - started > self.get_settings().props.gtk_double_click_time * 1000:
            return
        window = self.get_root()
        surface = window.get_surface() if window else None
        if not (surface and event and surface.show_window_menu(event)):
            self.menu.popup()

    def motion(self, controller, x, y):
        # Starting a compositor move on the first click would swallow double-clicks.
        if controller.get_current_event_state() & Gdk.ModifierType.BUTTON1_MASK:
            if not self.view.drag_check_threshold(*self.drag_start, x, y):
                return
            device = controller.get_current_event_device()
            window = self.get_root()
            dx, dy = window.get_surface_transform()  # include the resize border
            sx, sy = self.drag_start
            self.click.reset()  # The window manager takes the release.
            window.get_surface().begin_move(device, 1, sx + dx, sy + dy, controller.get_current_event_time())
        controller.set_propagation_phase(Gtk.PropagationPhase.NONE)
