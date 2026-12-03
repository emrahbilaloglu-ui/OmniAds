import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("erasure", Path(__file__).with_name("adsecute-core-backup-erasure.py"))
erasure = importlib.util.module_from_spec(spec)
spec.loader.exec_module(erasure)

REMOVED = "b1234567-e89b-12d3-a456-426614174000"
ACTIVE = "a1234567-e89b-12d3-a456-426614174000"


class CoreBackupErasureTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.state = self.root / "state.json"
        self.legacy = self.root / "legacy"
        self.legacy.write_text(REMOVED + "\n")

    def receipt(self, due=(), live=(), visible=(), pending=()):
        return SimpleNamespace(stdout=json.dumps({
            "observed_at": "2026-12-03T15:00:00+00:00",
            "source_id": "2353385961478043639:16384",
            "due": due, "pending": pending, "live": live, "visible": visible,
        }))

    def test_due_receipts_survive_source_cascade_and_refuse_resurrected_identity(self):
        removed_key = erasure.identify(REMOVED)
        with patch.object(erasure.subprocess, "run", return_value=self.receipt(live=[ACTIVE], visible=[ACTIVE])):
            self.assertEqual(erasure.collect(self.legacy, self.state)["due"], [removed_key])
            self.assertEqual(erasure.collect(None, self.state)["due"], [removed_key])
        self.assertNotIn(REMOVED, self.state.read_text())
        with patch.object(erasure.subprocess, "run", return_value=self.receipt(live=[REMOVED], visible=[REMOVED])):
            with self.assertRaisesRegex(ValueError, "visible in the live database"):
                erasure.collect(None, self.state)

    def test_legacy_seed_refuses_a_current_root_even_when_hidden(self):
        with patch.object(erasure.subprocess, "run", return_value=self.receipt(live=[REMOVED])):
            with self.assertRaisesRegex(ValueError, "still present in production"):
                erasure.collect(self.legacy, self.state)

    def test_restore_preflight_refuses_expired_pending_backup_data(self):
        removal_state = {"due": [], "pending": [
            {"id": REMOVED, "hidden_at": "2026-11-01T12:00:00+00:00", "due_at": "2026-11-16T12:00:00+00:00"},
        ]}
        self.state.write_text(json.dumps(removal_state))
        dst = self.root / "replay.sql"
        args = SimpleNamespace(backup_root=self.root, point="20261109T032500Z", pending_sql=dst)
        with patch.object(erasure, "verify_point"), patch.object(erasure, "collect", return_value=removal_state), \
             patch.object(erasure, "matching_ids", return_value=[REMOVED]) as match:
            with self.assertRaisesRegex(ValueError, "contains expired business data"):
                erasure.prepare_restore(args, self.state)
        self.assertEqual(match.call_args.args[1], {erasure.identify(REMOVED)})
        self.assertFalse(dst.exists())

    def test_restore_preflight_does_not_promote_using_stale_state(self):
        self.state.write_text(json.dumps({"due": [], "pending": []}))
        dst = self.root / "replay.sql"
        args = SimpleNamespace(backup_root=self.root, point="20261109T032500Z", pending_sql=dst)
        with patch.object(erasure, "verify_point"), patch.object(erasure, "collect", side_effect=OSError("source unavailable")):
            with self.assertRaises(OSError):
                erasure.prepare_restore(args, self.state)
        self.assertFalse(dst.exists())

    def test_uuid_matching_is_case_insensitive_and_targeted(self):
        contents = f"other {ACTIVE}\t{{{REMOVED.upper()}}}".encode()
        self.assertEqual(erasure.read_matching_ids(contents, {erasure.identify(REMOVED)}), {REMOVED})


if __name__ == "__main__":
    unittest.main()
