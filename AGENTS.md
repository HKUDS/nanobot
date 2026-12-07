Keep execution and policy in the Python gateway. For a fix, reproduce the user-visible failure in the closest existing test; change the owner rather than adding a fallback to a client. Support same-version hosts; do not add legacy fallbacks solely to support version skew.

In the WebUI, present transient, blocking, disconnection, or recoverable errors and action notices through the shared Toast primitives (`useToast`, `useToastAttempt`, `PersistentToast`) in `webui/src/components/ui/toast.tsx` rather than custom inline banners or floating bars; keep single-field form validation inline next to the input.

If the owning code or tests are unclear, use the [navigation index](.agent/navigation.md).

Avoid unrelated formatting churn. Do not run `ruff format`.
