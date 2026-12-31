#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TARGET="${1:-macos-arm64}"
. "$ROOT/scripts/macos/package-paths.sh"
APP="${NANOBOT_TEST_APP:-$APP}"
EXECUTABLE="$APP/Contents/MacOS/NanobotDesktop"
TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/nanobot-desktop-smoke.XXXXXX")"
ORIGINAL_HOME_MARKER="${HOME}/.nanobot"
HAD_GLOBAL_DATA=0
[[ -e "$ORIGINAL_HOME_MARKER" ]] && HAD_GLOBAL_DATA=1
cleanup() {
  if [[ -n "${FOREIGN_GATEWAY_PID:-}" ]]; then
    kill "$FOREIGN_GATEWAY_PID" >/dev/null 2>&1 || true
  fi
  NANOBOT_DESKTOP_ROOT="$TEST_ROOT" "$EXECUTABLE" --stop-gateway >/dev/null 2>&1 || true
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

export NANOBOT_DESKTOP_ROOT="$TEST_ROOT"
export NANOBOT_DESKTOP_WEBUI_PORT="$((20000 + RANDOM % 10000))"
export NANOBOT_DESKTOP_GATEWAY_PORT="$((30000 + RANDOM % 10000))"

"$EXECUTABLE" --bootstrap
"$APP/Contents/Resources/runtime/venv/bin/python" -IB -c 'from nanobot.update_plan import inspect_installation; assert inspect_installation().owner == "application"'
CONFIG="$TEST_ROOT/data/config.json"
[[ -f "$CONFIG" ]] || { echo "Bootstrap did not create config" >&2; exit 1; }
[[ ! -e "$TEST_ROOT/runtime" ]] || {
  echo "Bootstrap unexpectedly installed a runtime into Application Support" >&2; exit 1;
}
python3 - "$CONFIG" <<'PY'
import json, sys
config = json.load(open(sys.argv[1]))
ws = config["channels"]["websocket"]
gateway = config["gateway"]
defaults = config["agents"]["defaults"]
assert ws["enabled"] is True
assert ws["websocketRequiresToken"] is True
assert len(ws["tokenIssueSecret"]) >= 32
assert ws["host"] in {"127.0.0.1", "localhost", "::1"}
assert gateway["host"] in {"127.0.0.1", "localhost", "::1"}
assert defaults["provider"] == "auto"
assert not config["providers"]["ollama"]["apiBase"]
PY

python3 - "$CONFIG" <<'PY'
import json, sys
path = sys.argv[1]
config = json.load(open(path))
config["agents"]["defaults"]["provider"] = "ollama"
config["agents"]["defaults"]["model"] = "llama3.2"
config["providers"]["ollama"]["apiBase"] = "http://localhost:11434/v1"
with open(path, "w") as stream:
    json.dump(config, stream, indent=2)
    stream.write("\n")
PY
"$EXECUTABLE" --bootstrap
python3 - "$CONFIG" <<'PY'
import json, sys
config = json.load(open(sys.argv[1]))
assert config["agents"]["defaults"]["provider"] == "ollama"
assert config["agents"]["defaults"]["model"] == "llama3.2"
assert config["providers"]["ollama"].get("apiBase") == "http://localhost:11434/v1"
PY

python3 - "$CONFIG" "$TEST_ROOT/custom-workspace" <<'PY'
import json, sys
path, workspace = sys.argv[1:]
config = json.load(open(path))
config["agents"]["defaults"]["workspace"] = workspace
config["agents"]["defaults"]["provider"] = "openai"
config.setdefault("providers", {}).setdefault("openai", {})["apiKey"] = "desktop-smoke-placeholder"
with open(path, "w") as stream:
    json.dump(config, stream, indent=2)
    stream.write("\n")
PY
"$EXECUTABLE" --bootstrap
python3 - "$CONFIG" "$TEST_ROOT/custom-workspace" \
  "$NANOBOT_DESKTOP_WEBUI_PORT" "$NANOBOT_DESKTOP_GATEWAY_PORT" <<'PY'
import json, sys
config = json.load(open(sys.argv[1]))
assert config["agents"]["defaults"]["workspace"] == sys.argv[2]
assert config["agents"]["defaults"]["provider"] == "openai"
assert config["channels"]["websocket"]["port"] == int(sys.argv[3])
assert config["gateway"]["port"] == int(sys.argv[4])
assert config["channels"]["websocket"]["websocketRequiresToken"] is True
PY

python3 - "$NANOBOT_DESKTOP_GATEWAY_PORT" <<'PY' &
from http.server import BaseHTTPRequestHandler, HTTPServer
import sys

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"status":"ok"}')

    def log_message(self, format, *args):
        pass

HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
PY
FOREIGN_GATEWAY_PID=$!
curl --fail --retry 10 --retry-delay 1 --retry-connrefused \
  "http://127.0.0.1:${NANOBOT_DESKTOP_GATEWAY_PORT}/health" >/dev/null
if "$EXECUTABLE" --start-gateway; then
  echo "Desktop unexpectedly adopted a foreign gateway" >&2
  exit 1
fi
kill "$FOREIGN_GATEWAY_PID"
wait "$FOREIGN_GATEWAY_PID" 2>/dev/null || true
unset FOREIGN_GATEWAY_PID

"$EXECUTABLE" --start-gateway
curl --fail --retry 20 --retry-delay 1 "http://127.0.0.1:${NANOBOT_DESKTOP_GATEWAY_PORT}/health" >/dev/null
"$EXECUTABLE" --status
"$EXECUTABLE" --stop-gateway

"$EXECUTABLE" --verify-installation
BEFORE="$(shasum -a 256 "$CONFIG" | awk '{print $1}')"
CORRUPT_RESOURCES="$TEST_ROOT/corrupt-resources"
mkdir -p "$CORRUPT_RESOURCES"
cp "$APP/Contents/Resources/runtime/release-manifest.json" "$CORRUPT_RESOURCES/"
if NANOBOT_DESKTOP_RESOURCES_DIR="$CORRUPT_RESOURCES" \
  "$EXECUTABLE" --verify-installation; then
  echo "Verification unexpectedly accepted an incomplete bundled runtime" >&2
  exit 1
fi
AFTER="$(shasum -a 256 "$CONFIG" | awk '{print $1}')"
[[ "$BEFORE" == "$AFTER" ]] || { echo "Failed verification changed config" >&2; exit 1; }

if [[ "$HAD_GLOBAL_DATA" == 0 && -e "$ORIGINAL_HOME_MARKER" ]]; then
  echo "Smoke test leaked data into ~/.nanobot" >&2
  exit 1
fi
echo "macOS bundled-runtime bootstrap, gateway, isolation, and verification tests passed"
