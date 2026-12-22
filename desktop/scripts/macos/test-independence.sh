#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TEST_BUILD_DIR="$(mktemp -d -t nanobot-independence-build)"
trap 'rm -f "$TEST_BUILD_DIR/independence-smoke"; rmdir "$TEST_BUILD_DIR"' EXIT
SOURCES=(AppPaths AtomicFile Models LocalPorts NativeBridge AppLog ConfigManager
         ProcessRunner RuntimeEnvironment RuntimeManager FileLock GatewayManager TerminalAccess TerminalRegistration TerminalTUIConnection)
INPUTS=()
for source in "${SOURCES[@]}"; do
  INPUTS+=("$PROJECT_ROOT/macos/$source.swift")
done
swiftc -parse-as-library "${INPUTS[@]}" \
  "$PROJECT_ROOT/tests/NanobotGatewaySmoke/main.swift" \
  "$PROJECT_ROOT/tests/NanobotGatewaySmoke/TerminalSmoke.swift" \
  -o "$TEST_BUILD_DIR/independence-smoke"
"$TEST_BUILD_DIR/independence-smoke"
