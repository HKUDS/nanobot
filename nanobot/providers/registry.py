from __future__ import annotations

from dataclasses import dataclass, field, replace
from functools import partial
from typing import TYPE_CHECKING, Any

from pydantic.alias_generators import to_snake

from nanobot.providers.endpoints import PROVIDER_ENDPOINTS
from nanobot.providers.model_api import ModelAPICapabilities as ModelAPICapabilities
from nanobot.providers.model_api import ProviderAPI as ProviderAPI
from nanobot.providers.model_api import ResponsesCapabilities as ResponsesCapabilities

if TYPE_CHECKING:
    from nanobot.config.schema import ProviderConfig
    from nanobot.providers.codex_persistent import PersistentMode


@dataclass(frozen=True)
class ProviderModelSpec:
    id: str
    label: str = ""
    description: str = ""
    owned_by: str = ""
    context_window: int | None = None
    reasoning_efforts: tuple[str, ...] = ()
    supports_backend_search: bool = False
    api: ModelAPICapabilities | None = None
    aliases: tuple[str, ...] = ()
    max_output_tokens: int | None = None
    input_modalities: tuple[str, ...] = ()
    output_modalities: tuple[str, ...] = ()
    default_reasoning_effort: str | None = None
    multi_agent_reasoning_effort: str | None = None
    supports_ultrafast: bool | None = None
    supports_persistent_reasoning: bool = False
    codex_persistent: PersistentMode | None = field(default=None, repr=False)


@dataclass(frozen=True)
class ProviderSpec:
    name: str
    keywords: tuple[str, ...]
    env_key: str
    request_apis: tuple[ProviderAPI, ...]
    display_name: str = ""
    model_catalog: str = "auto"
    model_catalog_types: tuple[str, ...] = ()
    builtin_models: tuple[ProviderModelSpec, ...] = ()
    settings_alias_for: str = ""
    is_inference_platform: bool = False

    backend: str = "openai_compat"

    default_extra_headers: tuple[tuple[str, str], ...] = ()

    is_gateway: bool = False
    is_local: bool = False
    detect_by_base_keyword: str = ""
    default_api_base: str = ""
    accepts_legacy_custom_config: bool = False
    is_named_custom: bool = False

    strip_model_prefix: bool = False
    strip_model_prefixes: tuple[str, ...] = ()
    supports_output_limit: bool = True
    supports_max_completion_tokens: bool = False

    model_overrides: tuple[tuple[str, dict[str, Any]], ...] = ()

    is_oauth: bool = False

    is_direct: bool = False

    is_transcription_only: bool = False

    supports_prompt_caching: bool = False

    thinking_style: str = ""

    gateway_reasoning_style: str = ""

    reasoning_as_content: bool = False

    reasoning_effort_remap: tuple[tuple[str, str], ...] = ()

    implicit_reasoning_models: tuple[str, ...] = ()

    responses: ResponsesCapabilities | None = None

    extract_thinking_blocks: bool = False

    strip_history_reasoning_content: bool = False

    @property
    def label(self) -> str:
        return self.display_name or self.name.title()

    def uses_legacy_custom_config(self, config: ProviderConfig) -> bool:
        if not self.accepts_legacy_custom_config:
            return False
        return bool(
            config.api is not None or config.display_name or config.thinking_style
            or (config.api_base and (
                not config.api_key or config.api_base.rstrip("/") != self.default_api_base.rstrip("/")
            ))
        )

    def for_connection(self, config: ProviderConfig) -> ProviderSpec:
        if not self.uses_legacy_custom_config(config):
            return self
        return create_dynamic_spec(
            self.name,
            display_name=config.display_name or "",
            thinking_style=config.thinking_style or "",
        )

    def request_model_name(self, model: str) -> str:
        if "/" not in model:
            return model
        if self.strip_model_prefix:
            return model.rsplit("/", 1)[-1]
        prefix, routed_model = model.split("/", 1)
        prefix_key = to_snake(prefix.replace("-", "_")).lower()
        if any(
            to_snake(value.replace("-", "_")).lower() == prefix_key
            for value in self.strip_model_prefixes
        ):
            return routed_model
        return model

    def model_metadata(self, model: str) -> ProviderModelSpec | None:
        return self.wire_model_metadata(model.rsplit("/", 1)[-1].lower())

    def wire_model_metadata(self, model_id: str) -> ProviderModelSpec | None:
        return next((
            entry for entry in self.builtin_models
            if model_id == entry.id or model_id in entry.aliases
        ), None)

    def default_model_api(
        self,
        model: str,
        reasoning_effort: str | None = None,
        *,
        api_base: str | None = None,
        extra_body: dict[str, Any] | None = None,
    ) -> ModelAPICapabilities:
        if self.responses is None:
            return ModelAPICapabilities()
        return self.responses.default_model_api(
            self.request_model_name(model), reasoning_effort,
            api_base=api_base, default_api_base=self.default_api_base,
            extra_body=extra_body,
        )

    @property
    def provider_api_configurable(self) -> bool:
        return self.name == "openai" or (
            self.is_direct and self.backend == "openai_compat" and "anthropic_messages" in self.request_apis
        )

    def validate_model_api(self, api: ModelAPICapabilities) -> None:
        unsupported = set(api.supported_apis).difference(self.request_apis)
        if unsupported:
            raise ValueError(
                f"Provider '{self.label}' does not support {', '.join(sorted(unsupported))}. "
                f"Available request APIs: {', '.join(self.request_apis)}."
            )


KIMI_K3_MODELS: frozenset[str] = frozenset({
    "kimi-k3",
    "kimi-k3.1-pro",
    "kimi-k3.1-pro-highspeed",
})

_MINIMAX_MODELS = tuple(
    ProviderModelSpec(
        id=model,
        label=model,
        aliases=(model.lower(),),
        context_window=1_000_000,
        max_output_tokens=131_072 if model == "MiniMax-M4" else None,
        reasoning_efforts=("low", "medium", "high", "xhigh", "max"),
        default_reasoning_effort="max",
        input_modalities=("text", "image"),
    )
    for model in ("MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-Internal-Model")
)
MINIMAX_EFFORT_MODELS = frozenset(model.id.lower() for model in _MINIMAX_MODELS)

_DEEPSEEK_REASONING_EFFORTS = ("none", "low", "high", "max")

_openai_gateway = partial(
    ProviderSpec, is_gateway=True, is_inference_platform=True, request_apis=("chat_completions", "responses"),
)

_OPENCODE_ZEN = _openai_gateway(
    name="opencode",
    keywords=("opencode/", "opencode", "opencode-zen", "opencode_zen"),
    env_key="OPENCODE_API_KEY",
    display_name="OpenCode Zen",
    detect_by_base_keyword="opencode.ai/inference/openai",
    default_api_base="https://opencode.ai/inference/openai/v1",
    strip_model_prefixes=("opencode", "opencode_zen", "opencode-zen"),
)

PROVIDERS: tuple[ProviderSpec, ...] = (
    ProviderSpec(
        name="custom",
        keywords=(),
        env_key="",
        request_apis=("chat_completions", "responses", "anthropic_messages"),
        display_name="Custom",
        backend="openai_compat",
        is_direct=True,
    ),

    ProviderSpec(
        name="azure_openai",
        keywords=("azure", "azure-openai"),
        env_key="",
        request_apis=("responses",),
        display_name="Azure OpenAI",
        is_inference_platform=True,
        backend="azure_openai",
        is_direct=True,
    ),
    ProviderSpec(
        name="bedrock",
        keywords=(
            "bedrock",
            "anthropic.claude",
            "amazon.nova",
            "meta.",
            "mistral.",
            "cohere.",
            "qwen.",
            "deepseek.",
            "openai.gpt-oss",
            "ai21.",
            "moonshot.",
            "writer.",
            "zai.",
        ),
        env_key="AWS_BEARER_TOKEN_BEDROCK",
        request_apis=("bedrock_converse",),
        display_name="AWS Bedrock",
        is_inference_platform=True,
        backend="bedrock",
        is_direct=True,
    ),
    _openai_gateway(
        name="openrouter",
        keywords=("openrouter",),
        env_key="OPENROUTER_API_KEY",
        display_name="OpenRouter",
        detect_by_base_keyword="openrouter",
        default_api_base="https://openrouter.ai/api/v1",
        supports_prompt_caching=True,
        gateway_reasoning_style="reasoning_effort",
    ),
    _openai_gateway(
        name="orcarouter",
        keywords=("orcarouter",),
        env_key="ORCAROUTER_API_KEY",
        display_name="OrcaRouter",
        detect_by_base_keyword="orcarouter",
        default_api_base="https://api.orcarouter.ai/v1",
    ),
    _openai_gateway(
        name="shengsuanyun",
        keywords=("shengsuanyun",),
        env_key="SHENGSUANYUN_API_KEY",
        display_name="ShengSuanYun Router",
        default_api_base="https://router.shengsuanyun.com/api/v1",
        accepts_legacy_custom_config=True,
        strip_model_prefixes=("shengsuanyun",),
    ),
    _openai_gateway(
        name="edenai",
        keywords=("edenai",),
        env_key="EDENAI_API_KEY",
        display_name="Eden AI",
        detect_by_base_keyword="edenai",
        default_api_base="https://api.edenai.run/v3",
    ),
    _openai_gateway(
        name="aimlapi_gateway",
        keywords=("aimlapi_gateway",),
        env_key="AIMLAPI_API_KEY",
        request_apis=("chat_completions",),
        display_name="aimlapi.com",
        default_api_base="https://api.aimlapi.com/v1",
        strip_model_prefixes=("aimlapi_gateway",),
        model_catalog_types=("openai/chat-completions",),
    ),
    _OPENCODE_ZEN,
    replace(
        _OPENCODE_ZEN,
        name="opencode_zen",
        keywords=("opencode/", "opencode_zen", "opencode-zen"),
        settings_alias_for="opencode",
    ),
    _openai_gateway(
        name="opencode_go",
        keywords=("opencode-go", "opencode_go"),
        env_key="OPENCODE_API_KEY",
        display_name="OpenCode Go",
        detect_by_base_keyword="opencode.ai/inference/go/openai",
        default_api_base="https://opencode.ai/inference/go/openai/v1",
        strip_model_prefixes=("opencode-go", "opencode_go"),
        responses=ResponsesCapabilities(
            models=("muse-spark-1.2-contributor", "muse-spark-1.3-contributor"),
            allows_chat_fallback=False,
        ),
    ),
    _openai_gateway(
        name="huggingface",
        keywords=("huggingface", "hugging-face"),
        env_key="HF_TOKEN",
        display_name="Hugging Face",
        detect_by_base_keyword="huggingface",
        default_api_base="https://router.huggingface.co/v1",
    ),
    _openai_gateway(
        name="skywork",
        keywords=("skywork", "skyclaw", "apifree"),
        env_key="SKYWORK_API_KEY",
        display_name="Skywork",
        model_catalog="official",
        detect_by_base_keyword="apifree.ai",
        default_api_base="https://api.apifree.ai/agent/v1",
    ),
    _openai_gateway(
        name="aihubmix",
        keywords=("aihubmix",),
        env_key="OPENAI_API_KEY",
        display_name="AiHubMix",
        detect_by_base_keyword="aihubmix",
        default_api_base="https://aihubmix.com/v1",
        strip_model_prefix=True,
    ),
    _openai_gateway(
        name="siliconflow",
        keywords=("siliconflow",),
        env_key="OPENAI_API_KEY",
        display_name="SiliconFlow",
        detect_by_base_keyword="siliconflow",
        default_api_base=PROVIDER_ENDPOINTS["siliconflow"][0].api_base,
    ),

    _openai_gateway(
        name="novita",
        keywords=("novita",),
        env_key="NOVITA_API_KEY",
        display_name="Novita AI",
        detect_by_base_keyword="novita",
        default_api_base="https://api.novita.ai/openai",
    ),

    _openai_gateway(
        name="volcengine",
        keywords=("volcengine", "volces", "ark"),
        env_key="OPENAI_API_KEY",
        display_name="VolcEngine",
        detect_by_base_keyword="volces",
        default_api_base="https://ark.cn-beijing.volces.com/api/v3",
        thinking_style="thinking_type",
        supports_max_completion_tokens=True,
    ),

    _openai_gateway(
        name="volcengine_coding_plan",
        keywords=("volcengine-plan",),
        env_key="OPENAI_API_KEY",
        display_name="VolcEngine Coding / Agent Plan",
        default_api_base=PROVIDER_ENDPOINTS["volcengine_coding_plan"][0].api_base,
        strip_model_prefix=True,
        thinking_style="thinking_type",
        supports_max_completion_tokens=True,
    ),

    _openai_gateway(
        name="byteplus",
        keywords=("byteplus",),
        env_key="OPENAI_API_KEY",
        display_name="BytePlus",
        detect_by_base_keyword="bytepluses",
        default_api_base="https://ark.ap-southeast.bytepluses.com/api/v3",
        strip_model_prefix=True,
        thinking_style="thinking_type",
    ),

    _openai_gateway(
        name="byteplus_coding_plan",
        keywords=("byteplus-plan",),
        env_key="OPENAI_API_KEY",
        display_name="BytePlus Coding / Agent Plan",
        default_api_base=PROVIDER_ENDPOINTS["byteplus_coding_plan"][0].api_base,
        strip_model_prefix=True,
        thinking_style="thinking_type",
    ),


    ProviderSpec(
        name="anthropic",
        keywords=("anthropic", "claude"),
        env_key="ANTHROPIC_API_KEY",
        request_apis=("anthropic_messages",),
        display_name="Anthropic",
        model_catalog="official",
        backend="anthropic",
        supports_prompt_caching=True,
    ),
    ProviderSpec(
        name="openai",
        keywords=("openai", "gpt"),
        env_key="OPENAI_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="OpenAI",
        builtin_models=(ProviderModelSpec(
            id="gpt-6.3-astra", label="GPT-6.3 Astra",
            context_window=1_050_000, max_output_tokens=128_000,
            input_modalities=("text", "image", "audio"), output_modalities=("text",),
            reasoning_efforts=("low", "medium", "high", "xhigh", "max"),
            supports_persistent_reasoning=True,
        ),),
        backend="openai_compat",
        supports_max_completion_tokens=True,
        responses=ResponsesCapabilities(
            model_prefixes=("gpt-5", "gpt-6", "o1", "o3", "o4"),
            route_reasoning=True,
            requires_direct_openai_base=True,
            reasoning_replay="encrypted",
            supports_native_compaction=True,
        ),
    ),
    ProviderSpec(
        name="openai_codex",
        keywords=("openai-codex",),
        env_key="",
        request_apis=("responses",),
        display_name="OpenAI Codex",
        model_catalog="hybrid",
        builtin_models=(
            ProviderModelSpec(
                id="openai-codex/gpt-5.6-sol",
                label="GPT-5.6-Sol",
                description="Latest frontier agentic coding model.",
                context_window=272_000,
                reasoning_efforts=("low", "medium", "high", "xhigh", "max", "ultra"),
            ),
            ProviderModelSpec(
                id="openai-codex/gpt-6.3-astra", label="GPT-6.3 Astra",
                aliases=("gpt-6.3-astra",), context_window=272_000,
                multi_agent_reasoning_effort="xhigh", supports_ultrafast=False,
                reasoning_efforts=("low", "medium", "high", "xhigh", "max", "ultra", "persistent"),
                default_reasoning_effort="medium",
            ),
            ProviderModelSpec(
                id="openai-codex/gpt-5.6-terra",
                label="GPT-5.6-Terra",
                description="Balanced agentic coding model for everyday work.",
                context_window=272_000,
                reasoning_efforts=("low", "medium", "high", "xhigh", "max", "ultra"),
            ),
            ProviderModelSpec(
                id="openai-codex/gpt-5.6-luna",
                label="GPT-5.6-Luna",
                description="Fast and affordable agentic coding model.",
                context_window=272_000,
                reasoning_efforts=("low", "medium", "high", "xhigh", "max"),
            ),
            ProviderModelSpec(
                id="openai-codex/gpt-5.5",
                label="GPT-5.5",
                description="Frontier model for complex coding, research, and real-world work.",
                context_window=272_000,
                reasoning_efforts=("low", "medium", "high", "xhigh"),
            ),
            ProviderModelSpec(
                id="openai-codex/gpt-5.4",
                label="GPT-5.4",
                description="Strong model for everyday coding.",
                context_window=272_000,
                reasoning_efforts=("low", "medium", "high", "xhigh"),
            ),
            ProviderModelSpec(
                id="openai-codex/gpt-5.4-mini",
                label="GPT-5.4-Mini",
                description="Small, fast, and cost-efficient model for simpler coding tasks.",
                context_window=272_000,
                reasoning_efforts=("low", "medium", "high", "xhigh"),
            ),
            ProviderModelSpec(
                id="openai-codex/gpt-5.3-codex-spark",
                label="GPT-5.3-Codex-Spark",
                description="Ultra-fast coding model.",
                context_window=128_000,
                reasoning_efforts=("low", "medium", "high", "xhigh"),
            ),
        ),
        backend="openai_codex",
        supports_output_limit=False,
        detect_by_base_keyword="codex",
        default_api_base="https://chatgpt.com/backend-api",
        is_oauth=True,
    ),
    # Ultra uses its own quota. Never route a bare Gemini model away from the API-key provider.
    ProviderSpec(
        name="google_ai_plan",
        keywords=(),
        env_key="",
        request_apis=("google_interactions",),
        display_name="Google AI Ultra",
        model_catalog="builtin",
        builtin_models=tuple(
            ProviderModelSpec(id=f"google-ai-plan/{model}", label=label, context_window=1_048_576)
            for model, label in (
                ("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
                ("gemini-4-neon", "Gemini 4 Neon"),
                ("gemini-4-carbon", "Gemini 4 Carbon"),
                ("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite"),
            )
        ),
        backend="google_ai_plan",
        is_oauth=True,
    ),
    ProviderSpec(
        name="xai_grok",
        keywords=("xai-grok", "xai_grok"),
        env_key="",
        request_apis=("responses",),
        display_name="xAI Grok",
        model_catalog="hybrid",
        builtin_models=(
            ProviderModelSpec(
                id="xai-grok/grok-4.6",
                label="Grok 4.6",
                description="Grok via xAI subscription; X Search is enabled when supported.",
                context_window=500_000,
            ),
            ProviderModelSpec(
                id="xai-grok/grok-4.5",
                label="Grok 4.5",
                description="Grok via xAI subscription; X Search is enabled when supported.",
                context_window=500_000,
            ),
        ),
        backend="xai_grok",
        default_api_base="https://cli-chat-proxy.grok.com/v1",
        is_oauth=True,
    ),
    ProviderSpec(
        name="github_copilot",
        keywords=("github_copilot", "copilot"),
        env_key="",
        request_apis=("chat_completions", "responses"),
        display_name="Github Copilot",
        model_catalog="hybrid",
        builtin_models=(
            ProviderModelSpec(
                id="github-copilot/gpt-5.4-mini",
                label="GPT-5.4 Mini",
                description="GitHub Copilot Responses model.",
            ),
            ProviderModelSpec(
                id="github-copilot/gpt-4.1",
                label="GPT-4.1",
                description="GitHub Copilot chat model.",
            ),
        ),
        backend="github_copilot",
        default_api_base="https://api.githubcopilot.com",
        strip_model_prefix=True,
        is_oauth=True,
        supports_max_completion_tokens=True,
        responses=ResponsesCapabilities(
            model_prefixes=("gpt-5", "gpt-6", "o1", "o3", "o4"),
            route_reasoning=True,
            reasoning_replay="encrypted",
            allows_chat_fallback=False,
        ),
    ),
    ProviderSpec(
        name="deepseek",
        keywords=("deepseek",),
        env_key="DEEPSEEK_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="DeepSeek",
        backend="openai_compat",
        default_api_base="https://api.deepseek.com",
        thinking_style="thinking_type",
        builtin_models=(
            ProviderModelSpec(
                id="deepseek-flash",
                aliases=("deepseek-v4-flash", "deepseek-v4-flash-vision-exp"),
                context_window=1_000_000,
                max_output_tokens=393_216,
                input_modalities=("text", "image"),
                output_modalities=("text",),
                reasoning_efforts=_DEEPSEEK_REASONING_EFFORTS,
                default_reasoning_effort="high",
            ),
            ProviderModelSpec(
                id="deepseek-v4-pro",
                context_window=1_000_000,
                max_output_tokens=393_216,
                input_modalities=("text",),
                output_modalities=("text",),
                reasoning_efforts=_DEEPSEEK_REASONING_EFFORTS,
                default_reasoning_effort="high",
            ),
        ),
        responses=ResponsesCapabilities(
            models=(
                "deepseek-v4-flash",
                "deepseek-v4-pro",
                "deepseek-v4-flash-vision-exp",
            ),
            endpoint_models=(("https://api.deepseek.com", ("deepseek-flash",)),),
            reasoning_replay="plaintext",
            supports_hosted_web_search=False,
        ),
    ),
    ProviderSpec(
        name="gemini",
        keywords=("gemini", "gemma"),
        env_key="GEMINI_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Gemini",
        backend="openai_compat",
        default_api_base="https://generativelanguage.googleapis.com/v1beta/openai/",
    ),
    ProviderSpec(
        name="zhipu",
        keywords=("zhipu", "glm", "zai"),
        env_key="ZAI_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Zhipu AI",
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["zhipu"][0].api_base,
        builtin_models=(
            ProviderModelSpec(id="glm-5.3", context_window=1_000_000, max_output_tokens=131_072),
        ),
    ),
    ProviderSpec(
        name="dashscope",
        keywords=("qwen", "dashscope"),
        env_key="DASHSCOPE_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="DashScope",
        is_inference_platform=True,
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["dashscope"][0].api_base,
        thinking_style="enable_thinking",
    ),
    _openai_gateway(
        name="modelscope",
        keywords=("modelscope",),
        env_key="MODELSCOPE_API_KEY",
        display_name="ModelScope",
        detect_by_base_keyword="modelscope",
        default_api_base="https://api-inference.modelscope.cn/v1",
        strip_model_prefixes=("modelscope",),
        thinking_style="enable_thinking",
    ),
    ProviderSpec(
        name="moonshot",
        keywords=("moonshot", "kimi"),
        env_key="MOONSHOT_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Moonshot",
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["moonshot"][0].api_base,
        model_overrides=(
            ("kimi-k2.7", {"temperature": 1.0}),
            ("kimi-k2.7-code", {"temperature": 1.0}),
            ("kimi-k2.7-code-highspeed", {"temperature": 1.0}),
        ),
    ),
    ProviderSpec(
        name="kimi_coding",
        keywords=("kimi-coding", "kimi_coding", "kimi-for-coding"),
        env_key="KIMI_CODING_API_KEY",
        request_apis=("anthropic_messages",),
        display_name="Kimi Coding",
        backend="anthropic",
        default_api_base=PROVIDER_ENDPOINTS["kimi_coding"][0].api_base,
        # Kimi Coding requires this User-Agent for sk-kimi-* keys.
        default_extra_headers=(("User-Agent", "claude-code/0.1.0"),),
    ),
    ProviderSpec(
        name="minimax",
        keywords=("minimax",),
        env_key="MINIMAX_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="MiniMax",
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["minimax"][0].api_base,
        thinking_style="reasoning_split",
        builtin_models=_MINIMAX_MODELS,
        responses=ResponsesCapabilities(
            endpoint_models=tuple(
                (base, ("MiniMax-Internal-Model",))
                for endpoint in PROVIDER_ENDPOINTS["minimax"] if endpoint.region == "cn"
                for base in (endpoint.api_base, *endpoint.aliases)
            ),
            allows_chat_fallback=False,
            supports_hosted_web_search=False,
        ),
        reasoning_effort_remap=(
            ("none", "low"), ("minimal", "low"),
            ("low", "low"), ("medium", "medium"), ("high", "high"),
        ),
    ),
    ProviderSpec(
        name="minimax_anthropic",
        keywords=("minimax_anthropic",),
        env_key="MINIMAX_API_KEY",
        request_apis=("anthropic_messages",),
        display_name="MiniMax (Anthropic)",
        builtin_models=_MINIMAX_MODELS,
        model_catalog="official",
        backend="anthropic",
        default_api_base=PROVIDER_ENDPOINTS["minimax_anthropic"][0].api_base,
    ),
    ProviderSpec(
        name="mistral",
        keywords=("mistral", "magistral", "ministral", "codestral", "devstral"),
        env_key="MISTRAL_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Mistral",
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["mistral"][0].api_base,
        reasoning_effort_remap=(
            ("minimal", "none"),
            ("low", "none"),
            ("medium", "high"),
            ("high", "high"),
            ("none", "none"),
        ),
        # Magistral always reasons and rejects reasoning_effort even when set to "none".
        implicit_reasoning_models=("magistral",),
        extract_thinking_blocks=True,
        # Mistral rejects reasoning_content in history even though other APIs require it.
        strip_history_reasoning_content=True,
    ),
    ProviderSpec(
        name="stepfun",
        keywords=("stepfun", "step"),
        env_key="STEPFUN_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Step Fun",
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["stepfun"][0].api_base,
        # StepFun can put the final answer in reasoning and leave content empty.
        reasoning_as_content=True,
    ),
    ProviderSpec(
        name="xiaomi_mimo",
        keywords=("xiaomi_mimo", "mimo"),
        env_key="XIAOMIMIMO_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Xiaomi MIMO",
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["xiaomi_mimo"][0].api_base,
        thinking_style="thinking_type",
    ),
    ProviderSpec(
        name="longcat",
        keywords=("longcat",),
        env_key="LONGCAT_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="LongCat",
        backend="openai_compat",
        default_api_base="https://api.longcat.chat/openai/v1",
    ),
    ProviderSpec(
        name="ant_ling",
        keywords=("ant_ling", "ant-ling", "ling-", "ring-"),
        env_key="ANT_LING_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Ant Ling",
        backend="openai_compat",
        detect_by_base_keyword="ant-ling.com",
        default_api_base="https://api.ant-ling.com/v1",
    ),
    ProviderSpec(
        name="vllm",
        keywords=("vllm",),
        env_key="HOSTED_VLLM_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="vLLM",
        backend="openai_compat",
        is_local=True,
    ),
    ProviderSpec(
        name="ollama",
        keywords=("ollama", "nemotron"),
        env_key="OLLAMA_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Ollama",
        backend="openai_compat",
        is_local=True,
        detect_by_base_keyword="11434",
        default_api_base="http://localhost:11434/v1",
    ),
    ProviderSpec(
        name="lm_studio",
        keywords=("lm-studio", "lmstudio", "lm_studio"),
        env_key="LM_STUDIO_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="LM Studio",
        backend="openai_compat",
        is_local=True,
        detect_by_base_keyword="1234",
        default_api_base="http://localhost:1234/v1",
    ),
    ProviderSpec(
        name="atomic_chat",
        keywords=("atomic-chat", "atomic_chat", "atomicchat"),
        env_key="ATOMIC_CHAT_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Atomic Chat",
        backend="openai_compat",
        is_local=True,
        detect_by_base_keyword="1337",
        default_api_base="http://localhost:1337/v1",
    ),
    ProviderSpec(
        name="ovms",
        keywords=("openvino", "ovms"),
        env_key="",
        request_apis=("chat_completions", "responses"),
        display_name="OpenVINO",
        backend="openai_compat",
        is_direct=True,
        is_local=True,
        default_api_base="http://localhost:8000/v3",
    ),
    ProviderSpec(
        name="nvidia",
        keywords=("nvidia", "nemotron", "nvapi"),
        env_key="NVIDIA_NIM_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="NVIDIA NIM",
        is_inference_platform=True,
        backend="openai_compat",
        is_gateway=False,
        detect_by_base_keyword="nvidia.com",
        default_api_base="https://integrate.api.nvidia.com/v1",
    ),
    ProviderSpec(
        name="groq",
        keywords=("groq",),
        env_key="GROQ_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Groq",
        is_inference_platform=True,
        backend="openai_compat",
        default_api_base="https://api.groq.com/openai/v1",
    ),
    ProviderSpec(
        name="assemblyai",
        keywords=("assemblyai",),
        env_key="ASSEMBLYAI_API_KEY",
        request_apis=("transcription",),
        display_name="AssemblyAI",
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["assemblyai"][0].api_base,
        is_transcription_only=True,
    ),
    ProviderSpec(
        name="qianfan",
        keywords=("qianfan", "ernie"),
        env_key="QIANFAN_API_KEY",
        request_apis=("chat_completions", "responses"),
        display_name="Qianfan",
        is_inference_platform=True,
        backend="openai_compat",
        default_api_base=PROVIDER_ENDPOINTS["qianfan"][0].api_base,
    ),
)


def find_by_name(name: str) -> ProviderSpec | None:
    normalized = to_snake(name.replace("-", "_"))
    for spec in PROVIDERS:
        if spec.name == normalized:
            return spec
    return None


def create_dynamic_spec(
    name: str,
    *,
    display_name: str = "",
    thinking_style: str = "",
) -> ProviderSpec:
    normalized = to_snake(name.replace("-", "_"))
    strip_prefixes = tuple(dict.fromkeys((name, normalized)))
    return ProviderSpec(
        name=normalized,
        keywords=(),
        env_key="",
        request_apis=("chat_completions", "responses", "anthropic_messages"),
        display_name=display_name or name.replace("-", " ").replace("_", " ").title(),
        backend="openai_compat",
        is_direct=True,
        is_named_custom=True,
        strip_model_prefixes=strip_prefixes,
        thinking_style=thinking_style,
    )
