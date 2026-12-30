from inspect import signature
from typing import Any

import typer

# Typer 0.33 renamed min/max to ge/le. Desktop builds still use Typer 0.29.
_HAS_GE = "ge" in signature(typer.Option).parameters


def option_range(low: int, high: int) -> dict[str, Any]:
    if _HAS_GE:
        return {"ge": low, "le": high}
    return {"min": low, "max": high}


PORT_RANGE = option_range(1, 65535)
