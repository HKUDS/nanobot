import asyncio
import shlex
import subprocess
import sys
import time
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

from nanobot.agent.tools import (
    ArraySchema,
    IntegerSchema,
    ObjectSchema,
    Schema,
    StringSchema,
    tool_parameters,
    tool_parameters_schema,
)
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.mcp import MCPToolWrapper
from nanobot.agent.tools.mcp_metadata import MCPServerInfo
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.agent.tools.shell import ExecTool, ExecToolConfig
from nanobot.execution import processes
from nanobot.security.network import configure_ssrf_whitelist


class SampleTool(Tool):
    @property
    def name(self) -> str:
        return "sample"

    @property
    def description(self) -> str:
        return "sample tool"

    @property
    def parameters(self) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "query": {"type": "string", "minLength": 2},
                "count": {"type": "integer", "minimum": 1, "maximum": 10},
                "mode": {"type": "string", "enum": ["fast", "full"]},
                "meta": {
                    "type": "object",
                    "properties": {
                        "tag": {"type": "string"},
                        "flags": {
                            "type": "array",
                            "items": {"type": "string"},
                        },
                    },
                    "required": ["tag"],
                },
            },
            "required": ["query", "count"],
        }

    async def execute(self, **kwargs: Any) -> str:
        return "ok"


@tool_parameters(
    tool_parameters_schema(
        query=StringSchema(min_length=2),
        count=IntegerSchema(minimum=1, maximum=10),
        required=["query", "count"],
    )
)
class DecoratedSampleTool(Tool):
    @property
    def name(self) -> str:
        return "decorated_sample"

    @property
    def description(self) -> str:
        return "decorated sample tool"

    async def execute(self, **kwargs: Any) -> str:
        return f"ok:{kwargs['count']}"


class SchemaTestTool(Tool):
    def __init__(self, schema: dict[str, Any]) -> None:
        self._schema = schema

    @property
    def name(self) -> str:
        return "schema_test"

    @property
    def description(self) -> str:
        return "test tool for schema validation"

    @property
    def parameters(self) -> dict[str, Any]:
        return self._schema

    async def execute(self, **kwargs: Any) -> str:
        return "ok"


def test_schema_builders_equivalence_and_fresh_copies() -> None:
    root = tool_parameters_schema(
        query=StringSchema(min_length=2),
        count=IntegerSchema(minimum=1, maximum=10),
        required=["query", "count"],
    )
    obj = ObjectSchema(
        query=StringSchema(min_length=2),
        count=IntegerSchema(minimum=1, maximum=10),
        required=["query", "count"],
    )
    params = {"query": "h", "count": 2}

    class _Mini(Tool):
        @property
        def name(self) -> str:
            return "m"

        @property
        def description(self) -> str:
            return ""

        @property
        def parameters(self) -> dict[str, Any]:
            return root

        async def execute(self, **kwargs: Any) -> str:
            return ""

    expected = _Mini().validate_params(params)
    assert Schema.validate_json_schema_value(params, root, "") == expected
    assert obj.validate_value(params, "") == expected
    assert IntegerSchema(minimum=1).validate_value(0, "n") == ["n: 0 is less than the minimum of 1"]

    built = tool_parameters_schema(
        query=StringSchema(min_length=2),
        count=IntegerSchema(minimum=1, maximum=10),
        mode=StringSchema("", enum=["fast", "full"]),
        meta=ObjectSchema(
            tag=StringSchema(""),
            flags=ArraySchema(StringSchema("")),
            required=["tag"],
        ),
        required=["query", "count"],
        additional_properties=None,
    )
    assert built == SampleTool().parameters

    tool = DecoratedSampleTool()
    first = tool.parameters
    second = tool.parameters
    assert first == second
    assert first is not second
    assert first["properties"] is not second["properties"]
    first["properties"]["query"]["minLength"] = 99
    assert tool.parameters["properties"]["query"]["minLength"] == 2


async def test_registry_execution_validation_and_integral_numbers() -> None:
    reg = ToolRegistry()
    reg.register(DecoratedSampleTool())
    reg.register(SampleTool())

    assert await reg.execute("decorated_sample", {"query": "hello", "count": 3}) == "ok:3"
    assert "Invalid parameters" in await reg.execute("decorated_sample", {"query": "h", "count": 3})
    assert "Invalid parameters" in await reg.execute("sample", {"query": "hi"})

    for schema_type in ("integer", ["integer", "null"], ["integer", "string"]):
        assert Schema.validate_json_schema_value(3.0, {"type": schema_type}) == [], schema_type
    assert await reg.execute("decorated_sample", {"query": "hello", "count": 3.0}) == "ok:3.0"

    type_cases = [
        ({"type": "integer"}, "42", 42),
        ({"type": "number"}, "3.14", 3.14),
        ({"type": "boolean"}, "false", False),
        ({"type": "string"}, 123, "123"),
        ({"type": "array", "items": {"type": "integer"}}, ["1", "2"], [1, 2]),
        ({"type": "object", "properties": {"port": {"type": "integer"}}}, {"port": "8080"}, {"port": 8080}),
    ]
    for schema, value, valid in type_cases:
        tool = SchemaTestTool({"type": "object", "properties": {"value": schema}})
        case_reg = ToolRegistry()
        case_reg.register(tool)

        _, arguments, error = case_reg.prepare_call(tool.name, {"value": value})
        assert arguments == {"value": value}, f"schema={schema}"
        assert error is not None
        assert "value" in error
        assert "is not of type" in error
        assert case_reg.prepare_call(tool.name, {"value": valid})[2] is None


def test_validate_params_basic_nested_and_additional_properties() -> None:
    tool = SampleTool()

    errors = tool.validate_params({"query": "hi"})
    assert "'count' is a required property" in "; ".join(errors)

    errors = tool.validate_params({"query": "hi", "count": 0})
    assert any("count: 0 is less than the minimum of 1" in e for e in errors)

    errors = tool.validate_params({"query": "hi", "count": "2"})
    assert any("count: '2' is not of type 'integer'" in e for e in errors)

    errors = tool.validate_params({"query": "h", "count": 2, "mode": "slow"})
    assert any("query: 'h' is too short" in e for e in errors)
    assert any("mode: 'slow' is not one of" in e for e in errors)

    errors = tool.validate_params({
        "query": "hi",
        "count": 2,
        "meta": {"flags": [1, "ok"]},
    })
    assert any("meta: 'tag' is a required property" in e for e in errors)
    assert any("meta.flags[0]: 1 is not of type 'string'" in e for e in errors)

    assert tool.validate_params({"query": "hi", "count": 2, "extra": "x"}) == []

    assert DecoratedSampleTool().validate_params({"query": "hi", "count": 2, "extra": "x"}) == [
        "parameters: Additional properties are not allowed ('extra' was unexpected)"
    ]

    typed_extra = SchemaTestTool({
        "type": "object",
        "properties": {},
        "additionalProperties": {"type": "integer"},
    })
    assert typed_extra.validate_params({"extra": "2"}) == ["extra: '2' is not of type 'integer'"]


@pytest.mark.asyncio
async def test_registry_enforces_json_enum_equality() -> None:
    cases = [
        (True, 1, False),
        (False, 0, False),
        (1, True, False),
        (0, False, False),
        ([True], [1], False),
        ({"enabled": True}, {"enabled": 1}, False),
        (1.0, 1, True),
        (True, True, True),
        ("x", "x", True),
        ({"a": 1, "b": 2}, {"b": 2.0, "a": 1.0}, True),
    ]
    for value, allowed, valid in cases:
        calls: list[Any] = []

        class EnumTool(SampleTool):
            @property
            def parameters(self) -> dict[str, Any]:
                return {
                    "type": "object",
                    "properties": {"value": {"enum": [allowed]}},
                    "required": ["value"],
                }

            async def execute(self, **kwargs: Any) -> str:
                calls.append(kwargs["value"])
                return "ok"

        registry = ToolRegistry()
        registry.register(EnumTool())
        result = await registry.execute("sample", {"value": value})

        if valid:
            assert result == "ok", f"value={value!r}, allowed={allowed!r}"
            assert calls == [value]
        else:
            assert f"value: {value!r} is not one of" in result, f"value={value!r}, allowed={allowed!r}"
            assert calls == []


def test_type_union_nullable_and_strict_type_validation() -> None:
    for types in (["array", "object"], ["object", "array"]):
        for value in ([2], {"count": 2}):
            tool = SchemaTestTool({
                "type": "object",
                "properties": {"value": {
                    "type": types,
                    "properties": {"count": {"type": "integer", "minimum": 1}},
                    "items": {"type": "integer", "minimum": 1},
                }},
            })
            assert tool.validate_params({"value": value}) == []
            invalid = {"count": 0} if isinstance(value, dict) else [0]
            assert "is less than the minimum of 1" in "; ".join(tool.validate_params({"value": invalid}))

    for types in (["integer", "string"], ["string", "integer"]):
        constrained = SchemaTestTool({
            "type": "object",
            "properties": {"value": {"type": types, "minimum": 1, "minLength": 3}},
        })
        for value, err in ((0, "is less than the minimum of 1"), ("ab", "is too short")):
            assert err in "; ".join(constrained.validate_params({"value": value}))

        unconstrained = SchemaTestTool({"type": "object", "properties": {"value": {"type": types}}})
        for bad_val in (True, 1.5, None):
            assert unconstrained.validate_params({"value": bad_val}), f"types={types}, val={bad_val!r}"

    union_cases = [
        (["number", "boolean", "null"], True, None),
        (["number", "boolean", "null"], 1.5, None),
        (["number", "boolean", "null"], None, None),
        (["string", "number"], float("inf"), True),
        (["string", "number"], float("nan"), True),
    ]
    for types, value, expect_error in union_cases:
        for order in (types, types[::-1]):
            tool = SchemaTestTool({"type": "object", "properties": {"value": {"type": order}}})
            errors = tool.validate_params({"value": value})
            expected = f"value: {value!r} is not of type {', '.join(repr(t) for t in order)}"
            assert errors == ([expected] if expect_error else [])

    nullable_int = SchemaTestTool({"type": "object", "properties": {"value": {"type": ["integer", "null"]}}})
    for value in (42, None):
        assert nullable_int.validate_params({"value": value}) == []

    nullable_str = SchemaTestTool({"type": "object", "properties": {"name": {"type": ["string", "null"]}}})
    assert nullable_str.validate_params({"name": "hello"}) == []
    assert nullable_str.validate_params({"name": None}) == []

    int_tool = SchemaTestTool({"type": "object", "properties": {"count": {"type": "integer"}}})
    assert int_tool.validate_params({"count": True}) == ["count: True is not of type 'integer'"]

    num_tool = SchemaTestTool({"type": "object", "properties": {"rate": {"type": "number"}}})
    assert num_tool.validate_params({"rate": False}) == ["rate: False is not of type 'number'"]
    for bad_num in (float("nan"), float("inf"), float("-inf"), "NaN", "Infinity", "-Infinity"):
        assert num_tool.validate_params({"rate": bad_num}) == [f"rate: {bad_num!r} is not of type 'number'"]

    for schema_type in ("string", "integer", "array", "object"):
        t = SchemaTestTool({"type": "object", "properties": {"value": {"type": schema_type}}})
        assert t.validate_params({"value": None}) == [f"value: None is not of type '{schema_type}'"]

    arr_tool = SchemaTestTool({"type": "object", "properties": {"items": {"type": "array"}}})
    for scalar in (5, "text"):
        assert arr_tool.validate_params({"items": scalar}) == [f"items: {scalar!r} is not of type 'array'"]

    for raw_type in ("null", ["null"]):
        schema = {"type": raw_type}
        assert Schema.validate_json_schema_value(None, schema) == []
        for value in ("", 0, False, [], {}):
            assert Schema.validate_json_schema_value(value, schema, "value") == [
                f"value: {value!r} is not of type 'null'"
            ]

    nullable_enum_schemas = [
        {"type": ["string", "null"], "enum": ["fast"]},
        {"type": ["integer", "null"], "enum": [1]},
        {"type": ["string", "integer", "null"], "enum": ["fast", 1]},
    ]
    for schema in nullable_enum_schemas:
        assert Schema.validate_json_schema_value(None, schema, "mode") == [
            f"mode: None is not one of {schema['enum']}"
        ]
        assert Schema.validate_json_schema_value(None, {**schema, "enum": [None]}) == []
        for value in schema["enum"]:
            assert Schema.validate_json_schema_value(value, schema) == []

    assert StringSchema(nullable=True, enum=["fast"]).validate_value(None)
    assert StringSchema(nullable=True, enum=["fast", None]).validate_value(None) == []


def test_exec_extract_absolute_paths_cases(monkeypatch) -> None:
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.agent.tools.shell._IS_WINDOWS", True)
        assert ExecTool._extract_absolute_paths(r"type C:\user\workspace\txt") == [r"C:\user\workspace\txt"]
        assert ExecTool._extract_absolute_paths("dir E:\\") == ["E:\\"]
    assert "/bin/python" not in ExecTool._extract_absolute_paths(".venv/bin/python script.py")
    assert ExecTool._extract_absolute_paths(
        'curl -s -o /dev/null -w "%{http_code}" https://www.google.com'
    ) == ["/dev/null"]

    posix_paths = ExecTool._extract_absolute_paths("cat /tmp/data.txt > /tmp/out.txt")
    assert "/tmp/data.txt" in posix_paths and "/tmp/out.txt" in posix_paths

    home_paths = ExecTool._extract_absolute_paths("cat ~/.nanobot/config.json > ~/out.txt")
    assert "~/.nanobot/config.json" in home_paths and "~/out.txt" in home_paths

    eq_paths = ExecTool._extract_absolute_paths(
        "curl --output=/etc/passwd --config=~/.nanobot/config.json --user-home=~root"
    )
    assert "/etc/passwd" in eq_paths
    assert "~/.nanobot/config.json" in eq_paths
    assert "~root" in eq_paths

    assert not any(
        p.startswith("~")
        for p in ExecTool._extract_absolute_paths('python query.py --query \'{job=~"app"}\'')
    )
    assert not any(
        p.startswith("~")
        for p in ExecTool._extract_absolute_paths("python query.py --query '{job=\"app\"} |~ \"error\"'")
    )

    bare_and_named = ExecTool._extract_absolute_paths("cd ~ && cat ~root/.bashrc")
    assert "~" in bare_and_named and "~root/.bashrc" in bare_and_named

    operator_paths = ExecTool._extract_absolute_paths(
        "cat <~root/.bashrc;~root/bin/tool|~daemon/bin/tool"
    )
    assert "~root/.bashrc" in operator_paths
    assert operator_paths.count("~root/bin/tool") == 1
    assert "~daemon/bin/tool" in operator_paths

    assign_paths = ExecTool._extract_absolute_paths("HOME=~ PATH=bin:~root/bin curl --config=~")
    assert "~" in assign_paths and "~root/bin" in assign_paths

    quoted_paths = ExecTool._extract_absolute_paths('cat "/tmp/data.txt" "~/.nanobot/config.json"')
    assert "/tmp/data.txt" in quoted_paths and "~/.nanobot/config.json" in quoted_paths


def test_exec_guard_urls_dev_media_and_windows_drive(tmp_path, monkeypatch) -> None:
    tool = ExecTool(restrict_to_workspace=True)

    for command in (
        'curl -s -o /dev/null -w "%{http_code}" https://www.google.com',
        "wget -q -O - http://example.com 2>&1 | head -c 100",
        'python3 -c "import urllib.request; print(urllib.request.urlopen(\'http://example.com\').read()[:100])"',
    ):
        assert tool._guard_command(command, str(tmp_path)) is None, command

    configure_ssrf_whitelist(["10.10.10.0/24"])
    try:
        assert (
            tool._guard_command(
                'curl -s -H "Authorization: Bearer ..." http://10.10.10.3:8123/api/',
                str(tmp_path),
            )
            is None
        )
    finally:
        configure_ssrf_whitelist([])

    media_dir = tmp_path / "media"
    media_dir.mkdir()
    media_file = media_dir / "photo.jpg"
    media_file.write_text("ok", encoding="utf-8")
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.agent.tools.shell.get_media_dir", lambda: media_dir)
        assert tool._guard_command(f'cat "{media_file}"', str(tmp_path / "workspace")) is None

    ws = tmp_path / "workspace"
    ws.mkdir()
    (ws / "file.txt").write_text("ok", encoding="utf-8")
    assert tool._guard_command(f'rm "{ws / "file.txt"}" 2>/dev/null', str(ws)) is None
    assert tool._guard_command("cat /dev/urandom | head -c 16 > random.bin", str(tmp_path)) is None
    dev_err = tool._guard_command("cat /dev/sda", str(tmp_path))
    assert dev_err is not None and "path outside working dir" in dev_err

    import nanobot.agent.tools.shell as shell_mod

    class FakeWindowsPath:
        def __init__(self, raw: str) -> None:
            self.raw = raw.rstrip("\\") + ("\\" if raw.endswith("\\") else "")

        def resolve(self) -> "FakeWindowsPath":
            return self

        def expanduser(self) -> "FakeWindowsPath":
            return self

        def is_absolute(self) -> bool:
            return len(self.raw) >= 3 and self.raw[1:3] == ":\\"

        @property
        def parents(self) -> list["FakeWindowsPath"]:
            if not self.is_absolute():
                return []
            trimmed = self.raw.rstrip("\\")
            if len(trimmed) <= 2:
                return []
            idx = trimmed.rfind("\\")
            if idx <= 2:
                return [FakeWindowsPath(trimmed[:2] + "\\")]
            parent = FakeWindowsPath(trimmed[:idx])
            return [parent, *parent.parents]

        def __eq__(self, other: object) -> bool:
            return isinstance(other, FakeWindowsPath) and self.raw.lower() == other.raw.lower()

    with monkeypatch.context() as mp:
        mp.setattr(shell_mod, "_IS_WINDOWS", True)
        mp.setattr(shell_mod, "Path", FakeWindowsPath)
        win_err = tool._guard_command("dir E:\\", "E:\\workspace")
        assert win_err is not None
        assert win_err.startswith("Error: Command blocked by safety guard (path outside working dir)")
        assert "hard policy boundary" in win_err


def test_exec_guard_home_paths_blocking_and_allowing(tmp_path, monkeypatch) -> None:
    tool = ExecTool(restrict_to_workspace=True)

    for command in (
        "cat ~/.nanobot/config.json",
        'cat "~/.nanobot/config.json"',
    ):
        error = tool._guard_command(command, str(tmp_path))
        assert error is not None, command
        assert error.startswith("Error: Command blocked by safety guard (path outside working dir)")
        assert "hard policy boundary" in error

    for command in (
        "cd ~ && cat secret.txt",
        "cat ~root/.bashrc",
        "cat --config=~/.nanobot/config.json",
        "cat --config=~root/.bashrc",
        "cat <~root/.bashrc",
        "cat ~-/.bashrc",
        "cat ~+1/.bashrc",
        "cat ~-1/.bashrc",
    ):
        error = tool._guard_command(command, str(tmp_path))
        assert error is not None, command
        assert error.startswith("Error: Command blocked by safety guard (path outside working dir)")

    assert tool._guard_command("cat ~+/file.txt", str(tmp_path)) is None

    original = Path.expanduser

    def fail_expanduser(path):
        if str(path).startswith("~"):
            raise RuntimeError("Could not determine home directory.")
        return original(path)

    with monkeypatch.context() as mp:
        mp.setattr(Path, "expanduser", fail_expanduser)
        for command in (
            "cat ~unknown/file.txt",
            "cat --config=~unknown/file.txt",
            "cat <~unknown/file.txt",
            "cat ~/file.txt",
        ):
            error = tool._guard_command(command, str(tmp_path))
            assert error is not None, command
            assert error.startswith("Error: Command blocked by safety guard (path outside working dir)")

    def workspace_expanduser(path):
        if str(path).startswith("~"):
            return tmp_path / "file.txt"
        return original(path)

    with monkeypatch.context() as mp:
        mp.setattr(Path, "expanduser", workspace_expanduser)
        assert tool._guard_command("cat ~/file.txt", str(tmp_path)) is None


@pytest.mark.skipif(sys.platform == "win32", reason="Unix resolves named homes through passwd")
async def test_exec_rejects_unknown_user_home(tmp_path, monkeypatch) -> None:
    templates = [
        "cat ~unknown/file.txt",
        "cat --config=~unknown/file.txt",
        "cat <~unknown/file.txt",
    ]
    for i, template in enumerate(templates):
        case_dir = tmp_path / f"case_{i}"
        case_dir.mkdir()
        home_path = f"~nanobot-missing-{case_dir.name}/file.txt"
        command = template.replace("~unknown/file.txt", home_path)
        with pytest.raises(RuntimeError):
            Path(home_path).expanduser()

        with monkeypatch.context() as mp:
            spawn = AsyncMock(side_effect=AssertionError("Blocked commands must not start a process"))
            mp.setattr(processes, "spawn_process_tree", spawn)
            result = await ExecTool(
                working_dir=str(case_dir), restrict_to_workspace=True,
            ).execute(command=command)

        assert result.startswith("Error: Command blocked by safety guard (path outside working dir)"), template
        assert "hard policy boundary" in result
        spawn.assert_not_called()


async def test_exec_home_directory_runtime_execution(tmp_path, monkeypatch) -> None:
    no_home_dir = tmp_path / "no_home"
    no_home_dir.mkdir()
    with monkeypatch.context() as mp:
        for key in ("HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"):
            mp.delenv(key, raising=False)
        if sys.platform != "win32":
            import pwd

            def missing_passwd_entry(uid):
                raise KeyError(uid)

            mp.setattr(pwd, "getpwuid", missing_passwd_entry)
        with pytest.raises(RuntimeError):
            Path("~/file.txt").expanduser()

        spawn = AsyncMock(side_effect=AssertionError("Blocked commands must not start a process"))
        mp.setattr(processes, "spawn_process_tree", spawn)
        result = await ExecTool(
            working_dir=str(no_home_dir), restrict_to_workspace=True,
        ).execute(command="cat ~/file.txt")
        assert result.startswith("Error: Command blocked by safety guard (path outside working dir)")
        assert "hard policy boundary" in result
        spawn.assert_not_called()

    ok_dir = tmp_path / "ok_home"
    ok_dir.mkdir()
    with monkeypatch.context() as mp:
        mp.setenv("USERPROFILE" if sys.platform == "win32" else "HOME", str(ok_dir))
        (ok_dir / "file.txt").write_text("allowed home content", encoding="utf-8")
        result = await ExecTool(
            working_dir=str(ok_dir), restrict_to_workspace=True,
        ).execute(command="cat ~/file.txt", login=False, yield_time_ms=10000)
        assert "allowed home content" in result
        assert "Exit code: 0" in result


async def test_exec_execution_output_truncation_and_timeouts(tmp_path) -> None:
    tool = ExecTool()
    script_file = tmp_path / "gen_output.py"
    script_file.write_text("print('A' * 6000 + chr(10) + 'B' * 6000)", encoding="utf-8")
    if sys.platform == "win32":
        command = subprocess.list2cmdline([sys.executable, str(script_file)])
    else:
        command = f"{shlex.quote(sys.executable)} {shlex.quote(str(script_file))}"

    async def _run_timeout(runtime_parameter: str) -> None:
        timeout_tool = ExecTool(timeout=60)
        started_at = time.monotonic()
        timeout_result = await timeout_tool.execute(
            command=[sys.executable, "-c", "import time; time.sleep(10)"],
            yield_time_ms=5000,
            **{runtime_parameter: 1},
        )
        assert "timed out" in timeout_result, runtime_parameter
        assert time.monotonic() - started_at < 8
        assert "Exit code: 0" not in timeout_result

    ok_result, trunc_result, _, _ = await asyncio.gather(
        tool.execute(command="echo hello", yield_time_ms=10000),
        tool.execute(command=command, yield_time_ms=10000),
        _run_timeout("timeout"),
        _run_timeout("max_runtime"),
    )
    assert "Exit code: 0" in ok_result
    assert "hello" in ok_result
    assert "chars truncated" in trunc_result
    assert trunc_result.startswith("A")
    assert "Exit code:" in trunc_result


async def test_exec_command_wrapper(tmp_path: Path) -> None:
    cfg = ExecToolConfig.model_validate({"commandWrapper": 'echo "WRAPPED: {command}"'})
    tool = ExecTool(command_wrapper=cfg.command_wrapper, deny_patterns=["^forbidden$"])
    result = await tool.execute(command="hello", yield_time_ms=10000)
    assert "WRAPPED: hello" in result
    assert "Exit code: 0" in result
    denied = await tool.execute(command="forbidden")
    assert "blocked by deny pattern" in denied
    assert "WRAPPED:" not in denied

    tool = ExecTool(command_wrapper="echo {cwd} {command} {unknown} {command.__class__}")
    prepared = tool._prepare_command("hello", working_dir=str(tmp_path))
    assert not isinstance(prepared, str)
    assert prepared.command == f"echo {tmp_path} hello {{unknown}} {{command.__class__}}"
    direct = ExecTool(command_wrapper="")._prepare_command("echo direct")
    assert not isinstance(direct, str)
    assert direct.command == "echo direct"


async def test_exec_runtime_validation_config_and_schema(monkeypatch) -> None:
    for runtime_parameter in ("timeout", "max_runtime"):
        for runtime in (0, -1, 301):
            with monkeypatch.context() as mp:
                spawn = AsyncMock(side_effect=AssertionError("Invalid runtime must not start a process"))
                mp.setattr(processes, "spawn_process_tree", spawn)
                tool = ExecTool(max_runtime=301, max_runtime_limit=300)
                result = await tool.execute(command="echo ok", **{runtime_parameter: runtime})
                assert result.startswith("Error:"), f"{runtime_parameter}={runtime}"
                assert "runtime" in result or "timeout" in result
                spawn.assert_not_called()

    with monkeypatch.context() as mp:
        spawn = AsyncMock(side_effect=AssertionError("Conflicting runtime arguments must not spawn"))
        mp.setattr(processes, "spawn_process_tree", spawn)
        result = await ExecTool().execute(command="echo ok", max_runtime=5, timeout=5)
        assert result.startswith("Error:")
        assert "max_runtime" in result
        assert "timeout" in result
        spawn.assert_not_called()

    cfg = ExecToolConfig()
    assert cfg.max_runtime == 3600
    assert cfg.max_runtime_limit == 86400
    assert cfg.idle_timeout == 300
    assert cfg.idle_action == "report"
    assert ExecToolConfig(timeout=5).max_runtime == 5
    assert ExecToolConfig(timeout=3600).max_runtime == 3600
    assert ExecToolConfig(timeout=0).max_runtime == 0
    with pytest.raises(ValidationError):
        ExecToolConfig(timeout=-1)

    bind_cfg = ExecToolConfig.model_validate({
        "sandboxRoBinds": ["/home/user/.local/bin"],
        "sandboxRwBinds": ["/home/user/.cache/uv"],
    })
    dumped = bind_cfg.model_dump(by_alias=True)
    assert bind_cfg.sandbox_ro_binds == ["/home/user/.local/bin"]
    assert bind_cfg.sandbox_rw_binds == ["/home/user/.cache/uv"]
    assert dumped["sandboxRoBinds"] == ["/home/user/.local/bin"]
    assert dumped["sandboxRwBinds"] == ["/home/user/.cache/uv"]

    assert ExecTool()._resolve_timeout(None) == 3600
    assert ExecTool(timeout=5)._resolve_timeout(None) == 5
    assert ExecTool(max_runtime=172800, max_runtime_limit=60)._resolve_timeout(None) == 172800
    assert ExecTool()._resolve_timeout(9999) == 9999
    limited = ExecTool(max_runtime=60, max_runtime_limit=1200)
    assert limited._resolve_timeout(1) == 1
    assert limited._resolve_timeout(1200) == 1200
    for runtime in (0, -1, 1201):
        with pytest.raises(ValueError):
            limited._resolve_timeout(runtime)

    for limit in (60, 1200, 86400):
        for runtime_parameter in ("timeout", "max_runtime"):
            tool = ExecTool(max_runtime=limit + 1, max_runtime_limit=limit)
            runtime_schema = tool.parameters["properties"][runtime_parameter]
            assert runtime_schema["minimum"] == 1
            assert runtime_schema["maximum"] == limit
            assert tool.validate_params({"command": "echo ok"}) == []
            for runtime in (1, limit):
                assert tool.validate_params({"command": "echo ok", runtime_parameter: runtime}) == []
            for runtime in (0, -1, limit + 1):
                assert tool.validate_params({"command": "echo ok", runtime_parameter: runtime})
            runtime_schema["maximum"] = 1
            assert tool.parameters["properties"][runtime_parameter]["maximum"] == limit
            assert ExecTool().parameters["properties"][runtime_parameter]["maximum"] == 86400


@tool_parameters({
    "type": "object",
    "properties": {"count": {"type": "integer"}},
    "required": ["count"],
})
class _CountingTool(Tool):
    name = "counting"
    description = "Count without changing the supplied value."

    def __init__(self):
        self.calls = []

    async def execute(self, **kwargs):
        self.calls.append(kwargs)
        return "ok"


def _make_mcp_registry(schema):
    session = SimpleNamespace(call_tool=AsyncMock(return_value=SimpleNamespace(content=[])))
    wrapper = MCPToolWrapper(session, "schema", SimpleNamespace(
        name="check", description="Check arguments", inputSchema=schema,
    ), server_info=MCPServerInfo("schema"))
    registry = ToolRegistry()
    registry.register(wrapper)
    return registry, wrapper, session


_ADDRESS_SCHEMA = {
    "type": "object",
    "$defs": {
        "Address/model": {
            "type": "object",
            "properties": {"city": {"type": "string"}, "zip": {"type": "integer"}},
            "required": ["city", "zip"],
        },
    },
    "properties": {
        "addr": {"$ref": "#/$defs/Address~1model"},
        "count": {"anyOf": [{"type": "integer"}, {"type": "string"}]},
    },
    "required": ["addr"],
}


async def test_validation_refs_unions_nullable_discriminator_and_positional_arrays():
    tool = _CountingTool()
    registry = ToolRegistry()
    registry.register(tool)
    arguments = {"count": "123"}
    result = await registry.execute(tool.name, arguments)
    assert is_tool_error_result(result)
    assert "count: '123' is not of type 'integer'" in result
    assert arguments == {"count": "123"}
    assert tool.calls == []
    assert await registry.execute(tool.name, {"count": 123}) == "ok"
    assert tool.calls == [{"count": 123}]

    error_cases = [
        ({"addr": {"zip": "98101"}}, ["addr:", "city", "addr.zip:", "integer"]),
        ({"addr": "Seattle"}, ["addr:", "object"]),
        ({"addr": '{"city":"Seattle","zip":98101}'}, ["addr:", "object"]),
        ({"addr": {"city": "Seattle", "zip": 98101}, "count": {}}, ["count:", "integer", "string"]),
    ]
    for bad_args, expected in error_cases:
        reg, wrapper, session = _make_mcp_registry(deepcopy(_ADDRESS_SCHEMA))
        res = await reg.execute(wrapper.name, bad_args)
        assert is_tool_error_result(res), bad_args
        for text in expected:
            assert text in res
        session.call_tool.assert_not_awaited()

    for count in (3, "three"):
        reg, wrapper, _ = _make_mcp_registry(deepcopy(_ADDRESS_SCHEMA))
        valid_args = {"addr": {"city": "Seattle", "zip": 98101}, "count": count}
        _, prepared, error = reg.prepare_call(wrapper.name, valid_args)
        assert error is None and prepared == valid_args

    nullable_schema = deepcopy(_ADDRESS_SCHEMA)
    nullable_schema["properties"]["addr"] = {
        "anyOf": [{"$ref": "#/$defs/Address~1model"}, {"type": "null"}],
        "default": None,
    }
    original = deepcopy(nullable_schema)
    reg, wrapper, _ = _make_mcp_registry(nullable_schema)
    assert wrapper.parameters["properties"]["addr"]["nullable"] is True
    assert reg.prepare_call(wrapper.name, {"addr": None})[2] is None
    assert nullable_schema == original

    parent_schema = {
        "type": "object",
        "properties": {"parent": {"$ref": "#/$defs/parent"}},
        "$defs": {"parent": {"oneOf": [
            {"type": "object", "properties": {"type": {"const": "page_id"}, "page_id": {"type": "string"}}, "required": ["type", "page_id"]},
            {"type": "object", "properties": {"type": {"const": "database_id"}, "database_id": {"type": "string"}}, "required": ["type", "database_id"]},
            {"type": "object", "properties": {"type": {"const": "workspace"}}, "required": ["type"]},
        ]}},
    }
    for parent in (
        {"type": "page_id", "page_id": "synthetic-page"},
        {"type": "database_id", "database_id": "synthetic-database"},
        {"type": "workspace"},
    ):
        reg, wrapper, _ = _make_mcp_registry(deepcopy(parent_schema))
        assert reg.prepare_call(wrapper.name, {"parent": parent})[2] is None
        err = reg.prepare_call(wrapper.name, {"parent": {**parent, "type": "invalid"}})[2]
        assert is_tool_error_result(err) and "parent.type:" in err

    for dialect, array_schema in (
        (
            "http://json-schema.org/draft-07/schema#",
            {"type": "array", "items": [{"type": "string"}, {"type": "integer"}], "additionalItems": False},
        ),
        (
            "https://json-schema.org/draft/2020-12/schema",
            {"type": "array", "prefixItems": [{"type": "string"}, {"type": "integer"}], "items": False},
        ),
    ):
        reg, wrapper, _ = _make_mcp_registry({"$schema": dialect, "type": "object", "properties": {"pair": array_schema}})
        assert reg.prepare_call(wrapper.name, {"pair": ["a", 1]})[2] is None
        err = reg.prepare_call(wrapper.name, {"pair": ["a", "1"]})[2]
        assert is_tool_error_result(err) and "pair[1]: '1' is not of type 'integer'" in err
        assert is_tool_error_result(reg.prepare_call(wrapper.name, {"pair": ["a", 1, 2]})[2])


async def test_malformed_external_ref_and_invalid_dialect_schemas_rejected(monkeypatch):
    reg, wrapper, _ = _make_mcp_registry({"type": "object", "properties": {"pair": {"type": "array", "items": []}}})
    error = reg.prepare_call(wrapper.name, {"pair": [1]})[2]
    assert is_tool_error_result(error) and "Invalid tool schema" in error

    for reference in ("https://example.invalid/schema", "file:///private/schema.json"):
        with monkeypatch.context() as mp:
            retrieve = Mock(side_effect=AssertionError("Schema validation must not perform I/O"))
            mp.setattr("urllib.request.urlopen", retrieve)
            reg, wrapper, _ = _make_mcp_registry({"type": "object", "properties": {"value": {"$ref": reference}}})
            err = reg.prepare_call(wrapper.name, {"value": 1})[2]
            assert is_tool_error_result(err) and "resolve" in err.lower()
            retrieve.assert_not_called()

    for dialect in ("https://example.invalid/unsupported-dialect", {}, [], None):
        reg, wrapper, session = _make_mcp_registry({"$schema": dialect, "type": "object", "properties": {}})
        result = await reg.execute(wrapper.name, {})
        assert is_tool_error_result(result)
        assert "Invalid tool schema" in result
        assert ("Unsupported JSON Schema dialect" if isinstance(dialect, str) else "$schema must be a string") in result
        session.call_tool.assert_not_awaited()


async def test_decimal_multiple_of_and_unicode_string_patterns():
    for amount, valid in ((4.02, True), (4.021, False), (-4.02, True), (0.07000000000000002, False)):
        reg, wrapper, session = _make_mcp_registry({
            "type": "object", "properties": {"amount": {"type": "number", "multipleOf": 0.01}},
        })
        arguments = {"amount": amount}
        result = await reg.execute(wrapper.name, arguments)
        assert is_tool_error_result(result) is not valid, amount
        assert arguments == {"amount": amount}
        assert session.call_tool.await_count == int(valid)
        if not valid:
            assert "amount:" in result and "multiple" in result

    for dialect in (None, "http://json-schema.org/draft-07/schema#"):
        for expression, name, valid in (
            (r"^\p{L}+$", "北京", True),
            (r"^\p{L}+$", "123", False),
            ("[", "北京", False),
        ):
            schema: dict = {"type": "object", "properties": {"name": {"type": "string", "pattern": expression}}}
            if dialect is not None:
                schema["$schema"] = dialect
            reg, wrapper, session = _make_mcp_registry(schema)
            result = await reg.execute(wrapper.name, {"name": name})
            assert is_tool_error_result(result) is not valid, f"{dialect}/{expression}/{name}"
            assert session.call_tool.await_count == int(valid)
            if not valid:
                assert ("Invalid tool schema" if expression == "[" else "name:") in result
