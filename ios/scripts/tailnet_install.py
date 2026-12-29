#!/usr/bin/env python3
"""Build the app and offer it to your iPhone over your tailnet.

Xcode installs only on a phone that shares this Mac's network or cable. This
script works wherever the phone reaches the Mac over Tailscale: it builds a
development-signed app named "nanobot debug", serves an install page at
https://<this-mac>.<tailnet>.ts.net:8443/ (or --port) for as long as it runs,
and stops once the phone has downloaded the app. It refuses a port that
`tailscale serve` already uses. Open the printed link in Safari
on the phone and tap Install.

The phone must be in your team's development profile, as for any Xcode
install, and have Developer Mode on. Needs Xcode, XcodeGen and the Tailscale CLI.

    python3 ios/scripts/tailnet_install.py            # build, then serve
    python3 ios/scripts/tailnet_install.py --no-build # serve the last build
"""

from __future__ import annotations

import argparse
import html
import json
import plistlib
import shutil
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote

IOS = Path(__file__).resolve().parent.parent
BUILD = IOS / "build"
ARCHIVE = BUILD / "Nanobot.xcarchive"
SERVED = BUILD / "tailnet-install"
DEFAULT_PORT = 8443  # 443 stays with the gateway
GRACE = 120  # seconds to keep serving after the last download
IPA = "Nanobot.ipa"
TYPES = {"index.html": "text/html; charset=utf-8", "manifest.plist": "text/xml", IPA: "application/octet-stream"}


def run(*cmd: str) -> None:
    print("$", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=IOS, check=True)


def tailnet_host() -> str:
    status = subprocess.run(["tailscale", "status", "--json"], capture_output=True, check=True, text=True)
    return json.loads(status.stdout)["Self"]["DNSName"].rstrip(".")


def port_in_use(port: int) -> bool:
    status = subprocess.run(["tailscale", "serve", "status", "--json"], capture_output=True, check=True, text=True)
    config = json.loads(status.stdout or "{}")
    configs = [config, *config.get("Foreground", {}).values()]
    return any(str(port) in (each.get("TCP") or {}) for each in configs)


def debug_copy() -> tuple[str, str]:
    """A name and identifier of its own, so that the app from TestFlight can stay next to it."""
    shown = subprocess.run(["xcodebuild", "-project", "Nanobot.xcodeproj", "-target", "Nanobot", "-showBuildSettings", "-json"],
                           cwd=IOS, capture_output=True, check=True, text=True).stdout
    identifier = json.loads(shown)[0]["buildSettings"]["NANOBOT_BUNDLE_ID"]
    return "NANOBOT_DISPLAY_NAME=nanobot debug", f"NANOBOT_BUNDLE_ID={identifier}.debug"


def build() -> None:
    if not shutil.which("xcodegen"):
        sys.exit("XcodeGen generates the Xcode project: brew install xcodegen")
    shutil.rmtree(SERVED, ignore_errors=True)
    run("xcodegen", "generate", "--quiet")
    # Never -allowProvisioningUpdates: when xcodebuild can't read the token of the account signed in to
    # Xcode, as from a background session or a locked Mac, Xcode 27 forgets the account.
    # A fresh build number lets the phone replace the app it already has.
    number = datetime.now().strftime("%Y%m%d%H%M")
    run("xcodebuild", "archive", "-project", "Nanobot.xcodeproj", "-scheme", "Nanobot",
        "-configuration", "Release", "-destination", "generic/platform=iOS",
        "-archivePath", str(ARCHIVE), "-quiet",
        f"CURRENT_PROJECT_VERSION={number}", *debug_copy())
    SERVED.mkdir(parents=True)
    options = BUILD / "ExportOptions.plist"
    options.write_bytes(plistlib.dumps({"method": "debugging", "signingStyle": "automatic"}))
    run("xcodebuild", "-exportArchive", "-archivePath", str(ARCHIVE), "-exportPath", str(SERVED),
        "-exportOptionsPlist", str(options), "-quiet")


def write_pages(base: str) -> str:
    app = plistlib.loads((ARCHIVE / "Info.plist").read_bytes())["ApplicationProperties"]
    version, number = app["CFBundleShortVersionString"], app["CFBundleVersion"]
    commit = subprocess.run(["git", "log", "-1", "--format=%h %s"], cwd=IOS, capture_output=True, text=True).stdout.strip()
    manifest = {"items": [{
        "assets": [{"kind": "software-package", "url": f"{base}/{IPA}?build={number}"}],
        "metadata": {"bundle-identifier": app["CFBundleIdentifier"], "bundle-version": version,
                     "kind": "software", "title": "nanobot debug"},
    }]}
    (SERVED / "manifest.plist").write_bytes(plistlib.dumps(manifest))
    install = "itms-services://?action=download-manifest&url=" + quote(f"{base}/manifest.plist?build={number}", safe="")
    (SERVED / "index.html").write_text(f"""<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Install nanobot</title>
<style>
  body {{ font: 17px -apple-system, system-ui, sans-serif; margin: 0; padding: 48px 24px; text-align: center;
         color: #1e1e20; background: #fff; }}
  @media (prefers-color-scheme: dark) {{ body {{ color: #f4f4f5; background: #303030; }} p {{ color: #b8b8b8; }} }}
  h1 {{ font-size: 22px; margin: 0 0 6px; }}
  p {{ color: #62626a; margin: 0 0 4px; }}
  a.install {{ display: inline-block; margin-top: 28px; padding: 12px 28px; border-radius: 999px;
              background: #1e1e20; color: #fff; text-decoration: none; font-weight: 600; }}
  @media (prefers-color-scheme: dark) {{ a.install {{ background: #f4f4f5; color: #1e1e20; }} }}
</style>
<h1>nanobot debug {html.escape(version)}</h1>
<p>Build {html.escape(number)}</p>
<p>{html.escape(commit)}</p>
<a class="install" href="{html.escape(install)}">Install</a>
""")
    return number


def wait_until_reachable(url: str) -> None:
    # curl, unlike Python's TLS, trusts the system's certificate store.
    for _ in range(30):
        if subprocess.run(["curl", "-sf", "-m", "5", "-o", "/dev/null", url]).returncode == 0:
            return
        time.sleep(1)
    sys.exit(f"{url} did not answer; see `tailscale serve status --json`.")


class Handler(SimpleHTTPRequestHandler):
    downloaded = threading.Event()
    last_download = 0.0  # monotonic time the app was last requested or sent

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(SERVED), **kwargs)

    def send_head(self):
        name = self.path.split("?", 1)[0].strip("/") or "index.html"
        if name not in TYPES:
            self.send_error(404)
            return None
        self.path = "/" + name
        return super().send_head()

    def guess_type(self, path):
        return TYPES.get(Path(path).name, "application/octet-stream")

    def copyfile(self, source, outputfile):
        if self.path != "/" + IPA:
            return super().copyfile(source, outputfile)
        Handler.last_download = time.monotonic()
        super().copyfile(source, outputfile)
        Handler.last_download = time.monotonic()
        Handler.downloaded.set()

    def log_message(self, format, *args):
        print(f"[{self.log_date_time_string()}] {format % args}", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--no-build", action="store_true", help="serve the last build again")
    parser.add_argument("--minutes", type=float, default=30, help="stop serving after this long (default 30)")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"tailnet HTTPS port (default {DEFAULT_PORT})")
    args = parser.parse_args()

    if port_in_use(args.port):
        sys.exit(f"`tailscale serve` already uses port {args.port}; pick another with --port.")
    base = f"https://{tailnet_host()}:{args.port}"
    if not args.no_build:
        build()
    if not (SERVED / IPA).exists():
        sys.exit(f"No build in {SERVED}; run without --no-build first.")
    number = write_pages(base)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    # A background listener, removed below: a stopped foreground `tailscale serve`
    # can leave its listener behind in tailscaled, where nothing removes it.
    run("tailscale", "serve", "--bg", "--yes", f"--https={args.port}", f"http://127.0.0.1:{server.server_address[1]}")
    try:
        wait_until_reachable(f"{base}/")
        print(f"\nBuild {number}: open {base}/ in Safari on the phone and tap Install.\n", flush=True)
        if Handler.downloaded.wait(args.minutes * 60):
            # The last byte leaving here is not the phone having it: Tailscale may
            # still be relaying it, and the phone may retry, so stay up a while.
            while time.monotonic() - Handler.last_download < GRACE:
                time.sleep(1)
            print("The phone downloaded the app; it installs from the home screen.", flush=True)
        else:
            print(f"No download in {args.minutes:g} minutes; stopping.", flush=True)
    except KeyboardInterrupt:
        pass
    finally:
        subprocess.run(["tailscale", "serve", f"--https={args.port}", "off"], check=False)
        server.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
