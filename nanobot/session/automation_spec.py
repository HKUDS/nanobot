from collections.abc import Callable

AUTOMATION_HISTORY_META = "_automation_turn"

PendingAutomationLookup = Callable[[str], set[tuple[str, str]]]


def is_no_notify(reply: object) -> bool:
    return isinstance(reply, str) and reply.strip() == "NO_NOTIFY"
