import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { expectedCheckpoints } from "./stage1-proof.mjs";
import { qualify } from "./stage1-qualify.mjs";
import { startReceiver } from "./stage1-receiver.mjs";

function completedRun() {
  const checkpoints = expectedCheckpoints();
  return { transport: "loopback-http", liveProvider: false, run: Date.now() + "-" + randomUUID(), checkpoints };
}

async function localTarget(t) {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const receiver = await startReceiver(cleanup);
  const dir = cleanup.use(await mkdtempDisposable(join(tmpdir(), "stage1-claim-")));
  const writes = [];
  const lookups = [];
  const target = {
    accountId: "Fixture1", apiKey: "fixture-only",
    file: join(dir.path, "readback.json"),
    fetch(input, options) {
      const url = new URL(input);
      assert.equal(url.origin, "https://a.klaviyo.com");
      assert.equal(options.redirect, "error");
      if (url.pathname === "/api/profiles") lookups.push(url.searchParams.get("filter"));
      if (options.method === "POST") {
        assert.ok(["/api/profile-import", "/api/events"].includes(url.pathname));
        assert.doesNotMatch(options.body, /email|phone|subscriptions|@|https?:/i);
        writes.push(JSON.parse(options.body).data);
      } else assert.equal(options.method, "GET");
      return fetch(receiver.origin + url.pathname + url.search, options);
    },
  };
  return { target, writes, receiver, lookups };
}

test("a fresh synthetic namespace supports one send and repeatable GET-only reconciliation", async t => {
  const { target, writes, lookups } = await localTarget(t);
  const proof = completedRun();
  assert.deepEqual(await qualify({ ...target, mode: "target" }), { writes: 0 });
  await assert.rejects(qualify({ ...target, mode: "send-test", proof, accountId: "Other" }));
  assert.equal(writes.length, 0);
  assert.deepEqual(await qualify({ ...target, mode: "send-test", proof }), { writes: 8 });
  assert.deepEqual(writes[1], writes[2]);
  assert.notEqual(writes[1].attributes.unique_id, writes[3].attributes.unique_id);
  const prefix = "ac1-" + proof.run.slice(14) + "-";
  assert.deepEqual(writes.filter(row => row.type === "profile").map(row => row.attributes.external_id),
    ["web-1", "wh-1", "wh-101", "wh-101", "bq-1"].map(suffix => prefix + suffix));
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await qualify({ ...target, mode: "readback", proof }), { profiles: 4, events: 2 });
  }
  const legacy = { ...proof, checkpoints: proof.checkpoints.toSpliced(11, 1) };
  assert.deepEqual(await qualify({ ...target, mode: "readback", proof: legacy }), { profiles: 4, events: 2 });
  assert.deepEqual(lookups.map(filter => filter.includes(prefix + "wh-4")), [true, true, true, false]);
  await assert.rejects(qualify({ ...target, mode: "send-test", proof }));
  assert.equal(writes.length, 8);
});

test("a lost acknowledgement stops qualification without automatic retry or duplicate write", async t => {
  const { target, writes, receiver } = await localTarget(t);
  const proof = completedRun();
  receiver.failOnce("after");
  await assert.rejects(qualify({ ...target, mode: "send-test", proof }));
  await assert.rejects(qualify({ ...target, mode: "readback", proof }));
  await assert.rejects(qualify({ ...target, mode: "send-test", proof }));
  assert.equal(writes.length, 1);
});

test("two processes observing an empty receiver cannot both send from the same file", async t => {
  const { target, writes } = await localTarget(t);
  const proof = completedRun();
  const send = () => qualify({ ...target, mode: "send-test", proof });
  const results = await Promise.allSettled([send(), send()]);
  assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(writes.length, 8);
});

test("invalid, incomplete or stale runs cannot reach the target", async () => {
  let calls = 0;
  const target = { accountId: "Fixture1", apiKey: "fixture-only", fetch() { calls++; } };
  for (const change of [
    proof => proof.run = "bad",
    proof => proof.run = (Date.now() - 16 * 60_000) + "-" + randomUUID(),
    proof => proof.run = (Date.now() + 60_000) + "-" + randomUUID(),
    proof => proof.liveProvider = true,
    proof => proof.checkpoints.pop(),
    proof => proof.checkpoints[3].events++,
    proof => proof.checkpoints[7].profiles++,
    proof => proof.checkpoints.splice(11, 1),
    proof => proof.checkpoints[11].step = "Other check",
    proof => proof.checkpoints[11].confirmedAbsent--,
    proof => proof.checkpoints[12].profiles--,
    proof => proof.payload = "unexpected",
  ]) {
    const proof = completedRun();
    change(proof);
    await assert.rejects(qualify({ ...target, mode: "send-test", proof }));
  }
  assert.equal(calls, 0);
});
