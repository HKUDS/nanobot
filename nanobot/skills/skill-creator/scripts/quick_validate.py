#!/usr/bin/env python3

import re
import sys
from pathlib import Path
from typing import Any, Optional, cast

try:
    import yaml
except ModuleNotFoundError:
    yaml = None
MAX_SKILL_NAME_LENGTH = 64
ALLOWED_FRONTMATTER_KEYS = {"name", "description", "metadata", "always", "license", "homepage", "allowed-tools"}
ALLOWED_RESOURCE_DIRS = {"scripts", "references", "assets"}
PLACEHOLDER_MARKERS = ("[todo", "todo:")

def _extract_frontmatter(content: str) -> Optional[str]:
    lines = content.splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            return "\n".join(lines[1:i])
    return None

def _parse_simple_frontmatter(frontmatter_text: str) -> Optional[dict[str, str]]:
    parsed: dict[str, str] = {}
    current_key: Optional[str] = None
    for raw_line in frontmatter_text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if raw_line[:1].isspace():
            if current_key is None:
                return None
            current_value = parsed[current_key]
            parsed[current_key] = f"{current_value}\n{stripped}" if current_value else stripped
            continue
        if ":" not in stripped:
            return None
        key, value = stripped.split(":", 1)
        key = key.strip()
        value = value.strip()
        if not key:
            return None
        if value in {"|", ">"}:
            parsed[key] = ""
            current_key = key
            continue
        if (value.startswith('"') and value.endswith('"')) or (value.startswith("'") and value.endswith("'")):
            value = value[1:-1]
        parsed[key] = value
        current_key = key
    return parsed

def _load_frontmatter(frontmatter_text: str) -> tuple[dict[str, Any] | None, str | None]:
    if yaml is not None:
        try:
            frontmatter = yaml.safe_load(frontmatter_text)
        except yaml.YAMLError as exc:
            return None, f"Invalid YAML in frontmatter: {exc}"
        return (None, 'Frontmatter must be a YAML dictionary') if not isinstance(frontmatter, dict) else (cast(dict[str, Any], frontmatter), None)
    frontmatter = _parse_simple_frontmatter(frontmatter_text)
    return (None, 'Invalid YAML in frontmatter: unsupported syntax without PyYAML installed') if frontmatter is None else (frontmatter, None)

def _validate_skill_name(name: str, folder_name: str) -> Optional[str]:
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name):
        return (f"Name '{name}' should be hyphen-case " "(lowercase letters, digits, and single hyphens only)")
    return f'Name is too long ({len(name)} characters). Maximum is {MAX_SKILL_NAME_LENGTH} characters.' if len(name) > MAX_SKILL_NAME_LENGTH else f"Skill name '{name}' must match directory name '{folder_name}'" if name != folder_name else None

def _validate_description(description: str) -> Optional[str]:
    if not (trimmed := description.strip()):
        return "Description cannot be empty"
    lowered = trimmed.lower()
    if any(marker in lowered for marker in PLACEHOLDER_MARKERS):
        return "Description still contains TODO placeholder text"
    return 'Description cannot contain angle brackets (< or >)' if '<' in trimmed or '>' in trimmed else f'Description is too long ({len(trimmed)} characters). Maximum is 1024 characters.' if len(trimmed) > 1024 else None

def validate_skill(skill_path: str | Path) -> tuple[bool, str]:
    skill_path = Path(skill_path).resolve()
    if not skill_path.exists():
        return False, f"Skill folder not found: {skill_path}"
    if not skill_path.is_dir():
        return False, f"Path is not a directory: {skill_path}"
    skill_md = skill_path / "SKILL.md"
    if not skill_md.exists():
        return False, "SKILL.md not found"
    try:
        content = skill_md.read_text(encoding="utf-8")
    except OSError as exc:
        return False, f"Could not read SKILL.md: {exc}"
    if (frontmatter_text := _extract_frontmatter(content)) is None:
        return False, "Invalid frontmatter format"
    frontmatter, error = _load_frontmatter(frontmatter_text)
    if error or frontmatter is None:
        return False, error or "Invalid frontmatter"
    if unexpected_keys := sorted(set(frontmatter.keys()) - ALLOWED_FRONTMATTER_KEYS):
        allowed = ", ".join(sorted(ALLOWED_FRONTMATTER_KEYS))
        unexpected = ", ".join(unexpected_keys)
        return (False, f"Unexpected key(s) in SKILL.md frontmatter: {unexpected}. Allowed properties are: {allowed}")
    if "name" not in frontmatter:
        return False, "Missing 'name' in frontmatter"
    if "description" not in frontmatter:
        return False, "Missing 'description' in frontmatter"
    if not isinstance((name := frontmatter['name']), str):
        return False, f"Name must be a string, got {type(name).__name__}"
    if name_error := _validate_skill_name(name.strip(), skill_path.name):
        return False, name_error
    if not isinstance((description := frontmatter['description']), str):
        return False, f"Description must be a string, got {type(description).__name__}"
    if description_error := _validate_description(description):
        return False, description_error
    always = frontmatter.get("always")
    if always is not None and not isinstance(always, bool):
        return False, f"'always' must be a boolean, got {type(always).__name__}"
    for child in skill_path.iterdir():
        if child.name == "SKILL.md":
            continue
        if child.is_dir() and child.name in ALLOWED_RESOURCE_DIRS:
            continue
        if child.is_symlink():
            continue
        return (False, f"Unexpected file or directory in skill root: {child.name}. "
            "Only SKILL.md, scripts/, references/, and assets/ are allowed.")
    return True, "Skill is valid!"
if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("Usage: python quick_validate.py <skill_directory>")
        sys.exit(1)
    valid, message = validate_skill(sys.argv[1])
    print(message)
    sys.exit(0 if valid else 1)
