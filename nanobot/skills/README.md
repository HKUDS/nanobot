# nanobot Skills

This directory contains built-in skills that extend nanobot's capabilities.

## Skill Format

Each skill is a directory containing a `SKILL.md` file with:
- YAML frontmatter (`name`, `description`, and optional behavior fields)
- Markdown instructions for the agent

Set `disable-model-invocation: true` for manual-only workflows. The skill stays
available to users through `$skill-name`, but its description is omitted from
model and subagent skill summaries and it is never injected by `always: true`.

## Attribution

These skills are adapted from [OpenClaw](https://github.com/openclaw/openclaw)'s skill system. The skill format and metadata structure follow OpenClaw's conventions to maintain compatibility.
