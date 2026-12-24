"""Run with the VirusTotalAnalyzer Python dependencies. No network or live config."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps/desktop/VCPDistributedServer/Plugin/VirusTotalAnalyzer"))
import vt_analyzer as vt


class LookupTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.sample = Path(self.tmp.name) / "sample.txt"
        self.sample.write_bytes(b"sample")

    def run_query(self, key, status):
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(vt, "load_dotenv"))
            stack.enter_context(patch.object(vt, "log_event"))
            stack.enter_context(patch.dict(vt.os.environ, {"VT_API_KEY": key}))
            post = stack.enter_context(patch.object(vt.requests, "post"))
            get = stack.enter_context(patch.object(vt.requests, "get"))
            response = vt.requests.Response()
            response.status_code = status
            response._content = b'{"data":{"attributes":{"last_analysis_stats":{"malicious":1}}}}'
            get.return_value = response
            data = json.dumps({"command": "GetReport", "filePath": str(self.sample)})
            stack.enter_context(patch.object(sys, "stdin", io.StringIO(data)))
            output = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            vt.main()
            post.assert_not_called()
            if key:
                get.assert_called_once()
                self.assertEqual(get.call_args.args, (vt.VT_API_BASE + "/files/" + vt.get_file_hash(self.sample),))
            else:
                get.assert_not_called()
            return json.loads(output.getvalue())["result"]

    def test_missing_key(self):
        result = self.run_query("", 200)
        self.assertFalse(result["success"])
        self.assertIn("VT_API_KEY", result["error"])

    def test_auth_error(self):
        result = self.run_query("synthetic", 401)
        self.assertFalse(result["success"])
        self.assertIn("401", result["error"])
        self.assertNotIn("synthetic", result["error"])

    def test_hash_miss_does_not_submit(self):
        self.assertIn("没有记录", self.run_query("synthetic", 404))

    def test_report(self):
        self.assertIn("恶意: 1", self.run_query("synthetic", 200))


if __name__ == "__main__":
    unittest.main()
