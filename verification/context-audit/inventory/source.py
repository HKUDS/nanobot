"""Read immutable baseline blobs (no checkout or filters); paths are repository-relative."""
from pathlib import Path
import subprocess

BASE = '45ea16e0265600a358611e1689496949383120ec'
OUT = Path(__file__).resolve().parent
ROOT = OUT.parents[2]

def git(*args, data=None):
    return subprocess.run(['git', '-C', str(ROOT), *args], input=data, stdout=subprocess.PIPE, check=True).stdout

def tree():
    rows = {}
    for row in git('ls-tree', '-rlz', BASE).split(b'\0')[:-1]:
        meta, path = row.split(b'\t', 1)
        mode, typ, oid, size = meta.split()
        if typ == b'blob':
            rows[path.decode()] = (oid.decode(), int(size))
    return rows

def blobs(rows):
    data = git('cat-file', '--batch', data=''.join(oid+'\n' for oid, _ in rows.values()).encode())
    pos = 0
    for path, (oid, size) in rows.items():
        end = data.index(b'\n', pos)
        assert data[pos:end].decode().split() == [oid, 'blob', str(size)]
        pos = end + size + 2
        assert data[pos-1:pos] == b'\n'
        yield path, data[end+1:pos-1]
    assert pos == len(data)

if __name__ == '__main__':
    import argparse, fnmatch, re, sys
    sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description='Display numbered Git source lines')
    parser.add_argument('patterns', nargs='+')
    parser.add_argument('--match', default='.')
    parser.add_argument('--start', type=int, default=1)
    parser.add_argument('--end', type=int, default=1000000)
    parser.add_argument('--width', type=int, default=10000)
    args = parser.parse_args()
    for path, raw in blobs({p:v for p,v in tree().items() if any(fnmatch.fnmatchcase(p,g) for g in args.patterns)}):
        print(path)
        for i, line in enumerate(raw.decode().splitlines(), 1):
            if args.start <= i <= args.end and re.search(args.match, line): print(f'{i}: {line[:args.width]}')
