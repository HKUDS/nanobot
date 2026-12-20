import os

enabled = True


def requested() -> bool:
    return enabled and bool(os.environ.get("LANGFUSE_SECRET_KEY"))
