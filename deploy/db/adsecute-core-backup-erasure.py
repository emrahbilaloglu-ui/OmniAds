#!/usr/bin/env python3
"""Publish and sanitize the DB host's scoped PostgreSQL recovery points."""

import argparse
import ctypes
import fcntl
import hashlib
import json
import os
import pwd
import re
import shutil
import subprocess
import tempfile
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path


DATA = "core-data.dump"
CHECKSUMS = "SHA256SUMS"
DIGESTED = (DATA, "schema.sql", "globals.sql", "database_size_bytes.txt", "manifest.txt")
UTC_POINT = re.compile(r"[0-9]{8}T[0-9]{6}Z")
KEY = re.compile(r"[a-f0-9]{64}")
UUID = re.compile(rb"(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-f])", re.I)
PG_BIN = Path("/usr/lib/postgresql/16/bin")
RECEIPTS = """
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';
-- A restore first obtains ROW SHARE (SELECT FOR UPDATE), then deletes the
-- row with a fresh statement clock. Wait for both steps to finish, while
-- leaving normal business and job reads available.
LOCK TABLE public.business_deletion_jobs IN EXCLUSIVE MODE;
SELECT json_build_object(
  'observed_at', statement_timestamp(),
  'source_id', (SELECT system_identifier::text FROM pg_catalog.pg_control_system())
    || ':' || (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()),
  'due', COALESCE((SELECT json_agg(i.target_key)
    FROM public.business_backup_erasure_intents i
    WHERE i.due_at <= statement_timestamp()), '[]'::json),
  'pending', COALESCE((SELECT json_agg(json_build_object(
    'id', j.business_ref_id, 'hidden_at', j.hidden_at, 'due_at', j.restore_until_at))
    FROM public.business_deletion_jobs j
    WHERE j.hidden_at IS NOT NULL AND j.restore_until_at > statement_timestamp()), '[]'::json),
  'live', COALESCE((SELECT json_agg(id) FROM public.businesses), '[]'::json),
  'visible', COALESCE((SELECT json_agg(b.id) FROM public.businesses b
    WHERE NOT EXISTS (SELECT 1 FROM public.business_deletion_jobs j
      WHERE j.business_ref_id = b.id AND j.hidden_at IS NOT NULL)), '[]'::json)
);
COMMIT;
"""


class SwapDurabilityError(OSError):
    pass


def checksum(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sync_point(path):
    for name in (*DIGESTED, CHECKSUMS):
        with (path / name).open("rb") as stream:
            os.fsync(stream.fileno())
    sync_directory(path)


def owner_write(path, content):
    fd, temporary = tempfile.mkstemp(prefix=".write-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def verify_point(point):
    if point.is_symlink() or not point.is_dir():
        raise ValueError("invalid recovery-point directory")
    children = {item.name: item for item in point.iterdir()}
    if set(children) != {*DIGESTED, CHECKSUMS} or any(
        item.is_symlink() or not item.is_file() for item in children.values()
    ):
        raise ValueError("invalid recovery-point contents")
    manifest = dict(line.split("=", 1) for line in children["manifest.txt"].read_text().splitlines())
    if (
        manifest.get("timestamp_utc") != point.name
        or manifest.get("backup_scope") != "core_irreplaceable_tables"
        or manifest.get("database") != "adsecute_prod"
        or manifest.get("table_count") != "19"
        or children[DATA].stat().st_size > 10_000_000
    ):
        raise ValueError("unexpected recovery-point format")
    hashes = {}
    for line in children[CHECKSUMS].read_text().splitlines():
        digest, name = line.split("  ", 1)
        if name not in DIGESTED or name in hashes or not KEY.fullmatch(digest):
            raise ValueError("invalid recovery-point manifest")
        hashes[name] = digest
    if set(hashes) != set(DIGESTED) or any(checksum(children[name]) != hashes[name] for name in DIGESTED):
        raise ValueError("recovery-point checksum mismatch")
    return hashes


def identify(value):
    return hashlib.sha256(str(uuid.UUID(value)).encode()).hexdigest()


def collect(legacy_ids, state_path):
    result = subprocess.run(
        ["runuser", "-u", "postgres", "--", str(PG_BIN / "psql"), "-XqAt",
         "-v", "ON_ERROR_STOP=1", "-d", "adsecute_prod"],
        input=RECEIPTS, text=True, capture_output=True, check=True, timeout=12,
    )
    live = json.loads(result.stdout)
    previous = json.loads(state_path.read_text()) if state_path.exists() else {}
    if previous.get("source_id") and live["source_id"] != previous["source_id"]:
        raise ValueError("recovery source database identity changed")
    live_keys = {identify(value) for value in live.pop("live")}
    visible_keys = {identify(value) for value in live.pop("visible")}
    due = set(live["due"])
    if legacy_ids:
        legacy = {identify(value) for value in legacy_ids.read_text().splitlines() if value}
        if legacy & live_keys:
            raise ValueError("legacy cleanup target is still present in production")
        due.update(legacy)
    due.update(previous.get("due", []))
    if any(not KEY.fullmatch(value) for value in due):
        raise ValueError("invalid erasure receipt")
    if due & visible_keys:
        raise ValueError("a workspace past its deletion deadline is visible in the live database")
    live["due"] = sorted(due)
    live["verified"] = previous.get("verified", {}) if live["due"] == previous.get("due") else {}
    owner_write(state_path, json.dumps(live, separators=(",", ":")) + "\n")
    return live


def read_matching_ids(contents, due):
    return {
        value.decode().lower() for value in UUID.findall(contents)
        if hashlib.sha256(value.lower()).hexdigest() in due
    }


def matching_ids(point, due):
    if not due:
        return []
    for name in ("schema.sql", "globals.sql"):
        if read_matching_ids((point / name).read_bytes(), due):
            raise ValueError("a deleted workspace is present outside the supported backup data")
    records = subprocess.run(
        [str(PG_BIN / "pg_restore"), "--data-only", "--file", "-", str(point / DATA)],
        capture_output=True, check=True, timeout=20,
    ).stdout
    return sorted(read_matching_ids(records, due))


def point_digest(hashes):
    return hashlib.sha256("".join(hashes[name] for name in DIGESTED).encode()).hexdigest()


def project(point, targets, projector):
    # A PostgreSQL scratch process receives just the point data and its checksum.
    user = pwd.getpwnam("postgres")
    with tempfile.TemporaryDirectory(prefix="adsecute-project-", dir="/dev/shm") as directory:
        scratch = Path(directory)
        source = scratch / point.name
        source.mkdir(mode=0o700)
        shutil.copyfile(point / DATA, source / DATA)
        (source / CHECKSUMS).write_text(f"{checksum(source / DATA)}  {DATA}\n")
        ids = scratch / "targets"
        ids.write_text("\n".join(targets) + "\n")
        for item in (scratch, source, source / DATA, source / CHECKSUMS, ids):
            os.chown(item, user.pw_uid, user.pw_gid)
        output = scratch / "erased.dump"
        result = subprocess.run(
            ["runuser", "-u", "postgres", "--", str(projector), "--source", str(source),
             "--output-dump", str(output), "--tenant-ids-file", str(ids),
             "--pg-bin", str(PG_BIN), "--scratch-dir", "/dev/shm"],
            capture_output=True, text=True, check=True, timeout=120,
        )
        summary = json.loads(result.stdout)
        if not summary.get("changed") or not output.is_file() or output.is_symlink():
            raise ValueError("a matching recovery point was not sanitized")
        replacing = point / ".new-core-data"
        shutil.copyfile(output, replacing)
        with replacing.open("rb") as stream:
            os.fsync(stream.fileno())
        os.replace(replacing, point / DATA)


def exchange(left, right):
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(-100, os.fsencode(left), -100, os.fsencode(right), 2) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    try:
        sync_directory(left.parent)
        sync_directory(right.parent)
    except OSError as error:
        raise SwapDurabilityError("recovery point exchange requires reconciliation") from error


def scrub(point, due, projector, stage, verified):
    original = verify_point(point)
    original_digest = point_digest(original)
    if verified.get(point.name) == original_digest:
        return False
    targets = matching_ids(point, due)
    if not targets:
        verified[point.name] = original_digest
        return False
    private_dir = Path(tempfile.mkdtemp(prefix="exchange-", dir=stage))
    candidate = private_dir / point.name
    shutil.copytree(point, candidate, copy_function=shutil.copy2)
    project(candidate, targets, projector)
    owner_write(candidate / CHECKSUMS, "".join(
        f"{checksum(candidate / name)}  {name}\n" for name in DIGESTED
    ))
    updated = verify_point(candidate)
    if any(updated[name] != original[name] for name in DIGESTED if name != DATA):
        raise ValueError("non-data recovery-point content changed")
    if matching_ids(candidate, due):
        raise ValueError("a scheduled workspace is still present in the staged backup")
    clock = point.stat()
    os.utime(candidate, ns=(clock.st_atime_ns, clock.st_mtime_ns))
    sync_point(candidate)
    exchange(point, candidate)
    shutil.rmtree(private_dir)
    verified[point.name] = point_digest(updated)
    return True


def points(root):
    inventory = sorted((root / "daily").iterdir())
    if len(inventory) > 90 or any(not UTC_POINT.fullmatch(item.name) for item in inventory):
        raise ValueError("unexpected recovery-point inventory")
    return inventory


def capture(args, state_path, stage):
    incoming = stage / "capture"
    subprocess.run(
        [str(args.legacy_backup_script)], check=True, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, timeout=180,
        env={**os.environ, "BACKUP_ROOT": str(incoming), "DB_NAME": "adsecute_prod"},
    )
    [new_point] = points(incoming)
    # Read again after the dump. The lock lets any in-flight final restore
    # commit before we decide if its deletion was canceled.
    state = collect(args.legacy_retired_ids, state_path)
    scrub(new_point, set(state["due"]), args.projector, stage, state["verified"])
    destination = args.backup_root / "daily" / new_point.name
    if destination.exists():
        raise ValueError("recovery point already exists")
    sync_point(new_point)
    os.rename(new_point, destination)
    sync_directory(new_point.parent)
    sync_directory(destination.parent)
    link = stage / "latest"
    link.symlink_to(destination)
    os.replace(link, args.backup_root / "latest")
    sync_directory(args.backup_root)
    return state, destination.name


def prepare_restore(args, state_path):
    if not args.point or not UTC_POINT.fullmatch(args.point) or not args.pending_sql:
        raise ValueError("a recovery-point name and pending SQL path are required")
    point = args.backup_root / "daily" / args.point
    verify_point(point)
    if not state_path.is_file():
        raise ValueError("the established recovery-source state is missing")
    # A cached observation may miss a newly hidden or restored business.
    # Reconcile with the established source before a point can be promoted.
    state = collect(None, state_path)
    now = datetime.now(timezone.utc)
    due = set(state["due"])
    pending = []
    for item in state["pending"]:
        if datetime.fromisoformat(item["due_at"]) <= now:
            due.add(identify(item["id"]))
        else:
            pending.append(item)
    if matching_ids(point, due):
        raise ValueError("recovery point contains expired business data")
    if args.pending_sql.exists():
        raise ValueError("pending SQL file already exists")
    payload = json.dumps(pending, separators=(",", ":")).encode().hex()
    owner_write(args.pending_sql, f"""
BEGIN;
CREATE TEMP TABLE adsecute_restore_pending ON COMMIT DROP AS
SELECT * FROM jsonb_to_recordset(convert_from(decode('{payload}', 'hex'), 'UTF8')::jsonb)
  AS p(id uuid, hidden_at timestamptz, due_at timestamptz);
DO $$
BEGIN
  IF current_database() = 'adsecute_prod' THEN
    RAISE EXCEPTION 'business removal state must be applied in recovery';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_temp.adsecute_restore_pending p JOIN public.businesses b ON b.id = p.id
             WHERE p.due_at <= clock_timestamp()) THEN
    RAISE EXCEPTION 'business removal expired after recovery preflight';
  END IF;
END $$;
INSERT INTO public.business_deletion_jobs (business_ref_id, attempt_id, status, hidden_at, restore_until_at)
SELECT b.id, gen_random_uuid(), 'queued', p.hidden_at, p.due_at
  FROM pg_temp.adsecute_restore_pending p JOIN public.businesses b ON b.id = p.id;
COMMIT;
""")
    print(json.dumps({"point": args.point, "expiry_check": "passed", "pending_state_exported": True}))
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("scrub", "capture", "check", "prepare-restore"))
    parser.add_argument("--backup-root", type=Path, default=Path("/var/backups/adsecute-postgres"))
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/adsecute/core-backup-erasure"))
    parser.add_argument("--projector", type=Path, default=Path("/usr/local/libexec/adsecute-core-tenant-project"))
    parser.add_argument("--legacy-backup-script", type=Path,
                        default=Path("/usr/local/libexec/adsecute-db-core-backup-legacy"))
    parser.add_argument("--legacy-retired-ids", type=Path)
    parser.add_argument("--point")
    parser.add_argument("--pending-sql", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    args.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    state_path = args.state_dir / "state.json"
    (args.backup_root / "daily").mkdir(mode=0o700, parents=True, exist_ok=True)
    with (args.state_dir / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.operation == "prepare-restore":
            return prepare_restore(args, state_path)
        if args.operation != "check":
            for stale in args.backup_root.glob(".core-erasure-*"):
                if stale.is_dir() and not stale.is_symlink():
                    # An interrupted exchange can leave the original here. Check
                    # the current point before removing any private staged copy.
                    for candidate in stale.glob("exchange-*/*"):
                        current = args.backup_root / "daily" / candidate.name
                        if current.exists():
                            verify_point(current)
                    shutil.rmtree(stale)
        state = collect(args.legacy_retired_ids, state_path)
        due = set(state["due"])
        existing = points(args.backup_root)
        if args.operation == "check":
            checks = [bool(verify_point(point)) and bool(matching_ids(point, due)) for point in existing]
            print(json.dumps({"points": len(existing), "points_with_due_data": sum(checks)}))
            return 1 if any(checks) else 0
        stage = Path(tempfile.mkdtemp(prefix=".core-erasure-", dir=args.backup_root))
        remove_stage = True
        try:
            verified = state["verified"]
            changed = sum(scrub(point, due, args.projector, stage, verified) for point in existing)
            owner_write(state_path, json.dumps(state, separators=(",", ":")) + "\n")
            if args.operation == "capture":
                state, _ = capture(args, state_path, stage)
                due = set(state["due"])
                verified = state["verified"]
                changed += sum(scrub(point, due, args.projector, stage, verified) for point in existing)
                cutoff = time.time() - 15 * 86_400
                for point in existing:
                    if point.stat().st_mtime < cutoff:
                        shutil.rmtree(point)
                sync_directory(args.backup_root / "daily")
            names = {point.name for point in points(args.backup_root)}
            state["verified"] = {name: value for name, value in verified.items() if name in names}
            owner_write(state_path, json.dumps(state, separators=(",", ":")) + "\n")
        except SwapDurabilityError:
            remove_stage = False
            raise
        finally:
            if remove_stage:
                shutil.rmtree(stage)
        print(json.dumps({"points_checked": len(existing), "points_sanitized": changed,
                          "pending_removals": len(state["pending"])}))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise SystemExit(f"core backup erasure did not complete: {type(error).__name__}") from None
