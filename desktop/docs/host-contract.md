# Native Host Contract

nanobot desktop is a process host, not a second application frontend. Windows
presents the shared WebUI in the installed Edge WebView2 Runtime; macOS uses the
system WKWebView. Linux uses GTK 4 and WebKitGTK 6.0. All control nanobot
through its public CLI.

The [Linux source build](development.md#build-the-core-on-linux) has one
GTK application ID per edition. Closing the window stops that profile's
gateway. It passes both `--home` and `--config`, accepts IPv4 loopback only,
and checks that the PID from gateway status owns **both** listening sockets
before passing the bootstrap fragment to WebKit. Only same-origin navigation
stays in the view. This first host has no tray, browser fallback, native
folder bridge or terminal discovery.

GTK keeps its resize border and native window controls, but shares the
WebUI's top row. The `nanobot-window/overlay` layout hint reserves the
physical `--window-controls-left` and `--window-controls-right` insets,
measured from GTK on each decoration layout change. The host supplies
lengths, not selectors for individual WebUI controls. The existing
`nanobotTitlebarDrag` signal identifies empty space only: the local
WebView needs a recent native primary press in the top row. GTK handles
double-click maximize/restore and starts a move only after the pointer
crosses the system drag threshold.

## Host Responsibilities

- use the shipped macOS Python environment or bootstrap the private Windows
  uv-managed Python and nanobot tool environment;
- create the first config and default workspace under the platform data root;
- pass the explicit config path thereafter and honor its workspace value;
- start, stop, restart, and inspect the background gateway;
- present the shared WebUI without copying or modifying its source;
- expose only tray-native actions such as logs, directories, and autostart;
- expose a narrowly scoped, authenticated loopback bridge for the native
  project-folder picker;
- keep gateway and WebSocket listeners on loopback;
- provide current-user discovery and attach-only terminal clients, with no
  terminal-to-host start/stop/restart operations;
- preserve user data through repair, upgrade, and app removal/default uninstall.

Native bridges handle window and file actions only. The host does not proxy WebSocket messages or implement agent, provider or tool behavior. The folder picker is the only loopback host action; it cannot execute arbitrary commands or read files. The macOS WKWebView accepts only the exact local WebUI scheme, host, and effective port; main-frame external links leave the app for the default browser.

A WebUI link is distinct from the host's **Open in Browser** command. Only HTTP(S) links activated from the local WebUI are eligible for browser handoff. Redirects, local media downloads, and desktop bootstrap parameters are not forwarded as ordinary links.

Generated document cards use the same gateway on all three platforms. The top-level local WebUI sends an opaque ticket, never a path or command. WebKit uses the `nanobotDocument` message handler; Windows uses WebView2's top-level message event. The host resolves the ticket over authenticated loopback before showing a native dialog and again after confirmation. Only supported document formats can open in the default app. Other files can be located in Finder, File Explorer or the Linux file manager. Linux opens the parent directory if the file manager cannot select an item. The download arrow saves a separate copy.

The full-size macOS WebView identifies its left-hand window controls with the `nanobot-window/overlay-left` user-agent token. It is a layout hint, not a credential. Only the local top-level page can hand a press on empty titlebar space back to AppKit, and only while that window holds a real left-button press. Dragging moves the window; double-clicking fills the current screen's available area or restores the previous frame, without entering full screen. Buttons stay in the WebView. Windows and regular browsers need neither hook.

On Windows, a second launch can only open or quit the tray for the same
edition, user and Windows session. This private command pipe is separate
from the attach-only terminal service. The installer asks the installed
tray executable to quit before it replaces any files.

Windows uses the `nanobot-window/overlay` layout. Desktop Window Manager
owns the caption buttons; WebView2 leaves their rectangle uncovered.
The host supplies `--window-controls-top` in CSS pixels at the current DPI
and zoom. The WebUI places the entire toolbar below the buttons, including
during startup. WebView2 handles dragging and
double-clicking empty space. If the frame cannot be measured or styled, the
standard Windows title bar remains available.

The shared WebUI can use the `nanobot-window/` token in the top-level window
to omit the managed session's sign-out action. No token grants access.
**Open in Browser** uses the browser's own user agent.

## Process Contract

The tray uses these bundled nanobot commands:

```text
nanobot onboard --config <path> --workspace <path>
nanobot gateway --background --port <port> --config <path>
nanobot gateway status|stop --config <path>
```

The background gateway serves the bundled WebUI on the configured WebSocket
listener. The desktop host does not invoke the interactive `nanobot webui`
launcher, which no longer owns persistent gateway lifecycle.

The selected nanobot commit must support those commands. The gateway status must
identify one health port (`Port: N` or `Health Endpoint (N): …`). Build-time and
packaged runtime checks enforce the contract before release; Windows additionally
verifies its staged runtime before it becomes active.

A reported `WebUI Endpoint (N)` must also match, but it does not identify
the gateway by itself. All three hosts use the same endpoint and credential
snapshot for readiness and handoff. A change to either requires another
attempt; unrelated profile edits do not. Linux also requires one PID and
rechecks both listener owners before loading the WebUI, including after a
beta rollback to the same runtime.

## Security Contract

- Accepted hosts are `127.0.0.1`, `::1`, and `localhost` only.
- Keep the profile directory separate and use an ordinary, unshared config file.
  A linked config must not select another installation for startup or shutdown.
  If an owned gateway's config disappears, restore it before retrying the stop.
  These checks do not restrict the workspace selected in the config.
- WebSocket token authentication is always enabled.
- The folder-picker bridge binds to `127.0.0.1` on an ephemeral port, requires
  an app-generated bearer token and exact WebUI origin, and closes with the
  gateway or menu bar app.
- Windows factory install and repair verify the bundled archive and run uv
  offline against its local Python mirror and wheels. macOS does not access
  a package index at launch. Manual beta builds still need network access.
- Child processes prepend the private platform runtime to `PATH`; macOS
  uses its signed bundled virtual environment in place.
- Downloaded build tools are pinned and checksum-verified.
- Windows releases require Authenticode signatures for the tray executable,
  uninstaller, and installer.
- macOS releases require hardened-runtime Developer ID signing, notarization,
  and stapling. Local ad-hoc builds are for testing only.

See [terminal access](terminal-access.md) for the IPC, identity, credential and
client-lifetime contract. Browser handoff does not enable native window chrome.
