"""Exercise the local SSHSIG format with disposable synthetic keys."""
import base64
from copy import deepcopy
from dataclasses import replace
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import recovery_pair_record as record

ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}


def digest(raw):
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def encode(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("ascii")


def role(name):
    def fact(field):
        return digest(f"{name} {field}".encode())

    return {
        "repository": record.REPOSITORIES[name], "root": fact("manifest"), "manifest": fact("manifest"),
        "config": fact("config"), "layers": [fact("layer")], "diffIds": [fact("diff")],
        "bytes": "1200", "unpackedBytes": "1800",
    }


class SignedRecordTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = TemporaryDirectory(prefix="fixture-recovery-signer-", dir="/tmp")
        cls.addClassCleanup(directory.cleanup)
        cls.key = Path(directory.name) / "synthetic"
        cls.other_key = Path(directory.name) / "other"
        for key in (cls.key, cls.other_key):
            subprocess.run([record.SSH_KEYGEN, "-q", "-t", "ed25519", "-N", "", "-f", str(key)],
                           capture_output=True, env=ENV, check=True, timeout=10)
        cls.document = {
            "schema": record.SCHEMA, "kind": "built-pair",
            "source": {"commit": record.CANDIDATE, "tree": record.TREE, "parent": record.PRIOR},
            "build": {"workflow": record.WORKFLOW, "workflowCommit": "a" * 40, "run": "1834",
                      "attempt": "2", "nonce": "b" * 64, "base": digest(b"synthetic base")},
            "roles": {"web": role("web"), "worker": role("worker")},
        }
        cls.raw = encode(cls.document)
        cls.pins = record.InspectionPins(cls.public_key(cls.key), "a" * 40, "1834", "2",
                                         digest(b"synthetic base"), digest(cls.raw))
        cls.signature = cls.sign(cls.raw)

    @staticmethod
    def public_key(key):
        kind, encoded, *_ = key.with_suffix(".pub").read_text(encoding="ascii").split()
        return f"{kind} {encoded}"

    @classmethod
    def sign(cls, raw, *, key=None, namespace=record.NAMESPACE):
        return subprocess.run(
            [record.SSH_KEYGEN, "-Y", "sign", "-f", str(key or cls.key), "-n", namespace, "-"],
            input=raw, capture_output=True, env=ENV, check=True, timeout=10,
        ).stdout

    def test_valid_signature_inspects_exact_immutable_metadata(self):
        seen = record.inspect_candidate_record(self.raw, self.signature, self.pins)
        self.assertEqual(seen, record.CandidateRecordInspection(
            digest(self.raw), self.document["roles"]["web"]["manifest"], self.document["roles"]["worker"]["manifest"]))

    def test_defaults_and_each_partial_pin_fail_before_verifier(self):
        for pins in [record.InspectionPins(), *[
            replace(self.pins, **{field: ""}) for field in self.pins.__dataclass_fields__
        ]]:
            with self.subTest(pins_configured=bool(pins.public_key)):
                with patch.object(record, "verify_signature") as verify:
                    with self.assertRaisesRegex(record.Hold, "inspection_pins_unconfigured"):
                        record.inspect_candidate_record(self.raw, self.signature, pins)
                    verify.assert_not_called()

    def test_signer_format_refuses_options_and_malformed_bytes(self):
        for key in (self.pins.public_key + "\n", "permit=" + self.pins.public_key,
                    self.pins.public_key.replace("ssh-ed25519", "ssh-rsa"), "ssh-ed25519 " + "A" * 68):
            with self.subTest(key_shape=key[:12]), self.assertRaisesRegex(record.Hold, "signer_key_invalid"):
                record.inspect_candidate_record(self.raw, self.signature, replace(self.pins, public_key=key))

    def test_wrong_signer_and_namespace_and_signature_are_refused(self):
        for signature in (self.sign(self.raw, key=self.other_key),
                          self.sign(self.raw, namespace="other-purpose"), self.sign(self.raw + b"\n")):
            with self.subTest(signature_length=len(signature)), self.assertRaisesRegex(record.Hold, "signature_refused"):
                record.inspect_candidate_record(self.raw, signature, self.pins)

    def test_missing_and_oversize_signature_refused(self):
        for signature in (b"", b"bad", b"-----BEGIN SSH SIGNATURE-----\n" + b"z" * 4096):
            with self.subTest(length=len(signature)), self.assertRaisesRegex(record.Hold, "signature_input_invalid"):
                record.inspect_candidate_record(self.raw, signature, self.pins)

    def test_signature_wrapper_refuses_versions_and_extra_bytes(self):
        lines = self.signature.split(b"\n")
        blob = base64.b64decode(b"".join(lines[1:-2]))

        def wrap(data):
            return lines[0] + b"\n" + base64.b64encode(data) + b"\n" + lines[-2] + b"\n"

        # Line wrapping does not determine the identity of the signed record.
        self.assertEqual(record.inspect_candidate_record(self.raw, wrap(blob), self.pins).record_digest,
                         digest(self.raw))
        cases = {
            "version zero": wrap(blob[:6] + b"\0\0\0\0" + blob[10:]),
            "version two": wrap(blob[:6] + b"\0\0\0\2" + blob[10:]),
            "text after footer": self.signature + b"trailing text\n",
            "second armor": self.signature + self.signature,
            "missing footer": b"\n".join(lines[:-2]) + b"\n",
            "text before header": b"header text\n" + self.signature,
            "blank base64 row": b"\n".join([lines[0], b"", *lines[1:]]),
            "invalid base64": b"\n".join([lines[0], b"!not-base64", *lines[-2:]]),
            "excess base64 padding": b"\n".join([lines[0], b"".join(lines[1:-2]) + b"=", *lines[-2:]]),
            "bytes after binary packet": wrap(blob + b"trailing"),
            "truncated binary packet": wrap(blob[:-1]),
            "invalid binary field length": wrap(blob[:10] + b"\xff" * 4 + blob[14:]),
        }
        for name, wrapper in cases.items():
            with self.subTest(name=name), patch.object(record.tempfile, "TemporaryDirectory") as temp:
                with self.assertRaisesRegex(record.Hold, "^signature_input_invalid$"):
                    record.inspect_candidate_record(self.raw, wrapper, self.pins)
                temp.assert_not_called()

    def test_verification_filesystem_faults_fail_closed(self):
        def inspect():
            return record.inspect_candidate_record(self.raw, self.signature, self.pins)

        with patch.object(record.tempfile, "TemporaryDirectory", side_effect=PermissionError("/synthetic/blocked")), \
                patch.object(record.subprocess, "run") as run:
            with self.assertRaisesRegex(record.Hold, "^signature_verifier_unavailable$") as failure:
                inspect()
            self.assertTrue(failure.exception.__suppress_context__)
            run.assert_not_called()

        original_temp = record.tempfile.TemporaryDirectory
        for method in ("write_text", "write_bytes"):
            with self.subTest(method=method), original_temp() as root:
                def within_root(**_):
                    return original_temp(dir=root)

                with patch.object(record.tempfile, "TemporaryDirectory", side_effect=within_root), \
                        patch.object(record.Path, method, side_effect=PermissionError("/synthetic/blocked")), \
                        patch.object(record.subprocess, "run") as run:
                    with self.assertRaisesRegex(record.Hold, "^signature_verifier_unavailable$"):
                        inspect()
                    run.assert_not_called()
                self.assertEqual(list(Path(root).iterdir()), [])

        class CleanupFailure:
            def __enter__(self):
                self.temp = original_temp()
                return self.temp.name

            def __exit__(self, *_):
                self.temp.cleanup()
                raise OSError("/synthetic/cleanup")

        with patch.object(record.tempfile, "TemporaryDirectory", return_value=CleanupFailure()):
            with self.assertRaisesRegex(record.Hold, "^signature_verifier_unavailable$"):
                inspect()

    def test_verifier_execution_faults_are_explicit_holds(self):
        for error in (PermissionError("/synthetic/blocked"), subprocess.TimeoutExpired("synthetic", 5)):
            with self.subTest(error=type(error)), patch.object(record.subprocess, "run", side_effect=error):
                with self.assertRaisesRegex(record.Hold, "^signature_verifier_unavailable$"):
                    record.inspect_candidate_record(self.raw, self.signature, self.pins)

    def test_strict_json_refuses_noncanonical_and_ambiguous_bytes(self):
        cases = (
            (self.raw + b"\n", "record_not_canonical"),
            (b"{ " + self.raw[1:], "record_not_canonical"),
            (b'{"kind":"built-pair",' + self.raw[1:], "record_duplicate_key"),
            (self.raw.replace(b'"attempt":"2"', b'"attempt":2'), "record_number_invalid"),
            (self.raw.replace(b'"attempt":"2"', b'"attempt":NaN'), "record_number_invalid"),
            (self.raw + b"\xff", "record_json_invalid"),
            (b"", "record_size_invalid"),
            (b"x" * 262145, "record_size_invalid"),
        )
        for raw, error in cases:
            with self.subTest(error=error), self.assertRaisesRegex(record.Hold, error):
                record.inspect_candidate_record(raw, self.signature, replace(self.pins, record_digest=digest(raw)))

    def test_signed_but_wrong_build_source_and_role_are_refused(self):
        for section, field, value, error in (
            ("source", "commit", record.PRIOR, "record_source_mismatch"),
            ("source", "tree", "f" * 40, "record_source_mismatch"),
            ("source", "parent", "f" * 40, "record_source_mismatch"),
            ("build", "workflow", ".github/workflows/worker-linux-qualification.yml", "record_build_pin_mismatch"),
            ("build", "workflowCommit", "d" * 40, "record_build_pin_mismatch"),
            ("build", "run", "1835", "record_build_pin_mismatch"),
            ("build", "attempt", "3", "record_build_pin_mismatch"),
            ("build", "base", digest(b"other base"), "record_build_pin_mismatch"),
            ("roles", "worker", self.document["roles"]["web"], "record_role_repository_mismatch"),
        ):
            document = deepcopy(self.document)
            document[section][field] = value
            raw = encode(document)
            with self.subTest(field=field), self.assertRaisesRegex(record.Hold, error):
                record.inspect_candidate_record(raw, self.sign(raw), replace(self.pins, record_digest=digest(raw)))

    def test_signed_record_rejects_wrong_schema_and_shared_root(self):
        wrong_schema = {**self.document, "schema": "adsecute.recovery-pair.v2"}
        shared_root = deepcopy(self.document)
        shared_root["roles"]["worker"]["root"] = shared_root["roles"]["web"]["root"]
        shared_root["roles"]["worker"]["manifest"] = shared_root["roles"]["web"]["manifest"]
        self.assertNotEqual(shared_root["roles"]["worker"]["config"], shared_root["roles"]["web"]["config"])
        for document, error in ((wrong_schema, "record_kind_invalid"), (shared_root, "record_roles_share_image")):
            raw = encode(document)
            with self.subTest(error=error), self.assertRaisesRegex(record.Hold, error):
                record.inspect_candidate_record(raw, self.sign(raw), replace(self.pins, record_digest=digest(raw)))

    def test_signed_record_with_matching_malformed_pins_is_refused(self):
        for pin, field, value in (
            ("workflow_commit", "workflowCommit", "b" * 39),
            ("run", "run", "001"),
            ("attempt", "attempt", "0"),
            ("base", "base", "sha256:not-a-digest"),
        ):
            document = deepcopy(self.document)
            document["build"][field] = value
            raw = encode(document)
            pins = replace(self.pins, record_digest=digest(raw), **{pin: value})
            with self.subTest(pin=pin), self.assertRaisesRegex(record.Hold, "inspection_pins_invalid"):
                record.inspect_candidate_record(raw, self.sign(raw), pins)

    def test_scope_metadata_and_role_shape_refusals(self):
        cases = [
            (("kind",), "observed-pair", "record_kind_invalid"),
            (("build", "builder"), digest(b"unbound"), "record_fields_invalid"),
            (("build", "nonce"), "", "record_build_nonce_invalid"),
            (("roles", "worker", "root"), digest(b"index"), "record_role_descriptor_invalid"),
            (("roles", "worker", "config"), self.document["roles"]["web"]["config"], "record_roles_share_image"),
            (("roles", "worker", "diffIds"), [], "record_role_layers_invalid"),
            (("roles", "worker", "layers"), ["latest"], "record_role_layers_invalid"),
            (("roles", "worker", "layers"), [digest(b"layer")] * 129, "record_role_layers_invalid"),
            (("roles", "worker", "bytes"), "01200", "record_role_size_invalid"),
            (("roles", "worker", "unpackedBytes"), True, "record_role_size_invalid"),
        ]
        for path, value, error in cases:
            document = deepcopy(self.document)
            target = document
            for key in path[:-1]:
                target = target[key]
            target[path[-1]] = value
            raw = encode(document)
            with self.subTest(path=path), self.assertRaisesRegex(record.Hold, error):
                record.inspect_candidate_record(raw, self.signature, replace(self.pins, record_digest=digest(raw)))

    def test_qualification_workflows_and_runs_cannot_issue_record(self):
        for change in ([{"workflow_commit": sha} for sha in record.QUALIFICATION_WORKFLOWS] +
                       [{"run": run} for run in record.QUALIFICATION_RUNS]):
            with self.subTest(change=change), self.assertRaisesRegex(record.Hold, "qualification_run_cannot_issue_record"):
                record.inspect_candidate_record(self.raw, self.signature, replace(self.pins, **change))

    def test_independently_pinned_record_digest(self):
        with self.assertRaisesRegex(record.Hold, "record_digest_pin_mismatch"):
            record.inspect_candidate_record(self.raw, self.signature, replace(self.pins, record_digest=digest(b"other record")))

    def test_entrypoint_holds_without_reading_a_record(self):
        result = subprocess.run([sys.executable, "-B", record.__file__, "unused"], capture_output=True, env=ENV, timeout=5)
        self.assertEqual((result.returncode, result.stdout), (78, b"hold_signed_record_inspection_only\n"))


if __name__ == "__main__":
    unittest.main()
