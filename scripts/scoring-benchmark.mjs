// SPDX-License-Identifier: Apache-2.0
// Run from the candidate root. See docs/scoring.md for the two comparison checkouts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, loadavg } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(admin?.hostname === "127.0.0.1" && admin.pathname === "/postgres" && !admin.password &&
  !admin.search && !process.env.TEST_DB_PREFIX, "Use an isolated local PostgreSQL test cluster");
const [baseline, fallback] = process.argv.slice(2);
assert.ok(baseline && fallback, "Supply the original checkout and a copy without the scoring Wasm file");
const emit = row => console.log(JSON.stringify(row));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const engines = [];
for (const [name, root] of [["original", baseline], ["candidate", "."], ["fallback", fallback]]) {
  const file = path => pathToFileURL(resolve(root, path));
  const binary = file("packages/cdp/wasm/archway_cdp_scoring.wasm");
  const caller = file("packages/server/src/cdp/scores.ts");
  const resolved = createRequire(caller).resolve("@archwayai/connections-cdp");
  assert.equal(realpathSync(resolved), realpathSync(file("packages/cdp/src/index.ts")), "Server linked outside the trial tree");
  const scoring = await import(file("packages/cdp/src/scoring.ts"));
  const helpers = await import(file("packages/server/test/helpers.ts"));
  const expected = name === "fallback" ? "typescript" : "wasm";
  if (name === "fallback") assert.throws(() => readFileSync(binary), { code: "ENOENT" });
  const hash = name === "fallback" ? null : digest(readFileSync(binary));
  assert.equal(scoring.createCohortScorer().engine, expected);
  engines.push({ name, scoring, helpers, expected, hash, callerHash: digest(readFileSync(caller)) });
}
assert.notEqual(engines[0].hash, engines[1].hash, "Supply the pre-change Wasm checkout");
assert.equal(engines[1].callerHash, engines[2].callerHash, "Fallback must use the same score writer");
emit({ node: process.version, cpu: cpus()[0].model, cores: cpus().length, load: loadavg(),
  callers: Object.fromEntries(engines.map(e => [e.name, e.callerHash])),
  binaries: Object.fromEntries(engines.map(e => [e.name, e.hash])) });

function compare(value, reference) {
  if (typeof reference === "number" && !Number.isInteger(reference)) {
    assert.ok(typeof value === "number" && Math.abs(value - reference) <= 1e-9, `Mismatch ${value} vs ${reference}`);
    return;
  }
  if (reference === null || typeof reference !== "object") return assert.equal(value, reference);
  assert.deepEqual(Object.keys(value), Object.keys(reference));
  for (const key of Object.keys(reference)) compare(value[key], reference[key]);
}

// All six permutations put each engine first and last twice. The warm-up is never timed for a claim.
const order = [[0,1,2],[0,1,2],[2,1,0],[1,2,0],[0,2,1],[2,0,1],[1,0,2]];
async function trials(workload, rows, run) {
  let reference;
  for (const [round, sequence] of order.entries()) {
    for (const [position, i] of sequence.entries()) {
      const { output, ...metrics } = await run(engines[i]);
      if (!reference) reference = output;
      if (i === 2) compare(output, reference);
      else assert.deepEqual(output, reference);
      emit({ workload, rows, round, position, name: engines[i].name, ...metrics, matched: true });
    }
  }
}

function start() {
  const cpu = process.cpuUsage();
  const begin = performance.now();
  return () => {
    const elapsedMs = performance.now() - begin;
    const used = process.cpuUsage(cpu);
    return { elapsedMs, cpuMs: (used.user + used.system) / 1000, rssBytes: process.memoryUsage().rss };
  };
}

async function cohort(size, shape) {
  const input = Array.from({ length: size }, (_, i) => {
    const frequency = shape === "distinct" ? i : i % 5;
    // Rotate whole groups of five so every frequency sees the same mixture of ages.
    const wholeDays = shape === "repeated" || (shape === "mixed" && Math.floor(i / 5) % 5 !== 0);
    const fraction = shape === "mixed" ? (i + 1) / (size + 1) : i / (size + 1);
    const age = 45 + i % 91 + (wholeDays ? 0 : fraction);
    return {
      rfm: { recencyDays: i % 91, frequencyCount: frequency + 1, monetaryNet: 100 + i % 791 },
      clv: { frequency, recency: frequency ? i % 30 : 0, age, monetaryAvg: 10 + i % 791 },
      engagement: { verifiedOpens: i % 9, humanClicks: i % 3, sessions: i % 23, purchases: frequency + 1 },
      localHours: Array.from({ length: 24 }, (_, h) => h === i % 24 ? 1 + i % 7 : 0),
    };
  });
  await trials(shape, size, async ({ scoring, expected }) => {
    const stop = start();
    const scorer = scoring.createCohortScorer();
    scorer.push(input);
    const fit = scorer.calibrate();
    const scores = scorer.score(input);
    const metrics = stop();
    assert.equal(scorer.engine, expected);
    assert.equal(fit.rows, size);
    assert.equal(scores.length, size);
    return { ...metrics, engine: scorer.engine, output: { fit, scores } };
  });
}

async function api(size) {
  const apps = new Map();
  try {
    for (const engine of engines) {
      const app = await engine.helpers.createTestApp({ cdpEnabled: true });
      apps.set(engine, app);
      const { workspaceId } = await engine.helpers.seedWorkspace(app, { slug: "scoring" });
      await app.pool.query(`INSERT INTO cdp_profiles (workspace_id,profile_id,created_at)
        SELECT $1,md5(i::text)::uuid,'2025-01-01' FROM generate_series(1,$2::int) i`, [workspaceId, size]);
      await app.pool.query(`INSERT INTO commerce_orders (workspace_id,profile_id,order_id,status,currency,total_minor,created_at)
        SELECT $1,md5(i::text)::uuid,concat(i,'-',j),'paid','USD',1000+i%791,
               '2026-01-01'::timestamptz + i * interval '43 seconds' + j * interval '1 day'
        FROM generate_series(1,$2::int) i CROSS JOIN LATERAL generate_series(0,i%5) j WHERE i%7<>0`, [workspaceId, size]);
      await app.pool.query("ANALYZE cdp_profiles, commerce_orders");
    }
    await trials("api", size, async engine => {
      const app = apps.get(engine);
      const stop = start();
      const response = await app.call("POST", "/admin/v1/workspaces/scoring/cdp/scores/compute", {
        admin: true, body: { asOf: "2026-06-26T00:00:00Z", currency: "USD" },
      });
      const metrics = stop();
      assert.equal(response.status, 200);
      const { engine: used, scanned, scored, persisted, calibration } = response.json;
      assert.equal(used, engine.expected);
      assert.equal(scanned, size);
      assert.equal(scored, size);
      assert.equal(persisted, size * engine.scoring.SCORE_KEYS.length);
      const { rows } = await app.pool.query(`SELECT p.profile_id, p.traits_cache, jsonb_object_agg(t.trait_key,t.value_json) AS traits
        FROM cdp_profiles p JOIN cdp_profile_computed_traits t USING(workspace_id,profile_id)
        GROUP BY p.profile_id,p.traits_cache ORDER BY p.profile_id`);
      assert.equal(rows.length, size);
      for (const row of rows) assert.deepEqual(row.traits_cache, row.traits);
      assert.equal(rows.filter(r => r.traits.predicted_orders_90d === null).length, Math.floor(size / 7));
      return { ...metrics, engine: used, persisted, output: { calibration, rows } };
    });
  } finally {
    for (const app of apps.values()) await app.drop();
  }
}

for (const size of [1, 500, 2500]) await api(size);
for (const size of [1, 500, 10000]) await cohort(size, "fractional");
await cohort(10000, "repeated");
await cohort(10000, "mixed");
await cohort(500, "distinct");
emit({ complete: true, load: loadavg() });
