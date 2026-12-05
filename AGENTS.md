Keep execution and policy in the Python gateway. For a fix, reproduce the user-visible failure in the closest existing test; change the owner rather than adding a fallback to a client. Support same-version hosts; do not add legacy fallbacks solely to support version skew.

If the owning code or tests are unclear, use the [navigation index](.agent/navigation.md).

Avoid unrelated formatting churn. Do not run `ruff format`.
