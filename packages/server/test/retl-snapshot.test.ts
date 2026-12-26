import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { planInWarehouseDiff, postgresInWarehouseExecutor, runInWarehouseDiff } from "../src/warehouses/in-warehouse-diff.ts";
import { createTestDb } from "./helpers.ts";

const spec = {
  syncId: "members", dialect: "postgres", stateNamespace: ["syncs"],
  modelSql: "SELECT id, city, name, consent FROM members", primaryKeyColumn: "id",
  hashColumns: ["city", "name"], consentColumn: "consent", defaultConsentScope: "unknown", syncMode: "diff",
} as const;

async function fixture(ctx: TestContext) {
  const db = await createTestDb();
  const writer = await db.runtimePool.connect();
  ctx.after(async () => { writer.release(); await db.drop(); });
  await writer.query(`
    CREATE SCHEMA syncs;
    CREATE TABLE members (id int primary key, city text, name text, consent text);
    INSERT INTO members SELECT n, 'A', 'B', 'marketing' FROM generate_series(1,10) n;
    CREATE TABLE intents (id int PRIMARY KEY);
  `);
  return { writer, other: db.runtimePool, executor: postgresInWarehouseExecutor(writer), plan: planInWarehouseDiff(spec) };
}

it("keeps page data and consent tied to the same warehouse snapshot across concurrent updates", async ctx => {
  const { other, executor, plan } = await fixture(ctx);
  const rows: unknown[] = [];
  const first = await runInWarehouseDiff(executor, plan, { pageSize: 2, onBatch: async ({ index, deltas }) => {
    if (!index) await other.query("UPDATE members SET name = 'Changed', consent = 'denied'");
    for (const delta of deltas) {
      assert.ok(delta.change === "added");
      assert.equal(delta.row.consent, delta.consentScope);
      rows.push(delta.row.name);
    }
  } });
  assert.equal(first.batches, 5);
  assert.deepEqual(rows, Array(10).fill("B"));
  const next = await runInWarehouseDiff(executor, plan, { pageSize: 3, onBatch: async ({ deltas }) => {
    assert.ok(deltas.every(d => d.change === "updated" && d.consentScope === "denied" && d.row.name === "Changed"));
  } });
  assert.equal(next.updated, 10);
});

it("prevents another writer for the same model and rolls back both outbox and checkpoint on interruption", async ctx => {
  const { writer, other, executor, plan } = await fixture(ctx);
  await runInWarehouseDiff(executor, plan, { dryRun: true });
  await writer.query(plan.createStateTableSql);
  await writer.query(plan.createStageTableSql);
  const second = await other.connect();
  try {
    await assert.rejects(runInWarehouseDiff(executor, plan, { pageSize: 2, onBatch: async ({ index, deltas }) => {
      if (index === 1) {
        await assert.rejects(runInWarehouseDiff(postgresInWarehouseExecutor(second), plan), /already running/);
        throw new Error("interrupted after first page");
      }
      for (const delta of deltas) if (delta.change === "added") {
        await writer.query("INSERT INTO intents VALUES ($1)", [delta.row.id]);
      }
    } }), /interrupted after first page/);
  } finally { second.release(); }
  assert.equal((await writer.query("SELECT * FROM intents")).rowCount, 0);
  assert.equal((await writer.query("SELECT * FROM syncs.archway_retl_state")).rowCount, 0);
  const retried = await runInWarehouseDiff(executor, plan, { pageSize: 3, onBatch: async ({ deltas }) => {
    for (const delta of deltas) if (delta.change === "added") {
      await writer.query("INSERT INTO intents VALUES ($1)", [delta.row.id]);
    }
  } });
  assert.equal(retried.added, 10);
  assert.equal((await writer.query("SELECT * FROM intents")).rowCount, 10);
  assert.equal((await runInWarehouseDiff(executor, plan)).unchanged, 10);
});
