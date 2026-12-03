#!/usr/bin/env python3
"""Project due business rows out of the installed 19-table DR data archive."""

import argparse
import collections
import dataclasses
import hashlib
import json
import os
import pathlib
import re
import resource
import shutil
import stat
import subprocess
import tempfile


CORE_COPY_COLUMNS = {
    "business_cost_models": (
        "id business_id cogs_percent shipping_percent fee_percent fixed_monthly_cost fixed_cost "
        "created_at updated_at business_ref_id"
    ).split(),
    "business_country_economics": (
        "id business_id country_code economics_multiplier margin_modifier serviceability priority_tier "
        "scale_override notes source_label updated_by_user_id created_at updated_at business_ref_id"
    ).split(),
    "business_decision_calibration_profiles": (
        "id business_id channel objective_family bid_regime archetype target_roas_multiplier "
        "break_even_roas_multiplier target_cpa_multiplier break_even_cpa_multiplier confidence_cap "
        "action_ceiling notes source_label updated_by_user_id created_at updated_at business_ref_id "
        "engine_preset_label zero_conv_burner_multiplier cut_candidate_multiplier "
        "sustained_loser_multiplier hard_cut_multiplier scale_evidence_multiplier "
        "scale_purchase_multiplier winner_memory_multiplier recent_sample_multiplier "
        "weak_funnel_rate_multiplier attribution_aov_adjustment_multiplier"
    ).split(),
    "business_operating_constraints": (
        "id business_id site_issue_status checkout_issue_status conversion_tracking_issue_status "
        "feed_issue_status stock_pressure_status landing_page_concern merchandising_concern "
        "manual_do_not_scale_reason source_label updated_by_user_id created_at updated_at "
        "business_ref_id"
    ).split(),
    "business_promo_calendar_events": (
        "id business_id event_id title promo_type severity start_date end_date affected_scope notes "
        "source_label updated_by_user_id created_at updated_at business_ref_id"
    ).split(),
    "business_provider_accounts": (
        "id business_id provider provider_account_ref_id provider_account_id position created_at "
        "updated_at business_ref_id is_selected"
    ).split(),
    "business_target_packs": (
        "id business_id target_cpa target_roas break_even_cpa break_even_roas "
        "contribution_margin_assumption aov_assumption new_customer_weight default_risk_posture "
        "source_label updated_by_user_id created_at updated_at business_ref_id cost_cogs_percent "
        "cost_shipping_percent cost_fulfillment_percent cost_payment_processing_percent"
    ).split(),
    "businesses": (
        "id name owner_id timezone timezone_source currency is_demo_business industry platform metadata "
        "created_at plan_override"
    ).split(),
    "custom_report_share_snapshots": (
        "id token report_id payload expires_at created_at"
    ).split(),
    "custom_reports": (
        "id business_id name description template_id definition created_at updated_at business_ref_id"
    ).split(),
    "discount_codes": (
        "id code description type value max_uses uses applies_to valid_from valid_until is_active "
        "created_at created_by"
    ).split(),
    "discount_redemptions": (
        "id code_id user_id business_id plan_id amount_off redeemed_at business_ref_id"
    ).split(),
    "integration_credentials": (
        "id provider_connection_id access_token refresh_token token_expires_at scopes error_message "
        "metadata created_at updated_at"
    ).split(),
    "invites": (
        "id email business_id role token status invited_by_user_id expires_at accepted_at created_at "
        "workspace_ids"
    ).split(),
    "memberships": (
        "id user_id business_id role status joined_at created_at"
    ).split(),
    "provider_accounts": (
        "id provider external_account_id account_name currency timezone is_manager metadata created_at "
        "updated_at"
    ).split(),
    "provider_connections": (
        "id business_id provider status provider_account_ref_id provider_account_id "
        "provider_account_name connected_at disconnected_at created_at updated_at business_ref_id "
        "connection_generation"
    ).split(),
    "shopify_subscriptions": (
        "id shop_id plan_id status billing_cycle created_at updated_at business_id user_id"
    ).split(),
    "users": (
        "id name email password_hash avatar language created_at google_id facebook_id auth_provider "
        "is_superadmin suspended_at last_login_at plan_override"
    ).split(),
}
OWNED = {
    "businesses": "id",
    **dict.fromkeys({
        "memberships", "invites", "provider_connections", "business_provider_accounts",
        "business_cost_models", "business_target_packs", "business_country_economics",
        "business_promo_calendar_events", "business_operating_constraints",
        "business_decision_calibration_profiles", "custom_reports",
        "shopify_subscriptions", "discount_redemptions",
    }, "business_id"),
}
TABLES = CORE_COPY_COLUMNS.keys()
IDENTIFIER = r"[a-z_][a-z_0-9]{0,62}"
COPY = re.compile(rb"COPY public\.(" + IDENTIFIER.encode() + rb") \((.+)\) FROM stdin;")
UUID = rb"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
UUID_VALUE = re.compile(UUID)
NULL = b"\\N"
MAX_DUMP = 64 * 1024 * 1024
MAX_COPY = 128 * 1024 * 1024
MAX_IDS = 1024


class ProjectionError(Exception):
    pass


@dataclasses.dataclass
class Table:
    columns: tuple
    rows: list

    def value(self, row, name):
        return row[self.columns.index(name)] if name in self.columns else NULL


def read_regular(path, maximum):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > maximum:
            raise ProjectionError("artifact_file_contract")
        data = stream.read(maximum + 1)
        if len(data) != metadata.st_size:
            raise ProjectionError("artifact_changed_during_read")
        return data


def read_ids(path):
    lines = read_regular(path, MAX_IDS * 38).splitlines()
    if len(lines) > MAX_IDS or any(not UUID_VALUE.fullmatch(line) for line in lines):
        raise ProjectionError("tenant_id_contract")
    return {line.lower() for line in lines}


def validated_dump(source):
    if not stat.S_ISDIR(source.lstat().st_mode):
        raise ProjectionError("source_directory_contract")
    manifest = read_regular(source / "SHA256SUMS", 64 * 1024)
    entries = re.findall(rb"^([0-9a-f]{64}) [ *]core-data\.dump$", manifest, flags=re.MULTILINE)
    data = read_regular(source / "core-data.dump", MAX_DUMP)
    if entries != [hashlib.sha256(data).hexdigest().encode()]:
        raise ProjectionError("archive_checksum")
    return data


class Postgres:
    def __init__(self, bin_dir, scratch):
        if os.getuid() == 0:
            raise ProjectionError("projector_requires_unprivileged_os_user")
        self.bin_dir = bin_dir.resolve() if bin_dir else None
        self.scratch = scratch
        # Existing PG* state, connection services, or a user's .psqlrc cannot
        # redirect these commands outside this isolated Unix socket.
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
        self.env.update(LC_ALL="C", PGCONNECT_TIMEOUT="3")
        if len(os.fsencode(scratch / ".s.PGSQL.55479")) >= 100 or re.search(r"[\s'\"\\]", str(scratch)):
            raise ProjectionError("scratch_path_contract")
        self.connection = ["--host", str(scratch), "--port", "55479", "--username", "postgres"]
        self.control = ["-D", str(scratch / "pg")]

    def run(self, name, args, data=None):
        command = str(self.bin_dir / name) if self.bin_dir else name
        with tempfile.TemporaryFile(dir=self.scratch) as output:
            def limit_output():
                resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_COPY, MAX_COPY))

            try:
                subprocess.run(
                    [command, *args], input=data, stdin=subprocess.DEVNULL if data is None else None,
                    stdout=output, stderr=subprocess.DEVNULL, cwd=self.scratch, env=self.env,
                    timeout=60, check=True, preexec_fn=limit_output,
                )
            except (subprocess.SubprocessError, OSError):
                raise ProjectionError(f"{name}_failed") from None
            output.seek(0)
            return output.read()

    def inspect(self, archive):
        listing = self.run("pg_restore", ["--list", str(archive)])
        matches = [
            re.fullmatch(rb"\d+; 0 \d+ TABLE DATA public (" + IDENTIFIER.encode() + rb") .+", line)
            for line in listing.split(b"\n") if line and not line.startswith(b";")
        ]
        database = re.findall(rb"^;\s+dbname: (" + IDENTIFIER.encode() + rb")$", listing, re.MULTILINE)
        if (len(database) != 1 or not all(matches) or len(matches) != len(TABLES)
                or {match[1].decode() for match in matches} != TABLES):
            raise ProjectionError("archive_toc_contract")
        output = self.run("pg_restore", ["--data-only", "--file=-", str(archive)])
        if b"SET client_encoding = 'UTF8';" not in output.split(b"\n"):
            raise ProjectionError("archive_encoding_contract")
        tables = {}
        table = None
        for line in output.split(b"\n"):
            if table is not None:
                if line == b"\\.":
                    table = None
                else:
                    row = tuple(line.split(b"\t"))
                    if len(row) != len(table.columns):
                        raise ProjectionError("archive_copy_width")
                    table.rows.append(row)
            elif line.startswith(b"COPY "):
                match = COPY.fullmatch(line)
                if not match:
                    raise ProjectionError("archive_copy_header")
                name, column_list = [item.decode("ascii") for item in match.groups()]
                columns = tuple(item.removeprefix('"').removesuffix('"') for item in column_list.split(", "))
                if (name not in TABLES or name in tables
                        or sorted(columns) != sorted(CORE_COPY_COLUMNS[name])):
                    raise ProjectionError("archive_column_contract")
                table = tables[name] = Table(columns, [])
        if table is not None or tables.keys() != TABLES:
            raise ProjectionError("archive_copy_contract")
        return database[0].decode(), tables

    def write(self, database, tables, output):
        # Use fresh text tables to re-encode COPY data without running any SQL
        # from the archived schema. The data-only TOC targets the original types
        # and constraints when normally restored against schema.sql.
        self.run("initdb", [*self.control, "--username=postgres", "--no-sync", "--no-instructions",
                            "--auth=trust", "--encoding=UTF8", "--locale=C"])
        options = (f"-c listen_addresses= -c unix_socket_directories={self.scratch} -c unix_socket_permissions=0700 "
                   "-p 55479 -c shared_buffers=16MB -c max_connections=6 -c fsync=off -c log_min_messages=fatal")
        try:
            self.run("pg_ctl", [*self.control, "-l", str(self.scratch / "server.log"), "-w", "-o", options, "start"])
            if database != "postgres":
                self.run("createdb", [*self.connection, "--", database])
            load = bytearray()
            for name, table in tables.items():
                columns = ", ".join(f'"{column}" text' for column in table.columns)
                target = f'public."{name}"'
                load.extend(f"CREATE TABLE {target} ({columns});\nCOPY {target} FROM stdin;\n".encode())
                for row in table.rows:
                    load.extend(b"\t".join(row) + b"\n")
                load.extend(b"\\.\n")
            self.run("psql", [*self.connection, "--dbname", database, "-X", "--quiet",
                              "--set", "ON_ERROR_STOP=1", "--single-transaction", "--file=-"], bytes(load))
            self.run("pg_dump", [
                *self.connection, "--dbname", database, "--data-only", "--format=custom", "--compress=9",
                "--strict-names", "--no-owner", "--no-privileges", "--no-tablespaces",
                *(f"--table=public.{name}" for name in sorted(TABLES)), "--file", str(output),
            ])
        finally:
            if (self.scratch / "pg/postmaster.pid").is_file():
                self.run("pg_ctl", [*self.control, "-w", "-m", "immediate", "stop"])


def project(tables, due):
    if not due:
        return 0, 0
    uuid_search = re.compile(b"|".join(map(re.escape, sorted(due))), re.IGNORECASE)
    removed = {name: [] for name in TABLES}
    updated = 0

    def remove(name, predicate):
        table = tables[name]
        keep = []
        for row in table.rows:
            (removed[name] if predicate(row) else keep).append(row)
        table.rows = keep

    def owned(name, row):
        table = tables[name]
        values = {table.value(row, column).lower() for column in (OWNED[name], "business_ref_id")} - {NULL.lower()}
        if values & due and len(values) > 1:
            raise ProjectionError("archive_scope_conflict")
        return bool(values & due)

    for name in OWNED:
        remove(name, lambda row: owned(name, row))

    def removed_ids(name):
        return {tables[name].value(row, "id").lower() for row in removed[name]}

    credential = tables["integration_credentials"]
    connections = removed_ids("provider_connections")
    remove("integration_credentials", lambda row: credential.value(row, "provider_connection_id").lower() in connections)
    snapshots = tables["custom_report_share_snapshots"]
    reports = removed_ids("custom_reports")
    remove("custom_report_share_snapshots", lambda row: (
        snapshots.value(row, "report_id").lower() in reports or uuid_search.search(snapshots.value(row, "payload"))
    ))

    account = tables["provider_accounts"]
    account_directory = {
        (account.value(row, "provider"), account.value(row, "external_account_id")): account.value(row, "id").lower()
        for row in account.rows
    }
    if len(account_directory) != len(account.rows):
        raise ProjectionError("archive_provider_identity_conflict")

    def account_refs(name, rows, preserve_legacy_ref=False):
        table = tables[name]
        for row in rows:
            reference = table.value(row, "provider_account_ref_id").lower()
            if reference != NULL.lower():
                yield reference
            external = (table.value(row, "provider"), table.value(row, "provider_account_id"))
            if external in account_directory and (reference == NULL.lower() or preserve_legacy_ref):
                yield account_directory[external]

    candidate_accounts = set()
    preserved_accounts = set()
    for name in ("provider_connections", "business_provider_accounts"):
        candidate_accounts.update(account_refs(name, removed[name]))
        preserved_accounts.update(account_refs(name, tables[name].rows, preserve_legacy_ref=True))
    unshared_accounts = candidate_accounts - preserved_accounts
    remove("provider_accounts", lambda row: account.value(row, "id").lower() in unshared_accounts)

    invites = tables["invites"]
    for index, row in enumerate(invites.rows):
        targets = invites.value(row, "workspace_ids")
        if not uuid_search.search(targets):
            continue
        if not (targets.startswith(b"{") and targets.endswith(b"}")):
            raise ProjectionError("archive_invite_array_contract")
        workspaces = targets[1:-1].split(b",")
        if any(workspace != b"NULL" and not UUID_VALUE.fullmatch(workspace) for workspace in workspaces):
            raise ProjectionError("archive_invite_array_contract")
        remaining = [workspace for workspace in workspaces if workspace.lower() not in due]
        status = invites.value(row, "status")
        updated_row = list(row)
        updated_row[invites.columns.index("workspace_ids")] = b"{" + b",".join(remaining) + b"}"
        if not remaining and status == b"pending":
            updated_row[invites.columns.index("status")] = b"revoked"
        invites.rows[index] = tuple(updated_row)
        updated += 1

    # An unclassified copied UUID could be personal data or a new owner field.
    # Stop instead of discarding another tenant's data or certifying its removal.
    if any(uuid_search.search(value) for table in tables.values() for row in table.rows for value in row):
        raise ProjectionError("archive_unclassified_tenant_reference")
    return sum(map(len, removed.values())), updated


def run(args):
    source_data = validated_dump(args.source)
    due = read_ids(args.tenant_ids_file)
    with tempfile.TemporaryDirectory(prefix="ads-core-", dir=args.scratch_dir) as name:
        scratch = pathlib.Path(name).resolve()
        pg = Postgres(args.pg_bin, scratch)
        source_copy = scratch / "source.dump"
        source_copy.write_bytes(source_data)
        database, tables = pg.inspect(source_copy)
        removed, updated = project(tables, due)
        if removed or updated:
            if args.verify_only:
                raise ProjectionError("archive_still_contains_due_tenant")
            if args.output_dump is None:
                raise ProjectionError("archive_output_required")
            replacement = scratch / "projected.dump"
            pg.write(database, tables, replacement)
            restored_db, restored = pg.inspect(replacement)
            if restored_db != database or any(
                restored[name].columns != table.columns
                or collections.Counter(restored[name].rows) != collections.Counter(table.rows)
                for name, table in tables.items()
            ):
                raise ProjectionError("archive_projected_row_mismatch")
            if project(restored, due) != (0, 0):
                raise ProjectionError("archive_projected_absence_unconfirmed")
            with replacement.open("rb") as incoming:
                with tempfile.NamedTemporaryFile(dir=args.output_dump.parent, prefix=".projected-core-") as outgoing:
                    shutil.copyfileobj(incoming, outgoing)
                    outgoing.flush()
                    os.fsync(outgoing.fileno())
                    os.link(outgoing.name, args.output_dump)
        return {"changed": bool(removed or updated), "removed_rows": removed, "updated_invites": updated,
                "retained_rows": sum(len(table.rows) for table in tables.values())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=pathlib.Path)
    parser.add_argument("--tenant-ids-file", required=True, type=pathlib.Path)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--output-dump", type=pathlib.Path)
    action.add_argument("--verify-only", action="store_true")
    parser.add_argument("--pg-bin", type=pathlib.Path)
    parser.add_argument("--scratch-dir", type=pathlib.Path, default=pathlib.Path("/tmp"))
    args = parser.parse_args()
    try:
        print(json.dumps(run(args)))
    except ProjectionError as error:
        parser.exit(1, f"core_tenant_projection: {error}\n")
    except (OSError, UnicodeError, ValueError):
        parser.exit(1, "core_tenant_projection: invalid_artifact_or_io\n")


if __name__ == "__main__":
    main()
