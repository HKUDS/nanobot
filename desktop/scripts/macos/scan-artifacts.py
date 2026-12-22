"""Scan bundled files without importing or executing their Python bytecode."""

import argparse
import re
from pathlib import Path

# A delimiter alone is a serialization constant, not key material. Require a
# payload too, including legacy encrypted PEM headers. Do not exempt .py/.pyc:
# a real key embedded in source or bytecode must still fail the build. Also
# recognize escaped newlines in Python/JSON string literals and partial keys.
PRIVATE_KEY = re.compile(
    rb"-----BEGIN [A-Z ]*PRIVATE KEY-----[ \t\v\f\r]*\n"
    rb"(?:[A-Za-z-]+:[^\r\n]*\r?\n)*[ \t\r\n\v\f]*"
    rb"(?:[A-Za-z0-9+/=][ \t\r\n\v\f]*){32}"
)


def scan(app: Path, root: str, home: str, is_ci: bool = False) -> None:
    patterns = [rb"github_pat_[A-Za-z0-9_]+", rb"ghp_[A-Za-z0-9]{20,}"]
    for value in (root, "" if is_ci else home):
        if value:
            patterns.append(re.escape(value.encode()))
    bundle = app.resolve()
    for path in app.rglob("*"):
        name = path.name.lower()
        if (name in {".git-credentials", ".env"} or name.startswith(".env.")
                or path.suffix.lower() in {".pfx", ".key", ".p8", ".p12", ".keychain-db"}):
            raise ValueError(f"Forbidden development or credential file in app: {path}")
        if path.is_symlink():
            if path.readlink().is_absolute() or not path.resolve().is_relative_to(bundle):
                raise ValueError(f"Unexpected bundle link: {path}")
            continue  # The internal file is scanned at its own path.
        if not path.is_file():
            continue
        data = path.read_bytes()
        normalized = data.replace(rb"\r\n", b"\n").replace(rb"\n", b"\n")
        if PRIVATE_KEY.search(normalized):
            raise ValueError(f"Private key content matched in {path}")
        for pattern in patterns:
            if re.search(pattern, data):
                raise ValueError(f"Sensitive data matched in {path}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("root")
    parser.add_argument("home")
    parser.add_argument("is_ci", choices=("true", "false"))
    args = parser.parse_args()
    if not args.app.is_dir():
        parser.error("App directory does not exist")
    try:
        scan(args.app, args.root, args.home, args.is_ci == "true")
    except ValueError as error:
        raise SystemExit(str(error)) from None
    print("macOS artifact secret scan succeeded")


if __name__ == "__main__":
    main()
