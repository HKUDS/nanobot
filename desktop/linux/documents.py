"""Ask the user before handing a gateway-verified local document to the desktop."""

import os
import threading
from http.client import HTTPException

from gateway import document_snapshot
from gi.repository import Gio, GLib, Gtk

OPEN = {".pdf", ".pptx", ".docx", ".xlsx", ".txt", ".md", ".csv", ".rtf"}


def can_open(file):
    return file.suffix.lower() in OPEN and not os.access(file, os.X_OK)


def reveal(file):
    try:
        Gio.bus_get_sync(Gio.BusType.SESSION).call_sync(
            "org.freedesktop.FileManager1", "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1",
            "ShowItems", GLib.Variant("(ass)", ([file.as_uri()], "")), None, Gio.DBusCallFlags.NONE, 3000)
        return True
    except GLib.Error:
        # Some desktop environments only support opening the containing folder.
        return Gio.AppInfo.launch_default_for_uri(file.parent.as_uri(), None)


def background(operation, respond):
    """Keep loopback reads and file manager IPC off GTK's event loop."""
    def run():
        try:
            result = operation()
        except (OSError, HTTPException, ValueError, KeyError, TypeError, RuntimeError, GLib.Error):
            result = False
        GLib.idle_add(respond, result)

    threading.Thread(target=run, daemon=True).start()


def choose(window, file, respond):
    zh = GLib.get_language_names()[0].startswith("zh")
    dialog = Gtk.MessageDialog(transient_for=window, modal=True, destroy_with_parent=True,
                               text=file.name, secondary_text=str(file.parent))
    dialog.add_button("取消" if zh else "Cancel", Gtk.ResponseType.CANCEL)
    dialog.add_button("在文件夹中显示" if zh else "Show in Folder", Gtk.ResponseType.APPLY)
    dialog.add_button("打开" if zh else "Open", Gtk.ResponseType.OK).set_sensitive(can_open(file))
    dialog.set_default_response(Gtk.ResponseType.CANCEL)
    def selected(win, action):
        win.destroy()
        respond(action)

    dialog.connect("response", selected)
    dialog.present()


class Documents:
    def __init__(self, app):
        self.app = app
        self.busy = False
        manager = app.view.get_user_content_manager()
        manager.connect("script-message-with-reply-received::nanobotDocument", self.request)
        manager.register_script_message_handler_with_reply("nanobotDocument", None)

    def request(self, manager, value, reply):
        app = self.app
        page = app.view.get_uri() or ""
        session = app.gateway.session

        def current():
            return (not app.busy and not app.closing and app.view.get_mapped()
                    and app.gateway.session is session
                    and app.view.get_uri() == page and app.is_local(page))

        if self.busy or not current() or not app.window.is_active() or not value.is_string():
            reply.return_error_message("Document unavailable")
            return True
        self.busy = True
        ticket = value.to_string()

        def finish(ok):
            self.busy = False
            reply.return_value(value.new_boolean(value.get_context(), ok))

        def resolve(original=None, action=None):
            if original is not None:
                if action not in (Gtk.ResponseType.APPLY, Gtk.ResponseType.OK):
                    return finish(True)
                if not current():
                    return finish(False)
            background(lambda: app.gateway.document(ticket, session), lambda doc: resolved(doc, original, action))

        def resolved(document, original, action):
            if not document or not current():
                return finish(False)
            file = document[0]
            if original is None:
                if not app.window.is_active():
                    return finish(False)
                return choose(app.window, file, lambda choice: resolve(document, choice))
            if original != document:
                return finish(False)

            def deliver():
                if app.gateway.session is not session or document_snapshot(file) != original:
                    return False
                if action == Gtk.ResponseType.APPLY:
                    return reveal(file)
                return can_open(file) and Gio.AppInfo.launch_default_for_uri(file.as_uri(), None)

            background(deliver, finish)

        resolve()
        return True
