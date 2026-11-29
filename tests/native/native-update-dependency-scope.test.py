#!/usr/bin/env python3
"""Dependency-planning regression tests using disposable, real Git checkouts.

Run only when the implementation is ready:
    python3 native-update-dependency-scope.test.py --updater /path/native-update.py

These tests call plan(target), never main(), apply(), an installer, or a service.
The updater source is compiled with a virtual __file__ inside each checkout so
ROOT, SERVER, and run()'s default cwd are bound correctly without adding the
updater to either fixture commit. Dependencies and entrypoints are synthetic;
the fixtures establish planning behavior, not plugin execution readiness.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import types
import unittest
import uuid


UPDATER_PATH = None
SERVER = "apps/server"
PLUGIN = SERVER + "/Plugin/ScopeFixture"
DEPENDENCY = "fixture-dependency"
GIT_ENV = {
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_TERMINAL_PROMPT": "0",
    "LC_ALL": "C",
}


def json_text(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n"


def package(dependencies=None, version="1.0.0", **extra):
    result = {
        "name": "dependency-scope-fixture",
        "version": version,
        "private": True,
        "dependencies": dict(dependencies or {}),
    }
    result.update(extra)
    return result


def lock_for(pkg):
    root = {key: pkg[key] for key in (
        "name", "version", "dependencies", "devDependencies",
        "optionalDependencies", "peerDependencies", "workspaces",
    ) if key in pkg}
    packages = {"": root}
    for section in ("dependencies", "devDependencies", "optionalDependencies"):
        for name, version in pkg.get(section, {}).items():
            packages["node_modules/" + name] = {"version": version}
    return {"name": pkg["name"], "version": pkg["version"],
            "lockfileVersion": 3, "requires": True, "packages": packages}


def package_files(root, pkg, locked=False):
    result = {root + "/package.json": json_text(pkg)}
    if locked:
        result[root + "/package-lock.json"] = json_text(lock_for(pkg))
    return result


def plugin_files(root=PLUGIN, *, blocked=True, command="node main.js",
                 entry_type="nodejs", extra=None):
    manifest = {
        "name": root.rsplit("/", 1)[-1],
        "version": "1.0.0",
        "pluginType": "synchronous",
        "entryPoint": {"type": entry_type, "command": command},
        "communication": {"protocol": "stdio"},
    }
    result = {
        root + "/plugin-manifest.json" + (".block" if blocked else ""):
            json_text(manifest),
        root + "/main.js": "'use strict';\nmodule.exports = {};\n",
    }
    result.update(extra or {})
    return result


class GitSpan:
    def __init__(self, case, base, incoming):
        self.case = case
        self.temp = tempfile.TemporaryDirectory(prefix="native-dependency-scope-")
        case.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "checkout"
        self.root.mkdir()
        self.git("init", "-q", "-b", "fixture")
        self.git("config", "user.name", "Dependency Scope Fixture")
        self.git("config", "user.email", "dependency-scope@example.invalid")
        defaults = {
            ".gitignore": "**/node_modules/\n**/.venv/\n",
            SERVER + "/server.js": "'use strict';\nmodule.exports = {};\n",
            SERVER + "/adminServer.js": "'use strict';\nmodule.exports = {};\n",
            **package_files(SERVER, package(), locked=True),
        }
        defaults.update(base)
        self.write(defaults)
        self.commit(defaults, "fixture base")
        self.base = self.git("rev-parse", "HEAD").strip()
        self.write(incoming)
        self.commit(incoming, "fixture target")
        self.target = self.git("rev-parse", "HEAD").strip()
        self.git("checkout", "-q", "--detach", self.base)
        case.assertNotEqual(self.base, self.target)
        case.assertEqual(self.git("status", "--porcelain"), "")

    def git(self, *args):
        env = dict(os.environ, **GIT_ENV)
        completed = subprocess.run(
            ["git", "-c", "core.hooksPath=" + os.devnull,
             "-c", "commit.gpgsign=false", *args], cwd=self.root, env=env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        if completed.returncode:
            raise AssertionError("Fixture git failed: " + repr(args) + "\n" + completed.stderr)
        return completed.stdout

    def write(self, files):
        for relative, content in files.items():
            path = self.root / relative
            if content is None:
                if path.exists() or path.is_symlink():
                    path.unlink()
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                if isinstance(content, bytes):
                    path.write_bytes(content)
                else:
                    path.write_text(content, encoding="utf-8")

    def commit(self, paths, message):
        # Only the explicitly supplied synthetic paths are staged.
        self.git("add", "--", *sorted(paths))
        self.git("commit", "-q", "-m", message)

    def activate(self, root=PLUGIN):
        (self.root / (root + "/plugin-manifest.json.block")).rename(
            self.root / (root + "/plugin-manifest.json"))

    def snapshot(self):
        entries = {}
        for directory, dirs, files in os.walk(self.root, followlinks=False):
            if Path(directory) == self.root:
                dirs[:] = [name for name in dirs if name != ".git"]
            for name in list(dirs) + files:
                path = Path(directory) / name
                relative = path.relative_to(self.root).as_posix()
                mode = stat.S_IMODE(path.lstat().st_mode)
                if path.is_symlink():
                    entries[relative] = ("symlink", mode, os.readlink(path))
                elif path.is_file():
                    entries[relative] = ("file", mode, hashlib.sha256(path.read_bytes()).hexdigest())
                else:
                    entries[relative] = ("directory", mode)
        return {
            "head": self.git("rev-parse", "HEAD"),
            "status": self.git("status", "--porcelain=v1", "-z", "--untracked-files=all"),
            "entries": entries,
        }

    def load_updater(self):
        name = "native_dependency_scope_" + uuid.uuid4().hex
        module = types.ModuleType(name)
        module.__file__ = str(self.root / "scripts/native-update.py")
        sys.modules[name] = module
        self.case.addCleanup(sys.modules.pop, name, None)
        source = UPDATER_PATH.read_text(encoding="utf-8")
        exec(compile(source, module.__file__, "exec"), module.__dict__)
        self.case.assertEqual(Path(module.ROOT), self.root)
        self.case.assertEqual(Path(module.SERVER), self.root / SERVER)
        if isinstance(getattr(module, "ENV", None), dict):
            module.ENV.update(GIT_ENV)
        return module


class DependencyScopeTests(unittest.TestCase):
    def span(self, base, incoming):
        return GitSpan(self, base, incoming)

    def plan(self, span):
        before = span.snapshot()
        try:
            result = span.load_updater().plan(span.target)
        finally:
            self.assertEqual(span.snapshot(), before,
                             "Planning must leave HEAD, index, files, and installed dependencies unchanged")
        self.assertIsInstance(result, dict)
        self.assertIsInstance(result.get("jobs"), list)
        self.assertIn("dependency_decisions", result)
        self.assertIsInstance(result["dependency_decisions"], list)
        return result

    def rejected(self, span, reason):
        with self.assertRaisesRegex(RuntimeError, reason):
            self.plan(span)

    def npm_jobs(self, plan, root):
        found = []
        for job in plan["jobs"]:
            cwd = str(job.get("cwd", "")).replace("\\", "/").rstrip("/")
            args = [str(value) for value in job.get("args", [])]
            if (cwd == root or cwd.endswith("/" + root)) and "ci" in args:
                found.append(job)
        return found

    def assert_npm(self, plan, root):
        matches = self.npm_jobs(plan, root)
        self.assertEqual(len(matches), 1, (root, plan["jobs"]))
        self.assertTrue(any("npm" in Path(str(arg)).name for arg in matches[0]["args"]))

    def assert_no_npm(self, plan, root):
        self.assertEqual(self.npm_jobs(plan, root), [], (root, plan["jobs"]))

    def assert_decision(self, plan, root, category):
        # This adapter deliberately does not prescribe the classifier's schema.
        # A decision must identify this path and state its observable disposition.
        def strings(value):
            if isinstance(value, str):
                yield value.replace("\\", "/")
            elif isinstance(value, dict):
                for child in value.values():
                    yield from strings(child)
            elif isinstance(value, (list, tuple)):
                for child in value:
                    yield from strings(child)

        records = []
        for item in plan["dependency_decisions"]:
            self.assertIsInstance(item, dict)
            if any(value == root or value.startswith(root + "/")
                   or value.endswith(":" + root) for value in strings(item)):
                records.append(item)
        self.assertTrue(records, "No explicit dependency decision for " + root)
        rendered = json.dumps(records, ensure_ascii=False).lower()
        expected = {
            "deferred": r"defer",
            "skipped": r"skip|no[ _-](?:install|dependencies)|metadata[ _-]only|reference|documentation",
        }[category]
        self.assertRegex(rendered, expected)

    def dependency_change(self, *, root=PLUGIN, blocked=True, locked=True):
        old = package({DEPENDENCY: "1.0.0"})
        new = package({DEPENDENCY: "2.0.0"}, version="1.1.0")
        base = {**plugin_files(root, blocked=blocked), **package_files(root, old, locked=locked)}
        incoming = package_files(root, new, locked=locked)
        return self.span(base, incoming)

    def test_tracked_block_with_locally_enabled_manifest_installs(self):
        span = self.dependency_change()
        span.activate()
        self.assert_npm(self.plan(span), PLUGIN)

    def test_tracked_block_with_locally_enabled_manifest_requires_lock(self):
        span = self.dependency_change(locked=False)
        span.activate()
        self.rejected(span, r"(?i)lock")

    def test_actual_block_defers_even_when_lock_exists(self):
        plan = self.plan(self.dependency_change())
        self.assert_no_npm(plan, PLUGIN)
        self.assert_decision(plan, PLUGIN, "deferred")

    def test_disabled_sentinel_defers_an_active_manifest(self):
        span = self.dependency_change(blocked=False)
        span.write({PLUGIN + "/.disabled": ""})
        plan = self.plan(span)
        self.assert_no_npm(plan, PLUGIN)
        self.assert_decision(plan, PLUGIN, "deferred")

    def test_dangling_disabled_sentinel_cannot_defer_an_active_plugin(self):
        span = self.dependency_change(blocked=False)
        (span.root / (PLUGIN + "/.disabled")).symlink_to("nonexistent-sentinel-target")
        try:
            plan = self.plan(span)
        except RuntimeError as error:
            # Explicitly rejecting an unsupported sentinel is also safe. It
            # must not be silently treated as native disabled state: the
            # native loader's fs.access() receives ENOENT for this link.
            self.assertRegex(str(error), r"(?i)disabled|sentinel|symlink|symbolic")
        else:
            self.assert_npm(plan, PLUGIN)

    def sentinel_transition(self, *, remove):
        base = {**plugin_files(blocked=False),
                **package_files(PLUGIN, package({DEPENDENCY: "1.0.0"}), locked=True)}
        incoming = package_files(PLUGIN, package({DEPENDENCY: "2.0.0"}), locked=True)
        if remove:
            base[PLUGIN + "/.disabled"] = ""
            incoming[PLUGIN + "/.disabled"] = None
        else:
            incoming[PLUGIN + "/.disabled"] = ""
        return self.span(base, incoming)

    def test_target_removing_tracked_disabled_sentinel_selects_dependencies(self):
        self.assert_npm(self.plan(self.sentinel_transition(remove=True)), PLUGIN)

    def test_target_adding_tracked_disabled_sentinel_defers_dependencies(self):
        plan = self.plan(self.sentinel_transition(remove=False))
        self.assert_no_npm(plan, PLUGIN)
        self.assert_decision(plan, PLUGIN, "deferred")

    def test_new_blocked_plugin_without_lock_is_deferred(self):
        incoming = {**plugin_files(), **package_files(PLUGIN, package({DEPENDENCY: "1.0.0"}))}
        plan = self.plan(self.span({}, incoming))
        self.assert_no_npm(plan, PLUGIN)
        self.assert_decision(plan, PLUGIN, "deferred")

    def test_zero_dependency_metadata_without_install_hooks_skips(self):
        base = {**plugin_files(blocked=False),
                **package_files(PLUGIN, package(scripts={"test": "node --test"}))}
        incoming = package_files(PLUGIN, package(version="1.1.0", scripts={"test": "node --test"}))
        plan = self.plan(self.span(base, incoming))
        self.assert_no_npm(plan, PLUGIN)
        self.assert_decision(plan, PLUGIN, "skipped")

    def test_install_lifecycle_hooks_require_lock_without_dependencies(self):
        for hook in ("preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"):
            with self.subTest(hook=hook):
                pkg = package(scripts={hook: "node fixture-install.js"})
                base = {**plugin_files(blocked=False), **package_files(PLUGIN, package())}
                self.rejected(self.span(base, package_files(PLUGIN, pkg)), r"(?i)lock")

    def test_install_hook_with_lock_schedules_npm(self):
        base = {**plugin_files(blocked=False), **package_files(PLUGIN, package())}
        pkg = package(scripts={"install": "node fixture-install.js"})
        self.assert_npm(self.plan(self.span(base, package_files(PLUGIN, pkg, locked=True))), PLUGIN)

    def test_binding_gyp_requires_lock_without_dependencies(self):
        base = {**plugin_files(blocked=False), **package_files(PLUGIN, package())}
        incoming = {**package_files(PLUGIN, package(version="1.1.0")),
                    PLUGIN + "/binding.gyp": '{"targets": []}\n'}
        self.rejected(self.span(base, incoming), r"(?i)lock")

    def test_binding_gyp_with_lock_schedules_npm(self):
        base = {**plugin_files(blocked=False), **package_files(PLUGIN, package())}
        incoming = {**package_files(PLUGIN, package(version="1.1.0"), locked=True),
                    PLUGIN + "/binding.gyp": '{"targets": []}\n'}
        self.assert_npm(self.plan(self.span(base, incoming)), PLUGIN)

    def test_only_binding_gyp_change_still_requires_locked_install(self):
        for locked in (False, True):
            with self.subTest(locked=locked):
                base = {**plugin_files(blocked=False),
                        **package_files(PLUGIN, package(), locked=locked),
                        PLUGIN + "/binding.gyp": '{"targets": []}\n'}
                incoming = {PLUGIN + "/binding.gyp":
                            '{"variables": {"fixture_version": 2}, "targets": []}\n'}
                span = self.span(base, incoming)
                if locked:
                    self.assert_npm(self.plan(span), PLUGIN)
                else:
                    self.rejected(span, r"(?i)lock")

    def test_workspaces_require_lock_without_root_dependencies(self):
        base = {**plugin_files(blocked=False), **package_files(PLUGIN, package()),
                **package_files(PLUGIN + "/packages/leaf", package())}
        incoming = package_files(PLUGIN, package(version="1.1.0", workspaces=["packages/*"]))
        self.rejected(self.span(base, incoming), r"(?i)lock")

    def test_workspaces_with_lock_schedule_npm(self):
        base = {**plugin_files(blocked=False), **package_files(PLUGIN, package()),
                **package_files(PLUGIN + "/packages/leaf", package())}
        incoming = package_files(PLUGIN, package(version="1.1.0", workspaces=["packages/*"]), locked=True)
        self.assert_npm(self.plan(self.span(base, incoming)), PLUGIN)

    def test_old_dependencies_to_zero_cannot_drop_lock_and_skip(self):
        base = {**plugin_files(blocked=False),
                **package_files(PLUGIN, package({DEPENDENCY: "1.0.0"}), locked=True)}
        incoming = {**package_files(PLUGIN, package(version="1.1.0")),
                    PLUGIN + "/package-lock.json": None}
        self.rejected(self.span(base, incoming), r"(?i)lock|dependenc|migration")

    def test_old_dependencies_to_zero_with_lock_still_install(self):
        base = {**plugin_files(blocked=False),
                **package_files(PLUGIN, package({DEPENDENCY: "1.0.0"}), locked=True)}
        span = self.span(base, package_files(PLUGIN, package(version="1.1.0"), locked=True))
        span.write({PLUGIN + "/node_modules/fixture-dependency/index.js": "old installed dependency\n"})
        self.assert_npm(self.plan(span), PLUGIN)

    def test_server_root_is_not_filtered_by_disabled_plugins(self):
        base = plugin_files()
        incoming = package_files(SERVER, package({DEPENDENCY: "1.0.0"}), locked=True)
        self.assert_npm(self.plan(self.span(base, incoming)), SERVER)

    def test_server_root_keeps_lock_requirement(self):
        incoming = {**package_files(SERVER, package({DEPENDENCY: "1.0.0"})),
                    SERVER + "/package-lock.json": None}
        self.rejected(self.span(plugin_files(), incoming), r"(?i)lock")

    def test_frontend_components_are_not_filtered_by_disabled_plugins(self):
        for root, build_name in ((SERVER + "/AdminPanel-Vue", "admin"), ("apps/mobile", "mobile")):
            with self.subTest(root=root):
                base = {**plugin_files(), **package_files(root, package(), locked=True)}
                incoming = package_files(root, package({DEPENDENCY: "1.0.0"}), locked=True)
                plan = self.plan(self.span(base, incoming))
                self.assert_npm(plan, root)
                self.assertIn(build_name, [job.get("name") for job in plan["jobs"]])

    def test_vexus_build_is_independent_of_plugin_state(self):
        path = SERVER + "/rust-vexus-lite/src/lib.rs"
        base = {**plugin_files(), path: "pub fn fixture() -> u8 { 1 }\n"}
        plan = self.plan(self.span(base, {path: "pub fn fixture() -> u8 { 2 }\n"}))
        self.assertIn("vexus", [job.get("name") for job in plan["jobs"]])

    def test_daily_note_searcher_shared_build_survives_block(self):
        root = SERVER + "/Plugin/DailyNoteSearcher"
        path = root + "/src/src/main.rs"
        base = {**plugin_files(root), path: "fn main() {}\n"}
        plan = self.plan(self.span(base, {path: "fn main() { println!(\"fixture\"); }\n"}))
        self.assertIn("DailyNoteSearcher", [job.get("name") for job in plan["jobs"]])

    def shared_plugin_span(self, locked):
        root = SERVER + "/Plugin/SharedFixture"
        base = {
            **plugin_files(root),
            **package_files(root, package({DEPENDENCY: "1.0.0"}), locked=locked),
            SERVER + "/server.js": "require('./modules/sharedConsumer');\n",
            SERVER + "/modules/sharedConsumer.js": "module.exports = require('../Plugin/SharedFixture/shared');\n",
            root + "/shared.js": "module.exports = require('fixture-dependency');\n",
        }
        incoming = package_files(root, package({DEPENDENCY: "2.0.0"}), locked=locked)
        return root, self.span(base, incoming)

    def test_host_literal_import_requires_blocked_plugin_dependency(self):
        root, span = self.shared_plugin_span(locked=True)
        self.assert_npm(self.plan(span), root)

    def test_host_literal_import_preserves_lock_requirement(self):
        _, span = self.shared_plugin_span(locked=False)
        self.rejected(span, r"(?i)lock")

    def test_host_shared_component_does_not_bypass_dual_manifest_check(self):
        root, span = self.shared_plugin_span(locked=True)
        blocked = span.root / (root + "/plugin-manifest.json.block")
        span.write({root + "/plugin-manifest.json": blocked.read_text(encoding="utf-8")})
        self.rejected(span, r"(?i)manifest|plugin|variant|ambiguous|state")

    def test_host_shared_component_does_not_bypass_symlink_manifest_check(self):
        root, span = self.shared_plugin_span(locked=True)
        blocked = span.root / (root + "/plugin-manifest.json.block")
        span.write({root + "/.fixture-manifest.json": blocked.read_text(encoding="utf-8")})
        blocked.unlink()
        blocked.symlink_to(".fixture-manifest.json")
        self.rejected(span, r"(?i)manifest|plugin|symlink|symbolic|state")

    def python_span(self, *, blocked, path="requirements.txt", old="fixture-python==1.0\n",
                    new="fixture-python==2.0\n"):
        base = {**plugin_files(blocked=blocked, command="python worker.py", entry_type="python"),
                PLUGIN + "/worker.py": "pass\n", PLUGIN + "/" + path: old}
        return self.span(base, {PLUGIN + "/" + path: new})

    def test_active_python_root_changes_require_environment_migration(self):
        self.rejected(self.python_span(blocked=False), r"(?i)python|environment|requirements|migration")

    def test_blocked_python_root_changes_are_deferred(self):
        plan = self.plan(self.python_span(blocked=True))
        self.assertEqual(plan["jobs"], [])
        self.assert_decision(plan, PLUGIN, "deferred")

    def test_disabled_sentinel_also_defers_python_changes(self):
        span = self.python_span(blocked=False)
        span.write({PLUGIN + "/.disabled": ""})
        plan = self.plan(span)
        self.assertEqual(plan["jobs"], [])
        self.assert_decision(plan, PLUGIN, "deferred")

    def skill_span(self, *, command="node main.js", reference_from_root=False, root=PLUGIN, extra=None):
        skill = root + "/SKILL/fixture-skill"
        base = {
            **plugin_files(root, blocked=False, command=command,
                           entry_type="python" if command.startswith("python ") else "nodejs"),
            skill + "/SKILL.md": "---\nname: fixture-skill\n---\nUse a separate venv with references/requirements.txt when running this skill.\n",
            skill + "/scripts/run.py": "pass\n",
            skill + "/references/requirements.txt": "fixture-python==1.0\n",
        }
        if reference_from_root:
            base[root + "/requirements.txt"] = "-r SKILL/fixture-skill/references/requirements.txt\n"
        base.update(extra or {})
        return skill, self.span(base, {skill + "/references/requirements.txt": "fixture-python==2.0\n"})

    def test_active_skill_catalog_reference_requirements_are_source_assets(self):
        for root in (SERVER + "/Plugin/SkillBridge", PLUGIN):
            with self.subTest(root=root):
                skill, span = self.skill_span(root=root)
                plan = self.plan(span)
                self.assertEqual(plan["jobs"], [])
                self.assert_decision(plan, skill, "skipped")

    def test_manifest_entry_into_skill_makes_its_environment_active(self):
        _, span = self.skill_span(command="python SKILL/fixture-skill/scripts/run.py")
        self.rejected(span, r"(?i)python|environment|requirements|migration")

    def test_normalized_manifest_entry_still_selects_skill_environment(self):
        _, span = self.skill_span(command="python SKILL/./fixture-skill/scripts/run.py")
        self.rejected(span, r"(?i)python|environment|requirements|migration")

    def test_root_requirements_reference_makes_skill_environment_active(self):
        _, span = self.skill_span(reference_from_root=True)
        self.rejected(span, r"(?i)python|environment|requirements|migration")

    def test_transitive_root_requirements_include_selects_skill_environment(self):
        _, span = self.skill_span(extra={
            PLUGIN + "/requirements.txt": "-r env/requirements.txt\n",
            PLUGIN + "/env/requirements.txt":
                "-r ../SKILL/fixture-skill/references/requirements.txt\n",
        })
        self.rejected(span, r"(?i)python|environment|requirements|migration")

    def test_root_npm_install_hook_selects_referenced_skill_environment(self):
        pkg = package(scripts={"install":
            "python -m pip install -r SKILL/fixture-skill/references/requirements.txt"})
        _, span = self.skill_span(extra=package_files(PLUGIN, pkg, locked=True))
        self.rejected(span, r"(?i)python|environment|requirements|migration")

    def test_unknown_nested_active_python_environment_is_not_silently_skipped(self):
        span = self.python_span(blocked=False, path="runtime/requirements.txt")
        self.rejected(span, r"(?i)python|environment|requirements|migration")

    def test_deleting_package_with_old_install_needs_rejects_without_removing_dependencies(self):
        base = {**plugin_files(blocked=False),
                **package_files(PLUGIN, package({DEPENDENCY: "1.0.0"}), locked=True)}
        incoming = {PLUGIN + "/package.json": None, PLUGIN + "/package-lock.json": None}
        span = self.span(base, incoming)
        marker = PLUGIN + "/node_modules/fixture-dependency/index.js"
        span.write({marker: "preserve installed dependency\n"})
        self.rejected(span, r"(?i)delet|remov|lock|dependenc|migration|review")
        self.assertEqual((span.root / marker).read_text(), "preserve installed dependency\n")

    def test_dual_manifest_variants_reject_even_when_manifest_is_not_in_diff(self):
        span = self.dependency_change()
        blocked = span.root / (PLUGIN + "/plugin-manifest.json.block")
        span.write({PLUGIN + "/plugin-manifest.json": blocked.read_text(encoding="utf-8")})
        self.rejected(span, r"(?i)manifest|plugin|variant|ambiguous|state")

    def test_symlink_manifest_rejects_even_when_manifest_is_not_in_diff(self):
        span = self.dependency_change()
        blocked = span.root / (PLUGIN + "/plugin-manifest.json.block")
        span.write({PLUGIN + "/.fixture-manifest.json": blocked.read_text(encoding="utf-8")})
        blocked.unlink()
        blocked.symlink_to(".fixture-manifest.json")
        self.rejected(span, r"(?i)manifest|plugin|symlink|symbolic|state")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--updater", required=True, type=Path,
                        help="Exact updater source to load; never copied into the fixture Git tree")
    args, remaining = parser.parse_known_args()
    UPDATER_PATH = args.updater.resolve(strict=True)
    unittest.main(argv=[sys.argv[0], *remaining], verbosity=2)
