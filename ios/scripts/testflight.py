#!/usr/bin/env python3
"""Archive the app and upload it to TestFlight.

Uploading ties the bundle identifier to your developer account for good: Apple
never frees it, and an app that was only on TestFlight can't be transferred. So
set your own NANOBOT_BUNDLE_ID in Config/Local.xcconfig; the script refuses the
project's placeholder.

App Store Connect must have an app record with that identifier before the first
upload. Uploading may create a distribution certificate in your account.

The upload needs an App Store Connect API key: NANOBOT_ASC_KEY_ID and
NANOBOT_ASC_ISSUER_ID in Config/Local.xcconfig, and the key itself at
~/.appstoreconnect/private_keys/AuthKey_<key id>.p8. Without one, the script
opens the archive in Xcode, where you upload it by hand. It never uses the
account signed in to Xcode: when xcodebuild can't read that account's token, as
from a background session or a locked Mac, Xcode 27 forgets the account.

    python3 ios/scripts/testflight.py                # archive, then upload for internal testers
    python3 ios/scripts/testflight.py --external     # for a build that outside testers may get
    python3 ios/scripts/testflight.py --archive-only # touch nothing at Apple
"""

from __future__ import annotations

import argparse
import json
import plistlib
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

IOS = Path(__file__).resolve().parent.parent
BUILD = IOS / "build"
ARCHIVE = BUILD / "TestFlight.xcarchive"
PLACEHOLDER = "wiki.nanobot.ios"
KEYS = Path.home() / ".appstoreconnect" / "private_keys"
PROJECT = ("-project", "Nanobot.xcodeproj", "-scheme", "Nanobot", "-configuration", "Release",
           "-destination", "generic/platform=iOS")


def run(*cmd: str) -> None:
    print("$", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=IOS, check=True)


def build_settings() -> dict[str, str]:
    shown = subprocess.run(["xcodebuild", *PROJECT, "-showBuildSettings", "-json"],
                           cwd=IOS, capture_output=True, check=True, text=True).stdout
    return next(each["buildSettings"] for each in json.loads(shown) if each["target"] == "Nanobot")


def api_key(settings: dict[str, str]) -> tuple[str, ...]:
    """The options that sign xcodebuild in with the API key, or nothing if none is set up."""
    key, issuer = settings.get("NANOBOT_ASC_KEY_ID"), settings.get("NANOBOT_ASC_ISSUER_ID")
    if not key and not issuer:
        return ()
    if not key or not issuer:
        sys.exit("Config/Local.xcconfig needs both NANOBOT_ASC_KEY_ID and NANOBOT_ASC_ISSUER_ID.")
    path = KEYS / f"AuthKey_{key}.p8"
    if not path.is_file():
        sys.exit(f"The App Store Connect API key is not at {path}.")
    return ("-authenticationKeyPath", str(path), "-authenticationKeyID", key, "-authenticationKeyIssuerID", issuer)


def archive() -> None:
    # TestFlight takes each build number once per version, and only a higher one replaces a build.
    number = datetime.now().strftime("%Y%m%d%H%M")
    run("xcodebuild", "archive", *PROJECT, "-archivePath", str(ARCHIVE), "-quiet",
        f"CURRENT_PROJECT_VERSION={number}")


def upload(key: tuple[str, ...], external: bool) -> None:
    options = BUILD / "TestFlightOptions.plist"
    options.write_bytes(plistlib.dumps({
        "method": "app-store-connect",
        "destination": "upload",
        "signingStyle": "automatic",
        "manageAppVersionAndBuildNumber": False,  # keep the number that was archived
        "testFlightInternalTestingOnly": not external,
    }))
    run("xcodebuild", "-exportArchive", "-archivePath", str(ARCHIVE),
        "-exportOptionsPlist", str(options), "-allowProvisioningUpdates", *key)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--external", action="store_true", help="let the build go to outside testers after Apple's review")
    parser.add_argument("--archive-only", action="store_true", help="stop before anything reaches Apple")
    args = parser.parse_args()

    if not shutil.which("xcodegen"):
        sys.exit("XcodeGen generates the Xcode project: brew install xcodegen")
    run("xcodegen", "generate", "--quiet")
    settings = build_settings()
    if (identifier := settings["PRODUCT_BUNDLE_IDENTIFIER"]) == PLACEHOLDER:
        sys.exit(f"{PLACEHOLDER} is the project's placeholder, and an upload would tie it to your account for good.\n"
                 "Set your own NANOBOT_BUNDLE_ID in Config/Local.xcconfig.")
    key = api_key(settings)
    shutil.rmtree(ARCHIVE, ignore_errors=True)
    archive()

    app = plistlib.loads((ARCHIVE / "Info.plist").read_bytes())["ApplicationProperties"]
    commit = subprocess.run(["git", "describe", "--always", "--dirty"], cwd=IOS, capture_output=True, text=True).stdout.strip()
    build = f"{identifier} {app['CFBundleShortVersionString']} ({app['CFBundleVersion']}), commit {commit}"
    if args.archive_only:
        print(f"\nArchived {build} at {ARCHIVE}\n")
        return 0
    if not key:
        run("open", "-a", "Xcode", str(ARCHIVE))
        choice = "App Store Connect" if args.external else "TestFlight Internal Only"
        print(f"\nArchived {build}. No API key is set up, so upload it from Xcode's Organizer:\n"
              f"Distribute App, then {choice}.\n")
        return 0
    upload(key, args.external)
    print(f"\nUploaded {build}. App Store Connect lists it under TestFlight once Apple has processed it.\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
