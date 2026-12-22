"""Build one public nanobot main commit locally; the signed desktop host is never modified."""

import argparse
import contextlib
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import urllib.error
import urllib.request
from pathlib import Path

SLOT = re.compile("r-[0-9a-f]{40}")


def present(path, kind=stat.S_ISREG):
    """Missing is allowed; links and unexpected entry types are not."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if not kind(info.st_mode) or getattr(info, "st_reparse_tag", 0):
        raise ValueError(f"Invalid beta update entry: {path.name}.")
    return True


def commands(venv):
    if os.name == "nt":
        return venv / "Scripts/python.exe", venv / "Scripts/nanobot.exe"
    return venv / "bin/python", venv / "bin/nanobot"


def commit(value):
    if not re.fullmatch("[0-9a-f]{40}", value):
        raise ValueError("Invalid beta runtime revision; no files were removed.")
    return value


def save(path, text):
    temporary = path.with_suffix(".tmp")
    temporary.unlink(missing_ok=True)
    with temporary.open("x", encoding="ascii") as out:
        out.write(text)
        out.flush()
        os.fsync(out.fileno())
    temporary.replace(path)


def remove(path):
    # rmtree does not follow links inside a tree. A top-level link belongs
    # to the slot, not its target (directory junctions distinguish Windows).
    if path.is_symlink():
        path.unlink()
    elif getattr(path, "is_junction", lambda: False)():
        path.rmdir()
    elif path.is_dir():
        def retry_readonly(function, name, error):
            if os.name != "nt" or not isinstance(error, PermissionError):
                raise error
            os.chmod(name, 0o700)
            function(name)
        if sys.version_info >= (3, 12):
            shutil.rmtree(path, onexc=retry_readonly)
        else:  # The contributor toolchain also supports Python 3.11.
            shutil.rmtree(path, onerror=lambda fn, name, info: retry_readonly(fn, name, info[1]))
    elif path.exists():
        path.unlink()


class Releases:
    def __init__(self, root, factory):
        self.root = root
        self.factory = commit(factory)

    def slot(self, sha):
        return self.root / ("r-" + commit(sha))

    @contextlib.contextmanager
    def locked(self):
        if not present(self.root, stat.S_ISDIR):
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = self.root / "update.lock"
        present(path)
        with path.open("a+b") as lock:
            if os.name == "nt":
                import msvcrt
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def selection(self, name):
        path = self.root / name
        if not present(path):
            return None, None
        base, _, sha = path.read_text(encoding="ascii").removesuffix("\n").partition("\n")
        base, sha = commit(base), commit(sha)
        if base != self.factory:
            return base, self.factory
        if sha != self.factory:
            self.check_runtime(sha)
        return base, sha

    def check_runtime(self, sha):
        slot = self.slot(sha)
        venv = slot / "venv"
        python, cli = commands(venv)
        if (not all(present(p, stat.S_ISDIR) for p in (slot, venv, cli.parent))
                or not present(venv / "nanobot-application") or not present(cli) or not python.is_file()):
            raise ValueError(f"Beta runtime {sha[:7]} is incomplete.")

    def current(self):
        if not present(self.root, stat.S_ISDIR):
            return self.factory
        return self.selection("active")[1] or self.factory

    def select(self, sha):
        save(self.root / "active", self.factory + "\n" + commit(sha))

    def clean(self, active):
        """Report deferred deletions; only a new build requires a clean workspace."""
        keep = self.slot(active) if active != self.factory else None
        blocked = []
        for child in self.root.iterdir():
            if child.name in {"work", "active.tmp", "pending.tmp"} or (
                SLOT.fullmatch(child.name) and child != keep
            ):
                try:
                    remove(child)
                except OSError:
                    blocked.append(child.name)
        if blocked:
            return (f"Beta cleanup is pending for {', '.join(blocked)}. "
                    "Close apps using those files and reopen nanobot (beta) to retry.")

    def start_selected(self, host, sha):
        host("start")  # Native host checks ownership, gateway health AND the WebUI.
        if self.selection("active") != (self.factory, sha):
            raise ValueError("Beta runtime selection changed during startup.")
        (self.root / "pending").unlink()

    def restore(self, host):
        _, previous = self.selection("pending")
        if previous is None:
            base, current = self.selection("active")
            if base == self.factory:
                return current
            if base is None and not any(SLOT.fullmatch(p.name) for p in self.root.iterdir()):
                return self.factory
            # A new installer or a lost selection: confirm the factory before removing any slots.
            previous = self.factory
            save(self.root / "pending", self.factory + "\n" + previous)
        self.select(previous)
        host("stop")  # Use the last working CLI even if the candidate itself cannot launch.
        self.start_selected(host, previous)
        return previous

    def recover(self, host):
        if present(self.root, stat.S_ISDIR):
            with self.locked():
                active = self.restore(host)
                self.clean(active)

    def update(self, resolve, build, host):
        with self.locked():
            previous = self.restore(host)
            if warning := self.clean(previous):
                raise OSError(warning)
            sha = commit(resolve())
            if sha == previous:
                return "Already at main " + sha[:7] + "."
            if previous == self.factory:
                self.select(previous)  # An interrupted first build must not look like a lost selection.
            work = self.root / "work"
            try:
                work.mkdir()
                if sha != self.factory:
                    slot = self.slot(sha)
                    slot.mkdir()
                    build(sha, slot, work)
                    self.check_runtime(sha)
                # No running files or profiles were touched during the build.
                # Persist the previous selection before the first lifecycle action.
                save(self.root / "pending", self.factory + "\n" + previous)
                host("stop")
                self.select(sha)
                self.start_selected(host, sha)
            except Exception:
                self.restore(host)
                raise
            finally:
                if not present(self.root / "pending"):
                    warning = self.clean(self.current())
            return f"Updated to main {sha[:7]}." + (f" {warning}" if warning else "")


def fetch(url, timeout=60):
    request = urllib.request.Request(url, headers={"User-Agent": "nanobot-desktop-beta"})
    return urllib.request.urlopen(request, timeout=timeout)


def developer_path():
    return os.pathsep.join([os.environ.get("PATH", ""), str(Path.home() / ".bun/bin"),
                            "/opt/homebrew/bin", "/usr/local/bin"])


def github_json(route):
    try:
        with fetch("https://api.github.com" + route, timeout=10) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        if error.code not in (403, 429):
            raise
        # Anonymous quota is shared per network. Reuse an existing gh login if
        # present, never request credentials or pass them to a source build.
        gh = shutil.which("gh", path=developer_path())
        if gh and (reply := subprocess.run([gh, "api", route], capture_output=True, timeout=10)).returncode == 0:
            return json.loads(reply.stdout)
        raise ValueError("GitHub's request limit was reached. Retry later; nothing was installed.") from error


API = "/repos/HKUDS/nanobot"


def main_head():
    return commit(github_json(API + "/commits/main")["sha"])


def ci_result(sha):
    route = "/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=" + sha
    runs = github_json(API + route)["workflow_runs"]
    if runs and runs[0]["head_sha"] == sha:
        return runs[0]["conclusion"]


def main_status(releases):
    current = releases.current()
    result = dict(current=current[:7], latest="—", status="Check failed · try again shortly", target=None)
    try:
        sha = main_head()
        result["latest"] = sha[:7]
        ci = ci_result(sha)
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        return result
    if ci == "success" and sha != current:
        result.update(status="Update available · CI passed", target=sha)
    else:
        label = {None: "CI pending", "success": "CI passed"}.get(ci, "CI failed")
        result["status"] = ("Up to date · " if sha == current else "") + label
    return result


def green_main(expected=None):
    sha = main_head()
    if expected and sha != expected:
        raise ValueError("main changed. Reopen the menu to check the new commit.")
    if ci_result(sha) != "success":
        raise ValueError("CI has not passed for main " + sha[:7] + ". Your current build was kept.")
    return sha


def download(url, target):
    with fetch(url) as source, target.open("wb") as out:
        shutil.copyfileobj(source, out)


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def run(argv, *, env=None, cwd=None):
    result = subprocess.run(argv, env=env, cwd=cwd, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, errors="replace")
    if result.returncode:
        raise RuntimeError(f"{Path(argv[0]).name} failed ({result.returncode}): {result.stdout[-2400:].strip()}")


def build_core(sha, slot, work, manifest, constraints, bundled_uv):
    path = developer_path()
    if not shutil.which("bun", path=path):
        raise ValueError("Install Bun on this computer and retry Update to main.")
    # Build tools need the OS environment and network settings, not the user's
    # agent credentials, GitHub tokens, global pip settings, or workspace.
    allowed = {"HOME", "USER", "USERPROFILE", "USERNAME", "SYSTEMROOT", "WINDIR", "COMSPEC",
               "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
               "PROCESSOR_ARCHITECTURE", "PATHEXT", "LANG", "LC_ALL", "HTTP_PROXY", "HTTPS_PROXY",
               "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"}
    env = {key: value for key, value in os.environ.items() if key.upper() in allowed}
    temp = work / "tmp"
    temp.mkdir()
    env.update(PATH=path, TMP=str(temp), TEMP=str(temp), TMPDIR=str(temp), UV_NO_CONFIG="1",
               UV_PYTHON_INSTALL_DIR=str(slot / "python"), UV_PYTHON_BIN_DIR=str(work / "bin"),
               UV_PYTHON_INSTALL_REGISTRY="0", UV_CACHE_DIR=str(work / "uv-cache"),
               UV_LINK_MODE="copy", BUN_INSTALL_CACHE_DIR=str(work / "bun-cache"),
               npm_config_cache=str(work / "npm-cache"), NANOBOT_FORCE_WEBUI_BUILD="1",
               NANOBOT_SKIP_WEBUI_BUILD="0")
    if digest(constraints) != manifest["nanobot"]["constraintsSha256"]:
        raise ValueError("Bundled dependency constraints failed verification.")
    uv = bundled_uv or Path(shutil.which("uv", path=path) or work / "uv")
    spec = manifest["uv"]
    if not uv.is_file() or digest(uv) != spec["executableSha256"]:
        if bundled_uv or sys.platform != "darwin":
            raise ValueError("Bundled uv failed verification.")
        name = "uv-" + manifest["pythonPlatform"]
        archive = work / "uv.tar.gz"
        download(f"https://github.com/astral-sh/uv/releases/download/{spec['version']}/{name}.tar.gz", archive)
        if digest(archive) != spec["sha256"]:
            raise ValueError("Downloaded uv failed verification.")
        uv = work / "uv"
        with tarfile.open(archive) as tar, tar.extractfile(name + "/uv") as src, uv.open("wb") as out:
            shutil.copyfileobj(src, out)
        if digest(uv) != spec["executableSha256"]:
            raise ValueError("Extracted uv failed verification.")
        uv.chmod(0o700)
    archive = work / "main.tar.gz"
    download("https://codeload.github.com/HKUDS/nanobot/tar.gz/" + sha, archive)
    shutil.copyfile(constraints, work / "constraints.txt")
    version = manifest["pythonVersion"]
    venv = slot / "venv"
    python, nb = commands(venv)
    def execute(*args):
        run(args, env=env, cwd=work)
    execute(uv, "python", "install", version, "--no-registry")
    execute(uv, "venv", "--managed-python", "--no-python-downloads", "--python", version, venv)
    # Use the pinned interpreter: the GTK host's system Python may predate extraction filters.
    execute(python, "-I", "-m", "tarfile", "--filter", "data", "-e", archive, work)
    src = work / ("nanobot-" + sha)
    (src / "nanobot/_build_commit.txt").write_text(sha + "\n", encoding="ascii")
    execute(uv, "build", "--wheel", "--python", python, "--out-dir", work, src)
    wheel, = work.glob("nanobot_ai-*.whl")
    execute(uv, "pip", "install", "--python", python, "--constraint", "constraints.txt", wheel.name + "[api]")
    execute(uv, "pip", "check", "--python", python)
    execute(python, "-I", "-c",
            "from importlib.resources import files; from nanobot.build_info import COMMIT; "
            "import sys; assert COMMIT == sys.argv[1]; dist=files('nanobot').joinpath('web/dist'); "
            "assert dist.joinpath('index.html').is_file() and any(p.name.endswith('.js') "
            "for p in dist.joinpath('assets').iterdir())", sha)
    (venv / "nanobot-application").touch()
    execute(nb, "gateway", "--help")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["update", "recover", "status"])
    parser.add_argument("--expected", type=commit)
    for name in ["root", "manifest", "constraints", "host", "uv"]:
        parser.add_argument("--" + name, type=Path, required=name != "uv")
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding="utf-8-sig"))
    releases = Releases(args.root, manifest["nanobot"]["commit"])
    def host(action):
        run([args.host, "--" + action + "-gateway"])
    if args.action == "status":
        print(json.dumps(main_status(releases)))
    elif args.action == "recover":
        releases.recover(host)
    else:
        print(releases.update(lambda: green_main(args.expected), lambda sha, slot, work: build_core(
            sha, slot, work, manifest, args.constraints, args.uv), host))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(str(exc))
