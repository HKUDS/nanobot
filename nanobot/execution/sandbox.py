import os
import shlex
from pathlib import Path
from typing import Iterable

from nanobot.config.paths import get_media_dir
from nanobot.security.sandbox_launcher import resolve_sandbox_launcher


def _normalize_bind_paths(paths: Iterable[str], *, workspace: Path) -> list[str]:
    binds: dict[str, None] = {}
    for raw in paths:
        if not (value := str(raw).strip()):
            continue
        path = Path(os.path.expandvars(value)).expanduser()
        if not path.is_absolute():
            continue
        resolved_path = path.resolve(strict=False)
        if workspace.is_relative_to(resolved_path):
            continue
        binds[str(resolved_path)] = None
    return list(binds)
_SEATBELT_SYSTEM_READ_SUBPATHS = ("/usr", "/bin", "/sbin", "/dev", "/System", "/Library/Developer/CommandLineTools",
    "/private/etc/ssl", "/private/var/db/dyld", "/private/var/db/timezone")
_SEATBELT_SYSTEM_READ_LITERALS = ("/private/etc/hosts", "/private/etc/services", "/private/etc/protocols",
    "/private/etc/gitconfig", "/etc/gitconfig", "/private/var/run/resolv.conf", "/private/var/select/sh",
    "/private/var/select/developer_dir", "/private/var/db/xcode_select_link", "/var/select/developer_dir",
    "/var/db/xcode_select_link")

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

def _sbpl_quote(path: str) -> str: return '"' + path.replace("\\", "\\\\").replace('"', '\\"') + '"'

def build_sandbox_argv(sandbox: str, command: str, workspace: str, cwd: str, *, launcher: str = "",
    sandbox_ro_binds: Iterable[str] | None = None, sandbox_rw_binds: Iterable[str] | None = None) -> list[str]:
    if sandbox not in ("bwrap", "seatbelt"):
        raise ValueError(f"Unknown sandbox backend {sandbox!r}. Available: ['bwrap', 'seatbelt']")
    ws, media, requested_cwd = Path(workspace).resolve(), get_media_dir().resolve(), Path(cwd).resolve()
    sandbox_cwd = str(requested_cwd if requested_cwd.is_relative_to(ws) else ws)
    rw_raw = tuple(sandbox_rw_binds or ())
    ro_binds = _normalize_bind_paths(sandbox_ro_binds or (), workspace=ws)
    rw_binds = _normalize_bind_paths(rw_raw, workspace=ws)
    if sandbox == "bwrap":
        optional = ("/bin", "/lib", "/lib64", "/etc/alternatives", "/etc/ssl/certs", "/etc/pki/tls/certs",
            "/etc/pki/ca-trust", "/etc/crypto-policies", "/etc/resolv.conf", "/etc/ld.so.cache")
        args = ["--new-session", "--die-with-parent", "--setenv", "HOME", str(ws), "--ro-bind", "/usr", "/usr",
            *(item for p in optional for item in ("--ro-bind-try", p, p)), "--proc", "/proc", "--dev", "/dev",
            "--tmpfs", "/tmp", "--tmpfs", str(ws.parent), "--dir", str(ws), "--bind", str(ws), str(ws),
            "--ro-bind-try", str(media), str(media), *(item for p in ro_binds for item in ("--ro-bind-try", p, p)),
            *(item for p in rw_binds for item in ("--bind-try", p, p)), "--chdir", sandbox_cwd, "--", "sh", "-c",
            command]
    else:
        subpaths = " ".join(f"(subpath {_sbpl_quote(p)})" for p in _SEATBELT_SYSTEM_READ_SUBPATHS)
        sys_literals = " ".join(f"(literal {_sbpl_quote(p)})" for p in _SEATBELT_SYSTEM_READ_LITERALS)
        rules = ["(version 1)", "(deny default)", "(allow process*)", "(allow sysctl-read)",
            "(allow mach*)", "(allow ipc*)", "(allow network*)",
            # macOS sh can abort at startup if it can't read the root directory.
            '(allow file-read* (literal "/"))',
            f"(allow file-read* {subpaths})", f"(allow file-read* {sys_literals})",
            '(allow file-write* (literal "/dev/null") (literal "/dev/zero"))']
        # Seatbelt's last matching rule wins per operation. Denying the parent last hides the workspace.
        if (parent := ws.parent) != ws and str(parent) != "/":
            rules.append(f"(deny file-read* file-write* (subpath {_sbpl_quote(str(parent))}))")
        traversable = _seatbelt_ancestors(ws, media, *(Path(p) for p in (*ro_binds, *rw_binds,
            *_SEATBELT_SYSTEM_READ_SUBPATHS, *_SEATBELT_SYSTEM_READ_LITERALS)))
        literals = [*(p for p in _SEATBELT_TRAVERSABLE_LITERALS if p not in traversable), *traversable]
        rules.extend(["(allow file-read-metadata " + " ".join(f"(literal {_sbpl_quote(p)})" for p in literals) + ")",
            f"(allow file-read* file-write* (subpath {_sbpl_quote(str(ws))}))",
            f"(allow file-read* (subpath {_sbpl_quote(str(media))}))",
            f"(deny file-write* (subpath {_sbpl_quote(str(media))}))"])
        for p in ro_binds:
            # A read grant doesn't revoke write access inherited from the workspace.
            rules.extend([f"(allow file-read* (subpath {_sbpl_quote(p)}))", f"(deny file-write* (subpath {_sbpl_quote(p)}))"])
        rules.extend(f"(allow file-read* file-write* (subpath {_sbpl_quote(p)}))" for p in rw_binds)
        writable_roots = [Path(p) for p in rw_binds]
        protected_roots = [r for r in (media, *(Path(p) for p in ro_binds))
            if not any(_seatbelt_is_within(r, w) for w in writable_roots)]
        if ancestors := _seatbelt_ancestors(*protected_roots):
            rules.append("(deny file-write-unlink " + " ".join(f"(literal {_sbpl_quote(p)})" for p in ancestors) + ")")
        # With `cd ... && a; b`, a failed cd still runs b in the wrong directory.
        args = ["-p", "\n".join(rules), "/usr/bin/env", f"HOME={ws}", f"TMPDIR={ws}",
            "sh", "-c", f"cd {shlex.quote(sandbox_cwd)} || exit\n{command}"]
    return [resolve_sandbox_launcher(sandbox, launcher, writable_roots=(Path(workspace), *map(Path, rw_raw))), *args]
