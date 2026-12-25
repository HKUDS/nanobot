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


def _owner_environment(sandbox, owner, *, existing, create_integration_env=None):
    _wheel(sandbox["wheels"], "0.0.1")
    if owner == "pip":
        prefix = sandbox["root"] / "ordinary-venv"
        if create_integration_env is not None:
            executable = str(create_integration_env(prefix))
        else:
            _run([BASE_PYTHON, "-I", "-m", "venv", str(prefix)], sandbox)
            executable = str(_python(prefix))
        if existing:
            _run([executable, "-I", "-m", "pip", "install", "nanobot-ai"], sandbox)
    else:
        executable = _expose(sandbox, owner)
        prefix = sandbox["root"] / ("uv-tools/nanobot-ai" if owner == "uv" else "pipx/venvs/nanobot-ai")
        sandbox["env"]["UV_PYTHON"] = BASE_PYTHON
        if existing:
            command = (
                [executable, "tool", "install", "--python", BASE_PYTHON, "nanobot-ai"]
                if owner == "uv"
                else [executable, "install", "--skip-maintenance", "--python", BASE_PYTHON, "nanobot-ai"]
            )
            _run(command, sandbox)
    return executable, prefix


def _verify_owner(sandbox, owner, prefix):
    if owner == "pip":
        return _identity(_run([str(_python(prefix)), "-I", "-m", "nanobot", "--version"], sandbox))
    command = verification_command(owner, windows=WINDOWS)
    shell = ["powershell", "-NoProfile", "-NonInteractive", "-Command"] if WINDOWS else ["/bin/sh", "-c"]
    return _identity(_run([*shell, command], sandbox))


def _run_guide_command(sandbox, command, python, *, check=True):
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


def _build_release_payloads(base_dir: Path):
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
    return manifest, payloads, base


def _make_published_release(base_dir: Path, mp: pytest.MonkeyPatch):
    manifest, payloads, base = _build_release_payloads(base_dir)
    version = manifest.version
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


@pytest.fixture(scope="module")
def release_https(tmp_path_factory):
    openssl = shutil.which("openssl")
    if not openssl:
        pytest.skip("OpenSSL is required for the isolated HTTPS installer check")
    work = tmp_path_factory.mktemp("release-https")
    cert, key = work / "test-ca.pem", work / "test-ca-key.pem"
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
    manifest, payloads, _ = _build_release_payloads(work / "payloads")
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


def test_installer_uv_upgrade_activated_refusal_and_dry_run(tmp_path, _pipx_shared_libs):
    sb = _make_sandbox(tmp_path / "upgrade_uv", _pipx_shared_libs)
    executable = _expose(sb, "uv")
    _wheel(sb["wheels"], "0.0.1")
    _run([executable, "tool", "install", "--python", BASE_PYTHON, "nanobot-ai"], sb)
    prefix = sb["root"] / "uv-tools/nanobot-ai"
    before = _identity(_installer(sb))
    assert before["version"] == "0.0.1"
    assert Path(before["prefix"]).resolve() == prefix
    assert Path(before["package"]).resolve().is_relative_to(prefix)
    assert Path(before["python"]).absolute() == _python(prefix)
    assert before["isolated"] == 1
    assert before["args"] == ["--version"]

    _wheel(sb["wheels"], "0.0.2")
    sb["env"]["PYTHON"] = before["python"]
    refused = _installer(sb, check=False)
    assert refused.returncode != 0
    assert "active Python belongs to uv or pipx" in refused.stdout + refused.stderr
    assert _identity(_run([before["python"], "-I", "-m", "nanobot", "--version"], sb))["version"] == "0.0.1"

    sb["env"]["PYTHON"] = BASE_PYTHON
    after = _identity(_installer(sb))
    assert after["version"] == "0.0.2"
    assert Path(after["prefix"]).resolve() == prefix
    assert Path(after["package"]).resolve().is_relative_to(prefix)
    assert Path(after["python"]).absolute() == _python(prefix)
    assert after["isolated"] == 1
    assert after["args"] == ["--version"]
    assert not (sb["root"] / "managed").exists()

    sb_dry = _make_sandbox(tmp_path / "dry_run", _pipx_shared_libs)
    _expose(sb_dry, "uv")
    res_dry = _installer(sb_dry, "--dry-run")
    assert "dedicated virtual environment" in res_dry.stdout
    assert not (sb_dry["root"] / "uv-tools").exists()
    assert "INSTALLER_PROBE" not in res_dry.stdout


def test_installer_pipx_upgrade_and_custom_policy_refusals(tmp_path, _pipx_shared_libs):
    sb = _make_sandbox(tmp_path / "upgrade_pipx", _pipx_shared_libs)
    executable = _expose(sb, "pipx")
    _wheel(sb["wheels"], "0.0.1")
    _run([executable, "install", "--skip-maintenance", "--python", BASE_PYTHON, "nanobot-ai"], sb)
    prefix = sb["root"] / "pipx/venvs/nanobot-ai"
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

    for custom in ("constraint", "pip-options"):
        sb_pol = _make_sandbox(tmp_path / f"pipx_policy_{custom}", _pipx_shared_libs)
        pipx = _expose(sb_pol, "pipx")
        _wheel(sb_pol["wheels"], "0.0.1")
        requirement = "nanobot-ai>=0.0.1,<0.1" if custom == "constraint" else "nanobot-ai"
        options = ["--pip-args=--no-deps"] if custom == "pip-options" else []
        _run([pipx, "install", "--skip-maintenance", "--python", BASE_PYTHON, *options, requirement], sb_pol)
        pol_prefix = sb_pol["root"] / "pipx/venvs/nanobot-ai"
        receipt = pol_prefix / "pipx_metadata.json"
        original = receipt.read_bytes()
        _, artifact = _preview_manifest(sb_pol)
        _wheel(sb_pol["wheels"], "0.0.2")
        for arguments in (_wheel_arguments(sb_pol, artifact), []):
            result = _installer(sb_pol, *arguments, check=False)
            assert result.returncode != 0
            assert "pipx installation settings" in result.stdout + result.stderr
            assert receipt.read_bytes() == original
            assert _verify_owner(sb_pol, "pipx", pol_prefix)["version"] == "0.0.1"
            assert not (sb_pol["root"] / "managed").exists()


def test_installer_managed_fresh_default_and_upgrade(tmp_path, _pipx_shared_libs):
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


def test_installer_managed_wrapper_precedence_and_active_venv(tmp_path, _pipx_shared_libs, create_integration_env):
    sb_mgr = _make_sandbox(tmp_path / "managed_wrapper_and_owner_wins", _pipx_shared_libs)
    _wheel(sb_mgr["wheels"], "0.0.1")
    managed_prefix = sb_mgr["root"] / "managed"
    res = _installer(sb_mgr)
    before = _identity(res)
    assert Path(before["prefix"]).resolve() == managed_prefix
    assert before["isolated"] == 1
    if WINDOWS:
        wrapper = sb_mgr["root"] / "launchers/nanobot.cmd"
        assert wrapper.is_file()
        assert "Generated by nanobot installer." in wrapper.read_text(encoding="utf-8")
        assert "$env:Path =" in res.stdout
    else:
        wrapper = sb_mgr["root"] / "launchers/nanobot"
        assert _identity(_run([str(wrapper), "--version"], sb_mgr)) == before
        assert "export PATH=" in res.stdout
    _expose(sb_mgr, "uv")
    _wheel(sb_mgr["wheels"], "0.0.2")
    after = _identity(_installer(sb_mgr))
    assert after["version"] == "0.0.2"
    assert after["prefix"] == before["prefix"]
    assert after["python"] == before["python"]
    assert not (sb_mgr["root"] / "uv-tools/nanobot-ai").exists()

    sb_active = _make_sandbox(tmp_path / "python_venv_active", _pipx_shared_libs)
    _wheel(sb_active["wheels"], "0.0.1")
    active_prefix = sb_active["root"] / "active"
    sb_active["env"]["PYTHON"] = str(create_integration_env(active_prefix))
    ident = _identity(_installer(sb_active))
    assert Path(ident["prefix"]).resolve() == active_prefix
    assert ident["isolated"] == 1


def test_installer_managed_no_fallthrough_with_uv(tmp_path, _pipx_shared_libs):
    sb_nf = _make_sandbox(tmp_path / "no_fallthrough_uv", _pipx_shared_libs)
    _expose(sb_nf, "uv")
    res_nf = _installer(sb_nf, check=False)
    assert res_nf.returncode != 0
    assert (sb_nf["root"] / "managed").exists()
    assert not (sb_nf["root"] / "uv-tools/nanobot-ai").exists()
    assert not (sb_nf["root"] / "pipx/venvs/nanobot-ai").exists()
    assert "INSTALLER_PROBE" not in res_nf.stdout
    rcpt = sb_nf["root"] / "managed/nanobot-install.json"
    selection = rcpt.read_bytes()
    _wheel(sb_nf["wheels"], "0.0.1", installer_receipt=True)
    retried = _identity(_installer(sb_nf))
    assert Path(retried["prefix"]).resolve() == sb_nf["root"] / "managed"
    assert rcpt.read_bytes() == selection
    assert json.loads(selection)["extras"] == []
    assert not (sb_nf["root"] / "uv-tools/nanobot-ai").exists()
    assert not (sb_nf["root"] / "pipx/venvs/nanobot-ai").exists()


def test_installer_pipx_owner_precedence_conflicts_and_no_fallthrough(tmp_path, _pipx_shared_libs):
    sb = _make_sandbox(tmp_path / "owner_wins_pipx", _pipx_shared_libs)
    executable = _expose(sb, "pipx")
    _wheel(sb["wheels"], "0.0.1")
    _run([executable, "install", "--skip-maintenance", "--python", BASE_PYTHON, "nanobot-ai"], sb)
    before = _identity(_installer(sb))
    _expose(sb, "uv")
    _wheel(sb["wheels"], "0.0.2")
    after = _identity(_installer(sb))
    assert after["version"] == "0.0.2"
    assert after["prefix"] == before["prefix"]
    assert after["python"] == before["python"]
    assert not (sb["root"] / "uv-tools/nanobot-ai").exists()

    sb_multi = _make_sandbox(tmp_path / "multi_owner", _pipx_shared_libs)
    uv, pipx = _expose(sb_multi, "uv"), _expose(sb_multi, "pipx")
    _wheel(sb_multi["wheels"], "0.0.1")
    _run([uv, "tool", "install", "--python", BASE_PYTHON, "nanobot-ai"], sb_multi)
    _run([pipx, "install", "--skip-maintenance", "--python", BASE_PYTHON, "nanobot-ai"], sb_multi)
    _wheel(sb_multi["wheels"], "0.0.2")
    result = _installer(sb_multi, check=False)
    assert result.returncode != 0
    assert "Multiple nanobot installations" in result.stdout + result.stderr
    for p in (sb_multi["root"] / "uv-tools/nanobot-ai", sb_multi["root"] / "pipx/venvs/nanobot-ai"):
        assert _identity(_run([str(_python(p)), "-I", "-m", "nanobot", "--version"], sb_multi))["version"] == "0.0.1"

    sb_nf = _make_sandbox(tmp_path / "no_fallthrough_pipx", _pipx_shared_libs)
    _expose(sb_nf, "pipx")
    res_nf = _installer(sb_nf, check=False)
    assert res_nf.returncode != 0
    assert (sb_nf["root"] / "managed").exists()
    assert not (sb_nf["root"] / "uv-tools/nanobot-ai").exists()
    assert not (sb_nf["root"] / "pipx/venvs/nanobot-ai").exists()
    assert "INSTALLER_PROBE" not in res_nf.stdout
    rcpt = sb_nf["root"] / "managed/nanobot-install.json"
    selection = rcpt.read_bytes()
    _wheel(sb_nf["wheels"], "0.0.1", installer_receipt=True)
    retried = _identity(_installer(sb_nf))
    assert Path(retried["prefix"]).resolve() == sb_nf["root"] / "managed"
    assert rcpt.read_bytes() == selection
    assert json.loads(selection)["extras"] == []
    assert not (sb_nf["root"] / "uv-tools/nanobot-ai").exists()
    assert not (sb_nf["root"] / "pipx/venvs/nanobot-ai").exists()


def test_installer_pinned_uv_preserves_constraint_across_all_flows(tmp_path, _pipx_shared_libs, release_https):
    manifest, digest, _, requests, network = release_https
    sb = _make_sandbox(tmp_path / "pinned_uv", _pipx_shared_libs)
    executable, prefix = _owner_environment(sb, "uv", existing=False)
    _run([executable, "tool", "install", "nanobot-ai==0.0.1"], sb)
    receipt = prefix / "uv-receipt.toml"
    before = receipt.read_bytes()

    requests.clear()
    saved_env = dict(sb["env"])
    sb["env"].update(network)
    try:
        res_https = _installer(sb, *_release_arguments(manifest.version, digest), check=False)
    finally:
        sb["env"] = saved_env
    assert res_https.returncode != 0
    assert "INSTALLER_PROBE" not in res_https.stdout
    assert len(requests) == 2
    assert receipt.read_bytes() == before
    assert _verify_owner(sb, "uv", prefix)["version"] == "0.0.1"
    assert not (sb["root"] / "managed").exists()

    guide_manifest, guide_artifact = _preview_manifest(sb)
    guide_cmd = install_command(guide_manifest, guide_artifact, owner="uv", existing=True)
    res_guide = _run_guide_command(sb, guide_cmd, BASE_PYTHON, check=False)
    assert res_guide.returncode != 0
    assert _verify_owner(sb, "uv", prefix)["version"] == "0.0.1"

    _wheel(sb["wheels"], "0.0.2")
    assert _identity(_installer(sb))["version"] == "0.0.1"
    assert "==0.0.1" in receipt.read_text(encoding="utf-8")


def test_installer_pinned_pipx_preserves_pin_across_all_flows(tmp_path, _pipx_shared_libs, release_https):
    manifest, digest, _, requests, network = release_https
    sb = _make_sandbox(tmp_path / "pinned_pipx", _pipx_shared_libs)
    executable, prefix = _owner_environment(sb, "pipx", existing=True)
    _run([executable, "pin", "nanobot-ai"], sb)
    receipt = prefix / "pipx_metadata.json"
    before = receipt.read_bytes()

    requests.clear()
    saved_env = dict(sb["env"])
    sb["env"].update(network)
    try:
        res_https = _installer(sb, *_release_arguments(manifest.version, digest), check=False)
    finally:
        sb["env"] = saved_env
    assert res_https.returncode != 0
    assert "INSTALLER_PROBE" not in res_https.stdout
    assert len(requests) == 2
    assert receipt.read_bytes() == before
    assert _verify_owner(sb, "pipx", prefix)["version"] == "0.0.1"
    assert not (sb["root"] / "managed").exists()

    guide_manifest, guide_artifact = _preview_manifest(sb)
    res_wheel = _installer(sb, *_wheel_arguments(sb, guide_artifact), check=False)
    assert res_wheel.returncode != 0
    assert "requested version was not installed" in res_wheel.stdout + res_wheel.stderr
    assert "INSTALLER_PROBE" not in res_wheel.stdout
    assert _verify_owner(sb, "pipx", prefix)["version"] == "0.0.1"

    guide_cmd = install_command(guide_manifest, guide_artifact, owner="pipx", existing=True)
    res_guide = _run_guide_command(sb, guide_cmd, BASE_PYTHON, check=False)
    assert res_guide.returncode == 0
    assert _verify_owner(sb, "pipx", prefix)["version"] == "0.0.1"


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
    source = (SCRIPTS / "install.ps1").read_text(encoding="utf-8")
    assert "function Write-ManagedWrapper" in source
    assert "nanobot.cmd" in source
    assert "Write-ManagedWrapper" in source.split("function Install-WithManagedVenv", 1)[1]
    assert "$env:Path =" in source

    command = [BASE_PYTHON, "-I", "-c",
               "import sys, time; print('installer-stage', flush=True); "
               "print('manager-stage', file=sys.stderr, flush=True); time.sleep(10)"]
    with pytest.raises(pytest.fail.Exception, match="(?s)installer-stage.*manager-stage"):
        _run(command, sandbox, timeout=1)


@pytest.mark.parametrize("owner", ["uv", "pipx", "pip"])
def test_generated_exact_preview_guide_commands(tmp_path, _pipx_shared_libs, create_integration_env, owner):
    for existing in (False, True):
        sb = _make_sandbox(tmp_path / f"guide_{owner}_{existing}", _pipx_shared_libs)
        _, prefix = _owner_environment(sb, owner, existing=existing, create_integration_env=create_integration_env)
        guide_python = _python(prefix) if owner == "pip" else BASE_PYTHON
        if existing:
            bad_manifest, bad_artifact = _preview_manifest(sb, damaged_hash=True)
            bad_command = install_command(bad_manifest, bad_artifact, owner=owner, existing=True)
            bad_result = _run_guide_command(sb, bad_command, guide_python, check=False)
            assert bad_result.returncode != 0
            assert "no package manager was started" in bad_result.stderr
            assert _verify_owner(sb, owner, prefix)["version"] == "0.0.1"
        manifest, artifact = _preview_manifest(sb)
        command = install_command(manifest, artifact, owner=owner, existing=existing)
        _run_guide_command(sb, command, guide_python)
        identity = _verify_owner(sb, owner, prefix)
        assert identity["version"] == manifest.version
        assert Path(identity["prefix"]).resolve() == prefix
        assert Path(identity["package"]).resolve().is_relative_to(prefix)
        assert identity["isolated"] == 1


def test_generated_preview_guide_preserves_pipx_injected_packages(tmp_path, _pipx_shared_libs):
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


@pytest.mark.parametrize("owner", ["uv", "pipx", "pip", "managed"])
def test_public_installer_exact_wheel_upgrades_and_extras(tmp_path, _pipx_shared_libs, create_integration_env, owner):
    for existing in (False, True):
        sb = _make_sandbox(tmp_path / f"wheel_{owner}_{existing}", _pipx_shared_libs)
        if owner == "managed":
            prefix = sb["root"] / "managed"
            if existing:
                _wheel(sb["wheels"], "0.0.1")
                _installer(sb)
        else:
            executable, prefix = _owner_environment(
                sb, owner, existing=existing, create_integration_env=create_integration_env,
            )
            if owner == "pip":
                sb["env"]["PYTHON"] = executable
            elif not existing:
                prefix = sb["root"] / "managed"
        if owner == "pip" and existing:
            foreign = "macosx_13_0_arm64" if WINDOWS else "win_amd64"
            foreign_wheel = _wheel(sb["cwd"], "0.0.2.dev1", platform=foreign)
            foreign_artifact = releases.ReleaseArtifact(
                filename=foreign_wheel.name, size=foreign_wheel.stat().st_size,
                sha256=hashlib.sha256(foreign_wheel.read_bytes()).hexdigest(),
            )
            bad = _installer(sb, *_wheel_arguments(sb, foreign_artifact), check=False)
            assert bad.returncode != 0
            assert "retry this exact handoff" in bad.stdout + bad.stderr
            assert "uv tool install --force" not in bad.stdout + bad.stderr
            assert _verify_owner(sb, "pip", prefix)["version"] == "0.0.1"
        manifest, artifact = _preview_manifest(sb)
        result = _installer(sb, *_wheel_arguments(sb, artifact))
        identity = _identity(result)
        assert identity["version"] == manifest.version
        assert Path(identity["prefix"]).resolve() == prefix
        assert Path(identity["python"]).absolute() == _python(prefix)
        assert (sb["cwd"] / artifact.filename).is_file()

    if owner == "pipx":
        sb_pipx = _make_sandbox(tmp_path / "pipx_extras", _pipx_shared_libs)
        pipx = _expose(sb_pipx, "pipx")
        prefix = sb_pipx["root"] / "pipx/venvs/nanobot-ai"
        _wheel(sb_pipx["wheels"], "0.0.1", extras=("feature",))
        _run([pipx, "install", "--skip-maintenance", "nanobot-ai[feature]"], sb_pipx)
        _, missing_extra_artifact = _preview_manifest(sb_pipx)
        refused = _installer(sb_pipx, *_wheel_arguments(sb_pipx, missing_extra_artifact), check=False)
        assert refused.returncode != 0
        assert "does not provide all existing pipx extras" in refused.stdout + refused.stderr
        assert _verify_owner(sb_pipx, "pipx", prefix)["version"] == "0.0.1"
        _, artifact = _preview_manifest(sb_pipx, extras=("feature",))
        _installer(sb_pipx, *_wheel_arguments(sb_pipx, artifact))
        record = json.loads((prefix / "pipx_metadata.json").read_text(encoding="utf-8"))
        assert record["main_package"]["package_or_url"].startswith("nanobot-ai[feature] @ ")
    elif owner == "uv":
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
    sb1 = _make_sandbox(tmp_path / "damaged", _pipx_shared_libs)
    _expose(sb1, "uv")
    _, artifact = _preview_manifest(sb1, damaged_hash=True)
    res1 = _installer(sb1, *_wheel_arguments(sb1, artifact), check=False)
    assert res1.returncode != 0
    assert "SHA-256 mismatch" in res1.stdout + res1.stderr
    assert not (sb1["root"] / "uv-tools/nanobot-ai").exists()
    assert not (sb1["root"] / "managed").exists()

    sb3 = _make_sandbox(tmp_path / "dry", _pipx_shared_libs)
    _expose(sb3, "uv")
    manifest, artifact = _preview_manifest(sb3)
    res3 = _installer(sb3, "--dry-run", *_wheel_arguments(sb3, artifact))
    assert f"verified wheel {manifest.version}" in res3.stdout
    assert not (sb3["root"] / "uv-tools/nanobot-ai").exists()

    sb5 = _make_sandbox(tmp_path / "incomplete", _pipx_shared_libs)
    _wheel(sb5["wheels"], "0.0.1")
    flag = "-Wheel" if WINDOWS else "--wheel"
    res5 = _installer(sb5, flag, "missing.whl", check=False)
    assert res5.returncode != 0
    assert "supplied together" in res5.stdout + res5.stderr
    assert not (sb5["root"] / "managed").exists()


def test_bootstrap_verify_program_downloads_validation_and_redirects(tmp_path, monkeypatch, capsys):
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

    for idx, libc in enumerate(["", "glibc 2.16"]):
        with monkeypatch.context() as mp:
            run, _, _, requests, cache = _make_published_release(tmp_path / f"glibc_{idx}", mp)
            mp.setattr(sys, "platform", "linux")
            mp.setattr(os, "confstr", lambda _, _l=libc: _l, raising=False)
            with pytest.raises(SystemExit, match="glibc 2.17"):
                run("install.sh")
            assert not requests and not cache.exists()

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


@pytest.mark.parametrize("owner", ["uv", "pipx", "managed"])
def test_public_installer_https_release_flows(tmp_path, _pipx_shared_libs, release_https, owner):
    manifest, digest, payloads, requests, network = release_https

    for existing in (False, True):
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
        if owner == "uv" and existing:
            requests.clear()
            saved_payloads = dict(payloads)
            try:
                for artifact in manifest.artifacts:
                    if artifact.filename.endswith(".whl"):
                        payloads[manifest.artifact_url(artifact).split("#")[0]] = b"damaged download"
                res_dmg = _installer(sb, *_release_arguments(manifest.version, digest), check=False)
            finally:
                payloads.clear()
                payloads.update(saved_payloads)
            assert res_dmg.returncode != 0 and "wheel size or SHA-256 mismatch" in res_dmg.stdout + res_dmg.stderr
            assert len(requests) == 2
            assert _verify_owner(sb, "uv", prefix)["version"] == "0.0.1"
            cache = sb["root"] / ".nanobot/downloads/releases"
            assert not list(cache.rglob("*.whl")) and not list(cache.rglob("*.part"))
        requests.clear()
        result = _installer(sb, *_release_arguments(manifest.version, digest))
        identity = _identity(result)
        assert identity["version"] == manifest.version
        assert Path(identity["prefix"]).resolve() == prefix
        assert len(requests) == 2
        cached = list((sb["root"] / ".nanobot/downloads/releases").rglob("*.whl"))
        assert len(cached) == 1 and requests[-1].endswith(cached[0].name)

    if owner == "managed":
        requests.clear()
        sb_dry = _make_sandbox(tmp_path / "https_dry", _pipx_shared_libs)
        sb_dry["env"].update(network)
        res_dry = _installer(sb_dry, "--dry-run", *_release_arguments(manifest.version, digest))
        assert "its wheel was not downloaded" in res_dry.stdout
        assert len(requests) == 1
        assert not (sb_dry["root"] / "managed").exists()
        assert not (sb_dry["root"] / ".nanobot/downloads/releases").exists()


@pytest.mark.skipif(WINDOWS, reason="Unix bootstrap command; Windows installer is tested separately")
def test_generated_bootstrap_command_downloads_and_upgrades_original_owner(sandbox, release_https):
    manifest, digest, payloads, requests, network = release_https
    requests.clear()
    _expose(sandbox, "curl")
    _, prefix = _owner_environment(sandbox, "uv", existing=True)
    installer_url = f"https://raw.githubusercontent.com/HKUDS/nanobot/{manifest.candidate_commit}/scripts/install.sh"
    payloads[installer_url] = (SCRIPTS / "install.sh").read_bytes()
    sandbox["env"].update(network)
    unix, _ = bootstrap_commands(manifest, digest)
    try:
        identity = _identity(_run(["/bin/sh", "-c", unix], sandbox))
    finally:
        payloads.pop(installer_url, None)
    assert identity["version"] == manifest.version
    assert Path(identity["prefix"]).resolve() == prefix
    assert requests[0] == installer_url and len(requests) == 3
    assert not list(sandbox["root"].glob("*/install.sh"))
