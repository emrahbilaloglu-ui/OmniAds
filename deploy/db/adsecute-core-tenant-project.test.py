#!/usr/bin/env python3
"""Real PostgreSQL round-trip for the installed core archive tenant projector."""

import hashlib
import json
import os
import pathlib
import runpy
import subprocess
import sys
import tempfile
import unittest


PROJECTOR = pathlib.Path(__file__).with_name("adsecute-core-tenant-project.py").resolve()
CORE_COPY_COLUMNS = runpy.run_path(str(PROJECTOR))["CORE_COPY_COLUMNS"]
PG_BIN = os.environ.get("ADSECUTE_TEST_PG_BIN")
A = "12345678-1111-4333-a555-000000000001"
B = "12345678-1111-4333-a555-000000000002"
C = "12345678-1111-4333-a555-000000000003"
U = "12345678-1111-4333-a555-000000000004"


def uid(n):
    return f"12345678-1111-4333-a555-{n:012d}"


TENANT_TABLES = [
    "business_cost_models", "business_target_packs", "business_country_economics",
    "business_promo_calendar_events", "business_operating_constraints",
    "business_decision_calibration_profiles", "shopify_subscriptions",
]
SCHEMA = """
CREATE TABLE users (id uuid PRIMARY KEY, name text);
CREATE TABLE businesses (id uuid PRIMARY KEY, owner_id uuid REFERENCES users(id), name text, metadata jsonb);
CREATE TABLE memberships (id uuid PRIMARY KEY, business_id uuid REFERENCES businesses(id), user_id uuid REFERENCES users(id));
CREATE TABLE invites (id uuid PRIMARY KEY, business_id uuid REFERENCES businesses(id), workspace_ids uuid[], status text);
CREATE TABLE provider_accounts (id uuid PRIMARY KEY, provider text, external_account_id text, metadata jsonb, UNIQUE(provider, external_account_id));
CREATE TABLE provider_connections (id uuid PRIMARY KEY, business_id text, business_ref_id uuid REFERENCES businesses(id),
  provider text, provider_account_ref_id uuid REFERENCES provider_accounts(id), provider_account_id text);
CREATE TABLE business_provider_accounts (id uuid PRIMARY KEY, business_id text, business_ref_id uuid REFERENCES businesses(id),
  provider text, provider_account_ref_id uuid REFERENCES provider_accounts(id), provider_account_id text);
CREATE TABLE integration_credentials (id uuid PRIMARY KEY, provider_connection_id uuid REFERENCES provider_connections(id), access_token text);
CREATE TABLE custom_reports (id uuid PRIMARY KEY, business_id text, name text);
CREATE TABLE custom_report_share_snapshots (id uuid PRIMARY KEY, report_id text, payload jsonb);
CREATE TABLE discount_codes (id uuid PRIMARY KEY, code text, created_by uuid REFERENCES users(id));
CREATE TABLE discount_redemptions (id uuid PRIMARY KEY, business_id uuid REFERENCES businesses(id), code_id uuid REFERENCES discount_codes(id));
""" + "\n".join(f"CREATE TABLE {table} (id uuid PRIMARY KEY, business_id uuid REFERENCES businesses(id));"
                for table in TENANT_TABLES)
TABLES = [
    "users", "businesses", "memberships", "invites", "provider_accounts", "provider_connections",
    "business_provider_accounts", "integration_credentials", "custom_reports", "custom_report_share_snapshots",
    "discount_codes", "discount_redemptions", *TENANT_TABLES,
]
DATA = f"""
INSERT INTO users VALUES ('{U}', E'Unicode ✅\t\n\\\\N');
INSERT INTO businesses VALUES ('{A}', '{U}', 'delete', '{{}}'), ('{B}', '{U}', 'keep', '{{"nested": ["\\n", null]}}'),
  ('{C}', '{U}', 'held until its own deadline', '{{}}');
INSERT INTO memberships VALUES ('{uid(9)}','{A}','{U}'), ('{uid(10)}','{B}','{U}');
INSERT INTO invites VALUES
  ('{uid(11)}','{A}',ARRAY['{B}'::uuid],'pending'),
  ('{uid(12)}','{B}',ARRAY['{A}'::uuid],'pending'),
  ('{uid(13)}','{B}',ARRAY['{C}'::uuid,'{A}'::uuid,null,'{B}'::uuid,'{A}'::uuid],'pending'),
  ('{uid(14)}','{B}',ARRAY['{A}'::uuid],'accepted'),
  ('{uid(15)}','{B}',null,'pending');
INSERT INTO provider_accounts VALUES
  ('{uid(16)}','meta','dedicated','{{"name": "private"}}'),
  ('{uid(17)}','meta','shared','{{}}'),
  ('{uid(18)}','meta','global-unlinked','{{}}'),
  ('{uid(19)}','meta','legacy-direct','{{}}');
INSERT INTO provider_connections VALUES
  ('{uid(20)}','{A}','{A}','meta','{uid(16)}','dedicated'),
  ('{uid(21)}','{B}','{B}','meta','{uid(17)}','shared'),
  ('{uid(22)}','{A}',null,'meta',null,'legacy-direct');
INSERT INTO business_provider_accounts VALUES
  ('{uid(23)}','{A}','{A}','meta','{uid(17)}','shared'),
  ('{uid(24)}','{B}','{B}','meta','{uid(17)}','shared');
INSERT INTO integration_credentials VALUES
  ('{uid(25)}','{uid(20)}','example removed'), ('{uid(26)}','{uid(21)}',E'example preserved\t\n\\\\N'),
  ('{uid(27)}','{uid(22)}','example removed');
INSERT INTO custom_reports VALUES ('{uid(28)}','{A}','removed'), ('{uid(29)}','{B}','preserved');
INSERT INTO custom_report_share_snapshots VALUES
  ('{uid(30)}','{uid(28)}','{{}}'), ('{uid(31)}',null,'{{"businessId":"{A}"}}'),
  ('{uid(32)}','{uid(29)}','{{"ok":true}}');
INSERT INTO discount_codes VALUES ('{uid(33)}','shared code','{U}');
INSERT INTO discount_redemptions VALUES
  ('{uid(34)}','{A}','{uid(33)}'), ('{uid(35)}','{B}','{uid(33)}'), ('{uid(36)}',null,'{uid(33)}');
""" + "\n".join(f"INSERT INTO {table} VALUES ('{uid(37)}','{A}'), ('{uid(38)}','{B}');"
                for table in TENANT_TABLES)
EXPECTED = f"""
DELETE FROM integration_credentials WHERE id IN ('{uid(25)}','{uid(27)}');
DELETE FROM provider_connections WHERE business_id='{A}';
DELETE FROM business_provider_accounts WHERE business_id='{A}';
DELETE FROM provider_accounts WHERE id IN ('{uid(16)}','{uid(19)}');
DELETE FROM invites WHERE business_id='{A}';
UPDATE invites SET workspace_ids=array_remove(workspace_ids,'{A}'::uuid),
  status=CASE WHEN status='pending' AND cardinality(array_remove(workspace_ids,'{A}'::uuid))=0
       THEN 'revoked' ELSE status END
  WHERE '{A}'::uuid=ANY(workspace_ids);
DELETE FROM custom_reports WHERE business_id='{A}';
DELETE FROM custom_report_share_snapshots WHERE id IN ('{uid(30)}','{uid(31)}');
DELETE FROM memberships WHERE business_id='{A}';
DELETE FROM discount_redemptions WHERE business_id='{A}';
""" + "\n".join(f"DELETE FROM {table} WHERE business_id='{A}';" for table in TENANT_TABLES) + f"""
DELETE FROM businesses WHERE id='{A}';
"""


class ProjectorTest(unittest.TestCase):
    @classmethod
    def pg(cls, tool, *args, data=None):
        executable = str(pathlib.Path(PG_BIN) / tool) if PG_BIN else tool
        environment = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
        return subprocess.run(
            [executable, *args], input=data, capture_output=True, check=True, text=True,
            env=environment, timeout=45,
        ).stdout

    @classmethod
    def sql(cls, database, data):
        return cls.pg("psql", *cls.connection, "-d", database, "-XqAt", "-v", "ON_ERROR_STOP=1", "-f", "-", data=data)

    @classmethod
    def setUpClass(cls):
        private_dir = tempfile.TemporaryDirectory(prefix="ads-test-dr-", dir="/tmp")
        cls.addClassCleanup(private_dir.cleanup)
        cls.root = pathlib.Path(private_dir.name).resolve()
        cls.control = ["-D", str(cls.root / "data")]
        cls.connection = ["-h", str(cls.root), "-p", "55476", "-U", "postgres"]
        cls.pg("initdb", *cls.control, "-U", "postgres", "-A", "trust", "--no-sync", "-E", "UTF8", "--locale=C")
        cls.pg("pg_ctl", *cls.control, "-w", "start", "-l", str(cls.root / "log"),
               "-o", f"-c listen_addresses= -c unix_socket_directories={cls.root} -c unix_socket_permissions=0700 -p 55476")
        cls.addClassCleanup(cls.pg, "pg_ctl", *cls.control, "-w", "-m", "immediate", "stop")
        cls.pg("createdb", *cls.connection, "source_db")
        cls.sql("source_db", SCHEMA + DATA)
        for table, columns in CORE_COPY_COLUMNS.items():
            present = set(cls.sql("source_db", f"SELECT attname FROM pg_attribute WHERE attrelid='{table}'::regclass"
                                                  " AND attnum>0 AND NOT attisdropped;").splitlines())
            for column in set(columns) - present:
                field_type = "uuid" if column == "business_ref_id" else "text"
                cls.sql("source_db", f'ALTER TABLE {table} ADD COLUMN "{column}" {field_type};')
        cls.pg("createdb", *cls.connection, "--template=source_db", "expected_db")
        cls.sql("expected_db", EXPECTED)
        cls.source = cls.root / "source"
        cls.source.mkdir()
        cls.dump("source_db", cls.source)
        cls.ids = cls.root / "due"
        cls.ids.write_text(A + "\n")

    @classmethod
    def dump(cls, database, folder, extra=()):
        cls.pg("pg_dump", *cls.connection, "-d", database, "--data-only", "--format=custom",
               "--compress=9", "--strict-names", "--no-owner", "--no-privileges", "--no-tablespaces",
               *(f"--table=public.{table}" for table in (*TABLES, *extra)), "-f", str(folder / "core-data.dump"))
        cls.checksum(folder)

    @staticmethod
    def checksum(folder):
        digest = hashlib.sha256((folder / "core-data.dump").read_bytes()).hexdigest()
        (folder / "SHA256SUMS").write_text(f"{digest}  core-data.dump\n")

    def call_projector(self, source, *args, check=True):
        command = [sys.executable, str(PROJECTOR), "--source", str(source), "--tenant-ids-file", str(self.ids), *args]
        if PG_BIN:
            command.extend(("--pg-bin", PG_BIN))
        return subprocess.run(command, text=True, capture_output=True, check=check, timeout=60)

    def test_projected_data_normal_restore_and_idempotence(self):
        rewritten = self.root / "rewritten"
        rewritten.mkdir()
        result = self.call_projector(self.source, "--output-dump", str(rewritten / "core-data.dump"))
        self.assertEqual(json.loads(result.stdout), {
            "changed": True, "removed_rows": 21, "updated_invites": 3, "retained_rows": 25,
        })
        self.checksum(rewritten)
        self.pg("createdb", *self.connection, "replayed_db")
        # Replay with fresh constraints added afterwards, so every newly added
        # original integrity constraint actually validates projected records.
        for section in ("pre-data", "post-data"):
            schema = self.pg("pg_dump", *self.connection, "-d", "source_db", "--schema-only",
                             f"--section={section}", "--no-owner", "--no-privileges")
            self.sql("replayed_db", schema)
            if section == "pre-data":
                self.pg("pg_restore", *self.connection, "-d", "replayed_db", "--data-only", "--exit-on-error",
                        "--single-transaction", str(rewritten / "core-data.dump"))
        for table in TABLES:
            census = f"SELECT to_jsonb(t)::text FROM {table} t ORDER BY id;"
            self.assertEqual(self.sql("expected_db", census), self.sql("replayed_db", census), table)
        self.assertFalse(json.loads(self.call_projector(rewritten, "--verify-only").stdout)["changed"])
        self.assertIn("archive_still_contains_due_tenant", self.call_projector(
            self.source, "--verify-only", check=False,
        ).stderr)

    def test_rejects_unclassified_tenant_data_and_output(self):
        self.pg("createdb", *self.connection, "--template=source_db", "unclassified_db")
        self.sql("unclassified_db", f"""UPDATE businesses SET metadata='{{"nested": ["{A}"]}}' WHERE id='{B}';""")
        source = self.root / "unclassified"
        source.mkdir()
        self.dump("unclassified_db", source)
        output = self.root / "unclassified.dump"
        result = self.call_projector(source, "--output-dump", str(output), check=False)
        self.assertIn("archive_unclassified_tenant_reference", result.stderr)
        self.assertFalse(output.exists())

    def test_legacy_invite_without_business_root_is_projected(self):
        self.pg("createdb", *self.connection, "--template=expected_db", "legacy_db")
        self.sql("legacy_db", f"""UPDATE invites SET workspace_ids=ARRAY['{A}'::uuid], status='pending' WHERE id='{uid(12)}';""")
        source = self.root / "legacy"
        source.mkdir()
        self.dump("legacy_db", source)
        rewritten = self.root / "legacy_rewritten"
        rewritten.mkdir()
        result = self.call_projector(source, "--output-dump", str(rewritten / "core-data.dump"))
        self.assertEqual(json.loads(result.stdout), {
            "changed": True, "removed_rows": 0, "updated_invites": 1, "retained_rows": 25,
        })
        self.checksum(rewritten)
        self.assertFalse(json.loads(self.call_projector(rewritten, "--verify-only").stdout)["changed"])

    def test_rejects_schema_drift_and_checksum_failure(self):
        self.pg("createdb", *self.connection, "--template=source_db", "drift_db")
        self.sql("drift_db", "CREATE TABLE extra_business_rows (id uuid);")
        source = self.root / "drift"
        source.mkdir()
        self.dump("drift_db", source, extra=("extra_business_rows",))
        self.assertIn("archive_toc_contract", self.call_projector(source, "--verify-only", check=False).stderr)
        self.sql("drift_db", "ALTER TABLE users ADD COLUMN owner_business_id uuid;")
        self.dump("drift_db", source)
        self.assertIn("archive_column_contract", self.call_projector(source, "--verify-only", check=False).stderr)
        with (source / "core-data.dump").open("ab") as stream:
            stream.write(b"forged suffix")
        self.assertIn("archive_checksum", self.call_projector(source, "--verify-only", check=False).stderr)


if __name__ == "__main__":
    unittest.main()
