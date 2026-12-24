Keep execution and policy in the Python gateway. For a fix, reproduce the user-visible failure in the closest existing test; change the owner rather than adding a fallback to a client. If the owning code or tests are unclear, use the [navigation index](.agent/navigation.md).

Keep `docs/` for users and agents helping them use nanobot. Preserve project decisions and non-obvious failure modes, not walkthroughs of the implementation.

Avoid unrelated formatting churn. Do not run `ruff format`.

## Extensions

- If a channel, tool, skill or MCP server can own a feature, keep it out of the agent loop.
- Channels and providers may repeat retry, media or message handling logic. Do not introduce a shared helper or base class solely to remove that duplication.
- Keep each channel's setup, WebUI, translations and channel-specific tests in its package. Declare channel-only dependencies in `ChannelPlugin.dependencies`, not the root `pyproject.toml`. No per-channel branches in shared settings UI.
- Type first-party services and callbacks where they are stored or passed. Do not pass them as `Any` and recover their types with casts in consumers.

## WebUI

- Support same-version hosts. Do not reject a connection or add a legacy fallback solely because package versions differ. Check the protocol and required capabilities.
- Keep shared client contracts independent of UI code. Remote hosts supply data, never replacement HTML, JavaScript or CSS for the local client.
- Use the [shared toasts](app/src/lib/state/toast.svelte.ts) (`toastStore`, and [`attempt`](app/src/lib/utils/attempt.ts) around an action) for transient, blocking, disconnection or recoverable errors and action notices. No custom banners or floating bars. Keep single-field validation beside the input and multi-step guidance in `Dialog`.
- Copy-only changes replace existing strings. Do not add keys, reveal hidden help or rewrite model prompts. Unless explicitly scoped to fewer languages, cover all [supported locales](app/project.inlang/settings.json), including channel-owned translations. English fallback does not count.
- In Chinese, aim for 2–4 characters for feature names and at most 20 for introductory descriptions. Preserve technical names, units and limits. Do not apply these targets to other languages.
- Follow the [product icon rules](ICONS.md). Keep reading-size preferences independent of navigation and control sizes.

## CI and releases

- Keep routine CI on standard GitHub-hosted Linux and Windows runners within the free tier. Flag exceptions in the PR description.
- Stable publication is manual. Scheduled Preview preparation is opt-in and does not authorize publication. Publish only the approved candidate bytes. Never reuse a version for changed files.
- Ship matching Python, WebUI and native TUI versions. Never publish the intermediate universal wheel. TUI bundles must include notices, licenses, application source, a written source offer, relinking instructions and checksums.
