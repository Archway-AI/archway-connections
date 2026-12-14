// The chaos and load run: `pnpm chaos --events 1000000`. See docs/load.md for what it proves and how to read the result.
//
// Processes: Postgres (a container you start: see docs/load.md), four fake vendors (one process), API processes, worker processes (killed and respawned), and this
// orchestrator, which also runs the producers. Producers send events through the real HTTP API (POST /v1/batch, 100 per request) and retry every failure until it is accepted.
// Faults: 5xx, 429, timeouts (response lost before or after the vendor processed), vendor outages, a 429 storm, worker SIGKILL and SIGTERM, a clean database restart and a
// database kill -9. The run ends when every delivery has finished; then the reconciliation compares what the vendors received with what the database says.
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { createDb, runMigrations } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";
import { destinations, sources, workspaces } from "../src/db/schema.ts";
import { queueGauges } from "../src/metrics.ts";
import { VENDORS, idOf, shardEvent } from "./common.ts";

const exec = promisify(execFile);
const arg = (name: string, d: string): string => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1]! : d; };
const flag = (name: string): boolean => process.argv.includes(`--${name}`);
const N = Number(arg("events", "10000"));
const WORKERS = Number(arg("workers", "4"));
const APIS = Number(arg("apis", "2"));
const PRODUCERS = Number(arg("producers", "8"));
const BATCH = 100;
const PG_CONTAINER = arg("pg-container", "connections-chaos-pg");
const ADMIN_URL = arg("admin-url", "postgresql://postgres:chaos@127.0.0.1:54419/postgres");
const LABEL = arg("label", `${N}`);
const KILL_EVERY_S = Number(arg("kill-every", "40"));
const PORT_VENDORS = 9300;
const PORT_API = 9400;
const PORT_WORKER = 9500;
const OUT = arg("out", `${os.homedir()}/Projects/artifacts/archway-connections/chaos-${LABEL}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const CHAOS = !flag("no-chaos");
mkdirSync(OUT, { recursive: true });

const SHARD = Math.floor(N / PRODUCERS);
const PEOPLE = Math.max(10, Math.min(20_000, Math.floor(SHARD / 10)));
const TOTAL = SHARD * PRODUCERS; // the exact number of events
const t0 = Date.now();
const log = (msg: string, extra: Record<string, unknown> = {}) => { const line = JSON.stringify({ t: +((Date.now() - t0) / 1000).toFixed(1), msg, ...extra }); console.log(line); timeline.push(line); };
const timeline: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const workerEnv = {
  WORKER_LEASE_MS: "15000", WORKER_BACKOFF_BASE_MS: "2000", WORKER_BACKOFF_CAP_MS: "20000", WORKER_CONCURRENCY: "8", WORKER_POLL_MS: "200", WORKER_SHUTDOWN_GRACE_MS: "8000",
  BREAKER_THRESHOLD: "5", BREAKER_OPEN_MS: "5000", BREAKER_CAP_MS: "20000", DB_POOL_MAX: "12",
};

async function main() {
  // --- database
  const dbName = `chaos_${Date.now()}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  await admin.end();
  const dbUrl = ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`);
  const { db, pool } = createDb(dbUrl, { max: 4 });
  await runMigrations(db);
  const writeKey = `wk_${randomBytes(18).toString("hex")}`;
  const [ws] = await db.insert(workspaces).values({ slug: "chaos", name: "chaos" }).returning();
  const [source] = await db.insert(sources).values({ workspaceId: ws!.id, kind: "http", name: "chaos-web", keyPrefix: writeKey.slice(0, 7), keyHash: createHash("sha256").update(writeKey).digest("hex"), defaultConsentScope: "marketing", rateLimitPerMinute: 2_000_000_000 }).returning();
  const destIds: Record<string, string> = {};
  for (const v of VENDORS) { const [d] = await db.insert(destinations).values({ workspaceId: ws!.id, type: v.type, name: v.type, enabled: true, maxConcurrency: 8 }).returning(); destIds[v.type] = d!.id; }
  log("database ready", { db: dbName, source: source!.id });

  // --- processes
  const children = new Set<ChildProcess>();
  const spawnChild = (name: string, script: string, env: Record<string, string>): ChildProcess => {
    const c = spawn(process.execPath, [new URL(script, import.meta.url).pathname], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const out = createWriteStream(`${OUT}/${name}.log`, { flags: "a" });
    c.stdout.pipe(out); c.stderr.pipe(out);
    children.add(c);
    c.once("exit", () => children.delete(c));
    return c;
  };
  const common = { DATABASE_URL: dbUrl, CONNECTIONS_SECRET_KEY: randomBytes(32).toString("base64"), CONNECTIONS_ADMIN_KEY: "chaos-admin-key-0123456789", CONNECTIONS_MIGRATE: "0", CHAOS_VENDOR_BASE_PORT: String(PORT_VENDORS) };
  const vendorsProc = spawnChild("vendors", "./vendors.ts", { CHAOS_EVENTS: String(TOTAL), CHAOS_PEOPLE_TOTAL: String(PEOPLE * PRODUCERS), CHAOS_VENDOR_BASE_PORT: String(PORT_VENDORS), CHAOS_FAULTS: arg("faults", "{}") });
  void vendorsProc;
  for (let i = 0; i < APIS; i++) spawnChild(`api-${i}`, "./api-proc.ts", { ...common, PORT: String(PORT_API + i) });
  const waitUp = async (url: string) => { for (let i = 0; i < 200; i++) { try { const r = await fetch(url); if (r.status < 500 || r.status === 503) return; } catch { /* not up yet */ } await sleep(100); } throw new Error(`${url} never came up`); };
  for (let i = 0; i < APIS; i++) await waitUp(`http://127.0.0.1:${PORT_API + i}/healthz`);

  type Slot = { proc: ChildProcess | null; startedAt: number; aliveMs: number; spawns: number };
  const slots: Slot[] = Array.from({ length: WORKERS }, () => ({ proc: null, startedAt: 0, aliveMs: 0, spawns: 0 }));
  const kills = { sigkill: 0, sigterm: 0 };
  let finishing = false;
  const startWorker = (i: number) => {
    const s = slots[i]!;
    s.startedAt = Date.now(); s.spawns++;
    const c = spawnChild(`worker-${i}`, "./worker-proc.ts", { ...common, ...workerEnv, WORKER_METRICS_PORT: String(PORT_WORKER + i) });
    s.proc = c;
    c.once("exit", () => { s.aliveMs += Date.now() - s.startedAt; s.proc = null; if (!finishing) startWorker(i); });
  };
  for (let i = 0; i < WORKERS; i++) startWorker(i);
  log("processes started", { workers: WORKERS, apis: APIS, producers: PRODUCERS });

  // --- producers
  let acked = 0;
  let ingestDoneAt = 0;
  let ingestRetries = 0;
  let rejected = 0;
  const ingestStart = Date.now();
  const nowIso = new Date().toISOString();
  const producer = async (shard: number) => {
    for (let j = 0; j < SHARD; j += BATCH) {
      const events = Array.from({ length: Math.min(BATCH, SHARD - j) }, (_, k) => shardEvent(shard, j + k, SHARD, PEOPLE, nowIso));
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(`http://127.0.0.1:${PORT_API + ((shard + attempt) % APIS)}/v1/batch`, { method: "POST", headers: { authorization: `Bearer ${writeKey}`, "content-type": "application/json" }, body: JSON.stringify({ events }), signal: AbortSignal.timeout(60_000) });
          if (res.status === 202) { const body = (await res.json()) as { accepted: number; rejected: number }; rejected += body.rejected; break; }
          await res.text();
        } catch { /* connection refused or reset during a restart: retry */ }
        ingestRetries++;
        await sleep(Math.min(100 * 2 ** Math.min(attempt, 5), 3000));
      }
      acked += events.length;
    }
  };
  const producers = Array.from({ length: PRODUCERS }, (_, s) => producer(s)).map((p) => p.then(() => { if (acked >= TOTAL && !ingestDoneAt) { ingestDoneAt = Date.now(); log("ingest complete", { events: acked, seconds: +((ingestDoneAt - ingestStart) / 1000).toFixed(1), retries: ingestRetries }); } }));

  // --- monitor: queue lag and vendor throughput samples
  const monitor = new pg.Pool({ connectionString: dbUrl, max: 1 });
  monitor.on("error", () => undefined);
  type Sample = { t: number; acked: number; lag: Record<string, number>; pending: number; processed: number };
  const samples: Sample[] = [];
  const vendorStats = async (): Promise<number> => { let total = 0; for (let i = 0; i < VENDORS.length; i++) { try { total += ((await (await fetch(`http://127.0.0.1:${PORT_VENDORS + i}/stats`)).json()) as { items_processed: number }).items_processed; } catch { /* ignore */ } } return total; };
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      await sleep(10_000);
      try {
        const rows = await queueGauges(createFor(monitor), new Date());
        const lag: Record<string, number> = {}; let pending = 0;
        for (const r of rows) { lag[r.type] = r.lag_s ?? 0; pending += r.pending + r.in_flight; }
        samples.push({ t: +((Date.now() - t0) / 1000).toFixed(0), acked, lag, pending, processed: await vendorStats() });
      } catch { samples.push({ t: +((Date.now() - t0) / 1000).toFixed(0), acked, lag: { db_unreachable: 1 }, pending: -1, processed: await vendorStats() }); }
    }
  })();
  function createFor(p: pg.Pool) { return createDbFromPool(p); }

  // --- faults
  const dbEvents: { kind: string; at: number; downSeconds: number }[] = [];
  const dbDown = async (kind: "restart" | "kill") => {
    const start = Date.now();
    log(`database ${kind}`, { acked });
    if (kind === "restart") await exec("docker", ["restart", PG_CONTAINER]);
    else { await exec("docker", ["kill", "--signal", "KILL", PG_CONTAINER]); await exec("docker", ["start", PG_CONTAINER]); }
    for (let i = 0; i < 600; i++) { try { const c = new pg.Client({ connectionString: dbUrl }); await c.connect(); await c.query("select 1"); await c.end(); break; } catch { await sleep(250); } }
    const down = +((Date.now() - start) / 1000).toFixed(1);
    dbEvents.push({ kind, at: +((start - t0) / 1000).toFixed(0), downSeconds: down });
    log(`database back after ${kind}`, { seconds: down });
  };
  const outage = async (vi: number, mode: "500" | "429", ms: number) => { log(`vendor ${VENDORS[vi]!.type} ${mode === "500" ? "outage" : "429 storm"}`, { ms }); await fetch(`http://127.0.0.1:${PORT_VENDORS + vi}/outage?mode=${mode}&ms=${ms}`); };
  const done = { restart: false, kill: false, outC: false, stormD: false, outA: false };
  let lastKill = Date.now();
  const controller = setInterval(() => {
    if (!CHAOS || finishing) return;
    const progress = acked / TOTAL;
    if (!done.outA && progress >= 0.15) { done.outA = true; void outage(0, "500", 20_000); }
    if (!done.restart && progress >= 0.25) { done.restart = true; void dbDown("restart"); }
    if (!done.outC && progress >= 0.35) { done.outC = true; void outage(2, "500", 40_000); }
    if (!done.stormD && progress >= 0.5) { done.stormD = true; void outage(3, "429", 20_000); }
    if (!done.kill && progress >= 0.6) { done.kill = true; void dbDown("kill"); }
    if (Date.now() - lastKill > KILL_EVERY_S * 1000) {
      lastKill = Date.now();
      const i = Math.floor(Math.random() * WORKERS);
      const graceful = (kills.sigkill + kills.sigterm) % 4 === 3;
      const p = slots[i]!.proc;
      if (p) { p.kill(graceful ? "SIGTERM" : "SIGKILL"); if (graceful) kills.sigterm++; else kills.sigkill++; log(`worker ${i} ${graceful ? "SIGTERM" : "SIGKILL"}`, { acked }); }
    }
  }, 1000);

  await Promise.all(producers);
  // --- drain
  const stillWorking = async (): Promise<number> => { try { return Number((await monitor.query("select count(*)::int as n from deliveries where status in ('pending','in_flight')")).rows[0].n); } catch { return -1; } };
  const drainStart = Date.now();
  for (let waited = 0; waited < 3 * 3600; waited += 5) {
    const left = await stillWorking();
    if (left === 0) break;
    if (waited % 30 === 0) log("draining", { left });
    await sleep(5000);
  }
  const drainedAt = Date.now();
  log("drained", { seconds: +((drainedAt - drainStart) / 1000).toFixed(1) });
  clearInterval(controller);
  sampling = false;
  await sampler;

  // --- stop workers (this also exercises graceful shutdown), then reconcile
  finishing = true;
  for (const s of slots) s.proc?.kill("SIGTERM");
  await sleep(1500);
  for (const s of slots) if (s.proc) { s.proc.kill("SIGKILL"); }
  const summary = await reconcile(monitor, destIds, ws!.id, drainStart, ingestStart, ingestDoneAt, drainedAt, samples, dbEvents, kills, slots, ingestRetries, rejected);
  writeFileSync(`${OUT}/timeline.log`, timeline.join("\n") + "\n");
  writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2) + "\n");
  log("summary written", { path: `${OUT}/summary.json` });
  console.log(JSON.stringify(summary.verdict, null, 2));
  for (const c of children) c.kill("SIGKILL");
  await monitor.end().catch(() => undefined);
  await pool.end();
  process.exit(summary.verdict.ok ? 0 : 1);
}

function createDbFromPool(p: pg.Pool) { return drizzle(p, { schema }); }

async function reconcile(monitor: pg.Pool, destIds: Record<string, string>, workspaceId: string, drainStart: number, ingestStart: number, ingestDoneAt: number, drainedAt: number, samples: { t: number; acked: number; lag: Record<string, number>; pending: number; processed: number }[], dbEvents: unknown[], kills: unknown, slots: { aliveMs: number; spawns: number }[], ingestRetries: number, rejected: number) {
  const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> => (await monitor.query(text, values)).rows as T[];
  const status = await q<{ type: string; status: string; n: number }>("select d.type, x.status, count(*)::int as n from deliveries x join destinations d on d.id = x.destination_id where x.workspace_id = $1 group by 1,2 order by 1,2", [workspaceId]);
  const events = (await q<{ n: number }>("select count(*)::int as n from events where workspace_id = $1", [workspaceId]))[0]!.n;
  const wrongFanout = (await q<{ n: number }>(`select count(*)::int as n from (select e.id from events e left join deliveries d on d.event_row_id = e.id where e.workspace_id = $1 group by e.id having count(d.id) <> ${VENDORS.length}) x`, [workspaceId]))[0]!.n;
  const log = (await q<{ outcome: string; n: number }>("select outcome, count(*)::int as n from delivery_log where workspace_id = $1 group by 1 order by 1", [workspaceId]));
  const sizes = (await q<{ t: string; size: string }>("select relname as t, pg_size_pretty(pg_total_relation_size(oid)) as size from pg_class where relname in ('events','deliveries','delivery_log')"));
  const vendorLedgers: Record<string, unknown> = {};
  const dupClass: Record<string, { rawExtra: number; dupEvents: number; explainedByAttempts: number; unexplained: number; afterConfirmed: number }> = {};
  let lost = 0; let effective = 0; let rawExtra = 0; let unexplained = 0; let afterConfirmed = 0; let violations = 0;
  for (const [i, v] of VENDORS.entries()) {
    const led = (await (await fetch(`http://127.0.0.1:${PORT_VENDORS + i}/ledger?dups=1`)).json()) as { lost: number; effective: number; rawExtra: number; dupEvents: number; dups: number[][]; violations: number; stats: Record<string, number>; t0: number };
    const { dups, ...rest } = led;
    vendorLedgers[v.type] = rest;
    lost += led.lost; effective += led.effective; rawExtra += led.rawExtra; violations += led.violations;
    let explained = 0; let unex = 0; let after = 0;
    for (let s = 0; s < dups.length; s += 5000) {
      const part = dups.slice(s, s + 5000);
      const rows = await q<{ event_id: string; attempts: number; dat: number }>("select event_id, attempts, (extract(epoch from delivered_at) * 1000)::float8 as dat from deliveries where destination_id = $1 and event_id = any($2)", [destIds[v.type], part.map((d) => idOf(d[0]!))]);
      const by = new Map(rows.map((r) => [r.event_id, r]));
      for (const [idx, , lastAt] of part as [number, number, number][]) {
        const r = by.get(idOf(idx));
        if (!r || r.attempts <= 1) unex++; else explained++;
        if (r && lastAt + led.t0 > r.dat + 5) after++;
      }
    }
    dupClass[v.type] = { rawExtra: led.rawExtra, dupEvents: led.dupEvents, explainedByAttempts: explained, unexplained: unex, afterConfirmed: after };
    unexplained += unex; afterConfirmed += after;
  }
  const delivered = status.filter((s) => s.status === "delivered").reduce((n, s) => n + s.n, 0);
  const dead = status.filter((s) => s.status === "dead").reduce((n, s) => n + s.n, 0);
  const notDelivered = status.filter((s) => s.status !== "delivered").reduce((n, s) => n + s.n, 0);
  const aliveSeconds = slots.reduce((n, s) => n + s.aliveMs, 0) / 1000;
  const lagValues = samples.flatMap((s) => Object.entries(s.lag).filter(([k]) => k !== "db_unreachable").map(([, v]) => v)).sort((a, b) => a - b);
  const lagAfterIngest = samples.filter((s) => s.t * 1000 > ingestDoneAt - ingestStart + 0).flatMap((s) => Object.values(s.lag));
  // Peak delivery rate: the best 30 s window of the vendors' processed-items counter (includes re-sends).
  let peak = 0;
  for (let i = 0; i < samples.length; i++) for (let j = i + 1; j < samples.length; j++) { const dt = samples[j]!.t - samples[i]!.t; if (dt >= 30 && samples[i]!.processed >= 0 && samples[j]!.processed >= samples[i]!.processed) { peak = Math.max(peak, (samples[j]!.processed - samples[i]!.processed) / dt); break; } }
  const expected = events * VENDORS.length;
  const verdict = {
    ok: lost === 0 && dead === 0 && notDelivered === 0 && wrongFanout === 0 && unexplained === 0 && violations === 0 && events === TOTAL && rejected === 0,
    events_sent: TOTAL, events_stored: events, events_without_full_fanout: wrongFanout, rejected_by_ingest: rejected,
    deliveries_expected: expected, deliveries_delivered: delivered, dead_letters: dead, not_delivered: notDelivered,
    lost_at_vendors: lost, effective_deliveries_at_vendors: effective,
    raw_resends_at_vendors: rawExtra, resends_unexplained_by_attempts: unexplained, resends_after_db_confirmed_delivered: afterConfirmed, ordering_violations: violations,
  };
  return {
    verdict,
    run: { events: TOTAL, vendors: VENDORS.length, workers: WORKERS_COUNT(slots), producers: PRODUCERS, apis: APIS, git: (await exec("git", ["rev-parse", "--short", "HEAD"])).stdout.trim(), node: process.version, cpus: os.cpus().length, started: new Date(t0).toISOString(), worker_env: workerEnv },
    timing: { ingest_seconds: +((ingestDoneAt - ingestStart) / 1000).toFixed(1), ingest_events_per_second: Math.round(TOTAL / ((ingestDoneAt - ingestStart) / 1000)), drain_after_ingest_seconds: +((drainedAt - ingestDoneAt) / 1000).toFixed(1), total_seconds: +((drainedAt - ingestStart) / 1000).toFixed(1), ingest_retries: ingestRetries },
    throughput: {
      worker_alive_seconds: +aliveSeconds.toFixed(0), worker_spawns: slots.map((s) => s.spawns),
      deliveries_per_second_overall: Math.round(delivered / ((drainedAt - ingestStart) / 1000)),
      deliveries_per_second_per_worker_average: +(delivered / aliveSeconds).toFixed(1),
      peak_30s_deliveries_per_second_all_workers: Math.round(peak), peak_30s_deliveries_per_second_per_worker: +(peak / WORKERS_COUNT(slots)).toFixed(1),
    },
    lag_seconds: { samples: samples.length, p50: lagValues[Math.floor(lagValues.length * 0.5)] ?? 0, p95: lagValues[Math.floor(lagValues.length * 0.95)] ?? 0, max: lagValues.at(-1) ?? 0, max_after_ingest_complete: Math.max(0, ...lagAfterIngest) },
    faults: { database: dbEvents, worker_kills: kills, vendors: vendorLedgers },
    duplicates_by_vendor: dupClass,
    delivery_status: status, delivery_log_outcomes: log, table_sizes: sizes,
    samples,
  };
}
const WORKERS_COUNT = (slots: unknown[]) => slots.length;

await main();
