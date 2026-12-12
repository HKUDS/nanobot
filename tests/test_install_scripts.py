"""Exercise the public installers against real, offline package managers.

The tiny wheel reports its runtime identity; it is not the nanobot application.
No gateway, model, user configuration or public package index is used by these tests.
"""

import base64
import hashlib
import io
import json
import os
import platform
import re
import shlex
import shutil
import ssl
import subprocess
import sys
import sysconfig
import tempfile
import threading
import tomllib
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from zipfile import ZipFile

import pytest
import truststore
from packaging.tags import sys_tags

from nanobot import releases
from scripts.release_install_guide import (
    bootstrap_commands,
    install_command,
    render_install_command,
    verification_command,
)

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
WINDOWS = os.name == "nt"
BASE_PYTHON = sys._base_executable


def _wheel(directory, version, *, platform="any", package="nanobot-ai", extras=(), installer_receipt=False):
    module = package.replace("-", "_") if package != "nanobot-ai" else "nanobot"
    wheel_name = package.replace("-", "_")
    metadata = f"{wheel_name}-{version}.dist-info"
    files = {
        "nanobot/__init__.py": f'__version__ = "{version}"\n',
        "nanobot/__main__.py": """
import json
import sys
import nanobot

def main():
    print("INSTALLER_PROBE " + json.dumps({
        "version": nanobot.__version__, "package": nanobot.__file__,
        "python": sys.executable, "prefix": sys.prefix,
        "isolated": sys.flags.isolated, "args": sys.argv[1:],
    }))

if __name__ == "__main__":
    main()
""",
        f"{metadata}/METADATA": f"Metadata-Version: 2.1\nName: nanobot-ai\nVersion: {version}\nRequires-Python: >=3.11\n",
        f"{metadata}/WHEEL": "Wheel-Version: 1.0\nGenerator: installer-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        f"{metadata}/entry_points.txt": "[console_scripts]\nnanobot = nanobot.__main__:main\n",
    }
    files = {name.replace("nanobot/", f"{module}/"): content for name, content in files.items()}
    files[f"{module}/__main__.py"] = files[f"{module}/__main__.py"].replace("nanobot", module)
    files[f"{metadata}/METADATA"] = files[f"{metadata}/METADATA"].replace("Name: nanobot-ai", f"Name: {package}")
    files[f"{metadata}/METADATA"] += "".join(f"Provides-Extra: {extra}\n" for extra in extras)
    files[f"{metadata}/WHEEL"] = files[f"{metadata}/WHEEL"].replace("py3-none-any", f"py3-none-{platform}")
    files[f"{metadata}/entry_points.txt"] = f"[console_scripts]\n{module} = {module}.__main__:main\n"
    if installer_receipt:
        files["nanobot/installation_receipt.py"] = (SCRIPTS.parent / "nanobot/installation_receipt.py").read_text()
        files["nanobot/utils/__init__.py"] = ""
        files["nanobot/utils/atomic_file.py"] = (SCRIPTS.parent / "nanobot/utils/atomic_file.py").read_text()
    record = []
    path = directory / f"{wheel_name}-{version}-py3-none-{platform}.whl"
    with ZipFile(path, "w") as wheel:
        for name, content in files.items():
            data = content.encode()
            wheel.writestr(name, data)
            digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
            record.append(f"{name},sha256={digest},{len(data)}\n")
        wheel.writestr(f"{metadata}/RECORD", "".join(record) + f"{metadata}/RECORD,,\n")
    return path


def _python(environment):
    return environment / ("Scripts/python.exe" if WINDOWS else "bin/python")


def _run(command, sandbox, *, check=True, timeout=90):
    with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        try:
            process = subprocess.run(command, cwd=sandbox["cwd"], env=sandbox["env"],
                                     stdout=stdout, stderr=stderr, timeout=timeout)
        except subprocess.TimeoutExpired:
            stdout.seek(0)
            stderr.seek(0)
            output = stdout.read().decode("utf-8", errors="replace")
            error = stderr.read().decode("utf-8", errors="replace")
            pytest.fail(f"Installer command exceeded {timeout}s: {command!r}\n"
                        f"stdout:\n{output}\nstderr:\n{error}", pytrace=False)
        stdout.seek(0)
        stderr.seek(0)
        result = subprocess.CompletedProcess(command, process.returncode,
                                             stdout.read().decode("utf-8", errors="replace"),
                                             stderr.read().decode("utf-8", errors="replace"))
    if check:
        assert result.returncode == 0, result.stdout + result.stderr
    return result


def _installer(sandbox, *args, check=True):
    if WINDOWS:
        shell = shutil.which("powershell")
        if not shell:
            pytest.skip("Windows PowerShell is required")
        command = [shell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                   "-File", str(SCRIPTS / "install.ps1")]
    else:
        command = ["/bin/sh", str(SCRIPTS / "install.sh")]
    return _run([*command, *args], sandbox, check=check)


def _identity(result):
    reports = [json.loads(line.removeprefix("INSTALLER_PROBE "))
               for line in result.stdout.splitlines() if line.startswith("INSTALLER_PROBE ")]
    assert len(reports) == 1, result.stdout
    return reports[0]


def _expose(sandbox, name):
    source = os.environ.get(f"NANOBOT_TEST_{name.upper()}") or shutil.which(name)
    if not source:
        pytest.skip(f"{name} is required for this real installer check")
    destination = sandbox["bin"] / (f"{name}.exe" if WINDOWS else name)
    if WINDOWS:
        shutil.copy2(source, destination)
    else:
        destination.symlink_to(source)
    return str(destination)


@pytest.fixture(scope="session")
def _pipx_shared_libs(tmp_path_factory):
    """Initialize pipx's shared pip environment once per pytest worker."""
    return tmp_path_factory.mktemp("pipx-shared")


def _make_sandbox(base_dir: Path, pipx_shared_libs: Path):
    base_dir.mkdir(parents=True, exist_ok=True)
    root = base_dir.resolve() / "user's 数据 $safe"
    root.mkdir()
    command_bin = root / "commands"
    command_bin.mkdir()
    wheels = root / "wheels"
    wheels.mkdir()
    checkout = root / "checkout"
    (checkout / "nanobot").mkdir(parents=True)
    (checkout / "nanobot/__init__.py").write_text('raise RuntimeError("wrong checkout imported")\n')
    env = {key: value for key, value in os.environ.items()
           if key.upper() in {"SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"}}
    system_path = (str(Path(env["SYSTEMROOT"]) / "System32") if WINDOWS else "/usr/bin:/bin")
    env.update({
        "HOME": str(root), "USERPROFILE": str(root),
        "PATH": str(command_bin) + os.pathsep + system_path,
        "PYTHON": BASE_PYTHON, "PYTHONPATH": str(checkout), "PYTHONUTF8": "1",
        "NANOBOT_SKIP_WIZARD": "1", "NANOBOT_VENV": str(root / "managed"),
        "NANOBOT_BIN_DIR": str(root / "launchers"),
        "XDG_CONFIG_HOME": str(root / "config"), "XDG_CACHE_HOME": str(root / "cache"),
        "XDG_DATA_HOME": str(root / "data"), "APPDATA": str(root / "config"),
        "LOCALAPPDATA": str(root / "data"), "TMPDIR": str(root), "TMP": str(root), "TEMP": str(root),
        "UV_TOOL_DIR": str(root / "uv-tools"), "UV_TOOL_BIN_DIR": str(root / "uv-bin"),
        "UV_CACHE_DIR": str(root / "uv-cache"), "UV_NO_CONFIG": "1", "UV_NO_INDEX": "1",
        "UV_OFFLINE": "1", "UV_PYTHON_DOWNLOADS": "never", "UV_FIND_LINKS": wheels.as_uri(),
        "PIPX_HOME": str(root / "pipx"), "PIPX_BIN_DIR": str(root / "pipx-bin"),
        "PIPX_MAN_DIR": str(root / "man"), "PIPX_SHARED_LIBS": str(pipx_shared_libs),
        "PIPX_DEFAULT_BACKEND": "pip",
        "PIPX_DISABLE_SHARED_LIBS_AUTO_UPGRADE": "1", "PIPX_DEFAULT_PYTHON": BASE_PYTHON,
        "PIP_CONFIG_FILE": os.devnull, "PIP_NO_INDEX": "1", "PIP_FIND_LINKS": wheels.as_uri(),
        "PIP_DISABLE_PIP_VERSION_CHECK": "1", "PIP_NO_INPUT": "1",
    })
    return {"root": root, "bin": command_bin, "wheels": wheels, "cwd": checkout, "env": env}


@pytest.fixture
def sandbox(tmp_path, _pipx_shared_libs):
    return _make_sandbox(tmp_path, _pipx_shared_libs)


def _preview_manifest(sandbox, *, damaged_hash=False, extras=()):
    version = "0.0.2.dev1"
    plat = next(tag.platform for tag in sys_tags() if tag.platform in releases.PLATFORMS.values())
    wheel = _wheel(sandbox["cwd"], version, platform=plat, extras=extras)
    digest = "0" * 64 if damaged_hash else hashlib.sha256(wheel.read_bytes()).hexdigest()
    artifacts = [releases.ReleaseArtifact(
        filename=name, size=wheel.stat().st_size if name == wheel.name else 123,
        sha256=digest if name == wheel.name else "c" * 64,
    ) for name in sorted(releases.release_filenames(version))]
    manifest = releases.ReleaseManifest(version=version, source_commit="a" * 40,
                                        candidate_commit="b" * 40, requires_python=">=3.11",
                                        artifacts=artifacts)
    return manifest, next(item for item in artifacts if item.filename == wheel.name)


def _owner_environment(sandbox, owner, *, existing):
    _wheel(sandbox["wheels"], "0.0.1")
    if owner == "pip":
        prefix = sandbox["root"] / "ordinary-venv"
        _run([BASE_PYTHON, "-I", "-m", "venv", str(prefix)], sandbox)
        executable = str(_python(prefix))
        if existing:
            _run([executable, "-I", "-m", "pip", "install", "nanobot-ai"], sandbox)
    else:
        executable = _expose(sandbox, owner)
        prefix = sandbox["root"] / ("uv-tools/nanobot-ai" if owner == "uv" else "pipx/venvs/nanobot-ai")
        sandbox["env"]["UV_PYTHON"] = BASE_PYTHON
        if existing:
            _run([executable, *(["tool"] if owner == "uv" else []), "install", "--python", BASE_PYTHON, "nanobot-ai"], sandbox)
    return executable, prefix


def _verify_owner(sandbox, owner, prefix):
    if owner == "pip":
        return _identity(_run([str(_python(prefix)), "-I", "-m", "nanobot", "--version"], sandbox))
    command = verification_command(owner, windows=WINDOWS)
    shell = ["powershell", "-NoProfile", "-NonInteractive", "-Command"] if WINDOWS else ["/bin/sh", "-c"]
    return _identity(_run([*shell, command], sandbox))


def _run_guide_command(sandbox, command, python, *, check=True):
    """Run the same multiline command users copy, including shell quoting."""
    if WINDOWS:
        value = str(python).replace("'", "''")
        prelude = f"Set-Alias -Name python -Value '{value}'\n"
        shell = ["powershell", "-NoProfile", "-NonInteractive", "-Command"]
    else:
        prelude = f'python() {{ {shlex.quote(str(python))} "$@"; }}\n'
        shell = ["/bin/sh", "-c"]
    return _run([*shell, prelude + render_install_command(command, windows=WINDOWS)], sandbox, check=check)


def _wheel_arguments(sandbox, artifact):
    return ["-Wheel" if WINDOWS else "--wheel", str(sandbox["cwd"] / artifact.filename),
            "-Sha256" if WINDOWS else "--sha256", artifact.sha256]


def _bootstrap_program(script):
    source = (SCRIPTS / script).read_text(encoding="utf-8")
    if script.endswith(".sh"):
        match = re.search(r"wheel_identity=[^\n]*<<'PY'\n(.*?)\nPY\n", source, re.S)
        assert match is not None
        return match[1]
    return source.split("$Verify = @'\n", 1)[1].split("\n'@", 1)[0]


def _make_published_release(base_dir: Path, mp: pytest.MonkeyPatch):
    base_dir.mkdir(parents=True, exist_ok=True)
    version = "0.0.2.dev1"
    base = f"{releases.RELEASE_DOWNLOAD}/v{version}/"
    payloads = {}
    artifacts = []
    for name in sorted(releases.release_filenames(version)):
        if name.endswith(".whl"):
            tag = name.removeprefix(f"nanobot_ai-{version}-py3-none-").removesuffix(".whl")
            body = _wheel(base_dir, version, platform=tag).read_bytes()
        else:
            body = b"not downloaded by the installer"
        payloads[base + name] = body
        artifacts.append(releases.ReleaseArtifact(
            filename=name, size=len(body), sha256=hashlib.sha256(body).hexdigest(),
        ))
    manifest = releases.ReleaseManifest(version=version, source_commit="a" * 40,
                                        candidate_commit="b" * 40, requires_python=">=3.11",
                                        artifacts=artifacts)
    payloads[base + "release-manifest.json"] = manifest.model_dump_json().encode()
    requests = []

    class Opener:
        def open(self, request, *, timeout):
            assert timeout == 20
            requests.append(request.full_url)
            return io.BytesIO(payloads[request.full_url])

    mp.setattr(urllib.request, "build_opener", lambda *_: Opener())
    cache = base_dir / "download cache 数据"

    def run(script, *, dry_run=False, manifest_hash=None):
        digest = manifest_hash or hashlib.sha256(payloads[base + "release-manifest.json"]).hexdigest()
        mp.setattr(sys, "argv", ["verify", "-", "-", "-", version, digest,
                                 str(cache), "1" if dry_run else "0"])
        namespace = {}
        try:
            exec(compile(_bootstrap_program(script), script, "exec"), namespace)
        except SystemExit as exc:
            if exc.code != 0:
                raise
        return namespace

    return run, manifest, payloads, requests, cache


@pytest.fixture
def published_release(tmp_path, monkeypatch):
    return _make_published_release(tmp_path, monkeypatch)


@pytest.fixture
def release_https(published_release, tmp_path):
    """Real HTTPS via a private CONNECT proxy; never contacts GitHub or other hosts."""
    openssl = shutil.which("openssl")
    if not openssl:
        pytest.skip("OpenSSL is required for the isolated HTTPS installer check")
    cert, key = tmp_path / "test-ca.pem", tmp_path / "test-ca-key.pem"
    subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                    "-keyout", str(key), "-out", str(cert), "-days", "1", "-subj", "/CN=github.com",
                    "-addext", "subjectAltName=DNS:github.com,DNS:raw.githubusercontent.com"], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
    # importing nanobot injects truststore, whose SSLContext cannot act as a TLS server
    truststore.extract_from_ssl()
    try:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    finally:
        truststore.inject_into_ssl()
    context.load_cert_chain(cert, key)
    _, manifest, payloads, _, _ = published_release
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_CONNECT(self):  # noqa: N802 -- stdlib protocol method
            if self.path not in {"github.com:443", "raw.githubusercontent.com:443"}:
                self.send_error(403)
                return
            self.send_response(200)
            self.end_headers()
            self.connection.settimeout(10)
            self.connection = context.wrap_socket(self.connection, server_side=True)
            self.rfile = self.connection.makefile("rb")
            self.wfile = self.connection.makefile("wb")
            self.handle_one_request()
            self.close_connection = True

        def do_GET(self):  # noqa: N802 -- stdlib protocol method
            url = "https://" + self.headers["Host"] + self.path
            requests.append(url)
            if url not in payloads:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(payloads[url])))
            self.end_headers()
            self.wfile.write(payloads[url])
            self.wfile.flush()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        digest = hashlib.sha256(payloads[f"{releases.RELEASE_DOWNLOAD}/v{manifest.version}/release-manifest.json"]).hexdigest()
        yield manifest, digest, payloads, requests, {
            "HTTPS_PROXY": f"http://127.0.0.1:{server.server_address[1]}",
            "SSL_CERT_FILE": str(cert), "NO_PROXY": "",
            "CURL_CA_BUNDLE": str(cert),
        }
    finally:
        server.shutdown()
        thread.join(timeout=10)
        server.server_close()


def _release_arguments(version, digest):
    return ["-Release" if WINDOWS else "--release", version,
            "-ManifestSha256" if WINDOWS else "--manifest-sha256", digest]


def test_installer_manager_lifecycle_constraints_and_policy(tmp_path, _pipx_shared_libs):
    # 1. Starts and upgrades same persistent uv / pipx environment
    for manager in ("uv", "pipx"):
        sb = _make_sandbox(tmp_path / f"upgrade_{manager}", _pipx_shared_libs)
        executable = _expose(sb, manager)
        _wheel(sb["wheels"], "0.0.1")
        _run([executable, *(["tool"] if manager == "uv" else []), "install", "--python", BASE_PYTHON, "nanobot-ai"], sb)
        prefix = (sb["root"] / "uv-tools/nanobot-ai" if manager == "uv"
                  else sb["root"] / "pipx/venvs/nanobot-ai")
        for version in ("0.0.1", "0.0.2"):
            if version == "0.0.2":
                _wheel(sb["wheels"], version)
            identity = _identity(_installer(sb))
            assert identity["version"] == version
            assert Path(identity["prefix"]).resolve() == prefix
            assert Path(identity["package"]).resolve().is_relative_to(prefix)
            assert Path(identity["python"]).absolute() == _python(prefix)
            assert identity["isolated"] == 1
            assert identity["args"] == ["--version"]
        assert not (sb["root"] / "managed").exists()

    # 2. Rerunning installer preserves uv version constraint
    sb_uv = _make_sandbox(tmp_path / "uv_constraint", _pipx_shared_libs)
    uv = _expose(sb_uv, "uv")
    _wheel(sb_uv["wheels"], "0.0.1")
    _wheel(sb_uv["wheels"], "0.0.2")
    _run([uv, "tool", "install", "--python", BASE_PYTHON, "nanobot-ai==0.0.1"], sb_uv)
    assert _identity(_installer(sb_uv))["version"] == "0.0.1"
    receipt = sb_uv["root"] / "uv-tools/nanobot-ai/uv-receipt.toml"
    assert "==0.0.1" in receipt.read_text(encoding="utf-8")

    # 3. Never discards pipx install policy (constraints or custom pip-options, registry or exact wheel)
    for exact in (False, True):
        for custom in ("constraint", "pip-options"):
            sb = _make_sandbox(tmp_path / f"pipx_policy_{exact}_{custom}", _pipx_shared_libs)
            pipx = _expose(sb, "pipx")
            _wheel(sb["wheels"], "0.0.1")
            requirement = "nanobot-ai>=0.0.1,<0.1" if custom == "constraint" else "nanobot-ai"
            options = ["--pip-args=--no-deps"] if custom == "pip-options" else []
            _run([pipx, "install", "--python", BASE_PYTHON, *options, requirement], sb)
            prefix = sb["root"] / "pipx/venvs/nanobot-ai"
            receipt = prefix / "pipx_metadata.json"
            original = receipt.read_bytes()
            if exact:
                _, artifact = _preview_manifest(sb)
                arguments = _wheel_arguments(sb, artifact)
            else:
                _wheel(sb["wheels"], "0.0.2")
                arguments = []
            result = _installer(sb, *arguments, check=False)
            assert result.returncode != 0
            assert "pipx installation settings" in result.stdout + result.stderr
            assert receipt.read_bytes() == original
            assert _verify_owner(sb, "pipx", prefix)["version"] == "0.0.1"
            assert not (sb["root"] / "managed").exists()


def test_installer_owner_precedence_conflicts_and_python_envs(tmp_path, _pipx_shared_libs):
    # 1. Fresh default records dedicated managed environment even with uv available
    sb_fresh = _make_sandbox(tmp_path / "fresh_default", _pipx_shared_libs)
    _expose(sb_fresh, "uv")
    _wheel(sb_fresh["wheels"], "0.0.1", installer_receipt=True)
    identity = _identity(_installer(sb_fresh))
    prefix = sb_fresh["root"] / "managed"
    assert Path(identity["prefix"]).resolve() == prefix
    receipt = prefix / "nanobot-install.json"
    original = receipt.read_bytes()
    assert json.loads(original) == {"schema_version": 1, "owner": "nanobot-installer",
                                    "environment": str(prefix), "extras": []}
    _wheel(sb_fresh["wheels"], "0.0.2", installer_receipt=True)
    assert _identity(_installer(sb_fresh))["version"] == "0.0.2"
    assert receipt.read_bytes() == original
    assert not (sb_fresh["root"] / "uv-tools/nanobot-ai").exists()

    # 2. Existing owner (pipx or managed) wins when uv is installed later
    for orig in ("pipx", "managed"):
        sb = _make_sandbox(tmp_path / f"owner_wins_{orig}", _pipx_shared_libs)
        if orig == "pipx":
            executable = _expose(sb, "pipx")
        _wheel(sb["wheels"], "0.0.1")
        if orig == "pipx":
            _run([executable, "install", "--python", BASE_PYTHON, "nanobot-ai"], sb)
        before = _identity(_installer(sb))
        _expose(sb, "uv")
        _wheel(sb["wheels"], "0.0.2")
        after = _identity(_installer(sb))
        assert after["version"] == "0.0.2"
        assert after["prefix"] == before["prefix"]
        assert after["python"] == before["python"]
        assert not (sb["root"] / "uv-tools/nanobot-ai").exists()

    # 3. Multiple existing installations require explicit owner
    sb_multi = _make_sandbox(tmp_path / "multi_owner", _pipx_shared_libs)
    uv, pipx = _expose(sb_multi, "uv"), _expose(sb_multi, "pipx")
    _wheel(sb_multi["wheels"], "0.0.1")
    _run([uv, "tool", "install", "--python", BASE_PYTHON, "nanobot-ai"], sb_multi)
    _run([pipx, "install", "--python", BASE_PYTHON, "nanobot-ai"], sb_multi)
    _wheel(sb_multi["wheels"], "0.0.2")
    result = _installer(sb_multi, check=False)
    assert result.returncode != 0
    assert "Multiple nanobot installations" in result.stdout + result.stderr
    for p in (sb_multi["root"] / "uv-tools/nanobot-ai", sb_multi["root"] / "pipx/venvs/nanobot-ai"):
        assert _identity(_run([str(_python(p)), "-I", "-m", "nanobot", "--version"], sb_multi))["version"] == "0.0.1"

    # 4. Activated manager environment is not updated with pip
    sb_act = _make_sandbox(tmp_path / "activated_mgr", _pipx_shared_libs)
    exe = _expose(sb_act, "uv")
    _wheel(sb_act["wheels"], "0.0.1")
    _run([exe, "tool", "install", "--python", BASE_PYTHON, "nanobot-ai"], sb_act)
    before = _identity(_installer(sb_act))
    sb_act["env"]["PYTHON"] = before["python"]
    _wheel(sb_act["wheels"], "0.0.2")
    result = _installer(sb_act, check=False)
    assert result.returncode != 0
    assert "active Python belongs to uv or pipx" in result.stdout + result.stderr
    assert _identity(_run([before["python"], "-I", "-m", "nanobot", "--version"], sb_act))["version"] == "0.0.1"

    # 5. Active venv and managed venv use same environment and quoted launcher
    for active in (True, False):
        sb = _make_sandbox(tmp_path / f"python_venv_{active}", _pipx_shared_libs)
        _wheel(sb["wheels"], "0.0.1")
        p = sb["root"] / ("active" if active else "managed")
        if active:
            _run([BASE_PYTHON, "-I", "-m", "venv", str(p)], sb)
            sb["env"]["PYTHON"] = str(_python(p))
        res = _installer(sb)
        ident = _identity(res)
        assert Path(ident["prefix"]).resolve() == p
        assert ident["isolated"] == 1
        if not active:
            if WINDOWS:
                wrapper = sb["root"] / "launchers/nanobot.cmd"
                assert wrapper.is_file()
                assert "Generated by nanobot installer." in wrapper.read_text(encoding="utf-8")
                assert "$env:Path =" in res.stdout
            else:
                wrapper = sb["root"] / "launchers/nanobot"
                assert _identity(_run([str(wrapper), "--version"], sb)) == ident
                assert "export PATH=" in res.stdout

    # 6. Failed default install does not fall through to available manager
    for manager in ("uv", "pipx"):
        sb = _make_sandbox(tmp_path / f"no_fallthrough_{manager}", _pipx_shared_libs)
        _expose(sb, manager)
        res = _installer(sb, check=False)
        assert res.returncode != 0
        assert (sb["root"] / "managed").exists()
        assert not (sb["root"] / "uv-tools/nanobot-ai").exists()
        assert not (sb["root"] / "pipx/venvs/nanobot-ai").exists()
        assert "INSTALLER_PROBE" not in res.stdout
        rcpt = sb["root"] / "managed/nanobot-install.json"
        selection = rcpt.read_bytes()
        _wheel(sb["wheels"], "0.0.1", installer_receipt=True)
        retried = _identity(_installer(sb))
        assert Path(retried["prefix"]).resolve() == sb["root"] / "managed"
        assert rcpt.read_bytes() == selection
        assert json.loads(selection)["extras"] == []
        assert not (sb["root"] / "uv-tools/nanobot-ai").exists()
        assert not (sb["root"] / "pipx/venvs/nanobot-ai").exists()

    # 7. Dry run does not create tool environment
    sb_dry = _make_sandbox(tmp_path / "dry_run", _pipx_shared_libs)
    _expose(sb_dry, "uv")
    res_dry = _installer(sb_dry, "--dry-run")
    assert "dedicated virtual environment" in res_dry.stdout
    assert not (sb_dry["root"] / "uv-tools").exists()
    assert "INSTALLER_PROBE" not in res_dry.stdout


@pytest.mark.skipif(not WINDOWS, reason="Windows PowerShell command discovery")
def test_powershell_manager_discovery_keeps_session_functions_without_importing_modules(sandbox):
    shell = shutil.which("powershell")
    if not shell:
        pytest.skip("Windows PowerShell is required")
    uv = Path(_expose(sandbox, "uv"))
    _wheel(sandbox["wheels"], "0.0.1")
    _run([str(uv), "tool", "install", "--python", BASE_PYTHON, "nanobot-ai"], sandbox)
    prefix = sandbox["root"] / "uv-tools/nanobot-ai"
    native = sandbox["root"] / "native"
    native.mkdir()
    uv = uv.rename(native / "uv.exe")
    _wheel(sandbox["wheels"], "0.0.2")

    def ps_literal(value):
        return "'" + str(value).replace("'", "''") + "'"

    modules = sandbox["root"] / "modules"
    decoy = modules / "InstallerDecoy"
    decoy.mkdir(parents=True)
    marker = sandbox["root"] / "module-imported"
    (decoy / "InstallerDecoy.psd1").write_text(
        "@{ RootModule = 'InstallerDecoy.psm1'; ModuleVersion = '1.0'; FunctionsToExport = @('pipx') }\n",
        encoding="utf-8-sig",
    )
    (decoy / "InstallerDecoy.psm1").write_text(
        f"[IO.File]::WriteAllText({ps_literal(marker)}, 'imported')\n"
        "function pipx { throw 'Manager discovery imported an unrelated module' }\n",
        encoding="utf-8-sig",
    )
    sandbox["env"]["PSModuleAnalysisCachePath"] = str(sandbox["root"] / "module-analysis-cache")
    command = (
        f"$env:PSModulePath = {ps_literal(modules)} + ';' + $PSHOME + '\\Modules'\n"
        f"function uv {{ & {ps_literal(uv)} @args }}\n"
        f"& {ps_literal(SCRIPTS / 'install.ps1')}"
    )
    result = _run([shell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                   "-Command", command], sandbox, check=False)
    assert not marker.exists(), result.stdout + result.stderr
    assert result.returncode == 0, result.stdout + result.stderr
    identity = _identity(result)
    assert identity["version"] == "0.0.2"
    assert Path(identity["prefix"]).resolve() == prefix
    assert identity["isolated"] == 1
    assert not (sandbox["root"] / "managed").exists()


def test_install_ps1_static_contract_and_timeout_diagnostics(sandbox) -> None:
    # 1. install.ps1 creates managed launcher and PATH guidance
    source = (SCRIPTS / "install.ps1").read_text(encoding="utf-8")
    assert "function Write-ManagedWrapper" in source
    assert "nanobot.cmd" in source
    assert "Write-ManagedWrapper" in source.split("function Install-WithManagedVenv", 1)[1]
    assert "$env:Path =" in source

    # 2. _run timeout preserves partial stdout and stderr diagnostics
    command = [BASE_PYTHON, "-I", "-c",
               "import sys, time; print('installer-stage', flush=True); "
               "print('manager-stage', file=sys.stderr, flush=True); time.sleep(10)"]
    with pytest.raises(pytest.fail.Exception, match="(?s)installer-stage.*manager-stage"):
        _run(command, sandbox, timeout=1)


def test_generated_exact_preview_guide_commands(tmp_path, _pipx_shared_libs):
    # 1. Exact preview commands use persistent owner across fresh & existing installs
    for owner in ("uv", "pipx", "pip"):
        for existing in (False, True):
            sb = _make_sandbox(tmp_path / f"guide_{owner}_{existing}", _pipx_shared_libs)
            _, prefix = _owner_environment(sb, owner, existing=existing)
            manifest, artifact = _preview_manifest(sb)
            command = install_command(manifest, artifact, owner=owner, existing=existing)
            _run_guide_command(sb, command, _python(prefix) if owner == "pip" else BASE_PYTHON)
            identity = _verify_owner(sb, owner, prefix)
            assert identity["version"] == manifest.version
            assert Path(identity["prefix"]).resolve() == prefix
            assert Path(identity["package"]).resolve().is_relative_to(prefix)
            assert identity["isolated"] == 1

    # 2. Hash failure leaves existing version untouched
    for owner in ("uv", "pipx", "pip"):
        sb = _make_sandbox(tmp_path / f"guide_hash_{owner}", _pipx_shared_libs)
        _, prefix = _owner_environment(sb, owner, existing=True)
        manifest, artifact = _preview_manifest(sb, damaged_hash=True)
        command = install_command(manifest, artifact, owner=owner, existing=True)
        result = _run_guide_command(sb, command, _python(prefix) if owner == "pip" else BASE_PYTHON, check=False)
        assert result.returncode != 0
        assert "no package manager was started" in result.stderr
        assert _verify_owner(sb, owner, prefix)["version"] == "0.0.1"

    # 3. Exact preview does not silently remove manager pin
    for owner in ("uv", "pipx"):
        sb = _make_sandbox(tmp_path / f"guide_pin_{owner}", _pipx_shared_libs)
        executable, prefix = _owner_environment(sb, owner, existing=False)
        if owner == "uv":
            _run([executable, "tool", "install", "nanobot-ai==0.0.1"], sb)
        else:
            _run([executable, "install", "--skip-maintenance", "nanobot-ai"], sb)
            _run([executable, "pin", "nanobot-ai"], sb)
        manifest, artifact = _preview_manifest(sb)
        command = install_command(manifest, artifact, owner=owner, existing=True)
        result = _run_guide_command(sb, command, BASE_PYTHON, check=False)
        assert (result.returncode == 0) == (owner == "pipx")
        assert _verify_owner(sb, owner, prefix)["version"] == "0.0.1"

    # 4. Exact pipx target preserves injected package and records new spec
    sb_inj = _make_sandbox(tmp_path / "guide_pipx_inject", _pipx_shared_libs)
    pipx, prefix = _owner_environment(sb_inj, "pipx", existing=True)
    _wheel(sb_inj["wheels"], "1.0.0", package="fixture-helper")
    _run([pipx, "inject", "--skip-maintenance", "nanobot-ai", "fixture-helper"], sb_inj)
    receipt = prefix / "pipx_metadata.json"
    before = json.loads(receipt.read_text(encoding="utf-8"))
    manifest, artifact = _preview_manifest(sb_inj)
    command = install_command(manifest, artifact, owner="pipx", existing=True)
    _run_guide_command(sb_inj, command, BASE_PYTHON)
    after = json.loads(receipt.read_text(encoding="utf-8"))
    assert after["injected_packages"] == before["injected_packages"]
    assert after["source_interpreter"] == before["source_interpreter"]
    assert after["main_package"]["package_or_url"] == f"nanobot-ai @ {(sb_inj['cwd'] / artifact.filename).as_uri()}"
    _run([str(_python(prefix)), "-I", "-c", "import fixture_helper"], sb_inj)
    assert _verify_owner(sb_inj, "pipx", prefix)["version"] == manifest.version


def test_public_installer_exact_wheel_upgrades_and_extras(tmp_path, _pipx_shared_libs):
    # 1. Accepts verified exact preview across all owners & fresh/existing states
    for owner in ("uv", "pipx", "pip", "managed"):
        for existing in (False, True):
            sb = _make_sandbox(tmp_path / f"wheel_{owner}_{existing}", _pipx_shared_libs)
            if owner == "managed":
                prefix = sb["root"] / "managed"
                if existing:
                    _wheel(sb["wheels"], "0.0.1")
                    _installer(sb)
            else:
                executable, prefix = _owner_environment(sb, owner, existing=existing)
                if owner == "pip":
                    sb["env"]["PYTHON"] = executable
                elif not existing:
                    prefix = sb["root"] / "managed"
            manifest, artifact = _preview_manifest(sb)
            result = _installer(sb, *_wheel_arguments(sb, artifact))
            identity = _identity(result)
            assert identity["version"] == manifest.version
            assert Path(identity["prefix"]).resolve() == prefix
            assert Path(identity["python"]).absolute() == _python(prefix)
            assert (sb["cwd"] / artifact.filename).is_file()

    # 2. pipx preview preserves requested extras
    sb_pipx = _make_sandbox(tmp_path / "pipx_extras", _pipx_shared_libs)
    pipx = _expose(sb_pipx, "pipx")
    prefix = sb_pipx["root"] / "pipx/venvs/nanobot-ai"
    _wheel(sb_pipx["wheels"], "0.0.1", extras=("feature",))
    _run([pipx, "install", "--skip-maintenance", "nanobot-ai[feature]"], sb_pipx)
    _, artifact = _preview_manifest(sb_pipx, extras=("feature",))
    _installer(sb_pipx, *_wheel_arguments(sb_pipx, artifact))
    record = json.loads((prefix / "pipx_metadata.json").read_text(encoding="utf-8"))
    assert record["main_package"]["package_or_url"].startswith("nanobot-ai[feature] @ ")

    # 3. uv preview preserves requested extras
    sb_uv = _make_sandbox(tmp_path / "uv_extras", _pipx_shared_libs)
    uv = _expose(sb_uv, "uv")
    prefix = sb_uv["root"] / "uv-tools/nanobot-ai"
    _wheel(sb_uv["wheels"], "0.0.1", extras=("feature",))
    _run([uv, "tool", "install", "--python", BASE_PYTHON, "nanobot-ai[feature]"], sb_uv)
    _, artifact = _preview_manifest(sb_uv, extras=("feature",))
    _installer(sb_uv, *_wheel_arguments(sb_uv, artifact))
    record = tomllib.loads((prefix / "uv-receipt.toml").read_text(encoding="utf-8"))
    assert any(item.get("extras") == ["feature"] for item in record["tool"]["requirements"])


def test_public_installer_exact_wheel_rejections_and_dry_run(tmp_path, _pipx_shared_libs):
    # 1. Rejects damaged wheel before environment creation
    sb1 = _make_sandbox(tmp_path / "damaged", _pipx_shared_libs)
    _expose(sb1, "uv")
    _, artifact = _preview_manifest(sb1, damaged_hash=True)
    res1 = _installer(sb1, *_wheel_arguments(sb1, artifact), check=False)
    assert res1.returncode != 0
    assert "SHA-256 mismatch" in res1.stdout + res1.stderr
    assert not (sb1["root"] / "uv-tools/nanobot-ai").exists()
    assert not (sb1["root"] / "managed").exists()

    # 2. Does not report pinned pipx skip as preview success
    sb2 = _make_sandbox(tmp_path / "pinned", _pipx_shared_libs)
    pipx, prefix = _owner_environment(sb2, "pipx", existing=True)
    _run([pipx, "pin", "nanobot-ai"], sb2)
    _, artifact = _preview_manifest(sb2)
    res2 = _installer(sb2, *_wheel_arguments(sb2, artifact), check=False)
    assert res2.returncode != 0
    assert "requested version was not installed" in res2.stdout + res2.stderr
    assert "INSTALLER_PROBE" not in res2.stdout
    assert _verify_owner(sb2, "pipx", prefix)["version"] == "0.0.1"

    # 3. Wheel dry-run validates without installing
    sb3 = _make_sandbox(tmp_path / "dry", _pipx_shared_libs)
    _expose(sb3, "uv")
    manifest, artifact = _preview_manifest(sb3)
    res3 = _installer(sb3, "--dry-run", *_wheel_arguments(sb3, artifact))
    assert f"verified wheel {manifest.version}" in res3.stdout
    assert not (sb3["root"] / "uv-tools/nanobot-ai").exists()

    # 4. Refuses missing previously requested pipx extra
    sb4 = _make_sandbox(tmp_path / "missing_extra", _pipx_shared_libs)
    pipx = _expose(sb4, "pipx")
    prefix = sb4["root"] / "pipx/venvs/nanobot-ai"
    _wheel(sb4["wheels"], "0.0.1", extras=("feature",))
    _run([pipx, "install", "--skip-maintenance", "nanobot-ai[feature]"], sb4)
    _, artifact = _preview_manifest(sb4)
    res4 = _installer(sb4, *_wheel_arguments(sb4, artifact), check=False)
    assert res4.returncode != 0
    assert "does not provide all existing pipx extras" in res4.stdout + res4.stderr
    assert _verify_owner(sb4, "pipx", prefix)["version"] == "0.0.1"

    # 5. Incomplete wheel request never falls back to PyPI
    sb5 = _make_sandbox(tmp_path / "incomplete", _pipx_shared_libs)
    _wheel(sb5["wheels"], "0.0.1")
    flag = "-Wheel" if WINDOWS else "--wheel"
    res5 = _installer(sb5, flag, "missing.whl", check=False)
    assert res5.returncode != 0
    assert "supplied together" in res5.stdout + res5.stderr
    assert not (sb5["root"] / "managed").exists()

    # 6. Wrong platform wheel keeps original environment
    sb6 = _make_sandbox(tmp_path / "wrong_plat", _pipx_shared_libs)
    python, prefix = _owner_environment(sb6, "pip", existing=True)
    sb6["env"]["PYTHON"] = python
    foreign = "macosx_13_0_arm64" if WINDOWS else "win_amd64"
    wheel = _wheel(sb6["cwd"], "0.0.2.dev1", platform=foreign)
    artifact = releases.ReleaseArtifact(filename=wheel.name, size=wheel.stat().st_size,
                                        sha256=hashlib.sha256(wheel.read_bytes()).hexdigest())
    res6 = _installer(sb6, *_wheel_arguments(sb6, artifact), check=False)
    assert res6.returncode != 0
    assert "retry this exact handoff" in res6.stdout + res6.stderr
    assert "uv tool install --force" not in res6.stdout + res6.stderr
    assert _verify_owner(sb6, "pip", prefix)["version"] == "0.0.1"


def test_bootstrap_verify_program_downloads_validation_and_redirects(tmp_path, monkeypatch, capsys):
    # 1. Downloads only target wheel per (script, system, machine) and reuses cached wheel
    platforms = [
        ("darwin", "arm64", "macosx_13_0_arm64"),
        ("darwin", "x86_64", "macosx_13_0_x86_64"),
        ("linux", "aarch64", "manylinux_2_17_aarch64"),
        ("linux", "x86_64", "manylinux_2_17_x86_64"),
        ("win32", "AMD64", "win_amd64"),
    ]
    for script in ("install.sh", "install.ps1"):
        for system, machine, expected in platforms:
            with monkeypatch.context() as mp:
                run, manifest, payloads, requests, cache = _make_published_release(
                    tmp_path / f"dl_{script}_{system}_{machine}", mp,
                )
                mp.setattr(sys, "platform", system)
                mp.setattr(platform, "machine", lambda _m=machine: _m)
                mp.setattr(platform, "mac_ver", lambda _m=machine: ("15.0", ("", "", ""), _m))
                mp.setattr(os, "confstr", lambda _: "glibc 2.17", raising=False)
                mp.setattr(sysconfig, "get_platform", lambda: "win-amd64")
                capsys.readouterr()
                run(script)
                filename = f"nanobot_ai-{manifest.version}-py3-none-{expected}.whl"
                assert len(requests) == 2 and requests[-1].endswith("/" + filename)
                files = list(cache.rglob("*.whl"))
                assert len(files) == 1 and files[0].name == filename
                assert files[0].read_bytes() == payloads[requests[-1]]
                assert capsys.readouterr().out.strip() == f"nanobot-ai @ {files[0].as_uri()}|{manifest.version}"
                run(script)
                assert len(requests) == 3 and requests[-1].endswith("release-manifest.json")
                assert not list(cache.rglob("*.part"))

    # 2. Dry run, bad manifest hash, and damaged wheel download checks for both scripts
    for script in ("install.sh", "install.ps1"):
        with monkeypatch.context() as mp:
            run, manifest, _, requests, cache = _make_published_release(tmp_path / f"dry_{script}", mp)
            capsys.readouterr()
            namespace = run(script, dry_run=True)
            assert len(requests) == 1 and not cache.exists()
            assert f"|{manifest.version}" in capsys.readouterr().out
            assert namespace["native_platform"]() in {tag.platform for tag in sys_tags()}

        with monkeypatch.context() as mp:
            run, _, _, requests, cache = _make_published_release(tmp_path / f"badhash_{script}", mp)
            with pytest.raises(SystemExit, match="manifest size or SHA-256"):
                run(script, manifest_hash="0" * 64)
            assert len(requests) == 1 and not cache.exists()

        with monkeypatch.context() as mp:
            run, manifest, payloads, requests, cache = _make_published_release(tmp_path / f"damaged_{script}", mp)
            for artifact in manifest.artifacts:
                if artifact.filename.endswith(".whl"):
                    payloads[manifest.artifact_url(artifact).split("#")[0]] = b"truncated"
            with pytest.raises(SystemExit, match="wheel size or SHA-256"):
                run(script)
            assert len(requests) == 2
            assert not list(cache.rglob("*.whl")) and not list(cache.rglob("*.part"))

    # 3. Incompatible Linux glibc rejects before any download
    for idx, libc in enumerate(["", "glibc 2.16"]):
        with monkeypatch.context() as mp:
            run, _, _, requests, cache = _make_published_release(tmp_path / f"glibc_{idx}", mp)
            mp.setattr(sys, "platform", "linux")
            mp.setattr(os, "confstr", lambda _, _l=libc: _l, raising=False)
            with pytest.raises(SystemExit, match="glibc 2.17"):
                run("install.sh")
            assert not requests and not cache.exists()

    # 4. Rejects download redirects outside approved HTTPS project hosts
    with monkeypatch.context() as mp:
        run, _, _, _, _ = _make_published_release(tmp_path / "redirects", mp)
        namespace = run("install.sh", dry_run=True)
        handler = namespace["ReleaseRedirect"]()
        for url in (
            "http://github.com/file",
            "https://example.com/file",
            "https://github.com:8443/file",
            "https://user:password@github.com/file",
            "https://127.0.0.1/file",
        ):
            with pytest.raises(SystemExit, match="approved HTTPS hosts"):
                handler.redirect_request(urllib.request.Request("https://github.com/file"), None, 302, "Found", {}, url)


def test_public_installer_https_release_flows(tmp_path, _pipx_shared_libs, release_https):
    manifest, digest, payloads, requests, network = release_https

    # 1. Download-to-owner upgrade over HTTPS across owners and fresh/existing states
    for owner in ("uv", "pipx", "managed"):
        for existing in (False, True):
            requests.clear()
            sb = _make_sandbox(tmp_path / f"https_{owner}_{existing}", _pipx_shared_libs)
            if owner == "managed":
                prefix = sb["root"] / "managed"
                if existing:
                    _wheel(sb["wheels"], "0.0.1")
                    _installer(sb)
            else:
                _, prefix = _owner_environment(sb, owner, existing=existing)
                if not existing:
                    prefix = sb["root"] / "managed"
            sb["env"].update(network)
            result = _installer(sb, *_release_arguments(manifest.version, digest))
            identity = _identity(result)
            assert identity["version"] == manifest.version
            assert Path(identity["prefix"]).resolve() == prefix
            assert len(requests) == 2
            cached = list((sb["root"] / ".nanobot/downloads/releases").rglob("*.whl"))
            assert len(cached) == 1 and requests[-1].endswith(cached[0].name)

    # 2. Release dry-run over HTTPS is read-only
    requests.clear()
    sb_dry = _make_sandbox(tmp_path / "https_dry", _pipx_shared_libs)
    sb_dry["env"].update(network)
    res_dry = _installer(sb_dry, "--dry-run", *_release_arguments(manifest.version, digest))
    assert "its wheel was not downloaded" in res_dry.stdout
    assert len(requests) == 1
    assert not (sb_dry["root"] / "managed").exists()
    assert not (sb_dry["root"] / ".nanobot/downloads/releases").exists()

    # 3. Release bootstrap preserves explicit manager pins
    for owner in ("uv", "pipx"):
        requests.clear()
        sb_pin = _make_sandbox(tmp_path / f"https_pin_{owner}", _pipx_shared_libs)
        executable, prefix = _owner_environment(sb_pin, owner, existing=False)
        if owner == "uv":
            _run([executable, "tool", "install", "nanobot-ai==0.0.1"], sb_pin)
            receipt = prefix / "uv-receipt.toml"
        else:
            _run([executable, "install", "--skip-maintenance", "nanobot-ai"], sb_pin)
            _run([executable, "pin", "nanobot-ai"], sb_pin)
            receipt = prefix / "pipx_metadata.json"
        before = receipt.read_bytes()
        sb_pin["env"].update(network)
        res_pin = _installer(sb_pin, *_release_arguments(manifest.version, digest), check=False)
        assert res_pin.returncode != 0
        assert "INSTALLER_PROBE" not in res_pin.stdout
        assert len(requests) == 2
        assert receipt.read_bytes() == before
        assert _verify_owner(sb_pin, owner, prefix)["version"] == "0.0.1"
        assert not (sb_pin["root"] / "managed").exists()

    # 4. Damaged HTTPS download never updates existing package or retains bad wheel
    requests.clear()
    sb_dmg = _make_sandbox(tmp_path / "https_damaged", _pipx_shared_libs)
    _, prefix = _owner_environment(sb_dmg, "uv", existing=True)
    for artifact in manifest.artifacts:
        if artifact.filename.endswith(".whl"):
            payloads[manifest.artifact_url(artifact).split("#")[0]] = b"damaged download"
    sb_dmg["env"].update(network)
    res_dmg = _installer(sb_dmg, *_release_arguments(manifest.version, digest), check=False)
    assert res_dmg.returncode != 0 and "wheel size or SHA-256 mismatch" in res_dmg.stdout + res_dmg.stderr
    assert len(requests) == 2
    assert _verify_owner(sb_dmg, "uv", prefix)["version"] == "0.0.1"
    cache = sb_dmg["root"] / ".nanobot/downloads/releases"
    assert not list(cache.rglob("*.whl")) and not list(cache.rglob("*.part"))


@pytest.mark.skipif(WINDOWS, reason="Unix bootstrap command; Windows installer is tested separately")
def test_generated_bootstrap_command_downloads_and_upgrades_original_owner(sandbox, release_https):
    manifest, digest, payloads, requests, network = release_https
    _expose(sandbox, "curl")
    _, prefix = _owner_environment(sandbox, "uv", existing=True)
    installer_url = f"https://raw.githubusercontent.com/HKUDS/nanobot/{manifest.candidate_commit}/scripts/install.sh"
    payloads[installer_url] = (SCRIPTS / "install.sh").read_bytes()
    sandbox["env"].update(network)
    unix, _ = bootstrap_commands(manifest, digest)
    identity = _identity(_run(["/bin/sh", "-c", unix], sandbox))
    assert identity["version"] == manifest.version
    assert Path(identity["prefix"]).resolve() == prefix
    assert requests[0] == installer_url and len(requests) == 3
    assert not list(sandbox["root"].glob("*/install.sh"))
