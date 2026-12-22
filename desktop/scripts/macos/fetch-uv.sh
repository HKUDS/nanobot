#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TARGET="${1:-macos-arm64}"
eval "$(python3 "$ROOT/scripts/release_manifest.py" shell --target "$TARGET" --tools-only)"

DESTINATION="$ROOT/artifacts/macos/$TARGET/input/uv"
if [[ -x "$DESTINATION/uv" ]]; then
  EXISTING="$(shasum -a 256 "$DESTINATION/uv" | awk '{print $1}')"
  if [[ "$EXISTING" == "$UV_EXECUTABLE_SHA256" ]]; then
    "$DESTINATION/uv" --version
    exit 0
  fi
fi
TEMP="$(mktemp -d "${TMPDIR:-/tmp}/nanobot-uv.XXXXXX")"
trap 'rm -rf "$TEMP"' EXIT

curl --fail --location --retry 3 "$UV_URL" --output "$TEMP/$UV_ASSET"
ACTUAL="$(shasum -a 256 "$TEMP/$UV_ASSET" | awk '{print $1}')"
[[ "$ACTUAL" == "$UV_SHA256" ]] || { echo "uv archive SHA256 mismatch" >&2; exit 1; }
tar -xzf "$TEMP/$UV_ASSET" -C "$TEMP"
UV_BINARY="$(find "$TEMP" -type f -name uv | head -n 1)"
[[ -n "$UV_BINARY" ]] || { echo "uv executable was not found in $UV_ASSET" >&2; exit 1; }
ACTUAL_EXEC="$(shasum -a 256 "$UV_BINARY" | awk '{print $1}')"
[[ "$ACTUAL_EXEC" == "$UV_EXECUTABLE_SHA256" ]] || { echo "uv executable SHA256 mismatch" >&2; exit 1; }

rm -rf "$DESTINATION"
mkdir -p "$DESTINATION"
cp "$UV_BINARY" "$DESTINATION/uv"
chmod 755 "$DESTINATION/uv"
"$DESTINATION/uv" --version
