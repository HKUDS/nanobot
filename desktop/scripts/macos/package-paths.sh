# Smoke checks need only the selected app. Packaging also loads the core manifest.
CHANNEL="${DESKTOP_CHANNEL:-stable}"
case "$CHANNEL" in
  stable) APP_NAME=Nanobot; APP_ID=ai.nanobot.desktop ;;
  beta) APP_NAME='nanobot (beta)'; APP_ID=ai.nanobot.desktop.beta ;;
  *) echo "Unknown desktop channel: $CHANNEL" >&2; exit 1 ;;
esac
APP="$ROOT/artifacts/macos/$TARGET/$APP_NAME.app"
[[ -n "${DESKTOP_VERSION:-}" ]] || return 0

DESKTOP_BUILD="${NANOBOT_DESKTOP_BUILD_NUMBER:-$(git -C "$ROOT" rev-list --count HEAD)}"
[[ "$DESKTOP_BUILD" =~ ^[0-9]+$ ]] || { echo "Invalid desktop build number" >&2; exit 1; }
OUTPUT="$ROOT/artifacts/macos/$TARGET"
if [[ "$CHANNEL" == beta ]]; then
  PACKAGE="nanobot-beta-$DESKTOP_BUILD-$TARGET"
  OUTPUT="$OUTPUT/beta"
else
  PACKAGE="NanobotDesktop-$DESKTOP_VERSION-$TARGET"
fi
DMG="$ROOT/dist/$PACKAGE.dmg"
SUMMARY="$OUTPUT/build-summary.txt"
RUNTIME_MANIFEST="$OUTPUT/release-manifest.json"
