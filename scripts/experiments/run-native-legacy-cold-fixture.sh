#!/bin/bash
set -euo pipefail
# Owned synthetic PG16 only; never accepts a source URL or existing database.
# The synthetic test-only health sample is for DDL behavior, not physical capacity.
[[ -n "${EPHEMERAL_PG_BIN_DIR:-}" ]] || { echo "Set EPHEMERAL_PG_BIN_DIR to owned PostgreSQL16 binaries" >&2; exit 1; }
bin="$(realpath "$EPHEMERAL_PG_BIN_DIR")"
"$bin/initdb" --version | grep -E "PostgreSQL\) 16\."
dir="$(mktemp -d /tmp/adsecute-legacy-cold-owned-pg.XXXXXXXX)"
port="$(python - <<'PY'
import socket
with socket.socket() as s:s.bind(('127.0.0.1',0));print(s.getsockname()[1])
PY
)"
[[ "$port" -gt 20000 ]]
marker="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
trap '"$bin/pg_ctl" -D "$dir/data" -m immediate -w stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
"$bin/initdb" -D "$dir/data" -U fixture --auth=trust --encoding=UTF8 --no-locale >/dev/null
"$bin/pg_ctl" -D "$dir/data" -l "$dir/pg.log" -o "-h 127.0.0.1 -p $port -c unix_socket_directories='' -c shared_buffers=32MB -c dynamic_shared_memory_type=mmap" -w start >/dev/null
env -i PATH="$PATH" HOME="$dir" FIXTURE_PORT="$port" FIXTURE_MARKER="$marker" node <<'JS'
const {Client}=require('pg'),assert=require('node:assert/strict');
(async()=>{const port=Number(process.env.FIXTURE_PORT),db='native_legacy_cold_source_fixture',client=new Client({host:'127.0.0.1',port,user:'fixture',database:'postgres',ssl:false});await client.connect();const x=(await client.query("select current_user usr,inet_server_addr()::text addr,inet_server_port() port")).rows[0];assert.deepEqual(x,{usr:'fixture',addr:'127.0.0.1/32',port});await client.query('CREATE DATABASE '+db);await client.end();
const c=new Client({host:'127.0.0.1',port,user:'fixture',database:db,ssl:false});await c.connect();await c.query('CREATE TABLE legacy_cold_fixture_marker(marker text PRIMARY KEY)');await c.query('INSERT INTO legacy_cold_fixture_marker VALUES($1)',[process.env.FIXTURE_MARKER]);
await c.query("CREATE TABLE system_capacity_snapshots(id BIGSERIAL PRIMARY KEY,source TEXT NOT NULL,hostname TEXT,payload JSONB NOT NULL DEFAULT '{}'::jsonb,sampled_at TIMESTAMPTZ NOT NULL DEFAULT now(),created_at TIMESTAMPTZ NOT NULL DEFAULT now())");
await c.query("INSERT INTO system_capacity_snapshots(source,hostname,payload) VALUES('db_host_healthcheck','owned-test-only',$1::jsonb)",[JSON.stringify({database:{name:db},disks:[{path:'/var/lib/postgresql',totalBytes:256*1024**3,availableBytes:128*1024**3,usedBytes:128*1024**3}],ownedHostSimulation:true,syntheticFixtureOnly:true})]);await c.end()})().catch(e=>{console.error(e);process.exitCode=1})
JS
base="postgresql://fixture@127.0.0.1:$port"
env -i PATH="$PATH" HOME="$dir" NODE_ENV=production ADSECUTE_EPHEMERAL_DB_SEAM=1 ENABLE_RUNTIME_MIGRATIONS=1 DATABASE_URL="$base/native_legacy_cold_source_fixture" DATABASE_URL_UNPOOLED="$base/native_legacy_cold_source_fixture" DB_SSL_MODE=disable node --import tsx scripts/run-migrations.ts > "$dir/migrations.log" 2>&1 || { tail -100 "$dir/migrations.log"; exit 1; }
tail -10 "$dir/migrations.log"
env -i PATH="$PATH" HOME="$dir" FIXTURE_PORT="$port" node <<'JS'
const {Client}=require('pg');(async()=>{const c=new Client({host:'127.0.0.1',port:Number(process.env.FIXTURE_PORT),user:'fixture',database:'postgres',ssl:false});await c.connect();for(const d of ['native_legacy_cold_restore_a_fixture','native_legacy_cold_restore_b_fixture'])await c.query('CREATE DATABASE '+d+' TEMPLATE native_legacy_cold_source_fixture');await c.end()})().catch(e=>{console.error(e);process.exitCode=1})
JS
stress="${NATIVE_LEGACY_COLD_STRESS_FIXTURE:-}"
stresssha="${NATIVE_LEGACY_COLD_STRESS_SHA256:-}"
if [[ -n "$stress" ]]; then [[ "$stress" =~ ^/tmp/owned-legacy-stress-[a-zA-Z0-9]+/stress\.json$ && "$stresssha" =~ ^[a-f0-9]{64}$ ]] || exit 1; fi
env -i PATH="$PATH" HOME="$dir" NODE_ENV=test NATIVE_LEGACY_COLD_STRESS_FIXTURE="$stress" NATIVE_LEGACY_COLD_STRESS_SHA256="$stresssha" NATIVE_LEGACY_COLD_MARKER="$marker" NATIVE_LEGACY_COLD_SOURCE_FIXTURE="$base/native_legacy_cold_source_fixture" NATIVE_LEGACY_COLD_RESTORE_A_FIXTURE="$base/native_legacy_cold_restore_a_fixture" NATIVE_LEGACY_COLD_RESTORE_B_FIXTURE="$base/native_legacy_cold_restore_b_fixture" node --import tsx scripts/experiments/native-legacy-cold-pg-seam.ts
