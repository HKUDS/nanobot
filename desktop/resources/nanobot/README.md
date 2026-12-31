# Bundled nanobot wheel

The constraints here are reviewed inputs, not the final dependency list.
[`prepare_core.py`](../../scripts/prepare_core.py) checks their hashes and resolves
the selected core for each target. The Windows installer bundles one WebUI wheel
from this directory and `artifacts/win-x64/constraints.txt`. macOS uses the
corresponding target file when it builds the offline runtime.

See [release inputs](../../docs/development.md#release-inputs) for selection and replay.
