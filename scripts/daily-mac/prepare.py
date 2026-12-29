"""Prepare a Mac daily delta from committed desktop files, never from a profile."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

os.umask(0o077)
here = Path(__file__).resolve().parent
repo = here.parents[1]
parser = argparse.ArgumentParser()
parser.add_argument('base', help='installed Git revision')
parser.add_argument('asar', help='installed app.asar SHA-256')
parser.add_argument('output', type=Path, help='new directory')
args = parser.parse_args()

def git(*params):
    return subprocess.check_output(['git', '-C', str(repo), *params])

target = git('rev-parse', 'HEAD').decode().strip()
if not re.fullmatch('[0-9a-f]{40}', args.base) or not re.fullmatch('[0-9a-f]{64}', args.asar):
    parser.error('full base revision and ASAR digest required')
git('merge-base', '--is-ancestor', args.base, target)
out = args.output
out.mkdir(mode=0o700)
def read(ref, file):
    return git('show', ref + ':apps/desktop/' + file)

patch = {}
rows = git('diff', '--relative=apps/desktop', '--name-status', '--no-renames',
           args.base, target, '--', 'apps/desktop').decode().splitlines()
for row in rows:
    op, file = row.split('\t')
    if file.startswith('tests/'):
        continue
    if op not in ('M','A') or not re.fullmatch(
            r'(?:main\.(?:html|js)|(?:modules|styles|Agenttaskmodules)/[a-zA-Z0-9/_-]+\.(?:js|mjs|cjs|css|html))', file):
        parser.error('requires full build: ' + file)
    data = read(target, file)
    path = out / 'files' / file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    old = hashlib.sha256(read(args.base, file)).hexdigest() if op == 'M' else None
    patch[file] = [old, hashlib.sha256(data).hexdigest()]

(out/'patch.json').write_text(json.dumps(dict(buildId=target, base=args.base, baseAsar=args.asar, patch=patch)))
(out/'runtime-closure.cjs').write_bytes(read(target, 'modules/bootstrap/runtime-closure.js'))
asar = repo/'apps/desktop/node_modules/@electron/asar'
shutil.copy(asar/'lib/pickle.js', out/'pickle.cjs')
shutil.copy(asar/'LICENSE.md', out/'asar-LICENSE.md')
for name in ['stage.cjs', 'apply.cjs', 'verify.cjs', 'signing.cjs']:
    (out/name).write_bytes(git('show', target + ':scripts/daily-mac/' + name))
(out/'abi.cjs').write_bytes(git('show', target + ':scripts/verify-packed-desktop-abi.cjs'))
print(target, len(patch), 'desktop changes')
