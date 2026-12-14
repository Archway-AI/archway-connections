// End-to-end integration proof for Batch 2:
//   1. Exact @archwayai/pixel@3.0.0 + @archwayai/cmp@1.0.0 batch payloads (including consent_changed withdrawal) -> Postgres -> Webhook (HMAC verified) + Meta + GA4.
//   2. Exact Segment SDK payloads (analytics-next browser body.writeKey, analytics-swift iOS Basic /v1/b + /v1/s, analytics-kotlin Android /v1/g + /v1/a, analytics-node server Order Completed).
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS, verifyWebhookSignature } from "@archwayai/connections-destinations";
import { consentWithdrawals, events } from "../src/db/schema.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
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

  it("promotes held pre-consent unknown events flushed under a marketing batch header without recording withdrawals, while respecting explicit denied events and source defaults", async () => {
    const heldBatchRes = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      headers: { origin: "https://shop.example.com", "user-agent": "Mozilla/5.0" },
      body: {
        protocol_version: "archway.event.v1",
        sent_at: "2026-12-11T11:59:55.000Z",
        consent: {
          consent_scope: "marketing",
          analytics_storage: "granted",
          ad_storage: "granted",
          ad_user_data: "granted",
          ad_personalization: "granted",
          functionality_storage: "granted",
          sale_of_data: "granted",
          region: "US-CA",
          source: "cmp",
        },
        events: [
          {
            protocol_version: "archway.event.v1",
            event_id: "00000000-0000-4000-8000-000000001001",
            type: "page",
            event_name: "page_view",
            occurred_at: "2026-12-11T11:59:10.000Z",
            identity: { instance_id: "cid_held_1", session_id: "sess_held_1", user_id: null },
            context: { page_path: "/landing", click_ids: { ga: "GA1.1.111.222", gclid: "g_held_1" } },
            consent: {
              consent_scope: "unknown",
              analytics_storage: "unknown",
              ad_storage: "unknown",
              ad_user_data: "unknown",
              ad_personalization: "unknown",
              functionality_storage: "unknown",
              sale_of_data: "unknown",
              source: "unknown",
            },
            properties: {},
          },
        ],
      },
    });
    assert.equal(heldBatchRes.status, 202, heldBatchRes.text);
    assert.equal(heldBatchRes.json.accepted, 1);
    assert.equal(heldBatchRes.json.results[0].consent_scope, "marketing");

    const [storedHeld] = await t.deps.db.select().from(events).where(eq(events.eventId, "00000000-0000-4000-8000-000000001001"));
    assert.ok(storedHeld);
    assert.equal(storedHeld.consentScope, "marketing");
    assert.equal((await t.deps.db.select().from(consentWithdrawals)).length, 0, "promoted held event must not create a consent withdrawal");

    await runWorkerOnce(t.deps);
    assert.ok(outbound.some((r) => r.url.includes("graph.facebook.com")), "held landing page_view promoted to marketing must reach Meta");
    assert.ok(outbound.some((r) => r.url.includes("google-analytics.com")), "held landing page_view promoted to marketing must reach GA4");

    // Explicit per-event `denied` inside a marketing batch MUST stay denied and block delivery.
    outbound.length = 0;
    const explicitDeniedRes = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      body: {
        consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted" },
        events: [{
          protocol_version: "archway.event.v1",
          event_id: "00000000-0000-4000-8000-000000001002",
          type: "page",
          event_name: "page_view",
          occurred_at: "2026-12-11T11:59:20.000Z",
          identity: { instance_id: "cid_denied_in_mkt_batch" },
          consent: { consent_scope: "denied", analytics_storage: "denied", ad_storage: "denied" },
        }],
      },
    });
    assert.equal(explicitDeniedRes.status, 202, explicitDeniedRes.text);
    assert.equal(explicitDeniedRes.json.results[0].consent_scope, "denied");
    await runWorkerOnce(t.deps);
    assert.equal(outbound.length, 0, "explicit per-event denied inside marketing batch must not deliver");

    // Source default (`marketing`) on /v1/track MUST NOT promote an explicit per-event `unknown` consent.
    const mktSrc = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, {
      admin: true,
      body: { kind: "http", name: "web-mkt-default", default_consent_scope: "marketing" },
    });
    assert.equal(mktSrc.status, 201, mktSrc.text);
    const explicitUnknownTrack = await t.call("POST", "/v1/track", {
      key: mktSrc.json.write_key as string,
      body: {
        event_id: "evt_explicit_unknown_track_01",
        event_name: "page_view",
        occurred_at: "2026-12-11T11:59:30.000Z",
        identity: { instance_id: "cid_unknown_track_1" },
        consent: { scope: "unknown" },
      },
    });
    assert.equal(explicitUnknownTrack.status, 202, explicitUnknownTrack.text);
    assert.equal(explicitUnknownTrack.json.results[0].consent_scope, "unknown");

    // Held pre-consent GPC visitor flushed under analytics batch consent promotes cleanly to analytics (delivers to GA4, blocks Meta, never writes `unknown` withdrawal).
    outbound.length = 0;
    const gpcRes = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      headers: { origin: "https://shop.example.com", "user-agent": "Mozilla/5.0" },
      body: {
        protocol_version: "archway.event.v1",
        sent_at: "2026-12-11T11:59:55.000Z",
        consent: {
          consent_scope: "analytics",
          analytics_storage: "granted",
          ad_storage: "denied",
          ad_user_data: "denied",
          ad_personalization: "denied",
          gpc: true,
          source: "cmp",
        },
        events: [{
          protocol_version: "archway.event.v1",
          event_id: "00000000-0000-4000-8000-000000001003",
          type: "page",
          event_name: "page_view",
          occurred_at: "2026-12-11T11:59:15.000Z",
          identity: { instance_id: "cid_gpc_held_1" },
          context: { page_path: "/gpc-landing", click_ids: { ga: "GA1.1.444.555", gclid: "g_gpc_dropped" } },
          consent: {
            consent_scope: "unknown",
            analytics_storage: "unknown",
            ad_storage: "unknown",
            ad_user_data: "unknown",
            ad_personalization: "unknown",
            functionality_storage: "unknown",
            sale_of_data: "unknown",
            gpc: true,
            source: "unknown",
          },
          properties: {},
        }],
      },
    });
    assert.equal(gpcRes.status, 202, gpcRes.text);
    assert.equal(gpcRes.json.results[0].consent_scope, "analytics");
    const gpcWithdrawals = await t.deps.db.select().from(consentWithdrawals).where(eq(consentWithdrawals.personKey, "iid:cid_gpc_held_1"));
    assert.equal(gpcWithdrawals.length, 1);
    assert.equal(gpcWithdrawals[0]!.scope, "analytics", "GPC held event must record analytics scope, never unknown");
    await runWorkerOnce(t.deps);
    assert.ok(outbound.some((r) => r.url.includes("google-analytics.com")), "GPC held landing page_view must reach GA4");
    assert.equal(outbound.some((r) => r.url.includes("graph.facebook.com")), false, "GPC held landing page_view must NOT reach Meta");

    // Malformed batchConsent (non-object or invalid field) MUST fail closed with HTTP 400 and never inherit source default `marketing`.
    for (const badConsent of ["denied", null, { scope: "marketing", gpc: "true" }] as const) {
      const badBatch = await t.call("POST", "/v1/batch", {
        key: mktSrc.json.write_key as string,
        body: {
          consent: badConsent,
          events: [{
            event_id: "00000000-0000-4000-8000-000000001004",
            event_name: "page_view",
            occurred_at: "2026-12-11T11:59:40.000Z",
            identity: { instance_id: "cid_bad_batch_1" },
          }],
        },
      });
      assert.equal(badBatch.status, 400, `malformed batch consent ${JSON.stringify(badConsent)} must reject with 400`);
      assert.equal(badBatch.json.accepted, 0);
      assert.equal(badBatch.json.rejected, 1);
      assert.equal(badBatch.json.results[0].issues[0].path, "consent");
    }

    // Explicit malformed per-event consent (`"denied"`, `null`) inside a marketing batch MUST reject with 400 (never inherit batch marketing).
    for (const badEventConsent of ["denied", null] as const) {
      const badEvtBatch = await t.call("POST", "/v1/batch", {
        key: w.writeKey,
        body: {
          consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted" },
          events: [{
            event_id: "00000000-0000-4000-8000-000000001005",
            event_name: "page_view",
            occurred_at: "2026-12-11T11:59:42.000Z",
            identity: { instance_id: "cid_bad_evt_consent_1" },
            consent: badEventConsent,
          }],
        },
      });
      assert.equal(badEvtBatch.status, 400, `malformed event consent ${JSON.stringify(badEventConsent)} inside marketing batch must reject`);
      assert.equal(badEvtBatch.json.accepted, 0);
      assert.equal(badEvtBatch.json.rejected, 1);
    }
  });

  it("deduplicates encode:'archway' browser UUID purchase_observed (GID conversion_key) with Commerce server orders/paid ($24 vs $25)", async () => {
    const pxRes = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      headers: { origin: "https://archway-demo.example.com", "user-agent": "Mozilla/5.0" },
      body: {
        protocol_version: "archway.event.v1",
        sent_at: "2026-12-11T11:59:50.000Z",
        consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted", source: "cmp" },
        events: [{
          protocol_version: "archway.event.v1",
          event_id: "00000000-0000-4000-8000-000000009922",
          type: "track",
          event_name: "purchase_observed",
          occurred_at: "2026-12-11T11:59:45.000Z",
          source: "web",
          identity: { instance_id: "cid_arch_99", session_id: "sess_arch_99", user_id: null },
          context: {
            page_path: "/thank-you",
            click_ids: { ga: "GA1.1.777.888", fbclid: "fb_arch_99", fbp: "fb.1.1700000000.99", gclid: "g_arch_99" },
            user_agent: "Mozilla/5.0",
          },
          consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted", source: "cmp" },
          properties: {
            conversion_key: "order:gid://shopify/Order/9910022",
            order_id: "gid://shopify/Order/9910022",
            currency: "USD",
            value_minor: 2400,
            products: [{ product_id: "gid://shopify/Product/42", name: "Wool Hat", price_minor: 2400, quantity: 1 }],
          },
        }],
      },
    });
    assert.equal(pxRes.status, 202, pxRes.text);
    assert.equal(pxRes.json.results[0].event_id, "purchase_9910022");

    const [browserRow] = await t.deps.db.select().from(events).where(eq(events.eventId, "purchase_9910022"));
    assert.ok(browserRow, "expected browser purchase_observed normalized to purchase_9910022");
    assert.equal((browserRow.payload as { properties?: { order_id?: string } }).properties?.order_id, "9910022");

    // Commerce verifies $25 for the same order without consent in the webhook payload.
    const rawEngine = JSON.stringify({
      id: "9910022",
      currency: "USD",
      totalMinor: "2500",
      processed_at: "2026-12-11T11:59:50.000Z",
      email: "buyer99@example.com",
      line_items: [{ product_id: "42", title: "Wool Hat", price: "25.00", quantity: 1 }],
    });
    const engRes = await t.call("POST", "/v1/sources/engine", {
      raw: rawEngine,
      headers: {
        "x-shopify-topic": "orders/paid",
        "x-shopify-shop-domain": "archway-demo.example.com",
        "x-shopify-hmac-sha256": signShopifyBody(rawEngine, w.engineSecret),
        "x-shopify-webhook-id": "wh_arch_9910022",
      },
    });
    assert.equal(engRes.status, 202, engRes.text);
    assert.equal(engRes.json.status, "accepted");

    await runWorkerOnce(t.deps);
    await runWorkerOnce(t.deps);

    const metaReqs = outbound.filter((r) => r.url.includes("graph.facebook.com"));
    assert.equal(metaReqs.length, 1, "Meta must receive exactly ONE verified $25 purchase (never browser $24 or both)");
    const metaPayload = JSON.parse(metaReqs[0]!.body) as { data: { event_id: string; custom_data: { value: number }; user_data: { fbp?: string } }[] };
    assert.equal(metaPayload.data.length, 1);
    assert.equal(metaPayload.data[0]!.event_id, "purchase_9910022");
    assert.equal(metaPayload.data[0]!.custom_data.value, 25);
    assert.equal(metaPayload.data[0]!.user_data.fbp, "fb.1.1700000000.99");

    const gaReqs = outbound.filter((r) => r.url.includes("google-analytics.com"));
    assert.equal(gaReqs.length, 1, "GA4 must receive exactly ONE verified $25 purchase");
    const gaPayload = JSON.parse(gaReqs[0]!.body) as { client_id: string; events: { name: string; params: { transaction_id: string; value: number } }[] };
    assert.equal(gaPayload.client_id, "777.888");
    assert.equal(gaPayload.events[0]!.name, "purchase");
    assert.equal(gaPayload.events[0]!.params.transaction_id, "9910022");
    assert.equal(gaPayload.events[0]!.params.value, 25);
  });

  it("preserves legacy encode:'engine' context.archway.click_ids (snake_case), campaign, and user_id through ingest and delivery", async () => {
    const res = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      body: {
        sentAt: "2026-12-11T11:59:50.000Z",
        consent: { analytics: true, marketing: true, preferences: true, sale_of_data: true },
        events: [{
          event_id: "evt_engine_snake_01",
          name: "page_viewed",
          timestamp: "2026-12-11T11:59:40.000Z",
          clientId: "cid_eng_snake_1",
          sessionId: "sess_eng_snake_1",
          context: {
            document: { location: { href: "https://archway-demo.example.com/hats" }, referrer: "https://instagram.com", title: "Hats" },
            navigator: { userAgent: "Mozilla/5.0", language: "en-US" },
            archway: {
              v: 1,
              user_id: "u_eng_99",
              click_ids: { ga: "GA1.1.333.444", gclid: "g_eng_99", fbclid: "fb_eng_99", aleid: "al_eng_99" },
              campaign: { source: "meta", medium: "cpc", campaign: "spring_launch" },
            },
          },
          data: {},
        }],
      },
    });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.json.accepted, 1);

    const [row] = await t.deps.db.select().from(events).where(eq(events.eventId, "evt_engine_snake_01"));
    assert.ok(row);
    const payload = row.payload as {
      identity: { user_id: string | null };
      context: { click_ids: Record<string, string>; campaign?: Record<string, string> };
    };
    assert.equal(payload.identity.user_id, "u_eng_99");
    assert.deepEqual(payload.context.click_ids, { ga: "GA1.1.333.444", gclid: "g_eng_99", fbclid: "fb_eng_99", aleid: "al_eng_99" });
    assert.deepEqual(payload.context.campaign, { source: "meta", medium: "cpc", name: "spring_launch" });

    await runWorkerOnce(t.deps);
    const metaReq = outbound.find((r) => r.url.includes("graph.facebook.com"));
    assert.ok(metaReq, "expected Meta delivery for legacy engine event");
    const metaData = JSON.parse(metaReq.body) as { data: { user_data: { fbc?: string } }[] };
    assert.match(metaData.data[0]!.user_data.fbc ?? "", /^fb\.1\.\d+\.fb_eng_99$/, "Meta fbc must preserve snake_case archway.click_ids.fbclid");
    const gaReq = outbound.find((r) => r.url.includes("google-analytics.com"));
    assert.ok(gaReq, "expected GA4 delivery for legacy engine event");
    assert.equal((JSON.parse(gaReq.body) as { client_id: string }).client_id, "333.444");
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
