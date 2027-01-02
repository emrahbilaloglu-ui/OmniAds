"""Offline inspection of a signed recovery candidate record."""
from dataclasses import dataclass
import base64
import binascii
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

CANDIDATE = "0d69cdb3e802d9c0ee7248ac35d58db3cf380ce7"
TREE = "9a1539468f98f03c7adcde856cf1831fd2310e97"
PRIOR = "10892d32c1c4efac6a89f1f35906bf756b9e0e84"
WORKFLOW = ".github/workflows/recovery-pair-publish.yml"
SCHEMA = "adsecute.recovery-pair.v1"
SIGNER = "recovery-pair-publisher"
NAMESPACE = "adsecute-recovery-pair"
REPOSITORIES = {role: f"ghcr.io/emrahbilaloglu-ui/omniads-{role}" for role in ("web", "worker")}
QUALIFICATION_WORKFLOWS = frozenset({
    "84fb8b0b94cbb93a7ebac587f86e94ba7f48712f",
    "e47f3f0af8764a61933f52e55822580318d68f38",
})
QUALIFICATION_RUNS = frozenset({"53071623955", "53079676096", "53234596694"})
SSH_KEYGEN = "/usr/bin/ssh-keygen"
DIGEST = r"sha256:[0-9a-f]{64}"
REVISION = r"[0-9a-f]{40}"
DECIMAL = r"[1-9][0-9]{0,15}"
KEY_PREFIX = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20"
ROLE_FIELDS = "repository root manifest config layers diffIds bytes unpackedBytes"


class Hold(ValueError):
    """The supplied record does not meet the offline inspection contract."""


@dataclass(frozen=True)
class InspectionPins:
    # These values come from independent source review and signer custody.
    public_key: str = ""
    workflow_commit: str = ""
    run: str = ""
    attempt: str = ""
    base: str = ""
    record_digest: str = ""


@dataclass(frozen=True)
class CandidateRecordInspection:
    record_digest: str
    web_manifest: str
    worker_manifest: str


def require(condition, reason):
    if not condition:
        raise Hold(reason)


def matches(value, pattern):
    return type(value) is str and re.fullmatch(pattern, value, re.ASCII) is not None


def exact_fields(value, expected):
    require(type(value) is dict and set(value) == set(expected.split()), "record_fields_invalid")
    return value


def strict_record(raw):
    require(type(raw) is bytes and 0 < len(raw) <= 262144, "record_size_invalid")

    def unique(pairs):
        result = dict(pairs)
        require(len(result) == len(pairs), "record_duplicate_key")
        return result

    def reject_number(_):
        raise Hold("record_number_invalid")

    try:
        record = json.loads(raw.decode("ascii"), object_pairs_hook=unique, parse_int=reject_number,
                            parse_float=reject_number, parse_constant=reject_number)
        canonical = json.dumps(record, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("ascii")
    except Hold:
        raise
    except (ValueError, RecursionError) as error:
        raise Hold("record_json_invalid") from error
    require(canonical == raw, "record_not_canonical")
    return exact_fields(record, "schema kind source build roles")


def checked_public_key(value):
    require(matches(value, r"ssh-ed25519 [A-Za-z0-9+/]{68}"), "signer_key_invalid")
    try:
        blob = base64.b64decode(value.split(" ", 1)[1], validate=True)
    except binascii.Error as error:
        raise Hold("signer_key_invalid") from error
    require(len(blob) == len(KEY_PREFIX) + 32 and blob.startswith(KEY_PREFIX), "signer_key_invalid")
    return value


def check_signature_envelope(signature):
    """Check the bounded SSHSIG v1 container before calling OpenSSH."""
    require(type(signature) is bytes and 0 < len(signature) <= 4096, "signature_input_invalid")
    lines = signature.split(b"\n")
    body = lines[1:-2]
    require(lines[0] == b"-----BEGIN SSH SIGNATURE-----" and
            lines[-2:] == [b"-----END SSH SIGNATURE-----", b""] and
            body and all(body), "signature_input_invalid")
    encoded = b"".join(body)
    try:
        blob = base64.b64decode(encoded, validate=True)
    except binascii.Error:
        raise Hold("signature_input_invalid") from None
    header = b"SSHSIG\x00\x00\x00\x01"
    require(base64.b64encode(blob) == encoded and blob.startswith(header), "signature_input_invalid")

    # Five SSH strings follow the version. OpenSSH verifies the opaque fields.
    offset = len(header)
    for field in ("public key", "namespace", "reserved", "hash algorithm", "signature"):
        require(len(blob) - offset >= 4, "signature_input_invalid")
        length = int.from_bytes(blob[offset:offset + 4], "big")
        offset += 4
        require(length <= len(blob) - offset and ((length == 0) == (field == "reserved")),
                "signature_input_invalid")
        offset += length
    require(offset == len(blob), "signature_input_invalid")


def verify_signature(raw, signature, public_key):
    check_signature_envelope(signature)
    try:
        with tempfile.TemporaryDirectory(prefix="recovery-record-inspection-", dir="/tmp") as directory:
            folder = Path(directory)
            allowed = folder / "allowed"
            envelope = folder / "signature"
            allowed.write_text(f'{SIGNER} namespaces="{NAMESPACE}" {public_key}\n', encoding="ascii")
            envelope.write_bytes(signature)
            result = subprocess.run(
                [SSH_KEYGEN, "-Y", "verify", "-f", str(allowed), "-I", SIGNER, "-n", NAMESPACE, "-s", str(envelope)],
                input=raw, capture_output=True, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
                timeout=5, check=False,
            )
    except (OSError, subprocess.TimeoutExpired):
        raise Hold("signature_verifier_unavailable") from None
    require(result.returncode == 0, "signature_refused")


def validate_role(role, value):
    item = exact_fields(value, ROLE_FIELDS)
    require(item["repository"] == REPOSITORIES[role], "record_role_repository_mismatch")
    require(all(matches(item[field], DIGEST) for field in ("root", "manifest", "config")) and
            item["root"] == item["manifest"], "record_role_descriptor_invalid")
    layers, diff_ids = item["layers"], item["diffIds"]
    require(type(layers) is list and type(diff_ids) is list and 1 <= len(layers) == len(diff_ids) <= 128 and
            all(matches(entry, DIGEST) for entry in layers + diff_ids), "record_role_layers_invalid")
    require(matches(item["bytes"], DECIMAL) and matches(item["unpackedBytes"], DECIMAL),
            "record_role_size_invalid")
    return item


def inspect_candidate_record(raw, signature, pins=InspectionPins()):
    """Verify signed metadata against explicit pins and return an inspection."""
    require(type(pins) is InspectionPins and all((
        pins.public_key, pins.workflow_commit, pins.run, pins.attempt, pins.base, pins.record_digest,
    )), "inspection_pins_unconfigured")
    public_key = checked_public_key(pins.public_key)
    require(matches(pins.workflow_commit, REVISION) and matches(pins.run, DECIMAL) and
            matches(pins.attempt, DECIMAL) and matches(pins.base, DIGEST) and
            matches(pins.record_digest, DIGEST), "inspection_pins_invalid")
    require(pins.workflow_commit not in QUALIFICATION_WORKFLOWS and pins.run not in QUALIFICATION_RUNS,
            "qualification_run_cannot_issue_record")

    record = strict_record(raw)
    require(record["schema"] == SCHEMA and record["kind"] == "built-pair", "record_kind_invalid")
    require(record["source"] == {"commit": CANDIDATE, "tree": TREE, "parent": PRIOR},
            "record_source_mismatch")
    build = exact_fields(record["build"], "workflow workflowCommit run attempt nonce base")
    require(matches(build["nonce"], r"[0-9a-f]{64}"), "record_build_nonce_invalid")
    require((build["workflow"], build["workflowCommit"], build["run"], build["attempt"], build["base"]) ==
            (WORKFLOW, pins.workflow_commit, pins.run, pins.attempt, pins.base), "record_build_pin_mismatch")
    roles = exact_fields(record["roles"], "web worker")
    web = validate_role("web", roles["web"])
    worker = validate_role("worker", roles["worker"])
    require(web["root"] != worker["root"] and web["config"] != worker["config"], "record_roles_share_image")
    actual_digest = "sha256:" + hashlib.sha256(raw).hexdigest()
    require(actual_digest == pins.record_digest, "record_digest_pin_mismatch")
    verify_signature(raw, signature, public_key)
    return CandidateRecordInspection(actual_digest, web["manifest"], worker["manifest"])


if __name__ == "__main__":
    print("hold_signed_record_inspection_only")
    raise SystemExit(78)
