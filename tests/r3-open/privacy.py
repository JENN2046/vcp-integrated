"""Read-only marker check in dedicated synthetic guest, excluding originals and keys."""
import os, pathlib, sys, json, datetime
from socket import gethostname
assert gethostname()=='r3-open-qa' and os.getuid()==1601
root=pathlib.Path('/srv/r3data/private/product/state')
markers=[v.encode() for v in sys.argv[1:]]
assert len(markers)>0 and all(len(v)>=8 for v in markers)
blocked={'inbox','signers','.vcp-core','.vcp-human-client','node_modules','keyrings','home'}
scopes=['host/records.sqlite','host/records.sqlite-wal','host/records.sqlite-shm','logs','launcher.log',
'host/server.log','host/core','host/aa','host/responsibility','host/vector','host/diary','host/onering',
'host/rag','host/tmp','host/plugins','profile/Agents','profile/Local Storage','profile/DesktopData','profile/Session Storage']
counts={};hits=[]
def scan(p,scope):
    if p.is_symlink() or p.name in blocked or p.suffix in ['.key','.pem','.env']:return
    if p.is_dir():
        for child in p.iterdir():scan(child,scope)
    elif p.is_file():
        counts[scope]=counts.get(scope,0)+1
        with p.open('rb') as stream:
            tail=b''
            while chunk:=stream.read(65536):
                block=tail+chunk
                if any(m in block for m in markers):
                    hits.append(scope)
                    break
                tail=block[-128:]
for scope in scopes:scan(root/scope,scope)
print(json.dumps({'at':datetime.datetime.now(datetime.timezone.utc).isoformat(),'markers':len(markers),'files':counts,'hits':hits}))
assert not hits
