# Desktop Development Guide

nanobot desktop uses thin native process hosts. Installation, private
runtime bootstrap, system tray/menu bar lifecycle, login startup, and native or
browser presentation belong here. Agent behavior, providers, tools, config
schema, and the WebUI remain in the Python gateway and shared WebUI.
Read the [host contract](host-contract.md)
before changing startup, document access or navigation.

## Local checks

Run these from `desktop/`. No installer or release credentials are needed.

| Change | Check |
| --- | --- |
| Shared tooling, Linux host or updater | `python3 -m unittest discover -s tests -p 'test_*.py'` (use `python` on Windows) |
| macOS | `swift test` and `scripts/macos/test-independence.sh` |
| Windows | `dotnet run --project tests/NanobotTrayCoreTests` and repeat with `-p:DesktopChannel=beta` (on macOS, [use a short TMPDIR](terminal-access.md)) |

On Windows, run `dotnet run --project tests/NanobotTraySmoke` in an interactive session to check tray shutdown and WebView2 refresh with a disposable profile. Use `-- --tray-only` for shutdown checks in a non-interactive session.

For a cross-layer change, also run the affected gateway or WebUI tests.
Record the host and core commits, channel, OS and architecture in the PR.
Use a disposable profile for upgrades and recovery. A cross-build does not
exercise a native installer.

## Release Inputs

From `desktop/`, run `python3 scripts/prepare_core.py main` to select the
upstream core, or pass a tag such as `v0.5.0` or a full SHA. In a combined
checkout, `--local` selects the current commit instead. Commit any core or
WebUI edits you want included. The host itself builds from your working tree.

- `release.json` pins the desktop version, Python, uv, NSIS and reviewed
  dependency constraints. It does not select a nanobot commit.
- Preparation checks out the core without `desktop/` in `artifacts/nanobot`, reads its project version
  and compiles the `api` dependencies for each target with the pinned uv.
  Reserve that directory for the build: a clean checkout there will be switched
  to the selected commit. Do not link it to a working copy.
  New packages enter the lock. A conflict with a reviewed constraint fails the
  build: update the baseline and its checksum together after review.
- `artifacts/core.lock.json` records the commit, version and exact dependencies.
  Each builder checks its SHA-256 and fetches only the locked commit. To replay
  a build, put the lock at that path and run `python3 scripts/prepare_core.py --locked <sha256>`.
  For an unpublished core, the exact commit must exist in the combined checkout.
  Fetch uv separately on
  Windows when replaying. The lock identifies inputs, not byte-identical installers.

## Build channels

Use a reviewed tag or SHA for a normal release; a beta can
start from exactly the same factory core. Selecting core `main` resolves it to
a commit at preparation time; it does not make the installed normal app follow
new commits.

After the [platform setup](../README.md#build), choose one command:

| Output | macOS (Apple Silicon) | Windows x64 (PowerShell 7) |
| --- | --- | --- |
| Ordinary app (default) | `scripts/macos/build.sh macos-arm64` | `.\scripts\build.ps1` |
| Black-and-gold beta | `DESKTOP_CHANNEL=beta scripts/macos/build.sh macos-arm64` | `.\scripts\build.ps1 -Channel beta` |
| Both, one wheel | `python3 scripts/build_both.py` | `python scripts/build_both.py` |

The paired build runs the existing native builder twice, sequentially in the
same checkout; it builds the wheel once. On Intel the Mac target is `macos-x64`.
The installers and their SHA-256 files have distinct names in `dist/`. On
Windows beta's host, manifest and build report are under `artifacts/beta/`;
on Mac its build report is under `artifacts/macos/<target>/beta/`.
To verify the beta package, use `DESKTOP_CHANNEL=beta scripts/macos/verify-artifacts.sh <target>`
or `.\scripts\verify-artifacts.ps1 -Channel beta`. Without a channel these verify the
ordinary package. The macOS checks `smoke.sh` and `test-terminal-command.sh` use
the same channel unless you explicitly set `NANOBOT_TEST_APP`. Run both with
`DESKTOP_CHANNEL=beta` when testing a paired build's beta app.

The beta has its own install identity, profile and default loopback ports.
Its [Update to main](beta-main-updates.md) builds the **core and WebUI**, not the
host. The ordinary app does not ship the update worker. Neither channel shares
or migrates chats automatically.

## Desktop candidates

Run **Build desktop candidates** manually on a reviewed branch. The workflow
uses the commit selected at dispatch for the hosts, gateway and WebUI. It builds
one wheel and dependency lock for all targets, even when you select **both**.
Use the same run's `desktop-inputs` artifact to inspect the lock, not to install
nanobot. The workflow never creates a tag, publishes a release or changes an update feed.

After all jobs pass, download `desktop-<channel>-<target>-<attempt>` from the
run summary. Each archive contains an installer and its SHA-256 file. The
macOS DMGs (Apple silicon and Intel) use ad hoc signatures without notarization.
The Windows x64 EXE is unsigned. Linux builds produce amd64 and arm64 DEBs.
Artifacts are available for **one day** to anyone with repository read access.
For private testing, build locally instead.

## Distribution checks

Desktop and Python packages have separate release decisions. A local build,
a tag or a passing core workflow is not a desktop release. Preserve the host
revision, selected core SHA, lock digest, channel, tools and package hashes.
Keep signing credentials out of contributor builds.

Keep the [desktop license](../LICENSE) with the host. The core wheel carries
its own license and notices. Check the final package for the Python runtime,
dependencies, WebView2 SDK and .NET on Windows, and uv where shipped. Verify
the provenance of ordinary and beta icons and include all required notices
and source materials before distribution. Do not infer these from a lockfile.

## Local builds and terminal packaging

Use Bun **1.3.13** to build the pinned WebUI. Both installers call
`scripts/build_core_wheel.py` to build the same kind of pure-Python wheel.
The script validates the embedded engine commit, WebUI and absence of a native
TUI before replacing the previous wheel. The upstream CLI wheel is unchanged.

Wheel builds always include WebUI assets. To reuse an already-built wheel, use `build.ps1 -SkipWheel` on Windows or `SKIP_WHEEL=1` on macOS. Both paths still validate the wheel and write the runtime manifest with `scripts/release_manifest.py`. The Windows manifest also records the NSIS version and checksum.

All platforms use the same check for the core commit, version, and constraints hash. Windows build scripts read validated metadata from the same tool using `python` from PATH. The tool preserves the NSIS download fields and checks that Windows constraints include `pywin32` and `tzdata`.

```sh
python3 scripts/prepare_core.py main
SKIP_DMG=1 scripts/macos/build.sh macos-arm64
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -p 'test_*.py'
swift build
scripts/macos/test-independence.sh
scripts/macos/test-terminal-command.sh
```

The app is under `artifacts/macos/macos-arm64/Nanobot.app`; run it directly for
local development. No installation or GitHub release is needed.

### Build the core on Linux

Use a glibc x86_64 or aarch64 desktop with a user D-Bus session, system
Python 3.11+, Git and Bun 1.3.13 on PATH. Use the official GNU tarball of
uv 0.11.28 for your architecture from [release.json](../release.json);
both core preparation and the app builder check the executable hash before use.
On Debian 12 the native dependencies are
`python3-gi gir1.2-gtk-4.0 gir1.2-webkit-6.0`. The system interpreter hosts
GTK only. The core runs in a separate uv-managed environment for each edition.

```sh
python3 scripts/prepare_core.py main
python3 scripts/build_both.py
# x86_64; use linux-arm64 on aarch64
artifacts/linux-x64/stable/nanobot
artifacts/linux-x64/beta/nanobot
```

For a single edition use `python3 scripts/build_linux.py` or add `--channel beta`.
For just the shared wheel, `python3 scripts/build_core_wheel.py` still works
without GTK. Prepare a fresh lock for this checkout: it covers both Linux
architectures as well as the previous Windows and Mac targets.

To build a Debian package instead, run `/usr/bin/python3 scripts/build_linux.py --deb`
after core preparation (add `--channel beta` for beta). Verify the matching
`.deb.sha256` in `dist/`, then use `sudo apt install ./dist/<filename>.deb` on
a test machine. The packages install under `/opt/nanobot-desktop` and
`/opt/nanobot-beta`. They bundle the core interpreter; apt supplies GTK and
WebKitGTK. The installed apps do not need the source checkout.

Without `--deb`, these are checkout-local builds. Keep the checkout
in place and quit before rebuilding. Build one edition at a time. A new runtime
and launcher are prepared together before replacing the selected edition.
Keep personal files outside the generated directory, including its `venv`.
If interrupted during replacement, inspect the sibling `<channel>.previous`
before retrying. If the edition directory is missing, rename the previous
directory back to `<channel>`.

To add an app to your launcher, copy its generated `.desktop` file into
`${XDG_DATA_HOME:-$HOME/.local/share}/applications/`. To uninstall, quit and
remove that copy and only that edition's `artifacts/<target>/<channel>/`.
Keep the shared checkout and `.tools` while using either edition. The profile
is separate. Under the same XDG data root the ordinary app uses `ai.nanobot.Desktop`
(WebUI/health ports 8765/18790) and beta uses `ai.nanobot.Desktop.Beta`
(8767/18792). WebKit has separate data and cache directories per app.
Keep each profile directory and its `config.json` separate, not linked to
another installation. To reuse a workspace, set its path in the profile.

Before starting or recovering the gateway, the host checks that WebKit can
run bubblewrap. If startup fails, try `/usr/bin/bwrap --ro-bind / / -- /usr/bin/true`
as the desktop user. Check the bubblewrap installation and per-app namespace
policy, then choose **Reload**. Do not disable the sandbox.

For acceptance, use a disposable Linux login, run both commands in separate
terminals and repeat each launch. Expect two windows, each showing its own
WebUI. Use a core with [two-sided titlebar insets](https://github.com/HKUDS/nanobot/pull/7170).
Check one row with left, right and split window controls. Click Home and
Search, drag empty space, then immediately double-click to maximize and
double-click again to restore. The pointer must not jump by the resize
border, and the desktop panel must remain visible. Repeat on X11 and Wayland.
Only beta offers **Update to main…**. Try reload, restart, and an
occupied port. Quitting either window must leave the other usable. Verify
both desktop entries with `desktop-file-validate`. Linux does not yet
provide a tray or terminal attachment.

For a packaged terminal smoke, provide `NANOBOT_TEST_APP` plus `NANOBOT_SOURCE`
and `NANOBOT_TEST_PYTHON` to `scripts/macos/test-terminal-interop.sh`. Use a separate
CLI installation with its native TUI and pytest/pyte. The test removes Bun from
the client PATH and checks selection, cancellation, client-only exit and gateway identity.

## Runtime Invariant

Both Windows channels stage the standalone Python archive and compatible wheels
in `offline.zip` at build time. When bumping uv or Python, update the win-x64
`pythonBuild` date and `pythonSha256` to match uv's CPython download. The build
uses curl and rechecks cached files by SHA-256. The installer keeps the archive
for offline repair, not the extracted mirror.

Windows leaves the tray and core wheel uncompressed for NSIS to compress together.
The WinForms host omits WPF-only components, not the shared .NET runtime. The
original CPython archive boots first; that private interpreter unpacks the
dependency wheels from a single XZ stream. Repacking changes ZIP compression,
not the files in each wheel or its RECORD. Compare `installer_size_bytes` in
the build summary using the same core lock. This is download size, not disk use.

Test setup with WebView2 present, network disabled and a clean profile.
Time setup and first window separately. Include a custom installation drive
different from %TEMP%: uv stages its short-lived cache next to the runtime
so it can hard-link dependencies. Check the interactive installer's status
messages as well as unattended setup.

For a beta shell-only patch, keep the original wheel, constraints and offline
archive unchanged. On a disposable Windows account run
`scripts/smoke-installer.ps1 -Channel beta -BaselineInstaller <previous.exe> -ExpectRuntimeReuse`.
Use a core with [top inset support](https://github.com/HKUDS/nanobot/pull/7346).
Verify that both toolbar groups align below the caption buttons.
Check the three caption buttons visually and with the mouse after launch,
resize, maximize and restore. Do not substitute a layout unit test for this.

Windows runtime replacement must install into a fresh unreferenced directory,
verify `nanobot --version`, `gateway --help`, and `webui --help`, and prepare
settings before atomically replacing `install-state.json`. A failed check must
leave the previous runtime selected. Only prune generated release slots.

macOS builds those same pinned inputs into a relocatable per-architecture Python
environment under `Nanobot.app/Contents/Resources/runtime`. Launch never installs
or downloads packages. Every Mach-O file in that environment is signed before
the outer app, and artifact checks execute all three commands after signing.
A small interpreter entry point uses the bundled libpython and disables bytecode writes even in isolated subprocesses. Gateway startup modules carry prebuilt hash-checked caches with stable filenames; other modules load from their bundled source. Each runtime binary ships only the target CPU slice, and Finder opens the native LZMA-compressed DMG without a separate extractor.
Packaged terminal tests verify the app signature again after clients exit.
Config, workspace, transcripts, and logs remain outside both runtime lifecycles.
Desktop starts its private CLI without the shell's nanobot, Python, uv or pip
overrides. Keep profile selection in the host and provider variables available
to the gateway. Only a background gateway gets the local-document flag.
Host logs should identify the operation, offline policy, error type and exit
code, never raw command lines, process output or exception messages.

The macOS build summary records the final download size as `dmg_size_bytes` when it builds a DMG. Compare this value between releases; new dependencies can change the size. It is not an installed-size measurement or a fixed release limit.

Both installers mark only their private engine environment with `nanobot-application`. The engine reads that marker to keep package updates with the desktop installer. Standalone installations are not marked.

The standalone secret scanner can check a local App without building a DMG:

```sh
python3 scripts/macos/scan-artifacts.py \
  artifacts/macos/macos-arm64/Nanobot.app "$PWD" "$HOME" false
```

`verify-artifacts.sh` invokes the same scanner during full distribution checks.
Private-key format delimiters alone are allowed (including compiled serialization
constants); PEM payloads are rejected in source, bytecode and other file types.
The scanner reads bytes only and never imports app modules or deserializes bytecode.
Existing forbidden credential filenames, GitHub-token and development-path checks
remain enabled. This heuristic scan is not proof that arbitrary encoded secrets
are absent, nor does it replace signing, notarization or full DMG verification.

## macOS Notes

- SwiftUI `MenuBarExtra` requires macOS 13.
- `SMAppService.mainApp` owns login startup; do not create LaunchAgents.
- The desktop window uses the system WKWebView and the unchanged shared WebUI;
  it does not bundle Chromium or introduce a second frontend.
- After the user opens the macOS window, closing it keeps the app in the Dock. Reopening uses the same window and WebView. Login-item launch remains menu-bar-only until the first open. Explicit quit waits for the bundled command to confirm that Desktop's private gateway stopped. If it cannot confirm the stop, the app stays open for a retry.
- v1 deliberately has no XPC service, Sparkle updater, or App Sandbox. The app
  uses hardened runtime, Developer ID signing, and notarization while launching
  a private agent/tool process tree.
- Apple Silicon and Intel have separate DMGs so the private Python runtime does
  not double the size of every download.
- `RuntimeManager` owns the small bootstrap/verification boundary. Gateway and
  window code must not know how the bundled Python environment is assembled.

Native Windows and macOS Intel acceptance is required before distributing those
builds. A cross-compiled binary is not a substitute for bootstrap, terminal and
gateway smoke tests on the target architecture. Signing, notarization, source-offer
review and publication remain separate release work, not part of local preview.

On Windows, use an empty folder for a new installation. Upgrades stay in the
registered folder for that channel. The installer owns `resources` and `runtime`;
keep work outside them. Default removal keeps `data`, including a channel marker
for reinstalling. If an old uninstall left an unmarked profile, use interactive
setup to confirm reuse. Only select **Remove data** or use `/REMOVEDATA` on a
profile you intend to delete.

Run Windows smoke tests only on a disposable account. For a staged test, run
`scripts/smoke-bootstrap.ps1` first, then the upgrade, autostart and gateway
smokes. Use the same `-InstallDir` for all four. Bootstrap requires a new path
(default: `artifacts/smoke-install`); choose another path for a fresh run.
The following tests rewrite the fixture's configuration and runtime.

For native Windows acceptance, use a previously accepted installer and the
candidate. Test a clean install into a path with spaces, then upgrade, roll back,
and upgrade again in place. The Windows package keeps the new wheel and constraints in
`resources/nanobot/webui` so legacy installers can still find their own wheel
when reinstalled over the candidate. Bootstrap checks the wheel named by the
release manifest; it does not pick an older file left by an update.
A blocked bootstrap must report failure and leave the old runtime usable; the
successful transitions must preserve settings and workspace data.
