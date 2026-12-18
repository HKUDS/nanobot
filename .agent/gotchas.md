# Common Gotchas

## Channel checks

Use the [strict type checking setup](../CONTRIBUTING.md#strict-type-checking) so `uv` does not prune channel dependencies. When changing a channel UI, check its package's `webui/` and `tests/` directories, not just the top-level WebUI and test suites.

## Config `${VAR}` References

Config `${VAR}` references are not shell-like default-value syntax. See the [config load error cases](../tests/config/test_config_load_errors.py) before changing recovery behavior.

## Windows Compatibility

`ExecTool` defaults to PowerShell on Windows; pass `shell="cmd"` for cmd.exe built-ins or syntax.

## Prompt Templates

The root `AGENTS.md` guides repository contributors; `nanobot/templates/AGENTS.md` is a workspace default. The [context builder](../nanobot/agent/context.py) skips unchanged bundled `AGENTS.md` and `USER.md` defaults; it does not walk ancestor directories for instructions.

Memory and session history become prompt inputs on replay. Bound and sanitize local media paths, tool-call echoes, and fallback dumps before persisting them so the model does not learn to repeat them.

## Persistence and durability

When rewriting `memory/history.jsonl`, preserve atomic replacement rather than truncating the live journal in place. For live conversation history, mutate through `SessionState` to preserve transaction boundaries and stale-generation checks; `SessionManager.save()` is for offline snapshots. See the [session durability tests](../tests/session/test_session_fsync.py).

## Fast local checks

To select affected tests before running a full suite, query [`scripts/ci_impact.py`](../scripts/ci_impact.py) (`python scripts/ci_impact.py --event pull_request --changed <paths...>`) for Python or [`webui/scripts/ci-impact.mjs`](../webui/scripts/ci-impact.mjs) (`bun webui/scripts/ci-impact.mjs --changed-file <path>`) for WebUI. Run `python -m scripts.check_import_boundaries`, `ruff check --config scripts/tool-http-ruff.toml nanobot/agent/tools`, or `bun run check:imports` (from `webui/` or `tui/`) when changing imports or tool HTTP calls.
