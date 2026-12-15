import shlex
from pathlib import Path

import pytest

from nanobot.execution.sandbox import _sbpl_quote, _seatbelt_is_within, build_sandbox_argv


@pytest.fixture(autouse=True)
def portable_launcher(monkeypatch):
    # Test backend arguments on all platforms without installing either launcher.
    def resolve(backend, *_args, **_kwargs):
        return "bwrap" if backend == "bwrap" else "/usr/bin/sandbox-exec"

    monkeypatch.setattr("nanobot.execution.sandbox.resolve_sandbox_launcher", resolve)


class TestBwrapBackend:
    def test_core_layout_mounts_and_ordering(self, tmp_path):
        ws = tmp_path / "project"
        ws_str = str(ws)
        tokens = build_sandbox_argv("bwrap", "echo hi", ws_str, ws_str)

        # Basic launcher flags and wrapped command.
        assert tokens[0] == "bwrap"
        assert "--new-session" in tokens
        assert "--die-with-parent" in tokens
        assert "--ro-bind" in tokens
        assert "--proc" in tokens
        assert "--dev" in tokens
        assert "--tmpfs" in tokens
        sep = tokens.index("--")
        assert tokens[sep + 1:] == ["sh", "-c", "echo hi"]

        # Workspace is bind-mounted RW and HOME points to workspace.
        bind_idx = [i for i, t in enumerate(tokens) if t == "--bind"]
        assert any(tokens[i + 1] == ws_str and tokens[i + 2] == ws_str for i in bind_idx)
        setenv_idx = [i for i, t in enumerate(tokens) if t == "--setenv"]
        assert any(tokens[i + 1] == "HOME" and tokens[i + 2] == ws_str for i in setenv_idx)

        # Parent dir is masked with tmpfs, and /tmp is mounted as writable tmpfs (#1948).
        tmpfs_targets = {tokens[i + 1] for i, t in enumerate(tokens) if t == "--tmpfs"}
        assert str(ws.parent) in tmpfs_targets
        assert "/tmp" in tmpfs_targets

        # Parent mask precedes workspace dir creation, bind mount, and chdir.
        parent_mask = next(
            i for i, t in enumerate(tokens)
            if t == "--tmpfs" and tokens[i + 1] == str(ws.parent)
        )
        workspace_dir = next(
            i for i, t in enumerate(tokens)
            if t == "--dir" and tokens[i + 1] == ws_str
        )
        workspace_bind = next(
            i for i, t in enumerate(tokens)
            if t == "--bind" and tokens[i + 1] == ws_str and tokens[i + 2] == ws_str
        )
        chdir = tokens.index("--chdir")
        assert parent_mask < workspace_dir < workspace_bind < chdir

        # System dirs are ro-bound and optional dirs use ro-bind-try.
        ro_targets = {tokens[i + 1] for i, t in enumerate(tokens) if t == "--ro-bind"}
        assert "/usr" in ro_targets
        try_targets = {tokens[i + 1] for i, t in enumerate(tokens) if t == "--ro-bind-try"}
        assert "/bin" in try_targets
        assert "/etc/ssl/certs" in try_targets

    def test_cwd_and_command_quoting(self, tmp_path):
        ws = tmp_path / "project"
        sub = ws / "src" / "lib"
        outside = tmp_path / "other"

        inside_tokens = build_sandbox_argv("bwrap", "pwd", str(ws), str(sub))
        assert inside_tokens[inside_tokens.index("--chdir") + 1] == str(sub)

        outside_tokens = build_sandbox_argv("bwrap", "pwd", str(ws), str(outside))
        assert outside_tokens[outside_tokens.index("--chdir") + 1] == str(ws.resolve())

        cmd = "echo 'hello world' && cat \"file with spaces.txt\""
        quoted_tokens = build_sandbox_argv("bwrap", cmd, str(ws), str(ws))
        assert quoted_tokens[quoted_tokens.index("--") + 1:] == ["sh", "-c", cmd]

    def test_media_and_custom_binds_policy(self, tmp_path, monkeypatch):
        ws = tmp_path / "private" / "project"
        fake_media = tmp_path / "media"
        fake_media.mkdir()
        tool_bin = tmp_path / "home" / ".local" / "bin"
        cache_dir = tmp_path / "cache"
        parent = ws.parent.resolve(strict=False)

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda: fake_media)
            tokens = build_sandbox_argv(
                "bwrap",
                "uv --version",
                str(ws),
                str(ws),
                sandbox_ro_binds=[str(tool_bin), "relative/bin", str(parent)],
                sandbox_rw_binds=[str(cache_dir), "relative/cache", str(parent)],
            )

        ro_try_pairs = {
            (tokens[i + 1], tokens[i + 2])
            for i, token in enumerate(tokens)
            if token == "--ro-bind-try"
        }
        bind_try_pairs = {
            (tokens[i + 1], tokens[i + 2])
            for i, token in enumerate(tokens)
            if token == "--bind-try"
        }
        tool_resolved = str(tool_bin.resolve(strict=False))
        cache_resolved = str(cache_dir.resolve(strict=False))

        assert (str(fake_media), str(fake_media)) in ro_try_pairs
        assert (tool_resolved, tool_resolved) in ro_try_pairs
        assert (cache_resolved, cache_resolved) in bind_try_pairs
        assert "relative/bin" not in tokens
        assert "relative/cache" not in tokens
        assert (str(parent), str(parent)) not in ro_try_pairs
        assert (str(parent), str(parent)) not in bind_try_pairs


class TestSeatbeltBackend:
    """macOS Seatbelt policy generation.

    These parse the generated ``sandbox-exec`` command line, so they run on any
    platform — the profile is only ever executed on macOS.
    """

    @staticmethod
    def _profile(tokens: list[str]) -> str:
        """Return the SBPL profile from a wrapped command."""
        return tokens[tokens.index("-p") + 1]

    @staticmethod
    def _quote(path: object) -> str:
        """Render *path* as expected in the generated SBPL profile."""
        return _sbpl_quote(str(path))

    @staticmethod
    def _metadata_rule(profile: str) -> str:
        return next(
            line
            for line in profile.splitlines()
            if line.startswith("(allow file-read-metadata ")
        )

    def test_core_profile_isolation_and_env(self, tmp_path):
        ws = (tmp_path / "project").resolve()
        tokens = build_sandbox_argv("seatbelt", "echo hi", str(ws), str(ws))
        profile = self._profile(tokens)

        # Argv structure, HOME/TMPDIR isolation, and baseline policy rules.
        assert tokens[0] == "/usr/bin/sandbox-exec"
        assert tokens[1] == "-p"
        assert tokens[3:6] == ["/usr/bin/env", f"HOME={ws}", f"TMPDIR={ws}"]
        assert tokens[-3] == "sh"
        assert tokens[-2] == "-c"
        assert tokens[-1].endswith("echo hi")

        assert "(version 1)" in profile
        assert "(deny default)" in profile
        assert '(allow file-read* (literal "/"))' in profile
        assert "(allow network*)" in profile
        assert f"(allow file-read* file-write* (subpath {self._quote(ws)}))" in profile

        # Last matching rule wins: parent deny precedes workspace allow.
        parent_deny = profile.index(f"(deny file-read* file-write* (subpath {self._quote(ws.parent)})")
        workspace_allow = profile.index(f"(allow file-read* file-write* (subpath {self._quote(ws)})")
        assert parent_deny < workspace_allow

        # Ancestors stay searchable via metadata without becoming listable.
        assert f"(literal {self._quote(ws.parent)})" in self._metadata_rule(profile)
        assert f"(allow file-read* (subpath {self._quote(ws.parent)}))" not in profile
        assert f"(allow file-read* file-write* (subpath {self._quote(ws.parent)}))" not in profile

        # Host scratch directories are not shared.
        for path in ("/tmp", "/private/tmp", "/var", "/private/var", "/var/folders",
                     "/private/var/folders", "/Library", "/etc", "/private/etc"):
            assert f'(subpath "{path}")' not in profile

        # Root workspace emits no parent deny rule.
        root_profile = self._profile(build_sandbox_argv("seatbelt", "ls", "/", "/"))
        assert "(deny file-read*" not in root_profile

    def test_cwd_and_path_escaping(self, tmp_path):
        ws = (tmp_path / "project").resolve()
        sub = ws / "src" / "lib"
        outside = tmp_path / "other"

        inside = build_sandbox_argv("seatbelt", "pwd", str(ws), str(sub))
        assert inside[-1] == f"cd {shlex.quote(str(sub))} || exit\npwd"

        fallback = build_sandbox_argv("seatbelt", "pwd", str(ws), str(outside))
        assert fallback[-1] == f"cd {shlex.quote(str(ws))} || exit\npwd"

        quoted_ws = (tmp_path / 'pro"ject').resolve()
        profile = self._profile(build_sandbox_argv("seatbelt", "ls", str(quoted_ws), str(quoted_ws)))
        escaped = str(quoted_ws).replace("\\", "\\\\").replace('"', '\\"')
        assert f'(allow file-read* file-write* (subpath "{escaped}"))' in profile
        assert _sbpl_quote(r'path\with"quotes') == r'"path\\with\"quotes"'

    def test_media_and_custom_binds_policy(self, tmp_path, monkeypatch):
        ws = (tmp_path / "private" / "project").resolve()
        parent = ws.parent.resolve(strict=False)
        fake_media = (tmp_path / "media").resolve()
        fake_media.mkdir()
        tool_bin = (tmp_path / "home" / ".local" / "bin").resolve(strict=False)
        cache_dir = (tmp_path / "cache").resolve(strict=False)
        ro_inside_ws = ws / "readonly"

        with monkeypatch.context() as mp:
            mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda: fake_media)
            profile = self._profile(
                build_sandbox_argv(
                    "seatbelt",
                    "ls",
                    str(ws),
                    str(ws),
                    sandbox_ro_binds=[str(tool_bin), str(ro_inside_ws), str(parent)],
                    sandbox_rw_binds=[str(cache_dir), str(parent)],
                )
            )

        assert f"(allow file-read* (subpath {self._quote(fake_media)}))" in profile
        assert f"(deny file-write* (subpath {self._quote(fake_media)}))" in profile
        assert f"(allow file-read* (subpath {self._quote(tool_bin)}))" in profile
        assert f"(deny file-write* (subpath {self._quote(tool_bin)}))" in profile
        assert f"(allow file-read* file-write* (subpath {self._quote(cache_dir)}))" in profile
        assert profile.index(f"(allow file-read* file-write* (subpath {self._quote(ws)}))") < (
            profile.index(f"(deny file-write* (subpath {self._quote(ro_inside_ws)}))")
        )
        assert f"(allow file-read* (subpath {self._quote(parent)}))" not in profile
        assert f"(allow file-read* file-write* (subpath {self._quote(parent)}))" not in profile

    def test_readonly_ancestor_unlink_protection_and_rw_overrides(self, tmp_path, monkeypatch):
        # Ancestors of readonly bind or media roots cannot be unlinked.
        for source in ("bind", "media"):
            case_dir = tmp_path / f"unlink_{source}"
            ws = (case_dir / "workspace").resolve()
            ro = ws / 'tree with "quotes' / "branch" / "readonly"
            media = ro if source == "media" else case_dir / "media"
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda m=media: m)
                profile = self._profile(build_sandbox_argv(
                    "seatbelt", "ls", str(ws), str(ws),
                    sandbox_ro_binds=[str(ro)] if source == "bind" else [],
                ))
            rule = profile.splitlines()[-1]
            assert rule.startswith("(deny file-write-unlink "), source
            for parent in ro.parents:
                assert f"(literal {self._quote(parent)})" in rule, (source, parent)
            assert "subpath" not in rule, source

        # RW overrides only unlock unlink protection when they fully cover the readonly root.
        for override in ("root", "parent", "child"):
            case_dir = tmp_path / f"override_{override}"
            ws = (case_dir / "workspace").resolve()
            ro = ws / "tree" / "readonly"
            rw = {"root": ro, "parent": ro.parent, "child": ro / "cache"}[override]
            with monkeypatch.context() as mp:
                mp.setattr("nanobot.execution.sandbox.get_media_dir", lambda r=ro: r)
                profile = self._profile(build_sandbox_argv(
                    "seatbelt", "ls", str(ws), str(ws),
                    sandbox_ro_binds=[str(ro)], sandbox_rw_binds=[str(rw)],
                ))
            if override == "child":
                assert profile.splitlines()[-1].startswith("(deny file-write-unlink ")
                assert f"(literal {self._quote(ro.parent)})" in profile.splitlines()[-1]
            else:
                assert "(deny file-write-unlink " not in profile, override

    def test_rw_coverage_filesystem_identity_and_missing_aliases(self, tmp_path, monkeypatch):
        ro = tmp_path / "Tree" / "ReadOnly"
        # Keep the lexical paths distinct even on Windows; this test controls
        # filesystem identity, while native tests cover volume case sensitivity.
        rw = tmp_path / "aliased-tree"
        for same_directory in (True, False):
            with monkeypatch.context() as mp:
                mp.setattr(
                    Path, "samefile",
                    lambda path, other, same=same_directory: same and path == ro.parent and other == rw,
                )
                assert _seatbelt_is_within(ro, rw) is same_directory

        missing_ro = tmp_path / "missing" / "readonly"
        assert not _seatbelt_is_within(missing_ro, tmp_path / "missing-alias")
        assert _seatbelt_is_within(missing_ro, missing_ro.parent)


class TestUnknownBackend:
    def test_unknown_or_empty_backend_raises(self, tmp_path):
        ws = str(tmp_path / "project")
        with pytest.raises(ValueError, match="Unknown sandbox backend"):
            build_sandbox_argv("nonexistent", "ls", ws, ws)
        with pytest.raises(ValueError):
            build_sandbox_argv("", "ls", ws, ws)
