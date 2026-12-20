from collections.abc import Callable

AUTOMATION_HISTORY_META = "_automation_turn"

# A session's pending (source kind, definition ID) pairs, not individual run IDs.
PendingAutomationLookup = Callable[[str], set[tuple[str, str]]]
