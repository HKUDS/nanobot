from dataclasses import dataclass


@dataclass(frozen=True)
class GenerationSettings:
    """Default generation settings."""

    temperature: float = 0.7
    max_tokens: int = 4096
    reasoning_effort: str | None = None
    # In auto mode max_tokens is the guaranteed reserve used for compaction
    # and auxiliary calls. Agent requests can borrow unused input space.
    auto_output_limit: int | None = None

    def request_limit(self, input_budget: int, input_tokens: int | None) -> int:
        if self.auto_output_limit is None or input_tokens is None:
            return self.max_tokens
        spare = max(0, input_budget - input_tokens)
        return min(self.auto_output_limit, self.max_tokens + spare)
