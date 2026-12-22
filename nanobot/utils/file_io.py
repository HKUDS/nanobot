import os
import stat
import uuid
from contextlib import suppress
from pathlib import Path


def ensure_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


def write_bytes_unique(directory: Path, filename: str, data: bytes) -> Path:
    """Create a file, numbering collisions without racing other writers."""
    base = Path(filename)
    if not filename or filename == ".." or base.name != filename:
        raise ValueError("Expected a single filename")

    path = directory / base
    index = 0
    while True:
        try:
            # On Windows, "xb" can create the target of a dangling symlink.
            if os.name == "nt" and path.is_symlink():
                raise FileExistsError(path)
            output = path.open("xb")
            break
        except FileExistsError:
            index += 1
            path = directory / f"{base.stem}_{index}{base.suffix}"

    try:
        with output:
            output.write(data)
    except OSError:
        with suppress(OSError):
            path.unlink()
        raise
    return path


def write_text_atomic(path: Path, content: str) -> None:
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    existing_mode: int | None = None
    with suppress(OSError):
        existing_mode = stat.S_IMODE(path.stat().st_mode)
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            if existing_mode is not None:
                os.chmod(tmp, existing_mode)
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        tmp.replace(path)
        with suppress(OSError, NotImplementedError):
            dfd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
