"""Exercise two real main revisions using the packaged host and a disposable profile."""

import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
from pathlib import Path


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return str(sock.getsockname()[1])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("revisions", nargs="+", help="verified historical SHAs, or 'main' for the real menu action")
    args = parser.parse_args()
    bundle = args.app.resolve() / "Contents"
    factory = bundle / "Resources/runtime"
    sys.dont_write_bytecode = True  # The packaged worker lives inside the signed app.
    sys.path.insert(0, str(factory / "main-update"))
    import beta_update as updater
    host = bundle / "MacOS/NanobotDesktop"
    manifest = json.loads((factory / "release-manifest.json").read_bytes())
    with tempfile.TemporaryDirectory(prefix="nanobot beta smoke ") as tmp:
        profile = Path(tmp)
        env = {**os.environ, "NANOBOT_DESKTOP_ROOT": tmp, "NANOBOT_DESKTOP_WEBUI_PORT": port(),
               "NANOBOT_DESKTOP_GATEWAY_PORT": port()}
        def gateway(action):
            updater.run([host, "--" + action + "-gateway"], env=env)
        def build(sha, slot, work):
            updater.build_core(sha, slot, work, manifest, factory / "main-update/constraints.txt", None)
        state = updater.Releases(profile / "main", manifest["nanobot"]["commit"])
        def conversation(write=False):
            runtime = factory if state.current() == state.factory else state.slot(state.current())
            updater.run([runtime / "venv/bin/python", "-I", "-c",
                         "import sys; from pathlib import Path; from nanobot.session.manager import Session, SessionManager; "
                         "d=Path(sys.argv[1])/'data'; m=SessionManager(d/'workspace', sessions_root=d/'sessions'); "
                         "s=Session(key='cli:beta-smoke', messages=[{'role':'user','content':'keep my chat'}]); "
                         "m.save(s) if sys.argv[2]=='save' else None; "
                         "assert m.read_session_snapshot(s.key).messages == s.messages", tmp, "save" if write else "read"], env=env)
        try:
            gateway("start")
            cfg = profile / "data/config.json"
            original = json.loads(cfg.read_bytes())
            conversation(write=True)
            chat = profile / "data/workspace/keep-me"
            chat.write_bytes(b"original workspace file")
            for revision in args.revisions:
                print("Updating to", revision, flush=True)
                if revision == "main":
                    # Exercise the exact same packaged action as the Dock menu.
                    previous = state.current()
                    for attempt in range(2):
                        reply = subprocess.run([host, "--update-to-main"], env=env, capture_output=True, text=True)
                        if not reply.returncode:
                            print(reply.stdout.strip(), flush=True)
                            revision = state.current()
                            break
                        # A failed network check must preserve the live build.
                        assert state.current() == previous and not (state.root / "work").exists()
                        subprocess.run([host, "--status"], env=env, check=True)
                        conversation()
                        if "CI has not passed for main" in reply.stderr:
                            print(reply.stderr.strip(), "Verified live pending-CI refusal.", flush=True)
                            revision = previous
                            break
                        if attempt or not any(s in reply.stderr for s in ("urlopen error", "request limit")):
                            raise RuntimeError(reply.stderr)
                        print("Network check failed before activation; previous core verified; retrying.", flush=True)
                else:
                    state.update(lambda: revision, build, gateway)
                subprocess.run([host, "--status"], env=env, check=True)
                assert state.current() == revision
                expected = set() if revision == state.factory else {state.slot(revision)}
                assert set(state.root.glob("r-*")) == expected
                assert not (state.root / "work").exists() and chat.read_bytes() == b"original workspace file"
                assert json.loads(cfg.read_bytes()) == original
                conversation()
                print("Healthy; chat/config preserved; retained update slots:", len(expected), flush=True)
        finally:
            gateway("stop")


if __name__ == "__main__":
    main()
