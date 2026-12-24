# nanobot desktop

[简体中文](README.zh-CN.md)

nanobot desktop runs the [Python gateway](../nanobot/) on your computer and opens
the [shared WebUI](../webui/) in a native window. It uses the system web view.
There is no second frontend or bundled Chromium.

- [macOS 13+](macos/) (Apple silicon or Intel) uses AppKit and WKWebView. The gateway keeps running after you close the window. Click the Dock icon to return to your draft.
- [Windows 10/11](windows/) (x64) uses WinForms and WebView2. When you close the window, the gateway keeps running. Reopen the window from the system tray.
- [Linux](linux/) (glibc x64 or ARM64) uses GTK 4 and WebKitGTK. Closing the window quits the app and stops its gateway.

## Build

For all platforms, use [Build desktop candidates](../.github/workflows/desktop-candidate.yml)
in GitHub Actions. Select **Run workflow**, choose a branch and select **beta**
(default), **stable** (regular app) or **both**. The run builds test installers,
not a release. See [what to download](docs/development.md#desktop-candidates).

Run the commands for **one platform** from `desktop/`. You need Git, Python 3.11+
and Bun 1.3.13. The first build downloads dependencies. It does not publish anything.

`--local` selects the current **commit** for the gateway and WebUI. Commit changes
to either before running it. Native host edits build from the working tree.
To use a different core, replace `--local` with `main`, a release tag or a full commit SHA.

### macOS

Install the Xcode Command Line Tools. For Intel, set `mac_target` to `macos-x64`.
To build and test the app without a disk image:

```bash
mac_target=macos-arm64
python3 scripts/prepare_core.py --local
SKIP_DMG=1 scripts/macos/build.sh \
  "$mac_target"
scripts/macos/smoke.sh "$mac_target"
```

The app is in `artifacts/macos/<target>/Nanobot.app`. To create a DMG, omit
`SKIP_DMG=1` and run `scripts/macos/verify-artifacts.sh "$mac_target"` after the build.
To install, drag the app to Applications before opening it.

### Windows

Use PowerShell 7 with the .NET 8 SDK, `python` and `curl` on PATH.

```powershell
python scripts/prepare_core.py --local
.\scripts\validate-release.ps1
.\scripts\fetch-nsis.ps1
.\scripts\build.ps1
```

The [installer](installer/) in `dist/` includes Python and its dependencies.
Setup and repair work offline. The system must have the WebView2 Runtime.

### Linux

Install the [GTK dependencies and pinned uv](docs/development.md#build-the-core-on-linux).
Use the system `python3` for the host. The gateway has its own Python environment.

```bash
python3 scripts/prepare_core.py --local
python3 scripts/build_linux.py
```

Run `artifacts/linux-x64/stable/nanobot` (use `linux-arm64` on ARM64).
For a Debian package, add `--deb` to the build command.

## Editions and data

The commands above build the regular app. [Build the black-and-gold beta or both
editions](docs/development.md#build-channels) from the same [core lock](docs/development.md#release-inputs).
Use separate checkouts for concurrent builds.

Only beta offers [Update to main…](docs/beta-main-updates.md). It builds the
current `main` **core and WebUI** locally after CI passes. It needs Bun and network
access. To update the native host, install a new desktop build. Do not run
`pip` or `uv` against the app's private Python environment.

Each edition has its own profile. Desktop does not modify your shell or
automatically import data from `~/.nanobot`. To copy chats or model settings
(including API keys), choose **Settings → System → Local data** in the desktop
window and select a trusted source.

- **macOS:** `Nanobot/data` or `NanobotBeta/data` under `~/Library/Application Support/`.
- **Windows:** `data` in the installation directory for that edition. Uninstall keeps it by default.
- **Linux:** `ai.nanobot.Desktop` or `ai.nanobot.Desktop.Beta` under the XDG data directory.

## Contributing

Keep window behavior and OS integration in the [native hosts](docs/host-contract.md),
agent behavior and permissions in the gateway, and shared controls in the WebUI.
[Build scripts](scripts/) use the tool versions in [release.json](release.json).

Run the [local checks](docs/development.md#local-checks) for your change.
See [local profiles](docs/local-instance-coexistence.md) and [terminal access](docs/terminal-access.md)
to test with a separate CLI. Only macOS and Windows support terminal attachment.
Complete the [distribution checks](docs/development.md#distribution-checks) before sharing a build.
