from collections.abc import Callable

AUTOMATION_HISTORY_META = "_automation_turn"

PendingAutomationLookup = Callable[[str], set[tuple[str, str]]]
