from __future__ import annotations

import re
from collections import deque
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

GUIDANCE_DOC_RELPATHS = (
    "AGENTS.md",
    "webui/README.md",
    "webui/COMPONENTS.md",
    "tui/README.md",
)

_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)\s]+)\)")
_HEADING_RE = re.compile(r"^#{1,6}\s+(.*)$")
_MD_LINK_INLINE_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")


def _github_heading_slug(heading: str) -> str:
    text = _MD_LINK_INLINE_RE.sub(r"\1", heading.strip().lower())
    text = text.replace("`", "").replace("*", "").replace("_", "")
    text = re.sub(r"[^\w\s-]", "", text)
    return text.strip().replace(" ", "-")


def _heading_anchors(md_path: Path) -> set[str]:
    anchors: set[str] = set()
    counts: dict[str, int] = {}
    in_fence = False
    for line in md_path.read_text(encoding="utf-8").splitlines():
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        match = _HEADING_RE.match(line)
        if not match:
            continue
        base = _github_heading_slug(match.group(1))
        seen = counts.get(base, 0)
        counts[base] = seen + 1
        anchors.add(base if seen == 0 else f"{base}-{seen}")
    return anchors


def _inline_code_spans(line: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    idx = 0
    length = len(line)
    while idx < length:
        if line[idx] != "`":
            idx += 1
            continue
        end = idx
        while end < length and line[end] == "`":
            end += 1
        ticks = line[idx:end]
        close = line.find(ticks, end)
        while close != -1 and (
            (close > 0 and line[close - 1] == "`")
            or (close + len(ticks) < length and line[close + len(ticks)] == "`")
        ):
            close = line.find(ticks, close + 1)
        if close != -1:
            spans.append((idx, close + len(ticks)))
            idx = close + len(ticks)
        else:
            idx = end
    return spans


def _relative_links(md_path: Path) -> list[tuple[int, str]]:
    links: list[tuple[int, str]] = []
    in_fence = False
    for lineno, line in enumerate(md_path.read_text(encoding="utf-8").splitlines(), 1):
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        code_spans = _inline_code_spans(line)
        for match in _LINK_RE.finditer(line):
            pos = match.start()
            if any(start <= pos < end for start, end in code_spans):
                continue
            target = match.group(1).strip()
            if target.startswith(("http://", "https://", "mailto:")):
                continue
            links.append((lineno, target))
    return links


def find_broken_links(repo_root: Path, docs: list[Path]) -> list[str]:
    root = repo_root.resolve()
    anchor_cache: dict[Path, set[str]] = {}
    errors: list[str] = []

    for doc in docs:
        rel_doc = doc.resolve().relative_to(root).as_posix()
        for lineno, raw_target in _relative_links(doc):
            target_part, _, anchor = raw_target.partition("#")
            resolved = (doc.parent / target_part).resolve() if target_part else doc.resolve()
            try:
                resolved.relative_to(root)
            except ValueError:
                errors.append(f"{rel_doc}:{lineno}: link escapes repository: {raw_target}")
                continue
            if not resolved.exists():
                errors.append(f"{rel_doc}:{lineno}: missing target: {raw_target}")
                continue
            if anchor and resolved.is_file() and resolved.suffix == ".md":
                anchors = anchor_cache.setdefault(resolved, _heading_anchors(resolved))
                if anchor.lower() not in anchors:
                    errors.append(
                        f"{rel_doc}:{lineno}: missing heading anchor #{anchor} in "
                        f"{resolved.relative_to(root).as_posix()}"
                    )
    return errors


def find_orphaned_agent_guides(repo_root: Path) -> list[str]:
    root = repo_root.resolve()
    agent_dir = root / ".agent"
    all_guides = {path.resolve() for path in agent_dir.glob("*.md")}
    if not all_guides:
        return []

    visited: set[Path] = set()
    queue: deque[Path] = deque([(root / "AGENTS.md").resolve()])
    while queue:
        current = queue.popleft()
        if current in visited or not current.is_file():
            continue
        visited.add(current)
        for _, raw_target in _relative_links(current):
            target_part, _, _ = raw_target.partition("#")
            if not target_part:
                continue
            resolved = (current.parent / target_part).resolve()
            if resolved in all_guides and resolved not in visited:
                queue.append(resolved)

    return sorted(path.relative_to(root).as_posix() for path in (all_guides - visited))


def test_agent_guidance_links_and_anchors_resolve() -> None:
    docs = [
        *(REPO_ROOT / rel for rel in GUIDANCE_DOC_RELPATHS),
        *sorted((REPO_ROOT / ".agent").glob("*.md")),
    ]
    errors = find_broken_links(REPO_ROOT, docs)
    assert not errors, "Broken agent navigation links:\n" + "\n".join(errors)


def test_all_agent_guides_are_reachable_from_agents_md() -> None:
    orphaned = find_orphaned_agent_guides(REPO_ROOT)
    assert not orphaned, (
        "Unreachable .agent guides (link from AGENTS.md or .agent/navigation.md): "
        + ", ".join(orphaned)
    )


def test_navigation_checks_catch_broken_links_anchors_and_orphans(tmp_path: Path) -> None:
    (tmp_path / ".agent").mkdir()
    (tmp_path / "src").mkdir()
    (tmp_path / "src/real.py").write_text("", encoding="utf-8")
    (tmp_path / "AGENTS.md").write_text(
        "See [nav](.agent/navigation.md).\n",
        encoding="utf-8",
    )
    (tmp_path / ".agent/navigation.md").write_text(
        "# Index\n\n"
        "Real [`src/real.py`](../src/real.py) and [anchor](guide.md#existing-section).\n"
        "Ignore `[inline](missing-inline.py)`.\n"
        "```md\n[fenced](missing-fenced.py)\n```\n"
        "Broken [file](../src/missing.py) and [bad anchor](guide.md#missing-section).\n",
        encoding="utf-8",
    )
    (tmp_path / ".agent/guide.md").write_text("# Existing Section\n", encoding="utf-8")
    (tmp_path / ".agent/orphan.md").write_text("# Orphan\n", encoding="utf-8")

    errors = find_broken_links(
        tmp_path,
        [tmp_path / "AGENTS.md", tmp_path / ".agent/navigation.md", tmp_path / ".agent/guide.md"],
    )
    assert errors == [
        ".agent/navigation.md:8: missing target: ../src/missing.py",
        ".agent/navigation.md:8: missing heading anchor #missing-section in .agent/guide.md",
    ]
    assert find_orphaned_agent_guides(tmp_path) == [".agent/orphan.md"]
