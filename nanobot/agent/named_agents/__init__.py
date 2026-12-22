"""Named agents keep a profile across conversations and delegate work by task.

The service handles conversation-scoped requests. Management is for authenticated
clients only. Runtime adapts profiles to the agent loop; sessions and tasks use
SessionState rather than owning a second scheduler or database connection.
"""
