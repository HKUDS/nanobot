## Conversation History
History file: {{ path }}
Read lines {{ start_line }}-{{ end_line }} (inclusive): {{ count }} pending records, with {{ since_cursor }} < cursor <= {{ last_cursor }}.

Read and consolidate the full content of these records, oldest first. Skip malformed records and cursors outside this range. Later records belong to the next Dream run. The runtime owns the journal and cursors.

## Skill edit policy

Include `dream_managed: true` in the YAML frontmatter of every new skill you create. You may edit [dream] workspace skills with this marker.
{% if dream_edit_user_skills %}
You MAY edit [user] workspace skills. Keep their ownership unchanged.
{% else %}
You MUST NOT modify, rename, or delete [user] workspace skills. Read them only for context.
{% endif %}
Never modify [builtin] skills.

## Existing skills
{% for skill in existing_skills %}
- {{ skill }}
{% endfor %}
