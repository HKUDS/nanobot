import time

from nanobot.providers.base import ProviderCallContext
from nanobot.providers.openai_compat_provider import (
    _RESPONSES_FAILURE_THRESHOLD,
    _RESPONSES_PROBE_INTERVAL_S,
    OpenAICompatProvider,
)
from nanobot.providers.openai_responses.state import build_responses_state
from nanobot.providers.registry import (
    ModelAPICapabilities,
    ProviderSpec,
    ResponsesCapabilities,
    find_by_name,
)


def _make_provider() -> OpenAICompatProvider:
    """A direct-OpenAI provider with Responses API support."""
    p = OpenAICompatProvider(api_key="fixture", spec=find_by_name("openai"))
    p.default_model = "gpt-5"
    p._spec = find_by_name("openai")
    p._effective_base = "https://api.openai.com/v1"
    p._responses_failures = {}
    p._responses_tripped_at = {}
    return p


class _FakeAPIError(Exception):
    def __init__(self, status_code, body):
        super().__init__(str(body))
        self.status_code = status_code
        self.body = body
        self.response = None


def _deepseek_provider(provider: OpenAICompatProvider) -> OpenAICompatProvider:
    provider._spec = ProviderSpec(
        name="deepseek",
        keywords=("deepseek",),
        env_key="DEEPSEEK_API_KEY",
        request_apis=("chat_completions", "responses"),
        responses=ResponsesCapabilities(
            models=("deepseek-v4-flash",),
            reasoning_replay="plaintext",
        ),
    )
    provider._effective_base = "https://api.deepseek.com"
    provider.default_model = "deepseek-v4-flash"
    provider._extra_body = {}
    return provider


def test_responses_api_routing_by_provider_and_preset_capabilities():
    # Direct OpenAI enables Responses API by default.
    assert _make_provider()._should_use_responses_api("gpt-5", None) is True

    # DeepSeek v4 models route to Responses API both bare and provider-prefixed.
    deepseek_models = [
        "deepseek-flash",
        "deepseek-v4-flash",
        "deepseek-v4-pro",
        "deepseek-v4-flash-vision-exp",
    ]
    for model in deepseek_models:
        p = _make_provider()
        p._spec = find_by_name("deepseek")
        p._effective_base = "https://api.deepseek.com"
        p.default_model = model
        assert p._should_use_responses_api(model, None) is True, model
        assert p._should_use_responses_api("deepseek-chat", None) is False, model

        prefixed = _make_provider()
        prefixed._spec = find_by_name("deepseek")
        prefixed._effective_base = "https://api.deepseek.com"
        assert prefixed._should_use_responses_api(f"deepseek/{model}", None) is True, model

    # Explicit preset model API declarations override defaults.
    chat_only = _make_provider()
    chat_only._preset_model_api = ModelAPICapabilities(("chat_completions",), "chat_completions")
    assert chat_only._should_use_responses_api("gpt-5", None) is False

    responses_only = _make_provider()
    responses_only.default_model = "gpt-4o"
    responses_only._preset_model_api = ModelAPICapabilities(("responses",), "responses")
    assert responses_only._should_use_responses_api("gpt-4o", None) is True


def test_responses_body_capabilities_and_server_compaction():
    # Custom provider capabilities declare plaintext reasoning replay without include.
    custom = _make_provider()
    custom._spec = ProviderSpec(
        name="example",
        keywords=("example",),
        env_key="EXAMPLE_API_KEY",
        request_apis=("chat_completions", "responses"),
        responses=ResponsesCapabilities(
            models=("example-o3",),
            reasoning_replay="plaintext",
        ),
    )
    custom._effective_base = "https://example.test"

    assert custom._should_use_responses_api("example-o3", None) is True
    custom_body = custom._build_responses_body(
        messages=[
            {"role": "user", "content": "question"},
            {
                "role": "assistant",
                "reasoning_content": "think first",
                "content": "answer",
            },
            {"role": "user", "content": "follow-up"},
        ],
        tools=None,
        model="example-o3",
        max_tokens=100,
        temperature=0.1,
        reasoning_effort="high",
        tool_choice=None,
    )
    assert {
        "type": "reasoning",
        "content": [{"type": "reasoning_text", "text": "think first"}],
    } in custom_body["input"]
    assert "include" not in custom_body

    # Direct OpenAI enables server compaction and encrypted reasoning include.
    direct = _make_provider()
    direct._extra_body = {}
    direct_body = direct._build_responses_body(
        messages=[{"role": "user", "content": "hello"}],
        tools=None,
        model="gpt-5.6",
        max_tokens=30_000,
        temperature=0.1,
        reasoning_effort="high",
        tool_choice=None,
        provider_context=ProviderCallContext(context_window_tokens=100_000),
    )
    assert direct_body["context_management"] == [{
        "type": "compaction",
        "compact_threshold": 70_000,
    }]
    assert direct_body["include"] == ["reasoning.encrypted_content"]


def test_circuit_breaker_threshold_reset_probe_and_key_isolation():
    # Below threshold still allows Responses API.
    p = _make_provider()
    p._record_responses_failure("gpt-5", None)
    p._record_responses_failure("gpt-5", None)
    assert p._should_use_responses_api("gpt-5", None) is True

    # Tripping one model does not affect other models.
    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("gpt-5", None)
    assert p._should_use_responses_api("o4-mini", None) is True

    # A subsequent success resets the tripped circuit.
    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("gpt-5", None)
    assert p._should_use_responses_api("gpt-5", None) is False
    p._record_responses_success("gpt-5", None)
    assert p._should_use_responses_api("gpt-5", None) is True

    # Probe is allowed again once the probe interval elapses.
    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("gpt-5", None)
    assert p._should_use_responses_api("gpt-5", None) is False
    p._responses_tripped_at["gpt-5:"] = time.monotonic() - _RESPONSES_PROBE_INTERVAL_S - 1
    assert p._should_use_responses_api("gpt-5", None) is True

    # Reasoning effort is keyed separately and normalized case-insensitively.
    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("o3", "high")
    assert p._should_use_responses_api("o3", "high") is False
    assert p._should_use_responses_api("o3", "low") is True

    p = _make_provider()
    for _ in range(_RESPONSES_FAILURE_THRESHOLD):
        p._record_responses_failure("o3", "High")
    assert p._should_use_responses_api("o3", "high") is False


def test_responses_error_fallback_classification():
    # Serde errors can also identify malformed user-provided request fields.
    # The known DeepSeek wire-shape bug is fixed at serialization time instead.
    cases = [
        (
            400,
            {
                "message": (
                    "Failed to deserialize the JSON body into the target type: "
                    'input: invalid type: string "Michael topped up DeepSeek ...", '
                    "expected a sequence at line 1 column 268612"
                ),
                "type": "invalid_request_error",
                "param": None,
            },
            False,
        ),
        (400, "parameter `instructions` is unsupported", True),
        (400, {"code": "unsupported_parameter", "param": "instructions"}, True),
        (400, {"code": "unsupported_value", "param": "instructions", "message": "Invalid instructions"}, False),
        (404, {"message": "Previous response with id 'resp_missing' not found"}, False),
        (422, {"message": "Unsupported value for max_output_tokens: must be at most 64"}, False),
    ]
    for status, body, expected in cases:
        err = _FakeAPIError(status, body)
        assert OpenAICompatProvider._should_fallback_from_responses_error(err) is expected, (status, body)


# DeepSeek Responses wire shape (PR #5214 root cause)


def test_deepseek_responses_wire_shape_keeps_reasoning_content_as_array():
    # Full-history fixture: DeepSeek's Responses gateway rejects reasoning
    # items whose ``content`` is a plain string ("input: invalid type: string
    # ..., expected a sequence"); the wire body must keep it as a part list.
    full_provider = _deepseek_provider(_make_provider())
    full_body = full_provider._build_responses_body(
        messages=[
            {
                "role": "assistant",
                "reasoning_content": "Michael topped up DeepSeek with $10.",
                "content": "All systems aligned now.",
            },
            {"role": "user", "content": "audit the custom tools"},
        ],
        tools=None,
        model="deepseek-v4-flash",
        max_tokens=1000,
        temperature=0.1,
        reasoning_effort=None,
        tool_choice=None,
    )
    reasoning_items = [item for item in full_body["input"] if item.get("type") == "reasoning"]
    assert len(reasoning_items) == 1
    assert reasoning_items[0]["content"] == [
        {"type": "reasoning_text", "text": "Michael topped up DeepSeek with $10."},
    ]

    # Replay fixture: both prior and pending reasoning items keep array content.
    replay_provider = _deepseek_provider(_make_provider())
    prior_items = [
        {
            "type": "reasoning",
            "id": "rs_1",
            "content": [{"type": "output_text", "text": "prior reasoning"}],
        },
        {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "prior answer"}],
            "status": "completed",
            "id": "msg_0",
        },
    ]
    state = build_responses_state(
        provider=replay_provider._responses_state_provider(),
        model="deepseek-v4-flash",
        input_items=prior_items,
        output_items=[],
    ).with_pending_messages([
        {
            "role": "assistant",
            "reasoning_content": "think first",
            "content": "answer",
        },
        {"role": "user", "content": "audit the custom tools"},
    ])
    replay_body = replay_provider._build_responses_body(
        messages=[
            {"role": "system", "content": "You are KITT."},
            {"role": "user", "content": "audit the custom tools"},
        ],
        tools=None,
        model="deepseek-v4-flash",
        max_tokens=1000,
        temperature=0.1,
        reasoning_effort=None,
        tool_choice=None,
        provider_context=ProviderCallContext(conversation_state=state),
    )
    replay_reasoning = [item for item in replay_body["input"] if item.get("type") == "reasoning"]
    assert len(replay_reasoning) == 2
    assert isinstance(replay_reasoning[0]["content"], list)
    assert replay_reasoning[0]["content"][0]["type"] == "output_text"
    assert isinstance(replay_reasoning[1]["content"], list)
    assert replay_reasoning[1]["content"][0]["type"] == "reasoning_text"
