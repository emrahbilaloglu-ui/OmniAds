import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

const source = "0d69cdb3e802d9c0ee7248ac35d58db3cf380ce7";
const tree = "9a1539468f98f03c7adcde856cf1831fd2310e97";
const checkout = "actions/checkout@11d5960a326750d5838078e36cf38b85af677262";
const setupNode = "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020";
const exactCheckout = { ref: source, "persist-credentials": false, "fetch-depth": 0 };
const root = fileURLToPath(new URL("../../", import.meta.url));

const parse = (contents) => yaml.load(contents, { schema: yaml.JSON_SCHEMA });
const canonicalContents = readFileSync(new URL("./ci.yml", import.meta.url), "utf8");
const candidateCi = execFileSync("git", ["show", `${source}:.github/workflows/ci.yml`], { cwd: root, encoding: "utf8" });
assert.equal(canonicalContents, candidateCi, "Review any canonical CI change against the exact candidate");

const canonical = parse(canonicalContents);
const draft = parse(readFileSync(new URL("./ingestion-recovery-build-review.yml", import.meta.url), "utf8"));
const canonicalJobs = ["typecheck", "test-shard", "d080_evidence", "test", "database-seams", "build"];
const runBranch = "codex/ingestion-recovery-build-only-run-0d69cdb3";
// The non-canonical jobs include shell bodies. Pin their parsed definitions so
// a second command, condition, output, or permission cannot slip into review.
const supplementalJobs = {
  "verify-source": "99e0931397c21158484f2024444889e62ea0c39b8a079be1a5189d7a29cf537d",
  "ghcr-preflight": "17611bf0072acbb60495591304785d828f040fabc78212abee829671935c5c7e",
  "owned-raw-toast-proof": "f3929c080a9c912d9b6ab64f945536adbfae55cd1c0bff655988f0862ae68db3",
  "build-local-images": "000455139d3dc6a0e78a3ae051709237d6038668d0f9e644c19d435e893e578f",
};

function exactCandidateGate(name) {
  const job = structuredClone(canonical.jobs[name]);
  if (name !== "test") job.needs = "verify-source";
  if (name === "build") {
    assert.equal(job.if, "github.event_name == 'pull_request'");
    delete job.if;
  }
  job.steps = job.steps.flatMap((step) => {
    if (step.uses === "actions/checkout@v4") {
      return [
        { ...step, uses: checkout, with: exactCheckout },
        {
          name: "Require exact recovery checkout",
          run: `test "$(git rev-parse HEAD)" = "${source}"\ntest "$(git rev-parse HEAD^{tree})" = "${tree}"\n`,
        },
      ];
    }
    if (step.uses === "actions/setup-node@v4") {
      const { cache, ...options } = step.with;
      assert.equal(cache, "npm");
      return [{ ...step, uses: setupNode, with: options }];
    }
    return [step];
  });
  return job;
}

function verify(workflow) {
  assert.deepEqual(Object.keys(workflow).sort(), ["concurrency", "jobs", "name", "on", "permissions"]);
  assert.deepEqual(workflow.on, { push: { branches: [runBranch] } });
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.concurrency, { group: `ingestion-recovery-build-only-${source}`, "cancel-in-progress": false });
  assert.deepEqual(Object.keys(workflow.jobs).sort(), [...canonicalJobs, ...Object.keys(supplementalJobs)].sort());

  for (const name of canonicalJobs) {
    assert.deepEqual(workflow.jobs[name], exactCandidateGate(name), `Canonical ${name} drifted`);
  }
  for (const [name, digest] of Object.entries(supplementalJobs)) {
    const actual = createHash("sha256").update(JSON.stringify(workflow.jobs[name])).digest("hex");
    assert.equal(actual, digest, `Review changes to the supplemental ${name} job`);
  }
  for (const job of Object.values(workflow.jobs)) {
    assert.ok(["ubuntu-latest", "ubuntu-24.04"].includes(job["runs-on"]));
    for (const step of job.steps) {
      if (!step.uses) continue;
      assert.match(step.uses, /^(actions\/(checkout|setup-node)|docker\/(setup-buildx-action|build-push-action))@[0-9a-f]{40}$/);
      for (const key of ["cache", "cache-from", "cache-to"]) assert.equal(step.with?.[key], undefined);
      if (step.uses.startsWith("docker/build-push-action@")) {
        assert.equal(step.with.push, false);
        assert.equal(step.with.load, true);
        assert.equal(step.env.DOCKER_BUILD_RECORD_UPLOAD, "false");
      }
    }
  }
}

verify(draft);

const changes = {
  "runs on a push to main": (d) => { d.on.push.branches.push("main"); },
  "accepts a candidate SHA input": (d) => { d.on.workflow_dispatch = { inputs: { sha: { required: true } } }; },
  "grants package write": (d) => { d.permissions.packages = "write"; },
  "cancels other runs": (d) => { d.concurrency["cancel-in-progress"] = true; },
  "adds a publisher job": (d) => { d.jobs.publish = {}; },
  "checks out main instead of the candidate": (d) => { d.jobs.typecheck.steps[0].with.ref = "main"; },
  "persists checkout credentials": (d) => { d.jobs.typecheck.steps[0].with["persist-credentials"] = true; },
  "uses a mutable action ref": (d) => { d.jobs.typecheck.steps[0].uses = "actions/checkout@v4"; },
  "drops a unit test shard": (d) => { d.jobs["test-shard"].strategy.matrix.shard.pop(); },
  "drops D080 from the aggregate result": (d) => { d.jobs.test.needs.pop(); },
  "bypasses the canonical database suite": (d) => { d.jobs["database-seams"].steps.at(-1).run = "echo bypass"; },
  "changes the reviewed tree": (d) => { d.jobs["verify-source"].steps[1].run = d.jobs["verify-source"].steps[1].run.replace(tree, source); },
  "runs from another event or ref": (d) => { d.jobs["verify-source"].if = "true"; },
  "ignores the workflow SHA": (d) => { d.jobs["verify-source"].if = d.jobs["verify-source"].if.replace("github.workflow_sha == github.sha && ", ""); },
  "skips strict database dependencies": (d) => { d.jobs["build-local-images"].needs.pop(); },
  "builds regardless of failed jobs": (d) => { d.jobs["build-local-images"].if = "always()"; },
  "disables the owned database proof": (d) => { d.jobs["owned-raw-toast-proof"].steps.at(-1).run = "true"; },
  "pushes the build output": (d) => { d.jobs["build-local-images"].steps[3].with.push = true; },
  "uploads the build record": (d) => { d.jobs["build-local-images"].steps[3].env.DOCKER_BUILD_RECORD_UPLOAD = "true"; },
  "injects a repository secret": (d) => { d.jobs["build-local-images"].steps[3].env.EXTRA = "${{ secrets.SAMPLE }}"; },
  "omits image identity verification": (d) => { d.jobs["build-local-images"].steps.pop(); },
  "grants registry write to preflight": (d) => { d.jobs["ghcr-preflight"].permissions.packages = "write"; },
  "adds checkout to the registry job": (d) => { d.jobs["ghcr-preflight"].steps.unshift({ uses: checkout }); },
  "reads an arbitrary registry": (d) => { d.jobs["ghcr-preflight"].steps[0].run = d.jobs["ghcr-preflight"].steps[0].run.replace("https://ghcr.io", "https://example.invalid"); },
  "logs a registry token": (d) => { d.jobs["ghcr-preflight"].steps[0].run += "printenv GHCR_READ_TOKEN\n"; },
  "uses a second token": (d) => { d.jobs["ghcr-preflight"].steps[0].env.GHCR_READ_TOKEN = "${{ secrets.EXTRA_PAT }}"; },
  "switches to an unapproved runner": (d) => { d.jobs.typecheck["runs-on"] = "self-hosted"; },
  "uploads a build artifact": (d) => { d.jobs["build-local-images"].steps.push({ uses: "actions/upload-artifact@v4" }); },
  "writes an Actions build cache": (d) => { d.jobs["build-local-images"].steps[3].with["cache-to"] = "type=gha"; },
};

for (const [label, change] of Object.entries(changes)) {
  const modified = structuredClone(draft);
  change(modified);
  assert.throws(() => verify(modified), { name: "AssertionError" }, label);
}

const condition = draft.jobs["verify-source"].if.split(" && ");
const admittedRef = "refs/heads/" + runBranch;
const event = { name: "push", repository: "emrahbilaloglu-ui/OmniAds", ref: admittedRef,
  eventRef: admittedRef, sha: "a".repeat(40), workflowSha: "a".repeat(40), after: "a".repeat(40), deleted: false };
function admits(input) {
  const fields = {
    "github.event_name": input.name,
    "github.repository": input.repository,
    "github.ref": input.ref,
    "github.event.ref": input.eventRef,
    "github.sha": input.sha,
    "github.event.after": input.after,
    "github.workflow_sha": input.workflowSha,
    "toJSON(github.event.deleted)": JSON.stringify(input.deleted) ?? "null",
  };
  return condition.every((clause) => {
    const match = /^(\S+) (==|!=) (.+)$/.exec(clause);
    assert.ok(match, clause);
    const [, lhs, operator, rhs] = match;
    assert.ok(Object.hasOwn(fields, lhs), clause);
    const expected = rhs.startsWith("'") ? rhs.slice(1, -1) : fields[rhs];
    const equal = fields[lhs] === expected;
    return operator === "==" ? equal : !equal;
  });
}
assert.ok(admits(event));
const rejectedEvents = [
  { name: "workflow_dispatch" },
  { name: "pull_request" },
  { repository: "fork/OmniAds" },
  { ref: "refs/heads/main", eventRef: "refs/heads/main" },
  { ref: "refs/heads/codex/ingestion-recovery-build-only-review" },
  { ref: "refs/tags/" + runBranch },
  { eventRef: "refs/heads/main" },
  { after: "b".repeat(40) },
  { workflowSha: "b".repeat(40) },
  { sha: "", workflowSha: "", after: "" },
  { deleted: true },
  { deleted: undefined },
];
for (const mismatch of rejectedEvents) assert.equal(admits({ ...event, ...mismatch }), false);
console.log(`PASS: ${canonicalJobs.length} canonical gates, ${Object.keys(supplementalJobs).length} exact supplemental jobs, ${Object.keys(changes).length} unsafe changes and ${rejectedEvents.length} unexpected events refused.`);
