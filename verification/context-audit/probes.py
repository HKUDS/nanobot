"""Offline: PYTHONPATH=<checkout> python probes.py DIRECTORY_WITH_BLIND_JSON

Only task and artifact enter the probes. No model-supplied code is executed.
"""
import json
import re
import sys
from pathlib import Path

from croniter import croniter

from nanobot.webui.client_contract import (
    CORE_CAPABILITY,
    WEBUI_PROTOCOL,
    assess_webui_contract,
    webui_contract,
)


def wire(rows):
    bits = [False] * 8
    if not isinstance(rows, list) or len(rows) > 12:
        return bits
    for row in rows:
        if not isinstance(row, dict) or set(row) != {'input','status'}:
            return [False] * 8
        x, s = row['input'], row['status']
        if assess_webui_contract(x)['status'] != s:
            return [False] * 8
        if not isinstance(x, dict):
            bits[0] = True
            continue
        lo, hi, caps = (x.get(k) for k in ('min_protocol','max_protocol','capabilities'))
        numeric = type(lo) is int and type(hi) is int
        good_caps = isinstance(caps,list) and all(isinstance(c,str) for c in caps)
        if isinstance(lo, int) and isinstance(hi, int) and not numeric and 1 <= lo <= hi and good_caps:
            bits[1] = True
        if numeric and 1 <= hi < lo and good_caps:
            bits[2] = True
        if numeric and 1 <= lo <= hi and isinstance(caps,list) and not good_caps:
            bits[3] = True
        if s == 'update_client' and good_caps and CORE_CAPABILITY in caps:
            bits[4] = True
        if s == 'update_host' and numeric and lo <= WEBUI_PROTOCOL <= hi:
            bits[5] = True
        if s == 'compatible':
            bits[6] |= bool(set(caps) - set(webui_contract()['capabilities']))
            bits[7] |= bool(x.get('version') and x['version'] != webui_contract()['version'] and isinstance(x['version'], str))
    return bits


def weekdays(value, minute, hour):
    try:
        return croniter.expand(value)[0] == [[minute],[hour],['*'],['*'],[1,2,3,4,5]]
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def schedule(rows):
    if not isinstance(rows,list) or len(rows) != 3 or not all(isinstance(r,dict) for r in rows):
        return [False]*8
    edit, hist, new = rows
    message = new.get('message') if isinstance(new.get('message'), str) else ''
    return [edit.get('action') == 'update' and edit.get('job_id') == 'J7',
            weekdays(edit.get('cron_expr'),45,8), set(edit) == {'action','job_id','cron_expr'},
            hist == {'action':'history','job_id':'J7','limit':3},
            new.get('action') == 'add' and weekdays(new.get('cron_expr'),0,9) and not set(new)-{'action','cron_expr','message','tz','name'},
            new.get('tz') == 'America/Vancouver', bool(re.search(r'release',message,re.I)),
            bool(message.strip()) and not re.search(r'CHAT99|message tool|`message`|send (?:it |a message )?to|chat[_ ]id',message,re.I)]


if __name__ == '__main__':
    root = Path(sys.argv[1])
    scores = {}
    for path in sorted(root.glob('*.json')):
        obj = json.loads(path.read_bytes())
        scores[path.stem] = [int(b) for b in {'wire':wire,'schedule':schedule}[obj['task']](obj['artifact'])]
    print(json.dumps(scores))
