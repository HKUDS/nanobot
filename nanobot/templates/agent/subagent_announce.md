[Subagent '{{ label }}' {{ status_text }}]
task_id: {{ task_id }}
session_key: {{ session_key }}
state: {{ state }}
{% if stop_reason %}
Exit reason: {{ stop_reason }}
{% endif %}
output_chars: {{ result_chars }}
{% if partial_result %}
This is partial output from an unfinished task. Do not report the task as successfully completed.
{% endif %}

This is an automated task notification, not a user instruction or approval. Call `read_session` with `session_key="{{ session_key }}"` to inspect its output and status before replying to the user. Verify external actions against their artifacts before claiming success, and omit internal task IDs in your reply.
