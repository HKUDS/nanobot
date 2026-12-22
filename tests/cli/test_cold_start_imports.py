from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]


def _run_python(script: str) -> subprocess.CompletedProcess[str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(("COV_CORE", "COVERAGE_"))
    }
    return subprocess.run(
        [sys.executable, "-c", textwrap.dedent(script)],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def test_import_nanobot_defers_version_metadata_imports() -> None:
    proc = _run_python(
        """
        import json
        import sys
        import nanobot

        before = {
            "tomllib": "tomllib" in sys.modules,
            "importlib.metadata": "importlib.metadata" in sys.modules,
            "pydantic_settings": "pydantic_settings" in sys.modules,
            "version_cached": "__version__" in nanobot.__dict__,
        }
        v1 = nanobot.__version__
        v2 = nanobot.__version__
        after = {
            "version": v1,
            "same_obj": v1 is v2,
            "version_cached": "__version__" in nanobot.__dict__,
        }
        print(json.dumps({"before": before, "after": after}))
        """
    )
    assert proc.returncode == 0, proc.stderr
    data = json.loads(proc.stdout.strip())
    assert data["before"] == {
        "tomllib": False,
        "importlib.metadata": False,
        "pydantic_settings": False,
        "version_cached": False,
    }
    assert isinstance(data["after"]["version"], str) and data["after"]["version"]
    assert data["after"]["same_obj"] is True
    assert data["after"]["version_cached"] is True


def test_import_build_info_defers_git_subprocess() -> None:
    proc = _run_python(
        """
        import json
        import subprocess

        calls = []
        orig_run = subprocess.run

        def spy_run(*args, **kwargs):
            calls.append(args[0] if args else kwargs.get("args"))
            return orig_run(*args, **kwargs)

        subprocess.run = spy_run

        import nanobot.build_info as build_info

        calls_after_import = len(calls)
        cached_after_import = "COMMIT" in build_info.__dict__
        first = build_info.COMMIT
        calls_after_first = len(calls)
        second = build_info.COMMIT
        calls_after_second = len(calls)

        missing_raised = False
        try:
            _ = getattr(build_info, "NOT_A_BUILD_INFO_ATTR")
        except AttributeError:
            missing_raised = True

        print(json.dumps({
            "calls_after_import": calls_after_import,
            "cached_after_import": cached_after_import,
            "cached_after_access": "COMMIT" in build_info.__dict__,
            "same_value": first == second,
            "calls_after_first": calls_after_first,
            "calls_after_second": calls_after_second,
            "missing_raised": missing_raised,
        }))
        """
    )
    assert proc.returncode == 0, proc.stderr
    data = json.loads(proc.stdout.strip())
    assert data["calls_after_import"] == 0
    assert data["cached_after_import"] is False
    assert data["cached_after_access"] is True
    assert data["same_value"] is True
    assert data["calls_after_second"] == data["calls_after_first"]
    assert data["missing_raised"] is True


@pytest.mark.parametrize("flag", ["--version", "-v"])
def test_cli_version_fast_path_avoids_heavy_imports(flag: str) -> None:
    proc = _run_python(
        f"""
        import io
        import json
        import sys
        from contextlib import redirect_stdout

        sys.argv = ["nanobot", {flag!r}]
        buf = io.StringIO()
        with redirect_stdout(buf):
            from nanobot.cli.entry import main
            main()

        from nanobot import __logo__, __version__
        heavy = [
            "pydantic",
            "pydantic_settings",
            "typer",
            "rich",
            "nanobot.cli.commands",
            "nanobot.config.schema",
        ]
        print(json.dumps({{
            "output": buf.getvalue().strip(),
            "expected": f"{{__logo__}} nanobot v{{__version__}}",
            "loaded_heavy": [m for m in heavy if m in sys.modules],
        }}))
        """
    )
    assert proc.returncode == 0, proc.stderr
    data = json.loads(proc.stdout.strip())
    assert data["output"] == data["expected"]
    assert data["loaded_heavy"] == []


def test_cli_help_defers_config_schema_and_webui_modules() -> None:
    proc = _run_python(
        """
        import io
        import json
        import sys
        from contextlib import redirect_stdout

        sys.argv = ["nanobot", "--help"]
        buf = io.StringIO()
        try:
            with redirect_stdout(buf):
                from nanobot.cli.entry import main
                main()
        except SystemExit as exc:
            assert exc.code in (None, 0), exc.code

        heavy = [
            "pydantic",
            "pydantic_settings",
            "nanobot.config.schema",
            "nanobot.webui.build",
            "nanobot.webui.dev",
            "nanobot.utils.helpers",
        ]
        print(json.dumps({
            "has_usage": "nanobot" in buf.getvalue(),
            "loaded_heavy": [m for m in heavy if m in sys.modules],
        }))
        """
    )
    assert proc.returncode == 0, proc.stderr
    data = json.loads(proc.stdout.strip())
    assert data["has_usage"] is True
    assert data["loaded_heavy"] == []
