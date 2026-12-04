"""Build the path inventory from Git objects, never from the changing checkout."""
import csv
from collections import Counter
from pathlib import PurePosixPath
from source import BASE, OUT, blobs, tree


def records(filename):
    with (OUT / filename).open(encoding='utf-8', newline='') as f:
        return list(csv.DictReader(f, delimiter='\t'))


def write(name, columns, rows):
    with (OUT / name).open('w', encoding='utf-8', newline='') as f:
        w = csv.writer(f, delimiter='\t', lineterminator='\n'); w.writerow(columns); w.writerows(rows)


def scope(p):
    path = PurePosixPath(p.lower())
    return (path.suffix in {'.md', '.mdc', '.rules'} or p.startswith(('nanobot/skills/', '.agent/')) or
            path.name in {'.cursorrules', '.windsurfrules', '.clinerules', 'claude.md', 'agents.md'} or
            any(p.startswith(prefix) for prefix in ('.cursor/rules/', '.github/instructions/', '.claude/rules/', '.roo/rules/', '.clinerules/')))


def audience(p, by_path):
    first = by_path.get(p, [''])[0]
    if p == 'AGENTS.md': return 'repository-rule', 'coding-agent', 'repo'
    if p.startswith('.agent/'): return 'repository-rule', 'coding-agent', 'leaf'
    if p == 'nanobot/skills/README.md': return 'skill-catalog-doc', 'operator;skill-author', ''
    if p.endswith('/SKILL.md'): return 'skill-body', 'runtime-model', 'skill'
    if '/references/' in p: return 'skill-reference', 'runtime-model-on-lookup', first
    if '/scripts/' in p: return 'skill-helper', 'tool-runtime;skill-author', 'scaffold' if p.endswith('/init_skill.py') else 'helper'
    if p.endswith('/max_iterations_message.md'): return 'rendered-output', 'end-user', first
    if p.startswith('nanobot/templates/agent/'): return 'prompt-template', 'runtime-model', first
    if p == 'nanobot/templates/prompts/README.md': return 'override-authoring-doc', 'operator', 'override_doc'
    if p.startswith('nanobot/templates/'): return 'workspace-template', 'workspace-author;runtime-model-conditional', first
    bundled = p.startswith('docs/')
    if p in ('CONTRIBUTING.md','docs/releasing.md'): return 'contributor-doc','human-contributor;coding-agent-on-task' + (';runtime-model-on-lookup' if bundled else ''),'contrib' + (';manual_ref' if bundled else '')
    if p in ('docs/architecture.md','docs/channel-package-guide.md','docs/development.md','tui/README.md','webui/README.md','webui/COMPONENTS.md'): return 'technical-reference','human-contributor;coding-agent-on-task' + (';runtime-model-on-lookup' if bundled else ''), ('component' if p.endswith('COMPONENTS.md') else 'nav') + (';manual_ref' if p.startswith('docs/') else '')
    if p.startswith('docs/'): return 'bundled-manual-source','human-reader;runtime-model-on-lookup', 'manual_ref'
    if p.startswith('webui/src/tests/fixtures/'): return 'fixture-data','renderer-under-test',''
    if 'verification/' in p or '/proposals/' in p or p.startswith('tests/'): return 'engineering-record','human-contributor',''
    if p in ('THIRD_PARTY_NOTICES.md', 'tui/RELINKING.md', 'tui/SOURCE_OFFER.md') or '/licenses/' in p: return 'legal-notice','human-recipient',''
    return 'human-doc','human-reader',''


def main():
    paths={p:v for p,v in tree().items() if scope(p)}
    by_path={}
    for r in records('passages.tsv'): by_path.setdefault(r['path'], []).append(r['route'])
    rows = []
    for p, raw in blobs(paths):
        kind,aud,route=audience(p,by_path)
        assert raw and len(raw)==paths[p][1]
        rows.append([p,len(raw),len(raw.decode().splitlines()),kind,aud,route,paths[p][0],BASE])
    assert sum(r[0].endswith('.md') for r in rows)==127
    write('paths.tsv','path bytes lines kind audience routes blob baseline'.split(), rows)
    print(len(rows), 'paths;',sum(r[1] for r in rows),'bytes;',Counter(r[3] for r in rows))

if __name__=='__main__': main()
