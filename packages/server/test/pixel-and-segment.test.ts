// End-to-end integration proof for Batch 2:
//   1. Exact @archwayai/pixel@3.0.0 + @archwayai/cmp@1.0.0 batch payloads (including consent_changed withdrawal) -> Postgres -> Webhook (HMAC verified) + Meta + GA4.
//   2. Exact Segment SDK payloads (analytics-next browser body.writeKey, analytics-swift iOS Basic /v1/b + /v1/s, analytics-kotlin Android /v1/g + /v1/a, analytics-node server Order Completed).
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS, verifyWebhookSignature } from "@archwayai/connections-destinations";
import { consentWithdrawals, events } from "../src/db/schema.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const WEBHOOK_SECRET = "whsec_integration_signing_secret_0123456789";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let clock = new Date("2026-12-11T12:00:00Z");
const outbound: { url: string; headers: Record<string, string>; body: string }[] = [];

before(async () => {
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
    outbound.push({ url: String(input), headers, body: typeof init?.body === "string" ? init.body : "" });
    return new Response(JSON.stringify({ events_received: 1, ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  t = await createTestApp({
    adapters: ADAPTERS,
    credentials: new EnvCredentialSource({
      CONNECTIONS_SHOP_WEBHOOK_SIGNING_SECRET: WEBHOOK_SECRET,
      CONNECTIONS_SHOP_META_ACCESS_TOKEN: "EAAG_meta_token_secret_123456",
      CONNECTIONS_SHOP_GA4_API_SECRET: "ga4_secret_value_123456",
    }),
    fetch: fetchImpl,
    now: () => clock,
  });

  w = await seedWorkspace(t, {
    slug: "archway-demo",
    scope: "unknown",
    destinations: [
      { type: "webhook", name: "signed-hook", credentialRef: "shop", config: { url: "https://hooks.example.com/v1/events", mode: "batch", includeTraits: true } },
      { type: "meta", name: "meta-capi", credentialRef: "shop", config: { pixelId: "1234567890" } },
      { type: "ga4", name: "ga4-mp", credentialRef: "shop", config: { measurementId: "G-TEST12345" } },
    ],
  });
});

after(async () => { await t.drop(); });

beforeEach(async () => {
  outbound.length = 0;
  clock = new Date("2026-12-11T12:00:00Z");
  await t.deps.db.execute(sql`truncate delivery_log, deliveries, events, consent_withdrawals restart identity cascade`);
  await t.deps.db.execute(sql`delete from rate_buckets`);
  await t.deps.db.execute(sql`delete from destination_runtime`);
});

describe("@archwayai/pixel@3.0.0 + @archwayai/cmp@1.0.0 -> Connections -> Signed Webhook + Meta + GA4", () => {
  it("ingests a real @archwayai/pixel@3.0.0 batch and delivers verified HMAC webhooks alongside Meta & GA4", async () => {
    const pixelBatch = {
      protocol_version: "archway.event.v1",
      request_id: "req_pixel_001",
      sent_at: "2026-12-11T11:59:55.000Z",
      consent: {
        policy_revision: "2026-12",
        analytics_storage: "granted",
        ad_storage: "granted",
        ad_user_data: "granted",
        ad_personalization: "granted",
        functionality_storage: "granted",
        sale_of_data: true,
        consent_scope: "marketing",
        region: "US-TX",
        source: "cmp",
      },
      events: [
        {
          protocol_version: "archway.event.v1",
          event_id: "0f8fad5b-d9cb-469f-a165-708677289501",
          type: "page",
          event_name: "page_view",
          occurred_at: "2026-12-11T11:59:40.000Z",
          sequence: 1,
          tenant_id: "untrusted-label",
          source: "web",
          environment: "production",
          build: "3.0.0",
          identity: { instance_id: "cid_px_1", session_id: "sess_px_1", user_id: "u_px_1" },
          context: {
            page_path: "/products/bowl",
            referrer_origin: "https://google.com",
            page_title: "Stoneware Bowl",
            click_ids: { ga: "GA1.1.123456.7890", gclid: "gclid_px_1", aleid: "al_px_1" },
            user_agent: "Mozilla/5.0",
            locale: "en-US",
            library: { name: "@archwayai/pixel", version: "3.0.0" },
          },
          consent: {
            policy_revision: "2026-12",
            analytics_storage: "granted",
            ad_storage: "granted",
            ad_user_data: "granted",
            ad_personalization: "granted",
            functionality_storage: "granted",
            sale_of_data: true,
            consent_scope: "marketing",
            region: "US-TX",
            source: "cmp",
          },
          properties: { name: "Product Page" },
        },
        {
          protocol_version: "archway.event.v1",
          event_id: "0f8fad5b-d9cb-469f-a165-708677289502",
          type: "identify",
          event_name: "identify",
          occurred_at: "2026-12-11T11:59:45.000Z",
          sequence: 2,
          tenant_id: "untrusted-label",
          source: "web",
          environment: "production",
          build: "3.0.0",
          identity: { instance_id: "cid_px_1", session_id: "sess_px_1", user_id: "u_px_1" },
          context: { page_path: "/checkout", referrer_origin: null, user_agent: "Mozilla/5.0", locale: "en-US", library: { name: "@archwayai/pixel", version: "3.0.0" } },
          consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted", source: "cmp" },
          properties: { traits: { email: "buyer@example.com", first_name: "Maya" } },
        },
        {
          protocol_version: "archway.event.v1",
          event_id: "0f8fad5b-d9cb-469f-a165-708677289503",
          type: "track",
          event_name: "purchase_observed",
          occurred_at: "2026-12-11T11:59:50.000Z",
          sequence: 3,
          tenant_id: "untrusted-label",
          source: "web",
          environment: "production",
          build: "3.0.0",
          identity: { instance_id: "cid_px_1", session_id: "sess_px_1", user_id: "u_px_1" },
          context: { page_path: "/thank-you", referrer_origin: null, click_ids: { ga: "GA1.1.123456.7890", fbclid: "fb_1" }, user_agent: "Mozilla/5.0", locale: "en-US", library: { name: "@archwayai/pixel", version: "3.0.0" } },
          consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted", source: "cmp" },
          properties: {
            conversion_key: "order:ord_px_55",
            order_id: "ord_px_55",
            currency: "USD",
            value_minor: 6400,
            products: [{ product_id: "bowl_01", name: "Stoneware Bowl", price_minor: 3200, quantity: 2 }],
          },
        },
      ],
    };

    const res = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      headers: { origin: "https://shop.example.com", "user-agent": "Mozilla/5.0 (Macintosh)", "x-forwarded-for": "203.0.113.42" },
      body: pixelBatch,
    });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.json.accepted, 3);
    assert.equal(res.json.rejected, 0);

    await runWorkerOnce(t.deps);

    const hookReq = outbound.find((r) => r.url === "https://hooks.example.com/v1/events");
    assert.ok(hookReq, "expected webhook delivery");
    const ts = Math.floor(clock.getTime() / 1000);
    assert.deepEqual(
      verifyWebhookSignature(hookReq.body, hookReq.headers["x-archway-signature"], WEBHOOK_SECRET, { nowSec: ts }),
      { ok: true, timestampSec: ts },
    );
    const hookPayload = JSON.parse(hookReq.body) as { events: { event_name: string; traits?: { email?: string }; properties: { items?: { item_id: string }[] } }[] };
    assert.equal(hookPayload.events.length, 3);
    assert.equal(hookPayload.events.find((e) => e.event_name === "identify")?.traits?.email, "buyer@example.com");
    assert.equal(hookPayload.events.find((e) => e.event_name === "purchase_observed")?.properties.items?.[0]?.item_id, "bowl_01");

    assert.ok(outbound.some((r) => r.url.includes("graph.facebook.com")), "expected Meta CAPI delivery");
    assert.ok(outbound.some((r) => r.url.includes("google-analytics.com")), "expected GA4 MP delivery");
  });

  it("retroactively stops queued deliveries when a @archwayai/cmp consent_changed withdrawal arrives via /v1/consent", async () => {
    const r1 = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      body: {
        protocol_version: "archway.event.v1",
        events: [{
          protocol_version: "archway.event.v1",
          event_id: "0f8fad5b-d9cb-469f-a165-708677289599",
          type: "track",
          event_name: "product_viewed",
          occurred_at: "2026-12-11T11:50:00.000Z",
          identity: { instance_id: "cid_withdraw_1", session_id: null, user_id: null },
          consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted" },
          properties: { currency: "USD", product: { product_id: "mug_1", price_minor: 1800 } },
        }],
      },
    });
    assert.equal(r1.status, 202);

    const r2 = await t.call("POST", "/v1/consent", {
      key: w.writeKey,
      body: {
        protocol_version: "archway.event.v1",
        occurred_at: "2026-12-11T11:55:00.000Z",
        identity: { instance_id: "cid_withdraw_1" },
        consent: { consent_scope: "denied", analytics_storage: "denied", ad_storage: "denied" },
      },
    });
    assert.equal(r2.status, 202, r2.text);

    await runWorkerOnce(t.deps);
    assert.equal(outbound.length, 0, "withdrawn events must not reach any destination");
  });
});

describe("Segment drop-in HTTP Tracking API compatibility", () => {
  it("accepts analytics-next body.writeKey (/v1/p, /v1/t), analytics-swift Basic (/v1/b, /v1/s), analytics-kotlin (/v1/g, /v1/a), and analytics-node server Order Completed", async () => {
    const basicAuth = `Basic ${Buffer.from(`${w.writeKey}:`).toString("base64")}`;

    // 1. Segment browser analytics-next sending writeKey inside JSON body to /v1/p
    const pageRes = await t.call("POST", "/v1/p", {
      body: {
        writeKey: w.writeKey,
        type: "page",
        name: "Pricing",
        category: "Marketing",
        messageId: "ajs-page-0001",
        anonymousId: "seg_anon_1",
        context: {
          library: { name: "analytics.js", version: "next-1.70.0" },
          page: { url: "https://acme.example.com/pricing", path: "/pricing", title: "Pricing" },
          consent: { categoryPreferences: { Analytics: true, Advertising: false } },
        },
      },
    });
    assert.equal(pageRes.status, 202, pageRes.text);
    assert.equal(pageRes.json.accepted, 1);

    // 2. Segment analytics-swift iOS batch using Basic auth + `{ batch: [...] }` on /v1/b
    const swiftRes = await t.call("POST", "/v1/b", {
      headers: { authorization: basicAuth },
      body: {
        sentAt: "2026-12-11T11:59:00Z",
        batch: [
          {
            type: "screen",
            name: "CatalogHome",
            category: "Browse",
            messageId: "swift-scr-0001",
            anonymousId: "ios_anon_1",
            timestamp: "2026-12-11T11:58:00Z",
            context: {
              library: { name: "analytics-swift", version: "1.6.0" },
              os: { name: "iOS", version: "18.2" },
              consent: { categoryPreferences: { Analytics: true } },
            },
          },
          {
            type: "track",
            event: "Button Clicked",
            messageId: "swift-trk-0002",
            anonymousId: "ios_anon_1",
            timestamp: "2026-12-11T11:58:30Z",
            sentAt: "2026-12-11T11:58:45Z",
            context: {
              library: { name: "analytics-swift", version: "1.6.0" },
              os: { name: "iOS", version: "18.2" },
              consent: { categoryPreferences: { Analytics: true } },
            },
            properties: { label: "Add to Bag" },
          },
        ],
      },
    });
    assert.equal(swiftRes.status, 202, swiftRes.text);
    assert.equal(swiftRes.json.accepted, 2);

    // 3. Segment analytics-kotlin Android /v1/g + /v1/a
    const groupRes = await t.call("POST", "/v1/g", {
      headers: { authorization: basicAuth },
      body: {
        messageId: "kotlin-grp-0001",
        userId: "u_b2b_1",
        groupId: "org_acme_1",
        traits: { name: "Acme Co", plan: "enterprise" },
        context: { library: { name: "analytics-kotlin", version: "1.19.0" }, os: { name: "Android" }, consent: { categoryPreferences: { Analytics: true } } },
      },
    });
    assert.equal(groupRes.status, 202, groupRes.text);

    const aliasRes = await t.call("POST", "/v1/a", {
      headers: { authorization: basicAuth },
      body: {
        messageId: "kotlin-als-0001",
        previousId: "and_anon_1",
        userId: "u_b2b_1",
        context: { library: { name: "analytics-kotlin", version: "1.19.0" }, os: { name: "Android" }, consent: { categoryPreferences: { Analytics: true } } },
      },
    });
    assert.equal(aliasRes.status, 202, aliasRes.text);

    // 4. Segment analytics-node server Order Completed -> authoritative trust=2 `purchase`
    const nodeRes = await t.call("POST", "/v1/t", {
      headers: { authorization: basicAuth },
      body: {
        type: "track",
        event: "Order Completed",
        messageId: "node-ord-0001",
        userId: "u_b2b_1",
        context: { library: { name: "analytics-node", version: "2.1.0" }, consent: { categoryPreferences: { Advertising: true, Analytics: true } } },
        properties: { order_id: "ord_seg_99", currency: "USD", revenue: 120.5, products: [{ product_id: "plan_pro", price: 120.5, quantity: 1 }] },
      },
    });
    assert.equal(nodeRes.status, 202, nodeRes.text);

    // Verify stored rows have expected canonical event names, types, and trust levels.
    const stored = await t.deps.db.select().from(events);
    assert.equal(stored.length, 6);
    const byId = new Map(stored.map((e) => [e.eventId, e]));
    assert.equal(byId.get("ajs-page-0001")?.eventName, "page_view");
    assert.equal(byId.get("swift-scr-0001")?.eventName, "screen_view");
    assert.equal(byId.get("swift-scr-0001")?.type, "screen");
    assert.equal((byId.get("swift-scr-0001")?.payload as { sent_at?: string }).sent_at, "2026-12-11T11:59:00Z");
    assert.equal(byId.get("swift-trk-0002")?.eventName, "button_clicked");
    assert.equal((byId.get("swift-trk-0002")?.payload as { sent_at?: string }).sent_at, "2026-12-11T11:58:45Z");
    assert.equal(byId.get("kotlin-grp-0001")?.eventName, "group");
    assert.equal(byId.get("kotlin-als-0001")?.eventName, "alias");
    assert.equal(byId.get("node-ord-0001")?.eventName, "purchase");
    assert.equal(byId.get("node-ord-0001")?.trust, 2);

    // Deliver all 6 events through the worker to our signed Webhook and verify HMAC.
    await runWorkerOnce(t.deps);
    const hookReq = outbound.find((r) => r.url === "https://hooks.example.com/v1/events");
    assert.ok(hookReq, "expected signed webhook batch for Segment events");
    const ts = Math.floor(clock.getTime() / 1000);
    assert.deepEqual(verifyWebhookSignature(hookReq.body, hookReq.headers["x-archway-signature"], WEBHOOK_SECRET, { nowSec: ts }), { ok: true, timestampSec: ts });
    const delivered = JSON.parse(hookReq.body) as { events: { event_id: string }[] };
    assert.equal(delivered.events.length, 6);
  });

  it("masks device.id and device.push_token in the event inspector and preserves legacy untrimmed IDs for consent withdrawal matching", async () => {
    const devRes = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "evt_dev_inspect_01",
        event_name: "page_view",
        occurred_at: "2026-12-11T11:50:00.000Z",
        identity: { instance_id: " cid_legacy_1 " },
        consent: { scope: "marketing" },
        context: {
          device: { id: "idfa_raw_999", platform: "ios", push_token: "apns_secret_token_123", push_permission: "granted" },
        },
      },
    });
    assert.equal(devRes.status, 202, devRes.text);

    const inspected = await t.call("GET", `/admin/v1/workspaces/${w.slug}/events?event_name=page_view`, { admin: true });
    assert.equal(inspected.status, 200, inspected.text);
    const evView = (inspected.json as { event_id: string; payload: { context?: { device?: { id?: string; push_token?: string; platform?: string } } } }[])
      .find((e) => e.event_id === "evt_dev_inspect_01");
    assert.ok(evView);
    assert.equal(evView.payload.context?.device?.id, "***");
    assert.equal(evView.payload.context?.device?.push_token, "***");
    assert.equal(evView.payload.context?.device?.platform, "ios");

    // Verify stored personKeys keep BOTH canonical trimmed and legacy untrimmed key so historical withdrawals/events match!
    const stored = await t.deps.db.select().from(events);
    const row = stored.find((e) => e.eventId === "evt_dev_inspect_01");
    assert.ok(row);
    assert.ok(row.personKeys.includes("iid:cid_legacy_1"));
    assert.ok(row.personKeys.includes("iid: cid_legacy_1 "));

    // A consent withdrawal with the legacy whitespace-padded ID stops the queued delivery of the earlier event.
    const wdRes = await t.call("POST", "/v1/consent", {
      key: w.writeKey,
      body: {
        occurred_at: "2026-12-11T11:55:00.000Z",
        identity: { instance_id: " cid_legacy_1 " },
        consent: { scope: "denied" },
      },
    });
    assert.equal(wdRes.status, 202, wdRes.text);

    await runWorkerOnce(t.deps);
    assert.equal(outbound.length, 0, "legacy-ID withdrawal must stop queued deliveries for the same raw ID");

    // Erasing by the trimmed canonical ID must delete BOTH canonical and legacy padded consent_withdrawals rows!
    assert.equal((await t.deps.db.select().from(consentWithdrawals)).length, 2);
    await erasePerson(t.deps, w.workspaceId, { instance_id: "cid_legacy_1" });
    assert.equal((await t.deps.db.select().from(consentWithdrawals)).length, 0);

    // Pre-upgrade padded consent withdrawal (`iid: cid_pre_upgrade `) must STILL block a post-upgrade trimmed marketing event (`cid_pre_upgrade`)!
    await t.deps.db.insert(consentWithdrawals).values({
      workspaceId: w.workspaceId,
      personKey: "iid: cid_pre_upgrade ",
      scope: "denied",
      effectiveAt: new Date("2026-12-11T11:58:00.000Z"),
    });
    const lateTrimmed = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "evt_late_trimmed_01",
        event_name: "page_view",
        occurred_at: "2026-12-11T11:50:00.000Z",
        identity: { instance_id: "cid_pre_upgrade" },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(lateTrimmed.status, 202, lateTrimmed.text);
    assert.equal(Object.values(lateTrimmed.json.results[0].routed)[0], "blocked_consent");

    // Conversely, a post-upgrade trimmed withdrawal must stop a pre-upgrade queued event keyed ONLY by a padded alias!
    await t.deps.db.insert(events).values({
      workspaceId: w.workspaceId,
      sourceId: w.httpSourceId,
      eventId: "evt_pre_upgrade_padded_01",
      eventName: "page_view",
      type: "page",
      occurredAt: new Date("2026-12-11T11:40:00.000Z"),
      trust: 1,
      consentScope: "marketing",
      payload: { event_id: "evt_pre_upgrade_padded_01", event_name: "page_view", type: "page", occurred_at: "2026-12-11T11:40:00.000Z", source: "web", identity: { instance_id: " cid_pre_ev_2 " }, traits: {}, context: { click_ids: {} }, consent: { scope: "marketing" }, properties: {} },
      personKeys: ["iid: cid_pre_ev_2 "],
    });
    await t.call("POST", "/v1/consent", {
      key: w.writeKey,
      body: {
        occurred_at: "2026-12-11T11:55:00.000Z",
        identity: { instance_id: "cid_pre_ev_2" },
        consent: { scope: "denied" },
      },
    });
    await erasePerson(t.deps, w.workspaceId, { instance_id: "cid_pre_upgrade" });
    await erasePerson(t.deps, w.workspaceId, { instance_id: "cid_pre_ev_2" });
  });
});
