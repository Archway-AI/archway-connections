// Local only. Exercise the real S3 adapter through its fetch port. Restart the receiver on the same SQLite file.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseEvent } from "../packages/spec/src/index.ts";
import { objectStorageSinkAdapter as adapter, objectStorageSinkConfig, openPartitionCatalog } from "../packages/destinations/src/warehouse-sinks/index.ts";

const workspace = "0198a000-0000-7000-8000-000000000001";
const config = objectStorageSinkConfig.parse({ provider: "s3", region: "us-east-1", bucket: "catalog-proof" });
const now = new Date("2026-12-06T12:00:00Z");
const emit = record => console.log(JSON.stringify(record));
const interrupted = 37;

async function serve(file, cut) {
  assert(process.connected);
  const db = new DatabaseSync(file);
  const catalog = openPartitionCatalog(db, workspace, config);
  const server = createServer(async (req, res) => {
    assert.equal(req.method, "PUT");
    assert.ok(req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 "));
    const key = decodeURIComponent(req.url.slice(1));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), req.headers["x-amz-content-sha256"]);
    if (key.endsWith(".ndjson.gz")) {
      catalog.stage(key, bytes);
    } else {
      assert.ok(key.endsWith(".manifest.json"));
      if (key === cut) process.exit(interrupted);
      catalog.commit(key, bytes.toString("utf8"));
    }
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.send({ port: server.address().port, pending: catalog.pending() });
  process.on("disconnect", () => {
    server.close(() => db.close());
    server.closeAllConnections();
  });
}

function map(id, hour, at) {
  const parsed = parseEvent({
    event_id: "partition_" + id, event_name: "page_view", occurred_at: `2026-12-06T${hour}:01:00Z`,
    identity: { instance_id: "instance_" + id },
  }, { consent: { scope: "analytics" }, now: at });
  assert.ok(parsed.ok);
  const item = adapter.map({ ...parsed.event, tenant_id: workspace }, { config, testMode: false, now: at });
  assert.equal(item.kind, "item");
  return { ...item, eventId: parsed.event.event_id };
}

function snapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const events = db.prepare("SELECT payload FROM warehouse_events").all().map(row => JSON.parse(row.payload));
    return {
      visible: events.map(row => row.event_id).sort(),
      staged: db.prepare("SELECT count(*) AS n FROM warehouse_stage").get().n,
      pending: db.prepare("SELECT manifest_key FROM warehouse_batches WHERE state='staged'").all().map(row => row.manifest_key),
      erased: db.prepare("SELECT count(*) AS n FROM warehouse_erased").get().n,
    };
  } finally {
    db.close();
  }
}

async function rehearse() {
  const file = join(mkdtempSync(join(tmpdir(), "partition-proof-")), "catalog.db");
  const credentials = { access_key_id: randomUUID(), secret_access_key: randomUUID() };
  const puts = [];
  const rows = [map(1, 10, now), map(2, 10, now), map(3, 11, now), map(4, 11, now)];
  const good = rows.slice(0, 2);
  const broken = rows.slice(2);
  const expected = rows.map(row => row.eventId);
  const token = createHash("sha256").update(broken.map(row => row.item.insert_id).sort().join("\n")).digest("hex");
  const missing = config.prefix + "/_manifests/dt=2026-12-06/" + token + ".manifest.json";

  async function receiver(cut, run) {
    const child = fork(fileURLToPath(import.meta.url), ["--receiver", file, cut], { env: {}, execArgv: [] });
    const done = once(child, "exit");
    try {
      const [{ port, pending }] = await Promise.race([once(child, "message"), done.then(() => { throw new Error("receiver exited at startup"); })]);
      async function send(batch) {
        const result = await adapter.send(batch, {
          config, now, credentials, testMode: false,
          fetch: (url, init) => {
            const target = new URL(url);
            assert.equal(target.origin, "https://catalog-proof.s3.us-east-1.amazonaws.com");
            const key = decodeURIComponent(target.pathname.slice(1));
            puts.push(key);
            if (key.endsWith(".ndjson.gz")) {
              const decoded = gunzipSync(init.body).toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
              assert.deepEqual(decoded.map(row => row.event_id).sort(), batch.map(item => item.eventId).sort());
            }
            return fetch("http://127.0.0.1:" + port + target.pathname, init);
          },
        });
        return result.outcomes.map(outcome => outcome.ok);
      }
      await run(send, pending);
    } finally {
      if (child.connected) child.disconnect();
      const [exit] = await done;
      assert.equal(exit, cut ? interrupted : 0);
    }
  }

  await receiver(missing, async (send, pending) => {
    assert.deepEqual(pending, []);
    assert.deepEqual(await send(good), [true, true]);
    assert.deepEqual(await send(broken), [false, false]);
  });
  const crashed = snapshot(file);
  assert.deepEqual(crashed, { visible: expected.slice(0, 2), staged: 2, pending: [missing], erased: 0 });
  emit({ step: "receiver lost before commit", visible: crashed.visible.length, staged: crashed.staged, pendingPartitions: crashed.pending.length });
  const affected = puts.slice(-2);
  await receiver("", async (send, pending) => {
    assert.deepEqual(pending, [{ dataKey: affected[0], manifestKey: missing }]);
    assert.deepEqual(await send(broken), [true, true]);
    assert.deepEqual(await send([...broken].reverse()), [true, true]);
    assert.deepEqual(puts.slice(4), [...affected, ...affected]);
  });
  const recovered = snapshot(file);
  assert.deepEqual(recovered, { visible: expected, staged: 0, pending: [], erased: 0 });
  emit({ step: "retry and repeat", visible: recovered.visible.length, recoveredPartitions: 1, otherPartitionReuploads: 0 });
  const db = new DatabaseSync(file);
  const catalog = openPartitionCatalog(db, workspace, config);
  const keys = [rows[0].item.insert_id, rows[2].item.insert_id];
  assert.equal(catalog.erase(keys), 2);
  assert.equal(catalog.erase(keys), 0);
  db.close();
  const erased = { visible: [expected[1], expected[3]], staged: 0, pending: [], erased: 2 };
  assert.deepEqual(snapshot(file), erased);
  await receiver("", async (send, pending) => {
    assert.deepEqual(pending, []);
    const later = new Date(+now + 60000);
    assert.deepEqual(await send([map(1, 10, later)]), [true]);
    assert.deepEqual(await send([map(3, 11, later), map(4, 11, later)]), [true, true]);
  });
  assert.deepEqual(snapshot(file), erased);
  emit({ step: "erase, reopen and retry", erased: 2, restored: 0, unchanged: 2, httpPuts: puts.length });
}

if (process.argv[2] === "--receiver") await serve(process.argv[3], process.argv[4]);
else await rehearse();
