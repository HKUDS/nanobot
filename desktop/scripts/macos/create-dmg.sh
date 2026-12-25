#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP="${1:?app bundle path is required}"
DMG="${2:?output DMG path is required}"
VOLUME_NAME="nanobot"
APP_NAME="$(basename "$APP")"
if [[ "$APP_NAME" == 'nanobot (beta).app' ]]; then VOLUME_NAME="nanobot (beta)"; fi

[[ -d "$APP" ]] || { echo "App bundle does not exist: $APP" >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/nanobot-dmg-layout.XXXXXX")"
STAGING="$WORK/staging"
MOUNT="$WORK/mount"
RW_DMG="$WORK/Nanobot-rw.dmg"
MOUNTED=0

cleanup() {
  if [[ "$MOUNTED" == 1 ]]; then hdiutil detach -quiet "$MOUNT" || true; fi
  # Never recurse through a mount point, even on a failed or interrupted attach.
  if [[ -d "$MOUNT" ]] && ! rmdir "$MOUNT"; then
    echo "Could not remove the temporary mount at $MOUNT; keeping $WORK" >&2
    return
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

detach_volume() {
  osascript - "$MOUNT/$APP_NAME" <<'APPLESCRIPT' >/dev/null 2>&1 || true
on run argv
  set installerApp to (POSIX file (item 1 of argv)) as alias
  tell application "Finder" to close container window of disk of installerApp
end run
APPLESCRIPT
  sync
  for _ in {1..8}; do
    if hdiutil detach -quiet "$MOUNT"; then return 0; fi
    sleep 2
  done
  hdiutil detach -force -quiet "$MOUNT"
}

mkdir -p "$STAGING/.background" "$MOUNT" "$(dirname "$DMG")"
cp -R "$APP" "$STAGING/$APP_NAME"
ln -s /Applications "$STAGING/Applications"
# Finder positions icons in points. Keep the 2× artwork on the 660 × 420 canvas.
sips -s format png -s dpiWidth 144 -s dpiHeight 144 \
  "$ROOT/resources/macos/installer.svg" --out "$STAGING/.background/install.png" >/dev/null

hdiutil create -quiet -fs HFS+ -volname "$VOLUME_NAME" -srcfolder "$STAGING" \
  -ov -format UDRW "$RW_DMG"
hdiutil attach -quiet -readwrite -noverify -noautoopen -mountpoint "$MOUNT" "$RW_DMG"
MOUNTED=1

chflags hidden "$MOUNT/.background"
sleep 5
apply_finder_layout() {
  osascript - "$MOUNT/$APP_NAME" "$APP_NAME" <<'APPLESCRIPT'
on run argv
  set installerApp to (POSIX file (item 1 of argv)) as alias
  set appName to item 2 of argv
  tell application "Finder"
    set installerDisk to disk of installerApp
    tell installerDisk
      try
        close container window
      end try
      open
      delay 1
      tell container window
        set current view to icon view
        try
          set toolbar visible to false
        end try
        try
          set statusbar visible to false
        end try
        set bounds to {120, 120, 780, 540}
      end tell
      set viewOptions to icon view options of container window
      tell viewOptions
        set arrangement to not arranged
        set icon size to 112
        set text size to 14
      end tell
      set background picture of viewOptions to file ".background:install.png"
      set position of item appName to {165, 170}
      set position of item "Applications" to {495, 170}
      close
      open
      delay 1
      tell container window
        try
          set statusbar visible to false
        end try
        set bounds to {120, 120, 770, 530}
      end tell
    end tell
    delay 1
    tell installerDisk
      tell container window
        try
          set statusbar visible to false
        end try
        set bounds to {120, 120, 780, 540}
      end tell
    end tell
    delay 3
  end tell
end run
APPLESCRIPT
}

FINDER_LAYOUT_DONE=0
for layout_attempt in {1..5}; do
  if apply_finder_layout; then
    FINDER_LAYOUT_DONE=1
    break
  fi
  echo "Finder layout attempt $layout_attempt failed; retrying" >&2
  sleep 3
done
[[ "$FINDER_LAYOUT_DONE" == 1 ]] || {
  echo "Finder could not configure the installer window" >&2
  exit 1
}

for _ in {1..40}; do
  [[ -f "$MOUNT/.DS_Store" ]] && break
  sleep 0.25
done
[[ -f "$MOUNT/.DS_Store" ]] || {
  echo "Finder did not persist installer layout metadata" >&2
  exit 1
}
sync
detach_volume
MOUNTED=0
# Use Finder's native LZMA format with 4 MiB blocks (512-byte sectors).
hdiutil convert -quiet "$RW_DMG" -format ULMO -imagekey udif-chunk-size=8192 -o "$DMG"
