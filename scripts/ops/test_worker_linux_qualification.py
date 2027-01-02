"""Local contract checks. These never invoke Docker, Actions or a registry."""
from copy import deepcopy
from pathlib import Path
import hashlib
import importlib.util
import json
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location("qualification", Path(__file__).with_name("worker_linux_qualification.py"))
QUAL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(QUAL)
ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/worker-linux-qualification.yml"
JOB = "owned-linux-qualification"
CHECKOUT = "actions/checkout@11d5960a326750d5838078e36cf38b85af677262"
EXPECTED_GATE = ("github.event_name == 'push' && github.repository == 'emrahbilaloglu-ui/OmniAds' && "
                 "github.ref == 'refs/heads/codex/worker-linux-qualification-run-0d69cdb3' && "
                 "github.event.ref == github.ref && github.sha != '' && github.event.after == github.sha && "
                 "github.workflow_sha == github.sha && toJSON(github.event.created) == 'true' && "
                 "toJSON(github.event.deleted) == 'false' && toJSON(github.event.forced) == 'false' && "
                 "github.event.before == '0000000000000000000000000000000000000000' && "
                 "github.run_attempt == '1'")
SHA = "f" * 40
ENV = {
    "GITHUB_EVENT_NAME": "push", "GITHUB_REF": QUAL.RUN_REF, "GITHUB_SHA": SHA,
    "GITHUB_WORKFLOW_SHA": SHA, "GITHUB_REPOSITORY": QUAL.REPOSITORY,
    "GITHUB_RUN_ATTEMPT": "1", "RUNNER_ENVIRONMENT": "github-hosted",
}
EVENT = {"after": SHA, "before": "0" * 40, "ref": QUAL.RUN_REF, "created": True,
         "deleted": False, "forced": False, "repository": {"full_name": QUAL.REPOSITORY}}


def contract(workflow):
    return workflow == {
        "name": "Recovery worker Linux qualification",
        "on": {"push": {"branches": ["codex/worker-linux-qualification-run-0d69cdb3"]}},
        "permissions": {"contents": "read"},
        "concurrency": {"group": "worker-linux-qualification-0d69cdb3", "cancel-in-progress": False},
        "jobs": {JOB: {
            "if": EXPECTED_GATE, "runs-on": "ubuntu-24.04", "timeout-minutes": 42,
            "steps": [
                {"name": "Checkout the reviewed qualification source", "uses": CHECKOUT,
                 "with": {"ref": "${{ github.workflow_sha }}", "persist-credentials": False, "fetch-depth": 0}},
                {"name": "Verify source, then qualify disposable Linux runtime", "shell": "bash",
                 "run": "set -euo pipefail\npython3 -I scripts/ops/worker_linux_qualification.py"},
            ],
        }},
    }


class ContractTests(unittest.TestCase):
    def test_exact_workflow_authority(self):
        self.assertTrue(contract(QUAL.unique_json(WORKFLOW.read_bytes())))

    def test_twenty_workflow_mutations_refused(self):
        change = (
            (("on", "push", "branches"), ["main"]),
            (("on", "workflow_dispatch"), {}),
            (("on", "pull_request"), {}),
            (("permissions", "packages"), "write"),
            (("permissions", "contents"), "write"),
            (("concurrency", "cancel-in-progress"), True),
            (("jobs", "publish"), {}),
            (("jobs", JOB, "if"), EXPECTED_GATE.replace("github.event.created", "github.event.deleted")),
            (("jobs", JOB, "if"), "always()"),
            (("jobs", JOB, "runs-on"), "self-hosted"),
            (("jobs", JOB, "environment"), "production"),
            (("jobs", JOB, "permissions"), {"packages": "read"}),
            (("jobs", JOB, "continue-on-error"), True),
            (("jobs", JOB, "steps", 0, "uses"), "actions/checkout@v4"),
            (("jobs", JOB, "steps", 0, "with", "persist-credentials"), True),
            (("jobs", JOB, "steps", 0, "with", "token"), "${{ secrets.UNRELATED }}"),
            (("jobs", JOB, "steps", 0, "with", "ref"), "refs/heads/main"),
            (("jobs", JOB, "steps", 1, "env"), {"GH_TOKEN": "${{ github.token }}"}),
            (("jobs", JOB, "steps", 1, "run"), "docker push local"),
            (("jobs", JOB, "steps", 1, "uses"), "actions/upload-artifact@v4"),
        )
        for keys, value in change:
            with self.subTest(keys=keys, value=value):
                draft = QUAL.unique_json(WORKFLOW.read_bytes())
                target = draft
                for key in keys[:-1]:
                    target = target[key]
                target[keys[-1]] = value
                self.assertFalse(contract(draft))

    def test_event_positive_and_fifteen_mutations(self):
        self.assertEqual(QUAL.require_event(ENV, EVENT), SHA)
        changes = (
            ("env", "GITHUB_EVENT_NAME", "workflow_dispatch"), ("env", "GITHUB_REF", "refs/heads/main"),
            ("env", "GITHUB_SHA", ""), ("env", "GITHUB_WORKFLOW_SHA", "b"*40),
            ("env", "GITHUB_REPOSITORY", "fork/OmniAds"), ("env", "GITHUB_RUN_ATTEMPT", "2"),
            ("env", "RUNNER_ENVIRONMENT", "self-hosted"), ("event", "ref", "refs/pull/1/merge"),
            ("event", "after", "6"*40), ("event", "before", "a"*40),
            ("event", "created", False), ("event", "created", "true"),
            ("event", "forced", True), ("event", "deleted", True), ("event", "repository", {}),
        )
        for target, key, value in changes:
            with self.subTest(key=key, value=value):
                env, event = deepcopy(ENV), deepcopy(EVENT)
                (env if target == "env" else event)[key] = value
                with self.assertRaises(QUAL.Hold):
                    QUAL.require_event(env, event)

    def test_duplicate_json_disallowed(self):
        with self.assertRaises(QUAL.Hold):
            QUAL.unique_json('{"permissions":{},"permissions":{"packages":"write"}}')

    def test_runtime_source_pins(self):
        def git(*args):
            return subprocess.check_output(["git", "-C", str(ROOT), *args])

        self.assertEqual(git("rev-parse", QUAL.SOURCE + "^{tree}").decode().strip(), QUAL.SOURCE_TREE)
        self.assertEqual(git("show", "-s", "--format=%P", QUAL.SOURCE).decode().strip(), QUAL.PRIOR)
        self.assertEqual(git("rev-parse", QUAL.PRIOR + "^{tree}").decode().strip(), QUAL.PRIOR_TREE)
        source_diff = git("-c", "core.quotePath=false", "diff", "--no-renames", "--no-abbrev",
                          "--raw", QUAL.PRIOR, QUAL.SOURCE)
        self.assertEqual(hashlib.sha256(source_diff).hexdigest(), QUAL.SOURCE_DIFF)

    def test_source_archive_filter_counterexamples(self):
        paths = [("100644", "blob", name) for name in ("Dockerfile", ".dockerignore", "package.json", "package-lock.json")]
        self.assertEqual(QUAL.build_context_paths(paths + [("100644", "blob", ".env.production.example")]),
                         [path[2] for path in paths])
        for mode, kind, path in (
            ("120000", "blob", "link"), ("160000", "commit", "submodule"),
            ("100644", "blob", "../escape"), ("100644", "blob", "/tmp/escape"),
            ("100644", "blob", "app/.env.production"), ("100644", "blob", "app/private/values"),
            ("100644", "blob", "app/.npmrc"), ("100644", "blob", "app/credentials/value"),
            ("100644", "blob", "app/.git/config"), ("100644", "blob", "app/secret.pem"),
        ):
            with self.subTest(path=path), self.assertRaises(QUAL.Hold):
                QUAL.build_context_paths(paths + [(mode, kind, path)])

    def test_real_local_export_under_pinned_archive(self):
        with tempfile.TemporaryDirectory(prefix="worker-source-test-") as name:
            fixture = QUAL.Fixture(ROOT, Path(name))
            before = {child.name for child in Path(name).iterdir()}
            context = fixture.export()
            self.assertIn("build-context", {child.name for child in Path(name).iterdir()} - before)
            self.assertEqual((context / "Dockerfile").read_bytes(), fixture.git("show", QUAL.SOURCE + ":Dockerfile"))
            self.assertFalse((context / ".git").exists())
            self.assertFalse((context / ".github").exists())
            self.assertFalse((context / ".env.production.example").exists())
            self.assertFalse((context / "node_modules").exists())

    def test_fixed_image_args_and_socket_only_runtime_plan(self):
        iid = "sha256:" + "a" * 64
        cid = "b" * 64
        with tempfile.TemporaryDirectory(prefix="worker-command-test-") as name:
            fixture = QUAL.Fixture(ROOT, Path(name))
            private_volume = fixture.name + "-socket"
            fixture.volumes = [private_volume]
            output = subprocess.CompletedProcess([], 0, stdout=cid.encode(), stderr=b"")
            with patch.object(fixture, "docker", return_value=output) as docker,                     patch.object(fixture, "inspect", side_effect=[fixture.token, iid]),                     patch.object(fixture, "verify_topology") as topology:
                volumes = [(private_volume, QUAL.SOCKET, False)]
                result = fixture.create("worker", iid, {"META_LAUNCHPAD_EXECUTION": "false"}, volumes, [])
            self.assertEqual(result, cid)
            self.assertEqual(docker.call_args.args, (
                "create", "--name", fixture.name + "-worker", "--label", fixture.labels,
                "--network", "none", "--pull", "never", "--restart", "no", "--security-opt",
                "no-new-privileges", "--cap-drop", "ALL", "--user", f"{QUAL.os.getuid()}:{QUAL.os.getgid()}",
                "--mount", f"type=volume,src={private_volume},dst={QUAL.SOCKET},readonly",
                "--env", "META_LAUNCHPAD_EXECUTION=false", iid))
            topology.assert_called_once_with(cid, volumes)
            with self.assertRaises(QUAL.Hold):
                fixture.create("foreign", iid, {}, [("shared", QUAL.SOCKET, True)], [])
            with self.assertRaises(QUAL.Hold):
                fixture.create("tag", "external:latest", {}, [], [])
            self.assertNotIn("GH_TOKEN", fixture.env)
            self.assertNotIn("SSH_AUTH_SOCK", fixture.env)

    def test_topology_expected_and_twelve_unsafe_results(self):
        cid = "b" * 64
        host = dict(NetworkMode="none", Privileged=False, PidMode="", PortBindings={}, Binds=None, SecurityOpt=["no-new-privileges"],
                    RestartPolicy={"Name": "no"})
        mount = dict(Type="volume", Name="fixture", Destination=QUAL.SOCKET, RW=False)
        networks = {"none": {}}
        with tempfile.TemporaryDirectory(prefix="worker-topology-test-") as name:
            fixture = QUAL.Fixture(ROOT, Path(name))
            def verify(h, m, n):
                with patch.object(fixture, "inspect", side_effect=[json.dumps(x) for x in (h, m, n)]):
                    fixture.verify_topology(cid, [("fixture", QUAL.SOCKET, False)])
            verify(host, [mount], networks)
            unsafe = [
                ({**host, "NetworkMode": "host"}, [mount], networks),
                ({**host, "Privileged": True}, [mount], networks),
                ({**host, "PidMode": "host"}, [mount], networks),
                ({**host, "Binds": ["/var/run/docker.sock:/var/run/docker.sock"]}, [mount], networks),
                ({**host, "PortBindings": {"1/tcp": []}}, [mount], networks),
                ({**host, "RestartPolicy": {"Name": "always"}}, [mount], networks),
                ({**host, "IpcMode": "host"}, [mount], networks),
                ({**host, "CapAdd": ["NET_ADMIN"]}, [mount], networks),
                ({**host, "Devices": ["/dev/kvm"]}, [mount], networks),
                ({**host, "SecurityOpt": []}, [mount], networks),
                (host, [{**mount, "RW": True}], networks),
                (host, [mount], {"bridge": {}}),
            ]
            for h, m, n in unsafe:
                with self.subTest(h=h, m=m, n=n), self.assertRaises(QUAL.Hold):
                    verify(h, m, n)

    def test_kernel_proc_start_field_preserves_complex_name(self):
        self.assertEqual(QUAL.kernel_start_ticks("100 (process with a ) mark) " + " ".join(
            ["S", *["0"] * 18, "98765", "0"])), 98765)

    def test_write_controls_require_both_meta_and_google_gates(self):
        self.assertEqual(QUAL.WRITE_CONTROLS["META_AUTOMATION_LIVE_WRITES"], "false")
        self.assertEqual(QUAL.WRITE_CONTROLS["META_LAUNCHPAD_EXECUTION"], "false")
        self.assertEqual(QUAL.WRITE_CONTROLS["META_ADS_WRITE_KILL_SWITCH"], "true")
        self.assertEqual(QUAL.WRITE_CONTROLS["GOOGLE_ADS_WRITEBACK_ENABLED"], "false")
        self.assertEqual(QUAL.WRITE_CONTROLS["GOOGLE_ADS_AUTONOMY_OPERATOR_OVERRIDE_ENABLED"], "false")
        self.assertEqual(QUAL.WRITE_CONTROLS["GOOGLE_ADS_AUTONOMY_KILL_SWITCH"], "true")


class StagedPollTests(unittest.TestCase):
    def setUp(self):
        self.clock = 0.0
        self.observation = {"ns_pid": 7, "node": 101, "started": "2026-01-01T00:00:00Z"}
        self.fixture = Mock(spec=QUAL.Fixture)
        self.fixture.wait.side_effect = lambda check, code, seconds: QUAL.Fixture.wait(
            self.fixture, check, code, seconds)
        fake_time = SimpleNamespace(monotonic=lambda: self.clock, sleep=self.advance)
        for target, field, value in (
            (QUAL, "time", fake_time),
            (QUAL, "worker_observation", Mock(return_value=self.observation)),
            (QUAL, "process_values", Mock()),
        ):
            patcher = patch.object(target, field, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def advance(self, seconds):
        self.clock += seconds

    def test_empty_array_then_matching_reporter_retries(self):
        row = {"id": "sync-worker:7:fixture", "build": QUAL.SOURCE, "contract_build": QUAL.SOURCE,
               "boot": "2026-01-01T00:00:01Z"}
        self.fixture.pg_sql.side_effect = [
            SimpleNamespace(stdout=b"[]\n"),
            SimpleNamespace(stdout=json.dumps([row]).encode()),
        ]
        observed, found = QUAL.inspect_staged(self.fixture, "pg", "worker", {})
        self.assertEqual((observed, found), (self.observation, row))
        self.assertEqual(self.fixture.pg_sql.call_count, 2)
        self.assertEqual(self.clock, 0.5)

    def test_all_empty_arrays_hold_at_existing_poll_deadline(self):
        self.fixture.pg_sql.return_value = SimpleNamespace(stdout=b"[]\n")
        with self.assertRaisesRegex(QUAL.Hold, "^staged_worker_heartbeat_missing$"):
            QUAL.inspect_staged(self.fixture, "pg", "worker", {})
        self.assertEqual(self.fixture.pg_sql.call_count, 70)
        self.assertEqual(self.clock, 35.0)

    def test_invalid_reporter_payload_refuses_without_retry(self):
        cases = ((b"\n", json.JSONDecodeError), (b"not-json\n", json.JSONDecodeError),
                 (b"null\n", QUAL.Hold), (b"{}\n", QUAL.Hold), (b"1\n", QUAL.Hold))
        for stdout, error in cases:
            with self.subTest(stdout=stdout):
                self.fixture.pg_sql.reset_mock()
                self.fixture.pg_sql.return_value = SimpleNamespace(stdout=stdout)
                with self.assertRaises(error):
                    QUAL.inspect_staged(self.fixture, "pg", "worker", {})
                self.fixture.pg_sql.assert_called_once()
        self.assertEqual(self.clock, 0.0)


if __name__ == "__main__":
    unittest.main()
