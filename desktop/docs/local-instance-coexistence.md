# Desktop and Python installations

Desktop uses its own runtime, config, workspace, and state. Installing or
starting it does not replace a Python-installed `nanobot`, edit `PATH`, import
data automatically, or connect to a Python-owned gateway.

In the desktop window, **Settings → System → Local data** can copy chats or model
settings (including API keys) from a trusted local profile. Import does not
switch gateways or change the source profile.

## Current safety boundaries

- Start, health checks, browser/window URLs, and stop operations use Desktop's
  explicit private config; old external-selection fields in development state
  are ignored.
- A running owned gateway is reused only when its status matches the configured
  gateway port. Readiness checks are still required.
- TCP bind probes detect occupied ports, including non-HTTP listeners. A conflict
  fails with guidance to change Desktop's ports; it never connects to or stops
  another service, and no port/config selection is silently rewritten.
- On macOS and Windows, closing the window keeps the private gateway running.
  On Linux, closing the window quits that edition and stops its gateway.
  See the [host contract](host-contract.md).

Bind probes do not reserve a port through process launch. The gateway remains
responsible for its final bind and per-instance lifecycle lock.

## Terminal access

On macOS and Windows, Desktop provides [private discovery](terminal-access.md)
for browser handoff and TUI attachment. The separately installed Python CLI
owns the instance picker and TUI. Desktop does not install a shell command.
Terminal clients may attach but must not start, restart, or stop Desktop.
The Linux source build uses its own XDG profile and has no terminal attachment.

## Local verification

Run `bash scripts/macos/test-independence.sh` to compile the actual macOS
gateway modules and exercise status identity, non-HTTP port conflicts, private
URLs, and stop ownership using temporary fixtures, without XCTest or the user's
configuration.

Run `TMPDIR=/tmp dotnet run --project tests/NanobotTrayCoreTests/NanobotTrayCoreTests.csproj`
for the Windows core harness, including native-window navigation tests and
independent-gateway regressions. Native Windows UI still needs a Windows machine.
