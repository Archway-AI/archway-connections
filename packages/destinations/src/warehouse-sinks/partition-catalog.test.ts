import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import { buildObjectBatch, mapWarehouseRow, objectStorageSinkConfig, openPartitionCatalog } from "./index.ts";
import type { WarehouseEventRow } from "./index.ts";

const workspace = "0198a000-0000-7000-8000-000000000001";
const config = objectStorageSinkConfig.parse({ provider: "s3", region: "us-east-1", bucket: "test-objects" });
const batch = (...rows: WarehouseEventRow[]) => buildObjectBatch(config.prefix, rows, key => "s3://test-objects/" + key);
function event(i: number, hour = 10, retryMs = 0): WarehouseEventRow {
  const now = new Date(Date.parse("2026-12-06T12:00:00Z") + retryMs);
  const parsed = parseEvent({
    event_id: "catalog_event_" + i, event_name: "page_view", occurred_at: `2026-12-06T${hour}:01:00Z`,
    identity: { instance_id: "browser-" + i },
  }, { now, consent: { scope: "analytics" } });
  assert(parsed.ok);
  const mapped = mapWarehouseRow({ ...parsed.event, tenant_id: workspace }, now);
  assert(mapped.kind === "item");
  return mapped.item as WarehouseEventRow;
}

test("a staged partition rejects a different location, workspace, row set or hour before publishing anything", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = openPartitionCatalog(db, workspace, config);
  const other = openPartitionCatalog(db, "other", config);
  const first = event(1);
  const data = batch(first);
  const stage = (b: typeof data) => store.stage(b.dataKey, b.body);
  assert.throws(() => other.stage(data.dataKey, data.body));
  assert.throws(() => stage(batch(first, event(2, 11))));
  assert.throws(() => stage(batch(first, first)));
  assert.throws(() => stage(batch({ ...first, consent_scope: "denied" })));
  assert.throws(() => stage(batch({ ...first, event_id: "modified" })));
  assert.throws(() => store.stage("wrong/key", data.body));
  assert.throws(() => store.stage(data.dataKey, data.body.slice(0, 30)));
  assert.deepEqual(store.pending(), []);
  assert.equal(stage(data), data.manifestKey);
  assert.throws(() => other.commit(data.manifestKey, data.manifest));
  assert.throws(() => store.commit(data.manifestKey, data.manifest.replace("test-objects", "another-bucket")));
  assert.throws(() => store.commit(data.manifestKey, batch(event(1, 10, 1000)).manifest));
  assert.throws(() => store.commit("unknown", data.manifest));
  assert.deepEqual(store.pending(), [{ manifestKey: data.manifestKey, dataKey: data.dataKey }]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM warehouse_events").get()!.n, 0);
  assert.equal(store.commit(data.manifestKey, data.manifest), 1);
  assert.equal(store.commit(data.manifestKey, data.manifest), 0);
});

test("a writer failure rolls back all rows and the receipt, then only that manifest needs recovery", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = openPartitionCatalog(db, workspace, config);
  const data = batch(event(10), event(11));
  store.stage(data.dataKey, data.body);
  db.exec(`CREATE TRIGGER interrupted_commit BEFORE UPDATE OF state ON warehouse_batches
    WHEN NEW.state='committed' BEGIN SELECT RAISE(ABORT,'inject commit failure'); END`);
  assert.throws(() => store.commit(data.manifestKey, data.manifest), /inject commit failure/);
  assert.deepEqual(store.pending(), [{ manifestKey: data.manifestKey, dataKey: data.dataKey }]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM warehouse_events").get()!.n, 0);
  db.exec("DROP TRIGGER interrupted_commit");
  assert.equal(store.commit(data.manifestKey, data.manifest), 2);
  assert.deepEqual(store.pending(), []);
});

test("erasure covers staged, committed and future inserts, including split retries and a new receive time", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = openPartitionCatalog(db, workspace, config);
  const second = openPartitionCatalog(db, workspace, { ...config, prefix: "independent" });
  const a = event(1), b = event(2), c = event(3);
  const first = batch(a, b);
  store.stage(first.dataKey, first.body);
  assert.throws(() => store.erase([a.insert_id, "invalid"]));
  assert.equal(second.erase([a.insert_id]), 0);
  assert.equal(store.erase([b.insert_id, c.insert_id]), 0);
  assert.equal(store.commit(first.manifestKey, first.manifest), 1);
  assert.equal(store.erase([a.insert_id]), 1);
  assert.equal(store.erase([a.insert_id]), 0);
  for (const data of [first, batch(a), batch(b, c), batch(event(1, 10, 1000), event(2, 10, 1000))]) {
    store.stage(data.dataKey, data.body);
    assert.equal(store.commit(data.manifestKey, data.manifest), 0);
  }
  for (const table of ["warehouse_stage", "warehouse_events"]) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0);
  }
});

test("a full batch and regrouped subsets result in one committed row per insert ID", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = openPartitionCatalog(db, workspace, config);
  const rows = Array.from({ length: 1000 }, (_, i) => event(i));
  const send = (chunk: WarehouseEventRow[]) => {
    const data = batch(...chunk);
    store.stage(data.dataKey, data.body);
    return store.commit(data.manifestKey, data.manifest);
  };
  assert.equal(send(rows), 1000);
  assert.equal(send(rows.slice(0, 500)), 0);
  assert.equal(send(rows.slice(500)), 0);
  assert.throws(() => send([...rows, event(1000)]));
  assert.equal(db.prepare("SELECT count(*) AS n FROM warehouse_events").get()!.n, rows.length);
});

test("recovery pages identify the exact data objects and a conflicting replay stays private", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = openPartitionCatalog(db, workspace, config);
  const objects = [batch(event(1)), batch(event(2, 11))].sort((a, b) => a.manifestKey < b.manifestKey ? -1 : 1);
  for (const data of objects) store.stage(data.dataKey, data.body);
  assert.throws(() => store.pending("", -1));
  const first = store.pending("", 1);
  const second = store.pending(first[0]!.manifestKey, 1);
  assert.deepEqual([...first, ...second], objects.map(({ dataKey, manifestKey }) => ({ dataKey, manifestKey })));
  for (const data of objects) assert.equal(store.commit(data.manifestKey, data.manifest), 1);
  const conflict = batch({ ...event(1), event_name: "modified" }, event(3));
  store.stage(conflict.dataKey, conflict.body);
  assert.throws(() => store.commit(conflict.manifestKey, conflict.manifest), /Conflicting warehouse insert/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM warehouse_events").get()!.n, 2);
  assert.equal(store.pending().length, 1);
});
