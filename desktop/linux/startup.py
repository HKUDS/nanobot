"""Select and start the local runtime before GTK navigates to the WebUI."""

import json
import subprocess
import sys
from pathlib import Path

APP = Path(sys.argv[0]).resolve().parent


def beta_runtime(profile):
    from beta_update import Releases
    manifest = json.loads((APP / "manifest.json").read_bytes())
    return Releases(profile / "updates", manifest["nanobot"]["commit"]), manifest


def check_webkit_sandbox():
    # WebKit aborts the host if bubblewrap cannot start its D-Bus proxy.
    try:
        subprocess.run(["/usr/bin/bwrap", "--ro-bind", "/", "/", "--", "/usr/bin/true"],
                       check=True, timeout=5)
    except FileNotFoundError as exc:
        raise RuntimeError("Install bubblewrap to run the WebKit sandbox.") from exc
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError("WebKit could not start its sandbox. Ask your administrator to check "
                           "whether bubblewrap can create user namespaces for nanobot.") from exc


def launch(gateway, update, *, beta):
    if gateway.runtime is None:
        check_webkit_sandbox()
    if not beta:
        return gateway.start(APP)

    from beta_update import build_core, green_main
    releases, manifest = beta_runtime(gateway.profile)

    def switch(action):
        sha = releases.current()
        runtime = APP if sha == releases.factory else releases.slot(sha)
        if action == "stop":
            gateway.stop(recovery=runtime)
        else:
            gateway.start(runtime)

    def build(sha, slot, work):
        build_core(sha, slot, work, manifest, APP / "constraints.txt", APP / "uv")

    if update:
        return releases.update(lambda: green_main(update), build, switch)
    gateway.session = None  # A reload must revalidate the listener before reusing a session.
    releases.recover(switch)
    if not gateway.session:
        switch("start")
