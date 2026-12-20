from __future__ import annotations

import base64
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from nanobot.providers.image_generation import (
    AIHubMixImageGenerationClient,
    CodexImageGenerationClient,
    CustomImageGenerationClient,
    GeminiImageGenerationClient,
    GeneratedImageResponse,
    ImageGenerationError,
    MiniMaxImageGenerationClient,
    ModelScopeImageGenerationClient,
    OllamaImageGenerationClient,
    OpenAIImageGenerationClient,
    OpenRouterImageGenerationClient,
    StepFunImageGenerationClient,
    ZhipuImageGenerationClient,
)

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
RAW_B64 = PNG_DATA_URL.removeprefix("data:image/png;base64,")
JPEG_BYTES = b"\xff\xd8\xff\xe0" + b"0" * 12


class FakeResponse:
    def __init__(
        self,
        payload: dict[str, Any],
        status_code: int = 200,
        content: bytes = b"",
    ) -> None:
        self._payload = payload
        self.status_code = status_code
        self.text = str(payload)
        self.content = content

        self.request = httpx.Request("POST", "https://openrouter.ai/api/v1/images")

    def json(self) -> dict[str, Any]:
        return self._payload

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            response = httpx.Response(self.status_code, request=self.request, text=self.text)
            raise httpx.HTTPStatusError("failed", request=self.request, response=response)


class FakeClient:
    def __init__(
        self,
        response: FakeResponse | list[FakeResponse],
        get_response: FakeResponse | None = None,
    ) -> None:
        self.responses = response if isinstance(response, list) else [response]
        self.get_response = get_response if get_response is not None else self.responses[0]
        self.calls: list[dict[str, Any]] = []
        self.get_calls: list[dict[str, Any]] = []

    async def post(self, url: str, **kwargs: Any) -> FakeResponse:
        self.calls.append({"url": url, **kwargs})
        return self.responses[min(len(self.calls) - 1, len(self.responses) - 1)]

    async def get(self, url: str, **kwargs: Any) -> FakeResponse:
        self.get_calls.append({"url": url, **kwargs})
        return self.get_response


class ModelScopeFakeClient:
    """Fake httpx client for ModelScope async task pattern.

    Returns submit_response for POST, and serves poll_responses in sequence
    for GET /tasks/{id} calls. Image download GETs return PNG content.
    """

    def __init__(
        self,
        submit_response: FakeResponse,
        poll_responses: list[FakeResponse],
        download_content: bytes = PNG_BYTES,
    ) -> None:
        self.submit_response = submit_response
        self.poll_responses = poll_responses
        self.poll_idx = 0
        self.download_content = download_content
        self.calls: list[dict[str, Any]] = []
        self.get_calls: list[dict[str, Any]] = []

    async def post(self, url: str, **kwargs: Any) -> FakeResponse:
        self.calls.append({"url": url, **kwargs})
        return self.submit_response

    async def get(self, url: str, **kwargs: Any) -> FakeResponse:
        self.get_calls.append({"url": url, **kwargs})
        if "/tasks/" in url:
            idx = min(self.poll_idx, len(self.poll_responses) - 1)
            resp = self.poll_responses[idx]
            self.poll_idx += 1
            return resp
        return FakeResponse({}, content=self.download_content)


def _gemini_flash_image_response() -> FakeResponse:
    return FakeResponse(
        {
            "candidates": [
                {"content": {"parts": [{"inlineData": {"mimeType": "image/png", "data": RAW_B64}}]}}
            ]
        }
    )


@pytest.fixture(autouse=True)
def generated_image_downloads(monkeypatch) -> list[tuple[str, str | None]]:
    """Keep provider response parsing tests independent from outbound HTTP."""
    downloads: list[tuple[str, str | None]] = []

    async def download(url: str, *, proxy: str | None = None) -> str:
        downloads.append((url, proxy))
        return PNG_DATA_URL

    monkeypatch.setattr(
        "nanobot.providers.image_generation._download_image_data_url",
        download,
    )
    return downloads


@pytest.fixture(autouse=True)
def _modelscope_fast_poll(monkeypatch) -> None:
    """Skip the real asyncio.sleep between ModelScope poll attempts."""
    monkeypatch.setattr(
        "nanobot.providers.image_generation._MODELSCOPE_POLL_INTERVAL_S", 0.0
    )


@pytest.fixture
def codex_oauth(monkeypatch):
    calls: list[dict[str, Any]] = []

    def get_token(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(account_id="acct-123", access="oauth-token")

    monkeypatch.setitem(sys.modules, "oauth_cli_kit", SimpleNamespace(get_token=get_token))
    return calls


@pytest.mark.asyncio
async def test_openrouter_image_generation_contract(tmp_path: Path) -> None:
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    model = "openai/gpt-5.4-image-2"
    fake = FakeClient(
        FakeResponse(
            {
                "data": [{"b64_json": RAW_B64, "media_type": "image/png"}]
            }
        ),
        get_response=FakeResponse(
            {
                "data": [
                    {
                        "id": model,
                        "supported_parameters": {
                            "aspect_ratio": {"values": ["1:1", "16:9"]},
                            "resolution": {"values": ["1K", "2K", "4K"]},
                        },
                    }
                ]
            }
        ),
    )
    client = OpenRouterImageGenerationClient(
        api_key="sk-or-test",
        api_base="https://openrouter.ai/api/v1/",
        extra_headers={"X-Test": "1"},
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="make this blue",
        model=model,
        reference_images=[str(ref)],
        aspect_ratio="16:9",
        image_size="2K",
    )

    assert isinstance(response, GeneratedImageResponse)
    assert response.images == [PNG_DATA_URL]
    assert response.content == ""

    assert fake.get_calls[0]["url"] == "https://openrouter.ai/api/v1/images/models"
    assert "Authorization" not in fake.get_calls[0]["headers"]
    call = fake.calls[0]
    assert call["url"] == "https://openrouter.ai/api/v1/images"
    assert call["headers"]["Authorization"] == "Bearer sk-or-test"
    assert call["headers"]["X-Test"] == "1"
    body = call["json"]
    assert body["model"] == model
    assert body["prompt"] == "make this blue"
    assert body["stream"] is False
    assert body["aspect_ratio"] == "16:9"
    assert body["resolution"] == "2K"
    assert body["input_references"][0]["type"] == "image_url"
    assert body["input_references"][0]["image_url"]["url"].startswith("data:image/png;base64,")

    # Missing images in response
    no_img_client = OpenRouterImageGenerationClient(
        api_key="sk-or-test",
        client=FakeClient(  # type: ignore[arg-type]
            FakeResponse({"data": []}),
            get_response=FakeResponse({"data": [{"id": "model", "supported_parameters": {}}]}),
        ),
    )
    with pytest.raises(ImageGenerationError, match="returned no images"):
        await no_img_client.generate(prompt="draw", model="model")

    # Missing API key
    with pytest.raises(ImageGenerationError, match="API key"):
        await OpenRouterImageGenerationClient(api_key=None).generate(prompt="draw", model="model")


@pytest.mark.asyncio
async def test_openrouter_extra_body_controls_native_image_configuration() -> None:
    model = "openai/gpt-5.4-image-2"
    fake = FakeClient(
        FakeResponse({"data": [{"b64_json": RAW_B64}]}),
        get_response=FakeResponse(
            {
                "data": [
                    {
                        "id": model,
                        "supported_parameters": {
                            "aspect_ratio": {"values": ["1:1", "16:9"]},
                            "resolution": {"values": ["1K", "4K"]},
                        },
                    }
                ]
            }
        ),
    )
    client = OpenRouterImageGenerationClient(
        api_key="sk-or-test",
        extra_body={
            "resolution": "4K",
            "aspect_ratio": "16:9",
            "quality": "high",
            "n": 2,
        },
        client=fake,  # type: ignore[arg-type]
    )

    await client.generate(
        prompt="draw",
        model=model,
        aspect_ratio="1:1",
        image_size="1K",
    )

    body = fake.calls[0]["json"]
    assert body["resolution"] == "4K"
    assert body["aspect_ratio"] == "16:9"
    assert body["quality"] == "high"
    assert body["n"] == 2
    assert "size" not in body


@pytest.mark.asyncio
async def test_openrouter_uses_native_images_endpoint() -> None:
    model = "openai/gpt-5.4-image-2"
    fake = FakeClient(
        FakeResponse({"data": [{"b64_json": RAW_B64}]}),
        get_response=FakeResponse(
            {
                "data": [
                    {
                        "id": model,
                        "supported_parameters": {},
                    }
                ]
            }
        ),
    )
    client = OpenRouterImageGenerationClient(
        api_key="sk-or-test",
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="draw",
        model=model,
        aspect_ratio="1:1",
        image_size="1K",
    )

    assert response.images == [PNG_DATA_URL]
    assert response.content == ""
    assert len(fake.calls) == 1
    assert fake.calls[0]["url"] == "https://openrouter.ai/api/v1/images"
    assert "/chat/completions" not in fake.calls[0]["url"]


@pytest.mark.asyncio
async def test_openrouter_capability_lookup_failure_allows_request() -> None:
    model = "openai/gpt-5.4-image-2"
    fake = FakeClient(
        FakeResponse({"data": [{"b64_json": RAW_B64, "media_type": "image/png"}]}),
        get_response=FakeResponse({"error": "lookup failed"}, status_code=500),
    )
    client = OpenRouterImageGenerationClient(api_key="sk-or-test", client=fake)  # type: ignore[arg-type]

    response = await client.generate(
        prompt="draw",
        model=model,
        aspect_ratio="16:9",
        image_size="2K",
    )

    assert response.images == [PNG_DATA_URL]
    assert fake.get_calls[0]["url"] == "https://openrouter.ai/api/v1/images/models"
    body = fake.calls[0]["json"]
    assert body["model"] == model
    assert "aspect_ratio" not in body
    assert "resolution" not in body


@pytest.mark.asyncio
async def test_openrouter_missing_or_malformed_supported_parameters_omits_optional_fields() -> None:
    model = "openai/gpt-5.4-image-2"
    fake = FakeClient(
        FakeResponse({"data": [{"b64_json": RAW_B64, "media_type": "image/png"}]}),
        get_response=FakeResponse({"data": [{"id": model}]}),
    )
    client = OpenRouterImageGenerationClient(api_key="sk-or-test", client=fake)  # type: ignore[arg-type]

    await client.generate(
        prompt="draw",
        model=model,
        aspect_ratio="16:9",
        image_size="2K",
    )

    body = fake.calls[0]["json"]
    assert "aspect_ratio" not in body
    assert "resolution" not in body

    fake = FakeClient(
        FakeResponse({"data": [{"b64_json": RAW_B64, "media_type": "image/png"}]}),
        get_response=FakeResponse(
            {
                "data": [
                    {
                        "id": model,
                        "supported_parameters": {
                            "aspect_ratio": {"values": "not-a-list"},
                            "resolution": {"values": {"bad": "shape"}},
                        },
                    }
                ]
            }
        ),
    )
    client = OpenRouterImageGenerationClient(api_key="sk-or-test", client=fake)  # type: ignore[arg-type]

    await client.generate(
        prompt="draw",
        model=model,
        aspect_ratio="16:9",
        image_size="2K",
    )

    body = fake.calls[0]["json"]
    assert "aspect_ratio" not in body
    assert "resolution" not in body


@pytest.mark.asyncio
async def test_openrouter_unsupported_optional_fields_are_dropped() -> None:
    model = "openai/gpt-5.4-image-2"
    fake = FakeClient(
        FakeResponse({"data": [{"b64_json": RAW_B64, "media_type": "image/png"}]}),
        get_response=FakeResponse(
            {
                "data": [
                    {
                        "id": model,
                        "supported_parameters": {
                            "aspect_ratio": {"values": ["1:1"]},
                            "resolution": {"values": ["1K"]},
                        },
                    }
                ]
            }
        ),
    )
    client = OpenRouterImageGenerationClient(api_key="sk-or-test", client=fake)  # type: ignore[arg-type]

    await client.generate(
        prompt="draw",
        model=model,
        aspect_ratio="16:9",
        image_size="2K",
    )

    body = fake.calls[0]["json"]
    assert "aspect_ratio" not in body
    assert "resolution" not in body


@pytest.mark.asyncio
async def test_openrouter_headers_and_jpeg_response_are_native() -> None:
    raw_b64 = base64.b64encode(JPEG_BYTES).decode("ascii")
    model = "openai/gpt-5.4-image-2"
    fake = FakeClient(
        FakeResponse({"data": [{"b64_json": raw_b64, "media_type": "image/jpeg"}]}),
        get_response=FakeResponse(
            {
                "data": [
                    {
                        "id": model,
                        "supported_parameters": {
                            "aspect_ratio": {"values": ["16:9"]},
                            "resolution": {"values": ["2K"]},
                        },
                    }
                ]
            }
        ),
    )
    client = OpenRouterImageGenerationClient(
        api_key="sk-or-test",
        extra_headers={
            "X-Test": "1",
            "HTTP-Referer": "https://example.com",
            "X-OpenRouter-Title": "custom-title",
        },
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="draw",
        model=model,
        aspect_ratio="16:9",
        image_size="2K",
    )

    assert response.images == [f"data:image/jpeg;base64,{raw_b64}"]
    headers = fake.calls[0]["headers"]
    assert headers["Authorization"] == "Bearer sk-or-test"
    assert headers["Content-Type"] == "application/json"
    assert headers["HTTP-Referer"] == "https://example.com"
    assert headers["X-OpenRouter-Title"] == "custom-title"
    assert headers["X-OpenRouter-Categories"] == "cli-agent,personal-agent"
    assert headers["X-Test"] == "1"


@pytest.mark.asyncio
async def test_ollama_image_generation_contract() -> None:
    fake = FakeClient(FakeResponse({"image": RAW_B64}))
    client = OllamaImageGenerationClient(
        api_key="ollama-test",
        api_base="http://localhost:11434/v1/",
        extra_headers={"X-Test": "1"},
        extra_body={"seed": 123},
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="a sunset",
        model="x/z-image-turbo",
        aspect_ratio="16:9",
        image_size="1K",
    )

    assert response.images == [PNG_DATA_URL]
    assert response.content == ""
    call = fake.calls[0]
    assert call["url"] == "http://localhost:11434/api/generate"
    assert call["headers"]["Authorization"] == "Bearer ollama-test"
    assert call["headers"]["X-Test"] == "1"
    body = call["json"]
    assert body["model"] == "x/z-image-turbo"
    assert body["prompt"] == "a sunset"
    assert body["width"] == 1024
    assert body["height"] == 576
    assert body["steps"] == 0
    assert body["stream"] is False
    assert body["seed"] == 123

    # Reference images are rejected
    with pytest.raises(ImageGenerationError, match="reference images"):
        await OllamaImageGenerationClient(api_key=None).generate(
            prompt="edit this",
            model="x/z-image-turbo",
            reference_images=["ref.png"],
        )


@pytest.mark.asyncio
async def test_aihubmix_generation_edit_and_proxy_kwargs(tmp_path: Path) -> None:
    # Generation payload
    fake = FakeClient(FakeResponse({"output": {"b64_json": [{"bytesBase64": RAW_B64}]}}))
    client = AIHubMixImageGenerationClient(
        api_key="sk-ahm-test",
        api_base="https://aihubmix.com/v1/",
        extra_headers={"APP-Code": "nanobot"},
        extra_body={"quality": "low"},
        client=fake,  # type: ignore[arg-type]
    )
    response = await client.generate(
        prompt="draw a logo",
        model="gpt-image-2-free",
        aspect_ratio="16:9",
        image_size="1K",
    )
    assert response.images == [PNG_DATA_URL]
    call = fake.calls[0]
    assert call["url"] == "https://aihubmix.com/v1/models/openai/gpt-image-2-free/predictions"
    assert call["headers"]["Authorization"] == "Bearer sk-ahm-test"
    assert call["headers"]["APP-Code"] == "nanobot"
    assert call["json"] == {
        "input": {
            "prompt": "draw a logo",
            "n": 1,
            "size": "1536x1024",
            "quality": "low",
        }
    }

    # Edit payload with reference image
    edit_fake = FakeClient(FakeResponse({"output": [{"b64_json": RAW_B64}]}))
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    edit_client = AIHubMixImageGenerationClient(api_key="sk-ahm-test", client=edit_fake)  # type: ignore[arg-type]
    edit_response = await edit_client.generate(
        prompt="edit this",
        model="gpt-image-2-free",
        reference_images=[str(ref)],
        aspect_ratio="1:1",
    )
    assert edit_response.images == [PNG_DATA_URL]
    edit_call = edit_fake.calls[0]
    assert edit_call["url"] == "https://aihubmix.com/v1/models/openai/gpt-image-2-free/predictions"
    assert edit_call["json"]["input"]["prompt"] == "edit this"
    assert edit_call["json"]["input"]["n"] == 1
    assert edit_call["json"]["input"]["size"] == "1024x1024"
    assert edit_call["json"]["input"]["image"].startswith("data:image/png;base64,")

    # Explicit proxy kwargs on base provider HTTP client helper
    proxy = "http://127.0.0.1:23458"
    proxy_client = AIHubMixImageGenerationClient(api_key="sk-ahm-test", proxy=proxy)
    assert proxy_client._http_client_kwargs() == {
        "timeout": proxy_client.timeout,
        "proxy": proxy,
        "trust_env": False,
    }


@pytest.mark.asyncio
async def test_aihubmix_response_url_download_and_detected_mime(
    generated_image_downloads: list[tuple[str, str | None]],
) -> None:
    # URL download uses configured proxy
    url_fake = FakeClient(FakeResponse({"data": [{"url": "https://cdn.example/image.png"}]}))
    url_fake.get_response = FakeResponse({}, content=PNG_BYTES)
    proxy = "http://127.0.0.1:23458"
    url_client = AIHubMixImageGenerationClient(
        api_key="sk-ahm-test",
        proxy=proxy,
        client=url_fake,  # type: ignore[arg-type]
    )
    url_response = await url_client.generate(prompt="draw", model="gpt-image-2-free")
    assert url_response.images[0].startswith("data:image/png;base64,")
    assert generated_image_downloads == [("https://cdn.example/image.png", proxy)]

    # Base64 JPEG detects image/jpeg mime type
    jpeg_b64 = base64.b64encode(JPEG_BYTES).decode("ascii")
    mime_fake = FakeClient(FakeResponse({"output": {"b64_json": jpeg_b64}}))
    mime_client = AIHubMixImageGenerationClient(api_key="sk-ahm-test", client=mime_fake)  # type: ignore[arg-type]
    mime_response = await mime_client.generate(prompt="draw", model="gpt-image-2-free")
    assert mime_response.images == [f"data:image/jpeg;base64,{jpeg_b64}"]


@pytest.mark.asyncio
async def test_gemini_imagen_payload_and_aspect_ratio_filtering() -> None:
    fake = FakeClient(
        FakeResponse({"predictions": [{"bytesBase64Encoded": RAW_B64, "mimeType": "image/png"}]})
    )
    client = GeminiImageGenerationClient(
        api_key="AIza-test",
        api_base="https://generativelanguage.googleapis.com/v1beta",
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="a sunset",
        model="imagen-4.0-generate-001",
        aspect_ratio="16:9",
    )

    assert response.images == [PNG_DATA_URL]
    assert response.content == ""
    call = fake.calls[0]
    assert call["url"].endswith(":predict")
    assert call["headers"]["x-goog-api-key"] == "AIza-test"
    assert "params" not in call
    body = call["json"]
    assert body["instances"] == [{"prompt": "a sunset"}]
    assert body["parameters"]["sampleCount"] == 1
    assert body["parameters"]["aspectRatio"] == "16:9"

    # Unsupported aspect ratio is omitted
    await client.generate(prompt="a sunset", model="imagen-4.0-generate-001", aspect_ratio="2:3")
    assert "aspectRatio" not in fake.calls[1]["json"]["parameters"]


@pytest.mark.asyncio
async def test_gemini_flash_payload_and_reference_images(tmp_path: Path) -> None:
    fake = FakeClient(
        FakeResponse(
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"text": "here is your image"},
                                {"inlineData": {"mimeType": "image/png", "data": RAW_B64}},
                            ]
                        }
                    }
                ]
            }
        )
    )
    client = GeminiImageGenerationClient(
        api_key="AIza-test",
        api_base="https://generativelanguage.googleapis.com/v1beta",
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="draw a cat",
        model="gemini-2.0-flash-preview-image-generation",
    )
    assert response.images == [PNG_DATA_URL]
    assert response.content == "here is your image"
    call = fake.calls[0]
    assert call["url"].endswith(":generateContent")
    assert call["headers"]["x-goog-api-key"] == "AIza-test"
    assert "params" not in call
    body = call["json"]
    assert body["generationConfig"]["responseModalities"] == ["TEXT", "IMAGE"]
    assert body["contents"][0]["parts"][-1] == {"text": "draw a cat"}

    # Reference images are attached as inlineData before the prompt text
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    ref_fake = FakeClient(_gemini_flash_image_response())
    ref_client = GeminiImageGenerationClient(api_key="AIza-test", client=ref_fake)  # type: ignore[arg-type]
    ref_response = await ref_client.generate(
        prompt="edit this",
        model="gemini-2.0-flash-preview-image-generation",
        reference_images=[str(ref)],
    )
    assert ref_response.images == [PNG_DATA_URL]
    parts = ref_fake.calls[0]["json"]["contents"][0]["parts"]
    assert parts[0]["inlineData"]["mimeType"] == "image/png"
    assert parts[0]["inlineData"]["data"].startswith("iVBOR")
    assert parts[1] == {"text": "edit this"}


@pytest.mark.asyncio
async def test_gemini_flash_image_config_scoping() -> None:
    # Forwards both aspect_ratio and image_size on supported model
    fake = FakeClient(_gemini_flash_image_response())
    client = GeminiImageGenerationClient(api_key="AIza-test", client=fake)  # type: ignore[arg-type]
    await client.generate(
        prompt="draw a cat",
        model="gemini-3-pro-image",
        aspect_ratio="16:9",
        image_size="2K",
    )
    assert fake.calls[-1]["json"]["generationConfig"]["imageConfig"] == {
        "aspectRatio": "16:9",
        "imageSize": "2K",
    }

    # Omits unsupported image_size while preserving aspect_ratio
    for aspect_ratio, model in [
        ("4:3", "gemini-2.5-flash-image"),
        ("16:9", "gemini-2.0-flash-preview-image-generation"),
    ]:
        await client.generate(
            prompt="draw a cat",
            model=model,
            aspect_ratio=aspect_ratio,
            image_size="1K",
        )
        assert fake.calls[-1]["json"]["generationConfig"]["imageConfig"] == {
            "aspectRatio": aspect_ratio
        }, f"unexpected imageConfig for {model} ({aspect_ratio})"

    # Scopes extreme aspect ratios by model
    for model, aspect_ratio, expected in [
        ("gemini-3.1-flash-image", "1:8", {"aspectRatio": "1:8"}),
        ("gemini-3.1-flash-lite-image", "4:1", {"aspectRatio": "4:1"}),
        ("gemini-3-pro-image", "1:8", None),
        ("gemini-2.5-flash-image", "4:1", None),
    ]:
        await client.generate(prompt="draw a cat", model=model, aspect_ratio=aspect_ratio)
        actual = fake.calls[-1]["json"]["generationConfig"].get("imageConfig")
        assert actual == expected, f"model={model}, aspect_ratio={aspect_ratio}"

    # Scopes image_size by model
    for model, image_size, expected in [
        ("gemini-3-pro-image", "512", None),
        ("gemini-3-pro", "2K", None),
        ("gemini-3.1-flash-lite-image", "2K", None),
        ("gemini-3.1-flash-lite-image", "1K", {"imageSize": "1K"}),
        ("gemini-3.1-flash-image", "512", {"imageSize": "512"}),
    ]:
        await client.generate(prompt="draw a cat", model=model, image_size=image_size)
        actual = fake.calls[-1]["json"]["generationConfig"].get("imageConfig")
        assert actual == expected, f"model={model}, image_size={image_size}"

    # Drops unsupported hints completely (1:8 invalid on Pro; 1024x1024 invalid Gemini size token)
    await client.generate(
        prompt="draw a cat",
        model="gemini-3-pro-image",
        aspect_ratio="1:8",
        image_size="1024x1024",
    )
    assert "imageConfig" not in fake.calls[-1]["json"]["generationConfig"]


@pytest.mark.asyncio
async def test_gemini_defaults_and_errors() -> None:
    default_client = GeminiImageGenerationClient(api_key="AIza-test")
    assert default_client.api_base == "https://generativelanguage.googleapis.com/v1beta"

    with pytest.raises(ImageGenerationError, match="API key"):
        await GeminiImageGenerationClient(api_key=None).generate(
            prompt="draw",
            model="imagen-4.0-generate-001",
        )

    fake = FakeClient(FakeResponse({"candidates": [{"content": {"parts": [{"text": "sorry"}]}}]}))
    no_img_client = GeminiImageGenerationClient(api_key="AIza-test", client=fake)  # type: ignore[arg-type]
    with pytest.raises(ImageGenerationError, match="returned no images"):
        await no_img_client.generate(
            prompt="draw",
            model="gemini-2.0-flash-preview-image-generation",
        )


@pytest.mark.asyncio
async def test_minimax_legacy_generation_reference_and_mime(tmp_path: Path) -> None:
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    fake = FakeClient(FakeResponse({"data": {"image_base64": [RAW_B64]}}))
    client = MiniMaxImageGenerationClient(
        api_key="sk-mm-test",
        api_base="https://api.minimaxi.com/v1/",
        extra_headers={"X-Test": "1"},
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="draw a character",
        model="image-01",
        reference_images=[str(ref)],
        aspect_ratio="21:9",
    )

    assert response.images == [PNG_DATA_URL]
    call = fake.calls[0]
    assert call["url"] == "https://api.minimaxi.com/v1/image_generation"
    assert call["headers"]["Authorization"] == "Bearer sk-mm-test"
    assert call["headers"]["X-Test"] == "1"
    body = call["json"]
    assert body["model"] == "image-01"
    assert body["prompt"] == "draw a character"
    assert body["response_format"] == "base64"
    assert body["aspect_ratio"] == "21:9"
    assert body["subject_reference"][0]["type"] == "character"
    assert body["subject_reference"][0]["image_file"].startswith("data:image/png;base64,")

    # Detected JPEG mime type for raw base64 response
    jpeg_b64 = base64.b64encode(JPEG_BYTES).decode("ascii")
    mime_fake = FakeClient(FakeResponse({"data": {"image_base64": [jpeg_b64]}}))
    mime_client = MiniMaxImageGenerationClient(api_key="sk-mm-test", client=mime_fake)  # type: ignore[arg-type]
    mime_response = await mime_client.generate(prompt="draw", model="image-01")
    assert mime_response.images == [f"data:image/jpeg;base64,{jpeg_b64}"]


@pytest.mark.asyncio
async def test_minimax_h3_generation_edit_and_url_download(
    tmp_path: Path,
    generated_image_downloads: list[tuple[str, str | None]],
) -> None:
    fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    client = MiniMaxImageGenerationClient(api_key="test", client=fake)  # type: ignore[arg-type]
    result = await client.generate(
        prompt="draw",
        model="MiniMax-H3-Image",
        aspect_ratio="16:9",
        image_size="2K",
    )
    assert result.images == [PNG_DATA_URL]
    assert fake.calls[-1]["url"].endswith("/v1/images/generations")
    assert fake.calls[-1]["json"] == {
        "model": "MiniMax-H3-Image",
        "prompt": "draw",
        "response_format": "b64_json",
        "aspect_ratio": "16:9",
        "area": "2K",
    }

    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    await client.generate(
        prompt="edit",
        model="MiniMax-H3-Image-Highspeed",
        reference_images=[str(ref)],
        aspect_ratio="1:1",
        image_size="2720x1536",
    )
    body = fake.calls[-1]["json"]
    assert fake.calls[-1]["url"].endswith("/v1/images/edits")
    assert body["size"] == "2720x1536"
    assert "area" not in body and "aspect_ratio" not in body
    assert body["images"] == [
        {"image_url": "data:image/png;base64," + base64.b64encode(PNG_BYTES).decode("ascii")}
    ]

    # Partial response with an error item + downloadable URL
    partial_fake = FakeClient(
        FakeResponse(
            {"data": [{"error": {"message": "failed"}}, {"url": "https://example.com/image.png"}]}
        )
    )
    partial_client = MiniMaxImageGenerationClient(
        api_key="test",
        client=partial_fake,  # type: ignore[arg-type]
        proxy="http://proxy",
    )
    partial_result = await partial_client.generate(prompt="draw", model="MiniMax-H3-Image")
    assert partial_result.images == [PNG_DATA_URL]
    assert generated_image_downloads == [("https://example.com/image.png", "http://proxy")]


@pytest.mark.asyncio
async def test_minimax_h3_validation_and_timeout_guards(monkeypatch: pytest.MonkeyPatch) -> None:
    # Invalid sizes fail before any HTTP request
    for size, ratio in [("100x100", "1:1"), ("2K", "4:1"), ("3K", "1:1")]:
        fake = FakeClient(FakeResponse({}))
        client = MiniMaxImageGenerationClient(api_key="test", client=fake)  # type: ignore[arg-type]
        with pytest.raises(ImageGenerationError):
            await client.generate(
                prompt="draw",
                model="MiniMax-H3-Image",
                image_size=size,
                aspect_ratio=ratio,
            )
        assert not fake.calls, f"request should not be sent for size={size}, ratio={ratio}"

    # Timeout warns about billing
    class TimeoutClient:
        async def post(self, url: str, **kwargs: Any) -> None:
            raise httpx.ReadTimeout("timeout")

    timeout_client = MiniMaxImageGenerationClient(api_key="test", client=TimeoutClient())  # type: ignore[arg-type]
    with pytest.raises(ImageGenerationError, match="may still complete and be billed"):
        await timeout_client.generate(prompt="draw", model="MiniMax-H3-Image")

    # Managed AsyncClient uses 660s timeout and does not retry
    calls: list[httpx.Request] = []
    timeouts: list[float] = []
    original_client = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        raise httpx.ReadTimeout("timeout", request=request)

    def make_client(**kwargs: Any) -> httpx.AsyncClient:
        timeouts.append(kwargs["timeout"])
        return original_client(transport=httpx.MockTransport(handler), **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.providers.image_generation.httpx.AsyncClient", make_client)
        managed_client = MiniMaxImageGenerationClient(api_key="test")
        with pytest.raises(ImageGenerationError, match="billed"):
            await managed_client.generate(prompt="draw", model="MiniMax-H3-Image")
    assert timeouts == [660.0]
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_stepfun_generation_sizes_and_style_reference(tmp_path: Path) -> None:
    fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    client = StepFunImageGenerationClient(
        api_key="sk-sf-test",
        api_base="https://api.stepfun.com/v1",
        extra_headers={"X-Test": "1"},
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="a cat on the moon",
        model="step-image-edit-2",
        aspect_ratio="16:9",
    )
    assert response.images == [PNG_DATA_URL]
    call = fake.calls[0]
    assert call["url"] == "https://api.stepfun.com/v1/images/generations"
    assert call["headers"]["Authorization"] == "Bearer sk-sf-test"
    assert call["headers"]["X-Test"] == "1"
    body = call["json"]
    assert body["model"] == "step-image-edit-2"
    assert body["prompt"] == "a cat on the moon"
    assert body["response_format"] == "b64_json"
    assert body["n"] == 1
    assert body["size"] == "1280x800"

    # Default size when no aspect_ratio
    await client.generate(prompt="a dog", model="step-image-edit-2")
    assert fake.calls[-1]["json"]["size"] == "1024x1024"

    # Explicit image_size
    await client.generate(prompt="a bird", model="step-image-edit-2", image_size="1024x1024")
    assert fake.calls[-1]["json"]["size"] == "1024x1024"

    # Style reference attached on 1x model
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    await client.generate(prompt="in this style", model="step-1x-medium", reference_images=[str(ref)])
    style_body = fake.calls[-1]["json"]
    assert "style_reference" in style_body
    assert style_body["style_reference"]["source_url"].startswith("data:image/png;base64,")

    # Style reference omitted on non-1x model
    await client.generate(prompt="a flower", model="step-image-edit-2", reference_images=["/tmp/ref.png"])
    assert "style_reference" not in fake.calls[-1]["json"]


@pytest.mark.asyncio
async def test_stepfun_errors() -> None:
    with pytest.raises(ImageGenerationError, match="API key"):
        await StepFunImageGenerationClient(api_key=None).generate(
            prompt="draw",
            model="step-image-edit-2",
        )

    fake = FakeClient(FakeResponse({"data": [{"text": "sorry"}]}))
    client = StepFunImageGenerationClient(api_key="sk-sf-test", client=fake)  # type: ignore[arg-type]
    with pytest.raises(ImageGenerationError, match="returned no images"):
        await client.generate(prompt="draw", model="step-image-edit-2")


@pytest.mark.asyncio
async def test_openai_generation_payload_extra_body_and_responses(
    generated_image_downloads: list[tuple[str, str | None]],
) -> None:
    # Standard DALL-E 3 payload & response
    fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    client = OpenAIImageGenerationClient(
        api_key="sk-openai-test",
        api_base="https://api.openai.com/v1",
        extra_headers={"X-Test": "1"},
        client=fake,  # type: ignore[arg-type]
    )
    response = await client.generate(
        prompt="a cat on the moon",
        model="dall-e-3",
        aspect_ratio="16:9",
    )
    assert response.images == [PNG_DATA_URL]
    call = fake.calls[0]
    assert call["url"] == "https://api.openai.com/v1/images/generations"
    assert call["headers"]["Authorization"] == "Bearer sk-openai-test"
    assert call["headers"]["X-Test"] == "1"
    body = call["json"]
    assert body["model"] == "dall-e-3"
    assert body["prompt"] == "a cat on the moon"
    assert body["response_format"] == "b64_json"
    assert body["n"] == 1
    assert body["size"] == "1792x1024"

    # extra_body null drops default params only; preserves falsy 0 / False values
    eb_fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    eb_client = OpenAIImageGenerationClient(
        api_key="sk-openai-test",
        extra_body={"response_format": None, "seed": 0, "safety_checker": False},
        client=eb_fake,  # type: ignore[arg-type]
    )
    await eb_client.generate(prompt="draw", model="dall-e-3")
    eb_body = eb_fake.calls[0]["json"]
    assert "response_format" not in eb_body
    assert eb_body["n"] == 1
    assert eb_body["seed"] == 0
    assert eb_body["safety_checker"] is False

    # b64_json JPEG response uses detected mime type
    jpeg_b64 = base64.b64encode(JPEG_BYTES).decode("ascii")
    mime_fake = FakeClient(FakeResponse({"data": [{"b64_json": jpeg_b64}]}))
    mime_resp = await OpenAIImageGenerationClient(
        api_key="sk-openai-test",
        client=mime_fake,  # type: ignore[arg-type]
    ).generate(prompt="draw", model="dall-e-3")
    assert mime_resp.images == [f"data:image/jpeg;base64,{jpeg_b64}"]

    # URL download fallback passes proxy
    url_fake = FakeClient(FakeResponse({"data": [{"url": "https://cdn.example/image.png"}]}))
    url_fake.get_response = FakeResponse({}, content=PNG_BYTES)
    proxy = "http://127.0.0.1:23458"
    url_resp = await OpenAIImageGenerationClient(
        api_key="sk-openai-test",
        proxy=proxy,
        client=url_fake,  # type: ignore[arg-type]
    ).generate(prompt="draw", model="dall-e-3")
    assert url_resp.images[0].startswith("data:image/png;base64,")
    assert generated_image_downloads == [("https://cdn.example/image.png", proxy)]

    # Multiple images returned
    multi_fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}, {"b64_json": RAW_B64}]}))
    multi_resp = await OpenAIImageGenerationClient(
        api_key="sk-openai-test",
        client=multi_fake,  # type: ignore[arg-type]
    ).generate(prompt="draw", model="dall-e-3")
    assert len(multi_resp.images) == 2
    assert multi_resp.images == [PNG_DATA_URL, PNG_DATA_URL]

    # gpt-image-1 without reference images uses JSON /images/generations
    gpt_fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    await OpenAIImageGenerationClient(
        api_key="sk-openai-test",
        client=gpt_fake,  # type: ignore[arg-type]
    ).generate(prompt="draw", model="gpt-image-1", aspect_ratio="16:9")
    gpt_call = gpt_fake.calls[0]
    assert gpt_call["url"] == "https://api.openai.com/v1/images/generations"
    assert gpt_call["headers"]["Content-Type"] == "application/json"
    assert gpt_call["json"]["model"] == "gpt-image-1"
    assert gpt_call["json"]["prompt"] == "draw"
    assert gpt_call["json"]["size"] == "1536x1024"
    assert "data" not in gpt_call
    assert "files" not in gpt_call


@pytest.mark.asyncio
async def test_openai_size_and_aspect_ratio_mapping() -> None:
    fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    client = OpenAIImageGenerationClient(api_key="sk-openai-test", client=fake)  # type: ignore[arg-type]

    # Default size when no aspect_ratio
    await client.generate(prompt="draw", model="dall-e-3")
    assert fake.calls[-1]["json"]["size"] == "1024x1024"

    # Model-specific aspect ratio mapping
    for model, aspect_ratio, expected_size in [
        ("dall-e-3", "1:1", "1024x1024"),
        ("dall-e-2", "16:9", "1024x1024"),
        ("gpt-image-1", "16:9", "1536x1024"),
        ("dall-e-3", "3:4", "1024x1792"),
        ("dall-e-3", "4:3", "1792x1024"),
        ("gpt-image-1", "3:4", "1024x1536"),
        ("gpt-image-1", "4:3", "1536x1024"),
    ]:
        await client.generate(prompt="draw", model=model, aspect_ratio=aspect_ratio)
        assert fake.calls[-1]["json"]["size"] == expected_size, (
            f"model={model}, aspect_ratio={aspect_ratio}"
        )

    # Explicit size validation for model family
    for image_size, expected_size in [
        ("1536x1024", "1792x1024"),  # unsupported by dall-e-3 -> falls back to aspect_ratio
        ("1024x1024", "1024x1024"),  # supported explicit size
    ]:
        await client.generate(
            prompt="draw",
            model="dall-e-3",
            aspect_ratio="16:9",
            image_size=image_size,
        )
        assert fake.calls[-1]["json"]["size"] == expected_size, f"image_size={image_size}"


@pytest.mark.asyncio
async def test_openai_reference_images_multipart_and_home_expansion(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Single reference image uses multipart /images/edits
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    client = OpenAIImageGenerationClient(
        api_key="sk-openai-test",
        api_base="https://api.openai.com/v1",
        extra_headers={"X-Test": "1"},
        client=fake,  # type: ignore[arg-type]
    )
    response = await client.generate(
        prompt="make a warmer version",
        model="gpt-image-1",
        reference_images=[str(ref)],
        aspect_ratio="16:9",
    )
    assert response.images == [PNG_DATA_URL]
    call = fake.calls[0]
    assert call["url"] == "https://api.openai.com/v1/images/edits"
    assert call["headers"]["Authorization"] == "Bearer sk-openai-test"
    assert call["headers"]["X-Test"] == "1"
    assert "Content-Type" not in call["headers"]
    assert "json" not in call
    assert call["data"]["model"] == "gpt-image-1"
    assert call["data"]["prompt"] == "make a warmer version"
    assert call["data"]["size"] == "1536x1024"
    assert len(call["files"]) == 1
    assert call["files"][0][0] == "image[]"
    assert call["files"][0][1][0] == "ref.png"
    assert call["files"][0][1][2] == "image/png"
    assert call["files"][0][1][1].closed is True

    # Home-relative reference image path expansion
    with monkeypatch.context() as mp:
        mp.setenv("HOME", str(tmp_path))
        mp.setenv("USERPROFILE", str(tmp_path))
        home_fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
        await OpenAIImageGenerationClient(
            api_key="sk-openai-test",
            client=home_fake,  # type: ignore[arg-type]
        ).generate(
            prompt="use a home-relative reference",
            model="gpt-image-1",
            reference_images=["~/ref.png"],
        )
    home_call = home_fake.calls[0]
    assert home_call["url"] == "https://api.openai.com/v1/images/edits"
    assert home_call["files"][0][0] == "image[]"
    assert home_call["files"][0][1][0] == "ref.png"
    assert home_call["files"][0][1][2] == "image/png"
    assert home_call["files"][0][1][1].closed is True

    # Multiple multipart files + extra_body serialization & filtering
    first = tmp_path / "first.png"
    second = tmp_path / "second.png"
    first.write_bytes(PNG_BYTES)
    second.write_bytes(PNG_BYTES)
    multi_fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    await OpenAIImageGenerationClient(
        api_key="sk-openai-test",
        extra_body={
            "quality": "high",
            "seed": 0,
            "safety_checker": False,
            "metadata": {"ignored": True},
            "background": None,
        },
        client=multi_fake,  # type: ignore[arg-type]
    ).generate(
        prompt="combine these references",
        model="openai/gpt-image-1",
        reference_images=[str(first), str(second)],
    )
    multi_call = multi_fake.calls[0]
    assert multi_call["url"] == "https://api.openai.com/v1/images/edits"
    assert multi_call["data"]["model"] == "gpt-image-1"
    assert multi_call["data"]["prompt"] == "combine these references"
    assert multi_call["data"]["quality"] == "high"
    assert multi_call["data"]["seed"] == "0"
    assert multi_call["data"]["safety_checker"] == "false"
    assert "metadata" not in multi_call["data"]
    assert "background" not in multi_call["data"]
    assert [item[0] for item in multi_call["files"]] == ["image[]", "image[]"]
    assert [item[1][0] for item in multi_call["files"]] == ["first.png", "second.png"]
    assert all(item[1][1].closed for item in multi_call["files"])


@pytest.mark.asyncio
async def test_openai_errors(tmp_path: Path) -> None:
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    with pytest.raises(ImageGenerationError, match="does not support reference images"):
        await OpenAIImageGenerationClient(api_key="sk-openai-test").generate(
            prompt="edit this",
            model="dall-e-3",
            reference_images=[str(ref)],
        )

    with pytest.raises(ImageGenerationError, match="API key"):
        await OpenAIImageGenerationClient(api_key=None).generate(prompt="draw", model="dall-e-3")

    fake = FakeClient(FakeResponse({"data": []}))
    with pytest.raises(ImageGenerationError, match="returned no images"):
        await OpenAIImageGenerationClient(api_key="sk-openai-test", client=fake).generate(  # type: ignore[arg-type]
            prompt="draw",
            model="dall-e-3",
        )


@pytest.mark.asyncio
async def test_custom_image_generation_payload_sizes_and_overrides(
    generated_image_downloads: list[tuple[str, str | None]],
) -> None:
    fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    client = CustomImageGenerationClient(
        api_key="sk-custom-test",
        api_base="https://custom.example/v1/",
        extra_headers={"X-Test": "1"},
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="a cat on the moon",
        model="custom-image-model",
        aspect_ratio="16:9",
    )
    assert isinstance(response, GeneratedImageResponse)
    assert response.images == [PNG_DATA_URL]
    assert response.content == ""
    call = fake.calls[0]
    assert call["url"] == "https://custom.example/v1/images/generations"
    assert call["headers"]["Authorization"] == "Bearer sk-custom-test"
    assert call["headers"]["X-Test"] == "1"
    body = call["json"]
    assert body["model"] == "custom-image-model"
    assert body["prompt"] == "a cat on the moon"
    assert body["response_format"] == "b64_json"
    assert body["n"] == 1
    assert body["size"] == "1536x1024"

    # Size hint mapping
    for image_size, expected_size in [("2K", "2K"), ("1K", "1024x1024")]:
        await client.generate(
            prompt="a cat on the moon",
            model="custom-image-model",
            image_size=image_size,
        )
        assert fake.calls[-1]["json"]["size"] == expected_size, f"image_size={image_size}"

    # extra_body overrides defaults and downloads URL through proxy
    url_fake = FakeClient(FakeResponse({"data": [{"url": "https://images.example/cat.png"}]}))
    url_fake.get_response = FakeResponse({}, content=PNG_BYTES)
    proxy = "http://127.0.0.1:23458"
    url_resp = await CustomImageGenerationClient(
        api_key="sk-custom-test",
        api_base="https://custom.example/v1",
        extra_body={"response_format": "url", "size": "2K"},
        proxy=proxy,
        client=url_fake,  # type: ignore[arg-type]
    ).generate(
        prompt="a cat on the moon",
        model="custom-image-model",
        image_size="1K",
    )
    assert url_resp.images == [PNG_DATA_URL]
    assert generated_image_downloads == [("https://images.example/cat.png", proxy)]
    assert url_fake.calls[0]["json"]["response_format"] == "url"
    assert url_fake.calls[0]["json"]["size"] == "2K"

    # Without api_key omits Authorization header
    no_key_fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    no_key_resp = await CustomImageGenerationClient(
        api_key=None,
        api_base="http://localhost:7860/v1",
        client=no_key_fake,  # type: ignore[arg-type]
    ).generate(prompt="draw", model="custom-image-model")
    assert no_key_resp.images == [PNG_DATA_URL]
    assert "Authorization" not in no_key_fake.calls[0]["headers"]


@pytest.mark.asyncio
async def test_custom_image_generation_errors() -> None:
    with pytest.raises(ImageGenerationError, match="providers.custom.apiBase"):
        await CustomImageGenerationClient(api_key="sk-custom-test").generate(
            prompt="draw",
            model="custom-image-model",
        )

    fake = FakeClient(FakeResponse({"error": "bad request"}, status_code=400))
    client = CustomImageGenerationClient(
        api_key="sk-custom-test",
        api_base="https://custom.example/v1",
        client=fake,  # type: ignore[arg-type]
    )
    with pytest.raises(ImageGenerationError, match="HTTP 400"):
        await client.generate(prompt="draw", model="custom-image-model")


@pytest.mark.asyncio
async def test_codex_generation_edits_proxy_and_sizes(
    codex_oauth: list[dict[str, Any]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Base URL normalization + request payload/headers
    payload = {"created": 1778832973, "data": [{"b64_json": RAW_B64}]}
    for base in [
        "https://chatgpt.com/backend-api",
        "https://chatgpt.com/backend-api/codex/",
    ]:
        requests: list[httpx.Request] = []

        def handle(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(200, json=payload)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
            client = CodexImageGenerationClient(
                api_key=None,
                api_base=base,
                extra_headers={"X-Test": "1"},
                client=http,
            )
            response = await client.generate(prompt="draw a cat", model=client.model_options[0])

        assert response.images == [PNG_DATA_URL]
        assert response.content == ""
        assert response.raw == payload
        request = requests[0]
        assert str(request.url) == "https://chatgpt.com/backend-api/codex/images/generations"
        assert request.headers["Authorization"] == "Bearer oauth-token"
        assert request.headers["chatgpt-account-id"] == "acct-123"
        assert request.headers["X-Test"] == "1"
        assert json.loads(request.content) == {
            "model": "gpt-image-2",
            "prompt": "draw a cat",
            "background": "opaque",
            "quality": "auto",
            "size": "auto",
        }

    # Proxy applies to both OAuth token fetch and httpx.AsyncClient
    codex_oauth.clear()
    proxy = "http://127.0.0.1:23458"
    captured: dict[str, Any] = {}

    class FakeAsyncClient:
        def __init__(self, **kwargs: Any) -> None:
            captured["client_kwargs"] = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb) -> None:
            return None

        async def post(self, url: str, **kwargs: Any) -> FakeResponse:
            captured["request"] = {"url": url, **kwargs}
            return FakeResponse({"data": [{"b64_json": RAW_B64}]})

    with monkeypatch.context() as mp:
        mp.setattr("nanobot.providers.image_generation.httpx.AsyncClient", FakeAsyncClient)
        proxy_resp = await CodexImageGenerationClient(api_key=None, proxy=proxy).generate(
            prompt="draw",
            model="gpt-image-2",
        )
    assert proxy_resp.images == [PNG_DATA_URL]
    assert codex_oauth == [{"proxy": proxy}]
    assert captured["client_kwargs"]["proxy"] == proxy
    assert captured["client_kwargs"]["trust_env"] is False

    # Edit reference images & model prefix stripping
    reference = tmp_path / "reference.png"
    reference.write_bytes(PNG_BYTES)
    for prefix in ["openai-codex", "openai_codex"]:
        edit_fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
        edit_client = CodexImageGenerationClient(
            api_key=None,
            extra_body={"quality": "high", "background": None},
            client=edit_fake,  # type: ignore[arg-type]
        )
        edit_resp = await edit_client.generate(
            prompt="add a hat",
            model=f"{prefix}/gpt-image-2",
            reference_images=[str(reference)],
            aspect_ratio="16:9",
        )
        assert edit_resp.images == [PNG_DATA_URL]
        assert edit_fake.calls[0]["url"] == "https://chatgpt.com/backend-api/codex/images/edits"
        assert edit_fake.calls[0]["json"] == {
            "model": "gpt-image-2",
            "prompt": "add a hat",
            "quality": "high",
            "size": "1536x1024",
            "images": [
                {"image_url": "data:image/png;base64," + base64.b64encode(PNG_BYTES).decode()}
            ],
        }

    # Explicit size passthrough
    size_fake = FakeClient(FakeResponse({"data": [{"b64_json": RAW_B64}]}))
    await CodexImageGenerationClient(api_key=None, client=size_fake).generate(  # type: ignore[arg-type]
        prompt="draw",
        model="gpt-image-2",
        image_size="2048x1152",
    )
    assert size_fake.calls[0]["json"]["size"] == "2048x1152"


@pytest.mark.asyncio
async def test_codex_errors(codex_oauth: list[dict[str, Any]], monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_to_thread(fn, *args, **kwargs):
        raise RuntimeError("no token")

    with monkeypatch.context() as mp:
        mp.setattr("asyncio.to_thread", fake_to_thread)
        with pytest.raises(ImageGenerationError, match="OAuth token"):
            await CodexImageGenerationClient(api_key=None).generate(
                prompt="draw",
                model="gpt-image-2",
            )

    empty_fake = FakeClient(FakeResponse({"data": []}))
    with pytest.raises(ImageGenerationError, match="returned no images"):
        await CodexImageGenerationClient(api_key=None, client=empty_fake).generate(  # type: ignore[arg-type]
            prompt="draw",
            model="gpt-image-2",
        )

    err_fake = FakeClient(
        FakeResponse({"error": {"message": "image quota exceeded"}}, status_code=429)
    )
    with pytest.raises(ImageGenerationError, match="HTTP 429.*image quota exceeded"):
        await CodexImageGenerationClient(api_key=None, client=err_fake).generate(  # type: ignore[arg-type]
            prompt="draw",
            model="gpt-image-2",
        )


@pytest.mark.asyncio
async def test_zhipu_image_generation_payload_sizes_and_download(
    generated_image_downloads: list[tuple[str, str | None]],
) -> None:
    fake = FakeClient(FakeResponse({"data": [{"url": "https://cdn.example/image.png"}]}))
    fake.get_response = FakeResponse({}, content=PNG_BYTES)
    client = ZhipuImageGenerationClient(
        api_key="sk-zhipu-test",
        api_base="https://open.bigmodel.cn/api/paas/v4",
        extra_headers={"X-Test": "1"},
        extra_body={"watermark_enabled": False},
        client=fake,  # type: ignore[arg-type]
    )

    response = await client.generate(
        prompt="a sunset over the ocean",
        model="glm-image",
        aspect_ratio="16:9",
        image_size="2K",
    )
    assert response.images[0].startswith("data:image/png;base64,")
    call = fake.calls[0]
    assert call["url"] == "https://open.bigmodel.cn/api/paas/v4/images/generations"
    assert call["headers"]["Authorization"] == "Bearer sk-zhipu-test"
    assert call["headers"]["X-Test"] == "1"
    body = call["json"]
    assert body["model"] == "glm-image"
    assert body["prompt"] == "a sunset over the ocean"
    assert body["size"] == "1728x960"
    assert body["watermark_enabled"] is False

    # Explicit size
    await client.generate(prompt="a cat", model="cogview-4", image_size="1024x1024")
    assert fake.calls[-1]["json"]["size"] == "1024x1024"

    # URL download uses explicit proxy
    generated_image_downloads.clear()
    proxy = "http://127.0.0.1:23458"
    proxy_fake = FakeClient(FakeResponse({"data": [{"url": "https://cdn.example/image.png"}]}))
    proxy_fake.get_response = FakeResponse({}, content=PNG_BYTES)
    proxy_resp = await ZhipuImageGenerationClient(
        api_key="sk-zhipu-test",
        proxy=proxy,
        client=proxy_fake,  # type: ignore[arg-type]
    ).generate(prompt="draw", model="glm-image")
    assert proxy_resp.images[0].startswith("data:image/png;base64,")
    assert generated_image_downloads == [("https://cdn.example/image.png", proxy)]


@pytest.mark.asyncio
async def test_zhipu_image_generation_errors() -> None:
    with pytest.raises(ImageGenerationError, match="API key"):
        await ZhipuImageGenerationClient(api_key=None).generate(prompt="draw", model="glm-image")

    no_img_fake = FakeClient(FakeResponse({"data": [{"text": "sorry"}]}))
    with pytest.raises(ImageGenerationError, match="returned no images"):
        await ZhipuImageGenerationClient(api_key="sk-zhipu-test", client=no_img_fake).generate(  # type: ignore[arg-type]
            prompt="draw",
            model="glm-image",
        )

    with pytest.raises(ImageGenerationError, match="reference images"):
        await ZhipuImageGenerationClient(api_key="sk-zhipu-test").generate(
            prompt="edit this",
            model="glm-image",
            reference_images=["ref.png"],
        )


@pytest.mark.asyncio
async def test_modelscope_submit_poll_sizes_reference_and_extra_body(
    tmp_path: Path,
    generated_image_downloads: list[tuple[str, str | None]],
) -> None:
    # Submit + PENDING -> SUCCEED poll + proxy download
    submit = FakeResponse({"task_id": "abc123"})
    poll_responses = [
        FakeResponse({"task_status": "PENDING"}),
        FakeResponse(
            {"task_status": "SUCCEED", "output_images": ["https://cdn.example/image.png"]}
        ),
    ]
    fake = ModelScopeFakeClient(submit, poll_responses)
    proxy = "http://127.0.0.1:23458"
    client = ModelScopeImageGenerationClient(
        api_key="ms-token",
        api_base="https://api-inference.modelscope.cn/v1",
        proxy=proxy,
        client=fake,  # type: ignore[arg-type]
    )
    response = await client.generate(prompt="A golden cat", model="Qwen/Qwen-Image")
    assert response.images[0].startswith("data:image/png;base64,")
    assert generated_image_downloads == [("https://cdn.example/image.png", proxy)]
    post_call = fake.calls[0]
    assert post_call["url"] == "https://api-inference.modelscope.cn/v1/images/generations"
    assert post_call["headers"]["Authorization"] == "Bearer ms-token"
    assert post_call["headers"]["X-ModelScope-Async-Mode"] == "true"
    assert post_call["json"]["model"] == "Qwen/Qwen-Image"
    assert post_call["json"]["prompt"] == "A golden cat"
    assert "/tasks/abc123" in fake.get_calls[0]["url"]
    assert fake.get_calls[0]["headers"]["X-ModelScope-Task-Type"] == "image_generation"

    # Explicit size
    succeed_poll = [FakeResponse({"task_status": "SUCCEED", "output_images": ["https://cdn/img.png"]})]
    size_fake = ModelScopeFakeClient(FakeResponse({"task_id": "t1"}), succeed_poll)
    size_client = ModelScopeImageGenerationClient(api_key="ms-token", client=size_fake)  # type: ignore[arg-type]
    await size_client.generate(prompt="test", model="Qwen/Qwen-Image-2512", image_size="768x1024")
    assert size_fake.calls[0]["json"]["size"] == "768x1024"

    # Aspect ratio mapping
    for aspect_ratio, expected_size in [
        ("1:1", "1328x1328"),
        ("16:9", "1664x928"),
        ("9:16", "928x1664"),
        ("3:4", "1140x1472"),
        ("4:3", "1472x1140"),
    ]:
        ar_fake = ModelScopeFakeClient(FakeResponse({"task_id": "t1"}), succeed_poll)
        await ModelScopeImageGenerationClient(api_key="ms-token", client=ar_fake).generate(  # type: ignore[arg-type]
            prompt="test",
            model="m",
            aspect_ratio=aspect_ratio,
        )
        assert ar_fake.calls[0]["json"]["size"] == expected_size, f"aspect_ratio={aspect_ratio}"

    # Reference image
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG_BYTES)
    ref_fake = ModelScopeFakeClient(FakeResponse({"task_id": "t1"}), succeed_poll)
    await ModelScopeImageGenerationClient(api_key="ms-token", client=ref_fake).generate(  # type: ignore[arg-type]
        prompt="edit this image",
        model="Qwen/Qwen-Image-Edit",
        reference_images=[str(ref)],
    )
    assert ref_fake.calls[0]["json"]["image_url"].startswith("data:image/png;base64,")

    # extra_body passthrough
    eb_fake = ModelScopeFakeClient(FakeResponse({"task_id": "t1"}), succeed_poll)
    await ModelScopeImageGenerationClient(
        api_key="ms-token",
        extra_body={"loras": "lora-repo-1", "seed": 42},
        client=eb_fake,  # type: ignore[arg-type]
    ).generate(prompt="test", model="m")
    assert eb_fake.calls[0]["json"]["loras"] == "lora-repo-1"
    assert eb_fake.calls[0]["json"]["seed"] == 42


@pytest.mark.asyncio
async def test_modelscope_errors_and_poll_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    # Task failed
    failed_fake = ModelScopeFakeClient(
        FakeResponse({"task_id": "bad-task"}),
        [FakeResponse({"task_status": "FAILED", "errors": "oom"})],
    )
    with pytest.raises(ImageGenerationError, match="task failed"):
        await ModelScopeImageGenerationClient(api_key="ms-token", client=failed_fake).generate(  # type: ignore[arg-type]
            prompt="test",
            model="m",
        )

    # Missing API key
    with pytest.raises(ImageGenerationError, match="API key"):
        await ModelScopeImageGenerationClient(api_key=None).generate(prompt="draw", model="m")

    # Missing task_id
    missing_id_fake = ModelScopeFakeClient(FakeResponse({"unexpected": "response"}), [])
    with pytest.raises(ImageGenerationError, match="task_id"):
        await ModelScopeImageGenerationClient(api_key="ms-token", client=missing_id_fake).generate(  # type: ignore[arg-type]
            prompt="draw",
            model="m",
        )

    # Poll timeout
    with monkeypatch.context() as mp:
        mp.setattr("nanobot.providers.image_generation._MODELSCOPE_POLL_MAX_ATTEMPTS", 3)
        timeout_fake = ModelScopeFakeClient(
            FakeResponse({"task_id": "t1"}),
            [FakeResponse({"task_status": "PENDING"})],
        )
        with pytest.raises(ImageGenerationError, match="timed out"):
            await ModelScopeImageGenerationClient(api_key="ms-token", client=timeout_fake).generate(  # type: ignore[arg-type]
                prompt="test",
                model="m",
            )
        assert len(timeout_fake.get_calls) == 3
