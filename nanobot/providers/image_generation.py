from __future__ import annotations

import asyncio
import base64
import binascii
import re
from abc import ABC, abstractmethod
from contextlib import AbstractAsyncContextManager, ExitStack, aclosing, nullcontext, suppress
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Any, cast

import httpx
from loguru import logger

from nanobot.config.schema import ProviderConfig, ProvidersConfig
from nanobot.execution.http import RedirectLimitError, open_redirected_get
from nanobot.providers.registry import find_by_name
from nanobot.security.network import (
    PinnedDNSAsyncTransport,
    UnsafeURLRequestError,
    resolve_url_target,
)
from nanobot.utils.helpers import detect_image_mime

_OPENROUTER_ATTRIBUTION_HEADERS = {"HTTP-Referer": "https://github.com/HKUDS/nanobot", "X-OpenRouter-Title": "nanobot", "X-OpenRouter-Categories": "cli-agent,personal-agent"}
_DEFAULT_TIMEOUT_S = 120.0
_IMAGE_DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024
_AIHUBMIX_ASPECT_RATIO_SIZES = {"1:1": "1024x1024", "3:4": "1024x1536", "9:16": "1024x1536", "4:3": "1536x1024", "16:9": "1536x1024"}
_GEMINI_FLASH_COMMON_ASPECT_RATIOS = {"1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"}
_GEMINI_3_IMAGE_SIZES = {"1K", "2K", "4K"}
_OLLAMA_EXPLICIT_SIZE_RE = re.compile(r"^\s*(\d+)\s*[xX]\s*(\d+)\s*$")
_OLLAMA_ASPECT_RATIO_RE = re.compile(r"^\s*(\d+)\s*:\s*(\d+)\s*$")
_MINIMAX_ASPECT_RATIOS = {"1:1", "16:9", "4:3", "3:2", "2:3", "3:4", "9:16", "21:9"}
_OPENAI_DALLE3_ASPECT_RATIO_SIZES = {"1:1": "1024x1024", "16:9": "1792x1024", "9:16": "1024x1792", "3:4": "1024x1792", "4:3": "1792x1024"}
_OPENAI_GPT_IMAGE_ASPECT_RATIO_SIZES = {"1:1": "1024x1024", "16:9": "1536x1024", "9:16": "1024x1536", "3:4": "1024x1536", "4:3": "1536x1024"}
_STEPFUN_ASPECT_RATIO_SIZES = {"1:1": "1024x1024", "16:9": "1280x800", "9:16": "800x1280", "3:4": "768x1360", "4:3": "1360x768"}
_ZHIPU_ASPECT_RATIO_SIZES = {"1:1": "1280x1280", "16:9": "1728x960", "9:16": "960x1728", "3:4": "1088x1472", "4:3": "1472x1088"}
_MODELSCOPE_POLL_INTERVAL_S = 5.0
_MODELSCOPE_POLL_MAX_ATTEMPTS = 60
_MODELSCOPE_ASPECT_RATIOS = {"1:1": "1328x1328", "16:9": "1664x928", "9:16": "928x1664", "3:4": "1140x1472", "4:3": "1472x1140"}

class ImageGenerationError(RuntimeError):
    pass

@dataclass(frozen=True)
class GeneratedImageResponse:
    images: list[str]
    content: str
    raw: dict[str, Any]

def _as_json_object(value: object) -> dict[str, Any] | None:
    return cast(dict[str, Any], value) if isinstance(value, dict) else None

def _as_json_objects(value: object) -> list[dict[str, Any]]:
    return [cast(dict[str, Any], item) for item in cast(list[object], value) if isinstance(item, dict)] if isinstance(value, list) else []

def _read_image_b64(path: str | Path) -> tuple[str, str]:
    p = Path(path).expanduser()
    if (mime := detect_image_mime(raw := p.read_bytes())) is None:
        raise ImageGenerationError(f"unsupported reference image: {p}")
    return mime, base64.b64encode(raw).decode("ascii")

def image_path_to_data_url(path: str | Path) -> str:
    mime, encoded = _read_image_b64(path)
    return f"data:{mime};base64,{encoded}"

def image_path_to_inline_data(path: str | Path) -> dict[str, str]:
    mime, encoded = _read_image_b64(path)
    return {"mimeType": mime, "data": encoded}

def _b64_image_data_url(value: str) -> str:
    encoded = "".join(value.split())
    try:
        raw = base64.b64decode(encoded, validate=True)
    except binascii.Error as exc:
        raise ImageGenerationError("generated image payload was not valid base64") from exc
    if (mime := detect_image_mime(raw)) is None:
        raise ImageGenerationError("generated image payload was not a supported image")
    return f"data:{mime};base64,{encoded}"

def _mapped_image_size(aspect_ratio: str | None, image_size: str | None, sizes: dict[str, str], default: str) -> str:
    return image_size if image_size and "x" in image_size.lower() else sizes.get(aspect_ratio or "", default)

async def _download_image_data_url(url: str, *, proxy: str | None = None, transport: httpx.AsyncBaseTransport | None = None) -> str:
    def check_proxy_target(target: str) -> tuple[bool, str]:
        return resolve_url_target(target, trust_remote_dns=True)[:2]
    try:
        async with httpx.AsyncClient(proxy=proxy or None, transport=None if proxy else PinnedDNSAsyncTransport(inner=transport), timeout=_DEFAULT_TIMEOUT_S, trust_env=False) as client:
            async with open_redirected_get(client, url, check_target=check_proxy_target if proxy else None) as (response, _):
                if response.is_redirect:
                    raise ImageGenerationError("generated image URL redirected without a location")
                try:
                    response.raise_for_status()
                except httpx.HTTPStatusError as exc:
                    raise ImageGenerationError(f"failed to download generated image (HTTP {response.status_code})") from exc
                limit_error = "generated image exceeded the 32 MiB download limit"
                with suppress(ValueError):
                    if int(response.headers.get("content-length", "0")) > _IMAGE_DOWNLOAD_MAX_BYTES:
                        raise ImageGenerationError(limit_error)
                with BytesIO() as body:
                    async for chunk in response.aiter_bytes():
                        if body.tell() + len(chunk) > _IMAGE_DOWNLOAD_MAX_BYTES:
                            raise ImageGenerationError(limit_error)
                        body.write(chunk)
                    raw = body.getvalue()
    except RedirectLimitError as exc:
        raise ImageGenerationError("generated image URL exceeded the redirect limit") from exc
    except UnsafeURLRequestError as exc:
        raise ImageGenerationError(f"blocked unsafe generated image URL: {exc}") from exc
    except httpx.RequestError as exc:
        raise ImageGenerationError(f"failed to download generated image: {exc}") from exc
    if (mime := detect_image_mime(raw)) is None:
        raise ImageGenerationError("generated image URL did not return a supported image")
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"

def _http_error_detail(response: httpx.Response) -> str:
    with suppress(Exception):
        if (data := _as_json_object(response.json())) is not None:
            if (err := _as_json_object(data.get("error"))) is not None:
                return msg if isinstance((msg := err.get("message")), str) else str(err)
            if err:
                return str(err)
    return response.text[:500] or "<empty response body>"

def _openai_is_gpt_image_model(model: str) -> bool: return model.lower().startswith(("gpt-image", "chatgpt-image"))

def _openai_size(model: str, aspect_ratio: str | None, image_size: str | None) -> str:
    norm = model.lower()
    if norm.startswith("dall-e-2"):
        sizes, supported = {}, {"256x256", "512x512", "1024x1024"}
    elif norm.startswith("dall-e-3"):
        sizes, supported = _OPENAI_DALLE3_ASPECT_RATIO_SIZES, {"1024x1024", "1792x1024", "1024x1792"}
    else:
        sizes = _OPENAI_GPT_IMAGE_ASPECT_RATIO_SIZES
        supported = None if norm.startswith("gpt-image-2") else {"1024x1024", "1536x1024", "1024x1536", "auto"}
    if explicit := (image_size.strip().lower() if image_size else ""):
        if supported is not None:
            ok = explicit in supported
        else:
            w, sep, h = explicit.partition("x")
            ok = bool(sep and w.isdecimal() and h.isdecimal())
        if ok:
            return explicit
        logger.warning("OpenAI image size '{}' is not supported by {}; using aspect ratio/default size", explicit, model)
    return sizes.get(aspect_ratio or "", "1024x1024")

async def _openai_images_from_payload(payload: dict[str, Any], *, proxy: str | None = None) -> list[str]:
    images: list[str] = []
    for item in _as_json_objects(payload.get("data")):
        if isinstance((b64 := item.get("b64_json")), str) and b64:
            images.append(_b64_image_data_url(b64))
        elif isinstance((url := item.get("url")), str) and url:
            images.append(await _download_image_data_url(url, proxy=proxy))
    return images
_IMAGE_GEN_PROVIDERS: dict[str, type[ImageGenerationProvider]] = {}

def register_image_gen_provider(cls: type[ImageGenerationProvider]) -> None:
    if not (name := cls.provider_name):
        raise ValueError(f"{cls.__name__} must set provider_name")
    _IMAGE_GEN_PROVIDERS[name] = cls

def get_image_gen_provider(name: str, connection: ProviderConfig | None = None) -> type[ImageGenerationProvider] | None:
    if (registered := _IMAGE_GEN_PROVIDERS.get(name)) is not None:
        return registered
    return _IMAGE_GEN_PROVIDERS["custom"] if find_by_name(name) is None and connection is not None and connection.api_base else None

def image_gen_provider_names(providers: ProvidersConfig | None = None) -> tuple[str, ...]:
    dynamic = (providers.model_extra or {}) if providers is not None else {}
    return (*_IMAGE_GEN_PROVIDERS, *(name for name, conn in dynamic.items() if name not in _IMAGE_GEN_PROVIDERS and get_image_gen_provider(name, conn)))

def image_gen_provider_configs(providers: ProvidersConfig | None) -> dict[str, ProviderConfig]:
    return {name: pc for name in image_gen_provider_names(providers) if (pc := getattr(providers, name, None)) is not None}

class ImageGenerationProvider(ABC):
    provider_name: str = ""
    model_options: tuple[str, ...] = ()
    missing_key_message: str = ""
    default_timeout: float = _DEFAULT_TIMEOUT_S

    def __init__(self, *, api_key: str | None, api_base: str | None = None,
        extra_headers: dict[str, str] | None = None, extra_body: dict[str, Any] | None = None,
        proxy: str | None = None, timeout: float | None = None, client: httpx.AsyncClient | None = None) -> None:
        self.api_key = api_key
        self.api_base = self._resolve_base_url(api_base)
        self.extra_headers = extra_headers or {}
        self.extra_body = extra_body or {}
        self.proxy = proxy or None
        self.timeout = timeout if timeout is not None else self.default_timeout
        self._client = client

    def _resolve_base_url(self, api_base: str | None) -> str:
        if api_base:
            return api_base.rstrip("/")
        spec = find_by_name(self.provider_name)
        return spec.default_api_base.rstrip("/") if spec and spec.default_api_base else self._default_base_url()

    def _default_base_url(self) -> str: return ""

    @abstractmethod
    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse: ...

    def _require_key(self) -> str:
        if not self.api_key:
            raise ImageGenerationError(self.missing_key_message)
        return self.api_key

    def _bearer_headers(self, **extra: str) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._require_key()}", "Content-Type": "application/json", **extra, **self.extra_headers}

    def _http_client_kwargs(self) -> dict[str, Any]:
        return {"timeout": self.timeout, **({"proxy": self.proxy, "trust_env": False} if self.proxy else {})}

    def _generation_client(self) -> AbstractAsyncContextManager[httpx.AsyncClient]:
        return nullcontext(self._client) if self._client is not None else aclosing(httpx.AsyncClient(**self._http_client_kwargs()))

    def _image_result(self, images: list[str], payload: dict[str, Any], content: str = "") -> GeneratedImageResponse:
        if not images:
            err = payload.get("error")
            raise ImageGenerationError(f"{self.provider_name} returned no images: {err}" if err else f"{self.provider_name} returned no images for this request")
        return GeneratedImageResponse(images=images, content=content, raw=payload)

    async def _post_generation(self, label: str, url: str, *, headers: dict[str, str], body: dict[str, Any], client: httpx.AsyncClient | None = None) -> httpx.Response:
        try:
            response = await self._http_post(url, headers=headers, body=body, client=client)
        except httpx.TimeoutException as exc:
            raise ImageGenerationError(f"{label} image generation timed out") from exc
        except httpx.RequestError as exc:
            raise ImageGenerationError(f"{label} image generation request failed: {exc}") from exc
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            raise ImageGenerationError(f"{label} image generation failed: {response.text[:500]}") from exc
        return response

    async def _http_post(self, url: str, *, headers: dict[str, str], body: dict[str, Any], client: httpx.AsyncClient | None = None) -> httpx.Response:
        if (active := client if client is not None else self._client) is not None:
            return await active.post(url, headers=headers, json=body)
        async with httpx.AsyncClient(**self._http_client_kwargs()) as c:
            return await c.post(url, headers=headers, json=body)

    async def _openai_response_result(self, label: str, response: httpx.Response) -> GeneratedImageResponse:
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            detail = response.text[:1000]
            logger.error("{} Images API error ({}): {}", label, response.status_code, detail)
            raise ImageGenerationError(f"{label} image generation failed (HTTP {response.status_code}): {detail}") from exc
        payload = response.json()
        logger.info("{} Images API response ({}): {}", label, response.status_code, {k: v for k, v in payload.items() if k != "data"})
        return self._image_result(await _openai_images_from_payload(payload, proxy=self.proxy), payload)

class OpenRouterImageGenerationClient(ImageGenerationProvider):
    provider_name = "openrouter"
    model_options = ("openai/gpt-5.4-image-2",)
    missing_key_message = "OpenRouter API key is not configured. Set providers.openrouter.apiKey."

    def _default_base_url(self) -> str: return "https://openrouter.ai/api/v1"

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        headers = self._bearer_headers(**_OPENROUTER_ATTRIBUTION_HEADERS)
        refs = list(reference_images or [])
        content: str | list[dict[str, Any]] = ([{"type": "text", "text": prompt}, *({"type": "image_url",
            "image_url": {"url": image_path_to_data_url(p)}} for p in refs)] if refs else prompt)
        body: dict[str, Any] = {"model": model, "messages": [{"role": "user", "content": content}], "modalities": ["image", "text"], "stream": False}
        if image_config := {k: v for k, v in (("aspect_ratio", aspect_ratio), ("image_size", image_size)) if v}:
            body["image_config"] = image_config
        body.update(self.extra_body)
        response = await self._http_post(f"{self.api_base}/chat/completions", headers=headers, body=body)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            raise ImageGenerationError(f"OpenRouter image generation failed: {response.text[:500]}") from exc
        data = _as_json_object(response.json()) or {}
        images: list[str] = []
        text_parts: list[str] = []
        for choice in _as_json_objects(data.get("choices")):
            msg = _as_json_object(choice.get("message")) or {}
            if isinstance((msg_content := msg.get("content")), str):
                text_parts.append(msg_content)
            for image in _as_json_objects(msg.get("images")):
                image_url = _as_json_object(image.get("image_url") or image.get("imageUrl"))
                url_value = image_url.get("url") if image_url is not None else None
                if isinstance(url_value, str) and url_value.startswith("data:image/"):
                    images.append(url_value)
        return self._image_result(images, data, "\n".join(part for part in text_parts if part).strip())

class AIHubMixImageGenerationClient(ImageGenerationProvider):
    provider_name = "aihubmix"
    model_options = ("gpt-image-2-free",)
    missing_key_message = "AIHubMix API key is not configured. Set providers.aihubmix.apiKey."
    default_timeout = 300.0

    def _default_base_url(self) -> str: return "https://aihubmix.com/v1"

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        headers = {"Authorization": f"Bearer {self._require_key()}", **self.extra_headers, "Content-Type": "application/json"}
        model_path = model if "/" in model else f"openai/{model}" if model.startswith(("gpt-image-", "dall-e-")) else model
        input_body: dict[str, Any] = {"prompt": prompt, "n": 1, "size": _mapped_image_size(aspect_ratio, image_size, _AIHUBMIX_ASPECT_RATIO_SIZES, "auto")}
        if refs := list(reference_images or []):
            ref_urls = [image_path_to_data_url(p) for p in refs]
            input_body["image"] = ref_urls[0] if len(ref_urls) == 1 else ref_urls
        input_body.update(self.extra_body)
        async with self._generation_client() as client:
            response = await self._post_generation("AIHubMix", f"{self.api_base}/models/{model_path}/predictions", headers=headers, body={"input": input_body}, client=client)
            payload = _as_json_object(response.json()) or {}
            images: list[str] = []
            async def collect(value: object) -> None:
                if isinstance(value, list):
                    for item in cast(list[object], value):
                        await collect(item)
                elif isinstance(value, str):
                    if value.startswith("data:image/"):
                        images.append(value)
                    elif value.startswith(("http://", "https://")):
                        images.append(await _download_image_data_url(value, proxy=self.proxy))
                elif (obj := _as_json_object(value)) is not None:
                    b64_json = obj.get("b64_json")
                    if isinstance(b64_json, str) and b64_json:
                        images.append(_b64_image_data_url(b64_json))
                    elif b64_json is not None:
                        await collect(b64_json)
                    if isinstance((b64 := obj.get("bytesBase64") or obj.get("bytes_base64") or obj.get("base64")), str) and b64:
                        images.append(_b64_image_data_url(b64))
                    image_url = obj.get("image_url") or obj.get("imageUrl")
                    if (img_obj := _as_json_object(image_url)) is not None:
                        await collect(img_obj.get("url"))
                    elif image_url is not None:
                        await collect(image_url)
                    if (url_value := obj.get("url")) is not None:
                        await collect(url_value)
                    for key in ("images", "image", "output"):
                        if key in obj:
                            await collect(obj[key])
            for key in ("data", "output"):
                if key in payload:
                    await collect(payload[key])
            return self._image_result(images, payload)

class OllamaImageGenerationClient(ImageGenerationProvider):
    provider_name = "ollama"
    model_options = ("x/z-image-turbo",)
    default_timeout = 300.0

    def _default_base_url(self) -> str: return "http://localhost:11434/api"

    def _resolve_base_url(self, api_base: str | None) -> str:
        if not api_base:
            return self._default_base_url()
        base = api_base.rstrip("/")
        return f"{base[:-3]}/api" if base.endswith("/v1") else base

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        if reference_images:
            raise ImageGenerationError("Ollama image generation does not support reference images")
        width = height = 1024
        if image_size and (explicit := _OLLAMA_EXPLICIT_SIZE_RE.fullmatch(image_size.strip())):
            width, height = int(explicit.group(1)), int(explicit.group(2))
        else:
            long_side = {"1K": 1024, "2K": 2048, "4K": 4096}.get(image_size.strip().upper(), 1024) if image_size else 1024
            width = height = long_side
            if aspect_ratio and (ratio := _OLLAMA_ASPECT_RATIO_RE.fullmatch(aspect_ratio.strip())):
                wr, hr = int(ratio.group(1)), int(ratio.group(2))
                if wr > 0 and hr > 0:
                    if wr >= hr:
                        width, height = max(8, long_side), max(8, int(round(long_side * hr / wr / 8) * 8))
                    else:
                        width, height = max(8, int(round(long_side * wr / hr / 8) * 8)), max(8, long_side)
        body: dict[str, Any] = {"model": model, "prompt": prompt, "width": width, "height": height, "steps": 0, **self.extra_body, "stream": False}
        headers = {"Content-Type": "application/json", **self.extra_headers, **({"Authorization": f"Bearer {self.api_key}"} if self.api_key else {})}
        response = await self._http_post(f"{self.api_base}/generate", headers=headers, body=body)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            detail = _http_error_detail(response)
            logger.error("Ollama image generation failed (HTTP {}): {}", response.status_code, detail)
            raise ImageGenerationError(f"Ollama image generation failed (HTTP {response.status_code}): {detail}") from exc
        data = response.json()
        images: list[str] = []
        def collect(value: object) -> None:
            if isinstance(value, str) and value:
                images.append(value if value.startswith("data:image/") else _b64_image_data_url(value))
            elif isinstance(value, list):
                for item in cast(list[object], value):
                    collect(item)
        collect(data.get("image"))
        collect(data.get("images"))
        return self._image_result(images, data, resp if isinstance((resp := data.get("response")), str) else "")

class GeminiImageGenerationClient(ImageGenerationProvider):
    provider_name = "gemini"
    model_options = ("gemini-2.5-flash-image", "imagen-4.0-generate-001")
    missing_key_message = "Gemini API key is not configured. Set providers.gemini.apiKey."
    default_timeout = _DEFAULT_TIMEOUT_S

    def _default_base_url(self) -> str:
        # Gemini image generation needs the native API, not the registry's OpenAI chat shim.
        return "https://generativelanguage.googleapis.com/v1beta"

    def _resolve_base_url(self, api_base: str | None) -> str:
        return api_base.rstrip("/") if api_base else self._default_base_url()

    async def _request_model(self, model: str, operation: str, body: dict[str, Any], error_label: str) -> dict[str, Any]:
        body.update(self.extra_body)
        headers = {"x-goog-api-key": self.api_key or "", "Content-Type": "application/json", **self.extra_headers}
        response = await self._http_post(f"{self.api_base}/models/{model}:{operation}", headers=headers, body=body)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            detail = _http_error_detail(response)
            logger.error("{} failed (HTTP {}): {}", error_label, response.status_code, detail)
            raise ImageGenerationError(f"{error_label} failed (HTTP {response.status_code}): {detail}") from exc
        return _as_json_object(response.json()) or {}

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        self._require_key()
        norm = model.lower()
        if "imagen" in norm:
            if reference_images:
                logger.warning("Imagen models do not support reference images; ignoring {} reference image(s) for {}", len(reference_images), model)
            params: dict[str, Any] = {"sampleCount": 1, **({"aspectRatio": aspect_ratio} if aspect_ratio in {"1:1", "9:16", "16:9", "3:4", "4:3"} else {})}
            data = await self._request_model(model, "predict", {"instances": [{"prompt": prompt}], "parameters": params}, "Gemini Imagen generation")
            images = [f"data:{mime};base64,{b64}" for p in _as_json_objects(data.get("predictions"))
                if isinstance((b64 := p.get("bytesBase64Encoded")), str) and b64 and isinstance((mime := p.get("mimeType", "image/png")), str)]
            return self._image_result(images, data)
        parts: list[dict[str, Any]] = [*({"inlineData": image_path_to_inline_data(p)} for p in (reference_images or [])), {"text": prompt}]
        gen_config: dict[str, Any] = {"responseModalities": ["TEXT", "IMAGE"]}
        ratios: set[str] = ({*_GEMINI_FLASH_COMMON_ASPECT_RATIOS, "1:4", "4:1", "1:8", "8:1"} if "gemini-3.1-flash-lite-image" in norm or "gemini-3.1-flash-image" in norm
            else _GEMINI_FLASH_COMMON_ASPECT_RATIOS if "gemini-" in norm and "image" in norm else set())
        sizes: set[str] = ({"1K"} if "gemini-3.1-flash-lite-image" in norm else {"512", *_GEMINI_3_IMAGE_SIZES} if "gemini-3.1-flash-image" in norm
            else _GEMINI_3_IMAGE_SIZES if "gemini-3-pro-image" in norm else set())
        image_config: dict[str, str] = {}
        if aspect_ratio and aspect_ratio in ratios:
            image_config["aspectRatio"] = aspect_ratio
        if image_size and (sz := image_size.strip().upper()) in sizes:
            image_config["imageSize"] = sz
        if image_config:
            # gemini-3.1-flash-lite-image rejects these strings under responseFormat.image
            # with INVALID_ARGUMENT, but accepts them under generationConfig.imageConfig.
            gen_config["imageConfig"] = image_config
        data = await self._request_model(model, "generateContent", {"contents": [{"role": "user", "parts": parts}], "generationConfig": gen_config}, "Gemini image generation")
        images: list[str] = []
        text_parts: list[str] = []
        for cand in _as_json_objects(data.get("candidates")):
            for part in _as_json_objects((_as_json_object(cand.get("content")) or {}).get("parts")):
                if "text" in part and isinstance((text := part["text"]), str):
                    text_parts.append(text)
                if (inline := _as_json_object(part.get("inlineData"))) is not None:
                    if isinstance((mime := inline.get("mimeType", "image/png")), str) and isinstance((b64 := inline.get("data", "")), str) and b64:
                        images.append(f"data:{mime};base64,{b64}")
        return self._image_result(images, data, "\n".join(t for t in text_parts if t).strip())

class MiniMaxImageGenerationClient(ImageGenerationProvider):
    provider_name = "minimax"
    model_options = ("image-01", "MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed")
    missing_key_message = "MiniMax API key is not configured. Set providers.minimax.apiKey."
    default_timeout = 300.0

    def _default_base_url(self) -> str: return "https://api.minimaxi.com/v1"

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        headers = self._bearer_headers()
        if model not in ("MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"):
            body: dict[str, Any] = {"model": model, "prompt": prompt, "response_format": "base64", "aspect_ratio": aspect_ratio if aspect_ratio in _MINIMAX_ASPECT_RATIOS else "1:1"}
            if refs := list(reference_images or []):
                body["subject_reference"] = [{"type": "character", "image_file": image_path_to_data_url(p)} for p in refs]
            body.update(self.extra_body)
            payload = (await self._post_generation("MiniMax", f"{self.api_base}/image_generation", headers=headers, body=body)).json()
            data_obj = _as_json_object(payload.get("data")) or {}
            images = [_b64_image_data_url(b) for b in cast(list[object], data_obj.get("image_base64") or []) if isinstance(b, str) and b]
            return self._image_result(images, payload)
        refs = reference_images or []
        if len(refs) > 16:
            raise ImageGenerationError("MiniMax H3 accepts at most 16 reference images")
        body = {"model": model, "prompt": prompt, "response_format": "b64_json"}
        if image_size and image_size not in _GEMINI_3_IMAGE_SIZES:
            body["size"] = image_size
        else:
            body.update({k: v for k, v in (("aspect_ratio", aspect_ratio), ("area", image_size)) if v})
        if refs:
            body["images"] = [{"image_url": image_path_to_data_url(p)} for p in refs]
        body = {k: v for k, v in {**body, **self.extra_body}.items() if v is not None}
        if body.get("stream"):
            raise ImageGenerationError("MiniMax H3 streaming is not supported")
        if body.get("n", 1) != 1:
            raise ImageGenerationError("MiniMax H3 generates one image per request; use the tool's count parameter")
        if (size := body.get("size")) and size != "auto":
            if not (m := re.fullmatch(r"(\d+)x(\d+)", str(size))):
                raise ImageGenerationError("MiniMax H3 size must be WIDTHxHEIGHT or auto")
            w, h = map(int, m.groups())
            if not h or not 655_360 <= w * h <= 20_000_000 or not h <= 3 * w <= 9 * h:
                raise ImageGenerationError("MiniMax H3 size is outside the supported area or aspect ratio")
            if "aspect_ratio" in body or "area" in body:
                raise ImageGenerationError("MiniMax H3 explicit size cannot be combined with aspect_ratio or area")
        if (ratio := body.get("aspect_ratio")) and ratio != "auto":
            if not (m := re.fullmatch(r"(\d+):(\d+)", str(ratio))):
                raise ImageGenerationError("MiniMax H3 aspect ratio must be X:Y")
            w, h = map(int, m.groups())
            if not (1 <= w <= 300 and 1 <= h <= 300 and h <= 3 * w <= 9 * h):
                raise ImageGenerationError("MiniMax H3 aspect ratio is outside the supported range")
        if body.get("area") not in (None, "1K", "2K", "4K"):
            raise ImageGenerationError("MiniMax H3 area must be 1K, 2K, or 4K")
        if body.get("disable_prompt_enhanced") and (not size or size == "auto") and (not ratio or ratio == "auto"):
            raise ImageGenerationError("MiniMax H3 requires size or aspect ratio when prompt enhancement is disabled")
        url = f"{self.api_base}/images/{'edits' if refs else 'generations'}"
        try:
            if self._client is not None:
                response = await self._http_post(url, headers=headers, body=body)
            else:
                client_kwargs: dict[str, Any] = {**self._http_client_kwargs(), "timeout": max(self.timeout, 660.0)}
                async with httpx.AsyncClient(**client_kwargs) as client:
                    response = await self._http_post(url, headers=headers, body=body, client=client)
            response.raise_for_status()
        except httpx.TimeoutException as exc:
            raise ImageGenerationError("MiniMax H3 timed out; generation may still complete and be billed") from exc
        except httpx.HTTPStatusError as exc:
            raise ImageGenerationError(f"MiniMax H3 image generation failed: {exc.response.text[:500]}") from exc
        except httpx.RequestError as exc:
            raise ImageGenerationError(f"MiniMax H3 request failed; generation may still be billed: {exc}") from exc
        payload = response.json()
        images = await _openai_images_from_payload(payload, proxy=self.proxy)
        if not images and (errors := [item["error"] for item in _as_json_objects(payload.get("data")) if item.get("error")]):
            raise ImageGenerationError(f"MiniMax H3 returned no images: {errors}")
        return self._image_result(images, payload)

class OpenAIImageGenerationClient(ImageGenerationProvider):
    provider_name = "openai"
    model_options = ("gpt-image-2",)
    missing_key_message = "OpenAI API key is not configured. Set providers.openai.apiKey."

    def _default_base_url(self) -> str: return "https://api.openai.com/v1"

    @staticmethod
    def _strip_model_prefix(model: str) -> str:
        return model.split("/", 1)[1] if model.startswith(("openai/", "openai_codex/")) else model

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        gen_headers = self._bearer_headers()
        clean_model = self._strip_model_prefix(model)
        body: dict[str, Any] = {"model": clean_model, "prompt": prompt}
        if not _openai_is_gpt_image_model(clean_model):
            body.update({"response_format": "b64_json", "n": 1})
        if size := _openai_size(clean_model, aspect_ratio, image_size):
            body["size"] = size
        body = {k: v for k, v in {**body, **self.extra_body}.items() if v is not None}
        if refs := list(reference_images or []):
            if not _openai_is_gpt_image_model(clean_model):
                raise ImageGenerationError(f"OpenAI model '{clean_model}' does not support reference images; use a GPT Image model")
            edit_body: dict[str, str] = {}
            for k, v in body.items():
                if isinstance(v, bool):
                    edit_body[k] = "true" if v else "false"
                elif isinstance(v, str | int | float):
                    edit_body[k] = str(v)
                else:
                    logger.warning("OpenAI image edit parameter '{}' is not a scalar form field; ignoring it", k)
            logger.info("OpenAI Images API request: POST {}/images/edits body={} reference_images={}", self.api_base, edit_body, len(refs))
            edit_headers = {"Authorization": f"Bearer {self.api_key}", **self.extra_headers}
            with ExitStack() as stack:
                files: list[tuple[str, tuple[str, Any, str]]] = []
                for path in refs:
                    p = Path(path).expanduser()
                    if (mime := detect_image_mime(p.read_bytes())) is None:
                        raise ImageGenerationError(f"unsupported reference image: {p}")
                    files.append(("image[]", (p.name, stack.enter_context(p.open("rb")), mime)))
                if self._client is not None:
                    response = await self._client.post(f"{self.api_base}/images/edits", headers=edit_headers, data=edit_body, files=files)
                else:
                    async with httpx.AsyncClient(**self._http_client_kwargs()) as c:
                        response = await c.post(f"{self.api_base}/images/edits", headers=edit_headers, data=edit_body, files=files)
        else:
            logger.info("OpenAI Images API request: POST {}/images/generations body={}", self.api_base, body)
            response = await self._http_post(f"{self.api_base}/images/generations", headers=gen_headers, body=body)
        return await self._openai_response_result("OpenAI", response)

class CustomImageGenerationClient(ImageGenerationProvider):
    provider_name = "custom"
    missing_base_message = "Custom image generation API base is not configured. Set providers.custom.apiBase."

    def _default_base_url(self) -> str: return ""

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        if not self.api_base:
            raise ImageGenerationError(self.missing_base_message)
        if reference_images:
            logger.warning("Custom image generation does not support reference images; ignoring {} reference image(s) for {}", len(reference_images), model)
        headers: dict[str, str] = {"Content-Type": "application/json", **({"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}), **self.extra_headers}
        requested = image_size.strip() if image_size else ""
        size = ("1024x1024" if requested.lower() == "1k" else requested) if requested else _openai_size("gpt-image-2", aspect_ratio, None)
        body: dict[str, Any] = {"model": model, "prompt": prompt, "response_format": "b64_json", "n": 1, "size": size, **self.extra_body}
        logger.info("Custom Images API request: POST {}/images/generations body={}", self.api_base, body)
        response = await self._http_post(f"{self.api_base}/images/generations", headers=headers, body=body)
        return await self._openai_response_result("Custom", response)

class CodexImageGenerationClient(ImageGenerationProvider):
    provider_name = "openai_codex"
    model_options = ("gpt-image-2",)
    missing_key_message = "Codex OAuth token is unavailable. Log in with Codex subscription first."

    def _default_base_url(self) -> str: return "https://chatgpt.com/backend-api"

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        try:
            from oauth_cli_kit import (  # pyright: ignore[reportMissingTypeStubs]
                get_token as _get_codex_token,
            )
        except ImportError:
            raise ImageGenerationError(self.missing_key_message)
        try:
            token = await asyncio.to_thread(cast(Any, _get_codex_token), **({"proxy": self.proxy} if self.proxy else {}))
        except Exception as exc:
            raise ImageGenerationError(self.missing_key_message) from exc
        if not token or not token.access:
            raise ImageGenerationError(self.missing_key_message)
        headers: dict[str, str] = {"Authorization": f"Bearer {token.access}", "chatgpt-account-id": str(token.account_id),
            "originator": "nanobot", "User-Agent": "nanobot (python)", "Content-Type": "application/json", **self.extra_headers}
        clean_model = model.split("/", 1)[1] if model.startswith(("openai-codex/", "openai_codex/")) else model
        body: dict[str, Any] = {k: v for k, v in {"model": clean_model, "prompt": prompt, "background": "opaque", "quality": "auto",
            "size": _openai_size(clean_model, aspect_ratio, image_size) if aspect_ratio or image_size else "auto", **self.extra_body}.items() if v is not None}
        endpoint = "edits" if reference_images else "generations"
        if reference_images:
            body["images"] = [{"image_url": image_path_to_data_url(p)} for p in reference_images]
        base = self.api_base if self.api_base.endswith("/codex") else f"{self.api_base}/codex"
        response = await self._http_post(f"{base}/images/{endpoint}", headers=headers, body=body)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            raise ImageGenerationError(f"Codex image generation failed (HTTP {response.status_code}): {response.text[:1000]}") from exc
        if (payload := _as_json_object(response.json())) is None:
            raise ImageGenerationError("Codex image generation returned an invalid JSON response")
        return self._image_result(await _openai_images_from_payload(payload, proxy=self.proxy), payload)

class StepFunImageGenerationClient(ImageGenerationProvider):
    provider_name = "stepfun"
    model_options = ("step-image-edit-2", "step-1x-medium")
    missing_key_message = "StepFun API key is not configured. Set providers.stepfun.apiKey."
    default_timeout = 120.0

    def _default_base_url(self) -> str: return "https://api.stepfun.com/v1"

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        headers = self._bearer_headers()
        body: dict[str, Any] = {"model": model, "prompt": prompt, "response_format": "b64_json", "n": 1,
            "size": _mapped_image_size(aspect_ratio, image_size, _STEPFUN_ASPECT_RATIO_SIZES, "1024x1024")}
        if (refs := list(reference_images or [])) and "1x" in model:
            body["style_reference"] = {"source_url": image_path_to_data_url(refs[0])}
        body.update(self.extra_body)
        response = await self._http_post(f"{self.api_base}/images/generations", headers=headers, body=body)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError as exc:
            raise ImageGenerationError(f"StepFun image generation failed: {response.text[:500]}") from exc
        payload = response.json()
        images = [_b64_image_data_url(b) for item in _as_json_objects(payload.get("data")) if isinstance((b := item.get("b64_json")), str) and b]
        return self._image_result(images, payload)

class ZhipuImageGenerationClient(ImageGenerationProvider):
    provider_name = "zhipu"
    model_options = ("glm-image", "cogview-4", "cogview-4-250304", "cogview-3-flash")
    missing_key_message = "Zhipu API key is not configured. Set providers.zhipu.apiKey."
    default_timeout = 300.0

    def _default_base_url(self) -> str: return "https://open.bigmodel.cn/api/paas/v4"

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        headers = self._bearer_headers()
        if reference_images:
            raise ImageGenerationError("Zhipu image generation does not support reference images")
        body: dict[str, Any] = {"model": model, "prompt": prompt, "size": _mapped_image_size(aspect_ratio, image_size, _ZHIPU_ASPECT_RATIO_SIZES, "1280x1280"), **self.extra_body}
        async with self._generation_client() as client:
            payload = (await self._post_generation("Zhipu", f"{self.api_base}/images/generations", headers=headers, body=body, client=client)).json()
            # Zhipu image URLs expire after 30 days.
            images = [await _download_image_data_url(u, proxy=self.proxy) for item in _as_json_objects(payload.get("data")) if isinstance((u := item.get("url")), str) and u]
            return self._image_result(images, payload)

class ModelScopeImageGenerationClient(ImageGenerationProvider):
    provider_name = "modelscope"
    model_options = ("Qwen/Qwen-Image-2512",)
    missing_key_message = "ModelScope API key is not configured. Set providers.modelscope.apiKey."
    default_timeout = 300.0

    def _default_base_url(self) -> str: return "https://api-inference.modelscope.cn/v1"

    async def generate(self, *, prompt: str, model: str, reference_images: list[str] | None = None,
        aspect_ratio: str | None = None, image_size: str | None = None) -> GeneratedImageResponse:
        headers = self._bearer_headers(**{"X-ModelScope-Async-Mode": "true"})
        body: dict[str, Any] = {"model": model, "prompt": prompt, "size": _mapped_image_size(aspect_ratio, image_size, _MODELSCOPE_ASPECT_RATIOS, "1024x1024")}
        if refs := list(reference_images or []):
            image_refs = [image_path_to_data_url(p) for p in refs]
            body["image_url"] = image_refs[0] if len(image_refs) == 1 else image_refs
        body.update(self.extra_body)
        async with self._generation_client() as client:
            try:
                response = await client.post(f"{self.api_base}/images/generations", headers=headers, json=body)
            except httpx.TimeoutException as exc:
                raise ImageGenerationError("ModelScope image generation request timed out") from exc
            except httpx.RequestError as exc:
                raise ImageGenerationError(f"ModelScope image generation request failed: {exc}") from exc
            try:
                response.raise_for_status()
            except httpx.HTTPStatusError as exc:
                raise ImageGenerationError(f"ModelScope image generation failed: {_http_error_detail(response)}") from exc
            task_data = response.json()
            if not (task_id := task_data.get("task_id")):
                raise ImageGenerationError(f"ModelScope did not return a task_id: {response.text[:500]}")
            return self._image_result(await self._poll_task(client, task_id, headers), task_data)

    async def _poll_task(self, client: httpx.AsyncClient, task_id: str, submit_headers: dict[str, str]) -> list[str]:
        poll_headers = {"Authorization": submit_headers["Authorization"], "X-ModelScope-Task-Type": "image_generation", **self.extra_headers}
        poll_url = f"{self.api_base}/tasks/{task_id}"
        for _ in range(_MODELSCOPE_POLL_MAX_ATTEMPTS):
            try:
                response = await client.get(poll_url, headers=poll_headers)
            except httpx.RequestError:
                await asyncio.sleep(_MODELSCOPE_POLL_INTERVAL_S)
                continue
            try:
                response.raise_for_status()
            except httpx.HTTPStatusError as exc:
                raise ImageGenerationError(f"ModelScope task polling failed: {_http_error_detail(response)}") from exc
            data = response.json()
            if (status := data.get("task_status")) == "SUCCEED":
                return [u if u.startswith("data:image/") else await _download_image_data_url(u, proxy=self.proxy)
                    for u in cast(list[object], data.get("output_images") or []) if isinstance(u, str) and u]
            if status == "FAILED":
                raise ImageGenerationError(f"ModelScope image generation task failed: {data}")
            await asyncio.sleep(_MODELSCOPE_POLL_INTERVAL_S)
        raise ImageGenerationError(f"ModelScope image generation timed out after {_MODELSCOPE_POLL_MAX_ATTEMPTS} polls")
for _cls in (AIHubMixImageGenerationClient, CodexImageGenerationClient, CustomImageGenerationClient,
    GeminiImageGenerationClient, OllamaImageGenerationClient, MiniMaxImageGenerationClient,
    OpenAIImageGenerationClient, OpenRouterImageGenerationClient, StepFunImageGenerationClient,
    ZhipuImageGenerationClient, ModelScopeImageGenerationClient):
    register_image_gen_provider(_cls)
