#!/usr/bin/env python3
"""Real-Git planning tests for first-tracked blocked manifest admission.

Only temporary Git checkouts are changed. No installations, service operations,
Core data, or complete maintenance apply are executed.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "dependency_scope_fixture", HERE / "native-update-dependency-scope.test.py")
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
PLUGIN = "apps/server/Plugin/IncomingFixture"
ACTIVE = PLUGIN + "/plugin-manifest.json"
BLOCKED = ACTIVE + ".block"


class ManifestAdmissionTests(unittest.TestCase):
    def span(self, *, dependency=False, lock=True):
        incoming = fixture.plugin_files(PLUGIN, blocked=True)
        if dependency:
            incoming.update(fixture.package_files(
                PLUGIN, fixture.package({fixture.DEPENDENCY:"2.0.0"}), locked=lock))
        span = fixture.GitSpan(self, {}, incoming)
        self.assertNotIn(ACTIVE, span.git("ls-files").splitlines())
        self.assertNotIn(BLOCKED, span.git("ls-files").splitlines())
        return span, incoming[BLOCKED]

    def plan(self, span):
        before = span.snapshot()
        updater = span.load_updater()
        try:
            result = updater.plan(span.target)
        finally:
            self.assertEqual(span.snapshot(), before, "Planning must preserve all fixture state")
        return updater, result

    def test_identical_local_enabled_manifest_is_preserved_in_plan(self):
        span, incoming = self.span()
        span.write({ACTIVE:incoming})
        _, plan = self.plan(span)
        self.assertEqual(plan["variants"][BLOCKED], (ACTIVE, incoming.encode()))
        self.assertIn(ACTIVE, plan["other"], "The existing untracked enabled file must enter private backup")
        self.assertNotIn(BLOCKED, plan["restore"], "Do not invent an old tracked base")
        self.assertEqual(span.git("rev-parse", "HEAD").strip(), span.base)
        self.assertEqual((span.root / ACTIVE).read_text(), incoming)
        self.assertFalse((span.root / BLOCKED).exists())
        self.assertIn(BLOCKED, span.git("ls-tree", "-r", "--name-only", span.target).splitlines())
        self.assertNotIn(ACTIVE, span.git("ls-files").splitlines())

    def test_identical_enabled_manifest_keeps_dependency_install_and_lock(self):
        span, incoming = self.span(dependency=True)
        span.write({ACTIVE:incoming})
        _, plan = self.plan(span)
        self.assertEqual([x["name"] for x in plan["jobs"]], ["npm:"+PLUGIN])
        self.assertEqual(plan["jobs"][0]["args"][:2], ["npm", "ci"])
        self.assertTrue(any(d.get("reason")=="native-enabled" and d.get("action")=="install"
                            for d in plan["dependency_decisions"]))
        unready, raw = self.span(dependency=True, lock=False)
        unready.write({ACTIVE:raw})
        with self.assertRaisesRegex(RuntimeError, "without complete lock"):
            self.plan(unready)

    def test_no_existing_manifest_keeps_target_blocked_default(self):
        span, incoming = self.span(dependency=True, lock=False)
        _, plan = self.plan(span)
        self.assertEqual(plan["jobs"], [])
        self.assertEqual(plan["variants"], {})
        self.assertIn(BLOCKED, span.git("ls-tree", "-r", "--name-only", span.target).splitlines())
        self.assertFalse((span.root / BLOCKED).exists())
        self.assertFalse((span.root / ACTIVE).exists())

    def test_different_local_content_or_format_requires_review(self):
        for name, transform in [
            ("description", lambda raw:raw.replace('"version": "1.0.0"', '"version": "local"')),
            ("format_only", lambda raw:json.dumps(json.loads(raw))+"\n"),
        ]:
            with self.subTest(name=name):
                span, incoming = self.span()
                span.write({ACTIVE:transform(incoming)})
                with self.assertRaisesRegex(RuntimeError, "identical native default"):
                    self.plan(span)

    def test_double_variant_or_symlink_requires_review(self):
        for state in ["both", "active_symlink", "dangling_active_symlink"]:
            with self.subTest(state=state):
                span, incoming = self.span()
                active = span.root / ACTIVE
                active.parent.mkdir(parents=True, exist_ok=True)
                if state=="both":
                    span.write({ACTIVE:incoming, BLOCKED:incoming})
                elif state=="active_symlink":
                    span.write({PLUGIN+"/fixture-manifest.json":incoming})
                    active.symlink_to("fixture-manifest.json")
                else:
                    active.symlink_to("missing-manifest.json")
                with self.assertRaisesRegex(RuntimeError, "collides|ambiguous|unmanaged"):
                    self.plan(span)

    def test_identical_example_does_not_admit_different_actual_manifest(self):
        span, incoming = self.span()
        span.write({ACTIVE:incoming.replace('"version": "1.0.0"', '"version": "private"'),
                    PLUGIN+"/plugin-manifest.json.example":incoming})
        with self.assertRaisesRegex(RuntimeError, "identical native default"):
            self.plan(span)

    def test_incoming_symlink_is_not_an_admissible_default(self):
        span, incoming = self.span()
        span.git("checkout", "-q", "--detach", span.target)
        target = span.root / BLOCKED
        target.unlink()
        target.symlink_to(incoming)
        span.git("add", "--", BLOCKED)
        span.git("commit", "-q", "-m", "fixture incoming symlink")
        span.target = span.git("rev-parse", "HEAD").strip()
        span.git("checkout", "-q", "--detach", span.base)
        span.write({ACTIVE:incoming})
        with self.assertRaisesRegex(RuntimeError, "ambiguous incoming plugin state"):
            self.plan(span)

    def test_identical_json_nonobject_is_not_admitted(self):
        for raw in ["[]\n", '"text"\n', "null\n", "true\n"]:
            with self.subTest(raw=raw):
                span = fixture.GitSpan(self, {}, {BLOCKED:raw})
                span.write({ACTIVE:raw})
                with self.assertRaisesRegex(RuntimeError, "manifest must be an object"):
                    self.plan(span)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--updater", required=True, type=Path)
    args, remaining = parser.parse_known_args()
    fixture.UPDATER_PATH = args.updater.resolve(strict=True)
    unittest.main(argv=[sys.argv[0], *remaining], verbosity=2)
