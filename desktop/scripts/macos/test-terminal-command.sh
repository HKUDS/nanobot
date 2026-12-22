#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TEST_PARENT="$(mktemp -d -t nanobot-terminal-command)"
trap 'rmdir "$TEST_PARENT"' EXIT
TEST_ROOT="$TEST_PARENT/must-not-be-created"
case "$(uname -m)" in
  arm64) TARGET=macos-arm64 ;;
  x86_64) TARGET=macos-x64 ;;
esac
. "$ROOT/scripts/macos/package-paths.sh"
APP="${NANOBOT_TEST_APP:-$APP}"
BINARY="$APP/Contents/MacOS/NanobotDesktop"
[[ -x "$BINARY" ]] || { echo 'Build the macOS app or set NANOBOT_TEST_APP first.' >&2; exit 1; }

check() {
  local expected="$1"
  shift
  local result=0 output
  output="$(NANOBOT_DESKTOP_ROOT="$TEST_ROOT" "$BINARY" "$@" 2>&1)" || result=$?
  if [[ "$result" != "$expected" ]]; then
    echo "Unexpected exit $result (expected $expected): $output" >&2
    exit 1
  fi
  [[ ! -e "$TEST_ROOT" ]] || { echo 'Read-only command created runtime/data.' >&2; exit 1; }
}

check 0 --terminal --help
check 0 --terminal --version
check 2 --terminal --stop
check 2 --terminal gateway --restart-gateway
check 2 --terminal --config /nonexistent/python/config.json
check 2 --install-terminal-command --stop
check 2 --remove-terminal-command --start-gateway
check 0 --remove-terminal-command # No receipt: no write or runtime setup.
check 2 --terminal webui # Captured stdout: no browser in scripts.
_NANOBOT_COMPLETE=complete check 2 --terminal
echo 'Native terminal command smoke passed: help/version, lifecycle flag isolation, explicit options, completion and no runtime writes.'
