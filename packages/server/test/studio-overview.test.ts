import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ga4Adapter, webhookAdapter } from "@archwayai/connections-destinations";
import { parseEvent } from "@archwayai/connections-spec";
import { and, eq, sql } from "drizzle-orm";
import { safeTraceDeliveryError } from "../src/admin/inspect.ts";
import { parseDeliveryStatusFilter } from "../src/admin/studio-overview.ts";
import { deliveries } from "../src/db/schema.ts";
import { scrubDeliveryReason } from "../src/safe-error.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, purchaseEvt, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("parseDeliveryStatusFilter", () => {
  it("normalizes valid delivery statuses and dlq/failed aliases", () => {
    assert.deepEqual(parseDeliveryStatusFilter(undefined), []);
    assert.deepEqual(parseDeliveryStatusFilter(""), []);
    assert.deepEqual(parseDeliveryStatusFilter("failed"), ["dead", "dropped"]);
    assert.deepEqual(parseDeliveryStatusFilter("dlq,pending,dead"), ["dead", "dropped", "pending"]);
    assert.equal(parseDeliveryStatusFilter("bogus_status"), null);
  });
});

describe("safeTraceDeliveryError and scrubDeliveryReason PII allowlist hardening", () => {
  it("allowlists safe error classes and never returns arbitrary producer-controlled strings", () => {
    assert.equal(safeTraceDeliveryError("pending", null), null);
    assert.equal(
      safeTraceDeliveryError("skipped", "checkout_step alice.pii@example.com has no GA4 recommended event"),
      "unsupported checkout step",
    );
    assert.equal(
      safeTraceDeliveryError("skipped", "transform dropped: customer alice@example.com blocked"),
      "transform_dropped",
    );
    assert.equal(
      safeTraceDeliveryError("skipped", "custom skip echoing alice@example.com"),
      "adapter_skipped",
    );
    assert.equal(
      safeTraceDeliveryError("blocked_consent", "needs marketing consent, event scope is analytics"),
      "needs marketing consent, event scope is analytics",
    );
    assert.equal(
      safeTraceDeliveryError("blocked_consent", "custom blocked reason with alice@example.com"),
      "blocked_consent",
    );
    assert.equal(
      safeTraceDeliveryError("dead", "HTTP 500: vendor rejected alice@example.com", "retry"),
      "HTTP 500",
    );
    assert.equal(
      safeTraceDeliveryError("dead", "upstream failed for alice@example.com", "retry"),
      "delivery_retry_exhausted",
    );
    assert.equal(
      safeTraceDeliveryError("dropped", "bad payload for alice@example.com", "drop"),
      "delivery_dropped",
    );
    assert.equal(
      safeTraceDeliveryError("pending", "token expired for alice@example.com", "reauth"),
      "destination_reauth_required",
    );
    assert.equal(
      safeTraceDeliveryError("pending", "temporary socket error for alice@example.com", "retry"),
      "delivery_retry_scheduled",
    );
    assert.equal(
      safeTraceDeliveryError("maybe_delivered", "timeout sending alice@example.com", "ambiguous"),
      "delivery_outcome_ambiguous",
    );
  });

  it("scrubs GA4 checkout_step producer strings, event PII, credentials, and inline emails before persistence", () => {
    const parsed = parseEvent(
      evt({
        event_name: "checkout_step",
        traits: { email: "buyer.secret@example.com", first_name: "Alexandria", phone: "+15551234567" },
        properties: { step: "step.leak@example.com" },
      }),
    );
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const sampleEvent = parsed.event;
    assert.equal(
      scrubDeliveryReason("checkout_step step.leak@example.com has no GA4 recommended event", sampleEvent),
      "unsupported checkout step",
    );
    const scrubbedTransform = scrubDeliveryReason(
      "transform dropped: user Alexandria (buyer.secret@example.com / other@example.org) with key sk_live_secret_999",
      sampleEvent,
      ["sk_live_secret_999"],
    );
    assert.equal(scrubbedTransform.includes("Alexandria"), false);
    assert.equal(scrubbedTransform.includes("buyer.secret@example.com"), false);
    assert.equal(scrubbedTransform.includes("other@example.org"), false);
    assert.equal(scrubbedTransform.includes("sk_live_secret_999"), false);
  });
});

describe("Connections Studio server endpoints (/studio/overview and /deliveries)", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let wOther: Awaited<ReturnType<typeof seedWorkspace>>;
  let prevDryRun: string | undefined;

  before(async () => {
    prevDryRun = process.env.CONNECTIONS_DRY_RUN_ALL;
    process.env.CONNECTIONS_DRY_RUN_ALL = "1";
    t = await createTestApp({
      cdpEnabled: true,
      adapters: {
        webhook: webhookAdapter,
        ga4: ga4Adapter,
        pii_skip: {
          ...fakeAdapter("pii_skip", "marketing"),
          map(event) {
            return {
              kind: "skip",
              reason: `skipped for ${event.traits.email ?? "unknown"} (${String(event.properties["custom_note"] ?? "")})`,
            };
          },
        },
      },
      now: () => new Date("2026-12-20T12:00:00Z"),
    });
    w = await seedWorkspace(t, { slug: "studio-alpha", scope: "marketing" });
    wOther = await seedWorkspace(t, { slug: "studio-beta", scope: "marketing" });
  });

  after(async () => {
    if (prevDryRun === undefined) delete process.env.CONNECTIONS_DRY_RUN_ALL;
    else process.env.CONNECTIONS_DRY_RUN_ALL = prevDryRun;
    await t.drop();
  });

  it("returns dry_run_mode, workspace counts, source/destination summaries, and enforces workspace isolation", async () => {
    const evtA = purchaseEvt("ord_a_1", {
      event_id: "evt_studio_a_1",
      occurred_at: "2026-12-20T11:30:00Z",
    });
    const ingA = await t.call("POST", "/v1/track", { key: w.writeKey, body: evtA });
    assert.equal(ingA.status, 202);

    const evtB = purchaseEvt("ord_b_1", {
      event_id: "evt_studio_b_1",
      occurred_at: "2026-12-20T11:35:00Z",
    });
    const ingB = await t.call("POST", "/v1/track", { key: wOther.writeKey, body: evtB });
    assert.equal(ingB.status, 202);

    const res = await t.call("GET", `/admin/v1/workspaces/${w.workspaceId}/studio/overview`, { admin: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");

    const body = res.json as {
      workspace: { id: string; slug: string; name: string };
      dry_run_mode: boolean;
      cdp_enabled: boolean;
      counts: Record<string, number | null>;
      top_event_names: Array<{ event_name: string; count: number }>;
      sources_summary: Array<{ id: string; events_total: number }>;
      destinations_summary: Array<{ id: string; name: string }>;
    };

    assert.equal(body.workspace.id, w.workspaceId);
    assert.equal(body.workspace.slug, "studio-alpha");
    assert.equal(body.dry_run_mode, true);
    assert.equal(body.cdp_enabled, true);
    assert.equal(body.counts.events_total, 1);
    assert.equal(body.counts.events_24h, 1);
    assert.equal(body.counts.sources_active, 2);
    assert.equal(typeof body.counts.cdp_profiles_total, "number");
    assert.equal(body.top_event_names[0]?.event_name, "purchase");
    assert.equal(body.top_event_names[0]?.count, 1);
    assert.equal(body.sources_summary.find((s) => s.id === w.httpSourceId)?.events_total, 1);
    assert.equal(JSON.stringify(body).includes("evt_studio_b_1"), false);
  });

  it("lists workspace deliveries with status filtering and rejects invalid status queries", async () => {
    const destRes = await t.call("POST", `/admin/v1/workspaces/${w.workspaceId}/destinations`, {
      admin: true,
      body: {
        type: "webhook",
        name: "Shadow Webhook",
        enabled: true,
        config: { url: "https://hooks.example.com/events" },
      },
    });
    assert.equal(destRes.status, 201);
    const dest = destRes.json as { id: string };

    const ing = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: purchaseEvt("ord_dlq_1", {
        event_id: "evt_dlq_test_1",
        occurred_at: "2026-12-20T11:45:00Z",
      }),
    });
    assert.equal(ing.status, 202);

    const pendingRes = await t.call(
      "GET",
      `/admin/v1/workspaces/${w.workspaceId}/deliveries?status=pending&destination_id=${dest.id}`,
      { admin: true },
    );
    assert.equal(pendingRes.status, 200);
    const pendingBody = pendingRes.json as {
      deliveries: Array<{ event_id: string; destination_name: string; status: string }>;
    };
    assert.equal(pendingBody.deliveries.length, 1);
    assert.equal(pendingBody.deliveries[0]?.event_id, "evt_dlq_test_1");
    assert.equal(pendingBody.deliveries[0]?.destination_name, "Shadow Webhook");
    assert.equal(pendingBody.deliveries[0]?.status, "pending");

    const badStatus = await t.call(
      "GET",
      `/admin/v1/workspaces/${w.workspaceId}/deliveries?status=unknown_kind`,
      { admin: true },
    );
    assert.equal(badStatus.status, 400);
  });

  it("scrubs producer-controlled PII before persistence and sanitizes deliveries.last_error in listDeliveries", async () => {
    const ga4DestRes = await t.call("POST", `/admin/v1/workspaces/${w.workspaceId}/destinations`, {
      admin: true,
      body: {
        type: "ga4",
        name: "GA4 Studio Test",
        enabled: true,
        config: { measurementId: "G-TEST12345" },
      },
    });
    assert.equal(ga4DestRes.status, 201, ga4DestRes.text);
    const ga4Dest = ga4DestRes.json as { id: string };

    // 1. Router path: GA4 checkout_step with email in properties.step must be scrubbed before DB write AND safe in listDeliveries.
    const ingGa4 = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "evt_ga4_step_pii_1",
        event_name: "checkout_step",
        occurred_at: "2026-12-20T11:50:00Z",
        consent: { scope: "marketing" },
        identity: { instance_id: "inst_pii_1" },
        traits: { email: "trait.pii@example.com" },
        context: { click_ids: { ga: "GA1.1.12345.67890" } },
        properties: { order_id: "ord_pii_1", step: "checkout.leak@example.com" },
      },
    });
    assert.equal(ingGa4.status, 202, ingGa4.text);

    const [persistedGa4] = await t.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.eventId, "evt_ga4_step_pii_1"), eq(deliveries.destinationId, ga4Dest.id)));
    assert.ok(persistedGa4);
    assert.equal(persistedGa4.status, "skipped");
    assert.equal(persistedGa4.lastError?.includes("checkout.leak@example.com"), false);
    assert.equal(persistedGa4.lastError, "unsupported checkout step");

    // 2. Worker path: destination with transform defers mapping to worker; both transform drop and worker map skip scrub PII before persistence.
    const workerSkipDestRes = await t.call("POST", `/admin/v1/workspaces/${w.workspaceId}/destinations`, {
      admin: true,
      body: {
        type: "pii_skip",
        name: "Worker Skip PII Dest",
        enabled: true,
        config: {
          transform: {
            version: "archway.transform/1",
            ops: [{ op: "drop_event", when: "properties.drop_me == true", reason: "dropped worker.drop@example.com" }],
          },
        },
      },
    });
    assert.equal(workerSkipDestRes.status, 201, workerSkipDestRes.text);
    const workerSkipDest = workerSkipDestRes.json as { id: string };

    const ingDrop = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "evt_worker_drop_pii_1",
        event_name: "product_view",
        occurred_at: "2026-12-20T11:51:00Z",
        consent: { scope: "marketing" },
        traits: { email: "worker.trait@example.com" },
        properties: { product_id: "sku_pii_2", drop_me: true },
      },
    });
    assert.equal(ingDrop.status, 202, ingDrop.text);

    const ingMapSkip = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "evt_worker_map_skip_pii_1",
        event_name: "product_view",
        occurred_at: "2026-12-20T11:52:00Z",
        consent: { scope: "marketing" },
        traits: { email: "worker.map@example.com" },
        properties: { product_id: "sku_pii_3", custom_note: "inline.note@example.com" },
      },
    });
    assert.equal(ingMapSkip.status, 202, ingMapSkip.text);

    await runWorkerOnce(t.deps);

    const [persistedDrop] = await t.db
      .select()
      .from(deliveries)
      .where(sql`${deliveries.eventId} = 'evt_worker_drop_pii_1' and ${deliveries.destinationId} = ${workerSkipDest.id}::uuid`);
    assert.ok(persistedDrop);
    assert.equal(persistedDrop.status, "skipped");
    assert.equal(persistedDrop.lastError, "transform dropped: dropped [redacted]");
    assert.equal(persistedDrop.lastError?.includes("worker.drop@example.com"), false);
    assert.equal(persistedDrop.lastError?.includes("worker.trait@example.com"), false);

    const [persistedMapSkip] = await t.db
      .select()
      .from(deliveries)
      .where(sql`${deliveries.eventId} = 'evt_worker_map_skip_pii_1' and ${deliveries.destinationId} = ${workerSkipDest.id}::uuid`);
    assert.ok(persistedMapSkip);
    assert.equal(persistedMapSkip.status, "skipped");
    assert.equal(persistedMapSkip.lastError, "skipped for [redacted] ([redacted])");
    assert.equal(persistedMapSkip.lastError?.includes("worker.map@example.com"), false);
    assert.equal(persistedMapSkip.lastError?.includes("inline.note@example.com"), false);

    // 3. Defense-in-depth read path: even if a legacy DB row holds raw PII in deliveries.last_error, listDeliveries sanitizes it via allowlist.
    await t.db.execute(sql`
      update deliveries
      set last_error = 'checkout_step legacy.raw@example.com has no GA4 recommended event'
      where id = ${persistedGa4.id}::uuid
    `);
    await t.db.execute(sql`
      update deliveries
      set status = 'dead', last_error_class = 'retry', last_error = 'vendor rejected dead.legacy@example.com'
      where id = ${persistedMapSkip.id}::uuid
    `);

    const listRes = await t.call(
      "GET",
      `/admin/v1/workspaces/${w.workspaceId}/deliveries?limit=100`,
      { admin: true },
    );
    assert.equal(listRes.status, 200, listRes.text);
    assert.equal(listRes.text.includes("legacy.raw@example.com"), false);
    assert.equal(listRes.text.includes("dead.legacy@example.com"), false);
    assert.equal(listRes.text.includes("worker.drop@example.com"), false);
    assert.equal(listRes.text.includes("worker.map@example.com"), false);

    const items = (listRes.json as { deliveries: Array<{ event_id: string; destination_id: string; last_error: string | null }> }).deliveries;
    const ga4Item = items.find((item) => item.event_id === "evt_ga4_step_pii_1" && item.destination_id === ga4Dest.id);
    assert.equal(ga4Item?.last_error, "unsupported checkout step");

    const dropItem = items.find((item) => item.event_id === "evt_worker_drop_pii_1" && item.destination_id === workerSkipDest.id);
    assert.equal(dropItem?.last_error, "transform_dropped");

    const deadItem = items.find((item) => item.event_id === "evt_worker_map_skip_pii_1" && item.destination_id === workerSkipDest.id);
    assert.equal(deadItem?.last_error, "delivery_retry_exhausted");
  });
});

it("counts uncertain writes separately until the operator reconciles a receipt", async ctx => {
  const t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") } });
  ctx.after(() => t.drop());
  const ids = [];
  for (const slug of ["receipts", "unrelated"]) {
    const w = await seedWorkspace(t, {
      slug, scope: "marketing", destinations: [{ type: "fake_marketing", name: "marketing" }],
    });
    const ing = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ occurred_at: new Date().toISOString() }) });
    assert.equal(ing.status, 202);
    const rows = await t.pool.query(
      "UPDATE deliveries SET status = 'maybe_delivered', attempts = 1 WHERE workspace_id = $1 RETURNING id", [w.workspaceId],
    );
    assert.equal(rows.rowCount, 1);
    ids.push({ id: rows.rows[0].id, destination: w.dests.marketing });
  }
  const path = "/admin/v1/workspaces/receipts";
  async function check(accepted: number, uncertain: number, rate: number | null) {
    const overview = await t.call("GET", path + "/studio/overview", { admin: true });
    const growth = await t.call("GET", path + "/analytics/overview?days=30", { admin: true });
    assert.equal(overview.status, 200);
    assert.equal(growth.status, 200);
    const { counts, destinations_summary: [dest] } = overview.json;
    const [metrics] = growth.json.destinations;
    assert.deepEqual([counts.deliveries_delivered_24h, counts.deliveries_uncertain_24h], [accepted, uncertain]);
    assert.deepEqual([dest.delivered_24h, dest.uncertain_24h, dest.success_rate_24h], [accepted, uncertain, rate]);
    assert.deepEqual([metrics.delivered, metrics.uncertain, metrics.success_rate], [accepted, uncertain, rate]);
  }
  await check(0, 1, null);
  const receipt = ids[0]!;
  const settled = await t.call("POST", path + "/destinations/" + receipt.destination + "/settle-ambiguous", {
    admin: true, body: { resolution: "delivered", delivery_ids: [receipt.id], reason: "Matched receiver receipt" },
  });
  assert.equal(settled.json.settled, 1);
  await check(1, 0, 1);
});

it("reports dry runs separately from acceptance, including old receipts until a real send succeeds", async ctx => {
  const adapter = fakeAdapter("fake_marketing", "marketing");
  const t = await createTestApp({ adapters: { fake_marketing: {
    ...adapter,
    async send(items) {
      return { dryRun: true, http: [], outcomes: items.map(() => ({ ok: true as const })) };
    },
  } } });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "fake_marketing", name: "shadow" }] });
  const ing = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ occurred_at: new Date().toISOString() }) });
  assert.equal(ing.status, 202);
  assert.equal((await runWorkerOnce(t.deps)).claimed, 1);
  async function get(route: string) {
    const res = await t.call("GET", "/admin/v1/workspaces/shop/" + route, { admin: true });
    assert.equal(res.status, 200);
    return res.json;
  }
  async function check(status: "dry_run" | "delivered") {
    const accepted = status === "delivered" ? 1 : 0;
    const overview = await get("studio/overview");
    const health = await get("destinations/" + w.dests.shadow + "/health?hours=24");
    const analytics = await get("analytics/overview?days=30");
    assert.equal(overview.counts.deliveries_delivered_24h, accepted);
    assert.equal(overview.destinations_summary[0].delivered_24h, accepted);
    assert.equal(overview.destinations_summary[0].last_delivered_at !== null, Boolean(accepted));
    assert.equal(analytics.destinations[0].delivered, accepted);
    assert.equal(health.counts[status], 1);
    assert.equal(health.success_rate, accepted || null);
    assert.equal(health.last_success_at !== null, Boolean(accepted));
    assert.equal(health.hourly_24h.reduce((sum: number, h: { delivered: number }) => sum + h.delivered, 0), accepted);
    const [event] = await get("events");
    assert.equal(event.deliveries[0].status, status);
    assert.equal((await get("log?event_row_id=" + event.id)).deliveries[0].status, status);
    assert.equal((await get("deliveries?status=delivered")).deliveries.length, accepted);
    const dryRuns = (await get("deliveries?status=dry_run")).deliveries;
    assert.equal(dryRuns.length, 1 - accepted);
    if (!accepted) assert.equal(dryRuns[0].delivered_at, null);
  }
  await check("dry_run");
  await t.pool.query("UPDATE deliveries SET last_error_class = NULL WHERE workspace_id = $1", [w.workspaceId]);
  await check("dry_run");
  await t.pool.query(`INSERT INTO delivery_log(workspace_id,destination_id,delivery_id,event_id,attempt,outcome)
    SELECT workspace_id,destination_id,id,event_id,2,'delivered' FROM deliveries WHERE workspace_id = $1`, [w.workspaceId]);
  await check("delivered");
});
