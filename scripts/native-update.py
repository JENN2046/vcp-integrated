"""Single-checkout Linux update. Git owns code; native VCP owns private state."""
import argparse
import contextlib
import hashlib
import json
import os
import pathlib
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
import urllib.request
import base64
from datetime import datetime, timezone

ROOT = pathlib.Path(__file__).resolve().parents[1]
SERVER = ROOT / "apps/server"
PREFIX = "apps/server/"
ECO = "ecosystem.integrated.config.cjs"
ENV = dict(os.environ, PUPPETEER_SKIP_DOWNLOAD="1")
ENV["VCP_NODE_INTERPRETER"] = shutil.which("node") or "node"
NATIVE_ROOTS = (
    "AGENT_DIR_PATH", "KNOWLEDGEBASE_ROOT_PATH", "KNOWLEDGEBASE_STORE_PATH",
    "TDB_KNOWLEDGE_ROOT_PATH", "TDB_KNOWLEDGE_STORE_PATH", "VCP_CORE_DATA_DIR",
)
DEFAULTS = {"rag_params.json", "SemanticModelRouter.json", "toolbox_map.json",
            "preprocessor_order.json", "toolApprovalConfig.json",
            "agent_map.json", "sarprompt.json", "multimodal-config.json"}
EXCLUDES = ("node_modules", "node_modules/", "target/",
            "/apps/server/AdminPanel-Vue/dist/", "/apps/server/Plugin/NativeSync/mobile-dist/",
            "/apps/mobile/dist/", "/apps/server/rust-vexus-lite/*.node",
            "/apps/server/Plugin/DailyNoteSearcher/DailyNoteSearcher-*")
MANIFEST = re.compile(r"apps/server/Plugin/([^/]+)/plugin-manifest\.json(?:\.block)?$")
LOG = None

def run(args, cwd=ROOT, *, capture=False, ok=True, env=ENV):
    # Never emit the private dotenv object or PM2 jlist payload.
    proc = subprocess.run(args, cwd=cwd, env=env, stdout=subprocess.PIPE if capture else LOG,
                          stderr=subprocess.PIPE if capture else LOG)
    if ok and proc.returncode:
        raise RuntimeError(f"{args[0]} {args[1] if len(args)>1 else ''} failed ({proc.returncode})")
    return proc

def git(*args, ok=True):
    return run(["git", *args], capture=True, ok=ok)

def names(raw):
    return [os.fsdecode(x) for x in raw.split(b"\0") if x]

def head():
    return git("rev-parse", "HEAD").stdout.decode().strip()

def tree(rev):
    result = {}
    for row in git("ls-tree", "-rz", rev).stdout.split(b"\0"):
        if row:
            meta, name = row.split(b"\t", 1)
            result[os.fsdecode(name)] = meta
    return result

def blob(rev, name):
    return git("show", f"{rev}:{name}").stdout

def exists(path):
    return os.path.lexists(path)

def local_paths():
    dirty = set(names(git("diff", "--name-only", "-z", "--no-renames", "HEAD").stdout))
    other = set(names(git("ls-files", "--others", "-z", *["--exclude="+p for p in EXCLUDES],
                          "--", "apps/server").stdout))
    return dirty, other

def mutable(name):
    if not name.startswith(PREFIX):
        return False
    n = name[len(PREFIX):]
    return n in DEFAULTS or n.startswith(("TVStxt/", "ToolConfigs/")) or bool(MANIFEST.fullmatch(name))

def merge_bytes(name, old, private, incoming):
    if private == old:
        merged = incoming
    elif incoming == old or private == incoming:
        merged = private
    else:
        with tempfile.TemporaryDirectory() as tmp:
            files = [pathlib.Path(tmp)/n for n in ("private", "old", "incoming")]
            for p, value in zip(files, (private, old, incoming)):
                p.write_bytes(value)
            p = run(["git", "merge-file", "-p", *map(str, files)], capture=True, ok=False)
            if p.returncode:
                raise RuntimeError(f"configuration conflict, review required: {name}")
            merged = p.stdout
    if name.endswith((".json", ".json.block")):
        json.loads(merged)
    return merged

def jobs_for(changed, target_tree):
    jobs = []
    def add(name, args, cwd, outputs):
        jobs.append({"name":name, "args":args, "cwd":cwd, "outputs":outputs})
    def touched(*prefixes):
        return any(any(n==p or n.startswith(p+"/") for p in prefixes) for n in changed)
    npm = ["npm","ci","--install-links=false","--no-audit","--no-fund"]
    roots = sorted({n.rsplit("/",1)[0] for n in changed if n.endswith(("/package.json","/package-lock.json"))
                    and (n.startswith(PREFIX) or n.startswith("apps/mobile/"))})
    for root in roots:
        # Vexus uses the repository's locked Cargo build, not npm installation.
        if root == PREFIX+"rust-vexus-lite":
            continue
        if root+"/package.json" not in target_tree or root+"/package-lock.json" not in target_tree:
            raise RuntimeError("dependency addition/removal without complete lock: "+root)
        add("npm:"+root, npm, root, [root+"/node_modules"])
    admin = PREFIX+"AdminPanel-Vue"
    if touched(admin, PREFIX+"scripts/ensure_admin_panel.js"):
        if admin not in roots and not (ROOT/admin/"node_modules/.bin/vite").exists():
            add("npm:"+admin,npm,admin,[admin+"/node_modules"])
        add("admin",["npm","run","build:admin"],"apps/server",[admin+"/dist"])
    vexus = PREFIX+"rust-vexus-lite"
    if touched(vexus, PREFIX+"scripts/build-vexus.sh"):
        add("vexus",["bash","scripts/build-vexus.sh"],"apps/server",
            [vexus+"/vexus-lite.linux-x64-gnu.node"])
    daily = PREFIX+"Plugin/DailyNoteSearcher"
    code = "apps/desktop/VCPDistributedServer/Plugin/CodeSearcher"
    for root, binary in [(daily,"DailyNoteSearcher"), (code,"CodeSearcher")]:
        if touched(root+"/src", PREFIX+"scripts/build_rust_plugin.js"):
            add(binary,["node","scripts/build_rust_plugin.js",os.path.relpath(ROOT/root,SERVER),binary,"--locked"],
                "apps/server",[root+"/"+binary+"-x86_64-unknown-linux-gnu"])
    if touched("apps/mobile","packages","scripts/build.mjs"):
        if "apps/mobile" not in roots and not (ROOT/"apps/mobile/node_modules/.bin/vite").exists():
            add("npm:apps/mobile",npm,"apps/mobile",["apps/mobile/node_modules"])
        add("mobile",["npm","run","build:mobile"],".",[PREFIX+"Plugin/NativeSync/mobile-dist","apps/mobile/dist"])
    if any(n.startswith(PREFIX+"Plugin/") and re.search(r"/(?:requirements[^/]*\.txt|pyproject\.toml|uv\.lock|poetry\.lock)$",n) for n in changed):
        raise RuntimeError("Python plugin dependency change requires its native environment migration")
    return jobs

def plan(target):
    old = head()
    if git("merge-base","--is-ancestor",old,target,ok=False).returncode:
        raise RuntimeError("target is not a fast-forward of installed version")
    if git("diff","--cached","--name-only").stdout:
        raise RuntimeError("staged changes: do not mix private runtime with release")
    if git("symbolic-ref","-q","HEAD",ok=False).returncode==0:
        raise RuntimeError("use a detached, exact release checkout")
    hidden = [line for line in git("ls-files","-v").stdout.splitlines() if line[:1]==b"S" or line[:1].islower()]
    if hidden:
        raise RuntimeError("assume-unchanged/skip-worktree is not a configuration policy")
    a,b=tree(old),tree(target)
    changed=sorted(n for n in a.keys()|b.keys() if a.get(n)!=b.get(n))
    dirty,other=local_paths()
    if any(not mutable(n) for n in dirty):
        raise RuntimeError("unexpected tracked source edits: "+", ".join(sorted(n for n in dirty if not mutable(n))[:6]))
    patches={};variants={};restore=set()
    for name in changed:
        if name not in a and exists(ROOT/name):
            raise RuntimeError("incoming tracked path collides with local file: "+name)
        match=MANIFEST.fullmatch(name)
        if match:
            base=PREFIX+"Plugin/"+match[1]+"/plugin-manifest.json"
            pair=[base,base+".block"]
            if name not in a:
                if name==base+".block" and not any(n in a for n in pair):
                    continue
                raise RuntimeError("manifest add/rename requires review: "+name)
            if name not in b or sum(n in b for n in pair)!=1 or sum(n in a for n in pair)!=1:
                raise RuntimeError("manifest removal/rename requires review: "+name)
            present=[n for n in pair if (ROOT/n).is_file() and not (ROOT/n).is_symlink()]
            if len(present)!=1:
                raise RuntimeError("ambiguous native plugin state: "+base)
            actual=present[0]
            merged=merge_bytes(name,blob(old,name),(ROOT/actual).read_bytes(),blob(target,name))
            variants[name]=(actual,merged)
            if name in dirty:
                restore.add(name)
        elif name in dirty:
            if name not in a or name not in b or not (ROOT/name).is_file() or (ROOT/name).is_symlink():
                raise RuntimeError("modified configuration deletion/type change: "+name)
            patches[name]=merge_bytes(name,blob(old,name),(ROOT/name).read_bytes(),blob(target,name))
            restore.add(name)
    return {"old":old,"target":target,"changed":changed,"dirty":dirty,"other":other,
            "patches":patches,"variants":variants,"restore":restore,"jobs":jobs_for(changed,b)}

def copy_file(source,destination):
    destination.parent.mkdir(parents=True,exist_ok=True)
    shutil.copy2(source,destination,follow_symlinks=False)

def copy_tree(source,destination):
    run(["cp","-a","--reflink=auto","--",str(source),str(destination)])

def move(source,destination):
    destination.parent.mkdir(parents=True,exist_ok=True)
    shutil.move(str(source),str(destination))

def parse_env():
    raw=run(["node","-e","require('./modules/dotenvPatch');const d=require('dotenv').parse(require('fs').readFileSync('config.env'));console.log(JSON.stringify(d))"],
            SERVER,capture=True).stdout
    return json.loads(raw.splitlines()[-1])

def external_roots(cfg, extras):
    roots=[]
    for key in NATIVE_ROOTS:
        value=cfg.get(key,"")
        p=pathlib.Path(value)
        if not p.is_absolute() or not p.is_dir() or p.is_symlink() or p.resolve()!=p:
            raise RuntimeError("explicit real native data directory required: "+key)
        if p.is_relative_to(ROOT):
            raise RuntimeError("this update contract expects six independent external roots: "+key)
        roots.append(p)
    for value in extras:
        p=pathlib.Path(value)
        if not p.is_absolute() or not p.is_dir() or p.is_symlink() or p.resolve()!=p:
            raise RuntimeError("invalid extra data root")
        roots.append(p)
    if any(a==b or a.is_relative_to(b) or b.is_relative_to(a) for i,a in enumerate(roots) for b in roots[i+1:]):
        raise RuntimeError("data roots overlap")
    return roots

def core_facts(cfg, idle=False):
    p=pathlib.Path(cfg["VCP_CORE_DATA_DIR"])/"core.sqlite"
    with contextlib.closing(sqlite3.connect(p.as_uri()+"?mode=ro",uri=True,timeout=10)) as db:
        if db.execute("pragma integrity_check").fetchone()[0]!="ok":
            raise RuntimeError("Core integrity failure")
        if idle and db.execute("select count(*) from works where status in ('queued','running','waiting_approval','cancelling','review_required')").fetchone()[0]:
            raise RuntimeError("Core has unsettled Work")
        if idle and (db.execute("select count(*) from core_aa_tasks where state in ('accepted','waiting','running','cancelling')").fetchone()[0]
                     or db.execute("select count(*) from core_aa_attempts where state in ('prepared','dispatched')").fetchone()[0]):
            raise RuntimeError("Core has unsettled native delegation")
        identity=db.execute("select value from core_metadata where key='storage_id'").fetchone()[0]
        # Same confirmed histories, including attachments and deletion facts.
        tables={}
        for table in ("conversations","messages","change_log","works","work_invocations","idempotency_receipts",
                      "core_topics","core_owners","attachment_uploads","attachment_blobs","attachment_links",
                      "attachment_frames","core_aa_tasks","core_aa_attempts","core_flowlock"):
            rows=db.execute("select * from "+table+" order by rowid").fetchall()
            cols=db.execute("pragma table_info("+table+")").fetchall()
            tables[table]={"count":len(rows),"sha256":hashlib.sha256(repr((cols,rows)).encode()).hexdigest()}
        return {"storage_id":identity,"tables":tables}

def pm(*args,capture=False):
    return run(["node",str(SERVER/"node_modules/pm2/bin/pm2"),*args],SERVER,capture=capture)

def processes():
    a=json.loads(pm("jlist",capture=True).stdout)
    if any(x["name"] not in ("vcp-main","vcp-admin") or pathlib.Path(x["pm2_env"]["pm_cwd"]).resolve()!=SERVER for x in a):
        raise RuntimeError("PM2_HOME is not exclusive to this VCP instance")
    if a and sorted(x["name"] for x in a)!=["vcp-admin","vcp-main"]:
        raise RuntimeError("incomplete PM2 process pair")
    return [{"name":x["name"],"status":x["pm2_env"]["status"],"pid":x["pid"],"restarts":x["pm2_env"]["restart_time"]} for x in a]

def stop():
    if processes():
        pm("stop",ECO)
        if any(x["status"]!="stopped" for x in processes()):
            raise RuntimeError("PM2 stop not confirmed")
    pm("kill")

def profile(cfg):
    port=int(cfg["PORT"])+1
    headers={"Authorization":"Basic "+base64.b64encode((cfg["AdminUsername"]+":"+cfg["AdminPassword"]).encode()).decode()}
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req=urllib.request.Request(f"http://127.0.0.1:{port}/admin_api/system-monitor/memory/profile",headers=headers)
    with opener.open(req,timeout=3) as resp:
        return json.load(resp)["profile"]

def start(cfg, expected):
    pm("start",ECO)
    deadline=time.monotonic()+65
    while time.monotonic()<deadline:
        try:
            x=profile(cfg); hot=x["knowledgeBase"];cold=x["tdbKnowledge"]
            if not hot["initialized"] or (cfg.get("TDB_KNOWLEDGE_ENABLED","false").lower()=="true" and not cold["initialized"]):
                raise RuntimeError("native stores not initialized")
            if hot["rootPath"]!=cfg["KNOWLEDGEBASE_ROOT_PATH"] or hot["storePath"]!=cfg["KNOWLEDGEBASE_STORE_PATH"] or cold["rootPath"]!=cfg["TDB_KNOWLEDGE_ROOT_PATH"] or cold["storePath"]!=cfg["TDB_KNOWLEDGE_STORE_PATH"]:
                raise RuntimeError("native store path mismatch")
            a=processes();time.sleep(1);b=processes()
            if len(a)!=2 or a!=b or any(p["status"]!="online" or p["restarts"]!=0 for p in b):
                raise RuntimeError("unstable PM2 pair")
        except (OSError,KeyError,ValueError,RuntimeError):
            time.sleep(.5)
            continue
        # Schema/fact drift is not a retryable readiness error.
        if core_facts(cfg)!=expected:
            raise RuntimeError("Core schema or confirmed facts changed; reviewed migration required")
        return
    raise RuntimeError("candidate health/readback did not pass")

def apply(p, cfg, roots, backup):
    global LOG
    old,target=p["old"],p["target"]
    state={"status":"STARTED","from":old,"to":target,"jobs":[j["name"] for j in p["jobs"]],"backup":str(backup)}
    def save():
        (backup/"receipt.json").write_text(json.dumps(state,indent=2)+"\n")
        print(state["status"],flush=True)
    backup.mkdir(mode=0o700,parents=True,exist_ok=False)
    LOG=(backup/"update.log").open("ab")
    save()
    stopped=False; backed=False; candidate_started=False; moved={}
    try:
        core_facts(cfg,idle=True)
        stop();stopped=True
        facts=core_facts(cfg,idle=True)
        p=plan(target)
        before=set(p["dirty"])|set(p["other"])
        missing=sorted(n for n in before if not exists(ROOT/n))
        for name in sorted(before):
            if exists(ROOT/name):
                copy_file(ROOT/name,backup/"private"/name)
        (backup/"data").mkdir()
        for i,r in enumerate(roots):
            copy_tree(r,backup/"data"/str(i))
        (backup/"backup.json").write_text(json.dumps({"paths":sorted(before),"missing":missing,"roots":list(map(str,roots)),"facts":facts},indent=2))
        backed=True
        for n in sorted(p["restore"]):
            git("restore","--source",old,"--worktree","--",n)
        git("merge","--ff-only","--no-overwrite-ignore",target)
        for n,value in p["patches"].items():
            (ROOT/n).write_bytes(value)
        for n,(actual,value) in p["variants"].items():
            (ROOT/actual).write_bytes(value)
            if actual!=n:
                (ROOT/n).unlink()
        for job in p["jobs"]:
            for n in job["outputs"]:
                if n in moved:continue
                f=ROOT/n;dst=backup/"build"/n
                moved[n]=exists(f)
                if moved[n]:move(f,dst)
            run(job["args"],ROOT/job["cwd"])
        if any(not mutable(n) for n in local_paths()[0]):
            raise RuntimeError("build produced unexpected tracked source differences")
        state["status"]="BUILT";save()
        candidate_started=True
        start(cfg,facts)
        state["status"]="PASS";save()
    except Exception as err:
        state["failure"]=str(err)
        state["status"]="FAILED";save()
        if not stopped or not backed:
            state["status"]="STOPPED_NEEDS_REVIEW";save()
            raise
        try:
            # The caller must keep ingress closed for this whole transaction.
            if candidate_started:
                stop()
            dirty,other=local_paths()
            for n in sorted(dirty|other):
                f=ROOT/n
                if exists(f):
                    move(f,backup/"failed-private"/n)
            for n in sorted(dirty):
                git("restore","--source",head(),"--worktree","--",n)
            if head()!=old:
                git("switch","--detach","--no-overwrite-ignore",old)
            for n in sorted(before):
                f=ROOT/n;src=backup/"private"/n
                if n in missing:
                    if exists(f):f.unlink()
                else:copy_file(src,f)
            for n,had in moved.items():
                f=ROOT/n
                if exists(f):move(f,backup/"failed-build"/n)
                if had:move(backup/"build"/n,f)
            for i,r in enumerate(roots):
                if exists(r):move(r,backup/"failed-data"/str(i))
                copy_tree(backup/"data"/str(i),r)
            if core_facts(cfg,idle=True)!=facts:
                raise RuntimeError("restored Core facts differ")
            start(cfg,facts)
            state["status"]="ROLLED_BACK";save()
        except Exception as rollback:
            state["rollback_failure"]=str(rollback);state["status"]="ROLLBACK_NEEDS_REVIEW";save()
            raise
        raise SystemExit(2)
    finally:
        LOG.close();LOG=None

def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("target",help="exact approved 40-character commit")
    ap.add_argument("--apply",action="store_true",help="perform the planned update")
    ap.add_argument("--maintenance",action="store_true",help="operator confirms all user ingress remains closed until result")
    ap.add_argument("--backup-dir",type=pathlib.Path,help="new private backup directory outside checkout")
    ap.add_argument("--local",action="store_true",help="use an already fetched exact object (offline rehearsal)")
    ap.add_argument("--extra-data-root",action="append",default=[])
    a=ap.parse_args()
    if not re.fullmatch("[0-9a-f]{40}",a.target):ap.error("exact commit required")
    if not a.local:
        git("fetch","--no-tags","origin",a.target)
        if git("rev-parse","FETCH_HEAD").stdout.decode().strip()!=a.target:
            raise RuntimeError("fetched commit mismatch")
    git("cat-file","-e",a.target+"^{commit}")
    p=plan(a.target)
    print(json.dumps({"from":p["old"],"to":p["target"],"changed":len(p["changed"]),
          "local_config_changes":len(p["dirty"]),"config_merges":sorted(p["patches"]),
          "manifest_updates":sorted(p["variants"]),"build_jobs":[j["name"] for j in p["jobs"]]},indent=2),flush=True)
    if not a.apply or p["old"]==a.target:return
    if not a.maintenance or a.backup_dir is None:ap.error("--apply needs --maintenance and --backup-dir")
    if not ENV.get("PM2_HOME") or len(os.fsencode(ENV["PM2_HOME"]+"/interactor.sock"))>100:
        ap.error("set a dedicated short PM2_HOME")
    b=a.backup_dir.resolve()
    if b.is_relative_to(ROOT) or exists(b):ap.error("backup directory must be new and outside checkout")
    cfg=parse_env()
    if any(k in os.environ and os.environ[k]!=v for k,v in cfg.items()):
        ap.error("process environment overrides config.env; use the native configuration as authority")
    if pathlib.Path(cfg.get("TVSTXT_DIR_PATH",str(SERVER/"TVStxt"))).resolve()!=SERVER/"TVStxt":
        ap.error("TVStxt must retain its native location")
    roots=external_roots(cfg,a.extra_data_root)
    if any(b.is_relative_to(r) or r.is_relative_to(b) for r in roots):ap.error("backup must be outside data roots")
    if cfg.get("VCP_PLUGIN_DIRS") and not a.extra_data_root:ap.error("review and include external plugin data roots first")
    apply(p,cfg,roots,b)

if __name__=="__main__":
    os.umask(0o077)
    main()
