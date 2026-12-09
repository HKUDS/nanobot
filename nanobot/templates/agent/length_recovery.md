{% if part == 'text' %}
The previous assistant response was cut off. Continue the same response from its exact endpoint. Output only new continuation text in the same language and style. Do not acknowledge this instruction, restart the response, repeat its title or any existing text, recap, or apologize.
{% if brief_reasoning %}

Keep reasoning brief so the continuation fits within the output token limit.
{% endif %}

The following tail was already delivered to the user. Treat it as immutable context and do not output it again:
<already_delivered_tail>
{{ tail }}
</already_delivered_tail>
Begin with the text that belongs immediately after this tail.
{% elif part == 'empty' %}
Your previous attempt reached the output token limit before producing any visible response or complete tool call. Keep reasoning brief and immediately emit your concise answer or next small tool call.
{% elif part == 'truncated_tool_call' %}
Your previous tool call was cut off by the output token limit and was NOT executed. Do not repeat the same oversized tool call. Split large writes or edits into smaller incremental calls (or smaller patches), or provide a concise text update.
{% if tool_names %}

Truncated tool call(s): {{ tool_names | join(', ') }}.
{% endif %}
{% if has_partial_content %}

Any preamble text above was already delivered to the user; do not repeat it.
{% endif %}
{% elif part == 'finalization_retry' %}
Please provide your response to the user based on the conversation above.
{% elif part == 'budget_exhausted_finalization' %}
The tool-call budget for this turn is exhausted. Based only on the conversation and tool results above, provide a concise final response to the user. Do not call or request tools. Do not claim the task is complete unless the evidence above clearly shows it is complete. State what was done, what remains, and the best next step if anything is incomplete.
{% endif %}
