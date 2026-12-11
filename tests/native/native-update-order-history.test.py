#!/usr/bin/env python3
"""The managed updater must not start a pre-isolation binary on live order data."""
import importlib.util
from pathlib import Path
import sqlite3
import sys
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("update_fixture", Path(__file__).with_name("native-update-dependency-scope.test.py"))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
fixture.UPDATER_PATH = Path(__file__).resolve().parents[2] / "scripts/native-update.py"


class OrderHistoryCompatibility(unittest.TestCase):
    def test_real_commits_and_database(self):
        path = "apps/server/core/localWorkspace.js"
        span = fixture.GitSpan(self, {path: "// old workspace authorization\n"},
                               {path: "// CORE_ORDER_TOPIC_ISOLATION_V1: current\n"})
        updater = span.load_updater()
        directory = span.root / "core"
        directory.mkdir()
        config = {"VCP_CORE_DATA_DIR": str(directory)}
        with sqlite3.connect(directory / "core.sqlite") as database:
            database.execute("CREATE TABLE core_topics(origin_source TEXT, deleted INTEGER)")
            database.execute("INSERT INTO core_topics VALUES('personal',0)")
            database.commit()
            updater.assert_order_history_compatible(config, span.base)
            for tombstoned in (0, 1):
                database.execute("DELETE FROM core_topics WHERE origin_source LIKE 'order:%'")
                database.execute("INSERT INTO core_topics VALUES('order:fixture',?)", (tombstoned,))
                database.commit()
                with self.assertRaisesRegex(RuntimeError, "ORDER_HISTORY_DOWNGRADE_FORBIDDEN"):
                    updater.assert_order_history_compatible(config, span.base)
                updater.assert_order_history_compatible(config, span.target)

    def test_dingtalk_requires_its_own_compatibility_marker(self):
        path = "apps/server/core/localWorkspace.js"
        order = "// CORE_ORDER_TOPIC_ISOLATION_V1: current\n"
        ding = "// CORE_DINGTALK_TOPIC_ISOLATION_V1: current\n"
        span = fixture.GitSpan(self, {path: order}, {path: order + ding})
        updater = span.load_updater()
        directory = span.root / "core"
        directory.mkdir()
        config = {"VCP_CORE_DATA_DIR": str(directory)}
        with sqlite3.connect(directory / "core.sqlite") as db:
            db.execute("CREATE TABLE core_topics(origin_source TEXT, deleted INTEGER)")
            for deleted in (0, 1):
                db.execute("DELETE FROM core_topics")
                db.execute("INSERT INTO core_topics VALUES('jso-dingtalk:fixture',?)", (deleted,))
                db.commit()
                with self.assertRaisesRegex(RuntimeError, "DINGTALK_HISTORY_DOWNGRADE_FORBIDDEN"):
                    updater.assert_order_history_compatible(config, span.base)
                updater.assert_order_history_compatible(config, span.target)


if __name__ == "__main__":
    unittest.main()
