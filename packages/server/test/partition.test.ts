import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDb, runWithWorkspaceScope } from "../src/db/client.ts";
import { forecastPartition, openPartition, runPartition, setPartitionLimit, type ReadPartition } from "../src/sources/partition.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";

const adapters = { fake_marketing: fakeAdapter("fake_marketing", "marketing") };
const setup = { scope: "marketing" as const, destinations: [{ type: "fake_marketing", name: "ads" }] };
const record = (id: string) => JSON.stringify(evt({ event_id: id }));

test("resume after poison and budget stops, with a duplicate track and an idle run metered at zero", async t => {
  const app = await createTestApp({ adapters });
  const resumed = createDb(app.runtimeUrl);
  t.after(async () => {
    await resumed.pool.end();
    await app.drop();
  });
  const w = await seedWorkspace(app, setup);
  const key = { workspaceId: w.workspaceId, sourceId: w.httpSourceId, partition: "queue-0" };
  const data = [record("p_stream_1"), "{malformed", record("p_stream_2"), record("p_stream_3")];
  const reads: number[] = [];
  const read: ReadPartition = async next => {
    assert.equal(next.kind, "queue");
    reads.push(next.offset);
    const json = data[next.offset - 7];
    return json === undefined ? null : { ...next, json };
  };
  const first = await openPartition(app.deps, key, "queue", 1, 7);
  assert.deepEqual(forecastPartition(first, 4), { remaining: 1, maxUnits: 1, mayPause: true });
  const posted = await app.call("POST", "/v1/track", { key: w.writeKey, body: JSON.parse(data[0]!) });
  assert.equal(posted.status, 202);
  const bad = await runPartition(app.deps, key, read);
  assert.equal(bad.stop, "poison");
  assert.equal(bad.admitted, 0);
  assert.equal(bad.duplicateRows, 1);
  assert.deepEqual(bad.state.next, { kind: "queue", offset: 8 });
  assert.equal(bad.state.stoppedAt, "poison");
  assert.ok(!JSON.stringify(bad).includes("malformed"));
  assert.equal((await runPartition(app.deps, key, async () => null)).stop, "poison");
  data[1] = record("p_stream_2");
  const deps = { ...app.deps, ...resumed };
  assert.deepEqual(await openPartition(deps, key, "queue", 999), bad.state);
  const paused = await runPartition(deps, key, read);
  assert.equal(paused.stop, "budget");
  assert.equal(paused.state.units, 1);
  assert.equal(paused.state.stoppedAt, null);
  assert.equal((await runPartition(deps, key, read)).stop, "budget");
  assert.deepEqual(reads, [7, 8, 8]); // offset 9 was never read
  await assert.rejects(setPartitionLimit(app.deps, key, 0, 4), /limit conflict/);
  await setPartitionLimit(app.deps, key, 1, 3);
  const last = await runPartition(deps, key, read);
  assert.equal(last.stop, "empty");
  assert.equal(last.admitted, 1);
  assert.equal(last.duplicateRows, 1);
  assert.equal(last.state.units, 2);
  assert.equal(last.state.duplicates, 2);
  assert.deepEqual(last.state.next, { kind: "queue", offset: 11 });
  const idle = await runPartition(deps, key, read);
  assert.equal(idle.admitted, 0);
  assert.deepEqual(idle.state, last.state);
  assert.equal((await runWorkerOnce(app.deps)).delivered, 3);
  assert.deepEqual([...app.vendor.received].sort(), [["p_stream_1", 1], ["p_stream_2", 1], ["p_stream_3", 1]]);
  t.diagnostic(JSON.stringify({ reads, units: last.state.units, duplicates: last.state.duplicates, idle: idle.admitted, effects: app.vendor.received.size }));
});

test("backfill pins an object version, finishes it after replacement and imports only the new event", async t => {
  const app = await createTestApp({ adapters });
  t.after(() => app.drop());
  const w = await seedWorkspace(app, setup);
  const key = { workspaceId: w.workspaceId, sourceId: w.httpSourceId, partition: "objects" };
  const dir = await mkdtemp(join(tmpdir(), "connections-versions-"));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(join(dir, "a"), [record("p_object_1"), record("p_object_2")].join("\n"));
  let latest = "a";
  const fetchRow = async (generation: number, row: number, version: string) => {
    const data = (await readFile(join(dir, version), "utf8")).split("\n");
    return { kind: "object" as const, generation, version, row, last: row === data.length - 1, json: data[row]! };
  };
  const read: ReadPartition = async next => {
    assert.equal(next.kind, "object");
    return next.generation > 1 ? null : fetchRow(next.generation, next.row, next.version ?? latest);
  };
  await openPartition(app.deps, key, "object", 5);
  const page = await runPartition(app.deps, key, read, 1);
  assert.equal(page.stop, "batch");
  assert.deepEqual(page.state.next, { kind: "object", generation: 0, version: "a", row: 1 });
  await writeFile(join(dir, "b"), [record("p_object_1"), record("p_object_3")].join("\n"));
  latest = "b";
  const changed = await runPartition(app.deps, key, () => fetchRow(0, 1, latest));
  assert.equal(changed.stop, "gap");
  assert.deepEqual(changed.state.next, page.state.next);
  const done = await runPartition(app.deps, key, read);
  assert.equal(done.stop, "empty");
  assert.deepEqual(done.state.next, { kind: "object", generation: 2, version: null, row: 0 });
  assert.equal(done.state.units, 3);
  assert.equal(done.state.duplicates, 1);
  assert.equal((await runWorkerOnce(app.deps)).delivered, 3);
  assert.deepEqual([...app.vendor.received].sort(), [["p_object_1", 1], ["p_object_2", 1], ["p_object_3", 1]]);
  t.diagnostic(JSON.stringify(done));
});

test("a failed checkpoint write rolls back admission, delivery and unit, then retry commits once", async t => {
  const app = await createTestApp({ adapters });
  t.after(() => app.drop());
  const w = await seedWorkspace(app, setup);
  const key = { workspaceId: w.workspaceId, sourceId: w.httpSourceId, partition: "crash" };
  const initial = await openPartition(app.deps, key, "queue", 1);
  const read: ReadPartition = async () => ({ kind: "queue", offset: 0, json: record("p_retry_001") });
  await app.pool.query(`
    CREATE FUNCTION interrupt_once() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.unit_limit = 1 AND NEW.units = 1 THEN RAISE EXCEPTION 'injected failure'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER interrupt BEFORE UPDATE ON source_partitions FOR EACH ROW EXECUTE FUNCTION interrupt_once();
  `);
  await assert.rejects(runPartition(app.deps, key, read), (err: Error) =>
    err.cause instanceof Error && err.cause.message === "injected failure");
  assert.deepEqual(await openPartition(app.deps, key, "queue", 1), initial);
  assert.equal((await app.pool.query("select * from events")).rowCount, 0);
  assert.equal((await app.pool.query("select * from deliveries")).rowCount, 0);
  await setPartitionLimit(app.deps, key, 1, 2);
  const retry = await runPartition(app.deps, key, read, 1);
  assert.equal(retry.state.units, 1);
  assert.equal(retry.admitted, 1);
  assert.equal((await runWorkerOnce(app.deps)).delivered, 1);
  assert.equal(app.vendor.received.get("p_retry_001"), 1);
});

test("a concurrent read cannot outrun the ceiling, jump an offset or cross workspaces", async t => {
  const app = await createTestApp();
  t.after(() => app.drop());
  const w = await seedWorkspace(app);
  const other = await seedWorkspace(app, { slug: "other" });
  const key = { workspaceId: w.workspaceId, sourceId: w.httpSourceId, partition: "race" };
  const row = { kind: "queue" as const, offset: 0, json: record("p_racing_001") };
  await assert.rejects(openPartition(app.deps, { ...key, workspaceId: other.workspaceId }, "queue", 1), /unavailable/);
  await assert.rejects(openPartition(app.deps, { ...key, sourceId: w.engineSourceId }, "queue", 1), /unavailable/);
  await openPartition(app.deps, key, "queue", 1);
  await assert.rejects(runWithWorkspaceScope(other.workspaceId, () => setPartitionLimit(app.deps, key, 1, 2)), /unavailable/);
  const gap = await runPartition(app.deps, key, async () => ({ ...row, offset: 1 }));
  assert.equal(gap.stop, "gap");
  assert.deepEqual(gap.state.next, { kind: "queue", offset: 0 });
  const slow = await runPartition(app.deps, key, async () => {
    await setPartitionLimit(app.deps, key, 1, 0);
    return row;
  });
  assert.equal(slow.stop, "budget");
  assert.equal(slow.state.units, 0);
  await setPartitionLimit(app.deps, key, 0, 1);
  const a = await runPartition(app.deps, key, async () => {
    const b = await runPartition(app.deps, key, async () => row);
    assert.equal(b.stop, "budget");
    assert.equal(b.admitted, 1);
    return { ...row, json: record("p_racing_002") };
  });
  assert.equal(a.stop, "contended");
  assert.equal(a.admitted, 0);
  assert.equal(a.state.units, 1);
  assert.deepEqual((await app.pool.query("select event_id from events")).rows, [{ event_id: "p_racing_001" }]);
});

test("the source gate blocks a record before admission and consent still applies after repair", async t => {
  const app = await createTestApp({
    adapters, ingressGuard: { dropBotUserAgents: false, dropEventNames: new Set(["page_view"]), sampleRates: {} },
  });
  t.after(() => app.drop());
  const w = await seedWorkspace(app, setup);
  const key = { workspaceId: w.workspaceId, sourceId: w.httpSourceId, partition: "protected" };
  await openPartition(app.deps, key, "queue", 2);
  const row = { kind: "queue" as const, offset: 0, json: record("p_held_001") };
  const blocked = await runPartition(app.deps, key, async () => row);
  assert.equal(blocked.stop, "blocked");
  assert.equal(blocked.state.units, 0);
  assert.equal((await app.pool.query("select * from events")).rowCount, 0);
  const denied = JSON.stringify(evt({ event_id: "p_held_001", event_name: "cart_view", consent: { scope: "denied" } }));
  const saved = await runPartition(app.deps, key, async () => ({ ...row, json: denied }), 1);
  assert.equal(saved.state.units, 1);
  assert.deepEqual((await app.pool.query("select status from deliveries")).rows, [{ status: "blocked_consent" }]);
  assert.equal((await runWorkerOnce(app.deps)).claimed, 0);
  assert.equal(app.vendor.requests.length, 0);
  await assert.rejects(runPartition(app.deps, key, async () => {
    await app.pool.query("update sources set disabled_at=now() where id=$1", [key.sourceId]);
    return { ...row, offset: 1, json: record("p_held_002") };
  }), /unavailable/);
  assert.deepEqual((await app.pool.query("select cursor, units::int from source_partitions")).rows, [
    { cursor: { kind: "queue", offset: 1 }, units: 1 },
  ]);
});
