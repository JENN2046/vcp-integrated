"""Exercise both the shared idle check and the Linux updater's read-only snapshot."""
import runpy
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from core_update_idle import require_idle

core_facts = runpy.run_path(str(SCRIPTS / "native-update.py"))["core_facts"]


class UpdateIdleTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cfg = {"VCP_CORE_DATA_DIR": tmp.name}
        self.db = sqlite3.connect(Path(tmp.name) / "core.sqlite")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE core_metadata(key,value);
            INSERT INTO core_metadata VALUES ('storage_id','fixture');
            CREATE TABLE attachment_blobs(hash,size,state);
            CREATE TABLE works(status,pending_final_json);
            CREATE TABLE work_invocations(status);
            CREATE TABLE core_aa_tasks(state);
            CREATE TABLE core_aa_attempts(state);
            INSERT INTO works VALUES ('review_required',NULL),('review_required',NULL),
                ('review_required',NULL),('review_released',NULL);
            INSERT INTO work_invocations VALUES ('unknown'),('returned');
        """)

    def test_reviews_are_preserved(self):
        self.db.execute("PRAGMA query_only=ON")
        before = core_facts(self.cfg)
        self.assertEqual(require_idle(self.db), 3)
        self.assertEqual(core_facts(self.cfg, idle=True), before)

    def test_live_state_blocks_even_with_reviews(self):
        for table, col, states in [
            ("works", "status", "queued running waiting_approval cancelling"),
            ("work_invocations", "status", "dispatched"),
            ("core_aa_tasks", "state", "accepted waiting running cancelling"),
            ("core_aa_attempts", "state", "prepared dispatched"),
        ]:
            for state in states.split():
                with self.subTest(table=table, state=state):
                    self.db.execute(f"INSERT INTO {table}({col}) VALUES (?)", (state,))
                    with self.assertRaisesRegex(RuntimeError, state):
                        require_idle(self.db)
                    self.db.rollback()

    def test_unarchived_review_blocks(self):
        self.db.execute("UPDATE works SET pending_final_json='{}' WHERE status='review_required'")
        self.db.commit()
        with self.assertRaisesRegex(RuntimeError, "pending_final"):
            core_facts(self.cfg, idle=True)

    def test_missing_evidence_fails_closed(self):
        self.db.execute("DROP TABLE work_invocations")
        with self.assertRaises(sqlite3.OperationalError):
            require_idle(self.db)


if __name__ == "__main__":
    unittest.main()
