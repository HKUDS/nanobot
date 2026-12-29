import importlib.util
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from linux import startup
from linux.gateway import Gateway, browser_link, endpoints, owns_ports, same_origin

from scripts import beta_update


def config():
    return {
        "gateway": {"host": "127.0.0.1", "port": 18790},
        "channels": {"websocket": {
            "host": "127.0.0.1", "port": 8765, "enabled": True,
            "websocketRequiresToken": True, "tokenIssueSecret": "a&=# +",
        }},
    }


class LinuxDocumentTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.gateway = Gateway(self.root, beta=True)
        self.gateway.config.write_text(json.dumps(config()))
        self.owns = self.enterContext(patch("linux.gateway.owns_ports", return_value=True))
        status = "Running: yes\nPID: 123\nPort: 18790"
        self.status = self.enterContext(patch.object(self.gateway, "run", return_value=status))
        self.enterContext(patch("linux.gateway.ready", return_value=True))
        self.gateway.start(self.root)
        self.session = self.gateway.session
        self.http = self.enterContext(patch("linux.gateway.HTTPConnection"))

    def resolve(self):
        return self.gateway.document("AbC-12_=", self.session)

    def test_resolution_distinguishes_replacements_and_rejects_incomplete_replies(self):
        file = self.root / "花城 广州.pptx"
        file.write_bytes(b"slides")
        reply = self.http.return_value.getresponse.return_value
        body = json.dumps({"path": str(file)}).encode()
        reply.status, reply.length, reply.read.return_value = 200, 0, body
        original = self.resolve()
        self.assertEqual(original[0], file)
        self.http.return_value.request.assert_called_once_with("GET", "/api/webui/local-document", headers={
            "X-Nanobot-Auth": "a&=# +", "X-Nanobot-Document": "AbC-12_=",
        })
        file.rename(self.root / "original")
        file.write_bytes(b"slides")
        replaced = self.resolve()
        self.assertEqual(replaced[0], file)
        self.assertNotEqual(replaced, original)
        for status, remaining, payload in ((302, 0, body), (200, 1, body), (200, 0, body.ljust(8192) + b"x")):
            with self.subTest(status=status, remaining=remaining, size=len(payload)):
                reply.status, reply.length = status, remaining
                reply.read.side_effect = io.BytesIO(payload).read
                self.assertIsNone(self.resolve())

    def test_connection_still_belongs_to_the_running_gateway_before_sending(self):
        self.owns.reset_mock()
        self.owns.return_value = False
        self.assertIsNone(self.resolve())
        self.owns.assert_called_once_with("123", {18790, 8765})
        self.http.return_value.close.assert_called_once()
        self.owns.return_value = True
        self.status.return_value = "Running: yes\nPID: 456\nPort: 18790"
        self.http.return_value.connect.side_effect = lambda: self.gateway.start(self.root)
        self.assertIsNone(self.resolve())
        self.http.return_value.request.assert_not_called()

    def test_an_old_ticket_cannot_follow_a_restart_with_identical_settings(self):
        self.gateway.start(self.root)
        self.assertIsNone(self.resolve())
        self.http.assert_not_called()

    def test_invalid_ticket_or_changed_profile_never_connects(self):
        self.assertIsNone(self.gateway.document(str(self.root), self.session))
        for key, changed in (("port", 8767), ("tokenIssueSecret", "rotated")):
            data = config()
            data["channels"]["websocket"][key] = changed
            self.gateway.config.write_text(json.dumps(data))
            self.assertIsNone(self.resolve())
        for changed in ({"gateway": {"host": "127.0.0.1", "port": 1234}}, {"channels": {"websocket": None}}):
            data = config()
            data.update(changed)
            self.gateway.config.write_text(json.dumps(data))
            self.assertIsNone(self.resolve())
        self.http.assert_not_called()


class LinuxGatewayTests(unittest.TestCase):
    def test_missing_sandbox_identifies_the_dependency(self):
        with patch.object(subprocess, "run", side_effect=FileNotFoundError):
            with self.assertRaisesRegex(RuntimeError, "Install bubblewrap"):
                startup.check_webkit_sandbox()

    def test_sandbox_timeout_is_retryable_before_start(self):
        gateway = Mock(spec=Gateway, runtime=None)
        timeout = subprocess.TimeoutExpired("bwrap", 5)
        with patch.object(subprocess, "run", side_effect=[timeout, None]) as probe:
            with self.assertRaisesRegex(RuntimeError, "sandbox"):
                startup.launch(gateway, None, beta=False)
            gateway.start.assert_not_called()
            startup.launch(gateway, None, beta=False)
            gateway.start.assert_called_once_with(startup.APP)
            self.assertEqual(probe.call_count, 2)

    def test_blocked_sandbox_defers_beta_recovery_until_reload(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            factory = "a" * 40
            (root / "manifest.json").write_text(json.dumps({"nanobot": {"commit": factory}}))
            pending = root / "updates/pending"
            pending.parent.mkdir()
            saved = f"{factory}\n{factory}\n"
            pending.write_text(saved)
            gateway = Mock(spec=Gateway, runtime=None, profile=root)
            gateway.start.side_effect = lambda _: setattr(gateway, "session", object())
            denied = subprocess.CalledProcessError(1, "bwrap", stderr=b"setting up uid map: Permission denied")
            with patch.object(startup, "APP", root), patch.dict(sys.modules, beta_update=beta_update), \
                    patch.object(subprocess, "run", side_effect=[denied, None]):
                with self.assertRaisesRegex(RuntimeError, "sandbox"):
                    startup.launch(gateway, None, beta=True)
                gateway.stop.assert_not_called()
                gateway.start.assert_not_called()
                self.assertEqual(pending.read_text(), saved)
                startup.launch(gateway, None, beta=True)
                gateway.stop.assert_called_once_with(recovery=root)
                gateway.start.assert_called_once_with(root)
                self.assertFalse(pending.exists())

    @unittest.skipUnless(os.name == "posix", "POSIX profile permissions")
    def test_profile_is_private_before_webkit_creates_its_own_files(self):
        with tempfile.TemporaryDirectory() as directory:
            gateway = Gateway(Path(directory) / "new-profile", beta=True)
            self.assertEqual(gateway.profile.stat().st_mode & 0o777, 0o700)

    @unittest.skipUnless(Path("/proc/net/tcp").exists(), "Linux socket ownership")
    def test_only_this_process_listening_on_both_ports_counts(self):
        with socket.socket() as a, socket.socket() as b:
            for listener in a, b:
                listener.bind(("127.0.0.1", 0))
                listener.listen()
            ports = {a.getsockname()[1], b.getsockname()[1]}
            self.assertTrue(owns_ports(os.getpid(), ports))
            b.close()
            self.assertFalse(owns_ports(os.getpid(), ports))

    def test_occupied_port_never_starts_a_gateway_or_reuses_previous_url(self):
        with socket.socket() as busy, tempfile.TemporaryDirectory() as directory:
            busy.bind(("127.0.0.1", 0))
            busy.listen()
            data = config()
            data["channels"]["websocket"]["port"] = busy.getsockname()[1]
            root = Path(directory)
            (root / "config.json").write_text(json.dumps(data))
            gateway = Gateway(root, beta=False)
            gateway.session = "old"
            with patch.object(gateway, "run", return_value="Running: no") as run:
                with self.assertRaisesRegex(RuntimeError, "already in use"):
                    gateway.start(root)
                gateway.stop()
                self.assertEqual(run.call_count, 1)
            self.assertIsNone(gateway.session)

    def test_navigation_is_bound_to_the_local_origin(self):
        self.assertTrue(same_origin("http://127.0.0.1:8765/#/?test", 8765))
        for uri in ("file:///etc/hosts", "javascript:alert(1)", "https://127.0.0.1:8765",
                    "http://127.0.0.1:87650", "http://127.0.0.1:8765@foreign.test",
                    "http://127.0.0.1:8767", "http://localhost:8765"):
            self.assertFalse(same_origin(uri, 8765), uri)

    def test_browser_links_exclude_desktop_credentials(self):
        self.assertTrue(browser_link("https://example.org/guide?a=1#page"))
        for uri in ("https://user:pass@example.org/", "https://example.org/#/?%62ootstrapSecret=test",
                    "https://example.org/?nativeHostToken=test", "file:///tmp/example", "http://["):
            self.assertFalse(browser_link(uri), uri)

    def test_refuse_unsafe_profiles_without_rewriting_them(self):
        self.assertEqual(endpoints(config()), (18790, 8765, "a&=# +"))
        for key, value in (("host", "0.0.0.0"), ("port", 18790), ("port", True),
                           ("enabled", False), ("tokenIssueSecret", ""),
                           ("websocketRequiresToken", False), ("unixSocketPath", "/tmp/ws")):
            with self.subTest(key=key):
                data = config()
                data["channels"]["websocket"][key] = value
                with self.assertRaises(ValueError):
                    endpoints(data)
        data = config()
        data["gateway"]["host"] = "example.org"
        with self.assertRaises(ValueError):
            endpoints(data)

    def test_existing_profile_and_custom_workspace_survive_reopen(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "config.json"
            data = dict(config(), agents={"defaults": {"workspace": "/external"}})
            raw = json.dumps(data, indent=4)
            path.write_text(raw)
            gateway = Gateway(root, beta=False)
            status = "Running: yes\r\nPID: 123\r\nHealth Endpoint (18790): x\r\nWebUI Endpoint (8765): ok"
            with patch.object(gateway, "run", return_value=status) as run, \
                    patch("linux.gateway.owns_ports", return_value=True), \
                    patch("linux.gateway.ready", return_value=True):
                gateway.start(root)
                self.assertEqual(run.call_count, 1)
                expected = "http://127.0.0.1:8765/#/?bootstrapSecret=a%26%3D%23%20%2B"
                self.assertEqual(gateway.session.url, expected)
                self.assertNotIn("a&=# +", repr(gateway.session))
            self.assertEqual(path.read_text(), raw)

    def test_wrong_gateway_never_receives_bootstrap_or_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "config.json").write_text(json.dumps(config()))
            status = "Running: yes\nPID: 123\nHealth Endpoint (18790): ok\n"
            conflicts = ("PID: 123", "PID: ?", "pid: 456", "running: no", "Port: 18790",
                         "WebUI Endpoint (8767): wrong", "WebUI Endpoint (8765): ok\nWebUI Endpoint (8765): duplicate")
            invalid = ["Running: yes\nPID: 42\nPort: 18792", "Running: yes", "unknown"]
            for reply in invalid + [status + extra for extra in conflicts]:
                gateway = Gateway(root, beta=False)
                with (self.subTest(reply=reply), patch.object(gateway, "run", return_value=reply) as run,
                      patch("linux.gateway.owns_ports") as owns, patch("linux.gateway.ready")):
                    with self.assertRaises(RuntimeError):
                        gateway.start(root)
                    gateway.stop()
                    owns.assert_not_called()
                    self.assertEqual(run.call_count, 1)
                    self.assertIsNone(gateway.session)

    def test_profile_change_during_status_prevents_launch(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gateway = Gateway(root, beta=False)
            data = config()
            gateway.config.write_text(json.dumps(data))

            def status(*args):
                data["gateway"]["port"] = 18792
                gateway.config.write_text(json.dumps(data))
                return "Running: no"

            with patch.object(gateway, "run", side_effect=status) as run, patch("linux.gateway.require_available"):
                with self.assertRaises(RuntimeError):
                    gateway.start(root)
                run.assert_called_once_with(root, "gateway", "status")
                self.assertIsNone(gateway.runtime)

    def test_handoff_rechecks_profile_and_listeners_after_webui_probe(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gateway = Gateway(root, beta=False)
            status = "Running: yes\nPID: 123\nPort: 18790\nWebUI Endpoint (8765): ok"

            def ready(port, path):
                if path == "/":
                    data = config()
                    data["channels"]["websocket"]["tokenIssueSecret"] = "changed"
                    gateway.config.write_text(json.dumps(data))
                return True

            with patch.object(gateway, "run", return_value=status):
                for probe, listeners in ((ready, [True, True]), (None, [True, False])):
                    gateway.config.write_text(json.dumps(config()))
                    with (
                        self.subTest(probe=probe),
                        patch("linux.gateway.owns_ports", side_effect=listeners),
                        patch("linux.gateway.ready", side_effect=probe, return_value=True),
                    ):
                        with self.assertRaises(RuntimeError):
                            gateway.start(root)
                        self.assertIsNone(gateway.session)
                        self.assertIsNone(gateway.runtime)

    @unittest.skipUnless(os.name == "posix", "POSIX profile links")
    def test_stop_never_passes_an_aliased_config_to_the_gateway(self):
        for link in (Path.symlink_to, Path.hardlink_to):
            with self.subTest(link=link), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                gateway = Gateway(root, beta=True)
                other = root / "other.json"
                other.write_text(json.dumps(config()))
                link(gateway.config, other)
                gateway.runtime = root
                with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "Running: no")) as run:
                    with self.assertRaises(ValueError):
                        gateway.stop()
                    run.assert_not_called()
                self.assertEqual(gateway.runtime, root)

    def test_failed_stop_keeps_the_runtime_for_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gateway = Gateway(root, beta=True)
            for reply in (PermissionError(), "Running: yes", "", "Running: yes\nRunning: no"):
                gateway.runtime, gateway.session = root, "old"
                with patch.object(gateway, "run", side_effect=[reply, "Gateway stopped.\nRunning: no"]):
                    with self.assertRaises((OSError, RuntimeError)):
                        gateway.stop()
                    self.assertEqual(gateway.runtime, root)
                    self.assertIsNone(gateway.session)
                    gateway.stop()
                    self.assertIsNone(gateway.runtime)

    @unittest.skipUnless(os.name == "posix", "POSIX profile permissions and links")
    def test_first_run_publishes_only_private_valid_config_and_preserves_concurrent_edits(self):
        for beta, ports in ((False, (18790, 8765)), (True, (18792, 8767))):
            with self.subTest(beta=beta), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                gateway = Gateway(root, beta)
                template = config()

                def onboard(*args, config, template=template):
                    config.write_text(json.dumps(template))

                with patch.object(gateway, "run", side_effect=onboard):
                    template["channels"]["websocket"]["unixSocketPath"] = "/tmp/ws"
                    with self.assertRaises(ValueError):
                        gateway.onboard(root)
                    self.assertFalse(gateway.config.exists())
                    del template["channels"]["websocket"]["unixSocketPath"]
                    gateway.onboard(root)
                    raw = gateway.config.read_bytes()
                    health, web, secret = endpoints(json.loads(raw))
                    self.assertEqual((health, web), ports)
                    self.assertNotEqual(secret, "a&=# +")
                    self.assertEqual(gateway.config.stat().st_mode & 0o777, 0o600)
                    with self.assertRaises(FileExistsError):
                        gateway.onboard(root)
                    self.assertEqual(gateway.config.read_bytes(), raw)
                    self.assertEqual(list(root.iterdir()), [gateway.config])

    @unittest.skipUnless(os.name == "posix", "POSIX profile links")
    def test_onboard_does_not_rewrite_a_linked_template(self):
        for link in (Path.symlink_to, Path.hardlink_to):
            with self.subTest(link=link.__name__), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                other = root / "other"
                raw = json.dumps(config())
                other.write_text(raw)
                gateway = Gateway(root, beta=True)

                def onboard(*args, config, link=link, other=other):
                    link(config, other)

                with patch.object(gateway, "run", side_effect=onboard), self.assertRaises(ValueError):
                    gateway.onboard(root)
                self.assertEqual(other.read_text(), raw)
                self.assertFalse(gateway.config.exists())
                link(gateway.config, other)
                with patch.object(gateway, "run") as run, self.assertRaises(ValueError):
                    gateway.start(root)
                run.assert_not_called()

    def test_onboard_is_scoped_to_profile_and_no_inherited_core_config(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gateway = Gateway(root, beta=True)
            inherited = dict.fromkeys(("NANOBOT_GATEWAY__HOST", "nanobot_channels__websocket__port",
                                       "_NANOBOT_COMPLETE", "NANOBOT_DESKTOP_DOCUMENTS", "PIP_TARGET",
                                       "PYTHONUSERBASE", "UV_CONFIG_FILE", "CONDA_PREFIX"), "unrelated")
            with patch.dict(os.environ, inherited, DEMO_PROVIDER_TOKEN="test"), patch.object(subprocess, "run") as call:
                gateway.run(root, "onboard")
            argv = call.call_args.args[0]
            self.assertIn("--home", argv)
            self.assertIn(root, argv)
            self.assertIn(root / "config.json", argv)
            env = call.call_args.kwargs["env"]
            self.assertFalse(inherited.keys() & env.keys())
            self.assertEqual(env["DEMO_PROVIDER_TOKEN"], "test")
            self.assertEqual(env["VIRTUAL_ENV"], str(root / "venv"))
            gateway.config.write_text(json.dumps(config()))
            with patch.object(subprocess, "run") as start:
                gateway.run(root, "gateway", "--background")
            self.assertEqual(start.call_args.kwargs["env"]["NANOBOT_DESKTOP_DOCUMENTS"], "1")


class LinuxDesktopCloseGuardTests(unittest.TestCase):
    def _load_desktop_module(self):
        class FakeButton:
            def __init__(self, label, response):
                self.label = label
                self.response = response
                self.css_classes = []

            def add_css_class(self, name):
                self.css_classes.append(name)

        class FakeMessageDialog:
            instances = []

            def __init__(self, **kwargs):
                self.kwargs = kwargs
                self.buttons = []
                self.default_response = None
                self.handlers = {}
                self.presented = 0
                self.destroyed = False
                FakeMessageDialog.instances.append(self)

            def add_button(self, label, response):
                button = FakeButton(label, response)
                self.buttons.append(button)
                return button

            def set_default_response(self, response):
                self.default_response = response

            def connect(self, signal, handler):
                self.handlers[signal] = handler

            def present(self):
                self.presented += 1

            def destroy(self):
                self.destroyed = True

            def respond(self, response):
                self.handlers["response"](self, response)

        class FakeApplication:
            def __init__(self, **kwargs):
                self.kwargs = kwargs
                self.quit_called = False

            def quit(self):
                self.quit_called = True

        fake_gtk = types.SimpleNamespace(
            Application=FakeApplication,
            MessageDialog=FakeMessageDialog,
            ResponseType=types.SimpleNamespace(CANCEL=-6, OK=-5, APPLY=-10),
            ButtonsType=types.SimpleNamespace(OK=1),
        )
        fake_glib = types.SimpleNamespace(
            get_user_data_dir=lambda: str(self.root),
            get_user_cache_dir=lambda: str(self.root),
            get_language_names=lambda: ["en_US"],
            idle_add=lambda fn, *args: fn(*args),
        )
        fake_gi_repo = types.SimpleNamespace(
            Gio=types.SimpleNamespace(),
            GLib=fake_glib,
            Gtk=fake_gtk,
            WebKit=types.SimpleNamespace(),
        )
        fake_gi = types.ModuleType("gi")
        fake_gi.require_version = lambda *_: None
        fake_gi.repository = fake_gi_repo
        fake_edition = types.SimpleNamespace(ID="ai.nanobot.Desktop", NAME="Nanobot", BETA=False)
        fake_documents = types.SimpleNamespace(Documents=object)
        fake_titlebar = types.SimpleNamespace(Titlebar=object)

        linux_dir = Path(__file__).parents[1] / "linux"
        gateway_mod = sys.modules["linux.gateway"]
        startup_mod = sys.modules["linux.startup"]
        spec = importlib.util.spec_from_file_location("linux_desktop_main_under_test", linux_dir / "__main__.py")
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {
            "gi": fake_gi,
            "gi.repository": fake_gi_repo,
            "edition": fake_edition,
            "gateway": gateway_mod,
            "startup": startup_mod,
            "documents": fake_documents,
            "titlebar": fake_titlebar,
        }):
            spec.loader.exec_module(module)
        return module, FakeMessageDialog

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    def _make_app(self):
        module, dialogs = self._load_desktop_module()
        app = module.Desktop()
        app.window = Mock()
        app.content = Mock()
        app.view = object()
        app.placeholder = object()
        app.message = Mock()
        app.start_task = Mock()
        return app, module, dialogs

    def test_closing_with_running_gateway_prompts_before_stopping(self):
        app, module, dialogs = self._make_app()
        app.gateway.session = object()

        self.assertTrue(app.close())
        self.assertFalse(app.closing)
        app.start_task.assert_not_called()
        self.assertEqual(len(dialogs.instances), 1)
        dialog = dialogs.instances[0]
        self.assertEqual(dialog.presented, 1)
        self.assertEqual(dialog.default_response, module.Gtk.ResponseType.CANCEL)

        # Repeated close-request reuses the open confirmation dialog.
        self.assertTrue(app.close())
        self.assertEqual(len(dialogs.instances), 1)
        self.assertEqual(dialog.presented, 2)

        # Canceling keeps the gateway running.
        dialog.respond(module.Gtk.ResponseType.CANCEL)
        self.assertTrue(dialog.destroyed)
        self.assertIsNone(app.close_dialog)
        self.assertFalse(app.closing)
        app.start_task.assert_not_called()

        # Minimize hides the window to taskbar without stopping the gateway.
        self.assertTrue(app.close())
        minimize_dialog = dialogs.instances[1]
        minimize_dialog.respond(module.Gtk.ResponseType.APPLY)
        app.window.minimize.assert_called_once_with()
        self.assertFalse(app.closing)
        app.start_task.assert_not_called()

        # Confirming "Stop and Quit" shuts down the gateway.
        self.assertTrue(app.close())
        confirm_dialog = dialogs.instances[2]
        confirm_dialog.respond(module.Gtk.ResponseType.OK)
        self.assertTrue(app.closing)
        app.start_task.assert_called_once_with(app.gateway.stop, quitting=True)

    def test_close_during_reload_guards_gateway_until_stop_is_confirmed(self):
        app, module, dialogs = self._make_app()
        # Reload drops the WebUI session while the owned gateway keeps running.
        app.gateway.runtime = self.root
        app.busy = True
        app.close()
        self.assertFalse(app.closing)
        dialogs.instances[-1].respond(module.Gtk.ResponseType.CANCEL)
        app.finished(quitting=False, previous=None, message=None, error="Reload failed")
        app.start_task.assert_not_called()

        app.close()
        self.assertEqual(len(dialogs.instances), 2)
        dialogs.instances[-1].respond(module.Gtk.ResponseType.OK)
        app.start_task.assert_called_once_with(app.gateway.stop, quitting=True)
        app.finished(quitting=True, previous=None, message=None, error="Still running")
        app.close()
        self.assertEqual(len(dialogs.instances), 2)
        self.assertEqual(app.start_task.call_count, 2)

    def test_closing_without_active_session_or_after_confirmed_busy_task_does_not_prompt(self):
        app, _, dialogs = self._make_app()
        app.gateway.session = None

        self.assertTrue(app.close())
        self.assertEqual(dialogs.instances, [])
        self.assertTrue(app.closing)
        app.start_task.assert_called_once_with(app.gateway.stop, quitting=True)

        # Completing a busy task while already closing stops directly without re-prompting.
        app2, _, dialogs2 = self._make_app()
        app2.gateway.session = object()
        app2.busy = True
        app2.closing = True
        app2.finished(quitting=False, previous=None, message=None, error=None)
        self.assertEqual(dialogs2.instances, [])
        app2.start_task.assert_called_once_with(app2.gateway.stop, quitting=True)
