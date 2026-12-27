// Run from the repo root with a trusted, dependency-ready previous checkout as the only argument.
// Two disposable PostgreSQL clusters and one independent HTTP receiver. Never use an existing database.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as socket } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const historical = "historical_0001";
const interrupted = "lost_response_0001";
const waiting = "waiting_0001";
const host = "127.0.0.1";
const log = record => console.log(JSON.stringify(record));
const backup = dir => join(dir, "database.dump");
const snapshot = dir => join(dir, "expected.json");

async function runCluster(dir, region, work) {
  const data = join(dir, region);
  const probe = socket();
  probe.listen(0, host);
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  execFileSync("initdb", ["--locale=C", "-E", "UTF8", "-U", "postgres", "-A", "trust", "-D", data]);
  const pg = (...args) => execFileSync("pg_ctl", ["-D", data, "-w", ...args]);
  pg("start", "-l", join(dir, region + ".log"), "-o", "-h " + host + " -p " + port + " -k " + dir);
  try {
    await work(port);
  } finally {
    pg("stop", "-m", "fast");
  }
  assert.equal(spawnSync("pg_isready", ["-h", host, "-p", String(port)]).status, 2);
}

async function rehearse(previous) {
  assert(previous, "Pass a trusted previous checkout with installed workspace dependencies");
  const fingerprint = root => createHash("sha256").update(readFileSync(resolve(root, "packages/server/src/worker.ts"))).digest("hex");
  const currentWorker = fingerprint(process.cwd());
  const previousWorker = fingerprint(previous);
  assert.notEqual(previousWorker, currentWorker, "the previous checkout must contain a different worker");
  log({ currentWorker, previousWorker });
  const dir = mkdtempSync("/tmp/connections-outage-");
  const receipts = [];
  let credential;
  const sink = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + credential) return res.writeHead(401).end();
    if (req.method === "GET") return res.end(JSON.stringify(receipts));
    let body = "";
    for await (const piece of req) body += piece;
    const { event, account } = JSON.parse(body);
    const receipt = { event, account, id: "receipt-" + (receipts.length + 1) };
    receipts.push(receipt);
    // The effect has committed. Keep the unkeyed acknowledgement open until the primary is lost.
    res.flushHeaders();
    if (event !== interrupted) res.end(JSON.stringify(receipt));
  });
  sink.listen(0, host);
  await once(sink, "listening");
  try {
    for (const region of ["primary", "standby"]) {
      credential = randomBytes(32).toString("hex");
      await runCluster(dir, region, async port => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--fixture"], {
          stdio: ["pipe", "inherit", "inherit", "ipc"], timeout: 90000,
          env: { PATH: process.env.PATH, TEST_DATABASE_ADMIN_URL: "postgresql://postgres@" + host + ":" + port + "/postgres" },
        });
        child.stdin.end(JSON.stringify({ region, port, dir, previous: resolve(previous), credential, sinkPort: sink.address().port }));
        const [code] = await once(child, "exit");
        assert.equal(code, 0, region);
      });
      if (region === "primary") {
        assert.deepEqual(receipts.map(r => r.event), [historical, interrupted]);
        log({ primaryOffline: true, pendingReceipt: receipts[1].id });
      }
    }
    assert.deepEqual(receipts.map(r => r.event), [historical, interrupted, waiting]);
    assert.equal(new Set(receipts.map(r => r.account)).size, 1);
    // Keep a failed recovery available for diagnosis. Remove only our successful, stopped clusters.
    rmSync(dir, { recursive: true });
    log({ effects: receipts.length, duplicates: 0, bothClustersStopped: true });
  } finally {
    sink.close();
    sink.closeAllConnections();
  }
}

async function tableCounts(pool) {
  const names = await pool.query("select schemaname,tablename from pg_tables where schemaname not in ('pg_catalog','information_schema') order by 1,2");
  const counts = {};
  for (const { schemaname, tablename } of names.rows) {
    assert.match(schemaname + tablename, /^[a-z0-9_]+$/i);
    const table = '"' + schemaname + '"."' + tablename + '"';
    counts[table] = (await pool.query("select count(*)::int as n from " + table)).rows[0].n;
  }
  return counts;
}

const queue = async pool => (await pool.query("select event_id,status,send_started_at is not null as started from deliveries order by event_id")).rows;
const day = 86400000;
const start = Date.parse("2026-11-01T00:00:00Z");
const history = { from: new Date(start - day), to: new Date(start + day), mode: "failed" };

async function fixture({ region, port, dir, previous, credential, sinkPort }) {
  assert.equal(process.env.TEST_DATABASE_ADMIN_URL, "postgresql://postgres@" + host + ":" + port + "/postgres");
  assert.equal(process.env.TEST_DB_PREFIX, undefined);
  assert.match(dir, /^\/tmp\/connections-outage-[A-Za-z0-9]+$/);
  assert(Number.isInteger(port) && Number.isInteger(sinkPort));
  const { createTestApp, fakeAdapter, evt, seedWorkspace } = await import("../packages/server/test/helpers.ts");
  const { runWorkerOnce } = await import("../packages/server/src/worker.ts");
  const { replayRange } = await import("../packages/server/src/replay.ts");
  const endpoint = "http://" + host + ":" + sinkPort;
  const receiving = Promise.withResolvers();
  let now = start;
  let account;
  function destination(makeAdapter) {
    const adapter = makeAdapter("fake_marketing", "marketing", { maxBatchSize: 10, requestsPerSecond: 100 }, { idempotent: () => false });
    adapter.send = async (items, ctx) => {
      const outcomes = [];
      for (const { eventId } of items) {
        const response = await fetch(endpoint, {
          method: "POST", headers: { authorization: "Bearer " + ctx.credentials.token },
          body: JSON.stringify({ account, event: eventId }), redirect: "error",
        });
        assert.equal(response.status, 200);
        if (eventId === interrupted) receiving.resolve();
        assert.equal((await response.json()).event, eventId);
        outcomes.push({ ok: true });
      }
      return { http: [], outcomes };
    };
    return adapter;
  }
  const app = await createTestApp({
    adapters: { fake_marketing: destination(fakeAdapter) }, cdpEnabled: true, now: () => new Date(now),
    credentials: { get: async () => ({ token: credential }) },
  });
  if (region === "primary") {
    const w = await seedWorkspace(app, { slug: "outage", scope: "marketing", destinations: [] });
    account = w.workspaceId;
    const post = async id => {
      const body = evt({ event_id: id, occurred_at: new Date(now - 1).toISOString(), consent: { scope: "marketing" } });
      assert.equal((await app.call("POST", "/v1/track", { key: w.writeKey, body })).status, 202);
    };
    await post(historical);
    now += day;
    const created = await app.call("POST", "/admin/v1/workspaces/outage/destinations", {
      admin: true, body: { type: "fake_marketing", name: "ads", enabled: true, config: {} },
    });
    assert.equal(created.status, 201);
    const dest = { id: created.json.id, workspaceId: account };
    assert.equal((await replayRange(app.deps, dest, history)).requeued, 1);
    assert.equal((await runWorkerOnce(app.deps)).delivered, 1);
    now += 31 * day;
    const { pruneOnce } = await import("../packages/server/src/lifecycle.ts");
    assert.equal((await pruneOnce(app.deps)).deliveries, 1);
    assert.equal((await replayRange(app.deps, dest, history)).past_retention, 1);
    await post(interrupted);
    const sender = runWorkerOnce(app.deps).then(() => assert.fail("unexpected acknowledgement"));
    await Promise.race([sender, receiving.promise]);
    await post(waiting);
    const before = await queue(app.pool);
    assert.deepEqual(before, [
      { event_id: interrupted, status: "in_flight", started: true },
      { event_id: waiting, status: "pending", started: false },
    ]);
    await app.app.flushLinks();
    const counts = await tableCounts(app.pool);
    execFileSync("pg_dump", ["--format=custom", "--no-password", "--file=" + backup(dir), app.url]);
    writeFileSync(snapshot(dir), JSON.stringify({ counts, before, dest, now }));
    log({ tables: Object.keys(counts).length, before });
    process.exit(0);
  }
  assert.equal(region, "standby");
  const saved = JSON.parse(readFileSync(snapshot(dir), "utf8"));
  account = saved.dest.workspaceId;
  now = saved.now + 600000;
  // The template provides only the restricted fixture role. Restore all schemas into an empty database.
  await app.pool.query("create database outage_restore owner connections_test_owner");
  await app.pool.query("alter database outage_restore set timezone to 'UTC'");
  const address = raw => new URL("/outage_restore", raw).href;
  execFileSync("pg_restore", ["--dbname", address(app.url), "--single-transaction", "--exit-on-error", "--no-password", backup(dir)]);
  const { createDb } = await import("../packages/server/src/db/client.ts");
  const inspect = createDb(address(app.url));
  const runtime = createDb(address(app.runtimeUrl));
  const role = await runtime.pool.query("select rolsuper,rolbypassrls from pg_roles where rolname=current_user");
  assert.deepEqual(role.rows, [{ rolsuper: false, rolbypassrls: false }]);
  assert.deepEqual(await tableCounts(inspect.pool), saved.counts);
  assert.deepEqual(await queue(inspect.pool), saved.before);
  const active = { ...app.deps, ...runtime };
  assert.equal((await replayRange(active, saved.dest, history)).past_retention, 1);
  // Roll back only the sender. Old cleanup and replay cannot interpret the new retention evidence.
  const prior = path => import(join(previous, "packages/server", path));
  const oldDb = (await prior("src/db/client.ts")).createDb(address(app.runtimeUrl));
  const oldAdapter = destination((await prior("test/helpers.ts")).fakeAdapter);
  const worker = await prior("src/worker.ts");
  const rolledBack = { ...active, ...oldDb, adapters: { fake_marketing: oldAdapter } };
  const tally = await worker.runWorkerOnce(rolledBack);
  assert.equal(tally.maybe_delivered, 1);
  assert.equal(tally.delivered, 1);
  assert.equal((await worker.runWorkerOnce(rolledBack)).claimed, 0);
  await oldDb.pool.end();
  const response = await fetch(endpoint, { headers: { authorization: "Bearer " + credential }, redirect: "error" });
  const matches = (await response.json()).filter(r => r.event === interrupted && r.account === account);
  assert.equal(matches.length, 1);
  const reason = "Verified " + matches[0].id;
  const uncertain = await inspect.pool.query("select id from deliveries where event_id=$1 and status='maybe_delivered'", [interrupted]);
  assert.equal(uncertain.rowCount, 1);
  const admin = (await import("../packages/server/src/app.ts")).createApp(active);
  const settlement = await admin.request("/admin/v1/workspaces/outage/destinations/" + saved.dest.id + "/settle-ambiguous", {
    method: "POST", headers: { authorization: "Bearer " + active.adminKey, "content-type": "application/json" },
    body: JSON.stringify({ resolution: "delivered", delivery_ids: [uncertain.rows[0].id], reason }),
  });
  assert.equal(settlement.status, 200);
  const settled = await inspect.pool.query("select id from delivery_log where delivery_id=$1 and outcome='delivered' and error=$2", [uncertain.rows[0].id, reason]);
  assert.equal(settled.rowCount, 1);
  assert.deepEqual((await queue(inspect.pool)).map(row => row.status), ["delivered", "delivered"]);
  assert.equal((await runWorkerOnce(active)).claimed, 0);
  assert.equal((await replayRange(active, saved.dest, history)).past_retention, 1);
  log({ matchedTables: Object.keys(saved.counts).length, rotatedCredential: true, olderWorkerSent: 1, settled: matches[0].id, requeued: 0 });
  await Promise.all([inspect.pool.end(), runtime.pool.end()]);
  await app.drop();
}

if (process.argv[2] === "--fixture") {
  assert(process.connected, "fixture mode requires the local rehearsal parent");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  process.disconnect();
  await fixture(JSON.parse(input));
} else {
  process.umask(0o077);
  await rehearse(process.argv[2]);
}
