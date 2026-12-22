#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
: "${NANOBOT_SOURCE:?Set NANOBOT_SOURCE to the matching upstream checkout}"
: "${NANOBOT_TEST_PYTHON:?Set NANOBOT_TEST_PYTHON to a Python with nanobot test dependencies}"
TEST_BUILD_DIR="$(mktemp -d /tmp/nb-tui-build.XXXXXX)"
trap 'rm -f "$TEST_BUILD_DIR/terminal-host"; rmdir "$TEST_BUILD_DIR"' EXIT
SOURCES=(AppPaths AtomicFile Models NativeBridge AppLog ConfigManager
         ProcessRunner RuntimeEnvironment FileLock TerminalAccess TerminalTUIConnection)
INPUTS=()
for source in "${SOURCES[@]}"; do INPUTS+=("$PROJECT_ROOT/macos/$source.swift"); done
swiftc -parse-as-library "${INPUTS[@]}" "$PROJECT_ROOT/tests/NanobotTerminalInterop/main.swift" -o "$TEST_BUILD_DIR/terminal-host"
"$NANOBOT_TEST_PYTHON" "$PROJECT_ROOT/tests/NanobotTerminalInterop/interop.py" "$NANOBOT_SOURCE" "$TEST_BUILD_DIR/terminal-host"
