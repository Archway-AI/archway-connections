import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { it } from "node:test";
import { ga4Adapter } from "@archwayai/connections-destinations";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";

it("recovers after worker death between GA4 receipt and acknowledgment without resending", async ctx => {
  const clock = new Date("2026-12-11T12:00:00Z");
  const app = await createTestApp({ adapters: { ga4: ga4Adapter }, now: () => clock });
  ctx.after(() => app.drop());
  const w = await seedWorkspace(app, {
    scope: "marketing",
    destinations: [{ name: "ga4", type: "ga4", credentialRef: "shop", config: { measurementId: "G-TEST12345" } }],
  });
  const event = evt({
    occurred_at: clock.toISOString(),
    consent: { scope: "marketing" },
    context: { page_url: "https://shop.example.com/products/mug", click_ids: { ga: "GA1.1.8007.1700000001" } },
  });
  const accepted = await app.call("POST", "/v1/track", { key: w.writeKey, body: event });
  assert.equal(accepted.status, 202);

  const receipts: unknown[] = [];
  async function workerPass() {
    const worker = fork(new URL("./fixtures/interrupted-worker.ts", import.meta.url), [], {
      execArgv: [], timeout: 30_000,
      env: { PATH: process.env.PATH, TEST_RUNTIME_URL: app.runtimeUrl, TEST_APP_KEY: app.deps.secretKey, TEST_CLOCK: clock.toISOString() },
    });
    worker.on("message", receipt => {
      receipts.push(receipt);
      worker.kill("SIGKILL");
    });
    return once(worker, "close");
  }

  const delivery = async () => {
    const result = await app.pool.query(
      "SELECT id, status FROM deliveries WHERE workspace_id=$1 AND destination_id=$2 AND event_id=$3",
      [w.workspaceId, w.dests.ga4, event.event_id],
    );
    assert.equal(result.rowCount, 1);
    return result.rows[0]!;
  };
  const original = await delivery();
  assert.deepEqual(await workerPass(), [null, "SIGKILL"]);
  assert.equal(receipts.length, 1);
  const receipt = receipts[0];
  assert.ok(receipt && typeof receipt === "object" && "body" in receipt && typeof receipt.body === "string");
  assert.deepEqual(receipt, { method: "POST", endpoint: "https://www.google-analytics.com/mp/collect", body: receipt.body });
  const body = JSON.parse(receipt.body);
  assert.equal(body.client_id, "8007.1700000001");
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0].name, "page_view");
  assert.deepEqual(await delivery(), { id: original.id, status: "in_flight" });
  ctx.diagnostic("Demo: The synthetic GA4 receiver recorded one page view. The worker stopped before acknowledgment.");

  clock.setUTCHours(clock.getUTCHours() + 1);
  assert.deepEqual(await workerPass(), [0, null]);
  assert.deepEqual(await delivery(), { id: original.id, status: "maybe_delivered" });
  assert.equal(receipts.length, 1);
  ctx.diagnostic("Demo: After lease expiry a new worker marked the delivery maybe_delivered. The receiver still had one request.");

  async function settle() {
    const path = "/admin/v1/workspaces/" + w.slug + "/destinations/" + w.dests.ga4 + "/settle-ambiguous";
    const result = await app.call("POST", path, {
      admin: true, body: { resolution: "delivered", delivery_ids: [original.id], reason: "Matched synthetic GA4 receipt" },
    });
    assert.equal(result.status, 200);
    return result.json.settled;
  }
  assert.equal(await settle(), 1);
  assert.equal(await settle(), 0);
  clock.setUTCHours(clock.getUTCHours() + 1);
  assert.deepEqual(await workerPass(), [0, null]);
  assert.deepEqual(await delivery(), { id: original.id, status: "delivered" });
  assert.equal(receipts.length, 1);
  ctx.diagnostic("Demo: Matched the receipt. Settled one delivery, then zero on replay. A third worker sent nothing.");
});
