# Runtime inspection

Ask nanobot which model this conversation uses, how large its context window is, or which project folder its tools can access. The context window is the configured capacity; the [WebUI context indicator](./webui.md#activity-and-context-usage) shows current usage.

The `learn_about_runtime` tool is read-only and enabled by default. Disable it with `tools.learnAboutRuntime.enable: false`. To switch the current conversation to a configured model preset, use `/model <preset>`.
