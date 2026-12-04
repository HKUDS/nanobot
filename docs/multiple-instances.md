# Multiple Instances

Run separate nanobot instances whenever you want completely independent settings, chat bots, and long-term memory—for example, separating personal and work agents or isolating different clients.

> [!NOTE]
> Starting a new topic or picking a different project folder inside one instance does **not** separate long-term memory. Use separate instances when data must not mix.
>
> Separate instances separate nanobot data, not OS permissions. For mutually untrusted users, run them under separate OS accounts or containers and configure [tool restrictions](./configuration.md#security).

## Quick Start

Choose a home directory for each independent bot. A home is an instance directory, not a Git worktree. Because `--home` takes a filesystem path (relative paths depend on your current working directory), use a stable path such as `~/.nanobot-work` and place `--home` before the command:

```bash
nanobot --home ~/.nanobot-personal webui
nanobot --home ~/.nanobot-work webui
```

The first launch offers to set up that home. Run the same command again to open its running WebUI. Each gateway chooses its own available addresses, so you can start the second command in another terminal without changing the first bot. Use the same home for management:

```bash
nanobot --home ~/.nanobot-work gateway status
nanobot --home ~/.nanobot-work gateway logs
nanobot --home ~/.nanobot-work gateway stop
```

For a fixed address, add `webui --port 8766` or `webui --gateway-port 18791`. Each flag pins only its listener for that launch without rewriting `config.json`. If that port is busy the command fails rather than opening another bot. Without these flags, the gateway tries the configured ports first. If one is busy, its address can change after a restart; run the same `--home` command to open it again. Other chat channels still need their own credentials and, where applicable, ports.

## Where Each Instance Stores Data

| Data | Location |
|---|---|
| Config | `<home>/config.json` (or explicit `--config`) |
| Workspace (memory, skills, automations) | `<home>/workspace/` by default (or explicit `--workspace`) |
| Default session store, media, logs, and CLI history | Inside `<home>/` |

Verify which paths an instance will use at any time with:

```bash
nanobot --home ~/.nanobot-work status
```

With `--home`, `--workspace` chooses where the agent works (including an existing Git worktree); `--config` chooses which settings it reads. Neither creates another gateway. Specify these paths once:

```bash
nanobot --home ~/.nanobot-work webui --config ./settings/work.json --workspace ./my-project
nanobot --home ~/.nanobot-work gateway stop
nanobot --home ~/.nanobot-work webui
```

The last command uses the same settings and project, even after a full stop. To change just one path, stop the gateway and pass the new `--config` or `--workspace` on the next launch. The other path stays as it was. If a remembered config has moved, pass its new location instead of setting up a new bot. To forget both overrides, stop the gateway and remove `<home>/gateway-selectors.json`; this does not delete the config or workspace. To run both configurations at once, give them separate homes and separate writable data.

### Upgrading a home with custom paths

Before upgrading, stop the old gateway with its original command or service manager. The new version does not look for gateways launched under the old naming scheme. Starting it while the old gateway is still running can leave two processes writing to the same data.

A home that used its own `config.json` and default workspace keeps its data in place. If you previously combined `--home` with a config **outside** the home, the old version stored instance data beside that config. Back up both directories while stopped. To keep that data, copy the required stores (including the complete session database and channel state) into the home before starting. Do not overwrite an existing store, copy running-process files from `run/`, or move a shared store out from under another bot. The config and custom workspace can stay where they are. There is no automatic data move.

### Existing scripts without `--home`

Commands that select an instance using `--config` and `--workspace` without `--home` (or the default `~/.nanobot` without `--home`) keep the previous behavior: repeat those selectors for management commands and assign distinct ports yourself. If you run the default `~/.nanobot` instance alongside other homes and want automatic port selection for it too, pass `--home ~/.nanobot`:

```bash
nanobot onboard --config ~/bots/work/config.json --workspace ~/work-agent
nanobot webui --config ~/bots/work/config.json --port 8766 --gateway-port 18791
```

Keep each instance's config file in its own directory and outside its workspace so sessions and runtime files stay cleanly separated.

## Health Check

Each gateway exposes `GET /health` on `127.0.0.1:<gateway-port>` (`18790` by default), returning HTTP `200` when the gateway and WebSocket channel are ready (or `503` if WebSocket is enabled but not ready). See [CLI Reference: Gateway](./cli-reference.md#gateway) for service management commands.
