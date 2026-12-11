
"""Single-checkout Linux update. Git owns code; native VCP owns private state."""
import argparse
import contextlib
import hashlib
import json
import os
import pathlib
import posixpath
import re
import shlex
import shutil
import sqlite3
import subprocess
import tempfile
import time
import urllib.request
import base64
import pwd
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
            "/apps/server/Plugin/DailyNoteSearcher/DailyNoteSearcher-*",
            "/apps/server/Plugin/CodeSearcher/CodeSearcher-x86_64-unknown-linux-gnu")
MANIFEST = re.compile(r"apps/server/Plugin/([^/]+)/plugin-manifest\.json(?:\.block)?$")
LOG = None
LIFECYCLE = None
NPM_INSTALL_SCRIPTS = ("preinstall", "install", "postinstall", "prepublish",
                       "preprepare", "prepare", "postprepare", "dependencies")
# Reviewed native common path: it preserves process.argv and its --mobile guard.
# A new common path must build normally until its mode contract is reviewed.
NATIVE_MOBILE_PREFIX_SHA256 = "3156bdbff4a9e2158375c083d1d52c2830e29a26198f47116d164594336b9923"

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

class DependencyScope:
    """Select environments using native state, without loading plugin code."""
    def __init__(self, old, target, old_tree, target_tree, variants):
        self.old, self.target = old, target
        self.before, self.after, self.variants = old_tree, target_tree, variants
        self.states = {}
        # The backend calls this binary outside PluginManager (dailyNotesRoutes).
        self.shared = {PREFIX+"Plugin/DailyNoteSearcher"}
        # A blocked plugin can still contain a module imported by the host.
        # Use the target's literal host imports, not a plugin-name allowlist.
        refs = git("grep", "-l", "-z", "-F", "Plugin/", target, "--", "apps/server", ok=False)
        if refs.returncode not in (0, 1):
            raise RuntimeError("cannot inspect native host dependency references")
        pattern = r'''(?:\brequire\s*\(\s*|\bimport\s*\(\s*|\bfrom\s*)['"]([^'"]+)['"]'''
        for entry in names(refs.stdout):
            name = entry[len(target)+1:]
            if (not name.endswith((".js", ".cjs", ".mjs")) or
                    name.startswith(PREFIX+"Plugin/") or "/tests/" in name):
                continue
            for ref in re.findall(pattern, blob(target, name).decode("utf-8")):
                if ref.startswith("."):
                    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(name), ref))
                    owner = self.owner(resolved)
                    if owner:
                        self.shared.add(owner)

    @staticmethod
    def owner(name):
        if name.startswith(PREFIX+"Plugin/"):
            return "/".join(name.split("/")[:4])
        return None

    def state(self, root):
        if root in self.states:
            return self.states[root]
        pair = [root+"/plugin-manifest.json", root+"/plugin-manifest.json.block"]
        tracked_before = [n for n in pair if n in self.before]
        tracked_after = [n for n in pair if n in self.after]
        present = [n for n in pair if exists(ROOT/n)]
        if (len(present)>1 or any(not (ROOT/n).is_file() or (ROOT/n).is_symlink() for n in present)
                or (tracked_before and not present)):
            raise RuntimeError("ambiguous native plugin state: "+root)
        if not tracked_before and present and tracked_after:
            admitted = self.variants.get(pair[1])
            if (tracked_after != [pair[1]] or present != [pair[0]] or
                    admitted != (pair[0], (ROOT/pair[0]).read_bytes())):
                raise RuntimeError("incoming plugin has unmanaged native state: "+root)
        if present:
            actual = present[0]
            raw = (ROOT/actual).read_bytes()
            for _, (path, merged) in self.variants.items():
                if path == actual:
                    raw = merged
                    break
        elif len(tracked_after)==1:
            actual = tracked_after[0]
            raw = blob(self.target, actual)
        elif tracked_after:
            raise RuntimeError("ambiguous target plugin state: "+root)
        else:
            # Embedded code such as NativeSync has no plugin manifest.
            self.states[root] = (True, "embedded-component", {})
            return self.states[root]
        manifest = json.loads(raw)
        if not isinstance(manifest, dict):
            raise RuntimeError("invalid native plugin manifest: "+root)
        sentinel = root+"/.disabled"
        if sentinel in self.after:
            if self.after[sentinel].startswith(b"120000"):
                if self.before.get(sentinel)!=self.after[sentinel]:
                    raise RuntimeError("changed .disabled symlink requires native state review: "+root)
                disabled = (ROOT/sentinel).exists()
            else:
                disabled = True
        else:
            # Native fs.access follows links; a dangling marker is not disabled.
            disabled = sentinel not in self.before and (ROOT/sentinel).exists()
        reason = "native-disabled" if disabled else "native-blocked" if actual.endswith(".block") else "native-enabled"
        self.states[root] = (not disabled and not actual.endswith(".block"), reason, manifest)
        return self.states[root]

    def selected(self, name):
        owner = self.owner(name)
        if owner is None:
            return True, "required-component"
        selected, reason, _ = self.state(owner)
        if owner in self.shared:
            return True, "host-shared-component"
        return selected, reason

    @staticmethod
    def mentions_path(text, owner, directory):
        tokens = [str(text)]
        try:
            tokens += shlex.split(str(text))
        except ValueError:
            # An unparsed command cannot establish an unrelated skill resource.
            return True
        for token in tokens:
            value = token.split("=", 1)[-1] if token.startswith("-") else token
            value = value.replace("\\", "/").rstrip(";,")
            if value.startswith(str(ROOT)+"/"):
                value = value[len(str(ROOT))+1:]
                path = posixpath.normpath(value)
            else:
                path = posixpath.normpath(posixpath.join(owner, value))
            if path==directory or path.startswith(directory+"/"):
                return True
        return False

    def environment_references(self, owner, skill):
        for rev, tree_ in ((self.old, self.before), (self.target, self.after)):
            package = owner+"/package.json"
            if package in tree_:
                scripts = json.loads(blob(rev, package)).get("scripts", {})
                if any(self.mentions_path(scripts.get(k, ""), owner, skill) for k in NPM_INSTALL_SCRIPTS):
                    return True
            pending = [path for path in tree_ if posixpath.dirname(path)==owner and
                       re.fullmatch(r"requirements[^/]*\.txt", posixpath.basename(path))]
            seen = set()
            while pending:
                path = pending.pop()
                if path==skill or path.startswith(skill+"/"):
                    return True
                if path in seen or path not in tree_:
                    continue
                seen.add(path)
                text = blob(rev, path).decode("utf-8").replace("\\\n", "")
                for line in text.splitlines():
                    try:
                        args = shlex.split(line, comments=True)
                    except ValueError:
                        return True
                    if not args:
                        continue
                    token = args[0]
                    if token in ("-r", "-c", "--requirement", "--constraint"):
                        if len(args)<2:
                            return True
                        include = args[1]
                    elif token.startswith(("--requirement=", "--constraint=")):
                        include = token.split("=",1)[1]
                    elif token.startswith(("-r", "-c")):
                        include = token[2:]
                    else:
                        continue
                    pending.append(posixpath.normpath(posixpath.join(posixpath.dirname(path), include)))
        return False

    def skill_reference(self, name):
        """Skill bundles own their reference environments, not the indexer."""
        owner = self.owner(name)
        if owner is None:
            return False
        parent = posixpath.dirname(name)
        while parent.startswith(owner+"/"):
            marker = parent+"/SKILL.md"
            relative = name[len(parent)+1:]
            if (marker in self.before or marker in self.after) and relative.startswith("references/"):
                _, _, manifest = self.state(owner)
                entry = manifest.get("entryPoint", {})
                if any(self.mentions_path(entry.get(k, ""), owner, parent) for k in ("script", "command")):
                    return False
                # An explicit include from the plugin's root environment makes
                # the referenced file part of that environment, even in a skill.
                if self.environment_references(owner, parent):
                    return False
                return True
            parent = posixpath.dirname(parent)
        return False

    def npm_needed(self, root, rev, tree_):
        path = root+"/package.json" if root!="." else "package.json"
        if path not in tree_:
            return False
        data = json.loads(blob(rev, path))
        fields = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies",
                  "bundledDependencies", "bundleDependencies", "workspaces")
        return (any(data.get(k) for k in fields) or
                any(data.get("scripts", {}).get(k) for k in NPM_INSTALL_SCRIPTS) or
                (root+"/binding.gyp" if root!="." else "binding.gyp") in tree_)


def mobile_script_projection(raw):
    """Recognize the existing final full-build-only block; uncertainty builds."""
    try:
        source = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    guard = "if (!process.argv.includes('--mobile')) {"
    tokens, stack, closing = [], [], {}
    i = 0
    breaks = "\r\n\u2028\u2029"
    while i < len(source):
        c, start = source[i], i
        if c in " \t\v\f"+breaks:
            i += 1
            continue
        if source.startswith("//", i):
            i += 2
            while i < len(source) and source[i] not in breaks:
                i += 1
            continue
        if source.startswith("/*", i):
            end = source.find("*/", i+2)
            if end < 0:
                return None
            i = end+2
            continue
        if c in "'\"":
            quote = c
            i += 1
            while i < len(source) and source[i] != quote:
                if source[i] == "\\":
                    i += 3 if source[i+1:i+3] == "\r\n" else 2
                elif source[i] in breaks:
                    return None
                else:
                    i += 1
            if i >= len(source):
                return None
            i += 1
            value = "string"
        elif c.isascii() and (c.isalpha() or c in "_$"):
            i += 1
            while i < len(source) and source[i].isascii() and (source[i].isalnum() or source[i] in "_$"):
                i += 1
            value = source[start:i]
        elif c.isascii() and (c.isdigit() or c in "{}[]();,.:!?=+-*%&|^~<>"):
            i += 1
            value = c
        else:
            # Templates, regex/division and escaped identifiers need real review.
            return None
        tokens.append((value, start, i, len(stack)))
        if value in ("{", "[", "("):
            stack.append((value, start))
        elif value in ("}", "]", ")"):
            if not stack or stack[-1][0] != {"}":"{", "]":"[", ")":"("}[value]:
                return None
            _, opened = stack.pop()
            closing[opened] = i
    if stack:
        return None
    matches = [(n, token) for n, token in enumerate(tokens)
               if token[0] == "if" and token[3] == 0 and source.startswith(guard, token[1])]
    if len(matches) != 1:
        return None
    n, token = matches[0]
    if n and tokens[n-1][0] not in (";", "}"):
        return None
    start = token[1]
    if hashlib.sha256(source[:start].encode("utf-8")).hexdigest() != NATIVE_MOBILE_PREFIX_SHA256:
        return None
    opened = start+len(guard)-1
    end = closing.get(opened)
    if end is None or any(t[1] >= end for t in tokens):
        return None
    if any(t[0] in ("var", "await") for t in tokens if opened < t[1] < end-1):
        return None
    # --check parses module syntax without evaluating imports or application code.
    # Avoid inherited preload/coverage/cache settings causing planning side effects.
    env = {k:v for k,v in ENV.items() if not k.startswith("NODE_")}
    env["NODE_DISABLE_COMPILE_CACHE"] = "1"
    try:
        checked = subprocess.run([ENV["VCP_NODE_INTERPRETER"], "--check", "--input-type=module"],
                                 input=raw, cwd=ROOT, env=env, timeout=5,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return (source[:start], source[end:]) if checked.returncode == 0 else None

def mobile_script_changed(old, target, old_tree, target_tree):
    name = "scripts/build.mjs"
    if any(not t.get(n, b"").startswith((b"100644 ", b"100755 "))
           for t in (old_tree, target_tree) for n in (name, "package.json")):
        return True
    before_package, after_package = blob(old, "package.json"), blob(target, "package.json")
    if before_package != after_package:
        return True
    try:
        package = json.loads(after_package)
        command = package.get("scripts", {}).get("build:mobile")
    except (ValueError, AttributeError):
        return True
    if command != "node scripts/build.mjs --mobile":
        return True
    before = mobile_script_projection(blob(old, name))
    after = mobile_script_projection(blob(target, name))
    return before is None or after is None or before != after

def jobs_for(changed, old, target, old_tree, target_tree, variants):
    jobs = []
    decisions = []
    scope = DependencyScope(old, target, old_tree, target_tree, variants)
    def add(name, args, cwd, outputs):
        jobs.append({"name":name, "args":args, "cwd":cwd, "outputs":outputs})
    def touched(*prefixes):
        return any(any(n==p or n.startswith(p+"/") for p in prefixes) for n in changed)
    npm = ["npm","ci","--install-links=false","--no-audit","--no-fund"]
    npm_files = ("package.json", "package-lock.json", "npm-shrinkwrap.json")
    roots = sorted({posixpath.dirname(n) or "." for n in changed if posixpath.basename(n) in (*npm_files,"binding.gyp")
                    and ("/" not in n or n.startswith(PREFIX) or n.startswith("apps/mobile/"))})
    installed = set()
    for root in roots:
        # Vexus uses the repository's locked Cargo build, not npm installation.
        if root == PREFIX+"rust-vexus-lite":
            continue
        selected, reason = scope.selected(root)
        needed = scope.npm_needed(root, old, old_tree) or scope.npm_needed(root, target, target_tree)
        item = {"path":root, "kind":"npm", "reason":reason, "install_required":bool(needed)}
        if scope.skill_reference(root+"/package.json"):
            item.update(action="skipped", reason="skill-reference-environment")
        elif not selected:
            item["action"] = "deferred"
        elif not needed:
            item.update(action="skipped", reason="no-install-requirements")
        else:
            item["action"] = "install"
        decisions.append(item)
        if item["action"]!="install":
            continue
        prefix = "" if root=="." else root+"/"
        if prefix+"package.json" not in target_tree or not any(prefix+n in target_tree for n in npm_files[1:]):
            raise RuntimeError("dependency addition/removal without complete lock: "+root)
        add("npm:"+root, npm, root, [prefix+"node_modules"])
        installed.add(root)
    admin = PREFIX+"AdminPanel-Vue"
    if touched(admin, PREFIX+"scripts/ensure_admin_panel.js"):
        if admin not in installed and not (ROOT/admin/"node_modules/.bin/vite").exists():
            add("npm:"+admin,npm,admin,[admin+"/node_modules"])
        add("admin",["npm","run","build:admin"],"apps/server",[admin+"/dist"])
    vexus = PREFIX+"rust-vexus-lite"
    if touched(vexus, PREFIX+"scripts/build-vexus.sh"):
        add("vexus",["bash","scripts/build-vexus.sh"],"apps/server",
            [vexus+"/vexus-lite.linux-x64-gnu.node"])
    daily = PREFIX+"Plugin/DailyNoteSearcher"
    code = "apps/desktop/VCPDistributedServer/Plugin/CodeSearcher"
    server_code = PREFIX+"Plugin/CodeSearcher"
    searcher_builds = [
        (daily,"DailyNoteSearcher","DailyNoteSearcher"),
        (code,"CodeSearcher","CodeSearcher"),
        (server_code,"CodeSearcher","server-CodeSearcher"),
    ]
    for root, binary, job in searcher_builds:
        if touched(root+"/src", PREFIX+"scripts/build_rust_plugin.js"):
            add(job,["node","scripts/build_rust_plugin.js",os.path.relpath(ROOT/root,SERVER),binary,"--locked"],
                "apps/server",[root+"/"+binary+"-x86_64-unknown-linux-gnu"])
    mobile_changed = touched("apps/mobile", "packages")
    if "scripts/build.mjs" in changed and not mobile_changed:
        mobile_changed = mobile_script_changed(old, target, old_tree, target_tree)
        if not mobile_changed:
            decisions.append({"path":"scripts/build.mjs", "kind":"build-script",
                              "action":"skipped", "reason":"non-mobile-block-only"})
    if mobile_changed:
        if "apps/mobile" not in installed and not (ROOT/"apps/mobile/node_modules/.bin/vite").exists():
            add("npm:apps/mobile",npm,"apps/mobile",["apps/mobile/node_modules"])
        add("mobile",["npm","run","build:mobile"],".",[PREFIX+"Plugin/NativeSync/mobile-dist","apps/mobile/dist"])
    for name in changed:
        if name.startswith(PREFIX+"Plugin/") and re.search(r"/(?:requirements[^/]*\.txt|pyproject\.toml|uv\.lock|poetry\.lock)$",name):
            selected, reason = scope.selected(name)
            if scope.skill_reference(name):
                action, reason = "skipped", "skill-reference-environment"
            elif not selected:
                action = "deferred"
            else:
                raise RuntimeError("Python plugin dependency change requires its native environment migration: "+name)
            decisions.append({"path":name, "kind":"python", "action":action, "reason":reason})
    return jobs, decisions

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
                    present=[n for n in pair if exists(ROOT/n)]
                    if present:
                        if (sum(n in b for n in pair)!=1 or present!=[base] or
                                not (ROOT/base).is_file() or (ROOT/base).is_symlink() or
                                not b[name].startswith((b"100644 ", b"100755 "))):
                            raise RuntimeError("ambiguous incoming plugin state: "+base)
                        incoming=blob(target,name)
                        if (ROOT/base).read_bytes()!=incoming:
                            raise RuntimeError("incoming plugin lacks an identical native default; review required: "+base)
                        if not isinstance(json.loads(incoming), dict):
                            raise RuntimeError("incoming plugin manifest must be an object: "+base)
                        variants[name]=(base,incoming)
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
    jobs, decisions = jobs_for(changed, old, target, a, b, variants)
    return {"old":old,"target":target,"changed":changed,"dirty":dirty,"other":other,
            "patches":patches,"variants":variants,"restore":restore,"jobs":jobs,
            "dependency_decisions":decisions}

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

def assert_order_history_compatible(cfg, revision):
    # Include deleted topics. Tombstoning preserves historical rows and is not
    # a way to make a pre-isolation binary safe for this Core data directory.
    database = pathlib.Path(cfg["VCP_CORE_DATA_DIR"]) / "core.sqlite"
    with contextlib.closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
        has_topics = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_topics'").fetchone()
        if not has_topics:
            return
        columns = {row[1] for row in db.execute("PRAGMA table_info(core_topics)")}
        if "origin_source" not in columns:
            return
        requirements = [
            (prefix, marker, code) for prefix, marker, code in (
                ("order:%", b"CORE_ORDER_TOPIC_ISOLATION_V1:", "ORDER_HISTORY_DOWNGRADE_FORBIDDEN"),
                ("jso-dingtalk:%", b"CORE_DINGTALK_TOPIC_ISOLATION_V1:", "DINGTALK_HISTORY_DOWNGRADE_FORBIDDEN"),
            ) if db.execute("SELECT 1 FROM core_topics WHERE origin_source LIKE ? LIMIT 1", (prefix,)).fetchone()
        ]
    if not requirements:
        return
    protection = git("show", revision + ":apps/server/core/localWorkspace.js", ok=False)
    for _, marker, code in requirements:
        if protection.returncode or marker not in protection.stdout:
            raise RuntimeError(code + ": use a compatible Core; keep the live database")


def core_facts(cfg, idle=False):
    """Read a consistent Core fact snapshot, including remote identity and blobs."""
    import contextlib
    import hashlib
    import pathlib
    import re
    import sqlite3
    import stat

    directory = pathlib.Path(cfg["VCP_CORE_DATA_DIR"])
    p = directory / "core.sqlite"
    quote = lambda name: '"' + name.replace('"', '""') + '"'
    digest = lambda value: hashlib.sha256(repr(value).encode()).hexdigest()
    with contextlib.closing(sqlite3.connect(p.as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
        db.execute("BEGIN")
        if db.execute("pragma integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("Core integrity failure")
        if idle and db.execute("select count(*) from works where status in ('queued','running','waiting_approval','cancelling','review_required')").fetchone()[0]:
            raise RuntimeError("Core has unsettled Work")
        if idle and (db.execute("select count(*) from core_aa_tasks where state in ('accepted','waiting','running','cancelling')").fetchone()[0]
                     or db.execute("select count(*) from core_aa_attempts where state in ('prepared','dispatched')").fetchone()[0]):
            raise RuntimeError("Core has unsettled native delegation")

        schema = db.execute("select type,name,tbl_name,sql from sqlite_master order by type,name,tbl_name").fetchall()
        table_names = [row[1] for row in schema if row[0] == "table"
                       and (not row[1].startswith("sqlite_") or row[1] == "sqlite_sequence")]
        metadata = dict(db.execute("select key,value from core_metadata"))
        identity = metadata.get("storage_id")
        if not identity:
            raise RuntimeError("Core storage identity missing")
        if cfg.get("VCP_CORE_MODE") == "remote":
            if not {"mobile_sessions", "mobile_pairings"}.issubset(table_names):
                raise RuntimeError("remote Core device tables missing")
            if (metadata.get("authority") != "local"
                    or metadata.get("local_workspace") != cfg.get("VCP_CORE_WORKSPACE", "personal")
                    or not cfg.get("VCP_CORE_REMOTE_ORIGIN")
                    or metadata.get("remote_origin") != cfg["VCP_CORE_REMOTE_ORIGIN"]):
                raise RuntimeError("remote Core authority binding mismatch")

        tables = {}
        for table in sorted(table_names):
            # Canonical row values work for ordinary and WITHOUT ROWID tables.
            # Preserve all fields, including deleted devices, pairing usage and scopes.
            rows = sorted(db.execute("select * from " + quote(table)).fetchall(), key=repr)
            cols = db.execute("pragma table_xinfo(" + quote(table) + ")").fetchall()
            tables[table] = {"count": len(rows), "sha256": digest((cols, rows))}

        # Blob rows alone cannot prove that the bytes survived an update or rollback.
        blobs = db.execute("select hash,size from attachment_blobs where state='ready' order by hash").fetchall()
        verified = []
        for value, size in blobs:
            if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
                raise RuntimeError("Core attachment hash invalid")
            folder = directory / "attachments" / value[:2]
            for parent in (directory, directory / "attachments", folder):
                s = parent.lstat()
                if not stat.S_ISDIR(s.st_mode) or parent.resolve() != parent:
                    raise RuntimeError("Core attachment directory alias")
            blob = folder / value
            s = blob.lstat()
            if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_size != size:
                raise RuntimeError("Core attachment file invalid")
            h = hashlib.sha256()
            with blob.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    h.update(chunk)
            if h.hexdigest() != value:
                raise RuntimeError("Core attachment bytes changed")
            verified.append((value, size))
        return {"storage_id": identity, "schema_sha256": digest(schema), "tables": tables,
                "attachment_files": {"count": len(verified), "sha256": digest(verified)}}

class SystemdLifecycle:
    """systemd owns the PM2 foreground process for update and recovery alike."""
    def __init__(self, unit, user=False, sudo=False):
        self.unit = unit
        self.command = (["sudo", "-n"] if sudo else []) + ["systemctl", "--no-ask-password", "--no-pager"]
        if user:
            self.command.append("--user")
        self.user = user
        self.events = []

    def control(self, action):
        run([*self.command, action, self.unit], capture=True)

    def state(self):
        fields = ("LoadState", "ActiveState", "SubState", "MainPID", "ControlGroup", "WorkingDirectory",
                  "User", "Type", "KillMode", "Result", "ExecMainStatus")
        raw = run([*self.command, "show", self.unit, "--property=" + ",".join(fields)], capture=True).stdout.decode()
        state = dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)
        if (state.get("LoadState") != "loaded" or state.get("WorkingDirectory") != str(SERVER)
                or state.get("Type") != "simple" or state.get("KillMode") != "mixed"):
            raise RuntimeError("systemd unit does not match this native PM2 checkout")
        expected_user = pwd.getpwuid(os.getuid()).pw_name
        if not self.user and state.get("User") != expected_user:
            raise RuntimeError("run the update as the configured service user")
        return state

    @staticmethod
    def member(pid, group):
        try:
            return any(line.split(":", 2)[2] == group or line.split(":", 2)[2].startswith(group + "/")
                       for line in pathlib.Path(f"/proc/{int(pid)}/cgroup").read_text().splitlines())
        except (OSError, ValueError):
            return False

    def processes(self):
        state = self.state()
        main = int(state["MainPID"])
        group = state.get("ControlGroup", "")
        home = pathlib.Path(ENV["PM2_HOME"])
        # The normal PM2 CLI/API can start a daemon even for jlist. Never use it here.
        if (state["ActiveState"] != "active" or main <= 0 or not group
                or not (home / "rpc.sock").exists() or not (home / "pm2.pid").is_file()
                or int((home / "pm2.pid").read_text().strip()) != main or not self.member(main, group)):
            raise RuntimeError("PM2 is not owned by the selected active systemd unit")
        code = """
const Client = require('pm2/lib/Client');
const c = new Client();
const timer = setTimeout(() => process.exit(2), 4000);
c.launchRPC(err => {
  if (err) process.exit(2);
  c.client.call('getMonitorData', {}, (err, rows) => {
    if (err) process.exit(2);
    console.log(JSON.stringify(rows.map(x => ({name:x.name, pid:x.pid,
      status:x.pm2_env.status, restarts:x.pm2_env.restart_time,
      cwd:x.pm2_env.pm_cwd, script:x.pm2_env.pm_exec_path,
      interpreter:x.pm2_env.exec_interpreter}))));
    clearTimeout(timer);
    c.disconnectRPC(() => process.exit(0));
  });
});
"""
        rows = json.loads(run([ENV["VCP_NODE_INTERPRETER"], "-e", code], SERVER, capture=True).stdout)
        if sorted(x["name"] for x in rows) != ["vcp-admin", "vcp-main"]:
            raise RuntimeError("incomplete or foreign PM2 process pair")
        for row in rows:
            script = "server.js" if row["name"] == "vcp-main" else "adminServer.js"
            if (pathlib.Path(row["cwd"]).resolve() != SERVER
                    or pathlib.Path(row["script"]).resolve() != SERVER / script
                    or pathlib.Path(row["interpreter"]).resolve() != pathlib.Path(ENV["VCP_NODE_INTERPRETER"]).resolve()
                    or not self.member(row["pid"], group)):
                raise RuntimeError("native application escaped the configured lifecycle or interpreter")
        return [{k: x[k] for k in ("name", "status", "pid", "restarts")} for x in rows]

    def stop(self):
        before = self.state()
        group = before.get("ControlGroup", "")
        self.control("stop")
        after = self.state()
        remaining = []
        if group:
            location = pathlib.Path("/sys/fs/cgroup") / group.lstrip("/")
            for f in location.rglob("cgroup.procs") if location.is_dir() else []:
                remaining.extend(f.read_text().split())
        if after["ActiveState"] not in ("inactive", "failed") or int(after["MainPID"]) != 0 or remaining:
            raise RuntimeError("systemd stop did not drain the native cgroup")
        self.events.append({"action": "stop", "previous_main_pid": before["MainPID"],
                            "control_group": group, "result": after.get("Result"), "remaining": len(remaining)})

    def start(self):
        state = self.state()
        if state["ActiveState"] not in ("inactive", "failed"):
            raise RuntimeError("systemd unit must be stopped before starting the candidate")
        self.control("start")
        self.events.append({"action": "start", "unit": self.unit})

def processes():
    return LIFECYCLE.processes()

def stop():
    LIFECYCLE.stop()

def profile(cfg):
    port=int(cfg["PORT"])+1
    headers={"Authorization":"Basic "+base64.b64encode((cfg["AdminUsername"]+":"+cfg["AdminPassword"]).encode()).decode()}
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req=urllib.request.Request(f"http://127.0.0.1:{port}/admin_api/system-monitor/memory/profile",headers=headers)
    with opener.open(req,timeout=3) as resp:
        return json.load(resp)["profile"]

def start(cfg, expected):
    LIFECYCLE.start()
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
    assert_order_history_compatible(cfg, target)
    state={"status":"STARTED","from":old,"to":target,"jobs":[j["name"] for j in p["jobs"]],"backup":str(backup),
           "systemd_unit":LIFECYCLE.unit,"lifecycle":LIFECYCLE.events,
           "dependency_decisions":p["dependency_decisions"]}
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
        assert_order_history_compatible(cfg, target)
        p=plan(target)
        state["jobs"]=[j["name"] for j in p["jobs"]]
        state["dependency_decisions"]=p["dependency_decisions"]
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
            assert_order_history_compatible(cfg, old)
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
            assert_order_history_compatible(cfg, old)
            start(cfg,facts)
            state["status"]="ROLLED_BACK";save()
        except Exception as rollback:
            state["rollback_failure"]=str(rollback);state["status"]="ROLLBACK_NEEDS_REVIEW";save()
            raise
        raise SystemExit(2)
    finally:
        LOG.close();LOG=None

def main():
    global LIFECYCLE
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("target",help="exact approved 40-character commit")
    ap.add_argument("--apply",action="store_true",help="perform the planned update")
    ap.add_argument("--maintenance",action="store_true",help="operator confirms all user ingress remains closed until result")
    ap.add_argument("--backup-dir",type=pathlib.Path,help="new private backup directory outside checkout")
    ap.add_argument("--local",action="store_true",help="use an already fetched exact object (offline rehearsal)")
    ap.add_argument("--extra-data-root",action="append",default=[])
    ap.add_argument("--systemd-unit",help="existing systemd service owning this PM2 foreground instance")
    control = ap.add_mutually_exclusive_group()
    control.add_argument("--systemd-user",action="store_true",help="use the service user's systemd manager")
    control.add_argument("--systemd-sudo",action="store_true",help="use already authorized sudo -n systemctl access")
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
          "manifest_updates":sorted(p["variants"]),"build_jobs":[j["name"] for j in p["jobs"]],
          "dependency_decisions":p["dependency_decisions"]},indent=2),flush=True)
    if not a.apply or p["old"]==a.target:return
    if not a.maintenance or a.backup_dir is None:ap.error("--apply needs --maintenance and --backup-dir")
    if not a.systemd_unit or not re.fullmatch(r"[A-Za-z0-9_.@-]+\.service",a.systemd_unit):
        ap.error("--apply needs an exact --systemd-unit; direct PM2 lifecycle is not supported")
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
    LIFECYCLE=SystemdLifecycle(a.systemd_unit,a.systemd_user,a.systemd_sudo)
    LIFECYCLE.processes()
    apply(p,cfg,roots,b)

if __name__=="__main__":
    os.umask(0o077)
    main()
