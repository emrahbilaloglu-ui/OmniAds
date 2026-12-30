import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Client } from "pg";
import {
  NATIVE_PUBLICATION_OBSERVATION_CONTRACT, NATIVE_PUBLICATION_SURFACES,
  READ_NATIVE_PUBLICATION_OBSERVATION_SQL,
} from "@/lib/creative-decision-engine/jobs/native-publication-authority";

const DATABASE = "adsecute_migrations_from_zero";
const AS_OF = "2026-10-15";
const CUTOFF = `${AS_OF}T12:00:00Z`;
const RUNS = 15;
const BASE = "464b137b492788cb4a9123e10303225127612fba";
const SQL_PATH = "lib/creative-decision-engine/jobs/native-publication-authority.ts";
type Observation = { complete_closed_coverage: boolean; fingerprint: string | null; surfaces: unknown };
type ExplainPlan = {
  Plans?: ExplainPlan[]; "Subplan Name"?: string; "Actual Rows": number; "Actual Loops": number;
  "Shared Hit Blocks": number; "Temp Written Blocks": number;
};

function baselineSql() {
  const source = execFileSync("git", ["show", `${BASE}:${SQL_PATH}`], { encoding: "utf8" });
  const template = source.match(/export const READ_NATIVE_PUBLICATION_OBSERVATION_SQL = `([^`]+)`;/)?.[1];
  assert(template, "cannot locate the pinned baseline observation query");
  assert.deepEqual(template.match(/\$\{[^}]+\}/g), ["${NATIVE_PUBLICATION_OBSERVATION_CONTRACT}"]);
  return template.replace("${NATIVE_PUBLICATION_OBSERVATION_CONTRACT}", "native-selected-publication.v1");
}

async function seedAccount(client: Client, bytes: number, rowsPerSlice: number) {
  const owner = randomUUID(), business = randomUUID(), reference = randomUUID();
  const account = `act_${BigInt(`0x${reference.replaceAll("-", "").slice(0, 15)}`)}`;
  await client.query("INSERT INTO users (id,name,email,password_hash) VALUES ($1,'Benchmark',$2,'synthetic-only')", [owner, `${owner}@example.invalid`]);
  await client.query("INSERT INTO businesses (id,name,owner_id) VALUES ($1,'Benchmark',$2)", [business, owner]);
  await client.query(`INSERT INTO provider_accounts (id,provider,external_account_id,account_name,currency,timezone)
    VALUES ($1,'meta',$2,'Benchmark','USD','UTC')`, [reference, account]);
  await client.query(`INSERT INTO business_provider_accounts
    (business_id,provider,provider_account_ref_id,provider_account_id,position,is_selected) VALUES ($1,'meta',$2,$3,0,TRUE)`,
  [business, reference, account]);
  const samples = Array.from({ length: Math.floor((bytes - 100) / 68) }, (_, index) =>
    createHash("sha256").update(`owned-publication-benchmark:${index}`).digest("hex"));
  const params = [business, reference, account, AS_OF, NATIVE_PUBLICATION_SURFACES,
    { rowsFetchedTotal: rowsPerSlice, zeroSpendFinalizedDay: rowsPerSlice === 0, syntheticSamples: samples }, rowsPerSlice];
  const { rows: [size] } = await client.query<{ bytes: number }>(`
    WITH manifests AS (
      INSERT INTO meta_authoritative_source_manifests (business_id,business_ref_id,provider_account_ref_id,provider_account_id,
        day,surface,account_timezone,source_kind,source_window_kind,run_id,fetch_status,meta_json,completed_at,created_at,updated_at)
      SELECT $1::text,$1::uuid,$2::uuid,$3,$4::date-n,'account_daily','UTC','finalize_day','historical',gen_random_uuid()::text,
        'completed',$6::jsonb,published_at,published_at,published_at FROM generate_series(1,89) n
      CROSS JOIN LATERAL (SELECT (($4::date-n+1)::timestamp AT TIME ZONE 'UTC') + interval '3 hours' AS published_at) timing
      RETURNING *
    ), slices AS (
      INSERT INTO meta_authoritative_slice_versions (business_id,business_ref_id,provider_account_ref_id,provider_account_id,
        day,surface,manifest_id,candidate_version,state,truth_state,validation_status,status,staged_row_count,source_run_id,published_at,created_at,updated_at)
      SELECT business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,g.surface,id,
        1,'finalized_verified','finalized','passed','published',$7,run_id,completed_at,completed_at,completed_at
      FROM manifests CROSS JOIN unnest($5::text[]) g(surface) RETURNING *
    ), pointers AS (
      INSERT INTO meta_authoritative_publication_pointers (business_id,business_ref_id,provider_account_ref_id,provider_account_id,
        day,surface,active_slice_version_id,published_by_run_id,publication_reason,published_at,created_at,updated_at)
      SELECT business_id,business_ref_id,provider_account_ref_id,provider_account_id,day,surface,id,source_run_id,
        'authoritative_finalize',published_at,created_at,updated_at FROM slices RETURNING id
    ) SELECT max(octet_length(meta_json::text)) AS bytes FROM manifests`, params);
  assert(size);
  return { args: [business, reference, account, AS_OF, CUTOFF], bytes: size.bytes, rowsPerSlice };
}

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1], p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

async function explain(client: Client, sql: string, args: string[]) {
  type ExplainRow = { "QUERY PLAN": { Plan: ExplainPlan; "Execution Time": number }[] };
  const { rows: [row] } = await client.query<ExplainRow>(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${sql}`, args);
  const report = row?.["QUERY PLAN"][0];
  assert(report);
  const plan = report.Plan;
  const manifests = plan.Plans?.find((child) => child["Subplan Name"] === "CTE manifest_proofs");
  return { executionMs: report["Execution Time"], sharedHits: plan["Shared Hit Blocks"], tempWrites: plan["Temp Written Blocks"],
    manifestProofs: manifests && { rows: manifests["Actual Rows"], loops: manifests["Actual Loops"] } };
}

async function benchmark(client: Client, peer: Client) {
  assert.equal(NATIVE_PUBLICATION_OBSERVATION_CONTRACT, "native-selected-publication.v2");
  const sql = [baselineSql(), READ_NATIVE_PUBLICATION_OBSERVATION_SQL];
  const scopes = [await seedAccount(client, 512, 40), await seedAccount(client, 8192, 800), await seedAccount(client, 61440, 25_000)];
  const observe = async (version: number, args: string[]) => (await client.query<Observation>(sql[version]!, args)).rows[0];
  const observations = async (args: string[]) => [await observe(0, args), await observe(1, args)] as const;
  const percentileReports = [];
  for (const { args, bytes, rowsPerSlice } of scopes) {
    const [before, after] = await observations(args);
    assert(before?.complete_closed_coverage && after?.complete_closed_coverage);
    assert(before.fingerprint && after.fingerprint);
    assert.notEqual(before.fingerprint, after.fingerprint, "versions must not share receipt authority");
    assert.deepEqual(before.surfaces, after.surfaces);
    await observations(args);
    const timings: [number[], number[]] = [[], []];
    for (let run = 0; run < RUNS; run++) {
      for (const version of run % 2 === 0 ? [0, 1] as const : [1, 0] as const) {
        const start = performance.now();
        await observe(version, args);
        timings[version].push(performance.now() - start);
      }
    }
    const baseline = await explain(client, sql[0]!, args);
    const candidate = await explain(client, sql[1]!, args);
    assert.deepEqual(candidate.manifestProofs, { rows: 89, loops: 1 });
    percentileReports.push({ manifestBytes: bytes, declaredRowsPerSlice: rowsPerSlice, samplesPerVersion: RUNS,
      baseline: { ...percentiles(timings[0]), explain: baseline }, candidate: { ...percentiles(timings[1]), explain: candidate } });
  }

  const [small, , large] = scopes;
  assert(small && large);
  const stable = await observations(large.args);
  const [business, reference, account] = large.args;
  assert(business && reference && account && small.args[0]);
  assert.deepEqual(await observations([small.args[0], reference, account, AS_OF, CUTOFF]), [undefined, undefined]);
  const [earlyV1, earlyV2] = await observations([business, reference, account, AS_OF, `${AS_OF}T02:00:00Z`]);
  assert.deepEqual(earlyV1, earlyV2);
  assert.equal(earlyV2?.complete_closed_coverage, false);
  assert.equal(earlyV2.fingerprint, null);
  await client.query(`UPDATE meta_authoritative_source_manifests SET meta_json=jsonb_build_object(
    'syntheticSamples',meta_json->'syntheticSamples','zeroSpendFinalizedDay',meta_json->'zeroSpendFinalizedDay',
    'rowsFetchedTotal',meta_json->'rowsFetchedTotal') WHERE business_ref_id=$1 AND day=$2::date-1`, [business, AS_OF]);
  assert.deepEqual(await observations(large.args), stable, "JSONB object insertion order must not change either fingerprint");
  for (const table of ["meta_authoritative_slice_versions", "meta_authoritative_publication_pointers"]) {
    await client.query(`UPDATE ${table} SET published_at=published_at+interval '1 hour', updated_at=updated_at+interval '1 hour'
      WHERE business_ref_id=$1 AND day=$2::date-1`, [business, AS_OF]);
  }
  assert.deepEqual(await observations(large.args), stable, "clock-only republish must preserve both versions' identities");
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    assert.deepEqual(await observations(large.args), stable);
    await peer.query(`UPDATE meta_authoritative_source_manifests SET meta_json=meta_json || '{"semanticChange":true}'::jsonb
      WHERE business_ref_id=$1 AND day=$2::date-1`, [business, AS_OF]);
    assert.deepEqual(await observations(large.args), stable, "a pinned producer must retain its observed proof");
  } finally {
    await client.query("ROLLBACK");
  }
  const changed = await observations(large.args);
  for (const version of [0, 1] as const) {
    assert(changed[version]?.fingerprint && changed[version].fingerprint !== stable[version]?.fingerprint);
    assert.deepEqual(changed[version].surfaces, stable[version]?.surfaces);
  }
  console.log("[native-publication-fingerprint-benchmark] PASS scope/cutoff, unchanged republish and concurrent semantic change");
  console.log(JSON.stringify({ baselineRevision: BASE, provider: "owned PostgreSQL 16", percentileReports }));
}

async function main() {
  assert.equal(process.env.ADSECUTE_EPHEMERAL_DB_SEAM, "1");
  const url = new URL(process.env.DATABASE_URL ?? "");
  const port = Number(url.port);
  assert(url.hostname === "127.0.0.1" && url.pathname === `/${DATABASE}` && port > 1024 && ![5432, 15432].includes(port));
  const client = new Client({ connectionString: url.href }), peer = new Client({ connectionString: url.href });
  try {
    await client.connect();
    const { rows: [server] } = await client.query(`SELECT current_database() AS database, current_setting('data_directory') AS directory,
      host(inet_server_addr()) AS address, inet_server_port() AS port, current_setting('server_version_num')::int / 10000 AS major`);
    assert(server?.database === DATABASE && server.address === "127.0.0.1" && server.port === port && server.major === 16 &&
      /\/adsecute-ephemeral-pg-[^/]+\/data$/.test(server.directory), "requires an owned disposable migrated PostgreSQL 16 cluster");
    await peer.connect();
    await benchmark(client, peer);
  } finally {
    await Promise.all([client.end(), peer.end()]);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
