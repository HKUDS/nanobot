"""Join the curated source decisions, loading routes and inventory; validate all locators."""
from collections import Counter, defaultdict
from itertools import groupby
import json
import re

from inventory import records, write, main as manifest
from source import OUT, blobs, tree

CATS = {'R':'restatement','E':'enforceable','J':'judgment','N':'not_instruction'}

def runs(numbers):
    for _, it in groupby(enumerate(sorted(numbers)), lambda kv: kv[1]-kv[0]):
        seq = [v for _,v in it]; yield f'{seq[0]}-{seq[-1]}'


def structural(s):
    s=s.strip()
    return not s or s.startswith(('#', '```','{%','{{','<!--','-->','</rule>','<rule>')) or s in ('---','[Goal Runtime Guidance — host instructions]','[/Goal Runtime Guidance]') or re.fullmatch(r'[|: -]+',s)


def main():
    manifest()
    allpaths=tree(); paths={r['path']:r for r in records('paths.tsv')}
    routes={r['id']:r for r in records('routes.tsv')}
    data={p:s.decode().splitlines() for p,s in blobs({p:allpaths[p] for p in paths})}
    rows=[]; covered=defaultdict(set); evidence_cache={}; cited=set()
    def locator(ref):
        path,sep,span=ref.partition(':'); assert path in allpaths, ref
        cited.add(path)
        if sep:
            if path not in evidence_cache: evidence_cache[path]=len(data[path]) if path in data else len(next(blobs({path:allpaths[path]}))[1].splitlines())
            lo,hi=map(int,span.split('-')); assert 1<=lo<=hi<=evidence_cache[path], ref
    for r in routes.values():
        for ref in list(r.values())[-1].split(';'): locator(ref)
    def add(p,span,cat,note,refs=''):
        lo,*end=map(int,span.split('-')); hi=end[0] if end else lo
        assert 1<=lo<=hi<=len(data[p]),(p,lo,hi,len(data[p]))
        for ref in filter(None,refs.split(';')): locator(ref)
        covered[p].update(range(lo,hi+1)); r=paths[p]
        rows.append([p,lo,hi,CATS[cat],note,f'{p}:{lo}-{hi}',refs,r['audience'],r['routes'] or 'none'])
    for s in (OUT/'decisions.txt').read_text(encoding='utf-8').splitlines():
        if not s or s.startswith('#'): continue
        if s.startswith('@'): p=s[1:]; assert p in paths; continue
        span,cat,text=s.split(' ',2); note,_,refs=text.partition(' | '); add(p,span,cat,note,refs)
    for p,r in paths.items():
        assert all(k in routes for k in r['routes'].split(';') if k), r
        if r['kind']=='skill-body':
            n=data[p].index('---',1)+1
            add(p,f'1-{n}','R','Frontmatter is discovery metadata. The summary uses description and path when available; the stripped body is separate, not permanently injected.','nanobot/agent/skills.py:281-315;nanobot/agent/skills.py:352-367')
    for r in records('passages.tsv'):
        locator(r['path']+':'+r['range']); assert r['route'] in routes
        if r['route']=='example': add(r['path'],r['range'],'N',r['interpretation'])
    rows.sort(key=lambda r:(r[0],r[1],r[2],r[3])); write('statements.tsv','path start end category decision source_evidence corroboration audience routes'.split(),rows)
    coverage=[]; counts=Counter(r[0] for r in rows)
    for p,r in paths.items():
        lines=data[p]; content={i for i,s in enumerate(lines,1) if not structural(s)}; missing=content-covered[p]; kind=r['kind']
        if kind in {'human-doc','legal-notice','fixture-data','engineering-record','bundled-manual-source'}: status='human_or_data'; note='Not standing/model-directed policy. Quoted user prompts sampled, not exhaustively classified.'
        elif kind=='skill-helper': status='helper_code'; note='Executable/usage text not prompt policy. Embedded generated instructions recorded separately where present.'
        elif kind in {'technical-reference','contributor-doc'}: status='task_routed_reference'; note='Maintenance passages classified; remaining prose, recipes, examples and implementation details are human reference. No exhaustive claim for embedded directives.'
        elif missing: status='remaining_lines'; note='Unannotated non-structure lines listed; inspect before claiming exhaustive statement coverage.'
        else: status='range_reviewed'; note='Every non-structure line lies in a reviewed range. Mixed clauses can share ranges; not proof of atomic clause coverage.'
        coverage.append([p,status,counts[p],len(content),len(content-missing),';'.join(runs(missing)),note])
    write('coverage.tsv','path status rows nonstructure_lines within_reviewed_ranges remaining_nonstructure_ranges note'.split(),coverage)
    supporting = sorted(cited - paths.keys())
    write('evidence-paths.tsv','path bytes blob role'.split(),([p,allpaths[p][1],allpaths[p][0],'machine-policy-or-implementation-evidence;not-document-context'] for p in supporting))
    from source import BASE
    def amount(selected): return {'paths':len(selected),'bytes':sum(int(paths[p]['bytes']) for p in selected)}
    summary={'baseline':BASE,'inventory':amount(paths),'markdown':amount([p for p in paths if p.endswith('.md')]),'by_kind':{k:amount([p for p,v in paths.items() if v['kind']==k]) for k in sorted({v['kind'] for v in paths.values()})},'statement_decisions':dict(Counter(r[3] for r in rows)),'coverage_status':dict(Counter(r[1] for r in coverage)),'supporting_non_context_blobs':len(supporting)}
    (OUT/'summary.json').write_text(json.dumps(summary,indent=2)+'\n',encoding='utf-8',newline='\n')
    print('Statement decisions:',summary['statement_decisions']); print('Coverage:',summary['coverage_status'])

if __name__=='__main__': main()
