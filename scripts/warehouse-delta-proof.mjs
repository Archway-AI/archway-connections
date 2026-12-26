import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpus, loadavg } from "node:os";
import { createTestDb } from "../packages/server/test/helpers.ts";
import { planInWarehouseDiff, postgresInWarehouseExecutor, runInWarehouseDiff } from "../packages/server/src/warehouses/in-warehouse-diff.ts";

const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(admin?.hostname === "127.0.0.1" && !admin.search && admin.pathname === "/postgres" && !process.env.TEST_DB_PREFIX,
  "Use a disposable local PostgreSQL test cluster");
const sizes = process.argv.slice(2).map(Number);
if (!sizes.length) sizes.push(10_000);
assert.ok(sizes.every(n => [10_000, 50_000, 1_000_000].includes(n)));
const emit = data => console.log(JSON.stringify(data));
const db = await createTestDb();
const client = await db.runtimePool.connect();
const executor = postgresInWarehouseExecutor(client, { statementTimeoutMs: 600_000 });
const pageSize = 5000;
const key = id => createHash("sha256").update("s" + id).digest("hex");

async function trial(n, percent, pass, method, plan) {
  const changed = n * percent / 100;
  const replaced = changed / 10;
  const seen = new Uint8Array(n + replaced + 1);
  const removed = new Set();
  for (let id = 1; id <= replaced; id++) removed.add(key(id));
  const counts = { added: 0, updated: 0, removed: 0, unchanged: 0, withheld: 0 };
  function observe(row, change) {
    const id = row.id;
    assert.ok(Number.isSafeInteger(id) && id > replaced && id <= n + replaced && !seen[id]);
    seen[id] = 1;
    const expected = id > n ? "added" : id <= changed ? "updated" : "unchanged";
    if (change) assert.equal(change, expected);
    assert.equal(row.score, id % 97 + Number(expected !== "unchanged"));
    assert.equal(row.label, "plan-" + id + "-" + "x".repeat(128));
    assert.equal(row.consent, id % 7 ? "marketing" : "denied");
    counts[expected]++;
    if (expected !== "unchanged" && row.consent === "denied") counts.withheld++;
  }
  const wire = client.connection.stream;
  const bytes = wire.bytesRead;
  const start = performance.now();
  const cpu = process.cpuUsage();
  if (method === "full") {
    await client.query("BEGIN READ ONLY");
    await client.query("DECLARE reference_rows NO SCROLL CURSOR FOR SELECT id, label, score, consent FROM members");
    for (;;) {
      const { rows } = await client.query("FETCH FORWARD 5000 FROM reference_rows");
      for (const row of rows) observe(row);
      if (rows.length < pageSize) break;
    }
    for (let id = 1; id <= n; id++) if (!seen[id]) counts.removed++;
    await client.query("COMMIT");
  } else {
    const summary = await runInWarehouseDiff(executor, plan, { pageSize, dryRun: true, onBatch: async ({ deltas }) => {
      for (const delta of deltas) {
        if (delta.change === "removed") {
          assert.ok(removed.delete(delta.primaryKeyHash));
          counts.removed++;
        } else {
          assert.equal(delta.consentScope, delta.row.consent);
          observe(delta.row, delta.change);
        }
      }
    } });
    assert.equal(removed.size, 0);
    assert.equal(summary.rows_scanned, n);
    counts.unchanged = summary.unchanged;
  }
  const elapsed = performance.now() - start;
  const cpuTime = process.cpuUsage(cpu);
  const received = wire.bytesRead - bytes;
  assert.ok(received > 0);
  assert.deepEqual(counts, {
    added: replaced, removed: replaced, updated: changed - replaced, unchanged: n - changed,
    withheld: Math.floor(changed / 7) - Math.floor(replaced / 7) + Math.floor((n + replaced) / 7) - Math.floor(n / 7),
  });
  emit({ n, percent, pass, method, counts, elapsedMs: Math.round(elapsed), received,
    nodeCpuMs: Math.round((cpuTime.user + cpuTime.system) / 1000), rss: process.memoryUsage().rss });
}

try {
  emit({ node: process.version, postgres: (await client.query("SHOW server_version")).rows[0].server_version,
    cores: cpus().length, cpu: cpus()[0].model, load: loadavg(), pageSize });
  await client.query("CREATE SCHEMA syncs");
  await client.query("SET work_mem = '64MB'");
  await client.query("CREATE TEMP TABLE members(id integer primary key, label text, score int, consent text)");
  for (const n of sizes) {
    await client.query("TRUNCATE members");
    await client.query(`INSERT INTO members SELECT i, 'plan-'||i||'-'||repeat('x',128), i%97,
      CASE WHEN i%7=0 THEN 'denied' ELSE 'marketing' END FROM generate_series(1,$1::int) i`, [n]);
    await client.query("ANALYZE members");
    const plan = planInWarehouseDiff({ dialect: "postgres", stateNamespace: ["syncs"], syncId: "qualification_" + n,
      modelSql: "SELECT id, label, score, consent FROM members", primaryKeyColumn: "id",
      hashColumns: ["label", "score"], consentColumn: "consent", defaultConsentScope: "unknown", syncMode: "diff" });
    const baseline = await runInWarehouseDiff(executor, plan, { pageSize });
    assert.equal(baseline.added, n);
    emit({ n, baseline });
    let previous = 0;
    for (const percent of [0, 1, 100]) {
      const changed = n * percent / 100;
      const replaced = changed / 10;
      await client.query("DELETE FROM members WHERE id <= $1", [replaced]);
      await client.query("UPDATE members SET score = id%97 + 1 WHERE id <= $1", [changed]);
      await client.query(`INSERT INTO members SELECT i, 'plan-'||i||'-'||repeat('x',128), i%97+1,
        CASE WHEN i%7=0 THEN 'denied' ELSE 'marketing' END FROM generate_series($1::int,$2::int) i`, [n + previous + 1, n + replaced]);
      previous = replaced;
      await client.query("ANALYZE members");
      const trials = percent === 1 ? 5 : 1;
      for (let pass = percent === 1 ? 0 : 1; pass <= trials; pass++) {
        for (const method of pass % 2 ? ["full", "delta"] : ["delta", "full"]) await trial(n, percent, pass, method, plan);
      }
    }
  }
} finally {
  client.release();
  await db.drop();
}
