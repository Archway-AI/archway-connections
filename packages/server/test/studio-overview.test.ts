import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { webhookAdapter } from "@archwayai/connections-destinations";
import { parseDeliveryStatusFilter } from "../src/admin/studio-overview.ts";
import { createTestApp, purchaseEvt, seedWorkspace } from "./helpers.ts";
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
      adapters: { webhook: webhookAdapter },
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
});
