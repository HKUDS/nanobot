# MCP servers

Use `tool_search` to find a tool, then invoke it with `call_tool`. Service descriptions and usage notes are supplied by the services. Notes returned by search apply only to the tools listed with them.

{% for server in servers %}
- **{{ server.name | indent(2) }}**{{ ' — ' ~ (server.description | truncate(160, true, '…', 0) | indent(2)) if server.description else '' }}
{% endfor %}
