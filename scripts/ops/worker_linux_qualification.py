"""Qualification-only worker fixture for the reviewed disposable push workflow."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import secrets
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime

REPOSITORY = "emrahbilaloglu-ui/OmniAds"
RUN_REF = "refs/heads/codex/worker-linux-qualification-run-0d69cdb3"
CONTROL_PARENT = "d98621d2bf48b0c6c98cfdb9db798fe4f1139871"
SOURCE = "0d69cdb3e802d9c0ee7248ac35d58db3cf380ce7"
SOURCE_TREE = "9a1539468f98f03c7adcde856cf1831fd2310e97"
PRIOR = "10892d32c1c4efac6a89f1f35906bf756b9e0e84"
PRIOR_TREE = "455e4e3578d7096783ee993b88d699bfdb0195db"
SOURCE_DIFF = "d379b664bf40624dde82051639cfb658beb4c385507548b9e112d2cc196a813a"
POSTGRES = "docker.io/library/postgres@sha256:1a66d744c1b459e13b05a8fca341da84cb63383e99ce262210efee5a319d4551"
SOCKET = "/var/run/postgresql"
DATABASE = "worker_qualification"
DB_URL = "postgresql://postgres@localhost/worker_qualification?host=%2Fvar%2Frun%2Fpostgresql&sslmode=disable"
PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
WORKER_COMMAND = ["node", "--import", "tsx", "scripts/sync-worker.ts"]
WRITE_CONTROLS = {
    "META_AUTOMATION_LIVE_WRITES": "false",
    "META_LAUNCHPAD_EXECUTION": "false",
    "META_ADS_WRITE_KILL_SWITCH": "true",
    "META_GUARDED_EXECUTION_ENABLED": "0",
    "ZERO_BASE_MUTATION_UI_ENABLED": "false",
    "GOOGLE_ADS_WRITEBACK_ENABLED": "false",
    "GOOGLE_ADS_WRITEBACK_PILOT_ENABLED": "false",
    "GOOGLE_ADS_SEMI_AUTONOMOUS_BUNDLES_ENABLED": "false",
    "GOOGLE_ADS_CONTROLLED_AUTONOMY_ENABLED": "false",
    "GOOGLE_ADS_AUTONOMY_OPERATOR_OVERRIDE_ENABLED": "false",
    "GOOGLE_ADS_AUTONOMY_KILL_SWITCH": "true",
    "GOOGLE_ADS_MANUAL_APPROVAL_REQUIRED": "true",
}
STAGED = {
    "DATABASE_URL": DB_URL, "DATABASE_URL_UNPOOLED": DB_URL, "DB_SSL_MODE": "disable",
    "INTEGRATION_TOKEN_ENCRYPTION_KEY": "owned-fixture-only-placeholder",
    "META_AUTHORITATIVE_FINALIZATION_V2": "0", "META_RETENTION_EXECUTION_ENABLED": "0",
    "SYNC_DEPLOY_GATE_MODE": "measure_only", "SYNC_RELEASE_GATE_MODE": "measure_only",
    "ADSECUTE_SYNC_GLOBAL_ENABLED": "disabled", "ADSECUTE_SYNC_LANE_ASSIGNMENT_MUTATION_ENABLED": "disabled",
    "SYNC_WORKER_STAGING_IDLE": "1", "HOME": "/tmp", "NPM_CONFIG_UPDATE_NOTIFIER": "false",
}


class Hold(RuntimeError):
    """A fixed diagnostic code without process output, data or credentials."""


def require(condition, code):
    if not condition:
        raise Hold(code)


def unique_json(value):
    def pairs(items):
        result = {}
        for key, item in items:
            require(key not in result, "duplicate_json_key")
            result[key] = item
        return result

    return json.loads(value, object_pairs_hook=pairs)


def require_event(env, event):
    sha = env.get("GITHUB_SHA", "")
    require(re.fullmatch(r"[a-f0-9]{40}", sha) and env.get("GITHUB_WORKFLOW_SHA") == sha,
            "workflow_sha_mismatch")
    require(all(env.get(name) == value for name, value in {
        "GITHUB_EVENT_NAME": "push", "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_REF": RUN_REF,
        "GITHUB_RUN_ATTEMPT": "1", "RUNNER_ENVIRONMENT": "github-hosted",
    }.items()), "workflow_event_mismatch")
    require(isinstance(event, dict) and event.get("after") == sha and event.get("ref") == RUN_REF and
            event.get("before") == "0" * 40 and event.get("created") is True and
            event.get("deleted") is False and event.get("forced") is False and
            isinstance(event.get("repository"), dict) and event["repository"].get("full_name") == REPOSITORY,
            "push_not_exact_fresh_ref")
    return sha


def build_context_paths(entries):
    include = []
    for mode, kind, name in entries:
        parts = PurePosixPath(name).parts
        require(kind == "blob" and mode in ("100644", "100755") and parts and
                all(part not in (".", "..", "/") for part in parts) and
                not any(c in name for c in ("\\", "\n", "\r")), "unsafe_git_tree_entry")
        if name == ".env.production.example" or parts[0] in (".github", "docs") or name in (
                ".gitignore", ".gitattributes", "README.md"):
            continue
        require(not any(part.startswith((".git", ".env")) or part.lower() in (
                    ".npmrc", "credentials", "secrets", "private", "node_modules")
                    for part in parts) and
                PurePosixPath(name).suffix.lower() not in (".pem", ".key", ".p12", ".pfx"),
                "disallowed_build_context_path")
        include.append(name)
    require(len(include) == len(set(include)) and
            {"Dockerfile", ".dockerignore", "package.json", "package-lock.json"}.issubset(include),
            "incomplete_build_context")
    return include


class Fixture:
    def __init__(self, repo, root):
        self.repo = repo
        self.root = root
        self.token = secrets.token_hex(8)
        self.name = "adsecute-qual-" + self.token
        self.labels = "adsecute.worker-qualification=" + self.token
        self.env = {
            "PATH": PATH, "HOME": str(root / "home"), "DOCKER_CONFIG": str(root / "docker-config"),
            "LC_ALL": "C", "DOCKER_BUILDKIT": "1", "BUILDKIT_PROGRESS": "plain",
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
        }
        for directory in ("home", "docker-config"):
            (root / directory).mkdir(mode=0o700)
        self.containers = {}
        self.volumes = []
        self.images = []

    def command(self, arguments, code, *, timeout=30, stdin=None, codes=(0,)):
        result = subprocess.run(arguments, cwd=self.root, env=self.env, input=stdin,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
        require(result.returncode in codes, code)
        return result

    def git(self, *arguments):
        return self.command(["git", "-C", str(self.repo), *arguments], "git_source_read_failed").stdout

    def docker(self, *arguments, timeout=30, stdin=None, codes=(0,)):
        return self.command(["docker", "--host", "unix:///var/run/docker.sock", *arguments],
                            "owned_docker_command_failed_" + arguments[0], timeout=timeout, stdin=stdin, codes=codes)

    def source(self, expected_workflow):
        def oid(expression):
            return self.git("rev-parse", expression).decode().strip()

        require(oid("HEAD") == expected_workflow and
                self.git("show", "-s", "--format=%P", "HEAD").decode().strip() == CONTROL_PARENT and
                not self.git("status", "--porcelain", "--untracked-files=all"), "control_source_drift")
        keys = self.git("config", "--local", "--name-only", "--list", "-z").decode().lower().split("\0")
        require(not any(key.startswith("credential.") or key.endswith((".extraheader", ".sshcommand"))
                        for key in keys), "checkout_credential_configuration_present")
        require(oid(SOURCE + "^{tree}") == SOURCE_TREE and
                self.git("show", "-s", "--format=%P", SOURCE).decode().strip() == PRIOR and
                oid(PRIOR + "^{tree}") == PRIOR_TREE, "runtime_source_drift")
        raw = self.git("-c", "core.quotePath=false", "diff", "--no-renames", "--no-abbrev", "--raw", PRIOR, SOURCE)
        require(hashlib.sha256(raw).hexdigest() == SOURCE_DIFF, "runtime_diff_drift")

    def export(self):
        entries = []
        for item in self.git("ls-tree", "-r", "-z", "--full-tree", SOURCE).decode().split("\0"):
            if item:
                metadata, name = item.split("\t", 1)
                mode, kind, _ = metadata.split()
                entries.append((mode, kind, name))
        paths = build_context_paths(entries)
        # Pass trusted literal Git paths and write the archive directly to disk.
        out = self.root / "context.tar"
        with out.open("wb") as stream:
            result = subprocess.run(["git", "--literal-pathspecs", "-C", str(self.repo), "archive", "--format=tar", SOURCE, "--", *paths],
                                    cwd=self.root, env=self.env, stdout=stream, stderr=subprocess.PIPE, timeout=90)
        require(result.returncode == 0, "source_archive_failed")
        target = self.root / "build-context"
        target.mkdir()
        with tarfile.open(out) as tar:
            files = set()
            for member in tar.getmembers():
                require(member.isdir() or (member.isfile() and member.name in paths and member.name not in files),
                        "unexpected_archive_member")
                if member.isfile():
                    files.add(member.name)
            require(files == set(paths), "archive_file_set_mismatch")
            tar.extractall(target, filter="data")
        out.unlink()
        return target

    def versions(self):
        require(platform.system() == "Linux" and platform.machine() == "x86_64", "unsupported_runner_platform")
        server = self.docker("version", "--format", "{{.Server.Version}}").stdout.decode().strip()
        compose = self.docker("compose", "version", "--short").stdout.decode().strip()
        require(re.fullmatch(r"\d+\.\d+\.\d+(?:[-+.][A-Za-z0-9.-]+)?", server) and
                re.fullmatch(r"v?[2-9]\.\d+\.\d+(?:[-+.][A-Za-z0-9.-]+)?", compose), "unsupported_docker_versions")
        print(f"Linux tools engine={server} compose={compose}", flush=True)

    def compose_review(self, rev, candidate):
        area = self.root / ("candidate-compose" if candidate else "prior-compose")
        area.mkdir()
        (area / "base.yml").write_bytes(self.git("show", rev + ":docker-compose.yml"))
        hard_off = {**WRITE_CONTROLS, "ADSECUTE_INGESTION_RECOVERY": "true" if candidate else "false"}
        # Deliberate counter-values are render-only. The original topology is never started.
        (area / ".env.production").write_text(
            "".join(f"{key}={'false' if value == 'true' else 'true'}\n" for key, value in hard_off.items()) +
            "APP_BUILD_ID=env-file-loses\n")
        override = {"services": {role: {"environment": {**hard_off, "APP_BUILD_ID": rev}}
                                 for role in ("web", "worker")}}
        (area / "override.json").write_text(json.dumps(override))
        (area / "empty.env").write_text("")
        prefix = ("compose", "--project-directory", str(area), "--env-file", str(area / "empty.env"),
                  "-f", str(area / "base.yml"))
        baseline = unique_json(self.docker(*prefix, "config", "--format", "json").stdout)
        merged = unique_json(self.docker(*prefix, "-f", str(area / "override.json"), "config", "--format", "json").stdout)
        for role in ("web", "worker"):
            before = baseline["services"][role]["environment"]
            actual = merged["services"][role]["environment"]
            require(all(before.get(key) == ("false" if value == "true" else "true")
                        for key, value in hard_off.items()) and before["APP_BUILD_ID"] == "dev-build",
                    "compose_baseline_precedence_unverified")
            require(all(actual.get(key) == value for key, value in override["services"][role]["environment"].items()),
                    "compose_override_precedence_mismatch")
            require(merged["services"][role]["image"] == baseline["services"][role]["image"], "compose_image_drift")
        return {key: merged["services"]["worker"]["environment"][key] for key in hard_off}

    def build(self, context, target):
        tag = self.name + "-" + target + ":local"
        require(self.docker("image", "inspect", "--format", "{{.Id}}", tag, codes=(0, 1)).returncode == 1,
                "qualification_image_tag_already_present")
        self.docker("build", "--network", "default", "--platform", "linux/amd64", "--target", target,
                    "--build-arg", "APP_BUILD_ID=" + SOURCE, "--tag", tag, str(context), timeout=1500)
        iid = self.image_id(tag)
        self.images.append((tag, iid))
        labels = unique_json(self.docker("image", "inspect", "--format", "{{json .Config.Labels}}", iid).stdout)
        require(labels.get("org.opencontainers.image.revision") == SOURCE and
                labels.get("com.adsecute.release.role") == target, "image_label_mismatch")
        return iid

    def image_id(self, image):
        iid = self.docker("image", "inspect", "--format", "{{.Id}}", image).stdout.decode().strip()
        require(re.fullmatch(r"sha256:[a-f0-9]{64}", iid), "invalid_local_image_id")
        return iid

    def volume_owner(self, name):
        return self.docker("volume", "inspect", "--format",
                           '{{index .Labels "adsecute.worker-qualification"}}', name).stdout.decode().strip()

    def volume(self, suffix):
        name = self.name + "-" + suffix
        require(self.docker("volume", "create", "--label", self.labels, name).stdout.decode().strip() == name and
                self.volume_owner(name) == self.token, "volume_identity_mismatch")
        self.volumes.append(name)
        return name

    def inspect(self, cid, template):
        require(cid in self.containers.values(), "unknown_container")
        return self.docker("inspect", "--format", template, cid).stdout.decode().strip()

    def verify_topology(self, cid, volumes):
        host = unique_json(self.inspect(cid, "{{json .HostConfig}}"))
        mounts = unique_json(self.inspect(cid, "{{json .Mounts}}"))
        networks = unique_json(self.inspect(cid, "{{json .NetworkSettings.Networks}}"))
        require(host["NetworkMode"] == "none" and host["Privileged"] is False and
                host["PidMode"] in ("", "private") and host.get("IpcMode") != "host" and host.get("UTSMode") != "host" and
                not host["PortBindings"] and not host.get("Binds") and not host.get("Devices") and
                not host.get("CapAdd") and "no-new-privileges" in (host.get("SecurityOpt") or []) and
                host["RestartPolicy"]["Name"] in ("no", "") and isinstance(networks, (dict, type(None))) and
                set(networks or {}) <= {"none"},
                "unsafe_runtime_topology")
        observed = {(m["Name"], m["Destination"], m["RW"]) for m in mounts if m["Type"] == "volume"}
        require(len(mounts) == len(observed) and observed == set(volumes), "unexpected_runtime_mount")

    def create(self, suffix, iid, env, volumes, command, app=True):
        require(re.fullmatch(r"sha256:[a-f0-9]{64}", iid), "runtime_image_not_a_local_id")
        name = self.name + "-" + suffix
        require(name not in self.containers, "duplicate_owned_container")
        args = ["create", "--name", name, "--label", self.labels, "--network", "none",
                "--pull", "never", "--restart", "no", "--security-opt", "no-new-privileges"]
        if app:
            args += ["--cap-drop", "ALL", "--user", f"{os.getuid()}:{os.getgid()}"]
        for volume, destination, writable in volumes:
            require(volume in self.volumes and destination in (SOCKET, "/var/lib/postgresql/data"),
                    "non_owned_volume_mount")
            option = "" if writable else ",readonly"
            args += ["--mount", f"type=volume,src={volume},dst={destination}{option}"]
        for key, value in env.items():
            args += ["--env", f"{key}={value}"]
        cid = self.docker(*args, iid, *command).stdout.decode().strip()
        require(re.fullmatch(r"[a-f0-9]{64}", cid), "invalid_owned_container_id")
        self.containers[name] = cid
        require(self.inspect(cid, '{{index .Config.Labels "adsecute.worker-qualification"}}') == self.token,
                "container_owner_mismatch")
        require(self.inspect(cid, "{{.Image}}") == iid, "running_image_id_mismatch")
        self.verify_topology(cid, volumes)
        return cid

    def effective(self, cid, expected):
        for key, value in expected.items():
            template = '{{range .Config.Env}}{{if eq (index (split . "=") 0) "' + key +                        '"}}{{println .}}{{end}}{{end}}'
            observed = self.inspect(cid, template)
            require(observed == f"{key}={value}", "effective_role_value_mismatch_" + key)

    def wait(self, check, code, seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            value = check()
            if value:
                return value
            time.sleep(0.5)
        raise Hold(code)

    def pg_sql(self, cid, sql, codes=(0,)):
        return self.docker("exec", "-i", cid, "psql", "-XqAt", "-h", SOCKET, "-U", "postgres",
                           "-d", DATABASE, "-v", "ON_ERROR_STOP=1", stdin=sql.encode(), codes=codes)

    def net_namespace(self, cid):
        device, route = (self.docker("exec", cid, "cat", path).stdout.decode()
                         for path in ("/proc/net/dev", "/proc/net/route"))
        interfaces = {line.split(":", 1)[0].strip() for line in device.splitlines() if ":" in line}
        require(interfaces == {"lo"} and len(route.splitlines()) == 1, "runtime_has_external_network_route")
        routes = self.docker("exec", cid, "cat", "/proc/net/ipv6_route").stdout.decode().splitlines()
        require(all(line.split()[-1] == "lo" for line in routes if line.split()), "runtime_has_ipv6_route")

    def cleanup(self):
        okay = True
        for name, cid in reversed(list(self.containers.items())):
            try:
                require(self.inspect(cid, '{{index .Config.Labels "adsecute.worker-qualification"}}') == self.token,
                        "cleanup_container_owner_mismatch")
                self.docker("rm", "--force", cid)
            except (Hold, subprocess.TimeoutExpired):
                okay = False
        for volume in reversed(self.volumes):
            try:
                require(self.volume_owner(volume) == self.token, "cleanup_volume_owner_mismatch")
                self.docker("volume", "rm", volume)
            except (Hold, subprocess.TimeoutExpired):
                okay = False
        for tag, iid in reversed(self.images):
            try:
                require(self.image_id(tag) == iid, "cleanup_tag_moved")
                self.docker("image", "rm", tag)
            except (Hold, subprocess.TimeoutExpired):
                okay = False
        require(okay, "owned_cleanup_incomplete")


def owned_postgres(fixture):
    fixture.docker("pull", "--platform", "linux/amd64", POSTGRES, timeout=360)
    iid = fixture.image_id(POSTGRES)
    volumes = [(fixture.volume("pg-data"), "/var/lib/postgresql/data", True),
               (fixture.volume("pg-socket"), SOCKET, True)]
    cid = fixture.create("db", iid, {
        "POSTGRES_DB": DATABASE, "POSTGRES_HOST_AUTH_METHOD": "trust",
        "POSTGRES_INITDB_ARGS": "--auth-local=trust --auth-host=reject",
    }, volumes, ["postgres", "-c", "listen_addresses=", "-c", f"unix_socket_directories={SOCKET}"], app=False)
    fixture.docker("start", cid)

    def ready():
        command = fixture.docker("exec", cid, "cat", "/proc/1/comm", codes=(0, 1))
        if command.stdout.strip() == b"postgres":
            result = fixture.pg_sql(cid, "SHOW server_version_num;", codes=(0, 1, 2))
            return result.stdout.strip() if result.returncode == 0 else None
        return None

    version = fixture.wait(ready, "owned_postgres_not_ready", 70)
    require(version.isdigit() and int(version) // 10000 == 16, "owned_postgres_not_16")
    require(fixture.pg_sql(cid, "SELECT inet_server_addr() IS NULL AND current_setting('listen_addresses')='';")
            .stdout.strip() == b"t", "postgres_not_socket_only")
    fixture.verify_topology(cid, volumes)
    fixture.net_namespace(cid)
    return cid, [(volumes[1][0], SOCKET, False)]


def legacy_cli_controls(fixture, pg, helper):
    command = ("exec", helper, "node", "--import", "tsx", "scripts/sync-worker-healthcheck.ts",
               "--provider-scope", "all", "--online-window-minutes", "5", "--min-online-workers", "1", "--compact")
    cases = {
        "empty_refuses": ("", 1),
        "stale_refuses": ("('stale','other','all','running',now()-interval '6 minutes')", 1),
        "unrelated_fresh_passes": ("('foreign','other','all','starting',now())", 0),
        "future_passes": ("('future','other','all','running',now()+interval '2 minutes')", 0),
        "duplicates_pass": ("('one','other','all','running',now()),('two','other','all','running',now())", 0),
    }
    for label, (values, expected_code) in cases.items():
        insert = ("INSERT INTO sync_worker_heartbeats(worker_id,instance_type,provider_scope,status,last_heartbeat_at) "
                  f"VALUES {values};") if values else ""
        fixture.pg_sql(pg, "DELETE FROM sync_worker_heartbeats;" + insert)
        result = fixture.docker(*command, codes=(0, 1), timeout=18)
        require(result.returncode == expected_code, "legacy_probe_unexpected_" + label)
        # Refuse unrelated crashes as negative controls. The CLI must have emitted its normal summary.
        summary = unique_json(result.stdout)
        require(isinstance(summary, dict) and "onlineWorkers" in summary, "legacy_probe_missing_summary")
        print("legacy_ctl=" + label, flush=True)
    fixture.pg_sql(pg, "DELETE FROM sync_worker_heartbeats; DELETE FROM sync_runtime_instances;")


def decode_started(value):
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z", value),
            "invalid_worker_clock")
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def kernel_start_ticks(stat):
    fields = stat.rsplit(")", 1)[-1].split()
    require(len(fields) > 19 and fields[19].isdigit(), "worker_kernel_start_unavailable")
    return int(fields[19])


def worker_observation(fixture, cid):
    state = unique_json(fixture.inspect(cid, "{{json .State}}"))
    require(state["Running"] is True and state["Restarting"] is False and state["Pid"] > 1,
            "worker_container_not_running")
    init = state["Pid"]
    raw_top = fixture.docker("top", cid, "-eo", "pid,ppid").stdout.decode().splitlines()
    parents = {}
    for line in raw_top[1:]:
        pieces = line.split()
        require(len(pieces) == 2 and all(piece.isdigit() for piece in pieces), "malformed_owned_process_list")
        parents[int(pieces[0])] = int(pieces[1])

    def descendant(pid):
        seen = set()
        while pid in parents and pid not in seen:
            if pid == init:
                return True
            seen.add(pid)
            pid = parents[pid]
        return False

    def matches(pid):
        proc = Path(f"/proc/{pid}")
        try:
            arguments = proc.joinpath("cmdline").read_bytes().rstrip(b"\x00").split(b"\x00")
            return len(arguments) == 4 and Path(os.fsdecode(arguments[0])).name == "node" and \
                arguments[1:] == [b"--import", b"tsx", b"scripts/sync-worker.ts"] and \
                Path(os.readlink(proc / "exe")).name == "node"
        except (FileNotFoundError, ProcessLookupError):
            return False

    owners = [pid for pid in parents if descendant(pid) and matches(pid)]
    if not owners:
        return None
    require(len(owners) == 1, "ambiguous_node_reporter")
    pid, proc = owners[0], Path(f"/proc/{owners[0]}")
    root_proc = Path(f"/proc/{init}")
    require((proc / "cgroup").read_bytes() == (root_proc / "cgroup").read_bytes() and
            os.readlink(proc / "ns/pid") == os.readlink(root_proc / "ns/pid") and
            os.readlink(proc / "ns/net") == os.readlink(root_proc / "ns/net"), "worker_namespace_mismatch")
    namespace_pid = re.search(r"^NSpid:\s+(\d+(?:[ \t]+\d+)*)$", (proc / "status").read_text(), re.M)
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    require(namespace_pid and re.fullmatch(r"[a-f0-9-]{36}", boot), "worker_kernel_identity_unavailable")
    decode_started(state["StartedAt"])
    return {
        "container": cid, "image": fixture.inspect(cid, "{{.Image}}"), "init": init, "node": pid,
        "started": state["StartedAt"], "boot": boot, "pidns": os.readlink(proc / "ns/pid"),
        "netns": os.readlink(proc / "ns/net"), "ns_pid": int(namespace_pid[1].split()[-1]),
        "ticks": kernel_start_ticks((proc / "stat").read_text()),
        "restarts": fixture.inspect(cid, "{{.RestartCount}}"),
    }


def process_values(pid, expected):
    # In this owned fixture only. Do not print or return any environment entry.
    data = Path(f"/proc/{pid}/environ").read_bytes().split(b"\x00")
    for key, value in expected.items():
        prefix = key.encode() + b"="
        matches = [entry for entry in data if entry.startswith(prefix)]
        require(matches == [prefix + value.encode()], "initial_worker_value_mismatch_" + key)


def inspect_staged(fixture, pg, worker, expected_env):
    begin = fixture.wait(lambda: worker_observation(fixture, worker), "node_child_missing", 45)

    def find():
        # ns_pid is sourced from numeric kernel metadata, not the database.
        raw = fixture.pg_sql(pg, f"""
            SELECT COALESCE(json_agg(json_build_object(
              'id', worker_id, 'build', meta_json->>'workerBuildId',
              'boot', meta_json->>'workerStartedAt', 'contract_build', meta_json->'runtimeContract'->>'buildId')),
              '[]'::json)
            FROM (SELECT h.worker_id,h.meta_json FROM sync_worker_heartbeats h
              JOIN sync_runtime_instances r ON r.instance_id=h.worker_id
              WHERE h.provider_scope='all' AND h.instance_type='durable_sync_worker' AND h.status='disabled'
                AND h.meta_json->'stagingIdle'='true'::jsonb
                AND h.last_heartbeat_at BETWEEN now()-interval '20 seconds' AND now()
                AND r.last_seen_at BETWEEN now()-interval '20 seconds' AND now()
                AND r.service='worker' AND r.runtime_role='worker' AND r.health_state='healthy'
                AND r.build_id='{SOURCE}'
                AND h.worker_id LIKE 'sync-worker:{begin['ns_pid']}:%' LIMIT 3) candidate;
        """).stdout
        rows = unique_json(raw)
        require(isinstance(rows, list), "invalid_staged_worker_reporter_rows")
        require(len(rows) < 3, "worker_reporter_correlation_ambiguous")
        expected = [row for row in rows if row["build"] == row["contract_build"] == SOURCE and
                    row["boot"] and decode_started(row["boot"]) >= decode_started(begin["started"])]
        require(len(expected) <= 1, "worker_reporter_correlation_ambiguous")
        return expected[0] if expected else None

    row = fixture.wait(find, "staged_worker_heartbeat_missing", 35)
    require(worker_observation(fixture, worker) == begin, "worker_process_changed_during_read")
    fixture.net_namespace(worker)
    process_values(begin["node"], expected_env)
    require(worker_observation(fixture, worker) == begin, "worker_process_changed_after_read")
    return begin, row


def qualify(fixture, expected_workflow):
    fixture.source(expected_workflow)
    fixture.versions()
    candidate_flags = fixture.compose_review(SOURCE, True)
    fixture.compose_review(PRIOR, False)
    print("compose_precedence=passed_for_candidate_and_prior_render_only", flush=True)
    context = fixture.export()
    web_image = fixture.build(context, "web-runner")
    worker_image = fixture.build(context, "worker-runner")
    pg, socket = owned_postgres(fixture)
    identity = {"APP_BUILD_ID": SOURCE, "ADSECUTE_IMAGE_BUILD_ID": SOURCE}
    web = fixture.create("web-stopped", web_image, {**candidate_flags, "APP_BUILD_ID": SOURCE}, [], [])
    fixture.effective(web, {**candidate_flags, **identity})
    require(fixture.inspect(web, "{{.State.Status}}") == "created", "web_must_remain_stopped")
    runtime_env = {**candidate_flags, **STAGED, "APP_BUILD_ID": SOURCE}
    migrator = fixture.create("migrate", worker_image, {
        **runtime_env, "NODE_ENV": "development", "SYNC_WORKER_MODE": "0",
    }, socket, ["node", "--import", "tsx", "scripts/run-migrations.ts"])
    require(fixture.docker("start", "--attach", migrator, timeout=270).returncode == 0, "owned_migration_failed")
    require(fixture.inspect(migrator, "{{.State.ExitCode}}") == "0", "owned_migration_failed")
    fixture.pg_sql(pg, """
      INSERT INTO system_capacity_snapshots (source,hostname,sampled_at,payload)
      VALUES ('db_host_healthcheck','qualification-fixture',now(),
       '{"database":{"name":"worker_qualification"},"disks":[{"path":"/var/lib/postgresql",
         "totalBytes":500000000000,"usedBytes":50000000000,"availableBytes":450000000000}]}'::jsonb);
    """)
    helper = fixture.create("probe", worker_image, runtime_env, socket,
                            ["node", "-e", "setInterval(() => {}, 1000)"])
    fixture.docker("start", helper)
    fixture.net_namespace(helper)
    legacy_cli_controls(fixture, pg, helper)
    worker = fixture.create("worker", worker_image, runtime_env, socket, [])
    fixture.effective(worker, {**candidate_flags, **identity, "SYNC_WORKER_STAGING_IDLE": "1"})
    fixture.docker("start", worker)
    observed_env = {**candidate_flags, **identity, "ADSECUTE_SYNC_GLOBAL_ENABLED": "disabled",
                    "SYNC_WORKER_STAGING_IDLE": "1"}
    first, original = inspect_staged(fixture, pg, worker, observed_env)
    fixture.docker("stop", "--time", "8", worker, timeout=15)
    fixture.docker("start", worker)
    second, next_reporter = inspect_staged(fixture, pg, worker, observed_env)
    require(first["container"] == second["container"] and first["image"] == second["image"] and
            first["started"] != second["started"] and (first["boot"], first["node"], first["ticks"]) !=
            (second["boot"], second["node"], second["ticks"]) and original["id"] != next_reporter["id"],
            "same_container_restart_not_distinguished")
    print("observed_linux=separate_staged_node_generations_and_matching_database_clock", flush=True)


def main():
    require(len(sys.argv) == 1, "arguments_not_accepted")
    event_path = os.environ.get("GITHUB_EVENT_PATH", "")
    require(bool(event_path), "workflow_event_missing")
    expected = require_event(os.environ, unique_json(Path(event_path).read_bytes()))
    with tempfile.TemporaryDirectory(prefix="owned-worker-linux-") as root:
        fixture = Fixture(Path.cwd(), Path(root))
        try:
            qualify(fixture, expected)
        finally:
            fixture.cleanup()
    print("qualification_only=complete", flush=True)
    print("release_hold=missing_exact_launch_receipt_prior_rollback_and_provider_transport_qualification", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Hold as exc:
        print(f"qualification_hold={exc}", file=sys.stderr)
        sys.exit(1)
    except Exception:
        print("qualification_hold=unexpected_local_fixture_error", file=sys.stderr)
        sys.exit(1)
