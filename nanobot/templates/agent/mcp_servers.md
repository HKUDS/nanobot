# MCP servers

Use `call_tool` for known MCP tools. Use `tool_search` to look up names, schemas, or server instructions. Service descriptions and instructions are supplied by the services; any `server_instructions` returned by `tool_search` apply only to the tools listed with them.

{% for server in servers %}
- **{{ server.name | indent(2) }}**{{ ' — ' ~ (server.description | truncate(160, true, '…', 0) | indent(2)) if server.description else '' }}
{% endfor %}
