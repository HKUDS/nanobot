# nanobot desktop

> Native desktop hosts for Windows, macOS and Linux.

<div align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-CN.md">简体中文</a>
</div>

nanobot desktop does not bundle Chromium or fork the WebUI. The
Windows host uses the installed Edge WebView2 Runtime; the macOS host shows
the same WebUI in the system WKWebView. Linux uses GTK 4 and WebKitGTK.
All three control the same pinned `nanobot-ai` build through its public CLI.
Windows and Linux use private uv-managed runtimes; each macOS app ships a
complete Python environment. None modifies global Python, uv, virtual environments,
shell profiles, or `PATH`.

| What to change | Where |
| --- | --- |
| Native windows and OS integration | [macOS](macos/) · [Windows](windows/) · [Linux](linux/) |
| Runtime and packaging | [Scripts](scripts/) · [Windows installer](installer/) · [Tool versions](release.json) |
| Agent, permissions or shared UI | [Python gateway](../nanobot/) · [WebUI](../webui/) |

## Platforms

- Windows 10/11 x64: native C# WinForms tray and per-user NSIS installer.
- macOS 13 or newer: native AppKit/WKWebView window and SwiftUI menu bar app,
  with separate Apple Silicon and Intel DMGs.
- macOS ships its Python environment. Windows installs a private copy offline
  from the installer; the system WebView2 Runtime is still required.
- Linux (glibc x64 and ARM64): [run the GTK app or build a Debian package](docs/development.md#build-the-core-on-linux).

## Product Shape

- In [nanobot (beta)](docs/beta-main-updates.md), choose **Update to main…** from the macOS Dock, Windows tray or Linux window menu to build the latest CI-verified core locally.
- On Windows and macOS, open the shared WebUI or control the gateway from the system tray or menu bar.
- Closing the window keeps the gateway running on Windows and macOS. Click the Mac Dock icon to return to the same window and draft. On Linux, closing the window quits that edition and stops its gateway.
- On macOS, drag the app from the disk image to Applications and open the
  installed copy. Launch at login stays quietly in the menu bar.
- Windows and macOS also support **Open in Browser** and launch at login. macOS has a native project-folder picker.
- Verify the bundled macOS installation, or repair the private Windows runtime,
  without replacing config, workspace, transcripts, or logs.
- Desktop does not bundle a TUI or install a shell command. On Windows and macOS, use a separately installed nanobot CLI to attach to the running app.
- Loopback-only gateway and WebSocket endpoints with token authentication.
- A build from one selected nanobot commit, plus pinned uv, Python,
  dependency constraints, and checksums.

## Data And Runtime

Windows stores code and data under the selected per-user install directory.
macOS keeps its read-only Python and nanobot runtime inside `Nanobot.app`, with
mutable state under `~/Library/Application Support/Nanobot`. The beta uses
`nanobot (beta).app` and its own `~/Library/Application Support/NanobotBeta`:

```text
Nanobot/
  data/
    config.json
    workspace/
    webui/
    logs/
    desktop-state.json
```

The first config is created with explicit config and workspace paths. Later
lifecycle commands keep passing the explicit config and never replace a custom
workspace or provider. Quit the macOS app before replacing its bundle;
`Verify Installation` checks the shipped commands and prepares missing desktop settings.
Removing the desktop app preserves user data by default.

## Build

Run these commands from `desktop/`. Choose `main`, a release tag or a full
commit SHA from HKUDS/nanobot. When the core lives alongside `desktop/`,
replace `main` with `--local` to test the current commit, not uncommitted edits.
All targets use [one core lock](docs/development.md#release-inputs). Changing the core
does not require a desktop commit. Use a separate checkout for each concurrent build.
The commands below build the white-icon app. To build the black-and-gold beta
or both packages from that lock, see [Build channels](docs/development.md#build-channels).

Windows, from PowerShell 7 with .NET 8, Python 3.11+ (`python` on PATH), curl and Bun 1.3.13:

```powershell
python scripts/prepare_core.py main
.\scripts\validate-release.ps1
.\scripts\fetch-nsis.ps1
.\scripts\build.ps1
```

macOS, with Xcode command line tools, Python 3.11+, and Bun 1.3.13:

```bash
python3 scripts/prepare_core.py main
scripts/macos/build.sh macos-arm64   # or macos-x64 on Intel
scripts/macos/smoke.sh macos-arm64
scripts/macos/verify-artifacts.sh macos-arm64
```

Local builds produce unsigned/ad-hoc signed test artifacts. Use `SKIP_DMG=1`
to build a directly runnable macOS app without an installer. See [distribution checks](docs/development.md#distribution-checks)
before sharing any build. Local builds never publish.

## Offline setup

Both Windows editions include the pinned nanobot wheel, Python and dependencies.
Setup and repair need no GitHub or PyPI access. The bundled copy is kept for
repair. Manual beta updates still require network access and Bun.

## Contributor Guides

Run the [desktop checks](docs/development.md#local-checks) for the affected host.

- [Desktop development](docs/development.md)
- [Native host contract](docs/host-contract.md)
- [Desktop/Python coexistence](docs/local-instance-coexistence.md)
- [Terminal access and local validation](docs/terminal-access.md)
