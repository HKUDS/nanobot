import os
import shlex
from pathlib import Path
from typing import Iterable

from nanobot.security.sandbox_launcher import resolve_sandbox_launcher


def _normalize_bind_paths(
    paths: Iterable[str],
    *,
    workspace: Path,
) -> list[str]:
    binds: dict[str, None] = {}
    for raw in paths:
        value = str(raw).strip()
        if not value:
            continue
        path = Path(os.path.expandvars(value)).expanduser()
        if not path.is_absolute():
            continue
        resolved_path = path.resolve(strict=False)
        if workspace.is_relative_to(resolved_path):
            continue
        binds[str(resolved_path)] = None
    return list(binds)


def _bwrap(
    command: str,
    ws: Path,
    sandbox_cwd: str,
    *,
    media: Path | None,
    ro_binds: list[str],
    rw_binds: list[str],
) -> list[str]:
    optional = [
        "/bin",
        "/lib",
        "/lib64",
        "/etc/alternatives",
        "/etc/ssl/certs",
        "/etc/pki/tls/certs",
        "/etc/pki/ca-trust",
        "/etc/crypto-policies",
        "/etc/resolv.conf",
        "/etc/ld.so.cache",
    ]

    args = [
        "--new-session", "--die-with-parent", "--setenv", "HOME", str(ws),
        "--ro-bind", "/usr", "/usr",
    ]
    for p in optional:
        args += ["--ro-bind-try", p, p]
    args += [
        "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
        "--tmpfs", str(ws.parent),
        "--dir", str(ws),
        "--bind", str(ws), str(ws),
    ]
    if media is not None:
        args += ["--ro-bind-try", str(media), str(media)]
    for p in ro_binds:
        args += ["--ro-bind-try", p, p]
    for p in rw_binds:
        args += ["--bind-try", p, p]
    args += ["--chdir", sandbox_cwd, "--", "sh", "-c", command]
    return args


_SEATBELT_SYSTEM_READ_SUBPATHS = (
    "/usr",
    "/bin",
    "/sbin",
    "/dev",
    "/System",
    "/Library/Developer/CommandLineTools",
    "/private/etc/ssl",
    "/private/var/db/dyld",
    "/private/var/db/timezone",
)

_SEATBELT_SYSTEM_READ_LITERALS = (
    "/private/etc/hosts",
    "/private/etc/services",
    "/private/etc/protocols",
    "/private/etc/gitconfig",
    "/etc/gitconfig",
    "/private/var/run/resolv.conf",
    "/private/var/select/sh",
    "/private/var/select/developer_dir",
    "/private/var/db/xcode_select_link",
    "/var/select/developer_dir",
    "/var/db/xcode_select_link",
)

# Resolving /private/var stats /private, which a subpath grant on /private/var doesn't cover.
_SEATBELT_TRAVERSABLE_LITERALS = ("/private",)


def _seatbelt_ancestors(*paths: Path) -> list[str]:
    return list(dict.fromkeys(str(ancestor) for path in paths for ancestor in path.parents))


def _seatbelt_is_within(path: Path, root: Path) -> bool:
    if path.is_relative_to(root):
        return True
    for ancestor in (path, *path.parents):
        try:
            if ancestor.samefile(root):
                return True
        except OSError:
            continue
    return False


def _sbpl_quote(path: str) -> str:
    escaped = path.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _seatbelt(
    command: str,
    ws: Path,
    sandbox_cwd: str,
    *,
    media: Path | None,
    ro_binds: list[str],
    rw_binds: list[str],
) -> list[str]:
    def subpaths(paths: Iterable[str]) -> str:
        return " ".join(f"(subpath {_sbpl_quote(p)})" for p in paths)

    rules = [
        "(version 1)",
        "(deny default)",
        "(allow process*)",
        "(allow sysctl-read)",
        "(allow mach*)",
        "(allow ipc*)",
        "(allow network*)",
        # macOS sh can abort at startup if it can't read the root directory.
        '(allow file-read* (literal "/"))',
        f"(allow file-read* {subpaths(_SEATBELT_SYSTEM_READ_SUBPATHS)})",
        "(allow file-read* "
        + " ".join(f"(literal {_sbpl_quote(p)})" for p in _SEATBELT_SYSTEM_READ_LITERALS)
        + ")",
        '(allow file-write* (literal "/dev/null") (literal "/dev/zero"))',
    ]

    # Seatbelt's last matching rule wins per operation. Denying the parent last hides the workspace.
    parent = ws.parent
    if parent != ws and str(parent) != "/":
        rules.append(f"(deny file-read* file-write* (subpath {_sbpl_quote(str(parent))}))")

    media_roots = [media] if media is not None else []
    traversable = _seatbelt_ancestors(
        ws, *media_roots, *(Path(p) for p in ro_binds), *(Path(p) for p in rw_binds),
        *(Path(p) for p in _SEATBELT_SYSTEM_READ_SUBPATHS),
        *(Path(p) for p in _SEATBELT_SYSTEM_READ_LITERALS),
    )
    literals = [
        *(p for p in _SEATBELT_TRAVERSABLE_LITERALS if p not in traversable),
        *traversable,
    ]
    rules.append(
        "(allow file-read-metadata "
        + " ".join(f"(literal {_sbpl_quote(p)})" for p in literals)
        + ")"
    )

    rules.append(f"(allow file-read* file-write* (subpath {_sbpl_quote(str(ws))}))")
    if media is not None:
        rules.append(f"(allow file-read* (subpath {_sbpl_quote(str(media))}))")
        rules.append(f"(deny file-write* (subpath {_sbpl_quote(str(media))}))")

    for p in ro_binds:
        rules.append(f"(allow file-read* (subpath {_sbpl_quote(p)}))")
        # A read grant doesn't revoke write access inherited from the workspace.
        rules.append(f"(deny file-write* (subpath {_sbpl_quote(p)}))")
    for p in rw_binds:
        rules.append(f"(allow file-read* file-write* (subpath {_sbpl_quote(p)}))")

    writable_roots = [Path(p) for p in rw_binds]
    protected_roots = [
        root for root in (*media_roots, *(Path(p) for p in ro_binds))
        if not any(_seatbelt_is_within(root, writable) for writable in writable_roots)
    ]
    ancestors = _seatbelt_ancestors(*protected_roots)
    if ancestors:
        rules.append(
            "(deny file-write-unlink "
            + " ".join(f"(literal {_sbpl_quote(p)})" for p in ancestors)
            + ")"
        )

    return [
        "-p",
        "\n".join(rules),
        "/usr/bin/env",
        f"HOME={ws}",
        f"TMPDIR={ws}",
        "sh",
        "-c",
        # With `cd ... && a; b`, a failed cd still runs b in the wrong directory.
        f"cd {shlex.quote(sandbox_cwd)} || exit\n{command}",
    ]


_BACKENDS = {"bwrap": _bwrap, "seatbelt": _seatbelt}


def build_sandbox_argv(
    sandbox: str,
    command: str,
    workspace: str,
    cwd: str,
    *,
    launcher: str = "",
    sandbox_ro_binds: Iterable[str] | None = None,
    sandbox_rw_binds: Iterable[str] | None = None,
    media_root: Path | None = None,
) -> list[str]:
    backend = _BACKENDS.get(sandbox)
    if backend is None:
        raise ValueError(f"Unknown sandbox backend {sandbox!r}. Available: {list(_BACKENDS)}")
    ws = Path(workspace).resolve()
    media = media_root.resolve() if media_root is not None else None
    requested_cwd = Path(cwd).resolve()
    sandbox_cwd = str(requested_cwd if requested_cwd.is_relative_to(ws) else ws)

    rw_binds = tuple(sandbox_rw_binds or ())
    args = backend(
        command, ws, sandbox_cwd, media=media,
        ro_binds=_normalize_bind_paths(sandbox_ro_binds or (), workspace=ws),
        rw_binds=_normalize_bind_paths(rw_binds, workspace=ws),
    )
    executable = resolve_sandbox_launcher(
        sandbox, launcher, writable_roots=(Path(workspace), *map(Path, rw_binds)),
    )
    return [executable, *args]
