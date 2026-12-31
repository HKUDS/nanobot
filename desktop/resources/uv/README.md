# uv sidecar

The installer expects the Windows uv executables here:

- `uv.exe`
- `uvx.exe`
- `uvw.exe`

Use `scripts/fetch-uv.ps1` to download the release pinned in
`release.json`. The archive SHA256 is mandatory and verified before
extraction. The tray application only invokes this private uv copy and never
uses or updates any uv already installed by the user.
