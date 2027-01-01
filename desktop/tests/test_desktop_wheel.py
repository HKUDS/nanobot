"""The packaging entry points accept a pinned WebUI wheel, not a native CLI wheel."""

import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import Mock, patch
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_core_wheel
import pack_windows
import prepare_core
import release_manifest
import windows_runtime

ROOT = release_manifest.ROOT
MANIFEST = json.loads((ROOT / "release.json").read_text())
CORE = {"version": "0.5.0", "commit": "1" * 40}


class PackagingTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.script = self.root / "scripts/release_manifest.py"
        self.script.parent.mkdir()
        shutil.copy(ROOT / "scripts/release_manifest.py", self.script)
        shutil.copy(ROOT / "release.json", self.root)
        (self.root / "artifacts").mkdir()
        self.lock = self.root / "artifacts/core.lock.json"
        self.lock.write_text(json.dumps({
            "nanobot": CORE,
            "constraints": {name: "example==1\n" for name in MANIFEST["targets"]},
        }))


class DesktopReleaseInputsTests(PackagingTest):
    def test_linux_uses_the_pinned_uv_from_path(self):
        uv = self.root / "uv"
        uv.write_bytes(b"fixture")
        tools = MANIFEST["targets"]["linux-x64"]["uv"]
        version = tools["version"]
        with (
            patch.object(sys, "platform", "linux"),
            patch.object(release_manifest.platform, "machine", return_value="x86_64"),
            patch.object(release_manifest, "digest", return_value=tools["executableSha256"]),
            patch.object(shutil, "which", return_value=str(uv)),
            patch.object(subprocess, "check_output", return_value=f"uv {version} (fixture)") as command,
            patch.object(subprocess, "run") as fetch,
        ):
            self.assertEqual(prepare_core.fetch_uv(), uv)
            fetch.assert_not_called()
            command.assert_called_once_with([uv, "--version"], text=True)
            command.return_value = "uv 0.0.0"
            with self.assertRaisesRegex(SystemExit, f"uv {version}"):
                prepare_core.fetch_uv()

    def test_linux_rejects_wrong_architecture_before_running_uv(self):
        x64 = MANIFEST["targets"]["linux-x64"]["uv"]
        with (
            patch.object(sys, "platform", "linux"),
            patch.object(release_manifest.platform, "machine", return_value="aarch64"),
            patch.object(shutil, "which", return_value=str(self.root / "uv")),
            patch.object(release_manifest, "digest", return_value=x64["executableSha256"]),
            patch.object(subprocess, "check_output", return_value="uv " + x64["version"]) as command,
            self.assertRaisesRegex(SystemExit, "pinned uv"),
        ):
            prepare_core.fetch_uv()
        command.assert_not_called()

    def test_rejected_wheel_does_not_replace_the_previous_build(self):
        source = self.root / "source"
        (source / "nanobot/channels/tests").mkdir(parents=True)
        (source / "nanobot/channels/tests/test_network_proxy.py").touch()
        wheel_name = f"nanobot_ai-{CORE['version']}-py3-none-any.whl"
        previous = self.root / "resources/nanobot" / wheel_name
        previous.parent.mkdir(parents=True)
        previous.write_bytes(b"last good wheel")

        def build(argv, **kwargs):
            staged = Path(argv[-1])
            self.assertFalse((staged / "nanobot/channels/tests").exists())
            marker = staged / "nanobot/_build_commit.txt"
            self.assertEqual(marker.read_text().strip(), CORE["commit"])
            with ZipFile(staged.parent / wheel_name, "w") as wheel:
                wheel.writestr("nanobot/_build_commit.txt", "0" * 40)
                wheel.writestr("nanobot/web/dist/index.html", "<main>WebUI</main>")

        with (
            patch.object(build_core_wheel, "ROOT", self.root),
            patch.object(build_core_wheel, "CORE", source),
            patch.object(build_core_wheel, "LOCK", self.lock),
            patch.object(subprocess, "run", side_effect=build),
            self.assertRaisesRegex(SystemExit, "does not match the pinned nanobot source"),
        ):
            build_core_wheel.build_wheel(self.root / "uv", MANIFEST["pythonVersion"], CORE, store=True)

        self.assertEqual(previous.read_bytes(), b"last good wheel")
        self.assertFalse((source / "nanobot/_build_commit.txt").exists())
        self.assertEqual(list(self.lock.parent.iterdir()), [self.lock])

    @unittest.skipIf(sys.platform == "win32", "Symlink creation can require elevated privileges")
    def test_wheel_staging_cannot_write_through_linked_marker_or_output(self):
        source = self.root / "source"
        (source / "nanobot").mkdir(parents=True)
        marker = source / "nanobot/_build_commit.txt"
        other = self.root / "notes"
        other.write_bytes(b"keep")
        marker.symlink_to(other)
        with (
            patch.object(build_core_wheel, "ROOT", self.root),
            patch.object(build_core_wheel, "CORE", source),
            patch.object(build_core_wheel, "LOCK", self.lock),
            patch.object(subprocess, "run") as build,
        ):
            with self.assertRaisesRegex(SystemExit, "linked"):
                build_core_wheel.build_wheel(self.root / "uv", MANIFEST["pythonVersion"], CORE)
            self.assertEqual(other.read_bytes(), b"keep")
            marker.unlink()
            (self.root / "resources").symlink_to(source, target_is_directory=True)
            with self.assertRaisesRegex(SystemExit, "linked"):
                build_core_wheel.build_wheel(self.root / "uv", MANIFEST["pythonVersion"], CORE)
            build.assert_not_called()

    def test_tool_fetch_can_bootstrap_but_packaging_requires_a_lock(self):
        with patch.object(release_manifest, "LOCK", self.root / "missing"):
            tools = release_manifest.build_metadata("win-x64", tools_only=True)
            self.assertEqual(tools["uv"], MANIFEST["targets"]["win-x64"]["uv"])
            with self.assertRaisesRegex(SystemExit, "prepare_core.py"):
                release_manifest.build_metadata("win-x64")

    def test_invalid_core_refs_fail_before_fetch(self):
        with patch.object(subprocess, "run") as run:
            for revision in ("", "HEAD", "main~1", "v1.2", "v1.0.0^{}", "--help", "a" * 7, "a" * 41):
                with self.subTest(revision=revision), self.assertRaisesRegex(SystemExit, "Expected main"):
                    prepare_core.checkout(revision)
            run.assert_not_called()

    def test_preparation_does_not_initialize_unrelated_directories(self):
        with patch.object(prepare_core, "ROOT", self.root / "desktop"), self.assertRaisesRegex(SystemExit, "--local"):
            prepare_core.checkout()
        source = self.root / "source"
        source.mkdir()
        (source / "notes").touch()
        with (
            patch.object(prepare_core, "CORE", source),
            patch.object(subprocess, "run") as run,
            patch.object(subprocess, "check_output", return_value=""),
            self.assertRaisesRegex(SystemExit, "nonempty"),
        ):
            prepare_core.checkout("main")
        run.assert_not_called()

    @unittest.skipIf(sys.platform == "win32", "Symlink creation can require elevated privileges")
    def test_preparation_rejects_redirected_core_and_build_outputs(self):
        source = self.root / "artifacts/nanobot"
        source.symlink_to(self.root / "scripts", target_is_directory=True)
        with (
            patch.object(prepare_core, "CORE", source),
            patch.object(subprocess, "run") as run,
            patch.object(subprocess, "check_output", return_value=""),
            self.assertRaisesRegex(SystemExit, "linked"),
        ):
            prepare_core.checkout("main")
        run.assert_not_called()
        (self.root / "artifacts/win-x64").symlink_to(self.root / "scripts", target_is_directory=True)
        with (
            patch.object(prepare_core, "LOCK", self.lock),
            patch.object(prepare_core, "checkout") as checkout,
            patch.object(sys, "argv", ["prepare_core.py", "--locked", release_manifest.digest(self.lock)]),
            self.assertRaisesRegex(SystemExit, "linked"),
        ):
            prepare_core.main()
        checkout.assert_not_called()
        self.assertFalse((self.root / "scripts/constraints.txt").exists())

    def test_tampered_lock_fails_before_checkout(self):
        with (
            patch.object(prepare_core, "LOCK", self.lock),
            patch.object(prepare_core, "checkout") as checkout,
            patch.object(sys, "argv", ["prepare_core.py", "--locked", "0" * 64]),
            self.assertRaisesRegex(SystemExit, "Downloaded core lock"),
        ):
            prepare_core.main()
        checkout.assert_not_called()

    def test_a_moving_main_cannot_change_the_selected_commit(self):
        upstream = self.root / "upstream"
        subprocess.run(["git", "init", "-q", "-b", "main", upstream], check=True)
        git = ["git", "-C", str(upstream), "-c", "user.name=Test", "-c", "user.email=test@example.com",
               "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false"]
        (upstream / "pyproject.toml").write_text('[project]\nname="nanobot-ai"\nversion="0.5.0"\n')
        desktop = upstream / "desktop"
        desktop.mkdir()
        (desktop / "README.md").write_text("desktop is not a core build input")
        subprocess.run([*git, "add", "pyproject.toml", "desktop"], check=True)
        subprocess.run([*git, "commit", "-qm", "first"], check=True)
        subprocess.run([*git, "tag", "-a", "v0.5.0", "-m", "release"], check=True)
        with (
            patch.object(prepare_core, "CORE", self.root / "source"),
            patch.object(prepare_core, "UPSTREAM", str(upstream)),
        ):
            selected = prepare_core.checkout("main")
            subprocess.run([*git, "commit", "-qm", "second", "--allow-empty"], check=True)
            current = prepare_core.checkout("main")
            self.assertNotEqual(current, selected)
            with patch.object(prepare_core, "ROOT", desktop), patch.object(prepare_core, "UPSTREAM", "missing"):
                (upstream / "pyproject.toml").write_text("uncommitted")
                self.assertEqual(prepare_core.checkout(), current)
                self.assertEqual(prepare_core.checkout(selected), selected)
                self.assertEqual(release_manifest.core_version(prepare_core.CORE), "0.5.0")
                self.assertFalse((prepare_core.CORE / "desktop").exists())
                self.assertEqual((upstream / "pyproject.toml").read_text(), "uncommitted")
            self.assertEqual(prepare_core.checkout(selected), selected)
            self.assertEqual(prepare_core.checkout("v0.5.0"), selected)
            (prepare_core.CORE / "untracked").touch()
            with self.assertRaisesRegex(SystemExit, "modified core"):
                prepare_core.checkout("main")

    def test_signed_build_needs_one_exact_pin_for_this_desktop_tag(self):
        tag = "desktop-v" + MANIFEST["desktopVersion"]
        pin = "Nanobot-Core: " + CORE["commit"] + " " + "2" * 64
        with patch.object(subprocess, "check_output", return_value=pin) as message:
            self.assertEqual(prepare_core.release_pin(tag), (CORE["commit"], "2" * 64))
            with self.assertRaisesRegex(SystemExit, "desktop version"):
                prepare_core.release_pin("desktop-v0.0.0")
            for invalid in ("", pin.replace(CORE["commit"], "main"), pin + "\n" + pin):
                message.return_value = invalid
                with self.subTest(invalid=invalid), self.assertRaisesRegex(SystemExit, "Nanobot-Core"):
                    prepare_core.release_pin(tag)

    def test_changed_resolution_cannot_replace_a_reviewed_lock(self):
        reviewed = self.lock.read_bytes()
        other = self.lock.with_suffix(".tmp")
        other.write_bytes(b"unrelated")
        with (
            patch.object(prepare_core, "LOCK", self.lock),
            patch.object(prepare_core, "release_pin", return_value=(CORE["commit"], release_manifest.digest(self.lock))),
            patch.object(prepare_core, "checkout", return_value=CORE["commit"]),
            patch.object(prepare_core, "core_version", return_value=CORE["version"]),
            patch.object(prepare_core, "fetch_uv"),
            patch.object(prepare_core, "compile_constraints", return_value="example==2\n"),
            patch.object(sys, "argv", ["prepare_core.py", "--release-tag", "desktop-v0.1.0"]),
            self.assertRaisesRegex(SystemExit, "differ from the reviewed core lock"),
        ):
            prepare_core.main()
        self.assertEqual(self.lock.read_bytes(), reviewed)
        self.assertEqual(other.read_bytes(), b"unrelated")

    def test_build_metadata_preserves_the_windows_script_contract(self):
        metadata = json.loads(subprocess.check_output(
            [sys.executable, str(self.script), "metadata", "--target", "win-x64"], text=True,
        ))
        target = MANIFEST["targets"]["win-x64"]
        self.assertEqual(metadata, {
            "schemaVersion": MANIFEST["schemaVersion"],
            "desktopVersion": MANIFEST["desktopVersion"],
            "pythonVersion": MANIFEST["pythonVersion"],
            "runtimeIdentifier": "win-x64",
            "pythonPlatform": target["pythonPlatform"],
            "nanobot": {**CORE, "constraintsSha256": hashlib.sha256(b"example==1\n").hexdigest()},
            "uv": target["uv"],
            "nsis": MANIFEST["nsis"],
        })

    def test_windows_build_metadata_refuses_incomplete_nsis_pin(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "release.json"
            path.write_text(json.dumps({**MANIFEST, "nsis": {**MANIFEST["nsis"], "sha256": ""}}))
            with patch.object(release_manifest, "MANIFEST_PATH", path), \
                    self.assertRaisesRegex(SystemExit, "must specify nsis.sha256"):
                release_manifest.build_metadata("win-x64")

    def test_validates_alternate_source_and_platform_constraints(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "custom source"
            source.mkdir()
            (source / "pyproject.toml").write_text(f'[project]\nname = "nanobot-ai"\nversion = "{CORE["version"]}"\n')
            constraints = root / "constraints.txt"
            for target, locked, error in (
                ("win-x64", b"pywin32==1\r\ntzdata==1\r\n", None),
                ("win-x64", b"tzdata==1\n", "missing pywin32"),
                ("win-x64", b"pywin32==1\n", "missing tzdata"),
                ("macos-arm64", b"macos-dependency==1\n", None),
            ):
                with self.subTest(target=target, locked=locked):
                    constraints.write_bytes(locked)
                    target_inputs = {"constraints": constraints.name, "constraintsSha256": hashlib.sha256(locked).hexdigest()}
                    with (
                        patch.object(release_manifest, "ROOT", root),
                        patch.object(release_manifest, "require_clean_source"),
                        patch.object(release_manifest, "load", return_value=({"nanobot": CORE}, target_inputs)),
                        patch.object(subprocess, "check_output", return_value=CORE["commit"]) as git,
                    ):
                        if error:
                            with self.assertRaisesRegex(SystemExit, error):
                                release_manifest.validate(target, source)
                        else:
                            release_manifest.validate(target, source)
                        git.assert_called_once_with(["git", "-C", str(source), "rev-parse", "HEAD"], text=True)


class DesktopWheelTests(PackagingTest):
    def test_linux_pins_native_uv_and_glibc_targets(self):
        for suffix, arch in (("x64", "x86_64"), ("arm64", "aarch64")):
            name = "linux-" + suffix
            _, target = release_manifest.toolchain(name)
            self.assertEqual(target["pythonPlatform"], arch + "-unknown-linux-gnu")
            self.assertEqual(target["uv"]["asset"], "uv-" + target["pythonPlatform"] + ".tar.gz")
            self.assertEqual(len(target["uv"]["executableSha256"]), 64)

    def setUp(self):
        super().setUp()
        self.wheel = self.root / f"nanobot_ai-{CORE['version']}-py3-none-any.whl"
        self.commit = "nanobot/_build_commit.txt"
        self.index = "nanobot/web/dist/index.html"
        self.entries = {self.commit: CORE["commit"], self.index: "<main>WebUI</main>"}
        self.uv = self.root / "uv"
        self.uv.write_bytes(b"fixture")
        self.output = self.root / "manifest.json"

    def run_packaging(self, target):
        with ZipFile(self.wheel, "w") as archive:
            for name, data in self.entries.items():
                archive.writestr(name, data)
        return subprocess.run(
            [sys.executable, str(self.script), "runtime", "--target", target, "--wheel", str(self.wheel),
             "--uv", str(self.uv), "--output", str(self.output)],
            capture_output=True, text=True, check=False,
        )

    def assert_refused(self, reason):
        for target in MANIFEST["targets"]:
            with self.subTest(target=target):
                result = self.run_packaging(target)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(reason, result.stderr)
                self.assertFalse(self.output.exists())

    def test_linux_launcher_only_packages_host_modules_for_its_channel(self):
        import build_linux

        source = self.root / "linux"
        source.mkdir(parents=True)
        modules = {"__main__.py", "gateway.py", "documents.py", "titlebar.py", "startup.py"}
        for name in modules | {"local.py", "edition.py", "beta_update.py"}:
            (source / name).write_text("local")
        (self.root / "scripts/beta_update.py").write_text("updater")
        for beta in (False, True):
            stage = self.root / ("beta" if beta else "stable")
            stage.mkdir()
            repository = Mock()
            with (
                self.subTest(beta=beta),
                patch.object(build_linux, "ROOT", self.root),
                patch.dict(sys.modules, {"gi.repository": repository}),
                patch.object(subprocess, "run"),
            ):
                build_linux.launcher(stage, stage, beta)
                repository.GLib.KeyFile.return_value.set_string.assert_any_call(
                    "Desktop Entry", "Name", "nanobot (beta)" if beta else "nanobot"
                )
                with ZipFile(stage / "nanobot") as bundle:
                    expected = modules | {"edition.py"} | ({"beta_update.py"} if beta else set())
                    self.assertCountEqual(bundle.namelist(), expected)
                    self.assertIn(f"BETA = {beta}", bundle.read("edition.py").decode())
                    if beta:
                        self.assertEqual(bundle.read("beta_update.py"), b"updater")

    def test_linux_failed_sync_leaves_both_launchers_and_previous_runtimes_intact(self):
        import build_linux

        target = self.root / "artifacts/linux-x64"
        target.mkdir()
        constraints = target / "constraints.txt"
        constraints.write_text("example==1\n")
        packaged = self.root / "resources/nanobot" / self.wheel.name
        packaged.parent.mkdir(parents=True)
        with ZipFile(packaged, "w") as wheel:
            for name, data in self.entries.items():
                wheel.writestr(name, data)

        def fail_sync(argv, **kwargs):
            if argv[1] == "venv":
                argv[-1].mkdir(exist_ok=True)
            elif argv[1:3] == ["pip", "sync"]:
                raise subprocess.CalledProcessError(1, argv)

        with (
            patch.object(build_linux, "ROOT", self.root.resolve()),
            patch.object(build_linux, "validate"),
            patch.object(release_manifest.platform, "machine", return_value="x86_64"),
            patch.object(sys, "platform", "linux"),
            patch.object(release_manifest, "LOCK", self.lock),
            patch.object(shutil, "which", return_value=str(self.uv)),
            patch.object(subprocess, "run", side_effect=fail_sync),
        ):
            spec, tools = release_manifest.load("linux-x64")
            tools["uv"]["executableSha256"] = release_manifest.digest(self.uv)
            for channel in ("stable", "beta"):
                current = target / channel
                (current / "venv").mkdir(parents=True)
                (current / "venv/nanobot-application").touch()
                (current / "nanobot").write_bytes(b"previous launcher")
                (current / "manifest.json").write_bytes(b"previous manifest")
                with self.subTest(channel=channel), patch.object(build_linux, "load", return_value=(spec, tools)), \
                        patch.object(sys, "argv", ["build_linux", "--skip-wheel", "--channel", channel]):
                    with self.assertRaises(subprocess.CalledProcessError):
                        build_linux.main()
                    self.assertEqual((current / "manifest.json").read_bytes(), b"previous manifest")
                    self.assertEqual((current / "nanobot").read_bytes(), b"previous launcher")
                    self.assertFalse((current / "constraints.txt").exists())
            self.assertCountEqual(target.iterdir(), [constraints, target / "stable", target / "beta"])

    @unittest.skipIf(sys.platform == "win32", "Symlink creation can require elevated privileges")
    def test_debian_runtime_uses_its_own_interpreter_after_install(self):
        import build_linux

        python = self.root / ".tools/python/cpython-fixture/bin/python3.12"
        python.parent.mkdir(parents=True)
        python.write_bytes(b"python")
        sysconfig = Path("lib/python3.12/_sysconfigdata_linux.py")
        data = python.parents[1] / sysconfig
        data.parent.mkdir(parents=True)
        data.write_text(str(python.parents[1]))
        for edition in ("nanobot-desktop", "nanobot-beta"):
            with self.subTest(edition=edition), patch.object(build_linux, "ROOT", self.root):
                stage = self.root / edition
                app = Path("/opt") / edition
                binary = stage / "venv/bin/python"
                binary.parent.mkdir(parents=True)
                binary.symlink_to(python)
                config = stage / "venv/pyvenv.cfg"
                config.write_text(f"home = {python.parent}\ninclude-system-site-packages = false\n")
                build_linux.bundle_python(stage, app)
                self.assertFalse(binary.readlink().is_absolute())
                self.assertTrue(binary.resolve().is_relative_to(stage))
                self.assertEqual(binary.read_bytes(), b"python")
                self.assertEqual((stage / "python" / sysconfig).read_text(), str(app / "python"))
                self.assertEqual(config.read_text(), f"home = {app}/python/bin\ninclude-system-site-packages = false\n")

    def test_linux_publish_leaves_unrecognized_outputs_and_restores_failed_replacement(self):
        import build_linux

        old = self.root.resolve() / "stable"
        new = old.with_name("candidate")
        for folder in (old, new):
            (folder / "venv").mkdir(parents=True)
            (folder / "venv/nanobot-application").touch()
            (folder / "nanobot").write_text(folder.name)
        unknown = old / "other"
        unknown.mkdir()
        with self.assertRaises(SystemExit):
            build_linux.publish(new, old)
        unknown.rmdir()

        def rename(path, destination):
            if path == new:
                raise PermissionError
            path.replace(destination)

        with patch.object(Path, "rename", rename), self.assertRaises(PermissionError):
            build_linux.publish(new, old)
        self.assertEqual((old / "nanobot").read_text(), "stable")
        build_linux.publish(new, old)
        self.assertEqual((old / "nanobot").read_text(), "candidate")
        self.assertFalse(old.with_suffix(".previous").exists())

    def test_offline_archive_reuses_only_verified_inputs_and_survives_a_failed_fetch(self):
        wheel = BytesIO()
        with ZipFile(wheel, "w", ZIP_DEFLATED) as package:
            package.writestr("example/__init__.py", b"verified wheel")
            package.writestr("example.dist-info/RECORD", b"original record")
        archive = self.root / "offline.zip"
        name = "wheels/example-1-py3-none-any.whl"
        cache = self.root / "artifacts/win-x64/downloads"
        cache.mkdir(parents=True)

        def cached(key, content):
            expected = hashlib.sha256(content).hexdigest()
            (cache / expected).write_bytes(content)
            return key, "https://example.invalid", expected

        self.wheel.write_bytes(b"core")
        package = cached(name, wheel.getvalue())
        inputs = [cached("date/python.tar.gz", b"python"), package]
        def stage(uv, wheel, constraints, verified, output):
            self.assertEqual([p.read_bytes() for _, p in verified], [b"python", (cache / package[2]).read_bytes()])
            python = self.root / "python"
            venv = self.root / "factory"
            files = {
                "python/python312.dll": b"dll", "python/python.exe": b"exe", "python/Lib/os.py": b"stdlib",
                "factory/Scripts/nanobot.exe": b"relative launcher", "factory/pyvenv.cfg": b"local paths",
                "factory/Lib/site-packages/example/__init__.py": b"x = 1",
                "factory/Lib/site-packages/example/nested/decoder.py": b"x = 2",
                "factory/Lib/site-packages/native/__init__.py": b"native",
                "factory/Lib/site-packages/native/ext.pyd": b"pyd",
                "factory/Lib/site-packages/nanobot/webui/ws_http.py": b'"assets.zip"',
                "factory/Lib/site-packages/nanobot/web/dist/index.html": b"html",
                "factory/Lib/site-packages/nanobot/web/dist/assets/app.js.gz": b"gzip",
            }
            for key, data in files.items():
                path = self.root / key
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            constraints.write_bytes(b"constraints")
            with ZipFile(output, "w") as bundle:
                pack_windows.pack(bundle, python, venv, release_manifest.digest(wheel), release_manifest.digest(constraints))

        with (
            patch.object(windows_runtime, "ROOT", self.root),
            patch.object(windows_runtime, "assemble", side_effect=stage),
            patch.object(windows_runtime, "downloads", return_value=inputs),
            patch.object(subprocess, "run") as curl,
        ):
            windows_runtime.build(self.uv, archive, self.wheel)
            curl.assert_not_called()
            (cache / package[2]).write_bytes(b"invalid")
            with self.assertRaisesRegex(SystemExit, "SHA256 mismatch"):
                windows_runtime.build(self.uv, archive, self.wheel)
            curl.assert_called_once()
            self.assertFalse(archive.with_suffix(".tmp").exists())
        with ZipFile(archive) as bundle:
            self.assertEqual(bundle.read("nanobot.exe"), b"relative launcher")
            self.assertNotIn("pyvenv.cfg", bundle.namelist())
            self.assertEqual(json.loads(bundle.read("factory.json"))["wheelSha256"], release_manifest.digest(self.wheel))
            self.assertEqual(bundle.read("Lib/site-packages/native/ext.pyd"), b"pyd")
            with ZipFile(BytesIO(bundle.read("python312.zip"))) as library:
                self.assertIn("os.pyc", library.namelist())
                self.assertIn("example/__init__.pyc", library.namelist())
                self.assertIn("example/nested/", library.namelist())
                self.assertNotIn("native/__init__.py", library.namelist())
            dist = "Lib/site-packages/nanobot/web/dist/"
            self.assertEqual(bundle.read(dist + "index.html"), b"html")
            self.assertNotIn(dist + "assets/app.js.gz", bundle.namelist())
            with ZipFile(BytesIO(bundle.read(dist + "assets.zip"))) as assets:
                self.assertEqual(assets.getinfo("assets/app.js.gz").compress_type, ZIP_STORED)
                self.assertEqual(assets.read("assets/app.js.gz"), b"gzip")

    def test_offline_build_does_not_truncate_shared_cache_or_existing_temp_files(self):
        cache = self.root / "artifacts/win-x64/downloads"
        cache.mkdir(parents=True)
        archive = self.root / "offline.zip"
        other = self.root / "other"
        other.write_bytes(b"keep")
        archive.with_suffix(".tmp").write_bytes(b"unrelated")
        checksum = hashlib.sha256(b"python").hexdigest()
        (cache / checksum).hardlink_to(other)

        def fetch(argv, **kwargs):
            Path(argv[argv.index("--output") + 1]).write_bytes(b"python")

        with (
            patch.object(windows_runtime, "ROOT", self.root),
            patch.object(windows_runtime, "downloads", return_value=[("python", "fixture", checksum)]),
            patch.object(subprocess, "run", side_effect=fetch),
            patch.object(windows_runtime, "assemble", side_effect=lambda *args: args[-1].touch()),
        ):
            windows_runtime.build(self.uv, archive, self.wheel)
        self.assertEqual((cache / checksum).read_bytes(), b"python")
        self.assertEqual(other.read_bytes(), b"keep")
        self.assertEqual(archive.with_suffix(".tmp").read_bytes(), b"unrelated")

    def test_windows_requires_offline_payload_before_packaging(self):
        result = self.run_packaging("win-x64")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("offline", result.stderr)
        self.assertFalse(self.output.exists())

    def test_accepts_the_same_webui_wheel_for_all_desktop_targets(self):
        self.output.with_name("offline.zip").write_bytes(b"factory")
        for target in MANIFEST["targets"]:
            with self.subTest(target=target):
                result = self.run_packaging(target)
                self.assertEqual(result.returncode, 0, result.stderr)
                payload = json.loads(self.output.read_text())
                self.assertEqual(payload["schemaVersion"], 1)
                self.assertEqual(payload["runtimeIdentifier"], target)
                self.assertEqual(payload["nanobot"]["wheelSha256"], hashlib.sha256(self.wheel.read_bytes()).hexdigest())
                self.assertEqual(payload["uv"]["executableSha256"], hashlib.sha256(self.uv.read_bytes()).hexdigest())
                if target == "win-x64":
                    self.assertEqual(payload["offlineSha256"], hashlib.sha256(b"factory").hexdigest())
                    self.assertEqual(payload["nsis"], {key: MANIFEST["nsis"][key] for key in ("version", "sha256")})
                else:
                    self.assertNotIn("offlineSha256", payload)
                    self.assertNotIn("nsis", payload)

    def test_refuses_wheel_with_native_tui_even_if_filename_is_universal(self):
        self.entries["nanobot/tui/bin/nanobot-tui-windows-x64.exe"] = b"fixture"
        self.assert_refused("unexpectedly bundles a native TUI")

    def test_refuses_platform_tagged_cli_wheel(self):
        self.wheel = self.wheel.with_name(self.wheel.name.replace("any.whl", "win_amd64.whl"))
        self.assert_refused("requires the pinned WebUI-only wheel")

    def test_refuses_the_wrong_engine_commit(self):
        self.entries[self.commit] = "0" * 40
        self.assert_refused("does not match the pinned nanobot source")

    def test_refuses_a_wheel_without_prebuilt_webui(self):
        del self.entries[self.index]
        self.assert_refused("lacks a source pin or bundled WebUI")
