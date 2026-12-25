#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TARGET="${1:-macos-arm64}"
eval "$(python3 "$ROOT/scripts/release_manifest.py" shell --target "$TARGET")"
. "$ROOT/scripts/macos/package-paths.sh"
DIST_MANIFEST="$ROOT/dist/$PACKAGE.manifest.json"
DIST_SUMMARY="$ROOT/dist/$PACKAGE.build-summary.txt"
RUNTIME="$APP/Contents/Resources/runtime"

for artifact_candidate in "$APP" "$DMG" "$DMG.sha256" "$SUMMARY" "$RUNTIME_MANIFEST" \
                          "$DIST_MANIFEST" "$DIST_SUMMARY" \
                          "$RUNTIME/venv/bin/python" "$RUNTIME/venv/bin/nanobot"; do
  [[ -e "$artifact_candidate" ]] || {
    echo "Missing release artifact: $artifact_candidate" >&2; exit 1;
  }
done
cmp "$RUNTIME/release-manifest.json" "$DIST_MANIFEST"
cmp "$ROOT/LICENSE" "$APP/Contents/Resources/nanobot-desktop-LICENSE.txt"
cmp "$ROOT/resources/notices/primp-MIT.txt" "$APP/Contents/Resources/primp-MIT.txt"
cmp "$SUMMARY" "$DIST_SUMMARY"
[[ ! -e "$RUNTIME/uv" && ! -e "$RUNTIME/nanobot" ]] || {
  echo "macOS app still contains first-launch installer inputs" >&2; exit 1;
}
while IFS= read -r -d '' symlink_candidate; do
  case "$(readlink "$symlink_candidate")" in
    /*) echo "Bundled runtime contains an absolute symlink: $symlink_candidate" >&2; exit 1 ;;
  esac
done < <(find "$RUNTIME" -type l -print0)
codesign --verify --deep --strict --verbose=2 "$APP"
HOST_ARCH="$(lipo -archs "$APP/Contents/MacOS/NanobotDesktop")"
while IFS= read -r -d '' native_candidate; do
  case "$(file -b "$native_candidate")" in
    *Mach-O*)
      [[ "$(lipo -archs "$native_candidate")" == "$HOST_ARCH" ]] || {
        echo "Runtime architecture does not match $HOST_ARCH: $native_candidate" >&2; exit 1;
      }
      codesign --verify --strict "$native_candidate"
      ;;
  esac
done < <(find "$RUNTIME" -type f -print0)
PYTHONDONTWRITEBYTECODE=1 "$RUNTIME/venv/bin/nanobot" --version
PYTHONDONTWRITEBYTECODE=1 "$RUNTIME/venv/bin/nanobot" gateway --help >/dev/null
PYTHONDONTWRITEBYTECODE=1 "$RUNTIME/venv/bin/nanobot" webui --help >/dev/null
"$RUNTIME/venv/bin/python" -I -c '
import sqlite3, ssl, sys
assert sys.dont_write_bytecode and sys.flags.isolated
'
codesign --verify --deep --strict "$APP"
MICROPHONE_USAGE="$(/usr/libexec/PlistBuddy -c 'Print :NSMicrophoneUsageDescription' \
  "$APP/Contents/Info.plist")"
[[ -n "$MICROPHONE_USAGE" ]] || {
  echo "Nanobot.app is missing its microphone usage description" >&2; exit 1;
}
codesign --display --entitlements :- "$APP" 2>/dev/null | python3 -c '
import plistlib, sys
entitlements = plistlib.loads(sys.stdin.buffer.read())
if entitlements.get("com.apple.security.device.audio-input") is not True:
    raise SystemExit("Nanobot.app is missing the audio-input entitlement")
'
EXPECTED="$(shasum -a 256 "$DMG" | awk '{print $1}')"
printf '%s  %s\n' "$EXPECTED" "$(basename "$DMG")" | cmp -s - "$DMG.sha256" || { echo "DMG SHA256 sidecar mismatch" >&2; exit 1; }

DMG_MOUNT="$(mktemp -d "${TMPDIR:-/tmp}/nanobot-dmg-verify.XXXXXX")"
MOUNTED=0
cleanup_dmg() {
  if [[ "$MOUNTED" == 1 ]]; then hdiutil detach -quiet "$DMG_MOUNT" || true; fi
  if [[ -d "$DMG_MOUNT" ]]; then rmdir "$DMG_MOUNT"; fi
}
trap cleanup_dmg EXIT
hdiutil attach -quiet -readonly -noverify -noautoopen -mountpoint "$DMG_MOUNT" "$DMG"
MOUNTED=1
PACKAGED="$DMG_MOUNT/$APP_NAME.app"
[[ -d "$PACKAGED" && ! -L "$PACKAGED" ]] || { echo "DMG is missing $APP_NAME.app" >&2; exit 1; }
[[ "$(plutil -extract CFBundleIdentifier raw "$PACKAGED/Contents/Info.plist")" == "$APP_ID" ]] || {
  echo "DMG does not contain the selected desktop channel" >&2; exit 1;
}
codesign --verify --deep --strict "$PACKAGED"
for file in Info.plist MacOS/NanobotDesktop _CodeSignature/CodeResources Resources/runtime/release-manifest.json; do
  cmp "$APP/Contents/$file" "$PACKAGED/Contents/$file"
done
[[ -L "$DMG_MOUNT/Applications" ]] || { echo "DMG is missing Applications link" >&2; exit 1; }
[[ "$(readlink "$DMG_MOUNT/Applications")" == /Applications ]] || {
  echo "DMG Applications link has the wrong target" >&2; exit 1;
}
sips -g format -g pixelWidth -g pixelHeight -g dpiWidth -g dpiHeight "$DMG_MOUNT/.background/install.png" |
  awk '{ prop[$1] = $2 }
    END {
      exit !(prop["format:"] == "png" && prop["pixelWidth:"] == 1320 && prop["pixelHeight:"] == 840 &&
             int(prop["dpiWidth:"] + 0.5) == 144 && int(prop["dpiHeight:"] + 0.5) == 144)
    }' || {
  echo "Expected a 1320 x 840 PNG at 144 dpi for the Finder background" >&2; exit 1;
}
[[ -f "$DMG_MOUNT/.DS_Store" ]] || { echo "DMG is missing Finder layout metadata" >&2; exit 1; }
hdiutil detach -quiet "$DMG_MOUNT"
MOUNTED=0
cleanup_dmg
trap - EXIT

python3 "$ROOT/scripts/macos/scan-artifacts.py" \
  "$APP" "$ROOT" "${HOME:-}" "${GITHUB_ACTIONS:-false}"
echo "macOS artifact integrity and secret scan succeeded"
