"""Export the desktop program hashes, excluding local changes from comparisons."""
import hashlib
import json
from pathlib import Path
import subprocess

base = Path(__file__).resolve().parents[3] / "apps" / "desktop"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=base)


def paths(*args):
    return git(*args).decode().rstrip("\0").split("\0")


skip = {"vendor", "tests", "docs", "examples", "scripts", "assets", "migration", "launchers"}
files = paths("ls-files", "-z", "--", "*.js", "*.cjs", "*.mjs", "*.html", "*.css")
changed = set(paths("diff", "-z", "--relative", "--name-only", "HEAD", "--", "."))
hashes = {}
for name in files:
    if name.split("/")[0] in skip or not (base / name).is_file():
        continue
    data = git("show", "HEAD:apps/desktop/" + name) if name in changed else (base / name).read_bytes()
    hashes[name] = hashlib.sha256(data).hexdigest()
Path("app-hashes.json").write_text(json.dumps(hashes), encoding="utf-8")
print(len(hashes))
