# Working on desktop

- Run desktop commands from this directory. See [development](docs/development.md) for
  host ownership, local builds and platform checks.
- Keep execution policy and agent behavior in Python, shared UI in `webui/`.
  Use the native host only for OS integration and lifecycle.
- Keep one implementation per platform. A channel changes branding, installation
  identity and the availability of the beta updater, not the host architecture.
- Reproduce failures at the owning boundary. Exercise both channels when
  identity, packaging or runtime selection changes. Never use a daily profile
  for destructive install, repair or rollback tests.
