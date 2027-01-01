import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import yaml from "js-yaml";

const workflow = yaml.load(
  readFileSync(new URL("./ingestion-recovery-build-review.yml", import.meta.url), "utf8"),
  { schema: yaml.JSON_SCHEMA },
);
const preflight = workflow.jobs["ghcr-preflight"];
const [step] = preflight.steps;
const inline = step.run.split("\n").slice(2, -2).join("\n");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const registry = "https://ghcr.io";
const candidate = "0d69cdb3e802d9c0ee7248ac35d58db3cf380ce7";
const baseline = "66de540dbe7623921210dfb863ef7ec539cc7986";
const packageNames = ["emrahbilaloglu-ui/omniads-web", "emrahbilaloglu-ui/omniads-worker"];
const baselinePins = [
  "sha256:2351b63fda5cdbb04a8b9451e0ffa0f51bb266073d04643f655339ffa055c85f",
  "sha256:2db327e5c7f006c053a069fba0d7d5bd9d6fc3f79ffc99fd7ca48c0dfac9a557",
];
const contentType = "application/vnd.oci.image.manifest.v1+json";
const actionsToken = "ghs_fixture_never_log";
const login = "fixture-account";
const registryToken = (name) => "pull-fixture-" + name.split("/")[1];
const authorization = "Basic " + Buffer.from(login + ":" + actionsToken).toString("base64");

function digest(body) {
  return "sha256:" + createHash("sha256").update(body).digest("hex");
}

function imageManifest(name, tag) {
  const body = JSON.stringify({
    schemaVersion: 2,
    config: { digest: digest(name + tag) },
    layers: [],
  });
  return {
    digest: digest(body),
    response: () => new Response(body, {
      headers: { "content-type": contentType, "docker-content-digest": digest(body) },
    }),
  };
}

const program = baselinePins.reduce((script, pin, index) => {
  assert.ok(script.includes(pin), "Expected live publication pin in the executable");
  return script.replace(pin, imageManifest(packageNames[index], baseline).digest);
}, inline.replace('import { createHash } from "node:crypto";', ""));
const execute = new AsyncFunction("createHash", "fetch", "process", "console", program);

async function exercise({ modify, environment = { GHCR_LOGIN: login, GHCR_READ_TOKEN: actionsToken } } = {}) {
  const requests = [];
  const messages = { log: [], error: [] };
  const processFixture = { env: environment, exitCode: 0 };
  const consoleFixture = Object.fromEntries(Object.keys(messages).map((level) => [
    level, (message) => messages[level].push(message),
  ]));
  const fixtureFetch = async (url, options) => {
    requests.push(url.href);
    assert.equal(url.origin, registry);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    if (url.pathname === "/token") {
      const name = packageNames.find((entry) => url.searchParams.get("scope") === "repository:" + entry + ":pull");
      assert.ok(name);
      assert.equal(url.searchParams.get("service"), "ghcr.io");
      assert.equal(options.headers.authorization, authorization);
      return modify?.({ operation: "auth", name, url })
        ?? Response.json({ token: registryToken(name) });
    }
    const name = packageNames.find((entry) => url.pathname.startsWith("/v2/" + entry + "/"));
    assert.ok(name);
    assert.equal(options.headers.authorization, "Bearer " + registryToken(name));
    if (url.pathname.endsWith("/tags/list")) {
      return modify?.({ operation: "tags", name, url }) ?? Response.json({ name, tags: [baseline] });
    }
    const tag = url.pathname.split("/").at(-1);
    assert.ok([baseline, candidate].includes(tag));
    return modify?.({ operation: tag === baseline ? "baseline" : "candidate", name, url })
      ?? (tag === baseline ? imageManifest(name, tag).response()
        : Response.json({ errors: [{ code: "MANIFEST_UNKNOWN" }] }, { status: 404 }));
  };
  await execute(createHash, fixtureFetch, processFixture, consoleFixture);
  for (const message of [...messages.log, ...messages.error]) {
    for (const credential of [actionsToken, authorization, ...packageNames.map(registryToken)]) {
      assert.ok(!message.includes(credential), "The preflight emitted a credential");
    }
  }
  return { ...messages, requests, exitCode: processFixture.exitCode };
}

const tagPage = (name, tags, link) =>
  Response.json({ name, tags }, link ? { headers: { link } } : {});
const nextPage = (name, cursor) => "</v2/" + name + "/tags/list?n=100&last=" + cursor + '>; rel="next"';

test("the registry step gets only the provided GitHub token and cannot check out source", () => {
  assert.deepEqual(preflight.permissions, { packages: "read" });
  assert.equal(preflight.needs, "verify-source");
  assert.equal(preflight.steps.length, 1);
  assert.equal(step.uses, undefined);
  assert.deepEqual(step.env, {
    GHCR_LOGIN: "${{ github.actor }}",
    GHCR_READ_TOKEN: "${{ github.token }}",
  });
  assert.deepEqual(workflow.on, { push: { branches: ["codex/ingestion-recovery-build-only-run-0d69cdb3"] } });
});

test("both tags can be absent after authenticated multi-page enumeration and manifest checks", async () => {
  const result = await exercise({
    modify({ operation, name, url }) {
      if (operation !== "tags") return;
      if (url.searchParams.has("last")) {
        assert.equal(url.searchParams.get("last"), baseline);
        return tagPage(name, ["unrelated"]);
      }
      return tagPage(name, [baseline], nextPage(name, baseline));
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.error, []);
  assert.deepEqual(JSON.parse(result.log[0]).packages.map((entry) => entry.status), ["absent", "absent"]);
  assert.equal(result.requests.filter((url) => url.includes("&last=")).length, 2);
});

test("an exact present tag reports the verified digest and is distinct from absence", async () => {
  const name = packageNames[0];
  const result = await exercise({
    modify(context) {
      if (context.name !== name) return;
      if (context.operation === "tags") return tagPage(name, [candidate, baseline]);
      if (context.operation === "candidate") return imageManifest(name, candidate).response();
    },
  });
  assert.equal(result.exitCode, 0);
  const [web, worker] = JSON.parse(result.log[0]).packages;
  assert.equal(web.status, "present");
  assert.equal(web.candidateDigest, imageManifest(name, candidate).digest);
  assert.equal(worker.status, "absent");
});

test("an OCI index is a valid observed publication", async () => {
  const name = packageNames[0];
  const body = JSON.stringify({ schemaVersion: 2, manifests: [{ digest: digest("child manifest") }] });
  const result = await exercise({
    modify(context) {
      if (context.name !== name) return;
      if (context.operation === "tags") return tagPage(name, [candidate, baseline]);
      if (context.operation === "candidate") {
        return new Response(body, { headers: {
          "content-type": "application/vnd.oci.image.index.v1+json",
          "docker-content-digest": digest(body),
        } });
      }
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(result.log[0]).packages[0].candidateDigest, digest(body));
});

test("a full page without Link continues by the last returned tag", async () => {
  const tags = [baseline, ...Array.from({ length: 99 }, (_, index) => "fixture-" + index)];
  const result = await exercise({
    modify({ operation, name, url }) {
      if (operation !== "tags") return;
      if (!url.searchParams.has("last")) return tagPage(name, tags);
      assert.equal(url.searchParams.get("last"), tags.at(-1));
      return tagPage(name, []);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.requests.filter((url) => url.includes("&last=")).length, 2);
});

test("a tag list that never reaches its last page remains unknown", async () => {
  let page = 0;
  const result = await exercise({
    modify({ operation, name }) {
      if (operation !== "tags") return;
      const cursor = "fixture-" + ++page;
      return tagPage(name, [cursor], nextPage(name, cursor));
    },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(page, 32);
  assert.deepEqual(result.log, []);
  assert.equal(JSON.parse(result.error[0]).code, "pagination_limit");
});

const refusals = {
  registry_access_denied: ({ operation }) => operation === "auth" ? new Response(null, { status: 403 }) : undefined,
  invalid_pull_token: ({ operation }) => operation === "auth" ? Response.json({ token: "", access_token: "declined" }) : undefined,
  invalid_tag_page: ({ operation }) => operation === "tags" ? tagPage("wrong/package", [baseline]) : undefined,
  invalid_pagination: ({ operation, name }) => operation === "tags"
    ? tagPage(name, [baseline], '<https://wrong.example/v2/' + name + '/tags/list?last=' + baseline + '>; rel="next"') : undefined,
  invalid_or_repeated_tag: ({ operation, name }) => operation === "tags"
    ? tagPage(name, [baseline], nextPage(name, baseline)) : undefined,
  baseline_tag_not_listed: ({ operation, name }) => operation === "tags" ? tagPage(name, ["missing-baseline"]) : undefined,
  baseline_publication_mismatch: ({ operation, name }) => operation === "baseline"
    ? imageManifest(name, "wrong-baseline").response() : undefined,
  manifest_digest_mismatch: ({ operation }) => operation === "baseline"
    ? new Response(JSON.stringify({schemaVersion:2,config:{digest:digest("cfg")},layers:[]}), {
      headers: { "content-type": contentType, "docker-content-digest": digest("different bytes") },
    }) : undefined,
  ambiguous_manifest_absence: ({ operation }) => operation === "candidate"
    ? Response.json({ errors: [{ code: "NAME_UNKNOWN" }] }, { status: 404 }) : undefined,
  candidate_tag_observations_disagree: ({ operation, name }) => operation === "candidate"
    ? imageManifest(name, candidate).response() : undefined,
  registry_request_or_response_failed: ({ operation }) => {
    if (operation === "candidate") throw new Error(actionsToken + authorization);
  },
};

for (const [code, modify] of Object.entries(refusals)) {
  test("refuses " + code, async () => {
    const result = await exercise({ modify });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.log, []);
    assert.deepEqual(JSON.parse(result.error[0]), { packageName: packageNames[0], status: "unknown", code });
    assert.ok(result.requests.every((url) => new URL(url).origin === registry));
  });
}

test("a listed candidate with a missing manifest remains unknown", async () => {
  const result = await exercise({
    modify: ({ operation, name }) => operation === "tags" ? tagPage(name, [candidate, baseline]) : undefined,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.error[0]).code, "candidate_tag_observations_disagree");
});

test("missing or invalid job credentials are refused before any network request", async () => {
  const result = await exercise({ environment: {} });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.requests, []);
  assert.equal(JSON.parse(result.error[0]).code, "missing_or_invalid_actions_credentials");
});
