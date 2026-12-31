import subprocess
import sys
from importlib import import_module

import pytest

_BOUNDARY_SCRIPTS = {
    "config_base": """
import sys
from nanobot.config_base import Base
print("nanobot.config.schema" in sys.modules)
""",
    "config_validation": """
import importlib.abc
import sys

class RuntimeImportBlocker(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path, target=None):
        config_modules = {
            'nanobot.agent', 'nanobot.agent.tools',
            'nanobot.agent.tools.cli_apps_config',
            'nanobot.agent.tools.filesystem_config',
            'nanobot.agent.tools.image_generation_config',
            'nanobot.agent.tools.shell_config',
            'nanobot.agent.tools.web_config',
        }
        if fullname in config_modules:
            return None
        forbidden = (
            'nanobot.agent', 'nanobot.apps', 'nanobot.channels',
            'nanobot.cli', 'nanobot.session', 'nanobot.webui', 'nanobot.providers.base',
        )
        if any(fullname == name or fullname.startswith(name + '.') for name in forbidden):
            raise AssertionError('configuration imported runtime implementation: ' + fullname)

sys.meta_path.insert(0, RuntimeImportBlocker())
from nanobot.config import Config
from nanobot.config.schema import ModelPresetConfig

config = Config.model_validate({'tools': {
    'exec': {'timeout': 37},
    'imageGeneration': {
        'enabled': True,
        'extraHeaders': {'X-Image-Mode': 'test'},
        'extraBody': {'quality': 'high', 'provider': {'order': ['example']}},
    },
}})
assert config.tools.exec.timeout == 37
restored = Config.model_validate_json(config.model_dump_json(by_alias=True))
assert restored.tools.exec.timeout == 37
assert restored.tools.image_generation.enabled is True
assert restored.tools.image_generation.extra_headers == {'X-Image-Mode': 'test'}
assert restored.tools.image_generation.extra_body == {
    'quality': 'high', 'provider': {'order': ['example']},
}
assert Config.model_json_schema()['properties']['tools']
assert ModelPresetConfig(model='example').to_generation_settings().max_tokens == 8192
""",
    "public_tool_contracts": """
import sys
from nanobot.agent.tools import Tool, ToolResult, tool_parameters
from nanobot.agent.tools.base import Tool as BaseTool

assert Tool is BaseTool
assert callable(tool_parameters)
assert ToolResult
assert 'nanobot.agent.loop' not in sys.modules
assert 'nanobot.agent.runner' not in sys.modules
assert 'nanobot.agent.tools.shell' not in sys.modules
""",
}


@pytest.fixture(scope="module")
def boundary_subprocesses() -> dict[str, tuple[int, str, str]]:
    procs = {
        name: subprocess.Popen(
            [sys.executable, "-c", code],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for name, code in _BOUNDARY_SCRIPTS.items()
    }
    results: dict[str, tuple[int, str, str]] = {}
    try:
        for name, proc in procs.items():
            stdout, stderr = proc.communicate(timeout=30)
            results[name] = (proc.returncode, stdout, stderr)
    finally:
        for proc in procs.values():
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    return results


def test_config_base_import_does_not_load_config_schema(boundary_subprocesses):
    returncode, stdout, stderr = boundary_subprocesses["config_base"]
    assert returncode == 0, stderr
    assert stdout.strip() == "False"


def test_config_validation_and_schema_generation_do_not_import_runtime_implementations(
    boundary_subprocesses,
):
    returncode, _, stderr = boundary_subprocesses["config_validation"]
    assert returncode == 0, stderr


def test_public_tool_contracts_can_be_imported_without_agent_execution(boundary_subprocesses):
    returncode, _, stderr = boundary_subprocesses["public_tool_contracts"]
    assert returncode == 0, stderr


@pytest.mark.parametrize(
    ("module", "names"),
    [
        ("cli_apps", ("CliAppsToolConfig",)),
        ("filesystem", ("FileToolsConfig",)),
        ("image_generation", ("ImageGenerationToolConfig",)),
        ("shell", ("ExecToolConfig",)),
        ("web", ("WebSearchConfig", "WebFetchConfig", "WebToolsConfig")),
    ],
)
def test_tool_config_imports_keep_the_same_public_class(module, names):
    contracts = import_module(f"nanobot.agent.tools.{module}_config")
    aggregate = import_module("nanobot.config.schema")
    implementation = import_module(f"nanobot.agent.tools.{module}")
    for name in names:
        assert getattr(implementation, name) is getattr(contracts, name)
        assert getattr(aggregate, name) is getattr(contracts, name)
