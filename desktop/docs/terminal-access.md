# Desktop terminal access

## Attach-only clients

Desktop keeps its private runtime, config, workspace and gateway. Use **Open in
Browser** in the app to access its WebUI in a browser. Desktop does not install a
shell command or modify PATH. An independently installed, compatible `nanobot`
CLI can choose the running Desktop target and use its own TUI against the same
gateway. Older engines without a compatible handshake remain WebUI-only.

## Remove an old Desktop shortcut

Earlier builds could create `~/.local/bin/nanobot` on macOS or
`<install directory>\commands\nanobot.cmd` on Windows. Existing shortcuts still
open the running gateway in the browser. No new ones can be installed.

When an old receipt is present, choose **Advanced → Remove Old Terminal
Shortcut**. Only a shortcut matching its Desktop receipt is removed; replaced
CLI commands, edited files, links, and PATH are preserved. Windows uninstall
uses the same check. On macOS, remove the shortcut before moving the app to Trash.
The native executable still accepts `--remove-terminal-command` without other
options for legacy cleanup.

A crashed app can leave discovery files. They do not count as a running backend
without a successful authenticated local connection; a failure never launches a
replacement gateway.

## Desktop discovery protocol v1

Test both the [CLI client](https://github.com/HKUDS/nanobot/blob/main/nanobot/cli/desktop_target.py) and the
native host before release, including on Windows.

Discovery locations:

* macOS: `~/Library/Application Support/Nanobot/terminal/instance-v1.json`
* Windows: `%LOCALAPPDATA%\Nanobot\terminal\instance-v1.json`

Preview overrides are isolated: `NANOBOT_DESKTOP_ROOT/terminal` on macOS and
`NANOBOT_DESKTOP_DATA_DIR/terminal` on Windows. They do not overwrite the installed
app's default descriptor.

Descriptor (illustrative path/ID; no credentials):

```json
{"schemaVersion":1,"instanceId":"0b47107a-cd31-4711-b1ca-3b53dcedf90a","transport":"unix","address":"/Users/example/Library/Application Support/Nanobot/terminal/connect-v1.sock"}
```

Windows uses `transport: "namedPipe"` and address
`nanobot-desktop-v1-<instanceId>`, without a server/path prefix. The ID changes on
host startup. An exclusive owner lock prevents another host replacing discovery.
Graceful Quit withdraws only the current host's descriptor. A new host can replace
stale discovery under that lock.

### Transport and authentication

* macOS: directory `0700`, descriptor/socket `0600`. Reject links, wrong owners,
  non-private descriptors, unknown versions/transports and unexpected paths.
  Both ends verify `getpeereid` equals the effective UID. Overlong socket paths
  fail explicitly.
* Windows: private directory ACL; `PipeOptions.CurrentUserOnly` at both ends.
  Connect to `.` only and verify the pipe-name/instance-ID relationship. This is
  a per-user non-elevated application, not a cross-user/elevation bridge.
* One UTF-8 JSON object per line, at most 8192 bytes, with bounded request time.
  No browser-origin HTTP control interface or TCP port scan.
* Discovery contains no credentials, config paths, executables or runtime commands.
  Bootstrap data travels over current-user IPC. The client never prints URLs or
  passes credentials as arguments to the engine/launcher. Windows browser opening
  sends the URL over anonymous stdin to the private engine's isolated
  `windows_browser.py --serve` helper. The OS/browser receives only a current-user
  ACL-protected redirect-file path, never the bootstrap URL as a process argument.
  The same handoff covers tray browser actions and WebView external/new-window links.
  The existing WebUI URL-fragment bootstrap remains unchanged; short-lived browser
  credentials are handled by the gateway.

Request:

```json
{"schemaVersion":1,"instanceId":"<from descriptor>","operation":"status"}
```

Only `status`, `webui`, and `tui` are accepted. Unknown operations, wrong identities and
malformed messages close the connection without invoking the host handler. There
is no start/stop/restart, arbitrary-command or config-write operation.

Reply:

```json
{"schemaVersion":1,"instanceId":"<same id>","state":"ready","capabilities":["webui"]}
```

`webui` repeats readiness validation and can additionally return `webuiUrl` over
the protected channel. Status does not include bootstrap data. Busy/start/repair/
update transitions return `busy`; an absent/unhealthy owned gateway returns
`unavailable`. A generation check rejects results when a host operation starts
during the probe. Revalidate identity and capability after target selection and
validate loopback URLs before opening. Do not cache readiness across invocations.

Readiness first checks the private gateway status/configured port and health.
For `status`/`tui`, the host also probes terminal protocol compatibility using its
private bootstrap secret, without redirects or HTTP proxies. A status probe uses
`/webui/terminal`, which returns only `protocolVersion` and a per-gateway `gatewayId`
and allocates no credentials. On both hosts, capability `tui` depends on this handshake, not on a local client executable. The independently installed client checks its compiled TUI's protocol
before launch; an old/missing client fails closed. WebUI-only launches keep their
existing path without an extra terminal probe.

### TUI credential handoff

`tui` revalidates readiness and returns an optional `tui` object:

```json
{"protocolVersion":1,"gatewayId":"<gateway UUID>","apiUrl":"http://127.0.0.1:8765","wsUrl":"ws://127.0.0.1:8765/ws","wsToken":"<short-lived>","apiToken":"<short-lived>"}
```

The static bootstrap secret remains inside Desktop. The TUI receives short-lived
tokens through captured anonymous IPC (pipe, or Bun's unnamed Unix socket pair),
never argv, environment variables, a temporary file, or console output. Its trusted
resolver is the compatible CLI installation's Python executable with `-I -S` and its
resolver module, not an executable supplied by the discovery descriptor. Every
refresh re-discovers and authenticates the same Desktop ID and gateway ID. API and
WS endpoints must share a literal loopback origin. WS protocol/identity checks run
before the first mutation; replacement gateways and unknown protocols fail closed.

On both platforms the external client attaches to Desktop's gateway without loading the CLI's config or calling gateway lifecycle commands. Normal Desktop use needs neither Bun nor a remote TUI download. Full native Windows acceptance remains a release gate.

## Legacy launcher behavior

| Invocation | Result |
| --- | --- |
| `--help` / `--version` | Local information; no discovery or backend actions. |
| Interactive `nanobot`, Desktop-managed launcher | Use a separately installed CLI for terminal chat; exit 4. |
| Interactive `nanobot webui`, Desktop ready | Open Desktop's browser UI; exit 0. |
| Python options / gateway commands | Unsupported; exit 2 without forwarding. |
| Redirected stdin/stdout or shell completion | No selection, connection or browser launch; exit 2. |

Client exit cannot stop Desktop through this interface. Disconnect never permits
automatic startup, target fallback, or replaying an uncertain task.

## Local verification

```sh
bash scripts/macos/test-independence.sh
# Build a macOS app first (or set NANOBOT_TEST_APP):
bash scripts/macos/test-terminal-command.sh
# Build ../tui/ first. This starts test-owned processes and synthetic config:
NANOBOT_SOURCE=/path/to/nanobot NANOBOT_TEST_PYTHON=/path/to/test/python bash scripts/macos/test-terminal-interop.sh
```

With a local .NET SDK (short TMPDIR avoids .NET's macOS test-only pipe path limit):

```sh
TMPDIR=/tmp dotnet run --project tests/NanobotTrayCoreTests/NanobotTrayCoreTests.csproj
dotnet build windows/NanobotTray.csproj
```

Tests use temporary files/endpoints; they do not install global commands or touch
real Desktop/Python data. Windows console attachment, batch argument/exit behavior,
ACLs, PATH setup and NSIS uninstall still need native Windows smoke verification.
Linux terminal attachment is out of scope. No GitHub Actions are required.

### Protected Windows browser handoff

The helper uses the active private uv tool environment's
`tools/nanobot-ai/Scripts/python.exe` and
`tools/nanobot-ai/Lib/site-packages/nanobot/cli/windows_browser.py`, with `-I -S`.
Runtime paths and environment come from one layout snapshot; no system Python,
`BROWSER` override or full engine CLI is used. URLs use bounded UTF-8 stdin with
LF (not CRLF), and the host waits at most ten seconds for a one-byte acknowledgement.
Missing runtime/helper, invalid input, EOF, timeout and cancellation fail closed,
without URL/stderr/inner-exception logging or raw-URL fallback.

After acknowledgement the helper owns the private file for 120 seconds, independent
of the terminal client's lifetime. A failed exchange terminates only that helper,
not the user's browser. If forced termination prevents file deletion, a later
helper launch removes stale private files after 600 seconds.

Portable regression coverage executes test-owned child processes for the actual
C# pipe exchange (success, HTTP(S)/IPv6/encoded fragments, exact bytes, blocked
write/read, cancellation, bad/absent acknowledgement, stderr suppression, missing
runtime and independent cleanup lifetime). Source guards cover all three native
browser entry points; these are not a substitute for Windows UI acceptance.

Before release, verify on Windows with the installed private runtime: terminal
`nanobot webui`, tray **Open in Browser**, an external HTTPS link and a same-origin
new-window link. Confirm normal bootstrap, no URL credentials in process arguments
or logs, current-user-only redirect ACLs, browser-association behavior, successful
opening after the terminal exits and eventual cleanup. Run the portable core tests
there too, especially blocked-pipe cancellation. Native Windows verification remains
pending; macOS results do not establish those platform guarantees.
