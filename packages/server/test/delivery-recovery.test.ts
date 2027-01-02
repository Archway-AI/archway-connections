import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { ga4Adapter, metaAdapter } from "@archwayai/connections-destinations";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fixtureCredentials, seedWorkspace } from "./helpers.ts";

const eventId = "recovery_page_0001";
const settlementReason = "Matched synthetic receiver receipt";

async function scenario(ctx: TestContext, failure: "503" | "lost-ack") {
  let clock = new Date("2026-12-11T12:00:00Z");
  const meta: string[] = [];
  const ga4: string[] = [];
  let unexpected = 0;

  // Capture only the fields needed to identify a receipt. Never delegate to a network transport.
  const receive: typeof fetch = async (input, init) => {
    unexpected++;
    const endpoint = new URL(input instanceof Request ? input.url : String(input));
    if (init?.method !== "POST" || typeof init.body !== "string") throw new Error("Expected a JSON POST");
    const body = JSON.parse(init.body);
    let attempt: number;
    if (endpoint.hostname === "graph.facebook.com" && endpoint.pathname.endsWith("/events")) {
      if (body.data?.length !== 1 || body.data[0].event_name !== "PageView" || body.data[0].event_id !== eventId) {
        throw new Error("Unexpected Meta event");
      }
      attempt = meta.push(body.data[0].event_id);
    } else if (endpoint.hostname === "www.google-analytics.com" && endpoint.pathname === "/mp/collect") {
      if (body.events?.length !== 1 || body.events[0].name !== "page_view" || body.client_id !== "8007.1700000001") {
        throw new Error("Unexpected GA4 event");
      }
      attempt = ga4.push(body.events[0].name);
    } else {
      throw new Error("Unexpected destination");
    }
    unexpected--;
    // A lost acknowledgment follows receipt of the mapped payload at each synthetic receiver.
    if (failure === "lost-ack" && attempt === 1) {
      throw new TypeError("Synthetic acknowledgment lost", { cause: { code: "ETIMEDOUT" } });
    }
    if (failure === "503" && endpoint.hostname === "graph.facebook.com" && attempt === 1) {
      return new Response("{}", { status: 503 });
    }
    return new Response("{}", { status: 200 });
  };

  const t = await createTestApp({
    adapters: { meta: metaAdapter, ga4: ga4Adapter },
    credentials: fixtureCredentials({
      CONNECTIONS_SHOP_META_ACCESS_TOKEN: "synthetic-meta-for-local-test",
      CONNECTIONS_SHOP_GA4_API_SECRET: "synthetic-ga4-for-local-test",
    }),
    fetch: receive,
    now: () => clock,
  });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, {
    scope: "marketing",
    destinations: [
      { name: "meta", type: "meta", credentialRef: "shop", config: { pixelId: "1234567890" } },
      { name: "ga4", type: "ga4", credentialRef: "shop", config: { measurementId: "G-TEST12345" } },
    ],
  });
  const accepted = await t.call("POST", "/v1/track", {
    key: w.writeKey,
    headers: { "user-agent": "Mozilla/5.0 (synthetic)" },
    body: evt({
      event_id: eventId,
      event_name: "page_view",
      occurred_at: clock.toISOString(),
      consent: { scope: "marketing" },
      identity: { instance_id: "cid_8007" },
      context: {
        page_url: "https://shop.example.com/products/mug",
        click_ids: { ga: "GA1.1.8007.1700000001", fbp: "fb.1.1733500000000.8007" },
      },
    }),
  });
  assert.equal(accepted.status, 202);

  async function rows() {
    const result = await t.pool.query<{
      id: string; destination_id: string; event_id: string; status: string; attempts: number; ambiguous: boolean;
    }>(
      "SELECT id, destination_id, event_id, status, attempts, (last_error_class = 'ambiguous') IS TRUE AS ambiguous " +
      "FROM deliveries WHERE workspace_id = $1", [w.workspaceId],
    );
    assert.equal(result.rows.length, 2);
    const at = (type: "meta" | "ga4") => {
      const row = result.rows.find(r => r.destination_id === w.dests[type]);
      assert.ok(row, "Missing " + type + " delivery");
      assert.equal(row.event_id, eventId);
      return row;
    };
    return { meta: at("meta"), ga4: at("ga4") };
  }

  const original = await rows();
  assert.notEqual(original.meta.id, original.ga4.id);
  const base = "/admin/v1/workspaces/" + w.slug;
  async function checkState(metaAttempts: number, gaStatus: "maybe_delivered" | "delivered") {
    const current = await rows();
    const pending = metaAttempts === 1;
    const uncertain = gaStatus === "maybe_delivered";
    assert.deepEqual(current.meta, { ...original.meta, status: pending ? "pending" : "delivered", attempts: metaAttempts, ambiguous: false });
    assert.deepEqual(current.ga4, { ...original.ga4, status: gaStatus, attempts: 1, ambiguous: uncertain });
    assert.equal(unexpected, 0);
    assert.deepEqual(meta, Array(metaAttempts).fill(eventId));
    assert.deepEqual(ga4, ["page_view"]);
    const overview = await t.call("GET", base + "/studio/overview", { admin: true });
    assert.equal(overview.status, 200);
    const counts = overview.json.counts;
    assert.deepEqual(
      [counts.deliveries_pending, counts.deliveries_delivered_24h, counts.deliveries_uncertain_24h],
      [Number(pending), Number(!pending) + Number(!uncertain), Number(uncertain)],
    );
  }

  async function audit(type: "ga4" | "meta") {
    const result = await t.pool.query(
      "SELECT attempt, outcome, response_status, (error = $4) IS TRUE AS settled FROM delivery_log " +
      "WHERE workspace_id = $1 AND destination_id = $2 AND delivery_id = $3 AND event_id = $5 ORDER BY id",
      [w.workspaceId, w.dests[type], original[type].id, settlementReason, eventId],
    );
    return result.rows.map(r => [r.attempt, r.outcome, r.response_status, r.settled]);
  }

  const settle = async () => {
    const result = await t.call("POST", base + "/destinations/" + w.dests.ga4 + "/settle-ambiguous", {
      admin: true, body: { resolution: "delivered", delivery_ids: [original.ga4.id], reason: settlementReason },
    });
    assert.equal(result.status, 200);
    assert.equal(result.json.destination_id, w.dests.ga4);
    assert.equal(result.json.resolution, "delivered");
    assert.equal(result.json.remaining_maybe_delivered, 0);
    return result.json.settled;
  };

  const pass = () => runWorkerOnce(t.deps);
  const advance = () => { clock = new Date(clock.getTime() + 3_600_000); };
  const lost = failure === "lost-ack";
  const first = await pass();
  assert.deepEqual([first.claimed, first.retried, first.delivered, first.maybe_delivered], [2, 1, Number(!lost), Number(lost)]);
  await checkState(1, lost ? "maybe_delivered" : "delivered");
  assert.equal((await pass()).claimed, 0, "Backoff must prevent immediate retry");
  advance();
  const retry = await pass();
  assert.deepEqual([retry.claimed, retry.delivered], [1, 1]);
  await checkState(2, lost ? "maybe_delivered" : "delivered");
  assert.deepEqual(await audit("meta"), [[1, "retry", lost ? null : 503, false], [2, "delivered", 200, false]]);

  if (lost) {
    assert.deepEqual(await audit("ga4"), [[1, "maybe_delivered", null, false]]);
    ctx.diagnostic(`Demo: Both replies lost. Meta retried with the same event ID. GA4 stayed uncertain after ${ga4.length} attempt.`);
    const settled = await settle();
    const repeat = await settle();
    assert.equal(settled, 1);
    assert.equal(repeat, 0);
    ctx.diagnostic(`Demo: Matched the GA4 receipt. Settled ${settled} delivery. Repeating the action settled ${repeat}.`);
  }

  advance();
  assert.equal((await pass()).claimed, 0);
  await checkState(2, "delivered");
  assert.deepEqual(await audit("ga4"), lost
    ? [[1, "maybe_delivered", null, false], [1, "delivered", null, true]]
    : [[1, "delivered", 200, false]]);
  if (!lost) {
    ctx.diagnostic(`Demo: Meta returned 503. After backoff, Meta had ${meta.length} attempts and GA4 had ${ga4.length}. Both delivered.`);
  }
}

it("retries only Meta after a 503 while GA4 stays delivered", ctx => scenario(ctx, "503"));
it("recovers lost acknowledgments with a stable Meta ID and one audited GA4 settlement", ctx => scenario(ctx, "lost-ack"));
