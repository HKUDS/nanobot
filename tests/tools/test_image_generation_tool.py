from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from nanobot.agent.tools.image_generation import ImageGenerationTool, ImageGenerationToolConfig
from nanobot.config.loader import set_config_path
from nanobot.config.network import NetworkConfig
from nanobot.config.schema import Config, ProviderConfig
from nanobot.providers.image_generation import GeneratedImageResponse, image_gen_provider_configs

PNG_BYTES = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01"
    b"\x00\x00\x00\x01\x08\x04\x00\x00\x00\xb5\x1c\x0c\x02"
    b"\x00\x00\x00\x0bIDATx\xdacd\xfc\xff\x1f\x00\x03\x03"
    b"\x02\x00\xef\xbf\xa7\xdb\x00\x00\x00\x00IEND\xaeB`\x82"
)
PNG_DATA_URL = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


async def test_dynamic_image_connection_and_overrides_reach_images_api(tmp_path):
    config = Config.model_validate({
        "providers": {"SenseNova": {
            "apiBase": "https://image.test/v1", "apiKey": "fixture",
            "extraHeaders": {"X-Route": "shared", "X-Keep": "yes"},
            "extraBody": {"metadata": {"shared": True}},
        }},
        "tools": {"imageGeneration": {
            "enabled": True, "provider": "SenseNova", "model": "image-model",
            "extraHeaders": {"x-route": "images"},
            "extraBody": {"metadata": {"watermark": False}},
        }},
    })
    before = config.providers.model_dump()
    tool = ImageGenerationTool(
        workspace=tmp_path, config=config.tools.image_generation,
        provider_configs=image_gen_provider_configs(config.providers),
    )
    client = tool._provider_client()
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"data": [{"b64_json": PNG_DATA_URL.split(",", 1)[1]}]})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as transport:
        client._client = transport
        result = await client.generate(prompt="draw water", model=tool.config.model)
    assert result.images == [PNG_DATA_URL]
    assert str(requests[0].url) == "https://image.test/v1/images/generations"
    assert requests[0].headers.get_list("x-route") == ["images"]
    assert requests[0].headers["x-keep"] == "yes"
    assert json.loads(requests[0].content)["metadata"] == {"watermark": False}
    assert config.providers.model_dump() == before
    schema = tool.to_schema()
    config.tools.image_generation.extra_headers = None
    config.tools.image_generation.extra_body = None
    inherited = tool._provider_client()
    assert inherited.extra_headers["X-Route"] == "shared"
    assert inherited.extra_body == {"metadata": {"shared": True}}
    assert tool.to_schema() == schema
    tool.provider_configs.clear()
    assert tool._provider_client() is None


class FakeImageClient:
    instances: list["FakeImageClient"] = []

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        self.calls: list[dict[str, Any]] = []
        self.instances.append(self)

    async def generate(self, **kwargs: Any) -> GeneratedImageResponse:
        self.calls.append(kwargs)
        return GeneratedImageResponse(images=[PNG_DATA_URL], content="", raw={})


@pytest.mark.asyncio
async def test_generate_image_tool_stores_artifact_and_source_images(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    set_config_path(tmp_path / "config.json")
    FakeImageClient.instances = []
    monkeypatch.setattr(
        "nanobot.agent.tools.image_generation.get_image_gen_provider",
        lambda name, connection=None: FakeImageClient if name == "openrouter" else None,
    )
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    tool = ImageGenerationTool(
        workspace=tmp_path,
        config=ImageGenerationToolConfig(enabled=True, max_images_per_turn=2),
        provider_config=ProviderConfig(api_key="sk-or-test"),
    )

    result = await tool.execute(
        prompt="make this blue",
        reference_images=["ref.png"],
        aspect_ratio="16:9",
        image_size="2K",
        count=2,
    )

    payload = json.loads(result)
    artifacts = payload["artifacts"]
    assert len(artifacts) == 2
    assert Path(artifacts[0]["path"]).is_file()
    assert artifacts[0]["source_images"] == [str(ref.resolve())]
    assert artifacts[0]["model"] == "openai/gpt-5.4-image-2"

    fake = FakeImageClient.instances[0]
    assert fake.kwargs["api_key"] == "sk-or-test"
    assert len(fake.calls) == 2
    assert fake.calls[0]["aspect_ratio"] == "16:9"
    assert fake.calls[0]["image_size"] == "2K"


@pytest.mark.asyncio
async def test_generate_image_tool_reports_missing_key(tmp_path: Path) -> None:
    tool = ImageGenerationTool(
        workspace=tmp_path,
        config=ImageGenerationToolConfig(enabled=True),
        provider_config=ProviderConfig(),
    )

    result = await tool.execute(prompt="draw")

    assert result.startswith("Error: OpenRouter API key is not configured")


@pytest.mark.asyncio
async def test_generate_image_tool_selects_aihubmix_provider(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    set_config_path(tmp_path / "config.json")
    FakeImageClient.instances = []
    monkeypatch.setattr(
        "nanobot.agent.tools.image_generation.get_image_gen_provider",
        lambda name, connection=None: FakeImageClient if name == "aihubmix" else None,
    )
    tool = ImageGenerationTool(
        workspace=tmp_path,
        config=ImageGenerationToolConfig(
            enabled=True,
            provider="aihubmix",
            model="gpt-image-2-free",
        ),
        provider_configs={
            "openrouter": ProviderConfig(api_key="sk-or-test"),
            "aihubmix": ProviderConfig(api_key="sk-ahm-test", extra_body={"quality": "low"}),
        },
    )

    result = await tool.execute(prompt="draw a poster", aspect_ratio="3:4")

    payload = json.loads(result)
    assert len(payload["artifacts"]) == 1
    fake = FakeImageClient.instances[0]
    assert fake.kwargs["api_key"] == "sk-ahm-test"
    assert fake.kwargs["extra_body"] == {"quality": "low"}
    assert fake.calls[0]["model"] == "gpt-image-2-free"
    assert fake.calls[0]["aspect_ratio"] == "3:4"


def test_image_generation_tool_passes_provider_proxy_to_client(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    FakeImageClient.instances = []
    monkeypatch.setattr(
        "nanobot.agent.tools.image_generation.get_image_gen_provider",
        lambda name, connection=None: FakeImageClient if name == "openai_codex" else None,
    )
    proxy = "http://127.0.0.1:23458"
    tool = ImageGenerationTool(
        workspace=tmp_path,
        config=ImageGenerationToolConfig(
            enabled=True,
            provider="openai_codex",
            model="openai-codex/gpt-image-2",
        ),
        provider_configs={"openai_codex": ProviderConfig(use_proxy=True)},
        network=NetworkConfig(proxy=proxy),
    )

    client = tool._provider_client()

    assert client is not None
    assert FakeImageClient.instances[0].kwargs["proxy"] == proxy


@pytest.mark.asyncio
async def test_generate_image_tool_reports_missing_aihubmix_key(tmp_path: Path) -> None:
    tool = ImageGenerationTool(
        workspace=tmp_path,
        config=ImageGenerationToolConfig(enabled=True, provider="aihubmix"),
        provider_configs={"aihubmix": ProviderConfig()},
    )

    result = await tool.execute(prompt="draw")

    assert result.startswith("Error: AIHubMix API key is not configured")


@pytest.mark.asyncio
async def test_generate_image_tool_allows_ollama_without_api_key(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    set_config_path(tmp_path / "config.json")
    FakeImageClient.instances = []
    monkeypatch.setattr(
        "nanobot.agent.tools.image_generation.get_image_gen_provider",
        lambda name, connection=None: FakeImageClient if name == "ollama" else None,
    )
    tool = ImageGenerationTool(
        workspace=tmp_path,
        config=ImageGenerationToolConfig(
            enabled=True,
            provider="ollama",
            model="x/z-image-turbo",
        ),
        provider_configs={"ollama": ProviderConfig(api_base="http://localhost:11434/v1")},
    )

    result = await tool.execute(prompt="draw a cat")

    payload = json.loads(result)
    assert len(payload["artifacts"]) == 1

    fake = FakeImageClient.instances[0]
    assert fake.kwargs["api_key"] is None
    assert fake.kwargs["api_base"] == "http://localhost:11434/v1"
    assert fake.calls[0]["aspect_ratio"] == "1:1"
    assert fake.calls[0]["image_size"] == "1K"


@pytest.mark.asyncio
async def test_generate_image_tool_reports_missing_zhipu_key(tmp_path: Path) -> None:
    tool = ImageGenerationTool(
        workspace=tmp_path,
        config=ImageGenerationToolConfig(
            enabled=True,
            provider="zhipu",
            model="glm-image",
        ),
        provider_configs={"zhipu": ProviderConfig(api_base="https://open.bigmodel.cn/api/paas/v4")},
    )

    result = await tool.execute(prompt="draw a cat")

    assert result.startswith("Error: Zhipu API key is not configured")


@pytest.mark.asyncio
async def test_generate_image_tool_rejects_reference_outside_workspace(tmp_path: Path) -> None:
    set_config_path(tmp_path / "config.json")
    outside = tmp_path.parent / "outside.png"
    outside.write_bytes(PNG_BYTES)
    tool = ImageGenerationTool(
        workspace=tmp_path,
        config=ImageGenerationToolConfig(enabled=True),
        provider_config=ProviderConfig(api_key="sk-or-test"),
    )

    result = await tool.execute(prompt="edit", reference_images=[str(outside)])

    assert "reference_images must be inside the workspace" in result


def test_image_generation_tool_enforces_sandbox_and_file_exclusions(tmp_path: Path) -> None:
    from nanobot.agent.tools.context import ToolContext
    from nanobot.agent.tools.shell_config import ExecToolConfig
    from nanobot.config.schema import ProvidersConfig, ToolsConfig
    from nanobot.execution.files import exclude_file_paths
    from nanobot.providers.image_generation import ImageGenerationError
    from nanobot.security.workspace_access import (
        bind_workspace_scope,
        build_workspace_scope,
        reset_workspace_scope,
    )

    workspace = tmp_path / "workspace"
    project = tmp_path / "project"
    outside = tmp_path / "outside"
    (workspace / "memory").mkdir(parents=True)
    project.mkdir()
    outside.mkdir()
    outside_png = outside / "secret.png"
    outside_png.write_bytes(PNG_BYTES)
    private_png = workspace / "memory" / "private.png"
    private_png.write_bytes(PNG_BYTES)

    ctx = ToolContext(
        config=ToolsConfig(
            restrict_to_workspace=False,
            image_generation=ImageGenerationToolConfig(enabled=True),
            exec=ExecToolConfig(sandbox="seatbelt"),
        ),
        workspace=str(workspace),
        providers_config=ProvidersConfig(),
    )
    tool = ImageGenerationTool.create(ctx)
    assert isinstance(tool, ImageGenerationTool)

    # 1. WebUI full-access scope cannot bypass exec.sandbox workspace containment.
    token = bind_workspace_scope(build_workspace_scope(project, "full"))
    try:
        with pytest.raises(ImageGenerationError, match="inside the workspace"):
            tool._resolve_reference_image(str(outside_png))
    finally:
        reset_workspace_scope(token)

    # 2. Transient-session exclude_file_paths blocks private memory images.
    with exclude_file_paths(workspace / "memory"):
        with pytest.raises(ImageGenerationError):
            tool._resolve_reference_image("memory/private.png")
