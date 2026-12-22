#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TARGET="${1:-macos-arm64}"
SKIP_WHEEL="${SKIP_WHEEL:-0}"
SKIP_DMG="${SKIP_DMG:-0}"
eval "$(python3 "$ROOT/scripts/release_manifest.py" shell --target "$TARGET")"
. "$ROOT/scripts/macos/package-paths.sh"
python3 "$ROOT/scripts/release_manifest.py" validate --target "$TARGET"

case "$TARGET" in
  macos-arm64) ARCH=arm64 ;;
  macos-x64) ARCH=x86_64 ;;
  *) echo "build.sh only supports macOS targets" >&2; exit 1 ;;
esac

"$ROOT/scripts/macos/fetch-uv.sh" "$TARGET"
UV="$ROOT/artifacts/macos/$TARGET/input/uv/uv"
if [[ "$SKIP_WHEEL" != 1 ]]; then
  python3 "$ROOT/scripts/build_core_wheel.py" --uv "$UV"
fi

WHEELS=("$ROOT"/resources/nanobot/nanobot_ai-*.whl)
[[ ${#WHEELS[@]} -eq 1 && -f "${WHEELS[0]}" ]] || { echo "Expected one bundled wheel" >&2; exit 1; }
mkdir -p "$OUTPUT"
python3 "$ROOT/scripts/release_manifest.py" runtime \
  --target "$TARGET" --wheel "${WHEELS[0]}" --uv "$UV" \
  --output "$RUNTIME_MANIFEST"

swift build --package-path "$ROOT" -c release --arch "$ARCH"
BINARY="$(swift build --package-path "$ROOT" -c release --arch "$ARCH" --show-bin-path)/NanobotDesktop"
[[ -x "$BINARY" ]] || { echo "Swift executable was not created" >&2; exit 1; }

CONTENTS="$APP/Contents"
RUNTIME_RESOURCES="$CONTENTS/Resources/runtime"
rm -rf "$APP"
mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"
cp "$ROOT/LICENSE" "$CONTENTS/Resources/nanobot-desktop-LICENSE.txt"
cp "$ROOT/resources/notices/primp-MIT.txt" "$CONTENTS/Resources/"
cp "$BINARY" "$CONTENTS/MacOS/NanobotDesktop"
chmod 755 "$CONTENTS/MacOS/NanobotDesktop"
strip -S "$CONTENTS/MacOS/NanobotDesktop"

sed -e "s/__DESKTOP_VERSION__/$DESKTOP_VERSION/g" \
    -e "s/__DESKTOP_BUILD__/$DESKTOP_BUILD/g" \
    "$ROOT/resources/macos/Info.plist" > "$CONTENTS/Info.plist"

ICONSET="$ROOT/artifacts/macos/$TARGET/Nanobot.iconset"
swift "$ROOT/scripts/macos/create-icons.swift" \
  "$ROOT/artifacts/nanobot/webui/public/brand/nanobot_icon_512.png" "$ICONSET" "$CONTENTS/Resources/NanobotMenuIcon.png"
if [[ "$CHANNEL" == beta ]]; then
  plutil -replace CFBundleIdentifier -string "$APP_ID" "$CONTENTS/Info.plist"
  plutil -replace CFBundleDisplayName -string "$APP_NAME" "$CONTENTS/Info.plist"
  plutil -replace CFBundleName -string "$APP_NAME" "$CONTENTS/Info.plist"
  cp "$ROOT/resources/beta/nanobot.icns" "$CONTENTS/Resources/Nanobot.icns"
else
  iconutil --convert icns "$ICONSET" --output "$CONTENTS/Resources/Nanobot.icns"
fi
rm -rf "$ICONSET"

"$ROOT/scripts/macos/build-runtime.sh" "$TARGET" "$RUNTIME_RESOURCES"
cp "$RUNTIME_MANIFEST" "$RUNTIME_RESOURCES/release-manifest.json"
if [[ "$CHANNEL" == beta ]]; then
  mkdir -p "$RUNTIME_RESOURCES/main-update"
  cp "$ROOT/scripts/beta_update.py" "$ROOT/artifacts/$TARGET/constraints.txt" "$RUNTIME_RESOURCES/main-update/"
fi

SIGNING_IDENTITY="${MACOS_SIGNING_IDENTITY:--}"
SIGN_ARGS=(--force --options runtime --sign "$SIGNING_IDENTITY")
if [[ "$SIGNING_IDENTITY" != - ]]; then SIGN_ARGS+=(--timestamp); fi

if [[ "$SIGNING_IDENTITY" == - ]]; then
  NESTED_SIGN_ARGS=(--force --sign -)
else
  NESTED_SIGN_ARGS=(--force --options runtime --timestamp --sign "$SIGNING_IDENTITY")
fi
while IFS= read -r -d '' native_candidate; do
  case "$(file -b "$native_candidate")" in
    *"Mach-O universal"*)
      lipo "$native_candidate" -thin "$ARCH" -output "$native_candidate.thin"
      mv "$native_candidate.thin" "$native_candidate"
      ;;
    *Mach-O*) ;;
    *) continue ;;
  esac
  strip -x -S "$native_candidate" 2>/dev/null
  codesign "${NESTED_SIGN_ARGS[@]}" "$native_candidate"
done < <(find "$RUNTIME_RESOURCES" -type f -print0)

codesign "${SIGN_ARGS[@]}" --entitlements "$ROOT/resources/macos/Nanobot.entitlements" "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"

NOTARIZED=false
if [[ "$SKIP_DMG" != 1 ]]; then
  if [[ "$SIGNING_IDENTITY" != - &&
        ( -z "${APPLE_NOTARY_KEY_PATH:-}" || -z "${APPLE_NOTARY_KEY_ID:-}" || -z "${APPLE_NOTARY_ISSUER_ID:-}" ) ]]; then
    echo "Signed release builds require the notary key path, key ID and issuer ID" >&2
    exit 1
  fi
  mkdir -p "$ROOT/dist"
  STAGING="$(mktemp -d "$ROOT/dist/.nanobot-dmg.XXXXXX")"
  trap 'rm -rf "$STAGING"' EXIT
  DMG="$STAGING/$PACKAGE.dmg"
  "$ROOT/scripts/macos/create-dmg.sh" "$APP" "$DMG"
  if [[ "$SIGNING_IDENTITY" != - ]]; then
    codesign --force --timestamp --sign "$SIGNING_IDENTITY" "$DMG"
    xcrun notarytool submit "$DMG" --wait \
      --key "$APPLE_NOTARY_KEY_PATH" --key-id "$APPLE_NOTARY_KEY_ID" \
      --issuer "$APPLE_NOTARY_ISSUER_ID"
    xcrun stapler staple "$DMG"
    xcrun stapler validate "$DMG"
    spctl --assess --verbose=2 --type open --context context:primary-signature "$DMG"
    NOTARIZED=true
  fi

  HASH="$(shasum -a 256 "$DMG" | awk '{print $1}')"
  printf '%s  %s\n' "$HASH" "$(basename "$DMG")" > "$DMG.sha256"
fi

WHEEL_HASH="$(shasum -a 256 "${WHEELS[0]}" | awk '{print $1}')"
RUNTIME_SIZE_BYTES="$(du -sk "$RUNTIME_RESOURCES" | awk '{print $1 * 1024}')"
cat > "$SUMMARY" <<EOF
Nanobot Desktop macOS build summary
desktop_channel=$CHANNEL
desktop_version=$DESKTOP_VERSION
desktop_commit=$(git -C "$ROOT" rev-parse HEAD)
runtime_identifier=$RUNTIME_IDENTIFIER
runtime_mode=bundled
runtime_size_bytes=$RUNTIME_SIZE_BYTES
python_platform=$PYTHON_PLATFORM
python_version=$PYTHON_VERSION
nanobot_version=$NANOBOT_VERSION
nanobot_commit=$NANOBOT_COMMIT
nanobot_wheel_sha256=$WHEEL_HASH
uv_version=$UV_VERSION
uv_executable_sha256=$UV_EXECUTABLE_SHA256
signed=$([[ "$SIGNING_IDENTITY" == - ]] && echo false || echo true)
notarized=$NOTARIZED
EOF
if [[ "$SKIP_DMG" != 1 ]]; then
  stat -f 'dmg_size_bytes=%z' "$DMG" >> "$SUMMARY"
  cp "$RUNTIME_MANIFEST" "$STAGING/$PACKAGE.manifest.json"
  cp "$SUMMARY" "$STAGING/$PACKAGE.build-summary.txt"
  mv "$DMG.sha256" "$STAGING/$PACKAGE.manifest.json" "$STAGING/$PACKAGE.build-summary.txt" "$DMG" "$ROOT/dist/"
  DMG="$ROOT/dist/$PACKAGE.dmg"
fi

echo "macOS build complete: $APP"
[[ "$SKIP_DMG" == 1 ]] || echo "DMG ready: $DMG"
