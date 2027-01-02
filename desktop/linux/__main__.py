"""Native GTK lifecycle around the core's own WebUI."""

import threading
import time
from pathlib import Path

import edition
import gi
from gateway import Gateway, browser_link, same_origin
from startup import beta_runtime, launch

gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
from documents import Documents  # noqa: E402
from gi.repository import Gio, GLib, Gtk, WebKit  # noqa: E402 - select GI versions first
from titlebar import Titlebar  # noqa: E402

PROFILE = Path(GLib.get_user_data_dir()) / edition.ID


class Desktop(Gtk.Application):
    def __init__(self):
        super().__init__(application_id=edition.ID)
        self.gateway = Gateway(PROFILE, edition.BETA)
        self.busy = self.closing = False
        self.window = None
        self.close_dialog = None

    def do_activate(self):
        if self.window:
            self.window.present()
            return
        self.window = Gtk.ApplicationWindow(application=self, title=edition.NAME,
                                            default_width=1160, default_height=760)
        self.window.connect("close-request", self.close)
        self.message = Gtk.Label(wrap=True, selectable=True, max_width_chars=64)
        self.placeholder = Gtk.WindowHandle(child=self.message)
        self.view = WebKit.WebView(network_session=WebKit.NetworkSession.new(
            str(PROFILE / "webkit"), str(Path(GLib.get_user_cache_dir()) / edition.ID)))
        self.view.connect("decide-policy", self.navigate)
        self.view.connect("web-process-terminated", self.terminated)
        menu = Gio.Menu()

        def item(name, label, callback):
            action = Gio.SimpleAction.new(name, None)
            action.connect("activate", lambda *_: callback())
            self.add_action(action)
            menu.append(label, "app." + name)

        item("reload", "Reload", self.open)
        if edition.BETA:
            self.target = None
            self.next_check = 0
            self.versions = Gio.Menu()
            menu.append_section(None, self.versions)
            item("update", "Update to main…", lambda: self.open(self.target))
        item("quit", "Quit", self.window.close)
        self.set_accels_for_action("app.quit", ["<Primary>q"])
        self.set_accels_for_action("app.reload", ["<Primary>r"])
        self.content = Titlebar(self.window, self.view, menu, self.is_local)
        Documents(self)
        if edition.BETA:
            self.content.menu.get_popover().connect("show", self.check_main)
        self.window.set_child(self.content)
        self.window.present()
        self.open()

    def is_local(self, uri):
        session = self.gateway.session
        return session and same_origin(uri, session.web)

    def navigate(self, view, decision, kind):
        if kind not in (WebKit.PolicyDecisionType.NAVIGATION_ACTION,
                        WebKit.PolicyDecisionType.NEW_WINDOW_ACTION):
            return False
        action = decision.get_navigation_action()
        uri = action.get_request().get_uri()
        if self.is_local(uri):
            return False
        decision.ignore()
        if (action.is_user_gesture() and not action.is_redirect() and self.is_local(view.get_uri() or "")
                and browser_link(uri)):
            Gio.AppInfo.launch_default_for_uri(uri, None)
        return True

    def terminated(self, *_):
        self.show("The desktop view stopped. Choose Reload to try again.")

    def show(self, text):
        self.message.set_text(text)
        self.content.set_child(self.placeholder)

    def check_main(self, *_):
        if self.busy or self.closing or time.monotonic() < self.next_check:
            return

        def checked(info):
            self.next_check = time.monotonic() + 30
            if self.closing:
                return
            self.versions.remove_all()
            self.versions.append("Current: " + info["current"], None)
            self.versions.append("Latest main: " + info["latest"], None)
            self.versions.append(info["status"], None)
            self.target = info["target"]
            enabled = self.target and self.gateway.session and not self.busy
            self.lookup_action("update").set_enabled(bool(enabled))

        def worker():
            from beta_update import main_status
            try:
                info = main_status(beta_runtime(PROFILE)[0])
            except (OSError, ValueError, KeyError):
                info = dict(current="—", latest="—", status="Check failed", target=None)
            GLib.idle_add(checked, info)

        self.next_check = float("inf")
        self.target = None
        self.lookup_action("update").set_enabled(False)
        self.versions.remove_all()
        self.versions.append("Checking main…", None)
        threading.Thread(target=worker, daemon=True).start()

    def open(self, update=None):
        if self.busy:
            return
        self.closing = False
        if update:
            self.target = None
            self.next_check = 0
            self.versions.remove_all()
            self.versions.append("Building " + update[:7] + "…", None)
            self.content.set_updating(True)
        else:
            self.show("Opening " + edition.NAME + "…")
        self.start_task(lambda: launch(self.gateway, update, beta=edition.BETA))

    def close(self, *_):
        if self.closing:
            return True if self.busy else self.stop_and_quit()
        # Reload clears the WebUI session without releasing the running gateway.
        if self.busy or self.gateway.runtime is not None or self.gateway.session is not None:
            self.confirm_close()
            return True
        return self.stop_and_quit()

    def confirm_close(self):
        if self.close_dialog:
            self.close_dialog.present()
            return
        langs = GLib.get_language_names()
        zh = bool(langs) and langs[0].startswith("zh")
        dialog = Gtk.MessageDialog(
            transient_for=self.window,
            modal=True,
            destroy_with_parent=True,
            text=f"停止 {edition.NAME} 并退出？" if zh else f"Stop {edition.NAME} and quit?",
            secondary_text=(
                "关闭此窗口会停止本地网关以及正在进行的任务和通道。如需在后台继续运行，请最小化窗口。"
                if zh else
                "Closing this window stops the local gateway and any active tasks or channels. "
                "Minimize the window to keep it running."
            ),
        )
        dialog.add_button("取消" if zh else "Cancel", Gtk.ResponseType.CANCEL)
        dialog.add_button("最小化" if zh else "Minimize", Gtk.ResponseType.APPLY)
        quit_button = dialog.add_button("停止并退出" if zh else "Stop and Quit", Gtk.ResponseType.OK)
        quit_button.add_css_class("destructive-action")
        dialog.set_default_response(Gtk.ResponseType.CANCEL)

        def responded(win, response):
            if self.close_dialog is win:
                self.close_dialog = None
            win.destroy()
            if response == Gtk.ResponseType.OK:
                self.stop_and_quit()
            elif response == Gtk.ResponseType.APPLY and self.window:
                self.window.minimize()

        self.close_dialog = dialog
        dialog.connect("response", responded)
        dialog.present()

    def stop_and_quit(self):
        if self.close_dialog:
            self.close_dialog.destroy()
            self.close_dialog = None
        self.closing = True
        self.show("Closing " + edition.NAME + "…")
        if not self.busy:
            self.start_task(self.gateway.stop, quitting=True)
        return True

    def start_task(self, task, quitting=False):
        previous = self.gateway.session

        def worker():
            try:
                message, error = task(), None
            except Exception as exc:
                message, error = None, str(exc)
            GLib.idle_add(self.finished, quitting, previous, message, error)

        self.busy = True
        if edition.BETA:
            self.lookup_action("update").set_enabled(False)
        threading.Thread(target=worker).start()

    def finished(self, quitting, previous, message, error):
        self.busy = False
        self.content.set_updating(False)
        if quitting:
            if error:
                self.show("Could not confirm shutdown. Close the window to retry.\n" + error)
            else:
                self.quit()
            return
        if self.closing:
            self.stop_and_quit()
            return

        session = self.gateway.session
        if session and (self.content.get_child() != self.view or previous is not session):
            # The worker can finish well before GTK delivers its callback.
            if session.current(self.gateway.config):
                self.content.set_child(self.view)
                self.view.load_uri(session.url)
            else:
                self.gateway.session = None
        if edition.BETA:
            self.lookup_action("update").set_enabled(bool(self.gateway.session and self.target))
        if not self.gateway.session:
            self.show((error or "The gateway changed during startup.") + "\nChoose Reload to retry.")
        elif message or error:
            dialog = Gtk.MessageDialog(transient_for=self.window, modal=True,
                                       buttons=Gtk.ButtonsType.OK, text=error or message)
            dialog.connect("response", lambda win, _: win.destroy())
            dialog.present()


if __name__ == "__main__":
    GLib.set_prgname(edition.ID)
    GLib.set_application_name(edition.NAME)
    raise SystemExit(Desktop().run())
